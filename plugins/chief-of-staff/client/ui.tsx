import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useMemo, useState } from "react";
import { ActivityIndicator, Platform, Pressable, Text, View } from "react-native";

import { fontSizes, lineHeightFor } from "./type-scale";

export const MONOSPACE = Platform.select({ ios: "Menlo", default: "monospace" });

export type Tone = "default" | "accent" | "danger";

const TIP_WIDTH = 220;

export function IconButton({
  icon,
  label,
  theme,
  onPress,
  tone = "default",
  disabled = false,
  showLabel = false,
  tooltip,
  accessibilityLabel,
}: {
  icon: string;
  label: string;
  theme: PluginTheme;
  onPress: () => void;
  tone?: Tone;
  disabled?: boolean;
  showLabel?: boolean;
  tooltip?: string;
  accessibilityLabel?: string;
}) {
  const [tipOpen, setTipOpen] = useState(false);
  const colors = theme.colors;
  const fonts = fontSizes(theme);
  const color =
    tone === "accent" ? colors.accentForeground : tone === "danger" ? colors.statusDanger : colors.foreground;
  const styles = useMemo(
    () => ({
      button: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        paddingHorizontal: showLabel ? 10 : 7,
        paddingVertical: 6,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: tone === "accent" ? colors.accent : colors.border,
        backgroundColor: tone === "accent" ? colors.accent : colors.surface1,
        opacity: disabled ? 0.5 : 1,
        maxWidth: "100%" as const,
      },
      label: { color, fontSize: fonts.small, fontWeight: "500" as const, flexShrink: 1 },
      tip: {
        position: "absolute" as const,
        bottom: 34,
        left: 0,
        width: TIP_WIDTH,
        zIndex: 20,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface2,
      },
      tipText: { color: colors.foreground, fontSize: fonts.small, fontWeight: "500" as const },
    }),
    [colors, fonts.small, tone, disabled, showLabel, color],
  );
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? tooltip ?? label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      onHoverIn={tooltip === undefined ? undefined : () => setTipOpen(true)}
      onHoverOut={tooltip === undefined ? undefined : () => setTipOpen(false)}
      style={styles.button}
    >
      <Icon name={icon} size={14} color={color} />
      {showLabel ? <Text style={styles.label}>{label}</Text> : null}
      {tooltip !== undefined && tipOpen ? (
        <View style={styles.tip} pointerEvents="none">
          <Text style={styles.tipText}>{tooltip}</Text>
        </View>
      ) : null}
    </Pressable>
  );
}

export function Segmented<Value extends string>({
  theme,
  value,
  options,
  onChange,
}: {
  theme: PluginTheme;
  value: Value;
  options: ReadonlyArray<{ value: Value; label: string }>;
  onChange: (value: Value) => void;
}) {
  const colors = theme.colors;
  const fonts = fontSizes(theme);
  const styles = useMemo(
    () => ({
      frame: {
        flexDirection: "row" as const,
        height: 28,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
        overflow: "hidden" as const,
      },
      segment: { justifyContent: "center" as const, paddingHorizontal: 10 },
      selected: { backgroundColor: colors.accent },
      label: { color: colors.foreground, fontSize: fonts.small, fontWeight: "500" as const },
      labelSelected: { color: colors.accentForeground, fontWeight: "600" as const },
    }),
    [colors, fonts.small],
  );
  return (
    <View style={styles.frame} accessibilityRole="tablist">
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <Pressable
            key={option.value}
            accessibilityRole="tab"
            accessibilityState={{ selected }}
            style={[styles.segment, selected ? styles.selected : null]}
            onPress={() => onChange(option.value)}
          >
            <Text style={[styles.label, selected ? styles.labelSelected : null]} numberOfLines={1}>
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const SMALL_SPINNER = 20;

export function Spinner({ size, color }: { size: number; color: string }) {
  return (
    <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
      <ActivityIndicator size="small" color={color} style={{ transform: [{ scale: size / SMALL_SPINNER }] }} />
    </View>
  );
}

export interface BannerAction {
  label: string;
  icon: string;
  onPress: () => void;
  disabled?: boolean;
}

export function Banner({
  theme,
  tone,
  text,
  action,
  actions,
}: {
  theme: PluginTheme;
  tone: "warning" | "danger" | "info";
  text: string;
  action?: BannerAction;
  actions?: readonly BannerAction[];
}) {
  const colors = theme.colors;
  const fonts = fontSizes(theme);
  const color =
    tone === "danger" ? colors.statusDanger : tone === "warning" ? colors.statusWarning : colors.foregroundMuted;
  const styles = useMemo(
    () => ({
      banner: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        gap: 10,
        borderWidth: 1,
        borderColor: color,
        borderRadius: 8,
        paddingHorizontal: 12,
        paddingVertical: 8,
        backgroundColor: colors.surface1,
      },
      text: { flex: 1, minWidth: 180, color: colors.foreground, fontSize: fonts.small, lineHeight: lineHeightFor(fonts.small) },
    }),
    [colors, color, fonts.small],
  );
  return (
    <View style={styles.banner}>
      <Icon name={tone === "info" ? "Info" : "AlertTriangle"} size={14} color={color} />
      <Text style={styles.text}>{text}</Text>
      {[...(action === undefined ? [] : [action]), ...(actions ?? [])].map((each) => (
        <IconButton
          key={each.label}
          icon={each.icon}
          label={each.label}
          theme={theme}
          tone="accent"
          showLabel
          disabled={each.disabled === true}
          onPress={each.onPress}
        />
      ))}
    </View>
  );
}

export function Chip({ theme, text, color }: { theme: PluginTheme; text: string; color: string }) {
  const fonts = fontSizes(theme);
  const styles = useMemo(
    () => ({
      chip: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 5,
        paddingHorizontal: 8,
        paddingVertical: 2,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
      },
      dot: { width: 7, height: 7, borderRadius: 4, backgroundColor: color },
      text: { color: theme.colors.foreground, fontSize: fonts.caption },
    }),
    [theme, color, fonts.caption],
  );
  return (
    <View style={styles.chip}>
      <View style={styles.dot} />
      <Text style={styles.text} numberOfLines={1}>
        {text}
      </Text>
    </View>
  );
}

export { errorText } from "./format";
