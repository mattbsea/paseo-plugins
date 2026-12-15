import { expect, it } from "vitest";
import { displaySettings } from "../shared/settings";
import { showsParleyPill, usesHostChat } from "./host-composer";

it("keeps the plugin's chat unless the setting is on and the host has AgentChat", () => {
  expect(usesHostChat(false, true)).toBe(false);
  expect(usesHostChat(true, false)).toBe(false);
  expect(usesHostChat(true, true)).toBe(true);
});

it("shows the Parley pill only in the first mate's tab and only with the setting on", () => {
  expect(showsParleyPill({ setting: true, agentId: "mate", mateId: "mate" })).toBe(true);
  expect(showsParleyPill({ setting: true, agentId: "crew-1", mateId: "mate" })).toBe(false);
  expect(showsParleyPill({ setting: true, agentId: "mate", mateId: null })).toBe(false);
  expect(showsParleyPill({ setting: false, agentId: "mate", mateId: "mate" })).toBe(false);
});

it("defaults the setting to off, for a document saved before it existed too", () => {
  expect(displaySettings.schema.parse({}).usePaseoComposer).toBe(false);
  expect(displaySettings.schema.parse({ pollSeconds: 10, chatCollapsed: true }).usePaseoComposer).toBe(false);
  expect(displaySettings.schema.parse({ usePaseoComposer: true }).usePaseoComposer).toBe(true);
});
