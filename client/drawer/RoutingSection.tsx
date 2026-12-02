import { useSettings } from "@getpaseo/plugin/client";
import { memo } from "react";
import { Text, View } from "react-native";
import type { CatalogProvider } from "../../shared/contracts";
import { DEFAULT_BOT_SETTINGS, paseoBotSettings } from "../../shared/settings";
import { resolveModelLabel, type TranslateFn } from "../ConsoleModals";
import {
  setSelectedConsoleProvider,
  useBotSelector,
  useSelectedConsoleProvider,
} from "../store";
import {
  DrawerCard,
  DrawerInsetCard,
  drawerStyles,
  PillBadge,
  SmallBtn,
  type PluginTheme,
} from "./shared";

export const RoutingDrawerSection = memo(function RoutingDrawerSection({
  theme,
  modelProviders,
  t,
  onOpenModelPicker,
}: {
  theme: PluginTheme;
  modelProviders: readonly CatalogProvider[];
  t: TranslateFn;
  onOpenModelPicker: () => void;
}) {
  const settings = useSettings(paseoBotSettings);
  const selectedProvider = useSelectedConsoleProvider();

  const slice = useBotSelector((s) => ({
    telemetry: s.routingTelemetry,
    tierModels: s.tierModels,
  }));

  const cfg = settings.status === "ready" ? settings.values : DEFAULT_BOT_SETTINGS;
  const l1Model = slice.tierModels?.l1 || cfg.fastProvider;
  const l2Model = slice.tierModels?.l2 || cfg.execProvider;
  const l3Model = slice.tierModels?.l3 || cfg.deepProvider;
  const tel = slice.telemetry;

  const tiers = [
    {
      key: "L0",
      title: t("drawerTierL0Title"),
      modelText: t("drawerTierL0Desc"),
      hits: tel?.l0Hits ?? 0,
    },
    {
      key: "L1",
      title: t("drawerTierL1Title"),
      modelText: `${resolveModelLabel(l1Model, modelProviders)} (${l1Model})`,
      hits: tel?.l1Hits ?? 0,
    },
    {
      key: "L2",
      title: t("drawerTierL2Title"),
      modelText: `${resolveModelLabel(l2Model, modelProviders)} (${l2Model})`,
      hits: tel?.l2Hits ?? 0,
    },
    {
      key: "L3",
      title: t("drawerTierL3Title"),
      modelText: `${resolveModelLabel(l3Model, modelProviders)} (${l3Model})`,
      hits: tel?.l3Hits ?? 0,
    },
  ];

  return (
    <View style={{ gap: 12 }}>
      <DrawerCard theme={theme}>
        <Text style={[drawerStyles.title14, { color: theme.colors.foreground }]}>
          {t("drawerRoutingTitle")}
        </Text>

        {tiers.map((tier) => (
          <DrawerInsetCard key={tier.key} theme={theme} surface="surface2">
            <View style={drawerStyles.rowBetween}>
              <Text
                style={[
                  drawerStyles.text12Semi,
                  drawerStyles.flex1,
                  { color: theme.colors.foreground },
                ]}
              >
                {tier.title}
              </Text>
              <PillBadge
                theme={theme}
                label={t("drawerHitsBadge", { count: tier.hits })}
                color={theme.colors.accent}
                bold
                surface="surface1"
              />
            </View>
            <Text style={[drawerStyles.text11, { color: theme.colors.foregroundMuted }]}>
              {tier.modelText}
            </Text>
          </DrawerInsetCard>
        ))}

        {(tel?.fallbackCount ?? 0) > 0 || tel?.lastTier ? (
          <View style={{ gap: 2 }}>
            {tel?.lastTier ? (
              <Text style={[drawerStyles.text11, { color: theme.colors.foregroundMuted }]}>
                {t("drawerLastRouteLine", {
                  tier: tel.lastTier,
                  model: tel.lastModelUsed || "local",
                })}
                {tel.lastLatencyMs !== undefined ? ` (${tel.lastLatencyMs}ms)` : ""}
              </Text>
            ) : null}
            {(tel?.fallbackCount ?? 0) > 0 ? (
              <Text style={[drawerStyles.text11, { color: theme.colors.foregroundMuted }]}>
                {t("drawerFallbackLine", { count: tel?.fallbackCount ?? 0 })}
              </Text>
            ) : null}
          </View>
        ) : null}

        <View style={drawerStyles.rowWrapGap6}>
          <SmallBtn
            theme={theme}
            icon="Cpu"
            iconSize={12}
            iconColor={theme.colors.accent}
            label={t("drawerOpenModelPickerBtn")}
            semi
            borderColor={selectedProvider ? theme.colors.accent : theme.colors.border}
            onPress={onOpenModelPicker}
          />
          {selectedProvider ? (
            <SmallBtn
              theme={theme}
              label={t("drawerClearModelOverrideBtn")}
              color={theme.colors.foregroundMuted}
              onPress={() => setSelectedConsoleProvider(null)}
            />
          ) : null}
        </View>

        <Text style={[drawerStyles.text11, { color: theme.colors.foregroundMuted }]}>
          {t("drawerOpenSettingsHint")}
        </Text>
      </DrawerCard>
    </View>
  );
});
