import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Channel, TaskDetail, TaskListItem, TasksOverview } from "../../shared/tasks";

const mockState = vi.hoisted(() => ({
  overview: null as TasksOverview | null,
  detail: null as TaskDetail | null,
  calls: [] as Array<[string, unknown]>,
  focusCalls: [] as string[],
  rpc: (() => ({})) as (name: string, input: unknown) => unknown,
  replies: {} as Record<string, unknown>,
  keyboardListeners: {} as Record<string, Set<(event: unknown) => void>>,
  layoutAnimations: 0,
  paseo: {
    providers: {
      listAvailable: async () => ({ providers: [{ provider: "claude", available: true }] }),
      listModels: async () => ({ models: [{ id: "claude-sonnet-4-5", label: "Sonnet", isSelectable: true }] }),
      listModes: async () => ({ modes: [{ id: "bypassPermissions", label: "Bypass" }] }),
    },
  },
  display: {
    status: "ready",
    revision: 1,
    values: { pollSeconds: 5 },
    save: async () => true,
  },
}));

vi.mock("react-native", () => {
  const host = (name: string) => (props: Record<string, unknown>) => createElement(name, props, props.children as never);
  return {
    View: host("View"),
    Text: host("Text"),
    Pressable: host("Pressable"),
    ScrollView: host("ScrollView"),
    ActivityIndicator: host("ActivityIndicator"),
    Keyboard: {
      addListener: (name: string, listener: (event: unknown) => void) => {
        let bucket = mockState.keyboardListeners[name];
        if (!bucket) {
          bucket = new Set();
          mockState.keyboardListeners[name] = bucket;
        }
        bucket.add(listener);
        return {
          remove() {
            bucket?.delete(listener);
          },
        };
      },
    },
    LayoutAnimation: {
      configureNext() {
        mockState.layoutAnimations += 1;
      },
      Types: { keyboard: "keyboard" },
    },
    Platform: { OS: "ios", select: (options: Record<string, unknown>) => options.ios ?? options.default },
  };
});

vi.mock("@getpaseo/plugin/client", () => ({
  openExternalUrl: async () => {},
  // Stable, as the host's is: a new object per render would reload the model list forever.
  usePaseo: () => mockState.paseo,
  useRpc: (definition: { name: string }) => async (input: unknown) => {
    mockState.calls.push([definition.name, input]);
    if (Object.hasOwn(mockState.replies, definition.name)) return mockState.replies[definition.name];
    return mockState.rpc(definition.name, input);
  },
  useSettings: () => mockState.display,
  useComposers: (selector: { agentId?: string }) => [
    {
      focus: async () => {
        if (selector.agentId) mockState.focusCalls.push(selector.agentId);
      },
    },
  ],
}));

vi.mock("@getpaseo/plugin/client/react-native", () => ({
  FlatList: (props: Record<string, unknown>) => {
    const data = (props.data as unknown[]) ?? [];
    const renderItem = props.renderItem as ((info: { item: unknown; index: number }) => unknown) | undefined;
    return createElement(
      "FlatList",
      props,
      (data.length === 0 ? props.ListEmptyComponent : data.map((item, index) => renderItem?.({ item, index }))) as never,
    );
  },
  Icon: (props: Record<string, unknown>) => createElement("Icon", props),
  Modal: Object.assign(
    (props: Record<string, unknown>) => (props.open ? createElement("Modal", props, props.children as never) : null),
    { Content: (props: Record<string, unknown>) => createElement("ModalContent", props, props.children as never) },
  ),
  TextInput: (props: Record<string, unknown>) => createElement("TextInput", props),
  useToast: () => ({ show() {}, error() {} }),
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  AgentChat: (props: Record<string, unknown>) => createElement("AgentChat", props),
  SidebarRow: (props: Record<string, unknown>) =>
    createElement("SidebarRow", props, props.trailing as never),
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: (options: { queryKey: readonly unknown[] }) => {
    const key = options.queryKey;
    if (key[2] === "detail") return { data: mockState.detail, isLoading: false, isFetching: false, error: null };
    if (key[2] === "file") return { data: null, isLoading: false, isFetching: false, error: null };
    return { data: mockState.overview, isLoading: false, isFetching: false, error: null };
  },
  useQueryClient: () => ({ invalidateQueries: async () => {}, setQueryData() {} }),
}));

import { Platform } from "react-native";

import { composerSlotHeight, findComposerInput, measureComposer, type HostNode } from "./composer-slot";
import { groupTasksList, nextRunLabel, otherChannelTasks, previewChannelSlug, taskWorkerDisplay } from "./format";
import { TaskPage } from "./page";
import { TasksScreen } from "./screen";
import { TasksSidebarItem } from "./sidebar";

const THEME = new Proxy({}, { get: () => new Proxy({}, { get: () => "#123456" }) }) as never;

function channel(slug: string, name: string, overrides: Partial<Channel> = {}): Channel {
  return {
    slug,
    name,
    icon: "hash",
    created: "2026-12-30",
    archived: false,
    purpose: "",
    ...overrides,
  };
}

function task(id: string, ch: string, title: string, overrides: Partial<TaskListItem> = {}): TaskListItem {
  return {
    id,
    title,
    channel: ch,
    folder: `/tasks/${ch}/${id}`,
    createdAt: "2026-12-30T10:00:00Z",
    createdFrom: "screen",
    lifecycle: "open",
    agentId: null,
    pastAgentIds: [],
    workspaceId: null,
    provider: null,
    model: null,
    modeId: null,
    thinkingOptionId: null,
    closedAt: null,
    error: null,
    state: "waiting",
    detail: null,
    updatedAt: "2026-12-30T12:00:00Z",
    summary: null,
    ...overrides,
  };
}

function collectText(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (typeof node !== "object" || node === null) return "";
  const el = node as { children?: unknown[] };
  return (el.children ?? []).map(collectText).join("").replace(/\s+/g, " ");
}

function button(tree: ReturnType<typeof create>, label: string) {
  return tree.root
    .findAllByType("Pressable" as never)
    .find((node) => node.props.accessibilityLabel === label);
}

beforeEach(() => {
  mockState.overview = null;
  mockState.detail = null;
  mockState.calls = [];
  mockState.focusCalls = [];
  mockState.rpc = () => ({});
  mockState.replies = {};
  mockState.keyboardListeners = {};
  mockState.layoutAnimations = 0;
});

describe("Tasks pure formatting and grouping", () => {
  it("matches fm-tasks channel slug preview rules", () => {
    expect(previewChannelSlug("Spring trip!")).toBe("spring-trip");
    expect(previewChannelSlug("  Web   Shop  ")).toBe("web-shop");
    expect(previewChannelSlug("a".repeat(50)).length).toBe(40);
    expect(previewChannelSlug("!!!")).toBe("");
  });

  it("hoists Needs you and To review and repeats them under their channel in that order while keeping open counts", () => {
    const channels = [
      channel("general", "General"),
      channel("garden", "Garden", { icon: "sprout", purpose: "Raised beds." }),
      channel("old", "Old", { archived: true }),
    ];
    const tasks = [
      task("t-q", "garden", "Plan irrigation", { state: "needs-you", detail: "Drip or soaker?", updatedAt: "2026-12-30T14:00:00Z" }),
      task("t-r", "garden", "Check quotes", { state: "to-review", updatedAt: "2026-12-30T13:00:00Z" }),
      task("t-w", "garden", "Log moisture", { state: "working", updatedAt: "2026-12-30T11:00:00Z" }),
      task("t-wait", "garden", "Wait timer", { state: "waiting", updatedAt: "2026-12-30T11:30:00Z" }),
      task("t-p", "garden", "Paused job", { lifecycle: "paused", state: "paused" }),
      task("t-que", "garden", "Order seeds", { lifecycle: "queued", state: "queued" }),
      task("t-d", "garden", "Old done", { lifecycle: "done", state: "done" }),
      task("t-arch", "old", "Hidden", { lifecycle: "done", state: "done" }),
    ];

    const grouped = groupTasksList({ channels, tasks, channelFilter: null, searchQuery: "" });
    expect(grouped.activeChannels.map((c) => c.slug)).toEqual(["garden", "general"]);
    expect(grouped.archivedChannels.map((c) => c.slug)).toEqual(["old"]);
    expect(grouped.needsYou.map((t) => t.id)).toEqual(["t-q"]);
    expect(grouped.toReview.map((t) => t.id)).toEqual(["t-r"]);
    expect(grouped.channelGroups[0]?.openCount).toBe(6);
    expect(grouped.channelGroups[0]?.visibleTasks.map((t) => t.id)).toEqual([
      "t-q",
      "t-r",
      "t-w",
      "t-wait",
      "t-p",
      "t-que",
    ]);
    expect(grouped.channelGroups[0]?.doneTasks.map((t) => t.id)).toEqual(["t-d"]);

    const oneChannel = groupTasksList({ channels, tasks, channelFilter: "garden", searchQuery: "" });
    expect(oneChannel.needsYou.map((t) => t.id)).toEqual(["t-q"]);
    expect(oneChannel.toReview.map((t) => t.id)).toEqual(["t-r"]);
    expect(oneChannel.channelGroups[0]?.visibleTasks.map((t) => t.id)).toEqual([
      "t-q",
      "t-r",
      "t-w",
      "t-wait",
      "t-p",
      "t-que",
    ]);

    const searched = groupTasksList({ channels, tasks, channelFilter: "garden", searchQuery: "plan" });
    expect(searched.needsYou.map((t) => t.id)).toEqual(["t-q"]);
    expect(searched.toReview).toEqual([]);
    expect(searched.channelGroups[0]?.openCount).toBe(1);
    expect(searched.channelGroups[0]?.visibleTasks.map((t) => t.id)).toEqual(["t-q"]);

    const filtered = groupTasksList({ channels, tasks, channelFilter: "garden", searchQuery: "seed" });
    expect(filtered.selectedChannel?.purpose).toBe("Raised beds.");
    expect(filtered.channelGroups[0]?.visibleTasks.map((t) => t.id)).toEqual(["t-que"]);
  });

  it("identifies sibling tasks sharing a repository", () => {
    const a = task("a", "garden", "Irrigation", {
      summary: {
        state: "question",
        hold: "Drip?",
        actions: [],
        waitingOn: null,
        prs: [],
        repos: [{ name: "garden-controller", branch: "task/a" }],
        updated: null,
        goal: "",
        now: "",
        decisions: "",
        forOtherTasks: "",
      },
    });
    const b = task("b", "garden", "Moisture", {
      summary: {
        state: "working",
        hold: null,
        actions: [],
        waitingOn: null,
        prs: [],
        repos: [{ name: "garden-controller", branch: "task/b" }],
        updated: null,
        goal: "",
        now: "",
        decisions: "",
        forOtherTasks: "",
      },
    });
    const c = task("c", "web", "Other", {
      summary: {
        state: "working",
        hold: null,
        actions: [],
        waitingOn: null,
        prs: [],
        repos: [{ name: "garden-controller", branch: null }],
        updated: null,
        goal: "",
        now: "",
        decisions: "",
        forOtherTasks: "",
      },
    });
    expect(otherChannelTasks(a, [a, b, c])).toEqual([{ task: b, sameRepo: true }]);
  });
});

