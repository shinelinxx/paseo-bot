import {
  useRpc,
  useSettings,
  useTranslation,
  type PluginSurfaceProps,
  type SettingsState,
} from "@getpaseo/plugin/client";
import {
  copyText,
  Loading,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import {
  getVoiceAlertStatusRpc,
  listModelsRpc,
  testChannelBridgeRpc,
  testVoiceAlertRpc,
  updateButlerProfileRpc,
  type CatalogProvider,
} from "../shared/contracts";
import { paseoBotSettings, type BotSettings } from "../shared/settings";
import {
  ModelPickerModal,
  resolveModelLabel,
  type TranslateFn,
} from "./ConsoleModals";
import { messages } from "./i18n";
import { optimisticUpdateButlerProfile } from "./store";

const styles = StyleSheet.create({
  errorWrap: { padding: 16, gap: 12 },
  container: { gap: 20 },
  bridgeTokenField: { flex: 1, minWidth: 0, gap: 4 },
  bridgeTokenInput: { width: "100%", borderWidth: 1, borderRadius: 8, padding: 8 },
  bridgeTokenActions: { flexDirection: "row", flexWrap: "wrap", gap: 4 },
  bridgeTokenAction: { paddingVertical: 8, paddingHorizontal: 6 },
  voiceAlertDiagnostic: { paddingHorizontal: 14, paddingBottom: 10 },
  voiceAlertDiagnosticText: { fontSize: 12, lineHeight: 17 },
});

type ModelSettingKey =
  | "fastProvider"
  | "fastFallbackProvider"
  | "execProvider"
  | "deepProvider";

type BridgeField =
  | "channelBridgeEnabled"
  | "channelBridgeOutboundUrl"
  | "channelBridgeOutboundToken"
  | "channelBridgeInboundToken"
  | "approvalPublicBaseUrl"
  | "channelBridgeQuietHoursEnabled"
  | "channelBridgeQuietHoursStart"
  | "channelBridgeQuietHoursEnd";
type BridgeDraft = Partial<Pick<BotSettings, BridgeField>>;
type VoiceAlertField =
  | "voiceAlertEnabled"
  | "voiceAlertBaseUrl"
  | "voiceAlertToken"
  | "voiceAlertApprovalEscalateMin"
  | "voiceAlertAutoOnCriticalError";
type VoiceAlertDraft = Partial<Pick<BotSettings, VoiceAlertField>>;
type ReadySettings = Extract<SettingsState<typeof paseoBotSettings.schema>, { status: "ready" }>;

const CLOCK_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function BridgeTokenField({ label, hint, value, disabled, onChange, theme, t }: {
  label: string;
  hint: string;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
  theme: PluginSurfaceProps["theme"];
  t: TranslateFn;
}) {
  const [visible, setVisible] = useState(false);
  const toast = useToast();

  const generate = () => {
    try {
      const bytes = globalThis.crypto.getRandomValues(new Uint8Array(32));
      onChange(Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(""));
      setVisible(false);
    } catch {
      toast.error(t("bridgeGenerateUnavailable"));
    }
  };

  const copy = async () => {
    try {
      await copyText(value.trim());
      toast.show(t("bridgeCopied"), { variant: "success" });
    } catch {
      toast.error(t("bridgeCopyFailed"));
    }
  };

  const actions = [
    { label: t(visible ? "bridgeHide" : "bridgeShow"), run: () => setVisible(!visible), disabled: !value },
    { label: t("bridgeGenerate"), run: generate, disabled },
    { label: t("bridgeCopy"), run: () => void copy(), disabled: !value.trim() },
  ];

  return (
    <SettingsRow label={label} hint={hint}>
      <View style={styles.bridgeTokenField}>
        <TextInput
          accessibilityLabel={label}
          value={value}
          onChangeText={onChange}
          editable={!disabled}
          secureTextEntry={!visible}
          autoCapitalize="none"
          autoComplete="off"
          autoCorrect={false}
          spellCheck={false}
          style={[styles.bridgeTokenInput, { color: theme.colors.foreground, borderColor: theme.colors.border }]}
        />
        <View style={styles.bridgeTokenActions}>
          {actions.map((action) => (
            <Pressable
              key={action.label}
              accessibilityRole="button"
              accessibilityLabel={`${label} · ${action.label}`}
              accessibilityState={{ disabled: action.disabled }}
              disabled={action.disabled}
              onPress={action.run}
              style={styles.bridgeTokenAction}
            >
              <Text style={{ color: action.disabled ? theme.colors.foregroundMuted : theme.colors.accent }}>
                {action.label}
              </Text>
            </Pressable>
          ))}
        </View>
      </View>
    </SettingsRow>
  );
}

function ChannelBridgeSettings({ settings, theme }: {
  settings: ReadySettings;
  theme: PluginSurfaceProps["theme"];
}) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const testBridge = useRpc(testChannelBridgeRpc);
  const [patch, setPatch] = useState<BridgeDraft>({});
  const [pending, setPending] = useState<"save" | "test" | null>(null);
  const actionInFlight = useRef(false);
  const current = { ...settings.values, ...patch };
  const dirty = Object.keys(patch).length > 0;
  const busy = settings.saving || pending !== null;
  const outboundUrl = current.channelBridgeOutboundUrl.trim();

  const update = <Key extends BridgeField>(key: Key, value: BotSettings[Key]) => {
    setPatch((previous) => {
      if (value === settings.values[key]) {
        const next = { ...previous };
        delete next[key];
        return next;
      }
      return { ...previous, [key]: value };
    });
  };

  const save = async () => {
    if (busy || !dirty || actionInFlight.current) return;
    if (outboundUrl) {
      try {
        const url = new URL(outboundUrl);
        if (!url.hostname || !["http:", "https:"].includes(url.protocol)) throw new Error();
      } catch {
        toast.error(t("bridgeInvalidUrl"));
        return;
      }
    }
    const approvalPublicBaseUrl = current.approvalPublicBaseUrl.trim().replace(/\/+$/, "");
    if (approvalPublicBaseUrl) {
      try {
        const url = new URL(approvalPublicBaseUrl);
        if (!url.hostname || !["http:", "https:"].includes(url.protocol)) throw new Error();
      } catch {
        toast.error(t("bridgeInvalidApprovalUrl"));
        return;
      }
    }
    const start = current.channelBridgeQuietHoursStart.trim();
    const end = current.channelBridgeQuietHoursEnd.trim();
    if (!CLOCK_TIME.test(start) || !CLOCK_TIME.test(end)) {
      toast.error(t("bridgeInvalidTime"));
      return;
    }

    actionInFlight.current = true;
    setPending("save");
    try {
      const saved = await settings.save({
        ...current,
        channelBridgeOutboundUrl: outboundUrl,
        channelBridgeOutboundToken: current.channelBridgeOutboundToken.trim(),
        channelBridgeInboundToken: current.channelBridgeInboundToken.trim(),
        approvalPublicBaseUrl,
        channelBridgeQuietHoursStart: start,
        channelBridgeQuietHoursEnd: end,
      }, settings.revision);
      if (!saved) {
        toast.error(t("bridgeSaveFailed"));
        return;
      }
      setPatch({});
      toast.show(t("bridgeSaved"), { variant: "success" });
    } catch {
      toast.error(t("bridgeSaveFailed"));
    } finally {
      actionInFlight.current = false;
      setPending(null);
    }
  };

  const sendTest = async () => {
    if (busy || dirty || !outboundUrl || actionInFlight.current) return;
    actionInFlight.current = true;
    setPending("test");
    try {
      const result = await testBridge({});
      if (result.ok) {
        toast.show(t("bridgeTestSuccess"), { variant: "success" });
      } else {
        toast.error(result.statusCode === undefined
          ? t("bridgeTestFailed")
          : t("bridgeTestHttpError", { status: result.statusCode }));
      }
    } catch {
      toast.error(t("bridgeTestFailed"));
    } finally {
      actionInFlight.current = false;
      setPending(null);
    }
  };

  return (
    <SettingsSection title={t("bridgeTitle")}>
      <SettingsCard>
        <SettingsSwitch
          label={t("bridgeEnabled")}
          hint={t("bridgeEnabledHint")}
          value={current.channelBridgeEnabled}
          disabled={busy}
          onValueChange={(value) => update("channelBridgeEnabled", value)}
        />
        <SettingsInput
          label={t("bridgeOutboundUrl")}
          initialValue={current.channelBridgeOutboundUrl}
          placeholder="https://example.com/webhook"
          disabled={busy}
          onChangeText={(value) => update("channelBridgeOutboundUrl", value)}
        />
        <BridgeTokenField
          label={t("bridgeOutboundToken")}
          hint={t("bridgeOutboundTokenHint")}
          value={current.channelBridgeOutboundToken}
          onChange={(value) => update("channelBridgeOutboundToken", value)}
          disabled={busy}
          theme={theme}
          t={t}
        />
        <BridgeTokenField
          label={t("bridgeInboundToken")}
          hint={t("bridgeInboundTokenHint")}
          value={current.channelBridgeInboundToken}
          onChange={(value) => update("channelBridgeInboundToken", value)}
          disabled={busy}
          theme={theme}
          t={t}
        />
        <SettingsInput
          label={t("bridgeApprovalPublicBaseUrl")}
          hint={t("bridgeApprovalPublicBaseUrlHint")}
          initialValue={current.approvalPublicBaseUrl}
          placeholder="https://approve.example.com"
          disabled={busy}
          onChangeText={(value) => update("approvalPublicBaseUrl", value)}
        />
        <SettingsSwitch
          label={t("bridgeQuietHours")}
          hint={t("bridgeQuietHoursHint")}
          value={current.channelBridgeQuietHoursEnabled}
          disabled={busy}
          onValueChange={(value) => update("channelBridgeQuietHoursEnabled", value)}
        />
        <SettingsInput
          label={t("bridgeQuietStart")}
          initialValue={current.channelBridgeQuietHoursStart}
          placeholder="23:30"
          disabled={busy}
          onChangeText={(value) => update("channelBridgeQuietHoursStart", value)}
        />
        <SettingsInput
          label={t("bridgeQuietEnd")}
          initialValue={current.channelBridgeQuietHoursEnd}
          placeholder="08:00"
          disabled={busy}
          onChangeText={(value) => update("channelBridgeQuietHoursEnd", value)}
        />
        <SettingsAction
          label={t("bridgeSave")}
          actionLabel={t(pending === "save" ? "bridgeSaving" : "bridgeSaveAction")}
          disabled={busy || !dirty}
          onPress={() => void save()}
        />
        <SettingsAction
          label={t("bridgeTest")}
          hint={t("bridgeTestHint")}
          actionLabel={t(pending === "test" ? "bridgeTesting" : "bridgeTestAction")}
          disabled={busy || dirty || !outboundUrl}
          onPress={() => void sendTest()}
        />
      </SettingsCard>
    </SettingsSection>
  );
}

