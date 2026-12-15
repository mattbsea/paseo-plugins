import { expect, it } from "vitest";
import {
  INITIAL_DICTATION,
  canDictateHere,
  caretAfterInsert,
  dictationErrorMessage,
  dictationLabel,
  dictationReducer,
  discSize,
  insertAtCaret,
  isDictationActive,
  isEmbeddedBrowser,
  readResults,
  type DictationAction,
  type DictationState,
} from "./dictation";

function run(actions: DictationAction[], from: DictationState = INITIAL_DICTATION): DictationState {
  return actions.reduce(dictationReducer, from);
}

it("goes idle → recording → processing → idle on a normal dictation", () => {
  const recording = run([{ type: "start" }]);
  expect(recording.phase).toBe("recording");
  expect(run([{ type: "stop" }], recording).phase).toBe("processing");
  expect(run([{ type: "stop" }, { type: "finished" }], recording)).toEqual(INITIAL_DICTATION);
});

it("ends on its own after silence, from recording straight to idle", () => {
  expect(run([{ type: "start" }, { type: "finished" }])).toEqual(INITIAL_DICTATION);
});

it("shows interim words only while recording, and keeps them through the finish", () => {
  expect(run([{ type: "interim", text: "hello" }]).interim).toBe("");
  const heard = run([{ type: "start" }, { type: "interim", text: "hello wor" }]);
  expect(heard.interim).toBe("hello wor");
  expect(run([{ type: "stop" }], heard)).toMatchObject({ phase: "processing", interim: "hello wor" });
  expect(run([{ type: "stop" }, { type: "interim", text: "late" }], heard).interim).toBe("hello wor");
});

it("ignores a second start while busy, and a stop or finish while idle", () => {
  const recording = run([{ type: "start" }]);
  expect(run([{ type: "start" }], recording)).toBe(recording);
  const processing = run([{ type: "stop" }], recording);
  expect(run([{ type: "start" }], processing)).toBe(processing);
  expect(run([{ type: "stop" }])).toEqual(INITIAL_DICTATION);
  expect(run([{ type: "finished" }])).toEqual(INITIAL_DICTATION);
});

it("cancel returns to idle from any phase", () => {
  expect(run([{ type: "start" }, { type: "cancel" }])).toEqual(INITIAL_DICTATION);
  expect(run([{ type: "start" }, { type: "stop" }, { type: "cancel" }])).toEqual(INITIAL_DICTATION);
});

it("keeps an error until the next start clears it, and a late finish does not hide it", () => {
  const failed = run([{ type: "start" }, { type: "failed", message: "No microphone" }]);
  expect(failed).toEqual({ phase: "error", interim: "", error: "No microphone" });
  expect(run([{ type: "finished" }], failed)).toBe(failed);
  expect(run([{ type: "start" }], failed)).toEqual({ phase: "recording", interim: "", error: null });
});

it("counts recording and processing as active, nothing else", () => {
  expect(isDictationActive(run([{ type: "start" }]))).toBe(true);
  expect(isDictationActive(run([{ type: "start" }, { type: "stop" }]))).toBe(true);
  expect(isDictationActive(INITIAL_DICTATION)).toBe(false);
  expect(isDictationActive(run([{ type: "failed", message: "x" }]))).toBe(false);
});

function results(...parts: Array<[string, boolean]>) {
  return parts.map(([transcript, isFinal]) => Object.assign([{ transcript }], { isFinal }));
}

it("reads settled and unsettled words from the whole result list", () => {
  expect(readResults(results([" hello there", true], [" how are", false]))).toEqual({
    final: "hello there",
    interim: "how are",
  });
  expect(readResults([])).toEqual({ final: "", interim: "" });
  // A revised result replaces, it is not appended: the list is read afresh.
  expect(readResults(results(["hello", true], ["world", true])).final).toBe("helloworld");
});