describe("TasksSidebarItem", () => {
  it("hides itself until the daemon reports 0.22+ support", () => {
    mockState.overview = {
      supported: false,
      initialized: false,
      tasksRoot: "/tasks",
      channels: [],
      tasks: [],
      needsUser: 3,
      brokenChannels: [],
      brokenTasks: [],
      suggestions: [],
      scheduled: [],
    };
    let tree!: ReturnType<typeof create>;
    act(() => {
      tree = create(
        createElement(TasksSidebarItem, {
          theme: THEME,
          currentScreen: null,
          openScreen() {},
          openPopover() {},
        } as never),
      );
    });
    expect(tree.toJSON()).toBeNull();
  });

  it("omits the badge at 0 and shows the count when > 0", () => {
    mockState.overview = {
      supported: true,
      initialized: true,
      tasksRoot: "/tasks",
      channels: [],
      tasks: [],
      needsUser: 0,
      brokenChannels: [],
      brokenTasks: [],
      suggestions: [],
      scheduled: [],
    };
    let zeroTree!: ReturnType<typeof create>;
    act(() => {
      zeroTree = create(
        createElement(TasksSidebarItem, {
          theme: THEME,
          currentScreen: null,
          openScreen() {},
          openPopover() {},
        } as never),
      );
    });
    expect(collectText(zeroTree.toJSON())).toBe("");

    mockState.overview = { ...mockState.overview, needsUser: 3 };
    let countTree!: ReturnType<typeof create>;
    act(() => {
      countTree = create(
        createElement(TasksSidebarItem, {
          theme: THEME,
          currentScreen: { screenId: "tasks", params: {} },
          openScreen() {},
          openPopover() {},
        } as never),
      );
    });
    expect(collectText(countTree.toJSON())).toContain("3");
  });
});

