import crypto from "node:crypto";
import path from "node:path";
import {
  ALLOWED_CHANNEL_BRIDGE_IMAGE_MIMES,
  MAX_CHANNEL_BRIDGE_IMAGE_BYTES,
  MAX_CHANNEL_BRIDGE_IMAGES,
  type ChannelBridgeEventType,
  type WishImageAttachment,
} from "../shared/contracts.ts";
import type { BotSettings } from "../shared/settings.ts";

export const MAX_BRIDGE_PLAIN_TEXT_CHARS = 1500;
export const MAX_BRIDGE_DEDUP_IDS = 200;
export const DEFAULT_BRIDGE_COALESCE_MS = 60_000;
export const DEFAULT_BRIDGE_OUTBOUND_TIMEOUT_MS = 15_000;
export const DEFAULT_BRIDGE_HEARTBEAT_MS = 120_000;
export const DEFAULT_BRIDGE_RETRY_DELAYS_MS: readonly number[] = [300, 800];
export const DEFAULT_BRIDGE_APPROVAL_RETRY_DELAYS_MS: readonly number[] = [400, 1000, 2000];
export const DEFAULT_IMAGE_ONLY_PROMPT = "请查看这张图片并告诉我重点";

export interface OutboundBridgePayload {
  version: 1;
  event: ChannelBridgeEventType;
  messageId: string;
  createdAt: string;
  butlerName: string;
  text: string;
  plainText: string;
  source: {
    kind: string;
    triggerId?: string | null;
    triggerName?: string | null;
    originChannel: string;
  };
  replyToExternalId: string | null;
  approvalId: string | null;
}

export interface OutboundBridgeEnqueueInput {
  event: ChannelBridgeEventType;
  messageId: string;
  createdAt?: string;
  butlerName: string;
  text: string;
  details?: string;
  status?: "sending" | "thinking" | "done" | "error";
  isImmediateAck?: boolean;
  isProgressHeartbeat?: boolean;
  sourceKind?: string;
  triggerId?: string;
  triggerName?: string;
  originChannel?: string;
  replyToExternalId?: string | null;
  approvalId?: string | null;
  bypassQuietHours?: boolean;
}

export interface ChannelBridgeSettingsSlice {
  channelBridgeEnabled: boolean;
  channelBridgeOutboundUrl: string;
  channelBridgeOutboundToken: string;
  channelBridgeInboundToken: string;
  channelBridgeForwardEvents: ChannelBridgeEventType[];
  channelBridgeQuietHoursEnabled: boolean;
  channelBridgeQuietHoursStart: string;
  channelBridgeQuietHoursEnd: string;
}

export interface ExternalApprovalCommand {
  action: "approve" | "reject";
  code?: string;
}

export interface ExternalDecisionReply {
  action: "approve" | "reject" | "choose";
  code?: string;
  choiceText?: string;
}

export interface PendingDecisionCallback {
  id: string;
  code: string;
  kind: "approval" | "permission" | "decision";
  agentId?: string;
  approvalId?: string;
  permissionRequestId?: string;
  taskTitle: string;
  originChannel: string;
  replyToExternalId?: string | null;
  createdAt: number;
}

export const DECISION_CALLBACK_CONTRACT =
  "[决策回调契约] 若推进过程中遇到需要老板拍板、审批或方案二选一的事项，请调用 `paseo_bot_request_approval` 或在回复中清晰列出选项（如「方案 A / 方案 B，请确认」），Paseo Bot 会自动沿原通道回传请示并将老板批示转发给你继续执行。";

const BOT_REQ_TAG_RE = /\[BOT-REQ:([A-Za-z0-9_-]{4,32})\]/gi;

export function createBotRequestId(): string {
  return `req_${crypto.randomBytes(3).toString("hex")}`;
}

export function formatBotRequestTag(requestId: string): string {
  return `[BOT-REQ:${requestId}]`;
}

export function formatBotRequestDirective(requestId: string): string {
  return `[BOT-REQ:${requestId}]（结单或需拍板时请在回复中保留此标记以便精准回传原渠道）`;
}

export function extractBotRequestIds(text: string): string[] {
  if (!text) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(BOT_REQ_TAG_RE)) {
    const id = (match[1] ?? "").trim();
    if (!id) continue;
    const lower = id.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(id);
  }
  return out;
}

