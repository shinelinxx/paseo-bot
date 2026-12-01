import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import type {
  ApprovalItem,
  ChatMessage,
  ChatMessageImage,
  DelegatedWorker,
  EventSensorState,
  FeedItem,
  RoutingTelemetry,
  TriggerSpec,
} from "../shared/contracts";
import {
  buildConclusionSummary,
  ensureAgentJumpLink,
  isPlaceholderWorkerReply,
  projectLegacyFeedToMessages,
} from "./router.ts";
import {
  createDefaultEventSensors,
  normalizeEventSensorState,
  reconcileEventSensorsWithDefaults,
} from "./sensors.ts";

export interface PersistedBotState {
  chiefAgentId: string | null;
  chiefWorkspaceId: string | null;
  l1AgentId: string | null;
  generalAgentId: string | null;
  butlerNameOverride: string | null;
  userNameOverride: string | null;
  runtimePaused: boolean | null;
  wakeTimestamps: number[];
  dismissedSuggestionIds: string[];
  triggers: TriggerSpec[];
  sensors: EventSensorState[];
  feed: FeedItem[];
  messages: ChatMessage[];
  routingTelemetry: RoutingTelemetry;
  approvals: ApprovalItem[];
  workers: DelegatedWorker[];
}

export const DEFAULT_ROUTING_TELEMETRY: RoutingTelemetry = {
  l0Hits: 0,
  l1Hits: 0,
  l2Hits: 0,
  l3Hits: 0,
  fallbackCount: 0,
};

const DEFAULT_PERSISTED_STATE: PersistedBotState = {
  chiefAgentId: null,
  chiefWorkspaceId: null,
  l1AgentId: null,
  generalAgentId: null,
  butlerNameOverride: null,
  userNameOverride: null,
  runtimePaused: null,
  wakeTimestamps: [],
  dismissedSuggestionIds: [],
  triggers: [],
  sensors: createDefaultEventSensors(),
  feed: [],
  messages: [],
  routingTelemetry: { ...DEFAULT_ROUTING_TELEMETRY },
  approvals: [],
  workers: [],
};

const BUILTIN_IGNORE_SEGMENTS = new Set([
  ".git",
  "node_modules",
  ".obsidian",
  ".DS_Store",
  ".Trash",
  "dist",
  "build",
  ".next",
  "__pycache__",
]);

export function getPluginDataDir(): string {
  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  return path.join(paseoHome, "plugin-data", "paseo-bot");
}

export function expandHomePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function computeNormalizedHash(raw: string): string {
  const normalized = raw
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();
  return crypto.createHash("sha256").update(normalized, "utf8").digest("hex");
}

export function shouldIgnoreWatchPath(
  relativeOrFullPath: string,
  extraPatterns: readonly string[] = [],
): boolean {
  const normalized = relativeOrFullPath.replace(/\\/g, "/");
  const base = path.posix.basename(normalized);
  if (!base) return true;
  if (
    base.startsWith(".#") ||
    base.endsWith(".tmp") ||
    base.endsWith(".swp") ||
    base.endsWith(".swo") ||
    base.endsWith("~")
  ) {
    return true;
  }
  const parts = normalized.split("/").filter(Boolean);
  for (const part of parts) {
    if (BUILTIN_IGNORE_SEGMENTS.has(part)) return true;
  }
  for (const pattern of extraPatterns) {
    const clean = pattern.trim();
    if (!clean) continue;
    if (normalized.includes(clean)) return true;
  }
  return false;
}

export function createShortId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
}

function normalizeTrigger(raw: TriggerSpec): TriggerSpec {
  return {
    ...raw,
    ignorePatterns: Array.isArray(raw.ignorePatterns) ? raw.ignorePatterns : [],
    approvedCount: typeof raw.approvedCount === "number" ? raw.approvedCount : 0,
    noiseRules: Array.isArray(raw.noiseRules) ? raw.noiseRules : [],
    runCount: typeof raw.runCount === "number" ? raw.runCount : 0,
    silentCount: typeof raw.silentCount === "number" ? raw.silentCount : 0,
    notifyCount: typeof raw.notifyCount === "number" ? raw.notifyCount : 0,
  };
}

