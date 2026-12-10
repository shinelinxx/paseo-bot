import {
  useRpc,
  useSettings,
  useTranslation,
  type PluginScreenProps,
} from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  Animated,
  Easing,
  Keyboard,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type KeyboardEvent,
} from "react-native";
import {
  getBotSnapshotRpc,
  listModelsRpc,
  type CatalogProvider,
  type DelegatedWorker,
  type KnownWorkspace,
  type NativeScheduleItem,
  type TriggerSpec,
} from "../shared/contracts";
import { DEFAULT_BOT_SETTINGS, paseoBotSettings } from "../shared/settings";
import { ButlerAvatar } from "./ButlerAvatar";
import { ChatComposer } from "./ChatComposer";
import { ChatStream } from "./ChatStream";
import {
  CreateOrEditMissionModal,
  MemoryEditorModal,
  ModelPickerModal,
  type TranslateFn,
} from "./ConsoleModals";
import {
  formatElapsedDuration,
  resolveWorkspaceLabel,
  type RelativeTimeLabels,
} from "./helpers";
import { messages } from "./i18n";
import { ManagementDrawer } from "./ManagementDrawer";
import {
  consumeRequestedDrawerSection,
  requestComposerFocus,
  setPinnedProject,
  setSelectedConsoleProvider,
  useBotSelector,
  useFullBotSync,
  useIsChatSending,
  useSelectedConsoleProvider,
  type ManagementDrawerSection,
} from "./store";

type PluginTheme = PluginScreenProps["theme"];

interface MeasurableView {
  measureInWindow?(
    callback: (x: number, y: number, width: number, height: number) => void,
  ): void;
}

const styles = StyleSheet.create({
  initialChatLoad: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  root: {
    flex: 1,
    position: "relative",
  },
  headerOuter: {
    flexShrink: 0,
    zIndex: 10,
    paddingHorizontal: 16,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerOuterCompact: { paddingHorizontal: 12, paddingVertical: 4 },
  headerInner: {
    width: "100%",
    maxWidth: 760,
    alignSelf: "center",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  circleBtn: {
    width: 38,
    height: 38,
    borderRadius: 999,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    shadowColor: "#000",
    shadowOpacity: 0.06,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 2,
    flexShrink: 0,
  },
  circleBtnCompact: { width: 34, height: 34 },
  headerSpacer: { width: 38, flexShrink: 0 },
  headerSpacerCompact: { width: 34 },
  linesBox: { width: 16, height: 12, justifyContent: "center", gap: 4 },
  topBarRow: { flexDirection: "row", alignItems: "center", gap: 2.5 },
  barShort: { width: 8, height: 2, borderRadius: 999 },
  barWide: { width: 13, height: 2, borderRadius: 999 },
  barBottom: { width: 9, height: 2, borderRadius: 999 },
  quietDot: { width: 5.5, height: 5.5, borderRadius: 999 },
  centerIdentity: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 1,
    minWidth: 0,
    gap: 4,
  },
  identityName: { flexShrink: 1, fontSize: 13, fontWeight: "700" },
  runningBannerWrap: {
    flexShrink: 0,
    zIndex: 12,
    paddingHorizontal: 14,
    paddingTop: 6,
    paddingBottom: 2,
    alignItems: "center",
  },
  runningBannerInner: {
    width: "100%",
    maxWidth: 720,
    alignItems: "center",
    gap: 6,
  },
  runningPill: {
    flexDirection: "row",
    alignItems: "center",
    maxWidth: "100%",
    borderRadius: 999,
    borderWidth: 1,
    paddingLeft: 10,
    paddingRight: 6,
    paddingVertical: 4,
    gap: 7,
  },
  runningPillMain: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 1,
    minWidth: 0,
    paddingVertical: 1,
  },
  runningPulseDot: {
    width: 6.5,
    height: 6.5,
    borderRadius: 999,
    flexShrink: 0,
  },
  runningPillText: {
    fontSize: 12,
    fontWeight: "600",
    flexShrink: 1,
  },
  runningMoreBadge: {
    fontSize: 11,
    fontWeight: "700",
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 999,
    overflow: "hidden",
  },
  runningPillDivider: {
    width: StyleSheet.hairlineWidth,
    height: 12,
    flexShrink: 0,
  },
  runningActionChip: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
    flexShrink: 0,
  },
  runningActionChipText: {
    fontSize: 11.5,
    fontWeight: "600",
  },
  runningDropdown: {
    width: "100%",
    maxWidth: 420,
    borderRadius: 14,
    borderWidth: 1,
    padding: 6,
    gap: 4,
    shadowColor: "#000",
    shadowOpacity: 0.1,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
    elevation: 4,
  },
  runningDropdownRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderRadius: 10,
  },
  runningDropdownLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  runningDropdownActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    flexShrink: 0,
  },
});

