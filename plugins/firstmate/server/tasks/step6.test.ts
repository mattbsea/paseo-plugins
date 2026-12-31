/**
 * Step 6: Pause, Resume, Done, Cancel, Reopen, Delete and Restart agent, against real `fm-tasks`
 * and real git repositories, with a stand-in for the parts of Paseo they call.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CREW_LABELS, FirstmateConfigSchema, type FirstmateConfig } from "../../shared/fleet";
import type { TaskListItem } from "../../shared/tasks";
import type { PaseoAgent, PaseoApi } from "../host-types";
import { runFmTasks } from "./command";
import {
  LIFECYCLE_PROMPT_ID_PREFIX,
  createTaskAndLaunch,
  drainTaskQueue,
  readTaskView,
  restartTaskAgent,
  type LaunchHooks,
} from "./launch";
import { cancelTask, deleteTask, finishTask, pauseTask, remainingWork, reopenTask, resumeTask } from "./lifecycle";
import { buildTaskRuntime } from "./service";

// Each test drives several real git and fm-tasks processes.
vi.setConfig({ testTimeout: 60_000 });

let tempRoot = "";
let homeDir = "";
let tasksRoot = "";
let desksRoot = "";
let origin = "";
let clone = "";
const prevPaseoHome = process.env.PASEO_HOME;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

beforeEach(async () => {
  tempRoot = await realpath(await mkdtemp(join(tmpdir(), "fm-step6-")));
  homeDir = join(tempRoot, "home");
  tasksRoot = join(tempRoot, "tasks");
  desksRoot = join(tempRoot, "desks");
  process.env.PASEO_HOME = join(tempRoot, "paseo");
  await mkdir(join(homeDir, "repos"), { recursive: true });
  await mkdir(process.env.PASEO_HOME, { recursive: true });

  origin = join(tempRoot, "origin.git");
  git(tempRoot, "init", "-q", "--bare", "-b", "main", origin);
  clone = join(homeDir, "repos", "app");
  git(tempRoot, "clone", "-q", origin, clone);
  await writeFile(join(clone, "README.md"), "app\n");
  git(clone, "add", ".");
  git(clone, "commit", "-q", "-m", "first");
  git(clone, "push", "-q", "origin", "HEAD:main");
  git(clone, "remote", "set-head", "origin", "main");
});

afterEach(async () => {
  if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = prevPaseoHome;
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
  workspaceKind: "directory" | "worktree";
  archived: boolean;
}

function fakeWorld(overrides: Partial<FirstmateConfig> = {}) {
  let config = makeConfig(overrides);
  const agents = new Map<string, PaseoAgent>();
  const workspaces = new Map<string, FakeWorkspace>();
  const sent: Array<{ agentId: string; text: string; messageId: string }> = [];
  const prompts = new Map<string, string>();
  const stopped: string[] = [];
  const state = {
    archiveError: null as string | null,
    inspectWarnings: [] as Array<{ code: string; message: string }>,
  };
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
      if (state.archiveError !== null) return { archivedAt: null, error: state.archiveError };
      if (found) {
        found.archived = true;
        // As Paseo does for a worktree it manages: a plain, unforced `git worktree remove`.
        if (found.workspaceKind === "worktree") git(clone, "worktree", "remove", found.workspaceDirectory);
      }
      return { archivedAt: "2026-12-30T15:00:00Z", error: null };
    },
    agents: {
      async create(input: Record<string, unknown>) {
        const agentId = input.agentId as string;
        addAgent(agentId, {
          workspaceId: id,
          cwd: workspaces.get(id)!.workspaceDirectory,
          labels: input.labels as Record<string, string>,
          title: input.title as string,
        });
        prompts.set(agentId, input.prompt as string);
        return { id: agentId };
      },
    },
  });

  const paseo = {
    projects: { list: async () => ({ projects: [] }) },
    workspaces: {
      ref: workspaceRef,
      async list() {
        const entries = [...workspaces.values()].filter((entry) => !entry.archived);
        return { entries, pageInfo: { nextCursor: null, hasMore: false } };
      },
      async create(input: { source: { path: string } }) {
        const id = `wks-${++sequence}`;
        workspaces.set(id, { id, workspaceDirectory: input.source.path, workspaceKind: "directory", archived: false });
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
            return { status: "idle" };
          },
          timeline: {
            refetch: async () => ({ entries: [{ item: { type: "user_message" } }] }),
          },
        };
      },
    },
    providers: {
      listModes: async () => ({ modes: [] }),
      listModels: async () => ({ models: [{ id: "claude-sonnet-4-5", label: "Sonnet" }] }),
    },
  } as unknown as PaseoApi;

  const hooks: LaunchHooks = {
    createProjectDir: async () => "prj_tasks",
    renameProjectDir: async () => {},
    userHome: tempRoot,
    collectRuntime: async () => {
      const live = [...agents.values()].filter((agent) => agent.archivedAt === null);
      return buildTaskRuntime(
        live.filter((agent) => agent.labels[CREW_LABELS.role] === CREW_LABELS.taskRole),
        live.filter((agent) => agent.labels[CREW_LABELS.role] === CREW_LABELS.taskCrewRole),
      );
    },
    stopAgent: async (agentId) => {
      stopped.push(agentId);
      const agent = agents.get(agentId) as { status: string };
      agent.status = "idle";
    },
    inspectArchive: async (workspaceIds) =>
      workspaceIds.map((workspaceId) => ({ workspaceId, warnings: state.inspectWarnings, error: null })),
  };

  const readConfig = async () => config;
  const args = [paseo, readConfig, tasksRoot] as const;

  return {
    paseo,
    agents,
    workspaces,
    sent,
    prompts,
    stopped,
    state,
    hooks,
    readConfig,
    args,
    setConfig(next: Partial<FirstmateConfig>) {
      config = makeConfig(next);
    },
    async newTask(title = "Fix the login") {
      const task = await createTaskAndLaunch(paseo, readConfig, tasksRoot, { brief: `${title}.`, title, channel: "general", from: "screen", later: false }, hooks);
      expect(task.lifecycle).toBe("open");
      return task;
    },
    /** A worker as the task agent starts one: its own worktree of the clone, on `task/<id>`. */
    addWorker(task: TaskListItem, suffix = "") {
      const name = `${task.id}${suffix}`;
      const worktree = join(tempRoot, "worktrees", name);
      git(clone, "worktree", "add", "-q", "-b", `task/${name}`, worktree, "origin/main");
      const workspaceId = `wks-${name}`;
      workspaces.set(workspaceId, { id: workspaceId, workspaceDirectory: worktree, workspaceKind: "worktree", archived: false });
      const agentId = `worker-${name}`;
      addAgent(agentId, {
        workspaceId,
        cwd: worktree,
        title: `worker ${name}`,
        labels: { [CREW_LABELS.role]: CREW_LABELS.taskCrewRole, [CREW_LABELS.task]: task.id },
      });
      return { agentId, workspaceId, worktree, branch: `task/${name}` };
    },
  };
}

