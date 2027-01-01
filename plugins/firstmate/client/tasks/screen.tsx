/**
 * The Tasks screen: channel list with Needs you / To review at the top, channel
 * filter + title search, new/rename/archive channel modals, Suggested and
 * Scheduled after the channels, and the read-only task page (side-by-side on
 * wide windows, pushed full-screen on phones).
 */
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, useSettings, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Modal, TextInput, useToast } from "@getpaseo/plugin/client/react-native";
import { AgentChat } from "@getpaseo/plugin/client/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, ScrollView, Text, View } from "react-native";

import { displaySettings } from "../../shared/settings";
import { createTask, initTasks, setChannelArchived, type Channel, type TaskListItem } from "../../shared/tasks";
import { hostHasAgentChat } from "../host-chat";
import { focusComposerInside } from "../web";
import { useKeyboardOverlap, useRepaintAfterKeyboard } from "../keyboard";
import { composerSlotHeight, useComposerMeasure } from "./composer-slot";
import { isSendKey, type WebKeyPressEvent } from "../keys";
import { FONT_SIZE, lineHeightFor } from "../type-scale";
import { Banner, IconButton, Spinner, errorText } from "../ui";
import { ChannelBadge, EditChannelModal, NewChannelModal } from "./channel-modal";
import { ScheduledSection, SuggestedSection } from "./extras";
import {
  GENERAL_CHANNEL_SLUG,
  TASKS_SCREEN_ID,
  channelCounts,
  formatChannelCounts,
  groupTasksList,
  shortAge,
  taskStateIcon,
  taskStateLabel,
  taskStateTone,
  taskStatusSubtitle,
  type ChannelGroup,
} from "./format";
import { withAlpha } from "./icons";
import { TaskPage } from "./page";
import { TASKS_QUERY_KEY, useTasks } from "./query";

function TaskRow({
  theme,
  task,
  selected,
  channel,
  onPress,
}: {
  theme: PluginTheme;
  task: TaskListItem;
  selected: boolean;
  /** The channel named at the row's end, where the list mixes channels. */
  channel: { name: string; onPress: () => void } | null;
  onPress: () => void;
}) {
  const colors = theme.colors;
  const stateColor = taskStateTone(theme, task.state);
  const age = shortAge(task.updatedAt);
  const label = taskStateLabel(task.state);
  const subtitle = taskStatusSubtitle(task);
  const rest = subtitle.startsWith(label) ? subtitle.slice(label.length) : ` · ${subtitle}`;

  const ageText =
    age === "" ? null : <Text style={{ color: colors.foregroundMuted, fontSize: FONT_SIZE.caption }}>{age}</Text>;

  // The channel label is a button beside the row's own, not inside it: pressing it must not open the task, and a
  // screen reader cannot reach a button nested in another.
  return (
    <View
      style={{
        flexDirection: "row",
        marginHorizontal: -10,
        borderRadius: 10,
        backgroundColor: selected ? colors.surface2 : "transparent",
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${task.title}, ${subtitle}`}
        accessibilityState={{ selected }}
        onPress={onPress}
        style={{
          flex: 1,
          minWidth: 0,
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 10,
          paddingHorizontal: 10,
          paddingVertical: 7,
        }}
      >
        <View style={{ marginTop: 2, width: 16, alignItems: "center" }}>
          {task.state === "working" ? (
            <Spinner size={15} color={stateColor} />
          ) : (
            <Icon name={taskStateIcon(task.state)} size={15} color={stateColor} />
          )}
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
          <Text
            style={{ color: colors.foreground, fontSize: FONT_SIZE.body, fontWeight: "500" }}
            numberOfLines={1}
          >
            {task.title}
          </Text>
          <Text style={{ fontSize: FONT_SIZE.caption, color: colors.foregroundMuted }} numberOfLines={1}>
            <Text style={{ color: stateColor }}>{label}</Text>
            {rest}
          </Text>
        </View>
        {channel !== null || ageText === null ? null : <View style={{ flexShrink: 0 }}>{ageText}</View>}
      </Pressable>
      {channel === null ? null : (
        <View style={{ alignItems: "flex-end", flexShrink: 0, maxWidth: "40%" }}>
          {/* The age and the space around it still open the task; the row's button already says so. */}
          <Pressable
            accessible={false}
            focusable={false}
            onPress={onPress}
            style={{ alignSelf: "stretch", alignItems: "flex-end", paddingTop: 7, paddingRight: 10 }}
          >
            {ageText}
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Show tasks in ${channel.name}`}
            onPress={channel.onPress}
            hitSlop={6}
            style={{ paddingTop: 1, paddingBottom: 7, paddingLeft: 6, paddingRight: 10 }}
          >
            <Text style={{ color: colors.accent, fontSize: FONT_SIZE.caption, fontWeight: "500" }} numberOfLines={1}>
              {channel.name}
            </Text>
          </Pressable>
        </View>
      )}
    </View>
  );
}

