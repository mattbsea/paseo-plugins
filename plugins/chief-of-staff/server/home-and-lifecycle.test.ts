import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { canonicalBoardItemJson, visibleItemEquals, type VisibleBoardItem } from "../shared/board";
import { CHIEF_LABELS, ChiefConfigPatchSchema, ChiefConfigSchema, writeConfig } from "../shared/chief";
import { loadBoard, visibleFields } from "./board";
import { renderAgents, workerRule } from "./charter";
import { assessCharter, fingerprint } from "./charter-file";
import { adoptChief, askChief, isReservedAgent, launchChief, listCandidates, releaseChief, restartChief } from "./chief";
import { readChiefConfig, resolveHome, updateChiefConfig } from "./config";
import { FileChangedError, listDirectory, readTextFile, resolveInHome, writeTextFile } from "./files";
import { isSetupNeeded, prepareHome, readSetupNeeded } from "./home";
import type { PaseoAgent, PaseoApi } from "./host-types";
import { loadChiefState } from "./state";
import { BUNDLED_TEMPLATES } from "./template-defaults";

const NO_WORKERS = { workerProvider: "", workerModeId: "" };
const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("templates parity and home preparation", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "cos-home-test-"));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("keeps server/template-defaults.ts byte-for-byte identical to templates/", () => {
    for (const [rel, bundled] of Object.entries(BUNDLED_TEMPLATES)) {
      const onDisk = readFileSync(join(PLUGIN_ROOT, "templates", rel), "utf8");
      expect(bundled).toBe(onDisk);
    }
    const icon = BUNDLED_TEMPLATES["icon.svg"] ?? "";
    expect(icon.length).toBeGreaterThan(0);
    expect(icon.length).toBeLessThan(32 * 1024);
    expect(icon).toContain('viewBox="0 0 128 128"');
  });

  it("refuses repository copies containing scripts/inbox.py or paseo-plugin.json", async () => {
    const repoA = join(tmp, "repo-a");
    mkdirSync(join(repoA, "scripts"), { recursive: true });
    writeFileSync(join(repoA, "scripts", "inbox.py"), "");
    await expect(prepareHome(repoA, NO_WORKERS)).rejects.toThrow("copy of a repository");
    expect(existsSync(join(repoA, "board.json"))).toBe(false);

    const repoB = join(tmp, "repo-b");
    mkdirSync(repoB, { recursive: true });
    writeFileSync(join(repoB, "paseo-plugin.json"), "{}");
    await expect(prepareHome(repoB, NO_WORKERS)).rejects.toThrow("copy of a repository");
    expect(existsSync(join(repoB, "board.json"))).toBe(false);
  });

  it("seeds private files without overwriting existing records and syncs guides", async () => {
    const home = join(tmp, "private-home");
    await prepareHome(home, NO_WORKERS);

    expect(existsSync(join(home, "AGENTS.md"))).toBe(true);
    expect(existsSync(join(home, "profile.md"))).toBe(true);
    expect(existsSync(join(home, "delegation.md"))).toBe(true);
    expect(existsSync(join(home, "board.json"))).toBe(true);
    expect(existsSync(join(home, "log.md"))).toBe(true);
    expect(existsSync(join(home, "icon.svg"))).toBe(true);
    expect(existsSync(join(home, "playbooks"))).toBe(true);
    expect(existsSync(join(home, "watches", "README.md"))).toBe(true);
    expect(JSON.parse(readFileSync(join(home, "board.json"), "utf8")).watches).toEqual([]);
    expect(existsSync(join(home, "tools", "SETUP.md"))).toBe(true);
    expect(existsSync(join(home, "tools", "references", "operating.md"))).toBe(true);
    expect(existsSync(join(home, "tools", "skills", "realign", "SKILL.md"))).toBe(true);
    expect(existsSync(join(home, "tools", "skills", "offload", "SKILL.md"))).toBe(true);

    const profile = readFileSync(join(home, "profile.md"), "utf8");
    expect(await readSetupNeeded(home)).toBe(true);
    expect(profile).toContain("## Outcomes and exclusions");
    expect(profile).toContain("## Board and reply format");
    expect(readFileSync(join(home, "AGENTS.md"), "utf8")).toContain("firstmate.role");
    expect(readFileSync(join(home, "AGENTS.md"), "utf8")).toContain("cos/<id>");
    expect(readFileSync(join(home, "tools", "references", "operating.md"), "utf8")).toContain("firstmate.role");
    expect(readFileSync(join(home, "tools", "references", "operating.md"), "utf8")).toContain("cos/<id>");
    expect(readFileSync(join(home, "delegation.md"), "utf8")).toContain("firstmate.role=*");

    const custom = {
      "profile.md": "# Chief of staff\n## Outcomes and exclusions\nShip v2 cleanly.\n",
      "delegation.md": "# Custom rules\n",
      "board.json": JSON.stringify({ waiting: [{ id: "keep", title: "Keep me" }] }),
      "log.md": "# Check-ins\n- kept\n",
    };
    for (const [name, content] of Object.entries(custom)) {
      writeFileSync(join(home, name), content, "utf8");
    }
    writeFileSync(join(home, "tools", "SETUP.md"), "stale", "utf8");

    await prepareHome(home, NO_WORKERS);
    for (const [name, content] of Object.entries(custom)) {
      expect(readFileSync(join(home, name), "utf8")).toBe(content);
    }
    expect(readFileSync(join(home, "tools", "SETUP.md"), "utf8")).toContain("Set up a chief of staff in Paseo");
    expect(await readSetupNeeded(home)).toBe(false);
    expect(isSetupNeeded("## Outcomes and exclusions\nUndecided\n")).toBe(true);
    expect(isSetupNeeded("## Outcomes and exclusions\n\n## Next\nfoo")).toBe(true);
  });

  it("writes the worker model and mode rule into AGENTS.md", async () => {
    const home = join(tmp, "rules-home");
    const read = (name: string) => readFileSync(join(home, name), "utf8");

    await prepareHome(home, NO_WORKERS);
    expect(read("AGENTS.md")).toContain("No worker model is set");
    expect(read("AGENTS.md")).not.toContain("{{workerRule}}");

    await prepareHome(home, { workerProvider: "codex/gpt-5.4", workerModeId: "full-access" });
    expect(read("AGENTS.md")).toContain("set to `codex/gpt-5.4`");
    expect(read("AGENTS.md")).toContain("set `settings.modeId` to `full-access`");
    // The home's charter keeps the placeholder, so it stays an untouched copy.
    expect(read("tools/charter.md")).toContain("{{workerRule}}");
    expect(assessCharter(read("tools/charter.md"), BUNDLED_TEMPLATES["tools/charter.md"] ?? "")).toMatchObject({
      edited: false,
      outdated: false,
    });

    writeFileSync(join(home, "tools", "charter.md"), "# Mine\n", "utf8");
    await prepareHome(home, { workerProvider: "codex/gpt-5.4", workerModeId: "" });
    expect(read("tools/charter.md")).toBe("# Mine\n");
    expect(read("AGENTS.md")).toContain("# Mine\n\n## Worker model and mode");
    expect(read("AGENTS.md")).toContain("leave `settings.modeId` out");
    expect(renderAgents("# Mine\n", NO_WORKERS)).toBe("# Mine\n");
    expect(workerRule({ workerProvider: "  ", workerModeId: "stale" })).not.toContain("stale");
  });

  it("preserves user edits to tools/charter.md and flags outdated versions", () => {
    const pluginV1 = "<!-- chief-of-staff-charter {{fingerprint}} -->\n# V1 Charter\n";
    const pluginV2 = "<!-- chief-of-staff-charter {{fingerprint}} -->\n# V2 Charter\n";
    const fp1 = fingerprint(pluginV1);
    const untouched = `<!-- chief-of-staff-charter ${fp1} -->\n# V1 Charter\n`;
    expect(assessCharter(untouched, pluginV2)).toMatchObject({ edited: false, outdated: false, rewrite: true });

    const edited = `<!-- chief-of-staff-charter ${fp1} -->\n# My custom charter\n`;
    expect(assessCharter(edited, pluginV2)).toMatchObject({
      template: "# My custom charter",
      edited: true,
      outdated: true,
      rewrite: false,
    });
  });
});

