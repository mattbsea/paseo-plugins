/**
 * Read-only task page over a task folder (`3-task-page` / `6-phone` mockups).
 * Conversation, composer, answer buttons (step 3), live workers (step 5), and
 * moving / lifecycle buttons (steps 6 and 9) are intentionally excluded here.
 */
import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl, useRpc, type PluginHostNavigationActions } from "@getpaseo/plugin/client";
import { Icon, Modal, useToast } from "@getpaseo/plugin/client/react-native";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";

import {
  readTaskFile,
  showTask,
  type Channel,
  type TaskFileEntry,
  type TaskListItem,
  type TaskStep,
} from "../../shared/tasks";
import { relativeTime } from "../format";
import { Markdown } from "../markdown";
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
  taskStateTone,
  updateTimeLabel,
} from "./format";
import { withAlpha } from "./icons";

function TaskFileModal({
  theme,
  taskId,
  file,
  onClose,
}: {
  theme: PluginTheme;
  taskId: string;
  file: TaskFileEntry | null;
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

  return (
    <Modal title={file.path} open={true} onOpenChange={(next) => { if (!next) onClose(); }}>
      <Modal.Content scrollable={false} style={{ flex: 1 }} contentContainerStyle={{ flex: 1, padding: 14, gap: 10 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: FONT_SIZE.caption }}>
            {formatFileSize(file.size)} · read-only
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

function StepRow({
  theme,
  step,
  isLast,
}: {
  theme: PluginTheme;
  step: TaskStep;
  isLast: boolean;
}) {
  const colors = theme.colors;
  const done = step.status === "completed";
  const now = step.status === "in_progress";
  return (
    <View style={{ flexDirection: "row", gap: 10 }}>
      <View style={{ alignItems: "center", width: 16 }}>
        <View style={{ marginTop: 2 }}>
          {now ? (
            <Spinner size={15} color={colors.accent} />
          ) : (
            <Icon
              name={done ? "CheckCircle2" : "CircleDashed"}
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
            fontWeight: now ? "600" : "400",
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
  const toast = useToast();
  const [pageWidth, setPageWidth] = useState(0);
  const [stepsExpanded, setStepsExpanded] = useState(!compact);
  const [showBrief, setShowBrief] = useState(false);
  const [openFile, setOpenFile] = useState<TaskFileEntry | null>(null);

  const detailQuery = useQuery({
    queryKey: ["firstmate", "tasks", "detail", taskId],
    queryFn: () => show({ id: taskId }),
    refetchInterval: pollSeconds * 1000,
  });

  const fallbackTask = allTasks.find((item) => item.id === taskId) ?? null;
  const detail = detailQuery.data ?? null;
  const task = detail?.task ?? fallbackTask;
  const channel = task === null ? null : (channels.find((item) => item.slug === task.channel) ?? null);
  const twoColumn = !compact && pageWidth >= 660;

  const styles = useMemo(() => {
    const { colors } = theme;
    return {
      root: { flex: 1, minWidth: 0, minHeight: 0, backgroundColor: colors.surface0 },
      header: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        flexWrap: "wrap" as const,
        gap: 8,
        paddingHorizontal: compact ? 14 : 24,
        paddingTop: compact ? 10 : 14,
        paddingBottom: 10,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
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
      spacer: { flex: 1 },
      body: { padding: compact ? 14 : 24, gap: 12, maxWidth: 900, width: "100%" as const, alignSelf: "center" as const },
      title: {
        color: colors.foreground,
        fontSize: compact ? FONT_SIZE.heading : FONT_SIZE.display,
        fontWeight: "600" as const,
        lineHeight: lineHeightFor(compact ? FONT_SIZE.heading : FONT_SIZE.display),
      },
      lead: { color: colors.foreground, fontSize: FONT_SIZE.body, lineHeight: lineHeightFor(FONT_SIZE.body), opacity: 0.9 },
      meta: { color: colors.foregroundMuted, fontSize: FONT_SIZE.small, lineHeight: lineHeightFor(FONT_SIZE.small) },
      card: {
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
        borderRadius: 12,
        paddingHorizontal: compact ? 12 : 16,
        paddingVertical: compact ? 11 : 13,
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
      row: { flexDirection: "row" as const, alignItems: "baseline" as const, gap: 10 },
      rowTag: { width: 58, fontSize: FONT_SIZE.caption, fontWeight: "600" as const, flexShrink: 0 },
      rowText: { flex: 1, color: colors.foreground, fontSize: FONT_SIZE.small, lineHeight: lineHeightFor(FONT_SIZE.small) },
      timeCol: { width: 46, color: colors.foregroundMuted, fontSize: FONT_SIZE.caption, flexShrink: 0 },
      muted: { color: colors.foregroundMuted, fontSize: FONT_SIZE.small, lineHeight: lineHeightFor(FONT_SIZE.small) },
      link: { color: colors.accent, fontSize: FONT_SIZE.caption, fontWeight: "500" as const },
    };
  }, [theme, compact]);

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
  const stateLabel = taskStateLabel(task.state);
  const channelName = channel?.name ?? task.channel;
  const model = taskModelLabel(task);
  const summary = task.summary;
  const brief = detail?.brief?.trim() ?? "";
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
  const updates = detail?.updates ?? [];
  const openAgent =
    task.agentId !== null && navigation !== undefined
      ? () => navigation.openAgent({ agentId: task.agentId! })
      : null;

  const calloutText =
    task.state === "needs-you"
      ? (task.error ?? summary?.hold ?? task.detail)
      : task.state === "to-review"
        ? (summary?.now || task.detail)
        : null;
  const calloutTone = task.state === "to-review" ? theme.colors.statusSuccess : theme.colors.statusWarning;
  const updatedText = relativeTime(task.updatedAt);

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
              <StepRow key={`${index}:${step.text}`} theme={theme} step={step} isLast={index === steps.length - 1} />
            ))}
          </View>
        ) : activeStep === null ? null : (
          <StepRow theme={theme} step={activeStep} isLast={true} />
        )}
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

  const rightStack = [siblingsCard, filesCard].filter((card) => card !== null);

  return (
    <View style={styles.root} onLayout={(event) => setPageWidth(event.nativeEvent.layout.width)}>
      <View style={styles.header}>
        {compact ? (
          <Pressable accessibilityRole="button" style={styles.chip} onPress={onBack}>
            <Icon name="ChevronLeft" size={14} color={theme.colors.foreground} />
            <Text style={styles.chipText}>Tasks</Text>
          </Pressable>
        ) : (
          <>
            <ChannelBadge theme={theme} icon={channel?.icon ?? "hash"} size={22} iconSize={13} />
            <Pressable accessibilityRole="button" style={styles.chip} onPress={() => onSelectChannel(task.channel)}>
              <Text style={styles.chipText}>{channelName}</Text>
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
        {openAgent === null ? null : (
          <IconButton icon="ExternalLink" label="Open in Paseo" showLabel theme={theme} onPress={openAgent} />
        )}
        {compact ? null : (
          <IconButton icon="X" label="Close task" theme={theme} onPress={onBack} />
        )}
      </View>

      <ScrollView contentContainerStyle={styles.body}>
        {detailQuery.error !== null ? <Banner theme={theme} tone="danger" text={errorText(detailQuery.error)} /> : null}

        <View style={{ gap: 6 }}>
          <Text style={styles.title}>{task.title}</Text>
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
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            {task.state === "working" ? (
              <Spinner size={13} color={stateColor} />
            ) : (
              <Icon name={taskStateIcon(task.state)} size={13} color={stateColor} />
            )}
            <Text style={[styles.meta, { color: stateColor, fontWeight: "600" }]}>{stateLabel}</Text>
            {compact ? <Text style={styles.meta}>· {channelName}</Text> : null}
            {updatedText === "" ? null : <Text style={styles.meta}>· updated {updatedText}</Text>}
            {calloutText === null && task.detail !== null ? (
              <Text style={styles.meta}>· {task.detail}</Text>
            ) : null}
          </View>
        </View>

        {calloutText === null ? null : (
          <View
            style={[
              styles.card,
              {
                borderColor: withAlpha(calloutTone, "88"),
                backgroundColor: withAlpha(calloutTone, "14"),
              },
            ]}
          >
            <Text style={[styles.cardTitle, { color: calloutTone }]}>{stateLabel}</Text>
            <Text style={styles.rowText}>{calloutText}</Text>
            {task.error !== null && summary?.hold !== null && summary?.hold !== undefined && summary.hold !== task.error ? (
              <Text style={styles.muted}>{summary.hold}</Text>
            ) : null}
          </View>
        )}

        {summary === null && detail !== null && detailQuery.error === null ? (
          <Text style={styles.muted}>No summary yet. Read-only view of tasks/{task.channel}/{task.id}/</Text>
        ) : null}

        {twoColumn && (stepsCard !== null || rightStack.length > 0) ? (
          <View style={styles.twoCol}>
            {stepsCard === null ? null : <View style={styles.col}>{stepsCard}</View>}
            {rightStack.length === 0 ? null : <View style={styles.col}>{rightStack}</View>}
          </View>
        ) : (
          <>
            {stepsCard}
            {siblingsCard}
            {filesCard}
          </>
        )}

        {summaryExtraCard}
        {updatesCard}

        <Text style={[styles.muted, { paddingTop: 4 }]}>
          Folder: tasks/{task.channel}/{task.id}/ · Read-only view
        </Text>
      </ScrollView>

      <TaskFileModal theme={theme} taskId={task.id} file={openFile} onClose={() => setOpenFile(null)} />
    </View>
  );
}
