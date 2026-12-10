import {
  openExternalUrl,
  type PluginScreenProps,
} from "@getpaseo/plugin/client";
import { copyText, Icon, Markdown, useToast } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Animated,
  Easing,
  Image,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type GestureResponderEvent,
} from "react-native";
import type {
  ChatInlineLink,
  ChatMessage,
  ChatMessageImage,
} from "../shared/contracts";
import type { TranslateFn } from "./ConsoleModals";
import { formatQuoteSnippet, isDarkSurfaceColor } from "./helpers";
import { hasWebTextSelection } from "./web";

type PluginTheme = PluginScreenProps["theme"];

interface WebAnchorLike {
  href?: string;
  getAttribute?(name: string): string | null;
  closest?(selector: string): WebAnchorLike | null;
}

interface WebClickEventLike {
  target?: WebAnchorLike | null;
  preventDefault?(): void;
  stopPropagation?(): void;
}

interface WebContainerLike {
  addEventListener?(
    type: string,
    listener: (ev: WebClickEventLike) => void,
    capture?: boolean,
  ): void;
  removeEventListener?(
    type: string,
    listener: (ev: WebClickEventLike) => void,
    capture?: boolean,
  ): void;
}

const MARKDOWN_SYNTAX_RE =
  /(\*\*|__|`|\]\(|https?:\/\/|paseo:\/\/|^\s*(?:#{1,6}\s|[-*+]\s|\d+\.\s|>\s)|\|.+\|)/m;
const INLINE_LINK_SIGNAL_RE = /https?:\/\/|paseo:\/\/|file:\/\/|\]\(/i;
// Consume fenced and inline code first so example links stay literal.
const MARKDOWN_LINK_RE = /^`{3,}[^\n]*\n[\s\S]*?(?:^\s*`{3,}[^\n]*|(?![\s\S]))|~~~[^\n]*\n[\s\S]*?(?:^\s*~~~[^\n]*|(?![\s\S]))|`+[^`\n]+`+|(?<!!)(?<!\\)\[([^\]\n]+)\]\(<?((?:paseo:\/\/agent\/|https?:\/\/|file:\/\/|\/(?!\/))[^)>\s]+)>?(?:\s+"[^"\n]*")?\)/gim;
const BARE_POSIX_PATH_RE = /^\/(?!\/)[^)\s>]+$/;
// Trailing editor line/column or anchor suffix, e.g. :10, :10:5, :10-20, #L10, #L10-L20
const FILE_LINE_SUFFIX_RE = /(?::\d+(?::\d+)?(?:-\d+(?::\d+)?)?|#L\d+(?:-L?\d+)?)$/i;

function isBarePosixPath(url: string): boolean {
  return BARE_POSIX_PATH_RE.test(url);
}

function isFileLinkUrl(url: string): boolean {
  return /^file:/i.test(url) || isBarePosixPath(url);
}

function stripFileLineSuffix(path: string): string {
  const stripped = path.replace(FILE_LINE_SUFFIX_RE, "");
  return stripped.length > 1 ? stripped : path;
}

function hasMarkdownSyntax(text: string): boolean {
  return MARKDOWN_SYNTAX_RE.test(text);
}

const styles = StyleSheet.create({
  statusRowWrap: {
    alignSelf: "center",
    maxWidth: "88%",
    paddingVertical: 3,
  },
  statusPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 11,
    paddingVertical: 4,
    borderRadius: 999,
  },
  statusText: {
    fontSize: 12,
    lineHeight: 17,
    textAlign: "center",
    flexShrink: 1,
  },
  userRow: {
    alignSelf: "flex-end",
    alignItems: "flex-end",
    maxWidth: "78%",
    gap: 4,
  },
  userBubbleRow: {
    flexDirection: "row",
    alignItems: "flex-end",
    gap: 6,
  },
  userBubbleMax: {
    maxWidth: 520,
  },
  userBubble: {
    flexShrink: 1,
    paddingVertical: 10,
    paddingHorizontal: 15,
    borderRadius: 20,
    gap: 8,
  },
  userQuoteBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingLeft: 8,
    paddingRight: 8,
    paddingVertical: 4,
    borderRadius: 8,
    borderLeftWidth: 2.5,
    backgroundColor: "rgba(255,255,255,0.14)",
  },
  userQuoteText: {
    fontSize: 12,
    lineHeight: 16,
    flexShrink: 1,
    opacity: 0.9,
  },
  userText: {
    fontSize: 14.5,
    lineHeight: 21,
  },
  assistantPlainText: {
    fontSize: 14.5,
    lineHeight: 22,
  },
  userImagesGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  userImageThumbSingle: {
    width: 176,
    height: 124,
    borderRadius: 12,
  },
  userImageThumbMulti: {
    width: 78,
    height: 78,
    borderRadius: 10,
  },
  userImageFallbackChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 10,
  },
  userImageFallbackText: {
    fontSize: 11,
    fontWeight: "600",
  },
  userMetaCaption: {
    fontSize: 11,
    paddingRight: 4,
  },
  assistantOuter: {
    alignSelf: "flex-start",
    maxWidth: "82%",
    gap: 6,
  },
  assistantBubbleMax: {
    maxWidth: 560,
  },
  assistantBubbleRow: {
    flexDirection: "row",
    alignItems: "flex-end",
    gap: 6,
  },
  assistantBubble: {
    flexShrink: 1,
    paddingVertical: 11,
    paddingHorizontal: 15,
    borderRadius: 20,
    gap: 8,
  },
  linksWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 12,
    paddingTop: 2,
  },
  inlineLinkRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    paddingVertical: 2,
  },
  inlineLinkText: {
    fontSize: 13,
    lineHeight: 19,
    textDecorationLine: "underline",
  },
  sessionJumpText: {
    fontSize: 12,
    lineHeight: 17,
    fontWeight: "500",
    textDecorationLine: "underline",
  },
  bubbleActionsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    marginBottom: 2,
    flexShrink: 0,
  },
  copyIconBtn: {
    width: 26,
    height: 26,
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
  },
  quickActionsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    paddingLeft: 2,
  },
  quickActionPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 11,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1,
  },
  quickActionText: {
    fontSize: 12,
    fontWeight: "600",
  },
  dotsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingVertical: 4,
    paddingHorizontal: 2,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 999,
  },
});