function normalizeFeedItem(raw: FeedItem): FeedItem {
  return {
    ...raw,
    actions: Array.isArray(raw.actions) ? raw.actions : [],
    inProgress: typeof raw.inProgress === "boolean" ? raw.inProgress : false,
  };
}

const MAX_SAFE_PREVIEW_URI_CHARS = 512;
export const MAX_CONTROLLED_THUMBNAIL_DATA_URI_CHARS = 24_576;

const CONTROLLED_DATA_IMAGE_URI_RE = /^data:image\/(?:jpeg|jpg|png|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;

const SYNTHETIC_DIRTY_AGENT_ID_RE =
  /^(?:lead-\d+|sub-lead(?:-\d+)?|hub-lead(?:-\d+)?|mock[-_][a-z0-9_-]+|fake[-_][a-z0-9_-]+|test[-_]agent(?:[-_][a-z0-9_-]+)?|dummy[-_][a-z0-9_-]+)$/i;

const ORPHAN_DONE_ACK_PRUNE_AGE_MS = 5 * 60_000;

/**
 * Create a bounded JPEG thumbnail data URI (<= 24 KiB) for persisted chat history previews
 * without bloating state.json. Uses macOS `/usr/bin/sips` when available; falls back safely
 * to keeping already-small images (<= 16 KiB) or omitting oversized raw payloads.
 */
export async function createControlledImageThumbnail(
  rawBase64: string,
  mimeType: string,
): Promise<string | undefined> {
  const cleanB64 = (rawBase64 ?? "")
    .replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/i, "")
    .replace(/\s+/g, "")
    .trim();
  if (!cleanB64) return undefined;

  const normalizedMime = (mimeType || "image/jpeg").trim().toLowerCase();
  const directUri = `data:${normalizedMime};base64,${cleanB64}`;
  if (directUri.length <= 16_384 && CONTROLLED_DATA_IMAGE_URI_RE.test(directUri)) {
    return directUri;
  }

  // Attempt native macOS sips downscale to 240px JPEG q=55 in a temp file
  let tmpDir: string | null = null;
  try {
    const buf = Buffer.from(cleanB64, "base64");
    if (buf.length === 0) return undefined;
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-bot-thumb-"));
    const ext = normalizedMime.split("/")[1]?.replace(/[^a-z0-9]/g, "") || "img";
    const srcPath = path.join(tmpDir, `src.${ext}`);
    const outPath = path.join(tmpDir, "thumb.jpg");
    await fs.writeFile(srcPath, buf);
    await execFileAsync(
      "/usr/bin/sips",
      ["-Z", "240", "-s", "format", "jpeg", "-s", "formatOptions", "55", srcPath, "--out", outPath],
      { timeout: 4_000 },
    );
    const thumbBuf = await fs.readFile(outPath);
    if (thumbBuf.length > 0) {
      const thumbUri = `data:image/jpeg;base64,${thumbBuf.toString("base64")}`;
      if (thumbUri.length <= MAX_CONTROLLED_THUMBNAIL_DATA_URI_CHARS) {
        return thumbUri;
      }
    }
  } catch {
    // sips unavailable or non-image test bytes — fail safely without persisting bloated base64
  } finally {
    if (tmpDir) {
      void fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  return undefined;
}

export function sanitizeChatMessageForStorage(raw: ChatMessage): ChatMessage {
  const rawImages = Array.isArray(raw.images) ? raw.images : [];
  const safeImages: ChatMessageImage[] = rawImages
    .filter((img) => img && typeof img.mimeType === "string" && img.mimeType.length > 0)
    .map((img) => {
      const uri = typeof img.previewUri === "string" ? img.previewUri.trim() : "";
      let cleanPreview: string | undefined;
      if (uri) {
        if (uri.startsWith("data:")) {
          if (
            uri.length <= MAX_CONTROLLED_THUMBNAIL_DATA_URI_CHARS &&
            CONTROLLED_DATA_IMAGE_URI_RE.test(uri)
          ) {
            cleanPreview = uri;
          }
        } else if (uri.length <= MAX_SAFE_PREVIEW_URI_CHARS) {
          cleanPreview = uri;
        }
      }
      return {
        mimeType: img.mimeType,
        ...(typeof img.name === "string" && img.name.trim() ? { name: img.name.trim() } : {}),
        ...(cleanPreview ? { previewUri: cleanPreview } : {}),
      };
    });

  return {
    ...raw,
    kind: raw.kind ?? "chat",
    status: raw.status ?? "done",
    images: safeImages,
    links: Array.isArray(raw.links) ? raw.links : [],
    quickActions: Array.isArray(raw.quickActions) ? raw.quickActions : [],
    unread: typeof raw.unread === "boolean" ? raw.unread : false,
  };
}

function normalizeRoutingTelemetry(raw: unknown): RoutingTelemetry {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_ROUTING_TELEMETRY };
  }
  const rec = raw as Partial<RoutingTelemetry>;
  return {
    l0Hits: typeof rec.l0Hits === "number" && rec.l0Hits >= 0 ? rec.l0Hits : 0,
    l1Hits: typeof rec.l1Hits === "number" && rec.l1Hits >= 0 ? rec.l1Hits : 0,
    l2Hits: typeof rec.l2Hits === "number" && rec.l2Hits >= 0 ? rec.l2Hits : 0,
    l3Hits: typeof rec.l3Hits === "number" && rec.l3Hits >= 0 ? rec.l3Hits : 0,
    fallbackCount:
      typeof rec.fallbackCount === "number" && rec.fallbackCount >= 0 ? rec.fallbackCount : 0,
    ...(rec.lastTier ? { lastTier: rec.lastTier } : {}),
    ...(typeof rec.lastModelUsed === "string" && rec.lastModelUsed
      ? { lastModelUsed: rec.lastModelUsed }
      : {}),
    ...(typeof rec.lastLatencyMs === "number" && rec.lastLatencyMs >= 0
      ? { lastLatencyMs: rec.lastLatencyMs }
      : {}),
  };
}

