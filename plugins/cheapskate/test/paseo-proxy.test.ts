import assert from "node:assert/strict";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { createPaseoProxy } from "../server/paseo-proxy.ts";

type Seen = { method?: string; url?: string; headers: IncomingMessage["headers"]; body: string };

async function upstream(t: TestContext, handle?: (req: IncomingMessage, res: ServerResponse) => void) {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    if (handle) return handle(req, res);
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "session-1" });
      res.end(JSON.stringify({ echo: body }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const port = (server.address() as AddressInfo).port;
  return { seen, url: `http://127.0.0.1:${port}/_internal/mcp/agents`, host: `127.0.0.1:${port}` };
}

function proxyFor(t: TestContext) {
  const proxy = createPaseoProxy();
  t.after(() => proxy.close());
  return proxy;
}

test("forwards POST, GET and DELETE with the owner's credential and MCP headers", { timeout: 5000 }, async (t) => {
  const daemon = await upstream(t);
  const proxy = proxyFor(t);
  const url = (await proxy.route("owner", { url: daemon.url, headers: { Authorization: "Bearer owner-token" } }))!;
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/cheapskate\/paseo\/[A-Za-z0-9_-]{43}$/);

  const post = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream",
      "mcp-session-id": "session-1", "last-event-id": "7", authorization: "Bearer intruder",
    },
    body: '{"jsonrpc":"2.0"}',
  });
  assert.equal(post.status, 200);
  assert.equal(post.headers.get("mcp-session-id"), "session-1");
  assert.deepEqual(await post.json(), { echo: '{"jsonrpc":"2.0"}' });
  await (await fetch(url, { method: "GET" })).text();
  await (await fetch(url, { method: "DELETE" })).text();

  assert.deepEqual(daemon.seen.map(({ method }) => method), ["POST", "GET", "DELETE"]);
  const [first] = daemon.seen;
  assert.equal(first.url, "/_internal/mcp/agents");
  assert.equal(first.headers.host, daemon.host);
  assert.equal(first.headers.authorization, "Bearer owner-token");
  assert.equal(first.headers["content-type"], "application/json");
  assert.equal(first.headers.accept, "application/json, text/event-stream");
  assert.equal(first.headers["mcp-session-id"], "session-1");
  assert.equal(first.headers["last-event-id"], "7");
});

test("drops a client credential and caller query when the owner has no header", { timeout: 5000 }, async (t) => {
  const daemon = await upstream(t);
  const proxy = proxyFor(t);
  const url = (await proxy.route("owner", { url: daemon.url }))!;
  await (await fetch(`${url}?callerAgentId=someone-else`, { headers: { authorization: "Bearer intruder" } })).text();
  assert.equal(daemon.seen[0].headers.authorization, undefined);
  assert.equal(daemon.seen[0].url, "/_internal/mcp/agents");
});

test("answers 404 for a missing or unknown capability token and never reaches the daemon", { timeout: 5000 }, async (t) => {
  const daemon = await upstream(t);
  const proxy = proxyFor(t);
  const url = (await proxy.route("owner", { url: daemon.url }))!;
  const origin = new URL(url).origin;
  for (const path of ["/", "/cheapskate/paseo/", "/cheapskate/paseo/nope", "/_internal/mcp/agents", new URL(url).pathname + "/x"]) {
    const response = await fetch(origin + path, { method: "POST", body: "{}" });
    assert.equal(response.status, 404, path);
  }
  assert.equal((await fetch(url, { method: "PUT", body: "{}" })).status, 405);
  assert.deepEqual(daemon.seen, []);
});

test("a later session.open keeps the URL and replaces the upstream and its token", { timeout: 5000 }, async (t) => {
  const before = await upstream(t);
  const after = await upstream(t);
  const proxy = proxyFor(t);
  const first = (await proxy.route("owner", { url: before.url, headers: { Authorization: "Bearer old" } }))!;
  const second = (await proxy.route("owner", { url: after.url, headers: { Authorization: "Bearer new" } }))!;
  assert.equal(second, first);
  await (await fetch(first)).text();
  assert.deepEqual(before.seen, []);
  assert.equal(after.seen[0].headers.authorization, "Bearer new");

  const other = (await proxy.route("other-owner", { url: before.url }))!;
  assert.notEqual(other, first);
  assert.equal(await proxy.route("owner", undefined), undefined);
  assert.equal((await fetch(first)).status, 404);
  proxy.remove("other-owner");
  assert.equal((await fetch(other)).status, 404);
});

test("streams server-sent events as they arrive and aborts upstream when the client leaves", { timeout: 5000 }, async (t) => {
  const closed = Promise.withResolvers<void>();
  let stream: ServerResponse | undefined;
  const daemon = await upstream(t, (req, res) => {
    stream = res;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.flushHeaders();
    req.resume();
    res.on("close", () => closed.resolve());
  });
  const proxy = proxyFor(t);
  const url = (await proxy.route("owner", { url: daemon.url }))!;

  const client = request(url, { headers: { accept: "text/event-stream" } });
  client.end();
  // Headers arrive before the daemon has written any event.
  const response = await new Promise<IncomingMessage>((resolve) => client.on("response", resolve));
  assert.equal(response.headers["content-type"], "text/event-stream");
  const event = new Promise<string>((resolve) => response.once("data", (chunk) => resolve(String(chunk))));
  stream!.write("data: one\n\n");
  assert.equal(await event, "data: one\n\n");
  client.destroy();
  await closed.promise;
});

test("reports an unreachable daemon and stops listening on close", { timeout: 5000 }, async (t) => {
  const gone = createServer();
  await new Promise<void>((resolve) => gone.listen(0, "127.0.0.1", resolve));
  const port = (gone.address() as AddressInfo).port;
  await new Promise((resolve) => gone.close(resolve));
  const proxy = proxyFor(t);
  const url = (await proxy.route("owner", { url: `http://127.0.0.1:${port}/_internal/mcp/agents` }))!;
  assert.equal((await fetch(url, { method: "POST", body: "{}" })).status, 502);
  await proxy.close();
  await assert.rejects(fetch(url));
  assert.equal(await proxy.route("owner", { url: "http://127.0.0.1:1/" }), undefined);
});