const WebThinkingDots = memo(function WebThinkingDots({
  color,
}: {
  color: string;
}) {
  const [step, setStep] = useState(0);

  useEffect(() => {
    const timer = setInterval(() => {
      setStep((s) => (s + 1) % 3);
    }, 360);
    return () => clearInterval(timer);
  }, []);

  return (
    <View style={styles.dotsRow}>
      <View
        style={[
          styles.dot,
          { backgroundColor: color, opacity: step === 0 ? 0.9 : 0.32 },
        ]}
      />
      <View
        style={[
          styles.dot,
          { backgroundColor: color, opacity: step === 1 ? 0.9 : 0.32 },
        ]}
      />
      <View
        style={[
          styles.dot,
          { backgroundColor: color, opacity: step === 2 ? 0.9 : 0.32 },
        ]}
      />
    </View>
  );
});

const NativeThinkingDots = memo(function NativeThinkingDots({
  color,
}: {
  color: string;
}) {
  const anim = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    const loop = Animated.loop(
      Animated.timing(anim, {
        toValue: 3,
        duration: 1200,
        easing: Easing.linear,
        useNativeDriver: true,
      }),
    );
    loop.start();
    return () => loop.stop();
  }, [anim]);

  const op1 = anim.interpolate({
    inputRange: [0, 0.5, 1.5, 3],
    outputRange: [0.3, 0.95, 0.35, 0.3],
  });
  const op2 = anim.interpolate({
    inputRange: [0, 1, 1.5, 2.5, 3],
    outputRange: [0.3, 0.35, 0.95, 0.35, 0.3],
  });
  const op3 = anim.interpolate({
    inputRange: [0, 1.8, 2.4, 3],
    outputRange: [0.3, 0.35, 0.95, 0.3],
  });

  return (
    <View style={styles.dotsRow}>
      <Animated.View style={[styles.dot, { backgroundColor: color, opacity: op1 }]} />
      <Animated.View style={[styles.dot, { backgroundColor: color, opacity: op2 }]} />
      <Animated.View style={[styles.dot, { backgroundColor: color, opacity: op3 }]} />
    </View>
  );
});

