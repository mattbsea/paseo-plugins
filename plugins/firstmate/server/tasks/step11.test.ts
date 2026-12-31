/**
 * Task workers on other machines: host discovery, the offline state, and the
 * charter's remote rules. Real `fm-tasks` over temporary folders; a stand-in
 * Paseo whose hosts can be taken offline.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CREW_LABELS } from "../../shared/fleet";
import { ReportCache } from "../fleet";
import type { PaseoAgent, PaseoApi, TimelineEntry } from "../host-types";
import { TEMPLATES, readTemplate } from "../templates";
import { runFmTasks } from "./command";
import { RemoteHosts, parseWorkerHost } from "./remote";
import { copyRepoFilesForWorktree } from "./repo-files";
import { collectTaskRuntime, initTasksStore, loadTaskDetail, loadTasksOverview } from "./service";

let tempDir = "";
let tasksRoot = "";

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "firstmate-step11-"));
  tasksRoot = join(tempDir, "tasks");
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(tempDir, { recursive: true, force: true });
});

function makeAgent(overrides: Partial<PaseoAgent> = {}): PaseoAgent {
  return {
    id: "remote-worker",
    workspaceId: "wks-r",
    title: "Check the pump",
    provider: "claude",
    model: "claude-sonnet-4-5",
    status: "running",
    cwd: "/remote/worktrees/pump",
    pendingPermissions: [],
    requiresAttention: false,
    lastError: null,
    updatedAt: "2026-12-30T14:00:00Z",
    archivedAt: null,
    labels: {},
    ...overrides,
  } as unknown as PaseoAgent;
}

function agentsApi(agents: () => readonly PaseoAgent[], closing: string | null = null) {
  return {
    async list(options: { filter?: { labels?: Record<string, string>; includeArchived?: boolean } } = {}) {
      const wanted = Object.entries(options.filter?.labels ?? {});
      const entries = agents()
        .filter((agent) => options.filter?.includeArchived === true || !agent.archivedAt)
        .filter((agent) => wanted.every(([key, value]) => agent.labels[key] === value))
        .map((agent) => ({ agent }));
      return { entries, pageInfo: { nextCursor: null, hasMore: false } };
    },
    ref() {
      return {
        async refresh() {
          return null;
        },
        timeline: {
          async refetch() {
            const entries =
              closing === null
                ? []
                : [{ seqStart: 1, seqEnd: 1, item: { type: "assistant_message", text: closing } } as unknown as TimelineEntry];
            return { entries };
          },
        },
      };
    },
  };
}

interface FakeHost {
  status: "online" | "offline";
  agents: PaseoAgent[];
  closing?: string;
  /** `client()` never settles. */
  hangs?: boolean;
}

function makeFleet(remote: FakeHost, options: { listFails?: boolean } = {}) {
  const calls = { opened: 0, disposed: 0 };
  const local: PaseoAgent[] = [];
  const state = { listFails: options.listFails === true };
  const paseo = {
    agents: agentsApi(() => local),
    hosts: {
      async list() {
        if (state.listFails) throw new Error("no directory");
        return {
          self: { serverId: "srv_here", label: "basement" },
          hosts: [{ serverId: "srv_laptop", label: "laptop", enabled: true, status: remote.status }],
        };
      },
      async client() {
        if (remote.hangs) return new Promise<never>(() => {});
        calls.opened += 1;
        return {
          agents: agentsApi(() => remote.agents, remote.closing ?? null),
          async dispose() {
            calls.disposed += 1;
          },
        };
      },
    },
  } as unknown as PaseoApi;
  return { paseo, local, calls, state };
}

async function newTask(): Promise<{ id: string; folder: string }> {
  await initTasksStore(tasksRoot);
  const created = await runFmTasks(tasksRoot, ["task", "create", "--title", "Water the beds", "--brief", "-"], {
    stdin: "Water the beds.",
  });
  const { id } = created.task as { id: string };
  const task = { id, folder: join(tasksRoot, "general", id) };
  await runFmTasks(tasksRoot, ["task", "record-agent", task.id, "--agent-id", "task-agent", "--provider", "claude"]);
  await runFmTasks(tasksRoot, ["task", "opened", task.id]);
  return task;
}

async function writeWorker(folder: string, name: string, files: { brief?: string; report?: string }): Promise<void> {
  const dir = join(folder, "workers", name);
  await mkdir(dir, { recursive: true });
  if (files.brief !== undefined) await writeFile(join(dir, "brief.md"), files.brief, "utf8");
  if (files.report !== undefined) await writeFile(join(dir, "report.md"), files.report, "utf8");
}

const HEADER = "---\nserverId: srv_laptop\nmachine: laptop\n---\n";