interface MotionQuery {
  matches: boolean;
  addEventListener?(type: "change", listener: (value: MotionQuery) => void): void;
  removeEventListener?(type: "change", listener: (value: MotionQuery) => void): void;
}

const RunningPulseDot = memo(function RunningPulseDot({ color }: { color: string }) {
  const [opacity] = useState(() => new Animated.Value(0.7));
  const [reduceMotion, setReduceMotion] = useState(true);

  useEffect(() => {
    if (Platform.OS === "web") {
      const host = globalThis as typeof globalThis & { matchMedia?(query: string): MotionQuery };
      const preference = host.matchMedia?.("(prefers-reduced-motion: reduce)");
      if (!preference) return;
      const update = (value: MotionQuery) => setReduceMotion(value.matches);
      update(preference);
      preference.addEventListener?.("change", update);
      return () => preference.removeEventListener?.("change", update);
    }

    let active = true;
    let received = false;
    const sub = AccessibilityInfo.addEventListener("reduceMotionChanged", (v) => {
      received = true;
      setReduceMotion(v);
    });
    void AccessibilityInfo.isReduceMotionEnabled()
      .then((v) => {
        if (active && !received) setReduceMotion(v);
      })
      .catch(() => undefined);
    return () => {
      active = false;
      sub.remove();
    };
  }, []);

  useEffect(() => {
    if (reduceMotion) return;
    const opts = {
      duration: 1200,
      easing: Easing.inOut(Easing.sin),
      useNativeDriver: Platform.OS !== "web",
      isInteraction: false,
    };
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, { ...opts, toValue: 0.35 }),
        Animated.timing(opacity, { ...opts, toValue: 0.95 }),
      ]),
    );
    loop.start();
    return () => {
      loop.stop();
      opacity.setValue(0.7);
    };
  }, [opacity, reduceMotion]);

  return (
    <Animated.View
      style={[
        styles.runningPulseDot,
        { backgroundColor: color, opacity: reduceMotion ? 0.72 : opacity },
      ]}
    />
  );
});

