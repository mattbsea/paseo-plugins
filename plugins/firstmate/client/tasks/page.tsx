/**
 * Task page (`3-task-page` / `6-phone` mockups): restated request, question
 * card with clickable answer buttons, Start / Pause / Resume / Done / Reopen in
 * the header and the rest behind `⋯`, Steps, Siblings, Files, Updates, and
 * embedded `<AgentChat>` for live open/paused/starting tasks.
 *
 * Trial 7 guard: `<AgentChat>` renders an enabled **Unarchive** button for
 * archived agents, which would bypass FirstMate's Reopen flow. `<AgentChat>`
 * is therefore omitted on `done`, `cancelled`, `queued`, `moving`, failed
 * `starting`, and archived/gone agents.
 */
import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl, useRpc, type PluginHostNavigationActions } from "@getpaseo/plugin/client";
import { FlatList, Icon, Modal, TextInput, useToast } from "@getpaseo/plugin/client/react-native";
import { AgentChat } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, ScrollView, Text, View } from "react-native";

import {
  cancelTask,
  changeTaskModel,
  deleteTask,
  finishTask,
  moveTask,
  pauseTask,
  readTaskFile,
  reopenTask,
  restartTask,
  resumeTask,
  retryTask,
  nudgeTask,
  sendTaskPrompt,
  showTask,
  startTask,
  type Channel,
  type TaskListItem,
  type TaskStep,
} from "../../shared/tasks";
import { decisionLocks, decisionSignature, useDecisionLock } from "../decision-lock";
import { DecisionStatus } from "../decision-status";
import { relativeTime } from "../format";
import { hostHasAgentChat } from "../host-chat";
import { useKeyboardOverlap } from "../keyboard";
import { Markdown } from "../markdown";
import { useModelOptions } from "../models";
import { FONT_SIZE, lineHeightFor } from "../type-scale";
import { Banner, IconButton, MONOSPACE, Spinner, errorText } from "../ui";
import { ChannelBadge } from "./channel-modal";
import {
  formatFileSize,
  isMarkdownFile,
  otherChannelTasks,
  taskModelLabel,
  taskStateIcon,
  taskStateLabel,
  taskStateLine,
  taskStateTone,
  taskWorkerDisplay,
  updateTimeLabel,
} from "./format";
import { withAlpha } from "./icons";
import { MoveToModal, TaskMenuModal, TaskNoticeCard, remainingLines, type TaskMenuItem, type TaskNotice } from "./lifecycle";
import { TASKS_QUERY_KEY } from "./query";

interface TaskPreviewTarget {
  path: string;
  size?: number;
}

function TaskFileModal({
  theme,
  taskId,
  file,
  onClose,
}: {
  theme: PluginTheme;
  taskId: string;
  file: TaskPreviewTarget | null;
  onClose: () => void;
}) {
  const read = useRpc(readTaskFile);
  const toast = useToast();
  const [preview, setPreview] = useState(true);

  const fileQuery = useQuery({
    queryKey: ["firstmate", "tasks", "file", taskId, file?.path ?? ""],
    queryFn: () => read({ taskId, path: file!.path }),
    enabled: file !== null,
  });

  if (file === null) return null;
  const markdown = isMarkdownFile(file.path);
  const data = fileQuery.data;
  const sizeLabel =
    data !== undefined && data !== null
      ? `${formatFileSize(data.size)} · read-only`
      : file.size !== undefined
        ? `${formatFileSize(file.size)} · read-only`
        : "read-only";

  return (
    <Modal title={file.path} open={true} onOpenChange={(next) => { if (!next) onClose(); }}>
      <Modal.Content scrollable={false} style={{ flex: 1 }} contentContainerStyle={{ flex: 1, padding: 14, gap: 10 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: FONT_SIZE.caption }}>
            {sizeLabel}
          </Text>
          {markdown && data?.content !== null && data?.content !== undefined ? (
            <IconButton
              icon={preview ? "Code" : "Eye"}
              label={preview ? "Raw" : "Preview"}
              showLabel
              theme={theme}
              onPress={() => setPreview((current) => !current)}
            />
          ) : null}
        </View>
        {fileQuery.isLoading ? (
          <View style={{ padding: 20, alignItems: "center" }}>
            <Spinner size={18} color={theme.colors.foregroundMuted} />
          </View>
        ) : fileQuery.error !== null ? (
          <Banner theme={theme} tone="danger" text={errorText(fileQuery.error)} />
        ) : data?.binary ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: FONT_SIZE.small }}>
            {file.path} is not a text file, so it cannot be previewed here.
          </Text>
        ) : data?.tooLarge ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: FONT_SIZE.small }}>
            {file.path} is {formatFileSize(data.size)}, too large to preview here.
          </Text>
        ) : (
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: 20 }}>
            {markdown && preview ? (
              <Markdown
                source={data?.content ?? ""}
                theme={theme}
                fontSize={FONT_SIZE.body}
                onOpenLink={(url) => void openExternalUrl(url).catch((caught: unknown) => toast.error(errorText(caught)))}
              />
            ) : (
              <Text
                selectable
                style={{
                  color: theme.colors.foreground,
                  fontFamily: MONOSPACE,
                  fontSize: FONT_SIZE.code,
                  lineHeight: lineHeightFor(FONT_SIZE.code),
                }}
              >
                {data?.content ?? ""}
              </Text>
            )}
          </ScrollView>
        )}
      </Modal.Content>
    </Modal>
  );
}

