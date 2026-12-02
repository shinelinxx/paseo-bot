import { useRpc } from "@getpaseo/plugin/client";
import { copyText, Icon, useToast } from "@getpaseo/plugin/client/ui";
import { memo, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  deleteTriggerRpc,
  manageNativeScheduleRpc,
  runTriggerNowRpc,
  toggleTriggerRpc,
  type GovernanceLevel,
  type NativeScheduleItem,
  type TriggerKind,
  type TriggerSpec,
} from "../../shared/contracts";
import type { TranslateFn } from "../ConsoleModals";
import { formatShortTime, shortenPathForDisplay } from "../helpers";
import {
  optimisticDeleteTrigger,
  optimisticManageNativeSchedule,
  optimisticToggleTrigger,
  useBotSelector,
} from "../store";
import { EventSensorsCard } from "./EventSensorsCard";
import {
  DrawerCard,
  DrawerSearchBox,
  drawerStyles,
  DrawerSwitch,
  PillBadge,
  SmallBtn,
  type PluginTheme,
} from "./shared";

const GOV_LABEL_KEYS: Record<
  GovernanceLevel,
  "gov_autonomous" | "gov_notify" | "gov_require_approval"
> = {
  autonomous: "gov_autonomous",
  notify: "gov_notify",
  require_approval: "gov_require_approval",
};

const KIND_LABEL_KEYS: Record<
  TriggerKind,
  | "kind_file_watch"
  | "kind_poll_command"
  | "kind_webhook"
  | "kind_schedule"
  | "kind_self_wake"
> = {
  file_watch: "kind_file_watch",
  poll_command: "kind_poll_command",
  webhook: "kind_webhook",
  schedule: "kind_schedule",
  self_wake: "kind_self_wake",
};

function formatNativeCadence(raw: string): string {
  const trimmed = raw.trim();
  const everyMatch = /^every:(\d+)\s*([smhd])$/i.exec(trimmed);
  if (everyMatch) {
    const val = everyMatch[1];
    const unit = everyMatch[2].toLowerCase();
    if (unit === "h") return `每 ${val} 小时`;
    if (unit === "m") return `每 ${val} 分钟`;
    if (unit === "d") return `每 ${val} 天`;
    return `每 ${val} 秒`;
  }
  const cronMatch =
    /^cron:([^\s]+)\s+([^\s]+)\s+([^\s]+)\s+([^\s]+)\s+([^\s]+)(?:\s*\(([^)]+)\))?/.exec(
      trimmed,
    );
  if (!cronMatch) return raw;
  const [, min, hour, dom, mon, dow] = cronMatch;
  if (dom === "*" && mon === "*" && dow === "*") {
    if (/^\d+$/.test(min) && /^\*\/(\d+)$/.test(hour)) {
      const step = hour.slice(2);
      return min === "0"
        ? `每 ${step} 小时`
        : `每 ${step} 小时（:${min.padStart(2, "0")}）`;
    }
    if (/^\d+$/.test(min) && /^\d+(?:,\d+)*$/.test(hour)) {
      const times = hour
        .split(",")
        .map((h) => `${h.padStart(2, "0")}:${min.padStart(2, "0")}`)
        .join("、");
      return `每天 ${times}`;
    }
  }
  return raw.replace(/^cron:/, "Cron ");
}

function describeTriggerCadence(trg: TriggerSpec, t: TranslateFn): string {
  if (trg.kind === "file_watch") {
    return `${t("kind_file_watch")} · ${shortenPathForDisplay(trg.watchPath || trg.cwd)}`;
  }
  if (trg.kind === "webhook") return t("kind_webhook");
  if (trg.kind === "poll_command") {
    return `${t("kind_poll_command")} (${trg.pollIntervalSec}s)`;
  }
  if (trg.onceAt) {
    return `${t("kind_self_wake")} · ${formatShortTime(trg.onceAt)}`;
  }
  if (trg.dailyTime) return `${trg.dailyTime} · ${t("kind_schedule")}`;
  return `${Math.max(1, Math.round(trg.pollIntervalSec / 60))}m · ${t(KIND_LABEL_KEYS[trg.kind])}`;
}

