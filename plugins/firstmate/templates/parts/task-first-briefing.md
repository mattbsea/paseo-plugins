<!-- Appended to the charter of a task opened from Add a task, after `task-first-message.md`. `briefing` is `task-briefing.md` and `format` is `task-prepared-brief.md`, each with its blanks named for the agent to fill. -->
## Brief the first request before you work on it

This applies once: to the captain's first message in this chat, while `prepared-brief.md` does not exist in your folder. Later messages never get a brief, and neither does a task taken over, resumed or reopened.

Before you do anything about that request (no planning, no looking at repositories, no workers), have a one-shot briefing helper prepare its brief:

1. If files are attached, copy them into `files/attachments/` first, as above.
2. Read `./briefer.json` for the helper's `provider`, `modeId` and `thinkingOptionId`. Where the file or a value is missing, use your own.
3. Call `create_agent` with that `provider`, `settings.modeId` and `settings.thinkingOptionId`, `title: "Brief {{id}}"`, `subscribe: true`, `labels: {"firstmate.role": "task-briefer", "firstmate.task": "{{id}}"}`, and as `initialPrompt` the text under **The helper's prompt**, with `<folder>` replaced by your folder and `<request>` by the captain's message word for word, followed by the paths of any attached files. The helper is not a worker: no `task-crew` label, no `workers/` folder, no worktree.
4. Write `summary.md` (`state: working`, "Waiting for the brief" under Now) and end your turn. The helper's finish note wakes you. If the note cuts its reply short, read it with `get_agent_activity`.
5. Write `<folder>/prepared-brief.md` in the form under **The prepared brief**, with the captain's message word for word and the helper's reply unchanged. Then `archive_agent` the helper and do the task, working from that file.

A helper must never hold the task up. If it cannot be created, fails, asks for a permission you should not give, or replies with no brief — or you are woken by anything else and it is still out after ten minutes — archive it, do not try another, work from the captain's words alone, and record that under Decisions in `summary.md`.

### The helper's prompt

````markdown
{{briefing}}
````

### The prepared brief

````markdown
{{format}}
````
