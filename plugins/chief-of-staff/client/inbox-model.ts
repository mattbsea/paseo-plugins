/**
 * Pure Decision Inbox model matching upstream ray-amjad/chief-of-staff
 * assets/inbox.html: priority normalization, >24h aging sort, relative ages,
 * tab partitioning, optimistic sent tracking, filters, search, and safe links.
 */
import {
  BOARD_ID_PATTERN,
  type BoardListKey,
  type VisibleBoard,
  type VisibleBoardItem,
  canonicalBoardItemJson,
} from "../shared/board";
import { CHIEF_LABELS, type AgentSummary } from "../shared/chief";
import type { SortOrder } from "../shared/settings";

export type PriorityLevel = "high" | "medium" | "low";
export type PriorityFilter = "all" | PriorityLevel;
export type RoutineFilter = "all" | "reminders" | "recurring";
export type InboxTab = "inbox" | "inProgress" | "done" | "routines" | "watches";
export type InboxSubSection = "decide" | "read";

export interface SentRecord {
  readonly card: string;
  readonly text: string;
  readonly at: number;
}

export type SentMap = Readonly<Record<string, SentRecord>>;

export interface InboxEntry {
  readonly key: string;
  readonly item: VisibleBoardItem;
  readonly sourceList: BoardListKey;
}

const DAY_MS = 86_400_000;
const PRIORITY_RANK: Readonly<Record<PriorityLevel, number>> = {
  high: 0,
  medium: 1,
  low: 2,
};

export function normalizePriority(priority?: string): PriorityLevel {
  const lower = String(priority ?? "").toLowerCase();
  if (lower === "high" || lower === "low") return lower;
  return "medium";
}

