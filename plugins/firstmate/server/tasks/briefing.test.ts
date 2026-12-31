import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CREW_LABELS, FirstmateConfigSchema, type FirstmateConfig } from "../../shared/fleet";
import type { PaseoAgent, PaseoApi } from "../host-types";
import { TaskBriefer, parseBriefingPlan } from "./briefing";
import { briefingState } from "./briefing-records";
import { renderTaskCharter, seedTaskCharter } from "./charter";
import { runFmTasks } from "./command";
import { createTaskAndLaunch, readTaskView, retryFailedTask, type LaunchHooks } from "./launch";

// Each step runs fm-tasks, which is slow beside the rest of the suite.
vi.setConfig({ testTimeout: 30_000 });

const REQUEST = "Fix the login bug.\n\n  Keep the old cookie name, and don't touch {{plan}}.";
const PLAN = [
  "## Context\nThe app is in repos/web.",
  "## Scope and out of scope\nLogin only.",
  "## Definition of done\nTests pass.",
  "## Open questions\nNone.",
].join("\n\n");

let root = "";
let homeDir = "";
let tasksRoot = "";
const prevPaseoHome = process.env.PASEO_HOME;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "fm-briefing-"));
  homeDir = join(root, "home");
  tasksRoot = join(root, "tasks");
  await mkdir(homeDir, { recursive: true });
  await mkdir(join(root, "paseo"), { recursive: true });
  process.env.PASEO_HOME = join(root, "paseo");
});

afterEach(async () => {
  if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = prevPaseoHome;
  await rm(root, { recursive: true, force: true });
});

type Finish = { status: "idle" | "error" | "permission" | "timeout"; lastMessage: string | null; error?: string };

