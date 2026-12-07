import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  EventSensorAvailability,
  EventSensorKind,
  EventSensorMode,
  EventSensorState,
} from "../shared/contracts";

export const MAX_SENSOR_SEEN_IDS = 200;
export const MAX_SENSOR_TRIAGE_BATCH = 10;
export const MAX_SENSOR_SNIPPET_CHARS = 240;
export const MAX_SENSOR_BUBBLES_PER_POLL = 2;
export const SENSOR_ADAPTER_TIMEOUT_MS = 14_000;

export interface SensorMailEvent {
  id: string;
  from: string;
  subject: string;
  snippet: string;
  date?: string;
  labels?: string[];
  linkUrl?: string;
}

export interface SensorProbeResult {
  availability: EventSensorAvailability;
  note: string;
}

export interface SensorRuntimeContext {
  loginPath?: string;
  timeoutMs?: number;
  homeDir?: string;
}

export interface EventSensorAdapter {
  readonly id: string;
  readonly kind: EventSensorKind;
  readonly defaultName: string;
  readonly defaultPollIntervalSec: number;
  probe(ctx: SensorRuntimeContext): Promise<SensorProbeResult>;
  fetchRecent(ctx: SensorRuntimeContext, limit: number): Promise<SensorMailEvent[]>;
}

export interface SensorL0FilterResult {
  initialWatermarkInitialized: boolean;
  watermark?: string;
  seenIds: string[];
  candidates: SensorMailEvent[];
  totalFetched: number;
  newEventCount: number;
  l0FilteredCount: number;
  filterReasons: Record<string, string>;
}

export interface EmailTriageDecision {
  id: string;
  action: "ignore" | "notify";
  reason: string;
  bubble?: string;
}

export interface SensorProactiveBubble {
  text: string;
  details?: string;
  eventIds: string[];
}

export const DEFAULT_EVENT_SENSORS: readonly Pick<
  EventSensorState,
  "id" | "kind" | "name" | "pollIntervalSec"
>[] = [
  {
    id: "sensor_gmail",
    kind: "gmail",
    name: "Gmail",
    pollIntervalSec: 300,
  },
  {
    id: "sensor_qq_email",
    kind: "qq_email",
    name: "QQ 邮箱",
    pollIntervalSec: 300,
  },
];

export function createDefaultEventSensors(): EventSensorState[] {
  return DEFAULT_EVENT_SENSORS.map((def) => ({
    id: def.id,
    kind: def.kind,
    name: def.name,
    mode: def.kind === "gmail" ? "webhook" : "poll",
    enabled: false,
    pollIntervalSec: def.pollIntervalSec,
    availability: "unconfigured",
    seenIds: [],
    muteRules: [],
    checkedCount: 0,
    filteredCount: 0,
    notifiedCount: 0,
  }));
}

export function normalizeMuteRules(rules: readonly string[] | undefined): string[] {
  if (!Array.isArray(rules)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of rules) {
    if (typeof raw !== "string") continue;
    const clean = raw.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean.slice(0, 120));
    if (out.length >= 100) break;
  }
  return out;
}

export function normalizeEventSensorState(
  raw: Partial<EventSensorState> & { id: string; kind: EventSensorKind; name: string },
): EventSensorState {
  const seenDedup: string[] = [];
  const seenSet = new Set<string>();
  if (Array.isArray(raw.seenIds)) {
    for (const id of raw.seenIds) {
      if (typeof id !== "string") continue;
      const clean = id.trim();
      if (!clean || seenSet.has(clean)) continue;
      seenSet.add(clean);
      seenDedup.push(clean);
      if (seenDedup.length >= MAX_SENSOR_SEEN_IDS) break;
    }
  }
  const pollRaw = typeof raw.pollIntervalSec === "number" ? Math.round(raw.pollIntervalSec) : 300;
  const pollIntervalSec = Math.min(86_400, Math.max(60, Number.isFinite(pollRaw) ? pollRaw : 300));
  const availability: EventSensorAvailability =
    raw.availability === "ready" || raw.availability === "unconfigured" || raw.availability === "error"
      ? raw.availability
      : "unconfigured";
  const mode: EventSensorMode = raw.mode === "webhook" ? "webhook" : "poll";

  return {
    id: raw.id,
    kind: raw.kind,
    name: raw.name,
    mode,
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : false,
    pollIntervalSec,
    availability,
    ...(typeof raw.availabilityNote === "string" && raw.availabilityNote.trim()
      ? { availabilityNote: sanitizeSensorDiagnostic(raw.availabilityNote) }
      : {}),
    ...(typeof raw.watermark === "string" && raw.watermark.trim()
      ? { watermark: raw.watermark.trim().slice(0, 160) }
      : {}),
    seenIds: seenDedup,
    muteRules: normalizeMuteRules(raw.muteRules),
    ...(typeof raw.lastCheckedAt === "string" && raw.lastCheckedAt.trim()
      ? { lastCheckedAt: raw.lastCheckedAt }
      : {}),
    ...(typeof raw.lastEventAt === "string" && raw.lastEventAt.trim()
      ? { lastEventAt: raw.lastEventAt }
      : {}),
    ...(typeof raw.lastError === "string" && raw.lastError.trim()
      ? { lastError: sanitizeSensorDiagnostic(raw.lastError) }
      : {}),
    checkedCount:
      typeof raw.checkedCount === "number" && raw.checkedCount >= 0
        ? Math.floor(raw.checkedCount)
        : 0,
    filteredCount:
      typeof raw.filteredCount === "number" && raw.filteredCount >= 0
        ? Math.floor(raw.filteredCount)
        : 0,
    notifiedCount:
      typeof raw.notifiedCount === "number" && raw.notifiedCount >= 0
        ? Math.floor(raw.notifiedCount)
        : 0,
  };
}