const RunningWorkersBanner = memo(function RunningWorkersBanner({
  workers,
  knownWorkspaces,
  theme,
  t,
  onOpenAgent,
}: {
  workers: readonly DelegatedWorker[];
  knownWorkspaces: readonly KnownWorkspace[];
  theme: PluginTheme;
  t: TranslateFn;
  onOpenAgent: (agentId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (workers.length === 0) {
      setExpanded(false);
      return;
    }
    const timer = setInterval(() => setNowMs(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, [workers.length]);

  if (workers.length === 0) return null;

  const primary = workers[0];
  const primaryLabel = resolveWorkspaceLabel(primary.cwd, knownWorkspaces, primary.title);
  const primaryElapsed = formatElapsedDuration(primary.updatedAt || primary.createdAt, nowMs);
  const extraCount = workers.length - 1;

  const handlePinProject = (cwd: string, label: string) => {
    setPinnedProject({ cwd, label });
    setExpanded(false);
    requestComposerFocus();
  };

  return (
    <View style={styles.runningBannerWrap}>
      <View style={styles.runningBannerInner}>
        <View
          style={[
            styles.runningPill,
            {
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            },
          ]}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              extraCount > 0 ? t("runningBannerToggleA11y") : t("runningBannerOpenSession")
            }
            onPress={() => {
              if (extraCount > 0) {
                setExpanded((v) => !v);
              } else {
                onOpenAgent(primary.agentId);
              }
            }}
            style={styles.runningPillMain}
          >
            <RunningPulseDot color={theme.colors.accent} />
            <Text
              numberOfLines={1}
              style={[styles.runningPillText, { color: theme.colors.foreground }]}
            >
              {primaryElapsed
                ? t("runningBannerSingle", { project: primaryLabel, elapsed: primaryElapsed })
                : t("runningBannerSingleNoElapsed", { project: primaryLabel })}
            </Text>
            {extraCount > 0 ? (
              <>
                <Text
                  style={[
                    styles.runningMoreBadge,
                    {
                      color: theme.colors.accent,
                      backgroundColor: theme.colors.surface2,
                    },
                  ]}
                >
                  {t("runningBannerMore", { count: extraCount })}
                </Text>
                <Icon
                  name={expanded ? "ChevronUp" : "ChevronDown"}
                  size={12}
                  color={theme.colors.foregroundMuted}
                />
              </>
            ) : null}
          </Pressable>

          {extraCount === 0 ? (
            <>
              <View
                style={[styles.runningPillDivider, { backgroundColor: theme.colors.border }]}
              />
              <Pressable
                accessibilityRole="button"
                onPress={() => handlePinProject(primary.cwd, primaryLabel)}
                style={({ pressed }) => [
                  styles.runningActionChip,
                  {
                    backgroundColor: pressed ? theme.colors.surface2 : "transparent",
                  },
                ]}
              >
                <Text style={[styles.runningActionChipText, { color: theme.colors.accent }]}>
                  {t("runningBannerPinFollowUp")}
                </Text>
              </Pressable>
            </>
          ) : null}
        </View>

        {extraCount > 0 && expanded ? (
          <View
            style={[
              styles.runningDropdown,
              {
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
              },
            ]}
          >
            {workers.map((w) => {
              const label = resolveWorkspaceLabel(w.cwd, knownWorkspaces, w.title);
              const elapsed = formatElapsedDuration(w.updatedAt || w.createdAt, nowMs);
              return (
                <View key={w.id} style={styles.runningDropdownRow}>
                  <View style={styles.runningDropdownLeft}>
                    <RunningPulseDot color={theme.colors.accent} />
                    <Text
                      numberOfLines={1}
                      style={[styles.runningPillText, { color: theme.colors.foreground }]}
                    >
                      {elapsed
                        ? t("runningBannerSingle", { project: label, elapsed })
                        : t("runningBannerSingleNoElapsed", { project: label })}
                    </Text>
                  </View>
                  <View style={styles.runningDropdownActions}>
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => {
                        setExpanded(false);
                        onOpenAgent(w.agentId);
                      }}
                      style={[
                        styles.runningActionChip,
                        { backgroundColor: theme.colors.surface2 },
                      ]}
                    >
                      <Text
                        style={[
                          styles.runningActionChipText,
                          { color: theme.colors.foreground },
                        ]}
                      >
                        {t("runningBannerOpenSession")}
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => handlePinProject(w.cwd, label)}
                      style={[
                        styles.runningActionChip,
                        { backgroundColor: theme.colors.surface2 },
                      ]}
                    >
                      <Text
                        style={[styles.runningActionChipText, { color: theme.colors.accent }]}
                      >
                        {t("runningBannerPinFollowUp")}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              );
            })}
          </View>
        ) : null}
      </View>
    </View>
  );
});

function mapParamToSection(drawer?: string, tab?: string): ManagementDrawerSection | null {
  const c = (drawer || tab || "").trim().toLowerCase();
  if (!c || c === "inbox" || c === "chat") return null;
  if (c === "rules" || c === "missions" || c === "schedules") return "rules";
  if (c === "memory" || c === "mem") return "memory";
  return null;
}

