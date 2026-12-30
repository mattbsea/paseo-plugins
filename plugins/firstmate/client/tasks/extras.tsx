/**
 * The two sections after the channels on the Tasks list: **Suggested**, the first
 * mate's next steps with Start and Dismiss, and **Scheduled**, the recurring task
 * watches with their switch.
 *
 * Both are the board's own: suggestions are dismissed through
 * `firstmate.suggestion.remove` and watches switched through
 * `firstmate.watch.toggle`, and a suggestion being started or dismissed here is
 * shut on the board too (`../suggestion-removals`).
 */
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/react-native";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";

import { removeSuggestion, toggleWatch, type Fleet, type Suggestion } from "../../shared/fleet";
import { createTask, type ScheduledTask, type TaskListItem, type TasksOverview } from "../../shared/tasks";
import { FLEET_QUERY_KEY } from "../fleet";
import { suggestionKey, suggestionRemovals } from "../suggestion-removals";
import { FONT_SIZE, lineHeightFor } from "../type-scale";
import { IconButton, errorText } from "../ui";
import { nextRunLabel, taskStateLabel } from "./format";
import { TASKS_QUERY_KEY } from "./query";

function matches(text: string, searchQuery: string): boolean {
  return text.toLowerCase().includes(searchQuery.trim().toLowerCase());
}

function Section({
  theme,
  title,
  count,
  children,
}: {
  theme: PluginTheme;
  title: string;
  count: number;
  children: ReactNode;
}) {
  const colors = theme.colors;
  return (
    <View style={{ gap: 2 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingTop: 8, paddingBottom: 2 }}>
        <Text
          style={{
            color: colors.foregroundMuted,
            fontSize: FONT_SIZE.micro,
            fontWeight: "700",
            letterSpacing: 0.6,
            textTransform: "uppercase",
          }}
        >
          {title}
        </Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: FONT_SIZE.micro, fontWeight: "600" }}>{count}</Text>
      </View>
      {children}
    </View>
  );
}

const ROW = { flexDirection: "row", alignItems: "flex-start", gap: 10, paddingVertical: 7 } as const;
const ROW_ICON = { marginTop: 2, width: 16, alignItems: "center" } as const;
const ROW_BODY = { flex: 1, minWidth: 0, gap: 1 } as const;

export function SuggestedSection({
  theme,
  compact,
  suggestions,
  searchQuery,
  channelSlug,
  onCreated,
}: {
  theme: PluginTheme;
  compact: boolean;
  suggestions: readonly Suggestion[];
  searchQuery: string;
  /** Where Start files the task: the channel in view, else General. */
  channelSlug: string;
  onCreated: (task: TaskListItem) => void;
}) {
  const create = useRpc(createTask);
  const remove = useRpc(removeSuggestion);
  const toast = useToast();
  const queryClient = useQueryClient();
  useSyncExternalStore(suggestionRemovals.subscribe, suggestionRemovals.version, suggestionRemovals.version);
  const colors = theme.colors;

  const shown = suggestions.filter((suggestion) => matches(suggestion.label, searchQuery));
  if (shown.length === 0) return null;

  /** Takes it off both lists at once, with what the daemon says is left, and loads both again. */
  function dismiss(suggestion: Suggestion): Promise<void> {
    return remove(suggestion)
      .then(({ suggestions: left }) => {
        queryClient.setQueryData<TasksOverview>(TASKS_QUERY_KEY, (current) =>
          current === undefined ? current : { ...current, suggestions: left },
        );
        queryClient.setQueryData<Fleet>(FLEET_QUERY_KEY, (current) =>
          current === undefined ? current : { ...current, suggestions: left },
        );
      })
      .finally(() => {
        void queryClient.invalidateQueries({ queryKey: TASKS_QUERY_KEY });
        void queryClient.invalidateQueries({ queryKey: FLEET_QUERY_KEY });
      });
  }

  function start(suggestion: Suggestion): void {
    void suggestionRemovals
      .run(suggestion, () =>
        // The task first: a failure to make it leaves the suggestion where it was.
        create({
          channel: channelSlug,
          title: suggestion.label,
          brief: suggestion.prompt,
          later: false,
          from: "suggestion",
        }).then(({ task }) => {
          if (task.error !== null) {
            toast.show(`Task created, failed to start: ${task.error}`, { variant: "warning" });
          } else if (task.lifecycle === "queued") {
            toast.show("Task queued (limit reached).", { variant: "info" });
          }
          return dismiss(suggestion)
            .catch((caught: unknown) =>
              toast.error(`The task was created, but its suggestion could not be removed: ${errorText(caught)}`),
            )
            .then(() => onCreated(task));
        }),
      )
      ?.catch((caught: unknown) => toast.error(errorText(caught)));
  }

  return (
    <Section theme={theme} title="Suggested" count={shown.length}>
      {shown.map((suggestion, index) => {
        const busy = suggestionRemovals.pending(suggestion);
        return (
          <View key={`${suggestionKey(suggestion)}:${index}`} style={ROW}>
            <View style={ROW_ICON}>
              <Icon name="Lightbulb" size={15} color={colors.foregroundMuted} />
            </View>
            <View style={ROW_BODY}>
              <Text style={{ color: colors.foreground, fontSize: FONT_SIZE.body, fontWeight: "500" }} numberOfLines={2}>
                {suggestion.label}
              </Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: FONT_SIZE.caption }} numberOfLines={2}>
                {suggestion.prompt}
              </Text>
            </View>
            <IconButton
              icon="Play"
              label="Start"
              showLabel
              accessibilityLabel={`Start a task: ${suggestion.label}`}
              theme={theme}
              disabled={busy}
              onPress={() => start(suggestion)}
            />
            <IconButton
              icon="X"
              label="Dismiss"
              showLabel={!compact}
              accessibilityLabel={`Dismiss suggestion: ${suggestion.label}`}
              theme={theme}
              disabled={busy}
              onPress={() => {
                void suggestionRemovals
                  .run(suggestion, () => dismiss(suggestion))
                  ?.catch((caught: unknown) => toast.error(errorText(caught)));
              }}
            />
          </View>
        );
      })}
    </Section>
  );
}

