/**
 * How tall Paseo's composer is inside an embedded `AgentChat`, so the Add a task slot can be
 * that tall and no more.
 *
 * Paseo gives a plugin no height for its composer. On a phone or tablet a view's ref is a
 * DOM-like node (React Native 0.82+), so the composer is found in the chat's own view tree: the
 * last text input, then up through every view around it that is shorter than the chat. That
 * depends on no name of Paseo's views, only on the composer sitting under a transcript that takes
 * the rest. Where any of it is missing the answer is null, and the slot keeps its fixed height.
 */
import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Platform } from "react-native";

/** The parts of a view's ref used here. */
export interface HostNode {
  readonly tagName?: string;
  readonly children?: ArrayLike<HostNode>;
  readonly parentElement?: HostNode | null;
  getBoundingClientRect?(): { top: number; bottom: number; height: number };
}

export interface ComposerMeasure {
  /** The composer and what Paseo puts around it: its padding, attachments, queued messages. */
  block: number;
  /** From the composer's top to the chat's bottom: the block, and how far it is lifted. */
  raised: number;
}

/** Paseo lifts its composer by less than the keyboard's height, by 18 pt at most. */
const LIFT_SHORTFALL = 18;
const POLL_TYPING_MS = 100;
const POLL_RESTING_MS = 300;
/** How long the last height is held while one chat gives way to the next. */
const HOLD_MS = 2000;

/** The composer follows the transcript, so its input is the last one. */
export function findComposerInput(node: HostNode): HostNode | null {
  const children = node.children;
  for (let index = (children?.length ?? 0) - 1; index >= 0; index -= 1) {
    const child = children![index]!;
    if (child.tagName?.includes("TextInput")) return child;
    const found = findComposerInput(child);
    if (found !== null) return found;
  }
  return null;
}

export function measureComposer(chat: HostNode): ComposerMeasure | null {
  const input = findComposerInput(chat);
  const whole = chat.getBoundingClientRect?.();
  let rect = input?.getBoundingClientRect?.();
  if (!input || !whole || !rect) return null;
  let block = input;
  for (;;) {
    const parent: HostNode | null | undefined = block.parentElement;
    const outer = parent?.getBoundingClientRect?.();
    if (!parent || !outer || outer.height > whole.height - 1) break;
    block = parent;
    rect = outer;
  }
  if (!(rect.height > 0)) return null;
  return { block: rect.height, raised: whole.bottom - rect.top };
}

/**
 * The slot's height: down to the window's bottom, from the composer's top. `raised` is where the
 * composer is; with a keyboard up, `keyboard` says where it is going before Paseo has moved it.
 */
export function composerSlotHeight(measure: ComposerMeasure, keyboard: number): number {
  const coming = keyboard > 0 ? keyboard + measure.block - LIFT_SHORTFALL : measure.block;
  return Math.ceil(Math.max(measure.raised, coming));
}

/**
 * The composer in `chat`, read again as it grows and shrinks: nothing tells a plugin when a line
 * or an attachment is added, so it is polled. Always null on the web.
 */
export function useComposerMeasure(chat: RefObject<unknown>, keyboard: number): ComposerMeasure | null {
  const [measure, setMeasure] = useState<ComposerMeasure | null>(null);
  const missedSince = useRef<number | null>(null);

  useLayoutEffect(() => {
    if (Platform.OS === "web") return;
    const read = () => {
      const node = chat.current as HostNode | null;
      const next = node === null ? null : measureComposer(node);
      if (next === null) {
        missedSince.current ??= Date.now();
        if (Date.now() - missedSince.current >= HOLD_MS) setMeasure(null);
        return;
      }
      missedSince.current = null;
      setMeasure((current) =>
        current !== null && current.block === next.block && current.raised === next.raised ? current : next,
      );
    };
    read();
    const timer = setInterval(read, keyboard > 0 ? POLL_TYPING_MS : POLL_RESTING_MS);
    return () => clearInterval(timer);
  }, [chat, keyboard]);

  return measure;
}
