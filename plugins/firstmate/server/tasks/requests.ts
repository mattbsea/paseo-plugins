/**
 * Queue processor for `<tasksRoot>/.requests/*.json` (design §§4, 7, 13).
 *
 * Only reversible actions are accepted: `create-channel`, `rename-channel`,
 * `archive-channel`, `create-task`, `move-task`, and `add-repo`. `done`,
 * `cancel`, `delete`, and unknown actions are explicitly refused.
 *
 * Result notifications are delivered ONLY to the configured `mateAgentId` or a
 * known live `firstmate.role=task` agent owned by a non-closed task record, and
 * wait cleanly while the target agent is mid-turn.
 */
import { randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { lstat, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";

import { CREW_LABELS, type FirstmateConfig } from "../../shared/fleet";
import { CHANNEL_SLUG_RE, type Channel, type TaskListItem } from "../../shared/tasks";
import { fetchLiveAgent, resolveMate } from "../fleet";
import type { PaseoApi } from "../host-types";
import { isMidTurn } from "../mate";
import { sendWithoutInterrupting } from "../send";
import { serialized } from "../serialize";
import { TEMPLATES, message } from "../templates";
import { quoted } from "../watches";
import { FmTasksError, runFmTasks } from "./command";
import { isRealDirectory, refreshTasksIndex } from "./index-file";
import { createTaskAndLaunch, deriveTaskTitle, type LaunchHooks } from "./launch";
import {
  datedTaskTitle,
  ensureRecurringDir,
  findOpenRecurringTask,
  readRecurringState,
  validateWatchName,
  writeRecurringState,
} from "./recurring";

export const TASKS_REQUESTS_DIR = ".requests";
export const TASKS_REQUEST_MESSAGE_ID_PREFIX = "firstmate-tasks-request-";

const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_QUEUED_PER_AGENT = 20;
const SWEEP_INTERVAL_MS = 1000;
const AFTER_TURN_DELAYS_MS: readonly number[] = [250, 1000, 5000, 15000];

export { CHANNEL_SLUG_RE };
const TASK_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*-[a-z0-9]{4}$/;
const REPO_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const REPO_MODES = new Set(["direct-PR", "local-only", "reviewed-PR"]);
const REFUSED_LIFECYCLE_ACTIONS = new Set(["done", "cancel", "delete"]);

export type MoveTaskHook = (input: {
  paseo: PaseoApi;
  tasksRoot: string;
  id: string;
  to: string;
  requesterAgentId?: string | undefined;
}) => Promise<Record<string, unknown>>;

export interface TaskRequestsDependencies {
  isSupported?: () => Promise<boolean>;
  readConfig: () => Promise<FirstmateConfig>;
  tasksRoot: () => Promise<string>;
  createChannel: (tasksRoot: string, input: { name: string; icon: string; purpose: string }) => Promise<Channel>;
  renameChannel: (tasksRoot: string, input: { slug: string; name: string }) => Promise<Channel>;
  editChannel: (
    tasksRoot: string,
    input: { slug: string; icon?: string | undefined; purpose?: string | undefined },
  ) => Promise<Channel>;
  archiveChannel: (tasksRoot: string, input: { slug: string; archived: boolean }) => Promise<Channel>;
  collectRuntime: (paseo: PaseoApi) => Promise<Record<string, unknown>>;
  launchHooks?: LaunchHooks;
  onMoveTask?: MoveTaskHook | undefined;
  sweepIntervalMs?: number;
  afterTurnDelaysMs?: readonly number[];
}

function isInside(root: string, candidate: string): boolean {
  const between = relative(root, candidate);
  return between === "" || (!between.startsWith("..") && !isAbsolute(between));
}

async function lexists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function singleLine(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
}

function validateOneLine(value: unknown, field: string, maxLen: number): string {
  if (typeof value !== "string") throw new Error(`${field} must be a string.`);
  const trimmed = value.trim();
  if (trimmed === "") throw new Error(`${field} is empty.`);
  if (trimmed.length > maxLen) throw new Error(`${field} is longer than ${maxLen} characters.`);
  if (/[\u0000-\u001f\u007f\u0085\u2028\u2029]/.test(trimmed)) {
    throw new Error(`${field} must be a single line.`);
  }
  return trimmed;
}

function validateSlug(value: unknown, field: string): string {
  if (typeof value !== "string" || !CHANNEL_SLUG_RE.test(value)) {
    throw new Error(`${field} must be a valid channel slug ([a-z0-9-], at most 40).`);
  }
  return value;
}

function validateTaskId(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length > 60 || !TASK_ID_RE.test(value)) {
    throw new Error(`${field} must be a valid task id.`);
  }
  return value;
}

function validateRepoName(value: unknown): string {
  if (
    typeof value !== "string" ||
    !REPO_NAME_RE.test(value) ||
    value.includes("..") ||
    value.endsWith(".") ||
    value.endsWith(".lock")
  ) {
    throw new Error("name must be a valid repository name.");
  }
  return value;
}

/** Single-line, length-capped, JSON-quoted, and tag-escaped so untrusted text cannot forge tags or directives. */
export function quoteUntrustedSingleLine(value: string, maxLen = 500): string {
  const collapsed = singleLine(value);
  const clipped = collapsed.length <= maxLen ? collapsed : `${collapsed.slice(0, maxLen - 1)}…`;
  return quoted(JSON.stringify(clipped));
}

function formatError(error: unknown): string {
  if (error instanceof FmTasksError) return error.message;
  if (error instanceof Error) return singleLine(error.message) || "Request failed.";
  return singleLine(String(error)) || "Request failed.";
}

function isIgnorableEntry(name: string): boolean {
  return name.startsWith(".") || name.endsWith(".tmp") || name.endsWith(".result.json") || !name.endsWith(".json");
}

function isSafeStem(stem: string): boolean {
  return stem !== "" && !stem.includes("/") && !stem.includes("\\") && !stem.includes("\0") && stem !== "." && stem !== "..";
}

async function writeResultAtomic(
  requestsDir: string,
  stem: string,
  payload: Record<string, unknown>,
): Promise<boolean> {
  const resultPath = join(requestsDir, `${stem}.result.json`);
  if (await lexists(resultPath)) return false;
  const temp = join(requestsDir, `.${stem}.result.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    if (await lexists(resultPath)) {
      await rm(temp, { force: true }).catch(() => undefined);
      return false;
    }
    await rename(temp, resultPath);
    return true;
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function isLiveOwnedTaskAgent(paseo: PaseoApi, tasksRoot: string, agentId: string): Promise<boolean> {
  const live = await fetchLiveAgent(paseo, agentId);
  if (live === null || live.status === "closed") return false;
  if (live.labels[CREW_LABELS.role] !== CREW_LABELS.taskRole) return false;
  const labeledTaskId = live.labels[CREW_LABELS.task]?.trim() ?? "";
  if (labeledTaskId !== "" && TASK_ID_RE.test(labeledTaskId) && labeledTaskId.length <= 60) {
    try {
      const shown = await runFmTasks(tasksRoot, ["task", "show", labeledTaskId]);
      const task = shown.task as Partial<TaskListItem> | undefined;
      if (
        task &&
        task.agentId === agentId &&
        task.lifecycle !== "done" &&
        task.lifecycle !== "cancelled"
      ) {
        return true;
      }
    } catch {
      // Fall through to full listing in case label is missing/stale.
    }
  }
  try {
    const listed = await runFmTasks(tasksRoot, ["task", "list"]);
    const tasks = Array.isArray(listed.tasks) ? (listed.tasks as Partial<TaskListItem>[]) : [];
    return tasks.some(
      (task) => task.agentId === agentId && task.lifecycle !== "done" && task.lifecycle !== "cancelled",
    );
  } catch {
    return false;
  }
}

/**
 * Security boundary (§13): notify ONLY the configured live first mate or a
 * known live `firstmate.role=task` agent owned by a non-closed task record.
 */
export async function isAuthorizedRequester(
  paseo: PaseoApi,
  config: FirstmateConfig,
  tasksRoot: string,
  candidateId: string,
): Promise<boolean> {
  const id = candidateId.trim();
  if (id === "") return false;
  const mateId = config.mateAgentId.trim();
  if (mateId !== "" && id === mateId) {
    const live = await fetchLiveAgent(paseo, id);
    return live !== null && live.status !== "closed";
  }
  return isLiveOwnedTaskAgent(paseo, tasksRoot, id);
}

function summarizeResult(action: string, result: Record<string, unknown>): string {
  if (result.ok !== true) {
    const reason = typeof result.error === "string" ? singleLine(result.error) : "unknown error";
    const unjudged =
      action === "move-task" && Array.isArray(result.unjudged)
        ? result.unjudged.filter((item): item is string => typeof item === "string" && item.trim() !== "")
        : [];
    if (unjudged.length > 0) return `Refused: ${reason} Could not judge: ${unjudged.map((item) => singleLine(item)).join("; ")}.`;
    return `Refused: ${reason}`;
  }
  switch (action) {
    case "create-channel":
    case "rename-channel":
    case "archive-channel": {
      const ch = result.channel as { slug?: unknown; name?: unknown; archived?: unknown } | undefined;
      if (ch && typeof ch.slug === "string") {
        const suffix = action === "archive-channel" ? (ch.archived === true ? " (archived)" : " (unarchived)") : "";
        return `Channel #${ch.slug}${typeof ch.name === "string" ? ` (${singleLine(ch.name)})` : ""}${suffix}.`;
      }
      return "Done.";
    }
    case "create-task": {
      if (result.skipped === true) {
        return `No new task: \`${String(result.taskId)}\` from this watch is still open.`;
      }
      const task = result.task as { id?: unknown; channel?: unknown; lifecycle?: unknown } | undefined;
      if (task && typeof task.id === "string") {
        const ch = typeof task.channel === "string" ? ` in #${task.channel}` : "";
        const lc = typeof task.lifecycle === "string" ? ` [${task.lifecycle}]` : "";
        return `Task \`${task.id}\`${ch}${lc}.`;
      }
      return "Task created.";
    }
    case "move-task": {
      const destination = typeof result.to === "string" && result.to !== "" ? ` to #${result.to}` : "";
      const unjudged = Array.isArray(result.unjudged)
        ? result.unjudged.filter((item): item is string => typeof item === "string" && item.trim() !== "")
        : [];
      const base = `Task moved${destination}.`;
      if (unjudged.length === 0) return base;
      return `${base} Could not judge: ${unjudged.map((item) => singleLine(item)).join("; ")}.`;
    }
    case "add-repo":
      return `Forwarded repository request for \`${typeof result.name === "string" ? result.name : ""}\` to the first mate.`;
    default:
      return "Done.";
  }
}

