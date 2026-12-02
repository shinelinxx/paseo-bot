import { useRpc } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Animated,
  Easing,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import {
  setGlobalPauseRpc,
  type CatalogProvider,
  type NativeScheduleItem,
  type TriggerSpec,
} from "../shared/contracts";
import type { TranslateFn } from "./ConsoleModals";
import { ApprovalsDrawerSection } from "./drawer/ApprovalsSection";
import { MemoryDrawerSection } from "./drawer/MemorySection";
import { RoutingDrawerSection } from "./drawer/RoutingSection";
import { RulesDrawerSection } from "./drawer/RulesSection";
import { drawerStyles, type PluginTheme } from "./drawer/shared";
import { WorkersDrawerSection } from "./drawer/WorkersSection";
import type { RelativeTimeLabels } from "./helpers";
import {
  optimisticSetGlobalPaused,
  useBotSelector,
  type ManagementDrawerSection,
} from "./store";

interface WebDocumentKeyTarget {
  addEventListener?(type: string, cb: (ev: { key?: string }) => void): void;
  removeEventListener?(type: string, cb: (ev: { key?: string }) => void): void;
}

const shellStyles = StyleSheet.create({
  overlayRoot: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    flexDirection: "row",
    zIndex: 50,
  },
  backdrop: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: "rgba(0, 0, 0, 0.36)",
  },
  drawerPanel: {
    height: "100%",
    borderRightWidth: 1,
    shadowColor: "#000",
    shadowOpacity: 0.18,
    shadowRadius: 18,
    shadowOffset: { width: 6, height: 0 },
    elevation: 8,
  },
  topBar: {
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 11,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 6,
  },
  butlerTitle: {
    fontSize: 15,
    fontWeight: "700",
  },
  pausePill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 3.5,
    borderRadius: 999,
    borderWidth: 1,
  },
  closeBtn: {
    width: 30,
    height: 30,
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
  },
  tabStripWrap: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    paddingVertical: 8,
  },
  tabStripContent: {
    paddingHorizontal: 12,
    gap: 6,
  },
  sectionChipBadge: {
    minWidth: 16,
    height: 16,
    paddingHorizontal: 4,
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
  },
  bodyScroll: {
    flex: 1,
  },
  bodyContent: {
    padding: 14,
    paddingBottom: 28,
    gap: 12,
  },
});

export interface ManagementDrawerProps {
  open: boolean;
  activeSection: ManagementDrawerSection;
  onSelectSection: (section: ManagementDrawerSection) => void;
  onClose: () => void;
  theme: PluginTheme;
  compact: boolean;
  modelProviders: readonly CatalogProvider[];
  timeLabels: RelativeTimeLabels;
  t: TranslateFn;
  onOpenNewMission: () => void;
  onOpenEditMission: (trg: TriggerSpec) => void;
  onOpenEditSchedule: (sched: NativeScheduleItem) => void;
  onOpenMemoryModal: () => void;
  onOpenModelPicker: () => void;
  onOpenAgent: (agentId: string) => void;
}

