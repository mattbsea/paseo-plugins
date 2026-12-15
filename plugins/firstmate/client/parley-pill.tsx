/**
 * Parley as a pill above the host composer, in the first mate's own agent tab
 * (Paseo's `addComposerPillItem`), so the button is there too when the captain
 * talks to the first mate in a normal Paseo tab. Only while "Use Paseo's
 * composer" is on, and only for the first mate: every other agent's composer
 * gets nothing.
 */
import { useSettings } from "@getpaseo/plugin/client";
import type { PluginComposerPillItemProps } from "@getpaseo/plugin/client";
import { ComposerPill } from "@getpaseo/plugin/client/ui";

import { displaySettings } from "../shared/settings";
import { useFleet } from "./fleet";
import { showsParleyPill } from "./host-composer";
import { useMateSender } from "./mate-send";
import { PARLEY_LABEL, PARLEY_TOOLTIP, sendParley } from "./parley";

export function ParleyPill({ agentId }: PluginComposerPillItemProps) {
  const display = useSettings(displaySettings);
  const fleet = useFleet(display.status === "ready" ? display.values.pollSeconds : 5);
  const { sending, send } = useMateSender(agentId);
  const show = showsParleyPill({
    setting: display.status === "ready" && display.values.usePaseoComposer,
    agentId,
    mateId: fleet.data?.mate?.id ?? null,
  });
  if (!show) return null;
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
