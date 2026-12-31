// Native (iOS/Android) 3D viewport. The desktop/web path draws WebGL in-process
// (client/web.ts); native clients instead embed the same engine in a sandboxed
// <HtmlFrame> page (engine/frame.ts, bundled into client/vendor/viewer-frame-html.js)
// and drive it over postMessage. Model bytes stream from the daemon RPCs in acked
// base64 sub-chunks, so a large CAD payload never travels in one message or sits
// whole in one JS allocation.
import { type PluginHostProps, useRpc } from "@getpaseo/plugin/client";
import { type HtmlFrameErrorEvent, type HtmlFrameHandle, HtmlFrame } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { modelChunkRpc, openModelRpc, type OpenedModel } from "../shared/rpc";
import { sliceBase64 } from "../shared/stream";
import { viewerFrameHtml } from "./vendor/viewer-frame-html";
import { DimensionsReadout, ToolButton, type Styles } from "./model-view";
import type { ModelStats, ViewDirection, ViewerColors } from "./vendor/viewer-engine";

/** How long one chunkAck may take before the transfer counts as dead. */
const ACK_TIMEOUT_MS = 30_000;

/** Distinct per stream, so late messages from a cancelled load are ignored. */
let streamSequence = 0;

interface NativeViewportProps {
  workspaceId: string;
  path: string;
  /** Bumped by the owner on reload or on-disk change; restarts the transfer. */
  revision: number;
  /** True for CAD files, whose tessellation runs on the daemon before transfer. */
  cad: boolean;
  theme: PluginHostProps["theme"];
  styles: Styles;
  /** Reports the daemon's open result so the header can show file size and tessellation time. */
  onOpened?(info: OpenedModel): void;
}

