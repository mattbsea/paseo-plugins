// Owner-bound Paseo tools and mirroring of turns a hidden backend starts by itself.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { PROVIDER_PROTOCOL_VERSION, type ProviderEvent, type ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import type { PaseoApi } from "../server/backend.ts";
import { createCheckpoint, type Checkpoint } from "../server/checkpoint.ts";
import { createPaseoProxy, type PaseoProxy } from "../server/paseo-proxy.ts";
import { createProvider, ownerEnvKey } from "../server/provider.ts";
import type { Receipt } from "../shared/receipt.ts";
import { chainSettings } from "../shared/settings.ts";

const primary = "codex/first";
const fallback = "codex/second";

type Listener = (update: { event: Record<string, unknown> }) => void;

async function until(condition: () => unknown, what: string) {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (condition()) return;
    await delay(5);
  }
  assert.fail(`timed out waiting for ${what}`);
}

function backend(id: string, config: { provider: string; mcpServers?: unknown }) {
  const listeners = new Set<Listener>();
  const sends: { text: string; steer: boolean }[] = [];
  const responses: unknown[] = [];
  let turns = 0;
  const agent = {
    id, config, listeners, sends, responses, archived: false,
    /** Replaced by tests that keep a turn open or fail it. */
    onSend: undefined as undefined | (() => void),
    archivedAt: undefined as string | undefined,
    runtimeInfo: undefined,
    controls: [],
    lastUsage: undefined,
    emit(event: Record<string, unknown>) {
      for (const listener of [...listeners]) listener({ event });
    },
    refresh: async () => ({ agent: { status: "idle" } }),
    archive: async () => {
      agent.archived = true;
      agent.archivedAt = "2026-12-30T00:00:00.000Z";
    },
    respondToPermission: async (response: unknown) => { responses.push(response); },
    timeline: {
      subscribe(listener: Listener) {
        listeners.add(listener);
        return Object.assign(() => { listeners.delete(listener); }, { ready: Promise.resolve() });
      },
    },
    send: async (text: string, options?: { activeTurnBehavior?: string }) => {
      sends.push({ text, steer: options?.activeTurnBehavior === "steer" });
      if (options?.activeTurnBehavior === "steer") return;
      if (agent.onSend) return agent.onSend();
      const turnId = `${id}-${++turns}`;
      agent.emit({ type: "turn_started", turnId });
      agent.emit({ type: "timeline", turnId, item: { type: "assistant_message", text: `answer from ${config.provider}` } });
      agent.emit({ type: "turn_completed", turnId });
    },
  };
  return agent;
}

type Backend = ReturnType<typeof backend>;

