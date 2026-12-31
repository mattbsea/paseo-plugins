import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Modal, useToast } from "@getpaseo/plugin/client/react-native";
import { AgentChat } from "@getpaseo/plugin/client/ui";
import { useMemo, useRef, useState } from "react";
import { Platform, Text, TextInput, View } from "react-native";

import { compactChief, restartChief, type AgentSummary } from "../shared/chief";
import { useChiefSender } from "./chief-send";
import { ContextMeter } from "./context-meter";
import { errorText } from "./format";
import { useKeyboardOverlap } from "./keyboard";
import { isSendKey, type WebKeyPressEvent } from "./keys";
import { fontSizes, lineHeightFor } from "./type-scale";
import { IconButton } from "./ui";
import { useAgentTimeline } from "./use-timeline";

const hostHasAgentChat = typeof AgentChat === "function" || typeof AgentChat === "object";

export function ChiefChatPane({
  chief,
  setupNeeded,
  theme,
  compact,
  onChanged,
  onOpenInPaseo,
}: {
  chief: AgentSummary;
  setupNeeded: boolean;
  theme: PluginTheme;
  compact: boolean;
  onChanged: () => void;
  onOpenInPaseo: (() => void) | null;
}) {
  const { sending, send, command } = useChiefSender(chief.id);
  const compactNow = useRpc(compactChief);
  const restartNow = useRpc(restartChief);
  const toast = useToast();
  const timeline = useAgentTimeline(chief.id, `${chief.updatedAt}:${chief.pendingPermissions}`);
  const pane = useRef<View>(null);
  const keyboard = useKeyboardOverlap(pane);
  const fonts = fontSizes(theme);

  const [busy, setBusy] = useState(false);
  const [confirmRestart, setConfirmRestart] = useState(false);
  const [draft, setDraft] = useState("");

  const status = timeline.agent?.status ?? chief.status;
  const running = status === "running" || status === "initializing";
  const usage = timeline.agent?.lastUsage;

  const styles = useMemo(() => {
    const { colors } = theme;
    return {
      root: { flex: 1, minHeight: 0, paddingBottom: keyboard, backgroundColor: colors.surface0 },
      toolbar: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        gap: 6,
        padding: compact ? 8 : 10,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
        backgroundColor: colors.surface0,
      },
      rightGroup: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        marginLeft: "auto" as const,
      },
      chatBody: { flex: 1, minHeight: 0 },
      fallback: { flex: 1, padding: compact ? 12 : 18, gap: 12, justifyContent: "center" as const },
      fallbackTitle: { color: colors.foreground, fontSize: fonts.subtitle, fontWeight: "600" as const },
      fallbackText: { color: colors.foregroundMuted, fontSize: fonts.body, lineHeight: lineHeightFor(fonts.body) },
      fallbackInput: {
        color: colors.foreground,
        fontSize: fonts.body,
        minHeight: 88,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 8,
        paddingHorizontal: 10,
        paddingVertical: 8,
        backgroundColor: colors.surface1,
        textAlignVertical: "top" as const,
      },
      modalText: { color: colors.foreground, fontSize: fonts.content, lineHeight: lineHeightFor(fonts.content) },
      modalMuted: { color: colors.foregroundMuted, fontSize: fonts.body, lineHeight: lineHeightFor(fonts.body) },
      modalActions: { flexDirection: "row" as const, gap: 8, justifyContent: "flex-end" as const },
    };
  }, [theme, compact, keyboard, fonts]);

  function runLifecycle(action: () => Promise<unknown>, success: string): void {
    setBusy(true);
    action()
      .then(() => {
        toast.show(success, { variant: "success" });
        onChanged();
      })
      .catch((caught: unknown) => toast.error(errorText(caught)))
      .finally(() => setBusy(false));
  }

  function sendFallback(): void {
    const text = draft.trim();
    if (text === "" || sending) return;
    send(text, () => {
      setDraft("");
      toast.show("Sent to Chief of Staff.", { variant: "success" });
    });
  }

  return (
    <View ref={pane} style={styles.root}>
      <View style={styles.toolbar}>
        <IconButton
          icon="Compass"
          label="Check now"
          showLabel
          theme={theme}
          disabled={sending}
          onPress={() => command("check")}
        />
        {setupNeeded ? (
          <IconButton
            icon="Sparkles"
            label="Setup"
            showLabel
            tone="accent"
            theme={theme}
            disabled={sending}
            onPress={() => command("setup")}
          />
        ) : (
          <IconButton
            icon="Sparkles"
            label="Setup"
            showLabel={!compact}
            theme={theme}
            disabled={sending}
            onPress={() => command("setup")}
          />
        )}
        <IconButton
          icon="Sliders"
          label="Realign"
          showLabel={!compact}
          theme={theme}
          disabled={sending}
          onPress={() => command("realign")}
        />
        <IconButton
          icon="Layers"
          label="Offload"
          showLabel={!compact}
          theme={theme}
          disabled={sending}
          onPress={() => command("offload")}
        />
        <View style={styles.rightGroup}>
          <ContextMeter theme={theme} used={usage?.contextWindowUsedTokens} max={usage?.contextWindowMaxTokens} />
          <IconButton
            icon="Shrink"
            label="Compact"
            showLabel={!compact}
            theme={theme}
            disabled={busy || running}
            onPress={() => runLifecycle(() => compactNow({}), "Compacting Chief of Staff context.")}
          />
          <IconButton
            icon="RotateCcw"
            label="Restart"
            showLabel={!compact}
            theme={theme}
            disabled={busy || running}
            onPress={() => setConfirmRestart(true)}
          />
          {onOpenInPaseo === null ? null : (
            <IconButton
              icon="ExternalLink"
              label="Open in Paseo"
              theme={theme}
              onPress={onOpenInPaseo}
            />
          )}
        </View>
      </View>

      <View style={styles.chatBody}>
        {hostHasAgentChat ? (
          <AgentChat agentId={chief.id} />
        ) : (
          <View style={styles.fallback}>
            <Text style={styles.fallbackTitle}>Chief of Staff chat</Text>
            <Text style={styles.fallbackText}>
              This Paseo app does not provide an embedded chat view. Open the agent in Paseo for the full transcript,
              or send a message below.
            </Text>
            <TextInput
              value={draft}
              onChangeText={setDraft}
              placeholder="Message your Chief of Staff…"
              placeholderTextColor={theme.colors.foregroundMuted}
              multiline
              style={styles.fallbackInput}
              onKeyPress={
                Platform.OS === "web"
                  ? (event: WebKeyPressEvent) => {
                      if (!isSendKey(event.nativeEvent)) return;
                      event.preventDefault();
                      sendFallback();
                    }
                  : undefined
              }
            />
            <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
              <IconButton
                icon="Send"
                label={sending ? "Sending…" : "Send"}
                showLabel
                tone="accent"
                theme={theme}
                disabled={sending || draft.trim() === ""}
                onPress={sendFallback}
              />
              {onOpenInPaseo === null ? null : (
                <IconButton icon="ExternalLink" label="Open in Paseo" showLabel theme={theme} onPress={onOpenInPaseo} />
              )}
            </View>
          </View>
        )}
      </View>

      <Modal title="Restart Chief of Staff?" open={confirmRestart} onOpenChange={setConfirmRestart}>
        <Modal.Content>
          <Text style={styles.modalText}>
            A fresh Chief of Staff session starts with the same model and settings. This conversation is archived and
            stays readable in Paseo history.
          </Text>
          <Text style={styles.modalMuted}>
            All home files carry over: profile.md, delegation.md, board.json, log.md, and playbooks/. Because Paseo
            retires heartbeats attached to archived agents, the new session will ask about re-enabling any agreed
            heartbeat schedule.
          </Text>
          <View style={styles.modalActions}>
            <IconButton icon="X" label="Cancel" showLabel theme={theme} onPress={() => setConfirmRestart(false)} />
            <IconButton
              icon="RotateCcw"
              label="Restart"
              showLabel
              tone="danger"
              theme={theme}
              disabled={busy || running}
              onPress={() => {
                setConfirmRestart(false);
                runLifecycle(() => restartNow({}), "Chief of Staff is restarting.");
              }}
            />
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}
