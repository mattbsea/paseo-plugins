/**
 * Moving a task between channels (design §16).
 *
 * `fm-tasks move` is the only writer. This sequences its steps: quiet a running
 * task, stand up a short-lived mover, then apply, fix, verify, and commit.
 * A failure before the backup changes nothing. A failure after it rolls the
 * folder back. The first Paseo handle calls `move recover`.
 */
import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, readFile, rename, rm, rmdir } from "node:fs/promises";
import { dirname, join, sep } from "node:path";

import { CREW_LABELS, type FirstmateConfig } from "../../shared/fleet";
import type { TaskListItem } from "../../shared/tasks";
import { resolveDesksRoot } from "../config";
import { paseoHome } from "../data-dir";
import { listAgents, resolveMate } from "../fleet";
import type { PaseoApi } from "../host-types";
import { sendWithoutInterrupting } from "../send";
import { TEMPLATES, message } from "../templates";
import { assertNoAncestorInstructionFiles } from "./ancestors";
import { FmTasksError, runFmTasks } from "./command";
import { captureFirstMessage } from "./first-message";
import { isRealDirectory } from "./index-file";
import {
  LIFECYCLE_PROMPT_ID_PREFIX,
  ensureDeskWorkspace,
  fetchAnyAgent,
  readTaskView,
  refreshIndexBestEffort,
  stopTaskTurn,
  truncateError,
  writeHereJson,
  type LaunchHooks,
} from "./launch";
import { resolveTaskLaunchModel, type TaskModelOverride } from "./model";

/** How long a running task is given to finish its turn and stop its workers. */
export const QUIET_TIMEOUT_MS = 10 * 60 * 1000;
/** After the quiet message, idle counts only once this long has passed, unless the turn was seen. */
export const QUIET_GRACE_MS = 1500;
/** Lets the quiet turn register before waiting for it. */
export const QUIET_SETTLE_MS = 300;
/** Notes to the first mate. Not a lifecycle prompt, so the mate chat shows them. */
export const MOVE_NOTE_PREFIX = "firstmate-task-move-";

const QUIET_POLL_MS = 200;
const MAX_UNJUDGED = 20;
const MAX_NOTE_CHARS = 2000;
const SCAN_BYTES = 64 * 1024;

/** The quiet message was sent, then the wait failed. The agent has to be told if the move is put back. */
class QuietError extends Error {
  readonly sent = true;

  constructor(message: string) {
    super(message);
    this.name = "QuietError";
  }
}

export interface MoveFaultContext {
  tasksRoot: string;
  id: string;
  from: string;
  to: string;
  /** Where the task folder is at this moment. */
  folder: string;
}

export interface MoveHooks extends LaunchHooks {
  quietTimeoutMs?: number;
  quietGraceMs?: number;
  quietSettleMs?: number;
  sleep?: (ms: number) => Promise<void>;
  beforeApply?: (ctx: MoveFaultContext) => Promise<void>;
  beforeFix?: (ctx: MoveFaultContext) => Promise<void>;
  beforeVerify?: (ctx: MoveFaultContext) => Promise<void>;
  onSettled?: (outcome: MoveOutcome) => void;
}

export interface MoveOutcome {
  task: TaskListItem;
  warnings: string[];
  from: string;
  to: string;
  result: "moved" | "rolled-back";
  unjudged: string[];
  brought: string[];
}

interface MoveOptions {
  /** The button tells the first mate. A `.requests/` move does not: the processor already answers. */
  notifyMate?: boolean;
}

interface Journal {
  id: string;
  move: string;
  from: string;
  to: string;
  previousLifecycle: string;
  needsQuiet: boolean;
  step: string;
}

interface Mover {
  agentId: string;
  workspaceId: string;
  deskPath: string;
}

