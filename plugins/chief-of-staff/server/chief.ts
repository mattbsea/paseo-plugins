/**
 * Serialized lifecycle operations for the single Chief of Staff agent:
 * launch, adopt, release, restart, compact, candidates, ask, command, seen.
 */
import { CHIEF_LABELS, type AgentSummary, type ChiefCommand, type ChiefConfig } from "../shared/chief";
import { readChiefConfig, resolveHome, updateChiefConfig } from "./config";
import { sendSessionRequest } from "./daemon-session";
import { prepareHome, readSetupNeeded } from "./home";
import { nameHomeOnce } from "./home-name";
import type { PaseoApi } from "./host-types";
import { sendWithoutInterrupting } from "./send";
import { fetchLiveAgent, listAgents, resolveChief, summarizeAgent } from "./state";
import { commandPrompt, openingPrompt, restartNote } from "./templates";

export const CHIEF_TITLE = "Chief of Staff";

const NO_CHIEF = "There is no Chief of Staff yet. Open Chief of Staff and launch one.";
const MID_TURN = "The Chief of Staff is in the middle of a turn.";
const RESERVED_AGENT_ERROR =
  "Cannot adopt a FirstMate agent or a delegated Chief of Staff worker; launch a dedicated Chief of Staff instead.";

export function isReservedAgent(agent: { labels: Readonly<Record<string, string>> }): boolean {
  const firstmateRole = (agent.labels["firstmate.role"] ?? "").trim();
  if (firstmateRole !== "") return true;
  return agent.labels[CHIEF_LABELS.role] === CHIEF_LABELS.workerRole;
}

interface ChiefSetup {
  provider: string;
  modeId: string;
  thinkingOptionId: string;
}

let changing: Promise<unknown> | null = null;

async function oneAtATime<T>(change: () => Promise<T>): Promise<T> {
  while (changing !== null) await changing.catch(() => {});
  const run = change();
  changing = run;
  try {
    return await run;
  } finally {
    if (changing === run) changing = null;
  }
}

export function isMidTurn(agent: { status: string }): boolean {
  return agent.status === "running" || agent.status === "initializing";
}

export async function launchChief(
  paseo: PaseoApi,
  input: { provider: string; modeId: string },
): Promise<{ agentId: string; workspaceId: string | null }> {
  return oneAtATime(async () => {
    const config = await readChiefConfig();
    const current = await resolveChief(paseo, config);
    if (current.agent !== null) {
      throw new Error(
        `A Chief of Staff is already aboard (${current.agent.title ?? current.agent.id}). Open it, or release it in Chief of Staff settings first.`,
      );
    }
    return startChief(paseo, config, { ...input, thinkingOptionId: "" }, "launch");
  });
}

export async function restartChief(paseo: PaseoApi): Promise<{ agentId: string; workspaceId: string | null }> {
  return oneAtATime(async () => {
    const config = await readChiefConfig();
    const { agent } = await resolveChief(paseo, config);
    if (agent === null) throw new Error(NO_CHIEF);
    if (isMidTurn(agent)) throw new Error(`${MID_TURN} Restart it once it is idle.`);
    const setup: ChiefSetup = {
      provider: agent.model === null ? agent.provider : `${agent.provider}/${agent.model}`,
      modeId: agent.currentModeId ?? "",
      thinkingOptionId: agent.thinkingOptionId ?? "",
    };
    await paseo.agents.ref(agent.id).archive();
    try {
      return await startChief(paseo, config, setup, "restart");
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`The old Chief of Staff was archived, but the new one did not start: ${reason}`);
    }
  });
}

