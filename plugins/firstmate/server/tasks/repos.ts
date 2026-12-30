/**
 * Plugin RPC handlers for repository clones, local-only landing/bundling, leftover
 * inspection, and worktree safety checks. Every operation delegates to `bin/fm-tasks`
 * and is gated behind `config.useRepoClones` (off by default).
 */
import { lstat } from "node:fs/promises";
import type { PluginServerContext } from "@getpaseo/plugin/server";

import type { FirstmateConfig } from "../../shared/fleet";
import {
  addRepo as addRepoRpc,
  bundleRepo as bundleRepoRpc,
  checkRepoWorktree as checkRepoWorktreeRpc,
  fetchRepo as fetchRepoRpc,
  inspectRepoLeftovers as inspectRepoLeftoversRpc,
  landRepo as landRepoRpc,
  listRepos as listReposRpc,
  removeRepoWorktree as removeRepoWorktreeRpc,
  type RepoEntry,
  type RepoLeftovers,
  type RepoMode,
  type WorktreeReport,
} from "../../shared/tasks";
import { resolveHome } from "../config";
import { runFmTasks } from "./fm-tasks";

export const REPO_CLONES_OFF = "Repository clones are turned off in the FirstMate settings.";

type ReadConfig = () => Promise<FirstmateConfig>;

async function requireEnabledHome(readConfig: ReadConfig): Promise<string> {
  const config = await readConfig();
  if (!config.useRepoClones) throw new Error(REPO_CLONES_OFF);
  return resolveHome(config);
}

async function homeExists(home: string): Promise<boolean> {
  try {
    return (await lstat(home)).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function listRepos(
  readConfig: ReadConfig,
): Promise<{ enabled: boolean; home: string; repos: RepoEntry[] }> {
  const config = await readConfig();
  const home = resolveHome(config);
  if (!config.useRepoClones) return { enabled: false, home, repos: [] };
  if (!(await homeExists(home))) return { enabled: true, home, repos: [] };
  const result = await runFmTasks(["repo", "list"], { home });
  return listReposRpc.output.parse({ enabled: true, home, repos: result.repos });
}

export async function addRepo(
  readConfig: ReadConfig,
  input: {
    name: string;
    source?: string | undefined;
    mode?: RepoMode | undefined;
    defaultBranch?: string | undefined;
  },
) {
  const home = await requireEnabledHome(readConfig);
  const args = ["repo", "add"];
  if (input.source !== undefined) args.push(`--source=${input.source}`);
  if (input.mode !== undefined) args.push(`--mode=${input.mode}`);
  if (input.defaultBranch !== undefined) args.push(`--default-branch=${input.defaultBranch}`);
  args.push("--", input.name);
  return addRepoRpc.output.parse(await runFmTasks(args, { home }));
}

export async function fetchRepo(readConfig: ReadConfig, input: { name: string }) {
  const home = await requireEnabledHome(readConfig);
  return fetchRepoRpc.output.parse(await runFmTasks(["repo", "fetch", "--", input.name], { home }));
}

export async function landRepo(
  readConfig: ReadConfig,
  input: { name: string; branch: string; commit: string },
) {
  const home = await requireEnabledHome(readConfig);
  return landRepoRpc.output.parse(
    await runFmTasks(
      ["repo", "land", `--branch=${input.branch}`, `--commit=${input.commit}`, "--", input.name],
      { home },
    ),
  );
}

export async function bundleRepo(readConfig: ReadConfig, input: { name: string }) {
  const home = await requireEnabledHome(readConfig);
  return bundleRepoRpc.output.parse(await runFmTasks(["repo", "bundle", "--", input.name], { home }));
}

export async function repoLeftovers(readConfig: ReadConfig, input: { path: string }): Promise<RepoLeftovers> {
  const home = await requireEnabledHome(readConfig);
  return inspectRepoLeftoversRpc.output.parse(await runFmTasks(["repo", "leftovers", "--", input.path], { home }));
}

export async function checkWorktree(readConfig: ReadConfig, input: { path: string }): Promise<WorktreeReport> {
  const home = await requireEnabledHome(readConfig);
  return checkRepoWorktreeRpc.output.parse(await runFmTasks(["worktree", "check", "--", input.path], { home }));
}

export async function removeWorktree(
  readConfig: ReadConfig,
  input: { path: string },
): Promise<WorktreeReport & { removed: boolean }> {
  const home = await requireEnabledHome(readConfig);
  return removeRepoWorktreeRpc.output.parse(await runFmTasks(["worktree", "remove", "--", input.path], { home }));
}

export function registerRepoHandlers(
  server: Pick<PluginServerContext, "handle">,
  readConfig: ReadConfig,
): void {
  server.handle(listReposRpc, () => listRepos(readConfig));
  server.handle(addRepoRpc, (input) => addRepo(readConfig, input));
  server.handle(fetchRepoRpc, (input) => fetchRepo(readConfig, input));
  server.handle(landRepoRpc, (input) => landRepo(readConfig, input));
  server.handle(bundleRepoRpc, (input) => bundleRepo(readConfig, input));
  server.handle(inspectRepoLeftoversRpc, (input) => repoLeftovers(readConfig, input));
  server.handle(checkRepoWorktreeRpc, (input) => checkWorktree(readConfig, input));
  server.handle(removeRepoWorktreeRpc, (input) => removeWorktree(readConfig, input));
}
