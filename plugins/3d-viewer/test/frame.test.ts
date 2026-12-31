// @vitest-environment jsdom
// Protocol tests for engine/frame.ts (the page side of the mobile viewer). The WebGL
// engine is mocked away: only the message handling, chunk accumulation and error
// reporting are under test. One module instance is shared by all tests (the page
// registers its listeners once), so each load uses its own loadId and assertions
// compare deltas rather than absolute call counts.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

interface FakeViewer {
  load: ReturnType<typeof vi.fn>;
  setWireframe: ReturnType<typeof vi.fn>;
  setGrid: ReturnType<typeof vi.fn>;
  setBoundingBox: ReturnType<typeof vi.fn>;
  setColors: ReturnType<typeof vi.fn>;
  fit: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
}

const STATS = { dimensions: { x: 10, y: 20, z: 30 }, triangles: 12, meshes: 1 };

const { createdViewers, mockState } = vi.hoisted(() => ({
  createdViewers: [] as FakeViewer[],
  // When set, the mocked createViewer throws with this message, simulating a WebGL
  // refusal or any other page-side viewer creation failure.
  mockState: { failWith: null as string | null },
}));

vi.mock("../engine/viewer", () => ({
  createViewer: (container: object, colors: unknown) => {
    void container;
    void colors;
    if (mockState.failWith) throw new Error(mockState.failWith);
    const viewer: FakeViewer = {
      load: vi.fn(async () => STATS),
      setWireframe: vi.fn(),
      setGrid: vi.fn(),
      setBoundingBox: vi.fn(),
      setColors: vi.fn(),
      fit: vi.fn(),
      dispose: vi.fn(),
    };
    createdViewers.push(viewer);
    return viewer;
  },
}));

const COLORS = { background: "#000000", grid: "#111111", gridMajor: "#222222", model: "#333333", boundingBox: "#444444" };
const OTHER_COLORS = { background: "#ffffff", grid: "#eeeeee", gridMajor: "#dddddd", model: "#cccccc", boundingBox: "#bbbbbb" };

const b64 = (bytes: number[]) => Buffer.from(bytes).toString("base64");

let posts: Array<Record<string, unknown>>;
let postSpy: ReturnType<typeof vi.spyOn>;
let readyPosts: Array<Record<string, unknown>>;

beforeAll(async () => {
  // The page draws into #root; give the test document the same element.
  const root = document.createElement("div");
  root.id = "root";
  document.body.appendChild(root);
  posts = [];
  postSpy = vi
    .spyOn(window, "postMessage")
    .mockImplementation((message: unknown) => {
      posts.push(message as Record<string, unknown>);
    });
  await import("../engine/frame");
  // The page announces itself exactly once, as its very first message.
  readyPosts = [...posts];
  posts = [];
});

afterAll(() => {
  postSpy.mockRestore();
});

beforeEach(() => {
  posts = [];
});

function send(data: unknown) {
  window.dispatchEvent(new MessageEvent("message", { data }));
}

const posted = (type: string) => posts.filter((post) => post.type === type);
const lastViewer = () => createdViewers.at(-1)!;
const initViewer = () => send({ type: "init", colors: COLORS });

describe("readiness handshake", () => {
  it("posts ready once, before anything else", () => {
    expect(readyPosts).toHaveLength(1);
    expect(readyPosts[0]).toEqual({ type: "ready" });
  });
});

describe("viewer creation failure", () => {
  // Declared before the settings tests on purpose: the page keeps a single viewer, so
  // this is the only place a failing init can be observed. Once the settings test has
  // created the viewer, init succeeds again (the retry) and the failure cannot recur.
  it("acks nothing after a failed init and reports the init failure, not a generic one", () => {
    mockState.failWith = "WebGL is not available here (test).";
    try {
      send({ type: "init", colors: COLORS });
      expect(posted("error")).toHaveLength(1);
      expect(posted("error")[0]).toEqual({ type: "error", message: "WebGL is not available here (test)." });
      expect(createdViewers).toHaveLength(0);

      // A load that starts afterwards fails at once with the same root cause, so the
      // host stops instead of streaming the payload into a page that cannot draw it.
      send({ type: "loadStart", loadId: "dead-load", format: "stl", payload: "file", totalBytes: 4 });
      expect(posted("error")).toHaveLength(2);
      expect(posted("error")[1]).toEqual({
        type: "error",
        loadId: "dead-load",
        message: "WebGL is not available here (test).",
      });

      // Chunks of the dead load are never acked; they report the failure instead.
      send({ type: "loadChunk", loadId: "dead-load", index: 0, data: b64([1, 2, 3, 4]) });
      expect(posted("chunkAck")).toHaveLength(0);
      expect(posted("error")).toHaveLength(3);
      expect(posted("error")[2]).toMatchObject({
        loadId: "dead-load",
        message: "WebGL is not available here (test).",
      });

      // No pending load exists, so a loadEnd for the dead load changes nothing.
      send({ type: "loadEnd", loadId: "dead-load" });
      expect(posted("loaded")).toHaveLength(0);
      expect(posted("error")).toHaveLength(3);
    } finally {
      mockState.failWith = null;
    }
  });
});

