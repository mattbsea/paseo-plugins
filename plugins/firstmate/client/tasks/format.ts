/**
 * Pure formatting, grouping, and filtering rules for the Tasks screens.
 */
import type { PluginTheme } from "@getpaseo/plugin";

import {
  isWorkerWaitingOffline,
  type Channel,
  type TaskListItem,
  type TaskShownState,
  type TaskWorker,
} from "../../shared/tasks";

export { TASKS_SCREEN_ID } from "../../shared/tasks";

export const GENERAL_CHANNEL_SLUG = "general";

/** Open tasks under a channel heading. Needs you and To review are also listed in the top sections. */
const CHANNEL_ORDER_STATES: readonly TaskShownState[] = [
  "needs-you",
  "to-review",
  "working",
  "waiting",
  "paused",
  "queued",
];
const CLOSED_STATES = new Set<TaskShownState>(["done", "cancelled"]);

export function previewChannelSlug(name: string): string {
  const words = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((word) => word !== "");
  return words.join("-").slice(0, 40).replace(/-+$/, "");
}

export function taskStateLabel(state: TaskShownState): string {
  switch (state) {
    case "needs-you":
      return "Needs you";
    case "to-review":
      return "To review";
    case "working":
      return "Working";
    case "waiting":
      return "Waiting";
    case "paused":
      return "Paused";
    case "queued":
      return "Queued";
    case "done":
      return "Done";
    case "cancelled":
      return "Cancelled";
  }
}

export function taskStateTone(theme: PluginTheme, state: TaskShownState): string {
  switch (state) {
    case "needs-you":
      return theme.colors.statusWarning;
    case "to-review":
      return theme.colors.statusSuccess;
    case "working":
      return theme.colors.accent;
    default:
      return theme.colors.foregroundMuted;
  }
}

export function taskStateIcon(state: TaskShownState): string {
  switch (state) {
    case "needs-you":
      return "AlertCircle";
    case "to-review":
      return "CircleDot";
    case "working":
      return "Loader";
    case "waiting":
    case "paused":
      return "PauseCircle";
    case "queued":
      return "CircleDashed";
    case "done":
      return "CheckCircle2";
    case "cancelled":
      return "XCircle";
  }
}

/** Compact age label for list rows: "now", "12m", "2h", "3d". */
export function shortAge(iso: string, now: number = Date.now()): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 45) return "now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 36) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

/** HH:MM clock label for update rows, falling back to date when older than today. */
export function updateTimeLabel(iso: string, now: number = Date.now()): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const date = new Date(then);
  const today = new Date(now);
  if (
    date.getFullYear() === today.getFullYear() &&
    date.getMonth() === today.getMonth() &&
    date.getDate() === today.getDate()
  ) {
    const hours = String(date.getHours()).padStart(2, "0");
    const minutes = String(date.getMinutes()).padStart(2, "0");
    return `${hours}:${minutes}`;
  }
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

export function isTaskOpen(task: Pick<TaskListItem, "lifecycle">): boolean {
  return task.lifecycle !== "done" && task.lifecycle !== "cancelled";
}

export interface ChannelGroup {
  channel: Channel;
  /** Every non-closed task matching the filter in this channel, including ones hoisted to the top. */
  openCount: number;
  /** Open tasks under the channel heading: Needs you, To review, then Working, Waiting, Paused, Queued. */
  visibleTasks: TaskListItem[];
  /** Closed tasks (Done, Cancelled), folded by default. */
  doneTasks: TaskListItem[];
}

export interface GroupedTasks {
  activeChannels: Channel[];
  archivedChannels: Channel[];
  selectedChannel: Channel | null;
  needsYou: TaskListItem[];
  toReview: TaskListItem[];
  channelGroups: ChannelGroup[];
  totalMatched: number;
}

function newestFirst(a: TaskListItem, b: TaskListItem): number {
  return b.updatedAt.localeCompare(a.updatedAt);
}

function sortActiveChannels(channels: readonly Channel[]): Channel[] {
  const nonGeneral = channels.filter((channel) => channel.slug !== GENERAL_CHANNEL_SLUG);
  const general = channels.filter((channel) => channel.slug === GENERAL_CHANNEL_SLUG);
  return [...nonGeneral, ...general];
}