interface CliMove {
  id?: string;
  result?: string;
  from?: string;
  to?: string;
  folder?: string;
  here?: { task?: string; folder?: string; channel?: string };
  tellAgent?: boolean;
  reason?: string;
  unrewritten?: unknown;
  mentionsOldChannel?: unknown;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function oneLine(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
}

function pushNote(notes: string[], line: string): void {
  const clean = oneLine(line);
  if (clean === "" || notes.includes(clean) || notes.length >= MAX_UNJUDGED) return;
  notes.push(clean);
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim() !== "");
}

function journalOf(result: Record<string, unknown>): Journal {
  const move = result.move;
  if (typeof move !== "object" || move === null) throw new Error("fm-tasks move returned no journal.");
  const record = move as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id : "";
  const from = typeof record.from === "string" ? record.from : "";
  const to = typeof record.to === "string" ? record.to : "";
  if (id === "" || from === "" || to === "") throw new Error("fm-tasks move returned an unreadable journal.");
  return {
    id,
    move: typeof record.move === "string" ? record.move : "",
    from,
    to,
    previousLifecycle: typeof record.previousLifecycle === "string" ? record.previousLifecycle : "open",
    needsQuiet: record.needsQuiet === true,
    step: typeof record.step === "string" ? record.step : "",
  };
}

function cliMove(result: Record<string, unknown>): CliMove {
  return result as CliMove;
}

function rolledBackByCli(error: unknown): boolean {
  if (!(error instanceof FmTasksError)) return false;
  if (error.details.rolledBack === true) return true;
  return error.message.includes("the move did not start");
}

function noJournal(error: unknown): boolean {
  if (!(error instanceof FmTasksError)) return false;
  return error.code === "not-found" || /no move of /i.test(error.message);
}

function isBusy(entry: unknown): boolean {
  if (typeof entry !== "object" || entry === null) return false;
  const record = entry as { agent?: unknown; workersRunning?: unknown; permission?: unknown };
  if (record.agent === "running") return true;
  if (typeof record.workersRunning === "number" && record.workersRunning > 0) return true;
  return record.permission === true;
}

async function runtimeOf(paseo: PaseoApi, hooks: MoveHooks): Promise<Record<string, unknown>> {
  return (await hooks.collectRuntime?.(paseo)) ?? {};
}

async function currentTask(paseo: PaseoApi, tasksRoot: string, id: string, hooks: MoveHooks): Promise<TaskListItem> {
  return (await readTaskView(tasksRoot, id, await runtimeOf(paseo, hooks))).task;
}

async function rollbackMove(
  tasksRoot: string,
  id: string,
  reason: string,
  warnings: string[],
): Promise<"done" | "gone"> {
  const text = oneLine(reason).slice(0, 1000);
  const safe = text === "" ? "the move failed" : text;
  try {
    await runFmTasks(tasksRoot, ["move", "rollback", id, "--reason", safe, "--mover-stopped"]);
    return "done";
  } catch (error) {
    if (noJournal(error)) return "gone";
    warnings.push(`Could not roll the move back: ${truncateError(error)}`);
    return "gone";
  }
}

function mateText(input: {
  id: string;
  from: string;
  to: string;
  result: "moved" | "rolled-back";
  brought: readonly string[];
  unjudged: readonly string[];
  reason: string;
}): string {
  const head =
    input.result === "moved"
      ? `Task \`${input.id}\` moved from #${input.from} to #${input.to}.`
      : `Task \`${input.id}\` stayed in #${input.from}. The move to #${input.to} was put back${
          input.reason === "" ? "" : `: ${input.reason}`
        }.`;
  const lines = [head];
  if (input.brought.length > 0) lines.push(`Brought along: ${input.brought.join(", ")}.`);
  if (input.unjudged.length > 0) {
    lines.push("Could not judge:");
    for (const note of input.unjudged) lines.push(`- ${note}`);
  }
  const text = lines.join("\n");
  return text.length <= MAX_NOTE_CHARS ? text : `${text.slice(0, MAX_NOTE_CHARS - 3)}...`;
}

