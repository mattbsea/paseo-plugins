/**
 * Records task user messages, settled turn closing text, and latest to-do lists
 * into `activity.jsonl` via `fm-tasks task log` (design §5.4), and triggers
 * FIFO queue drainage whenever a task or task-crew agent becomes idle or exits.
 */
import type { PluginLifecycleRegistration } from "@getpaseo/plugin/server";

import { CREW_LABELS, WATCH_MESSAGE_ID_PREFIX, type FirstmateConfig } from "../../shared/fleet";
import { resolveTasksRoot } from "../config";
import { closingText } from "../fleet";
import type { PaseoApi, TimelineEntry, TimelineItem } from "../host-types";
import { runFmTasks } from "./command";
import { INITIAL_PROMPT_ID_PREFIX, LIFECYCLE_PROMPT_ID_PREFIX } from "./launch";
import { TASKS_REQUEST_MESSAGE_ID_PREFIX } from "./requests";
import { NUDGE_MESSAGE_ID_PREFIX } from "./stall";

const MAX_LOG_TEXT_CHARS = 4000;
const MAX_TRACKED_MESSAGES = 5000;
const MAX_TURN_LOOKBACK_PAGES = 6;

interface AgentTag {
  role: string;
  taskId: string;
}

function clipText(text: string): string {
  const trimmed = text.trim();
  return trimmed.length <= MAX_LOG_TEXT_CHARS ? trimmed : `${trimmed.slice(0, MAX_LOG_TEXT_CHARS - 1)}…`;
}

export function isInjectedMessage(text: string, clientMessageId?: string): boolean {
  if (
    typeof clientMessageId === "string" &&
    (clientMessageId.startsWith(WATCH_MESSAGE_ID_PREFIX) ||
      clientMessageId.startsWith(TASKS_REQUEST_MESSAGE_ID_PREFIX) ||
      clientMessageId.startsWith(NUDGE_MESSAGE_ID_PREFIX) ||
      clientMessageId.startsWith(LIFECYCLE_PROMPT_ID_PREFIX))
  ) {
    return true;
  }
  const trimmed = text.trim();
  return (
    trimmed.startsWith("<paseo-system>") ||
    trimmed.startsWith("<firstmate-board>") ||
    trimmed.startsWith("<firstmate-tasks-request>") ||
    trimmed.startsWith("<firstmate-tasks-nudge>") ||
    /^<firstmate-watch(-dropped)?[\s>/]/.test(trimmed)
  );
}

export function turnEntriesFor(entries: readonly TimelineEntry[], turnId: string | null): TimelineEntry[] {
  const tags = entries.flatMap((entry) => (entry.turnId === undefined ? [] : [entry.turnId]));
  if (turnId === null || tags.length === 0) return [...entries];
  if (!tags.includes(turnId)) return [];
  if (new Set(tags).size === 1) return [...entries];
  return entries.filter((entry) => entry.turnId === turnId);
}

export async function readTaskTurnEntries(
  paseo: PaseoApi,
  agentId: string,
  turnId: string | null,
): Promise<TimelineEntry[]> {
  const timeline = paseo.agents.ref(agentId).timeline;
  let page = await timeline.refetch({
    direction: "tail",
    limit: 1,
    projection: "projected",
    wholeTurns: true,
  });
  const initialTags = page.entries.flatMap((entry) => (entry.turnId === undefined ? [] : [entry.turnId]));
  if (turnId === null || initialTags.length === 0) {
    return turnEntriesFor(page.entries, turnId);
  }

  const chunks: TimelineEntry[][] = [];
  let found = false;
  let expectedEpoch: string | null = typeof page.epoch === "string" ? page.epoch : null;
  let prevCursorSeq: number | null = null;

  for (let lookback = 0; ; lookback += 1) {
    if (typeof page.epoch === "string") {
      if (expectedEpoch === null) expectedEpoch = page.epoch;
      else if (page.epoch !== expectedEpoch) break;
    }

    const pageTags = page.entries.flatMap((entry) => (entry.turnId === undefined ? [] : [entry.turnId]));
    const matched = pageTags.length === 0 ? [] : turnEntriesFor(page.entries, turnId);
    if (matched.length > 0) {
      chunks.unshift(matched);
      found = true;
      if (pageTags[0] !== turnId) break;
    } else if (found) {
      break;
    }

    if (lookback >= MAX_TURN_LOOKBACK_PAGES) break;
    if (page.hasOlder !== true || page.startCursor === null || page.startCursor === undefined) break;
    if (
      expectedEpoch !== null &&
      typeof page.startCursor.epoch === "string" &&
      page.startCursor.epoch !== expectedEpoch
    ) {
      break;
    }
    if (prevCursorSeq !== null && page.startCursor.seq >= prevCursorSeq) break;

    const cursor = page.startCursor;
    prevCursorSeq = cursor.seq;
    page = await timeline.refetch({
      direction: "before",
      cursor,
      limit: 1,
      projection: "projected",
      wholeTurns: true,
    });
  }

  return chunks.flat();
}