async function harness(t: TestContext, options: {
  checkpoint?: Checkpoint;
  mcpServers?: ProviderSessionConfig["mcpServers"];
  proxy?: PaseoProxy;
  family?: "codex" | "plain";
  /** A backend that already exists on the daemon when the session opens. */
  existing?: string;
  onReceipt?: (receipt: Receipt) => Promise<void> | void;
} = {}) {
  const home = await mkdtemp(join(tmpdir(), "cheapskate-ownership-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const ownerId = "owner-" + home.slice(-6);
  if (options.checkpoint) await createCheckpoint(ownerId).write(options.checkpoint);

  const first = options.family === "plain" ? "plain/first" : primary;
  const second = options.family === "plain" ? "plain/second" : fallback;
  const agents = new Map<string, Backend>();
  const launches: Backend[] = [];
  const receipts: Receipt[] = [];
  const stopped: string[] = [];
  if (options.existing) agents.set(options.existing, backend(options.existing, { provider: first }));
  const owner = {
    agent: { workspaceId: "workspace", metadata: {} },
    refresh: async () => owner,
    setMetadata: async () => {},
    timeline: {
      append: async ({ data }: { data: Receipt }) => {
        receipts.push(data);
        await options.onReceipt?.(data);
      },
    },
  };
  const paseo = {
    agents: { ref: (id: string) => id === ownerId ? owner : agents.get(id) ?? { id, refresh: async () => null } },
    config: { get: async () => ({ config: {} }) },
    providers: {
      listModels: async () => ({ models: [{ id: "first", label: "First" }, { id: "second", label: "Second" }] }),
      listModes: async () => ({ modes: [{ id: "auto", label: "Auto" }] }),
      listControls: async () => ({ options: {} }),
      snapshot: async () => ({ entries: [] }),
    },
    workspaces: { ref: () => ({
      agents: { create: async ({ agentId, config }: { agentId: string; config: { provider: string; mcpServers?: unknown } }) => {
        const agent = backend(agentId, config);
        agents.set(agentId, agent);
        launches.push(agent);
        return agent;
      } },
    }) },
  } as unknown as PaseoApi;

  const provider = createProvider({
    getPaseo: () => paseo,
    proxy: options.proxy,
    stopBackendAgent: async (id) => { stopped.push(id); },
    getPresets: async () => [{
      id: "cheapskate", name: "Cheapskate", ...chainSettings.parse({ chain: `${first}\n${second}` }),
    }],
  });
  const connection = await provider.connect({ versions: [PROVIDER_PROTOCOL_VERSION], capabilities: ["prompt.steer", "permission", "session.can_stop_runtime"] });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  t.after(async () => {
    await connection.close();
    await options.proxy?.close();
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });

  await connection.send({
    type: "session.open", requestId: "open", sessionId: "session", history: "skip",
    persistence: { version: 1, data: ownerId },
    config: {
      cwd: home, env: { [ownerEnvKey]: ownerId }, mcpServers: options.mcpServers ?? {}, model: "cheapskate",
      mode: "auto", persist: true, settings: {}, providerOptions: {},
    },
  });

  const turns = () => events.filter((event) => event.type === "session.turn");
  const ended = () => turns().filter((event) => event.state !== "started");
  const items = () => events.flatMap((event) => event.type === "timeline.item" ? [event.item] : []);
  const send = (text: string, delivery: "auto" | "steer" = "auto") => connection.send({
    type: "session.prompt", sessionId: "session",
    prompt: { clientMessageId: text, delivery, input: { type: "message", content: [{ type: "text", text }] } },
  });
  const prompt = async (text: string) => {
    const count = ended().length;
    await send(text);
    await until(() => ended().length > count, `the turn for ${text}`);
    return ended()[count];
  };
  const read = () => createCheckpoint(ownerId).read();
  return { ownerId, connection, events, agents, launches, receipts, stopped, turns, ended, items, send, prompt, read };
}

/** The daemon records a delivered notification as a tool row, before the turn starts. */
function notification(text: string) {
  return {
    type: "tool_call", callId: "paseo-agent-message:message-1", name: "agent_finished", status: "completed",
    error: null, detail: { type: "plain_text", label: "worker", text, icon: "bot" },
  };
}

async function fakeDaemon(t: TestContext) {
  const authorizations: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    authorizations.push(req.headers.authorization);
    res.end("ok");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/_internal/mcp/agents`;
  return { authorizations, url };
}

const paseoUrl = (agent: Backend) => (agent.config.mcpServers as { paseo?: { url: string; headers?: unknown } }).paseo;

test("a backend reaches Paseo through a proxy that authenticates as the owner", { timeout: 5000 }, async (t) => {
  const daemon = await fakeDaemon(t);
  const other = { type: "stdio" as const, command: "tool" };
  const h = await harness(t, {
    proxy: createPaseoProxy(),
    mcpServers: { other, paseo: { type: "http", url: daemon.url, headers: { Authorization: "Bearer owner-token" } } },
  });
  assert.equal((await h.prompt("Hello")).state, "completed");
  const [worker] = h.launches;
  const server = paseoUrl(worker)!;
  assert.match(server.url, /\/cheapskate\/paseo\//);
  assert.equal(server.headers, undefined, "the owner's token must not be stored on the backend");
  assert.deepEqual((worker.config.mcpServers as Record<string, unknown>).other, other);
  assert.equal((await h.read()).worker?.proxyUrl, server.url);
  await (await fetch(server.url)).text();
  assert.deepEqual(daemon.authorizations, ["Bearer owner-token"]);

  await h.prompt("Again");
  assert.equal(h.launches.length, 1, "an unchanged proxy URL keeps the backend");
});

test("a backend is not given a Paseo server when the owner has none", { timeout: 5000 }, async (t) => {
  const h = await harness(t, {
    proxy: createPaseoProxy(),
    mcpServers: { paseo: { type: "stdio", command: "not-paseo" } },
  });
  await h.prompt("Hello");
  assert.equal(paseoUrl(h.launches[0]), undefined);
});

for (const [name, proxyUrl] of [
  ["from before the proxy", undefined],
  ["with the previous daemon's proxy port", "http://127.0.0.1:1/cheapskate/paseo/stale"],
] as const) {
  test(`a saved backend ${name} is replaced and given the history`, { timeout: 5000 }, async (t) => {
    const daemon = await fakeDaemon(t);
    const h = await harness(t, {
      proxy: createPaseoProxy(),
      mcpServers: { paseo: { type: "http", url: daemon.url } },
      checkpoint: {
        items: [{ type: "user_message", id: "earlier", text: "Remember the earlier requirement" }],
        lastSelection: primary,
        worker: { id: "stale-worker", selection: primary, inFlight: false, config: { mode: "auto", options: {} }, proxyUrl },
      },
    });
    assert.equal((await h.prompt("Carry on")).state, "completed");
    assert.equal(h.launches.length, 1);
    assert.notEqual(h.launches[0].id, "stale-worker");
    assert.match(h.launches[0].sends[0].text, /Remember the earlier requirement/);
    assert.equal((await h.read()).worker?.proxyUrl, paseoUrl(h.launches[0])!.url);
  });
}

test("a turn the backend starts by itself is mirrored, saved and receipted", { timeout: 5000 }, async (t) => {
  const h = await harness(t);
  await h.prompt("Hello");
  const [worker] = h.launches;
  await until(() => worker.listeners.size === 1, "the idle watcher");
  const before = h.items().length;

  worker.emit({ type: "timeline", turnId: "wake", item: { type: "user_message", text: "Sent straight to the backend" } });
  worker.emit({ type: "turn_started", turnId: "wake" });
  worker.emit({ type: "timeline", turnId: "wake", item: { type: "reasoning", text: "Thinking" } });
  worker.emit({ type: "permission_requested", request: { id: "approve", name: "shell", kind: "tool", title: "Run?" } });
  await until(() => h.events.some((event) => event.type === "session.permission"), "the permission request");
  const request = h.events.find((event) => event.type === "session.permission")!;
  await h.connection.send({
    type: "session.permission", sessionId: "session", permissionId: request.request.id, response: { behavior: "allow" },
  });
  assert.deepEqual(worker.responses, [{ requestId: "approve", response: { behavior: "allow" } }]);
  worker.emit({ type: "permission_resolved", requestId: "approve" });
  worker.emit({ type: "timeline", turnId: "wake", item: {
    type: "tool_call", callId: "call", name: "shell", status: "completed", error: null,
    detail: { type: "plain_text", text: "done" },
  } });
  worker.emit({ type: "timeline", turnId: "wake", item: { type: "assistant_message", text: "Handled it" } });
  worker.emit({ type: "turn_completed", turnId: "wake", usage: { inputTokens: 3, outputTokens: 4 } });
  await until(() => h.ended().length === 2, "the mirrored turn to end");

  assert.deepEqual(h.turns().slice(-2).map(({ state }) => state), ["started", "completed"]);
  assert.deepEqual(h.items().slice(before).map(({ type }) => type),
    ["user_message", "reasoning", "tool_call", "assistant_message"]);
  assert.ok(h.events.some((event) => event.type === "session.permission_resolved"));
  assert.ok(h.events.some((event) => event.type === "session.usage"));
  const saved = await h.read();
  assert.ok(saved.items.some((item) => item.type === "user_message" && item.text === "Sent straight to the backend"));
  assert.ok(saved.items.some((item) => item.type === "assistant_message" && item.text === "Handled it"));
  assert.equal(saved.worker?.inFlight, false);
  assert.equal(h.receipts.length, 2);
  assert.equal(h.receipts[1].state, "completed");

  await until(() => worker.listeners.size === 1, "the watcher to stay armed");
  worker.emit({ type: "turn_started", turnId: "again" });
  worker.emit({ type: "turn_completed", turnId: "again" });
  await until(() => h.ended().length === 3, "a second mirrored turn");
});

test("a turn that starts while the last one is being recorded is not lost", { timeout: 5000 }, async (t) => {
  let launched: Backend[] = [];
  let woken = false;
  const h = await harness(t, {
    onReceipt: () => {
      if (woken) return;
      woken = true;
      const [worker] = launched;
      worker.emit({ type: "turn_started", turnId: "early" });
      worker.emit({ type: "timeline", turnId: "early", item: { type: "assistant_message", text: "Early wake" } });
      worker.emit({ type: "turn_completed", turnId: "early" });
    },
  });
  launched = h.launches;
  await h.send("Hello");
  await until(() => h.ended().length === 2, "both turns");
  assert.ok(h.items().some((item) => item.type === "assistant_message" && item.text === "Early wake"));
});

test("a delivered notification that hits a quota is replayed on the next backend", { timeout: 5000 }, async (t) => {
  const h = await harness(t);
  await h.prompt("Hello");
  const [worker] = h.launches;
  await until(() => worker.listeners.size === 1, "the idle watcher");

  worker.emit({ type: "timeline", turnId: "wake", item: notification("The worker finished its task") });
  worker.emit({ type: "turn_started", turnId: "wake" });
  worker.emit({ type: "turn_failed", turnId: "wake", error: "Rate limit exceeded. retry-after: 600" });
  await until(() => h.ended().length === 2, "the replayed turn");

  const ended = h.ended()[1];
  assert.equal(ended.state, "completed", ended.error?.message);
  assert.equal(h.turns().filter((event) => event.turnId === ended.turnId).length, 2, "one turn covers the replay");
  assert.equal(worker.archived, true);
  assert.equal(h.launches.length, 2);
  assert.equal(h.launches[1].config.provider, fallback);
  const sent = h.launches[1].sends[0].text;
  assert.equal(sent.match(/The worker finished its task/g)?.length, 1, "the replayed message is not repeated as history");
  const saved = await h.read();
  assert.ok(saved.limits?.[primary]?.resetAt! > Date.now());
  assert.ok(saved.items.some((item) => item.type === "assistant_message" && item.text === `answer from ${fallback}`));
  assert.deepEqual(h.receipts[1].steps.map(({ result }) => result), ["limit", "answered"]);
});

test("a later backend still reads the message that woke this one", { timeout: 5000 }, async (t) => {
  const h = await harness(t);
  await h.prompt("Hello");
  const [worker] = h.launches;
  await until(() => worker.listeners.size === 1, "the idle watcher");
  worker.emit({ type: "timeline", turnId: "wake", item: notification("Worker result: 42") });
  worker.emit({ type: "turn_started", turnId: "wake" });
  worker.emit({ type: "turn_completed", turnId: "wake" });
  await until(() => h.ended().length === 2, "the mirrored turn");
  const mirrored = h.items().find((item) => item.type === "tool_call" && item.name === "agent_finished");
  assert.ok(mirrored, "the notification is shown");

  worker.onSend = () => worker.emit({ type: "turn_started", turnId: "limited" });
  await h.send("What did it say?");
  await until(() => worker.sends.length === 2, "the follow-up");
  worker.emit({ type: "turn_failed", turnId: "limited", error: "Rate limit exceeded" });
  await until(() => h.ended().length === 3, "the fallback turn");
  assert.match(h.launches[1].sends[0].text, /User: Worker result: 42/);
});

test("a failed self-started turn with tool activity is reported, not replayed", { timeout: 5000 }, async (t) => {
  const h = await harness(t);
  await h.prompt("Hello");
  const [worker] = h.launches;
  await until(() => worker.listeners.size === 1, "the idle watcher");
  worker.emit({ type: "timeline", turnId: "wake", item: { type: "user_message", text: "Do it" } });
  worker.emit({ type: "turn_started", turnId: "wake" });
  worker.emit({ type: "timeline", turnId: "wake", item: {
    type: "tool_call", callId: "call", name: "shell", status: "completed", error: null,
    detail: { type: "plain_text", text: "done" },
  } });
  worker.emit({ type: "turn_failed", turnId: "wake", error: "Rate limit exceeded" });
  await until(() => h.ended().length === 2, "the failed turn");
  assert.equal(h.ended()[1].state, "failed");
  assert.match(h.ended()[1].error!.message, /after tool activity/);
  assert.equal(h.launches.length, 1);
  assert.equal(worker.archived, true);
});

test("a prompt that arrives during a self-started turn is steered into it", { timeout: 5000 }, async (t) => {
  const h = await harness(t);
  await h.prompt("Hello");
  const [worker] = h.launches;
  await until(() => worker.listeners.size === 1, "the idle watcher");
  worker.emit({ type: "turn_started", turnId: "wake" });
  await until(() => h.turns().length === 3, "the mirrored turn");
  const { turnId } = h.turns()[2];

  await h.send("Also check the logs");
  await until(() => worker.sends.some(({ steer }) => steer), "the steer");
  // The backend echoes a steered message; it must not be shown twice.
  worker.emit({ type: "timeline", turnId: "wake", item: { type: "user_message", text: "Also check the logs" } });
  worker.emit({ type: "turn_completed", turnId: "wake" });
  await until(() => h.ended().length === 2, "the mirrored turn to end");

  assert.ok(h.events.every((event) => event.type !== "session.prompt_result" || event.result.type !== "failed"));
  assert.ok(h.events.some((event) => event.type === "session.prompt_result"
    && event.result.type === "turn" && event.result.turnId === turnId));
  assert.equal(h.items().filter((item) => item.type === "user_message" && item.text === "Also check the logs").length, 1);
  assert.equal(worker.sends.length, 2);
});

test("a backend that cannot be steered gets the queued prompt when its own turn ends", { timeout: 5000 }, async (t) => {
  const h = await harness(t, { family: "plain" });
  await h.prompt("Hello");
  const [worker] = h.launches;
  await until(() => worker.listeners.size === 1, "the idle watcher");
  worker.emit({ type: "turn_started", turnId: "wake" });
  await until(() => h.turns().length === 3, "the mirrored turn");
  await h.send("Queued instruction");
  await until(() => h.events.some((event) => event.type === "session.notice"), "the held notice");
  assert.equal(worker.sends.length, 1);
  worker.emit({ type: "turn_completed", turnId: "wake" });
  await until(() => h.ended().length === 2, "the queued prompt's answer");
  assert.equal(h.ended()[1].state, "completed");
  assert.deepEqual(worker.sends.map(({ text }) => text).slice(1), ["Queued instruction"]);
});

test("Stop during a self-started turn stops the backend", { timeout: 5000 }, async (t) => {
  const h = await harness(t);
  await h.prompt("Hello");
  const [worker] = h.launches;
  await until(() => worker.listeners.size === 1, "the idle watcher");
  worker.emit({ type: "turn_started", turnId: "wake" });
  await until(() => h.turns().length === 3, "the mirrored turn");
  await h.connection.send({ type: "session.interrupt", requestId: "stop", sessionId: "session" });
  assert.equal(h.ended()[1].state, "canceled");
  assert.deepEqual(h.stopped, [worker.id]);
});

test("the watcher is released during a chat turn and when the session closes", { timeout: 5000 }, async (t) => {
  const h = await harness(t);
  await h.prompt("Hello");
  const [worker] = h.launches;
  await until(() => worker.listeners.size === 1, "the idle watcher");
  worker.onSend = () => {};
  await h.send("Next");
  await until(() => worker.sends.length === 2, "the second prompt");
  assert.equal(worker.listeners.size, 1, "only the chat turn follows the backend");
  worker.emit({ type: "turn_started", turnId: "chat" });
  worker.emit({ type: "turn_completed", turnId: "chat" });
  await until(() => h.ended().length === 2 && worker.listeners.size === 1, "the watcher to return");
  await h.connection.send({ type: "session.close", requestId: "close", sessionId: "session" });
  assert.equal(worker.listeners.size, 0);
});

test("opening a session watches the saved backend", { timeout: 5000 }, async (t) => {
  const h = await harness(t, {
    existing: "saved",
    checkpoint: { items: [], lastSelection: primary, worker: { id: "saved", selection: primary, inFlight: false } },
  });
  const worker = h.agents.get("saved")!;
  await until(() => worker.listeners.size === 1, "the watcher");
  worker.emit({ type: "turn_started", turnId: "wake" });
  worker.emit({ type: "timeline", turnId: "wake", item: { type: "assistant_message", text: "After restart" } });
  worker.emit({ type: "turn_completed", turnId: "wake" });
  await until(() => h.ended().length === 1, "the mirrored turn");
  assert.ok(h.items().some((item) => item.type === "assistant_message" && item.text === "After restart"));
  assert.equal(h.launches.length, 0);
});

test("keeps the owner runtime alive while an unarchived backend holds its Paseo proxy", { timeout: 5000 }, async (t) => {
  const h = await harness(t);
  const canStop = async (requestId: string) => {
    await h.connection.send({ type: "session.can_stop_runtime", requestId, sessionId: "session" });
    await until(() => h.events.some((event) => event.type === "session.can_stop_runtime" && event.requestId === requestId), requestId);
    const reply = h.events.find((event) => event.type === "session.can_stop_runtime" && event.requestId === requestId);
    assert.equal(reply?.type, "session.can_stop_runtime");
    return reply.canStop;
  };
  assert.equal(await canStop("stop-1"), true);
  await h.prompt("Hello");
  assert.equal(await canStop("stop-2"), false);
  await h.launches[0].archive();
  assert.equal(await canStop("stop-3"), true);
});

test("two back-to-back self-started turns emitted in one burst are both mirrored in order", { timeout: 5000 }, async (t) => {
  const h = await harness(t);
  await h.prompt("Hello");
  const [worker] = h.launches;
  await until(() => worker.listeners.size === 1, "the idle watcher");

  worker.emit({ type: "timeline", turnId: "wake-1", item: { type: "user_message", text: "First wake" } });
  worker.emit({ type: "turn_started", turnId: "wake-1" });
  worker.emit({ type: "timeline", turnId: "wake-1", item: { type: "assistant_message", text: "First reply" } });
  worker.emit({ type: "turn_completed", turnId: "wake-1" });
  worker.emit({ type: "timeline", turnId: "wake-2", item: { type: "user_message", text: "Second wake" } });
  worker.emit({ type: "turn_started", turnId: "wake-2" });
  worker.emit({ type: "timeline", turnId: "wake-2", item: { type: "assistant_message", text: "Second reply" } });
  worker.emit({ type: "turn_completed", turnId: "wake-2" });

  await until(() => h.ended().length === 3, "both mirrored turns");
  const texts = h.items().flatMap((item) =>
    item.type === "user_message" || item.type === "assistant_message" ? [item.text] : []);
  assert.deepEqual(texts.slice(-4), ["First wake", "First reply", "Second wake", "Second reply"]);
  const saved = await h.read();
  const savedTexts = saved.items.flatMap((item) =>
    item.type === "user_message" || item.type === "assistant_message" ? [item.text] : []);
  assert.deepEqual(savedTexts.slice(-4), ["First wake", "First reply", "Second wake", "Second reply"]);
  assert.equal(h.receipts.length, 3);
});
