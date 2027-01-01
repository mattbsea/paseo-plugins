/**
 * Parity tests with upstream ray-amjad/chief-of-staff tests/test_inbox.py:
 * board.json validation, symlink rejection, privacy field whitelist,
 * original/replies filtering, answer normalization, replyable vs non-replyable
 * lists, stale card rejection, and steer delivery.
 */
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { canonicalBoardItemJson, visibleItemEquals } from "../shared/board";
import { boardCounts, handleAnswerBoardItem, loadBoard, normalizeBoardAnswer, visibleFields } from "./board";
import type { PaseoApi } from "./host-types";

describe("board.json validation and privacy whitelist", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "cos-board-test-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function writeBoard(data: unknown): void {
    writeFileSync(join(home, "board.json"), typeof data === "string" ? data : JSON.stringify(data), "utf8");
  }

  it("rejects missing board.json and symlinks", async () => {
    await expect(loadBoard(home)).rejects.toThrow("Expected a regular board.json");

    const target = join(home, "real.json");
    writeFileSync(target, JSON.stringify({ waiting: [] }), "utf8");
    symlinkSync(target, join(home, "board.json"));
    await expect(loadBoard(home)).rejects.toThrow("Expected a regular board.json");
  });

  it("rejects malformed JSON and non-object or missing waiting list", async () => {
    writeBoard("{");
    await expect(loadBoard(home)).rejects.toThrow();

    writeBoard({});
    await expect(loadBoard(home)).rejects.toThrow("Expected a board with a waiting list");

    writeBoard([]);
    await expect(loadBoard(home)).rejects.toThrow("Expected a board with a waiting list");

    writeBoard({ waiting: "nope" });
    await expect(loadBoard(home)).rejects.toThrow("Expected a board with a waiting list");
  });

  it("defaults omitted optional lists to empty arrays and rejects non-array lists", async () => {
    writeBoard({ waiting: [{ title: "Only waiting" }] });
    const loaded = await loadBoard(home);
    expect(loaded.review).toEqual([]);
    expect(loaded.working).toEqual([]);
    expect(loaded.routines).toEqual([]);
    expect(loaded.watches).toEqual([]);
    expect(loaded.reminders).toEqual([]);
    expect(loaded.handled).toEqual([]);

    writeBoard({ waiting: [], handled: { bad: true } });
    await expect(loadBoard(home)).rejects.toThrow("Expected a list in handled");
  });

  it("requires string titles and unique non-empty string IDs across all 7 lists", async () => {
    writeBoard({ waiting: [{ id: "ok" }] });
    await expect(loadBoard(home)).rejects.toThrow("Expected a title in waiting");

    writeBoard({ waiting: [{ id: "   ", title: "Blank ID" }] });
    await expect(loadBoard(home)).rejects.toThrow("Use unique, nonempty string IDs");

    writeBoard({ waiting: [{ id: 123, title: "Numeric ID" }] });
    await expect(loadBoard(home)).rejects.toThrow("Use unique, nonempty string IDs");

    const duplicate = { id: "room", title: "Decide" };
    writeBoard({ waiting: [duplicate], handled: [duplicate] });
    await expect(loadBoard(home)).rejects.toThrow("Use unique, nonempty string IDs");
  });

  it("strips private metadata, extra lists, and internal reply/original keys", async () => {
    writeBoard({
      updated: "2027-01-08T09:00:00+00:00",
      internal: "PRIVATE_TOP",
      extraList: [{ title: "SECRET" }],
      waiting: [
        {
          id: "priv",
          title: "Public label",
          internal: "PRIVATE_ITEM",
          options: ["Keep", 42, "Drop"],
          replies: [{ at: "2027-01-08T09:05:00+00:00", text: "OK", answer: "Done", notes: "PRIVATE_REPLY" }],
          original: { title: "FIRST TITLE", ask: "FIRST QUESTION", note: "FIRST NOTE", notes: "PRIVATE_ORIGINAL" },
        },
      ],
    });
    const visible = visibleFields(await loadBoard(home));
    const serialized = JSON.stringify(visible);
    expect(serialized).not.toContain("PRIVATE");
    expect(serialized).not.toContain("extraList");
    expect(visible.waiting[0]).toEqual({
      id: "priv",
      title: "Public label",
      options: ["Keep", "Drop"],
      replies: [{ at: "2027-01-08T09:05:00+00:00", text: "OK", answer: "Done" }],
      original: { title: "FIRST TITLE", note: "FIRST NOTE", ask: "FIRST QUESTION" },
    });
  });

  it("preserves original only when replies is an array and preserves untrusted markup safely", async () => {
    writeBoard({
      updated: 12345,
      waiting: [
        { title: "No replies yet", original: { title: "SHOULD_NOT_SHOW" } },
        { title: "</div><script>alert(1)</script>" },
      ],
    });
    const visible = visibleFields(await loadBoard(home));
    expect(visible.updated).toBe("12345");
    expect(visible.waiting[0]?.original).toBeUndefined();
    expect(visible.waiting[1]?.title).toBe("</div><script>alert(1)</script>");
    expect(boardCounts(visible)).toEqual({
      waiting: 2,
      review: 0,
      working: 0,
      routines: 0,
      watches: 0,
      reminders: 0,
      handled: 0,
      openInbox: 2,
    });
  });

  it("compares visible items canonically regardless of key order or undefined fields", () => {
    const a = { id: "v", title: "Pick", note: undefined, options: ["A"] };
    const b = { options: ["A"], title: "Pick", id: "v" };
    expect(canonicalBoardItemJson(a)).toBe(canonicalBoardItemJson(b));
    expect(visibleItemEquals(a, b)).toBe(true);
  });
});

