/**
 * RPC contracts and record shapes for FirstMate Tasks (channels, tasks, live
 * task pages, task workers including connected hosts, suggestions, recurring
 * task watches, repository clones under `<home>/repos/`, local-only landing
 * under a lock with a backup bundle, leftover inspection, and worktree safety
 * checks).
 *
 * Every channel, task, and repository record is read and written by
 * `bin/fm-tasks` on the daemon; the app never writes files or re-implements
 * state derivation. Repository operations are gated behind `useRepoClones`.
 */
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

import { AgentStatusSchema, CrewReportSchema, SuggestionSchema } from "./fleet";

/** The Tasks screen's id: the client registers it, and a notification opens it. */
export const TASKS_SCREEN_ID = "tasks";

/** A channel's folder name. */
export const CHANNEL_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const TASK_LIFECYCLES = ["queued", "starting", "open", "paused", "moving", "done", "cancelled"] as const;
export const TaskLifecycleSchema = z.enum(TASK_LIFECYCLES);
export type TaskLifecycle = z.infer<typeof TaskLifecycleSchema>;

export const TASK_CREATED_FROM = ["screen", "first-mate", "suggestion", "recurring"] as const;
export const TaskCreatedFromSchema = z.enum(TASK_CREATED_FROM);
export type TaskCreatedFrom = z.infer<typeof TaskCreatedFromSchema>;

export const TASK_SHOWN_STATES = [
  "needs-you",
  "to-review",
  "working",
  "waiting",
  "paused",
  "queued",
  "done",
  "cancelled",
] as const;
export const TaskShownStateSchema = z.enum(TASK_SHOWN_STATES);
export type TaskShownState = z.infer<typeof TaskShownStateSchema>;

export const SUMMARY_STATES = ["working", "question", "review", "waiting", "failed"] as const;
export const SummaryStateSchema = z.enum(SUMMARY_STATES);
export type SummaryState = z.infer<typeof SummaryStateSchema>;

export const ChannelSchema = z.object({
  slug: z.string(),
  name: z.string(),
  icon: z.string(),
  created: z.string(),
  archived: z.boolean(),
  purpose: z.string(),
  tasks: z.number().int().optional(),
});
export type Channel = z.infer<typeof ChannelSchema>;

export const BrokenChannelSchema = z.object({
  slug: z.string(),
  problem: z.string(),
});
export type BrokenChannel = z.infer<typeof BrokenChannelSchema>;

export const TaskActionSchema = z.object({
  label: z.string(),
  prompt: z.string(),
});
export type TaskAction = z.infer<typeof TaskActionSchema>;

export const TaskRepoRefSchema = z.object({
  name: z.string(),
  branch: z.string().nullable(),
});
export type TaskRepoRef = z.infer<typeof TaskRepoRefSchema>;

export const TaskSummarySchema = z.object({
  state: SummaryStateSchema,
  hold: z.string().nullable(),
  actions: z.array(TaskActionSchema),
  waitingOn: z.string().nullable(),
  prs: z.array(z.string()),
  repos: z.array(TaskRepoRefSchema),
  updated: z.string().nullable(),
  goal: z.string(),
  now: z.string(),
  decisions: z.string(),
  forOtherTasks: z.string(),
});
export type TaskSummary = z.infer<typeof TaskSummarySchema>;

export const TaskListItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  channel: z.string(),
  folder: z.string(),
  createdAt: z.string(),
  createdFrom: TaskCreatedFromSchema,
  lifecycle: TaskLifecycleSchema,
  agentId: z.string().nullable(),
  pastAgentIds: z.array(z.string()),
  workspaceId: z.string().nullable(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  modeId: z.string().nullable(),
  thinkingOptionId: z.string().nullable(),
  closedAt: z.string().nullable(),
  error: z.string().nullable(),
  state: TaskShownStateSchema,
  detail: z.string().nullable(),
  updatedAt: z.string(),
  summary: TaskSummarySchema.nullable(),
  /** Still idle after being nudged for saying it is working: the page offers **Nudge**. */
  stalled: z.boolean().optional(),
  /** Opened from Add a task and not yet sent a message: it has no brief. */
  awaitingBrief: z.boolean().optional(),
});
export type TaskListItem = z.infer<typeof TaskListItemSchema>;

