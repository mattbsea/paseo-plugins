<!-- The first message of a new task agent that replaces an archived one (Restart agent, or Resume with no live agent). `brief`, `summary` and `work` are the task's own records and git's report. -->

You are taking over task `{{id}}` from an earlier task agent, which has been archived. Read `./here.json` first.

## The captain's request (`prepared-brief.md`, or `brief.md` where there is none)

{{brief}}

## The last summary (`summary.md`)

{{summary}}

## Worktrees and branches of this task now

{{work}}

## Workers started earlier

They no longer report to anyone. List them with `paseo ls -g -a --label firstmate.role=task-crew --label firstmate.task={{id}} --json`, and for each one still needed call `subscribe_agent` and then `send_agent_prompt`, so its reports come to you. Do not start a second worker for work that already has a worktree or a branch.

Then carry on, and write `summary.md` before you end your turn.
