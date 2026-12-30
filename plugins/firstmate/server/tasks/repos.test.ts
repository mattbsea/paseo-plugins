import { execFileSync, spawn } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginLifecycleRegistration } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FirstmateConfigSchema, type FirstmateConfig } from "../../shared/fleet";
import { renderCharter } from "../charter";
import { daemonSupportsTasks } from "../cli";
import { migrateLegacyFiles, readFirstmateConfig, resolveTasksRoot, updateFirstmateConfig } from "../config";
import { legacyPluginDir, pluginDir } from "../data-dir";
import { prepareHome } from "../home";
import { fmTasksPath } from "./fm-tasks";
import { copyRepoFilesForWorktree, registerRepoFiles } from "./repo-files";
import {
  REPO_CLONES_OFF,
  addRepo,
  bundleRepo,
  checkWorktree,
  fetchRepo,
  landRepo,
  listRepos,
  removeWorktree,
  repoLeftovers,
} from "./repos";

const previousPaseoHome = process.env.PASEO_HOME;
const tempDirs: string[] = [];

async function makeTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "core.hooksPath=/dev/null",
      ...args,
    ],
    { cwd, encoding: "utf8" },
  ).trim();
}

async function initSourceRepo(root: string, name = "garden-source"): Promise<string> {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  await writeFile(join(dir, ".gitignore"), ".env\nconfig/local.json\n", "utf8");
  await writeFile(join(dir, "README.md"), "# Garden\n", "utf8");
  git(dir, "add", ".gitignore", "README.md");
  git(dir, "commit", "-q", "-m", "initial");
  return dir;
}

async function commitFile(repo: string, rel: string, content: string, message: string): Promise<string> {
  const target = join(repo, rel);
  await mkdir(join(target, ".."), { recursive: true });
  await writeFile(target, content, "utf8");
  git(repo, "add", rel);
  git(repo, "commit", "-q", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function holdFlock(lockPath: string, ms: number): Promise<{ ready: Promise<void>; done: Promise<void> }> {
  await mkdir(join(lockPath, ".."), { recursive: true });
  const seconds = (ms / 1000).toFixed(2);
  const child = spawn("flock", [lockPath, "sh", "-c", `echo READY; sleep ${seconds}`], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const ready = new Promise<void>((resolve, reject) => {
    child.stdout.setEncoding("utf8").once("data", () => resolve());
    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0) reject(new Error(`flock exited with ${code}`));
    });
  });
  const done = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`flock exited with ${code}`));
    });
  });
  return { ready, done };
}

function fakeLifecycle() {
  const hooks = new Map<string, (payload: unknown, context: unknown) => Promise<unknown>>();
  const server = {
    addHook(name: string, handler: (payload: unknown, context: unknown) => Promise<unknown>) {
      hooks.set(name, handler);
      return () => {
        hooks.delete(name);
      };
    },
  } as unknown as PluginLifecycleRegistration;
  return {
    server,
    hooks,
    async callWorktreeAfter(worktree: { path: string; branch: string; sourceCheckout: string; untrusted: boolean }) {
      const handler = hooks.get("worktree.create.after");
      if (handler === undefined) throw new Error("worktree.create.after hook not registered");
      await handler({ worktree }, {});
    },
  };
}

let paseoHome = "";

beforeEach(async () => {
  paseoHome = await makeTemp("fm-step4-paseo-");
  process.env.PASEO_HOME = paseoHome;
});

