// The page side of the mobile 3D viewer: runs inside the sandboxed frame Paseo renders
// with <HtmlFrame> on iOS, Android and web (scripts/build-vendor.mjs bundles this into
// client/vendor/viewer-frame-html.js, which client/native-viewport.tsx embeds).
//
// Protocol with the host (client/native-viewport.tsx), JSON over window.parent.postMessage:
//   page  -> host: { type: "ready" }                                   once, after the listener is up
//   page  -> host: { type: "chunkAck", loadId, index }                 per acknowledged loadChunk
//   page  -> host: { type: "loaded", loadId, stats }                   after viewer.load resolved
//   page  -> host: { type: "error", loadId?, message }                 load failures and script errors
//   host  -> page: { type: "init", colors, wireframe, grid, box }      create the viewer, apply settings
//   host  -> page: { type: "colors", colors } | { type: "wireframe" | "grid" | "box", enabled }
//   host  -> page: { type: "fit", direction }
//   host  -> page: { type: "loadStart", loadId, format, payload, totalBytes }
//   host  -> page: { type: "loadChunk", loadId, index, data }          data is base64 of the slice
//   host  -> page: { type: "loadEnd", loadId }
//
// Only one load is in flight: a loadStart replaces any earlier one, and chunks or a loadEnd
// carrying a stale loadId are dropped (the host cancels and restarts instead).
//
// If the viewer could not be created (no #root, WebGL refused), init reports the failure;
// later loads then fail at once with that same root cause instead of acking chunks into
// a page that can never draw them.

import type { ModelFormat } from "../shared/formats";
import { decodeBase64 } from "../shared/base64";
import { createViewer, type Viewer, type ViewerColors, type ViewDirection } from "./viewer";
import type { PayloadKind } from "./parse";

const VIEW_DIRECTIONS: readonly string[] = ["iso", "top", "front", "right"];

interface PendingLoad {
  loadId: string;
  format: ModelFormat;
  payload: PayloadKind;
  totalBytes: number;
  chunks: Map<number, Uint8Array>;
  receivedBytes: number;
}

let viewer: Viewer | null = null;
// Why the viewer could not be created. Kept so a load arriving afterwards reports the
// root cause ("WebGL is not available here", ...) instead of a generic "not running".
let initError: string | null = null;
let pending: PendingLoad | null = null;

function post(payload: Record<string, unknown>): void {
  try {
    window.parent.postMessage(payload, "*");
  } catch {
    // The host is mid-teardown; there is nowhere left to report.
  }
}

function fail(message: string, loadId?: string): void {
  post(loadId === undefined ? { type: "error", message } : { type: "error", loadId, message });
}

function ensureViewer(colors: ViewerColors): Viewer | null {
  if (viewer) return viewer;
  const root = document.getElementById("root");
  if (!root) {
    initError = "The viewer page is missing its #root element.";
    fail(initError);
    return null;
  }
  try {
    viewer = createViewer(root, colors);
    // A retry may succeed after an earlier failure; the stale reason must not linger.
    initError = null;
  } catch (error) {
    initError = error instanceof Error ? error.message : String(error);
    fail(initError);
    return null;
  }
  return viewer;
}

/** Applies whichever settings the message carries; the viewer must already exist. */
function applySettings(message: FrameMessage): void {
  if (!viewer) return;
  if (message.colors) viewer.setColors(message.colors);
  if (typeof message.wireframe === "boolean") viewer.setWireframe(message.wireframe);
  if (typeof message.grid === "boolean") viewer.setGrid(message.grid);
  if (typeof message.box === "boolean") viewer.setBoundingBox(message.box);
}

interface FrameMessage {
  type: string;
  colors?: ViewerColors;
  wireframe?: boolean;
  grid?: boolean;
  box?: boolean;
  enabled?: boolean;
  direction?: ViewDirection;
  loadId?: string;
  format?: ModelFormat;
  payload?: PayloadKind;
  totalBytes?: number;
  index?: number;
  data?: string;
}

function startLoad(message: FrameMessage): void {
  if (
    typeof message.loadId !== "string" ||
    typeof message.format !== "string" ||
    typeof message.payload !== "string" ||
    typeof message.totalBytes !== "number" ||
    !Number.isFinite(message.totalBytes) ||
    message.totalBytes < 0
  ) {
    return;
  }
  // Replaces any earlier load: its chunks and acks are now stale and get dropped.
  // Without a viewer nothing can ever be drawn: fail now, with the init's root cause,
  // instead of acking chunks that would stream into a dead page.
  if (!viewer) {
    fail(initError ?? "The viewer is not running.", message.loadId);
    return;
  }
  pending = {
    loadId: message.loadId,
    format: message.format,
    payload: message.payload,
    totalBytes: message.totalBytes,
    chunks: new Map(),
    receivedBytes: 0,
  };
}

