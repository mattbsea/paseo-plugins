import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { pluginVersionLabel } from "../shared/plugin-version";
import { readPluginVersion } from "./plugin-version";

it("reads the version field from this plugin's package.json", async () => {
  const packageJson = JSON.parse(
    readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8"),
  ) as { version: string };
  await expect(readPluginVersion()).resolves.toBe(packageJson.version);
  expect(pluginVersionLabel(packageJson.version)).toBe(`v${packageJson.version}`);
});

it("prefixes a bare version and leaves a label that already has one", () => {
  expect(pluginVersionLabel("0.5.0-fork.1")).toBe("v0.5.0-fork.1");
  expect(pluginVersionLabel(" v1.2.3 ")).toBe("v1.2.3");
  expect(pluginVersionLabel("v0.5.0")).toBe("v0.5.0");
  expect(pluginVersionLabel("")).toBe("");
  expect(pluginVersionLabel("   ")).toBe("");
});
