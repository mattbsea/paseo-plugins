/**
 * This plugin's `version` from its own `package.json`.
 *
 * The client bundle cannot import that file: Paseo only allows modules under
 * `client/`, `server/` and `shared/`, and `package.json` sits at the plugin
 * root. The daemon reads it instead, the same way it finds `templates/` —
 * beside the source when the code runs from its own files, and through
 * `paseo plugin ls` once Paseo has compiled the server into one script.
 */
import { readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { pluginDirectory } from "./cli";
import { PLUGIN_ID } from "./data-dir";

async function exists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function packageJsonPath(): Promise<string> {
  const url: unknown = import.meta.url;
  if (typeof url === "string" && url.startsWith("file:")) {
    const beside = join(dirname(fileURLToPath(url)), "..", "package.json");
    if (await exists(beside)) return beside;
  }
  return join(await pluginDirectory(PLUGIN_ID), "package.json");
}

/** The `version` field. Throws when the file or the field is missing. */
export async function readPluginVersion(): Promise<string> {
  const path = await packageJsonPath();
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`FirstMate could not read its version from ${path}: ${detail}`);
  }
  if (typeof parsed !== "object" || parsed === null || !("version" in parsed) || typeof parsed.version !== "string") {
    throw new Error(`FirstMate's package.json has no version string (${path}).`);
  }
  const version = parsed.version.trim();
  if (version === "") throw new Error(`FirstMate's package.json version is empty (${path}).`);
  return version;
}
