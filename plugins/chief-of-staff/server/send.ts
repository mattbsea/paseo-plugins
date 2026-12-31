/**
 * Delivers messages to the Chief of Staff agent with steer semantics so an
 * answer from the Decision Inbox joins an in-flight turn instead of
 * interrupting it.
 */
import type { PaseoApi } from "./host-types";

export async function sendWithoutInterrupting(
  paseo: PaseoApi,
  agentId: string,
  text: string,
): Promise<void> {
  await paseo.agents.ref(agentId).send(text, { activeTurnBehavior: "steer" });
}
