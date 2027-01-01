import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FirstmateConfigSchema, type FirstmateConfig } from "../../shared/fleet";
import type { PaseoAgent, PaseoApi, TimelineEntry } from "../host-types";
import { TaskActivityTracker, readTaskTurnEntries, turnEntriesFor } from "./activity";
import { assertNoAncestorInstructionFiles, findAncestorInstructionFiles } from "./ancestors";
import { TASK_FALLBACK_SYSTEM_PROMPT, registerTaskOpenHook, renderTaskCharter, seedTaskCharter } from "./charter";
import { runFmTasks } from "./command";
import { captureFirstMessage } from "./first-message";
import { archiveTaskChannel, createTaskChannel, loadTasksOverview } from "./service";
import { TaskSupervisor } from "./supervise";
import {
  changeTaskAgentModel,
  createTaskAndLaunch,
  deleteFailedTask,
  drainTaskQueue,
  restartTaskAgent,
  retryFailedTask,
  sendTaskAgentPrompt,
  startQueuedTask,
} from "./launch";
import { finishTask, pauseTask } from "./lifecycle";
import {
  claudeTaskProviderOptions,
  parseProviderModel,
  resolveTaskLaunchModel,
  validateTaskSettingsOnSave,
} from "./model";

let tempRoot = "";
let homeDir = "";
let tasksRoot = "";
let desksRoot = "";
let fakePaseoHome = "";
const prevPaseoHome = process.env.PASEO_HOME;

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "fm-step3-"));
  homeDir = join(tempRoot, "home");
  tasksRoot = join(tempRoot, "tasks");
  desksRoot = join(tempRoot, "desks");
  fakePaseoHome = join(tempRoot, "paseo");
  await mkdir(homeDir, { recursive: true });
  await mkdir(fakePaseoHome, { recursive: true });
  process.env.PASEO_HOME = fakePaseoHome;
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
    ...overrides,
  });
}

function makeAgent(overrides: Partial<PaseoAgent> & { metadata?: Record<string, unknown> } = {}): PaseoAgent {
  return {
    id: "agent-1",
    workspaceId: "wks-1",
    title: "Agent",
    provider: "claude",
    model: "claude-sonnet-4-5",
    status: "idle",
    cwd: homeDir,
    currentModeId: "bypassPermissions",
    availableModes: [
      { id: "default", label: "Always Ask" },
      { id: "acceptEdits", label: "Accept File Edits" },
      { id: "auto", label: "Auto" },
      { id: "bypassPermissions", label: "Bypass", isUnattended: true },
    ],
    thinkingOptionId: "medium",
    pendingPermissions: [],
    requiresAttention: false,
    lastError: null,
    updatedAt: "2026-12-30T12:00:00Z",
    archivedAt: null,
    labels: {},
    metadata: {},
    ...overrides,
  } as unknown as PaseoAgent;
}

function makeFakePaseo(options: {
  agents?: Map<string, PaseoAgent>;
  workspaces?: Map<string, { id: string; projectId: string; cwd: string; archivedAt: string | null }>;
  projects?: Array<{ projectId: string; projectRootPath: string; projectCustomName: string | null }>;
  modesByProvider?: Record<string, Array<{ id: string; label: string; isUnattended?: boolean }>>;
  modelsByProvider?: Record<string, Array<{ id: string; label: string }>>;
  createAgentImpl?: (input: Record<string, unknown>) => Promise<void>;
  createWorkspaceError?: (input: Record<string, unknown>) => Error | null;
  timelines?: Map<string, TimelineEntry[]>;
} = {}) {
  const agents = options.agents ?? new Map<string, PaseoAgent>();
  const workspaces = options.workspaces ?? new Map();
  const projects = options.projects ?? [];
  const timelines = options.timelines ?? new Map<string, TimelineEntry[]>();
  const sent: Array<{ agentId: string; text: string; opts: unknown }> = [];
  const createdAgents: Array<Record<string, unknown>> = [];
  const createdWorkspaces: Array<Record<string, unknown>> = [];
  const archivedAgents: string[] = [];
  const archivedWorkspaces: string[] = [];
  const claimedAgentIds = new Set<string>();
  const modesByProvider = options.modesByProvider ?? {
    claude: [
      { id: "default", label: "Always Ask" },
      { id: "acceptEdits", label: "Accept File Edits" },
      { id: "auto", label: "Auto" },
      { id: "bypassPermissions", label: "Bypass", isUnattended: true },
    ],
    codex: [
      { id: "auto", label: "Default" },
      { id: "full-access", label: "Full Access", isUnattended: true },
    ],
    pi: [],
  };
  const modelsByProvider = options.modelsByProvider ?? {
    claude: [
      { id: "claude-sonnet-4-5", label: "Sonnet" },
      { id: "claude-haiku-4-5", label: "Haiku" },
    ],
    codex: [{ id: "gpt-5.4", label: "GPT-5.4" }],
  };

  let wsSeq = 1;
  const makeWsHandle = (id: string) => ({
    id,
    get projectId() {
      return workspaces.get(id)?.projectId ?? null;
    },
    get directory() {
      return workspaces.get(id)?.cwd ?? null;
    },
    async refresh() {
      const ws = workspaces.get(id);
      if (!ws) return null;
      return {
        ...ws,
        projectCustomName: projects.find((p) => p.projectId === ws.projectId)?.projectCustomName ?? null,
      };
    },
    async archive() {
      const ws = workspaces.get(id);
      if (ws) ws.archivedAt = "2026-12-30T15:00:00Z";
      archivedWorkspaces.push(id);
      return { requestId: "r", workspaceId: id, archivedAt: "2026-12-30T15:00:00Z", error: null };
    },
    agents: {
      async create(input: Record<string, unknown>) {
        if (typeof input.agentId === "string") {
          if (claimedAgentIds.has(input.agentId)) throw new Error("agent_id_conflict");
          claimedAgentIds.add(input.agentId);
        }
        createdAgents.push({ workspaceId: id, ...input });
        if (options.createAgentImpl) await options.createAgentImpl(input);
        const cfg = input.config as { provider: string; modeId?: string; thinkingOptionId?: string };
        const parsed = parseProviderModel(cfg.provider);
        const agentId = (input.agentId as string | undefined) ?? `gen-${createdAgents.length}`;
        const ws = workspaces.get(id);
        const created = makeAgent({
          id: agentId,
          workspaceId: id,
          cwd: ws?.cwd ?? desksRoot,
          title: (input.title as string | null) ?? null,
          provider: parsed.provider,
          model: parsed.model,
          currentModeId: cfg.modeId ?? null,
          thinkingOptionId: cfg.thinkingOptionId ?? null,
          labels: (input.labels as Record<string, string>) ?? {},
        });
        agents.set(agentId, created);
        if (typeof input.prompt === "string") {
          timelines.set(agentId, [
            {
              seqStart: 1,
              seqEnd: 1,
              turnId: "t0",
              item: {
                type: "user_message",
                text: input.prompt,
                clientMessageId: input.clientMessageId as string | undefined,
              },
            } as unknown as TimelineEntry,
          ]);
        }
        return { id: agentId };
      },
    },
  });

  const paseo = {
    projects: {
      async list() {
        return { projects };
      },
    },
    workspaces: {
      ref: makeWsHandle,
      async create(input: { title?: string; source: { kind: string; path: string; projectId?: string } }) {
        createdWorkspaces.push(input);
        if (options.createWorkspaceError) {
          const err = options.createWorkspaceError(input);
          if (err) throw err;
        }
        const projectId = input.source.projectId ?? "prj_auto";
        const id = `wks-${wsSeq++}`;
        workspaces.set(id, { id, projectId, cwd: input.source.path, archivedAt: null });
        if (!projects.some((p) => p.projectId === projectId)) {
          projects.push({ projectId, projectRootPath: desksRoot, projectCustomName: null });
        }
        return makeWsHandle(id);
      },
    },
    agents: {
      async list(input?: { filter?: { labels?: Record<string, string> }; includeBackground?: boolean }) {
        const wanted = input?.filter?.labels ?? {};
        const entries = [...agents.values()]
          .filter((agent) => Object.entries(wanted).every(([k, v]) => agent.labels[k] === v))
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
          async send(text: string, opts?: unknown) {
            sent.push({ agentId, text, opts });
          },
          async archive() {
            const agent = agents.get(agentId);
            if (agent) (agent as { archivedAt: string | null }).archivedAt = "2026-12-30T15:00:00Z";
            archivedAgents.push(agentId);
            return { archivedAt: "2026-12-30T15:00:00Z" };
          },
          timeline: {
            async refetch() {
              return { entries: timelines.get(agentId) ?? [] };
            },
          },
        };
      },
    },
    providers: {
      async listModes(provider: string) {
        return { modes: modesByProvider[provider] ?? [] };
      },
      async listModels(provider: string) {
        return { models: modelsByProvider[provider] ?? [] };
      },
    },
  } as unknown as PaseoApi;

  return { paseo, agents, workspaces, projects, timelines, sent, createdAgents, createdWorkspaces, archivedAgents, archivedWorkspaces };
}

