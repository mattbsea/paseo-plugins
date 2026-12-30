/**
 * Atomic writer for `<tasksRoot>/.index.md` (design §§4, 13).
 *
 * The plugin is the single writer of `.index.md`, which the main first mate
 * reads for intake, active channels, and Bearings (`Captain's Call`). Writing
 * never creates `tasksRoot` on disk when Tasks has not been initialized.
 */
import { randomUUID } from "node:crypto";
import { lstat, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { ChannelSchema, TaskListItemSchema, type Channel, type TaskListItem, type TasksOverview } from "../../shared/tasks";
import { serialized } from "../serialize";
import { FmTasksError, runFmTasks } from "./command";

export const TASKS_INDEX_FILE = ".index.md";

/** Whether `path` exists as a real directory (not a symlink). */
export async function isRealDirectory(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    return info.isDirectory() && !info.isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function cleanLine(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
}

function taskNote(task: TaskListItem): string {
  const parts: string[] = [];
  const hold = task.summary?.hold ? cleanLine(task.summary.hold) : "";
  const detail = task.detail ? cleanLine(task.detail) : "";
  const now = task.summary?.now ? cleanLine(task.summary.now) : "";
  const prs = (task.summary?.prs ?? []).map(cleanLine).filter((pr) => pr !== "");

  if (hold !== "") parts.push(`hold: ${hold}`);
  if (detail !== "" && detail !== hold && detail !== now) parts.push(detail);
  if (now !== "") parts.push(`now: ${now}`);
  if (prs.length > 0) parts.push(`prs: ${prs.join(", ")}`);
  return parts.join(" · ");
}

function formatTaskLine(task: TaskListItem): string {
  const title = cleanLine(task.title);
  const channel = cleanLine(task.channel);
  const note = taskNote(task);
  const base = `- \`${cleanLine(task.id)}\` (#${channel}) — ${title} [${task.state}]`;
  return note === "" ? base : `${base} — ${note}`;
}

function sortChannels(channels: readonly Channel[]): Channel[] {
  return channels
    .filter((channel) => !channel.archived)
    .sort((a, b) => {
      if (a.slug === "general" && b.slug !== "general") return -1;
      if (b.slug === "general" && a.slug !== "general") return 1;
      return a.slug.localeCompare(b.slug);
    });
}

export function renderTasksIndex(overview: Pick<TasksOverview, "channels" | "tasks">): string {
  const needsYou = overview.tasks.filter((task) => task.state === "needs-you");
  const toReview = overview.tasks.filter((task) => task.state === "to-review");
  const activeChannels = sortChannels(overview.channels);

  const section = (heading: string, lines: readonly string[]) => [
    `## ${heading}`,
    ...(lines.length === 0 ? ["- (none)"] : lines),
  ];

  const channelLines = activeChannels.map((channel) => {
    const name = cleanLine(channel.name);
    const purpose = cleanLine(channel.purpose);
    const base = `- \`#${cleanLine(channel.slug)}\` — ${name}`;
    return purpose === "" ? base : `${base}: ${purpose}`;
  });

  return [
    "# FirstMate Tasks Index",
    "<!-- Written by the FirstMate plugin; read-only. -->",
    "",
    ...section("Needs you", needsYou.map(formatTaskLine)),
    "",
    ...section("To review", toReview.map(formatTaskLine)),
    "",
    ...section("Channels", channelLines),
    "",
    ...section("All tasks", overview.tasks.map(formatTaskLine)),
    "",
  ].join("\n");
}

/**
 * Atomically writes `<tasksRoot>/.index.md` if `tasksRoot` exists as a real
 * directory. Never creates `tasksRoot`.
 */
export function writeTasksIndex(
  tasksRoot: string,
  overview: Pick<TasksOverview, "channels" | "tasks">,
): Promise<boolean> {
  return serialized(`tasks-index:${tasksRoot}`, async () => {
    if (!(await isRealDirectory(tasksRoot))) return false;
    const target = join(tasksRoot, TASKS_INDEX_FILE);
    try {
      const existing = await lstat(target);
      if (existing.isDirectory()) {
        throw new Error(`${target} is a directory, not a file.`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    // Leading dot keeps `fm-tasks check` from flagging an in-flight write.
    const temp = join(tasksRoot, `${TASKS_INDEX_FILE}.${randomUUID()}.tmp`);
    try {
      await writeFile(temp, renderTasksIndex(overview), "utf8");
      await rename(temp, target);
      return true;
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && !(await isRealDirectory(tasksRoot))) {
        return false;
      }
      throw error;
    }
  });
}

/** Reads channels and tasks through `fm-tasks` and updates `.index.md` without creating `tasksRoot`. */
export async function refreshTasksIndex(
  tasksRoot: string,
  runtime: Record<string, unknown> = {},
): Promise<boolean> {
  if (!(await isRealDirectory(tasksRoot))) return false;
  try {
    const overview = await runFmTasks(tasksRoot, ["overview", "--runtime", "-"], {
      stdin: JSON.stringify(runtime),
    });
    const channels = ChannelSchema.array().parse(overview.channels ?? []);
    const tasks = TaskListItemSchema.array().parse(overview.tasks ?? []);
    return writeTasksIndex(tasksRoot, { channels, tasks });
  } catch (error) {
    if (error instanceof FmTasksError && (error.code === "not-found" || error.code === "not_found")) {
      return false;
    }
    throw error;
  }
}
