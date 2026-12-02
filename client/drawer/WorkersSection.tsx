import { useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  manageWorkerRpc,
  sendChatMessageRpc,
  tidySessionsRpc,
  type DelegatedWorker,
  type WorkerStatus,
} from "../../shared/contracts";
import type { TranslateFn } from "../ConsoleModals";
import {
  formatElapsedDuration,
  formatSmartTime,
  shortenPathForDisplay,
  type RelativeTimeLabels,
} from "../helpers";
import { optimisticRemoveWorker, useBotSelector } from "../store";
import {
  DrawerCard,
  DrawerEmptyBox,
  drawerStyles,
  SmallBtn,
  type PluginTheme,
} from "./shared";

const WORKER_LABEL_KEYS: Record<
  WorkerStatus,
  | "worker_running"
  | "worker_completed"
  | "worker_permission"
  | "worker_failed"
  | "worker_archived"
> = {
  running: "worker_running",
  completed: "worker_completed",
  permission: "worker_permission",
  failed: "worker_failed",
  archived: "worker_archived",
};

const LiveWorkerStatus = memo(function LiveWorkerStatus({
  startIso,
  prefix,
  color,
}: {
  startIso: string;
  prefix: string;
  color: string;
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [startIso]);
  const elapsed = formatElapsedDuration(startIso, nowMs);
  return (
    <Text style={[drawerStyles.text11Bold, { color }]}>
      {prefix}
      {elapsed ? ` · ${elapsed}` : ""}
    </Text>
  );
});

