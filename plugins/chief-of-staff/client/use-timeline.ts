import { usePaseo } from "@getpaseo/plugin/client";
import { useEffect, useRef, useState } from "react";

type PaseoClient = ReturnType<typeof usePaseo>;
export type TimelinePage = Awaited<
  ReturnType<ReturnType<PaseoClient["agents"]["ref"]>["timeline"]["refetch"]>
>;

const QUIET_MS = 300;
const CEILING_MS = 1500;

export interface AgentTimelineState {
  agent: TimelinePage["agent"];
  loading: boolean;
}

/**
 * Tracks the live agent snapshot (status and context window token usage) from
 * the daemon timeline subscription so the toolbar meter stays fresh.
 */
export function useAgentTimeline(agentId: string | null, revision = ""): AgentTimelineState {
  const paseo = usePaseo();
  const reread = useRef<() => void>(() => {});
  const [agent, setAgent] = useState<TimelinePage["agent"]>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (agentId === null) {
      setAgent(null);
      setLoading(false);
      return;
    }
    const timeline = paseo.agents.ref(agentId).timeline;
    let alive = true;
    let inFlight = false;
    let queued = false;
    let quiet: ReturnType<typeof setTimeout> | undefined;
    let ceiling: ReturnType<typeof setTimeout> | undefined;
    setLoading(true);

    function clearTimers(): void {
      clearTimeout(quiet);
      clearTimeout(ceiling);
      quiet = undefined;
      ceiling = undefined;
    }

    async function load(): Promise<void> {
      if (inFlight) {
        queued = true;
        return;
      }
      inFlight = true;
      try {
        const page = await timeline.refetch({ direction: "tail", limit: 30, projection: "projected" });
        if (!alive) return;
        if (page.agent !== null) setAgent(page.agent);
      } catch {
        // Toolbar falls back to the polled AgentSummary.
      } finally {
        inFlight = false;
        if (alive) {
          setLoading(false);
          if (queued) {
            queued = false;
            void load();
          }
        }
      }
    }

    function refresh(): void {
      clearTimers();
      void load();
    }

    function schedule(): void {
      clearTimeout(quiet);
      quiet = setTimeout(refresh, QUIET_MS);
      if (ceiling === undefined) ceiling = setTimeout(refresh, CEILING_MS);
    }

    reread.current = schedule;
    void load();
    const unsubscribe = timeline.subscribe(schedule);
    return () => {
      alive = false;
      clearTimers();
      unsubscribe();
    };
  }, [paseo, agentId]);

  useEffect(() => {
    if (revision !== "") reread.current();
  }, [revision]);

  return { agent, loading };
}