export function groupTasksList(input: {
  channels: readonly Channel[];
  tasks: readonly TaskListItem[];
  channelFilter: string | null;
  searchQuery: string;
}): GroupedTasks {
  const { channels, tasks, channelFilter } = input;
  const needle = input.searchQuery.trim().toLowerCase();

  const activeChannels = sortActiveChannels(channels.filter((channel) => !channel.archived));
  const archivedChannels = channels.filter((channel) => channel.archived);
  const selectedChannel =
    channelFilter === null ? null : (channels.find((channel) => channel.slug === channelFilter) ?? null);

  const visibleChannelSlugs = new Set(
    selectedChannel !== null ? [selectedChannel.slug] : activeChannels.map((channel) => channel.slug),
  );

  const matched = tasks.filter((task) => {
    if (!visibleChannelSlugs.has(task.channel)) return false;
    if (needle !== "" && !task.title.toLowerCase().includes(needle)) return false;
    return true;
  });

  const needsYou = matched.filter((task) => task.state === "needs-you").sort(newestFirst);
  const toReview = matched.filter((task) => task.state === "to-review").sort(newestFirst);

  const shownChannels = selectedChannel !== null ? [selectedChannel] : activeChannels;
  const channelGroups: ChannelGroup[] = [];
  for (const channel of shownChannels) {
    const inChannel = matched.filter((task) => task.channel === channel.slug);
    if (needle !== "" && selectedChannel === null && inChannel.length === 0) continue;
    const openCount = inChannel.filter(isTaskOpen).length;
    const visibleTasks = inChannel
      .filter((task) => CHANNEL_ORDER_STATES.includes(task.state))
      .sort((a, b) => {
        const orderDiff = CHANNEL_ORDER_STATES.indexOf(a.state) - CHANNEL_ORDER_STATES.indexOf(b.state);
        return orderDiff !== 0 ? orderDiff : newestFirst(a, b);
      });
    const doneTasks = inChannel.filter((task) => CLOSED_STATES.has(task.state)).sort(newestFirst);
    channelGroups.push({ channel, openCount, visibleTasks, doneTasks });
  }

  return {
    activeChannels,
    archivedChannels,
    selectedChannel,
    needsYou,
    toReview,
    channelGroups,
    totalMatched: matched.length,
  };
}

export interface ChannelCounts {
  open: number;
  needsYou: number;
  toReview: number;
  done: number;
}

export function channelCounts(tasks: readonly TaskListItem[], slug: string): ChannelCounts {
  let open = 0;
  let needsYou = 0;
  let toReview = 0;
  let done = 0;
  for (const task of tasks) {
    if (task.channel !== slug) continue;
    if (isTaskOpen(task)) open += 1;
    if (task.state === "needs-you") needsYou += 1;
    else if (task.state === "to-review") toReview += 1;
    else if (CLOSED_STATES.has(task.state)) done += 1;
  }
  return { open, needsYou, toReview, done };
}

export function formatChannelCounts(counts: ChannelCounts): string {
  const parts: string[] = [];
  if (counts.open > 0 && counts.open !== counts.needsYou + counts.toReview) parts.push(`${counts.open} open`);
  if (counts.needsYou > 0) parts.push(`${counts.needsYou} needs you`);
  if (counts.toReview > 0) parts.push(`${counts.toReview} to review`);
  if (counts.done > 0) parts.push(`${counts.done} done`);
  return parts.length === 0 ? "No tasks" : parts.join(" · ");
}

export interface SiblingTask {
  task: TaskListItem;
  sameRepo: boolean;
}

export function otherChannelTasks(task: TaskListItem, allTasks: readonly TaskListItem[]): SiblingTask[] {
  const myRepos = new Set((task.summary?.repos ?? []).map((repo) => repo.name.toLowerCase()));
  return allTasks
    .filter((other) => other.id !== task.id && other.channel === task.channel)
    .sort((a, b) => {
      const openDiff = Number(isTaskOpen(b)) - Number(isTaskOpen(a));
      return openDiff !== 0 ? openDiff : newestFirst(a, b);
    })
    .map((other) => ({
      task: other,
      sameRepo:
        myRepos.size > 0 && (other.summary?.repos ?? []).some((repo) => myRepos.has(repo.name.toLowerCase())),
    }));
}

export function taskModelLabel(task: Pick<TaskListItem, "provider" | "model">): string | null {
  if (task.provider !== null && task.model !== null) return `${task.provider}/${task.model}`;
  return task.model ?? task.provider;
}

