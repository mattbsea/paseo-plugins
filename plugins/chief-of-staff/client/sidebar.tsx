import type { PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { useSettings } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import { Text, View } from "react-native";

import { displaySettings } from "../shared/settings";
import { CHIEF_SCREEN_ID, useChiefState } from "./screen";
import { fontSizes } from "./type-scale";

export function ChiefSidebarItem({ theme, currentScreen, openScreen }: PluginSidebarItemProps) {
  const display = useSettings(displaySettings);
  const state = useChiefState(display.status === "ready" ? display.values.pollSeconds : 4);
  const count = state.data?.counts.openInbox ?? 0;
  const fonts = fontSizes(theme);

  const styles = useMemo(
    () => ({
      badge: {
        minWidth: 18,
        paddingHorizontal: 5,
        paddingVertical: 1,
        borderRadius: 9,
        alignItems: "center" as const,
        backgroundColor: theme.colors.accent,
      },
      badgeText: { color: theme.colors.accentForeground, fontSize: fonts.caption, fontWeight: "600" as const },
    }),
    [theme, fonts.caption],
  );

  return (
    <SidebarRow
      icon="Briefcase"
      active={currentScreen?.screenId === CHIEF_SCREEN_ID}
      trailing={
        count === 0 ? undefined : (
          <View
            style={styles.badge}
            accessibilityLabel={`${count} open ${count === 1 ? "decision" : "decisions"}`}
          >
            <Text style={styles.badgeText}>{count}</Text>
          </View>
        )
      }
      onPress={() => openScreen({ screenId: CHIEF_SCREEN_ID })}
    />
  );
}
