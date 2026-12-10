import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { copyText, Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollView as NativeScrollView,
} from "react-native";
import {
  listChatMessagesRpc,
  markMessagesReadRpc,
  type ApprovalItem,
  type ChatMessage,
} from "../shared/contracts";
import {
  ChatBubble,
  ThinkingDots,
  type BubbleContextMenuAnchor,
} from "./ChatBubble";
import type { TranslateFn } from "./ConsoleModals";
import {
  formatStreamDividerTime,
  isDarkSurfaceColor,
  shouldInsertTimeDivider,
  type RelativeTimeLabels,
} from "./helpers";
import { InlineApprovalCard } from "./InlineApprovalCard";
import {
  isOptimisticChatMessage,
  optimisticMarkMessagesRead,
  prependChatHistoryPage,
  requestComposerFocus,
  setReplyTarget,
  useBotSelector,
  useChatHistoryBeforeId,
  useIsChatSending,
} from "./store";
import { mountWebEscapeListener, scrollWebElementIntoView } from "./web";

type PluginTheme = PluginScreenProps["theme"];

const HISTORY_PAGE_SIZE = 20;
const HISTORY_TRIGGER_OFFSET = 120;
const HISTORY_SCROLL_DEBOUNCE_MS = 450;
const NATIVE_HISTORY_ANCHOR = { minIndexForVisible: 1 };
const STREAM_ENTRY_ID_PREFIX = "paseo-chat-entry-";

interface WebStreamEntry {
  isConnected: boolean;
  getBoundingClientRect(): { top: number; bottom: number };
}

interface WebStreamScroller extends WebStreamEntry {
  scrollTop: number;
  querySelectorAll(selector: string): ArrayLike<WebStreamEntry>;
}

interface StreamDisplayEntry {
  key: string;
  message?: ChatMessage;
  orphanApproval?: ApprovalItem;
  dividerLabel: string | null;
  isLastInGroup: boolean;
  isPendingAck: boolean;
  channelLabel?: string;
  topSpacing: number;
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    minHeight: 0,
    position: "relative",
  },
  scroll: {
    flex: 1,
  },
  contentContainer: {
    width: "100%",
    maxWidth: 720,
    alignSelf: "center",
    flexGrow: 1,
    paddingTop: 12,
    paddingBottom: 14,
  },
  loadEarlierWrap: {
    alignSelf: "center",
    marginBottom: 8,
  },
  loadEarlierBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 13,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
  },
  loadEarlierText: {
    fontSize: 12,
    fontWeight: "500",
  },
  dividerWrap: {
    alignSelf: "center",
    marginTop: 14,
    marginBottom: 10,
  },
  dividerText: {
    fontSize: 11,
    fontWeight: "500",
  },
  channelLabel: {
    fontSize: 11,
    marginBottom: 4,
    marginHorizontal: 5,
  },
  thinkingBubbleWrap: {
    alignSelf: "flex-start",
    marginTop: 10,
  },
  thinkingBubble: {
    paddingHorizontal: 15,
    paddingVertical: 10,
    borderRadius: 20,
    borderBottomLeftRadius: 6,
  },
  scrollToBottomWrap: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 10,
    alignItems: "center",
  },
  scrollToBottomBtn: {
    width: 36,
    height: 36,
    borderRadius: 999,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    shadowColor: "#000",
    shadowOpacity: 0.12,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 3 },
    elevation: 3,
  },
  contextMenuBackdrop: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 50,
  },
  contextMenuCard: {
    position: "absolute",
    width: 164,
    zIndex: 55,
    borderRadius: 14,
    borderWidth: 1,
    padding: 5,
    gap: 2,
    overflow: "hidden",
    shadowColor: "#000",
    shadowOpacity: 0.16,
    shadowRadius: 14,
    shadowOffset: { width: 0, height: 6 },
    elevation: 10,
  },
  contextMenuItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: 9,
    paddingHorizontal: 11,
    paddingVertical: 9,
    borderRadius: 10,
  },
  contextMenuItemText: {
    fontSize: 13.5,
    fontWeight: "600",
  },
});

