/**
 * Plugin storage path helper: `$PASEO_HOME/plugin-data/chief-of-staff/`.
 */
import { homedir } from "node:os";
import { join } from "node:path";

export const PLUGIN_ID = "chief-of-staff";

export function paseoHome(): string {
  return process.env.PASEO_HOME ?? join(homedir(), ".paseo");
}

export function pluginDir(): string {
  return join(paseoHome(), "plugin-data", PLUGIN_ID);
}

export function dataPath(entry: string): string {
  return join(pluginDir(), entry);
}
