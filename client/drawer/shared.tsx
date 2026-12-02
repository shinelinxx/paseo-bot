import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { memo, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from "react-native";

export type PluginTheme = PluginScreenProps["theme"];

export const drawerStyles = StyleSheet.create({
  rowBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  rowCenterGap6: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  rowCenterGap8: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  rowWrapGap6: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  flex1: { flex: 1 },
  flex1Gap2: { flex: 1, gap: 2 },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 999,
  },
  sectionChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
  },
  card: {
    padding: 13,
    borderRadius: 14,
    borderWidth: 1,
    gap: 8,
  },
  insetCard: {
    padding: 10,
    borderRadius: 10,
    borderWidth: 1,
    gap: 6,
  },
  emptyBox: {
    padding: 20,
    borderRadius: 14,
    borderWidth: 1,
    alignItems: "center",
  },
  ruleSwitchTrack: {
    width: 34,
    height: 19,
    borderRadius: 999,
    paddingHorizontal: 2,
    justifyContent: "center",
    borderWidth: 1,
  },
  ruleSwitchThumb: {
    width: 13,
    height: 13,
    borderRadius: 999,
  },
  primaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
  },
  smallBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5.5,
    borderRadius: 8,
    borderWidth: 1,
  },
  pillBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
  },
  searchBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 9,
    paddingHorizontal: 9,
    paddingVertical: 4,
  },
  searchInput: {
    flex: 1,
    fontSize: 12,
    paddingVertical: 2,
  },
  sectionLabel: {
    fontSize: 11.5,
    fontWeight: "700",
    letterSpacing: 0.2,
  },
  title14: { fontSize: 13.5, fontWeight: "700" },
  text12: { fontSize: 12, lineHeight: 17 },
  text12Semi: { fontSize: 12, fontWeight: "600" },
  text12Bold: { fontSize: 12, fontWeight: "700" },
  text11: { fontSize: 11, lineHeight: 15 },
  text11Bold: { fontSize: 11, fontWeight: "700" },
});

