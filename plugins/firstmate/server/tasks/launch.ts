/**
 * Task creation, shared-project desks, launch/retry/delete, FIFO queue drainage,
 * model change, and question-button prompt delivery (design §§4, 7, 9, 10, Trials 2/4/5/6).
 *
 * Every task record change goes through `bin/fm-tasks`. Paseo `directory` desks
 * live at `<desksRoot>/<task-id>/` under one shared project ("FirstMate Tasks")
 * because Paseo 0.22.4's plugin client omits `projectless_workspaces` (Trial 2).
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CREW_LABELS, type FirstmateConfig } from "../../shared/fleet";
import { TaskListItemSchema, type TaskCreatedFrom, type TaskListItem } from "../../shared/tasks";
import { createProject, renameProject } from "../cli";
import { resolveDesksRoot, resolveHome, resolveTasksRoot, updateFirstmateConfig } from "../config";
import { paseoHome } from "../data-dir";
import { sendSessionRequest } from "../daemon-session";
import { sameDirectory } from "../fleet";
import type { PaseoAgent, PaseoApi } from "../host-types";
import { isMidTurn } from "../mate";
import { sendWithoutInterrupting } from "../send";
import { serialized } from "../serialize";
import { TEMPLATES, readTemplate } from "../templates";
import { assertNoAncestorInstructionFiles } from "./ancestors";
import { TASK_FALLBACK_SYSTEM_PROMPT, seedTaskCharter } from "./charter";
import { FmTasksError, runFmTasks } from "./command";
import { isRealDirectory, refreshTasksIndex } from "./index-file";
import {
  claudeTaskProviderOptions,
  parseProviderModel,
  resolveTaskLaunchModel,
  type TaskModelOverride,
} from "./model";

export const TASKS_PROJECT_NAME = "FirstMate Tasks";
export const INITIAL_PROMPT_ID_PREFIX = "firstmate-task-initial-";
export const ACTION_PROMPT_ID_PREFIX = "firstmate-task-action-";

const MAX_TITLE_CHARS = 140;

export interface TaskModelSwitcher {
  setModel(agentId: string, modelId: string | null, expectedProvider: string): Promise<void>;
  switchProvider(input: {
    agentId: string;
    provider: string;
    model: string | null;
    modeId: string;
    providerOptions: Record<string, unknown> | undefined;
    text: string;
  }): Promise<void>;
}

const defaultSwitcher: TaskModelSwitcher = {
  async setModel(agentId, modelId, expectedProvider) {
    const payload = await sendSessionRequest(
      {
        type: "set_agent_model_request",
        agentId,
        modelId,
        expectedProvider,
      },
      "set_agent_model_response",
    );
    if (payload.accepted !== true) {
      throw new Error(typeof payload.error === "string" ? payload.error : "Could not change the task model.");
    }
  },
  async switchProvider(input) {
    const message: { type: string } & Record<string, unknown> = {
      type: "agent.provider.switch.request",
      agentId: input.agentId,
      provider: input.provider,
      model: input.model,
      text: input.text,
      messageId: randomUUID(),
      ...(input.modeId === "" ? {} : { modeId: input.modeId }),
      ...(input.providerOptions === undefined ? {} : { providerOptions: input.providerOptions }),
    };
    const payload = await sendSessionRequest(message, "agent.provider.switch.response");
    if (payload.accepted !== true) {
      throw new Error(typeof payload.error === "string" ? payload.error : "Could not switch the task provider.");
    }
  },
};

export interface LaunchHooks {
  createProjectDir?: (directoryPath: string) => Promise<string | null>;
  renameProjectDir?: (projectId: string, name: string) => Promise<void>;
  userHome?: string;
  modelSwitcher?: TaskModelSwitcher;
  markMessageLogged?: (agentId: string, messageId: string) => void;
  collectRuntime?: (paseo: PaseoApi) => Promise<Record<string, unknown>>;
  rootExists?: (tasksRoot: string) => Promise<boolean>;
}

function cleanSingleLine(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
}

export function deriveTaskTitle(brief: string, explicitTitle?: string): string {
  const chosen = explicitTitle !== undefined ? cleanSingleLine(explicitTitle) : "";
  if (chosen !== "") return chosen.slice(0, MAX_TITLE_CHARS).trim();
  const firstLine = brief
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/^\s*(?:#+|>|[-*])\s+/, "").trim())
    .find((line) => line !== "");
  const title = cleanSingleLine(firstLine ?? "New task");
  return title === "" ? "New task" : title.slice(0, MAX_TITLE_CHARS).trim();
}

function truncateError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const cleaned = cleanSingleLine(raw);
  if (cleaned === "") return "Failed to launch task agent.";
  return cleaned.length > 1800 ? cleaned.slice(0, 1800) : cleaned;
}

export async function writeHereJson(
  deskPath: string,
  payload: { task: string; folder: string; channel: string },
): Promise<void> {
  await mkdir(deskPath, { recursive: true });
  const target = join(deskPath, "here.json");
  const temp = `${target}.${randomUUID()}.tmp`;
  await writeFile(temp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  await rename(temp, target);
}

async function seedDesksIcon(desksRoot: string): Promise<void> {
  try {
    const icon = await readTemplate(TEMPLATES.icon);
    await writeFile(join(desksRoot, "icon.svg"), icon, { encoding: "utf8", flag: "wx" });
  } catch {
    // Missing template in minimal tests or icon already exists: non-fatal.
  }
}

async function fetchAnyAgent(paseo: PaseoApi, agentId: string): Promise<PaseoAgent | null> {
  try {
    const found = await paseo.agents.ref(agentId).refresh();
    return found?.agent ?? null;
  } catch (error) {
    if (error instanceof Error && /not found|unknown agent|no agent/i.test(error.message)) return null;
    throw error;
  }
}

function isArchived(agent: PaseoAgent): boolean {
  return agent.archivedAt !== null && agent.archivedAt !== undefined;
}

function isMissingProjectError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /unknown project|archived project|project not found|no project/i.test(error.message);
}

async function findProjectForDesks(paseo: PaseoApi, desksRoot: string): Promise<{ projectId: string; customName: string | null } | null> {
  try {
    const projectsApi = (paseo as { projects?: { list?: () => Promise<{ projects?: Array<{ projectId: string; projectRootPath: string; projectCustomName?: string | null }> }> } }).projects;
    if (typeof projectsApi?.list !== "function") return null;
    const listed = await projectsApi.list();
    for (const project of listed.projects ?? []) {
      if (await sameDirectory(project.projectRootPath, desksRoot)) {
        return { projectId: project.projectId, customName: project.projectCustomName ?? null };
      }
    }
    return null;
  } catch {
    return null;
  }
}

async function renameTasksProjectBestEffort(
  renameFn: (projectId: string, name: string) => Promise<void>,
  projectId: string,
  customName: string | null | undefined,
): Promise<void> {
  if (customName !== null && customName !== undefined && customName.trim() !== "") return;
  try {
    await renameFn(projectId, TASKS_PROJECT_NAME);
  } catch (error) {
    console.warn(`[firstmate] could not rename tasks project ${projectId}:`, error);
  }
}

async function ensureDeskWorkspace(
  paseo: PaseoApi,
  readConfig: () => Promise<FirstmateConfig>,
  desksRoot: string,
  deskPath: string,
  title: string,
  existingWorkspaceId: string | null,
  hooks: LaunchHooks,
) {
  await mkdir(desksRoot, { recursive: true });
  await mkdir(deskPath, { recursive: true });
  await seedDesksIcon(desksRoot);

  if (existingWorkspaceId !== null) {
    try {
      const ref = paseo.workspaces.ref(existingWorkspaceId);
      const current = await ref.refresh();
      const archivedAt = (current as { archivedAt?: string | null } | null)?.archivedAt;
      if (current !== null && (archivedAt === null || archivedAt === undefined)) {
        const wsPath = current.workspaceDirectory || ref.directory || "";
        if (wsPath !== "" && (await sameDirectory(wsPath, deskPath))) {
          return ref;
        }
      }
    } catch {
      // Missing or inaccessible workspace: recreate below.
    }
  }

  const createProjectFn = hooks.createProjectDir ?? createProject;
  const renameFn = hooks.renameProjectDir ?? renameProject;
  const config = await readConfig();
  const savedProjectId = config.tasksProjectId.trim();

  if (savedProjectId !== "") {
    try {
      return await paseo.workspaces.create({
        title,
        source: { kind: "directory", path: deskPath, projectId: savedProjectId },
      });
    } catch (error) {
      if (!isMissingProjectError(error)) throw error;
      console.warn(`[firstmate] saved tasksProjectId ${savedProjectId} is gone; recreating "${TASKS_PROJECT_NAME}" project.`);
    }
  }

  const existingProject = await findProjectForDesks(paseo, desksRoot);
  let projectId = existingProject?.projectId ?? null;
  let customName = existingProject?.customName ?? null;
  if (projectId === null) {
    projectId = await createProjectFn(desksRoot);
    customName = null;
  }

  if (projectId !== null) {
    await updateFirstmateConfig({ tasksProjectId: projectId });
    await renameTasksProjectBestEffort(renameFn, projectId, customName);
    return paseo.workspaces.create({
      title,
      source: { kind: "directory", path: deskPath, projectId },
    });
  }

  const workspace = await paseo.workspaces.create({
    title,
    source: { kind: "directory", path: deskPath },
  });
  const refreshed = await workspace.refresh().catch(() => null);
  const discoveredProjectId = workspace.projectId ?? refreshed?.projectId ?? "";
  if (discoveredProjectId !== "") {
    await updateFirstmateConfig({ tasksProjectId: discoveredProjectId });
    await renameTasksProjectBestEffort(renameFn, discoveredProjectId, refreshed?.projectCustomName ?? null);
  }
  return workspace;
}

function latestExplicitModel(activity: unknown): TaskModelOverride | undefined {
  if (!Array.isArray(activity)) return undefined;
  let found: TaskModelOverride | undefined;
  for (const item of activity) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    if (record.type !== "model" || record.explicit !== true) continue;
    const provider = typeof record.provider === "string" ? record.provider.trim() : "";
    if (provider === "") continue;
    const model = typeof record.model === "string" && record.model.trim() !== "" ? record.model.trim() : null;
    const modeId = typeof record.modeId === "string" && record.modeId.trim() !== "" ? record.modeId.trim() : undefined;
    found = { provider, model, modeId };
  }
  return found;
}

function latestQueueReason(activity: unknown): string | null {
  if (!Array.isArray(activity)) return null;
  let reason: string | null = null;
  for (const item of activity) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    if (record.type === "queued" && typeof record.reason === "string") {
      reason = record.reason;
    }
  }
  return reason;
}

async function readTaskView(
  tasksRoot: string,
  id: string,
  runtime: Record<string, unknown>,
  withActivity = false,
): Promise<{ task: TaskListItem; activity: unknown }> {
  const args = ["task", "show", id, "--runtime", "-"];
  if (withActivity) args.push("--activity");
  const result = await runFmTasks(tasksRoot, args, { stdin: JSON.stringify(runtime) });
  const rawTask = result.task as Record<string, unknown>;
  return {
    task: TaskListItemSchema.parse(rawTask),
    activity: rawTask.activity,
  };
}

async function safeRecordAgent(
  tasksRoot: string,
  id: string,
  fields: {
    agentId?: string | undefined;
    workspaceId?: string | undefined;
    provider?: string | undefined;
    model?: string | null | undefined;
    modeId?: string | undefined;
    thinkingOptionId?: string | undefined;
  },
): Promise<void> {
  const args = ["task", "record-agent", id];
  if (fields.agentId) args.push("--agent-id", fields.agentId);
  if (fields.workspaceId) args.push("--workspace-id", fields.workspaceId);
  if (fields.provider) args.push("--provider", fields.provider);
  if (fields.model) args.push("--model", fields.model);
  if (fields.modeId) args.push("--mode-id", fields.modeId);
  if (fields.thinkingOptionId) args.push("--thinking-option-id", fields.thinkingOptionId);
  if (args.length === 3) return;
  await runFmTasks(tasksRoot, args);
}

async function withTaskLock<T>(tasksRoot: string, fn: () => Promise<T>): Promise<T> {
  return serialized(`tasks-op:${tasksRoot}`, fn);
}

async function refreshIndexBestEffort(
  paseo: PaseoApi,
  tasksRoot: string,
  collectRuntime: (paseo: PaseoApi) => Promise<Record<string, unknown>>,
): Promise<void> {
  try {
    await refreshTasksIndex(tasksRoot, await collectRuntime(paseo));
  } catch (error) {
    console.warn("[firstmate] could not refresh .index.md:", error);
  }
}

async function launchStartingTaskUnlocked(
  paseo: PaseoApi,
  readConfig: () => Promise<FirstmateConfig>,
  tasksRoot: string,
  id: string,
  hooks: LaunchHooks,
): Promise<TaskListItem> {
  const collectRuntime = hooks.collectRuntime ?? (async () => ({}));
  try {
    const config = await readConfig();
    const home = resolveHome(config);
    const desksRoot = resolveDesksRoot(config);
    await assertNoAncestorInstructionFiles([tasksRoot, desksRoot, paseoHome()], hooks.userHome);
    await seedTaskCharter(home);

    const { task, activity } = await readTaskView(tasksRoot, id, {}, true);
    const brief = (await readFile(join(task.folder, "brief.md"), "utf8")).trim();
    if (brief === "") {
      throw new Error(`Task ${id} has an empty brief.md.`);
    }

    const override = latestExplicitModel(activity);
    const resolved = await resolveTaskLaunchModel(paseo, config, override);

    const deskPath = join(desksRoot, id);
    await writeHereJson(deskPath, { task: id, folder: task.folder, channel: task.channel });
    const workspace = await ensureDeskWorkspace(
      paseo,
      readConfig,
      desksRoot,
      deskPath,
      task.title,
      task.workspaceId,
      hooks,
    );

    const existing = task.agentId !== null ? await fetchAnyAgent(paseo, task.agentId) : null;
    if (existing !== null && !isArchived(existing)) {
      await safeRecordAgent(tasksRoot, id, {
        agentId: existing.id,
        workspaceId: existing.workspaceId ?? workspace.id,
        provider: existing.provider,
        model: existing.model,
        modeId: existing.currentModeId ?? undefined,
        thinkingOptionId: existing.thinkingOptionId ?? undefined,
      });
      const tail = await paseo.agents.ref(existing.id).timeline.refetch({ direction: "tail", limit: 5 }).catch(() => null);
      const hasUserMessage = tail?.entries.some((entry) => entry.item.type === "user_message") ?? false;
      if (!hasUserMessage) {
        const messageId = `${INITIAL_PROMPT_ID_PREFIX}${id}`;
        hooks.markMessageLogged?.(existing.id, messageId);
        await sendWithoutInterrupting(paseo, existing.id, brief, { messageId });
      }
      await runFmTasks(tasksRoot, ["task", "opened", id]);
      return (await readTaskView(tasksRoot, id, await collectRuntime(paseo))).task;
    }

    // Paseo's CreationService permanently claims every attempted agentId even when provider open fails
    // (`agent_id_conflict`). When `fetchAnyAgent` confirms no live agent exists, mint a fresh UUID;
    // `record-agent` moves the previous id to `pastAgentIds`. Live agents are adopted above.
    const agentId = randomUUID();
    await safeRecordAgent(tasksRoot, id, {
      agentId,
      workspaceId: workspace.id,
      provider: resolved.provider,
      model: resolved.model,
      modeId: resolved.modeId,
      thinkingOptionId: resolved.thinkingOptionId,
    });

    const initialMessageId = `${INITIAL_PROMPT_ID_PREFIX}${id}`;
    hooks.markMessageLogged?.(agentId, initialMessageId);
    await workspace.agents.create({
      agentId,
      title: task.title,
      labels: {
        [CREW_LABELS.role]: CREW_LABELS.taskAgentRole,
        [CREW_LABELS.task]: id,
      },
      prompt: brief,
      clientMessageId: initialMessageId,
      config: {
        provider: resolved.selection,
        ...(resolved.modeId === "" ? {} : { modeId: resolved.modeId }),
        ...(resolved.thinkingOptionId === "" ? {} : { thinkingOptionId: resolved.thinkingOptionId }),
        ...(resolved.options === undefined ? {} : { options: resolved.options }),
        systemPrompt: TASK_FALLBACK_SYSTEM_PROMPT,
      },
    });

    await runFmTasks(tasksRoot, ["task", "opened", id]);
  } catch (error) {
    const reason = truncateError(error);
    await runFmTasks(tasksRoot, ["task", "fail", id, "--error", reason]).catch((recordError: unknown) => {
      console.error(`[firstmate] could not record launch failure for task ${id}:`, recordError);
    });
  }
  return (await readTaskView(tasksRoot, id, await collectRuntime(paseo))).task;
}

export async function createTaskAndLaunch(
  paseo: PaseoApi,
  readConfig: () => Promise<FirstmateConfig>,
  tasksRoot: string,
  input: {
    channel: string;
    title?: string | undefined;
    brief: string;
    later: boolean;
    from: TaskCreatedFrom;
    /** The recurring watch that filed it, kept in the task's history. */
    watch?: string | undefined;
  },
  hooks: LaunchHooks = {},
): Promise<TaskListItem> {
  const brief = input.brief.trim();
  if (brief === "") throw new Error("Write what the task should do first.");
  const title = deriveTaskTitle(brief, input.title);
  const collectRuntime = hooks.collectRuntime ?? (async () => ({}));

  const task = await withTaskLock(tasksRoot, async () => {
    const config = await readConfig();
    const desksRoot = resolveDesksRoot(config);
    await assertNoAncestorInstructionFiles([tasksRoot, desksRoot, paseoHome()], hooks.userHome);

    if (
      !hooks.rootExists ||
      !(await hooks.rootExists(tasksRoot)) ||
      !(await isRealDirectory(join(tasksRoot, "general")))
    ) {
      await runFmTasks(tasksRoot, ["init"]);
    }

    const tempBrief = join(tmpdir(), `firstmate-brief-${randomUUID()}.md`);
    let created: TaskListItem;
    try {
      await writeFile(tempBrief, `${brief}\n`, "utf8");
      const runtime = await collectRuntime(paseo);
      const args = [
        "task",
        "create",
        "--channel",
        input.channel,
        "--title",
        title,
        "--brief-file",
        tempBrief,
        "--from",
        input.from,
        "--limit",
        String(config.tasksLimit),
        "--runtime",
        "-",
      ];
      if (input.later) args.push("--later");
      if (input.watch !== undefined) args.push("--watch", input.watch);
      const result = await runFmTasks(tasksRoot, args, { stdin: JSON.stringify(runtime) });
      created = TaskListItemSchema.parse({
        ...(result.task as Record<string, unknown>),
        folder: result.folder,
        state: (result.task as { lifecycle: string }).lifecycle === "queued" ? "queued" : "working",
        detail: null,
        updatedAt: (result.task as { createdAt: string }).createdAt,
        summary: null,
      });
    } finally {
      await rm(tempBrief, { force: true });
    }

    if (created.lifecycle === "queued") {
      const reason = input.later ? "later" : "limit";
      await runFmTasks(tasksRoot, [
        "task",
        "log",
        created.id,
        "--type",
        "queued",
        "--data",
        JSON.stringify({ reason }),
      ]);
      return (await readTaskView(tasksRoot, created.id, await collectRuntime(paseo))).task;
    }

    return launchStartingTaskUnlocked(paseo, readConfig, tasksRoot, created.id, hooks);
  });
  await refreshIndexBestEffort(paseo, tasksRoot, collectRuntime);
  return task;
}

