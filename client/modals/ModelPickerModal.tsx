import { Icon, Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { memo, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { CatalogProvider } from "../../shared/contracts";
import { modalStyles, type PluginTheme, type TranslateFn } from "./shared";

const PickerOptionRow = memo(function PickerOptionRow({
  primary,
  secondary,
  selected,
  theme,
  onPress,
}: {
  primary: string;
  secondary?: string;
  selected: boolean;
  theme: PluginTheme;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => [
        modalStyles.pickerFlatRow,
        { backgroundColor: pressed ? theme.colors.surface1 : "transparent" },
      ]}
    >
      <View style={modalStyles.pickerRowLeft}>
        <Text
          numberOfLines={1}
          style={[modalStyles.pickerPrimaryText, { color: theme.colors.foreground }]}
        >
          {primary}
        </Text>
        {secondary ? (
          <Text
            numberOfLines={1}
            style={[
              modalStyles.pickerSecondaryText,
              { color: theme.colors.foregroundMuted },
            ]}
          >
            {secondary}
          </Text>
        ) : null}
      </View>
      {selected ? <Icon name="Check" size={17} color={theme.colors.foreground} /> : null}
    </Pressable>
  );
});

export const ModelPickerModal = memo(function ModelPickerModal({
  title,
  allowAuto = true,
  selectedProvider,
  defaultProvider,
  tierDefaults,
  providers,
  loading,
  theme,
  t,
  onSelect,
  onRefresh,
  onClose,
}: {
  title?: string;
  allowAuto?: boolean;
  selectedProvider: string | null;
  defaultProvider: string;
  tierDefaults?: readonly string[];
  providers: readonly CatalogProvider[];
  loading: boolean;
  theme: PluginTheme;
  t: TranslateFn;
  onSelect: (providerModel: string | null) => void;
  onRefresh: () => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");

  const defaultPairSet = useMemo(() => {
    const set = new Set<string>();
    if (defaultProvider.trim()) set.add(defaultProvider.trim());
    for (const item of tierDefaults ?? []) {
      if (item.trim()) set.add(item.trim());
    }
    return set;
  }, [defaultProvider, tierDefaults]);

  const normalizedQuery = query.trim().toLowerCase();

  const showAutoRow = useMemo(() => {
    if (!allowAuto) return false;
    if (!normalizedQuery) return true;
    const autoHay =
      `${t("modelPickerAutoTitle")} ${t("modelPickerAutoSub")} auto l0 l1 l2 l3`.toLowerCase();
    return autoHay.includes(normalizedQuery);
  }, [allowAuto, normalizedQuery, t]);

  const flatEntries = useMemo(() => {
    const items: Array<{ pair: string; displayTitle: string; isDefault: boolean }> = [];
    const seen = new Set<string>();
    for (const prov of providers) {
      for (const m of prov.models) {
        const pair = `${prov.id}/${m.id}`;
        if (seen.has(pair)) continue;
        seen.add(pair);
        if (normalizedQuery) {
          const hay = `${prov.label} ${prov.id} ${m.label} ${m.id} ${pair}`.toLowerCase();
          if (!hay.includes(normalizedQuery)) continue;
        }
        items.push({
          pair,
          displayTitle: `${prov.label} · ${m.label}`,
          isDefault: Boolean(m.isDefault || defaultPairSet.has(pair)),
        });
      }
    }
    const cleanSelected = selectedProvider?.trim();
    if (
      cleanSelected &&
      !seen.has(cleanSelected) &&
      (!normalizedQuery || cleanSelected.toLowerCase().includes(normalizedQuery))
    ) {
      items.unshift({
        pair: cleanSelected,
        displayTitle: cleanSelected,
        isDefault: defaultPairSet.has(cleanSelected),
      });
    }
    return items;
  }, [defaultPairSet, normalizedQuery, providers, selectedProvider]);

  const emptyMessage =
    loading && providers.length === 0
      ? t("modelPickerLoading")
      : providers.length === 0
        ? t("modelPickerEmpty")
        : flatEntries.length === 0 && !showAutoRow
          ? t("modelPickerNoMatch")
          : null;

  return (
    <Modal
      title={title || t("modelPickerTitle")}
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Modal.Content contentContainerStyle={modalStyles.pickerContentContainer}>
        <View
          style={[modalStyles.pickerSearchBar, { borderBottomColor: theme.colors.border }]}
        >
          <Icon name="Search" size={16} color={theme.colors.foregroundMuted} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder={t("modelPickerSearchPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[modalStyles.pickerSearchInput, { color: theme.colors.foreground }]}
          />
          {query.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => setQuery("")}
              style={modalStyles.pickerIconBtn}
            >
              <Icon name="X" size={15} color={theme.colors.foregroundMuted} />
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("modelPickerRefresh")}
            disabled={loading}
            onPress={onRefresh}
            style={[modalStyles.pickerIconBtn, { opacity: loading ? 0.4 : 0.85 }]}
          >
            <Icon name="RefreshCw" size={15} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>

        {showAutoRow ? (
          <PickerOptionRow
            primary={t("modelPickerAutoTitle")}
            secondary={t("modelPickerAutoSub")}
            selected={!selectedProvider}
            theme={theme}
            onPress={() => {
              onSelect(null);
              onClose();
            }}
          />
        ) : null}

        {emptyMessage ? (
          <View style={modalStyles.pickerEmptyWrap}>
            <Text
              style={[modalStyles.pickerEmptyText, { color: theme.colors.foregroundMuted }]}
            >
              {emptyMessage}
            </Text>
          </View>
        ) : (
          flatEntries.map((entry) => (
            <PickerOptionRow
              key={entry.pair}
              primary={entry.displayTitle}
              secondary={entry.isDefault ? t("modelPickerDefault") : undefined}
              selected={selectedProvider === entry.pair}
              theme={theme}
              onPress={() => {
                onSelect(entry.pair);
                onClose();
              }}
            />
          ))
        )}
      </Modal.Content>
    </Modal>
  );
});