async function tellAgent(
  paseo: PaseoApi,
  tasksRoot: string,
  id: string,
  template: (typeof TEMPLATES)[keyof typeof TEMPLATES],
  values: Record<string, string>,
  hooks: MoveHooks,
  warnings: string[],
): Promise<void> {
  let agentId: string | null = null;
  try {
    agentId = (await currentTask(paseo, tasksRoot, id, hooks)).agentId;
  } catch (error) {
    warnings.push(`Could not read the task to tell its agent: ${truncateError(error)}`);
    return;
  }
  if (agentId === null) return;
  try {
    const live = await fetchAnyAgent(paseo, agentId);
    if (live === null || (live.archivedAt !== null && live.archivedAt !== undefined)) {
      warnings.push("The task agent is gone, so it was not told about the move.");
      return;
    }
    const messageId = `${LIFECYCLE_PROMPT_ID_PREFIX}${randomUUID()}`;
    hooks.markMessageLogged?.(agentId, messageId);
    await sendWithoutInterrupting(paseo, agentId, await message(template, values), { messageId });
  } catch (error) {
    warnings.push(`Could not tell the task agent: ${truncateError(error)}`);
  }
}

async function tellMate(
  paseo: PaseoApi,
  readConfig: () => Promise<FirstmateConfig>,
  summary: string,
  hooks: MoveHooks,
  warnings: string[],
): Promise<void> {
  try {
    const mate = await resolveMate(paseo, await readConfig());
    if (mate.agent === null) return;
    const messageId = `${MOVE_NOTE_PREFIX}${randomUUID()}`;
    hooks.markMessageLogged?.(mate.agent.id, messageId);
    await sendWithoutInterrupting(paseo, mate.agent.id, await message(TEMPLATES.tasksMoveNote, { summary }), {
      messageId,
    });
  } catch (error) {
    warnings.push(`Could not tell the first mate: ${truncateError(error)}`);
  }
}

async function rewriteHere(
  readConfig: () => Promise<FirstmateConfig>,
  id: string,
  here: { task?: string; folder?: string; channel?: string } | undefined,
  warnings: string[],
): Promise<void> {
  if (here === undefined || typeof here.folder !== "string" || typeof here.channel !== "string") return;
  try {
    const desk = join(resolveDesksRoot(await readConfig()), id);
    if (!(await isRealDirectory(desk))) return;
    await writeHereJson(desk, { task: here.task ?? id, folder: here.folder, channel: here.channel });
  } catch (error) {
    warnings.push(`Could not rewrite here.json: ${truncateError(error)}`);
  }
}

async function refresh(paseo: PaseoApi, tasksRoot: string, hooks: MoveHooks): Promise<void> {
  await refreshIndexBestEffort(paseo, tasksRoot, async (api) => runtimeOf(api, hooks));
}

