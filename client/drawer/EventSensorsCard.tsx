import { useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  probeEventSensorsRpc,
  updateEventSensorRpc,
  type EventSensorState,
  type UpdateEventSensorInput,
} from "../../shared/contracts";
import type { TranslateFn } from "../ConsoleModals";
import { formatShortTime } from "../helpers";
import {
  applyEventSensorsSnapshot,
  applyUpdatedEventSensor,
  useBotSelector,
} from "../store";
import {
  DrawerCard,
  DrawerInsetCard,
  drawerStyles,
  DrawerSwitch,
  PillBadge,
  SmallBtn,
  type PluginTheme,
} from "./shared";

const SENSOR_NAMES = { gmail: "sensorGmail", qq_email: "sensorQqEmail" } as const;
const SENSOR_STATUSES = {
  ready: "sensorReady",
  unconfigured: "sensorUnconfigured",
  error: "sensorError",
} as const;

const EventSensorRow = memo(function EventSensorRow({
  sensor,
  theme,
  t,
  busy,
  onUpdate,
}: {
  sensor: EventSensorState;
  theme: PluginTheme;
  t: TranslateFn;
  busy: boolean;
  onUpdate: (input: UpdateEventSensorInput) => void;
}) {
  const [showMuteRules, setShowMuteRules] = useState(false);
  const name = t(SENSOR_NAMES[sensor.kind]);
  const isWebhook = (sensor.mode ?? "poll") === "webhook";
  const isWebhookReady = isWebhook && sensor.availability === "ready";
  const unconfigured = sensor.availability === "unconfigured";
  const statusColor = {
    ready: theme.colors.statusSuccess,
    unconfigured: theme.colors.foregroundMuted,
    error: theme.colors.statusWarning,
  }[sensor.availability];
  const mutedColor = theme.colors.foregroundMuted;
  const note = sensor.availabilityNote || (unconfigured ? t("sensorSetupRequired") : undefined);

  return (
    <DrawerInsetCard theme={theme}>
      <View style={drawerStyles.rowBetween}>
        <View style={[drawerStyles.rowWrapGap6, drawerStyles.flex1]}>
          <Text style={[drawerStyles.text12Bold, { color: theme.colors.foreground }]}>
            {name}
          </Text>
          <PillBadge
            theme={theme}
            label={t(SENSOR_STATUSES[sensor.availability])}
            color={statusColor}
            bold
            dotColor={isWebhookReady ? theme.colors.statusSuccess : undefined}
          />
          <PillBadge
            theme={theme}
            label={t(isWebhook ? "sensorModeWebhook" : "sensorModePoll")}
            color={isWebhook ? theme.colors.accent : mutedColor}
          />
        </View>
        <DrawerSwitch
          enabled={sensor.enabled}
          disabled={unconfigured || busy}
          label={name}
          theme={theme}
          onToggle={() => onUpdate({ id: sensor.id, enabled: !sensor.enabled })}
        />
      </View>

      <Text numberOfLines={1} style={[drawerStyles.text11, { color: mutedColor }]}>
        {t("sensorSummary", {
          time: sensor.lastCheckedAt
            ? formatShortTime(sensor.lastCheckedAt)
            : t("sensorNeverChecked"),
          filtered: sensor.filteredCount,
          notified: sensor.notifiedCount,
        })}
      </Text>

      {isWebhook ? (
        <Text selectable style={[drawerStyles.text11, { color: mutedColor }]}>
          {t("sensorWebhookEndpointHint")}
        </Text>
      ) : null}

      {sensor.availability !== "ready" && note ? (
        <Text style={[drawerStyles.text11, { color: mutedColor }]}>{note}</Text>
      ) : null}

      <View style={drawerStyles.rowWrapGap6}>
        <SmallBtn
          theme={theme}
          label={t(isWebhook ? "sensorSwitchToPoll" : "sensorSwitchToWebhook")}
          disabled={busy}
          onPress={() => onUpdate({ id: sensor.id, mode: isWebhook ? "poll" : "webhook" })}
        />
      </View>

      {sensor.muteRules.length > 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: showMuteRules }}
          onPress={() => setShowMuteRules((shown) => !shown)}
          style={[drawerStyles.rowCenterGap6, { alignSelf: "flex-start", paddingVertical: 4 }]}
        >
          <Text style={[drawerStyles.text11Bold, { color: mutedColor }]}>
            {t("sensorMuteRules", { count: sensor.muteRules.length })}
          </Text>
          <Icon
            name={showMuteRules ? "ChevronUp" : "ChevronDown"}
            size={12}
            color={mutedColor}
          />
        </Pressable>
      ) : null}

      {showMuteRules && sensor.muteRules.length > 0 ? (
        <View style={drawerStyles.rowWrapGap6}>
          {sensor.muteRules.map((rule) => (
            <SmallBtn
              key={rule}
              theme={theme}
              label={rule}
              trailingIcon="X"
              iconSize={12}
              color={mutedColor}
              surface="transparent"
              disabled={busy}
              accessibilityLabel={t("sensorRemoveMute", { rule })}
              style={{ maxWidth: "100%" }}
              onPress={() => onUpdate({ id: sensor.id, removeMuteRule: rule })}
            />
          ))}
        </View>
      ) : null}
    </DrawerInsetCard>
  );
});

