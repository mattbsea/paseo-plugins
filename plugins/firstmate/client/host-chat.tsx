/**
 * The first mate's conversation as Paseo draws it: the host's `AgentChat`, with
 * its message list and its composer — the mic, voice mode, attachments,
 * slash commands and @files that Paseo's own agent tab has, on every platform
 * the host supports them on (expected on iOS, not yet tried). The plugin adds only what
 * sits above it: Bearings, Ahoy, Parley and the first mate's controls.
 * Chosen in the settings (`usePaseoComposer`); `MateChat` is the default.
 */
import type { PluginTheme } from "@getpaseo/plugin";
import { AgentChat } from "@getpaseo/plugin/client/ui";
import { useRef } from "react";
import { View } from "react-native";

import type { AgentSummary } from "../shared/fleet";
import { useKeyboardOverlap } from "./keyboard";
import { MateControls } from "./mate-controls";
import { useMateSender } from "./mate-send";
import { PARLEY_LABEL, PARLEY_TOOLTIP, sendParley } from "./parley";
import { useAgentTimeline } from "./use-timeline";
import { IconButton } from "./ui";

/** Whether this host exports the component; an older Paseo gives `undefined` and the plugin's chat is used. */
export const hostHasAgentChat = typeof AgentChat === "function" || typeof AgentChat === "object";

export function HostMateChat({
  mate,
  theme,
  compact,
  onChanged,
}: {
  mate: AgentSummary;
  theme: PluginTheme;
  compact: boolean;
  onChanged: () => void;
}) {
  const { sending, send, command } = useMateSender(mate.id);
  const timeline = useAgentTimeline(mate.id, `${mate.updatedAt}:${mate.pendingPermissions}`);
  /**
   * A plugin surface is not resized for the on-screen keyboard (see `./keyboard`), and the host's embedded
   * composer sits in its own view, so on iOS it would end up under the keyboard: pad the pane by the overlap.
   * Zero on the web renderer and wherever the window itself shrinks.
   */
  const pane = useRef<View>(null);
  const keyboard = useKeyboardOverlap(pane);
  const status = timeline.agent?.status ?? mate.status;
  const usage = timeline.agent?.lastUsage;
  return (
    <View ref={pane} style={{ flex: 1, minHeight: 0, paddingBottom: keyboard }}>
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 6,
          padding: compact ? 8 : 10,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        }}
      >
        <IconButton icon="Compass" label="Bearings" showLabel theme={theme} disabled={sending} onPress={() => command("bearings")} />
        <IconButton icon="Anchor" label="Ahoy" showLabel theme={theme} disabled={sending} onPress={() => command("ahoy")} />
        <IconButton
          icon="MessageCircleQuestion"
          label={PARLEY_LABEL}
          tooltip={PARLEY_TOOLTIP}
          showLabel
          theme={theme}
          disabled={sending}
          onPress={() => {
            sendParley(send);
          }}
        />
        <MateControls
          theme={theme}
          compact={compact}
          usedTokens={usage?.contextWindowUsedTokens}
          maxTokens={usage?.contextWindowMaxTokens}
          running={status === "running" || status === "initializing"}
          onChanged={onChanged}
        />
      </View>
      <View style={{ flex: 1, minHeight: 0 }}>
        <AgentChat agentId={mate.id} />
      </View>
    </View>
  );
}
