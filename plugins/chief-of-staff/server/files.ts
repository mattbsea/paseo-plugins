/**
 * Home folder file browsing, reading, and conflict-checked atomic writing,
 * strictly confined inside realpath(home).
 */
import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { chmod, mkdir, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, relative, sep } from "node:path";

import { MAX_EDITABLE_BYTES, type HomeEntry } from "../shared/files";
import { serialized } from "./serialize";

const SNIFF_BYTES = 8192;

export function cleanRelative(path: string): string {
  const trimmed = path.trim().replace(/\\/g, "/").replace(/^\.\/+/, "");
  if (trimmed === "" || trimmed === ".") return "";
  if (isAbsolute(trimmed) || /^[a-zA-Z]:/.test(trimmed)) {
    throw new Error(`"${path}" is not a path inside the home.`);
  }
  const normalized = normalize(trimmed).split(sep).join("/").replace(/\/+$/, "");
  if (normalized === ".." || normalized.startsWith("../")) {
    throw new Error(`"${path}" is outside the home.`);
  }
  return normalized === "." ? "" : normalized;
}

function isInside(root: string, candidate: string): boolean {
  const between = relative(root, candidate);
  return between === "" || (!between.startsWith("..") && !isAbsolute(between));
}

export async function resolveInHome(home: string, path: string): Promise<{ absolute: string; relative: string }> {
  const rel = cleanRelative(path);
  const root = await realpath(home);
  const absolute = join(root, rel);
  let existing = absolute;
  for (;;) {
    try {
      const real = await realpath(existing);
      if (!isInside(root, real)) throw new Error(`"${rel}" leads outside the home.`);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = dirname(existing);
      if (parent === existing) break;
      existing = parent;
    }
  }
  return { absolute, relative: rel };
}

function childPath(parent: string, name: string): string {
  return parent === "" ? name : `${parent}/${name}`;
}

export async function listDirectory(home: string, path: string): Promise<{ path: string; entries: HomeEntry[] }> {
  const { absolute, relative: rel } = await resolveInHome(home, path);
  const dirents = await readdir(absolute, { withFileTypes: true });
  const entries: HomeEntry[] = [];
  await Promise.all(
    dirents.map(async function (dirent) {
      const full = join(absolute, dirent.name);
      try {
        const info = await stat(full);
        if (!info.isDirectory() && !info.isFile()) return;
        entries.push({
          name: dirent.name,
          path: childPath(rel, dirent.name),
          kind: info.isDirectory() ? "dir" : "file",
          size: info.size,
          modifiedMs: Math.floor(info.mtimeMs),
        });
      } catch {
        // Vanished entry or dangling symlink.
      }
    }),
  );
  entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1));
  return { path: rel, entries };
}

async function looksBinary(absolute: string): Promise<boolean> {
  const handle = await open(absolute, "r");
  try {
    const buffer = Buffer.alloc(SNIFF_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, SNIFF_BYTES, 0);
    return buffer.subarray(0, bytesRead).includes(0);
  } finally {
    await handle.close();
  }
}

export async function readTextFile(home: string, path: string) {
  const { absolute, relative: rel } = await resolveInHome(home, path);
  const info = await stat(absolute);
  if (!info.isFile()) throw new Error(`"${rel}" is not a file.`);
  const base = { path: rel, size: info.size, modifiedMs: Math.floor(info.mtimeMs) };
  if (info.size > MAX_EDITABLE_BYTES) return { ...base, content: null, binary: false, tooLarge: true };
  if (await looksBinary(absolute)) return { ...base, content: null, binary: true, tooLarge: false };
  return { ...base, content: await readFile(absolute, "utf8"), binary: false, tooLarge: false };
}

export class FileChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FileChangedError";
  }
}

export async function writeTextFile(
  home: string,
  input: { path: string; content: string; expectedModifiedMs: number | null; force: boolean },
): Promise<{ path: string; size: number; modifiedMs: number }> {
  const { absolute, relative: rel } = await resolveInHome(home, input.path);
  if (rel === "") throw new Error("The home itself is not a file.");
  return serialized(absolute, async () => {
    await stageAndReplace(absolute, input.content, (current) => checkVersion(rel, current, input));
    const saved = await stat(absolute);
    return { path: rel, size: saved.size, modifiedMs: Math.floor(saved.mtimeMs) };
  });
}

type Current = Stats | null;

async function statIfPresent(absolute: string): Promise<Current> {
  try {
    return await stat(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return null;
  }
}

function checkVersion(rel: string, current: Current, input: { expectedModifiedMs: number | null; force: boolean }): void {
  if (current !== null && !current.isFile()) throw new Error(`"${rel}" is not a file.`);
  if (input.force) return;
  if (input.expectedModifiedMs === null && current !== null) {
    throw new FileChangedError(`"${rel}" already exists. Open it to edit it.`);
  }
  if (input.expectedModifiedMs !== null && (current === null || Math.floor(current.mtimeMs) !== input.expectedModifiedMs)) {
    throw new FileChangedError(
      current === null
        ? `"${rel}" was deleted since you opened it. Overwrite to write your version back.`
        : `"${rel}" changed since you opened it — the chief of staff may have written it. Reload to see that version, or overwrite it with yours.`,
    );
  }
}

async function stageAndReplace(
  absolute: string,
  content: string,
  check: (current: Current) => void | Promise<void>,
): Promise<void> {
  const current = await statIfPresent(absolute);
  await check(current);
  await mkdir(dirname(absolute), { recursive: true });
  const temporary = `${absolute}.cos-${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, "utf8");
    if (current !== null) await chmod(temporary, current.mode & 0o7777);
    await check(await statIfPresent(absolute));
    await rename(temporary, absolute);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

export async function requireHome(home: string): Promise<string> {
  try {
    const info = await stat(home);
    if (info.isDirectory()) return home;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  throw new Error("The Chief of Staff home does not exist yet. Launch the Chief of Staff to create it.");
}