export const BrokenTaskSchema = z.object({
  id: z.string(),
  channel: z.string(),
  problem: z.string(),
});
export type BrokenTask = z.infer<typeof BrokenTaskSchema>;

export const TaskStepStatusSchema = z.enum(["pending", "in_progress", "completed"]);
export type TaskStepStatus = z.infer<typeof TaskStepStatusSchema>;

export const TaskStepSchema = z.object({
  text: z.string(),
  status: TaskStepStatusSchema,
  detail: z.string().nullable(),
});
export type TaskStep = z.infer<typeof TaskStepSchema>;

export const TaskUpdateRowSchema = z.object({
  key: z.string(),
  at: z.string(),
  kind: z.string(),
  text: z.string(),
});
export type TaskUpdateRow = z.infer<typeof TaskUpdateRowSchema>;

export const TaskFileEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
  size: z.number(),
  modifiedMs: z.number(),
});
export type TaskFileEntry = z.infer<typeof TaskFileEntrySchema>;

/**
 * A recurring task watch: a script in `<home>/watches/` whose header says which channel its tasks go
 * to. The script files them through `.requests/`; the list shows it under **Scheduled**.
 */
export const ScheduledTaskSchema = z.object({
  /** The script's file name, which `firstmate.watch.toggle` takes. */
  name: z.string(),
  title: z.string(),
  channel: z.string(),
  /** The crontab line as written, or null when the header has none. */
  schedule: z.string().nullable(),
  enabled: z.boolean(),
  /** When it next runs if it is on; null when it cannot run. */
  nextRunAt: z.string().nullable(),
  lastRunAt: z.string().nullable(),
  /** Why it cannot run, or null. */
  invalid: z.string().nullable(),
  /** Why its last run, or the last task it asked for, failed; null otherwise. */
  problem: z.string().nullable(),
  /** The task it filed last, while that is still open. */
  openTaskId: z.string().nullable(),
  openTaskState: TaskShownStateSchema.nullable(),
});
export type ScheduledTask = z.infer<typeof ScheduledTaskSchema>;

export const TasksOverviewSchema = z.object({
  supported: z.boolean(),
  initialized: z.boolean(),
  tasksRoot: z.string(),
  channels: z.array(ChannelSchema),
  tasks: z.array(TaskListItemSchema),
  /** Unused Add a task spares, left out of `tasks`: the sweep reads their chats for a first message. */
  spareIds: z.array(z.string()).optional(),
  needsUser: z.number().int(),
  brokenChannels: z.array(BrokenChannelSchema),
  brokenTasks: z.array(BrokenTaskSchema),
  /** Why task pull requests are not being watched, or null. */
  prWatchWarning: z.string().nullable().optional(),
  /** The same `data/suggestions.md` entries the board shows. */
  suggestions: z.array(SuggestionSchema),
  scheduled: z.array(ScheduledTaskSchema),
  /** The limit of tasks working at once is reached, so a new one is queued. */
  atLimit: z.boolean().optional(),
});
export type TasksOverview = z.infer<typeof TasksOverviewSchema>;

export const TaskWorkerSchema = z.object({
  key: z.string(),
  name: z.string(),
  agentId: z.string().nullable(),
  title: z.string(),
  project: z.string().nullable(),
  status: AgentStatusSchema.nullable(),
  archived: z.boolean(),
  report: CrewReportSchema.nullable(),
  pendingPermissions: z.number().int().nonnegative(),
  cwd: z.string().nullable(),
  updatedAt: z.string().nullable(),
  hasBrief: z.boolean(),
  briefPath: z.string().nullable(),
  hasReport: z.boolean(),
  reportPath: z.string().nullable(),
  /** The host of a worker on another machine; null for one on this server. */
  serverId: z.string().nullable().optional(),
  hostName: z.string().nullable().optional(),
  hostOnline: z.boolean().nullable().optional(),
});
export type TaskWorker = z.infer<typeof TaskWorkerSchema>;