export class TaskRequestsProcessor {
  private paseo: PaseoApi | null = null;
  private timer: NodeJS.Timeout | undefined;
  private watcher: FSWatcher | null = null;
  private watchedDir: string | null = null;
  private stopped = false;
  private readonly afterTurnTimers = new Set<NodeJS.Timeout>();
  private readonly pendingNotifications = new Map<string, string[]>();
  private flushing: Promise<void> = Promise.resolve();
  private readonly sweepIntervalMs: number;
  private readonly afterTurnDelaysMs: readonly number[];

  constructor(private readonly deps: TaskRequestsDependencies) {
    this.sweepIntervalMs = deps.sweepIntervalMs ?? SWEEP_INTERVAL_MS;
    this.afterTurnDelaysMs = deps.afterTurnDelaysMs ?? AFTER_TURN_DELAYS_MS;
  }

  remember(paseo: PaseoApi): void {
    this.paseo = paseo;
    void this.sweep().catch((error: unknown) => {
      console.warn("[firstmate] tasks request sweep after remember failed:", error);
    });
  }

  start(): () => void {
    this.stopped = false;
    this.timer = setInterval(() => {
      if (this.stopped) return;
      void this.sweep().catch((error: unknown) => {
        console.warn("[firstmate] tasks request sweep failed:", error);
      });
    }, this.sweepIntervalMs);
    this.timer.unref?.();
    return () => this.stop();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    for (const handle of this.afterTurnTimers) clearTimeout(handle);
    this.afterTurnTimers.clear();
    this.closeWatcher();
  }