describe("ancestor instruction-file checks", () => {
  it("finds AGENTS.md, CLAUDE.md, and .claude/CLAUDE.md while stopping below $HOME", async () => {
    const userHome = join(tempRoot, "user");
    const rootA = join(userHome, ".paseo", "plugin-data", "firstmate", "tasks");
    const rootB = join(userHome, ".paseo", "plugin-data", "firstmate", "desks");
    await mkdir(join(userHome, ".claude"), { recursive: true });
    await mkdir(rootA, { recursive: true });
    await mkdir(rootB, { recursive: true });
    await writeFile(join(userHome, ".claude", "CLAUDE.md"), "user global");

    expect(await findAncestorInstructionFiles([rootA, rootB, join(userHome, ".paseo")], userHome)).toEqual([]);

    const bad = join(userHome, ".paseo", ".claude", "CLAUDE.md");
    await mkdir(join(userHome, ".paseo", ".claude"), { recursive: true });
    await writeFile(bad, "leaked");
    expect(await findAncestorInstructionFiles([rootA, rootB], userHome)).toEqual([bad]);
    await expect(assertNoAncestorInstructionFiles([rootA], userHome)).rejects.toThrow(bad);
  });
});

describe("model & permission resolution", () => {
  const cheapskateModes = {
    cheapskate: [
      { id: "acceptEdits", label: "Accept File Edits" },
      { id: "bypassPermissions", label: "Bypass", isUnattended: true },
      { id: "full-access", label: "Full access" },
    ],
    codex: [{ id: "full-access", label: "Full Access", isUnattended: true }],
  };

  it("keeps a task on Cheapskate when the first mate runs on it", async () => {
    const mate = makeAgent({
      id: "mate-cs",
      provider: "cheapskate",
      model: "cheapskate",
      currentModeId: "full-access",
      metadata: { "cheapskate.activeRoute": { selection: "codex/gpt-5.4" } },
    });
    const fake = makeFakePaseo({ agents: new Map([[mate.id, mate]]), modesByProvider: cheapskateModes });

    const resolved = await resolveTaskLaunchModel(fake.paseo, makeConfig({ mateAgentId: mate.id }));
    expect(resolved).toEqual({
      provider: "cheapskate",
      model: "cheapskate",
      selection: "cheapskate/cheapskate",
      modeId: "full-access",
      thinkingOptionId: "medium",
      options: undefined,
    });

    // Claude's grants would make Cheapskate skip its other backends, so none are passed.
    const edits = await resolveTaskLaunchModel(
      fake.paseo,
      makeConfig({ mateAgentId: mate.id, tasksModeId: "acceptEdits" }),
    );
    expect(edits.options).toBeUndefined();

    // Another provider can still be chosen; the unattended mode maps across.
    const codex = await resolveTaskLaunchModel(
      fake.paseo,
      makeConfig({ mateAgentId: mate.id, tasksProvider: "codex/gpt-5.4" }),
    );
    expect(codex.modeId).toBe("full-access");
  });

  it("reads the backend's mode when a Cheapskate first mate reports none", async () => {
    const mate = makeAgent({ id: "mate-cs", provider: "cheapskate", model: "cheapskate", currentModeId: null });
    const backend = makeAgent({
      id: "backend-1",
      currentModeId: "acceptEdits",
      labels: { "cheapskate.owner": mate.id },
    });
    const fake = makeFakePaseo({
      agents: new Map([
        [mate.id, mate],
        [backend.id, backend],
      ]),
      modesByProvider: cheapskateModes,
    });

    const resolved = await resolveTaskLaunchModel(fake.paseo, makeConfig({ mateAgentId: mate.id }));
    expect(resolved.selection).toBe("cheapskate/cheapskate");
    expect(resolved.modeId).toBe("acceptEdits");
  });

  it("accepts an explicit Cheapskate choice on save, as the default, and per task", async () => {
    const mate = makeAgent({ id: "mate-1", currentModeId: "bypassPermissions" });
    const fake = makeFakePaseo({ agents: new Map([[mate.id, mate]]), modesByProvider: cheapskateModes });
    const config = makeConfig({ mateAgentId: mate.id, tasksProvider: "cheapskate/cheapskate" });

    await expect(validateTaskSettingsOnSave(fake.paseo, config)).resolves.toBeUndefined();
    expect((await resolveTaskLaunchModel(fake.paseo, config)).selection).toBe("cheapskate/cheapskate");
    const override = await resolveTaskLaunchModel(fake.paseo, makeConfig({ mateAgentId: mate.id }), {
      provider: "cheapskate",
      model: "cheapskate",
    });
    expect(override).toMatchObject({ selection: "cheapskate/cheapskate", modeId: "bypassPermissions" });
  });

  it("refuses unsupported modes on save and at launch", async () => {
    const mate = makeAgent({ id: "mate-1", provider: "claude", model: "claude-sonnet-4-5", currentModeId: "bypassPermissions" });
    const fake = makeFakePaseo({ agents: new Map([[mate.id, mate]]) });

    await expect(
      validateTaskSettingsOnSave(fake.paseo, makeConfig({ mateAgentId: mate.id, tasksProvider: "codex/gpt-5.4", tasksModeId: "bypassPermissions" })),
    ).rejects.toThrow(/not offered/i);
    await expect(
      resolveTaskLaunchModel(fake.paseo, makeConfig({ mateAgentId: mate.id, tasksProvider: "codex/gpt-5.4", tasksModeId: "bypassPermissions" })),
    ).rejects.toThrow(/not offered/i);

    // Provider exposing no modes omits modeId cleanly.
    const noModes = await resolveTaskLaunchModel(fake.paseo, makeConfig({ mateAgentId: mate.id, tasksProvider: "pi/default" }));
    expect(noModes.modeId).toBe("");
  });

  it("builds Claude Trial 5 options for default and acceptEdits", () => {
    expect(claudeTaskProviderOptions("claude", "bypassPermissions", "/r/tasks", "/r/home")).toBeUndefined();
    expect(claudeTaskProviderOptions("claude", "auto", "/r/tasks", "/r/home")).toBeUndefined();
    expect(claudeTaskProviderOptions("codex", "default", "/r/tasks", "/r/home")).toBeUndefined();
    expect(claudeTaskProviderOptions("claude", "acceptEdits", "/r/tasks", "/r/home")).toEqual({
      additionalDirectories: ["/r/tasks", "/r/home/data"],
      allowedTools: ["mcp__paseo__*"],
    });
    expect(claudeTaskProviderOptions("claude", "default", "/r/tasks", "/r/home")).toEqual({
      additionalDirectories: ["/r/tasks", "/r/home/data"],
      allowedTools: [
        "Read(//r/tasks/**)",
        "Edit(//r/tasks/**)",
        "Write(//r/tasks/**)",
        "Read(//r/home/data/**)",
        "mcp__paseo__*",
      ],
    });
  });
});

