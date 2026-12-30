/**
 * Shared TanStack Query hook for FirstMate Tasks so the sidebar item, the Tasks
 * screen, and Settings share one cache and one poll.
 */
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";

import { loadTasks, type TasksOverview } from "../../shared/tasks";

export const TASKS_QUERY_KEY = ["firstmate", "tasks"] as const;

let cachedTasks: TasksOverview | null = null;

export function useTasks(pollSeconds: number) {
  const load = useRpc(loadTasks);
  return useQuery({
    queryKey: TASKS_QUERY_KEY,
    queryFn: function () {
      return load({}).then((overview) => {
        cachedTasks = overview;
        return overview;
      });
    },
    refetchInterval: pollSeconds * 1000,
    ...(cachedTasks === null ? {} : { placeholderData: cachedTasks }),
  });
}