/** Whether a worker has reported an end, so its machine being away no longer holds the task up. */
export function isWorkerFinished(worker: Pick<TaskWorker, "archived" | "report" | "hasReport">): boolean {
  if (worker.archived) return true;
  const state = worker.report?.state;
  if (state === "done" || state === "failed" || state === "resolved") return true;
  return state === undefined && worker.hasReport;
}

export function isWorkerWaitingOffline(
  worker: Pick<TaskWorker, "archived" | "report" | "hasReport" | "hostOnline">,
): boolean {
  return worker.hostOnline === false && !isWorkerFinished(worker);
}

/** What a closed task still has in Paseo and git; Delete waits until it is empty. */
export const TaskRemainingSchema = z.object({
  worktrees: z.array(z.object({ path: z.string(), branch: z.string().nullable(), reasons: z.array(z.string()) })),
  workers: z.array(z.string()),
});
export type TaskRemaining = z.infer<typeof TaskRemainingSchema>;

export const TaskDetailSchema = z.object({
  task: TaskListItemSchema,
  brief: z.string().nullable(),
  channelNotes: z.string().nullable().optional(),
  steps: z.array(TaskStepSchema),
  updates: z.array(TaskUpdateRowSchema),
  files: z.array(TaskFileEntrySchema),
  workers: z.array(TaskWorkerSchema).default([]),
  agentArchived: z.boolean().optional(),
  remaining: TaskRemainingSchema.optional(),
});
export type TaskDetail = z.infer<typeof TaskDetailSchema>;

export const loadTasks = defineRpc({
  name: "firstmate.tasks.load",
  input: z.object({}),
  output: TasksOverviewSchema,
});

export const initTasks = defineRpc({
  name: "firstmate.tasks.init",
  input: z.object({}),
  output: z.object({ tasksRoot: z.string(), createdGeneral: z.boolean() }),
});

export const showTask = defineRpc({
  name: "firstmate.tasks.show",
  input: z.object({ id: z.string().min(1) }),
  output: TaskDetailSchema,
});

export const readTaskFile = defineRpc({
  name: "firstmate.tasks.file.read",
  input: z.object({ taskId: z.string().min(1), path: z.string().min(1) }),
  output: z.object({
    path: z.string(),
    content: z.string().nullable(),
    binary: z.boolean(),
    tooLarge: z.boolean(),
    size: z.number(),
    modifiedMs: z.number(),
  }),
});

export const createChannel = defineRpc({
  name: "firstmate.tasks.channel.create",
  input: z.object({
    name: z.string().min(1),
    icon: z.string().min(1).default("hash"),
    purpose: z.string().default(""),
  }),
  output: z.object({ channel: ChannelSchema }),
});

export const renameChannel = defineRpc({
  name: "firstmate.tasks.channel.rename",
  input: z.object({
    slug: z.string().min(1),
    name: z.string().min(1),
  }),
  output: z.object({ channel: ChannelSchema }),
});

export const editChannel = defineRpc({
  name: "firstmate.tasks.channel.edit",
  input: z.object({
    slug: z.string().min(1),
    icon: z.string().optional(),
    purpose: z.string().optional(),
  }),
  output: z.object({ channel: ChannelSchema }),
});

export const setChannelArchived = defineRpc({
  name: "firstmate.tasks.channel.archive",
  input: z.object({
    slug: z.string().min(1),
    archived: z.boolean(),
  }),
  output: z.object({ channel: ChannelSchema }),
});

export const createTask = defineRpc({
  name: "firstmate.tasks.create",
  input: z
    .object({
      channel: z.string().min(1).default("general"),
      title: z.string().optional(),
      brief: z.string().default(""),
      later: z.boolean().default(false),
      from: TaskCreatedFromSchema.default("screen"),
      /**
       * No brief yet: start the agent silent, and take the first message in its chat as the brief.
       * The channel keeps one such unused spare, and asking again returns it rather than a new one.
       */
      awaitBrief: z.boolean().optional(),
      /** With `awaitBrief`: the captain pressed Add again, so a spare that failed is started again. */
      retry: z.boolean().optional(),
    })
    .refine((input) => (input.awaitBrief === true ? input.brief === "" && !input.later : input.brief !== ""), {
      message: "A task needs a brief, unless its first message is to be the brief and it starts now.",
    }),
  output: z.object({ task: TaskListItemSchema }),
});