/** Asks a running task to finish, then waits until it and its workers are idle. */
async function quietTask(
  paseo: PaseoApi,
  tasksRoot: string,
  journal: Journal,
  hooks: MoveHooks,
): Promise<void> {
  const task = await currentTask(paseo, tasksRoot, journal.id, hooks);
  if (task.agentId === null) throw new Error("this task has no agent to ask to finish");
  const live = await fetchAnyAgent(paseo, task.agentId);
  if (live === null || (live.archivedAt !== null && live.archivedAt !== undefined)) {
    throw new Error("the task agent is not running, so it cannot be asked to finish");
  }
  const messageId = `${LIFECYCLE_PROMPT_ID_PREFIX}${randomUUID()}`;
  hooks.markMessageLogged?.(task.agentId, messageId);
  await sendWithoutInterrupting(
    paseo,
    task.agentId,
    await message(TEMPLATES.tasksQuiet, { toChannel: journal.to }),
    { messageId },
  );

  const sleep = hooks.sleep ?? sleepMs;
  const timeout = hooks.quietTimeoutMs ?? QUIET_TIMEOUT_MS;
  const deadline = Date.now() + timeout;
  try {
    await sleep(hooks.quietSettleMs ?? QUIET_SETTLE_MS);

    const handle = paseo.agents.ref(task.agentId);
    let finishStatus: string | null = null;
    if (typeof handle.waitForFinish === "function") {
      const remaining = Math.max(1, deadline - Date.now());
      const finished = await handle.waitForFinish(remaining);
      finishStatus = finished.status;
      if (finishStatus === "timeout" || finishStatus === "permission") {
        throw new QuietError(
          finishStatus === "permission"
            ? "the task agent is waiting on a permission"
            : "the task agent did not finish its turn",
        );
      }
    }

    const graceUntil = Date.now() + (hooks.quietGraceMs ?? QUIET_GRACE_MS);
    let sawBusy = false;
    while (Date.now() <= deadline) {
      const entry = (await runtimeOf(paseo, hooks))[journal.id];
      if (isBusy(entry)) sawBusy = true;
      const accountedFor = finishStatus !== null || sawBusy || Date.now() >= graceUntil;
      if (!isBusy(entry) && accountedFor) return;
      const wait = Math.min(QUIET_POLL_MS, Math.max(0, deadline - Date.now()));
      if (wait === 0) break;
      await sleep(wait);
    }
    throw new QuietError("the task did not go idle within 10 minutes");
  } catch (error) {
    if (error instanceof QuietError) throw error;
    throw new QuietError(truncateError(error));
  }
}

async function taskIdOf(folder: string): Promise<string | null> {
  const path = join(folder, "task.json");
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) return null;
    const parsed = JSON.parse(await readFile(path, "utf8")) as { id?: unknown };
    return typeof parsed.id === "string" ? parsed.id : null;
  } catch {
    return null;
  }
}

/** Moves leftovers in the old channel whose names contain the task id into `files/brought/`. */
async function bringAlong(
  tasksRoot: string,
  journal: Journal,
  destination: string,
  brought: string[],
  unjudged: string[],
): Promise<void> {
  const source = join(tasksRoot, journal.from);
  let entries;
  try {
    entries = await readdir(source, { withFileTypes: true });
  } catch {
    return;
  }
  const skip = new Set(["channel.md", "notes.md", "log.md"]);
  const landing = join(destination, "files", "brought");
  for (const entry of entries) {
    if (entry.name.startsWith(".") || skip.has(entry.name) || entry.isSymbolicLink()) continue;
    if (!entry.name.includes(journal.id)) continue;
    const from = join(source, entry.name);
    if (entry.isDirectory()) {
      const other = await taskIdOf(from);
      if (other !== null && other !== journal.id) {
        pushNote(unjudged, `${entry.name} was left in #${journal.from}: it is task ${other}`);
        continue;
      }
    }
    const target = join(landing, entry.name);
    try {
      await mkdir(landing, { recursive: true });
      if (await lstat(target).then(() => true, () => false)) {
        pushNote(unjudged, `${entry.name} was left in #${journal.from}: the destination already has it`);
        continue;
      }
      await rename(from, target);
      brought.push(entry.name);
    } catch (error) {
      pushNote(unjudged, `${entry.name} was left in #${journal.from}: ${truncateError(error)}`);
    }
  }
}

async function snippetMentions(path: string, taskId: string): Promise<boolean> {
  let handle;
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size === 0) return false;
    handle = await open(path, "r");
    const size = Math.min(info.size, SCAN_BYTES);
    const buffer = Buffer.alloc(size);
    await handle.read(buffer, 0, size, 0);
    if (buffer.includes(0)) return false;
    return buffer.toString("utf8").includes(taskId);
  } catch {
    return false;
  } finally {
    await handle?.close();
  }
}

