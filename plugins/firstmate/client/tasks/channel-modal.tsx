/**
 * Channel creation, rename/edit, and archive/unarchive modals following the
 * `4-new-channel` mockup. Every mutation goes to `fm-tasks` via plugin RPC.
 */
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, TextInput, useToast } from "@getpaseo/plugin/client/react-native";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";

import {
  createChannel,
  editChannel,
  renameChannel,
  setChannelArchived,
  type Channel,
} from "../../shared/tasks";
import { FONT_SIZE, lineHeightFor } from "../type-scale";
import { Banner, IconButton, errorText } from "../ui";
import { GENERAL_CHANNEL_SLUG, previewChannelSlug } from "./format";
import { CHANNEL_ICON_OPTIONS, channelBadgeColors, channelLucideName } from "./icons";

export function ChannelBadge({
  theme,
  icon,
  size = 22,
  iconSize = 13,
  radius = 6,
}: {
  theme: PluginTheme;
  icon: string;
  size?: number;
  iconSize?: number;
  radius?: number;
}) {
  const { background, color } = channelBadgeColors(theme, icon);
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: radius,
        backgroundColor: background,
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      }}
    >
      <Icon name={channelLucideName(icon)} size={iconSize} color={color} />
    </View>
  );
}

function IconGrid({
  theme,
  selected,
  onSelect,
}: {
  theme: PluginTheme;
  selected: string;
  onSelect: (id: string) => void;
}) {
  const colors = theme.colors;
  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        gap: 8,
        padding: 10,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface0,
      }}
    >
      {CHANNEL_ICON_OPTIONS.map((option) => {
        const active = option.id === selected.toLowerCase();
        return (
          <Pressable
            key={option.id}
            accessibilityRole="button"
            accessibilityLabel={`Icon ${option.label}`}
            accessibilityState={{ selected: active }}
            onPress={() => onSelect(option.id)}
            style={{
              width: 40,
              height: 40,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: active ? colors.accent : "transparent",
              backgroundColor: active ? colors.surface2 : "transparent",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <ChannelBadge theme={theme} icon={option.id} size={28} iconSize={16} radius={8} />
          </Pressable>
        );
      })}
    </View>
  );
}