export class BotStateStore {
  private state: PersistedBotState = structuredClone(DEFAULT_PERSISTED_STATE);
  private loaded = false;
  private dirEnsured = false;
  private writing = false;
  private writePending = false;
  private deferredDirty = false;
  private deferredTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingWaiters: Array<{ resolve: () => void; reject: (err: unknown) => void }> = [];
  private readonly selfWriteGuard = new Map<string, number>();
  private memoryCache: {
    resolved: string;
    mtimeMs: number;
    size: number;
    checkedAtMs: number;
    content: string;
  } | null = null;

  readonly stateFilePath: string;

  constructor(dataDir = getPluginDataDir()) {
    this.stateFilePath = path.join(dataDir, "state.json");
  }

  async load(): Promise<PersistedBotState> {
    if (this.loaded) return this.state;
    try {
      const raw = await fs.readFile(this.stateFilePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedBotState>;
      const loadedFeed = Array.isArray(parsed.feed)
        ? parsed.feed.slice(0, 200).map(normalizeFeedItem)
        : [];
      const rawMessages = Array.isArray(parsed.messages)
        ? parsed.messages
            .slice(-200)
            .map(sanitizeChatMessageForStorage)
            .filter((m) => {
              // Purge historical empty placeholder proactive/assistant noise ("处理完成。") while preserving user, approval, ack, and error messages
              if (
                m.role === "assistant" &&
                (m.kind === "proactive" || m.kind === "chat") &&
                m.status !== "error" &&
                m.status !== "thinking" &&
                !m.approvalId &&
                !m.details &&
                isPlaceholderWorkerReply(m.text)
              ) {
                return false;
              }
              return true;
            })
            .map((m) => {
              if (m.kind !== "proactive") return m;
              const nextLinks = m.agentId
                ? ensureAgentJumpLink(m.links, m.agentId)
                : m.links;
              if (m.text.length > 240 && !m.details) {
                const condensed = buildConclusionSummary(m.text, undefined, 220);
                return {
                  ...m,
                  text: condensed.text,
                  details: condensed.details,
                  links: nextLinks,
                };
              }
              return nextLinks === m.links ? m : { ...m, links: nextLinks };
            })
        : [];
      const migratedMessages =
        rawMessages.length > 0
          ? rawMessages
          : loadedFeed.some((f) => f.level !== "silent")
            ? projectLegacyFeedToMessages(loadedFeed, 20)
            : [];

      const rawApprovals = Array.isArray(parsed.approvals) ? parsed.approvals.slice(0, 100) : [];
      const removedSyntheticApprovalIds = new Set<string>();
      const cleanedApprovals = rawApprovals.filter((a) => {
        const src = typeof a?.sourceAgentId === "string" ? a.sourceAgentId.trim() : "";
        if (src && SYNTHETIC_DIRTY_AGENT_ID_RE.test(src)) {
          if (typeof a?.id === "string" && a.id) removedSyntheticApprovalIds.add(a.id);
          return false;
        }
        return true;
      });

      const nowMs = Date.now();
      const cleanedMessages = migratedMessages.filter((m) => {
        const aid = typeof m.agentId === "string" ? m.agentId.trim() : "";
        if (
          m.kind === "approval" &&
          ((aid && SYNTHETIC_DIRTY_AGENT_ID_RE.test(aid)) ||
            (m.approvalId && removedSyntheticApprovalIds.has(m.approvalId)))
        ) {
          return false;
        }
        if (m.kind === "ack" && m.status === "done") {
          const ts = Date.parse(m.createdAt);
          if (!Number.isFinite(ts) || nowMs - ts > ORPHAN_DONE_ACK_PRUNE_AGE_MS) {
            return false;
          }
        }
        return true;
      });

      const cleanedFeed = loadedFeed.filter((f) => {
        const aid = typeof f.agentId === "string" ? f.agentId.trim() : "";
        if (
          (aid && SYNTHETIC_DIRTY_AGENT_ID_RE.test(aid)) ||
          (f.approvalId && removedSyntheticApprovalIds.has(f.approvalId))
        ) {
          return false;
        }
        return true;
      });

      const prunedDirtyState =
        cleanedApprovals.length !== rawApprovals.length ||
        cleanedMessages.length !== migratedMessages.length ||
        cleanedFeed.length !== loadedFeed.length;

      this.state = {
        chiefAgentId: typeof parsed.chiefAgentId === "string" ? parsed.chiefAgentId : null,
        chiefWorkspaceId:
          typeof parsed.chiefWorkspaceId === "string" ? parsed.chiefWorkspaceId : null,
        l1AgentId: typeof parsed.l1AgentId === "string" ? parsed.l1AgentId : null,
        generalAgentId:
          typeof parsed.generalAgentId === "string" ? parsed.generalAgentId : null,
        butlerNameOverride:
          typeof parsed.butlerNameOverride === "string" && parsed.butlerNameOverride.trim()
            ? parsed.butlerNameOverride.trim()
            : null,
        userNameOverride:
          typeof parsed.userNameOverride === "string" && parsed.userNameOverride.trim()
            ? parsed.userNameOverride.trim()
            : null,
        runtimePaused:
          typeof parsed.runtimePaused === "boolean" ? parsed.runtimePaused : null,
        wakeTimestamps: Array.isArray(parsed.wakeTimestamps)
          ? parsed.wakeTimestamps.filter((n): n is number => typeof n === "number")
          : [],
        dismissedSuggestionIds: Array.isArray(parsed.dismissedSuggestionIds)
          ? parsed.dismissedSuggestionIds.filter((s): s is string => typeof s === "string")
          : [],
        triggers: Array.isArray(parsed.triggers) ? parsed.triggers.map(normalizeTrigger) : [],
        sensors: reconcileEventSensorsWithDefaults(parsed.sensors),
        feed: cleanedFeed,
        messages: cleanedMessages,
        routingTelemetry: normalizeRoutingTelemetry(parsed.routingTelemetry),
        approvals: cleanedApprovals,
        workers: Array.isArray(parsed.workers) ? parsed.workers.slice(0, 100) : [],
      };
      this.loaded = true;
      if (prunedDirtyState) {
        await this.persist().catch(() => undefined);
      }
      return this.state;
    } catch {
      this.state = structuredClone(DEFAULT_PERSISTED_STATE);
    }
    this.loaded = true;
    return this.state;
  }

  get(): PersistedBotState {
    return this.state;
  }

  private applyMutation(mutator: (draft: PersistedBotState) => void): void {
    mutator(this.state);
    if (this.state.feed.length > 200) {
      this.state.feed.length = 200;
    }
    if (this.state.messages.length > 200) {
      this.state.messages = this.state.messages.slice(-200);
    }
    for (let i = 0; i < this.state.messages.length; i += 1) {
      this.state.messages[i] = sanitizeChatMessageForStorage(this.state.messages[i]);
    }
    if (this.state.approvals.length > 100) {
      this.state.approvals.length = 100;
    }
    if (this.state.workers.length > 100) {
      this.state.workers.length = 100;
    }
    if (this.state.dismissedSuggestionIds.length > 100) {
      this.state.dismissedSuggestionIds = this.state.dismissedSuggestionIds.slice(-100);
    }
    this.state.sensors = reconcileEventSensorsWithDefaults(
      this.state.sensors.map((s) => normalizeEventSensorState(s)),
    );
    const now = Date.now();
    const cutoff = now - 3600_000;
    if (this.state.wakeTimestamps.length > 0 && this.state.wakeTimestamps[0] <= cutoff) {
      this.state.wakeTimestamps = this.state.wakeTimestamps.filter((ts) => ts > cutoff);
    }
    // Auto-prune completed one-shot self_wake triggers older than 24h (keep up to 10 recent)
    if (this.state.triggers.length > 12) {
      const reminderCutoff = now - 24 * 3600_000;
      let finishedSelfWakeKept = 0;
      this.state.triggers = this.state.triggers.filter((t) => {
        if (t.kind !== "self_wake" || t.enabled || t.runCount < 1) return true;
        const ts = Date.parse(t.lastTriggeredAt || t.updatedAt);
        if (Number.isFinite(ts) && ts < reminderCutoff) return false;
        finishedSelfWakeKept += 1;
        return finishedSelfWakeKept <= 10;
      });
    }
  }

  async mutate(mutator: (draft: PersistedBotState) => void): Promise<PersistedBotState> {
    await this.load();
    this.applyMutation(mutator);
    if (this.deferredTimer) {
      clearTimeout(this.deferredTimer);
      this.deferredTimer = null;
    }
    this.deferredDirty = false;
    await this.persist();
    return this.state;
  }

  async mutateDeferred(
    mutator: (draft: PersistedBotState) => void,
    delayMs = 5_000,
  ): Promise<PersistedBotState> {
    await this.load();
    this.applyMutation(mutator);
    this.deferredDirty = true;
    if (!this.deferredTimer) {
      this.deferredTimer = setTimeout(() => {
        this.deferredTimer = null;
        if (this.deferredDirty) {
          this.deferredDirty = false;
          void this.persist().catch((err) => {
            console.error("[paseo-bot] deferred state persist failed:", err);
          });
        }
      }, delayMs);
      this.deferredTimer.unref?.();
    }
    return this.state;
  }

  async flush(): Promise<void> {
    if (this.deferredTimer) {
      clearTimeout(this.deferredTimer);
      this.deferredTimer = null;
    }
    if (this.deferredDirty || this.writing || this.writePending) {
      this.deferredDirty = false;
      await this.persist();
    }
  }

  countRecentWakes(now = Date.now()): number {
    const cutoff = now - 3600_000;
    let count = 0;
    for (const ts of this.state.wakeTimestamps) {
      if (ts > cutoff) count += 1;
    }
    return count;
  }

  private persist(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.pendingWaiters.push({ resolve, reject });
      if (this.writing) {
        this.writePending = true;
        return;
      }
      this.writing = true;
      void this.drainWrites();
    });
  }

  private async drainWrites(): Promise<void> {
    const dir = path.dirname(this.stateFilePath);
    const tmp = `${this.stateFilePath}.${process.pid}.tmp`;
    while (true) {
      this.writePending = false;
      const batchWaiters = this.pendingWaiters;
      this.pendingWaiters = [];
      const snapshot = JSON.stringify(this.state);
      try {
        if (!this.dirEnsured) {
          await fs.mkdir(dir, { recursive: true });
          this.dirEnsured = true;
        }
        this.markSelfWrite(this.stateFilePath);
        await fs.writeFile(tmp, snapshot, "utf8");
        await fs.rename(tmp, this.stateFilePath);
        for (const w of batchWaiters) w.resolve();
      } catch (err) {
        this.dirEnsured = false;
        for (const w of batchWaiters) w.reject(err);
      }
      if (!this.writePending && this.pendingWaiters.length === 0) {
        this.writing = false;
        return;
      }
    }
  }

  markSelfWrite(targetPath: string, ttlMs = 12_000): void {
    const now = Date.now();
    if (this.selfWriteGuard.size > 16) {
      for (const [k, exp] of this.selfWriteGuard.entries()) {
        if (now > exp) this.selfWriteGuard.delete(k);
      }
    }
    const resolved = path.resolve(targetPath);
    this.selfWriteGuard.set(resolved, now + ttlMs);
  }

  isSelfWritten(targetPath: string): boolean {
    const resolved = path.resolve(targetPath);
    const expiresAt = this.selfWriteGuard.get(resolved);
    if (!expiresAt) return false;
    if (Date.now() > expiresAt) {
      this.selfWriteGuard.delete(resolved);
      return false;
    }
    return true;
  }

  async readMemory(memoryFilePath: string): Promise<string> {
    const resolved = path.resolve(expandHomePath(memoryFilePath));
    const now = Date.now();
    try {
      const st = await fs.stat(resolved);
      if (
        this.memoryCache &&
        this.memoryCache.resolved === resolved &&
        this.memoryCache.mtimeMs === st.mtimeMs &&
        this.memoryCache.size === st.size
      ) {
        this.memoryCache.checkedAtMs = now;
        return this.memoryCache.content;
      }
      const content = await fs.readFile(resolved, "utf8");
      this.memoryCache = {
        resolved,
        mtimeMs: st.mtimeMs,
        size: st.size,
        checkedAtMs: now,
        content,
      };
      return content;
    } catch {
      if (this.memoryCache?.resolved === resolved) {
        this.memoryCache = null;
      }
      return "";
    }
  }

  async writeMemory(memoryFilePath: string, content: string): Promise<void> {
    const resolved = path.resolve(expandHomePath(memoryFilePath));
    this.markSelfWrite(resolved);
    await fs.mkdir(path.dirname(resolved), { recursive: true });
    await fs.writeFile(resolved, content, "utf8");
    try {
      const st = await fs.stat(resolved);
      this.memoryCache = {
        resolved,
        mtimeMs: st.mtimeMs,
        size: st.size,
        checkedAtMs: Date.now(),
        content,
      };
    } catch {
      this.memoryCache = null;
    }
  }

  async appendMemoryNote(memoryFilePath: string, note: string): Promise<void> {
    const existing = await this.readMemory(memoryFilePath);
    const today = new Date().toISOString().slice(0, 10);
    const cleanNote = note.trim();
    if (!cleanNote) return;

    let nextContent: string;
    if (!existing.trim()) {
      nextContent = `# Paseo Bot 长期记忆（MEMORY.md）\n\n- [${today}] ${cleanNote}\n`;
    } else {
      const updatedHeader = existing.replace(/^updated:\s*.*$/m, `updated: ${today}`);
      nextContent = `${updatedHeader.trimEnd()}\n- [${today}] ${cleanNote}\n`;
    }
    await this.writeMemory(memoryFilePath, nextContent);
  }
}
