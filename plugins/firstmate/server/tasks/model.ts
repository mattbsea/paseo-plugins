/**
 * Task model and permission-mode resolution (design §9, Trial 5).
 *
 * `"Same as the first mate"` is resolved fresh at every launch (never cached).
 * When the first mate runs on Cheapskate, the task runs directly on the active
 * underlying model behind Cheapskate so worker wake-ups and heartbeats stay
 * visible in the task chat. Refuses `cheapskate/*` and refuses unsupported
 * permission modes rather than silently falling back.
 */
import { join, resolve } from "node:path";

import type { FirstmateConfig } from "../../shared/fleet";
import { resolveHome, resolveTasksRoot } from "../config";
import { resolveMate } from "../fleet";
import type { PaseoAgent, PaseoApi } from "../host-types";

export const FULL_APPROVAL_MODE_IDS = new Set(["bypassPermissions", "full-access", "allow-all"]);

export interface ParsedSelection {
  provider: string;
  model: string | null;
  selection: string;
}

export interface TaskModelOverride {
  provider: string;
  model: string | null;
  modeId?: string | null | undefined;
}

export interface ResolvedTaskLaunch {
  provider: string;
  model: string | null;
  selection: string;
  modeId: string;
  thinkingOptionId: string;
  options: Record<string, unknown> | undefined;
}

export function parseProviderModel(raw: string): ParsedSelection {
  const trimmed = raw.trim();
  const slash = trimmed.indexOf("/");
  if (slash === -1) {
    return { provider: trimmed, model: null, selection: trimmed };
  }
  const provider = trimmed.slice(0, slash).trim();
  const model = trimmed.slice(slash + 1).trim();
  if (provider === "" || model === "") {
    throw new Error(`Invalid provider/model selection "${raw}".`);
  }
  return { provider, model, selection: `${provider}/${model}` };
}

function claudeRulePath(path: string): string {
  const normalized = resolve(path).replace(/\\/g, "/").replace(/\/+$/, "").replace(/^\/+/, "");
  return `//${normalized}`;
}

/**
 * Claude permission grants for modes below `bypassPermissions`/`auto` (Trial 5).
 * Without these, `default` and `acceptEdits` prompt on every read/edit outside
 * the desk directory and on every `mcp__paseo__*` call.
 */
export function claudeTaskProviderOptions(
  provider: string,
  modeId: string,
  tasksRoot: string,
  home: string,
): Record<string, unknown> | undefined {
  if (provider !== "claude") return undefined;
  if (modeId !== "acceptEdits" && modeId !== "default") return undefined;
  const resolvedTasks = resolve(tasksRoot);
  const resolvedData = resolve(join(home, "data"));
  const additionalDirectories = [resolvedTasks, resolvedData];
  if (modeId === "acceptEdits") {
    return {
      additionalDirectories,
      allowedTools: ["mcp__paseo__*"],
    };
  }
  const tasksRule = claudeRulePath(resolvedTasks);
  const dataRule = claudeRulePath(resolvedData);
  return {
    additionalDirectories,
    allowedTools: [
      `Read(${tasksRule}/**)`,
      `Edit(${tasksRule}/**)`,
      `Write(${tasksRule}/**)`,
      `Read(${dataRule}/**)`,
      "mcp__paseo__*",
    ],
  };
}

function readActiveRouteSelection(agent: PaseoAgent): string | null {
  const metadata = (agent as { metadata?: Record<string, unknown> }).metadata;
  if (typeof metadata !== "object" || metadata === null) return null;
  const route = metadata["cheapskate.activeRoute"];
  if (typeof route !== "object" || route === null) return null;
  const selection = (route as Record<string, unknown>).selection;
  return typeof selection === "string" && selection.trim() !== "" ? selection.trim() : null;
}

function backendRank(status: string): number {
  if (status === "running" || status === "initializing") return 0;
  if (status === "idle") return 1;
  return 2;
}

async function findCheapskateBackend(paseo: PaseoApi, mateId: string): Promise<PaseoAgent | null> {
  const page = await paseo.agents.list({
    includeBackground: true,
    filter: { labels: { "cheapskate.owner": mateId } },
    page: { limit: 50 },
  });
  const candidates = page.entries
    .map((entry) => entry.agent)
    .filter(
      (agent) =>
        (agent.archivedAt === null || agent.archivedAt === undefined) &&
        agent.provider !== "cheapskate" &&
        agent.status !== "closed",
    )
    .sort((a, b) => {
      const rank = backendRank(a.status) - backendRank(b.status);
      return rank !== 0 ? rank : b.updatedAt.localeCompare(a.updatedAt);
    });
  return candidates[0] ?? null;
}

