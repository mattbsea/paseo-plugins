import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { CREW_LABELS, FirstmateConfigSchema, type FirstmateConfig } from "../../shared/fleet";
import type { PaseoAgent, PaseoApi, TimelineEntry } from "../host-types";
import { runFmTasks } from "./command";
import { createTaskAndLaunch, deriveTaskTitle as launchDeriveTaskTitle, startQueuedTask, type LaunchHooks } from "./launch";
import { parseProviderModel } from "./model";
import { TaskRequestsProcessor } from "./requests";
import {
  archiveTaskChannel,
  createTaskChannel,
  editTaskChannel,
  normalizeActivity,
  renameTaskChannel,
} from "./service";
import {
  MAX_FALLBACK_TITLE_CHARS,
  TaskTitleSummarizer,
  applySummarizedTaskTitle,
  cleanTitleText,
  deriveTaskTitle,
  needsTitleSummarization,
  parseSummarizedTitle,
  resolveTitlerCandidates,
} from "./title";

let tempRoot = "";
let homeDir = "";
let tasksRoot = "";
let desksRoot = "";
let fakePaseoHome = "";
const prevPaseoHome = process.env.PASEO_HOME;

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "fm-title-"));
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

function makeAgent(overrides: Partial<PaseoAgent> = {}): PaseoAgent {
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
      { id: "auto", label: "Auto" },
      { id: "bypassPermissions", label: "Bypass", isUnattended: true },
    ],
    thinkingOptionId: "medium",
    pendingPermissions: [],
    requiresAttention: false,
    lastError: null,
    updatedAt: "2026-12-31T12:00:00Z",
    archivedAt: null,
    labels: {},
    ...overrides,
  } as unknown as PaseoAgent;
}

interface FakePaseoOptions {
  agents?: Map<string, PaseoAgent>;
  modesByProvider?: Record<string, Array<{ id: string; label: string; isUnattended?: boolean }>>;
  modelsByProvider?: Record<
    string,
    Array<{
      id: string;
      label: string;
      legacy?: boolean;
      isSelectable?: boolean;
      thinkingOptions?: Array<{ id: string; label: string }>;
    }>
  >;
  waitForFinishImpl?: (
    agentId: string,
    agent: PaseoAgent,
    timeoutMs?: number,
  ) => Promise<{ status: "idle" | "error" | "permission" | "timeout"; lastMessage: string | null; error?: string | null }>;
  createAgentImpl?: (input: Record<string, unknown>) => Promise<void>;
  timelines?: Map<string, TimelineEntry[]>;
}

