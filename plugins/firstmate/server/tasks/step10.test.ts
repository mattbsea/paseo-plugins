import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { FirstmateConfigSchema, type FirstmateConfig } from "../../shared/fleet";
import type { TaskListItem } from "../../shared/tasks";
import type { PaseoAgent, PaseoApi } from "../host-types";
import { TEMPLATES, readTemplate } from "../templates";
import { listWatches, taskHeader } from "../watch-files";
import { nextRun, parseSchedule } from "../watch-schedule";
import { WatchRunner } from "../watches";
import { runFmTasks } from "./command";
import { datedTaskTitle, readRecurringState, writeRecurringState } from "./recurring";
import { TaskRequestsProcessor } from "./requests";
import { archiveTaskChannel, createTaskChannel, editTaskChannel, loadTasksOverview, renameTaskChannel } from "./service";

let tempRoot = "";
let homeDir = "";
let tasksRoot = "";
const prevPaseoHome = process.env.PASEO_HOME;

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "fm-step10-"));
  homeDir = join(tempRoot, "home");
  tasksRoot = join(tempRoot, "tasks");
  await mkdir(join(homeDir, "watches"), { recursive: true });
  await mkdir(join(tempRoot, "paseo"), { recursive: true });
  process.env.PASEO_HOME = join(tempRoot, "paseo");
});

afterEach(async () => {
  if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = prevPaseoHome;
  await rm(tempRoot, { recursive: true, force: true });
});

function makeConfig(): FirstmateConfig {
  return FirstmateConfigSchema.parse({ home: homeDir, tasksDir: tasksRoot, mateAgentId: "mate-1", tasksLimit: 10 });
}

/** Just enough of Paseo to launch a task: a first mate to take the model from, desks, and agents. */
function makeFakePaseo(): PaseoApi {
  const agents = new Map<string, PaseoAgent>();
  const agent = (id: string, labels: Record<string, string>): PaseoAgent =>
    ({
      id,
      workspaceId: "wks-1",
      title: id,
      provider: "claude",
      model: "claude-sonnet-4-5",
      status: "idle",
      cwd: homeDir,
      currentModeId: "bypassPermissions",
      availableModes: [],
      thinkingOptionId: null,
      pendingPermissions: [],
      requiresAttention: false,
      lastError: null,
      updatedAt: "2026-12-30T12:00:00Z",
      archivedAt: null,
      labels,
      metadata: {},
    }) as unknown as PaseoAgent;
  agents.set("mate-1", agent("mate-1", {}));
  const workspace = (id: string, cwd: string) => ({
    id,
    projectId: "prj-tasks",
    directory: cwd,
    refresh: async () => ({ id, workspaceDirectory: cwd, archivedAt: null }),
    agents: {
      create: async (input: { agentId: string; labels: Record<string, string> }) => {
        agents.set(input.agentId, agent(input.agentId, input.labels));
        return { id: input.agentId };
      },
    },
  });
  return {
    workspaces: {
      ref: (id: string) => workspace(id, ""),
      create: async (input: { source: { path: string } }) => workspace("wks-desk", input.source.path),
    },
    agents: {
      list: async () => ({ entries: [...agents.values()].map((a) => ({ agent: a })), pageInfo: { nextCursor: null } }),
      ref: (id: string) => ({
        refresh: async () => {
          const found = agents.get(id);
          if (!found) throw new Error(`Agent not found: ${id}`);
          return { agent: found, project: null };
        },
        timeline: { refetch: async () => ({ entries: [] }) },
        send: async () => {},
      }),
    },
    providers: {
      listModes: async () => ({ modes: [{ id: "bypassPermissions", label: "Bypass" }] }),
      listModels: async () => ({ models: [{ id: "claude-sonnet-4-5", label: "Sonnet" }] }),
    },
  } as unknown as PaseoApi;
}

