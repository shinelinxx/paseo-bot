import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import type {
  BeaconState,
  BotSnapshot,
  BotSummary,
  ChatMessage,
  ChatMessageImage,
  EventSensorState,
  KnownWorkspace,
  ListChatMessagesOutput,
  MemoryEdge,
  MemoryFact,
  RoutingTelemetry,
  TierModels,
} from "../shared/contracts";

export const MAX_DRAFT_IMAGES = 6;

export interface DraftImageAttachment {
  id: string;
  data: string;
  mimeType: string;
  previewUri: string;
  name?: string;
  sizeBytes?: number;
}

export const PINNED_PROJECT_IDLE_TTL_MS = 15 * 60 * 1000;

export interface PinnedProject {
  cwd: string;
  label: string;
  pinnedAtMs: number;
}

export type ManagementDrawerSection = "rules" | "memory";

const DEFAULT_ROUTING_TELEMETRY: RoutingTelemetry = {
  l0Hits: 0,
  l1Hits: 0,
  l2Hits: 0,
  l3Hits: 0,
  fallbackCount: 0,
};

const EMPTY_SNAPSHOT: BotSnapshot = {
  chiefAgentId: null,
  chiefWorkspaceId: null,
  webhookBaseUrl: null,
  hourlyWakesUsed: 0,
  hourlyWakeLimit: 24,
  globalPaused: false,
  unreadCount: 0,
  pendingApprovalCount: 0,
  runningWorkerCount: 0,
  totalSilentChecks: 0,
  triggers: [],
  sensors: [],
  nativeSchedules: [],
  feed: [],
  approvals: [],
  workers: [],
  routineSuggestions: [],
  knownWorkspaces: [],
  memoryContent: "",
  memoryPath: "",
  butlerName: "Paseo Bot",
  userName: "",
  messages: [],
  routingTelemetry: DEFAULT_ROUTING_TELEMETRY,
};

let currentSnapshot: BotSnapshot = EMPTY_SNAPSHOT;
type SnapshotStatus = "loading" | "retrying" | "ready";
let snapshotStatus: SnapshotStatus = "loading";
let historyBeforeId: string | undefined;
let requestedDrawerSection: ManagementDrawerSection | null = null;
let selectedConsoleProvider: string | null = null;
let deepThinkEnabled = false;
let pendingChatSends = 0;
let wishDraftText = "";
let wishDraftImages: DraftImageAttachment[] = [];
let replyTarget: ChatMessage | null = null;
let pinnedProject: PinnedProject | null = null;
let pinnedProjectTimer: ReturnType<typeof setTimeout> | null = null;
let composerFocusSeq = 0;
let composerFocusPending = false;

interface PendingOptimisticChatMessage {
  item: ChatMessage;
  createdAtMs: number;
  confirmedMessageId?: string;
}

const OPTIMISTIC_CHAT_TTL_MS = 45_000;
const MAX_LOCAL_IMAGE_PREVIEW_CACHE = 32;

let optimisticChatSeq = 0;
const pendingOptimisticChatMessages = new Map<string, PendingOptimisticChatMessage>();
const localMessageImagePreviews = new Map<string, ChatMessageImage[]>();

function rememberLocalMessagePreviews(
  messageId: string,
  images: readonly ChatMessageImage[],
): void {
  if (!messageId || images.length === 0) return;
  if (!images.some((img) => Boolean(img.previewUri))) return;
  localMessageImagePreviews.delete(messageId);
  localMessageImagePreviews.set(messageId, [...images]);
  while (localMessageImagePreviews.size > MAX_LOCAL_IMAGE_PREVIEW_CACHE) {
    const oldestKey = localMessageImagePreviews.keys().next().value;
    if (!oldestKey) break;
    localMessageImagePreviews.delete(oldestKey);
  }
}

function hydrateLocalMessageImages(messages: ChatMessage[]): ChatMessage[] {
  if (localMessageImagePreviews.size === 0 || messages.length === 0) return messages;
  let mutated = false;
  const next = messages.map((msg) => {
    const cached = localMessageImagePreviews.get(msg.id);
    if (!cached || cached.length === 0) return msg;
    let addedPreview = false;
    const images = msg.images.map((image, index) => {
      const local = cached[index];
      if (image.previewUri || !local?.previewUri ||
        image.mimeType !== local.mimeType || image.name !== local.name) return image;
      addedPreview = true;
      return { ...image, previewUri: local.previewUri };
    });
    if (!addedPreview) return msg;
    mutated = true;
    return { ...msg, images };
  });
  return mutated ? next : messages;
}

function mergePendingOptimisticChatMessages(serverMessages: ChatMessage[]): ChatMessage[] {
  const hydrated = hydrateLocalMessageImages(serverMessages);
  if (pendingOptimisticChatMessages.size === 0) return hydrated;
  const now = Date.now();
  const stillPending: ChatMessage[] = [];
  const matchedIds = new Set<string>();

  for (const [optId, entry] of pendingOptimisticChatMessages) {
    const matchedServerMsg = hydrated.find((m) => {
      if (entry.confirmedMessageId && m.id === entry.confirmedMessageId) {
        return true;
      }
      if (!entry.confirmedMessageId && !matchedIds.has(m.id) &&
        !m.originChannel && m.role === "user" && m.text === entry.item.text &&
        m.replyToMessageId === entry.item.replyToMessageId &&
        m.images.length === entry.item.images.length &&
        m.images.every((image, index) => image.mimeType === entry.item.images[index].mimeType &&
          image.name === entry.item.images[index].name)) {
        const ts = Date.parse(m.createdAt);
        return Number.isFinite(ts) && ts >= entry.createdAtMs - 10_000;
      }
      return false;
    });

    const expired = now - entry.createdAtMs > OPTIMISTIC_CHAT_TTL_MS;
    if (matchedServerMsg) {
      matchedIds.add(matchedServerMsg.id);
      if (entry.item.images.length > 0) {
        rememberLocalMessagePreviews(matchedServerMsg.id, entry.item.images);
      }
      pendingOptimisticChatMessages.delete(optId);
    } else if (expired) {
      pendingOptimisticChatMessages.delete(optId);
    } else {
      stillPending.push(entry.item);
    }
  }

  const rehydrated = hydrateLocalMessageImages(hydrated);
  if (stillPending.length === 0) return rehydrated;
  return [...rehydrated, ...stillPending];
}

