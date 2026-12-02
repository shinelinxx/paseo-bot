import { useTranslation, type PluginScreenProps } from "@getpaseo/plugin/client";
import { StyleSheet } from "react-native";
import type { CatalogProvider } from "../../shared/contracts";
import { messages } from "../i18n";

export type PluginTheme = PluginScreenProps["theme"];

function useBotTranslation() {
  return useTranslation(messages);
}
export type TranslateFn = ReturnType<typeof useBotTranslation>["t"];

export function resolveModelLabel(
  providerModel: string | null | undefined,
  providers: readonly CatalogProvider[],
): string {
  const clean = providerModel?.trim();
  if (!clean) return "";
  const [provId, modelId] = clean.includes("/") ? clean.split("/", 2) : [clean, ""];
  const prov = providers.find((p) => p.id === provId);
  if (prov && modelId) {
    const model = prov.models.find((m) => m.id === modelId);
    if (model) return model.label;
  }
  return modelId || clean;
}

export const modalStyles = StyleSheet.create({
  colGap6: { gap: 6 },
  colGap10: { gap: 10 },
  colGap12: { gap: 12 },
  rowCenterGap6: { flexDirection: "row", alignItems: "center", gap: 6 },
  rowWrapGap6: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 },
  modalInput: { borderWidth: 1, borderRadius: 8, padding: 10 },
  modalTextarea: { borderWidth: 1, borderRadius: 8, padding: 10, minHeight: 88 },
  memoryTextarea: { borderWidth: 1, borderRadius: 8, padding: 12, minHeight: 240, fontSize: 13 },
  primaryFullBtn: { paddingVertical: 11, borderRadius: 9, alignItems: "center" },
  optionChip: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8 },
  quickChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1,
  },
  microActionBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
  },
  pickerContentContainer: {
    paddingHorizontal: 0,
    paddingTop: 0,
    paddingBottom: 16,
    gap: 0,
  },
  pickerSearchBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 20,
    paddingVertical: 11,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  pickerSearchInput: {
    flex: 1,
    fontSize: 15,
    paddingVertical: 2,
    borderWidth: 0,
    backgroundColor: "transparent",
  },
  pickerIconBtn: {
    padding: 4,
    alignItems: "center",
    justifyContent: "center",
  },
  pickerFlatRow: {
    minHeight: 50,
    paddingHorizontal: 20,
    paddingVertical: 13,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  pickerRowLeft: {
    flex: 1,
    flexDirection: "row",
    alignItems: "baseline",
    gap: 8,
  },
  pickerPrimaryText: {
    fontSize: 15.5,
    fontWeight: "400",
    flexShrink: 1,
  },
  pickerSecondaryText: {
    fontSize: 13,
    fontWeight: "400",
  },
  pickerEmptyWrap: {
    paddingHorizontal: 20,
    paddingVertical: 20,
  },
  pickerEmptyText: {
    fontSize: 14,
  },
  text11: { fontSize: 11 },
  text12: { fontSize: 12 },
  text12Semi: { fontSize: 12, fontWeight: "600" },
  text14Bold: { fontSize: 14, fontWeight: "700" },
});
