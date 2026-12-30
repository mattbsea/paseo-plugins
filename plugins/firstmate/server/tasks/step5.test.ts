import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CREW_LABELS, FirstmateConfigSchema } from "../../shared/fleet";
import { CaptainSteers, exitCrew, interruptCrew, relaunchCrew, steerCrew } from "../crew";
import { ReportCache, loadFleet } from "../fleet";
import type { PaseoAgent, PaseoApi, TimelineEntry } from "../host-types";
import { TEMPLATES, readTemplate } from "../templates";
import { TaskActivityTracker, registerTaskActivityHooks } from "./activity";
import { runFmTasks } from "./command";
import { initTasksStore, loadTaskDetail, mergeTaskWorkers, readTaskProducedFile } from "./service";

let tempDir = "";
let homeDir = "";
let tasksRoot = "";

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "firstmate-step5-"));
  homeDir = join(tempDir, "home");
  tasksRoot = join(tempDir, "tasks");
  await mkdir(join(homeDir, "data"), { recursive: true });
});

afterEach(async () => {
  vi.useRealTimers();
  await rm(tempDir, { recursive: true, force: true });
});

function makeAgent(overrides: Partial<PaseoAgent> = {}): PaseoAgent {
  return {
    id: "agent-default",
    workspaceId: "wks-1",
    title: "Worker",
    provider: "claude",
    model: "claude-sonnet-4-5",
    status: "idle",
    cwd: "/worktrees/garden",
    pendingPermissions: [],
    requiresAttention: false,
    lastError: null,
    updatedAt: "2026-12-30T14:00:00Z",
    archivedAt: null,
    labels: {},
    ...overrides,
  } as unknown as PaseoAgent;
}

function makeFakePaseo(agents: readonly PaseoAgent[], timelines: ReadonlyMap<string, TimelineEntry[]> = new Map()) {
  const listCalls: Array<Record<string, unknown>> = [];
  const paseo = {
    config: {
      async get() {
        return { config: { mcp: { injectIntoAgents: true } } };
      },
    },
    agents: {
      async list(options: { filter?: { labels?: Record<string, string>; includeArchived?: boolean } } = {}) {
        listCalls.push(options);
        const wanted = Object.entries(options.filter?.labels ?? {});
        const includeArchived = options.filter?.includeArchived === true;
        const entries = agents
          .filter((agent) => includeArchived || agent.archivedAt === null || agent.archivedAt === undefined)
          .filter((agent) => wanted.every(([k, v]) => agent.labels[k] === v))
          .map((agent) => ({ agent }));
        return { entries, pageInfo: { nextCursor: null, hasMore: false } };
      },
      ref(id: string) {
        return {
          async refresh() {
            const found = agents.find((agent) => agent.id === id);
            if (!found) throw new Error(`Agent not found: ${id}`);
            return { agent: found };
          },
          async send() {},
          async archive() {},
          timeline: {
            async refetch(opts?: { direction?: string }) {
              const items = timelines.get(id) ?? [];
              return { entries: opts?.direction === "after" ? items.slice(0, 3) : items };
            },
          },
        };
      },
    },
  } as unknown as PaseoApi;
  return { paseo, listCalls };
}