export const RulesDrawerSection = memo(function RulesDrawerSection({
  theme,
  t,
  onOpenNewMission,
  onOpenEditMission,
  onOpenEditSchedule,
  onOpenAgent,
}: {
  theme: PluginTheme;
  t: TranslateFn;
  onOpenNewMission: () => void;
  onOpenEditMission: (trg: TriggerSpec) => void;
  onOpenEditSchedule: (sched: NativeScheduleItem) => void;
  onOpenAgent: (agentId: string) => void;
}) {
  const toast = useToast();
  const toggleTrigger = useRpc(toggleTriggerRpc);
  const deleteTrigger = useRpc(deleteTriggerRpc);
  const runTriggerNow = useRpc(runTriggerNowRpc);
  const manageNativeSchedule = useRpc(manageNativeScheduleRpc);

  const slice = useBotSelector((s) => ({
    triggers: s.triggers,
    nativeSchedules: s.nativeSchedules ?? [],
    webhookBaseUrl: s.webhookBaseUrl,
  }));

  const [ruleFilter, setRuleFilter] = useState<"all" | "schedules" | "events">("all");
  const [search, setSearch] = useState("");

  const { activeRules, activeCount, totalCount } = useMemo(() => {
    const rules: TriggerSpec[] = [];
    let running = 0;
    for (const trg of slice.triggers) {
      if (trg.kind === "self_wake" && !trg.enabled) continue;
      rules.push(trg);
      if (trg.enabled) running += 1;
    }
    for (const ns of slice.nativeSchedules) {
      if (ns.status === "active") running += 1;
    }
    return {
      activeRules: rules,
      activeCount: running,
      totalCount: rules.length + slice.nativeSchedules.length,
    };
  }, [slice.nativeSchedules, slice.triggers]);

  const { filteredSchedules, filteredRules } = useMemo(() => {
    const q = search.trim().toLowerCase();
    const scheds =
      ruleFilter === "events"
        ? []
        : slice.nativeSchedules.filter(
            (s) =>
              !q ||
              `${s.name}\n${s.prompt}\n${s.cwd}\n${s.cadence}`.toLowerCase().includes(q),
          );
    const rules =
      ruleFilter === "schedules"
        ? []
        : activeRules.filter(
            (r) =>
              !q ||
              `${r.name}\n${r.description}\n${r.prompt}\n${r.cwd}\n${r.watchPath ?? ""}\n${r.pollCommand ?? ""}`
                .toLowerCase()
                .includes(q),
          );
    return { filteredSchedules: scheds, filteredRules: rules };
  }, [activeRules, ruleFilter, search, slice.nativeSchedules]);

  return (
    <View style={{ gap: 12 }}>
      <EventSensorsCard theme={theme} t={t} />
      <View style={drawerStyles.rowBetween}>
        <View style={drawerStyles.flex1Gap2}>
          <Text style={[drawerStyles.text12Semi, { color: theme.colors.foreground }]}>
            {t("rulesSummaryHeader", { active: activeCount, total: totalCount })}
          </Text>
          <Text style={[drawerStyles.text11, { color: theme.colors.foregroundMuted }]}>
            {t("schedulesSyncHint")}
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          onPress={onOpenNewMission}
          style={[drawerStyles.primaryBtn, { backgroundColor: theme.colors.accent }]}
        >
          <Icon name="Plus" size={13} color={theme.colors.accentForeground} />
          <Text style={[drawerStyles.text12Bold, { color: theme.colors.accentForeground }]}>
            {t("newMission")}
          </Text>
        </Pressable>
      </View>

      {totalCount > 0 ? (
        <View style={{ gap: 8 }}>
          <View style={drawerStyles.rowWrapGap6}>
            {(
              [
                { id: "all", label: t("rulesFilterAll"), count: totalCount },
                {
                  id: "schedules",
                  label: t("rulesFilterSchedules"),
                  count: slice.nativeSchedules.length,
                },
                {
                  id: "events",
                  label: t("rulesFilterEvents"),
                  count: activeRules.length,
                },
              ] as const
            ).map((opt) => {
              const active = ruleFilter === opt.id;
              return (
                <Pressable
                  key={opt.id}
                  accessibilityRole="button"
                  onPress={() => setRuleFilter(opt.id)}
                  style={[
                    drawerStyles.sectionChip,
                    {
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                      backgroundColor: active
                        ? theme.colors.accent
                        : theme.colors.surface1,
                    },
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 11.5,
                      fontWeight: active ? "700" : "500",
                      color: active
                        ? theme.colors.accentForeground
                        : theme.colors.foreground,
                    }}
                  >
                    {opt.label} ({opt.count})
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <DrawerSearchBox
            value={search}
            onChangeText={setSearch}
            placeholder={t("searchPlaceholder")}
            theme={theme}
          />
        </View>
      ) : null}

      {filteredSchedules.length > 0 ? (
        <View style={{ gap: 8 }}>
          <Text style={[drawerStyles.sectionLabel, { color: theme.colors.foregroundMuted }]}>
            {t("nativeSchedulesTitle", { count: filteredSchedules.length })}
          </Text>
          {filteredSchedules.map((sched) => {
            const isActive = sched.status === "active";
            return (
              <DrawerCard key={sched.id} theme={theme} dimmed={!isActive}>
                <View style={drawerStyles.rowBetween}>
                  <View style={drawerStyles.flex1Gap2}>
                    <Text style={[drawerStyles.title14, { color: theme.colors.foreground }]}>
                      {sched.name}
                    </Text>
                    <Text
                      style={[drawerStyles.text11, { color: theme.colors.foregroundMuted }]}
                    >
                      {formatNativeCadence(sched.cadence)}
                      {sched.cwd ? ` · ${shortenPathForDisplay(sched.cwd)}` : ""}
                    </Text>
                  </View>
                  <DrawerSwitch
                    enabled={isActive}
                    theme={theme}
                    onToggle={() => {
                      const act = isActive ? "pause" : "resume";
                      optimisticManageNativeSchedule(sched.id, act);
                      void manageNativeSchedule({ id: sched.id, action: act }).catch(
                        (err) =>
                          toast.error(err instanceof Error ? err.message : String(err)),
                      );
                    }}
                  />
                </View>

                {sched.nextRunAt || sched.lastRunAt ? (
                  <View style={drawerStyles.rowWrapGap6}>
                    {sched.nextRunAt ? (
                      <PillBadge
                        theme={theme}
                        label={t("nextRunLabel", {
                          time: formatShortTime(sched.nextRunAt),
                        })}
                      />
                    ) : null}
                    {sched.lastRunStatus ? (
                      <PillBadge
                        theme={theme}
                        bold
                        color={
                          sched.lastRunStatus === "succeeded"
                            ? theme.colors.statusSuccess
                            : sched.lastRunStatus === "failed"
                              ? theme.colors.statusDanger
                              : theme.colors.accent
                        }
                        label={
                          sched.lastRunStatus === "succeeded"
                            ? t("lastRunSucceeded")
                            : sched.lastRunStatus === "failed"
                              ? t("lastRunFailed")
                              : t("lastRunRunning")
                        }
                      />
                    ) : null}
                  </View>
                ) : null}

                {sched.prompt ? (
                  <Text
                    numberOfLines={2}
                    style={[drawerStyles.text12, { color: theme.colors.foreground }]}
                  >
                    {sched.prompt}
                  </Text>
                ) : null}

                <View style={drawerStyles.rowWrapGap6}>
                  <SmallBtn
                    theme={theme}
                    icon="Play"
                    label={t("runNow")}
                    onPress={() => {
                      void manageNativeSchedule({ id: sched.id, action: "run_once" })
                        .then((res) =>
                          toast.show(res.message, {
                            variant: res.ok ? "success" : "warning",
                          }),
                        )
                        .catch((err) =>
                          toast.error(err instanceof Error ? err.message : String(err)),
                        );
                    }}
                  />
                  {sched.lastRunAgentId ? (
                    <SmallBtn
                      theme={theme}
                      icon="ArrowUpRight"
                      iconColor={theme.colors.foregroundMuted}
                      label={t("openLastRunAgent")}
                      onPress={() => onOpenAgent(sched.lastRunAgentId!)}
                    />
                  ) : null}
                  <SmallBtn
                    theme={theme}
                    icon="Pencil"
                    label={t("editMission")}
                    onPress={() => onOpenEditSchedule(sched)}
                  />
                  <SmallBtn
                    theme={theme}
                    icon="Trash2"
                    color={theme.colors.statusDanger}
                    label={t("delete")}
                    onPress={() => {
                      optimisticManageNativeSchedule(sched.id, "delete");
                      void manageNativeSchedule({ id: sched.id, action: "delete" }).catch(
                        (err) =>
                          toast.error(err instanceof Error ? err.message : String(err)),
                      );
                    }}
                  />
                </View>
              </DrawerCard>
            );
          })}
        </View>
      ) : null}

      {filteredRules.length > 0 ? (
        <View style={{ gap: 8 }}>
          <Text style={[drawerStyles.sectionLabel, { color: theme.colors.foregroundMuted }]}>
            {t("pluginRulesTitle", { count: filteredRules.length })}
          </Text>
          {filteredRules.map((trg) => {
            const webhookUrl =
              trg.kind === "webhook" && trg.webhookKey && slice.webhookBaseUrl
                ? `${slice.webhookBaseUrl}/hook/${trg.webhookKey}`
                : null;
            return (
              <DrawerCard key={trg.id} theme={theme} dimmed={!trg.enabled}>
                <View style={drawerStyles.rowBetween}>
                  <View style={drawerStyles.flex1Gap2}>
                    <Text style={[drawerStyles.title14, { color: theme.colors.foreground }]}>
                      {trg.name}
                    </Text>
                    <Text
                      style={[drawerStyles.text11, { color: theme.colors.foregroundMuted }]}
                    >
                      {describeTriggerCadence(trg, t)} · {t(GOV_LABEL_KEYS[trg.governance])}
                    </Text>
                  </View>
                  <DrawerSwitch
                    enabled={trg.enabled}
                    theme={theme}
                    onToggle={() => {
                      optimisticToggleTrigger(trg.id, !trg.enabled);
                      void toggleTrigger({ id: trg.id, enabled: !trg.enabled });
                    }}
                  />
                </View>

                <View style={drawerStyles.rowWrapGap6}>
                  <PillBadge
                    theme={theme}
                    label={t("missionStats", {
                      silent: trg.silentCount,
                      notify: trg.notifyCount,
                    })}
                  />
                  {(trg.noiseRules?.length ?? 0) > 0 ? (
                    <PillBadge
                      theme={theme}
                      color={theme.colors.accent}
                      label={t("missionNoiseCount", { count: trg.noiseRules.length })}
                    />
                  ) : null}
                </View>

                {webhookUrl ? (
                  <Text
                    selectable
                    style={[drawerStyles.text11, { color: theme.colors.foregroundMuted }]}
                  >
                    POST {webhookUrl}
                  </Text>
                ) : null}

                <Text
                  numberOfLines={2}
                  style={[drawerStyles.text12, { color: theme.colors.foreground }]}
                >
                  {trg.description || trg.prompt}
                </Text>

                {trg.lastError ? (
                  <Text style={[drawerStyles.text11, { color: theme.colors.statusDanger }]}>
                    {trg.lastError}
                  </Text>
                ) : null}

                <View style={drawerStyles.rowWrapGap6}>
                  <SmallBtn
                    theme={theme}
                    icon="Play"
                    label={t("runNow")}
                    onPress={() => {
                      void runTriggerNow({ id: trg.id })
                        .then((res) =>
                          toast.show(res.message, {
                            variant: res.ok ? "success" : "warning",
                          }),
                        )
                        .catch((err) =>
                          toast.error(err instanceof Error ? err.message : String(err)),
                        );
                    }}
                  />
                  <SmallBtn
                    theme={theme}
                    icon="Pencil"
                    label={t("editMission")}
                    onPress={() => onOpenEditMission(trg)}
                  />
                  {webhookUrl ? (
                    <SmallBtn
                      theme={theme}
                      icon="Copy"
                      label={t("copyWebhook")}
                      onPress={() => {
                        void copyText(webhookUrl).then(() =>
                          toast.show(t("copiedToast"), { variant: "success" }),
                        );
                      }}
                    />
                  ) : null}
                  <SmallBtn
                    theme={theme}
                    icon="Trash2"
                    color={theme.colors.statusDanger}
                    label={t("delete")}
                    onPress={() => {
                      optimisticDeleteTrigger({ id: trg.id });
                      void deleteTrigger({ id: trg.id });
                    }}
                  />
                </View>
              </DrawerCard>
            );
          })}
        </View>
      ) : null}
    </View>
  );
});
