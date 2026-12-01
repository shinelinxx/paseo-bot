import {
  useTranslation,
  type PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useState } from "react";
import {
  AccessibilityInfo,
  Animated,
  Easing,
  Platform,
  StyleSheet,
  View,
} from "react-native";
import { SCREEN_ID, type BeaconState } from "../shared/contracts";
import { messages } from "./i18n";
import { useBotSidebarBeacon } from "./store";

const styles = StyleSheet.create({
  dotSlot: {
    padding: 5,
    alignItems: "center",
    justifyContent: "center",
  },
  dot: {
    width: 7,
    height: 7,
    borderRadius: 999,
  },
});

const STATES = {
  running: {
    color: "accent", translation: "beaconRunning", count: "runningCount",
    serverLabel: /^正在执行 \d+ 项后台任务$/,
  },
  unread: {
    color: "accent", translation: "beaconUnread", count: "unreadCount",
    serverLabel: /^\d+ 条新消息$/,
  },
  error: {
    color: "statusDanger", translation: "beaconError", count: "errorCount",
    serverLabel: /^\d+ 项任务异常$/,
  },
  needs_approval: {
    color: "statusWarning", translation: "beaconNeedsApproval", count: "pendingApprovalCount",
    serverLabel: /^\d+ 项待确认$/,
  },
} as const;

const STATIC_RUNNING_OPACITY = 0.67;

interface MotionQuery {
  matches: boolean;
  addEventListener?(type: "change", listener: (value: MotionQuery) => void): void;
  removeEventListener?(type: "change", listener: (value: MotionQuery) => void): void;
}

function useRunningDotOpacity(running: boolean) {
  const [opacity] = useState(() => new Animated.Value(STATIC_RUNNING_OPACITY));
  const [reduceMotion, setReduceMotion] = useState(true);

  useEffect(() => {
    if (!running) return;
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
    let receivedUpdate = false;
    const subscription = AccessibilityInfo.addEventListener("reduceMotionChanged", (value) => {
      receivedUpdate = true;
      setReduceMotion(value);
    });
    void AccessibilityInfo.isReduceMotionEnabled().then((value) => {
      if (active && !receivedUpdate) setReduceMotion(value);
    }).catch(() => undefined);
    return () => {
      active = false;
      subscription.remove();
    };
  }, [running]);

  useEffect(() => {
    if (!running || reduceMotion) return;
    const options = {
      duration: 1250,
      easing: Easing.inOut(Easing.sin),
      useNativeDriver: Platform.OS !== "web",
      isInteraction: false,
    };
    const animation = Animated.loop(Animated.sequence([
      Animated.timing(opacity, { ...options, toValue: 0.44 }),
      Animated.timing(opacity, { ...options, toValue: 0.9 }),
    ]));
    animation.start();
    return () => {
      animation.stop();
      opacity.setValue(STATIC_RUNNING_OPACITY);
    };
  }, [opacity, reduceMotion, running]);

  if (!running) return 1;
  return reduceMotion ? STATIC_RUNNING_OPACITY : opacity;
}

function SidebarBeaconDot({ color, status, accessibilityLabel }: {
  color: string;
  status: Exclude<BeaconState["status"], "idle">;
  accessibilityLabel: string;
}) {
  // A fresh running dot starts static while the current motion preference is read.
  const opacity = useRunningDotOpacity(status === "running");
  return (
    <View accessible accessibilityRole="image" accessibilityLabel={accessibilityLabel} style={styles.dotSlot}>
      <Animated.View style={[styles.dot, { backgroundColor: color, opacity }]} />
    </View>
  );
}

export const PaseoBotSidebarItem = memo(function PaseoBotSidebarItem({
  theme,
  currentScreen,
  openScreen,
}: PluginSidebarItemProps) {
  const { t, locale } = useTranslation(messages);
  const beacon = useBotSidebarBeacon();
  const label = t("sidebarLabel");
  const state = beacon.status === "idle" ? undefined : STATES[beacon.status];
  const serverSummary = beacon.summary.replace(/\s+/gu, " ").trim();
  const useServerSummary = state && serverSummary &&
    (locale.toLowerCase().startsWith("zh") || !state.serverLabel.test(serverSummary));
  const summary = state && !useServerSummary
    ? t(state.translation, { count: beacon[state.count] })
    : state ? serverSummary : "";

  const handlePress = useCallback(() => {
    openScreen({ screenId: SCREEN_ID });
  }, [openScreen]);

  const setWebTitle = useCallback((view: View | null) => {
    if (Platform.OS !== "web" || !view) return;
    // RN Web exposes the View's DOM element through its ref.
    const element = view as unknown as {
      setAttribute(name: string, value: string): void;
      removeAttribute(name: string): void;
    };
    if (summary) element.setAttribute("title", summary);
    else element.removeAttribute("title");
  }, [summary]);

  return (
    <View ref={Platform.OS === "web" ? setWebTitle : undefined}>
      <SidebarRow
        icon="Bot"
        label={label}
        active={currentScreen?.screenId === SCREEN_ID}
        trailing={state && beacon.status !== "idle" ? (
          <SidebarBeaconDot
            key={beacon.status}
            color={theme.colors[state.color]}
            status={beacon.status}
            accessibilityLabel={t("beaconAccessibilityLabel", { label, summary })}
          />
        ) : undefined}
        onPress={handlePress}
      />
    </View>
  );
});