describe("labels, task charter, and board/relay isolation", () => {
  it("exposes taskRole and taskCrewRole on CREW_LABELS and aligns task-charter.md", async () => {
    expect(CREW_LABELS.taskRole).toBe("task");
    expect(CREW_LABELS.taskCrewRole).toBe("task-crew");
    const charter = await readTemplate(TEMPLATES.taskCharter);
    expect(charter).toContain("firstmate.role=task-crew");
    expect(charter).toContain("firstmate.task={{id}}");
    expect(charter).toContain("firstmate.project");
    expect(charter).toContain("task/{{id}}");
    expect(charter).toContain("task/{{id}}-2");
    expect(charter).toContain("subscribe: true");
    expect(charter).not.toContain("notifyOnFinish");
    expect(charter).toContain("repo-files/<repo>/");
    expect(charter).toContain("repos/.locks/<repo>");
    expect(charter).toContain("backups/<repo>.bundle");
  });

  it("keeps loadFleet and crew actions strictly isolated from task and task-crew agents", async () => {
    await writeFile(
      join(homeDir, "data", "backlog.md"),
      "## In flight\n- [ ] shared-id - Backlog item (project: demo) (kind: ship)\n",
      "utf8",
    );
    await writeFile(join(homeDir, "AGENTS.md"), "# Charter\n", "utf8");

    const crewAgent = makeAgent({
      id: "crew-1",
      title: "Real crewmate",
      labels: { [CREW_LABELS.role]: CREW_LABELS.crewRole, [CREW_LABELS.task]: "other-crew" },
    });
    const taskAgent = makeAgent({
      id: "task-1",
      title: "Task agent",
      labels: { [CREW_LABELS.role]: CREW_LABELS.taskRole, [CREW_LABELS.task]: "shared-id" },
    });
    const taskCrewAgent = makeAgent({
      id: "task-crew-1",
      title: "Task worker",
      labels: {
        [CREW_LABELS.role]: CREW_LABELS.taskCrewRole,
        [CREW_LABELS.task]: "shared-id",
        [CREW_LABELS.project]: "demo",
      },
    });
    const { paseo } = makeFakePaseo([crewAgent, taskAgent, taskCrewAgent]);
    const config = FirstmateConfigSchema.parse({ home: homeDir });

    const fleet = await loadFleet(paseo, config, new ReportCache());
    const agentIds = fleet.cards.map((card) => card.agent?.id).filter(Boolean);
    expect(agentIds).toEqual(["crew-1"]);
    const sharedCard = fleet.cards.find((card) => card.taskId === "shared-id");
    expect(sharedCard?.agent).toBeNull();

    const steers = new CaptainSteers();
    await expect(steerCrew(paseo, steers, "task-1", "hi")).rejects.toThrow(/not one of the crew/i);
    await expect(steerCrew(paseo, steers, "task-crew-1", "hi")).rejects.toThrow(/not one of the crew/i);
    expect(steers.has("task-1")).toBe(false);
    expect(steers.has("task-crew-1")).toBe(false);
    await expect(interruptCrew(paseo, "task-crew-1")).rejects.toThrow(/not one of the crew/i);
    await expect(exitCrew(paseo, "task-1")).rejects.toThrow(/not one of the crew/i);
    await expect(relaunchCrew(paseo, "task-crew-1", "again")).rejects.toThrow(/not one of the crew/i);
  });
});

