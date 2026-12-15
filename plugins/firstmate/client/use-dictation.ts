/**
 * The mic button's behaviour: starts the browser's recogniser, follows its
 * phases, and hands the finished transcript to the chat to put in the draft.
 * Pressing the button while recording stops and accepts; `cancel` throws what
 * was heard away. The microphone is released on stop, cancel, an error, and
 * when the chat unmounts or moves to another first mate.
 */
import { useCallback, useEffect, useReducer, useRef } from "react";
import {
  dictationErrorMessage,
  dictationReducer,
  INITIAL_DICTATION,
  isDictationActive,
  type DictationState,
} from "./dictation";
import { startSpeechRecognition, type SpeechSession } from "./web";

/** A recogniser that never reports its end is not waited on for ever. */
const STOP_GRACE_MS = 8000;

export interface Dictation {
  state: DictationState;
  /** Start when idle, stop and accept when recording. */
  toggle(): void;
  /** Stop and throw the audio away. */
  cancel(): void;
}

export function useDictation({
  resetKey,
  onTranscript,
}: {
  /** Another conversation: whatever was being dictated belongs to the last one and is dropped. */
  resetKey: string;
  /** The words, once the recogniser has ended with some. Never called for a cancel or an error. */
  onTranscript: (text: string) => void;
}): Dictation {
  const [state, dispatch] = useReducer(dictationReducer, INITIAL_DICTATION);
  const session = useRef<SpeechSession | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const failed = useRef(false);
  const latest = useRef(onTranscript);
  latest.current = onTranscript;

  const release = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    session.current?.abort();
    session.current = null;
  }, []);

  const start = useCallback(() => {
    failed.current = false;
    dispatch({ type: "start" });
    const started = startSpeechRecognition({
      onInterim: (text) => dispatch({ type: "interim", text }),
      onError: (code) => {
        const message = dictationErrorMessage(code);
        if (message === null) return;
        failed.current = true;
        dispatch({ type: "failed", message });
      },
      onEnd: (transcript) => {
        release();
        if (failed.current) return;
        dispatch({ type: "finished" });
        if (transcript !== "") latest.current(transcript);
      },
    });
    if (started === null) {
      failed.current = true;
      dispatch({ type: "failed", message: "Dictation is not available in this browser." });
      return;
    }
    session.current = started;
  }, [release]);

  const toggle = useCallback(() => {
    if (state.phase === "recording") {
      dispatch({ type: "stop" });
      session.current?.stop();
      timer.current = setTimeout(() => {
        // No end came: take what the recogniser had settled, which `abort` cannot hand back, as nothing.
        release();
        dispatch({ type: "failed", message: "Dictation did not finish. Try again." });
      }, STOP_GRACE_MS);
    } else if (!isDictationActive(state)) {
      start();
    }
  }, [state, start, release]);

  const cancel = useCallback(() => {
    release();
    dispatch({ type: "cancel" });
  }, [release]);

  // Leaving the chat, or switching first mate, closes the microphone.
  useEffect(() => {
    return () => {
      release();
      dispatch({ type: "cancel" });
    };
  }, [resetKey, release]);

  return { state, toggle, cancel };
}
