import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Modal, useToast } from "@getpaseo/plugin/client/react-native";
import { useEffect, useMemo, useRef, useState } from "react";
import { Linking, Platform, Pressable, ScrollView, Text, TextInput, View } from "react-native";

import { answerBoardItem, canonicalBoardItemJson, type VisibleBoard, type VisibleBoardItem } from "../shared/board";
import type { AgentSummary } from "../shared/chief";
import type { SortOrder } from "../shared/settings";
import type { WatchSummary } from "../shared/watches";
import { agentStatusLabel, agentStatusTone, errorText, modelLabel } from "./format";
import {
  canReplyToItem,
  effectiveOptions,
  filterRoutinesByKind,
  filterToDecideByPriority,
  formatBoardTimestamp,
  formatWaitingAge,
  matchesInboxQuery,
  normalizePriority,
  partitionBoard,
  priorityCounts,
  resolvePaseoTarget,
  routineCounts,
  safeHttpUrl,
  sentForItem,
  stripReplyPrefix,
  type InboxEntry,
  type InboxSubSection,
  type InboxTab,
  type PriorityFilter,
  type PriorityLevel,
  type RoutineFilter,
  type SentMap,
} from "./inbox-model";
import { isSendKey, type WebKeyPressEvent } from "./keys";
import { fontSizes, lineHeightFor } from "./type-scale";
import { Chip, IconButton, MONOSPACE, Segmented } from "./ui";
import { WatchScriptList } from "./watches";
import { subscribeInboxShortcuts } from "./web";

const TWO_PANE_MIN_WIDTH = 640;

const sentByHome = new Map<string, Record<string, { card: string; text: string; at: number }>>();
const draftsByHome = new Map<string, Record<string, string>>();

function getSentMap(home: string): Record<string, { card: string; text: string; at: number }> {
  let map = sentByHome.get(home);
  if (map === undefined) {
    map = {};
    sentByHome.set(home, map);
  }
  return map;
}

function getDraftMap(home: string): Record<string, string> {
  let map = draftsByHome.get(home);
  if (map === undefined) {
    map = {};
    draftsByHome.set(home, map);
  }
  return map;
}

function priorityColor(theme: PluginTheme, priority: PriorityLevel): string {
  switch (priority) {
    case "high":
      return theme.colors.statusDanger;
    case "low":
      return theme.colors.accent;
    default:
      return theme.colors.statusWarning;
  }
}

