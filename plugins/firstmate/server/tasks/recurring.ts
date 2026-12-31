/**
 * Recurring tasks (design §15): a watch files a `create-task` request, and no new task is made while
 * the last one from that watch is still open. What each watch last filed is in
 * `<tasksRoot>/.recurring/<watch>.json`, written by the plugin alone.
 *
 * The record is a shortcut, not the only memory: `fm-tasks` writes the watch's name into a task's
 * history as it creates it, so a record lost or left stale — a daemon stopped mid-launch — is found
 * again from the tasks themselves.
 */
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { TaskListItemSchema, type ScheduledTask, type TaskListItem } from "../../shared/tasks";
import type { RecurringWatch } from "../watches";
import { FmTasksError, runFmTasks } from "./command";

export const RECURRING_DIR = ".recurring";

/** The same names `watches/` and `fm-tasks --watch` take: a plain file name, so never a path. */
const WATCH_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const TASK_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*-[a-z0-9]{4}$/;
const MAX_TITLE_CHARS = 140;

export interface RecurringState {
  watch: string;
  lastTaskId: string | null;
  channel: string | null;
  createdAt: string | null;
  lastSkippedAt: string | null;
  /** Why the last request from this watch made no task; null once one succeeds. */
  lastError: string | null;
}

export function validateWatchName(value: unknown): string {
  if (typeof value !== "string" || !WATCH_NAME_RE.test(value)) {
    throw new Error("watch must be a watch file name: letters, digits, dots, dashes and underscores.");
  }
  return value;
}

/** `title (YYYY-MM-DD)` in the daemon's local time, the clock the schedule is read in. */
export function datedTaskTitle(title: string, at: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  const day = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
  if (title.includes(day)) return title;
  const suffix = ` (${day})`;
  return `${title.slice(0, MAX_TITLE_CHARS - suffix.length).trim()}${suffix}`;
}

function isClosed(task: TaskListItem): boolean {
  return task.lifecycle === "done" || task.lifecycle === "cancelled";
}

function statePath(tasksRoot: string, watch: string): string {
  return join(tasksRoot, RECURRING_DIR, `${validateWatchName(watch)}.json`);
}

/** `.recurring/` must be a folder of the tasks root's own, never a link to somewhere else. */
async function isOwnDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** The watch's record, or null when there is none that can be read. */
export async function readRecurringState(tasksRoot: string, watch: string): Promise<RecurringState | null> {
  const path = statePath(tasksRoot, watch);
  if (!(await isOwnDirectory(join(tasksRoot, RECURRING_DIR)))) return null;
  let raw: unknown;
  try {
    if (!(await lstat(path)).isFile()) return null;
    raw = JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);
  const id = text(record.lastTaskId);
  return {
    watch,
    lastTaskId: id !== null && TASK_ID_RE.test(id) ? id : null,
    channel: text(record.channel),
    createdAt: text(record.createdAt),
    lastSkippedAt: text(record.lastSkippedAt),
    lastError: text(record.lastError),
  };
}

/**
 * Makes `.recurring/`, or throws when something else is in its place. Asked before a task is made,
 * so that one is never made which cannot be recorded.
 */
export async function ensureRecurringDir(tasksRoot: string): Promise<string> {
  const directory = join(tasksRoot, RECURRING_DIR);
  await mkdir(directory, { recursive: true }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  });
  if (!(await isOwnDirectory(directory))) throw new Error(`${directory} is not a folder; refusing to write to it.`);
  return directory;
}

export async function writeRecurringState(tasksRoot: string, state: RecurringState): Promise<void> {
  const path = statePath(tasksRoot, state.watch);
  const directory = await ensureRecurringDir(tasksRoot);
  const temporary = join(directory, `.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** The task with this id; null when it has been deleted. Any other failure is thrown, not guessed at. */
async function showTask(
  tasksRoot: string,
  id: string,
): Promise<{ task: TaskListItem; activity: unknown } | null> {
  try {
    const result = await runFmTasks(tasksRoot, ["task", "show", id, "--activity"]);
    const raw = result.task as Record<string, unknown>;
    return { task: TaskListItemSchema.parse(raw), activity: raw.activity };
  } catch (error) {
    if (error instanceof FmTasksError && error.code === "not-found") return null;
    throw error;
  }
}

function filedBy(activity: unknown, watch: string): boolean {
  return (
    Array.isArray(activity) &&
    activity.some((event) => {
      const record = (event ?? {}) as Record<string, unknown>;
      return record.type === "created" && record.watch === watch;
    })
  );
}

/**
 * The open task from this watch, or null when a new one may be made. The recorded task is asked
 * first; when it is closed, gone or never recorded, the open recurring tasks' histories are read.
 */
export async function findOpenRecurringTask(
  tasksRoot: string,
  watch: string,
  state: RecurringState | null,
): Promise<TaskListItem | null> {
  if (state !== null && state.lastTaskId !== null) {
    const recorded = await showTask(tasksRoot, state.lastTaskId);
    if (recorded !== null && !isClosed(recorded.task)) return recorded.task;
  }
  const listed = await runFmTasks(tasksRoot, ["task", "list"]);
  const tasks = TaskListItemSchema.array().parse(listed.tasks ?? []);
  for (const task of tasks) {
    if (task.createdFrom !== "recurring" || isClosed(task)) continue;
    const shown = await showTask(tasksRoot, task.id);
    if (shown !== null && filedBy(shown.activity, watch)) return shown.task;
  }
  return null;
}

/** Each watch with its open task, from the tasks already listed; and why its last request failed. */
export async function withOpenTasks(
  tasksRoot: string,
  watches: readonly RecurringWatch[],
  tasks: readonly TaskListItem[],
): Promise<ScheduledTask[]> {
  return Promise.all(
    watches.map(async (watch) => {
      // A watch whose name cannot be a record's has filed nothing through one.
      const state = WATCH_NAME_RE.test(watch.name)
        ? await readRecurringState(tasksRoot, watch.name).catch(() => null)
        : null;
      const open = tasks.find((task) => task.id === state?.lastTaskId && !isClosed(task));
      return {
        ...watch,
        problem: watch.problem ?? state?.lastError ?? null,
        openTaskId: open?.id ?? null,
        openTaskState: open?.state ?? null,
      };
    }),
  );
}