describe("task charter seeding and open hook", () => {
  it("seeds without overwriting user edits and renders fixed placeholders only", async () => {
    await seedTaskCharter(homeDir);
    const charterPath = join(homeDir, "data", "task-charter.md");
    expect(existsSync(charterPath)).toBe(true);
    const seeded = await readFile(charterPath, "utf8");
    expect(seeded).toContain("omitting `maxRuns`");
    expect(seeded).toContain("./here.json");

    await writeFile(charterPath, "<!-- note -->\nCustom task {{id}} at {{home}} / {{root}} / {{tasksRoot}}");
    await seedTaskCharter(homeDir);
    expect(await readFile(charterPath, "utf8")).toContain("Custom task");

    const rendered = await renderTaskCharter({ home: homeDir, tasksRoot, taskId: "demo-a1b2" });
    expect(rendered).toMatch(new RegExp(`^Custom task demo-a1b2 at ${homeDir} / ${tempRoot} / ${tasksRoot}\\n\\n## The captain's first message`));
    expect(rendered).toContain("files/attachments/");
  });

  it("appends charter on task open, skips history and non-tasks, and refuses lacking capability", async () => {
    await seedTaskCharter(homeDir);
    const hooks = new Map<string, (payload: unknown, ctx: unknown) => Promise<unknown>>();
    const server = {
      addHook(name: string, fn: (payload: unknown, ctx: unknown) => Promise<unknown>) {
        hooks.set(name, fn);
        return () => hooks.delete(name);
      },
    } as never;
    registerTaskOpenHook(server, async () => makeConfig());
    const openHook = hooks.get("agent.open.before")!;

    // Non-task agent is left alone.
    expect(
      await openHook(
        {
          request: {
            agentId: "a0",
            provider: "claude",
            purpose: "interactive",
            labels: { "firstmate.role": "crew" },
            capabilities: { appendSystemPrompt: false },
          },
        },
        {},
      ),
    ).toBeUndefined();

    // History open of task agent is skipped.
    expect(
      await openHook(
        {
          request: {
            agentId: "a1",
            provider: "claude",
            purpose: "history",
            labels: { "firstmate.role": "task", "firstmate.task": "demo-a1b2" },
            capabilities: { appendSystemPrompt: false },
          },
        },
        {},
      ),
    ).toBeUndefined();

    // Provider without appendSystemPrompt is refused.
    await expect(
      openHook(
        {
          request: {
            agentId: "a2",
            provider: "noappend",
            purpose: "interactive",
            labels: { "firstmate.role": "task", "firstmate.task": "demo-a1b2" },
            capabilities: { appendSystemPrompt: false },
          },
        },
        {},
      ),
    ).rejects.toThrow(/does not support appended system prompts/i);

    // Capable task agent receives appended charter.
    const result = (await openHook(
      {
        request: {
          agentId: "a3",
          provider: "claude",
          purpose: "interactive",
          labels: { "firstmate.role": "task", "firstmate.task": "demo-a1b2" },
          capabilities: { appendSystemPrompt: true },
          appendSystemPrompt: ["existing"],
        },
      },
      {},
    )) as { appendSystemPrompt: string[] };
    expect(result.appendSystemPrompt[0]).toBe("existing");
    expect(result.appendSystemPrompt[1]).toContain("demo-a1b2");
    expect(result.appendSystemPrompt).toHaveLength(2);

    // On Cheapskate the agent is also told that the backend it inspects is not itself.
    const onCheapskate = (await openHook(
      {
        request: {
          agentId: "a4",
          provider: "cheapskate",
          purpose: "interactive",
          labels: { "firstmate.role": "task", "firstmate.task": "demo-a1b2" },
          capabilities: { appendSystemPrompt: true },
        },
      },
      {},
    )) as { appendSystemPrompt: string[] };
    expect(onCheapskate.appendSystemPrompt).toHaveLength(2);
    expect(onCheapskate.appendSystemPrompt[1]).toContain("cheapskate.owner");
  });
});

