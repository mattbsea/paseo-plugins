/**
 * Paseo's types, projected from the one package the host provides so server
 * code never imports @getpaseo/client or @getpaseo/protocol.
 */
import type { PluginHandlerContext } from "@getpaseo/plugin/server";

export type PaseoApi = PluginHandlerContext["paseo"];

export type PaseoAgent = Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"][number]["agent"];

export type AgentListOptions = NonNullable<Parameters<PaseoApi["agents"]["list"]>[0]>;
