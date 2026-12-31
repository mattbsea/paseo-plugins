import { readChatDraft, writeChatDraft } from "./server/drafts";
import { readChatDraft as readChatDraftRpc, writeChatDraft as writeChatDraftRpc } from "./shared/drafts";
import type { PluginServerContext } from "@getpaseo/plugin/server";

import { migrateLegacyFiles, readFirstmateConfig, resolveHome, resolveTasksRoot, updateFirstmateConfig } from "./server/config";
import { nameHomeOnce } from "./server/home-name";
import {
  CaptainSteers,
  exitCrew,
  interruptCrew,
  registerSteerRelay,
  relaunchCrew,
  steerCrew,
} from "./server/crew";
import { registerCrewSeen } from "./server/crew-seen";
import { ReportCache, loadFleet, readAgentTools } from "./server/fleet";
import { findFiles, listDirectory, readTextFile, requireHome, requireTasksRoot, assertEditableTasksPath, writeTextFile } from "./server/files";
import { CHARTER_FILE, NEW_CHARTER_FILE, acknowledgeCharter, writeNewCharter } from "./server/charter-file";
import { isHomeReady, prepareHome, removeSuggestion } from "./server/home";
import {
  adoptMate,
  askMate,
  commandText,
  compactMate,
  launchMate,
  listCandidates,
  markMateSeen,
  releaseMate,
  restartMate,
} from "./server/mate";
import {
  acknowledgeCharter as acknowledgeCharterRpc,
  adoptMate as adoptMateRpc,
  askMate as askMateRpc,
  askMateCommand as askMateCommandRpc,
  compactMate as compactMateRpc,
  compareCharter as compareCharterRpc,
  enableAgentTools,
  exitCrew as exitCrewRpc,
  interruptCrew as interruptCrewRpc,
  launchMate as launchMateRpc,
  listCandidates as listCandidatesRpc,
  loadFleet as loadFleetRpc,
  markMateSeen as markMateSeenRpc,
  readConfig,
  relaunchCrew as relaunchCrewRpc,
  releaseMate as releaseMateRpc,
  removeSuggestion as removeSuggestionRpc,
  restartMate as restartMateRpc,
  steerCrew as steerCrewRpc,
  toggleWatch,
  writeConfig,
} from "./shared/fleet";
import { findHomeFiles, listHomeFiles, readHomeFile, writeHomeFile } from "./shared/files";
import { registerRepoFiles } from "./server/tasks/repo-files";
import { registerRepoHandlers } from "./server/tasks/repos";
import { startWatches } from "./server/watch-service";
import { validateTaskSettingsOnSave } from "./server/tasks/model";
import { registerTasks } from "./server/tasks/service";
import { displaySettings } from "./shared/settings";

