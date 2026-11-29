/**
 * The label beside the FirstMate title. The string itself is `package.json`'s
 * `version`, read on the daemon (`server/plugin-version.ts`) and carried on
 * the fleet. Nothing here is a copy of that number.
 */
export function pluginVersionLabel(version: string): string {
  const trimmed = version.trim();
  if (trimmed === "") return "";
  return trimmed.startsWith("v") ? trimmed : `v${trimmed}`;
}
