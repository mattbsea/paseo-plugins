/**
 * Step 7: `pr-watch` routing to task agents, the Needs you / To review notifications, and the stall
 * nudge. Task records are real `fm-tasks` records in a temporary folder; Paseo is a stand-in.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { CREW_LABELS } from "../../shared/fleet";
import type { TaskListItem } from "../../shared/tasks";
import type { PaseoAgent, PaseoApi } from "../host-types";
import { readTemplate, TEMPLATES } from "../templates";
import { PR_WATCH_TASKS_WARNING, prWatchTaskWarning, seedWatches, watchFingerprint } from "../watch-files";
import { deliverToTask } from "../watch-service";
import { splitTaskSections, WatchRunner, type TaskDeliveryOutcome } from "../watches";
import { runFmTasks } from "./command";
import { TaskNotifier } from "./notifications";
import { loadTaskDetail, loadTasksOverview } from "./service";
import { STALL_AFTER_MS, STALL_GRACE_MS, StallTracker } from "./stall";

const temps: string[] = [];
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "firstmate-step7-"));
  temps.push(root);
});
afterEach(async () => {
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function agent(overrides: Partial<PaseoAgent> & { id: string }): PaseoAgent {
  return {
    status: "idle",
    updatedAt: new Date().toISOString(),
    pendingPermissions: [],
    labels: {},
    archivedAt: null,
    ...overrides,
  } as unknown as PaseoAgent;
}

function fakePaseo(agents: PaseoAgent[]) {
  const sent: Array<{ agentId: string; text: string; options: Record<string, unknown> }> = [];
  const paseo = {
    agents: {
      ref: (id: string) => ({
        async refresh() {
          const found = agents.find((one) => one.id === id);
          if (found === undefined) throw new Error("Agent not found");
          return { agent: found };
        },
        async send(text: string, options: Record<string, unknown>) {
          sent.push({ agentId: id, text, options });
        },
      }),
    },
  } as unknown as PaseoApi;
  return { paseo, sent };
}

async function makeTask(tasksRoot: string, brief: string, ...flags: string[]): Promise<string> {
  await runFmTasks(tasksRoot, ["init"]);
  const made = await runFmTasks(tasksRoot, ["task", "create", "--channel", "general", "--title", brief, "--brief-file", "-", ...flags], {
    stdin: brief,
  });
  return (made.task as { id: string }).id;
}

async function openTask(tasksRoot: string, brief: string, agentId: string): Promise<string> {
  const id = await makeTask(tasksRoot, brief);
  await runFmTasks(tasksRoot, ["task", "record-agent", id, "--agent-id", agentId]);
  await runFmTasks(tasksRoot, ["task", "opened", id]);
  return id;
}

async function summary(tasksRoot: string, id: string, header: string): Promise<void> {
  await writeFile(join(tasksRoot, "general", id, "summary.md"), `${header}\n\n## Now\nBusy.\n`, "utf8");
}

describe("splitTaskSections", () => {
  it("splits at whole @task lines only", () => {
    const { main, tasks } = splitTaskSections(
      'backlog "\\n@task no-aaaa"\n  @task no-bbbb\n@task not an id\n@task one-aaaa\nfirst\n\n@task two-bbbb\r\nsecond\n@task one-aaaa\nmore\n',
    );
    expect(main).toBe('backlog "\\n@task no-aaaa"\n  @task no-bbbb\n@task not an id');
    expect([...tasks]).toEqual([
      ["one-aaaa", "first\n\nmore"],
      ["two-bbbb", "second"],
    ]);
  });
});

describe("watch output for tasks", () => {
  const OUTPUT = "backlog news\n\n@task one-aaaa\nfirst task news\n\n@task two-bbbb\nsecond task news\n";

  async function setup(script?: string) {
    const home = join(root, "home");
    await mkdir(join(home, "data"), { recursive: true });
    await seedWatches(home);
    if (script !== undefined) await writeFile(join(home, "watches", "pr-watch"), script, "utf8");
    const toMate: string[] = [];
    const toTask: Array<[string, string]> = [];
    const states = new Map<string, TaskDeliveryOutcome>();
    const envs: NodeJS.ProcessEnv[] = [];
    const runner = new WatchRunner({
      home: async () => home,
      disabled: async () => [],
      deliver: async (text) => {
        toMate.push(text);
        return "sent";
      },
      tasksRoot: async () => join(root, "tasks"),
      deliverTask: async (taskId, text) => {
        const outcome = states.get(taskId) ?? "sent";
        if (outcome === "sent") toTask.push([taskId, text]);
        return outcome;
      },
      stateFile: join(root, "watches.json"),
      scriptStateRoot: join(root, "watch-state"),
      run: async (_path, options) => {
        envs.push(options.env);
        return { code: 0, stdout: OUTPUT, stderr: "", truncated: false, timedOut: false, spawnError: null };
      },
      env: { FIRSTMATE_TASKS: "/not/this/one" },
    });
    const tick = () => runner.tick(new Date(2026, 11, 30, 12, 0));
    return { runner, tick, toMate, toTask, states, envs, home };
  }

  it("sends each part to its own task and only the rest to the first mate", async () => {
    const { tick, toMate, toTask, envs, runner } = await setup();
    await tick();
    expect(envs[0]?.FIRSTMATE_TASKS).toBe(join(root, "tasks"));
    expect(toTask.map(([id]) => id)).toEqual(["one-aaaa", "two-bbbb"]);
    expect(toTask[0]![1]).toContain("first task news");
    expect(toTask[0]![1]).not.toContain("second task news");
    expect(toTask[0]![1]).toContain('<firstmate-watch name="pr-watch"');
    expect(toMate).toHaveLength(1);
    expect(toMate[0]).toContain("backlog news");
    expect(toMate[0]).not.toContain("task news");
    expect((await runner.summaries())[0]?.lastResult).toBe("delivered");
  });

  it("keeps a busy task's part for later, across a reload", async () => {
    const { tick, toTask, states, runner } = await setup();
    states.set("one-aaaa", "wait");
    await tick();
    expect(toTask.map(([id]) => id)).toEqual(["two-bbbb"]);
    expect(await runner.hasTaskNotes()).toBe(true);
    expect((await runner.summaries())[0]?.lastResult).toBe("queued");
    const saved = JSON.parse(await readFile(join(root, "watches.json"), "utf8")) as { taskQueue: unknown[] };
    expect(saved.taskQueue).toHaveLength(1);

    states.delete("one-aaaa");
    await runner.flush();
    await runner.flush();
    expect(toTask.map(([id]) => id)).toEqual(["two-bbbb", "one-aaaa"]);
    expect((await runner.summaries())[0]?.lastResult).toBe("delivered");
  });

  it("gives a task with no agent's part to the first mate, naming the task", async () => {
    const { tick, toMate, toTask, states } = await setup();
    states.set("one-aaaa", "no-agent");
    await tick();
    expect(toTask.map(([id]) => id)).toEqual(["two-bbbb"]);
    expect(toMate).toHaveLength(1);
    expect(toMate[0]).toContain("@task one-aaaa\nfirst task news");
    expect(toMate[0]).not.toContain("second task news");
  });

  it("does not split the output of an edited pr-watch from before Tasks, and warns", async () => {
    const template = await readTemplate(TEMPLATES.watchPr);
    const old = `#!/usr/bin/env node\n// schedule: * * * * *\n// firstmate-watch ${"0".repeat(16)}\n// my own\n`;
    const { tick, toMate, toTask, home } = await setup(old);
    await tick();
    expect(toTask).toEqual([]);
    expect(toMate[0]).toContain("@task one-aaaa");
    expect(await readFile(join(home, "watches", "pr-watch"), "utf8")).toBe(old);
    expect(await prWatchTaskWarning(home)).toBe(PR_WATCH_TASKS_WARNING);

    // An edit of today's version still reads tasks, and an untouched older copy is simply replaced.
    await writeFile(join(home, "watches", "pr-watch"), template.replace("{{fingerprint}}", watchFingerprint(template)) + "// mine\n");
    expect(await prWatchTaskWarning(home)).toBeNull();
    const untouched = "#!/usr/bin/env node\n// schedule: * * * * *\n// firstmate-watch {{fingerprint}}\n";
    await writeFile(join(home, "watches", "pr-watch"), untouched.replace("{{fingerprint}}", watchFingerprint(untouched)));
    expect(await prWatchTaskWarning(home)).toBeNull();
  });
});

describe("deliverToTask", { timeout: 30_000 }, () => {
  it("sends to the task's idle agent, waits mid-turn, and says when there is none", async () => {
    const tasksRoot = join(root, "tasks");
    const idle = await openTask(tasksRoot, "Idle one", "a-idle");
    const busy = await openTask(tasksRoot, "Busy one", "a-busy");
    const archived = await openTask(tasksRoot, "Archived one", "a-gone");
    const queued = await makeTask(tasksRoot, "Queued one", "--later");
    const starting = await makeTask(tasksRoot, "Starting one");
    const failedStart = await makeTask(tasksRoot, "Failed start");
    await runFmTasks(tasksRoot, ["task", "fail", failedStart, "--error", "bad model"]);
    const { paseo, sent } = fakePaseo([
      agent({ id: "a-idle" }),
      agent({ id: "a-busy", status: "running" }),
      agent({ id: "a-gone", archivedAt: "2026-12-30T00:00:00Z" }),
    ]);

    expect(await deliverToTask(null, tasksRoot, idle, "x")).toBe("wait");
    expect(await deliverToTask(paseo, tasksRoot, idle, "news")).toBe("sent");
    expect(await deliverToTask(paseo, tasksRoot, busy, "news")).toBe("wait");
    expect(await deliverToTask(paseo, tasksRoot, archived, "news")).toBe("no-agent");
    expect(await deliverToTask(paseo, tasksRoot, queued, "news")).toBe("no-agent");
    expect(await deliverToTask(paseo, tasksRoot, "nothing-here", "news")).toBe("no-agent");
    expect(await deliverToTask(paseo, tasksRoot, starting, "news")).toBe("wait");
    expect(await deliverToTask(paseo, tasksRoot, failedStart, "news")).toBe("no-agent");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ agentId: "a-idle", text: "news", options: { activeTurnBehavior: "steer" } });
    expect(String(sent[0]!.options.messageId)).toMatch(/^firstmate-watch-/);
  });
});

function item(id: string, state: TaskListItem["state"], detail: string | null = null): TaskListItem {
  return { id, title: `Task ${id}`, state, detail, summary: null } as unknown as TaskListItem;
}

describe("task notifications", () => {
  function setup(stateFile = join(root, "task-notifications.json")) {
    let now = 1_000_000;
    const sent: Array<{ title: string; body: string; open?: unknown; key?: string }> = [];
    const notifier = new TaskNotifier({
      stateFile,
      now: () => now,
      send: async (input) => {
        sent.push(input);
        return { status: "sent", notificationId: String(sent.length) };
      },
    });
    return { notifier, sent, advance: (ms: number) => (now += ms) };
  }

  it("records the first sweep silently, then tells each entry once, across a reload", async () => {
    const first = setup();
    await first.notifier.observe([item("old-aaaa", "needs-you", "Which hose?"), item("new-bbbb", "working")]);
    expect(first.sent).toEqual([]);
    await first.notifier.observe([item("old-aaaa", "needs-you", "Which hose?"), item("new-bbbb", "to-review", "PR up")]);
    await first.notifier.observe([item("old-aaaa", "needs-you", "Which hose?"), item("new-bbbb", "to-review", "Still up")]);
    expect(first.sent).toHaveLength(1);
    expect(first.sent[0]).toMatchObject({
      title: "To review: Task new-bbbb",
      open: { type: "screen", screenId: "tasks", params: { id: "new-bbbb" } },
    });
    first.notifier.stop();

    const reloaded = setup();
    await reloaded.notifier.observe([item("old-aaaa", "needs-you", "Which hose?"), item("new-bbbb", "to-review")]);
    await reloaded.notifier.observe([item("old-aaaa", "needs-you", "Which hose?"), item("new-bbbb", "to-review")]);
    expect(reloaded.sent).toEqual([]);
  });

  it("tells a new question, not one already told, and tells again after leaving", async () => {
    const { notifier, sent } = setup();
    await notifier.observe([item("t-aaaa", "working")]);
    const seen = [
      ["needs-you", "Drip or soaker?"],
      ["needs-you", "waiting on a permission"],
      ["needs-you", "Drip or soaker?"],
      ["needs-you", "How long a hose?"],
      ["working", null],
      ["needs-you", "Drip or soaker?"],
    ] as const;
    for (const [state, detail] of seen) await notifier.observe([item("t-aaaa", state, detail)]);
    expect(sent.map((one) => one.body)).toEqual([
      "Drip or soaker?",
      "waiting on a permission",
      "How long a hose?",
      "Drip or soaker?",
    ]);
  });

  it("does not announce To review again after a turn that left the summary at review", async () => {
    const { notifier, sent } = setup();
    const reviewing = (state: TaskListItem["state"], said: "review" | "working") =>
      ({ ...item("t-aaaa", state), summary: { state: said, now: "PR up" } }) as TaskListItem;
    await notifier.observe([]);
    await notifier.observe([reviewing("to-review", "review")]);
    await notifier.observe([reviewing("working", "review")]);
    await notifier.observe([reviewing("to-review", "review")]);
    expect(sent.map((one) => one.body)).toEqual(["PR up"]);
    // Reworking it ends the round, and the next offer is told.
    await notifier.observe([reviewing("working", "working")]);
    await notifier.observe([reviewing("to-review", "review")]);
    expect(sent).toHaveLength(2);
  });

  it("keeps what it told about a task whose records cannot be read for a moment", async () => {
    const { notifier, sent } = setup();
    await notifier.observe([item("t-aaaa", "needs-you", "Q?")]);
    await notifier.observe([], ["t-aaaa"]);
    await notifier.observe([item("t-aaaa", "needs-you", "Q?")]);
    expect(sent).toEqual([]);
  });

  it("sends at most ten at once and then one every six seconds", async () => {
    const { notifier, sent, advance } = setup();
    await notifier.observe([]);
    const tasks = Array.from({ length: 13 }, (_, index) => item(`t${index}-aaaa`, "needs-you", "Q?"));
    await notifier.observe(tasks);
    expect(sent).toHaveLength(10);
    advance(6000);
    await notifier.observe(tasks);
    expect(sent).toHaveLength(11);
    advance(12_000);
    await notifier.observe(tasks);
    expect(sent).toHaveLength(13);
    notifier.stop();
  });
});

describe("the stall check", { timeout: 30_000 }, () => {
  async function setup() {
    const tasksRoot = join(root, "tasks");
    const id = await openTask(tasksRoot, "Stall me", "a-task");
    await summary(tasksRoot, id, "state: working");
    let now = Date.now();
    const clock = () => now;
    const stateFile = join(root, "task-stalls.json");
    const tracker = () => new StallTracker({ stateFile, now: clock });
    const agents = [agent({ id: "a-task", labels: { [CREW_LABELS.role]: CREW_LABELS.taskRole, [CREW_LABELS.task]: id } })];
    const { paseo, sent } = fakePaseo(agents);
    const overview = async (stall: StallTracker) => (await loadTasksOverview(tasksRoot, await stall.apply({}), true)).tasks;
    const sweep = async (stall: StallTracker) => stall.sweep(paseo, tasksRoot, await overview(stall), agents);
    return { tasksRoot, id, tracker, sweep, overview, sent, agents, advance: (ms: number) => (now += ms) };
  }

  it("nudges once after 30 idle minutes, then shows the task as stalled", async () => {
    const { tasksRoot, id, tracker, sweep, overview, sent, advance } = await setup();
    const stall = tracker();
    expect(await sweep(stall)).toEqual([]);
    advance(STALL_AFTER_MS - 60_000);
    expect(await sweep(stall)).toEqual([]);
    advance(120_000);
    expect(await sweep(stall)).toEqual([id]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain("<firstmate-tasks-nudge>");
    expect(sent[0]!.options.activeTurnBehavior).toBe("steer");
    expect((await overview(stall))[0]?.stalled).toBeUndefined();

    advance(STALL_GRACE_MS);
    expect((await overview(stall))[0]).toMatchObject({ state: "waiting", detail: "stalled", stalled: true });
    const detail = await loadTaskDetail(tasksRoot, id, await stall.apply({}));
    expect(detail.task.stalled).toBe(true);
    expect(detail.updates.map((update) => update.text)).toContain("Nudged: nothing of this task was running.");

    // Neither later nor after a reload is it nudged again.
    advance(STALL_AFTER_MS * 3);
    expect(await sweep(stall)).toEqual([]);
    expect(await sweep(tracker())).toEqual([]);
    expect(sent).toHaveLength(1);
  });

  it("starts over once the summary moves on, a worker runs, or the captain writes", async () => {
    const { tasksRoot, id, tracker, sweep, overview, sent, agents, advance } = await setup();
    const stall = tracker();
    advance(STALL_AFTER_MS + 1000);
    await sweep(stall);
    advance(STALL_GRACE_MS);

    await summary(tasksRoot, id, "state: waiting\nwaiting-on: the plumber");
    await sweep(stall);
    expect((await overview(stall))[0]).toMatchObject({ state: "waiting", detail: "the plumber" });

    await summary(tasksRoot, id, "state: working");
    advance(STALL_AFTER_MS + 1000);
    expect(await sweep(stall)).toEqual([id]);

    agents.push(
      agent({ id: "w", status: "running", labels: { [CREW_LABELS.role]: CREW_LABELS.taskCrewRole, [CREW_LABELS.task]: id } }),
    );
    await sweep(stall);
    agents.pop();
    advance(STALL_AFTER_MS + 1000);
    expect(await sweep(stall)).toEqual([id]);

    await stall.reset(id);
    advance(STALL_AFTER_MS + 1000);
    expect(await sweep(stall)).toEqual([id]);
    expect(sent).toHaveLength(4);
  });

  it("leaves alone a task that is running, asking, or recently active", async () => {
    const { id, tracker, sweep, sent, agents, advance } = await setup();
    const stall = tracker();
    advance(STALL_AFTER_MS + 1000);
    const task = agents[0]!;
    for (const change of [
      { status: "running" },
      { status: "error" },
      { pendingPermissions: [{}] },
      { updatedAt: new Date(Date.now() + STALL_AFTER_MS).toISOString() },
    ]) {
      agents[0] = { ...task, ...change } as PaseoAgent;
      expect(await sweep(stall)).toEqual([]);
    }
    agents[0] = task;
    expect(await sweep(stall)).toEqual([id]);
    expect(sent).toHaveLength(1);
  });
});