export async function startQueuedTask(
  paseo: PaseoApi,
  readConfig: () => Promise<FirstmateConfig>,
  tasksRoot: string,
  id: string,
  hooks: LaunchHooks = {},
): Promise<TaskListItem> {
  const collectRuntime = hooks.collectRuntime ?? (async () => ({}));
  const task = await withTaskLock(tasksRoot, async () => {
    const config = await readConfig();
    const desksRoot = resolveDesksRoot(config);
    await assertNoAncestorInstructionFiles([tasksRoot, desksRoot, paseoHome()], hooks.userHome);
    const runtime = await collectRuntime(paseo);
    await runFmTasks(tasksRoot, [
      "task",
      "start",
      id,
      "--limit",
      String(config.tasksLimit),
      "--runtime",
      "-",
    ], { stdin: JSON.stringify(runtime) });
    return launchStartingTaskUnlocked(paseo, readConfig, tasksRoot, id, hooks);
  });
  await refreshIndexBestEffort(paseo, tasksRoot, collectRuntime);
  return task;
}

export async function retryFailedTask(
  paseo: PaseoApi,
  readConfig: () => Promise<FirstmateConfig>,
  tasksRoot: string,
  id: string,
  hooks: LaunchHooks = {},
): Promise<TaskListItem> {
  const collectRuntime = hooks.collectRuntime ?? (async () => ({}));
  const task = await withTaskLock(tasksRoot, async () => {
    const config = await readConfig();
    const desksRoot = resolveDesksRoot(config);
    await assertNoAncestorInstructionFiles([tasksRoot, desksRoot, paseoHome()], hooks.userHome);
    const { task } = await readTaskView(tasksRoot, id, await collectRuntime(paseo));
    if (task.lifecycle !== "starting" && task.lifecycle !== "queued") {
      await runFmTasks(tasksRoot, ["task", "clear-error", id]);
      return (await readTaskView(tasksRoot, id, await collectRuntime(paseo))).task;
    }
    if (task.error !== null) {
      await runFmTasks(tasksRoot, ["task", "clear-error", id]);
    }
    if (task.lifecycle === "queued") {
      const runtime = await collectRuntime(paseo);
      await runFmTasks(tasksRoot, [
        "task",
        "start",
        id,
        "--limit",
        String(config.tasksLimit),
        "--runtime",
        "-",
      ], { stdin: JSON.stringify(runtime) });
    }
    return launchStartingTaskUnlocked(paseo, readConfig, tasksRoot, id, hooks);
  });
  await refreshIndexBestEffort(paseo, tasksRoot, collectRuntime);
  return task;
}

