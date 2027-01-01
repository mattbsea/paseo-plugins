/**
 * The captain's lifecycle buttons (design §5, §10, §12): Pause, Resume, Done, Cancel, Reopen and
 * Delete. `fm-tasks` decides what is unfinished or unlanded, Paseo's archive checks get the last
 * word on each workspace, and nothing here forces a removal or deletes a branch.
 */
import { realpath, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";

import { paseoHome } from "../data-dir";
import { resolveDesksRoot, resolveHome } from "../config";
import { sendSessionRequest } from "../daemon-session";
import { listAgents } from "../fleet";
import type { PaseoAgent, PaseoApi } from "../host-types";
import { TEMPLATES } from "../templates";
import { CREW_LABELS, type FirstmateConfig } from "../../shared/fleet";
import { type TaskListItem, type TaskRemaining } from "../../shared/tasks";
import { assertNoAncestorInstructionFiles } from "./ancestors";
import { FmTasksError, runFmTasks } from "./command";
import { captureFirstMessage } from "./first-message";
import {
  deleteFailedTask,
  fetchAnyAgent,
  isArchived,
  launchStartingTaskUnlocked,
  listTaskFootprint,
  listTaskWorkspaces,
  readTaskView,
  refreshIndexBestEffort,
  sendLifecycleMessage,
  stopTaskTurn,
  truncateError,
  withTaskLock,
  type ArchiveInspection,
  type LaunchHooks,
  type TaskFootprint,
  type WorktreeWorkspace,
} from "./launch";

/** Under the app's 60-second request timeout, with room for the checks and archives around it. */
const DEFAULT_FINAL_TURN_TIMEOUT_MS = 30_000;

interface TaskWorktree {
  repo: string;
  repoPath?: string;
  path: string;
  branch: string | null;
  unlanded: number;
  unfinished: string[];
}

interface TaskWork {
  worktrees: TaskWorktree[];
  branches: Array<{ repo: string; branch: string; unlanded: number }>;
  blocking: string[];
}

export interface LifecycleResult {
  task: TaskListItem;
  warnings: string[];
}

export interface DoneResult extends LifecycleResult {
  done: boolean;
  blocking: string[];
}

export interface CancelResult extends LifecycleResult {
  kept: Array<{ path: string; reasons: string[] }>;
}

export interface DeleteResult {
  id: string;
  trashed: string | null;
  blocking: string[];
}

interface Context {
  paseo: PaseoApi;
  readConfig: () => Promise<FirstmateConfig>;
  tasksRoot: string;
  id: string;
  hooks: LaunchHooks;
}

const context = (
  paseo: PaseoApi,
  readConfig: () => Promise<FirstmateConfig>,
  tasksRoot: string,
  id: string,
  hooks: LaunchHooks,
): Context => ({ paseo, readConfig, tasksRoot, id, hooks });

async function runtimeOf({ paseo, hooks }: Context): Promise<Record<string, unknown>> {
  return (await hooks.collectRuntime?.(paseo)) ?? {};
}

async function currentTask(ctx: Context): Promise<TaskListItem> {
  return (await readTaskView(ctx.tasksRoot, ctx.id, await runtimeOf(ctx))).task;
}

async function requireLifecycle(ctx: Context, allowed: TaskListItem["lifecycle"][], verb: string): Promise<TaskListItem> {
  const { task } = await readTaskView(ctx.tasksRoot, ctx.id, {});
  if (!allowed.includes(task.lifecycle)) throw new Error(`Cannot ${verb} a task that is ${task.lifecycle}.`);
  return task;
}

async function canonical(path: string): Promise<string> {
  return realpath(path).catch(() => resolve(path));
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

function footprint({ paseo, id }: Context): Promise<TaskFootprint> {
  return listTaskFootprint(paseo, id);
}

async function workspacesAt(all: WorktreeWorkspace[], path: string): Promise<WorktreeWorkspace[]> {
  const wanted = await canonical(path);
  return all.filter((workspace) => workspace.directory === wanted);
}

async function readWork(ctx: Context, home: string, paths: readonly string[]): Promise<TaskWork> {
  const result = await runFmTasks(ctx.tasksRoot, [
    "--home",
    home,
    "task",
    "work",
    ctx.id,
    ...paths.map((path) => `--worktree=${path}`),
  ]);
  return result as unknown as TaskWork;
}

/** Something merged on GitHub a moment ago is only known to a clone after a fetch. */
async function fetchUnlanded(ctx: Context, home: string, work: TaskWork): Promise<boolean> {
  const repos = new Set(
    [...work.branches, ...work.worktrees].filter((entry) => entry.unlanded > 0).map((entry) => entry.repo),
  );
  for (const repo of repos) {
    try {
      await runFmTasks(ctx.tasksRoot, ["--home", home, "repo", "fetch", repo]);
    } catch (error) {
      // No clone or registered local repository, or offline: the check then answers from what is already here.
      console.warn(`[firstmate] could not fetch ${repo} before closing task ${ctx.id}:`, error);
    }
  }
  return repos.size > 0;
}

function isBusy(agent: PaseoAgent): boolean {
  return agent.status === "running" || agent.status === "initializing" || agent.pendingPermissions.length > 0;
}

function liveWorkers(prints: TaskFootprint): PaseoAgent[] {
  return prints.workers.filter((agent) => !isArchived(agent));
}

function workerName(agent: PaseoAgent): string {
  return agent.title?.trim() || agent.id;
}

function busyWorkerLines(prints: TaskFootprint): string[] {
  return liveWorkers(prints)
    .filter(isBusy)
    .map(
      (agent) =>
        `worker ${workerName(agent)}: ${agent.pendingPermissions.length > 0 ? "waiting on a permission" : "still working"}`,
    );
}

async function inspectThroughDaemon(workspaceIds: readonly string[]): Promise<ArchiveInspection[]> {
  const payload = await sendSessionRequest(
    { type: "workspace.archive.inspect.request", workspaceIds: [...workspaceIds] },
    "workspace.archive.inspect.response",
  );
  if (typeof payload.error === "string" && payload.error !== "") throw new Error(payload.error);
  if (!Array.isArray(payload.results)) throw new Error("The daemon sent no archive check results.");
  return payload.results as ArchiveInspection[];
}

/** What Paseo itself says would be lost by archiving the task's worktree workspaces. */
async function archiveWarnings(ctx: Context, work: TaskWork, prints: TaskFootprint): Promise<string[]> {
  const paths = new Map<string, string>();
  for (const worktree of work.worktrees) {
    for (const workspace of await workspacesAt(prints.workspaces, worktree.path)) {
      paths.set(workspace.id, worktree.path);
    }
  }
  if (paths.size === 0) return [];

  let results: ArchiveInspection[];
  try {
    results = await (ctx.hooks.inspectArchive ?? inspectThroughDaemon)([...paths.keys()]);
  } catch (error) {
    return [`Paseo could not check the worktree workspaces: ${truncateError(error)}`];
  }
  const busyIn = new Set(liveWorkers(prints).filter(isBusy).map((agent) => agent.workspaceId));
  const lines: string[] = [];
  for (const [workspaceId, path] of paths) {
    const result = results.find((entry) => entry.workspaceId === workspaceId);
    if (result === undefined || result.error !== null) {
      lines.push(`${path}: Paseo could not check it: ${result?.error ?? "no answer"}`);
      continue;
    }
    for (const warning of result.warnings) {
      // A running worker is already listed by name.
      if (warning.code === "agents.running" && busyIn.has(workspaceId)) continue;
      lines.push(`${path}: ${warning.message}`);
    }
  }
  return lines;
}

/** Null when archived; otherwise Paseo's reason. A refused archive is returned, not thrown. */
async function archiveWorkspace(paseo: PaseoApi, workspaceId: string, warnings: string[]): Promise<string | null> {
  try {
    const result = (await paseo.workspaces.ref(workspaceId).archive()) as {
      archivedAt?: string | null;
      error?: string | null;
      directoryLeftBehind?: unknown;
    };
    if (result.error || !result.archivedAt) return result.error || "Paseo did not archive it";
    if (result.directoryLeftBehind) warnings.push(`Paseo left a folder behind: ${JSON.stringify(result.directoryLeftBehind)}`);
    return null;
  } catch (error) {
    return truncateError(error);
  }
}

/** Archives a worktree's workspaces and removes it if Paseo did not. Null when it is gone. */
async function removeWorktree(
  ctx: Context,
  home: string,
  path: string,
  prints: TaskFootprint,
  warnings: string[],
  archivedIds: Set<string>,
): Promise<{ reason: string; foreign: boolean } | null> {
  for (const workspace of await workspacesAt(prints.workspaces, path)) {
    const reason = await archiveWorkspace(ctx.paseo, workspace.id, warnings);
    if (reason !== null) return { reason: `Paseo refused to archive its workspace: ${reason}`, foreign: false };
    archivedIds.add(workspace.id);
  }
  if (!(await exists(path))) return null;
  try {
    await runFmTasks(ctx.tasksRoot, ["--home", home, "worktree", "remove", path]);
    return null;
  } catch (error) {
    // Only worktrees of FirstMate's clones are FirstMate's to remove with git.
    if (error instanceof FmTasksError && error.code === "not-found") {
      return { reason: "it is not in one of FirstMate's clones; remove it yourself", foreign: true };
    }
    return { reason: truncateError(error), foreign: false };
  }
}

/** Archives Paseo worktree entries whose folder is already gone from disk, never touching live ones. */
async function archiveOrphanedWorkspaces(
  ctx: Context,
  prints: TaskFootprint,
  archivedIds: ReadonlySet<string>,
  warnings: string[],
): Promise<void> {
  for (const workspace of prints.workspaces) {
    if (archivedIds.has(workspace.id)) continue;
    if (await exists(workspace.directory)) continue;
    const reason = await archiveWorkspace(ctx.paseo, workspace.id, warnings);
    if (reason !== null) {
      warnings.push(`Stale worktree workspace ${workspace.id} (${workspace.directory}) could not be archived: ${reason}`);
    }
  }
}

async function archiveWorkers(ctx: Context, prints: TaskFootprint): Promise<string[]> {
  const failed: string[] = [];
  for (const worker of liveWorkers(prints)) {
    try {
      await ctx.paseo.agents.ref(worker.id).archive();
    } catch (error) {
      failed.push(`worker ${workerName(worker)}: could not be archived: ${truncateError(error)}`);
    }
  }
  return failed;
}

async function archiveTaskAgents(ctx: Context, task: TaskListItem, warnings: string[]): Promise<void> {
  const ids = [task.agentId, ...task.pastAgentIds].filter((value): value is string => value !== null);
  for (const agentId of new Set(ids)) {
    try {
      const agent = await fetchAnyAgent(ctx.paseo, agentId);
      if (agent !== null && !isArchived(agent)) await ctx.paseo.agents.ref(agentId).archive();
    } catch (error) {
      warnings.push(`The task agent ${agentId} could not be archived: ${truncateError(error)}`);
    }
  }
  // A briefing helper still out, the plugin's or the task agent's, goes with the task.
  try {
    const briefers = await listAgents(ctx.paseo, {
      labels: { [CREW_LABELS.role]: CREW_LABELS.taskBrieferRole, [CREW_LABELS.task]: ctx.id },
    });
    for (const briefer of briefers) await ctx.paseo.agents.ref(briefer.id).archive();
  } catch (error) {
    warnings.push(`A briefing helper could not be archived: ${truncateError(error)}`);
  }
}

/** Archives the desk's workspace and removes the desk. It holds nothing but `here.json`. */
async function removeDesk(ctx: Context, task: TaskListItem, warnings: string[]): Promise<void> {
  const desk = join(resolveDesksRoot(await ctx.readConfig()), ctx.id);
  const ids = new Set(task.workspaceId === null ? [] : [task.workspaceId]);
  try {
    const wanted = await canonical(desk);
    const active = await listTaskWorkspaces(ctx.paseo);
    const known = new Set(active.map((entry) => entry.id));
    for (const id of ids) if (!known.has(id)) ids.delete(id);
    for (const entry of active) {
      if ((await canonical(entry.workspaceDirectory)) === wanted) ids.add(entry.id);
    }
  } catch (error) {
    warnings.push(`Could not list workspaces: ${truncateError(error)}`);
  }
  for (const id of ids) {
    const reason = await archiveWorkspace(ctx.paseo, id, warnings);
    if (reason !== null) warnings.push(`The desk workspace could not be archived: ${reason}`);
  }
  await rm(desk, { recursive: true, force: true }).catch((error: unknown) => {
    warnings.push(`The desk ${desk} could not be removed: ${truncateError(error)}`);
  });
}

async function interrupt(ctx: Context, agentId: string, label: string, warnings: string[]): Promise<void> {
  try {
    await stopTaskTurn(agentId, ctx.hooks);
  } catch (error) {
    warnings.push(`${label} could not be interrupted: ${truncateError(error)}`);
  }
}

/** Pause and Done speak to the agent, which a task that was never sent a message must not hear first. */
async function requireRequest(ctx: Context, verb: string): Promise<void> {
  if (await captureFirstMessage(ctx.paseo, ctx.readConfig, ctx.tasksRoot, ctx.id, ctx.hooks)) {
    throw new Error(`Cannot ${verb} a task that has not been sent a message yet. Delete or cancel it instead.`);
  }
}

async function liveTaskAgent(ctx: Context, task: TaskListItem): Promise<PaseoAgent | null> {
  if (task.agentId === null) return null;
  const agent = await fetchAnyAgent(ctx.paseo, task.agentId);
  return agent === null || isArchived(agent) ? null : agent;
}

async function say(ctx: Context, agentId: string, template: Parameters<typeof sendLifecycleMessage>[2], warnings: string[]) {
  try {
    await sendLifecycleMessage(ctx.paseo, agentId, template, ctx.hooks);
  } catch (error) {
    warnings.push(`The task agent could not be told: ${truncateError(error)}`);
  }
}

async function refresh(ctx: Context): Promise<void> {
  await refreshIndexBestEffort(ctx.paseo, ctx.tasksRoot, ctx.hooks.collectRuntime ?? (async () => ({})));
}

// ---------------------------------------------------------------------------
// Pause and Resume
// ---------------------------------------------------------------------------

export async function pauseTask(
  paseo: PaseoApi,
  readConfig: () => Promise<FirstmateConfig>,
  tasksRoot: string,
  id: string,
  hooks: LaunchHooks = {},
): Promise<LifecycleResult> {
  const ctx = context(paseo, readConfig, tasksRoot, id, hooks);
  const warnings: string[] = [];
  const task = await withTaskLock(tasksRoot, async () => {
    const before = await requireLifecycle(ctx, ["open"], "pause");
    await requireRequest(ctx, "pause");
    // Recorded first, so a finish notification arriving now already finds the task paused.
    await runFmTasks(tasksRoot, ["task", "pause", id]);

    const agent = await liveTaskAgent(ctx, before);
    // The task agent first, so it cannot react to its workers stopping by starting them again.
    if (agent !== null && isBusy(agent)) await interrupt(ctx, agent.id, "The task agent", warnings);
    for (const worker of liveWorkers(await footprint(ctx)).filter(isBusy)) {
      await interrupt(ctx, worker.id, `Worker ${workerName(worker)}`, warnings);
    }
    if (agent !== null) await say(ctx, agent.id, TEMPLATES.tasksPause, warnings);
    return currentTask(ctx);
  });
  await refresh(ctx);
  return { task, warnings };
}

export async function resumeTask(
  paseo: PaseoApi,
  readConfig: () => Promise<FirstmateConfig>,
  tasksRoot: string,
  id: string,
  hooks: LaunchHooks = {},
): Promise<LifecycleResult> {
  const ctx = context(paseo, readConfig, tasksRoot, id, hooks);
  const warnings: string[] = [];
  const task = await withTaskLock(tasksRoot, async () => {
    const before = await requireLifecycle(ctx, ["paused"], "resume");
    const agent = await liveTaskAgent(ctx, before);
    const config = await readConfig();
    const result = await runFmTasks(
      tasksRoot,
      [
        "task",
        "resume",
        id,
        "--limit",
        String(config.tasksLimit),
        "--runtime",
        "-",
        ...(agent === null ? ["--relaunch"] : []),
      ],
      { stdin: JSON.stringify(await runtimeOf(ctx)) },
    );
    const lifecycle = (result.task as { lifecycle?: string }).lifecycle;
    if (lifecycle === "queued") {
      await runFmTasks(tasksRoot, ["task", "log", id, "--type", "queued", "--data", JSON.stringify({ reason: "resume" })]);
    } else if (lifecycle === "starting") {
      return launchStartingTaskUnlocked(paseo, readConfig, tasksRoot, id, hooks);
    } else if (agent !== null) {
      await say(ctx, agent.id, TEMPLATES.tasksResume, warnings);
    }
    return currentTask(ctx);
  });
  await refresh(ctx);
  return { task, warnings };
}

// ---------------------------------------------------------------------------
// Done
// ---------------------------------------------------------------------------

/** Everything that stops a task from being Done now. Reads only, apart from a fetch. */
async function checkDone(ctx: Context, home: string, options: { fetch: boolean }) {
  const task = await requireLifecycle(ctx, ["open", "paused"], "close");
  const prints = await footprint(ctx);
  let work = await readWork(ctx, home, prints.paths);
  if (options.fetch && (await fetchUnlanded(ctx, home, work))) work = await readWork(ctx, home, prints.paths);
  return { task, prints, work, blocking: [...work.blocking, ...busyWorkerLines(prints)] };
}

/** Gives a live task agent one turn to write its last summary, and no longer than that. */
async function finalSummary(ctx: Context, task: TaskListItem, warnings: string[]): Promise<void> {
  const agent = await liveTaskAgent(ctx, task);
  if (agent === null) return;
  try {
    await sendLifecycleMessage(ctx.paseo, agent.id, TEMPLATES.tasksDone, ctx.hooks);
    const result = await ctx.paseo.agents
      .ref(agent.id)
      .waitForFinish(ctx.hooks.finalTurnTimeoutMs ?? DEFAULT_FINAL_TURN_TIMEOUT_MS);
    if (result.status === "timeout" || result.status === "permission") {
      await stopTaskTurn(agent.id, ctx.hooks);
      warnings.push("The task agent did not finish its final summary in time and was interrupted.");
    }
  } catch (error) {
    warnings.push(`The task agent could not write a final summary: ${truncateError(error)}`);
  }
}

async function closeDone(ctx: Context, home: string, warnings: string[]): Promise<string[]> {
  const { task, prints, work, blocking } = await checkDone(ctx, home, { fetch: false });
  if (blocking.length > 0) return blocking;

  const failed = await archiveWorkers(ctx, prints);
  if (failed.length > 0) return failed;
  const archivedIds = new Set<string>();
  for (const worktree of work.worktrees) {
    const kept = await removeWorktree(ctx, home, worktree.path, prints, warnings, archivedIds);
    if (kept === null) continue;
    // Its work has landed; a worktree that is not ours to remove does not keep the task open.
    if (kept.foreign) warnings.push(`${worktree.path} was left in place: ${kept.reason}.`);
    else failed.push(`${worktree.path}: ${kept.reason}`);
  }
  if (failed.length > 0) return failed;
  await archiveOrphanedWorkspaces(ctx, prints, archivedIds, warnings);

  const agent = await liveTaskAgent(ctx, task);
  if (agent !== null && isBusy(agent)) await interrupt(ctx, agent.id, "The task agent", warnings);
  const recheckPaths = [
    ...new Set([
      ...prints.paths,
      ...work.worktrees.map((entry) => entry.repoPath).filter((path): path is string => typeof path === "string" && path !== ""),
    ]),
  ];
  try {
    await runFmTasks(
      ctx.tasksRoot,
      [
        "--home",
        home,
        "task",
        "done",
        ctx.id,
        "--agents-idle",
        "--runtime",
        "-",
        ...recheckPaths.map((path) => `--worktree=${path}`),
      ],
      { stdin: JSON.stringify(await runtimeOf(ctx)) },
    );
  } catch (error) {
    if (error instanceof FmTasksError && error.code === "refused") {
      const lines = error.details.blocking;
      return Array.isArray(lines) ? lines.map(String) : [error.message];
    }
    throw error;
  }
  await archiveTaskAgents(ctx, task, warnings);
  await removeDesk(ctx, task, warnings);
  return [];
}

const finishing = new Set<string>();

/** Refused, with every reason listed, while any work is uncommitted or unlanded. */
export async function finishTask(
  paseo: PaseoApi,
  readConfig: () => Promise<FirstmateConfig>,
  tasksRoot: string,
  id: string,
  hooks: LaunchHooks = {},
): Promise<DoneResult> {
  const ctx = context(paseo, readConfig, tasksRoot, id, hooks);
  const key = `${tasksRoot}/${id}`;
  if (finishing.has(key)) throw new Error("Done is already under way for this task.");
  finishing.add(key);
  const warnings: string[] = [];
  try {
    await requireRequest(ctx, "finish");
    const home = resolveHome(await readConfig());
    // Nothing is touched, and the agent is not asked anything, unless the task could close.
    const first = await withTaskLock(tasksRoot, () => checkDone(ctx, home, { fetch: true }));
    let blocking = first.blocking;
    if (blocking.length === 0) blocking = await withTaskLock(tasksRoot, () => archiveWarnings(ctx, first.work, first.prints));
    if (blocking.length === 0) {
      // Outside the lock: other tasks need not wait for this one's last turn.
      await finalSummary(ctx, first.task, warnings);
      blocking = await withTaskLock(tasksRoot, () => closeDone(ctx, home, warnings));
    }
    if (blocking.length === 0) await refresh(ctx);
    return { task: await currentTask(ctx), done: blocking.length === 0, blocking, warnings };
  } finally {
    finishing.delete(key);
  }
}

// ---------------------------------------------------------------------------
// Cancel, Reopen and Delete
// ---------------------------------------------------------------------------

/** Always closes the task: clean worktrees go (their branches stay), the rest are kept and listed. */
export async function cancelTask(
  paseo: PaseoApi,
  readConfig: () => Promise<FirstmateConfig>,
  tasksRoot: string,
  id: string,
  hooks: LaunchHooks = {},
): Promise<CancelResult> {
  const ctx = context(paseo, readConfig, tasksRoot, id, hooks);
  const warnings: string[] = [];
  const kept: CancelResult["kept"] = [];
  // A request sent moments ago is recorded before the agent that holds it is archived.
  await captureFirstMessage(paseo, readConfig, tasksRoot, id, hooks);
  const task = await withTaskLock(tasksRoot, async () => {
    const before = await requireLifecycle(ctx, ["queued", "starting", "open", "paused"], "cancel");
    const home = resolveHome(await readConfig());
    // Archiving stops each agent's turn, so the worktrees are still when they are checked.
    await archiveTaskAgents(ctx, before, warnings);
    const prints = await footprint(ctx);
    warnings.push(...(await archiveWorkers(ctx, prints)));

    const work = await readWork(ctx, home, prints.paths);
    const archivedIds = new Set<string>();
    for (const worktree of work.worktrees) {
      if (worktree.unfinished.length > 0) {
        kept.push({ path: worktree.path, reasons: worktree.unfinished });
        continue;
      }
      const left = await removeWorktree(ctx, home, worktree.path, prints, warnings, archivedIds);
      if (left !== null) kept.push({ path: worktree.path, reasons: [left.reason] });
    }
    await archiveOrphanedWorkspaces(ctx, prints, archivedIds, warnings);
    await removeDesk(ctx, before, warnings);
    await runFmTasks(
      tasksRoot,
      [
        "--home",
        home,
        "task",
        "cancel",
        id,
        "--agents-idle",
        "--runtime",
        "-",
        ...prints.paths.map((path) => `--worktree=${path}`),
      ],
      { stdin: JSON.stringify(await runtimeOf(ctx)) },
    );
    return currentTask(ctx);
  });
  await refresh(ctx);
  return { task, kept, warnings };
}

/** A new desk and a new agent for a closed task, within the limit. */
export async function reopenTask(
  paseo: PaseoApi,
  readConfig: () => Promise<FirstmateConfig>,
  tasksRoot: string,
  id: string,
  hooks: LaunchHooks = {},
): Promise<LifecycleResult> {
  const ctx = context(paseo, readConfig, tasksRoot, id, hooks);
  const task = await withTaskLock(tasksRoot, async () => {
    await requireLifecycle(ctx, ["done", "cancelled"], "reopen");
    const config = await readConfig();
    await assertNoAncestorInstructionFiles([tasksRoot, resolveDesksRoot(config), paseoHome()], hooks.userHome);
    const result = await runFmTasks(
      tasksRoot,
      ["task", "reopen", id, "--limit", String(config.tasksLimit), "--runtime", "-"],
      { stdin: JSON.stringify(await runtimeOf(ctx)) },
    );
    if ((result.task as { lifecycle?: string }).lifecycle === "queued") {
      await runFmTasks(tasksRoot, ["task", "log", id, "--type", "queued", "--data", JSON.stringify({ reason: "reopen" })]);
      return currentTask(ctx);
    }
    return launchStartingTaskUnlocked(paseo, readConfig, tasksRoot, id, hooks);
  });
  await refresh(ctx);
  return { task, warnings: [] };
}

/** What a closed task still has: unarchived workers and worktrees. Delete waits until it is empty. */
export async function remainingWork(
  paseo: PaseoApi,
  tasksRoot: string,
  home: string,
  id: string,
): Promise<TaskRemaining> {
  const ctx = context(paseo, () => Promise.reject(new Error("no config")), tasksRoot, id, {});
  const prints = await footprint(ctx);
  const work = await readWork(ctx, home, prints.paths);
  return {
    worktrees: work.worktrees.map((worktree) => ({
      path: worktree.path,
      branch: worktree.branch,
      reasons: worktree.unfinished,
    })),
    workers: liveWorkers(prints).map(workerName),
  };
}

/** Moves a closed or never-started task's folder to `tasks/.trash/`. */
export async function deleteTask(
  paseo: PaseoApi,
  readConfig: () => Promise<FirstmateConfig>,
  tasksRoot: string,
  id: string,
  hooks: LaunchHooks = {},
): Promise<DeleteResult> {
  const ctx = context(paseo, readConfig, tasksRoot, id, hooks);
  const { task } = await readTaskView(tasksRoot, id, {});
  if (task.lifecycle !== "done" && task.lifecycle !== "cancelled") {
    // Only a task that failed to start may still be deleted; `deleteFailedTask` checks that.
    const deleted = await deleteFailedTask(paseo, readConfig, tasksRoot, id, hooks);
    return { ...deleted, blocking: [] };
  }
  const result = await withTaskLock(tasksRoot, async (): Promise<DeleteResult> => {
    const closed = await requireLifecycle(ctx, ["done", "cancelled"], "delete");
    const home = resolveHome(await readConfig());
    const prints = await footprint(ctx);
    const work = await readWork(ctx, home, prints.paths);
    const blocking = [
      ...liveWorkers(prints).map((worker) => `worker ${workerName(worker)}: not archived`),
      ...work.worktrees.map((worktree) => `${worktree.path}: the worktree is still there`),
    ];
    if (blocking.length > 0) return { id, trashed: null, blocking };

    const warnings: string[] = [];
    await archiveTaskAgents(ctx, closed, warnings);
    await removeDesk(ctx, closed, warnings);
    if (warnings.length > 0) console.warn(`[firstmate] while deleting task ${id}:`, warnings);
    const trashed = await runFmTasks(tasksRoot, [
      "--home",
      home,
      "task",
      "delete",
      id,
      ...prints.paths.map((path) => `--worktree=${path}`),
    ]);
    return { id, trashed: String(trashed.trashed), blocking: [] };
  });
  await refresh(ctx);
  return result;
}