const TopFloatingHeader = memo(function TopFloatingHeader({
  theme,
  compact,
  butlerName,
  globalPaused,
  pendingApprovalCount,
  runningWorkerCount,
  unreadCount,
  activeRuleCount,
  thinking,
  t,
  onOpenDrawer,
}: {
  theme: PluginTheme;
  compact: boolean;
  butlerName: string;
  globalPaused: boolean;
  pendingApprovalCount: number;
  runningWorkerCount: number;
  unreadCount: number;
  activeRuleCount: number;
  thinking: boolean;
  t: TranslateFn;
  onOpenDrawer: () => void;
}) {
  const toast = useToast();
  const dotColor =
    pendingApprovalCount > 0
      ? theme.colors.statusWarning
      : runningWorkerCount > 0 || unreadCount > 0
        ? theme.colors.accent
        : globalPaused
          ? theme.colors.foregroundMuted
          : null;

  const handlePressCenter = useCallback(() => {
    if (globalPaused) {
      toast.show(t("headerStatusPaused"), { variant: "info" });
    } else if (pendingApprovalCount > 0) {
      toast.show(t("headerStatusPending", { count: pendingApprovalCount }), {
        variant: "warning",
      });
      onOpenDrawer();
    } else if (activeRuleCount > 0) {
      toast.show(t("headerStatusActive", { count: activeRuleCount }), { variant: "info" });
    } else {
      toast.show(t("headerStatusCalm"), { variant: "info" });
    }
  }, [activeRuleCount, globalPaused, onOpenDrawer, pendingApprovalCount, t, toast]);

  const btnSurface = {
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
  };

  return (
    <View
      style={[
        styles.headerOuter,
        compact && styles.headerOuterCompact,
        {
          backgroundColor: theme.colors.surface0,
          borderBottomColor: theme.colors.border,
        },
      ]}
    >
      <View style={styles.headerInner}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("headerOpenDrawerA11y")}
          hitSlop={5}
          onPress={onOpenDrawer}
          style={[styles.circleBtn, compact && styles.circleBtnCompact, btnSurface]}
        >
          <View style={styles.linesBox}>
            {dotColor ? (
              <View style={styles.topBarRow}>
                <View style={[styles.barShort, { backgroundColor: theme.colors.foreground }]} />
                <View style={[styles.quietDot, { backgroundColor: dotColor }]} />
              </View>
            ) : (
              <View style={[styles.barWide, { backgroundColor: theme.colors.foreground }]} />
            )}
            <View style={[styles.barBottom, { backgroundColor: theme.colors.foreground }]} />
          </View>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={butlerName}
          hitSlop={5}
          onPress={handlePressCenter}
          style={styles.centerIdentity}
        >
          <ButlerAvatar
            theme={theme}
            size={compact ? 24 : 28}
            thinking={thinking}
            paused={globalPaused}
          />
          <Text numberOfLines={1} style={[styles.identityName, { color: theme.colors.foreground }]}>
            {butlerName}
          </Text>
        </Pressable>

        <View style={[styles.headerSpacer, compact && styles.headerSpacerCompact]} />
      </View>
    </View>
  );
});