export function reconcileEventSensorsWithDefaults(
  loaded: readonly EventSensorState[] | undefined,
): EventSensorState[] {
  const byId = new Map<string, EventSensorState>();
  if (Array.isArray(loaded)) {
    for (const item of loaded) {
      if (!item || typeof item.id !== "string" || (item.kind !== "gmail" && item.kind !== "qq_email")) {
        continue;
      }
      byId.set(
        item.id,
        normalizeEventSensorState({
          ...item,
          name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : item.kind,
        }),
      );
    }
  }

  const defaults = createDefaultEventSensors();
  const result: EventSensorState[] = [];
  for (const def of defaults) {
    const existing = byId.get(def.id);
    if (existing) {
      result.push(existing);
      byId.delete(def.id);
    } else {
      result.push(def);
    }
  }
  for (const extra of byId.values()) {
    result.push(extra);
  }
  return result;
}

/**
 * Strip URLs with query tokens, bearer secrets, or long raw dumps from sensor diagnostics.
 */
export function sanitizeSensorDiagnostic(raw: string): string {
  const cleaned = raw
    .replace(/https?:\/\/\S+/gi, "[redacted-url]")
    .replace(/(?:bearer|token|password|auth[_-]?code|secret|key)\s*[:=]\s*\S+/gi, "[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.slice(0, 180);
}

// High-value protection keywords: never drop these in L0 OTP/promo heuristics
const HIGH_VALUE_PROTECTED_RE =
  /(?:invoice|receipt|billing|payment|charged|charge\s+failed|renewal|auto-?renew|expir(?:ing|ed|ation)|overdue|suspension|security\s*alert|unusual\s*(?:sign-?in|login|activity)|suspicious|unauthorized|new\s+sign-?in|password\s*(?:changed|reset)|账单|扣费|扣款|付款|续费|到期|即将过期|欠费|停机|异常登录|异地登录|安全告警|安全提醒|安全通知|密码(?:已|被)修改|银行|信用卡|还款|退款|发票)/iu;

// High-risk circuit-breaker allowlist for brokerage / financial emails:
// never swallow margin calls, liquidations, freezes, defaults, payment failures, or security alerts.
const BROKER_HIGH_RISK_RE =
  /(?:追保|追加保证金|保证金不足|补仓|强平|强制平仓|爆仓|斩仓|平仓风险|冻结|受限|限制交易|暂停交易|违约|欠款|欠费|透支|扣款失败|扣费失败|付款失败|入金失败|出金失败|划款失败|异常登录|异地登录|新设备登录|非本人|安全告警|安全提醒|安全警告|安全异常|风控预警|风险警示|密码(?:已|被)修改|密码重置|margin\s*call|insufficient\s+margin|margin\s+deficit|forced\s+liquidation|liquidation\s+(?:warning|notice|alert)|liquidated|account\s+(?:frozen|suspended|restricted|locked)|trading\s+(?:suspended|restricted|halted)|overdue\s+(?:balance|debt)|debit\s+balance|(?:payment|charge|deposit|withdrawal|transfer)\s+failed|failed\s+(?:payment|deposit|withdrawal)|unusual\s*(?:sign-?in|login|activity)|suspicious|unauthorized|security\s*alert|password\s*(?:changed|reset))/iu;

// Brokerage / securities sender or content identity
const BROKER_ENTITY_RE =
  /(?:证券|證券|券商|期货|期貨|经纪|經紀|投顾|投顧|securities|brokerage|\bbroker\b|clearing|interactive\s*brokers|futu|moomoo|tiger\s*(?:brokers|trade)|longbridge|webull|schwab|fidelity|e\*?trade|robinhood|tastytrade|firstrade|tradestation|saxo|富途|老虎|长桥|微牛|盈透|盈立|华盛|耀才|辉立|嘉信|雪盈|东方财富|同花顺|usmart)/iu;

// Unambiguous brokerage statement / trade confirmation terms
const BROKER_STATEMENT_DIRECT_RE =
  /(?:月结单|月結單|日结单|日結單|季结单|年结单|交割单|交割單|交易确认单|交易確認單|成交确认单|成交通知单|买卖确认单|电子结单|電子結單|结单通知|结单已生成|证券对账单|股票对账单|期货对账单|持仓对账单|trade\s+confirmation|execution\s+confirmation|contract\s+note|activity\s+statement|brokerage\s+statement|securities\s+statement|portfolio\s+statement)/iu;

// Routine brokerage pushes / statements when paired with a brokerage entity
const BROKER_ROUTINE_PUSH_RE =
  /(?:电子对账单|電子對賬單|对账单|對賬單|结单|結單|确认单|確認單|持仓|持倉|分红|分紅|派息|股息|除权|除息|新股|打新|中签|研报|研報|早报|晚报|周报|月报|市场资讯|行情|收盘|开盘|活动|优惠|免佣|返现|积分|礼遇|邀请|直播|课堂|投教|常规通知|例行通知|系统通知|monthly\s+statement|daily\s+statement|account\s+statement|portfolio\s+summary|dividend|corporate\s+action|market\s+(?:update|recap|brief|digest)|research\s+report|ipo\s+alert|promotion|commission[- ]?free)/iu;

// Guard against misclassifying non-broker credit card bills (e.g. bank credit card monthly statements)
const CREDIT_CARD_BILL_RE = /(?:信用卡|credit\s*card|最低还款|最后还款日|账单分期|还款提醒)/iu;

const SECURITY_ALERT_RE =
  /(?:unusual|suspicious|unauthorized|异常登录|异地登录|新设备登录|安全告警|安全提醒|非本人)/iu;

const OTP_NOISE_RE =
  /(?:验证码|校验码|动态码|动态密码|一次性密码|verification\s*code|verify\s*code|one-?time\s*(?:pass)?code|\botp\b|login\s*code|sign-?in\s*code|2fa\s*code|security\s*code)/iu;

const MARKETING_SENDER_RE =
  /(?:marketing@|newsletter@|promo(?:tion)?s?@|edm@|deals?@|campaign@|digest@|news@|offers?@|hello@news|bounce@)/iu;

const NOREPLY_SENDER_RE = /(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|mailer-daemon)/iu;

const MARKETING_CONTENT_RE =
  /(?:unsubscribe|manage\s+preferences|view\s+in\s+browser|退订|取消订阅|促销|限时优惠|限时特惠|满减|折扣|特惠|特价|精选推荐|好物推荐|每周精选|周刊|weekly\s+digest|newsletter|\d+%\s*off|black\s+friday|cyber\s+monday|flash\s+sale|special\s+offer|promo\s+code)/iu;

export function isBrokerHighRiskEmail(event: Pick<SensorMailEvent, "from" | "subject" | "snippet">): boolean {
  const combined = `${event.subject}\n${event.snippet}`;
  return BROKER_HIGH_RISK_RE.test(combined);
}

export function isBrokerRoutineEmail(event: Pick<SensorMailEvent, "from" | "subject" | "snippet">): boolean {
  if (isBrokerHighRiskEmail(event)) {
    return false;
  }
  const fullText = `${event.from}\n${event.subject}\n${event.snippet}`;
  const subjectAndSnippet = `${event.subject}\n${event.snippet}`;
  const hasBrokerEntity = BROKER_ENTITY_RE.test(fullText);

  if (BROKER_STATEMENT_DIRECT_RE.test(subjectAndSnippet)) {
    // Do not swallow non-broker credit card bills that happen to use "月结单"
    if (!hasBrokerEntity && CREDIT_CARD_BILL_RE.test(subjectAndSnippet)) {
      return false;
    }
    return true;
  }

  if (hasBrokerEntity && BROKER_ROUTINE_PUSH_RE.test(subjectAndSnippet)) {
    return true;
  }

  return false;
}

export function isHighValueEmailProtected(event: Pick<SensorMailEvent, "from" | "subject" | "snippet">): boolean {
  const combined = `${event.subject}\n${event.snippet}`;
  return HIGH_VALUE_PROTECTED_RE.test(combined) || BROKER_HIGH_RISK_RE.test(combined);
}

export function classifyL0EmailNoise(
  event: Pick<SensorMailEvent, "from" | "subject" | "snippet" | "labels">,
  muteRules: readonly string[],
): string | null {
  const haystack = `${event.from}\n${event.subject}\n${event.snippet}`.toLowerCase();

  for (const rule of muteRules) {
    const clean = rule.trim().toLowerCase();
    if (!clean) continue;
    if (haystack.includes(clean)) {
      return `mute_rule:${rule.trim()}`;
    }
  }

  // Broker routine statements & notifications (0 Token), guarded by BROKER_HIGH_RISK_RE circuit breaker
  if (isBrokerRoutineEmail(event)) {
    return "l0_broker_routine";
  }

  const protectedHighValue = isHighValueEmailProtected(event);

  const subjectAndSnippet = `${event.subject}\n${event.snippet}`;
  if (
    !protectedHighValue &&
    OTP_NOISE_RE.test(subjectAndSnippet) &&
    !SECURITY_ALERT_RE.test(subjectAndSnippet)
  ) {
    return "l0_otp";
  }

  if (protectedHighValue) {
    return null;
  }

  const labelsLower = (event.labels ?? []).map((l) => l.toLowerCase());
  if (
    labelsLower.includes("category_promotions") ||
    labelsLower.includes("spam") ||
    labelsLower.includes("trash")
  ) {
    return "l0_promo_label";
  }

  if (MARKETING_SENDER_RE.test(event.from)) {
    return "l0_marketing_sender";
  }

  if (NOREPLY_SENDER_RE.test(event.from) && MARKETING_CONTENT_RE.test(subjectAndSnippet)) {
    return "l0_noreply_marketing";
  }

  if (
    MARKETING_CONTENT_RE.test(event.subject) &&
    /(?:unsubscribe|退订|取消订阅|限时|折扣|优惠|sale|off)/iu.test(subjectAndSnippet)
  ) {
    return "l0_marketing_content";
  }

  return null;
}

/**
 * Stage 1 (0 Token):
 * - First run without watermark/seenIds: record baseline watermark & seenIds only (0 notifications).
 * - Subsequent runs: deduplicate via seenIds, apply muteRules and L0 noise filters, cap batch to 10.
 */
export function applySensorWatermarkAndL0Filter(
  sensor: Pick<EventSensorState, "watermark" | "seenIds" | "muteRules">,
  fetchedEvents: readonly SensorMailEvent[],
  nowIso = new Date().toISOString(),
): SensorL0FilterResult {
  const cleanEvents: SensorMailEvent[] = [];
  const batchIdSet = new Set<string>();
  for (const ev of fetchedEvents) {
    const id = typeof ev.id === "string" ? ev.id.trim() : "";
    if (!id || batchIdSet.has(id)) continue;
    batchIdSet.add(id);
    cleanEvents.push({
      ...ev,
      id,
      from: (ev.from ?? "").trim(),
      subject: (ev.subject ?? "").trim(),
      snippet: (ev.snippet ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_SENSOR_SNIPPET_CHARS),
    });
  }

  const existingSeen = Array.isArray(sensor.seenIds) ? sensor.seenIds : [];
  const isFirstRun = !sensor.watermark && existingSeen.length === 0;
  if (isFirstRun) {
    const baselineSeen = cleanEvents.map((e) => e.id).slice(0, MAX_SENSOR_SEEN_IDS);
    const baselineWatermark = cleanEvents[0]?.id || nowIso;
    return {
      initialWatermarkInitialized: true,
      watermark: baselineWatermark,
      seenIds: baselineSeen,
      candidates: [],
      totalFetched: cleanEvents.length,
      newEventCount: 0,
      l0FilteredCount: 0,
      filterReasons: {},
    };
  }

  const seenSet = new Set(existingSeen);
  const newEvents = cleanEvents.filter((e) => !seenSet.has(e.id));
  const nextSeenIds = [
    ...newEvents.map((e) => e.id),
    ...existingSeen,
  ].slice(0, MAX_SENSOR_SEEN_IDS);
  const nextWatermark = cleanEvents[0]?.id || sensor.watermark;

  const candidates: SensorMailEvent[] = [];
  const filterReasons: Record<string, string> = {};
  let l0FilteredCount = 0;

  for (const ev of newEvents) {
    const noiseReason = classifyL0EmailNoise(ev, sensor.muteRules ?? []);
    if (noiseReason) {
      l0FilteredCount += 1;
      filterReasons[ev.id] = noiseReason;
      continue;
    }
    candidates.push(ev);
  }

  return {
    initialWatermarkInitialized: false,
    watermark: nextWatermark,
    seenIds: nextSeenIds,
    candidates: candidates.slice(0, MAX_SENSOR_TRIAGE_BATCH),
    totalFetched: cleanEvents.length,
    newEventCount: newEvents.length,
    l0FilteredCount,
    filterReasons,
  };
}

/**
 * Parse strict JSON array returned by L1 email triage model.
 * Returns null on invalid/unparseable output so caller can safely fail-silent.
 */
export function parseEmailTriageResponse(
  rawText: string,
  allowedIds?: ReadonlySet<string>,
): EmailTriageDecision[] | null {
  const trimmed = (rawText ?? "").trim();
  if (!trimmed) return null;

  const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidateText = (fencedMatch ? fencedMatch[1] : trimmed).trim();

  const tryParseArray = (text: string): unknown => {
    try {
      return JSON.parse(text);
    } catch {
      const start = text.indexOf("[");
      const end = text.lastIndexOf("]");
      if (start !== -1 && end > start) {
        try {
          return JSON.parse(text.slice(start, end + 1));
        } catch {
          return null;
        }
      }
      return null;
    }
  };

  const parsed = tryParseArray(candidateText);
  if (!Array.isArray(parsed)) return null;

  const decisions: EmailTriageDecision[] = [];
  const seen = new Set<string>();
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    const action = rec.action === "notify" || rec.action === "ignore" ? rec.action : null;
    if (!id || !action) continue;
    if (allowedIds && !allowedIds.has(id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);

    const reason = typeof rec.reason === "string" ? rec.reason.trim().slice(0, 160) : "";
    const bubble =
      action === "notify" && typeof rec.bubble === "string" && rec.bubble.trim()
        ? rec.bubble.trim().slice(0, 360)
        : undefined;

    // Never emit notify without an actual concise bubble
    if (action === "notify" && !bubble) continue;

    decisions.push({ id, action, reason, ...(bubble ? { bubble } : {}) });
  }

  return decisions;
}

/**
 * Rate-limit and merge notify decisions into at most 1-2 warm short bubbles per poll.
 */
export function buildSensorProactiveBubbles(
  sensorName: string,
  decisions: readonly EmailTriageDecision[],
  eventsById: ReadonlyMap<string, SensorMailEvent>,
  userName?: string,
): SensorProactiveBubble[] {
  const notifies = decisions.filter(
    (d): d is EmailTriageDecision & { bubble: string } =>
      d.action === "notify" && typeof d.bubble === "string" && d.bubble.trim().length > 0,
  );
  if (notifies.length === 0) return [];

  if (notifies.length <= MAX_SENSOR_BUBBLES_PER_POLL) {
    return notifies.map((d) => {
      const ev = eventsById.get(d.id);
      const details = ev
        ? [`发件人：${ev.from}`, `主题：${ev.subject}`, ev.date ? `时间：${ev.date}` : ""]
            .filter(Boolean)
            .join("\n")
        : undefined;
      return {
        text: d.bubble.trim(),
        details,
        eventIds: [d.id],
      };
    });
  }

  // Merge 3+ high-priority emails into 1 concise digest bubble to prevent spam
  const greeting = userName?.trim() ? `${userName.trim()}，` : "";
  const lines = notifies.slice(0, 5).map((d) => `- ${d.bubble.trim()}`);
  const extraCount = notifies.length - 5;
  const header = `${greeting}${sensorName}刚收到 **${notifies.length} 封**值得留意的邮件：`;
  const text = [
    header,
    ...lines,
    ...(extraCount > 0 ? [`- 另有 ${extraCount} 封已折叠在明细中。`] : []),
  ].join("\n");

  const details = notifies
    .map((d) => {
      const ev = eventsById.get(d.id);
      return ev ? `- ${ev.from} · ${ev.subject}${ev.date ? ` (${ev.date})` : ""}` : `- ${d.id}`;
    })
    .join("\n");

  return [
    {
      text,
      details,
      eventIds: notifies.map((d) => d.id),
    },
  ];
}

// ---------------------------------------------------------------------------
// Built-in Read-Only Adapter: QQ Email MCP (stdio JSON-RPC)
// (Gmail uses real-time Webhook mode by default; legacy local Gmail CLI polling removed in M23/T-088)
// ---------------------------------------------------------------------------

async function fileExecutable(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function resolveQqEmailMcpBinary(ctx: SensorRuntimeContext): Promise<string | null> {
  const pathEnv = ctx.loginPath || process.env.PATH || "";
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, "qq-email-mcp");
    if (await fileExecutable(candidate)) return candidate;
  }

  const homeDir = ctx.homeDir || os.homedir();
  const npxRoot = path.join(homeDir, ".npm", "_npx");
  try {
    const entries = await fs.readdir(npxRoot);
    for (const entry of entries) {
      const candidate = path.join(npxRoot, entry, "node_modules", ".bin", "qq-email-mcp");
      if (await fileExecutable(candidate)) return candidate;
    }
  } catch {
    // Ignore missing npx cache
  }
  return null;
}