function buildFallbackWelcomeMessages(userName: string, t: TranslateFn): ChatMessage[] {
  const cleanUser = userName.trim();
  const baseMs = Date.now();
  const iso = new Date(baseMs).toISOString();
  return [
    {
      id: "welcome_local_1",
      createdAt: iso,
      role: "assistant",
      kind: "chat",
      text: cleanUser
        ? t("welcomeBubble1WithName", { name: cleanUser })
        : t("welcomeBubble1NoName"),
      images: [],
      links: [],
      quickActions: [],
      status: "done",
      unread: false,
    },
    {
      id: "welcome_local_2",
      createdAt: iso,
      role: "assistant",
      kind: "chat",
      text: t("welcomeBubble2"),
      images: [],
      links: [],
      quickActions: [],
      status: "done",
      unread: false,
    },
    {
      id: "welcome_local_3",
      createdAt: iso,
      role: "assistant",
      kind: "chat",
      text: t("welcomeBubble3"),
      images: [],
      links: [],
      quickActions: [],
      status: "done",
      unread: false,
    },
  ];
}

function isGroupableBubble(msg: ChatMessage): boolean {
  if (msg.kind === "approval" || msg.kind === "memory_update" || msg.kind === "status_note") {
    return false;
  }
  return msg.role === "user" || msg.role === "assistant";
}

function isTurnReply(message: ChatMessage | undefined): message is ChatMessage {
  return message?.role === "assistant" &&
    (message.status === "done" || message.status === "error") &&
    (message.kind === "chat" || message.kind === "approval" || message.kind === "memory_update" ||
      (message.kind === "status_note" && Boolean(message.replyToMessageId)));
}

// Older messages lack turn IDs. Only use adjacency for an ack already marked
// done, and reject an adjacent reply with a conflicting explicit association.
function isAdjacentTurnReply(
  ack: ChatMessage,
  reply: ChatMessage | undefined,
  userId?: string,
): boolean {
  if (ack.status !== "done" || !isTurnReply(reply)) return false;
  if (ack.originChannel && reply.originChannel && ack.originChannel !== reply.originChannel) {
    return false;
  }
  const turnId = ack.replyToMessageId ?? userId;
  return !reply.replyToMessageId || reply.replyToMessageId === ack.id ||
    !turnId || reply.replyToMessageId === turnId;
}

const ACK_PROGRESS_RE =
  /(?:已(?:经)?(?:核实|确认|定位|找到|发现|完成|搞定|查明|查到|验证|修复|解决|读完|收集|拿到)|(?:进度|当前)[：:]|\d{1,3}\s*[%％]|\b(?:verified|confirmed|identified|found|completed|fixed|resolved)\b)/iu;
const ACK_ERROR_RE =
  /(?:连接失败|执行失败|调用失败|(?:请求|查询|任务)(?:已)?超时|(?:任务|流程)(?:已)?中断|遇到.{0,12}(?:错误|异常)|权限不足|\b(?:timed out|permission denied|failed to|encountered an error)\b)/iu;

function hasIndependentAckUpdate(message: ChatMessage): boolean {
  return message.status === "error" || Boolean(message.approvalId) ||
    message.images.length > 0 || message.quickActions.length > 0 ||
    ACK_PROGRESS_RE.test(message.text) || ACK_ERROR_RE.test(message.text);
}

function externalChannel(origin?: string): string {
  return origin?.match(/^external:\s*(.+)$/i)?.[1].trim().toLowerCase() ?? "";
}

export interface ChatStreamProps {
  theme: PluginTheme;
  compact: boolean;
  keyboardScrollSignal?: number;
  timeLabels: RelativeTimeLabels;
  t: TranslateFn;
  onOpenAgent: (agentId: string) => void;
}