export async function deleteFailedTask(
  paseo: PaseoApi,
  readConfig: () => Promise<FirstmateConfig>,
  tasksRoot: string,
  id: string,
  hooks: LaunchHooks = {},
): Promise<{ id: string; trashed: string }> {
  const deleted = await withTaskLock(tasksRoot, async () => {
    const config = await readConfig();
    const home = resolveHome(config);
    const desksRoot = resolveDesksRoot(config);
    const { task } = await readTaskView(tasksRoot, id, {});
    const neverStarted = task.lifecycle === "starting" && task.error !== null;
    if (!neverStarted) {
      throw new Error("Only a task that failed to start can be deleted here.");
    }

    const agentIds = [...new Set([task.agentId, ...task.pastAgentIds].filter((value): value is string => value !== null))];
    for (const agentId of agentIds) {
      try {
        const agent = await fetchAnyAgent(paseo, agentId);
        if (agent !== null && !isArchived(agent)) {
          await paseo.agents.ref(agentId).archive();
        }
      } catch (error) {
        console.warn(`[firstmate] could not archive partial agent ${agentId} while deleting ${id}:`, error);
      }
    }

    if (task.workspaceId !== null) {
      try {
        await paseo.workspaces.ref(task.workspaceId).archive();
      } catch (error) {
        console.warn(`[firstmate] could not archive desk workspace ${task.workspaceId} while deleting ${id}:`, error);
      }
    }

    await rm(join(desksRoot, id), { recursive: true, force: true });
    await mkdir(home, { recursive: true });
    const result = await runFmTasks(tasksRoot, ["--home", home, "task", "delete", id]);
    return {
      id: typeof result.id === "string" ? result.id : id,
      trashed: typeof result.trashed === "string" ? result.trashed : "",
    };
  });

  void drainTaskQueue(paseo, readConfig, tasksRoot, hooks).catch((error: unknown) => {
    console.warn("[firstmate] queue drain after delete failed:", error);
  });
  await refreshIndexBestEffort(paseo, tasksRoot, hooks.collectRuntime ?? (async () => ({})));
  return deleted;
}

