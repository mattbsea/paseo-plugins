import type { PluginTheme } from "@getpaseo/plugin";
import { FlatList, Icon, Modal, TextInput } from "@getpaseo/plugin/client/react-native";
import { SettingsRow } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";

import { fontSizes } from "./type-scale";

export interface PickerOption {
  label: string;
  value: string;
  detail?: string;
}

interface OptionPickerProps {
  label: string;
  hint?: string;
  title: string;
  value: string;
  options: readonly PickerOption[];
  disabled?: boolean;
  searchPlaceholder?: string;
  onSelect(value: string): void;
  theme: PluginTheme;
  compact: boolean;
}

function withAlpha(color: string, alpha: string): string {
  return /^#[0-9a-fA-F]{6}$/.test(color) ? `${color}${alpha}` : color;
}

export function OptionPicker(props: OptionPickerProps) {
  const { theme, compact, options, value, onSelect } = props;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const fonts = fontSizes(theme);

  const current = options.find((option) => option.value === value) ?? null;
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (needle === "") return options;
    return options.filter((option) =>
      `${option.label} ${option.detail ?? ""} ${option.value}`.toLowerCase().includes(needle),
    );
  }, [options, query]);

  const styles = useMemo(() => {
    const { colors } = theme;
    const separator = withAlpha(colors.foregroundMuted, "33");
    return {
      trigger: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        maxWidth: compact ? 180 : 280,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: separator,
        backgroundColor: colors.surface1,
      },
      triggerText: { color: colors.foreground, fontSize: fonts.body, flexShrink: 1 },
      triggerDisabled: { opacity: 0.5 },
      body: { flex: 1 },
      content: { flex: 1, padding: compact ? 12 : 16, gap: 10 },
      search: {
        color: colors.foreground,
        fontSize: fonts.subtitle,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: separator,
        backgroundColor: colors.surface1,
      },
      count: { color: colors.foregroundMuted, fontSize: fonts.small },
      list: { flex: 1 },
      row: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 10,
        paddingVertical: 10,
        paddingHorizontal: 8,
        borderBottomWidth: 1,
        borderBottomColor: separator,
      },
      rowSelected: { backgroundColor: withAlpha(colors.accent, "1a"), borderRadius: 8 },
      rowText: { flex: 1, gap: 2 },
      rowLabel: { color: colors.foreground, fontSize: fonts.subtitle },
      rowDetail: { color: colors.foregroundMuted, fontSize: fonts.small },
      empty: { color: colors.foregroundMuted, fontSize: fonts.content, padding: 16, textAlign: "center" as const },
    };
  }, [theme, compact, fonts]);

  const muted = theme.colors.foregroundMuted;

  return (
    <>
      <SettingsRow label={props.label} {...(props.hint === undefined ? {} : { hint: props.hint })}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${props.label}: ${current?.label ?? (value === "" ? "not set" : value)}. Change`}
          disabled={props.disabled === true}
          onPress={() => {
            setQuery("");
            setOpen(true);
          }}
          style={[styles.trigger, props.disabled === true ? styles.triggerDisabled : null]}
        >
          <Text style={styles.triggerText} numberOfLines={1}>
            {current?.label ?? (value === "" ? "Choose…" : value)}
          </Text>
          <Icon name="ChevronDown" size={14} color={muted} />
        </Pressable>
      </SettingsRow>
      <Modal title={props.title} open={open} onOpenChange={setOpen}>
        <Modal.Content scrollable={false} style={styles.body} contentContainerStyle={styles.content}>
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder={props.searchPlaceholder ?? "Search"}
            placeholderTextColor={muted}
            autoCorrect={false}
            autoCapitalize="none"
            autoFocus={!compact}
            style={styles.search}
          />
          <Text style={styles.count}>
            {filtered.length === options.length
              ? `${options.length} choices`
              : `${filtered.length} of ${options.length}`}
          </Text>
          <FlatList
            data={filtered}
            keyExtractor={(option) => option.value}
            style={styles.list}
            keyboardShouldPersistTaps="handled"
            ListEmptyComponent={<Text style={styles.empty}>Nothing matches.</Text>}
            renderItem={({ item }) => (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={item.detail === undefined ? item.label : `${item.label}, ${item.detail}`}
                onPress={() => {
                  onSelect(item.value);
                  setOpen(false);
                }}
                style={[styles.row, item.value === value ? styles.rowSelected : null]}
              >
                <View style={styles.rowText}>
                  <Text style={styles.rowLabel}>{item.label}</Text>
                  {item.detail === undefined ? null : <Text style={styles.rowDetail}>{item.detail}</Text>}
                </View>
                {item.value === value ? <Icon name="Check" size={16} color={theme.colors.accent} /> : null}
              </Pressable>
            )}
          />
        </Modal.Content>
      </Modal>
    </>
  );
}
