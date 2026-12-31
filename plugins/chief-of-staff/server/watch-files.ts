/**
 * The home's `watches/` folder: the scripts in it and what each one's header says.
 *
 * As in FirstMate, a watch is any file directly in `watches/` whose name is letters, digits, `.`, `_`
 * and `-`, does not start with a dot and does not end in `.md`. It is executable, has a `#!` line, and
 * names its schedule in a comment in its first lines. Chief of Staff adds what an agent needs:
 *
 *     # schedule: *\/15 * * * *        required, a crontab line
 *     # repo: /path/to/repository      required; its agents get a worktree of it
 *     # task: what to do about it      the agent's instructions; repeat for more lines
 *     # title: a short name            optional
 *     # base: main                     optional base ref for the worktree
 *     # provider: claude/model         optional; the Chief of Staff's when left out
 *     # mode: <modeId>                 optional
 *
 * `//` and `--` comments work too. A file that fails any rule is listed as invalid and never run.
 *
 * The header is the only place an agent's instructions come from: what a script prints is evidence.
 */
import { mkdir, open, readdir, rename, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import { WATCHES_DIR } from "../shared/watches";
import { parseSchedule, type Schedule } from "./watch-schedule";

const HEADER_LINES = 20;
const HEADER_BYTES = 8192;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const FIELD = /^\s*(?:#|\/\/|--)\s*(schedule|repo|task|title|base|provider|mode):\s*(.*?)\s*$/i;
/** Where a removed watch goes: a dot folder, so it is never listed or run. */
export const REMOVED_DIR = ".removed";

export interface WatchHeader {
  repo: string | null;
  task: string | null;
  title: string | null;
  base: string | null;
  provider: string | null;
  mode: string | null;
}

export interface WatchFile extends WatchHeader {
  name: string;
  path: string;
  scheduleText: string | null;
  /** Null when invalid. */
  schedule: Schedule | null;
  /** Why it cannot run, or null. */
  invalid: string | null;
}

export function parseHeader(text: string): WatchHeader & { schedule: string | null } {
  const found = new Map<string, string[]>();
  for (const line of text.replace(/\r\n?/g, "\n").split("\n").slice(0, HEADER_LINES)) {
    const match = FIELD.exec(line);
    if (match === null) continue;
    const key = (match[1] ?? "").toLowerCase();
    found.set(key, [...(found.get(key) ?? []), match[2] ?? ""]);
  }
  const first = (key: string) => found.get(key)?.[0] ?? null;
  const task = (found.get("task") ?? []).join("\n").trim();
  return {
    schedule: first("schedule"),
    repo: first("repo") || null,
    task: task === "" ? null : task,
    title: first("title") || null,
    base: first("base") || null,
    provider: first("provider") || null,
    mode: first("mode") || null,
  };
}

async function readHead(path: string): Promise<string> {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(HEADER_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, HEADER_BYTES, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function expandHome(path: string): string | null {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return isAbsolute(path) ? resolve(path) : null;
}

async function readWatch(directory: string, name: string): Promise<WatchFile> {
  const path = join(directory, name);
  const watch: WatchFile = {
    name,
    path,
    scheduleText: null,
    schedule: null,
    invalid: null,
    repo: null,
    task: null,
    title: null,
    base: null,
    provider: null,
    mode: null,
  };
  const invalid = (reason: string): WatchFile => ({ ...watch, schedule: null, invalid: reason });
  if (!NAME.test(name)) return invalid("its name may have only letters, digits, dots, dashes and underscores");
  let head: string;
  let mode: number;
  try {
    head = await readHead(path);
    ({ mode } = await stat(path));
  } catch (error) {
    return invalid(`it could not be read: ${describe(error)}`);
  }
  const { schedule, ...header } = parseHeader(head);
  Object.assign(watch, header, { scheduleText: schedule });
  if (schedule === null) return invalid(`it has no "schedule:" comment in its first ${HEADER_LINES} lines`);
  try {
    watch.schedule = parseSchedule(schedule);
  } catch (error) {
    return invalid(`its schedule cannot be read: ${describe(error)}`);
  }
  if ((mode & 0o111) === 0) return invalid("it is not executable (chmod +x)");
  if (!head.startsWith("#!")) return invalid("it has no #! line saying what runs it");
  if (watch.repo === null) return invalid('it has no "repo:" comment naming the repository its agents work in');
  const repo = expandHome(watch.repo);
  if (repo === null) return invalid("its repo: must be an absolute path");
  watch.repo = repo;
  return watch;
}

/** Every watch in `<home>/watches/`, by name; none when the folder is missing. */
export async function listWatches(home: string): Promise<WatchFile[]> {
  const directory = join(home, WATCHES_DIR);
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const names = entries
    .filter((entry) => entry.isFile() && !entry.name.startsWith(".") && !entry.name.toLowerCase().endsWith(".md"))
    .map((entry) => entry.name)
    .sort();
  return Promise.all(names.map((name) => readWatch(directory, name)));
}

/** Moves a watch out of the folder rather than deleting the user's script. Returns its new home path. */
export async function setAsideWatch(home: string, name: string, at: Date): Promise<string> {
  const watch = (await listWatches(home)).find((candidate) => candidate.name === name);
  if (watch === undefined) throw new Error(`There is no watch called ${name}.`);
  const relative = join(WATCHES_DIR, REMOVED_DIR, `${name}.${at.toISOString().replace(/[:.]/g, "-")}`);
  await mkdir(join(home, WATCHES_DIR, REMOVED_DIR), { recursive: true });
  await rename(watch.path, join(home, relative));
  return relative;
}