export async function changeTaskAgentModel(
  paseo: PaseoApi,
  readConfig: () => Promise<FirstmateConfig>,
  tasksRoot: string,
  id: string,
  selection: string,
  hooks: LaunchHooks = {},
): Promise<TaskListItem> {
  const collectRuntime = hooks.collectRuntime ?? (async () => ({}));
  const switcher = hooks.modelSwitcher ?? defaultSwitcher;
  const parsed = parseProviderModel(selection);
  if (parsed.provider === "cheapskate") {
    throw new Error('Tasks cannot run directly on Cheapskate; choose a real model.');
  }

  const task = await withTaskLock(tasksRoot, async () => {
    const config = await readConfig();
    const { task } = await readTaskView(tasksRoot, id, await collectRuntime(paseo));
    if (task.lifecycle === "done" || task.lifecycle === "cancelled" || task.lifecycle === "moving") {
      throw new Error(`Cannot change the model of a task that is ${task.lifecycle}.`);
    }

    const modelsResult = await paseo.providers.listModels(parsed.provider).catch(() => null);
    if (parsed.model !== null && modelsResult?.models && modelsResult.models.length > 0) {
      const offered = modelsResult.models.some((model) => model.id === parsed.model);
      if (!offered) {
        throw new Error(`Model "${parsed.selection}" is not offered by provider "${parsed.provider}".`);
      }
    }

    const live = task.agentId !== null ? await fetchAnyAgent(paseo, task.agentId) : null;
    const isLive = live !== null && !isArchived(live);
    let nextModeId = "";

    if (isLive) {
      if (live.provider === parsed.provider) {
        await switcher.setModel(live.id, parsed.model, parsed.provider);
        nextModeId = live.currentModeId ?? "";
      } else {
        if (isMidTurn(live)) {
          throw new Error("The task agent is in the middle of a turn. Switch providers once it is idle.");
        }
        const resolved = await resolveTaskLaunchModel(paseo, config, {
          provider: parsed.provider,
          model: parsed.model,
        });
        nextModeId = resolved.modeId;
        const providerOptions = claudeTaskProviderOptions(
          parsed.provider,
          nextModeId,
          tasksRoot,
          resolveHome(config),
        );
        await switcher.switchProvider({
          agentId: live.id,
          provider: parsed.provider,
          model: parsed.model,
          modeId: nextModeId,
          providerOptions,
          text: `Model changed to ${parsed.selection}. Read ./here.json and your summary.md, confirm where the task stands, and continue or wait as appropriate.`,
        });
      }
    } else if (config.tasksModeId.trim() !== "") {
      const configuredMode = config.tasksModeId.trim();
      const modesResult = await paseo.providers.listModes(parsed.provider);
      const offeredModes = modesResult.modes ?? [];
      if (!offeredModes.some((mode) => mode.id === configuredMode)) {
        throw new Error(
          `Permission level "${configuredMode}" is not offered by provider "${parsed.provider}". Choose a supported mode in FirstMate settings.`,
        );
      }
      nextModeId = configuredMode;
    }

    if (task.lifecycle === "starting" || task.lifecycle === "open" || task.lifecycle === "paused") {
      await safeRecordAgent(tasksRoot, id, {
        provider: parsed.provider,
        model: parsed.model,
        ...(nextModeId === "" ? {} : { modeId: nextModeId }),
      });
    }
    await runFmTasks(tasksRoot, [
      "task",
      "log",
      id,
      "--type",
      "model",
      "--data",
      JSON.stringify({
        provider: parsed.provider,
        model: parsed.model,
        modeId: nextModeId || null,
        explicit: true,
      }),
    ]);

    return (await readTaskView(tasksRoot, id, await collectRuntime(paseo))).task;
  });
  await refreshIndexBestEffort(paseo, tasksRoot, collectRuntime);
  return task;
}