export async function resolveCheapskateUnderlying(
  paseo: PaseoApi,
  mate: PaseoAgent,
): Promise<{ parsed: ParsedSelection; backend: PaseoAgent | null }> {
  const routeSelection = readActiveRouteSelection(mate);
  let backend: PaseoAgent | null = null;
  try {
    backend = await findCheapskateBackend(paseo, mate.id);
  } catch {
    if (routeSelection === null) {
      throw new Error(
        "The first mate runs on Cheapskate, and its active backend model could not be read. Choose a default model for tasks in FirstMate settings.",
      );
    }
  }
  if (routeSelection !== null) {
    const parsed = parseProviderModel(routeSelection);
    if (parsed.provider !== "cheapskate") {
      return { parsed, backend };
    }
  }
  if (backend !== null) {
    const selection = backend.model ? `${backend.provider}/${backend.model}` : backend.provider;
    return { parsed: parseProviderModel(selection), backend };
  }
  throw new Error(
    "The first mate runs on Cheapskate, but no active underlying model was found. Send a message to the first mate first, or choose a default model for tasks in FirstMate settings.",
  );
}

interface OfferedMode {
  id: string;
  label?: string;
  isUnattended?: boolean;
}

function isUnattendedMode(modeId: string, sourceModes: readonly OfferedMode[]): boolean {
  if (FULL_APPROVAL_MODE_IDS.has(modeId)) return true;
  return sourceModes.some((mode) => mode.id === modeId && mode.isUnattended === true);
}

function pickModeForProvider(input: {
  provider: string;
  offeredModes: readonly OfferedMode[];
  explicitModeId: string;
  mate: PaseoAgent | null;
  cheapskateBackend: PaseoAgent | null;
}): string {
  const { provider, offeredModes, explicitModeId, mate, cheapskateBackend } = input;
  if (explicitModeId !== "") {
    if (!offeredModes.some((mode) => mode.id === explicitModeId)) {
      throw new Error(
        `Permission level "${explicitModeId}" is not offered by provider "${provider}". Choose a supported mode in FirstMate settings.`,
      );
    }
    return explicitModeId;
  }
  if (offeredModes.length === 0) return "";
  if (mate === null) {
    throw new Error(
      'Cannot resolve "Same as the first mate" permission level because no first mate is aboard. Launch one or choose a permission level for tasks in FirstMate settings.',
    );
  }
  const mateMode = (mate.currentModeId ?? cheapskateBackend?.currentModeId ?? "").trim();
  if (mateMode === "") return "";
  if (offeredModes.some((mode) => mode.id === mateMode)) return mateMode;

  const sourceModes: readonly OfferedMode[] = [
    ...((mate.availableModes ?? []) as OfferedMode[]),
    ...((cheapskateBackend?.availableModes ?? []) as OfferedMode[]),
  ];
  if (isUnattendedMode(mateMode, sourceModes)) {
    const equivalent = offeredModes.find((mode) => FULL_APPROVAL_MODE_IDS.has(mode.id) || mode.isUnattended === true);
    if (equivalent !== undefined) return equivalent.id;
    throw new Error(
      `The first mate's full-approval permission level "${mateMode}" has no equivalent on provider "${provider}". Choose a permission level for tasks in FirstMate settings.`,
    );
  }
  throw new Error(
    `The first mate's permission level "${mateMode}" is not offered by provider "${provider}". Choose a permission level for tasks in FirstMate settings.`,
  );
}

