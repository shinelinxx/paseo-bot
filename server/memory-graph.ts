import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  ActiveThreadContextSchema,
  MemoryEdgeSchema,
  MemoryFactCategorySchema,
  MemoryFactSchema,
  type ActiveThreadContext,
  type MemoryEdge,
  type MemoryFact,
  type MemoryFactCategory,
} from "../shared/contracts.ts";
import { computeNormalizedHash, createShortId, getPluginDataDir } from "./storage.ts";

export const MEMORY_GRAPH_VERSION = 1;
export const DEFAULT_ACTIVE_THREAD_TTL_MS = 30 * 60 * 1000;
export const MAX_ACTIVE_ENTITIES = 6;
export const MAX_FACT_LENGTH = 120;
export const DEFAULT_TOP_K_FACTS = 5;

export interface MemoryGraphFile {
  version: number;
  bootstrappedFromMemoryHash?: string;
  facts: MemoryFact[];
  edges: MemoryEdge[];
  activeContext?: ActiveThreadContext;
}

export interface MemorySearchOptions {
  limit?: number;
  nowMs?: number;
  activeContext?: ActiveThreadContext;
  knownProjectKeys?: readonly string[];
  includeInvalidated?: boolean;
  includeArchived?: boolean;
}

export interface MemorySearchHit {
  fact: MemoryFact;
  score: number;
  bm25Score: number;
  entityScore: number;
  recencyScore: number;
  activeContextScore: number;
  viaGraphHop: boolean;
}

export interface MemorySearchResult {
  facts: MemoryFact[];
  hits: MemorySearchHit[];
  edges: MemoryEdge[];
  matchedEntities: string[];
  inferredProjectKeys: string[];
  /** T-049: True only when query directly/strongly matched a domain entity or project (not weak generic-word overlap). */
  hasStrongDomainMatch: boolean;
  switchedTopic: boolean;
  latencyMs: number;
}

export interface ContextualIntentRewriteInput {
  text: string;
  replyToText?: string;
  /** T-049: Most recent assistant reply in live chat stream (for <=5min live-dialogue priority over stale memory). */
  recentAssistantReply?: {
    text: string;
    createdAt?: string;
  };
  recentTurnWindowMs?: number;
  knownProjectKeys?: readonly string[];
  knownWorkspaces?: readonly { cwd: string; label: string }[];
  nowMs?: number;
  limit?: number;
}

export interface ContextualIntentRewriteResult {
  originalText: string;
  rewrittenIntent: string;
  hasEllipsisOrReference: boolean;
  usedActiveContext: boolean;
  /** T-049: True when a recent (<=5min) live dialogue reply took precedence over stale activeContext. */
  prioritizedRecentDialogue: boolean;
  /** T-049: True only when searchMemoryGraph produced a high-confidence domain entity/project match. */
  hasStrongDomainMatch: boolean;
  switchedTopic: boolean;
  resolvedEntities: string[];
  resolvedProjectKey?: string;
  recalledFacts: MemoryFact[];
  recalledEdges: MemoryEdge[];
  latencyMs: number;
}

export const DEFAULT_RECENT_DIALOGUE_WINDOW_MS = 5 * 60 * 1000;
export const DEFAULT_RECENT_CONTEXT_WINDOW_MS = 10 * 60 * 1000;

export interface RecentConversationMessageLike {
  id: string;
  createdAt?: string;
  role: string;
  kind?: string;
  status?: string;
  text?: string;
  triggerId?: string;
  triggerName?: string;
}

/**
 * T-049: Build a clean `[最近对话上下文]` block from the last 10 minutes (2-4 valid turns),
 * filtering transitional `ack` placeholders, pinning quoted `replyToMessageId` at the top,
 * keeping 400-500 chars per message and ~1200 chars total so delegated agents never lose live context.
 */
export function buildRecentConversationContext(
  messages: readonly RecentConversationMessageLike[],
  opts?: {
    excludeMessageIds?: readonly string[];
    replyToMessageId?: string;
    windowMs?: number;
    maxTurns?: number;
    maxPerMessageChars?: number;
    maxTotalChars?: number;
    nowMs?: number;
  },
): string {
  const nowMs = opts?.nowMs ?? Date.now();
  const windowMs = opts?.windowMs ?? DEFAULT_RECENT_CONTEXT_WINDOW_MS;
  const maxTurns = Math.max(1, opts?.maxTurns ?? 4);
  const maxPerMsg = Math.max(120, opts?.maxPerMessageChars ?? 450);
  const maxTotal = Math.max(300, opts?.maxTotalChars ?? 1200);
  const excludeSet = new Set((opts?.excludeMessageIds ?? []).filter(Boolean));
  const replyToId = opts?.replyToMessageId?.trim();

  const isValidMsg = (m: RecentConversationMessageLike): boolean => {
    if (!m || excludeSet.has(m.id)) return false;
    if (m.kind === "ack") return false;
    if (m.status === "thinking" || m.status === "sending") return false;
    const text = (m.text ?? "").trim();
    if (!text) return false;
    return true;
  };

  const formatEntry = (m: RecentConversationMessageLike, isPinnedQuote: boolean): string => {
    const rawText = (m.text ?? "").trim().replace(/\s+\n/g, "\n");
    const clipped =
      rawText.length <= maxPerMsg ? rawText : `${rawText.slice(0, maxPerMsg - 1).trimEnd()}…`;
    const roleLabel = m.role === "user" ? "用户" : m.role === "assistant" ? "管家" : m.role;
    const metaParts: string[] = [isPinnedQuote ? `引用消息 · ${roleLabel}` : roleLabel];
    if (m.triggerId) metaParts.push(`triggerId="${m.triggerId}"`);
    if (m.triggerName) metaParts.push(m.triggerName);
    return `- [${metaParts.join(" | ")}]: ${clipped}`;
  };

  const selected: Array<{ msg: RecentConversationMessageLike; pinned: boolean }> = [];
  const selectedIds = new Set<string>();

  if (replyToId) {
    const quoted = messages.find((m) => m.id === replyToId && isValidMsg(m));
    if (quoted) {
      selected.push({ msg: quoted, pinned: true });
      selectedIds.add(quoted.id);
    }
  }

  // Collect recent valid messages within the 10-minute window (from newest backwards, then chronological)
  const recentCandidates: RecentConversationMessageLike[] = [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!isValidMsg(m) || selectedIds.has(m.id)) continue;
    if (m.createdAt) {
      const ts = Date.parse(m.createdAt);
      if (Number.isFinite(ts) && nowMs - ts > windowMs) {
        continue;
      }
    }
    recentCandidates.push(m);
    if (recentCandidates.length >= maxTurns - selected.length) break;
  }
  recentCandidates.reverse();
  for (const m of recentCandidates) {
    selected.push({ msg: m, pinned: false });
  }

  if (selected.length === 0) return "";

  const header = "[最近对话上下文]";
  const lines: string[] = [];
  let usedChars = header.length;

  for (const item of selected) {
    const line = formatEntry(item.msg, item.pinned);
    if (lines.length === 0) {
      const maxFirst = Math.max(200, maxTotal - header.length - 1);
      const bounded = line.length <= maxFirst ? line : `${line.slice(0, maxFirst - 1).trimEnd()}…`;
      lines.push(bounded);
      usedChars += bounded.length + 1;
    } else if (usedChars + line.length + 1 <= maxTotal) {
      lines.push(line);
      usedChars += line.length + 1;
    } else {
      const remaining = maxTotal - usedChars - 1;
      if (remaining >= 100) {
        lines.push(`${line.slice(0, remaining - 1).trimEnd()}…`);
      }
      break;
    }
  }

  return `${header}\n${lines.join("\n")}`;
}

export type MemoryReconcileOpType = "ADD" | "UPDATE" | "INVALIDATE" | "NOOP";

export interface MemoryReconcileEdgeInput {
  fromEntity: string;
  relation: string;
  toEntity: string;
  projectKey?: string;
}

export interface MemoryReconcileOperation {
  op: MemoryReconcileOpType;
  fact?: string;
  category?: MemoryFactCategory;
  entities?: string[];
  projectKey?: string;
  confidence?: number;
  targetFactId?: string;
  edges?: MemoryReconcileEdgeInput[];
}

export interface MemoryReconcileSummary {
  added: number;
  updated: number;
  invalidated: number;
  noop: number;
  edgesUpserted: number;
}

const STOPWORDS = new Set([
  "的",
  "了",
  "是",
  "在",
  "我",
  "你",
  "他",
  "她",
  "它",
  "们",
  "这",
  "那",
  "个",
  "一",
  "一下",
  "帮我",
  "请",
  "把",
  "给",
  "和",
  "与",
  "或",
  "也",
  "都",
  "就",
  "有",
  "没",
  "不",
  "要",
  "会",
  "可以",
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "have",
  "are",
  "was",
  "were",
  "you",
  "your",
  "our",
]);

