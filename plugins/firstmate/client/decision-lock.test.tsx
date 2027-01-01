import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { FleetCard } from "../shared/fleet";

vi.mock("react-native", () => {
  const host = (name: string) => (props: Record<string, unknown>) => createElement(name, props, props.children as never);
  return {
    View: host("View"),
    Text: host("Text"),
    Pressable: host("Pressable"),
    ScrollView: host("ScrollView"),
    Platform: { OS: "web", select: (options: Record<string, unknown>) => options.web ?? options.default },
  };
});
vi.mock("@getpaseo/plugin/client", () => ({ openExternalUrl: async () => {}, useRpc: () => async () => ({}) }));
vi.mock("@getpaseo/plugin/client/react-native", () => ({
  Icon: (props: Record<string, unknown>) => createElement("Icon", props),
  TextInput: (props: Record<string, unknown>) => createElement("TextInput", props),
  useToast: () => ({ show() {}, error() {} }),
}));
vi.mock("./markdown", () => ({ Markdown: () => null }));

import { CrewCard } from "./card";
import type { MateAsk } from "./card-answer";
import { decisionLocks } from "./decision-lock";
import { PermissionCard } from "./permission-card";

const THEME = new Proxy({}, { get: () => new Proxy({}, { get: () => "#123456" }) }) as never;

type Tree = ReturnType<typeof create>;

function pressable(tree: Tree, label: string) {
  return tree.root.findAllByType("Pressable" as never).find((node) => node.props.accessibilityLabel === label)!;
}

function card(actions: string[], hold = "merge?"): FleetCard {
  return {
    key: "c1",
    title: "Fix the thing",
    column: "blocked",
    agent: null,
    report: null,
    url: null,
    project: null,
    kind: null,
    taskId: "t1",
    backlog: {
      id: "t1",
      title: "Fix the thing",
      section: "queued",
      hold,
      actions: actions.map((label) => ({ label, prompt: `${label} it` })),
      blockedBy: null,
      reportPath: null,
      outcome: null,
      since: null,
    },
  } as unknown as FleetCard;
}

describe("a board card's decision", () => {
  let sends: Array<{ text: string; fail: () => void; done: () => void }>;
  let accept: boolean;
  const toMate: MateAsk = {
    sending: false,
    send: (text, onFailure, onSent) => {
      if (!accept) return false;
      sends.push({ text, fail: () => onFailure?.(), done: () => onSent?.() });
      return true;
    },
  };
  const element = (value: FleetCard) =>
    createElement(CrewCard, {
      card: value,
      theme: THEME,
      compact: false,
      opener: null,
      onChanged: () => {},
      toMate,
    });
  function render(value: FleetCard): Tree {
    let tree!: Tree;
    act(() => {
      tree = create(element(value));
    });
    return tree;
  }

  beforeEach(() => {
    sends = [];
    accept = true;
    decisionLocks.release("card:c1");
  });

  it("sends once for two presses before a re-render, and shuts every option until the call changes", () => {
    let tree = render(card(["Merge", "Hold"]));
    const merge = pressable(tree, "Merge").props.onPress;
    const hold = pressable(tree, "Hold").props.onPress;
    act(() => {
      merge();
      merge();
      hold();
    });
    expect(sends.map((send) => send.text)).toEqual(["Merge it"]);
    expect(pressable(tree, "Hold").props.disabled).toBe(true);

    act(() => sends[0]!.done());
    act(() => tree.unmount());
    tree = render(card(["Merge", "Hold"]));
    expect(pressable(tree, "Merge").props.disabled).toBe(true);

    act(() => tree.update(element(card(["Ship", "Wait"], "ship?"))));
    expect(pressable(tree, "Ship").props.disabled).toBe(false);
    // The first question asked again is a new one.
    act(() => tree.update(element(card(["Merge", "Hold"]))));
    expect(pressable(tree, "Merge").props.disabled).toBe(false);
  });

  it("opens the options again when the send fails or is refused", () => {
    const tree = render(card(["Merge", "Hold"]));
    act(() => pressable(tree, "Merge").props.onPress());
    act(() => sends[0]!.fail());
    expect(pressable(tree, "Merge").props.disabled).toBe(false);

    accept = false;
    act(() => pressable(tree, "Merge").props.onPress());
    expect(pressable(tree, "Hold").props.disabled).toBe(false);
  });

  it("lets the captain choose again when the call never changes", () => {
    const tree = render(card(["Merge", "Hold"]));
    act(() => pressable(tree, "Merge").props.onPress());
    act(() => sends[0]!.done());
    act(() => pressable(tree, "Choose again").props.onPress());
    act(() => pressable(tree, "Hold").props.onPress());
    expect(sends.map((send) => send.text)).toEqual(["Merge it", "Hold it"]);
  });
});

describe("a permission request", () => {
  it("is answered once for two presses before a re-render, and again after a failure", async () => {
    const onRespond = vi.fn(() => Promise.reject(new Error("offline")));
    let tree!: Tree;
    act(() => {
      tree = create(
        createElement(PermissionCard, {
          request: { id: "r1", kind: "tool", name: "Bash" } as never,
          theme: THEME,
          compact: false,
          onRespond,
          onOpenLink: () => {},
        }),
      );
    });
    const allow = pressable(tree, "Allow").props.onPress;
    await act(async () => {
      allow();
      allow();
    });
    expect(onRespond).toHaveBeenCalledTimes(1);
    await act(async () => pressable(tree, "Allow").props.onPress());
    expect(onRespond).toHaveBeenCalledTimes(2);
  });
});