function makeProcessor(): TaskRequestsProcessor {
  const processor = new TaskRequestsProcessor({
    readConfig: async () => makeConfig(),
    tasksRoot: async () => tasksRoot,
    createChannel: createTaskChannel,
    renameChannel: renameTaskChannel,
    editChannel: editTaskChannel,
    archiveChannel: archiveTaskChannel,
    collectRuntime: async () => ({}),
    launchHooks: { createProjectDir: async () => "prj-tasks", renameProjectDir: async () => {}, userHome: tempRoot },
    sweepIntervalMs: 60_000,
  });
  return processor;
}

let requestSeq = 0;

/** Files one recurring request, sweeps, and returns the result the processor wrote. */
async function fire(
  processor: TaskRequestsProcessor,
  payload: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  requestSeq += 1;
  const stem = `recurring-${String(requestSeq).padStart(4, "0")}`;
  const dir = join(tasksRoot, ".requests");
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, `${stem}.json.tmp`),
    JSON.stringify({ action: "create-task", from: "recurring", watch: "backups", brief: "Check the backups.", ...payload }),
  );
  await rename(join(dir, `${stem}.json.tmp`), join(dir, `${stem}.json`));
  const result = join(dir, `${stem}.result.json`);
  // The folder watcher may take it before this sweep does; either way the result appears.
  await processor.sweep();
  for (let attempt = 0; attempt < 200 && !existsSync(result); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return JSON.parse(await readFile(result, "utf8")) as Record<string, unknown>;
}

function started(): TaskRequestsProcessor {
  const processor = makeProcessor();
  processor.remember(makeFakePaseo());
  return processor;
}

async function tasks(): Promise<TaskListItem[]> {
  return (await runFmTasks(tasksRoot, ["task", "list"])).tasks as TaskListItem[];
}

/** The captain's Done and Cancel, as `fm-tasks` has them (the buttons arrive with step 6). */
async function close(id: string, how: "done" | "cancel"): Promise<void> {
  await runFmTasks(tasksRoot, ["--home", homeDir, "task", how, id, "--agents-idle"]);
}

const createdId = (result: Record<string, unknown>) => (result.task as TaskListItem).id;

async function state(watch = "backups") {
  return readRecurringState(tasksRoot, watch);
}