export function BotConsoleScreen({ theme, layout, params, navigation }: PluginScreenProps) {
  const { t } = useTranslation(messages);
  const getSnapshot = useRpc(getBotSnapshotRpc);
  const loadSnapshot = useCallback(() => getSnapshot({}), [getSnapshot]);
  const snapshotStatus = useFullBotSync(loadSnapshot);
  const settings = useSettings(paseoBotSettings);
  const toast = useToast();
  const listModels = useRpc(listModelsRpc);
  const selectedProvider = useSelectedConsoleProvider();
  const isChatSending = useIsChatSending();

  const rootViewRef = useRef<View>(null);
  const keyboardScreenYRef = useRef<number | null>(null);
  const keyboardFallbackHeightRef = useRef<number>(0);

  const [keyboardOverlap, setKeyboardOverlap] = useState(0);
  const [keyboardScrollSignal, setKeyboardScrollSignal] = useState(0);

  const recomputeKeyboardOverlap = useCallback(() => {
    const screenY = keyboardScreenYRef.current;
    if (screenY === null) {
      setKeyboardOverlap(0);
      return;
    }
    const target = rootViewRef.current as unknown as MeasurableView | null;
    if (target && typeof target.measureInWindow === "function") {
      target.measureInWindow((_x, y, _w, h) => {
        if (h > 0 && Number.isFinite(y) && keyboardScreenYRef.current !== null) {
          const overlap = Math.max(
            0,
            Math.round(y + h - keyboardScreenYRef.current),
          );
          setKeyboardOverlap(overlap);
        } else {
          setKeyboardOverlap(Math.max(0, Math.round(keyboardFallbackHeightRef.current)));
        }
      });
    } else {
      setKeyboardOverlap(Math.max(0, Math.round(keyboardFallbackHeightRef.current)));
    }
  }, []);

  // Pixel-accurate iOS/Android keyboard avoidance (zero overlap when host doesn't resize;
  // zero double-padding when host does resize).
  useEffect(() => {
    if (Platform.OS === "web") return;
    const showEvent = Platform.OS === "ios" ? "keyboardWillShow" : "keyboardDidShow";
    const hideEvent = Platform.OS === "ios" ? "keyboardWillHide" : "keyboardDidHide";

    const onShow = (event: KeyboardEvent) => {
      keyboardScreenYRef.current = event.endCoordinates?.screenY ?? null;
      keyboardFallbackHeightRef.current = event.endCoordinates?.height ?? 0;
      recomputeKeyboardOverlap();
      setKeyboardScrollSignal((n) => n + 1);
    };

    const onHide = () => {
      keyboardScreenYRef.current = null;
      keyboardFallbackHeightRef.current = 0;
      setKeyboardOverlap(0);
    };

    const subShow = Keyboard.addListener(showEvent, onShow);
    const subHide = Keyboard.addListener(hideEvent, onHide);
    const subFrame =
      Platform.OS === "ios"
        ? Keyboard.addListener("keyboardWillChangeFrame", onShow)
        : null;

    return () => {
      subShow.remove();
      subHide.remove();
      subFrame?.remove();
    };
  }, [recomputeKeyboardOverlap]);

  const timeLabels = useMemo<RelativeTimeLabels>(
    () => ({
      justNow: t("timeJustNow"),
      minsAgo: (count: number) => t("timeMinsAgo", { count }),
      todayAt: (time: string) => t("timeTodayAt", { time }),
      yesterdayAt: (time: string) => t("timeYesterdayAt", { time }),
    }),
    [t],
  );

  const slice = useBotSelector((s) => {
    let activeRuleCount = 0;
    for (const trg of s.triggers) if (trg.enabled) activeRuleCount += 1;
    for (const ns of s.nativeSchedules ?? []) if (ns.status === "active") activeRuleCount += 1;
    const msgs = s.messages ?? [];
    const lastMsg = msgs[msgs.length - 1];
    return {
      butlerName: s.butlerName ?? "Paseo Bot",
      globalPaused: s.globalPaused,
      pendingApprovalCount: s.pendingApprovalCount,
      runningWorkerCount: s.runningWorkerCount,
      unreadCount: s.unreadCount,
      activeRuleCount,
      lastIsThinking: Boolean(
        lastMsg &&
          lastMsg.role === "assistant" &&
          lastMsg.status === "thinking",
      ),
      triggers: s.triggers,
      nativeSchedules: s.nativeSchedules ?? [],
      memoryContent: s.memoryContent,
      knownWorkspaces: s.knownWorkspaces ?? [],
      workers: s.workers,
    };
  });

  const runningWorkers = useMemo(
    () => slice.workers.filter((w) => w.status === "running"),
    [slice.workers],
  );

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerMounted, setDrawerMounted] = useState(false);
  const [drawerSection, setDrawerSection] = useState<ManagementDrawerSection>("rules");
  const [missionModal, setMissionModal] = useState<{
    open: boolean;
    editingTrigger: TriggerSpec | null;
    editingSchedule: NativeScheduleItem | null;
  }>({ open: false, editingTrigger: null, editingSchedule: null });
  const [memoryModalOpen, setMemoryModalOpen] = useState(false);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [modelCatalog, setModelCatalog] = useState<{
    defaultProvider: string;
    providers: CatalogProvider[];
  }>({ defaultProvider: DEFAULT_BOT_SETTINGS.execProvider, providers: [] });
  const [loadingModels, setLoadingModels] = useState(false);

  const fetchModelCatalog = useCallback(
    async (refresh = false) => {
      setLoadingModels(true);
      try {
        setModelCatalog(await listModels({ refresh }));
      } catch {
        // Keep configured defaults
      } finally {
        setLoadingModels(false);
      }
    },
    [listModels],
  );

  // Lazy-mount ManagementDrawer only when opened, and unmount after its slide-out transition
  useEffect(() => {
    if (drawerOpen) {
      setDrawerMounted(true);
      return;
    }
    if (!drawerMounted) return;
    const timer = setTimeout(() => {
      setDrawerMounted(false);
    }, 220);
    return () => clearTimeout(timer);
  }, [drawerMounted, drawerOpen]);

  useEffect(() => {
    const reqSection = consumeRequestedDrawerSection();
    const resolved = reqSection ?? mapParamToSection(params.drawer, params.tab);
    if (resolved) {
      setDrawerSection(resolved);
      setDrawerMounted(true);
      setDrawerOpen(true);
    }
  }, [params.drawer, params.tab]);

  const openAgentSession = useCallback(
    (agentId: string) => {
      if (navigation?.openAgent) {
        navigation.openAgent(
          navigation.supportsFocusHost ? { agentId, focusHost: true } : { agentId },
        );
      } else {
        toast.show(`Agent ID: ${agentId}`);
      }
    },
    [navigation, toast],
  );

  const handleOpenModelPicker = useCallback(() => {
    setModelPickerOpen(true);
    if (modelCatalog.providers.length === 0) void fetchModelCatalog(false);
  }, [fetchModelCatalog, modelCatalog.providers.length]);

  const butlerName =
    slice.butlerName ||
    (settings.status === "ready" ? settings.values.butlerName : DEFAULT_BOT_SETTINGS.butlerName);
  const anyOverlayOpen =
    drawerOpen || missionModal.open || memoryModalOpen || modelPickerOpen;

  return (
    <View
      ref={rootViewRef}
      onLayout={() => {
        if (keyboardScreenYRef.current !== null) {
          recomputeKeyboardOverlap();
        }
      }}
      style={[
        styles.root,
        {
          backgroundColor: theme.colors.surface0,
          paddingBottom: keyboardOverlap,
        },
      ]}
    >
      <TopFloatingHeader
        theme={theme}
        compact={layout.compact || layout.platform !== "web"}
        butlerName={butlerName}
        globalPaused={slice.globalPaused}
        pendingApprovalCount={slice.pendingApprovalCount}
        runningWorkerCount={slice.runningWorkerCount}
        unreadCount={slice.unreadCount}
        activeRuleCount={slice.activeRuleCount}
        thinking={isChatSending || slice.lastIsThinking}
        t={t}
        onOpenDrawer={() => {
          setDrawerMounted(true);
          setDrawerOpen(true);
        }}
      />

      <RunningWorkersBanner
        workers={runningWorkers}
        knownWorkspaces={slice.knownWorkspaces}
        theme={theme}
        t={t}
        onOpenAgent={openAgentSession}
      />

      {snapshotStatus === "ready" ? (
        <>
          <ChatStream
            theme={theme}
            compact={layout.compact}
            keyboardScrollSignal={keyboardScrollSignal}
            timeLabels={timeLabels}
            t={t}
            onOpenAgent={openAgentSession}
          />
          <ChatComposer
            theme={theme}
            butlerName={butlerName}
            modelProviders={modelCatalog.providers}
            captureGlobalPaste={!anyOverlayOpen}
            t={t}
            onOpenModelPicker={handleOpenModelPicker}
          />
        </>
      ) : (
        <View style={styles.initialChatLoad} accessibilityRole="progressbar" accessibilityLiveRegion="polite">
          <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
          <Text style={{ color: theme.colors.foregroundMuted }}>
            {t(snapshotStatus === "retrying" ? "streamRetryingSnapshot" : "streamLoadingSnapshot")}
          </Text>
        </View>
      )}

      {drawerMounted ? (
        <ManagementDrawer
          open={drawerOpen}
          activeSection={drawerSection}
          onSelectSection={setDrawerSection}
          onClose={() => setDrawerOpen(false)}
          theme={theme}
          compact={layout.compact}
          t={t}
          onOpenNewMission={() =>
            setMissionModal({ open: true, editingTrigger: null, editingSchedule: null })
          }
          onOpenEditMission={(trg) =>
            setMissionModal({ open: true, editingTrigger: trg, editingSchedule: null })
          }
          onOpenEditSchedule={(sched) =>
            setMissionModal({ open: true, editingTrigger: null, editingSchedule: sched })
          }
          onOpenMemoryModal={() => setMemoryModalOpen(true)}
          onOpenAgent={openAgentSession}
        />
      ) : null}

      {missionModal.open ? (
        <CreateOrEditMissionModal
          editingTrigger={missionModal.editingTrigger}
          editingSchedule={missionModal.editingSchedule}
          knownWorkspaces={slice.knownWorkspaces}
          theme={theme}
          t={t}
          onClose={() =>
            setMissionModal({ open: false, editingTrigger: null, editingSchedule: null })
          }
        />
      ) : null}

      {memoryModalOpen ? (
        <MemoryEditorModal
          initialContent={slice.memoryContent}
          theme={theme}
          t={t}
          onClose={() => setMemoryModalOpen(false)}
        />
      ) : null}

      {modelPickerOpen ? (
        <ModelPickerModal
          selectedProvider={selectedProvider}
          defaultProvider={
            settings.status === "ready"
              ? settings.values.execProvider
              : modelCatalog.defaultProvider
          }
          tierDefaults={
            settings.status === "ready"
              ? [
                  settings.values.fastProvider,
                  settings.values.execProvider,
                  settings.values.deepProvider,
                ]
              : undefined
          }
          providers={modelCatalog.providers}
          loading={loadingModels}
          theme={theme}
          t={t}
          onSelect={setSelectedConsoleProvider}
          onRefresh={() => void fetchModelCatalog(true)}
          onClose={() => setModelPickerOpen(false)}
        />
      ) : null}
    </View>
  );
}