function ChannelFilterModal({
  theme,
  open,
  activeChannels,
  archivedChannels,
  tasks,
  selectedSlug,
  onOpenChange,
  onSelect,
  onNewChannel,
  onEditChannel,
  onUnarchive,
}: {
  theme: PluginTheme;
  open: boolean;
  activeChannels: readonly Channel[];
  archivedChannels: readonly Channel[];
  tasks: readonly TaskListItem[];
  selectedSlug: string | null;
  onOpenChange: (open: boolean) => void;
  onSelect: (slug: string | null) => void;
  onNewChannel: () => void;
  onEditChannel: (channel: Channel) => void;
  onUnarchive: (channel: Channel) => void;
}) {
  const colors = theme.colors;
  const rowStyle = (active: boolean) => ({
    flexDirection: "row" as const,
    alignItems: "center" as const,
    gap: 10,
    paddingHorizontal: 10,
    paddingVertical: 9,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: active ? withAlpha(colors.accent, "66") : "transparent",
    backgroundColor: active ? withAlpha(colors.accent, "18") : "transparent",
  });

  return (
    <Modal title="Channels" open={open} onOpenChange={onOpenChange}>
      <Modal.Content contentContainerStyle={{ padding: 14, gap: 6 }}>
        <Pressable
          accessibilityRole="button"
          style={rowStyle(selectedSlug === null)}
          onPress={() => {
            onSelect(null);
            onOpenChange(false);
          }}
        >
          <Icon name="Layers" size={16} color={selectedSlug === null ? colors.accent : colors.foregroundMuted} />
          <Text style={{ flex: 1, color: colors.foreground, fontSize: FONT_SIZE.body, fontWeight: "500" }}>
            All channels
          </Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: FONT_SIZE.caption }}>
            {activeChannels.length}
          </Text>
        </Pressable>

        {activeChannels.map((channel) => {
          const active = selectedSlug === channel.slug;
          const summary = formatChannelCounts(channelCounts(tasks, channel.slug));
          return (
            <View key={channel.slug} style={rowStyle(active)}>
              <Pressable
                accessibilityRole="button"
                style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 10 }}
                onPress={() => {
                  onSelect(channel.slug);
                  onOpenChange(false);
                }}
              >
                <ChannelBadge theme={theme} icon={channel.icon} size={22} iconSize={13} />
                <Text style={{ flex: 1, color: colors.foreground, fontSize: FONT_SIZE.body }} numberOfLines={1}>
                  {channel.name}
                </Text>
                <Text style={{ color: colors.foregroundMuted, fontSize: FONT_SIZE.caption }} numberOfLines={1}>
                  {summary}
                </Text>
              </Pressable>
              {channel.slug === GENERAL_CHANNEL_SLUG ? null : (
                <IconButton
                  icon="Pencil"
                  label={`Edit ${channel.name}`}
                  theme={theme}
                  onPress={() => {
                    onOpenChange(false);
                    onEditChannel(channel);
                  }}
                />
              )}
            </View>
          );
        })}

        {archivedChannels.length === 0 ? null : (
          <View style={{ marginTop: 8, paddingTop: 10, borderTopWidth: 1, borderTopColor: colors.border, gap: 6 }}>
            <Text
              style={{
                color: colors.foregroundMuted,
                fontSize: FONT_SIZE.micro,
                fontWeight: "700",
                letterSpacing: 0.6,
                textTransform: "uppercase",
                paddingHorizontal: 10,
              }}
            >
              Archived
            </Text>
            {archivedChannels.map((channel) => (
              <View key={channel.slug} style={rowStyle(selectedSlug === channel.slug)}>
                <Pressable
                  accessibilityRole="button"
                  style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 10 }}
                  onPress={() => {
                    onSelect(channel.slug);
                    onOpenChange(false);
                  }}
                >
                  <ChannelBadge theme={theme} icon={channel.icon} size={22} iconSize={13} />
                  <Text style={{ flex: 1, color: colors.foregroundMuted, fontSize: FONT_SIZE.body }} numberOfLines={1}>
                    {channel.name}
                  </Text>
                </Pressable>
                <IconButton
                  icon="ArchiveRestore"
                  label="Unarchive"
                  showLabel
                  theme={theme}
                  onPress={() => onUnarchive(channel)}
                />
              </View>
            ))}
          </View>
        )}

        <View style={{ marginTop: 8, paddingTop: 10, borderTopWidth: 1, borderTopColor: colors.border }}>
          <IconButton
            icon="Plus"
            label="New channel"
            showLabel
            theme={theme}
            onPress={() => {
              onOpenChange(false);
              onNewChannel();
            }}
          />
        </View>
      </Modal.Content>
    </Modal>
  );
}

