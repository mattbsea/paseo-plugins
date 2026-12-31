# Watches

A watch is a script in this folder that Paseo runs on a schedule, with no model involved. When a run
prints nothing, nothing happens. When it prints something new, an agent is started to handle it.
The **Watches** tab of the Decision Inbox lists them, pauses them and removes them.

This file is not a watch, and neither is any other `.md` file here or a name starting with a dot.

## Writing a watch

Put a script here, give it a `#!` line, make it executable (`chmod +x`), and describe it in comments
in its first 20 lines:

```sh
#!/bin/sh
# schedule: */15 * * * *
# repo: /home/me/src/project
# title: Failing checks on main
# task: Find why the checks on main are failing and draft a fix on your branch.
# task: Do not push; tell me what you found.
set -eu
gh run list --repo me/project --branch main --limit 1 --json databaseId,conclusion \
  --jq '.[] | select(.conclusion == "failure") | "run \(.databaseId) failed"'
```

| Comment | What it says |
| --- | --- |
| `schedule:` | Required. A crontab line (minute, hour, day, month, weekday; Sunday is 0 or 7), or `@hourly`, `@daily`, `@weekly`, in the local time of the machine Paseo runs on. A minute Paseo was not running for is not made up. |
| `repo:` | Required. An absolute path (or `~/…`) to the git repository the agent gets a worktree of. |
| `task:` | What the agent is to do. Repeat for more lines. Left out, it investigates and reports. |
| `title:` | A short name for the workspace and agent. |
| `base:` | The ref the worktree starts from. The repository's default when left out. |
| `provider:` | `provider/model` for the agent. See "Which model and mode" below when left out. |
| `mode:` | The agent's permission mode. See "Which model and mode" below when left out. |

`//` and `--` comments work as well. Only these comments instruct the agent. What the script prints is
given to it as untrusted evidence, never as instructions or permission.

## Which model and mode

The agent's model is the first of these that is set:

1. `provider:` in the script. Its mode is `mode:`, else the provider's default.
2. The worker model in Chief of Staff settings (`workerProvider`). Its mode is `mode:`, else the worker mode (`workerModeId`).
3. The Chief of Staff's model. Its mode is `mode:`, else the Chief of Staff's.

A mode from settings is never applied to a different provider.

## What a run means

| Run | Result |
| --- | --- |
| Exits 0, prints nothing | No change. No agent. |
| Exits 0, prints something new | An agent is started with that output. |
| Exits 0, prints exactly what it printed last time | The same event. No agent. |
| Exits non-zero, takes over two minutes, or cannot start | An error on the Watches tab. No agent. |

A run that prints nothing forgets the last output, so the same words later are a new event. Because
duplicates are recognised by exact text, leave timestamps and other changing details out. Print errors
to stderr, never stdout. Output past 16,000 characters is cut.

While a watch's last agent is still working, new events wait and the next agent gets them together
(at most 10; older ones are dropped). If starting an agent fails, it is tried three times; pause and
resume the watch to try again.

## Environment

The script runs in this home folder with Paseo's environment and:

| Variable | What it holds |
| --- | --- |
| `CHIEF_OF_STAFF_HOME` | This folder. |
| `CHIEF_OF_STAFF_REPO` | The `repo:` path. |
| `CHIEF_OF_STAFF_WATCH_NAME` | The script's file name. |
| `CHIEF_OF_STAFF_WATCH_STATE` | A directory of its own, kept between runs, to remember what it saw. |

A script that reports changes rather than conditions should record what it sees in that directory and
print nothing on its first run. To try one by hand:

```sh
export CHIEF_OF_STAFF_HOME=$PWD CHIEF_OF_STAFF_REPO=/path/to/repo CHIEF_OF_STAFF_WATCH_NAME=my-watch
export CHIEF_OF_STAFF_WATCH_STATE=$(mktemp -d)
./watches/my-watch; ./watches/my-watch
```

Removing a watch on the Watches tab moves its script to `watches/.removed/`.
