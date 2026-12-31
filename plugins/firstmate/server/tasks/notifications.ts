/**
 * One Paseo notification when a task newly enters **Needs you** or **To review** (design §11).
 * Tapping it opens that task.
 *
 * What has been told is kept in `task-notifications.json`, so a reload does not repeat it, and the
 * first sweep after a start only records what it finds. A task still in Needs you is told again only
 * for a reason it has not given since it entered — a new question after an answered one, say. A task
 * whose summary still says `review` has not left To review because its agent is taking a turn: a pull
 * request comment or a question from the captain must not announce the same work twice.
 *
 * Paseo allows a burst of 10 notifications and then one every 6 seconds; the rest wait here.
 */
import { createHash } from "node:crypto";

import type { PluginNotifications } from "@getpaseo/plugin/server";

import { TASKS_SCREEN_ID, type TaskListItem, type TaskShownState } from "../../shared/tasks";
import { readTaskRecords, writeTaskRecords } from "./state-file";

export const NOTIFICATION_BURST = 10;
export const NOTIFICATION_REFILL_MS = 6000;
const MAX_REASONS = 20;
const MAX_SEND_ATTEMPTS = 3;

type NotifiedState = Extract<TaskShownState, "needs-you" | "to-review">;

interface NotifiedTask {
  state: NotifiedState;
  /** The reasons already told since the task entered this state. */
  reasons: string[];
}

interface Pending {
  taskId: string;
  state: NotifiedState;
  reason: string;
  title: string;
  body: string;
  attempts: number;
}

export interface TaskNotifierOptions {
  stateFile: string;
  /** Absent on a Paseo without plugin notifications: states are still recorded. */
  send?: PluginNotifications["send"] | undefined;
  now?: () => number;
}

function oneLine(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
}

function notifiedState(state: TaskShownState): NotifiedState | null {
  return state === "needs-you" || state === "to-review" ? state : null;
}

function parseRecords(raw: Record<string, unknown>): Map<string, NotifiedTask> {
  const records = new Map<string, NotifiedTask>();
  for (const [id, value] of Object.entries(raw)) {
    const entry = value as { state?: unknown; reasons?: unknown } | null;
    if (entry?.state !== "needs-you" && entry?.state !== "to-review") continue;
    const reasons = Array.isArray(entry.reasons) ? entry.reasons.filter((item) => typeof item === "string") : [];
    records.set(id, { state: entry.state, reasons });
  }
  return records;
}

export class TaskNotifier {
  private records: Map<string, NotifiedTask> | null = null;
  private baselined = false;
  private pending: Pending[] = [];
  private tokens = NOTIFICATION_BURST;
  private refilledAt: number;
  private timer: NodeJS.Timeout | undefined;
  private draining: Promise<void> = Promise.resolve();
  private stopped = false;
  private readonly now: () => number;

  constructor(private readonly options: TaskNotifierOptions) {
    this.now = options.now ?? Date.now;
    this.refilledAt = this.now();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  /**
   * Takes what every task shows now and sends what is new. `unreadable` are tasks whose records
   * cannot be read just now, so what was told about them stands. Call one at a time.
   */
  async observe(tasks: readonly TaskListItem[], unreadable: readonly string[] = []): Promise<void> {
    this.records ??= parseRecords(await readTaskRecords(this.options.stateFile));
    const previous = this.records;
    const next = new Map<string, NotifiedTask>();
    for (const task of tasks) {
      const state = notifiedState(task.state);
      if (state === null) {
        const held = previous.get(task.id);
        if (held?.state === "to-review" && task.state === "working" && task.summary?.state === "review") next.set(task.id, held);
        continue;
      }
      // To review is told once on entering: its detail is the agent's running status line.
      const reason = state === "needs-you" ? oneLine(task.detail ?? "") : "";
      const before = previous.get(task.id);
      if (before?.state === state && before.reasons.includes(reason)) {
        next.set(task.id, before);
        continue;
      }
      const reasons = before?.state === state ? [...before.reasons, reason].slice(-MAX_REASONS) : [reason];
      next.set(task.id, { state, reasons });
      if (this.baselined) this.enqueue(task, state, reason);
    }
    for (const id of unreadable) {
      const before = previous.get(id);
      if (before !== undefined) next.set(id, before);
    }
    this.records = next;
    this.baselined = true;
    this.pending = this.pending.filter((item) => next.get(item.taskId)?.state === item.state);
    if (JSON.stringify([...previous]) !== JSON.stringify([...next])) {
      await writeTaskRecords(this.options.stateFile, Object.fromEntries(next));
    }
    await this.drain();
  }

  private enqueue(task: TaskListItem, state: NotifiedState, reason: string): void {
    const needsYou = state === "needs-you";
    // One waiting message per task: the newest says what is true now.
    this.pending = this.pending.filter((item) => item.taskId !== task.id);
    this.pending.push({
      taskId: task.id,
      state,
      reason,
      title: `${needsYou ? "Needs you" : "To review"}: ${oneLine(task.title)}`,
      body: needsYou
        ? reason || "This task needs you."
        : oneLine(task.summary?.now ?? "") || "Ready for your review.",
      attempts: 0,
    });
  }

  private drain(): Promise<void> {
    const run = this.draining.then(() => this.drainOnce());
    this.draining = run.catch(() => undefined);
    return run;
  }

  private async drainOnce(): Promise<void> {
    const send = this.options.send;
    if (send === undefined) {
      this.pending = [];
      return;
    }
    clearTimeout(this.timer);
    while (!this.stopped && this.pending.length > 0) {
      const now = this.now();
      this.tokens = Math.min(NOTIFICATION_BURST, this.tokens + Math.max(0, now - this.refilledAt) / NOTIFICATION_REFILL_MS);
      this.refilledAt = now;
      if (this.tokens < 1) {
        this.drainLater(Math.ceil((1 - this.tokens) * NOTIFICATION_REFILL_MS));
        return;
      }
      this.tokens -= 1;
      const item = this.pending[0]!;
      const reasonHash = createHash("sha256").update(item.reason).digest("hex").slice(0, 12);
      try {
        const result = await send({
          title: item.title,
          body: item.body,
          key: `task:${item.taskId}:${item.state}:${reasonHash}`,
          open: { type: "screen", screenId: TASKS_SCREEN_ID, params: { id: item.taskId } },
        });
        if (result.status === "rate_limited") {
          this.tokens = 0;
          this.drainLater(NOTIFICATION_REFILL_MS);
          return;
        }
      } catch (error) {
        item.attempts += 1;
        console.warn(`[firstmate] could not send the notification for task ${item.taskId}:`, error);
        if (item.attempts < MAX_SEND_ATTEMPTS) {
          this.drainLater(NOTIFICATION_REFILL_MS);
          return;
        }
      }
      this.pending = this.pending.filter((queued) => queued !== item);
    }
  }

  private drainLater(delay: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.drain().catch((error: unknown) => {
        console.warn("[firstmate] could not send waiting task notifications:", error);
      });
    }, delay);
    this.timer.unref?.();
  }
}