export const DrawerCard = memo(function DrawerCard({
  theme,
  dimmed = false,
  gap,
  style,
  children,
}: {
  theme: PluginTheme;
  dimmed?: boolean;
  gap?: number;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  return (
    <View
      style={[
        drawerStyles.card,
        {
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          ...(dimmed ? { opacity: 0.72 } : null),
          ...(gap !== undefined ? { gap } : null),
        },
        style,
      ]}
    >
      {children}
    </View>
  );
});

export const DrawerInsetCard = memo(function DrawerInsetCard({
  theme,
  surface = "transparent",
  dimmed = false,
  style,
  children,
}: {
  theme: PluginTheme;
  surface?: "transparent" | "surface2";
  dimmed?: boolean;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  return (
    <View
      style={[
        drawerStyles.insetCard,
        {
          borderColor: theme.colors.border,
          ...(surface === "surface2" ? { backgroundColor: theme.colors.surface2 } : null),
          ...(dimmed ? { opacity: 0.55 } : null),
        },
        style,
      ]}
    >
      {children}
    </View>
  );
});

export const DrawerEmptyBox = memo(function DrawerEmptyBox({
  theme,
  text,
}: {
  theme: PluginTheme;
  text: string;
}) {
  return (
    <View
      style={[
        drawerStyles.emptyBox,
        {
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
      ]}
    >
      <Text
        style={[
          drawerStyles.text12,
          { color: theme.colors.foregroundMuted, textAlign: "center" },
        ]}
      >
        {text}
      </Text>
    </View>
  );
});

export const PillBadge = memo(function PillBadge({
  theme,
  label,
  color,
  bold = false,
  surface = "surface2",
  dotColor,
  icon,
  maxWidthFull = false,
}: {
  theme: PluginTheme;
  label: string;
  color?: string;
  bold?: boolean;
  surface?: "surface1" | "surface2";
  dotColor?: string;
  icon?: string;
  maxWidthFull?: boolean;
}) {
  const textColor = color ?? theme.colors.foregroundMuted;
  return (
    <View
      style={[
        drawerStyles.pillBadge,
        {
          backgroundColor:
            surface === "surface1" ? theme.colors.surface1 : theme.colors.surface2,
          ...(maxWidthFull ? { flexShrink: 1, maxWidth: "100%" } : null),
        },
      ]}
    >
      {dotColor ? (
        <View style={[drawerStyles.statusDot, { backgroundColor: dotColor }]} />
      ) : null}
      {icon ? <Icon name={icon} size={10} color={textColor} /> : null}
      <Text
        numberOfLines={1}
        style={[
          bold ? drawerStyles.text11Bold : drawerStyles.text11,
          { color: textColor, ...(maxWidthFull ? { flexShrink: 1 } : null) },
        ]}
      >
        {label}
      </Text>
    </View>
  );
});

export const SmallBtn = memo(function SmallBtn({
  theme,
  label,
  icon,
  trailingIcon,
  iconSize = 11,
  color,
  iconColor,
  borderColor,
  surface = "surface2",
  bold = false,
  semi = false,
  disabled = false,
  busy = false,
  accessibilityLabel,
  hitSlop,
  style,
  onPress,
}: {
  theme: PluginTheme;
  label: string;
  icon?: string;
  trailingIcon?: string;
  iconSize?: number;
  color?: string;
  iconColor?: string;
  borderColor?: string;
  surface?: "surface1" | "surface2" | "transparent";
  bold?: boolean;
  semi?: boolean;
  disabled?: boolean;
  busy?: boolean;
  accessibilityLabel?: string;
  hitSlop?: number;
  style?: StyleProp<ViewStyle>;
  onPress: () => void;
}) {
  const fg = color ?? theme.colors.foreground;
  const resolvedBg =
    surface === "surface1"
      ? theme.colors.surface1
      : surface === "surface2"
        ? theme.colors.surface2
        : undefined;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={disabled || busy ? { disabled, busy } : undefined}
      disabled={disabled}
      hitSlop={hitSlop}
      onPress={onPress}
      style={[
        drawerStyles.smallBtn,
        {
          borderColor: borderColor ?? theme.colors.border,
          ...(resolvedBg ? { backgroundColor: resolvedBg } : null),
          ...(disabled ? { opacity: 0.55 } : null),
        },
        style,
      ]}
    >
      {icon ? <Icon name={icon} size={iconSize} color={iconColor ?? fg} /> : null}
      <Text
        numberOfLines={1}
        style={[
          semi ? drawerStyles.text12Semi : bold ? drawerStyles.text11Bold : drawerStyles.text11,
          { color: fg, flexShrink: 1 },
        ]}
      >
        {label}
      </Text>
      {trailingIcon ? (
        <Icon name={trailingIcon} size={iconSize} color={iconColor ?? fg} />
      ) : null}
    </Pressable>
  );
});

export const DrawerSwitch = memo(function DrawerSwitch({
  enabled,
  disabled = false,
  label,
  theme,
  onToggle,
}: {
  enabled: boolean;
  disabled?: boolean;
  label?: string;
  theme: PluginTheme;
  onToggle: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityState={{ checked: enabled, disabled }}
      disabled={disabled}
      hitSlop={8}
      onPress={onToggle}
      style={[
        drawerStyles.ruleSwitchTrack,
        {
          backgroundColor: enabled && !disabled ? theme.colors.accent : theme.colors.surface2,
          borderColor: enabled && !disabled ? theme.colors.accent : theme.colors.border,
          alignItems: enabled ? "flex-end" : "flex-start",
          opacity: disabled ? 0.55 : 1,
        },
      ]}
    >
      <View
        style={[
          drawerStyles.ruleSwitchThumb,
          {
            backgroundColor:
              enabled && !disabled
                ? theme.colors.accentForeground
                : theme.colors.foregroundMuted,
          },
        ]}
      />
    </Pressable>
  );
});

export const DrawerSearchBox = memo(function DrawerSearchBox({
  value,
  onChangeText,
  placeholder,
  theme,
  surface = "surface1",
}: {
  value: string;
  onChangeText: (text: string) => void;
  placeholder: string;
  theme: PluginTheme;
  surface?: "surface1" | "surface2";
}) {
  return (
    <View
      style={[
        drawerStyles.searchBox,
        {
          borderColor: value ? theme.colors.accent : theme.colors.border,
          backgroundColor:
            surface === "surface1" ? theme.colors.surface1 : theme.colors.surface2,
        },
      ]}
    >
      <Icon name="Search" size={12} color={theme.colors.foregroundMuted} />
      <TextInput
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor={theme.colors.foregroundMuted}
        style={[drawerStyles.searchInput, { color: theme.colors.foreground }]}
      />
      {value ? (
        <Pressable
          accessibilityRole="button"
          hitSlop={6}
          onPress={() => onChangeText("")}
        >
          <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
        </Pressable>
      ) : null}
    </View>
  );
});
