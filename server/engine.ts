import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { PaseoAgentProvider, PaseoApi } from "@getpaseo/client";
import {
  execCommand,
  type PluginServerContext,
  type PluginSettings,
} from "@getpaseo/plugin/server";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import {
  BOT_ALERT_TIMELINE_KIND,
  type ApprovalItem,
  type ApprovalRisk,
  type BeaconState,
  type BotSummary,
  type CatalogModel,
  type CatalogProvider,
  type ChatMessage,
  type DelegatedWorker,
  type EventSensorKind,
  type EventSensorState,
  type FeedAction,
  type FeedActionKind,
  type FeedFeedback,
  type FeedItem,
  type FeedLevel,
  type InboundChannelMessageInput,
  type InboundChannelMessageOutput,
  type KnownWorkspace,
  type ListChatMessagesInput,
  type ListChatMessagesOutput,
  type ListMemoryFactsInput,
  type ListMemoryFactsOutput,
  type MissionDraft,
  type NativeScheduleItem,
  type NativeScheduleUpsertInput,
  type PresetId,
  type PresetInstallResult,
  type ResolvedBotSnapshot,
  type RoutineSuggestion,
  type RoutingTier,
  type SendChatMessageInput,
  type SendChatMessageOutput,
  type TriggerSpec,
  type TriggerUpsertInput,
  type UpdateEventSensorInput,
  type WishImageAttachment,
} from "../shared/contracts.ts";
import {
  DEFAULT_BOT_SETTINGS,
  type BotSettings,
  type BotSettingsSchema,
} from "../shared/settings.ts";
import {
  applyApprovalResolutionMutation,
  applyFeedCurationMutation,
  cleanTaskTitle,
  computeRoutineSuggestions,
  draftMissionFromIntent,
  extractMemoryWorkspaceHints,
  extractSuggestedActionsFromMarkdown,
  formatImageSummaryTag,
  hasDirectSessionReferenceHint,
  inferWorkspaceAndWatchPath,
  normalizeAgentImages,
  parseCompanyCoordinatorFromRoster,
  pickBestCompanyCoordinatorCandidate,
  resolveWishSubmissionContent,
  routeDirectWishToSession,
  routeFollowUpCandidate,
  splitReplyIntoPreviewAndDetails,
  type RoutableAgentCandidate,
} from "./intent.ts";
import {
  parseInvalidModeError,
  pickCompatibleModeId,
} from "./launch-mode.ts";
import {
  appendChiefAlertCard,
  sendDesktopNotification,
  upsertChiefApprovalCard,
} from "./notify.ts";
import {
  buildButlerExecSystemPrompt,
  buildButlerL1SystemPrompt,
  buildEmailSensorTriagePrompt,
  buildMemoryExtractionPrompt,
  buildProactiveScoutPromptGuidance,
} from "./prompts.ts";
import {
  AgentCardRegistry,
  resolveAgentCardRouting,
  shouldAcceptL1SuggestedCwd,
  type AgentCardRoutingResult,
} from "./agent-cards.ts";
import {
  MemoryGraphStore,
  buildRecentConversationContext,
  formatMemoryContextForPrompt,
  parseMemoryExtractionResponse,
  shouldSkipMemoryExtraction,
  type ContextualIntentRewriteResult,
} from "./memory-graph.ts";
import {
  BeaconBroadcastDebouncer,
  resolveBeaconState,
} from "./beacon.ts";
import {
  AgentRequestCorrelationQueue,
  ChannelBridgeController,
  DECISION_CALLBACK_CONTRACT,
  DEFAULT_BRIDGE_HEARTBEAT_MS,
  DEFAULT_IMAGE_ONLY_PROMPT,
  MAX_AUTO_REROUTES,
  buildMagicLinkApprovalPushText,
  buildPendingDecisionSummary,
  detectMisroutedRejection,
  detectPendingDecisionFromReply,
  extractBridgeSettingsSlice,
  extractDecisionOptions,
  extractRerouteTargetHints,
  formatBotRequestDirective,
  humanizeTaskTitle,
  humanizeWorkerStatus,
  isProgressQueryCommand,
  parseExternalDecisionReply,
  sanitizeProgressSnippet,
  stripBotRequestTags,
  summarizeTaskProgressSteps,
  validateInboundImages,
  verifyBearerToken,
  type PendingAgentRequest,
} from "./bridge.ts";
import {
  ApprovalLinkStore,
  SlidingWindowRateLimiter,
  buildApprovalMagicLinkUrl,
  extractApprovalTokenFromText,
  isApprovalLinkRenewRequest,
  normalizeApprovalPublicBaseUrl,
  parseStructuredDecisionOptions,
  renderApprovalAlreadyDecidedHtml,
  renderApprovalExpiredHtml,
  renderApprovalNotFoundHtml,
  renderApprovalPendingHtml,
} from "./approval-links.ts";
import {
  BUILTIN_SENSOR_ADAPTERS,
  applySensorWatermarkAndL0Filter,
  buildSensorProactiveBubbles,
  normalizeMuteRules,
  parseEmailTriageResponse,
  sanitizeSensorDiagnostic,
  type EventSensorAdapter,
  type SensorMailEvent,
} from "./sensors.ts";
import {
  buildConclusionSummary,
  buildImmediateAckText,
  buildOnboardingMessages,
  classifyMessageTier,
  doesAgentMatchExpectedConfig,
  ensureAgentJumpLink,
  evaluateWorkerTurnForStream,
  extractAgentModelPair,
  extractInlineLinksFromMarkdown,
  parseProfilePreferenceFromMemoryNote,
  resolveTierProviderChain,
  shouldPreferDirectCoordinatorHandoff,
} from "./router.ts";
import {
  BotStateStore,
  computeNormalizedHash,
  createControlledImageThumbnail,
  createShortId,
  expandHomePath,
  shouldIgnoreWatchPath,
} from "./storage.ts";
import {
  buildNativeSchedulePromptWithGovernance,
  getPaseoSchedulesDir,
  isCrossWorkspaceSchedule,
  parseNativeScheduleRecord,
  readNativeSchedulesFromDisk,
  resolveScheduleCadenceArgs,
  sanitizeCrossWorkspaceScheduleFile,
} from "./schedules.ts";
import {
  analyzeSessionsForTidy,
  countTidyPlanActions,
  executeTidyPlan,
  extractTidyPlanIdFromPrompt,
  isInternalBotTitle,
  isProtectedCompanyAgent,
  loadTidyPlan,
  needsSessionAutoRename,
  normalizeSessionTitleFast,
  parseApprovedItemKeysFromMarkdown,
  provisionalPromptTitle,
  renamePaseoAgentViaCli,
  renderTidyPlanMarkdown,
  saveTidyPlan,
  scoreSessionTopicSimilarity,
} from "./tidy.ts";

export interface RecordedL1Escalation {
  targetTier: "L2" | "L3";
  ackBubble: string;
  handoffBrief: string;
  cwd?: string;
}

export const GENERAL_CONCIERGE_ROTATE_TOKEN_THRESHOLD = 180_000;

export function extractAgentContextTokens(agent: unknown): number {
  if (!agent || typeof agent !== "object") return 0;
  const rec = agent as Record<string, unknown>;
  const candidates: unknown[] = [
    rec.contextTokens,
    rec.contextWindowUsed,
    (rec.contextUsage as Record<string, unknown> | undefined)?.usedTokens,
    (rec.contextUsage as Record<string, unknown> | undefined)?.totalTokens,
    (rec.usage as Record<string, unknown> | undefined)?.contextTokens,
    (rec.usage as Record<string, unknown> | undefined)?.inputTokens,
    (rec.stats as Record<string, unknown> | undefined)?.contextTokens,
    (rec.tokens as Record<string, unknown> | undefined)?.context,
  ];
  for (const cand of candidates) {
    if (typeof cand === "number" && Number.isFinite(cand) && cand > 0) {
      return cand;
    }
  }
  return 0;
}

export interface DiscoverableProjectSummary {
  projectName: string;
  cwd: string;
  summary: string;
  tags: string[];
  negativeTags: string[];
  hasCoordinator: boolean;
}

export interface ProactiveEngineOptions {
  store?: BotStateStore;
  memoryGraphStore?: MemoryGraphStore;
  l1TimeoutMs?: number;
  promptsDir?: string;
  sensorAdapters?: ReadonlyMap<EventSensorKind, EventSensorAdapter>;
  sensorTriageRunner?: (prompt: string) => Promise<string>;
  memoryExtractorRunner?: (prompt: string) => Promise<string>;
  agentCardGrayZoneRunner?: (prompt: string) => Promise<string>;
  bridgeFetchImpl?: typeof fetch;
  bridgeNowProvider?: () => Date;
  bridgeCoalesceWindowMs?: number;
  bridgeHeartbeatMs?: number;
  approvalLinkNowProvider?: () => number;
  approvalLinkRateLimitMax?: number;
}

function stripWorkOrderPrefix(raw: string): string {
  return raw
    .replace(
      /^(?:【(?:告警|提醒|系统通知|高危告警)】\s*|⚠️\s*【[^】]+】\s*|(?:待确认|已完成|正在处理|子任务已完成|子任务出错)\s*[：:·]\s*(?:任务\s*[·：:]\s*)?)/u,
      "",
    )
    .trim();
}

function isHeavySelfWakePrompt(prompt: string): boolean {
  return /(?:ssh|git\s+|npm\s+|pnpm\s+|代码|仓库|重构|部署|cloudflare|服务器|修改文件|delegate)/iu.test(
    prompt,
  );
}

interface ActiveFileWatcher {
  watchPath: string;
  debounceMs: number;
  ignoreKey: string;
  matchRegex: string;
  compiledRegex: RegExp | null;
  watcher: fsSync.FSWatcher;
  timer: ReturnType<typeof setTimeout> | null;
  pendingFiles: Set<string>;
  lastStatSignature: string;
}

const MAX_PENDING_WATCH_FILES = 30;
const MAX_PENDING_DISPATCHES = 50;
const MAX_POLL_HTTP_BYTES = 24 * 1024;
const MAX_REGEX_CACHE_ENTRIES = 64;
const PROVIDER_CATALOG_TTL_MS = 5 * 60_000;

async function pathExists(targetPath: string): Promise<boolean> {
  if (!targetPath) return false;
  try {
    await fs.access(targetPath, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

interface RecordedScoutOutcome {
  level: "silent" | "notify" | "approval_required";
  title?: string;
  summary?: string;
  details?: string;
  actions?: FeedAction[];
}

interface PendingDispatch {
  triggerId: string;
  reason: string;
  detail: string;
  manual?: boolean;
}

function formatLocalDate(d: Date): string {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function formatLocalHHMM(d: Date): string {
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function formatAgentModelPair(agent: unknown): string | undefined {
  return extractAgentModelPair(agent);
}

function extractAssistantText(items: readonly AgentTimelineItem[]): string {
  const chunks: string[] = [];
  for (const item of items) {
    if (item.type === "assistant_message" && typeof item.text === "string") {
      chunks.push(item.text.trim());
    }
  }
  return chunks.filter(Boolean).join("\n\n").trim();
}

export interface L1TimelineEntryLike {
  timestamp?: number | string;
  createdAt?: number | string;
  item: AgentTimelineItem | Record<string, unknown>;
}

function parseEntryTimestampMs(entry: L1TimelineEntryLike): number | null {
  const item = entry.item as Record<string, unknown> | undefined;
  const raw = entry.timestamp ?? entry.createdAt ?? item?.timestamp ?? item?.createdAt;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e11 ? raw : raw * 1000;
  }
  if (typeof raw === "string" && raw.trim()) {
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) return num > 1e11 ? num : num * 1000;
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return null;
}

/**
 * Strictly extract an assistant reply belonging to the current L1 turn.
 * Prevents stale replies from previous turns on a warm/concurrent/archived L1 agent
 * from leaking into the current turn when runRes.lastMessage is empty.
 */
export function extractFreshL1AssistantReply(
  entries: ReadonlyArray<L1TimelineEntryLike>,
  turnStartedAtMs: number,
  expectedUserText?: string,
): string {
  if (!entries || entries.length === 0) return "";
  const minAllowedMs = turnStartedAtMs - 2_000;
  const cleanUserProbe = (expectedUserText ?? "").trim().slice(0, 60);

  let startIdx = 0;
  let foundUserBoundary = false;
  let userBoundaryMatchesCurrentTurn = false;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const item = entries[i].item as Record<string, unknown>;
    if (item?.type === "user_message") {
      foundUserBoundary = true;
      startIdx = i + 1;
      const entryTs = parseEntryTimestampMs(entries[i]);
      const userText = typeof item.text === "string" ? item.text : "";
      const textMatches = Boolean(cleanUserProbe && userText.includes(cleanUserProbe));
      const tsFresh = entryTs !== null && entryTs >= minAllowedMs;
      userBoundaryMatchesCurrentTurn = textMatches || tsFresh;
      break;
    }
  }

  if (foundUserBoundary && !userBoundaryMatchesCurrentTurn) {
    return "";
  }

  const candidateEntries = entries.slice(startIdx);
  const freshItems: AgentTimelineItem[] = [];
  for (const entry of candidateEntries) {
    const entryTs = parseEntryTimestampMs(entry);
    if (entryTs !== null && entryTs < minAllowedMs) {
      continue;
    }
    if (entryTs === null && !userBoundaryMatchesCurrentTurn) {
      continue;
    }
    freshItems.push(entry.item as AgentTimelineItem);
  }
  return extractAssistantText(freshItems);
}

const INTERNAL_LEAD_JARGON_RE =
  /^(?:大老板|老板总控|老板|项目负责人|总控|总舵|管家总舵|项目总控|lead|coordinator|project\s*lead)$/iu;

/**
 * Derive a clean user-facing project group name for handoff/delegation messages,
 * completely stripping internal role jargon like "大老板" / "老板总控" / "总控".
 */
export function resolveFriendlyProjectGroupName(input: {
  companyName?: string | null;
  workspaceTitle?: string | null;
  cwd?: string | null;
  fallbackTitle?: string | null;
}): string {
  const formatGroupName = (raw: string): string => {
    let clean = raw
      .replace(/【[^】]*】/g, "")
      .replace(/\[[^\]]*\]/g, "")
      .replace(/\s*[·•—–-]\s*(?:大老板|老板总控|总控|总舵|Lead|Coordinator).*$/iu, "")
      .trim();
    if (!clean || INTERNAL_LEAD_JARGON_RE.test(clean)) return "";

    // ISS-010: For bilingual company names like "Paseo 管家工作室 · PaseoBot Studio" or
    // "Antigravity 开源协维小组 · AG-Upstream", prefer the Chinese primary segment instead of
    // slicing mid-word into "PaseoBot S项目组" / "AG-项目组".
    if (/[·•]/u.test(clean)) {
      const segments = clean
        .split(/\s*[·•]\s*/u)
        .map((s) => s.trim())
        .filter((s) => Boolean(s) && !INTERNAL_LEAD_JARGON_RE.test(s));
      const zhSeg = segments.find((s) => /[\u4e00-\u9fff]/u.test(s));
      const asciiSeg = segments.find((s) => !/[\u4e00-\u9fff]/u.test(s));
      if (
        zhSeg &&
        (/(?:工作室|项目组|团队|小组|部门|公司|组)$/u.test(zhSeg) ||
          (Boolean(asciiSeg) && zhSeg.length >= 4))
      ) {
        clean = zhSeg;
      }
    }

    if (/(?:工作室|项目组|团队|小组|部门|公司|组)$/u.test(clean)) {
      return clean.slice(0, 28);
    }
    return `${clean.slice(0, 24)}项目组`;
  };

  if (input.companyName && input.companyName.trim()) {
    const formatted = formatGroupName(input.companyName);
    if (formatted) return formatted;
  }

  if (input.workspaceTitle && input.workspaceTitle.trim()) {
    const formatted = formatGroupName(input.workspaceTitle.trim());
    if (formatted) return formatted;
  }

  if (input.cwd && input.cwd.trim()) {
    const base = path.basename(input.cwd.trim());
    if (base && base !== "/" && base !== ".") {
      const formatted = formatGroupName(base);
      if (formatted) return formatted;
    }
  }

  if (input.fallbackTitle && input.fallbackTitle.trim()) {
    const formatted = formatGroupName(input.fallbackTitle);
    if (formatted) return formatted;
  }

  return "对应项目组";
}

const SYNTHETIC_TEST_SOURCE_AGENT_ID_RE =
  /^(?:lead-\d+|sub-lead(?:-\d+)?|hub-lead(?:-\d+)?|mock[-_][a-z0-9_-]+|fake[-_][a-z0-9_-]+|test[-_]agent(?:[-_][a-z0-9_-]+)?|dummy[-_][a-z0-9_-]+)$/i;

/**
 * ISS-011: Reject obvious synthetic test stub `sourceAgentId` values (e.g. `lead-1`, `sub-lead`, `hub-lead`)
 * so external unit tests cannot pollute production `state.json` or spam external channels.
 */
export function isSyntheticTestSourceAgentId(sourceAgentId: string | undefined): boolean {
  const clean = (sourceAgentId ?? "").trim();
  if (!clean) return false;
  return SYNTHETIC_TEST_SOURCE_AGENT_ID_RE.test(clean);
}

const APPROVAL_BURST_WINDOW_MS = 10_000;
const APPROVAL_BURST_MAX_PER_SOURCE = 3;
const APPROVAL_DEDUP_WINDOW_MS = 15_000;

const MISROUTE_HANDOFF_SIGNAL_RE =
  /(?:被?误路由|误派|派错|错派|走偏|路由(?:有误|错[了误]|偏差|跑偏)|分流(?:有误|错[了误])|非本(?:项目|公司|仓库|系统|部门)(?:职责|业务|范围)?|不属于本(?:项目|公司|仓库|系统)|不在本(?:项目|公司|仓库)(?:职责|范围)内)/iu;

const GENERIC_HANDOFF_TOPIC_PLACEHOLDERS = new Set([
  "自动改派任务",
  "继续处理刚才的用户请求",
  "跨项目转交",
  "跨项目动态转交",
  "后台任务",
  "默认任务",
  "任务",
  "项目任务",
]);

/**
 * T-057: Extract a concise 16–24 char human-readable topic anchor for handoff/reroute bubbles,
 * stripping leading quote wrappers (`[引用：…]`, `[回复：…]`, etc.) and skipping generic placeholders.
 */
export function extractHandoffTopicAnchor(
  ...candidates: Array<string | undefined | null>
): string {
  const stripQuoteWrappers = (raw: string): string => {
    let text = raw.replace(/\r\n/g, "\n").trim();
    // Repeatedly strip leading quote/envelope tags such as `[引用：…]`, `[引用消息: …]`, `[回复：…]`
    while (/^\[(?:引用(?:消息|内容|原文)?|回复|转发|来自|当前用户指令)[^\]]*\]/u.test(text)) {
      text = text
        .replace(/^\[(?:引用(?:消息|内容|原文)?|回复|转发|来自|当前用户指令)[^\]]*\]\s*/u, "")
        .trim();
    }
    return text;
  };

  for (const raw of candidates) {
    if (!raw || !raw.trim()) continue;
    const stripped = stripQuoteWrappers(raw);
    const source = stripped || raw.replace(/^\[(?:引用(?:消息|内容|原文)?)[：:]\s*([^\]]+)\]/u, "$1").trim();
    if (!source) continue;
    const normalized = humanizeTaskTitle(source, 22)
      .replace(/[：:，,。！？!?；;\s]+$/u, "")
      .trim();
    if (!normalized || normalized.length < 2) continue;
    if (GENERIC_HANDOFF_TOPIC_PLACEHOLDERS.has(normalized)) continue;
    return normalized;
  }
  return "";
}

/**
 * T-057: Format a concise reroute / cross-project handoff bubble that:
 * 1) always opens with `关于「<主题>」：` when a topic anchor is available, and
 * 2) strictly distinguishes true misroute auto-reroutes from normal cross-project collaboration.
 */
export function formatHandoffStatusNotice(params: {
  topic?: string;
  isMisroute: boolean;
  fromGroupName?: string;
  targetGroupName?: string;
  fallbackMode?: "general" | "manual" | "max_reroutes";
  rerouteCount?: number;
}): string {
  const cleanTopic = (params.topic ?? "").trim();
  const prefix = cleanTopic ? `关于「${cleanTopic}」：` : "";
  const fromName = (params.fromGroupName || "原项目组").trim();
  const targetName = (params.targetGroupName || "目标项目组").trim();

  if (params.fallbackMode === "max_reroutes") {
    return `${prefix}刚才连续自动改派了 ${params.rerouteCount ?? 2} 次仍未命中对应项目，你可以直接告诉我目标项目名或目录，我立刻帮你转过去。`;
  }
  if (params.fallbackMode === "general") {
    return `${prefix}刚才走偏到「${fromName}」了，已自动转回通用管家继续帮你核查，有结果马上同步你。`;
  }
  if (params.fallbackMode === "manual") {
    return `${prefix}刚才走偏到「${fromName}」了，你可以直接告诉我目标项目名，我马上帮你转过去。`;
  }
  if (!params.isMisroute) {
    return `${prefix}已同步转交「${targetName}」继续跟进，有结果马上同步你。`;
  }
  return `${prefix}刚才走偏到「${fromName}」了，已自动改派给「${targetName}」继续查，有结果马上同步你。`;
}

export class ProactiveEngine {
  readonly store: BotStateStore;
  readonly memoryGraph: MemoryGraphStore;
  readonly agentCards: AgentCardRegistry = new AgentCardRegistry();
  private readonly l1TimeoutMs: number;
  private readonly promptsDir?: string;
  private paseo: PaseoApi | null = null;
  private settings: BotSettings = DEFAULT_BOT_SETTINGS;
  private settingsCleanup: (() => void) | null = null;
  private hookCleanups: Array<() => void> = [];

  private readonly subscribers = new Set<(snapshot: ResolvedBotSnapshot) => void>();
  private readonly summarySubscribers = new Set<(summary: BotSummary) => void>();
  private readonly fileWatchers = new Map<string, ActiveFileWatcher>();
  private readonly inFlightTriggers = new Set<string>();
  private readonly pollingTriggers = new Set<string>();
  private readonly pollingSensors = new Set<string>();
  private readonly sensorAdapters: ReadonlyMap<EventSensorKind, EventSensorAdapter>;
  private readonly sensorTriageRunner?: (prompt: string) => Promise<string>;
  private readonly memoryExtractorRunner?: (prompt: string) => Promise<string>;
  private readonly agentCardGrayZoneRunner?: (prompt: string) => Promise<string>;
  private readonly activeMemoryExtractPromises = new Set<Promise<void>>();
  private memoryExtractDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  readonly bridge: ChannelBridgeController;
  readonly approvalLinks: ApprovalLinkStore;
  private readonly approvalRateLimiter: SlidingWindowRateLimiter;
  private readonly approvalLinkNowProvider: () => number;
  readonly requestQueue: AgentRequestCorrelationQueue = new AgentRequestCorrelationQueue();
  private readonly bridgeHeartbeatMs: number;
  private readonly activeTaskHeartbeats = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly approvalBurstTracker = new Map<string, number[]>();
  private readonly recentApprovalDedup = new Map<string, { approval: ApprovalItem; at: number }>();
  private readonly beaconDebouncer: BeaconBroadcastDebouncer;
  private readonly agentOriginMap = new Map<
    string,
    { originChannel: string; replyToExternalId?: string; taskTitle: string; updatedAt: number }
  >();
  private readonly turnHandoffMap = new Map<
    string,
    {
      targetGroupName: string;
      targetCwd: string;
      leadAgentId: string;
      originChannel: string;
      replyToExternalId?: string;
      title?: string;
      originalPrompt?: string;
      isMisroute?: boolean;
      at: number;
    }
  >();
  private readonly scoutOutcomes = new Map<string, RecordedScoutOutcome>();
  private readonly scoutTriggerMap = new Map<
    string,
    { triggerId: string; triggerName: string }
  >();
  private readonly l1Escalations = new Map<string, RecordedL1Escalation>();
  private readonly chatManagedAgentRuns = new Set<string>();
  private readonly busyGeneralAgentIds = new Set<string>();
  private cachedWorkspaceTitleById = new Map<string, string>();
  private cachedWorkspaceTitleByCwd = new Map<string, string>();
  private cachedWorkspaceTitlesAt = 0;
  private readonly pendingStaleResidentArchives = new Set<string>();
  private readonly activeChatExecPromises = new Set<Promise<void>>();
  private readonly inFlightChatAckIds = new Set<string>();
  private ensureL1InFlight: Promise<{
    handle: ReturnType<PaseoApi["agents"]["ref"]>;
    modelUsed: string;
    ephemeral?: boolean;
  }> | null = null;
  private l1FallbackConfigKey: string | null = null;
  private l1FallbackModelUsed: string | null = null;

  constructor(opts?: ProactiveEngineOptions) {
    this.store = opts?.store ?? new BotStateStore();
    this.memoryGraph =
      opts?.memoryGraphStore ??
      new MemoryGraphStore(path.join(path.dirname(this.store.stateFilePath), "memory-graph.json"));
    this.l1TimeoutMs = opts?.l1TimeoutMs ?? 18_000;
    this.promptsDir = opts?.promptsDir;
    this.sensorAdapters = opts?.sensorAdapters ?? BUILTIN_SENSOR_ADAPTERS;
    this.sensorTriageRunner = opts?.sensorTriageRunner;
    this.memoryExtractorRunner = opts?.memoryExtractorRunner;
    this.agentCardGrayZoneRunner = opts?.agentCardGrayZoneRunner;
    this.bridgeHeartbeatMs = opts?.bridgeHeartbeatMs ?? DEFAULT_BRIDGE_HEARTBEAT_MS;
    this.bridge = new ChannelBridgeController({
      getSettings: () => extractBridgeSettingsSlice(this.settings),
      fetchImpl: opts?.bridgeFetchImpl,
      nowProvider: opts?.bridgeNowProvider,
      coalesceWindowMs: opts?.bridgeCoalesceWindowMs,
    });
    this.approvalLinkNowProvider =
      opts?.approvalLinkNowProvider ??
      (opts?.bridgeNowProvider ? () => opts.bridgeNowProvider!().getTime() : () => Date.now());
    this.approvalLinks = new ApprovalLinkStore(
      path.join(path.dirname(this.store.stateFilePath), "approval-links.json"),
      { nowProvider: this.approvalLinkNowProvider },
    );
    this.approvalRateLimiter = new SlidingWindowRateLimiter({
      maxRequests: opts?.approvalLinkRateLimitMax,
      nowProvider: this.approvalLinkNowProvider,
    });
    this.beaconDebouncer = new BeaconBroadcastDebouncer({
      onEmit: (beacon) => {
        if (this.summarySubscribers.size === 0 || this.stopped) return;
        const summary: BotSummary = {
          globalPaused: this.settings.globalPaused,
          unreadCount: beacon.unreadCount,
          pendingApprovalCount: beacon.pendingApprovalCount,
          runningWorkerCount: beacon.runningCount,
          beacon,
        };
        for (const listener of this.summarySubscribers) {
          try {
            listener(summary);
          } catch {
            // Ignore broken listener
          }
        }
      },
    });
  }
  private readonly reportedTurnAgents = new Set<string>();
  private readonly repeatInteractiveTurnAgents = new Set<string>();
  private readonly autoRenamedAgents = new Set<string>();
  private readonly duplicateHintedAgents = new Set<string>();
  private readonly pendingDispatches: PendingDispatch[] = [];
  private readonly regexCache = new Map<string, RegExp | null>();
  private readonly launchingWishWorkerIds = new Set<string>();
  private readonly launchingWishFeedIds = new Map<string, string>();
  private readonly cancelledLaunchingWorkers = new Set<string>();

  private lastWorkerReconcileAt = 0;
  private workerReconcileInFlight: Promise<void> | null = null;

  private cachedNativeSchedules: NativeScheduleItem[] = [];
  private cachedNativeSchedulesAt = 0;
  private nativeSchedulesInFlight: Promise<NativeScheduleItem[]> | null = null;
  private schedulesDirWatcher: fsSync.FSWatcher | null = null;
  private schedulesDirDebounceTimer: ReturnType<typeof setTimeout> | null = null;

  private cachedWorkspaceDirs: KnownWorkspace[] = [];
  private cachedWorkspaceDirsAt = 0;
  private workspaceDirsInFlight: Promise<void> | null = null;

  private cachedRoutableCandidates: RoutableAgentCandidate[] = [];
  private cachedRoutableAt = 0;

  private suggestionsCacheKey = "";
  private cachedSuggestions: RoutineSuggestion[] = [];

  private webhookServer: http.Server | null = null;
  private activeWebhookPort: number | null = null;
  private schedulerTimer: ReturnType<typeof setInterval> | null = null;
  private schedulerTickInFlight = false;
  private broadcastTimer: ReturnType<typeof setTimeout> | null = null;
  private l1PrewarmTimer: ReturnType<typeof setTimeout> | null = null;
  private ensureChiefInFlight: Promise<{
    agentId: string;
    workspaceId: string | null;
    created: boolean;
    modelUsed?: string;
  }> | null = null;
  private stopped = false;

  private cachedLoginPath: string | null = null;
  private loginPathInFlight: Promise<string> | null = null;

  private cachedProviderCatalogAt = 0;
  private providerCatalogInFlight: Promise<void> | null = null;
  private readonly cachedProviderModesByCwd = new Map<
    string,
    { modes: string[]; fetchedAt: number }
  >();
  private cachedProviders: Array<{
    id: string;
    label: string;
    available: boolean;
    defaultModel: string | null;
    models: CatalogModel[];
    modes: string[];
  }> = [];

  private compileRegex(pattern?: string): RegExp | null {
    if (!pattern) return null;
    if (this.regexCache.has(pattern)) {
      return this.regexCache.get(pattern) ?? null;
    }
    let compiled: RegExp | null = null;
    try {
      compiled = new RegExp(pattern);
    } catch {
      compiled = null;
    }
    if (this.regexCache.size >= MAX_REGEX_CACHE_ENTRIES) {
      const oldest = this.regexCache.keys().next().value;
      if (oldest !== undefined) this.regexCache.delete(oldest);
    }
    this.regexCache.set(pattern, compiled);
    return compiled;
  }

  private async getLoginPath(): Promise<string> {
    if (this.cachedLoginPath !== null) return this.cachedLoginPath;
    if (this.loginPathInFlight) return this.loginPathInFlight;
    const fallback = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
    const task = (async () => {
      try {
        const { stdout } = await execCommand("/bin/zsh", ["-lc", 'printf %s "$PATH"'], {
          timeout: 5_000,
          maxBuffer: 32 * 1024,
        });
        const resolved = stdout.trim();
        this.cachedLoginPath = resolved || fallback;
      } catch {
        this.cachedLoginPath = fallback;
      }
      return this.cachedLoginPath;
    })();
    this.loginPathInFlight = task;
    try {
      return await task;
    } finally {
      if (this.loginPathInFlight === task) this.loginPathInFlight = null;
    }
  }

  async start(
    server: PluginServerContext,
    settingsHandle: PluginSettings<typeof BotSettingsSchema>,
  ): Promise<void> {
    this.stopped = false;
    const persisted = await this.store.load();
    await this.rotateStaleResidentSessionsOnStart(persisted);
    await this.reconcileOrphanThinkingAcks();
    await this.reloadSettings(settingsHandle);
    if (typeof persisted.runtimePaused === "boolean") {
      this.settings = { ...this.settings, globalPaused: persisted.runtimePaused };
    }

    const subCleanup = settingsHandle.subscribe(async (next) => {
      if (next.status === "ready") {
        const prev = this.settings;
        const nextSettings = { ...DEFAULT_BOT_SETTINGS, ...next.values };
        const l1ConfigChanged =
          prev.fastProvider !== nextSettings.fastProvider ||
          prev.fastFallbackProvider !== nextSettings.fastFallbackProvider ||
          prev.fastThinking !== nextSettings.fastThinking ||
          prev.homeCwd !== nextSettings.homeCwd ||
          prev.butlerName !== nextSettings.butlerName ||
          prev.userName !== nextSettings.userName;
        const chiefConfigChanged =
          prev.chiefProvider !== nextSettings.chiefProvider ||
          prev.chiefModeId !== nextSettings.chiefModeId ||
          prev.homeCwd !== nextSettings.homeCwd;

        this.settings = nextSettings;
        if (l1ConfigChanged) {
          this.ensureL1InFlight = null;
          this.l1FallbackConfigKey = null;
          this.l1FallbackModelUsed = null;
        }
        if (chiefConfigChanged) {
          this.ensureChiefInFlight = null;
        }

        const curState = this.store.get();
        const staleL1Id = l1ConfigChanged ? curState.l1AgentId : null;
        if (
          curState.runtimePaused !== null ||
          (l1ConfigChanged && curState.l1AgentId !== null) ||
          (chiefConfigChanged &&
            (curState.chiefAgentId !== null || curState.chiefWorkspaceId !== null))
        ) {
          await this.store.mutate((draft) => {
            draft.runtimePaused = null;
            if (l1ConfigChanged) {
              draft.l1AgentId = null;
            }
            if (chiefConfigChanged) {
              draft.chiefAgentId = null;
              draft.chiefWorkspaceId = null;
            }
          });
        }
        if (staleL1Id) {
          this.archiveBackgroundSessionIfIdle(staleL1Id);
        }

        await this.reconcileRuntime();
        await this.broadcastSnapshot();
      }
    });
    this.settingsCleanup = () => void subCleanup();

    this.attachLifecycleHooks(server);
    await this.reconcileRuntime();
    // Never block `ready` / initial snapshot delivery on schedule disk/CLI scan
    void this.fetchNativeSchedules(true)
      .then(() => this.broadcastSnapshot())
      .catch(() => undefined);
    this.syncSchedulesDirWatcher();

    this.schedulerTimer = setInterval(() => {
      void this.tickScheduler().catch((err) => {
        console.error("[paseo-bot] scheduler tick error:", err);
      });
    }, 10_000);
    this.schedulerTimer.unref?.();

    // Warm up shell PATH and migrate any legacy Bot-only recurring schedules into Paseo native schedules
    void this.getLoginPath().then(async () => {
      await this.migrateLegacyScheduleTriggers();
      await this.refreshNativeSchedulesInBackground(true);
      await this.probeEventSensors().catch(() => undefined);
      await this.ensureMemoryGraphBootstrapped().catch(() => undefined);
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.bridge.stop();
    this.beaconDebouncer.stop();
    for (const timer of this.activeTaskHeartbeats.values()) {
      clearTimeout(timer);
    }
    this.activeTaskHeartbeats.clear();
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    if (this.broadcastTimer) {
      clearTimeout(this.broadcastTimer);
      this.broadcastTimer = null;
    }
    if (this.l1PrewarmTimer) {
      clearTimeout(this.l1PrewarmTimer);
      this.l1PrewarmTimer = null;
    }
    if (this.memoryExtractDebounceTimer) {
      clearTimeout(this.memoryExtractDebounceTimer);
      this.memoryExtractDebounceTimer = null;
    }
    if (this.schedulesDirDebounceTimer) {
      clearTimeout(this.schedulesDirDebounceTimer);
      this.schedulesDirDebounceTimer = null;
    }
    if (this.schedulesDirWatcher) {
      try {
        this.schedulesDirWatcher.close();
      } catch {
        // Ignore
      }
      this.schedulesDirWatcher = null;
    }
    this.settingsCleanup?.();
    this.settingsCleanup = null;
    for (const remove of this.hookCleanups) remove();
    this.hookCleanups = [];
    this.closeAllWatchers();
    await this.closeWebhookServer();
    if (this.activeChatExecPromises.size > 0) {
      await Promise.allSettled([...this.activeChatExecPromises]);
    }
    if (this.activeMemoryExtractPromises.size > 0) {
      await Promise.allSettled([...this.activeMemoryExtractPromises]);
    }
    await this.store.flush().catch(() => undefined);
    this.subscribers.clear();
    this.summarySubscribers.clear();
  }

  async waitForBackgroundChatTasks(): Promise<void> {
    while (this.activeChatExecPromises.size > 0 || this.activeMemoryExtractPromises.size > 0) {
      await Promise.allSettled([
        ...this.activeChatExecPromises,
        ...this.activeMemoryExtractPromises,
      ]);
    }
  }

  async ensureMemoryGraphBootstrapped(memoryContent?: string): Promise<number> {
    await this.memoryGraph.load();
    const content =
      memoryContent !== undefined
        ? memoryContent
        : await this.store.readMemory(this.settings.memoryFilePath).catch(() => "");
    if (!content.trim()) return 0;
    return this.memoryGraph.bootstrapFromMemoryMarkdown(content);
  }

  async listMemoryFacts(input: ListMemoryFactsInput = {}): Promise<ListMemoryFactsOutput> {
    await this.ensureMemoryGraphBootstrapped().catch(() => undefined);
    return this.memoryGraph.listFacts({
      query: input.query,
      limit: input.limit,
    });
  }

  async deleteMemoryFact(id: string): Promise<{ ok: boolean }> {
    const ok = await this.memoryGraph.deleteFact(id);
    return { ok };
  }

  private async runAgentCardGrayZoneJudge(prompt: string): Promise<string> {
    if (this.agentCardGrayZoneRunner) {
      return this.agentCardGrayZoneRunner(prompt);
    }
    if (!this.paseo || this.stopped) return "";
    const homeCwd = expandHomePath(this.settings.homeCwd);
    const launched = await this.launchTieredAgentWithFallback({
      tier: "L1",
      cwd: (await pathExists(homeCwd)) ? homeCwd : os.homedir(),
      title: `${this.getEffectiveButlerName(this.store.get())} · Route Judge`,
      systemPrompt:
        "You are a conservative gray-zone routing judge. Output strict JSON only. When uncertain, ALWAYS output decision=\"general\".",
      background: true,
      labels: {
        "paseo-bot/role": "butler-route-judge",
      },
    });
    try {
      const res = await launched.handle.run(prompt, { timeoutMs: 8_000 });
      return (res.lastMessage ?? "").trim();
    } finally {
      void launched.handle.archive().catch(() => undefined);
    }
  }

  private async runL1MemoryExtractionPrompt(prompt: string): Promise<string> {
    if (this.memoryExtractorRunner) {
      return this.memoryExtractorRunner(prompt);
    }
    if (!this.paseo || this.stopped) return "";
    const homeCwd = expandHomePath(this.settings.homeCwd);
    const launched = await this.launchTieredAgentWithFallback({
      tier: "L1",
      cwd: (await pathExists(homeCwd)) ? homeCwd : os.homedir(),
      title: `${this.getEffectiveButlerName(this.store.get())} · Memory Extractor`,
      systemPrompt:
        "You are a lightweight background memory reconciler. Output strict JSON only with no extra prose.",
      background: true,
      labels: {
        "paseo-bot/role": "butler-memory-extractor",
      },
    });
    try {
      const res = await launched.handle.run(prompt, { timeoutMs: 15_000 });
      return (res.lastMessage ?? "").trim();
    } finally {
      void launched.handle.archive().catch(() => undefined);
    }
  }

  scheduleAsyncMemoryExtraction(params: {
    userText: string;
    assistantReply?: string;
    sourceMessageId?: string;
  }): void {
    if (this.stopped) return;
    if (shouldSkipMemoryExtraction(params.userText)) return;
    if (!this.memoryExtractorRunner && !this.paseo) return;

    const launchExtraction = () => {
      if (this.stopped) return;
      const task = (async () => {
        try {
          await this.memoryGraph.load();
          const existingSearch = this.memoryGraph.search(params.userText, { limit: 8 });
          const state = this.store.get();
          const prompt = await buildMemoryExtractionPrompt(
            {
              butlerName: this.getEffectiveButlerName(state),
              userName: this.getEffectiveUserName(state),
              userText: params.userText,
              assistantReply: params.assistantReply,
              existingFacts: existingSearch.facts,
            },
            { promptsDir: this.promptsDir },
          );
          const rawOutput = await this.runL1MemoryExtractionPrompt(prompt);
          if (!rawOutput || this.stopped) return;
          const ops = parseMemoryExtractionResponse(rawOutput);
          if (ops.length === 0) return;
          await this.memoryGraph.applyReconciliation(ops, {
            sourceMessageId: params.sourceMessageId,
          });
        } catch {
          // Async memory extraction must never disrupt or throw into main conversation
        }
      })();

      this.activeMemoryExtractPromises.add(task);
      void task.finally(() => {
        this.activeMemoryExtractPromises.delete(task);
      });
    };

    if (this.memoryExtractorRunner) {
      launchExtraction();
      return;
    }

    // Production debounce: coalesce burst turns and never hold the event loop open on shutdown
    if (this.memoryExtractDebounceTimer) {
      clearTimeout(this.memoryExtractDebounceTimer);
    }
    this.memoryExtractDebounceTimer = setTimeout(() => {
      this.memoryExtractDebounceTimer = null;
      launchExtraction();
    }, 2_000);
    this.memoryExtractDebounceTimer.unref?.();
  }

  getSettings(): BotSettings {
    return this.settings;
  }

  getWebhookBaseUrl(): string | null {
    return this.settings.webhookEnabled && this.activeWebhookPort
      ? `http://127.0.0.1:${this.activeWebhookPort}`
      : null;
  }

  async setGlobalPaused(paused: boolean): Promise<boolean> {
    this.settings = { ...this.settings, globalPaused: paused };
    await this.store.mutate((draft) => {
      draft.runtimePaused = paused;
    });
    await this.reconcileRuntime();
    await this.broadcastSnapshot();
    return paused;
  }

  attachPaseo(paseo: PaseoApi): void {
    const wasEmpty = this.paseo === null;
    this.paseo = paseo;
    if (wasEmpty) {
      this.drainPendingStaleResidentArchives();
      void this.reconcileWorkersWithPaseo(true);
      void this.refreshWorkspaceDirsInBackground(true);
      if (this.pendingDispatches.length > 0) {
        const queued = this.pendingDispatches.splice(0, this.pendingDispatches.length);
        for (const item of queued) {
          void this.dispatchTrigger(item.triggerId, {
            reason: item.reason,
            detail: item.detail,
            manual: item.manual,
          });
        }
      }
    }
  }

  scheduleL1Prewarm(delayMs = 2_500): void {
    if (this.stopped || this.settings.globalPaused) return;
    if (this.l1PrewarmTimer) {
      clearTimeout(this.l1PrewarmTimer);
    }
    this.l1PrewarmTimer = setTimeout(() => {
      this.l1PrewarmTimer = null;
      if (this.stopped || !this.paseo || this.settings.globalPaused) return;
      void this.ensureWarmL1Agent().catch(() => undefined);
    }, delayMs);
    this.l1PrewarmTimer.unref?.();
  }

  markTurnReported(agentId: string): void {
    this.reportedTurnAgents.add(agentId);
  }

  private isAckLinkedToAgent(
    msg: ChatMessage,
    agentId: string,
    workerId?: string,
  ): boolean {
    if (msg.kind !== "ack" || msg.status !== "thinking") return false;
    if (msg.agentId && msg.agentId === agentId) return true;
    if (workerId && workerId === `exec_${msg.id}`) return true;
    return Boolean(msg.links?.some((l) => l.url === `paseo://agent/${agentId}`));
  }

  private async fetchRecoveredAssistantReply(
    agentId: string,
  ): Promise<{ text: string; details?: string; links: import("../shared/contracts.ts").ChatInlineLink[] } | null> {
    if (!this.paseo || !agentId) return null;
    try {
      const tail = await this.paseo.agents
        .ref(agentId)
        .timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
      const rawReply = extractAssistantText((tail?.entries ?? []).map((e) => e.item)).trim();
      if (!rawReply) return null;
      const fullText = stripWorkOrderPrefix(rawReply);
      const links = extractInlineLinksFromMarkdown(fullText);
      return { text: fullText, links };
    } catch {
      return null;
    }
  }

  private async reconcileWorkersWithPaseo(force = false): Promise<void> {
    if (!this.paseo || this.stopped) return;
    const now = Date.now();
    if (!force && now - this.lastWorkerReconcileAt < 10_000) return;
    if (this.workerReconcileInFlight) return this.workerReconcileInFlight;

    const task = (async () => {
      this.lastWorkerReconcileAt = Date.now();
      const state = await this.store.load();
      const activeWorkers = state.workers.filter(
        (w) => w.status === "running" || w.status === "permission",
      );

      let mutated = false;
      if (activeWorkers.length > 0) {
        const checks = await Promise.all(
          activeWorkers.map(async (w) => {
            try {
              const refreshed = await this.paseo!.agents.ref(w.agentId).refresh();
              return { workerId: w.id, agentId: w.agentId, refreshed };
            } catch {
              return { workerId: w.id, agentId: w.agentId, refreshed: null };
            }
          }),
        );

        const nowIso = new Date().toISOString();
        await this.store.mutate((draft) => {
          for (const { workerId, agentId, refreshed } of checks) {
            const target = draft.workers.find((w) => w.id === workerId);
            if (!target || (target.status !== "running" && target.status !== "permission")) {
              continue;
            }
            let resolvedStatus: DelegatedWorker["status"] | null = null;
            if (!refreshed || refreshed.agent.archivedAt) {
              resolvedStatus = "archived";
            } else if (
              refreshed.agent.status === "idle" ||
              refreshed.agent.status === "closed"
            ) {
              resolvedStatus = "completed";
            } else if (refreshed.agent.status === "error") {
              resolvedStatus = "failed";
            }

            if (resolvedStatus) {
              target.status = resolvedStatus;
              target.updatedAt = nowIso;
              mutated = true;
              for (const f of draft.feed) {
                if (f.agentId === agentId && f.inProgress) {
                  f.inProgress = false;
                }
              }
              if (resolvedStatus === "failed") {
                for (const m of draft.messages) {
                  if (this.isAckLinkedToAgent(m, agentId, workerId)) {
                    m.status = "error";
                    m.links = [];
                    m.unread = false;
                  }
                }
              }
            }
          }
        });
      }

      const healedAcks = await this.reconcileOrphanThinkingAcks();
      if (healedAcks > 0) {
        mutated = true;
      }

      if (mutated) {
        await this.broadcastSnapshot();
      }
    })();

    this.workerReconcileInFlight = task;
    try {
      await task;
    } finally {
      if (this.workerReconcileInFlight === task) {
        this.workerReconcileInFlight = null;
      }
    }
  }

  private syncSchedulesDirWatcher(): void {
    if (this.stopped || this.schedulesDirWatcher) return;
    const schedulesDir = getPaseoSchedulesDir();
    try {
      fsSync.mkdirSync(schedulesDir, { recursive: true });
      const watcher = fsSync.watch(schedulesDir, () => {
        if (this.stopped) return;
        if (this.schedulesDirDebounceTimer) {
          clearTimeout(this.schedulesDirDebounceTimer);
        }
        this.schedulesDirDebounceTimer = setTimeout(() => {
          this.schedulesDirDebounceTimer = null;
          void this.refreshNativeSchedulesInBackground(true);
        }, 80);
        this.schedulesDirDebounceTimer.unref?.();
      });
      watcher.on("error", () => {
        // Non-fatal
      });
      this.schedulesDirWatcher = watcher;
    } catch {
      // Directory may not be watchable on remote setups; fallback polling still works
    }
  }

  private async fetchNativeSchedules(force = false): Promise<NativeScheduleItem[]> {
    const now = Date.now();
    if (
      !force &&
      this.cachedNativeSchedulesAt > 0 &&
      now - this.cachedNativeSchedulesAt < 15_000
    ) {
      return this.cachedNativeSchedules;
    }
    if (this.nativeSchedulesInFlight) return this.nativeSchedulesInFlight;

    const task = (async () => {
      try {
        const diskItems = await readNativeSchedulesFromDisk();
        if (diskItems !== null) {
          this.cachedNativeSchedules = diskItems;
          this.cachedNativeSchedulesAt = Date.now();
          return this.cachedNativeSchedules;
        }

        const loginPath = await this.getLoginPath();
        const { stdout } = await execCommand("paseo", ["schedule", "ls", "--json"], {
          env: { ...process.env, PATH: loginPath },
          timeout: 6_000,
          maxBuffer: 256 * 1024,
        });
        const parsed = JSON.parse(stdout.trim() || "[]");
        if (Array.isArray(parsed)) {
          this.cachedNativeSchedules = parsed
            .map((item) => parseNativeScheduleRecord(item))
            .filter(
              (item): item is NativeScheduleItem & { createdAtMs: number } => item !== null,
            )
            .map(({ createdAtMs: _ignored, ...rest }) => rest);
        }
      } catch {
        // Keep previous cached list if CLI is temporarily unavailable
      }
      this.cachedNativeSchedulesAt = Date.now();
      return this.cachedNativeSchedules;
    })();

    this.nativeSchedulesInFlight = task;
    try {
      return await task;
    } finally {
      if (this.nativeSchedulesInFlight === task) {
        this.nativeSchedulesInFlight = null;
      }
    }
  }

  private async refreshNativeSchedulesInBackground(force = false): Promise<void> {
    if (this.stopped) return;
    const prevJson = JSON.stringify(this.cachedNativeSchedules);
    const next = await this.fetchNativeSchedules(force);
    if (!this.stopped && JSON.stringify(next) !== prevJson) {
      await this.broadcastSnapshot();
    }
  }

  private async refreshWorkspaceDirsInBackground(force = false): Promise<void> {
    if (!this.paseo || this.stopped) return;
    const now = Date.now();
    if (!force && this.cachedWorkspaceDirsAt > 0 && now - this.cachedWorkspaceDirsAt < 30_000) {
      return;
    }
    if (this.workspaceDirsInFlight) return this.workspaceDirsInFlight;
    const paseo = this.paseo;
    const task = (async () => {
      try {
        const res = await paseo.workspaces.list();
        const dirs: KnownWorkspace[] = [];
        const seen = new Set<string>();
        for (const ws of res.entries ?? []) {
          const rawDir = ws.projectRootPath || ws.workspaceDirectory;
          if (ws.archivingAt || ws.background || ws.internal || !rawDir) continue;
          const norm = path.resolve(expandHomePath(rawDir));
          if (seen.has(norm)) continue;
          seen.add(norm);
          const label =
            (ws.projectCustomName && ws.projectCustomName.trim()) ||
            (ws.projectDisplayName && ws.projectDisplayName.trim()) ||
            path.basename(norm) ||
            norm;
          dirs.push({ cwd: norm, label });
          if (dirs.length >= 10) break;
        }
        const prevJson = JSON.stringify(this.cachedWorkspaceDirs);
        this.cachedWorkspaceDirs = dirs;
        this.cachedWorkspaceDirsAt = Date.now();
        if (!this.stopped && JSON.stringify(dirs) !== prevJson) {
          await this.broadcastSnapshot();
        }
      } catch {
        this.cachedWorkspaceDirsAt = Date.now();
      }
    })();
    this.workspaceDirsInFlight = task;
    try {
      await task;
    } finally {
      if (this.workspaceDirsInFlight === task) {
        this.workspaceDirsInFlight = null;
      }
    }
  }

  private buildKnownWorkspaces(state: import("./storage").PersistedBotState): KnownWorkspace[] {
    const out: KnownWorkspace[] = [];
    const seen = new Set<string>();
    const add = (rawCwd?: string, customLabel?: string) => {
      if (!rawCwd?.trim()) return;
      const norm = path.resolve(expandHomePath(rawCwd));
      if (seen.has(norm)) return;
      seen.add(norm);
      const label = customLabel?.trim() || path.basename(norm) || norm;
      out.push({ cwd: norm, label });
    };

    add(this.settings.homeCwd);
    for (const ws of this.cachedWorkspaceDirs) {
      add(ws.cwd, ws.label);
    }
    for (const t of state.triggers) {
      add(t.cwd);
    }
    for (const w of state.workers) {
      add(w.cwd);
    }
    return out.slice(0, 8);
  }

  private getMemoizedSuggestions(
    state: import("./storage").PersistedBotState,
  ): RoutineSuggestion[] {
    const activeMask = state.triggers
      .filter((t) => t.enabled)
      .map((t) => `${t.id}:${t.cwd}`)
      .join(",");
    const key = `${this.settings.homeCwd}|${state.workers.length}:${state.workers[0]?.id ?? ""}|${state.triggers.length}:${activeMask}|${state.dismissedSuggestionIds.join(",")}`;
    if (key === this.suggestionsCacheKey) {
      return this.cachedSuggestions;
    }
    this.suggestionsCacheKey = key;
    this.cachedSuggestions = computeRoutineSuggestions(state, this.settings.homeCwd);
    return this.cachedSuggestions;
  }

  async upsertNativeSchedule(input: NativeScheduleUpsertInput): Promise<NativeScheduleItem> {
    const cleanName = input.name.trim();
    if (!cleanName) {
      throw new Error("计划名称不能为空");
    }
    const rawPrompt = input.prompt.trim();
    if (!rawPrompt) {
      throw new Error("计划执行说明不能为空");
    }

    const expandedInputCwd = input.cwd?.trim() ? expandHomePath(input.cwd.trim()) : "";
    const expandedHome = expandHomePath(this.settings.homeCwd);
    const targetCwd =
      expandedInputCwd && (await pathExists(expandedInputCwd))
        ? expandedInputCwd
        : (await pathExists(expandedHome))
          ? expandedHome
          : os.homedir();

    const cadenceSpec = resolveScheduleCadenceArgs({
      cron: input.cron,
      dailyTime: input.dailyTime,
      everySec: input.everySec,
      timezone: input.timezone,
    });
    const cadenceFlags =
      cadenceSpec.mode === "cron"
        ? ["--cron", cadenceSpec.cron, "--timezone", cadenceSpec.timezone]
        : ["--every", cadenceSpec.every];

    const loginPath = await this.getLoginPath();
    const env = { ...process.env, PATH: loginPath };
    const cleanEditId = input.id?.trim();

    if (cleanEditId) {
      if (!/^[A-Za-z0-9_-]+$/.test(cleanEditId)) {
        throw new Error("无效的定时计划 ID");
      }
      const updateArgs = [
        "schedule",
        "update",
        cleanEditId,
        "--name",
        cleanName,
        "--prompt",
        rawPrompt,
        "--cwd",
        targetCwd,
        ...cadenceFlags,
      ];
      if (input.provider?.trim()) {
        updateArgs.push("--provider", input.provider.trim());
      }
      updateArgs.push("--json");

      await execCommand("paseo", updateArgs, {
        env,
        timeout: 10_000,
        maxBuffer: 256 * 1024,
      });

      if (isCrossWorkspaceSchedule(targetCwd, this.settings.homeCwd)) {
        await sanitizeCrossWorkspaceScheduleFile(cleanEditId, this.settings.homeCwd).catch(
          () => undefined,
        );
      }

      if (input.enabled !== undefined) {
        const currentList = await this.fetchNativeSchedules(true);
        const existing = currentList.find((s) => s.id === cleanEditId);
        const currentlyActive = existing ? existing.status === "active" : true;
        if (input.enabled && !currentlyActive) {
          await execCommand("paseo", ["schedule", "resume", cleanEditId], {
            env,
            timeout: 8_000,
          });
        } else if (!input.enabled && currentlyActive) {
          await execCommand("paseo", ["schedule", "pause", cleanEditId], {
            env,
            timeout: 8_000,
          });
        }
      }

      const refreshed = await this.fetchNativeSchedules(true);
      await this.broadcastSnapshot();
      const updated = refreshed.find((s) => s.id === cleanEditId);
      if (!updated) {
        throw new Error(`未找到已更新的定时计划 ${cleanEditId}`);
      }
      return updated;
    }

    const launch = await this.resolveLaunchConfig(
      input.provider?.trim() || this.settings.scoutProvider,
      this.settings.scoutModeId,
      targetCwd,
    );
    const crossWorkspace = isCrossWorkspaceSchedule(targetCwd, this.settings.homeCwd);
    const finalPrompt = buildNativeSchedulePromptWithGovernance(
      rawPrompt,
      input.governance,
      input.noiseRules,
      { isCrossWorkspace: crossWorkspace },
    );
    const cliSafePrompt = finalPrompt.startsWith("-") ? `\n${finalPrompt}` : finalPrompt;

    const createArgs = [
      "schedule",
      "create",
      "--name",
      cleanName,
      ...cadenceFlags,
      "--provider",
      launch.provider,
      ...(launch.modeId ? ["--mode", launch.modeId] : []),
      "--cwd",
      targetCwd,
      "--json",
      cliSafePrompt,
    ];

    const { stdout } = await execCommand("paseo", createArgs, {
      env,
      timeout: 10_000,
      maxBuffer: 256 * 1024,
    });

    let createdId = "";
    try {
      const parsed = JSON.parse(stdout.trim()) as Record<string, unknown>;
      createdId = String(parsed.id ?? "").trim();
    } catch {
      createdId = "";
    }

    if (createdId && crossWorkspace) {
      await sanitizeCrossWorkspaceScheduleFile(createdId, this.settings.homeCwd).catch(
        () => undefined,
      );
    }

    if (createdId && input.enabled === false) {
      await execCommand("paseo", ["schedule", "pause", createdId], {
        env,
        timeout: 8_000,
      }).catch(() => undefined);
    }

    const refreshed = await this.fetchNativeSchedules(true);
    await this.broadcastSnapshot();
    const createdItem =
      (createdId ? refreshed.find((s) => s.id === createdId) : undefined) ??
      refreshed.find((s) => s.name === cleanName);
    if (!createdItem) {
      throw new Error("创建定时计划成功，但读取最新状态失败");
    }
    return createdItem;
  }

  private async migrateLegacyScheduleTriggers(): Promise<void> {
    if (this.stopped) return;
    const state = await this.store.load();
    const legacySchedules = state.triggers.filter(
      (t) => t.kind === "schedule" && !t.onceAt,
    );
    if (legacySchedules.length === 0) return;

    const existingNative = await this.fetchNativeSchedules(true);
    const migratedTriggerIds = new Set<string>();

    for (const trg of legacySchedules) {
      try {
        const cleanName = trg.name.trim();
        const duplicate = existingNative.find(
          (ns) => ns.name.trim().toLowerCase() === cleanName.toLowerCase(),
        );
        if (!duplicate) {
          await this.upsertNativeSchedule({
            name: cleanName,
            prompt: trg.prompt,
            cwd: trg.cwd,
            dailyTime: trg.dailyTime,
            everySec: trg.pollIntervalSec,
            governance: trg.governance,
            noiseRules: trg.noiseRules,
            provider: trg.providerOverride,
            enabled: trg.enabled,
          });
        }
        migratedTriggerIds.add(trg.id);
      } catch (err) {
        console.error(`[paseo-bot] failed to migrate schedule trigger '${trg.name}':`, err);
      }
    }

    if (migratedTriggerIds.size > 0) {
      await this.store.mutate((draft) => {
        draft.triggers = draft.triggers.filter((t) => !migratedTriggerIds.has(t.id));
      });
      await this.fetchNativeSchedules(true);
      await this.broadcastSnapshot();
    }
  }

  async manageNativeSchedule(input: {
    id: string;
    action: "run_once" | "pause" | "resume" | "delete";
  }): Promise<{ ok: boolean; message: string }> {
    const cleanId = input.id.trim();
    if (!/^[A-Za-z0-9_-]+$/.test(cleanId)) {
      return { ok: false, message: "无效的定时任务 ID" };
    }
    const subcmd =
      input.action === "run_once"
        ? "run-once"
        : input.action === "pause"
          ? "pause"
          : input.action === "resume"
            ? "resume"
            : "delete";
    try {
      const loginPath = await this.getLoginPath();
      await execCommand("paseo", ["schedule", subcmd, cleanId], {
        env: { ...process.env, PATH: loginPath },
        timeout: 8_000,
        maxBuffer: 128 * 1024,
      });
      await this.fetchNativeSchedules(true);
      await this.broadcastSnapshot();
      const label =
        input.action === "run_once"
          ? "已触发立即运行"
          : input.action === "pause"
            ? "已暂停定时计划"
            : input.action === "resume"
              ? "已恢复定时计划"
              : "已删除定时计划";
      return { ok: true, message: label };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async manageWorker(input: {
    action: "stop" | "remove" | "clear_finished";
    workerId?: string;
  }): Promise<{ ok: boolean; removedCount?: number }> {
    if (input.action === "clear_finished") {
      let removedCount = 0;
      await this.store.mutate((draft) => {
        const before = draft.workers.length;
        draft.workers = draft.workers.filter(
          (w) => w.status === "running" || w.status === "permission",
        );
        removedCount = before - draft.workers.length;
      });
      await this.broadcastSnapshot();
      return { ok: true, removedCount };
    }

    const targetId = input.workerId?.trim();
    if (!targetId) return { ok: false };

    if (input.action === "remove") {
      let removed = false;
      await this.store.mutate((draft) => {
        const before = draft.workers.length;
        draft.workers = draft.workers.filter((w) => w.id !== targetId);
        removed = draft.workers.length < before;
      });
      if (removed) await this.broadcastSnapshot();
      return { ok: removed, removedCount: removed ? 1 : 0 };
    }

    // stop running worker
    const state = await this.store.load();
    const foundWorker = state.workers.find((w) => w.id === targetId);
    if (!foundWorker) return { ok: false };

    if (this.paseo) {
      await this.paseo.agents.ref(foundWorker.agentId).archive().catch(() => undefined);
    }

    const nowIso = new Date().toISOString();
    await this.store.mutate((draft) => {
      const w = draft.workers.find((item) => item.id === targetId);
      if (w) {
        w.status = "archived";
        w.updatedAt = nowIso;
      }
      for (const f of draft.feed) {
        if (f.agentId === foundWorker.agentId && f.inProgress) {
          f.inProgress = false;
        }
      }
    });
    await this.broadcastSnapshot();
    return { ok: true };
  }

  subscribeSnapshots(listener: (snapshot: ResolvedBotSnapshot) => void): () => void {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }

  subscribeSummary(listener: (summary: BotSummary) => void): () => void {
    this.summarySubscribers.add(listener);
    return () => {
      this.summarySubscribers.delete(listener);
    };
  }

  getEffectiveButlerName(state = this.store.get()): string {
    return (
      state.butlerNameOverride?.trim() ||
      this.settings.butlerName?.trim() ||
      "Paseo Bot"
    );
  }

  getEffectiveUserName(state = this.store.get()): string {
    return state.userNameOverride?.trim() || this.settings.userName?.trim() || "";
  }

  recordL1Escalation(agentId: string, escalation: RecordedL1Escalation): void {
    this.l1Escalations.set(agentId, escalation);
  }

  async syncProfilePreferencesFromMemoryText(content: string): Promise<{
    changed: boolean;
    butlerName: string;
    userName: string;
  }> {
    const parsed = parseProfilePreferenceFromMemoryNote(content);
    if (!parsed.butlerName && !parsed.userName) {
      const state = await this.store.load();
      return {
        changed: false,
        butlerName: this.getEffectiveButlerName(state),
        userName: this.getEffectiveUserName(state),
      };
    }

    let changed = false;
    const nextState = await this.store.mutate((draft) => {
      if (parsed.butlerName && draft.butlerNameOverride !== parsed.butlerName) {
        draft.butlerNameOverride = parsed.butlerName;
        changed = true;
      }
      if (parsed.userName && draft.userNameOverride !== parsed.userName) {
        draft.userNameOverride = parsed.userName;
        changed = true;
      }
    });

    if (changed) {
      await this.broadcastSnapshot();
    }
    return {
      changed,
      butlerName: this.getEffectiveButlerName(nextState),
      userName: this.getEffectiveUserName(nextState),
    };
  }

  async updateButlerProfile(input: {
    butlerName?: string;
    userName?: string;
  }): Promise<{ ok: boolean; butlerName: string; userName: string }> {
    const nextState = await this.store.mutate((draft) => {
      if (input.butlerName !== undefined) {
        const clean = input.butlerName.trim();
        draft.butlerNameOverride = clean.length > 0 ? clean : null;
      }
      if (input.userName !== undefined) {
        const clean = input.userName.trim();
        draft.userNameOverride = clean.length > 0 ? clean : null;
      }
    });
    await this.broadcastSnapshot();
    return {
      ok: true,
      butlerName: this.getEffectiveButlerName(nextState),
      userName: this.getEffectiveUserName(nextState),
    };
  }

  async markMessagesRead(upToMessageId?: string): Promise<{
    ok: boolean;
    markedCount: number;
  }> {
    let markedCount = 0;
    const cleanUpTo = upToMessageId?.trim();
    await this.store.mutate((draft) => {
      let stopReached = false;
      for (const m of draft.messages) {
        if (!stopReached && m.unread) {
          m.unread = false;
          markedCount += 1;
        }
        if (cleanUpTo && m.id === cleanUpTo) {
          stopReached = true;
        }
      }
      if (!cleanUpTo) {
        for (const f of draft.feed) {
          if (f.unread) f.unread = false;
        }
      }
    });
    if (markedCount > 0 || !cleanUpTo) {
      await this.broadcastSnapshot();
    }
    return { ok: true, markedCount };
  }

  /**
   * Reverse-paginated history loader (T-028):
   * Fetches up to `limit` messages strictly older than `beforeId` (or the latest `limit` messages if omitted),
   * returned in ascending chronological order for direct prepending in the conversation stream.
   */
  async listChatMessages(input?: Partial<ListChatMessagesInput>): Promise<ListChatMessagesOutput> {
    const state = await this.store.load();
    const all = state.messages;
    const totalCount = all.length;
    const limit = Math.min(50, Math.max(1, Math.floor(input?.limit ?? 20)));
    const cleanBeforeId = input?.beforeId?.trim();

    let endIdx = totalCount;
    if (cleanBeforeId) {
      const foundIdx = all.findIndex((m) => m.id === cleanBeforeId);
      if (foundIdx === -1) {
        return { messages: [], hasMore: false, totalCount };
      }
      endIdx = foundIdx;
    }

    if (endIdx <= 0) {
      return { messages: [], hasMore: false, totalCount };
    }

    const startIdx = Math.max(0, endIdx - limit);
    const page = all.slice(startIdx, endIdx).map((m) => {
      if (m.details && m.details.length > 2500) {
        return {
          ...m,
          details: `${m.details.slice(0, 2500)}\n\n…（历史长明细已折叠省略）`,
        };
      }
      return m;
    });

    return {
      messages: page,
      hasMore: startIdx > 0,
      totalCount,
      oldestId: page[0]?.id,
    };
  }

  private countUnreadItems(state: import("./storage.ts").PersistedBotState): number {
    if (state.messages.length > 0) {
      let count = 0;
      for (const m of state.messages) {
        if (m.unread && m.role !== "user") count += 1;
      }
      return count;
    }
    let count = 0;
    for (const f of state.feed) {
      if (f.unread && f.level !== "silent") count += 1;
    }
    return count;
  }

  computeBeaconState(
    state: import("./storage.ts").PersistedBotState,
    nowMs = Date.now(),
  ): BeaconState {
    const unreadCount = this.countUnreadItems(state);
    let pendingApprovalCount = 0;
    for (const a of state.approvals) {
      if (a.status === "pending") pendingApprovalCount += 1;
    }
    let permissionWorkers = 0;
    let runningCount = 0;
    for (const w of state.workers) {
      if (w.status === "permission") permissionWorkers += 1;
      if (w.status === "running") runningCount += 1;
    }
    let thinkingAcks = 0;
    let unreadErrors = 0;
    for (const m of state.messages) {
      if (m.kind === "ack" && m.status === "thinking") thinkingAcks += 1;
      if (m.status === "error" && m.unread) unreadErrors += 1;
    }
    const effectivePending = Math.max(pendingApprovalCount, permissionWorkers);
    const effectiveRunning = Math.max(runningCount, thinkingAcks);
    return resolveBeaconState({
      pendingApprovalCount: effectivePending,
      errorCount: unreadErrors,
      unreadCount,
      runningCount: effectiveRunning,
      updatedAt: new Date(nowMs).toISOString(),
    });
  }

  async getSummary(): Promise<BotSummary> {
    const state = await this.store.load();
    const unreadCount = this.countUnreadItems(state);
    let pendingApprovalCount = 0;
    for (const a of state.approvals) {
      if (a.status === "pending") pendingApprovalCount += 1;
    }
    let runningWorkerCount = 0;
    for (const w of state.workers) {
      if (w.status === "running" || w.status === "permission") runningWorkerCount += 1;
    }
    const beacon = this.computeBeaconState(state);
    return {
      globalPaused: this.settings.globalPaused,
      unreadCount,
      pendingApprovalCount,
      runningWorkerCount,
      beacon,
    };
  }

  private async reloadSettings(
    settingsHandle: PluginSettings<typeof BotSettingsSchema>,
  ): Promise<void> {
    try {
      const current = await settingsHandle.read();
      if (current.status === "ready") {
        this.settings = { ...DEFAULT_BOT_SETTINGS, ...current.values };
      }
    } catch {
      this.settings = DEFAULT_BOT_SETTINGS;
    }
  }

  async getSnapshot(opts?: { includeMemory?: boolean }): Promise<ResolvedBotSnapshot> {
    const now = Date.now();
    const [state, memoryContent] = await Promise.all([
      this.store.load(),
      opts?.includeMemory === false
        ? Promise.resolve("")
        : this.store.readMemory(this.settings.memoryFilePath),
    ]);

    const unreadCount = this.countUnreadItems(state);
    let pendingApprovalCount = 0;
    for (const a of state.approvals) {
      if (a.status === "pending") pendingApprovalCount += 1;
    }
    let runningWorkerCount = 0;
    for (const w of state.workers) {
      if (w.status === "running" || w.status === "permission") runningWorkerCount += 1;
    }
    let totalSilentChecks = 0;
    for (const t of state.triggers) {
      totalSilentChecks += t.silentCount || 0;
    }

    // Stale-while-revalidate: never block UI snapshot reads on CLI subprocesses or agent RPCs
    if (runningWorkerCount > 0 && now - this.lastWorkerReconcileAt >= 10_000) {
      void this.reconcileWorkersWithPaseo(false);
    }
    if (this.cachedNativeSchedulesAt === 0 || now - this.cachedNativeSchedulesAt >= 30_000) {
      void this.refreshNativeSchedulesInBackground(false);
    }
    if (
      this.paseo &&
      (this.cachedWorkspaceDirsAt === 0 || now - this.cachedWorkspaceDirsAt >= 30_000)
    ) {
      void this.refreshWorkspaceDirsInBackground(false);
    }

    const butlerName = this.getEffectiveButlerName(state);
    const userName = this.getEffectiveUserName(state);
    const l1Plan = resolveTierProviderChain("L1", this.settings, this.cachedProviders);
    const l2Plan = resolveTierProviderChain("L2", this.settings, this.cachedProviders);
    const l3Plan = resolveTierProviderChain("L3", this.settings, this.cachedProviders);

    const SNAPSHOT_INITIAL_MESSAGE_LIMIT = 20;
    const totalMessageCount = state.messages.length;
    const hasMoreMessages = totalMessageCount > SNAPSHOT_INITIAL_MESSAGE_LIMIT;
    const rawSlice =
      totalMessageCount > 0
        ? state.messages.slice(-SNAPSHOT_INITIAL_MESSAGE_LIMIT)
        : buildOnboardingMessages({ butlerName, userName });
    const untrimmedTailStart = Math.max(0, rawSlice.length - 10);
    const visibleMessages = rawSlice.map((m, idx) => {
      if (idx < untrimmedTailStart && m.details && m.details.length > 2500) {
        return {
          ...m,
          details: `${m.details.slice(0, 2500)}\n\n…（历史长明细已折叠省略）`,
        };
      }
      return m;
    });

    const pendingApprovals = state.approvals.filter((a) => a.status === "pending");
    const resolvedApprovals = state.approvals.filter((a) => a.status !== "pending");
    const keptApprovalIds = new Set<string>([
      ...pendingApprovals.map((a) => a.id),
      ...resolvedApprovals
        .slice(0, Math.max(0, 15 - pendingApprovals.length))
        .map((a) => a.id),
    ]);
    const snapshotApprovals = state.approvals.filter((a) => keptApprovalIds.has(a.id));

    const activeWorkers = state.workers.filter(
      (w) => w.status === "running" || w.status === "permission",
    );
    const finishedWorkers = state.workers.filter(
      (w) => w.status !== "running" && w.status !== "permission",
    );
    const keptWorkerIds = new Set<string>([
      ...activeWorkers.map((w) => w.id),
      ...finishedWorkers
        .slice(0, Math.max(0, 15 - activeWorkers.length))
        .map((w) => w.id),
    ]);
    const snapshotWorkers = state.workers.filter((w) => keptWorkerIds.has(w.id));

    return {
      chiefAgentId: state.chiefAgentId,
      chiefWorkspaceId: state.chiefWorkspaceId,
      generalAgentId: state.generalAgentId,
      webhookBaseUrl: this.getWebhookBaseUrl(),
      hourlyWakesUsed: this.store.countRecentWakes(now),
      hourlyWakeLimit: this.settings.hourlyWakeLimit,
      globalPaused: this.settings.globalPaused,
      unreadCount,
      pendingApprovalCount,
      runningWorkerCount,
      totalSilentChecks,
      triggers: state.triggers,
      sensors: state.sensors,
      nativeSchedules: this.cachedNativeSchedules,
      feed: [],
      approvals: snapshotApprovals,
      workers: snapshotWorkers,
      routineSuggestions: this.getMemoizedSuggestions(state),
      knownWorkspaces: this.buildKnownWorkspaces(state),
      memoryContent,
      memoryPath: this.settings.memoryFilePath,
      butlerName,
      userName,
      messages: visibleMessages,
      hasMoreMessages,
      totalMessageCount,
      routingTelemetry: state.routingTelemetry,
      tierModels: {
        l1: l1Plan.chosenProvider,
        l2: l2Plan.chosenProvider,
        l3: l3Plan.chosenProvider,
      },
      beacon: this.computeBeaconState(state, now),
    };
  }

  async broadcastSnapshot(): Promise<void> {
    if ((this.subscribers.size === 0 && this.summarySubscribers.size === 0) || this.stopped) return;

    if (this.summarySubscribers.size > 0) {
      const nextBeacon = this.computeBeaconState(this.store.get());
      this.beaconDebouncer.schedule(nextBeacon);
    }

    if (this.subscribers.size === 0) return;
    if (this.broadcastTimer) return;
    this.broadcastTimer = setTimeout(() => {
      this.broadcastTimer = null;
      if (this.subscribers.size === 0 || this.stopped) return;
      void this.getSnapshot()
        .then((snapshot) => {
          for (const listener of this.subscribers) {
            try {
              listener(snapshot);
            } catch {
              // Ignore broken listener
            }
          }
        })
        .catch(() => undefined);
    }, 120);
    this.broadcastTimer.unref?.();
  }

  async reconcileRuntime(): Promise<void> {
    await this.syncFileWatchers();
    await this.syncWebhookServer();
  }

  private closeAllWatchers(): void {
    for (const active of this.fileWatchers.values()) {
      if (active.timer) clearTimeout(active.timer);
      try {
        active.watcher.close();
      } catch {
        // Ignore
      }
    }
    this.fileWatchers.clear();
  }

  private async syncFileWatchers(): Promise<void> {
    if (this.stopped || this.settings.globalPaused) {
      this.closeAllWatchers();
      return;
    }

    const state = this.store.get();
    const desired = new Map<string, TriggerSpec>();
    for (const t of state.triggers) {
      if (t.enabled && t.kind === "file_watch" && t.watchPath?.trim()) {
        desired.set(t.id, t);
      }
    }

    for (const [id, active] of this.fileWatchers.entries()) {
      const spec = desired.get(id);
      const ignoreKey = spec ? spec.ignorePatterns.join("|") : "";
      if (
        !spec ||
        path.resolve(expandHomePath(spec.watchPath ?? "")) !== active.watchPath ||
        spec.debounceMs !== active.debounceMs ||
        ignoreKey !== active.ignoreKey ||
        (spec.matchRegex ?? "") !== active.matchRegex
      ) {
        if (active.timer) clearTimeout(active.timer);
        try {
          active.watcher.close();
        } catch {
          // Ignore
        }
        this.fileWatchers.delete(id);
      }
    }

    for (const [id, spec] of desired.entries()) {
      if (this.fileWatchers.has(id)) continue;
      const resolvedPath = path.resolve(expandHomePath(spec.watchPath!));
      if (!(await pathExists(resolvedPath))) continue;
      if (this.stopped || this.fileWatchers.has(id)) continue;

      try {
        const compiledRegex = this.compileRegex(spec.matchRegex);
        const pendingFiles = new Set<string>();
        const watcher = fsSync.watch(
          resolvedPath,
          { recursive: process.platform === "darwin" || process.platform === "win32" },
          (_eventType, filename) => {
            const rel = filename ? String(filename) : path.basename(resolvedPath);
            if (shouldIgnoreWatchPath(rel, spec.ignorePatterns)) return;
            const fullTarget = path.resolve(resolvedPath, rel);
            if (this.store.isSelfWritten(fullTarget)) return;
            if (compiledRegex && !compiledRegex.test(rel) && !compiledRegex.test(fullTarget)) {
              return;
            }
            if (pendingFiles.size < MAX_PENDING_WATCH_FILES) {
              pendingFiles.add(rel);
            }
            const entry = this.fileWatchers.get(id);
            if (!entry) return;
            if (entry.timer) clearTimeout(entry.timer);
            entry.timer = setTimeout(() => {
              void this.flushFileWatcher(id);
            }, spec.debounceMs);
          },
        );
        watcher.on("error", (err) => {
          console.error(`[paseo-bot] file watcher error (${spec.name}):`, err);
        });
        this.fileWatchers.set(id, {
          watchPath: resolvedPath,
          debounceMs: spec.debounceMs,
          ignoreKey: spec.ignorePatterns.join("|"),
          matchRegex: spec.matchRegex ?? "",
          compiledRegex,
          watcher,
          timer: null,
          pendingFiles,
          lastStatSignature: "",
        });
      } catch (err) {
        console.error(`[paseo-bot] failed to watch ${resolvedPath}:`, err);
      }
    }
  }

  private async flushFileWatcher(triggerId: string): Promise<void> {
    const entry = this.fileWatchers.get(triggerId);
    if (!entry || entry.pendingFiles.size === 0) return;
    const files = [...entry.pendingFiles].slice(0, MAX_PENDING_WATCH_FILES);
    entry.pendingFiles.clear();
    entry.timer = null;

    // Build a stat signature in parallel to deduplicate duplicate OS watcher notifications
    const sigParts = await Promise.all(
      files.map(async (rel) => {
        const full = path.resolve(entry.watchPath, rel);
        try {
          const st = await fs.stat(full);
          return `${rel}:${st.size}:${Math.floor(st.mtimeMs)}`;
        } catch {
          return `${rel}:deleted`;
        }
      }),
    );
    const signature = sigParts.sort().join("|");
    if (signature && signature === entry.lastStatSignature) {
      await this.store.mutateDeferred((draft) => {
        draft.routingTelemetry.l0Hits += 1;
      }, 15_000);
      return;
    }
    entry.lastStatSignature = signature;

    await this.dispatchTrigger(triggerId, {
      reason: "file_watch",
      detail: `Changed files under ${entry.watchPath}:\n${files.map((f) => `- ${f}`).join("\n")}`,
    });
  }

  private async closeWebhookServer(): Promise<void> {
    if (!this.webhookServer) return;
    const srv = this.webhookServer;
    this.webhookServer = null;
    this.activeWebhookPort = null;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
      srv.closeIdleConnections?.();
      srv.closeAllConnections?.();
    });
  }

  private async syncWebhookServer(): Promise<void> {
    if (this.stopped || (!this.settings.webhookEnabled && !this.settings.channelBridgeEnabled)) {
      await this.closeWebhookServer();
      return;
    }
    if (this.webhookServer && this.activeWebhookPort === this.settings.webhookPort) {
      return;
    }
    await this.closeWebhookServer();

    const port = this.settings.webhookPort;
    const server = http.createServer((req, res) => {
      void this.handleWebhookHttp(req, res).catch((err) => {
        console.error("[paseo-bot] webhook request error:", err);
        if (!res.headersSent) {
          res.statusCode = 500;
          res.setHeader("content-type", "application/json; charset=utf-8");
          res.end(JSON.stringify({ ok: false, error: "Internal webhook error" }));
        } else if (!res.writableEnded) {
          res.end();
        }
      });
    });
    server.keepAliveTimeout = 5_000;
    server.headersTimeout = 10_000;

    await new Promise<void>((resolve) => {
      server.once("error", (err) => {
        console.error(`[paseo-bot] webhook server port ${port} failed:`, err);
        this.webhookServer = null;
        this.activeWebhookPort = null;
        resolve();
      });
      server.listen(port, "127.0.0.1", () => {
        this.webhookServer = server;
        this.activeWebhookPort = port;
        resolve();
      });
    });
  }

  private async handleWebhookHttp(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const sendJson = (code: number, payload: unknown) => {
      if (res.headersSent) return;
      res.statusCode = code;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(JSON.stringify(payload));
    };

    const rawUrl = req.url ?? "/";
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl, "http://127.0.0.1");
    } catch {
      sendJson(400, { ok: false, error: "Invalid request URL" });
      return;
    }
    if (parsedUrl.pathname === "/health") {
      sendJson(200, { ok: true, plugin: "paseo-bot", paused: this.settings.globalPaused });
      return;
    }

    // T-046 / ADR-015: Public 24h Magic Approval Link routes (/a/:token & /a/:token/decide)
    if (parsedUrl.pathname.startsWith("/a/")) {
      const sendHtml = (code: number, html: string) => {
        if (res.headersSent) return;
        res.statusCode = code;
        res.setHeader("content-type", "text/html; charset=utf-8");
        res.setHeader("cache-control", "no-store, no-cache, must-revalidate");
        res.setHeader("x-content-type-options", "nosniff");
        res.setHeader("x-frame-options", "DENY");
        res.setHeader("referrer-policy", "no-referrer");
        res.end(html);
      };

      const cfIp = typeof req.headers["cf-connecting-ip"] === "string" ? req.headers["cf-connecting-ip"].trim() : "";
      const xff = typeof req.headers["x-forwarded-for"] === "string"
        ? req.headers["x-forwarded-for"].split(",")[0]?.trim() ?? ""
        : "";
      const clientIp = cfIp || xff || req.socket?.remoteAddress || "unknown";
      const rate = this.approvalRateLimiter.allow(clientIp);
      if (!rate.allowed) {
        if (rate.retryAfterSec) res.setHeader("retry-after", String(rate.retryAfterSec));
        sendJson(429, { ok: false, error: "Too many requests, please retry shortly." });
        return;
      }

      const method = (req.method ?? "GET").toUpperCase();
      const getMatch = /^\/a\/([A-Za-z0-9_-]{20,128})\/?$/.exec(parsedUrl.pathname);
      if (getMatch && method === "GET") {
        // Strictly read-only GET: never mutates approval/link state
        const token = getMatch[1];
        const rec = await this.approvalLinks.getByToken(token);
        if (!rec) {
          sendHtml(404, renderApprovalNotFoundHtml());
          return;
        }
        if (rec.status === "superseded" || (rec.status === "pending" && this.approvalLinks.isExpired(rec))) {
          sendHtml(410, renderApprovalExpiredHtml(rec));
          return;
        }
        if (rec.status !== "pending") {
          sendHtml(200, renderApprovalAlreadyDecidedHtml(rec));
          return;
        }
        const nonce = this.approvalLinks.issueNonce(token);
        sendHtml(200, renderApprovalPendingHtml(rec, nonce, this.approvalLinkNowProvider()));
        return;
      }

      const postMatch = /^\/a\/([A-Za-z0-9_-]{20,128})\/decide\/?$/.exec(parsedUrl.pathname);
      if (postMatch && method === "POST") {
        const token = postMatch[1];
        const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
        if (!contentType.includes("application/json")) {
          sendJson(415, { ok: false, error: "Content-Type must be application/json" });
          return;
        }

        const maxDecideBytes = 32 * 1024;
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        for await (const chunk of req) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.length;
          if (totalBytes > maxDecideBytes) {
            res.setHeader("connection", "close");
            sendJson(413, { ok: false, error: "Payload too large" });
            req.resume();
            return;
          }
          chunks.push(buf);
        }

        let body: Record<string, unknown>;
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            sendJson(400, { ok: false, error: "Invalid JSON payload" });
            return;
          }
          body = parsed as Record<string, unknown>;
        } catch {
          sendJson(400, { ok: false, error: "Invalid JSON payload" });
          return;
        }

        const nonce = typeof body.nonce === "string" ? body.nonce.trim() : "";
        if (!this.approvalLinks.verifyAndConsumeNonce(token, nonce)) {
          sendJson(403, { ok: false, error: "Invalid or expired page nonce. Please refresh the page." });
          return;
        }

        const rawAction = typeof body.action === "string" ? body.action.trim().toLowerCase() : "";
        if (rawAction !== "approve" && rawAction !== "reject" && rawAction !== "choose") {
          sendJson(400, { ok: false, error: "action must be approve, reject, or choose" });
          return;
        }
        const optionId = typeof body.optionId === "string" ? body.optionId.trim() : undefined;
        const note = typeof body.note === "string" ? body.note.trim().slice(0, 500) : "";

        const preRec = await this.approvalLinks.getByToken(token);
        const chosenOpt =
          rawAction === "choose" && preRec
            ? preRec.options.find((o) => o.id.toLowerCase() === (optionId ?? "").toLowerCase())
            : undefined;
        const decisionText =
          rawAction === "approve"
            ? "批准执行"
            : rawAction === "reject"
              ? "已驳回 / 取消"
              : chosenOpt
                ? `选择 ${chosenOpt.label}`
                : optionId
                  ? `选${optionId}`
                  : "已选择方案";

        const claim = await this.approvalLinks.tryClaimDecision(token, {
          action: rawAction,
          optionId,
          decisionText,
          note: note || undefined,
        });
        if (!claim.ok) {
          if (claim.reason === "not_found") {
            sendJson(404, { ok: false, error: "Approval link not found" });
          } else if (claim.reason === "expired" || claim.reason === "superseded") {
            sendJson(410, {
              ok: false,
              error: "该审批链接已过期，请在外部聊天通道或 Paseo Bot 对话流中引用原消息回复「重新生成链接」。",
            });
          } else {
            sendJson(409, {
              ok: false,
              error: `该审批已完成处理（结果：${claim.record?.decisionText || "已处理"}），无需重复提交。`,
            });
          }
          return;
        }

        const rec = claim.record;
        const state = await this.store.load();
        const butlerName = this.getEffectiveButlerName(state);
        const ackCtx = {
          originChannel: "magic_link",
          butlerName,
          emitOutbound: true,
        };

        // Dispatch decision downstream based on kind
        if (rec.kind === "approval" && rec.approvalId) {
          const decisionVal = rawAction === "reject" ? "rejected" : "approved";
          const noteLine = note
            ? `Via magic_link (${decisionText}) · 批示：${note}`
            : `Via magic_link (${decisionText})`;
          const resolveRes = await this.resolveApproval({
            id: rec.approvalId,
            decision: decisionVal,
            note: noteLine,
          });
          this.bridge.consumeDecisionCallback(rec.itemId);
          this.bridge.consumeApprovalShortCode(rec.approvalId);
          if (rec.agentId && this.paseo && !resolveRes.executionAgentId) {
            const instruction =
              decisionVal === "approved"
                ? `[来自临时审批链接的老板确认]\n老板已确认「${rec.title}」（${decisionText}）${note ? `\n补充批示：${note}` : ""}\n请继续执行。`
                : `[来自临时审批链接的老板驳回]\n老板已拒绝/取消「${rec.title}」${note ? `\n补充批示：${note}` : ""}\n请停止该操作。`;
            await this.paseo.agents.ref(rec.agentId).send(instruction).catch(() => undefined);
          }
          const ackText =
            decisionVal === "approved"
              ? `已通过审批链接确认「${rec.title}」（${decisionText}）${note ? `，批示：${note}` : ""}，正在继续执行。`
              : `已通过审批链接取消「${rec.title}」${note ? `，备注：${note}` : ""}。`;
          await this.emitDecisionReplyAck(
            ackText,
            {
              ...ackCtx,
              approvalId: rec.approvalId,
              workerNextStatus: decisionVal === "approved" ? "running" : "completed",
            },
            rec.agentId,
          );
          sendJson(200, { ok: true, status: rec.status, message: ackText });
          return;
        }

        if (rec.kind === "decision" && rec.agentId) {
          const directive =
            rawAction === "reject"
              ? `取消/中止当前方案${note ? `（补充批示：${note}）` : ""}`
              : `${decisionText}${note ? `（补充批示：${note}）` : ""}`;
          const forwarded = await this.forwardDecisionToDownstream(
            rec.itemId,
            rec.agentId,
            rec.title,
            directive,
            ackCtx,
          );
          sendJson(200, { ok: true, status: rec.status, message: forwarded.replyText });
          return;
        }

        if (rec.kind === "permission" && rec.agentId) {
          this.bridge.consumeDecisionCallback(rec.itemId);
          const instruction =
            rawAction === "reject"
              ? `[来自临时审批链接的老板拒绝]\n老板已取消「${rec.title}」的权限请求${note ? `\n备注：${note}` : ""}，请停止该操作。`
              : `[来自临时审批链接的老板授权]\n老板已放行「${rec.title}」${note ? `\n批示：${note}` : ""}，请继续推进。`;
          if (this.paseo) {
            await this.paseo.agents.ref(rec.agentId).send(instruction).catch(() => undefined);
          }
          const ackText =
            rawAction === "reject"
              ? `已通过审批链接拒绝「${rec.title}」。`
              : `已通过审批链接放行「${rec.title}」，下游正在继续执行。`;
          await this.emitDecisionReplyAck(
            ackText,
            {
              ...ackCtx,
              workerNextStatus: rawAction === "reject" ? "completed" : "running",
            },
            rec.agentId,
          );
          sendJson(200, { ok: true, status: rec.status, message: ackText });
          return;
        }

        sendJson(200, { ok: true, status: rec.status, message: `已记录决策：${decisionText}` });
        return;
      }

      sendHtml(404, renderApprovalNotFoundHtml());
      return;
    }

    if (parsedUrl.pathname === "/api/approval" && (req.method ?? "POST").toUpperCase() === "POST") {
      if (
        !verifyBearerToken(
          typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
          this.settings.channelBridgeInboundToken,
        )
      ) {
        sendJson(401, { ok: false, error: "Unauthorized" });
        return;
      }

      const maxApprovalBytes = 256 * 1024;
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > maxApprovalBytes) {
          res.setHeader("connection", "close");
          sendJson(413, { ok: false, error: "Payload exceeds maximum allowed size" });
          req.resume();
          return;
        }
        chunks.push(buf);
      }

      let body: Record<string, unknown>;
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          sendJson(400, { ok: false, error: "Request body must be a JSON object" });
          return;
        }
        body = parsed as Record<string, unknown>;
      } catch {
        sendJson(400, { ok: false, error: "Invalid JSON body" });
        return;
      }

      const title = typeof body.title === "string" ? body.title.trim() : "";
      const summary = typeof body.summary === "string" ? body.summary.trim() : "";
      if (!title || !summary) {
        sendJson(400, { ok: false, error: "title and summary are required" });
        return;
      }

      const rawRisk = typeof body.riskLevel === "string" ? body.riskLevel.trim().toLowerCase() : "";
      const riskLevel: ApprovalRisk =
        rawRisk === "low" || rawRisk === "medium" || rawRisk === "high" ? rawRisk : "high";

      const result = await this.createExternalApproval({
        title,
        summary,
        riskLevel,
        bypassQuietHours:
          typeof body.bypassQuietHours === "boolean" ? body.bypassQuietHours : undefined,
        targetAgentId:
          typeof body.targetAgentId === "string" ? body.targetAgentId.trim() : undefined,
        cwd: typeof body.cwd === "string" ? body.cwd.trim() : undefined,
        suggestedAction:
          typeof body.suggestedAction === "string" ? body.suggestedAction.trim() : undefined,
      });
      sendJson(201, result);
      return;
    }

    if (parsedUrl.pathname === "/inbound" && (req.method ?? "POST").toUpperCase() === "POST") {
      if (
        !this.settings.channelBridgeEnabled ||
        !verifyBearerToken(
          typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
          this.settings.channelBridgeInboundToken,
        )
      ) {
        sendJson(401, { ok: false, error: "Unauthorized" });
        return;
      }

      const maxInboundBytes = 46 * 1024 * 1024;
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > maxInboundBytes) {
          res.setHeader("connection", "close");
          sendJson(413, { ok: false, error: "Payload exceeds maximum allowed size" });
          req.resume();
          return;
        }
        chunks.push(buf);
      }

      let body: Record<string, unknown>;
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          sendJson(400, { ok: false, error: "Request body must be a JSON object" });
          return;
        }
        body = parsed as Record<string, unknown>;
      } catch {
        sendJson(400, { ok: false, error: "Invalid JSON body" });
        return;
      }

      const channel = typeof body.channel === "string" ? body.channel.trim() : "";
      if (!channel) {
        sendJson(400, { ok: false, error: "channel is required" });
        return;
      }
      const imgCheck = validateInboundImages(body.images);
      if (!imgCheck.ok) {
        sendJson(imgCheck.statusCode, { ok: false, error: imgCheck.error });
        return;
      }
      const text = typeof body.text === "string" ? body.text : "";
      if (!text.trim() && imgCheck.images.length === 0) {
        sendJson(400, { ok: false, error: "text or at least one image is required" });
        return;
      }

      const result = await this.handleInboundChannelMessage({
        channel,
        senderId: typeof body.senderId === "string" ? body.senderId : undefined,
        senderName: typeof body.senderName === "string" ? body.senderName : undefined,
        externalMessageId:
          typeof body.externalMessageId === "string" ? body.externalMessageId : undefined,
        replyToExternalId:
          typeof body.replyToExternalId === "string" ? body.replyToExternalId : undefined,
        text,
        images: imgCheck.images.length > 0 ? (imgCheck.images as InboundChannelMessageInput["images"]) : undefined,
      });
      sendJson(202, result);
      return;
    }

    if (parsedUrl.pathname === "/tidy" && (req.method ?? "POST").toUpperCase() === "POST") {
      const secret = this.settings.webhookSecret.trim();
      if (secret) {
        const headerSecret =
          String(req.headers["x-paseo-bot-secret"] ?? "").trim() ||
          String(req.headers.authorization ?? "")
            .replace(/^Bearer\s+/i, "")
            .trim();
        const expectedBuf = Buffer.from(secret, "utf8");
        const actualBuf = Buffer.from(headerSecret, "utf8");
        if (
          expectedBuf.length !== actualBuf.length ||
          !crypto.timingSafeEqual(expectedBuf, actualBuf)
        ) {
          sendJson(401, { ok: false, error: "Invalid webhook secret" });
          return;
        }
      }
      const modeParam = parsedUrl.searchParams.get("mode") === "apply" ? "apply" : "preview";
      const result = await this.tidySessions({ mode: modeParam });
      sendJson(result.ok ? 200 : 503, result);
      return;
    }

    const match = /^\/hook\/([A-Za-z0-9_-]+)$/.exec(parsedUrl.pathname);
    if (!match) {
      sendJson(404, { ok: false, error: "Route not found. Use POST /hook/<webhookKey>" });
      return;
    }
    const webhookKey = match[1];

    const secret = this.settings.webhookSecret.trim();
    if (secret) {
      const headerSecret =
        String(req.headers["x-paseo-bot-secret"] ?? "").trim() ||
        String(req.headers.authorization ?? "")
          .replace(/^Bearer\s+/i, "")
          .trim();
      const expectedBuf = Buffer.from(secret, "utf8");
      const actualBuf = Buffer.from(headerSecret, "utf8");
      if (
        expectedBuf.length !== actualBuf.length ||
        !crypto.timingSafeEqual(expectedBuf, actualBuf)
      ) {
        sendJson(401, { ok: false, error: "Invalid webhook secret" });
        return;
      }
    }

    if (this.settings.globalPaused) {
      sendJson(503, { ok: false, error: "Paseo Bot triggers are currently paused" });
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > 256 * 1024) {
        res.setHeader("connection", "close");
        sendJson(413, { ok: false, error: "Payload exceeds 256 KiB limit" });
        req.resume();
        return;
      }
      chunks.push(buf);
    }
    const bodyText = Buffer.concat(chunks).toString("utf8").trim();
    const querySummary = parsedUrl.search ? `Query: ${parsedUrl.search}` : "";
    const detail = [bodyText, querySummary].filter(Boolean).join("\n") || "(empty webhook ping)";

    const trigger = this.store
      .get()
      .triggers.find(
        (t) => t.enabled && t.kind === "webhook" && t.webhookKey === webhookKey,
      );
    if (!trigger) {
      sendJson(404, { ok: false, error: `No active webhook trigger for key '${webhookKey}'` });
      return;
    }

    const matchRe = this.compileRegex(trigger.matchRegex);
    if (matchRe && !matchRe.test(detail)) {
      await this.store.mutateDeferred((draft) => {
        draft.routingTelemetry.l0Hits += 1;
      }, 15_000);
      sendJson(200, { ok: true, filtered: true, reason: "Did not match regex" });
      return;
    }

    void this.dispatchTrigger(trigger.id, {
      reason: "webhook",
      detail: `Inbound HTTP ${req.method ?? "POST"} /hook/${webhookKey}:\n${detail.slice(0, 6000)}`,
    });

    sendJson(202, { ok: true, queued: true, triggerId: trigger.id, name: trigger.name });
  }

  private async tickScheduler(): Promise<void> {
    if (this.stopped || this.settings.globalPaused || this.schedulerTickInFlight) return;
    this.schedulerTickInFlight = true;
    try {
      const state = this.store.get();
      const now = Date.now();
      const nowDate = new Date(now);
      const triggers = [...state.triggers];

      for (const trigger of triggers) {
        if (
          !trigger.enabled ||
          this.inFlightTriggers.has(trigger.id) ||
          this.pollingTriggers.has(trigger.id)
        ) {
          continue;
        }

        if (trigger.kind === "poll_command" && trigger.pollCommand?.trim()) {
          const lastCheck = trigger.lastCheckedAt ? Date.parse(trigger.lastCheckedAt) : 0;
          if (!lastCheck || now - lastCheck >= trigger.pollIntervalSec * 1000) {
            void this.evaluatePollTrigger(trigger).catch((err) => {
              console.error(`[paseo-bot] poll trigger error (${trigger.name}):`, err);
            });
          }
          continue;
        }

        if (trigger.kind === "schedule" || trigger.kind === "self_wake") {
          if (trigger.onceAt) {
            const dueAt = Date.parse(trigger.onceAt);
            if (Number.isFinite(dueAt) && now >= dueAt) {
              await this.store.mutate((draft) => {
                const target = draft.triggers.find((t) => t.id === trigger.id);
                if (target) target.enabled = false;
              });
              await this.broadcastSnapshot();
              void this.dispatchTrigger(trigger.id, {
                reason: trigger.kind,
                detail: `One-shot ${trigger.kind} reached scheduled time ${trigger.onceAt}.`,
                manual: true,
              });
            }
            continue;
          }

          if (trigger.dailyTime?.trim()) {
            const hhmm = formatLocalHHMM(nowDate);
            const today = formatLocalDate(nowDate);
            if (hhmm >= trigger.dailyTime.trim() && trigger.lastDailyRunDate !== today) {
              await this.store.mutate((draft) => {
                const target = draft.triggers.find((t) => t.id === trigger.id);
                if (target) target.lastDailyRunDate = today;
              });
              void this.dispatchTrigger(trigger.id, {
                reason: "daily_schedule",
                detail: `Scheduled daily run for ${trigger.dailyTime} (${today}, current local time ${hhmm}).`,
              });
            }
            continue;
          }

          const lastRun = trigger.lastTriggeredAt ? Date.parse(trigger.lastTriggeredAt) : 0;
          if (!lastRun || now - lastRun >= trigger.pollIntervalSec * 1000) {
            void this.dispatchTrigger(trigger.id, {
              reason: trigger.kind,
              detail: `Periodic ${trigger.kind} interval (${trigger.pollIntervalSec}s) elapsed.`,
            });
          }
        }
      }

      // Poll enabled built-in event sensors (Gmail / QQ Email) via L0->L1 silent funnel
      const sensors = [...state.sensors];
      for (const sensor of sensors) {
        if (!sensor.enabled || this.pollingSensors.has(sensor.id)) continue;
        const lastCheck = sensor.lastCheckedAt ? Date.parse(sensor.lastCheckedAt) : 0;
        if (!lastCheck || now - lastCheck >= sensor.pollIntervalSec * 1000) {
          void this.evaluateEventSensor(sensor.id).catch((err) => {
            console.error(`[paseo-bot] event sensor poll error (${sensor.id}):`, err);
          });
        }
      }

      // Flush quiet-hours buffered outbound digest once quiet hours end
      void this.bridge.flushQuietDigestIfReady().catch(() => undefined);
    } finally {
      this.schedulerTickInFlight = false;
    }
  }

  private async executePollTarget(target: string, cwd: string): Promise<string> {
    const trimmed = target.trim();
    const makeTimeout = (ms: number) => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), ms);
      timer.unref?.();
      return { signal: ctrl.signal, clear: () => clearTimeout(timer) };
    };

    if (/^https?:\/\//i.test(trimmed)) {
      const t = makeTimeout(15_000);
      try {
        const response = await fetch(trimmed, { signal: t.signal });
        let text = "";
        if (response.body) {
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let bytesRead = 0;
          try {
            while (bytesRead < MAX_POLL_HTTP_BYTES) {
              const { value, done } = await reader.read();
              if (done) break;
              if (value && value.byteLength > 0) {
                const remaining = MAX_POLL_HTTP_BYTES - bytesRead;
                const slice =
                  value.byteLength > remaining ? value.subarray(0, remaining) : value;
                text += decoder.decode(slice, { stream: true });
                bytesRead += slice.byteLength;
              }
            }
            text += decoder.decode();
          } finally {
            void reader.cancel().catch(() => undefined);
          }
        } else {
          text = await response.text();
        }
        return `HTTP ${response.status}\n${text.slice(0, 12_000)}`;
      } finally {
        t.clear();
      }
    }
    const t = makeTimeout(20_000);
    try {
      const [validCwd, loginPath] = await Promise.all([
        pathExists(cwd),
        this.getLoginPath(),
      ]);
      const { stdout, stderr } = await execCommand("/bin/zsh", ["-fc", trimmed], {
        cwd: validCwd ? cwd : os.homedir(),
        env: { ...process.env, PATH: loginPath },
        maxBuffer: 256 * 1024,
        signal: t.signal,
      });
      return [stdout.trim(), stderr.trim() ? `[stderr]\n${stderr.trim()}` : ""]
        .filter(Boolean)
        .join("\n")
        .slice(0, 12_000);
    } finally {
      t.clear();
    }
  }

  private async evaluatePollTrigger(trigger: TriggerSpec): Promise<void> {
    if (this.pollingTriggers.has(trigger.id) || this.inFlightTriggers.has(trigger.id)) return;
    this.pollingTriggers.add(trigger.id);
    const checkedIso = new Date().toISOString();
    try {
      const output = await this.executePollTarget(trigger.pollCommand!, trigger.cwd);
      const nextHash = computeNormalizedHash(output);

      const matchRe = this.compileRegex(trigger.matchRegex);
      if (matchRe && !matchRe.test(output)) {
        await this.store.mutateDeferred((draft) => {
          draft.routingTelemetry.l0Hits += 1;
          const t = draft.triggers.find((item) => item.id === trigger.id);
          if (t) {
            t.lastCheckedAt = checkedIso;
            t.lastDiffHash = nextHash;
            t.lastSample = output.slice(0, 1200);
            t.silentCount += 1;
          }
        }, 15_000);
        return;
      }

      // First baseline capture: record hash silently so creating a poller doesn't burn tokens immediately
      if (!trigger.lastDiffHash) {
        await this.store.mutate((draft) => {
          draft.routingTelemetry.l0Hits += 1;
          const t = draft.triggers.find((item) => item.id === trigger.id);
          if (t) {
            t.lastCheckedAt = checkedIso;
            t.lastDiffHash = nextHash;
            t.lastSample = output.slice(0, 1200);
          }
        });
        await this.broadcastSnapshot();
        return;
      }

      if (trigger.lastDiffHash === nextHash) {
        await this.store.mutateDeferred((draft) => {
          draft.routingTelemetry.l0Hits += 1;
          const t = draft.triggers.find((item) => item.id === trigger.id);
          if (t) {
            t.lastCheckedAt = checkedIso;
            t.silentCount += 1;
          }
        }, 15_000);
        return;
      }

      const previousSample = trigger.lastSample ?? "(none)";
      await this.store.mutate((draft) => {
        const t = draft.triggers.find((item) => item.id === trigger.id);
        if (t) {
          t.lastCheckedAt = checkedIso;
          t.lastDiffHash = nextHash;
          t.lastSample = output.slice(0, 1200);
        }
      });
      await this.broadcastSnapshot();

      await this.dispatchTrigger(trigger.id, {
        reason: "poll_diff_changed",
        detail: [
          `Poll target changed: ${trigger.pollCommand}`,
          `--- Previous snapshot ---`,
          previousSample,
          `--- Current snapshot ---`,
          output.slice(0, 4000),
        ].join("\n"),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.store.mutate((draft) => {
        const t = draft.triggers.find((item) => item.id === trigger.id);
        if (t) {
          t.lastCheckedAt = checkedIso;
          t.lastError = msg;
        }
      });
      await this.broadcastSnapshot();
    } finally {
      this.pollingTriggers.delete(trigger.id);
    }
  }

  private startProviderCatalogRefresh(): Promise<void> {
    if (!this.paseo) return Promise.resolve();
    if (this.providerCatalogInFlight) return this.providerCatalogInFlight;
    const paseo = this.paseo;
    const task = (async () => {
      try {
        const snap = await paseo.providers.snapshot();
        const entries = Array.isArray(snap.entries) ? snap.entries : [];
        const resolved = await Promise.all(
          entries.map(async (entry) => {
            const available =
              Boolean(entry.enabled) &&
              (entry.status === "ready" || entry.status === "loading");
            if (!available) return null;

            const [rawModels, rawModes] = await Promise.all([
              (entry.models?.length ?? 0) > 0 || entry.status !== "ready"
                ? Promise.resolve(entry.models ?? [])
                : paseo.providers
                    .listModels(entry.provider)
                    .then((r) => r.models ?? [])
                    .catch(() => []),
              (entry.modes?.length ?? 0) > 0 || entry.status !== "ready"
                ? Promise.resolve(entry.modes ?? [])
                : paseo.providers
                    .listModes(entry.provider)
                    .then((r) => r.modes ?? [])
                    .catch(() => []),
            ]);

            const models: CatalogModel[] = rawModels
              .filter((m) => m.isSelectable !== false)
              .map((m) => ({
                id: m.id,
                label: m.label || m.id,
                description: m.description ?? undefined,
                isDefault: m.isDefault || undefined,
              }));

            const defaultModel =
              models.find((m) => m.isDefault)?.id ?? models[0]?.id ?? null;

            const modes = rawModes
              .map((mode) => (typeof mode.id === "string" ? mode.id : ""))
              .filter(Boolean);

            return {
              id: String(entry.provider),
              label: entry.label || String(entry.provider),
              available: true,
              defaultModel,
              models,
              modes,
            };
          }),
        );

        const nextProviders = resolved.filter(
          (p): p is NonNullable<typeof p> => p !== null && p.models.length > 0,
        );
        nextProviders.sort((a, b) => a.label.localeCompare(b.label));
        if (nextProviders.length > 0) {
          this.cachedProviders = nextProviders;
          this.cachedProviderCatalogAt = Date.now();
        }
      } catch {
        // Keep previous cache as fallback
      }
    })();
    this.providerCatalogInFlight = task;
    task.finally(() => {
      if (this.providerCatalogInFlight === task) {
        this.providerCatalogInFlight = null;
      }
    });
    return task;
  }

  private async ensureProviderCatalog(force = false): Promise<void> {
    if (!this.paseo) return;
    const now = Date.now();
    const ttlMs = 5 * 60_000;
    const hasCache = this.cachedProviders.length > 0;
    if (!force && hasCache) {
      if (now - this.cachedProviderCatalogAt >= ttlMs) {
        // SWR: return cached catalog immediately and refresh in background
        void this.startProviderCatalogRefresh();
      }
      return;
    }
    await this.startProviderCatalogRefresh();
  }

  async listAvailableModels(force = false): Promise<{
    defaultProvider: string;
    providers: CatalogProvider[];
  }> {
    await this.ensureProviderCatalog(force);
    return {
      defaultProvider: this.settings.chiefProvider,
      providers: this.cachedProviders.map((p) => ({
        id: p.id,
        label: p.label,
        models: p.models,
      })),
    };
  }

  private providerModesCacheKey(providerId: string, cwd: string): string {
    return `${providerId}\0${path.resolve(expandHomePath(cwd))}`;
  }

  private setCachedProviderModesForCwd(
    providerId: string,
    cwd: string,
    modes: readonly string[],
  ): void {
    const key = this.providerModesCacheKey(providerId, cwd);
    if (this.cachedProviderModesByCwd.size >= 64 && !this.cachedProviderModesByCwd.has(key)) {
      const oldest = this.cachedProviderModesByCwd.keys().next().value;
      if (oldest !== undefined) this.cachedProviderModesByCwd.delete(oldest);
    }
    this.cachedProviderModesByCwd.set(key, {
      modes: [...modes],
      fetchedAt: Date.now(),
    });
  }

  private async getProviderModesForCwd(
    providerId: string,
    cwd?: string,
    fallbackModes?: readonly string[],
  ): Promise<string[]> {
    const fallback = [...(fallbackModes ?? [])];
    if (!this.paseo || !providerId || !cwd) return fallback;

    const normCwd = path.resolve(expandHomePath(cwd));
    const key = `${providerId}\0${normCwd}`;
    const ttlMs = 5 * 60_000;
    const cached = this.cachedProviderModesByCwd.get(key);
    if (cached && Date.now() - cached.fetchedAt < ttlMs) {
      return cached.modes;
    }

    try {
      const res = await this.paseo.providers.listModes(providerId as PaseoAgentProvider, {
        cwd: normCwd,
      });
      const modes = (res.modes ?? [])
        .map((mode) => (typeof mode.id === "string" ? mode.id : ""))
        .filter(Boolean);
      if (modes.length > 0) {
        this.setCachedProviderModesForCwd(providerId, normCwd, modes);
        return modes;
      }
    } catch {
      // Fall back to global catalog modes (and createAgentWithModeFallback protects launch)
    }

    return fallback;
  }

  private resolveLaunchConfigFromCache(
    preferredProviderModel: string,
    preferredModeId: string,
    cwd?: string,
  ): { provider: string; modeId?: string } {
    const [reqProv, reqModel] = preferredProviderModel.includes("/")
      ? preferredProviderModel.split("/", 2)
      : [preferredProviderModel, ""];

    const matched = this.cachedProviders.find((p) => p.id === reqProv && p.available);
    const chosen = matched ?? this.cachedProviders.find((p) => p.available);
    if (!chosen) {
      const cachedModes =
        reqProv && cwd
          ? this.cachedProviderModesByCwd.get(this.providerModesCacheKey(reqProv, cwd))?.modes
          : undefined;
      return {
        provider: preferredProviderModel,
        modeId: cachedModes
          ? pickCompatibleModeId(preferredModeId, cachedModes)
          : preferredModeId || undefined,
      };
    }

    const finalModel = matched && reqModel ? reqModel : chosen.defaultModel;
    const providerPair = finalModel ? `${chosen.id}/${finalModel}` : preferredProviderModel;

    const cwdCachedModes = cwd
      ? this.cachedProviderModesByCwd.get(this.providerModesCacheKey(chosen.id, cwd))?.modes
      : undefined;
    const modeId = pickCompatibleModeId(preferredModeId, cwdCachedModes ?? chosen.modes);
    return { provider: providerPair, modeId };
  }

  private async resolveLaunchConfig(
    preferredProviderModel: string,
    preferredModeId: string,
    cwd?: string,
  ): Promise<{ provider: string; modeId?: string }> {
    if (!this.paseo) {
      return { provider: preferredProviderModel, modeId: preferredModeId || undefined };
    }

    await this.ensureProviderCatalog(false);
    const [reqProv, reqModel] = preferredProviderModel.includes("/")
      ? preferredProviderModel.split("/", 2)
      : [preferredProviderModel, ""];

    const matched = this.cachedProviders.find((p) => p.id === reqProv && p.available);
    const chosen = matched ?? this.cachedProviders.find((p) => p.available);
    const providerId = chosen?.id ?? reqProv;
    const finalModel = chosen
      ? matched && reqModel
        ? reqModel
        : chosen.defaultModel
      : reqModel || null;
    const providerPair =
      chosen && finalModel ? `${chosen.id}/${finalModel}` : preferredProviderModel;

    const modes = await this.getProviderModesForCwd(providerId, cwd, chosen?.modes);
    const modeId =
      modes.length > 0
        ? pickCompatibleModeId(preferredModeId, modes)
        : preferredModeId || undefined;
    return { provider: providerPair, modeId };
  }

  private async createAgentWithModeFallback(
    workspace: Awaited<ReturnType<PaseoApi["workspaces"]["open"]>>,
    input: Parameters<Awaited<ReturnType<PaseoApi["workspaces"]["open"]>>["agents"]["create"]>[0],
    meta: { preferredModeId: string; cwd?: string },
  ) {
    try {
      return await workspace.agents.create(input);
    } catch (err) {
      const parsed = parseInvalidModeError(err);
      if (!parsed) throw err;

      const rawProvider = input.config.provider;
      const providerId = rawProvider.includes("/") ? rawProvider.split("/", 2)[0] : rawProvider;
      if (meta.cwd && parsed.availableModes.length > 0) {
        this.setCachedProviderModesForCwd(providerId, meta.cwd, parsed.availableModes);
      }

      const rejected = new Set(
        [parsed.rejectedMode, input.config.modeId].filter(
          (v): v is string => typeof v === "string" && v.length > 0,
        ),
      );
      const remainingModes = parsed.availableModes.filter((m) => !rejected.has(m));
      const fallbackModeId =
        remainingModes.length > 0
          ? pickCompatibleModeId(meta.preferredModeId, remainingModes)
          : undefined;

      if (fallbackModeId === input.config.modeId) {
        throw err;
      }

      const nextConfig = { ...input.config };
      if (fallbackModeId) {
        nextConfig.modeId = fallbackModeId;
      } else {
        delete nextConfig.modeId;
      }
      return await workspace.agents.create({
        ...input,
        config: nextConfig,
      });
    }
  }

  recordScoutOutcome(agentId: string, outcome: RecordedScoutOutcome): void {
    this.scoutOutcomes.set(agentId, outcome);
  }

  /**
   * ISS-008: Distinguish engine-managed background scouts/execs (whose `scoutOutcomes` map
   * is consumed by `dispatchTrigger`/`dispatchTwoBeatExecution`) from native Paseo schedules
   * launched directly by the daemon (which must publish directly via `upsertAgentFeedCard`).
   */
  isManagedScoutAgent(agentId: string | undefined): boolean {
    const clean = (agentId ?? "").trim();
    if (!clean) return false;
    return this.scoutTriggerMap.has(clean) || this.chatManagedAgentRuns.has(clean);
  }

  getScoutTriggerMeta(
    agentId: string,
  ): { triggerId: string; triggerName: string } | undefined {
    return this.scoutTriggerMap.get(agentId);
  }

  async draftMission(intent: string, cwd?: string): Promise<MissionDraft> {
    const memoryContent = await this.store
      .readMemory(this.settings.memoryFilePath)
      .catch(() => "");
    return draftMissionFromIntent(
      intent,
      cwd?.trim() || this.settings.homeCwd,
      this.buildKnownWorkspaces(this.store.get()),
      memoryContent,
    );
  }

  async dismissSuggestion(suggestionId: string): Promise<{ ok: boolean }> {
    const clean = suggestionId.trim();
    if (!clean) return { ok: false };
    await this.store.mutate((draft) => {
      if (!draft.dismissedSuggestionIds.includes(clean)) {
        draft.dismissedSuggestionIds.push(clean);
      }
    });
    await this.broadcastSnapshot();
    return { ok: true };
  }

  async curateFeed(input: {
    feedId: string;
    feedback: FeedFeedback;
    ruleNote?: string;
    muteTrigger?: boolean;
  }): Promise<{ ok: boolean; updatedTriggerName?: string }> {
    let targetFeed: FeedItem | undefined;
    let updatedTriggerName: string | undefined;
    let chiefId: string | null = null;
    const cleanNote = input.ruleNote?.trim();

    await this.store.mutate((draft) => {
      chiefId = draft.chiefAgentId;
      const mutated = applyFeedCurationMutation(draft, input);
      targetFeed = mutated.targetFeed;
      updatedTriggerName = mutated.updatedTriggerName;
    });

    if (!targetFeed) return { ok: false };

    if (input.muteTrigger) {
      await this.reconcileRuntime();
    }

    const memPath = this.settings.memoryFilePath;
    if (input.feedback === "up") {
      await this.store.appendMemoryNote(
        memPath,
        `[偏好记录] 用户认为「${targetFeed.title}」这类提醒有用${cleanNote ? `（备注：${cleanNote}）` : ""}，后续继续保留同类通知。`,
      );
    } else {
      await this.store.appendMemoryNote(
        memPath,
        `[过滤规则] 针对「${targetFeed.title}」减少此类提醒${cleanNote ? `：${cleanNote}` : "（同类常规变化直接静默跳过）"}。`,
      );
    }

    await appendChiefAlertCard(this.paseo, chiefId, targetFeed);
    await this.broadcastSnapshot();
    return { ok: true, updatedTriggerName };
  }

  private async listRoutableAgentCandidates(): Promise<RoutableAgentCandidate[]> {
    if (!this.paseo) return [];
    const now = Date.now();
    if (now - this.cachedRoutableAt < 3_000 && this.cachedRoutableCandidates.length > 0) {
      return this.cachedRoutableCandidates;
    }
    const [agentRes, wsRes] = await Promise.all([
      this.paseo.agents.list().catch(() => null),
      this.paseo.workspaces.list().catch(() => null),
    ]);
    if (!agentRes) return [];

    const wsMap = new Map<string, { title: string; projectName: string }>();
    const freshWsDirs: KnownWorkspace[] = [];
    const seenWsDirs = new Set<string>();
    for (const ws of wsRes?.entries ?? []) {
      const wsTitle = (ws.title && ws.title.trim()) || ws.name || "";
      const projectName =
        (ws.projectCustomName && ws.projectCustomName.trim()) ||
        ws.projectDisplayName ||
        "";
      wsMap.set(ws.id, { title: wsTitle, projectName });
      const rawDir = ws.projectRootPath || ws.workspaceDirectory;
      if (!ws.archivingAt && !ws.background && !ws.internal && rawDir) {
        const norm = path.resolve(expandHomePath(rawDir));
        if (!seenWsDirs.has(norm) && freshWsDirs.length < 10) {
          seenWsDirs.add(norm);
          freshWsDirs.push({ cwd: norm, label: projectName || path.basename(norm) || norm });
        }
      }
    }
    if (freshWsDirs.length > 0) {
      this.cachedWorkspaceDirs = freshWsDirs;
      this.cachedWorkspaceDirsAt = now;
    }

    const results: RoutableAgentCandidate[] = [];
    for (const entry of agentRes.entries) {
      const a = entry.agent as unknown as Record<string, unknown>;
      if (!a || typeof a.id !== "string" || a.archivedAt) continue;
      const isBg = Boolean(a.background);
      const rawStatus = typeof a.status === "string" ? a.status : undefined;
      if (rawStatus === "error") continue;
      const rawLabels =
        a.labels && typeof a.labels === "object" && !Array.isArray(a.labels)
          ? (a.labels as Record<string, unknown>)
          : undefined;
      if (
        isBg ||
        rawLabels?.["paseo-bot/role"] === "scout" ||
        rawLabels?.["paseo-bot/role"] === "butler-l1" ||
        rawLabels?.["paseo-bot/role"] === "butler-exec" ||
        rawLabels?.["paseo-bot/role"] === "sensor-triage"
      ) {
        continue;
      }

      const cleanLabels: Record<string, string> = {};
      if (rawLabels) {
        for (const [k, v] of Object.entries(rawLabels)) {
          if (typeof v === "string") cleanLabels[k] = v;
        }
      }

      const wsId = typeof a.workspaceId === "string" ? a.workspaceId : undefined;
      const wsMeta = wsId ? wsMap.get(wsId) : undefined;
      const rawUpdated = typeof a.updatedAt === "string" ? Date.parse(a.updatedAt) : 0;

      results.push({
        id: a.id,
        title: typeof a.title === "string" ? a.title : "",
        cwd: typeof a.cwd === "string" ? a.cwd : "",
        workspaceId: wsId,
        workspaceTitle: wsMeta?.title,
        projectName: wsMeta?.projectName,
        updatedAtMs: Number.isFinite(rawUpdated) ? rawUpdated : 0,
        isBackground: isBg,
        status: rawStatus,
        labels: Object.keys(cleanLabels).length > 0 ? cleanLabels : undefined,
        providerModel: formatAgentModelPair(a),
      });
    }
    this.cachedRoutableCandidates = results;
    this.cachedRoutableAt = now;
    return results;
  }

  private upsertCoordinatorWorkerDraft(
    draft: import("./storage.ts").PersistedBotState,
    params: {
      agentId: string;
      workspaceId?: string;
      title: string;
      cwd: string;
      provider: string;
      goal: string;
      notifyChiefOnFinish: boolean;
      nowIso: string;
      idPrefix?: string;
    },
  ): DelegatedWorker {
    const existingIdx = draft.workers.findIndex(
      (w) => w.agentId === params.agentId && w.status !== "archived",
    );
    if (existingIdx >= 0) {
      const existing = draft.workers[existingIdx];
      existing.workspaceId = params.workspaceId ?? existing.workspaceId;
      existing.title = params.title || existing.title;
      existing.cwd = params.cwd;
      existing.provider = params.provider || existing.provider;
      existing.status = "running";
      existing.goal = params.goal.slice(0, 1000);
      existing.notifyChiefOnFinish = params.notifyChiefOnFinish;
      existing.updatedAt = params.nowIso;
      existing.pendingCoordinatorReport = true;
      draft.workers.splice(existingIdx, 1);
      draft.workers.unshift(existing);
      return { ...existing };
    }

    const created: DelegatedWorker = {
      id: createShortId(params.idPrefix ?? "coord"),
      agentId: params.agentId,
      workspaceId: params.workspaceId,
      title: params.title,
      cwd: params.cwd,
      provider: params.provider,
      isolation: "local",
      status: "running",
      goal: params.goal.slice(0, 1000),
      notifyChiefOnFinish: params.notifyChiefOnFinish,
      createdAt: params.nowIso,
      updatedAt: params.nowIso,
      pendingCoordinatorReport: true,
    };
    draft.workers.unshift(created);
    return { ...created };
  }

  /**
   * T-058: Resolve the latest Paseo workspace title (cached briefly for 3s) so workspace
   * renames propagate immediately without waiting for stale agent labels.
   */
  private async resolveLatestWorkspaceTitle(
    normCwd?: string,
    workspaceId?: string | null,
  ): Promise<string | undefined> {
    if (this.paseo?.workspaces?.list) {
      const now = Date.now();
      const cacheStale = now - this.cachedWorkspaceTitlesAt > 3_000;
      const missingLookup =
        (workspaceId && !this.cachedWorkspaceTitleById.has(workspaceId)) ||
        (normCwd && !this.cachedWorkspaceTitleByCwd.has(normCwd));
      if (cacheStale || (missingLookup && this.cachedWorkspaceTitlesAt === 0)) {
        const wsRes = await this.paseo.workspaces.list().catch(() => null);
        if (wsRes?.entries) {
          const byId = new Map<string, string>();
          const byCwd = new Map<string, string>();
          for (const ws of wsRes.entries) {
            const title =
              (typeof ws.title === "string" && ws.title.trim()) ||
              (typeof ws.projectCustomName === "string" && ws.projectCustomName.trim()) ||
              (typeof ws.projectDisplayName === "string" && ws.projectDisplayName.trim()) ||
              (typeof ws.name === "string" && ws.name.trim()) ||
              "";
            if (!title) continue;
            if (ws.id) byId.set(ws.id, title);
            const rawDir = ws.projectRootPath || ws.workspaceDirectory;
            if (rawDir) {
              try {
                byCwd.set(path.resolve(expandHomePath(rawDir)), title);
              } catch {
                // ignore malformed workspace path
              }
            }
          }
          this.cachedWorkspaceTitleById = byId;
          this.cachedWorkspaceTitleByCwd = byCwd;
          this.cachedWorkspaceTitlesAt = now;
        }
      }
      if (workspaceId) {
        const hit = this.cachedWorkspaceTitleById.get(workspaceId);
        if (hit) return hit;
      }
      if (normCwd) {
        const hit = this.cachedWorkspaceTitleByCwd.get(normCwd);
        if (hit) return hit;
      }
    }
    if (normCwd) {
      const knownWs = this.buildKnownWorkspaces(this.store.get()).find((w) => {
        try {
          return path.resolve(expandHomePath(w.cwd)) === normCwd;
        } catch {
          return false;
        }
      });
      if (knownWs?.label?.trim()) return knownWs.label.trim();
    }
    return undefined;
  }

  /**
   * T-058: Single source of truth for user-facing company / project group name.
   * Strict priority order:
   *   1) `.company/agent-card.json` `company` field (via shared mtime hot cache — renames take effect immediately)
   *   2) Latest Paseo Workspace `title`
   *   3) `labels.company` (legacy session creation label)
   *   4) Directory basename / fallback title
   */
  async resolveLatestProjectGroupName(
    cwd?: string | null,
    fallback?: {
      workspaceId?: string | null;
      workspaceTitle?: string | null;
      labelsCompany?: string | null;
      fallbackTitle?: string | null;
    },
  ): Promise<string> {
    let normCwd: string | undefined;
    if (cwd && cwd.trim()) {
      try {
        normCwd = path.resolve(expandHomePath(cwd.trim()));
      } catch {
        normCwd = cwd.trim();
      }
    }

    // 1) `.company/agent-card.json` `company` (mtime hot cache)
    if (normCwd) {
      const card = await this.agentCards.getCard(normCwd).catch(() => null);
      const cardCompany = card?.card.company?.trim();
      if (cardCompany) {
        return resolveFriendlyProjectGroupName({
          companyName: cardCompany,
          cwd: normCwd,
          fallbackTitle: fallback?.fallbackTitle,
        });
      }
    }

    // 2) Latest Paseo Workspace `title` (when customized rather than merely mirroring the directory basename)
    const liveWsTitle =
      (await this.resolveLatestWorkspaceTitle(normCwd, fallback?.workspaceId)) ||
      (fallback?.workspaceTitle?.trim() || undefined);
    const dirBasename = normCwd ? path.basename(normCwd) : "";
    const wsTitleIsJustBasename =
      Boolean(liveWsTitle && dirBasename) &&
      liveWsTitle!.trim().toLowerCase() === dirBasename.trim().toLowerCase();
    if (liveWsTitle && !(wsTitleIsJustBasename && fallback?.labelsCompany?.trim())) {
      const fromWs = resolveFriendlyProjectGroupName({
        workspaceTitle: liveWsTitle,
        cwd: normCwd,
        fallbackTitle: fallback?.fallbackTitle,
      });
      if (fromWs && fromWs !== "对应项目组") return fromWs;
    }

    // 3) `labels.company` -> 4) cwd basename / fallback title
    return resolveFriendlyProjectGroupName({
      companyName: fallback?.labelsCompany,
      cwd: normCwd,
      fallbackTitle: fallback?.fallbackTitle,
    });
  }

  /**
   * Discover a healthy resident AI Company Coordinator (`总控` / `lead`) in `targetCwd`
   * via `.company/roster.md` (canonical source of truth) and live Paseo agent labels/titles.
   */
  async resolveCompanyCoordinator(
    targetCwd: string,
    opts?: {
      callerAgentId?: string;
      callerLabels?: Record<string, string>;
    },
  ): Promise<{
    agentId: string;
    title: string;
    projectGroupName: string;
    cwd: string;
    workspaceId: string | null;
    modelUsed?: string;
    source: "company_roster" | "agent_labels";
  } | null> {
    if (!this.paseo || !targetCwd?.trim()) return null;
    const normTargetCwd = path.resolve(expandHomePath(targetCwd));
    if (!(await pathExists(normTargetCwd))) return null;

    const companyDir = path.join(normTargetCwd, ".company");
    const hasCompanyDir = await pathExists(companyDir);
    let rosterCoordinator: ReturnType<typeof parseCompanyCoordinatorFromRoster> = null;
    if (hasCompanyDir) {
      const rosterText = await fs
        .readFile(path.join(companyDir, "roster.md"), "utf8")
        .catch(() => "");
      if (rosterText) {
        rosterCoordinator = parseCompanyCoordinatorFromRoster(rosterText);
      }
    }

    // Prevent infinite self-delegation loops when a company agent in the same workspace calls delegate_task
    const hasCallerCompanyRole = (labels?: Record<string, unknown>): boolean => {
      if (!labels || labels["paseo-bot/role"]) return false;
      return Boolean(
        labels.company ||
          labels.role ||
          labels.dept ||
          labels["company.role"] ||
          labels["paseo-company/role"] ||
          labels["paseo-company/dept"],
      );
    };

    if (opts?.callerAgentId) {
      if (
        rosterCoordinator?.agentId &&
        opts.callerAgentId.toLowerCase().startsWith(rosterCoordinator.agentId.toLowerCase())
      ) {
        return null;
      }
      if (hasCallerCompanyRole(opts.callerLabels)) {
        const callerSnap = await this.paseo.agents
          .ref(opts.callerAgentId)
          .refresh()
          .catch(() => null);
        const callerCwd = callerSnap?.agent?.cwd
          ? path.resolve(expandHomePath(callerSnap.agent.cwd))
          : "";
        if (!callerCwd || callerCwd === normTargetCwd) {
          return null;
        }
      } else {
        const callerSnap = await this.paseo.agents
          .ref(opts.callerAgentId)
          .refresh()
          .catch(() => null);
        const snapLabels = (callerSnap?.agent as unknown as { labels?: Record<string, unknown> })
          ?.labels;
        const callerCwd = callerSnap?.agent?.cwd
          ? path.resolve(expandHomePath(callerSnap.agent.cwd))
          : "";
        if (callerCwd === normTargetCwd && hasCallerCompanyRole(snapLabels)) {
          return null;
        }
      }
    }

    const verifyCandidate = async (
      candidateId: string,
      fallbackTitle: string | undefined,
      source: "company_roster" | "agent_labels",
    ) => {
      if (!this.paseo || !candidateId) return null;
      if (opts?.callerAgentId && candidateId === opts.callerAgentId) return null;
      const refreshed = await this.paseo.agents
        .ref(candidateId)
        .refresh()
        .catch(() => null);
      if (!refreshed || refreshed.agent.archivedAt || refreshed.agent.status === "error") {
        return null;
      }
      const agentRec = refreshed.agent as unknown as Record<string, unknown>;
      if (agentRec.background) return null;
      const labels =
        agentRec.labels && typeof agentRec.labels === "object" && !Array.isArray(agentRec.labels)
          ? (agentRec.labels as Record<string, unknown>)
          : undefined;
      if (labels?.["paseo-bot/role"]) return null;

      const actualCwd =
        typeof refreshed.agent.cwd === "string" && refreshed.agent.cwd.trim()
          ? path.resolve(expandHomePath(refreshed.agent.cwd))
          : normTargetCwd;
      if (actualCwd !== normTargetCwd) return null;

      const rawTitle =
        (typeof refreshed.agent.title === "string" && refreshed.agent.title.trim()) ||
        (fallbackTitle && fallbackTitle.trim()) ||
        "总控";
      const companyName =
        typeof labels?.company === "string" && labels.company.trim()
          ? labels.company.trim()
          : undefined;
      const projectGroupName = await this.resolveLatestProjectGroupName(normTargetCwd, {
        workspaceId: refreshed.agent.workspaceId,
        labelsCompany: companyName,
        fallbackTitle: cleanTaskTitle(rawTitle),
      });
      return {
        agentId: refreshed.agent.id,
        title: cleanTaskTitle(rawTitle) || projectGroupName,
        projectGroupName,
        cwd: normTargetCwd,
        workspaceId: refreshed.agent.workspaceId ?? null,
        modelUsed: formatAgentModelPair(refreshed.agent),
        source,
      };
    };

    // 1. Fast-path: canonical full UUID in `.company/roster.md` (works even for hibernated/closed sessions)
    if (rosterCoordinator?.agentId && rosterCoordinator.agentId.length >= 32) {
      const verified = await verifyCandidate(
        rosterCoordinator.agentId,
        rosterCoordinator.roleTitle,
        "company_roster",
      );
      if (verified) return verified;
    }

    // 2. Live Paseo agents list fallback (covers short roster prefixes or rotated lead sessions)
    const candidates = await this.listRoutableAgentCandidates();
    const picked = pickBestCompanyCoordinatorCandidate({
      targetCwd: normTargetCwd,
      candidates,
      rosterCoordinator,
      hasCompanyDir,
      excludeAgentId: opts?.callerAgentId,
    });
    if (picked) {
      const matchedRosterPrefix = Boolean(
        rosterCoordinator?.agentId &&
          picked.id.toLowerCase().startsWith(rosterCoordinator.agentId.toLowerCase()),
      );
      const verified = await verifyCandidate(
        picked.id,
        picked.title || rosterCoordinator?.roleTitle,
        matchedRosterPrefix ? "company_roster" : "agent_labels",
      );
      if (verified) return verified;
    }

    return null;
  }

  async executeFeedAction(input: {
    feedId: string;
    actionId?: string;
    customKind?: FeedActionKind;
    customPrompt?: string;
    images?: WishImageAttachment[];
    delayMinutes?: number;
    fallbackProvider?: string;
  }): Promise<{ ok: boolean; message: string; agentId?: string }> {
    const state = await this.store.load();
    const feedItem = state.feed.find((f) => f.id === input.feedId);
    if (!feedItem) {
      return { ok: false, message: "未找到对应的汇报卡片" };
    }

    const matchedAction = input.actionId
      ? feedItem.actions.find((a) => a.id === input.actionId)
      : undefined;

    const kind: FeedActionKind =
      matchedAction?.kind ?? input.customKind ?? (input.delayMinutes ? "snooze" : "wish");
    const targetCwd = expandHomePath(matchedAction?.cwd || this.settings.homeCwd);
    const nowIso = new Date().toISOString();
    const attachedImages = normalizeAgentImages(input.images);

    if (kind === "snooze" || kind === "self_wake") {
      const delay = matchedAction?.delayMinutes ?? input.delayMinutes ?? 120;
      const onceAt = new Date(Date.now() + Math.round(delay * 60_000)).toISOString();
      const followUp =
        matchedAction?.prompt ||
        input.customPrompt?.trim() ||
        `再次检查此前暂缓事项「${feedItem.title}」：\n${feedItem.summary}\n若仍需处理请提醒用户，若已解决则无需提醒。`;

      await this.upsertTrigger({
        name: `稍后提醒 · ${feedItem.title.slice(0, 18)}`,
        description: `Snoozed follow-up from feed ${feedItem.id}`,
        kind: "self_wake",
        governance: "notify",
        executionTarget: "scout_helper",
        cwd: targetCwd,
        prompt: followUp,
        onceAt,
        maxRuns: 1,
        cooldownSec: 0,
      });

      let updatedFeed: FeedItem | undefined;
      await this.store.mutate((draft) => {
        const found = draft.feed.find((f) => f.id === input.feedId);
        if (!found) return;
        found.snoozedUntil = onceAt;
        found.unread = false;
        if (matchedAction) {
          const act = found.actions.find((a) => a.id === matchedAction.id);
          if (act) act.executedAt = nowIso;
        }
        updatedFeed = { ...found };
      });
      if (updatedFeed) {
        void appendChiefAlertCard(this.paseo, state.chiefAgentId, updatedFeed).catch(
          () => undefined,
        );
      }
      await this.broadcastSnapshot();
      const hrs = delay >= 60 && delay % 60 === 0 ? `${delay / 60} 小时` : `${delay} 分钟`;
      return { ok: true, message: `已设置 ${hrs} 后再提醒` };
    }

    const fullReference = feedItem.details || feedItem.summary;
    const rawCustomPrompt = input.customPrompt?.trim() || "";
    const promptText =
      matchedAction?.prompt ||
      rawCustomPrompt ||
      (attachedImages.length > 0
        ? `请结合附带的图片继续跟进这项内容：「${feedItem.title}」`
        : `请继续跟进这项内容：「${feedItem.title}」`);
    const summaryWithImages =
      attachedImages.length > 0
        ? `${rawCustomPrompt || promptText}\n\n${formatImageSummaryTag(attachedImages.length)}`
        : promptText;

    let launchedAgentId: string | undefined;
    let continuedSameOriginSession = false;
    let inheritedModel: string | undefined;
    let routedExternalTarget:
      | { agentId: string; title: string; cwd: string; workspaceId?: string; provider?: string }
      | undefined;

    if (kind === "delegate") {
      const worker = await this.delegateTask({
        title: matchedAction?.label || `跟进 · ${cleanTaskTitle(feedItem.title).slice(0, 18)}`,
        cwd: targetCwd,
        prompt: `${promptText}\n\n--- 背景参考 ---\n${fullReference.slice(0, 6000)}`,
        images: attachedImages.length > 0 ? attachedImages : undefined,
        provider: input.fallbackProvider,
        isolation: "local",
        notifyChiefOnFinish: true,
      });
      launchedAgentId = worker.agentId;
    } else if (this.paseo) {
      const candidates = await this.listRoutableAgentCandidates();
      const route = routeFollowUpCandidate({
        followUpPrompt: promptText,
        cardMarkdown: fullReference,
        fallbackAgentId: feedItem.agentId,
        explicitTargetAgentHint: matchedAction?.targetAgentId,
        candidates,
      });

      const targetId = route?.agentId || feedItem.agentId;
      if (targetId) {
        const handle = this.paseo.agents.ref(targetId);
        const refreshed = await handle.refresh().catch(() => null);
        if (refreshed && !refreshed.agent.archivedAt) {
          const routedAway = Boolean(
            route?.routedAwayFromOrigin ||
              (feedItem.agentId && targetId !== feedItem.agentId) ||
              (!feedItem.agentId && route),
          );
          const payload = routedAway
            ? `[来自 Paseo Bot 汇总卡片的跟进指令]\n${promptText}`
            : promptText;
          // Preserve the located session's original model — do not override it
          await handle.send(
            payload,
            attachedImages.length > 0 ? { images: attachedImages } : undefined,
          );
          launchedAgentId = targetId;
          inheritedModel = formatAgentModelPair(refreshed.agent);
          if (routedAway) {
            routedExternalTarget = {
              agentId: targetId,
              title:
                route?.title ||
                (typeof (refreshed.agent as { title?: unknown }).title === "string"
                  ? ((refreshed.agent as { title: string }).title || targetId.slice(0, 8))
                  : targetId.slice(0, 8)),
              cwd: route?.cwd || refreshed.agent.cwd || targetCwd,
              workspaceId: route?.workspaceId ?? refreshed.agent.workspaceId,
              provider: inheritedModel,
            };
          } else {
            continuedSameOriginSession = true;
          }
        }
      }
    }

    if (!launchedAgentId) {
      const baseTitle = cleanTaskTitle(feedItem.title).slice(0, 22);
      const res = await this.submitWish({
        wish: rawCustomPrompt || promptText,
        images: input.images,
        cwd: targetCwd,
        provider: input.fallbackProvider,
        titleOverride: matchedAction?.label || `跟进 · ${baseTitle}`,
        extraContext: fullReference.slice(0, 6000),
        skipDirectSessionRouting: true,
        asyncLaunch: true,
      });
      launchedAgentId = res.agentId;
    }

    let updatedFeed: FeedItem | undefined;
    await this.store.mutate((draft) => {
      const idx = draft.feed.findIndex((f) => f.id === input.feedId);
      if (idx === -1) return;
      const found = draft.feed[idx];
      found.unread = false;
      if (matchedAction) {
        const act = found.actions.find((a) => a.id === matchedAction.id);
        if (act) act.executedAt = nowIso;
      }

      if (routedExternalTarget) {
        // Preserve the multi-session summary card intact while tracking the routed session separately!
        const cleanRoutedTitle = cleanTaskTitle(routedExternalTarget.title).slice(0, 28);
        found.routedAgentId = routedExternalTarget.agentId;
        found.routedAgentTitle = cleanRoutedTitle;

        const existingTargetCardIdx = draft.feed.findIndex(
          (f) => f.id !== found.id && f.agentId === routedExternalTarget!.agentId && f.inProgress,
        );
        if (existingTargetCardIdx === -1) {
          draft.feed.unshift({
            id: createShortId("feed"),
            createdAt: nowIso,
            level: "worker_update",
            title: `正在续接：${cleanRoutedTitle}`,
            summary: summaryWithImages,
            actions: [],
            inProgress: true,
            agentId: routedExternalTarget.agentId,
            workspaceId: routedExternalTarget.workspaceId,
            unread: false,
          });
        }

        const existingWorker = draft.workers.find(
          (w) => w.agentId === routedExternalTarget!.agentId,
        );
        if (existingWorker) {
          existingWorker.status = "running";
          existingWorker.updatedAt = nowIso;
        } else {
          draft.workers.unshift({
            id: createShortId("wish"),
            agentId: routedExternalTarget.agentId,
            workspaceId: routedExternalTarget.workspaceId,
            title: cleanRoutedTitle || "续接会话",
            cwd: routedExternalTarget.cwd,
            provider: routedExternalTarget.provider || this.settings.chiefProvider,
            isolation: "local",
            status: "running",
            goal: promptText.slice(0, 1000),
            notifyChiefOnFinish: false,
            createdAt: nowIso,
            updatedAt: nowIso,
          });
        }
      } else if (continuedSameOriginSession && launchedAgentId) {
        found.inProgress = true;
        found.createdAt = nowIso;
        draft.feed.splice(idx, 1);
        draft.feed.unshift(found);

        const existingWorker = draft.workers.find((w) => w.agentId === launchedAgentId);
        if (existingWorker) {
          existingWorker.status = "running";
          existingWorker.updatedAt = nowIso;
        } else {
          draft.workers.unshift({
            id: createShortId("wish"),
            agentId: launchedAgentId,
            workspaceId: found.workspaceId,
            title: cleanTaskTitle(found.title).slice(0, 28) || "继续追问",
            cwd: targetCwd,
            provider: inheritedModel || this.settings.chiefProvider,
            isolation: "local",
            status: "running",
            goal: promptText.slice(0, 1000),
            notifyChiefOnFinish: false,
            createdAt: nowIso,
            updatedAt: nowIso,
          });
        }
      }
      updatedFeed = { ...found };
    });
    if (updatedFeed) {
      void appendChiefAlertCard(this.paseo, state.chiefAgentId, updatedFeed).catch(
        () => undefined,
      );
    }
    await this.broadcastSnapshot();
    const modelSuffix = inheritedModel ? `（沿用原模型 ${inheritedModel}）` : "";
    return {
      ok: true,
      message: routedExternalTarget
        ? `已路由至会话「${cleanTaskTitle(routedExternalTarget.title).slice(0, 22)}」${modelSuffix}`
        : continuedSameOriginSession
          ? `已在原会话继续跟进${modelSuffix}`
          : `已开始跟进：${matchedAction?.label || "继续处理"}`,
      agentId: launchedAgentId,
    };
  }

  async pushFeed(input: {
    level: FeedLevel;
    title: string;
    summary: string;
    details?: string;
    actions?: FeedAction[];
    inProgress?: boolean;
    unread?: boolean;
    triggerId?: string;
    triggerName?: string;
    approvalId?: string;
    agentId?: string;
    workspaceId?: string;
    notifyDesktop?: boolean;
    appendChiefTimeline?: boolean;
    skipStreamMessage?: boolean;
    bypassQuietHours?: boolean;
    originChannel?: string;
    replyToExternalId?: string | null;
    beforeMutate?: (draft: import("./storage.ts").PersistedBotState) => void;
  }): Promise<FeedItem> {
    const item: FeedItem = {
      id: createShortId("feed"),
      createdAt: new Date().toISOString(),
      level: input.level,
      title: input.title,
      summary: input.summary,
      details: input.details,
      actions: input.actions ?? [],
      inProgress: input.inProgress ?? false,
      triggerId: input.triggerId,
      triggerName: input.triggerName,
      approvalId: input.approvalId,
      agentId: input.agentId,
      workspaceId: input.workspaceId,
      unread: input.unread ?? (input.level !== "silent" && !input.inProgress),
    };

    let chiefId: string | null = null;
    let butlerNameForNotify = "Paseo Bot";
    await this.store.mutate((draft) => {
      input.beforeMutate?.(draft);
      draft.feed.unshift(item);
      chiefId = draft.chiefAgentId;
      butlerNameForNotify = this.getEffectiveButlerName(draft);

      if (input.level === "silent") {
        // Silent checks NEVER pollute single-stream messages
        draft.routingTelemetry.l0Hits += 1;
        return;
      }

      if (input.skipStreamMessage || input.inProgress) {
        return;
      }
      if (input.agentId && this.chatManagedAgentRuns.has(input.agentId)) {
        return;
      }

      const cleanText = stripWorkOrderPrefix(item.summary) || cleanTaskTitle(item.title);
      const rawInlineLinks = extractInlineLinksFromMarkdown(
        `${item.summary}\n${item.details ?? ""}`,
      );
      // ISS-009: Guarantee origin session jump link on every feed-pushed message with agentId
      const inlineLinks = item.agentId
        ? ensureAgentJumpLink(rawInlineLinks, item.agentId, item.title)
        : rawInlineLinks;
      if (input.level === "approval_required") {
        draft.messages.push({
          id: createShortId("msg"),
          createdAt: item.createdAt,
          role: "assistant",
          kind: "approval",
          text: cleanText,
          details: item.details,
          images: [],
          links: inlineLinks,
          quickActions: [],
          status: "done",
          approvalId: item.approvalId,
          triggerId: item.triggerId,
          triggerName: item.triggerName,
          agentId: item.agentId,
          workspaceId: item.workspaceId,
          unread: Boolean(item.unread),
        });
      } else {
        draft.messages.push({
          id: createShortId("msg"),
          createdAt: item.createdAt,
          role: "assistant",
          kind: "proactive",
          text: cleanText,
          details: item.details,
          images: [],
          links: inlineLinks,
          quickActions: (item.actions ?? []).slice(0, 2),
          status: input.level === "error" ? "error" : "done",
          approvalId: item.approvalId,
          triggerId: item.triggerId,
          triggerName: item.triggerName,
          agentId: item.agentId,
          workspaceId: item.workspaceId,
          unread: Boolean(item.unread),
        });
      }
    });
    await this.broadcastSnapshot();

    if (input.notifyDesktop && input.level !== "silent") {
      void sendDesktopNotification({
        enabled: this.settings.desktopNotify,
        title: `${butlerNameForNotify} · ${cleanTaskTitle(item.title)}`,
        subtitle: item.triggerName,
        body: stripWorkOrderPrefix(item.summary),
      });
    }
    if (input.appendChiefTimeline !== false && input.level !== "silent") {
      await appendChiefAlertCard(this.paseo, chiefId, item);
    }

    if (input.level !== "silent" && !input.inProgress) {
      const bridgeEvent = input.level === "approval_required" ? "approval" : "proactive";
      const originMeta = item.agentId ? this.agentOriginMap.get(item.agentId) : undefined;
      void this.bridge
        .enqueueOutbound({
          event: bridgeEvent,
          messageId: item.id,
          createdAt: item.createdAt,
          butlerName: butlerNameForNotify,
          text: stripWorkOrderPrefix(item.summary),
          details: item.details,
          status: input.level === "error" ? "error" : "done",
          sourceKind: item.triggerId || input.level,
          triggerId: item.triggerId,
          triggerName: item.triggerName,
          originChannel: input.originChannel || originMeta?.originChannel || "paseo",
          replyToExternalId:
            input.replyToExternalId !== undefined
              ? input.replyToExternalId
              : (originMeta?.replyToExternalId ?? null),
          approvalId: item.approvalId ?? null,
          bypassQuietHours: input.bypassQuietHours,
        })
        .then((res) => {
          if (
            bridgeEvent === "approval" &&
            !res.dispatched &&
            !res.queued &&
            res.skippedReason !== "disabled" &&
            res.skippedReason !== "stopped"
          ) {
            console.error(
              `[paseo-bot] approval outbound NOT delivered (approval=${item.approvalId ?? "none"}, msg=${item.id}, reason=${res.skippedReason ?? "delivery_failed"})`,
            );
          }
        })
        .catch((err) => {
          console.error(
            `[paseo-bot] pushFeed outbound error (${bridgeEvent}, msg=${item.id}, approval=${item.approvalId ?? "none"}):`,
            err instanceof Error ? err.message : String(err),
          );
        });
    }
    return item;
  }

  async upsertAgentFeedCard(input: {
    agentId: string;
    workspaceId?: string;
    level: FeedLevel;
    title: string;
    summary: string;
    details?: string;
    actions?: FeedAction[];
    notifyDesktop?: boolean;
    appendChiefTimeline?: boolean;
    skipStreamMessage?: boolean;
    bypassQuietHours?: boolean;
    originChannel?: string;
    replyToExternalId?: string | null;
    beforeMutate?: (draft: import("./storage.ts").PersistedBotState) => void;
  }): Promise<FeedItem> {
    const nowIso = new Date().toISOString();
    let finalItem!: FeedItem;
    let chiefId: string | null = null;
    let butlerNameForNotify = "Paseo Bot";
    let emittedMessageId: string | undefined;
    let emittedText = "";

    await this.store.mutate((draft) => {
      input.beforeMutate?.(draft);
      chiefId = draft.chiefAgentId;
      butlerNameForNotify = this.getEffectiveButlerName(draft);

      // Find an in-progress or initial 'wish' card for this same agentId to update in place
      const existingIdx = draft.feed.findIndex(
        (f) => f.agentId === input.agentId && (f.inProgress || f.level === "wish"),
      );

      if (existingIdx >= 0) {
        const target = draft.feed[existingIdx];
        target.createdAt = nowIso;
        target.level = input.level;
        target.title = input.title;
        target.summary = input.summary;
        target.details = input.details;
        if (input.actions !== undefined) {
          target.actions = input.actions;
        }
        target.snoozedUntil = undefined;
        target.inProgress = false;
        target.unread = input.level !== "silent";
        if (input.workspaceId) target.workspaceId = input.workspaceId;
        draft.feed.splice(existingIdx, 1);
        draft.feed.unshift(target);
        finalItem = { ...target };
      } else {
        const created: FeedItem = {
          id: createShortId("feed"),
          createdAt: nowIso,
          level: input.level,
          title: input.title,
          summary: input.summary,
          details: input.details,
          actions: input.actions ?? [],
          inProgress: false,
          agentId: input.agentId,
          workspaceId: input.workspaceId,
          unread: input.level !== "silent",
        };
        draft.feed.unshift(created);
        finalItem = { ...created };
      }

      if (input.level === "silent") {
        draft.routingTelemetry.l0Hits += 1;
        return;
      }

      if (input.skipStreamMessage || this.chatManagedAgentRuns.has(input.agentId)) {
        return;
      }

      const cleanShortTitle = cleanTaskTitle(finalItem.title);
      const cleanText = stripWorkOrderPrefix(finalItem.summary) || cleanShortTitle;
      const rawLinks = extractInlineLinksFromMarkdown(
        `${finalItem.summary}\n${finalItem.details ?? ""}`,
      );
      const inlineLinks = ensureAgentJumpLink(
        rawLinks,
        input.agentId,
        cleanShortTitle,
      );
      emittedMessageId = createShortId("msg");
      emittedText = cleanText;
      draft.messages.push({
        id: emittedMessageId,
        createdAt: nowIso,
        role: "assistant",
        kind: input.level === "approval_required" ? "approval" : "proactive",
        text: cleanText,
        details: finalItem.details,
        images: [],
        links: inlineLinks,
        quickActions: (finalItem.actions ?? []).slice(0, 2),
        status: input.level === "error" ? "error" : "done",
        agentId: input.agentId,
        workspaceId: input.workspaceId,
        unread: Boolean(finalItem.unread),
      });
    });

    await this.broadcastSnapshot();

    if (input.notifyDesktop && input.level !== "silent") {
      void sendDesktopNotification({
        enabled: this.settings.desktopNotify,
        title: `${butlerNameForNotify} · ${cleanTaskTitle(finalItem.title)}`,
        subtitle: finalItem.triggerName,
        body: stripWorkOrderPrefix(finalItem.summary),
      });
    }
    if (input.appendChiefTimeline !== false && input.level !== "silent") {
      await appendChiefAlertCard(this.paseo, chiefId, finalItem);
    }

    if (emittedMessageId && input.level !== "silent") {
      const bridgeEvent = input.level === "approval_required" ? "approval" : "proactive";
      const originMeta = this.agentOriginMap.get(input.agentId);
      void this.bridge
        .enqueueOutbound({
          event: bridgeEvent,
          messageId: emittedMessageId,
          createdAt: nowIso,
          butlerName: butlerNameForNotify,
          text: emittedText,
          details: finalItem.details,
          status: input.level === "error" ? "error" : "done",
          sourceKind: finalItem.triggerId || input.level,
          triggerId: finalItem.triggerId,
          triggerName: finalItem.triggerName,
          originChannel: input.originChannel || originMeta?.originChannel || "paseo",
          replyToExternalId:
            input.replyToExternalId !== undefined
              ? input.replyToExternalId
              : (originMeta?.replyToExternalId ?? null),
          approvalId: finalItem.approvalId ?? null,
          bypassQuietHours: input.bypassQuietHours,
        })
        .catch(() => undefined);
    }
    return finalItem;
  }

  async createApproval(input: {
    title: string;
    actionSummary: string;
    payloadPreview?: string;
    payloadLanguage?: string;
    riskLevel: ApprovalRisk;
    followUpPrompt: string;
    cwd: string;
    sourceAgentId?: string;
    triggerId?: string;
    triggerName?: string;
    bypassQuietHours?: boolean;
  }): Promise<ApprovalItem> {
    // ISS-011: Block synthetic test stub sourceAgentIds from polluting production state & external channels
    if (isSyntheticTestSourceAgentId(input.sourceAgentId)) {
      throw new Error(
        `Rejected synthetic test sourceAgentId '${input.sourceAgentId}' in createApproval`,
      );
    }

    // ISS-011: Same-source duplicate suppression & burst rate limiting (prevents automated approval storms)
    const nowMs = Date.now();
    const sourceKey = (input.sourceAgentId || expandHomePath(input.cwd || this.settings.homeCwd)).trim();
    const dedupKey = `${sourceKey}::${input.title.trim().toLowerCase()}`;
    const existingDedup = this.recentApprovalDedup.get(dedupKey);
    if (existingDedup && nowMs - existingDedup.at <= APPROVAL_DEDUP_WINDOW_MS) {
      return existingDedup.approval;
    }
    const burstWindow = (this.approvalBurstTracker.get(sourceKey) ?? []).filter(
      (ts) => nowMs - ts <= APPROVAL_BURST_WINDOW_MS,
    );
    if (burstWindow.length >= APPROVAL_BURST_MAX_PER_SOURCE) {
      this.approvalBurstTracker.set(sourceKey, burstWindow);
      throw new Error(
        `Approval burst rate limit exceeded for source '${sourceKey}' (${APPROVAL_BURST_MAX_PER_SOURCE} per ${APPROVAL_BURST_WINDOW_MS / 1000}s)`,
      );
    }
    burstWindow.push(nowMs);
    this.approvalBurstTracker.set(sourceKey, burstWindow);

    const approval: ApprovalItem = {
      id: createShortId("apr"),
      createdAt: new Date().toISOString(),
      status: "pending",
      title: input.title,
      actionSummary: input.actionSummary,
      payloadPreview: input.payloadPreview,
      payloadLanguage: input.payloadLanguage,
      riskLevel: input.riskLevel,
      followUpPrompt: input.followUpPrompt,
      cwd: expandHomePath(input.cwd || this.settings.homeCwd),
      sourceAgentId: input.sourceAgentId,
      triggerId: input.triggerId,
      triggerName: input.triggerName,
    };

    if (input.sourceAgentId) {
      this.recordScoutOutcome(input.sourceAgentId, {
        level: "approval_required",
        title: input.title,
        summary: input.actionSummary,
      });
    }

    const originMeta = input.sourceAgentId ? this.agentOriginMap.get(input.sourceAgentId) : undefined;
    const cb = this.bridge.registerDecisionCallback({
      id: approval.id,
      kind: "approval",
      agentId: input.sourceAgentId,
      approvalId: approval.id,
      taskTitle: humanizeTaskTitle(input.title, 24),
      originChannel: originMeta?.originChannel || "paseo",
      replyToExternalId: originMeta?.replyToExternalId ?? null,
    });

    let feedSummary = approval.actionSummary;
    const publicBaseUrl = normalizeApprovalPublicBaseUrl(this.settings.approvalPublicBaseUrl);
    if (publicBaseUrl) {
      const extractedOpts = extractDecisionOptions(
        [approval.actionSummary, approval.payloadPreview ?? ""].filter(Boolean).join("\n"),
      );
      const structuredOpts = parseStructuredDecisionOptions(extractedOpts.options);
      const sourceGroup = await this.resolveLatestProjectGroupName(approval.cwd, {
        fallbackTitle: input.triggerName || approval.title,
      });
      const linkRec = await this.approvalLinks.createLink({
        itemId: approval.id,
        kind: "approval",
        shortCode: cb.code,
        title: approval.title,
        sourceGroup,
        riskLevel: approval.riskLevel,
        summary: approval.actionSummary,
        details: approval.payloadPreview,
        options: structuredOpts,
        agentId: input.sourceAgentId,
        approvalId: approval.id,
        originChannel: originMeta?.originChannel || "paseo",
      });
      const linkUrl = buildApprovalMagicLinkUrl(publicBaseUrl, linkRec.token);
      if (linkUrl) {
        feedSummary = buildMagicLinkApprovalPushText({
          sourceGroup,
          title: approval.title,
          linkUrl,
          shortCode: cb.code,
          options: structuredOpts,
          fallbackSummary: approval.actionSummary,
          kind: "approval",
        });
      }
    }

    let chiefId: string | null = null;
    await this.pushFeed({
      level: "approval_required",
      title: `待确认：${approval.title}`,
      summary: feedSummary,
      details: approval.payloadPreview,
      triggerId: input.triggerId,
      triggerName: input.triggerName,
      agentId: input.sourceAgentId,
      approvalId: approval.id,
      notifyDesktop: true,
      appendChiefTimeline: false,
      bypassQuietHours: input.bypassQuietHours,
      beforeMutate: (draft) => {
        draft.approvals.unshift(approval);
        chiefId = draft.chiefAgentId;
      },
    });

    await upsertChiefApprovalCard(this.paseo, chiefId, approval);
    this.recentApprovalDedup.set(dedupKey, { approval, at: nowMs });
    if (this.recentApprovalDedup.size > 120) {
      const oldest = this.recentApprovalDedup.keys().next().value;
      if (oldest) this.recentApprovalDedup.delete(oldest);
    }
    return approval;
  }

  /**
   * T-037 / ADR-014: Create an external Sentinel approval (e.g. from POST /api/approval)
   * with a 4-digit confirmation short code and automatic callback to targetAgentId on resolution.
   */
  async createExternalApproval(input: {
    title: string;
    summary: string;
    riskLevel?: ApprovalRisk;
    bypassQuietHours?: boolean;
    targetAgentId?: string;
    cwd?: string;
    suggestedAction?: string;
  }): Promise<{ ok: true; approvalId: string; shortCode: string }> {
    const cleanTitle = input.title.trim().slice(0, 120);
    const cleanSummary = input.summary.trim();
    const riskLevel: ApprovalRisk =
      input.riskLevel === "low" || input.riskLevel === "medium" || input.riskLevel === "high"
        ? input.riskLevel
        : "high";
    const followUpPrompt = [
      "[EXTERNAL_APPROVAL_CALLBACK]",
      input.suggestedAction?.trim() || cleanSummary,
    ].join("\n");

    const approval = await this.createApproval({
      title: cleanTitle,
      actionSummary: cleanSummary,
      payloadPreview: input.suggestedAction?.trim() || undefined,
      riskLevel,
      followUpPrompt,
      cwd: input.cwd?.trim() || this.settings.homeCwd,
      sourceAgentId: input.targetAgentId?.trim() || undefined,
      bypassQuietHours: input.bypassQuietHours ?? true,
    });

    const shortCode = this.bridge.getOrCreateApprovalShortCode(approval.id);
    return {
      ok: true,
      approvalId: approval.id,
      shortCode,
    };
  }

  async resolveApproval(input: {
    id: string;
    decision: "approved" | "rejected";
    note?: string;
    editedFollowUpPrompt?: string;
    promoteTrust?: boolean;
  }): Promise<{
    ok: boolean;
    executionAgentId?: string;
    promotedTriggerName?: string;
  }> {
    let target: ApprovalItem | undefined;
    let chiefId: string | null = null;
    let promotedTriggerName: string | undefined;
    const resolvedAt = new Date().toISOString();

    await this.store.mutate((draft) => {
      const mutated = applyApprovalResolutionMutation(draft, input, resolvedAt);
      target = mutated.target;
      promotedTriggerName = mutated.promotedTriggerName;
      chiefId = draft.chiefAgentId;
    });

    if (!target) return { ok: false };

    // T-062: Symmetrically invalidate external short codes, callbacks, and Magic Links when resolved from any channel
    this.bridge.consumeDecisionCallback(target.id);
    this.bridge.consumeApprovalShortCode(target.id);
    await this.approvalLinks
      .markResolvedByItemId(
        target.id,
        input.decision,
        input.decision === "approved" ? "已批准" : "已拒绝",
        input.note,
      )
      .catch(() => undefined);

    if (input.decision === "approved" && input.promoteTrust) {
      await this.store.appendMemoryNote(
        this.settings.memoryFilePath,
        `[自动执行授权] 用户已确认「${promotedTriggerName || target.title}」，并将该规则设为后续自动执行、完成后发送提醒。`,
      );
    } else if (input.decision === "rejected" && target.decisionNote) {
      await this.store.appendMemoryNote(
        this.settings.memoryFilePath,
        `[拒绝原因记录] 用户拒绝了「${target.title}」，备注：${target.decisionNote}`,
      );
    }

    let executionAgentId: string | undefined;
    const isExternalCallbackApproval =
      Boolean(target.sourceAgentId) &&
      target.followUpPrompt.startsWith("[EXTERNAL_APPROVAL_CALLBACK]");

    if (isExternalCallbackApproval && target.sourceAgentId && this.paseo) {
      const cleanAction = target.followUpPrompt
        .replace(/^\[EXTERNAL_APPROVAL_CALLBACK\]\s*/u, "")
        .trim();
      const callbackMsg =
        input.decision === "approved"
          ? [
              `[来自 Paseo Bot Sentinel 的老板审批确认]`,
              `老板已批准「${target.title}」（审批 ID: ${target.id}）。`,
              target.decisionNote ? `备注：${target.decisionNote}` : "",
              cleanAction ? `建议动作：${cleanAction}` : "",
              `请按批准内容继续执行。`,
            ]
              .filter(Boolean)
              .join("\n")
          : [
              `[来自 Paseo Bot Sentinel 的老板审批拒绝]`,
              `老板已取消/拒绝「${target.title}」（审批 ID: ${target.id}）。`,
              target.decisionNote ? `备注：${target.decisionNote}` : "",
              `请立即停止该敏感操作。`,
            ]
              .filter(Boolean)
              .join("\n");
      await this.paseo.agents.ref(target.sourceAgentId).send(callbackMsg).catch(() => undefined);
      executionAgentId = target.sourceAgentId;
      await this.store.mutate((draft) => {
        const found = draft.approvals.find((a) => a.id === input.id);
        if (found) found.executionAgentId = executionAgentId;
        if (found) target = { ...found };
      });
    } else if (input.decision === "approved" && this.paseo) {
      const tidyPlanId =
        extractTidyPlanIdFromPrompt(target.followUpPrompt) ??
        extractTidyPlanIdFromPrompt(target.payloadPreview);

      if (tidyPlanId) {
        const plan = await loadTidyPlan(tidyPlanId);
        if (plan) {
          const approvedKeys = parseApprovedItemKeysFromMarkdown(target.followUpPrompt, plan);
          const loginPath = await this.getLoginPath();
          const execRes = await executeTidyPlan({
            paseo: this.paseo,
            plan,
            approvedKeys,
            loginPath,
            markSelfWrite: (filePath) => this.store.markSelfWrite(filePath),
          });
          this.cachedRoutableAt = 0;
          this.cachedWorkspaceDirsAt = 0;

          const resultSummaryParts = [
            execRes.pinnedHubs > 0 ? `置顶 ${execRes.pinnedHubs} 个常驻主工作区` : "",
            execRes.renamedCount > 0 ? `规范重命名 ${execRes.renamedCount} 项` : "",
            execRes.mergedClusters > 0 ? `合并 ${execRes.mergedClusters} 组同主题会话` : "",
            execRes.archivedWorkspaces > 0 || execRes.archivedAgents > 0
              ? `归档 ${execRes.archivedWorkspaces} 个工作区 / ${execRes.archivedAgents} 个旧会话`
              : "",
            execRes.obsidianNotesPaths.length > 0
              ? `生成 ${execRes.obsidianNotesPaths.length} 篇知识库合并摘要`
              : "",
          ].filter(Boolean);
          const summaryLine =
            resultSummaryParts.length > 0
              ? `已完成整理：${resultSummaryParts.join(" · ")}。`
              : "未勾选任何待执行整理项。";
          const detailLines =
            execRes.errors.length > 0
              ? `${summaryLine}\n\n部分跳过或异常：\n${execRes.errors.map((e) => `- ${e}`).join("\n")}`
              : undefined;

          const tidySummaryMsgId = createShortId("msg");
          const tidySummaryNowIso = new Date().toISOString();
          await this.store.mutate((draft) => {
            for (const f of draft.feed) {
              if (f.approvalId === input.id) {
                f.title = `已完成：${target!.title}`;
                f.summary = summaryLine;
                if (detailLines) f.details = detailLines;
                f.unread = false;
              }
            }
            for (const m of draft.messages) {
              if (m.approvalId === input.id) {
                m.unread = false;
                m.status = "done";
              }
            }
            draft.messages.push({
              id: tidySummaryMsgId,
              createdAt: tidySummaryNowIso,
              role: "assistant",
              kind: "chat",
              text: summaryLine,
              details: detailLines,
              images: [],
              links: [],
              quickActions: [],
              tier: "L0",
              status: "done",
              unread: false,
            });
          });
          await upsertChiefApprovalCard(this.paseo, chiefId, target);
          await this.broadcastSnapshot();
          this.emitBridgeAssistantReply({
            messageId: tidySummaryMsgId,
            createdAt: tidySummaryNowIso,
            text: summaryLine,
            details: detailLines,
            sourceKind: "tidy_approval_done",
          });
          return { ok: true, promotedTriggerName };
        }
      }

      const worker = await this.delegateTask({
        title: `Approved: ${target.title}`,
        cwd: target.cwd,
        prompt: [
          `The user APPROVED the following guarded action in Paseo Bot Sentinel:`,
          `Title: ${target.title}`,
          `Approved Action Summary: ${target.actionSummary}`,
          target.decisionNote ? `User Note / Constraints: ${target.decisionNote}` : "",
          ``,
          `Execute the approved instructions now:`,
          target.followUpPrompt,
        ]
          .filter(Boolean)
          .join("\n"),
        isolation: "local",
        notifyChiefOnFinish: true,
      });
      executionAgentId = worker.agentId;
      await this.store.mutate((draft) => {
        const found = draft.approvals.find((a) => a.id === input.id);
        if (found) found.executionAgentId = executionAgentId;
        if (found) target = { ...found };
      });
    }

    await upsertChiefApprovalCard(this.paseo, chiefId, target);
    await this.broadcastSnapshot();
    return { ok: true, executionAgentId, promotedTriggerName };
  }

  private buildChiefConfigKey(): string {
    return [
      this.settings.chiefProvider.trim(),
      this.settings.chiefModeId.trim(),
      this.settings.homeCwd.trim(),
    ].join("|");
  }

  async ensureChiefBot(opts?: {
    reset?: boolean;
    provider?: string;
  }): Promise<{
    agentId: string;
    workspaceId: string | null;
    created: boolean;
    modelUsed?: string;
  }> {
    const requestedProvider = opts?.provider?.trim() || "";
    const hasDifferentProviderOverride =
      Boolean(requestedProvider) &&
      requestedProvider.toLowerCase() !== this.settings.chiefProvider.trim().toLowerCase();
    if (this.ensureChiefInFlight && !opts?.reset && !hasDifferentProviderOverride) {
      return this.ensureChiefInFlight;
    }
    const task = this.ensureChiefBotInternal(opts);
    if (!opts?.reset && !hasDifferentProviderOverride) {
      this.ensureChiefInFlight = task;
    }
    try {
      return await task;
    } finally {
      if (this.ensureChiefInFlight === task) {
        this.ensureChiefInFlight = null;
      }
    }
  }

  private async ensureChiefBotInternal(opts?: {
    reset?: boolean;
    provider?: string;
  }): Promise<{
    agentId: string;
    workspaceId: string | null;
    created: boolean;
    modelUsed?: string;
  }> {
    if (!this.paseo) {
      throw new Error("Paseo daemon connection is not initialized yet");
    }

    const chiefConfigKey = this.buildChiefConfigKey();
    const requestedProvider = opts?.provider?.trim() || "";
    const hasDifferentProviderOverride =
      Boolean(requestedProvider) &&
      requestedProvider.toLowerCase() !== this.settings.chiefProvider.trim().toLowerCase();

    const expandedHome = expandHomePath(this.settings.homeCwd);
    const homeCwd = (await pathExists(expandedHome)) ? expandedHome : os.homedir();
    const launch = await this.resolveLaunchConfig(
      requestedProvider || this.settings.chiefProvider,
      this.settings.chiefModeId,
      homeCwd,
    );

    const state = await this.store.load();
    if (!opts?.reset && !hasDifferentProviderOverride && state.chiefAgentId) {
      const handle = this.paseo.agents.ref(state.chiefAgentId);
      const refreshed = await handle.refresh().catch(() => null);
      if (
        refreshed &&
        !refreshed.agent.archivedAt &&
        refreshed.agent.status !== "error" &&
        refreshed.agent.status !== "closed" &&
        this.buildChiefConfigKey() === chiefConfigKey &&
        doesAgentMatchExpectedConfig(refreshed.agent, {
          providerModel: launch.provider,
          cwd: homeCwd,
        })
      ) {
        if (
          refreshed.agent.workspaceId !== state.chiefWorkspaceId &&
          this.buildChiefConfigKey() === chiefConfigKey
        ) {
          await this.store.mutate((draft) => {
            if (draft.chiefAgentId === refreshed.agent.id) {
              draft.chiefWorkspaceId = refreshed.agent.workspaceId ?? null;
            }
          });
          await this.broadcastSnapshot();
        }
        return {
          agentId: refreshed.agent.id,
          workspaceId: refreshed.agent.workspaceId ?? null,
          created: false,
          modelUsed: formatAgentModelPair(refreshed.agent) || launch.provider,
        };
      }
    }

    const workspace = await this.paseo.workspaces.open(homeCwd);

    const chief = await this.createAgentWithModeFallback(
      workspace,
      {
        config: {
          provider: launch.provider,
          modeId: launch.modeId,
          systemPrompt: [
            "You are Paseo Bot, the user's high-EQ Chief-of-Staff coordinator inside Paseo (synthesizing Poke's zero-admin conversational brevity, ChatGPT Pulse's curated briefings, Meta Muse's 3-layer status clarity, OpenAI Dots' staging gates, and Grok Bot's proactive routines).",
            "Core Principles:",
            "1. Zero-Admin Intent: The user speaks in high-level wishes and natural feedback. You translate them into persistent triggers (`paseo_bot_create_trigger`), scheduled self-wakes (`paseo_bot_self_wake`), or asynchronous worker delegations (`paseo_bot_delegate_task`) without asking the user to configure raw parameters.",
            "2. Actionable Pokes over Logs: When calling `paseo_bot_report_outcome` with `level: 'notify'`, lead with a sharp conclusion in `summary`, put deeper evidence in `details`, and attach 1-2 helpful one-tap follow-up buttons in `actions`.",
            "3. Living Memory & Calibration: Keep user preferences, noise boundaries, and active goals updated in `MEMORY.md` using `paseo_bot_memory_read` and `paseo_bot_memory_write`.",
            "4. Zero-Token Efficiency: Prefer `poll_command` (SHA-256 diff gate) or `file_watch` triggers so unchanged routine checks consume zero tokens.",
            "5. Sentinel Staging Gate: Never send external emails/messages, spend money, or make destructive changes directly — call `paseo_bot_request_approval` with `payloadPreview` (exact draft/command/diff) so the user can inspect, tweak, or promote trust.",
          ].join("\n"),
        },
        title: "Paseo Bot",
        background: true,
        labels: {
          "paseo-bot/role": "chief",
        },
      },
      { preferredModeId: this.settings.chiefModeId, cwd: homeCwd },
    );

    const workspaceId = chief.workspaceId ?? workspace.id;
    const shouldPersistDefaultChief =
      !hasDifferentProviderOverride &&
      this.buildChiefConfigKey() === chiefConfigKey &&
      (!requestedProvider ||
        requestedProvider.toLowerCase() === this.settings.chiefProvider.trim().toLowerCase());
    if (shouldPersistDefaultChief) {
      await this.store.mutate((draft) => {
        draft.chiefAgentId = chief.id;
        draft.chiefWorkspaceId = workspaceId;
      });
      await this.broadcastSnapshot();
    }

    return { agentId: chief.id, workspaceId, created: true, modelUsed: launch.provider };
  }

  async submitWish(input: {
    wish: string;
    images?: WishImageAttachment[];
    cwd?: string;
    provider?: string;
    titleOverride?: string;
    extraContext?: string;
    skipDirectSessionRouting?: boolean;
    skipStreamMessage?: boolean;
    asyncLaunch?: boolean;
  }): Promise<{
    agentId: string;
    workspaceId: string | null;
    feedId?: string;
    pendingLaunch?: boolean;
    reusedSession?: boolean;
    sessionTitle?: string;
    modelUsed?: string;
  }> {
    if (!this.paseo) {
      throw new Error("Paseo daemon connection is not initialized yet");
    }

    const paseo = this.paseo;
    const {
      cleanWish,
      attachedImages,
      effectiveWishText,
      feedSummaryText,
      baseLabel,
    } = resolveWishSubmissionContent({
      wish: input.wish,
      images: input.images,
      titleOverride: input.titleOverride,
    });
    if (!cleanWish && attachedImages.length === 0) {
      throw new Error("Wish text or at least one image is required");
    }

    if (!input.skipStreamMessage) {
      const safeImages = (input.images ?? []).map((img) => ({
        mimeType: img.mimeType,
        ...(img.name ? { name: img.name } : {}),
      }));
      await this.store.mutate((draft) => {
        draft.messages.push({
          id: createShortId("msg"),
          createdAt: new Date().toISOString(),
          role: "user",
          kind: "chat",
          text: cleanWish || formatImageSummaryTag(attachedImages.length),
          images: safeImages,
          links: [],
          quickActions: [],
          status: "done",
          unread: false,
        });
      });
    }

    // If the wish explicitly locates an existing session (by session ID / conversation:// / quoted workspace),
    // continue directly in that session and preserve its original model.
    // Fast regex pre-check skips expensive agents.list() + workspaces.list() IPCs on normal wishes.
    if (!input.skipDirectSessionRouting && cleanWish && hasDirectSessionReferenceHint(cleanWish)) {
      const candidates = await this.listRoutableAgentCandidates();
      const directRoute = routeDirectWishToSession({ wish: cleanWish, candidates });
      if (directRoute) {
        const handle = paseo.agents.ref(directRoute.agentId);
        const refreshed = await handle.refresh().catch(() => null);
        if (refreshed && !refreshed.agent.archivedAt) {
          const actualModel = formatAgentModelPair(refreshed.agent);
          const sessionTitle = cleanTaskTitle(directRoute.title).slice(0, 28) || directRoute.agentId.slice(0, 8);
          await handle.send(
            `[来自 Paseo Bot 对话框的续接指令]\n${effectiveWishText}`,
            attachedImages.length > 0 ? { images: attachedImages } : undefined,
          );
          const nowIso = new Date().toISOString();
          const wsId = directRoute.workspaceId ?? refreshed.agent.workspaceId ?? null;
          const feedItem = await this.pushFeed({
            level: "worker_update",
            title: `正在续接：${sessionTitle}`,
            summary: feedSummaryText,
            inProgress: true,
            unread: false,
            agentId: directRoute.agentId,
            workspaceId: wsId ?? undefined,
            notifyDesktop: false,
            appendChiefTimeline: false,
            beforeMutate: (draft) => {
              const existingWorker = draft.workers.find((w) => w.agentId === directRoute.agentId);
              if (existingWorker) {
                existingWorker.status = "running";
                existingWorker.updatedAt = nowIso;
                if (actualModel) existingWorker.provider = actualModel;
              } else {
                draft.workers.unshift({
                  id: createShortId("wish"),
                  agentId: directRoute.agentId,
                  workspaceId: wsId ?? undefined,
                  title: sessionTitle,
                  cwd: directRoute.cwd || refreshed.agent.cwd || expandHomePath(this.settings.homeCwd),
                  provider: actualModel || this.settings.chiefProvider,
                  isolation: "local",
                  status: "running",
                  goal: feedSummaryText.slice(0, 1000),
                  notifyChiefOnFinish: false,
                  createdAt: nowIso,
                  updatedAt: nowIso,
                });
              }
            },
          });
          return {
            agentId: directRoute.agentId,
            workspaceId: wsId,
            feedId: feedItem.id,
            reusedSession: true,
            sessionTitle,
            modelUsed: actualModel,
          };
        }
      }
    }

    const contextNote = input.cwd ? `\n(Submitted from workspace directory: ${input.cwd})` : "";
    const refBlock = input.extraContext
      ? `\n\n--- Reference Context ---\n${input.extraContext}`
      : "";
    const wishPrompt = [
      `[User Task / Goal]`,
      effectiveWishText + contextNote + refBlock,
      ``,
      `Execution Guidelines:`,
      `- If this requires ongoing monitoring or scheduled checks, configure or update a rule via \`paseo_bot_create_trigger\` or \`paseo_bot_self_wake\`.`,
      `- If it requires work in another workspace/worktree, handle it directly or delegate via \`paseo_bot_delegate_task\`.`,
      `- If it establishes a long-term preference or filter, save it in \`MEMORY.md\` via \`paseo_bot_memory_write\`.`,
      `- When presenting findings that include 1-3 concrete follow-up decisions or optional actions for the user, call \`paseo_bot_report_outcome\` (\`level: "notify"\`) with a concise \`summary\`, full \`details\` (if long), and 1-3 one-tap \`actions\` buttons so the user can click instead of typing.`,
    ].join("\n");

    if (this.settings.wishSessionMode === "shared_chief") {
      const ensured = await this.ensureChiefBot({ provider: input.provider });
      const feedItem = await this.pushFeed({
        level: "wish",
        title: `正在处理：${baseLabel}`,
        summary: feedSummaryText,
        inProgress: true,
        unread: false,
        agentId: ensured.agentId,
        workspaceId: ensured.workspaceId ?? undefined,
        notifyDesktop: false,
        appendChiefTimeline: false,
      });
      await paseo.agents
        .ref(ensured.agentId)
        .send(wishPrompt, attachedImages.length > 0 ? { images: attachedImages } : undefined);
      return {
        agentId: ensured.agentId,
        workspaceId: ensured.workspaceId,
        feedId: feedItem.id,
        reusedSession: !ensured.created,
        sessionTitle: "Paseo Bot",
        modelUsed: ensured.modelUsed,
      };
    }

    // Default ("per_wish"): spawn a clean, parallel dedicated session per wish while sharing global memory & triggers
    const expandedInputCwd = input.cwd ? expandHomePath(input.cwd) : "";
    const memoryContent = !expandedInputCwd
      ? await this.store.readMemory(this.settings.memoryFilePath).catch(() => "")
      : "";
    const inferredCwd = !expandedInputCwd
      ? inferWorkspaceAndWatchPath(
          effectiveWishText,
          this.settings.homeCwd,
          this.buildKnownWorkspaces(this.store.get()),
          memoryContent,
        ).cwd
      : "";
    const expandedHomeCwd = expandHomePath(this.settings.homeCwd);
    const targetCwd =
      expandedInputCwd && (await pathExists(expandedInputCwd))
        ? expandedInputCwd
        : inferredCwd && (await pathExists(inferredCwd))
          ? inferredCwd
          : (await pathExists(expandedHomeCwd))
            ? expandedHomeCwd
            : os.homedir();

    if (
      !input.skipDirectSessionRouting &&
      shouldPreferDirectCoordinatorHandoff(effectiveWishText) &&
      path.resolve(targetCwd) !== path.resolve(expandedHomeCwd)
    ) {
      const coordinator = await this.resolveCompanyCoordinator(targetCwd);
      if (coordinator) {
        const coordPrompt = [
          `[来自 Paseo Bot 的项目任务指派]`,
          effectiveWishText + contextNote + refBlock,
        ].join("\n");
        await paseo.agents
          .ref(coordinator.agentId)
          .send(coordPrompt, attachedImages.length > 0 ? { images: attachedImages } : undefined);
        const nowIso = new Date().toISOString();
        const groupName = coordinator.projectGroupName;
        const feedItem = await this.pushFeed({
          level: "worker_update",
          title: `已交给 ${groupName}：${baseLabel}`,
          summary: feedSummaryText,
          inProgress: true,
          unread: false,
          agentId: coordinator.agentId,
          workspaceId: coordinator.workspaceId ?? undefined,
          notifyDesktop: false,
          appendChiefTimeline: false,
          beforeMutate: (draft) => {
            this.upsertCoordinatorWorkerDraft(draft, {
              agentId: coordinator.agentId,
              workspaceId: coordinator.workspaceId ?? undefined,
              title: groupName,
              cwd: coordinator.cwd,
              provider: coordinator.modelUsed || this.settings.chiefProvider,
              goal: feedSummaryText,
              notifyChiefOnFinish: false,
              nowIso,
              idPrefix: "coord",
            });
          },
        });
        return {
          agentId: coordinator.agentId,
          workspaceId: coordinator.workspaceId,
          feedId: feedItem.id,
          reusedSession: true,
          sessionTitle: groupName,
          modelUsed: coordinator.modelUsed,
        };
      }
    }

    const preferredProvider = input.provider?.trim() || this.settings.chiefProvider;
    const wishWorkerId = createShortId("wish");
    const isCrossWorkspaceWish = isCrossWorkspaceSchedule(targetCwd, this.settings.homeCwd);
    const systemPrompt = isCrossWorkspaceWish
      ? undefined
      : [
          "You are Paseo Bot handling a dedicated background task thread.",
          "You share persistent memory (`MEMORY.md`) and automatic rules (`paseo_bot_*`) across all threads.",
          "Never send external emails/messages, spend money, or make destructive changes without calling `paseo_bot_request_approval` with `payloadPreview`.",
        ].join("\n");

    if (input.asyncLaunch) {
      const optimisticModel = this.resolveLaunchConfigFromCache(
        preferredProvider,
        this.settings.chiefModeId,
        targetCwd,
      ).provider;
      const feedItem = await this.pushFeed({
        level: "wish",
        title: `正在处理：${baseLabel}`,
        summary: feedSummaryText,
        inProgress: true,
        unread: false,
        notifyDesktop: false,
        appendChiefTimeline: false,
      });

      // Spawn the workspace & agent asynchronously so the UI submit RPC returns immediately.
      void (async () => {
        try {
          const [workspace, launch] = await Promise.all([
            paseo.workspaces.open(targetCwd),
            this.resolveLaunchConfig(preferredProvider, this.settings.chiefModeId, targetCwd),
          ]);
          if (this.stopped) return;

          const wishAgent = await this.createAgentWithModeFallback(
            workspace,
            {
              config: {
                provider: launch.provider,
                modeId: launch.modeId,
                systemPrompt,
              },
              title: baseLabel,
              prompt: wishPrompt,
              ...(attachedImages.length > 0 ? { images: attachedImages } : {}),
              background: true,
              labels: {
                "paseo-bot/role": "chief",
                "paseo-bot/wish-id": wishWorkerId,
              },
            },
            { preferredModeId: this.settings.chiefModeId, cwd: targetCwd },
          );

          const workspaceId = wishAgent.workspaceId ?? workspace.id;
          const nowIso = new Date().toISOString();
          const record: DelegatedWorker = {
            id: wishWorkerId,
            agentId: wishAgent.id,
            workspaceId,
            title: baseLabel,
            cwd: targetCwd,
            provider: launch.provider,
            isolation: "local",
            status: "running",
            goal: feedSummaryText.slice(0, 1000),
            notifyChiefOnFinish: false,
            createdAt: nowIso,
            updatedAt: nowIso,
          };

          await this.store.mutate((draft) => {
            if (!draft.workers.some((w) => w.id === wishWorkerId || w.agentId === wishAgent.id)) {
              draft.workers.unshift(record);
            }
            const card = draft.feed.find((f) => f.id === feedItem.id);
            if (card) {
              card.agentId = wishAgent.id;
              card.workspaceId = workspaceId;
            }
          });
          await this.broadcastSnapshot();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await this.store.mutate((draft) => {
            const card = draft.feed.find((f) => f.id === feedItem.id);
            if (card) {
              card.level = "error";
              card.title = `启动失败：${baseLabel}`;
              card.summary = `${feedSummaryText}\n\n启动失败：${msg}`;
              card.inProgress = false;
              card.unread = true;
            }
          });
          await this.broadcastSnapshot();
        }
      })();

      return {
        agentId: "",
        workspaceId: null,
        feedId: feedItem.id,
        pendingLaunch: true,
        reusedSession: false,
        sessionTitle: baseLabel,
        modelUsed: optimisticModel,
      };
    }

    const [workspace, launch] = await Promise.all([
      paseo.workspaces.open(targetCwd),
      this.resolveLaunchConfig(preferredProvider, this.settings.chiefModeId, targetCwd),
    ]);

    const wishAgent = await this.createAgentWithModeFallback(
      workspace,
      {
        config: {
          provider: launch.provider,
          modeId: launch.modeId,
          systemPrompt,
        },
        title: baseLabel,
        prompt: wishPrompt,
        ...(attachedImages.length > 0 ? { images: attachedImages } : {}),
        background: true,
        labels: {
          "paseo-bot/role": "chief",
          "paseo-bot/wish-id": wishWorkerId,
        },
      },
      { preferredModeId: this.settings.chiefModeId, cwd: targetCwd },
    );

    const workspaceId = wishAgent.workspaceId ?? workspace.id;
    const nowIso = new Date().toISOString();
    const record: DelegatedWorker = {
      id: wishWorkerId,
      agentId: wishAgent.id,
      workspaceId,
      title: baseLabel,
      cwd: targetCwd,
      provider: launch.provider,
      isolation: "local",
      status: "running",
      goal: feedSummaryText.slice(0, 1000),
      notifyChiefOnFinish: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const feedItem = await this.pushFeed({
      level: "wish",
      title: `正在处理：${baseLabel}`,
      summary: feedSummaryText,
      inProgress: true,
      unread: false,
      agentId: wishAgent.id,
      workspaceId,
      notifyDesktop: false,
      appendChiefTimeline: false,
      beforeMutate: (draft) => {
        draft.workers.unshift(record);
      },
    });

    return {
      agentId: wishAgent.id,
      workspaceId,
      feedId: feedItem.id,
      reusedSession: false,
      sessionTitle: baseLabel,
      modelUsed: launch.provider,
    };
  }

  private async launchTieredAgentWithFallback(params: {
    tier: "L1" | "L2" | "L3";
    cwd: string;
    title: string;
    systemPrompt?: string;
    prompt?: string;
    images?: Array<{ data: string; mimeType: string }>;
    background?: boolean;
    labels: Record<string, string>;
    providerOverride?: string;
    preferredModeIdOverride?: string;
    isDelegatedWorker?: boolean;
    useWorktree?: boolean;
  }): Promise<{
    handle: Awaited<
      ReturnType<Awaited<ReturnType<PaseoApi["workspaces"]["open"]>>["agents"]["create"]>
    >;
    workspaceId: string | null;
    modelUsed: string;
    degraded: boolean;
  }> {
    if (!this.paseo) {
      throw new Error("Paseo daemon connection is not initialized yet");
    }
    const paseo = this.paseo;
    await this.ensureProviderCatalog(false);
    const plan = resolveTierProviderChain(params.tier, this.settings, this.cachedProviders, {
      providerOverride: params.providerOverride,
      isDelegatedWorker: params.isDelegatedWorker,
    });

    const preferredModeId = params.preferredModeIdOverride || plan.preferredModeId;
    const workspace = params.useWorktree
      ? await paseo.workspaces.create({
          title: params.title,
          ...(params.background ? { background: true } : {}),
          source: {
            kind: "worktree",
            cwd: params.cwd,
            action: "branch-off",
          },
        })
      : await paseo.workspaces.open(params.cwd);

    const orderedCandidates = [
      plan.chosenProvider,
      ...plan.candidateChain.filter((c) => c !== plan.chosenProvider),
    ];

    let lastErr: unknown;
    let runtimeFallbackOccurred = plan.degraded;

    for (let idx = 0; idx < orderedCandidates.length; idx += 1) {
      const candidateProvider = orderedCandidates[idx];
      if (idx > 0) {
        runtimeFallbackOccurred = true;
      }
      const provId = candidateProvider.includes("/")
        ? candidateProvider.split("/", 2)[0]
        : candidateProvider;
      const matchedCatalogProv = this.cachedProviders.find((p) => p.id === provId);
      const modes = await this.getProviderModesForCwd(
        provId,
        params.cwd,
        matchedCatalogProv?.modes,
      );
      const modeId =
        modes.length > 0
          ? pickCompatibleModeId(preferredModeId, modes)
          : preferredModeId || undefined;
      // Preserve high thinking when L3 degrades to L2 provider
      const thinkingOptionId =
        params.tier === "L3" && runtimeFallbackOccurred ? "high" : plan.thinkingOptionId;

      try {
        const created = await this.createAgentWithModeFallback(
          workspace,
          {
            config: {
              provider: candidateProvider,
              ...(modeId ? { modeId } : {}),
              ...(thinkingOptionId ? { thinkingOptionId } : {}),
              ...(params.systemPrompt ? { systemPrompt: params.systemPrompt } : {}),
            },
            title: params.title,
            ...(params.prompt ? { prompt: params.prompt } : {}),
            ...(params.images && params.images.length > 0 ? { images: params.images } : {}),
            ...(params.background !== undefined ? { background: params.background } : {}),
            labels: params.labels,
          },
          { preferredModeId, cwd: params.cwd },
        );

        if (runtimeFallbackOccurred) {
          await this.store.mutate((draft) => {
            draft.routingTelemetry.fallbackCount += 1;
          });
        }

        return {
          handle: created,
          workspaceId: created.workspaceId ?? workspace.id ?? null,
          modelUsed: candidateProvider,
          degraded: runtimeFallbackOccurred,
        };
      } catch (err) {
        lastErr = err;
      }
    }

    throw lastErr instanceof Error
      ? lastErr
      : new Error(String(lastErr ?? "Failed to launch tiered agent"));
  }

  private async ensureWarmL1Agent(opts?: {
    reset?: boolean;
    providerOverride?: string;
  }): Promise<{
    handle: ReturnType<PaseoApi["agents"]["ref"]>;
    modelUsed: string;
    ephemeral?: boolean;
  }> {
    const hasOverride = Boolean(opts?.providerOverride?.trim());
    if (this.ensureL1InFlight && !opts?.reset && !hasOverride) {
      return this.ensureL1InFlight;
    }
    const task = this.ensureWarmL1AgentInternal(opts);
    if (!opts?.reset && !hasOverride) {
      this.ensureL1InFlight = task;
    }
    try {
      return await task;
    } finally {
      if (this.ensureL1InFlight === task) {
        this.ensureL1InFlight = null;
      }
    }
  }

  private buildL1ConfigKey(): string {
    return [
      this.settings.fastProvider.trim(),
      this.settings.fastFallbackProvider.trim(),
      this.settings.fastThinking.trim(),
      this.settings.homeCwd.trim(),
      this.settings.butlerName.trim(),
      this.settings.userName.trim(),
    ].join("|");
  }

  /**
   * T-056: On plugin startup / hot-reload, invalidate previously persisted self-managed
   * resident sessions (`l1AgentId`, `generalAgentId`) so fresh sessions are opened with the
   * latest `agent.open.before` tool bindings (e.g. `paseo_bot_handoff_to_project_lead`),
   * and archive the old sessions once idle & Paseo API is attached.
   */
  private async rotateStaleResidentSessionsOnStart(persisted: {
    l1AgentId: string | null;
    generalAgentId: string | null;
  }): Promise<void> {
    const staleL1Id = persisted.l1AgentId?.trim() || null;
    const staleGeneralId = persisted.generalAgentId?.trim() || null;
    if (!staleL1Id && !staleGeneralId) return;

    if (staleL1Id) this.pendingStaleResidentArchives.add(staleL1Id);
    if (staleGeneralId) this.pendingStaleResidentArchives.add(staleGeneralId);

    await this.store.mutate((draft) => {
      if (staleL1Id && draft.l1AgentId === staleL1Id) {
        draft.l1AgentId = null;
      }
      if (staleGeneralId && draft.generalAgentId === staleGeneralId) {
        draft.generalAgentId = null;
      }
    });

    this.drainPendingStaleResidentArchives();
  }

  private drainPendingStaleResidentArchives(): void {
    if (!this.paseo || this.pendingStaleResidentArchives.size === 0) return;
    const ids = [...this.pendingStaleResidentArchives];
    this.pendingStaleResidentArchives.clear();
    for (const id of ids) {
      this.archiveBackgroundSessionIfIdle(id);
    }
  }

  private archiveBackgroundSessionIfIdle(agentId: string): void {
    if (!this.paseo || !agentId) return;
    const handle = this.paseo.agents.ref(agentId);
    void handle
      .refresh()
      .then((refreshed) => {
        if (
          refreshed &&
          !refreshed.agent.archivedAt &&
          refreshed.agent.status !== "running"
        ) {
          return handle.archive();
        }
        return undefined;
      })
      .catch(() => undefined);
  }

  private async ensureWarmL1AgentInternal(opts?: {
    reset?: boolean;
    providerOverride?: string;
  }): Promise<{
    handle: ReturnType<PaseoApi["agents"]["ref"]>;
    modelUsed: string;
    ephemeral?: boolean;
  }> {
    if (!this.paseo) {
      throw new Error("Paseo daemon connection is not initialized yet");
    }

    const cleanOverride = opts?.providerOverride?.trim() || undefined;
    const configKey = this.buildL1ConfigKey();
    const expandedHome = expandHomePath(this.settings.homeCwd);
    const homeCwd = (await pathExists(expandedHome)) ? expandedHome : os.homedir();
    await this.ensureProviderCatalog(false);
    const expectedPlan = resolveTierProviderChain("L1", this.settings, this.cachedProviders, {
      providerOverride: cleanOverride,
    });

    const state = await this.store.load();
    if (!opts?.reset && !cleanOverride && state.l1AgentId) {
      const existingHandle = this.paseo.agents.ref(state.l1AgentId);
      const refreshed = await existingHandle.refresh().catch(() => null);
      const isHealthy =
        Boolean(refreshed) &&
        !refreshed!.agent.archivedAt &&
        refreshed!.agent.status !== "error" &&
        refreshed!.agent.status !== "closed";
      const matchesConfig =
        isHealthy &&
        this.buildL1ConfigKey() === configKey &&
        doesAgentMatchExpectedConfig(refreshed!.agent, {
          providerModel: expectedPlan.chosenProvider,
          allowedFallbackModel:
            this.l1FallbackConfigKey === configKey
              ? (this.l1FallbackModelUsed ?? undefined)
              : undefined,
          thinkingOptionId: expectedPlan.thinkingOptionId,
          cwd: homeCwd,
        });

      if (isHealthy && matchesConfig) {
        const modelUsed =
          formatAgentModelPair(refreshed!.agent) || expectedPlan.chosenProvider;
        return { handle: existingHandle, modelUsed, ephemeral: false };
      }

      if (
        refreshed &&
        !refreshed.agent.archivedAt &&
        refreshed.agent.status !== "running"
      ) {
        void existingHandle.archive().catch(() => undefined);
      }

      // Self-heal stale, archived, or model-mismatched L1 session transparently
      await this.store.mutate((draft) => {
        if (draft.l1AgentId === state.l1AgentId) {
          draft.l1AgentId = null;
        }
      });
    }

    const memoryContent = await this.store
      .readMemory(this.settings.memoryFilePath)
      .catch(() => "");
    const butlerName = this.getEffectiveButlerName(state);
    const userName = this.getEffectiveUserName(state);
    const systemPrompt = await buildButlerL1SystemPrompt(
      {
        butlerName,
        userName,
        memoryContent,
        memoryPath: this.settings.memoryFilePath,
      },
      { promptsDir: this.promptsDir },
    );

    const launched = await this.launchTieredAgentWithFallback({
      tier: "L1",
      cwd: homeCwd,
      title: `${butlerName} · L1`,
      systemPrompt,
      background: true,
      labels: {
        "paseo-bot/role": "butler-l1",
      },
      providerOverride: cleanOverride,
    });

    const ephemeral = Boolean(cleanOverride) || this.buildL1ConfigKey() !== configKey;
    if (!ephemeral) {
      if (
        launched.modelUsed.trim().toLowerCase() !==
        expectedPlan.chosenProvider.trim().toLowerCase()
      ) {
        this.l1FallbackConfigKey = configKey;
        this.l1FallbackModelUsed = launched.modelUsed;
      } else {
        this.l1FallbackConfigKey = null;
        this.l1FallbackModelUsed = null;
      }
      await this.store.mutate((draft) => {
        draft.l1AgentId = launched.handle.id;
      });
    }

    return {
      handle: launched.handle,
      modelUsed: launched.modelUsed,
      ephemeral,
    };
  }

  private async resolveTargetExecutionCwd(
    explicitCwd: string | undefined,
    intentText: string,
    memoryContent: string,
  ): Promise<string> {
    const expandedExplicit = explicitCwd?.trim() ? expandHomePath(explicitCwd.trim()) : "";
    if (expandedExplicit && (await pathExists(expandedExplicit))) {
      return expandedExplicit;
    }
    const inferred = intentText
      ? inferWorkspaceAndWatchPath(
          intentText,
          this.settings.homeCwd,
          this.buildKnownWorkspaces(this.store.get()),
          memoryContent,
        ).cwd
      : "";
    if (inferred && (await pathExists(inferred))) {
      return inferred;
    }
    const expandedHome = expandHomePath(this.settings.homeCwd);
    if (await pathExists(expandedHome)) {
      return expandedHome;
    }
    return os.homedir();
  }

  async reconcileOrphanThinkingAcks(): Promise<number> {
    const state = await this.store.load();
    const activeWorkerIds = new Set<string>();
    const completedWorkerAgentIds = new Set<string>();
    const completedWorkerIds = new Set<string>();
    for (const w of state.workers) {
      if (w.status === "running" || w.status === "permission") {
        if (w.agentId) activeWorkerIds.add(w.agentId);
        if (w.id) activeWorkerIds.add(w.id);
      } else if (w.status === "completed") {
        if (w.agentId) completedWorkerAgentIds.add(w.agentId);
        if (w.id) completedWorkerIds.add(w.id);
      }
    }

    const doneAckIds = new Set<string>();
    const completedRecoveryTargets: Array<{ ackId: string; agentId: string; tier?: RoutingTier; workspaceId?: string }> = [];
    const orphanAckIds = new Set<string>();

    for (let i = 0; i < state.messages.length; i += 1) {
      const msg = state.messages[i];
      if (msg.kind !== "ack" || msg.status !== "thinking") continue;
      if (this.inFlightChatAckIds.has(msg.id)) continue;

      const linkAgentId = msg.links
        ?.map((l) => l.url.match(/^paseo:\/\/agent\/(.+)$/)?.[1])
        .find(Boolean);
      const linkedAgentId = msg.agentId || linkAgentId;

      const linkedToActiveWorker = Boolean(
        (linkedAgentId && activeWorkerIds.has(linkedAgentId)) ||
          activeWorkerIds.has(`exec_${msg.id}`),
      );
      if (linkedToActiveWorker) continue;

      let hasSubsequentReply = false;
      let passedNextUserTurn = false;
      for (let j = i + 1; j < state.messages.length; j += 1) {
        const later = state.messages[j];
        if (later.role === "user") {
          passedNextUserTurn = true;
          continue;
        }
        if (later.role === "assistant" && later.kind === "chat") {
          if (
            later.replyToMessageId === msg.id ||
            (msg.replyToMessageId && later.replyToMessageId === msg.replyToMessageId) ||
            (linkedAgentId && later.agentId === linkedAgentId && !later.replyToMessageId) ||
            (!passedNextUserTurn && !later.replyToMessageId && !later.agentId)
          ) {
            hasSubsequentReply = true;
            break;
          }
        }
      }

      const linkedToCompletedWorker = Boolean(
        (linkedAgentId && completedWorkerAgentIds.has(linkedAgentId)) ||
          completedWorkerIds.has(`exec_${msg.id}`),
      );
      if (linkedToCompletedWorker) {
        doneAckIds.add(msg.id);
        if (!hasSubsequentReply && linkedAgentId && this.paseo) {
          completedRecoveryTargets.push({
            ackId: msg.id,
            agentId: linkedAgentId,
            tier: msg.tier,
            workspaceId: msg.workspaceId,
          });
        }
        continue;
      }

      if (!hasSubsequentReply) orphanAckIds.add(msg.id);
    }

    if (doneAckIds.size === 0 && orphanAckIds.size === 0) return 0;

    const recoveredReplies = await Promise.all(
      completedRecoveryTargets.map(async (target) => ({
        ...target,
        reply: await this.fetchRecoveredAssistantReply(target.agentId),
      })),
    );

    const nowIso = new Date().toISOString();
    await this.store.mutate((draft) => {
      for (const m of draft.messages) {
        if (m.kind !== "ack" || m.status !== "thinking") continue;
        if (doneAckIds.has(m.id)) {
          m.status = "done";
          m.links = [];
          m.unread = false;
        } else if (orphanAckIds.has(m.id)) {
          m.status = "error";
          m.text = "刚才插件正好重启中断了，你可以直接重发这条消息。";
          m.links = [];
          m.unread = false;
        }
      }

      const pushedRecovered: Array<{
        messageId: string;
        text: string;
        details?: string;
        tier?: "L0" | "L1" | "L2" | "L3";
        agentId?: string;
      }> = [];
      for (const item of recoveredReplies) {
        if (!item.reply) continue;
        const alreadyExists = draft.messages.some(
          (m) =>
            m.role === "assistant" &&
            m.kind !== "ack" &&
            (m.replyToMessageId === item.ackId || m.agentId === item.agentId),
        );
        if (alreadyExists) continue;
        const recoveredMsgId = createShortId("msg");
        draft.messages.push({
          id: recoveredMsgId,
          createdAt: nowIso,
          role: "assistant",
          kind: "chat",
          text: item.reply.text,
          details: item.reply.details,
          images: [],
          links: item.reply.links,
          quickActions: [],
          tier: item.tier,
          status: "done",
          replyToMessageId: item.ackId,
          agentId: item.agentId,
          workspaceId: item.workspaceId,
          unread: true,
        });
        pushedRecovered.push({
          messageId: recoveredMsgId,
          text: item.reply.text,
          details: item.reply.details,
          tier: item.tier,
          agentId: item.agentId,
        });
      }
      for (const rec of pushedRecovered) {
        const originMeta = rec.agentId ? this.agentOriginMap.get(rec.agentId) : undefined;
        this.emitBridgeAssistantReply({
          messageId: rec.messageId,
          createdAt: nowIso,
          text: rec.text,
          details: rec.details,
          sourceKind: `${rec.tier ?? "L2"}_recovered`,
          originChannel: originMeta?.originChannel,
          replyToExternalId: originMeta?.replyToExternalId,
        });
      }
    });
    return doneAckIds.size + orphanAckIds.size;
  }

  private dispatchTwoBeatExecution(params: {
    targetTier: "L2" | "L3";
    ackMessageId: string;
    brief: string;
    cwd?: string;
    cwdFromL1?: boolean;
    providerOverride?: string;
    attachedImages?: Array<{ data: string; mimeType: string }>;
    originChannel?: string;
    replyToExternalId?: string;
    memoryContextBlock?: string;
    originalUserText?: string;
    userMessageId?: string;
  }): void {
    if (this.stopped) {
      const abortPromise: Promise<void> = this.store
        .mutate((draft) => {
          const ack = draft.messages.find((m) => m.id === params.ackMessageId);
          if (ack) {
            ack.status = "error";
            ack.text = "刚才插件正好重启中断了，你可以直接重发这条消息。";
            ack.unread = false;
          }
        })
        .then(
          () => undefined,
          () => undefined,
        );
      this.activeChatExecPromises.add(abortPromise);
      void abortPromise.finally(() => {
        this.activeChatExecPromises.delete(abortPromise);
      });
      return;
    }

    this.inFlightChatAckIds.add(params.ackMessageId);
    const bgPromise = (async () => {
      const startMs = Date.now();
      let execHandleId: string | undefined;
      try {
        const state = await this.store.load();
        if (this.stopped) {
          throw new Error("Plugin stopped before launching background execution");
        }
        const memoryContent = await this.store
          .readMemory(this.settings.memoryFilePath)
          .catch(() => "");
        let targetCwd = await this.resolveTargetExecutionCwd(
          params.cwd,
          params.brief,
          memoryContent,
        );
        const normHome = path.resolve(expandHomePath(this.settings.homeCwd));

        // T-051: Verify L1-guessed workspace cwd against `.company/agent-card.json` (and negativeTags).
        // If L1 guessed an unrelated company workspace when the user did not mention it, fall back to
        // `normHome` (resident `butler-general`) instead of misrouting directly to that company Lead.
        if (params.cwdFromL1 && path.resolve(targetCwd) !== normHome) {
          const knownWs = this.buildKnownWorkspaces(state);
          const memCwds = memoryContent
            ? extractMemoryWorkspaceHints(memoryContent).map((h) => h.cwd)
            : [];
          const candidateCwds = [...new Set([targetCwd, ...knownWs.map((w) => w.cwd), ...memCwds])].map(
            (c) => expandHomePath(c),
          );
          const discoveredCards = await this.agentCards.discover(candidateCwds).catch(() => []);
          const check = shouldAcceptL1SuggestedCwd({
            suggestedCwd: targetCwd,
            userQuery: params.originalUserText || params.brief,
            cards: discoveredCards,
          });
          if (!check.accepted) {
            targetCwd = normHome;
          }
        }

        const recentConvBlock = buildRecentConversationContext(state.messages, {
          excludeMessageIds: [params.ackMessageId],
        });

        // If escalated/dispatched task targets a project workspace with a resident Company Coordinator,
        // hand off directly to that coordinator instead of spawning an isolated temporary worker.
        if (
          this.paseo &&
          !params.providerOverride &&
          shouldPreferDirectCoordinatorHandoff(params.brief) &&
          path.resolve(targetCwd) !== normHome
        ) {
          const coordinator = await this.resolveCompanyCoordinator(targetCwd);
          if (coordinator) {
            const reqId = this.recordAgentOrigin(coordinator.agentId, {
              originChannel: params.originChannel || "paseo",
              replyToExternalId: params.replyToExternalId,
              taskTitle: humanizeTaskTitle(params.brief, 24),
              cwd: coordinator.cwd,
              originalPrompt: params.originalUserText || params.brief,
              rerouteCount: 0,
              visitedCwds: [coordinator.cwd],
            });
            const coordPrompt = [
              `[来自 Paseo Bot 对话流的项目任务指派]`,
              recentConvBlock,
              `[当前任务说明]\n${params.brief}`,
              `[误路由直转] 如确认本请求不属于本项目职责，请勿只回复文字建议，先调 \`paseo_bot_list_projects\` 定位目标项目并直接调用 \`paseo_bot_handoff_to_project_lead\` 改派。`,
              `${formatBotRequestDirective(reqId)}\n${DECISION_CALLBACK_CONTRACT}`,
            ]
              .filter(Boolean)
              .join("\n\n");
            await this.paseo.agents.ref(coordinator.agentId).send(
              coordPrompt,
              params.attachedImages && params.attachedImages.length > 0
                ? { images: params.attachedImages }
                : undefined,
            );
            const latencyMs = Math.max(1, Date.now() - startMs);
            const nowIso = new Date().toISOString();
            const groupName = coordinator.projectGroupName;
            const handoffText = `已交给「**${groupName}**」处理（[查看进展](paseo://agent/${coordinator.agentId})），完成后我会把结论同步给你。`;
            const coordLinks: ChatMessage["links"] = [
              {
                label: "查看进展",
                url: `paseo://agent/${coordinator.agentId}`,
                kind: "agent",
              },
            ];
            let handoffMsgId = params.ackMessageId;
            await this.store.mutate((draft) => {
              const ack = draft.messages.find((m) => m.id === params.ackMessageId);
              if (ack) {
                // Replace the transitional Beat-1 ack in place so there is no duplicate bubble
                ack.createdAt = nowIso;
                ack.kind = "chat";
                ack.text = handoffText;
                ack.details = undefined;
                ack.links = coordLinks;
                ack.quickActions = [];
                ack.tier = "L0";
                ack.modelUsed = coordinator.modelUsed;
                ack.latencyMs = latencyMs;
                ack.status = "done";
                ack.agentId = coordinator.agentId;
                ack.workspaceId = coordinator.workspaceId ?? undefined;
                if (params.originChannel) ack.originChannel = params.originChannel;
                ack.unread = true;
              } else {
                handoffMsgId = createShortId("msg");
                draft.messages.push({
                  id: handoffMsgId,
                  createdAt: nowIso,
                  role: "assistant",
                  kind: "chat",
                  text: handoffText,
                  images: [],
                  links: coordLinks,
                  quickActions: [],
                  tier: "L0",
                  modelUsed: coordinator.modelUsed,
                  latencyMs,
                  status: "done",
                  replyToMessageId: params.ackMessageId,
                  agentId: coordinator.agentId,
                  workspaceId: coordinator.workspaceId ?? undefined,
                  ...(params.originChannel ? { originChannel: params.originChannel } : {}),
                  unread: true,
                });
              }
              this.upsertCoordinatorWorkerDraft(draft, {
                agentId: coordinator.agentId,
                workspaceId: coordinator.workspaceId ?? undefined,
                title: groupName,
                cwd: coordinator.cwd,
                provider: coordinator.modelUsed || this.settings.execProvider,
                goal: params.brief,
                notifyChiefOnFinish: false,
                nowIso,
                idPrefix: "coord",
              });
              draft.routingTelemetry.l0Hits += 1;
              draft.routingTelemetry.lastTier = "L0";
              draft.routingTelemetry.lastModelUsed = coordinator.modelUsed;
              draft.routingTelemetry.lastLatencyMs = latencyMs;
            });
            await this.broadcastSnapshot();
            this.emitBridgeAssistantReply({
              messageId: handoffMsgId,
              createdAt: nowIso,
              text: handoffText,
              sourceKind: "L0_coordinator_handoff",
              originChannel: params.originChannel,
              replyToExternalId: params.replyToExternalId,
            });
            return;
          }
        }
        const butlerName = this.getEffectiveButlerName(state);
        const userName = this.getEffectiveUserName(state);
        const systemPrompt = await buildButlerExecSystemPrompt(
          {
            tier: params.targetTier,
            butlerName,
            userName,
            memoryContent,
            memoryPath: this.settings.memoryFilePath,
            recalledMemoryBlock: params.memoryContextBlock,
          },
          { promptsDir: this.promptsDir },
        );

        const composedPrompt = [
          `[Butler ${params.targetTier} Execution Brief]`,
          params.brief,
          params.memoryContextBlock ? `\n${params.memoryContextBlock}` : "",
          recentConvBlock ? `\n${recentConvBlock}` : "",
          ``,
          `Execution & Safety Constraints:`,
          `- Verify facts with available tools/MCP before stating conclusions; explicitly distinguish verified facts from unverified/permission-blocked boundaries.`,
          `- For multi-repository or multi-minute coding/optimization tasks, do a quick initial check (~30-60s), delegate heavy per-workspace edits in parallel via \`paseo_bot_delegate_task\`, and reply promptly with your findings instead of blocking this chat turn for many minutes.`,
          `- Never ask the user to paste plaintext passwords, SSH private keys, or API keys in chat.`,
          `- Any external email/message, payment/purchase, destructive deletion, or irreversible change MUST pause and call \`paseo_bot_request_approval\` with \`payloadPreview\`.`,
          `- Cross-project rule (ADR-010): Read-only inspection across repos is allowed, but if code/config changes are needed in another independent project or AI Company workspace, NEVER edit it directly — call \`paseo_bot_handoff_to_project_lead\` to hand off findings and requested changes to that project's Lead.`,
          `- Reply directly in warm, concise butler prose (1-3 short paragraphs, bold 1-3 key dates/amounts, inline Markdown links, zero work-order prefixes).`,
        ]
          .filter(Boolean)
          .join("\n");

        const shortTitle = humanizeTaskTitle(params.brief, 24);

        if (this.stopped) {
          throw new Error("Plugin stopped before launching background execution");
        }

        const isGeneralL2Inquiry =
          params.targetTier === "L2" &&
          !params.providerOverride &&
          path.resolve(targetCwd) === normHome;

        let launched: {
          handle: ReturnType<PaseoApi["agents"]["ref"]>;
          workspaceId: string | null;
          modelUsed: string;
          usedGeneralResident: boolean;
        };

        if (isGeneralL2Inquiry && this.paseo) {
          launched = await this.acquireGeneralConciergeOrClone({
            cwd: targetCwd,
            butlerName,
            shortTitle,
            systemPrompt,
            prompt: composedPrompt,
            images: params.attachedImages,
          });
        } else {
          const fresh = await this.launchTieredAgentWithFallback({
            tier: params.targetTier,
            cwd: targetCwd,
            title: `${butlerName} · ${shortTitle}`,
            systemPrompt,
            prompt: composedPrompt,
            images: params.attachedImages,
            background: true,
            labels: {
              "paseo-bot/role": "butler-exec",
              "paseo-bot/tier": params.targetTier,
            },
            providerOverride: params.providerOverride,
          });
          launched = { ...fresh, usedGeneralResident: false };
        }

        execHandleId = launched.handle.id;
        const execWorkerId = `exec_${params.ackMessageId}`;
        this.chatManagedAgentRuns.add(execHandleId);
        this.recordAgentOrigin(execHandleId, {
          originChannel: params.originChannel || "paseo",
          replyToExternalId: params.replyToExternalId,
          taskTitle: shortTitle,
        });
        if (params.replyToExternalId) {
          this.bridge.linkMessageToExternal(params.ackMessageId, params.replyToExternalId, execHandleId);
        }
        const launchNowIso = new Date().toISOString();
        await this.store
          .mutate((draft) => {
            const ack = draft.messages.find((m) => m.id === params.ackMessageId);
            if (ack) {
              ack.agentId = execHandleId;
              ack.links = ensureAgentJumpLink(ack.links, execHandleId!, "查看实时进度");
            }
            if (!draft.workers.some((w) => w.id === execWorkerId)) {
              draft.workers.unshift({
                id: execWorkerId,
                agentId: execHandleId!,
                workspaceId: launched.workspaceId ?? undefined,
                title: shortTitle,
                cwd: targetCwd,
                provider: launched.modelUsed,
                isolation: "local",
                status: "running",
                goal: params.brief.slice(0, 240),
                notifyChiefOnFinish: false,
                createdAt: launchNowIso,
                updatedAt: launchNowIso,
              });
            }
          })
          .catch(() => undefined);
        await this.broadcastSnapshot();

        // Scheme A: single lightweight heartbeat after 120s if still running and not queried
        const heartbeatKey = execHandleId;
        if (this.bridgeHeartbeatMs > 0 && !this.stopped) {
          const hbTimer = setTimeout(() => {
            this.activeTaskHeartbeats.delete(heartbeatKey);
            if (this.stopped || !this.inFlightChatAckIds.has(params.ackMessageId)) return;
            void this.buildTaskProgressSummary(heartbeatKey)
              .then(async (prog) => {
                if (this.stopped || !this.inFlightChatAckIds.has(params.ackMessageId)) return;
                const hbText = `${prog.text}\n完成后立刻告诉你。`;
                await this.bridge.enqueueOutbound({
                  event: "proactive",
                  messageId: createShortId("hb"),
                  butlerName,
                  text: hbText,
                  status: "done",
                  isProgressHeartbeat: true,
                  sourceKind: "task_heartbeat",
                  originChannel: params.originChannel || "paseo",
                  replyToExternalId: params.replyToExternalId ?? null,
                });
              })
              .catch(() => undefined);
          }, this.bridgeHeartbeatMs);
          hbTimer.unref?.();
          this.activeTaskHeartbeats.set(heartbeatKey, hbTimer);
        }

        const execTimeoutMs = 15 * 60_000;
        let hardTimer: ReturnType<typeof setTimeout> | null = null;
        const runRes = await Promise.race([
          launched.handle.waitForFinish(execTimeoutMs),
          new Promise<never>((_, reject) => {
            hardTimer = setTimeout(() => {
              reject(new Error(`${params.targetTier} execution timed out after ${execTimeoutMs}ms`));
            }, execTimeoutMs + 1_000);
            hardTimer.unref?.();
          }),
        ]).finally(() => {
          if (hardTimer) clearTimeout(hardTimer);
        });
        const recorded = this.scoutOutcomes.get(execHandleId);
        this.scoutOutcomes.delete(execHandleId);

        if (runRes.status === "error" || runRes.status === "timeout") {
          throw new Error(runRes.error || `${params.targetTier} execution ended with ${runRes.status}`);
        }

        let rawReply = (recorded?.summary || runRes.lastMessage || "").trim();
        if (!rawReply && this.paseo) {
          const tail = await this.paseo.agents
            .ref(execHandleId)
            .timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true })
            .catch(() => null);
          rawReply = extractAssistantText((tail?.entries ?? []).map((e) => e.item));
        }

        const latencyMs = Math.max(1, Date.now() - startMs);
        const nowIso = new Date().toISOString();

        // If Sentinel approval was already emitted during this turn, mark Beat 1 ack done
        // and only append an extra chat bubble if there is distinct explanatory text.
        const hasInlineApproval = this.store
          .get()
          .approvals.some((a) => a.sourceAgentId === execHandleId && a.status === "pending");

        // T-032: Both Paseo Bot panel and external channels removed "展开详情/回全文",
        // so preserve the complete stripped reply in text without chopping key facts into hidden details.
        const fullSummary = rawReply ? stripWorkOrderPrefix(rawReply) : "已为你处理完毕。";
        this.scheduleAsyncMemoryExtraction({
          userText: params.originalUserText || params.brief,
          assistantReply: fullSummary,
          sourceMessageId: params.userMessageId,
        });
        const finalDetails = recorded?.details;
        const quickActions = (
          recorded?.actions ?? extractSuggestedActionsFromMarkdown(rawReply)
        ).slice(0, 2);
        const rawLinks = extractInlineLinksFromMarkdown(`${fullSummary}\n${finalDetails ?? ""}`);
        const links =
          finalDetails && execHandleId
            ? ensureAgentJumpLink(rawLinks, execHandleId)
            : rawLinks;

        await this.store.mutate((draft) => {
          const ack = draft.messages.find((m) => m.id === params.ackMessageId);
          const execW = draft.workers.find((w) => w.id === execWorkerId);
          if (execW) {
            execW.status = "completed";
            execW.updatedAt = nowIso;
            execW.summary = fullSummary.slice(0, 180);
          }
          if (params.targetTier === "L3") {
            draft.routingTelemetry.l3Hits += 1;
          } else {
            draft.routingTelemetry.l2Hits += 1;
          }
          draft.routingTelemetry.lastTier = params.targetTier;
          draft.routingTelemetry.lastModelUsed = launched.modelUsed;
          draft.routingTelemetry.lastLatencyMs = latencyMs;

          let emittedReplyId: string | undefined;
          if (!hasInlineApproval || (rawReply && recorded?.level !== "approval_required")) {
            if (ack) {
              // Replace transitional ack in place so Paseo Bot and external channels stay aligned in bubble count
              emittedReplyId = ack.id;
              ack.createdAt = nowIso;
              ack.kind = "chat";
              ack.text = fullSummary;
              ack.details = finalDetails;
              ack.links = links;
              ack.quickActions = quickActions;
              ack.tier = params.targetTier;
              ack.modelUsed = launched.modelUsed;
              ack.latencyMs = latencyMs;
              ack.status = "done";
              ack.agentId = execHandleId;
              ack.workspaceId = launched.workspaceId ?? undefined;
              if (params.originChannel) ack.originChannel = params.originChannel;
              ack.unread = true;
            } else {
              emittedReplyId = createShortId("msg");
              draft.messages.push({
                id: emittedReplyId,
                createdAt: nowIso,
                role: "assistant",
                kind: "chat",
                text: fullSummary,
                details: finalDetails,
                images: [],
                links,
                quickActions,
                tier: params.targetTier,
                modelUsed: launched.modelUsed,
                latencyMs,
                status: "done",
                replyToMessageId: params.ackMessageId,
                agentId: execHandleId,
                workspaceId: launched.workspaceId ?? undefined,
                ...(params.originChannel ? { originChannel: params.originChannel } : {}),
                unread: true,
              });
            }
          } else if (ack) {
            ack.status = "done";
            ack.links = [];
          }
          if (emittedReplyId) {
            void this.bridge
              .enqueueOutbound({
                event: "assistant_reply",
                messageId: emittedReplyId,
                createdAt: nowIso,
                butlerName,
                text: fullSummary,
                status: "done",
                sourceKind: params.targetTier,
                originChannel: params.originChannel || "paseo",
                replyToExternalId: params.replyToExternalId ?? null,
              })
              .catch(() => undefined);
          }
        });
        await this.broadcastSnapshot();
      } catch (err) {
        const execWorkerId = `exec_${params.ackMessageId}`;
        if (this.stopped) {
          await this.store
            .mutate((draft) => {
              const ack = draft.messages.find((m) => m.id === params.ackMessageId);
              if (ack) {
                ack.status = "error";
                ack.text = "刚才插件正好重启中断了，你可以直接重发这条消息。";
                ack.links = [];
                ack.unread = false;
              }
              const execW = draft.workers.find((w) => w.id === execWorkerId);
              if (execW && execW.status === "running") {
                execW.status = "failed";
                execW.updatedAt = new Date().toISOString();
              }
            })
            .catch(() => undefined);
          return;
        }
        const reason = err instanceof Error ? err.message : String(err);
        const shortReason = reason.slice(0, 140);
        const errorText = `刚才查询时出了点小状况（${shortReason}），你稍后可以再让我试一次。`;
        const errNowIso = new Date().toISOString();
        const errorMsgId = createShortId("msg");
        await this.store
          .mutate((draft) => {
            const ack = draft.messages.find((m) => m.id === params.ackMessageId);
            if (ack) {
              ack.status = "error";
              ack.links = [];
              ack.unread = false;
            }
            const execW = draft.workers.find((w) => w.id === execWorkerId);
            if (execW) {
              execW.status = "failed";
              execW.updatedAt = errNowIso;
              execW.summary = shortReason;
            }
            draft.messages.push({
              id: errorMsgId,
              createdAt: errNowIso,
              role: "assistant",
              kind: "chat",
              text: errorText,
              images: [],
              links: [],
              quickActions: [],
              tier: params.targetTier,
              status: "error",
              replyToMessageId: params.ackMessageId,
              agentId: execHandleId,
              ...(params.originChannel ? { originChannel: params.originChannel } : {}),
              unread: true,
            });
          })
          .catch(() => undefined);
        await this.broadcastSnapshot();
        this.emitBridgeAssistantReply({
          messageId: errorMsgId,
          createdAt: errNowIso,
          text: errorText,
          status: "error",
          sourceKind: `${params.targetTier}_error`,
          originChannel: params.originChannel,
          replyToExternalId: params.replyToExternalId,
        });
      } finally {
        this.inFlightChatAckIds.delete(params.ackMessageId);
        if (execHandleId) {
          this.chatManagedAgentRuns.delete(execHandleId);
          this.busyGeneralAgentIds.delete(execHandleId);
          const hb = this.activeTaskHeartbeats.get(execHandleId);
          if (hb) {
            clearTimeout(hb);
            this.activeTaskHeartbeats.delete(execHandleId);
          }
        }
      }
    })();

    this.activeChatExecPromises.add(bgPromise);
    void bgPromise.finally(() => {
      this.activeChatExecPromises.delete(bgPromise);
    });
  }

  /**
   * T-050 (ADR-017): Reuse the resident `butler-general` concierge when idle & healthy (<180K tokens, matching model),
   * spawn a concurrent `butler-exec` clone when busy (never blocking), and rotate cleanly when >=180K or model changed.
   */
  private async acquireGeneralConciergeOrClone(params: {
    cwd: string;
    butlerName: string;
    shortTitle: string;
    systemPrompt: string;
    prompt: string;
    images?: WishImageAttachment[];
  }): Promise<{
    handle: ReturnType<PaseoApi["agents"]["ref"]>;
    workspaceId: string | null;
    modelUsed: string;
    usedGeneralResident: boolean;
  }> {
    if (!this.paseo) {
      throw new Error("Paseo daemon connection is not initialized yet");
    }

    await this.ensureProviderCatalog(false);
    const expectedPlan = resolveTierProviderChain("L2", this.settings, this.cachedProviders);
    const state = await this.store.load();
    const existingId = state.generalAgentId;

    if (existingId) {
      // 1. Busy in-process -> spawn concurrent clone immediately without blocking
      if (this.busyGeneralAgentIds.has(existingId)) {
        const clone = await this.launchTieredAgentWithFallback({
          tier: "L2",
          cwd: params.cwd,
          title: `${params.butlerName} · ${params.shortTitle}`,
          systemPrompt: params.systemPrompt,
          prompt: params.prompt,
          images: params.images,
          background: true,
          labels: {
            "paseo-bot/role": "butler-exec",
            "paseo-bot/tier": "L2",
          },
        });
        return { ...clone, usedGeneralResident: false };
      }

      const existingHandle = this.paseo.agents.ref(existingId);
      const refreshed = await existingHandle.refresh().catch(() => null);
      if (refreshed && !refreshed.agent.archivedAt && refreshed.agent.status === "running") {
        // Busy on daemon side -> spawn concurrent clone
        const clone = await this.launchTieredAgentWithFallback({
          tier: "L2",
          cwd: params.cwd,
          title: `${params.butlerName} · ${params.shortTitle}`,
          systemPrompt: params.systemPrompt,
          prompt: params.prompt,
          images: params.images,
          background: true,
          labels: {
            "paseo-bot/role": "butler-exec",
            "paseo-bot/tier": "L2",
          },
        });
        return { ...clone, usedGeneralResident: false };
      }

      const isHealthy =
        Boolean(refreshed) &&
        !refreshed!.agent.archivedAt &&
        refreshed!.agent.status !== "error" &&
        refreshed!.agent.status !== "closed";
      const contextTokens = refreshed ? extractAgentContextTokens(refreshed.agent) : 0;
      const withinTokenLimit = contextTokens < GENERAL_CONCIERGE_ROTATE_TOKEN_THRESHOLD;
      const matchesConfig =
        isHealthy &&
        withinTokenLimit &&
        doesAgentMatchExpectedConfig(refreshed!.agent, {
          providerModel: expectedPlan.chosenProvider,
          thinkingOptionId: expectedPlan.thinkingOptionId,
          cwd: params.cwd,
        });

      if (isHealthy && matchesConfig) {
        this.busyGeneralAgentIds.add(existingId);
        try {
          await existingHandle.send(
            params.prompt,
            params.images && params.images.length > 0 ? { images: params.images } : undefined,
          );
          const modelUsed =
            formatAgentModelPair(refreshed!.agent) || expectedPlan.chosenProvider;
          return {
            handle: existingHandle,
            workspaceId: refreshed!.agent.workspaceId ?? null,
            modelUsed,
            usedGeneralResident: true,
          };
        } catch {
          this.busyGeneralAgentIds.delete(existingId);
          // Fall through to rotate & recreate fresh resident session
        }
      }

      // Rotate: archive old resident session when >=180K, model mismatch, or unhealthy
      if (refreshed && !refreshed.agent.archivedAt && refreshed.agent.status !== "running") {
        void existingHandle.archive().catch(() => undefined);
      }
      await this.store.mutate((draft) => {
        if (draft.generalAgentId === existingId) {
          draft.generalAgentId = null;
        }
      });
    }

    // Create brand-new resident `butler-general`
    const created = await this.launchTieredAgentWithFallback({
      tier: "L2",
      cwd: params.cwd,
      title: `${params.butlerName} · 通用咨询`,
      systemPrompt: params.systemPrompt,
      prompt: params.prompt,
      images: params.images,
      background: true,
      labels: {
        "paseo-bot/role": "butler-general",
        "paseo-bot/tier": "L2",
        "paseo-bot/protected": "true",
      },
    });
    this.busyGeneralAgentIds.add(created.handle.id);
    await this.store.mutate((draft) => {
      draft.generalAgentId = created.handle.id;
    });
    return { ...created, usedGeneralResident: true };
  }

  /**
   * T-050: Read-only 0-Token discovery of active projects & AI Companies with `.company/agent-card.json` metadata.
   */
  async listDiscoverableProjects(): Promise<DiscoverableProjectSummary[]> {
    const state = this.store.get();
    const memoryContent = await this.store
      .readMemory(this.settings.memoryFilePath)
      .catch(() => "");
    const knownWorkspaces = this.buildKnownWorkspaces(state);
    const memoryHints = memoryContent ? extractMemoryWorkspaceHints(memoryContent) : [];
    const candidates = this.paseo ? await this.listRoutableAgentCandidates().catch(() => []) : [];
    const normHome = path.resolve(expandHomePath(this.settings.homeCwd));

    const cwdSet = new Set<string>();
    const addCwd = (raw?: string) => {
      if (!raw || !raw.trim()) return;
      try {
        const resolved = path.resolve(expandHomePath(raw.trim()));
        if (resolved !== normHome) cwdSet.add(resolved);
      } catch {
        // Ignore invalid path
      }
    };
    for (const w of knownWorkspaces) addCwd(w.cwd);
    for (const h of memoryHints) addCwd(h.cwd);
    for (const c of candidates) addCwd(c.cwd);

    const cwds = [...cwdSet];
    const discoveredCards = await this.agentCards.discover(cwds).catch(() => []);
    const cardByCwd = new Map(discoveredCards.map((c) => [path.resolve(c.cwd), c]));

    const results: DiscoverableProjectSummary[] = [];
    for (const cwd of cwds) {
      const loaded = cardByCwd.get(cwd);
      const rosterExists = await pathExists(path.join(cwd, ".company", "roster.md"));
      const hasLiveLead = candidates.some(
        (c) =>
          c.cwd &&
          path.resolve(expandHomePath(c.cwd)) === cwd &&
          (c.labels?.role?.toLowerCase() === "lead" ||
            c.labels?.isLead?.toLowerCase() === "true" ||
            /(?:大老板|项目负责人|总控|总舵|lead|coordinator)/iu.test(c.title || "")),
      );
      const hasCoordinator = Boolean(hasLiveLead || rosterExists);
      if (!loaded && !hasCoordinator) continue;

      const wsMatch = knownWorkspaces.find((w) => {
        try {
          return path.resolve(expandHomePath(w.cwd)) === cwd;
        } catch {
          return false;
        }
      });
      results.push({
        projectName: loaded?.card.company || wsMatch?.label || path.basename(cwd),
        cwd,
        summary: loaded?.card.summary || "",
        tags: loaded?.card.tags ?? [],
        negativeTags: loaded?.card.negativeTags ?? [],
        hasCoordinator,
      });
    }
    return results;
  }

  private emitBridgeAssistantReply(params: {
    messageId: string;
    createdAt?: string;
    text: string;
    details?: string;
    status?: "thinking" | "done" | "error";
    isImmediateAck?: boolean;
    sourceKind: string;
    originChannel?: string;
    replyToExternalId?: string | null;
  }): void {
    const clean = (params.text ?? "").trim();
    if (!clean) return;
    void this.bridge
      .enqueueOutbound({
        event: "assistant_reply",
        messageId: params.messageId,
        createdAt: params.createdAt,
        butlerName: this.getEffectiveButlerName(this.store.get()),
        text: clean,
        details: params.details,
        status: params.status ?? "done",
        isImmediateAck: params.isImmediateAck,
        sourceKind: params.sourceKind,
        originChannel: params.originChannel || "paseo",
        replyToExternalId: params.replyToExternalId ?? null,
      })
      .catch(() => undefined);
  }

  async sendChatMessage(
    input: SendChatMessageInput,
    bridgeMeta?: { originChannel?: string; replyToExternalId?: string },
  ): Promise<SendChatMessageOutput> {
    if (this.stopped) {
      throw new Error("刚才插件正好重启中断了，你可以直接重发这条消息。");
    }
    const startMs = Date.now();
    const cleanText = (input.text ?? "").trim();
    const attachedImages = normalizeAgentImages(input.images);
    if (!cleanText && attachedImages.length === 0) {
      throw new Error("Chat text or at least one image is required");
    }

    const state = await this.store.load();

    // T-022: If user directly replies with a decision ("选A") or 4-digit confirmation code in Paseo Bot chat,
    // immediately route it back to the waiting downstream agent!
    if (cleanText && attachedImages.length === 0 && !input.forceTier && !input.providerOverride) {
      const cbHandled = await this.tryDispatchDecisionCallbackReply(cleanText, {
        originChannel: bridgeMeta?.originChannel || "paseo",
        replyToExternalId: bridgeMeta?.replyToExternalId,
        butlerName: this.getEffectiveButlerName(state),
        emitOutbound: Boolean(bridgeMeta?.originChannel && bridgeMeta.originChannel !== "paseo"),
        persistToStream: false,
      });
      if (cbHandled) {
        const nowIso = new Date().toISOString();
        const userMsgId = createShortId("msg");
        await this.store.mutate((draft) => {
          draft.messages.push({
            id: userMsgId,
            createdAt: nowIso,
            role: "user",
            kind: "chat",
            text: cleanText,
            images: [],
            links: [],
            quickActions: [],
            status: "done",
            unread: false,
          });
          draft.messages.push({
            id: cbHandled.replyMessageId,
            createdAt: nowIso,
            role: "assistant",
            kind: "chat",
            text: cbHandled.replyText,
            images: [],
            links: cbHandled.targetAgentId ? ensureAgentJumpLink([], cbHandled.targetAgentId) : [],
            quickActions: [],
            tier: "L0",
            status: "done",
            replyToMessageId: userMsgId,
            agentId: cbHandled.targetAgentId,
            unread: false,
          });
          draft.routingTelemetry.l0Hits += 1;
        });
        await this.broadcastSnapshot();
        return {
          userMessageId: userMsgId,
          assistantMessageId: cbHandled.replyMessageId,
          tier: "L0",
          agentId: cbHandled.targetAgentId,
        };
      }
    }

    const memoryContent = await this.store
      .readMemory(this.settings.memoryFilePath)
      .catch(() => "");
    await this.ensureMemoryGraphBootstrapped(memoryContent).catch(() => undefined);
    const knownWorkspaces = this.buildKnownWorkspaces(state);
    const replyToMessage = input.replyToMessageId
      ? state.messages.find((m) => m.id === input.replyToMessageId)
      : undefined;
    const latestAssistantMsg = [...state.messages]
      .reverse()
      .find((m) => m.role === "assistant" && m.status === "done" && Boolean(m.text?.trim()));
    const intentRewrite: ContextualIntentRewriteResult = this.memoryGraph.rewriteIntent({
      text: cleanText,
      replyToText: replyToMessage?.text,
      recentAssistantReply: latestAssistantMsg
        ? { text: latestAssistantMsg.text, createdAt: latestAssistantMsg.createdAt }
        : undefined,
      knownWorkspaces,
    });
    const effectiveIntentText = intentRewrite.rewrittenIntent || cleanText;
    const memoryContextBlock = formatMemoryContextForPrompt(
      intentRewrite,
      this.memoryGraph.get().activeContext,
    );

    const routableCandidates =
      cleanText && hasDirectSessionReferenceHint(effectiveIntentText) && this.paseo
        ? await this.listRoutableAgentCandidates()
        : [];

    // M10 (ADR-012) & T-049: Dynamic `.company/agent-card.json` discovery & conservative two-stage probabilistic routing.
    // NEVER feed system-appended rewrite suffixes ("（关联对象：…；所属项目：…）") back into card routing,
    // and NEVER let weak memory recall boost card scores.
    let agentCardRoute: AgentCardRoutingResult | null = null;
    if (
      !input.forceTier &&
      !input.providerOverride &&
      cleanText &&
      !shouldSkipMemoryExtraction(cleanText)
    ) {
      const normHomeCwd = path.resolve(expandHomePath(this.settings.homeCwd));
      const memoryWorkspaceCwds = memoryContent
        ? extractMemoryWorkspaceHints(memoryContent).map((h) => h.cwd)
        : [];
      const candidateCardCwds = [
        ...knownWorkspaces.map((w) => w.cwd),
        ...memoryWorkspaceCwds,
      ].filter((cwd) => {
        try {
          return path.resolve(expandHomePath(cwd)) !== normHomeCwd;
        } catch {
          return false;
        }
      });
      const discoveredCards = await this.agentCards
        .discover(candidateCardCwds.map((c) => expandHomePath(c)))
        .catch(() => []);
      if (discoveredCards.length > 0) {
        const cardQuery = replyToMessage?.text
          ? `${cleanText}\n${replyToMessage.text.slice(0, 120)}`
          : cleanText;
        const allowMemoryBoost =
          intentRewrite.hasStrongDomainMatch && !intentRewrite.prioritizedRecentDialogue;
        agentCardRoute = await resolveAgentCardRouting({
          query: cardQuery,
          cards: discoveredCards,
          memoryGraphProjectKeys:
            allowMemoryBoost && intentRewrite.resolvedProjectKey
              ? [intentRewrite.resolvedProjectKey]
              : [],
          memoryGraphEntities: allowMemoryBoost ? intentRewrite.resolvedEntities : [],
          grayZoneJudge: (prompt) => this.runAgentCardGrayZoneJudge(prompt),
        });
      }
    }
    const agentCardTargetCwd =
      agentCardRoute?.decision === "route" ? agentCardRoute.targetCwd : undefined;

    const trustedResolvedProjectKey =
      intentRewrite.hasStrongDomainMatch || intentRewrite.usedActiveContext
        ? intentRewrite.resolvedProjectKey
        : undefined;

    const decision = classifyMessageTier({
      text: cleanText,
      images: input.images,
      forceTier: input.forceTier,
      providerOverride: input.providerOverride,
      settings: this.settings,
      routableCandidates,
      knownWorkspaces,
      memoryContent,
      recentMessages: state.messages.slice(-6),
      replyToMessageId: input.replyToMessageId,
      rewrittenIntent: effectiveIntentText,
      resolvedProjectKey: trustedResolvedProjectKey,
      agentCardTargetCwd,
    });

    const safeStoredImages = await Promise.all(
      (input.images ?? []).map(async (img) => {
        const previewUri = await createControlledImageThumbnail(img.data, img.mimeType).catch(
          () => undefined,
        );
        return {
          mimeType: img.mimeType,
          ...(img.name ? { name: img.name } : {}),
          ...(previewUri ? { previewUri } : {}),
        };
      }),
    );
    const userMsg: ChatMessage = {
      id: createShortId("msg"),
      createdAt: new Date().toISOString(),
      role: "user",
      kind: "chat",
      text: cleanText || formatImageSummaryTag(attachedImages.length),
      images: safeStoredImages,
      links: [],
      quickActions: [],
      status: "done",
      replyToMessageId: input.replyToMessageId,
      ...(bridgeMeta?.originChannel ? { originChannel: bridgeMeta.originChannel } : {}),
      unread: false,
    };

    // Branch 1: L0 Zero-Token Local Control Commands
    if (decision.tier === "L0" && decision.reason === "local_control_command") {
      await this.store.mutate((draft) => {
        draft.messages.push(userMsg);
        draft.routingTelemetry.l0Hits += 1;
        draft.routingTelemetry.lastTier = "L0";
        draft.routingTelemetry.lastLatencyMs = Math.max(0, Date.now() - startMs);
      });

      if (decision.localCommand === "pause") {
        await this.setGlobalPaused(true);
        const noteId = createShortId("msg");
        const nowIso = new Date().toISOString();
        const pauseText = "好的，已暂停全部后台自动规则；需要恢复时随时跟我说。";
        await this.store.mutate((draft) => {
          draft.messages.push({
            id: noteId,
            createdAt: nowIso,
            role: "assistant",
            kind: "status_note",
            text: pauseText,
            images: [],
            links: [],
            quickActions: [],
            tier: "L0",
            latencyMs: Math.max(0, Date.now() - startMs),
            status: "done",
            replyToMessageId: userMsg.id,
            ...(bridgeMeta?.originChannel ? { originChannel: bridgeMeta.originChannel } : {}),
            unread: false,
          });
        });
        await this.broadcastSnapshot();
        this.emitBridgeAssistantReply({
          messageId: noteId,
          createdAt: nowIso,
          text: pauseText,
          sourceKind: "L0_pause",
          originChannel: bridgeMeta?.originChannel,
          replyToExternalId: bridgeMeta?.replyToExternalId,
        });
        return { userMessageId: userMsg.id, assistantMessageId: noteId, tier: "L0" };
      }

      if (decision.localCommand === "resume") {
        await this.setGlobalPaused(false);
        const noteId = createShortId("msg");
        const nowIso = new Date().toISOString();
        const resumeText = "已恢复后台自动规则，有实质变化时我会第一时间提醒你。";
        await this.store.mutate((draft) => {
          draft.messages.push({
            id: noteId,
            createdAt: nowIso,
            role: "assistant",
            kind: "status_note",
            text: resumeText,
            images: [],
            links: [],
            quickActions: [],
            tier: "L0",
            latencyMs: Math.max(0, Date.now() - startMs),
            status: "done",
            replyToMessageId: userMsg.id,
            ...(bridgeMeta?.originChannel ? { originChannel: bridgeMeta.originChannel } : {}),
            unread: false,
          });
        });
        await this.broadcastSnapshot();
        this.emitBridgeAssistantReply({
          messageId: noteId,
          createdAt: nowIso,
          text: resumeText,
          sourceKind: "L0_resume",
          originChannel: bridgeMeta?.originChannel,
          replyToExternalId: bridgeMeta?.replyToExternalId,
        });
        return { userMessageId: userMsg.id, assistantMessageId: noteId, tier: "L0" };
      }

      const mode = decision.localCommand === "tidy_apply" ? "apply" : "preview";
      const tidyRes = await this.tidySessions({ mode });
      let assistantMessageId: string | undefined;
      if (tidyRes.approvalId) {
        const latest = this.store
          .get()
          .messages.find((m) => m.approvalId === tidyRes.approvalId);
        assistantMessageId = latest?.id;
      } else {
        assistantMessageId = createShortId("msg");
        const tidyNowIso = new Date().toISOString();
        await this.store.mutate((draft) => {
          draft.messages.push({
            id: assistantMessageId!,
            createdAt: tidyNowIso,
            role: "assistant",
            kind: "chat",
            text: tidyRes.summary,
            images: [],
            links: [],
            quickActions: [],
            tier: "L0",
            latencyMs: Math.max(0, Date.now() - startMs),
            status: tidyRes.ok ? "done" : "error",
            replyToMessageId: userMsg.id,
            ...(bridgeMeta?.originChannel ? { originChannel: bridgeMeta.originChannel } : {}),
            unread: false,
          });
        });
        this.emitBridgeAssistantReply({
          messageId: assistantMessageId,
          createdAt: tidyNowIso,
          text: tidyRes.summary,
          status: tidyRes.ok ? "done" : "error",
          sourceKind: "L0_tidy",
          originChannel: bridgeMeta?.originChannel,
          replyToExternalId: bridgeMeta?.replyToExternalId,
        });
      }
      await this.broadcastSnapshot();
      return { userMessageId: userMsg.id, assistantMessageId, tier: "L0" };
    }

    if (!this.paseo) {
      throw new Error("Paseo daemon connection is not initialized yet");
    }

    if (cleanText) {
      void this.memoryGraph
        .updateActiveContext({
          userText: cleanText,
          messageId: userMsg.id,
          entities: intentRewrite.resolvedEntities,
          projectKey: intentRewrite.resolvedProjectKey,
          switchedTopic: intentRewrite.switchedTopic,
        })
        .catch(() => undefined);
    }

    // Branch 2: L0 Direct Session Continuation (preserving original session model)
    if (
      decision.tier === "L0" &&
      decision.reason === "direct_session_route" &&
      decision.directSessionRoute
    ) {
      const route = decision.directSessionRoute;
      const handle = this.paseo.agents.ref(route.agentId);
      const refreshed = await handle.refresh().catch(() => null);
      if (refreshed && !refreshed.agent.archivedAt) {
        const actualModel = formatAgentModelPair(refreshed.agent);
        const sessionTitle =
          cleanTaskTitle(route.title).slice(0, 28) || route.agentId.slice(0, 8);
        await handle.send(
          `[来自 Paseo Bot 对话流的续接消息]\n${cleanText}`,
          attachedImages.length > 0 ? { images: attachedImages } : undefined,
        );
        const wsId = route.workspaceId ?? refreshed.agent.workspaceId ?? undefined;
        const replyMsgId = createShortId("msg");
        const nowIso = new Date().toISOString();
        const routeReplyText = `已帮你续接到会话「**${sessionTitle}**」继续处理（[查看目标会话](paseo://agent/${route.agentId})），完成后我会同步告诉你。`;
        this.recordAgentOrigin(route.agentId, {
          originChannel: bridgeMeta?.originChannel || "paseo",
          replyToExternalId: bridgeMeta?.replyToExternalId,
          taskTitle: sessionTitle,
        });
        await this.store.mutate((draft) => {
          draft.messages.push(userMsg);
          draft.messages.push({
            id: replyMsgId,
            createdAt: nowIso,
            role: "assistant",
            kind: "chat",
            text: routeReplyText,
            images: [],
            links: [
              {
                label: "查看目标会话",
                url: `paseo://agent/${route.agentId}`,
                kind: "agent",
              },
            ],
            quickActions: [],
            tier: "L0",
            modelUsed: actualModel,
            latencyMs: Math.max(0, Date.now() - startMs),
            status: "done",
            replyToMessageId: userMsg.id,
            agentId: route.agentId,
            workspaceId: wsId,
            ...(bridgeMeta?.originChannel ? { originChannel: bridgeMeta.originChannel } : {}),
            unread: false,
          });
          draft.routingTelemetry.l0Hits += 1;
          draft.routingTelemetry.lastTier = "L0";
          draft.routingTelemetry.lastModelUsed = actualModel;
          draft.routingTelemetry.lastLatencyMs = Math.max(0, Date.now() - startMs);

          const existingWorker = draft.workers.find((w) => w.agentId === route.agentId);
          if (existingWorker) {
            existingWorker.status = "running";
            existingWorker.updatedAt = nowIso;
          } else {
            draft.workers.unshift({
              id: createShortId("wish"),
              agentId: route.agentId,
              workspaceId: wsId,
              title: sessionTitle,
              cwd: route.cwd || refreshed.agent.cwd || expandHomePath(this.settings.homeCwd),
              provider: actualModel || this.settings.execProvider,
              isolation: "local",
              status: "running",
              goal: cleanText.slice(0, 1000),
              notifyChiefOnFinish: false,
              createdAt: nowIso,
              updatedAt: nowIso,
            });
          }
        });
        await this.broadcastSnapshot();
        this.emitBridgeAssistantReply({
          messageId: replyMsgId,
          createdAt: nowIso,
          text: routeReplyText,
          sourceKind: "L0_direct_session",
          originChannel: bridgeMeta?.originChannel,
          replyToExternalId: bridgeMeta?.replyToExternalId,
        });
        return {
          userMessageId: userMsg.id,
          assistantMessageId: replyMsgId,
          tier: "L0",
          modelUsed: actualModel,
          agentId: route.agentId,
          routedSessionTitle: sessionTitle,
        };
      }
    }

    // Branch 3: L0 Direct Escalation to L2 / L3 (or Direct Handoff to Resident Company Coordinator)
    if (decision.tier === "L2" || decision.tier === "L3") {
      if (
        !input.forceTier &&
        !input.providerOverride &&
        cleanText &&
        shouldPreferDirectCoordinatorHandoff(cleanText)
      ) {
        const candidateCwd = await this.resolveTargetExecutionCwd(
          input.cwd || agentCardTargetCwd,
          effectiveIntentText,
          memoryContent,
        );
        const normHome = path.resolve(expandHomePath(this.settings.homeCwd));
        if (path.resolve(candidateCwd) !== normHome) {
          const coordinator = await this.resolveCompanyCoordinator(candidateCwd);
          if (coordinator) {
            const groupName = coordinator.projectGroupName;
            const reqId = this.recordAgentOrigin(coordinator.agentId, {
              originChannel: bridgeMeta?.originChannel || "paseo",
              replyToExternalId: bridgeMeta?.replyToExternalId,
              taskTitle: groupName,
              cwd: coordinator.cwd,
              originalPrompt: cleanText,
              rerouteCount: 0,
              visitedCwds: [coordinator.cwd],
            });
            const recentConvBlock = buildRecentConversationContext(state.messages, {
              excludeMessageIds: [userMsg.id],
              replyToMessageId: input.replyToMessageId,
            });
            const l0CoordPrompt = [
              `[来自 Paseo Bot 对话流的项目任务指派]`,
              recentConvBlock,
              `[当前用户指令]\n${cleanText}`,
              `[误路由直转] 如确认本请求不属于本项目职责，请勿只回复文字建议，先调 \`paseo_bot_list_projects\` 定位目标项目并直接调用 \`paseo_bot_handoff_to_project_lead\` 改派。`,
              formatBotRequestDirective(reqId),
              DECISION_CALLBACK_CONTRACT,
            ]
              .filter(Boolean)
              .join("\n\n");
            await this.paseo.agents.ref(coordinator.agentId).send(
              l0CoordPrompt,
              attachedImages.length > 0 ? { images: attachedImages } : undefined,
            );
            const replyMsgId = createShortId("msg");
            const nowIso = new Date().toISOString();
            const latencyMs = Math.max(0, Date.now() - startMs);
            const coordReplyText = `已交给「**${groupName}**」处理（[查看进展](paseo://agent/${coordinator.agentId})），完成后我会把结论同步给你。`;
            this.scheduleAsyncMemoryExtraction({
              userText: cleanText,
              assistantReply: coordReplyText,
              sourceMessageId: userMsg.id,
            });
            await this.store.mutate((draft) => {
              draft.messages.push(userMsg);
              draft.messages.push({
                id: replyMsgId,
                createdAt: nowIso,
                role: "assistant",
                kind: "chat",
                text: coordReplyText,
                images: [],
                links: [
                  {
                    label: "查看进展",
                    url: `paseo://agent/${coordinator.agentId}`,
                    kind: "agent",
                  },
                ],
                quickActions: [],
                tier: "L0",
                modelUsed: coordinator.modelUsed,
                latencyMs,
                status: "done",
                replyToMessageId: userMsg.id,
                agentId: coordinator.agentId,
                workspaceId: coordinator.workspaceId ?? undefined,
                ...(bridgeMeta?.originChannel ? { originChannel: bridgeMeta.originChannel } : {}),
                unread: false,
              });
              draft.routingTelemetry.l0Hits += 1;
              draft.routingTelemetry.lastTier = "L0";
              draft.routingTelemetry.lastModelUsed = coordinator.modelUsed;
              draft.routingTelemetry.lastLatencyMs = latencyMs;
              this.upsertCoordinatorWorkerDraft(draft, {
                agentId: coordinator.agentId,
                workspaceId: coordinator.workspaceId ?? undefined,
                title: groupName,
                cwd: coordinator.cwd,
                provider: coordinator.modelUsed || this.settings.execProvider,
                goal: cleanText,
                notifyChiefOnFinish: false,
                nowIso,
                idPrefix: "coord",
              });
            });
            await this.broadcastSnapshot();
            this.emitBridgeAssistantReply({
              messageId: replyMsgId,
              createdAt: nowIso,
              text: coordReplyText,
              sourceKind: "L0_coordinator_handoff",
              originChannel: bridgeMeta?.originChannel,
              replyToExternalId: bridgeMeta?.replyToExternalId,
            });
            return {
              userMessageId: userMsg.id,
              assistantMessageId: replyMsgId,
              tier: "L0",
              modelUsed: coordinator.modelUsed,
              agentId: coordinator.agentId,
              routedSessionTitle: groupName,
            };
          }
        }
      }

      const targetTier = decision.tier;
      const plan = resolveTierProviderChain(
        targetTier,
        this.settings,
        this.cachedProviders,
        { providerOverride: input.providerOverride },
      );
      const ackMsg: ChatMessage = {
        id: createShortId("msg"),
        createdAt: new Date().toISOString(),
        role: "assistant",
        kind: "ack",
        text:
          decision.immediateAckText ||
          buildImmediateAckText(targetTier, cleanText, attachedImages.length > 0),
        images: [],
        links: [],
        quickActions: [],
        tier: targetTier,
        modelUsed: plan.chosenProvider,
        latencyMs: Math.max(0, Date.now() - startMs),
        status: "thinking",
        replyToMessageId: userMsg.id,
        ...(bridgeMeta?.originChannel ? { originChannel: bridgeMeta.originChannel } : {}),
        unread: false,
      };

      await this.store.mutate((draft) => {
        draft.messages.push(userMsg);
        draft.messages.push(ackMsg);
      });
      await this.broadcastSnapshot();
      // T-030 1:1 mirror: do not emit transient thinking ack to external channels;
      // the single final bubble (L0 handoff or L2/L3 formal reply) will replace ack in place and be emitted once.

      const effectiveBrief =
        effectiveIntentText ||
        (attachedImages.length === 1
          ? "请仔细查看用户发来的图片并给出清晰结论或处理结果。"
          : `请仔细查看用户发来的 ${attachedImages.length} 张图片并给出清晰结论或处理结果。`);

      this.dispatchTwoBeatExecution({
        targetTier,
        ackMessageId: ackMsg.id,
        brief: effectiveBrief,
        cwd: input.cwd,
        providerOverride: input.providerOverride,
        attachedImages: attachedImages.length > 0 ? attachedImages : undefined,
        originChannel: bridgeMeta?.originChannel,
        replyToExternalId: bridgeMeta?.replyToExternalId,
        memoryContextBlock,
        originalUserText: cleanText,
        userMessageId: userMsg.id,
      });

      return {
        userMessageId: userMsg.id,
        ackMessageId: ackMsg.id,
        tier: targetTier,
        modelUsed: plan.chosenProvider,
      };
    }

    // Branch 4: L1 Warm Fast Concierge (with 18s timeout -> L2 fallback & Two-Beat Escalation)
    await this.store.mutate((draft) => {
      draft.messages.push(userMsg);
    });
    await this.broadcastSnapshot();

    const recentConvBlock = buildRecentConversationContext(this.store.get().messages, {
      excludeMessageIds: [userMsg.id],
      replyToMessageId: input.replyToMessageId,
    });
    const triggerHint = decision.matchedTriggerId
      ? `[Context Hint] User is likely replying to proactive reminder triggerId="${decision.matchedTriggerId}"${decision.matchedTriggerName ? ` ("${decision.matchedTriggerName}")` : ""}.`
      : "";
    const l1TurnPrompt = [
      memoryContextBlock,
      recentConvBlock,
      triggerHint,
      `[User Message]\n${cleanText}`,
    ]
      .filter(Boolean)
      .join("\n\n");

    let l1AgentIdForCleanup: string | null = null;
    let l1Ephemeral = false;
    try {
      const {
        handle: l1Handle,
        modelUsed: l1ModelUsed,
        ephemeral,
      } = await this.ensureWarmL1Agent({
        providerOverride: input.providerOverride,
      });
      l1AgentIdForCleanup = l1Handle.id;
      l1Ephemeral = Boolean(ephemeral);
      this.l1Escalations.delete(l1Handle.id);

      const l1TurnStartedAtMs = Date.now();
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
      const runRes = await Promise.race([
        l1Handle.run(l1TurnPrompt, { timeoutMs: this.l1TimeoutMs }),
        new Promise<never>((_, reject) => {
          timeoutTimer = setTimeout(() => {
            reject(new Error(`L1 response exceeded ${this.l1TimeoutMs}ms timeout`));
          }, this.l1TimeoutMs);
          timeoutTimer.unref?.();
        }),
      ]).finally(() => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
      });

      if (runRes.status === "error" || runRes.status === "timeout") {
        throw new Error(runRes.error || `L1 ended in status '${runRes.status}'`);
      }

      if (this.stopped) {
        throw new Error("Plugin stopped during L1 turn");
      }

      const l1LatencyMs = Math.max(1, Date.now() - startMs);
      const escalation = this.l1Escalations.get(l1Handle.id);
      this.l1Escalations.delete(l1Handle.id);

      if (escalation) {
        const ackMsg: ChatMessage = {
          id: createShortId("msg"),
          createdAt: new Date().toISOString(),
          role: "assistant",
          kind: "ack",
          text: stripWorkOrderPrefix(escalation.ackBubble),
          images: [],
          links: [],
          quickActions: [],
          tier: "L1",
          modelUsed: l1ModelUsed,
          latencyMs: l1LatencyMs,
          status: "thinking",
          replyToMessageId: userMsg.id,
          ...(bridgeMeta?.originChannel ? { originChannel: bridgeMeta.originChannel } : {}),
          unread: false,
        };

        await this.store.mutate((draft) => {
          draft.messages.push(ackMsg);
          draft.routingTelemetry.l1Hits += 1;
          draft.routingTelemetry.lastTier = "L1";
          draft.routingTelemetry.lastModelUsed = l1ModelUsed;
          draft.routingTelemetry.lastLatencyMs = l1LatencyMs;
        });
        await this.broadcastSnapshot();
        // T-030 1:1 mirror: suppress transient Beat-1 ack on external channels so message count stays strictly 1:1.

        this.dispatchTwoBeatExecution({
          targetTier: escalation.targetTier,
          ackMessageId: ackMsg.id,
          brief: escalation.handoffBrief || effectiveIntentText,
          cwd: escalation.cwd || input.cwd,
          cwdFromL1: Boolean(escalation.cwd && !input.cwd),
          providerOverride: input.providerOverride,
          originChannel: bridgeMeta?.originChannel,
          replyToExternalId: bridgeMeta?.replyToExternalId,
          memoryContextBlock,
          originalUserText: cleanText,
          userMessageId: userMsg.id,
        });

        return {
          userMessageId: userMsg.id,
          ackMessageId: ackMsg.id,
          tier: "L1",
          modelUsed: l1ModelUsed,
          escalatedTo: escalation.targetTier,
          agentId: l1Handle.id,
        };
      }

      let replyText = (runRes.lastMessage ?? "").trim();
      if (!replyText) {
        const tail = await l1Handle.timeline
          .refetch({ direction: "tail", limit: 2, wholeTurns: true })
          .catch(() => null);
        replyText = extractFreshL1AssistantReply(
          (tail?.entries ?? []) as ReadonlyArray<L1TimelineEntryLike>,
          l1TurnStartedAtMs,
          cleanText,
        );
      }
      replyText = stripWorkOrderPrefix(replyText) || "好的，我已经记下了。";

      // ISS-001 safety net: if user explicitly requested a rename in this L1 turn, ensure profile state stays synced
      if (decision.reason === "memory_or_mute_reply") {
        await this.syncProfilePreferencesFromMemoryText(cleanText);
      }

      const replyMsg: ChatMessage = {
        id: createShortId("msg"),
        createdAt: new Date().toISOString(),
        role: "assistant",
        kind: "chat",
        text: replyText,
        images: [],
        links: extractInlineLinksFromMarkdown(replyText),
        quickActions: [],
        tier: "L1",
        modelUsed: l1ModelUsed,
        latencyMs: l1LatencyMs,
        status: "done",
        replyToMessageId: userMsg.id,
        agentId: l1Handle.id,
        ...(bridgeMeta?.originChannel ? { originChannel: bridgeMeta.originChannel } : {}),
        unread: false,
      };

      await this.store.mutate((draft) => {
        draft.messages.push(replyMsg);
        draft.routingTelemetry.l1Hits += 1;
        draft.routingTelemetry.lastTier = "L1";
        draft.routingTelemetry.lastModelUsed = l1ModelUsed;
        draft.routingTelemetry.lastLatencyMs = l1LatencyMs;
      });
      await this.broadcastSnapshot();

      this.scheduleAsyncMemoryExtraction({
        userText: cleanText,
        assistantReply: replyMsg.text,
        sourceMessageId: userMsg.id,
      });

      void this.bridge
        .enqueueOutbound({
          event: "assistant_reply",
          messageId: replyMsg.id,
          createdAt: replyMsg.createdAt,
          butlerName: this.getEffectiveButlerName(this.store.get()),
          text: replyMsg.text,
          status: "done",
          sourceKind: "L1",
          originChannel: bridgeMeta?.originChannel || "paseo",
          replyToExternalId: bridgeMeta?.replyToExternalId ?? null,
        })
        .catch(() => undefined);

      return {
        userMessageId: userMsg.id,
        assistantMessageId: replyMsg.id,
        tier: "L1",
        modelUsed: l1ModelUsed,
        agentId: l1Handle.id,
      };
    } catch {
      if (this.stopped) {
        const interruptedMsg: ChatMessage = {
          id: createShortId("msg"),
          createdAt: new Date().toISOString(),
          role: "assistant",
          kind: "chat",
          text: "刚才插件正好重启中断了，你可以直接重发这条消息。",
          images: [],
          links: [],
          quickActions: [],
          tier: "L1",
          status: "error",
          replyToMessageId: userMsg.id,
          unread: false,
        };
        await this.store
          .mutate((draft) => {
            draft.messages.push(interruptedMsg);
          })
          .catch(() => undefined);
        return {
          userMessageId: userMsg.id,
          assistantMessageId: interruptedMsg.id,
          tier: "L1",
        };
      }

      // L1 timeout (>18s) or provider failure -> reset l1AgentId and seamlessly fall back to L2
      if (l1AgentIdForCleanup && this.paseo) {
        void this.paseo.agents.ref(l1AgentIdForCleanup).archive().catch(() => undefined);
      }
      const fallbackPlan = resolveTierProviderChain(
        "L2",
        this.settings,
        this.cachedProviders,
      );
      const ackMsg: ChatMessage = {
        id: createShortId("msg"),
        createdAt: new Date().toISOString(),
        role: "assistant",
        kind: "ack",
        text: buildImmediateAckText("L2", cleanText, false),
        images: [],
        links: [],
        quickActions: [],
        tier: "L2",
        modelUsed: fallbackPlan.chosenProvider,
        status: "thinking",
        replyToMessageId: userMsg.id,
        ...(bridgeMeta?.originChannel ? { originChannel: bridgeMeta.originChannel } : {}),
        unread: false,
      };

      await this.store.mutate((draft) => {
        if (l1AgentIdForCleanup && draft.l1AgentId === l1AgentIdForCleanup) {
          draft.l1AgentId = null;
        } else if (!l1AgentIdForCleanup && !input.providerOverride?.trim()) {
          draft.l1AgentId = null;
        }
        draft.routingTelemetry.fallbackCount += 1;
        draft.messages.push(ackMsg);
      });
      await this.broadcastSnapshot();
      // T-030 1:1 mirror: suppress transient fallback ack on external channels; emit once when L2 completes.

      this.dispatchTwoBeatExecution({
        targetTier: "L2",
        ackMessageId: ackMsg.id,
        brief: effectiveIntentText,
        cwd: input.cwd,
        originChannel: bridgeMeta?.originChannel,
        replyToExternalId: bridgeMeta?.replyToExternalId,
        memoryContextBlock,
        originalUserText: cleanText,
        userMessageId: userMsg.id,
      });

      return {
        userMessageId: userMsg.id,
        ackMessageId: ackMsg.id,
        tier: "L2",
        escalatedTo: "L2",
        modelUsed: fallbackPlan.chosenProvider,
      };
    } finally {
      if (
        l1Ephemeral &&
        l1AgentIdForCleanup &&
        !this.stopped &&
        this.store.get().l1AgentId !== l1AgentIdForCleanup
      ) {
        this.archiveBackgroundSessionIfIdle(l1AgentIdForCleanup);
      }
    }
  }

  async delegateTask(input: {
    title: string;
    cwd: string;
    prompt: string;
    images?: Array<{ data: string; mimeType: string }>;
    provider?: string;
    modeId?: string;
    isolation?: "local" | "worktree";
    targetAgentId?: string;
    preferCoordinator?: boolean;
    callerAgentId?: string;
    callerLabels?: Record<string, string>;
    notifyChiefOnFinish?: boolean;
  }): Promise<DelegatedWorker> {
    if (!this.paseo) {
      throw new Error("Paseo daemon connection is not initialized yet");
    }

    const expandedInput = expandHomePath(input.cwd);
    const expandedHome = expandHomePath(this.settings.homeCwd);
    const targetCwd = (await pathExists(expandedInput))
      ? expandedInput
      : (await pathExists(expandedHome))
        ? expandedHome
        : os.homedir();
    const isolation = input.isolation ?? "local";
    const notifyChief = input.notifyChiefOnFinish ?? true;

    // 1. Explicit targetAgentId direct delivery
    const explicitTargetHint = input.targetAgentId?.trim();
    if (explicitTargetHint && isolation === "local") {
      let resolvedTargetId = explicitTargetHint;
      if (explicitTargetHint.length < 32) {
        const candidates = await this.listRoutableAgentCandidates();
        const byPrefix = candidates.find((c) =>
          c.id.toLowerCase().startsWith(explicitTargetHint.toLowerCase()),
        );
        if (byPrefix) resolvedTargetId = byPrefix.id;
      }
      if (resolvedTargetId !== input.callerAgentId) {
        const handle = this.paseo.agents.ref(resolvedTargetId);
        const refreshed = await handle.refresh().catch(() => null);
        if (
          refreshed &&
          !refreshed.agent.archivedAt &&
          refreshed.agent.status !== "error"
        ) {
          const callerOrigin = input.callerAgentId ? this.agentOriginMap.get(input.callerAgentId) : undefined;
          this.recordAgentOrigin(resolvedTargetId, {
            originChannel: callerOrigin?.originChannel || "paseo",
            replyToExternalId: callerOrigin?.replyToExternalId,
            taskTitle: humanizeTaskTitle(input.title, 24),
          });
          await handle.send(
            [
              `[Paseo Bot 跨工作区任务委派]`,
              `任务标题：${input.title}`,
              `目标工作区：${targetCwd}`,
              ``,
              input.prompt,
              ``,
              DECISION_CALLBACK_CONTRACT,
            ].join("\n"),
            input.images && input.images.length > 0 ? { images: input.images } : undefined,
          );
          const nowIso = new Date().toISOString();
          const actualModel =
            formatAgentModelPair(refreshed.agent) || this.settings.defaultWorkerProvider;
          const targetTitle =
            (typeof refreshed.agent.title === "string" &&
              cleanTaskTitle(refreshed.agent.title)) ||
            input.title;
          let savedRecord!: DelegatedWorker;
          await this.pushFeed({
            level: "worker_update",
            title: `正在续接：${targetTitle} · ${cleanTaskTitle(input.title)}`,
            summary: `工作目录：${targetCwd} (session ${resolvedTargetId.slice(0, 8)})\n模型：${actualModel}`,
            inProgress: true,
            unread: false,
            agentId: resolvedTargetId,
            workspaceId: refreshed.agent.workspaceId ?? undefined,
            notifyDesktop: false,
            appendChiefTimeline: false,
            beforeMutate: (draft) => {
              savedRecord = this.upsertCoordinatorWorkerDraft(draft, {
                agentId: resolvedTargetId,
                workspaceId: refreshed.agent.workspaceId ?? undefined,
                title: targetTitle,
                cwd: refreshed.agent.cwd || targetCwd,
                provider: actualModel,
                goal: input.prompt,
                notifyChiefOnFinish: notifyChief,
                nowIso,
                idPrefix: "coord",
              });
            },
          });
          return savedRecord;
        }
      }
    }

    // 2. Auto-detect resident AI Company Coordinator (`总控`) in target workspace
    if (isolation === "local" && input.preferCoordinator !== false) {
      const coordinator = await this.resolveCompanyCoordinator(targetCwd, {
        callerAgentId: input.callerAgentId,
        callerLabels: input.callerLabels,
      });
      if (coordinator) {
        await this.paseo.agents.ref(coordinator.agentId).send(
          [
            `[Paseo Bot 跨工作区任务委派 · 交由总控统筹]`,
            `任务标题：${input.title}`,
            `目标工作区：${coordinator.cwd}`,
            ``,
            input.prompt,
          ].join("\n"),
          input.images && input.images.length > 0 ? { images: input.images } : undefined,
        );
        const nowIso = new Date().toISOString();
        const actualModel = coordinator.modelUsed || this.settings.defaultWorkerProvider;
        const groupName = coordinator.projectGroupName;
        let savedRecord!: DelegatedWorker;
        await this.pushFeed({
          level: "worker_update",
          title: `已交给 ${groupName}：${cleanTaskTitle(input.title)}`,
          summary: `工作目录：${coordinator.cwd} (company coordinator)\n模型：${actualModel}`,
          inProgress: true,
          unread: false,
          agentId: coordinator.agentId,
          workspaceId: coordinator.workspaceId ?? undefined,
          notifyDesktop: false,
          appendChiefTimeline: false,
          beforeMutate: (draft) => {
            savedRecord = this.upsertCoordinatorWorkerDraft(draft, {
              agentId: coordinator.agentId,
              workspaceId: coordinator.workspaceId ?? undefined,
              title: groupName,
              cwd: coordinator.cwd,
              provider: actualModel,
              goal: input.prompt,
              notifyChiefOnFinish: notifyChief,
              nowIso,
              idPrefix: "coord",
            });
          },
        });
        return savedRecord;
      }
    }

    // 3. Fallback: launch a clean standalone worker session
    const workerId = createShortId("wrk");
    const preferredWorkerModeId = input.modeId?.trim() || this.settings.defaultWorkerModeId;
    const launched = await this.launchTieredAgentWithFallback({
      tier: "L2",
      cwd: targetCwd,
      title: `Bot Worker · ${input.title}`,
      prompt: input.prompt,
      images: input.images,
      background: false,
      labels: {
        "paseo-bot/role": "worker",
        "paseo-bot/worker-id": workerId,
      },
      providerOverride: input.provider?.trim() || this.settings.defaultWorkerProvider,
      preferredModeIdOverride: preferredWorkerModeId,
      isDelegatedWorker: true,
      useWorktree: isolation === "worktree",
    });

    const nowIso = new Date().toISOString();
    const record: DelegatedWorker = {
      id: workerId,
      agentId: launched.handle.id,
      workspaceId: launched.workspaceId ?? undefined,
      title: input.title,
      cwd: targetCwd,
      provider: launched.modelUsed,
      isolation,
      status: "running",
      goal: input.prompt.slice(0, 1000),
      notifyChiefOnFinish: notifyChief,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    await this.pushFeed({
      level: "worker_update",
      title: `正在执行：${cleanTaskTitle(record.title)}`,
      summary: `工作目录：${record.cwd} (${record.isolation})\n模型：${record.provider}`,
      inProgress: true,
      unread: false,
      agentId: record.agentId,
      workspaceId: record.workspaceId,
      notifyDesktop: false,
      appendChiefTimeline: false,
      beforeMutate: (draft) => {
        draft.workers.unshift(record);
      },
    });
    return record;
  }

  async upsertTrigger(input: TriggerUpsertInput): Promise<TriggerSpec> {
    const nowIso = new Date().toISOString();
    let saved!: TriggerSpec;

    await this.store.mutate((draft) => {
      const existing = input.id ? draft.triggers.find((t) => t.id === input.id) : undefined;
      const kind = input.kind;
      const webhookKey =
        kind === "webhook"
          ? (input.webhookKey?.trim() ||
              existing?.webhookKey ||
              `hook_${crypto.randomBytes(4).toString("hex")}`)
          : undefined;

      if (existing) {
        existing.name = input.name.trim();
        existing.description = input.description?.trim() ?? existing.description;
        existing.kind = kind;
        if (input.enabled !== undefined) existing.enabled = input.enabled;
        if (input.governance) existing.governance = input.governance;
        if (input.executionTarget) existing.executionTarget = input.executionTarget;
        if (input.cwd?.trim()) existing.cwd = expandHomePath(input.cwd.trim());
        existing.prompt = input.prompt.trim();
        existing.providerOverride = input.providerOverride?.trim() || undefined;
        existing.watchPath = input.watchPath?.trim()
          ? expandHomePath(input.watchPath.trim())
          : existing.watchPath;
        if (input.ignorePatterns) existing.ignorePatterns = input.ignorePatterns;
        if (input.noiseRules !== undefined) existing.noiseRules = input.noiseRules;
        if (input.debounceMs !== undefined) existing.debounceMs = input.debounceMs;
        existing.webhookKey = webhookKey;
        if (input.pollCommand !== undefined) {
          const nextCmd = input.pollCommand.trim() || undefined;
          if (nextCmd !== existing.pollCommand) {
            existing.lastDiffHash = undefined;
            existing.lastSample = undefined;
          }
          existing.pollCommand = nextCmd;
        }
        if (input.pollIntervalSec !== undefined) existing.pollIntervalSec = input.pollIntervalSec;
        if (input.matchRegex !== undefined) existing.matchRegex = input.matchRegex.trim() || undefined;
        if (input.dailyTime !== undefined) existing.dailyTime = input.dailyTime.trim() || undefined;
        if (input.onceAt !== undefined) existing.onceAt = input.onceAt.trim() || undefined;
        if (input.cooldownSec !== undefined) existing.cooldownSec = input.cooldownSec;
        if (input.maxRuns !== undefined) existing.maxRuns = input.maxRuns;
        existing.updatedAt = nowIso;
        saved = { ...existing };
      } else {
        const createdDate = new Date();
        const createdHHMM = formatLocalHHMM(createdDate);
        const dailyTarget = input.dailyTime?.trim() || undefined;
        const initialLastDaily =
          dailyTarget && createdHHMM >= dailyTarget
            ? formatLocalDate(createdDate)
            : undefined;

        const created: TriggerSpec = {
          id: input.id?.trim() || createShortId("trg"),
          name: input.name.trim(),
          description: input.description?.trim() ?? "",
          kind,
          enabled: input.enabled ?? true,
          governance: input.governance ?? "notify",
          executionTarget: input.executionTarget ?? "scout_helper",
          cwd: expandHomePath(input.cwd?.trim() || this.settings.homeCwd),
          prompt: input.prompt.trim(),
          providerOverride: input.providerOverride?.trim() || undefined,
          watchPath: input.watchPath?.trim()
            ? expandHomePath(input.watchPath.trim())
            : undefined,
          ignorePatterns: input.ignorePatterns ?? [],
          debounceMs: input.debounceMs ?? 4000,
          webhookKey,
          pollCommand: input.pollCommand?.trim() || undefined,
          pollIntervalSec: input.pollIntervalSec ?? 300,
          matchRegex: input.matchRegex?.trim() || undefined,
          dailyTime: dailyTarget,
          onceAt: input.onceAt?.trim() || undefined,
          cooldownSec: input.cooldownSec ?? 45,
          maxRuns: input.maxRuns,
          createdAt: nowIso,
          updatedAt: nowIso,
          runCount: 0,
          silentCount: 0,
          notifyCount: 0,
          approvedCount: 0,
          noiseRules: [],
          lastDailyRunDate: initialLastDaily,
        };
        draft.triggers.unshift(created);
        saved = { ...created };
      }
    });

    await this.reconcileRuntime();
    await this.broadcastSnapshot();
    return saved;
  }

  async installPreset(presetId: PresetId): Promise<PresetInstallResult> {
    const kbRoot = expandHomePath(this.settings.homeCwd);
    if (presetId === "kb_inbox") {
      const saved = await this.upsertTrigger({
        name: "00-Inbox 新草稿自动整理",
        description: "监听 00-Inbox 新增草稿，按 AGENTS.md 规范自动归类、补全元数据并更新 INDEX.md",
        kind: "file_watch",
        governance: "autonomous",
        executionTarget: "scout_helper",
        cwd: kbRoot,
        watchPath: path.join(kbRoot, "00-Inbox"),
        debounceMs: 6000,
        cooldownSec: 60,
        prompt: [
          "检测到知识库 `00-Inbox/` 目录有文件变动。",
          "1. 先检查 `00-Inbox/` 下是否有实质性的未整理笔记（忽略空文件、纯占位 README 或 `.gitkeep`）。如果没有需要消化的草稿，立即调用 `paseo_bot_report_outcome` 传入 `level: 'silent'` 静默退出。",
          "2. 若有新草稿或资料，严格按照仓库根目录 `AGENTS.md` 规范消化归档至 `10-Projects/`、`20-Raw/` 或 `30-Wiki/`，补全 YAML Frontmatter 与 `[[双向链接]]`，并同步更新 `INDEX.md`。",
          "3. 整理完成后调用 `paseo_bot_report_outcome`（`level: 'notify'`）汇报整理了哪些笔记。",
        ].join("\n"),
      });
      return { id: saved.id, name: saved.name, isNativeSchedule: false };
    }

    if (presetId === "universal_webhook") {
      const saved = await this.upsertTrigger({
        name: "本地 Webhook 外部事件回调",
        description: "接收快捷指令、脚本或外部告警推送并按优先级处理",
        kind: "webhook",
        governance: "require_approval",
        executionTarget: "scout_helper",
        cwd: kbRoot,
        cooldownSec: 5,
        prompt: [
          "收到一条外部 Webhook 事件推送。",
          "请评估事件内容：",
          "- 若只是心跳测试或无需关注的噪音，调用 `paseo_bot_report_outcome` (`level: 'silent'`)。",
          "- 若需要提醒用户关注或已完成安全的只读调研，调用 `paseo_bot_report_outcome` (`level: 'notify'`) 给出精炼结论。",
          "- 若事件要求执行外发消息、修改关键业务数据等敏感操作，请调用 `paseo_bot_request_approval` 提交执行方案等待用户批准。",
        ].join("\n"),
      });
      return { id: saved.id, name: saved.name, isNativeSchedule: false };
    }

    const currentSchedules = await this.fetchNativeSchedules(true);

    if (presetId === "session_tidy") {
      const existing = currentSchedules.find(
        (s) => s.name.includes("会话自动整理") || s.cronExpression === "30 22 * * *",
      );
      if (existing) {
        if (existing.status !== "active") {
          await this.manageNativeSchedule({ id: existing.id, action: "resume" });
        }
        return { id: existing.id, name: existing.name, isNativeSchedule: true };
      }
      const created = await this.upsertNativeSchedule({
        name: "每日 22:30 会话自动整理",
        dailyTime: "22:30",
        governance: "require_approval",
        cwd: kbRoot,
        prompt: [
          "现在是每日工作区与会话整理时间。",
          "1. 直接调用 `paseo_bot_tidy_sessions`（传入 `mode: 'preview'`）。",
          "2. 若返回的 `actionCount` 为 0，说明当前工作区已经非常整洁，立即调用 `paseo_bot_report_outcome` (`level: 'silent'`) 静默退出。",
          "3. 若已生成待确认整理预览卡片，直接结束本轮即可（无需重复发送额外卡片）。",
        ].join("\n"),
      });
      return { id: created.id, name: created.name, isNativeSchedule: true };
    }

    const existingMorning = currentSchedules.find(
      (s) =>
        s.name.includes("早间汇总") ||
        s.name.includes("晨间") ||
        s.cronExpression === "30 8 * * *",
    );
    if (existingMorning) {
      if (existingMorning.status !== "active") {
        await this.manageNativeSchedule({ id: existingMorning.id, action: "resume" });
      }
      return { id: existingMorning.id, name: existingMorning.name, isNativeSchedule: true };
    }

    const createdMorning = await this.upsertNativeSchedule({
      name: "每日 08:30 早间汇总",
      dailyTime: "08:30",
      governance: "notify",
      cwd: kbRoot,
      prompt: [
        "现在是每日晨间巡检时间。",
        "1. 调用 `paseo_bot_memory_read` 查看用户当前长期关注事项，并检查 `00-Inbox/` 及 `10-Projects/` 最新状态。",
        "2. 如果没有任何待办事项或值得提醒的新动态，可调用 `paseo_bot_report_outcome` (`level: 'silent'`) 不打扰用户。",
        "3. 如果有待推进事项或收件箱积压，整理一份不超过 6 行的清爽晨间简报，通过 `paseo_bot_report_outcome` (`level: 'notify'`) 推送给用户。",
      ].join("\n"),
    });
    return {
      id: createdMorning.id,
      name: createdMorning.name,
      isNativeSchedule: true,
    };
  }

  async toggleTrigger(id: string, enabled: boolean): Promise<boolean> {
    let found = false;
    await this.store.mutate((draft) => {
      const target = draft.triggers.find((t) => t.id === id);
      if (target) {
        target.enabled = enabled;
        target.updatedAt = new Date().toISOString();
        found = true;
      }
    });
    if (found) {
      await this.reconcileRuntime();
      await this.broadcastSnapshot();
    }
    return found;
  }

  async deleteTrigger(id: string): Promise<boolean> {
    let removed = false;
    await this.store.mutate((draft) => {
      const prevLen = draft.triggers.length;
      draft.triggers = draft.triggers.filter((t) => t.id !== id);
      removed = draft.triggers.length < prevLen;
    });
    if (removed) {
      await this.reconcileRuntime();
      await this.broadcastSnapshot();
    }
    return removed;
  }

  async clearFinishedReminders(): Promise<number> {
    let removedCount = 0;
    await this.store.mutate((draft) => {
      const before = draft.triggers.length;
      draft.triggers = draft.triggers.filter(
        (t) => !(t.kind === "self_wake" && !t.enabled),
      );
      removedCount = before - draft.triggers.length;
    });
    if (removedCount > 0) {
      await this.broadcastSnapshot();
    }
    return removedCount;
  }

  async dispatchTrigger(
    triggerId: string,
    event: { reason: string; detail: string; manual?: boolean },
  ): Promise<{ ok: boolean; message: string }> {
    const state = await this.store.load();
    const trigger = state.triggers.find((t) => t.id === triggerId);
    if (!trigger) {
      return { ok: false, message: `Trigger ${triggerId} not found` };
    }
    if (!event.manual && (!trigger.enabled || this.settings.globalPaused)) {
      return { ok: false, message: "Trigger is disabled or globally paused" };
    }
    if (this.inFlightTriggers.has(triggerId)) {
      return { ok: false, message: "Trigger already has an evaluation in progress" };
    }

    if (!event.manual && trigger.lastTriggeredAt && trigger.cooldownSec > 0) {
      const elapsedSec = (Date.now() - Date.parse(trigger.lastTriggeredAt)) / 1000;
      if (elapsedSec < trigger.cooldownSec) {
        await this.store.mutateDeferred((draft) => {
          draft.routingTelemetry.l0Hits += 1;
        }, 15_000);
        return { ok: false, message: `In cooldown (${Math.ceil(trigger.cooldownSec - elapsedSec)}s left)` };
      }
    }

    if (!this.paseo) {
      const existingIdx = this.pendingDispatches.findIndex((p) => p.triggerId === triggerId);
      const nextPending: PendingDispatch = {
        triggerId,
        reason: event.reason,
        detail: event.detail,
        manual: event.manual,
      };
      if (existingIdx >= 0) {
        this.pendingDispatches[existingIdx] = nextPending;
      } else {
        if (this.pendingDispatches.length >= MAX_PENDING_DISPATCHES) {
          this.pendingDispatches.shift();
        }
        this.pendingDispatches.push(nextPending);
      }
      return { ok: true, message: "Queued until Paseo session attaches" };
    }

    const wakesUsed = this.store.countRecentWakes();
    if (!event.manual && wakesUsed >= this.settings.hourlyWakeLimit) {
      await this.pushFeed({
        level: "error",
        title: "已触发每小时唤醒熔断上限",
        summary: `过去 1 小时已唤醒模型 ${wakesUsed}/${this.settings.hourlyWakeLimit} 次，跳过「${trigger.name}」以保护额度。`,
        triggerId: trigger.id,
        triggerName: trigger.name,
        notifyDesktop: false,
        beforeMutate: (draft) => {
          draft.routingTelemetry.l0Hits += 1;
        },
      });
      return { ok: false, message: "Hourly wake budget exceeded" };
    }

    this.inFlightTriggers.add(triggerId);
    const nowIso = new Date().toISOString();
    let disabledByMaxRuns = false;

    await this.store.mutate((draft) => {
      draft.wakeTimestamps.push(Date.now());
      const t = draft.triggers.find((item) => item.id === triggerId);
      if (t) {
        t.lastTriggeredAt = nowIso;
        t.lastCheckedAt = nowIso;
        t.runCount += 1;
        t.lastError = undefined;
        if (t.maxRuns && t.runCount >= t.maxRuns) {
          t.enabled = false;
          disabledByMaxRuns = true;
        }
      }
    });
    await this.broadcastSnapshot();

    void this.runTriggerTurn(trigger, event).finally(() => {
      this.inFlightTriggers.delete(triggerId);
      if (disabledByMaxRuns) {
        void this.reconcileRuntime();
      }
    });

    return { ok: true, message: `Dispatched '${trigger.name}'` };
  }

  private async runTriggerTurn(
    trigger: TriggerSpec,
    event: { reason: string; detail: string; manual?: boolean },
  ): Promise<void> {
    if (!this.paseo) return;

    const currentState = this.store.get();
    const butlerName = this.getEffectiveButlerName(currentState);
    const userName = this.getEffectiveUserName(currentState);
    const bubbleStyleGuide = await buildProactiveScoutPromptGuidance(
      { butlerName, userName },
      { promptsDir: this.promptsDir },
    );

    const noiseSection =
      trigger.noiseRules && trigger.noiseRules.length > 0
        ? [
            ``,
            `--- User Taste & Noise Boundaries (STRICT) ---`,
            ...trigger.noiseRules.map((r, idx) => `${idx + 1}. ${r}`),
          ].join("\n")
        : "";

    const composedPrompt = [
      `[Paseo Bot Proactive Trigger Event]`,
      `Mission Name: ${trigger.name}`,
      `Trigger Kind: ${trigger.kind} (${event.reason}${event.manual ? ", manual test run" : ""})`,
      `Governance Policy: ${trigger.governance}`,
      `Working Directory: ${trigger.cwd}`,
      ``,
      `--- Event Context ---`,
      event.detail,
      ``,
      `--- Mission Instructions ---`,
      trigger.prompt,
      noiseSection,
      ``,
      `--- Output & Safety Protocol ---`,
      trigger.governance === "require_approval"
        ? `1. GOVERNANCE = require_approval: You may inspect/read freely, retrieve facts, and prepare drafts, but DO NOT execute external messages, emails, purchases, or destructive edits directly. Instead, call \`paseo_bot_request_approval\` with \`payloadPreview\` (exact draft/command/diff) and \`followUpPrompt\`.`
        : `1. Respect the mission's governance (${trigger.governance}). For sensitive irreversible external actions, call \`paseo_bot_request_approval\` and attach \`payloadPreview\`.`,
      `2. If nothing meaningful requires the user's attention, call \`paseo_bot_report_outcome\` with \`level: "silent"\` and stop immediately.`,
      `3. If there is a meaningful result or alert, call \`paseo_bot_report_outcome\` with \`level: "notify"\` following the short-bubble butler style guide below.`,
      ``,
      bubbleStyleGuide,
    ].join("\n");

    try {
      if (trigger.executionTarget === "chief_bot") {
        const chief = await this.ensureChiefBot();
        await this.paseo.agents.ref(chief.agentId).send(composedPrompt);
        await this.store.mutate((draft) => {
          const t = draft.triggers.find((item) => item.id === trigger.id);
          if (t) {
            t.lastOutcome = "notify";
            t.notifyCount += 1;
          }
        });
        await this.broadcastSnapshot();
        return;
      }

      const expandedTriggerCwd = expandHomePath(trigger.cwd);
      const expandedHome = expandHomePath(this.settings.homeCwd);
      const targetCwd = (await pathExists(expandedTriggerCwd))
        ? expandedTriggerCwd
        : (await pathExists(expandedHome))
          ? expandedHome
          : os.homedir();

      const useLightL1 =
        trigger.kind === "self_wake" &&
        !trigger.providerOverride &&
        !isHeavySelfWakePrompt(trigger.prompt);
      const scoutTier: "L1" | "L2" = useLightL1 ? "L1" : "L2";

      const launched = await this.launchTieredAgentWithFallback({
        tier: scoutTier,
        cwd: targetCwd,
        title: `Scout · ${trigger.name}`,
        systemPrompt: bubbleStyleGuide,
        prompt: composedPrompt,
        background: true,
        labels: {
          "paseo-bot/role": "scout",
          "paseo-bot/trigger-id": trigger.id,
          "paseo-bot/tier": scoutTier,
        },
        providerOverride: useLightL1
          ? undefined
          : trigger.providerOverride || this.settings.scoutProvider,
        preferredModeIdOverride: this.settings.scoutModeId,
      });
      const helper = launched.handle;
      await this.store.mutateDeferred((draft) => {
        if (scoutTier === "L1") draft.routingTelemetry.l1Hits += 1;
        else draft.routingTelemetry.l2Hits += 1;
        draft.routingTelemetry.lastTier = scoutTier;
        draft.routingTelemetry.lastModelUsed = launched.modelUsed;
      }, 10_000);
      this.scoutTriggerMap.set(helper.id, {
        triggerId: trigger.id,
        triggerName: trigger.name,
      });

      try {
        const runRes = await helper.waitForFinish(5 * 60_000);
        const recorded = this.scoutOutcomes.get(helper.id);

        if (recorded) {
          const updateTriggerOutcome = (draft: import("./storage").PersistedBotState) => {
            const t = draft.triggers.find((item) => item.id === trigger.id);
            if (t) {
              t.lastOutcome = recorded.level;
              if (recorded.level === "silent") t.silentCount += 1;
              else t.notifyCount += 1;
            }
          };
          if (recorded.level === "silent") {
            await this.pushFeed({
              level: "silent",
              title: `无变化跳过：${trigger.name}`,
              summary: recorded.summary || "检查完成，无新增事项或变化。",
              triggerId: trigger.id,
              triggerName: trigger.name,
              notifyDesktop: false,
              appendChiefTimeline: false,
              beforeMutate: updateTriggerOutcome,
            });
          } else if (recorded.level === "notify") {
            await this.pushFeed({
              level: "notify",
              title: recorded.title || trigger.name,
              summary: recorded.summary || runRes.lastMessage || "任务已触发并处理。",
              details: recorded.details,
              actions: recorded.actions,
              triggerId: trigger.id,
              triggerName: trigger.name,
              notifyDesktop: true,
              appendChiefTimeline: true,
              beforeMutate: updateTriggerOutcome,
            });
          } else {
            await this.store.mutate(updateTriggerOutcome);
            await this.broadcastSnapshot();
          }
        } else {
          const text = (runRes.lastMessage ?? "").trim();
          const isSilentText = !text || /\b(NO_REPLY|\[SILENT\])\b/i.test(text);
          if (isSilentText && runRes.status === "idle") {
            await this.pushFeed({
              level: "silent",
              title: `无变化跳过：${trigger.name}`,
              summary: "检查完成，无新动态。",
              triggerId: trigger.id,
              triggerName: trigger.name,
              notifyDesktop: false,
              appendChiefTimeline: false,
              beforeMutate: (draft) => {
                const t = draft.triggers.find((item) => item.id === trigger.id);
                if (t) {
                  t.lastOutcome = "silent";
                  t.silentCount += 1;
                }
              },
            });
          } else if (runRes.status === "error") {
            throw new Error(runRes.error || "Scout helper ended with error");
          } else {
            const split = splitReplyIntoPreviewAndDetails(text);
            const autoActions = extractSuggestedActionsFromMarkdown(text);
            await this.pushFeed({
              level: "notify",
              title: trigger.name,
              summary: split.summary,
              details: split.details,
              actions: autoActions,
              triggerId: trigger.id,
              triggerName: trigger.name,
              notifyDesktop: true,
              appendChiefTimeline: true,
              beforeMutate: (draft) => {
                const t = draft.triggers.find((item) => item.id === trigger.id);
                if (t) {
                  t.lastOutcome = "notify";
                  t.notifyCount += 1;
                }
              },
            });
          }
        }
      } finally {
        this.scoutOutcomes.delete(helper.id);
        this.scoutTriggerMap.delete(helper.id);
        await helper.archive().catch(() => undefined);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.pushFeed({
        level: "error",
        title: `触发执行异常：${trigger.name}`,
        summary: msg,
        triggerId: trigger.id,
        triggerName: trigger.name,
        notifyDesktop: false,
        beforeMutate: (draft) => {
          const t = draft.triggers.find((item) => item.id === trigger.id);
          if (t) {
            t.lastOutcome = "error";
            t.lastError = msg;
          }
        },
      });
    }
  }

  private async maybeHintDuplicateSessionOnStart(
    agent: { id: string; cwd: string; title: string | null; background: boolean },
    turnId: string | null,
    paseo: PaseoApi,
  ): Promise<void> {
    if (
      !this.settings.duplicateSessionHintOnCreate ||
      agent.background ||
      this.duplicateHintedAgents.has(agent.id) ||
      isInternalBotTitle(agent.title)
    ) {
      return;
    }
    try {
      const ref = paseo.agents.ref(agent.id);
      const snap = await ref.refresh().catch(() => null);
      if (!snap || snap.agent.archivedAt) return;
      const rec = snap.agent as unknown as Record<string, unknown>;
      const labels = (rec.labels && typeof rec.labels === "object"
        ? (rec.labels as Record<string, string>)
        : {}) as Record<string, string>;
      if (
        labels["paseo-bot/role"] ||
        labels["paseo.parent-agent-id"] ||
        rec.parentAgentId ||
        isProtectedCompanyAgent({ labels })
      ) {
        this.duplicateHintedAgents.add(agent.id);
        return;
      }

      const page = await ref.timeline
        .refetch({ direction: "after", projection: "projected", limit: 6 })
        .catch(() => null);
      const userEntries = (page?.entries ?? []).filter((e) => e.item.type === "user_message");
      if (userEntries.length !== 1) {
        if (userEntries.length > 1) this.duplicateHintedAgents.add(agent.id);
        return;
      }
      if (turnId && userEntries[0].turnId && userEntries[0].turnId !== turnId) {
        this.duplicateHintedAgents.add(agent.id);
        return;
      }

      const firstPrompt =
        userEntries[0].item.type === "user_message" ? userEntries[0].item.text.trim() : "";
      if (!firstPrompt) return;
      this.duplicateHintedAgents.add(agent.id);

      const norm = normalizeSessionTitleFast({
        currentTitle: snap.agent.title,
        firstPrompt,
        cwd: agent.cwd,
      });

      const candidates = await this.listRoutableAgentCandidates();
      const sevenDaysAgo = Date.now() - 7 * 24 * 3_600_000;
      let bestMatch: { candidate: (typeof candidates)[number]; score: number } | null = null;

      for (const c of candidates) {
        if (c.id === agent.id || c.updatedAtMs < sevenDaysAgo) continue;
        if (isInternalBotTitle(c.title) || isProtectedCompanyAgent({ labels: c.labels })) continue;
        const candNorm = normalizeSessionTitleFast({ currentTitle: c.title, cwd: c.cwd });
        const score = scoreSessionTopicSimilarity(
          { title: norm.title, firstPrompt, category: norm.category, cwd: agent.cwd },
          { title: c.title || candNorm.title, category: candNorm.category, cwd: c.cwd },
        );
        if (score >= 42 && (!bestMatch || score > bestMatch.score)) {
          bestMatch = { candidate: c, score };
        }
      }

      if (!bestMatch) return;
      const matched = bestMatch.candidate;
      await ref.timeline
        .append({
          type: "plugin",
          id: `dup-hint-${agent.id.slice(0, 8)}`,
          kind: BOT_ALERT_TIMELINE_KIND,
          version: 1,
          data: {
            feedId: `dup_${agent.id.slice(0, 8)}`,
            level: "notify",
            title: `检测到近期同主题会话：「${matched.title || matched.id.slice(0, 7)}」`,
            summary: `同一目录下已有相关会话（\`${matched.id.slice(0, 7)}\`）。你可以直接切回原会话续接，或继续当前对话后用 \`/tidy\` 自动合并归档。`,
            routedAgentId: matched.id,
            routedAgentTitle: matched.title || matched.id.slice(0, 7),
            actions: [],
            createdAt: new Date().toISOString(),
          },
        })
        .catch(() => undefined);
    } catch {
      // Non-blocking hint
    }
  }

  private async maybeAutoRenameSessionAfterTurn(
    agent: { id: string; cwd: string; title: string | null; background: boolean },
    turnId: string | null,
    paseo: PaseoApi,
  ): Promise<void> {
    if (
      !this.settings.autoRenameOnFirstTurn ||
      agent.background ||
      this.autoRenamedAgents.has(agent.id) ||
      isInternalBotTitle(agent.title)
    ) {
      return;
    }
    try {
      const ref = paseo.agents.ref(agent.id);
      const snap = await ref.refresh().catch(() => null);
      if (!snap || snap.agent.archivedAt) return;
      const rec = snap.agent as unknown as Record<string, unknown>;
      const labels = (rec.labels && typeof rec.labels === "object"
        ? (rec.labels as Record<string, string>)
        : {}) as Record<string, string>;
      if (
        labels["paseo-bot/role"] ||
        labels["paseo.parent-agent-id"] ||
        rec.parentAgentId ||
        isProtectedCompanyAgent({ labels })
      ) {
        this.autoRenamedAgents.add(agent.id);
        return;
      }

      const currentTitle = typeof snap.agent.title === "string" ? snap.agent.title.trim() : "";
      const headPage = await ref.timeline
        .refetch({ direction: "after", projection: "projected", limit: 8 })
        .catch(() => null);
      const userMsgs = (headPage?.entries ?? []).filter((e) => e.item.type === "user_message");
      if (userMsgs.length === 0) return;

      const firstPrompt =
        userMsgs[0].item.type === "user_message" ? userMsgs[0].item.text.trim() : "";
      if (!needsSessionAutoRename(currentTitle, firstPrompt)) {
        this.autoRenamedAgents.add(agent.id);
        return;
      }

      let assistantReply = "";
      const tailPage = await ref.timeline
        .refetch({ direction: "tail", limit: 1, wholeTurns: true })
        .catch(() => null);
      const matching = turnId
        ? (tailPage?.entries ?? []).filter((e) => e.turnId === turnId)
        : (tailPage?.entries ?? []);
      assistantReply = extractAssistantText(matching.map((e) => e.item));

      const norm = normalizeSessionTitleFast({
        currentTitle,
        firstPrompt,
        assistantReply,
        cwd: snap.agent.cwd || agent.cwd,
      });
      this.autoRenamedAgents.add(agent.id);
      if (!norm.title || norm.title === currentTitle) return;

      const loginPath = await this.getLoginPath();
      await renamePaseoAgentViaCli({
        agentId: agent.id,
        title: norm.title,
        labels: { "tidy.category": norm.category },
        loginPath,
      });

      const wsId = snap.agent.workspaceId;
      if (wsId) {
        const wsHandle = paseo.workspaces.ref(wsId);
        const wsSnap = await wsHandle.refresh().catch(() => null);
        const wsTitle = (wsSnap?.title ?? "").trim();
        const prov = provisionalPromptTitle(firstPrompt);
        if (
          wsSnap &&
          wsSnap.workspaceKind !== "worktree" &&
          !wsSnap.pinnedAt &&
          (!wsTitle || wsTitle === currentTitle || (prov && wsTitle === prov))
        ) {
          await wsHandle.setTitle(norm.title).catch(() => undefined);
        }
      }
      this.cachedRoutableAt = 0;
    } catch {
      // Non-blocking auto-rename
    }
  }

  async tidySessions(input?: {
    mode?: "preview" | "apply";
    idleHours?: number;
    closedHours?: number;
    ensurePinnedHubs?: boolean;
    callerAgentId?: string;
  }): Promise<{
    ok: boolean;
    actionCount: number;
    approvalId?: string;
    summary: string;
  }> {
    if (!this.paseo) {
      return {
        ok: false,
        actionCount: 0,
        summary: "Paseo daemon 尚未连接，请稍后重试。",
      };
    }

    const mode = input?.mode ?? "preview";
    const state = await this.store.load();
    const plan = await analyzeSessionsForTidy({
      paseo: this.paseo,
      chiefAgentId: state.chiefAgentId,
      chiefWorkspaceId: state.chiefWorkspaceId,
      callerAgentId: input?.callerAgentId,
      idleArchiveHours: input?.idleHours ?? this.settings.tidyIdleArchiveHours,
      closedArchiveHours: input?.closedHours,
      ensurePinnedHubs: input?.ensurePinnedHubs ?? true,
      writeObsidianDigest: this.settings.tidyWriteObsidianDigest,
      homeCwd: this.settings.homeCwd,
    });

    const actionCount = countTidyPlanActions(plan);
    if (actionCount === 0) {
      return {
        ok: true,
        actionCount: 0,
        summary: `已扫描 ${plan.scannedWorkspaces} 个工作区与 ${plan.scannedAgents} 个会话，当前均已规范整洁，无需整理。`,
      };
    }

    await saveTidyPlan(plan);
    const markdown = renderTidyPlanMarkdown(plan);
    const parts = [
      plan.hubs.length > 0 ? `置顶 ${plan.hubs.length} 个常驻主工作区` : "",
      plan.renames.length > 0 ? `规范重命名 ${plan.renames.length} 项` : "",
      plan.merges.length > 0 ? `合并归档 ${plan.merges.length} 组同主题会话` : "",
      plan.archives.length > 0 ? `清理 ${plan.archives.length} 项空壳/完结会话` : "",
    ].filter(Boolean);
    const headlineSummary = `扫描 ${plan.scannedWorkspaces} 个工作区 · 拟${parts.join("、")}。`;

    if (mode === "apply") {
      const loginPath = await this.getLoginPath();
      const execRes = await executeTidyPlan({
        paseo: this.paseo,
        plan,
        loginPath,
        markSelfWrite: (filePath) => this.store.markSelfWrite(filePath),
      });
      this.cachedRoutableAt = 0;
      this.cachedWorkspaceDirsAt = 0;
      const doneText = [
        execRes.pinnedHubs > 0 ? `置顶 ${execRes.pinnedHubs} 个常驻主工作区` : "",
        execRes.renamedCount > 0 ? `重命名 ${execRes.renamedCount} 项` : "",
        execRes.mergedClusters > 0 ? `合并 ${execRes.mergedClusters} 组同主题会话` : "",
        execRes.archivedWorkspaces > 0 || execRes.archivedAgents > 0
          ? `归档 ${execRes.archivedWorkspaces} 个工作区 / ${execRes.archivedAgents} 个会话`
          : "",
      ]
        .filter(Boolean)
        .join(" · ");
      const summary = `已完成会话整理：${doneText || "无变更"}。`;
      await this.pushFeed({
        level: "notify",
        title: "已完成工作区与会话整理",
        summary,
        details: markdown,
        notifyDesktop: false,
        appendChiefTimeline: true,
      });
      return { ok: true, actionCount, summary };
    }

    // Deduplicate any older pending tidy approval cards so the Approvals tab stays clean
    await this.store.mutate((draft) => {
      for (const a of draft.approvals) {
        if (
          a.status === "pending" &&
          extractTidyPlanIdFromPrompt(a.followUpPrompt)
        ) {
          a.status = "rejected";
          a.resolvedAt = new Date().toISOString();
          a.decisionNote = "已被最新生成的整理预览覆盖";
        }
      }
      draft.feed = draft.feed.filter(
        (f) => !(f.level === "approval_required" && f.title.includes("工作区与会话整理预览")),
      );
    });

    const approval = await this.createApproval({
      title: "工作区与会话整理预览",
      actionSummary: headlineSummary,
      payloadPreview: markdown,
      payloadLanguage: "markdown",
      riskLevel: "low",
      followUpPrompt: markdown,
      cwd: this.settings.homeCwd,
      sourceAgentId: input?.callerAgentId,
    });

    return {
      ok: true,
      actionCount,
      approvalId: approval.id,
      summary: headlineSummary,
    };
  }

  private attachLifecycleHooks(server: PluginServerContext): void {
    const rmTurnBefore = server.addHook("agent.turn.before", async ({ agent, turnId }, { paseo }) => {
      this.attachPaseo(paseo);
      this.reportedTurnAgents.delete(agent.id);
      if (agent.background) return;
      void this.maybeHintDuplicateSessionOnStart(agent, turnId, paseo);
      const worker = this.store
        .get()
        .workers.find((w) => w.agentId === agent.id && w.status !== "archived");
      if (!worker || worker.status === "running") return;
      if (worker.status === "completed") {
        this.repeatInteractiveTurnAgents.add(agent.id);
      }
      await this.store.mutate((draft) => {
        const found = draft.workers.find((w) => w.id === worker.id);
        if (found) {
          found.status = "running";
          found.updatedAt = new Date().toISOString();
        }
      });
      await this.broadcastSnapshot();
    });

    const rmTurnAfter = server.addHook(
      "agent.turn.after",
      async ({ agent, turnId, outcome }, { paseo }) => {
        this.attachPaseo(paseo);
        const alreadyReportedViaTool = this.reportedTurnAgents.has(agent.id);
        this.reportedTurnAgents.delete(agent.id);
        const wasRepeatTurnInMemory = this.repeatInteractiveTurnAgents.has(agent.id);
        this.repeatInteractiveTurnAgents.delete(agent.id);
        if (agent.background) return;
        if (outcome.kind === "completed") {
          void this.maybeAutoRenameSessionAfterTurn(agent, turnId, paseo);
        }

        const worker = this.store
          .get()
          .workers.find((w) => w.agentId === agent.id && w.status !== "archived");

        const extractLabels = (obj: unknown): Record<string, string> | undefined => {
          if (!obj || typeof obj !== "object") return undefined;
          const raw = (obj as Record<string, unknown>).labels;
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
          return raw as Record<string, string>;
        };

        const refHandle = paseo.agents.ref(agent.id);
        let agentLabels =
          extractLabels(agent) ?? extractLabels(refHandle.current?.());
        if (!agentLabels && !worker) {
          const refreshed = await refHandle.refresh().catch(() => null);
          agentLabels = extractLabels(refreshed?.agent);
        }

        const isCompanyLeadAgent = Boolean(
          agentLabels &&
            !agentLabels["paseo-bot/role"] &&
            (agentLabels.role === "lead" ||
              agentLabels.role === "coordinator" ||
              agentLabels["company.role"] === "lead" ||
              agentLabels["paseo-company/role"] === "lead" ||
              (agentLabels.company &&
                typeof agent.title === "string" &&
                /(?:总控|总舵|项目负责人|大老板|lead|coordinator)/iu.test(agent.title))),
        );

        this.busyGeneralAgentIds.delete(agent.id);
        if (!worker && !isCompanyLeadAgent) return;

        let latestReply = "";
        try {
          const page = await refHandle.timeline.refetch({
            direction: "tail",
            limit: 1,
            wholeTurns: true,
          });
          const matching = turnId
            ? page.entries.filter((e) => e.turnId === turnId)
            : page.entries;
          latestReply = extractAssistantText(matching.map((e) => e.item));
        } catch {
          // Ignore timeline read error
        }

        if (!agentLabels) {
          const refreshed = await refHandle.refresh().catch(() => null);
          agentLabels = extractLabels(refreshed?.agent);
        }

        // T-037 & T-040: Untracked AI Company Lead pending-decision callback OR rotated Lead completion inheritance
        if (!worker) {
          if (alreadyReportedViaTool) {
            return;
          }
          const peekedReq = this.requestQueue.resolveForTurn({
            agentId: agent.id,
            cwd: agent.cwd,
            replyText: latestReply,
            consume: false,
            allowCwdFallback: true,
          });
          const cleanedReply = stripBotRequestTags(latestReply);
          const groupLabel = await this.resolveLatestProjectGroupName(agent.cwd, {
            workspaceId: agent.workspaceId,
            labelsCompany: agentLabels?.company || agentLabels?.["paseo-company/name"],
            fallbackTitle: typeof agent.title === "string" ? agent.title : undefined,
          });
          const taskTitle = humanizeTaskTitle(peekedReq.matched?.taskTitle || groupLabel, 24);
          const resolvedOrigin = peekedReq.matched ?? this.agentOriginMap.get(agent.id);

          // T-051: Zero-confirmation misroute auto-reroute safety net MUST run before pending-decision capture
          if (
            await this.handleTurnMisrouteSafetyNet({
              agentId: agent.id,
              cwd: agent.cwd,
              workspaceId: agent.workspaceId ?? undefined,
              fromGroupName: groupLabel,
              latestReply,
              cleanedReply,
              outcomeKind: outcome.kind,
              allowCwdFallback: true,
            })
          ) {
            return;
          }

          if (outcome.kind === "completed" && detectPendingDecisionFromReply(cleanedReply)) {
            const cb = this.bridge.registerDecisionCallback({
              id: createShortId("dec"),
              kind: "decision",
              agentId: agent.id,
              taskTitle,
              originChannel: resolvedOrigin?.originChannel || "paseo",
              replyToExternalId: resolvedOrigin?.replyToExternalId ?? null,
            });
            let decisionSummary = buildPendingDecisionSummary(cleanedReply, cb.code, {
              fallbackTitle: taskTitle,
            });
            const publicBaseUrl = normalizeApprovalPublicBaseUrl(this.settings.approvalPublicBaseUrl);
            if (publicBaseUrl) {
              const extractedOpts = extractDecisionOptions(cleanedReply);
              const structuredOpts = parseStructuredDecisionOptions(extractedOpts.options);
              const linkRec = await this.approvalLinks.createLink({
                itemId: cb.id,
                kind: "decision",
                shortCode: cb.code,
                title: taskTitle,
                sourceGroup: groupLabel,
                riskLevel: "medium",
                summary: buildConclusionSummary(cleanedReply, taskTitle, 260).text,
                details: cleanedReply,
                options: structuredOpts,
                agentId: agent.id,
                originChannel: resolvedOrigin?.originChannel || "paseo",
              });
              const linkUrl = buildApprovalMagicLinkUrl(publicBaseUrl, linkRec.token);
              if (linkUrl) {
                decisionSummary = buildMagicLinkApprovalPushText({
                  sourceGroup: groupLabel,
                  title: taskTitle,
                  linkUrl,
                  shortCode: cb.code,
                  options: structuredOpts,
                  fallbackSummary: cleanedReply,
                  kind: "decision",
                });
              }
            }
            await this.pushFeed({
              level: "notify",
              title: `待你拍板：${taskTitle}`,
              summary: decisionSummary,
              details: cleanedReply,
              agentId: agent.id,
              workspaceId: agent.workspaceId ?? undefined,
              notifyDesktop: true,
              appendChiefTimeline: true,
              bypassQuietHours: true,
              originChannel: resolvedOrigin?.originChannel || "paseo",
              replyToExternalId: resolvedOrigin?.replyToExternalId ?? null,
            });
            return;
          }

          // T-040: Rotated Lead (new agentId in same cwd or echoing `[BOT-REQ:<id>]`) inherits pending request origin
          if (peekedReq.matched) {
            const streamDecision = evaluateWorkerTurnForStream({
              text: cleanedReply,
              title: typeof agent.title === "string" && agent.title.trim() ? agent.title : groupLabel,
              outcomeKind: outcome.kind === "failed" ? "failed" : "completed",
              labels: agentLabels,
              isRepeatInteractiveTurn: false,
              pendingCoordinatorReport: true,
            });
            if (!streamDecision.shouldSync) return;

            const consumed = this.requestQueue.resolveForTurn({
              agentId: agent.id,
              cwd: agent.cwd,
              replyText: latestReply,
              consume: true,
              allowCwdFallback: true,
            });
            const matchedReq = consumed.matched ?? peekedReq.matched;
            const condensed =
              outcome.kind === "failed"
                ? { text: `执行出错：${outcome.error.message}` }
                : buildConclusionSummary(cleanedReply, taskTitle, 220);

            await this.upsertAgentFeedCard({
              agentId: agent.id,
              workspaceId: agent.workspaceId ?? undefined,
              level: outcome.kind === "failed" ? "error" : "worker_update",
              title: outcome.kind === "failed" ? `执行出错：${taskTitle}` : taskTitle,
              summary: condensed.text,
              details: condensed.details,
              notifyDesktop: true,
              appendChiefTimeline: true,
              originChannel: matchedReq.originChannel,
              replyToExternalId: matchedReq.replyToExternalId ?? null,
            });
          }
          return;
        }

        const nextStatus: DelegatedWorker["status"] =
          outcome.kind === "failed" ? "failed" : "completed";
        const effectiveTitle =
          (typeof agent.title === "string" && agent.title.trim()) || worker.title;
        const cleanTitle = cleanTaskTitle(effectiveTitle);
        const isRepeatInteractiveTurn =
          wasRepeatTurnInMemory ||
          (worker.id.startsWith("wish_") && Boolean(worker.summary));

        let chiefId: string | null = null;

        if (alreadyReportedViaTool && outcome.kind !== "failed") {
          // Tool already published a rich outcome card; only finalize worker status
          const consumedToolReq = this.requestQueue.resolveForTurn({
            agentId: worker.agentId,
            cwd: worker.cwd,
            replyText: latestReply,
            consume: true,
          });
          const shortSummary =
            buildConclusionSummary(
              stripBotRequestTags(latestReply) || worker.summary || cleanTitle,
              cleanTitle,
            ).text;
          await this.store.mutate((draft) => {
            const found = draft.workers.find((w) => w.id === worker.id);
            if (found) {
              found.status = nextStatus;
              found.updatedAt = new Date().toISOString();
              found.summary = shortSummary;
              found.pendingCoordinatorReport = consumedToolReq.remainingForAgent > 0;
            }
            chiefId = draft.chiefAgentId;
          });
          await this.broadcastSnapshot();
        } else {
          const cleanedWorkerReply = stripBotRequestTags(latestReply);
          const workerGroupLabel = await this.resolveLatestProjectGroupName(worker.cwd || agent.cwd, {
            workspaceId: worker.workspaceId ?? agent.workspaceId,
            labelsCompany: agentLabels?.company || agentLabels?.["paseo-company/name"],
            fallbackTitle: cleanTitle || worker.title,
          });

          // T-051: Zero-confirmation misroute auto-reroute safety net MUST run before pending-decision capture
          if (
            await this.handleTurnMisrouteSafetyNet({
              agentId: worker.agentId,
              cwd: worker.cwd || agent.cwd,
              workspaceId: worker.workspaceId ?? agent.workspaceId ?? undefined,
              fromGroupName: workerGroupLabel,
              latestReply,
              cleanedReply: cleanedWorkerReply,
              outcomeKind: outcome.kind,
              worker,
              allowCwdFallback: false,
            })
          ) {
            return;
          }

          const isPendingDecision =
            outcome.kind === "completed" && detectPendingDecisionFromReply(cleanedWorkerReply);

          if (isPendingDecision) {
            const peeked = this.requestQueue.resolveForTurn({
              agentId: worker.agentId,
              cwd: worker.cwd,
              replyText: latestReply,
              consume: false,
            });
            const originMeta = peeked.matched ?? this.agentOriginMap.get(worker.agentId);
            const taskTitle = humanizeTaskTitle(
              peeked.matched?.taskTitle || workerGroupLabel || cleanTitle || worker.title,
              24,
            );
            const cb = this.bridge.registerDecisionCallback({
              id: createShortId("dec"),
              kind: "decision",
              agentId: worker.agentId,
              taskTitle,
              originChannel: originMeta?.originChannel || "paseo",
              replyToExternalId: originMeta?.replyToExternalId ?? null,
            });
            let decisionSummary = buildPendingDecisionSummary(cleanedWorkerReply, cb.code, {
              fallbackTitle: taskTitle,
            });
            const workerShortSummary = buildConclusionSummary(cleanedWorkerReply, taskTitle, 220).text;
            const publicBaseUrl = normalizeApprovalPublicBaseUrl(this.settings.approvalPublicBaseUrl);
            if (publicBaseUrl) {
              const extractedOpts = extractDecisionOptions(cleanedWorkerReply);
              const structuredOpts = parseStructuredDecisionOptions(extractedOpts.options);
              const sourceGroup = workerGroupLabel;
              const linkRec = await this.approvalLinks.createLink({
                itemId: cb.id,
                kind: "decision",
                shortCode: cb.code,
                title: taskTitle,
                sourceGroup,
                riskLevel: "medium",
                summary: workerShortSummary,
                details: cleanedWorkerReply,
                options: structuredOpts,
                agentId: worker.agentId,
                originChannel: originMeta?.originChannel || "paseo",
              });
              const linkUrl = buildApprovalMagicLinkUrl(publicBaseUrl, linkRec.token);
              if (linkUrl) {
                decisionSummary = buildMagicLinkApprovalPushText({
                  sourceGroup,
                  title: taskTitle,
                  linkUrl,
                  shortCode: cb.code,
                  options: structuredOpts,
                  fallbackSummary: cleanedWorkerReply,
                  kind: "decision",
                });
              }
            }
            await this.pushFeed({
              level: "notify",
              title: `待你拍板：${taskTitle}`,
              summary: decisionSummary,
              details: cleanedWorkerReply,
              agentId: worker.agentId,
              workspaceId: worker.workspaceId,
              notifyDesktop: true,
              appendChiefTimeline: true,
              bypassQuietHours: true,
              originChannel: originMeta?.originChannel || "paseo",
              replyToExternalId: originMeta?.replyToExternalId ?? null,
              beforeMutate: (draft) => {
                const found = draft.workers.find((w) => w.id === worker.id);
                if (found) {
                  found.status = "permission";
                  found.updatedAt = new Date().toISOString();
                  found.summary = workerShortSummary;
                }
              },
            });
            return;
          }

          const hasQueuedPending = this.requestQueue.hasPendingForAgent(worker.agentId);
          const streamDecision = evaluateWorkerTurnForStream({
            text: cleanedWorkerReply,
            title: effectiveTitle,
            outcomeKind: outcome.kind === "failed" ? "failed" : "completed",
            labels: agentLabels,
            isRepeatInteractiveTurn,
            workerId: worker.id,
            pendingCoordinatorReport: Boolean(worker.pendingCoordinatorReport || hasQueuedPending),
          });

          if (!streamDecision.shouldSync) {
            // ADR-004: silently finalize worker status without polluting feed, messages, or desktop notifications.
            // Note: `pendingCoordinatorReport` intentionally stays true if a coordinator only emitted an
            // initial `[DISPATCH]` / `已派单给...部` turn, so the downstream final conclusion turn will sync!
            const nowIso = new Date().toISOString();
            await this.store.mutate((draft) => {
              draft.routingTelemetry.l0Hits += 1;
              const found = draft.workers.find((w) => w.id === worker.id);
              if (found) {
                found.status = nextStatus;
                found.updatedAt = nowIso;
                found.summary =
                  found.summary ||
                  (cleanedWorkerReply.trim().slice(0, 160) || cleanTitle || "completed");
              }
              for (const f of draft.feed) {
                if (f.agentId === worker.agentId && f.inProgress) {
                  f.inProgress = false;
                }
              }
            });
            await this.broadcastSnapshot();
            return;
          }

          const consumedReq = this.requestQueue.resolveForTurn({
            agentId: worker.agentId,
            cwd: worker.cwd,
            replyText: latestReply,
            consume: true,
          });
          const matchedOrigin = consumedReq.matched ?? this.agentOriginMap.get(worker.agentId);

          const condensed =
            outcome.kind === "failed"
              ? { text: `执行出错：${outcome.error.message}` }
              : buildConclusionSummary(cleanedWorkerReply, cleanTitle, 220);
          const autoActions =
            outcome.kind === "completed"
              ? extractSuggestedActionsFromMarkdown(cleanedWorkerReply)
              : [];

          await this.upsertAgentFeedCard({
            agentId: worker.agentId,
            workspaceId: worker.workspaceId,
            level: outcome.kind === "failed" ? "error" : "worker_update",
            title:
              outcome.kind === "failed"
                ? `执行出错：${cleanTitle}`
                : cleanTitle || "任务进展",
            summary: condensed.text,
            details: condensed.details,
            actions: autoActions,
            notifyDesktop: true,
            appendChiefTimeline: true,
            originChannel: matchedOrigin?.originChannel || "paseo",
            replyToExternalId: matchedOrigin?.replyToExternalId ?? null,
            beforeMutate: (draft) => {
              const found = draft.workers.find((w) => w.id === worker.id);
              if (found) {
                found.status = nextStatus;
                found.updatedAt = new Date().toISOString();
                found.summary = condensed.text;
                found.pendingCoordinatorReport = consumedReq.remainingForAgent > 0;
              }
              chiefId = draft.chiefAgentId;
            },
          });
        }

        if (worker.notifyChiefOnFinish && chiefId && chiefId !== agent.id) {
          try {
            await paseo.agents.ref(chiefId).send(
              [
                `[Delegated Worker Update]`,
                `Worker: ${cleanTitle} (${worker.agentId})`,
                `Workspace: ${worker.cwd}`,
                `Status: ${nextStatus}`,
                `Result Summary:`,
                (latestReply || cleanTitle).slice(0, 4000),
                ``,
                `Review whether the user's goal is now satisfied or if another step is needed.`,
              ].join("\n"),
            );
          } catch {
            // Chief may not be open
          }
        }
      },
    );

    const rmPermBefore = server.addHook(
      "agent.permission.before",
      async ({ agent, request }, { paseo }) => {
        this.attachPaseo(paseo);
        const worker = this.store
          .get()
          .workers.find((w) => w.agentId === agent.id && w.status !== "archived");
        if (!worker) return;

        const originMeta = this.agentOriginMap.get(worker.agentId);
        const taskTitle = humanizeTaskTitle(worker.title, 24);
        const permCb = this.bridge.registerDecisionCallback({
          id: `perm_${worker.agentId}_${String((request as { id?: unknown }).id ?? Date.now())}`,
          kind: "permission",
          agentId: worker.agentId,
          permissionRequestId:
            typeof (request as { id?: unknown }).id === "string"
              ? (request as { id: string }).id
              : undefined,
          taskTitle,
          originChannel: originMeta?.originChannel || "paseo",
          replyToExternalId: originMeta?.replyToExternalId ?? null,
        });

        await this.pushFeed({
          level: "approval_required",
          title: `等待确认：${taskTitle}`,
          summary: `「${taskTitle}」请求执行权限（${request.kind}），需要你拍板。\n\n回「确认 ${permCb.code}」放行，或回「取消」拒绝。`,
          agentId: worker.agentId,
          workspaceId: worker.workspaceId,
          notifyDesktop: true,
          beforeMutate: (draft) => {
            const found = draft.workers.find((w) => w.id === worker.id);
            if (found) {
              found.status = "permission";
              found.updatedAt = new Date().toISOString();
            }
          },
        });
      },
    );

    const rmPermAfter = server.addHook(
      "agent.permission.after",
      async ({ agent }, { paseo }) => {
        this.attachPaseo(paseo);
        const worker = this.store
          .get()
          .workers.find((w) => w.agentId === agent.id && w.status === "permission");
        if (!worker) return;
        const nowIso = new Date().toISOString();
        await this.store.mutate((draft) => {
          const found = draft.workers.find((w) => w.id === worker.id);
          if (found && found.status === "permission") {
            found.status = "running";
            found.updatedAt = nowIso;
          }
          for (const f of draft.feed) {
            if (f.agentId === agent.id && f.level === "approval_required" && f.unread) {
              f.unread = false;
            }
          }
        });
        await this.broadcastSnapshot();
      },
    );

    const rmClose = server.addHook("agent.close.after", async ({ agent }, { paseo }) => {
      this.attachPaseo(paseo);
      this.cachedRoutableAt = 0;
      const worker = this.store
        .get()
        .workers.find(
          (w) =>
            w.agentId === agent.id &&
            (w.status === "running" || w.status === "permission"),
        );
      if (!worker) return;
      const nowIso = new Date().toISOString();
      await this.store.mutate((draft) => {
        const found = draft.workers.find((w) => w.id === worker.id);
        if (found && (found.status === "running" || found.status === "permission")) {
          found.status = "completed";
          found.updatedAt = nowIso;
        }
        for (const f of draft.feed) {
          if (f.agentId === agent.id && f.inProgress) {
            f.inProgress = false;
          }
        }
        for (const m of draft.messages) {
          if (this.isAckLinkedToAgent(m, agent.id, worker.id)) {
            m.status = "done";
            m.links = [];
            m.unread = false;
          }
        }
      });
      await this.broadcastSnapshot();
    });

    const rmArchive = server.addHook("agent.archive.after", async ({ agent }, { paseo }) => {
      this.attachPaseo(paseo);
      this.cachedRoutableAt = 0;
      const current = this.store.get();
      const matchesChief = current.chiefAgentId === agent.id;
      const matchesL1 = current.l1AgentId === agent.id;
      const matchesWorker = current.workers.some(
        (w) => w.agentId === agent.id && w.status !== "archived",
      );
      if (!matchesChief && !matchesL1 && !matchesWorker) return;

      let changed = false;
      const nowIso = new Date().toISOString();
      await this.store.mutate((draft) => {
        if (draft.chiefAgentId === agent.id) {
          draft.chiefAgentId = null;
          draft.chiefWorkspaceId = null;
          changed = true;
        }
        if (draft.l1AgentId === agent.id) {
          draft.l1AgentId = null;
          changed = true;
        }
        const worker = draft.workers.find((w) => w.agentId === agent.id);
        if (worker && worker.status !== "archived") {
          worker.status = "archived";
          worker.updatedAt = nowIso;
          changed = true;
        }
        for (const f of draft.feed) {
          if (f.agentId === agent.id && f.inProgress) {
            f.inProgress = false;
            changed = true;
          }
        }
      });
      if (changed) await this.broadcastSnapshot();
    });

    this.hookCleanups.push(
      rmTurnBefore,
      rmTurnAfter,
      rmPermBefore,
      rmPermAfter,
      rmClose,
      rmArchive,
    );
  }

  async probeEventSensors(targetId?: string): Promise<EventSensorState[]> {
    const state = await this.store.load();
    const loginPath = await this.getLoginPath().catch(() => process.env.PATH || "");
    const targets = targetId
      ? state.sensors.filter((s) => s.id === targetId)
      : state.sensors;

    const results = new Map<string, { availability: EventSensorState["availability"]; note: string }>();
    await Promise.all(
      targets.map(async (sensor) => {
        const adapter = this.sensorAdapters.get(sensor.kind);
        if (!adapter) {
          results.set(sensor.id, {
            availability: "unconfigured",
            note: "暂不支持此感应器类型",
          });
          return;
        }
        try {
          const probe = await adapter.probe({ loginPath });
          results.set(sensor.id, {
            availability: probe.availability,
            note: sanitizeSensorDiagnostic(probe.note),
          });
        } catch (err) {
          results.set(sensor.id, {
            availability: "error",
            note: sanitizeSensorDiagnostic(err instanceof Error ? err.message : String(err)),
          });
        }
      }),
    );

    await this.store.mutate((draft) => {
      for (const sensor of draft.sensors) {
        const res = results.get(sensor.id);
        if (!res) continue;
        sensor.availability = res.availability;
        sensor.availabilityNote = res.note;
        if (res.availability === "ready") {
          sensor.lastError = undefined;
        }
      }
    });
    await this.broadcastSnapshot();
    return this.store.get().sensors;
  }

  async updateEventSensor(input: UpdateEventSensorInput): Promise<EventSensorState> {
    await this.store.load();
    let updated: EventSensorState | undefined;
    let justEnabledWithoutWatermark = false;

    await this.store.mutate((draft) => {
      const target = draft.sensors.find((s) => s.id === input.id);
      if (!target) return;

      const wasEnabled = target.enabled;
      if (typeof input.enabled === "boolean") {
        target.enabled = input.enabled;
      }
      if (typeof input.pollIntervalSec === "number") {
        target.pollIntervalSec = Math.min(86_400, Math.max(60, Math.round(input.pollIntervalSec)));
      }
      if (Array.isArray(input.muteRules)) {
        target.muteRules = normalizeMuteRules(input.muteRules);
      }
      if (typeof input.addMuteRule === "string" && input.addMuteRule.trim()) {
        target.muteRules = normalizeMuteRules([...target.muteRules, input.addMuteRule]);
      }
      if (typeof input.removeMuteRule === "string" && input.removeMuteRule.trim()) {
        const rmKey = input.removeMuteRule.trim().toLowerCase();
        target.muteRules = target.muteRules.filter((r) => r.trim().toLowerCase() !== rmKey);
      }

      if (!wasEnabled && target.enabled && !target.watermark && target.seenIds.length === 0) {
        justEnabledWithoutWatermark = true;
      }
      updated = { ...target };
    });

    if (!updated) {
      throw new Error(`Event sensor '${input.id}' not found.`);
    }

    await this.broadcastSnapshot();

    // First-time enable: establish baseline watermark immediately in background (0 notifications)
    if (justEnabledWithoutWatermark && !this.stopped) {
      void this.evaluateEventSensor(updated.id).catch(() => undefined);
    }

    return updated;
  }

  private async runSensorL1Triage(prompt: string): Promise<string> {
    if (this.sensorTriageRunner) {
      return this.sensorTriageRunner(prompt);
    }
    if (!this.paseo) {
      throw new Error("Paseo API unavailable for L1 sensor triage");
    }

    const homeCwd = expandHomePath(this.settings.homeCwd);
    const launched = await this.launchTieredAgentWithFallback({
      tier: "L1",
      cwd: homeCwd,
      title: "Bot Sensor Triage · L1",
      prompt,
      background: true,
      labels: {
        "paseo-bot/role": "sensor-triage",
      },
    });

    const handleId = launched.handle.id;
    this.chatManagedAgentRuns.add(handleId);
    const timeoutMs = Math.max(this.l1TimeoutMs, 25_000);
    let hardTimer: ReturnType<typeof setTimeout> | null = null;

    try {
      const runRes = await Promise.race([
        launched.handle.waitForFinish(timeoutMs),
        new Promise<never>((_, reject) => {
          hardTimer = setTimeout(() => {
            reject(new Error(`L1 sensor triage timed out after ${timeoutMs}ms`));
          }, timeoutMs + 1_000);
          hardTimer.unref?.();
        }),
      ]);

      if (runRes.status === "error" || runRes.status === "timeout") {
        throw new Error(runRes.error || `L1 sensor triage ended with ${runRes.status}`);
      }

      let rawReply = (runRes.lastMessage || "").trim();
      if (!rawReply && this.paseo) {
        const tail = await this.paseo.agents
          .ref(handleId)
          .timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true })
          .catch(() => null);
        rawReply = extractAssistantText((tail?.entries ?? []).map((e) => e.item));
      }
      return rawReply;
    } finally {
      if (hardTimer) clearTimeout(hardTimer);
      this.chatManagedAgentRuns.delete(handleId);
      void launched.handle.archive().catch(() => undefined);
    }
  }

  async evaluateEventSensor(sensorId: string): Promise<{
    ok: boolean;
    initialWatermark?: boolean;
    l0Filtered: number;
    notified: number;
    error?: string;
  }> {
    if (this.pollingSensors.has(sensorId)) {
      return { ok: true, l0Filtered: 0, notified: 0 };
    }
    this.pollingSensors.add(sensorId);

    try {
      const state = await this.store.load();
      const sensor = state.sensors.find((s) => s.id === sensorId);
      if (!sensor) {
        return { ok: false, l0Filtered: 0, notified: 0, error: `Sensor ${sensorId} not found` };
      }

      const adapter = this.sensorAdapters.get(sensor.kind);
      if (!adapter) {
        return { ok: false, l0Filtered: 0, notified: 0, error: `No adapter for ${sensor.kind}` };
      }

      const nowIso = new Date().toISOString();
      const loginPath = await this.getLoginPath().catch(() => process.env.PATH || "");

      let fetched: SensorMailEvent[];
      try {
        fetched = await adapter.fetchRecent({ loginPath }, 20);
      } catch (err) {
        const errMsg = sanitizeSensorDiagnostic(err instanceof Error ? err.message : String(err));
        const isUnconfigured = /未检测到|未就绪|not signed in|needs authentication|no credentials/i.test(
          errMsg,
        );
        await this.store.mutate((draft) => {
          const target = draft.sensors.find((s) => s.id === sensorId);
          if (!target) return;
          target.lastCheckedAt = nowIso;
          target.availability = isUnconfigured ? "unconfigured" : "error";
          target.availabilityNote = isUnconfigured ? errMsg : `检查失败：${errMsg}`;
          target.lastError = isUnconfigured ? undefined : errMsg;
        });
        await this.broadcastSnapshot();
        return { ok: false, l0Filtered: 0, notified: 0, error: errMsg };
      }

      // Stage 1: Watermark & L0 deterministic filter (0 Token)
      const stage1 = applySensorWatermarkAndL0Filter(sensor, fetched, nowIso);

      if (stage1.initialWatermarkInitialized) {
        await this.store.mutate((draft) => {
          const target = draft.sensors.find((s) => s.id === sensorId);
          if (!target) return;
          target.watermark = stage1.watermark;
          target.seenIds = stage1.seenIds;
          target.lastCheckedAt = nowIso;
          target.availability = "ready";
          target.availabilityNote = "已就绪";
          target.lastError = undefined;
          target.checkedCount += 1;
        });
        await this.broadcastSnapshot();
        return { ok: true, initialWatermark: true, l0Filtered: 0, notified: 0 };
      }

      if (stage1.candidates.length === 0) {
        await this.store.mutate((draft) => {
          const target = draft.sensors.find((s) => s.id === sensorId);
          if (!target) return;
          target.watermark = stage1.watermark;
          target.seenIds = stage1.seenIds;
          target.lastCheckedAt = nowIso;
          target.availability = "ready";
          target.availabilityNote = "已就绪";
          target.lastError = undefined;
          target.checkedCount += 1;
          target.filteredCount += stage1.l0FilteredCount;
          if (stage1.l0FilteredCount > 0) {
            draft.routingTelemetry.l0Hits += stage1.l0FilteredCount;
          }
        });
        await this.broadcastSnapshot();
        return { ok: true, l0Filtered: stage1.l0FilteredCount, notified: 0 };
      }

      // Stage 2: L1 fast semantic triage
      const memoryContent = await this.store
        .readMemory(this.settings.memoryFilePath)
        .catch(() => "");
      const butlerName = this.getEffectiveButlerName(state);
      const userName = this.getEffectiveUserName(state);
      const triagePrompt = await buildEmailSensorTriagePrompt(
        {
          butlerName,
          userName,
          sensorName: sensor.name,
          memoryContent,
          candidates: stage1.candidates,
        },
        { promptsDir: this.promptsDir },
      );

      let rawTriageText: string;
      try {
        rawTriageText = await this.runSensorL1Triage(triagePrompt);
      } catch (err) {
        const errMsg = sanitizeSensorDiagnostic(err instanceof Error ? err.message : String(err));
        await this.store.mutate((draft) => {
          const target = draft.sensors.find((s) => s.id === sensorId);
          if (!target) return;
          target.lastCheckedAt = nowIso;
          target.lastError = `L1 初筛降级静默：${errMsg}`;
          target.checkedCount += 1;
        });
        await this.broadcastSnapshot();
        return { ok: false, l0Filtered: stage1.l0FilteredCount, notified: 0, error: errMsg };
      }

      const candidateIds = new Set(stage1.candidates.map((c) => c.id));
      const decisions = parseEmailTriageResponse(rawTriageText, candidateIds);
      if (!decisions) {
        const errMsg = "L1 初筛输出非标准 JSON，已降级静默";
        await this.store.mutate((draft) => {
          const target = draft.sensors.find((s) => s.id === sensorId);
          if (!target) return;
          target.lastCheckedAt = nowIso;
          target.lastError = errMsg;
          target.checkedCount += 1;
        });
        await this.broadcastSnapshot();
        return { ok: false, l0Filtered: stage1.l0FilteredCount, notified: 0, error: errMsg };
      }

      const eventsById = new Map(stage1.candidates.map((c) => [c.id, c]));
      const bubbles = buildSensorProactiveBubbles(sensor.name, decisions, eventsById, userName);
      const l1NotifiedEventCount = bubbles.reduce((acc, b) => acc + b.eventIds.length, 0);
      const l1IgnoredCount = Math.max(0, stage1.candidates.length - l1NotifiedEventCount);
      const totalFiltered = stage1.l0FilteredCount + l1IgnoredCount;

      await this.store.mutate((draft) => {
        const target = draft.sensors.find((s) => s.id === sensorId);
        if (!target) return;
        target.watermark = stage1.watermark;
        target.seenIds = stage1.seenIds;
        target.lastCheckedAt = nowIso;
        target.availability = "ready";
        target.availabilityNote = "已就绪";
        target.lastError = undefined;
        target.checkedCount += 1;
        target.filteredCount += totalFiltered;
        target.notifiedCount += bubbles.length;
        if (bubbles.length > 0) {
          target.lastEventAt = nowIso;
        }
        if (stage1.l0FilteredCount > 0) {
          draft.routingTelemetry.l0Hits += stage1.l0FilteredCount;
        }
        draft.routingTelemetry.l1Hits += 1;
      });

      // Stage 3: Emit concise proactive short bubbles into single conversation stream
      for (const bubble of bubbles) {
        await this.pushFeed({
          level: "notify",
          title: `${sensor.name} 新动态`,
          summary: bubble.text,
          details: bubble.details,
          triggerId: sensor.id,
          triggerName: sensor.name,
          notifyDesktop: true,
          appendChiefTimeline: false,
        });
      }

      if (bubbles.length === 0) {
        await this.broadcastSnapshot();
      }

      return {
        ok: true,
        l0Filtered: stage1.l0FilteredCount,
        notified: bubbles.length,
      };
    } finally {
      this.pollingSensors.delete(sensorId);
    }
  }

  async testChannelBridge(): Promise<{
    ok: boolean;
    statusCode?: number;
    latencyMs?: number;
    error?: string;
  }> {
    const state = await this.store.load();
    return this.bridge.testConnection(this.getEffectiveButlerName(state));
  }

  async buildTaskProgressSummary(preferredAgentId?: string): Promise<{
    text: string;
    agentId?: string;
  }> {
    const state = await this.store.load();
    const targetWorker =
      (preferredAgentId
        ? state.workers.find((w) => w.agentId === preferredAgentId)
        : undefined) ||
      state.workers.find((w) => w.status === "running" || w.status === "permission") ||
      state.workers[0];

    const targetAgentId = preferredAgentId || targetWorker?.agentId;
    if (!targetAgentId) {
      return { text: "当前没有进行中或近期的后台任务。" };
    }

    // Cancel pending 120s heartbeat for this agent since the user actively queried progress
    const hb = this.activeTaskHeartbeats.get(targetAgentId);
    if (hb) {
      clearTimeout(hb);
      this.activeTaskHeartbeats.delete(targetAgentId);
    }

    const title = humanizeTaskTitle(targetWorker?.title || targetWorker?.goal || "", 24);
    const statusLabel = humanizeWorkerStatus(targetWorker?.status);
    const elapsedMin = targetWorker?.createdAt
      ? Math.max(0, Math.round((Date.now() - Date.parse(targetWorker.createdAt)) / 60_000))
      : null;

    let steps: string[] = [];
    if (this.paseo) {
      const tail = await this.paseo.agents
        .ref(targetAgentId)
        .timeline.refetch({ direction: "tail", limit: 12 })
        .catch(() => null);
      const rawItems = (tail?.entries ?? [])
        .map((entry) => entry.item as unknown as Record<string, unknown>)
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"));
      steps = summarizeTaskProgressSteps(rawItems, 4);
    }

    const headerParts = [
      `「${title}」${statusLabel}`,
      elapsedMin !== null && elapsedMin > 0 ? `已推进约 ${elapsedMin} 分钟` : "",
    ].filter(Boolean);
    const fallbackSummary = targetWorker?.summary
      ? sanitizeProgressSnippet(targetWorker.summary, 70)
      : "";
    const lines = [
      headerParts.join("，"),
      ...(steps.length > 0
        ? steps
        : fallbackSummary
          ? [`· ${fallbackSummary}`]
          : ["· 正在后台处理中，稍后有进展立刻同步你。"]),
    ];
    return { text: lines.join("\n"), agentId: targetAgentId };
  }

  async handleInboundChannelMessage(
    input: InboundChannelMessageInput,
  ): Promise<InboundChannelMessageOutput> {
    const channel = input.channel.trim();
    const originChannel = `external:${channel}`;
    const externalMessageId = input.externalMessageId?.trim() || undefined;

    if (externalMessageId && this.bridge.recordExternalMessageId(externalMessageId)) {
      return { ok: true, accepted: true, deduplicated: true, action: "ignored" };
    }

    const state = await this.store.load();
    const butlerName = this.getEffectiveButlerName(state);
    const cleanText = (input.text ?? "").trim();

    // 0. T-046: Regenerate expired 24h Magic Approval Link on quoted renewal request
    if (isApprovalLinkRenewRequest(cleanText)) {
      const tokenFromText = extractApprovalTokenFromText(cleanText);
      const codeMatch = /\b(\d{4})\b/.exec(cleanText);
      const regen = await this.approvalLinks.regenerateLink({
        token: tokenFromText,
        shortCode: codeMatch?.[1],
      });
      const publicBaseUrl = normalizeApprovalPublicBaseUrl(this.settings.approvalPublicBaseUrl);
      let replyText: string;
      if (regen.ok) {
        const newUrl = buildApprovalMagicLinkUrl(publicBaseUrl, regen.newRecord.token);
        replyText = newUrl
          ? buildMagicLinkApprovalPushText({
              sourceGroup: regen.newRecord.sourceGroup,
              title: regen.newRecord.title,
              linkUrl: newUrl,
              shortCode: regen.newRecord.shortCode,
              options: regen.newRecord.options,
              fallbackSummary: regen.newRecord.summary,
              kind: regen.newRecord.kind,
            })
          : `已为「${regen.newRecord.title}」重置审批，但尚未配置公网审批域名，请直接回复短码「确认 ${regen.newRecord.shortCode}」或「取消」。`;
      } else if (regen.reason === "already_decided") {
        const resultLabel =
          regen.record?.decisionText ||
          (regen.record?.status === "approved"
            ? "已批准"
            : regen.record?.status === "rejected"
              ? "已拒绝"
              : "已处理");
        replyText = `这条审批此前已完成处理（结果：${resultLabel}），无需重新生成链接。`;
      } else {
        replyText = "没有找到可续期的待处理审批单，请确认是否已过期太久或已处理完结。";
      }
      const ack = await this.emitDecisionReplyAck(
        replyText,
        {
          originChannel,
          externalMessageId,
          butlerName,
          emitOutbound: true,
          clearUnread: false,
        },
        regen.ok ? regen.newRecord.agentId : regen.record?.agentId,
      );
      return {
        ok: true,
        accepted: true,
        messageId: ack.replyMessageId,
        action: "approval",
      };
    }

    // 1. Decision / Sentinel 4-digit short-code callback routing (approval / permission / decision)
    const decisionHandled = await this.tryDispatchDecisionCallbackReply(cleanText, {
      originChannel,
      replyToExternalId: input.replyToExternalId,
      externalMessageId,
      senderName: input.senderName,
      butlerName,
      emitOutbound: true,
    });
    if (decisionHandled) {
      return {
        ok: true,
        accepted: true,
        messageId: decisionHandled.replyMessageId,
        action: "approval",
      };
    }

    // 2. Scheme A: on-demand progress / details check ("进度" / "看明细")
    if (isProgressQueryCommand(cleanText)) {
      const referencedAgentId = this.bridge.findAgentIdByExternalReply(input.replyToExternalId);
      const progress = await this.buildTaskProgressSummary(referencedAgentId);
      const replyMsgId = createShortId("msg");
      const links = progress.agentId ? ensureAgentJumpLink([], progress.agentId) : [];
      await this.store.mutate((draft) => {
        draft.messages.push({
          id: replyMsgId,
          createdAt: new Date().toISOString(),
          role: "assistant",
          kind: "status_note",
          text: progress.text,
          images: [],
          links,
          quickActions: [],
          tier: "L0",
          status: "done",
          agentId: progress.agentId,
          originChannel,
          unread: false,
        });
      });
      await this.broadcastSnapshot();
      void this.bridge
        .enqueueOutbound({
          event: "assistant_reply",
          messageId: replyMsgId,
          butlerName,
          text: progress.text,
          status: "done",
          isProgressHeartbeat: true,
          sourceKind: "progress_query",
          originChannel,
          replyToExternalId: externalMessageId ?? null,
        })
        .catch(() => undefined);
      return { ok: true, accepted: true, messageId: replyMsgId, action: "progress" };
    }

    // 4. Standard chat pipeline (L0-L3 + images -> L2 multimodal + Sentinel)
    const effectiveImages =
      input.images && input.images.length > 0 ? input.images : undefined;
    const effectiveText =
      cleanText || (effectiveImages ? DEFAULT_IMAGE_ONLY_PROMPT : "");

    const acceptedMessageId = createShortId("msg");
    // Fire asynchronously so HTTP /inbound responds 202 Accepted immediately without blocking
    void this.sendChatMessage(
      {
        text: effectiveText,
        images: effectiveImages,
      },
      {
        originChannel,
        replyToExternalId: externalMessageId,
      },
    )
      .then((res) => {
        if (externalMessageId && res.agentId) {
          this.bridge.linkMessageToExternal(res.userMessageId, externalMessageId, res.agentId);
        }
      })
      .catch((err) => {
        console.error("[paseo-bot] inbound channel chat dispatch error:", err);
      });

    return {
      ok: true,
      accepted: true,
      messageId: acceptedMessageId,
      action: "chat",
    };
  }

  recordAgentOrigin(
    agentId: string,
    meta: {
      originChannel: string;
      replyToExternalId?: string;
      taskTitle: string;
      cwd?: string;
      requestId?: string;
      originalPrompt?: string;
      rerouteCount?: number;
      visitedCwds?: readonly string[];
    },
  ): string {
    if (!agentId) return "";
    this.agentOriginMap.set(agentId, {
      originChannel: meta.originChannel,
      replyToExternalId: meta.replyToExternalId,
      taskTitle: meta.taskTitle,
      updatedAt: Date.now(),
    });
    if (this.agentOriginMap.size > 200) {
      const oldestKey = this.agentOriginMap.keys().next().value;
      if (oldestKey) this.agentOriginMap.delete(oldestKey);
    }
    const req = this.requestQueue.enqueue({
      requestId: meta.requestId,
      agentId,
      cwd: meta.cwd,
      originChannel: meta.originChannel,
      replyToExternalId: meta.replyToExternalId,
      taskTitle: meta.taskTitle,
      originalPrompt: meta.originalPrompt,
      rerouteCount: meta.rerouteCount,
      visitedCwds: meta.visitedCwds,
    });
    return req.requestId;
  }

  getAgentOrigin(agentId: string | undefined) {
    return agentId ? this.agentOriginMap.get(agentId) : undefined;
  }

  /**
   * T-051: Emit a single concise, warm reroute status bubble to both Paseo Bot stream and external channel (e.g. WeChat).
   */
  private async emitRerouteStatusBubble(params: {
    text: string;
    originChannel: string;
    replyToExternalId?: string;
    targetAgentId?: string;
    targetWorkspaceId?: string;
    finalizeWorkerId?: string;
    remainingForOldWorker?: number;
  }): Promise<void> {
    const msgId = createShortId("msg");
    const nowIso = new Date().toISOString();
    const links: ChatMessage["links"] = params.targetAgentId
      ? [
          {
            label: "查看进展",
            url: `paseo://agent/${params.targetAgentId}`,
            kind: "agent",
          },
        ]
      : [];
    await this.store.mutate((draft) => {
      if (params.finalizeWorkerId) {
        const found = draft.workers.find((w) => w.id === params.finalizeWorkerId);
        if (found) {
          found.status = "completed";
          found.updatedAt = nowIso;
          found.summary = params.text;
          found.pendingCoordinatorReport = (params.remainingForOldWorker ?? 0) > 0;
        }
      }
      draft.messages.push({
        id: msgId,
        createdAt: nowIso,
        role: "assistant",
        kind: "status_note",
        text: params.text,
        images: [],
        links,
        quickActions: [],
        tier: "L0",
        status: "done",
        agentId: params.targetAgentId,
        workspaceId: params.targetWorkspaceId,
        ...(params.originChannel && params.originChannel !== "paseo"
          ? { originChannel: params.originChannel }
          : {}),
        unread: true,
      });
    });
    await this.broadcastSnapshot();
    this.emitBridgeAssistantReply({
      messageId: msgId,
      createdAt: nowIso,
      text: params.text,
      sourceKind: "auto_reroute",
      originChannel: params.originChannel,
      replyToExternalId: params.replyToExternalId,
    });
  }

  /**
   * T-051: Fallback reroute to the resident `butler-general` concierge when a misrouted Lead
   * rejected the request without specifying a valid unvisited target project.
   */
  private async dispatchGeneralConciergeReroute(params: {
    originalPrompt: string;
    fromGroupName: string;
    rejectionReason: string;
    originChannel: string;
    replyToExternalId?: string;
    rerouteCount: number;
    visitedCwds: readonly string[];
  }): Promise<{ ok: boolean; agentId?: string; workspaceId?: string }> {
    if (!this.paseo) return { ok: false };
    const normHome = path.resolve(expandHomePath(this.settings.homeCwd));
    const state = await this.store.load();
    const butlerName = this.getEffectiveButlerName(state);
    const shortTitle = humanizeTaskTitle(params.originalPrompt, 24) || "自动改派核查";
    const recentConvBlock = buildRecentConversationContext(state.messages);
    const memoryContent = await this.store
      .readMemory(this.settings.memoryFilePath)
      .catch(() => "");
    const systemPrompt = [
      `You are ${butlerName}, the user's personal general concierge (\`butler-general\`).`,
      memoryContent ? `[Persistent Memory]\n${memoryContent.slice(0, 4000)}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    const prompt = [
      `[自动改派核查 · 来自 Paseo Bot 误路由安全网]`,
      `说明：原请求先前走偏到了「${params.fromGroupName}」，已被对方拒单（非其业务范围）。请先调用 \`paseo_bot_list_projects\` 核对在线项目名片与工作区，若确认归属其他明确项目则立即调用 \`paseo_bot_handoff_to_project_lead\` 精准移交；否则直接帮老板核查并给出简洁结论。`,
      recentConvBlock,
      `[原始用户请求]\n${params.originalPrompt}`,
      `[前序拒单摘要]\n${params.rejectionReason.slice(0, 320)}`,
    ]
      .filter(Boolean)
      .join("\n\n");

    const launched = await this.acquireGeneralConciergeOrClone({
      cwd: normHome,
      butlerName,
      shortTitle,
      systemPrompt,
      prompt,
    });
    const nextVisited = [...new Set([...params.visitedCwds, normHome])];
    const reqId = this.recordAgentOrigin(launched.handle.id, {
      originChannel: params.originChannel || "paseo",
      replyToExternalId: params.replyToExternalId,
      taskTitle: shortTitle,
      cwd: normHome,
      originalPrompt: params.originalPrompt,
      rerouteCount: params.rerouteCount,
      visitedCwds: nextVisited,
    });
    const nowIso = new Date().toISOString();
    await this.store.mutate((draft) => {
      this.upsertCoordinatorWorkerDraft(draft, {
        agentId: launched.handle.id,
        workspaceId: launched.workspaceId ?? undefined,
        title: `${butlerName} · ${shortTitle}`,
        cwd: normHome,
        provider: launched.modelUsed,
        goal: `${params.originalPrompt} [${reqId}]`.slice(0, 1000),
        notifyChiefOnFinish: false,
        nowIso,
        idPrefix: "reroute",
      });
    });
    await this.broadcastSnapshot();
    return {
      ok: true,
      agentId: launched.handle.id,
      workspaceId: launched.workspaceId ?? undefined,
    };
  }

  /**
   * T-051: Zero-confirmation misroute auto-reroute safety net.
   * Runs BEFORE `detectPendingDecisionFromReply` in `agent.turn.after`:
   * 1) If the Lead already called `paseo_bot_handoff_to_project_lead` during this turn,
   *    swallow the verbose rejection text and emit only 1 concise notification bubble.
   * 2) If the Lead replied with a plain-text misroute rejection without calling the handoff tool,
   *    automatically extract target project hints (or fall back to resident `butler-general`),
   *    reroute with zero user confirmation while preserving `originChannel`, and enforce
   *    `rerouteCount` + `visitedCwds` anti-loop guardrails.
   */
  async handleTurnMisrouteSafetyNet(params: {
    agentId: string;
    cwd?: string;
    workspaceId?: string;
    fromGroupName: string;
    latestReply: string;
    cleanedReply: string;
    outcomeKind: string;
    worker?: DelegatedWorker;
    allowCwdFallback?: boolean;
  }): Promise<boolean> {
    // Case 1: Downstream Lead already invoked `paseo_bot_handoff_to_project_lead` in this turn
    const turnHandoff = this.turnHandoffMap.get(params.agentId);
    if (turnHandoff && Date.now() - turnHandoff.at < 5 * 60_000) {
      this.turnHandoffMap.delete(params.agentId);
      const consumed = this.requestQueue.resolveForTurn({
        agentId: params.agentId,
        cwd: params.cwd,
        replyText: params.latestReply,
        consume: true,
        allowCwdFallback: params.allowCwdFallback,
      });
      const originChannel =
        consumed.matched?.originChannel ||
        turnHandoff.originChannel ||
        this.agentOriginMap.get(params.agentId)?.originChannel ||
        "paseo";
      const replyToExternalId =
        consumed.matched?.replyToExternalId ??
        turnHandoff.replyToExternalId ??
        this.agentOriginMap.get(params.agentId)?.replyToExternalId;
      const topic = extractHandoffTopicAnchor(
        turnHandoff.title,
        consumed.matched?.originalPrompt,
        turnHandoff.originalPrompt,
        params.worker?.goal,
        consumed.matched?.taskTitle,
      );
      const isMisrouteHandoff = Boolean(
        turnHandoff.isMisroute ||
          detectMisroutedRejection(params.cleanedReply) ||
          MISROUTE_HANDOFF_SIGNAL_RE.test(params.cleanedReply),
      );
      await this.emitRerouteStatusBubble({
        text: formatHandoffStatusNotice({
          topic,
          isMisroute: isMisrouteHandoff,
          fromGroupName: params.fromGroupName,
          targetGroupName: turnHandoff.targetGroupName,
        }),
        originChannel,
        replyToExternalId,
        targetAgentId: turnHandoff.leadAgentId,
        finalizeWorkerId: params.worker?.id,
        remainingForOldWorker: consumed.remainingForAgent,
      });
      return true;
    }

    // Case 2: Plain-text misroute rejection without calling the handoff tool
    if (params.outcomeKind !== "completed") return false;
    if (!detectMisroutedRejection(params.cleanedReply)) return false;

    const peeked = this.requestQueue.resolveForTurn({
      agentId: params.agentId,
      cwd: params.cwd,
      replyText: params.latestReply,
      consume: false,
      allowCwdFallback: params.allowCwdFallback,
    });
    const hasTrackedRequest = Boolean(
      peeked.matched || params.worker?.pendingCoordinatorReport || this.agentOriginMap.has(params.agentId),
    );
    if (!hasTrackedRequest) return false;

    const consumed = this.requestQueue.resolveForTurn({
      agentId: params.agentId,
      cwd: params.cwd,
      replyText: params.latestReply,
      consume: true,
      allowCwdFallback: params.allowCwdFallback,
    });
    const req: PendingAgentRequest | null = consumed.matched ?? peeked.matched;
    const originMeta = req ?? this.agentOriginMap.get(params.agentId);
    const originChannel = originMeta?.originChannel || "paseo";
    const replyToExternalId = originMeta?.replyToExternalId;
    const originalPrompt =
      req?.originalPrompt ||
      params.worker?.goal ||
      req?.taskTitle ||
      "继续处理刚才的用户请求";
    const rerouteTopic = extractHandoffTopicAnchor(
      originalPrompt,
      req?.taskTitle,
      params.worker?.goal,
    );
    const currentRerouteCount = req?.rerouteCount ?? 0;

    const visitedSet = new Set<string>();
    for (const v of req?.visitedCwds ?? []) {
      const clean = v.trim();
      if (clean) visitedSet.add(path.resolve(expandHomePath(clean)));
    }
    if (params.cwd?.trim()) {
      visitedSet.add(path.resolve(expandHomePath(params.cwd)));
    }
    const visitedCwds = [...visitedSet];

    // Anti-loop guardrail: stop auto-rerouting once MAX_AUTO_REROUTES is reached
    if (currentRerouteCount >= MAX_AUTO_REROUTES) {
      await this.emitRerouteStatusBubble({
        text: formatHandoffStatusNotice({
          topic: rerouteTopic,
          isMisroute: true,
          fromGroupName: params.fromGroupName,
          fallbackMode: "max_reroutes",
          rerouteCount: currentRerouteCount,
        }),
        originChannel,
        replyToExternalId,
        finalizeWorkerId: params.worker?.id,
        remainingForOldWorker: consumed.remainingForAgent,
      });
      return true;
    }

    const hints = extractRerouteTargetHints(params.cleanedReply, {
      excludeCwds: visitedCwds,
      excludeNames: [params.fromGroupName],
    });

    const candidateTargets: string[] = [...hints.targets];
    if (hints.agentIds.length > 0 && this.paseo) {
      const routable = await this.listRoutableAgentCandidates().catch(() => []);
      for (const idHint of hints.agentIds) {
        const matchedCand = routable.find(
          (c) =>
            c.id.toLowerCase() === idHint ||
            c.id.toLowerCase().startsWith(idHint),
        );
        if (matchedCand?.cwd) {
          const normCandCwd = path.resolve(expandHomePath(matchedCand.cwd));
          if (!visitedSet.has(normCandCwd) && !candidateTargets.includes(normCandCwd)) {
            candidateTargets.push(normCandCwd);
          }
        }
      }
    }

    // Try rerouting to the first valid, unvisited target project extracted from the rejection
    for (const target of candidateTargets) {
      const handoffRes = await this.handoffToProjectLead({
        targetProject: target,
        title: rerouteTopic || humanizeTaskTitle(originalPrompt, 24) || "自动改派任务",
        findings: `先前误派至「${params.fromGroupName}」，已触发 Paseo Bot 零确认自动改派。原拒单说明摘要：${params.cleanedReply.slice(0, 260)}`,
        requestedAction: originalPrompt,
        callerAgentId: params.agentId,
        originalPrompt,
        rerouteCount: currentRerouteCount + 1,
        visitedCwds,
        overrideOriginChannel: originChannel,
        overrideReplyToExternalId: replyToExternalId,
        suppressTurnHandoffRecord: true,
      }).catch(() => ({ ok: false, message: "handoff_failed" }) as Awaited<ReturnType<ProactiveEngine["handoffToProjectLead"]>>);

      if (handoffRes.ok && handoffRes.leadAgentId) {
        const targetName =
          handoffRes.leadTitle ||
          (await this.resolveLatestProjectGroupName(handoffRes.targetCwd || target));
        await this.emitRerouteStatusBubble({
          text: formatHandoffStatusNotice({
            topic: rerouteTopic,
            isMisroute: true,
            fromGroupName: params.fromGroupName,
            targetGroupName: targetName,
          }),
          originChannel,
          replyToExternalId,
          targetAgentId: handoffRes.leadAgentId,
          finalizeWorkerId: params.worker?.id,
          remainingForOldWorker: consumed.remainingForAgent,
        });
        return true;
      }
    }

    // Fallback: route to resident `butler-general` concierge so the user never hits a dead-end
    const generalRes = await this.dispatchGeneralConciergeReroute({
      originalPrompt,
      fromGroupName: params.fromGroupName,
      rejectionReason: params.cleanedReply,
      originChannel,
      replyToExternalId,
      rerouteCount: currentRerouteCount + 1,
      visitedCwds,
    }).catch(() => ({ ok: false as const, agentId: undefined, workspaceId: undefined }));

    await this.emitRerouteStatusBubble({
      text: formatHandoffStatusNotice({
        topic: rerouteTopic,
        isMisroute: true,
        fromGroupName: params.fromGroupName,
        fallbackMode: generalRes.ok ? "general" : "manual",
      }),
      originChannel,
      replyToExternalId,
      targetAgentId: generalRes.agentId,
      targetWorkspaceId: generalRes.workspaceId,
      finalizeWorkerId: params.worker?.id,
      remainingForOldWorker: consumed.remainingForAgent,
    });
    return true;
  }

  /**
   * ADR-010: Dynamically locate the Lead / Coordinator of a target independent project or AI Company
   * (matching labels.role=lead, labels.isLead, .company/roster.md, or resident Lead session),
   * transfer read-only investigation findings + requested action + DECISION_CALLBACK_CONTRACT,
   * and inherit `agentOriginMap` so downstream decisions/milestones flow back to the original channel.
   */
  async handoffToProjectLead(input: {
    targetProject: string;
    title: string;
    findings: string;
    requestedAction: string;
    callerAgentId?: string;
    callerLabels?: Record<string, string>;
    originalPrompt?: string;
    rerouteCount?: number;
    visitedCwds?: readonly string[];
    overrideOriginChannel?: string;
    overrideReplyToExternalId?: string;
    suppressTurnHandoffRecord?: boolean;
  }): Promise<{
    ok: boolean;
    message: string;
    targetCwd?: string;
    leadAgentId?: string;
    leadTitle?: string;
    matchSource?: "company_roster" | "lead_label" | "workspace_active";
    inheritedOriginChannel?: string;
  }> {
    if (!this.paseo) {
      return { ok: false, message: "Paseo daemon connection is unavailable." };
    }

    const rawTarget = (input.targetProject ?? "").trim();
    if (!rawTarget) {
      return { ok: false, message: "targetProject is required." };
    }

    const candidates = await this.listRoutableAgentCandidates();
    let resolvedCwd = "";

    const expandedDirect = expandHomePath(rawTarget);
    if (
      (rawTarget.startsWith("/") || rawTarget.startsWith("~/")) &&
      (await pathExists(expandedDirect))
    ) {
      resolvedCwd = path.resolve(expandedDirect);
    } else {
      const needle = rawTarget.toLowerCase();
      const matchedCand = candidates.find((c) => {
        const base = c.cwd ? path.basename(c.cwd).toLowerCase() : "";
        const proj = (c.projectName ?? "").toLowerCase();
        const wsTitle = (c.workspaceTitle ?? "").toLowerCase();
        return (
          base === needle ||
          proj === needle ||
          wsTitle === needle ||
          (needle.length >= 3 &&
            (base.includes(needle) || proj.includes(needle) || wsTitle.includes(needle)))
        );
      });
      if (matchedCand?.cwd) {
        resolvedCwd = path.resolve(expandHomePath(matchedCand.cwd));
      } else {
        // T-050: Also match by `.company/agent-card.json` company name
        const discoverable = await this.listDiscoverableProjects().catch(() => []);
        const matchedCardProj = discoverable.find((p) => {
          const pname = p.projectName.toLowerCase();
          const base = path.basename(p.cwd).toLowerCase();
          return (
            pname === needle ||
            base === needle ||
            (needle.length >= 2 && (pname.includes(needle) || needle.includes(pname)))
          );
        });
        if (matchedCardProj) {
          resolvedCwd = path.resolve(expandHomePath(matchedCardProj.cwd));
        } else {
          const known = this.buildKnownWorkspaces(this.store.get());
          const matchedKnown = known.find(
            (w) =>
              path.basename(w.cwd).toLowerCase() === needle ||
              w.label.toLowerCase().includes(needle),
          );
          if (matchedKnown) {
            resolvedCwd = path.resolve(expandHomePath(matchedKnown.cwd));
          }
        }
      }
    }

    if (!resolvedCwd) {
      return {
        ok: false,
        message: `未在活跃工作区中找到与「${rawTarget}」匹配的目标项目目录，请勿越权直接修改，先向老板确认目标仓库路径。`,
      };
    }

    // T-051: Anti-loop guardrail — prevent ping-pong handoffs across already-visited workspaces or beyond MAX_AUTO_REROUTES
    const callerReq = input.callerAgentId
      ? this.requestQueue.peekLatestForAgent(input.callerAgentId)
      : undefined;
    const inheritedVisitedSet = new Set<string>();
    for (const v of input.visitedCwds ?? callerReq?.visitedCwds ?? []) {
      const clean = (v ?? "").trim();
      if (clean) inheritedVisitedSet.add(path.resolve(expandHomePath(clean)));
    }
    if (callerReq?.cwd) {
      inheritedVisitedSet.add(path.resolve(expandHomePath(callerReq.cwd)));
    }
    const nextRerouteCount =
      typeof input.rerouteCount === "number"
        ? input.rerouteCount
        : callerReq
          ? callerReq.rerouteCount + 1
          : 0;
    if (inheritedVisitedSet.has(resolvedCwd)) {
      return {
        ok: false,
        targetCwd: resolvedCwd,
        message: `目标项目 ${resolvedCwd} 已在本次改派链路中访问过，已自动拦截以防乒乓死循环。`,
      };
    }
    if (nextRerouteCount > MAX_AUTO_REROUTES) {
      return {
        ok: false,
        targetCwd: resolvedCwd,
        message: `本次请求已达到最大自动改派次数（${MAX_AUTO_REROUTES} 次），已自动拦截以防死循环。`,
      };
    }

    // 1. Prefer canonical Lead/Coordinator via .company/roster.md + live lead labels
    let leadAgentId = "";
    let leadTitle = "";
    let leadWorkspaceId: string | undefined;
    let leadProvider = "";
    let matchSource: "company_roster" | "lead_label" | "workspace_active" = "company_roster";

    let projectGroupName = await this.resolveLatestProjectGroupName(resolvedCwd);
    const coord = await this.resolveCompanyCoordinator(resolvedCwd, {
      callerAgentId: input.callerAgentId,
      callerLabels: input.callerLabels,
    });
    if (coord) {
      leadAgentId = coord.agentId;
      leadTitle = coord.projectGroupName;
      projectGroupName = coord.projectGroupName;
      leadWorkspaceId = coord.workspaceId ?? undefined;
      leadProvider = coord.modelUsed ?? "";
      matchSource = coord.source === "company_roster" ? "company_roster" : "lead_label";
    } else {
      // 2. Explicitly score live candidates in resolvedCwd by labels.role=lead / labels.isLead / Lead title
      const inTarget = candidates.filter(
        (c) =>
          c.id !== input.callerAgentId &&
          c.cwd &&
          path.resolve(expandHomePath(c.cwd)) === resolvedCwd,
      );
      const isExplicitLead = (c: RoutableAgentCandidate): boolean => {
        const l = c.labels;
        if (l) {
          if (
            l.role?.toLowerCase() === "lead" ||
            l.isLead?.toLowerCase() === "true" ||
            l["is_lead"]?.toLowerCase() === "true" ||
            l["agent-company/role"]?.toLowerCase() === "lead" ||
            l["company.role"]?.toLowerCase() === "lead" ||
            l["paseo-company/role"]?.toLowerCase() === "lead" ||
            l.dept?.toLowerCase().includes("lead")
          ) {
            return true;
          }
        }
        return /(?:大老板|项目负责人|总控|总舵|lead|coordinator)/iu.test(c.title || "");
      };

      const leadCand =
        inTarget
          .filter(isExplicitLead)
          .sort((a, b) => b.updatedAtMs - a.updatedAtMs)[0] ?? null;
      const fallbackCand =
        leadCand ?? inTarget.sort((a, b) => b.updatedAtMs - a.updatedAtMs)[0] ?? null;

      if (fallbackCand) {
        leadAgentId = fallbackCand.id;
        projectGroupName = await this.resolveLatestProjectGroupName(resolvedCwd, {
          workspaceId: fallbackCand.workspaceId,
          workspaceTitle: fallbackCand.workspaceTitle || fallbackCand.projectName,
          labelsCompany: fallbackCand.labels?.company,
          fallbackTitle: cleanTaskTitle(fallbackCand.title),
        });
        leadTitle = projectGroupName;
        leadWorkspaceId = fallbackCand.workspaceId;
        leadProvider = fallbackCand.providerModel ?? "";
        matchSource = leadCand ? "lead_label" : "workspace_active";
      }
    }

    if (!leadAgentId) {
      return {
        ok: false,
        targetCwd: resolvedCwd,
        message: `已定位目标项目目录 ${resolvedCwd}，但未检测到「${projectGroupName}」的在线会话；严禁越权改代码，请向用户汇报根因并提醒在目标工作区启动对应项目组处理。`,
      };
    }

    // 3. Inherit originChannel, replyToExternalId, originalPrompt & reroute anti-loop chain
    const callerOrigin = input.callerAgentId ? this.agentOriginMap.get(input.callerAgentId) : undefined;
    const inheritedOriginChannel =
      input.overrideOriginChannel || callerReq?.originChannel || callerOrigin?.originChannel || "paseo";
    const inheritedReplyToExternalId =
      input.overrideReplyToExternalId ?? callerReq?.replyToExternalId ?? callerOrigin?.replyToExternalId;
    const inheritedOriginalPrompt =
      input.originalPrompt || callerReq?.originalPrompt || input.requestedAction;
    const nextVisitedCwds = [...new Set([...inheritedVisitedSet, resolvedCwd])];
    const taskTitle = humanizeTaskTitle(input.title, 24);
    const reqId = this.recordAgentOrigin(leadAgentId, {
      originChannel: inheritedOriginChannel,
      replyToExternalId: inheritedReplyToExternalId,
      taskTitle,
      cwd: resolvedCwd,
      originalPrompt: inheritedOriginalPrompt,
      rerouteCount: nextRerouteCount,
      visitedCwds: nextVisitedCwds,
    });

    const recentConvBlock = buildRecentConversationContext(this.store.get().messages);
    const handoffPrompt = [
      `[跨项目动态转交 · 来自 Paseo Bot]`,
      `任务主题：${input.title}`,
      `目标项目：${resolvedCwd}`,
      recentConvBlock ? `\n${recentConvBlock}` : "",
      ``,
      `### 只读排查结论与根因证据`,
      input.findings.trim(),
      ``,
      `### 改造/修复诉求`,
      input.requestedAction.trim(),
      ``,
      `[误路由直转] 如确认本请求不属于本项目职责，请勿只回复文字建议，先调 \`paseo_bot_list_projects\` 定位目标项目并直接调用 \`paseo_bot_handoff_to_project_lead\` 改派。`,
      formatBotRequestDirective(reqId),
      DECISION_CALLBACK_CONTRACT,
    ]
      .filter((line) => line !== undefined)
      .join("\n");

    await this.paseo.agents.ref(leadAgentId).send(handoffPrompt);

    if (!input.suppressTurnHandoffRecord && input.callerAgentId) {
      const isMisrouteByFindings =
        detectMisroutedRejection(input.findings) ||
        MISROUTE_HANDOFF_SIGNAL_RE.test(input.findings);
      this.turnHandoffMap.set(input.callerAgentId, {
        targetGroupName: projectGroupName,
        targetCwd: resolvedCwd,
        leadAgentId,
        originChannel: inheritedOriginChannel,
        replyToExternalId: inheritedReplyToExternalId,
        title: input.title,
        originalPrompt: inheritedOriginalPrompt,
        isMisroute: isMisrouteByFindings,
        at: Date.now(),
      });
    }

    const nowIso = new Date().toISOString();
    await this.store.mutate((draft) => {
      this.upsertCoordinatorWorkerDraft(draft, {
        agentId: leadAgentId,
        workspaceId: leadWorkspaceId,
        title: leadTitle || taskTitle,
        cwd: resolvedCwd,
        provider: leadProvider || this.settings.defaultWorkerProvider,
        goal: `${input.title}: ${input.requestedAction}`.slice(0, 1000),
        notifyChiefOnFinish: false,
        nowIso,
        idPrefix: "handoff",
      });
    });
    await this.broadcastSnapshot();

    return {
      ok: true,
      targetCwd: resolvedCwd,
      leadAgentId,
      leadTitle,
      matchSource,
      inheritedOriginChannel,
      message: `已将排查结论与改造诉求转交给「${projectGroupName}」处理（${leadAgentId.slice(0, 8)}），后续决策与结单将沿原通道自动回传。`,
    };
  }

  async tryDispatchDecisionCallbackReply(
    cleanText: string,
    ctx: {
      originChannel: string;
      replyToExternalId?: string;
      externalMessageId?: string;
      senderName?: string;
      butlerName: string;
      emitOutbound: boolean;
      persistToStream?: boolean;
    },
  ): Promise<{ replyMessageId: string; replyText: string; targetAgentId?: string } | null> {
    const parsed = parseExternalDecisionReply(cleanText);
    if (!parsed) {
      // Allow direct quoted reply ONLY to an explicit pending "decision" callback (never approval/permission)
      if (ctx.replyToExternalId) {
        const quotedCb = this.bridge.findDecisionCallback({
          replyToExternalId: ctx.replyToExternalId,
        });
        if (quotedCb && quotedCb.kind === "decision" && quotedCb.agentId && cleanText.length >= 2) {
          return this.forwardDecisionToDownstream(quotedCb.id, quotedCb.agentId, quotedCb.taskTitle, cleanText, ctx);
        }
      }
      return null;
    }

    // 1. Choose ("选A" / "方案B") -> allowed ONLY for kind === "decision", NEVER bypasses approval/permission
    if (parsed.action === "choose") {
      const cb = this.bridge.findDecisionCallback({
        code: parsed.code,
        replyToExternalId: ctx.replyToExternalId,
        allowLatestDecisionOnly: true,
      });
      if (!cb || cb.kind !== "decision" || !cb.agentId) return null;
      return this.forwardDecisionToDownstream(cb.id, cb.agentId, cb.taskTitle, cleanText, ctx);
    }

    // 2. Approve ("确认 <4位>") or Reject ("取消" / "拒绝 <4位>")
    const cb = this.bridge.findDecisionCallback({
      code: parsed.code,
      replyToExternalId: ctx.replyToExternalId,
    });

    // Fallback to legacy approvalCodes map if created directly without callback registration
    if (!cb) {
      const legacyApprovalId = this.bridge.resolveApprovalIdByShortCode(parsed.code);
      if (!legacyApprovalId) return null;
      const res = await this.resolveApproval({
        id: legacyApprovalId,
        decision: parsed.action === "approve" ? "approved" : "rejected",
        note: `Via ${ctx.originChannel}${ctx.senderName ? ` (${ctx.senderName})` : ""}`,
      });
      this.bridge.consumeApprovalShortCode(legacyApprovalId);
      const replyText =
        parsed.action === "approve"
          ? res.ok
            ? "已确认放行，正在继续执行。"
            : "该审批项已处理或不存在。"
          : res.ok
            ? "已按你的指令取消这项操作。"
            : "该审批项已处理或不存在。";
      return this.emitDecisionReplyAck(
        replyText,
        {
          ...ctx,
          approvalId: legacyApprovalId,
          workerNextStatus: parsed.action === "approve" ? "running" : "completed",
        },
        res.executionAgentId,
      );
    }

    // Safety redline: approval & permission ALWAYS require exact 4-digit code to approve
    if (parsed.action === "approve" && (cb.kind === "approval" || cb.kind === "permission") && !parsed.code) {
      return null;
    }

    if (cb.kind === "approval" && cb.approvalId) {
      const res = await this.resolveApproval({
        id: cb.approvalId,
        decision: parsed.action === "approve" ? "approved" : "rejected",
        note: `Via ${ctx.originChannel}${ctx.senderName ? ` (${ctx.senderName})` : ""}`,
      });
      this.bridge.consumeDecisionCallback(cb.id);
      if (cb.agentId && this.paseo && !res.executionAgentId) {
        const instruction =
          parsed.action === "approve"
            ? `[来自 ${ctx.originChannel} 的老板审批确认]\n老板已确认放行「${cb.taskTitle}」（短码 ${cb.code}），请继续执行。`
            : `[来自 ${ctx.originChannel} 的老板审批拒绝]\n老板已取消/拒绝「${cb.taskTitle}」，请停止该敏感操作。`;
        await this.paseo.agents.ref(cb.agentId).send(instruction).catch(() => undefined);
      }
      const replyText =
        parsed.action === "approve"
          ? res.ok
            ? `已确认放行「${cb.taskTitle}」，正在继续执行。`
            : "该审批项已处理或不存在。"
          : res.ok
            ? `已按你的指令取消「${cb.taskTitle}」。`
            : "该审批项已处理或不存在。";
      return this.emitDecisionReplyAck(
        replyText,
        {
          ...ctx,
          approvalId: cb.approvalId,
          workerNextStatus: parsed.action === "approve" ? "running" : "completed",
        },
        cb.agentId,
      );
    }

    if (cb.kind === "permission" && cb.agentId) {
      this.bridge.consumeDecisionCallback(cb.id);
      await this.approvalLinks
        .markResolvedByItemId(
          cb.id,
          parsed.action === "approve" ? "approved" : "rejected",
          parsed.action === "approve" ? "已放行" : "已拒绝",
        )
        .catch(() => undefined);
      const instruction =
        parsed.action === "approve"
          ? `[来自 ${ctx.originChannel} 的老板授权]\n老板已确认放行「${cb.taskTitle}」（短码 ${cb.code}），请继续推进。`
          : `[来自 ${ctx.originChannel} 的老板指示]\n老板已取消「${cb.taskTitle}」的该项权限请求，请停止该操作。`;
      if (this.paseo) {
        await this.paseo.agents.ref(cb.agentId).send(instruction).catch(() => undefined);
      }
      const replyText =
        parsed.action === "approve"
          ? `已确认放行「${cb.taskTitle}」，下游正在继续执行。`
          : `已通知「${cb.taskTitle}」取消该操作。`;
      return this.emitDecisionReplyAck(
        replyText,
        {
          ...ctx,
          workerNextStatus: parsed.action === "approve" ? "running" : "completed",
        },
        cb.agentId,
      );
    }

    if (cb.kind === "decision" && cb.agentId) {
      const directive =
        parsed.action === "approve"
          ? `确认继续执行（短码 ${cb.code}）`
          : `取消/中止当前方案`;
      return this.forwardDecisionToDownstream(cb.id, cb.agentId, cb.taskTitle, directive, ctx);
    }

    return null;
  }

  private async forwardDecisionToDownstream(
    callbackId: string,
    targetAgentId: string,
    taskTitle: string,
    directiveText: string,
    ctx: {
      originChannel: string;
      externalMessageId?: string;
      butlerName: string;
      emitOutbound: boolean;
      persistToStream?: boolean;
    },
  ): Promise<{ replyMessageId: string; replyText: string; targetAgentId?: string }> {
    const isReject = /取消|拒绝|中止/u.test(directiveText);
    this.bridge.consumeDecisionCallback(callbackId);
    await this.approvalLinks
      .markResolvedByItemId(
        callbackId,
        isReject ? "rejected" : "decided",
        directiveText,
      )
      .catch(() => undefined);
    if (this.paseo) {
      await this.paseo.agents
        .ref(targetAgentId)
        .send(`[来自 ${ctx.originChannel} 的老板批示]\n${directiveText}\n\n请按上述批示继续执行。`)
        .catch(() => undefined);
    }
    const replyText = `已把你的决定「${directiveText}」转达给「${taskTitle}」继续执行。`;
    return this.emitDecisionReplyAck(
      replyText,
      {
        ...ctx,
        workerNextStatus: isReject ? "completed" : "running",
      },
      targetAgentId,
    );
  }

  private async emitDecisionReplyAck(
    replyText: string,
    ctx: {
      originChannel: string;
      externalMessageId?: string;
      butlerName: string;
      emitOutbound: boolean;
      persistToStream?: boolean;
      clearUnread?: boolean;
      approvalId?: string;
      workerNextStatus?: "running" | "completed";
    },
    targetAgentId?: string,
  ): Promise<{ replyMessageId: string; replyText: string; targetAgentId?: string }> {
    const replyMessageId = createShortId("msg");
    const shouldClearUnread = ctx.clearUnread !== false;
    const shouldPersist = ctx.persistToStream !== false;
    if (shouldClearUnread || shouldPersist) {
      const nowIso = new Date().toISOString();
      await this.store.mutate((draft) => {
        if (shouldClearUnread) {
          for (const m of draft.messages) {
            if (
              (ctx.approvalId && m.approvalId === ctx.approvalId) ||
              (targetAgentId && m.agentId === targetAgentId && m.unread)
            ) {
              m.unread = false;
              if (m.kind === "approval") m.status = "done";
            }
          }
          for (const f of draft.feed) {
            if (
              (ctx.approvalId && f.approvalId === ctx.approvalId) ||
              (targetAgentId && f.agentId === targetAgentId && f.unread)
            ) {
              f.unread = false;
            }
          }
          if (targetAgentId && ctx.workerNextStatus) {
            for (const w of draft.workers) {
              if (
                w.agentId === targetAgentId &&
                (w.status === "permission" || ctx.workerNextStatus === "running")
              ) {
                w.status = ctx.workerNextStatus;
                w.updatedAt = nowIso;
              }
            }
          }
        }
        if (shouldPersist) {
          draft.messages.push({
            id: replyMessageId,
            createdAt: nowIso,
            role: "assistant",
            kind: "chat",
            text: replyText,
            images: [],
            links: targetAgentId ? ensureAgentJumpLink([], targetAgentId) : [],
            quickActions: [],
            tier: "L0",
            status: "done",
            agentId: targetAgentId,
            approvalId: ctx.approvalId,
            originChannel: ctx.originChannel,
            unread: false,
          });
        }
      });
      await this.broadcastSnapshot();
    }
    if (ctx.emitOutbound) {
      void this.bridge
        .enqueueOutbound({
          event: "assistant_reply",
          messageId: replyMessageId,
          butlerName: ctx.butlerName,
          text: replyText,
          status: "done",
          sourceKind: "decision_callback_ack",
          originChannel: ctx.originChannel,
          replyToExternalId: ctx.externalMessageId ?? null,
        })
        .catch((err) => {
          console.error(
            `[paseo-bot] decision ack outbound failed (msg=${replyMessageId}):`,
            err instanceof Error ? err.message : String(err),
          );
        });
    }
    return { replyMessageId, replyText, targetAgentId };
  }
}