describe("file confinement and conflict checking", () => {
  let tmp: string;
  let home: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "cos-files-test-"));
    home = join(tmp, "home");
    mkdirSync(home, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("blocks path traversal and escaping symlinks", async () => {
    const outside = join(tmp, "secret.txt");
    writeFileSync(outside, "nope", "utf8");
    symlinkSync(outside, join(home, "escape.txt"));

    await expect(resolveInHome(home, "../secret.txt")).rejects.toThrow("outside the home");
    await expect(resolveInHome(home, "/etc/passwd")).rejects.toThrow("not a path inside the home");
    await expect(resolveInHome(home, "escape.txt")).rejects.toThrow("leads outside the home");
  });

  it("detects concurrent edits via expectedModifiedMs and supports force overwrite", async () => {
    const created = await writeTextFile(home, {
      path: "notes.md",
      content: "first",
      expectedModifiedMs: null,
      force: false,
    });
    const read = await readTextFile(home, "notes.md");
    expect(read.content).toBe("first");

    await expect(
      writeTextFile(home, { path: "notes.md", content: "stale", expectedModifiedMs: created.modifiedMs - 1000, force: false }),
    ).rejects.toBeInstanceOf(FileChangedError);

    const forced = await writeTextFile(home, {
      path: "notes.md",
      content: "forced",
      expectedModifiedMs: created.modifiedMs - 1000,
      force: true,
    });
    expect(forced.size).toBe(6);
    const listed = await listDirectory(home, "");
    expect(listed.entries.map((entry) => entry.name)).toContain("notes.md");
  });
});

