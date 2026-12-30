/**
 * Contracts for FirstMate Tasks repository operations: clones under `<home>/repos/`,
 * local-only landing under a lock with a backup bundle, leftover inspection, and
 * worktree safety checks. All executed through `bin/fm-tasks` behind `useRepoClones`.
 */
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const RepoModeSchema = z.enum(["direct-PR", "local-only", "reviewed-PR"]);
export type RepoMode = z.infer<typeof RepoModeSchema>;

export const RepoEntrySchema = z.object({
  name: z.string(),
  mode: z.string().nullable(),
  yolo: z.boolean(),
  location: z.string().nullable(),
  description: z.string().nullable(),
  clone: z.string().nullable(),
});
export type RepoEntry = z.infer<typeof RepoEntrySchema>;

export const LeftoverBranchSchema = z.object({
  branch: z.string(),
  commits: z.number().int(),
});
export type LeftoverBranch = z.infer<typeof LeftoverBranchSchema>;

export const LeftoverWorktreeSchema = z.object({
  path: z.string(),
  branch: z.string().nullable(),
  main: z.boolean(),
  unfinished: z.array(z.string()),
});
export type LeftoverWorktree = z.infer<typeof LeftoverWorktreeSchema>;

export const RepoLeftoversSchema = z.object({
  path: z.string(),
  uncommitted: z.array(z.string()),
  hiddenChanges: z.array(z.string()),
  stashes: z.array(z.string()),
  unpushedBranches: z.array(LeftoverBranchSchema),
  unpushedTags: z.array(z.string()),
  detachedCommits: z.number().int(),
  otherRefs: z.array(z.string()),
  ignored: z.array(z.string()),
  worktrees: z.array(LeftoverWorktreeSchema),
  hooks: z.array(z.string()),
  hasRemote: z.boolean(),
  clean: z.boolean(),
});
export type RepoLeftovers = z.infer<typeof RepoLeftoversSchema>;

export const WorktreeReportSchema = z.object({
  repo: z.string(),
  path: z.string(),
  branch: z.string().nullable(),
  unfinished: z.array(z.string()),
  ignored: z.array(z.string()),
});
export type WorktreeReport = z.infer<typeof WorktreeReportSchema>;

export const listRepos = defineRpc({
  name: "firstmate.repos.list",
  input: z.object({}),
  output: z.object({
    enabled: z.boolean(),
    home: z.string(),
    repos: z.array(RepoEntrySchema),
  }),
});

export const addRepo = defineRpc({
  name: "firstmate.repos.add",
  input: z.object({
    name: z.string().min(1),
    source: z.string().optional(),
    mode: RepoModeSchema.optional(),
    defaultBranch: z.string().optional(),
  }),
  output: z.object({
    name: z.string(),
    path: z.string(),
    mode: RepoModeSchema,
    defaultBranch: z.string(),
    branches: z.array(z.string()),
    projectsLine: z.string().nullable(),
  }),
});

export const fetchRepo = defineRpc({
  name: "firstmate.repos.fetch",
  input: z.object({ name: z.string().min(1) }),
  output: z.object({
    name: z.string(),
    fetched: z.boolean(),
    reason: z.string().optional(),
  }),
});

export const landRepo = defineRpc({
  name: "firstmate.repos.land",
  input: z.object({
    name: z.string().min(1),
    branch: z.string().min(1),
    commit: z.string().min(1),
  }),
  output: z.object({
    name: z.string(),
    branch: z.string(),
    commit: z.string(),
    landed: z.boolean(),
    alreadyLanded: z.boolean(),
    bundle: z.string(),
  }),
});

export const bundleRepo = defineRpc({
  name: "firstmate.repos.bundle",
  input: z.object({ name: z.string().min(1) }),
  output: z.object({
    name: z.string(),
    bundle: z.string(),
  }),
});

export const inspectRepoLeftovers = defineRpc({
  name: "firstmate.repos.leftovers",
  input: z.object({ path: z.string().min(1) }),
  output: RepoLeftoversSchema,
});

export const checkRepoWorktree = defineRpc({
  name: "firstmate.repos.worktree.check",
  input: z.object({ path: z.string().min(1) }),
  output: WorktreeReportSchema,
});

export const removeRepoWorktree = defineRpc({
  name: "firstmate.repos.worktree.remove",
  input: z.object({ path: z.string().min(1) }),
  output: WorktreeReportSchema.extend({ removed: z.boolean() }),
});