export function InboxView({
  board,
  home,
  chiefAlive,
  defaultSort,
  onChangeSort,
  onAnswered,
  watches,
  watchBusyName,
  onToggleWatch,
  onRemoveWatch,
  onOpenWatch,
  workers,
  navigation,
  theme,
  compact,
  active,
}: {
  board: VisibleBoard | null;
  home: string;
  chiefAlive: boolean;
  defaultSort: SortOrder;
  onChangeSort: (sort: SortOrder) => void;
  onAnswered: () => void;
  watches: readonly WatchSummary[];
  watchBusyName: string | null;
  onToggleWatch: (name: string, enabled: boolean) => void;
  onRemoveWatch: (name: string) => void;
  onOpenWatch: (path: string) => void;
  workers: readonly AgentSummary[];
  navigation: PluginScreenProps["navigation"];
  theme: PluginTheme;
  compact: boolean;
  active: boolean;
}) {
  const sendAnswer = useRpc(answerBoardItem);
  const toast = useToast();
  const fonts = fontSizes(theme);

  const [paneWidth, setPaneWidth] = useState(0);
  const [tab, setTab] = useState<InboxTab>("inbox");
  const [subSection, setSubSection] = useState<InboxSubSection>("decide");
  const [priorityFilter, setPriorityFilter] = useState<PriorityFilter>("all");
  const [routineFilter, setRoutineFilter] = useState<RoutineFilter>("all");
  const [sortOrder, setSortOrder] = useState<SortOrder>(defaultSort);
  const [query, setQuery] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [readingDetail, setReadingDetail] = useState(false);
  const [showOriginal, setShowOriginal] = useState(false);
  const [showEarlierReplies, setShowEarlierReplies] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [tick, setTick] = useState(() => Date.now());
  const [sentVersion, bumpSent] = useState(0);
  const [, bumpDraft] = useState(0);
  const customInputRef = useRef<TextInput>(null);

  useEffect(() => {
    setSortOrder(defaultSort);
  }, [defaultSort]);

  useEffect(() => {
    const timer = setInterval(() => setTick(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const sentMap: SentMap = getSentMap(home);
  const draftMap = getDraftMap(home);
  const twoPane = !compact && paneWidth >= TWO_PANE_MIN_WIDTH;

  const partitioned = useMemo(
    () => partitionBoard(board, sentMap, sortOrder, tick),
    [board, sentMap, sortOrder, tick, sentVersion],
  );
  const pCounts = useMemo(() => priorityCounts(partitioned.toDecide), [partitioned.toDecide]);
  const rCounts = useMemo(() => routineCounts(partitioned.routines), [partitioned.routines]);

  const baseRows: InboxEntry[] = useMemo(() => {
    if (tab === "inbox") return subSection === "decide" ? partitioned.toDecide : partitioned.toRead;
    if (tab === "inProgress") return partitioned.inProgress;
    if (tab === "done") return partitioned.done;
    if (tab === "watches") return partitioned.watches;
    return partitioned.routines;
  }, [tab, subSection, partitioned]);

  const rows: InboxEntry[] = useMemo(() => {
    const filteredByKind =
      tab === "inbox" && subSection === "decide"
        ? filterToDecideByPriority(baseRows, priorityFilter)
        : tab === "routines"
          ? filterRoutinesByKind(baseRows, routineFilter)
          : baseRows;
    return filteredByKind.filter((entry) => matchesInboxQuery(entry.item, query));
  }, [baseRows, tab, subSection, priorityFilter, routineFilter, query]);

  const selectedEntry = useMemo(
    () => rows.find((entry) => entry.key === selectedKey) ?? (twoPane ? rows[0] ?? null : null),
    [rows, selectedKey, twoPane],
  );

  useEffect(() => {
    setShowOriginal(false);
    setShowEarlierReplies(false);
  }, [selectedEntry?.key]);

  function openTab(next: InboxTab): void {
    setTab(next);
    setPriorityFilter("all");
    setRoutineFilter("all");
    setQuery("");
    setSelectedKey(null);
    setReadingDetail(false);
  }

  function openSubSection(next: InboxSubSection): void {
    setSubSection(next);
    setPriorityFilter("all");
    setQuery("");
    setSelectedKey(null);
    setReadingDetail(false);
  }

  function selectRow(entry: InboxEntry): void {
    setSelectedKey(entry.key);
    if (!twoPane) setReadingDetail(true);
  }

  function nextDecision(): void {
    if (tab !== "inbox" || subSection !== "decide" || rows.length === 0) return;
    const currentIndex = rows.findIndex((entry) => entry.key === selectedEntry?.key);
    const next = rows[(currentIndex + 1) % rows.length];
    if (next !== undefined) selectRow(next);
  }

  function submitAnswer(item: VisibleBoardItem, rawAnswer: string): void {
    const id = item.id ?? "";
    if (!chiefAlive || id === "" || busyId !== null) return;
    const text = stripReplyPrefix(id, rawAnswer);
    if (text === "") {
      toast.error("Write your answer first.");
      return;
    }
    setBusyId(id);
    sendAnswer({ item, answer: text })
      .then(() => {
        getSentMap(home)[id] = { card: canonicalBoardItemJson(item), text, at: Date.now() };
        delete getDraftMap(home)[id];
        bumpSent((value) => value + 1);
        bumpDraft((value) => value + 1);
        toast.show("Sent to chat.", { variant: "success" });
        onAnswered();
      })
      .catch((caught: unknown) => {
        toast.error(errorText(caught));
      })
      .finally(() => setBusyId(null));
  }

  function reopenItem(entry: InboxEntry): void {
    const id = entry.item.id ?? "";
    if (id === "") return;
    const previous = getSentMap(home)[id]?.text ?? "";
    delete getSentMap(home)[id];
    if (previous !== "") getDraftMap(home)[id] = previous;
    bumpSent((value) => value + 1);
    bumpDraft((value) => value + 1);
    if (entry.sourceList === "waiting") {
      setTab("inbox");
      setSubSection("decide");
      setPriorityFilter("all");
    } else if (entry.sourceList === "review") {
      setTab("inbox");
      setSubSection("read");
    } else if (entry.sourceList === "working") {
      setTab("inProgress");
    } else if (entry.sourceList === "reminders") {
      setTab("routines");
      setRoutineFilter("reminders");
    }
    setSelectedKey(entry.key);
    if (!twoPane) setReadingDetail(true);
  }

  const shortcutState = useRef({
    rows,
    selectedEntry,
    tab,
    subSection,
    helpOpen,
    chiefAlive,
    busyId,
    sentMap,
    nextDecision,
    selectRow,
    submitAnswer,
  });
  shortcutState.current = {
    rows,
    selectedEntry,
    tab,
    subSection,
    helpOpen,
    chiefAlive,
    busyId,
    sentMap,
    nextDecision,
    selectRow,
    submitAnswer,
  };

  useEffect(() => {
    if (!active || Platform.OS !== "web") return;
    return subscribeInboxShortcuts(({ key }) => {
      const state = shortcutState.current;
      if (key === "?") {
        setHelpOpen((current) => !current);
        return true;
      }
      if (state.helpOpen) return false;
      const lower = key.length === 1 ? key.toLowerCase() : key;
      if (lower === "j" || key === "ArrowDown" || lower === "k" || key === "ArrowUp") {
        if (state.rows.length === 0) return false;
        const delta = lower === "j" || key === "ArrowDown" ? 1 : -1;
        const currentIndex = state.rows.findIndex((entry) => entry.key === state.selectedEntry?.key);
        const start = currentIndex < 0 ? (delta > 0 ? -1 : 0) : currentIndex;
        const nextIndex = Math.max(0, Math.min(state.rows.length - 1, start + delta));
        const target = state.rows[nextIndex];
        if (target !== undefined) state.selectRow(target);
        return true;
      }
      if (lower === "n" && state.tab === "inbox" && state.subSection === "decide") {
        state.nextDecision();
        return true;
      }
      if (lower === "4") {
        customInputRef.current?.focus();
        return true;
      }
      if (lower === "1" || lower === "2" || lower === "3") {
        const entry = state.selectedEntry;
        if (entry === null || !canReplyToItem(entry.item, entry.sourceList)) return false;
        if (sentForItem(entry.item, state.sentMap) !== null) return false;
        const option = effectiveOptions(entry.item, entry.sourceList)[Number(lower) - 1];
        if (option === undefined || !state.chiefAlive || state.busyId !== null) return false;
        state.submitAnswer(entry.item, option);
        return true;
      }
      return false;
    });
  }, [active]);

  const styles = useMemo(() => {
    const { colors } = theme;
    return {
      root: { flex: 1, minHeight: 0, backgroundColor: colors.surface0 },
      topBar: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        gap: 6,
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
        backgroundColor: colors.surface1,
      },
      tabBtn: {
        paddingHorizontal: 9,
        paddingVertical: 5,
        borderRadius: 7,
        borderWidth: 1,
        borderColor: "transparent",
      },
      tabBtnActive: { backgroundColor: colors.accent, borderColor: colors.accent },
      tabText: { color: colors.foregroundMuted, fontSize: fonts.small, fontWeight: "500" as const },
      tabTextActive: { color: colors.accentForeground, fontWeight: "600" as const },
      body: { flex: 1, minHeight: 0, flexDirection: "row" as const },
      listPane: {
        width: twoPane ? Math.min(360, Math.max(250, Math.round(paneWidth * 0.4))) : undefined,
        flex: twoPane ? undefined : 1,
        minHeight: 0,
        borderRightWidth: twoPane ? 1 : 0,
        borderRightColor: colors.border,
        backgroundColor: colors.surface1,
      },
      controls: {
        padding: 10,
        gap: 8,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
      },
      rowWrap: { flexDirection: "row" as const, flexWrap: "wrap" as const, alignItems: "center" as const, gap: 6 },
      searchWrap: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 7,
        paddingHorizontal: 8,
        backgroundColor: colors.surface0,
      },
      searchInput: {
        flex: 1,
        color: colors.foreground,
        fontSize: fonts.small,
        paddingVertical: 6,
      },
      pill: {
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface0,
      },
      pillText: { fontSize: fonts.caption, fontWeight: "600" as const },
      row: {
        paddingHorizontal: 12,
        paddingVertical: 10,
        gap: 3,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
        borderLeftWidth: 3,
        borderLeftColor: "transparent",
      },
      rowSelected: { backgroundColor: colors.surface2, borderLeftColor: colors.accent },
      metaRow: { flexDirection: "row" as const, flexWrap: "wrap" as const, alignItems: "center" as const, gap: 8 },
      metaMono: { color: colors.foregroundMuted, fontSize: fonts.micro, fontFamily: MONOSPACE },
      rowTitle: { color: colors.foreground, fontSize: fonts.body, fontWeight: "600" as const },
      rowExcerpt: { color: colors.foregroundMuted, fontSize: fonts.small },
      empty: { color: colors.foregroundMuted, fontSize: fonts.small, padding: 16, lineHeight: lineHeightFor(fonts.small) },
      detailPane: { flex: 1, minWidth: 0, minHeight: 0, backgroundColor: colors.surface0 },
      detailContent: { padding: compact ? 14 : 20, gap: 12, paddingBottom: 40, maxWidth: 820 },
      detailTitle: { color: colors.foreground, fontSize: compact ? fonts.heading : fonts.display, fontWeight: "700" as const },
      paseoBar: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        gap: 8,
        padding: 8,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: colors.accent,
        backgroundColor: colors.surface1,
      },
      paseoTitle: { flexShrink: 1, color: colors.foreground, fontSize: fonts.small },
      paragraph: { color: colors.foreground, fontSize: fonts.body, lineHeight: lineHeightFor(fonts.body) },
      sectionLabel: { color: colors.statusSuccess, fontSize: fonts.caption, fontWeight: "700" as const },
      pickBox: {
        borderLeftWidth: 3,
        borderLeftColor: colors.accent,
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 6,
        backgroundColor: colors.surface1,
      },
      pickText: { color: colors.foreground, fontSize: fonts.body, lineHeight: lineHeightFor(fonts.body) },
      askText: { color: colors.foreground, fontSize: fonts.content, fontWeight: "700" as const, lineHeight: lineHeightFor(fonts.content) },
      historyBox: {
        borderLeftWidth: 2,
        borderLeftColor: colors.accent,
        paddingHorizontal: 12,
        paddingVertical: 8,
        gap: 6,
        borderRadius: 6,
        backgroundColor: colors.surface1,
      },
      authorLabel: { color: colors.accent, fontSize: fonts.caption, fontWeight: "600" as const },
      authorTime: { color: colors.foregroundMuted, fontSize: fonts.caption, fontWeight: "400" as const },
      toggleRow: { flexDirection: "row" as const, alignItems: "center" as const, gap: 6, paddingVertical: 2 },
      toggleText: { color: colors.foregroundMuted, fontSize: fonts.small, fontWeight: "500" as const },
      pendingNote: { color: colors.statusWarning, fontSize: fonts.small, lineHeight: lineHeightFor(fonts.small) },
      optionsRow: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8 },
      optionBtn: {
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: colors.accent,
        backgroundColor: colors.surface1,
      },
      optionBtnText: { color: colors.foreground, fontSize: fonts.small, fontWeight: "600" as const },
      composer: { gap: 8, paddingTop: 4 },
      composerInput: {
        color: colors.foreground,
        fontSize: fonts.body,
        minHeight: 72,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 8,
        paddingHorizontal: 10,
        paddingVertical: 8,
        backgroundColor: colors.surface1,
        textAlignVertical: "top" as const,
      },
      shortcutRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 12,
        paddingVertical: 4,
      },
      shortcutKey: {
        minWidth: 74,
        color: colors.accent,
        fontSize: fonts.small,
        fontFamily: MONOSPACE,
        fontWeight: "600" as const,
      },
      shortcutDesc: { flex: 1, color: colors.foreground, fontSize: fonts.small },
    };
  }, [theme, compact, fonts, twoPane, paneWidth]);

  if (board === null && watches.length === 0) {
    return (
      <View style={[styles.root, { justifyContent: "center", alignItems: "center", padding: 24 }]}>
        <Text style={styles.empty}>No Decision Inbox board yet. Launch your Chief of Staff or press Check now.</Text>
      </View>
    );
  }

  const inboxCount = partitioned.toDecide.length + partitioned.toRead.length;
  const watchCount = watches.length + partitioned.watches.length;
  const topTabs: ReadonlyArray<{ id: InboxTab; label: string }> = [
    { id: "inbox", label: `Inbox (${inboxCount})` },
    { id: "inProgress", label: `In progress (${partitioned.inProgress.length})` },
    { id: "done", label: `Done (${partitioned.done.length})` },
    { id: "routines", label: `Routines (${partitioned.routines.length})` },
    { id: "watches", label: `Watches (${watchCount})` },
  ];

  const priorityPills: ReadonlyArray<{ id: PriorityFilter; label: string; color: string }> = [
    { id: "all", label: `All (${pCounts.all})`, color: theme.colors.foreground },
    { id: "high", label: `High (${pCounts.high})`, color: theme.colors.statusDanger },
    { id: "medium", label: `Medium (${pCounts.medium})`, color: theme.colors.statusWarning },
    { id: "low", label: `Low (${pCounts.low})`, color: theme.colors.accent },
  ];

  const routinePills: ReadonlyArray<{ id: RoutineFilter; label: string }> = [
    { id: "all", label: `All (${rCounts.all})` },
    { id: "reminders", label: `Reminders (${rCounts.reminders})` },
    { id: "recurring", label: `Recurring (${rCounts.recurring})` },
  ];

  const emptyMessage =
    query.trim() !== ""
      ? "Nothing matches."
      : tab === "inbox" && subSection === "decide"
        ? partitioned.toDecide.length > 0
          ? "No decisions at this priority."
          : "Nothing to decide."
        : tab === "inbox" && subSection === "read"
          ? "You are caught up."
          : tab === "watches"
            ? watches.length > 0
              ? "No notes on these watches."
              : "No watch scripts yet."
            : "Nothing here yet.";

  function renderMeta(entry: InboxEntry) {
    const item = entry.item;
    const priority = normalizePriority(item.priority);
    const waitingAge = formatWaitingAge(item.since, tick);
    const dueLabel = item.due === undefined || item.due === "" ? "" : (/^\d{4}-/.test(item.due) ? `Due ${formatBoardTimestamp(item.due)}` : item.due);
    return (
      <View style={styles.metaRow}>
        <Text style={styles.metaMono}>
          {item.id ? `#${item.id}` : entry.sourceList}
        </Text>
        {entry.sourceList === "waiting" ? (
          <Text style={[styles.metaMono, { color: priorityColor(theme, priority), fontWeight: "700" }]}>
            {priority.toUpperCase()}
          </Text>
        ) : null}
        {dueLabel === "" ? null : <Text style={styles.metaMono}>{dueLabel}</Text>}
        {waitingAge === "" ? null : <Text style={styles.metaMono}>{waitingAge}</Text>}
      </View>
    );
  }

  const listPane = (
    <View style={styles.listPane}>
      <View style={styles.controls}>
        {tab === "inbox" ? (
          <Segmented
            theme={theme}
            value={subSection}
            options={[
              { value: "decide", label: `To Decide (${partitioned.toDecide.length})` },
              { value: "read", label: `To Read (${partitioned.toRead.length})` },
            ]}
            onChange={openSubSection}
          />
        ) : null}

        <View style={styles.searchWrap}>
          <Icon name="Search" size={14} color={theme.colors.foregroundMuted} />
          <TextInput
            value={query}
            onChangeText={(text) => {
              setQuery(text);
              setSelectedKey(null);
            }}
            placeholder="Search this list"
            placeholderTextColor={theme.colors.foregroundMuted}
            style={styles.searchInput}
          />
          {query === "" ? null : (
            <Pressable accessibilityRole="button" accessibilityLabel="Clear search" onPress={() => setQuery("")}>
              <Icon name="X" size={14} color={theme.colors.foregroundMuted} />
            </Pressable>
          )}
        </View>

        {tab === "inbox" && subSection === "decide" ? (
          <>
            <View style={styles.rowWrap}>
              {priorityPills.map((pill) => {
                const selected = priorityFilter === pill.id;
                return (
                  <Pressable
                    key={pill.id}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    onPress={() => {
                      setPriorityFilter(pill.id);
                      setSelectedKey(null);
                    }}
                    style={[
                      styles.pill,
                      selected ? { borderColor: pill.color, backgroundColor: theme.colors.surface2 } : null,
                    ]}
                  >
                    <Text style={[styles.pillText, { color: selected ? pill.color : theme.colors.foregroundMuted }]}>
                      {pill.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            <View style={styles.rowWrap}>
              <Segmented
                theme={theme}
                value={sortOrder}
                options={[
                  { value: "importance", label: "Importance" },
                  { value: "recent", label: "Recent" },
                ]}
                onChange={(next) => {
                  setSortOrder(next);
                  onChangeSort(next);
                }}
              />
              <IconButton
                icon="SkipForward"
                label="Next decision"
                showLabel
                theme={theme}
                disabled={rows.length === 0}
                onPress={nextDecision}
              />
            </View>
          </>
        ) : null}

        {tab === "routines" ? (
          <View style={styles.rowWrap}>
            {routinePills.map((pill) => {
              const selected = routineFilter === pill.id;
              return (
                <Pressable
                  key={pill.id}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  onPress={() => {
                    setRoutineFilter(pill.id);
                    setSelectedKey(null);
                  }}
                  style={[
                    styles.pill,
                    selected ? { borderColor: theme.colors.accent, backgroundColor: theme.colors.accent } : null,
                  ]}
                >
                  <Text
                    style={[
                      styles.pillText,
                      { color: selected ? theme.colors.accentForeground : theme.colors.foregroundMuted },
                    ]}
                  >
                    {pill.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}
      </View>

      <ScrollView>
        {tab === "watches" ? (
          <WatchScriptList
            watches={watches}
            theme={theme}
            now={tick}
            busyName={watchBusyName}
            navigation={navigation}
            onToggle={onToggleWatch}
            onRemove={onRemoveWatch}
            onOpenScript={(name) => onOpenWatch(`watches/${name}`)}
            onOpenGuide={() => onOpenWatch("watches/README.md")}
          />
        ) : null}
        {tab === "watches" && rows.length > 0 ? (
          <Text style={[styles.sectionLabel, { paddingHorizontal: 12, paddingTop: 12 }]}>Notes</Text>
        ) : null}
        {rows.length === 0 && !(tab === "watches" && watches.length > 0) ? (
          <Text style={styles.empty}>{emptyMessage}</Text>
        ) : rows.length === 0 ? null : (
          rows.map((entry) => {
            const mine = sentForItem(entry.item, sentMap);
            const selected = selectedEntry?.key === entry.key;
            const excerpt =
              mine !== null
                ? `You answered: ${mine.text}`
                : entry.item.ask ?? entry.item.note ?? entry.item.linkLabel ?? "";
            return (
              <Pressable
                key={entry.key}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                style={[styles.row, selected ? styles.rowSelected : null]}
                onPress={() => selectRow(entry)}
              >
                {renderMeta(entry)}
                <Text style={styles.rowTitle} numberOfLines={2}>
                  {entry.item.title}
                </Text>
                {excerpt === "" ? null : (
                  <Text style={styles.rowExcerpt} numberOfLines={1}>
                    {excerpt}
                  </Text>
                )}
              </Pressable>
            );
          })
        )}
      </ScrollView>
    </View>
  );

  function renderPaseoBar(item: VisibleBoardItem) {
    if (navigation === undefined) return null;
    const target = resolvePaseoTarget(item, workers);
    if (target === null) return null;
    const server = target.serverId === undefined ? {} : { serverId: target.serverId };
    const agent = target.kind === "agent" ? target.agent : null;
    return (
      <View style={styles.paseoBar}>
        <IconButton
          icon="ExternalLink"
          label="Open in Paseo"
          showLabel
          theme={theme}
          onPress={() => {
            if (target.kind === "agent") navigation.openAgent({ agentId: target.agentId, ...server });
            else navigation.openWorkspace({ workspaceId: target.workspaceId, ...server });
          }}
        />
        {agent === null ? null : (
          <>
            <Chip theme={theme} text={`${agentStatusLabel(agent)} · ${modelLabel(agent)}`} color={agentStatusTone(theme, agent)} />
            {agent.title === null ? null : (
              <Text style={styles.paseoTitle} numberOfLines={1}>
                {agent.title}
              </Text>
            )}
          </>
        )}
      </View>
    );
  }

  function renderDetail(entry: InboxEntry) {
    const item = entry.item;
    const id = item.id ?? "";
    const mine = sentForItem(item, sentMap);
    const replies = (item.replies ?? []).filter((reply) => typeof reply.text === "string" && reply.text !== "");
    const earlierReplies = replies.length > 1 ? replies.slice(0, -1) : [];
    const latestReply = replies.length > 0 ? replies[replies.length - 1] : undefined;
    const orig = item.original;
    const hasOriginal = orig !== undefined && (orig.note !== undefined || orig.ask !== undefined);
    const noteParagraphs = (item.note ?? "").split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
    const safeLink = safeHttpUrl(item.link);
    const replyable = canReplyToItem(item, entry.sourceList);
    const options = effectiveOptions(item, entry.sourceList);
    const draftText = id === "" ? "" : draftMap[id] ?? "";
    const sendingThis = id !== "" && busyId === id;

    return (
      <ScrollView style={styles.detailPane} contentContainerStyle={styles.detailContent} automaticallyAdjustKeyboardInsets>
        {twoPane ? null : (
          <View style={{ alignSelf: "flex-start" }}>
            <IconButton
              icon="ArrowLeft"
              label="Back to the list"
              showLabel
              theme={theme}
              onPress={() => setReadingDetail(false)}
            />
          </View>
        )}

        {renderPaseoBar(item)}
        {renderMeta(entry)}
        <Text style={styles.detailTitle}>{item.title}</Text>

        {hasOriginal ? (
          <View style={{ gap: 6 }}>
            <Pressable
              accessibilityRole="button"
              style={styles.toggleRow}
              onPress={() => setShowOriginal((current) => !current)}
            >
              <Icon
                name={showOriginal ? "ChevronDown" : "ChevronRight"}
                size={14}
                color={theme.colors.foregroundMuted}
              />
              <Text style={styles.toggleText}>Original item</Text>
            </Pressable>
            {showOriginal ? (
              <View style={styles.historyBox}>
                {orig.title && orig.title !== item.title ? <Text style={styles.paragraph}>{orig.title}</Text> : null}
                {orig.note ? <Text style={styles.paragraph}>{orig.note}</Text> : null}
                {orig.ask ? <Text style={styles.paragraph}>{orig.ask}</Text> : null}
              </View>
            ) : null}
          </View>
        ) : null}

        {replies.length > 0 ? (
          <View style={styles.historyBox}>
            {earlierReplies.length > 0 ? (
              <>
                <Pressable
                  accessibilityRole="button"
                  style={styles.toggleRow}
                  onPress={() => setShowEarlierReplies((current) => !current)}
                >
                  <Icon
                    name={showEarlierReplies ? "ChevronDown" : "ChevronRight"}
                    size={14}
                    color={theme.colors.foregroundMuted}
                  />
                  <Text style={styles.toggleText}>
                    {earlierReplies.length} earlier {earlierReplies.length === 1 ? "reply" : "replies"}
                  </Text>
                </Pressable>
                {showEarlierReplies
                  ? earlierReplies.map((reply, index) => (
                      <View key={index} style={{ gap: 2 }}>
                        <Text style={styles.authorLabel}>
                          Your reply{" "}
                          {reply.at ? <Text style={styles.authorTime}>{formatBoardTimestamp(reply.at)}</Text> : null}
                        </Text>
                        <Text style={styles.paragraph}>{reply.text}</Text>
                        {reply.answer ? (
                          <>
                            <Text style={styles.authorLabel}>My answer</Text>
                            <Text style={styles.paragraph}>{reply.answer}</Text>
                          </>
                        ) : null}
                      </View>
                    ))
                  : null}
              </>
            ) : null}
            {latestReply !== undefined ? (
              <View style={{ gap: 2 }}>
                <Text style={styles.authorLabel}>
                  Your reply{" "}
                  {latestReply.at ? (
                    <Text style={styles.authorTime}>{formatBoardTimestamp(latestReply.at)}</Text>
                  ) : null}
                </Text>
                <Text style={styles.paragraph}>{latestReply.text}</Text>
                {latestReply.answer ? (
                  <>
                    <Text style={styles.authorLabel}>My answer</Text>
                    <Text style={styles.paragraph}>{latestReply.answer}</Text>
                  </>
                ) : null}
              </View>
            ) : null}
          </View>
        ) : null}

        {replies.length > 0 && noteParagraphs.length > 0 ? <Text style={styles.sectionLabel}>Now</Text> : null}

        {noteParagraphs.map((paragraph, index) => (
          <Text key={index} style={styles.paragraph} selectable>
            {paragraph}
          </Text>
        ))}

        {item.pick ? (
          <View style={styles.pickBox}>
            <Text style={styles.pickText} selectable>
              Recommendation: {item.pick}
            </Text>
          </View>
        ) : null}

        {item.ask ? (
          <Text style={styles.askText} selectable>
            {item.ask}
          </Text>
        ) : null}

        {safeLink === null ? null : (
          <View style={{ alignSelf: "flex-start" }}>
            <IconButton
              icon="ExternalLink"
              label={`${item.linkLabel || "Open link"} ↗`}
              showLabel
              theme={theme}
              onPress={() => {
                void Linking.openURL(safeLink).catch((caught: unknown) => toast.error(errorText(caught)));
              }}
            />
          </View>
        )}

        {entry.sourceList === "handled" || entry.sourceList === "routines" || entry.sourceList === "watches" ? null : !replyable ? (
          <Text style={styles.empty}>
            Ask your Chief of Staff to give this card a short ID (letters, numbers, underscores, or hyphens) so you can
            answer it here.
          </Text>
        ) : mine !== null ? (
          <View style={{ gap: 8 }}>
            <View style={styles.historyBox}>
              <Text style={styles.authorLabel}>Your answer</Text>
              <Text style={styles.paragraph}>{mine.text}</Text>
            </View>
            <Text style={styles.pendingNote}>
              You answered: {mine.text}. Sent to your chat — this card updates once your Chief of Staff acts on it.
            </Text>
            <View style={{ alignSelf: "flex-start" }}>
              <IconButton
                icon="Pencil"
                label="Answer again"
                showLabel
                theme={theme}
                onPress={() => reopenItem(entry)}
              />
            </View>
          </View>
        ) : (
          <View style={{ gap: 10, paddingTop: 4 }}>
            {options.length === 0 ? null : (
              <View style={styles.optionsRow}>
                {options.map((option, index) => (
                  <Pressable
                    key={`${option}:${index}`}
                    accessibilityRole="button"
                    accessibilityLabel={option}
                    disabled={!chiefAlive || busyId !== null}
                    onPress={() => submitAnswer(item, option)}
                    style={[styles.optionBtn, !chiefAlive || busyId !== null ? { opacity: 0.5 } : null]}
                  >
                    <Text style={styles.optionBtnText}>
                      {Platform.OS === "web" && index < 3 ? `${index + 1}. ` : ""}
                      {option}
                    </Text>
                  </Pressable>
                ))}
              </View>
            )}

            <View style={styles.composer}>
              <TextInput
                ref={customInputRef}
                value={draftText}
                onChangeText={(text) => {
                  if (id !== "") {
                    getDraftMap(home)[id] = text;
                    bumpDraft((value) => value + 1);
                  }
                }}
                placeholder="Write your own answer…"
                placeholderTextColor={theme.colors.foregroundMuted}
                multiline
                editable={chiefAlive && !sendingThis}
                style={styles.composerInput}
                onKeyPress={
                  Platform.OS === "web"
                    ? (event: WebKeyPressEvent) => {
                        if (!isSendKey(event.nativeEvent)) return;
                        event.preventDefault();
                        submitAnswer(item, draftText);
                      }
                    : undefined
                }
              />
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <IconButton
                  icon="Send"
                  label={sendingThis ? "Sending…" : "Send to chat"}
                  showLabel
                  tone="accent"
                  theme={theme}
                  disabled={!chiefAlive || busyId !== null || draftText.trim() === ""}
                  onPress={() => submitAnswer(item, draftText)}
                />
                {!chiefAlive ? (
                  <Text style={styles.pendingNote}>Launch or adopt a Chief of Staff to send answers.</Text>
                ) : null}
              </View>
            </View>
          </View>
        )}
      </ScrollView>
    );
  }

  return (
    <View style={styles.root} onLayout={(event) => setPaneWidth(event.nativeEvent.layout.width)}>
      <View style={styles.topBar}>
        {topTabs.map((item) => {
          const selected = tab === item.id;
          return (
            <Pressable
              key={item.id}
              accessibilityRole="tab"
              accessibilityState={{ selected }}
              onPress={() => openTab(item.id)}
              style={[styles.tabBtn, selected ? styles.tabBtnActive : null]}
            >
              <Text style={[styles.tabText, selected ? styles.tabTextActive : null]}>{item.label}</Text>
            </Pressable>
          );
        })}
        <View style={{ flex: 1 }} />
        {Platform.OS === "web" ? (
          <IconButton
            icon="HelpCircle"
            label="Keyboard shortcuts"
            theme={theme}
            onPress={() => setHelpOpen(true)}
          />
        ) : null}
      </View>

      <View style={styles.body}>
        {twoPane ? (
          <>
            {listPane}
            {selectedEntry === null ? (
              <View style={[styles.detailPane, { justifyContent: "center", alignItems: "center", padding: 24 }]}>
                <Text style={styles.empty}>{emptyMessage}</Text>
              </View>
            ) : (
              renderDetail(selectedEntry)
            )}
          </>
        ) : readingDetail && selectedEntry !== null ? (
          renderDetail(selectedEntry)
        ) : (
          listPane
        )}
      </View>

      <Modal title="Keyboard shortcuts" open={helpOpen} onOpenChange={setHelpOpen}>
        <Modal.Content>
          {[
            ["j / ↓", "Next item in list"],
            ["k / ↑", "Previous item in list"],
            ["1 – 3", "Choose and send option 1, 2, or 3"],
            ["4", "Focus custom answer box"],
            ["n", "Next decision (on To Decide)"],
            ["?", "Toggle this shortcut list"],
          ].map(([key, description]) => (
            <View key={key} style={styles.shortcutRow}>
              <Text style={styles.shortcutKey}>{key}</Text>
              <Text style={styles.shortcutDesc}>{description}</Text>
            </View>
          ))}
          <View style={{ alignItems: "flex-end", paddingTop: 8 }}>
            <IconButton icon="X" label="Close" showLabel theme={theme} onPress={() => setHelpOpen(false)} />
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}
