/**
 * Task agent charter seeding and `agent.open.before` injection (design §8,
 * Trials 1 and 4).
 *
 * Only fixed values (`id`, `home`, `root`, `tasksRoot`) are substituted so the
 * appended system prompt stays identical across channel moves. The agent finds
 * its moving folder by reading `./here.json` on every turn.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { PluginLifecycleRegistration } from "@getpaseo/plugin/server";

import { CREW_LABELS, type FirstmateConfig } from "../../shared/fleet";
import { resolveHome, resolveTasksRoot } from "../config";
import { TEMPLATES, fill, readTemplate, withoutNotes } from "../templates";

/** One-line saved systemPrompt for when the plugin is off during a resume. */
export const TASK_FALLBACK_SYSTEM_PROMPT =
  "You are a FirstMate task agent. If you have no task instructions, do nothing and say so.";

/** Seeds `<home>/data/task-charter.md` when missing without overwriting edits. */
export async function seedTaskCharter(home: string): Promise<void> {
  const dataDir = join(home, "data");
  await mkdir(dataDir, { recursive: true });
  try {
    await writeFile(join(home, TEMPLATES.taskCharter), await readTemplate(TEMPLATES.taskCharter), {
      encoding: "utf8",
      flag: "wx",
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

export async function renderTaskCharter(input: {
  home: string;
  tasksRoot: string;
  taskId: string;
}): Promise<string> {
  let raw: string | null = null;
  try {
    raw = await readFile(join(input.home, TEMPLATES.taskCharter), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const stripped = raw === null ? "" : withoutNotes(raw);
  const template = stripped === "" ? withoutNotes(await readTemplate(TEMPLATES.taskCharter)) : stripped;
  // Appended rather than written into the charter: a home's copy is seeded once and then left alone.
  return fill(`${template}\n\n${withoutNotes(await readTemplate(TEMPLATES.taskFirstMessage))}`, {
    id: input.taskId,
    home: input.home,
    root: dirname(input.home),
    tasksRoot: input.tasksRoot,
  });
}

export function registerTaskOpenHook(
  server: PluginLifecycleRegistration,
  readConfig: () => Promise<FirstmateConfig>,
  rememberAgent?: (agentId: string, labels: Readonly<Record<string, string>>) => void,
): () => void {
  return server.addHook("agent.open.before", async ({ request }) => {
    rememberAgent?.(request.agentId, request.labels);
    if (request.labels[CREW_LABELS.role] !== CREW_LABELS.taskRole) return undefined;
    if (request.purpose === "history") return undefined;
    if (!request.capabilities.appendSystemPrompt) {
      throw new Error(
        `Provider "${request.provider}" does not support appended system prompts, which FirstMate task agents require.`,
      );
    }
    const taskId = (request.labels[CREW_LABELS.task] ?? "").trim();
    if (taskId === "") {
      throw new Error(`Task agent ${request.agentId} is missing the ${CREW_LABELS.task} label.`);
    }
    const config = await readConfig();
    const charter = await renderTaskCharter({
      home: resolveHome(config),
      tasksRoot: resolveTasksRoot(config),
      taskId,
    });
    return {
      ...request,
      appendSystemPrompt: [...(request.appendSystemPrompt ?? []), charter],
    };
  });
}
