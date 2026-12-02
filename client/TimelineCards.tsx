import {
  useTranslation,
  type PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { Icon, Markdown } from "@getpaseo/plugin/client/ui";
import { memo, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type {
  ApprovalItem,
  BotAlertTimelineData,
  BotApprovalTimelineData,
} from "../shared/contracts";
import { formatSmartTime, type RelativeTimeLabels } from "./helpers";
import { messages } from "./i18n";
import { InlineApprovalCard } from "./InlineApprovalCard";

const styles = StyleSheet.create({
  alertCard: {
    borderWidth: 1,
    borderLeftWidth: 3,
    borderRadius: 12,
    gap: 8,
    marginVertical: 4,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  titleGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flex: 1,
  },
  alertTitle: {
    fontSize: 14,
    fontWeight: "600",
    flexShrink: 1,
  },
  timestampText: {
    fontSize: 11,
    flexShrink: 0,
  },
  detailsToggle: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    alignSelf: "flex-start",
    paddingVertical: 2,
  },
  detailsToggleText: {
    fontSize: 12,
    fontWeight: "500",
  },
  detailsBox: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
  },
  approvalWrap: {
    marginVertical: 4,
  },
});

const BotAlertTimelineCardInner = memo(function BotAlertTimelineCardInner({
  item,
  theme,
  layout,
}: PluginTimelineItemProps<BotAlertTimelineData>) {
  const { data } = item;
  const { t } = useTranslation(messages);
  const [expanded, setExpanded] = useState(false);

  const timeLabels = useMemo<RelativeTimeLabels>(
    () => ({
      justNow: t("timeJustNow"),
      minsAgo: (count: number) => t("timeMinsAgo", { count }),
      todayAt: (time: string) => t("timeTodayAt", { time }),
      yesterdayAt: (time: string) => t("timeYesterdayAt", { time }),
    }),
    [t],
  );

  const accentTone =
    data.level === "error"
      ? theme.colors.statusDanger
      : data.level === "approval_required"
        ? theme.colors.statusWarning
        : theme.colors.accent;

  const iconName =
    data.level === "error"
      ? "AlertCircle"
      : data.level === "approval_required"
        ? "ShieldAlert"
        : "Sparkles";

  const hasDetails = Boolean(
    data.details &&
      data.details.trim().length > 0 &&
      data.details.trim() !== data.summary.trim(),
  );

  return (
    <View
      style={[
        styles.alertCard,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
          borderLeftColor: accentTone,
          padding: layout.compact ? 12 : 14,
        },
      ]}
    >
      <View style={styles.headerRow}>
        <View style={styles.titleGroup}>
          <Icon name={iconName} size={15} color={accentTone} />
          <Text
            numberOfLines={2}
            style={[styles.alertTitle, { color: theme.colors.foreground }]}
          >
            {data.title}
          </Text>
        </View>
        <Text style={[styles.timestampText, { color: theme.colors.foregroundMuted }]}>
          {formatSmartTime(data.createdAt, timeLabels)}
        </Text>
      </View>

      <Markdown>{data.summary}</Markdown>

      {hasDetails ? (
        <>
          <Pressable
            accessibilityRole="button"
            onPress={() => setExpanded((v) => !v)}
            style={styles.detailsToggle}
          >
            <Icon
              name={expanded ? "ChevronUp" : "ChevronDown"}
              size={13}
              color={theme.colors.accent}
            />
            <Text style={[styles.detailsToggleText, { color: theme.colors.accent }]}>
              {expanded ? t("timelineHideDetails") : t("timelineShowDetails")}
            </Text>
          </Pressable>
          {expanded && data.details ? (
            <View
              style={[
                styles.detailsBox,
                {
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface2,
                },
              ]}
            >
              <Markdown>{data.details}</Markdown>
            </View>
          ) : null}
        </>
      ) : null}
    </View>
  );
});

export function BotAlertTimelineCard(props: PluginTimelineItemProps<BotAlertTimelineData>) {
  return <BotAlertTimelineCardInner {...props} />;
}

const noopOpenAgent = () => undefined;

const BotApprovalTimelineCardInner = memo(function BotApprovalTimelineCardInner({
  item,
  theme,
}: PluginTimelineItemProps<BotApprovalTimelineData>) {
  const { data } = item;
  const { t } = useTranslation(messages);

  const timeLabels = useMemo<RelativeTimeLabels>(
    () => ({
      justNow: t("timeJustNow"),
      minsAgo: (count: number) => t("timeMinsAgo", { count }),
      todayAt: (time: string) => t("timeTodayAt", { time }),
      yesterdayAt: (time: string) => t("timeYesterdayAt", { time }),
    }),
    [t],
  );

  const approval = useMemo<ApprovalItem>(
    () => ({
      id: data.approvalId,
      createdAt: data.createdAt,
      resolvedAt: data.resolvedAt,
      status: data.status,
      title: data.title,
      actionSummary: data.actionSummary,
      riskLevel: data.riskLevel,
      followUpPrompt: data.followUpPrompt ?? "",
      payloadPreview: data.payloadPreview,
      payloadLanguage: data.payloadLanguage,
      cwd: data.cwd,
      triggerId: data.triggerId,
      triggerName: data.triggerName,
      decisionNote: data.decisionNote,
      promotedTrust: data.promotedTrust,
    }),
    [data],
  );

  return (
    <View style={styles.approvalWrap}>
      <InlineApprovalCard
        approval={approval}
        timeLabels={timeLabels}
        theme={theme}
        t={t}
        onOpenAgent={noopOpenAgent}
      />
    </View>
  );
});

export function BotApprovalTimelineCard(
  props: PluginTimelineItemProps<BotApprovalTimelineData>,
) {
  return <BotApprovalTimelineCardInner {...props} />;
}
