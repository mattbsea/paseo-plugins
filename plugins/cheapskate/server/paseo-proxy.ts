// A loopback stand-in for the owner's `paseo` MCP server. Paseo binds an agent's MCP token to
// that agent, so a hidden backend that used its own token would create workers, subscriptions and
// heartbeats it loses on the next model switch. Forwarding with the owner's headers makes every
// call run as the visible Cheapskate agent.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, request as httpRequest, type ClientRequest, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { pipeline } from "node:stream";

const routePrefix = "/cheapskate/paseo/";
const methods = new Set(["GET", "POST", "DELETE"]);
const hopByHop = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection",
  "te", "trailer", "transfer-encoding", "upgrade",
]);

export type PaseoUpstream = { url: string; headers?: Record<string, string> };

export type PaseoProxy = {
  /** Points the owner's route at its latest upstream and returns the URL to give its backends. */
  route(owner: string, upstream: PaseoUpstream | undefined): Promise<string | undefined>;
  remove(owner: string): void;
  close(): Promise<void>;
};

type Route = { token: string; digest: Buffer; upstream: PaseoUpstream };

const digest = (token: string) => createHash("sha256").update(token).digest();

function endToEnd(headers: IncomingHttpHeaders) {
  const named = new Set(String(headers.connection ?? "").toLowerCase().split(",").map((name) => name.trim()));
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !hopByHop.has(name) && !named.has(name)));
}

function reject(request: IncomingMessage, response: ServerResponse, status: number) {
  request.resume();
  response.writeHead(status, { "content-length": "0" }).end();
}

export function createPaseoProxy(): PaseoProxy {
  const routes = new Map<string, Route>();
  const upstreamRequests = new Set<ClientRequest>();
  let closed = false;

  function find(path: string) {
    if (!path.startsWith(routePrefix)) return;
    const candidate = digest(path.slice(routePrefix.length));
    let match: Route | undefined;
    // Compare against every route so timing does not say which one was close.
    for (const route of routes.values()) if (timingSafeEqual(route.digest, candidate)) match = route;
    return match;
  }

  function forward(request: IncomingMessage, response: ServerResponse) {
    const route = find((request.url ?? "").split("?", 1)[0]);
    if (!route) return reject(request, response, 404);
    if (!methods.has(request.method ?? "")) return reject(request, response, 405);

    const headers: Record<string, string | string[] | undefined> = endToEnd(request.headers);
    // The client's credentials never reach the daemon. Only the owner's do.
    delete headers.authorization;
    for (const [name, value] of Object.entries(route.upstream.headers ?? {})) headers[name.toLowerCase()] = value;
    delete headers.host;
    // Node does not chunk a GET or DELETE body unless asked to.
    if (request.headers["transfer-encoding"]) headers["transfer-encoding"] = "chunked";

    const url = new URL(route.upstream.url);
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const fail = () => {
      if (response.headersSent) response.destroy();
      else reject(request, response, 502);
    };
    let outgoing: ClientRequest;
    try {
      outgoing = send(url, { method: request.method, headers, agent: false });
    } catch {
      return fail();
    }
    upstreamRequests.add(outgoing);
    outgoing.on("close", () => upstreamRequests.delete(outgoing));
    outgoing.on("error", () => {
      if (!response.destroyed) fail();
    });
    outgoing.on("response", (incoming) => {
      response.writeHead(incoming.statusCode ?? 502, endToEnd(incoming.headers));
      // An event stream may stay silent for minutes; the client needs the headers now.
      response.flushHeaders();
      pipeline(incoming, response, () => {});
    });
    response.on("close", () => {
      if (!response.writableFinished) outgoing.destroy();
    });
    request.on("error", () => outgoing.destroy());
    request.pipe(outgoing);
  }

  const server = createServer(forward);
  let listening: Promise<number> | undefined;

  function listen() {
    listening ??= new Promise<number>((resolve, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", rejectListen);
        // The proxy must never keep the plugin process alive on its own.
        server.unref();
        resolve((server.address() as AddressInfo).port);
      });
    }).catch((error: unknown) => {
      listening = undefined;
      throw error;
    });
    return listening;
  }

  return {
    async route(owner, upstream) {
      if (closed || !upstream) {
        routes.delete(owner);
        return;
      }
      const token = routes.get(owner)?.token ?? randomBytes(32).toString("base64url");
      routes.set(owner, { token, digest: digest(token), upstream });
      const port = await listen();
      return `http://127.0.0.1:${port}${routePrefix}${token}`;
    },
    remove(owner) {
      routes.delete(owner);
    },
    async close() {
      closed = true;
      routes.clear();
      for (const outgoing of upstreamRequests) outgoing.destroy();
      const port = await listening?.catch(() => undefined);
      if (port === undefined || !server.listening) return;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