describe("settings messages", () => {
  it("walks the whole settings lifecycle on one viewer", () => {
    // Runs after the failure test: the failed init left no viewer, so this one creates
    // it — the retry also proves a later successful init is not held hostage by the
    // earlier failure.
    // Without colors there is nothing to draw with: no viewer is created.
    send({ type: "init", wireframe: true });
    expect(createdViewers).toHaveLength(0);

    // First init creates the viewer and applies every setting it carries.
    send({ type: "init", colors: COLORS, wireframe: true, grid: false, box: true });
    expect(createdViewers).toHaveLength(1);
    const viewer = lastViewer();
    expect(viewer.setColors).toHaveBeenCalledWith(COLORS);
    expect(viewer.setWireframe).toHaveBeenCalledWith(true);
    expect(viewer.setGrid).toHaveBeenCalledWith(false);
    expect(viewer.setBoundingBox).toHaveBeenCalledWith(true);

    // A second init updates the existing viewer instead of recreating it.
    send({ type: "init", colors: OTHER_COLORS, wireframe: false });
    expect(createdViewers).toHaveLength(1);
    expect(viewer.setColors).toHaveBeenLastCalledWith(OTHER_COLORS);
    expect(viewer.setWireframe).toHaveBeenLastCalledWith(false);

    // Targeted messages update the same viewer.
    send({ type: "colors", colors: COLORS });
    send({ type: "wireframe", enabled: true });
    send({ type: "grid", enabled: true });
    send({ type: "box", enabled: true });
    expect(viewer.setColors).toHaveBeenLastCalledWith(COLORS);
    expect(viewer.setWireframe).toHaveBeenLastCalledWith(true);
    expect(viewer.setGrid).toHaveBeenLastCalledWith(true);
    expect(viewer.setBoundingBox).toHaveBeenLastCalledWith(true);

    // Only known fit directions reach the viewer.
    send({ type: "fit", direction: "top" });
    send({ type: "fit", direction: "nonsense" });
    expect(viewer.fit).toHaveBeenCalledTimes(1);
    expect(viewer.fit).toHaveBeenCalledWith("top");
  });
});