describe("task creation, desks, queueing, retries, delete, model change, and activity", { timeout: 20_000 }, () => {
  it("creates desk with here.json, records agent before create, sets fallback systemPrompt, and opens", async () => {
    const fake = makeFakePaseo();
    const renamed: Array<[string, string]> = [];
    let cfg = makeConfig({ tasksProvider: "claude/claude-sonnet-4-5", tasksModeId: "default" });
    const readConfig = async () => cfg;

    const created = await createTaskAndLaunch(
      fake.paseo,
      readConfig,
      tasksRoot,
      { channel: "general", brief: "Plan the raised beds\nWith drip lines.", later: false, from: "screen" },
      {
        createProjectDir: async () => "prj_tasks",
        renameProjectDir: async (id, name) => {
          renamed.push([id, name]);
        },
        userHome: join(tempRoot, "no-user"),
      },
    );

    expect(created.lifecycle).toBe("open");
    expect(created.title).toBe("Plan the raised beds");
    expect(created.agentId).toBeTruthy();
    expect(renamed).toEqual([["prj_tasks", "FirstMate Tasks"]]);
    expect(fake.createdWorkspaces[0]).toMatchObject({
      source: { kind: "directory", path: join(desksRoot, created.id), projectId: "prj_tasks" },
    });
    const here = JSON.parse(await readFile(join(desksRoot, created.id, "here.json"), "utf8"));
    expect(here).toEqual({ task: created.id, folder: created.folder, channel: "general" });

    expect(fake.createdAgents[0]).toMatchObject({
      agentId: created.agentId,
      labels: { "firstmate.role": "task", "firstmate.task": created.id },
      config: {
        provider: "claude/claude-sonnet-4-5",
        modeId: "default",
        systemPrompt: TASK_FALLBACK_SYSTEM_PROMPT,
      },
    });
  });

  it("recovers cleanly when saved tasksProjectId is missing", async () => {
    const fake = makeFakePaseo({
      createWorkspaceError: (input) => {
        const src = input.source as { projectId?: string };
        return src.projectId === "prj_deleted" ? new Error("Unknown project: prj_deleted") : null;
      },
    });
    const cfg = makeConfig({ tasksProvider: "codex/gpt-5.4", tasksModeId: "full-access", tasksProjectId: "prj_deleted" });
    const created = await createTaskAndLaunch(
      fake.paseo,
      async () => cfg,
      tasksRoot,
      { channel: "general", brief: "Recover project", later: false, from: "screen" },
      {
        createProjectDir: async () => "prj_fresh",
        renameProjectDir: async () => {},
        userHome: join(tempRoot, "no-user"),
      },
    );
    expect(created.lifecycle).toBe("open");
    expect(fake.createdWorkspaces).toHaveLength(2);
    expect((fake.createdWorkspaces[1]!.source as { projectId: string }).projectId).toBe("prj_fresh");
  });

  it("respects later toggle and tasksLimit, drains limit-queued FIFO while keeping later tasks queued", async () => {
    const fake = makeFakePaseo();
    const cfg = makeConfig({ tasksLimit: 1, tasksProvider: "codex/gpt-5.4", tasksModeId: "full-access" });
    const runtimeRef = { map: {} as Record<string, { agent: string }> };
    const hooks = {
      createProjectDir: async () => "prj_tasks",
      renameProjectDir: async () => {},
      userHome: join(tempRoot, "no-user"),
      collectRuntime: async () => runtimeRef.map,
    };

    const t1 = await createTaskAndLaunch(
      fake.paseo,
      async () => cfg,
      tasksRoot,
      { channel: "general", brief: "First task", later: false, from: "screen" },
      hooks,
    );
    expect(t1.lifecycle).toBe("open");
    runtimeRef.map = { [t1.id]: { agent: "running" } };

    const tLater = await createTaskAndLaunch(
      fake.paseo,
      async () => cfg,
      tasksRoot,
      { channel: "general", brief: "Later task", later: true, from: "screen" },
      hooks,
    );
    const tQueued = await createTaskAndLaunch(
      fake.paseo,
      async () => cfg,
      tasksRoot,
      { channel: "general", brief: "Queued by limit", later: false, from: "screen" },
      hooks,
    );
    expect(tLater.lifecycle).toBe("queued");
    expect(tQueued.lifecycle).toBe("queued");

    // Free capacity -> only tQueued drains; tLater stays queued.
    runtimeRef.map = {};
    const drained = await drainTaskQueue(fake.paseo, async () => cfg, tasksRoot, hooks);
    expect(drained).toEqual([tQueued.id]);

    const afterDrainLater = await runFmTasks(tasksRoot, ["task", "show", tLater.id]);
    expect((afterDrainLater.task as { lifecycle: string }).lifecycle).toBe("queued");

    // Explicit Start launches tLater.
    const startedLater = await startQueuedTask(fake.paseo, async () => cfg, tasksRoot, tLater.id, hooks);
    expect(startedLater.lifecycle).toBe("open");
  }, 15_000);

  it("retries without duplicate agents and deletes failed starting tasks cleanly", async () => {
    let failOnce = true;
    const fake = makeFakePaseo({
      createAgentImpl: async () => {
        if (failOnce) {
          failOnce = false;
          throw new Error("auto mode is not supported on Haiku");
        }
      },
    });
    const cfg = makeConfig({ tasksProvider: "claude/claude-haiku-4-5", tasksModeId: "auto" });
    const hooks = {
      createProjectDir: async () => "prj_tasks",
      renameProjectDir: async () => {},
      userHome: join(tempRoot, "no-user"),
    };

    const failed = await createTaskAndLaunch(
      fake.paseo,
      async () => cfg,
      tasksRoot,
      { channel: "general", brief: "Fail then retry", later: false, from: "screen" },
      hooks,
    );
    expect(failed.state).toBe("needs-you");
    expect(failed.error).toContain("Haiku");
    const firstAgentId = failed.agentId;

    // Retry mints a fresh agentId because Paseo's CreationService permanently claims failed ids,
    // moves the previous id to pastAgentIds, and leaves only one live agent.
    const retried = await retryFailedTask(fake.paseo, async () => cfg, tasksRoot, failed.id, hooks);
    expect(retried.lifecycle).toBe("open");
    expect(retried.agentId).not.toBe(firstAgentId);
    expect(retried.pastAgentIds).toContain(firstAgentId);
    expect(fake.agents.size).toBe(1);

    // Crash recovery: if a live agent already exists in Paseo when retrying, adopt it without calling create again.
    failOnce = true;
    const crashed = await createTaskAndLaunch(
      fake.paseo,
      async () => cfg,
      tasksRoot,
      { channel: "general", brief: "Recover live agent", later: false, from: "screen" },
      hooks,
    );
    expect(crashed.lifecycle).toBe("starting");
    expect(crashed.agentId).toBeTruthy();
    const preExistingId = crashed.agentId!;
    fake.agents.set(
      preExistingId,
      makeAgent({
        id: preExistingId,
        workspaceId: crashed.workspaceId!,
        cwd: join(desksRoot, crashed.id),
        provider: "claude",
        model: "claude-haiku-4-5",
        currentModeId: "auto",
        labels: { "firstmate.role": "task", "firstmate.task": crashed.id },
      }),
    );
    const createsBeforeAdopt = fake.createdAgents.length;
    const adopted = await retryFailedTask(fake.paseo, async () => cfg, tasksRoot, crashed.id, hooks);
    expect(adopted.lifecycle).toBe("open");
    expect(adopted.agentId).toBe(preExistingId);
    expect(fake.createdAgents).toHaveLength(createsBeforeAdopt);

    // Delete a failed starting task.
    failOnce = true;
    const doom = await createTaskAndLaunch(
      fake.paseo,
      async () => cfg,
      tasksRoot,
      { channel: "general", brief: "Delete me", later: false, from: "screen" },
      hooks,
    );
    expect(doom.lifecycle).toBe("starting");
    expect(doom.error).not.toBeNull();
    expect(existsSync(join(desksRoot, doom.id))).toBe(true);

    const deleted = await deleteFailedTask(fake.paseo, async () => cfg, tasksRoot, doom.id, hooks);
    expect(deleted.id).toBe(doom.id);
    expect(existsSync(join(desksRoot, doom.id))).toBe(false);
    expect(existsSync(deleted.trashed)).toBe(true);
  }, 15_000);

  it("changes model, sends question prompts, and logs user messages + turns + steps without duplicates", async () => {
    const fake = makeFakePaseo();
    const switched: string[] = [];
    const tracker = new TaskActivityTracker();
    const cfg = makeConfig({ tasksProvider: "claude/claude-sonnet-4-5", tasksModeId: "bypassPermissions" });
    const hooks = {
      createProjectDir: async () => "prj_tasks",
      renameProjectDir: async () => {},
      userHome: join(tempRoot, "no-user"),
      markMessageLogged: (agentId: string, msgId: string) => tracker.markMessageLogged(agentId, msgId),
      modelSwitcher: {
        setModel: async (_agentId: string, modelId: string | null) => {
          switched.push(`model:${modelId}`);
        },
        switchProvider: async (input: { provider: string; model: string | null }) => {
          switched.push(`provider:${input.provider}/${input.model}`);
        },
      },
    };

    const task = await createTaskAndLaunch(
      fake.paseo,
      async () => cfg,
      tasksRoot,
      { channel: "general", brief: "Irrigation task", later: false, from: "screen" },
      hooks,
    );
    const updated = await changeTaskAgentModel(
      fake.paseo,
      async () => cfg,
      tasksRoot,
      task.id,
      "claude/claude-haiku-4-5",
      hooks,
    );
    expect(switched).toEqual(["model:claude-haiku-4-5"]);
    expect(updated.model).toBe("claude-haiku-4-5");

    const onCheapskate = await changeTaskAgentModel(
      fake.paseo,
      async () => makeConfig(),
      tasksRoot,
      task.id,
      "cheapskate/cheapskate",
      hooks,
    );
    expect(switched.at(-1)).toBe("provider:cheapskate/cheapskate");
    expect(onCheapskate.provider).toBe("cheapskate");
    switched.length = 0;

    // Switching to a provider that does not offer explicit tasksModeId is refused.
    await expect(
      changeTaskAgentModel(
        fake.paseo,
        async () => cfg,
        tasksRoot,
        task.id,
        "codex/gpt-5.4",
        hooks,
      ),
    ).rejects.toThrow(/not offered/i);

    await sendTaskAgentPrompt(fake.paseo, tasksRoot, task.id, "Use the drip line", hooks);
    expect(fake.sent).toHaveLength(1);
    const actionMsgId = (fake.sent[0]!.opts as { messageId: string }).messageId;

    tracker.rememberAgent(task.agentId!, { "firstmate.role": "task", "firstmate.task": task.id });
    const drained = vi.fn();
    await tracker.recordTurnAfter({
      paseo: fake.paseo,
      tasksRoot,
      agentId: task.agentId!,
      turnId: "t1",
      outcome: { kind: "completed" },
      onCapacityChanged: drained,
      readTurn: async () =>
        [
          { seqStart: 2, seqEnd: 2, turnId: "t1", item: { type: "user_message", text: "Use the drip line", clientMessageId: actionMsgId } },
          { seqStart: 3, seqEnd: 3, turnId: "t1", item: { type: "user_message", text: "<paseo-system>worker done</paseo-system>" } },
          { seqStart: 4, seqEnd: 4, turnId: "t1", item: { type: "todo", items: [{ text: "Size drip line", completed: true }] } },
          { seqStart: 5, seqEnd: 5, turnId: "t1", item: { type: "assistant_message", text: "Drip line selected." } },
        ] as unknown as TimelineEntry[],
    });

    expect(drained).toHaveBeenCalledTimes(1);
    const shown = await runFmTasks(tasksRoot, ["task", "show", task.id, "--activity"]);
    const activity = (shown.task as { activity: Array<Record<string, unknown>> }).activity;
    const messageEvents = activity.filter((e) => e.type === "message");
    expect(messageEvents).toHaveLength(1);
    expect(messageEvents[0]!.text).toBe("Use the drip line");
    const turnEvent = activity.find((e) => e.type === "turn")!;
    expect(turnEvent.text).toBe("Drip line selected.");
    expect(turnEvent.steps).toEqual([{ text: "Size drip line", status: "completed", detail: null }]);
  }, 15_000);

  it("pages backward via startCursor when a newer queued turn already took the tail", async () => {
    const fake = makeFakePaseo();
    const tracker = new TaskActivityTracker();
    const cfg = makeConfig({ tasksProvider: "codex/gpt-5.4", tasksModeId: "full-access" });
    const hooks = {
      createProjectDir: async () => "prj_tasks",
      renameProjectDir: async () => {},
      userHome: join(tempRoot, "no-user"),
    };

    const task = await createTaskAndLaunch(
      fake.paseo,
      async () => cfg,
      tasksRoot,
      { channel: "general", brief: "Lookback task", later: false, from: "screen" },
      hooks,
    );
    const agentId = task.agentId!;
    const refetch = vi.fn(async (opts: { direction?: string; cursor?: { epoch: string; seq: number } }) => {
      if (opts.direction === "tail") {
        return {
          epoch: "e1",
          hasOlder: true,
          startCursor: { epoch: "e1", seq: 10 },
          entries: [
            { seqStart: 10, seqEnd: 10, turnId: "t2", item: { type: "user_message", text: "<paseo-system>agent_finished</paseo-system>" } },
            { seqStart: 11, seqEnd: 11, turnId: "t2", item: { type: "assistant_message", text: "Handling notification." } },
          ] as unknown as TimelineEntry[],
        };
      }
      if (opts.direction === "before" && opts.cursor?.seq === 10) {
        return {
          epoch: "e1",
          hasOlder: true,
          startCursor: { epoch: "e1", seq: 4 },
          entries: [
            { seqStart: 4, seqEnd: 4, turnId: "t1", item: { type: "user_message", text: "Finish the report", clientMessageId: "msg-t1" } },
            { seqStart: 5, seqEnd: 5, turnId: "t1", item: { type: "todo", items: [{ text: "Write report", status: "completed", completed: true }] } },
            { seqStart: 6, seqEnd: 6, turnId: "t1", item: { type: "assistant_message", text: "Ready for review." } },
          ] as unknown as TimelineEntry[],
        };
      }
      if (opts.direction === "before" && opts.cursor?.seq === 4) {
        return {
          epoch: "e1",
          hasOlder: false,
          startCursor: { epoch: "e1", seq: 1 },
          entries: [
            { seqStart: 1, seqEnd: 1, turnId: "t0", item: { type: "user_message", text: "Initial brief" } },
          ] as unknown as TimelineEntry[],
        };
      }
      throw new Error(`Unexpected refetch: ${JSON.stringify(opts)}`);
    });

    const origRef = fake.paseo.agents.ref.bind(fake.paseo.agents);
    const pagedPaseo = {
      ...fake.paseo,
      agents: {
        ...fake.paseo.agents,
        ref(id: string) {
          const handle = origRef(id);
          return { ...handle, timeline: { refetch } };
        },
      },
    } as unknown as PaseoApi;

    tracker.rememberAgent(agentId, { "firstmate.role": "task", "firstmate.task": task.id });
    await tracker.recordTurnAfter({
      paseo: pagedPaseo,
      tasksRoot,
      agentId,
      turnId: "t1",
      outcome: { kind: "completed" },
    });

    expect(refetch).toHaveBeenNthCalledWith(1, {
      direction: "tail",
      limit: 1,
      projection: "projected",
      wholeTurns: true,
    });
    expect(refetch).toHaveBeenNthCalledWith(2, {
      direction: "before",
      cursor: { epoch: "e1", seq: 10 },
      limit: 1,
      projection: "projected",
      wholeTurns: true,
    });

    const shown = await runFmTasks(tasksRoot, ["task", "show", task.id, "--activity"]);
    const activity = (shown.task as { activity: Array<Record<string, unknown>> }).activity;
    const messageEvents = activity.filter((e) => e.type === "message");
    expect(messageEvents).toHaveLength(1);
    expect(messageEvents[0]!.text).toBe("Finish the report");
    const turnEvent = activity.find((e) => e.type === "turn")!;
    expect(turnEvent.text).toBe("Ready for review.");
    expect(turnEvent.steps).toEqual([{ text: "Write report", status: "completed", detail: null }]);
  }, 15_000);

  it("reassembles a multi-page turn in chronological order and stops at an older turn", async () => {
    const fake = makeFakePaseo();
    const tracker = new TaskActivityTracker();
    const cfg = makeConfig({ tasksProvider: "codex/gpt-5.4", tasksModeId: "full-access" });
    const hooks = {
      createProjectDir: async () => "prj_tasks",
      renameProjectDir: async () => {},
      userHome: join(tempRoot, "no-user"),
    };

    const task = await createTaskAndLaunch(
      fake.paseo,
      async () => cfg,
      tasksRoot,
      { channel: "general", brief: "Multi-page task", later: false, from: "screen" },
      hooks,
    );
    const agentId = task.agentId!;
    const refetch = vi.fn(async (opts: { direction?: string; cursor?: { epoch: string; seq: number } }) => {
      if (opts.direction === "tail") {
        return {
          epoch: "e1",
          hasOlder: true,
          startCursor: { epoch: "e1", seq: 6 },
          entries: [
            { seqStart: 6, seqEnd: 6, turnId: "t1", item: { type: "todo", items: [{ text: "Run tests", status: "completed", completed: true }] } },
            { seqStart: 7, seqEnd: 7, turnId: "t1", item: { type: "assistant_message", text: "All checks passed." } },
          ] as unknown as TimelineEntry[],
        };
      }
      if (opts.direction === "before" && opts.cursor?.seq === 6) {
        return {
          epoch: "e1",
          hasOlder: true,
          startCursor: { epoch: "e1", seq: 2 },
          entries: [
            { seqStart: 2, seqEnd: 2, turnId: "t0", item: { type: "user_message", text: "Older turn message" } },
            { seqStart: 3, seqEnd: 3, turnId: "t1", item: { type: "user_message", text: "Verify everything", clientMessageId: "msg-multi" } },
            { seqStart: 4, seqEnd: 4, turnId: "t1", item: { type: "todo", items: [{ text: "Run tests", status: "in_progress", completed: false }] } },
            { seqStart: 5, seqEnd: 5, turnId: "t1", item: { type: "assistant_message", text: "Running checks." } },
          ] as unknown as TimelineEntry[],
        };
      }
      throw new Error(`Should have stopped at t0, got: ${JSON.stringify(opts)}`);
    });

    const origRef = fake.paseo.agents.ref.bind(fake.paseo.agents);
    const pagedPaseo = {
      ...fake.paseo,
      agents: {
        ...fake.paseo.agents,
        ref(id: string) {
          const handle = origRef(id);
          return { ...handle, timeline: { refetch } };
        },
      },
    } as unknown as PaseoApi;

    tracker.rememberAgent(agentId, { "firstmate.role": "task", "firstmate.task": task.id });
    await tracker.recordTurnAfter({
      paseo: pagedPaseo,
      tasksRoot,
      agentId,
      turnId: "t1",
      outcome: { kind: "completed" },
    });

    expect(refetch).toHaveBeenCalledTimes(2);
    const shown = await runFmTasks(tasksRoot, ["task", "show", task.id, "--activity"]);
    const activity = (shown.task as { activity: Array<Record<string, unknown>> }).activity;
    const messageEvents = activity.filter((e) => e.type === "message");
    expect(messageEvents).toHaveLength(1);
    expect(messageEvents[0]!.text).toBe("Verify everything");
    const turnEvent = activity.find((e) => e.type === "turn")!;
    expect(turnEvent.text).toBe("All checks passed.");
    expect(turnEvent.steps).toEqual([{ text: "Run tests", status: "completed", detail: null }]);

    // Verify untagged opening prompt row is preserved on a single-turn page,
    // while mixed-turn pages include only entries tagged with turnId.
    const singlePage = [
      { seqStart: 1, seqEnd: 1, item: { type: "user_message", text: "Untagged prompt" } },
      { seqStart: 2, seqEnd: 2, turnId: "t1", item: { type: "assistant_message", text: "Done." } },
    ] as unknown as TimelineEntry[];
    expect(turnEntriesFor(singlePage, "t1")).toHaveLength(2);

    const mixedPage = [
      { seqStart: 1, seqEnd: 1, turnId: "t0", item: { type: "assistant_message", text: "Old." } },
      { seqStart: 2, seqEnd: 2, item: { type: "user_message", text: "Untagged gap" } },
      { seqStart: 3, seqEnd: 3, turnId: "t1", item: { type: "assistant_message", text: "Current." } },
    ] as unknown as TimelineEntry[];
    expect(turnEntriesFor(mixedPage, "t1").map((e) => e.seqStart)).toEqual([3]);
  }, 15_000);

  it("stops lookback cleanly on epoch change or non-decreasing cursor", async () => {
    const makePagedPaseo = (refetch: ReturnType<typeof vi.fn>) =>
      ({
        agents: { ref: () => ({ timeline: { refetch } }) },
      }) as unknown as PaseoApi;

    // 1. Page epoch changes from "e1" to "e2"
    const epochChangeRefetch = vi.fn(async (opts: { direction?: string }) => {
      if (opts.direction === "tail") {
        return {
          epoch: "e1",
          hasOlder: true,
          startCursor: { epoch: "e1", seq: 10 },
          entries: [{ seqStart: 10, seqEnd: 10, turnId: "t2", item: { type: "assistant_message", text: "New." } }],
        };
      }
      return {
        epoch: "e2",
        hasOlder: true,
        startCursor: { epoch: "e2", seq: 5 },
        entries: [{ seqStart: 5, seqEnd: 5, turnId: "t1", item: { type: "assistant_message", text: "Wrong epoch." } }],
      };
    });
    expect(await readTaskTurnEntries(makePagedPaseo(epochChangeRefetch), "a1", "t1")).toEqual([]);
    expect(epochChangeRefetch).toHaveBeenCalledTimes(2);

    // 2. startCursor epoch mismatches tail page epoch
    const cursorEpochRefetch = vi.fn(async () => ({
      epoch: "e1",
      hasOlder: true,
      startCursor: { epoch: "e2", seq: 10 },
      entries: [{ seqStart: 10, seqEnd: 10, turnId: "t2", item: { type: "assistant_message", text: "New." } }],
    }));
    expect(await readTaskTurnEntries(makePagedPaseo(cursorEpochRefetch), "a1", "t1")).toEqual([]);
    expect(cursorEpochRefetch).toHaveBeenCalledTimes(1);

    // 3. Non-decreasing cursor (equal seq: 10 after 10)
    const equalCursorRefetch = vi.fn(async (opts: { direction?: string }) => ({
      epoch: "e1",
      hasOlder: true,
      startCursor: { epoch: "e1", seq: 10 },
      entries: [{ seqStart: 10, seqEnd: 10, turnId: opts.direction === "tail" ? "t2" : "t3", item: { type: "assistant_message", text: "Still not t1." } }],
    }));
    expect(await readTaskTurnEntries(makePagedPaseo(equalCursorRefetch), "a1", "t1")).toEqual([]);
    expect(equalCursorRefetch).toHaveBeenCalledTimes(2);

    // 4. Non-decreasing cursor (increasing seq: 12 after 10)
    const increasingCursorRefetch = vi.fn(async (opts: { direction?: string }) => ({
      epoch: "e1",
      hasOlder: true,
      startCursor: { epoch: "e1", seq: opts.direction === "tail" ? 10 : 12 },
      entries: [{ seqStart: 10, seqEnd: 10, turnId: opts.direction === "tail" ? "t2" : "t3", item: { type: "assistant_message", text: "Still not t1." } }],
    }));
    expect(await readTaskTurnEntries(makePagedPaseo(increasingCursorRefetch), "a1", "t1")).toEqual([]);
    expect(increasingCursorRefetch).toHaveBeenCalledTimes(2);
  });
});

