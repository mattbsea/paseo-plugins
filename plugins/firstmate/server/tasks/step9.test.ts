/**
 * Step 9: moving a task between channels, against real `fm-tasks` and a stand-in for Paseo.
 * The command owns the folder, the backup, and the rollback. These tests only sequence it.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CREW_LABELS, FirstmateConfigSchema, type FirstmateConfig } from "../../shared/fleet";
import type { TaskListItem } from "../../shared/tasks";
import type { PaseoAgent, PaseoApi } from "../host-types";
import { runFmTasks } from "./command";
import { createTaskAndLaunch, type LaunchHooks } from "./launch";
import { beginTaskMove, moveTask, recoverMoves, type MoveHooks, type MoveOutcome } from "./move";
import { buildTaskRuntime } from "./service";

vi.setConfig({ testTimeout: 60_000 });

let tempRoot = "";
let homeDir = "";
let tasksRoot = "";
let desksRoot = "";
const prevPaseoHome = process.env.PASEO_HOME;

beforeEach(async () => {
  tempRoot = await realpath(await mkdtemp(join(tmpdir(), "fm-step9-")));
  homeDir = join(tempRoot, "home");
  tasksRoot = join(tempRoot, "tasks");
  desksRoot = join(tempRoot, "desks");
  process.env.PASEO_HOME = join(tempRoot, "paseo");
  await import("node:fs/promises").then((fs) => fs.mkdir(process.env.PASEO_HOME!, { recursive: true }));
  await runFmTasks(tasksRoot, ["init"]);
});

afterEach(async () => {
  if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = prevPaseoHome;
  if (tempRoot !== "") execFileSync("chmod", ["-R", "u+w", tempRoot]);
  await rm(tempRoot, { recursive: true, force: true });
});

function makeConfig(overrides: Partial<FirstmateConfig> = {}): FirstmateConfig {
  return FirstmateConfigSchema.parse({
    home: homeDir,
    tasksDir: tasksRoot,
    tasksProvider: "claude/claude-sonnet-4-5",
    ...overrides,
  });
}

interface FakeWorkspace {
  id: string;
  workspaceDirectory: string;
  archived: boolean;
}

function fakeWorld(overrides: Partial<FirstmateConfig> = {}) {
  let config = makeConfig(overrides);
  const agents = new Map<string, PaseoAgent>();
  const workspaces = new Map<string, FakeWorkspace>();
  const sent: Array<{ agentId: string; text: string; messageId: string }> = [];
  const stopped: string[] = [];
  let sequence = 0;

  const addAgent = (id: string, input: Partial<PaseoAgent> = {}) => {
    agents.set(id, {
      id,
      title: id,
      provider: "claude",
      model: "claude-sonnet-4-5",
      status: "idle",
      cwd: tempRoot,
      currentModeId: null,
      pendingPermissions: [],
      archivedAt: null,
      labels: {},
      ...input,
    } as unknown as PaseoAgent);
  };

  const workspaceRef = (id: string) => ({
    id,
    projectId: "prj_tasks",
    get directory() {
      return workspaces.get(id)?.workspaceDirectory ?? null;
    },
    async refresh() {
      const found = workspaces.get(id);
      return found && !found.archived ? { ...found, archivedAt: null } : null;
    },
    async archive() {
      const found = workspaces.get(id);
      if (found) found.archived = true;
      return { archivedAt: "2026-12-30T15:00:00Z", error: null };
    },
    agents: {
      async create(input: Record<string, unknown>) {
        const agentId = input.agentId as string;
        addAgent(agentId, {
          workspaceId: id,
          cwd: workspaces.get(id)!.workspaceDirectory,
          labels: (input.labels ?? {}) as Record<string, string>,
          title: input.title as string,
          status: "idle",
        });
        return { id: agentId };
      },
    },
  });

  const paseo = {
    projects: { list: async () => ({ projects: [] }) },
    workspaces: {
      ref: workspaceRef,
      async list() {
        return { entries: [], pageInfo: { nextCursor: null, hasMore: false } };
      },
      async create(input: { source: { path: string } }) {
        const id = `wks-${++sequence}`;
        workspaces.set(id, { id, workspaceDirectory: input.source.path, archived: false });
        return workspaceRef(id);
      },
    },
    agents: {
      async list(input?: { filter?: { labels?: Record<string, string> } }) {
        const wanted = Object.entries(input?.filter?.labels ?? {});
        const entries = [...agents.values()]
          .filter((agent) => wanted.every(([key, value]) => agent.labels[key] === value))
          .map((agent) => ({ agent }));
        return { entries, pageInfo: { nextCursor: null } };
      },
      ref(agentId: string) {
        return {
          async refresh() {
            const agent = agents.get(agentId);
            if (!agent) throw new Error(`Agent not found: ${agentId}`);
            return { agent, project: null };
          },
          async send(text: string, options?: { messageId?: string }) {
            sent.push({ agentId, text, messageId: options?.messageId ?? "" });
          },
          async archive() {
            const agent = agents.get(agentId) as { archivedAt: string | null; status: string };
            agent.archivedAt = "2026-12-30T15:00:00Z";
            agent.status = "closed";
            return { archivedAt: agent.archivedAt };
          },
          async waitForFinish() {
            return { status: "idle" as const };
          },
        };
      },
    },
    providers: {
      listModes: async () => ({ modes: [] }),
      listModels: async () => ({ models: [{ id: "claude-sonnet-4-5", label: "Sonnet" }] }),
    },
  } as unknown as PaseoApi;

  const hooks: MoveHooks = {
    createProjectDir: async () => "prj_tasks",
    renameProjectDir: async () => {},
    userHome: tempRoot,
    quietSettleMs: 0,
    quietGraceMs: 0,
    collectRuntime: async () => {
      const live = [...agents.values()].filter((agent) => agent.archivedAt === null);
      return buildTaskRuntime(
        live.filter((agent) => agent.labels[CREW_LABELS.role] === CREW_LABELS.taskRole),
        live.filter((agent) => agent.labels[CREW_LABELS.role] === CREW_LABELS.taskCrewRole),
      );
    },
    stopAgent: async (agentId) => {
      stopped.push(agentId);
      const agent = agents.get(agentId) as { status: string } | undefined;
      if (agent) agent.status = "idle";
    },
  };

  const readConfig = async () => config;

  return {
    paseo,
    agents,
    sent,
    stopped,
    hooks,
    readConfig,
    addAgent,
    async task(title = "Fix the tap", later = false) {
      return createTaskAndLaunch(
        paseo,
        readConfig,
        tasksRoot,
        { brief: `${title}.`, title, channel: "general", from: "screen", later },
        hooks as LaunchHooks,
      );
    },
  };
}

async function garden(): Promise<void> {
  await runFmTasks(tasksRoot, ["channel", "create", "Garden"]);
}

const textOf = async (path: string) => readFile(path, "utf8");
const taskJson = async (task: TaskListItem) => textOf(join(task.folder, "task.json"));

describe("a move that completes", () => {
  it("moves an open task, keeps its agent and desk, and reports what it could not judge", async () => {
    const world = fakeWorld({ mateAgentId: "mate-1" });
    world.addAgent("mate-1", { labels: { [CREW_LABELS.role]: CREW_LABELS.mateRole } });
    await garden();
    const task = await world.task();
    const agentId = task.agentId;
    expect(agentId).not.toBeNull();
    const oldFolder = task.folder;
    await writeFile(join(oldFolder, "summary.md"), `See ${oldFolder} for the plan.\n`);
    await writeFile(join(tasksRoot, "general", `${task.id}-note.md`), "left beside the folder\n");
    await writeFile(join(tasksRoot, "general", "notes.md"), `Remember ${task.id}.\n`);
    const sibling = await world.task("A neighbor");
    await writeFile(join(sibling.folder, "summary.md"), `Shares a decision with ${task.id}.\n`);

    const outcome = await moveTask(world.paseo, world.readConfig, tasksRoot, task.id, "garden", world.hooks);

    expect(outcome.result).toBe("moved");
    expect(outcome.task.lifecycle).toBe("open");
    expect(outcome.task.channel).toBe("garden");
    expect(outcome.task.id).toBe(task.id);
    expect(outcome.task.agentId).toBe(agentId);
    expect(outcome.task.error).toBeNull();
    expect(existsSync(oldFolder)).toBe(false);
    expect(existsSync(join(tasksRoot, "garden", task.id, "summary.md"))).toBe(true);
    expect(existsSync(join(tasksRoot, "garden", task.id, "files", "brought", `${task.id}-note.md`))).toBe(true);
    expect(existsSync(join(tasksRoot, ".moves", `${task.id}.json`))).toBe(false);
    const summary = await textOf(join(tasksRoot, "garden", task.id, "summary.md"));
    expect(summary).not.toContain(oldFolder);
    expect(summary).toContain(join(tasksRoot, "garden", task.id));
    const here = JSON.parse(await textOf(join(desksRoot, task.id, "here.json"))) as { channel: string; folder: string };
    expect(here.channel).toBe("garden");
    expect(here.folder).toBe(join(tasksRoot, "garden", task.id));
    expect(world.agents.get(agentId!)?.archivedAt).toBeNull();
    const movers = [...world.agents.values()].filter((agent) => agent.labels[CREW_LABELS.role] === CREW_LABELS.taskMoverRole);
    expect(movers).toHaveLength(1);
    expect(movers[0]?.archivedAt).not.toBeNull();
    expect(movers[0]?.labels[CREW_LABELS.task]).toBe(task.id);
    expect(world.stopped).toContain(movers[0]?.id);
    expect(world.stopped).not.toContain(agentId);
    expect(existsSync(join(desksRoot, ".movers"))).toBe(false);
    const toAgent = world.sent.filter((message) => message.agentId === agentId).map((message) => message.text);
    expect(toAgent.some((text) => text.includes("Finish this turn"))).toBe(true);
    expect(toAgent.some((text) => text.includes("now in `#garden`"))).toBe(true);
    const note = world.sent.find((message) => message.agentId === "mate-1");
    expect(note?.text).toContain("firstmate-tasks-move");
    expect(note?.text).toContain("Could not judge");
    expect(note?.text).toContain("notes.md");
    expect(outcome.unjudged.some((line) => line.includes("notes.md"))).toBe(true);
    expect(outcome.unjudged.some((line) => line.includes(sibling.id))).toBe(true);
    expect(await textOf(join(tasksRoot, "general", "log.md"))).toContain(`moved to garden`);
    expect(await textOf(join(tasksRoot, "garden", "log.md"))).toContain(`moved in from general`);
  });

  it("returns while the task is moving, then finishes", async () => {
    const world = fakeWorld();
    await garden();
    const task = await world.task("Later", true);
    expect(task.lifecycle).toBe("queued");
    let settled!: (outcome: MoveOutcome) => void;
    const done = new Promise<MoveOutcome>((resolve) => {
      settled = resolve;
    });
    const hooks: MoveHooks = { ...world.hooks, onSettled: (outcome) => settled(outcome) };
    const accepted = await beginTaskMove(world.paseo, world.readConfig, tasksRoot, task.id, "garden", hooks);
    expect(accepted.accepted).toBe(true);
    expect(accepted.task.lifecycle).toBe("moving");
    const outcome = await done;
    expect(outcome.result).toBe("moved");
    expect(outcome.task.lifecycle).toBe("queued");
    expect(world.sent.some((message) => message.text.includes("Finish this turn"))).toBe(false);
    expect(world.sent.some((message) => message.text.includes("now in"))).toBe(false);
  });

  it("leaves a paused task paused and a done task done, without quieting or resuming", async () => {
    const world = fakeWorld();
    await garden();
    const paused = await world.task("Hold");
    await runFmTasks(tasksRoot, ["task", "pause", paused.id]);
    const pausedOutcome = await moveTask(world.paseo, world.readConfig, tasksRoot, paused.id, "garden", world.hooks);
    expect(pausedOutcome.task.lifecycle).toBe("paused");
    expect(pausedOutcome.task.channel).toBe("garden");
    expect(world.sent.some((message) => message.text.includes("Finish this turn"))).toBe(false);

    const doneTask = await world.task("Finished");
    await runFmTasks(tasksRoot, ["task", "done", doneTask.id, "--home", homeDir, "--agents-idle"]);
    const doneOutcome = await moveTask(world.paseo, world.readConfig, tasksRoot, doneTask.id, "garden", world.hooks);
    expect(doneOutcome.task.lifecycle).toBe("done");
    expect(doneOutcome.task.channel).toBe("garden");
    expect(world.sent.filter((message) => message.agentId === doneTask.agentId)).toHaveLength(0);
  });
});

describe("failures before the folder is copied change nothing", () => {
  it("refuses a bad destination and a second move", async () => {
    const world = fakeWorld();
    await garden();
    const task = await world.task();
    const before = await taskJson(task);

    await expect(moveTask(world.paseo, world.readConfig, tasksRoot, task.id, "general", world.hooks)).rejects.toThrow(
      /already in/,
    );
    await runFmTasks(tasksRoot, ["channel", "archive", "garden"]);
    await expect(moveTask(world.paseo, world.readConfig, tasksRoot, task.id, "garden", world.hooks)).rejects.toThrow(
      /archived/,
    );
    await expect(moveTask(world.paseo, world.readConfig, tasksRoot, task.id, "nowhere", world.hooks)).rejects.toThrow(
      /no channel/,
    );
    expect(await taskJson(task)).toBe(before);
    expect(existsSync(join(tasksRoot, ".moves", `${task.id}.json`))).toBe(false);

    await runFmTasks(tasksRoot, ["channel", "unarchive", "garden"]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const atApply = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const first = moveTask(world.paseo, world.readConfig, tasksRoot, task.id, "garden", {
      ...world.hooks,
      beforeApply: async () => {
        entered();
        await gate;
      },
    });
    await atApply;
    await expect(moveTask(world.paseo, world.readConfig, tasksRoot, task.id, "garden", world.hooks)).rejects.toThrow(
      /already being moved/,
    );
    release();
    expect((await first).result).toBe("moved");
  });

  it("refuses a task that is still starting, and a journal that cannot be written", async () => {
    const world = fakeWorld();
    await garden();
    const brief = join(tempRoot, "brief.md");
    await writeFile(brief, "Do the thing.\n");
    const created = await runFmTasks(
      tasksRoot,
      ["task", "create", "--channel", "general", "--title", "Starting", "--brief-file", brief, "--from", "screen", "--limit", "3", "--runtime", "-"],
      { stdin: "{}" },
    );
    const starting = created.task as { id: string; lifecycle: string };
    expect(starting.lifecycle).toBe("starting");
    await expect(moveTask(world.paseo, world.readConfig, tasksRoot, starting.id, "garden", world.hooks)).rejects.toThrow(
      /still starting/,
    );

    const task = await world.task();
    const before = await taskJson(task);
    await writeFile(join(tasksRoot, ".moves"), "not a directory\n");
    await expect(moveTask(world.paseo, world.readConfig, tasksRoot, task.id, "garden", world.hooks)).rejects.toThrow();
    expect(await taskJson(task)).toBe(before);
  });

  it("puts the lifecycle back when the agent cannot be quieted", async () => {
    const world = fakeWorld();
    await garden();
    const missing = await world.task("Nobody");
    world.agents.delete(missing.agentId!);
    const quieted = await moveTask(world.paseo, world.readConfig, tasksRoot, missing.id, "garden", world.hooks);
    expect(quieted.result).toBe("rolled-back");
    expect(quieted.task.lifecycle).toBe("open");
    expect(quieted.task.channel).toBe("general");
    expect(quieted.task.error).toMatch(/not running/);
    expect(existsSync(missing.folder)).toBe(true);
    expect(existsSync(join(tasksRoot, "garden", missing.id))).toBe(false);
    expect(world.sent).toHaveLength(0);

    const busy = await world.task("Busy");
    (world.agents.get(busy.agentId!) as { status: string }).status = "running";
    const timed = await moveTask(world.paseo, world.readConfig, tasksRoot, busy.id, "garden", {
      ...world.hooks,
      quietTimeoutMs: 40,
    });
    expect(timed.result).toBe("rolled-back");
    expect(timed.task.lifecycle).toBe("open");
    expect(timed.task.error).toMatch(/did not go idle/);
    expect(existsSync(busy.folder)).toBe(true);
    expect(world.sent.some((message) => message.text.includes("was cancelled"))).toBe(true);
  });

  it("puts the lifecycle back when the backup cannot be written", async () => {
    const world = fakeWorld();
    await garden();
    const task = await world.task();
    execFileSync("mkfifo", [join(task.folder, "pipe")]);
    const outcome = await moveTask(world.paseo, world.readConfig, tasksRoot, task.id, "garden", world.hooks);
    expect(outcome.result).toBe("rolled-back");
    expect(outcome.task.lifecycle).toBe("open");
    expect(outcome.task.channel).toBe("general");
    expect(outcome.task.error).toMatch(/backup could not be written/);
    expect(existsSync(join(task.folder, "pipe"))).toBe(true);
    expect(existsSync(join(tasksRoot, "garden", task.id))).toBe(false);
    expect(existsSync(join(tasksRoot, ".moves", `${task.id}.json`))).toBe(false);
  });
});

describe("failures while applying, fixing, or verifying roll back", () => {
  it("rolls back when the folder cannot be renamed", async () => {
    const world = fakeWorld();
    await garden();
    const task = await world.task();
    const outcome = await moveTask(world.paseo, world.readConfig, tasksRoot, task.id, "garden", {
      ...world.hooks,
      beforeApply: async ({ tasksRoot: root, id, to }) => {
        await writeFile(join(root, to, id), "not a folder\n");
      },
    });
    expect(outcome.result).toBe("rolled-back");
    expect(outcome.task.lifecycle).toBe("open");
    expect(outcome.task.channel).toBe("general");
    expect(existsSync(task.folder)).toBe(true);
    expect(existsSync(join(tasksRoot, "garden", task.id))).toBe(false);
    expect(world.sent.some((message) => message.agentId === task.agentId && message.text.includes("was cancelled"))).toBe(
      true,
    );
  });

  it("rolls back when a path cannot be rewritten", async () => {
    const world = fakeWorld();
    await garden();
    const task = await world.task();
    const outcome = await moveTask(world.paseo, world.readConfig, tasksRoot, task.id, "garden", {
      ...world.hooks,
      beforeFix: async ({ folder, tasksRoot: root, id, from }) => {
        const locked = join(folder, "files", "locked");
        await import("node:fs/promises").then((fs) => fs.mkdir(locked, { recursive: true }));
        await writeFile(join(locked, "note.txt"), `${join(root, from, id)}\n`);
        await chmod(locked, 0o555);
      },
    });
    expect(outcome.result).toBe("rolled-back");
    expect(outcome.task.lifecycle).toBe("open");
    expect(outcome.task.channel).toBe("general");
    expect(existsSync(join(tasksRoot, "general", task.id))).toBe(true);
    expect(existsSync(join(tasksRoot, "garden", task.id))).toBe(false);
    expect(outcome.task.error).toMatch(/rolled back|could not be rewritten/);
  });

  it("rolls back when the check does not pass", async () => {
    const world = fakeWorld();
    await garden();
    const task = await world.task();
    const outcome = await moveTask(world.paseo, world.readConfig, tasksRoot, task.id, "garden", {
      ...world.hooks,
      beforeVerify: async ({ folder, tasksRoot: root, id, from }) => {
        const files = join(folder, "files");
        await import("node:fs/promises").then((fs) => fs.mkdir(files, { recursive: true }));
        await writeFile(join(files, "oops.md"), `still ${join(root, from, id)}\n`);
      },
    });
    expect(outcome.result).toBe("rolled-back");
    expect(outcome.task.lifecycle).toBe("open");
    expect(outcome.task.channel).toBe("general");
    expect(existsSync(join(tasksRoot, "general", task.id, "files", "oops.md"))).toBe(false);
    expect(existsSync(join(tasksRoot, "garden", task.id))).toBe(false);
    expect(world.sent.some((message) => message.text.includes("was cancelled"))).toBe(true);
  });
});

describe("restart mid-move", () => {
  it("commits a move that already checks out and rolls back one that does not", async () => {
    const world = fakeWorld();
    await garden();
    const good = await world.task("Good");
    const runtime = JSON.stringify({ [good.id]: { agent: "idle", workersRunning: 0 } });
    await runFmTasks(tasksRoot, ["move", "start", good.id, "--to", "garden"]);
    await runFmTasks(tasksRoot, ["move", "backup", good.id, "--quiet", "--runtime", "-"], { stdin: runtime });
    await runFmTasks(tasksRoot, ["move", "apply", good.id]);
    await runFmTasks(tasksRoot, ["move", "fix", good.id]);

    const bad = await world.task("Bad");
    await runFmTasks(tasksRoot, ["move", "start", bad.id, "--to", "garden"]);
    await runFmTasks(tasksRoot, ["move", "backup", bad.id, "--quiet", "--runtime", "-"], {
      stdin: JSON.stringify({ [bad.id]: { agent: "idle", workersRunning: 0 } }),
    });

    world.addAgent("mover-left", {
      labels: { [CREW_LABELS.role]: CREW_LABELS.taskMoverRole, [CREW_LABELS.task]: good.id },
      status: "running",
    });

    await recoverMoves(world.paseo, world.readConfig, tasksRoot, world.hooks);

    expect(world.agents.get("mover-left")?.archivedAt).not.toBeNull();
    expect(existsSync(join(tasksRoot, "general", good.id))).toBe(false);
    expect(existsSync(join(tasksRoot, "garden", good.id))).toBe(true);
    expect(existsSync(join(tasksRoot, "general", bad.id))).toBe(true);
    expect(existsSync(join(tasksRoot, "garden", bad.id))).toBe(false);
    const goodNow = JSON.parse(await textOf(join(tasksRoot, "garden", good.id, "task.json"))) as {
      lifecycle: string;
      channel: string;
    };
    expect(goodNow).toMatchObject({ lifecycle: "open", channel: "garden" });
    const here = JSON.parse(await textOf(join(desksRoot, good.id, "here.json"))) as { channel: string };
    expect(here.channel).toBe("garden");
    const badNow = JSON.parse(await textOf(join(tasksRoot, "general", bad.id, "task.json"))) as {
      lifecycle: string;
      error: string;
    };
    expect(badNow.lifecycle).toBe("open");
    expect(badNow.error).toMatch(/interrupted/);
    expect(existsSync(join(tasksRoot, ".moves", `${good.id}.json`))).toBe(false);
    expect(existsSync(join(tasksRoot, ".moves", `${bad.id}.json`))).toBe(false);
    const resumed = world.sent.filter((message) => message.agentId === good.agentId).map((message) => message.text);
    expect(resumed.some((text) => text.includes("now in `#garden`"))).toBe(true);
    const cancelled = world.sent.filter((message) => message.agentId === bad.agentId).map((message) => message.text);
    expect(cancelled.some((text) => text.includes("was cancelled"))).toBe(true);
  });
});

describe("what is left behind", () => {
  it("lists the mover's desk entries after a move", async () => {
    const world = fakeWorld();
    await garden();
    const task = await world.task("Quiet");
    const outcome = await moveTask(world.paseo, world.readConfig, tasksRoot, task.id, "garden", world.hooks);
    expect(outcome.result).toBe("moved");
    const movers = await readdir(desksRoot);
    expect(movers).toContain(task.id);
    expect(movers).not.toContain(".movers");
  });
});
