/**
 * Server handlers for FirstMate Tasks (step 2).
 *
 * Every channel and task record read/write goes through `bin/fm-tasks`.
 * Polling never creates the tasks folder on disk: an uninitialized root
 * reports `initialized: false` until the user turns Tasks on or creates a
 * channel.
 */
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";

import type { FirstmateConfig, Suggestion } from "../../shared/fleet";
import {
  BrokenChannelSchema,
  BrokenTaskSchema,
  ChannelSchema,
  TaskListItemSchema,
  changeTaskModel as changeTaskModelRpc,
  createChannel as createChannelRpc,
  createTask as createTaskRpc,
  deleteTask as deleteTaskRpc,
  editChannel as editChannelRpc,
  initTasks as initTasksRpc,
  loadTasks as loadTasksRpc,
  readTaskFile as readTaskFileRpc,
  renameChannel as renameChannelRpc,
  retryTask as retryTaskRpc,
  sendTaskPrompt as sendTaskPromptRpc,
  setChannelArchived as setChannelArchivedRpc,
  showTask as showTaskRpc,
  startTask as startTaskRpc,
  type Channel,
  type ScheduledTask,
  type TaskDetail,
  type TaskFileEntry,
  type TaskStep,
  type TaskStepStatus,
  type TaskUpdateRow,
  type TasksOverview,
} from "../../shared/tasks";
import { daemonSupportsTasks } from "../cli";
import { resolveHome, resolveTasksRoot } from "../config";
import { readTextFile, resolveInHome } from "../files";
import { listAgents } from "../fleet";
import { isHomeReady, readSuggestions } from "../home";
import type { PaseoAgent, PaseoApi } from "../host-types";
import type { RecurringWatch } from "../watches";
import { TaskActivityTracker, registerTaskActivityHooks } from "./activity";
import { registerTaskOpenHook } from "./charter";
import { FmTasksError, runFmTasks } from "./command";
import { isRealDirectory, refreshTasksIndex, writeTasksIndex } from "./index-file";
import {
  changeTaskAgentModel,
  createTaskAndLaunch,
  deleteFailedTask,
  drainTaskQueue,
  retryFailedTask,
  sendTaskAgentPrompt,
  startQueuedTask,
} from "./launch";
import { withOpenTasks } from "./recurring";
import { CHANNEL_SLUG_RE, TaskRequestsProcessor, type MoveTaskHook } from "./requests";

const MAX_TASK_FILES = 200;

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
    const taskId = agent.labels["firstmate.task"];
    if (typeof taskId !== "string" || taskId === "") continue;
    const entry = runtime[taskId] ?? {};
    entry.agent = mapAgentStatus(agent);
    if (agent.pendingPermissions.length > 0) entry.permission = true;
    runtime[taskId] = entry;
  }
  for (const worker of workerAgents) {
    const taskId = worker.labels["firstmate.task"];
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
      listAgents(paseo, { labels: { "firstmate.role": "task" } }),
      listAgents(paseo, { labels: { "firstmate.role": "task-crew" } }),
    ]);
    return buildTaskRuntime(taskAgents, workerAgents);
  } catch (error) {
    console.warn("[firstmate] could not read live task agents for runtime state:", error);
    return {};
  }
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
    const tasks = TaskListItemSchema.array().parse(raw.tasks ?? []);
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
): Promise<TaskDetail> {
  const result = await runFmTasks(tasksRoot, ["task", "show", id, "--activity", "--runtime", "-"], {
    stdin: JSON.stringify(runtime),
  });
  const rawTask = result.task;
  if (typeof rawTask !== "object" || rawTask === null) {
    throw new Error(`fm-tasks returned no task data for ${id}.`);
  }
  const rawRecord = rawTask as Record<string, unknown>;
  const task = TaskListItemSchema.parse(rawRecord);
  const { steps, updates } = normalizeActivity(rawRecord.activity);

  const { absolute: taskFolder } = await resolveInHome(tasksRoot, `${task.channel}/${task.id}`);
  let brief: string | null = null;
  try {
    const file = await readTextFile(taskFolder, "brief.md");
    brief = file.content;
  } catch {
    brief = null;
  }
  const [channelNotes, files] = await Promise.all([
    readChannelNotes(tasksRoot, task.channel),
    listTaskFiles(taskFolder),
  ]);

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

  return { task, brief, channelNotes, steps, updates, files, agentArchived };
}

export async function readTaskProducedFile(tasksRoot: string, taskId: string, path: string) {
  const result = await runFmTasks(tasksRoot, ["task", "show", taskId]);
  const task = TaskListItemSchema.parse(result.task);
  const { absolute: filesDir } = await resolveInHome(tasksRoot, `${task.channel}/${task.id}/files`);
  return readTextFile(filesDir, path);
}

export interface TasksRegistration {
  drainQueue: (paseo: PaseoApi) => Promise<void>;
  remember: (paseo: PaseoApi) => void;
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
  const activity = new TaskActivityTracker();

  async function tasksRoot(): Promise<string> {
    return resolveTasksRoot(await readConfig());
  }

  const launchHooks = {
    collectRuntime: collectTaskRuntime,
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
    collectRuntime: collectTaskRuntime,
    launchHooks,
    onMoveTask: options.onMoveTask,
  });

  const remember = (paseo: PaseoApi) => {
    requests.remember(paseo);
  };

  const offOpen = registerTaskOpenHook(server, readConfig, (agentId, labels) => {
    activity.rememberAgent(agentId, labels);
  });
  const offActivity = registerTaskActivityHooks(server, readConfig, activity, async (paseo) => {
    remember(paseo);
    await drainQueue(paseo);
    const root = await tasksRoot();
    if (await isRealDirectory(root)) {
      await refreshIndexBestEffort(root, await collectTaskRuntime(paseo));
    }
  });
  const offRequestsTurnBefore = server.addHook("agent.turn.before", async (_event, { paseo }) => {
    remember(paseo);
  });
  const offRequestsTurnAfter = server.addHook("agent.turn.after", async (_event, { paseo }) => {
    remember(paseo);
    requests.flushAfterTurn();
  });
  const stopRequests = requests.start();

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
    const runtime = (await rootExists(root)) ? await collectTaskRuntime(paseo) : {};
    return loadTasksOverview(root, runtime, true, await overviewExtras());
  });

  server.handle(initTasksRpc, async (_input, { paseo }) => {
    remember(paseo);
    return initTasksStore(await tasksRoot());
  });

  server.handle(showTaskRpc, async ({ id }, { paseo }) => {
    remember(paseo);
    const runtime = await collectTaskRuntime(paseo);
    return loadTaskDetail(await tasksRoot(), id, runtime, paseo);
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

  server.handle(deleteTaskRpc, async ({ id }, { paseo }) => {
    remember(paseo);
    return deleteFailedTask(paseo, readConfig, await tasksRoot(), id, launchHooks);
  });

  server.handle(changeTaskModelRpc, async ({ id, provider }, { paseo }) => {
    remember(paseo);
    return {
      task: await changeTaskAgentModel(paseo, readConfig, await tasksRoot(), id, provider, launchHooks),
    };
  });

  server.handle(sendTaskPromptRpc, async ({ id, prompt }, { paseo }) => {
    remember(paseo);
    return {
      task: await sendTaskAgentPrompt(paseo, await tasksRoot(), id, prompt, launchHooks),
    };
  });

  return {
    drainQueue,
    remember,
    stop() {
      stopRequests();
      offRequestsTurnBefore();
      offRequestsTurnAfter();
      offOpen();
      offActivity();
    },
  };
}