describe("TasksScreen", () => {
  const sampleOverview: TasksOverview = {
    supported: true,
    initialized: true,
    tasksRoot: "/tasks",
    channels: [
      channel("garden", "Garden", { icon: "sprout", purpose: "Raised beds." }),
      channel("general", "General", { icon: "inbox" }),
    ],
    tasks: [
      task("t-q", "garden", "Plan the raised-bed irrigation", {
        state: "needs-you",
        detail: "Drip line or soaker hose?",
        summary: {
          state: "question",
          hold: "Drip line or soaker hose?",
          actions: [{ label: "Drip", prompt: "Use drip" }],
          waitingOn: null,
          prs: [],
          repos: [{ name: "garden-controller", branch: "task/t-q" }],
          updated: "2026-12-30T14:00:00Z",
          goal: "Sizing a drip setup.",
          now: "Choosing the watering line.",
          decisions: "",
          forOtherTasks: "",
        },
      }),
    ],
    needsUser: 1,
    brokenChannels: [],
    brokenTasks: [],
    suggestions: [],
    scheduled: [],
  };

  it("renders wide split list with Add a task bar, question buttons, and embedded AgentChat for live open task", () => {
    const liveTask = { ...sampleOverview.tasks[0]!, agentId: "agent-live", provider: "claude", model: "claude-sonnet-4-5" };
    mockState.overview = { ...sampleOverview, tasks: [liveTask] };
    mockState.detail = {
      task: liveTask,
      brief: "Water the raised beds.",
      steps: [{ text: "Choose the watering line", status: "in_progress", detail: null }],
      updates: [{ key: "u1", at: "2026-12-30T14:00:00Z", kind: "turn", text: "Asked you." }],
      files: [{ name: "layout.md", path: "layout.md", size: 40, modifiedMs: 100 }],
      workers: [
        {
          key: "worker:timer-check:w-1",
          name: "timer-check",
          agentId: "w-1",
          title: "Check the timer outputs",
          project: "garden-controller",
          status: "idle",
          archived: false,
          report: { state: "done", text: "Outlet 2 is free" },
          pendingPermissions: 0,
          cwd: "/wt/timer-check",
          updatedAt: "2026-12-30T14:00:00Z",
          hasBrief: true,
          briefPath: "workers/timer-check/brief.md",
          hasReport: true,
          reportPath: "workers/timer-check/report.md",
        },
        {
          key: "worker:valve-perm:w-2",
          name: "valve-perm",
          agentId: "w-2",
          title: "Test valve relay",
          project: "garden-controller",
          status: "idle",
          archived: false,
          report: null,
          pendingPermissions: 1,
          cwd: "/wt/valve-perm",
          updatedAt: "2026-12-30T14:01:00Z",
          hasBrief: false,
          briefPath: null,
          hasReport: false,
          reportPath: null,
        },
      ],
      agentArchived: false,
    };

    const openedAgents: string[] = [];
    let tree!: ReturnType<typeof create>;
    act(() => {
      tree = create(
        createElement(TasksScreen, {
          theme: THEME,
          layout: { compact: false, platform: "web" },
          params: { id: "t-q" },
          openScreen() {},
          navigation: {
            openAgent({ agentId }: { agentId: string }) {
              openedAgents.push(agentId);
            },
            openWorkspace() {},
          },
        } as never),
      );
    });
    expect(button(tree, "Details")).toBeDefined();
    expect(button(tree, "Hide details")).toBeUndefined();
    const initialText = collectText(tree.toJSON());
    expect(initialText).toContain("Needs you");
    expect(initialText).toContain("Plan the raised-bed irrigation");
    expect(initialText).toContain("Drip line or soaker hose?");
    expect(initialText).toContain("Drip");
    expect(initialText).toContain("Later");
    expect(initialText).toContain("Add");
    expect(initialText).not.toContain("Workers");
    expect(initialText).not.toContain("Check the timer outputs");
    expect(initialText).not.toContain("report.md");
    expect(initialText).not.toContain("brief.md");
    expect(tree.root.findAllByType("AgentChat" as never)).toHaveLength(1);

    act(() => {
      button(tree, "Details")!.props.onPress();
    });
    expect(button(tree, "Hide details")).toBeDefined();
    const text = collectText(tree.toJSON());
    expect(text).toContain("Workers");
    expect(text).toContain("Check the timer outputs");
    expect(text).toContain("Outlet 2 is free");
    expect(text).toContain("garden-controller");
    expect(text).toContain("needs input");
    expect(text).toContain("report.md");
    expect(text).toContain("brief.md");

    // Change model and Open in Paseo sit behind the header's `⋯`.
    act(() => {
      button(tree, "Task actions")!.props.onPress();
    });
    expect(button(tree, "Change model")).toBeDefined();
    expect(button(tree, "Open in Paseo")).toBeDefined();

    // Click report.md -> opens read-only Modal for workers/timer-check/report.md
    const reportBtn = tree.root.findAllByType("Pressable" as never).find(
      (node) => node.props.accessibilityLabel === "Preview workers/timer-check/report.md",
    );
    expect(reportBtn).toBeDefined();
    act(() => {
      reportBtn!.props.onPress();
    });
    const modals = tree.root.findAllByType("Modal" as never);
    expect(modals.some((modal) => modal.props.title === "workers/timer-check/report.md")).toBe(true);

    // Click Open in Paseo on the permission-blocked worker
    const openWorkerBtn = tree.root.findAllByType("Pressable" as never).find(
      (node) => node.props.accessibilityLabel === "Open worker Test valve relay in Paseo",
    );
    expect(openWorkerBtn).toBeDefined();
    act(() => {
      openWorkerBtn!.props.onPress();
    });
    expect(openedAgents).toEqual(["w-2"]);
  });

  it("formats worker display states accurately", () => {
    const base = {
      key: "k",
      name: "w",
      agentId: "a",
      title: "Worker",
      project: null,
      status: "idle" as const,
      archived: false,
      report: null,
      pendingPermissions: 0,
      cwd: null,
      updatedAt: null,
      hasBrief: false,
      briefPath: null,
      hasReport: false,
      reportPath: null,
    };
    expect(taskWorkerDisplay(THEME, { ...base, pendingPermissions: 2 }).label).toBe("needs input");
    expect(taskWorkerDisplay(THEME, { ...base, pendingPermissions: 2 }).needsPermission).toBe(true);
    expect(taskWorkerDisplay(THEME, { ...base, status: "error" }).label).toBe("failed");
    expect(taskWorkerDisplay(THEME, { ...base, status: "running" }).running).toBe(true);
    expect(taskWorkerDisplay(THEME, { ...base, status: "running" }).label).toBe("working");
    expect(taskWorkerDisplay(THEME, { ...base, report: { state: "done", text: "ok" } }).label).toBe("done");
    expect(taskWorkerDisplay(THEME, { ...base, report: { state: "blocked", text: "need key" } }).label).toBe("blocked");
    expect(taskWorkerDisplay(THEME, { ...base, report: { state: "needs-decision", text: "pick one" } }).label).toBe("needs input");
    expect(taskWorkerDisplay(THEME, { ...base, report: { state: "paused", text: "hold" } }).label).toBe("paused");
    expect(taskWorkerDisplay(THEME, { ...base, report: { state: "failed", text: "boom" } }).label).toBe("failed");
    expect(taskWorkerDisplay(THEME, { ...base, report: { state: "resolved", text: "fixed" } }).label).toBe("resolved");
    expect(taskWorkerDisplay(THEME, { ...base, agentId: null, status: null, hasReport: true }).label).toBe("done");
    expect(taskWorkerDisplay(THEME, { ...base, agentId: null, status: null, hasReport: false }).label).toBe("recorded");
    expect(taskWorkerDisplay(THEME, { ...base, status: "closed", archived: true }).label).toBe("closed");
    expect(taskWorkerDisplay(THEME, base).label).toBe("idle");
  });

  it("omits AgentChat on done, cancelled, and archived tasks so Unarchive cannot bypass Reopen", () => {
    for (const variant of [
      { lifecycle: "done" as const, state: "done" as const, agentArchived: false },
      { lifecycle: "cancelled" as const, state: "cancelled" as const, agentArchived: false },
      { lifecycle: "open" as const, state: "waiting" as const, agentArchived: true },
    ]) {
      const closedTask = {
        ...sampleOverview.tasks[0]!,
        agentId: "agent-arch",
        lifecycle: variant.lifecycle,
        state: variant.state,
      };
      mockState.overview = { ...sampleOverview, tasks: [closedTask] };
      mockState.detail = {
        task: closedTask,
        brief: "Done task.",
        steps: [],
        updates: [],
        files: [],
        workers: [],
        agentArchived: variant.agentArchived,
      };
      let tree!: ReturnType<typeof create>;
      act(() => {
        tree = create(
          createElement(TasksScreen, {
            theme: THEME,
            layout: { compact: false, platform: "web" },
            params: { id: "t-q" },
            openScreen() {},
            navigation: { openAgent() {}, openWorkspace() {} },
          } as never),
        );
      });
      expect(tree.root.findAllByType("AgentChat" as never)).toHaveLength(0);
    }
  });

  it("renders Start for queued tasks and Try again + Delete for failed starting tasks", () => {
    const queuedTask = task("t-que", "garden", "Queued task", { lifecycle: "queued", state: "queued" });
    mockState.overview = { ...sampleOverview, tasks: [queuedTask] };
    mockState.detail = { task: queuedTask, brief: "Do later.", steps: [], updates: [], files: [], workers: [], agentArchived: false };
    let queuedTree!: ReturnType<typeof create>;
    act(() => {
      queuedTree = create(
        createElement(TasksScreen, {
          theme: THEME,
          layout: { compact: false, platform: "web" },
          params: { id: "t-que" },
          openScreen() {},
        } as never),
      );
    });
    expect(collectText(queuedTree.toJSON())).toContain("Start");
    expect(queuedTree.root.findAllByType("AgentChat" as never)).toHaveLength(0);

    const failedTask = task("t-fail", "garden", "Failed task", {
      lifecycle: "starting",
      state: "needs-you",
      error: "auto mode rejected on Haiku",
    });
    mockState.overview = { ...sampleOverview, tasks: [failedTask] };
    mockState.detail = { task: failedTask, brief: "Start me.", steps: [], updates: [], files: [], workers: [], agentArchived: false };
    let failedTree!: ReturnType<typeof create>;
    act(() => {
      failedTree = create(
        createElement(TasksScreen, {
          theme: THEME,
          layout: { compact: false, platform: "web" },
          params: { id: "t-fail" },
          openScreen() {},
        } as never),
      );
    });
    const failedText = collectText(failedTree.toJSON());
    expect(failedText).toContain("auto mode rejected on Haiku");
    expect(failedText).toContain("Try again");
    expect(failedText).toContain("Delete");
    expect(failedTree.root.findAllByType("AgentChat" as never)).toHaveLength(0);
  });

  it("renders compact phone task page with Tasks back button", () => {
    mockState.overview = sampleOverview;
    mockState.detail = {
      task: sampleOverview.tasks[0]!,
      brief: "Water the raised beds.",
      steps: [{ text: "Choose the watering line", status: "in_progress", detail: null }],
      updates: [],
      files: [],
      workers: [
        {
          key: "worker:folder-only",
          name: "folder-only",
          agentId: null,
          title: "Check tap pressure",
          project: "garden-controller",
          status: null,
          archived: false,
          report: { state: "done", text: "Pressure OK at 40 psi" },
          pendingPermissions: 0,
          cwd: null,
          updatedAt: null,
          hasBrief: true,
          briefPath: "workers/folder-only/brief.md",
          hasReport: false,
          reportPath: null,
        },
      ],
      agentArchived: false,
    };
    let tree!: ReturnType<typeof create>;
    act(() => {
      tree = create(
        createElement(TasksScreen, {
          theme: THEME,
          layout: { compact: true, platform: "ios" },
          params: { id: "t-q" },
          openScreen() {},
        } as never),
      );
    });
    const text = collectText(tree.toJSON());
    expect(text).toContain("Tasks");
    expect(text).toContain("Plan the raised-bed irrigation");
    expect(text).toContain("Steps · 0 of 1");
    expect(text).toContain("Workers");
    expect(text).toContain("Check tap pressure");
    expect(text).toContain("Pressure OK at 40 psi");
    expect(text).toContain("brief.md");
    expect(text).not.toContain("Channel notes");
  });

  describe("clicking a channel name", () => {
    const twoChannels: TasksOverview = {
      ...sampleOverview,
      tasks: [
        ...sampleOverview.tasks,
        task("t-r", "general", "Read the meter", { state: "to-review" }),
        task("t-w", "general", "Sweep the shed", { state: "working" }),
      ],
    };

    function renderScreen(compact: boolean, params: Record<string, string>) {
      const opened: unknown[] = [];
      let tree!: ReturnType<typeof create>;
      act(() => {
        tree = create(
          createElement(TasksScreen, {
            theme: THEME,
            layout: { compact, platform: compact ? "ios" : "web" },
            params,
            openScreen(target: unknown) {
              opened.push(target);
            },
          } as never),
        );
      });
      return { tree, opened };
    }

    it.each([
      { layout: "wide", compact: false, agentId: null },
      { layout: "wide with chat", compact: false, agentId: "agent-live" },
      { layout: "compact", compact: true, agentId: null },
      { layout: "compact with chat", compact: true, agentId: "agent-live" },
    ])("on the task page returns to the list filtered to it ($layout)", ({ compact, agentId }) => {
      const open = { ...twoChannels.tasks[0]!, agentId };
      mockState.overview = { ...twoChannels, tasks: [open, ...twoChannels.tasks.slice(1)] };
      mockState.detail = { task: open, brief: "", steps: [], updates: [], files: [], workers: [], agentArchived: false };
      const { tree, opened } = renderScreen(compact, { id: "t-q" });

      // In the split view the list pane has its own targets; the task page's is rendered after them.
      const header = tree.root.findByType(TaskPage);
      act(() => {
        header
          .findAllByType("Pressable" as never)
          .find((node) => node.props.accessibilityLabel === "Show tasks in Garden")!
          .props.onPress();
      });

      expect(opened).toEqual([{ screenId: "tasks", params: { channel: "garden" } }]);
      expect(button(tree, "Task actions")).toBeUndefined();
      expect(button(tree, "Filter channels, currently Garden")).toBeDefined();
      expect(collectText(tree.toJSON())).not.toContain("Read the meter");

      // openScreen pushes a new Tasks screen, so the filter has to come back from params.
      act(() => tree.unmount());
      const again = renderScreen(compact, { channel: "garden" });
      expect(button(again.tree, "Filter channels, currently Garden")).toBeDefined();
      expect(collectText(again.tree.toJSON())).not.toContain("Read the meter");
      act(() => again.tree.unmount());
    });

    it.each([
      { from: "a section heading", name: "General", index: 0 },
      { from: "a To review row", name: "General", index: 1 },
      { from: "a Needs you row", name: "Garden", index: 0 },
    ])("on $from filters the list without opening a task", ({ name, index }) => {
      mockState.overview = twoChannels;
      const { tree, opened } = renderScreen(false, {});
      const targets = tree.root
        .findAllByType("Pressable" as never)
        .filter((node) => node.props.accessibilityLabel === `Show tasks in ${name}`);
      // Rows come before the sections, so Garden's first is its row and General's last is its heading.
      const target = name === "General" && index === 0 ? targets.at(-1)! : targets[0]!;

      act(() => {
        target.props.onPress();
      });

      expect(opened).toEqual([]);
      expect(button(tree, `Filter channels, currently ${name}`)).toBeDefined();
      // The filtered channel's heading and rows no longer offer the filter already in force.
      expect(button(tree, `Show tasks in ${name}`)).toBeUndefined();
    });

    it("keeps the label's button outside the row's, which still opens the task", () => {
      mockState.overview = twoChannels;
      const { tree, opened } = renderScreen(false, {});
      const row = tree.root
        .findAllByType("Pressable" as never)
        .find((node) => String(node.props.accessibilityLabel).startsWith("Read the meter"))!;

      expect(row.findAll((node) => node.props.accessibilityLabel === "Show tasks in General" && node !== row)).toEqual([]);
      act(() => {
        row.props.onPress();
      });
      expect(opened).toEqual([{ screenId: "tasks", params: { id: "t-r" } }]);
    });
  });

  it("renders read-only channel notes on TaskPage when channelNotes is present", () => {
    mockState.overview = sampleOverview;
    mockState.detail = {
      task: sampleOverview.tasks[0]!,
      brief: "Water the raised beds.",
      channelNotes: "- Tap timer is on outlet 2.",
      steps: [],
      updates: [],
      files: [],
      workers: [],
      agentArchived: false,
    };
    let tree!: ReturnType<typeof create>;
    act(() => {
      tree = create(
        createElement(TasksScreen, {
          theme: THEME,
          layout: { compact: false, platform: "web" },
          params: { id: "t-q" },
          openScreen() {},
        } as never),
      );
    });
    const text = collectText(tree.toJSON());
    expect(text).toContain("Channel notes · Garden");
    expect(text).toContain("Tap timer is on outlet 2.");
  });

  it("does not render an Also in sibling-tasks card in TaskPage details", () => {
    const summary = {
      state: "working" as const,
      hold: null,
      actions: [],
      waitingOn: null,
      prs: [],
      repos: [{ name: "garden-controller", branch: null }],
      updated: null,
      goal: "",
      now: "",
      decisions: "",
      forOtherTasks: "",
    };
    const sibling = task("t-sib", "garden", "Mulch the paths", { summary });
    for (const agentId of [null, "agent-live"]) {
      for (const compact of [false, true]) {
        const current = task("t-cur", "garden", "Plan irrigation", { summary, agentId });
        mockState.overview = { ...sampleOverview, tasks: [current, sibling] };
        mockState.detail = {
          task: current,
          brief: "Water the raised beds.",
          channelNotes: "- Tap timer is on outlet 2.",
          steps: [],
          updates: [],
          files: [],
          workers: [],
          agentArchived: false,
        };
        let tree!: ReturnType<typeof create>;
        act(() => {
          tree = create(
            createElement(TaskPage, {
              theme: THEME,
              compact,
              taskId: current.id,
              channels: sampleOverview.channels,
              allTasks: [current, sibling],
              pollSeconds: 5,
              onBack() {},
              onSelectChannel() {},
            }),
          );
        });
        const root = tree.root.findAll((node) => node.type === ("View" as never) && node.props.onLayout)[0]!;
        act(() => {
          root.props.onLayout({ nativeEvent: { layout: { width: 900, height: 700 } } });
        });
        if (agentId !== null) {
          const details = button(tree, "Details");
          if (details) act(() => details.props.onPress());
        }
        const text = collectText(tree.toJSON());
        expect(text).toContain("Channel notes · Garden");
        expect(text).not.toContain("Also in");
        expect(text).not.toContain("same repository");
        expect(text).not.toContain("Mulch the paths");
        act(() => tree.unmount());
      }
    }
  });

  it("offers Nudge on a stalled task only, and says why task pull requests are not watched", async () => {
    const stalled = task("t-stall", "garden", "Order the drip line", { state: "waiting", detail: "stalled", stalled: true });
    mockState.overview = {
      ...sampleOverview,
      tasks: [stalled],
      prWatchWarning: "watches/pr-watch is your own edited copy, so task pull requests are not watched.",
    };
    mockState.detail = {
      task: stalled,
      brief: "Order it.",
      steps: [],
      updates: [],
      files: [],
      workers: [],
      agentArchived: false,
    };
    mockState.calls = [];
    mockState.rpc = () => ({});
    const render = () => {
      let tree!: ReturnType<typeof create>;
      act(() => {
        tree = create(
          createElement(TasksScreen, {
            theme: THEME,
            layout: { compact: false, platform: "web" },
            params: { id: "t-stall" },
            openScreen() {},
          } as never),
        );
      });
      return tree;
    };
    const nudgeButtons = (tree: ReturnType<typeof create>) =>
      tree.root.findAll((node) => node.type === ("Pressable" as never) && node.props.accessibilityLabel === "Nudge");

    const tree = render();
    const text = collectText(tree.toJSON());
    expect(text).toContain("Waiting · stalled");
    expect(text).toContain("Stalled");
    expect(text).toContain("task pull requests are not watched");
    act(() => {
      nudgeButtons(tree)[0]!.props.onPress();
    });
    expect(mockState.calls).toContainEqual(["firstmate.tasks.nudge", { id: "t-stall" }]);

    mockState.detail = { ...mockState.detail, task: { ...stalled, detail: "Busy.", stalled: false } };
    expect(nudgeButtons(render())).toEqual([]);
  });

  describe("lifecycle controls", () => {
    function renderTaskPage(current: TaskListItem, detail: Partial<TaskDetail> = {}, compact = false) {
      mockState.overview = { ...sampleOverview, tasks: [current] };
      mockState.detail = {
        task: current,
        brief: "Water the raised beds.",
        steps: [],
        updates: [],
        files: [],
        workers: [],
        agentArchived: false,
        ...detail,
      };
      let tree!: ReturnType<typeof create>;
      act(() => {
        tree = create(
          createElement(TasksScreen, {
            theme: THEME,
            layout: { compact, platform: "web" },
            params: { id: current.id },
            openScreen() {},
            navigation: { openAgent() {}, openWorkspace() {} },
          } as never),
        );
      });
      return tree;
    }

    const HEADER = ["Start", "Move to…", "Pause", "Resume", "Done", "Reopen"];
    const MENU = ["Change model", "Restart agent", "Cancel task", "Delete task"];

    it("offers the buttons that fit each lifecycle, wide and compact", () => {
      const expected = {
        queued: { header: ["Start", "Move to…"], menu: ["Change model", "Cancel task"] },
        open: { header: ["Move to…", "Pause", "Done"], menu: ["Change model", "Restart agent", "Cancel task"] },
        paused: { header: ["Move to…", "Resume", "Done"], menu: ["Change model", "Restart agent", "Cancel task"] },
        done: { header: ["Move to…", "Reopen"], menu: ["Delete task"] },
        cancelled: { header: ["Move to…", "Reopen"], menu: ["Delete task"] },
      } as const;
      for (const compact of [false, true]) {
        for (const [lifecycle, want] of Object.entries(expected)) {
          const current = task("t-l", "garden", "A task", {
            lifecycle: lifecycle as TaskListItem["lifecycle"],
            state: "waiting",
          });
          const tree = renderTaskPage(current, {}, compact);
          expect([lifecycle, HEADER.filter((label) => button(tree, label))]).toEqual([lifecycle, want.header]);
          act(() => {
            button(tree, "Task actions")!.props.onPress();
          });
          expect([lifecycle, MENU.filter((label) => button(tree, label))]).toEqual([lifecycle, want.menu]);
          act(() => tree.unmount());
        }
      }
    });

    it("hides the composer and the action buttons while a task is moving", () => {
      const current = task("t-mv", "garden", "A task", {
        lifecycle: "moving",
        state: "waiting",
        detail: "Moving to #general",
        agentId: "agent-live",
      });
      const tree = renderTaskPage(current);
      expect(tree.root.findAllByType("AgentChat" as never)).toHaveLength(0);
      expect(button(tree, "Move to…")).toBeUndefined();
      expect(button(tree, "Task actions")).toBeUndefined();
      expect(button(tree, "Pause")).toBeUndefined();
      expect(button(tree, "Done")).toBeUndefined();
      expect(button(tree, "Try again")).toBeUndefined();
      const text = collectText(tree.toJSON());
      expect(text).toContain("Moving");
      expect(text).toContain("buttons stay off");
      expect(text).toContain("Moving to #general");
    });

    it("asks which channel, then starts the move", async () => {
      const current = task("t-m", "garden", "A task");
      mockState.replies["firstmate.tasks.move"] = {
        task: { ...current, lifecycle: "moving", detail: "Moving to #general" },
        accepted: true,
        warnings: [],
      };
      const tree = renderTaskPage(current);
      act(() => {
        button(tree, "Move to…")!.props.onPress();
      });
      act(() => {
        button(tree, "Move to General")!.props.onPress();
      });
      await act(async () => {
        button(tree, "Move")!.props.onPress();
      });
      expect(mockState.calls).toEqual([
        ["firstmate.tasks.create", { channel: "general", awaitBrief: true, brief: "", later: false, from: "screen" }],
        ["firstmate.tasks.move", { id: "t-m", to: "general" }],
      ]);
    });

    it("asks before Cancel, and lists what Cancel kept", async () => {
      const current = task("t-c", "garden", "A task");
      mockState.replies["firstmate.tasks.cancel"] = {
        task: { ...current, lifecycle: "cancelled" },
        kept: [{ path: "/w/t-c", reasons: ["uncommitted changes: notes.txt"] }],
        warnings: [],
      };
      const tree = renderTaskPage(current);
      act(() => {
        button(tree, "Task actions")!.props.onPress();
      });
      act(() => {
        button(tree, "Cancel task")!.props.onPress();
      });
      expect(mockState.calls).toEqual([
        ["firstmate.tasks.create", { channel: "general", awaitBrief: true, brief: "", later: false, from: "screen" }],
      ]);
      expect(collectText(tree.toJSON())).toContain("Every branch is kept");
      await act(async () => {
        button(tree, "Cancel task")!.props.onPress();
      });
      expect(mockState.calls).toEqual([
        ["firstmate.tasks.create", { channel: "general", awaitBrief: true, brief: "", later: false, from: "screen" }],
        ["firstmate.tasks.cancel", { id: "t-c" }],
      ]);
      expect(collectText(tree.toJSON())).toContain("/w/t-c: uncommitted changes: notes.txt");
    });

    it("lists every reason Done was refused until it is dismissed", async () => {
      const current = task("t-d", "garden", "A task");
      mockState.replies["firstmate.tasks.done"] = {
        task: current,
        done: false,
        blocking: ["/w/t-d: uncommitted changes: a.txt", "app task/t-d: 2 unlanded commits"],
        warnings: [],
      };
      const tree = renderTaskPage(current);
      await act(async () => {
        button(tree, "Done")!.props.onPress();
      });
      const text = collectText(tree.toJSON());
      expect(text).toContain("Not done");
      expect(text).toContain("/w/t-d: uncommitted changes: a.txt");
      expect(text).toContain("app task/t-d: 2 unlanded commits");
      act(() => {
        button(tree, "Dismiss")!.props.onPress();
      });
      expect(collectText(tree.toJSON())).not.toContain("Not done");
    });

    it("shows what a cancelled task still has, and why it cannot be deleted", async () => {
      const current = task("t-k", "garden", "A task", { lifecycle: "cancelled", state: "cancelled" });
      mockState.replies["firstmate.tasks.delete"] = {
        id: "t-k",
        trashed: null,
        blocking: ["/w/t-k: the worktree is still there"],
      };
      const tree = renderTaskPage(current, {
        remaining: {
          worktrees: [{ path: "/w/t-k", branch: "task/t-k", reasons: ["uncommitted changes: a.txt"] }],
          workers: [],
        },
      });
      expect(collectText(tree.toJSON())).toContain("/w/t-k (task/t-k): uncommitted changes: a.txt");
      act(() => {
        button(tree, "Task actions")!.props.onPress();
      });
      act(() => {
        button(tree, "Delete task")!.props.onPress();
      });
      await act(async () => {
        button(tree, "Delete task")!.props.onPress();
      });
      expect(collectText(tree.toJSON())).toContain("Not deleted");
    });
  });
});