function latestTodoSteps(
  items: readonly TimelineItem[],
): Array<{ text: string; status: "pending" | "in_progress" | "completed"; detail: null }> | undefined {
  let latest: Extract<TimelineItem, { type: "todo" }> | null = null;
  for (const item of items) {
    if (item.type === "todo") latest = item;
  }
  if (latest === null) return undefined;
  return latest.items.map((todo) => ({
    text: todo.text,
    status: todo.status ?? (todo.completed ? "completed" : "pending"),
    detail: null,
  }));
}

export class TaskActivityTracker {
  private readonly agentTags = new Map<string, AgentTag>();
  private readonly loggedMessages = new Set<string>();

  /** `onUserMessage` hears of each message the captain wrote to a task in its chat. */
  constructor(private readonly onUserMessage: (taskId: string) => Promise<void> = async () => {}) {}

  rememberAgent(agentId: string, labels: Readonly<Record<string, string>>): void {
    const role = labels[CREW_LABELS.role];
    const taskId = labels[CREW_LABELS.task];
    if (typeof role === "string" && typeof taskId === "string" && taskId.trim() !== "") {
      this.agentTags.set(agentId, { role, taskId: taskId.trim() });
    }
  }

  markMessageLogged(agentId: string, messageId: string): void {
    this.addLoggedKey(`${agentId}:id:${messageId}`);
  }

  private hasLogged(agentId: string, messageId: string | undefined, seqStart: number): boolean {
    if (messageId !== undefined && this.loggedMessages.has(`${agentId}:id:${messageId}`)) return true;
    return this.loggedMessages.has(`${agentId}:seq:${seqStart}`);
  }

  private addLogged(agentId: string, messageId: string | undefined, seqStart: number): void {
    if (messageId !== undefined) this.addLoggedKey(`${agentId}:id:${messageId}`);
    this.addLoggedKey(`${agentId}:seq:${seqStart}`);
  }

  private addLoggedKey(key: string): void {
    if (this.loggedMessages.size >= MAX_TRACKED_MESSAGES) {
      const oldest = this.loggedMessages.values().next().value;
      if (oldest !== undefined) this.loggedMessages.delete(oldest);
    }
    this.loggedMessages.add(key);
  }

  async resolveTag(paseo: PaseoApi, agentId: string): Promise<AgentTag | null> {
    const cached = this.agentTags.get(agentId);
    if (cached !== undefined) return cached;
    try {
      const refreshed = await paseo.agents.ref(agentId).refresh();
      const agent = refreshed?.agent ?? null;
      if (agent === null) return null;
      this.rememberAgent(agent.id, agent.labels);
      return this.agentTags.get(agent.id) ?? null;
    } catch {
      return null;
    }
  }

  async recordTurnAfter(input: {
    paseo: PaseoApi;
    tasksRoot: string;
    agentId: string;
    turnId: string | null;
    outcome: { kind: "completed" } | { kind: "failed"; error: { message: string } } | { kind: "canceled"; reason: string };
    onCapacityChanged?: () => void;
    readTurn?: (paseo: PaseoApi, agentId: string, turnId: string | null) => Promise<TimelineEntry[]>;
  }): Promise<void> {
    const tag = await this.resolveTag(input.paseo, input.agentId);
    if (tag === null) return;
    if (tag.role !== CREW_LABELS.taskRole && tag.role !== CREW_LABELS.taskCrewRole) return;

    if (tag.role === CREW_LABELS.taskRole && input.outcome.kind !== "canceled") {
      try {
        const readTurn = input.readTurn ?? readTaskTurnEntries;
        const entries = await readTurn(input.paseo, input.agentId, input.turnId);
        const initialId = `${INITIAL_PROMPT_ID_PREFIX}${tag.taskId}`;

        for (const entry of entries) {
          const item = entry.item;
          if (item.type !== "user_message") continue;
          const clientMessageId = item.clientMessageId;
          if (clientMessageId === initialId) continue;
          if (isInjectedMessage(item.text, clientMessageId)) continue;
          if (this.hasLogged(input.agentId, clientMessageId, entry.seqStart)) continue;
          const text = item.text.trim();
          if (text === "") continue;
          this.addLogged(input.agentId, clientMessageId, entry.seqStart);
          await this.onUserMessage(tag.taskId);
          await runFmTasks(input.tasksRoot, ["task", "log", tag.taskId, "--type", "message", "--data", "-"], {
            stdin: JSON.stringify({
              text: clipText(text),
              seq: entry.seqStart,
              ...(clientMessageId === undefined ? {} : { messageId: clientMessageId }),
            }),
          });
        }

        const items = entries.map((entry) => entry.item);
        const closing = closingText(items);
        const steps = latestTodoSteps(items);
        if (input.outcome.kind === "failed") {
          const failText = clipText(input.outcome.error.message || closing || "Turn failed.");
          await runFmTasks(input.tasksRoot, ["task", "log", tag.taskId, "--type", "turn", "--data", "-"], {
            stdin: JSON.stringify({
              outcome: "failed",
              text: failText,
              ...(steps === undefined ? {} : { steps }),
            }),
          });
        } else if (closing !== null || steps !== undefined) {
          await runFmTasks(input.tasksRoot, ["task", "log", tag.taskId, "--type", "turn", "--data", "-"], {
            stdin: JSON.stringify({
              text: clipText(closing ?? "Updated steps."),
              ...(steps === undefined ? {} : { steps }),
            }),
          });
        }

        await this.syncModelIfChanged(input.paseo, input.tasksRoot, input.agentId, tag.taskId);
      } catch (error) {
        console.error(`[firstmate] could not log turn for task ${tag.taskId}:`, error);
      }
    }

    input.onCapacityChanged?.();
  }

