/**
 * The Chief of Staff home folder as files: listed, read, and edited from the
 * Files pane. Every path is confined inside realpath(home) on the daemon.
 */
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const MAX_EDITABLE_BYTES = 1024 * 1024;

export const HomeEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
  kind: z.enum(["dir", "file"]),
  size: z.number(),
  modifiedMs: z.number(),
});
export type HomeEntry = z.infer<typeof HomeEntrySchema>;

export const listHomeFiles = defineRpc({
  name: "chief-of-staff.files.list",
  input: z.object({ path: z.string().default("") }),
  output: z.object({
    home: z.string(),
    path: z.string(),
    entries: z.array(HomeEntrySchema),
  }),
});

export const readHomeFile = defineRpc({
  name: "chief-of-staff.files.read",
  input: z.object({ path: z.string().min(1) }),
  output: z.object({
    path: z.string(),
    content: z.string().nullable(),
    binary: z.boolean(),
    tooLarge: z.boolean(),
    size: z.number(),
    modifiedMs: z.number(),
  }),
});

export const writeHomeFile = defineRpc({
  name: "chief-of-staff.files.write",
  input: z.object({
    path: z.string().min(1),
    content: z.string().max(MAX_EDITABLE_BYTES),
    expectedModifiedMs: z.number().nullable(),
    force: z.boolean().default(false),
  }),
  output: z.object({
    path: z.string(),
    size: z.number(),
    modifiedMs: z.number(),
  }),
});