  flushAfterTurn(): void {
    if (this.stopped) return;
    for (const delay of this.afterTurnDelaysMs) {
      const handle = setTimeout(() => {
        this.afterTurnTimers.delete(handle);
        if (this.stopped) return;
        void this.flushNotifications().catch((error: unknown) => {
          console.warn("[firstmate] tasks request notification flush failed:", error);
        });
      }, delay);
      handle.unref?.();
      this.afterTurnTimers.add(handle);
    }
  }

  private closeWatcher(): void {
    if (this.watcher !== null) {
      this.watcher.close();
      this.watcher = null;
      this.watchedDir = null;
    }
  }

  private ensureWatcher(requestsDir: string): void {
    if (this.stopped || this.watchedDir === requestsDir) return;
    this.closeWatcher();
    try {
      this.watcher = watch(requestsDir, () => {
        if (this.stopped) return;
        void this.sweep().catch((error: unknown) => {
          console.warn("[firstmate] tasks request sweep on fs event failed:", error);
        });
      });
      this.watcher.on("error", () => {
        this.closeWatcher();
      });
      this.watchedDir = requestsDir;
    } catch {
      this.closeWatcher();
    }
  }

  private enqueueNotification(agentId: string, text: string): void {
    const queue = this.pendingNotifications.get(agentId) ?? [];
    queue.push(text);
    while (queue.length > MAX_QUEUED_PER_AGENT) queue.shift();
    this.pendingNotifications.set(agentId, queue);
  }