export function isMarkdownFile(path: string): boolean {
  return /\.(md|markdown)$/i.test(path);
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface TaskWorkerDisplay {
  label: string;
  color: string;
  running: boolean;
  needsPermission: boolean;
  subtitle: string | null;
}

export function taskWorkerDisplay(theme: PluginTheme, worker: TaskWorker): TaskWorkerDisplay {
  const colors = theme.colors;
  const reportText = worker.report?.text.trim() ?? "";
  const subtitle =
    reportText !== "" && reportText !== worker.title.trim()
      ? reportText
      : worker.pendingPermissions > 0
        ? `Waiting on ${worker.pendingPermissions} permission${worker.pendingPermissions === 1 ? "" : "s"}`
        : null;

  if (isWorkerWaitingOffline(worker)) {
    return {
      label: "offline",
      color: colors.statusWarning,
      running: false,
      needsPermission: false,
      subtitle: `Waiting: ${worker.hostName ?? "another machine"} offline`,
    };
  }
  if (worker.pendingPermissions > 0) {
    return { label: "needs input", color: colors.statusWarning, running: false, needsPermission: true, subtitle };
  }
  if (worker.status === "error") {
    return { label: "failed", color: colors.statusDanger, running: false, needsPermission: false, subtitle };
  }
  if (worker.status === "running" || worker.status === "initializing") {
    return { label: "working", color: colors.accent, running: true, needsPermission: false, subtitle };
  }
  switch (worker.report?.state) {
    case "failed":
      return { label: "failed", color: colors.statusDanger, running: false, needsPermission: false, subtitle };
    case "needs-decision":
      return { label: "needs input", color: colors.statusWarning, running: false, needsPermission: false, subtitle };
    case "blocked":
      return { label: "blocked", color: colors.statusWarning, running: false, needsPermission: false, subtitle };
    case "paused":
      return { label: "paused", color: colors.foregroundMuted, running: false, needsPermission: false, subtitle };
    case "done":
      return { label: "done", color: colors.foregroundMuted, running: false, needsPermission: false, subtitle };
    case "resolved":
      return { label: "resolved", color: colors.foregroundMuted, running: false, needsPermission: false, subtitle };
    case "working":
      return { label: "idle", color: colors.foregroundMuted, running: false, needsPermission: false, subtitle };
    default:
      if (worker.hasReport) {
        return { label: "done", color: colors.foregroundMuted, running: false, needsPermission: false, subtitle };
      }
      if (worker.archived || worker.status === "closed") {
        return { label: "closed", color: colors.foregroundMuted, running: false, needsPermission: false, subtitle };
      }
      if (worker.status === null) {
        return { label: "recorded", color: colors.foregroundMuted, running: false, needsPermission: false, subtitle };
      }
      return { label: "idle", color: colors.foregroundMuted, running: false, needsPermission: false, subtitle };
  }
}

/** The state's own words: a detail that already opens with them, "Waiting: nas offline", stands in for them. */
export function taskStateLine(task: Pick<TaskListItem, "state" | "detail">): string {
  const label = taskStateLabel(task.state);
  return task.detail?.startsWith(`${label}:`) === true ? task.detail : label;
}

export function taskStatusSubtitle(task: TaskListItem): string {
  const label = taskStateLabel(task.state);
  if (taskStateLine(task) !== label) return taskStateLine(task);
  if (task.state === "queued") return task.detail ? `${label} · ${task.detail}` : `${label} · Starts when you say`;
  if (task.detail) return `${label} · ${task.detail}`;
  return label;
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * A coming instant in the reader's local time: `today 09:00`, `tomorrow 09:00`, `Monday 09:00` within
 * the week, then `12 Jan 09:00`, with the year when it is another one. Empty when it cannot be read.
 */
export function nextRunLabel(iso: string, now: number = Date.now()): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  const today = new Date(now);
  const pad = (value: number) => String(value).padStart(2, "0");
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  // Calendar days apart, counted in UTC so a clock change cannot make one of them 23 hours.
  const days = Math.round(
    (Date.UTC(at.getFullYear(), at.getMonth(), at.getDate()) -
      Date.UTC(today.getFullYear(), today.getMonth(), today.getDate())) /
      86_400_000,
  );
  if (days === 0) return `today ${time}`;
  if (days === 1) return `tomorrow ${time}`;
  if (days > 1 && days < 7) return `${WEEKDAYS[at.getDay()]} ${time}`;
  const year = at.getFullYear() === today.getFullYear() ? "" : ` ${at.getFullYear()}`;
  return `${at.getDate()} ${MONTHS[at.getMonth()]}${year} ${time}`;
}
