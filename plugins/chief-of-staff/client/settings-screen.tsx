import { useRpc, useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/react-native";
import {
  SettingsAction,
  SettingsGroup,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
} from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { ScrollView, Text } from "react-native";

import { enableAgentTools, readConfig, releaseChief, writeConfig, type ChiefConfig } from "../shared/chief";
import { POLL_SECONDS_OPTIONS, displaySettings } from "../shared/settings";
import { agentStatusLabel, errorText, modelLabel } from "./format";
import { useModeOptions, useModelOptions, withCurrent } from "./models";
import { OptionPicker } from "./option-picker";
import { CHIEF_STATE_QUERY_KEY, useChiefState } from "./screen";
import { fontSizes, lineHeightFor } from "./type-scale";

const CONFIG_QUERY_KEY = ["chief-of-staff", "config"] as const;
const PROVIDER_DEFAULT = "";

export function SettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const read = useRpc(readConfig);
  const write = useRpc(writeConfig);
  const release = useRpc(releaseChief);
  const enable = useRpc(enableAgentTools);
  const toast = useToast();
  const queryClient = useQueryClient();
  const display = useSettings(displaySettings);
  const state = useChiefState(display.status === "ready" ? display.values.pollSeconds : 4);
  const fonts = fontSizes(theme);

  const config = useQuery({ queryKey: CONFIG_QUERY_KEY, queryFn: () => read({}) });
  const current = config.data?.config ?? null;
  const [homeDraft, setHomeDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const models = useModelOptions();
  const workerModes = useModeOptions(current?.workerProvider ?? "");
  const workerModeOptions = useMemo(
    () => [{ label: "Provider default", value: PROVIDER_DEFAULT }, ...workerModes],
    [workerModes],
  );
  const workerModelOptions = useMemo(
    () => [
      {
        label: "Let the Chief of Staff choose",
        value: "",
        detail: "its own model, unless a task or watch specifies another",
      },
      ...withCurrent(models.options, current?.workerProvider ?? ""),
    ],
    [models.options, current?.workerProvider],
  );

  const styles = useMemo(
    () => ({
      screen: { flex: 1, backgroundColor: theme.colors.surface0 },
      content: { padding: layout.compact ? 12 : 20, gap: 16 },
      note: { color: theme.colors.foregroundMuted, fontSize: fonts.small, lineHeight: lineHeightFor(fonts.small) },
      value: { color: theme.colors.foreground, fontSize: fonts.body },
    }),
    [theme, layout.compact, fonts],
  );

  function refreshAll(): void {
    void queryClient.invalidateQueries({ queryKey: CONFIG_QUERY_KEY });
    void queryClient.invalidateQueries({ queryKey: CHIEF_STATE_QUERY_KEY });
  }

  function apply(patch: Partial<ChiefConfig>, message: string): void {
    setBusy(true);
    write(patch)
      .then((result) => {
        queryClient.setQueryData(CONFIG_QUERY_KEY, result);
        void queryClient.invalidateQueries({ queryKey: CHIEF_STATE_QUERY_KEY });
        toast.show(message, { variant: "success" });
      })
      .catch((caught: unknown) => toast.error(errorText(caught)))
      .finally(() => setBusy(false));
  }

  const chief = state.data?.chief ?? null;
  const tools = state.data?.agentTools ?? null;

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content} automaticallyAdjustKeyboardInsets>
      <SettingsGroup title="Chief of Staff">
        <SettingsSection title="Session">
          <SettingsRow
            label="Active agent"
            hint={
              chief === null
                ? "None yet. Launch one from the Chief of Staff screen."
                : `${modelLabel(chief)} · ${agentStatusLabel(chief)}`
            }
          >
            <Text style={styles.value} numberOfLines={1}>
              {chief === null ? "—" : (chief.title ?? chief.id)}
            </Text>
          </SettingsRow>
          <SettingsAction
            label="Release Chief of Staff"
            hint="Unbinds this agent so another can be launched or adopted. The agent itself keeps running."
            actionLabel="Release"
            disabled={busy || current === null || current.chiefAgentId === ""}
            onPress={() => {
              setBusy(true);
              release({})
                .then(() => {
                  refreshAll();
                  toast.show("Released. The agent is still running.", { variant: "success" });
                })
                .catch((caught: unknown) => toast.error(errorText(caught)))
                .finally(() => setBusy(false));
            }}
          />
        </SettingsSection>

        <SettingsSection
          title="Home folder"
          info={
            <Text style={styles.note}>
              Private folder holding profile.md, delegation.md, board.json, log.md, playbooks/, watches/, and tools/. Release
              the active Chief of Staff before moving it.
            </Text>
          }
        >
          {current === null ? null : (
            <SettingsInput
              key={current.home}
              label="Home directory"
              hint={`Empty means ${config.data?.resolvedHome ?? "the plugin data directory"}.`}
              initialValue={current.home}
              placeholder={config.data?.resolvedHome ?? ""}
              onChangeText={setHomeDraft}
              disabled={busy || current.chiefAgentId !== ""}
            />
          )}
          <SettingsAction
            label="Save home directory"
            actionLabel="Save"
            disabled={
              busy ||
              current === null ||
              current.chiefAgentId !== "" ||
              homeDraft === null ||
              homeDraft.trim() === current.home
            }
            onPress={() => {
              if (homeDraft === null) return;
              apply({ home: homeDraft.trim() }, "Home directory saved.");
              setHomeDraft(null);
            }}
          />
        </SettingsSection>
      </SettingsGroup>

      <SettingsGroup title="Workers">
        <SettingsSection
          title="Workers"
          info={
            <Text style={styles.note}>
              Used for watch agents, and written into AGENTS.md so the Chief of Staff gives delegated workers this model
              and mode unless you ask otherwise for a task. A running Chief of Staff reads the change the next time it
              rereads AGENTS.md.
            </Text>
          }
        >
          <OptionPicker
            label="Model"
            title="The workers' model"
            value={current?.workerProvider ?? ""}
            options={workerModelOptions}
            searchPlaceholder={models.loading ? "Loading models…" : "Search models"}
            disabled={busy || current === null}
            onSelect={(value) => apply({ workerProvider: value, workerModeId: "" }, "The workers' model is saved.")}
            theme={theme}
            compact={layout.compact}
          />
          <SettingsSelect
            label="Mode"
            hint="The workers' permission mode. A mode that asks before each tool means more permission requests to answer."
            value={
              workerModeOptions.some((option) => option.value === current?.workerModeId)
                ? (current?.workerModeId ?? PROVIDER_DEFAULT)
                : PROVIDER_DEFAULT
            }
            options={workerModeOptions}
            disabled={busy || current === null || current.workerProvider === ""}
            onValueChange={(value) => apply({ workerModeId: value }, "The workers' mode is saved.")}
          />
        </SettingsSection>
      </SettingsGroup>

      <SettingsGroup title="Paseo">
        <SettingsSection title="Agent tools">
          <SettingsAction
            label={tools === true ? "On" : tools === false ? "Off" : "Unknown"}
            hint="Controls mcp.injectIntoAgents in the daemon config so the Chief of Staff can inspect and message other agents and schedule heartbeats."
            actionLabel="Enable"
            disabled={busy || tools === true}
            onPress={() => {
              setBusy(true);
              enable({})
                .then(() => {
                  refreshAll();
                  toast.show("Agent tools are on.", { variant: "success" });
                })
                .catch((caught: unknown) => toast.error(errorText(caught)))
                .finally(() => setBusy(false));
            }}
          />
        </SettingsSection>
      </SettingsGroup>

      <SettingsGroup title="Display">
        <SettingsSection title="Decision Inbox">
          <SettingsSelect
            label="Poll interval"
            value={String(display.status === "ready" ? display.values.pollSeconds : 4)}
            options={POLL_SECONDS_OPTIONS.map((seconds) => ({ label: `${seconds} seconds`, value: String(seconds) }))}
            disabled={display.status !== "ready"}
            onValueChange={(value) => {
              if (display.status !== "ready") return;
              void display.save({ ...display.values, pollSeconds: Number(value) }, display.revision).then((ok) => {
                if (!ok) toast.error(display.saveError ?? "Could not save poll interval.");
              });
            }}
          />
          <SettingsSelect
            label="Default decision sort"
            value={display.status === "ready" ? display.values.defaultSort : "importance"}
            options={[
              { label: "Importance (priority, then >24h)", value: "importance" },
              { label: "Recent (newest first)", value: "recent" },
            ]}
            disabled={display.status !== "ready"}
            onValueChange={(value) => {
              if (display.status !== "ready") return;
              const sort = value === "recent" ? "recent" : "importance";
              void display.save({ ...display.values, defaultSort: sort }, display.revision).then((ok) => {
                if (!ok) toast.error(display.saveError ?? "Could not save default sort.");
              });
            }}
          />
          <SettingsAction
            label="Split pane width"
            hint={`Currently ${Math.round((display.status === "ready" ? display.values.splitShare : 0.42) * 100)}% chat.`}
            actionLabel="Reset (42%)"
            disabled={display.status !== "ready" || display.values.splitShare === 0.42}
            onPress={() => {
              if (display.status !== "ready") return;
              void display.save({ ...display.values, splitShare: 0.42 }, display.revision).then((ok) => {
                if (!ok) toast.error(display.saveError ?? "Could not reset split width.");
                else toast.show("Split width reset to 42%.", { variant: "success" });
              });
            }}
          />
        </SettingsSection>
      </SettingsGroup>
    </ScrollView>
  );
}