  async flushNotifications(): Promise<void> {
    const run = this.flushing.then(() => this.flushNotificationsOnce());
    this.flushing = run.catch(() => undefined);
    return run;
  }

  private async flushNotificationsOnce(): Promise<void> {
    if (this.stopped || this.paseo === null || this.pendingNotifications.size === 0) return;
    const paseo = this.paseo;
    const [config, tasksRoot] = await Promise.all([this.deps.readConfig(), this.deps.tasksRoot()]);

    for (const [agentId, queue] of [...this.pendingNotifications.entries()]) {
      if (queue.length === 0) {
        this.pendingNotifications.delete(agentId);
        continue;
      }
      let authorized = false;
      try {
        authorized = await isAuthorizedRequester(paseo, config, tasksRoot, agentId);
      } catch (error) {
        console.warn(`[firstmate] could not verify notification target ${agentId}:`, error);
        continue;
      }
      if (!authorized) {
        this.pendingNotifications.delete(agentId);
        continue;
      }
      let live;
      try {
        live = await fetchLiveAgent(paseo, agentId);
      } catch (error) {
        console.warn(`[firstmate] could not refresh notification target ${agentId}:`, error);
        continue;
      }
      if (live === null || live.status === "closed") {
        this.pendingNotifications.delete(agentId);
        continue;
      }
      if (isMidTurn(live)) continue;

      const batch = [...queue];
      const text = batch.join("\n\n");
      try {
        await sendWithoutInterrupting(paseo, agentId, text, {
          messageId: `${TASKS_REQUEST_MESSAGE_ID_PREFIX}${randomUUID()}`,
        });
        const remaining = (this.pendingNotifications.get(agentId) ?? []).slice(batch.length);
        if (remaining.length === 0) this.pendingNotifications.delete(agentId);
        else this.pendingNotifications.set(agentId, remaining);
      } catch (error) {
        console.warn(`[firstmate] could not send tasks request notification to ${agentId}:`, error);
      }
    }
  }

