/**
 * Parley as a pill above the host composer, in the first mate's own agent tab
 * (Paseo's `addComposerPillItem`), so the button is there too when the captain
 * talks to the first mate in a normal Paseo tab. Only while "Use Paseo's
 * composer" is on, and only for the first mate: every other agent's composer
 * gets nothing.
 *
 * The pill is mounted for every visible agent tab, so each layer does only what
 * the next one needs: the outer reads the setting and nothing else (off: null,
 * no polling, no sender); the middle asks the fleet which agent is the first
 * mate; only the first mate's tab reaches the button, which holds the sender.
 * (Paseo's `AgentChat` embed draws no composer pills at all — see
 * `docs/firstmate-voice-feasibility.md` — so the pill never doubles our own row.)
 */
import { useSettings } from "@getpaseo/plugin/client";
import type { PluginComposerPillItemProps } from "@getpaseo/plugin/client";
import { ComposerPill } from "@getpaseo/plugin/client/ui";

import { displaySettings } from "../shared/settings";
import { useFleet } from "./fleet";
import { showsParleyPill } from "./host-composer";
import { useMateSender } from "./mate-send";
import { PARLEY_LABEL, PARLEY_TOOLTIP, sendParley } from "./parley";

/** Whether this host exports `ComposerPill`, which the pill is drawn with; an older Paseo gives `undefined`. */
export const hostHasComposerPill = typeof ComposerPill === "function" || typeof ComposerPill === "object";

export function ParleyPill({ agentId }: PluginComposerPillItemProps) {
  const display = useSettings(displaySettings);
  if (display.status !== "ready" || !display.values.usePaseoComposer) return null;
  return <ParleyPillForMate agentId={agentId} pollSeconds={display.values.pollSeconds} />;
}

export function ParleyPillForMate({ agentId, pollSeconds }: { agentId: string; pollSeconds: number }) {
  const fleet = useFleet(pollSeconds);
  if (!showsParleyPill({ setting: true, agentId, mateId: fleet.data?.mate?.id ?? null })) return null;
  return <ParleyPillButton agentId={agentId} />;
}

export function ParleyPillButton({ agentId }: { agentId: string }) {
  const { sending, send } = useMateSender(agentId);
  return (
    <ComposerPill
      icon="MessageCircleQuestion"
      label={PARLEY_LABEL}
      title={PARLEY_TOOLTIP}
      disabled={sending}
      onPress={() => {
        sendParley(send);
      }}
    />
  );
}