it("puts the transcript at the caret with one space on each side where needed", () => {
  expect(insertAtCaret("hello world", { start: 5, end: 5 }, "big")).toBe("hello big world");
  expect(insertAtCaret("hello ", { start: 6, end: 6 }, "big")).toBe("hello big");
  expect(insertAtCaret("hello\n", { start: 6, end: 6 }, "big")).toBe("hello\nbig");
  expect(insertAtCaret("", null, "big")).toBe("big");
  expect(insertAtCaret("a b", { start: 2, end: 2 }, "x")).toBe("a x b");
});

it("appends at the end when the input was never focused, and replaces a selection", () => {
  expect(insertAtCaret("one two", null, "three")).toBe("one two three");
  expect(insertAtCaret("one two three", { start: 4, end: 7 }, "2")).toBe("one 2 three");
});

it("clamps a stale selection to the draft as it is now, and ignores an empty transcript", () => {
  expect(insertAtCaret("short", { start: 40, end: 50 }, "x")).toBe("short x");
  expect(insertAtCaret("keep", { start: 1, end: 1 }, "   ")).toBe("keep");
  expect(insertAtCaret("a", { start: -3, end: -1 }, "x")).toBe("x a");
});

it("trims the transcript it inserts", () => {
  expect(insertAtCaret("", null, "  spaced out \n")).toBe("spaced out");
});

it("puts the caret right after the inserted words", () => {
  expect(caretAfterInsert("hello world", { start: 5, end: 5 }, "big")).toBe(9);
  expect(caretAfterInsert("", null, "big")).toBe(3);
  expect(caretAfterInsert("hello ", { start: 6, end: 6 }, "big")).toBe(9);
  expect(caretAfterInsert("keep", { start: 1, end: 1 }, " ")).toBe(1);
});

it("explains each recogniser error, and says nothing for an abort", () => {
  expect(dictationErrorMessage("aborted")).toBeNull();
  expect(dictationErrorMessage("not-allowed")).toMatch(/microphone/i);
  expect(dictationErrorMessage("audio-capture")).toMatch(/No microphone/);
  expect(dictationErrorMessage("network")).toMatch(/network/);
  expect(dictationErrorMessage("no-speech")).toMatch(/No speech/);
  expect(dictationErrorMessage("service-not-allowed")).toMatch(/speech service/);
  expect(dictationErrorMessage("weird")).toBe("Dictation failed (weird).");
});

it("shows the button only on web, with a recogniser, outside the desktop app's embedded browser", () => {
  expect(canDictateHere({ web: true, hasRecogniser: true, embeddedBrowser: false })).toBe(true);
  expect(canDictateHere({ web: false, hasRecogniser: true, embeddedBrowser: false })).toBe(false);
  expect(canDictateHere({ web: true, hasRecogniser: false, embeddedBrowser: false })).toBe(false);
  expect(canDictateHere({ web: true, hasRecogniser: true, embeddedBrowser: true })).toBe(false);
  expect(isEmbeddedBrowser("Mozilla/5.0 (X11) Paseo/0.21.1 Chrome/130 Electron/33.0.0 Safari/537.36")).toBe(true);
  expect(isEmbeddedBrowser("Mozilla/5.0 (Macintosh) AppleWebKit/605 Version/18 Safari/605")).toBe(false);
  // The desktop app's preload object counts even when the user agent has been rewritten.
  expect(isEmbeddedBrowser("Mozilla/5.0 Chrome/130 Safari/537.36", { platform: "linux" })).toBe(true);
  expect(isEmbeddedBrowser("Mozilla/5.0 Chrome/130 Safari/537.36", undefined)).toBe(false);
  expect(isEmbeddedBrowser("Mozilla/5.0 Chrome/130 Safari/537.36", null)).toBe(false);
});

it("sizes the disc and labels the button as Paseo's composer does", () => {
  expect(discSize(false)).toBe(28);
  expect(discSize(true)).toBe(36);
  expect(dictationLabel("idle")).toBe("Start dictation");
  expect(dictationLabel("recording")).toBe("Stop dictation");
  expect(dictationLabel("processing")).toBe("Start dictation");
});
