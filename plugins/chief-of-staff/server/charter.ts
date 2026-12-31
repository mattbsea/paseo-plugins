/**
 * Renders `AGENTS.md` from the home's charter, adding the worker model and mode from settings.
 */
import type { ChiefConfig } from "../shared/chief";
import { fill, withoutNotes } from "./templates";

export type WorkerSettings = Pick<ChiefConfig, "workerProvider" | "workerModeId">;

const PLACEHOLDER = "{{workerRule}}";

export function workerRule({ workerProvider, workerModeId }: WorkerSettings): string {
  const provider = workerProvider.trim();
  if (provider === "") {
    return "No worker model is set: give `create_agent` your own `provider/model` unless the task clearly needs another one, and set `settings.modeId` as that provider requires.";
  }
  const mode = workerModeId.trim();
  const modeRule =
    mode === ""
      ? "leave `settings.modeId` out (the provider's default)"
      : `set \`settings.modeId\` to \`${mode}\``;
  return `Start every delegated worker with \`create_agent\`'s \`provider\` set to \`${provider}\`, and ${modeRule}, unless the user asks for another model for that task. Never carry this mode over to a different provider.`;
}

/** A charter edited before the placeholder existed still gets a chosen worker model, in its own section. */
export function renderAgents(charter: string, settings: WorkerSettings): string {
  const body = withoutNotes(charter);
  const rule = workerRule(settings);
  if (body.includes(PLACEHOLDER)) return `${fill(body, { workerRule: rule })}\n`;
  if (settings.workerProvider.trim() === "") return `${body}\n`;
  return `${body}\n\n## Worker model and mode\n\n${rule}\n`;
}