function ChannelSection({
  theme,
  group,
  selectedTaskId,
  doneExpanded,
  onToggleDone,
  onSelectTask,
  onSelectChannel,
  onEditChannel,
}: {
  theme: PluginTheme;
  group: ChannelGroup;
  selectedTaskId: string | null;
  doneExpanded: boolean;
  onToggleDone: () => void;
  onSelectTask: (id: string) => void;
  /** Null when the list is already filtered to this channel, so the heading is only a heading. */
  onSelectChannel: (() => void) | null;
  onEditChannel: (channel: Channel) => void;
}) {
  const colors = theme.colors;
  const heading = (
    <>
      <ChannelBadge theme={theme} icon={group.channel.icon} size={20} iconSize={12} />
      <Text
        style={{ color: colors.foreground, fontSize: FONT_SIZE.body, fontWeight: "600", flexShrink: 1 }}
        numberOfLines={1}
      >
        {group.channel.name}
      </Text>
    </>
  );
  const headingStyle = { flexDirection: "row" as const, alignItems: "center" as const, gap: 8, flexShrink: 1 };
  return (
    <View style={{ gap: 2 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingTop: 10,
          paddingBottom: 2,
        }}
      >
        {onSelectChannel === null ? (
          <View style={headingStyle}>{heading}</View>
        ) : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Show tasks in ${group.channel.name}`}
            onPress={onSelectChannel}
            hitSlop={6}
            style={headingStyle}
          >
            {heading}
            <Icon name="ChevronRight" size={12} color={colors.foregroundMuted} />
          </Pressable>
        )}
        <Text style={{ color: colors.foregroundMuted, fontSize: FONT_SIZE.caption, fontWeight: "600" }}>
          {group.openCount}
        </Text>
        <View style={{ flex: 1 }} />
        {group.channel.slug === GENERAL_CHANNEL_SLUG ? null : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Edit ${group.channel.name}`}
            onPress={() => onEditChannel(group.channel)}
            hitSlop={6}
            style={{ padding: 4 }}
          >
            <Icon name="MoreHorizontal" size={14} color={colors.foregroundMuted} />
          </Pressable>
        )}
      </View>

      {group.visibleTasks.map((task) => (
        <TaskRow
          key={task.id}
          theme={theme}
          task={task}
          selected={selectedTaskId === task.id}
          channel={null}
          onPress={() => onSelectTask(task.id)}
        />
      ))}

      {group.doneTasks.length === 0 ? null : (
        <View style={{ gap: 2, paddingTop: 2 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${doneExpanded ? "Collapse" : "Expand"} done tasks in ${group.channel.name}`}
            onPress={onToggleDone}
            style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 4 }}
          >
            <Icon
              name={doneExpanded ? "ChevronDown" : "ChevronRight"}
              size={12}
              color={colors.foregroundMuted}
            />
            <Text
              style={{
                color: colors.foregroundMuted,
                fontSize: FONT_SIZE.micro,
                fontWeight: "700",
                letterSpacing: 0.6,
                textTransform: "uppercase",
              }}
            >
              Done
            </Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: FONT_SIZE.micro, fontWeight: "600" }}>
              {group.doneTasks.length}
            </Text>
          </Pressable>
          {doneExpanded
            ? group.doneTasks.map((task) => (
                <TaskRow
                  key={task.id}
                  theme={theme}
                  task={task}
                  selected={selectedTaskId === task.id}
                  channel={null}
                  onPress={() => onSelectTask(task.id)}
                />
              ))
            : null}
        </View>
      )}
    </View>
  );
}

/**
 * `AgentChat` fills its parent: the transcript takes the leftover and Paseo's composer sits at the
 * bottom. This height leaves that composer (its field and its own control row) fully on screen, on
 * the web and wherever the composer cannot be measured.
 */
const ADD_TASK_CHAT_HEIGHT = 220;
/** The height above an open keyboard: room for the composer with an attachment or several lines. */
const ADD_TASK_CHAT_TYPING_HEIGHT = 320;
/** Paseo's composer does not move for less than this on iOS (a hardware keyboard's bar), so the pane still pads. */
const IOS_COMPOSER_MIN_KEYBOARD = 120;
const ADD_TASK_CHAT_ID = "firstmate-add-task-chat";

/**
 * `AgentChat` does not take focus on mount and has no focus prop. On the web the composer node
 * can be focused in the bar. `useComposers().focus()` opens the agent's tab when the embed has
 * not claimed the pane, which leaves Tasks, so other platforms wait for a tap in the embed.
 */
function FocusAddTaskChat({ agentId }: { agentId: string }) {
  const focusedFor = useRef<string | null>(null);
  useEffect(() => {
    if (Platform.OS !== "web" || focusedFor.current === agentId) return;
    let stopped = false;
    let retry: ReturnType<typeof setInterval> | undefined;
    const tryInPlace = () => {
      if (stopped || focusedFor.current === agentId) return;
      if (!focusComposerInside(ADD_TASK_CHAT_ID)) return;
      focusedFor.current = agentId;
      if (retry) clearInterval(retry);
    };
    tryInPlace();
    retry = setInterval(tryInPlace, 50);
    const giveUp = setTimeout(() => {
      if (retry) clearInterval(retry);
    }, 2000);
    return () => {
      stopped = true;
      clearInterval(retry);
      clearTimeout(giveUp);
    };
  }, [agentId]);
  return null;
}

/**
 * Where the bar's chat sits. Paseo's native composer takes its chat to end at the bottom of the
 * window: it moves up by the whole keyboard and caps its height at the chat's height less the
 * keyboard, and keeps that cap after the keyboard closes. So on a phone or tablet the chat is tall,
 * at the foot of the pane, and the slot shows only the composer at its bottom: the chat of a task
 * nothing has been said to is empty above it. Where the composer cannot be measured the slot keeps
 * a fixed height, which grows by the keyboard. Only styles change, so the chat stays mounted and
 * keeps the focus.
 */
function AddTaskChatSlot({
  keyboard,
  typingHeight,
  children,
}: {
  keyboard: number;
  typingHeight: number;
  children: ReactNode;
}) {
  const native = Platform.OS !== "web";
  const fixed = keyboard > 0 ? keyboard + typingHeight : ADD_TASK_CHAT_HEIGHT;
  const openHeight = useRef(0);
  if (keyboard > 0) openHeight.current = fixed;
  const chat = useRef<View>(null);
  const composer = useComposerMeasure(chat, keyboard);
  const repaint = useRepaintAfterKeyboard();
  // The height the composer is capped by. It never follows the slot down.
  const chatHeight = Math.max(fixed, openHeight.current, composer === null ? 0 : ADD_TASK_CHAT_TYPING_HEIGHT);
  const height = composer === null ? fixed : Math.min(chatHeight, composerSlotHeight(composer, keyboard));
  return (
    <View
      testID="firstmate-add-task-chat-slot"
      // Shrinking takes from the top of the chat; a slot that overflowed would move its bottom off the window.
      style={native ? { height, flexShrink: 1, minHeight: 0, overflow: "hidden" } : { height }}
    >
      <View
        ref={chat}
        testID="firstmate-add-task-chat-frame"
        style={
          native
            ? { position: "absolute", left: 0, right: 0, bottom: 0, height: chatHeight, paddingRight: repaint }
            : { flex: 1 }
        }
      >
        {children}
      </View>
    </View>
  );
}

function createdTask(value: unknown): TaskListItem {
  if (typeof value !== "object" || value === null || !("task" in value)) {
    throw new Error("The chat did not start.");
  }
  const task = (value as { task: unknown }).task;
  if (typeof task !== "object" || task === null || !("id" in task)) {
    throw new Error("The chat did not start.");
  }
  return task as TaskListItem;
}

function AddTaskBar({
  theme,
  compact,
  narrow,
  activeChannels,
  defaultChannelSlug,
  atLimit,
  tasks,
  selectedTaskId,
  onCreated,
  keyboard,
  typingHeight,
  onChatShown,
}: {
  theme: PluginTheme;
  compact: boolean;
  narrow: boolean;
  activeChannels: readonly Channel[];
  defaultChannelSlug: string;
  atLimit: boolean;
  /** The tasks the list shows. A spare is not among them until it is sent its first message. */
  tasks: readonly TaskListItem[];
  selectedTaskId: string | null;
  onCreated: (task: TaskListItem, hostingChat: boolean) => void;
  /** The keyboard's cover that the chat slot makes room for itself; 0 where the pane pads instead. */
  keyboard: number;
  typingHeight: number;
  /** Whether the bar ends in the chat slot, which must reach the bottom of the pane. */
  onChatShown: (shown: boolean) => void;
}) {
  const create = useRpc(createTask);
  const toast = useToast();
  const [draft, setDraft] = useState("");
  const [later, setLater] = useState(false);
  const [channelSlug, setChannelSlug] = useState(defaultChannelSlug);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [starting, setStarting] = useState(false);
  const [hostError, setHostError] = useState<{ channel: string; message: string } | null>(null);
  const [composer, setComposer] = useState<{ id: string; agentId: string; channel: string; focus: boolean } | null>(null);
  const startPending = useRef(false);
  /** The channel whose failed chat Add was pressed for. */
  const retryChannel = useRef<string | null>(null);
  /** The next chat replaces one the captain has finished with: it must not take the focus from them. */
  const replacing = useRef(false);
  const openedBeside = useRef<string | null>(null);

  useEffect(() => {
    setChannelSlug(defaultChannelSlug);
  }, [defaultChannelSlug]);

  const effectiveChannel = activeChannels.some((channel) => channel.slug === channelSlug)
    ? channelSlug
    : activeChannels.some((channel) => channel.slug === GENERAL_CHANNEL_SLUG)
      ? GENERAL_CHANNEL_SLUG
      : (activeChannels[0]?.slug ?? GENERAL_CHANNEL_SLUG);
  const selectedChannel = activeChannels.find((channel) => channel.slug === effectiveChannel) ?? null;
  const selectedChannelLabel =
    selectedChannel?.name ?? (effectiveChannel === GENERAL_CHANNEL_SLUG ? "General" : effectiveChannel);
  // A queued task has no agent, so no chat to write in yet; an older host has no chat to embed.
  const writes = !hostHasAgentChat || later || atLimit;
  // Only a chat of the channel picked is shown, so what is typed lands where the picker says.
  const mine = composer !== null && composer.channel === effectiveChannel ? composer : null;
  // Once this task is open in the detail pane, that pane's chat is the composer. Dropping it
  // here in the same render avoids two AgentChats for one agent.
  const openBeside = mine !== null && mine.id === selectedTaskId;
  const hosted = openBeside ? null : mine;
  const failure = hostError !== null && hostError.channel === effectiveChannel ? hostError.message : null;
  const canAdd = !submitting && !starting && (writes ? draft.trim() !== "" : failure !== null);
  const colors = theme.colors;
  const native = Platform.OS !== "web";
  const chatShown = !writes && !openBeside && failure === null;
  const chatAtBottom = native && chatShown;

  useLayoutEffect(() => {
    onChatShown(chatShown);
    return () => onChatShown(false);
  }, [chatShown, onChatShown]);

  // A spare shows in the list once it has its first message: it is a task now, so ask for another.
  const used =
    composer !== null &&
    tasks.some(
      (task) =>
        task.id === composer.id &&
        (task.awaitingBrief !== true || task.lifecycle === "done" || task.lifecycle === "cancelled"),
    );
  useEffect(() => {
    if (!used) return;
    replacing.current = true;
    setComposer(null);
  }, [used]);

  // The detail pane may have deleted or restarted it, so ask again when it closes.
  useEffect(() => {
    if (composer === null) return;
    if (selectedTaskId === composer.id) openedBeside.current = composer.id;
    else if (openedBeside.current === composer.id) {
      openedBeside.current = null;
      replacing.current = true;
      setComposer(null);
    }
  }, [composer, selectedTaskId]);

  // The resting bar is the host composer. AgentChat needs an agent, so the bar asks for the channel's
  // spare task. The server keeps one per channel, so asking on every mount adds nothing.
  useEffect(() => {
    if (writes || starting || startPending.current) return;
    if (composer?.channel === effectiveChannel || hostError?.channel === effectiveChannel) return;
    startPending.current = true;
    setStarting(true);
    const channel = effectiveChannel;
    const retry = retryChannel.current === channel;
    retryChannel.current = null;
    const focus = !replacing.current;
    replacing.current = false;
    void create({ channel, awaitBrief: true, brief: "", later: false, from: "screen", ...(retry ? { retry } : {}) })
      .then((value) => {
        const task = createdTask(value);
        const agentId = task.agentId;
        const hostingChat = agentId !== null && task.error === null;
        if (hostingChat && agentId !== null) {
          setComposer({ id: task.id, agentId, channel, focus });
          setHostError(null);
        } else {
          const message =
            task.error !== null ? `Task created, failed to start: ${task.error}` : "The chat did not start.";
          setHostError({ channel, message });
          toast.show(message, { variant: "warning" });
        }
        // Stay on Tasks. Selecting would replace this bar with the detail chat.
        onCreated(task, true);
      })
      .catch((caught: unknown) => {
        const message = errorText(caught);
        setHostError({ channel, message });
        toast.error(message);
      })
      .finally(() => {
        startPending.current = false;
        setStarting(false);
      });
  }, [writes, starting, composer, hostError, effectiveChannel, create, onCreated, toast]);

  function submit(): void {
    if (submitting || starting) return;
    if (!writes) {
      if (failure !== null) {
        retryChannel.current = effectiveChannel;
        setHostError(null);
      }
      return;
    }
    const brief = draft.trim();
    if (brief === "") return;
    setSubmitting(true);
    create(
      { channel: effectiveChannel, brief, later, from: "screen" },
    )
      .then(({ task }) => {
        setDraft("");
        setLater(false);
        if (task.error !== null) {
          toast.show(`Task created, failed to start: ${task.error}`, { variant: "warning" });
        } else if (task.lifecycle === "queued") {
          toast.show(later ? "Task queued for later." : "Task queued (limit reached).", { variant: "info" });
        }
        onCreated(task, false);
      })
      .catch((caught: unknown) => toast.error(errorText(caught)))
      .finally(() => setSubmitting(false));
  }

  // The host draws the rounded field and its + / model / status / mic / send row.
  // Channel, Later, and Add stay siblings of this slot, not children of it.
  const chat = writes ? null : openBeside ? (
    <Text style={{ color: colors.foregroundMuted, fontSize: FONT_SIZE.caption }}>
      The new task’s chat is open beside this list.
    </Text>
  ) : failure !== null ? (
    <Banner theme={theme} tone="danger" text={failure} />
  ) : (
    <AddTaskChatSlot keyboard={keyboard} typingHeight={typingHeight}>
      {hosted ? (
        <>
          <AgentChat key={hosted.agentId} agentId={hosted.agentId} testID={ADD_TASK_CHAT_ID} />
          {hosted.focus ? <FocusAddTaskChat agentId={hosted.agentId} /> : null}
        </>
      ) : null}
    </AddTaskChatSlot>
  );
  const controls = (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Task channel: ${selectedChannelLabel}`}
        disabled={submitting || activeChannels.length === 0}
        onPress={() => setPickerOpen(true)}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: 10,
          paddingVertical: 4,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface0,
          maxWidth: 180,
        }}
      >
        <ChannelBadge theme={theme} icon={selectedChannel?.icon ?? "hash"} size={16} iconSize={10} radius={4} />
        <Text style={{ color: colors.foreground, fontSize: FONT_SIZE.caption, fontWeight: "500", flexShrink: 1 }} numberOfLines={1}>
          {selectedChannelLabel}
        </Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Queue for later"
        accessibilityState={{ selected: later }}
        disabled={submitting}
        onPress={() => setLater((value) => !value)}
        style={{
          paddingHorizontal: 11,
          paddingVertical: 4,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: later ? withAlpha(colors.accent, "88") : colors.border,
          backgroundColor: later ? withAlpha(colors.accent, "20") : colors.surface0,
        }}
      >
        <Text
          style={{
            color: later ? colors.accent : colors.foregroundMuted,
            fontSize: FONT_SIZE.caption,
            fontWeight: later ? "600" : "500",
          }}
        >
          Later
        </Text>
      </Pressable>
      <View style={{ flex: 1 }} />
      <IconButton
        icon={submitting ? "Loader" : "Plus"}
        label={submitting ? "Adding…" : "Add"}
        showLabel
        tone="accent"
        theme={theme}
        disabled={!canAdd}
        onPress={submit}
      />
    </View>
  );

  return (
    <View
      testID="firstmate-add-task-bar"
      style={{
        marginHorizontal: compact || narrow ? 14 : 24,
        marginTop: 8,
        // The composer keeps its own distance from the bottom edge.
        marginBottom: chatAtBottom ? 0 : compact ? 14 : 16,
        gap: 8,
        flexShrink: chatAtBottom ? 1 : 0,
        ...(chatAtBottom ? { minHeight: 0 } : null),
      }}
    >
      {writes ? (
        <>
          <TextInput
            value={draft}
            onChangeText={setDraft}
            placeholder="Add a task…"
            placeholderTextColor={colors.foregroundMuted}
            accessibilityLabel="Add a task"
            multiline
            editable={!submitting}
            onKeyPress={
              Platform.OS === "web" && !compact
                ? (event: WebKeyPressEvent) => {
                    if (!isSendKey(event.nativeEvent)) return;
                    event.preventDefault();
                    submit();
                  }
                : undefined
            }
            style={{
              color: colors.foreground,
              fontSize: FONT_SIZE.body,
              minHeight: 24,
              maxHeight: 96,
              padding: 0,
            }}
          />
          {hostHasAgentChat ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: FONT_SIZE.caption }}>
              {later
                ? "A queued task has no chat yet, so write it here."
                : "The limit of tasks working at once is reached, so write it here and it is queued."}
            </Text>
          ) : null}
        </>
      ) : null}
      {/* On a phone or tablet the chat goes last: the host's composer expects its chat to end the window. */}
      {native ? null : chat}
      {controls}
      {native ? chat : null}

      <Modal title="Task channel" open={pickerOpen} onOpenChange={setPickerOpen}>
        <Modal.Content contentContainerStyle={{ padding: 14, gap: 6 }}>
          {activeChannels.map((channel) => {
            const active = channel.slug === effectiveChannel;
            return (
              <Pressable
                key={channel.slug}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                onPress={() => {
                  setChannelSlug(channel.slug);
                  setPickerOpen(false);
                }}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 10,
                  paddingHorizontal: 10,
                  paddingVertical: 9,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: active ? withAlpha(colors.accent, "66") : "transparent",
                  backgroundColor: active ? withAlpha(colors.accent, "18") : "transparent",
                }}
              >
                <ChannelBadge theme={theme} icon={channel.icon} size={22} iconSize={13} />
                <Text style={{ flex: 1, color: colors.foreground, fontSize: FONT_SIZE.body }} numberOfLines={1}>
                  {channel.name}
                </Text>
                {active ? <Icon name="Check" size={16} color={colors.accent} /> : null}
              </Pressable>
            );
          })}
        </Modal.Content>
      </Modal>
    </View>
  );
}

