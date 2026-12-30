import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { supportsTasksVersion } from "../cli";
import type { PaseoAgent } from "../host-types";
import { runFmTasks } from "./command";
import {
  archiveTaskChannel,
  buildTaskRuntime,
  createTaskChannel,
  editTaskChannel,
  initTasksStore,
  loadTaskDetail,
  loadTasksOverview,
  normalizeActivity,
  readTaskProducedFile,
  renameTaskChannel,
} from "./service";

let tempDir = "";
let tasksRoot = "";

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "firstmate-tasks-srv-"));
  tasksRoot = join(tempDir, "tasks");
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

async function createTask(channel: string, title: string, brief: string, opts: { later?: boolean } = {}) {
  const briefPath = join(tempDir, `brief-${Math.random().toString(36).slice(2)}.md`);
  await writeFile(briefPath, brief, "utf8");
  const args = ["task", "create", "--channel", channel, "--title", title, "--brief-file", briefPath];
  if (opts.later) args.push("--later");
  const res = await runFmTasks(tasksRoot, args);
  return {
    id: (res.task as { id: string }).id,
    folder: res.folder as string,
  };
}

describe("supportsTasksVersion", () => {
  it("accepts Paseo 0.22 and newer, rejects older or unreadable versions", () => {
    expect(supportsTasksVersion("0.16.0")).toBe(false);
    expect(supportsTasksVersion("0.21.1")).toBe(false);
    expect(supportsTasksVersion("0.22.0")).toBe(true);
    expect(supportsTasksVersion("0.22.4\n")).toBe(true);
    expect(supportsTasksVersion("v1.0.0")).toBe(true);
    expect(supportsTasksVersion("")).toBe(false);
    expect(supportsTasksVersion("dev")).toBe(false);
  });
});

describe("buildTaskRuntime", () => {
  function agent(overrides: Partial<PaseoAgent>): PaseoAgent {
    return {
      id: "a1",
      workspaceId: "w1",
      title: null,
      provider: "claude",
      model: null,
      status: "idle",
      cwd: "/desk",
      pendingPermissions: [],
      requiresAttention: false,
      lastError: null,
      updatedAt: "2026-12-30T00:00:00Z",
      labels: {},
      ...overrides,
    } as unknown as PaseoAgent;
  }

  it("maps task agent status, running workers, and pending permissions", () => {
    const runtime = buildTaskRuntime(
      [agent({ labels: { "firstmate.role": "task", "firstmate.task": "t1" }, status: "running" })],
      [
        agent({ id: "w1", labels: { "firstmate.role": "task-crew", "firstmate.task": "t1" }, status: "running" }),
        agent({
          id: "w2",
          labels: { "firstmate.role": "task-crew", "firstmate.task": "t2" },
          status: "idle",
          pendingPermissions: [{ id: "p1" }] as unknown as PaseoAgent["pendingPermissions"],
        }),
      ],
    );
    expect(runtime).toEqual({
      t1: { agent: "running", workersRunning: 1 },
      t2: { permission: true },
    });
  });
});

describe("loadTasksOverview & channels", () => {
  it("reports uninitialized without creating folders on disk", async () => {
    const overview = await loadTasksOverview(tasksRoot);
    expect(overview).toEqual({
      supported: true,
      initialized: false,
      tasksRoot,
      channels: [],
      tasks: [],
      needsUser: 0,
      brokenChannels: [],
      brokenTasks: [],
      suggestions: [],
      scheduled: [],
    });
    expect(existsSync(tasksRoot)).toBe(false);
  });

  it("reports unsupported when daemon version is below 0.22", async () => {
    const overview = await loadTasksOverview(tasksRoot, {}, false);
    expect(overview.supported).toBe(false);
    expect(overview.initialized).toBe(false);
  });

  it("auto-inits on creating a channel, renames without moving, edits, and archives/unarchives", async () => {
    const created = await createTaskChannel(tasksRoot, {
      name: "Garden",
      icon: "sprout",
      purpose: "Raised beds and watering.",
    });
    expect(created.slug).toBe("garden");
    expect(existsSync(join(tasksRoot, "general"))).toBe(true);
    expect(existsSync(join(tasksRoot, "garden"))).toBe(true);

    const renamed = await renameTaskChannel(tasksRoot, { slug: "garden", name: "Backyard garden" });
    expect(renamed.name).toBe("Backyard garden");
    expect(renamed.slug).toBe("garden");
    expect(existsSync(join(tasksRoot, "garden"))).toBe(true);

    const edited = await editTaskChannel(tasksRoot, { slug: "garden", icon: "leaf", purpose: "Drip setup." });
    expect(edited.icon).toBe("leaf");
    expect(edited.purpose).toBe("Drip setup.");

    await expect(renameTaskChannel(tasksRoot, { slug: "general", name: "Misc" })).rejects.toThrow(/general/i);
    await expect(archiveTaskChannel(tasksRoot, { slug: "general", archived: true })).rejects.toThrow(/general/i);

    const task = await createTask("garden", "Water beds", "Set up drip line.");
    await expect(archiveTaskChannel(tasksRoot, { slug: "garden", archived: true })).rejects.toThrow(/open tasks/i);

    const fakeHome = join(tempDir, "home");
    await mkdir(fakeHome, { recursive: true });
    await runFmTasks(tasksRoot, ["--home", fakeHome, "task", "cancel", task.id, "--agents-idle"]);
    const archived = await archiveTaskChannel(tasksRoot, { slug: "garden", archived: true });
    expect(archived.archived).toBe(true);

    const unarchived = await archiveTaskChannel(tasksRoot, { slug: "garden", archived: false });
    expect(unarchived.archived).toBe(false);
  }, 15_000);
});