afterEach(async () => {
  if (previousPaseoHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousPaseoHome;
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("useRepoClones setting and gating", () => {
  it("defaults to false, leaves prepareHome unchanged, and gates every repo call and hook", async () => {
    const config = FirstmateConfigSchema.parse({});
    expect(config.useRepoClones).toBe(false);

    const home = await makeTemp("fm-home-off-");
    await prepareHome(home, config);
    expect(await exists(join(home, "repos"))).toBe(false);
    expect(await exists(join(home, "repo-files"))).toBe(false);
    expect(await exists(join(home, "backups"))).toBe(false);
    const tasksRoot = (await daemonSupportsTasks()) ? resolveTasksRoot({ ...config, home }) : undefined;
    expect(await readFile(join(home, "AGENTS.md"), "utf8")).toBe(
      await renderCharter({
        home,
        crewProvider: "",
        crewModeId: "",
        useRepoClones: false,
        ...(tasksRoot === undefined ? {} : { tasksRoot }),
      }),
    );
    expect(await readFile(join(home, "AGENTS.md"), "utf8")).not.toContain("## 11. Repository clones");

    await updateFirstmateConfig({ home });
    expect(await listRepos(readFirstmateConfig)).toEqual({ enabled: false, home, repos: [] });

    await expect(addRepo(readFirstmateConfig, { name: "garden", source: "/x", mode: "local-only" })).rejects.toThrow(
      REPO_CLONES_OFF,
    );
    await expect(fetchRepo(readFirstmateConfig, { name: "garden" })).rejects.toThrow(REPO_CLONES_OFF);
    await expect(
      landRepo(readFirstmateConfig, { name: "garden", branch: "task/a-1234", commit: "a".repeat(40) }),
    ).rejects.toThrow(REPO_CLONES_OFF);
    await expect(bundleRepo(readFirstmateConfig, { name: "garden" })).rejects.toThrow(REPO_CLONES_OFF);
    await expect(repoLeftovers(readFirstmateConfig, { path: home })).rejects.toThrow(REPO_CLONES_OFF);
    await expect(checkWorktree(readFirstmateConfig, { path: home })).rejects.toThrow(REPO_CLONES_OFF);
    await expect(removeWorktree(readFirstmateConfig, { path: home })).rejects.toThrow(REPO_CLONES_OFF);

    // Even if repo-files/<name> exists, the hook does nothing while the setting is off.
    const root = await makeTemp("fm-off-repo-");
    const source = await initSourceRepo(root);
    const clone = join(home, "repos", "garden");
    await mkdir(join(home, "repos"), { recursive: true });
    git(home, "clone", "-q", source, clone);
    await mkdir(join(home, "repo-files", "garden"), { recursive: true });
    await writeFile(join(home, "repo-files", "garden", ".env"), "SECRET=1\n", "utf8");
    const tree = join(root, "wt-off");
    git(clone, "worktree", "add", "-q", "-b", "task/off-1111", tree);

    const lifecycle = fakeLifecycle();
    const stop = registerRepoFiles(lifecycle.server, readFirstmateConfig);
    await lifecycle.callWorktreeAfter({
      path: tree,
      branch: "task/off-1111",
      sourceCheckout: clone,
      untrusted: false,
    });
    expect(await exists(join(tree, ".env"))).toBe(false);
    stop();
  });

  it("creates clone directories and appends section 11 when enabled, and reverts cleanly when disabled", async () => {
    const home = await makeTemp("fm-home-on-");
    const offConfig = FirstmateConfigSchema.parse({ useRepoClones: false });
    const onConfig = FirstmateConfigSchema.parse({ useRepoClones: true });

    await prepareHome(home, onConfig);
    expect(await exists(join(home, "repos"))).toBe(true);
    expect(await exists(join(home, "repo-files"))).toBe(true);
    expect(await exists(join(home, "backups"))).toBe(true);
    const onAgents = await readFile(join(home, "AGENTS.md"), "utf8");
    const tasksRoot = (await daemonSupportsTasks()) ? resolveTasksRoot({ ...onConfig, home }) : undefined;
    expect(onAgents).toContain("## 11. Repository clones");
    if (tasksRoot !== undefined) expect(onAgents).toContain("## 11. Tasks");
    expect(onAgents).toContain(home);
    expect(onAgents).toContain(await fmTasksPath());
    expect(onAgents).not.toMatch(/\{\{[a-zA-Z]+\}\}/);

    await prepareHome(home, offConfig);
    expect(await readFile(join(home, "AGENTS.md"), "utf8")).toBe(
      await renderCharter({
        home,
        crewProvider: "",
        crewModeId: "",
        useRepoClones: false,
        ...(tasksRoot === undefined ? {} : { tasksRoot }),
      }),
    );
  });

  it("leaves a legacy home alone if repos/ holds clones", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const legacyHome = join(legacyPluginDir(), "home");
    await mkdir(join(legacyHome, "repos", "garden"), { recursive: true });
    await writeFile(join(legacyHome, "AGENTS.md"), "charter", "utf8");

    migrateLegacyFiles();

    expect(await exists(join(pluginDir(), "home"))).toBe(false);
    expect(await readFile(join(legacyHome, "AGENTS.md"), "utf8")).toBe("charter");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("repos/"));
  });

  it("handles older hosts without worktree.create.after and rethrows other registration errors", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const older = {
      addHook() {
        throw new Error("Unknown lifecycle hook: worktree.create.after");
      },
    } as unknown as PluginLifecycleRegistration;
    const stop = registerRepoFiles(older, async () => FirstmateConfigSchema.parse({}));
    expect(typeof stop).toBe("function");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("worktree.create.after"));
    stop();

    const broken = {
      addHook() {
        throw new Error("boom");
      },
    } as unknown as PluginLifecycleRegistration;
    expect(() => registerRepoFiles(broken, async () => FirstmateConfigSchema.parse({}))).toThrow("boom");
  });
});

