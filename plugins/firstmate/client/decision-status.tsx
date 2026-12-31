/** What stands under a decision's shut options: that a press is on its way, or went, and the way to choose again. */
import type { PluginTheme } from "@getpaseo/plugin";
import { Text, View } from "react-native";

import type { SentDecision } from "./decision-lock";
import { FONT_SIZE } from "./type-scale";
import { IconButton } from "./ui";

export function DecisionStatus({
  sent,
  theme,
  onChooseAgain,
}: {
  sent: SentDecision;
  theme: PluginTheme;
  onChooseAgain: () => void;
}) {
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: FONT_SIZE.caption, flexShrink: 1 }}>
        {sent.phase === "sending" ? `Sending “${sent.label}”…` : `Sent “${sent.label}”. Waiting for the reply.`}
      </Text>
      {sent.phase === "sent" ? (
        <IconButton icon="RotateCcw" label="Choose again" showLabel theme={theme} onPress={onChooseAgain} />
      ) : null}
    </View>
  );
}