function setup(finish: () => Promise<Finish> = async () => ({ status: "idle", lastMessage: PLAN })) {
  const agents = new Map<string, PaseoAgent>();
  const created: Array<{ labels: Record<string, string>; prompt?: string; config: { provider: string } }> = [];
  const deleted: string[] = [];
  const archived: string[] = [];
  const agent = (id: string, fields: Record<string, unknown>) =>
    ({
      id,
      status: "idle",
      title: id,
      provider: "claude",
      model: "claude-opus-5",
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
    }) as unknown as PaseoAgent;
  agents.set("mate", agent("mate", {}));
  const workspaces = new Map<string, string>();
  const workspace = (id: string) => ({
    id,
    projectId: "prj",
    async refresh() {
      const directory = workspaces.get(id);
      return directory === undefined ? null : { id, workspaceDirectory: directory, archivedAt: null };
    },
    async archive() {
      return { archivedAt: "now", error: null };
    },
    agents: {
      async create(input: (typeof created)[number] & { agentId: string }) {
        created.push(input);
        agents.set(input.agentId, agent(input.agentId, { labels: input.labels, cwd: workspaces.get(id), workspaceId: id }));
      },
    },
  });
  let next = 1;
  const paseo = {
    projects: { list: async () => ({ projects: [] }) },
    workspaces: {
      ref: workspace,
      async create(input: { source: { path: string } }) {
        const id = `wks-${next++}`;
        workspaces.set(id, input.source.path);
        return workspace(id);
      },
    },
    agents: {
      async list(input?: { filter?: { labels?: Record<string, string> } }) {
        const wanted = Object.entries(input?.filter?.labels ?? {});
        const entries = [...agents.values()]
          .filter((item) => wanted.every(([key, value]) => item.labels[key] === value))
          .map((item) => ({ agent: item }));
        return { entries, pageInfo: { nextCursor: null } };
      },
      ref: (id: string) => ({
        async refresh() {
          const found = agents.get(id);
          if (!found) throw new Error(`Agent not found: ${id}`);
          return { agent: found };
        },
        async archive() {
          archived.push(id);
        },
        waitForFinish: finish,
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
    providers: {
      listModes: async () => ({ modes: [{ id: "bypassPermissions", label: "Bypass" }] }),
      listModels: async () => ({ models: [] }),
    },
  } as unknown as PaseoApi;

  const config = (): FirstmateConfig =>
    FirstmateConfigSchema.parse({
      home: homeDir,
      tasksDir: tasksRoot,
      mateAgentId: "mate",
      tasksProvider: "claude/claude-sonnet-5",
      tasksProjectId: "prj",
    });
  const readConfig = async () => config();
  const briefer = new TaskBriefer();
  const hooks: LaunchHooks = {
    requestBriefing: (job) => briefer.request(job),
    deleteAgent: async (_paseo, id) => {
      deleted.push(id);
      agents.delete(id);
    },
    stopAgent: async () => {},
  };
  const byRole = (role: string) => created.filter((item) => item.labels[CREW_LABELS.role] === role);
  const create = (extra: { awaitBrief?: boolean; brief?: string } = {}) =>
    createTaskAndLaunch(
      paseo,
      readConfig,
      tasksRoot,
      { channel: "general", title: "Login", brief: REQUEST, later: false, from: "screen", ...extra },
      hooks,
    );
  return { paseo, readConfig, briefer, hooks, created, deleted, archived, byRole, create };
}

async function history(id: string) {
  const { task, activity } = await readTaskView(tasksRoot, id, {}, true);
  return { task, activity: activity as Array<Record<string, unknown>> };
}

const file = (folder: string, name: string) => readFile(join(folder, name), "utf8");

describe("a task filed with a written brief", () => {
  it("is briefed by a one-shot helper on the first mate's model before its agent starts", async () => {
    const fake = setup();
    const queued = await fake.create();
    expect(queued.lifecycle).toBe("starting");
    await fake.briefer.waitForIdle();

    const [helper] = fake.byRole(CREW_LABELS.taskBrieferRole);
    expect(helper!.labels[CREW_LABELS.task]).toBe(queued.id);
    expect(helper!.config.provider).toBe("claude/claude-opus-5");
    expect(helper!.prompt).toContain(REQUEST);
    expect(helper!.prompt).toContain(`${homeDir}/data/captain.md`);
    expect(fake.deleted).toHaveLength(1);

    const { task, activity } = await history(queued.id);
    expect(task.lifecycle).toBe("open");
    const prepared = await file(task.folder, "prepared-brief.md");
    expect(prepared.startsWith(`${REQUEST}\n`)).toBe(true);
    expect(prepared).toContain("## Definition of done\nTests pass.");
    expect(await file(task.folder, "brief.md")).toBe(`${REQUEST}\n`);
    const [taskAgent] = fake.byRole(CREW_LABELS.taskRole);
    expect(taskAgent!.prompt).toBe(prepared.trim());
    expect(taskAgent!.config.provider).toBe("claude/claude-sonnet-5");
    expect(briefingState(activity)).toBe("settled");
    expect(existsSync(join(root, "desks", ".briefers"))).toBe(false);
  });

  it.each([
    ["times out", async (): Promise<Finish> => ({ status: "timeout", lastMessage: null })],
    ["says nothing", async (): Promise<Finish> => ({ status: "idle", lastMessage: "" })],
    ["throws", async (): Promise<Finish> => Promise.reject(new Error("provider gone"))],
  ])("starts with the captain's words alone when the helper %s", async (_name, finish) => {
    const fake = setup(finish);
    const { id } = await fake.create();
    await fake.briefer.waitForIdle();

    const { task, activity } = await history(id);
    expect(task.lifecycle).toBe("open");
    expect(existsSync(join(task.folder, "prepared-brief.md"))).toBe(false);
    expect(fake.byRole(CREW_LABELS.taskRole)[0]!.prompt).toBe(REQUEST);
    expect(activity.some((event) => event.type === "briefing" && event.action === "failed")).toBe(true);
    expect(fake.deleted).toHaveLength(1);
  });

  it("does not hold up other tasks, and takes up a briefing cut short by a restart", async () => {
    const stuck = setup(() => new Promise<Finish>(() => {}));
    const first = await stuck.create();
    // Returns while the first helper is still out.
    const second = await stuck.create();
    expect(second.lifecycle).toBe("starting");
    stuck.briefer.stop();

    const fake = setup();
    await fake.briefer.resume({ paseo: fake.paseo, readConfig: fake.readConfig, tasksRoot, id: first.id, hooks: fake.hooks });
    await fake.briefer.waitForIdle();
    const { task } = await history(first.id);
    expect(task.lifecycle).toBe("open");
    expect(await file(task.folder, "prepared-brief.md")).toContain("## Context");
  });

  it("drops the brief of a task cancelled while its helper ran", async () => {
    let id = "";
    const fake = setup(async () => {
      const [agent] = fake.byRole(CREW_LABELS.taskBrieferRole);
      id = agent!.labels[CREW_LABELS.task]!;
      await runFmTasks(tasksRoot, ["--home", homeDir, "task", "cancel", id, "--agents-idle", "--runtime", "-"], {
        stdin: "{}",
      });
      return { status: "idle", lastMessage: PLAN };
    });
    await fake.create();
    await fake.briefer.waitForIdle();
    expect((await history(id)).task.lifecycle).toBe("cancelled");
    expect(fake.byRole(CREW_LABELS.taskRole)).toHaveLength(0);
  });

  it("is not briefed again on retry", async () => {
    const fake = setup();
    const workspaces = fake.paseo.workspaces;
    const ref = workspaces.ref.bind(workspaces);
    let failed = false;
    workspaces.ref = ((id: string) => {
      const handle = ref(id);
      const create = handle.agents.create.bind(handle.agents);
      handle.agents.create = (async (input: Parameters<typeof create>[0]) => {
        const labels = (input as { labels: Record<string, string> }).labels;
        if (!failed && labels[CREW_LABELS.role] === CREW_LABELS.taskRole) {
          failed = true;
          throw new Error("no session");
        }
        return create(input);
      }) as typeof handle.agents.create;
      return handle;
    }) as typeof workspaces.ref;

    const { id } = await fake.create();
    await fake.briefer.waitForIdle();
    expect((await history(id)).task.error).toBe("no session");
    await retryFailedTask(fake.paseo, fake.readConfig, tasksRoot, id, fake.hooks);
    await fake.briefer.waitForIdle();

    expect(fake.byRole(CREW_LABELS.taskBrieferRole)).toHaveLength(1);
    expect(fake.byRole(CREW_LABELS.taskRole).at(-1)!.prompt).toContain("## Definition of done");
    expect((await history(id)).task.lifecycle).toBe("open");
    expect(await readdir(join(root, "desks"))).not.toContain(".briefers");
  });
});

describe("a task opened from Add a task", () => {
  it("has its agent make the helper: the charter says how, and on which model", async () => {
    const fake = setup();
    const chat = await fake.create({ awaitBrief: true, brief: "" });
    await fake.briefer.waitForIdle();
    expect(fake.byRole(CREW_LABELS.taskBrieferRole)).toHaveLength(0);
    expect(fake.byRole(CREW_LABELS.taskRole)[0]!.prompt).toBeUndefined();
    expect(JSON.parse(await readFile(join(root, "desks", chat.id, "briefer.json"), "utf8"))).toMatchObject({
      provider: "claude/claude-opus-5",
      modeId: "bypassPermissions",
    });

    await seedTaskCharter(homeDir);
    const charter = await renderTaskCharter({ home: homeDir, tasksRoot, taskId: chat.id });
    expect(charter).toContain('"firstmate.role": "task-briefer"');
    expect(charter).toContain("## Definition of done");
    expect(charter).toContain(`${homeDir}/data/captain.md`);
    expect(charter).not.toContain("{{");

    // The record keeps saying it was opened from the chat once the message is in.
    await runFmTasks(tasksRoot, ["task", "brief", chat.id, "--brief-file", "-"], { stdin: "Do it." });
    expect(await renderTaskCharter({ home: homeDir, tasksRoot, taskId: chat.id })).toBe(charter);

    const written = await fake.create();
    await fake.briefer.waitForIdle();
    expect(await renderTaskCharter({ home: homeDir, tasksRoot, taskId: written.id })).not.toContain("task-briefer");
  });
});

describe("parseBriefingPlan", () => {
  it("keeps the sections and drops what comes before them", () => {
    expect(parseBriefingPlan(`Here is the brief.\n\n${PLAN}`)).toBe(PLAN);
    expect(parseBriefingPlan("I can't help with that.")).toBeNull();
  });
});
