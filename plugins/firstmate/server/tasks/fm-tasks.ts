/**
 * Runs `bin/fm-tasks`, the Python command that owns Tasks records, repository clones,
 * local-only landing/bundling, and worktree safety rules.
 *
 * Located the same way as `templates/`: beside the source in tests (`import.meta.url`),
 * and through `paseo plugin ls` once Paseo compiles the server bundle into memory.
 */
import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { pluginDirectory } from "../cli";
import { PLUGIN_ID } from "../data-dir";

export type FmTasksErrorCode = "failed" | "invalid" | "not-found" | "refused";

export class FmTasksError extends Error {
  readonly code: FmTasksErrorCode;
  readonly exitCode: number | null;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    message: string,
    options: { code: FmTasksErrorCode; exitCode: number | null; details?: Readonly<Record<string, unknown>> },
  ) {
    super(message);
    this.name = "FmTasksError";
    this.code = options.code;
    this.exitCode = options.exitCode;
    this.details = options.details ?? {};
  }
}

export interface RunFmTasksOptions {
  home?: string;
  tasksRoot?: string;
  stdin?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 630_000;
const KILL_GRACE_MS = 2_000;

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function locate(): Promise<string> {
  const url: unknown = import.meta.url;
  if (typeof url === "string" && url.startsWith("file:")) {
    const beside = join(dirname(fileURLToPath(url)), "..", "..", "bin", "fm-tasks");
    if (await isFile(beside)) return beside;
  }
  const script = join(await pluginDirectory(PLUGIN_ID), "bin", "fm-tasks");
  if (!(await isFile(script))) {
    throw new Error(`FirstMate's fm-tasks command is not at ${script}. Reinstall the plugin.`);
  }
  return script;
}

let located: Promise<string> | null = null;

/** Absolute path of `bin/fm-tasks`; a failed lookup is not cached so the next call retries. */
export function fmTasksPath(): Promise<string> {
  located ??= locate().catch((error: unknown) => {
    located = null;
    throw error;
  });
  return located;
}

function errorCode(value: unknown): FmTasksErrorCode {
  if (value === "invalid" || value === "not-found" || value === "refused" || value === "failed") return value;
  return "failed";
}

function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // Never inherit ambient paths; callers pass --home / --tasks-root explicitly.
  delete env.FIRSTMATE_HOME;
  delete env.FIRSTMATE_TASKS;
  return env;
}

/**
 * Executes `bin/fm-tasks` with Python (`-B` so no `__pycache__` lands in the plugin folder)
 * and returns the JSON response fields without `ok`. Throws `FmTasksError` on any refusal or failure.
 */
export async function runFmTasks(
  args: readonly string[],
  options: RunFmTasksOptions = {},
): Promise<Record<string, unknown>> {
  const script = await fmTasksPath();
  const argv = [
    "-B",
    script,
    ...(options.home === undefined ? [] : ["--home", options.home]),
    ...(options.tasksRoot === undefined ? [] : ["--tasks-root", options.tasksRoot]),
    ...args,
  ];
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const { code, stdout, stderr, timedOut, aborted, spawnError } = await new Promise<{
    code: number | null;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    aborted: boolean;
    spawnError: string | null;
  }>((resolve) => {
    if (options.signal?.aborted === true) {
      resolve({ code: null, stdout: "", stderr: "", timedOut: false, aborted: true, spawnError: null });
      return;
    }
    const child = spawn("python3", argv, {
      env: childEnv(),
      stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    let didTimeout = false;
    let didAbort = false;
    let errMessage: string | null = null;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;

    function stop(): void {
      if (killTimer !== undefined) return;
      try {
        child.kill("SIGTERM");
      } catch {
        // Already exited.
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
      }, KILL_GRACE_MS);
    }

    const timer = setTimeout(() => {
      didTimeout = true;
      stop();
    }, timeoutMs);
    const onAbort = () => {
      didAbort = true;
      stop();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      out += chunk;
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      err += chunk;
    });

    function finish(exitCode: number | null): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({
        code: exitCode,
        stdout: out,
        stderr: err,
        timedOut: didTimeout,
        aborted: didAbort,
        spawnError: errMessage,
      });
    }

    child.on("error", (error) => {
      errMessage = error.message;
      finish(null);
    });
    child.on("close", (exitCode) => finish(exitCode));

    if (options.stdin !== undefined && child.stdin !== null) {
      child.stdin.on("error", () => {
        // The child may exit before reading all of stdin; report its JSON error instead.
      });
      child.stdin.end(options.stdin, "utf8");
    }
  });

  if (spawnError !== null) {
    throw new FmTasksError(`Could not run python3 fm-tasks: ${spawnError}`, { code: "failed", exitCode: code });
  }
  if (timedOut) {
    throw new FmTasksError(`fm-tasks did not finish within ${timeoutMs / 1000} seconds.`, {
      code: "failed",
      exitCode: code,
    });
  }
  if (aborted) {
    throw new FmTasksError("fm-tasks was cancelled.", { code: "failed", exitCode: code });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    const detail = stderr.trim() || stdout.trim() || `exit ${code}`;
    throw new FmTasksError(`fm-tasks returned unreadable output: ${detail.split("\n")[0] ?? detail}`, {
      code: "failed",
      exitCode: code,
    });
  }

  if (typeof parsed !== "object" || parsed === null || !("ok" in parsed)) {
    throw new FmTasksError(`fm-tasks returned an unexpected payload (exit ${code}).`, {
      code: "failed",
      exitCode: code,
    });
  }

  const record = parsed as Record<string, unknown>;
  if (record.ok === true) {
    const { ok: _ok, ...rest } = record;
    return rest;
  }

  const errorObj =
    typeof record.error === "object" && record.error !== null ? (record.error as Record<string, unknown>) : {};
  const { code: rawCode, message: rawMessage, ...details } = errorObj;
  const message =
    typeof rawMessage === "string" && rawMessage.trim() !== ""
      ? rawMessage
      : stderr.trim() || `fm-tasks failed (exit ${code}).`;
  throw new FmTasksError(message, {
    code: errorCode(rawCode),
    exitCode: code,
    details,
  });
}
