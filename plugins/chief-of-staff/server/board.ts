/**
 * Decision Inbox board.json validation, privacy whitelist filtering, and
 * reply verification — full behavioral parity with upstream scripts/inbox.py.
 */
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  BOARD_ID_PATTERN,
  BOARD_LISTS,
  REPLYABLE_BOARD_LISTS,
  type BoardListKey,
  type VisibleBoard,
  type VisibleBoardItem,
  type VisibleOriginal,
  type VisibleReply,
  visibleItemEquals,
} from "../shared/board";
import type { BoardCounts } from "../shared/chief";
import type { PaseoApi } from "./host-types";
import { sendWithoutInterrupting } from "./send";

export type RawBoard = Record<string, unknown> & Record<BoardListKey, Record<string, unknown>[]>;

const VISIBLE_ITEM_STRING_FIELDS = [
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

const VISIBLE_REPLY_FIELDS = ["at", "text", "answer"] as const;
const VISIBLE_ORIGINAL_FIELDS = ["title", "note", "ask"] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function loadBoard(home: string): Promise<RawBoard> {
  const path = join(home, "board.json");
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("Expected a regular board.json");
    }
    throw error;
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error("Expected a regular board.json");
  }
  const raw = await readFile(path, "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (!isPlainObject(parsed) || !Array.isArray(parsed.waiting)) {
    throw new Error("Expected a board with a waiting list");
  }
  const seen = new Set<string>();
  const board: Record<string, unknown> = { ...parsed };
  for (const key of BOARD_LISTS) {
    const existing = board[key];
    const items = existing === undefined ? [] : existing;
    if (!Array.isArray(items)) {
      throw new Error(`Expected a list in ${key}`);
    }
    board[key] = items;
    for (const item of items) {
      if (!isPlainObject(item) || typeof item.title !== "string") {
        throw new Error(`Expected a title in ${key}`);
      }
      const ident = item.id;
      if (ident !== undefined && ident !== null) {
        if (typeof ident !== "string" || ident.trim() === "" || seen.has(ident)) {
          throw new Error("Use unique, nonempty string IDs");
        }
        seen.add(ident);
      }
    }
  }
  return board as RawBoard;
}

function pickStrings<Key extends string>(
  source: Record<string, unknown>,
  keys: readonly Key[],
): Partial<Record<Key, string>> {
  const result: Partial<Record<Key, string>> = {};
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string") result[key] = value;
  }
  return result;
}

export function visibleFields(board: RawBoard): VisibleBoard {
  const updated = board.updated === undefined || board.updated === null ? "" : String(board.updated);
  const result: VisibleBoard = {
    updated,
    waiting: [],
    review: [],
    working: [],
    routines: [],
    watches: [],
    reminders: [],
    handled: [],
  };

  for (const key of BOARD_LISTS) {
    result[key] = board[key].map((item): VisibleBoardItem => {
      const picked = pickStrings(item, VISIBLE_ITEM_STRING_FIELDS);
      const row: VisibleBoardItem = {
        ...picked,
        title: typeof item.title === "string" ? item.title : "",
      };
      if (Array.isArray(item.options)) {
        row.options = item.options.filter((entry): entry is string => typeof entry === "string");
      }
      if (Array.isArray(item.replies)) {
        row.replies = item.replies
          .filter((entry): entry is Record<string, unknown> => isPlainObject(entry))
          .map((reply): VisibleReply => pickStrings(reply, VISIBLE_REPLY_FIELDS));
        if (isPlainObject(item.original)) {
          const orig: VisibleOriginal = pickStrings(item.original, VISIBLE_ORIGINAL_FIELDS);
          row.original = orig;
        }
      }
      return row;
    });
  }
  return result;
}

export function boardCounts(board: VisibleBoard | null): BoardCounts {
  if (board === null) {
    return { waiting: 0, review: 0, working: 0, routines: 0, watches: 0, reminders: 0, handled: 0, openInbox: 0 };
  }
  const waiting = board.waiting.length;
  const review = board.review.length;
  return {
    waiting,
    review,
    working: board.working.length,
    routines: board.routines.length,
    watches: board.watches.length,
    reminders: board.reminders.length,
    handled: board.handled.length,
    openInbox: waiting + review,
  };
}

const CONTROL_CHAR_PATTERN = /[\x00-\x08\x0b-\x1f\x7f]/;

export function normalizeBoardAnswer(itemId: string, rawAnswer: string): string {
  if (!BOARD_ID_PATTERN.test(itemId)) {
    throw new Error("Write an answer of up to 4,000 characters.");
  }
  const prefix = `Board ${itemId}:`;
  let text = rawAnswer.replace(/\r\n?/g, "\n").trim();
  if (text.startsWith(prefix)) {
    text = text.slice(prefix.length).trim();
  }
  if (text.length === 0 || text.length > 4000 || CONTROL_CHAR_PATTERN.test(text)) {
    throw new Error("Write an answer of up to 4,000 characters.");
  }
  return text;
}

export async function handleAnswerBoardItem(
  paseo: PaseoApi,
  home: string,
  input: { item: VisibleBoardItem; answer: string },
  requireChiefAgent: (api: PaseoApi) => Promise<string>,
): Promise<{ agentId: string; message: string }> {
  const id = input.item.id ?? "";
  const text = normalizeBoardAnswer(id, input.answer);
  const current = visibleFields(await loadBoard(home));
  const matches = REPLYABLE_BOARD_LISTS.some((listKey) =>
    current[listKey].some((candidate) => visibleItemEquals(candidate, input.item)),
  );
  if (!matches) {
    throw new Error("This card changed. Read it again before you answer.");
  }
  const agentId = await requireChiefAgent(paseo);
  const message = `Board ${id}: ${text}`;
  await sendWithoutInterrupting(paseo, agentId, message);
  return { agentId, message };
}
