// Watches an idle backend for turns Cheapskate did not start, such as a message sent straight to
// the backend, so they can be shown in the visible chat.
import type { PaseoApi } from "./backend.ts";

type AgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;
type Listener = Parameters<AgentHandle["timeline"]["subscribe"]>[0];
type Update = Parameters<Listener>[0];
export type BackendItem = Extract<Update["event"], { type: "timeline" }>["item"];

export type BackendTimeline = {
  subscribe(listener: Listener): (() => void) & { ready: Promise<unknown> };
};

/** A backend turn in progress, replayable from its `turn_started`. */
export type BackendWake = { timeline: BackendTimeline; incoming: BackendItem[] };

export type BackendWatcher = {
  workerId: string;
  /** Delivers a turn that started while the session was still busy. */
  resume(): void;
  release(): void;
};

/** Paseo records messages from agents, schedules and change requests as tool rows, not user messages. */
export function isDeliveredMessage(item: BackendItem): item is Extract<BackendItem, { type: "tool_call" }> {
  return item.type === "tool_call" && /^paseo-(?:agent-message|system|change-request):/.test(item.callId);
}

export function watchBackend(agent: AgentHandle, { idle, wake, lost }: {
  idle(): boolean;
  wake(turn: BackendWake): void;
  lost(): void;
}): BackendWatcher {
  // Paseo records the prompt before it announces the turn, so hold it until then.
  let pending: { item: BackendItem; turnId?: string }[] = [];
  let turn: { buffer: Update[]; listener?: Listener; incoming: BackendItem[]; delivered: boolean; closed: boolean } | undefined;
  let released = false;

  function deliver() {
    const current = turn;
    if (released || !current || current.delivered || !idle()) return;
    current.delivered = true;
    wake({
      incoming: current.incoming,
      timeline: {
        subscribe(listener) {
          // Wait one microtask so the caller holds `detach` before buffered events replay.
          // Live events arriving in the meantime stay in `current.buffer` in order.
          const detach = () => {
            if (current.closed) return;
            current.closed = true;
            current.listener = undefined;
            const rest = current.buffer.splice(0);
            if (turn === current) turn = undefined;
            for (const update of rest) onUpdate(update);
          };
          const ready = Promise.resolve().then(() => {
            while (!current.closed && current.buffer.length) listener(current.buffer.shift()!);
            if (!current.closed) current.listener = listener;
          });
          return Object.assign(detach, { ready });
        },
      },
    });
  }

  const release = () => {
    if (released) return;
    released = true;
    if (turn) {
      turn.closed = true;
      turn.listener = undefined;
    }
    turn = undefined;
    pending = [];
    unsubscribe();
  };

  function onUpdate(update: Update) {
    if (released) return;
    const { event } = update;
    if (turn) {
      if (turn.listener) turn.listener(update);
      else turn.buffer.push(update);
      return;
    }
    switch (event.type) {
      case "error":
        release();
        lost();
        break;
      case "timeline":
        if (event.item.type === "user_message" || isDeliveredMessage(event.item)) {
          pending = [...pending.slice(-19), { item: event.item, turnId: event.turnId }];
        }
        break;
      case "turn_started": {
        const incoming = pending
          .filter(({ turnId }) => !turnId || !event.turnId || turnId === event.turnId)
          .map(({ item }) => item);
        pending = [];
        turn = { buffer: [update], incoming, delivered: false, closed: false };
        deliver();
        break;
      }
      case "turn_completed":
      case "turn_canceled":
      case "turn_failed":
        pending = [];
        break;
    }
  }

  const unsubscribe = agent.timeline.subscribe(onUpdate);
  void unsubscribe.ready?.catch(() => {});

  return { workerId: agent.id, resume: deliver, release };
}
