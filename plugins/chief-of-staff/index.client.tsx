import type { PluginClientContext, PluginWorkspaceCommandContext } from "@getpaseo/plugin/client";

import { askChief, askChiefCommand, type ChiefCommand } from "./shared/chief";
import { CHIEF_SCREEN_ID, ChiefScreen, bindSettingsOpener } from "./client/screen";
import { SettingsScreen } from "./client/settings-screen";
import { ChiefSidebarItem } from "./client/sidebar";
import { ChiefWorkspacePanel } from "./client/workspace-panel";

type CommandRpc = PluginWorkspaceCommandContext["rpc"];

/** Named async functions rather than async arrows: Hermes evaluates async arrows in eval'd bundles to undefined. */
async function sendMessage(rpc: CommandRpc, text: string): Promise<void> {
  if (text.trim() === "") throw new Error("Say something to your Chief of Staff: /cos <message>");
  await rpc(askChief, { text });
}

async function sendCommand(rpc: CommandRpc, command: ChiefCommand, args: string): Promise<void> {
  await rpc(askChiefCommand, { command, args });
}

export default function contribute(client: PluginClientContext) {
  client.addScreen({
    id: CHIEF_SCREEN_ID,
    title: "Chief of Staff",
    Component: ChiefScreen,
  });

  bindSettingsOpener((id) => {
    client.openSettings(id);
  });

  client.addSidebarHeaderItem({
    id: CHIEF_SCREEN_ID,
    title: "Chief of Staff",
    Component: ChiefSidebarItem,
  });

  client.addSettingsScreen({
    id: "chief-of-staff",
    title: "Chief of Staff",
    icon: "Briefcase",
    Component: SettingsScreen,
  });

  client.addWorkspacePanel({
    id: "chief-of-staff-workspace",
    title: "Chief of Staff",
    icon: "Briefcase",
    context: "workspace",
    locations: ["workspace", "explorer"],
    Component: ChiefWorkspacePanel,
  });

  client.addCommandCenterItem({
    id: "open-chief",
    title: "Open Chief of Staff",
    icon: "Briefcase",
    keywords: ["chief", "staff", "cos", "inbox", "decisions"],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: CHIEF_SCREEN_ID });
    },
  });

  client.addCommandCenterItem({
    id: "chief-check",
    title: "Chief of Staff: run check",
    icon: "Compass",
    keywords: ["chief", "check", "heartbeat", "inbox"],
    context: "global",
    onSelect({ rpc, openScreen }) {
      openScreen({ screenId: CHIEF_SCREEN_ID });
      void rpc(askChiefCommand, { command: "check", args: "" }).catch((caught: unknown) => {
        console.warn("[chief-of-staff] check command failed:", caught);
      });
    },
  });

  client.addCommandCenterItem({
    id: "chief-realign",
    title: "Chief of Staff: realign rules",
    icon: "Sliders",
    keywords: ["chief", "realign", "delegation", "rules"],
    context: "global",
    onSelect({ rpc, openScreen }) {
      openScreen({ screenId: CHIEF_SCREEN_ID });
      void rpc(askChiefCommand, { command: "realign", args: "" }).catch((caught: unknown) => {
        console.warn("[chief-of-staff] realign command failed:", caught);
      });
    },
  });

  client.addCommandCenterItem({
    id: "chief-offload",
    title: "Chief of Staff: offload recurring task",
    icon: "Layers",
    keywords: ["chief", "offload", "playbook", "automate"],
    context: "global",
    onSelect({ rpc, openScreen }) {
      openScreen({ screenId: CHIEF_SCREEN_ID });
      void rpc(askChiefCommand, { command: "offload", args: "" }).catch((caught: unknown) => {
        console.warn("[chief-of-staff] offload command failed:", caught);
      });
    },
  });

  client.addCommandCenterItem({
    id: "chief-settings",
    title: "Chief of Staff settings",
    icon: "Settings",
    keywords: ["chief", "staff", "settings", "home", "agent tools"],
    context: "global",
    onSelect({ openSettings }) {
      openSettings("chief-of-staff");
    },
  });

  client.addSlashCommand({
    name: "cos",
    description: "Send a message to your Chief of Staff",
    argumentHint: "<message>",
    context: "workspace",
    onSubmit({ args, rpc }) {
      return sendMessage(rpc, args);
    },
  });

  client.addSlashCommand({
    name: "cos-check",
    description: "Chief of Staff: run one check now",
    argumentHint: "[focus]",
    context: "workspace",
    onSubmit({ args, rpc, openScreen }) {
      openScreen({ screenId: CHIEF_SCREEN_ID });
      return sendCommand(rpc, "check", args);
    },
  });

  client.addSlashCommand({
    name: "realign",
    description: "Chief of Staff: review friction and refine delegation rules",
    argumentHint: "[topic]",
    context: "workspace",
    onSubmit({ args, rpc, openScreen }) {
      openScreen({ screenId: CHIEF_SCREEN_ID });
      return sendCommand(rpc, "realign", args);
    },
  });

  client.addSlashCommand({
    name: "offload",
    description: "Chief of Staff: turn a recurring task into a playbook",
    argumentHint: "[task]",
    context: "workspace",
    onSubmit({ args, rpc, openScreen }) {
      openScreen({ screenId: CHIEF_SCREEN_ID });
      return sendCommand(rpc, "offload", args);
    },
  });

  return () => {
    bindSettingsOpener(null);
  };
}
