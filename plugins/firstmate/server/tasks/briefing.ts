/**
 * The brief of a task filed with a written request: before its agent starts, a one-shot
 * `firstmate.role=task-briefer` agent plans it, and the plan is kept with the captain's words in
 * `prepared-brief.md`. (A task opened from Add a task has its agent do the same itself:
 * `templates/parts/task-first-briefing.md`.)
 *
 * The task waits in `starting` while the helper runs, outside the task lock. Its history says a
 * briefing was started, so after a plugin restart the sweep asks again. A helper that fails, times
 * out or says nothing is recorded and the agent starts with the captain's words alone.
 */
import { randomUUID } from "node:crypto";
import { readFile, readdir, rm, rmdir } from "node:fs/promises";
import { dirname, join, sep } from "node:path";

import { CREW_LABELS, type FirstmateConfig } from "../../shared/fleet";
import type { TaskListItem } from "../../shared/tasks";
import { resolveDesksRoot, resolveHome } from "../config";
import { paseoHome } from "../data-dir";
import { closingText, listAgents } from "../fleet";
import type { PaseoApi } from "../host-types";
import { TEMPLATES, message } from "../templates";
import { assertNoAncestorInstructionFiles } from "./ancestors";
import { briefingState, logBriefing, readPreparedBrief, writePreparedBrief } from "./briefing-records";
import {
  ensureDeskWorkspace,
  launchStartingTaskUnlocked,
  readTaskView,
  refreshIndexBestEffort,
  stopTaskTurn,
  truncateError,
  withTaskLock,
  type BriefingJob,
  type LaunchHooks,
} from "./launch";
import { resolveBrieferModel } from "./model";
import { defaultDeleteAgent } from "./title";

export const DEFAULT_BRIEFER_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_REQUEST_CHARS = 20_000;
const BRIEFERS_FOLDER = ".briefers";