describe("TaskDetail workers merging and read-only previews", () => {
  async function setupTask() {
    await initTasksStore(tasksRoot);
    const briefFile = join(tempDir, "brief.md");
    await writeFile(briefFile, "Check the irrigation timer.", "utf8");
    const created = await runFmTasks(tasksRoot, [
      "task",
      "create",
      "--channel",
      "general",
      "--title",
      "Check timer",
      "--brief-file",
      briefFile,
    ]);
    const id = (created.task as { id: string }).id;
    const folder = created.folder as string;
    await runFmTasks(tasksRoot, ["task", "opened", id]);
    return { id, folder };
  }

  it("merges live and archived task-crew agents with workers/<name>/ folders and reads closing reports", async () => {
    const { id, folder } = await setupTask();
    const workersDir = join(folder, "workers");
    await mkdir(join(workersDir, "timer-check"), { recursive: true });
    await writeFile(join(workersDir, "timer-check", "brief.md"), "# Timer check\nInspect outlet 2 relays.", "utf8");
    await writeFile(
      join(workersDir, "timer-check", "report.md"),
      "Checked outlet 2.\n\ndone: Timer checked on outlet 2\n",
      "utf8",
    );
    await mkdir(join(workersDir, "folder-only"), { recursive: true });
    await writeFile(join(workersDir, "folder-only", "brief.md"), "# Folder only\nOld brief.", "utf8");
    await writeFile(join(workersDir, "folder-only", "report.md"), "blocked: Waiting on wiring diagram\n", "utf8");
    await mkdir(join(workersDir, "empty-dir"), { recursive: true });

    const liveMerged = makeAgent({
      id: "w-live",
      title: "timer-check: inspect relays",
      status: "idle",
      updatedAt: "2026-12-30T14:05:00Z",
      labels: {
        [CREW_LABELS.role]: CREW_LABELS.taskCrewRole,
        [CREW_LABELS.task]: id,
        [CREW_LABELS.project]: "garden-controller",
      },
    });
    const archivedOnly = makeAgent({
      id: "w-arch",
      title: "Archived probe",
      status: "closed",
      archivedAt: "2026-12-30T14:01:00Z",
      updatedAt: "2026-12-30T14:01:00Z",
      labels: {
        [CREW_LABELS.role]: CREW_LABELS.taskCrewRole,
        [CREW_LABELS.task]: id,
        [CREW_LABELS.project]: "garden-controller",
      },
    });
    const otherTaskWorker = makeAgent({
      id: "w-other",
      title: "Other task worker",
      labels: {
        [CREW_LABELS.role]: CREW_LABELS.taskCrewRole,
        [CREW_LABELS.task]: "someone-else-z9y8",
      },
    });

    const timelines = new Map<string, TimelineEntry[]>([
      [
        "w-live",
        [
          {
            seqStart: 1,
            seqEnd: 1,
            item: { type: "assistant_message", text: "All good.\n\ndone: Live agent closing line" },
          } as unknown as TimelineEntry,
        ],
      ],
      [
        "w-arch",
        [
          {
            seqStart: 1,
            seqEnd: 1,
            item: { type: "assistant_message", text: "resolved: Earlier probe finished" },
          } as unknown as TimelineEntry,
        ],
      ],
    ]);

    const { paseo, listCalls } = makeFakePaseo([liveMerged, archivedOnly, otherTaskWorker], timelines);
    const detail = await loadTaskDetail(tasksRoot, id, {}, paseo, new ReportCache());

    expect(listCalls[0]?.filter).toEqual({
      labels: { [CREW_LABELS.role]: CREW_LABELS.taskCrewRole, [CREW_LABELS.task]: id },
      includeArchived: true,
    });
    expect(detail.workers.map((w) => w.name)).toEqual(["timer-check", "folder-only", "Archived probe"]);

    const merged = detail.workers.find((w) => w.name === "timer-check")!;
    expect(merged).toMatchObject({
      agentId: "w-live",
      project: "garden-controller",
      status: "idle",
      archived: false,
      report: { state: "done", text: "Live agent closing line" },
      hasBrief: true,
      briefPath: "workers/timer-check/brief.md",
      hasReport: true,
      reportPath: "workers/timer-check/report.md",
    });

    const archived = detail.workers.find((w) => w.name === "Archived probe")!;
    expect(archived).toMatchObject({
      agentId: "w-arch",
      archived: true,
      report: { state: "resolved", text: "Earlier probe finished" },
      hasBrief: false,
      hasReport: false,
    });

    const folderOnly = detail.workers.find((w) => w.name === "folder-only")!;
    expect(folderOnly).toMatchObject({
      agentId: null,
      project: null,
      status: null,
      report: { state: "blocked", text: "Waiting on wiring diagram" },
      hasBrief: true,
      briefPath: "workers/folder-only/brief.md",
      hasReport: true,
      reportPath: "workers/folder-only/report.md",
    });

    // Confirm read-only preview works for brief.md and report.md.
    const brief = await readTaskProducedFile(tasksRoot, id, "workers/timer-check/brief.md");
    expect(brief.path).toBe("workers/timer-check/brief.md");
    expect(brief.content).toContain("Inspect outlet 2 relays.");

    const report = await readTaskProducedFile(tasksRoot, id, "workers/timer-check/report.md");
    expect(report.path).toBe("workers/timer-check/report.md");
    expect(report.content).toContain("done: Timer checked on outlet 2");
  });

  it("refuses symlinks, traversal, and non-brief/report paths under workers/", async () => {
    const { id, folder } = await setupTask();
    const workersDir = join(folder, "workers");
    await mkdir(join(workersDir, "ok"), { recursive: true });
    await writeFile(join(workersDir, "ok", "other.txt"), "nope", "utf8");
    const secret = join(tempDir, "secret.md");
    await writeFile(secret, "secret contents", "utf8");
    await symlink(secret, join(workersDir, "ok", "report.md"));
    const outsideDir = join(tempDir, "outside-worker");
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, "brief.md"), "escaped dir", "utf8");
    await symlink(outsideDir, join(workersDir, "linkdir"));

    await expect(readTaskProducedFile(tasksRoot, id, "workers/ok/other.txt")).rejects.toThrow(/only workers/i);
    await expect(readTaskProducedFile(tasksRoot, id, "workers/brief.md")).rejects.toThrow(/only workers/i);
    await expect(readTaskProducedFile(tasksRoot, id, "workers/a/b/brief.md")).rejects.toThrow(/only workers/i);
    await expect(readTaskProducedFile(tasksRoot, id, "workers/../task.json")).rejects.toThrow(/only workers|outside/i);
    await expect(readTaskProducedFile(tasksRoot, id, "workers/ok/report.md")).rejects.toThrow(/symlink/i);
    await expect(readTaskProducedFile(tasksRoot, id, "workers/linkdir/brief.md")).rejects.toThrow(/symlink/i);

    // Replace workers/ itself with a symlink and verify refusal.
    await rm(workersDir, { recursive: true, force: true });
    await symlink(outsideDir, workersDir);
    await expect(readTaskProducedFile(tasksRoot, id, "workers/ok/brief.md")).rejects.toThrow(/symlink/i);
  });

  it("merges unambiguous single agent + folder and prefers explicit firstmate.worker label", () => {
    const result = mergeTaskWorkers(
      [
        {
          agent: makeAgent({
            id: "a1",
            title: "Unrelated title",
            labels: { [CREW_LABELS.role]: CREW_LABELS.taskCrewRole, "firstmate.worker": "alpha" },
          }),
          report: null,
          initialPrompt: null,
        },
        {
          agent: makeAgent({ id: "a2", title: "Completely different" }),
          report: null,
          initialPrompt: null,
        },
      ],
      [
        {
          name: "alpha",
          hasBrief: true,
          briefPath: "workers/alpha/brief.md",
          hasReport: false,
          reportPath: null,
          modifiedMs: 100,
          briefText: null,
          reportSummary: null,
        },
        {
          name: "beta",
          hasBrief: true,
          briefPath: "workers/beta/brief.md",
          hasReport: false,
          reportPath: null,
          modifiedMs: 200,
          briefText: null,
          reportSummary: null,
        },
      ],
    );
    const byId = new Map(result.map((w) => [w.agentId, w.name]));
    expect(byId.get("a1")).toBe("alpha");
    expect(byId.get("a2")).toBe("beta");
  });
});