export async function sendTaskAgentPrompt(
  paseo: PaseoApi,
  tasksRoot: string,
  id: string,
  prompt: string,
  hooks: LaunchHooks = {},
): Promise<TaskListItem> {
  const text = prompt.trim();
  if (text === "") throw new Error("Prompt cannot be empty.");
  const collectRuntime = hooks.collectRuntime ?? (async () => ({}));
  const { task } = await readTaskView(tasksRoot, id, await collectRuntime(paseo));
  if (task.lifecycle !== "open" && task.lifecycle !== "paused") {
    throw new Error(`Cannot send a message to a task that is ${task.lifecycle}.`);
  }
  if (task.agentId === null) {
    throw new Error("This task has no agent yet.");
  }
  const live = await fetchAnyAgent(paseo, task.agentId);
  if (live === null || isArchived(live)) {
    throw new Error("This task's agent is not running or has been archived.");
  }
  const messageId = `${ACTION_PROMPT_ID_PREFIX}${randomUUID()}`;
  hooks.markMessageLogged?.(task.agentId, messageId);
  await sendWithoutInterrupting(paseo, task.agentId, text, { messageId });
  await runFmTasks(tasksRoot, [
    "task",
    "log",
    id,
    "--type",
    "message",
    "--data",
    "-",
  ], { stdin: JSON.stringify({ text, messageId }) });
  const updated = (await readTaskView(tasksRoot, id, await collectRuntime(paseo))).task;
  await refreshIndexBestEffort(paseo, tasksRoot, collectRuntime);
  return updated;
}