describe("task detail, activity, and files", () => {
  it("loads derived states, brief, steps, updates, and files with symlink protection", async () => {
    await initTasksStore(tasksRoot);
    await createTaskChannel(tasksRoot, { name: "Garden", icon: "sprout", purpose: "Watering." });
    const q = await createTask("garden", "Plan raised-bed irrigation", "Water the raised beds automatically.");
    await runFmTasks(tasksRoot, ["task", "opened", q.id]);
    await writeFile(
      join(q.folder, "summary.md"),
      [
        "state: question",
        "hold: Drip line or soaker hose?",
        "actions: Drip line => Use drip line | Soaker hose => Use soaker hose",
        "repos: garden-controller@task/" + q.id,
        "updated: 2026-12-30T14:02:00Z",
        "",
        "## Goal",
        "Sizing a drip setup for the two beds.",
        "",
        "## Now",
        "Choosing the watering line.",
        "",
        "## Decisions",
        "- 2026-12-30: reuse the existing tap timer.",
        "",
        "## For the other tasks",
        "Tap timer is on outlet 2.",
      ].join("\n"),
      "utf8",
    );
    await runFmTasks(tasksRoot, [
      "task",
      "log",
      q.id,
      "--type",
      "turn",
      "--data",
      JSON.stringify({
        text: "Asked you which watering line to use.",
        steps: [
          { text: "Measure the beds", status: "completed", detail: "Two beds" },
          { text: "Choose the watering line", status: "in_progress" },
          { text: "Write the parts list", status: "pending" },
        ],
      }),
    ]);

    const filesDir = join(q.folder, "files");
    await mkdir(join(filesDir, "notes"), { recursive: true });
    await writeFile(join(filesDir, "bed-measurements.md"), "# Beds\n\nTwo beds.\n", "utf8");
    await writeFile(join(filesDir, "binary.bin"), Buffer.from([0x89, 0x50, 0x00, 0x47]));
    const outside = join(tempDir, "secret.md");
    await writeFile(outside, "top secret", "utf8");
    await symlink(outside, join(filesDir, "escape.md"));

    const queued = await createTask("garden", "Order seed", "Buy spring seeds.", { later: true });
    const overview = await loadTasksOverview(tasksRoot);
    expect(overview.initialized).toBe(true);
    expect(overview.needsUser).toBe(1);
    expect(overview.tasks.map((t) => [t.id, t.state])).toEqual([
      [q.id, "needs-you"],
      [queued.id, "queued"],
    ]);

    const detail = await loadTaskDetail(tasksRoot, q.id);
    expect(detail.brief).toContain("Water the raised beds automatically.");
    expect(detail.steps).toEqual([
      { text: "Measure the beds", status: "completed", detail: "Two beds" },
      { text: "Choose the watering line", status: "in_progress", detail: null },
      { text: "Write the parts list", status: "pending", detail: null },
    ]);
    expect(detail.updates[0]?.text).toBe("Asked you which watering line to use.");
    expect(detail.files.map((f) => f.path)).toEqual(["bed-measurements.md", "binary.bin"]);

    const md = await readTaskProducedFile(tasksRoot, q.id, "bed-measurements.md");
    expect(md.content).toBe("# Beds\n\nTwo beds.\n");
    expect(md.binary).toBe(false);

    const bin = await readTaskProducedFile(tasksRoot, q.id, "binary.bin");
    expect(bin.content).toBeNull();
    expect(bin.binary).toBe(true);

    await expect(readTaskProducedFile(tasksRoot, q.id, "escape.md")).rejects.toThrow(/outside/i);
    await expect(readTaskProducedFile(tasksRoot, q.id, "../task.json")).rejects.toThrow(/outside/i);
  }, 15_000);

  it("clears steps when a later event provides an empty list", () => {
    const parsed = normalizeActivity([
      { type: "turn", at: "2026-12-30T10:00:00Z", todos: [{ text: "Step 1", completed: false }] },
      { type: "turn", at: "2026-12-30T10:05:00Z", todos: [] },
    ]);
    expect(parsed.steps).toEqual([]);
    expect(parsed.updates).toHaveLength(2);
  });
});