describe("recurring tasks: no duplicate while one is open", () => {
  it("creates a dated task, skips while it is open, and creates the next once it is done", async () => {
    const processor = started();
    const first = await fire(processor, { title: "Check the backups ran" });
    expect(first.ok).toBe(true);
    const firstTask = first.task as TaskListItem;
    expect(firstTask.createdFrom).toBe("recurring");
    expect(firstTask.channel).toBe("general");
    expect(firstTask.title).toMatch(/^Check the backups ran \(\d{4}-\d{2}-\d{2}\)$/);
    expect(await state()).toMatchObject({ watch: "backups", lastTaskId: firstTask.id, lastSkippedAt: null });

    const second = await fire(processor);
    expect(second).toEqual({ ok: true, action: "create-task", skipped: true, reason: "open-task-exists", taskId: firstTask.id });
    expect(await tasks()).toHaveLength(1);
    expect((await state())?.lastSkippedAt).not.toBeNull();
    expect((await state())?.createdAt).toBe(firstTask.createdAt);

    await close(firstTask.id, "done");
    const third = await fire(processor);
    expect(third.skipped).toBeUndefined();
    expect(createdId(third)).not.toBe(firstTask.id);
    expect(await tasks()).toHaveLength(2);
    expect((await state())?.lastTaskId).toBe(createdId(third));
    processor.stop();
  }, 60_000);

  it("treats queued, paused and failed tasks as open, and cancelled and deleted ones as not", async () => {
    const processor = started();
    const first = createdId(await fire(processor, { later: true }));
    expect((await fire(processor)).skipped).toBe(true);

    await close(first, "cancel");
    const second = createdId(await fire(processor));
    await runFmTasks(tasksRoot, ["task", "pause", second]);
    expect((await fire(processor)).skipped).toBe(true);
    await runFmTasks(tasksRoot, ["task", "resume", second]);
    await runFmTasks(tasksRoot, ["task", "fail", second, "--error", "no model"]);
    expect((await fire(processor)).skipped).toBe(true);

    // Deleted from disk altogether.
    await rm(join(tasksRoot, "general", second), { recursive: true });
    const third = await fire(processor);
    expect(third.skipped).toBeUndefined();
    expect(third.ok).toBe(true);
    processor.stop();
  }, 60_000);

  it("finds the open task from its history when the record is lost or names an older one", async () => {
    const processor = started();
    const first = createdId(await fire(processor));
    await rm(join(tasksRoot, ".recurring"), { recursive: true });
    expect(await fire(processor)).toMatchObject({ skipped: true, taskId: first });
    expect((await state())?.lastTaskId).toBe(first);

    await close(first, "done");
    const second = createdId(await fire(processor));
    // As a daemon stopped between making the task and recording it would leave things.
    await writeRecurringState(tasksRoot, { ...(await state())!, lastTaskId: first });
    expect(await fire(processor)).toMatchObject({ skipped: true, taskId: second });
    expect(await tasks()).toHaveLength(2);
    processor.stop();
  }, 60_000);

  it("keeps each watch's tasks apart", async () => {
    const processor = started();
    const backups = createdId(await fire(processor));
    const certs = await fire(processor, { watch: "certs" });
    expect(certs.skipped).toBeUndefined();
    expect(createdId(certs)).not.toBe(backups);
    expect((await fire(processor, { watch: "certs" })).taskId).toBe(createdId(certs));
    processor.stop();
  }, 60_000);

  it("refuses a watch name that could leave .recurring/, and a .recurring that is a link", async () => {
    const processor = started();
    for (const watch of ["../escape", "a/b", ".hidden", "", 7, "x".repeat(101)]) {
      const result = await fire(processor, { watch });
      expect(result.ok).toBe(false);
      expect(String(result.error)).toMatch(/watch/);
    }
    expect(existsSync(join(tempRoot, "escape.json"))).toBe(false);

    const outside = join(tempRoot, "outside");
    await mkdir(outside, { recursive: true });
    await mkdir(tasksRoot, { recursive: true });
    await symlink(outside, join(tasksRoot, ".recurring"));
    const linked = await fire(processor);
    expect(linked.ok).toBe(false);
    expect(await readdir(outside)).toEqual([]);
    // Nothing is made that could not be recorded.
    expect(existsSync(join(tasksRoot, "general"))).toBe(false);
    processor.stop();
  }, 60_000);

  it("records why a request made no task", async () => {
    const processor = started();
    const result = await fire(processor, { channel: "nowhere" });
    expect(result.ok).toBe(false);
    expect((await state())?.lastError).toMatch(/nowhere/);
    expect((await fire(processor)).ok).toBe(true);
    expect((await state())?.lastError).toBeNull();
    processor.stop();
  }, 60_000);

  it("dates a title once and keeps it within 140 characters", () => {
    const at = new Date(2026, 11, 30, 9, 0);
    expect(datedTaskTitle("Backups", at)).toBe("Backups (2026-12-30)");
    expect(datedTaskTitle("Backups 2026-12-30", at)).toBe("Backups 2026-12-30");
    expect(datedTaskTitle("x".repeat(140), at)).toHaveLength(140);
  });
});

async function writeWatch(name: string, header: string, body: string): Promise<void> {
  const path = join(homeDir, "watches", name);
  await writeFile(path, `#!/bin/sh\n${header}\n${body}\n`);
  await chmod(path, 0o755);
}