/**
 * Automatically starts eligible queued tasks (oldest first) while capacity is
 * free under `config.tasksLimit`. Tasks explicitly queued with `"Later"` wait
 * for the user to press **Start**.
 */
export async function drainTaskQueue(
  paseo: PaseoApi,
  readConfig: () => Promise<FirstmateConfig>,
  tasksRoot: string,
  hooks: LaunchHooks = {},
): Promise<string[]> {
  if (hooks.rootExists && !(await hooks.rootExists(tasksRoot))) return [];
  const collectRuntime = hooks.collectRuntime ?? (async () => ({}));

  const started = await withTaskLock(tasksRoot, async () => {
    if (hooks.rootExists && !(await hooks.rootExists(tasksRoot))) return [];
    let channelResult: Record<string, unknown>;
    let taskResult: Record<string, unknown>;
    try {
      const runtime = await collectRuntime(paseo);
      [channelResult, taskResult] = await Promise.all([
        runFmTasks(tasksRoot, ["channel", "list"]),
        runFmTasks(tasksRoot, ["task", "list", "--runtime", "-"], { stdin: JSON.stringify(runtime) }),
      ]);
    } catch (error) {
      if (error instanceof FmTasksError && (error.code === "not-found" || error.code === "not_found")) return [];
      throw error;
    }

    const archivedChannels = new Set<string>();
    const rawChannels = Array.isArray(channelResult.channels) ? channelResult.channels : [];
    for (const entry of rawChannels) {
      if (typeof entry === "object" && entry !== null) {
        const ch = entry as Record<string, unknown>;
        if (ch.archived === true && typeof ch.slug === "string") archivedChannels.add(ch.slug);
      }
    }

    const config = await readConfig();
    const rawTasks = Array.isArray(taskResult.tasks) ? taskResult.tasks : [];
    const candidates = rawTasks
      .map((item) => TaskListItemSchema.safeParse(item))
      .filter((parsed): parsed is { success: true; data: TaskListItem } => parsed.success)
      .map((parsed) => parsed.data)
      .filter((task) => task.lifecycle === "queued" && task.error === null && !archivedChannels.has(task.channel))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

    const started: string[] = [];
    for (const candidate of candidates) {
      const { activity } = await readTaskView(tasksRoot, candidate.id, {}, true);
      if (latestQueueReason(activity) === "later") continue;

      const runtime = await collectRuntime(paseo);
      try {
        await runFmTasks(
          tasksRoot,
          ["task", "start", candidate.id, "--limit", String(config.tasksLimit), "--runtime", "-"],
          { stdin: JSON.stringify(runtime) },
        );
      } catch (error) {
        if (error instanceof FmTasksError && error.code === "refused" && /limit/i.test(error.message)) {
          break;
        }
        continue;
      }
      await launchStartingTaskUnlocked(paseo, readConfig, tasksRoot, candidate.id, hooks);
      started.push(candidate.id);
    }
    return started;
  });
  if (started.length > 0) {
    await refreshIndexBestEffort(paseo, tasksRoot, collectRuntime);
  }
  return started;
}
