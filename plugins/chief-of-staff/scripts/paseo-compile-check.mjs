// Simulates a clean Git install: copies plugins/chief-of-staff to an empty temp
// directory with no node_modules anywhere above it, compiles it with the
// installed Paseo daemon's real plugin compiler, evaluates both bundles, and
// exercises the server RPC handlers end-to-end against a temporary PASEO_HOME.
//
//   node scripts/paseo-compile-check.mjs [path/to/@getpaseo/server/dist/server/server/plugins]
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function daemonPluginsDir() {
  if (process.argv[2]) return process.argv[2];
  const cli = realpathSync(execFileSync("sh", ["-c", "command -v paseo"], { encoding: "utf8" }).trim());
  const marker = `${sep}@getpaseo${sep}cli${sep}`;
  const cliDir = cli.slice(0, cli.lastIndexOf(marker) + marker.length - 1);
  return join(cliDir, "node_modules/@getpaseo/server/dist/server/server/plugins");
}

const pluginsDir = daemonPluginsDir();
const { compileDirectoryPlugin } = await import(pathToFileURL(join(pluginsDir, "compiler.js")).href);
const { evaluateBundle } = await import(pathToFileURL(join(pluginsDir, "bundle-evaluator.js")).href);

const staging = mkdtempSync(join(tmpdir(), "chief-of-staff-install-"));
const tempPaseoHome = mkdtempSync(join(tmpdir(), "chief-of-staff-home-"));
const plugin = join(staging, "plugin");
const tracked = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "."], {
  cwd: root,
  encoding: "utf8",
})
  .split("\n")
  .filter(Boolean);
for (const file of tracked) cpSync(join(root, file), join(plugin, file), { recursive: true });

