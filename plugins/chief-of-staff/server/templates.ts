/**
 * Reads Chief of Staff templates from `templates/` when accessible on disk,
 * falling back to `BUNDLED_TEMPLATES` inside isolated compiled bundles.
 */
import { readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { ChiefCommand } from "../shared/chief";
import { pluginDirectory } from "./cli";
import { PLUGIN_ID } from "./data-dir";
import { BUNDLED_TEMPLATES } from "./template-defaults";

export const TEMPLATES = {
  icon: "icon.svg",
  profile: "profile.md",
  delegation: "delegation.md",
  log: "log.md",
  watchesReadme: "watches/README.md",
  charter: "tools/charter.md",
  charterNew: "tools/charter.new.md",
  setup: "tools/SETUP.md",
  operating: "tools/references/operating.md",
  realignSkill: "tools/skills/realign/SKILL.md",
  offloadSkill: "tools/skills/offload/SKILL.md",
} as const;

export type TemplatePath = (typeof TEMPLATES)[keyof typeof TEMPLATES];

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function locateTemplatesDir(): Promise<string | null> {
  const url: unknown = import.meta.url;
  if (typeof url === "string" && url.startsWith("file:")) {
    const beside = join(dirname(fileURLToPath(url)), "..", "templates");
    if (await isDirectory(beside)) return beside;
  }
  const explicit = process.env.CHIEF_OF_STAFF_PLUGIN_DIR?.trim();
  if (explicit !== undefined && explicit !== "") {
    const candidate = join(explicit, "templates");
    if (await isDirectory(candidate)) return candidate;
  }
  try {
    const candidate = join(await pluginDirectory(PLUGIN_ID), "templates");
    if (await isDirectory(candidate)) return candidate;
  } catch {
    return null;
  }
  return null;
}

let locatedDir: Promise<string | null> | null = null;
const templateCache = new Map<string, Promise<string>>();

export function templatesDirectory(): Promise<string | null> {
  locatedDir ??= locateTemplatesDir();
  return locatedDir;
}

export function readTemplate(path: TemplatePath): Promise<string> {
  let cached = templateCache.get(path);
  if (cached === undefined) {
    cached = (async () => {
      const dir = await templatesDirectory();
      if (dir !== null) {
        try {
          return await readFile(join(dir, path), "utf8");
        } catch {
          // Fall back to bundled template text.
        }
      }
      const fallback = BUNDLED_TEMPLATES[path];
      if (fallback === undefined) {
        throw new Error(`Chief of Staff template not found: ${path}`);
      }
      return fallback;
    })();
    templateCache.set(path, cached);
    cached.catch(() => templateCache.delete(path));
  }
  return cached;
}

export function withoutNotes(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/<!--[\s\S]*?-->/g, "").trim();
}

export function fill(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{\{([a-zA-Z]+)\}\}/g, (whole, name: string) => values[name] ?? whole);
}

export function openingPrompt(setupNeeded: boolean): string {
  if (setupNeeded) {
    return [
      "You are my Chief of Staff in Paseo. Read `AGENTS.md`, `profile.md`, `delegation.md`, `board.json`, and `tools/SETUP.md`.",
      "Because `profile.md` is not set up yet, start the guided setup interview from `tools/SETUP.md`. Say which step you are on, ask one question at a time, and wait for my answer.",
      "Do not connect accounts, message other agents, change delegation rules, or schedule heartbeats until I explicitly say yes.",
    ].join("\n\n");
  }
  return [
    "You are my Chief of Staff in Paseo. Read `AGENTS.md`, `profile.md`, `delegation.md`, `board.json`, any playbooks under `playbooks/`, and the end of `log.md`, plus `tools/references/operating.md`.",
    "Check whether an agreed regular heartbeat is active on this session (never start a second chief of staff), summarize where the Decision Inbox stands right now, and ask what you should focus on first.",
  ].join("\n\n");
}

export function restartNote(): string {
  return "Note: the previous Chief of Staff session was archived and replaced by this fresh session. All records in this home folder carried over. Confirm any agreed heartbeat schedule is running on this session (Paseo retires heartbeats attached to archived agents), and check on any agents listed under `working` in `board.json`.";
}

export function commandPrompt(command: ChiefCommand, args: string): string {
  const extra = args.trim();
  const suffix = extra === "" ? "" : `\n\nAdditional context from the user: ${extra}`;
  switch (command) {
    case "check":
      return `Chief of staff check. Follow "One check" in tools/references/operating.md: read profile.md, delegation.md, board.json, playbooks/, and the end of log.md, verify every open item against its live source, nudge stuck Paseo agents within delegation rules, update board.json atomically, append one evidence line to log.md, and report briefly.${suffix}`;
    case "setup":
      return `Walk me through setup or review my current setup using tools/SETUP.md. Check existing profile.md, delegation.md, and board.json first, keep what already works, say which step you are on, and ask one question at a time.${suffix}`;
    case "realign":
      return `Follow tools/skills/realign/SKILL.md. Review recent work, log.md, board.json, corrections, and delegation.md, pick the biggest source of friction, give one concrete example, recommend a change, and ask one short question. Wait for my answer. Keep permissions unchanged unless I explicitly approve.${suffix}`;
    case "offload":
      return `Follow tools/skills/offload/SKILL.md. Review recent work, log.md, playbooks/, and delegation.md, pick one recurring task you could handle after one demonstration, and say only: "I could take ______ off your plate if you showed me how you ______ just once." Wait for my example, then save a short playbook under playbooks/ and dry-run it on a second case without granting new permissions.${suffix}`;
  }
}
