/**
 * The watch runner: runs the scripts in the home's `watches/` folder on their schedules while the
 * daemon is up, and starts an agent for output that is new. No model is involved until then.
 *
 * The script contract is FirstMate's (`plugins/firstmate/server/watches.ts`):
 *
 * - exit 0, nothing on stdout: no change; nothing happens
 * - exit 0 with output: something to handle
 * - a non-zero exit, a timeout or a script that will not start: a failure, shown in the app; it never
 *   starts an agent
 *
 * **Duplicates.** An output identical to the watch's last one is the same event and is ignored, until
 * a run prints nothing: after that the same words are a new event.
 *
 * **One agent at a time.** While a watch's last agent is still working, new events wait, and the next
 * agent gets all of them. A try that fails is retried on later ticks, `MAX_ATTEMPTS` in all, reusing
 * the worktree; pausing and resuming the watch allows more.
 *
 * Everything is kept in `plugin-data/chief-of-staff/watches.json`, saved before an agent is asked for.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { access, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { WatchResult, WatchSummary } from "../shared/watches";
import { serialized } from "./serialize";
import { listWatches, setAsideWatch, type WatchFile } from "./watch-files";
import type { LaunchRequest, WatchAgents, WatchEvent } from "./watch-launch";
import { runWatchScript, type RunResult } from "./watch-run";
import { isDue } from "./watch-schedule";

export const WATCH_TIMEOUT_MS = 2 * 60 * 1000;
export const MAX_OUTPUT_CHARS = 16000;
export const MAX_ERROR_CHARS = 1500;
/** Events waiting for an agent; past this the oldest go. */
export const MAX_PENDING = 10;
export const MAX_ATTEMPTS = 3;
const MINUTE_MS = 60 * 1000;

interface WatchRecord {
  lastRunAt: string | null;
  lastResult: WatchResult;
  lastOutput: string | null;
  lastOutputAt: string | null;
  lastError: string | null;
  /** The fingerprint of the last event, until a run prints nothing. */
  seen: string | null;
  pending: WatchEvent[];
  dropped: number;
  /** An agent being started; kept across failures and restarts so it is not started twice. */
  launch: { taskId: string; workspaceId: string | null } | null;
  attempts: number;
  launchError: string | null;
  agentId: string | null;
}

interface RunnerState {
  watches: Record<string, WatchRecord>;
}

