/**
 * Dictation into the chat's draft, the pure parts: the phases the mic button
 * goes through, what a recogniser's result list says, where a transcript lands
 * in the draft, and what each recogniser error means to the captain. The
 * recogniser itself is the browser's, wrapped in `./web`; nothing here touches
 * a global, and no audio passes through this plugin at all.
 */

/** idle → recording → processing → idle; any phase may fail into `error`, which the next start clears. */
export type DictationPhase = "idle" | "recording" | "processing" | "error";

export interface DictationState {
  phase: DictationPhase;
  /** What the recogniser has heard so far and not yet settled on; shown while recording. */
  interim: string;
  /** The message for the captain while `phase` is `error`. */
  error: string | null;
}

export type DictationAction =
  | { type: "start" }
  | { type: "interim"; text: string }
  /** The captain pressed Stop: the recogniser is finishing what it heard. */
  | { type: "stop" }
  /** The recogniser ended — after a Stop, or on its own after silence. */
  | { type: "finished" }
  | { type: "cancel" }
  | { type: "failed"; message: string };

export const INITIAL_DICTATION: DictationState = { phase: "idle", interim: "", error: null };

export function dictationReducer(state: DictationState, action: DictationAction): DictationState {
  switch (action.type) {
    case "start":
      // A press while busy is not a second recording.
      return state.phase === "recording" || state.phase === "processing"
        ? state
        : { phase: "recording", interim: "", error: null };
    case "interim":
      return state.phase === "recording" ? { ...state, interim: action.text } : state;
    case "stop":
      return state.phase === "recording" ? { phase: "processing", interim: state.interim, error: null } : state;
    case "finished":
      return state.phase === "recording" || state.phase === "processing" ? INITIAL_DICTATION : state;
    case "cancel":
      return INITIAL_DICTATION;
    case "failed":
      return { phase: "error", interim: "", error: action.message };
  }
}

/** The recording disc, and the spinner after Stop, are the states in which the draft is waiting on speech. */
export function isDictationActive(state: DictationState): boolean {
  return state.phase === "recording" || state.phase === "processing";
}

/** A recogniser's result list, as far as reading it needs: results of alternatives, each with a transcript. */
export interface ResultLike {
  readonly isFinal: boolean;
  readonly length: number;
  readonly [index: number]: { readonly transcript: string } | undefined;
}

export interface ResultListLike {
  readonly length: number;
  readonly [index: number]: ResultLike | undefined;
}

/**
 * The words the recogniser has settled (`final`) and the ones it may still
 * change (`interim`), from its whole result list. The list holds everything
 * since recognition started, so this is read afresh on every event rather than
 * appended to — appending would repeat a result that is revised.
 */
export function readResults(results: ResultListLike): { final: string; interim: string } {
  let final = "";
  let interim = "";
  for (let index = 0; index < results.length; index += 1) {
    const result = results[index];
    const text = result?.[0]?.transcript ?? "";
    if (result?.isFinal === true) final += text;
    else interim += text;
  }
  return { final: final.trim(), interim: interim.trim() };
}

/** A caret, or a selection, in the draft: `start` to `end`, as `TextInput` reports it. */
export interface Selection {
  start: number;
  end: number;
}

/**
 * Where the transcript goes: over the selection if there is one, at the caret
 * if there is not, at the end when the input was never focused (`null`). A
 * selection from before the draft changed is clamped to the draft as it is now.
 */
export function insertAtCaret(draft: string, selection: Selection | null, transcript: string): string {
  const words = transcript.trim();
  if (words === "") return draft;
  const end = Math.min(Math.max(selection?.end ?? draft.length, 0), draft.length);
  const start = Math.min(Math.max(selection?.start ?? end, 0), end);
  const before = draft.slice(0, start);
  const after = draft.slice(end);
  // One space between the words and a neighbour that is not already a space or a line break.
  const lead = before === "" || /\s$/.test(before) ? "" : " ";
  const trail = after === "" || /^\s/.test(after) ? "" : " ";
  return `${before}${lead}${words}${trail}${after}`;
}

/**
 * Where the caret stands after `insertAtCaret`: right after the transcript, so
 * a second dictation continues from there.
 */
export function caretAfterInsert(draft: string, selection: Selection | null, transcript: string): number {
  const words = transcript.trim();
  if (words === "") return Math.min(selection?.end ?? draft.length, draft.length);
  const end = Math.min(Math.max(selection?.end ?? draft.length, 0), draft.length);
  const start = Math.min(Math.max(selection?.start ?? end, 0), end);
  const before = draft.slice(0, start);
  const lead = before === "" || /\s$/.test(before) ? 0 : 1;
  return start + lead + words.length;
}

/** What the captain reads for each error the recogniser can report. `null` is not an error: the captain, or a tab change, ended it. */
export function dictationErrorMessage(code: string): string | null {
  switch (code) {
    case "aborted":
      return null;
    case "not-allowed":
      return "Dictation needs the microphone. Allow microphone access for this site in the browser, then try again.";
    case "service-not-allowed":
      return "The browser's speech service is not available here. Dictation cannot start.";
    case "audio-capture":
      return "No microphone was found. Connect one and try again.";
    case "no-speech":
      return "No speech was heard. Try again, closer to the microphone.";
    case "network":
      return "The browser's speech service could not be reached. Check the network connection and try again.";
    case "language-not-supported":
      return "The browser's speech service does not support this language.";
    default:
      return `Dictation failed (${code}).`;
  }
}

/**
 * Whether dictation can work in this renderer: the browser has a recogniser,
 * and it is not the desktop app's embedded browser, which has the API but
 * no speech service behind it (every start fails with `network`). Pure so the
 * gate is testable; `./web` supplies the facts.
 */
export function canDictateHere(facts: { web: boolean; hasRecogniser: boolean; embeddedBrowser: boolean }): boolean {
  return facts.web && facts.hasRecogniser && !facts.embeddedBrowser;
}

/**
 * Whether this is the desktop app: Paseo's own bundle tells it by the
 * `window.paseoDesktop` object its preload script defines, and Electron's
 * default user agent says `Electron/` as well. Either is enough.
 */
export function isEmbeddedBrowser(userAgent: string, desktopHost?: unknown): boolean {
  return (typeof desktopHost === "object" && desktopHost !== null) || /\bElectron\//.test(userAgent);
}

/** The disc's diameter, as Paseo's own composer sizes it: 36 for a finger, 28 for a pointer. */
export function discSize(coarsePointer: boolean): number {
  return coarsePointer ? 36 : 28;
}

/** The mic button's label for the platform's accessibility tree, and its tooltip. */
export function dictationLabel(phase: DictationPhase): string {
  return phase === "recording" ? "Stop dictation" : "Start dictation";
}

export const DICTATION_TOOLTIP = "Dictation";
