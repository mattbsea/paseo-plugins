/**
 * Checks ancestors of `tasks/`, `desks/`, and `$PASEO_HOME` for instruction
 * files that Claude Code or Codex would automatically load (`AGENTS.md`,
 * `CLAUDE.md`, `.claude/CLAUDE.md`), stopping below `$HOME` so a user's own
 * `~/.claude/CLAUDE.md` does not block task creation.
 */
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

export const INSTRUCTION_RELATIVE_PATHS = ["AGENTS.md", "CLAUDE.md", ".claude/CLAUDE.md"] as const;

async function pathExists(candidate: string): Promise<boolean> {
  try {
    await lstat(candidate);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") {
      return false;
    }
    throw error;
  }
}

export async function findAncestorInstructionFiles(
  roots: readonly string[],
  userHome: string = homedir(),
): Promise<string[]> {
  const resolvedUserHome = resolve(userHome);
  const homePrefix = resolvedUserHome === sep ? resolvedUserHome : `${resolvedUserHome}${sep}`;
  const seen = new Set<string>();
  const found: string[] = [];

  for (const rawRoot of roots) {
    const resolvedRoot = resolve(rawRoot);
    const underHome = resolvedRoot === resolvedUserHome || resolvedRoot.startsWith(homePrefix);
    let current = resolvedRoot;
    for (;;) {
      if (underHome && current === resolvedUserHome) break;
      for (const rel of INSTRUCTION_RELATIVE_PATHS) {
        const candidate = join(current, rel);
        if (seen.has(candidate)) continue;
        if (await pathExists(candidate)) {
          seen.add(candidate);
          found.push(candidate);
        }
      }
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return found;
}

export async function assertNoAncestorInstructionFiles(
  roots: readonly string[],
  userHome: string = homedir(),
): Promise<void> {
  const found = await findAncestorInstructionFiles(roots, userHome);
  if (found.length > 0) {
    throw new Error(`Task agents would inherit instructions from: ${found.join(", ")}`);
  }
}
