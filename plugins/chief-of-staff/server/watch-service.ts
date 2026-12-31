/**
 * The watch runner wired to Paseo and the plugin's config.
 *
 * A plugin's server half is only handed a Paseo API by an RPC or a hook, so the first one seen is kept
 * for the timer. The two hooks only take that handle: they return nothing and change nothing. Until
 * one arrives after a restart, scripts still run and their events wait.
 */
import { join } from "node:path";

import type { PluginLifecycleRegistration } from "@getpaseo/plugin/server";

import { readChiefConfig, resolveHome, updateChiefConfig } from "./config";
import { pluginDir } from "./data-dir";
import { isHomeReady } from "./home";
import type { PaseoApi } from "./host-types";
import { serialized } from "./serialize";
import { paseoWatchAgents } from "./watch-launch";
import { WatchRunner } from "./watches";

export interface WatchService {
  runner: WatchRunner;
  remember: (paseo: PaseoApi) => void;
  toggle: (name: string, enabled: boolean) => Promise<void>;
  remove: (name: string) => Promise<string>;
  stop: () => void;
}

export function startWatches(server: PluginLifecycleRegistration): WatchService {
  let paseo: PaseoApi | null = null;
  const remember = (handle: PaseoApi) => {
    paseo = handle;
  };

  const runner = new WatchRunner({
    async home() {
      const home = resolveHome(await readChiefConfig());
      return (await isHomeReady(home)) ? home : null;
    },
    async paused() {
      return (await readChiefConfig()).pausedWatches;
    },
    async agents(home) {
      return paseo === null ? null : paseoWatchAgents(paseo, await readChiefConfig(), home);
    },
    stateFile: join(pluginDir(), "watches.json"),
    scriptStateRoot: join(pluginDir(), "watch-state"),
  });

  const offStarted = server.addHook("agent.turn.before", async (_event, context) => {
    remember(context.paseo);
  });
  const offEnded = server.addHook("agent.turn.after", async (_event, context) => {
    remember(context.paseo);
    // A watch that waited on a busy agent can start once that turn ends, without waiting for the next minute.
    void runner.dispatch().catch((error: unknown) => {
      console.error("[chief-of-staff] could not deliver a watch:", error);
    });
  });
  runner.start();

  function setPaused(name: string, paused: boolean): Promise<void> {
    // Read and written as one step, so two quick toggles cannot undo each other.
    return serialized("chief-of-staff.watch.pause", async () => {
      const names = new Set((await readChiefConfig()).pausedWatches);
      if (paused) names.add(name);
      else names.delete(name);
      await updateChiefConfig({ pausedWatches: [...names].sort() });
    });
  }

  return {
    runner,
    remember,
    async toggle(name, enabled) {
      await setPaused(name, !enabled);
      if (enabled) await runner.resume(name);
    },
    async remove(name) {
      const movedTo = await runner.remove(name);
      await setPaused(name, false);
      return movedTo;
    },
    stop() {
      runner.stop();
      offStarted();
      offEnded();
    },
  };
}