export function NewChannelModal({
  theme,
  open,
  onOpenChange,
  onCreated,
}: {
  theme: PluginTheme;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (channel: Channel) => void;
}) {
  const create = useRpc(createChannel);
  const toast = useToast();
  const [name, setName] = useState("");
  const [icon, setIcon] = useState("hash");
  const [purpose, setPurpose] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setName("");
    setIcon("hash");
    setPurpose("");
    setPickerOpen(false);
    setBusy(false);
    setError(null);
  }, [open]);

  const slug = previewChannelSlug(name);
  const canCreate = !busy && name.trim() !== "" && slug !== "";

  const styles = useMemo(
    () => ({
      actions: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      iconSection: { alignItems: "center" as const, gap: 8, paddingVertical: 4 },
      field: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        borderRadius: 12,
        paddingHorizontal: 12,
        paddingVertical: 10,
        gap: 4,
      },
      label: { color: theme.colors.foregroundMuted, fontSize: FONT_SIZE.caption },
      input: {
        color: theme.colors.foreground,
        fontSize: FONT_SIZE.body,
        padding: 0,
      },
      multiline: {
        color: theme.colors.foreground,
        fontSize: FONT_SIZE.body,
        minHeight: 72,
        textAlignVertical: "top" as const,
        padding: 0,
      },
      note: {
        color: theme.colors.foregroundMuted,
        fontSize: FONT_SIZE.caption,
        lineHeight: lineHeightFor(FONT_SIZE.caption),
      },
    }),
    [theme],
  );

  function submit(): void {
    if (!canCreate) return;
    setBusy(true);
    setError(null);
    create({ name: name.trim(), icon, purpose: purpose.trim() })
      .then(({ channel }) => {
        toast.show(`Created #${channel.name}`, { variant: "success" });
        onOpenChange(false);
        onCreated(channel);
      })
      .catch((caught: unknown) => setError(errorText(caught)))
      .finally(() => setBusy(false));
  }

  return (
    <Modal title="New channel" open={open} onOpenChange={onOpenChange}>
      <Modal.Content contentContainerStyle={{ padding: 18, gap: 14 }}>
        <View style={styles.actions}>
          <IconButton icon="X" label="Cancel" showLabel theme={theme} disabled={busy} onPress={() => onOpenChange(false)} />
          <IconButton
            icon="Plus"
            label={busy ? "Creating…" : "Create"}
            showLabel
            tone="accent"
            theme={theme}
            disabled={!canCreate}
            onPress={submit}
          />
        </View>
        {error === null ? null : <Banner theme={theme} tone="danger" text={error} />}
        <View style={styles.iconSection}>
          <ChannelBadge theme={theme} icon={icon} size={64} iconSize={30} radius={18} />
          <IconButton
            icon="Sparkles"
            label={pickerOpen ? "Hide icons" : "Change icon"}
            showLabel
            theme={theme}
            disabled={busy}
            onPress={() => setPickerOpen((current) => !current)}
          />
        </View>
        {pickerOpen ? (
          <IconGrid
            theme={theme}
            selected={icon}
            onSelect={(next) => {
              setIcon(next);
              setPickerOpen(false);
            }}
          />
        ) : null}
        <View style={styles.field}>
          <Text style={styles.label}>Name</Text>
          <TextInput
            value={name}
            onChangeText={setName}
            placeholder="Spring trip"
            placeholderTextColor={theme.colors.foregroundMuted}
            accessibilityLabel="Channel name"
            maxLength={100}
            style={styles.input}
          />
        </View>
        <View style={styles.field}>
          <Text style={styles.label}>Purpose</Text>
          <TextInput
            value={purpose}
            onChangeText={setPurpose}
            placeholder="What tasks in this channel share."
            placeholderTextColor={theme.colors.foregroundMuted}
            accessibilityLabel="Channel purpose"
            multiline
            style={styles.multiline}
          />
        </View>
        <Text style={styles.note}>
          Every task in this channel reads the purpose. Folder: tasks/{slug || "…"}/
        </Text>
      </Modal.Content>
    </Modal>
  );
}