async function commit(worktree: string, file: string) {
  await writeFile(join(worktree, file), "work\n");
  git(worktree, "add", file);
  git(worktree, "commit", "-q", "-m", `add ${file}`);
}

/** Merges a branch on the remote, as a pull request merge would; the clone has not fetched it. */
function mergeOnOrigin(branch: string) {
  const other = join(tempRoot, `merger-${branch.replaceAll("/", "-")}`);
  git(tempRoot, "clone", "-q", origin, other);
  git(other, "fetch", "-q", clone, branch);
  git(other, "merge", "-q", "--no-ff", "-m", "merge", "FETCH_HEAD");
  git(other, "push", "-q", "origin", "main");
}

const view = async (id: string) => (await readTaskView(tasksRoot, id, {})).task;
const branchExists = (branch: string) => git(clone, "branch", "--list", branch) !== "";
const isLive = (agent: PaseoAgent | undefined) => agent?.archivedAt === null;

describe("Pause and Resume", () => {
  it("interrupts the task agent and running workers, then tells the agent", async () => {
    const world = fakeWorld();
    const task = await world.newTask();
    const worker = world.addWorker(task);
    (world.agents.get(worker.agentId) as { status: string }).status = "running";
    (world.agents.get(task.agentId!) as { status: string }).status = "running";

    const paused = await pauseTask(...world.args, task.id, world.hooks);
    expect(paused.task.lifecycle).toBe("paused");
    expect(paused.warnings).toEqual([]);
    expect(world.stopped).toEqual([task.agentId, worker.agentId]);
    expect(world.sent).toHaveLength(1);
    expect(world.sent[0]!.agentId).toBe(task.agentId);
    expect(world.sent[0]!.text).toContain("paused this task");
    expect(world.sent[0]!.messageId.startsWith(LIFECYCLE_PROMPT_ID_PREFIX)).toBe(true);
    expect(existsSync(worker.worktree)).toBe(true);

    const resumed = await resumeTask(...world.args, task.id, world.hooks);
    expect(resumed.task.lifecycle).toBe("open");
    expect(world.sent.at(-1)!.text).toContain("resumed this task");
    expect((await view(task.id)).agentId).toBe(task.agentId);
  });

  it("queues a Resume over the limit and tells the same agent when it starts", async () => {
    const world = fakeWorld({ tasksLimit: 1 });
    const first = await world.newTask("First");
    await pauseTask(...world.args, first.id, world.hooks);
    const second = await world.newTask("Second");
    (world.agents.get(second.agentId!) as { status: string }).status = "running";

    const queued = await resumeTask(...world.args, first.id, world.hooks);
    expect(queued.task.lifecycle).toBe("queued");

    (world.agents.get(second.agentId!) as { status: string }).status = "idle";
    expect(await drainTaskQueue(...world.args, world.hooks)).toEqual([first.id]);
    expect((await view(first.id)).lifecycle).toBe("open");
    expect((await view(first.id)).agentId).toBe(first.agentId);
    expect(world.sent.at(-1)).toMatchObject({ agentId: first.agentId });
    expect(world.sent.at(-1)!.text).toContain("resumed this task");
  });

  it("launches a replacement when a paused task has lost its agent", async () => {
    const world = fakeWorld();
    const task = await world.newTask();
    await pauseTask(...world.args, task.id, world.hooks);
    world.agents.delete(task.agentId!);

    const resumed = await resumeTask(...world.args, task.id, world.hooks);
    expect(resumed.task.lifecycle).toBe("open");
    const after = await view(task.id);
    expect(after.agentId).not.toBe(task.agentId);
    expect(after.pastAgentIds).toContain(task.agentId);
    expect(world.prompts.get(after.agentId!)).toContain("You are taking over task");
  });
});

