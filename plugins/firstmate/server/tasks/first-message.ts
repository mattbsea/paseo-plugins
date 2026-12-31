/**
 * The brief of a task opened from **Add a task** is the first message the captain sends in its chat.
 * It is read back from the agent's timeline, so nothing has to be kept in memory: whatever missed
 * it (a plugin restart, a hook that did not run) finds it on the next look.
 *
 * The timeline has a message's words and images. Other files are not in it; the task agent copies
 * them into `files/attachments/` itself (`templates/parts/task-first-message.md`).
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import type { FirstmateConfig } from "../../shared/fleet";
import type { PaseoApi, TimelineEntry } from "../host-types";
import { serialized } from "../serialize";
import { TEMPLATES, message } from "../templates";
import { sanitizeFileName } from "../uploads";
import { isInjectedMessage } from "./activity";
import { runFmTasks } from "./command";
import { INITIAL_PROMPT_ID_PREFIX, readTaskView, type LaunchHooks } from "./launch";
import { deriveTaskTitle, needsTitleSummarization, retitleTaskSurfaces } from "./title";

const ATTACHMENTS_FOLDER = "files/attachments";

interface FirstMessage {
  text: string;
  imagePaths: string[];
}

async function findFirstMessage(paseo: PaseoApi, agentId: string): Promise<FirstMessage | null> {
  let entries: TimelineEntry[];
  try {
    entries = (await paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 0 })).entries;
  } catch (error) {
    console.warn(`[firstmate] could not read the messages of task agent ${agentId}:`, error);
    return null;
  }
  for (const entry of entries) {
    const item = entry.item;
    if (item.type !== "user_message") continue;
    if (item.clientMessageId?.startsWith(INITIAL_PROMPT_ID_PREFIX)) continue;
    if (isInjectedMessage(item.text, item.clientMessageId)) continue;
    const images = (item as { images?: Array<{ path?: unknown }> }).images ?? [];
    return {
      text: item.text.trim(),
      imagePaths: images.flatMap((image) => (typeof image.path === "string" ? [image.path] : [])),
    };
  }
  return null;
}

/** Copies the message's images into the task folder, never over a different file. Returns their names there. */
async function keepImages(taskFolder: string, paths: readonly string[]): Promise<string[]> {
  if (paths.length === 0) return [];
  const folder = join(taskFolder, ATTACHMENTS_FOLDER);
  await mkdir(folder, { recursive: true });
  const names: string[] = [];
  for (const path of paths) {
    let bytes: Buffer;
    try {
      bytes = await readFile(path);
    } catch (error) {
      console.warn(`[firstmate] could not read the attached image ${path}:`, error);
      continue;
    }
    const safe = sanitizeFileName(basename(path)).replace(/^\.+/, "") || "image";
    const dot = safe.lastIndexOf(".");
    const stem = dot > 0 ? safe.slice(0, dot) : safe;
    const extension = dot > 0 ? safe.slice(dot) : "";
    for (let number = 1; ; number += 1) {
      const name = number === 1 ? safe : `${stem}-${number}${extension}`;
      if (names.includes(name)) continue;
      try {
        await writeFile(join(folder, name), bytes, { flag: "wx" });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        // The same picture kept by an earlier try is this one.
        if (!(await readFile(join(folder, name))).equals(bytes)) continue;
      }
      names.push(name);
      break;
    }
  }
  return names;
}

/**
 * Records the first message as the task's brief and title, if the task is waiting for one and it
 * has arrived. Safe to call at any time and more than once. Takes no task lock, so callers may hold
 * it. Returns whether the task is still waiting.
 */
export function captureFirstMessage(
  paseo: PaseoApi,
  readConfig: () => Promise<FirstmateConfig>,
  tasksRoot: string,
  id: string,
  hooks: LaunchHooks = {},
): Promise<boolean> {
  return serialized(`first-message:${tasksRoot}:${id}`, async () => {
    const { task } = await readTaskView(tasksRoot, id, {});
    if (task.awaitingBrief !== true) return false;
    if (task.lifecycle === "moving") return true;

    let found: FirstMessage | null = null;
    // Earlier agents too, newest first: one may have been replaced before its message was read.
    for (const agentId of [task.agentId, ...[...task.pastAgentIds].reverse()]) {
      if (agentId === null) continue;
      found = await findFirstMessage(paseo, agentId);
      if (found !== null) break;
    }
    if (found === null) return true;

    const images = await keepImages(task.folder, found.imagePaths);
    const request = found.text === "" ? await message(TEMPLATES.taskFirstBriefWordless) : found.text;
    const brief = await message(TEMPLATES.taskFirstBrief, {
      request,
      images: images.map((name) => `- ${ATTACHMENTS_FOLDER}/${name}`).join("\n"),
    });
    const title = deriveTaskTitle(request);
    const result = await runFmTasks(tasksRoot, ["task", "brief", id, "--brief-file", "-", `--title=${title}`], {
      stdin: brief,
    });
    if (result.changed !== true) return false;

    await retitleTaskSurfaces(paseo, task, title, hooks);
    if (found.text !== "" && needsTitleSummarization(found.text)) {
      hooks.onTaskCreatedForTitle?.({
        paseo,
        readConfig,
        tasksRoot,
        taskId: id,
        brief: found.text,
        provisionalTitle: title,
      });
    }
    return false;
  });
}