/** The recipe `templates/parts/tasks.md` gives the first mate, so it cannot drift from what works. */
async function recipeFromCharter(): Promise<string> {
  const charter = await readTemplate(TEMPLATES.tasks);
  const script = /```sh\n(#!\/bin\/sh\n[\s\S]*?)```/.exec(charter)?.[1];
  if (script === undefined) throw new Error("no recurring watch recipe in parts/tasks.md");
  return script;
}

function makeRunner(options: { tasksRoot: string | null; off?: string[]; now?: Date; env?: NodeJS.ProcessEnv }) {
  return new WatchRunner({
    home: async () => homeDir,
    disabled: async () => options.off ?? [],
    deliver: async () => "wait",
    stateFile: join(tempRoot, "watches.json"),
    scriptStateRoot: join(tempRoot, "watch-state"),
    tasksRoot: async () => options.tasksRoot,
    ...(options.now === undefined ? {} : { now: () => options.now! }),
    ...(options.env === undefined ? {} : { env: options.env }),
  });
}

describe("recurring task watches", () => {
  it("reads task metadata from the header only", () => {
    expect(taskHeader("#!/bin/sh\n# schedule: @daily\n")).toBeNull();
    expect(taskHeader("#!/bin/sh\n# task-channel: garden\n# task-title: Water check\n")).toEqual({
      channel: "garden",
      title: "Water check",
    });
    expect(taskHeader("#!/usr/bin/env node\n// recurring-task:\n")).toEqual({ channel: "general", title: null });
    expect(taskHeader("-- task-title: Only a title")).toEqual({ channel: "general", title: "Only a title" });
    expect(taskHeader(`${"\n".repeat(20)}# task-channel: garden`)).toBeNull();
  });

  it("marks a task-channel that is not a folder name invalid", async () => {
    await writeWatch("bad", "# schedule: @daily\n# task-channel: ../up", "true");
    const [watch] = await listWatches(homeDir);
    expect(watch?.invalid).toMatch(/task-channel/);
    expect(watch?.task?.channel).toBe("../up");
  });

  it("finds the next run, across days, months and leap years", () => {
    const after = new Date(2026, 11, 30, 9, 0, 30);
    const next = (text: string) => nextRun(parseSchedule(text), after);
    expect(next("0 9 * * *")).toEqual(new Date(2026, 11, 31, 9, 0));
    expect(next("1 9 * * *")).toEqual(new Date(2026, 11, 30, 9, 1));
    expect(next("*/15 * * * *")).toEqual(new Date(2026, 11, 30, 9, 15));
    expect(next("30 8 1 * *")).toEqual(new Date(2027, 0, 1, 8, 30));
    expect(next("0 0 29 2 *")).toEqual(new Date(2028, 1, 29, 0, 0));
    expect(next("0 0 30 2 *")).toBeNull();
    // 2026-12-30 is a Wednesday; day and weekday both restricted means either.
    expect(next("0 9 1 * 1")).toEqual(new Date(2027, 0, 1, 9, 0));
  });

  it("lists only recurring watches, with their switch, next run and failure", async () => {
    await writeWatch("plain", "# schedule: @daily", "true");
    await writeWatch("backups", "# schedule: 0 9 * * *\n# task-title: Check the backups", "exit 1");
    await writeWatch("certs", "# schedule: @weekly\n# task-channel: garden", "true");
    const runner = makeRunner({ tasksRoot, off: ["certs"], now: new Date(2026, 11, 30, 9, 0) });
    const [backups] = await listWatches(homeDir).then((all) => all.filter((w) => w.name === "backups"));
    await runner.runOne(homeDir, backups!, new Date(2026, 11, 30, 9, 0));
    expect(await runner.recurring()).toEqual([
      {
        name: "backups",
        title: "Check the backups",
        channel: "general",
        schedule: "0 9 * * *",
        enabled: true,
        nextRunAt: new Date(2026, 11, 31, 9, 0).toISOString().replace(".000Z", "Z"),
        lastRunAt: new Date(2026, 11, 30, 9, 0).toISOString().replace(".000Z", "Z"),
        invalid: null,
        problem: "it exited with code 1",
      },
      expect.objectContaining({ name: "certs", title: "certs", channel: "garden", enabled: false, problem: null }),
    ]);
    runner.stop();
  });

  it("gives a script the tasks folder, and takes an inherited one away without Tasks", async () => {
    await writeWatch("env", "# schedule: @daily", 'echo "${FIRSTMATE_TASKS-unset} ${FIRSTMATE_TASKS_REQUESTS-unset}"');
    const [watch] = await listWatches(homeDir);
    const env = { PATH: process.env.PATH, FIRSTMATE_TASKS: "/inherited", FIRSTMATE_TASKS_REQUESTS: "/inherited/x" };
    for (const [root, expected] of [
      [tasksRoot, `${tasksRoot} ${join(tasksRoot, ".requests")}`],
      [null, "unset unset"],
    ] as const) {
      const runner = makeRunner({ tasksRoot: root, env });
      await runner.runOne(homeDir, watch!);
      expect((await runner.summaries())[0]?.lastOutput).toBe(expected);
      runner.stop();
    }
  });

  it("runs the charter's recipe end to end: silent, one task, no duplicate, then the next", async () => {
    await writeWatch("backup-check", "", "");
    await writeFile(join(homeDir, "watches", "backup-check"), await recipeFromCharter());
    const [watch] = await listWatches(homeDir);
    expect(watch).toMatchObject({ invalid: null, task: { channel: "general" } });
    const runner = makeRunner({ tasksRoot });
    const processor = started();
    const run = async () => {
      // Two runs in one second still name different requests, by the shell's process id.
      await runner.runOne(homeDir, watch!);
      expect((await runner.summaries())[0]).toMatchObject({ lastResult: "silent", lastError: null });
      const dir = join(tasksRoot, ".requests");
      await processor.sweep();
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const names = await readdir(dir);
        const pending = names.filter((n) => n.endsWith(".json") && !n.endsWith(".result.json")
          && !names.includes(n.replace(/\.json$/, ".result.json")));
        if (pending.length === 0) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error("request never processed");
    };
    await run();
    expect(await tasks()).toHaveLength(1);
    await run();
    expect(await tasks()).toHaveLength(1);
    const [first] = await tasks();
    await close(first!.id, "done");
    await run();
    expect(await tasks()).toHaveLength(2);
    runner.stop();
    processor.stop();
  }, 60_000);
});