export default function contribute(server: PluginServerContext) {
  migrateLegacyFiles();
  server.handle(readChatDraftRpc, async ({ agentId }) => ({ text: await readChatDraft(agentId) }));
  server.handle(writeChatDraftRpc, async ({ agentId, text }) => { await writeChatDraft(agentId, text); return {}; });
  const reports = new ReportCache();
  const steers = new CaptainSteers();
  // The scripts in the home's watches/ folder, run on their schedules; see server/watches.ts.
  const watches = startWatches(server, readFirstmateConfig);
  const tasks = registerTasks(server, readFirstmateConfig, {
    recurringWatches: () => watches.runner.recurring(),
  });

  server.handle(readConfig, async () => {
    const config = await readFirstmateConfig();
    return { config, resolvedHome: resolveHome(config), resolvedTasks: resolveTasksRoot(config) };
  });
  server.handle(writeConfig, async (patch, { paseo }) => {
    tasks.remember(paseo);
    if (patch.tasksProvider !== undefined || patch.tasksModeId !== undefined) {
      const previous = await readFirstmateConfig();
      const defined = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
      const candidate = { ...previous, ...defined };
      await validateTaskSettingsOnSave(paseo, candidate);
    }
    const config = await updateFirstmateConfig(patch);
    const home = resolveHome(config);
    // The charter names the crew's model, so a saved change reaches the file
    // at once; a home nobody has launched in yet is left for the launch.
    if (await isHomeReady(home)) await prepareHome(home, config);
    if (patch.tasksLimit !== undefined) {
      void tasks.drainQueue(paseo).catch((error: unknown) => {
        console.warn("[firstmate] queue drain after tasksLimit change failed:", error);
      });
    }
    return { config, resolvedHome: home, resolvedTasks: resolveTasksRoot(config) };
  });

  server.handle(loadFleetRpc, async (_input, { paseo }) => {
    watches.remember(paseo);
    tasks.remember(paseo);
    const fleet = await loadFleet(paseo, await readFirstmateConfig(), reports, () => watches.runner.summaries());
    // A customised pr-watch that reads no tasks is said on the board, where its switch is.
    const prWatch = await tasks.prWatchWarning().catch(() => null);
    if (prWatch !== null) fleet.warnings.push(prWatch);
    // A first mate launched before the plugin named its home gets its name the first time the board looks.
    const workspaceId = fleet.mate?.workspaceId ?? null;
    if (workspaceId !== null && fleet.mateInHome) nameHomeOnce(paseo, workspaceId, fleet.home);
    return fleet;
  });
  server.handle(enableAgentTools, async (_input, { paseo }) => {
    await paseo.config.patch({ mcp: { injectIntoAgents: true } });
    return { agentTools: (await readAgentTools(paseo)) === true };
  });

  server.handle(launchMateRpc, (input, { paseo }) => {
    tasks.remember(paseo);
    return launchMate(paseo, input);
  });
  server.handle(adoptMateRpc, async ({ agentId }, { paseo }) => {
    tasks.remember(paseo);
    return { config: await adoptMate(paseo, agentId) };
  });
  server.handle(releaseMateRpc, async () => ({ config: await releaseMate() }));
  server.handle(restartMateRpc, (_input, { paseo }) => {
    tasks.remember(paseo);
    return restartMate(paseo);
  });
  server.handle(compactMateRpc, async (_input, { paseo }) => ({ agentId: await compactMate(paseo) }));
  server.handle(listCandidatesRpc, (_input, { paseo }) => listCandidates(paseo));
  server.handle(askMateRpc, async (message, { paseo }) => {
    tasks.remember(paseo);
    return { agentId: await askMate(paseo, message) };
  });
  server.handle(askMateCommandRpc, async ({ command, args }, { paseo }) => {
    tasks.remember(paseo);
    return { agentId: await askMate(paseo, { text: await commandText(command, args) }) };
  });
  server.handle(markMateSeenRpc, (_input, { paseo }) => markMateSeen(paseo));
  server.handle(toggleWatch, async ({ name, enabled }, { paseo }) => {
    watches.remember(paseo);
    await watches.toggle(name, enabled);
    return {};
  });

  server.handle(steerCrewRpc, async ({ agentId, text }, { paseo }) => {
    await steerCrew(paseo, steers, agentId, text);
    return {};
  });
  server.handle(interruptCrewRpc, async ({ agentId }, { paseo }) => {
    await interruptCrew(paseo, agentId);
    return {};
  });
  server.handle(exitCrewRpc, async ({ agentId }, { paseo }) => {
    await exitCrew(paseo, agentId);
    return {};
  });
  server.handle(relaunchCrewRpc, async ({ agentId, note }, { paseo }) => ({
    agentId: await relaunchCrew(paseo, agentId, note),
  }));

  // The home and tasks folders as files, for the panel's file view. Confined to their roots; see server/files.ts.
  async function home(): Promise<string> {
    return requireHome(resolveHome(await readFirstmateConfig()));
  }
  async function fileRoot(root: "home" | "tasks"): Promise<string> {
    if (root === "tasks") return requireTasksRoot(resolveTasksRoot(await readFirstmateConfig()));
    return home();
  }
  server.handle(listHomeFiles, async ({ root, path }) => {
    const dir = await fileRoot(root);
    return { home: dir, ...(await listDirectory(dir, path)) };
  });
  server.handle(readHomeFile, async ({ root, path }) => readTextFile(await fileRoot(root), path));
  server.handle(findHomeFiles, async ({ paths }) => {
    const config = await readFirstmateConfig();
    const tasksRoot = resolveTasksRoot(config);
    return { files: await findFiles(await requireHome(resolveHome(config)), paths, { tasks: tasksRoot }) };
  });
  server.handle(writeHomeFile, async ({ root, ...input }) => {
    if (root === "tasks") assertEditableTasksPath(input.path);
    const written = await writeTextFile(await fileRoot(root), input);
    // The charter's source, saved in the panel, reaches AGENTS.md at once rather than at the next reload.
    if (root === "home" && written.path === CHARTER_FILE) await refreshCharter();
    return written;
  });

  server.handle(removeSuggestionRpc, async (suggestion) => ({
    suggestions: await removeSuggestion(await home(), suggestion),
  }));

  server.handle(compareCharterRpc, async () => ({
    path: (await writeNewCharter(await home())) ? NEW_CHARTER_FILE : null,
  }));
  server.handle(acknowledgeCharterRpc, async () => {
    await acknowledgeCharter(await home());
    return {};
  });

  // Storage lives on the host; registering the definition is what makes the
  // board's `useSettings` reads and writes valid for this installation.
  server.registerSettings(displaySettings);

  registerRepoHandlers(server, readFirstmateConfig);
  const unregisterRepoFiles = registerRepoFiles(server, readFirstmateConfig);

  const unregisterRelay = registerSteerRelay(server, steers, readFirstmateConfig);
  // A crewmate whose finish the first mate has been told about leaves Paseo's "Ready to review"; see server/crew-seen.ts.
  const unregisterCrewSeen = registerCrewSeen(server, readFirstmateConfig);

  // A charter change reaches a home already in use on the next reload, rather
  // than waiting for the next launch. Only a home a launch has prepared: this
  // never creates one.
  void refreshCharter().catch((error: unknown) => {
    console.error("[firstmate] could not rewrite the charter:", error);
  });

  return () => {
    unregisterRelay();
    unregisterCrewSeen();
    unregisterRepoFiles();
    tasks.stop();
    watches.stop();
  };
}

async function refreshCharter(): Promise<void> {
  const config = await readFirstmateConfig();
  const home = resolveHome(config);
  if (await isHomeReady(home)) await prepareHome(home, config);
}