/** A screen param, or null when the route omitted it. `openScreen` pushes a new Tasks screen, so anything that must survive that lives here, not only in state. */
function screenParam(params: PluginScreenProps["params"], key: string): string | null {
  const value = params[key];
  return typeof value === "string" && value !== "" ? value : null;
}

export function TasksScreen({ theme, layout, params, openScreen, navigation }: PluginScreenProps) {
  const compact = layout.compact;
  const display = useSettings(displaySettings);
  const pollSeconds = display.status === "ready" ? display.values.pollSeconds : 5;
  const tasksQuery = useTasks(pollSeconds);
  const init = useRpc(initTasks);
  const setArchived = useRpc(setChannelArchived);
  const toast = useToast();
  const queryClient = useQueryClient();
  const listPaneRef = useRef<View>(null);
  /** The Add a task bar ends in Paseo's chat, which makes its own room for the keyboard. */
  const [barChatShown, setBarChatShown] = useState(false);
  // No LayoutAnimation beside that chat: Paseo animates its composer itself.
  const listKeyboard = useKeyboardOverlap(listPaneRef, { animate: !barChatShown });
  const barTakesKeyboard =
    barChatShown &&
    Platform.OS !== "web" &&
    !(Platform.OS === "ios" && listKeyboard > 0 && listKeyboard < IOS_COMPOSER_MIN_KEYBOARD);
  const panePadding = barTakesKeyboard ? 0 : listKeyboard;

  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(screenParam(params, "id"));
  const [channelFilter, setChannelFilter] = useState<string | null>(screenParam(params, "channel"));
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchFocused, setSearchFocused] = useState(false);
  const [filterModalOpen, setFilterModalOpen] = useState(false);
  const [newChannelOpen, setNewChannelOpen] = useState(false);
  const [editingChannel, setEditingChannel] = useState<Channel | null>(null);
  const [doneOpen, setDoneOpen] = useState<Record<string, boolean>>({});
  const [initBusy, setInitBusy] = useState(false);
  const [screenWidth, setScreenWidth] = useState(0);

  useEffect(() => {
    setSelectedTaskId(screenParam(params, "id"));
  }, [params.id]);

  useEffect(() => {
    setChannelFilter(screenParam(params, "channel"));
  }, [params.channel]);

  const refresh = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: TASKS_QUERY_KEY });
  }, [queryClient]);

  function openTasks(next: { id?: string | null; channel?: string | null }): void {
    if (typeof openScreen !== "function") return;
    const route: Record<string, string> = {};
    if (next.id) route.id = next.id;
    if (next.channel) route.channel = next.channel;
    openScreen(Object.keys(route).length > 0 ? { screenId: TASKS_SCREEN_ID, params: route } : { screenId: TASKS_SCREEN_ID });
  }

  function selectTask(id: string | null): void {
    setSelectedTaskId(id);
    // Keep the channel: this push replaces the screen, and the filter would otherwise reset to All.
    openTasks({ id, channel: channelFilter });
  }

  function toggleDone(slug: string): void {
    setDoneOpen((current) => ({ ...current, [slug]: !current[slug] }));
  }

  function turnOnTasks(): void {
    setInitBusy(true);
    init({})
      .then(() => {
        toast.show("Tasks folder created with General.", { variant: "success" });
        refresh();
      })
      .catch((caught: unknown) => toast.error(errorText(caught)))
      .finally(() => setInitBusy(false));
  }

  function handleUnarchive(channel: Channel): void {
    setArchived({ slug: channel.slug, archived: false })
      .then(() => {
        toast.show(`Unarchived #${channel.name}`, { variant: "success" });
        refresh();
      })
      .catch((caught: unknown) => toast.error(errorText(caught)));
  }

  const data = tasksQuery.data ?? null;
  const grouped = useMemo(
    () =>
      groupTasksList({
        channels: data?.channels ?? [],
        tasks: data?.tasks ?? [],
        channelFilter,
        searchQuery,
      }),
    [data?.channels, data?.tasks, channelFilter, searchQuery],
  );

  const channelNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const channel of data?.channels ?? []) map.set(channel.slug, channel.name);
    return map;
  }, [data?.channels]);

  /** A row's channel label, only while the list shows every channel. */
  function rowChannel(slug: string): { name: string; onPress: () => void } | null {
    if (channelFilter !== null) return null;
    return { name: channelNames.get(slug) ?? slug, onPress: () => setChannelFilter(slug) };
  }

  /** The task page's channel name: back to the list, showing that channel. */
  function showChannelTasks(slug: string): void {
    setChannelFilter(slug);
    setSelectedTaskId(null);
    openTasks({ id: null, channel: slug });
  }

  const showSplit = !compact && selectedTaskId !== null && (screenWidth === 0 || screenWidth >= 760);
  const showFullTask = selectedTaskId !== null && !showSplit;
  const twoColChannels = !showSplit && !compact && channelFilter === null && screenWidth >= 760 && grouped.channelGroups.length > 1;
  const leftWidth = screenWidth >= 1000 ? 390 : 340;

  const styles = useMemo(() => {
    const { colors } = theme;
    return {
      screen: { flex: 1, backgroundColor: colors.surface0 },
      split: { flex: 1, minHeight: 0, flexDirection: "row" as const },
      listPane: {
        flex: showSplit ? undefined : 1,
        width: showSplit ? leftWidth : undefined,
        minWidth: 0,
        minHeight: 0,
        borderRightWidth: showSplit ? 1 : 0,
        borderRightColor: colors.border,
      },
      header: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        paddingHorizontal: compact || showSplit ? 14 : 24,
        paddingTop: compact ? 10 : 16,
        paddingBottom: 10,
      },
      title: {
        color: colors.foreground,
        fontSize: compact ? FONT_SIZE.heading : FONT_SIZE.display,
        fontWeight: "600" as const,
      },
      filterChip: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 5,
        paddingHorizontal: 11,
        paddingVertical: 4,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: withAlpha(colors.accent, "88"),
        backgroundColor: withAlpha(colors.accent, "18"),
        maxWidth: compact ? 140 : 200,
      },
      filterChipText: { color: colors.accent, fontSize: FONT_SIZE.caption, fontWeight: "600" as const, flexShrink: 1 },
      spacer: { flex: 1 },
      searchRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        marginHorizontal: compact || showSplit ? 14 : 24,
        marginBottom: 8,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
      },
      searchInput: { flex: 1, color: colors.foreground, fontSize: FONT_SIZE.small, padding: 0 },
      purposeBar: {
        marginHorizontal: compact || showSplit ? 14 : 24,
        marginBottom: 8,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
        gap: 6,
      },
      purposeHeader: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        flexWrap: "wrap" as const,
        gap: 8,
      },
      purposeText: { color: colors.foregroundMuted, fontSize: FONT_SIZE.small, lineHeight: lineHeightFor(FONT_SIZE.small) },
      scrollBody: {
        paddingHorizontal: compact || showSplit ? 14 : 24,
        paddingBottom: 24,
        gap: 6,
      },
      secHead: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        paddingTop: 8,
        paddingBottom: 2,
      },
      secLabel: {
        color: colors.foregroundMuted,
        fontSize: FONT_SIZE.micro,
        fontWeight: "700" as const,
        letterSpacing: 0.6,
        textTransform: "uppercase" as const,
      },
      secCount: { color: colors.foregroundMuted, fontSize: FONT_SIZE.micro, fontWeight: "600" as const },
      twoCol: { flexDirection: "row" as const, gap: 36, alignItems: "flex-start" as const, marginTop: 4 },
      col: { flex: 1, minWidth: 0, gap: 8 },
      setupCard: {
        margin: compact ? 14 : 28,
        padding: compact ? 16 : 20,
        borderRadius: 14,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
        gap: 12,
        maxWidth: 640,
      },
      muted: { color: colors.foregroundMuted, fontSize: FONT_SIZE.small, lineHeight: lineHeightFor(FONT_SIZE.small) },
      archivedTag: {
        paddingHorizontal: 7,
        paddingVertical: 1,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface2,
      },
    };
  }, [theme, compact, showSplit, leftWidth]);

  if (showFullTask && selectedTaskId !== null) {
    return (
      <View style={styles.screen} onLayout={(event) => setScreenWidth(event.nativeEvent.layout.width)}>
        <TaskPage
          key={selectedTaskId}
          theme={theme}
          compact={compact}
          taskId={selectedTaskId}
          channels={data?.channels ?? []}
          allTasks={data?.tasks ?? []}
          pollSeconds={pollSeconds}
          navigation={navigation}
          onBack={() => selectTask(null)}
          onSelectChannel={showChannelTasks}
          onSelectTask={(id) => selectTask(id)}
        />
      </View>
    );
  }

  const filterLabel =
    grouped.selectedChannel !== null
      ? grouped.selectedChannel.name
      : compact
        ? "All"
        : "All channels";

  /** Where a new task goes from here: the one channel in view, else General. */
  const viewedChannelSlug =
    grouped.selectedChannel !== null && !grouped.selectedChannel.archived
      ? grouped.selectedChannel.slug
      : GENERAL_CHANNEL_SLUG;

  const mid = Math.ceil(grouped.channelGroups.length / 2);
  const leftGroups = twoColChannels ? grouped.channelGroups.slice(0, mid) : grouped.channelGroups;
  const rightGroups = twoColChannels ? grouped.channelGroups.slice(mid) : [];

  /** The sections after the channels: suggestions, then recurring tasks. */
  const extras =
    data === null ? null : (
      <>
        <SuggestedSection
          theme={theme}
          compact={compact}
          suggestions={data.suggestions}
          searchQuery={searchQuery}
          channelSlug={viewedChannelSlug}
          onCreated={(created) => {
            refresh();
            selectTask(created.id);
          }}
        />
        <ScheduledSection
          theme={theme}
          scheduled={data.scheduled}
          searchQuery={searchQuery}
          channelFilter={grouped.selectedChannel?.slug ?? null}
          channelNames={channelNames}
          onSelectTask={(id) => selectTask(id)}
        />
      </>
    );

  const listContent =
    data === null ? (
      <View style={{ padding: 24, alignItems: "flex-start" }}>
        {tasksQuery.error !== null ? (
          <Banner theme={theme} tone="danger" text={errorText(tasksQuery.error)} />
        ) : (
          <Spinner size={18} color={theme.colors.foregroundMuted} />
        )}
      </View>
    ) : !data.supported ? (
      <View style={{ padding: compact ? 14 : 24 }}>
        <Banner theme={theme} tone="info" text="Tasks needs Paseo 0.22 or newer on this server." />
      </View>
    ) : !data.initialized ? (
      <ScrollView contentContainerStyle={{ paddingBottom: 24 }}>
        <View style={styles.setupCard}>
          <Text style={styles.secLabel}>Channels</Text>
          <Text style={{ color: theme.colors.foreground, fontSize: FONT_SIZE.body, fontWeight: "600" }}>
            Turn on FirstMate Tasks
          </Text>
          <Text style={styles.muted}>
            Tasks keeps each channel and task in its own folder under {data.tasksRoot}. Nothing is created until you turn
            it on or add a channel.
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <IconButton
              icon="ListChecks"
              label={initBusy ? "Setting up…" : "Turn Tasks on"}
              showLabel
              tone="accent"
              theme={theme}
              disabled={initBusy}
              onPress={turnOnTasks}
            />
            <IconButton
              icon="Plus"
              label="New channel"
              showLabel
              theme={theme}
              disabled={initBusy}
              onPress={() => setNewChannelOpen(true)}
            />
          </View>
        </View>
      </ScrollView>
    ) : (
      <ScrollView
        style={{ flex: 1, minHeight: 0 }}
        contentContainerStyle={styles.scrollBody}
        keyboardShouldPersistTaps="handled"
      >
        {tasksQuery.error !== null ? <Banner theme={theme} tone="danger" text={errorText(tasksQuery.error)} /> : null}
        {data.prWatchWarning ? <Banner theme={theme} tone="warning" text={data.prWatchWarning} /> : null}
        {data.brokenChannels.map((broken) => (
          <Banner
            key={`ch:${broken.slug}`}
            theme={theme}
            tone="warning"
            text={`Broken channel "${broken.slug}": ${broken.problem}`}
          />
        ))}
        {data.brokenTasks.map((broken) => (
          <Banner
            key={`t:${broken.channel}:${broken.id}`}
            theme={theme}
            tone="warning"
            text={`Broken task "${broken.id}" in #${broken.channel}: ${broken.problem}`}
          />
        ))}

        {grouped.needsYou.length === 0 ? null : (
          <View style={{ gap: 2 }}>
            <View style={styles.secHead}>
              <Text style={styles.secLabel}>Needs you</Text>
              <Text style={styles.secCount}>{grouped.needsYou.length}</Text>
            </View>
            {grouped.needsYou.map((task) => (
              <TaskRow
                key={task.id}
                theme={theme}
                task={task}
                selected={selectedTaskId === task.id}
                channel={rowChannel(task.channel)}
                onPress={() => selectTask(task.id)}
              />
            ))}
          </View>
        )}

        {grouped.toReview.length === 0 ? null : (
          <View style={{ gap: 2 }}>
            <View style={styles.secHead}>
              <Text style={styles.secLabel}>To review</Text>
              <Text style={styles.secCount}>{grouped.toReview.length}</Text>
            </View>
            {grouped.toReview.map((task) => (
              <TaskRow
                key={task.id}
                theme={theme}
                task={task}
                selected={selectedTaskId === task.id}
                channel={rowChannel(task.channel)}
                onPress={() => selectTask(task.id)}
              />
            ))}
          </View>
        )}

        {grouped.channelGroups.length === 0 && searchQuery.trim() !== "" ? (
          <Text style={[styles.muted, { paddingTop: 12 }]}>No tasks match “{searchQuery.trim()}”.</Text>
        ) : twoColChannels ? (
          <View style={styles.twoCol}>
            <View style={styles.col}>
              {leftGroups.map((group) => (
                <ChannelSection
                  key={group.channel.slug}
                  theme={theme}
                  group={group}
                  selectedTaskId={selectedTaskId}
                  doneExpanded={doneOpen[group.channel.slug] === true}
                  onToggleDone={() => toggleDone(group.channel.slug)}
                  onSelectTask={(id) => selectTask(id)}
                  onSelectChannel={
                    channelFilter === group.channel.slug ? null : () => setChannelFilter(group.channel.slug)
                  }
                  onEditChannel={(channel) => setEditingChannel(channel)}
                />
              ))}
            </View>
            <View style={styles.col}>
              {rightGroups.map((group) => (
                <ChannelSection
                  key={group.channel.slug}
                  theme={theme}
                  group={group}
                  selectedTaskId={selectedTaskId}
                  doneExpanded={doneOpen[group.channel.slug] === true}
                  onToggleDone={() => toggleDone(group.channel.slug)}
                  onSelectTask={(id) => selectTask(id)}
                  onSelectChannel={
                    channelFilter === group.channel.slug ? null : () => setChannelFilter(group.channel.slug)
                  }
                  onEditChannel={(channel) => setEditingChannel(channel)}
                />
              ))}
              {extras}
            </View>
          </View>
        ) : (
          grouped.channelGroups.map((group) => (
            <ChannelSection
              key={group.channel.slug}
              theme={theme}
              group={group}
              selectedTaskId={selectedTaskId}
              doneExpanded={doneOpen[group.channel.slug] === true}
              onToggleDone={() => toggleDone(group.channel.slug)}
              onSelectTask={(id) => selectTask(id)}
              onSelectChannel={
                channelFilter === group.channel.slug ? null : () => setChannelFilter(group.channel.slug)
              }
              onEditChannel={(channel) => setEditingChannel(channel)}
            />
          ))
        )}

        {grouped.selectedChannel !== null && grouped.totalMatched === 0 && searchQuery.trim() === "" ? (
          <Text style={[styles.muted, { paddingTop: 6 }]}>No tasks in {grouped.selectedChannel.name} yet.</Text>
        ) : null}

        {twoColChannels ? null : extras}
      </ScrollView>
    );

  const listPane = (
    <View
      ref={listPaneRef}
      style={[styles.listPane, panePadding > 0 ? { paddingBottom: panePadding } : null]}
    >
      <View style={styles.header}>
        <Text style={styles.title}>Tasks</Text>
        {data?.supported === true && data.initialized ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Filter channels, currently ${filterLabel}`}
            style={styles.filterChip}
            onPress={() => setFilterModalOpen(true)}
          >
            <Text style={styles.filterChipText} numberOfLines={1}>
              {filterLabel}
            </Text>
            <Icon name="ChevronDown" size={12} color={theme.colors.accent} />
          </Pressable>
        ) : null}
        <View style={styles.spacer} />
        {showSplit ? (
          <IconButton
            icon="Search"
            label="Search tasks"
            theme={theme}
            onPress={() => {
              setSearchOpen((current) => {
                if (current) setSearchQuery("");
                return !current;
              });
            }}
          />
        ) : data?.supported === true && data.initialized ? (
          <>
            <IconButton
              icon="Search"
              label="Search"
              showLabel={!compact}
              theme={theme}
              onPress={() => {
                setSearchOpen((current) => {
                  if (current) setSearchQuery("");
                  return !current;
                });
              }}
            />
            <IconButton
              icon="Plus"
              label="New channel"
              showLabel={!compact}
              theme={theme}
              onPress={() => setNewChannelOpen(true)}
            />
          </>
        ) : null}
        <IconButton
          icon="RefreshCw"
          label={tasksQuery.isFetching ? "Refreshing" : "Refresh"}
          theme={theme}
          disabled={tasksQuery.isFetching}
          onPress={refresh}
        />
      </View>

      {searchOpen ? (
        <View style={styles.searchRow}>
          <Icon name="Search" size={14} color={theme.colors.foregroundMuted} />
          <TextInput
            value={searchQuery}
            onChangeText={setSearchQuery}
            placeholder="Search task titles"
            placeholderTextColor={theme.colors.foregroundMuted}
            accessibilityLabel="Search task titles"
            autoFocus
            autoCorrect={false}
            onFocus={() => setSearchFocused(true)}
            onBlur={() => setSearchFocused(false)}
            style={styles.searchInput}
          />
          {searchQuery === "" ? null : (
            <Pressable accessibilityRole="button" accessibilityLabel="Clear search" onPress={() => setSearchQuery("")}>
              <Icon name="X" size={14} color={theme.colors.foregroundMuted} />
            </Pressable>
          )}
        </View>
      ) : null}

      {grouped.selectedChannel === null ? null : (
        <View style={styles.purposeBar}>
          <View style={styles.purposeHeader}>
            <ChannelBadge theme={theme} icon={grouped.selectedChannel.icon} size={20} iconSize={12} />
            <Text style={{ color: theme.colors.foreground, fontSize: FONT_SIZE.body, fontWeight: "600" }}>
              {grouped.selectedChannel.name}
            </Text>
            {grouped.selectedChannel.archived ? (
              <View style={styles.archivedTag}>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: FONT_SIZE.caption }}>Archived</Text>
              </View>
            ) : null}
            <View style={{ flex: 1 }} />
            {grouped.selectedChannel.slug === GENERAL_CHANNEL_SLUG ? null : (
              <IconButton
                icon="Pencil"
                label="Edit"
                showLabel
                theme={theme}
                onPress={() => setEditingChannel(grouped.selectedChannel)}
              />
            )}
            {grouped.selectedChannel.archived ? (
              <IconButton
                icon="ArchiveRestore"
                label="Unarchive"
                showLabel
                theme={theme}
                onPress={() => handleUnarchive(grouped.selectedChannel!)}
              />
            ) : null}
          </View>
          {grouped.selectedChannel.purpose === "" ? null : (
            <Text style={styles.purposeText}>{grouped.selectedChannel.purpose}</Text>
          )}
        </View>
      )}

      {listContent}

      {data?.supported === true ? (
        <AddTaskBar
          atLimit={data.atLimit === true}
          theme={theme}
          compact={compact}
          narrow={showSplit}
          activeChannels={grouped.activeChannels}
          defaultChannelSlug={viewedChannelSlug}
          tasks={data.tasks}
          selectedTaskId={selectedTaskId}
          keyboard={barTakesKeyboard ? listKeyboard : 0}
          // While the keyboard is the search field's, its results keep the room.
          typingHeight={searchOpen && searchFocused ? ADD_TASK_CHAT_HEIGHT : ADD_TASK_CHAT_TYPING_HEIGHT}
          onChatShown={setBarChatShown}
          onCreated={(created, hostingChat) => {
            refresh();
            // Selecting would mount the detail AgentChat beside this bar's chat.
            if (!hostingChat) selectTask(created.id);
          }}
        />
      ) : null}
    </View>
  );

  return (
    <View style={styles.screen} onLayout={(event) => setScreenWidth(event.nativeEvent.layout.width)}>
      <View style={styles.split}>
        {listPane}
        {showSplit && selectedTaskId !== null ? (
          <TaskPage
            key={selectedTaskId}
            theme={theme}
            compact={false}
            taskId={selectedTaskId}
            channels={data?.channels ?? []}
            allTasks={data?.tasks ?? []}
            pollSeconds={pollSeconds}
            navigation={navigation}
            onBack={() => selectTask(null)}
            onSelectChannel={showChannelTasks}
            onSelectTask={(id) => selectTask(id)}
          />
        ) : null}
      </View>

      <ChannelFilterModal
        theme={theme}
        open={filterModalOpen}
        activeChannels={grouped.activeChannels}
        archivedChannels={grouped.archivedChannels}
        tasks={data?.tasks ?? []}
        selectedSlug={channelFilter}
        onOpenChange={setFilterModalOpen}
        onSelect={(slug) => setChannelFilter(slug)}
        onNewChannel={() => setNewChannelOpen(true)}
        onEditChannel={(channel) => setEditingChannel(channel)}
        onUnarchive={handleUnarchive}
      />

      <NewChannelModal
        theme={theme}
        open={newChannelOpen}
        onOpenChange={setNewChannelOpen}
        onCreated={() => refresh()}
      />

      <EditChannelModal
        theme={theme}
        channel={editingChannel}
        open={editingChannel !== null}
        onOpenChange={(next) => {
          if (!next) setEditingChannel(null);
        }}
        onUpdated={(updated) => {
          if (updated.archived && channelFilter === updated.slug) setChannelFilter(null);
          refresh();
        }}
      />
    </View>
  );
}