async function hasQqEmailLocalConfig(ctx: SensorRuntimeContext): Promise<boolean> {
  const envCfg = process.env.QQ_EMAIL_MCP_CONFIG?.trim();
  if (envCfg && (await fileExists(envCfg))) return true;
  const homeDir = ctx.homeDir || os.homedir();
  const configPath = path.join(homeDir, ".qq-email-mcp", "config.toml");
  if (!(await fileExists(configPath))) return false;
  const credPath = path.join(homeDir, ".qq-email-mcp", "credentials.json");
  if (await fileExists(credPath)) return true;
  return Boolean(process.env.QQ_EMAIL_AUTH_CODE?.trim());
}

/**
 * Minimal short-lived stdio JSON-RPC client for read-only MCP tool calls.
 * Never reads or logs credentials; shuts down child cleanly after one tool call.
 */
async function callStdioMcpTool(params: {
  command: string;
  args?: string[];
  toolName: string;
  toolArgs: Record<string, unknown>;
  timeoutMs: number;
  loginPath?: string;
}): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn(params.command, params.args ?? [], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        ...(params.loginPath ? { PATH: params.loginPath } : {}),
      },
    });

    let settled = false;
    let stdoutBuf = "";
    let stderrBuf = "";

    const cleanup = () => {
      clearTimeout(timer);
      try {
        child.stdin?.end();
      } catch {
        // Ignore
      }
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore
      }
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = (value: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const timer = setTimeout(() => {
      fail(new Error(`MCP tool ${params.toolName} timed out after ${params.timeoutMs}ms`));
    }, params.timeoutMs);
    timer.unref?.();

    const sendJsonRpc = (payload: Record<string, unknown>) => {
      try {
        child.stdin.write(`${JSON.stringify(payload)}\n`);
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    };

    child.stderr.on("data", (chunk: Buffer) => {
      stderrBuf = (stderrBuf + chunk.toString("utf8")).slice(-2048);
    });

    child.on("error", (err) => {
      fail(err);
    });

    child.on("exit", (code) => {
      if (!settled) {
        fail(
          new Error(
            `qq-email-mcp exited (${code ?? "unknown"})${stderrBuf ? `: ${sanitizeSensorDiagnostic(stderrBuf)}` : ""}`,
          ),
        );
      }
    });

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) {
        const clean = line.trim();
        if (!clean.startsWith("{")) continue;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(clean) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (msg.id === 1) {
          if (msg.error) {
            fail(new Error(`MCP initialize error: ${JSON.stringify(msg.error)}`));
            return;
          }
          sendJsonRpc({ jsonrpc: "2.0", method: "notifications/initialized" });
          sendJsonRpc({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: params.toolName,
              arguments: params.toolArgs,
            },
          });
          continue;
        }
        if (msg.id === 2) {
          if (msg.error) {
            fail(new Error(`MCP tool error: ${JSON.stringify(msg.error)}`));
            return;
          }
          succeed(msg.result);
          return;
        }
      }
    });

    sendJsonRpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "paseo-bot-sensor", version: "0.5.0" },
      },
    });
  });
}

