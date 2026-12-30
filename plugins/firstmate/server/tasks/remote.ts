/**
 * Task workers on other machines.
 *
 * A task agent always runs on this server; only its `task-crew` workers may run
 * on a connected Paseo host. This reads those workers through `paseo.hosts` and
 * remembers what it last saw of each host, so a host that has gone away can
 * still be named and its unfinished workers still shown.
 *
 * Nothing here throws to its caller: an unreachable host, a slow one, or a
 * Paseo without the hosts API must never fail the Tasks list or a task page.
 */
import { CREW_LABELS, type CrewReportSummary } from "../../shared/fleet";
import { ReportCache, listAgents } from "../fleet";
import type { PaseoAgent, PaseoApi } from "../host-types";

const HOST_TIMEOUT_MS = 2_500;
/** One poll reads hosts for the list and again for an open page; they share one read. */
const SNAPSHOT_TTL_MS = 4_000;
const PARENT_SERVER_LABEL = "paseo.parent-server-id";
const SERVER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const MAX_MACHINE_CHARS = 100;

export interface RemoteWorkerAgent {
  agent: PaseoAgent;
  report: CrewReportSummary | null;
  initialPrompt: string | null;
}

export interface RemoteWorkerRecord extends RemoteWorkerAgent {
  serverId: string;
  hostName: string | null;
  /** False: `agent` is the last this plugin saw of it, not what it is doing now. */
  hostOnline: boolean;
}

export interface HostState {
  label: string | null;
  online: boolean;
}

export interface RemoteSnapshot {
  selfServerId: string | null;
  selfLabel: string | null;
  /** Every other host Paseo has registered, or has had since this plugin started. */
  hosts: ReadonlyMap<string, HostState>;
  workers: readonly RemoteWorkerRecord[];
}

export const EMPTY_REMOTE_SNAPSHOT: RemoteSnapshot = {
  selfServerId: null,
  selfLabel: null,
  hosts: new Map(),
  workers: [],
};

export interface WorkerHostRecord {
  serverId: string | null;
  machine: string | null;
}

/**
 * The host a worker's `brief.md` records: `serverId:` and `machine:` lines, in
 * frontmatter or at the very top of the file.
 */