describe("board answer validation and delivery", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "cos-answer-test-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  const CARD = { id: "venue", title: "Pick a room", options: ["Smaller room", "Larger room"] };

  function fakePaseo() {
    const send = vi.fn().mockResolvedValue(undefined);
    const api = {
      agents: { ref: vi.fn().mockReturnValue({ send }) },
    } as unknown as PaseoApi;
    return { api, send };
  }

  it("normalizes prefix, trims whitespace, allows newlines, and enforces length & control chars", () => {
    expect(normalizeBoardAnswer("venue", "  Board venue: Smaller room; $(touch nope)  ")).toBe(
      "Smaller room; $(touch nope)",
    );
    expect(normalizeBoardAnswer("venue", "Line 1\r\nLine 2")).toBe("Line 1\nLine 2");
    expect(() => normalizeBoardAnswer("venue", "")).toThrow("Write an answer of up to 4,000 characters.");
    expect(() => normalizeBoardAnswer("venue", "Board venue:   ")).toThrow("Write an answer of up to 4,000 characters.");
    expect(() => normalizeBoardAnswer("venue", "x".repeat(4001))).toThrow("Write an answer of up to 4,000 characters.");
    expect(() => normalizeBoardAnswer("venue", "a\x1bb")).toThrow("Write an answer of up to 4,000 characters.");
    expect(() => normalizeBoardAnswer("bad id!", "hello")).toThrow("Write an answer of up to 4,000 characters.");
  });

  it("allows replies on waiting, review, working, and reminders, and rejects routines and handled", async () => {
    for (const [list, allowed] of [
      ["waiting", true],
      ["review", true],
      ["working", true],
      ["reminders", true],
      ["routines", false],
      ["watches", false],
      ["handled", false],
    ] as const) {
      writeFileSync(join(home, "board.json"), JSON.stringify({ waiting: [], [list]: [CARD] }), "utf8");
      const { api, send } = fakePaseo();
      if (allowed) {
        const result = await handleAnswerBoardItem(
          api,
          home,
          { item: CARD, answer: " Smaller room; $(touch nope) " },
          async () => "chief-1",
        );
        expect(result).toEqual({
          agentId: "chief-1",
          message: "Board venue: Smaller room; $(touch nope)",
        });
        expect(send).toHaveBeenCalledWith("Board venue: Smaller room; $(touch nope)", {
          activeTurnBehavior: "steer",
        });
      } else {
        await expect(
          handleAnswerBoardItem(api, home, { item: CARD, answer: "Smaller room" }, async () => "chief-1"),
        ).rejects.toThrow("This card changed. Read it again before you answer.");
        expect(send).not.toHaveBeenCalled();
      }
    }
  });

  it("rejects stale cards without sending to the agent", async () => {
    writeFileSync(join(home, "board.json"), JSON.stringify({ waiting: [CARD] }), "utf8");
    const { api, send } = fakePaseo();
    await expect(
      handleAnswerBoardItem(
        api,
        home,
        { item: { id: "venue", title: "An older card" }, answer: "Smaller room" },
        async () => "chief-1",
      ),
    ).rejects.toThrow("This card changed. Read it again before you answer.");
    expect(send).not.toHaveBeenCalled();
  });
});
