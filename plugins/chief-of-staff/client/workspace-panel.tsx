import {
  useRpc,
  useSettings,
  useWorkspace,
  type PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/react-native";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";

import { askChief } from "../shared/chief";
import { displaySettings } from "../shared/settings";
import { errorText } from "./format";
import { normalizePriority, sortWaitingItems } from "./inbox-model";
import { CHIEF_SCREEN_ID, useChiefState } from "./screen";
import { fontSizes, lineHeightFor } from "./type-scale";
import { IconButton } from "./ui";

export function ChiefWorkspacePanel({
  theme,
  layout,
  workspaceId,
  openScreen,
}: PluginWorkspacePanelProps) {
  const workspace = useWorkspace(workspaceId, (value) => ({ name: value.name, directory: value.directory }));
  const display = useSettings(displaySettings);
  const state = useChiefState(display.status === "ready" ? display.values.pollSeconds : 4);
  const ask = useRpc(askChief);
  const toast = useToast();
  const fonts = fontSizes(theme);
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);

  const data = state.data ?? null;
  const topWaiting = useMemo(
    () => sortWaitingItems(data?.board?.waiting ?? [], "importance").slice(0, 5),
    [data?.board?.waiting],
  );

  const styles = useMemo(() => {
    const { colors } = theme;
    return {
      screen: { flex: 1, backgroundColor: colors.surface0 },
      content: { padding: layout.compact ? 12 : 16, gap: 12, paddingBottom: 24 },
      title: { color: colors.foreground, fontSize: fonts.subtitle, fontWeight: "600" as const },
      muted: { color: colors.foregroundMuted, fontSize: fonts.small, lineHeight: lineHeightFor(fonts.small) },
      card: {
        padding: 10,
        gap: 4,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
      },
      cardMeta: { fontSize: fonts.micro, fontWeight: "700" as const },
      cardTitle: { color: colors.foreground, fontSize: fonts.body, fontWeight: "600" as const },
      cardSub: { color: colors.foregroundMuted, fontSize: fonts.small },
      input: {
        color: colors.foreground,
        fontSize: fonts.body,
        minHeight: 68,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 8,
        paddingHorizontal: 10,
        paddingVertical: 8,
        backgroundColor: colors.surface1,
        textAlignVertical: "top" as const,
      },
    };
  }, [theme, layout.compact, fonts]);

  function openChiefScreen(): void {
    if (typeof openScreen === "function") openScreen({ screenId: CHIEF_SCREEN_ID });
  }

  function sendNote(): void {
    const text = note.trim();
    if (text === "" || sending) return;
    setSending(true);
    const wsName = workspace?.name ?? workspaceId;
    const wsDir = workspace?.directory ?? "unknown directory";
    ask({ text: `${text}\n\n(Sent from workspace "${wsName}" at ${wsDir}.)` })
      .then(() => {
        setNote("");
        toast.show("Sent to Chief of Staff.", { variant: "success" });
      })
      .catch((caught: unknown) => toast.error(errorText(caught)))
      .finally(() => setSending(false));
  }

  const priorityTone = (value?: string): string => {
    const level = normalizePriority(value);
    if (level === "high") return theme.colors.statusDanger;
    if (level === "low") return theme.colors.accent;
    return theme.colors.statusWarning;
  };

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content} automaticallyAdjustKeyboardInsets>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <Text style={styles.title}>Chief of Staff</Text>
        <IconButton icon="Briefcase" label="Open" showLabel theme={theme} onPress={openChiefScreen} />
      </View>

      <Text style={styles.muted}>
        {data === null
          ? state.error === null
            ? "Loading…"
            : errorText(state.error)
          : data.chief === null
            ? "No Chief of Staff agent is running yet."
            : `${data.counts.openInbox} open (${data.counts.waiting} to decide, ${data.counts.review} to read, ${data.counts.working} in progress)${data.watches.length === 0 ? "" : `, ${data.watches.length} ${data.watches.length === 1 ? "watch" : "watches"}`}.`}
      </Text>

      {topWaiting.length === 0 ? null : (
        <View style={{ gap: 6 }}>
          <Text style={styles.muted}>Waiting decisions:</Text>
          {topWaiting.map((item, index) => (
            <Pressable
              key={item.id ?? `${item.title}:${index}`}
              accessibilityRole="button"
              style={styles.card}
              onPress={openChiefScreen}
            >
              <Text style={[styles.cardMeta, { color: priorityTone(item.priority) }]}>
                {[item.id ? `#${item.id}` : null, normalizePriority(item.priority).toUpperCase()]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
              <Text style={styles.cardTitle} numberOfLines={2}>
                {item.title}
              </Text>
              {item.ask || item.pick ? (
                <Text style={styles.cardSub} numberOfLines={2}>
                  {item.ask ?? item.pick}
                </Text>
              ) : null}
            </Pressable>
          ))}
        </View>
      )}

      {data?.chief === null || data?.chief === undefined ? null : (
        <View style={{ gap: 6 }}>
          <Text style={styles.muted}>Message your Chief of Staff about this workspace:</Text>
          <TextInput
            value={note}
            onChangeText={setNote}
            placeholder="e.g. watch this branch and ping me when tests pass"
            placeholderTextColor={theme.colors.foregroundMuted}
            multiline
            style={styles.input}
          />
          <View style={{ flexDirection: "row" }}>
            <IconButton
              icon="Send"
              label={sending ? "Sending…" : "Send to Chief of Staff"}
              showLabel
              tone="accent"
              theme={theme}
              disabled={sending || note.trim() === ""}
              onPress={sendNote}
            />
          </View>
        </View>
      )}
    </ScrollView>
  );
}
