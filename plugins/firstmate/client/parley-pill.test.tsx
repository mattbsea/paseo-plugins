import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  display: { status: "ready", values: { usePaseoComposer: true, pollSeconds: 5 } } as unknown,
  mateId: "mate" as string | null,
  fleetCalls: 0,
  senderCalls: 0,
}));

vi.mock("@getpaseo/plugin/client", () => ({ useSettings: () => state.display }));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  ComposerPill: (props: Record<string, unknown>) => createElement("ComposerPill", props),
}));
vi.mock("./fleet", () => ({
  useFleet: () => {
    state.fleetCalls += 1;
    return { data: { mate: state.mateId === null ? null : { id: state.mateId } } };
  },
}));
vi.mock("./mate-send", () => ({
  useMateSender: () => {
    state.senderCalls += 1;
    return { sending: false, send: () => true, command: () => true };
  },
}));

import { ParleyPill } from "./parley-pill";

function render(agentId: string) {
  let tree!: ReturnType<typeof create>;
  act(() => {
    tree = create(createElement(ParleyPill, { agentId, workspaceId: "w" } as never));
  });
  return tree;
}

function ready(on: boolean) {
  state.display = { status: "ready", values: { usePaseoComposer: on, pollSeconds: 5 } };
}

beforeEach(() => {
  state.mateId = "mate";
  state.fleetCalls = 0;
  state.senderCalls = 0;
  ready(true);
});

it("draws nothing, and polls and builds nothing, while the setting is off", () => {
  ready(false);
  expect(render("mate").toJSON()).toBeNull();
  expect(state.fleetCalls).toBe(0);
  expect(state.senderCalls).toBe(0);
});

it("draws nothing before the settings have loaded", () => {
  state.display = { status: "loading" };
  expect(render("mate").toJSON()).toBeNull();
  expect(state.fleetCalls).toBe(0);
});

it("shows the pill in the first mate's tab when the setting is on", () => {
  const json = render("mate").toJSON() as { type: string; props: Record<string, unknown> };
  expect(json.type).toBe("ComposerPill");
  expect(json.props.label).toBe("Parley");
});

it("leaves every other agent's tab alone, without building a sender for it", () => {
  expect(render("crew-1").toJSON()).toBeNull();
  expect(state.senderCalls).toBe(0);
});

it("draws nothing when there is no first mate", () => {
  state.mateId = null;
  expect(render("mate").toJSON()).toBeNull();
  expect(state.senderCalls).toBe(0);
});