describe("a task whose brief is its first chat message", { timeout: 30_000 }, () => {
  const hooks = () => ({
    createProjectDir: async () => "prj_tasks",
    renameProjectDir: async () => {},
    userHome: join(tempRoot, "no-user"),
    setAgentTitle: vi.fn(async () => {}),
  });

  const userMessage = (text: string, extra: Record<string, unknown> = {}) =>
    ({ seqStart: 1, seqEnd: 1, turnId: "t1", item: { type: "user_message", text, ...extra } }) as unknown as TimelineEntry;

  async function open() {
    const fake = makeFakePaseo();
    const h = hooks();
    const readConfig = async () => makeConfig({ tasksProvider: "claude/claude-sonnet-4-5", tasksModeId: "bypassPermissions" });
    const task = await createTaskAndLaunch(
      fake.paseo,
      readConfig,
      tasksRoot,
      { channel: "general", brief: "", awaitBrief: true, later: false, from: "screen" },
      h,
    );
    const capture = () => captureFirstMessage(fake.paseo, readConfig, tasksRoot, task.id, h);
    const brief = () => readFile(join(task.folder, "brief.md"), "utf8");
    return { fake, h, readConfig, task, capture, brief };
  }

  it("starts the agent with no prompt and records nothing until the captain writes", async () => {
    const { fake, task, capture, brief } = await open();
    expect(task).toMatchObject({ lifecycle: "open", awaitingBrief: true, title: "New task", state: "waiting" });
    expect(fake.createdAgents).toHaveLength(1);
    expect(fake.createdAgents[0]).not.toHaveProperty("prompt");
    expect(fake.createdAgents[0]).not.toHaveProperty("clientMessageId");
    expect(fake.sent).toEqual([]);
    expect(await capture()).toBe(true);
    expect((await brief()).trim()).toBe("");
  });

  it("records the first message of the captain, its images and a title, once", async () => {
    const { fake, h, task, capture, brief } = await open();
    const upload = join(tempRoot, "bed.png");
    await writeFile(upload, "png bytes");
    fake.timelines.set(task.agentId!, [
      userMessage("Carry on.", { clientMessageId: "firstmate-task-lifecycle-1" }),
      userMessage("Water the raised beds", { images: [{ path: upload }] }),
      userMessage("And the roses"),
    ]);

    expect(await capture()).toBe(false);
    const written = await brief();
    expect(written).toContain("Water the raised beds");
    expect(written).not.toContain("roses");
    expect(written).not.toContain("Carry on");
    expect(written).toContain("- files/attachments/bed.png");
    expect(await readFile(join(task.folder, "files", "attachments", "bed.png"), "utf8")).toBe("png bytes");
    expect(h.setAgentTitle).toHaveBeenCalledWith(task.agentId, "Water the raised beds");
    const shown = await runFmTasks(tasksRoot, ["task", "show", task.id]);
    expect(shown.task).toMatchObject({ title: "Water the raised beds" });
    expect(shown.task).not.toHaveProperty("awaitingBrief", true);

    expect(await capture()).toBe(false);
    expect(await brief()).toBe(written);
    expect(h.setAgentTitle).toHaveBeenCalledTimes(1);
  });

  it("points at the attachments folder when the message has no words", async () => {
    const { fake, task, capture, brief } = await open();
    fake.timelines.set(task.agentId!, [userMessage("")]);
    expect(await capture()).toBe(false);
    expect(await brief()).toContain("Look at the attached files.");
    expect(await brief()).toContain("files/attachments/");
  });

  it("restarts silently before the message, and from the brief after one that was never seen", async () => {
    const { fake, h, readConfig, task } = await open();
    const again = await restartTaskAgent(fake.paseo, readConfig, tasksRoot, task.id, h);
    expect(again.awaitingBrief).toBe(true);
    expect(fake.createdAgents[1]).not.toHaveProperty("prompt");

    // The first agent's chat is still read after it was replaced.
    fake.timelines.set(task.agentId!, [userMessage("Water the raised beds")]);
    const after = await restartTaskAgent(fake.paseo, readConfig, tasksRoot, task.id, h);
    expect(after.awaitingBrief).not.toBe(true);
    expect(String(fake.createdAgents[2]!.prompt)).toContain("Water the raised beds");
  });

  it("refuses to speak to it first, and lets it be deleted", async () => {
    const { fake, h, readConfig, task } = await open();
    await expect(pauseTask(fake.paseo, readConfig, tasksRoot, task.id, h)).rejects.toThrow("not been sent a message");
    await expect(finishTask(fake.paseo, readConfig, tasksRoot, task.id, h)).rejects.toThrow("not been sent a message");
    await expect(sendTaskAgentPrompt(fake.paseo, tasksRoot, task.id, "Go", h)).rejects.toThrow("first message");
    expect(fake.sent).toEqual([]);

    await deleteFailedTask(fake.paseo, readConfig, tasksRoot, task.id, h);
    expect(existsSync(task.folder)).toBe(false);
    expect(fake.archivedAgents).toContain(task.agentId);
  });
});