export function stripBotRequestTags(text: string): string {
  return (text ?? "")
    .replace(/\s*\[BOT-REQ:[A-Za-z0-9_-]{4,32}\]\s*/gi, " ")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

export const MAX_AUTO_REROUTES = 2;

export interface PendingAgentRequest {
  requestId: string;
  agentId: string;
  cwd?: string;
  originChannel: string;
  replyToExternalId?: string;
  taskTitle: string;
  originalPrompt?: string;
  rerouteCount: number;
  visitedCwds: string[];
  createdAt: number;
}

/**
 * T-040 (P1) & T-051: Request-level correlation queue supporting:
 * 1) Concurrent multi-channel (e.g. WeChat + Desktop) dispatches to the same AI company Lead without overwriting originChannel;
 * 2) Exact `[BOT-REQ:<id>]` matching + FIFO fallback so early completion never clears later pending reports;
 * 3) Automatic origin inheritance when a target Lead rotates mid-flight (new agentId in the same cwd);
 * 4) Preserving `originalPrompt`, `rerouteCount`, and `visitedCwds` for zero-confirmation misroute auto-rerouting with anti-loop guardrails.
 */
export class AgentRequestCorrelationQueue {
  private readonly pending: PendingAgentRequest[] = [];
  private readonly maxEntries: number;
  private readonly ttlMs: number;

  constructor(opts?: { maxEntries?: number; ttlMs?: number }) {
    this.maxEntries = opts?.maxEntries ?? 300;
    this.ttlMs = opts?.ttlMs ?? 24 * 60 * 60 * 1000;
  }

  private normalizeCwd(raw?: string): string | undefined {
    const clean = (raw ?? "").trim();
    if (!clean) return undefined;
    return path.resolve(clean);
  }

  private prune(nowMs = Date.now()): void {
    const cutoff = nowMs - this.ttlMs;
    for (let i = this.pending.length - 1; i >= 0; i -= 1) {
      if (this.pending[i].createdAt < cutoff) {
        this.pending.splice(i, 1);
      }
    }
    if (this.pending.length > this.maxEntries) {
      this.pending.splice(0, this.pending.length - this.maxEntries);
    }
  }

  enqueue(input: {
    requestId?: string;
    agentId: string;
    cwd?: string;
    originChannel: string;
    replyToExternalId?: string;
    taskTitle: string;
    originalPrompt?: string;
    rerouteCount?: number;
    visitedCwds?: readonly string[];
    nowMs?: number;
  }): PendingAgentRequest {
    const nowMs = input.nowMs ?? Date.now();
    this.prune(nowMs);
    const normCwd = this.normalizeCwd(input.cwd);
    const visitedSet = new Set<string>();
    for (const rawVisited of input.visitedCwds ?? []) {
      const nv = this.normalizeCwd(rawVisited);
      if (nv) visitedSet.add(nv);
    }
    if (normCwd) visitedSet.add(normCwd);
    const entry: PendingAgentRequest = {
      requestId: (input.requestId ?? "").trim() || createBotRequestId(),
      agentId: input.agentId,
      cwd: normCwd,
      originChannel: input.originChannel || "paseo",
      replyToExternalId: input.replyToExternalId,
      taskTitle: input.taskTitle,
      originalPrompt: input.originalPrompt?.trim() || undefined,
      rerouteCount:
        typeof input.rerouteCount === "number" && Number.isFinite(input.rerouteCount) && input.rerouteCount > 0
          ? Math.floor(input.rerouteCount)
          : 0,
      visitedCwds: [...visitedSet],
      createdAt: nowMs,
    };
    this.pending.push(entry);
    return entry;
  }

  hasPendingForAgent(agentId: string): boolean {
    this.prune();
    return this.pending.some((p) => p.agentId === agentId);
  }

  hasPendingForCwd(cwd?: string): boolean {
    const norm = this.normalizeCwd(cwd);
    if (!norm) return false;
    this.prune();
    return this.pending.some((p) => p.cwd === norm);
  }

  countPendingForAgent(agentId: string): number {
    this.prune();
    let count = 0;
    for (const p of this.pending) {
      if (p.agentId === agentId) count += 1;
    }
    return count;
  }

  peekLatestForAgent(agentId: string): PendingAgentRequest | undefined {
    this.prune();
    for (let i = this.pending.length - 1; i >= 0; i -= 1) {
      if (this.pending[i].agentId === agentId) return this.pending[i];
    }
    return undefined;
  }

  resolveForTurn(input: {
    agentId: string;
    cwd?: string;
    replyText?: string;
    consume?: boolean;
    allowCwdFallback?: boolean;
    nowMs?: number;
  }): {
    matched: PendingAgentRequest | null;
    matchedBy: "request_id" | "agent_fifo" | "cwd_rotate_fifo" | null;
    remainingForAgent: number;
    remainingForCwd: number;
  } {
    const nowMs = input.nowMs ?? Date.now();
    this.prune(nowMs);
    const normCwd = this.normalizeCwd(input.cwd);
    const consume = input.consume !== false;

    let idx = -1;
    let matchedBy: "request_id" | "agent_fifo" | "cwd_rotate_fifo" | null = null;

    // 1. Exact `[BOT-REQ:<id>]` tag match (works even after target Lead rotates to a new agentId)
    const reqIds = extractBotRequestIds(input.replyText ?? "");
    if (reqIds.length > 0) {
      const lowerSet = new Set(reqIds.map((r) => r.toLowerCase()));
      idx = this.pending.findIndex((p) => lowerSet.has(p.requestId.toLowerCase()));
      if (idx !== -1) matchedBy = "request_id";
    }

    // 2. FIFO match by same agentId
    if (idx === -1 && input.agentId) {
      idx = this.pending.findIndex((p) => p.agentId === input.agentId);
      if (idx !== -1) matchedBy = "agent_fifo";
    }

    // 3. FIFO match by same cwd (when a rotated Lead replies without echoing `[BOT-REQ:<id>]`)
    if (idx === -1 && input.allowCwdFallback && normCwd) {
      idx = this.pending.findIndex((p) => p.cwd === normCwd);
      if (idx !== -1) matchedBy = "cwd_rotate_fifo";
    }

    let matched: PendingAgentRequest | null = null;
    if (idx !== -1) {
      matched = this.pending[idx];
      if (consume) {
        this.pending.splice(idx, 1);
      }
    }

    const remainingForAgent = input.agentId
      ? this.pending.filter((p) => p.agentId === input.agentId).length
      : 0;
    const remainingForCwd = normCwd
      ? this.pending.filter((p) => p.cwd === normCwd).length
      : 0;

    return { matched, matchedBy, remainingForAgent, remainingForCwd };
  }
}

export interface ChannelBridgeControllerOptions {
  getSettings: () => ChannelBridgeSettingsSlice;
  fetchImpl?: typeof fetch;
  nowProvider?: () => Date;
  coalesceWindowMs?: number;
  outboundTimeoutMs?: number;
  retryDelaysMs?: readonly number[];
  approvalRetryDelaysMs?: readonly number[];
}

const ALLOWED_MIME_SET = new Set<string>(ALLOWED_CHANNEL_BRIDGE_IMAGE_MIMES);

/**
 * Constant-time Bearer token check. Empty expectedToken ALWAYS fails closed.
 */
export function verifyBearerToken(
  authorizationHeader: string | undefined,
  expectedToken: string | undefined,
): boolean {
  const expected = (expectedToken ?? "").trim();
  if (!expected) return false;
  const raw = (authorizationHeader ?? "").trim();
  if (!/^Bearer\s+/i.test(raw)) return false;
  const actual = raw.replace(/^Bearer\s+/i, "").trim();
  if (!actual) return false;

  const expectedBuf = Buffer.from(expected, "utf8");
  const actualBuf = Buffer.from(actual, "utf8");
  if (expectedBuf.length !== actualBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
}

/**
 * Validate inbound channel images: <=4 images, allowed MIME types, decoded size <=8 MiB each.
 */
export function validateInboundImages(
  rawImages: unknown,
):
  | { ok: true; images: WishImageAttachment[] }
  | { ok: false; statusCode: 400 | 413; error: string } {
  if (rawImages === undefined || rawImages === null) {
    return { ok: true, images: [] };
  }
  if (!Array.isArray(rawImages)) {
    return { ok: false, statusCode: 400, error: "images must be an array" };
  }
  if (rawImages.length > MAX_CHANNEL_BRIDGE_IMAGES) {
    return {
      ok: false,
      statusCode: 413,
      error: `Too many images: maximum is ${MAX_CHANNEL_BRIDGE_IMAGES}`,
    };
  }

  const out: WishImageAttachment[] = [];
  for (let i = 0; i < rawImages.length; i += 1) {
    const item = rawImages[i];
    if (!item || typeof item !== "object") {
      return { ok: false, statusCode: 400, error: `images[${i}] must be an object` };
    }
    const rec = item as Record<string, unknown>;
    const mimeType = typeof rec.mimeType === "string" ? rec.mimeType.trim().toLowerCase() : "";
    if (!ALLOWED_MIME_SET.has(mimeType)) {
      return {
        ok: false,
        statusCode: 400,
        error: `Unsupported image mimeType '${mimeType}'. Allowed: ${ALLOWED_CHANNEL_BRIDGE_IMAGE_MIMES.join(", ")}`,
      };
    }
    const rawData = typeof rec.data === "string" ? rec.data.trim() : "";
    if (!rawData) {
      return { ok: false, statusCode: 400, error: `images[${i}].data is required` };
    }
    const base64Payload = rawData.startsWith("data:")
      ? rawData.slice(rawData.indexOf(",") + 1).trim()
      : rawData;
    const cleanB64 = base64Payload.replace(/\s+/g, "");
    if (!cleanB64) {
      return { ok: false, statusCode: 400, error: `images[${i}].data is empty` };
    }
    const padding = cleanB64.endsWith("==") ? 2 : cleanB64.endsWith("=") ? 1 : 0;
    const decodedBytes = Math.floor((cleanB64.length * 3) / 4) - padding;
    if (decodedBytes > MAX_CHANNEL_BRIDGE_IMAGE_BYTES) {
      return {
        ok: false,
        statusCode: 413,
        error: `images[${i}] exceeds 8 MiB decoded limit`,
      };
    }
    const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim().slice(0, 120) : undefined;
    out.push({
      mimeType,
      data: cleanB64,
      ...(name ? { name } : {}),
    });
  }
  return { ok: true, images: out };
}

function pickSemanticAnchorEmoji(
  event: ChannelBridgeEventType,
  text: string,
  isProgressHeartbeat?: boolean,
): string {
  if (isProgressHeartbeat) return "⏳";
  if (event === "approval") return "🔐";
  if (event === "assistant_reply") return "";
  if (/^[\p{Extended_Pictographic}]/u.test(text)) return "";

  const securityRe =
    /(?:异常登录|异地登录|安全告警|安全提醒|密码被修改|unauthorized|suspicious|security\s*alert)/iu;
  const billingRe =
    /(?:账单|扣费|扣款|付款|续费|发票|信用卡|退款|invoice|billing|payment|charged|receipt)/iu;
  const expiryRe = /(?:到期|过期|截止|提醒|deadline|expir|renewal)/iu;
  const successRe =
    /(?:发版|上线|发布|已完成|完成|已闭环|闭环|全绿|通过|交付|已就绪|已生效|已修复|released|deployed|passed|completed)/iu;
  const failureRe = /(?:失败|报错|异常|未通过|崩溃|中断|VETO|BLOCKED|error|failed|crash)/iu;
  const explicitReleaseFailureRe =
    /(?:发布|上线|发版|构建|部署|测试|同步|推送|执行|任务|校验).{0,6}(?:失败|报错|异常|未通过|打回)/iu;
  const stripBenignFixMentions = (sample: string): string =>
    sample.replace(
      /(?:修复|解决|消除|根治|兜底|处理|防|避免|拦截|屏蔽)[^，,。；;\n]{0,16}(?:失败|报错|异常|错误|error|failed)/giu,
      "",
    );

  // High-risk security alert always takes top priority
  if (securityRe.test(text)) return "⚠️";

  // Prioritize the headline / first sentence so a passing mention of "失败重试" or "error handling"
  // later in a delivery/completion summary never overrides a clear ✅ outcome.
  const firstClause = (text.split(/[\n。！？!?]/)[0] ?? "").trim();
  if (firstClause) {
    if (billingRe.test(firstClause)) return "💳";
    if (expiryRe.test(firstClause)) return "⏰";
    const firstNormalized = stripBenignFixMentions(firstClause);
    if (explicitReleaseFailureRe.test(firstNormalized)) return "⚠️";
    if (successRe.test(firstClause)) return "✅";
    if (failureRe.test(firstNormalized)) return "⚠️";
  }

  // Fallback to full body when the headline carries no clear semantic anchor
  if (billingRe.test(text)) return "💳";
  if (expiryRe.test(text)) return "⏰";
  if (successRe.test(text)) return "✅";
  if (failureRe.test(stripBenignFixMentions(text))) return "⚠️";
  return "";
}

const STRIPPED_INTERNAL_LINK_SENTINEL = "\uE000";
const INTERNAL_NAV_LINK_LABEL_RE =
  /^(?:查看|打开|进入|跳转|点击|戳|原会话|会话|总控会话|品控会话|view\b|open\b|click\b|see\b)/iu;

function degradeInternalLinksForPlainText(input: string): string {
  let text = input;

  // 1. Degrade paseo:// markdown links: strip navigational action links (marked with sentinel),
  //    keep readable entity labels when the link text itself carries meaning.
  text = text.replace(/\[([^\]]*)\]\(paseo:\/\/[^)]+\)/gi, (_m, label: string) => {
    const cleanLabel = label.trim();
    if (!cleanLabel || INTERNAL_NAV_LINK_LABEL_RE.test(cleanLabel)) {
      return STRIPPED_INTERNAL_LINK_SENTINEL;
    }
    return cleanLabel;
  });

  // 2. Degrade bare paseo:// URLs: preserve explanatory prose context (avoid broken sentences like "保留 跳转")
  //    while stripping standalone navigational URLs inside brackets or trailing cues.
  text = text.replace(
    /paseo:\/\/[^\s)）\]】>，,。；;！!？?]+/gi,
    (match: string, offset: number, full: string) => {
      const before = full.slice(Math.max(0, offset - 12), offset);
      const after = full.slice(offset + match.length, offset + match.length + 12);
      const insideBrackets = /[（(]\s*$/.test(before) && /^\s*[)）]/.test(after);
      const isExplanatoryContext =
        !insideBrackets &&
        (/(?:支持|保留|通过|使用|包含|附带|点击|用|将|把)\s*$/u.test(before) ||
          /^\s*(?:链接|跳转|入口|地址|协议|格式|直达)/u.test(after));
      if (isExplanatoryContext) {
        return "Paseo 会话链接";
      }
      return STRIPPED_INTERNAL_LINK_SENTINEL;
    },
  );

  // 3. Degrade file:// markdown links to clean basename/label, never leaking local paths.
  text = text.replace(/\[([^\]]*)\]\((file:\/\/[^)]+)\)/gi, (_m, label: string, rawUrl: string) => {
    const cleanLabel = label.replace(/[`*_]/g, "").trim();
    const extractBasename = (s: string): string => {
      const noHash = s.split("#")[0].split("?")[0].replace(/\/+$/, "");
      const parts = noHash.split("/");
      return (parts[parts.length - 1] || "").trim();
    };
    if (!cleanLabel || /^file:\/\//i.test(cleanLabel) || cleanLabel.startsWith("/") || cleanLabel.startsWith("~/")) {
      const base = extractBasename(cleanLabel && !/^file:\/\//i.test(cleanLabel) ? cleanLabel : rawUrl);
      return base || STRIPPED_INTERNAL_LINK_SENTINEL;
    }
    return cleanLabel.replace(/#L\d+(?:-L?\d+)?$/i, "");
  });

  // 4. Strip bare file:// URLs (replace with basename if a filename is present, else strip).
  text = text.replace(/file:\/\/[^\s)）\]】>，,。；;！!？?]+/gi, (rawUrl: string) => {
    const noHash = rawUrl.split("#")[0].split("?")[0].replace(/\/+$/, "");
    const base = (noHash.split("/").pop() || "").trim();
    return base && /\.[a-zA-Z0-9]{1,8}$/.test(base) ? base : STRIPPED_INTERNAL_LINK_SENTINEL;
  });

  if (!text.includes(STRIPPED_INTERNAL_LINK_SENTINEL)) {
    return text;
  }

  // 5. Remove parenthetical wrappers that only contained stripped internal links (plus optional cue words/separators),
  //    so "「大老板」（[查看总控会话](paseo://...)）" becomes "「大老板」" instead of "「大老板」（）".
  text = text.replace(
    /[ \t]*[（(]\s*(?:(?:详?见|点击|戳|查看|see|view)\s*[:：]?\s*)?(?:\uE000+(?:\s*(?:[/|、,，]|或)\s*\uE000+)*)\s*[)）]/gu,
    "",
  );

  // 6. Clean dangling separators inside mixed parentheticals, e.g. "（运行中，\uE000）" -> "（运行中）".
  text = text.replace(/([（(])[\s，,、；;：:/|·]*\uE000+[\s，,、；;：:/|·]*/g, "$1");
  text = text.replace(/[\s，,、；;：:/|·]*\uE000+[\s，,、；;：:/|·]*([)）])/g, "$1");

  // 7. Clean dangling conjunctions right before punctuation/EOL left by a stripped trailing link.
  text = text.replace(/[ \t]*(?:或|或者|及|以及)[ \t]*\uE000+(?=[ \t]*[。！？!?；;\n]|$)/gu, "");

  // 8. Remove remaining sentinels while smoothing adjacent horizontal whitespace.
  text = text.replace(/[ \t]*\uE000+[ \t]*(?=[，。；：！？、）)])/g, "");
  text = text.replace(/[ \t]+\uE000+[ \t]+/g, " ");
  text = text.replace(/\uE000+/g, "");

  return text;
}

/**
 * Strip Markdown syntax and internal paseo:// / file:// links into clean, readable plain text
 * suitable for external IM clients. Adds at most 1 restrained semantic emoji anchor
 * for proactive/approval/progress messages, and 0 emojis for regular assistant replies.
 */
export function formatPlainTextForBridge(
  rawText: string,
  event: ChannelBridgeEventType,
  opts?: { isProgressHeartbeat?: boolean; approvalCode?: string },
): string {
  let text = (rawText ?? "").replace(/\r\n/g, "\n").trim();

  // Remove fenced code block markers while keeping readable inner text
  text = text.replace(/```[a-zA-Z0-9_-]*\n?([\s\S]*?)```/g, "$1");

  // Gracefully degrade internal paseo:// and file:// links without leaving empty brackets
  text = degradeInternalLinksForPlainText(text);

  // Convert external markdown links [Title](https://...) -> Title：https://...
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/gi, (_m, label: string, url: string) => {
    const cleanLabel = label.trim();
    if (!cleanLabel || cleanLabel === url) return url;
    return `${cleanLabel}：${url}`;
  });

  // Remove markdown table separator rows and simplify pipe tables
  text = text
    .split("\n")
    .filter((line) => !/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line))
    .map((line) => {
      if (/^\s*\|.*\|\s*$/.test(line)) {
        const cells = line
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((c) => c.trim())
          .filter(Boolean);
        return cells.length > 0 ? `· ${cells.join(" | ")}` : "";
      }
      return line;
    })
    .join("\n");

  // Strip headings, bold/italic, inline code, blockquotes
  text = text.replace(/^\s*#{1,6}\s+/gm, "");
  text = text.replace(/\*\*([^*]+)\*\*/g, "$1");
  text = text.replace(/__([^_]+)__/g, "$1");
  text = text.replace(/`([^`]+)`/g, "$1");
  text = text.replace(/^\s*>\s?/gm, "");

  // Normalize markdown list bullets to clean "· "
  text = text.replace(/^\s*[-*•]\s+/gm, "· ");

  // Clean up residual empty brackets (preserving function call parens like foo()),
  // double punctuation (e.g. "：。" / "，。"), and excessive whitespace
  text = text
    .replace(/(?<![A-Za-z0-9_$])[ \t]*\(\s*\)/g, "")
    .replace(/[ \t]*\(\s+\)/g, "")
    .replace(/[ \t]*（\s*）/g, "")
    .replace(/[ \t]*\[\s*\]/g, "")
    .replace(/[ \t]*【\s*】/g, "")
    .replace(/[：:]\s*。|：\s*\./g, "。")
    .replace(/[，,、；;]\s*[。.]/g, "。")
    .replace(/。{2,}/g, "。")
    .split("\n")
    .map((line) => line.replace(/[ \t]{2,}/g, " ").trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  const emoji = pickSemanticAnchorEmoji(event, text, opts?.isProgressHeartbeat);
  if (emoji && text && !text.startsWith(emoji)) {
    text = `${emoji} ${text}`;
  }

  if (event === "approval" && opts?.approvalCode && !text.includes(`确认 ${opts.approvalCode}`)) {
    text = `${text}\n\n回「确认 ${opts.approvalCode}」放行，或回「取消」拒绝。`;
  }

  return text;
}

const DECISION_FOOTER_RE =
  /\n\n((?:直接回「选A」或「选B」（多条待办时可附短码，如「选A \d{4}」），回「取消」中止。|回「(?:选A \/ 选B」或「)?确认 \d{4}」[^\n]{0,48}))$/u;

export function truncatePlainTextForBridge(
  plainText: string,
  maxChars = MAX_BRIDGE_PLAIN_TEXT_CHARS,
): { text: string; truncated: boolean } {
  const normalized = plainText
    .replace(/[：:]\s*。|：\s*\./g, "。")
    .replace(/[，,、；;]\s*[。.]/g, "。")
    .replace(/。{2,}/g, "。")
    .trim();
  if (normalized.length <= maxChars) {
    return { text: normalized, truncated: false };
  }

  // T-042: Always preserve trailing 4-digit confirmation/decision footer so short codes are never clipped.
  const footerMatch = DECISION_FOOTER_RE.exec(normalized);
  if (footerMatch) {
    const footer = footerMatch[1];
    const bodyOnly = normalized.slice(0, footerMatch.index).trimEnd();
    const budget = maxChars - footer.length - 2;
    if (budget >= 60) {
      const clippedBody = truncatePlainTextForBridge(bodyOnly, budget);
      return {
        text: `${clippedBody.text}\n\n${footer}`,
        truncated: true,
      };
    }
  }

  const suffix = "…";
  const cutLen = Math.max(40, maxChars - suffix.length);
  const candidate = normalized.slice(0, cutLen);
  // Prefer breaking on a sentence boundary or newline in the latter 45% for natural endings
  const minBreak = Math.floor(cutLen * 0.55);
  let bestBreak = -1;
  for (let i = candidate.length - 1; i >= minBreak; i -= 1) {
    if (candidate[i] === "\n" || /[。！？!?]/.test(candidate[i])) {
      bestBreak = i + (candidate[i] === "\n" ? 0 : 1);
      break;
    }
  }
  if (bestBreak >= minBreak) {
    const body = candidate
      .slice(0, bestBreak)
      .trimEnd()
      .replace(/[：:，,、；;]+$/, "")
      .trimEnd();
    if (body) {
      const endsCleanly = /[。！？!?…]$/.test(body);
      return {
        text: endsCleanly ? body : `${body}${suffix}`,
        truncated: true,
      };
    }
  }
  const body = candidate
    .trimEnd()
    .replace(/[：:，,、；;]+$/, "")
    .trimEnd();
  return {
    text: `${body}${suffix}`,
    truncated: true,
  };
}

function parseHHMMToMinutes(hhmm: string | undefined, fallbackMin: number): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec((hhmm ?? "").trim());
  if (!m) return fallbackMin;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return fallbackMin;
  return h * 60 + min;
}

/**
 * Determine whether `now` falls within quiet hours [startHHMM, endHHMM), supporting overnight spans (e.g. 23:30-08:00).
 */
export function isWithinQuietHours(now: Date, startHHMM: string, endHHMM: string): boolean {
  const start = parseHHMMToMinutes(startHHMM, 23 * 60 + 30);
  const end = parseHHMMToMinutes(endHHMM, 8 * 60);
  if (start === end) return false;
  const cur = now.getHours() * 60 + now.getMinutes();
  if (start > end) {
    // Overnight window, e.g. 23:30 -> 08:00
    return cur >= start || cur < end;
  }
  return cur >= start && cur < end;
}

const HIGH_RISK_QUIET_BYPASS_RE =
  /(?:异常登录|异地登录|安全告警|安全提醒|高危告警|密码被修改|盗刷|大额扣费|异常扣费|扣款失败|欠费停机|熔断|人工接管|预算审批|unauthorized|suspicious|security\s*alert|charge\s*failed|circuit\s*break)/iu;

export function isHighRiskOutboundBypass(
  event: ChannelBridgeEventType,
  text: string,
  bypassQuietHours?: boolean,
): boolean {
  if (bypassQuietHours === true) return true;
  if (event === "approval" || event === "assistant_reply") return true;
  return HIGH_RISK_QUIET_BYPASS_RE.test(text);
}

/**
 * Strict Sentinel approval command parser for external channels.
 * Ambiguous replies like "好" / "嗯" / "行" / "ok" / bare "确认" NEVER match.
 */
export function parseExternalApprovalCommand(text: string): ExternalApprovalCommand | null {
  const clean = (text ?? "").trim();
  if (!clean) return null;

  const approveMatch = /^(?:确认|同意|批准|放行|approve)\s+(\d{4})$/i.exec(clean);
  if (approveMatch) {
    return { action: "approve", code: approveMatch[1] };
  }

  const rejectMatch = /^(?:取消|拒绝|不同意|不批准|reject|cancel)(?:\s+(\d{4}))?$/i.exec(clean);
  if (rejectMatch) {
    return { action: "reject", ...(rejectMatch[1] ? { code: rejectMatch[1] } : {}) };
  }

  return null;
}

/**
 * Parse external or chat decision reply for delegated task callbacks:
 * - "确认 4821" / "approve 4821" -> approve (required for approval/permission)
 * - "取消" / "拒绝 4821" -> reject
 * - "选A" / "方案B" / "4821 选A" / "按方案1来" -> choose (allowed ONLY for kind="decision", NEVER for approval/permission)
 * Vague replies ("好"/"嗯"/"行"/"ok") ALWAYS return null.
 */
export function parseExternalDecisionReply(text: string): ExternalDecisionReply | null {
  const approval = parseExternalApprovalCommand(text);
  if (approval) return approval;

  const clean = (text ?? "").trim();
  if (!clean) return null;

  // Optional leading OR trailing 4-digit code + choice expression, e.g. "4821 选A", "选A 3255", "选方案B 1574", "按方案1"
  const choiceMatch =
    /^(?:(\d{4})\s+)?(?:(?:选|选择|用|按|走|采用|拍板)\s*(?:方案\s*)?([A-Za-z1-9]|第[一二三四])(?:方案)?|方案\s*([A-Za-z1-9])(?:\s*(?:吧|来|可以|行|走起))?)(?:\s+(\d{4}))?$/iu.exec(
      clean,
    );
  if (choiceMatch) {
    if (choiceMatch[1] && choiceMatch[4]) return null;
    const code = choiceMatch[1] || choiceMatch[4];
    return {
      action: "choose",
      ...(code ? { code } : {}),
      choiceText: clean,
    };
  }

  return null;
}

const EXPLICIT_ESCALATE_HEADER_RE =
  /(?:^|\n)\s*(?:[-*•>#]\s*)?(?:\*\*|__)?\[ESCALATE\](?:\*\*|__)?/iu;

const EXPLICIT_NO_ACTION_NEEDED_RE =
  /(?:无需回复|不用回复|不必回复|无需老板(?:拍板|确认|批示|操作|处理)|无需(?:额外)?(?:拍板|确认|审批|操作|处理)|不需要(?:回复|拍板|确认|审批|操作)|仅供知悉|仅供参考|仅作同步|仅作汇报|当前无待办|无待拍板|暂无待拍板)/iu;

const CONDITIONAL_DEFAULT_BRANCH_RE =
  /(?:^|[，,；;：:\s])(?:若|如果|假如|如(?:按|选|维持|采用|保持|继续|不|无需)|否则|不回复则|默认(?:按|走|执行|采用|维持)|按现状|维持现状)/u;

const GOVERNANCE_REPORT_RE =
  /(?:已记入|已入账|已落盘|已写入|已归档|已同步|已更新|已闭环|已完成交付|已热重载生效|已全部通过|已上线闭环|已生效|已记录至|已补充至|已纳入|铁律|规范|治理汇报|规则已|制度已|原则如下|ADR-\d+[^\n]{0,20}(?:已|落盘|入账|记入|生效))/iu;

const DIRECT_DECISION_REQUEST_RE =
  /(?:(?:请|麻烦|烦请)(?:老板|您|你)?(?:拍板|批示|定夺|选择方案|选择|选一下|定一下|确认一下|(?:一键|先|帮忙|协助)?确认|选\s*[A-Za-z1-9]|决定(?:是否|选)|确认\s*是否(?:开启|执行|合并|上线|推送|删除|发送|批准|放行|继续|按|采用|一并|纳入|调整|同步|保留|启用|关闭))|(?:请|麻烦|烦请)(?:老板|您|你)?(?:直接|先)?回复\s*(?:[^。！？!?\n]{0,12}?)?(?:[「『"“']?(?:方案|选项|选\s*[A-Za-z1-9]|[A-D](?:\s*[/或还是]\s*[A-D])?|确认|同意)|确认|选择)|(?:请|麻烦)?(?:老板|您|你)(?:看|看看|确认|决定)?是否需要|(?:请|麻烦|烦请)(?:老板|您|你)?(?:在|从)[^。！？!?\n]{0,16}(?:选|挑|拍板|确认)|批复后\s*(?:立刻|立即|马上|即刻|即|再)?(?:启动|执行|推进|落地|实施|开工|上线|发布)|是否同意|你看选哪个|你选哪个|选哪(?:个|种|套)|按哪个(?:方案|方向)|倾向(?:哪个|哪套|哪边|方案\s*[A-Za-z1-9])|需要(?:你|您|老板)(?:现在|立即|尽快|先|来)?(?:确认|拍板|授权|决定|批示)(?:一下|是否|选|方案|[：:。！？!?]|$)|等待(?:你|您|老板)(?:拍板|批示|确认|定夺|选择))/iu;

const CONDITIONAL_PREMISE_RE = /(?:^|[，,；;：:\s])(?:若|如果|假如|如遇|一旦|万一)/u;

const DEFERRED_FUTURE_CALLBACK_RE =
  /(?:(?:将|会|届时|随后|再)(?:立即|马上|即刻|第一时间)?(?:回传|通知|上报|提交|提醒|触发|发起|请示|汇报)|(?:将|会|届时|随后|再)\s*(?:立即|马上|即刻|第一时间)?$)/u;

const PURE_DISPATCH_ACK_RE =
  /(?:已(?:立即|即刻|马上|按(?:方案\s*[A-Za-z1-9]|指示|批示|增量))?(?:派发|下发|转交|移交|分派|调度)|收到[^\n。！？!?]{0,20}(?:批示|指示|确认|回复)[，,、\s]*(?:已|正在)[^\n。！？!?]{0,20}(?:派发|推进|执行|落地|启动)|已在途(?:执行|处理|推进)|已按(?:方案\s*[A-Za-z1-9]|增量派发|原计划)(?:执行|推进|启动))/iu;

const PURE_DISPATCH_FOLLOWUP_RE =
  /(?:(?:结果|执行|处理|核查|实测|完工|回传)[^\n。！？!?]{0,18}(?:返回后|完成后|出来后|到位后|落地后)[^\n。！？!?]{0,16}(?:汇报|同步|通知|告知|回传)|有结果(?:后)?(?:立即|马上|第一时间)?(?:汇报|同步|通知)|完成后(?:立即|马上|第一时间)?(?:汇报|同步|通知)|正在(?:执行|推进|处理)中|在途执行)/iu;

const TAIL_STRUCTURAL_DECISION_CUE_RE =
  /(?:[？?]|(?:请|麻烦|烦请)(?:老板|您|你)?(?:一键|先|帮忙|协助)?(?:确认|拍板|批示|定夺|回复|选择|选|决定|告知(?:选|是否|倾向))|(?:回复|选)\s*[「『"“']?(?:方案|选项|选\s*[A-Za-z1-9]|[A-D]|确认|同意)|方案\s*[A-D]\s*(?:\/|或|还是|vs\.?)\s*(?:方案\s*)?[A-D]|批复后|确认后\s*(?:立刻|立即|马上|即刻|即|再)?(?:启动|执行|推进|落地|实施|开工|上线)|待(?:您|你|老板)(?:确认|拍板|批示|定夺))/iu;

const META_OR_CONDITIONAL_PREFIX_RE =
  /(?:若|如果|假如|一旦|当|每当|凡|凡是|遇到|未来|以后|后续|涉及|包含|含|出现|触发|关于|针对|对于|误判为|判定为|作为|规范|铁律|原则|规则|禁止|严禁|防止|避免|要求|规定)[^，,。！？!?\n]{0,10}$/u;

const EXPLICIT_OPTION_LABEL_RE =
  /^(?:(?:方案|选项|策略|方向|路径|版本|Option)\s*[A-Za-z1-9一二三四](?:[（(][^）)]{1,16}[）)])?)/iu;

const LETTER_OPTION_LABEL_RE = /^([A-D])[.、:：）)]\s+(\S.+)$/u;

function stripCodeAndQuotedMetaForDecisionCheck(text: string): string {
  let out = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]+`/g, " ")
    // T-056: Strip Markdown bold/italic wrappers (**...**, __...__) before matching decision cues
    // so formatted prompts like "请回复 **「方案 A / 方案 B」**" or "请确认 **是否一并纳入**" are never missed.
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/(?<!\w)__([^_\n]+)__(?!\w)/g, "$1")
    .replace(/\*\*/g, "");
  // Strip quoted meta-references preceded by meta-discussion cues (e.g. 含「拍板」「A/B 选项」, 将「请老板批示」写入)
  out = out.replace(
    /(?:含|包含|带有|出现|涉及|遇到|针对|关于|将|把|对|类似|例如|如|比如)\s*(?:[「『"“'《][^」』"”'》\n]{1,64}[」』"”'》]\s*(?:[、,，/或和与]\s*)?)+(?:\s*(?:字样|关键词|短语|模板|示例|规则|规范|铁律|提示|文案|信封))?/gu,
    " ",
  );
  // Strip quoted phrases directly followed by meta-nouns
  out = out.replace(
    /[「『"“'《][^」』"”'》\n]{1,64}[」』"”'》]\s*(?:字样|关键词|短语|模板|示例|规则|规范|铁律|提示|文案|信封)/gu,
    " ",
  );
  return out;
}

function hasDirectDecisionRequest(text: string): boolean {
  const clauses = text
    .split(/[\n。！？!?]+/u)
    .map((c) => c.trim())
    .filter(Boolean);
  for (const clause of clauses) {
    // Check sub-clauses split by commas/semicolons so "如果没问题，请老板拍板" still passes
    // while "未来遇到需要老板拍板的方案" is rejected by the prefix right before the match.
    const re = new RegExp(DIRECT_DECISION_REQUEST_RE.source, "giu");
    let match: RegExpExecArray | null;
    while ((match = re.exec(clause)) !== null) {
      const prefix = clause.slice(Math.max(0, match.index - 18), match.index);
      const localPrefix = prefix.split(/[，,；;：:]/u).pop() ?? prefix;
      if (META_OR_CONDITIONAL_PREFIX_RE.test(localPrefix)) {
        continue;
      }
      // T-059: Exclude whole-clause conditional future commitments like
      // "若满额将立即回传请您确认撤单" or "如遇异常，届时会再通知您确认".
      const fullBeforeMatch = clause.slice(0, match.index);
      if (
        CONDITIONAL_PREMISE_RE.test(fullBeforeMatch) &&
        DEFERRED_FUTURE_CALLBACK_RE.test(fullBeforeMatch)
      ) {
        continue;
      }
      // Also guard against descriptive nouns after "需要老板拍板的..." (e.g. "需要老板拍板的事项/场景/规则")
      const after = clause.slice(match.index + match[0].length, match.index + match[0].length + 8);
      if (/^的(?:事项|场景|情况|规则|规范|选项|方案|汇报|提醒|推送|消息)/u.test(after)) {
        continue;
      }
      return true;
    }
  }
  return false;
}

/**
 * T-056: Structural tail-cue check used exclusively when ≥2 explicit options are already present
 * and there is no unconditional "no reply / no action" veto.
 */
function hasTailDecisionCue(tailText: string): boolean {
  if (!tailText.trim()) return false;
  if (hasDirectDecisionRequest(tailText)) return true;

  const clauses = tailText
    .split(/[\n。！!]+/u)
    .map((c) => c.trim())
    .filter(Boolean);
  for (const clause of clauses) {
    if (GOVERNANCE_REPORT_RE.test(clause) && !/[？?]/u.test(clause)) {
      continue;
    }
    const re = new RegExp(TAIL_STRUCTURAL_DECISION_CUE_RE.source, "giu");
    let match: RegExpExecArray | null;
    while ((match = re.exec(clause)) !== null) {
      const prefix = clause.slice(Math.max(0, match.index - 18), match.index);
      const localPrefix = prefix.split(/[，,；;：:]/u).pop() ?? prefix;
      if (META_OR_CONDITIONAL_PREFIX_RE.test(localPrefix)) {
        continue;
      }
      const after = clause.slice(match.index + match[0].length, match.index + match[0].length + 8);
      if (/^的(?:事项|场景|情况|规则|规范|选项|方案|汇报|提醒|推送|消息)/u.test(after)) {
        continue;
      }
      return true;
    }
  }
  return false;
}

const STRONG_MISROUTE_PHRASE_RE =
  /(?:被?误路由|路由(?:有误|错[了误]|偏差|跑偏)|派错(?:了|项目|公司|目录|工单)|分流(?:有误|错[了误])|错派(?:到|至|给)|走偏(?:到|至))/iu;

const DIRECT_THIS_REQUEST_MISROUTED_RE =
  /(?:本次|该|此|这条|当前)(?:请求|任务|指令|工单|消息).{0,20}(?:被?误路由|派错|错派|分流(?:有误|错[了误])|路由(?:有误|错[了误]))/iu;

const OUT_OF_SCOPE_REJECTION_RE =
  /(?:非本(?:项目|公司|仓库|系统|部门)(?:业务|职责|范围)?|不属于本(?:项目|公司|仓库|系统)|不在本(?:项目|公司|仓库)(?:职责|范围)内|本(?:项目|公司)不负责|未作越界查改|无权越界|不归本(?:项目|公司)管)/iu;

const REROUTE_SUGGESTION_RE =
  /(?:请\s*(?:Paseo\s*Bot|管家)?\s*(?:改派|转发|转交|重新(?:路由|分流|派发))|建议(?:改派|转发|转交|移交)(?:至|到|给)?|应(?:由|该)(?:改派|转交|转发|移交)?(?:至|到|给)|请(?:改派|转发|转交|移交)(?:至|到|给)|(?:改派|转发|转交|移交)(?:至|到|给)对应(?:项目|公司|工作区))/iu;

const GENERIC_REROUTE_PLACEHOLDERS = new Set([
  "对应项目",
  "目标项目",
  "相关项目",
  "其他项目",
  "对应公司",
  "目标公司",
  "对应工作区",
  "对应项目组",
  "对应仓库",
  "paseo bot",
  "paseobot",
  "管家",
  "通用管家",
]);

/**
 * T-051: High-confidence detector for downstream Lead replies rejecting a misrouted request
 * (e.g. "本次请求被误路由到了 AlphaProject，非本项目业务，未作越界查改，请 Paseo Bot 改派至对应项目核查").
 * Deliberately rejects completion/governance reports discussing routing bugfixes.
 */
export function detectMisroutedRejection(text: string): boolean {
  const clean = (text ?? "").replace(/\r\n/g, "\n").trim();
  if (!clean || clean.length < 8) return false;

  const stripped = stripCodeAndQuotedMetaForDecisionCheck(clean);
  if (!stripped.trim()) return false;

  const hasStrongMisroute = STRONG_MISROUTE_PHRASE_RE.test(stripped);
  const hasDirectMisroute = DIRECT_THIS_REQUEST_MISROUTED_RE.test(stripped);
  const hasOutOfScope = OUT_OF_SCOPE_REJECTION_RE.test(stripped);
  const hasRerouteSuggestion = REROUTE_SUGGESTION_RE.test(stripped);

  if (hasOutOfScope && hasRerouteSuggestion) return true;
  if (hasStrongMisroute && (hasOutOfScope || hasRerouteSuggestion || hasDirectMisroute)) {
    return true;
  }
  return false;
}

export interface RerouteTargetHints {
  targets: string[];
  agentIds: string[];
}

/**
 * T-051: Extract candidate target project paths/names and optional Lead/Agent IDs from a
 * misrouted rejection reply, excluding the rejecting project's own cwd/names.
 */
export function extractRerouteTargetHints(
  text: string,
  opts?: {
    excludeCwds?: readonly string[];
    excludeNames?: readonly string[];
  },
): RerouteTargetHints {
  const clean = (text ?? "").replace(/\r\n/g, "\n").trim();
  if (!clean) return { targets: [], agentIds: [] };

  const excludedLower = new Set<string>();
  for (const rawCwd of opts?.excludeCwds ?? []) {
    const trimmed = (rawCwd ?? "").trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed).toLowerCase();
    excludedLower.add(trimmed.toLowerCase());
    excludedLower.add(resolved);
    const base = path.basename(resolved).toLowerCase();
    if (base) excludedLower.add(base);
  }
  for (const rawName of opts?.excludeNames ?? []) {
    const trimmed = (rawName ?? "").trim().toLowerCase();
    if (trimmed) excludedLower.add(trimmed);
  }

  const isExcluded = (candidate: string): boolean => {
    const norm = candidate.trim().toLowerCase();
    if (!norm || norm.length < 2) return true;
    if (GENERIC_REROUTE_PLACEHOLDERS.has(norm)) return true;
    if (/^(?:对应|目标|相关|其他)(?:项目|公司|工作区|仓库|项目组|负责人)/.test(norm)) return true;
    if (excludedLower.has(norm)) return true;
    if (norm.startsWith("/") || norm.startsWith("~/")) {
      const base = path.basename(norm).toLowerCase();
      if (excludedLower.has(base)) return true;
    }
    for (const ex of excludedLower) {
      if (ex.length >= 4 && (norm === ex || norm.includes(ex) || ex.includes(norm))) {
        return true;
      }
    }
    return false;
  };

  const targets: string[] = [];
  const seenTargets = new Set<string>();
  const pushTarget = (raw: string | undefined) => {
    const cleaned = (raw ?? "")
      .trim()
      .replace(/^[`"'「《【(\[]+|[`"'」》】)\],，。；;:：]+$/gu, "")
      .trim();
    if (!cleaned || isExcluded(cleaned)) return;
    const key = cleaned.toLowerCase();
    if (seenTargets.has(key)) return;
    seenTargets.add(key);
    targets.push(cleaned);
  };

  const agentIds: string[] = [];
  const seenIds = new Set<string>();
  const pushAgentId = (raw: string | undefined) => {
    const cleaned = (raw ?? "").trim().toLowerCase();
    if (!cleaned || seenIds.has(cleaned)) return;
    seenIds.add(cleaned);
    agentIds.push(cleaned);
  };

  const rerouteVerbRe =
    /(?:改派|转发|转交|移交|重派|重新(?:路由|分流|派发)|交由|交给|派给|路由)(?:至|到|给)?/giu;
  const windows: string[] = [];
  for (const m of clean.matchAll(rerouteVerbRe)) {
    const start = (m.index ?? 0) + m[0].length;
    windows.push(clean.slice(start, start + 140));
  }

  const pathRe = /(?:~\/|\/Users\/|\/home\/|\/opt\/|\/var\/|\/private\/)[^\s,，。；;'"`（）()\]】]+/g;
  const quotedNameRe =
    /(?:`([^`\n]{2,64})`|「([^」\n]{2,48})」|《([^》\n]{2,48})》|"([^"\n]{2,48})"|\*\*([^*\n]{2,48})\*\*)/g;
  const agentIdRe =
    /(?:agent(?:Id)?|lead(?:\s*id)?|会话(?:\s*id)?)\s*[:：]?\s*`?([0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?)`?/gi;

  for (const win of windows) {
    for (const pm of win.matchAll(pathRe)) {
      pushTarget(pm[0]);
    }
    for (const qm of win.matchAll(quotedNameRe)) {
      const val = qm[1] || qm[2] || qm[3] || qm[4] || qm[5];
      if (!val) continue;
      if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?$/i.test(val.trim())) {
        pushAgentId(val);
      } else {
        pushTarget(val);
      }
    }
    for (const am of win.matchAll(agentIdRe)) {
      pushAgentId(am[1]);
    }
  }

  return { targets, agentIds };
}

/**
 * T-055: Distinguish unconditional "no action / no reply needed" vetoes (e.g. "本条仅作同步，无需回复")
 * from conditional default-branch clauses inside an A/B decision prompt (e.g. "若按现状执行方案 B 则本项已闭环，无需额外操作").
 */
function hasUnconditionalNoActionVeto(text: string): boolean {
  const segments = text
    .split(/[\n。！？!?；;]+/u)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const seg of segments) {
    const re = new RegExp(EXPLICIT_NO_ACTION_NEEDED_RE.source, "giu");
    let match: RegExpExecArray | null;
    while ((match = re.exec(seg)) !== null) {
      const before = seg.slice(0, match.index);
      if (CONDITIONAL_DEFAULT_BRANCH_RE.test(before)) {
        continue;
      }
      return true;
    }
  }
  return false;
}

/**
 * Detect whether a downstream agent reply explicitly asks the owner to make a decision / pick an option.
 * T-042: Strictly requires an actual decision request / question / line-start `[ESCALATE]` envelope,
 * rejecting declarative governance reports, recorded rules, or "无需回复/无需确认" summaries.
 * T-051: Misrouted rejection replies are handled by zero-confirmation auto-rerouting and MUST NOT trigger pending decisions.
 * T-055: When ≥2 explicit options + direct decision invitation are present, conditional default-branch clauses
 * (e.g. "若按现状执行方案 B 则本项已闭环，无需额外操作") must NOT falsely veto capture.
 */
export function detectPendingDecisionFromReply(text: string): boolean {
  const clean = (text ?? "").replace(/\r\n/g, "\n").trim();
  if (!clean || clean.length < 8) return false;
  if (detectMisroutedRejection(clean)) return false;

  const stripped = stripCodeAndQuotedMetaForDecisionCheck(clean);
  if (!stripped.trim()) return false;

  const hasExplicitEscalate = EXPLICIT_ESCALATE_HEADER_RE.test(stripped);

  // Separate non-option narrative lines so an option description like "方案 A：自动执行无需确认"
  // does not falsely veto a real decision request.
  const nonOptionText = stripped
    .split("\n")
    .filter((line) => {
      const norm = line
        .trim()
        .replace(/^(?:[-*+•·>]|\d+\.)\s+/u, "")
        .replace(/^#{1,6}\s+/, "")
        .replace(/\*\*|__/g, "")
        .trim();
      return !EXPLICIT_OPTION_LABEL_RE.test(norm) && !LETTER_OPTION_LABEL_RE.test(norm);
    })
    .join("\n");

  const hasDirectRequest = hasDirectDecisionRequest(stripped);
  const extractedOptions = extractDecisionOptions(clean);
  const hasMultipleOptions = extractedOptions.options.length >= 2;
  const tailNonOptionLines = nonOptionText
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-4)
    .join("\n");
  const hasTailCue = hasTailDecisionCue(tailNonOptionLines);
  const hasUnconditionalVeto = hasUnconditionalNoActionVeto(nonOptionText);
  const hasStructuralMultiOptionDecision =
    hasMultipleOptions && hasTailCue && !hasUnconditionalVeto;

  // Explicit "no action / no reply needed" in the main narrative vetoes pending-decision capture
  // unless it is purely a conditional default branch alongside ≥2 options + decision cue,
  // or an explicit [ESCALATE] envelope also asks the owner directly.
  if (EXPLICIT_NO_ACTION_NEEDED_RE.test(nonOptionText)) {
    const isConditionalOnlyWithOptions =
      hasMultipleOptions && (hasDirectRequest || hasTailCue) && !hasUnconditionalVeto;
    if (!isConditionalOnlyWithOptions && (!hasExplicitEscalate || !hasDirectRequest)) {
      return false;
    }
  }

  if (hasExplicitEscalate) {
    return true;
  }

  if (hasStructuralMultiOptionDecision) {
    return true;
  }

  if (!hasDirectRequest) {
    return false;
  }

  // T-059: Hard guardrail for pure dispatch acknowledgments without [ESCALATE] or ≥2 explicit options
  // (e.g. "已立即派发实盘执行组按方案 B 执行…", "收到两项批示，已按增量派发推进…结果返回后汇报").
  if (!hasMultipleOptions && PURE_DISPATCH_ACK_RE.test(nonOptionText)) {
    const tailTwoLines = nonOptionText
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(-2)
      .join("\n");
    if (PURE_DISPATCH_FOLLOWUP_RE.test(nonOptionText) || !hasDirectDecisionRequest(tailTwoLines)) {
      return false;
    }
  }

  // If the text is predominantly a governance/completion report (e.g. [HANDOFF]/[GATE]/已记入/规范/铁律)
  // AND the direct request is NOT in the final asking segment, treat it as declarative reporting.
  if (GOVERNANCE_REPORT_RE.test(nonOptionText)) {
    const tailLines = nonOptionText
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(-3)
      .join("\n");
    if (!hasDirectDecisionRequest(tailLines)) {
      return false;
    }
  }

  return true;
}

export interface ExtractedDecisionOptions {
  options: string[];
  recommendation?: string;
}

function cleanDecisionLine(line: string): string {
  return line
    .trim()
    .replace(/^#{1,6}\s+/, "")
    .replace(/^\s*>\s?/, "")
    .replace(/^(?:[-*+•·]|\d+[.、)])\s+(?:\[[ xX]\]\s+)?/u, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^(?:[-*+•·]|\d+[.、)])\s+(?:\[[ xX]\]\s+)?/u, "")
    .replace(/\s+/g, " ")
    .trim();
}

function clipSingleLine(text: string, maxChars: number): string {
  const clean = text.trim();
  if (clean.length <= maxChars) return clean;
  const slice = clean.slice(0, Math.max(16, maxChars - 1));
  const minBreak = Math.floor(slice.length * 0.6);
  let cut = -1;
  for (let i = slice.length - 1; i >= minBreak; i -= 1) {
    if (/[。！？!?；;，,、\s]/u.test(slice[i])) {
      cut = i + (/[。！？!?]/u.test(slice[i]) ? 1 : 0);
      break;
    }
  }
  const out = (cut >= minBreak ? slice.slice(0, cut) : slice)
    .trimEnd()
    .replace(/[：:，,、；;]+$/, "")
    .trimEnd();
  return /[。！？!?…]$/.test(out) ? out : `${out}…`;
}

/**
 * T-042: Extract explicit option lines (方案 A / 方案 B / 选项 1 / Option A / A. B.)
 * and optional recommendation line from a pending-decision reply so options are never lost.
 */
export function extractDecisionOptions(rawText: string): ExtractedDecisionOptions {
  const normalized = (rawText ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/```[\s\S]*?```/g, "\n")
    .trim();
  if (!normalized) return { options: [] };

  const rawLines = normalized.split("\n");
  const explicitOptions: string[] = [];
  const letterOptions: Array<{ letter: string; text: string }> = [];
  let recommendation: string | undefined;

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = cleanDecisionLine(rawLines[i]);
    if (!line) continue;
    if (/^---+$|^\*\*\*+$/.test(line)) continue;
    if (line.startsWith("|") && line.endsWith("|")) continue;

    // Handle multiple inline options on a single line, e.g.:
    // "方案 A：立即灰度上线；方案 B：明天上午发布。请老板拍板选 A 还是选 B。"
    const inlineParts = line
      .split(/(?=(?:方案|选项|Option)\s*[A-Za-z1-9一二三四](?:[（(][^）)]{1,16}[）)])?\s*[：:])/iu)
      .map((p) => p.trim())
      .filter(Boolean);
    if (
      inlineParts.length >= 2 &&
      inlineParts.every((p) => EXPLICIT_OPTION_LABEL_RE.test(p))
    ) {
      for (const part of inlineParts) {
        const trimmed = part
          .replace(/[；;。\s]*?(?:请(?:老板|你)?(?:拍板|批示|定夺|选择|选\s*[A-Za-z1-9])[^。！？!?]*[。！？!?]?|你看选哪个[？?]?)$/iu, "")
          .replace(/[；;]+$/, "")
          .trim();
        if (trimmed) explicitOptions.push(trimmed);
      }
      continue;
    }

    if (EXPLICIT_OPTION_LABEL_RE.test(line)) {
      let combined = line;
      // If this line is just a heading like "方案 A（推荐）" without a colon/body, merge next descriptive line(s)
      const afterLabel = line.replace(EXPLICIT_OPTION_LABEL_RE, "").replace(/^[：:\-\s]+/, "").trim();
      if (!afterLabel && i + 1 < rawLines.length) {
        const nextLine = cleanDecisionLine(rawLines[i + 1]);
        if (
          nextLine &&
          !EXPLICIT_OPTION_LABEL_RE.test(nextLine) &&
          !LETTER_OPTION_LABEL_RE.test(nextLine) &&
          !/^(?:决策落盘路径|触发原因|关键背景)[：:]/u.test(nextLine)
        ) {
          combined = `${line.replace(/[：:\s]+$/, "")}：${nextLine}`;
          i += 1;
        }
      }
      explicitOptions.push(combined);
      continue;
    }

    const letterMatch = LETTER_OPTION_LABEL_RE.exec(line);
    if (letterMatch) {
      letterOptions.push({ letter: letterMatch[1].toUpperCase(), text: line });
      continue;
    }

    if (
      !recommendation &&
      /^(?:推荐(?:方案|选项)?|建议(?:选择|采用)?|我的建议)[：:]/u.test(line)
    ) {
      recommendation = line;
    }
  }

  let options = explicitOptions;
  if (options.length === 0 && letterOptions.length >= 2) {
    const distinctLetters = new Set(letterOptions.map((item) => item.letter));
    if (distinctLetters.size >= 2) {
      options = letterOptions.map((item) => item.text);
    }
  }

  // Deduplicate identical option lines while preserving order
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const opt of options) {
    const key = opt.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(opt);
  }

  return {
    options: deduped.slice(0, 6),
    ...(recommendation ? { recommendation } : {}),
  };
}

const MULTI_OPTION_QUESTION_RE =
  /(?:方案\s*A\s*(?:vs\.?|VS\.?|还是|或|\/)\s*(?:方案\s*)?B|选\s*A\s*(?:还是|或|\/)\s*(?:选\s*)?B|你看选哪个|你选哪个|选哪(?:个|种|套)|按哪个(?:方案|方向))/iu;

/**
 * T-042: Build a concise yet complete pending-decision summary that ALWAYS preserves:
 * 1) concise context/trigger background,
 * 2) every extracted option line (e.g. 方案 A（推荐） / 方案 B), and
 * 3) an unambiguous footer tailored to multi-option choice vs single yes/no approval.
 */
export function buildPendingDecisionSummary(
  rawReply: string,
  shortCode: string,
  opts?: { maxChars?: number; fallbackTitle?: string },
): string {
  const maxChars = Math.max(320, opts?.maxChars ?? 900);
  const clean = (rawReply ?? "").replace(/\r\n/g, "\n").trim();
  const singleApprovalFooter = `回「确认 ${shortCode}」批准执行，回「取消」中止。`;
  const multiOptionFooter = `直接回「选A」或「选B」（多条待办时可附短码，如「选A ${shortCode}」），回「取消」中止。`;

  if (!clean) {
    const base = (opts?.fallbackTitle || "有事项待你拍板").trim();
    return `${base}\n\n${singleApprovalFooter}`;
  }

  const { options, recommendation } = extractDecisionOptions(clean);
  const isMultiOption = options.length >= 2 || MULTI_OPTION_QUESTION_RE.test(clean);
  const footer = isMultiOption ? multiOptionFooter : singleApprovalFooter;

  // Extract concise narrative/context lines (excluding option lines, pure envelope headers, and boilerplate footers)
  const narrativeLines: string[] = [];
  for (const rawLine of clean.replace(/```[\s\S]*?```/g, "\n").split("\n")) {
    const line = cleanDecisionLine(rawLine);
    if (!line) continue;
    if (/^---+$|^\*\*\*+$/.test(line)) continue;
    if (line.startsWith("|") && line.endsWith("|")) continue;
    if (EXPLICIT_OPTION_LABEL_RE.test(line) || LETTER_OPTION_LABEL_RE.test(line)) continue;
    if (/^(?:决策落盘路径|落盘路径)[：:]/u.test(line)) continue;
    if (/^(?:请(?:老板|你)?(?:批示|拍板)(?:选\s*A\s*(?:或|还是)\s*B)?[。！？!?]?)$/iu.test(line)) {
      continue;
    }
    const strippedHeader = line
      .replace(/^\[ESCALATE\]\s*(?:升级请求董事会（老板）拍板\s*[·：:]?\s*)?/iu, "")
      .trim();
    if (!strippedHeader) continue;
    narrativeLines.push(strippedHeader);
  }

  if (options.length > 0) {
    // Prioritize trigger reason / key background, keeping context tight so all options fit comfortably
    const bgCandidates = narrativeLines.filter(
      (l) => !recommendation || l !== recommendation,
    );
    const preferredBg = bgCandidates.filter((l) =>
      /^(?:触发原因|关键背景|背景|问题|摘要)[：:]/u.test(l),
    );
    const chosenBgLines = (preferredBg.length > 0 ? preferredBg : bgCandidates).slice(0, 2);
    const bgBudget = Math.min(180, Math.floor((maxChars - footer.length - 4) * 0.28));
    const bgText = chosenBgLines.length > 0
      ? clipSingleLine(chosenBgLines.join(" "), bgBudget)
      : clipSingleLine(opts?.fallbackTitle || "以下方案待你拍板：", bgBudget);

    const hasInlineRecommendation = options.some((o) => /(?:推荐|建议|recommended)/iu.test(o));
    const recLine =
      !hasInlineRecommendation && recommendation
        ? clipSingleLine(recommendation, 100)
        : undefined;

    const reserved =
      bgText.length +
      2 +
      footer.length +
      2 +
      (recLine ? recLine.length + 1 : 0) +
      options.length * 4;
    const perOptionBudget = Math.max(
      70,
      Math.min(220, Math.floor(Math.max(160, maxChars - reserved) / options.length)),
    );
    const formattedOptions = options.map((opt) => `· ${clipSingleLine(opt, perOptionBudget)}`);
    const middleLines = recLine ? [...formattedOptions, recLine] : formattedOptions;

    return `${bgText}\n\n${middleLines.join("\n")}\n\n${footer}`;
  }

  // No explicit multi-option list: preserve the core question/context up to 360 chars + footer
  const bodyBudget = Math.min(360, maxChars - footer.length - 4);
  const bodyText = clipSingleLine(
    narrativeLines.slice(0, 3).join(" ") || opts?.fallbackTitle || clean,
    bodyBudget,
  );
  return `${bodyText}\n\n${footer}`;
}

/**
 * T-046 / ADR-015: Build concise WeChat / chat push copy with a 24h Magic Approval Link
 * when `approvalPublicBaseUrl` is configured, keeping lightweight text fallback cues.
 */
export function buildMagicLinkApprovalPushText(input: {
  sourceGroup: string;
  title: string;
  linkUrl: string;
  shortCode: string;
  optionLabels?: readonly string[];
  options?: ReadonlyArray<{ label: string; description?: string }>;
  fallbackSummary?: string;
  kind: "approval" | "decision" | "permission";
}): string {
  const group = (input.sourceGroup || "项目组").trim();
  const rawTitle = (input.title || "").replace(/^(?:待你拍板|待确认)[：:]\s*/u, "").trim();

  const normalizeKey = (s: string) => s.toLowerCase().replace(/[\s·•\-—–()（）\[\]【】]/g, "");
  const isDuplicateTitle =
    !rawTitle ||
    normalizeKey(rawTitle) === normalizeKey(group) ||
    (normalizeKey(group).length >= 3 && normalizeKey(rawTitle) === normalizeKey(group).replace(/项目组$/, ""));

  let effectiveTitle = rawTitle;
  if (isDuplicateTitle && input.fallbackSummary?.trim()) {
    const firstSentence = input.fallbackSummary
      .replace(/\r\n/g, "\n")
      .split(/\n|[。！？!?]/u)
      .map((s) => s.replace(/[*`#>]/g, "").trim())
      .find((s) => s.length >= 4 && normalizeKey(s) !== normalizeKey(group));
    if (firstSentence) {
      effectiveTitle =
        firstSentence.length > 28 ? `${firstSentence.slice(0, 27).trimEnd()}…` : firstSentence;
    } else {
      effectiveTitle = "";
    }
  } else if (isDuplicateTitle) {
    effectiveTitle = "";
  }

  const structuredOptions: Array<{ label: string; description?: string }> =
    input.options && input.options.length > 0
      ? input.options
          .filter((o) => Boolean(o?.label?.trim()))
          .slice(0, 4)
          .map((o) => ({
            label: o.label.trim(),
            description: (o.description ?? "")
              .replace(/\r\n/g, " ")
              .replace(/[*`#>]/g, "")
              .replace(/\s+/g, " ")
              .trim(),
          }))
      : (input.optionLabels ?? [])
          .filter(Boolean)
          .slice(0, 4)
          .map((label) => ({ label: label.trim() }));

  const isMulti = structuredOptions.length >= 2;
  const titleSuffix = effectiveTitle ? `：${effectiveTitle}` : "";

  const lines: string[] = [];
  if (isMulti) {
    lines.push(`${group}有 ${structuredOptions.length} 个方案待你拍板${titleSuffix}`);
    for (const opt of structuredOptions) {
      if (opt.description) {
        const desc =
          opt.description.length > 56
            ? `${opt.description.slice(0, 55).trimEnd()}…`
            : opt.description;
        lines.push(`· ${opt.label}：${desc}`);
      } else {
        lines.push(`· ${opt.label}`);
      }
    }
    lines.push(`详情与一键决策（24小时有效）：${input.linkUrl}`);
    lines.push(`也可直接回「选A」/「选B」（附短码如「选A ${input.shortCode}」）或「取消」。`);
  } else {
    lines.push(`${group}有一项审批待你确认${titleSuffix}`);
    lines.push(`详情与一键决策（24小时有效）：${input.linkUrl}`);
    lines.push(`也可直接回「确认 ${input.shortCode}」批准执行，或回「取消」拒绝。`);
  }
  return lines.join("\n");
}

export function isProgressQueryCommand(text: string): boolean {
  const clean = (text ?? "").trim();
  return /^(?:进度|看进度|查进度|看明细|明细|详细点|执行到哪了|进展|状态|status|progress)[？?！!。]?$/i.test(
    clean,
  );
}

const RAW_TOOL_NAME_RE =
  /\b(?:run_command|read_file|view_file|edit_file|write_file|replace_file_content|multi_replace_file_content|grep_search|find_by_name|list_dir|search_web|invoke_subagent|define_subagent|manage_subagents|manage_task|send_message|run_workflow|call_mcp_tool|agent_company|mcp_[a-z0-9_]+|paseo_bot_[a-z0-9_]+)\b/gi;

/**
 * Strip system envelopes, file paths, URLs, and polite filler from raw prompts/titles,
 * returning a clean human-friendly task title (<= maxChars, cleanly terminated).
 */
export function humanizeTaskTitle(raw: string | null | undefined, maxChars = 24): string {
  let text = String(raw ?? "").replace(/\r\n/g, "\n").trim();
  if (!text) return "后台核查任务";

  // Strip leading system envelopes & bracketed dispatch headers (potentially multiple)
  for (let i = 0; i < 4; i += 1) {
    const next = text
      .replace(
        /^\s*(?:\[(?:来自[^\]]+|DISPATCH|HANDOFF|GATE|ESCALATE|BOARD\s+DIRECTIVE|CONTEXT\s+ROTATION|SWARM\s+MISSION|引用[：:][^\]]+|T-\d+[^\]]*|[A-Z0-9_ -]{2,20})\]\s*)+/i,
        "",
      )
      .replace(/^\s*(?:【[^】]{1,24}】\s*)+/u, "")
      .replace(/^\s*(?:原子工单派发|P0\s*紧急修复|任务|许愿|Bot Worker|Scout)\s*[·：:]\s*/iu, "")
      .trim();
    if (next === text) break;
    text = next;
  }

  // Pick first non-empty meaningful line
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !/^(?:-\s*)?(?:目标溯源|责任岗位|上游输入|允许写入范围|完结流向)[：:]/u.test(l));
  text = lines[0] ?? text;

  // Strip markdown formatting, URLs, and raw filesystem paths
  text = text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/(?:~\/|\/(?:Users|home|var|tmp|opt|etc)\/)\S+/g, "")
    .replace(/[`*_#>]/g, "")
    .replace(RAW_TOOL_NAME_RE, "")
    .replace(/\s+/g, " ")
    .trim();

  // Strip leading conversational filler while keeping action verb intact
  text = text
    .replace(/^(?:请|麻烦你?|帮我|给我|能不能|可以|想要|需要|我想)\s*(?:帮忙\s*)?/u, "")
    .trim();

  // Take only the first clause/sentence if multiple sentences exist
  const sentenceBreak = text.search(/[。！？!?;；]/u);
  if (sentenceBreak >= 4) {
    text = text.slice(0, sentenceBreak).trim();
  }

  // Clean trailing dangling punctuation
  const trimDangling = (s: string) =>
    s.replace(/[\s，,、:：;；\-—·（(\[【《“"'`]+$/u, "").trim();

  text = trimDangling(text);
  if (!text) return "后台核查任务";

  if (text.length <= maxChars) return text;

  // Prefer semantic cut at an internal comma/space/clause boundary within [maxChars*0.55, maxChars]
  const minCut = Math.max(6, Math.floor(maxChars * 0.55));
  const slice = text.slice(0, maxChars);
  let bestCut = -1;
  for (let i = slice.length - 1; i >= minCut; i -= 1) {
    if (/[，,、\s/|·\-—]/u.test(slice[i])) {
      bestCut = i;
      break;
    }
  }
  const shortened = trimDangling(bestCut >= minCut ? slice.slice(0, bestCut) : slice);
  return shortened || "后台核查任务";
}

/**
 * Map raw low-level tool names into warm, natural Chinese activity descriptions.
 * Never leaks raw tool identifiers like `run_command`, `read_file`, or `mcp_*`.
 */
export function humanizeToolActivity(toolName: string, rawArgs?: unknown): string {
  const name = String(toolName ?? "").trim().toLowerCase();
  const argsText =
    typeof rawArgs === "string"
      ? rawArgs.toLowerCase()
      : rawArgs && typeof rawArgs === "object"
        ? JSON.stringify(rawArgs).toLowerCase()
        : "";

  if (
    /^(?:read_file|view_file|view_file_outline|view_code_item|list_dir|find_by_name|glob|ls|cat)$/.test(
      name,
    ) ||
    name.includes("read_file") ||
    name.includes("view_file")
  ) {
    return "翻看相关文件与上下文";
  }

  if (
    /^(?:grep_search|ripgrep|search_code|code_search|grep|rg)$/.test(name) ||
    name.includes("grep") ||
    name.includes("code_search")
  ) {
    return "检索关键代码线索";
  }

  if (
    /^(?:edit_file|write_file|replace_file_content|multi_replace_file_content|apply_patch|patch)$/.test(
      name,
    ) ||
    name.includes("edit_file") ||
    name.includes("write_file")
  ) {
    return "修改并保存代码";
  }

  if (
    /^(?:run_command|bash|shell|exec|terminal|command_status)$/.test(name) ||
    name.includes("run_command") ||
    name.includes("terminal")
  ) {
    if (/(?:test|pytest|vitest|jest|typecheck|tsc|lint|pregate)/.test(argsText)) {
      return "运行测试与类型校验";
    }
    if (/\bgit\b/.test(argsText)) {
      return "核对仓库变更状态";
    }
    if (/(?:reload|deploy|build|restart|launchctl)/.test(argsText)) {
      return "执行构建与重载检查";
    }
    return "执行终端检查";
  }

  if (
    name.includes("browser") ||
    name.includes("search_web") ||
    name.includes("web_search") ||
    name.includes("fetch")
  ) {
    return "联网检索并核对资料";
  }

  if (name.includes("agent_company") || name.includes("send_message")) {
    return "协调团队同步进展";
  }

  if (name.includes("mail") || name.includes("gmail") || name.includes("email")) {
    return "核查邮箱最新动态";
  }

  if (name.includes("memory")) {
    return "查阅并更新长期记忆";
  }

  if (name.includes("delegate") || name.includes("subagent") || name.includes("workflow")) {
    return "分派专项子任务处理";
  }

  if (name.includes("approval")) {
    return "准备敏感操作确认卡片";
  }

  if (name.includes("schedule") || name.includes("trigger") || name.includes("sensor")) {
    return "核对定时规则与事件监听";
  }

  return "调用外部工具核查";
}

export function humanizeWorkerStatus(status: string | undefined): string {
  switch ((status ?? "").toLowerCase()) {
    case "running":
      return "正在推进中";
    case "permission":
      return "等你确认后继续";
    case "completed":
      return "已处理完成";
    case "failed":
      return "遇到一点小状况";
    case "archived":
      return "已结束";
    default:
      return "处理中";
  }
}

export function sanitizeProgressSnippet(rawText: string, maxChars = 70): string {
  let text = String(rawText ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/```[\s\S]*?```/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/(?:~\/|\/(?:Users|home|var|tmp|opt|etc)\/)\S+/g, "")
    .replace(RAW_TOOL_NAME_RE, "相关核查")
    .replace(/[`*_#>]/g, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!text) return "";
  if (text.length <= maxChars) return text;
  const cut = text.slice(0, maxChars).replace(/[\s，,、:：;；\-—]+$/u, "").trim();
  return cut ? `${cut}…` : "";
}

/**
 * Convert raw timeline items into 2~4 deduplicated, natural human progress steps.
 */
export function summarizeTaskProgressSteps(
  items: readonly Record<string, unknown>[],
  maxSteps = 4,
): string[] {
  const deduped: string[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    let step = "";
    if (item.type === "tool_call" && typeof item.name === "string") {
      step = humanizeToolActivity(item.name, item.arguments ?? item.input ?? item.args);
    } else if (
      item.type === "assistant_message" &&
      typeof item.text === "string" &&
      item.text.trim()
    ) {
      step = sanitizeProgressSnippet(item.text);
    }
    if (!step) continue;
    // Merge consecutive identical steps and skip exact duplicates already at tail
    if (deduped.length > 0 && deduped[deduped.length - 1] === step) continue;
    deduped.push(step);
  }

  // Keep the most recent maxSteps unique steps
  const tail = deduped.slice(-maxSteps);
  return tail.map((s) => `· ${s}`);
}

interface PendingProactiveEntry {
  input: OutboundBridgeEnqueueInput;
  plainText: string;
}

interface ApprovalShortCodeEntry {
  approvalId: string;
  code: string;
  createdAt: number;
}

export class ChannelBridgeController {
  private readonly getSettings: () => ChannelBridgeSettingsSlice;
  private readonly fetchImpl: typeof fetch;
  private readonly nowProvider: () => Date;
  private readonly coalesceWindowMs: number;
  private readonly outboundTimeoutMs: number;
  private readonly retryDelaysMs: readonly number[];
  private readonly approvalRetryDelaysMs: readonly number[];

  private readonly seenExternalIds: string[] = [];
  private readonly seenExternalIdSet = new Set<string>();
  private readonly approvalCodes = new Map<string, ApprovalShortCodeEntry>(); // key: approvalId
  private readonly decisionCallbacks = new Map<string, PendingDecisionCallback>(); // key: callback id
  private readonly externalReplyMap = new Map<string, { externalMessageId: string; agentId?: string }>();

  private coalesceBuffer: PendingProactiveEntry[] = [];
  private coalesceTimer: ReturnType<typeof setTimeout> | null = null;
  private quietHoursBuffer: PendingProactiveEntry[] = [];
  private stopped = false;

  constructor(opts: ChannelBridgeControllerOptions) {
    this.getSettings = opts.getSettings;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.nowProvider = opts.nowProvider ?? (() => new Date());
    this.coalesceWindowMs = opts.coalesceWindowMs ?? DEFAULT_BRIDGE_COALESCE_MS;
    this.outboundTimeoutMs = opts.outboundTimeoutMs ?? DEFAULT_BRIDGE_OUTBOUND_TIMEOUT_MS;
    this.retryDelaysMs = opts.retryDelaysMs ?? DEFAULT_BRIDGE_RETRY_DELAYS_MS;
    this.approvalRetryDelaysMs = opts.approvalRetryDelaysMs ?? DEFAULT_BRIDGE_APPROVAL_RETRY_DELAYS_MS;
  }

  stop(): void {
    this.stopped = true;
    if (this.coalesceTimer) {
      clearTimeout(this.coalesceTimer);
      this.coalesceTimer = null;
    }
  }

  recordExternalMessageId(externalMessageId: string | undefined): boolean {
    const clean = (externalMessageId ?? "").trim();
    if (!clean) return false;
    if (this.seenExternalIdSet.has(clean)) return true;
    this.seenExternalIdSet.add(clean);
    this.seenExternalIds.push(clean);
    while (this.seenExternalIds.length > MAX_BRIDGE_DEDUP_IDS) {
      const dropped = this.seenExternalIds.shift();
      if (dropped) this.seenExternalIdSet.delete(dropped);
    }
    return false;
  }

  linkMessageToExternal(internalMessageId: string, externalMessageId: string, agentId?: string): void {
    if (!internalMessageId || !externalMessageId) return;
    this.externalReplyMap.set(internalMessageId, { externalMessageId, agentId });
    if (this.externalReplyMap.size > 200) {
      const oldestKey = this.externalReplyMap.keys().next().value;
      if (oldestKey) this.externalReplyMap.delete(oldestKey);
    }
  }

  findAgentIdByExternalReply(replyToExternalId: string | undefined): string | undefined {
    const clean = (replyToExternalId ?? "").trim();
    if (!clean) return undefined;
    for (const entry of this.externalReplyMap.values()) {
      if (entry.externalMessageId === clean && entry.agentId) {
        return entry.agentId;
      }
    }
    return undefined;
  }

  getOrCreateApprovalShortCode(approvalId: string): string {
    const now = this.nowProvider().getTime();
    this.pruneExpiredApprovalCodes(now);
    const existing = this.approvalCodes.get(approvalId);
    if (existing) return existing.code;

    const usedCodes = new Set(Array.from(this.approvalCodes.values()).map((e) => e.code));
    let code = "";
    for (let i = 0; i < 20; i += 1) {
      const candidate = String(crypto.randomInt(1000, 10000));
      if (!usedCodes.has(candidate)) {
        code = candidate;
        break;
      }
    }
    if (!code) code = String(crypto.randomInt(1000, 10000));
    this.approvalCodes.set(approvalId, { approvalId, code, createdAt: now });
    return code;
  }

  resolveApprovalIdByShortCode(code: string | undefined): string | null {
    const now = this.nowProvider().getTime();
    this.pruneExpiredApprovalCodes(now);
    const clean = (code ?? "").trim();
    if (!clean) {
      // For "取消" without code, return the most recent pending approval if any
      let latest: ApprovalShortCodeEntry | null = null;
      for (const entry of this.approvalCodes.values()) {
        if (!latest || entry.createdAt > latest.createdAt) {
          latest = entry;
        }
      }
      return latest ? latest.approvalId : null;
    }
    for (const entry of this.approvalCodes.values()) {
      if (entry.code === clean) return entry.approvalId;
    }
    return null;
  }

  consumeApprovalShortCode(approvalId: string): void {
    this.approvalCodes.delete(approvalId);
    for (const [id, cb] of this.decisionCallbacks.entries()) {
      if (cb.approvalId === approvalId) {
        this.decisionCallbacks.delete(id);
      }
    }
  }

  registerDecisionCallback(input: {
    id: string;
    kind: PendingDecisionCallback["kind"];
    agentId?: string;
    approvalId?: string;
    permissionRequestId?: string;
    taskTitle: string;
    originChannel: string;
    replyToExternalId?: string | null;
  }): PendingDecisionCallback {
    const now = this.nowProvider().getTime();
    this.pruneExpiredApprovalCodes(now);

    const existing = this.decisionCallbacks.get(input.id);
    if (existing) return existing;

    const code = input.approvalId
      ? this.getOrCreateApprovalShortCode(input.approvalId)
      : this.allocateUniqueShortCode();

    const entry: PendingDecisionCallback = {
      ...input,
      code,
      createdAt: now,
    };
    this.decisionCallbacks.set(input.id, entry);
    return entry;
  }

  findDecisionCallback(opts: {
    code?: string;
    replyToExternalId?: string;
    allowLatestDecisionOnly?: boolean;
  }): PendingDecisionCallback | null {
    const now = this.nowProvider().getTime();
    this.pruneExpiredApprovalCodes(now);

    if (opts.code) {
      const clean = opts.code.trim();
      for (const cb of this.decisionCallbacks.values()) {
        if (cb.code === clean) return cb;
      }
      return null;
    }

    if (opts.replyToExternalId) {
      const cleanRef = opts.replyToExternalId.trim();
      for (const cb of this.decisionCallbacks.values()) {
        if (cb.replyToExternalId === cleanRef) return cb;
      }
    }

    // Without explicit short code, return the most recent callback (filtered by kind if requested)
    let latest: PendingDecisionCallback | null = null;
    for (const cb of this.decisionCallbacks.values()) {
      if (opts.allowLatestDecisionOnly && cb.kind !== "decision") continue;
      if (!latest || cb.createdAt > latest.createdAt) {
        latest = cb;
      }
    }
    return latest;
  }

  consumeDecisionCallback(id: string): void {
    const cb = this.decisionCallbacks.get(id);
    if (cb?.approvalId) {
      this.approvalCodes.delete(cb.approvalId);
    }
    this.decisionCallbacks.delete(id);
  }

  private allocateUniqueShortCode(): string {
    const usedCodes = new Set<string>([
      ...Array.from(this.approvalCodes.values()).map((e) => e.code),
      ...Array.from(this.decisionCallbacks.values()).map((e) => e.code),
    ]);
    for (let i = 0; i < 30; i += 1) {
      const candidate = String(crypto.randomInt(1000, 10000));
      if (!usedCodes.has(candidate)) return candidate;
    }
    return String(crypto.randomInt(1000, 10000));
  }

  private pruneExpiredApprovalCodes(nowMs: number): void {
    const ttlMs = 24 * 3_600_000;
    for (const [id, entry] of this.approvalCodes.entries()) {
      if (nowMs - entry.createdAt > ttlMs) {
        this.approvalCodes.delete(id);
      }
    }
    for (const [id, cb] of this.decisionCallbacks.entries()) {
      if (nowMs - cb.createdAt > ttlMs) {
        this.decisionCallbacks.delete(id);
      }
    }
  }

  getQuietBufferCount(): number {
    return this.quietHoursBuffer.length;
  }

  /**
   * Enqueue an outbound bubble. Enforces:
   * - skips thinking placeholders
   * - respects channelBridgeEnabled & channelBridgeForwardEvents
   * - quiet hours buffering for non-high-risk proactive alerts
   * - 60s coalescing window for proactive alerts
   * - immediate dispatch for assistant_reply & approval
   */
  async enqueueOutbound(input: OutboundBridgeEnqueueInput): Promise<{
    dispatched: boolean;
    queued?: "coalesce" | "quiet_hours";
    skippedReason?: string;
  }> {
    if (this.stopped) return { dispatched: false, skippedReason: "stopped" };
    if ((input.status === "thinking" || input.status === "sending") && !input.isImmediateAck) {
      return { dispatched: false, skippedReason: "thinking_placeholder" };
    }

    const settings = this.getSettings();
    if (!settings.channelBridgeEnabled) {
      return { dispatched: false, skippedReason: "disabled" };
    }
    if (!settings.channelBridgeOutboundUrl.trim()) {
      if (input.event === "approval") {
        console.warn(
          `[paseo-bot] channel bridge skipped approval outbound (missing_outbound_url, msg=${input.messageId}, approval=${input.approvalId ?? "none"})`,
        );
      }
      return { dispatched: false, skippedReason: "missing_outbound_url" };
    }
    if (!settings.channelBridgeForwardEvents.includes(input.event)) {
      if (input.event === "approval") {
        console.warn(
          `[paseo-bot] channel bridge skipped approval outbound (event_not_forwarded, msg=${input.messageId}, approval=${input.approvalId ?? "none"})`,
        );
      }
      return { dispatched: false, skippedReason: "event_not_forwarded" };
    }

    const approvalCode =
      input.event === "approval" && input.approvalId
        ? this.getOrCreateApprovalShortCode(input.approvalId)
        : undefined;

    let rawPrimary = (input.text ?? "").trim();
    // T-042: If an approval/decision payload puts options in `details` (e.g. payloadPreview)
    // and `text` omitted them, extract and attach the options so external channels always show them.
    if (
      (input.event === "approval" || /(?:确认|选A)\s+\d{4}/.test(rawPrimary)) &&
      input.details &&
      extractDecisionOptions(rawPrimary).options.length === 0
    ) {
      const fromDetails = extractDecisionOptions(input.details);
      if (fromDetails.options.length >= 2) {
        const optionLines = fromDetails.options.map((opt) => `· ${clipSingleLine(opt, 180)}`).join("\n");
        if (DECISION_FOOTER_RE.test(rawPrimary)) {
          rawPrimary = rawPrimary.replace(DECISION_FOOTER_RE, `\n\n${optionLines}\n\n$1`);
        } else {
          rawPrimary = `${rawPrimary}\n\n${optionLines}`;
        }
      }
    }

    const formattedPrimary = formatPlainTextForBridge(rawPrimary, input.event, {
      isProgressHeartbeat: input.isProgressHeartbeat,
      approvalCode,
    });

    if (!formattedPrimary) {
      if (input.event === "approval") {
        console.warn(
          `[paseo-bot] channel bridge skipped approval outbound (empty_text, msg=${input.messageId}, approval=${input.approvalId ?? "none"})`,
        );
      }
      return { dispatched: false, skippedReason: "empty_text" };
    }

    const now = this.nowProvider();

    // Quiet hours check (non-high-risk proactive alerts are buffered for morning digest)
    if (
      settings.channelBridgeQuietHoursEnabled &&
      input.event === "proactive" &&
      !isHighRiskOutboundBypass(input.event, rawPrimary, input.bypassQuietHours) &&
      isWithinQuietHours(now, settings.channelBridgeQuietHoursStart, settings.channelBridgeQuietHoursEnd)
    ) {
      this.quietHoursBuffer.push({ input, plainText: formattedPrimary });
      return { dispatched: false, queued: "quiet_hours" };
    }

    // 60s coalescing window for ordinary proactive alerts (except high-risk or when coalesceWindowMs <= 0)
    if (
      input.event === "proactive" &&
      !input.isProgressHeartbeat &&
      !isHighRiskOutboundBypass(input.event, rawPrimary, input.bypassQuietHours) &&
      this.coalesceWindowMs > 0
    ) {
      this.coalesceBuffer.push({ input, plainText: formattedPrimary });
      if (!this.coalesceTimer) {
        this.coalesceTimer = setTimeout(() => {
          this.coalesceTimer = null;
          void this.flushCoalesceBuffer().catch(() => undefined);
        }, this.coalesceWindowMs);
        this.coalesceTimer.unref?.();
      }
      return { dispatched: false, queued: "coalesce" };
    }

    // Concise summary-only outbound (~260 chars soft limit, natural sentence boundary)
    const truncated = truncatePlainTextForBridge(formattedPrimary);
    const payload = this.buildPayload(input, truncated.text);
    const ok = await this.deliverPayload(payload);
    return { dispatched: ok };
  }

  async flushCoalesceBuffer(): Promise<boolean> {
    if (this.coalesceBuffer.length === 0) return false;
    const batch = this.coalesceBuffer;
    this.coalesceBuffer = [];
    if (this.coalesceTimer) {
      clearTimeout(this.coalesceTimer);
      this.coalesceTimer = null;
    }

    if (batch.length === 1) {
      const only = batch[0];
      const truncated = truncatePlainTextForBridge(only.plainText);
      return this.deliverPayload(this.buildPayload(only.input, truncated.text));
    }

    const latest = batch[batch.length - 1].input;
    const mergedRaw = [
      `刚收到 ${batch.length} 条新动态：`,
      ...batch.map((item) => `· ${item.plainText.replace(/\n+/g, " ")}`),
    ].join("\n");
    const truncated = truncatePlainTextForBridge(mergedRaw);
    const payload = this.buildPayload(
      {
        ...latest,
        text: batch.map((b) => b.input.text).join("\n\n"),
        sourceKind: "coalesced_proactive",
      },
      truncated.text,
    );
    return this.deliverPayload(payload);
  }

  async flushQuietDigestIfReady(): Promise<boolean> {
    if (this.quietHoursBuffer.length === 0 || this.stopped) return false;
    const settings = this.getSettings();
    if (!settings.channelBridgeEnabled || !settings.channelBridgeOutboundUrl.trim()) {
      return false;
    }
    const now = this.nowProvider();
    if (
      settings.channelBridgeQuietHoursEnabled &&
      isWithinQuietHours(now, settings.channelBridgeQuietHoursStart, settings.channelBridgeQuietHoursEnd)
    ) {
      return false;
    }

    const batch = this.quietHoursBuffer;
    this.quietHoursBuffer = [];
    const latest = batch[batch.length - 1].input;
    const digestRaw = [
      `☀️ 早安，夜间共帮你暂存了 ${batch.length} 条普通动态：`,
      ...batch.map((item) => `· ${item.plainText.replace(/\n+/g, " ")}`),
    ].join("\n");
    const truncated = truncatePlainTextForBridge(digestRaw);
    const payload = this.buildPayload(
      {
        ...latest,
        text: batch.map((b) => b.input.text).join("\n\n"),
        sourceKind: "quiet_hours_digest",
      },
      truncated.text,
    );
    return this.deliverPayload(payload);
  }

  async testConnection(butlerName: string): Promise<{
    ok: boolean;
    statusCode?: number;
    latencyMs?: number;
    error?: string;
  }> {
    const settings = this.getSettings();
    const url = settings.channelBridgeOutboundUrl.trim();
    if (!url) {
      return { ok: false, error: "未配置 Outbound Webhook URL" };
    }
    const startMs = Date.now();
    const payload: OutboundBridgePayload = {
      version: 1,
      event: "proactive",
      messageId: `ping_${Date.now().toString(36)}`,
      createdAt: this.nowProvider().toISOString(),
      butlerName,
      text: "通道桥接连通性测试成功。",
      plainText: "✅ 通道桥接连通性测试成功。",
      source: {
        kind: "bridge_test",
        triggerId: null,
        triggerName: "Channel Bridge Test",
        originChannel: "paseo",
      },
      replyToExternalId: null,
      approvalId: null,
    };

    try {
      const res = await this.postOnce(url, settings.channelBridgeOutboundToken.trim(), payload);
      const latencyMs = Math.max(1, Date.now() - startMs);
      if (!res.ok) {
        return {
          ok: false,
          statusCode: res.status,
          latencyMs,
          error: `HTTP ${res.status}`,
        };
      }
      return { ok: true, statusCode: res.status, latencyMs };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Math.max(1, Date.now() - startMs),
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private buildPayload(
    input: OutboundBridgeEnqueueInput,
    plainText: string,
  ): OutboundBridgePayload {
    return {
      version: 1,
      event: input.event,
      messageId: input.messageId,
      createdAt: input.createdAt || this.nowProvider().toISOString(),
      butlerName: input.butlerName,
      text: input.text,
      plainText,
      source: {
        kind: input.sourceKind || input.triggerId || input.event,
        triggerId: input.triggerId ?? null,
        triggerName: input.triggerName ?? null,
        originChannel: input.originChannel || "paseo",
      },
      replyToExternalId: input.replyToExternalId ?? null,
      approvalId: input.approvalId ?? null,
    };
  }

  private async sleepRetryBackoff(ms: number): Promise<void> {
    if (ms <= 0 || this.stopped) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref?.();
    });
  }

  private async deliverPayload(payload: OutboundBridgePayload): Promise<boolean> {
    const settings = this.getSettings();
    const url = settings.channelBridgeOutboundUrl.trim();
    if (!url) return false;
    const token = settings.channelBridgeOutboundToken.trim();
    const retryDelays =
      payload.event === "approval" ? this.approvalRetryDelaysMs : this.retryDelaysMs;
    const maxAttempts = 1 + retryDelays.length;
    const tag = `${payload.event}, msg=${payload.messageId}${payload.approvalId ? `, approval=${payload.approvalId}` : ""}`;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (this.stopped) return false;
      try {
        const res = await this.postOnce(url, token, payload);
        if (res.ok) return true;
        const retryable = res.status >= 500 || res.status === 408 || res.status === 429;
        if (retryable && attempt < retryDelays.length) {
          const delayMs = retryDelays[attempt] ?? 0;
          console.warn(
            `[paseo-bot] channel bridge outbound HTTP ${res.status} (${tag}, attempt ${attempt + 1}/${maxAttempts}), retrying in ${delayMs}ms`,
          );
          await this.sleepRetryBackoff(delayMs);
          continue;
        }
        console.error(
          `[paseo-bot] channel bridge outbound HTTP ${res.status} (${tag}, attempts=${attempt + 1}/${maxAttempts})`,
        );
        return false;
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        if (attempt < retryDelays.length) {
          const delayMs = retryDelays[attempt] ?? 0;
          console.warn(
            `[paseo-bot] channel bridge outbound error (${tag}, attempt ${attempt + 1}/${maxAttempts}): ${errMsg}, retrying in ${delayMs}ms`,
          );
          await this.sleepRetryBackoff(delayMs);
          continue;
        }
        console.error(
          `[paseo-bot] channel bridge outbound failed (${tag}, attempts=${attempt + 1}/${maxAttempts}):`,
          errMsg,
        );
        return false;
      }
    }
    return false;
  }

  private async postOnce(
    url: string,
    token: string,
    payload: OutboundBridgePayload,
  ): Promise<Response> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.outboundTimeoutMs);
    timer.unref?.();
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json; charset=utf-8",
        "X-Paseo-Bot-Event": payload.event,
        "X-Paseo-Bot-Message-Id": payload.messageId,
      };
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
      return await this.fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }
}

export function extractBridgeSettingsSlice(settings: BotSettings): ChannelBridgeSettingsSlice {
  return {
    channelBridgeEnabled: settings.channelBridgeEnabled,
    channelBridgeOutboundUrl: settings.channelBridgeOutboundUrl,
    channelBridgeOutboundToken: settings.channelBridgeOutboundToken,
    channelBridgeInboundToken: settings.channelBridgeInboundToken,
    channelBridgeForwardEvents: settings.channelBridgeForwardEvents,
    channelBridgeQuietHoursEnabled: settings.channelBridgeQuietHoursEnabled,
    channelBridgeQuietHoursStart: settings.channelBridgeQuietHoursStart,
    channelBridgeQuietHoursEnd: settings.channelBridgeQuietHoursEnd,
  };
}
