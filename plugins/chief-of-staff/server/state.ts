/**
 * Assembles the Chief of Staff status snapshot for the UI. Never throws when
 * board.json is malformed or missing — returns board: null and boardError so
 * the client keeps showing its last good snapshot alongside a warning banner.
 */
import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";

import { CHIEF_LABELS, type AgentSummary, type ChiefConfig, type ChiefState } from "../shared/chief";
import { boardCounts, loadBoard, visibleFields } from "./board";
import { readCharterState } from "./charter-file";
import { resolveHome } from "./config";
import { isHomeReady, readSetupNeeded } from "./home";
import type { AgentListOptions, PaseoAgent, PaseoApi } from "./host-types";
import { readPluginVersion } from "./plugin-version";

const PAGE_SIZE = 200;

export function summarizeAgent(agent: PaseoAgent): AgentSummary {
  return {
    id: agent.id,
    workspaceId: agent.workspaceId ?? null,
    title: agent.title,
    provider: agent.provider,
    model: agent.model,
    status: agent.status,
    cwd: agent.cwd,
    pendingPermissions: agent.pendingPermissions.length,
    requiresAttention: agent.requiresAttention === true,
    lastError: agent.lastError ?? null,
    updatedAt: agent.updatedAt,
    labels: agent.labels,
  };
}

export async function listAgents(
  paseo: PaseoApi,
  filter: NonNullable<AgentListOptions["filter"]> = {},
): Promise<PaseoAgent[]> {
  const agents: PaseoAgent[] = [];
  let cursor: string | undefined;
  do {
    const page = await paseo.agents.list({
      filter,
      page: cursor === undefined ? { limit: PAGE_SIZE } : { limit: PAGE_SIZE, cursor },
    });
    agents.push(...page.entries.map((entry) => entry.agent));
    cursor = page.pageInfo.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return agents.filter((agent) => agent.archivedAt === null || agent.archivedAt === undefined);
}

export async function fetchLiveAgent(paseo: PaseoApi, agentId: string): Promise<PaseoAgent | null> {
  let found: Awaited<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["refresh"]>>;
  try {
    found = await paseo.agents.ref(agentId).refresh();
  } catch (error) {
    if (error instanceof Error && /not found|unknown agent|no agent/i.test(error.message)) return null;
    throw error;
  }
  const agent = found?.agent ?? null;
  if (agent === null || (agent.archivedAt !== null && agent.archivedAt !== undefined)) return null;
  return agent;
}

export async function resolveChief(
  paseo: PaseoApi,
  config: ChiefConfig,
): Promise<{ agent: PaseoAgent | null; missing: boolean }> {
  const configured = config.chiefAgentId.trim();
  if (configured === "") return { agent: null, missing: false };
  const agent = await fetchLiveAgent(paseo, configured);
  return agent === null ? { agent: null, missing: true } : { agent, missing: false };
}

export async function sameDirectory(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([realpath(a).catch(() => a), realpath(b).catch(() => b)]);
  return left === right;
}

export async function readAgentTools(paseo: PaseoApi): Promise<boolean | null> {
  try {
    const { config } = await paseo.config.get();
    return config.mcp.injectIntoAgents === true;
  } catch (error) {
    console.error("[chief-of-staff] could not read daemon config:", error);
    return null;
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function boardExists(home: string): Promise<boolean> {
  try {
    await lstat(join(home, "board.json"));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function loadChiefState(paseo: PaseoApi, config: ChiefConfig): Promise<ChiefState> {
  const home = resolveHome(config);
  const warnings: string[] = [];

  const [homeReady, setupNeeded, chief, agentTools, charter, pluginVersion] = await Promise.all([
    isHomeReady(home),
    readSetupNeeded(home).catch(() => true),
    resolveChief(paseo, config),
    readAgentTools(paseo),
    readCharterState(home).catch((error: unknown) => {
      warnings.push(`The charter could not be read: ${describe(error)}`);
      return null;
    }),
    readPluginVersion(),
  ]);

  let board: ChiefState["board"] = null;
  let boardError: string | null = null;
  try {
    const hasBoard = await boardExists(home);
    if (homeReady || hasBoard) {
      board = visibleFields(await loadBoard(home));
    }
  } catch (error) {
    board = null;
    boardError = describe(error);
  }

  let workers: AgentSummary[] = [];
  try {
    workers = (await listAgents(paseo))
      .filter((agent) => agent.labels[CHIEF_LABELS.role] === CHIEF_LABELS.workerRole)
      .map(summarizeAgent);
  } catch (error) {
    warnings.push(`The worker agents could not be listed: ${describe(error)}`);
  }

  return {
    home,
    homeReady,
    setupNeeded,
    agentTools,
    chief: chief.agent === null ? null : summarizeAgent(chief.agent),
    workers,
    chiefMissing: chief.missing,
    chiefInHome: chief.agent === null ? true : await sameDirectory(chief.agent.cwd, home),
    charterOutdated: homeReady && charter !== null && charter.outdated,
    board,
    boardError,
    counts: boardCounts(board),
    warnings,
    // Filled in by the caller, which holds the watch runner.
    watches: [],
    pluginVersion,
  };
}
