/**
 * Prepares the private Chief of Staff home folder.
 *
 * Refuses repository checkouts (`scripts/inbox.py` or `paseo-plugin.json`),
 * seeds user/agent records exclusively with `flag: "wx"` so existing notes are
 * never overwritten, keeps `tools/` guides synced, and renders `AGENTS.md` from
 * `tools/charter.md`.
 */
import { lstat, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { renderAgents, type WorkerSettings } from "./charter";
import { syncCharter } from "./charter-file";
import { TEMPLATES, readTemplate } from "./templates";

const SYNCED_GUIDES = [
  TEMPLATES.setup,
  TEMPLATES.operating,
  TEMPLATES.realignSkill,
  TEMPLATES.offloadSkill,
] as const;

const SEEDED_RECORDS = [
  TEMPLATES.profile,
  TEMPLATES.delegation,
  TEMPLATES.log,
  TEMPLATES.icon,
  TEMPLATES.watchesReadme,
] as const;

async function entryExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function writeIfMissing(path: string, content: string): Promise<void> {
  try {
    await writeFile(path, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

export async function assertNotRepositoryCopy(home: string): Promise<void> {
  if ((await entryExists(join(home, "scripts", "inbox.py"))) || (await entryExists(join(home, "paseo-plugin.json")))) {
    throw new Error("This folder is a copy of a repository. Use a separate, private folder.");
  }
}

export function emptyBoardJson(now: Date = new Date()): string {
  return `${JSON.stringify(
    {
      updated: now.toISOString(),
      waiting: [],
      review: [],
      working: [],
      routines: [],
      watches: [],
      reminders: [],
      handled: [],
    },
    null,
    2,
  )}\n`;
}

export async function prepareHome(home: string, workers: WorkerSettings): Promise<void> {
  await assertNotRepositoryCopy(home);
  await mkdir(home, { recursive: true, mode: 0o700 });
  await mkdir(join(home, "playbooks"), { recursive: true });
  await mkdir(join(home, "watches"), { recursive: true });
  await mkdir(join(home, "tools", "references"), { recursive: true });
  await mkdir(join(home, "tools", "skills", "realign"), { recursive: true });
  await mkdir(join(home, "tools", "skills", "offload"), { recursive: true });

  const charter = await syncCharter(home);
  await writeFile(join(home, "AGENTS.md"), renderAgents(charter.template, workers), "utf8");

  for (const guide of SYNCED_GUIDES) {
    await writeFile(join(home, guide), await readTemplate(guide), "utf8");
  }
  for (const record of SEEDED_RECORDS) {
    await writeIfMissing(join(home, record), await readTemplate(record));
  }
  await writeIfMissing(join(home, "board.json"), emptyBoardJson());
}

export function isHomeReady(home: string): Promise<boolean> {
  return exists(join(home, "AGENTS.md"));
}

export function isSetupNeeded(profileMarkdown: string | null): boolean {
  if (profileMarkdown === null || profileMarkdown.trim() === "") return true;
  const normalized = profileMarkdown.replace(/\r\n?/g, "\n");
  const heading = /^##\s+Outcomes and exclusions\s*$/im.exec(normalized);
  if (heading === null) return true;
  const after = normalized.slice(heading.index + heading[0].length);
  const nextHeading = /^##\s+/m.exec(after);
  const body = (nextHeading === null ? after : after.slice(0, nextHeading.index)).trim();
  return body === "" || /^undecided\.?$/i.test(body);
}

export async function readSetupNeeded(home: string): Promise<boolean> {
  try {
    return isSetupNeeded(await readFile(join(home, "profile.md"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}
