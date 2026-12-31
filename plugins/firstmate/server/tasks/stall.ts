/**
 * The 30-minute stall check (design §10): an open task whose summary says `working`, with neither its
 * agent nor any worker running, is nudged once. Still idle after that, it shows as "stalled" with a
 * **Nudge** button.
 *
 * Who was nudged is kept in `task-stalls.json`, so a reload or a restart does not nudge again. The
 * record goes when the summary stops saying `working`, the task stops being open, a worker is seen
 * running, or the captain writes to the task; only then can the task be nudged again.
 */
import { randomUUID } from "node:crypto";

import { CREW_LABELS } from "../../shared/fleet";
import type { TaskListItem } from "../../shared/tasks";
import type { PaseoAgent, PaseoApi } from "../host-types";
import { isMidTurn } from "../mate";
import { sendWithoutInterrupting } from "../send";
import { TEMPLATES, message } from "../templates";
import { runFmTasks } from "./command";
import { readTaskRecords, writeTaskRecords } from "./state-file";

export const STALL_AFTER_MS = 30 * 60 * 1000;
/** After a nudge, how long before an idle task reads as stalled: its turn needs a moment to start. */
export const STALL_GRACE_MS = 60 * 1000;
export const NUDGE_MESSAGE_ID_PREFIX = "firstmate-task-nudge-";

export interface StallTrackerOptions {
  stateFile: string;
  now?: () => number;
}

export class StallTracker {
  private nudgedAt: Map<string, number> | null = null;
  private loading: Promise<Map<string, number>> | null = null;
  private readonly now: () => number;

  constructor(private readonly options: StallTrackerOptions) {
    this.now = options.now ?? Date.now;
  }

  /** Adds `stalled` to the runtime facts of each task nudged a while ago and not cleared since. */
  async apply<Entry extends { stalled?: boolean }>(runtime: Record<string, Entry>): Promise<Record<string, Entry>> {
    const records = await this.load();
    const marked: Record<string, Entry> = { ...runtime };
    for (const [id, at] of records) {
      if (this.now() - at >= STALL_GRACE_MS) marked[id] = { ...(marked[id] ?? ({} as Entry)), stalled: true };
    }
    return marked;
  }

  /** The captain has written to the task: whatever it does next is a new stretch of work. */
  async reset(taskId: string): Promise<void> {
    const records = await this.load();
    if (records.delete(taskId)) await this.persist();
  }

  /** Sends the nudge and records it. A send that fails records nothing. */
  async nudge(paseo: PaseoApi, tasksRoot: string, taskId: string, agentId: string): Promise<void> {
    const records = await this.load();
    const before = records.get(taskId);
    const text = await message(TEMPLATES.tasksNudge, {});
    // Recorded first: a plugin stopped between the two must not nudge again.
    records.set(taskId, this.now());
    await this.persist();
    try {
      await sendWithoutInterrupting(paseo, agentId, text, { messageId: `${NUDGE_MESSAGE_ID_PREFIX}${randomUUID()}` });
    } catch (error) {
      if (before === undefined) records.delete(taskId);
      else records.set(taskId, before);
      await this.persist();
      throw error;
    }
    await runFmTasks(tasksRoot, ["task", "log", taskId, "--type", "nudge"]).catch((error: unknown) => {
      console.warn(`[firstmate] could not log the nudge of task ${taskId}:`, error);
    });
  }

  /**
   * Clears records that no longer apply and nudges the tasks that have just stalled. `agents` are the
   * unarchived task agents and task workers. Returns the ids nudged.
   */
  async sweep(
    paseo: PaseoApi,
    tasksRoot: string,
    tasks: readonly TaskListItem[],
    agents: readonly PaseoAgent[],
    unreadable: readonly string[] = [],
  ): Promise<string[]> {
    const records = await this.load();
    const nudged: string[] = [];
    let changed = false;
    const known = new Set([...tasks.map((task) => task.id), ...unreadable]);
    for (const id of [...records.keys()]) {
      if (!known.has(id)) changed = records.delete(id) || changed;
    }
    for (const task of tasks) {
      const workers = agents.filter(
        (agent) => agent.labels[CREW_LABELS.role] === CREW_LABELS.taskCrewRole && agent.labels[CREW_LABELS.task] === task.id,
      );
      if (task.lifecycle !== "open" || task.summary?.state !== "working" || workers.some(isMidTurn)) {
        changed = records.delete(task.id) || changed;
        continue;
      }
      if (records.has(task.id) || task.error !== null) continue;
      const agent = agents.find((candidate) => candidate.id === task.agentId);
      if (agent === undefined || isMidTurn(agent) || agent.status === "error" || agent.status === "closed") continue;
      if ([agent, ...workers].some((one) => one.pendingPermissions.length > 0)) continue;
      if (this.now() - this.lastActivity(task, [agent, ...workers]) < STALL_AFTER_MS) continue;
      try {
        await this.nudge(paseo, tasksRoot, task.id, agent.id);
        nudged.push(task.id);
      } catch (error) {
        console.warn(`[firstmate] could not nudge task ${task.id}:`, error);
      }
    }
    if (changed) await this.persist();
    return nudged;
  }

  /** The latest sign of life: the task's records and summary, its agent and its workers. */
  private lastActivity(task: TaskListItem, agents: readonly PaseoAgent[]): number {
    const now = this.now();
    const times = [task.createdAt, task.updatedAt, ...agents.map((agent) => agent.updatedAt)]
      .map((value) => Date.parse(value))
      // An agent writes `updated:` itself; a time in the future must not put the check off for ever.
      .filter((value) => !Number.isNaN(value) && value <= now);
    return times.length === 0 ? now : Math.max(...times);
  }

  private load(): Promise<Map<string, number>> {
    if (this.nudgedAt !== null) return Promise.resolve(this.nudgedAt);
    this.loading ??= readTaskRecords(this.options.stateFile).then((raw) => {
      const records = new Map<string, number>();
      for (const [id, value] of Object.entries(raw)) {
        const at = Date.parse(String((value as { nudgedAt?: unknown } | null)?.nudgedAt));
        if (!Number.isNaN(at)) records.set(id, at);
      }
      this.nudgedAt = records;
      return records;
    });
    return this.loading;
  }

  private persist(): Promise<void> {
    const entries = [...(this.nudgedAt ?? [])].map(([id, at]) => [id, { nudgedAt: new Date(at).toISOString() }]);
    return writeTaskRecords(this.options.stateFile, Object.fromEntries(entries));
  }
}
