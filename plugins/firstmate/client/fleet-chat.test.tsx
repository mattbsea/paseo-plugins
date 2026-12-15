import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  display: { status: "ready", values: {} } as unknown,
}));

const MATE = {
  id: "mate",
  workspaceId: "w",
  title: "First mate",
  provider: "claude",
  model: null,
  status: "idle",
  cwd: "/home",
  pendingPermissions: 0,
  requiresAttention: false,
  lastError: null,
  updatedAt: "2026-12-15T00:00:00Z",
  labels: {},
};
const FLEET = {
  home: "/home",
  homeReady: true,
  mate: MATE,
  mateMissing: false,
  mateInHome: true,
  cards: [],
  projects: [],
  suggestions: [],
  watches: [],
  agentTools: true,
  charterOutdated: false,
  warnings: [],
  pluginVersion: "0.5.0",
};

vi.mock("react-native", () => {
  const host = (name: string) => (props: Record<string, unknown>) => createElement(name, props, props.children as never);
  return {
    View: host("View"),
    Text: host("Text"),
    Pressable: host("Pressable"),
    ScrollView: host("ScrollView"),
    Platform: { OS: "ios", select: (options: Record<string, unknown>) => options.ios ?? options.default },
  };
});
vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: () => async () => ({}),
  useSettings: () => state.display,
}));
vi.mock("@getpaseo/plugin/client/react-native", () => ({
  Icon: () => null,
  useToast: () => ({ error() {}, success() {} }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: FLEET, isLoading: false, error: null }),
  useQueryClient: () => ({ invalidateQueries: async () => {}, setQueryData() {} }),
}));
vi.mock("./host-chat", () => ({
  hostHasAgentChat: true,
  HostMateChat: () => createElement("HostMateChat"),
}));
vi.mock("./chat", () => ({ MateChat: () => createElement("MateChat") }));
vi.mock("./board", () => ({ Board: () => null }));
vi.mock("./files", () => ({ FilesView: () => null }));
vi.mock("./crewmate", () => ({ CrewmateView: () => null }));
vi.mock("./launch", () => ({ LaunchPanel: () => null }));
vi.mock("./suggestions", () => ({ SuggestionList: () => null }));
vi.mock("./resize-handle", () => ({ ResizeHandle: () => null, clampShare: (value: number) => value }));
vi.mock("./mate-send", () => ({
  useMateSender: () => ({ sending: false, send: () => true, command: () => true }),
}));
vi.mock("./ui", () => ({
  Banner: () => null,
  Chip: () => null,
  IconButton: () => null,
  Segmented: () => null,
  errorText: String,
}));

import { FleetSurface } from "./fleet";

const THEME = new Proxy({}, { get: () => new Proxy({}, { get: () => "#000" }) });

function mounted(setting: boolean | undefined): string[] {
  state.display = {
    status: "ready",
    revision: 1,
    values: {
      columnOrder: [],
      collapsedColumns: [],
      chatWidthFraction: 0.4,
      chatCollapsed: false,
      boardCollapsed: false,
      pollSeconds: 5,
      ...(setting === undefined ? {} : { usePaseoComposer: setting }),
    },
    save: async () => true,
  };
  let tree!: ReturnType<typeof create>;
  act(() => {
    tree = create(
      createElement(FleetSurface, {
        theme: THEME,
        layout: { compact: false, platform: "ios" },
        navigation: undefined,
      } as never),
    );
  });
  const found: string[] = [];
  const walk = (node: unknown): void => {
    if (typeof node !== "object" || node === null) return;
    const element = node as { type?: unknown; children?: unknown[] };
    if (element.type === "HostMateChat" || element.type === "MateChat") found.push(element.type);
    element.children?.forEach(walk);
  };
  walk(tree.toJSON());
  return found;
}


it("keeps the plugin's own chat while the setting is off or missing", () => {
  expect(mounted(false)).toEqual(["MateChat"]);
  expect(mounted(undefined)).toEqual(["MateChat"]);
});

it("shows the host's chat, and not ours, when the setting is on", () => {
  expect(mounted(true)).toEqual(["HostMateChat"]);
});