/** The helper's reply from its first section on, or null when it is not a brief. */
export function parseBriefingPlan(raw: string): string | null {
  const text = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  if (!/^##\s+Definition of done\b/im.test(text)) return null;
  const start = text.search(/^##\s/m);
  return text.slice(start).trim();
}

export interface TaskBrieferOptions {
  timeoutMs?: number;
}

export class TaskBriefer {
  private readonly timeoutMs: number;
  private readonly jobs = new Map<string, Promise<void>>();
  private readonly activeAgentIds = new Set<string>();
  private orphanCleanupDone: Promise<void> | null = null;
  private stopped = false;

  constructor(options: TaskBrieferOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_BRIEFER_TIMEOUT_MS;
  }

  /** Briefs the task and then starts it. Asking again while that is under way does nothing. */
  request(job: BriefingJob): void {
    const key = `${job.tasksRoot}\n${job.id}`;
    if (this.stopped || this.jobs.has(key)) return;
    this.orphanCleanupDone ??= this.cleanupOrphans(job).catch((error: unknown) => {
      console.warn("[firstmate] orphan briefing helper cleanup failed:", error);
    });
    const running = this.run(job)
      .catch((error: unknown) => {
        // The task is still `starting`; the next sweep asks again.
        console.warn(`[firstmate] could not brief task ${job.id}:`, error);
      })
      .finally(() => this.jobs.delete(key));
    this.jobs.set(key, running);
  }

  /** Takes up a briefing a restart cut short. */
  async resume(job: BriefingJob): Promise<void> {
    const { task, activity } = await readTaskView(job.tasksRoot, job.id, {}, true);
    if (waiting(task) && briefingState(activity) !== "none") this.request(job);
  }

  async waitForIdle(): Promise<void> {
    while (this.jobs.size > 0) await Promise.all(this.jobs.values());
  }

  stop(): void {
    this.stopped = true;
  }

  private async run(job: BriefingJob): Promise<void> {
    await this.orphanCleanupDone;
    const { tasksRoot, id, paseo, readConfig, hooks } = job;
    const { task, activity } = await readTaskView(tasksRoot, id, {}, true);
    if (this.stopped || !waiting(task)) return;

    if (briefingState(activity) !== "settled" && (await readPreparedBrief(task.folder)) === null) {
      const request = (await readFile(join(task.folder, "brief.md"), "utf8")).trim();
      let plan: string | null = null;
      let failure = "The briefing helper returned no brief.";
      try {
        plan = await this.askHelper(job, task, request);
      } catch (error) {
        failure = truncateError(error);
      }
      // A stopped plugin's helper did not fail; the next process asks again.
      if (this.stopped) return;
      const kept = await withTaskLock(tasksRoot, async () => {
        // Read again: the task may have been cancelled or moved while the helper ran.
        const current = (await readTaskView(tasksRoot, id, {})).task;
        if (!waiting(current)) return false;
        if (plan === null) {
          await logBriefing(tasksRoot, id, "failed", failure);
        } else {
          await writePreparedBrief(current.folder, await message(TEMPLATES.taskPreparedBrief, { request, plan }));
          await logBriefing(tasksRoot, id, "prepared");
        }
        return true;
      });
      if (!kept) return;
    }

    await withTaskLock(tasksRoot, async () => {
      if (this.stopped || !waiting((await readTaskView(tasksRoot, id, {})).task)) return;
      await launchStartingTaskUnlocked(paseo, readConfig, tasksRoot, id, hooks);
    });
    await refreshIndexBestEffort(paseo, tasksRoot, hooks.collectRuntime ?? (async () => ({})));
  }

  /** Runs one helper to its reply and deletes it. */
  private async askHelper(job: BriefingJob, task: TaskListItem, request: string): Promise<string | null> {
    const { paseo, readConfig, hooks } = job;
    const config = await readConfig();
    const desksRoot = resolveDesksRoot(config);
    await assertNoAncestorInstructionFiles([job.tasksRoot, desksRoot, paseoHome()], hooks.userHome);
    const model = await resolveBrieferModel(paseo, config);
    const prompt = await message(TEMPLATES.taskBriefing, {
      id: task.id,
      folder: task.folder,
      home: resolveHome(config),
      request: request.length <= MAX_REQUEST_CHARS ? request : `${request.slice(0, MAX_REQUEST_CHARS)}\n…`,
    });

    const deskPath = join(desksRoot, BRIEFERS_FOLDER, randomUUID());
    const agentId = randomUUID();
    this.activeAgentIds.add(agentId);
    let workspaceId: string | null = null;
    let created = false;
    let finished = false;
    try {
      const workspace = await ensureDeskWorkspace(
        paseo,
        readConfig,
        desksRoot,
        deskPath,
        `Brief ${task.id}`,
        null,
        hooks,
      );
      workspaceId = workspace.id;
      await workspace.agents.create({
        agentId,
        title: `Brief ${task.id}`,
        labels: { [CREW_LABELS.role]: CREW_LABELS.taskBrieferRole, [CREW_LABELS.task]: task.id },
        prompt,
        config: {
          provider: model.selection,
          ...(model.modeId === "" ? {} : { modeId: model.modeId }),
          ...(model.thinkingOptionId === "" ? {} : { thinkingOptionId: model.thinkingOptionId }),
          ...(model.options === undefined ? {} : { options: model.options }),
        },
      });
      created = true;

      const ref = paseo.agents.ref(agentId);
      const result = await ref.waitForFinish(this.timeoutMs);
      if (result.status !== "idle") {
        throw new Error(
          result.status === "timeout"
            ? "The briefing helper did not finish in time."
            : result.status === "permission"
              ? "The briefing helper stopped on a permission request."
              : `The briefing helper failed${result.error ? `: ${result.error}` : "."}`,
        );
      }
      finished = true;
      let reply = result.lastMessage ?? "";
      // The last message alone may be the tail of a reply that came in pieces.
      if (parseBriefingPlan(reply) === null) {
        const page = await ref.timeline.refetch({ direction: "tail", limit: 20 });
        reply = closingText(page.entries.map((entry) => entry.item)) ?? "";
      }
      return parseBriefingPlan(reply);
    } finally {
      // A stopping plugin leaves its helper for the next process to clear away.
      if (!this.stopped) {
        if (created) {
          if (!finished) await stopTaskTurn(agentId, hooks).catch(() => undefined);
          await (hooks.deleteAgent ?? defaultDeleteAgent)(paseo, agentId).catch(() => undefined);
        }
        if (workspaceId !== null) await paseo.workspaces.ref(workspaceId).archive().catch(() => undefined);
        await removeScratchDesk(deskPath);
      }
      this.activeAgentIds.delete(agentId);
    }
  }

  /** Helpers an earlier process of the plugin left behind. Those a task agent made are its own. */
  private async cleanupOrphans(job: BriefingJob): Promise<void> {
    const { paseo, hooks } = job;
    const briefers = join(resolveDesksRoot(await job.readConfig()), BRIEFERS_FOLDER);
    // Listed before this process creates any helper, so none of these is a live job's.
    const stale = await readdir(briefers).catch(() => [] as string[]);
    const agents = await listAgents(paseo, {
      labels: { [CREW_LABELS.role]: CREW_LABELS.taskBrieferRole },
    });
    for (const agent of agents) {
      if (this.activeAgentIds.has(agent.id) || !agent.cwd.startsWith(`${briefers}${sep}`)) continue;
      await stopTaskTurn(agent.id, hooks).catch(() => undefined);
      await (hooks.deleteAgent ?? defaultDeleteAgent)(paseo, agent.id).catch(() => undefined);
      if (agent.workspaceId) await paseo.workspaces.ref(agent.workspaceId).archive().catch(() => undefined);
    }
    for (const name of stale) await removeScratchDesk(join(briefers, name));
  }
}

/** Whether a task is still waiting to be started. */
function waiting(task: TaskListItem): boolean {
  return task.lifecycle === "starting" && task.error === null && task.awaitingBrief !== true;
}

async function removeScratchDesk(deskPath: string): Promise<void> {
  if (!deskPath.includes(`${sep}${BRIEFERS_FOLDER}${sep}`)) return;
  await rm(deskPath, { recursive: true, force: true }).catch(() => undefined);
  await rmdir(dirname(deskPath)).catch(() => undefined);
}