describe("copyRepoFilesForWorktree", () => {
  async function setupCloneAndFiles() {
    const root = await makeTemp("fm-repofiles-");
    const home = await makeTemp("fm-repofiles-home-");
    const source = await initSourceRepo(root);
    await mkdir(join(home, "repos"), { recursive: true });
    const clone = join(home, "repos", "garden");
    git(home, "clone", "-q", source, clone);
    const filesDir = join(home, "repo-files", "garden");
    await mkdir(join(filesDir, "config"), { recursive: true });
    await mkdir(join(filesDir, "bin"), { recursive: true });
    await writeFile(join(filesDir, ".env"), "API_KEY=secret\n", { encoding: "utf8", mode: 0o600 });
    await writeFile(join(filesDir, "config", "local.json"), '{"local":true}\n', "utf8");
    await writeFile(join(filesDir, "bin", "helper.sh"), "#!/bin/sh\necho ok\n", "utf8");
    await chmod(join(filesDir, "bin", "helper.sh"), 0o755);
    await writeFile(join(filesDir, "README.md"), "must not overwrite\n", "utf8");
    return { root, home, source, clone, filesDir };
  }

  it("copies top-level and nested files preserving modes, skips existing tracked files, and resolves linked source worktrees", async () => {
    const { root, home, clone } = await setupCloneAndFiles();
    const wt1 = join(root, "wt-1");
    const wt2 = join(root, "wt-2");
    git(clone, "worktree", "add", "-q", "-b", "task/one-1111", wt1);
    git(clone, "worktree", "add", "-q", "-b", "task/two-2222", wt2);

    const first = await copyRepoFilesForWorktree(home, { path: wt1, sourceCheckout: clone });
    expect(first).toEqual({
      repo: "garden",
      copied: [".env", "bin/helper.sh", "config/local.json"],
      skipped: ["README.md"],
    });
    expect(await readFile(join(wt1, ".env"), "utf8")).toBe("API_KEY=secret\n");
    expect((await stat(join(wt1, ".env"))).mode & 0o777).toBe(0o600);
    expect((await stat(join(wt1, "bin", "helper.sh"))).mode & 0o777).toBe(0o755);
    expect(await readFile(join(wt1, "config", "local.json"), "utf8")).toBe('{"local":true}\n');
    expect(await readFile(join(wt1, "README.md"), "utf8")).toBe("# Garden\n");

    // Linked sourceCheckout (not the clone path itself): resolved via .git -> commondir.
    const second = await copyRepoFilesForWorktree(home, { path: wt2, sourceCheckout: wt1 });
    expect(second.repo).toBe("garden");
    expect(second.copied).toEqual([".env", "bin/helper.sh", "config/local.json"]);
    expect(await readFile(join(wt2, ".env"), "utf8")).toBe("API_KEY=secret\n");
  });

  it("skips untrusted worktrees and unrelated repositories", async () => {
    const { root, home, clone } = await setupCloneAndFiles();
    const untrusted = join(root, "wt-untrusted");
    git(clone, "worktree", "add", "-q", "-b", "task/fork-3333", untrusted);
    expect(await copyRepoFilesForWorktree(home, { path: untrusted, sourceCheckout: clone, untrusted: true })).toEqual({
      repo: null,
      copied: [],
      skipped: [],
    });
    expect(await exists(join(untrusted, ".env"))).toBe(false);

    const other = await initSourceRepo(root, "other");
    const otherWt = join(root, "other-wt");
    git(other, "worktree", "add", "-q", "-b", "task/other-4444", otherWt);
    expect(await copyRepoFilesForWorktree(home, { path: otherWt, sourceCheckout: other })).toEqual({
      repo: null,
      copied: [],
      skipped: [],
    });
  });

  it("refuses .git, symlinks in repo-files, symlinked repo-files root, and symlinks inside the worktree", async () => {
    const { root, home, clone, filesDir } = await setupCloneAndFiles();
    const wt = join(root, "wt-safe");
    git(clone, "worktree", "add", "-q", "-b", "task/safe-5555", wt);

    // .git entry in repo-files
    await writeFile(join(filesDir, ".git"), "bad", "utf8");
    await expect(copyRepoFilesForWorktree(home, { path: wt, sourceCheckout: clone })).rejects.toThrow('.git');
    await rm(join(filesDir, ".git"));

    // Symlink file in repo-files
    const outside = join(root, "outside.txt");
    await writeFile(outside, "nope", "utf8");
    await symlink(outside, join(filesDir, "link.txt"));
    await expect(copyRepoFilesForWorktree(home, { path: wt, sourceCheckout: clone })).rejects.toThrow("symlink");
    await rm(join(filesDir, "link.txt"));

    // Symlinked destination parent directory in worktree
    await rm(join(wt, "config"), { recursive: true, force: true });
    await symlink(root, join(wt, "config"));
    await expect(copyRepoFilesForWorktree(home, { path: wt, sourceCheckout: clone })).rejects.toThrow("symlink");
    await rm(join(wt, "config"));

    // Symlinked destination leaf in worktree
    await rm(join(wt, ".env"), { force: true });
    await symlink(outside, join(wt, ".env"));
    await expect(copyRepoFilesForWorktree(home, { path: wt, sourceCheckout: clone })).rejects.toThrow("symlink");
    await rm(join(wt, ".env"));

    // Never copy into the clone itself
    await expect(copyRepoFilesForWorktree(home, { path: clone, sourceCheckout: clone })).rejects.toThrow(
      "into clone directory",
    );

    // Symlinked repo-files root directory
    const movedRepoFiles = join(root, "repo-files-real");
    await rm(join(home, "repo-files"), { recursive: true });
    await mkdir(movedRepoFiles, { recursive: true });
    await symlink(movedRepoFiles, join(home, "repo-files"));
    await expect(copyRepoFilesForWorktree(home, { path: wt, sourceCheckout: clone })).rejects.toThrow(
      "not a real directory",
    );
  });
});

