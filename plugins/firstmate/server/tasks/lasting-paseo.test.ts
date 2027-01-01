/**
 * Paseo (seen on 0.23.3) gives each RPC handler a handle of its own and closes it when it returns.
 * Work that outlives the handler (the request queue, a briefing, a queue drain) has to use the
 * plugin's own `server.paseo`. The stand-in here closes handler handles the same way.
 */
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PluginServerContext } from "@getpaseo/plugin/server";

import { CREW_LABELS, FirstmateConfigSchema } from "../../shared/fleet";
import {
  cancelTask,
  createChannel,
  createTask,
  deleteTask,
  initTasks,
  loadTasks,
  moveTask,
  retryTask,
  type TaskListItem,
} from "../../shared/tasks";
import type { PaseoAgent, PaseoApi } from "../host-types";
import { startWatches } from "../watch-service";
import { runFmTasks } from "./command";
import { registerTasks } from "./service";

// No daemon and no `paseo` on PATH: nothing here may reach a real one.
vi.mock("../cli", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cli")>()),
  daemonSupportsTasks: async () => true,
  stopAgent: async () => {},
  createProject: async () => "prj",
  renameProject: async () => {},
}));
vi.mock("../daemon-session", () => ({
  sendSessionRequest: async () => ({ accepted: true }),
}));

// Each step runs fm-tasks, which is slow beside the rest of the suite.
vi.setConfig({ testTimeout: 60_000 });

const CLOSED =
  "Caller-scoped context.paseo cannot be used after its handler returned; use the current handler's context.paseo or server.paseo.";

let root = "";
let homeDir = "";
let tasksRoot = "";
let stop: (() => void) | null = null;
const prevPaseoHome = process.env.PASEO_HOME;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "fm-lasting-")));
  homeDir = join(root, "home");
  tasksRoot = join(root, "tasks");
  await mkdir(homeDir, { recursive: true });
  await mkdir(join(root, "paseo"), { recursive: true });
  process.env.PASEO_HOME = join(root, "paseo");
});

