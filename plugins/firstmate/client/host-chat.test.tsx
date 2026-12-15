import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { beforeEach, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({
  os: "ios",
  listeners: {} as Record<string, (event: unknown) => void>,
}));

vi.mock("react-native", () => ({
  View: (props: Record<string, unknown>) => createElement("View", props, props.children as never),
  Platform: {
    get OS() {
      return env.os;
    },
  },
  LayoutAnimation: { configureNext() {}, Types: { keyboard: "keyboard" } },
  Keyboard: {
    addListener: (name: string, listener: (event: unknown) => void) => {
      env.listeners[name] = listener;
      return { remove() {} };
    },
  },
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({ AgentChat: () => createElement("AgentChat") }));
vi.mock("./mate-controls", () => ({ MateControls: () => null }));
vi.mock("./mate-send", () => ({ useMateSender: () => ({ sending: false, send: () => true, command: () => true }) }));
vi.mock("./use-timeline", () => ({ useAgentTimeline: () => ({ agent: null, entries: [] }) }));
vi.mock("./ui", () => ({ IconButton: () => null }));

import { HostMateChat } from "./host-chat";

const MATE = { id: "mate", status: "idle", updatedAt: "t", pendingPermissions: 0 };
const THEME = new Proxy({}, { get: () => new Proxy({}, { get: () => "#000" }) });
/** The pane sits at y 0..800 in the window; the keyboard's top edge is at 500. */
const NODE = { measureInWindow: (done: (x: number, y: number, w: number, h: number) => void) => done(0, 0, 300, 800) };

function mount() {
  let tree!: ReturnType<typeof create>;
  act(() => {
    tree = create(
      createElement(HostMateChat, { mate: MATE, theme: THEME, compact: false, onChanged() {} } as never),
      { createNodeMock: () => NODE },
    );
  });
  return tree;
}

function rootPadding(tree: ReturnType<typeof create>): unknown {
  const root = tree.toJSON() as unknown as { props: { style: { paddingBottom?: number } } };
  return root.props.style.paddingBottom;
}

beforeEach(() => {
  env.os = "ios";
  env.listeners = {};
});

it("pads the pane by what the keyboard covers on iOS, and clears it when the keyboard hides", () => {
  const tree = mount();
  expect(rootPadding(tree)).toBe(0);
  act(() => env.listeners.keyboardWillChangeFrame?.({ endCoordinates: { screenY: 500 }, duration: 0 }));
  expect(rootPadding(tree)).toBe(300);
  act(() => env.listeners.keyboardWillHide?.({ duration: 0 }));
  expect(rootPadding(tree)).toBe(0);
});

it("adds nothing on the web renderer, which has no keyboard events", () => {
  env.os = "web";
  const tree = mount();
  expect(Object.keys(env.listeners)).toEqual([]);
  expect(rootPadding(tree)).toBe(0);
});