export function EditChannelModal({
  theme,
  channel,
  open,
  onOpenChange,
  onUpdated,
}: {
  theme: PluginTheme;
  channel: Channel | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onUpdated: (channel: Channel) => void;
}) {
  const rename = useRpc(renameChannel);
  const edit = useRpc(editChannel);
  const setArchived = useRpc(setChannelArchived);
  const toast = useToast();
  const [name, setName] = useState("");
  const [icon, setIcon] = useState("hash");
  const [purpose, setPurpose] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || channel === null) return;
    setName(channel.name);
    setIcon(channel.icon || "hash");
    setPurpose(channel.purpose);
    setPickerOpen(false);
    setBusy(false);
    setError(null);
  }, [open, channel]);

  const isGeneral = channel?.slug === GENERAL_CHANNEL_SLUG;
  const nameChanged = channel !== null && !isGeneral && name.trim() !== channel.name;
  const metaChanged = channel !== null && (icon !== (channel.icon || "hash") || purpose.trim() !== channel.purpose.trim());
  const canSave = channel !== null && !busy && name.trim() !== "" && (nameChanged || metaChanged);

  const styles = useMemo(
    () => ({
      actions: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      iconSection: { alignItems: "center" as const, gap: 8, paddingVertical: 4 },
      field: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        borderRadius: 12,
        paddingHorizontal: 12,
        paddingVertical: 10,
        gap: 4,
      },
      label: { color: theme.colors.foregroundMuted, fontSize: FONT_SIZE.caption },
      input: { color: theme.colors.foreground, fontSize: FONT_SIZE.body, padding: 0 },
      multiline: {
        color: theme.colors.foreground,
        fontSize: FONT_SIZE.body,
        minHeight: 72,
        textAlignVertical: "top" as const,
        padding: 0,
      },
      note: {
        color: theme.colors.foregroundMuted,
        fontSize: FONT_SIZE.caption,
        lineHeight: lineHeightFor(FONT_SIZE.caption),
      },
      footer: {
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
        paddingTop: 12,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 10,
        flexWrap: "wrap" as const,
      },
    }),
    [theme],
  );

  if (channel === null) return null;
  const current = channel;

  async function save(): Promise<void> {
    if (!canSave) return;
    setBusy(true);
    setError(null);
    try {
      let latest = current;
      if (nameChanged) {
        const res = await rename({ slug: current.slug, name: name.trim() });
        latest = res.channel;
      }
      if (metaChanged) {
        const res = await edit({
          slug: current.slug,
          ...(icon !== (current.icon || "hash") ? { icon } : {}),
          ...(purpose.trim() !== current.purpose.trim() ? { purpose: purpose.trim() } : {}),
        });
        latest = res.channel;
      }
      toast.show(`Saved #${latest.name}`, { variant: "success" });
      onOpenChange(false);
      onUpdated(latest);
    } catch (caught: unknown) {
      setError(errorText(caught));
    } finally {
      setBusy(false);
    }
  }

  function toggleArchive(): void {
    const nextArchived = !current.archived;
    setBusy(true);
    setError(null);
    setArchived({ slug: current.slug, archived: nextArchived })
      .then(({ channel: updated }) => {
        toast.show(nextArchived ? `Archived #${updated.name}` : `Unarchived #${updated.name}`, { variant: "success" });
        onOpenChange(false);
        onUpdated(updated);
      })
      .catch((caught: unknown) => setError(errorText(caught)))
      .finally(() => setBusy(false));
  }

  return (
    <Modal title={isGeneral ? "Channel: General" : `Edit ${current.name}`} open={open} onOpenChange={onOpenChange}>
      <Modal.Content contentContainerStyle={{ padding: 18, gap: 14 }}>
        <View style={styles.actions}>
          <IconButton icon="X" label="Cancel" showLabel theme={theme} disabled={busy} onPress={() => onOpenChange(false)} />
          <IconButton
            icon="Save"
            label={busy ? "Saving…" : "Save"}
            showLabel
            tone="accent"
            theme={theme}
            disabled={!canSave}
            onPress={() => void save()}
          />
        </View>
        {error === null ? null : <Banner theme={theme} tone="danger" text={error} />}
        <View style={styles.iconSection}>
          <ChannelBadge theme={theme} icon={icon} size={64} iconSize={30} radius={18} />
          <IconButton
            icon="Sparkles"
            label={pickerOpen ? "Hide icons" : "Change icon"}
            showLabel
            theme={theme}
            disabled={busy}
            onPress={() => setPickerOpen((state) => !state)}
          />
        </View>
        {pickerOpen ? (
          <IconGrid
            theme={theme}
            selected={icon}
            onSelect={(next) => {
              setIcon(next);
              setPickerOpen(false);
            }}
          />
        ) : null}
        <View style={styles.field}>
          <Text style={styles.label}>Name</Text>
          <TextInput
            value={name}
            onChangeText={setName}
            editable={!isGeneral}
            accessibilityLabel="Channel name"
            maxLength={100}
            style={[styles.input, isGeneral ? { opacity: 0.6 } : null]}
          />
        </View>
        <View style={styles.field}>
          <Text style={styles.label}>Purpose</Text>
          <TextInput
            value={purpose}
            onChangeText={setPurpose}
            placeholder="What tasks in this channel share."
            placeholderTextColor={theme.colors.foregroundMuted}
            accessibilityLabel="Channel purpose"
            multiline
            style={styles.multiline}
          />
        </View>
        <Text style={styles.note}>
          {isGeneral
            ? `General cannot be renamed or archived. Folder: tasks/${current.slug}/`
            : `Renaming changes only the display name. Folder stays: tasks/${current.slug}/`}
        </Text>
        {isGeneral ? null : (
          <View style={styles.footer}>
            <Text style={styles.note}>
              {current.archived
                ? "Hidden from the main list. Bring it back to show its tasks."
                : "Archive hides this channel once no task in it is open."}
            </Text>
            <IconButton
              icon={current.archived ? "ArchiveRestore" : "Archive"}
              label={current.archived ? "Unarchive" : "Archive"}
              showLabel
              theme={theme}
              disabled={busy}
              onPress={toggleArchive}
            />
          </View>
        )}
      </Modal.Content>
    </Modal>
  );
}