export const ThinkingDots = memo(function ThinkingDots({
  color,
}: {
  color: string;
}) {
  if (Platform.OS === "web") {
    return <WebThinkingDots color={color} />;
  }
  return <NativeThinkingDots color={color} />;
});

function extractSupplementalLinks(
  text: string,
  explicitLinks: readonly ChatInlineLink[],
): ChatInlineLink[] {
  const extras: ChatInlineLink[] = [];
  const seenKeys = new Set<string>();

  for (const [, label, rawUrl] of text.matchAll(MARKDOWN_LINK_RE)) {
    if (!rawUrl) continue;
    const isFile = isFileLinkUrl(rawUrl);
    const kind: ChatInlineLink["kind"] = isFile
      ? "file"
      : rawUrl.startsWith("paseo://agent/")
        ? "agent"
        : "external";
    const dedupKey = isFile ? `file:${fileLinkPath(rawUrl)}` : rawUrl;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);
    const url = isBarePosixPath(rawUrl) ? `file://${fileLinkPath(rawUrl)}` : rawUrl;
    if (Platform.OS !== "web" || kind === "file") {
      extras.push({ label: label.trim(), url, kind });
    }
  }

  for (const lnk of explicitLinks) {
    const rawUrl = lnk.url.trim();
    if (!rawUrl) continue;
    const isFile = lnk.kind === "file" || isFileLinkUrl(rawUrl);
    const dedupKey = isFile ? `file:${fileLinkPath(rawUrl)}` : rawUrl;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);
    extras.push(
      isFile && isBarePosixPath(rawUrl)
        ? { ...lnk, url: `file://${fileLinkPath(rawUrl)}`, kind: "file" }
        : lnk,
    );
  }

  return extras;
}

function renderableMarkdown(text: string): string {
  return text.replace(MARKDOWN_LINK_RE, (link, label?: string, url?: string) =>
    label && url && isFileLinkUrl(url) ? label : link,
  );
}