function extractMcpToolPayload(result: unknown): Record<string, unknown> | null {
  if (!result || typeof result !== "object") return null;
  const rec = result as Record<string, unknown>;
  if (rec.structuredContent && typeof rec.structuredContent === "object") {
    return rec.structuredContent as Record<string, unknown>;
  }
  if (Array.isArray(rec.content)) {
    for (const part of rec.content) {
      if (!part || typeof part !== "object") continue;
      const text = (part as { text?: unknown }).text;
      if (typeof text === "string" && text.trim().startsWith("{")) {
        try {
          const parsed = JSON.parse(text) as unknown;
          if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
        } catch {
          // Continue
        }
      }
    }
  }
  return null;
}

function formatEmailAddressField(raw: unknown): string {
  if (typeof raw === "string") return raw.trim();
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    const name = typeof obj.name === "string" ? obj.name.trim() : "";
    const address = typeof obj.address === "string" ? obj.address.trim() : "";
    if (name && address) return `${name} <${address}>`;
    return address || name;
  }
  return "";
}

export function parseQqEmailListPayload(result: unknown): SensorMailEvent[] {
  const payload = extractMcpToolPayload(result);
  if (!payload) return [];
  const rawList = Array.isArray(payload.messages)
    ? payload.messages
    : Array.isArray(payload.items)
      ? payload.items
      : [];

  const out: SensorMailEvent[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = String(rec.message_ref ?? rec.uid ?? rec.id ?? "").trim();
    if (!id) continue;
    const from = formatEmailAddressField(rec.from ?? rec.sender);
    const subject = String(rec.subject ?? "").trim();
    const snippet = String(rec.snippet ?? rec.preview ?? "").trim();
    const date = typeof rec.date === "string" ? rec.date.trim() : undefined;
    out.push({
      id,
      from,
      subject,
      snippet: snippet.slice(0, MAX_SENSOR_SNIPPET_CHARS),
      ...(date ? { date } : {}),
    });
  }
  return out;
}