afterEach(async () => {
  stop?.();
  stop = null;
  if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = prevPaseoHome;
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** The same handle, refusing every call once `open` says its handler has returned. */
function closing<T extends object>(target: T, open: () => boolean): T {
  return new Proxy(target, {
    get(object, key) {
      const value = Reflect.get(object, key, object) as unknown;
      if (typeof value === "function") {
        return (...args: unknown[]) => {
          if (!open()) throw new Error(CLOSED);
          const result = (value as (...input: unknown[]) => unknown).apply(object, args);
          return isPlainObject(result) ? closing(result, open) : result;
        };
      }
      return isPlainObject(value) ? closing(value, open) : value;
    },
  });
}

function isPlainObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype;
}

function setup(limit = 10) {
  const agents = new Map<string, PaseoAgent>();
  const roles: string[] = [];
  const workspaces = new Map<string, string>();
  const addAgent = (id: string, fields: Record<string, unknown>) =>
    agents.set(id, {
      id,
      status: "idle",
      title: id,
      provider: "claude",
      model: "claude-sonnet-5",
      currentModeId: "bypassPermissions",
      availableModes: [],
      thinkingOptionId: null,
      workspaceId: null,
      cwd: homeDir,
      pendingPermissions: [],
      labels: {},
      archivedAt: null,
      updatedAt: "2026-12-31T00:00:00Z",
      ...fields,
    } as unknown as PaseoAgent);
  addAgent("mate", {});

  const workspace = (id: string) => ({
    id,
    projectId: "prj",
    refresh: async () => {
      const directory = workspaces.get(id);
      return directory === undefined ? null : { id, workspaceDirectory: directory, archivedAt: null };
    },
    archive: async () => ({ archivedAt: "now", error: null }),
    agents: {
      create: async (input: { agentId: string; labels: Record<string, string> }) => {
        roles.push(input.labels[CREW_LABELS.role]!);
        addAgent(input.agentId, { labels: input.labels, cwd: workspaces.get(id), workspaceId: id });
      },
    },
  });
  let next = 1;
  const lasting = {
    projects: { list: async () => ({ projects: [] }) },
    workspaces: {
      ref: workspace,
      list: async () => ({ entries: [], pageInfo: { nextCursor: null, hasMore: false } }),
      create: async (input: { source: { path: string } }) => {
        const id = `wks-${next++}`;
        workspaces.set(id, input.source.path);
        return workspace(id);
      },
    },
    agents: {
      list: async (input?: { filter?: { labels?: Record<string, string> } }) => {
        const wanted = Object.entries(input?.filter?.labels ?? {});
        const entries = [...agents.values()]
          .filter((item) => wanted.every(([key, value]) => item.labels[key] === value))
          .map((item) => ({ agent: item }));
        return { entries, pageInfo: { nextCursor: null } };
      },
      ref: (id: string) => ({
        refresh: async () => {
          const found = agents.get(id);
          if (!found) throw new Error(`Agent not found: ${id}`);
          return { agent: found };
        },
        send: async () => {},
        archive: async () => {
          const found = agents.get(id) as { archivedAt: string | null; status: string } | undefined;
          if (found) Object.assign(found, { archivedAt: "now", status: "closed" });
        },
        waitForFinish: async () => ({ status: "idle", lastMessage: "## Definition of done\nTests pass." }),
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
    providers: {
      listModes: async () => ({ modes: [{ id: "bypassPermissions", label: "Bypass" }] }),
      listModels: async () => ({ models: [] }),
    },
  } as unknown as PaseoApi;

  const config = FirstmateConfigSchema.parse({
    home: homeDir,
    tasksDir: tasksRoot,
    mateAgentId: "mate",
    tasksProvider: "claude/claude-sonnet-5",
    tasksProjectId: "prj",
    tasksLimit: limit,
  });

  const handlers = new Map<unknown, (input: unknown, context: { paseo: PaseoApi }) => Promise<unknown>>();
  const server = {
    paseo: lasting,
    handle: (contract: unknown, handler: never) => handlers.set(contract, handler),
    addHook: () => () => {},
  } as unknown as PluginServerContext;
  const registration = registerTasks(server, async () => config);
  stop = registration.stop;

  /** Calls an RPC as Paseo does: with a handle that closes when the handler returns. */
  async function call<Result>(contract: unknown, input: unknown): Promise<Result> {
    let open = true;
    try {
      return (await handlers.get(contract)!(input, { paseo: closing(lasting, () => open) })) as Result;
    } finally {
      open = false;
    }
  }

  const taskAgents = () => [...agents.values()].filter((agent) => agent.labels[CREW_LABELS.role] === CREW_LABELS.taskRole);
  const setStatus = (status: string) => {
    for (const agent of taskAgents()) Object.assign(agent, { status });
  };
  const created = (role: string) => roles.filter((item) => item === role).length;
  return { call, taskAgents, setStatus, created };
}

async function record(id: string): Promise<TaskListItem> {
  return (await runFmTasks(tasksRoot, ["task", "show", id])).task as TaskListItem;
}

/** Waits for the background work to leave the task open with an agent, or to fail it. */
async function settled(id: string): Promise<{ lifecycle: string; error: string | null; agent: boolean }> {
  await vi.waitFor(
    async () => {
      const task = await record(id);
      expect(task.error !== null || task.lifecycle === "open").toBe(true);
    },
    { timeout: 30_000, interval: 250 },
  );
  const task = await record(id);
  return { lifecycle: task.lifecycle, error: task.error, agent: task.agentId !== null };
}

const STARTED = { lifecycle: "open", error: null, agent: true };

const filed = { channel: "general", title: "Login", brief: "Fix the login bug.", later: false, from: "screen" };

describe("work that outlives the handler it was asked for in", () => {
  it("starts a task the first mate files through .requests/ after the board was read", async () => {
    const fake = setup();
    await fake.call(initTasks, {});
    // The board's poll is what leaves the queue holding a handle.
    await fake.call(loadTasks, {});

    const requests = join(tasksRoot, ".requests");
    await mkdir(requests, { recursive: true });
    await writeFile(
      join(requests, "one.json"),
      JSON.stringify({ action: "create-task", brief: "Fix the login bug.", title: "Login", requesterAgentId: "mate" }),
    );
    const result = await vi.waitFor(
      async () => JSON.parse(await readFile(join(requests, "one.result.json"), "utf8")) as { task: TaskListItem },
      { timeout: 30_000, interval: 250 },
    );

    expect(await settled(result.task.id)).toEqual(STARTED);
    expect(fake.taskAgents()).toHaveLength(1);
  });

  it("starts a task filed from the screen once its briefing ends", async () => {
    const fake = setup();
    await fake.call(initTasks, {});
    const { task } = await fake.call<{ task: TaskListItem }>(createTask, filed);

    expect(await settled(task.id)).toEqual(STARTED);
    expect(fake.taskAgents()).toHaveLength(1);
  });

  it("starts a task stuck with this error when Try again is pressed", async () => {
    const fake = setup();
    await fake.call(initTasks, {});
    const added = await runFmTasks(tasksRoot, ["task", "create", "--channel", "general", "--title", "Login", "--from", "first-mate", "--brief", "-"], { stdin: "Fix the login bug." });
    const { id } = added.task as TaskListItem;
    await runFmTasks(tasksRoot, ["task", "fail", id, "--error", CLOSED]);

    await fake.call(retryTask, { id });

    expect(await settled(id)).toEqual(STARTED);
  });

  it("starts the queued task a deletion makes room for", async () => {
    const fake = setup(1);
    await fake.call(initTasks, {});
    const add = async (title: string) =>
      (await fake.call<{ task: TaskListItem }>(createTask, { ...filed, title })).task;
    const failed = await runFmTasks(tasksRoot, ["task", "create", "--channel", "general", "--title", "Broken", "--from", "screen", "--brief", "-"], { stdin: "Broken." });
    const broken = (failed.task as TaskListItem).id;
    await runFmTasks(tasksRoot, ["task", "fail", broken, "--error", "no provider"]);
    const first = await add("First");
    await settled(first.id);
    fake.setStatus("running");
    const second = await add("Second");
    expect(second.lifecycle).toBe("queued");
    // Capacity freed with nothing told of it, so only the deletion can start the next one.
    fake.setStatus("idle");

    await fake.call(deleteTask, { id: broken });

    expect(await settled(second.id)).toEqual(STARTED);
  });

  it("starts the queued task a cancellation makes room for", async () => {
    const fake = setup(1);
    await fake.call(initTasks, {});
    const add = async (title: string) =>
      (await fake.call<{ task: TaskListItem }>(createTask, { ...filed, title })).task;
    const first = await add("First");
    await settled(first.id);
    fake.setStatus("running");
    const second = await add("Second");
    expect(second.lifecycle).toBe("queued");

    await fake.call(cancelTask, { id: first.id });

    expect(await settled(second.id)).toEqual(STARTED);
  });

  it("finishes a move, which starts a mover agent after the answer", async () => {
    const fake = setup();
    await fake.call(initTasks, {});
    await fake.call(createChannel, { name: "Other", icon: "hash", purpose: "" });
    const { task } = await fake.call<{ task: TaskListItem }>(createTask, { ...filed, later: true });

    await fake.call(moveTask, { id: task.id, to: "other" });

    await vi.waitFor(
      async () => expect(await record(task.id)).toMatchObject({ channel: "other", lifecycle: "queued", error: null }),
      { timeout: 30_000, interval: 250 },
    );
    expect(fake.created(CREW_LABELS.taskMoverRole)).toBe(1);
  });
});

describe("the watch timer", () => {
  it("delivers with the handle it kept from a handler that has since returned", async () => {
    const sent: string[] = [];
    const lasting = {
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({ agent: { id, status: "idle", archivedAt: null } }),
          send: async (text: string) => {
            sent.push(text);
          },
        }),
      },
    } as unknown as PaseoApi;
    const stateDir = join(root, "paseo", "plugin-data", "firstmate");
    await mkdir(stateDir, { recursive: true });
    await writeFile(
      join(stateDir, "watches.json"),
      JSON.stringify({ queue: [{ name: "pr-watch", ran: "now", kind: "output", text: "checks are green" }] }),
    );
    const watches = startWatches({ paseo: lasting, addHook: () => () => {} } as never, async () =>
      FirstmateConfigSchema.parse({ home: homeDir, mateAgentId: "mate" }),
    );
    stop = watches.stop;

    let open = true;
    watches.remember(closing(lasting, () => open));
    open = false;
    await watches.runner.flush();

    expect(sent).toEqual([expect.stringContaining("checks are green")]);
  });
});