  async sweep(): Promise<number> {
    if (this.stopped || this.paseo === null) return 0;
    if (this.deps.isSupported && !(await this.deps.isSupported())) return 0;
    const tasksRoot = await this.deps.tasksRoot();
    return serialized(`tasks-requests:${tasksRoot}`, async () => {
      if (this.stopped || this.paseo === null) return 0;
      const paseo = this.paseo;
      if (!(await isRealDirectory(tasksRoot))) {
        this.closeWatcher();
        return 0;
      }
      const requestsDir = join(tasksRoot, TASKS_REQUESTS_DIR);
      if (!(await isRealDirectory(requestsDir))) {
        this.closeWatcher();
        return 0;
      }
      const [realTasksRoot, realRequestsDir] = await Promise.all([realpath(tasksRoot), realpath(requestsDir)]);
      if (!isInside(realTasksRoot, realRequestsDir)) {
        this.closeWatcher();
        return 0;
      }
      this.ensureWatcher(requestsDir);

      let names: string[];
      try {
        names = (await readdir(requestsDir)).sort();
      } catch {
        return 0;
      }

      let processed = 0;
      for (const name of names) {
        if (this.stopped) break;
        if (isIgnorableEntry(name)) continue;
        const stem = name.slice(0, -".json".length);
        if (!isSafeStem(stem)) continue;
        const resultPath = join(requestsDir, `${stem}.result.json`);
        if (await lexists(resultPath)) continue;

        const didProcess = await this.processOne(paseo, tasksRoot, requestsDir, realRequestsDir, name, stem);
        if (didProcess) processed += 1;
      }

      await this.flushNotifications();
      return processed;
    });
  }