function ChangeTaskModelModal({
  theme,
  compact,
  open,
  currentValue,
  busy,
  onOpenChange,
  onSelect,
}: {
  theme: PluginTheme;
  compact: boolean;
  open: boolean;
  currentValue: string;
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (selection: string) => void;
}) {
  const models = useModelOptions();
  const [query, setQuery] = useState("");
  const available = useMemo(
    () => models.options.filter((option) => !option.value.startsWith("cheapskate/")),
    [models.options],
  );
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (needle === "") return available;
    return available.filter((option) =>
      `${option.label} ${option.detail ?? ""} ${option.value}`.toLowerCase().includes(needle),
    );
  }, [available, query]);
  const colors = theme.colors;

  return (
    <Modal title="Change model" open={open} onOpenChange={onOpenChange}>
      <Modal.Content scrollable={false} style={{ flex: 1 }} contentContainerStyle={{ flex: 1, padding: compact ? 12 : 16, gap: 10 }}>
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder={models.loading ? "Loading models…" : "Search models"}
          placeholderTextColor={colors.foregroundMuted}
          autoCorrect={false}
          autoCapitalize="none"
          autoFocus={!compact}
          style={{
            color: colors.foreground,
            fontSize: FONT_SIZE.subtitle,
            paddingHorizontal: 12,
            paddingVertical: 10,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
          }}
        />
        <Text style={{ color: colors.foregroundMuted, fontSize: FONT_SIZE.caption }}>
          {filtered.length === available.length
            ? `${available.length} models`
            : `${filtered.length} of ${available.length}`}
        </Text>
        <FlatList
          data={filtered}
          keyExtractor={(option) => option.value}
          style={{ flex: 1 }}
          keyboardShouldPersistTaps="handled"
          ListEmptyComponent={
            <Text style={{ color: colors.foregroundMuted, fontSize: FONT_SIZE.small, padding: 16, textAlign: "center" }}>
              {models.loading ? "Loading models…" : "No matching models."}
            </Text>
          }
          renderItem={({ item }) => {
            const active = item.value === currentValue;
            return (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={item.detail ? `${item.label}, ${item.detail}` : item.label}
                disabled={busy}
                onPress={() => {
                  onSelect(item.value);
                  onOpenChange(false);
                }}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 10,
                  paddingVertical: 10,
                  paddingHorizontal: 8,
                  borderBottomWidth: 1,
                  borderBottomColor: colors.border,
                  backgroundColor: active ? withAlpha(colors.accent, "18") : "transparent",
                }}
              >
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={{ color: colors.foreground, fontSize: FONT_SIZE.body }}>{item.label}</Text>
                  {item.detail ? (
                    <Text style={{ color: colors.foregroundMuted, fontSize: FONT_SIZE.caption }}>{item.detail}</Text>
                  ) : null}
                </View>
                {active ? <Icon name="Check" size={16} color={colors.accent} /> : null}
              </Pressable>
            );
          }}
        />
      </Modal.Content>
    </Modal>
  );
}

function StepRow({
  theme,
  step,
  isLast,
  working,
}: {
  theme: PluginTheme;
  step: TaskStep;
  isLast: boolean;
  working: boolean;
}) {
  const colors = theme.colors;
  const done = step.status === "completed";
  const now = step.status === "in_progress";
  const spinning = now && working;
  return (
    <View style={{ flexDirection: "row", gap: 10 }}>
      <View style={{ alignItems: "center", width: 16 }}>
        <View style={{ marginTop: 2 }}>
          {spinning ? (
            <Spinner size={15} color={colors.accent} />
          ) : (
            <Icon
              name={done ? "CheckCircle2" : now ? "CircleDot" : "CircleDashed"}
              size={15}
              color={colors.foregroundMuted}
            />
          )}
        </View>
        {isLast ? null : (
          <View style={{ flex: 1, width: 1, minHeight: 10, backgroundColor: colors.border, marginTop: 3 }} />
        )}
      </View>
      <View style={{ flex: 1, paddingBottom: isLast ? 0 : 10, gap: 2 }}>
        <Text
          style={{
            color: done ? colors.foregroundMuted : colors.foreground,
            fontSize: FONT_SIZE.small,
            fontWeight: spinning ? "600" : "400",
            lineHeight: lineHeightFor(FONT_SIZE.small),
          }}
        >
          {step.text}
        </Text>
        {step.detail === null ? null : (
          <Text style={{ color: colors.foregroundMuted, fontSize: FONT_SIZE.caption, lineHeight: lineHeightFor(FONT_SIZE.caption) }}>
            {step.detail}
          </Text>
        )}
      </View>
    </View>
  );
}