export interface WatchRunnerOptions {
  /** The Chief of Staff home, or null while none is prepared. */
  home: () => Promise<string | null>;
  /** Names the user has paused. */
  paused: () => Promise<readonly string[]>;
  /** Paseo, or null until the plugin has been handed it; events wait meanwhile. */
  agents: (home: string) => Promise<WatchAgents | null>;
  stateFile: string;
  /** Where each script's `CHIEF_OF_STAFF_WATCH_STATE` directory goes. */
  scriptStateRoot: string;
  now?: () => Date;
  run?: typeof runWatchScript;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

function blank(): WatchRecord {
  return {
    lastRunAt: null,
    lastResult: "never",
    lastOutput: null,
    lastOutputAt: null,
    lastError: null,
    seen: null,
    pending: [],
    dropped: 0,
    launch: null,
    attempts: 0,
    launchError: null,
    agentId: null,
  };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function stamp(at: Date): string {
  return at.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function fingerprint(output: string): string {
  return createHash("sha256").update(output.replace(/\r\n?/g, "\n").trim()).digest("hex");
}

function clip(text: string, cutAlready: boolean): string {
  if (text.length <= MAX_OUTPUT_CHARS && !cutAlready) return text;
  return `${text.slice(0, MAX_OUTPUT_CHARS).trimEnd()}\n[output truncated]`;
}

/** An id that is safe in a branch name and a label. */
function newTaskId(watch: string): string {
  const slug = watch.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 32).replace(/^-+|-+$/g, "");
  return `watch-${slug || "event"}-${randomBytes(3).toString("hex")}`;
}

function failureReason(result: RunResult, timeoutMs: number): string | null {
  if (result.spawnError !== null) return `it could not start: ${result.spawnError}`;
  if (result.timedOut) return `it ran longer than ${Math.round(timeoutMs / 1000)} seconds and was stopped`;
  if (result.code === null) return "it was killed by a signal";
  if (result.code !== 0) return `it exited with code ${result.code}`;
  return null;
}

export class WatchRunner {
  private state: RunnerState | null = null;
  private loading: Promise<RunnerState> | null = null;
  private readonly running = new Set<string>();
  /** Watches that already tried to start an agent during this minute. */
  private readonly attempted = new Set<string>();
  private readonly aborter = new AbortController();
  private dispatching: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;
  private readonly now: () => Date;
  private readonly run: typeof runWatchScript;
  private readonly timeoutMs: number;

  constructor(private readonly options: WatchRunnerOptions) {
    this.now = options.now ?? (() => new Date());
    this.run = options.run ?? runWatchScript;
    this.timeoutMs = options.timeoutMs ?? WATCH_TIMEOUT_MS;
  }

  /** Ticks on every minute's boundary until `stop`. */
  start(): void {
    const next = () => {
      const target = (Math.floor(Date.now() / MINUTE_MS) + 1) * MINUTE_MS;
      this.timer = setTimeout(() => {
        if (this.aborter.signal.aborted) return;
        const at = new Date(Math.max(Date.now(), target));
        void this.tick(at).catch((error: unknown) => console.error("[chief-of-staff] a watch tick failed:", error));
        next();
      }, target - Date.now() + 50);
    };
    next();
  }

  stop(): void {
    clearTimeout(this.timer);
    this.aborter.abort();
  }

  /** Runs every watch due in the minute `at` falls in, then starts agents for what is waiting. */
  async tick(at: Date = this.now()): Promise<void> {
    this.attempted.clear();
    const home = await this.options.home();
    if (home === null) return;
    const [watches, paused] = await Promise.all([listWatches(home), this.options.paused()]);
    const off = new Set(paused);
    const due = watches.filter((watch) => watch.schedule !== null && !off.has(watch.name) && isDue(watch.schedule, at));
    if (this.aborter.signal.aborted) return;
    // A slow script must not hold back another watch's agent.
    await Promise.all(
      due.map(async (watch) => {
        await this.runOne(home, watch, at);
        await this.dispatch();
      }),
    );
    await this.dispatch();
  }

  /** Runs one watch and records what came of it; not while it is already running. */
  async runOne(home: string, watch: WatchFile, at: Date = this.now()): Promise<void> {
    if (this.running.has(watch.name) || this.aborter.signal.aborted) return;
    this.running.add(watch.name);
    try {
      const stateDirectory = join(this.options.scriptStateRoot, watch.name);
      await mkdir(stateDirectory, { recursive: true });
      const result = await this.run(watch.path, {
        cwd: home,
        env: {
          ...(this.options.env ?? process.env),
          CHIEF_OF_STAFF_HOME: home,
          CHIEF_OF_STAFF_REPO: watch.repo ?? "",
          CHIEF_OF_STAFF_WATCH_NAME: watch.name,
          CHIEF_OF_STAFF_WATCH_STATE: stateDirectory,
        },
        timeoutMs: this.timeoutMs,
        maxOutputBytes: MAX_OUTPUT_CHARS * 4,
        maxErrorBytes: MAX_ERROR_CHARS * 4,
        signal: this.aborter.signal,
      });
      if (this.aborter.signal.aborted) return;
      // Removed while it ran: nothing of it is wanted.
      if (!(await access(watch.path).then(() => true, () => false))) return;
      await this.record(watch.name, stamp(at), result);
    } finally {
      this.running.delete(watch.name);
    }
  }

  private async record(name: string, ran: string, result: RunResult): Promise<void> {
    const state = await this.load();
    const record = (state.watches[name] ??= blank());
    record.lastRunAt = ran;
    const reason = failureReason(result, this.timeoutMs);
    if (reason !== null) {
      const stderr = result.stderr.trim().slice(-MAX_ERROR_CHARS);
      if (record.lastResult !== "failed") console.warn(`[chief-of-staff] watch ${name} failed: ${reason}`);
      record.lastResult = "failed";
      record.lastError = stderr === "" ? reason : `${reason}\n${stderr}`;
    } else {
      record.lastError = null;
      const output = result.stdout.trim();
      if (output === "") {
        record.lastResult = "silent";
        record.seen = null;
      } else {
        const print = fingerprint(output);
        const known = record.seen === print || record.pending.some((event) => event.fingerprint === print);
        record.lastResult = known ? "unchanged" : "event";
        record.seen = print;
        record.lastOutput = clip(output, result.truncated);
        record.lastOutputAt = ran;
        if (!known) {
          record.pending.push({ fingerprint: print, ran, output: record.lastOutput });
          while (record.pending.length > MAX_PENDING) {
            record.pending.shift();
            record.dropped += 1;
          }
        }
      }
    }
    await this.persist();
  }

  /** Starts an agent for each watch with events waiting. One pass at a time, so none starts twice. */
  dispatch(): Promise<void> {
    const run = this.dispatching.then(() => this.dispatchOnce());
    this.dispatching = run.catch(() => undefined);
    return run;
  }

  private async dispatchOnce(): Promise<void> {
    if (this.aborter.signal.aborted) return;
    const home = await this.options.home();
    if (home === null) return;
    const state = await this.load();
    if (!Object.values(state.watches).some((record) => record.pending.length > 0)) return;
    const [watches, paused, agents] = await Promise.all([
      listWatches(home),
      this.options.paused(),
      this.options.agents(home),
    ]);
    if (agents === null) return;
    const off = new Set(paused);
    for (const watch of watches) {
      if (this.aborter.signal.aborted) return;
      const record = state.watches[watch.name];
      if (record === undefined || record.pending.length === 0 || record.attempts >= MAX_ATTEMPTS) continue;
      if (watch.invalid !== null || watch.repo === null || off.has(watch.name)) continue;
      await this.startAgent(agents, watch, watch.repo, record);
    }
  }

  private async startAgent(agents: WatchAgents, watch: WatchFile, repo: string, record: WatchRecord): Promise<void> {
    const events = [...record.pending];
    const dropped = record.dropped;
    try {
      // An earlier try may have made the agent and lost the answer.
      let agentId = record.launch === null ? null : await agents.find(record.launch.taskId);
      if (agentId === null) {
        if (record.agentId !== null && (await agents.isBusy(record.agentId))) return;
        // tick() dispatches again after each script. A failure waits for the next minute.
        if (this.attempted.has(watch.name)) return;
        this.attempted.add(watch.name);
        record.launch ??= { taskId: newTaskId(watch.name), workspaceId: null };
        record.attempts += 1;
        // Saved first: without a record of the try, a restart could start a second agent.
        await this.persist();
        const request: LaunchRequest = {
          watch: watch.name,
          taskId: record.launch.taskId,
          title: watch.title,
          repo,
          base: watch.base,
          task: watch.task,
          provider: watch.provider,
          mode: watch.mode,
          events,
          dropped,
        };
        record.launch.workspaceId = await agents.openWorkspace(request, record.launch.workspaceId);
        await this.persist();
        agentId = await agents.createAgent(record.launch.workspaceId, request);
      }
      record.agentId = agentId;
      const delivered = new Set(events);
      const snapshotStillThere = record.pending.filter((event) => delivered.has(event)).length;
      // Events shifted off the queue during the launch were still handed to this agent.
      const shiftedFromSnapshot = events.length - snapshotStillThere;
      record.pending = record.pending.filter((event) => !delivered.has(event));
      record.dropped = Math.max(0, record.dropped - dropped - shiftedFromSnapshot);
      record.launch = null;
      record.attempts = 0;
      record.launchError = null;
    } catch (error) {
      record.launchError = describe(error);
      console.warn(`[chief-of-staff] watch ${watch.name} could not start an agent:`, error);
    }
    await this.persist().catch((error: unknown) => console.error("[chief-of-staff] could not save watches:", error));
  }

  /** A resumed watch gets fresh tries at starting its agent. */
  async resume(name: string): Promise<void> {
    const record = (await this.load()).watches[name];
    if (record === undefined) return;
    record.attempts = 0;
    record.launchError = null;
    await this.persist();
  }

  /** Sets the script aside and forgets everything about it. */
  async remove(name: string): Promise<string> {
    const home = await this.options.home();
    if (home === null) throw new Error("The Chief of Staff home is not set up yet.");
    // After any pass under way, so it cannot start an agent for a watch that is gone.
    const removal = this.dispatching.then(async () => {
      const movedTo = await setAsideWatch(home, name, this.now());
      delete (await this.load()).watches[name];
      await this.persist();
      await rm(join(this.options.scriptStateRoot, name), { recursive: true, force: true });
      return movedTo;
    });
    this.dispatching = removal.then(
      () => undefined,
      () => undefined,
    );
    return removal;
  }

  async summaries(): Promise<WatchSummary[]> {
    const home = await this.options.home();
    if (home === null) return [];
    const [watches, paused, state] = await Promise.all([listWatches(home), this.options.paused(), this.load()]);
    const off = new Set(paused);
    return watches.map((watch) => {
      const record = state.watches[watch.name] ?? blank();
      return {
        name: watch.name,
        title: watch.title,
        schedule: watch.scheduleText,
        repo: watch.repo,
        enabled: !off.has(watch.name),
        invalid: watch.invalid,
        running: this.running.has(watch.name),
        lastRunAt: record.lastRunAt,
        lastResult: watch.invalid === null ? record.lastResult : "invalid",
        lastOutput: record.lastOutput,
        lastOutputAt: record.lastOutputAt,
        lastError: record.lastError,
        pending: record.pending.length,
        launchError: record.launchError,
        launchGivenUp: record.attempts >= MAX_ATTEMPTS && record.launchError !== null,
        agentId: record.agentId,
      };
    });
  }

  private load(): Promise<RunnerState> {
    if (this.state !== null) return Promise.resolve(this.state);
    this.loading ??= readState(this.options.stateFile).then((state) => (this.state = state));
    return this.loading;
  }

  private persist(): Promise<void> {
    const state = this.state;
    if (state === null) return Promise.resolve();
    const path = this.options.stateFile;
    return serialized(path, async () => {
      await mkdir(dirname(path), { recursive: true });
      const temporary = `${path}.${randomUUID()}.tmp`;
      await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, "utf8");
      await rename(temporary, path);
    });
  }
}

/** The saved state; what cannot be read starts afresh rather than stopping the watches. */
async function readState(path: string): Promise<RunnerState> {
  try {
    const raw = JSON.parse(await readFile(path, "utf8")) as { watches?: Record<string, Partial<WatchRecord>> };
    return {
      watches: Object.fromEntries(
        Object.entries(raw.watches ?? {}).map(([name, saved]) => {
          const record = { ...blank(), ...saved };
          if (!Array.isArray(record.pending)) record.pending = [];
          return [name, record];
        }),
      ),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(`[chief-of-staff] ${path} could not be read, starting afresh: ${describe(error)}`);
    }
    return { watches: {} };
  }
}