describe("Suggested and Scheduled on the Tasks list", () => {
  const suggestion = { label: "Update the runner", prompt: "Update web-shop's test runner." };
  const overview: TasksOverview = {
    supported: true,
    initialized: true,
    tasksRoot: "/tasks",
    channels: [channel("general", "General"), channel("garden", "Garden")],
    tasks: [],
    needsUser: 0,
    brokenChannels: [],
    brokenTasks: [],
    suggestions: [suggestion],
    scheduled: [
      {
        name: "backups",
        title: "Check the backups ran",
        channel: "general",
        schedule: "0 9 * * 1",
        enabled: true,
        nextRunAt: "2027-01-04T09:00:00Z",
        lastRunAt: null,
        invalid: null,
        problem: null,
        openTaskId: null,
        openTaskState: null,
      },
      {
        name: "water",
        title: "Water check",
        channel: "garden",
        schedule: "@daily",
        enabled: false,
        nextRunAt: "2027-01-01T00:00:00Z",
        lastRunAt: null,
        invalid: null,
        problem: "no channel garden",
        openTaskId: "t-open",
        openTaskState: "working",
      },
    ],
  };

  function render() {
    let tree!: ReturnType<typeof create>;
    act(() => {
      tree = create(
        createElement(TasksScreen, {
          theme: THEME,
          layout: { compact: false },
          params: {},
          openScreen: () => {},
        } as never),
      );
    });
    return tree;
  }

  const press = async (tree: ReturnType<typeof create>, label: string) => {
    const [button] = tree.root.findAll(
      (node) => String(node.type) === "Pressable" && node.props.accessibilityLabel === label,
    );
    expect(button, label).toBeDefined();
    act(() => {
      button!.props.onPress();
    });
    // Not an async `act`: it waits on every tree the earlier tests left mounted.
    await new Promise((resolve) => setTimeout(resolve, 0));
    act(() => {});
  };

  const names = () => mockState.calls.map(([name]) => name);

  it("shows both sections with each watch's switch, channel, failure and open task", () => {
    mockState.overview = overview;
    const text = collectText(render().toJSON());
    expect(text).toContain("Suggested1");
    expect(text).toContain("Update the runner");
    expect(text).toContain("Scheduled2");
    expect(text).toMatch(/On · Next run .* in General/);
    expect(text).toContain("Off · In Garden");
    expect(text).toContain("Last run failed: no channel garden");
    expect(text).toContain("Task open · Working");
  });

  it("starts a task in General from a suggestion, then dismisses it", async () => {
    mockState.overview = overview;
    mockState.rpc = (name) =>
      name === "firstmate.tasks.create"
        ? { task: task("t-new", "general", suggestion.label) }
        : { suggestions: [] };
    await press(render(), `Start a task: ${suggestion.label}`);
    expect(mockState.calls[0]).toEqual([
      "firstmate.tasks.create",
      { channel: "general", awaitBrief: true, brief: "", later: false, from: "screen" },
    ]);
    expect(mockState.calls[1]).toEqual([
      "firstmate.tasks.create",
      { channel: "general", title: suggestion.label, brief: suggestion.prompt, later: false, from: "suggestion" },
    ]);
    expect(mockState.calls[2]).toEqual(["firstmate.suggestion.remove", suggestion]);
  });

  it("keeps the suggestion when the task cannot be made", async () => {
    mockState.overview = overview;
    mockState.rpc = () => {
      throw new Error("channel general is archived");
    };
    await press(render(), `Start a task: ${suggestion.label}`);
    expect(names()).toEqual(["firstmate.tasks.create", "firstmate.tasks.create"]);
  });

  it("dismisses without creating a task", async () => {
    mockState.overview = overview;
    mockState.rpc = () => ({ suggestions: [] });
    await press(render(), `Dismiss suggestion: ${suggestion.label}`);
    expect(mockState.calls).toEqual([
      ["firstmate.tasks.create", { channel: "general", awaitBrief: true, brief: "", later: false, from: "screen" }],
      ["firstmate.suggestion.remove", suggestion],
    ]);
  });

  it("switches a watch off through the board's own RPC, at once", async () => {
    mockState.overview = overview;
    const tree = render();
    await press(tree, "Check the backups ran is on; switch it off");
    expect(mockState.calls).toEqual([
      ["firstmate.tasks.create", { channel: "general", awaitBrief: true, brief: "", later: false, from: "screen" }],
      ["firstmate.watch.toggle", { name: "backups", enabled: false }],
    ]);
    expect(collectText(tree.toJSON())).toContain("Off · In General");
  });

  it("says when a coming run is, in the reader's words", () => {
    const now = new Date(2026, 11, 30, 8, 0).getTime();
    const label = (...parts: [number, number, number, number, number]) => nextRunLabel(new Date(...parts).toISOString(), now);
    expect(label(2026, 11, 30, 9, 0)).toBe("today 09:00");
    expect(label(2026, 11, 31, 9, 5)).toBe("tomorrow 09:05");
    expect(label(2027, 0, 4, 9, 0)).toBe("Monday 09:00");
    expect(label(2027, 0, 12, 9, 0)).toBe("12 Jan 2027 09:00");
    expect(nextRunLabel("not a date", now)).toBe("");
  });
});