export function TaskPage({
  theme,
  compact,
  taskId,
  channels,
  allTasks,
  pollSeconds,
  navigation,
  onBack,
  onSelectChannel,
  onSelectTask,
}: {
  theme: PluginTheme;
  compact: boolean;
  taskId: string;
  channels: readonly Channel[];
  allTasks: readonly TaskListItem[];
  pollSeconds: number;
  navigation?: PluginHostNavigationActions | undefined;
  onBack: () => void;
  onSelectChannel: (slug: string) => void;
  onSelectTask: (id: string) => void;
}) {
  const show = useRpc(showTask);
  const start = useRpc(startTask);
  const retry = useRpc(retryTask);
  const remove = useRpc(deleteTask);
  const changeModel = useRpc(changeTaskModel);
  const sendPrompt = useRpc(sendTaskPrompt);
  const nudge = useRpc(nudgeTask);
  const pause = useRpc(pauseTask);
  const move = useRpc(moveTask);
  const resume = useRpc(resumeTask);
  const finish = useRpc(finishTask);
  const cancel = useRpc(cancelTask);
  const reopen = useRpc(reopenTask);
  const restart = useRpc(restartTask);
  const toast = useToast();
  const queryClient = useQueryClient();
  const pane = useRef<View>(null);
  const keyboard = useKeyboardOverlap(pane, { animate: false });
  const keyboardOpen = keyboard > 0;

  const [pageWidth, setPageWidth] = useState(0);
  const [stepsExpanded, setStepsExpanded] = useState(!compact);
  const [overviewExpanded, setOverviewExpanded] = useState(false);

  useEffect(() => {
    setOverviewExpanded(false);
  }, [taskId]);

  useEffect(() => {
    if (keyboardOpen) setOverviewExpanded(false);
  }, [keyboardOpen]);
  const [showBrief, setShowBrief] = useState(false);
  const [openFile, setOpenFile] = useState<TaskPreviewTarget | null>(null);
  const [modelModalOpen, setModelModalOpen] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [moveOpen, setMoveOpen] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [notice, setNotice] = useState<TaskNotice | null>(null);

  const detailQuery = useQuery({
    queryKey: ["firstmate", "tasks", "detail", taskId],
    queryFn: () => show({ id: taskId }),
    refetchInterval: pollSeconds * 1000,
  });

  function refreshAll(): void {
    void queryClient.invalidateQueries({ queryKey: TASKS_QUERY_KEY });
    void queryClient.invalidateQueries({ queryKey: ["firstmate", "tasks", "detail", taskId] });
  }

  function runAction<T>(promise: Promise<T>, onSuccess: (result: T) => void): void {
    setActionBusy(true);
    setNotice(null);
    promise
      .then(onSuccess)
      .catch((caught: unknown) => {
        toast.error(errorText(caught));
        refreshAll();
      })
      .finally(() => {
        setActionBusy(false);
        setFinishing(false);
      });
  }

  const fallbackTask = allTasks.find((item) => item.id === taskId) ?? null;
  const detail = detailQuery.data ?? null;
  const task = detail?.task ?? fallbackTask;
  const channel = task === null ? null : (channels.find((item) => item.slug === task.channel) ?? null);
  // Until the detail loads this is the list's copy, which may be older: it must not pass for a changed decision.
  const decisionKey = `task:${taskId}`;
  const signature = task === null || task.summary === null ? null : decisionSignature(task.summary);
  const sentDecision = useDecisionLock(decisionKey, signature, detail !== null);
  const twoColumn = !compact && pageWidth >= 660;
  const overlayDetails = compact || Platform.OS !== "web";
  const narrowChrome = compact || (pageWidth > 0 && pageWidth < 560);

  const styles = useMemo(() => {
    const { colors } = theme;
    return {
      root: { flex: 1, minWidth: 0, minHeight: 0, backgroundColor: colors.surface0 },
      header: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        flexWrap: "wrap" as const,
        gap: narrowChrome ? 6 : 8,
        paddingHorizontal: narrowChrome ? 12 : 24,
        paddingTop: narrowChrome ? 8 : 14,
        paddingBottom: narrowChrome ? 8 : 10,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
        flexShrink: 0,
      },
      chip: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 5,
        paddingHorizontal: 10,
        paddingVertical: 4,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
      },
      chipText: { color: colors.foreground, fontSize: FONT_SIZE.caption, fontWeight: "500" as const },
      channelChip: { borderColor: withAlpha(colors.accent, "88"), backgroundColor: withAlpha(colors.accent, "18") },
      channelChipText: { color: colors.accent, fontWeight: "600" as const },
      spacer: { flex: 1 },
      body: { padding: compact ? 14 : 24, gap: 12, maxWidth: 900, width: "100%" as const, alignSelf: "center" as const },
      embeddedTop: {
        paddingHorizontal: narrowChrome ? 12 : 24,
        paddingTop: narrowChrome ? 8 : 14,
        paddingBottom: narrowChrome ? 8 : 10,
        gap: narrowChrome ? 6 : 8,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
        flexShrink: 0,
      },
      embeddedDetailsScroll: {
        maxHeight: compact ? 220 : 250,
      },
      embeddedDetailsBody: {
        paddingTop: 6,
        paddingBottom: 6,
        gap: 10,
      },
      chatArea: {
        flex: 1,
        minHeight: 0,
        position: "relative" as const,
      },
      detailsOverlay: {
        position: "absolute" as const,
        top: 0,
        left: 0,
        right: 0,
        maxHeight: "78%" as const,
        zIndex: 10,
        backgroundColor: colors.surface0,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
        paddingHorizontal: narrowChrome ? 12 : 24,
        paddingBottom: 10,
      },
      detailsOverlayScroll: {
        flexGrow: 0,
      },
      title: {
        color: colors.foreground,
        fontSize: compact ? FONT_SIZE.heading : FONT_SIZE.display,
        fontWeight: "600" as const,
        lineHeight: lineHeightFor(compact ? FONT_SIZE.heading : FONT_SIZE.display),
      },
      titleCompact: {
        color: colors.foreground,
        fontSize: compact ? FONT_SIZE.subtitle : FONT_SIZE.heading,
        fontWeight: "600" as const,
        lineHeight: lineHeightFor(compact ? FONT_SIZE.subtitle : FONT_SIZE.heading),
        flexShrink: 1,
      },
      lead: { color: colors.foreground, fontSize: FONT_SIZE.body, lineHeight: lineHeightFor(FONT_SIZE.body), opacity: 0.9 },
      meta: { color: colors.foregroundMuted, fontSize: FONT_SIZE.small, lineHeight: lineHeightFor(FONT_SIZE.small) },
      card: {
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
        borderRadius: 12,
        paddingHorizontal: compact ? 12 : 16,
        paddingVertical: compact ? 10 : 12,
        gap: 8,
      },
      cardHeadingRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      cardTitle: {
        color: colors.foregroundMuted,
        fontSize: FONT_SIZE.micro,
        fontWeight: "700" as const,
        letterSpacing: 0.6,
        textTransform: "uppercase" as const,
      },
      btnsRow: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8, paddingTop: 2 },
      twoCol: { flexDirection: "row" as const, gap: 12, alignItems: "flex-start" as const },
      col: { flex: 1, minWidth: 0, gap: 12 },
      filesWrap: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8 },
      fileChip: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface0,
      },
      fileChipText: { color: colors.foreground, fontSize: FONT_SIZE.small },
      workerBlock: { gap: 6 },
      workerBlockSep: {
        borderTopWidth: 1,
        borderTopColor: colors.border,
        paddingTop: 8,
        marginTop: 2,
      },
      workerHeader: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        flexWrap: "wrap" as const,
        gap: 8,
      },
      workerStatus: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 5,
        flexShrink: 0,
      },
      workerStatusText: {
        fontSize: FONT_SIZE.caption,
        fontWeight: "600" as const,
      },
      workerTitle: {
        flex: 1,
        minWidth: 110,
        color: colors.foreground,
        fontSize: FONT_SIZE.small,
        fontWeight: "500" as const,
        lineHeight: lineHeightFor(FONT_SIZE.small),
      },
      workerProjectChip: {
        paddingHorizontal: 8,
        paddingVertical: 2,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface0,
      },
      workerProjectText: {
        color: colors.foregroundMuted,
        fontSize: FONT_SIZE.caption,
      },
      workerActions: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 8,
      },
      workerActionChip: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 5,
        paddingHorizontal: 9,
        paddingVertical: 4,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface0,
      },
      workerActionText: {
        color: colors.foreground,
        fontSize: FONT_SIZE.caption,
        fontWeight: "500" as const,
      },
      row: { flexDirection: "row" as const, alignItems: "baseline" as const, gap: 10 },
      rowTag: { width: 58, fontSize: FONT_SIZE.caption, fontWeight: "600" as const, flexShrink: 0 },
      rowText: { flex: 1, color: colors.foreground, fontSize: FONT_SIZE.small, lineHeight: lineHeightFor(FONT_SIZE.small) },
      timeCol: { width: 46, color: colors.foregroundMuted, fontSize: FONT_SIZE.caption, flexShrink: 0 },
      muted: { color: colors.foregroundMuted, fontSize: FONT_SIZE.small, lineHeight: lineHeightFor(FONT_SIZE.small) },
      link: { color: colors.accent, fontSize: FONT_SIZE.caption, fontWeight: "500" as const },
    };
  }, [theme, compact, narrowChrome]);

  if (task === null) {
    return (
      <View style={styles.root}>
        <View style={styles.header}>
          <Pressable accessibilityRole="button" style={styles.chip} onPress={onBack}>
            <Icon name="ChevronLeft" size={14} color={theme.colors.foreground} />
            <Text style={styles.chipText}>Tasks</Text>
          </Pressable>
        </View>
        <View style={styles.body}>
          {detailQuery.error !== null ? (
            <Banner theme={theme} tone="danger" text={errorText(detailQuery.error)} />
          ) : (
            <Spinner size={18} color={theme.colors.foregroundMuted} />
          )}
        </View>
      </View>
    );
  }

  const stateColor = taskStateTone(theme, task.state);
  const stateLabel = taskStateLine(task);
  const channelName = channel?.name ?? task.channel;
  const compactChannel = compact ? (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Show tasks in ${channelName}`}
      onPress={() => onSelectChannel(task.channel)}
      hitSlop={8}
    >
      <Text style={styles.meta}>
        · <Text style={{ color: theme.colors.accent, fontWeight: "600" }}>{channelName}</Text>
      </Text>
    </Pressable>
  ) : null;
  const model = taskModelLabel(task);
  const summary = task.summary;
  const brief = detail?.brief?.trim() ?? "";
  const channelNotes = detail?.channelNotes?.trim() ?? "";
  const goal = summary?.goal.trim() ?? "";
  const leadText = goal !== "" ? goal : brief;
  const hasSeparateBrief = goal !== "" && brief !== "" && brief !== goal;
  const siblings = otherChannelTasks(task, allTasks);
  const steps = detail?.steps ?? [];
  const completedSteps = steps.filter((step) => step.status === "completed").length;
  const activeStep =
    steps.find((step) => step.status === "in_progress") ??
    steps.find((step) => step.status === "pending") ??
    steps[steps.length - 1] ??
    null;
  const files = detail?.files ?? [];
  const workers = detail?.workers ?? [];
  const updates = detail?.updates ?? [];
  const agentArchived = detail?.agentArchived === true;

  // Trial 7: omit <AgentChat> on closed/archived/gone/unlaunched tasks so Paseo's
  // enabled Unarchive button can never revive an agent outside Reopen.
  const canEmbedChat =
    hostHasAgentChat &&
    task.agentId !== null &&
    (task.lifecycle === "open" ||
      task.lifecycle === "paused" ||
      (task.lifecycle === "starting" && task.error === null)) &&
    !agentArchived &&
    task.detail !== "agent gone";

  const moving = task.lifecycle === "moving";
  const canMove = !moving && !(task.lifecycle === "starting" && task.error === null);
  const canStart = task.lifecycle === "queued";
  const canRetry = task.error !== null && !moving;
  const canDeleteFailed = task.lifecycle === "starting" && task.error !== null;
  const canNudge = task.stalled === true && task.lifecycle === "open" && !agentArchived;
  const canChangeModel = task.lifecycle !== "done" && task.lifecycle !== "cancelled" && task.lifecycle !== "moving";
  const canSendActions =
    (summary?.actions.length ?? 0) > 0 &&
    task.agentId !== null &&
    !agentArchived &&
    (task.lifecycle === "open" || task.lifecycle === "paused");

  const openAgent =
    task.agentId !== null && !agentArchived && navigation !== undefined
      ? () => navigation.openAgent({ agentId: task.agentId! })
      : null;

  const closed = task.lifecycle === "done" || task.lifecycle === "cancelled";
  // No brief yet: nothing to pause or finish, and safe to delete outright.
  const awaitingBrief = task.awaitingBrief === true && (task.lifecycle === "open" || task.lifecycle === "starting");
  const canPause = task.lifecycle === "open" && !awaitingBrief;
  const canResume = task.lifecycle === "paused";
  const canFinish = task.lifecycle === "open" || task.lifecycle === "paused";
  const canCancel = canFinish || task.lifecycle === "queued" || task.lifecycle === "starting";

  const menuItems: TaskMenuItem[] = [];
  if (canChangeModel) {
    menuItems.push({
      key: "model",
      icon: "Cpu",
      label: "Change model",
      hint: model ?? "Choose the model for this task's agent",
      onPress: () => setModelModalOpen(true),
    });
  }
  if (!moving && openAgent !== null) {
    menuItems.push({
      key: "open",
      icon: "ExternalLink",
      label: "Open in Paseo",
      hint: "The agent's own tab",
      onPress: openAgent,
    });
  }
  if (canFinish) {
    menuItems.push({
      key: "restart",
      icon: "RefreshCw",
      label: "Restart agent",
      hint: "For an agent that is stuck or lost",
      confirm:
        "Archives this task's agent and starts a new one in the same desk, briefed from the request and the last summary. Workers, worktrees and branches stay.",
      onPress: handleRestart,
    });
  }
  if (canCancel) {
    menuItems.push({
      key: "cancel",
      icon: "Ban",
      label: "Cancel task",
      hint: "Close it without finishing",
      danger: true,
      confirm:
        "Archives this task's agent and workers and removes its clean worktrees. Every branch is kept, and a worktree with uncommitted work is kept and listed.",
      onPress: handleCancel,
    });
  }
  if (closed || canDeleteFailed || awaitingBrief) {
    menuItems.push({
      key: "delete",
      icon: "Trash2",
      label: "Delete task",
      hint: "Move its folder to the trash",
      danger: true,
      confirm: "Moves this task's folder to tasks/.trash/. Git branches are not touched.",
      onPress: handleDelete,
    });
  }

  const calloutText =
    task.state === "needs-you"
      ? (task.error ?? summary?.hold ?? task.detail)
      : task.state === "to-review"
        ? (summary?.now || task.detail)
        : null;
  const calloutTone = task.state === "to-review" ? theme.colors.statusSuccess : theme.colors.statusWarning;
  const updatedText = relativeTime(task.updatedAt);

  function handleMove(slug: string): void {
    runAction(move({ id: taskId, to: slug }), () => {
      refreshAll();
      toast.show(`Moving to #${slug}…`, { variant: "success" });
    });
  }

  function handleStart(): void {
    runAction(start({ id: taskId }), (res) => {
      refreshAll();
      if (res.task.error !== null) {
        toast.show(`Task failed to start: ${res.task.error}`, { variant: "warning" });
      } else {
        toast.show("Task started.", { variant: "success" });
      }
    });
  }

  function handleRetry(): void {
    runAction(retry({ id: taskId }), (res) => {
      refreshAll();
      if (res.task.error !== null) {
        toast.show(`Still failed: ${res.task.error}`, { variant: "warning" });
      } else {
        toast.show("Task launched.", { variant: "success" });
      }
    });
  }

  function handleDelete(): void {
    runAction(remove({ id: taskId }), (res) => {
      if (res.trashed === null) {
        refreshAll();
        setNotice({ tone: "danger", title: "Not deleted: the task still has these", lines: res.blocking });
        return;
      }
      void queryClient.invalidateQueries({ queryKey: TASKS_QUERY_KEY });
      toast.show("Task moved to trash.", { variant: "success" });
      onBack();
    });
  }

  /** The shared ending of a lifecycle action: say what happened, and list what did not go as planned. */
  function settle(result: { task: TaskListItem; warnings: string[] }, done: string): void {
    refreshAll();
    const lines = [...(result.task.error === null ? [] : [result.task.error]), ...result.warnings];
    if (lines.length > 0) setNotice({ tone: "warning", title: "Check this", lines });
    if (result.task.error !== null) return;
    toast.show(result.task.lifecycle === "queued" ? "Queued: the limit of working tasks is reached." : done, {
      variant: "success",
    });
  }

  function handlePause(): void {
    runAction(pause({ id: taskId }), (res) => settle(res, "Task paused."));
  }

  function handleResume(): void {
    runAction(resume({ id: taskId }), (res) => settle(res, "Task resumed."));
  }

  function handleReopen(): void {
    runAction(reopen({ id: taskId }), (res) => settle(res, "Task reopened."));
  }

  function handleRestart(): void {
    runAction(restart({ id: taskId }), (res) => settle(res, "A new agent has taken over."));
  }

  function handleDone(): void {
    setFinishing(true);
    runAction(finish({ id: taskId }), (res) => {
      if (res.done) {
        settle(res, "Task done.");
        return;
      }
      refreshAll();
      setNotice({
        tone: "danger",
        title: "Not done: this work is unfinished or has not landed",
        lines: [...res.blocking, ...res.warnings],
      });
    });
  }

  function handleCancel(): void {
    runAction(cancel({ id: taskId }), (res) => {
      settle(res, "Task cancelled.");
      if (res.kept.length === 0) return;
      setNotice({
        tone: "warning",
        title: "Cancelled. These worktrees were kept",
        lines: [...res.kept.map((entry) => `${entry.path}: ${entry.reasons.join("; ")}`), ...res.warnings],
      });
    });
  }

  function handleChangeModel(selection: string): void {
    runAction(changeModel({ id: taskId, provider: selection }), () => {
      refreshAll();
      toast.show(`Model changed to ${selection}.`, { variant: "success" });
    });
  }

  function handleNudge(): void {
    runAction(nudge({ id: taskId }), () => {
      refreshAll();
      toast.show("Nudged.", { variant: "success" });
    });
  }

  function handleActionPrompt(label: string, prompt: string): void {
    if (signature === null) return;
    const ticket = decisionLocks.begin(decisionKey, signature, label);
    if (ticket === null) return;
    const delivery = sendPrompt({ id: taskId, prompt }).then(
      (result) => {
        ticket.sent();
        return result;
      },
      (caught: unknown) => {
        ticket.failed();
        throw caught;
      },
    );
    runAction(delivery, () => {
      refreshAll();
      toast.show(`Sent "${label}".`, { variant: "success" });
    });
  }

  const movingCard = moving ? (
    <View style={styles.card}>
      <Text style={styles.cardTitle}>Moving</Text>
      <Text style={styles.muted}>
        This task is moving to another channel. Its conversation and the buttons stay off until the move finishes or is
        put back.
      </Text>
      {task.detail === null ? null : <Text style={styles.rowText}>{task.detail}</Text>}
    </View>
  ) : null;

  const awaitingCard = awaitingBrief ? (
    <View style={styles.card}>
      <Text style={styles.cardTitle}>No message yet</Text>
      <Text style={styles.muted}>
        {canEmbedChat
          ? "Send your first message below: it is what this task does. Its agent does nothing until then."
          : "Your first message to this task's agent is what the task does. Open it in Paseo to send it."}
      </Text>
    </View>
  ) : null;

  const calloutCard =
    calloutText !== null || canSendActions || canStart || canRetry || canDeleteFailed ? (
      calloutText === null && !canSendActions && canStart ? (
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Queued</Text>
          <Text style={styles.muted}>This task has not started yet.</Text>
          <View style={styles.btnsRow}>
            <IconButton
              icon="Play"
              label={actionBusy ? "Starting…" : "Start"}
              showLabel
              tone="accent"
              theme={theme}
              disabled={actionBusy}
              onPress={handleStart}
            />
          </View>
        </View>
      ) : (
        <View
          style={[
            styles.card,
            calloutText !== null
              ? {
                  borderColor: withAlpha(calloutTone, "88"),
                  backgroundColor: withAlpha(calloutTone, "14"),
                }
              : null,
          ]}
        >
          <Text style={[styles.cardTitle, calloutText !== null ? { color: calloutTone } : null]}>
            {calloutText !== null ? stateLabel : "Actions"}
          </Text>
          {calloutText === null ? null : <Text style={styles.rowText}>{calloutText}</Text>}
          {task.error !== null && summary?.hold !== null && summary?.hold !== undefined && summary.hold !== task.error ? (
            <Text style={styles.muted}>{summary.hold}</Text>
          ) : null}
          <View style={styles.btnsRow}>
            {canSendActions
              ? (summary?.actions ?? []).map((action, index) => (
                  <IconButton
                    key={`${index}:${action.label}`}
                    icon={index === 0 ? "Check" : "MessageSquare"}
                    label={action.label}
                    showLabel
                    tone={index === 0 ? "accent" : "default"}
                    theme={theme}
                    disabled={actionBusy || sentDecision !== null}
                    onPress={() => handleActionPrompt(action.label, action.prompt)}
                  />
                ))
              : null}
            {canRetry ? (
              <IconButton
                icon="RotateCcw"
                label={actionBusy ? "Retrying…" : "Try again"}
                showLabel
                tone="accent"
                theme={theme}
                disabled={actionBusy}
                onPress={handleRetry}
              />
            ) : null}
            {canDeleteFailed ? (
              <IconButton
                icon="Trash2"
                label="Delete"
                showLabel
                tone="danger"
                theme={theme}
                disabled={actionBusy}
                onPress={handleDelete}
              />
            ) : null}
          </View>
          {canSendActions && sentDecision !== null ? (
            <DecisionStatus sent={sentDecision} theme={theme} onChooseAgain={() => decisionLocks.release(decisionKey)} />
          ) : null}
        </View>
      )
    ) : null;

  const stalledCard = canNudge ? (
    <View style={styles.card}>
      <Text style={styles.cardTitle}>Stalled</Text>
      <Text style={styles.muted}>
        It says it is working, but nothing of this task is running, and it did not carry on when nudged.
      </Text>
      <View style={styles.btnsRow}>
        <IconButton
          icon="BellRing"
          label={actionBusy ? "Nudging…" : "Nudge"}
          showLabel
          tone="accent"
          theme={theme}
          disabled={actionBusy}
          onPress={handleNudge}
        />
      </View>
    </View>
  ) : null;

  const stepsCard =
    steps.length === 0 ? null : (
      <View style={styles.card}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Steps, ${completedSteps} of ${steps.length}`}
          onPress={() => setStepsExpanded((current) => !current)}
          style={styles.cardHeadingRow}
        >
          <Text style={styles.cardTitle}>
            Steps · {completedSteps} of {steps.length}
          </Text>
          <Icon name={stepsExpanded ? "ChevronDown" : "ChevronRight"} size={14} color={theme.colors.foregroundMuted} />
        </Pressable>
        {stepsExpanded ? (
          <View>
            {steps.map((step, index) => (
              <StepRow
                key={`${index}:${step.text}`}
                theme={theme}
                step={step}
                isLast={index === steps.length - 1}
                working={task.state === "working"}
              />
            ))}
          </View>
        ) : activeStep === null ? null : (
          <StepRow theme={theme} step={activeStep} isLast={true} working={task.state === "working"} />
        )}
      </View>
    );

  const channelNotesCard =
    channelNotes === "" ? null : (
      <View style={styles.card}>
        <Text style={styles.cardTitle}>Channel notes · {channelName}</Text>
        <Markdown
          source={channelNotes}
          theme={theme}
          fontSize={FONT_SIZE.small}
          onOpenLink={(url) => void openExternalUrl(url).catch((caught: unknown) => toast.error(errorText(caught)))}
        />
      </View>
    );


  const workersCard =
    workers.length === 0 ? null : (
      <View style={styles.card}>
        <Text style={styles.cardTitle}>Workers</Text>
        {workers.map((worker, index) => {
          const display = taskWorkerDisplay(theme, worker);
          const canOpenWorker = worker.agentId !== null && navigation !== undefined;
          const hasActions =
            (worker.hasReport && worker.reportPath !== null) ||
            (worker.hasBrief && worker.briefPath !== null) ||
            canOpenWorker;
          return (
            <View
              key={worker.key}
              style={[styles.workerBlock, index > 0 ? styles.workerBlockSep : null]}
            >
              <View style={styles.workerHeader}>
                <View style={styles.workerStatus}>
                  {display.running ? <Spinner size={12} color={display.color} /> : null}
                  <Text style={[styles.workerStatusText, { color: display.color }]}>
                    {display.label}
                  </Text>
                </View>
                <Text style={styles.workerTitle} numberOfLines={2}>
                  {worker.title}
                </Text>
                {worker.project === null || worker.project === "" ? null : (
                  <View style={styles.workerProjectChip}>
                    <Text style={styles.workerProjectText} numberOfLines={1}>
                      {worker.project}
                    </Text>
                  </View>
                )}
                {worker.hostName === null || worker.hostName === undefined ? null : (
                  <View style={styles.workerProjectChip}>
                    <Text style={styles.workerProjectText} numberOfLines={1}>
                      on {worker.hostName}
                    </Text>
                  </View>
                )}
              </View>
              {display.subtitle === null ? null : (
                <Text style={styles.muted} numberOfLines={2}>
                  {display.subtitle}
                </Text>
              )}
              {hasActions ? (
                <View style={styles.workerActions}>
                  {worker.hasReport && worker.reportPath !== null ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Preview ${worker.reportPath}`}
                      style={styles.workerActionChip}
                      onPress={() => setOpenFile({ path: worker.reportPath! })}
                    >
                      <Icon name="FileText" size={12} color={theme.colors.foregroundMuted} />
                      <Text style={styles.workerActionText}>report.md</Text>
                    </Pressable>
                  ) : null}
                  {worker.hasBrief && worker.briefPath !== null ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Preview ${worker.briefPath}`}
                      style={styles.workerActionChip}
                      onPress={() => setOpenFile({ path: worker.briefPath! })}
                    >
                      <Icon name="FileText" size={12} color={theme.colors.foregroundMuted} />
                      <Text style={styles.workerActionText}>brief.md</Text>
                    </Pressable>
                  ) : null}
                  {canOpenWorker ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Open worker ${worker.title} in Paseo`}
                      style={[
                        styles.workerActionChip,
                        display.needsPermission
                          ? {
                              borderColor: withAlpha(theme.colors.statusWarning, "99"),
                              backgroundColor: withAlpha(theme.colors.statusWarning, "20"),
                            }
                          : null,
                      ]}
                      onPress={() =>
                        navigation!.openAgent({
                          agentId: worker.agentId!,
                          ...(worker.serverId ? { serverId: worker.serverId } : {}),
                        })
                      }
                    >
                      <Icon
                        name="ExternalLink"
                        size={12}
                        color={display.needsPermission ? theme.colors.statusWarning : theme.colors.foregroundMuted}
                      />
                      <Text
                        style={[
                          styles.workerActionText,
                          display.needsPermission
                            ? { color: theme.colors.statusWarning, fontWeight: "600" }
                            : null,
                        ]}
                      >
                        Open in Paseo
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              ) : null}
            </View>
          );
        })}
      </View>
    );

  const siblingsCard =
    siblings.length === 0 ? null : (
      <View style={styles.card}>
        <Text style={styles.cardTitle}>Also in {channelName}</Text>
        {siblings.map(({ task: sibling, sameRepo }) => (
          <Pressable
            key={sibling.id}
            accessibilityRole="button"
            onPress={() => onSelectTask(sibling.id)}
            style={styles.row}
          >
            <Text style={[styles.rowTag, { color: taskStateTone(theme, sibling.state) }]} numberOfLines={1}>
              {taskStateLabel(sibling.state).toLowerCase()}
            </Text>
            <Text style={styles.rowText} numberOfLines={2}>
              {sibling.title}
              {sameRepo ? " · same repository" : ""}
            </Text>
          </Pressable>
        ))}
      </View>
    );

  const filesCard =
    files.length === 0 ? null : (
      <View style={styles.card}>
        <Text style={styles.cardTitle}>Files</Text>
        <View style={styles.filesWrap}>
          {files.map((file) => (
            <Pressable
              key={file.path}
              accessibilityRole="button"
              accessibilityLabel={`Open ${file.path}`}
              style={styles.fileChip}
              onPress={() => setOpenFile(file)}
            >
              <Icon
                name={isMarkdownFile(file.path) ? "FileText" : "File"}
                size={13}
                color={theme.colors.foregroundMuted}
              />
              <Text style={styles.fileChipText}>{file.path}</Text>
            </Pressable>
          ))}
        </View>
      </View>
    );

  const summaryExtraCard =
    summary !== null && (summary.prs.length > 0 || summary.decisions !== "" || summary.forOtherTasks !== "") ? (
      <View style={styles.card}>
        {summary.prs.length > 0 ? (
          <View style={{ gap: 6 }}>
            <Text style={styles.cardTitle}>Pull requests</Text>
            <View style={styles.filesWrap}>
              {summary.prs.map((pr) => {
                const isUrl = /^https?:\/\//i.test(pr);
                return isUrl ? (
                  <Pressable
                    key={pr}
                    accessibilityRole="link"
                    style={styles.fileChip}
                    onPress={() => void openExternalUrl(pr).catch((caught: unknown) => toast.error(errorText(caught)))}
                  >
                    <Icon name="GitPullRequest" size={13} color={theme.colors.accent} />
                    <Text style={[styles.fileChipText, { color: theme.colors.accent }]}>{pr}</Text>
                  </Pressable>
                ) : (
                  <View key={pr} style={styles.fileChip}>
                    <Text style={styles.fileChipText}>{pr}</Text>
                  </View>
                );
              })}
            </View>
          </View>
        ) : null}
        {summary.decisions !== "" ? (
          <View style={{ gap: 4 }}>
            <Text style={styles.cardTitle}>Decisions</Text>
            <Markdown
              source={summary.decisions}
              theme={theme}
              fontSize={FONT_SIZE.small}
              onOpenLink={(url) => void openExternalUrl(url).catch((caught: unknown) => toast.error(errorText(caught)))}
            />
          </View>
        ) : null}
        {summary.forOtherTasks !== "" ? (
          <View style={{ gap: 4 }}>
            <Text style={styles.cardTitle}>For the other tasks</Text>
            <Markdown
              source={summary.forOtherTasks}
              theme={theme}
              fontSize={FONT_SIZE.small}
              onOpenLink={(url) => void openExternalUrl(url).catch((caught: unknown) => toast.error(errorText(caught)))}
            />
          </View>
        ) : null}
      </View>
    ) : null;

  const updatesCard =
    updates.length === 0 ? null : (
      <View style={styles.card}>
        <Text style={styles.cardTitle}>Updates</Text>
        {updates.map((update) => (
          <View key={update.key} style={styles.row}>
            <Text style={styles.timeCol}>{updateTimeLabel(update.at)}</Text>
            <Text style={styles.rowText}>{update.text}</Text>
          </View>
        ))}
      </View>
    );

  const noticeCard =
    notice === null ? null : <TaskNoticeCard theme={theme} notice={notice} onDismiss={() => setNotice(null)} />;
  const leftover = closed && detail?.remaining !== undefined ? remainingLines(detail.remaining) : [];
  const remainingCard =
    leftover.length === 0 ? null : (
      <View style={styles.card}>
        <Text style={styles.cardTitle}>Still here</Text>
        <Text style={styles.muted}>Delete is refused until these are gone. Nothing here is removed for you.</Text>
        {leftover.map((line) => (
          <Text key={line} selectable style={styles.rowText}>
            {line}
          </Text>
        ))}
      </View>
    );

  const rightStack = [workersCard, channelNotesCard, siblingsCard, filesCard].filter((card) => card !== null);
  const detailsCards = (
    <>
      {leadText === "" ? null : <Text style={styles.lead}>{leadText}</Text>}
      {hasSeparateBrief ? (
        <Pressable accessibilityRole="button" onPress={() => setShowBrief((current) => !current)}>
          <Text style={styles.link}>{showBrief ? "Hide original request" : "Show original request"}</Text>
        </Pressable>
      ) : null}
      {hasSeparateBrief && showBrief ? (
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Original request</Text>
          <Text style={styles.muted}>{brief}</Text>
        </View>
      ) : null}
      {summary === null && detail !== null && detailQuery.error === null ? (
        <Text style={styles.muted}>No summary yet. Folder: tasks/{task.channel}/{task.id}/</Text>
      ) : null}
      {twoColumn && (stepsCard !== null || rightStack.length > 0) ? (
        <View style={styles.twoCol}>
          {stepsCard === null ? null : <View style={styles.col}>{stepsCard}</View>}
          {rightStack.length === 0 ? null : <View style={styles.col}>{rightStack}</View>}
        </View>
      ) : (
        <>
          {stepsCard}
          {workersCard}
          {channelNotesCard}
          {siblingsCard}
          {filesCard}
        </>
      )}
      {remainingCard}
      {summaryExtraCard}
      {updatesCard}
    </>
  );

  return (
    <View
      ref={pane}
      style={styles.root}
      onLayout={(event) => setPageWidth(event.nativeEvent.layout.width)}
    >
      <View style={styles.header}>
        {compact ? (
          <Pressable accessibilityRole="button" style={styles.chip} onPress={onBack}>
            <Icon name="ChevronLeft" size={14} color={theme.colors.foreground} />
            <Text style={styles.chipText}>Tasks</Text>
          </Pressable>
        ) : (
          <>
            <ChannelBadge theme={theme} icon={channel?.icon ?? "hash"} size={22} iconSize={13} />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Show tasks in ${channelName}`}
              style={[styles.chip, styles.channelChip]}
              onPress={() => onSelectChannel(task.channel)}
            >
              <Text style={[styles.chipText, styles.channelChipText]}>{channelName}</Text>
            </Pressable>
            {(summary?.repos ?? []).map((repo) => (
              <View key={`${repo.name}@${repo.branch ?? ""}`} style={styles.chip}>
                <Text style={styles.chipText}>
                  {repo.branch ? `${repo.name}@${repo.branch}` : repo.name}
                </Text>
              </View>
            ))}
            {model === null ? null : (
              <View style={styles.chip}>
                <Text style={styles.chipText}>{model}</Text>
              </View>
            )}
          </>
        )}
        <View style={styles.spacer} />
        {canStart ? (
          <IconButton
            icon="Play"
            label="Start"
            showLabel={!compact}
            tone="accent"
            theme={theme}
            disabled={actionBusy}
            onPress={handleStart}
          />
        ) : null}
        {canMove ? (
          <IconButton
            icon="ArrowRightLeft"
            label="Move to…"
            showLabel
            theme={theme}
            disabled={actionBusy}
            onPress={() => setMoveOpen(true)}
          />
        ) : null}
        {canPause ? (
          <IconButton icon="Pause" label="Pause" showLabel theme={theme} disabled={actionBusy} onPress={handlePause} />
        ) : null}
        {canResume ? (
          <IconButton icon="Play" label="Resume" showLabel theme={theme} disabled={actionBusy} onPress={handleResume} />
        ) : null}
        {canFinish && !awaitingBrief ? (
          <IconButton
            icon="Check"
            label={finishing ? "Closing…" : "Done"}
            showLabel
            tone="accent"
            theme={theme}
            disabled={actionBusy}
            onPress={handleDone}
          />
        ) : null}
        {closed ? (
          <IconButton icon="RotateCcw" label="Reopen" showLabel theme={theme} disabled={actionBusy} onPress={handleReopen} />
        ) : null}
        {menuItems.length === 0 ? null : (
          <IconButton
            icon="MoreHorizontal"
            label="Task actions"
            theme={theme}
            disabled={actionBusy}
            onPress={() => setMenuOpen(true)}
          />
        )}
        {compact ? null : (
          <IconButton icon="X" label="Close task" theme={theme} onPress={onBack} />
        )}
      </View>

      {canEmbedChat ? (
        <>
          <View style={styles.embeddedTop}>
            {detailQuery.error !== null ? <Banner theme={theme} tone="danger" text={errorText(detailQuery.error)} /> : null}
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <Text style={styles.titleCompact} numberOfLines={keyboardOpen ? 1 : 2}>
                  {task.title}
                </Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                  {task.state === "working" ? (
                    <Spinner size={12} color={stateColor} />
                  ) : (
                    <Icon name={taskStateIcon(task.state)} size={12} color={stateColor} />
                  )}
                  <Text style={[styles.meta, { color: stateColor, fontWeight: "600" }]}>{stateLabel}</Text>
                  {compactChannel}
                  {updatedText === "" ? null : <Text style={styles.meta}>· {updatedText}</Text>}
                </View>
              </View>
              <IconButton
                icon={overviewExpanded ? "ChevronUp" : "ChevronDown"}
                label={overviewExpanded ? "Hide details" : "Details"}
                showLabel
                theme={theme}
                onPress={() => setOverviewExpanded((current) => !current)}
              />
            </View>
            {noticeCard !== null || awaitingCard !== null || movingCard !== null || calloutCard !== null || stalledCard !== null ? (
              <ScrollView
                style={{ maxHeight: compact ? 120 : 160, flexGrow: 0 }}
                contentContainerStyle={{ gap: 8 }}
                keyboardShouldPersistTaps="handled"
              >
                {noticeCard}
                {awaitingCard}
                {movingCard}
                {calloutCard}
                {stalledCard}
              </ScrollView>
            ) : null}
            {!overlayDetails && overviewExpanded ? (
              <ScrollView style={styles.embeddedDetailsScroll} contentContainerStyle={styles.embeddedDetailsBody}>
                {detailsCards}
              </ScrollView>
            ) : null}
          </View>
          <View style={styles.chatArea}>
            <AgentChat agentId={task.agentId!} testID="firstmate-task-chat" />
            {overlayDetails && overviewExpanded ? (
              <View
                testID="firstmate-task-details-overlay"
                style={styles.detailsOverlay}
              >
                <ScrollView
                  style={styles.detailsOverlayScroll}
                  contentContainerStyle={styles.embeddedDetailsBody}
                  keyboardShouldPersistTaps="handled"
                >
                  {detailsCards}
                </ScrollView>
              </View>
            ) : null}
          </View>
        </>
      ) : (
        <ScrollView contentContainerStyle={styles.body}>
          {detailQuery.error !== null ? <Banner theme={theme} tone="danger" text={errorText(detailQuery.error)} /> : null}
          <View style={{ gap: 6 }}>
            <Text style={styles.title}>{task.title}</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
              {task.state === "working" ? (
                <Spinner size={13} color={stateColor} />
              ) : (
                <Icon name={taskStateIcon(task.state)} size={13} color={stateColor} />
              )}
              <Text style={[styles.meta, { color: stateColor, fontWeight: "600" }]}>{stateLabel}</Text>
              {compactChannel}
              {updatedText === "" ? null : <Text style={styles.meta}>· updated {updatedText}</Text>}
              {calloutText === null && task.detail !== null && task.detail !== stateLabel ? (
                <Text style={styles.meta}>· {task.detail}</Text>
              ) : null}
            </View>
          </View>
          {noticeCard}
          {awaitingCard}
          {movingCard}
          {calloutCard}
          {stalledCard}
          {detailsCards}
          {agentArchived ? (
            <Text style={styles.muted}>
              Conversation hidden while this task's agent is archived.
            </Text>
          ) : null}
        </ScrollView>
      )}

      <TaskMenuModal theme={theme} items={menuItems} open={menuOpen} onOpenChange={setMenuOpen} />
      <MoveToModal
        theme={theme}
        channels={channels}
        current={task.channel}
        open={moveOpen}
        busy={actionBusy}
        onOpenChange={setMoveOpen}
        onMove={handleMove}
      />
      <TaskFileModal theme={theme} taskId={task.id} file={openFile} onClose={() => setOpenFile(null)} />
      <ChangeTaskModelModal
        theme={theme}
        compact={compact}
        open={modelModalOpen}
        currentValue={model ?? ""}
        busy={actionBusy}
        onOpenChange={setModelModalOpen}
        onSelect={handleChangeModel}
      />
    </View>
  );
}
