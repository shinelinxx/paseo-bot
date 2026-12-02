import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  deleteTriggerRpc,
  upsertNativeScheduleRpc,
  upsertTriggerRpc,
  type GovernanceLevel,
  type KnownWorkspace,
  type NativeScheduleItem,
  type TriggerKind,
  type TriggerSpec,
} from "../../shared/contracts";
import { modalStyles, type PluginTheme, type TranslateFn } from "./shared";

function extractSimpleDailyTimeFromCronClient(cronExpr?: string): string | undefined {
  if (!cronExpr) return undefined;
  const parts = cronExpr.trim().split(/\s+/);
  if (parts.length !== 5) return undefined;
  const [minStr, hourStr, dom, mon, dow] = parts;
  if (dom !== "*" || mon !== "*" || dow !== "*") return undefined;
  if (!/^\d{1,2}$/.test(minStr) || !/^\d{1,2}$/.test(hourStr)) return undefined;
  const min = Number.parseInt(minStr, 10);
  const hour = Number.parseInt(hourStr, 10);
  if (min < 0 || min > 59 || hour < 0 || hour > 23) return undefined;
  return `${String(hour).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

const TRIGGER_KIND_OPTIONS: readonly TriggerKind[] = [
  "schedule",
  "file_watch",
  "poll_command",
  "webhook",
];

const GOVERNANCE_OPTIONS: readonly GovernanceLevel[] = [
  "autonomous",
  "notify",
  "require_approval",
];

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

const GOV_LABEL_KEYS: Record<
  GovernanceLevel,
  "gov_autonomous" | "gov_notify" | "gov_require_approval"
> = {
  autonomous: "gov_autonomous",
  notify: "gov_notify",
  require_approval: "gov_require_approval",
};

export const CreateOrEditMissionModal = memo(function CreateOrEditMissionModal({
  editingTrigger,
  editingSchedule = null,
  knownWorkspaces,
  theme,
  t,
  onClose,
}: {
  editingTrigger: TriggerSpec | null;
  editingSchedule?: NativeScheduleItem | null;
  knownWorkspaces: readonly KnownWorkspace[];
  theme: PluginTheme;
  t: TranslateFn;
  onClose: () => void;
}) {
  const toast = useToast();
  const upsertTrigger = useRpc(upsertTriggerRpc);
  const upsertNativeSchedule = useRpc(upsertNativeScheduleRpc);
  const deleteTrigger = useRpc(deleteTriggerRpc);

  const isEdit = Boolean(editingTrigger || editingSchedule);
  const simpleSchedDaily = extractSimpleDailyTimeFromCronClient(
    editingSchedule?.cronExpression,
  );

  const [newName, setNewName] = useState(
    editingSchedule?.name ?? editingTrigger?.name ?? "",
  );
  const [newKind, setNewKind] = useState<TriggerKind>(
    editingSchedule ? "schedule" : (editingTrigger?.kind ?? "schedule"),
  );
  const [newGovernance, setNewGovernance] = useState<GovernanceLevel>(
    editingTrigger?.governance ?? "notify",
  );
  const [newWatchPath, setNewWatchPath] = useState(
    editingTrigger?.watchPath ?? "~/Documents/KnowledgeBase/00-Inbox",
  );
  const [newPollCmd, setNewPollCmd] = useState(editingTrigger?.pollCommand ?? "");
  const [newInterval, setNewInterval] = useState(
    String(editingTrigger?.pollIntervalSec ?? 300),
  );
  const [newDailyTime, setNewDailyTime] = useState(
    editingSchedule ? (simpleSchedDaily ?? "") : (editingTrigger?.dailyTime ?? ""),
  );
  const [newCron, setNewCron] = useState(
    editingSchedule && !simpleSchedDaily ? (editingSchedule.cronExpression ?? "") : "",
  );
  const [newCwd, setNewCwd] = useState(
    editingSchedule?.cwd || editingTrigger?.cwd || "~/Documents/KnowledgeBase",
  );
  const [newPrompt, setNewPrompt] = useState(
    editingSchedule?.prompt ?? editingTrigger?.prompt ?? "",
  );
  const [noiseRules, setNoiseRules] = useState<string[]>(
    editingTrigger?.noiseRules ?? [],
  );

  const inputThemeStyle = useMemo(
    () => ({
      borderColor: theme.colors.border,
      color: theme.colors.foreground,
      backgroundColor: theme.colors.surface2,
    }),
    [theme.colors.border, theme.colors.foreground, theme.colors.surface2],
  );
  const labelStyle = [modalStyles.text12, { color: theme.colors.foregroundMuted }];

  const handleSave = useCallback(async () => {
    if (!newName.trim() || !newPrompt.trim()) {
      toast.error(t("missionMissingFields"));
      return;
    }
    const intervalNum = Number.parseInt(newInterval, 10);
    try {
      if (editingSchedule || newKind === "schedule") {
        await upsertNativeSchedule({
          id: editingSchedule?.id,
          name: newName.trim(),
          prompt: newPrompt.trim(),
          cwd: newCwd.trim() || undefined,
          cron: newCron.trim() || undefined,
          dailyTime:
            !newCron.trim() && newDailyTime.trim() ? newDailyTime.trim() : undefined,
          everySec:
            !newCron.trim() &&
            !newDailyTime.trim() &&
            Number.isFinite(intervalNum) &&
            intervalNum >= 60
              ? intervalNum
              : undefined,
          governance: editingSchedule ? undefined : newGovernance,
          noiseRules: editingTrigger ? noiseRules : undefined,
        });
        if (editingTrigger?.id) {
          await deleteTrigger({ id: editingTrigger.id }).catch(() => undefined);
        }
      } else {
        await upsertTrigger({
          id: editingTrigger?.id,
          name: newName.trim(),
          description: editingTrigger?.description,
          kind: newKind,
          governance: newGovernance,
          cwd: newCwd.trim() || undefined,
          prompt: newPrompt.trim(),
          watchPath: newKind === "file_watch" ? newWatchPath.trim() : undefined,
          pollCommand: newKind === "poll_command" ? newPollCmd.trim() : undefined,
          pollIntervalSec:
            Number.isFinite(intervalNum) && intervalNum >= 10 ? intervalNum : 300,
          noiseRules: isEdit ? noiseRules : undefined,
        });
      }
      onClose();
      toast.show(isEdit ? t("missionUpdatedToast") : t("missionSavedToast"), {
        variant: "success",
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, [
    deleteTrigger,
    editingSchedule,
    editingTrigger,
    isEdit,
    newCron,
    newCwd,
    newDailyTime,
    newGovernance,
    newInterval,
    newKind,
    newName,
    newPollCmd,
    newPrompt,
    newWatchPath,
    noiseRules,
    onClose,
    t,
    toast,
    upsertNativeSchedule,
    upsertTrigger,
  ]);

  return (
    <Modal
      title={isEdit ? t("modalEditTitle") : t("modalNewTitle")}
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Modal.Content>
        <View style={modalStyles.colGap12}>
          <View style={modalStyles.colGap10}>
            <Text style={labelStyle}>{t("fieldName")}</Text>
            <TextInput
              value={newName}
              onChangeText={setNewName}
              placeholder="例如：每日早间汇总"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[modalStyles.modalInput, inputThemeStyle]}
            />

            {!editingSchedule ? (
              <>
                <Text style={labelStyle}>{t("fieldKind")}</Text>
                <View style={modalStyles.rowWrapGap6}>
                  {TRIGGER_KIND_OPTIONS.map((k) => {
                    const active = newKind === k;
                    return (
                      <Pressable
                        key={k}
                        accessibilityRole="button"
                        onPress={() => setNewKind(k)}
                        style={[
                          modalStyles.optionChip,
                          {
                            backgroundColor: active
                              ? theme.colors.accent
                              : theme.colors.surface2,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            modalStyles.text12Semi,
                            {
                              color: active
                                ? theme.colors.accentForeground
                                : theme.colors.foreground,
                            },
                          ]}
                        >
                          {t(KIND_LABEL_KEYS[k])}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </>
            ) : null}

            {newKind === "schedule" ? (
              <View style={modalStyles.rowCenterGap6}>
                <Icon name="RefreshCw" size={12} color={theme.colors.accent} />
                <Text style={[modalStyles.text11, { color: theme.colors.accent }]}>
                  {t("modalScheduleSyncHint")}
                </Text>
              </View>
            ) : null}

            {newKind === "file_watch" ? (
              <>
                <Text style={labelStyle}>{t("fieldTargetPath")}</Text>
                <TextInput
                  value={newWatchPath}
                  onChangeText={setNewWatchPath}
                  style={[modalStyles.modalInput, inputThemeStyle]}
                />
              </>
            ) : null}

            {newKind === "poll_command" ? (
              <>
                <Text style={labelStyle}>{t("fieldPollCmd")}</Text>
                <TextInput
                  value={newPollCmd}
                  onChangeText={setNewPollCmd}
                  placeholder="ls -la 00-Inbox 或 https://api.example.com/status"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={[modalStyles.modalInput, inputThemeStyle]}
                />
              </>
            ) : null}

            {newKind === "schedule" ? (
              <>
                <Text style={labelStyle}>{t("fieldDailyTime")}</Text>
                <TextInput
                  value={newDailyTime}
                  onChangeText={setNewDailyTime}
                  placeholder="08:30"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={[modalStyles.modalInput, inputThemeStyle]}
                />
                <Text style={labelStyle}>{t("fieldCronExpr")}</Text>
                <TextInput
                  value={newCron}
                  onChangeText={setNewCron}
                  placeholder="例如：30 9,21 * * *"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={[modalStyles.modalInput, inputThemeStyle]}
                />
              </>
            ) : null}

            {newKind === "poll_command" ||
            (newKind === "schedule" && !newDailyTime.trim() && !newCron.trim()) ? (
              <>
                <Text style={labelStyle}>{t("fieldInterval")}</Text>
                <TextInput
                  value={newInterval}
                  onChangeText={setNewInterval}
                  style={[modalStyles.modalInput, inputThemeStyle]}
                />
              </>
            ) : null}

            {!editingSchedule ? (
              <>
                <Text style={labelStyle}>{t("fieldGovernance")}</Text>
                <View style={modalStyles.rowWrapGap6}>
                  {GOVERNANCE_OPTIONS.map((g) => {
                    const active = newGovernance === g;
                    return (
                      <Pressable
                        key={g}
                        accessibilityRole="button"
                        onPress={() => setNewGovernance(g)}
                        style={[
                          modalStyles.optionChip,
                          {
                            backgroundColor: active
                              ? theme.colors.accent
                              : theme.colors.surface2,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            modalStyles.text12,
                            {
                              color: active
                                ? theme.colors.accentForeground
                                : theme.colors.foreground,
                            },
                          ]}
                        >
                          {t(GOV_LABEL_KEYS[g])}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </>
            ) : null}

            <Text style={labelStyle}>{t("fieldCwd")}</Text>
            {knownWorkspaces.length > 0 ? (
              <View style={modalStyles.rowWrapGap6}>
                {knownWorkspaces.slice(0, 5).map((ws) => (
                  <Pressable
                    key={ws.cwd}
                    accessibilityRole="button"
                    onPress={() => setNewCwd(ws.cwd)}
                    style={[
                      modalStyles.quickChip,
                      {
                        borderColor:
                          newCwd === ws.cwd ? theme.colors.accent : theme.colors.border,
                        backgroundColor: theme.colors.surface2,
                      },
                    ]}
                  >
                    <Icon name="Folder" size={11} color={theme.colors.foregroundMuted} />
                    <Text style={[modalStyles.text11, { color: theme.colors.foreground }]}>
                      {ws.label}
                    </Text>
                  </Pressable>
                ))}
              </View>
            ) : null}
            <TextInput
              value={newCwd}
              onChangeText={setNewCwd}
              style={[modalStyles.modalInput, inputThemeStyle]}
            />

            <Text style={labelStyle}>{t("fieldPrompt")}</Text>
            <TextInput
              value={newPrompt}
              onChangeText={setNewPrompt}
              multiline
              placeholder="说明触发后需要检查什么、遇到什么情况发送提醒…"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[modalStyles.modalTextarea, inputThemeStyle]}
            />

            {isEdit && noiseRules.length > 0 ? (
              <View style={modalStyles.colGap6}>
                <Text style={labelStyle}>{t("noiseRulesLabel")}</Text>
                <View style={modalStyles.rowWrapGap6}>
                  {noiseRules.map((rule, idx) => (
                    <Pressable
                      key={`${idx}-${rule}`}
                      accessibilityRole="button"
                      onPress={() =>
                        setNoiseRules((prev) => prev.filter((_, i) => i !== idx))
                      }
                      style={[
                        modalStyles.microActionBtn,
                        {
                          borderColor: theme.colors.border,
                          backgroundColor: theme.colors.surface2,
                        },
                      ]}
                    >
                      <Text style={[modalStyles.text11, { color: theme.colors.foreground }]}>
                        {rule}
                      </Text>
                      <Icon name="X" size={11} color={theme.colors.foregroundMuted} />
                    </Pressable>
                  ))}
                </View>
              </View>
            ) : null}
          </View>

          <Pressable
            accessibilityRole="button"
            onPress={() => void handleSave()}
            style={[modalStyles.primaryFullBtn, { backgroundColor: theme.colors.accent }]}
          >
            <Text style={[modalStyles.text14Bold, { color: theme.colors.accentForeground }]}>
              {isEdit ? t("saveChangesBtn") : t("createBtn")}
            </Text>
          </Pressable>
        </View>
      </Modal.Content>
    </Modal>
  );
});
