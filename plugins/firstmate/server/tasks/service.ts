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
} from "../../shared/tasks";
import { daemonSupportsTasks } from "../cli";
import { resolveHome, resolveTasksRoot } from "../config";
import { parseCrewReport } from "../crew-report";
import { cleanRelative, readTextFile, resolveInHome } from "../files";
import { pluginDir } from "../data-dir";
import { ReportCache, fetchLiveAgent, listAgents } from "../fleet";
import { isHomeReady, readSuggestions } from "../home";
import type { PaseoAgent, PaseoApi } from "../host-types";
import { isMidTurn } from "../mate";
import { prWatchTaskWarning } from "../watch-files";
import type { RecurringWatch } from "../watches";
import { TaskActivityTracker, registerTaskActivityHooks } from "./activity";
import { registerTaskOpenHook } from "./charter";
import { FmTasksError, runFmTasks } from "./command";
import { isRealDirectory, refreshTasksIndex, writeTasksIndex } from "./index-file";
import {
  changeTaskAgentModel,
  createTaskAndLaunch,
  drainTaskQueue,
  restartTaskAgent,
  retryFailedTask,
  sendTaskAgentPrompt,
  startQueuedTask,
} from "./launch";
import { cancelTask, deleteTask, finishTask, pauseTask, remainingWork, reopenTask, resumeTask } from "./lifecycle";
import { TaskNotifier } from "./notifications";
import { withOpenTasks } from "./recurring";
import { CHANNEL_SLUG_RE, TaskRequestsProcessor, type MoveTaskHook } from "./requests";
import { StallTracker } from "./stall";
import { TaskSupervisor } from "./supervise";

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