describe("end-to-end repository clones and two tasks landing into one repo", { timeout: 20_000 }, () => {
  it("clones a local-only repo, copies repo-files to two worktrees, serializes landing under flock, bundles, and checks worktrees", async () => {
    const root = await makeTemp("fm-e2e-");
    const home = await makeTemp("fm-e2e-home-");
    const source = await initSourceRepo(root);
    await updateFirstmateConfig({ home, useRepoClones: true });
    const config: FirstmateConfig = await readFirstmateConfig();
    await prepareHome(home, config);
    await writeFile(join(home, "data", "projects.md"), `# Projects\n\n- garden [local-only] - ${source}\n`, "utf8");

    const listedBefore = await listRepos(readFirstmateConfig);
    expect(listedBefore).toMatchObject({ enabled: true, home });
    expect(listedBefore.repos).toHaveLength(1);
    expect(listedBefore.repos[0]?.clone).toBeNull();

    const added = await addRepo(readFirstmateConfig, { name: "garden" });
    expect(added.path).toBe(join(home, "repos", "garden"));
    expect(added.mode).toBe("local-only");
    expect(added.defaultBranch).toBe("main");
    expect(git(added.path, "remote")).toBe("");

    await mkdir(join(home, "repo-files", "garden", "config"), { recursive: true });
    await writeFile(join(home, "repo-files", "garden", ".env"), "GARDEN=1\n", "utf8");
    await writeFile(join(home, "repo-files", "garden", "config", "local.json"), '{"beds":2}\n', "utf8");

    const lifecycle = fakeLifecycle();
    const stop = registerRepoFiles(lifecycle.server, readFirstmateConfig);
    try {
      const wt1 = join(root, "beds-a1b2");
      const wt2 = join(root, "valve-c3d4");
      git(added.path, "worktree", "add", "-q", "-b", "task/beds-a1b2", wt1);
      git(added.path, "worktree", "add", "-q", "-b", "task/valve-c3d4", wt2);
      await lifecycle.callWorktreeAfter({
        path: wt1,
        branch: "task/beds-a1b2",
        sourceCheckout: added.path,
        untrusted: false,
      });
      await lifecycle.callWorktreeAfter({
        path: wt2,
        branch: "task/valve-c3d4",
        sourceCheckout: added.path,
        untrusted: false,
      });
      expect(await readFile(join(wt1, ".env"), "utf8")).toBe("GARDEN=1\n");
      expect(await readFile(join(wt1, "config", "local.json"), "utf8")).toBe('{"beds":2}\n');
      expect(await readFile(join(wt2, ".env"), "utf8")).toBe("GARDEN=1\n");
      expect(await readFile(join(wt2, "config", "local.json"), "utf8")).toBe('{"beds":2}\n');

      const commit1 = await commitFile(wt1, "beds.txt", "raised beds\n", "add beds");
      const commit2 = await commitFile(wt2, "valve.txt", "zone 1\n", "add valve");

      // Task 1 lands cleanly and produces the backup bundle.
      const firstLand = await landRepo(readFirstmateConfig, {
        name: "garden",
        branch: "task/beds-a1b2",
        commit: commit1,
      });
      expect(firstLand.landed).toBe(true);
      expect(firstLand.alreadyLanded).toBe(false);
      expect(git(added.path, "rev-parse", "main")).toBe(commit1);
      expect(await exists(join(home, "backups", "garden.bundle"))).toBe(true);

      // Task 2 diverged from base and cannot fast-forward.
      await expect(
        landRepo(readFirstmateConfig, { name: "garden", branch: "task/valve-c3d4", commit: commit2 }),
      ).rejects.toThrow(/fast-forward/i);

      // Rebase Task 2 onto main; the old approved commit must still be refused.
      git(wt2, "rebase", "main");
      const commit2Rebased = git(wt2, "rev-parse", "HEAD");
      expect(commit2Rebased).not.toBe(commit2);
      await expect(
        landRepo(readFirstmateConfig, { name: "garden", branch: "task/valve-c3d4", commit: commit2 }),
      ).rejects.toThrow(/not the approved/i);

      // Hold the repository lock externally and verify landRepo waits for it before landing.
      const lockPath = join(home, "repos", ".locks", "garden");
      const lock = await holdFlock(lockPath, 600);
      await lock.ready;
      const startedAt = Date.now();
      const secondLand = await landRepo(readFirstmateConfig, {
        name: "garden",
        branch: "task/valve-c3d4",
        commit: commit2Rebased,
      });
      const elapsedMs = Date.now() - startedAt;
      await lock.done;
      expect(elapsedMs).toBeGreaterThanOrEqual(450);
      expect(secondLand.landed).toBe(true);
      expect(git(added.path, "rev-parse", "main")).toBe(commit2Rebased);

      // Restore from backups/garden.bundle and verify both tasks' files exist on main.
      const restored = join(root, "restored");
      git(root, "clone", "-q", secondLand.bundle, restored);
      expect(await readFile(join(restored, "beds.txt"), "utf8")).toBe("raised beds\n");
      expect(await readFile(join(restored, "valve.txt"), "utf8")).toBe("zone 1\n");

      // Worktree check and removal: refuse dirty, remove clean while keeping branch.
      const checkClean = await checkWorktree(readFirstmateConfig, { path: wt1 });
      expect(checkClean.ignored).toEqual([".env", "config/", "config/local.json"]);
      const removed = await removeWorktree(readFirstmateConfig, { path: wt1 });
      expect(removed.removed).toBe(true);
      expect(await exists(wt1)).toBe(false);
      expect(git(added.path, "rev-parse", "task/beds-a1b2")).toBe(commit1);

      await writeFile(join(wt2, "dirty.txt"), "wip\n", "utf8");
      await expect(checkWorktree(readFirstmateConfig, { path: wt2 })).rejects.toThrow(/uncommitted/i);
      await expect(removeWorktree(readFirstmateConfig, { path: wt2 })).rejects.toThrow(/uncommitted/i);
      expect(await exists(wt2)).toBe(true);

      // Explicit bundle call succeeds too.
      const bundled = await bundleRepo(readFirstmateConfig, { name: "garden" });
      expect(bundled.bundle).toBe(join(home, "backups", "garden.bundle"));
    } finally {
      stop();
    }
  });

  it("fetches a remote clone under lock and reports leftovers on a checkout", async () => {
    const root = await makeTemp("fm-remote-");
    const home = await makeTemp("fm-remote-home-");
    const source = await initSourceRepo(root, "web-source");
    await updateFirstmateConfig({ home, useRepoClones: true });
    await prepareHome(home, await readFirstmateConfig());

    const added = await addRepo(readFirstmateConfig, {
      name: "web",
      source: `file://${source}`,
      mode: "direct-PR",
    });
    expect(added.mode).toBe("direct-PR");
    const upstreamTip = await commitFile(source, "index.html", "<h1>hi</h1>\n", "add index");
    const fetched = await fetchRepo(readFirstmateConfig, { name: "web" });
    expect(fetched).toEqual({ name: "web", fetched: true });
    expect(git(added.path, "rev-parse", "origin/main")).toBe(upstreamTip);

    const checkout = join(root, "web-checkout");
    git(root, "clone", "-q", source, checkout);
    await writeFile(join(checkout, "scratch.txt"), "dirty\n", "utf8");
    const leftovers = await repoLeftovers(readFirstmateConfig, { path: checkout });
    expect(leftovers.clean).toBe(false);
    expect(leftovers.uncommitted).toContain("?? scratch.txt");
  });
});