const listeners = new Set<() => void>();
const providerListeners = new Set<() => void>();
const deepThinkListeners = new Set<() => void>();
const chatSendListeners = new Set<() => void>();
const wishDraftListeners = new Set<() => void>();
const wishDraftImagesListeners = new Set<() => void>();
const replyTargetListeners = new Set<() => void>();
const pinnedProjectListeners = new Set<() => void>();
const composerFocusListeners = new Set<() => void>();

const IDLE_BEACON: BeaconState = {
  status: "idle",
  summary: "",
  pendingApprovalCount: 0,
  errorCount: 0,
  unreadCount: 0,
  runningCount: 0,
};

function shallowEqualPlainObject(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.is(a[key], b[key])) return false;
  }
  return true;
}

function shallowEqualValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      const itemA = a[i];
      const itemB = b[i];
      if (Object.is(itemA, itemB)) continue;
      if (
        itemA &&
        itemB &&
        typeof itemA === "object" &&
        typeof itemB === "object" &&
        !Array.isArray(itemA) &&
        !Array.isArray(itemB)
      ) {
        if (
          !shallowEqualPlainObject(
            itemA as Record<string, unknown>,
            itemB as Record<string, unknown>,
          )
        ) {
          return false;
        }
        continue;
      }
      return false;
    }
    return true;
  }
  return false;
}

function shallowEqualRecord(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!shallowEqualValue(a[key], b[key])) return false;
  }
  return true;
}

function shallowEqualSelectorResult(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (
    a &&
    b &&
    typeof a === "object" &&
    typeof b === "object" &&
    !Array.isArray(a) &&
    !Array.isArray(b)
  ) {
    return shallowEqualPlainObject(
      a as Record<string, unknown>,
      b as Record<string, unknown>,
    );
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!Object.is(a[i], b[i])) return false;
    }
    return true;
  }
  return false;
}

function reconcileById<T extends { id: string }>(prev: T[], next: T[]): T[] {
  if (prev === next) return prev;
  if (prev.length === 0 && next.length === 0) return prev;
  const prevMap = new Map<string, T>();
  for (const item of prev) prevMap.set(item.id, item);

  let allSame = prev.length === next.length;
  const result: T[] = new Array(next.length);
  for (let i = 0; i < next.length; i += 1) {
    const nextItem = next[i];
    const prevItem = prevMap.get(nextItem.id);
    if (
      prevItem &&
      shallowEqualRecord(
        prevItem as unknown as Record<string, unknown>,
        nextItem as unknown as Record<string, unknown>,
      )
    ) {
      result[i] = prevItem;
      if (prev[i] !== prevItem) allSame = false;
    } else {
      result[i] = nextItem;
      allSame = false;
    }
  }
  return allSame ? prev : result;
}

function reconcileWorkspaces(prev: KnownWorkspace[], next: KnownWorkspace[]): KnownWorkspace[] {
  if (prev === next) return prev;
  if (prev.length === 0 && next.length === 0) return prev;
  if (prev.length === next.length) {
    let same = true;
    for (let i = 0; i < prev.length; i += 1) {
      if (
        prev[i].cwd !== next[i].cwd ||
        prev[i].label !== next[i].label ||
        prev[i].hasCoordinator !== next[i].hasCoordinator
      ) {
        same = false;
        break;
      }
    }
    if (same) return prev;
  }
  return next;
}

function reconcileOptionalRecord<T extends Record<string, unknown> | undefined>(
  prev: T,
  next: T,
): T {
  if (Object.is(prev, next)) return prev;
  if (!prev || !next) return next;
  return shallowEqualPlainObject(prev, next) ? prev : next;
}

function reconcileBeacon(
  previous: BeaconState | undefined,
  next: BeaconState | undefined,
): BeaconState | undefined {
  if (previous && next &&
    previous.status === next.status && previous.summary === next.summary &&
    previous.pendingApprovalCount === next.pendingApprovalCount &&
    previous.errorCount === next.errorCount &&
    previous.unreadCount === next.unreadCount && previous.runningCount === next.runningCount) {
    return previous;
  }
  return next;
}

