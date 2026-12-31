/**
 * Reads the plugin version from package.json when running on disk, falling
 * back cleanly to the release version when evaluated from an isolated bundle.
 */
import { readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { pluginDirectory } from "./cli";
import { PLUGIN_ID } from "./data-dir";

export const FALLBACK_PLUGIN_VERSION = "0.1.0";

async function exists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function packageJsonPath(): Promise<string | null> {
  const url: unknown = import.meta.url;
  if (typeof url === "string" && url.startsWith("file:")) {
    const beside = join(dirname(fileURLToPath(url)), "..", "package.json");
    if (await exists(beside)) return beside;
  }
  const explicit = process.env.CHIEF_OF_STAFF_PLUGIN_DIR?.trim();
  if (explicit !== undefined && explicit !== "") {
    const candidate = join(explicit, "package.json");
    if (await exists(candidate)) return candidate;
  }
  try {
    const dir = await pluginDirectory(PLUGIN_ID);
    const candidate = join(dir, "package.json");
    if (await exists(candidate)) return candidate;
  } catch {
    return null;
  }
  return null;
}

export async function readPluginVersion(): Promise<string> {
  const path = await packageJsonPath();
  if (path === null) return FALLBACK_PLUGIN_VERSION;
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "version" in parsed &&
      typeof parsed.version === "string" &&
      parsed.version.trim() !== ""
    ) {
      return parsed.version.trim();
    }
  } catch {
    // Fall back to embedded version when package.json cannot be read.
  }
  return FALLBACK_PLUGIN_VERSION;
}
