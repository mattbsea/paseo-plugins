export type OpenFile =
  | { kind: "text"; path: string; modifiedMs: number; saved: string; draft: string }
  | { kind: "unreadable"; path: string; reason: "binary" | "tooLarge"; size: number };

export function markSaved(
  current: OpenFile | null,
  saved: { path: string; content: string; modifiedMs: number },
): OpenFile | null {
  if (current?.kind !== "text" || current.path !== saved.path) return current;
  return { ...current, modifiedMs: saved.modifiedMs, saved: saved.content };
}

export function isDirty(file: OpenFile | null): boolean {
  return file?.kind === "text" && file.draft !== file.saved;
}
