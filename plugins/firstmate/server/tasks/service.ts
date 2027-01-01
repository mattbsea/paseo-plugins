/**
 * Server handlers for FirstMate Tasks (step 2).
 *
 * Every channel and task record read/write goes through `bin/fm-tasks`.
 * Polling never creates the tasks folder on disk: an uninitialized root
 * reports `initialized: false` until the user turns Tasks on or creates a
 * channel.
 *
 * The sweep behind notifications and the stall nudge is `supervise.ts`, wired up here.
 */
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative } from "node:path";

import { CREW_LABELS, type CrewReportSummary, type FirstmateConfig, type Suggestion } from "../../shared/fleet";
import {
  BrokenChannelSchema,
  BrokenTaskSchema,
  ChannelSchema,
  TaskListItemSchema,
  cancelTask as cancelTaskRpc,
  changeTaskModel as changeTaskModelRpc,
  createChannel as createChannelRpc,
  createTask as createTaskRpc,
  deleteTask as deleteTaskRpc,
  editChannel as editChannelRpc,
  finishTask as finishTaskRpc,
  initTasks as initTasksRpc,
  loadTasks as loadTasksRpc,
  moveTask as moveTaskRpc,
  nudgeTask as nudgeTaskRpc,
  pauseTask as pauseTaskRpc,
  readTaskFile as readTaskFileRpc,
  renameChannel as renameChannelRpc,
  reopenTask as reopenTaskRpc,
  restartTask as restartTaskRpc,
  resumeTask as resumeTaskRpc,
  retryTask as retryTaskRpc,
  sendTaskPrompt as sendTaskPromptRpc,
  setChannelArchived as setChannelArchivedRpc,
  showTask as showTaskRpc,
  startTask as startTaskRpc,
  type Channel,
  type ScheduledTask,
  type TaskDetail,
  type TaskFileEntry,
  type TaskListItem,
  type TaskStep,
  type TaskStepStatus,
  type TaskUpdateRow,
  type TaskWorker,
  type TasksOverview,
  isWorkerWaitingOffline,
} from "../../shared/tasks";
import { daemonSupportsTasks } from "../cli";
import { resolveHome, resolveTasksRoot } from "../config";
import { parseCrewReport } from "../crew-report";
import { cleanRelative, readTextFile, resolveInHome } from "../files";
import { pluginDir } from "../data-dir";
import { ReportCache, fetchLiveAgent, listAgents } from "../fleet";
import { isHomeReady, readSuggestions } from "../home";
import type { PaseoAgent, PaseoApi } from "../host-types";
import { lastingPaseo } from "../lasting-paseo";
import { isMidTurn } from "../mate";
import { prWatchTaskWarning } from "../watch-files";
import type { RecurringWatch } from "../watches";
import { TaskActivityTracker, registerTaskActivityHooks } from "./activity";
import { registerTaskOpenHook } from "./charter";
import { FmTasksError, runFmTasks } from "./command";
import { captureFirstMessage } from "./first-message";
import { isRealDirectory, refreshTasksIndex, writeTasksIndex } from "./index-file";
import {
  changeTaskAgentModel,
  createTaskAndLaunch,
  drainTaskQueue,
  restartTaskAgent,
  retryFailedTask,
  sendTaskAgentPrompt,
  startQueuedTask,
  type LaunchHooks,
} from "./launch";
import { cancelTask, deleteTask, finishTask, pauseTask, remainingWork, reopenTask, resumeTask } from "./lifecycle";
import { beginTaskMove, moveTask, recoverMoves } from "./move";
import { TaskNotifier } from "./notifications";
import { withOpenTasks } from "./recurring";
import {
  EMPTY_REMOTE_SNAPSHOT,
  RemoteHosts,
  parseWorkerHost,
  readInitialPrompt,
  type RemoteSnapshot,
} from "./remote";
import { CHANNEL_SLUG_RE, TaskRequestsProcessor, type MoveTaskHook } from "./requests";
import { StallTracker } from "./stall";
import { TaskSupervisor } from "./supervise";
import { TaskBriefer } from "./briefing";
import { TaskTitleSummarizer } from "./title";

const MAX_TASK_FILES = 200;
const MAX_WORKER_DOC_SCAN_BYTES = 65_536;
const MAX_CACHED_WORKER_REPORTS = 500;
const WORKER_LABEL_KEY = "firstmate.worker";
const WORKER_FILE_PATTERN = /^workers\/([^/]+)\/(brief\.md|report\.md)$/;

interface RuntimeEntry {
  agent?: "running" | "idle" | "error" | "gone" | "none";
  workersRunning?: number;
  permission?: boolean;
  stalled?: boolean;
  /** Machines, comma-separated, holding unfinished workers that cannot be reached. */
  offline?: string;
}

function mapAgentStatus(agent: PaseoAgent): NonNullable<RuntimeEntry["agent"]> {
  switch (agent.status) {
    case "running":
    case "initializing":
      return "running";
    case "idle":
      return "idle";
    case "error":
      return "error";
    case "closed":
      return "gone";
    default:
      return "none";
  }
}

export function buildTaskRuntime(
  taskAgents: readonly PaseoAgent[],
  workerAgents: readonly PaseoAgent[],
): Record<string, RuntimeEntry> {
  const runtime: Record<string, RuntimeEntry> = {};
  for (const agent of taskAgents) {
    const taskId = agent.labels[CREW_LABELS.task];
    if (typeof taskId !== "string" || taskId === "") continue;
    const entry = runtime[taskId] ?? {};
    entry.agent = mapAgentStatus(agent);
    if (agent.pendingPermissions.length > 0) entry.permission = true;
    runtime[taskId] = entry;
  }
  for (const worker of workerAgents) {
    const taskId = worker.labels[CREW_LABELS.task];
    if (typeof taskId !== "string" || taskId === "") continue;
    const entry = runtime[taskId] ?? {};
    if (worker.status === "running" || worker.status === "initializing") {
      entry.workersRunning = (entry.workersRunning ?? 0) + 1;
    }
    if (worker.pendingPermissions.length > 0) entry.permission = true;
    runtime[taskId] = entry;
  }
  return runtime;
}

async function subdirectories(path: string): Promise<string[]> {
  try {
    const dirents = await readdir(path, { withFileTypes: true });
    return dirents.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).map((entry) => entry.name);
  } catch {
    return [];
  }
}

/** Marks each task holding unfinished work on a machine that cannot be reached. */
export async function addOfflineMachines(
  runtime: Record<string, RuntimeEntry>,
  tasksRoot: string,
  remote: RemoteSnapshot,
): Promise<void> {
  for (const channel of await subdirectories(tasksRoot)) {
    for (const taskId of await subdirectories(join(tasksRoot, channel))) {
      const folders = await scanTaskWorkerFolders(join(tasksRoot, channel, taskId));
      const records = remote.workers.filter((worker) => worker.agent.labels[CREW_LABELS.task] === taskId);
      if (folders.length === 0 && records.length === 0) continue;
      const machines = mergeTaskWorkers(records, folders, remote)
        .filter(isWorkerWaitingOffline)
        .map((worker) => worker.hostName ?? "another machine");
      if (machines.length === 0) continue;
      runtime[taskId] = { ...runtime[taskId], offline: [...new Set(machines)].sort().join(", ") };
    }
  }
}

