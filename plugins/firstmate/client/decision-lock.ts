/**
 * One press per decision: once an option of a decision has been pressed, all of its
 * options stay shut until the decision itself changes. The send resolving is not
 * enough — the old options stay on screen until the agent rewrites them.
 *
 * In module scope, not component state, so leaving the task or card and coming
 * back finds it still shut, and checked synchronously, so two presses before a
 * re-render send once.
 */
import { useEffect, useSyncExternalStore } from "react";

export interface SentDecision {
  /** What was asked, as `decisionSignature` has it. */
  signature: string;
  /** The option pressed. */
  label: string;
  phase: "sending" | "sent";
}

export interface DecisionTicket {
  /** The send went through: the options stay shut. */
  sent(): void;
  /** It did not: the options open again. */
  failed(): void;
}

export interface DecisionLocks {
  get(key: string): SentDecision | null;
  subscribe(listener: () => void): () => void;
  /** Shuts the decision and returns how to settle it; null when it is already shut. */
  begin(key: string, signature: string, label: string): DecisionTicket | null;
  /** The decision as it now reads; a different one forgets the press. */
  observe(key: string, signature: string): void;
  /** Opens it again: the captain's own choice, for an agent that never changes what it asks. */
  release(key: string): void;
}

export function createDecisionLocks(): DecisionLocks {
  const entries = new Map<string, SentDecision>();
  const listeners = new Set<() => void>();
  function put(key: string, entry: SentDecision | null): void {
    if (entry === null) entries.delete(key);
    else entries.set(key, entry);
    listeners.forEach((listener) => listener());
  }
  return {
    get: (key) => entries.get(key) ?? null,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    begin(key, signature, label) {
      if (entries.get(key)?.signature === signature) return null;
      const entry: SentDecision = { signature, label, phase: "sending" };
      put(key, entry);
      // A later press on a newer decision is not this send's to settle.
      return {
        sent: () => {
          if (entries.get(key) === entry) put(key, { ...entry, phase: "sent" });
        },
        failed: () => {
          if (entries.get(key) === entry) put(key, null);
        },
      };
    },
    observe(key, signature) {
      const entry = entries.get(key);
      if (entry !== undefined && entry.signature !== signature) put(key, null);
    },
    release(key) {
      if (entries.has(key)) put(key, null);
    },
  };
}

export const decisionLocks = createDecisionLocks();

export function decisionSignature(parts: {
  state: string | null;
  hold: string | null;
  actions: readonly { label: string; prompt: string }[];
}): string {
  return JSON.stringify([parts.state, parts.hold, parts.actions.map((action) => [action.label, action.prompt])]);
}

/**
 * The press standing against this decision, or null when its options are open.
 * `signature` is null while the decision has not been read, which neither shuts
 * the options nor forgets a press; nor does a reading that may be stale (`fresh`
 * false) forget one.
 */
export function useDecisionLock(key: string, signature: string | null, fresh = true): SentDecision | null {
  const read = () => decisionLocks.get(key);
  const entry = useSyncExternalStore(decisionLocks.subscribe, read, read);
  useEffect(() => {
    if (signature !== null && fresh) decisionLocks.observe(key, signature);
  }, [key, signature, fresh]);
  return entry !== null && entry.signature === signature ? entry : null;
}
