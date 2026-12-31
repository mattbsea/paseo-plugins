import { describe, expect, it } from "vitest";

import { canonicalBoardItemJson, type VisibleBoard } from "../shared/board";
import {
  canReplyToItem,
  effectiveOptions,
  filterRoutinesByKind,
  filterToDecideByPriority,
  formatWaitingAge,
  matchesInboxQuery,
  normalizePriority,
  partitionBoard,
  priorityCounts,
  routineCounts,
  safeHttpUrl,
  sortWaitingItems,
} from "./inbox-model";

const NOW = Date.parse("2027-01-10T12:00:00Z");

describe("Decision Inbox model", () => {
  it("normalizes priorities with medium fallback", () => {
    expect(normalizePriority("HIGH")).toBe("high");
    expect(normalizePriority("low")).toBe("low");
    expect(normalizePriority("urgent")).toBe("medium");
    expect(normalizePriority(undefined)).toBe("medium");
  });

  it("formats relative waiting ages cleanly", () => {
    expect(formatWaitingAge("2027-01-10T11:59:45Z", NOW)).toBe("Just now");
    expect(formatWaitingAge("2027-01-10T11:48:00Z", NOW)).toBe("12m ago");
    expect(formatWaitingAge("2027-01-10T09:00:00Z", NOW)).toBe("3h ago");
    expect(formatWaitingAge("2027-01-08T12:00:00Z", NOW)).toBe("2d ago");
    expect(formatWaitingAge("2027-01-10T13:00:00Z", NOW)).toBe("");
    expect(formatWaitingAge("not-a-date", NOW)).toBe("");
  });

  it("matches upstream importance sorting (priority, then >24h aging oldest-first, else newest-first)", () => {
    const items = [
      { id: "low-new", priority: "low", title: "Low new", since: "2027-01-10T11:00:00Z" },
      { id: "high-new", priority: "high", title: "High new", since: "2027-01-10T10:00:00Z" },
      { id: "high-newer", priority: "high", title: "High newer", since: "2027-01-10T11:30:00Z" },
      { id: "high-old-1", priority: "high", title: "High old 1", since: "2027-01-08T12:00:00Z" },
      { id: "high-old-2", priority: "high", title: "High old 2", since: "2027-01-09T00:00:00Z" },
      { id: "med-new", priority: "medium", title: "Medium new", since: "2027-01-10T11:50:00Z" },
    ];
    expect(sortWaitingItems(items, "importance", NOW).map((item) => item.id)).toEqual([
      "high-old-1",
      "high-old-2",
      "high-newer",
      "high-new",
      "med-new",
      "low-new",
    ]);
    expect(sortWaitingItems(items, "recent", NOW).map((item) => item.id)).toEqual([
      "med-new",
      "high-newer",
      "low-new",
      "high-new",
      "high-old-2",
      "high-old-1",
    ]);
  });

  it("moves optimistically answered cards to In progress until the card JSON changes", () => {
    const card = { id: "headline", priority: "high", title: "Pick headline", options: ["A", "B"] };
    const board: VisibleBoard = {
      updated: "2027-01-10T12:00:00Z",
      waiting: [card],
      review: [{ id: "report", title: "May report" }],
      working: [{ id: "login", title: "Fix login" }],
      routines: [{ id: "check", title: "Regular check" }],
      watches: [{ id: "pr-watch", title: "Pull requests" }],
      reminders: [{ id: "agenda", title: "Check agenda" }],
      handled: [{ id: "dupes", title: "Merged dupes" }],
    };

    const sent = {
      headline: { card: canonicalBoardItemJson(card), text: "A", at: NOW },
    };
    const part = partitionBoard(board, sent, "importance", NOW);
    expect(part.toDecide).toHaveLength(0);
    expect(part.toRead).toHaveLength(1);
    expect(part.inProgress.map((e) => e.item.id)).toEqual(["headline", "login"]);
    expect(part.done.map((e) => e.item.id)).toEqual(["dupes"]);
    expect(part.watches.map((e) => e.item.id)).toEqual(["pr-watch"]);
    expect(routineCounts(part.routines)).toEqual({ all: 2, reminders: 1, recurring: 1 });
    expect(filterRoutinesByKind(part.routines, "reminders").map((e) => e.item.id)).toEqual(["agenda"]);
    expect(filterRoutinesByKind(part.routines, "recurring").map((e) => e.item.id)).toEqual(["check"]);

    const updatedBoard: VisibleBoard = {
      ...board,
      waiting: [{ ...card, note: "Assistant acknowledged" }],
    };
    const afterUpdate = partitionBoard(updatedBoard, sent, "importance", NOW);
    expect(afterUpdate.toDecide.map((e) => e.item.id)).toEqual(["headline"]);
    expect(afterUpdate.inProgress.map((e) => e.item.id)).toEqual(["login"]);
  });

  it("filters priorities, searches metadata, defaults review options to ['Read'], and validates safe URLs", () => {
    const board: VisibleBoard = {
      updated: "",
      waiting: [
        { id: "a", priority: "high", title: "Deploy API", ask: "Ship?", replies: [{ text: "wait" }] },
        { id: "b", priority: "low", title: "Clean docs" },
      ],
      review: [{ id: "r1", title: "Weekly summary" }],
      working: [],
      routines: [],
      watches: [],
      reminders: [],
      handled: [],
    };
    const part = partitionBoard(board, {}, "importance", NOW);
    expect(priorityCounts(part.toDecide)).toEqual({ all: 2, high: 1, medium: 0, low: 1 });
    expect(filterToDecideByPriority(part.toDecide, "high").map((e) => e.item.id)).toEqual(["a"]);
    expect(matchesInboxQuery(board.waiting[0]!, "wait")).toBe(true);
    expect(matchesInboxQuery(board.waiting[0]!, "nonexistent")).toBe(false);

    expect(canReplyToItem({ id: "r1", title: "Summary" }, "review")).toBe(true);
    expect(canReplyToItem({ id: "bad id", title: "Bad" }, "waiting")).toBe(false);
    expect(canReplyToItem({ id: "x", title: "Routine" }, "routines")).toBe(false);
    expect(canReplyToItem({ id: "y", title: "Done" }, "handled")).toBe(false);
    expect(canReplyToItem({ id: "pr-watch", title: "Pull requests" }, "watches")).toBe(false);
    expect(effectiveOptions({ id: "pr-watch", title: "Pull requests" }, "watches")).toEqual([]);
    expect(effectiveOptions({ id: "r1", title: "Summary" }, "review")).toEqual(["Read"]);
    expect(effectiveOptions({ id: "r2", title: "Summary", options: ["Ack"] }, "review")).toEqual(["Ack"]);

    expect(safeHttpUrl("https://example.com/pr/1")).toBe("https://example.com/pr/1");
    expect(safeHttpUrl("http://localhost:3000/page")).toBe("http://localhost:3000/page");
    expect(safeHttpUrl("https://user:pass@example.com/secret")).toBeNull();
    expect(safeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(safeHttpUrl("not a url")).toBeNull();
  });
});
