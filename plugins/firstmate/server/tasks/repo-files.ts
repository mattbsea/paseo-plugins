/**
 * Copies untracked per-repository files from `<home>/repo-files/<name>/` into each
 * new worktree created from `<home>/repos/<name>` through Paseo's `worktree.create.after`
 * hook, while `config.useRepoClones` is enabled.
 *
 * Refuses symlinks in `repo-files/` or destination paths, refuses `.git` entries,
 * skips files that already exist in the worktree, and never copies into untrusted
 * checkouts or into the clone itself.
 */
import { constants, type Stats } from "node:fs";
import { chmod, copyFile, lstat, mkdir, readdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import type { PluginLifecycleRegistration } from "@getpaseo/plugin/server";

import type { FirstmateConfig } from "../../shared/fleet";
import { resolveHome } from "../config";

/** Matches `repo_name` in `bin/fm_tasks/common.py`. */
const REPO_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

function isValidRepoName(name: string): boolean {
  return REPO_NAME_PATTERN.test(name) && !name.includes("..") && !name.endsWith(".") && !name.endsWith(".lock");
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

async function lstatOrNull(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

async function isRealDirectory(path: string): Promise<boolean> {
  const info = await lstatOrNull(path);
  return info !== null && !info.isSymbolicLink() && info.isDirectory();
}

async function cloneNameForWorktree(
  realRepos: string,
  worktree: { path: string; sourceCheckout: string },
): Promise<string | null> {
  const realSource = await realpath(worktree.sourceCheckout).catch(() => null);
  if (realSource !== null && dirname(realSource) === realRepos) {
    return basename(realSource);
  }

  const dotGitPath = join(worktree.path, ".git");
  const dotGitInfo = await lstatOrNull(dotGitPath);
  if (dotGitInfo === null || dotGitInfo.isSymbolicLink() || !dotGitInfo.isFile()) return null;

  const dotGitText = await readFile(dotGitPath, "utf8");
  const match = /^gitdir:\s*(.+)$/m.exec(dotGitText);
  const rawGitDir = match?.[1]?.trim();
  if (rawGitDir === undefined || rawGitDir === "") return null;

  const gitDir = resolve(worktree.path, rawGitDir);
  const commonDirPath = join(gitDir, "commondir");
  const commonDirInfo = await lstatOrNull(commonDirPath);
  const rawCommonDir =
    commonDirInfo !== null && !commonDirInfo.isSymbolicLink() && commonDirInfo.isFile()
      ? (await readFile(commonDirPath, "utf8")).trim()
      : "../..";
  if (rawCommonDir === "") return null;

  const commonGit = await realpath(resolve(gitDir, rawCommonDir)).catch(() => null);
  if (commonGit !== null && basename(commonGit) === ".git" && dirname(dirname(commonGit)) === realRepos) {
    return basename(dirname(commonGit));
  }
  return null;
}

async function ensureDestinationDirectory(
  worktreePath: string,
  relFile: string,
  parentSegments: readonly string[],
): Promise<void> {
  let current = worktreePath;
  for (let i = 0; i < parentSegments.length; i += 1) {
    const segment = parentSegments[i]!;
    current = join(current, segment);
    const component = parentSegments.slice(0, i + 1).join("/");
    let info = await lstatOrNull(current);
    if (info === null) {
      try {
        await mkdir(current);
        continue;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        info = await lstat(current);
      }
    }
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing to copy "${relFile}": destination path component "${component}" is a symlink.`);
    }
    if (!info.isDirectory()) {
      throw new Error(`Cannot copy "${relFile}": destination path component "${component}" is not a directory.`);
    }
  }
}

async function copyDirectoryEntries(
  repoName: string,
  sourceDir: string,
  worktreePath: string,
  segments: readonly string[],
  copied: string[],
  skipped: string[],
): Promise<void> {
  const entries = (await readdir(sourceDir)).sort((a, b) => a.localeCompare(b));
  for (const entry of entries) {
    if (segments.length === 0 && entry === ".git") {
      throw new Error(`Refusing to copy ".git" from repo-files/${repoName}.`);
    }
    const nextSegments = [...segments, entry];
    const rel = nextSegments.join("/");
    const src = join(sourceDir, entry);
    const srcInfo = await lstat(src);
    if (srcInfo.isSymbolicLink()) {
      throw new Error(`Refusing to copy symlink "${rel}" from repo-files/${repoName}.`);
    }
    if (srcInfo.isDirectory()) {
      await copyDirectoryEntries(repoName, src, worktreePath, nextSegments, copied, skipped);
      continue;
    }
    if (!srcInfo.isFile()) {
      throw new Error(`Refusing to copy non-regular file "${rel}" from repo-files/${repoName}.`);
    }

    await ensureDestinationDirectory(worktreePath, rel, segments);
    const dest = join(worktreePath, ...nextSegments);
    const destInfo = await lstatOrNull(dest);
    if (destInfo !== null) {
      if (destInfo.isSymbolicLink()) {
        throw new Error(`Refusing to copy "${rel}": destination "${rel}" is a symlink.`);
      }
      skipped.push(rel);
      continue;
    }
    await copyFile(src, dest, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    await chmod(dest, srcInfo.mode & 0o777);
    copied.push(rel);
  }
}

export async function copyRepoFilesForWorktree(
  home: string,
  worktree: { path: string; sourceCheckout: string; untrusted?: boolean },
): Promise<{ repo: string | null; copied: string[]; skipped: string[] }> {
  if (worktree.untrusted === true) return { repo: null, copied: [], skipped: [] };
  if (!(await isRealDirectory(home)) || !(await isRealDirectory(join(home, "repos")))) {
    return { repo: null, copied: [], skipped: [] };
  }

  // A workspace on another machine has no directory here; there is nothing to copy into.
  if ((await lstatOrNull(worktree.path)) === null) return { repo: null, copied: [], skipped: [] };

  const realHome = await realpath(home);
  const realRepos = join(realHome, "repos");
  const name = await cloneNameForWorktree(realRepos, worktree);
  if (name === null) return { repo: null, copied: [], skipped: [] };
  if (!isValidRepoName(name)) {
    throw new Error(`Refusing to copy repo-files: "${name}" is not a valid repository name.`);
  }
  const clonePath = join(realRepos, name);
  if (!(await isRealDirectory(clonePath))) return { repo: null, copied: [], skipped: [] };

  const worktreeInfo = await lstatOrNull(worktree.path);
  if (worktreeInfo === null || worktreeInfo.isSymbolicLink() || !worktreeInfo.isDirectory()) {
    throw new Error(`Refusing to copy repo-files for "${name}": worktree path "${worktree.path}" is not a real directory.`);
  }
  const realWorktree = await realpath(worktree.path);
  if (isInside(realRepos, realWorktree)) {
    throw new Error(`Refusing to copy repo-files into clone directory "${worktree.path}".`);
  }

  const repoFilesRoot = join(realHome, "repo-files");
  const repoFilesRootInfo = await lstatOrNull(repoFilesRoot);
  if (repoFilesRootInfo === null) return { repo: name, copied: [], skipped: [] };
  if (repoFilesRootInfo.isSymbolicLink() || !repoFilesRootInfo.isDirectory()) {
    throw new Error(`Refusing to copy repo-files: "${repoFilesRoot}" is not a real directory.`);
  }

  const repoSource = join(repoFilesRoot, name);
  const repoSourceInfo = await lstatOrNull(repoSource);
  if (repoSourceInfo === null) return { repo: name, copied: [], skipped: [] };
  if (repoSourceInfo.isSymbolicLink() || !repoSourceInfo.isDirectory()) {
    throw new Error(`Refusing to copy repo-files: "${repoSource}" is not a real directory.`);
  }

  const copied: string[] = [];
  const skipped: string[] = [];
  await copyDirectoryEntries(name, repoSource, realWorktree, [], copied, skipped);
  return { repo: name, copied, skipped };
}

export function registerRepoFiles(
  server: PluginLifecycleRegistration,
  readConfig: () => Promise<FirstmateConfig>,
): () => void {
  try {
    return server.addHook("worktree.create.after", async ({ worktree }) => {
      if (worktree.untrusted) return;
      const config = await readConfig();
      if (!config.useRepoClones) return;
      await copyRepoFilesForWorktree(resolveHome(config), worktree);
    });
  } catch (error) {
    if (error instanceof Error && /^Unknown lifecycle hook:/.test(error.message)) {
      console.warn("[firstmate] this Paseo does not support worktree.create.after; repo-files will not be copied.");
      return () => {};
    }
    throw error;
  }
}