describe("the one unused chat a channel keeps for Add a task", { timeout: 30_000 }, () => {
  const hooks = () => ({
    createProjectDir: async () => "prj_tasks",
    renameProjectDir: async () => {},
    userHome: join(tempRoot, "no-user"),
    setAgentTitle: vi.fn(async () => {}),
  });
  const readConfig = async () => makeConfig({ tasksProvider: "claude/claude-sonnet-4-5", tasksModeId: "bypassPermissions" });

  /** Fresh hooks each time, as for a plugin that has just started: nothing is remembered in memory. */
  const ask = (fake: ReturnType<typeof makeFakePaseo>, extra: { channel?: string; retry?: boolean } = {}) =>
    createTaskAndLaunch(
      fake.paseo,
      readConfig,
      tasksRoot,
      { channel: "general", brief: "", awaitBrief: true, later: false, from: "screen", ...extra },
      hooks(),
    );

  const taskFolders = async (channel = "general") =>
    (await readdir(join(tasksRoot, channel), { withFileTypes: true })).filter((entry) => entry.isDirectory()).length;

  const write = (fake: ReturnType<typeof makeFakePaseo>, agentId: string, text: string) =>
    fake.timelines.set(agentId, [
      { seqStart: 1, seqEnd: 1, turnId: "t1", item: { type: "user_message", text } } as unknown as TimelineEntry,
    ]);

  const setAgent = (fake: ReturnType<typeof makeFakePaseo>, agentId: string, patch: Record<string, unknown>) =>
    Object.assign(fake.agents.get(agentId)!, patch);

  it("returns the same task and agent every time it is asked for", async () => {
    const fake = makeFakePaseo();
    const first = await ask(fake);
    for (let again = 0; again < 3; again += 1) {
      expect(await ask(fake)).toMatchObject({ id: first.id, agentId: first.agentId, error: null });
    }
    expect(fake.createdAgents).toHaveLength(1);
    expect(await taskFolders()).toBe(1);
  });

  it("makes one task for requests that arrive together", async () => {
    const fake = makeFakePaseo();
    const answers = await Promise.all([ask(fake), ask(fake), ask(fake), ask(fake)]);
    expect(new Set(answers.map((task) => task.id)).size).toBe(1);
    expect(fake.createdAgents).toHaveLength(1);
    expect(await taskFolders()).toBe(1);
  });

  it("keeps one for each channel", async () => {
    const fake = makeFakePaseo();
    await runFmTasks(tasksRoot, ["init"]);
    await createTaskChannel(tasksRoot, { name: "Garden", icon: "sprout", purpose: "" });
    const general = await ask(fake);
    const garden = await ask(fake, { channel: "garden" });
    expect(garden).toMatchObject({ channel: "garden" });
    expect(garden.id).not.toBe(general.id);
    expect((await ask(fake)).id).toBe(general.id);
    expect((await ask(fake, { channel: "garden" })).id).toBe(garden.id);
    expect(fake.createdAgents).toHaveLength(2);

    // Nobody can see it, so it does not keep the channel from being archived; and it is not offered there.
    await archiveTaskChannel(tasksRoot, { slug: "garden", archived: true });
    await expect(ask(fake, { channel: "garden" })).rejects.toThrow("archived");
    expect(await taskFolders("garden")).toBe(1);
  });

  it("is not listed, counted or indexed as a task, and takes no slot of the limit", async () => {
    const fake = makeFakePaseo();
    const spare = await ask(fake);
    const overview = await loadTasksOverview(tasksRoot, { [spare.id]: { agent: "error" } }, true, { limit: 1 });
    expect(overview).toMatchObject({ tasks: [], needsUser: 0, spareIds: [spare.id] });
    expect(overview.atLimit).toBeUndefined();
    expect(await readFile(join(tasksRoot, ".index.md"), "utf8")).not.toContain(spare.id);
  });

  it("becomes a task with its first message, even one nothing has read yet, and a new one takes its place", async () => {
    const fake = makeFakePaseo();
    const first = await ask(fake);
    write(fake, first.agentId!, "Water the raised beds");

    const second = await ask(fake);
    expect(second.id).not.toBe(first.id);
    expect(second.awaitingBrief).toBe(true);
    const overview = await loadTasksOverview(tasksRoot);
    expect(overview.tasks).toMatchObject([{ id: first.id, title: "Water the raised beds" }]);
    expect(overview.spareIds).toEqual([second.id]);
    expect((await ask(fake)).id).toBe(second.id);
    expect(fake.createdAgents).toHaveLength(2);
  });

  it("is still offered when its agent reads closed, as every agent does after a daemon restart", async () => {
    const fake = makeFakePaseo();
    const first = await ask(fake);
    setAgent(fake, first.agentId!, { status: "closed" });
    expect(await ask(fake)).toMatchObject({ id: first.id, agentId: first.agentId });
    expect(fake.createdAgents).toHaveLength(1);
  });

  it.each([
    ["archived", (fake: ReturnType<typeof makeFakePaseo>, id: string) => void setAgent(fake, id, { archivedAt: "2026-12-30T15:00:00Z" })],
    ["gone", (fake: ReturnType<typeof makeFakePaseo>, id: string) => void fake.agents.delete(id)],
  ])("gets a new agent under the same task when its agent is %s", async (_case, lose) => {
    const fake = makeFakePaseo();
    const first = await ask(fake);
    lose(fake, first.agentId!);
    const second = await ask(fake);
    expect(second).toMatchObject({ id: first.id, error: null });
    expect(second.agentId).not.toBe(first.agentId);
    expect((await ask(fake)).agentId).toBe(second.agentId);
    expect(fake.createdAgents).toHaveLength(2);
    expect(await taskFolders()).toBe(1);
  });

  it("is not tried again after failing to start until Add is pressed", async () => {
    let broken = true;
    const fake = makeFakePaseo({
      createAgentImpl: async () => {
        if (broken) throw new Error("provider offline");
      },
    });
    const first = await ask(fake);
    expect(first.error).toContain("provider offline");
    for (let again = 0; again < 3; again += 1) {
      expect(await ask(fake)).toMatchObject({ id: first.id, error: first.error });
    }
    expect(fake.createdAgents).toHaveLength(1);

    broken = false;
    expect(await ask(fake, { retry: true })).toMatchObject({ id: first.id, error: null, lifecycle: "open" });
    expect(fake.createdAgents).toHaveLength(2);
    expect(await taskFolders()).toBe(1);
  });

  it("is not handed out while its agent is in error, and Add replaces that agent", async () => {
    const fake = makeFakePaseo();
    const first = await ask(fake);
    setAgent(fake, first.agentId!, { status: "error", lastError: "model not available" });
    expect(await ask(fake)).toMatchObject({ id: first.id, error: "model not available" });
    expect(fake.createdAgents).toHaveLength(1);
    expect(fake.archivedAgents).toEqual([]);

    const retried = await ask(fake, { retry: true });
    expect(retried).toMatchObject({ id: first.id, error: null });
    expect(retried.agentId).not.toBe(first.agentId);
    expect(await taskFolders()).toBe(1);
  });

  it("finishes starting one that a plugin restart cut short", async () => {
    const fake = makeFakePaseo();
    await runFmTasks(tasksRoot, ["init"]);
    const created = await runFmTasks(tasksRoot, ["task", "create", "--title", "New task", "--await-brief"]);
    const id = (created.task as { id: string }).id;
    expect(await ask(fake)).toMatchObject({ id, lifecycle: "open", error: null });
    expect(fake.createdAgents).toHaveLength(1);
    expect(await taskFolders()).toBe(1);
  });

  it("reuses one of the blank tasks already on disk and leaves the others as they are", async () => {
    const fake = makeFakePaseo();
    await runFmTasks(tasksRoot, ["init"]);
    const blanks: string[] = [];
    for (let number = 1; number <= 4; number += 1) {
      const created = await runFmTasks(tasksRoot, ["task", "create", "--title", "New task", "--await-brief"]);
      const id = (created.task as { id: string }).id;
      await runFmTasks(tasksRoot, ["task", "record-agent", id, "--agent-id", `old-${number}`]);
      await runFmTasks(tasksRoot, ["task", "opened", id]);
      fake.agents.set(`old-${number}`, makeAgent({ id: `old-${number}`, status: "closed" }));
      blanks.push(id);
    }

    const offered = await ask(fake);
    expect(blanks).toContain(offered.id);
    expect((await ask(fake)).id).toBe(offered.id);
    expect(await taskFolders()).toBe(4);
    expect(fake.createdAgents).toEqual([]);
    expect(fake.archivedAgents).toEqual([]);
    expect(fake.archivedWorkspaces).toEqual([]);
    const overview = await loadTasksOverview(tasksRoot);
    expect(overview.tasks).toEqual([]);
    expect(overview.spareIds?.sort()).toEqual([...blanks].sort());
  });

  it("has its chat read by the sweep, which is how a missed message brings it into the list", async () => {
    await runFmTasks(tasksRoot, ["init"]);
    const captureBrief = vi.fn(async () => {});
    const supervisor = new TaskSupervisor({
      isSupported: async () => true,
      tasksRoot: async () => tasksRoot,
      listTaskAgents: async () => [],
      overview: async () => ({ tasks: [], brokenTasks: [], spareIds: ["new-task-aaaa"] }),
      captureBrief,
      stall: { sweep: async () => {} } as never,
      notifier: { observe: async () => {}, stop() {} } as never,
    });
    const fake = makeFakePaseo();
    supervisor.remember(fake.paseo);
    await supervisor.sweep();
    expect(captureBrief).toHaveBeenCalledWith(fake.paseo, "new-task-aaaa");
    supervisor.stop();
  });
});
