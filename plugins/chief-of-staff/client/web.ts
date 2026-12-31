/**
 * Every browser-only global access in this plugin lives here, gated on
 * `Platform.OS === "web"`, with safe no-ops on native platforms.
 */
import { Platform } from "react-native";

interface WebGlobals {
  document?: {
    activeElement?: unknown;
    addEventListener?: (type: string, listener: (event: unknown) => void) => void;
    removeEventListener?: (type: string, listener: (event: unknown) => void) => void;
    body?: { style?: Record<string, string> };
  };
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

/** Follows pointer drags across sibling panes on web; native uses PanResponder alone. */
export function trackPointerOnDocument(
  onMove: (clientX: number) => void,
  onEnd: () => void,
): () => void {
  if (Platform.OS !== "web") return () => {};

  const web = globalThis as WebGlobals;
  const doc = web.document;
  if (doc === undefined || typeof doc.addEventListener !== "function" || typeof doc.removeEventListener !== "function") {
    return () => {};
  }
  const move = (event: unknown) => {
    const clientX = typeof event === "object" && event !== null ? Reflect.get(event, "clientX") : null;
    if (typeof clientX === "number") onMove(clientX);
  };
  const bodyStyle = doc.body?.style;
  const previous = {
    userSelect: bodyStyle?.userSelect ?? "",
    webkitUserSelect: bodyStyle?.webkitUserSelect ?? "",
    cursor: bodyStyle?.cursor ?? "",
  };
  if (bodyStyle !== undefined) {
    bodyStyle.userSelect = "none";
    bodyStyle.webkitUserSelect = "none";
    bodyStyle.cursor = "col-resize";
  }
  let done = false;
  const end = () => {
    if (done) return;
    done = true;
    if (bodyStyle !== undefined) {
      bodyStyle.userSelect = previous.userSelect;
      bodyStyle.webkitUserSelect = previous.webkitUserSelect;
      bodyStyle.cursor = previous.cursor;
    }
    doc.removeEventListener?.("pointermove", move);
    doc.removeEventListener?.("pointerup", end);
    doc.removeEventListener?.("pointercancel", end);
    web.removeEventListener?.("blur", end);
    onEnd();
  };
  doc.addEventListener("pointermove", move);
  doc.addEventListener("pointerup", end);
  doc.addEventListener("pointercancel", end);
  web.addEventListener?.("blur", end);
  return end;
}

function isEditableElement(node: unknown): boolean {
  if (node === null || typeof node !== "object") return false;
  const tag = Reflect.get(node, "tagName");
  if (typeof tag === "string") {
    const upper = tag.toUpperCase();
    if (upper === "INPUT" || upper === "TEXTAREA" || upper === "SELECT") return true;
  }
  return Reflect.get(node, "isContentEditable") === true;
}

export interface InboxShortcutKey {
  readonly key: string;
  readonly shiftKey: boolean;
}

/**
 * Listens for Decision Inbox keyboard shortcuts on web when no form control
 * is focused. Returns a no-op unsubscribe on native platforms.
 */
export function subscribeInboxShortcuts(onKey: (event: InboxShortcutKey) => boolean): () => void {
  if (Platform.OS !== "web") return () => {};
  const web = globalThis as WebGlobals;
  const doc = web.document;
  if (doc === undefined || typeof doc.addEventListener !== "function" || typeof doc.removeEventListener !== "function") {
    return () => {};
  }
  const listener = (raw: unknown) => {
    if (raw === null || typeof raw !== "object") return;
    if (Reflect.get(raw, "metaKey") === true) return;
    if (Reflect.get(raw, "ctrlKey") === true) return;
    if (Reflect.get(raw, "altKey") === true) return;
    if (Reflect.get(raw, "isComposing") === true) return;
    if (Reflect.get(raw, "keyCode") === 229) return;
    const target = Reflect.get(raw, "target");
    if (isEditableElement(target) || isEditableElement(doc.activeElement)) return;
    const key = Reflect.get(raw, "key");
    if (typeof key !== "string") return;
    const shiftKey = Reflect.get(raw, "shiftKey") === true;
    const handled = onKey({ key, shiftKey });
    if (handled) {
      const preventDefault = Reflect.get(raw, "preventDefault");
      if (typeof preventDefault === "function") (preventDefault as () => void).call(raw);
    }
  };
  doc.addEventListener("keydown", listener);
  return () => {
    doc.removeEventListener?.("keydown", listener);
  };
}
