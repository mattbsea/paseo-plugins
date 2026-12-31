import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Linking, Platform, Pressable, ScrollView, Text, TextInput, View } from "react-native";

import { listHomeFiles, readHomeFile, writeHomeFile, type HomeEntry } from "../shared/files";
import { errorText, relativeTime } from "./format";
import { useKeyboardOverlap } from "./keyboard";
import { isSaveKey, type WebKeyPressEvent } from "./keys";
import { Markdown } from "./markdown";
import { isDirty, markSaved, type OpenFile } from "./open-file";
import { fontSizes, lineHeightFor } from "./type-scale";
import { Banner, IconButton, MONOSPACE } from "./ui";

const QUICK_JUMP_FILES = ["profile.md", "delegation.md", "board.json", "log.md", "AGENTS.md"] as const;
const REWRITTEN = new Set(["AGENTS.md", "tools/charter.new.md"]);
const LIST_QUERY = ["chief-of-staff", "files", "list"] as const;

interface FilesMemory {
  dir: string;
  open: OpenFile | null;
  preview: boolean;
}

let memory: FilesMemory = { dir: "", open: null, preview: false };

export interface FilesRequest {
  readonly path: string;
  readonly at: number;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function parentOf(path: string): string {
  const cut = path.lastIndexOf("/");
  return cut === -1 ? "" : path.slice(0, cut);
}

function isMarkdown(path: string): boolean {
  return /\.(md|markdown)$/i.test(path);
}

interface PendingAction {
  label: string;
  run: () => void;
}

export function FilesView({
  theme,
  compact,
  request = null,
}: {
  theme: PluginTheme;
  compact: boolean;
  request?: FilesRequest | null;
}) {
  const list = useRpc(listHomeFiles);
  const read = useRpc(readHomeFile);
  const write = useRpc(writeHomeFile);
  const toast = useToast();
  const queryClient = useQueryClient();
  const fonts = fontSizes(theme);

  const [dir, setDirState] = useState(memory.dir);
  const [open, setOpenState] = useState<OpenFile | null>(memory.open);
  const [preview, setPreviewState] = useState(memory.preview);
  const [loadingPath, setLoadingPath] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ text: string; conflict: boolean } | null>(null);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [newName, setNewName] = useState<string | null>(null);
  const editorPane = useRef<View>(null);
  const keyboard = useKeyboardOverlap(editorPane);

  function setDir(next: string): void {
    memory = { ...memory, dir: next };
    setDirState(next);
  }
  function setOpen(next: OpenFile | null): void {
    memory = { ...memory, open: next };
    setOpenState(next);
  }
  function setPreview(next: boolean): void {
    memory = { ...memory, preview: next };
    setPreviewState(next);
  }

  const listing = useQuery({
    queryKey: [...LIST_QUERY, dir],
    queryFn: () => list({ path: dir }),
    refetchInterval: 10_000,
  });

  const dirty = isDirty(open);

  function guarded(label: string, action: () => void): void {
    if (dirty) setPending({ label, run: action });
    else action();
  }

  function load(path: string, quiet = false): void {
    if (!quiet) setLoadingPath(path);
    setError(null);
    read({ path })
      .then((result) => {
        if (result.content === null) {
          setOpen({
            kind: "unreadable",
            path: result.path,
            reason: result.binary ? "binary" : "tooLarge",
            size: result.size,
          });
          return;
        }
        setOpen({
          kind: "text",
          path: result.path,
          modifiedMs: result.modifiedMs,
          saved: result.content,
          draft: result.content,
        });
      })
      .catch((caught: unknown) => setError({ text: errorText(caught), conflict: false }))
      .finally(() => setLoadingPath(null));
  }

  function save(force: boolean, then?: PendingAction): void {
    if (open?.kind !== "text" || saving) return;
    const file = open;
    setSaving(true);
    setError(null);
    write({ path: file.path, content: file.draft, expectedModifiedMs: file.modifiedMs, force })
      .then((result) => {
        const next = markSaved(memory.open, { path: file.path, content: file.draft, modifiedMs: result.modifiedMs });
        setOpen(next);
        void queryClient.invalidateQueries({ queryKey: LIST_QUERY });
        void queryClient.invalidateQueries({ queryKey: ["chief-of-staff", "state"] });
        toast.show(`Saved ${file.path}`, { variant: "success" });
        if (then === undefined) return;
        if (isDirty(next)) setPending(then);
        else then.run();
      })
      .catch((caught: unknown) => {
        const text = errorText(caught);
        setError({ text, conflict: /changed since|deleted since/.test(text) });
      })
      .finally(() => setSaving(false));
  }