describe("model transfer", () => {
  it("acks chunks out of order, concatenates by index and posts loaded", async () => {
    initViewer();
    send({ type: "loadStart", loadId: "out-of-order", format: "stl", payload: "file", totalBytes: 4 });
    const loadCallsBefore = lastViewer().load.mock.calls.length;
    // Index 1 arrives first on purpose; the frame must still join 0 before 1.
    send({ type: "loadChunk", loadId: "out-of-order", index: 1, data: b64([3, 4]) });
    send({ type: "loadChunk", loadId: "out-of-order", index: 0, data: b64([1, 2]) });
    expect(posted("chunkAck")).toEqual([
      { type: "chunkAck", loadId: "out-of-order", index: 1 },
      { type: "chunkAck", loadId: "out-of-order", index: 0 },
    ]);
    send({ type: "loadEnd", loadId: "out-of-order" });
    await vi.waitFor(() => expect(posted("loaded")).toHaveLength(1));
    expect(lastViewer().load.mock.calls.length).toBe(loadCallsBefore + 1);
    expect(lastViewer().load).toHaveBeenLastCalledWith("stl", "file", new Uint8Array([1, 2, 3, 4]));
    expect(posted("loaded")[0]).toEqual({ type: "loaded", loadId: "out-of-order", stats: STATS });
    expect(posted("error")).toHaveLength(0);
  });

  it("drops chunks and loadEnd belonging to a replaced (stale) loadId", async () => {
    initViewer();
    const loadCallsBefore = lastViewer().load.mock.calls.length;
    send({ type: "loadStart", loadId: "stale-old", format: "stl", payload: "file", totalBytes: 2 });
    send({ type: "loadChunk", loadId: "stale-old", index: 0, data: b64([1]) });
    expect(posted("chunkAck")).toHaveLength(1); // acked while it was the current load
    // A new loadStart replaces the pending load; anything tagged with the old id is stale.
    send({ type: "loadStart", loadId: "stale-new", format: "stl", payload: "file", totalBytes: 1 });
    send({ type: "loadChunk", loadId: "stale-old", index: 0, data: b64([9]) });
    send({ type: "loadEnd", loadId: "stale-old" });
    expect(posted("chunkAck")).toHaveLength(1); // no ack for the stale chunk
    expect(posted("loaded")).toHaveLength(0);
    expect(posted("error")).toHaveLength(0);
    // The replacement load completes normally.
    send({ type: "loadChunk", loadId: "stale-new", index: 0, data: b64([2]) });
    send({ type: "loadEnd", loadId: "stale-new" });
    await vi.waitFor(() => expect(posted("loaded")).toHaveLength(1));
    expect(posted("loaded")[0]).toMatchObject({ loadId: "stale-new" });
    expect(lastViewer().load.mock.calls.length).toBe(loadCallsBefore + 1);
  });

  it("reports a transfer that ends short of its total bytes", async () => {
    initViewer();
    const loadCallsBefore = lastViewer().load.mock.calls.length;
    send({ type: "loadStart", loadId: "short", format: "stl", payload: "file", totalBytes: 10 });
    send({ type: "loadChunk", loadId: "short", index: 0, data: b64([1, 2, 3, 4]) });
    send({ type: "loadEnd", loadId: "short" });
    expect(posted("error")).toHaveLength(1);
    expect(posted("error")[0]).toMatchObject({ loadId: "short" });
    expect(String(posted("error")[0].message)).toContain("incomplete");
    expect(posted("loaded")).toHaveLength(0);
    expect(lastViewer().load.mock.calls.length).toBe(loadCallsBefore);
  });

  it("refuses chunks that arrived with gaps even when the byte count matches", async () => {
    initViewer();
    send({ type: "loadStart", loadId: "gaps", format: "stl", payload: "file", totalBytes: 6 });
    send({ type: "loadChunk", loadId: "gaps", index: 0, data: b64([1, 2, 3]) });
    send({ type: "loadChunk", loadId: "gaps", index: 2, data: b64([4, 5, 6]) });
    send({ type: "loadEnd", loadId: "gaps" });
    expect(posted("error")).toHaveLength(1);
    expect(String(posted("error")[0].message)).toContain("gaps");
    expect(posted("loaded")).toHaveLength(0);
  });

  it("replaces a repeated chunk index instead of double-counting it", async () => {
    initViewer();
    send({ type: "loadStart", loadId: "repeat", format: "stl", payload: "file", totalBytes: 3 });
    send({ type: "loadChunk", loadId: "repeat", index: 0, data: b64([1, 2, 3]) });
    send({ type: "loadChunk", loadId: "repeat", index: 0, data: b64([4, 5, 6]) });
    send({ type: "loadEnd", loadId: "repeat" });
    await vi.waitFor(() => expect(posted("loaded")).toHaveLength(1));
    expect(lastViewer().load).toHaveBeenLastCalledWith("stl", "file", new Uint8Array([4, 5, 6]));
  });

  it("reports a rejected load with the loadId and message", async () => {
    initViewer();
    lastViewer().load.mockRejectedValueOnce(new Error("bad geometry"));
    send({ type: "loadStart", loadId: "rejected", format: "step", payload: "mesh-bundle", totalBytes: 1 });
    send({ type: "loadChunk", loadId: "rejected", index: 0, data: b64([1]) });
    send({ type: "loadEnd", loadId: "rejected" });
    await vi.waitFor(() => expect(posted("error")).toHaveLength(1));
    expect(posted("error")[0]).toMatchObject({ loadId: "rejected", message: "bad geometry" });
  });

  it("reports chunk data that is not valid base64", async () => {
    initViewer();
    send({ type: "loadStart", loadId: "bad-b64", format: "stl", payload: "file", totalBytes: 1 });
    send({ type: "loadChunk", loadId: "bad-b64", index: 0, data: "!!!!" });
    expect(posted("chunkAck")).toHaveLength(0);
    expect(posted("error")).toHaveLength(1);
    expect(String(posted("error")[0].message)).toContain("decode");
    // The broken load is dropped; a fresh one can still run.
    send({ type: "loadEnd", loadId: "bad-b64" });
    expect(posted("error")).toHaveLength(1);
  });

  it("ignores malformed messages without reacting", () => {
    initViewer();
    const errorCallsBefore = posted("error").length;
    send(null);
    send("loadEnd");
    send(42);
    send({});
    send({ type: 42 });
    send({ type: "loadChunk" }); // missing everything else
    send({ type: "loadStart", loadId: "x", format: "stl", payload: "file" }); // totalBytes missing
    expect(posted("error").length).toBe(errorCallsBefore);
    expect(posted("chunkAck")).toHaveLength(0);
  });
});

describe("script errors", () => {
  it("reports window.onerror as a frame-level error", () => {
    window.dispatchEvent(new ErrorEvent("error", { message: "boom" }));
    expect(posted("error")).toHaveLength(1);
    expect(posted("error")[0]).toEqual({ type: "error", message: "boom" });
  });

  it("reports unhandled promise rejections", () => {
    const event = Object.assign(new Event("unhandledrejection"), { reason: new Error("async broke") });
    window.dispatchEvent(event);
    expect(posted("error")).toHaveLength(1);
    expect(posted("error")[0]).toMatchObject({ message: "async broke" });
  });
});