async function startChief(
  paseo: PaseoApi,
  config: ChiefConfig,
  setup: ChiefSetup,
  start: "launch" | "restart",
): Promise<{ agentId: string; workspaceId: string | null }> {
  const home = resolveHome(config);
  await prepareHome(home, config);
  const setupNeeded = await readSetupNeeded(home);
  const opening = openingPrompt(setupNeeded);
  const prompt = start === "restart" ? `${opening}\n\n${restartNote()}` : opening;

  const workspace = await paseo.workspaces.open(home);
  nameHomeOnce(paseo, workspace.id, home);
  const modeId = setup.modeId.trim();
  const thinkingOptionId = setup.thinkingOptionId.trim();
  const agent = await workspace.agents.create({
    config: {
      provider: setup.provider,
      ...(modeId === "" ? {} : { modeId }),
      ...(thinkingOptionId === "" ? {} : { thinkingOptionId }),
    },
    title: CHIEF_TITLE,
    labels: { [CHIEF_LABELS.role]: CHIEF_LABELS.chiefRole },
    prompt,
  });
  await updateChiefConfig({ chiefAgentId: agent.id, chiefProvider: setup.provider, chiefModeId: modeId });
  return { agentId: agent.id, workspaceId: workspace.id };
}

export async function adoptChief(paseo: PaseoApi, agentId: string): Promise<ChiefConfig> {
  return oneAtATime(async () => {
    const live = await fetchLiveAgent(paseo, agentId);
    if (live === null) {
      throw new Error(`Paseo has no live agent ${agentId}.`);
    }
    if (isReservedAgent(live)) {
      throw new Error(RESERVED_AGENT_ERROR);
    }
    const config = await readChiefConfig();
    const current = await resolveChief(paseo, config);
    if (current.agent !== null && current.agent.id !== agentId) {
      throw new Error(
        `A Chief of Staff is already aboard (${current.agent.title ?? current.agent.id}). Release it in Chief of Staff settings first.`,
      );
    }
    await prepareHome(resolveHome(config), config);
    return updateChiefConfig({ chiefAgentId: agentId });
  });
}

export async function releaseChief(): Promise<ChiefConfig> {
  return oneAtATime(() => updateChiefConfig({ chiefAgentId: "" }));
}

export async function listCandidates(paseo: PaseoApi): Promise<{ home: string; agents: AgentSummary[] }> {
  const home = resolveHome(await readChiefConfig());
  const agents = (await listAgents(paseo))
    .filter((agent) => !isReservedAgent(agent))
    .map(summarizeAgent)
    .sort((a, b) => {
      const inHome = Number(b.cwd === home) - Number(a.cwd === home);
      return inHome !== 0 ? inHome : b.updatedAt.localeCompare(a.updatedAt);
    });
  return { home, agents };
}

export async function requireChief(paseo: PaseoApi): Promise<string> {
  const chief = await resolveChief(paseo, await readChiefConfig());
  if (chief.agent === null) throw new Error(NO_CHIEF);
  return chief.agent.id;
}

export async function compactChief(paseo: PaseoApi): Promise<string> {
  const { agent } = await resolveChief(paseo, await readChiefConfig());
  if (agent === null) throw new Error(NO_CHIEF);
  if (isMidTurn(agent)) throw new Error(`${MID_TURN} Compact it once it is idle.`);
  await paseo.agents.ref(agent.id).send("/compact");
  return agent.id;
}

export async function askChief(paseo: PaseoApi, text: string): Promise<string> {
  const trimmed = text.trim();
  if (trimmed === "") throw new Error("Say something to the Chief of Staff.");
  const agentId = await requireChief(paseo);
  await sendWithoutInterrupting(paseo, agentId, trimmed);
  return agentId;
}

export async function askChiefCommand(paseo: PaseoApi, command: ChiefCommand, args: string): Promise<string> {
  return askChief(paseo, commandPrompt(command, args));
}

export async function markChiefSeen(paseo: PaseoApi): Promise<{ cleared: boolean }> {
  const { agent } = await resolveChief(paseo, await readChiefConfig());
  if (agent === null || agent.requiresAttention !== true) return { cleared: false };
  if (agent.pendingPermissions.length > 0 || agent.attentionReason === "permission") return { cleared: false };
  await sendSessionRequest({ type: "clear_agent_attention", agentId: agent.id }, "clear_agent_attention_response");
  return { cleared: true };
}