  function create(): void {
    const name = newName?.trim() ?? "";
    if (name === "") return;
    const path = dir === "" ? name : `${dir}/${name}`;
    write({ path, content: "", expectedModifiedMs: null, force: false })
      .then(() => {
        setNewName(null);
        void queryClient.invalidateQueries({ queryKey: LIST_QUERY });
        load(path);
      })
      .catch((caught: unknown) => toast.error(errorText(caught)));
  }

  const onDisk = listing.data?.entries.find((entry) => open !== null && entry.path === open.path);
  const changedOnDisk = open?.kind === "text" && onDisk !== undefined && onDisk.modifiedMs !== open.modifiedMs;
  useEffect(() => {
    if (changedOnDisk && !dirty && open !== null && loadingPath === null) load(open.path, true);
  }, [changedOnDisk, dirty]);

  useEffect(() => {
    if (request === null) return;
    guarded(`open ${request.path}`, () => {
      setDir(parentOf(request.path));
      load(request.path);
    });
  }, [request?.at]);

  const styles = useMemo(() => {
    const { colors } = theme;
    return {
      root: { flex: 1, minHeight: 0, backgroundColor: colors.surface0 },
      jumpBar: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 6,
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
        backgroundColor: colors.surface1,
      },
      jumpChip: {
        paddingHorizontal: 9,
        paddingVertical: 4,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface0,
      },
      jumpChipActive: { borderColor: colors.accent, backgroundColor: colors.accent },
      jumpText: { color: colors.foreground, fontSize: fonts.caption, fontFamily: MONOSPACE },
      jumpTextActive: { color: colors.accentForeground, fontWeight: "600" as const },
      split: { flex: 1, minHeight: 0, flexDirection: compact ? ("column" as const) : ("row" as const) },
      listPane: {
        width: compact ? undefined : 230,
        flex: compact ? 1 : undefined,
        minHeight: 0,
        borderRightWidth: compact ? 0 : 1,
        borderRightColor: colors.border,
        backgroundColor: colors.surface0,
      },
      listHeader: { padding: 10, gap: 8, borderBottomWidth: 1, borderBottomColor: colors.border },
      crumbs: { flexDirection: "row" as const, flexWrap: "wrap" as const, alignItems: "center" as const, gap: 2 },
      crumb: { color: colors.accent, fontSize: fonts.small },
      crumbCurrent: { color: colors.foreground, fontSize: fonts.small, fontWeight: "600" as const },
      crumbSeparator: { color: colors.foregroundMuted, fontSize: fonts.small },
      headerRow: { flexDirection: "row" as const, alignItems: "center" as const, gap: 6 },
      newInput: {
        flex: 1,
        color: colors.foreground,
        fontSize: fonts.small,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 6,
        paddingHorizontal: 8,
        paddingVertical: 5,
        backgroundColor: colors.surface1,
      },
      entry: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        paddingHorizontal: 10,
        paddingVertical: 7,
      },
      entryOpen: { backgroundColor: colors.surface2 },
      entryName: { flex: 1, color: colors.foreground, fontSize: fonts.body },
      entryMeta: { color: colors.foregroundMuted, fontSize: fonts.caption },
      muted: { color: colors.foregroundMuted, fontSize: fonts.small, padding: 12, lineHeight: lineHeightFor(fonts.small) },
      editorPane: { flex: 1, minWidth: 0, minHeight: 0, backgroundColor: colors.surface0 },
      editorHeader: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        gap: 8,
        padding: 10,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
      },
      editorTitle: { flexShrink: 1, color: colors.foreground, fontSize: fonts.code, fontFamily: MONOSPACE },
      editorStatus: { flex: 1, color: colors.foregroundMuted, fontSize: fonts.caption },
      notices: { paddingHorizontal: 10, paddingTop: 8, gap: 6 },
      editor: {
        flex: 1,
        color: colors.foreground,
        fontFamily: MONOSPACE,
        fontSize: fonts.code,
        lineHeight: lineHeightFor(fonts.code),
        padding: 12,
        textAlignVertical: "top" as const,
        backgroundColor: colors.surface0,
      },
      preview: { padding: 14, paddingBottom: 32 },
      confirm: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        gap: 8,
        margin: 10,
        padding: 10,
        borderWidth: 1,
        borderColor: colors.statusWarning,
        borderRadius: 8,
        backgroundColor: colors.surface1,
      },
      confirmText: { flex: 1, minWidth: 160, color: colors.foreground, fontSize: fonts.small },
    };
  }, [theme, compact, fonts]);

  const crumbs = dir === "" ? [] : dir.split("/");

  const listPane = (
    <View style={styles.listPane}>
      <View style={styles.listHeader}>
        <View style={styles.crumbs}>
          <Pressable accessibilityRole="link" onPress={() => setDir("")}>
            <Text style={dir === "" ? styles.crumbCurrent : styles.crumb}>home</Text>
          </Pressable>
          {crumbs.map((part, index) => {
            const path = crumbs.slice(0, index + 1).join("/");
            const current = index === crumbs.length - 1;
            return (
              <View key={path} style={styles.headerRow}>
                <Text style={styles.crumbSeparator}>/</Text>
                <Pressable accessibilityRole="link" disabled={current} onPress={() => setDir(path)}>
                  <Text style={current ? styles.crumbCurrent : styles.crumb}>{part}</Text>
                </Pressable>
              </View>
            );
          })}
        </View>
        <View style={styles.headerRow}>
          {newName === null ? (
            <>
              <IconButton
                icon="FilePlus"
                label="New file"
                showLabel
                theme={theme}
                onPress={() => guarded("create a new file", () => setNewName(""))}
              />
              <IconButton
                icon="RefreshCw"
                label="Refresh list"
                theme={theme}
                disabled={listing.isFetching}
                onPress={() => void listing.refetch()}
              />
            </>
          ) : (
            <>
              <TextInput
                value={newName}
                onChangeText={setNewName}
                placeholder="name.md"
                placeholderTextColor={theme.colors.foregroundMuted}
                autoFocus
                autoCapitalize="none"
                autoCorrect={false}
                onSubmitEditing={create}
                style={styles.newInput}
              />
              <IconButton icon="Check" label="Create" tone="accent" theme={theme} onPress={create} />
              <IconButton icon="X" label="Cancel" theme={theme} onPress={() => setNewName(null)} />
            </>
          )}
        </View>
      </View>
      <ScrollView automaticallyAdjustKeyboardInsets>
        {listing.error !== null ? <Text style={styles.muted}>{errorText(listing.error)}</Text> : null}
        {dir === "" ? null : (
          <Pressable style={styles.entry} accessibilityRole="button" onPress={() => setDir(parentOf(dir))}>
            <Icon name="ArrowLeft" size={14} color={theme.colors.foregroundMuted} />
            <Text style={styles.entryName}>..</Text>
          </Pressable>
        )}
        {(listing.data?.entries ?? []).map((entry: HomeEntry) => (
          <Pressable
            key={entry.path}
            accessibilityRole="button"
            style={[styles.entry, open?.path === entry.path ? styles.entryOpen : null]}
            onPress={() =>
              entry.kind === "dir"
                ? setDir(entry.path)
                : guarded(`open ${entry.name}`, () => load(entry.path))
            }
          >
            <Icon
              name={entry.kind === "dir" ? "Folder" : isMarkdown(entry.name) ? "FileText" : "File"}
              size={14}
              color={entry.kind === "dir" ? theme.colors.accent : theme.colors.foregroundMuted}
            />
            <Text style={styles.entryName} numberOfLines={1}>
              {entry.name}
            </Text>
            <Text style={styles.entryMeta}>
              {entry.kind === "dir" ? "" : `${formatSize(entry.size)}`}
            </Text>
          </Pressable>
        ))}
        {listing.data !== undefined && listing.data.entries.length === 0 ? (
          <Text style={styles.muted}>This folder is empty.</Text>
        ) : null}
      </ScrollView>
    </View>
  );

  const confirmBar =
    pending === null || open?.kind !== "text" ? null : (
      <View style={styles.confirm}>
        <Text style={styles.confirmText}>
          {open.path} has unsaved changes. Save before you {pending.label}?
        </Text>
        <IconButton
          icon="Save"
          label="Save"
          showLabel
          tone="accent"
          theme={theme}
          onPress={() => {
            setPending(null);
            save(false, pending);
          }}
        />
        <IconButton
          icon="X"
          label="Discard"
          showLabel
          tone="danger"
          theme={theme}
          onPress={() => {
            const run = pending.run;
            setPending(null);
            setOpen({ ...open, draft: open.saved });
            run();
          }}
        />
        <IconButton icon="Pencil" label="Keep editing" showLabel theme={theme} onPress={() => setPending(null)} />
      </View>
    );

  let editorBody: ReactNode;
  if (loadingPath !== null) {
    editorBody = <Text style={styles.muted}>Opening {loadingPath}…</Text>;
  } else if (open === null) {
    editorBody = (
      <Text style={styles.muted}>
        Pick a file above or browse the home folder. Edit profile.md, delegation.md, board.json, log.md, or playbooks
        here; edits save with conflict checking so concurrent agent writes are never overwritten silently.
      </Text>
    );
  } else if (open.kind === "unreadable") {
    editorBody = (
      <Text style={styles.muted}>
        {open.reason === "binary"
          ? `${open.path} is not a text file.`
          : `${open.path} is ${formatSize(open.size)}, too large to edit here.`}
      </Text>
    );
  } else if (preview && isMarkdown(open.path)) {
    editorBody = (
      <ScrollView contentContainerStyle={styles.preview}>
        <Markdown
          source={open.draft}
          theme={theme}
          onOpenLink={(url) => void Linking.openURL(url).catch((caught: unknown) => toast.error(errorText(caught)))}
        />
      </ScrollView>
    );
  } else {
    const file = open;
    editorBody = (
      <TextInput
        key={file.path}
        value={file.draft}
        onChangeText={(text) => setOpen({ ...file, draft: text })}
        multiline
        scrollEnabled
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        accessibilityLabel={`Edit ${file.path}`}
        onKeyPress={
          Platform.OS === "web"
            ? (event: WebKeyPressEvent) => {
                if (!isSaveKey(event.nativeEvent)) return;
                event.preventDefault();
                save(false);
              }
            : undefined
        }
        style={styles.editor}
      />
    );
  }

  const editorPaneView = (
    <View ref={editorPane} style={[styles.editorPane, { paddingBottom: keyboard }]}>
      {open === null && !compact ? null : (
        <View style={styles.editorHeader}>
          {compact ? (
            <IconButton
              icon="ArrowLeft"
              label="Back to files"
              theme={theme}
              onPress={() => guarded("go back to files", () => setOpen(null))}
            />
          ) : null}
          {open === null ? null : (
            <>
              <Text style={styles.editorTitle} numberOfLines={1}>
                {open.path}
              </Text>
              <Text style={styles.editorStatus} numberOfLines={1}>
                {open.kind !== "text"
                  ? ""
                  : dirty
                    ? "Unsaved changes"
                    : `Saved · ${relativeTime(new Date(open.modifiedMs).toISOString())}`}
              </Text>
              {open.kind === "text" && isMarkdown(open.path) ? (
                <IconButton
                  icon={preview ? "Pencil" : "Eye"}
                  label={preview ? "Edit" : "Preview"}
                  showLabel
                  theme={theme}
                  onPress={() => setPreview(!preview)}
                />
              ) : null}
              <IconButton
                icon="RefreshCw"
                label="Reload from disk"
                theme={theme}
                disabled={loadingPath !== null}
                onPress={() => guarded("reload from disk", () => load(open.path))}
              />
              {open.kind === "text" ? (
                <IconButton
                  icon="Save"
                  label={saving ? "Saving…" : "Save"}
                  showLabel
                  tone="accent"
                  theme={theme}
                  disabled={saving || !dirty}
                  onPress={() => save(false)}
                />
              ) : null}
            </>
          )}
        </View>
      )}
      {confirmBar}
      {open === null ? null : (
        <View style={styles.notices}>
          {REWRITTEN.has(open.path) ? (
            <Banner
              theme={theme}
              tone="info"
              text={
                open.path === "AGENTS.md"
                  ? "Rendered automatically from tools/charter.md. Edit tools/charter.md to keep customizations across updates."
                  : "Updated plugin charter for comparison with your customized tools/charter.md. Click Done on the banner once reviewed."
              }
            />
          ) : null}
          {changedOnDisk && dirty ? (
            <Banner
              theme={theme}
              tone="warning"
              text="This file changed on disk while you were editing it."
              action={{ label: "Load theirs", icon: "RefreshCw", onPress: () => load(open.path) }}
            />
          ) : null}
          {error === null ? null : (
            <Banner
              theme={theme}
              tone="danger"
              text={error.text}
              {...(error.conflict ? { action: { label: "Overwrite", icon: "Save", onPress: () => save(true) } } : {})}
            />
          )}
        </View>
      )}
      {editorBody}
    </View>
  );

  return (
    <View style={styles.root}>
      <View style={styles.jumpBar}>
        {QUICK_JUMP_FILES.map((filePath) => {
          const active = open?.path === filePath;
          return (
            <Pressable
              key={filePath}
              accessibilityRole="button"
              style={[styles.jumpChip, active ? styles.jumpChipActive : null]}
              onPress={() => guarded(`open ${filePath}`, () => load(filePath))}
            >
              <Text style={[styles.jumpText, active ? styles.jumpTextActive : null]}>{filePath}</Text>
            </Pressable>
          );
        })}
      </View>
      <View style={styles.split}>
        {compact ? (open === null && loadingPath === null ? listPane : editorPaneView) : (
          <>
            {listPane}
            {editorPaneView}
          </>
        )}
      </View>
    </View>
  );
}