function workerLabels(id: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    [CREW_LABELS.role]: CREW_LABELS.taskCrewRole,
    [CREW_LABELS.task]: id,
    "paseo.parent-server-id": "srv_here",
    ...extra,
  };
}

async function shown(paseo: PaseoApi, hosts: RemoteHosts, id: string) {
  const runtime = await collectTaskRuntime(paseo, tasksRoot, hosts);
  const overview = await loadTasksOverview(tasksRoot, runtime);
  const detail = await loadTaskDetail(
    tasksRoot,
    id,
    runtime,
    paseo,
    new ReportCache(),
    undefined,
    await hosts.snapshot(paseo),
  );
  return { task: overview.tasks.find((task) => task.id === id)!, detail };
}

const fresh = () => new RemoteHosts({ ttlMs: 0, timeoutMs: 50 });

describe("parseWorkerHost", () => {
  it("reads frontmatter and bare header lines, and ignores the body", () => {
    expect(parseWorkerHost(HEADER + "# Task\n")).toEqual({ serverId: "srv_laptop", machine: "laptop" });
    expect(parseWorkerHost('serverId: "srv_x"\nmachine: Big Box\n\nDo it.')).toEqual({ serverId: "srv_x", machine: "Big Box" });
    expect(parseWorkerHost("You are a worker.\nserverId: srv_x\n")).toEqual({ serverId: null, machine: null });
    expect(parseWorkerHost("---\nserverId: ../../etc\n---\n")).toEqual({ serverId: null, machine: null });
    expect(parseWorkerHost(null)).toEqual({ serverId: null, machine: null });
  });
});

