/**
 * The Tasks sidebar item: sits beside FirstMate with an amber badge counting
 * Needs you + To review. Hidden until the daemon confirms Paseo 0.22+.
 */
import type { PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { useSettings } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import { Text, View } from "react-native";

import { displaySettings } from "../../shared/settings";
import { FONT_SIZE } from "../type-scale";
import { TASKS_SCREEN_ID } from "./format";
import { useTasks } from "./query";

export function TasksSidebarItem({ theme, currentScreen, openScreen }: PluginSidebarItemProps) {
  const display = useSettings(displaySettings);
  const tasks = useTasks(display.status === "ready" ? display.values.pollSeconds : 5);
  const needsUser = tasks.data?.needsUser ?? 0;

  const styles = useMemo(
    () => ({
      badge: {
        minWidth: 18,
        paddingHorizontal: 5,
        paddingVertical: 1,
        borderRadius: 9,
        alignItems: "center" as const,
        backgroundColor: theme.colors.statusWarning,
      },
      badgeText: {
        color: theme.colors.surface0,
        fontSize: FONT_SIZE.caption,
        fontWeight: "700" as const,
      },
    }),
    [theme],
  );

  if (tasks.data?.supported !== true) return null;

  return (
    <SidebarRow
      icon="ListChecks"
      active={currentScreen?.screenId === TASKS_SCREEN_ID}
      trailing={
        needsUser === 0 ? undefined : (
          <View
            style={styles.badge}
            accessibilityLabel={`${needsUser} ${needsUser === 1 ? "task needs" : "tasks need"} you or review`}
          >
            <Text style={styles.badgeText}>{needsUser}</Text>
          </View>
        )
      }
      onPress={() => openScreen({ screenId: TASKS_SCREEN_ID })}
    />
  );
}
