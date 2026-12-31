/**
 * Public Decision Inbox contract matching upstream ray-amjad/chief-of-staff
 * board.json. Internal fields are stripped on the daemon before crossing RPC.
 */
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const BOARD_LISTS = [
  "waiting",
  "review",
  "working",
  "routines",
  "watches",
  "reminders",
  "handled",
] as const;
export type BoardListKey = (typeof BOARD_LISTS)[number];

export const REPLYABLE_BOARD_LISTS = [
  "waiting",
  "review",
  "working",
  "reminders",
] as const;
export type ReplyableBoardListKey = (typeof REPLYABLE_BOARD_LISTS)[number];

export const BOARD_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

export const VisibleReplySchema = z.object({
  at: z.string().optional(),
  text: z.string().optional(),
  answer: z.string().optional(),
});
export type VisibleReply = z.infer<typeof VisibleReplySchema>;

export const VisibleOriginalSchema = z.object({
  title: z.string().optional(),
  note: z.string().optional(),
  ask: z.string().optional(),
});
export type VisibleOriginal = z.infer<typeof VisibleOriginalSchema>;

export const VisibleBoardItemSchema = z.object({
  id: z.string().optional(),
  priority: z.string().optional(),
  title: z.string(),
  note: z.string().optional(),
  since: z.string().optional(),
  due: z.string().optional(),
  pick: z.string().optional(),
  ask: z.string().optional(),
  link: z.string().optional(),
  linkLabel: z.string().optional(),
  options: z.array(z.string()).optional(),
  replies: z.array(VisibleReplySchema).optional(),
  original: VisibleOriginalSchema.optional(),
  /** Where the item's agent works, for the Open in Paseo button. */
  agentId: z.string().optional(),
  workspaceId: z.string().optional(),
  serverId: z.string().optional(),
});
export type VisibleBoardItem = z.infer<typeof VisibleBoardItemSchema>;

export const VisibleBoardSchema = z.object({
  updated: z.string(),
  waiting: z.array(VisibleBoardItemSchema),
  review: z.array(VisibleBoardItemSchema),
  working: z.array(VisibleBoardItemSchema),
  routines: z.array(VisibleBoardItemSchema),
  watches: z.array(VisibleBoardItemSchema),
  reminders: z.array(VisibleBoardItemSchema),
  handled: z.array(VisibleBoardItemSchema),
});
export type VisibleBoard = z.infer<typeof VisibleBoardSchema>;

const ITEM_STRING_KEYS = [
  "id",
  "priority",
  "title",
  "note",
  "since",
  "due",
  "pick",
  "ask",
  "link",
  "linkLabel",
  "agentId",
  "workspaceId",
  "serverId",
] as const;

const REPLY_STRING_KEYS = ["at", "text", "answer"] as const;
const ORIGINAL_STRING_KEYS = ["title", "note", "ask"] as const;

/**
 * Deterministic JSON representation of a VisibleBoardItem that drops keys with
 * undefined values and fixes key ordering so Zod optional parsing never breaks
 * card equality checks between client and daemon.
 */
export function canonicalBoardItemJson(item: VisibleBoardItem): string {
  const normalized: Record<string, unknown> = {};
  for (const key of ITEM_STRING_KEYS) {
    const value = item[key];
    if (typeof value === "string") normalized[key] = value;
  }
  if (Array.isArray(item.options)) {
    normalized.options = item.options.filter((entry): entry is string => typeof entry === "string");
  }
  if (Array.isArray(item.replies)) {
    normalized.replies = item.replies.map((reply) => {
      const clean: Record<string, string> = {};
      for (const key of REPLY_STRING_KEYS) {
        const value = reply[key];
        if (typeof value === "string") clean[key] = value;
      }
      return clean;
    });
    if (item.original !== undefined) {
      const cleanOriginal: Record<string, string> = {};
      for (const key of ORIGINAL_STRING_KEYS) {
        const value = item.original[key];
        if (typeof value === "string") cleanOriginal[key] = value;
      }
      normalized.original = cleanOriginal;
    }
  }
  return JSON.stringify(normalized);
}

export function visibleItemEquals(a: VisibleBoardItem, b: VisibleBoardItem): boolean {
  return canonicalBoardItemJson(a) === canonicalBoardItemJson(b);
}

export const answerBoardItem = defineRpc({
  name: "chief-of-staff.board.answer",
  input: z.object({
    item: VisibleBoardItemSchema,
    answer: z.string(),
  }),
  output: z.object({
    agentId: z.string(),
    message: z.string(),
  }),
});