async function collectTaskRuntime(paseo: PaseoApi): Promise<Record<string, RuntimeEntry>> {
  try {
    const [taskAgents, workerAgents] = await Promise.all([
      listAgents(paseo, { labels: { [CREW_LABELS.role]: CREW_LABELS.taskRole } }),
      listAgents(paseo, { labels: { [CREW_LABELS.role]: CREW_LABELS.taskCrewRole } }),
    ]);
    return buildTaskRuntime(taskAgents, workerAgents);
  } catch (error) {
    console.warn("[firstmate] could not read live task agents for runtime state:", error);
    return {};
  }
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
    const raw = await runFmTasks(tasksRoot, ["overview", "--runtime", "-"], { stdin: runtimeJson });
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
      brokenChannels: BrokenChannelSchema.array().parse(raw.brokenChannels ?? []),
      brokenTasks: BrokenTaskSchema.array().parse(raw.brokenTasks ?? []),
      suggestions,
      scheduled: await withOpenTasks(tasksRoot, recurring, tasks),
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

interface WorkerFolderRecord {
  name: string;
  hasBrief: boolean;
  briefPath: string | null;
  hasReport: boolean;
  reportPath: string | null;
  modifiedMs: number;
  briefText: string | null;
  reportSummary: CrewReportSummary | null;
}

interface WorkerAgentRecord {
  agent: PaseoAgent;
  report: CrewReportSummary | null;
  initialPrompt: string | null;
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
  if (worker.status === "running" || worker.status === "initializing") return 1;
  if (worker.status === "error") return 2;
  if (worker.agentId !== null && !worker.archived && worker.status !== "closed") return 3;
  return 4;
}

export function mergeTaskWorkers(
  agents: readonly WorkerAgentRecord[],
  folders: readonly WorkerFolderRecord[],
): TaskWorker[] {
  const sortedAgents = [...agents].sort((a, b) => {
    const aArchived = a.agent.archivedAt !== null && a.agent.archivedAt !== undefined ? 1 : 0;
    const bArchived = b.agent.archivedAt !== null && b.agent.archivedAt !== undefined ? 1 : 0;
    if (aArchived !== bArchived) return aArchived - bArchived;
    return b.agent.updatedAt.localeCompare(a.agent.updatedAt);
  });

  const matchedFolder = new Map<string, WorkerFolderRecord>();
  const claimedFolders = new Set<string>();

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
        (candidate.name === explicit || candidate.name.toLowerCase() === explicit.toLowerCase()),
    );
    if (folder !== undefined) claim(entry.agent.id, folder);
  }

  // Pass 2: title slug / prefix or cwd basename match.
  for (const entry of sortedAgents) {
    if (matchedFolder.has(entry.agent.id)) continue;
    const title = (entry.agent.title ?? "").trim();
    const titleSlug = workerSlug(title);
    const cwdBase = entry.agent.cwd ? basename(entry.agent.cwd) : "";
    const folder = folders.find((candidate) => {
      if (claimedFolders.has(candidate.name)) return false;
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
      if (claimedFolders.has(candidate.name)) return false;
      if (prompt.includes(`workers/${candidate.name}/`)) return true;
      const brief = (candidate.briefText ?? "").trim().replace(/\s+/g, " ");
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
    return {
      key: folder ? `worker:${folder.name}:${agent.id}` : `agent:${agent.id}`,
      name: folder?.name ?? (labelName || trimmedTitle || agent.id.slice(0, 8)),
      agentId: agent.id,
      title: trimmedTitle || folder?.name || agent.id.slice(0, 8),
      project,
      status: agent.status,
      archived,
      report: entry.report ?? folder?.reportSummary ?? null,
      pendingPermissions: agent.pendingPermissions.length,
      cwd: agent.cwd || null,
      updatedAt: agent.updatedAt || null,
      hasBrief: folder?.hasBrief ?? false,
      briefPath: folder?.briefPath ?? null,
      hasReport: folder?.hasReport ?? false,
      reportPath: folder?.reportPath ?? null,
    };
  });

  for (const folder of folders) {
    if (claimedFolders.has(folder.name)) continue;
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

async function readInitialPrompt(paseo: PaseoApi, agentId: string): Promise<string | null> {
  try {
    const page = await paseo.agents
      .ref(agentId)
      .timeline.refetch({ direction: "after", limit: 3, projection: "projected" });
    for (const entry of page.entries) {
      if (entry.item.type === "user_message" && entry.item.text.trim() !== "") {
        return entry.item.text;
      }
    }
    return null;
  } catch {
    return null;
  }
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

export async function loadTaskDetail(
  tasksRoot: string,
  id: string,
  runtime: Record<string, RuntimeEntry> = {},
  paseo?: PaseoApi,
  workerReports: ReportCache = new ReportCache(),
  rememberWorker?: (agentId: string) => void,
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
  const workers = mergeTaskWorkers(workerAgentRecords, workerFolders);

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

  /** What runs now, with the tasks that have stalled marked. */
  const collectRuntime = async (paseo: PaseoApi) => stall.apply(await collectTaskRuntime(paseo));

  const supervisor = new TaskSupervisor({
    isSupported: daemonSupportsTasks,
    tasksRoot,
    listTaskAgents,
    async overview(root, agents) {
      const runtime = await stall.apply(
        buildTaskRuntime(
          agents.filter((agent) => agent.labels[CREW_LABELS.role] === CREW_LABELS.taskRole),
          agents.filter((agent) => agent.labels[CREW_LABELS.role] === CREW_LABELS.taskCrewRole),
        ),
      );
      return loadTasksOverview(root, runtime, true);
    },
    stall,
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

  const launchHooks = {
    collectRuntime,
    rootExists,
    markMessageLogged: (agentId: string, messageId: string) => activity.markMessageLogged(agentId, messageId),
  };

  async function drainQueue(paseo: PaseoApi): Promise<void> {
    const root = await tasksRoot();
    if (!(await rootExists(root))) return;
    await drainTaskQueue(paseo, readConfig, root, launchHooks);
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
    onMoveTask: options.onMoveTask,
  });

  const remember = (paseo: PaseoApi) => {
    requests.remember(paseo);
    supervisor.remember(paseo);
  };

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
  const offRequestsTurnBefore = server.addHook("agent.turn.before", async (_event, { paseo }) => {
    remember(paseo);
  });
  const offRequestsTurnAfter = server.addHook("agent.turn.after", async (_event, { paseo }) => {
    remember(paseo);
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
    return { suggestions, recurring };
  }

  server.handle(loadTasksRpc, async (_input, { paseo }) => {
    remember(paseo);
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
    remember(paseo);
    const runtime = await collectRuntime(paseo);
    const root = await tasksRoot();
    const detail = await loadTaskDetail(root, id, runtime, paseo, workerReports, rememberWorker);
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
