/**
 * The home's watch scripts: one row each, with its schedule, last run, and pause / remove.
 * The script itself is edited in Files. Board notes about watches are a separate list.
 */
import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";

import type { WatchSummary } from "../shared/watches";
import { relativeTime } from "./format";
import { fontSizes, lineHeightFor } from "./type-scale";
import { IconButton } from "./ui";

function statusLine(watch: WatchSummary): string {
  if (watch.invalid !== null) return watch.invalid;
  if (!watch.enabled) return "Paused";
  if (watch.running) return "Running the script…";
  if (watch.launchGivenUp) return watch.launchError ?? "Could not start an agent. Pause and resume to try again.";
  if (watch.launchError !== null) return watch.launchError;
  if (watch.lastResult === "failed") return watch.lastError ?? "The last run failed";
  if (watch.lastResult === "never") return "Has not run yet";
  if (watch.lastResult === "silent" || watch.lastResult === "unchanged") return "No change";
  if (watch.pending > 0) return watch.pending === 1 ? "1 event waiting for an agent" : `${watch.pending} events waiting for an agent`;
  if (watch.lastResult === "event") return "Started an agent";
  return "No change";
}

function tone(theme: PluginTheme, watch: WatchSummary): string {
  if (watch.invalid !== null || watch.lastResult === "failed" || watch.launchError !== null) {
    return theme.colors.statusDanger;
  }
  if (!watch.enabled) return theme.colors.foregroundMuted;
  if (watch.running || watch.pending > 0 || watch.lastResult === "event") return theme.colors.accent;
  return theme.colors.foregroundMuted;
}

export function WatchScriptList({
  watches,
  theme,
  now,
  busyName,
  navigation,
  onToggle,
  onRemove,
  onOpenScript,
  onOpenGuide,
}: {
  watches: readonly WatchSummary[];
  theme: PluginTheme;
  now: number;
  busyName: string | null;
  navigation: PluginScreenProps["navigation"];
  onToggle: (name: string, enabled: boolean) => void;
  onRemove: (name: string) => void;
  onOpenScript?: ((name: string) => void) | undefined;
  onOpenGuide?: (() => void) | undefined;
}) {
  const [confirming, setConfirming] = useState<string | null>(null);
  const fonts = fontSizes(theme);
  const styles = useMemo(() => {
    const { colors } = theme;
    return {
      wrap: { gap: 8, paddingHorizontal: 10, paddingTop: 10 },
      heading: {
        color: colors.foreground,
        fontSize: fonts.small,
        fontWeight: "600" as const,
      },
      hint: {
        color: colors.foregroundMuted,
        fontSize: fonts.small,
        lineHeight: lineHeightFor(fonts.small),
      },
      row: {
        gap: 6,
        padding: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
      },
      titleRow: { flexDirection: "row" as const, alignItems: "center" as const, gap: 8 },
      dot: { width: 8, height: 8, borderRadius: 4 },
      name: { color: colors.foreground, fontSize: fonts.body, fontWeight: "600" as const, flexShrink: 1 },
      meta: { color: colors.foregroundMuted, fontSize: fonts.small, lineHeight: lineHeightFor(fonts.small) },
      output: { color: colors.foreground, fontSize: fonts.small, lineHeight: lineHeightFor(fonts.small) },
      actions: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8 },
    };
  }, [theme, fonts]);

  return (
    <View style={styles.wrap}>
      <Text style={styles.heading}>Scripts</Text>
      {watches.length === 0 ? (
        <Text style={styles.hint}>
          No watch scripts yet. Add an executable script in watches/ with a schedule and a repo. The plugin runs it
          on that schedule and starts an agent only when it prints something new.
        </Text>
      ) : (
        watches.map((watch) => {
          const when = watch.lastRunAt === null ? "" : relativeTime(watch.lastRunAt, now);
          const busy = busyName === watch.name;
          const confirmingThis = confirming === watch.name;
          const agentId = watch.agentId;
          return (
            <View key={watch.name} style={styles.row}>
              <View style={styles.titleRow}>
                <View style={[styles.dot, { backgroundColor: tone(theme, watch) }]} />
                {onOpenScript === undefined ? (
                  <Text style={styles.name} numberOfLines={1}>
                    {watch.title ?? watch.name}
                  </Text>
                ) : (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Open ${watch.name} in Files`}
                    onPress={() => onOpenScript(watch.name)}
                    style={{ flexShrink: 1 }}
                  >
                    <Text style={styles.name} numberOfLines={1}>
                      {watch.title ?? watch.name}
                    </Text>
                  </Pressable>
                )}
              </View>
              <Text style={styles.meta}>
                {[watch.name, watch.schedule, watch.repo, when === "" ? null : when].filter(Boolean).join(" · ")}
              </Text>
              <Text style={styles.meta}>{statusLine(watch)}</Text>
              {watch.lastOutput === null ? null : (
                <Text style={styles.output} numberOfLines={4}>
                  {watch.lastOutput}
                </Text>
              )}
              <View style={styles.actions}>
                {navigation === undefined || agentId === null ? null : (
                  <IconButton
                    icon="ExternalLink"
                    label="Open in Paseo"
                    showLabel
                    theme={theme}
                    onPress={() => navigation.openAgent({ agentId })}
                  />
                )}
                <IconButton
                  icon={watch.enabled ? "Pause" : "Play"}
                  label={watch.enabled ? "Pause" : "Resume"}
                  showLabel
                  theme={theme}
                  disabled={busy}
                  onPress={() => onToggle(watch.name, !watch.enabled)}
                />
                {confirmingThis ? (
                  <>
                    <IconButton
                      icon="Trash2"
                      label="Move aside"
                      showLabel
                      tone="danger"
                      theme={theme}
                      disabled={busy}
                      onPress={() => {
                        setConfirming(null);
                        onRemove(watch.name);
                      }}
                    />
                    <IconButton
                      icon="X"
                      label="Keep"
                      showLabel
                      theme={theme}
                      disabled={busy}
                      onPress={() => setConfirming(null)}
                    />
                  </>
                ) : (
                  <IconButton
                    icon="Trash2"
                    label="Remove"
                    showLabel
                    theme={theme}
                    disabled={busy}
                    onPress={() => setConfirming(watch.name)}
                  />
                )}
              </View>
              {confirmingThis ? (
                <Text style={styles.hint}>
                  The script moves to watches/.removed/ and stops running. It is not deleted.
                </Text>
              ) : null}
            </View>
          );
        })
      )}
      {onOpenGuide === undefined ? null : (
        <View style={{ alignSelf: "flex-start" }}>
          <IconButton icon="FileText" label="How to write a watch" showLabel theme={theme} onPress={onOpenGuide} />
        </View>
      )}
    </View>
  );
}