export async function collectTaskRuntime(
  paseo: PaseoApi,
  tasksRoot: string,
  remoteHosts: RemoteHosts,
): Promise<Record<string, RuntimeEntry>> {
  const remote = await remoteHosts.snapshot(paseo);
  let runtime: Record<string, RuntimeEntry> = {};
  try {
    const [taskAgents, workerAgents] = await Promise.all([
      listAgents(paseo, { labels: { [CREW_LABELS.role]: CREW_LABELS.taskRole } }),
      listAgents(paseo, { labels: { [CREW_LABELS.role]: CREW_LABELS.taskCrewRole } }),
    ]);
    const remoteAgents = remote.workers
      .filter((worker) => worker.hostOnline && !worker.agent.archivedAt)
      .map((worker) => worker.agent);
    runtime = buildTaskRuntime(taskAgents, [...workerAgents, ...remoteAgents]);
  } catch (error) {
    console.warn("[firstmate] could not read live task agents for runtime state:", error);
  }
  try {
    await addOfflineMachines(runtime, tasksRoot, remote);
  } catch (error) {
    console.warn("[firstmate] could not check workers on other machines:", error);
  }
  return runtime;
}

/** The unarchived task agents and workers; throws when Paseo cannot list them. */
async function listTaskAgents(paseo: PaseoApi): Promise<PaseoAgent[]> {
  const lists = await Promise.all(
    [CREW_LABELS.taskRole, CREW_LABELS.taskCrewRole].map((role) =>
      listAgents(paseo, { labels: { [CREW_LABELS.role]: role } }),
    ),
  );
  return lists.flat();
}

/** `stalled` on a task that is waiting only because it was nudged and did not carry on. */
function markStalled(task: TaskListItem, runtime: Record<string, RuntimeEntry>): TaskListItem {
  return runtime[task.id]?.stalled === true && task.state === "waiting" && task.summary?.state === "working"
    ? { ...task, stalled: true }
    : task;
}

