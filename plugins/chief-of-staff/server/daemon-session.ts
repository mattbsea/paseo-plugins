/**
 * Sends a session message over the plugin subprocess IPC channel for actions
 * not yet exposed on the plugin SDK (clearing an agent's attention badge).
 */
import { randomUUID } from "node:crypto";

const DEFAULT_TIMEOUT_MS = 10_000;

interface Frame {
  type?: unknown;
  isBinary?: unknown;
  data?: unknown;
}

interface SessionResponse {
  type?: unknown;
  message?: { type?: unknown; payload?: { requestId?: unknown } };
}

export function sendSessionRequest(
  message: { type: string } & Record<string, unknown>,
  responseType: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Record<string, unknown>> {
  const send = process.send?.bind(process);
  if (send === undefined) {
    return Promise.reject(new Error("This process has no channel to the daemon; it is not running as a Paseo plugin."));
  }
  const requestId = `chief-of-staff-${randomUUID()}`;

  return new Promise((resolve, reject) => {
    function finish(): void {
      clearTimeout(timer);
      process.off("message", listen);
    }
    function listen(raw: unknown): void {
      const frame = raw as Frame | null;
      if (frame === null || typeof frame !== "object") return;
      if (frame.type !== "paseo_frame" || frame.isBinary !== false || typeof frame.data !== "string") return;
      let parsed: SessionResponse;
      try {
        parsed = JSON.parse(frame.data) as SessionResponse;
      } catch {
        return;
      }
      if (parsed.type !== "session" || parsed.message?.type !== responseType) return;
      if (parsed.message.payload?.requestId !== requestId) return;
      finish();
      resolve(parsed.message.payload as Record<string, unknown>);
    }
    const timer = setTimeout(() => {
      finish();
      reject(new Error(`The daemon did not answer ${message.type} within ${timeoutMs / 1000} seconds.`));
    }, timeoutMs);

    process.on("message", listen);
    try {
      send({
        type: "paseo_frame",
        isBinary: false,
        data: JSON.stringify({ type: "session", message: { ...message, requestId } }),
      });
    } catch (error) {
      finish();
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}