  private async syncModelIfChanged(
    paseo: PaseoApi,
    tasksRoot: string,
    agentId: string,
    taskId: string,
  ): Promise<void> {
    const refreshed = await paseo.agents.ref(agentId).refresh().catch(() => null);
    const live = refreshed?.agent ?? null;
    if (live === null) return;
    const shown = await runFmTasks(tasksRoot, ["task", "show", taskId]).catch(() => null);
    const task = typeof shown?.task === "object" && shown.task !== null ? (shown.task as Record<string, unknown>) : null;
    if (task === null) return;
    if (task.lifecycle !== "open" && task.lifecycle !== "paused" && task.lifecycle !== "starting") return;
    if (task.provider === live.provider && (task.model ?? null) === (live.model ?? null)) return;
    const args = ["task", "record-agent", taskId, "--provider", live.provider];
    if (live.model) args.push("--model", live.model);
    if (live.currentModeId) args.push("--mode-id", live.currentModeId);
    await runFmTasks(tasksRoot, args);
  }
}

const DRAIN_FOLLOW_UP_DELAYS_MS = [250, 1500] as const;

export function registerTaskActivityHooks(
  server: PluginLifecycleRegistration,
  readConfig: () => Promise<FirstmateConfig>,
  tracker: TaskActivityTracker,
  drainQueue: (paseo: PaseoApi) => Promise<unknown>,
): () => void {
  const pendingTimers = new Set<NodeJS.Timeout>();
  let stopped = false;

  const runDrain = (paseo: PaseoApi) => {
    if (stopped) return;
    void drainQueue(paseo).catch((error: unknown) => {
      console.warn("[firstmate] queue drain failed:", error);
    });
  };

  const triggerDrain = (paseo: PaseoApi) => {
    runDrain(paseo);
    // Paseo emits agent.turn.after slightly before flipping agent.status to "idle".
    // Follow up shortly so queued tasks start promptly once the last worker settles.
    for (const delayMs of DRAIN_FOLLOW_UP_DELAYS_MS) {
      const timer = setTimeout(() => {
        pendingTimers.delete(timer);
        runDrain(paseo);
      }, delayMs);
      timer.unref?.();
      pendingTimers.add(timer);
    }
  };

  const offTurnAfter = server.addHook("agent.turn.after", async (event, { paseo }) => {
    const tasksRoot = resolveTasksRoot(await readConfig());
    await tracker.recordTurnAfter({
      paseo,
      tasksRoot,
      agentId: event.agent.id,
      turnId: event.turnId,
      outcome: event.outcome,
      onCapacityChanged: () => triggerDrain(paseo),
    });
  });

  const offClose = server.addHook("agent.close.after", async (event, { paseo }) => {
    const tag = await tracker.resolveTag(paseo, event.agent.id);
    if (tag === null || tag.role === CREW_LABELS.taskRole || tag.role === CREW_LABELS.taskCrewRole) {
      triggerDrain(paseo);
    }
  });

  const offArchive = server.addHook("agent.archive.after", async (event, { paseo }) => {
    const tag = await tracker.resolveTag(paseo, event.agent.id);
    if (tag === null || tag.role === CREW_LABELS.taskRole || tag.role === CREW_LABELS.taskCrewRole) {
      triggerDrain(paseo);
    }
  });

  return () => {
    stopped = true;
    for (const timer of pendingTimers) clearTimeout(timer);
    pendingTimers.clear();
    offTurnAfter();
    offClose();
    offArchive();
  };
}