export function ScheduledSection({
  theme,
  scheduled,
  searchQuery,
  channelFilter,
  channelNames,
  onSelectTask,
}: {
  theme: PluginTheme;
  scheduled: readonly ScheduledTask[];
  searchQuery: string;
  channelFilter: string | null;
  channelNames: ReadonlyMap<string, string>;
  onSelectTask: (id: string) => void;
}) {
  const toggle = useRpc(toggleWatch);
  const toast = useToast();
  const queryClient = useQueryClient();
  /** Switched here and not yet reloaded, so the switch moves at once. */
  const [switched, setSwitched] = useState<Record<string, boolean>>({});
  const colors = theme.colors;

  // A switch the list has caught up with is the list's again, so a change made on the board shows.
  useEffect(() => {
    setSwitched((current) => {
      const left = Object.fromEntries(
        Object.entries(current).filter(([name, enabled]) =>
          scheduled.some((item) => item.name === name && item.enabled !== enabled),
        ),
      );
      return Object.keys(left).length === Object.keys(current).length ? current : left;
    });
  }, [scheduled]);

  const shown = scheduled.filter(
    (item) => (channelFilter === null || item.channel === channelFilter) && matches(item.title, searchQuery),
  );
  if (shown.length === 0) return null;

  function setEnabled(name: string, enabled: boolean): void {
    setSwitched((current) => ({ ...current, [name]: enabled }));
    toggle({ name, enabled })
      .then(() => {
        void queryClient.invalidateQueries({ queryKey: TASKS_QUERY_KEY });
        void queryClient.invalidateQueries({ queryKey: FLEET_QUERY_KEY });
      })
      .catch((caught: unknown) => {
        toast.error(errorText(caught));
        setSwitched((current) => {
          const { [name]: _dropped, ...rest } = current;
          return rest;
        });
      });
  }

  return (
    <Section theme={theme} title="Scheduled" count={shown.length}>
      {shown.map((item) => {
        const enabled = switched[item.name] ?? item.enabled;
        const channel = channelNames.get(item.channel) ?? item.channel;
        const next = item.nextRunAt === null ? "" : nextRunLabel(item.nextRunAt);
        const when =
          item.invalid !== null
            ? `Cannot run: ${item.invalid}`
            : enabled && next !== ""
              ? `Next run ${next}, in ${channel}`
              : `In ${channel}`;
        const openTaskId = item.openTaskId;
        return (
          <View key={item.name} style={ROW}>
            <View style={ROW_ICON}>
              <Icon name="Repeat" size={15} color={colors.foregroundMuted} />
            </View>
            <View style={ROW_BODY}>
              <Text style={{ color: colors.foreground, fontSize: FONT_SIZE.body, fontWeight: "500" }} numberOfLines={2}>
                {item.title}
              </Text>
              <Text
                style={{
                  color: colors.foregroundMuted,
                  fontSize: FONT_SIZE.caption,
                  lineHeight: lineHeightFor(FONT_SIZE.caption),
                }}
                numberOfLines={2}
              >
                <Text style={{ color: enabled ? colors.accent : colors.foregroundMuted }}>{enabled ? "On" : "Off"}</Text>
                {` · ${when}`}
              </Text>
              {item.problem === null ? null : (
                <Text style={{ color: colors.statusDanger, fontSize: FONT_SIZE.caption }} numberOfLines={2}>
                  Last run failed: {item.problem}
                </Text>
              )}
              {openTaskId === null ? null : (
                <Pressable
                  accessibilityRole="link"
                  accessibilityLabel={`Open the current task for ${item.title}`}
                  onPress={() => onSelectTask(openTaskId)}
                  hitSlop={4}
                >
                  <Text style={{ color: colors.accent, fontSize: FONT_SIZE.caption }} numberOfLines={1}>
                    Task open{item.openTaskState === null ? "" : ` · ${taskStateLabel(item.openTaskState)}`}
                  </Text>
                </Pressable>
              )}
            </View>
            <Pressable
              accessibilityRole="switch"
              accessibilityLabel={`${item.title} is ${enabled ? "on" : "off"}; switch it ${enabled ? "off" : "on"}`}
              accessibilityState={{ checked: enabled }}
              aria-checked={enabled}
              hitSlop={8}
              onPress={() => setEnabled(item.name, !enabled)}
              style={{ paddingVertical: 2, paddingHorizontal: 4 }}
            >
              <Icon
                name={enabled ? "ToggleRight" : "ToggleLeft"}
                size={26}
                color={enabled ? colors.accent : colors.foregroundMuted}
              />
            </Pressable>
          </View>
        );
      })}
    </Section>
  );
}