export const ChatStream = memo(function ChatStream({
  theme,
  compact,
  keyboardScrollSignal = 0,
  timeLabels,
  t,
  onOpenAgent,
}: ChatStreamProps) {
  const toast = useToast();
  const markMessagesRead = useRpc(markMessagesReadRpc);
  const listChatMessages = useRpc(listChatMessagesRpc);
  const beforeId = useChatHistoryBeforeId();
  const isChatSending = useIsChatSending();
  const isDark = useMemo(
    () => isDarkSurfaceColor(theme.colors.surface0),
    [theme.colors.surface0],
  );

  const slice = useBotSelector((s) => ({
    messages: s.messages ?? [],
    approvals: s.approvals,
    unreadCount: s.unreadCount,
    userName: s.userName ?? "",
    butlerName: s.butlerName ?? "Paseo Bot",
  }));

  const containerRef = useRef<View>(null);
  const containerSizeRef = useRef({ width: 360, height: 500 });
  const scrollRef = useRef<NativeScrollView>(null);
  const nearBottomRef = useRef(true);
  const initialScrolledRef = useRef(false);
  const historyRequestRef = useRef<symbol | null>(null);
  const lastHistoryAttemptRef = useRef(0);
  const pendingPrependRef = useRef(false);
  const webAnchorRef = useRef<{ node: WebStreamScroller; row: WebStreamEntry; offset: number } | null>(null);
  const prevTailKeyRef = useRef<string>("");
  const optimisticSendsRef = useRef(new Set<string>());
  const localScrollPendingRef = useRef(false);
  const lastMarkedReadSigRef = useRef<string>("");
  const entryOffsetsRef = useRef<Map<string, number>>(new Map());
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollMetricsRef = useRef({
    contentHeight: 0,
    layoutHeight: 0,
    offsetY: 0,
  });

  const [historyStatus, setHistoryStatus] = useState<"idle" | "loading" | "error">("idle");
  const [showScrollDown, setShowScrollDown] = useState(false);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    message: ChatMessage;
    x: number;
    y: number;
  } | null>(null);

  useEffect(() => {
    if (!contextMenu) return;
    return mountWebEscapeListener(() => setContextMenu(null));
  }, [contextMenu]);
  useEffect(() => () => {
    historyRequestRef.current = null;
    if (highlightTimerRef.current) {
      clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
  }, []);

  const effectiveMessages = useMemo(() => {
    if (slice.messages.length > 0) return slice.messages;
    return buildFallbackWelcomeMessages(slice.userName, t);
  }, [slice.messages, slice.userName, t]);

  const messageById = useMemo(() => {
    const map = new Map<string, ChatMessage>();
    for (const msg of effectiveMessages) {
      map.set(msg.id, msg);
    }
    return map;
  }, [effectiveMessages]);

  const handleQuoteMessage = useCallback((msg: ChatMessage) => {
    setReplyTarget(msg);
    requestComposerFocus();
  }, []);

  const handleOpenContextMenu = useCallback(
    (message: ChatMessage, anchor: BubbleContextMenuAnchor) => {
      const hasText = message.text.trim().length > 0;
      const menuW = 164;
      const menuH = hasText ? 90 : 48;
      const pad = 12;

      const placeMenu = (originX: number, originY: number, containerW: number, containerH: number) => {
        const rawX =
          typeof anchor.pageX === "number"
            ? anchor.pageX - originX
            : containerW / 2;
        const rawY =
          typeof anchor.pageY === "number"
            ? anchor.pageY - originY
            : containerH / 2;
        const targetX = anchor.isRightClick ? rawX : rawX - menuW / 2;
        const targetY = anchor.isRightClick
          ? rawY
          : rawY - menuH - 18 >= pad
            ? rawY - menuH - 18
            : rawY + 14;
        const clampedX = Math.max(pad, Math.min(targetX, Math.max(pad, containerW - menuW - pad)));
        const clampedY = Math.max(pad, Math.min(targetY, Math.max(pad, containerH - menuH - pad)));
        setContextMenu({ message, x: Math.round(clampedX), y: Math.round(clampedY) });
      };

      if (Platform.OS === "web") {
        const node = containerRef.current as unknown as {
          getBoundingClientRect?(): { left: number; top: number; width: number; height: number };
        } | null;
        const rect = node?.getBoundingClientRect?.();
        if (rect && rect.width > 0 && rect.height > 0) {
          placeMenu(rect.left, rect.top, rect.width, rect.height);
          return;
        }
        placeMenu(0, 0, containerSizeRef.current.width, containerSizeRef.current.height);
        return;
      }

      const measurable = containerRef.current as unknown as {
        measureInWindow?(cb: (x: number, y: number, w: number, h: number) => void): void;
      } | null;
      if (measurable && typeof measurable.measureInWindow === "function") {
        measurable.measureInWindow((cx, cy, cw, ch) => {
          const w = cw > 0 ? cw : containerSizeRef.current.width;
          const h = ch > 0 ? ch : containerSizeRef.current.height;
          placeMenu(Number.isFinite(cx) ? cx : 0, Number.isFinite(cy) ? cy : 0, w, h);
        });
      } else {
        placeMenu(0, 0, containerSizeRef.current.width, containerSizeRef.current.height);
      }
    },
    [],
  );

  const handleCopyFromMenu = useCallback(
    (msg: ChatMessage) => {
      setContextMenu(null);
      if (!msg.text.trim()) return;
      void copyText(msg.text)
        .then(() => toast.show(t("copiedToast"), { variant: "success" }))
        .catch(() => undefined);
    },
    [t, toast],
  );

  const handleJumpToMessage = useCallback(
    (targetId: string) => {
      if (!messageById.has(targetId)) {
        toast.show(t("quoteTargetNotLoaded"), { variant: "info" });
        return;
      }
      let scrolled = false;
      if (Platform.OS === "web") {
        scrolled = scrollWebElementIntoView(`${STREAM_ENTRY_ID_PREFIX}${targetId}`);
      } else {
        const y = entryOffsetsRef.current.get(targetId);
        if (typeof y === "number") {
          scrollRef.current?.scrollTo({ y: Math.max(0, y - 24), animated: true });
          scrolled = true;
        }
      }
      if (!scrolled) {
        toast.show(t("quoteTargetNotLoaded"), { variant: "info" });
        return;
      }
      setHighlightedId(targetId);
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = setTimeout(() => {
        highlightTimerRef.current = null;
        setHighlightedId(null);
      }, 1400);
    },
    [messageById, t, toast],
  );

  const { streamMessages, allApprovalRefs, pendingAckIds, channelLabels } = useMemo(() => {
    const approvalRefs = new Set<string>();
    const answeredAt = new Map<string, number>();
    effectiveMessages.forEach((m, index) => {
      if (m.approvalId) approvalRefs.add(m.approvalId);
      if (isTurnReply(m) && m.replyToMessageId) {
        answeredAt.set(m.replyToMessageId, index);
      }
    });
    const pending = new Set<string>();
    const visible = effectiveMessages.filter((m, index) => {
      if (m.kind !== "ack") return true;
      const prev = effectiveMessages[index - 1];
      const userId = m.replyToMessageId ?? (prev?.role === "user" ? prev.id : undefined);
      const replyAt = Math.max(answeredAt.get(m.id) ?? -1, userId ? answeredAt.get(userId) ?? -1 : -1);
      const answered = replyAt > index || (m.status === "done" && replyAt >= 0) ||
        isAdjacentTurnReply(m, effectiveMessages[index + 1], userId) ||
        isAdjacentTurnReply(m, prev, userId);
      if (m.status === "thinking" && !answered) pending.add(m.id);
      return !answered || hasIndependentAckUpdate(m);
    });
    const labels = new Map<string, string>();
    let previousChannel = "";
    for (const m of visible) {
      const channel = externalChannel(m.originChannel);
      if (channel && channel !== previousChannel) {
        labels.set(m.id, channel.replace(/[-_]+/g, " ").replace(/\b[a-z]/g, (letter) => letter.toUpperCase()));
      }
      if (channel || m.role === "user" || m.originChannel === "paseo") {
        previousChannel = channel;
      }
    }
    return { streamMessages: visible, allApprovalRefs: approvalRefs, pendingAckIds: pending, channelLabels: labels };
  }, [effectiveMessages]);

  const entries = useMemo<StreamDisplayEntry[]>(() => {
    const nowMs = Date.now();
    const result: StreamDisplayEntry[] = [];

    for (let i = 0; i < streamMessages.length; i += 1) {
      const curr = streamMessages[i];
      const prev = i > 0 ? streamMessages[i - 1] : undefined;
      const next = i + 1 < streamMessages.length ? streamMessages[i + 1] : undefined;

      const showDivider = shouldInsertTimeDivider(prev?.createdAt, curr.createdAt);
      const dividerLabel = showDivider
        ? formatStreamDividerTime(curr.createdAt, timeLabels, nowMs)
        : null;

      const nextStartsDivider = next
        ? shouldInsertTimeDivider(curr.createdAt, next.createdAt)
        : false;
      const sameNextGroup = Boolean(
        next &&
          !channelLabels.has(next.id) &&
          !nextStartsDivider &&
          isGroupableBubble(curr) &&
          isGroupableBubble(next) &&
          curr.role === next.role,
      );
      const samePrevGroup = Boolean(
        prev &&
          !channelLabels.has(curr.id) &&
          !showDivider &&
          isGroupableBubble(prev) &&
          isGroupableBubble(curr) &&
          prev.role === curr.role,
      );

      result.push({
        key: curr.id,
        message: curr,
        dividerLabel,
        isLastInGroup: !sameNextGroup,
        isPendingAck: pendingAckIds.has(curr.id),
        channelLabel: channelLabels.get(curr.id),
        topSpacing: i === 0 ? 2 : showDivider ? 4 : samePrevGroup ? 6 : 14,
      });
    }

    // Ensure any pending Sentinel approval not yet linked by a message is surfaced inline
    for (const apr of slice.approvals) {
      if (apr.status === "pending" && !allApprovalRefs.has(apr.id)) {
        result.push({
          key: `orphan_apr_${apr.id}`,
          orphanApproval: apr,
          dividerLabel: null,
          isLastInGroup: true,
          isPendingAck: false,
          topSpacing: 14,
        });
      }
    }

    return result;
  }, [allApprovalRefs, channelLabels, pendingAckIds, slice.approvals, timeLabels, streamMessages]);

  const showBottomThinkingBubble = useMemo(() => {
    if (!isChatSending) return false;
    return effectiveMessages.some((m) => isOptimisticChatMessage(m) && m.status === "sending") ||
      pendingAckIds.size === 0;
  }, [effectiveMessages, isChatSending, pendingAckIds]);

  const scrollToBottom = useCallback((animated: boolean) => {
    nearBottomRef.current = true;
    setShowScrollDown(false);
    scrollRef.current?.scrollToEnd({ animated });
  }, []);

  const handleLoadEarlier = useCallback(async () => {
    if (!beforeId || historyRequestRef.current) return;
    const request = Symbol();
    historyRequestRef.current = request;
    lastHistoryAttemptRef.current = Date.now();
    setHistoryStatus("loading");
    try {
      const page = await listChatMessages({ beforeId, limit: HISTORY_PAGE_SIZE });
      if (historyRequestRef.current !== request) return;
      if (Platform.OS === "web") {
        const node = scrollRef.current?.getScrollableNode() as WebStreamScroller | null | undefined;
        if (node?.querySelectorAll) {
          const top = node.getBoundingClientRect().top;
          const row = Array.from(node.querySelectorAll(`[id^="${STREAM_ENTRY_ID_PREFIX}"]`))
            .find((entry) => entry.getBoundingClientRect().bottom > top);
          if (row) webAnchorRef.current = { node, row, offset: row.getBoundingClientRect().top - top };
        }
      }
      pendingPrependRef.current = true;
      prependChatHistoryPage(beforeId, page);
      setHistoryStatus("idle");
    } catch {
      if (historyRequestRef.current === request) setHistoryStatus("error");
    } finally {
      if (historyRequestRef.current === request) historyRequestRef.current = null;
    }
  }, [beforeId, listChatMessages]);

  useLayoutEffect(() => {
    if (!pendingPrependRef.current) return;
    pendingPrependRef.current = false;
    const anchor = webAnchorRef.current;
    webAnchorRef.current = null;
    if (!anchor?.row.isConnected) return;
    const offset = anchor.row.getBoundingClientRect().top - anchor.node.getBoundingClientRect().top;
    const delta = offset - anchor.offset;
    if (Math.abs(delta) > 1) {
      scrollRef.current?.scrollTo({ y: anchor.node.scrollTop + delta, animated: false });
    }
  }, [entries, beforeId, historyStatus]);

  const maybeMarkRead = useCallback(() => {
    if (!nearBottomRef.current) return;
    if (slice.unreadCount === 0) return;
    const lastId = slice.messages[slice.messages.length - 1]?.id ?? "none";
    const sig = `${lastId}:${slice.unreadCount}`;
    if (lastMarkedReadSigRef.current === sig) return;
    lastMarkedReadSigRef.current = sig;

    optimisticMarkMessagesRead();
    void markMessagesRead({}).catch(() => undefined);
  }, [markMessagesRead, slice.messages, slice.unreadCount]);

  useEffect(() => {
    maybeMarkRead();
  }, [maybeMarkRead]);

  // Keep latest message visible right above composer when mobile keyboard opens
  useEffect(() => {
    if (keyboardScrollSignal <= 0 || !nearBottomRef.current) return;
    const timer = setTimeout(() => {
      scrollRef.current?.scrollToEnd({ animated: true });
    }, 40);
    return () => clearTimeout(timer);
  }, [keyboardScrollSignal]);

  // Auto-scroll when tail changes while near bottom or when user sends a message
  useEffect(() => {
    const lastEntry = entries[entries.length - 1];
    const tailKey = `${lastEntry?.key ?? ""}:${showBottomThinkingBubble ? 1 : 0}`;
    const localSends = new Set(effectiveMessages.filter(isOptimisticChatMessage).map((m) => m.id));
    for (const id of localSends) {
      if (!optimisticSendsRef.current.has(id)) localScrollPendingRef.current = true;
    }
    optimisticSendsRef.current = localSends;
    if (tailKey === prevTailKeyRef.current && !localScrollPendingRef.current) return;
    const wasInitial = !initialScrolledRef.current;
    prevTailKeyRef.current = tailKey;

    if (wasInitial || nearBottomRef.current || localScrollPendingRef.current) {
      initialScrolledRef.current = true;
      const timer = setTimeout(() => {
        if (wasInitial || localScrollPendingRef.current || nearBottomRef.current) {
          localScrollPendingRef.current = false;
          scrollRef.current?.scrollToEnd({ animated: !wasInitial });
        }
      }, 24);
      return () => clearTimeout(timer);
    }
  }, [effectiveMessages, entries, showBottomThinkingBubble]);

  const updateScrollDistance = useCallback(() => {
    const { contentHeight, layoutHeight, offsetY } = scrollMetricsRef.current;
    if (layoutHeight <= 0 || contentHeight <= 0) return;
    const distance = contentHeight - (offsetY + layoutHeight);
    const isFarUp = distance > 120;
    nearBottomRef.current = !isFarUp;
    setShowScrollDown((prev) => (prev === isFarUp ? prev : isFarUp));
    if (!isFarUp) {
      maybeMarkRead();
    }
  }, [maybeMarkRead]);

  const handleScroll = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      setContextMenu((prev) => (prev ? null : prev));
      const ne = e.nativeEvent;
      const previousOffset = scrollMetricsRef.current.offsetY;
      scrollMetricsRef.current = {
        contentHeight: ne.contentSize.height,
        layoutHeight: ne.layoutMeasurement.height,
        offsetY: ne.contentOffset.y,
      };
      updateScrollDistance();
      if (
        initialScrolledRef.current && ne.contentOffset.y <= HISTORY_TRIGGER_OFFSET &&
        ne.contentOffset.y < previousOffset && Date.now() - lastHistoryAttemptRef.current >= HISTORY_SCROLL_DEBOUNCE_MS
      ) {
        void handleLoadEarlier();
      }
    },
    [handleLoadEarlier, updateScrollDistance],
  );

  const handleContentSizeChange = useCallback(
    (_w: number, h: number) => {
      const prevH = scrollMetricsRef.current.contentHeight;
      scrollMetricsRef.current.contentHeight = h;
      if (pendingPrependRef.current) return;
      if (!initialScrolledRef.current || (nearBottomRef.current && h > prevH)) {
        initialScrolledRef.current = true;
        scrollRef.current?.scrollToEnd({ animated: false });
      } else {
        updateScrollDistance();
      }
    },
    [updateScrollDistance],
  );

  const horizontalPad = compact ? 14 : 20;

  return (
    <View
      ref={containerRef}
      onLayout={(e) => {
        const { width, height } = e.nativeEvent.layout;
        if (width > 0 && height > 0) {
          containerSizeRef.current = { width, height };
        }
      }}
      style={styles.container}
    >
      <ScrollView
        ref={scrollRef}
        style={styles.scroll}
        scrollEventThrottle={48}
        keyboardShouldPersistTaps="handled"
        onScroll={handleScroll}
        onContentSizeChange={handleContentSizeChange}
        maintainVisibleContentPosition={Platform.OS === "web" ? undefined : NATIVE_HISTORY_ANCHOR}
        onLayout={(e) => {
          const nextH = e.nativeEvent.layout.height;
          const prevH = scrollMetricsRef.current.layoutHeight;
          scrollMetricsRef.current.layoutHeight = nextH;
          if (prevH > 0 && nextH < prevH - 20 && nearBottomRef.current) {
            scrollRef.current?.scrollToEnd({ animated: true });
          } else {
            updateScrollDistance();
          }
        }}
        contentContainerStyle={[
          styles.contentContainer,
          { paddingHorizontal: horizontalPad },
        ]}
      >
        <View collapsable={false} style={beforeId ? styles.loadEarlierWrap : undefined}>
          {beforeId ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ busy: historyStatus === "loading", disabled: historyStatus === "loading" }}
              disabled={historyStatus === "loading"}
              onPress={handleLoadEarlier}
              style={({ pressed }) => [
                styles.loadEarlierBtn,
                {
                  borderColor: theme.colors.border,
                  backgroundColor: pressed
                    ? theme.colors.surface2
                    : theme.colors.surface1,
                },
              ]}
            >
              {historyStatus === "loading"
                ? <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
                : <Icon name="ChevronUp" size={13} color={theme.colors.foregroundMuted} />}
              <Text
                style={[styles.loadEarlierText, { color: theme.colors.foregroundMuted }]}
              >
                {t(historyStatus === "loading" ? "streamLoadingHistory"
                  : historyStatus === "error" ? "streamRetryHistory" : "streamLoadHistory")}
              </Text>
            </Pressable>
          ) : null}
        </View>

        {entries.map((entry) => (
          <View
            key={entry.key}
            nativeID={`${STREAM_ENTRY_ID_PREFIX}${entry.key}`}
            onLayout={
              Platform.OS === "web"
                ? undefined
                : (e) => {
                    entryOffsetsRef.current.set(entry.key, e.nativeEvent.layout.y);
                  }
            }
            style={{ marginTop: entry.topSpacing }}
          >
            {entry.dividerLabel ? (
              <View style={styles.dividerWrap}>
                <Text
                  style={[styles.dividerText, { color: theme.colors.foregroundMuted }]}
                >
                  {entry.dividerLabel}
                </Text>
              </View>
            ) : null}

            {entry.channelLabel ? (
              <Text style={[
                styles.channelLabel,
                {
                  alignSelf: entry.message?.role === "user" ? "flex-end" : "flex-start",
                  color: theme.colors.foregroundMuted,
                },
              ]}>
                {t("bubbleExternalSource", { channel: entry.channelLabel })}
              </Text>
            ) : null}

            {entry.orphanApproval ? (
              <InlineApprovalCard
                approval={entry.orphanApproval}
                timeLabels={timeLabels}
                theme={theme}
                t={t}
                onOpenAgent={onOpenAgent}
              />
            ) : entry.message?.kind === "approval" ? (
              <InlineApprovalCard
                approvalId={entry.message.approvalId}
                fallbackText={entry.message.text}
                timeLabels={timeLabels}
                theme={theme}
                t={t}
                onOpenAgent={onOpenAgent}
                onQuote={() => handleQuoteMessage(entry.message!)}
              />
            ) : entry.message ? (
              <ChatBubble
                message={entry.message}
                quotedMessage={
                  entry.message.replyToMessageId
                    ? messageById.get(entry.message.replyToMessageId)
                    : undefined
                }
                butlerName={slice.butlerName}
                highlighted={highlightedId === entry.message.id}
                isLastInGroup={entry.isLastInGroup}
                isPendingAck={entry.isPendingAck}
                theme={theme}
                t={t}
                onOpenAgent={onOpenAgent}
                onQuote={handleQuoteMessage}
                onJumpToMessage={handleJumpToMessage}
                onOpenContextMenu={handleOpenContextMenu}
              />
            ) : null}
          </View>
        ))}

        {showBottomThinkingBubble ? (
          <View style={styles.thinkingBubbleWrap}>
            <View
              style={[
                styles.thinkingBubble,
                {
                  backgroundColor: isDark
                    ? theme.colors.surface2
                    : theme.colors.surface1,
                },
              ]}
            >
              <ThinkingDots color={theme.colors.foregroundMuted} />
            </View>
          </View>
        ) : null}
      </ScrollView>

      {showScrollDown ? (
        <View pointerEvents="box-none" style={styles.scrollToBottomWrap}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("scrollToBottomA11y")}
            onPress={() => scrollToBottom(true)}
            style={[
              styles.scrollToBottomBtn,
              {
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
              },
            ]}
          >
            <Icon name="ArrowDown" size={16} color={theme.colors.foreground} />
          </Pressable>
        </View>
      ) : null}

      {contextMenu ? (
        <>
          <Pressable
            accessibilityRole="button"
            onPress={() => setContextMenu(null)}
            style={styles.contextMenuBackdrop}
          />
          <View
            style={[
              styles.contextMenuCard,
              {
                left: contextMenu.x,
                top: contextMenu.y,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
              },
            ]}
          >
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                const target = contextMenu.message;
                setContextMenu(null);
                handleQuoteMessage(target);
              }}
              style={({ pressed }) => [
                styles.contextMenuItem,
                { backgroundColor: pressed ? theme.colors.surface2 : "transparent" },
              ]}
            >
              <Icon name="Reply" size={14} color={theme.colors.accent} />
              <Text style={[styles.contextMenuItemText, { color: theme.colors.foreground }]}>
                {t("bubbleMenuQuote")}
              </Text>
            </Pressable>
            {contextMenu.message.text.trim().length > 0 ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => handleCopyFromMenu(contextMenu.message)}
                style={({ pressed }) => [
                  styles.contextMenuItem,
                  { backgroundColor: pressed ? theme.colors.surface2 : "transparent" },
                ]}
              >
                <Icon name="Copy" size={14} color={theme.colors.foregroundMuted} />
                <Text style={[styles.contextMenuItemText, { color: theme.colors.foreground }]}>
                  {t("bubbleMenuCopy")}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </>
      ) : null}
    </View>
  );
});
