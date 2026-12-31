/**
 * Daemon config stored at `$PASEO_HOME/plugin-data/chief-of-staff/config.json`.
 * Writes are serialized and atomic (temp file + rename).
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { ChiefConfigSchema, type ChiefConfig } from "../shared/chief";
import { dataPath } from "./data-dir";
import { serialized } from "./serialize";

function configPath(): string {
  return dataPath("config.json");
}

export function defaultHome(): string {
  return dataPath("home");
}

export function resolveHome(config: ChiefConfig): string {
  const configured = config.home.trim();
  if (configured === "") return defaultHome();
  if (configured === "~") return homedir();
  if (configured.startsWith("~/")) return join(homedir(), configured.slice(2));
  if (!isAbsolute(configured)) {
    throw new Error(`The Chief of Staff home must be an absolute path, not "${configured}".`);
  }
  return resolve(configured);
}

function parseConfig(raw: string): ChiefConfig {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (error) {
    console.error(`[chief-of-staff] ${configPath()} is not JSON, using defaults:`, error);
    return ChiefConfigSchema.parse({});
  }
  const parsed = ChiefConfigSchema.safeParse(parsedJson);
  if (!parsed.success) {
    console.error(`[chief-of-staff] ${configPath()} is invalid, using defaults: ${parsed.error.message}`);
    return ChiefConfigSchema.parse({});
  }
  return parsed.data;
}

export async function readChiefConfig(): Promise<ChiefConfig> {
  let raw: string;
  try {
    raw = await readFile(configPath(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return ChiefConfigSchema.parse({});
    throw error;
  }
  return parseConfig(raw);
}

export type ChiefConfigPatch = { [Key in keyof ChiefConfig]?: ChiefConfig[Key] | undefined };

export function updateChiefConfig(patch: ChiefConfigPatch): Promise<ChiefConfig> {
  return serialized(configPath(), () => applyConfigPatch(patch));
}

async function applyConfigPatch(patch: ChiefConfigPatch): Promise<ChiefConfig> {
  const defined = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
  const previous = await readChiefConfig();
  const next = ChiefConfigSchema.parse({ ...previous, ...defined });
  const home = resolveHome(next);
  if (next.chiefAgentId !== "" && home !== resolveHome(previous)) {
    throw new Error("Release the Chief of Staff before moving its home; it keeps working in the one it was launched in.");
  }
  const path = configPath();
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  await rename(temporary, path);
  return next;
}