function emitBotStore(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function setLiveBotSummary(summary: BotSummary): void {
  const prev = currentSnapshot;
  const beacon = reconcileBeacon(prev.beacon, summary.beacon);
  if (
    prev.globalPaused === summary.globalPaused &&
    prev.unreadCount === summary.unreadCount &&
    prev.pendingApprovalCount === summary.pendingApprovalCount &&
    prev.runningWorkerCount === summary.runningWorkerCount &&
    prev.beacon === beacon
  ) {
    return;
  }
  currentSnapshot = {
    ...prev,
    globalPaused: summary.globalPaused,
    unreadCount: summary.unreadCount,
    pendingApprovalCount: summary.pendingApprovalCount,
    runningWorkerCount: summary.runningWorkerCount,
    beacon,
  };
  emitBotStore();
}

let fullSyncActivator: (() => () => void) | null = null;
let fullSyncRefs = 0;
let fullSyncCleanup: (() => void) | null = null;

export function registerBotFullSync(activator: (() => () => void) | null): void {
  if (fullSyncCleanup) {
    fullSyncCleanup();
    fullSyncCleanup = null;
  }
  fullSyncActivator = activator;
  if (fullSyncRefs > 0 && fullSyncActivator) {
    fullSyncCleanup = fullSyncActivator();
  }
}

const SNAPSHOT_RETRY_DELAY_MS = 1200;
const SNAPSHOT_MAX_RETRY_DELAY_MS = 8000;

function getSnapshotStatus(): SnapshotStatus {
  return snapshotStatus;
}

export function useFullBotSync(loadSnapshot: () => Promise<BotSnapshot>): SnapshotStatus {
  useEffect(() => {
    fullSyncRefs += 1;
    if (fullSyncRefs === 1 && fullSyncActivator && !fullSyncCleanup) {
      fullSyncCleanup = fullSyncActivator();
    }
    return () => {
      fullSyncRefs = Math.max(0, fullSyncRefs - 1);
      if (fullSyncRefs === 0 && fullSyncCleanup) {
        const cleanup = fullSyncCleanup;
        fullSyncCleanup = null;
        cleanup();
      }
    };
  }, []);

  const status = useSyncExternalStore(subscribeBotStore, getSnapshotStatus, getSnapshotStatus);
  const ready = status === "ready";
  useEffect(() => {
    if (ready) return;
    let active = true;
    let delay = SNAPSHOT_RETRY_DELAY_MS;
    let timer: ReturnType<typeof setTimeout>;
    const trySnapshot = async () => {
      if (!active || snapshotStatus === "ready") return;
      try {
        const snapshot = await loadSnapshot();
        if (active && getSnapshotStatus() !== "ready") setLiveBotSnapshot(snapshot);
      } catch {
        if (!active || getSnapshotStatus() === "ready") return;
        if (snapshotStatus !== "retrying") {
          snapshotStatus = "retrying";
          emitBotStore();
        }
        // Restore live updates as well as recovering the initial snapshot.
        if (fullSyncActivator) registerBotFullSync(fullSyncActivator);
        delay = Math.min(delay * 2, SNAPSHOT_MAX_RETRY_DELAY_MS);
        timer = setTimeout(trySnapshot, delay);
      }
    };
    timer = setTimeout(trySnapshot, delay);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [loadSnapshot, ready]);
  return status;
}

function mergeSnapshotMessages(previous: ChatMessage[], next: BotSnapshot): ChatMessage[] {
  const recent = next.messages ?? [];
  const liveTail = mergePendingOptimisticChatMessages(recent);
  if (!next.hasMoreMessages || recent.length === 0) {
    historyBeforeId = undefined;
    return liveTail;
  }

  const recentIds = new Set(recent.map((message) => message.id));
  // A zero-count snapshot may contain synthetic onboarding messages.
  const previousServer = currentSnapshot.totalMessageCount === 0
    ? []
    : previous.filter((message) => !isOptimisticChatMessage(message));
  const overlap = previousServer.findIndex((message) => recentIds.has(message.id));
  const retained = overlap < 0 ? previousServer : previousServer.slice(0, overlap);
  const total = next.totalMessageCount;
  const keep = total === undefined ? retained.length : Math.max(0, total - recent.length);
  const history = retained.slice(Math.max(0, retained.length - keep));
  const hasGap = overlap < 0 && history.length > 0;

  // If the live window jumped past our newest cached message, page back from
  // the live window to fill the gap before continuing through older history.
  if (!currentSnapshot.hasMoreMessages || hasGap) {
    historyBeforeId = recent[0].id;
  }
  if (!hasGap && total !== undefined && history.length + recent.length >= total) {
    historyBeforeId = undefined;
  } else if (historyBeforeId && !recentIds.has(historyBeforeId) &&
    !history.some((message) => message.id === historyBeforeId)) {
    historyBeforeId = history[0]?.id ?? recent[0].id;
  }
  return [...history, ...liveTail];
}

export function prependChatHistoryPage(beforeId: string, page: ListChatMessagesOutput): void {
  if (historyBeforeId !== beforeId) return;
  const messages = currentSnapshot.messages ?? [];
  const boundary = messages.findIndex((message) => message.id === beforeId);
  if (boundary < 0) return;
  const tail = messages.slice(boundary);
  const existing = new Map(messages.map((message) => [message.id, message]));
  const used = new Set(tail.map((message) => message.id));
  const earlier: ChatMessage[] = [];
  for (const message of page.messages) {
    if (used.has(message.id)) continue;
    used.add(message.id);
    earlier.push(existing.get(message.id) ?? message);
  }
  const prefix = messages.slice(0, boundary).filter((message) => !used.has(message.id));
  historyBeforeId = page.hasMore && page.oldestId !== beforeId ? page.oldestId : undefined;
  currentSnapshot = {
    ...currentSnapshot,
    messages: reconcileById(messages, [...prefix, ...earlier, ...tail]),
  };
  emitBotStore();
}

function getHistoryBeforeId(): string | undefined {
  return historyBeforeId;
}

export function useChatHistoryBeforeId(): string | undefined {
  return useSyncExternalStore(subscribeBotStore, getHistoryBeforeId, getHistoryBeforeId);
}

export function setLiveBotSnapshot(next: BotSnapshot): void {
  const prev = currentSnapshot;
  const previousCursor = historyBeforeId;
  const firstSnapshot = snapshotStatus !== "ready";
  snapshotStatus = "ready";
  const triggers = reconcileById(prev.triggers, next.triggers);
  const sensors = reconcileById(prev.sensors ?? [], next.sensors ?? []);
  const nativeSchedules = reconcileById(
    prev.nativeSchedules ?? [],
    next.nativeSchedules ?? [],
  );
  const feed = reconcileById(prev.feed, next.feed);
  const approvals = reconcileById(prev.approvals, next.approvals);
  const workers = reconcileById(prev.workers, next.workers);
  const routineSuggestions = reconcileById(
    prev.routineSuggestions,
    next.routineSuggestions ?? [],
  );
  const knownWorkspaces = reconcileWorkspaces(
    prev.knownWorkspaces ?? [],
    next.knownWorkspaces ?? [],
  );
  const messages = reconcileById(
    prev.messages ?? [],
    mergeSnapshotMessages(prev.messages ?? [], next),
  );
  const nextButlerName = next.butlerName ?? prev.butlerName ?? "Paseo Bot";
  const nextUserName = next.userName ?? prev.userName ?? "";
  const routingTelemetry = reconcileOptionalRecord(
    (prev.routingTelemetry ?? DEFAULT_ROUTING_TELEMETRY) as unknown as Record<string, unknown>,
    (next.routingTelemetry ??
      prev.routingTelemetry ??
      DEFAULT_ROUTING_TELEMETRY) as unknown as Record<string, unknown>,
  ) as unknown as RoutingTelemetry;
  const tierModels = reconcileOptionalRecord(
    prev.tierModels as unknown as Record<string, unknown> | undefined,
    next.tierModels as unknown as Record<string, unknown> | undefined,
  ) as unknown as TierModels | undefined;

  const beacon = reconcileBeacon(prev.beacon, next.beacon);

  const unchanged =
    prev.chiefAgentId === next.chiefAgentId &&
    prev.chiefWorkspaceId === next.chiefWorkspaceId &&
    prev.webhookBaseUrl === next.webhookBaseUrl &&
    prev.hourlyWakesUsed === next.hourlyWakesUsed &&
    prev.hourlyWakeLimit === next.hourlyWakeLimit &&
    prev.globalPaused === next.globalPaused &&
    prev.unreadCount === next.unreadCount &&
    prev.pendingApprovalCount === next.pendingApprovalCount &&
    prev.runningWorkerCount === next.runningWorkerCount &&
    prev.totalSilentChecks === next.totalSilentChecks &&
    prev.memoryContent === next.memoryContent &&
    prev.memoryPath === next.memoryPath &&
    prev.butlerName === nextButlerName &&
    prev.userName === nextUserName &&
    triggers === prev.triggers &&
    sensors === prev.sensors &&
    nativeSchedules === prev.nativeSchedules &&
    feed === prev.feed &&
    approvals === prev.approvals &&
    workers === prev.workers &&
    routineSuggestions === prev.routineSuggestions &&
    knownWorkspaces === prev.knownWorkspaces &&
    messages === (prev.messages ?? []) &&
    routingTelemetry === prev.routingTelemetry &&
    tierModels === prev.tierModels &&
    beacon === prev.beacon &&
    prev.hasMoreMessages === next.hasMoreMessages &&
    prev.totalMessageCount === next.totalMessageCount &&
    previousCursor === historyBeforeId &&
    !firstSnapshot;

  if (unchanged) return;

  currentSnapshot = {
    ...next,
    butlerName: nextButlerName,
    userName: nextUserName,
    triggers,
    sensors,
    nativeSchedules,
    feed,
    approvals,
    workers,
    routineSuggestions,
    knownWorkspaces,
    messages,
    routingTelemetry,
    tierModels,
    beacon,
  };
  emitBotStore();
}

function recomputeDerivedSnapshot(next: BotSnapshot): BotSnapshot {
  const msgs = next.messages ?? [];
  let unreadCount = 0;
  if (msgs.length > 0) {
    for (const m of msgs) {
      if (m.unread && m.role !== "user") unreadCount += 1;
    }
  } else {
    for (const f of next.feed) {
      if (f.unread && f.level !== "silent") unreadCount += 1;
    }
  }
  let pendingApprovalCount = 0;
  for (const a of next.approvals) {
    if (a.status === "pending") pendingApprovalCount += 1;
  }
  let runningWorkerCount = 0;
  for (const w of next.workers) {
    if (w.status === "running" || w.status === "permission") runningWorkerCount += 1;
  }
  return {
    ...next,
    unreadCount,
    pendingApprovalCount,
    runningWorkerCount,
  };
}

export function optimisticAddChatMessage(
  text: string,
  images: ReadonlyArray<ChatMessageImage> = [],
  replyToMessageId?: string,
): string {
  const clean = text.trim();
  const fallbackLabel =
    images.length <= 0
      ? ""
      : images.length === 1
        ? "[附 1 张图片]"
        : `[附 ${images.length} 张图片]`;
  const nowMs = Date.now();
  optimisticChatSeq += 1;
  const id = `opt_chat_${nowMs}_${optimisticChatSeq}`;
  const item: ChatMessage = {
    id,
    createdAt: new Date(nowMs).toISOString(),
    role: "user",
    kind: "chat",
    text: clean || fallbackLabel,
    images: [...images],
    links: [],
    quickActions: [],
    status: "sending",
    replyToMessageId,
    unread: false,
  };
  pendingOptimisticChatMessages.set(id, { item, createdAtMs: nowMs });
  const prev = currentSnapshot;
  const prevMessages = prev.messages ?? [];
  currentSnapshot = {
    ...prev,
    messages: [...prevMessages, item],
  };
  emitBotStore();
  return id;
}

export function isOptimisticChatMessage(message: ChatMessage): boolean {
  return message.role === "user" && message.id.startsWith("opt_chat_");
}

export function confirmOptimisticChatMessage(
  optimisticId: string,
  serverUserMessageId?: string,
): void {
  const entry = pendingOptimisticChatMessages.get(optimisticId);
  if (!entry) return;
  if (serverUserMessageId) {
    entry.confirmedMessageId = serverUserMessageId;
    if (entry.item.images.length > 0) {
      rememberLocalMessagePreviews(serverUserMessageId, entry.item.images);
    }
    const currMsgs = currentSnapshot.messages ?? [];
    if (currMsgs.some((m) => m.id === serverUserMessageId)) {
      pendingOptimisticChatMessages.delete(optimisticId);
      const filtered = hydrateLocalMessageImages(
        currMsgs.filter((m) => m.id !== optimisticId),
      );
      currentSnapshot = recomputeDerivedSnapshot({
        ...currentSnapshot,
        messages: filtered,
      });
      emitBotStore();
      return;
    }
  }
  // Server snapshot not yet pushed over subscription: mark optimistic bubble sent cleanly
  if (entry.item.status !== "done") {
    const updatedItem: ChatMessage = { ...entry.item, status: "done" };
    entry.item = updatedItem;
    const currMsgs = currentSnapshot.messages ?? [];
    if (currMsgs.some((m) => m.id === optimisticId)) {
      currentSnapshot = {
        ...currentSnapshot,
        messages: currMsgs.map((m) => (m.id === optimisticId ? updatedItem : m)),
      };
      emitBotStore();
    }
  }
}

export function rollbackOptimisticChatMessage(optimisticId: string): void {
  pendingOptimisticChatMessages.delete(optimisticId);
  const prev = currentSnapshot;
  const currMsgs = prev.messages ?? [];
  if (!currMsgs.some((m) => m.id === optimisticId)) return;
  const nextMessages = currMsgs.filter((m) => m.id !== optimisticId);
  currentSnapshot = recomputeDerivedSnapshot({
    ...prev,
    messages: nextMessages,
  });
  emitBotStore();
}

export function optimisticMarkMessagesRead(upToMessageId?: string): void {
  const prev = currentSnapshot;
  const currMsgs = prev.messages ?? [];
  if (currMsgs.length === 0 && prev.unreadCount === 0) return;

  const cleanUpTo = upToMessageId?.trim();
  let changed = false;
  let stopReached = false;
  const nextMessages = currMsgs.map((m) => {
    if (stopReached) return m;
    const next = m.unread ? ((changed = true), { ...m, unread: false }) : m;
    if (cleanUpTo && m.id === cleanUpTo) {
      stopReached = true;
    }
    return next;
  });

  if (!changed && prev.unreadCount === 0) return;
  const nextFeed = !cleanUpTo
    ? prev.feed.map((f) => (f.unread ? { ...f, unread: false } : f))
    : prev.feed;

  currentSnapshot = recomputeDerivedSnapshot({
    ...prev,
    messages: changed ? nextMessages : currMsgs,
    feed: nextFeed,
  });
  emitBotStore();
}

export function optimisticUpdateButlerProfile(input: {
  butlerName?: string;
  userName?: string;
}): void {
  const prev = currentSnapshot;
  const nextButler =
    input.butlerName !== undefined
      ? input.butlerName.trim() || "Paseo Bot"
      : (prev.butlerName ?? "Paseo Bot");
  const nextUser =
    input.userName !== undefined ? input.userName.trim() : (prev.userName ?? "");
  if (prev.butlerName === nextButler && prev.userName === nextUser) return;
  currentSnapshot = {
    ...prev,
    butlerName: nextButler,
    userName: nextUser,
  };
  emitBotStore();
}

export function optimisticToggleTrigger(id: string, enabled: boolean): void {
  const prev = currentSnapshot;
  const nextTriggers = prev.triggers.map((t) =>
    t.id === id ? { ...t, enabled } : t,
  );
  currentSnapshot = { ...prev, triggers: nextTriggers };
  emitBotStore();
}

export function optimisticDeleteTrigger(opts: {
  id?: string;
  clearFinishedReminders?: boolean;
}): void {
  const prev = currentSnapshot;
  const nextTriggers = opts.clearFinishedReminders
    ? prev.triggers.filter((t) => !(t.kind === "self_wake" && !t.enabled))
    : prev.triggers.filter((t) => t.id !== opts.id);
  currentSnapshot = { ...prev, triggers: nextTriggers };
  emitBotStore();
}

export function optimisticManageNativeSchedule(
  id: string,
  action: "pause" | "resume" | "delete",
): void {
  const prev = currentSnapshot;
  const list = prev.nativeSchedules ?? [];
  const nextSchedules =
    action === "delete"
      ? list.filter((s) => s.id !== id)
      : list.map((s) =>
          s.id === id
            ? { ...s, status: action === "resume" ? "active" : "paused" }
            : s,
        );
  currentSnapshot = { ...prev, nativeSchedules: nextSchedules };
  emitBotStore();
}

export function optimisticSetGlobalPaused(paused: boolean): void {
  if (currentSnapshot.globalPaused === paused) return;
  currentSnapshot = { ...currentSnapshot, globalPaused: paused };
  emitBotStore();
}

export function applyUpdatedEventSensor(updated: EventSensorState): void {
  const prevSensors = currentSnapshot.sensors ?? [];
  const exists = prevSensors.some((s) => s.id === updated.id);
  const nextRaw = exists
    ? prevSensors.map((s) => (s.id === updated.id ? updated : s))
    : [...prevSensors, updated];
  const nextSensors = reconcileById(prevSensors, nextRaw);
  if (nextSensors === prevSensors) return;
  currentSnapshot = { ...currentSnapshot, sensors: nextSensors };
  emitBotStore();
}

export function applyEventSensorsSnapshot(sensors: EventSensorState[]): void {
  const prevSensors = currentSnapshot.sensors ?? [];
  const nextSensors = reconcileById(prevSensors, sensors);
  if (nextSensors === prevSensors) return;
  currentSnapshot = { ...currentSnapshot, sensors: nextSensors };
  emitBotStore();
}

export function optimisticResolveApproval(
  id: string,
  decision: "approved" | "rejected",
): void {
  const prev = currentSnapshot;
  const resolvedAt = new Date().toISOString();
  const target = prev.approvals.find((a) => a.id === id);
  const nextApprovals = prev.approvals.map((a) =>
    a.id === id ? { ...a, status: decision, resolvedAt } : a,
  );
  const nextFeed = target
    ? prev.feed.map((f) =>
        f.approvalId === id ||
        (f.level === "approval_required" && f.title === `待确认：${target.title}`)
          ? {
              ...f,
              unread: false,
              level: "notify" as const,
              title: `${decision === "approved" ? "已确认" : "已拒绝"}：${target.title}`,
            }
          : f,
      )
    : prev.feed;
  const currMsgs = prev.messages ?? [];
  const nextMessages =
    currMsgs.length > 0
      ? currMsgs.map((m) =>
          m.approvalId === id && m.unread ? { ...m, unread: false } : m,
        )
      : currMsgs;
  currentSnapshot = recomputeDerivedSnapshot({
    ...prev,
    approvals: nextApprovals,
    feed: nextFeed,
    messages: nextMessages,
  });
  emitBotStore();
}

export function getLiveBotSnapshot(): BotSnapshot {
  return currentSnapshot;
}

export function setRequestedDrawerSection(section: ManagementDrawerSection | null): void {
  requestedDrawerSection = section;
}

export function consumeRequestedDrawerSection(): ManagementDrawerSection | null {
  const section = requestedDrawerSection;
  requestedDrawerSection = null;
  return section;
}

export function subscribeBotStore(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useBotSelector<T>(selector: (snap: BotSnapshot) => T): T {
  const selectorRef = useRef(selector);
  selectorRef.current = selector;
  const cacheRef = useRef<{ hasValue: boolean; value: T }>({
    hasValue: false,
    value: undefined as unknown as T,
  });

  const getSelection = useCallback((): T => {
    const next = selectorRef.current(currentSnapshot);
    if (cacheRef.current.hasValue && shallowEqualSelectorResult(cacheRef.current.value, next)) {
      return cacheRef.current.value;
    }
    cacheRef.current = { hasValue: true, value: next };
    return next;
  }, []);

  return useSyncExternalStore(subscribeBotStore, getSelection, getSelection);
}

function getSidebarBeaconSnapshot(): BeaconState {
  return currentSnapshot.beacon ?? IDLE_BEACON;
}

export function useBotSidebarBeacon(): BeaconState {
  return useSyncExternalStore(
    subscribeBotStore,
    getSidebarBeaconSnapshot,
    getSidebarBeaconSnapshot,
  );
}

export function getSelectedConsoleProvider(): string | null {
  return selectedConsoleProvider;
}

export function setSelectedConsoleProvider(next: string | null): void {
  const normalized = next && next.trim() ? next.trim() : null;
  if (selectedConsoleProvider === normalized) return;
  selectedConsoleProvider = normalized;
  for (const listener of providerListeners) {
    listener();
  }
}

export function subscribeSelectedConsoleProvider(listener: () => void): () => void {
  providerListeners.add(listener);
  return () => {
    providerListeners.delete(listener);
  };
}

export function useSelectedConsoleProvider(): string | null {
  return useSyncExternalStore(
    subscribeSelectedConsoleProvider,
    getSelectedConsoleProvider,
    getSelectedConsoleProvider,
  );
}

export function getDeepThinkEnabled(): boolean {
  return deepThinkEnabled;
}

export function setDeepThinkEnabled(next: boolean): void {
  if (deepThinkEnabled === next) return;
  deepThinkEnabled = next;
  for (const listener of deepThinkListeners) {
    listener();
  }
}

function subscribeDeepThink(listener: () => void): () => void {
  deepThinkListeners.add(listener);
  return () => {
    deepThinkListeners.delete(listener);
  };
}

export function useDeepThinkEnabled(): boolean {
  return useSyncExternalStore(
    subscribeDeepThink,
    getDeepThinkEnabled,
    getDeepThinkEnabled,
  );
}

export function beginPendingChatSend(): () => void {
  pendingChatSends += 1;
  for (const listener of chatSendListeners) {
    listener();
  }
  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    pendingChatSends = Math.max(0, pendingChatSends - 1);
    for (const listener of chatSendListeners) {
      listener();
    }
  };
}

function getPendingChatSending(): boolean {
  return pendingChatSends > 0;
}

function subscribePendingChatSending(listener: () => void): () => void {
  chatSendListeners.add(listener);
  return () => {
    chatSendListeners.delete(listener);
  };
}

export function useIsChatSending(): boolean {
  return useSyncExternalStore(
    subscribePendingChatSending,
    getPendingChatSending,
    getPendingChatSending,
  );
}

export function getWishDraft(): string {
  return wishDraftText;
}

export function setWishDraft(next: string): void {
  if (wishDraftText === next) return;
  wishDraftText = next;
  for (const listener of wishDraftListeners) {
    listener();
  }
}

function subscribeWishDraft(listener: () => void): () => void {
  wishDraftListeners.add(listener);
  return () => {
    wishDraftListeners.delete(listener);
  };
}

export function useWishDraft(): string {
  return useSyncExternalStore(subscribeWishDraft, getWishDraft, getWishDraft);
}

function emitWishDraftImages(): void {
  for (const listener of wishDraftImagesListeners) {
    listener();
  }
}

export function getWishDraftImages(): DraftImageAttachment[] {
  return wishDraftImages;
}

export function setWishDraftImages(next: DraftImageAttachment[]): void {
  wishDraftImages = next.slice(0, MAX_DRAFT_IMAGES);
  emitWishDraftImages();
}

export function appendWishDraftImages(
  incoming: readonly DraftImageAttachment[],
  maxImages = MAX_DRAFT_IMAGES,
): { added: number; truncated: boolean } {
  if (incoming.length === 0) return { added: 0, truncated: false };
  const remaining = Math.max(0, maxImages - wishDraftImages.length);
  const toAdd = incoming.slice(0, remaining);
  const truncated = incoming.length > remaining;
  if (toAdd.length > 0) {
    wishDraftImages = [...wishDraftImages, ...toAdd];
    emitWishDraftImages();
  }
  return { added: toAdd.length, truncated };
}

export function removeWishDraftImage(id: string): void {
  const next = wishDraftImages.filter((img) => img.id !== id);
  if (next.length === wishDraftImages.length) return;
  wishDraftImages = next;
  emitWishDraftImages();
}

export function clearWishDraftImages(): void {
  if (wishDraftImages.length === 0) return;
  wishDraftImages = [];
  emitWishDraftImages();
}

function subscribeWishDraftImages(listener: () => void): () => void {
  wishDraftImagesListeners.add(listener);
  return () => {
    wishDraftImagesListeners.delete(listener);
  };
}

export function useWishDraftImages(): DraftImageAttachment[] {
  return useSyncExternalStore(
    subscribeWishDraftImages,
    getWishDraftImages,
    getWishDraftImages,
  );
}

function emitReplyTarget(): void {
  for (const listener of replyTargetListeners) {
    listener();
  }
}

export function getReplyTarget(): ChatMessage | null {
  return replyTarget;
}

export function setReplyTarget(next: ChatMessage | null): void {
  if (replyTarget?.id === next?.id && replyTarget === next) return;
  replyTarget = next;
  emitReplyTarget();
}

export function clearReplyTarget(): void {
  if (!replyTarget) return;
  replyTarget = null;
  emitReplyTarget();
}

function subscribeReplyTarget(listener: () => void): () => void {
  replyTargetListeners.add(listener);
  return () => {
    replyTargetListeners.delete(listener);
  };
}

export function useReplyTarget(): ChatMessage | null {
  return useSyncExternalStore(subscribeReplyTarget, getReplyTarget, getReplyTarget);
}

function emitPinnedProject(): void {
  for (const listener of pinnedProjectListeners) {
    listener();
  }
}

function clearPinnedProjectTimer(): void {
  if (pinnedProjectTimer) {
    clearTimeout(pinnedProjectTimer);
    pinnedProjectTimer = null;
  }
}

function schedulePinnedProjectExpiry(): void {
  clearPinnedProjectTimer();
  if (!pinnedProject) return;
  pinnedProjectTimer = setTimeout(() => {
    pinnedProjectTimer = null;
    if (pinnedProject) {
      pinnedProject = null;
      emitPinnedProject();
    }
  }, PINNED_PROJECT_IDLE_TTL_MS);
}

export function getPinnedProject(): PinnedProject | null {
  return pinnedProject;
}

export function getActivePinnedProject(): PinnedProject | null {
  if (!pinnedProject) return null;
  if (Date.now() - pinnedProject.pinnedAtMs >= PINNED_PROJECT_IDLE_TTL_MS) {
    clearPinnedProjectTimer();
    pinnedProject = null;
    emitPinnedProject();
    return null;
  }
  return pinnedProject;
}

export function setPinnedProject(next: { cwd: string; label: string } | null): void {
  if (!next || !next.cwd.trim()) {
    clearPinnedProject();
    return;
  }
  const cleanCwd = next.cwd.trim();
  const cleanLabel = next.label.trim() || cleanCwd;
  pinnedProject = {
    cwd: cleanCwd,
    label: cleanLabel,
    pinnedAtMs: Date.now(),
  };
  schedulePinnedProjectExpiry();
  emitPinnedProject();
}

export function touchPinnedProjectActivity(): void {
  if (!pinnedProject) return;
  pinnedProject = {
    ...pinnedProject,
    pinnedAtMs: Date.now(),
  };
  schedulePinnedProjectExpiry();
}

export function clearPinnedProject(): void {
  clearPinnedProjectTimer();
  if (!pinnedProject) return;
  pinnedProject = null;
  emitPinnedProject();
}

function subscribePinnedProject(listener: () => void): () => void {
  pinnedProjectListeners.add(listener);
  return () => {
    pinnedProjectListeners.delete(listener);
  };
}

export function usePinnedProject(): PinnedProject | null {
  return useSyncExternalStore(subscribePinnedProject, getPinnedProject, getPinnedProject);
}

export function requestComposerFocus(): void {
  composerFocusPending = true;
  composerFocusSeq += 1;
  for (const listener of composerFocusListeners) {
    listener();
  }
}

export function consumeComposerFocusPending(): boolean {
  if (!composerFocusPending) return false;
  composerFocusPending = false;
  return true;
}

function getComposerFocusSeq(): number {
  return composerFocusSeq;
}

function subscribeComposerFocus(listener: () => void): () => void {
  composerFocusListeners.add(listener);
  return () => {
    composerFocusListeners.delete(listener);
  };
}

export function useComposerFocusSeq(): number {
  return useSyncExternalStore(
    subscribeComposerFocus,
    getComposerFocusSeq,
    getComposerFocusSeq,
  );
}

export interface MemoryFactsCache {
  facts: MemoryFact[];
  edges: MemoryEdge[];
  archivedCount: number;
  loaded: boolean;
}

const EMPTY_MEMORY_FACTS_CACHE: MemoryFactsCache = {
  facts: [],
  edges: [],
  archivedCount: 0,
  loaded: false,
};

let memoryFactsCache: MemoryFactsCache = EMPTY_MEMORY_FACTS_CACHE;
const memoryFactsListeners = new Set<() => void>();

function emitMemoryFacts(): void {
  for (const listener of memoryFactsListeners) {
    listener();
  }
}

function sortActiveMemoryFacts(facts: readonly MemoryFact[]): MemoryFact[] {
  return [...facts].sort((a, b) => {
    const aPinned = a.pinned ? 1 : 0;
    const bPinned = b.pinned ? 1 : 0;
    if (aPinned !== bPinned) return bPinned - aPinned;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

export function getMemoryFactsCache(): MemoryFactsCache {
  return memoryFactsCache;
}

export function setMemoryFactsCache(
  facts: MemoryFact[],
  edges: MemoryEdge[],
  archivedCount?: number,
): void {
  memoryFactsCache = {
    facts: reconcileById(memoryFactsCache.facts, sortActiveMemoryFacts(facts)),
    edges: reconcileById(memoryFactsCache.edges, edges),
    archivedCount:
      typeof archivedCount === "number"
        ? Math.max(0, archivedCount)
        : memoryFactsCache.archivedCount,
    loaded: true,
  };
  emitMemoryFacts();
}

export function upsertMemoryFactInCache(
  fact: MemoryFact,
  archivedCount?: number,
): void {
  const nextArchivedCount =
    typeof archivedCount === "number"
      ? Math.max(0, archivedCount)
      : memoryFactsCache.archivedCount;
  if (!memoryFactsCache.loaded) {
    memoryFactsCache = {
      ...memoryFactsCache,
      archivedCount: nextArchivedCount,
    };
    emitMemoryFacts();
    return;
  }
  const filtered = memoryFactsCache.facts.filter((f) => f.id !== fact.id);
  const nextFacts = fact.archivedAt
    ? filtered
    : sortActiveMemoryFacts([fact, ...filtered]);
  memoryFactsCache = {
    ...memoryFactsCache,
    facts: nextFacts,
    archivedCount: nextArchivedCount,
  };
  emitMemoryFacts();
}

export function removeMemoryFactFromCache(
  id: string,
  opts?: { fromArchived?: boolean },
): void {
  if (!memoryFactsCache.loaded) return;
  if (opts?.fromArchived) {
    memoryFactsCache = {
      ...memoryFactsCache,
      archivedCount: Math.max(0, memoryFactsCache.archivedCount - 1),
    };
    emitMemoryFacts();
    return;
  }
  const nextFacts = memoryFactsCache.facts.filter((f) => f.id !== id);
  if (nextFacts.length === memoryFactsCache.facts.length) return;
  memoryFactsCache = {
    ...memoryFactsCache,
    facts: nextFacts,
  };
  emitMemoryFacts();
}

function subscribeMemoryFacts(listener: () => void): () => void {
  memoryFactsListeners.add(listener);
  return () => {
    memoryFactsListeners.delete(listener);
  };
}

export function useMemoryFactsCache(): MemoryFactsCache {
  return useSyncExternalStore(
    subscribeMemoryFacts,
    getMemoryFactsCache,
    getMemoryFactsCache,
  );
}

export function clearBotStore(): void {
  if (fullSyncCleanup) {
    fullSyncCleanup();
    fullSyncCleanup = null;
  }
  fullSyncActivator = null;
  fullSyncRefs = 0;
  currentSnapshot = EMPTY_SNAPSHOT;
  snapshotStatus = "loading";
  historyBeforeId = undefined;
  requestedDrawerSection = null;
  selectedConsoleProvider = null;
  deepThinkEnabled = false;
  pendingChatSends = 0;
  wishDraftText = "";
  wishDraftImages = [];
  replyTarget = null;
  clearPinnedProjectTimer();
  pinnedProject = null;
  composerFocusSeq = 0;
  composerFocusPending = false;
  memoryFactsCache = EMPTY_MEMORY_FACTS_CACHE;
  optimisticChatSeq = 0;
  pendingOptimisticChatMessages.clear();
  localMessageImagePreviews.clear();
  listeners.clear();
  providerListeners.clear();
  deepThinkListeners.clear();
  chatSendListeners.clear();
  wishDraftListeners.clear();
  wishDraftImagesListeners.clear();
  replyTargetListeners.clear();
  pinnedProjectListeners.clear();
  composerFocusListeners.clear();
  memoryFactsListeners.clear();
}
