/**
 * Watches: scripts in `<home>/watches/` that the daemon runs on a schedule, with no model involved.
 * An agent is started only for a run that prints something new.
 */
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/** The home's folder of watch scripts, relative to the home. */
export const WATCHES_DIR = "watches";

/**
 * A watch's last run: `silent` printed nothing; `event` printed something new; `unchanged` printed
 * what it had printed before; `failed` exited non-zero, timed out or did not start.
 */
export const WatchResultSchema = z.enum(["never", "silent", "event", "unchanged", "failed", "invalid"]);
export type WatchResult = z.infer<typeof WatchResultSchema>;

export const WatchSummarySchema = z.object({
  /** Its file name in `watches/`. */
  name: z.string(),
  title: z.string().nullable(),
  /** The schedule as written in the script. */
  schedule: z.string().nullable(),
  /** The repository its agents get a worktree of. */
  repo: z.string().nullable(),
  enabled: z.boolean(),
  invalid: z.string().nullable(),
  running: z.boolean(),
  lastRunAt: z.string().nullable(),
  lastResult: WatchResultSchema,
  lastOutput: z.string().nullable(),
  lastOutputAt: z.string().nullable(),
  /** Why the script's last run failed. */
  lastError: z.string().nullable(),
  /** Events waiting for an agent. */
  pending: z.number(),
  /** Why the last try to start an agent failed. */
  launchError: z.string().nullable(),
  /** No further tries until the watch is paused and resumed. */
  launchGivenUp: z.boolean(),
  /** The last agent this watch started. */
  agentId: z.string().nullable(),
});
export type WatchSummary = z.infer<typeof WatchSummarySchema>;

export const toggleWatch = defineRpc({
  name: "chief-of-staff.watch.toggle",
  input: z.object({ name: z.string().min(1), enabled: z.boolean() }),
  output: z.object({}),
});

export const removeWatch = defineRpc({
  name: "chief-of-staff.watch.remove",
  input: z.object({ name: z.string().min(1) }),
  output: z.object({ movedTo: z.string() }),
});