export const qqEmailSensorAdapter: EventSensorAdapter = {
  id: "sensor_qq_email",
  kind: "qq_email",
  defaultName: "QQ 邮箱",
  defaultPollIntervalSec: 300,

  async probe(ctx: SensorRuntimeContext): Promise<SensorProbeResult> {
    const configured = await hasQqEmailLocalConfig(ctx);
    if (!configured) {
      return { availability: "unconfigured", note: "未检测到本机 QQ 邮箱配置" };
    }
    const bin = await resolveQqEmailMcpBinary(ctx);
    if (!bin) {
      return { availability: "unconfigured", note: "未检测到本机 qq-email-mcp 通道" };
    }
    const timeoutMs = Math.min(ctx.timeoutMs ?? SENSOR_ADAPTER_TIMEOUT_MS, 15_000);
    try {
      const res = await callStdioMcpTool({
        command: bin,
        toolName: "mail_status",
        toolArgs: {},
        timeoutMs,
        loginPath: ctx.loginPath,
      });
      const payload = extractMcpToolPayload(res);
      if (payload && payload.ready === false) {
        return { availability: "unconfigured", note: "QQ 邮箱通道未就绪" };
      }
      return { availability: "ready", note: "已就绪" };
    } catch (err) {
      return {
        availability: "error",
        note: `探测失败：${sanitizeSensorDiagnostic(err instanceof Error ? err.message : String(err))}`,
      };
    }
  },

  async fetchRecent(ctx: SensorRuntimeContext, limit: number): Promise<SensorMailEvent[]> {
    const configured = await hasQqEmailLocalConfig(ctx);
    if (!configured) {
      throw new Error("未检测到本机 QQ 邮箱配置");
    }
    const bin = await resolveQqEmailMcpBinary(ctx);
    if (!bin) {
      throw new Error("未检测到本机 qq-email-mcp 通道");
    }
    const safeLimit = Math.min(30, Math.max(1, Math.floor(limit)));
    const timeoutMs = Math.min(ctx.timeoutMs ?? SENSOR_ADAPTER_TIMEOUT_MS, 15_000);
    const res = await callStdioMcpTool({
      command: bin,
      toolName: "mail_list",
      toolArgs: {
        folder: "INBOX",
        limit: safeLimit,
        recent_days: 7,
        include_snippet: true,
      },
      timeoutMs,
      loginPath: ctx.loginPath,
    });
    return parseQqEmailListPayload(res);
  },
};

