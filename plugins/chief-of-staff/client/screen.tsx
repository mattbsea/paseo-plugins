import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";

import type { VisibleBoard } from "../shared/board";
import {
  acknowledgeCharter,
  compareCharter,
  enableAgentTools,
  loadState,
  markChiefSeen,
  type ChiefState,
} from "../shared/chief";
import { removeWatch, toggleWatch } from "../shared/watches";
import { displaySettings, type DisplaySettings, type SortOrder } from "../shared/settings";
import { ChiefChatPane } from "./chief-chat";
import { FilesView, type FilesRequest } from "./files";
import { agentStatusLabel, agentStatusTone, errorText, pluginVersionLabel, shortPath } from "./format";
import { InboxView } from "./inbox";
import { formatBoardUpdated } from "./inbox-model";
import { LaunchPanel } from "./launch";
import { ResizeHandle, clampShare } from "./resize-handle";
import { fontSizes } from "./type-scale";
import { Banner, Chip, IconButton, Segmented } from "./ui";
import { WatchScriptList } from "./watches";

export const CHIEF_SCREEN_ID = "chief-of-staff";
export const CHIEF_STATE_QUERY_KEY = ["chief-of-staff", "state"] as const;

let cachedState: ChiefState | null = null;
const lastBoardByHome = new Map<string, VisibleBoard>();
type CompactTab = "chat" | "inbox" | "files";
let cachedTab: CompactTab = "chat";
type RightPane = "inbox" | "files";
let cachedRightPane: RightPane = "inbox";

let openSettingsOpener: ((id: string) => void) | null = null;
export function bindSettingsOpener(opener: ((id: string) => void) | null): void {
  openSettingsOpener = opener;
}

const DEFAULT_DISPLAY: DisplaySettings = displaySettings.schema.parse({});
const SAVE_DELAY_MS = 400;

export function useChiefState(pollSeconds: number) {
  const load = useRpc(loadState);
  return useQuery({
    queryKey: CHIEF_STATE_QUERY_KEY,
    queryFn: function () {
      return load({}).then((state) => {
        cachedState = state;
        if (state.board !== null) lastBoardByHome.set(state.home, state.board);
        return state;
      });
    },
    refetchInterval: pollSeconds * 1000,
    ...(cachedState === null ? {} : { placeholderData: cachedState }),
  });
}

