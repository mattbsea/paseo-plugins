/**
 * When the first mate's conversation is Paseo's own (`AgentChat`, with the host's
 * composer: mic, voice mode, attachments, slash commands) instead of this
 * plugin's chat. Off by default; and never on a Paseo that does not export the
 * component, where the plugin's chat stays.
 */

/** Whether the chat pane shows the host's conversation: the captain's setting, and the host having it. */
export function usesHostChat(setting: boolean, hostHasAgentChat: boolean): boolean {
  return setting && hostHasAgentChat;
}

/**
 * Whether the Parley pill belongs in the composer of this agent's tab: only
 * the first mate's own, and only while the captain has chosen the host's composer.
 */
export function showsParleyPill(input: { setting: boolean; agentId: string; mateId: string | null }): boolean {
  return input.setting && input.mateId !== null && input.agentId === input.mateId;
}
