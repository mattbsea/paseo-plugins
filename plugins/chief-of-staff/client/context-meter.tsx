import type { PluginTheme } from "@getpaseo/plugin";
import { useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";

import { contextPercent, contextTone, formatTokenCount } from "./format";
import { fontSizes } from "./type-scale";

const RING_SIZE = 14;
const RING_STROKE = 2;
const NONE = "transparent";
const TIP_WIDTH = 156;

function ProgressRing({
  percent,
  color,
  track,
  size = RING_SIZE,
  stroke = RING_STROKE,
}: {
  percent: number;
  color: string;
  track: string;
  size?: number;
  stroke?: number;
}) {
  const share = Math.min(1, Math.max(0, percent / 100));
  const ring = {
    position: "absolute" as const,
    top: 0,
    width: size,
    height: size,
    borderRadius: size / 2,
    borderWidth: stroke,
  };
  const half = { position: "absolute" as const, top: 0, width: size / 2, height: size, overflow: "hidden" as const };
  return (
    <View style={{ width: size, height: size }}>
      <View style={[ring, { left: 0, borderColor: track }]} />
      {share === 0 ? null : (
        <View style={[half, { left: size / 2 }]}>
          <View
            style={[
              ring,
              {
                left: -size / 2,
                borderColor: NONE,
                borderBottomColor: color,
                borderLeftColor: color,
                transform: [{ rotate: `${45 + Math.min(share, 0.5) * 360}deg` }],
              },
            ]}
          />
        </View>
      )}
      {share <= 0.5 ? null : (
        <View style={[half, { left: 0 }]}>
          <View
            style={[
              ring,
              {
                left: 0,
                borderColor: NONE,
                borderTopColor: color,
                borderRightColor: color,
                transform: [{ rotate: `${45 + (share - 0.5) * 360}deg` }],
              },
            ]}
          />
        </View>
      )}
    </View>
  );
}

export function ContextMeter({
  theme,
  used,
  max,
}: {
  theme: PluginTheme;
  used: number | null | undefined;
  max: number | null | undefined;
}) {
  const [open, setOpen] = useState(false);
  const hovering = useRef(false);
  const percent = contextPercent(used, max);
  const tone = contextTone(theme, percent ?? 0);
  const fonts = fontSizes(theme);
  const styles = useMemo(() => {
    const { colors } = theme;
    return {
      meter: { width: 28, height: 28, alignItems: "center" as const, justifyContent: "center" as const },
      tip: {
        position: "absolute" as const,
        bottom: 34,
        right: 0,
        width: TIP_WIDTH,
        gap: 2,
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface2,
        zIndex: 20,
      },
      title: { color: colors.foreground, fontSize: fonts.small, fontWeight: "600" as const },
      share: { color: tone, fontSize: fonts.small },
      detail: { color: colors.foregroundMuted, fontSize: fonts.caption },
    };
  }, [theme, tone, fonts]);

  if (percent === null || typeof used !== "number" || typeof max !== "number") return null;
  const rounded = Math.round(percent);
  const tokens = `${formatTokenCount(used)} / ${formatTokenCount(max)} tokens`;
  return (
    <Pressable
      style={styles.meter}
      accessibilityRole="progressbar"
      accessibilityLabel={`Context window ${rounded}% used, ${tokens}`}
      accessibilityValue={{ min: 0, max: 100, now: Math.min(100, rounded) }}
      onHoverIn={() => {
        hovering.current = true;
        setOpen(true);
      }}
      onHoverOut={() => {
        hovering.current = false;
        setOpen(false);
      }}
      onPress={() => {
        if (!hovering.current) setOpen((current) => !current);
      }}
    >
      <ProgressRing percent={percent} color={tone} track={theme.colors.border} />
      {open ? (
        <View style={styles.tip} pointerEvents="none">
          <Text style={styles.title} numberOfLines={1}>
            Context window
          </Text>
          <Text style={styles.share} numberOfLines={1}>
            {rounded}% used
          </Text>
          <Text style={styles.detail} numberOfLines={1}>
            {tokens}
          </Text>
        </View>
      ) : null}
    </Pressable>
  );
}
