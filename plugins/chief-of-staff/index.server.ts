import type { PluginServerContext } from "@getpaseo/plugin/server";

import { answerBoardItem } from "./shared/board";
import {
  acknowledgeCharter as acknowledgeCharterRpc,
  adoptChief as adoptChiefRpc,
  askChief as askChiefRpc,
  askChiefCommand as askChiefCommandRpc,
  compactChief as compactChiefRpc,
  compareCharter as compareCharterRpc,
  enableAgentTools,
  launchChief as launchChiefRpc,
  listCandidates as listCandidatesRpc,
  loadState as loadStateRpc,
  markChiefSeen as markChiefSeenRpc,
  readConfig,
  releaseChief as releaseChiefRpc,
  restartChief as restartChiefRpc,
  writeConfig,
} from "./shared/chief";
import { listHomeFiles, readHomeFile, writeHomeFile } from "./shared/files";
import { removeWatch, toggleWatch, type WatchSummary } from "./shared/watches";
import { displaySettings } from "./shared/settings";
import { handleAnswerBoardItem } from "./server/board";
import { CHARTER_FILE, NEW_CHARTER_FILE, acknowledgeCharter, writeNewCharter } from "./server/charter-file";
import {
  adoptChief,
  askChief,
  askChiefCommand,
  compactChief,
  launchChief,
  listCandidates,
  markChiefSeen,
  releaseChief,
  requireChief,
  restartChief,
} from "./server/chief";
import { readChiefConfig, resolveHome, updateChiefConfig } from "./server/config";
import { listDirectory, readTextFile, requireHome, writeTextFile } from "./server/files";
import { isHomeReady, prepareHome } from "./server/home";
import { nameHomeOnce } from "./server/home-name";
import { loadChiefState, readAgentTools } from "./server/state";
import { startWatches } from "./server/watch-service";

async function refreshCharter(): Promise<void> {
  const config = await readChiefConfig();
  const home = resolveHome(config);
  if (await isHomeReady(home)) await prepareHome(home, config);
}

function watchWarnings(watches: readonly WatchSummary[]): string[] {
  return watches.flatMap((watch) => {
    if (!watch.enabled) return [];
    if (watch.invalid !== null) return [`Watch ${watch.name} cannot run: ${watch.invalid}`];
    if (watch.lastResult === "failed") return [`Watch ${watch.name} is failing; see the Watches tab.`];
    if (watch.launchGivenUp) return [`Watch ${watch.name} could not start an agent; see the Watches tab.`];
    return [];
  });
}

export default function contribute(server: PluginServerContext) {
  server.registerSettings(displaySettings);
  // The scripts in the home's watches/ folder, run on their schedules; see server/watches.ts.
  const watches = startWatches(server);

  server.handle(readConfig, async () => {
    const config = await readChiefConfig();
    return { config, resolvedHome: resolveHome(config) };
  });

  server.handle(writeConfig, async (patch) => {
    const config = await updateChiefConfig(patch);
    const home = resolveHome(config);
    if (await isHomeReady(home)) await prepareHome(home, config);
    return { config, resolvedHome: home };
  });

  server.handle(loadStateRpc, async (_input, { paseo }) => {
    const state = await loadChiefState(paseo, await readChiefConfig());
    const workspaceId = state.chief?.workspaceId ?? null;
    if (workspaceId !== null && state.chiefInHome) nameHomeOnce(paseo, workspaceId, state.home);
    watches.remember(paseo);
    try {
      state.watches = await watches.runner.summaries();
      state.warnings.push(...watchWarnings(state.watches));
    } catch (error) {
      state.warnings.push(`The watches could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }
    return state;
  });

  server.handle(toggleWatch, async ({ name, enabled }, { paseo }) => {
    watches.remember(paseo);
    await watches.toggle(name, enabled);
    return {};
  });
  server.handle(removeWatch, async ({ name }) => ({ movedTo: await watches.remove(name) }));

  server.handle(enableAgentTools, async (_input, { paseo }) => {
    await paseo.config.patch({ mcp: { injectIntoAgents: true } });
    return { agentTools: (await readAgentTools(paseo)) === true };
  });

  server.handle(launchChiefRpc, (input, { paseo }) => launchChief(paseo, input));
  server.handle(adoptChiefRpc, async ({ agentId }, { paseo }) => ({
    config: await adoptChief(paseo, agentId),
  }));
  server.handle(releaseChiefRpc, async () => ({ config: await releaseChief() }));
  server.handle(restartChiefRpc, (_input, { paseo }) => restartChief(paseo));
  server.handle(compactChiefRpc, async (_input, { paseo }) => ({ agentId: await compactChief(paseo) }));
  server.handle(listCandidatesRpc, (_input, { paseo }) => listCandidates(paseo));
  server.handle(askChiefRpc, async ({ text }, { paseo }) => ({ agentId: await askChief(paseo, text) }));
  server.handle(askChiefCommandRpc, async ({ command, args }, { paseo }) => ({
    agentId: await askChiefCommand(paseo, command, args),
  }));
  server.handle(markChiefSeenRpc, (_input, { paseo }) => markChiefSeen(paseo));

  server.handle(answerBoardItem, async (input, { paseo }) => {
    const home = resolveHome(await readChiefConfig());
    return handleAnswerBoardItem(paseo, home, input, requireChief);
  });

  async function homeDir(): Promise<string> {
    return requireHome(resolveHome(await readChiefConfig()));
  }

  server.handle(listHomeFiles, async ({ path }) => {
    const dir = await homeDir();
    return { home: dir, ...(await listDirectory(dir, path)) };
  });
  server.handle(readHomeFile, async ({ path }) => readTextFile(await homeDir(), path));
  server.handle(writeHomeFile, async (input) => {
    const written = await writeTextFile(await homeDir(), input);
    if (written.path === CHARTER_FILE) await refreshCharter();
    return written;
  });

  server.handle(compareCharterRpc, async () => ({
    path: (await writeNewCharter(await homeDir())) ? NEW_CHARTER_FILE : null,
  }));
  server.handle(acknowledgeCharterRpc, async () => {
    await acknowledgeCharter(await homeDir());
    return {};
  });

  void refreshCharter().catch((error: unknown) => {
    console.error("[chief-of-staff] could not refresh charter:", error);
  });

  return () => watches.stop();
}