/** Validates task model and permission settings before saving them to config.json. */
export async function validateTaskSettingsOnSave(
  paseo: PaseoApi,
  candidate: FirstmateConfig,
): Promise<void> {
  const configuredProvider = candidate.tasksProvider.trim();
  const configuredModeId = candidate.tasksModeId.trim();
  let targetProvider = "";
  let mate: PaseoAgent | null = null;

  if (configuredProvider !== "") {
    const parsed = parseProviderModel(configuredProvider);
    if (parsed.provider === "cheapskate") {
      throw new Error('Tasks cannot run directly on Cheapskate; choose "Same as the first mate" or a real model.');
    }
    targetProvider = parsed.provider;
  } else {
    const resolved = await resolveMate(paseo, candidate);
    mate = resolved.agent;
    if (configuredModeId === "") return;
    if (mate === null) {
      throw new Error(
        "No first mate is aboard to validate that permission level against. Choose a default model for tasks first, or leave permission level on Same as the first mate.",
      );
    }
    if (mate.provider === "cheapskate") {
      targetProvider = (await resolveCheapskateUnderlying(paseo, mate)).parsed.provider;
    } else {
      targetProvider = mate.provider;
    }
  }

  if (configuredModeId === "") return;
  const modesResult = await paseo.providers.listModes(targetProvider);
  const offeredModes = modesResult.modes ?? [];
  if (!offeredModes.some((mode) => mode.id === configuredModeId)) {
    throw new Error(`Permission level "${configuredModeId}" is not offered by provider "${targetProvider}".`);
  }
}

/**
 * Resolves model, permission mode, thinking option, and Claude provider options
 * freshly at launch time. Never caches across launches.
 */
export async function resolveTaskLaunchModel(
  paseo: PaseoApi,
  config: FirstmateConfig,
  taskOverride?: TaskModelOverride,
): Promise<ResolvedTaskLaunch> {
  const resolvedMate = await resolveMate(paseo, config);
  const mate = resolvedMate.agent;
  let cheapskateBackend: PaseoAgent | null = null;
  let parsed: ParsedSelection;

  if (taskOverride !== undefined) {
    const raw = taskOverride.model ? `${taskOverride.provider}/${taskOverride.model}` : taskOverride.provider;
    parsed = parseProviderModel(raw);
  } else if (config.tasksProvider.trim() !== "") {
    parsed = parseProviderModel(config.tasksProvider);
  } else {
    if (mate === null) {
      throw new Error(
        'Cannot resolve "Same as the first mate" because no first mate is aboard. Launch a first mate or choose a default model for tasks in FirstMate settings.',
      );
    }
    if (mate.provider === "cheapskate") {
      const underlying = await resolveCheapskateUnderlying(paseo, mate);
      parsed = underlying.parsed;
      cheapskateBackend = underlying.backend;
    } else {
      const raw = mate.model ? `${mate.provider}/${mate.model}` : mate.provider;
      parsed = parseProviderModel(raw);
    }
  }

  if (parsed.provider === "cheapskate") {
    throw new Error('Tasks cannot run directly on Cheapskate; choose "Same as the first mate" or a real model.');
  }

  if (mate !== null && mate.provider === "cheapskate" && cheapskateBackend === null) {
    cheapskateBackend = await findCheapskateBackend(paseo, mate.id).catch(() => null);
  }

  const modesResult = await paseo.providers.listModes(parsed.provider);
  const offeredModes = (modesResult.modes ?? []) as OfferedMode[];
  const explicitModeId = (taskOverride?.modeId ?? config.tasksModeId).trim();
  const modeId = pickModeForProvider({
    provider: parsed.provider,
    offeredModes,
    explicitModeId,
    mate,
    cheapskateBackend,
  });

  const copiedThinking =
    taskOverride === undefined &&
    config.tasksProvider.trim() === "" &&
    mate !== null &&
    mate.provider === parsed.provider &&
    mate.model === parsed.model
      ? (mate.thinkingOptionId ?? "")
      : "";

  const home = resolveHome(config);
  const tasksRoot = resolveTasksRoot(config);
  const options = claudeTaskProviderOptions(parsed.provider, modeId, tasksRoot, home);

  return {
    provider: parsed.provider,
    model: parsed.model,
    selection: parsed.selection,
    modeId,
    thinkingOptionId: copiedThinking,
    options,
  };
}

/**
 * A briefing helper runs on the first mate's model, resolved as a task's is, whatever model tasks are
 * set to. With no first mate to copy, it runs on what the task would.
 */
export async function resolveBrieferModel(paseo: PaseoApi, config: FirstmateConfig): Promise<ResolvedTaskLaunch> {
  try {
    return await resolveTaskLaunchModel(paseo, { ...config, tasksProvider: "" });
  } catch {
    return resolveTaskLaunchModel(paseo, config);
  }
}
