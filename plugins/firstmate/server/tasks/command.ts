/**
 * Runs `bin/fm-tasks`, the single writer for FirstMate Tasks records.
 *
 * Locates the script the same way `server/templates.ts` finds `templates/`:
 * beside this file in source checkouts and tests, or via `paseo plugin ls`
 * when Paseo evaluates the compiled server bundle from memory.
 */
import { spawn } from "node:child_process";
import { access, constants } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { pluginDirectory } from "../cli";
import { PLUGIN_ID } from "../data-dir";

const COMMAND_TIMEOUT_MS = 30_000;

export class FmTasksError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "FmTasksError";
    this.code = code;
    this.details = details;
  }
}

async function isReadableFile(path: string): Promise<boolean> {
  try {
    await access(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

async function locateScript(): Promise<string> {
  const url: unknown = import.meta.url;
  if (typeof url === "string" && url.startsWith("file:")) {
    const beside = join(dirname(fileURLToPath(url)), "..", "..", "bin", "fm-tasks");
    if (await isReadableFile(beside)) return beside;
  }
  const script = join(await pluginDirectory(PLUGIN_ID), "bin", "fm-tasks");
  if (!(await isReadableFile(script))) {
    throw new Error(`FirstMate's fm-tasks command is not at ${script}. Reinstall the plugin.`);
  }
  return script;
}

let scriptLookup: Promise<string> | null = null;

/** Path to `bin/fm-tasks`; a failed lookup is not cached so the next call retries. */
export function fmTasksScriptPath(): Promise<string> {
  scriptLookup ??= locateScript().catch((error: unknown) => {
    scriptLookup = null;
    throw error;
  });
  return scriptLookup;
}

export async function runFmTasks(
  tasksRoot: string,
  args: readonly string[],
  options: { stdin?: string; timeoutMs?: number } = {},
): Promise<Record<string, unknown>> {
  const script = await fmTasksScriptPath();
  const fullArgs = [script, "--tasks-root", tasksRoot, ...args];
  const timeoutMs = options.timeoutMs ?? COMMAND_TIMEOUT_MS;

  const { code, stdout, stderr } = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = spawn("python3", fullArgs, {
        stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
      });
      let out = "";
      let err = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`fm-tasks ${args[0] ?? ""} did not finish within ${timeoutMs / 1000} seconds.`));
      }, timeoutMs);
      child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
        out += chunk;
      });
      child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
        err += chunk;
      });
      child.on("error", (error) => {
        clearTimeout(timer);
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          reject(new Error("python3 is required to run FirstMate Tasks (fm-tasks)."));
        } else {
          reject(error);
        }
      });
      child.on("close", (exitCode) => {
        clearTimeout(timer);
        resolve({ code: exitCode, stdout: out, stderr: err });
      });
      if (options.stdin !== undefined && child.stdin !== null) {
        child.stdin.on("error", () => {
          // Process may exit early before reading stdin; handle via stdout/exit code.
        });
        child.stdin.end(options.stdin, "utf8");
      }
    },
  );

  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    const detail = stderr.trim() || stdout.trim() || `exit ${code}`;
    throw new Error(`fm-tasks returned unreadable output: ${detail}`);
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error(`fm-tasks returned an unexpected value (exit ${code}).`);
  }
  const result = parsed as Record<string, unknown>;
  if (result.ok === true) return result;
  const errObj = typeof result.error === "object" && result.error !== null ? (result.error as Record<string, unknown>) : {};
  const errCode = typeof errObj.code === "string" ? errObj.code : "failed";
  const errMessage = typeof errObj.message === "string" ? errObj.message : `fm-tasks failed (exit ${code})`;
  throw new FmTasksError(errCode, errMessage, errObj);
}