export function parseWorkerHost(brief: string | null): WorkerHostRecord {
  const record: WorkerHostRecord = { serverId: null, machine: null };
  if (brief === null) return record;
  const lines = brief.replace(/^\uFEFF/, "").split(/\r?\n/);
  let index = 0;
  while (index < lines.length && lines[index]!.trim() === "") index += 1;
  const fenced = lines[index]?.trim() === "---";
  if (fenced) index += 1;
  for (; index < lines.length; index += 1) {
    const line = lines[index]!.trim();
    if (fenced && line === "---") break;
    const match = /^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line);
    if (match === null) {
      if (fenced) continue;
      break;
    }
    const key = match[1]!.toLowerCase();
    const value = match[2]!.trim().replace(/^(["'])(.*)\1$/, "$2").trim();
    if (key === "serverid" && SERVER_ID_PATTERN.test(value)) record.serverId = value;
    if (key === "machine" && value !== "") {
      record.machine = value.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, MAX_MACHINE_CHARS);
    }
  }
  return record;
}

export async function readInitialPrompt(paseo: PaseoApi, agentId: string): Promise<string | null> {
  try {
    const page = await paseo.agents
      .ref(agentId)
      .timeline.refetch({ direction: "after", limit: 3, projection: "projected" });
    for (const entry of page.entries) {
      if (entry.item.type === "user_message" && entry.item.text.trim() !== "") {
        return entry.item.text;
      }
    }
    return null;
  } catch {
    return null;
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class RemoteHosts {
  private readonly timeoutMs: number;
  private readonly ttlMs: number;
  private readonly seen = new Map<string, RemoteWorkerAgent[]>();
  private readonly labels = new Map<string, string>();
  private readonly prompts = new Map<string, string>();
  private readonly failing = new Set<string>();
  private readonly reports = new ReportCache();
  private selfServerId: string | null = null;
  private selfLabel: string | null = null;
  private inFlight: Promise<RemoteSnapshot> | null = null;
  private last: { at: number; snapshot: RemoteSnapshot } | null = null;

  constructor(options: { timeoutMs?: number; ttlMs?: number } = {}) {
    this.timeoutMs = options.timeoutMs ?? HOST_TIMEOUT_MS;
    this.ttlMs = options.ttlMs ?? SNAPSHOT_TTL_MS;
  }

  snapshot(paseo: PaseoApi): Promise<RemoteSnapshot> {
    if (this.last !== null && Date.now() - this.last.at < this.ttlMs) return Promise.resolve(this.last.snapshot);
    this.inFlight ??= this.read(paseo)
      .then((snapshot) => {
        this.last = { at: Date.now(), snapshot };
        return snapshot;
      })
      .catch((error: unknown) => {
        console.warn("[firstmate] could not read workers on other machines:", errorMessage(error));
        return EMPTY_REMOTE_SNAPSHOT;
      })
      .finally(() => {
        this.inFlight = null;
      });
    return this.inFlight;
  }

  private async read(paseo: PaseoApi): Promise<RemoteSnapshot> {
    // A Paseo too old for connected hosts has no `hosts` at all.
    if ((paseo as Partial<PaseoApi>).hosts === undefined) return EMPTY_REMOTE_SNAPSHOT;

    const states = new Map<string, HostState>();
    for (const serverId of new Set([...this.labels.keys(), ...this.seen.keys()])) {
      states.set(serverId, { label: this.labels.get(serverId) ?? null, online: false });
    }

    let reachable: string[] = [];
    try {
      const directory = await withTimeout(paseo.hosts.list(), this.timeoutMs, "listing hosts");
      this.selfServerId = directory.self.serverId;
      this.selfLabel = directory.self.label;
      this.failing.delete("");
      const online = new Set<string>();
      for (const host of directory.hosts) {
        const serverId = host.serverId;
        if (serverId === null || serverId === this.selfServerId) continue;
        if (host.label !== null) this.labels.set(serverId, host.label);
        states.set(serverId, { label: this.labels.get(serverId) ?? null, online: false });
        if (host.enabled && host.status === "online") online.add(serverId);
      }
      reachable = [...online];
    } catch (error) {
      this.warnOnce("", `could not list connected hosts: ${errorMessage(error)}`);
    }

    await Promise.all(
      reachable.map(async (serverId) => {
        try {
          this.seen.set(serverId, await this.readHost(paseo, serverId));
          states.set(serverId, { label: this.labels.get(serverId) ?? null, online: true });
          this.failing.delete(serverId);
        } catch (error) {
          this.warnOnce(serverId, `host ${this.labels.get(serverId) ?? serverId} is unreachable: ${errorMessage(error)}`);
        }
      }),
    );

    const workers: RemoteWorkerRecord[] = [];
    for (const [serverId, records] of this.seen) {
      const state = states.get(serverId);
      for (const record of records) {
        workers.push({
          ...record,
          serverId,
          hostName: state?.label ?? null,
          hostOnline: state?.online === true,
        });
      }
    }

    return { selfServerId: this.selfServerId, selfLabel: this.selfLabel, hosts: states, workers };
  }

  private warnOnce(key: string, message: string): void {
    if (this.failing.has(key)) return;
    this.failing.add(key);
    console.warn(`[firstmate] ${message}`);
  }

  private async connect(paseo: PaseoApi, serverId: string): Promise<PaseoApi> {
    const opening = paseo.hosts.client(serverId);
    try {
      return await withTimeout(opening, this.timeoutMs, "connecting");
    } catch (error) {
      // A route that opens after the deadline is still ours to close.
      void opening.then((late) => late.dispose()).catch(() => undefined);
      throw error;
    }
  }

  private async readHost(paseo: PaseoApi, serverId: string): Promise<RemoteWorkerAgent[]> {
    const api = await this.connect(paseo, serverId);
    try {
      const agents = await withTimeout(
        listAgents(api, { labels: { [CREW_LABELS.role]: CREW_LABELS.taskCrewRole } }, { includeArchived: true }),
        this.timeoutMs,
        "listing workers",
      );
      // Another server's task workers on a shared host are not this one's.
      const ours = agents.filter((agent) => {
        const parent = agent.labels[PARENT_SERVER_LABEL];
        return parent === undefined || parent === "" || parent === this.selfServerId;
      });
      return await Promise.all(ours.map((agent) => this.readWorker(api, agent)));
    } finally {
      void Promise.resolve(api.dispose()).catch(() => undefined);
    }
  }

  private async readWorker(api: PaseoApi, agent: PaseoAgent): Promise<RemoteWorkerAgent> {
    // A running worker's last closing line is from an earlier turn.
    const running = agent.status === "running" || agent.status === "initializing";
    const report = running
      ? null
      : await withTimeout(this.reports.reportFor(api, agent), this.timeoutMs, "reading a report").catch(() => null);
    let initialPrompt = this.prompts.get(agent.id) ?? null;
    if (initialPrompt === null) {
      initialPrompt = await withTimeout(readInitialPrompt(api, agent.id), this.timeoutMs, "reading a prompt").catch(
        () => null,
      );
      if (initialPrompt !== null) this.prompts.set(agent.id, initialPrompt);
    }
    return { agent, report, initialPrompt };
  }
}