export const ManagementDrawer = memo(function ManagementDrawer({
  open,
  activeSection,
  onSelectSection,
  onClose,
  theme,
  compact,
  modelProviders,
  timeLabels,
  t,
  onOpenNewMission,
  onOpenEditMission,
  onOpenEditSchedule,
  onOpenMemoryModal,
  onOpenModelPicker,
  onOpenAgent,
}: ManagementDrawerProps) {
  const setGlobalPause = useRpc(setGlobalPauseRpc);
  const { width: winWidth } = useWindowDimensions();

  const drawerWidth = useMemo(() => {
    const target = compact ? 360 : 380;
    const bounded = winWidth > 0 ? Math.floor(winWidth * 0.88) : target;
    return Math.max(280, Math.min(target, bounded));
  }, [compact, winWidth]);

  const [mounted, setMounted] = useState(open);
  const anim = useRef(new Animated.Value(open ? 1 : 0)).current;

  useEffect(() => {
    const useNative = Platform.OS !== "web";
    if (open) {
      setMounted(true);
      Animated.timing(anim, {
        toValue: 1,
        duration: 210,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: useNative,
      }).start();
    } else if (mounted) {
      Animated.timing(anim, {
        toValue: 0,
        duration: 170,
        easing: Easing.in(Easing.cubic),
        useNativeDriver: useNative,
      }).start(({ finished }) => {
        if (finished) setMounted(false);
      });
    }
  }, [anim, mounted, open]);

  // Support Escape key to dismiss drawer on Web/Electron
  useEffect(() => {
    if (!open || Platform.OS !== "web") return;
    const doc = (globalThis as unknown as { document?: WebDocumentKeyTarget }).document;
    if (!doc || typeof doc.addEventListener !== "function") return;
    const onKeyDown = (ev: { key?: string }) => {
      if (ev.key === "Escape") onClose();
    };
    doc.addEventListener("keydown", onKeyDown);
    return () => doc.removeEventListener?.("keydown", onKeyDown);
  }, [onClose, open]);

  const headerSlice = useBotSelector((s) => {
    let activeRulesCount = 0;
    for (const trg of s.triggers) if (trg.enabled) activeRulesCount += 1;
    for (const ns of s.nativeSchedules ?? []) if (ns.status === "active") activeRulesCount += 1;
    return {
      butlerName: s.butlerName ?? "Paseo Bot",
      globalPaused: s.globalPaused,
      hourlyWakesUsed: s.hourlyWakesUsed,
      hourlyWakeLimit: s.hourlyWakeLimit,
      totalSilentChecks: s.totalSilentChecks ?? 0,
      pendingApprovalCount: s.pendingApprovalCount,
      runningWorkerCount: s.runningWorkerCount,
      activeRulesCount,
    };
  });

  const handleTogglePause = useCallback(() => {
    const next = !headerSlice.globalPaused;
    optimisticSetGlobalPaused(next);
    void setGlobalPause({ paused: next });
  }, [headerSlice.globalPaused, setGlobalPause]);

  if (!mounted) return null;

  const translateX = anim.interpolate({
    inputRange: [0, 1],
    outputRange: [-drawerWidth - 16, 0],
  });

  const sections: Array<{
    id: ManagementDrawerSection;
    label: string;
    icon: string;
    badge?: number;
    warning?: boolean;
  }> = [
    {
      id: "rules",
      label: t("drawerTabRules"),
      icon: "CalendarClock",
      badge: headerSlice.activeRulesCount || undefined,
    },
    {
      id: "approvals",
      label: t("drawerTabApprovals"),
      icon: "ShieldAlert",
      badge: headerSlice.pendingApprovalCount || undefined,
      warning: headerSlice.pendingApprovalCount > 0,
    },
    { id: "memory", label: t("drawerTabMemory"), icon: "BookOpen" },
    {
      id: "workers",
      label: t("drawerTabWorkers"),
      icon: "Layers",
      badge: headerSlice.runningWorkerCount || undefined,
    },
    { id: "routing", label: t("drawerTabRouting"), icon: "Cpu" },
  ];

  return (
    <View style={shellStyles.overlayRoot} pointerEvents="box-none">
      <Animated.View style={[shellStyles.backdrop, { opacity: anim }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("drawerCloseA11y")}
          onPress={onClose}
          style={drawerStyles.flex1}
        />
      </Animated.View>

      <Animated.View
        style={[
          shellStyles.drawerPanel,
          {
            width: drawerWidth,
            borderRightColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
            transform: [{ translateX }],
          },
        ]}
      >
        <View
          style={[
            shellStyles.topBar,
            {
              borderBottomColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            },
          ]}
        >
          <View style={drawerStyles.rowBetween}>
            <View style={[drawerStyles.rowCenterGap8, drawerStyles.flex1]}>
              <Text
                numberOfLines={1}
                style={[shellStyles.butlerTitle, { color: theme.colors.foreground }]}
              >
                {headerSlice.butlerName}
              </Text>

              <Pressable
                accessibilityRole="switch"
                accessibilityState={{ checked: !headerSlice.globalPaused }}
                onPress={handleTogglePause}
                style={[
                  shellStyles.pausePill,
                  {
                    borderColor: headerSlice.globalPaused
                      ? theme.colors.border
                      : theme.colors.statusSuccess,
                    backgroundColor: theme.colors.surface2,
                  },
                ]}
              >
                <View
                  style={[
                    drawerStyles.statusDot,
                    {
                      backgroundColor: headerSlice.globalPaused
                        ? theme.colors.foregroundMuted
                        : theme.colors.statusSuccess,
                    },
                  ]}
                />
                <Text
                  style={[
                    drawerStyles.text11Bold,
                    {
                      color: headerSlice.globalPaused
                        ? theme.colors.foregroundMuted
                        : theme.colors.statusSuccess,
                    },
                  ]}
                >
                  {headerSlice.globalPaused ? t("statusPaused") : t("statusActive")}
                </Text>
              </Pressable>
            </View>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("drawerCloseA11y")}
              onPress={onClose}
              style={[shellStyles.closeBtn, { backgroundColor: theme.colors.surface2 }]}
            >
              <Icon name="X" size={15} color={theme.colors.foreground} />
            </Pressable>
          </View>

          <Text style={[drawerStyles.text11, { color: theme.colors.foregroundMuted }]}>
            {t("drawerSummaryLine", {
              used: headerSlice.hourlyWakesUsed,
              limit: headerSlice.hourlyWakeLimit,
              silent: headerSlice.totalSilentChecks,
            })}
          </Text>
        </View>

        <View
          style={[
            shellStyles.tabStripWrap,
            {
              borderBottomColor: theme.colors.border,
              backgroundColor: theme.colors.surface0,
            },
          ]}
        >
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={shellStyles.tabStripContent}
          >
            {sections.map((sec) => {
              const selected = activeSection === sec.id;
              return (
                <Pressable
                  key={sec.id}
                  accessibilityRole="button"
                  onPress={() => onSelectSection(sec.id)}
                  style={[
                    drawerStyles.sectionChip,
                    {
                      borderColor: selected ? theme.colors.accent : theme.colors.border,
                      backgroundColor: selected
                        ? theme.colors.accent
                        : theme.colors.surface1,
                    },
                  ]}
                >
                  <Icon
                    name={sec.icon}
                    size={12}
                    color={
                      selected
                        ? theme.colors.accentForeground
                        : sec.warning
                          ? theme.colors.statusWarning
                          : theme.colors.foregroundMuted
                    }
                  />
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: selected ? "700" : "600",
                      color: selected
                        ? theme.colors.accentForeground
                        : theme.colors.foreground,
                    }}
                  >
                    {sec.label}
                  </Text>
                  {sec.badge ? (
                    <View
                      style={[
                        shellStyles.sectionChipBadge,
                        {
                          backgroundColor: selected
                            ? theme.colors.surface0
                            : sec.warning
                              ? theme.colors.statusWarning
                              : theme.colors.surface2,
                        },
                      ]}
                    >
                      <Text
                        style={{
                          fontSize: 10,
                          fontWeight: "700",
                          color: selected
                            ? theme.colors.foreground
                            : sec.warning
                              ? theme.colors.surface0
                              : theme.colors.foregroundMuted,
                        }}
                      >
                        {sec.badge}
                      </Text>
                    </View>
                  ) : null}
                </Pressable>
              );
            })}
          </ScrollView>
        </View>

        <ScrollView
          style={shellStyles.bodyScroll}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={shellStyles.bodyContent}
        >
          {activeSection === "rules" ? (
            <RulesDrawerSection
              theme={theme}
              t={t}
              onOpenNewMission={onOpenNewMission}
              onOpenEditMission={onOpenEditMission}
              onOpenEditSchedule={onOpenEditSchedule}
              onOpenAgent={onOpenAgent}
            />
          ) : null}
          {activeSection === "approvals" ? (
            <ApprovalsDrawerSection
              theme={theme}
              timeLabels={timeLabels}
              t={t}
              onOpenAgent={onOpenAgent}
            />
          ) : null}
          {activeSection === "memory" ? (
            <MemoryDrawerSection
              theme={theme}
              t={t}
              onOpenMemoryModal={onOpenMemoryModal}
            />
          ) : null}
          {activeSection === "workers" ? (
            <WorkersDrawerSection
              theme={theme}
              timeLabels={timeLabels}
              t={t}
              onOpenAgent={onOpenAgent}
              onCloseDrawer={onClose}
            />
          ) : null}
          {activeSection === "routing" ? (
            <RoutingDrawerSection
              theme={theme}
              modelProviders={modelProviders}
              t={t}
              onOpenModelPicker={onOpenModelPicker}
            />
          ) : null}
        </ScrollView>
      </Animated.View>
    </View>
  );
});