export const BUILTIN_SENSOR_ADAPTERS: ReadonlyMap<EventSensorKind, EventSensorAdapter> = new Map([
  [qqEmailSensorAdapter.kind, qqEmailSensorAdapter],
]);

export const MAX_WEBHOOK_EMAIL_SNIPPET_CHARS = 1_200;
export const MAX_WEBHOOK_EMAIL_BODY_BYTES = 64 * 1024;
export const WEBHOOK_SENSOR_READY_NOTE = "Webhook 实时推送（零轮询，等待上游邮件转发）";
export const WEBHOOK_SENSOR_UNCONFIGURED_NOTE = "请先开启本地 Webhook 并配置鉴权密钥";

export interface WebhookEmailIngestPayload {
  sensorId?: string;
  id?: string;
  from: string;
  to?: string;
  subject: string;
  snippet: string;
  date?: string;
  linkUrl?: string;
  labels?: string[];
}

/**
 * T-065: Constant-time secret verification for `POST /api/sensors/email`.
 * Prefers `webhookSecret`, falling back to `channelBridgeInboundToken` when `webhookSecret` is empty.
 * Fails closed with 503 when neither secret is configured.
 */
export function verifyWebhookEmailSecret(
  authHeader: string | undefined,
  secretHeader: string | undefined,
  secrets: { webhookSecret?: string; channelBridgeInboundToken?: string },
): { ok: boolean; statusCode: 200 | 401 | 503; error?: string } {
  const expected =
    (secrets.webhookSecret ?? "").trim() || (secrets.channelBridgeInboundToken ?? "").trim();
  if (!expected) {
    return { ok: false, statusCode: 503, error: "Webhook secret is not configured" };
  }

  let candidate = "";
  const rawAuth = (authHeader ?? "").trim();
  if (/^bearer\s+/i.test(rawAuth)) {
    candidate = rawAuth.replace(/^bearer\s+/i, "").trim();
  } else if (secretHeader && secretHeader.trim()) {
    candidate = secretHeader.trim();
  }
  if (!candidate) {
    return { ok: false, statusCode: 401, error: "Unauthorized" };
  }

  const expectedDigest = crypto.createHash("sha256").update(expected, "utf8").digest();
  const actualDigest = crypto.createHash("sha256").update(candidate, "utf8").digest();
  if (!crypto.timingSafeEqual(expectedDigest, actualDigest)) {
    return { ok: false, statusCode: 401, error: "Unauthorized" };
  }
  return { ok: true, statusCode: 200 };
}

/**
 * T-065: Deterministic idempotency key for inbound webhook emails when upstream omits `id`.
 */
export function computeWebhookEmailId(input: {
  id?: string;
  from: string;
  subject: string;
  date?: string;
  snippet: string;
}): string {
  const rawId = typeof input.id === "string" ? input.id.trim() : "";
  if (rawId) {
    return rawId.slice(0, 160);
  }
  const basis = `${input.from.trim()}\n${input.subject.trim()}\n${(input.date ?? "").trim()}\n${input.snippet.trim().slice(0, 120)}`;
  const hash = crypto.createHash("sha256").update(basis, "utf8").digest("hex").slice(0, 24);
  return `wh_${hash}`;
}

const FORWARDING_CONFIRM_SENDER_RE =
  /(?:forwarding-noreply@google\.com|mail-noreply@google\.com)/iu;
const FORWARDING_CONFIRM_SUBJECT_RE =
  /(?:forwarding\s+confirmation|gmail\s+forwarding|转发确认|确认转发|自动转发确认|邮件转发验证|confirm\s+forwarding)/iu;

/**
 * T-065: Fast-path detector for email forwarding confirmation emails (e.g. Gmail Forwarding Confirmation)
 * so they bypass L0 OTP/noreply filters and L1 ignore risk and immediately notify the user.
 */
export function isEmailForwardingConfirmation(
  event: Pick<SensorMailEvent, "from" | "subject" | "snippet">,
): boolean {
  const from = (event.from ?? "").trim();
  const subject = (event.subject ?? "").trim();
  const snippet = (event.snippet ?? "").trim();
  if (FORWARDING_CONFIRM_SENDER_RE.test(from)) {
    if (
      from.toLowerCase().includes("forwarding-noreply@google.com") ||
      FORWARDING_CONFIRM_SUBJECT_RE.test(`${subject}\n${snippet}`)
    ) {
      return true;
    }
  }
  return FORWARDING_CONFIRM_SUBJECT_RE.test(subject);
}

/**
 * T-065: Build a clear, actionable short bubble for email forwarding confirmation emails,
 * extracting any confirmation code and/or HTTPS confirmation link.
 */