async function rootExists(tasksRoot: string): Promise<boolean> {
  try {
    await lstat(tasksRoot);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function parseChannelOutput(result: Record<string, unknown>): Channel {
  const { ok: _ok, ...fields } = result;
  return ChannelSchema.parse(fields);
}

async function refreshIndexBestEffort(tasksRoot: string, runtime: Record<string, RuntimeEntry> = {}): Promise<void> {
  try {
    await refreshTasksIndex(tasksRoot, runtime);
  } catch (error) {
    console.warn("[firstmate] could not refresh .index.md:", error);
  }
}

export async function initTasksStore(tasksRoot: string): Promise<{ tasksRoot: string; createdGeneral: boolean }> {
  const result = await runFmTasks(tasksRoot, ["init"]);
  const root = typeof result.root === "string" ? result.root : tasksRoot;
  await refreshIndexBestEffort(root);
  return {
    tasksRoot: root,
    createdGeneral: result.createdGeneral === true,
  };
}

/** What the list shows beside the records: from the first mate's home, not from the tasks folder. */
export interface OverviewExtras {
  suggestions?: Suggestion[];
  recurring?: RecurringWatch[];
  /** The limit of tasks working at once, to say whether a new one would be queued. */
  limit?: number;
}

export async function loadTasksOverview(
  tasksRoot: string,
  runtime: Record<string, RuntimeEntry> = {},
  supported = true,
  extras: OverviewExtras = {},
): Promise<TasksOverview> {
  const suggestions = extras.suggestions ?? [];
  const recurring = extras.recurring ?? [];
  if (!supported) {
    return {
      supported: false,
      initialized: false,
      tasksRoot,
      channels: [],
      tasks: [],
      needsUser: 0,
      brokenChannels: [],
      brokenTasks: [],
      suggestions: [],
      scheduled: [],
    };
  }
  const unopened = (): ScheduledTask[] => recurring.map((watch) => ({ ...watch, openTaskId: null, openTaskState: null }));
  if (!(await rootExists(tasksRoot))) {
    return {
      supported: true,
      initialized: false,
      tasksRoot,
      channels: [],
      tasks: [],
      needsUser: 0,
      brokenChannels: [],
      brokenTasks: [],
      suggestions,
      scheduled: unopened(),
    };
  }
  const runtimeJson = JSON.stringify(runtime);
  try {
    const raw = await runFmTasks(tasksRoot, [
      "overview",
      "--runtime",
      "-",
      ...(extras.limit === undefined ? [] : ["--limit", String(extras.limit)]),
    ], { stdin: runtimeJson });
    const tasks = TaskListItemSchema.array()
      .parse(raw.tasks ?? [])
      .map((task) => markStalled(task, runtime));
    const overview: TasksOverview = {
      supported: true,
      initialized: true,
      tasksRoot,
      channels: ChannelSchema.array().parse(raw.channels ?? []),
      tasks,
      needsUser: typeof raw.needsUser === "number" ? raw.needsUser : 0,
      spareIds: (raw.spareIds ?? []) as string[],
      brokenChannels: BrokenChannelSchema.array().parse(raw.brokenChannels ?? []),
      brokenTasks: BrokenTaskSchema.array().parse(raw.brokenTasks ?? []),
      suggestions,
      scheduled: await withOpenTasks(tasksRoot, recurring, tasks),
      ...(raw.full === true ? { atLimit: true } : {}),
    };
    await writeTasksIndex(tasksRoot, overview).catch((error: unknown) => {
      console.warn("[firstmate] could not write .index.md:", error);
    });
    return overview;
  } catch (error) {
    if (error instanceof FmTasksError && (error.code === "not-found" || error.code === "not_found") && !(await rootExists(tasksRoot))) {
      return {
        supported: true,
        initialized: false,
        tasksRoot,
        channels: [],
        tasks: [],
        needsUser: 0,
        brokenChannels: [],
        brokenTasks: [],
        suggestions,
        scheduled: unopened(),
      };
    }
    throw error;
  }
}

export async function createTaskChannel(
  tasksRoot: string,
  input: { name: string; icon: string; purpose: string },
): Promise<Channel> {
  if (!(await rootExists(tasksRoot)) || !(await isRealDirectory(join(tasksRoot, "general")))) {
    await runFmTasks(tasksRoot, ["init"]);
  }
  const result = await runFmTasks(tasksRoot, [
    "channel",
    "create",
    input.name,
    "--icon",
    input.icon,
    "--purpose",
    input.purpose,
  ]);
  const channel = parseChannelOutput(result);
  await refreshIndexBestEffort(tasksRoot);
  return channel;
}

export async function renameTaskChannel(tasksRoot: string, input: { slug: string; name: string }): Promise<Channel> {
  const result = await runFmTasks(tasksRoot, ["channel", "rename", input.slug, input.name]);
  const channel = parseChannelOutput(result);
  await refreshIndexBestEffort(tasksRoot);
  return channel;
}

export async function editTaskChannel(
  tasksRoot: string,
  input: { slug: string; icon?: string | undefined; purpose?: string | undefined },
): Promise<Channel> {
  const args = ["channel", "edit", input.slug];
  if (input.icon !== undefined) args.push("--icon", input.icon);
  if (input.purpose !== undefined) args.push("--purpose", input.purpose);
  const result = await runFmTasks(tasksRoot, args);
  const channel = parseChannelOutput(result);
  await refreshIndexBestEffort(tasksRoot);
  return channel;
}

export async function archiveTaskChannel(
  tasksRoot: string,
  input: { slug: string; archived: boolean },
): Promise<Channel> {
  const result = await runFmTasks(tasksRoot, ["channel", input.archived ? "archive" : "unarchive", input.slug]);
  const channel = parseChannelOutput(result);
  await refreshIndexBestEffort(tasksRoot);
  return channel;
}

function normalizeStepStatus(raw: unknown, completed: unknown): TaskStepStatus {
  if (raw === "completed" || raw === "done") return "completed";
  if (raw === "in_progress" || raw === "in-progress" || raw === "active" || raw === "working") return "in_progress";
  if (raw === "pending" || raw === "todo" || raw === "queued") return "pending";
  return completed === true ? "completed" : "pending";
}

function parseStepList(raw: unknown): TaskStep[] | null {
  if (!Array.isArray(raw)) return null;
  const steps: TaskStep[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    const text = typeof record.text === "string" ? record.text.trim() : typeof record.title === "string" ? record.title.trim() : "";
    if (text === "") continue;
    const detailRaw =
      typeof record.detail === "string"
        ? record.detail.trim()
        : typeof record.note === "string"
          ? record.note.trim()
          : "";
    steps.push({
      text,
      status: normalizeStepStatus(record.status, record.completed),
      detail: detailRaw === "" ? null : detailRaw,
    });
  }
  return steps;
}

function extractSteps(events: readonly Record<string, unknown>[]): TaskStep[] {
  let latest: TaskStep[] = [];
  for (const event of events) {
    const candidate = parseStepList(event.todos) ?? parseStepList(event.steps) ?? parseStepList(event.items);
    if (candidate !== null) latest = candidate;
  }
  return latest;
}

function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return null;
}

const LIFECYCLE_LABELS: Readonly<Record<string, string>> = {
  open: "Opened",
  start: "Started",
  pause: "Paused",
  resume: "Resumed",
  done: "Marked done",
  cancel: "Cancelled",
  reopen: "Reopened",
  "clear-error": "Error cleared",
  "record-agent": "Agent recorded",
};

function formatActivityText(event: Record<string, unknown>): string {
  const type = typeof event.type === "string" ? event.type : "event";
  const explicit = firstString(event.text, event.message, event.closing, event.summary, event.detail);
  if (type === "created") {
    const channel = firstString(event.channel);
    const from = firstString(event.from);
    const watch = firstString(event.watch);
    const source = from === null ? "" : ` (${from}${watch === null ? "" : `: ${watch}`})`;
    if (channel !== null) return `Created in #${channel}${source}.`;
    return explicit ?? "Task created.";
  }
  if (type === "nudge") {
    return "Nudged: nothing of this task was running.";
  }
  if (type === "briefing") {
    if (event.action === "prepared") return "A briefing helper prepared the brief.";
    if (event.action === "failed") {
      const error = firstString(event.error);
      return `No brief was prepared, so your words alone are the brief${error === null ? "." : `: ${error}`}`;
    }
    return "A briefing helper is preparing the brief.";
  }
  if (type === "brief") {
    return "Your first message became the brief.";
  }
  if (type === "message") {
    return explicit === null ? "You sent a message." : `You: ${explicit}`;
  }
  if (type === "model") {
    const provider = firstString(event.provider);
    const model = firstString(event.model);
    if (provider !== null) return `Changed model to ${model === null ? provider : `${provider}/${model}`}.`;
    return explicit ?? "Model changed.";
  }
  if (type === "queued") {
    return event.reason === "later" ? "Queued for later." : "Queued (waiting for a free slot).";
  }
  if (type === "lifecycle") {
    const action = firstString(event.action);
    if (action === "fail") {
      const error = firstString(event.error);
      return error === null ? "Failed." : `Failed: ${error}`;
    }
    if (action !== null) return LIFECYCLE_LABELS[action] ?? action;
    const lifecycle = firstString(event.lifecycle);
    return lifecycle === null ? "Lifecycle updated." : `Lifecycle: ${lifecycle}`;
  }
  if (type === "move" || type === "moved") {
    const from = firstString(event.from);
    const to = firstString(event.to);
    if (from !== null && to !== null) return `Moved from #${from} to #${to}.`;
    return explicit ?? "Moved.";
  }
  if (type === "title") {
    const to = firstString(event.to, event.title);
    return to !== null ? `Titled "${to}".` : (explicit ?? "Title updated.");
  }
  if (type === "state") {
    const state = firstString(event.state);
    if (state !== null && explicit !== null) return `${state}: ${explicit}`;
    return explicit ?? state ?? "State updated.";
  }
  if (type === "unreadable") {
    return "Unreadable activity line.";
  }
  return explicit ?? type;
}

export function normalizeActivity(raw: unknown): { steps: TaskStep[]; updates: TaskUpdateRow[] } {
  if (!Array.isArray(raw)) return { steps: [], updates: [] };
  const events = raw.filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null);
  const steps = extractSteps(events);
  const updates: TaskUpdateRow[] = [];
  events.forEach((event, index) => {
    const at = typeof event.at === "string" ? event.at : "";
    const kind = typeof event.type === "string" ? event.type : "event";
    updates.push({
      key: `${at}:${kind}:${index}`,
      at,
      kind,
      text: formatActivityText(event),
    });
  });
  updates.reverse();
  return { steps, updates };
}

function isInside(root: string, candidate: string): boolean {
  const between = relative(root, candidate);
  return between === "" || (!between.startsWith("..") && !isAbsolute(between));
}

async function listTaskFiles(taskFolder: string): Promise<TaskFileEntry[]> {
  const filesDir = join(taskFolder, "files");
  let filesRoot: string;
  try {
    const info = await stat(filesDir);
    if (!info.isDirectory()) return [];
    filesRoot = await realpath(filesDir);
  } catch {
    return [];
  }

  const collected: TaskFileEntry[] = [];

  async function walk(currentDir: string): Promise<void> {
    if (collected.length >= MAX_TASK_FILES) return;
    let dirents;
    try {
      dirents = await readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const dirent of dirents) {
      if (collected.length >= MAX_TASK_FILES) return;
      const full = join(currentDir, dirent.name);
      try {
        const real = await realpath(full);
        if (!isInside(filesRoot, real)) continue;
        const info = await stat(real);
        if (info.isDirectory()) {
          await walk(full);
        } else if (info.isFile()) {
          const relPath = relative(filesRoot, real).split("\\").join("/");
          collected.push({
            name: dirent.name,
            path: relPath,
            size: info.size,
            modifiedMs: Math.floor(info.mtimeMs),
          });
        }
      } catch {
        // Vanished or dangling symlink; skip.
      }
    }
  }

  await walk(filesRoot);
  collected.sort((a, b) => a.path.localeCompare(b.path));
  return collected;
}