export const WorkersDrawerSection = memo(function WorkersDrawerSection({
  theme,
  timeLabels,
  t,
  onOpenAgent,
  onCloseDrawer,
}: {
  theme: PluginTheme;
  timeLabels: RelativeTimeLabels;
  t: TranslateFn;
  onOpenAgent: (agentId: string) => void;
  onCloseDrawer: () => void;
}) {
  const toast = useToast();
  const manageWorker = useRpc(manageWorkerRpc);
  const sendChatMessage = useRpc(sendChatMessageRpc);
  const tidySessions = useRpc(tidySessionsRpc);

  const workers = useBotSelector((s) => s.workers);
  const [tidying, setTidying] = useState(false);

  const hasFinished = useMemo(
    () => workers.some((w) => w.status !== "running" && w.status !== "permission"),
    [workers],
  );

  const handleTidy = useCallback(async () => {
    if (tidying) return;
    setTidying(true);
    toast.show(t("tidyRunningToast"), { variant: "info" });
    try {
      const res = await tidySessions({ mode: "preview" });
      if (res.actionCount > 0) {
        toast.show(t("tidyStagedToast", { count: res.actionCount }), {
          variant: "success",
        });
        onCloseDrawer();
      } else {
        toast.show(t("tidyCleanToast"), { variant: "info" });
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setTidying(false);
    }
  }, [onCloseDrawer, t, tidySessions, tidying, toast]);

  const handleRetry = useCallback(
    async (wrk: DelegatedWorker) => {
      try {
        await sendChatMessage({
          text: wrk.goal,
          cwd: wrk.cwd,
          providerOverride: wrk.provider || undefined,
          forceTier: "L2",
        });
        toast.show(t("wishSentToast"), { variant: "success" });
        onCloseDrawer();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    },
    [onCloseDrawer, sendChatMessage, t, toast],
  );

  return (
    <View style={{ gap: 12 }}>
      <DrawerCard theme={theme}>
        <View style={drawerStyles.rowBetween}>
          <View style={drawerStyles.flex1Gap2}>
            <Text style={[drawerStyles.title14, { color: theme.colors.foreground }]}>
              {t("drawerTidyCardTitle")}
            </Text>
            <Text style={[drawerStyles.text11, { color: theme.colors.foregroundMuted }]}>
              {t("drawerTidyCardDesc")}
            </Text>
          </View>
        </View>
        <Pressable
          accessibilityRole="button"
          disabled={tidying}
          onPress={() => void handleTidy()}
          style={[
            drawerStyles.primaryBtn,
            {
              alignSelf: "flex-start",
              backgroundColor: theme.colors.accent,
              opacity: tidying ? 0.6 : 1,
            },
          ]}
        >
          <Icon name="Layers" size={13} color={theme.colors.accentForeground} />
          <Text style={[drawerStyles.text12Bold, { color: theme.colors.accentForeground }]}>
            {t("drawerTidyBtn")}
          </Text>
        </Pressable>
      </DrawerCard>

      {hasFinished ? (
        <View style={drawerStyles.rowBetween}>
          <View />
          <SmallBtn
            theme={theme}
            icon="Trash2"
            color={theme.colors.foregroundMuted}
            surface="surface1"
            label={t("clearFinishedWorkers")}
            onPress={() => {
              optimisticRemoveWorker({ clearFinished: true });
              void manageWorker({ action: "clear_finished" }).then((res) => {
                if (res.ok) {
                  toast.show(
                    t("workersClearedToast", { count: res.removedCount ?? 0 }),
                    { variant: "info" },
                  );
                }
              });
            }}
          />
        </View>
      ) : null}

      {workers.length === 0 ? (
        <DrawerEmptyBox theme={theme} text={t("emptyWorkers")} />
      ) : (
        workers.map((wrk) => {
          const isRunning = wrk.status === "running" || wrk.status === "permission";
          const tone =
            wrk.status === "completed"
              ? theme.colors.statusSuccess
              : wrk.status === "failed"
                ? theme.colors.statusDanger
                : wrk.status === "permission"
                  ? theme.colors.statusWarning
                  : theme.colors.accent;
          return (
            <DrawerCard key={wrk.id} theme={theme}>
              <View style={drawerStyles.rowBetween}>
                <Text
                  style={[
                    drawerStyles.title14,
                    drawerStyles.flex1,
                    { color: theme.colors.foreground },
                  ]}
                >
                  {wrk.title}
                </Text>
                {isRunning ? (
                  <LiveWorkerStatus
                    startIso={wrk.createdAt}
                    prefix={t(WORKER_LABEL_KEYS[wrk.status])}
                    color={tone}
                  />
                ) : (
                  <Text style={[drawerStyles.text11Bold, { color: tone }]}>
                    {t(WORKER_LABEL_KEYS[wrk.status])}
                  </Text>
                )}
              </View>

              <Text style={[drawerStyles.text11, { color: theme.colors.foregroundMuted }]}>
                {shortenPathForDisplay(wrk.cwd)} ({wrk.isolation}) ·{" "}
                {formatSmartTime(wrk.updatedAt, timeLabels)}
              </Text>

              {wrk.summary ? (
                <Text
                  numberOfLines={3}
                  style={[drawerStyles.text12, { color: theme.colors.foreground }]}
                >
                  {wrk.summary}
                </Text>
              ) : null}

              <View style={drawerStyles.rowWrapGap6}>
                <SmallBtn
                  theme={theme}
                  icon="ArrowUpRight"
                  iconColor={theme.colors.foregroundMuted}
                  label={t("openAgent")}
                  onPress={() => onOpenAgent(wrk.agentId)}
                />
                {wrk.status === "failed" ? (
                  <SmallBtn
                    theme={theme}
                    icon="RotateCcw"
                    color={theme.colors.accent}
                    bold
                    label={t("retryWorker")}
                    onPress={() => void handleRetry(wrk)}
                  />
                ) : null}
                {isRunning ? (
                  <SmallBtn
                    theme={theme}
                    color={theme.colors.statusWarning}
                    label={t("stopWorker")}
                    onPress={() => {
                      void manageWorker({ action: "stop", workerId: wrk.id }).then(
                        (res) => {
                          if (res.ok) {
                            toast.show(t("workerStoppedToast"), { variant: "info" });
                          }
                        },
                      );
                    }}
                  />
                ) : (
                  <SmallBtn
                    theme={theme}
                    color={theme.colors.foregroundMuted}
                    label={t("removeWorker")}
                    onPress={() => {
                      optimisticRemoveWorker({ workerId: wrk.id });
                      void manageWorker({ action: "remove", workerId: wrk.id });
                    }}
                  />
                )}
              </View>
            </DrawerCard>
          );
        })
      )}
    </View>
  );
});