let failed = false;
const check = (ok, message) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${message}`);
  if (!ok) failed = true;
};

const prevPaseoHome = process.env.PASEO_HOME;
process.env.PASEO_HOME = tempPaseoHome;

try {
  const started = Date.now();
  const { manifest, clientBundle, serverBundle } = await compileDirectoryPlugin(plugin, "0.22.4");
  check(manifest.id === "chief-of-staff", `manifest validated: id=${manifest.id}, paseo=${manifest.requirements?.paseo}`);
  check(true, `compiled without node_modules in ${Date.now() - started} ms`);
  check(
    true,
    `client bundle ${(clientBundle.length / 1024).toFixed(0)} KiB, server bundle ${(serverBundle.length / 1024).toFixed(0)} KiB`,
  );

  // Client bundle evaluation with native Platform.OS = "ios"
  const stubModule = new Proxy(
    {},
    { get: (_target, key) => (key === "__esModule" ? true : key === "Platform" ? { OS: "ios", select: (o) => o.ios ?? o.default } : () => null) },
  );
  const daemonRequire = createRequire(join(pluginsDir, "compiler.js"));
  const clientRequire = (name) => (name === "zod" || name === "@getpaseo/plugin" ? daemonRequire(name) : stubModule);
  const clientExports = (0, eval)(clientBundle)(clientRequire);
  const registrations = [];
  const methods = [
    "addScreen",
    "addSidebarHeaderItem",
    "addSettingsScreen",
    "addWorkspacePanel",
    "addCommandCenterItem",
    "addSlashCommand",
    "openSettings",
  ];
  const clientContext = Object.fromEntries(
    methods.map((method) => [
      method,
      (contribution) => {
        if (method !== "openSettings") {
          registrations.push(`${method}:${contribution.id ?? contribution.name}`);
        }
        return () => {};
      },
    ]),
  );
  const clientCleanup = clientExports.default(clientContext);
  check(typeof clientCleanup === "function", `client registered ${registrations.length} contributions: ${registrations.join(", ")}`);
  check(registrations.length === 13, `expected 13 client registrations, got ${registrations.length}`);
  clientCleanup();

  // Server bundle evaluation with isolated temp PASEO_HOME
  const setup = evaluateBundle(serverBundle);
  const handlers = new Map();
  const settings = [];
  const hooks = [];
  const cleanup = setup({
    handle: (contract, handler) => handlers.set(contract.name, { contract, handler }),
    registerSettings: (def) => settings.push(def.id),
    addHook: (name) => {
      hooks.push(name);
      return () => {};
    },
  });
  check(settings.includes("display"), `server registered settings: ${settings.join(", ")}`);
  check(handlers.size === 21, `server registered ${handlers.size} RPC handlers: ${[...handlers.keys()].join(", ")}`);
  check(
    hooks.includes("agent.turn.before") && hooks.includes("agent.turn.after"),
    `server registered turn hooks: ${hooks.join(", ")}`,
  );

  // Minimal fake PaseoApi
  const sent = [];
  const agents = new Map();
  const paseo = {
    config: {
      get: async () => ({ config: { mcp: { injectIntoAgents: true } } }),
      patch: async () => ({}),
    },
    workspaces: {
      open: async (dir) => ({
        id: "ws-chief",
        agents: {
          create: async (opts) => {
            const agent = {
              id: "agent-chief-1",
              workspaceId: "ws-chief",
              title: opts.title,
              provider: opts.config.provider.split("/")[0],
              model: opts.config.provider.split("/")[1] ?? null,
              status: "idle",
              cwd: dir,
              currentModeId: opts.config.modeId ?? null,
              thinkingOptionId: null,
              pendingPermissions: [],
              requiresAttention: false,
              attentionReason: null,
              lastError: null,
              updatedAt: "2027-01-08T09:00:00Z",
              archivedAt: null,
              labels: opts.labels ?? {},
            };
            agents.set(agent.id, agent);
            return agent;
          },
        },
      }),
      ref: () => ({
        refresh: async () => ({
          projectId: "proj-chief",
          projectRootPath: join(tempPaseoHome, "plugin-data", "chief-of-staff", "home"),
          projectCustomName: "Chief of Staff",
          title: "Chief of Staff",
        }),
        setTitle: async () => {},
      }),
    },
    agents: {
      list: async () => ({ entries: [...agents.values()].map((agent) => ({ agent })), pageInfo: { nextCursor: null } }),
      ref: (id) => ({
        refresh: async () => {
          const agent = agents.get(id);
          if (!agent) throw new Error(`Agent not found: ${id}`);
          return { agent };
        },
        send: async (text, opts) => {
          sent.push({ id, text, opts });
        },
        archive: async () => {
          const agent = agents.get(id);
          if (agent) agent.archivedAt = "2027-01-08T10:00:00Z";
        },
      }),
    },
  };

  const call = async (name, input) => {
    const entry = handlers.get(name);
    if (!entry) throw new Error(`Missing handler ${name}`);
    const raw = await entry.handler(entry.contract.input.parse(input), { paseo });
    return entry.contract.output.parse(raw);
  };

  const cfg = await call("chief-of-staff.config.read", {});
  check(cfg.resolvedHome.startsWith(tempPaseoHome), `config.read resolvedHome under temp PASEO_HOME`);

  const launched = await call("chief-of-staff.chief.launch", { provider: "anthropic/claude-sonnet-4", modeId: "" });
  check(launched.agentId === "agent-chief-1", `chief.launch created ${launched.agentId}`);

  const card = { id: "venue", priority: "high", title: "Pick a room", options: ["Smaller room", "Larger room"] };
  const boardPath = join(cfg.resolvedHome, "board.json");
  writeFileSync(
    boardPath,
    JSON.stringify({
      updated: "2027-01-08T09:00:00+00:00",
      secretTopLevel: "TOP_SECRET",
      waiting: [{ ...card, internalNote: "INTERNAL_SECRET" }],
      review: [],
      working: [],
      routines: [{ id: "heartbeat", title: "Regular check" }],
      reminders: [],
      handled: [{ id: "old", title: "Old task" }],
    }),
  );

  const loaded = await call("chief-of-staff.state.load", {});
  check(loaded.board !== null && loaded.counts.waiting === 1, "state.load returned valid board");
  check(!JSON.stringify(loaded.board).includes("SECRET"), "state.load stripped private fields");
  check(loaded.setupNeeded === true, "state.load detected setupNeeded=true on seeded profile.md");

  const answered = await call("chief-of-staff.board.answer", { item: card, answer: "Board venue: Smaller room" });
  check(
    answered.message === "Board venue: Smaller room" && sent.at(-1)?.opts?.activeTurnBehavior === "steer",
    "board.answer stripped duplicate prefix and sent with steer",
  );

  const routineRejected = await call("chief-of-staff.board.answer", {
    item: { id: "heartbeat", title: "Regular check" },
    answer: "Stop",
  }).then(() => false, () => true);
  check(routineRejected, "board.answer rejected routines card");

  const staleRejected = await call("chief-of-staff.board.answer", {
    item: { id: "venue", title: "Changed card" },
    answer: "Smaller room",
  }).then(() => false, () => true);
  check(staleRejected, "board.answer rejected stale card");

  writeFileSync(boardPath, "{not valid json");
  const degraded = await call("chief-of-staff.state.load", {});
  check(degraded.board === null && typeof degraded.boardError === "string", "state.load survived malformed board.json");

  const listed = await call("chief-of-staff.files.list", { path: "" });
  check(listed.entries.some((e) => e.name === "profile.md"), "files.list returned seeded profile.md");

  const escapeRejected = await call("chief-of-staff.files.read", { path: "../config.json" }).then(() => false, () => true);
  check(escapeRejected, "files.read rejected path traversal outside home");

  await cleanup?.();
} catch (error) {
  check(false, error instanceof Error ? error.stack ?? error.message : String(error));
} finally {
  if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = prevPaseoHome;
  rmSync(staging, { recursive: true, force: true });
  rmSync(tempPaseoHome, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