describe("config, state resilience, and lifecycle serialization", () => {
  let prevHome: string | undefined;
  let tmpPaseoHome: string;

  beforeEach(() => {
    prevHome = process.env.PASEO_HOME;
    tmpPaseoHome = mkdtempSync(join(tmpdir(), "cos-lifecycle-"));
    process.env.PASEO_HOME = tmpPaseoHome;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    rmSync(tmpPaseoHome, { recursive: true, force: true });
  });

  function makeFakePaseo(home: string) {
    const agents = new Map<string, PaseoAgent>();
    const send = vi.fn().mockResolvedValue(undefined);
    let nextId = 1;
    const api = {
      config: {
        get: async () => ({ config: { mcp: { injectIntoAgents: true } } }),
      },
      workspaces: {
        open: async (dir: string) => ({
          id: "ws-1",
          agents: {
            create: async (opts: { config: { provider: string; modeId?: string }; title: string; labels: Record<string, string>; prompt: string }) => {
              const id = `agent-${nextId++}`;
              const [provider = "anthropic", model = null] = opts.config.provider.split("/");
              const agent: PaseoAgent = {
                id,
                workspaceId: "ws-1",
                title: opts.title,
                provider,
                model,
                status: "idle",
                cwd: dir,
                currentModeId: opts.config.modeId ?? null,
                thinkingOptionId: null,
                pendingPermissions: [],
                requiresAttention: false,
                attentionReason: null,
                lastError: null,
                updatedAt: "2027-01-08T09:00:00Z",
                archivedAt: null,
                labels: opts.labels,
              } as unknown as PaseoAgent;
              agents.set(id, agent);
              return agent;
            },
          },
        }),
        ref: () => ({
          refresh: async () => ({
            projectId: "proj-1",
            projectRootPath: home,
            projectCustomName: "Chief of Staff",
            title: "Chief of Staff",
          }),
          setTitle: async () => {},
        }),
      },
      agents: {
        list: async () => ({ entries: [...agents.values()].map((agent) => ({ agent })), pageInfo: { nextCursor: null } }),
        ref: (id: string) => ({
          refresh: async () => {
            const agent = agents.get(id);
            if (!agent) throw new Error(`Agent not found: ${id}`);
            return { agent };
          },
          send,
          archive: async () => {
            const agent = agents.get(id);
            if (agent) (agent as { archivedAt: string | null }).archivedAt = "2027-01-08T10:00:00Z";
          },
        }),
      },
    } as unknown as PaseoApi;
    return { api, agents, send };
  }

  it("rejects relative home paths and refuses moving home while a chief is aboard", async () => {
    await expect(updateChiefConfig({ home: "relative/dir" })).rejects.toThrow("absolute path");
    await updateChiefConfig({ chiefAgentId: "agent-1" });
    await expect(updateChiefConfig({ home: join(tmpPaseoHome, "other") })).rejects.toThrow("Release the Chief of Staff");
    await updateChiefConfig({ chiefAgentId: "" });
    const moved = await updateChiefConfig({ home: join(tmpPaseoHome, "other") });
    expect(resolveHome(moved)).toBe(join(tmpPaseoHome, "other"));
    expect(resolveHome(ChiefConfigSchema.parse({ home: "~" }))).not.toBe("~");
  });

  it("saves one setting without blanking the others", async () => {
    expect(ChiefConfigPatchSchema.parse({ workerProvider: "codex/gpt-5.4" })).toEqual({
      workerProvider: "codex/gpt-5.4",
    });
    expect(writeConfig.input.parse({ workerModeId: "plan", pausedWatches: ["x"] })).toEqual({ workerModeId: "plan" });

    const home = join(tmpPaseoHome, "kept-home");
    await updateChiefConfig({ home });
    await updateChiefConfig({ chiefAgentId: "agent-1" });
    const saved = await updateChiefConfig(writeConfig.input.parse({ workerProvider: "codex/gpt-5.4" }));
    expect(saved).toMatchObject({ home, chiefAgentId: "agent-1", workerProvider: "codex/gpt-5.4" });
  });

  it("passes agentId, workspaceId and serverId through the board whitelist and card equality", async () => {
    const item = { id: "a", title: "A", agentId: "agent-9", workspaceId: "wks_9", serverId: "srv-1" };
    writeFileSync(
      join(tmpPaseoHome, "board.json"),
      JSON.stringify({ waiting: [{ ...item, secret: "no" }, { title: "B", agentId: 7 }] }),
      "utf8",
    );
    const visible = visibleFields(await loadBoard(tmpPaseoHome));
    expect(visible.waiting).toEqual([item, { title: "B" }]);
    expect(visibleItemEquals(visible.waiting[0] as VisibleBoardItem, item)).toBe(true);
    for (const key of ["agentId", "workspaceId", "serverId"] as const) {
      expect(visibleItemEquals(item, { ...item, [key]: "other" })).toBe(false);
      expect(canonicalBoardItemJson(item)).toContain(`"${key}"`);
    }
  });

  it("lists only live Chief of Staff workers, and survives a failed listing", async () => {
    const config = await readChiefConfig();
    const { api, agents } = makeFakePaseo(resolveHome(config));
    const add = (id: string, labels: Record<string, string>, archivedAt: string | null = null) => {
      agents.set(id, {
        id,
        title: id,
        provider: "anthropic",
        model: null,
        status: "idle",
        cwd: "/tmp/other",
        pendingPermissions: [],
        updatedAt: "2027-01-08T09:00:00Z",
        archivedAt,
        labels,
      } as unknown as PaseoAgent);
    };
    const worker = { [CHIEF_LABELS.role]: CHIEF_LABELS.workerRole };
    add("live", worker);
    add("archived", worker, "2027-01-08T10:00:00Z");
    add("chief", { [CHIEF_LABELS.role]: CHIEF_LABELS.chiefRole });
    add("crew", { "firstmate.role": "crew" });

    const state = await loadChiefState(api, config);
    expect(state.workers.map((agent) => agent.id)).toEqual(["live"]);

    (api.agents as unknown as { list: () => Promise<never> }).list = async () => {
      throw new Error("daemon busy");
    };
    const failed = await loadChiefState(api, config);
    expect(failed.workers).toEqual([]);
    expect(failed.warnings).toContain("The worker agents could not be listed: daemon busy");
  });

  it("launches, prevents duplicate launches, degrades gracefully on bad board.json, asks, restarts, and releases", async () => {
    const config = await readChiefConfig();
    const home = resolveHome(config);
    const { api, send } = makeFakePaseo(home);

    const first = await launchChief(api, { provider: "anthropic/claude-sonnet-4", modeId: "" });
    expect(first.agentId).toBe("agent-1");
    await expect(launchChief(api, { provider: "anthropic/claude-sonnet-4", modeId: "" })).rejects.toThrow("already aboard");

    await askChief(api, "Status please");
    expect(send).toHaveBeenCalledWith("Status please", { activeTurnBehavior: "steer" });

    writeFileSync(join(home, "board.json"), "{broken", "utf8");
    const degraded = await loadChiefState(api, await readChiefConfig());
    expect(degraded.board).toBeNull();
    expect(degraded.boardError).not.toBeNull();
    expect(degraded.counts.openInbox).toBe(0);

    const restarted = await restartChief(api);
    expect(restarted.agentId).toBe("agent-2");

    const released = await releaseChief();
    expect(released.chiefAgentId).toBe("");
  });

  it("filters FirstMate and worker agents from candidates and refuses adopting them", async () => {
    const config = await readChiefConfig();
    const home = resolveHome(config);
    const { api, agents } = makeFakePaseo(home);

    const addAgent = (id: string, labels: Record<string, string>) => {
      agents.set(id, {
        id,
        workspaceId: "ws-x",
        title: id,
        provider: "anthropic",
        model: "claude-sonnet-4",
        status: "idle",
        cwd: "/tmp/other",
        currentModeId: null,
        thinkingOptionId: null,
        pendingPermissions: [],
        requiresAttention: false,
        attentionReason: null,
        lastError: null,
        updatedAt: "2027-01-08T09:00:00Z",
        archivedAt: null,
        labels,
      } as unknown as PaseoAgent);
    };

    addAgent("fm-mate", { "firstmate.role": "mate" });
    addAgent("fm-crew", { "firstmate.role": "crew" });
    addAgent("fm-task", { "firstmate.role": "task" });
    addAgent("fm-task-crew", { "firstmate.role": "task-crew" });
    addAgent("cos-worker", { [CHIEF_LABELS.role]: CHIEF_LABELS.workerRole, [CHIEF_LABELS.task]: "t1" });
    addAgent("cos-chief", { [CHIEF_LABELS.role]: CHIEF_LABELS.chiefRole });
    addAgent("plain-agent", {});

    expect(isReservedAgent({ labels: { "firstmate.role": "mate" } })).toBe(true);
    expect(isReservedAgent({ labels: { [CHIEF_LABELS.role]: CHIEF_LABELS.workerRole } })).toBe(true);
    expect(isReservedAgent({ labels: { [CHIEF_LABELS.role]: CHIEF_LABELS.chiefRole } })).toBe(false);
    expect(isReservedAgent({ labels: {} })).toBe(false);

    const candidates = await listCandidates(api);
    expect(candidates.agents.map((a) => a.id).sort()).toEqual(["cos-chief", "plain-agent"]);

    for (const reservedId of ["fm-mate", "fm-crew", "fm-task", "fm-task-crew", "cos-worker"]) {
      await expect(adoptChief(api, reservedId)).rejects.toThrow(
        "Cannot adopt a FirstMate agent or a delegated Chief of Staff worker; launch a dedicated Chief of Staff instead.",
      );
    }
  });
});