function VoiceAlertSettings({ settings, theme }: {
  settings: ReadySettings;
  theme: PluginSurfaceProps["theme"];
}) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const getVoiceAlertStatus = useRpc(getVoiceAlertStatusRpc);
  const testVoiceAlert = useRpc(testVoiceAlertRpc);
  const [patch, setPatch] = useState<VoiceAlertDraft>({});
  const [escalateMinInput, setEscalateMinInput] = useState<string | null>(null);
  const [pending, setPending] = useState<"save" | "status" | "dry_run" | null>(null);
  const [diagnostic, setDiagnostic] = useState<{
    tone: "muted" | "success" | "danger";
    text: string;
  } | null>(null);
  const actionInFlight = useRef(false);

  const current = { ...settings.values, ...patch };
  const escalateMinText =
    escalateMinInput ?? String(current.voiceAlertApprovalEscalateMin);
  const dirty =
    Object.keys(patch).length > 0 ||
    (escalateMinInput !== null &&
      escalateMinInput.trim() !== String(settings.values.voiceAlertApprovalEscalateMin));
  const busy = settings.saving || pending !== null;
  const savedBaseUrl = settings.values.voiceAlertBaseUrl.trim();
  const savedToken = settings.values.voiceAlertToken.trim();
  const savedEnabled = settings.values.voiceAlertEnabled;

  const update = <Key extends VoiceAlertField>(key: Key, value: BotSettings[Key]) => {
    setPatch((previous) => {
      if (value === settings.values[key]) {
        const next = { ...previous };
        delete next[key];
        return next;
      }
      return { ...previous, [key]: value };
    });
  };

  const save = async () => {
    if (busy || !dirty || actionInFlight.current) return;
    const baseUrl = current.voiceAlertBaseUrl.trim().replace(/\/+$/, "");
    if (baseUrl) {
      try {
        const parsed = new URL(baseUrl);
        if (!parsed.hostname || !["http:", "https:"].includes(parsed.protocol)) {
          throw new Error();
        }
      } catch {
        toast.error(t("voiceAlertInvalidUrl"));
        return;
      }
    }

    const rawMin = escalateMinText.trim();
    if (!/^\d+$/.test(rawMin)) {
      toast.error(t("voiceAlertInvalidMinutes"));
      return;
    }
    const parsedMin = Number.parseInt(rawMin, 10);
    if (!Number.isFinite(parsedMin) || parsedMin < 0 || parsedMin > 60) {
      toast.error(t("voiceAlertInvalidMinutes"));
      return;
    }

    actionInFlight.current = true;
    setPending("save");
    try {
      const saved = await settings.save(
        {
          ...current,
          voiceAlertBaseUrl: baseUrl,
          voiceAlertToken: current.voiceAlertToken.trim(),
          voiceAlertApprovalEscalateMin: parsedMin,
        },
        settings.revision,
      );
      if (!saved) {
        toast.error(t("voiceAlertSaveFailed"));
        return;
      }
      setPatch({});
      setEscalateMinInput(null);
      toast.show(t("voiceAlertSaved"), { variant: "success" });
    } catch {
      toast.error(t("voiceAlertSaveFailed"));
    } finally {
      actionInFlight.current = false;
      setPending(null);
    }
  };

  const checkStatus = async () => {
    if (busy || dirty || !savedBaseUrl || !savedToken || actionInFlight.current) return;
    actionInFlight.current = true;
    setPending("status");
    try {
      const res = await getVoiceAlertStatus({});
      if (res.ok && res.configured) {
        const phones = res.allowedPhonesMasked?.length
          ? res.allowedPhonesMasked.join(", ")
          : t("voiceAlertStatusNoPhones");
        const summary = t("voiceAlertStatusSummary", {
          used: res.dailyUsed ?? 0,
          max: res.dailyMax ?? 0,
          muted: t(res.muted ? "voiceAlertStatusMutedOn" : "voiceAlertStatusMutedOff"),
          phones,
        });
        setDiagnostic({ tone: "success", text: summary });
      } else {
        const msg =
          res.statusCode === 503
            ? t("voiceAlertStatusNotConfigured")
            : res.statusCode === 401
              ? t("voiceAlertStatusAuthError")
              : res.statusCode !== undefined
                ? t("voiceAlertStatusHttpError", { status: res.statusCode })
                : res.error || t("voiceAlertStatusUnreachable");
        setDiagnostic({ tone: "danger", text: msg });
        toast.error(msg);
      }
    } catch {
      const msg = t("voiceAlertStatusUnreachable");
      setDiagnostic({ tone: "danger", text: msg });
      toast.error(msg);
    } finally {
      actionInFlight.current = false;
      setPending(null);
    }
  };

  const runDryRun = async () => {
    if (
      busy ||
      dirty ||
      !savedEnabled ||
      !savedBaseUrl ||
      !savedToken ||
      actionInFlight.current
    ) {
      return;
    }
    actionInFlight.current = true;
    setPending("dry_run");
    try {
      const res = await testVoiceAlert({ dryRun: true });
      if (res.ok && (res.status === "dry_run" || res.status === "sent")) {
        const msg = t("voiceAlertDryRunSuccess", {
          phone: res.phoneMasked || t("voiceAlertStatusNoPhones"),
          ms: res.latencyMs ?? 0,
        });
        setDiagnostic({ tone: "success", text: msg });
        toast.show(msg, { variant: "success" });
      } else if (res.status === "suppressed") {
        const msg = t("voiceAlertDryRunSuppressed", {
          reason: res.reason || "suppressed",
        });
        setDiagnostic({ tone: "muted", text: msg });
        toast.show(msg, { variant: "warning" });
      } else {
        const msg =
          res.statusCode === 503
            ? t("voiceAlertDryRun503")
            : res.statusCode === 401
              ? t("voiceAlertDryRun401")
              : res.statusCode === 429
                ? t("voiceAlertDryRun429")
                : res.statusCode === 502
                  ? t("voiceAlertDryRun502")
                  : res.error || t("voiceAlertDryRunFailed");
        setDiagnostic({ tone: "danger", text: msg });
        toast.error(msg);
      }
    } catch {
      const msg = t("voiceAlertDryRunFailed");
      setDiagnostic({ tone: "danger", text: msg });
      toast.error(msg);
    } finally {
      actionInFlight.current = false;
      setPending(null);
    }
  };

  return (
    <SettingsSection title={t("voiceAlertTitle")}>
      <SettingsCard>
        <SettingsSwitch
          label={t("voiceAlertEnabled")}
          hint={t("voiceAlertEnabledHint")}
          value={current.voiceAlertEnabled}
          disabled={busy}
          onValueChange={(value) => update("voiceAlertEnabled", value)}
        />
        <SettingsInput
          label={t("voiceAlertBaseUrl")}
          hint={t("voiceAlertBaseUrlHint")}
          initialValue={current.voiceAlertBaseUrl}
          placeholder="http://127.0.0.1:18000"
          disabled={busy}
          onChangeText={(value) => update("voiceAlertBaseUrl", value)}
        />
        <BridgeTokenField
          label={t("voiceAlertToken")}
          hint={t("voiceAlertTokenHint")}
          value={current.voiceAlertToken}
          onChange={(value) => update("voiceAlertToken", value)}
          disabled={busy}
          theme={theme}
          t={t}
        />
        <SettingsInput
          label={t("voiceAlertEscalateMin")}
          hint={t("voiceAlertEscalateMinHint")}
          initialValue={escalateMinText}
          placeholder="5"
          disabled={busy}
          onChangeText={(value) => setEscalateMinInput(value)}
        />
        <SettingsSwitch
          label={t("voiceAlertAutoCritical")}
          hint={t("voiceAlertAutoCriticalHint")}
          value={current.voiceAlertAutoOnCriticalError}
          disabled={busy}
          onValueChange={(value) => update("voiceAlertAutoOnCriticalError", value)}
        />
        <SettingsAction
          label={t("voiceAlertSave")}
          actionLabel={t(pending === "save" ? "voiceAlertSaving" : "voiceAlertSaveAction")}
          disabled={busy || !dirty}
          onPress={() => void save()}
        />
        <SettingsAction
          label={t("voiceAlertStatusLabel")}
          hint={t("voiceAlertStatusHint")}
          actionLabel={t(
            pending === "status" ? "voiceAlertStatusLoading" : "voiceAlertStatusAction",
          )}
          disabled={busy || dirty || !savedBaseUrl || !savedToken}
          onPress={() => void checkStatus()}
        />
        <SettingsAction
          label={t("voiceAlertDryRunLabel")}
          hint={t("voiceAlertDryRunHint")}
          actionLabel={t(
            pending === "dry_run" ? "voiceAlertDryRunRunning" : "voiceAlertDryRunAction",
          )}
          disabled={busy || dirty || !savedEnabled || !savedBaseUrl || !savedToken}
          onPress={() => void runDryRun()}
        />
        {diagnostic ? (
          <View style={styles.voiceAlertDiagnostic}>
            <Text
              selectable
              style={[
                styles.voiceAlertDiagnosticText,
                {
                  color:
                    diagnostic.tone === "success"
                      ? theme.colors.statusSuccess
                      : diagnostic.tone === "danger"
                        ? theme.colors.statusDanger
                        : theme.colors.foregroundMuted,
                },
              ]}
            >
              {diagnostic.text}
            </Text>
          </View>
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}

export function BotSettingsScreen({ theme }: PluginSurfaceProps) {
  const { t } = useTranslation(messages);
  const settings = useSettings(paseoBotSettings);
  const listModels = useRpc(listModelsRpc);
  const updateButlerProfile = useRpc(updateButlerProfileRpc);
  const toast = useToast();
  const [draft, setDraft] = useState<BotSettings | null>(null);
  const [catalogProviders, setCatalogProviders] = useState<CatalogProvider[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [activePicker, setActivePicker] = useState<{
    field: ModelSettingKey;
    title: string;
  } | null>(null);
  const lastRevisionRef = useRef<string | null>(null);

  const readyValues = settings.status === "ready" ? settings.values : null;
  const readyRevision = settings.status === "ready" ? settings.revision : null;

  useEffect(() => {
    if (readyValues && readyRevision && readyRevision !== lastRevisionRef.current) {
      lastRevisionRef.current = readyRevision;
      setDraft(readyValues);
    }
  }, [readyRevision, readyValues]);

  const refreshCatalog = useCallback(
    async (force: boolean) => {
      setCatalogLoading(true);
      try {
        const res = await listModels({ refresh: force });
        setCatalogProviders(res.providers);
      } catch {
        // Ignore refresh error
      } finally {
        setCatalogLoading(false);
      }
    },
    [listModels],
  );

  useEffect(() => {
    void refreshCatalog(false);
  }, [refreshCatalog]);

  const patchImmediate = useCallback(
    async (patch: Partial<BotSettings>) => {
      if (settings.status !== "ready") return;
      const base = draft ?? settings.values;
      const next = { ...base, ...patch };
      setDraft(next);
      const ok = await settings.save(next, settings.revision);
      if (!ok && settings.saveError) {
        toast.error(settings.saveError);
      }
    },
    [draft, settings, toast],
  );

  const saveDraftFields = useCallback(async () => {
    if (settings.status !== "ready" || !draft) return;
    const normalized: BotSettings = {
      ...draft,
      butlerName: draft.butlerName.trim() || "Paseo Bot",
      userName: draft.userName.trim(),
    };
    setDraft(normalized);
    const ok = await settings.save(normalized, settings.revision);
    if (ok) {
      optimisticUpdateButlerProfile({
        butlerName: normalized.butlerName,
        userName: normalized.userName,
      });
      await updateButlerProfile({
        butlerName: normalized.butlerName,
        userName: normalized.userName,
      }).catch(() => undefined);
      toast.show("设置已保存", { variant: "success" });
    } else if (settings.saveError) {
      toast.error(settings.saveError);
    }
  }, [draft, settings, toast, updateButlerProfile]);

  const current = draft ?? (settings.status === "ready" ? settings.values : null);

  const openModelPicker = useCallback((field: ModelSettingKey, title: string) => {
    setActivePicker({ field, title });
  }, []);

  if (settings.status === "loading") {
    return <Loading />;
  }

  if (settings.status === "error" || settings.status === "invalid" || !current) {
    return (
      <View style={styles.errorWrap}>
        <Text style={{ color: theme.colors.statusDanger }}>
          Failed to load Paseo Bot settings:{" "}
          {settings.status === "error" || settings.status === "invalid"
            ? settings.error
            : ""}
        </Text>
        <SettingsCard>
          <SettingsAction
            label="Reset settings to defaults"
            actionLabel="Reset"
            onPress={() => void settings.reset()}
          />
        </SettingsCard>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <SettingsSection title="个人管家与称呼">
        <SettingsCard>
          <SettingsInput
            label="管家称呼"
            hint="显示在单流对话顶栏与输入框占位符，也可在对话中直接说「以后叫你小点」即时更改。"
            placeholder="Paseo Bot"
            initialValue={current.butlerName}
            onChangeText={(txt) =>
              setDraft((prev) => ({
                ...(prev ?? settings.values),
                butlerName: txt,
              }))
            }
          />
          <SettingsInput
            label="你的称呼（选填）"
            hint="管家在主动提醒与问候中如何自然称呼你（例如：辉）。"
            placeholder="例如：辉"
            initialValue={current.userName}
            onChangeText={(txt) =>
              setDraft((prev) => ({
                ...(prev ?? settings.values),
                userName: txt,
              }))
            }
          />
          <SettingsAction
            label="保存管家与用户称呼"
            actionLabel={settings.saving ? "保存中…" : "保存称呼"}
            disabled={settings.saving}
            onPress={() => void saveDraftFields()}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="L1–L3 分层模型分流">
        <SettingsCard>
          <SettingsAction
            label="L1 极速秒回模型"
            hint="用于日常寒暄、轻量问答、一句话改记忆与停提醒，追求毫秒级响应。"
            actionLabel={resolveModelLabel(current.fastProvider, catalogProviders)}
            onPress={() => openModelPicker("fastProvider", "选择 L1 极速秒回模型")}
          />
          <SettingsAction
            label="L1 极速备选模型"
            hint="当 L1 主选模型限流或不可用时自动无缝切换。"
            actionLabel={resolveModelLabel(current.fastFallbackProvider, catalogProviders)}
            onPress={() =>
              openModelPicker("fastFallbackProvider", "选择 L1 极速备选模型")
            }
          />
          <SettingsAction
            label="L2 主力查证模型"
            hint="用于调用工具/MCP 核查（邮箱、Cloudflare、工作区状态）与跨目录派活。"
            actionLabel={resolveModelLabel(current.execProvider, catalogProviders)}
            onPress={() => openModelPicker("execProvider", "选择 L2 主力查证模型")}
          />
          <SettingsAction
            label="L3 深度思考模型"
            hint="仅在开启「深度思考 · L3」或复杂规划、架构决策与长文深析时按需调用。"
            actionLabel={resolveModelLabel(current.deepProvider, catalogProviders)}
            onPress={() => openModelPicker("deepProvider", "选择 L3 深度思考模型")}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="自动运行与通知">
        <SettingsCard>
          <SettingsSwitch
            label="暂停全部后台自动规则"
            hint="开启后暂停文件监听、Webhook 与定时检查，不影响手动对话。"
            value={current.globalPaused}
            onValueChange={(v) => void patchImmediate({ globalPaused: v })}
          />
          <SettingsSwitch
            label="macOS 桌面通知"
            hint="有重要更新或操作需要确认时发送系统通知。"
            value={current.desktopNotify}
            onValueChange={(v) => void patchImmediate({ desktopNotify: v })}
          />
          <SettingsSwitch
            label="在普通对话中启用自动规则工具"
            hint="允许在任意工作区对话中直接用自然语言添加或修改自动规则。"
            value={current.injectToolsGlobally}
            onValueChange={(v) => void patchImmediate({ injectToolsGlobally: v })}
          />
          <SettingsInput
            label="每小时最大触发上限"
            hint="防止频繁事件连续消耗模型额度（1 - 200）。"
            initialValue={String(current.hourlyWakeLimit)}
            onChangeText={(txt) => {
              const parsed = Number.parseInt(txt, 10);
              if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 200) {
                setDraft((prev) => ({
                  ...(prev ?? settings.values),
                  hourlyWakeLimit: parsed,
                }));
              }
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="目录与本地 Webhook">
        <SettingsCard>
          <SettingsInput
            label="默认工作目录"
            initialValue={current.homeCwd}
            onChangeText={(txt) =>
              setDraft((prev) => ({ ...(prev ?? settings.values), homeCwd: txt.trim() }))
            }
          />
          <SettingsInput
            label="长期记忆文件路径（MEMORY.md）"
            hint="可指向本地 Obsidian 笔记文件，支持直接读写同步。"
            initialValue={current.memoryFilePath}
            onChangeText={(txt) =>
              setDraft((prev) => ({
                ...(prev ?? settings.values),
                memoryFilePath: txt.trim(),
              }))
            }
          />
          <SettingsSwitch
            label="开启本地 HTTP Webhook 接收"
            hint="仅监听本机 127.0.0.1，用于接收快捷指令或本地脚本回调。"
            value={current.webhookEnabled}
            onValueChange={(v) => void patchImmediate({ webhookEnabled: v })}
          />
          <SettingsInput
            label="本地 Webhook 端口"
            initialValue={String(current.webhookPort)}
            onChangeText={(txt) => {
              const parsed = Number.parseInt(txt, 10);
              if (Number.isFinite(parsed) && parsed >= 1024 && parsed <= 65535) {
                setDraft((prev) => ({
                  ...(prev ?? settings.values),
                  webhookPort: parsed,
                }));
              }
            }}
          />
          <SettingsInput
            label="Webhook 密钥（选填）"
            hint="填写后需在请求头携带 x-paseo-bot-secret 或 Authorization: Bearer"
            initialValue={current.webhookSecret}
            secureTextEntry
            onChangeText={(txt) =>
              setDraft((prev) => ({ ...(prev ?? settings.values), webhookSecret: txt }))
            }
          />
          <SettingsAction
            label="保存全部输入项设置"
            actionLabel={settings.saving ? "保存中…" : "保存设置"}
            disabled={settings.saving}
            onPress={() => void saveDraftFields()}
          />
        </SettingsCard>
      </SettingsSection>

      <ChannelBridgeSettings settings={settings} theme={theme} />
      <VoiceAlertSettings settings={settings} theme={theme} />

      {activePicker ? (
        <ModelPickerModal
          title={activePicker.title}
          allowAuto={false}
          selectedProvider={current[activePicker.field]}
          defaultProvider={current[activePicker.field]}
          providers={catalogProviders}
          loading={catalogLoading}
          theme={theme}
          t={t}
          onSelect={(value) => {
            if (!value) return;
            void patchImmediate({ [activePicker.field]: value });
          }}
          onRefresh={() => void refreshCatalog(true)}
          onClose={() => setActivePicker(null)}
        />
      ) : null}
    </View>
  );
}
