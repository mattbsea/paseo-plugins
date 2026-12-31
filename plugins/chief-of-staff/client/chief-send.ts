import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/react-native";
import { useSyncExternalStore } from "react";

import { askChief, askChiefCommand, type ChiefCommand } from "../shared/chief";
import { errorText } from "./format";

export interface SendGate {
  busy(): boolean;
  subscribe(listener: () => void): () => void;
  run<T>(task: () => Promise<T>): Promise<T> | null;
}

function createSendGate(): SendGate {
  let running = false;
  const listeners = new Set<() => void>();
  function set(next: boolean): void {
    running = next;
    listeners.forEach((listener) => listener());
  }
  return {
    busy: () => running,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    run<T>(task: () => Promise<T>): Promise<T> | null {
      if (running) return null;
      set(true);
      let started: Promise<T>;
      try {
        started = task();
      } catch (error) {
        started = Promise.reject(error);
      }
      return started.finally(() => set(false));
    },
  };
}

const gates = new Map<string, SendGate>();

function gateFor(agentId: string): SendGate {
  let gate = gates.get(agentId);
  if (gate === undefined) {
    gate = createSendGate();
    gates.set(agentId, gate);
  }
  return gate;
}

export function useChiefSender(agentId: string) {
  const ask = useRpc(askChief);
  const askCommand = useRpc(askChiefCommand);
  const toast = useToast();
  const gate = gateFor(agentId);
  const sending = useSyncExternalStore(gate.subscribe, gate.busy);

  function deliver(task: () => Promise<unknown>, onSuccess?: () => void): boolean {
    const started = gate.run(task);
    if (started === null) return false;
    started.then(
      () => onSuccess?.(),
      (caught: unknown) => {
        toast.error(errorText(caught));
      },
    );
    return true;
  }

  return {
    sending,
    send: (text: string, onSuccess?: () => void) => deliver(() => ask({ text }), onSuccess),
    command: (command: ChiefCommand, args = "") => deliver(() => askCommand({ command, args })),
  };
}