function addChunk(message: FrameMessage): void {
  // A page that never got a viewer acks nothing; report the preserved root cause.
  if (!viewer) {
    if (typeof message.loadId === "string") fail(initError ?? "The viewer is not running.", message.loadId);
    return;
  }
  const load = pending;
  // Stale or unknown loadId: the host has moved on (cancelled or replaced this load).
  if (!load || message.loadId !== load.loadId) return;
  if (typeof message.index !== "number" || !Number.isInteger(message.index) || message.index < 0) return;
  if (typeof message.data !== "string") return;
  let bytes: Uint8Array;
  try {
    bytes = decodeBase64(message.data);
  } catch (error) {
    pending = null;
    fail(`Could not decode a model chunk: ${error instanceof Error ? error.message : String(error)}`, load.loadId);
    return;
  }
  const previous = load.chunks.get(message.index);
  if (previous) load.receivedBytes -= previous.length;
  load.chunks.set(message.index, bytes);
  load.receivedBytes += bytes.length;
  post({ type: "chunkAck", loadId: load.loadId, index: message.index });
}

function endLoad(message: FrameMessage): void {
  const load = pending;
  if (!load || message.loadId !== load.loadId) return;
  pending = null;
  if (load.receivedBytes !== load.totalBytes) {
    fail(`The model transfer was incomplete (${load.receivedBytes} of ${load.totalBytes} bytes).`, load.loadId);
    return;
  }
  const indices = [...load.chunks.keys()].sort((a, b) => a - b);
  if (!indices.every((value, position) => value === position)) {
    fail("The model transfer arrived with gaps; reload it.", load.loadId);
    return;
  }
  const bytes = new Uint8Array(load.receivedBytes);
  let offset = 0;
  for (const index of indices) {
    const chunk = load.chunks.get(index);
    if (chunk) bytes.set(chunk, offset);
    offset += chunk?.length ?? 0;
  }
  const active = viewer;
  if (!active) {
    fail(initError ?? "The viewer is not running.", load.loadId);
    return;
  }
  active
    .load(load.format, load.payload, bytes)
    .then(
      (stats) => post({ type: "loaded", loadId: load.loadId, stats }),
      (error: unknown) => fail(error instanceof Error ? error.message : String(error), load.loadId),
    );
}

function handleMessage(event: MessageEvent): void {
  const message: unknown = event.data;
  if (typeof message !== "object" || message === null) return;
  const candidate = message as FrameMessage;
  if (typeof candidate.type !== "string") return;
  switch (candidate.type) {
    case "init": {
      if (!candidate.colors) return;
      const active = ensureViewer(candidate.colors);
      if (active) applySettings(candidate);
      break;
    }
    case "colors":
      if (candidate.colors) viewer?.setColors(candidate.colors);
      break;
    case "wireframe":
      viewer?.setWireframe(candidate.enabled === true);
      break;
    case "grid":
      viewer?.setGrid(candidate.enabled === true);
      break;
    case "box":
      viewer?.setBoundingBox(candidate.enabled === true);
      break;
    case "fit":
      if (typeof candidate.direction === "string" && VIEW_DIRECTIONS.includes(candidate.direction)) {
        viewer?.fit(candidate.direction);
      }
      break;
    case "loadStart":
      startLoad(candidate);
      break;
    case "loadChunk":
      addChunk(candidate);
      break;
    case "loadEnd":
      endLoad(candidate);
      break;
  }
}

// Register before announcing readiness, so no host message can slip through unhandled.
window.addEventListener("message", handleMessage);
window.onerror = (event) => {
  const detail =
    typeof event === "string"
      ? event
      : event instanceof ErrorEvent && event.message
        ? event.message
        : "A script error broke the 3D viewer.";
  fail(detail);
  return true;
};
window.addEventListener("unhandledrejection", (event) => {
  const reason = (event as PromiseRejectionEvent).reason;
  fail(reason instanceof Error ? reason.message : String(reason ?? "An error broke the 3D viewer."));
});
window.parent.postMessage({ type: "ready" }, "*");