const ELLIPSIS_OR_REFERENCE_RE =
  /(?:它|这个|那个|刚才那个|上面那个|前面那个|顺便|也改一下|也加上|也查一下|也看看|也同步|换成|改一下|再看看|再查下|再查一下|那张卡|那个项目|那件事|那个规则|那个任务|继续推进|继续优化|继续处理|继续查|按这个|用这个|帮我查下它|把那个|把这个|^(?:继续|再查下|再看看|改一下))/u;

const SHORT_ACK_OR_GREETING_RE =
  /^(?:好|好的|好哒|好嘞|收到|嗯|嗯嗯|哦|行|可以|没问题|谢谢|多谢|辛苦了?|知道了?|了解|明白|ok|okay|thanks|thx|got it|yes|no|sure|hi|hello|hey|早|早安|晚安|你好|在吗|进度|看明细|明细|状态|继续|算了|取消|确认\s*\d{4}|\d{4})$/iu;

const LOCAL_CONTROL_COMMAND_RE =
  /^(?:\/pause|\/resume|\/tidy(?:\s+(?:preview|apply|now))?|暂停全部后台规则|恢复后台规则)$/iu;

const CJK_RUN_RE = /[\u4e00-\u9fff]+/g;
const LATIN_TOKEN_RE = /[a-z0-9]+(?:[._-][a-z0-9]+)*/gi;

/**
 * Bilingual tokenizer:
 * - English / alphanumeric tokens (lowercased, keeping domain/repo separators like `.`, `-`, `_`)
 * - Chinese CJK runs split into overlapping 2-grams (plus short full runs <= 6 chars)
 * - Removes common stopwords for cleaner BM25 scoring.
 */
export function tokenizeBilingual(raw: string): string[] {
  const text = (raw ?? "").trim();
  if (!text) return [];
  const tokens: string[] = [];

  const latinMatches = text.match(LATIN_TOKEN_RE) ?? [];
  for (const m of latinMatches) {
    const lower = m.toLowerCase();
    if (lower.length < 2 || STOPWORDS.has(lower)) continue;
    tokens.push(lower);
    if (lower.includes("-") || lower.includes("_") || lower.includes(".")) {
      for (const part of lower.split(/[._-]+/)) {
        if (part.length >= 2 && !STOPWORDS.has(part)) {
          tokens.push(part);
        }
      }
    }
  }

  const cjkRuns = text.match(CJK_RUN_RE) ?? [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      if (!STOPWORDS.has(run)) tokens.push(run);
      continue;
    }
    if (run.length <= 6 && !STOPWORDS.has(run)) {
      tokens.push(run);
    }
    for (let i = 0; i < run.length - 1; i += 1) {
      const bg = run.slice(i, i + 2);
      if (!STOPWORDS.has(bg)) {
        tokens.push(bg);
      }
    }
  }

  return tokens;
}

