/**
 * The Paseo handle for work that outlives the call it was asked for in: a timer, a queue, a briefing,
 * anything started and not awaited.
 *
 * Paseo (seen on 0.23.3) gives each RPC handler a handle of its own and closes it when the handler returns, after
 * which every call on it throws "Caller-scoped context.paseo cannot be used after its handler
 * returned". The plugin's own handle, `server.paseo`, stays open. A Paseo without one hands every
 * handler the same long-lived handle, so the caller's serves.
 *
 * What a handler awaits stays on the caller's handle, which acts with that account's permissions.
 */
import type { PaseoApi } from "./host-types";

export function lastingPaseo(server: object, caller: PaseoApi): PaseoApi {
  // `server.paseo` is newer than the SDK this plugin is built against.
  return (server as { paseo?: PaseoApi }).paseo ?? caller;
}
