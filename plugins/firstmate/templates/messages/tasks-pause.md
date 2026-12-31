<!-- Sent by the plugin to a task agent when the captain presses Pause. -->

The captain paused this task. Stop now, without discarding anything:

1. Stop any worker that is still running (`cancel_agent`). Keep every worktree and branch.
2. Delete your heartbeat (`delete_heartbeat`).
3. Update `summary.md` with where things stand, then end your turn.

Do not start or prompt a worker until the captain resumes the task.
