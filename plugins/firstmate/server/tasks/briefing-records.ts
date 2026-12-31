/**
 * What a task's folder says about its brief: `prepared-brief.md`, the captain's words with a briefing
 * helper's plan under them, and the `briefing` events in its history.
 */
import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { runFmTasks } from "./command";

export const PREPARED_BRIEF_FILE = "prepared-brief.md";

export async function readPreparedBrief(taskFolder: string): Promise<string | null> {
  try {
    const text = (await readFile(join(taskFolder, PREPARED_BRIEF_FILE), "utf8")).trim();
    return text === "" ? null : text;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function writePreparedBrief(taskFolder: string, text: string): Promise<void> {
  const target = join(taskFolder, PREPARED_BRIEF_FILE);
  const temp = `${target}.${randomUUID()}.tmp`;
  await writeFile(temp, `${text.trim()}\n`, "utf8");
  await rename(temp, target);
}

export type BriefingAction = "started" | "prepared" | "failed";

/** `none` before any helper, `pending` once one was asked for, `settled` once it answered or gave up. */
export function briefingState(activity: unknown): "none" | "pending" | "settled" {
  if (!Array.isArray(activity)) return "none";
  let state: "none" | "pending" | "settled" = "none";
  for (const item of activity) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    if (record.type !== "briefing") continue;
    if (record.action === "prepared" || record.action === "failed") return "settled";
    state = "pending";
  }
  return state;
}

export async function logBriefing(
  tasksRoot: string,
  id: string,
  action: BriefingAction,
  error?: string,
): Promise<void> {
  await runFmTasks(tasksRoot, [
    "task",
    "log",
    id,
    "--type",
    "briefing",
    "--data",
    JSON.stringify({ action, ...(error === undefined ? {} : { error }) }),
  ]);
}
