/**
 * Walks the import graph reachable from the plugin entry points and asserts
 * every external import is a Node builtin, a host-provided module, or a
 * declared runtime dependency (chief-of-staff has zero runtime dependencies).
 */
import { existsSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const ENTRY_POINTS = ["index.server.ts", "index.client.tsx"];

const HOST_MODULES = new Set(["react", "react-native", "@tanstack/react-query", "zod"]);

function isHostModule(specifier: string): boolean {
  return (
    HOST_MODULES.has(specifier) ||
    specifier === "@getpaseo/plugin" ||
    specifier.startsWith("@getpaseo/plugin/")
  );
}

function packageName(specifier: string): string {
  const segments = specifier.split("/");
  return specifier.startsWith("@") ? segments.slice(0, 2).join("/") : (segments[0] ?? specifier);
}

function runtimeDependencies(): Set<string> {
  const manifest = JSON.parse(readFileSync(join(PLUGIN_ROOT, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
  };
  return new Set(Object.keys(manifest.dependencies ?? {}));
}

function blankCommentsAndStrings(source: string): string {
  const out = source.split("");
  let index = 0;
  const blankUntil = (end: number) => {
    while (index < end && index < out.length) {
      if (out[index] !== "\n") out[index] = " ";
      index += 1;
    }
  };
  while (index < source.length) {
    const two = source.slice(index, index + 2);
    if (two === "//") {
      const end = source.indexOf("\n", index);
      blankUntil(end === -1 ? source.length : end);
      continue;
    }
    if (two === "/*") {
      const end = source.indexOf("*/", index + 2);
      blankUntil(end === -1 ? source.length : end + 2);
      continue;
    }
    const quote = source[index];
    if (quote === '"' || quote === "'" || quote === "`") {
      index += 1;
      while (index < source.length) {
        const char = source[index];
        if (char === "\\") {
          blankUntil(index + 2);
          continue;
        }
        if (char === quote) {
          index += 1;
          break;
        }
        if (char !== "\n") out[index] = " ";
        index += 1;
      }
      continue;
    }
    index += 1;
  }
  return out.join("");
}

function importedSpecifiers(source: string): string[] {
  const blanked = blankCommentsAndStrings(source);
  const patterns = [
    /\bfrom\s*(["'])([\s\S]*?)\1/g,
    /\bimport\s*(["'])([\s\S]*?)\1/g,
    /\bimport\s*\(\s*(["'])([\s\S]*?)\1/g,
    /\brequire\s*\(\s*(["'])([\s\S]*?)\1/g,
  ];
  const found = new Set<string>();
  for (const pattern of patterns) {
    for (const match of blanked.matchAll(pattern)) {
      const whole = match[0];
      const quote = match[1];
      const blankedSpecifier = match[2];
      if (quote === undefined || blankedSpecifier === undefined) continue;
      const start = match.index + whole.indexOf(quote) + 1;
      found.add(source.slice(start, start + blankedSpecifier.length));
    }
  }
  return [...found];
}

function resolveRelative(fromFile: string, specifier: string): string | null {
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [`${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function walkFromEntries() {
  const entries = ENTRY_POINTS.map((name) => join(PLUGIN_ROOT, name)).filter((path) => existsSync(path));
  const reached = new Set<string>();
  const pending = [...entries];
  const external: Array<{ file: string; specifier: string }> = [];
  const unresolved: Array<{ file: string; specifier: string }> = [];

  while (pending.length > 0) {
    const file = pending.pop();
    if (file === undefined || reached.has(file)) continue;
    reached.add(file);
    for (const specifier of importedSpecifiers(readFileSync(file, "utf8"))) {
      if (specifier.startsWith(".")) {
        const target = resolveRelative(file, specifier);
        if (target === null) unresolved.push({ file, specifier });
        else pending.push(target);
        continue;
      }
      external.push({ file, specifier });
    }
  }
  return { entries, reached, external, unresolved };
}

describe("imports reachable from the entry points", () => {
  const { entries, external, unresolved } = walkFromEntries();
  const dependencies = runtimeDependencies();

  it("walks both client and server entry points", () => {
    expect(entries).toHaveLength(2);
  });

  it("declares zero runtime dependencies", () => {
    expect(dependencies.size).toBe(0);
  });

  it("resolves every relative import", () => {
    expect(unresolved.map(({ file, specifier }) => `${relative(PLUGIN_ROOT, file)} -> ${specifier}`)).toEqual([]);
  });

  it("only imports host-provided modules or Node built-ins", () => {
    const missing = external.filter(
      ({ specifier }) => !isBuiltin(specifier) && !isHostModule(specifier) && !dependencies.has(packageName(specifier)),
    );
    expect(missing.map(({ file, specifier }) => `${relative(PLUGIN_ROOT, file)} -> ${specifier}`)).toEqual([]);
  });
});