export const startTask = defineRpc({
  name: "firstmate.tasks.start",
  input: z.object({ id: z.string().min(1) }),
  output: z.object({ task: TaskListItemSchema }),
});

export const retryTask = defineRpc({
  name: "firstmate.tasks.retry",
  input: z.object({ id: z.string().min(1) }),
  output: z.object({ task: TaskListItemSchema }),
});

/** `trashed` is null when the delete was refused; `blocking` says why. */
export const deleteTask = defineRpc({
  name: "firstmate.tasks.delete",
  input: z.object({ id: z.string().min(1) }),
  output: z.object({ id: z.string(), trashed: z.string().nullable(), blocking: z.array(z.string()) }),
});

// ---------------------------------------------------------------------------
// Lifecycle (step 6): only the captain's buttons call these.
// ---------------------------------------------------------------------------

/** `warnings` are things that did not go as planned but did not stop the action. */
const LifecycleResultSchema = z.object({ task: TaskListItemSchema, warnings: z.array(z.string()) });

export const pauseTask = defineRpc({
  name: "firstmate.tasks.pause",
  input: z.object({ id: z.string().min(1) }),
  output: LifecycleResultSchema,
});

/**
 * Starts a move and returns while `lifecycle` is `moving`. The folder move
 * finishes in the background; poll the task for the outcome.
 */
export const moveTask = defineRpc({
  name: "firstmate.tasks.move",
  input: z.object({
    id: z.string().min(1),
    to: z.string().min(1),
  }),
  output: z.object({
    task: TaskListItemSchema,
    accepted: z.boolean(),
    warnings: z.array(z.string()),
  }),
});

export const resumeTask = defineRpc({
  name: "firstmate.tasks.resume",
  input: z.object({ id: z.string().min(1) }),
  output: LifecycleResultSchema,
});

/** `done` is false when work is unfinished or unlanded; `blocking` lists all of it. */
export const finishTask = defineRpc({
  name: "firstmate.tasks.done",
  input: z.object({ id: z.string().min(1) }),
  output: LifecycleResultSchema.extend({ done: z.boolean(), blocking: z.array(z.string()) }),
});

export const cancelTask = defineRpc({
  name: "firstmate.tasks.cancel",
  input: z.object({ id: z.string().min(1) }),
  output: LifecycleResultSchema.extend({
    kept: z.array(z.object({ path: z.string(), reasons: z.array(z.string()) })),
  }),
});

export const reopenTask = defineRpc({
  name: "firstmate.tasks.reopen",
  input: z.object({ id: z.string().min(1) }),
  output: LifecycleResultSchema,
});

export const restartTask = defineRpc({
  name: "firstmate.tasks.restart",
  input: z.object({ id: z.string().min(1) }),
  output: LifecycleResultSchema,
});

export const changeTaskModel = defineRpc({
  name: "firstmate.tasks.model.change",
  input: z.object({
    id: z.string().min(1),
    provider: z.string().min(1),
  }),
  output: z.object({ task: TaskListItemSchema }),
});

export const sendTaskPrompt = defineRpc({
  name: "firstmate.tasks.prompt",
  input: z.object({
    id: z.string().min(1),
    prompt: z.string().min(1),
  }),
  output: z.object({ task: TaskListItemSchema }),
});

export const nudgeTask = defineRpc({
  name: "firstmate.tasks.nudge",
  input: z.object({ id: z.string().min(1) }),
  output: z.object({ task: TaskListItemSchema }),
});

// ---------------------------------------------------------------------------
// Repository clones, local-only landing/bundles, and worktree safety (step 4)
// ---------------------------------------------------------------------------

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
