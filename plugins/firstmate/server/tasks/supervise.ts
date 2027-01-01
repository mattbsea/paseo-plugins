/**
 * The sweep behind task notifications and the stall nudge: what every task shows now, every half
 * minute and after anything that changes it. It needs Paseo to know which agents run, so it starts
 * with the first screen call or agent turn after a plugin start (see `server/watch-service.ts`), and
 * it does nothing until the tasks folder exists.
 */
import type { BrokenTask, TaskListItem } from "../../shared/tasks";
import type { PaseoAgent, PaseoApi } from "../host-types";
import { isRealDirectory } from "./index-file";
import type { TaskNotifier } from "./notifications";
import type { StallTracker } from "./stall";

export const SWEEP_EVERY_MS = 30 * 1000;

export interface TaskSupervisorDependencies {
  isSupported: () => Promise<boolean>;
  tasksRoot: () => Promise<string>;
  /** The unarchived task agents and task workers. Throws rather than returning half a list. */
  listTaskAgents: (paseo: PaseoApi) => Promise<PaseoAgent[]>;
  overview: (
    tasksRoot: string,
    agents: readonly PaseoAgent[],
  ) => Promise<{ tasks: TaskListItem[]; brokenTasks: BrokenTask[]; spareIds?: string[] | undefined }>;
  stall: StallTracker;
  /** Records the brief of a task still waiting for its first message, if that has arrived. */
  captureBrief?: (paseo: PaseoApi, taskId: string) => Promise<unknown>;
  /** Takes up the briefing of a task still waiting to start, if a restart cut it short. */
  resumeBriefing?: (paseo: PaseoApi, taskId: string) => Promise<unknown>;
  notifier: TaskNotifier;
  everyMs?: number;
}

export class TaskSupervisor {
  private paseo: PaseoApi | null = null;
  private interval: NodeJS.Timeout | undefined;
  private readonly delayed = new Set<NodeJS.Timeout>();
  private running: Promise<void> | null = null;
  private again = false;
  private stopped = false;

  constructor(private readonly deps: TaskSupervisorDependencies) {}

  /** Keeps the plugin's Paseo handle; the first one seen starts the sweeps. */
  remember(paseo: PaseoApi): void {
    const first = this.paseo === null;
    this.paseo = paseo;
    if (first) this.run();
  }

  start(): void {
    this.interval = setInterval(() => this.run(), this.deps.everyMs ?? SWEEP_EVERY_MS);
    this.interval.unref?.();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.interval);
    for (const timer of this.delayed) clearTimeout(timer);
    this.delayed.clear();
    this.deps.notifier.stop();
  }

  /** Sweeps again after each delay: Paseo reports a turn's end a moment before the agent reads idle. */
  sweepSoon(delays: readonly number[]): void {
    for (const delay of delays) {
      const timer = setTimeout(() => {
        this.delayed.delete(timer);
        this.run();
      }, delay);
      timer.unref?.();
      this.delayed.add(timer);
    }
  }

  /** One sweep at a time; a request during one runs one more after it. */
  sweep(): Promise<void> {
    if (this.running !== null) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.again = false;
        await this.sweepOnce();
      } while (this.again && !this.stopped);
    })().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private run(): void {
    if (this.stopped || this.paseo === null) return;
    void this.sweep().catch((error: unknown) => {
      console.warn("[firstmate] task sweep failed:", error);
    });
  }

  private async sweepOnce(): Promise<void> {
    const paseo = this.paseo;
    if (this.stopped || paseo === null || !(await this.deps.isSupported())) return;
    const tasksRoot = await this.deps.tasksRoot();
    if (!(await isRealDirectory(tasksRoot))) return;
    const agents = await this.deps.listTaskAgents(paseo);
    const { tasks, brokenTasks, spareIds = [] } = await this.deps.overview(tasksRoot, agents);
    if (this.stopped) return;
    // Catches a message the turn hooks missed, as after a plugin restart.
    const waiting = tasks
      // A closed one was looked at before it closed; Reopen looks again.
      .filter((task) => task.awaitingBrief === true && task.lifecycle !== "done" && task.lifecycle !== "cancelled")
      .map((task) => task.id);
    for (const id of [...spareIds, ...waiting]) {
      await this.deps.captureBrief?.(paseo, id)?.catch((error: unknown) => {
        console.warn(`[firstmate] could not record the brief of ${id}:`, error);
      });
    }
    for (const task of tasks) {
      if (task.lifecycle !== "starting" || task.error !== null || task.awaitingBrief === true) continue;
      await this.deps.resumeBriefing?.(paseo, task.id)?.catch((error: unknown) => {
        console.warn(`[firstmate] could not take up the briefing of ${task.id}:`, error);
      });
    }
    const unreadable = brokenTasks.map((task) => task.id);
    await this.deps.stall.sweep(paseo, tasksRoot, tasks, agents, unreadable);
    await this.deps.notifier.observe(tasks, unreadable);
  }
}
