/**
 * Display preferences for the Chief of Staff surface, stored on the host per
 * daemon client. Daemon-side state (home folder, chief agent id, launch model)
 * lives in config.json instead.
 */
import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const POLL_SECONDS_OPTIONS = [2, 4, 10, 30, 60] as const;

export const SortOrderSchema = z.enum(["importance", "recent"]);
export type SortOrder = z.infer<typeof SortOrderSchema>;

export const displaySettings = defineSettings({
  id: "display",
  scope: "host",
  version: 1,
  schema: z.object({
    pollSeconds: z.number().int().min(2).max(60).default(4),
    splitShare: z.number().min(0.25).max(0.75).default(0.42),
    defaultSort: SortOrderSchema.default("importance"),
  }),
});

export type DisplaySettings = z.infer<typeof displaySettings.schema>;