/** Notes and sibling summaries that name this task, which the mover does not rewrite. */
async function scanLeftBehind(tasksRoot: string, journal: Journal, unjudged: string[]): Promise<void> {
  const channel = join(tasksRoot, journal.from);
  if (await snippetMentions(join(channel, "notes.md"), journal.id)) {
    pushNote(unjudged, `notes.md in #${journal.from} mentions this task`);
  }
  let entries;
  try {
    entries = await readdir(channel, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
    const folder = join(channel, entry.name);
    const other = await taskIdOf(folder);
    if (other === null || other === journal.id) continue;
    for (const name of ["summary.md", "brief.md", "prepared-brief.md"]) {
      if (await snippetMentions(join(folder, name), journal.id)) {
        pushNote(unjudged, `${name} of ${other} in #${journal.from} mentions this task`);
      }
    }
  }
}

async function createMover(
  paseo: PaseoApi,
  readConfig: () => Promise<FirstmateConfig>,
  tasksRoot: string,
  journal: Journal,
  hooks: MoveHooks,
): Promise<Mover> {
  const config = await readConfig();
  const desksRoot = resolveDesksRoot(config);
  await assertNoAncestorInstructionFiles([tasksRoot, desksRoot, paseoHome()], hooks.userHome);
  const task = await currentTask(paseo, tasksRoot, journal.id, hooks);
  const recorded = task.agentId === null ? null : await fetchAnyAgent(paseo, task.agentId);
  const override: TaskModelOverride | undefined =
    recorded !== null && recorded.provider !== ""
      ? { provider: recorded.provider, model: recorded.model, modeId: recorded.currentModeId }
      : task.provider !== null && task.provider !== ""
        ? { provider: task.provider, model: task.model, modeId: task.modeId }
        : undefined;
  const resolved = await resolveTaskLaunchModel(paseo, config, override);
  const token = journal.move === "" ? randomUUID() : journal.move;
  const deskPath = join(desksRoot, ".movers", token);
  const workspace = await ensureDeskWorkspace(
    paseo,
    readConfig,
    desksRoot,
    deskPath,
    `Move ${journal.id}`,
    null,
    hooks,
  );
  const agentId = randomUUID();
  const prompt = await message(TEMPLATES.tasksMover, {
    taskId: journal.id,
    fromChannel: journal.from,
    toChannel: journal.to,
  });
  await workspace.agents.create({
    agentId,
    title: `Move ${journal.id}`,
    labels: {
      [CREW_LABELS.role]: CREW_LABELS.taskMoverRole,
      [CREW_LABELS.task]: journal.id,
    },
    prompt,
    config: {
      provider: resolved.selection,
      ...(resolved.modeId === "" ? {} : { modeId: resolved.modeId }),
      ...(resolved.thinkingOptionId === "" ? {} : { thinkingOptionId: resolved.thinkingOptionId }),
      systemPrompt: prompt,
    },
  });
  return { agentId, workspaceId: workspace.id, deskPath };
}

async function retireMover(paseo: PaseoApi, mover: Mover | null, hooks: MoveHooks, warnings: string[]): Promise<void> {
  if (mover === null) return;
  try {
    await stopTaskTurn(mover.agentId, hooks);
  } catch (error) {
    warnings.push(`Could not stop the mover: ${truncateError(error)}`);
  }
  try {
    await paseo.agents.ref(mover.agentId).archive();
  } catch (error) {
    warnings.push(`Could not archive the mover: ${truncateError(error)}`);
  }
  try {
    await paseo.workspaces.ref(mover.workspaceId).archive();
  } catch (error) {
    warnings.push(`Could not archive the mover's desk: ${truncateError(error)}`);
  }
  const marker = `${sep}.movers${sep}`;
  if (!mover.deskPath.includes(marker)) return;
  try {
    await rm(mover.deskPath, { recursive: true, force: true });
  } catch (error) {
    warnings.push(`Could not remove the mover's desk: ${truncateError(error)}`);
  }
  try {
    await rmdir(dirname(mover.deskPath));
  } catch {
    // Another mover still has a desk here, or the directory is already gone.
  }
}

async function startMover(
  paseo: PaseoApi,
  readConfig: () => Promise<FirstmateConfig>,
  tasksRoot: string,
  journal: Journal,
  hooks: MoveHooks,
  warnings: string[],
  unjudged: string[],
): Promise<Mover | null> {
  let mover: Mover | null = null;
  try {
    mover = await createMover(paseo, readConfig, tasksRoot, journal, hooks);
    await stopTaskTurn(mover.agentId, hooks);
    return mover;
  } catch (error) {
    if (mover !== null) {
      await retireMover(paseo, mover, hooks, warnings);
      throw new Error(`the mover could not be stopped: ${truncateError(error)}`);
    }
    pushNote(unjudged, `Could not start the mover: ${truncateError(error)}`);
    return null;
  }
}

async function finishMove(
  paseo: PaseoApi,
  readConfig: () => Promise<FirstmateConfig>,
  tasksRoot: string,
  journal: Journal,
  hooks: MoveHooks,
  options: MoveOptions,
): Promise<MoveOutcome> {
  const warnings: string[] = [];
  const unjudged: string[] = [];
  const brought: string[] = [];
  let quietSent = false;
  let mover: Mover | null = null;
  const notify = options.notifyMate !== false;

  const settle = async (
    result: "moved" | "rolled-back",
    reason: string,
    committed?: CliMove,
  ): Promise<MoveOutcome> => {
    await retireMover(paseo, mover, hooks, warnings);
    mover = null;
    if (result === "moved" && committed !== undefined) {
      await rewriteHere(readConfig, journal.id, committed.here, warnings);
      if (committed.tellAgent === true) {
        const folder = committed.here?.folder ?? committed.folder ?? "";
        await tellAgent(
          paseo,
          tasksRoot,
          journal.id,
          TEMPLATES.tasksMoveResume,
          { toChannel: journal.to, folder },
          hooks,
          warnings,
        );
      }
    } else if (quietSent) {
      await tellAgent(
        paseo,
        tasksRoot,
        journal.id,
        TEMPLATES.tasksMoveCancelled,
        { toChannel: journal.to, fromChannel: journal.from, reason: oneLine(reason).slice(0, 500) },
        hooks,
        warnings,
      );
    }
    if (notify) {
      await tellMate(
        paseo,
        readConfig,
        mateText({ id: journal.id, from: journal.from, to: journal.to, result, brought, unjudged, reason: oneLine(reason) }),
        hooks,
        warnings,
      );
    }
    await refresh(paseo, tasksRoot, hooks);
    const task = await currentTask(paseo, tasksRoot, journal.id, hooks);
    return { task, warnings, from: journal.from, to: journal.to, result, unjudged, brought };
  };

  const fail = async (error: unknown, already: boolean): Promise<MoveOutcome> => {
    const reason = truncateError(error);
    if (!already) await rollbackMove(tasksRoot, journal.id, reason, warnings);
    let told = reason;
    if (already) {
      try {
        const task = await currentTask(paseo, tasksRoot, journal.id, hooks);
        if (task.error !== null && task.error !== "") told = task.error;
      } catch {
        // The rollback reason is enough.
      }
    }
    return settle("rolled-back", told);
  };

  try {
    if (journal.needsQuiet) {
      try {
        await quietTask(paseo, tasksRoot, journal, hooks);
        quietSent = true;
      } catch (error) {
        if (error instanceof QuietError) quietSent = true;
        throw error;
      }
    }
    const runtime = journal.needsQuiet ? await runtimeOf(paseo, hooks) : {};
    const backupArgs = ["move", "backup", journal.id];
    if (journal.needsQuiet) backupArgs.push("--quiet", "--runtime", "-");
    try {
      await runFmTasks(tasksRoot, backupArgs, journal.needsQuiet ? { stdin: JSON.stringify(runtime) } : {});
    } catch (error) {
      if (rolledBackByCli(error)) return fail(error, true);
      throw error;
    }

    mover = await startMover(paseo, readConfig, tasksRoot, journal, hooks, warnings, unjudged);

    const source = join(tasksRoot, journal.from, journal.id);
    await hooks.beforeApply?.({ tasksRoot, id: journal.id, from: journal.from, to: journal.to, folder: source });
    const applied = await runFmTasks(tasksRoot, ["move", "apply", journal.id]);
    const destination = typeof applied.folder === "string" ? applied.folder : join(tasksRoot, journal.to, journal.id);

    await bringAlong(tasksRoot, journal, destination, brought, unjudged);
    await hooks.beforeFix?.({ tasksRoot, id: journal.id, from: journal.from, to: journal.to, folder: destination });
    const fixed = cliMove(await runFmTasks(tasksRoot, ["move", "fix", journal.id]));
    for (const path of stringList(fixed.unrewritten)) pushNote(unjudged, `${path} still names the old folder and was not rewritten`);
    for (const path of stringList(fixed.mentionsOldChannel)) {
      pushNote(unjudged, `${path} mentions #${journal.from}`);
    }
    await scanLeftBehind(tasksRoot, journal, unjudged);

    await retireMover(paseo, mover, hooks, warnings);
    mover = null;

    await hooks.beforeVerify?.({ tasksRoot, id: journal.id, from: journal.from, to: journal.to, folder: destination });
    try {
      await runFmTasks(tasksRoot, ["move", "verify", journal.id]);
    } catch (error) {
      if (rolledBackByCli(error)) return fail(error, true);
      return fail(error, false);
    }

    let committed: Record<string, unknown>;
    try {
      committed = await runFmTasks(tasksRoot, ["move", "commit", journal.id, "--mover-stopped"]);
    } catch (error) {
      if (rolledBackByCli(error)) return fail(error, true);
      return fail(error, false);
    }
    return settle("moved", "", cliMove(committed));
  } catch (error) {
    if (rolledBackByCli(error)) return fail(error, true);
    return fail(error, false);
  }
}

async function startMove(tasksRoot: string, id: string, to: string): Promise<Journal> {
  return journalOf(await runFmTasks(tasksRoot, ["move", "start", id, "--to", to]));
}

/** Check, record, and run the move to the end. A check or record failure throws and changes nothing. */
export async function moveTask(
  paseo: PaseoApi,
  readConfig: () => Promise<FirstmateConfig>,
  tasksRoot: string,
  id: string,
  to: string,
  hooks: MoveHooks = {},
  options: MoveOptions = {},
): Promise<MoveOutcome> {
  await captureFirstMessage(paseo, readConfig, tasksRoot, id, hooks);
  const journal = await startMove(tasksRoot, id, to);
  return finishMove(paseo, readConfig, tasksRoot, journal, hooks, options);
}

/**
 * Records the move and returns while the task is `moving`. The rest runs in the
 * background: a quiet wait can take ten minutes, and the app stops a request at
 * about a minute.
 */
export async function beginTaskMove(
  paseo: PaseoApi,
  readConfig: () => Promise<FirstmateConfig>,
  tasksRoot: string,
  id: string,
  to: string,
  hooks: MoveHooks = {},
): Promise<{ task: TaskListItem; accepted: true; warnings: string[] }> {
  await captureFirstMessage(paseo, readConfig, tasksRoot, id, hooks);
  const journal = await startMove(tasksRoot, id, to);
  const task = await currentTask(paseo, tasksRoot, id, hooks);
  const background = hooks.lastingPaseo?.(paseo) ?? paseo;
  void finishMove(background, readConfig, tasksRoot, journal, hooks, { notifyMate: true })
    .then((outcome) => {
      hooks.onSettled?.(outcome);
    })
    .catch((error: unknown) => {
      console.warn(`[firstmate] move of ${id} failed after it was recorded:`, error);
      void rollbackMove(tasksRoot, id, truncateError(error), []).catch((rollbackError: unknown) => {
        console.warn(`[firstmate] could not roll back the move of ${id}:`, rollbackError);
      });
    });
  return { task, accepted: true, warnings: [] };
}

async function stopLiveMovers(paseo: PaseoApi, hooks: MoveHooks): Promise<void> {
  const movers = await listAgents(paseo, { labels: { [CREW_LABELS.role]: CREW_LABELS.taskMoverRole } });
  for (const agent of movers) {
    try {
      await stopTaskTurn(agent.id, hooks);
    } catch (error) {
      console.warn(`[firstmate] could not stop mover ${agent.id}:`, error);
    }
    try {
      await paseo.agents.ref(agent.id).archive();
    } catch (error) {
      console.warn(`[firstmate] could not archive mover ${agent.id}:`, error);
    }
  }
  const left = await listAgents(paseo, { labels: { [CREW_LABELS.role]: CREW_LABELS.taskMoverRole } });
  if (left.length > 0) {
    throw new Error(`a task mover is still running (${left.map((agent) => agent.id).join(", ")})`);
  }
}

async function settleRecovered(
  paseo: PaseoApi,
  readConfig: () => Promise<FirstmateConfig>,
  tasksRoot: string,
  item: CliMove,
  hooks: MoveHooks,
  warnings: string[],
): Promise<void> {
  const id = typeof item.id === "string" ? item.id : "";
  if (id === "") return;
  const from = typeof item.from === "string" ? item.from : "";
  const to = typeof item.to === "string" ? item.to : "";
  if (item.result === "moved") {
    await rewriteHere(readConfig, id, item.here, warnings);
    if (item.tellAgent === true) {
      await tellAgent(
        paseo,
        tasksRoot,
        id,
        TEMPLATES.tasksMoveResume,
        { toChannel: to, folder: item.here?.folder ?? item.folder ?? "" },
        hooks,
        warnings,
      );
    }
  } else if (item.tellAgent === true) {
    await tellAgent(
      paseo,
      tasksRoot,
      id,
      TEMPLATES.tasksMoveCancelled,
      { toChannel: to, fromChannel: from, reason: oneLine(item.reason ?? "the move was interrupted").slice(0, 500) },
      hooks,
      warnings,
    );
  }
  await tellMate(
    paseo,
    readConfig,
    mateText({
      id,
      from,
      to,
      result: item.result === "moved" ? "moved" : "rolled-back",
      brought: [],
      unjudged: [],
      reason: oneLine(item.reason ?? ""),
    }),
    hooks,
    warnings,
  );
}

/**
 * At plugin start, with no mover running: finish every move that checks out,
 * and roll the rest back. The task ends in exactly one channel.
 */
export async function recoverMoves(
  paseo: PaseoApi,
  readConfig: () => Promise<FirstmateConfig>,
  tasksRoot: string,
  hooks: MoveHooks = {},
): Promise<void> {
  if (!(await isRealDirectory(tasksRoot))) return;
  await stopLiveMovers(paseo, hooks);
  let recovered: CliMove[] = [];
  try {
    const result = await runFmTasks(tasksRoot, ["move", "recover", "--mover-stopped"]);
    recovered = Array.isArray(result.recovered) ? (result.recovered as CliMove[]) : [];
  } catch (error) {
    if (error instanceof FmTasksError && Array.isArray(error.details.recovered)) {
      recovered = error.details.recovered as CliMove[];
    }
    const warnings: string[] = [];
    for (const item of recovered) await settleRecovered(paseo, readConfig, tasksRoot, item, hooks, warnings);
    await refresh(paseo, tasksRoot, hooks);
    throw error;
  }
  const warnings: string[] = [];
  for (const item of recovered) await settleRecovered(paseo, readConfig, tasksRoot, item, hooks, warnings);
  if (warnings.length > 0) console.warn("[firstmate] move recovery:", warnings.join(" "));
  if (recovered.length > 0) await refresh(paseo, tasksRoot, hooks);
}
