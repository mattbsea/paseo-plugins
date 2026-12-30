/**
 * Settings › Plugins › FirstMate.
 *
 * Two stores behind one screen, split on which side reads the value: the
 * home, the first mate's id and the crew's model are the daemon's (its
 * handlers and the charter act on them), so they go through
 * `firstmate.config.*`; the refresh interval only draws the board, so it is a
 * host settings document the app reads itself.
 */
import { useRpc, useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/react-native";
import {
  SettingsAction,
  SettingsGroup,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { ScrollView, Text } from "react-native";

import { enableAgentTools, readConfig, releaseMate, writeConfig, type AgentSummary, type FirstmateConfig } from "../shared/fleet";
import { POLL_SECONDS, displaySettings } from "../shared/settings";
import { FLEET_QUERY_KEY, useFleet } from "./fleet";
import { agentStatusLabel, modelLabel } from "./format";
import { hostHasAgentChat } from "./host-chat";
import { useModeOptions, useModelOptions, withCurrent } from "./models";
import { OptionPicker, type PickerOption } from "./option-picker";
import { TASKS_QUERY_KEY, useTasks } from "./tasks/query";
import { errorText } from "./ui";
import { FONT_SIZE, lineHeightFor } from "./type-scale";

const CONFIG_QUERY_KEY = ["firstmate", "config"] as const;
const PROVIDER_DEFAULT = "";

export function SettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const read = useRpc(readConfig);
  const write = useRpc(writeConfig);
  const release = useRpc(releaseMate);
  const enable = useRpc(enableAgentTools);
  const toast = useToast();
  const queryClient = useQueryClient();
  const display = useSettings(displaySettings);
  const fleet = useFleet(display.status === "ready" ? display.values.pollSeconds : 5);

  const config = useQuery({ queryKey: CONFIG_QUERY_KEY, queryFn: () => read({}) });
  const current = config.data?.config ?? null;
  const [homeDraft, setHomeDraft] = useState<string | null>(null);
  const [tasksDraft, setTasksDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const models = useModelOptions();
  const crewModes = useModeOptions(current?.crewProvider ?? "");
  const crewModeOptions = useMemo(
    () => [{ label: "Provider default", value: PROVIDER_DEFAULT }, ...crewModes],
    [crewModes],
  );
  const crewModelOptions = useMemo(
    () => [
      { label: "Let the first mate choose", value: "", detail: "its own model, unless a task needs another" },
      ...withCurrent(models.options, current?.crewProvider ?? ""),
    ],
    [models.options, current],
  );

  const styles = useMemo(
    () => ({
      screen: { flex: 1, backgroundColor: theme.colors.surface0 },
      content: { padding: layout.compact ? 12 : 20, gap: 16 },
      note: { color: theme.colors.foregroundMuted, fontSize: FONT_SIZE.small, lineHeight: lineHeightFor(FONT_SIZE.small) },
      value: { color: theme.colors.foreground, fontSize: FONT_SIZE.body },
    }),
    [theme, layout.compact],
  );

  function refreshAll(): void {
    void queryClient.invalidateQueries({ queryKey: CONFIG_QUERY_KEY });
    void queryClient.invalidateQueries({ queryKey: FLEET_QUERY_KEY });
    void queryClient.invalidateQueries({ queryKey: TASKS_QUERY_KEY });
  }

  function apply(patch: Partial<FirstmateConfig>, message: string): void {
    setBusy(true);
    write(patch)
      .then((result) => {
        queryClient.setQueryData(CONFIG_QUERY_KEY, result);
        void queryClient.invalidateQueries({ queryKey: FLEET_QUERY_KEY });
        void queryClient.invalidateQueries({ queryKey: TASKS_QUERY_KEY });
        toast.show(message, { variant: "success" });
      })
      .catch((caught: unknown) => toast.error(errorText(caught)))
      .finally(() => setBusy(false));
  }

  const mate = fleet.data?.mate ?? null;
  const tools = fleet.data?.agentTools ?? null;

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content} automaticallyAdjustKeyboardInsets>
      <SettingsGroup title="The first mate">
        <SettingsSection title="Aboard">
          <SettingsRow
            label="First mate"
            hint={mate === null ? "None yet. Launch one from the FirstMate board." : `${modelLabel(mate)} · ${agentStatusLabel(mate)}`}
          >
            <Text style={styles.value} numberOfLines={1}>
              {mate === null ? "—" : (mate.title ?? mate.id)}
            </Text>
          </SettingsRow>
          <SettingsAction
            label="Release it"
            hint="Forgets which agent is the first mate, so another can be launched or adopted. The agent itself keeps running."
            actionLabel="Release"
            disabled={busy || current?.mateAgentId === ""}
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
          title="Home"
          info={
            <Text style={styles.note}>
              The directory the first mate runs in and the only one it writes to: its charter (AGENTS.md, rewritten on
              every launch), its standing orders (data/captain.md — yours to edit), the project registry and the
              backlog. It can only be moved while no first mate is aboard — release it first.
            </Text>
          }
        >
          {current === null ? null : (
            <SettingsInput
              key={current.home}
              label="Home directory"
              hint={`Empty means ${config.data?.resolvedHome ?? "the plugin's own directory"}.`}
              initialValue={current.home}
              placeholder={config.data?.resolvedHome ?? ""}
              onChangeText={setHomeDraft}
              disabled={busy || current.mateAgentId !== ""}
            />
          )}
          <SettingsAction
            label="Save the home"
            actionLabel="Save"
            disabled={
              busy || current?.mateAgentId !== "" || homeDraft === null || homeDraft.trim() === (current?.home ?? "")
            }
            onPress={() => {
              if (homeDraft === null) return;
              apply({ home: homeDraft.trim() }, "Home saved.");
              setHomeDraft(null);
            }}
          />
        </SettingsSection>
        <SettingsSection title="Repositories">
          <SettingsSwitch
            label="Use repository clones in repos/"
            hint="Off keeps the first mate on Paseo's project list, as today. On uses data/projects.md with one clone per repository in repos/, copies repo-files/<name>/ into new worktrees, and lands local-only branches under a lock with a backup bundle."
            value={current?.useRepoClones === true}
            disabled={busy || current === null}
            onValueChange={(value) =>
              apply(
                { useRepoClones: value },
                value ? "Using repository clones in repos/." : "Using Paseo's project list.",
              )
            }
          />
        </SettingsSection>
      </SettingsGroup>

      <SettingsGroup title="The crew">
        <SettingsSection
          title="Workers"
          info={
            <Text style={styles.note}>
              Written into the first mate's charter, so it gives every worker this model and mode unless you tell it
              otherwise for a task. A running first mate reads the change the next time it rereads its charter.
            </Text>
          }
        >
          <OptionPicker
            label="Model"
            title="The crew's model"
            value={current?.crewProvider ?? ""}
            options={crewModelOptions}
            searchPlaceholder={models.loading ? "Loading models…" : "Search models"}
            disabled={busy || current === null}
            onSelect={(value) => apply({ crewProvider: value, crewModeId: "" }, "The crew's model is saved.")}
            theme={theme}
            compact={layout.compact}
          />
          <SettingsSelect
            label="Mode"
            hint="The workers' permission mode. A mode that asks before each tool means the first mate answers a lot of permission requests."
            value={
              crewModeOptions.some((option) => option.value === current?.crewModeId)
                ? (current?.crewModeId ?? PROVIDER_DEFAULT)
                : PROVIDER_DEFAULT
            }
            options={crewModeOptions}
            disabled={busy || current === null || current.crewProvider === ""}
            onValueChange={(value) => apply({ crewModeId: value }, "The crew's mode is saved.")}
          />
        </SettingsSection>
      </SettingsGroup>

      {hostHasAgentChat ? (
        <TasksSettingsGroup
          theme={theme}
          compact={layout.compact}
          pollSeconds={display.status === "ready" ? display.values.pollSeconds : 5}
          current={current}
          resolvedTasks={config.data?.resolvedTasks}
          mate={mate}
          models={models}
          tasksDraft={tasksDraft}
          busy={busy}
          noteStyle={styles.note}
          onChangeDraft={setTasksDraft}
          onApply={apply}
          onError={(message) => toast.error(message)}
          onSave={(value) => {
            apply({ tasksDir: value }, "Tasks directory saved.");
            setTasksDraft(null);
          }}
        />
      ) : null}

      <SettingsGroup title="Paseo">
        <SettingsSection title="Agent tools">
          <SettingsAction
            label={tools === true ? "On" : tools === false ? "Off" : "Unknown"}
            hint="The first mate starts its workers and hears back from them through Paseo's agent tools (mcp.injectIntoAgents in the daemon's config). Only sessions started afterwards get them."
            actionLabel="Turn on"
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
        <SettingsSection title="Chat">
          <SettingsSwitch
            label="Use Paseo's composer"
            hint="Paseo's own chat and composer (mic and voice mode expected; not yet tried on iOS). Needs a Paseo that offers it; the plugin's chat stays otherwise."
            value={display.status === "ready" && display.values.usePaseoComposer}
            disabled={display.status !== "ready"}
            onValueChange={(value) => {
              if (display.status !== "ready") return;
              void display.save({ ...display.values, usePaseoComposer: value }, display.revision).then((ok) => {
                if (!ok) toast.error(display.saveError ?? "The setting was not saved.");
              });
            }}
          />
        </SettingsSection>
        <SettingsSection title="Board">
          <SettingsSelect
            label="Refresh every"
            value={String(display.status === "ready" ? display.values.pollSeconds : 5)}
            options={POLL_SECONDS.map((seconds) => ({ label: `${seconds} seconds`, value: String(seconds) }))}
            disabled={display.status !== "ready"}
            onValueChange={(value) => {
              if (display.status !== "ready") return;
              void display.save({ ...display.values, pollSeconds: Number(value) }, display.revision).then((ok) => {
                if (!ok) toast.error(display.saveError ?? "The interval was not saved.");
              });
            }}
          />
        </SettingsSection>
      </SettingsGroup>
    </ScrollView>
  );
}