function makeFakePaseo(options: FakePaseoOptions = {}) {
  const agents = options.agents ?? new Map<string, PaseoAgent>();
  const workspaces = new Map<string, { id: string; projectId: string; cwd: string; title: string | null; archivedAt: string | null }>();
  const projects: Array<{ projectId: string; projectRootPath: string; projectCustomName: string | null }> = [];
  const timelines = options.timelines ?? new Map<string, TimelineEntry[]>();
  const createdAgents: Array<Record<string, unknown>> = [];
  const createdWorkspaces: Array<Record<string, unknown>> = [];
  const workspaceTitleUpdates: Array<{ workspaceId: string; title: string | null }> = [];
  const archivedAgents: string[] = [];
  const archivedWorkspaces: string[] = [];
  const modesByProvider = options.modesByProvider ?? {
    claude: [
      { id: "default", label: "Always Ask" },
      { id: "acceptEdits", label: "Accept File Edits" },
      { id: "auto", label: "Auto" },
      { id: "bypassPermissions", label: "Bypass", isUnattended: true },
    ],
    antigravity: [
      { id: "default", label: "Default" },
      { id: "allow-all", label: "Allow all", isUnattended: true },
    ],
    codex: [
      { id: "auto", label: "Default" },
      { id: "full-access", label: "Full Access", isUnattended: true },
    ],
  };
  const modelsByProvider = options.modelsByProvider ?? {
    claude: [
      { id: "claude-sonnet-4-5", label: "Sonnet", thinkingOptions: [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }] },
      { id: "claude-haiku-4-5", label: "Haiku 4.5", legacy: true, thinkingOptions: [{ id: "low", label: "Low" }] },
      { id: "claude-haiku-5-5", label: "Haiku 5.5", thinkingOptions: [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }] },
    ],
    antigravity: [
      { id: "gemini-pro-orchestrator", label: "Orchestrator", thinkingOptions: [{ id: "high", label: "High" }] },
      { id: "gemini-4-carbon", label: "Carbon", thinkingOptions: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] },
      { id: "gemini-4-hydrogen", label: "Hydrogen", thinkingOptions: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] },
    ],
    codex: [
      { id: "gpt-5.4", label: "GPT-5.4", thinkingOptions: [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }] },
      { id: "gpt-5.4-mini", label: "GPT-5.4 Mini", thinkingOptions: [{ id: "low", label: "Low" }] },
    ],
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
    async setTitle(title: string | null) {
      const ws = workspaces.get(id);
      if (ws) ws.title = title;
      workspaceTitleUpdates.push({ workspaceId: id, title });
      return { title };
    },
    async archive() {
      const ws = workspaces.get(id);
      if (ws) ws.archivedAt = "2026-12-31T15:00:00Z";
      archivedWorkspaces.push(id);
      return { requestId: "r", workspaceId: id, archivedAt: "2026-12-31T15:00:00Z", error: null };
    },
    agents: {
      async create(input: Record<string, unknown>) {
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
        const projectId = input.source.projectId ?? "prj_auto";
        const id = `wks-${wsSeq++}`;
        workspaces.set(id, {
          id,
          projectId,
          cwd: input.source.path,
          title: input.title ?? null,
          archivedAt: null,
        });
        if (!projects.some((p) => p.projectId === projectId)) {
          projects.push({ projectId, projectRootPath: desksRoot, projectCustomName: null });
        }
        return makeWsHandle(id);
      },
    },
    agents: {
      async list(input?: { filter?: { labels?: Record<string, string>; includeArchived?: boolean } }) {
        const wanted = input?.filter?.labels ?? {};
        const includeArchived = input?.filter?.includeArchived === true;
        const entries = [...agents.values()]
          .filter((agent) => includeArchived || agent.archivedAt === null || agent.archivedAt === undefined)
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
          async send() {},
          async archive() {
            const agent = agents.get(agentId);
            if (agent) (agent as { archivedAt: string | null }).archivedAt = "2026-12-31T15:00:00Z";
            archivedAgents.push(agentId);
            return { archivedAt: "2026-12-31T15:00:00Z" };
          },
          async waitForFinish(timeoutMs?: number) {
            const agent = agents.get(agentId);
            if (!agent) return { status: "error" as const, final: null, error: "missing", lastMessage: null };
            if (options.waitForFinishImpl) return options.waitForFinishImpl(agentId, agent, timeoutMs);
            return { status: "idle" as const, final: null, error: null, lastMessage: null };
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

  return {
    paseo,
    agents,
    workspaces,
    timelines,
    createdAgents,
    createdWorkspaces,
    workspaceTitleUpdates,
    archivedAgents,
    archivedWorkspaces,
  };
}

describe("title cleanup, fallback derivation, and summarization gating", () => {
  it("re-exports deriveTaskTitle from launch.ts and keeps explicit titles intact", () => {
    expect(launchDeriveTaskTitle).toBe(deriveTaskTitle);
    expect(deriveTaskTitle("Very long brief about something else", "  Explicit \uFFFC title\nline  ")).toBe(
      "Explicit title line",
    );
    expect(deriveTaskTitle("Brief", "x".repeat(160))).toHaveLength(140);
  });

  it("strips invisible chars, collapses duplicate stutters, and keeps short prompts unchanged", () => {
    expect(cleanTitleText("Hello\uFFFC\u200B\uFEFF\uFFFD\u0007  world\n\nagain")).toBe("Hello world again");
    expect(
      deriveTaskTitle("Summarize the the user\u2019s prompt \uFFFC and be be concise."),
    ).toBe("Summarize the user\u2019s prompt and be concise");
    expect(deriveTaskTitle("Plan the raised beds\nWith drip lines.")).toBe("Plan the raised beds");
    expect(deriveTaskTitle("Recover project")).toBe("Recover project");
    expect(deriveTaskTitle("First task")).toBe("First task");
    expect(deriveTaskTitle("Irrigation task")).toBe("Irrigation task");
    expect(deriveTaskTitle("\uFFFC\u200B   \n  ")).toBe("New task");
  });

  it("uses prose after bare URLs and formats bare URL-only briefs cleanly", () => {
    expect(
      deriveTaskTitle("https://github.com/ray-amjad/chief-of-staff\n\nFork this repo and add Paseo support"),
    ).toBe("Fork ray-amjad/chief-of-staff and add Paseo support");
    expect(
      deriveTaskTitle("https://github.com/owner/repo/pull/12\n\nReview this PR for regressions"),
    ).toBe("Review owner/repo#12 for regressions");
    expect(deriveTaskTitle("https://github.com/mattbsea/rv-smart-system/pull/20")).toBe(
      "mattbsea/rv-smart-system#20",
    );
    expect(deriveTaskTitle("https://gitlab.com/acme/widget.git")).toBe("acme/widget");
    expect(deriveTaskTitle("https://www.example.com/docs/getting-started/")).toBe(
      "example.com/docs/getting-started",
    );
  });

  it("strips polite prefixes, skips fenced code blocks, and clamps long prompts cleanly", () => {
    expect(deriveTaskTitle("Hey, can you please audit the irrigation valve wiring")).toBe(
      "Audit the irrigation valve wiring",
    );
    expect(deriveTaskTitle("Please refactor the task title fallback helper")).toBe(
      "Refactor the task title fallback helper",
    );
    expect(deriveTaskTitle("Please help")).toBe("Please help");
    expect(deriveTaskTitle("```ts\nconst ignored = true;\n```\n\nFix the sidebar badge count")).toBe(
      "Fix the sidebar badge count",
    );

    const sentenceLong =
      "Fix the notification badge count on mobile. Then update the docs and verify everything compiles cleanly across every workspace in the repository.";
    expect(deriveTaskTitle(sentenceLong)).toBe("Fix the notification badge count on mobile");

    const singleLong =
      "Investigate why queued tasks created during daemon startup are not immediately picking up the updated model selection and then add and verify";
    const clamped = deriveTaskTitle(singleLong);
    expect(clamped.length).toBeLessThanOrEqual(MAX_FALLBACK_TITLE_CHARS);
    expect(clamped.endsWith("…")).toBe(true);
    expect(clamped).not.toMatch(/\b(?:and|or|the|a|an|to|for|with|in|on|of)…$/i);
    // Ensure it never cuts mid-word.
    const withoutEllipsis = clamped.slice(0, -1);
    expect(singleLong.startsWith(withoutEllipsis)).toBe(true);
    expect(singleLong[withoutEllipsis.length]).toMatch(/[\s,;—–.-]/);
  });

  it("gates summarization to non-trivial prompts", () => {
    expect(needsTitleSummarization("")).toBe(false);
    expect(needsTitleSummarization("Recover project")).toBe(false);
    expect(needsTitleSummarization("First task")).toBe(false);
    expect(needsTitleSummarization("Five short words right here")).toBe(false);
    expect(needsTitleSummarization("Six short words are right here")).toBe(true);
    expect(needsTitleSummarization("a".repeat(37))).toBe(true);
    expect(needsTitleSummarization("https://github.com/a/b")).toBe(true);
    expect(needsTitleSummarization("Plan the raised beds\nWith drip lines.")).toBe(true);
  });
});

describe("parseSummarizedTitle", () => {
  it("normalizes plain, quoted, prefixed, and JSON outputs", () => {
    expect(parseSummarizedTitle("Add async task title summarization.")).toBe(
      "Add async task title summarization",
    );
    expect(parseSummarizedTitle('  "Fork chief-of-staff with Paseo support"  ')).toBe(
      "Fork chief-of-staff with Paseo support",
    );
    expect(parseSummarizedTitle("`Fix sidebar badge count`")).toBe("Fix sidebar badge count");
    expect(parseSummarizedTitle("\u201CFix rv-smart-system PR 20\u201D")).toBe("Fix rv-smart-system PR 20");
    expect(parseSummarizedTitle("Title: Summarize new task prompts")).toBe("Summarize new task prompts");
    expect(parseSummarizedTitle("Here is a concise title:\n\n**Fix login redirect loop.**")).toBe(
      "Fix login redirect loop",
    );
    expect(parseSummarizedTitle('```json\n{"title": "Rename queued tasks cleanly"}\n```')).toBe(
      "Rename queued tasks cleanly",
    );
    expect(parseSummarizedTitle("<think>Thinking hard...</think>\nRefactor title helper")).toBe(
      "Refactor title helper",
    );
  });

  it("rejects refusals, bare URLs, and too-short titles, and clamps overlong output at word boundaries", () => {
    expect(parseSummarizedTitle("ok")).toBeNull();
    expect(parseSummarizedTitle("https://github.com/owner/repo/pull/1")).toBeNull();
    expect(parseSummarizedTitle("I cannot summarize this prompt.")).toBeNull();
    expect(parseSummarizedTitle("Sorry, I can't help with that request.")).toBeNull();
    expect(parseSummarizedTitle("As an AI language model, I refuse.")).toBeNull();

    const overlong =
      "Refactor the entire background task title summarization pipeline and update every single test fixture across the repository";
    const clamped = parseSummarizedTitle(overlong);
    expect(clamped).not.toBeNull();
    expect(clamped!.length).toBeLessThanOrEqual(MAX_FALLBACK_TITLE_CHARS);
    expect(clamped!.endsWith("…")).toBe(true);
    expect(overlong.startsWith(clamped!.slice(0, -1))).toBe(true);
  });
});

describe("resolveTitlerCandidates", () => {
  it("picks non-legacy Claude Haiku with default mode (not auto) and low thinking, plus base fallback", async () => {
    const fake = makeFakePaseo();
    const candidates = await resolveTitlerCandidates(
      fake.paseo,
      makeConfig({ tasksProvider: "claude/claude-sonnet-4-5", tasksModeId: "auto" }),
    );
    expect(candidates).toHaveLength(2);
    expect(candidates[0]).toMatchObject({
      provider: "claude",
      model: "claude-haiku-5-5",
      selection: "claude/claude-haiku-5-5",
      modeId: "default",
      thinkingOptionId: "low",
      options: undefined,
    });
    expect(candidates[1]).toMatchObject({
      provider: "claude",
      model: "claude-sonnet-4-5",
      selection: "claude/claude-sonnet-4-5",
      modeId: "auto",
    });
  });

  it("picks fast antigravity and codex models with low thinking and keeps base modeId", async () => {
    const fake = makeFakePaseo();
    const ag = await resolveTitlerCandidates(
      fake.paseo,
      makeConfig({ tasksProvider: "antigravity/gemini-pro-orchestrator", tasksModeId: "allow-all" }),
    );
    expect(ag[0]).toMatchObject({
      selection: "antigravity/gemini-4-hydrogen",
      modeId: "allow-all",
      thinkingOptionId: "low",
    });
    expect(ag[1]?.selection).toBe("antigravity/gemini-pro-orchestrator");

    const carbonOnly = makeFakePaseo({
      modelsByProvider: {
        antigravity: [
          { id: "gemini-pro-orchestrator", label: "Orchestrator" },
          { id: "gemini-4-carbon", label: "Carbon", thinkingOptions: [{ id: "low", label: "Low" }] },
        ],
      },
    });
    const agCarbon = await resolveTitlerCandidates(
      carbonOnly.paseo,
      makeConfig({ tasksProvider: "antigravity/gemini-pro-orchestrator", tasksModeId: "default" }),
    );
    expect(agCarbon[0]?.selection).toBe("antigravity/gemini-4-carbon");
    expect(agCarbon[0]?.thinkingOptionId).toBe("low");

    const codex = await resolveTitlerCandidates(
      fake.paseo,
      makeConfig({ tasksProvider: "codex/gpt-5.4", tasksModeId: "full-access" }),
    );
    expect(codex[0]).toMatchObject({
      selection: "codex/gpt-5.4-mini",
      modeId: "full-access",
      thinkingOptionId: "low",
    });
    expect(codex[1]?.selection).toBe("codex/gpt-5.4");
  });
});

describe("TaskTitleSummarizer end-to-end", { timeout: 25_000 }, () => {
  it("returns immediately with provisional title, then updates task.json, .index.md, workspace, agent, and cleans up .titlers/", async () => {
    let releaseTitler!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseTitler = resolve;
    });
    const deletedAgents: string[] = [];
    const renamedAgents: Array<{ agentId: string; title: string }> = [];
    const stoppedAgents: string[] = [];

    const fake = makeFakePaseo({
      waitForFinishImpl: async (_id, agent) => {
        if (agent.labels[CREW_LABELS.role] === CREW_LABELS.taskTitlerRole) {
          await gate;
          return { status: "idle", lastMessage: "Add Paseo support to chief-of-staff" };
        }
        return { status: "idle", lastMessage: null };
      },
    });

    const summarizer = new TaskTitleSummarizer({ timeoutMs: 5_000 });
    const cfg = makeConfig({ tasksProvider: "claude/claude-sonnet-4-5", tasksModeId: "auto" });
    const hooks: LaunchHooks = {
      createProjectDir: async () => "prj_tasks",
      renameProjectDir: async () => {},
      userHome: join(tempRoot, "no-user"),
      stopAgent: async (agentId) => {
        stoppedAgents.push(agentId);
      },
      deleteAgent: async (_paseo, agentId) => {
        deletedAgents.push(agentId);
      },
      setAgentTitle: async (agentId, title) => {
        renamedAgents.push({ agentId, title });
      },
      onTaskCreatedForTitle: (input) => {
        summarizer.enqueue({ ...input, hooks });
      },
    };

    const brief = "https://github.com/ray-amjad/chief-of-staff\n\nCan you please fork this repo and add Paseo support?";
    const created = await createTaskAndLaunch(
      fake.paseo,
      async () => cfg,
      tasksRoot,
      { channel: "general", brief, later: false, from: "screen" },
      hooks,
    );

    expect(created.lifecycle).toBe("open");
    expect(created.title).toBe("Fork ray-amjad/chief-of-staff and add Paseo support?");

    releaseTitler();
    await summarizer.waitForIdle();

    const shown = await runFmTasks(tasksRoot, ["task", "show", created.id, "--activity"]);
    const updated = shown.task as { title: string; activity: Array<Record<string, unknown>> };
    expect(updated.title).toBe("Add Paseo support to chief-of-staff");

    const normalized = normalizeActivity(updated.activity);
    expect(normalized.updates.some((u) => u.kind === "title" && u.text === 'Titled "Add Paseo support to chief-of-staff".')).toBe(true);

    const index = await readFile(join(tasksRoot, ".index.md"), "utf8");
    expect(index).toContain("Add Paseo support to chief-of-staff");

    expect(fake.workspaceTitleUpdates).toEqual([
      { workspaceId: created.workspaceId, title: "Add Paseo support to chief-of-staff" },
    ]);
    expect(renamedAgents).toEqual([
      { agentId: created.agentId, title: "Add Paseo support to chief-of-staff" },
    ]);

    const titlers = fake.createdAgents.filter(
      (a) => (a.labels as Record<string, string>)[CREW_LABELS.role] === CREW_LABELS.taskTitlerRole,
    );
    expect(titlers).toHaveLength(1);
    expect((titlers[0]!.config as { provider: string; modeId: string }).provider).toBe("claude/claude-haiku-5-5");
    expect((titlers[0]!.config as { provider: string; modeId: string }).modeId).toBe("default");
    expect(deletedAgents).toEqual([titlers[0]!.agentId]);
    expect(stoppedAgents).toEqual([]);
    expect(fake.archivedWorkspaces).toContain(titlers[0]!.workspaceId);
    expect(existsSync(join(desksRoot, ".titlers"))).toBe(false);
  });

  it("summarizes create-task requests from .requests/ when title is omitted", async () => {
    const fake = makeFakePaseo({
      waitForFinishImpl: async () => ({ status: "idle", lastMessage: "Audit irrigation valve wiring" }),
    });
    const summarizer = new TaskTitleSummarizer();
    const cfg = makeConfig({ tasksProvider: "claude/claude-sonnet-4-5", tasksModeId: "bypassPermissions" });
    const hooks: LaunchHooks = {
      createProjectDir: async () => "prj_tasks",
      renameProjectDir: async () => {},
      userHome: join(tempRoot, "no-user"),
      deleteAgent: async () => {},
      setAgentTitle: async () => {},
      onTaskCreatedForTitle: (input) => summarizer.enqueue({ ...input, hooks }),
    };

    await runFmTasks(tasksRoot, ["init"]);
    const reqDir = join(tasksRoot, ".requests");
    await mkdir(reqDir, { recursive: true });
    await writeFile(
      join(reqDir, "req-1.json"),
      JSON.stringify({
        action: "create-task",
        channel: "general",
        brief: "Can you please audit the irrigation valve wiring across zones 1 through 4 and note leaks?",
      }),
    );

    const processor = new TaskRequestsProcessor({
      readConfig: async () => cfg,
      tasksRoot: async () => tasksRoot,
      createChannel: createTaskChannel,
      renameChannel: renameTaskChannel,
      editChannel: editTaskChannel,
      archiveChannel: archiveTaskChannel,
      collectRuntime: async () => ({}),
      launchHooks: hooks,
    });
    processor.remember(fake.paseo);
    await processor.sweep();
    await summarizer.waitForIdle();
    processor.stop();

    const result = JSON.parse(await readFile(join(reqDir, "req-1.result.json"), "utf8")) as {
      ok: boolean;
      task: { id: string };
    };
    expect(result.ok).toBe(true);
    const shown = await runFmTasks(tasksRoot, ["task", "show", result.task.id]);
    expect((shown.task as { title: string }).title).toBe("Audit irrigation valve wiring");
  });

  it("updates queued tasks (later and limit-queued) so startQueuedTask launches with the summarized title", async () => {
    const fake = makeFakePaseo({
      waitForFinishImpl: async () => ({ status: "idle", lastMessage: "Summarized queued title" }),
    });
    const summarizer = new TaskTitleSummarizer();
    const cfg = makeConfig({ tasksLimit: 1, tasksProvider: "codex/gpt-5.4", tasksModeId: "full-access" });
    const runtimeRef = { map: {} as Record<string, { agent: string }> };
    const hooks: LaunchHooks = {
      createProjectDir: async () => "prj_tasks",
      renameProjectDir: async () => {},
      userHome: join(tempRoot, "no-user"),
      collectRuntime: async () => runtimeRef.map,
      deleteAgent: async () => {},
      setAgentTitle: async () => {},
      onTaskCreatedForTitle: (input) => summarizer.enqueue({ ...input, hooks }),
    };

    const active = await createTaskAndLaunch(
      fake.paseo,
      async () => cfg,
      tasksRoot,
      { channel: "general", brief: "Active task", later: false, from: "screen" },
      hooks,
    );
    runtimeRef.map = { [active.id]: { agent: "running" } };

    const later = await createTaskAndLaunch(
      fake.paseo,
      async () => cfg,
      tasksRoot,
      { channel: "general", brief: "Please set up a weekly backup check for the shed controller database.", later: true, from: "screen" },
      hooks,
    );
    const limited = await createTaskAndLaunch(
      fake.paseo,
      async () => cfg,
      tasksRoot,
      { channel: "general", brief: "Please inspect the greenhouse sensor logs from overnight and flag anomalies.", later: false, from: "screen" },
      hooks,
    );
    expect(later.lifecycle).toBe("queued");
    expect(limited.lifecycle).toBe("queued");

    await summarizer.waitForIdle();

    expect(((await runFmTasks(tasksRoot, ["task", "show", later.id])).task as { title: string }).title).toBe(
      "Summarized queued title",
    );
    expect(((await runFmTasks(tasksRoot, ["task", "show", limited.id])).task as { title: string }).title).toBe(
      "Summarized queued title",
    );

    runtimeRef.map = {};
    const started = await startQueuedTask(fake.paseo, async () => cfg, tasksRoot, later.id, hooks);
    expect(started.lifecycle).toBe("open");
    const launchedAgent = fake.createdAgents.find(
      (a) => (a.labels as Record<string, string>)[CREW_LABELS.task] === later.id &&
        (a.labels as Record<string, string>)[CREW_LABELS.role] === CREW_LABELS.taskRole,
    );
    const launchedWs = fake.createdWorkspaces.find(
      (w) => (w.source as { path: string }).path === join(desksRoot, later.id),
    );
    expect(launchedAgent?.title).toBe("Summarized queued title");
    expect(launchedWs?.title).toBe("Summarized queued title");
  });

  it("does not spawn a titler when title is explicit or the prompt is already short", async () => {
    const fake = makeFakePaseo();
    const summarizer = new TaskTitleSummarizer();
    const cfg = makeConfig({ tasksProvider: "claude/claude-sonnet-4-5", tasksModeId: "default" });
    const hooks: LaunchHooks = {
      createProjectDir: async () => "prj_tasks",
      renameProjectDir: async () => {},
      userHome: join(tempRoot, "no-user"),
      onTaskCreatedForTitle: (input) => summarizer.enqueue({ ...input, hooks }),
    };

    await createTaskAndLaunch(
      fake.paseo,
      async () => cfg,
      tasksRoot,
      {
        channel: "general",
        title: "Explicit suggestion title",
        brief: "This is a much longer prompt body that would otherwise be summarized by the background titler agent.",
        later: false,
        from: "suggestion",
      },
      hooks,
    );
    await createTaskAndLaunch(
      fake.paseo,
      async () => cfg,
      tasksRoot,
      { channel: "general", brief: "Fix login button", later: false, from: "screen" },
      hooks,
    );
    await summarizer.waitForIdle();

    const titlers = fake.createdAgents.filter(
      (a) => (a.labels as Record<string, string>)[CREW_LABELS.role] === CREW_LABELS.taskTitlerRole,
    );
    expect(titlers).toHaveLength(0);
  });

  it("falls back to base model when the fast candidate fails and cleans up both titlers", async () => {
    const deleted: string[] = [];
    const stopped: string[] = [];
    const fake = makeFakePaseo({
      waitForFinishImpl: async (_id, agent) => {
        if (agent.model === "claude-haiku-5-5") {
          return { status: "error", lastMessage: null, error: "model unavailable" };
        }
        return { status: "idle", lastMessage: "Fallback model task title" };
      },
    });
    const summarizer = new TaskTitleSummarizer();
    const cfg = makeConfig({ tasksProvider: "claude/claude-sonnet-4-5", tasksModeId: "bypassPermissions" });
    const hooks: LaunchHooks = {
      createProjectDir: async () => "prj_tasks",
      renameProjectDir: async () => {},
      userHome: join(tempRoot, "no-user"),
      stopAgent: async (id) => {
        stopped.push(id);
      },
      deleteAgent: async (_paseo, id) => {
        deleted.push(id);
      },
      setAgentTitle: async () => {},
      onTaskCreatedForTitle: (input) => summarizer.enqueue({ ...input, hooks }),
    };

    const created = await createTaskAndLaunch(
      fake.paseo,
      async () => cfg,
      tasksRoot,
      {
        channel: "general",
        brief: "Please investigate why the build step fails sporadically when running in parallel across workspaces.",
        later: false,
        from: "screen",
      },
      hooks,
    );
    await summarizer.waitForIdle();

    const shown = await runFmTasks(tasksRoot, ["task", "show", created.id]);
    expect((shown.task as { title: string }).title).toBe("Fallback model task title");
    const titlers = fake.createdAgents.filter(
      (a) => (a.labels as Record<string, string>)[CREW_LABELS.role] === CREW_LABELS.taskTitlerRole,
    );
    expect(titlers).toHaveLength(2);
    expect(stopped).toEqual([titlers[0]!.agentId]);
    expect(deleted).toEqual([titlers[0]!.agentId, titlers[1]!.agentId]);
    expect(existsSync(join(desksRoot, ".titlers"))).toBe(false);
  });

  it("keeps the fallback title on timeout/refusal, leaves the task open, and cleans up .titlers/", async () => {
    const stopped: string[] = [];
    const deleted: string[] = [];
    const fake = makeFakePaseo({
      waitForFinishImpl: async () => ({ status: "timeout", lastMessage: null }),
    });
    const summarizer = new TaskTitleSummarizer({ timeoutMs: 20 });
    const cfg = makeConfig({ tasksProvider: "claude/claude-sonnet-4-5", tasksModeId: "default" });
    const hooks: LaunchHooks = {
      createProjectDir: async () => "prj_tasks",
      renameProjectDir: async () => {},
      userHome: join(tempRoot, "no-user"),
      stopAgent: async (id) => {
        stopped.push(id);
      },
      deleteAgent: async (_paseo, id) => {
        deleted.push(id);
      },
      onTaskCreatedForTitle: (input) => summarizer.enqueue({ ...input, hooks }),
    };

    const created = await createTaskAndLaunch(
      fake.paseo,
      async () => cfg,
      tasksRoot,
      {
        channel: "general",
        brief: "Please clean up the unused helper modules in the server directory and run tests.",
        later: false,
        from: "screen",
      },
      hooks,
    );
    await summarizer.waitForIdle();

    const shown = await runFmTasks(tasksRoot, ["task", "show", created.id]);
    const task = shown.task as { title: string; lifecycle: string; error: string | null };
    expect(task.lifecycle).toBe("open");
    expect(task.error).toBeNull();
    expect(task.title).toBe(created.title);
    expect(stopped).toHaveLength(2);
    expect(deleted).toHaveLength(2);
    expect(existsSync(join(desksRoot, ".titlers"))).toBe(false);
  });

  it("does not overwrite a changed title, retries moving tasks, and cleans orphan titlers on remember()", async () => {
    const deleted: string[] = [];
    const orphanDesk = join(desksRoot, ".titlers", "orphan-desk");
    await mkdir(orphanDesk, { recursive: true });
    const orphan = makeAgent({
      id: "orphan-titler",
      workspaceId: "orphan-ws",
      labels: { [CREW_LABELS.role]: CREW_LABELS.taskTitlerRole, [CREW_LABELS.task]: "old-abcd" },
      status: "running",
    });
    const fake = makeFakePaseo({ agents: new Map([[orphan.id, orphan]]) });
    fake.workspaces.set("orphan-ws", {
      id: "orphan-ws",
      projectId: "prj_tasks",
      cwd: orphanDesk,
      title: "Title old-abcd",
      archivedAt: null,
    });
    const cfg = makeConfig({ tasksProvider: "claude/claude-sonnet-4-5", tasksModeId: "default" });
    const hooks: LaunchHooks = {
      createProjectDir: async () => "prj_tasks",
      renameProjectDir: async () => {},
      userHome: join(tempRoot, "no-user"),
      stopAgent: async () => {},
      deleteAgent: async (_paseo, id) => {
        deleted.push(id);
      },
    };

    const summarizer = new TaskTitleSummarizer();
    summarizer.remember(fake.paseo, async () => cfg, hooks);
    // Enqueuing waits for orphanCleanupDone, so waitForIdle confirms cleanup ran.
    await summarizer.waitForIdle();
    // Flush microtasks if no jobs were queued.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(deleted).toContain("orphan-titler");
    expect(fake.archivedWorkspaces).toContain("orphan-ws");
    expect(existsSync(orphanDesk)).toBe(false);

    // Title-changed guard.
    const task = await createTaskAndLaunch(
      fake.paseo,
      async () => cfg,
      tasksRoot,
      { channel: "general", brief: "Original title", later: true, from: "screen" },
      hooks,
    );
    await runFmTasks(tasksRoot, ["task", "rename", task.id, "Manually renamed"]);
    const skipped = await applySummarizedTaskTitle({
      paseo: fake.paseo,
      tasksRoot,
      taskId: task.id,
      provisionalTitle: "Original title",
      nextTitle: "Stale summary",
      hooks,
    });
    expect(skipped).toBe("skipped");
    expect(((await runFmTasks(tasksRoot, ["task", "show", task.id])).task as { title: string }).title).toBe(
      "Manually renamed",
    );

    // Moving guard returns "moving".
    await runFmTasks(tasksRoot, ["channel", "create", "Garden"]);
    await runFmTasks(tasksRoot, ["move", "start", task.id, "--to", "garden"]);
    const moving = await applySummarizedTaskTitle({
      paseo: fake.paseo,
      tasksRoot,
      taskId: task.id,
      provisionalTitle: "Manually renamed",
      nextTitle: "Renamed after move",
      hooks,
    });
    expect(moving).toBe("moving");
    await runFmTasks(tasksRoot, ["move", "rollback", task.id, "--reason", "test", "--mover-stopped"]);
  });
});