export function normalizeEntity(raw: string): string {
  return (raw ?? "")
    .trim()
    .replace(/^[「『《【\[("'""]+|[」』》】\])'""]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeEntityKey(raw: string): string {
  return normalizeEntity(raw).toLowerCase();
}

export function hasEllipsisOrReferenceSignal(text: string): boolean {
  const clean = (text ?? "").trim();
  if (!clean) return false;
  return ELLIPSIS_OR_REFERENCE_RE.test(clean);
}

/**
 * L0 0-token pre-filter before scheduling async L1 memory extraction.
 * Skips pure greetings, short confirmations, local control commands, and 4-digit codes.
 */
export function shouldSkipMemoryExtraction(userText: string): boolean {
  const clean = (userText ?? "").trim();
  if (!clean) return true;
  if (LOCAL_CONTROL_COMMAND_RE.test(clean)) return true;

  const stripped = clean
    .replace(/[\s，,。！？!?.、~～…—–-]+/g, "")
    .trim();
  if (!stripped) return true;
  if (SHORT_ACK_OR_GREETING_RE.test(clean) || SHORT_ACK_OR_GREETING_RE.test(stripped)) {
    return true;
  }
  if (stripped.length <= 4 && !/[a-z0-9._-]{3,}/i.test(stripped)) {
    return true;
  }
  return false;
}

/**
 * Extract a concise Core Memory slice from MEMORY.md so every L1 turn receives
 * high-priority persona/preference rules without dumping hundreds of raw lines.
 */
export function extractConciseCoreMemory(
  memoryContent: string,
  maxChars = 1_600,
): string {
  const raw = (memoryContent ?? "").trim();
  if (!raw) return "";
  if (raw.length <= maxChars) return raw;

  const lines = raw.split(/\r?\n/);
  const priorityLines: string[] = [];
  const otherLines: string[] = [];
  const HIGH_PRIORITY_RE =
    /(?:称呼|叫我|昵称|偏好|风格|原则|铁律|红线|禁|严禁|微信|排版|语言|项目|工作区|映射|规则|rule|prefer|style|name|workspace|project)/iu;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("#") || HIGH_PRIORITY_RE.test(trimmed)) {
      priorityLines.push(line);
    } else {
      otherLines.push(line);
    }
  }

  const out: string[] = [];
  let len = 0;
  for (const line of [...priorityLines, ...otherLines]) {
    if (len + line.length + 1 > maxChars) break;
    out.push(line);
    len += line.length + 1;
  }
  return out.join("\n").trim();
}

function inferCategoryFromText(text: string): MemoryFactCategory {
  if (/(?:工作区|项目|仓库|目录|repo|workspace|project|\/Users\/|~\/)/iu.test(text)) {
    return "project";
  }
  if (/(?:域名|账号|卡|信用卡|邮箱|服务器|钱包|资产|订阅|会员|domain|account|card|server)/iu.test(text)) {
    return "asset";
  }
  if (/(?:偏好|称呼|叫我|不要|别再|以后|习惯|风格|静音|免打扰|prefer|style|mute)/iu.test(text)) {
    return "preference";
  }
  if (/(?:待办|跟进|记得|承诺|下周|明天|到期|续费|todo|follow[- ]?up|remind)/iu.test(text)) {
    return "commitment";
  }
  if (/(?:同事|朋友|联系人|团队|负责|person|contact)/iu.test(text)) {
    return "person";
  }
  return "knowledge";
}

function extractInlineEntitiesFromLine(line: string): string[] {
  const found = new Set<string>();
  const add = (val: string) => {
    const clean = normalizeEntity(val);
    if (clean.length >= 2 && clean.length <= 40 && !STOPWORDS.has(clean.toLowerCase())) {
      found.add(clean);
    }
  };

  for (const m of line.matchAll(/`([^`]{2,40})`/g)) {
    add(m[1]);
  }
  for (const m of line.matchAll(/[「『《【]([^」』》】]{2,32})[」』》】]/g)) {
    add(m[1]);
  }
  for (const m of line.matchAll(/\b([a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?\.(?:com|net|org|io|dev|ai|cn|app|co))\b/gi)) {
    add(m[1].toLowerCase());
  }
  const colonSplit = line.match(/^([^：:]{2,24})[：:]/);
  if (colonSplit) {
    add(colonSplit[1]);
  }
  return [...found].slice(0, 6);
}

const NON_PROJECT_KEY_BLACKLIST = new Set([
  "shanghai",
  "beijing",
  "utc",
  "gmt",
  "schedules",
  "bg",
  "memory",
  "state",
]);

const NON_PROJECT_FILE_EXT_RE =
  /\.(?:json|md|txt|ts|tsx|js|mjs|cjs|yml|yaml|toml|log|env|sh|py|plist)$/i;

const FILESYSTEM_PROJECT_PATH_RE =
  /(?:^|[\s`"'（(：:·])((?:~\/|\/(?:Users|home|opt|var|srv|Volumes|workspace|projects|repos)\/)[^\s,，;；)）（「」"'`\[\]<>。！!？?]+)/u;

/**
 * T-044: Clean and validate a projectKey extracted from MEMORY.md or LLM output,
 * stripping backticks / parenthetical notes and rejecting timezones (e.g. Shanghai) or config filenames.
 */
export function sanitizeProjectKey(raw: string | undefined | null): string | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  let clean = raw
    .trim()
    .replace(/^[`"'（(\[【]+/u, "")
    .split(/[`（(\[【\s]/u)[0]
    .replace(/[`"'）)\]】.,，;；:：。]+$/u, "")
    .trim();
  if (!clean || clean.length < 2 || clean.length > 48) return undefined;
  if (NON_PROJECT_KEY_BLACKLIST.has(clean.toLowerCase())) return undefined;
  if (NON_PROJECT_FILE_EXT_RE.test(clean)) return undefined;
  if (!/^[A-Za-z0-9._\u4e00-\u9fa5-]+$/u.test(clean)) return undefined;
  return clean;
}

/**
 * Parse existing MEMORY.md lines into initial atomic facts + project edges
 * for lossless cold-start bootstrapping (never mutates MEMORY.md).
 */
export function parseMemoryMarkdownToBootstrapItems(
  memoryContent: string,
  nowIso = new Date().toISOString(),
): { facts: MemoryFact[]; edges: MemoryEdge[] } {
  const raw = (memoryContent ?? "").trim();
  if (!raw) return { facts: [], edges: [] };

  const facts: MemoryFact[] = [];
  const edges: MemoryEdge[] = [];
  const seenFactNorm = new Set<string>();
  const seenEdgeKey = new Set<string>();

  let currentSection = "";
  let inCodeFence = false;

  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("```")) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence || !trimmed || /^[-*_]{3,}$/.test(trimmed)) continue;

    if (trimmed.startsWith("#")) {
      currentSection = trimmed.replace(/^#+\s*/, "").trim();
      continue;
    }

    const cleaned = trimmed
      .replace(/^(?:[-*+•]|\d+[.)])\s+/, "")
      .replace(/^\[(?:\d{4}-\d{2}-\d{2}[^\]]*)\]\s*/, "")
      .replace(/\*\*/g, "")
      .trim();

    if (cleaned.length < 4) continue;
    const factText = cleaned.slice(0, MAX_FACT_LENGTH);
    const normKey = factText.toLowerCase();
    if (seenFactNorm.has(normKey)) continue;
    seenFactNorm.add(normKey);

    const category = inferCategoryFromText(`${currentSection} ${factText}`);
    const entities = extractInlineEntitiesFromLine(factText);

    // Detect real filesystem paths ("~/projects/foo", "/home/user/bar") while ignoring timezones like Asia/Shanghai
    // or model/acronym slashes like antigravity/gemini-4-carbon or BFMR/BG.
    let projectKey: string | undefined;
    const pathMatch = FILESYSTEM_PROJECT_PATH_RE.exec(factText);
    if (pathMatch) {
      const rawBase = path.basename(pathMatch[1].replace(/\/+$/, ""));
      const cleanBase = sanitizeProjectKey(rawBase);
      if (cleanBase) {
        projectKey = cleanBase;
        if (entities.length > 0 && normalizeEntityKey(entities[0]) !== cleanBase.toLowerCase()) {
          const edgeKey = `${normalizeEntityKey(entities[0])}|handled_by|${cleanBase.toLowerCase()}`;
          if (!seenEdgeKey.has(edgeKey)) {
            seenEdgeKey.add(edgeKey);
            edges.push({
              id: createShortId("edge"),
              fromEntity: entities[0],
              relation: "handled_by",
              toEntity: cleanBase,
              projectKey: cleanBase,
              updatedAt: nowIso,
            });
          }
        }
      }
    }

    facts.push({
      id: createShortId("fact"),
      fact: factText,
      category,
      entities,
      ...(projectKey ? { projectKey } : {}),
      confidence: 0.85,
      pinned: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
  }

  return { facts, edges };
}

function entityMatchesQuery(entity: string, queryLower: string, queryTokens: ReadonlySet<string>): number {
  const eLower = normalizeEntityKey(entity);
  if (!eLower || eLower.length < 2) return 0;
  if (queryLower.includes(eLower)) {
    return 1.0;
  }
  // Substring match for abbreviated Chinese entity references (e.g. "奕驾白" matching "广发奕驾白")
  if (eLower.length >= 3) {
    for (const tok of queryTokens) {
      if (tok.length >= 2 && eLower.includes(tok)) {
        if (eLower.startsWith(tok) || eLower.endsWith(tok)) {
          return 0.85;
        }
        return 0.65;
      }
    }
  }
  return 0;
}

function computeRecencyScore(updatedAt: string, nowMs: number): number {
  const ts = Date.parse(updatedAt);
  if (!Number.isFinite(ts)) return 0.5;
  const ageDays = Math.max(0, (nowMs - ts) / (24 * 60 * 60 * 1000));
  // Half-life ~30 days
  return Math.exp(-ageDays / 43.28);
}

/**
 * Pure, deterministic hybrid retrieval over atomic facts and temporal entity graph.
 * Score = BM25 * 0.50 + entityMatch * 0.30 + recency * 0.10 + activeContext * 0.10
 * Plus 1-hop entity graph expansion to surface linked project groups and related facts.
 */
export function searchMemoryGraph(
  graph: Pick<MemoryGraphFile, "facts" | "edges" | "activeContext">,
  query: string,
  opts: MemorySearchOptions = {},
): MemorySearchResult {
  const startNs = typeof process !== "undefined" && process.hrtime?.bigint
    ? process.hrtime.bigint()
    : null;
  const startMs = Date.now();
  const limit = Math.max(1, Math.min(50, opts.limit ?? DEFAULT_TOP_K_FACTS));
  const nowMs = opts.nowMs ?? Date.now();
  const cleanQuery = (query ?? "").trim();
  const queryLower = cleanQuery.toLowerCase();
  const queryTokensList = tokenizeBilingual(cleanQuery);
  const queryTokens = new Set(queryTokensList);

  const activeFacts = graph.facts.filter(
    (f) =>
      (opts.includeInvalidated || !f.invalidatedAt) &&
      (opts.includeArchived || !f.archivedAt),
  );

  const sortPinnedThenRecent = (a: MemoryFact, b: MemoryFact): number => {
    const aArchived = a.archivedAt ? 1 : 0;
    const bArchived = b.archivedAt ? 1 : 0;
    if (aArchived !== bArchived) return aArchived - bArchived;
    const pinDiff = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
    if (pinDiff !== 0) return pinDiff;
    return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  };

  if (!cleanQuery) {
    const sorted = [...activeFacts]
      .sort(sortPinnedThenRecent)
      .slice(0, limit);
    const elapsedMs = startNs
      ? Number(process.hrtime.bigint() - startNs) / 1e6
      : Date.now() - startMs;
    return {
      facts: sorted,
      hits: sorted.map((fact) => ({
        fact,
        score: computeRecencyScore(fact.updatedAt, nowMs),
        bm25Score: 0,
        entityScore: 0,
        recencyScore: computeRecencyScore(fact.updatedAt, nowMs),
        activeContextScore: 0,
        viaGraphHop: false,
      })),
      edges: graph.edges.slice(0, limit * 2),
      matchedEntities: [],
      inferredProjectKeys: [],
      hasStrongDomainMatch: false,
      switchedTopic: false,
      latencyMs: Number(elapsedMs.toFixed(3)),
    };
  }

  // Resolve valid (non-expired) activeContext
  const rawActive = opts.activeContext ?? graph.activeContext;
  const activeContext =
    rawActive && isActiveThreadContextFresh(rawActive, nowMs) ? rawActive : undefined;

  // Detect explicit entities directly mentioned in the query
  const directQueryEntities = new Set<string>();
  const directQueryEntityOriginals = new Map<string, string>();
  const directProjectKeys = new Set<string>();

  const registerEntityIfMatched = (rawEntity: string) => {
    const clean = normalizeEntity(rawEntity);
    if (!clean) return;
    const score = entityMatchesQuery(clean, queryLower, queryTokens);
    if (score >= 0.8) {
      const key = clean.toLowerCase();
      directQueryEntities.add(key);
      if (!directQueryEntityOriginals.has(key)) {
        directQueryEntityOriginals.set(key, clean);
      }
    }
  };

  for (const f of activeFacts) {
    for (const ent of f.entities) registerEntityIfMatched(ent);
    if (f.projectKey && queryLower.includes(f.projectKey.toLowerCase())) {
      directProjectKeys.add(f.projectKey);
    }
  }
  for (const edge of graph.edges) {
    registerEntityIfMatched(edge.fromEntity);
    registerEntityIfMatched(edge.toEntity);
    if (edge.projectKey && queryLower.includes(edge.projectKey.toLowerCase())) {
      directProjectKeys.add(edge.projectKey);
    }
  }
  for (const pk of opts.knownProjectKeys ?? []) {
    const cleanPk = pk.trim();
    if (cleanPk.length >= 2 && queryLower.includes(cleanPk.toLowerCase())) {
      directProjectKeys.add(cleanPk);
    }
  }

  // Anti-stickiness check: if the user explicitly mentions a new project or non-overlapping entities
  // without ellipsis/reference words, switch topic immediately and do NOT boost old activeContext.
  let switchedTopic = false;
  if (activeContext) {
    const prevEntityKeys = new Set(activeContext.activeEntities.map(normalizeEntityKey));
    const hasEntityOverlap = [...directQueryEntities].some((e) => prevEntityKeys.has(e));
    const hasDifferentProject =
      directProjectKeys.size > 0 &&
      Boolean(activeContext.activeProjectKey) &&
      ![...directProjectKeys].some(
        (pk) => pk.toLowerCase() === activeContext.activeProjectKey?.toLowerCase(),
      );
    const hasFreshNonOverlappingEntities =
      directQueryEntities.size > 0 &&
      prevEntityKeys.size > 0 &&
      !hasEntityOverlap &&
      !hasEllipsisOrReferenceSignal(cleanQuery);

    if (hasDifferentProject || hasFreshNonOverlappingEntities) {
      switchedTopic = true;
    }
  }

  const effectiveActive = switchedTopic ? undefined : activeContext;
  const activeEntityKeys = new Set(
    (effectiveActive?.activeEntities ?? []).map(normalizeEntityKey),
  );
  const activeProjectLower = effectiveActive?.activeProjectKey?.toLowerCase();

  // Build inverted index & BM25 stats over activeFacts
  const docTokens: string[][] = [];
  const docTermFreqs: Map<string, number>[] = [];
  const df = new Map<string, number>();
  let totalDocLen = 0;

  for (const fact of activeFacts) {
    const docText = `${fact.fact} ${fact.entities.join(" ")} ${fact.projectKey ?? ""}`;
    const toks = tokenizeBilingual(docText);
    docTokens.push(toks);
    totalDocLen += toks.length;
    const tf = new Map<string, number>();
    for (const t of toks) {
      tf.set(t, (tf.get(t) ?? 0) + 1);
    }
    docTermFreqs.push(tf);
    for (const t of tf.keys()) {
      df.set(t, (df.get(t) ?? 0) + 1);
    }
  }

  const N = Math.max(1, activeFacts.length);
  const avgDocLen = totalDocLen / N || 1;
  const k1 = 1.5;
  const b = 0.75;

  // Include activeContext entities as soft query expansion when ellipsis/reference is detected
  const expansionTokens = new Set<string>(queryTokens);
  if (effectiveActive && hasEllipsisOrReferenceSignal(cleanQuery)) {
    for (const ent of effectiveActive.activeEntities) {
      for (const tok of tokenizeBilingual(ent)) {
        expansionTokens.add(tok);
      }
    }
    if (effectiveActive.activeProjectKey) {
      for (const tok of tokenizeBilingual(effectiveActive.activeProjectKey)) {
        expansionTokens.add(tok);
      }
    }
  }

  const scored: MemorySearchHit[] = [];

  for (let i = 0; i < activeFacts.length; i += 1) {
    const fact = activeFacts[i];
    const tf = docTermFreqs[i];
    const docLen = docTokens[i].length || 1;

    let rawBm25 = 0;
    for (const qt of expansionTokens) {
      const freq = tf.get(qt) ?? 0;
      if (freq === 0) continue;
      const docFreq = df.get(qt) ?? 0;
      const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
      const num = freq * (k1 + 1);
      const denom = freq + k1 * (1 - b + (b * docLen) / avgDocLen);
      const weight = queryTokens.has(qt) ? 1.0 : 0.55;
      rawBm25 += idf * (num / denom) * weight;
    }
    const bm25Score = rawBm25 > 0 ? rawBm25 / (rawBm25 + 1.5) : 0;

    let entityScore = 0;
    for (const ent of fact.entities) {
      const match = entityMatchesQuery(ent, queryLower, queryTokens);
      if (match > entityScore) entityScore = match;
    }
    if (fact.projectKey && queryLower.includes(fact.projectKey.toLowerCase())) {
      entityScore = Math.max(entityScore, 0.9);
    }

    const recencyScore = computeRecencyScore(fact.updatedAt, nowMs);

    let activeContextScore = 0;
    if (effectiveActive) {
      const entHit = fact.entities.some((e) => activeEntityKeys.has(normalizeEntityKey(e)));
      const projHit = Boolean(
        activeProjectLower &&
          fact.projectKey &&
          fact.projectKey.toLowerCase() === activeProjectLower,
      );
      if (entHit && projHit) {
        activeContextScore = 1.0;
      } else if (entHit || projHit) {
        activeContextScore = 0.75;
      }
    }

    const relevanceSignal = bm25Score + entityScore + activeContextScore;
    if (relevanceSignal <= 0) continue;

    const score =
      bm25Score * 0.5 +
      entityScore * 0.3 +
      recencyScore * 0.1 +
      activeContextScore * 0.1;

    scored.push({
      fact,
      score,
      bm25Score,
      entityScore,
      recencyScore,
      activeContextScore,
      viaGraphHop: false,
    });
  }

  scored.sort((a, b) => b.score - a.score);

  // 1-hop entity graph expansion (T-049: never expand stale activeEntities when query has no reference signal)
  const seedEntityKeys = new Set<string>(directQueryEntities);
  if (effectiveActive && hasEllipsisOrReferenceSignal(cleanQuery)) {
    for (const e of effectiveActive.activeEntities) {
      seedEntityKeys.add(normalizeEntityKey(e));
    }
  }
  for (const topHit of scored.slice(0, 3)) {
    if (topHit.entityScore >= 0.7 || topHit.bm25Score >= 0.55) {
      for (const ent of topHit.fact.entities) {
        seedEntityKeys.add(normalizeEntityKey(ent));
      }
    }
  }

  const expandedEdges: MemoryEdge[] = [];
  const expandedEntityKeys = new Set<string>();
  const inferredProjectKeys = new Set<string>(directProjectKeys);

  for (const edge of graph.edges) {
    const fromKey = normalizeEntityKey(edge.fromEntity);
    const toKey = normalizeEntityKey(edge.toEntity);
    const fromMatchesSeed =
      seedEntityKeys.has(fromKey) ||
      entityMatchesQuery(edge.fromEntity, queryLower, queryTokens) >= 0.65;
    const toMatchesSeed =
      seedEntityKeys.has(toKey) ||
      entityMatchesQuery(edge.toEntity, queryLower, queryTokens) >= 0.65;

    if (fromMatchesSeed || toMatchesSeed) {
      expandedEdges.push(edge);
      if (fromMatchesSeed) {
        expandedEntityKeys.add(toKey);
        directQueryEntityOriginals.set(fromKey, edge.fromEntity);
      }
      if (toMatchesSeed) {
        expandedEntityKeys.add(fromKey);
        directQueryEntityOriginals.set(toKey, edge.toEntity);
      }
      if (edge.projectKey) {
        inferredProjectKeys.add(edge.projectKey);
      } else if (
        edge.relation === "handled_by" ||
        edge.relation === "belongs_to"
      ) {
        inferredProjectKeys.add(edge.toEntity);
      }
    }
  }

  // Pull in 1-hop linked facts not yet scored strongly
  if (expandedEntityKeys.size > 0 || inferredProjectKeys.size > 0) {
    const existingIds = new Map(scored.map((h) => [h.fact.id, h]));
    const inferredProjLower = new Set(
      [...inferredProjectKeys].map((p) => p.toLowerCase()),
    );

    for (const fact of activeFacts) {
      const linkedByEntity = fact.entities.some((e) =>
        expandedEntityKeys.has(normalizeEntityKey(e)),
      );
      const linkedByProject = Boolean(
        fact.projectKey && inferredProjLower.has(fact.projectKey.toLowerCase()),
      );
      if (!linkedByEntity && !linkedByProject) continue;

      const existing = existingIds.get(fact.id);
      if (existing) {
        existing.score = Math.min(1, existing.score + 0.12);
        existing.viaGraphHop = true;
      } else {
        const recencyScore = computeRecencyScore(fact.updatedAt, nowMs);
        const hopScore = 0.22 + recencyScore * 0.08;
        const hopHit: MemorySearchHit = {
          fact,
          score: hopScore,
          bm25Score: 0,
          entityScore: linkedByEntity ? 0.5 : 0.35,
          recencyScore,
          activeContextScore: 0,
          viaGraphHop: true,
        };
        scored.push(hopHit);
        existingIds.set(fact.id, hopHit);
      }
    }
    scored.sort((a, b) => b.score - a.score);
  }

  // M22 (T-085): Guarantee active pinned facts at the front of recall results without blowing up `limit`
  // or polluting `strongHits` / `hasStrongDomainMatch` for unrelated queries.
  const pinnedActiveFacts = activeFacts
    .filter((f) => Boolean(f.pinned) && !f.archivedAt && !f.invalidatedAt)
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

  let topHits: MemorySearchHit[];
  if (pinnedActiveFacts.length > 0) {
    const scoredById = new Map(scored.map((h) => [h.fact.id, h]));
    const pinnedHits: MemorySearchHit[] = [];
    const pinnedIds = new Set<string>();
    for (const pf of pinnedActiveFacts) {
      if (pinnedHits.length >= limit) break;
      pinnedIds.add(pf.id);
      const existing = scoredById.get(pf.id);
      if (existing) {
        pinnedHits.push(existing);
      } else {
        const recencyScore = computeRecencyScore(pf.updatedAt, nowMs);
        pinnedHits.push({
          fact: pf,
          score: recencyScore * 0.1,
          bm25Score: 0,
          entityScore: 0,
          recencyScore,
          activeContextScore: 0,
          viaGraphHop: false,
        });
      }
    }
    const remainingSlots = Math.max(0, limit - pinnedHits.length);
    const nonPinnedHits = scored.filter((h) => !pinnedIds.has(h.fact.id)).slice(0, remainingSlots);
    topHits = [...pinnedHits, ...nonPinnedHits];
  } else {
    topHits = scored.slice(0, limit);
  }

  // T-049: Strict confidence threshold before inferring projectKeys or polluting matchedEntities.
  // Weak generic-word BM25 hits (e.g. "链接/方式/电脑") must NEVER produce inferredProjectKeys or matchedEntities.
  const strongHits = topHits.filter(
    (hit) =>
      hit.entityScore >= 0.65 ||
      hit.bm25Score >= 0.55 ||
      (hit.viaGraphHop && hit.score >= 0.45),
  );
  for (const hit of strongHits) {
    if (hit.fact.projectKey) {
      inferredProjectKeys.add(hit.fact.projectKey);
    }
  }

  const hasStrongDomainMatch =
    directQueryEntities.size > 0 ||
    directProjectKeys.size > 0 ||
    expandedEdges.length > 0 ||
    strongHits.length > 0;

  const matchedEntities = [
    ...new Set([
      ...directQueryEntityOriginals.values(),
      ...strongHits.flatMap((h) => h.fact.entities),
    ]),
  ].slice(0, 8);

  const elapsedMs = startNs
    ? Number(process.hrtime.bigint() - startNs) / 1e6
    : Date.now() - startMs;

  return {
    facts: topHits.map((h) => h.fact),
    hits: topHits,
    edges: expandedEdges.slice(0, 8),
    matchedEntities,
    inferredProjectKeys: [...inferredProjectKeys],
    hasStrongDomainMatch,
    switchedTopic,
    latencyMs: Number(elapsedMs.toFixed(3)),
  };
}

export function isActiveThreadContextFresh(
  ctx: ActiveThreadContext | undefined,
  nowMs = Date.now(),
  ttlMs = DEFAULT_ACTIVE_THREAD_TTL_MS,
): boolean {
  if (!ctx?.updatedAt) return false;
  const ts = Date.parse(ctx.updatedAt);
  if (!Number.isFinite(ts)) return false;
  return nowMs - ts >= 0 && nowMs - ts <= ttlMs;
}

/**
 * Compute next ActiveThreadContext with 30-minute TTL decay and immediate topic switching
 * when a new explicit entity/project appears (anti-stickiness).
 */
export function computeNextActiveThreadContext(
  prev: ActiveThreadContext | undefined,
  update: {
    userText: string;
    messageId?: string;
    entities?: readonly string[];
    projectKey?: string;
    topicSummary?: string;
    switchedTopic?: boolean;
  },
  nowMs = Date.now(),
  ttlMs = DEFAULT_ACTIVE_THREAD_TTL_MS,
): ActiveThreadContext {
  const nowIso = new Date(nowMs).toISOString();
  const cleanText = update.userText.trim();
  const freshPrev = isActiveThreadContextFresh(prev, nowMs, ttlMs) ? prev : undefined;

  const newEntities = (update.entities ?? [])
    .map(normalizeEntity)
    .filter((e) => e.length >= 2);
  const newEntityKeys = new Set(newEntities.map((e) => e.toLowerCase()));
  const prevEntities = freshPrev?.activeEntities ?? [];
  const prevEntityKeys = new Set(prevEntities.map((e) => e.toLowerCase()));

  const cleanProjectKey = sanitizeProjectKey(update.projectKey);
  const prevProjectKey = sanitizeProjectKey(freshPrev?.activeProjectKey);
  const hasRef = hasEllipsisOrReferenceSignal(cleanText);

  const explicitNewProject =
    Boolean(cleanProjectKey) &&
    Boolean(prevProjectKey) &&
    cleanProjectKey!.toLowerCase() !== prevProjectKey!.toLowerCase();

  const hasOverlapWithPrev =
    newEntities.length > 0 &&
    prevEntities.length > 0 &&
    [...newEntityKeys].some((k) => prevEntityKeys.has(k));

  const matchesPrevProject =
    Boolean(cleanProjectKey) &&
    Boolean(prevProjectKey) &&
    cleanProjectKey!.toLowerCase() === prevProjectKey!.toLowerCase();

  const nonOverlappingNewEntities =
    newEntities.length > 0 &&
    prevEntities.length > 0 &&
    !hasOverlapWithPrev &&
    !hasRef;

  // T-044: An independent new message with no coreference/ellipsis signal and no overlap
  // with the previous topic must reset instead of extending the old activeProjectKey TTL.
  const isUnrelatedNewMessage =
    !hasRef && !hasOverlapWithPrev && !matchesPrevProject && (newEntities.length === 0 || nonOverlappingNewEntities);

  const shouldReset =
    Boolean(update.switchedTopic) ||
    explicitNewProject ||
    nonOverlappingNewEntities ||
    isUnrelatedNewMessage;

  const mergedEntities: string[] = [];
  const seen = new Set<string>();
  const sourceList = shouldReset ? newEntities : [...newEntities, ...prevEntities];
  for (const e of sourceList) {
    const key = e.toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    mergedEntities.push(e);
    if (mergedEntities.length >= MAX_ACTIVE_ENTITIES) break;
  }

  const activeProjectKey = shouldReset
    ? cleanProjectKey
    : cleanProjectKey ?? prevProjectKey;

  const topicSummary =
    (update.topicSummary ?? "").trim() ||
    (shouldReset || !freshPrev?.topicSummary
      ? cleanText.slice(0, 80)
      : freshPrev.topicSummary);

  return {
    topicSummary,
    activeEntities: mergedEntities,
    ...(activeProjectKey ? { activeProjectKey } : {}),
    lastUserIntent: cleanText.slice(0, 160),
    ...(update.messageId ? { lastMessageId: update.messageId } : {}),
    updatedAt: nowIso,
  };
}

/**
 * Structured ellipsis/coreference resolution & contextual intent rewriting.
 * Replaces naive raw-history string concatenation with entity + 1-hop graph + TTL context resolution.
 */
export function rewriteContextualIntent(
  graph: Pick<MemoryGraphFile, "facts" | "edges" | "activeContext">,
  input: ContextualIntentRewriteInput,
): ContextualIntentRewriteResult {
  const cleanText = (input.text ?? "").trim();
  const nowMs = input.nowMs ?? Date.now();
  const hasRef = hasEllipsisOrReferenceSignal(cleanText) || Boolean(input.replyToText?.trim());

  const knownProjectKeys = [
    ...(input.knownProjectKeys ?? []),
    ...(input.knownWorkspaces ?? []).map((w) => w.label),
  ];

  const searchQuery = input.replyToText?.trim()
    ? `${cleanText} ${input.replyToText.trim().slice(0, 160)}`
    : cleanText;

  const searchRes = searchMemoryGraph(graph, searchQuery, {
    limit: input.limit ?? DEFAULT_TOP_K_FACTS,
    nowMs,
    knownProjectKeys,
  });

  const recentWindowMs = input.recentTurnWindowMs ?? DEFAULT_RECENT_DIALOGUE_WINDOW_MS;
  const recentReplyText = (input.recentAssistantReply?.text ?? "").trim();
  const recentReplyTs = input.recentAssistantReply?.createdAt
    ? Date.parse(input.recentAssistantReply.createdAt)
    : Number.NaN;
  const isRecentReplyFresh =
    Boolean(recentReplyText) &&
    Number.isFinite(recentReplyTs) &&
    nowMs - recentReplyTs >= 0 &&
    nowMs - recentReplyTs <= recentWindowMs;

  // T-049: If the assistant just replied within <=5 minutes on a different live topic
  // and the user's new message does not explicitly name a strong domain project,
  // prioritize the immediate live dialogue over stale activeContext (prevent hijacking).
  const activeMatchesRecentReply = Boolean(
    graph.activeContext &&
      recentReplyText &&
      ((graph.activeContext.activeProjectKey &&
        recentReplyText.toLowerCase().includes(graph.activeContext.activeProjectKey.toLowerCase())) ||
        graph.activeContext.activeEntities.some(
          (e) => e.length >= 2 && recentReplyText.toLowerCase().includes(e.toLowerCase()),
        )),
  );
  const prioritizedRecentDialogue = Boolean(
    isRecentReplyFresh &&
      !searchRes.hasStrongDomainMatch &&
      !input.replyToText?.trim() &&
      !activeMatchesRecentReply,
  );

  const freshActive =
    !searchRes.switchedTopic &&
    !prioritizedRecentDialogue &&
    isActiveThreadContextFresh(graph.activeContext, nowMs)
      ? graph.activeContext
      : undefined;

  // T-044 / T-049: Only inherit ActiveThreadContext when the user message has an explicit
  // ellipsis/coreference signal or quotes/replies to a prior message.
  const usedActiveContext = Boolean(freshActive && hasRef);

  const resolvedEntities = [
    ...new Set([
      ...searchRes.matchedEntities,
      ...(usedActiveContext ? freshActive?.activeEntities ?? [] : []),
    ]),
  ].slice(0, MAX_ACTIVE_ENTITIES);

  const resolvedProjectKey = sanitizeProjectKey(
    searchRes.inferredProjectKeys[0] ??
      (usedActiveContext ? freshActive?.activeProjectKey : undefined),
  );

  // T-049: Strictly forbid appending system annotation suffixes when hasRef === false.
  let rewrittenIntent = cleanText;
  if (cleanText && hasRef) {
    const missingEntities = resolvedEntities.filter(
      (e) => !cleanText.toLowerCase().includes(e.toLowerCase()),
    );
    const contextParts: string[] = [];
    if (missingEntities.length > 0) {
      contextParts.push(`关联对象：${missingEntities.slice(0, 3).join("、")}`);
    }
    if (
      resolvedProjectKey &&
      !cleanText.toLowerCase().includes(resolvedProjectKey.toLowerCase())
    ) {
      contextParts.push(`所属项目：${resolvedProjectKey}`);
    }
    if (input.replyToText?.trim()) {
      contextParts.push(`引用内容：${input.replyToText.trim().slice(0, 80)}`);
    } else if (usedActiveContext && freshActive?.topicSummary) {
      contextParts.push(`当前话题：${freshActive.topicSummary.slice(0, 60)}`);
    }

    if (contextParts.length > 0) {
      rewrittenIntent = `${cleanText}（${contextParts.join("；")}）`;
    }
  }

  return {
    originalText: cleanText,
    rewrittenIntent,
    hasEllipsisOrReference: hasRef,
    usedActiveContext,
    prioritizedRecentDialogue,
    hasStrongDomainMatch: searchRes.hasStrongDomainMatch,
    switchedTopic: searchRes.switchedTopic,
    resolvedEntities,
    ...(resolvedProjectKey ? { resolvedProjectKey } : {}),
    recalledFacts: searchRes.facts,
    recalledEdges: searchRes.edges,
    latencyMs: searchRes.latencyMs,
  };
}

/**
 * Format recalled Top-5 atomic facts, 1-hop entity-project edges, and contextual rewrite
 * into a compact prompt block for L1 / L2 / L3.
 */
export function formatMemoryContextForPrompt(
  rewrite: ContextualIntentRewriteResult,
  activeContext?: ActiveThreadContext,
): string {
  const sections: string[] = [];

  if (rewrite.recalledFacts.length > 0) {
    const lines = rewrite.recalledFacts.map((f) => {
      const meta: string[] = [f.category];
      if (f.projectKey) meta.push(`project:${f.projectKey}`);
      return `- (${meta.join(", ")}) ${f.fact}`;
    });
    sections.push(`[Relevant Memory Facts (Top-${rewrite.recalledFacts.length})]\n${lines.join("\n")}`);
  }

  if (rewrite.recalledEdges.length > 0) {
    const edgeLines = rewrite.recalledEdges.slice(0, 6).map(
      (e) =>
        `- ${e.fromEntity} --[${e.relation}]--> ${e.toEntity}${e.projectKey ? ` (project: ${e.projectKey})` : ""}`,
    );
    sections.push(`[Entity-Project Graph (1-hop)]\n${edgeLines.join("\n")}`);
  }

  if (rewrite.usedActiveContext && activeContext && !rewrite.switchedTopic) {
    const activeLine = [
      activeContext.topicSummary ? `topic="${activeContext.topicSummary}"` : "",
      activeContext.activeEntities.length > 0
        ? `entities=[${activeContext.activeEntities.join(", ")}]`
        : "",
      activeContext.activeProjectKey ? `project="${activeContext.activeProjectKey}"` : "",
    ]
      .filter(Boolean)
      .join(" | ");
    if (activeLine) {
      sections.push(`[Active Thread Context]\n${activeLine}`);
    }
  }

  if (rewrite.rewrittenIntent && rewrite.rewrittenIntent !== rewrite.originalText) {
    sections.push(`[Resolved Contextual Intent]\n${rewrite.rewrittenIntent}`);
  }

  return sections.join("\n\n");
}

function parseEdgeInputs(rawEdges: unknown): MemoryReconcileEdgeInput[] {
  if (!Array.isArray(rawEdges)) return [];
  const edges: MemoryReconcileEdgeInput[] = [];
  for (const rawEdge of rawEdges) {
    if (!rawEdge || typeof rawEdge !== "object") continue;
    const eRec = rawEdge as Record<string, unknown>;
    const fromEntity = normalizeEntity(String(eRec.fromEntity ?? ""));
    const relation = String(eRec.relation ?? "").trim();
    const toEntity = normalizeEntity(String(eRec.toEntity ?? ""));
    if (fromEntity && relation && toEntity) {
      const cleanPk =
        typeof eRec.projectKey === "string" ? sanitizeProjectKey(eRec.projectKey) : undefined;
      edges.push({
        fromEntity,
        relation: relation.slice(0, 32),
        toEntity,
        ...(cleanPk ? { projectKey: cleanPk } : {}),
      });
    }
  }
  return edges;
}

/**
 * Parse L1 memory extraction JSON response defensively (supports raw JSON or fenced JSON,
 * and accepts both top-level `parsed.edges` from prompts/memory-extractor.md and per-op `edges`).
 */
export function parseMemoryExtractionResponse(rawOutput: string): MemoryReconcileOperation[] {
  const raw = (rawOutput ?? "").trim();
  if (!raw) return [];

  const candidates: string[] = [];
  const fenceMatches = raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi);
  for (const m of fenceMatches) {
    if (m[1]?.trim()) candidates.push(m[1].trim());
  }
  candidates.push(raw);

  // Also try extracting the outermost JSON object or array
  const firstObj = raw.indexOf("{");
  const lastObj = raw.lastIndexOf("}");
  if (firstObj !== -1 && lastObj > firstObj) {
    candidates.push(raw.slice(firstObj, lastObj + 1));
  }
  const firstArr = raw.indexOf("[");
  const lastArr = raw.lastIndexOf("]");
  if (firstArr !== -1 && lastArr > firstArr) {
    candidates.push(raw.slice(firstArr, lastArr + 1));
  }

  let parsed: unknown = null;
  for (const candidate of candidates) {
    try {
      parsed = JSON.parse(candidate);
      break;
    } catch {
      // Try next candidate
    }
  }
  if (!parsed) return [];

  const topLevelEdges: MemoryReconcileEdgeInput[] =
    !Array.isArray(parsed) && typeof parsed === "object"
      ? parseEdgeInputs((parsed as { edges?: unknown }).edges)
      : [];

  const rawOps: unknown[] = Array.isArray(parsed)
    ? parsed
    : Array.isArray((parsed as { operations?: unknown[] }).operations)
      ? (parsed as { operations: unknown[] }).operations
      : Array.isArray((parsed as { facts?: unknown[] }).facts)
        ? (parsed as { facts: unknown[] }).facts
        : [];

  const ops: MemoryReconcileOperation[] = [];
  for (const item of rawOps) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const rawOp = String(rec.op ?? rec.action ?? "NOOP").trim().toUpperCase();
    if (
      rawOp !== "ADD" &&
      rawOp !== "UPDATE" &&
      rawOp !== "INVALIDATE" &&
      rawOp !== "NOOP"
    ) {
      continue;
    }

    const catParsed = MemoryFactCategorySchema.safeParse(rec.category);
    const entities = Array.isArray(rec.entities)
      ? rec.entities
          .map((e) => normalizeEntity(String(e ?? "")))
          .filter((e) => e.length >= 2)
      : undefined;

    const edges = parseEdgeInputs(rec.edges);

    const confidence =
      typeof rec.confidence === "number" && Number.isFinite(rec.confidence)
        ? Math.max(0, Math.min(1, rec.confidence))
        : undefined;

    const cleanOpPk =
      typeof rec.projectKey === "string" ? sanitizeProjectKey(rec.projectKey) : undefined;
    ops.push({
      op: rawOp,
      ...(typeof rec.fact === "string" && rec.fact.trim()
        ? { fact: rec.fact.trim().slice(0, MAX_FACT_LENGTH) }
        : {}),
      ...(catParsed.success ? { category: catParsed.data } : {}),
      ...(entities && entities.length > 0 ? { entities } : {}),
      ...(cleanOpPk ? { projectKey: cleanOpPk } : {}),
      ...(confidence !== undefined ? { confidence } : {}),
      ...(typeof rec.targetFactId === "string" && rec.targetFactId.trim()
        ? { targetFactId: rec.targetFactId.trim() }
        : {}),
      ...(edges.length > 0 ? { edges } : {}),
    });
  }

  // Merge top-level `parsed.edges` into the first non-NOOP operation (discarding edges on pure NOOP)
  if (topLevelEdges.length > 0) {
    const firstActiveOp = ops.find((o) => o.op !== "NOOP");
    if (firstActiveOp) {
      firstActiveOp.edges = [...(firstActiveOp.edges ?? []), ...topLevelEdges];
    }
  }

  return ops;
}

function upsertEdgesIntoGraph(
  graph: MemoryGraphFile,
  newEdges: readonly MemoryReconcileEdgeInput[] | undefined,
  nowIso: string,
): number {
  if (!newEdges || newEdges.length === 0) return 0;
  let count = 0;
  for (const edge of newEdges) {
    const fromKey = normalizeEntityKey(edge.fromEntity);
    const relKey = edge.relation.trim().toLowerCase();
    const toKey = normalizeEntityKey(edge.toEntity);
    if (!fromKey || !relKey || !toKey) continue;

    const existing = graph.edges.find(
      (e) =>
        normalizeEntityKey(e.fromEntity) === fromKey &&
        e.relation.trim().toLowerCase() === relKey &&
        normalizeEntityKey(e.toEntity) === toKey,
    );
    if (existing) {
      existing.updatedAt = nowIso;
      if (edge.projectKey) existing.projectKey = edge.projectKey;
    } else {
      graph.edges.push({
        id: createShortId("edge"),
        fromEntity: normalizeEntity(edge.fromEntity),
        relation: edge.relation.trim().slice(0, 32),
        toEntity: normalizeEntity(edge.toEntity),
        ...(edge.projectKey ? { projectKey: edge.projectKey } : {}),
        updatedAt: nowIso,
      });
    }
    count += 1;
  }
  return count;
}

/**
 * Apply Mem0-style ADD / UPDATE / INVALIDATE / NOOP reconciliation operations
 * to a MemoryGraphFile in place.
 */
export function applyMemoryReconciliationInPlace(
  graph: MemoryGraphFile,
  operations: readonly MemoryReconcileOperation[],
  opts?: { sourceMessageId?: string; nowIso?: string },
): MemoryReconcileSummary {
  const nowIso = opts?.nowIso ?? new Date().toISOString();
  const summary: MemoryReconcileSummary = {
    added: 0,
    updated: 0,
    invalidated: 0,
    noop: 0,
    edgesUpserted: 0,
  };

  for (const op of operations) {
    if (op.op === "NOOP") {
      summary.noop += 1;
      continue;
    }

    if (op.op === "ADD") {
      const cleanFact = (op.fact ?? "").trim().slice(0, MAX_FACT_LENGTH);
      if (!cleanFact) {
        summary.noop += 1;
        continue;
      }
      const norm = cleanFact.toLowerCase();
      const duplicate = graph.facts.find(
        (f) => !f.invalidatedAt && !f.archivedAt && f.fact.trim().toLowerCase() === norm,
      );
      if (duplicate) {
        duplicate.updatedAt = nowIso;
        if (op.entities?.length) {
          duplicate.entities = [...new Set([...duplicate.entities, ...op.entities])];
        }
        if (op.projectKey) duplicate.projectKey = op.projectKey;
        summary.updated += 1;
      } else {
        graph.facts.push({
          id: createShortId("fact"),
          fact: cleanFact,
          category: op.category ?? inferCategoryFromText(cleanFact),
          entities: op.entities ?? extractInlineEntitiesFromLine(cleanFact),
          ...(op.projectKey ? { projectKey: op.projectKey } : {}),
          confidence: op.confidence ?? 0.85,
          pinned: false,
          ...(opts?.sourceMessageId ? { sourceMessageId: opts.sourceMessageId } : {}),
          createdAt: nowIso,
          updatedAt: nowIso,
        });
        summary.added += 1;
      }
      summary.edgesUpserted += upsertEdgesIntoGraph(graph, op.edges, nowIso);
      continue;
    }

    if (op.op === "UPDATE") {
      const target = op.targetFactId
        ? graph.facts.find((f) => f.id === op.targetFactId && !f.invalidatedAt)
        : undefined;
      const cleanFact = (op.fact ?? "").trim().slice(0, MAX_FACT_LENGTH);
      if (target && cleanFact) {
        target.fact = cleanFact;
        if (op.category) target.category = op.category;
        if (op.entities?.length) target.entities = op.entities;
        if (op.projectKey) target.projectKey = op.projectKey;
        if (op.confidence !== undefined) target.confidence = op.confidence;
        target.updatedAt = nowIso;
        summary.updated += 1;
        summary.edgesUpserted += upsertEdgesIntoGraph(graph, op.edges, nowIso);
      } else if (cleanFact) {
        graph.facts.push({
          id: createShortId("fact"),
          fact: cleanFact,
          category: op.category ?? inferCategoryFromText(cleanFact),
          entities: op.entities ?? extractInlineEntitiesFromLine(cleanFact),
          ...(op.projectKey ? { projectKey: op.projectKey } : {}),
          confidence: op.confidence ?? 0.85,
          pinned: false,
          ...(opts?.sourceMessageId ? { sourceMessageId: opts.sourceMessageId } : {}),
          createdAt: nowIso,
          updatedAt: nowIso,
        });
        summary.added += 1;
        summary.edgesUpserted += upsertEdgesIntoGraph(graph, op.edges, nowIso);
      } else {
        summary.noop += 1;
      }
      continue;
    }

    if (op.op === "INVALIDATE") {
      const target = op.targetFactId
        ? graph.facts.find((f) => f.id === op.targetFactId && !f.invalidatedAt)
        : undefined;
      let replacementId: string | undefined;
      const cleanReplacement = (op.fact ?? "").trim().slice(0, MAX_FACT_LENGTH);
      if (cleanReplacement) {
        const newFact: MemoryFact = {
          id: createShortId("fact"),
          fact: cleanReplacement,
          category: op.category ?? target?.category ?? inferCategoryFromText(cleanReplacement),
          entities: op.entities ?? extractInlineEntitiesFromLine(cleanReplacement),
          ...(op.projectKey ?? target?.projectKey
            ? { projectKey: op.projectKey ?? target?.projectKey }
            : {}),
          confidence: op.confidence ?? 0.9,
          pinned: Boolean(target?.pinned),
          ...(opts?.sourceMessageId ? { sourceMessageId: opts.sourceMessageId } : {}),
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        graph.facts.push(newFact);
        replacementId = newFact.id;
        summary.added += 1;
      }
      if (target) {
        target.invalidatedAt = nowIso;
        target.updatedAt = nowIso;
        if (replacementId) {
          target.supersededBy = replacementId;
        }
        summary.invalidated += 1;
      }
      summary.edgesUpserted += upsertEdgesIntoGraph(graph, op.edges, nowIso);
    }
  }

  return summary;
}

/**
 * Pure TypeScript atomic JSON store for Local Hierarchical Memory Graph (`memory-graph.json`).
 * Zero native C++ addons or external database dependencies.
 */
export class MemoryGraphStore {
  readonly filePath: string;
  private loaded = false;
  private graph: MemoryGraphFile = {
    version: MEMORY_GRAPH_VERSION,
    facts: [],
    edges: [],
  };
  private writeChain: Promise<void> = Promise.resolve();

  constructor(filePath?: string) {
    this.filePath = filePath ?? path.join(getPluginDataDir(), "memory-graph.json");
  }

  get(): MemoryGraphFile {
    return this.graph;
  }

  async load(): Promise<MemoryGraphFile> {
    if (this.loaded) return this.graph;
    try {
      const raw = await fs.readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<MemoryGraphFile>;
      const validFacts: MemoryFact[] = [];
      for (const item of Array.isArray(parsed.facts) ? parsed.facts : []) {
        const res = MemoryFactSchema.safeParse(item);
        if (res.success) {
          const cleanPk = sanitizeProjectKey(res.data.projectKey);
          const { projectKey: _oldPk, ...rest } = res.data;
          const normalized = { ...rest, pinned: Boolean(rest.pinned) };
          validFacts.push(cleanPk ? { ...normalized, projectKey: cleanPk } : normalized);
        }
      }
      const validEdges: MemoryEdge[] = [];
      for (const item of Array.isArray(parsed.edges) ? parsed.edges : []) {
        const res = MemoryEdgeSchema.safeParse(item);
        if (res.success) {
          const cleanPk = sanitizeProjectKey(res.data.projectKey);
          const cleanTo =
            res.data.relation === "handled_by" && /[`（(]/.test(res.data.toEntity)
              ? (sanitizeProjectKey(res.data.toEntity) ?? res.data.toEntity)
              : res.data.toEntity;
          const { projectKey: _oldPk, ...rest } = res.data;
          validEdges.push(
            cleanPk ? { ...rest, toEntity: cleanTo, projectKey: cleanPk } : { ...rest, toEntity: cleanTo },
          );
        }
      }
      const activeParsed = parsed.activeContext
        ? ActiveThreadContextSchema.safeParse(parsed.activeContext)
        : null;
      let cleanActive: ActiveThreadContext | undefined;
      if (activeParsed?.success) {
        const cleanPk = sanitizeProjectKey(activeParsed.data.activeProjectKey);
        const { activeProjectKey: _oldPk, ...rest } = activeParsed.data;
        cleanActive = cleanPk ? { ...rest, activeProjectKey: cleanPk } : rest;
      }

      this.graph = {
        version: MEMORY_GRAPH_VERSION,
        ...(typeof parsed.bootstrappedFromMemoryHash === "string"
          ? { bootstrappedFromMemoryHash: parsed.bootstrappedFromMemoryHash }
          : {}),
        facts: validFacts,
        edges: validEdges,
        ...(cleanActive ? { activeContext: cleanActive } : {}),
      };
    } catch {
      this.graph = {
        version: MEMORY_GRAPH_VERSION,
        facts: [],
        edges: [],
      };
    }
    this.loaded = true;
    return this.graph;
  }

  private async persistLocked(): Promise<void> {
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    const serialized = JSON.stringify(this.graph, null, 2);
    await fs.writeFile(tmpPath, serialized, "utf8");
    await fs.rename(tmpPath, this.filePath);
  }

  async mutate<T>(fn: (draft: MemoryGraphFile) => T | Promise<T>): Promise<T> {
    await this.load();
    let result!: T;
    const task = this.writeChain.then(async () => {
      result = await fn(this.graph);
      await this.persistLocked();
    });
    this.writeChain = task.catch(() => undefined);
    await task;
    return result;
  }

  async bootstrapFromMemoryMarkdown(memoryContent: string): Promise<number> {
    await this.load();
    const clean = (memoryContent ?? "").trim();
    if (!clean) return 0;
    const hash = computeNormalizedHash(clean);
    if (this.graph.facts.length > 0 || this.graph.bootstrappedFromMemoryHash === hash) {
      return 0;
    }

    const { facts, edges } = parseMemoryMarkdownToBootstrapItems(clean);
    if (facts.length === 0 && edges.length === 0) return 0;

    return this.mutate((draft) => {
      if (draft.facts.length > 0) return 0;
      draft.facts.push(...facts);
      draft.edges.push(...edges);
      draft.bootstrappedFromMemoryHash = hash;
      return facts.length;
    });
  }

  search(query: string, opts?: MemorySearchOptions): MemorySearchResult {
    return searchMemoryGraph(this.graph, query, opts);
  }

  rewriteIntent(input: ContextualIntentRewriteInput): ContextualIntentRewriteResult {
    return rewriteContextualIntent(this.graph, input);
  }

  async updateActiveContext(
    update: {
      userText: string;
      messageId?: string;
      entities?: readonly string[];
      projectKey?: string;
      topicSummary?: string;
      switchedTopic?: boolean;
    },
    nowMs = Date.now(),
  ): Promise<ActiveThreadContext> {
    return this.mutate((draft) => {
      const next = computeNextActiveThreadContext(draft.activeContext, update, nowMs);
      draft.activeContext = next;
      return next;
    });
  }

  async applyReconciliation(
    operations: readonly MemoryReconcileOperation[],
    opts?: { sourceMessageId?: string; nowIso?: string },
  ): Promise<MemoryReconcileSummary> {
    return this.mutate((draft) => applyMemoryReconciliationInPlace(draft, operations, opts));
  }

  async listFacts(opts?: {
    query?: string;
    limit?: number;
    includeArchived?: boolean;
    nowMs?: number;
  }): Promise<{
    facts: MemoryFact[];
    edges: MemoryEdge[];
    activeContext?: ActiveThreadContext;
    archivedCount: number;
  }> {
    await this.load();
    const nowMs = opts?.nowMs ?? Date.now();
    const limit = Math.max(1, Math.min(200, opts?.limit ?? 50));
    const includeArchived = Boolean(opts?.includeArchived);
    const archivedCount = this.graph.facts.filter(
      (f) => !f.invalidatedAt && Boolean(f.archivedAt),
    ).length;
    const freshActive = isActiveThreadContextFresh(this.graph.activeContext, nowMs)
      ? this.graph.activeContext
      : undefined;

    if (opts?.query?.trim()) {
      const res = searchMemoryGraph(this.graph, opts.query, {
        limit,
        nowMs,
        activeContext: freshActive,
        includeArchived,
      });
      return {
        facts: res.facts,
        edges: res.edges,
        archivedCount,
        ...(freshActive ? { activeContext: freshActive } : {}),
      };
    }

    const facts = this.graph.facts
      .filter((f) => !f.invalidatedAt && (includeArchived || !f.archivedAt))
      .sort((a, b) => {
        const aArch = a.archivedAt ? 1 : 0;
        const bArch = b.archivedAt ? 1 : 0;
        if (aArch !== bArch) return aArch - bArch;
        const pinDiff = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
        if (pinDiff !== 0) return pinDiff;
        return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
      })
      .slice(0, limit);

    return {
      facts,
      edges: this.graph.edges.slice(0, 100),
      archivedCount,
      ...(freshActive ? { activeContext: freshActive } : {}),
    };
  }

  async updateFact(input: {
    id: string;
    content?: string;
    category?: MemoryFactCategory;
    pinned?: boolean;
    archived?: boolean;
    nowIso?: string;
  }): Promise<{
    ok: boolean;
    fact?: MemoryFact;
    total: number;
    archivedCount: number;
  }> {
    const cleanId = (input.id ?? "").trim();
    const nowIso = input.nowIso ?? new Date().toISOString();
    return this.mutate((draft) => {
      const countStats = () => {
        let total = 0;
        let archivedCount = 0;
        for (const f of draft.facts) {
          if (f.invalidatedAt) continue;
          if (f.archivedAt) archivedCount += 1;
          else total += 1;
        }
        return { total, archivedCount };
      };

      if (!cleanId) {
        return { ok: false, ...countStats() };
      }

      const target = draft.facts.find((f) => f.id === cleanId && !f.invalidatedAt);
      if (!target) {
        return { ok: false, ...countStats() };
      }

      if (input.content !== undefined) {
        const cleanContent = input.content.trim().slice(0, 500);
        if (!cleanContent) {
          return { ok: false, ...countStats() };
        }
        target.fact = cleanContent;
        target.entities = extractInlineEntitiesFromLine(cleanContent);
        const pathMatch = FILESYSTEM_PROJECT_PATH_RE.exec(cleanContent);
        if (pathMatch) {
          const cleanBase = sanitizeProjectKey(path.basename(pathMatch[1].replace(/\/+$/, "")));
          if (cleanBase) target.projectKey = cleanBase;
        }
      }

      if (input.category !== undefined) {
        target.category = input.category;
      }

      if (input.pinned !== undefined) {
        target.pinned = Boolean(input.pinned);
      }

      if (input.archived !== undefined) {
        if (input.archived) {
          target.archivedAt = nowIso;
        } else {
          delete target.archivedAt;
        }
      }

      target.updatedAt = nowIso;
      return {
        ok: true,
        fact: { ...target },
        ...countStats(),
      };
    });
  }

  async deleteFact(id: string): Promise<boolean> {
    const cleanId = id.trim();
    if (!cleanId) return false;
    return this.mutate((draft) => {
      const before = draft.facts.length;
      draft.facts = draft.facts.filter((f) => f.id !== cleanId);
      return draft.facts.length < before;
    });
  }
}