describe("workers on other machines", () => {
  const remoteWorker = {
    key: "worker:pump:w-r",
    name: "pump",
    agentId: "w-r",
    title: "Check the pump",
    project: "garden-controller",
    status: "running" as const,
    archived: false,
    report: null,
    pendingPermissions: 0,
    cwd: "/remote/wt",
    updatedAt: "2026-12-30T14:00:00Z",
    hasBrief: true,
    briefPath: "workers/pump/brief.md",
    hasReport: false,
    reportPath: null,
    serverId: "srv_laptop",
    hostName: "laptop",
    hostOnline: true,
  };

  function render(waiting: TaskListItem, worker: unknown, opened: unknown[], compact = false) {
    mockState.overview = {
      supported: true,
      initialized: true,
      tasksRoot: "/tasks",
      channels: [channel("general", "General")],
      tasks: [waiting],
      needsUser: 0,
      brokenChannels: [],
      brokenTasks: [],
      suggestions: [],
      scheduled: [],
    };
    mockState.detail = {
      task: waiting,
      brief: "Water the beds.",
      steps: [],
      updates: [],
      files: [],
      workers: [worker],
      agentArchived: false,
    } as TaskDetail;
    let tree!: ReturnType<typeof create>;
    act(() => {
      tree = create(
        createElement(TasksScreen, {
          theme: THEME,
          layout: { compact, platform: "web" },
          params: compact ? {} : { id: waiting.id },
          openScreen() {},
          navigation: {
            openAgent(input: unknown) {
              opened.push(input);
            },
            openWorkspace() {},
          },
        } as never),
      );
    });
    return tree;
  }

  function openWorker(tree: ReturnType<typeof create>): void {
    const button = tree.root
      .findAllByType("Pressable" as never)
      .find((node) => node.props.accessibilityLabel === "Open worker Check the pump in Paseo");
    act(() => {
      button!.props.onPress();
    });
  }

  it("opens a remote worker on its own host", () => {
    const opened: unknown[] = [];
    const tree = render(task("t-r", "general", "Water", { state: "working" }), remoteWorker, opened);
    expect(collectText(tree.toJSON())).toContain("on laptop");
    openWorker(tree);
    expect(opened).toEqual([{ agentId: "w-r", serverId: "srv_laptop" }]);
  });

  it("shows Waiting: <machine> offline on the list, the page and the Workers card", () => {
    const waiting = task("t-r", "general", "Water", { detail: "Waiting: laptop offline" });
    const offline = { ...remoteWorker, status: null, hostOnline: false };

    const wide = collectText(render(waiting, offline, []).toJSON());
    // The list row, the page's state line and the worker card each say it once, never "Waiting · Waiting".
    expect(wide.split("Waiting: laptop offline").length - 1).toBeGreaterThanOrEqual(3);
    expect(wide).not.toContain("Waiting · Waiting");
    expect(wide).toContain("offline");

    const phone = render(waiting, offline, [], true);
    expect(collectText(phone.toJSON())).toContain(": laptop offline");

    const display = taskWorkerDisplay(THEME, offline);
    expect(display).toMatchObject({ label: "offline", running: false, subtitle: "Waiting: laptop offline" });
    expect(taskWorkerDisplay(THEME, { ...offline, report: { state: "done", text: "pumped" } }).label).toBe("done");
  });
});

describe("iOS keyboard and embedded AgentChat layout", () => {
  const WINDOW_NODE = {
    measureInWindow: (done: (x: number, y: number, w: number, h: number) => void) => done(0, 0, 400, 800),
  };

  function flattenStyle(style: unknown): Record<string, unknown> {
    if (Array.isArray(style)) {
      return Object.assign({}, ...style.filter(Boolean).map((entry) => flattenStyle(entry)));
    }
    if (style && typeof style === "object") return style as Record<string, unknown>;
    return {};
  }

  function emitKeyboard(name: string, event: unknown): void {
    for (const listener of [...(mockState.keyboardListeners[name] ?? [])]) {
      listener(event);
    }
  }

  const liveTask = task("t-kb", "garden", "Fix image paste clipping", {
    agentId: "agent-live",
    provider: "claude",
    model: "claude-sonnet-4-5",
    state: "working",
    detail: "Investigating composer height",
    summary: {
      state: "working",
      hold: null,
      actions: [],
      waitingOn: null,
      prs: [],
      repos: [{ name: "paseo-plugins", branch: "task/kb" }],
      updated: "2026-12-30T14:00:00Z",
      goal: "Keep AgentChat composer controls visible on iOS.",
      now: "Verifying keyboard behavior.",
      decisions: "",
      forOtherTasks: "",
    },
  });

  const liveOverview: TasksOverview = {
    supported: true,
    initialized: true,
    tasksRoot: "/tasks",
    channels: [
      channel("garden", "Garden", { icon: "sprout", purpose: "Raised beds." }),
      channel("general", "General", { icon: "inbox" }),
    ],
    tasks: [liveTask],
    needsUser: 0,
    brokenChannels: [],
    brokenTasks: [],
    suggestions: [],
    scheduled: [],
  };

  const liveDetail: TaskDetail = {
    task: liveTask,
    brief: "Fix iOS keyboard layout.",
    steps: [{ text: "Keep AgentChat stationary", status: "in_progress", detail: null }],
    updates: [],
    files: [],
    workers: [],
    agentArchived: false,
  };

  function findHostAncestor(
    node: { parent: unknown; type: unknown; props: Record<string, unknown> },
    type: string,
  ): { parent: unknown; type: unknown; props: Record<string, unknown>; findByType: (t: unknown) => { props: Record<string, unknown> } } {
    let cursor = node.parent as
      | { parent: unknown; type: unknown; props: Record<string, unknown>; findByType: (t: unknown) => { props: Record<string, unknown> } }
      | null;
    while (cursor !== null) {
      if (cursor.type === type) return cursor;
      cursor = cursor.parent as typeof cursor;
    }
    throw new Error(`No host <${type}> ancestor found`);
  }

  function findTestIdViews(tree: ReturnType<typeof create>, testID: string) {
    return tree.root.findAll((node) => node.type === ("View" as never) && node.props.testID === testID);
  }

  it("keeps TaskPage root unpadded, overlays detailsCards on iOS, skips LayoutAnimation, and folds details when the keyboard opens", () => {
    mockState.overview = liveOverview;
    mockState.detail = liveDetail;
    let tree!: ReturnType<typeof create>;
    act(() => {
      tree = create(
        createElement(TaskPage, {
          theme: THEME,
          compact: false,
          taskId: liveTask.id,
          channels: liveOverview.channels,
          allTasks: liveOverview.tasks,
          pollSeconds: 5,
          onBack() {},
          onSelectChannel() {},
          onSelectTask() {},
        } as never),
        { createNodeMock: () => WINDOW_NODE },
      );
    });

    expect(findTestIdViews(tree, "firstmate-task-details-overlay")).toHaveLength(0);
    expect(button(tree, "Details")).toBeDefined();
    expect(button(tree, "Hide details")).toBeUndefined();

    act(() => {
      button(tree, "Details")!.props.onPress();
    });
    expect(button(tree, "Hide details")).toBeDefined();

    const overlays = findTestIdViews(tree, "firstmate-task-details-overlay");
    expect(overlays).toHaveLength(1);
    const overlay = overlays[0]!;
    expect(flattenStyle(overlay.props.style)).toMatchObject({
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      maxHeight: "78%",
    });
    expect(collectText(overlay)).toContain("Keep AgentChat composer controls visible on iOS.");
    const chat = tree.root.findAll((node) => node.type === ("AgentChat" as never) && node.props.testID === "firstmate-task-chat")[0]!;
    const chatArea = findHostAncestor(overlay, "View");
    expect(chatArea).toBe(findHostAncestor(chat, "View"));
    expect(flattenStyle(chatArea.props.style)).toMatchObject({
      flex: 1,
      minHeight: 0,
      position: "relative",
    });

    const rootView = tree.root.findByType("View" as never);
    expect(flattenStyle(rootView.props.style).paddingBottom).toBeUndefined();

    act(() => {
      emitKeyboard("keyboardWillChangeFrame", { endCoordinates: { screenY: 420 }, duration: 250 });
    });

    expect(flattenStyle(rootView.props.style).paddingBottom).toBeUndefined();
    expect(mockState.layoutAnimations).toBe(0);
    expect(findTestIdViews(tree, "firstmate-task-details-overlay")).toHaveLength(0);
    const detailsBtn = button(tree, "Details");
    expect(detailsBtn).toBeDefined();

    act(() => {
      detailsBtn!.props.onPress();
    });
    expect(findTestIdViews(tree, "firstmate-task-details-overlay")).toHaveLength(1);
    act(() => tree.unmount());
  });

  it("resizes the task chat once the keyboard has closed, so a composer left raised is drawn again", () => {
    mockState.overview = liveOverview;
    mockState.detail = liveDetail;
    const hidden = () => act(() => emitKeyboard("keyboardDidHide", {}));
    const previousOs = Platform.OS;
    vi.useFakeTimers();
    try {
      for (const os of ["ios", "android"] as const) {
        (Platform as { OS: string }).OS = os;
        let tree!: ReturnType<typeof create>;
        act(() => {
          tree = create(
            createElement(TaskPage, {
              theme: THEME,
              compact: true,
              taskId: liveTask.id,
              channels: liveOverview.channels,
              allTasks: liveOverview.tasks,
              pollSeconds: 5,
              onBack() {},
              onSelectChannel() {},
              onSelectTask() {},
            } as never),
            { createNodeMock: () => WINDOW_NODE },
          );
        });
        const chat = () => tree.root.find((node) => (node.type as unknown) === "AgentChat");
        const padding = () => flattenStyle(findHostAncestor(chat(), "View").props.style).paddingRight;
        const mounted = chat();
        expect(padding()).toBe(0);

        hidden();
        expect(padding()).toBe(0);
        act(() => void vi.advanceTimersByTime(400));
        // Only iOS moves Paseo's composer with the native driver.
        expect(padding()).toBe(os === "ios" ? 1 : 0);
        hidden();
        act(() => void vi.advanceTimersByTime(400));
        expect(padding()).toBe(0);
        expect(chat()).toBe(mounted);
        act(() => tree.unmount());
      }
    } finally {
      (Platform as { OS: string }).OS = previousOs;
      vi.useRealTimers();
    }
  });

  it("hides live task details by default across compact and wide layouts and resets when taskId changes", () => {
    const previousOs = Platform.OS;
    const secondTask = task("t-kb-2", "garden", "Fix drawer scroll offset", {
      agentId: "agent-live-2",
      provider: "claude",
      model: "claude-sonnet-4-5",
      state: "working",
      detail: "Checking scroll bounds",
      summary: {
        state: "working",
        hold: null,
        actions: [],
        waitingOn: null,
        prs: [],
        repos: [{ name: "paseo-plugins", branch: "task/kb-2" }],
        updated: "2026-12-30T14:05:00Z",
        goal: "Second task details goal.",
        now: "Measuring drawer height.",
        decisions: "",
        forOtherTasks: "",
      },
    });
    const secondDetail: TaskDetail = {
      task: secondTask,
      brief: "Second task brief.",
      steps: [],
      updates: [],
      files: [],
      workers: [],
      agentArchived: false,
    };

    try {
      for (const os of ["ios", "web"] as const) {
        (Platform as { OS: string }).OS = os;
        for (const compact of [false, true]) {
          mockState.overview = liveOverview;
          mockState.detail = liveDetail;
          let tree!: ReturnType<typeof create>;
          act(() => {
            tree = create(
              createElement(TaskPage, {
                theme: THEME,
                compact,
                taskId: liveTask.id,
                channels: liveOverview.channels,
                allTasks: [liveTask, secondTask],
                pollSeconds: 5,
                onBack() {},
                onSelectChannel() {},
                onSelectTask() {},
              } as never),
              { createNodeMock: () => WINDOW_NODE },
            );
          });

          expect(button(tree, "Details")).toBeDefined();
          expect(button(tree, "Hide details")).toBeUndefined();
          expect(findTestIdViews(tree, "firstmate-task-details-overlay")).toHaveLength(0);
          expect(collectText(tree.toJSON())).not.toContain("Keep AgentChat composer controls visible on iOS.");
          act(() => tree.unmount());
        }
      }

      (Platform as { OS: string }).OS = "web";
      mockState.overview = { ...liveOverview, tasks: [liveTask, secondTask] };
      mockState.detail = liveDetail;
      const baseProps = {
        theme: THEME,
        compact: false,
        channels: liveOverview.channels,
        allTasks: [liveTask, secondTask],
        pollSeconds: 5,
        onBack() {},
        onSelectChannel() {},
        onSelectTask() {},
      };
      let tree!: ReturnType<typeof create>;
      act(() => {
        tree = create(
          createElement(TaskPage, { ...baseProps, taskId: liveTask.id } as never),
          { createNodeMock: () => WINDOW_NODE },
        );
      });

      act(() => {
        button(tree, "Details")!.props.onPress();
      });
      expect(button(tree, "Hide details")).toBeDefined();
      expect(collectText(tree.toJSON())).toContain("Keep AgentChat composer controls visible on iOS.");

      mockState.detail = secondDetail;
      act(() => {
        tree.update(createElement(TaskPage, { ...baseProps, taskId: secondTask.id } as never));
      });
      expect(button(tree, "Details")).toBeDefined();
      expect(button(tree, "Hide details")).toBeUndefined();
      const updatedText = collectText(tree.toJSON());
      expect(updatedText).toContain("Fix drawer scroll offset");
      expect(updatedText).not.toContain("Second task details goal.");
      expect(findTestIdViews(tree, "firstmate-task-details-overlay")).toHaveLength(0);
      act(() => tree.unmount());
    } finally {
      (Platform as { OS: string }).OS = previousOs;
    }
  });

  it("pads TasksScreen listPane above the iOS keyboard without padding the outer screen or TaskPage", () => {
    mockState.overview = liveOverview;
    mockState.detail = liveDetail;

    const findAddBar = (tree: ReturnType<typeof create>) => {
      const input = tree.root
        .findAllByType("TextInput" as never)
        .find((node) => node.props.placeholder === "Add a task…")!;
      return findHostAncestor(input, "View");
    };
    const findListPane = (tree: ReturnType<typeof create>) => findHostAncestor(findAddBar(tree), "View");

    let compactTree!: ReturnType<typeof create>;
    act(() => {
      compactTree = create(
        createElement(TasksScreen, {
          theme: THEME,
          layout: { compact: true, platform: "ios" },
          params: {},
          openScreen() {},
        } as never),
        { createNodeMock: () => WINDOW_NODE },
      );
    });

    // The text box shows only where a brief is typed here: a task queued for later.
    act(() => button(compactTree, "Queue for later")!.props.onPress());
    const addBar = findAddBar(compactTree);
    expect(flattenStyle(addBar.props.style).flexShrink).toBe(0);

    const listPane = findListPane(compactTree);
    const listScroll = listPane.findByType("ScrollView" as never);
    expect(flattenStyle(listScroll.props.style)).toMatchObject({ flex: 1, minHeight: 0 });
    const screenRoot = compactTree.root.findByType("View" as never);

    act(() => {
      emitKeyboard("keyboardWillChangeFrame", { endCoordinates: { screenY: 460 }, duration: 250 });
    });

    expect(flattenStyle(listPane.props.style).paddingBottom).toBe(340);
    expect(flattenStyle(screenRoot.props.style).paddingBottom).toBeUndefined();
    expect(mockState.layoutAnimations).toBeGreaterThan(0);

    act(() => {
      emitKeyboard("keyboardWillHide", { duration: 250 });
    });

    expect(flattenStyle(listPane.props.style).paddingBottom).toBeUndefined();
    act(() => compactTree.unmount());

    mockState.layoutAnimations = 0;
    let splitTree!: ReturnType<typeof create>;
    act(() => {
      splitTree = create(
        createElement(TasksScreen, {
          theme: THEME,
          layout: { compact: false, platform: "ios" },
          params: { id: liveTask.id },
          openScreen() {},
        } as never),
        { createNodeMock: () => WINDOW_NODE },
      );
    });

    act(() => button(splitTree, "Queue for later")!.props.onPress());
    const splitListPane = findListPane(splitTree);
    const splitScreenRoot = splitTree.root.findByType("View" as never);
    const splitTaskPageRoot = splitTree.root.findByType(TaskPage).findByType("View" as never);

    act(() => {
      emitKeyboard("keyboardWillChangeFrame", { endCoordinates: { screenY: 460 }, duration: 250 });
    });

    expect(flattenStyle(splitListPane.props.style).paddingBottom).toBe(340);
    expect(flattenStyle(splitScreenRoot.props.style).paddingBottom).toBeUndefined();
    expect(flattenStyle(splitTaskPageRoot.props.style).paddingBottom).toBeUndefined();

    act(() => {
      emitKeyboard("keyboardWillHide", { duration: 250 });
    });

    expect(flattenStyle(splitListPane.props.style).paddingBottom).toBeUndefined();
    act(() => splitTree.unmount());
  });
});