export const EventSensorsCard = memo(function EventSensorsCard({
  theme,
  t,
}: {
  theme: PluginTheme;
  t: TranslateFn;
}) {
  const sensors = useBotSelector((snapshot) => snapshot.sensors);
  const updateSensor = useRpc(updateEventSensorRpc);
  const probeSensors = useRpc(probeEventSensorsRpc);
  const toast = useToast();
  const inFlight = useRef(false);
  const [pending, setPending] = useState<"probe" | "update" | null>(null);

  const runSensorAction = useCallback(
    async (input?: UpdateEventSensorInput) => {
      if (inFlight.current) return;
      inFlight.current = true;
      setPending(input ? "update" : "probe");
      try {
        if (input) {
          const updated = await updateSensor(input);
          applyUpdatedEventSensor(updated);
          if (input.mode) {
            const sensorName = t(SENSOR_NAMES[updated.kind]);
            toast.show(
              t(
                input.mode === "webhook"
                  ? "sensorModeSwitchedWebhook"
                  : "sensorModeSwitchedPoll",
                { name: sensorName },
              ),
              { variant: "success" },
            );
          }
        } else {
          const res = await probeSensors({});
          if (res.sensors) applyEventSensorsSnapshot(res.sensors);
        }
      } catch {
        toast.error(t(input ? "sensorUpdateFailed" : "sensorProbeFailed"));
      } finally {
        inFlight.current = false;
        setPending(null);
      }
    },
    [probeSensors, t, toast, updateSensor],
  );

  return (
    <DrawerCard theme={theme}>
      <View style={drawerStyles.rowBetween}>
        <Text style={[drawerStyles.title14, { color: theme.colors.foreground }]}>
          {t("sensorTitle")}
        </Text>
        <SmallBtn
          theme={theme}
          icon="RefreshCw"
          iconSize={12}
          label={t(pending === "probe" ? "sensorRefreshing" : "sensorRefresh")}
          color={theme.colors.foregroundMuted}
          surface="transparent"
          bold
          disabled={pending !== null}
          busy={pending === "probe"}
          onPress={() => void runSensorAction()}
        />
      </View>
      {sensors?.length ? (
        sensors.map((sensor) => (
          <EventSensorRow
            key={sensor.id}
            sensor={sensor}
            theme={theme}
            t={t}
            busy={pending !== null}
            onUpdate={runSensorAction}
          />
        ))
      ) : (
        <Text style={[drawerStyles.text11, { color: theme.colors.foregroundMuted }]}>
          {t("sensorEmpty")}
        </Text>
      )}
    </DrawerCard>
  );
});