describe("remote workers", () => {
  it("discovers a running worker on a connected host, then shows the task waiting when the host goes offline", async () => {
    const { id, folder } = await newTask();
    await writeWorker(folder, "pump", { brief: `${HEADER}Check the pump.` });
    const remote: FakeHost = { status: "online", agents: [] };
    remote.agents = [makeAgent({ labels: workerLabels(id, { "firstmate.worker": "pump" }) })];
    const { paseo, calls } = makeFleet(remote);
    const hosts = fresh();

    const online = await shown(paseo, hosts, id);
    expect(online.task.state).toBe("working");
    expect(online.detail.workers).toHaveLength(1);
    expect(online.detail.workers[0]).toMatchObject({
      agentId: "remote-worker",
      name: "pump",
      status: "running",
      serverId: "srv_laptop",
      hostName: "laptop",
      hostOnline: true,
    });
    expect(calls.disposed).toBe(calls.opened);

    remote.status = "offline";
    const offline = await shown(paseo, hosts, id);
    expect(offline.task).toMatchObject({ state: "waiting", detail: "Waiting: laptop offline" });
    expect(offline.detail.task.detail).toBe("Waiting: laptop offline");
    // Still the same worker, with nothing it was last doing shown as current.
    expect(offline.detail.workers).toHaveLength(1);
    expect(offline.detail.workers[0]).toMatchObject({
      agentId: "remote-worker",
      status: null,
      pendingPermissions: 0,
      hostOnline: false,
    });
  });

  it("surfaces a remote worker's pending permission as Needs you", async () => {
    const { id } = await newTask();
    const agent = makeAgent({ status: "idle", pendingPermissions: [{ id: "p" }] as never, labels: workerLabels(id) });
    const { paseo } = makeFleet({ status: "online", agents: [agent] });
    expect((await shown(paseo, fresh(), id)).task.state).toBe("needs-you");
  });

  it("names the machine from brief.md alone, when this plugin never saw the worker", async () => {
    const { id, folder } = await newTask();
    await writeWorker(folder, "pump", { brief: `${HEADER}Check the pump.` });
    const { paseo } = makeFleet({ status: "offline", agents: [] });

    const { task, detail } = await shown(paseo, fresh(), id);
    expect(task.detail).toBe("Waiting: laptop offline");
    expect(detail.workers[0]).toMatchObject({ agentId: null, hostName: "laptop", hostOnline: false });
  });

  it("stops holding a task up for a worker that finished", async () => {
    const { id, folder } = await newTask();
    await writeWorker(folder, "pump", { brief: `${HEADER}Check.`, report: "All good.\n\ndone: pump works\n" });
    const { paseo } = makeFleet({ status: "offline", agents: [] });
    expect((await shown(paseo, fresh(), id)).task.detail).not.toContain("offline");
  });

  it("remembers from the live list that a worker had finished", async () => {
    const { id } = await newTask();
    const remote: FakeHost = { status: "online", agents: [], closing: "done: pushed" };
    remote.agents = [makeAgent({ status: "idle", labels: workerLabels(id) })];
    const { paseo } = makeFleet(remote);
    const hosts = fresh();
    await shown(paseo, hosts, id);
    remote.status = "offline";
    const { task, detail } = await shown(paseo, hosts, id);
    expect(task.detail).not.toContain("offline");
    expect(detail.workers[0]?.report).toEqual({ state: "done", text: "pushed" });
  });

  it("treats an archived remote worker as finished even with a non-terminal closing line", async () => {
    const { id } = await newTask();
    const remote: FakeHost = { status: "online", agents: [], closing: "blocked: old issue" };
    remote.agents = [
      makeAgent({ status: "idle", archivedAt: "2026-12-30T14:05:00Z", labels: workerLabels(id) }),
    ];
    const { paseo } = makeFleet(remote);
    const hosts = fresh();
    await shown(paseo, hosts, id);
    remote.status = "offline";
    const { task, detail } = await shown(paseo, hosts, id);
    expect(task.detail).not.toContain("offline");
    expect(detail.workers[0]?.archived).toBe(true);
    expect(detail.workers[0]?.report).toEqual({ state: "blocked", text: "old issue" });
  });

  it("keeps the list and task page working when a host hangs or the directory cannot be read", async () => {
    const { id, folder } = await newTask();
    await writeWorker(folder, "pump", { brief: `${HEADER}Check.` });

    const hung = makeFleet({ status: "online", agents: [], hangs: true });
    expect((await shown(hung.paseo, fresh(), id)).task.detail).toBe("Waiting: laptop offline");

    const unlisted = makeFleet({ status: "online", agents: [] }, { listFails: true });
    expect((await shown(unlisted.paseo, fresh(), id)).task.detail).toBe("Waiting: laptop offline");
  });

  it("does nothing on a Paseo without connected hosts, for tasks with no remote worker", async () => {
    const { id, folder } = await newTask();
    await writeWorker(folder, "local", { brief: "Check the timer." });
    const paseo = { agents: agentsApi(() => []) } as unknown as PaseoApi;
    const { task, detail } = await shown(paseo, fresh(), id);
    expect(task.detail).toBe("no summary yet");
    expect(detail.workers[0]).toMatchObject({ serverId: null, hostName: null, hostOnline: null });
  });

  it("does not give a local agent a folder that records another machine", async () => {
    const { id, folder } = await newTask();
    await writeWorker(folder, "pump", { brief: `${HEADER}Check.` });
    const { paseo, local } = makeFleet({ status: "online", agents: [] });
    local.push(makeAgent({ id: "local-worker", title: "pump", cwd: "/here/pump", labels: workerLabels(id) }));

    const { detail } = await shown(paseo, fresh(), id);
    expect(detail.workers.map((worker) => [worker.agentId, worker.serverId ?? null])).toEqual(
      expect.arrayContaining([
        ["local-worker", null],
        [null, "srv_laptop"],
      ]),
    );
  });

  it("ignores another server's task workers on a shared host", async () => {
    const { id } = await newTask();
    const theirs = makeAgent({ labels: workerLabels(id, { "paseo.parent-server-id": "srv_other" }) });
    const { paseo } = makeFleet({ status: "online", agents: [theirs] });
    expect((await shown(paseo, fresh(), id)).detail.workers).toEqual([]);
  });

  it("shares one read between calls inside its time to live", async () => {
    const { paseo, calls } = makeFleet({ status: "online", agents: [] });
    const hosts = new RemoteHosts({ ttlMs: 60_000 });
    await Promise.all([hosts.snapshot(paseo), hosts.snapshot(paseo)]);
    await hosts.snapshot(paseo);
    expect(calls.opened).toBe(1);
  });
});

describe("remote worker rules and local safety", () => {
  it("has the task charter guard local-only repositories and record the host", async () => {
    const charter = await readTemplate(TEMPLATES.taskCharter);
    expect(charter).toContain("**Never run a `local-only` repository on another machine.**");
    expect(charter).toContain("only when the captain names that machine");
    expect(charter).toContain("`list_hosts`");
    expect(charter).toContain("Check the repository is cloned there, before launching");
    for (const tool of ["create_workspace", "create_agent", "send_agent_prompt", "get_agent_status", "get_agent_activity"]) {
      expect(charter).toContain(`\`${tool}\``);
    }
    expect(charter).toContain("subscribe: true");
    expect(charter).toContain("serverId: <serverId from list_hosts>\nmachine: <host label from list_hosts>");
  });

  it("copies nothing for a worktree path that is not on this machine", async () => {
    const home = join(tempDir, "home");
    await mkdir(join(home, "repos", "garden"), { recursive: true });
    await mkdir(join(home, "repo-files", "garden"), { recursive: true });
    await writeFile(join(home, "repo-files", "garden", ".env"), "SECRET=1\n", "utf8");
    await expect(
      copyRepoFilesForWorktree(home, { path: "/nowhere/worktrees/x", sourceCheckout: join(home, "repos", "garden") }),
    ).resolves.toEqual({ repo: null, copied: [], skipped: [] });
  });
});