describe("TaskPage step spinner gating", () => {
  const steps = [
    { text: "Inspect bug", status: "completed" as const, detail: null },
    { text: "Patch StepRow", status: "in_progress" as const, detail: null },
    { text: "Open PR", status: "pending" as const, detail: null },
  ];

  function renderPage(current: TaskListItem, compact: boolean) {
    mockState.detail = {
      task: current,
      brief: "Fix the step indicator.",
      steps,
      updates: [],
      files: [],
      workers: [],
      agentArchived: false,
    };
    let tree!: ReturnType<typeof create>;
    act(() => {
      tree = create(
        createElement(TaskPage, {
          theme: THEME,
          compact,
          taskId: current.id,
          channels: [channel("garden", "Garden")],
          allTasks: [current],
          pollSeconds: 5,
          onBack() {},
          onSelectChannel() {},
          onSelectTask() {},
        }),
      );
    });
    return tree;
  }

  function stepTextNode(tree: ReturnType<typeof create>, label: string) {
    return tree.root.findAllByType("Text" as never).find((node) => collectText(node) === label);
  }

  function stepSpinners(tree: ReturnType<typeof create>) {
    return tree.root.findAllByType("ActivityIndicator" as never).filter((node) => {
      const style = node.props.style as { transform?: Array<{ scale?: number }> } | undefined;
      return style?.transform?.some((entry) => entry.scale === 15 / 20) === true;
    });
  }

  function stepCircleDots(tree: ReturnType<typeof create>) {
    return tree.root
      .findAllByType("Icon" as never)
      .filter((node) => node.props.name === "CircleDot" && node.props.size === 15);
  }

  it("spins the in_progress step when task.state is working on wide and compact layouts", () => {
    const workingTask = task("t-work", "garden", "Working task", {
      lifecycle: "open",
      state: "working",
      agentId: "agent-1",
    });

    for (const compact of [false, true]) {
      const tree = renderPage(workingTask, compact);
      const detailsBtn = button(tree, "Details");
      if (detailsBtn) {
        act(() => {
          detailsBtn.props.onPress();
        });
      }
      const renderedText = collectText(tree.toJSON());
      expect(renderedText).toContain("Patch StepRow");
      if (compact) {
        expect(renderedText).not.toContain("Inspect bug");
        expect(renderedText).not.toContain("Open PR");
      } else {
        expect(renderedText).toContain("Inspect bug");
        expect(renderedText).toContain("Open PR");
      }
      expect(stepSpinners(tree)).toHaveLength(1);
      expect(stepCircleDots(tree)).toHaveLength(0);
      expect(stepTextNode(tree, "Patch StepRow")?.props.style.fontWeight).toBe("600");
      act(() => tree.unmount());
    }
  });

  it("renders a static CircleDot and zero spinners when task.state is not working", () => {
    const nonWorkingStates: Array<{ state: TaskListItem["state"]; lifecycle: TaskListItem["lifecycle"]; agentId: string | null }> = [
      { state: "to-review", lifecycle: "open", agentId: "agent-1" },
      { state: "needs-you", lifecycle: "open", agentId: "agent-1" },
      { state: "waiting", lifecycle: "open", agentId: "agent-1" },
      { state: "paused", lifecycle: "paused", agentId: "agent-1" },
      { state: "queued", lifecycle: "queued", agentId: null },
      { state: "done", lifecycle: "done", agentId: "agent-1" },
      { state: "cancelled", lifecycle: "cancelled", agentId: "agent-1" },
    ];

    for (const { state, lifecycle, agentId } of nonWorkingStates) {
      const current = task(`t-${state}`, "garden", `Task ${state}`, { lifecycle, state, agentId });
      for (const compact of [false, true]) {
        const tree = renderPage(current, compact);
        expect(tree.root.findAllByType("ActivityIndicator" as never)).toHaveLength(0);
        const detailsBtn = button(tree, "Details");
        if (detailsBtn) {
          act(() => {
            detailsBtn.props.onPress();
          });
        }
        const renderedText = collectText(tree.toJSON());
        expect(renderedText).toContain("Patch StepRow");
        if (compact) {
          expect(renderedText).not.toContain("Inspect bug");
          expect(renderedText).not.toContain("Open PR");
        } else {
          expect(renderedText).toContain("Inspect bug");
          expect(renderedText).toContain("Open PR");
        }
        expect(tree.root.findAllByType("ActivityIndicator" as never)).toHaveLength(0);
        expect(stepCircleDots(tree)).toHaveLength(1);
        expect(stepTextNode(tree, "Patch StepRow")?.props.style.fontWeight).toBe("400");
        act(() => tree.unmount());
      }
    }
  });
});

describe("TaskPage decision options", () => {
  function summaryOf(hold: string, labels: string[]) {
    return {
      state: "question" as const,
      hold,
      actions: labels.map((label) => ({ label, prompt: `Use ${label}` })),
      waitingOn: null,
      prs: [],
      repos: [],
      updated: null,
      goal: "Water the beds.",
      now: "Asking.",
      decisions: "",
      forOtherTasks: "",
    };
  }

  function show(id: string, hold: string, labels: string[]) {
    const asking = task(id, "garden", "Plan irrigation", {
      agentId: "agent-1",
      state: "needs-you",
      summary: summaryOf(hold, labels),
    });
    mockState.detail = { task: asking, brief: null, steps: [], updates: [], files: [], workers: [] };
    return createElement(TaskPage, {
      theme: THEME,
      compact: false,
      pollSeconds: 5,
      taskId: id,
      channels: [channel("garden", "Garden")],
      allTasks: [asking],
      onBack() {},
      onSelectChannel() {},
      onSelectTask() {},
    });
  }

  function render(element: ReturnType<typeof show>) {
    let tree!: ReturnType<typeof create>;
    act(() => {
      tree = create(element);
    });
    return tree;
  }

  const prompts = () => mockState.calls.filter(([name]) => name === "firstmate.tasks.prompt");

  it("sends one prompt however it is pressed, and stays shut until the decision changes", async () => {
    let tree = render(show("t-once", "Drip or soaker?", ["Drip", "Soaker"]));
    const drip = button(tree, "Drip")!.props.onPress;
    const soaker = button(tree, "Soaker")!.props.onPress;
    await act(async () => {
      drip();
      drip();
      soaker();
    });
    expect(prompts()).toHaveLength(1);
    expect(button(tree, "Drip")!.props.disabled).toBe(true);
    expect(button(tree, "Soaker")!.props.disabled).toBe(true);
    expect(collectText(tree.toJSON())).toContain("Waiting for the reply");

    act(() => tree.unmount());
    tree = render(show("t-once", "Drip or soaker?", ["Drip", "Soaker"]));
    expect(button(tree, "Drip")!.props.disabled).toBe(true);

    act(() => tree.update(show("t-once", "Morning or evening?", ["Morning", "Evening"])));
    expect(button(tree, "Morning")!.props.disabled).toBe(false);
    await act(async () => button(tree, "Morning")!.props.onPress());
    expect(prompts()).toHaveLength(2);
  });

  it("opens the options again when the send fails", async () => {
    mockState.rpc = (name) => {
      if (name === "firstmate.tasks.prompt") throw new Error("offline");
      return {};
    };
    const tree = render(show("t-fail", "Drip or soaker?", ["Drip", "Soaker"]));
    await act(async () => button(tree, "Drip")!.props.onPress());
    expect(button(tree, "Drip")!.props.disabled).toBe(false);
    expect(button(tree, "Soaker")!.props.disabled).toBe(false);
  });

  it("offers to choose again when the agent leaves the question as it was", async () => {
    const tree = render(show("t-again", "Drip or soaker?", ["Drip", "Soaker"]));
    await act(async () => button(tree, "Drip")!.props.onPress());
    act(() => button(tree, "Choose again")!.props.onPress());
    await act(async () => button(tree, "Soaker")!.props.onPress());
    expect(prompts()).toHaveLength(2);
  });
});