export function NativeViewport({ workspaceId, path, revision, cad, theme, styles, onOpened }: NativeViewportProps) {
  const frameRef = useRef<HtmlFrameHandle>(null);
  const openModel = useRpc(openModelRpc);
  const modelChunk = useRpc(modelChunkRpc);

  const [handshake, setHandshake] = useState(0);
  const ready = handshake > 0;
  const [wireframe, setWireframe] = useState(false);
  const [grid, setGrid] = useState(true);
  const [box, setBox] = useState(false);
  const [stats, setStats] = useState<ModelStats | null>(null);
  const [opened, setOpened] = useState<OpenedModel | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [frameProblem, setFrameProblem] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [building, setBuilding] = useState(false);

  // The stream in flight, for filtering messages; null between streams.
  const loadRef = useRef<{ loadId: string } | null>(null);
  // chunkAck waiters keyed "loadId:index". The message handler resolves them with the
  // frame's verdict; a frame error resolves them with its root-cause message so the
  // stream aborts at once; cleanup cancels them.
  const ackWaiters = useRef(new Map<string, (outcome: { received: boolean; message?: string }) => void>());

  const colors = useMemo<ViewerColors>(
    () => ({
      background: theme.colors.surface0,
      grid: theme.colors.border,
      gridMajor: theme.colors.foregroundMuted,
      model: theme.colors.foregroundMuted,
      boundingBox: theme.colors.accent,
    }),
    [theme],
  );

  const handleMessage = useCallback((message: unknown) => {
    if (typeof message !== "object" || message === null) return;
    const msg = message as { type?: unknown; loadId?: unknown; index?: unknown; stats?: unknown; message?: unknown };
    switch (msg.type) {
      case "ready":
        // A counter, not a flag: iOS WKWebView can reload the frame under a mounted
        // panel, and every fresh page re-announces itself. Effects keyed on the
        // counter re-run (init re-sent, stream restarted) against the new page.
        setHandshake((value) => value + 1);
        break;
      case "chunkAck": {
        if (typeof msg.loadId !== "string" || typeof msg.index !== "number") return;
        const key = `${msg.loadId}:${msg.index}`;
        const waiter = ackWaiters.current.get(key);
        if (waiter) {
          ackWaiters.current.delete(key);
          waiter({ received: true });
        }
        break;
      }
      case "loaded": {
        const current = loadRef.current;
        // A late message from a cancelled or replaced load: ignore it.
        if (!current || msg.loadId !== current.loadId) return;
        const measured = asStats(msg.stats);
        if (measured) setStats(measured);
        else setError("The 3D viewer returned unreadable measurements.");
        setLoading(false);
        setBuilding(false);
        break;
      }
      case "error": {
        const current = loadRef.current;
        // Frame-level errors carry no loadId; load errors only matter for the current load.
        if (msg.loadId !== undefined && (!current || msg.loadId !== current.loadId)) return;
        const message = typeof msg.message === "string" && msg.message ? msg.message : "The 3D viewer failed.";
        setError(message);
        setLoading(false);
        setBuilding(false);
        // Abort the stream now with this root cause, instead of letting it hang until
        // the ack timeout and report a generic "stopped acknowledging" on top of it.
        for (const waiter of ackWaiters.current.values()) waiter({ received: false, message });
        ackWaiters.current.clear();
        break;
      }
    }
  }, []);

  const handleFrameError = useCallback((event: HtmlFrameErrorEvent) => {
    // The page itself is broken (script, load, CSP, ...); the transfer cannot recover.
    const message = `The 3D frame hit a ${event.type} error: ${event.message}`;
    setFrameProblem(message);
    setLoading(false);
    setBuilding(false);
    // Cancel any stream in flight with the root cause, not with a generic timeout.
    for (const waiter of ackWaiters.current.values()) waiter({ received: false, message });
    ackWaiters.current.clear();
  }, []);

  // One stream per (handshake, path, revision): open on the daemon, then push the payload
  // in acked sub-chunks. Cleanup cancels the stream when the target changes, the frame
  // re-handshakes, or the panel unmounts.
  useEffect(() => {
    if (handshake === 0) return;
    let cancelled = false;
    const loadId = `stream-${++streamSequence}`;
    loadRef.current = { loadId };
    setStats(null);
    setOpened(null);
    setError(null);
    setFrameProblem(null);
    setBuilding(false);
    setLoading(true);

    const post = (payload: Record<string, unknown>) => frameRef.current?.postMessage(payload);
    const waitForAck = (waitLoadId: string, index: number) =>
      new Promise<{ received: boolean; message?: string }>((resolve) => {
        const key = `${waitLoadId}:${index}`;
        const timer = setTimeout(() => {
          ackWaiters.current.delete(key);
          resolve({ received: false });
        }, ACK_TIMEOUT_MS);
        ackWaiters.current.set(key, (outcome) => {
          clearTimeout(timer);
          resolve(outcome);
        });
      });

    void (async () => {
      try {
        const info = await openModel({ workspaceId, path, includePayload: true });
        if (cancelled) return;
        setOpened(info);
        onOpened?.(info);
        post({ type: "loadStart", loadId, format: info.format, payload: info.payload, totalBytes: info.payloadBytes });
        // Sub-chunk indices run across daemon chunks: the frame concatenates by index.
        let subIndex = 0;
        for (let index = 0; index < info.chunkCount; index++) {
          const { data } = await modelChunk({ token: info.token, index });
          if (cancelled) return;
          for (const slice of sliceBase64(data)) {
            post({ type: "loadChunk", loadId, index: subIndex, data: slice });
            const outcome = await waitForAck(loadId, subIndex);
            if (cancelled) return;
            if (!outcome.received) {
              throw new Error(outcome.message ?? "The 3D viewer stopped acknowledging the model transfer. Reload it.");
            }
            subIndex += 1;
          }
        }
        if (cancelled) return;
        setBuilding(true);
        post({ type: "loadEnd", loadId });
      } catch (streamError) {
        if (!cancelled) {
          setError(streamError instanceof Error ? streamError.message : String(streamError));
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
      loadRef.current = null;
      for (const waiter of ackWaiters.current.values()) waiter({ received: false });
      ackWaiters.current.clear();
    };
    // onOpened is a stable state setter from the owner; not a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handshake, workspaceId, path, revision]);

  // Handshake: the page posts "ready" once its message listener is registered. init
  // carries the first settings; later changes go through the targeted messages below.
  // Keyed on the handshake counter so a WKWebView reload re-sends init to the fresh page.
  useEffect(() => {
    if (handshake === 0) return;
    frameRef.current?.postMessage({ type: "init", colors, wireframe, grid, box });
    // Keyed on handshake alone on purpose: the values above are the ones at this handshake.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handshake]);

  useEffect(() => {
    if (ready) frameRef.current?.postMessage({ type: "colors", colors });
  }, [colors, ready]);
  useEffect(() => {
    if (ready) frameRef.current?.postMessage({ type: "wireframe", enabled: wireframe });
  }, [wireframe, ready]);
  useEffect(() => {
    if (ready) frameRef.current?.postMessage({ type: "grid", enabled: grid });
  }, [grid, ready]);
  useEffect(() => {
    if (ready) frameRef.current?.postMessage({ type: "box", enabled: box });
  }, [box, ready]);

  const fit = (direction: ViewDirection) => {
    if (ready) frameRef.current?.postMessage({ type: "fit", direction });
  };

  // A broken page is the root cause; keep it ahead of the transfer errors it triggers.
  const problem = frameProblem ?? error;

  return (
    <View style={styles.viewerColumn}>
      <View style={styles.toolbar}>
        <ToolButton label="Fit" onPress={() => fit("iso")} styles={styles} />
        <ToolButton label="Top" onPress={() => fit("top")} styles={styles} />
        <ToolButton label="Front" onPress={() => fit("front")} styles={styles} />
        <ToolButton label="Right" onPress={() => fit("right")} styles={styles} />
        <View style={styles.toolbarGap} />
        <ToolButton
          label={wireframe ? "Wireframe" : "Shaded"}
          active={wireframe}
          onPress={() => setWireframe(!wireframe)}
          styles={styles}
        />
        <ToolButton label="Grid" active={grid} onPress={() => setGrid(!grid)} styles={styles} />
        <ToolButton label="Box" active={box} onPress={() => setBox(!box)} styles={styles} />
      </View>
      <View style={styles.viewport}>
        <HtmlFrame
          ref={frameRef}
          html={viewerFrameHtml}
          fill
          autoHeight={false}
          scrollEnabled={false}
          onMessage={handleMessage}
          onError={handleFrameError}
          testID="viewer-3d-frame"
        />
        {loading || problem ? (
          <View style={styles.overlay} pointerEvents="none">
            {problem ? (
              <Text style={styles.danger}>{problem}</Text>
            ) : (
              <>
                <ActivityIndicator color={theme.colors.foregroundMuted} />
                <Text style={styles.muted}>
                  {building ? "Building the scene…" : cad ? "Tessellating on the daemon…" : "Loading…"}
                </Text>
              </>
            )}
          </View>
        ) : null}
      </View>
      {stats ? (
        <DimensionsReadout
          dimensions={stats.dimensions}
          triangles={stats.triangles}
          conversionMs={opened?.conversionMs ?? null}
          styles={styles}
        />
      ) : null}
    </View>
  );
}

/** Validates the stats the frame posts back, which cross a process boundary. */
function asStats(value: unknown): ModelStats | null {
  if (typeof value !== "object" || value === null) return null;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.dimensions !== "object" || candidate.dimensions === null) return null;
  const { x, y, z } = candidate.dimensions as Record<string, unknown>;
  if (typeof x !== "number" || typeof y !== "number" || typeof z !== "number") return null;
  if (typeof candidate.triangles !== "number" || typeof candidate.meshes !== "number") return null;
  return { dimensions: { x, y, z }, triangles: candidate.triangles, meshes: candidate.meshes };
}
