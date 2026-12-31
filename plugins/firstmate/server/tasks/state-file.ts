/**
 * The small JSON files the task sweeps keep in the plugin's data folder: read leniently, written to a
 * temporary file and renamed, one write at a time.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { serialized } from "../serialize";

/** The file's `tasks` object, or an empty one when it is missing or cannot be read. */
export async function readTaskRecords(path: string): Promise<Record<string, unknown>> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as { tasks?: unknown } | null;
    const tasks = parsed?.tasks;
    return typeof tasks === "object" && tasks !== null ? (tasks as Record<string, unknown>) : {};
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`[firstmate] ${path} could not be read, starting afresh:`, error);
    }
    return {};
  }
}

export async function writeTaskRecords(path: string, tasks: object): Promise<void> {
  const text = `${JSON.stringify({ tasks }, null, 2)}\n`;
  await serialized(path, async () => {
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporary, text, "utf8");
    await rename(temporary, path);
  });
}