describe("Add a task opens the chat", () => {
  const screen = async (overview: TasksOverview) => {
    mockState.overview = overview;
    let tree!: ReturnType<typeof create>;
    await act(async () => {
      tree = create(
        createElement(TasksScreen, { theme: THEME, layout: { compact: true, platform: "ios" }, params: {}, openScreen() {} } as never),
      );
    });
    return tree;
  };
  const overview: TasksOverview = {
    supported: true,
    initialized: true,
    tasksRoot: "/tasks",
    channels: [channel("general", "General")],
    tasks: [],
    needsUser: 0,
    brokenChannels: [],
    brokenTasks: [],
    suggestions: [],
    scheduled: [],
  };
  const addButton = (tree: ReturnType<typeof create>) => button(tree, "Add")!;
  const created = task("new-task-a1b2", "general", "New task", { agentId: "agent-new", awaitingBrief: true });
  const createPayload = ["firstmate.tasks.create", { channel: "general", awaitBrief: true, brief: "", later: false, from: "screen" }] as const;

  it("creates the task when the bar is shown and puts AgentChat in the bar", async () => {
    mockState.replies["firstmate.tasks.create"] = { task: created };
    const tree = await screen(overview);
    expect(collectText(tree.toJSON())).not.toContain("it opens the new task's chat");
    expect(collectText(tree.toJSON())).not.toContain("Add a task…");
    expect(tree.root.findAllByType("TextInput" as never)).toHaveLength(0);
    expect(mockState.calls.filter(([name]) => name === "firstmate.tasks.create")).toEqual([createPayload]);
    const chats = tree.root.findAllByType("AgentChat" as never);
    expect(chats).toHaveLength(1);
    expect(chats[0]?.props.agentId).toBe("agent-new");
    expect(chats[0]?.props.testID).toBe("firstmate-add-task-chat");
    expect(chats[0]?.props.composer).toBeUndefined();
    const slot = tree.root.findByProps({ testID: "firstmate-add-task-chat-slot" });
    expect(slot.findAll((node) => node.props.accessibilityLabel === "Queue for later")).toHaveLength(0);
    expect(slot.findAll((node) => node.props.accessibilityLabel === "Add")).toHaveLength(0);
    expect(button(tree, "Queue for later")).toBeDefined();
    expect(mockState.focusCalls).toEqual([]);
    act(() => tree.unmount());
  });

  it("does not create a second task while that chat is hosted", async () => {
    mockState.replies["firstmate.tasks.create"] = { task: created };
    const tree = await screen(overview);
    await act(async () => {
      tree.update(
        createElement(TasksScreen, { theme: THEME, layout: { compact: true, platform: "ios" }, params: {}, openScreen() {} } as never),
      );
      addButton(tree).props.onPress();
    });
    expect(mockState.calls.filter(([name]) => name === "firstmate.tasks.create")).toEqual([createPayload]);
    expect(tree.root.findAllByType("AgentChat" as never)).toHaveLength(1);
    act(() => tree.unmount());
  });

  it("shows the error when the chat cannot be started", async () => {
    mockState.rpc = () => {
      throw new Error("Request failed: desk offline requestType=plugin.rpc.invoke.request code=handler_error");
    };
    const tree = await screen(overview);
    expect(tree.root.findAllByType("AgentChat" as never)).toHaveLength(0);
    expect(collectText(tree.toJSON())).toContain("desk offline");
    mockState.replies["firstmate.tasks.create"] = { task: created };
    await act(async () => {
      addButton(tree).props.onPress();
    });
    expect(tree.root.findAllByType("AgentChat" as never)).toHaveLength(1);
    expect(mockState.calls.filter(([name]) => name === "firstmate.tasks.create")).toHaveLength(2);
    act(() => tree.unmount());
  });

  it("focuses the embed on the web and does not open the agent tab", async () => {
    const previous = Platform.OS;
    (Platform as { OS: string }).OS = "web";
    const focus = vi.fn();
    const input = { tagName: "TEXTAREA", focus };
    vi.stubGlobal("document", {
      querySelector(selector: string) {
        return selector === '[data-testid="firstmate-add-task-chat"]'
          ? { querySelector: () => input }
          : null;
      },
    });
    mockState.replies["firstmate.tasks.create"] = { task: created };
    try {
      const tree = await screen(overview);
      expect(focus).toHaveBeenCalled();
      expect(mockState.focusCalls).toEqual([]);
      act(() => tree.unmount());
    } finally {
      (Platform as { OS: string }).OS = previous;
      vi.unstubAllGlobals();
    }
  });

  const barChats = (tree: ReturnType<typeof create>) =>
    tree.root.findAll((node) => node.type === ("AgentChat" as never) && node.props.testID === "firstmate-add-task-chat");
  const creates = () => mockState.calls.filter(([name]) => name === "firstmate.tasks.create");
  const element = (params: Record<string, string> = {}, compact = true) =>
    createElement(TasksScreen, {
      theme: THEME,
      layout: { compact, platform: compact ? "ios" : "web" },
      params,
      openScreen() {},
    } as never);

  it("creates nothing when the waiting task is selected, and shows its chat again afterwards", async () => {
    mockState.detail = { task: created, brief: "", steps: [], updates: [], files: [], workers: [] } as never;
    mockState.replies["firstmate.tasks.create"] = { task: created };
    mockState.overview = overview;
    let tree!: ReturnType<typeof create>;
    await act(async () => {
      tree = create(element({}, false));
    });
    await act(async () => {
      tree.update(element({ id: created.id }, false));
    });
    expect(barChats(tree)).toHaveLength(0);
    expect(tree.root.findAll((node) => node.type === ("AgentChat" as never) && node.props.agentId === "agent-new")).toHaveLength(1);
    expect(collectText(tree.toJSON())).toContain("open beside this list");
    expect(creates()).toHaveLength(1);
    await act(async () => {
      tree.update(element({}, false));
    });
    // Asked again, and the server answers with the same chat.
    expect(barChats(tree).map((node) => node.props.agentId)).toEqual(["agent-new"]);
    expect(creates()).toHaveLength(2);
    act(() => tree.unmount());
  });

  it("asks once each time the screen is shown, and hosts the chat the server keeps", async () => {
    mockState.replies["firstmate.tasks.create"] = { task: created };
    for (let visit = 1; visit <= 3; visit += 1) {
      const tree = await screen(overview);
      expect(barChats(tree).map((node) => node.props.agentId)).toEqual(["agent-new"]);
      expect(creates()).toHaveLength(visit);
      act(() => tree.unmount());
    }
  });

  it("asks for another chat once the hosted task has its first message and shows in the list", async () => {
    const next = task("next-task-c3d4", "general", "New task", { agentId: "agent-next", awaitingBrief: true });
    mockState.replies["firstmate.tasks.create"] = { task: created };
    const tree = await screen(overview);
    mockState.replies["firstmate.tasks.create"] = { task: next };
    mockState.overview = { ...overview, tasks: [task(created.id, "general", "Water the beds", { agentId: "agent-new" })] };
    await act(async () => {
      tree.update(element());
    });
    expect(barChats(tree).map((node) => node.props.agentId)).toEqual(["agent-next"]);
    expect(collectText(tree.toJSON())).toContain("Water the beds");
    expect(creates()).toHaveLength(2);
    act(() => tree.unmount());
  });

  it("hosts the chat of the channel picked, and never another channel's", async () => {
    const garden = task("new-task-g1g1", "garden", "New task", { agentId: "agent-garden", awaitingBrief: true });
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => (release = resolve));
    mockState.rpc = (name, input) => {
      if (name !== "firstmate.tasks.create") return {};
      if ((input as { channel: string }).channel === "general") return { task: created };
      return waiting.then(() => ({ task: garden }));
    };
    const tree = await screen({ ...overview, channels: [channel("general", "General"), channel("garden", "Garden")] });
    const pick = async (from: string, to: string) => {
      act(() => button(tree, `Task channel: ${from}`)!.props.onPress());
      const option = tree.root
        .findByProps({ title: "Task channel" })
        .findAll((node) => node.type === ("Pressable" as never))
        .find((node) => JSON.stringify(node.findAllByType("Text" as never).map((text) => text.props.children)).includes(to));
      await act(async () => option!.props.onPress());
    };

    await pick("General", "Garden");
    // The general chat is gone before the garden's has arrived, so nothing typed lands there.
    expect(barChats(tree)).toHaveLength(0);
    await act(async () => release());
    expect(barChats(tree).map((node) => node.props.agentId)).toEqual(["agent-garden"]);
    await pick("Garden", "General");
    expect(barChats(tree).map((node) => node.props.agentId)).toEqual(["agent-new"]);
    expect(creates().map(([, input]) => (input as { channel: string }).channel)).toEqual(["general", "garden", "general"]);
    act(() => tree.unmount());
  });

  it("does not try a failed chat again until Add is pressed, and says that it was", async () => {
    mockState.replies["firstmate.tasks.create"] = { task: { ...created, error: "provider offline" } };
    const tree = await screen(overview);
    await act(async () => {
      tree.update(element());
    });
    expect(creates()).toEqual([createPayload]);
    expect(collectText(tree.toJSON())).toContain("provider offline");
    mockState.replies["firstmate.tasks.create"] = { task: created };
    await act(async () => {
      addButton(tree).props.onPress();
    });
    expect(creates()[1]).toEqual(["firstmate.tasks.create", { ...createPayload[1], retry: true }]);
    expect(barChats(tree)).toHaveLength(1);
    act(() => tree.unmount());
  });

  it("keeps the text box for Later", async () => {
    mockState.replies["firstmate.tasks.create"] = { task: created };
    const tree = await screen(overview);
    expect(tree.root.findAllByType("AgentChat" as never)).toHaveLength(1);
    await act(async () => {
      button(tree, "Queue for later")!.props.onPress();
    });
    expect(tree.root.findAllByType("TextInput" as never)).toHaveLength(1);
    expect(tree.root.findAllByType("AgentChat" as never)).toHaveLength(0);
    expect(collectText(tree.toJSON())).toContain("queued task has no chat");
    expect(mockState.calls.filter(([name]) => name === "firstmate.tasks.create")).toHaveLength(1);
    act(() => tree.unmount());
  });

  it("keeps the text box where the task will be queued", async () => {
    const tree = await screen({ ...overview, atLimit: true });
    expect(tree.root.findAllByType("TextInput" as never)).toHaveLength(1);
    expect(mockState.calls.filter(([name]) => name === "firstmate.tasks.create")).toEqual([]);
    expect(collectText(tree.toJSON())).toContain("limit of tasks working at once is reached");
    act(() => tree.unmount());
  });

  describe("with the keyboard up", () => {
    /** The list pane and the window end at 800, so a keyboard at 460 covers 340 of the pane. */
    const paneNode = {
      measureInWindow: (done: (x: number, y: number, w: number, h: number) => void) => done(0, 0, 400, 800),
    };
    const open = async (compact = true, platform = "ios") => {
      mockState.overview = overview;
      mockState.replies["firstmate.tasks.create"] = { task: created };
      let tree!: ReturnType<typeof create>;
      await act(async () => {
        tree = create(
          createElement(TasksScreen, { theme: THEME, layout: { compact, platform }, params: {}, openScreen() {} } as never),
          { createNodeMock: () => paneNode },
        );
      });
      return tree;
    };
    const keyboard = (screenY: number | null) => {
      const name = screenY === null ? "keyboardWillHide" : "keyboardWillChangeFrame";
      act(() => {
        for (const listener of [...(mockState.keyboardListeners[name] ?? [])]) {
          listener({ endCoordinates: { screenY: screenY ?? 800 }, duration: 250 });
        }
      });
    };
    const host = (tree: ReturnType<typeof create>, testID: string) =>
      tree.root.find((node) => node.type === ("View" as never) && node.props.testID === testID);
    const styleOf = (node: { props: Record<string, unknown> }): Record<string, unknown> =>
      Object.assign({}, ...[node.props.style].flat().filter(Boolean));
    const slot = (tree: ReturnType<typeof create>) => styleOf(host(tree, "firstmate-add-task-chat-slot"));
    const frame = (tree: ReturnType<typeof create>) => styleOf(host(tree, "firstmate-add-task-chat-frame"));
    const bar = (tree: ReturnType<typeof create>) => styleOf(host(tree, "firstmate-add-task-bar"));
    const pane = (tree: ReturnType<typeof create>) => {
      let node = host(tree, "firstmate-add-task-bar").parent;
      while (node !== null && (node.type as unknown) !== "View") node = node.parent;
      return styleOf(node!);
    };
    /** The bar's own parts, top to bottom. */
    const order = (tree: ReturnType<typeof create>) =>
      host(tree, "firstmate-add-task-bar")
        .findAll((node) => typeof node.type === "string")
        .flatMap((node) => {
          if (node.props.testID === "firstmate-add-task-chat-slot") return ["chat"];
          if (node.props.accessibilityLabel === "Queue for later") return ["controls"];
          if ((node.type as unknown) === "TextInput") return ["text box"];
          return [];
        });

    it("ends the pane with Paseo's chat and grows it by the keyboard, without remounting it", async () => {
      const tree = await open();
      expect(order(tree)).toEqual(["controls", "chat"]);
      expect(bar(tree)).toMatchObject({ marginBottom: 0, flexShrink: 1, minHeight: 0 });
      expect(slot(tree)).toMatchObject({ height: 220, overflow: "hidden", flexShrink: 1 });
      expect(frame(tree)).toMatchObject({ position: "absolute", bottom: 0, height: 220 });
      const chat = barChats(tree)[0]!;

      keyboard(460);
      expect(pane(tree)).toMatchObject({ flex: 1, minHeight: 0 });
      expect(pane(tree).paddingBottom).toBeUndefined();
      expect(slot(tree).height).toBe(660);
      expect(frame(tree).height).toBe(660);
      expect(mockState.layoutAnimations).toBe(0);
      expect(barChats(tree)[0]).toBe(chat);

      // Paseo keeps the keyboard's height reserved: a chat shrunk back to 220 would have no composer left.
      keyboard(null);
      expect(slot(tree).height).toBe(220);
      expect(frame(tree).height).toBe(660);
      expect(barChats(tree)[0]).toBe(chat);
      act(() => tree.unmount());
    });

    it("keeps search results their room while searching", async () => {
      const tree = await open();
      act(() => button(tree, "Search")!.props.onPress());
      const search = () => tree.root.find((node) => (node.type as unknown) === "TextInput");
      act(() => search().props.onFocus());
      keyboard(460);
      expect(slot(tree).height).toBe(560);
      // Tapping into the chat with the search still open: the composer gets its full room.
      act(() => search().props.onBlur());
      expect(slot(tree).height).toBe(660);
      act(() => tree.unmount());
    });

    it("pads the pane for a hardware keyboard's bar, which Paseo's composer does not move for", async () => {
      const tree = await open();
      keyboard(730);
      expect(pane(tree).paddingBottom).toBe(70);
      expect(slot(tree).height).toBe(220);
      keyboard(460);
      expect(pane(tree).paddingBottom).toBeUndefined();
      expect(slot(tree).height).toBe(660);
      act(() => tree.unmount());
    });

    it("pads the pane again for the Later text box, keyboard still up", async () => {
      const tree = await open();
      keyboard(460);
      await act(async () => {
        button(tree, "Queue for later")!.props.onPress();
      });
      expect(order(tree)).toEqual(["text box", "controls"]);
      expect(pane(tree).paddingBottom).toBe(340);
      expect(bar(tree)).toMatchObject({ marginBottom: 14, flexShrink: 0 });
      await act(async () => {
        button(tree, "Queue for later")!.props.onPress();
      });
      expect(pane(tree).paddingBottom).toBeUndefined();
      expect(slot(tree).height).toBe(660);
      act(() => tree.unmount());
    });

    /**
     * The chat's view tree as React Native's refs give it: a transcript with an input of its own
     * above Paseo's composer. The frame is as tall as its style says, and the composer is `block`
     * tall, `lift` above the chat's foot.
     */
    function hostChat(tree: () => ReturnType<typeof create>, state: { block: number; lift: number; input: boolean; question?: boolean }) {
      const whole = () => frame(tree()).height as number;
      const node = (rect: () => [top: number, height: number], children: HostNode[] = [], tagName = "RN:View") => {
        const made: HostNode & { parentElement: HostNode | null } = {
          tagName,
          children,
          parentElement: null,
          getBoundingClientRect: () => {
            const [top, height] = rect();
            return { top, height, bottom: top + height };
          },
        };
        for (const child of children) (child as typeof made).parentElement = made;
        return made;
      };
      const full = (): [number, number] => [0, whole()];
      const composerTop = () => whole() - state.block - state.lift;
      const composerInput = node(() => [composerTop() + 12, 24], [], "RN:PasteTextInput");
      const surface = node(() => [composerTop(), state.block - 34], [composerInput]);
      const composer = node(() => [composerTop(), state.block], [surface]);
      const card = node(() => [40, 40], [], "RN:TextInput");
      const transcript = () => node(() => [0, whole() - state.block], state.question ? [card] : []);
      return {
        get children() {
          return [node(full, [node(full, [transcript(), ...(state.input ? [composer] : [])])])];
        },
        getBoundingClientRect: () => ({ top: 0, height: whole(), bottom: whole() }),
      };
    }

    async function measured(state: { block: number; lift: number; input: boolean; question?: boolean }) {
      mockState.overview = overview;
      mockState.replies["firstmate.tasks.create"] = { task: created };
      let tree!: ReturnType<typeof create>;
      const chat = hostChat(() => tree, state);
      await act(async () => {
        tree = create(
          createElement(TasksScreen, { theme: THEME, layout: { compact: true, platform: "ios" }, params: {}, openScreen() {} } as never),
          {
            createNodeMock: (element) =>
              (element.props as { testID?: string }).testID === "firstmate-add-task-chat-frame" ? chat : paneNode,
          },
        );
      });
      return tree;
    }

    const tick = (ms = 400) => act(() => void vi.advanceTimersByTime(ms));

    it("shows only Paseo's composer, whatever its height, with the chat kept tall behind it", async () => {
      vi.useFakeTimers();
      try {
        const state = { block: 137, lift: 0, input: true };
        const tree = await measured(state);
        tick();
        expect(slot(tree)).toMatchObject({ height: 137, overflow: "hidden", flexShrink: 1 });
        expect(frame(tree).height).toBe(320);
        const chat = barChats(tree)[0]!;

        // An attachment and a few lines.
        state.block = 231;
        tick();
        expect(slot(tree).height).toBe(231);
        state.block = 137;

        // Before Paseo has moved the composer, the slot already reaches where it is going.
        keyboard(460);
        expect(slot(tree).height).toBe(459);
        expect(frame(tree).height).toBe(660);
        state.lift = 322;
        tick();
        expect(slot(tree).height).toBe(459);
        // No safe area: the composer rises by the whole keyboard.
        state.lift = 340;
        tick();
        expect(slot(tree).height).toBe(477);
        expect(barChats(tree)[0]).toBe(chat);

        keyboard(null);
        state.lift = 0;
        tick();
        expect(slot(tree).height).toBe(137);
        expect(frame(tree).height).toBe(660);

        // Left raised after the keyboard has gone: it stays in view.
        state.lift = 322;
        tick();
        expect(slot(tree).height).toBe(459);
        expect(barChats(tree)[0]).toBe(chat);
        act(() => tree.unmount());
      } finally {
        vi.useRealTimers();
      }
    });

    it("holds the height between chats, then goes back to the fixed one without a composer", async () => {
      vi.useFakeTimers();
      try {
        const state = { block: 137, lift: 0, input: true, question: false };
        const tree = await measured(state);
        tick();
        expect(slot(tree).height).toBe(137);
        state.input = false;
        tick(1000);
        expect(slot(tree).height).toBe(137);
        tick(2000);
        expect(slot(tree).height).toBe(220);
        // An input with no composer under it is a question in the chat: all of it is shown.
        state.question = true;
        // Once to find it, and once more in the taller chat.
        tick();
        tick();
        expect(slot(tree).height).toBe(320);
        // The composer's input, not the card's, once both are there.
        state.input = true;
        tick();
        expect(slot(tree).height).toBe(137);
        act(() => tree.unmount());
      } finally {
        vi.useRealTimers();
      }
    });

    it("resizes the Add a task chat once the keyboard has closed", async () => {
      vi.useFakeTimers();
      try {
        const tree = await open();
        const chat = barChats(tree)[0]!;
        expect(frame(tree).paddingRight).toBe(0);
        act(() => {
          for (const listener of [...(mockState.keyboardListeners.keyboardDidHide ?? [])]) listener({});
        });
        act(() => void vi.advanceTimersByTime(400));
        expect(frame(tree).paddingRight).toBe(1);
        expect(barChats(tree)[0]).toBe(chat);
        act(() => tree.unmount());
      } finally {
        vi.useRealTimers();
      }
    });

    it("leaves the web bar as it was", async () => {
      const previous = Platform.OS;
      (Platform as { OS: string }).OS = "web";
      vi.stubGlobal("document", { querySelector: () => null });
      try {
        const tree = await open(false, "web");
        expect(order(tree)).toEqual(["chat", "controls"]);
        expect(slot(tree)).toEqual({ height: 220 });
        expect(frame(tree)).toEqual({ flex: 1 });
        expect(bar(tree)).toMatchObject({ marginBottom: 16, flexShrink: 0 });
        act(() => tree.unmount());
      } finally {
        (Platform as { OS: string }).OS = previous;
        vi.unstubAllGlobals();
      }
    });
  });

  it("says a task has had no message, and offers neither Pause nor Done", () => {
    const waiting = task("new-task-a1b2", "general", "New task", { agentId: "a-1", awaitingBrief: true });
    mockState.detail = { task: waiting, brief: "", steps: [], updates: [], files: [], workers: [] } as never;
    mockState.overview = { ...overview, tasks: [waiting] };
    let tree!: ReturnType<typeof create>;
    act(() => {
      tree = create(
        createElement(TaskPage, {
          theme: THEME,
          compact: false,
          taskId: waiting.id,
          channels: overview.channels,
          allTasks: [waiting],
          pollSeconds: 5,
          onBack() {},
          onSelectChannel() {},
          onSelectTask() {},
        } as never),
      );
    });
    expect(collectText(tree.toJSON())).toContain("Send your first message below");
    expect(tree.root.findAllByType("AgentChat" as never)).toHaveLength(1);
    expect(button(tree, "Pause")).toBeUndefined();
    expect(button(tree, "Done")).toBeUndefined();
    act(() => tree.unmount());
  });
});

describe("finding Paseo's composer", () => {
  it("is null for a view with no input, and for a ref without a view tree", () => {
    expect(measureComposer({ getBoundingClientRect: () => ({ top: 0, height: 320, bottom: 320 }) })).toBeNull();
    expect(measureComposer({ children: [{ tagName: "RN:TextInput" }] })).toBeNull();
    expect(findComposerInput({ children: [{ tagName: "RN:View", children: [] }] })).toBeNull();
  });

  it("never gives a slot shorter than the composer", () => {
    expect(composerSlotHeight({ block: 137.3, raised: 137.3 }, 0)).toBe(138);
    expect(composerSlotHeight({ block: 137, raised: 459 }, 0)).toBe(459);
    expect(composerSlotHeight({ block: 137, raised: 137 }, 340)).toBe(459);
  });
});