export function buildForwardingConfirmationBubble(
  sensorName: string,
  event: SensorMailEvent,
  userName?: string,
): { text: string; details: string } {
  const combined = `${event.subject}\n${event.snippet}`;
  const codeMatch =
    /(?:confirmation\s+code|确认码|验证码|确认编号)[：:\s#]*([0-9]{6,10})/iu.exec(combined) ??
    /\(#([0-9]{6,10})\)/.exec(event.subject);
  const urlMatch = /https:\/\/[^\s<>)"'\]）]+/iu.exec(event.snippet);
  const confirmCode = codeMatch?.[1];
  const confirmUrl = urlMatch?.[0] || event.linkUrl;

  const greeting = userName?.trim() ? `${userName.trim()}，` : "";
  const parts: string[] = [
    `${greeting}收到 **${sensorName}** 的转发确认邮件，需要你完成最后一步激活：`,
  ];
  if (confirmCode) {
    parts.push(`确认码：**${confirmCode}**`);
  }
  if (confirmUrl && /^https?:\/\//i.test(confirmUrl)) {
    parts.push(`[点击确认激活转发](${confirmUrl})`);
  }
  if (!confirmCode && !confirmUrl) {
    parts.push(`主题：「${event.subject || "邮箱转发确认"}」，请查看邮件完成确认。`);
  }

  return {
    text: parts.join("\n"),
    details: [
      `发件人：${event.from || "未知"}`,
      `主题：${event.subject || "无主题"}`,
      event.date ? `时间：${event.date}` : "",
      event.snippet ? `摘要：${event.snippet.slice(0, 600)}` : "",
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

// T-081: 10-minute rolling deduplication window for related same-sender / same-topic emails
// (e.g., binding verification code + binding success notification within 3 minutes),
// with a hard circuit breaker that NEVER suppresses urgent risk escalations or forwarding confirmations.
export const DEFAULT_EMAIL_DEDUP_WINDOW_MS = 10 * 60_000;
const MAX_EMAIL_DEDUP_ENTRIES = 200;

const URGENT_RISK_ESCALATION_EXTRA_RE =
  /(?:账号被盗|账户被盗|盗号|风控拦截|风险提示|异常操作|非本人操作|强制下线|account\s+compromised|unauthorized\s+access|suspicious\s+activity)/iu;

const PUBLIC_EMAIL_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "qq.com",
  "foxmail.com",
  "163.com",
  "126.com",
  "yeah.net",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "icloud.com",
  "me.com",
  "yahoo.com",
  "proton.me",
  "protonmail.com",
]);

const SUBJECT_REPLY_PREFIX_RE = /^(?:(?:re|fwd?|fw|回复|答复|转发)\s*[:：]\s*)+/iu;
const SUBJECT_BRACKET_TAG_RE = /^[\s【\[](?:[^】\]]{1,24})[】\]]\s*/u;
const SUBJECT_STATUS_NOISE_RE =
  /(?:验证码|校验码|动态码|安全码|一次性密码|确认码|通知|提醒|确认|成功|已完成|完成|已绑定|已解绑|已更新|已开启|已关闭|verification\s*code|verify\s*code|security\s*code|one-?time\s*(?:pass)?code|confirmation|confirmed|notification|notice|alert|reminder|succeeded|success(?:ful(?:ly)?)?|completed|verified|updated)/giu;

const GENERIC_TOPIC_STOPWORDS = new Set([
  "your",
  "the",
  "for",
  "and",
  "with",
  "from",
  "this",
  "that",
  "have",
  "has",
  "been",
  "you",
  "our",
  "new",
  "您的",
  "你的",
  "系统",
  "消息",
  "邮件",
  "服务",
  "关于",
  "请查收",
]);

export interface NormalizedEmailSender {
  address: string;
  domain: string;
  rootDomain: string;
  isPublicDomain: boolean;
}

export interface NormalizedEmailTopic {
  core: string;
  tokens: string[];
}

export interface EmailDedupCheckResult {
  suppressed: boolean;
  reason?: "l0_window_dedup";
  matchedEventId?: string;
  bypassedRisk?: boolean;
}

/**
 * T-081: Hard circuit breaker for urgent financial/security risk escalations.
 * Emails matching margin calls, liquidations, freezes, unauthorized/unusual logins,
 * or non-self operations MUST NEVER be suppressed by the 10-minute dedup window.
 */
export function isUrgentRiskEscalationEmail(
  event: Pick<SensorMailEvent, "from" | "subject" | "snippet">,
): boolean {
  const combined = `${event.subject ?? ""}\n${event.snippet ?? ""}`;
  return (
    BROKER_HIGH_RISK_RE.test(combined) ||
    SECURITY_ALERT_RE.test(combined) ||
    URGENT_RISK_ESCALATION_EXTRA_RE.test(combined)
  );
}

function extractRootDomain(domain: string): string {
  const clean = domain.trim().toLowerCase().replace(/^\.+|\.+$/g, "");
  if (!clean) return "";
  const parts = clean.split(".").filter(Boolean);
  if (parts.length <= 2) return clean;
  const lastTwo = parts.slice(-2).join(".");
  if (/^(?:co|com|org|net|gov|edu)\.[a-z]{2}$/.test(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join(".");
  }
  return lastTwo;
}

export function normalizeEmailSenderKey(from: string): NormalizedEmailSender {
  const raw = (from ?? "").trim().toLowerCase();
  const angleMatch = /<([^<>\s@]+@[^<>\s@]+)>/.exec(raw);
  const directMatch = angleMatch ?? /([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})/i.exec(raw);
  const address = (directMatch?.[1] ?? "").trim().toLowerCase();
  const domain = address.includes("@") ? address.split("@")[1] ?? "" : "";
  const rootDomain = extractRootDomain(domain);
  const isPublicDomain = Boolean(
    domain && (PUBLIC_EMAIL_DOMAINS.has(domain) || PUBLIC_EMAIL_DOMAINS.has(rootDomain)),
  );
  return { address, domain, rootDomain, isPublicDomain };
}

export function normalizeEmailSubjectTopic(subject: string): NormalizedEmailTopic {
  let clean = (subject ?? "").trim();
  // Strip repeated Re:/Fwd: and leading [Tag] / 【品牌】 prefixes
  for (let i = 0; i < 4; i += 1) {
    const next = clean
      .replace(SUBJECT_REPLY_PREFIX_RE, "")
      .replace(SUBJECT_BRACKET_TAG_RE, "")
      .trim();
    if (next === clean) break;
    clean = next;
  }

  const stripped = clean
    .replace(SUBJECT_STATUS_NOISE_RE, " ")
    .replace(/#?\b\d{4,}\b/g, " ")
    .replace(/[\p{P}\p{S}]+/gu, " ")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

  const tokenSet = new Set<string>();
  for (const part of stripped.split(" ")) {
    if (!part) continue;
    if (/^[a-z0-9]+$/i.test(part)) {
      if (part.length >= 2 && !GENERIC_TOPIC_STOPWORDS.has(part)) {
        tokenSet.add(part);
      }
      continue;
    }
    // Extract CJK bigrams & short runs so "邮箱绑定" and "绑定邮箱" overlap cleanly
    const cjkRuns = part.match(/[\u4e00-\u9fff]+/g) ?? [];
    for (const run of cjkRuns) {
      if (run.length >= 2 && !GENERIC_TOPIC_STOPWORDS.has(run)) {
        tokenSet.add(run);
      }
      for (let i = 0; i + 2 <= run.length; i += 1) {
        const bg = run.slice(i, i + 2);
        if (!GENERIC_TOPIC_STOPWORDS.has(bg)) tokenSet.add(bg);
      }
    }
    const latinRuns = part.match(/[a-z0-9]{2,}/gi) ?? [];
    for (const lr of latinRuns) {
      if (!GENERIC_TOPIC_STOPWORDS.has(lr)) tokenSet.add(lr);
    }
  }

  const core = stripped.replace(/\s+/g, "");
  return { core, tokens: [...tokenSet] };
}

export function areEmailsRelatedWithinWindow(
  a: { sender: NormalizedEmailSender; topic: NormalizedEmailTopic },
  b: { sender: NormalizedEmailSender; topic: NormalizedEmailTopic },
): boolean {
  const sameAddress = Boolean(a.sender.address && a.sender.address === b.sender.address);
  const sameNonPublicOrg = Boolean(
    !a.sender.isPublicDomain &&
      !b.sender.isPublicDomain &&
      a.sender.rootDomain &&
      a.sender.rootDomain === b.sender.rootDomain,
  );

  const coreA = a.topic.core;
  const coreB = b.topic.core;
  const topicExactOrSubstring =
    Boolean(coreA && coreB) &&
    (coreA === coreB ||
      (coreA.length >= 2 && coreB.includes(coreA)) ||
      (coreB.length >= 2 && coreA.includes(coreB)));

  const setB = new Set(b.topic.tokens);
  const sharedTokens = a.topic.tokens.filter((t) => setB.has(t));

  if (sameAddress || sameNonPublicOrg) {
    if (topicExactOrSubstring) return true;
    if (sharedTokens.length >= 1) return true;
    if (sameAddress && coreA.length < 2 && coreB.length < 2) return true;
    return false;
  }

  // Different senders / public domains: only dedup if normalized topic core is long & identical
  return coreA.length >= 6 && coreA === coreB;
}

interface RecentEmailDedupEntry {
  sensorId: string;
  eventId: string;
  sender: NormalizedEmailSender;
  topic: NormalizedEmailTopic;
  recordedAtMs: number;
}

export class RecentEmailDedupWindow {
  private readonly windowMs: number;
  private entries: RecentEmailDedupEntry[] = [];

  constructor(windowMs = DEFAULT_EMAIL_DEDUP_WINDOW_MS) {
    this.windowMs = Math.max(1_000, windowMs);
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - this.windowMs;
    if (this.entries.length > 0) {
      this.entries = this.entries.filter((e) => e.recordedAtMs >= cutoff);
    }
  }

  checkAndRecord(
    sensorId: string,
    event: Pick<SensorMailEvent, "id" | "from" | "subject" | "snippet">,
    nowMs = Date.now(),
  ): EmailDedupCheckResult {
    this.prune(nowMs);

    const sender = normalizeEmailSenderKey(event.from);
    const topic = normalizeEmailSubjectTopic(event.subject);

    // Circuit breaker: forwarding confirmations & urgent risk escalations NEVER get suppressed
    if (isEmailForwardingConfirmation(event) || isUrgentRiskEscalationEmail(event)) {
      this.recordEntry({
        sensorId,
        eventId: event.id,
        sender,
        topic,
        recordedAtMs: nowMs,
      });
      return { suppressed: false, bypassedRisk: true };
    }

    const match = this.entries.find(
      (existing) =>
        existing.sensorId === sensorId &&
        areEmailsRelatedWithinWindow(
          { sender: existing.sender, topic: existing.topic },
          { sender, topic },
        ),
    );
    if (match) {
      return {
        suppressed: true,
        reason: "l0_window_dedup",
        matchedEventId: match.eventId,
      };
    }

    this.recordEntry({
      sensorId,
      eventId: event.id,
      sender,
      topic,
      recordedAtMs: nowMs,
    });
    return { suppressed: false };
  }

  deduplicateBatch(
    sensorId: string,
    events: readonly SensorMailEvent[],
    nowMs = Date.now(),
  ): { kept: SensorMailEvent[]; suppressed: Array<{ event: SensorMailEvent; matchedEventId?: string }> } {
    const kept: SensorMailEvent[] = [];
    const suppressed: Array<{ event: SensorMailEvent; matchedEventId?: string }> = [];
    for (const ev of events) {
      const check = this.checkAndRecord(sensorId, ev, nowMs);
      if (check.suppressed) {
        suppressed.push({ event: ev, matchedEventId: check.matchedEventId });
      } else {
        kept.push(ev);
      }
    }
    return { kept, suppressed };
  }

  clear(): void {
    this.entries = [];
  }

  private recordEntry(entry: RecentEmailDedupEntry): void {
    this.entries.push(entry);
    if (this.entries.length > MAX_EMAIL_DEDUP_ENTRIES) {
      this.entries = this.entries.slice(-MAX_EMAIL_DEDUP_ENTRIES);
    }
  }
}