/**
 * Reads `<tasksRoot>/<channelSlug>/notes.md` read-only, refusing symlinks and
 * path traversal. Returns `null` when missing, binary, too large, or empty.
 */
export async function readChannelNotes(tasksRoot: string, channelSlug: string): Promise<string | null> {
  if (!CHANNEL_SLUG_RE.test(channelSlug)) return null;
  try {
    const { absolute } = await resolveInHome(tasksRoot, `${channelSlug}/notes.md`);
    const linkInfo = await lstat(absolute);
    if (linkInfo.isSymbolicLink() || !linkInfo.isFile()) return null;
    const file = await readTextFile(tasksRoot, `${channelSlug}/notes.md`);
    if (file.binary || file.tooLarge || file.content === null) return null;
    return file.content.trim() === "" ? null : file.content;
  } catch {
    return null;
  }
}


interface WorkerFolderRecord {
  name: string;
  hasBrief: boolean;
  briefPath: string | null;
  hasReport: boolean;
  reportPath: string | null;
  modifiedMs: number;
  briefText: string | null;
  reportSummary: CrewReportSummary | null;
  /** The host `brief.md` records; both null for a worker on this machine. */
  serverId?: string | null;
  machine?: string | null;
}

interface WorkerAgentRecord {
  agent: PaseoAgent;
  report: CrewReportSummary | null;
  initialPrompt: string | null;
  /** Set for a worker on another machine, absent for one here. */
  serverId?: string;
  hostName?: string | null;
  hostOnline?: boolean;
}

