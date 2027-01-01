/**
 * Daemon config, Chief of Staff agent lifecycle, and Decision Inbox state RPCs.
 */
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

import { VisibleBoardSchema } from "./board";
import { WatchSummarySchema } from "./watches";

export const CHIEF_LABELS = {
  role: "chief-of-staff.role",
  chiefRole: "chief",
  workerRole: "worker",
  task: "chief-of-staff.task",
  watch: "chief-of-staff.watch",
} as const;

export const ChiefConfigSchema = z.object({
  home: z.string().default(""),
  chiefAgentId: z.string().default(""),
  chiefProvider: z.string().default(""),
  chiefModeId: z.string().default(""),
  /** Watch scripts the user has paused, by file name. */
  pausedWatches: z.array(z.string()).default([]),
});
export type ChiefConfig = z.infer<typeof ChiefConfigSchema>;

export const ChiefCommandSchema = z.enum(["check", "setup", "realign", "offload"]);
export type ChiefCommand = z.infer<typeof ChiefCommandSchema>;

export const AgentSummarySchema = z.object({
  id: z.string(),
  workspaceId: z.string().nullable(),
  title: z.string().nullable(),
  provider: z.string(),
  model: z.string().nullable(),
  status: z.string(),
  cwd: z.string(),
  pendingPermissions: z.number(),
  requiresAttention: z.boolean(),
  lastError: z.string().nullable(),
  updatedAt: z.string(),
  labels: z.record(z.string(), z.string()),
});
export type AgentSummary = z.infer<typeof AgentSummarySchema>;

export const BoardCountsSchema = z.object({
  waiting: z.number(),
  review: z.number(),
  working: z.number(),
  routines: z.number(),
  watches: z.number(),
  reminders: z.number(),
  handled: z.number(),
  openInbox: z.number(),
});
export type BoardCounts = z.infer<typeof BoardCountsSchema>;

export const ChiefStateSchema = z.object({
  home: z.string(),
  homeReady: z.boolean(),
  setupNeeded: z.boolean(),
  agentTools: z.boolean().nullable(),
  chief: AgentSummarySchema.nullable(),
  chiefMissing: z.boolean(),
  chiefInHome: z.boolean(),
  charterOutdated: z.boolean(),
  board: VisibleBoardSchema.nullable(),
  boardError: z.string().nullable(),
  counts: BoardCountsSchema,
  warnings: z.array(z.string()),
  /** The watch scripts in the home. */
  watches: z.array(WatchSummarySchema),
  pluginVersion: z.string(),
});
export type ChiefState = z.infer<typeof ChiefStateSchema>;

export const readConfig = defineRpc({
  name: "chief-of-staff.config.read",
  input: z.object({}),
  output: z.object({
    config: ChiefConfigSchema,
    resolvedHome: z.string(),
  }),
});

export const writeConfig = defineRpc({
  name: "chief-of-staff.config.write",
  // Pausing goes through its own RPC, so a settings save cannot clear it.
  input: ChiefConfigSchema.omit({ pausedWatches: true }).partial(),
  output: z.object({
    config: ChiefConfigSchema,
    resolvedHome: z.string(),
  }),
});

export const loadState = defineRpc({
  name: "chief-of-staff.state.load",
  input: z.object({}),
  output: ChiefStateSchema,
});

export const enableAgentTools = defineRpc({
  name: "chief-of-staff.daemon.enable-agent-tools",
  input: z.object({}),
  output: z.object({ agentTools: z.boolean() }),
});

export const launchChief = defineRpc({
  name: "chief-of-staff.chief.launch",
  input: z.object({
    provider: z.string().min(1),
    modeId: z.string().default(""),
  }),
  output: z.object({
    agentId: z.string(),
    workspaceId: z.string().nullable(),
  }),
});

export const adoptChief = defineRpc({
  name: "chief-of-staff.chief.adopt",
  input: z.object({
    agentId: z.string().min(1),
  }),
  output: z.object({
    config: ChiefConfigSchema,
  }),
});

export const releaseChief = defineRpc({
  name: "chief-of-staff.chief.release",
  input: z.object({}),
  output: z.object({
    config: ChiefConfigSchema,
  }),
});

export const restartChief = defineRpc({
  name: "chief-of-staff.chief.restart",
  input: z.object({}),
  output: z.object({
    agentId: z.string(),
    workspaceId: z.string().nullable(),
  }),
});

export const compactChief = defineRpc({
  name: "chief-of-staff.chief.compact",
  input: z.object({}),
  output: z.object({
    agentId: z.string(),
  }),
});

export const listCandidates = defineRpc({
  name: "chief-of-staff.chief.candidates",
  input: z.object({}),
  output: z.object({
    home: z.string(),
    agents: z.array(AgentSummarySchema),
  }),
});

export const askChief = defineRpc({
  name: "chief-of-staff.chief.ask",
  input: z.object({
    text: z.string().min(1),
  }),
  output: z.object({
    agentId: z.string(),
  }),
});

export const askChiefCommand = defineRpc({
  name: "chief-of-staff.chief.command",
  input: z.object({
    command: ChiefCommandSchema,
    args: z.string().default(""),
  }),
  output: z.object({
    agentId: z.string(),
  }),
});

export const markChiefSeen = defineRpc({
  name: "chief-of-staff.chief.seen",
  input: z.object({}),
  output: z.object({
    cleared: z.boolean(),
  }),
});

export const compareCharter = defineRpc({
  name: "chief-of-staff.charter.compare",
  input: z.object({}),
  output: z.object({
    path: z.string().nullable(),
  }),
});

export const acknowledgeCharter = defineRpc({
  name: "chief-of-staff.charter.acknowledge",
  input: z.object({}),
  output: z.object({}),
});