describe("Tasks overview: suggestions and scheduled", () => {
  const watch = {
    name: "backups",
    title: "Check the backups",
    channel: "general",
    schedule: "@daily",
    enabled: true,
    nextRunAt: "2026-12-31T00:00:00Z",
    lastRunAt: null,
    invalid: null,
    problem: null,
  };
  const suggestions = [{ label: "Update the runner", prompt: "Update web-shop's test runner." }];

  it("carries both before Tasks is initialized, creating nothing", async () => {
    const overview = await loadTasksOverview(tasksRoot, {}, true, { suggestions, recurring: [watch] });
    expect(overview.suggestions).toEqual(suggestions);
    expect(overview.scheduled).toEqual([{ ...watch, openTaskId: null, openTaskState: null }]);
    expect(existsSync(tasksRoot)).toBe(false);
  });

  it("names the open task a watch filed, and drops it once closed", async () => {
    const processor = started();
    const id = createdId(await fire(processor, { later: true }));
    let overview = await loadTasksOverview(tasksRoot, {}, true, { recurring: [watch] });
    expect(overview.scheduled[0]).toMatchObject({ openTaskId: id, openTaskState: "queued", problem: null });
    await close(id, "cancel");
    overview = await loadTasksOverview(tasksRoot, {}, true, { recurring: [watch] });
    expect(overview.scheduled[0]).toMatchObject({ openTaskId: null, openTaskState: null });
    processor.stop();
  }, 60_000);
});