describe("Done", () => {
  it("is refused over uncommitted changes, touching nothing and asking the agent nothing", async () => {
    const world = fakeWorld();
    const task = await world.newTask();
    const worker = world.addWorker(task);
    await writeFile(join(worker.worktree, "draft.txt"), "not committed\n");

    const result = await finishTask(...world.args, task.id, world.hooks);
    expect(result.done).toBe(false);
    expect(result.blocking.join("\n")).toContain("uncommitted changes: draft.txt");
    expect(result.task.lifecycle).toBe("open");
    expect(existsSync(worker.worktree)).toBe(true);
    expect(existsSync(join(desksRoot, task.id))).toBe(true);
    expect(isLive(world.agents.get(worker.agentId))).toBe(true);
    expect(isLive(world.agents.get(task.agentId!))).toBe(true);
    expect(world.sent).toEqual([]);
  });

  it("lists every unlanded branch and dirty worktree at once", async () => {
    const world = fakeWorld();
    const task = await world.newTask();
    const first = world.addWorker(task);
    const second = world.addWorker(task, "-2");
    await commit(first.worktree, "a.txt");
    await writeFile(join(second.worktree, "b.txt"), "dirty\n");

    const result = await finishTask(...world.args, task.id, world.hooks);
    expect(result.done).toBe(false);
    const lines = result.blocking.join("\n");
    expect(lines).toContain(`app ${first.branch}: 1 unlanded commits`);
    expect(lines).toContain(`${second.worktree}: uncommitted changes: b.txt`);
    expect(isLive(world.agents.get(first.agentId))).toBe(true);
  });

  it("is refused by Paseo's own archive check and by a worker still working", async () => {
    const world = fakeWorld();
    const task = await world.newTask();
    const worker = world.addWorker(task);
    world.state.inspectWarnings = [{ code: "plugin.check", message: "a build is running" }];
    const warned = await finishTask(...world.args, task.id, world.hooks);
    expect(warned.blocking).toEqual([`${worker.worktree}: a build is running`]);

    world.state.inspectWarnings = [];
    (world.agents.get(worker.agentId) as { status: string }).status = "running";
    const busy = await finishTask(...world.args, task.id, world.hooks);
    expect(busy.blocking).toEqual([`worker worker ${task.id}: still working`]);
    expect(existsSync(worker.worktree)).toBe(true);
  });

  it("stays open when Paseo refuses to archive a worktree workspace", async () => {
    const world = fakeWorld();
    const task = await world.newTask();
    const worker = world.addWorker(task);
    world.state.archiveError = "the workspace has warnings";

    const result = await finishTask(...world.args, task.id, world.hooks);
    expect(result.done).toBe(false);
    expect(result.blocking.join("\n")).toContain("the workspace has warnings");
    expect((await view(task.id)).lifecycle).toBe("open");
    expect(existsSync(worker.worktree)).toBe(true);
    expect(isLive(world.agents.get(task.agentId!))).toBe(true);
  });

  it("closes a landed task: worktree and desk removed, agents archived, branch kept", async () => {
    const world = fakeWorld();
    const task = await world.newTask();
    const worker = world.addWorker(task);
    await commit(worker.worktree, "a.txt");
    mergeOnOrigin(worker.branch);

    const result = await finishTask(...world.args, task.id, world.hooks);
    expect(result).toMatchObject({ done: true, blocking: [], warnings: [] });
    expect(result.task.lifecycle).toBe("done");
    expect(world.sent.map((message) => message.text).join()).toContain("pressed Done");
    expect(isLive(world.agents.get(worker.agentId))).toBe(false);
    expect(isLive(world.agents.get(task.agentId!))).toBe(false);
    expect(world.workspaces.get(worker.workspaceId)!.archived).toBe(true);
    expect(existsSync(worker.worktree)).toBe(false);
    expect(existsSync(join(desksRoot, task.id))).toBe(false);
    expect([...world.workspaces.values()].every((workspace) => workspace.archived)).toBe(true);
    expect(branchExists(worker.branch)).toBe(true);
  });
});