function TasksSettingsGroup({
  theme,
  compact,
  pollSeconds,
  current,
  resolvedTasks,
  mate,
  models,
  tasksDraft,
  busy,
  noteStyle,
  onChangeDraft,
  onApply,
  onError,
  onSave,
}: {
  theme: PluginSurfaceProps["theme"];
  compact: boolean;
  pollSeconds: number;
  current: FirstmateConfig | null;
  resolvedTasks: string | undefined;
  mate: AgentSummary | null;
  models: { options: PickerOption[]; loading: boolean };
  tasksDraft: string | null;
  busy: boolean;
  noteStyle: { color: string; fontSize: number; lineHeight: number };
  onChangeDraft: (text: string) => void;
  onApply: (patch: Partial<FirstmateConfig>, message: string) => void;
  onError: (message: string) => void;
  onSave: (value: string) => void;
}) {
  const tasks = useTasks(pollSeconds);
  const [limitDraft, setLimitDraft] = useState<string | null>(null);
  const taskModelOptions = useMemo(
    () => [
      {
        label: "Same as the first mate",
        value: "",
        detail:
          "When the first mate runs on Cheapskate, each task launches directly on the model behind Cheapskate at that moment (no automatic fallback).",
      },
      ...withCurrent(
        models.options.filter((option) => !option.value.startsWith("cheapskate/")),
        current?.tasksProvider ?? "",
      ),
    ],
    [models.options, current?.tasksProvider],
  );
  const modeSelection =
    current?.tasksProvider && current.tasksProvider !== ""
      ? current.tasksProvider
      : mate !== null && mate.provider !== "cheapskate"
        ? mate.model
          ? `${mate.provider}/${mate.model}`
          : mate.provider
        : "";
  const rawTaskModes = useModeOptions(modeSelection);
  const taskModeOptions = useMemo(() => {
    const base = [{ label: "Same as the first mate", value: "" }, ...rawTaskModes];
    const saved = current?.tasksModeId ?? "";
    if (saved !== "" && !base.some((option) => option.value === saved)) {
      return [...base, { label: `${saved} (not offered)`, value: saved }];
    }
    return base;
  }, [rawTaskModes, current?.tasksModeId]);

  if (tasks.data?.supported === false) return null;

  const currentLimit = current?.tasksLimit ?? 3;
  const limitChanged = limitDraft !== null && limitDraft.trim() !== String(currentLimit);

  function saveLimit(): void {
    if (limitDraft === null) return;
    const raw = limitDraft.trim();
    const parsed = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isInteger(parsed) || parsed < 1) {
      onError("Tasks working at once must be a whole number of 1 or more.");
      return;
    }
    onApply({ tasksLimit: parsed }, "Tasks limit saved.");
    setLimitDraft(null);
  }

  return (
    <SettingsGroup title="Tasks">
      <SettingsSection
        title="Defaults"
        info={
          <Text style={noteStyle}>
            Applies to each task agent and the workers it starts when launched or restarted afterwards; running agents
            are left alone.
          </Text>
        }
      >
        {current === null ? null : (
          <SettingsInput
            key={`limit:${currentLimit}`}
            label="Tasks working at once"
            hint="Whole number (1 or more). Lowering it stops nothing; extra tasks wait in the queue."
            initialValue={String(currentLimit)}
            placeholder="3"
            onChangeText={setLimitDraft}
            disabled={busy}
          />
        )}
        <SettingsAction
          label="Save the limit"
          actionLabel="Save"
          disabled={busy || current === null || !limitChanged}
          onPress={saveLimit}
        />
        <OptionPicker
          label="Default model for tasks"
          hint='When "Same as the first mate" is selected and the first mate runs on Cheapskate, each task launches directly on the model behind Cheapskate at that moment (no automatic fallback).'
          title="Default model for tasks"
          value={current?.tasksProvider ?? ""}
          options={taskModelOptions}
          searchPlaceholder={models.loading ? "Loading models…" : "Search models"}
          disabled={busy || current === null}
          onSelect={(value) => onApply({ tasksProvider: value, tasksModeId: "" }, "Default task model saved.")}
          theme={theme}
          compact={compact}
        />
        <SettingsSelect
          label="Permission level for tasks"
          hint="Refused on save and at launch if the chosen provider does not offer it; never falls back to another level."
          value={current?.tasksModeId ?? ""}
          options={taskModeOptions}
          disabled={busy || current === null}
          onValueChange={(value) => onApply({ tasksModeId: value }, "Task permission level saved.")}
        />
      </SettingsSection>
      <SettingsSection
        title="Folder"
        info={
          <Text style={noteStyle}>
            Where task channels and folders live. Kept beside the first mate's home by default so tasks never inherit
            its AGENTS.md.
          </Text>
        }
      >
        {current === null ? null : (
          <SettingsInput
            key={current.tasksDir}
            label="Tasks directory"
            hint={`Empty means ${resolvedTasks ?? "tasks/ beside the first mate's home"}.`}
            initialValue={current.tasksDir}
            placeholder={resolvedTasks ?? ""}
            onChangeText={onChangeDraft}
            disabled={busy}
          />
        )}
        <SettingsAction
          label="Save the tasks directory"
          actionLabel="Save"
          disabled={busy || tasksDraft === null || tasksDraft.trim() === (current?.tasksDir ?? "")}
          onPress={() => {
            if (tasksDraft === null) return;
            onSave(tasksDraft.trim());
          }}
        />
      </SettingsSection>
    </SettingsGroup>
  );
}
