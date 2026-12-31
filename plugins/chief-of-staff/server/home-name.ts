/**
 * Names the Chief of Staff home workspace and project once per process so the
 * sidebar shows "Chief of Staff" instead of "home".
 */
import { renameProject } from "./cli";
import type { PaseoApi } from "./host-types";
import { sameDirectory } from "./state";

export const HOME_NAME = "Chief of Staff";

function blank(value: string | null | undefined): boolean {
  return value === null || value === undefined || value.trim() === "";
}

export async function nameHome(
  paseo: PaseoApi,
  workspaceId: string,
  home: string,
  rename: (projectId: string, name: string) => Promise<void> = renameProject,
): Promise<void> {
  const workspace = paseo.workspaces.ref(workspaceId);
  const current = await workspace.refresh();
  if (current === null) return;
  if (blank(current.title)) await workspace.setTitle(HOME_NAME);
  if (blank(current.projectCustomName) && (await sameDirectory(current.projectRootPath, home))) {
    await rename(current.projectId, HOME_NAME);
  }
}

const named = new Set<string>();

export function nameHomeOnce(paseo: PaseoApi, workspaceId: string, home: string): void {
  if (named.has(workspaceId)) return;
  named.add(workspaceId);
  nameHome(paseo, workspaceId, home).catch((error: unknown) => {
    console.error(`[chief-of-staff] could not name workspace ${workspaceId}:`, error);
  });
}