async function readTextPrefix(path: string, maxBytes: number): Promise<string | null> {
  let handle;
  try {
    handle = await open(path, "r");
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    const slice = buffer.subarray(0, bytesRead);
    if (slice.includes(0)) return null;
    return slice.toString("utf8");
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

async function scanTaskWorkerFolders(taskFolder: string): Promise<WorkerFolderRecord[]> {
  const workersDir = join(taskFolder, "workers");
  let taskReal: string;
  let workersReal: string;
  try {
    const info = await lstat(workersDir);
    if (info.isSymbolicLink() || !info.isDirectory()) return [];
    taskReal = await realpath(taskFolder);
    workersReal = await realpath(workersDir);
    if (!isInside(taskReal, workersReal)) return [];
  } catch {
    return [];
  }

  let dirents;
  try {
    dirents = await readdir(workersReal, { withFileTypes: true });
  } catch {
    return [];
  }

  const folders: WorkerFolderRecord[] = [];
  for (const dirent of dirents) {
    if (dirent.name.startsWith(".")) continue;
    const workerDir = join(workersReal, dirent.name);
    try {
      const dirInfo = await lstat(workerDir);
      if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) continue;
      const workerReal = await realpath(workerDir);
      if (!isInside(workersReal, workerReal)) continue;

      let hasBrief = false;
      let hasReport = false;
      let modifiedMs = Math.floor(dirInfo.mtimeMs);
      let briefText: string | null = null;
      let reportSummary: CrewReportSummary | null = null;

      for (const docName of ["brief.md", "report.md"] as const) {
        const docPath = join(workerReal, docName);
        try {
          const docInfo = await lstat(docPath);
          if (docInfo.isSymbolicLink() || !docInfo.isFile()) continue;
          const docReal = await realpath(docPath);
          if (!isInside(workerReal, docReal)) continue;
          const mtime = Math.floor(docInfo.mtimeMs);
          if (mtime > modifiedMs) modifiedMs = mtime;
          if (docName === "brief.md") {
            hasBrief = true;
            briefText = await readTextPrefix(docReal, MAX_WORKER_DOC_SCAN_BYTES);
          } else {
            hasReport = true;
            const reportText = docInfo.size <= MAX_WORKER_DOC_SCAN_BYTES
              ? await readTextPrefix(docReal, MAX_WORKER_DOC_SCAN_BYTES)
              : null;
            reportSummary = parseCrewReport(reportText);
          }
        } catch {
          // Missing or inaccessible file; treat as absent.
        }
      }

      if (!hasBrief && !hasReport) continue;
      folders.push({
        name: dirent.name,
        hasBrief,
        briefPath: hasBrief ? `workers/${dirent.name}/brief.md` : null,
        hasReport,
        reportPath: hasReport ? `workers/${dirent.name}/report.md` : null,
        modifiedMs,
        briefText,
        reportSummary,
        ...parseWorkerHost(briefText),
      });
    } catch {
      // Vanished or inaccessible folder; skip.
    }
  }

  folders.sort((a, b) => a.name.localeCompare(b.name));
  return folders;
}

function workerSlug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function workerSortRank(worker: TaskWorker): number {
  if (worker.pendingPermissions > 0) return 0;
  if (worker.status === "running" || worker.status === "initializing" || isWorkerWaitingOffline(worker)) return 1;
  if (worker.status === "error") return 2;
  if (worker.agentId !== null && !worker.archived && worker.status !== "closed") return 3;
  return 4;
}

/** Where a folder's brief says its worker runs, resolved against Paseo's hosts; null for this machine. */
function folderHost(
  folder: WorkerFolderRecord,
  remote: RemoteSnapshot,
): { serverId: string | null; hostName: string; hostOnline: boolean } | null {
  const machine = folder.machine?.toLowerCase() ?? null;
  let serverId = folder.serverId ?? null;
  if (serverId === null) {
    if (machine === null || machine === remote.selfLabel?.toLowerCase()) return null;
    serverId = [...remote.hosts].find(([, host]) => host.label?.toLowerCase() === machine)?.[0] ?? null;
  }
  if (serverId !== null && serverId === remote.selfServerId) return null;
  const host = serverId === null ? undefined : remote.hosts.get(serverId);
  return {
    serverId,
    hostName: host?.label ?? folder.machine ?? serverId!.slice(0, 12),
    hostOnline: host?.online === true,
  };
}

/** A brief without its host header, which every brief for one machine shares. */
function briefBody(brief: string): string {
  return brief.replace(/^\uFEFF?\s*---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
}

export function mergeTaskWorkers(
  agents: readonly WorkerAgentRecord[],
  folders: readonly WorkerFolderRecord[],
  remote: RemoteSnapshot = EMPTY_REMOTE_SNAPSHOT,
): TaskWorker[] {
  const sortedAgents = [...agents].sort((a, b) => {
    const aArchived = a.agent.archivedAt !== null && a.agent.archivedAt !== undefined ? 1 : 0;
    const bArchived = b.agent.archivedAt !== null && b.agent.archivedAt !== undefined ? 1 : 0;
    if (aArchived !== bArchived) return aArchived - bArchived;
    return b.agent.updatedAt.localeCompare(a.agent.updatedAt);
  });

  const matchedFolder = new Map<string, WorkerFolderRecord>();
  const claimedFolders = new Set<string>();

  const hostsByFolder = new Map(folders.map((folder) => [folder.name, folderHost(folder, remote)]));

  /** A folder recording another machine is only ever a worker on that machine. */
  function runsWhere(entry: WorkerAgentRecord, folder: WorkerFolderRecord): boolean {
    const host = hostsByFolder.get(folder.name);
    if (!host) return true;
    return entry.serverId !== undefined && (host.serverId === null || host.serverId === entry.serverId);
  }

  function claim(agentId: string, folder: WorkerFolderRecord): void {
    matchedFolder.set(agentId, folder);
    claimedFolders.add(folder.name);
  }

  // Pass 1: explicit `firstmate.worker` label match.
  for (const entry of sortedAgents) {
    const explicit = entry.agent.labels[WORKER_LABEL_KEY]?.trim();
    if (!explicit) continue;
    const folder = folders.find(
      (candidate) =>
        !claimedFolders.has(candidate.name) &&
        runsWhere(entry, candidate) &&
        (candidate.name === explicit || candidate.name.toLowerCase() === explicit.toLowerCase()),
    );
    if (folder !== undefined) claim(entry.agent.id, folder);
  }

  // Pass 2: title slug / prefix or cwd basename match.
  for (const entry of sortedAgents) {
    if (matchedFolder.has(entry.agent.id)) continue;
    const title = (entry.agent.title ?? "").trim();
    const titleSlug = workerSlug(title);
    // A worker on another machine may report a path with backslashes.
    const cwdBase = entry.agent.cwd?.split(/[\\/]/).filter(Boolean).pop() ?? "";
    const folder = folders.find((candidate) => {
      if (claimedFolders.has(candidate.name) || !runsWhere(entry, candidate)) return false;
      if (cwdBase === candidate.name) return true;
      if (title === "") return false;
      if (titleSlug !== "" && titleSlug === workerSlug(candidate.name)) return true;
      const prefix = new RegExp(`^${escapeRegExp(candidate.name)}(?:[:\\s—–-]|$)`, "i");
      return prefix.test(title);
    });
    if (folder !== undefined) claim(entry.agent.id, folder);
  }

  // Pass 3: initial prompt mentions `workers/<name>/` or matches `brief.md`.
  for (const entry of sortedAgents) {
    if (matchedFolder.has(entry.agent.id)) continue;
    const prompt = (entry.initialPrompt ?? "").trim();
    if (prompt === "") continue;
    const normalizedPrompt = prompt.replace(/\s+/g, " ");
    const folder = folders.find((candidate) => {
      if (claimedFolders.has(candidate.name) || !runsWhere(entry, candidate)) return false;
      if (prompt.includes(`workers/${candidate.name}/`)) return true;
      const brief = briefBody(candidate.briefText ?? "").trim().replace(/\s+/g, " ");
      if (brief.length < 20) return false;
      const probe = brief.slice(0, 80);
      return normalizedPrompt.includes(probe);
    });
    if (folder !== undefined) claim(entry.agent.id, folder);
  }

  // Pass 4: unambiguous single live unmatched agent paired with single unclaimed folder.
  const unmatchedAgents = sortedAgents.filter((entry) => !matchedFolder.has(entry.agent.id));
  const unclaimedFolders = folders.filter((folder) => !claimedFolders.has(folder.name));
  if (
    unmatchedAgents.length === 1 &&
    unclaimedFolders.length === 1 &&
    runsWhere(unmatchedAgents[0]!, unclaimedFolders[0]!) &&
    (unmatchedAgents[0]!.agent.archivedAt === null || unmatchedAgents[0]!.agent.archivedAt === undefined)
  ) {
    claim(unmatchedAgents[0]!.agent.id, unclaimedFolders[0]!);
  }

  const merged: TaskWorker[] = sortedAgents.map((entry) => {
    const { agent } = entry;
    const folder = matchedFolder.get(agent.id) ?? null;
    const labelName = agent.labels[WORKER_LABEL_KEY]?.trim() || "";
    const trimmedTitle = (agent.title ?? "").trim();
    const project = agent.labels[CREW_LABELS.project]?.trim() || null;
    const archived = agent.archivedAt !== null && agent.archivedAt !== undefined;
    const serverId = entry.serverId ?? null;
    const offline = serverId !== null && entry.hostOnline !== true;
    return {
      key: folder ? `worker:${folder.name}:${agent.id}` : `agent:${agent.id}`,
      name: folder?.name ?? (labelName || trimmedTitle || agent.id.slice(0, 8)),
      agentId: agent.id,
      title: trimmedTitle || folder?.name || agent.id.slice(0, 8),
      project,
      // What an unreachable agent was last doing is not what it is doing now.
      status: offline ? null : agent.status,
      archived,
      report: entry.report ?? folder?.reportSummary ?? null,
      pendingPermissions: offline ? 0 : agent.pendingPermissions.length,
      cwd: agent.cwd || null,
      updatedAt: agent.updatedAt || null,
      hasBrief: folder?.hasBrief ?? false,
      briefPath: folder?.briefPath ?? null,
      hasReport: folder?.hasReport ?? false,
      reportPath: folder?.reportPath ?? null,
      serverId,
      hostName:
        serverId === null
          ? null
          : (entry.hostName ?? (folder ? hostsByFolder.get(folder.name)?.hostName : undefined) ?? serverId.slice(0, 12)),
      hostOnline: serverId === null ? null : !offline,
    };
  });

  for (const folder of folders) {
    if (claimedFolders.has(folder.name)) continue;
    const host = hostsByFolder.get(folder.name) ?? null;
    merged.push({
      key: `worker:${folder.name}`,
      name: folder.name,
      agentId: null,
      title: folder.name,
      project: null,
      status: null,
      archived: false,
      report: folder.reportSummary,
      pendingPermissions: 0,
      cwd: null,
      updatedAt: folder.modifiedMs > 0 ? new Date(folder.modifiedMs).toISOString() : null,
      hasBrief: folder.hasBrief,
      briefPath: folder.briefPath,
      hasReport: folder.hasReport,
      reportPath: folder.reportPath,
      serverId: host?.serverId ?? null,
      hostName: host?.hostName ?? null,
      hostOnline: host?.hostOnline ?? null,
    });
  }

  merged.sort((a, b) => {
    const rankDiff = workerSortRank(a) - workerSortRank(b);
    if (rankDiff !== 0) return rankDiff;
    const timeDiff = (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
    if (timeDiff !== 0) return timeDiff;
    return a.name.localeCompare(b.name);
  });

  return merged;
}


export async function loadTaskDetail(
  tasksRoot: string,
  id: string,
  runtime: Record<string, RuntimeEntry> = {},
  paseo?: PaseoApi,
  workerReports: ReportCache = new ReportCache(),
  rememberWorker?: (agentId: string) => void,
  remote: RemoteSnapshot = EMPTY_REMOTE_SNAPSHOT,
): Promise<TaskDetail> {
  const result = await runFmTasks(tasksRoot, ["task", "show", id, "--activity", "--runtime", "-"], {
    stdin: JSON.stringify(runtime),
  });
  const rawTask = result.task;
  if (typeof rawTask !== "object" || rawTask === null) {
    throw new Error(`fm-tasks returned no task data for ${id}.`);
  }
  const rawRecord = rawTask as Record<string, unknown>;
  const task = markStalled(TaskListItemSchema.parse(rawRecord), runtime);
  const { steps, updates } = normalizeActivity(rawRecord.activity);

  const { absolute: taskFolder } = await resolveInHome(tasksRoot, `${task.channel}/${task.id}`);
  let brief: string | null = null;
  try {
    const file = await readTextFile(taskFolder, "brief.md");
    brief = file.content;
  } catch {
    brief = null;
  }
  const [channelNotes, files, workerFolders] = await Promise.all([
    readChannelNotes(tasksRoot, task.channel),
    listTaskFiles(taskFolder),
    scanTaskWorkerFolders(taskFolder),
  ]);

  let workerAgentRecords: WorkerAgentRecord[] = [];
  if (paseo !== undefined) {
    let workerAgents: PaseoAgent[] = [];
    try {
      workerAgents = await listAgents(
        paseo,
        { labels: { [CREW_LABELS.role]: CREW_LABELS.taskCrewRole, [CREW_LABELS.task]: task.id } },
        { includeArchived: true },
      );
    } catch (error) {
      console.warn(`[firstmate] could not list workers for task ${task.id}:`, error);
    }
    workerAgentRecords = await Promise.all(
      workerAgents.map(async (agent) => {
        rememberWorker?.(agent.id);
        const [report, initialPrompt] = await Promise.all([
          workerReports.reportFor(paseo, agent).catch(() => null),
          workerFolders.length > 0 ? readInitialPrompt(paseo, agent.id) : Promise.resolve(null),
        ]);
        return { agent, report, initialPrompt };
      }),
    );
  }
  const remoteRecords = remote.workers.filter((worker) => worker.agent.labels[CREW_LABELS.task] === task.id);
  const workers = mergeTaskWorkers([...workerAgentRecords, ...remoteRecords], workerFolders, remote);

  let agentArchived = false;
  if (paseo !== undefined && task.agentId !== null) {
    try {
      const refreshed = await paseo.agents.ref(task.agentId).refresh();
      const archivedAt = refreshed?.agent?.archivedAt;
      agentArchived = typeof archivedAt === "string" && archivedAt !== "";
    } catch {
      agentArchived = false;
    }
  }

  return { task, brief, channelNotes, steps, updates, files, workers, agentArchived };
}

export async function readTaskProducedFile(tasksRoot: string, taskId: string, path: string) {
  const rawTrimmed = path.trim().replace(/\\/g, "/").replace(/^\.\/+/, "");
  if (rawTrimmed === "workers" || rawTrimmed.startsWith("workers/")) {
    if (rawTrimmed.split("/").includes("..")) {
      throw new Error(`"${path}" is outside the task workers folder.`);
    }
  }
  const rel = cleanRelative(path);
  const result = await runFmTasks(tasksRoot, ["task", "show", taskId]);
  const task = TaskListItemSchema.parse(result.task);
  if (rel === "workers" || rel.startsWith("workers/")) {
    const match = WORKER_FILE_PATTERN.exec(rel);
    const workerName = match?.[1];
    const docName = match?.[2];
    if (workerName === undefined || docName === undefined || workerName === "." || workerName === "..") {
      throw new Error("Only workers/<name>/brief.md and workers/<name>/report.md can be previewed under workers/.");
    }
    const { absolute: taskFolder } = await resolveInHome(tasksRoot, `${task.channel}/${task.id}`);
    const taskReal = await realpath(taskFolder);
    const workersDir = join(taskReal, "workers");
    const workerDir = join(workersDir, workerName);
    const docPath = join(workerDir, docName);
    for (const [label, target] of [
      ["workers", workersDir],
      [`workers/${workerName}`, workerDir],
      [rel, docPath],
    ] as const) {
      const info = await lstat(target);
      if (info.isSymbolicLink()) {
        throw new Error(`"${label}" is a symlink and cannot be previewed.`);
      }
    }
    const workersReal = await realpath(workersDir);
    if (!isInside(taskReal, workersReal)) {
      throw new Error(`"${rel}" leads outside the task workers folder.`);
    }
    const file = await readTextFile(workersReal, `${workerName}/${docName}`);
    return { ...file, path: `workers/${workerName}/${docName}` };
  }
  const { absolute: filesDir } = await resolveInHome(tasksRoot, `${task.channel}/${task.id}/files`);
  return readTextFile(filesDir, path);
}

export interface TasksRegistration {
  drainQueue: (paseo: PaseoApi) => Promise<void>;
  remember: (paseo: PaseoApi) => void;
  /** Why task pull requests are not watched, or null; nothing to say before Tasks is on. */
  prWatchWarning: () => Promise<string | null>;
  stop: () => void;
}

export function registerTasks(
  server: PluginServerContext,
  readConfig: () => Promise<FirstmateConfig>,
  options: {
    onMoveTask?: MoveTaskHook | undefined;
    /** The recurring task watches, from the watch runner. */
    recurringWatches?: (() => Promise<RecurringWatch[]>) | undefined;
  } = {},
): TasksRegistration {
  const stall = new StallTracker({ stateFile: join(pluginDir(), "task-stalls.json") });
  const activity = new TaskActivityTracker((taskId) => stall.reset(taskId));
  // Dedicated ReportCache for task-crew workers so loadFleet's retain() never evicts them.
  const workerReports = new ReportCache();
  const recentWorkerIds = new Set<string>();

  function rememberWorker(agentId: string): void {
    recentWorkerIds.delete(agentId);
    recentWorkerIds.add(agentId);
    if (recentWorkerIds.size > MAX_CACHED_WORKER_REPORTS) {
      const oldest = recentWorkerIds.values().next().value;
      if (oldest !== undefined) recentWorkerIds.delete(oldest);
      workerReports.retain(recentWorkerIds);
    }
  }

  async function tasksRoot(): Promise<string> {
    return resolveTasksRoot(await readConfig());
  }

  const remoteHosts = new RemoteHosts();
  /** Host snapshot taken with the sweep's agent list, so offline workers are marked on that same pass. */
  let sweepRemote = EMPTY_REMOTE_SNAPSHOT;

  /** What runs now, with stalled tasks and workers on other machines marked. */
  const collectRuntime = async (paseo: PaseoApi) =>
    stall.apply(await collectTaskRuntime(paseo, await tasksRoot(), remoteHosts));

  async function listSweepAgents(paseo: PaseoApi): Promise<PaseoAgent[]> {
    const [local, remote] = await Promise.all([listTaskAgents(paseo), remoteHosts.snapshot(paseo)]);
    sweepRemote = remote;
    const remoteAgents = remote.workers
      .filter((worker) => worker.hostOnline && !worker.agent.archivedAt)
      .map((worker) => worker.agent);
    return [...local, ...remoteAgents];
  }

  const supervisor = new TaskSupervisor({
    isSupported: daemonSupportsTasks,
    tasksRoot,
    listTaskAgents: listSweepAgents,
    resumeBriefing: async (paseo, id) =>
      briefer.resume({ paseo, readConfig, tasksRoot: await tasksRoot(), id, hooks: launchHooks }),
    async overview(root, agents) {
      const runtime = buildTaskRuntime(
        agents.filter((agent) => agent.labels[CREW_LABELS.role] === CREW_LABELS.taskRole),
        agents.filter((agent) => agent.labels[CREW_LABELS.role] === CREW_LABELS.taskCrewRole),
      );
      try {
        await addOfflineMachines(runtime, root, sweepRemote);
      } catch (error) {
        console.warn("[firstmate] could not check workers on other machines:", error);
      }
      return loadTasksOverview(root, await stall.apply(runtime), true);
    },
    stall,
    captureBrief: (paseo, taskId) => captureBrief(paseo, taskId),
    notifier: new TaskNotifier({
      stateFile: join(pluginDir(), "task-notifications.json"),
      send: server.notifications === undefined ? undefined : (input) => server.notifications.send(input),
    }),
  });

  async function prWatchWarning(): Promise<string | null> {
    if (!(await daemonSupportsTasks())) return null;
    if (!(await isRealDirectory(await tasksRoot()))) return null;
    return prWatchTaskWarning(resolveHome(await readConfig()));
  }

  const titleSummarizer = new TaskTitleSummarizer();
  const briefer = new TaskBriefer();
  /** For what outlives the call that asked for it; see `lasting-paseo.ts`. */
  const lasting = (paseo: PaseoApi) => lastingPaseo(server, paseo);
  const launchHooks: LaunchHooks = {
    lastingPaseo: lasting,
    requestBriefing: (job) => briefer.request({ ...job, paseo: lasting(job.paseo) }),
    collectRuntime,
    rootExists,
    markMessageLogged: (agentId: string, messageId: string) => activity.markMessageLogged(agentId, messageId),
    onTaskCreatedForTitle: (input) => {
      titleSummarizer.enqueue({ ...input, paseo: lasting(input.paseo), hooks: launchHooks });
    },
  };

  async function captureBrief(paseo: PaseoApi, taskId: string): Promise<void> {
    await captureFirstMessage(paseo, readConfig, await tasksRoot(), taskId, launchHooks);
  }

  /** A turn of a task agent may be the one answering its first message. */
  function captureForAgent(paseo: PaseoApi, agentId: string): void {
    void (async () => {
      const tag = await activity.resolveTag(paseo, agentId);
      if (tag?.role !== CREW_LABELS.taskRole) return;
      await captureBrief(paseo, tag.taskId);
    })().catch((error: unknown) => {
      console.warn(`[firstmate] could not record the first message of agent ${agentId}:`, error);
    });
  }

  let recoveryStarted = false;
  let recoveryDone: Promise<void> = Promise.resolve();

  async function drainQueue(paseo: PaseoApi): Promise<void> {
    const root = await tasksRoot();
    if (!(await rootExists(root))) return;
    // Most callers do not wait for it.
    await drainTaskQueue(lasting(paseo), readConfig, root, launchHooks);
  }

  const requests = new TaskRequestsProcessor({
    isSupported: daemonSupportsTasks,
    readConfig,
    tasksRoot,
    createChannel: createTaskChannel,
    renameChannel: renameTaskChannel,
    editChannel: editTaskChannel,
    archiveChannel: archiveTaskChannel,
    collectRuntime,
    launchHooks,
    onMoveTask:
      options.onMoveTask ??
      (async (input) => {
        await recoveryDone;
        const outcome = await moveTask(input.paseo, readConfig, input.tasksRoot, input.id, input.to, launchHooks, {
          notifyMate: false,
        });
        if (outcome.result !== "moved") {
          return {
            ok: false,
            error: outcome.task.error ?? "The move was rolled back.",
            id: input.id,
            to: input.to,
            result: outcome.result,
            unjudged: outcome.unjudged,
          };
        }
        return {
          id: outcome.task.id,
          to: outcome.task.channel,
          from: outcome.from,
          result: "moved",
          unjudged: outcome.unjudged,
          brought: outcome.brought,
          task: outcome.task,
        };
      }),
  });

  const remember = (caller: PaseoApi) => {
    const paseo = lasting(caller);
    if (!recoveryStarted) {
      recoveryStarted = true;
      recoveryDone = (async () => {
        try {
          const root = await tasksRoot();
          if (!(await rootExists(root))) return;
          await recoverMoves(paseo, readConfig, root, launchHooks);
        } catch (error) {
          console.warn("[firstmate] could not recover an interrupted move:", error);
        }
      })();
    }
    requests.remember(paseo);
    supervisor.remember(paseo);
    titleSummarizer.remember(paseo, readConfig, launchHooks);
  };

  async function ready(paseo: PaseoApi): Promise<void> {
    remember(paseo);
    await recoveryDone;
  }

  const offOpen = registerTaskOpenHook(server, readConfig, (agentId, labels) => {
    activity.rememberAgent(agentId, labels);
  });
  const offActivity = registerTaskActivityHooks(server, readConfig, activity, async (paseo) => {
    remember(paseo);
    await drainQueue(paseo);
    const root = await tasksRoot();
    if (await isRealDirectory(root)) {
      await refreshIndexBestEffort(root, await collectRuntime(paseo));
    }
  });
  const offRequestsTurnBefore = server.addHook("agent.turn.before", async (event, { paseo }) => {
    remember(paseo);
    captureForAgent(paseo, event.agent.id);
  });
  const offRequestsTurnAfter = server.addHook("agent.turn.after", async (event, { paseo }) => {
    remember(paseo);
    captureForAgent(paseo, event.agent.id);
    requests.flushAfterTurn();
    supervisor.sweepSoon([1000, 5000]);
  });
  // A permission asked for or answered changes what a task shows in the middle of a turn.
  const sweepOnPermission = (paseo: PaseoApi) => {
    remember(paseo);
    supervisor.sweepSoon([1000]);
  };
  const offPermissions = [
    server.addHook("agent.permission.before", async (_event, { paseo }) => sweepOnPermission(paseo)),
    server.addHook("agent.permission.after", async (_event, { paseo }) => sweepOnPermission(paseo)),
  ];
  const stopRequests = requests.start();
  supervisor.start();

  /** Suggestions and recurring watches; a failure to read either leaves the tasks on screen. */
  async function overviewExtras(): Promise<OverviewExtras> {
    const [suggestions, recurring] = await Promise.all([
      (async () => {
        const home = resolveHome(await readConfig());
        return (await isHomeReady(home)) ? readSuggestions(home) : [];
      })().catch((error: unknown) => {
        console.warn("[firstmate] could not read suggestions for Tasks:", error);
        return [];
      }),
      (options.recurringWatches?.() ?? Promise.resolve([])).catch((error: unknown) => {
        console.warn("[firstmate] could not read recurring watches for Tasks:", error);
        return [];
      }),
    ]);
    return { suggestions, recurring, limit: (await readConfig()).tasksLimit };
  }

  server.handle(loadTasksRpc, async (_input, { paseo }) => {
    await ready(paseo);
    const supported = await daemonSupportsTasks();
    const root = await tasksRoot();
    if (!supported) return loadTasksOverview(root, {}, false);
    const runtime = (await rootExists(root)) ? await collectRuntime(paseo) : {};
    const overview = await loadTasksOverview(root, runtime, true, await overviewExtras());
    if (!overview.initialized) return overview;
    return { ...overview, prWatchWarning: await prWatchWarning() };
  });

  server.handle(nudgeTaskRpc, async ({ id }, { paseo }) => {
    remember(paseo);
    const root = await tasksRoot();
    const show = async () => {
      const runtime = await collectRuntime(paseo);
      const shown = await runFmTasks(root, ["task", "show", id, "--runtime", "-"], { stdin: JSON.stringify(runtime) });
      return markStalled(TaskListItemSchema.parse(shown.task), runtime);
    };
    const task = await show();
    if (task.lifecycle !== "open") throw new Error(`Cannot nudge a task that is ${task.lifecycle}.`);
    const agent = task.agentId === null ? null : await fetchLiveAgent(paseo, task.agentId);
    if (agent === null) throw new Error("This task's agent is not running or has been archived.");
    if (isMidTurn(agent) || task.state === "working") throw new Error("This task is already running.");
    await stall.nudge(paseo, root, task.id, agent.id);
    supervisor.sweepSoon([1000, 5000]);
    return { task: await show() };
  });

  server.handle(initTasksRpc, async (_input, { paseo }) => {
    remember(paseo);
    return initTasksStore(await tasksRoot());
  });

  server.handle(showTaskRpc, async ({ id }, { paseo }) => {
    await ready(paseo);
    const runtime = await collectRuntime(paseo);
    const remote = await remoteHosts.snapshot(paseo);
    const root = await tasksRoot();
    const detail = await loadTaskDetail(root, id, runtime, paseo, workerReports, rememberWorker, remote);
    if (detail.task.lifecycle !== "done" && detail.task.lifecycle !== "cancelled") return detail;
    try {
      return { ...detail, remaining: await remainingWork(paseo, root, resolveHome(await readConfig()), id) };
    } catch (error) {
      console.warn(`[firstmate] could not list what task ${id} still has:`, error);
      return detail;
    }
  });

  server.handle(readTaskFileRpc, async ({ taskId, path }, { paseo }) => {
    remember(paseo);
    return readTaskProducedFile(await tasksRoot(), taskId, path);
  });

  server.handle(createChannelRpc, async (input, { paseo }) => {
    remember(paseo);
    return { channel: await createTaskChannel(await tasksRoot(), input) };
  });

  server.handle(renameChannelRpc, async (input, { paseo }) => {
    remember(paseo);
    return { channel: await renameTaskChannel(await tasksRoot(), input) };
  });

  server.handle(editChannelRpc, async (input, { paseo }) => {
    remember(paseo);
    return { channel: await editTaskChannel(await tasksRoot(), input) };
  });

  server.handle(setChannelArchivedRpc, async (input, { paseo }) => {
    remember(paseo);
    return { channel: await archiveTaskChannel(await tasksRoot(), input) };
  });

  server.handle(createTaskRpc, async (input, { paseo }) => {
    remember(paseo);
    return {
      task: await createTaskAndLaunch(paseo, readConfig, await tasksRoot(), input, launchHooks),
    };
  });

  server.handle(startTaskRpc, async ({ id }, { paseo }) => {
    remember(paseo);
    return {
      task: await startQueuedTask(paseo, readConfig, await tasksRoot(), id, launchHooks),
    };
  });

  server.handle(retryTaskRpc, async ({ id }, { paseo }) => {
    remember(paseo);
    return {
      task: await retryFailedTask(paseo, readConfig, await tasksRoot(), id, launchHooks),
    };
  });

  /** Capacity freed: start what is queued, without holding the captain's request open for it. */
  const drainLater = (paseo: PaseoApi) => {
    void drainQueue(paseo).catch((error: unknown) => {
      console.warn("[firstmate] could not start queued tasks:", error);
    });
  };

  server.handle(deleteTaskRpc, async ({ id }, { paseo }) => {
    remember(paseo);
    return deleteTask(paseo, readConfig, await tasksRoot(), id, launchHooks);
  });

  server.handle(moveTaskRpc, async ({ id, to }, { paseo }) => {
    await ready(paseo);
    return beginTaskMove(paseo, readConfig, await tasksRoot(), id, to, launchHooks);
  });

  server.handle(pauseTaskRpc, async ({ id }, { paseo }) => {
    remember(paseo);
    const result = await pauseTask(paseo, readConfig, await tasksRoot(), id, launchHooks);
    drainLater(paseo);
    return result;
  });

  server.handle(resumeTaskRpc, async ({ id }, { paseo }) => {
    remember(paseo);
    return resumeTask(paseo, readConfig, await tasksRoot(), id, launchHooks);
  });

  server.handle(finishTaskRpc, async ({ id }, { paseo }) => {
    remember(paseo);
    const result = await finishTask(paseo, readConfig, await tasksRoot(), id, launchHooks);
    if (result.done) drainLater(paseo);
    return result;
  });

  server.handle(cancelTaskRpc, async ({ id }, { paseo }) => {
    remember(paseo);
    const result = await cancelTask(paseo, readConfig, await tasksRoot(), id, launchHooks);
    drainLater(paseo);
    return result;
  });

  server.handle(reopenTaskRpc, async ({ id }, { paseo }) => {
    remember(paseo);
    return reopenTask(paseo, readConfig, await tasksRoot(), id, launchHooks);
  });

  server.handle(restartTaskRpc, async ({ id }, { paseo }) => {
    remember(paseo);
    return { task: await restartTaskAgent(paseo, readConfig, await tasksRoot(), id, launchHooks), warnings: [] };
  });

  server.handle(changeTaskModelRpc, async ({ id, provider }, { paseo }) => {
    remember(paseo);
    return {
      task: await changeTaskAgentModel(paseo, readConfig, await tasksRoot(), id, provider, launchHooks),
    };
  });

  server.handle(sendTaskPromptRpc, async ({ id, prompt }, { paseo }) => {
    remember(paseo);
    const task = await sendTaskAgentPrompt(paseo, await tasksRoot(), id, prompt, launchHooks);
    await stall.reset(id);
    return { task };
  });

  return {
    drainQueue,
    remember,
    prWatchWarning,
    stop() {
      titleSummarizer.stop();
      briefer.stop();
      supervisor.stop();
      for (const off of offPermissions) off();
      stopRequests();
      offRequestsTurnBefore();
      offRequestsTurnAfter();
      offOpen();
      offActivity();
    },
  };
}
