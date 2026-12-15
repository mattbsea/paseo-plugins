/**
 * The mic button, drawn as Paseo's own composer draws it: a disc 28 points
 * across under a pointer and 36 under a finger, fully round, 0.7 opaque while
 * pressed; Lucide's Mic, muted and the foreground colour under the pointer;
 * while recording a disc in the danger colour holding a white filled square;
 * while the recogniser finishes, a spinner. (The host fills Lucide's Square;
 * a plugin's icon takes only a size and a colour, so the square is a view.)
 */
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { DICTATION_TOOLTIP, dictationLabel, discSize, type DictationPhase } from "./dictation";
import { Spinner } from "./ui";
import { FONT_SIZE } from "./type-scale";
import { hasCoarsePointer } from "./web";

const GLYPH = 16;
const STOP_SQUARE = 10;

export function DictationButton({
  phase,
  theme,
  disabled = false,
  onPress,
}: {
  phase: DictationPhase;
  theme: PluginTheme;
  disabled?: boolean;
  onPress: () => void;
}) {
  const [hovered, setHovered] = useState(false);
  const colors = theme.colors;
  const size = discSize(hasCoarsePointer());
  const recording = phase === "recording";
  const processing = phase === "processing";
  const glyphColor = hovered ? colors.foreground : colors.foregroundMuted;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={dictationLabel(phase)}
      accessibilityState={{ disabled: disabled || processing, busy: processing }}
      disabled={disabled || processing}
      onPress={onPress}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      style={({ pressed }) => ({
        width: size,
        height: size,
        borderRadius: size / 2,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: recording ? colors.statusDanger : "transparent",
        opacity: disabled ? 0.5 : pressed ? 0.7 : 1,
      })}
    >
      {processing ? (
        <Spinner size={GLYPH} color={colors.foregroundMuted} />
      ) : recording ? (
        <View style={{ width: STOP_SQUARE, height: STOP_SQUARE, borderRadius: 2, backgroundColor: "#ffffff" }} />
      ) : (
        <Icon name="Mic" size={GLYPH} color={glyphColor} />
      )}
      {hovered && !recording && !processing ? (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            bottom: size + 6,
            right: 0,
            paddingHorizontal: 10,
            paddingVertical: 6,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface2,
            zIndex: 20,
          }}
        >
          <Text style={{ color: colors.foreground, fontSize: FONT_SIZE.small, fontWeight: "500" }}>{DICTATION_TOOLTIP}</Text>
        </View>
      ) : null}
    </Pressable>
  );
}