  private async processOne(
    paseo: PaseoApi,
    tasksRoot: string,
    requestsDir: string,
    realRequestsDir: string,
    requestFile: string,
    stem: string,
  ): Promise<boolean> {
    const requestPath = join(requestsDir, requestFile);
    const resultPath = join(requestsDir, `${stem}.result.json`);

    let linfo;
    try {
      linfo = await lstat(requestPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }

    if (linfo.isSymbolicLink()) {
      let realTarget: string | null = null;
      try {
        realTarget = await realpath(requestPath);
      } catch {
        realTarget = null;
      }
      if (realTarget === null || !isInside(realRequestsDir, realTarget)) {
        return writeResultAtomic(requestsDir, stem, {
          ok: false,
          error: "Refused symlink escaping .requests/.",
        });
      }
    }

    let info;
    try {
      info = await stat(requestPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      return writeResultAtomic(requestsDir, stem, {
        ok: false,
        error: "Could not read request entry.",
      });
    }
    if (!info.isFile()) {
      return writeResultAtomic(requestsDir, stem, {
        ok: false,
        error: "Request entry is not a regular file.",
      });
    }
    if (info.size > MAX_REQUEST_BYTES) {
      return writeResultAtomic(requestsDir, stem, {
        ok: false,
        error: `Request file exceeds ${MAX_REQUEST_BYTES} bytes.`,
      });
    }

    let raw: string;
    try {
      raw = await readFile(requestPath, "utf8");
    } catch (error) {
      return writeResultAtomic(requestsDir, stem, {
        ok: false,
        error: `Could not read request file: ${formatError(error)}`,
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      return writeResultAtomic(requestsDir, stem, {
        ok: false,
        error: `Malformed JSON: ${formatError(error)}`,
      });
    }

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return writeResultAtomic(requestsDir, stem, {
        ok: false,
        error: "Request payload must be a JSON object.",
      });
    }

    const payload = parsed as Record<string, unknown>;
    const requesterAgentId =
      typeof payload.requesterAgentId === "string" && payload.requesterAgentId.trim() !== ""
        ? payload.requesterAgentId.trim()
        : undefined;
    const action = typeof payload.action === "string" ? payload.action.trim() : "";

    const result = await this.executeAction(paseo, tasksRoot, requestFile, action, payload, requesterAgentId);
    const wrote = await writeResultAtomic(requestsDir, stem, result);
    if (!wrote) return false;

    const skipDuplicateAddRepo =
      action === "add-repo" && result.ok === true && requesterAgentId === result.forwardedTo;
    if (requesterAgentId !== undefined && !skipDuplicateAddRepo) {
      const config = await this.deps.readConfig();
      const authorized = await isAuthorizedRequester(paseo, config, tasksRoot, requesterAgentId).catch(() => false);
      if (authorized) {
        const note = await message(TEMPLATES.tasksRequestResult, {
          requestFile,
          action: action || "unknown",
          status: result.ok === true ? "ok" : "refused",
          summary: quoted(summarizeResult(action, result)),
          resultPath,
        });
        this.enqueueNotification(requesterAgentId, note);
      }
    }

    return true;
  }

  private async refreshIndexBestEffort(paseo: PaseoApi, tasksRoot: string): Promise<void> {
    try {
      const runtime = await this.deps.collectRuntime(paseo);
      await refreshTasksIndex(tasksRoot, runtime);
    } catch (error) {
      console.warn("[firstmate] could not refresh .index.md after request:", error);
    }
  }

  /**
   * One run of a recurring task watch: no new task while the last from that watch is open. Requests
   * are processed one at a time, so two runs cannot both find nothing open. What happened is kept in
   * `.recurring/<watch>.json`, a failure too, since the watch itself only sees that it filed the request.
   */
  private async createRecurringTask(
    tasksRoot: string,
    action: string,
    channel: string,
    watchName: string,
    create: (watch: string) => Promise<TaskListItem>,
  ): Promise<Record<string, unknown>> {
    const previous = await readRecurringState(tasksRoot, watchName);
    const now = new Date().toISOString();
    try {
      await ensureRecurringDir(tasksRoot);
      const open = await findOpenRecurringTask(tasksRoot, watchName, previous);
      if (open !== null) {
        const recorded = previous?.lastTaskId === open.id;
        await writeRecurringState(tasksRoot, {
          watch: watchName,
          lastTaskId: open.id,
          channel: open.channel,
          createdAt: recorded ? previous.createdAt : open.createdAt,
          lastSkippedAt: now,
          lastError: null,
        });
        return { ok: true, action, skipped: true, reason: "open-task-exists", taskId: open.id };
      }
      const task = await create(watchName);
      await writeRecurringState(tasksRoot, {
        watch: watchName,
        lastTaskId: task.id,
        channel: task.channel,
        createdAt: task.createdAt,
        lastSkippedAt: null,
        lastError: null,
      });
      return { ok: true, action, task };
    } catch (error) {
      await writeRecurringState(tasksRoot, {
        watch: watchName,
        lastTaskId: previous?.lastTaskId ?? null,
        channel,
        createdAt: previous?.createdAt ?? null,
        lastSkippedAt: previous?.lastSkippedAt ?? null,
        lastError: formatError(error),
      }).catch((writeError: unknown) => {
        console.warn(`[firstmate] could not record the failure of recurring watch ${watchName}:`, writeError);
      });
      throw error;
    }
  }

  private async executeAction(
    paseo: PaseoApi,
    tasksRoot: string,
    requestFile: string,
    action: string,
    payload: Record<string, unknown>,
    requesterAgentId: string | undefined,
  ): Promise<Record<string, unknown>> {
    if (REFUSED_LIFECYCLE_ACTIONS.has(action)) {
      return {
        ok: false,
        action,
        error: `Action "${action}" is not accepted via .requests/: only the user can finish, cancel, or delete tasks.`,
      };
    }
    if (action === "") {
      return { ok: false, error: "Request must include a non-empty string action." };
    }

    try {
      switch (action) {
        case "create-channel": {
          const name = validateOneLine(payload.name, "name", 100);
          const icon = payload.icon === undefined ? "hash" : validateOneLine(payload.icon, "icon", 40);
          if (payload.purpose !== undefined && typeof payload.purpose !== "string") {
            throw new Error("purpose must be a string.");
          }
          const purpose = payload.purpose ?? "";
          const channel = await this.deps.createChannel(tasksRoot, { name, icon, purpose });
          return { ok: true, action, channel };
        }
        case "rename-channel": {
          const slug = validateSlug(payload.slug, "slug");
          const name = validateOneLine(payload.name, "name", 100);
          const icon = payload.icon === undefined ? undefined : validateOneLine(payload.icon, "icon", 40);
          if (payload.purpose !== undefined && typeof payload.purpose !== "string") {
            throw new Error("purpose must be a string.");
          }
          const purpose = payload.purpose;
          let channel = await this.deps.renameChannel(tasksRoot, { slug, name });
          if (icon !== undefined || purpose !== undefined) {
            channel = await this.deps.editChannel(tasksRoot, { slug, icon, purpose });
          }
          return { ok: true, action, channel };
        }
        case "archive-channel": {
          const slug = validateSlug(payload.slug, "slug");
          if (payload.archived !== undefined && typeof payload.archived !== "boolean") {
            throw new Error("archived must be a boolean.");
          }
          const archived = payload.archived ?? true;
          const channel = await this.deps.archiveChannel(tasksRoot, { slug, archived });
          return { ok: true, action, channel };
        }
        case "create-task": {
          if (typeof payload.brief !== "string" || payload.brief.trim() === "") {
            throw new Error("brief must be a non-empty string.");
          }
          const channel = payload.channel === undefined ? "general" : validateSlug(payload.channel, "channel");
          if (payload.title !== undefined && typeof payload.title !== "string") {
            throw new Error("title must be a string.");
          }
          if (payload.later !== undefined && typeof payload.later !== "boolean") {
            throw new Error("later must be a boolean.");
          }
          const from = payload.from === undefined ? "first-mate" : payload.from;
          if (from !== "first-mate" && from !== "recurring") {
            throw new Error('from must be "first-mate" or "recurring".');
          }
          const input = {
            channel,
            title: payload.title,
            brief: payload.brief,
            later: payload.later ?? false,
            from,
          } as const;
          const hooks = { ...this.deps.launchHooks, collectRuntime: this.deps.collectRuntime };
          const create = (extra: { title?: string; watch?: string } = {}) =>
            createTaskAndLaunch(paseo, this.deps.readConfig, tasksRoot, { ...input, ...extra }, hooks);
          if (from !== "recurring") return { ok: true, action, task: await create() };

          const title = datedTaskTitle(deriveTaskTitle(input.brief, input.title), new Date());
          if (payload.watch === undefined) return { ok: true, action, task: await create({ title }) };
          // Awaited, so that a failure is answered by the catch below.
          return await this.createRecurringTask(tasksRoot, action, channel, validateWatchName(payload.watch), (watch) =>
            create({ title, watch }),
          );
        }
        case "move-task": {
          const id = validateTaskId(payload.id, "id");
          const to = validateSlug(payload.to, "to");
          if (this.deps.onMoveTask === undefined) {
            return {
              ok: false,
              action,
              error: "Moving tasks lands in step 9.",
            };
          }
          const moved = await this.deps.onMoveTask({ paseo, tasksRoot, id, to, requesterAgentId });
          await this.refreshIndexBestEffort(paseo, tasksRoot);
          return { ok: true, action, ...moved };
        }
        case "add-repo": {
          const name = validateRepoName(payload.name);
          const taskId = payload.taskId === undefined ? undefined : validateTaskId(payload.taskId, "taskId");
          let mode: string | undefined;
          if (payload.mode !== undefined) {
            if (typeof payload.mode !== "string" || !REPO_MODES.has(payload.mode)) {
              throw new Error("mode must be one of direct-PR, local-only, or reviewed-PR.");
            }
            mode = payload.mode;
          }
          if (payload.source !== undefined && typeof payload.source !== "string") {
            throw new Error("source must be a string.");
          }
          if (payload.reason !== undefined && typeof payload.reason !== "string") {
            throw new Error("reason must be a string.");
          }
          const config = await this.deps.readConfig();
          const mate = await resolveMate(paseo, config);
          if (mate.agent === null || mate.agent.status === "closed") {
            return {
              ok: false,
              action,
              error: "No live first mate is configured to receive add-repo requests.",
            };
          }
          const forwardText = await message(TEMPLATES.tasksAddRepo, {
            requestFile,
            name,
            taskClause: taskId === undefined ? "" : ` (for task \`${taskId}\`)`,
            modeClause: mode === undefined ? "" : ` [${mode}]`,
            quotedSource: quoteUntrustedSingleLine(payload.source ?? "(not provided)"),
            quotedReason: quoteUntrustedSingleLine(payload.reason ?? "(not provided)"),
          });
          this.enqueueNotification(mate.agent.id, forwardText);
          return {
            ok: true,
            action,
            name,
            taskId: taskId ?? null,
            forwardedTo: mate.agent.id,
          };
        }
        default:
          return { ok: false, action, error: `Unknown request action "${action}".` };
      }
    } catch (error) {
      return {
        ok: false,
        action,
        error: formatError(error),
      };
    }
  }
}
