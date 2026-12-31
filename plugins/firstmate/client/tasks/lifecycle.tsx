/**
 * The task page's lifecycle controls (design §5, §12): the `⋯` menu with its confirm step, the
 * notice that lists why Done was refused or what Cancel kept, and what a closed task still has.
 */
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal } from "@getpaseo/plugin/client/react-native";
import { useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";

import type { Channel, TaskRemaining } from "../../shared/tasks";
import { FONT_SIZE, lineHeightFor } from "../type-scale";
import { IconButton, MONOSPACE } from "../ui";
import { withAlpha } from "./icons";

export interface TaskMenuItem {
  key: string;
  icon: string;
  label: string;
  hint: string;
  danger?: boolean;
  /** Asked for before `onPress` runs; the button says `label`. */
  confirm?: string;
  onPress: () => void;
}

export function TaskMenuModal({
  theme,
  items,
  open,
  onOpenChange,
}: {
  theme: PluginTheme;
  items: readonly TaskMenuItem[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [confirming, setConfirming] = useState<string | null>(null);
  const colors = theme.colors;
  const pending = items.find((item) => item.key === confirming) ?? null;

  function close(): void {
    setConfirming(null);
    onOpenChange(false);
  }

  function run(item: TaskMenuItem): void {
    close();
    item.onPress();
  }

  return (
    <Modal
      title={pending === null ? "Task actions" : pending.label}
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <Modal.Content contentContainerStyle={{ padding: 14, gap: 8 }}>
        {pending === null ? (
          items.map((item) => {
            const color = item.danger ? colors.statusDanger : colors.foreground;
            return (
              <Pressable
                key={item.key}
                accessibilityRole="button"
                accessibilityLabel={item.label}
                onPress={() => (item.confirm === undefined ? run(item) : setConfirming(item.key))}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 12,
                  padding: 12,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface1,
                }}
              >
                <Icon name={item.icon} size={16} color={color} />
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <Text style={{ color, fontSize: FONT_SIZE.body, fontWeight: "500" }}>{item.label}</Text>
                  <Text style={{ color: colors.foregroundMuted, fontSize: FONT_SIZE.caption }}>{item.hint}</Text>
                </View>
              </Pressable>
            );
          })
        ) : (
          <>
            <Text style={{ color: colors.foreground, fontSize: FONT_SIZE.body, lineHeight: lineHeightFor(FONT_SIZE.body) }}>
              {pending.confirm}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 8, paddingTop: 6 }}>
              <IconButton icon="ChevronLeft" label="Back" showLabel theme={theme} onPress={() => setConfirming(null)} />
              <IconButton
                icon={pending.icon}
                label={pending.label}
                showLabel
                tone={pending.danger ? "danger" : "accent"}
                theme={theme}
                onPress={() => run(pending)}
              />
            </View>
          </>
        )}
      </Modal.Content>
    </Modal>
  );
}

/** What an action could not do, one line each, until dismissed. */
export interface TaskNotice {
  tone: "danger" | "warning";
  title: string;
  lines: string[];
}

export function TaskNoticeCard({
  theme,
  notice,
  onDismiss,
}: {
  theme: PluginTheme;
  notice: TaskNotice;
  onDismiss: () => void;
}) {
  const colors = theme.colors;
  const tone = notice.tone === "danger" ? colors.statusDanger : colors.statusWarning;
  return (
    <View
      accessibilityRole="alert"
      style={{
        borderWidth: 1,
        borderRadius: 12,
        borderColor: withAlpha(tone, "88"),
        backgroundColor: withAlpha(tone, "14"),
        paddingHorizontal: 12,
        paddingVertical: 10,
        gap: 6,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text style={{ flex: 1, color: tone, fontSize: FONT_SIZE.small, fontWeight: "700" }}>{notice.title}</Text>
        <IconButton icon="X" label="Dismiss" theme={theme} onPress={onDismiss} />
      </View>
      <ScrollView style={{ maxHeight: 160 }} contentContainerStyle={{ gap: 4 }}>
        {notice.lines.map((line, index) => (
          <Text
            key={`${index}:${line}`}
            selectable
            style={{
              color: colors.foreground,
              fontFamily: MONOSPACE,
              fontSize: FONT_SIZE.code,
              lineHeight: lineHeightFor(FONT_SIZE.code),
            }}
          >
            {line}
          </Text>
        ))}
      </ScrollView>
    </View>
  );
}

/** Picks a channel and confirms. The folder moves; the agent, desk, branches, and worktrees stay. */
export function MoveToModal({
  theme,
  channels,
  current,
  open,
  busy,
  onOpenChange,
  onMove,
}: {
  theme: PluginTheme;
  channels: readonly Channel[];
  current: string;
  open: boolean;
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onMove: (slug: string) => void;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const colors = theme.colors;
  const choices = channels.filter((channel) => !channel.archived && channel.slug !== current);

  function close(): void {
    setSelected(null);
    onOpenChange(false);
  }

  function confirm(): void {
    if (selected === null || busy) return;
    const slug = selected;
    close();
    onMove(slug);
  }

  return (
    <Modal
      title="Move to…"
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <Modal.Content contentContainerStyle={{ padding: 14, gap: 8 }}>
        <Text style={{ color: colors.foreground, fontSize: FONT_SIZE.body, lineHeight: lineHeightFor(FONT_SIZE.body) }}>
          The folder moves to this channel. The agent, its conversation, its desk, branches and worktrees stay.
        </Text>
        {choices.length === 0 ? (
          <Text style={{ color: colors.foregroundMuted, fontSize: FONT_SIZE.small }}>No other channel to move to.</Text>
        ) : (
          choices.map((channel) => {
            const on = channel.slug === selected;
            return (
              <Pressable
                key={channel.slug}
                accessibilityRole="button"
                accessibilityLabel={`Move to ${channel.name}`}
                onPress={() => setSelected(channel.slug)}
                style={{
                  padding: 12,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: on ? colors.accent : colors.border,
                  backgroundColor: on ? withAlpha(colors.accent, "14") : colors.surface1,
                  gap: 2,
                }}
              >
                <Text style={{ color: colors.foreground, fontSize: FONT_SIZE.body, fontWeight: "500" }}>{channel.name}</Text>
                <Text style={{ color: colors.foregroundMuted, fontSize: FONT_SIZE.caption }}>#{channel.slug}</Text>
              </Pressable>
            );
          })
        )}
        {choices.length === 0 ? null : (
          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8, paddingTop: 6 }}>
            <IconButton icon="X" label="Cancel" showLabel theme={theme} onPress={close} />
            <IconButton
              icon="ArrowRightLeft"
              label="Move"
              showLabel
              tone="accent"
              theme={theme}
              disabled={selected === null || busy}
              onPress={confirm}
            />
          </View>
        )}
      </Modal.Content>
    </Modal>
  );
}

/** A closed task's worktrees and unarchived workers. Delete is refused while any is listed. */
export function remainingLines(remaining: TaskRemaining): string[] {
  return [
    ...remaining.worktrees.map((worktree) => {
      const branch = worktree.branch === null ? "" : ` (${worktree.branch})`;
      const reasons = worktree.reasons.length === 0 ? "" : `: ${worktree.reasons.join("; ")}`;
      return `${worktree.path}${branch}${reasons}`;
    }),
    ...remaining.workers.map((worker) => `worker ${worker}: not archived`),
  ];
}