describe("Cancel, Reopen and Delete", () => {
  it("removes clean worktrees, keeps and lists dirty ones, and keeps every branch", async () => {
    const world = fakeWorld();
    const task = await world.newTask();
    const clean = world.addWorker(task);
    const dirty = world.addWorker(task, "-2");
    await commit(clean.worktree, "a.txt");
    await writeFile(join(dirty.worktree, "b.txt"), "dirty\n");

    const result = await cancelTask(...world.args, task.id, world.hooks);
    expect(result.task.lifecycle).toBe("cancelled");
    expect(result.kept).toEqual([{ path: dirty.worktree, reasons: ["uncommitted changes: b.txt"] }]);
    expect(existsSync(clean.worktree)).toBe(false);
    expect(existsSync(join(dirty.worktree, "b.txt"))).toBe(true);
    expect(world.workspaces.get(dirty.workspaceId)!.archived).toBe(false);
    expect(branchExists(clean.branch)).toBe(true);
    expect(branchExists(dirty.branch)).toBe(true);
    expect(existsSync(join(desksRoot, task.id))).toBe(false);
    expect([task.agentId!, clean.agentId, dirty.agentId].map((id) => isLive(world.agents.get(id)))).toEqual([
      false,
      false,
      false,
    ]);

    const remaining = await remainingWork(world.paseo, tasksRoot, homeDir, task.id);
    expect(remaining.workers).toEqual([]);
    expect(remaining.worktrees).toEqual([
      { path: dirty.worktree, branch: dirty.branch, reasons: ["uncommitted changes: b.txt"] },
    ]);

    const refused = await deleteTask(...world.args, task.id, world.hooks);
    expect(refused.trashed).toBeNull();
    expect(refused.blocking).toEqual([`${dirty.worktree}: the worktree is still there`]);
    expect(existsSync(task.folder)).toBe(true);

    await rm(join(dirty.worktree, "b.txt"));
    git(clone, "worktree", "remove", dirty.worktree);
    const deleted = await deleteTask(...world.args, task.id, world.hooks);
    expect(deleted.trashed).toContain(join(tasksRoot, ".trash"));
    expect(existsSync(task.folder)).toBe(false);
    expect(existsSync(deleted.trashed!)).toBe(true);
  });

  it("reopens with a new desk and agent, briefed from the task's records", async () => {
    const world = fakeWorld();
    const task = await world.newTask();
    const worker = world.addWorker(task);
    await commit(worker.worktree, "a.txt");
    await cancelTask(...world.args, task.id, world.hooks);
    await writeFile(join(task.folder, "summary.md"), "state: working\nnow: half way through the fix\n");

    const reopened = await reopenTask(...world.args, task.id, world.hooks);
    expect(reopened.task.lifecycle).toBe("open");
    const after = await view(task.id);
    expect(after.agentId).not.toBe(task.agentId);
    expect(after.pastAgentIds).toEqual([task.agentId]);
    expect(after.workspaceId).not.toBe(task.workspaceId);
    expect(existsSync(join(desksRoot, task.id, "here.json"))).toBe(true);
    const prompt = world.prompts.get(after.agentId!)!;
    expect(prompt).toContain("The captain reopened task");
    expect(prompt).toContain("Fix the login.");
    expect(prompt).toContain("half way through the fix");
    expect(prompt).toContain(`branch ${worker.branch} in app: 1 unlanded commits`);
  });

  it("queues a Reopen over the limit and briefs the agent when it starts", async () => {
    const world = fakeWorld({ tasksLimit: 1 });
    const first = await world.newTask("First");
    await cancelTask(...world.args, first.id, world.hooks);
    const second = await world.newTask("Second");
    (world.agents.get(second.agentId!) as { status: string }).status = "running";

    expect((await reopenTask(...world.args, first.id, world.hooks)).task.lifecycle).toBe("queued");
    (world.agents.get(second.agentId!) as { status: string }).status = "idle";
    expect(await drainTaskQueue(...world.args, world.hooks)).toEqual([first.id]);
    expect(world.prompts.get((await view(first.id)).agentId!)).toContain("The captain reopened task");
  });

  it("refuses the buttons that do not fit the task's lifecycle", async () => {
    const world = fakeWorld();
    const task = await world.newTask();
    await expect(resumeTask(...world.args, task.id, world.hooks)).rejects.toThrow("Cannot resume a task that is open");
    await expect(reopenTask(...world.args, task.id, world.hooks)).rejects.toThrow("Cannot reopen a task that is open");
    await expect(deleteTask(...world.args, task.id, world.hooks)).rejects.toThrow(/failed to start/);
    await cancelTask(...world.args, task.id, world.hooks);
    await expect(pauseTask(...world.args, task.id, world.hooks)).rejects.toThrow("Cannot pause a task that is cancelled");
    await expect(finishTask(...world.args, task.id, world.hooks)).rejects.toThrow("Cannot close a task that is cancelled");
    await expect(restartTaskAgent(...world.args, task.id, world.hooks)).rejects.toThrow(/cancelled/);
  });
});

