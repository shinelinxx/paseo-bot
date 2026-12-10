import { useRpc, useTranslation, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Image,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type TextInput as NativeTextInput,
  type ViewStyle,
} from "react-native";
import {
  MAX_ATTACHED_IMAGES,
  sendChatMessageRpc,
  type CatalogProvider,
  type KnownWorkspace,
} from "../shared/contracts";
import { resolveModelLabel, type TranslateFn } from "./ConsoleModals";
import { formatQuoteSnippet, isChatEnterSubmitKey, shortenPathForDisplay } from "./helpers";
import { messages } from "./i18n";
import {
  appendWishDraftImages,
  beginPendingChatSend,
  clearPinnedProject,
  clearReplyTarget,
  clearWishDraftImages,
  confirmOptimisticChatMessage,
  consumeComposerFocusPending,
  getActivePinnedProject,
  getWishDraft,
  optimisticAddChatMessage,
  removeWishDraftImage,
  rollbackOptimisticChatMessage,
  setDeepThinkEnabled,
  setPinnedProject,
  setReplyTarget,
  setSelectedConsoleProvider,
  setWishDraft,
  setWishDraftImages,
  touchPinnedProjectActivity,
  useBotSelector,
  useComposerFocusSeq,
  useDeepThinkEnabled,
  usePinnedProject,
  useReplyTarget,
  useSelectedConsoleProvider,
  useWishDraft,
  useWishDraftImages,
} from "./store";
import {
  ensureComposerFocusResetStyle,
  focusWebComposerInput,
  isWebImageInputSupported,
  isWebSpeechRecognitionSupported,
  mountWebImagePasteTarget,
  pickWebImages,
  prepareWebComposerInput,
  startWebSpeechDictation,
  syncWebTextareaHeight,
  type ImageInputErrorReason,
  type PastedImageItem,
  type SpeechDictationError,
  type SpeechDictationHandle,
} from "./web";

type PluginTheme = PluginScreenProps["theme"];

const MIN_INPUT_HEIGHT = 52;
const MAX_INPUT_HEIGHT = 172;

const styles = StyleSheet.create({
  outerWrap: {
    flexShrink: 0,
    width: "100%",
    paddingHorizontal: 14,
    paddingTop: 6,
    paddingBottom: Platform.OS === "ios" ? 10 : 12,
    alignItems: "center",
    zIndex: 20,
  },
  maxContainer: {
    position: "relative",
    width: "100%",
    maxWidth: 680,
    gap: 8,
  },
  menuBackdrop: {
    position: "absolute",
    top: -2000,
    left: -2000,
    right: -2000,
    bottom: -2000,
  },
  plusPopover: {
    position: "absolute",
    bottom: "100%",
    left: 0,
    marginBottom: 8,
    width: 268,
    zIndex: 30,
    borderRadius: 18,
    borderWidth: 1,
    padding: 6,
    gap: 2,
    shadowColor: "#000",
    shadowOpacity: 0.14,
    shadowRadius: 14,
    shadowOffset: { width: 0, height: 6 },
    elevation: 6,
  },
  menuItem: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    paddingHorizontal: 11,
    paddingVertical: 9,
    borderRadius: 12,
  },
  menuItemLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 9,
    flex: 1,
  },
  menuItemTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  menuItemSub: {
    fontSize: 11,
  },
  menuDivider: {
    height: StyleSheet.hairlineWidth,
    marginVertical: 3,
    marginHorizontal: 8,
  },
  modePillsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 6,
  },
  modePill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: 1,
  },
  modePillText: {
    fontSize: 11.5,
    fontWeight: "600",
  },
  quotePreviewBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 12,
    borderWidth: 1,
  },
  quotePreviewLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    flex: 1,
    minWidth: 0,
  },
  quotePreviewAccent: {
    width: 2.5,
    height: 14,
    borderRadius: 999,
    flexShrink: 0,
  },
  quotePreviewText: {
    fontSize: 12,
    lineHeight: 16,
    flex: 1,
  },
  quoteCloseBtn: {
    width: 22,
    height: 22,
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  mentionPopover: {
    position: "absolute",
    bottom: "100%",
    left: 0,
    right: 0,
    marginBottom: 8,
    zIndex: 40,
    borderRadius: 16,
    borderWidth: 1,
    overflow: "hidden",
    shadowColor: "#000",
    shadowOpacity: 0.14,
    shadowRadius: 14,
    shadowOffset: { width: 0, height: 6 },
    elevation: 8,
  },
  mentionHeader: {
    fontSize: 11,
    fontWeight: "600",
    paddingHorizontal: 14,
    paddingTop: 8,
    paddingBottom: 5,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  mentionListContent: {
    padding: 5,
    gap: 2,
  },
  mentionItem: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 10,
  },
  mentionItemCompact: {
    minHeight: 38,
    paddingVertical: 8,
  },
  mentionItemTextWrap: {
    flex: 1,
    minWidth: 0,
  },
  mentionItemTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  mentionItemPath: {
    fontSize: 11,
  },
  mentionTag: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 999,
    flexShrink: 0,
  },
  mentionTagText: {
    fontSize: 10,
    fontWeight: "600",
  },
  mentionEmpty: {
    fontSize: 12,
    paddingHorizontal: 10,
    paddingVertical: 10,
  },
  leftActionsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
  },
  rightActionsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  capsuleShell: {
    borderRadius: 20,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingTop: 8,
    paddingBottom: 8,
    gap: 4,
    shadowColor: "#000",
    shadowOpacity: 0.08,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
    elevation: 3,
  },
  imageStripRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 6,
    paddingTop: 4,
  },
  thumbWrap: {
    position: "relative",
    width: 52,
    height: 52,
  },
  thumbImg: {
    width: 52,
    height: 52,
    borderRadius: 10,
    borderWidth: 1,
  },
  thumbRemoveBtn: {
    position: "absolute",
    top: -5,
    right: -5,
    width: 18,
    height: 18,
    borderRadius: 999,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  dropBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  dropBannerText: {
    fontSize: 12,
    fontWeight: "600",
  },
  inputWrap: {
    width: "100%",
  },
  actionRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  circleIconBtn: {
    width: 32,
    height: 32,
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
  },
  textInput: {
    width: "100%",
    minHeight: MIN_INPUT_HEIGHT,
    maxHeight: MAX_INPUT_HEIGHT,
    fontSize: 15,
    lineHeight: 22,
    paddingTop: 4,
    paddingBottom: 4,
    paddingHorizontal: 4,
    margin: 0,
    borderWidth: 0,
    backgroundColor: "transparent",
  },
});

