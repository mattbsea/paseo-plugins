/**
 * Minimal Paseo CLI wrapper for operations not exposed on the plugin SDK
 * (renaming a project and locating the installed plugin directory).
 */
import { spawn } from "node:child_process";
import { access, constants } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

import { paseoHome } from "./data-dir";

const EXTRA_CLI_DIRS = ["/usr/local/bin", "/opt/homebrew/bin"];
const CLI_TIMEOUT_MS = 30_000;

export interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

let cliLookup: Promise<string | null> | null = null;

async function findCli(): Promise<string | null> {
  const onPath = (process.env.PATH ?? "").split(delimiter).filter((dir) => dir !== "");
  const shipped = process.env.PASEO_CLI?.trim();
  const candidates = [
    ...(shipped === undefined || shipped === "" ? [] : [shipped]),
    ...[...onPath, join(homedir(), ".local", "bin"), ...EXTRA_CLI_DIRS].map((dir) => join(dir, "paseo")),
  ];
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

function paseoCli(): Promise<string | null> {
  cliLookup ??= findCli();
  return cliLookup;
}

function spawnCli(cli: string, args: string[], timeoutMs: number): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cli, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`paseo ${args[0] ?? ""} did not finish within ${timeoutMs / 1000} seconds`));
    }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

export function cliError(result: CliResult): string {
  for (const stream of [result.stderr, result.stdout]) {
    const text = stream.trim();
    if (text === "") continue;
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Not JSON; fall back to plain text.
    }
    if (typeof parsed === "object" && parsed !== null) {
      const error = (parsed as { error?: { message?: unknown } }).error;
      if (typeof error?.message === "string" && error.message.trim() !== "") return error.message.trim();
    }
    return text.split("\n")[0] ?? text;
  }
  return `exit ${result.code}`;
}

export function pluginPathIn(listing: string, pluginId: string): string | null {
  let plugins: unknown;
  try {
    plugins = JSON.parse(listing);
  } catch {
    return null;
  }
  if (!Array.isArray(plugins)) return null;
  const entry: unknown = plugins.find(
    (plugin: unknown) => typeof plugin === "object" && plugin !== null && Reflect.get(plugin, "id") === pluginId,
  );
  const path: unknown = typeof entry === "object" && entry !== null ? Reflect.get(entry, "path") : null;
  return typeof path === "string" && path !== "" ? path : null;
}

export async function pluginDirectory(pluginId: string): Promise<string> {
  const cli = await paseoCli();
  if (cli === null) throw new Error("The `paseo` command is not on the daemon's PATH.");
  const result = await spawnCli(cli, ["plugin", "ls", "--home", paseoHome(), "--json"], CLI_TIMEOUT_MS);
  if (result.code !== 0) throw new Error(`paseo plugin ls failed: ${cliError(result)}`);
  const path = pluginPathIn(result.stdout, pluginId);
  if (path === null) throw new Error(`paseo plugin ls does not list a directory for ${pluginId}.`);
  return path;
}

export async function renameProject(projectId: string, name: string): Promise<void> {
  const cli = await paseoCli();
  if (cli === null) throw new Error("The `paseo` command is not on the daemon's PATH.");
  const result = await spawnCli(
    cli,
    ["project", "rename", projectId, name, "--home", paseoHome(), "--json"],
    CLI_TIMEOUT_MS,
  );
  if (result.code !== 0) throw new Error(`paseo project rename failed: ${cliError(result)}`);
}