describe("registerTaskActivityHooks queue drainage for task-crew", () => {
  it("triggers drainQueue immediately and on follow-up timers when a task-crew worker settles", async () => {
    vi.useFakeTimers();
    type HookFn = (event: Record<string, unknown>, ctx: { paseo: PaseoApi }) => Promise<void>;
    const hooks = new Map<string, HookFn>();
    const server = {
      addHook(name: string, fn: HookFn) {
        hooks.set(name, fn);
        return () => hooks.delete(name);
      },
    };
    const tracker = new TaskActivityTracker();
    tracker.rememberAgent("w-1", { [CREW_LABELS.role]: CREW_LABELS.taskCrewRole, [CREW_LABELS.task]: "t-1" });
    const drain = vi.fn(async () => []);
    const { paseo } = makeFakePaseo([]);

    const cleanup = registerTaskActivityHooks(
      server as never,
      async () => FirstmateConfigSchema.parse({ home: homeDir, tasksDir: tasksRoot }),
      tracker,
      drain,
    );

    await hooks.get("agent.turn.after")!(
      { agent: { id: "w-1" }, turnId: "turn-1", outcome: { kind: "completed" } },
      { paseo },
    );
    expect(drain).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(250);
    expect(drain).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1250);
    expect(drain).toHaveBeenCalledTimes(3);

    cleanup();
    // Make sure cleanup clears any later timers cleanly.
    await hooks.get("agent.close.after")?.({ agent: { id: "w-1" } }, { paseo });
    expect(drain).toHaveBeenCalledTimes(3);
  });
});