function formatImageError(reason: ImageInputErrorReason, t: TranslateFn): string {
  if (reason === "too_large") return t("imageTooLargeToast");
  if (reason === "unsupported") return t("imageUnsupportedToast");
  return t("imageReadFailedToast");
}

function joinDictationText(base: string, spoken: string): string {
  const cleanSpoken = spoken.trim();
  if (!cleanSpoken) return base;
  if (!base.trim()) return cleanSpoken;
  const needsSpace =
    !/\s$/.test(base) &&
    /[A-Za-z0-9]$/.test(base) &&
    /^[A-Za-z0-9]/.test(cleanSpoken);
  return needsSpace ? `${base} ${cleanSpoken}` : `${base}${cleanSpoken}`;
}

export interface ChatComposerProps {
  theme: PluginTheme;
  butlerName: string;
  modelProviders: readonly CatalogProvider[];
  captureGlobalPaste: boolean;
  t: TranslateFn;
  onOpenModelPicker: () => void;
}

export const ChatComposer = memo(function ChatComposer({
  theme,
  butlerName,
  modelProviders,
  captureGlobalPaste,
  t,
  onOpenModelPicker,
}: ChatComposerProps) {
  const toast = useToast();
  const { locale } = useTranslation(messages);
  const sendChatMessage = useRpc(sendChatMessageRpc);
  const { width: windowWidth } = useWindowDimensions();
  const isCompactViewport = Platform.OS !== "web" || windowWidth < 640;

  const draftText = useWishDraft();
  const draftImages = useWishDraftImages();
  const deepThinkEnabled = useDeepThinkEnabled();
  const selectedProvider = useSelectedConsoleProvider();
  const replyTarget = useReplyTarget();
  const pinnedProject = usePinnedProject();
  const focusSeq = useComposerFocusSeq();
  const webImagesSupported = useMemo(() => isWebImageInputSupported(), []);
  const webSpeechSupported = useMemo(() => isWebSpeechRecognitionSupported(), []);

  const { latestProactiveMsgId, knownWorkspaces } = useBotSelector((s) => {
    const msgs = s.messages ?? [];
    const last = msgs[msgs.length - 1];
    const latestProactive =
      last && last.role === "assistant" && (last.kind === "proactive" || last.triggerId)
        ? last.id
        : undefined;
    return {
      latestProactiveMsgId: latestProactive,
      knownWorkspaces: s.knownWorkspaces ?? [],
    };
  });

  const [menuOpen, setMenuOpen] = useState(false);
  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionSource, setMentionSource] = useState<"typing" | "button">("button");
  const [mentionQuery, setMentionQuery] = useState("");
  const [mentionActiveIdx, setMentionActiveIdx] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [isFocused, setIsFocused] = useState(false);
  const [dictating, setDictating] = useState(false);
  const [dictationPulseOn, setDictationPulseOn] = useState(true);
  const [inputHeight, setInputHeight] = useState(MIN_INPUT_HEIGHT);
  const capsuleRef = useRef<View>(null);
  const inputRef = useRef<NativeTextInput>(null);
  const prevRowWidthRef = useRef<number>(0);
  const dictationRef = useRef<SpeechDictationHandle | null>(null);
  const dictationBaseRef = useRef<string>("");

  useEffect(() => {
    if (!dictating) {
      setDictationPulseOn(true);
      return;
    }
    const timer = setInterval(() => {
      setDictationPulseOn((v) => !v);
    }, 520);
    return () => clearInterval(timer);
  }, [dictating]);

  useEffect(() => () => {
    dictationRef.current?.abort();
    dictationRef.current = null;
  }, []);

  const filteredWorkspaces = useMemo<KnownWorkspace[]>(() => {
    const sorted = [...knownWorkspaces].sort((a, b) => {
      const aCoord = a.hasCoordinator ? 1 : 0;
      const bCoord = b.hasCoordinator ? 1 : 0;
      if (aCoord !== bCoord) return bCoord - aCoord;
      return a.label.localeCompare(b.label);
    });
    const q = mentionQuery.trim().toLowerCase();
    if (!q) return sorted;
    return sorted.filter(
      (ws) =>
        ws.label.toLowerCase().includes(q) || ws.cwd.toLowerCase().includes(q),
    );
  }, [knownWorkspaces, mentionQuery]);

  useEffect(() => {
    setMentionActiveIdx((prev) =>
      filteredWorkspaces.length === 0 ? 0 : Math.min(prev, filteredWorkspaces.length - 1),
    );
  }, [filteredWorkspaces.length]);

  const focusInput = useCallback(() => {
    if (Platform.OS === "web") {
      if (!focusWebComposerInput(inputRef.current, capsuleRef.current)) {
        inputRef.current?.focus?.();
      }
    } else {
      inputRef.current?.focus?.();
    }
  }, []);

  useEffect(() => {
    const hasPending = consumeComposerFocusPending();
    if (focusSeq === 0 && !hasPending) return;
    const timer = setTimeout(() => {
      focusInput();
    }, 24);
    return () => clearTimeout(timer);
  }, [focusInput, focusSeq]);

  useEffect(() => {
    if (Platform.OS !== "web") return;
    ensureComposerFocusResetStyle();
    prepareWebComposerInput(inputRef.current, capsuleRef.current);
  }, []);

  useLayoutEffect(() => {
    if (Platform.OS !== "web") {
      if (!draftText) {
        setInputHeight(MIN_INPUT_HEIGHT);
      }
      return;
    }
    const nextH = syncWebTextareaHeight(
      inputRef.current,
      MIN_INPUT_HEIGHT,
      MAX_INPUT_HEIGHT,
      capsuleRef.current,
      draftText,
    );
    setInputHeight((prev) => (prev === nextH ? prev : nextH));
  }, [draftText]);

  const handleImageError = useCallback(
    (reason: ImageInputErrorReason) => {
      toast.show(formatImageError(reason, t), { variant: "warning" });
    },
    [t, toast],
  );

  const handleAppendImages = useCallback(
    (incoming: PastedImageItem[]) => {
      if (incoming.length === 0) return;
      const { truncated } = appendWishDraftImages(incoming, MAX_ATTACHED_IMAGES);
      if (truncated) {
        toast.show(t("imageLimitToast", { max: MAX_ATTACHED_IMAGES }), {
          variant: "warning",
        });
      }
    },
    [t, toast],
  );

  useEffect(() => {
    if (!webImagesSupported) return;
    return mountWebImagePasteTarget({
      container: capsuleRef.current,
      captureWindowPaste: captureGlobalPaste,
      onImages: handleAppendImages,
      onError: handleImageError,
      onDragActiveChange: setDragging,
    });
  }, [captureGlobalPaste, handleAppendImages, handleImageError, webImagesSupported]);

  const handlePickImages = useCallback(async () => {
    setMenuOpen(false);
    const picked = await pickWebImages(handleImageError);
    handleAppendImages(picked);
  }, [handleAppendImages, handleImageError]);

  const handleSelectProject = useCallback(
    (ws: KnownWorkspace) => {
      setPinnedProject({ cwd: ws.cwd, label: ws.label });
      if (mentionSource === "typing") {
        const stripped = draftText.replace(/(^|\s)@[^\s@]*$/, "$1");
        setWishDraft(stripped);
        if (!stripped) {
          setInputHeight(MIN_INPUT_HEIGHT);
        }
      }
      setMentionOpen(false);
      setMentionQuery("");
      setMentionActiveIdx(0);
      setTimeout(() => focusInput(), 16);
    },
    [draftText, focusInput, mentionSource],
  );

  const handleToggleProjectPicker = useCallback(() => {
    setMenuOpen(false);
    setMentionOpen((prev) => {
      const next = !prev;
      if (next) {
        setMentionSource("button");
        setMentionQuery("");
        setMentionActiveIdx(0);
      }
      return next;
    });
  }, []);

  const handleToggleDictation = useCallback(() => {
    if (dictationRef.current) {
      dictationRef.current.stop();
      dictationRef.current = null;
      setDictating(false);
      return;
    }

    dictationBaseRef.current = getWishDraft();
    const lang = locale.toLowerCase().startsWith("zh") ? "zh-CN" : "en-US";
    const handle = startWebSpeechDictation({
      lang,
      onTranscript: (finalText, interimText) => {
        const next = joinDictationText(
          dictationBaseRef.current,
          `${finalText}${interimText}`,
        );
        setWishDraft(next);
      },
      onEnd: () => {
        dictationRef.current = null;
        setDictating(false);
      },
      onError: (reason: SpeechDictationError) => {
        dictationRef.current = null;
        setDictating(false);
        if (reason === "permission_denied") {
          toast.show(t("voiceDictationDeniedToast"), { variant: "warning" });
        } else if (reason === "no_mic") {
          toast.show(t("voiceDictationNoMicToast"), { variant: "warning" });
        } else if (reason === "no_speech") {
          // Quietly finish when no speech was detected
        } else {
          toast.error(t("voiceDictationErrorToast"));
        }
      },
    });
    if (handle) {
      dictationRef.current = handle;
      setDictating(true);
      focusInput();
    }
  }, [focusInput, locale, t, toast]);

  const dispatchMessage = useCallback(
    async (overrideText?: string) => {
      const isQuickPrompt = typeof overrideText === "string";
      if (!isQuickPrompt && dictationRef.current) {
        dictationRef.current.abort();
        dictationRef.current = null;
        setDictating(false);
      }
      const clean = (isQuickPrompt ? overrideText : draftText).trim();
      const imagesSnapshot = isQuickPrompt ? [] : [...draftImages];
      if (!clean && imagesSnapshot.length === 0) return;

      const explicitReply = isQuickPrompt ? null : replyTarget;
      const activePinned = isQuickPrompt ? null : getActivePinnedProject();

      setMenuOpen(false);
      setMentionOpen(false);
      if (!isQuickPrompt) {
        setWishDraft("");
        clearWishDraftImages();
        clearReplyTarget();
        setInputHeight(MIN_INPUT_HEIGHT);
      }

      const previewImages = imagesSnapshot.map((img) => ({
        mimeType: img.mimeType,
        name: img.name,
        previewUri: img.previewUri,
      }));
      const rpcImages =
        imagesSnapshot.length > 0
          ? imagesSnapshot.map(({ data, mimeType, name }) => ({
              data,
              mimeType,
              ...(name ? { name } : {}),
            }))
          : undefined;

      const replyToId = explicitReply?.id ?? latestProactiveMsgId;
      const optimisticId = optimisticAddChatMessage(clean, previewImages, replyToId);
      const finishSending = beginPendingChatSend();
      if (activePinned) {
        touchPinnedProjectActivity();
      }

      try {
        const res = await sendChatMessage({
          text: clean,
          images: rpcImages,
          replyToMessageId: replyToId,
          pinnedProjectCwd: activePinned?.cwd,
          forceTier: deepThinkEnabled ? "L3" : undefined,
          providerOverride: selectedProvider || undefined,
        });
        confirmOptimisticChatMessage(optimisticId, res.userMessageId);
      } catch (err) {
        rollbackOptimisticChatMessage(optimisticId);
        if (!isQuickPrompt) {
          setWishDraft(clean);
          if (imagesSnapshot.length > 0) {
            setWishDraftImages(imagesSnapshot);
          }
          if (explicitReply) {
            setReplyTarget(explicitReply);
          }
        }
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        finishSending();
      }
    },
    [
      deepThinkEnabled,
      draftImages,
      draftText,
      latestProactiveMsgId,
      replyTarget,
      selectedProvider,
      sendChatMessage,
      toast,
    ],
  );

  const canSend = draftText.trim().length > 0 || draftImages.length > 0;
  const manualModelReadable = useMemo(
    () => (selectedProvider ? resolveModelLabel(selectedProvider, modelProviders) : ""),
    [modelProviders, selectedProvider],
  );

  return (
    <View
      style={[
        styles.outerWrap,
        { backgroundColor: theme.colors.surface0 },
      ]}
    >
      {menuOpen || mentionOpen ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            setMenuOpen(false);
            setMentionOpen(false);
          }}
          style={[
            styles.menuBackdrop,
            Platform.OS === "web"
              ? ({ position: "fixed" } as unknown as ViewStyle)
              : null,
          ]}
        />
      ) : null}

      <View style={styles.maxContainer}>
        {menuOpen ? (
          <View
            style={[
              styles.plusPopover,
              {
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
              },
            ]}
          >
            {webImagesSupported ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => void handlePickImages()}
                style={({ pressed }) => [
                  styles.menuItem,
                  { backgroundColor: pressed ? theme.colors.surface2 : "transparent" },
                ]}
              >
                <View style={styles.menuItemLeft}>
                  <Icon name="Image" size={15} color={theme.colors.accent} />
                  <Text style={[styles.menuItemTitle, { color: theme.colors.foreground }]}>
                    {t("chatMenuAddImage")}
                  </Text>
                </View>
              </Pressable>
            ) : null}

            <Pressable
              accessibilityRole="button"
              onPress={() => void dispatchMessage(t("quickPokeMorningWish"))}
              style={({ pressed }) => [
                styles.menuItem,
                { backgroundColor: pressed ? theme.colors.surface2 : "transparent" },
              ]}
            >
              <View style={styles.menuItemLeft}>
                <Icon name="Sun" size={15} color={theme.colors.foreground} />
                <Text style={[styles.menuItemTitle, { color: theme.colors.foreground }]}>
                  {t("quickPokeMorning")}
                </Text>
              </View>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              onPress={() => void dispatchMessage(t("quickPokeInboxWish"))}
              style={({ pressed }) => [
                styles.menuItem,
                { backgroundColor: pressed ? theme.colors.surface2 : "transparent" },
              ]}
            >
              <View style={styles.menuItemLeft}>
                <Icon name="Folder" size={15} color={theme.colors.foreground} />
                <Text style={[styles.menuItemTitle, { color: theme.colors.foreground }]}>
                  {t("quickPokeInbox")}
                </Text>
              </View>
            </Pressable>

            <View
              style={[styles.menuDivider, { backgroundColor: theme.colors.border }]}
            />

            <Pressable
              accessibilityRole="switch"
              accessibilityState={{ checked: deepThinkEnabled }}
              onPress={() => {
                setDeepThinkEnabled(!deepThinkEnabled);
                setMenuOpen(false);
              }}
              style={({ pressed }) => [
                styles.menuItem,
                { backgroundColor: pressed ? theme.colors.surface2 : "transparent" },
              ]}
            >
              <View style={styles.menuItemLeft}>
                <Icon
                  name="Sparkles"
                  size={15}
                  color={
                    deepThinkEnabled ? theme.colors.accent : theme.colors.foregroundMuted
                  }
                />
                <View style={{ flex: 1 }}>
                  <Text style={[styles.menuItemTitle, { color: theme.colors.foreground }]}>
                    {t("chatMenuDeepThink")}
                  </Text>
                  <Text
                    style={[styles.menuItemSub, { color: theme.colors.foregroundMuted }]}
                  >
                    {t("chatMenuDeepThinkDesc")}
                  </Text>
                </View>
              </View>
              {deepThinkEnabled ? (
                <Icon name="Check" size={14} color={theme.colors.accent} />
              ) : null}
            </Pressable>

            <Pressable
              accessibilityRole="button"
              onPress={() => {
                setMenuOpen(false);
                onOpenModelPicker();
              }}
              style={({ pressed }) => [
                styles.menuItem,
                { backgroundColor: pressed ? theme.colors.surface2 : "transparent" },
              ]}
            >
              <View style={styles.menuItemLeft}>
                <Icon name="Cpu" size={15} color={theme.colors.foregroundMuted} />
                <Text style={[styles.menuItemTitle, { color: theme.colors.foreground }]}>
                  {t("chatMenuChooseModel")}
                </Text>
              </View>
              <Icon name="ChevronRight" size={13} color={theme.colors.foregroundMuted} />
            </Pressable>
          </View>
        ) : null}

        {mentionOpen ? (
          <View
            style={[
              styles.mentionPopover,
              {
                maxHeight: isCompactViewport ? 216 : 284,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
              },
            ]}
          >
            <Text
              style={[
                styles.mentionHeader,
                {
                  color: theme.colors.foregroundMuted,
                  borderBottomColor: theme.colors.border,
                },
              ]}
            >
              {t("projectPinPickerTitle")}
            </Text>
            {filteredWorkspaces.length === 0 ? (
              <Text style={[styles.mentionEmpty, { color: theme.colors.foregroundMuted }]}>
                {t("projectPinPickerEmpty")}
              </Text>
            ) : (
              <ScrollView
                keyboardShouldPersistTaps="always"
                nestedScrollEnabled
                showsVerticalScrollIndicator
                style={{ maxHeight: isCompactViewport ? 176 : 240 }}
                contentContainerStyle={styles.mentionListContent}
              >
                {filteredWorkspaces.map((ws, idx) => {
                  const isActive = idx === mentionActiveIdx;
                  const isPinned = pinnedProject?.cwd === ws.cwd;
                  return (
                    <Pressable
                      key={ws.cwd}
                      accessibilityRole="button"
                      onPress={() => handleSelectProject(ws)}
                      style={({ pressed }) => [
                        styles.mentionItem,
                        isCompactViewport && styles.mentionItemCompact,
                        {
                          backgroundColor:
                            pressed || isActive ? theme.colors.surface2 : "transparent",
                        },
                      ]}
                    >
                      <View style={styles.mentionItemTextWrap}>
                        <Text
                          numberOfLines={1}
                          style={[
                            styles.mentionItemTitle,
                            { color: isPinned ? theme.colors.accent : theme.colors.foreground },
                          ]}
                        >
                          {ws.label}
                        </Text>
                        {!isCompactViewport ? (
                          <Text
                            numberOfLines={1}
                            style={[styles.mentionItemPath, { color: theme.colors.foregroundMuted }]}
                          >
                            {shortenPathForDisplay(ws.cwd)}
                          </Text>
                        ) : null}
                      </View>
                      {ws.hasCoordinator ? (
                        <View
                          style={[
                            styles.mentionTag,
                            { backgroundColor: theme.colors.surface0 },
                          ]}
                        >
                          <Text style={[styles.mentionTagText, { color: theme.colors.accent }]}>
                            {t("projectPinCoordinatorTag")}
                          </Text>
                        </View>
                      ) : null}
                      {isPinned ? (
                        <Icon name="Check" size={13} color={theme.colors.accent} />
                      ) : null}
                    </Pressable>
                  );
                })}
              </ScrollView>
            )}
          </View>
        ) : null}

        {pinnedProject || deepThinkEnabled || selectedProvider ? (
          <View style={styles.modePillsRow}>
            {pinnedProject ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("projectPinUnpinA11y", { label: pinnedProject.label })}
                onPress={clearPinnedProject}
                style={[
                  styles.modePill,
                  {
                    borderColor: theme.colors.accent,
                    backgroundColor: theme.colors.surface1,
                  },
                ]}
              >
                <Icon name="AtSign" size={11} color={theme.colors.accent} />
                <Text style={[styles.modePillText, { color: theme.colors.accent }]}>
                  {pinnedProject.label}
                </Text>
                <Icon name="X" size={11} color={theme.colors.accent} />
              </Pressable>
            ) : null}

            {deepThinkEnabled ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => setDeepThinkEnabled(false)}
                style={[
                  styles.modePill,
                  {
                    borderColor: theme.colors.accent,
                    backgroundColor: theme.colors.surface1,
                  },
                ]}
              >
                <Icon name="Sparkles" size={11} color={theme.colors.accent} />
                <Text style={[styles.modePillText, { color: theme.colors.accent }]}>
                  {t("deepThinkBadge")}
                </Text>
                <Icon name="X" size={11} color={theme.colors.accent} />
              </Pressable>
            ) : null}

            {selectedProvider ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => setSelectedConsoleProvider(null)}
                style={[
                  styles.modePill,
                  {
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                  },
                ]}
              >
                <Icon name="Cpu" size={11} color={theme.colors.foregroundMuted} />
                <Text style={[styles.modePillText, { color: theme.colors.foreground }]}>
                  {t("manualModelBadge", {
                    model: manualModelReadable || selectedProvider,
                  })}
                </Text>
                <Icon name="X" size={11} color={theme.colors.foregroundMuted} />
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {replyTarget ? (
          <View
            style={[
              styles.quotePreviewBar,
              {
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
              },
            ]}
          >
            <View style={styles.quotePreviewLeft}>
              <View
                style={[
                  styles.quotePreviewAccent,
                  { backgroundColor: theme.colors.accent },
                ]}
              />
              <Text
                numberOfLines={1}
                style={[styles.quotePreviewText, { color: theme.colors.foregroundMuted }]}
              >
                {t("quoteReplyPreview", {
                  sender:
                    replyTarget.role === "user" ? t("quoteSenderYou") : butlerName,
                  snippet: formatQuoteSnippet(replyTarget.text, 40) || "…",
                })}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("quoteCancelA11y")}
              hitSlop={6}
              onPress={clearReplyTarget}
              style={styles.quoteCloseBtn}
            >
              <Icon name="X" size={13} color={theme.colors.foregroundMuted} />
            </Pressable>
          </View>
        ) : null}

        <View
          ref={capsuleRef}
          style={[
            styles.capsuleShell,
            {
              borderColor: dragging
                ? theme.colors.accent
                : isFocused
                  ? theme.colors.foregroundMuted
                  : theme.colors.border,
              backgroundColor: theme.colors.surface1,
            },
          ]}
        >
          {draftImages.length > 0 ? (
            <View style={styles.imageStripRow}>
              {draftImages.map((img) => (
                <View key={img.id} style={styles.thumbWrap}>
                  <Image
                    source={{ uri: img.previewUri }}
                    accessibilityLabel={img.name || t("attachImage")}
                    style={[
                      styles.thumbImg,
                      {
                        borderColor: theme.colors.border,
                        backgroundColor: theme.colors.surface2,
                      },
                    ]}
                    resizeMode="cover"
                  />
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("removeImageA11y")}
                    onPress={() => removeWishDraftImage(img.id)}
                    style={[
                      styles.thumbRemoveBtn,
                      {
                        borderColor: theme.colors.border,
                        backgroundColor: theme.colors.surface1,
                      },
                    ]}
                  >
                    <Icon name="X" size={10} color={theme.colors.foreground} />
                  </Pressable>
                </View>
              ))}
            </View>
          ) : null}

          {dragging ? (
            <View style={styles.dropBanner}>
              <Icon name="Image" size={13} color={theme.colors.accent} />
              <Text style={[styles.dropBannerText, { color: theme.colors.accent }]}>
                {t("dropImagesHint")}
              </Text>
            </View>
          ) : null}

          <View
            style={styles.inputWrap}
            onLayout={(e) => {
              if (Platform.OS !== "web") return;
              const nextW = Math.round(e.nativeEvent.layout.width);
              if (nextW > 0 && nextW !== prevRowWidthRef.current) {
                prevRowWidthRef.current = nextW;
                if (draftText.length > 0) {
                  const nextH = syncWebTextareaHeight(
                    inputRef.current,
                    MIN_INPUT_HEIGHT,
                    MAX_INPUT_HEIGHT,
                    capsuleRef.current,
                    draftText,
                  );
                  setInputHeight((prev) => (prev === nextH ? prev : nextH));
                }
              }
            }}
          >
            <TextInput
              ref={inputRef}
              value={draftText}
              onChangeText={(txt) => {
                setWishDraft(txt);
                if (!txt) {
                  setInputHeight(MIN_INPUT_HEIGHT);
                }
                const mentionMatch = /(?:^|\s)@([^\s@]*)$/.exec(txt);
                if (mentionMatch) {
                  setMenuOpen(false);
                  setMentionSource("typing");
                  setMentionQuery(mentionMatch[1] ?? "");
                  setMentionActiveIdx(0);
                  setMentionOpen(true);
                } else if (mentionOpen && mentionSource === "typing") {
                  setMentionOpen(false);
                  setMentionQuery("");
                }
              }}
              onFocus={() => {
                setIsFocused(true);
                if (Platform.OS === "web") {
                  prepareWebComposerInput(inputRef.current, capsuleRef.current);
                }
              }}
              onBlur={() => setIsFocused(false)}
              onKeyPress={(e) => {
                if (Platform.OS === "web") {
                  const ev = e as unknown as {
                    nativeEvent?: {
                      key?: string;
                      shiftKey?: boolean;
                      isComposing?: boolean;
                      keyCode?: number;
                    };
                    preventDefault?: () => void;
                  };
                  const ne = ev.nativeEvent;
                  const composing = Boolean(
                    ne?.isComposing || ne?.keyCode === 229 || ne?.key === "Process",
                  );
                  if (!composing && mentionOpen) {
                    if (ne?.key === "ArrowDown") {
                      ev.preventDefault?.();
                      if (filteredWorkspaces.length > 0) {
                        setMentionActiveIdx((i) => (i + 1) % filteredWorkspaces.length);
                      }
                      return;
                    }
                    if (ne?.key === "ArrowUp") {
                      ev.preventDefault?.();
                      if (filteredWorkspaces.length > 0) {
                        setMentionActiveIdx(
                          (i) => (i - 1 + filteredWorkspaces.length) % filteredWorkspaces.length,
                        );
                      }
                      return;
                    }
                    if (ne?.key === "Enter" && !ne.shiftKey) {
                      const picked = filteredWorkspaces[mentionActiveIdx];
                      if (picked) {
                        ev.preventDefault?.();
                        handleSelectProject(picked);
                        return;
                      }
                    }
                    if (ne?.key === "Escape") {
                      ev.preventDefault?.();
                      setMentionOpen(false);
                      return;
                    }
                  }
                  if (!composing && !mentionOpen && ne?.key === "Escape" && replyTarget) {
                    ev.preventDefault?.();
                    clearReplyTarget();
                    return;
                  }
                }
                if (isChatEnterSubmitKey(e)) {
                  void dispatchMessage();
                }
              }}
              onContentSizeChange={
                Platform.OS === "web"
                  ? undefined
                  : (e) => {
                      if (!draftText) {
                        setInputHeight(MIN_INPUT_HEIGHT);
                        return;
                      }
                      const nextH = e.nativeEvent?.contentSize?.height;
                      if (typeof nextH === "number" && Number.isFinite(nextH)) {
                        const clamped = Math.max(
                          MIN_INPUT_HEIGHT,
                          Math.min(MAX_INPUT_HEIGHT, Math.ceil(nextH)),
                        );
                        setInputHeight((prev) => (prev === clamped ? prev : clamped));
                      }
                    }
              }
              multiline
              textAlignVertical="top"
              placeholder={t("chatComposerPlaceholder", { name: butlerName })}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[
                styles.textInput,
                {
                  height: inputHeight,
                  maxHeight: MAX_INPUT_HEIGHT,
                  color: theme.colors.foreground,
                },
              ]}
            />
          </View>

          <View style={styles.actionRow}>
            <View style={styles.leftActionsRow}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("chatComposerPlusA11y")}
                onPress={() => {
                  setMentionOpen(false);
                  setMenuOpen((v) => !v);
                }}
                style={[
                  styles.circleIconBtn,
                  {
                    backgroundColor: menuOpen
                      ? theme.colors.surface2
                      : "transparent",
                  },
                ]}
              >
                <Icon
                  name={menuOpen ? "X" : "Plus"}
                  size={19}
                  color={theme.colors.foreground}
                />
              </Pressable>

              {knownWorkspaces.length > 0 ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("projectPinButtonA11y")}
                  onPress={handleToggleProjectPicker}
                  style={[
                    styles.circleIconBtn,
                    {
                      backgroundColor: mentionOpen
                        ? theme.colors.surface2
                        : "transparent",
                    },
                  ]}
                >
                  <Icon
                    name="AtSign"
                    size={16}
                    color={
                      pinnedProject || mentionOpen
                        ? theme.colors.accent
                        : theme.colors.foregroundMuted
                    }
                  />
                </Pressable>
              ) : null}
            </View>

            <View style={styles.rightActionsRow}>
              {webSpeechSupported ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={
                    dictating ? t("voiceDictationStopA11y") : t("voiceDictationStartA11y")
                  }
                  accessibilityState={{ selected: dictating }}
                  onPress={handleToggleDictation}
                  style={[
                    styles.circleIconBtn,
                    {
                      backgroundColor: dictating
                        ? theme.colors.statusDanger
                        : "transparent",
                      opacity: dictating ? (dictationPulseOn ? 1 : 0.72) : 1,
                    },
                  ]}
                >
                  <Icon
                    name={dictating ? "Square" : "Mic"}
                    size={dictating ? 12 : 16}
                    color={
                      dictating
                        ? theme.colors.accentForeground
                        : theme.colors.foregroundMuted
                    }
                  />
                </Pressable>
              ) : null}

              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("chatComposerSendA11y")}
                disabled={!canSend}
                onPress={() => void dispatchMessage()}
                style={[
                  styles.circleIconBtn,
                  {
                    backgroundColor: canSend
                      ? theme.colors.accent
                      : theme.colors.surface2,
                    opacity: canSend ? 1 : 0.65,
                  },
                ]}
              >
                <Icon
                  name="ArrowUp"
                  size={16}
                  color={
                    canSend ? theme.colors.accentForeground : theme.colors.foregroundMuted
                  }
                />
              </Pressable>
            </View>
          </View>
        </View>
      </View>
    </View>
  );
});