function fileLinkPath(url: string): string {
  const trimmed = url.trim();
  if (isBarePosixPath(trimmed)) {
    const clean = stripFileLineSuffix(trimmed);
    try {
      return decodeURIComponent(clean);
    } catch {
      return clean;
    }
  }
  if (!/^file:\/\//i.test(trimmed)) return stripFileLineSuffix(trimmed);
  const path = trimmed.replace(/^file:\/\/localhost\//i, "file:///").slice("file://".length);
  const localPath = /^\/[a-z]:\//i.test(path) ? path.slice(1) : path;
  const hostPath = localPath.startsWith("/") || /^[a-z]:\//i.test(localPath)
    ? localPath
    : `//${localPath}`;
  const clean = stripFileLineSuffix(hostPath);
  try {
    return decodeURIComponent(clean);
  } catch {
    return clean;
  }
}

function ImagePreview({ image, index, single, theme, t }: {
  image: ChatMessageImage;
  index: number;
  single: boolean;
  theme: PluginTheme;
  t: TranslateFn;
}) {
  const [failedUri, setFailedUri] = useState<string>();
  const name = image.name || t("bubbleImageLabel", { index });
  if (image.previewUri && image.previewUri !== failedUri) {
    return (
      <Image
        source={{ uri: image.previewUri }}
        accessibilityLabel={name}
        onError={() => setFailedUri(image.previewUri)}
        style={single ? styles.userImageThumbSingle : styles.userImageThumbMulti}
        resizeMode="cover"
      />
    );
  }
  return (
    <View style={[styles.userImageFallbackChip, { backgroundColor: theme.colors.surface0 }]}>
      <Icon name="Image" size={12} color={theme.colors.accent} />
      <Text style={[styles.userImageFallbackText, { color: theme.colors.foreground }]}>
        {t("bubbleImageUnavailable", { name })}
      </Text>
    </View>
  );
}

export interface BubbleContextMenuAnchor {
  pageX?: number;
  pageY?: number;
  isRightClick?: boolean;
}

export interface ChatBubbleProps {
  message: ChatMessage;
  quotedMessage?: ChatMessage;
  butlerName?: string;
  highlighted?: boolean;
  isLastInGroup: boolean;
  isPendingAck: boolean;
  theme: PluginTheme;
  t: TranslateFn;
  onOpenAgent: (agentId: string) => void;
  onQuote?: (message: ChatMessage) => void;
  onJumpToMessage?: (messageId: string) => void;
  onOpenContextMenu?: (message: ChatMessage, anchor: BubbleContextMenuAnchor) => void;
}

export const ChatBubble = memo(function ChatBubble({
  message,
  quotedMessage,
  butlerName,
  highlighted = false,
  isLastInGroup,
  isPendingAck,
  theme,
  t,
  onOpenAgent,
  onQuote,
  onJumpToMessage,
  onOpenContextMenu,
}: ChatBubbleProps) {
  const toast = useToast();
  const bubbleContainerRef = useRef<View>(null);

  const [hovered, setHovered] = useState(false);

  const isDark = useMemo(
    () => isDarkSurfaceColor(theme.colors.surface0),
    [theme.colors.surface0],
  );

  const isQuietRow = message.role === "system" ||
    message.kind === "memory_update" || message.kind === "status_note";

  const shouldBindWebAnchorCapture = useMemo(
    () =>
      Platform.OS === "web" &&
      message.role === "assistant" &&
      INLINE_LINK_SIGNAL_RE.test(message.text),
    [message.role, message.text],
  );

  const handleNavigateUrl = useCallback(
    (rawUrl: string, kind?: ChatInlineLink["kind"]) => {
      const url = rawUrl.trim();
      if (!url) return;
      if (kind === "file" || isFileLinkUrl(url)) {
        void copyText(fileLinkPath(url))
          .then(() => toast.show(t("bubbleFilePathCopied"), { variant: "success" }))
          .catch(() => toast.error(t("bubbleFilePathCopyFailed")));
        return;
      }
      if (url.startsWith("paseo://agent/")) {
        const rawId = url.slice("paseo://agent/".length).trim();
        const agentId = rawId ? decodeURIComponent(rawId) : "";
        if (agentId) onOpenAgent(agentId);
        return;
      }
      if (kind === "agent" && !url.includes("://")) {
        onOpenAgent(url);
        return;
      }
      if (/^https?:\/\//i.test(url)) {
        void openExternalUrl(url).catch((err) => {
          toast.error(err instanceof Error ? err.message : String(err));
        });
      }
    },
    [onOpenAgent, t, toast],
  );

  // Only bind Web DOM click capture when the bubble actually contains link syntax
  useEffect(() => {
    if (!shouldBindWebAnchorCapture) return;
    const el = bubbleContainerRef.current as unknown as WebContainerLike | null;
    if (!el || typeof el.addEventListener !== "function") return;

    const onClickCapture = (ev: WebClickEventLike) => {
      const anchor = ev.target?.closest?.("a");
      if (!anchor) return;
      const href = (anchor.getAttribute?.("href") ?? anchor.href ?? "").trim();
      if (!href) return;
      if (
        href.startsWith("paseo://agent/") ||
        /^(?:https?|file):\/\//i.test(href) ||
        isBarePosixPath(href)
      ) {
        ev.preventDefault?.();
        ev.stopPropagation?.();
        handleNavigateUrl(href);
      }
    };

    el.addEventListener("click", onClickCapture, true);
    return () => {
      el.removeEventListener?.("click", onClickCapture, true);
    };
  }, [handleNavigateUrl, isQuietRow, shouldBindWebAnchorCapture]);

  const handleCopy = useCallback(() => {
    void copyText(message.text)
      .then(() => {
        toast.show(t("copiedToast"), { variant: "success" });
      })
      .catch(() => undefined);
  }, [t, toast, message.text]);

  const handleQuote = useCallback(() => {
    onQuote?.(message);
  }, [message, onQuote]);

  const handleLongPress = useCallback(
    (e: GestureResponderEvent) => {
      if (Platform.OS === "web" || !onOpenContextMenu) return;
      onOpenContextMenu(message, {
        pageX: e.nativeEvent?.pageX,
        pageY: e.nativeEvent?.pageY,
        isRightClick: false,
      });
    },
    [message, onOpenContextMenu],
  );

  const handleContextMenu = useCallback(
    (ev: {
      preventDefault?(): void;
      stopPropagation?(): void;
      clientX?: number;
      clientY?: number;
      nativeEvent?: { clientX?: number; clientY?: number };
    }) => {
      if (Platform.OS !== "web" || !onOpenContextMenu) return;
      if (hasWebTextSelection()) return;
      ev.preventDefault?.();
      ev.stopPropagation?.();
      onOpenContextMenu(message, {
        pageX: ev.clientX ?? ev.nativeEvent?.clientX,
        pageY: ev.clientY ?? ev.nativeEvent?.clientY,
        isRightClick: true,
      });
    },
    [message, onOpenContextMenu],
  );

  const supplementalLinks = useMemo(
    () =>
      message.role === "assistant"
        ? extractSupplementalLinks(isQuietRow ? "" : message.text, message.links ?? [])
        : [],
    [isQuietRow, message.links, message.role, message.text],
  );

  const cleanAgentId =
    message.role === "assistant" ? (message.agentId?.trim() ?? "") : "";
  const isAckOrThinking =
    message.kind === "ack" || message.status === "thinking";
  const targetAgentUri = cleanAgentId ? `paseo://agent/${cleanAgentId}` : "";
  const alreadyLinkedInSupplemental = Boolean(
    cleanAgentId &&
      supplementalLinks.some((lnk) => {
        const u = lnk.url.trim();
        return u === targetAgentUri || (lnk.kind === "agent" && u === cleanAgentId);
      }),
  );
  const alreadyLinkedInlineOnWeb = Boolean(
    Platform.OS === "web" &&
      targetAgentUri &&
      [...message.text.matchAll(MARKDOWN_LINK_RE)].some((match) => match[2] === targetAgentUri),
  );
  const needsSessionJumpFallback = message.kind === "proactive";
  const showDirectSessionLink = Boolean(
    cleanAgentId &&
      !isAckOrThinking &&
      needsSessionJumpFallback &&
      !alreadyLinkedInSupplemental &&
      !alreadyLinkedInlineOnWeb,
  );

  // 1. Quiet system / memory update / status note row
  if (isQuietRow) {
    const iconName = message.kind === "memory_update" ? "Sparkles" : "Check";
    const progressLink = message.kind === "status_note"
      ? supplementalLinks.find((link) => link.kind === "agent")
      : undefined;
    return (
      <View style={styles.statusRowWrap}>
        <View style={[styles.statusPill, { backgroundColor: theme.colors.surface1 }]}>
          <Icon name={iconName} size={11} color={theme.colors.foregroundMuted} />
          <Text style={[styles.statusText, { color: theme.colors.foregroundMuted }]}>
            {message.text}
          </Text>
        </View>
        {progressLink ? (
          <Pressable
            accessibilityRole="link"
            onPress={() => handleNavigateUrl(progressLink.url, progressLink.kind)}
            style={styles.inlineLinkRow}
          >
            <Text style={[styles.sessionJumpText, { color: theme.colors.accent }]}>
              {progressLink.label}
            </Text>
            <Icon name="ArrowUpRight" size={12} color={theme.colors.accent} />
          </Pressable>
        ) : null}
      </View>
    );
  }

  // 2. Right-aligned User Bubble (Dot vibrant blue capsule)
  if (message.role === "user") {
    const images = message.images ?? [];
    const hideFallbackImageText =
      images.length > 0 && /^\[附\s*\d+\s*张图片\]$/.test(message.text.trim());
    const showUserActions = Platform.OS === "web" && hovered && Boolean(onQuote);
    const quoteSender = quotedMessage
      ? quotedMessage.role === "user"
        ? t("quoteSenderYou")
        : butlerName || "Paseo Bot"
      : "";
    const quoteSnippet = quotedMessage
      ? formatQuoteSnippet(quotedMessage.text, 44)
      : "";

    return (
      <View
        style={[styles.userRow, styles.userBubbleMax]}
        // @ts-expect-error React Native Web supports pointer hover and contextmenu events
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onContextMenu={handleContextMenu}
      >
        <View style={styles.userBubbleRow}>
          {showUserActions ? (
            <View style={styles.bubbleActionsRow}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("bubbleQuoteA11y")}
                onPress={handleQuote}
                style={[styles.copyIconBtn, { backgroundColor: theme.colors.surface1 }]}
              >
                <Icon name="Reply" size={12} color={theme.colors.foregroundMuted} />
              </Pressable>
            </View>
          ) : null}

          <Pressable
            delayLongPress={350}
            onLongPress={handleLongPress}
            style={[
              styles.userBubble,
              {
                backgroundColor: theme.colors.accent,
                borderBottomRightRadius: isLastInGroup ? 6 : 20,
                borderWidth: highlighted ? 2 : 0,
                borderColor: highlighted ? theme.colors.foreground : "transparent",
              },
            ]}
          >
            {message.replyToMessageId ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("quoteJumpA11y")}
                onPress={() => onJumpToMessage?.(message.replyToMessageId!)}
                style={[
                  styles.userQuoteBar,
                  { borderLeftColor: theme.colors.accentForeground },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[styles.userQuoteText, { color: theme.colors.accentForeground }]}
                >
                  {quotedMessage
                    ? `${quoteSender} · ${quoteSnippet || t("quoteEarlierMessage")}`
                    : t("quoteEarlierMessage")}
                </Text>
              </Pressable>
            ) : null}

            {images.length > 0 ? (
              <View style={styles.userImagesGrid}>
                {images.map((img, idx) => (
                  <ImagePreview
                    key={idx}
                    image={img}
                    index={idx + 1}
                    single={images.length === 1}
                    theme={theme}
                    t={t}
                  />
                ))}
              </View>
            ) : null}

            {!hideFallbackImageText && message.text.trim().length > 0 ? (
              <Text
                selectable={Platform.OS === "web"}
                style={[styles.userText, { color: theme.colors.accentForeground }]}
              >
                {message.text}
              </Text>
            ) : null}
          </Pressable>
        </View>

        {message.status === "sending" ? (
          <Text style={[styles.userMetaCaption, { color: theme.colors.foregroundMuted }]}>
            {t("bubbleSending")}
          </Text>
        ) : message.status === "error" ? (
          <Text style={[styles.userMetaCaption, { color: theme.colors.statusDanger }]}>
            {t("bubbleSendError")}
          </Text>
        ) : null}
      </View>
    );
  }

  // 3. Left-aligned Butler Bubble (fast plain-text path when no Markdown syntax)
  const bubbleBg = isDark ? theme.colors.surface2 : theme.colors.surface1;
  const needsSubtleBorder = bubbleBg === theme.colors.surface0;
  const showThinkingDots =
    message.status === "thinking" && (message.kind !== "ack" || isPendingAck);
  const showActionsAffordance = Platform.OS === "web" && hovered;
  const trimmedText = message.text.trim();

  return (
    <View
      style={[styles.assistantOuter, styles.assistantBubbleMax]}
      // @ts-expect-error React Native Web supports pointer hover and contextmenu events
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onContextMenu={handleContextMenu}
    >
      <View style={styles.assistantBubbleRow}>
        <Pressable
          ref={bubbleContainerRef}
          delayLongPress={350}
          onLongPress={handleLongPress}
          style={[
            styles.assistantBubble,
            {
              backgroundColor: bubbleBg,
              borderBottomLeftRadius: isLastInGroup ? 6 : 20,
              borderWidth: highlighted ? 1.5 : needsSubtleBorder ? 1 : 0,
              borderColor: highlighted ? theme.colors.accent : theme.colors.border,
            },
          ]}
        >
          {trimmedText.length > 0 ? (
            hasMarkdownSyntax(message.text) ? (
              <Markdown>{renderableMarkdown(message.text)}</Markdown>
            ) : (
              <Text
                selectable={Platform.OS === "web"}
                style={[
                  styles.assistantPlainText,
                  { color: theme.colors.foreground },
                ]}
              >
                {message.text}
              </Text>
            )
          ) : null}

          {supplementalLinks.length > 0 ? (
            <View style={styles.linksWrap}>
              {supplementalLinks.map((lnk) => {
                const isAgentLink =
                  lnk.kind === "agent" || lnk.url.trim().startsWith("paseo://agent/");
                const linkColor = isAgentLink
                  ? theme.colors.accent
                  : theme.colors.foreground;
                return (
                  <Pressable
                    key={`${lnk.url}_${lnk.label}`}
                    accessibilityRole="link"
                    onPress={() => handleNavigateUrl(lnk.url, lnk.kind)}
                    style={styles.inlineLinkRow}
                  >
                    <Text
                      style={[
                        isAgentLink ? styles.sessionJumpText : styles.inlineLinkText,
                        { color: linkColor },
                      ]}
                    >
                      {lnk.label}
                    </Text>
                    {isAgentLink ? (
                      <Icon name="ArrowUpRight" size={12} color={linkColor} />
                    ) : null}
                  </Pressable>
                );
              })}
            </View>
          ) : null}

          {showDirectSessionLink ? (
            <Pressable
              accessibilityRole="link"
              onPress={() => onOpenAgent(cleanAgentId)}
              style={styles.inlineLinkRow}
            >
              <Text style={[styles.sessionJumpText, { color: theme.colors.accent }]}>
                {t("bubbleOpenSession")}
              </Text>
              <Icon name="ArrowUpRight" size={12} color={theme.colors.accent} />
            </Pressable>
          ) : null}

          {showThinkingDots ? (
            <ThinkingDots color={theme.colors.foregroundMuted} />
          ) : null}
        </Pressable>

        {showActionsAffordance && (trimmedText.length > 0 || Boolean(onQuote)) ? (
          <View style={styles.bubbleActionsRow}>
            {onQuote ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("bubbleQuoteA11y")}
                onPress={handleQuote}
                style={[styles.copyIconBtn, { backgroundColor: theme.colors.surface1 }]}
              >
                <Icon name="Reply" size={12} color={theme.colors.foregroundMuted} />
              </Pressable>
            ) : null}
            {trimmedText.length > 0 ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("bubbleCopyA11y")}
                onPress={handleCopy}
                style={[styles.copyIconBtn, { backgroundColor: theme.colors.surface1 }]}
              >
                <Icon name="Copy" size={12} color={theme.colors.foregroundMuted} />
              </Pressable>
            ) : null}
          </View>
        ) : null}
      </View>
    </View>
  );
});
