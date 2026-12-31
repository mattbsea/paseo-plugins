/**
 * Preserves user edits to `tools/charter.md` while keeping untouched copies in
 * sync with the plugin template and rendering `<home>/AGENTS.md`.
 */
import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { TEMPLATES, fill, readTemplate, withoutNotes } from "./templates";

export const CHARTER_FILE = TEMPLATES.charter;
export const NEW_CHARTER_FILE = TEMPLATES.charterNew;

const MARK = /chief-of-staff-charter ([0-9a-f]{16})/;

export interface PluginCharter {
  charter: string;
  charterNew: string;
}

async function pluginTemplates(): Promise<PluginCharter> {
  const [charter, charterNew] = await Promise.all([
    readTemplate(TEMPLATES.charter),
    readTemplate(TEMPLATES.charterNew),
  ]);
  return { charter, charterNew };
}

export function fingerprint(charter: string): string {
  return createHash("sha256").update(withoutNotes(charter)).digest("hex").slice(0, 16);
}

function copyOf(plugin: PluginCharter): string {
  return fill(plugin.charter, { fingerprint: fingerprint(plugin.charter) });
}

function newCopyOf(plugin: PluginCharter): string {
  return fill(plugin.charterNew, { charter: withoutNotes(plugin.charter) });
}

function noteOf(plugin: PluginCharter, base: string): string {
  const note = /^\s*<!--[\s\S]*?-->/.exec(plugin.charter)?.[0].trim() ?? "<!-- chief-of-staff-charter {{fingerprint}} -->";
  return fill(note, { fingerprint: base });
}

export interface CharterState {
  template: string;
  edited: boolean;
  outdated: boolean;
}

export function assessCharter(copy: string | null, pluginCharter: string): CharterState & { rewrite: boolean } {
  const text = copy === null ? "" : withoutNotes(copy);
  const plugin = withoutNotes(pluginCharter);
  if (text === "") return { template: plugin, edited: false, outdated: false, rewrite: true };
  const base = MARK.exec(copy ?? "")?.[1] ?? null;
  const current = fingerprint(pluginCharter);
  if (base !== null && fingerprint(text) === base) {
    return base === current
      ? { template: text, edited: false, outdated: false, rewrite: false }
      : { template: plugin, edited: false, outdated: false, rewrite: true };
  }
  return { template: text, edited: true, outdated: base !== current, rewrite: false };
}

async function readOptional(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function readCharterState(home: string, plugin?: PluginCharter): Promise<CharterState> {
  const templates = plugin ?? (await pluginTemplates());
  const { rewrite: _rewrite, ...state } = assessCharter(await readOptional(join(home, CHARTER_FILE)), templates.charter);
  return state;
}

export async function syncCharter(home: string, plugin?: PluginCharter): Promise<CharterState> {
  const templates = plugin ?? (await pluginTemplates());
  const path = join(home, CHARTER_FILE);
  const { rewrite, ...state } = assessCharter(await readOptional(path), templates.charter);
  if (rewrite) await writeFile(path, copyOf(templates), "utf8");
  if (state.outdated) await writeFile(join(home, NEW_CHARTER_FILE), newCopyOf(templates), "utf8");
  else await rm(join(home, NEW_CHARTER_FILE), { force: true });
  return state;
}

export async function writeNewCharter(home: string, plugin?: PluginCharter): Promise<boolean> {
  const templates = plugin ?? (await pluginTemplates());
  const state = await readCharterState(home, templates);
  if (state.outdated) await writeFile(join(home, NEW_CHARTER_FILE), newCopyOf(templates), "utf8");
  return state.outdated;
}

export async function acknowledgeCharter(home: string, plugin?: PluginCharter): Promise<void> {
  const templates = plugin ?? (await pluginTemplates());
  const path = join(home, CHARTER_FILE);
  const copy = await readOptional(path);
  const current = fingerprint(templates.charter);
  if (copy !== null && withoutNotes(copy) !== "") {
    const next = MARK.test(copy)
      ? copy.replace(MARK, `chief-of-staff-charter ${current}`)
      : `${noteOf(templates, current)}\n\n${copy.trimStart()}`;
    if (next !== copy) await writeFile(path, next, "utf8");
  }
  await rm(join(home, NEW_CHARTER_FILE), { force: true });
}