export function ChiefScreen({ theme, layout, navigation }: PluginScreenProps) {
  const compact = layout.compact;
  const fonts = fontSizes(theme);
  const enable = useRpc(enableAgentTools);
  const compareCharters = useRpc(compareCharter);
  const acknowledgeCharters = useRpc(acknowledgeCharter);
  const markSeen = useRpc(markChiefSeen);
  const toggleWatchRpc = useRpc(toggleWatch);
  const removeWatchRpc = useRpc(removeWatch);
  const toast = useToast();
  const queryClient = useQueryClient();
  const display = useSettings(displaySettings);
  const saved = display.status === "ready" ? display.values : DEFAULT_DISPLAY;

  const [override, setOverride] = useState<Partial<DisplaySettings>>({});
  const values: DisplaySettings = { ...saved, ...override };
  const [share, setShare] = useState<number | null>(null);
  const [width, setWidth] = useState(0);
  const [tab, setTabState] = useState<CompactTab>(cachedTab);
  const [rightPane, setRightPaneState] = useState<RightPane>(cachedRightPane);
  const [enabling, setEnabling] = useState(false);
  const [charterBusy, setCharterBusy] = useState(false);
  const [filesRequest, setFilesRequest] = useState<FilesRequest | null>(null);
  const [watchBusyName, setWatchBusyName] = useState<string | null>(null);

  const stateQuery = useChiefState(values.pollSeconds);
  const data = stateQuery.data ?? null;

  const refresh = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: CHIEF_STATE_QUERY_KEY });
  }, [queryClient]);

  const displayRef = useRef(display);
  displayRef.current = display;
  const pending = useRef<Partial<DisplaySettings>>({});
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(saveTimer.current), []);

  function flush(attempt: number): void {
    const current = displayRef.current;
    if (current.status !== "ready") return;
    const patch = pending.current;
    pending.current = {};
    void current.save({ ...current.values, ...patch }, current.revision).then((ok) => {
      if (ok) return;
      if (attempt === 0) {
        pending.current = { ...patch, ...pending.current };
        saveTimer.current = setTimeout(() => flush(1), SAVE_DELAY_MS);
      } else {
        console.warn("[chief-of-staff] could not save display settings:", displayRef.current.saveError);
      }
    });
  }

  function save(patch: Partial<DisplaySettings>): void {
    setOverride((current) => ({ ...current, ...patch }));
    pending.current = { ...pending.current, ...patch };
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => flush(0), SAVE_DELAY_MS);
  }

  useEffect(() => {
    if (display.status !== "ready") return;
    setOverride((current) => {
      const entries = Object.entries(current).filter(
        ([key, value]) => JSON.stringify(display.values[key as keyof DisplaySettings]) !== JSON.stringify(value),
      );
      return entries.length === Object.keys(current).length ? current : Object.fromEntries(entries);
    });
  }, [display]);

  function setTab(next: CompactTab): void {
    cachedTab = next;
    setTabState(next);
  }

  function setRightPane(next: RightPane): void {
    cachedRightPane = next;
    setRightPaneState(next);
  }

  const chief = data?.chief ?? null;
  const unseen =
    chief !== null && chief.requiresAttention && chief.pendingPermissions === 0
      ? `${chief.id}:${chief.updatedAt}`
      : null;
  useEffect(() => {
    if (unseen === null) return;
    markSeen({})
      .then((result) => {
        if (result.cleared) refresh();
      })
      .catch((caught: unknown) => {
        console.warn("[chief-of-staff] could not mark chief as seen:", caught);
      });
  }, [unseen, markSeen, refresh]);

  function turnOnTools(): void {
    setEnabling(true);
    enable({})
      .then((result) => {
        toast.show(
          result.agentTools
            ? chief === null
              ? "Agent tools are on."
              : "Agent tools are on. Reopen the Chief of Staff session to pick them up."
            : "The daemon did not keep the change.",
          { variant: result.agentTools ? "success" : "warning" },
        );
        refresh();
      })
      .catch((caught: unknown) => toast.error(errorText(caught)))
      .finally(() => setEnabling(false));
  }

  function changeWatch(name: string, action: "toggle" | "remove", enabled = true): void {
    setWatchBusyName(name);
    const request =
      action === "remove" ? removeWatchRpc({ name }) : toggleWatchRpc({ name, enabled });
    request
      .then(() => refresh())
      .catch((caught: unknown) => toast.error(errorText(caught)))
      .finally(() => setWatchBusyName(null));
  }

  function openFile(path: string): void {
    if (compact) setTab("files");
    else setRightPane("files");
    setFilesRequest({ path, at: Date.now() });
  }

  function compareCharterFiles(): void {
    setCharterBusy(true);
    compareCharters({})
      .then(({ path }) => {
        if (path === null) {
          refresh();
          return;
        }
        openFile(path);
      })
      .catch((caught: unknown) => toast.error(errorText(caught)))
      .finally(() => setCharterBusy(false));
  }

  function acknowledgeCharterChange(): void {
    setCharterBusy(true);
    acknowledgeCharters({})
      .then(() => {
        toast.show("Your charter is now marked up to date.", { variant: "success" });
        refresh();
      })
      .catch((caught: unknown) => toast.error(errorText(caught)))
      .finally(() => setCharterBusy(false));
  }

  const effectiveBoard: VisibleBoard | null =
    data === null ? null : data.board ?? lastBoardByHome.get(data.home) ?? null;

  const openInboxCount = effectiveBoard === null
    ? (data?.counts.openInbox ?? 0)
    : effectiveBoard.waiting.length + effectiveBoard.review.length;
  const waitingCount = effectiveBoard?.waiting.length ?? data?.counts.waiting ?? 0;
  const reviewCount = effectiveBoard?.review.length ?? data?.counts.review ?? 0;
  const workingCount = effectiveBoard?.working.length ?? data?.counts.working ?? 0;

  const styles = useMemo(() => {
    const { colors } = theme;
    return {
      screen: { flex: 1, backgroundColor: colors.surface0 },
      header: {
        paddingHorizontal: compact ? 12 : 16,
        paddingTop: compact ? 10 : 12,
        paddingBottom: 8,
        gap: 4,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
      },
      headerRow: { flexDirection: "row" as const, alignItems: "center" as const, gap: 8, flexWrap: "wrap" as const },
      title: { color: colors.foreground, fontSize: compact ? fonts.heading : fonts.display, fontWeight: "600" as const },
      version: { color: colors.foregroundMuted, fontSize: fonts.small, fontWeight: "500" as const },
      spacer: { flex: 1 },
      meta: { color: colors.foregroundMuted, fontSize: fonts.small },
      banners: { paddingHorizontal: compact ? 12 : 16, paddingTop: 8, gap: 6 },
      split: { flex: 1, minHeight: 0, flexDirection: "row" as const },
      tabs: {
        flexDirection: "row" as const,
        margin: 10,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 8,
        overflow: "hidden" as const,
      },
      tab: { flex: 1, paddingVertical: 7, alignItems: "center" as const },
      tabActive: { backgroundColor: colors.accent },
      tabText: { color: colors.foreground, fontSize: fonts.body },
      tabTextActive: { color: colors.accentForeground, fontWeight: "600" as const },
      loading: { color: colors.foregroundMuted, fontSize: fonts.body, padding: 20 },
    };
  }, [theme, compact, fonts]);

  const banners: ReactNode[] = [];
  if (stateQuery.error !== null) {
    banners.push(<Banner key="error" theme={theme} tone="danger" text={errorText(stateQuery.error)} />);
  }
  if (data?.agentTools === false) {
    banners.push(
      <Banner
        key="tools"
        theme={theme}
        tone="warning"
        text="Your Chief of Staff coordinates other Paseo agents and heartbeats through Paseo agent tools, which are currently turned off on this daemon."
        action={{
          label: enabling ? "Enabling…" : "Enable agent tools",
          icon: "Wrench",
          onPress: turnOnTools,
          disabled: enabling,
        }}
      />,
    );
  }
  if (data?.chiefMissing === true) {
    banners.push(
      <Banner
        key="missing"
        theme={theme}
        tone="info"
        text="Your previous Chief of Staff agent is gone (archived or deleted). Launch a new one; your files are still in the home folder."
      />,
    );
  }
  if (chief !== null && data !== null && !data.chiefInHome) {
    banners.push(
      <Banner
        key="cwd"
        theme={theme}
        tone="warning"
        text={`The Chief of Staff works in ${shortPath(chief.cwd, 56)}, not in its home folder, so it may not read AGENTS.md there.`}
      />,
    );
  }
  if (data?.boardError !== null && data?.boardError !== undefined) {
    banners.push(
      <Banner
        key="boardError"
        theme={theme}
        tone="warning"
        text={`Could not read board.json (${data.boardError}). Keeping the last valid board snapshot.`}
      />,
    );
  }
  if (chief !== null && chief.pendingPermissions > 0 && compact && tab !== "chat") {
    banners.push(
      <Banner
        key="permission"
        theme={theme}
        tone="warning"
        text="Your Chief of Staff is waiting for approval."
        action={{ label: "Show chat", icon: "MessageSquare", onPress: () => setTab("chat") }}
      />,
    );
  }
  if (data?.charterOutdated === true) {
    banners.push(
      <Banner
        key="charter"
        theme={theme}
        tone="info"
        text="The plugin's charter template changed since you edited tools/charter.md. Compare them, copy what you want, then click Done."
        actions={[
          { label: "Compare", icon: "FileDiff", onPress: compareCharterFiles, disabled: charterBusy },
          { label: "Done", icon: "Check", onPress: acknowledgeCharterChange, disabled: charterBusy },
        ]}
      />,
    );
  }
  for (const warning of data?.warnings ?? []) {
    banners.push(<Banner key={warning} theme={theme} tone="warning" text={warning} />);
  }

  const versionLabel = pluginVersionLabel(data?.pluginVersion ?? "");
  const updatedLabel = formatBoardUpdated(effectiveBoard?.updated);
  const header = (
    <View style={styles.header}>
      <View style={styles.headerRow}>
        <Icon name="Briefcase" size={compact ? 16 : 18} color={theme.colors.foreground} />
        <Text style={styles.title}>Chief of Staff</Text>
        {versionLabel === "" ? null : <Text style={styles.version}>{versionLabel}</Text>}
        {chief === null ? null : (
          <Chip theme={theme} text={agentStatusLabel(chief)} color={agentStatusTone(theme, chief)} />
        )}
        <View style={styles.spacer} />
        {!compact && chief !== null ? (
          <Segmented
            theme={theme}
            value={rightPane}
            options={[
              { value: "inbox", label: `Inbox (${openInboxCount})` },
              { value: "files", label: "Files" },
            ]}
            onChange={setRightPane}
          />
        ) : null}
        <IconButton
          icon="RefreshCw"
          label={stateQuery.isFetching ? "Refreshing" : "Refresh"}
          theme={theme}
          disabled={stateQuery.isFetching}
          onPress={refresh}
        />
        {openSettingsOpener === null ? null : (
          <IconButton
            icon="Settings"
            label="Chief of Staff settings"
            theme={theme}
            onPress={() => openSettingsOpener?.("chief-of-staff")}
          />
        )}
      </View>
      {data === null ? null : (
        <Text style={styles.meta} numberOfLines={1}>
          {[
            `${waitingCount} To Decide`,
            `${reviewCount} To Read`,
            `${workingCount} In progress`,
            ...(updatedLabel === "" ? [] : [`Updated ${updatedLabel}`]),
            shortPath(data.home, compact ? 24 : 48),
          ].join(" · ")}
        </Text>
      )}
    </View>
  );

  if (data === null) {
    return (
      <View style={styles.screen}>
        {header}
        {banners.length === 0 ? null : <View style={styles.banners}>{banners}</View>}
        <Text style={styles.loading}>{stateQuery.error === null ? "Loading Chief of Staff…" : ""}</Text>
      </View>
    );
  }

  if (chief === null) {
    return (
      <View style={styles.screen}>
        {header}
        <ScrollView automaticallyAdjustKeyboardInsets>
          {banners.length === 0 ? null : <View style={styles.banners}>{banners}</View>}
          <LaunchPanel theme={theme} compact={compact} home={data.home} onLaunched={refresh} />
          <WatchScriptList
            watches={data.watches}
            theme={theme}
            now={Date.now()}
            busyName={watchBusyName}
            navigation={navigation}
            onToggle={(name, enabled) => changeWatch(name, "toggle", enabled)}
            onRemove={(name) => changeWatch(name, "remove")}
          />
        </ScrollView>
      </View>
    );
  }

  const openChief = navigation === undefined ? null : () => navigation.openAgent({ agentId: chief.id });
  const chatPane = (
    <ChiefChatPane
      key={chief.id}
      chief={chief}
      setupNeeded={data.setupNeeded}
      theme={theme}
      compact={compact}
      onChanged={refresh}
      onOpenInPaseo={openChief}
    />
  );

  const inboxPane = (
    <InboxView
      board={effectiveBoard}
      home={data.home}
      chiefAlive
      defaultSort={values.defaultSort}
      onChangeSort={(sort: SortOrder) => save({ defaultSort: sort })}
      onAnswered={refresh}
      watches={data.watches}
      watchBusyName={watchBusyName}
      onToggleWatch={(name, enabled) => changeWatch(name, "toggle", enabled)}
      onRemoveWatch={(name) => changeWatch(name, "remove")}
      onOpenWatch={openFile}
      workers={data.workers}
      navigation={navigation}
      theme={theme}
      compact={compact}
      active={compact ? tab === "inbox" : rightPane === "inbox"}
    />
  );

  const filesPane = <FilesView theme={theme} compact={compact} request={filesRequest} />;

  if (compact) {
    const compactTabs: ReadonlyArray<{ id: CompactTab; label: string }> = [
      { id: "chat", label: "Chat" },
      { id: "inbox", label: `Inbox (${openInboxCount})` },
      { id: "files", label: "Files" },
    ];
    return (
      <View style={styles.screen}>
        {header}
        {banners.length === 0 ? null : <View style={styles.banners}>{banners}</View>}
        <View style={styles.tabs}>
          {compactTabs.map((item) => (
            <Pressable
              key={item.id}
              accessibilityRole="tab"
              accessibilityState={{ selected: tab === item.id }}
              style={[styles.tab, tab === item.id ? styles.tabActive : null]}
              onPress={() => setTab(item.id)}
            >
              <Text style={[styles.tabText, tab === item.id ? styles.tabTextActive : null]} numberOfLines={1}>
                {item.label}
              </Text>
            </Pressable>
          ))}
        </View>
        <View style={{ flex: 1, minHeight: 0 }}>
          {tab === "chat" ? chatPane : tab === "inbox" ? inboxPane : filesPane}
        </View>
      </View>
    );
  }

  const leftShare = clampShare(share ?? values.splitShare);
  return (
    <View style={styles.screen}>
      {header}
      {banners.length === 0 ? null : <View style={styles.banners}>{banners}</View>}
      <View style={styles.split} onLayout={(event) => setWidth(event.nativeEvent.layout.width)}>
        <View style={{ width: width > 0 ? Math.round(leftShare * width) : "42%", minWidth: 260 }}>{chatPane}</View>
        <ResizeHandle
          theme={theme}
          share={leftShare}
          totalWidth={width}
          onChange={setShare}
          onCommit={(next) => {
            save({ splitShare: next });
            setShare(null);
          }}
        />
        <View style={{ flex: 1, minWidth: 0 }}>{rightPane === "inbox" ? inboxPane : filesPane}</View>
      </View>
    </View>
  );
}