function startedMs(item: VisibleBoardItem): number {
  const parsed = Date.parse(item.since ?? "");
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function formatWaitingAge(since?: string, now: number = Date.now()): string {
  if (since === undefined || since === "") return "";
  const parsed = Date.parse(since);
  if (Number.isNaN(parsed)) return "";
  const minutes = Math.floor((now - parsed) / 60_000);
  if (!(minutes >= 0)) return "";
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / 1440)}d ago`;
}

export function formatBoardTimestamp(raw?: string): string {
  if (raw === undefined || raw === "") return "";
  if (!/^\d{4}-\d\d-\d\dT/.test(raw)) return raw;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return raw;
  return parsed.toLocaleString([], {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatBoardUpdated(raw?: string): string {
  if (raw === undefined || raw === "") return "";
  if (!/^\d{4}-/.test(raw)) return raw;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return raw;
  return parsed.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function sentForItem(item: VisibleBoardItem, sentMap: SentMap): SentRecord | null {
  if (item.id === undefined || item.id === "") return null;
  const record = sentMap[item.id];
  if (record === undefined) return null;
  return record.card === canonicalBoardItemJson(item) ? record : null;
}

/**
 * Upstream inbox.html sorting comparator:
 * - "recent": newest `since` first
 * - "importance": priority (high -> medium -> low), then items waiting >24h
 *   before newer ones, oldest-first among >24h items and newest-first otherwise.
 */
export function sortWaitingItems(
  items: readonly VisibleBoardItem[],
  order: SortOrder,
  now: number = Date.now(),
): VisibleBoardItem[] {
  const isOld = (item: VisibleBoardItem): number => {
    const start = startedMs(item);
    return start > 0 && start < now - DAY_MS ? 1 : 0;
  };
  return [...items].sort((a, b) => {
    const newest = startedMs(b) - startedMs(a);
    if (order === "recent") return newest;
    const priorityDiff = PRIORITY_RANK[normalizePriority(a.priority)] - PRIORITY_RANK[normalizePriority(b.priority)];
    if (priorityDiff !== 0) return priorityDiff;
    const oldDiff = isOld(b) - isOld(a);
    if (oldDiff !== 0) return oldDiff;
    return isOld(a) === 1 ? -newest : newest;
  });
}

function makeEntry(sourceList: BoardListKey, item: VisibleBoardItem, index: number): InboxEntry {
  return {
    key: item.id !== undefined && item.id !== "" ? `${sourceList}:${item.id}` : `${sourceList}:${item.title}:${index}`,
    item,
    sourceList,
  };
}

export interface PartitionedBoard {
  readonly toDecide: InboxEntry[];
  readonly toRead: InboxEntry[];
  readonly inProgress: InboxEntry[];
  readonly done: InboxEntry[];
  readonly routines: InboxEntry[];
  readonly watches: InboxEntry[];
}

export function partitionBoard(
  board: VisibleBoard | null,
  sentMap: SentMap,
  sortOrder: SortOrder,
  now: number = Date.now(),
): PartitionedBoard {
  if (board === null) {
    return { toDecide: [], toRead: [], inProgress: [], done: [], routines: [], watches: [] };
  }
  const openWaiting = sortWaitingItems(
    board.waiting.filter((item) => sentForItem(item, sentMap) === null),
    sortOrder,
    now,
  );
  const openReview = board.review.filter((item) => sentForItem(item, sentMap) === null);
  const sentWaiting = board.waiting
    .filter((item) => sentForItem(item, sentMap) !== null)
    .map((item, index) => makeEntry("waiting", item, index));
  const sentReview = board.review
    .filter((item) => sentForItem(item, sentMap) !== null)
    .map((item, index) => makeEntry("review", item, index));
  return {
    toDecide: openWaiting.map((item, index) => makeEntry("waiting", item, index)),
    toRead: openReview.map((item, index) => makeEntry("review", item, index)),
    inProgress: [
      ...sentWaiting,
      ...sentReview,
      ...board.working.map((item, index) => makeEntry("working", item, index)),
    ],
    done: board.handled.map((item, index) => makeEntry("handled", item, index)),
    routines: [
      ...board.reminders.map((item, index) => makeEntry("reminders", item, index)),
      ...board.routines.map((item, index) => makeEntry("routines", item, index)),
    ],
    watches: board.watches.map((item, index) => makeEntry("watches", item, index)),
  };
}

export function priorityCounts(entries: readonly InboxEntry[]): Record<PriorityFilter, number> {
  const counts: Record<PriorityFilter, number> = { all: entries.length, high: 0, medium: 0, low: 0 };
  for (const entry of entries) {
    counts[normalizePriority(entry.item.priority)] += 1;
  }
  return counts;
}

export function filterToDecideByPriority(
  entries: readonly InboxEntry[],
  filter: PriorityFilter,
): InboxEntry[] {
  if (filter === "all") return [...entries];
  return entries.filter((entry) => normalizePriority(entry.item.priority) === filter);
}

export function routineCounts(entries: readonly InboxEntry[]): Record<RoutineFilter, number> {
  let reminders = 0;
  let recurring = 0;
  for (const entry of entries) {
    if (entry.sourceList === "routines") recurring += 1;
    else reminders += 1;
  }
  return { all: entries.length, reminders, recurring };
}

export function filterRoutinesByKind(
  entries: readonly InboxEntry[],
  filter: RoutineFilter,
): InboxEntry[] {
  if (filter === "all") return [...entries];
  if (filter === "recurring") return entries.filter((entry) => entry.sourceList === "routines");
  return entries.filter((entry) => entry.sourceList !== "routines");
}

export function matchesInboxQuery(item: VisibleBoardItem, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (needle === "") return true;
  const haystack = JSON.stringify([
    item.id,
    item.title,
    item.note,
    item.ask,
    item.pick,
    item.due,
    item.replies,
  ]).toLowerCase();
  return haystack.includes(needle);
}

export function canReplyToItem(item: VisibleBoardItem, sourceList: BoardListKey): boolean {
  if (sourceList === "routines" || sourceList === "handled" || sourceList === "watches") return false;
  return BOARD_ID_PATTERN.test(item.id ?? "");
}

export function effectiveOptions(item: VisibleBoardItem, sourceList: BoardListKey): string[] {
  if (sourceList === "routines" || sourceList === "handled" || sourceList === "watches") return [];
  if (Array.isArray(item.options)) return item.options;
  if (sourceList === "review") return ["Read"];
  return [];
}

export function safeHttpUrl(raw?: string): string | null {
  if (raw === undefined || raw.trim() === "") return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username !== "" || url.password !== "") return null;
    return url.href;
  } catch {
    return null;
  }
}

export function stripReplyPrefix(itemId: string, rawText: string): string {
  const prefix = `Board ${itemId}:`;
  const trimmed = rawText.trim();
  if (trimmed.startsWith(prefix)) return trimmed.slice(prefix.length).trim();
  return trimmed;
}

/** Where "Open in Paseo" goes for a card; `agent` is set when the target is a live worker. */
export type PaseoTarget =
  | { readonly kind: "agent"; readonly agentId: string; readonly serverId?: string; readonly agent: AgentSummary | null }
  | { readonly kind: "workspace"; readonly workspaceId: string; readonly serverId?: string };

function workerTarget(candidates: readonly AgentSummary[]): PaseoTarget | null {
  const [latest] = [...candidates].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  return latest === undefined ? null : { kind: "agent", agentId: latest.id, agent: latest };
}

/** Whether the note names the worker: its ID, an 8+ character prefix of it, or its workspace ID. */
function noteNames(note: string): (worker: AgentSummary) => boolean {
  const words = new Set(note.split(/[^A-Za-z0-9_-]+/));
  const prefixes = (note.match(/(?<![A-Za-z0-9_])[0-9a-f]{8}[0-9a-f-]*(?![A-Za-z0-9_])/gi) ?? []).map((prefix) =>
    prefix.toLowerCase(),
  );
  return (worker) =>
    note.includes(worker.id) ||
    prefixes.some((prefix) => worker.id.toLowerCase().startsWith(prefix)) ||
    (worker.workspaceId !== null && words.has(worker.workspaceId));
}

/** The card's own `agentId`, then `workspaceId`, then a worker labelled for it, then one its note names. */
export function resolvePaseoTarget(item: VisibleBoardItem, workers: readonly AgentSummary[]): PaseoTarget | null {
  const server = item.serverId ? { serverId: item.serverId } : {};
  if (item.agentId) {
    const agent = workers.find((worker) => worker.id === item.agentId) ?? null;
    return { kind: "agent", agentId: item.agentId, ...server, agent };
  }
  if (item.workspaceId) return { kind: "workspace", workspaceId: item.workspaceId, ...server };
  const id = item.id ?? "";
  const labelled =
    id === ""
      ? null
      : workerTarget(
          workers.filter(
            (worker) => worker.labels[CHIEF_LABELS.task] === id || worker.labels[CHIEF_LABELS.watch] === id,
          ),
        );
  return labelled ?? workerTarget(workers.filter(noteNames(item.note ?? "")));
}