describe("Restart agent", () => {
  it("replaces the agent in the same desk and leaves workers and worktrees alone", async () => {
    const world = fakeWorld();
    const task = await world.newTask();
    const worker = world.addWorker(task);

    const after = await restartTaskAgent(...world.args, task.id, world.hooks);
    expect(after.lifecycle).toBe("open");
    expect(after.agentId).not.toBe(task.agentId);
    expect(after.pastAgentIds).toEqual([task.agentId]);
    expect(after.workspaceId).toBe(task.workspaceId);
    expect(isLive(world.agents.get(task.agentId!))).toBe(false);
    expect(isLive(world.agents.get(worker.agentId))).toBe(true);
    expect(existsSync(worker.worktree)).toBe(true);
    const prompt = world.prompts.get(after.agentId!)!;
    expect(prompt).toContain("You are taking over task");
    expect(prompt).toContain("subscribe_agent");
    expect(prompt).toContain(`firstmate.task=${task.id}`);
    expect(prompt).toContain(worker.worktree);
    const log = await runFmTasks(tasksRoot, ["task", "show", task.id, "--activity"]);
    expect(JSON.stringify(log.task)).toContain('"restart"');
  });

  it("checks external-repo worktrees named in summary.md across Restart agent and Done, and archives stale workspace entries", async () => {
    const extOrigin = join(tempRoot, "ext-origin.git");
    git(tempRoot, "init", "-q", "--bare", "-b", "main", extOrigin);
    const extCheckout = join(tempRoot, "ext");
    git(tempRoot, "clone", "-q", extOrigin, extCheckout);
    await writeFile(join(extCheckout, "README.md"), "ext\n");
    git(extCheckout, "add", ".");
    git(extCheckout, "commit", "-q", "-m", "first");
    git(extCheckout, "push", "-q", "origin", "HEAD:main");
    git(extCheckout, "remote", "set-head", "origin", "main");

    const world = fakeWorld({ useRepoClones: false });
    const task = await world.newTask("External repo fix");
    const branch = `task/${task.id}`;
    const extWt = join(tempRoot, "worktrees", `ext-${task.id}`);
    git(extCheckout, "worktree", "add", "-q", "-b", branch, extWt, "origin/main");
    const extWorkspaceId = `wks-ext-${task.id}`;
    world.workspaces.set(extWorkspaceId, {
      id: extWorkspaceId,
      workspaceDirectory: extWt,
      workspaceKind: "worktree",
      archived: false,
    });
    world.agents.set(`worker-ext-${task.id}`, {
      id: `worker-ext-${task.id}`,
      title: "ext worker",
      provider: "claude",
      model: "claude-sonnet-4-5",
      status: "idle",
      cwd: extWt,
      workspaceId: extWorkspaceId,
      currentModeId: null,
      pendingPermissions: [],
      archivedAt: null,
      labels: { [CREW_LABELS.role]: CREW_LABELS.taskCrewRole, [CREW_LABELS.task]: task.id },
    } as unknown as PaseoAgent);
    await writeFile(join(task.folder, "summary.md"), `state: review\nrepos: ext@${branch}\n`);

    const restarted = await restartTaskAgent(...world.args, task.id, world.hooks);
    expect(world.prompts.get(restarted.agentId!)!).toContain(extWt);

    await commit(extWt, "ext.txt");
    const refused = await finishTask(...world.args, task.id, world.hooks);
    expect(refused.done).toBe(false);
    expect(refused.blocking.join("\n")).toContain(`ext ${branch}: 1 unlanded commits`);
    expect(refused.blocking.join("\n")).not.toContain("no clone to check");

    // Land the external branch and add an orphaned workspace entry whose dir is already gone.
    git(extCheckout, "merge", "-q", "--no-ff", "-m", "merge ext", branch);
    git(extCheckout, "push", "-q", "origin", "main");
    git(extCheckout, "fetch", "-q", "origin");
    const staleWsId = `wks-stale-${task.id}`;
    world.workspaces.set(staleWsId, {
      id: staleWsId,
      workspaceDirectory: join(tempRoot, "worktrees", `${task.id}-99`),
      workspaceKind: "worktree",
      archived: false,
    });
    const origRef = world.paseo.workspaces.ref.bind(world.paseo.workspaces);
    (world.paseo.workspaces as { ref: (id: string) => unknown }).ref = (id: string) => {
      if (id === extWorkspaceId) {
        return {
          ...origRef(id),
          async archive() {
            const found = world.workspaces.get(id)!;
            found.archived = true;
            git(extCheckout, "worktree", "remove", found.workspaceDirectory);
            return { archivedAt: "2026-12-30T15:00:00Z", error: null };
          },
        };
      }
      if (id === staleWsId) {
        return {
          ...origRef(id),
          async archive() {
            world.workspaces.get(id)!.archived = true;
            return { archivedAt: "2026-12-30T15:00:00Z", error: null };
          },
        };
      }
      return origRef(id);
    };

    const done = await finishTask(...world.args, task.id, world.hooks);
    expect(done).toMatchObject({ done: true, blocking: [], warnings: [] });
    expect(existsSync(extWt)).toBe(false);
    expect(world.workspaces.get(extWorkspaceId)!.archived).toBe(true);
    expect(world.workspaces.get(staleWsId)!.archived).toBe(true);
  });
});
