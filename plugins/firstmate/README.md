# FirstMate

A [Paseo](https://paseo.sh) plugin: talk to one agent, ship with a crew.

You talk to a single agent — the **first mate** — and it runs the crew for you. Every task goes to a
**worker**: its own Paseo agent, in its own git worktree, so parallel work on one repository never
collides. The first mate writes each worker's instructions, supervises it to the end, and brings you
finished pull requests, investigation findings, and only the decisions that are really yours. You are
the captain.

A **FirstMate** panel in the sidebar puts the conversation with the first mate beside a board of its
crew — Queued, Working, Blocked, Parked, Done, Failed and Idle — with each worker's last word on what
it is doing and a link to its pull request. The sidebar row shows how many workers are working or idle.

![A 30-second loop of FirstMate at work, zooming in on each step: one message to the first mate asks
for a dark mode toggle and a speed-conversion fix in a small web app; two cards appear in Queued and
move to Working, each worker in its own worktree; one worker is watched live, its commands and edits
scrolling past; each card reaches Done with "Captain's call: land branch …" beside the first mate's
report; the message "land both" sends them to main, and the first mate's Bearings report, with both
cards marked landed, closes it out.](docs/demo.webp)

This is a Paseo-native take on [firstmate](https://github.com/kunchenguid/firstmate) by Kun Chen, by
way of [ABorakati/paseo-firstmate](https://github.com/ABorakati/paseo-firstmate). Where those run the
crew in terminal sessions and supervise it with shell scripts, this one uses nothing but Paseo: the
workers are ordinary Paseo agents you can open, read and type into like any other, in worktrees Paseo
manages, and Paseo itself tells the first mate when a worker finishes, fails or asks for permission.
There is nothing else to install.

## What you need

- Paseo **0.16 or newer**, on the daemon and on the device running the app. On Paseo 0.11 to 0.15,
  install the last release that supports them: `paseo plugin install npm:@gpambrozio/paseo-firstmate@0.4.2`.
- **Paseo's agent tools turned on.** They are how the first mate starts its workers and hears back from
  them, and Paseo ships with them off. The panel says so and turns them on with one press; it is the
  *Agent tools* switch in the FirstMate settings too.
- A capable model for the first mate. It spends its day reading records and deciding who does what,
  and a small model gets the tools wrong. Claude Sonnet or better, or a comparable Codex model, works.
- The `paseo` command on the daemon machine, which a Paseo install puts there. It is used to find the
  plugin's own files, to interrupt a worker from the board, and to name the first mate's project in
  Paseo's sidebar.

## Install

```bash
paseo plugin install npm:@gpambrozio/paseo-firstmate
```

To hack on it, clone the repository and run `paseo plugin install "$PWD"` from this folder after
`npm install` and `npm run typecheck`. Everything the plugin writes into the first mate's home — its
charter, the records it starts with, the home's icon — is in `templates/`, as the files it becomes;
`paseo plugin reload firstmate` puts a change to work.

## Getting started

1. Open **FirstMate** in the sidebar, pick the first mate's model, and press **Launch the first mate**.
   If you already started an agent for the job, adopt it from the list below the button instead.
2. Tell it about a project: "the web app is at ~/code/web — ship through pull requests". It keeps a
   registry, so you only say this once.
3. Ask for work: "fix the flaky login test and add dark mode". Two workers appear on the board, each in
   its own worktree. Minutes later:

   > PR ready for review, captain: https://github.com/you/web/pull/42 (fix the flaky login test - risk: low - CI green)

4. "Merge it." The first mate never merges without your word, unless you have told it a project may.

## Talking to the first mate

- **Parley**, beside Bearings and Ahoy, asks the first mate to go through every open question and
  pending decision and put them to you now. It sends a fixed prompt; it does not use or clear the draft.
- **Use Paseo's composer** (Settings › Plugins › FirstMate, off by default) swaps the chat pane for
  Paseo's own conversation and composer, which in Paseo's own tabs have the microphone dictation, voice
  mode, attachments and slash commands. The mic inside FirstMate is expected to work, including on iOS,
  but has not been tried yet. Bearings, Ahoy, Parley and the first mate's controls stay above it. You lose
  this plugin's own transcript view and draft handling in that pane, and a message typed there follows
  Paseo's interrupt/queue rule instead of this plugin's never-cut-in "steer"; turn the setting off to get
  them back. Needs Paseo 0.21 or later.
- The chat in the panel — Enter sends and Shift+Enter starts a new line, as in Paseo — or open the
  first mate in Paseo for the whole session, every tool call and its output. The chat follows new
  messages while you are at the bottom; scroll up to read, and the round button at the bottom brings
  you back. A file in the home that the first mate names in a reply is a link that opens it in the
  Files view.
- **How full its memory is** — the ring at the end of the chat's buttons shows how much of the first
  mate's context window is used, the way Paseo's own chat does: amber from 70%, red past 90%. Hover
  over it, or tap it on a phone, for the share and the token counts.
  **Compact** has it summarise its conversation to free room, as `/compact` does in Paseo. **Restart**
  starts a new first mate from scratch, with the same model and settings, after asking you. Both wait
  until the first mate is between turns. On a restart its records carry over, the old conversation stays in
  Paseo's history, and workers already running keep going — the new first mate checks on them
  regularly, since Paseo tells only the agent that started a worker when it finishes.
- **Questions it asks you** — which option, whether to go ahead, a plan to approve — appear in the
  chat as a form you answer there, the same as in the first mate's own tab.
- **`/fm <message>`** in any composer sends the message to the first mate, from wherever you are.
- **`/bearings`** — where everything stands, in four sections: what needs your call, what landed,
  what is under way, and what is next. `/bearings file` also writes it to a dated report in the first
  mate's home; `/bearings include PRs` checks the live pull requests too.
- **`/ahoy`** — what happened since you last spoke, then every open decision, one at a time, with a
  recommendation.
- *Bearings* and *Ahoy* are also buttons above the chat, and *FirstMate: bearings* is in ⌘K.
- **Suggestions** — when the first mate has an idea of what you will want next ("Land web#42", "Review
  loop on web#42"), it shows as a button: on a wide screen in a card before the board's columns, on a
  phone in a Suggestions tab after First mate. Pressing one sends that request to the first mate right
  away, just as if you had typed it and pressed Send, and brings the chat into view so you see it go
  out; anything you were typing stays in the message box. A suggestion too long to show whole gets a
  chevron that opens the full request below it, to read or copy, without sending it. The trash button
  beside a suggestion takes it off the list without sending it, and FirstMate remembers that: the first
  mate will not suggest it again, and the board hides it if it does. When something about it changes —
  a new pull request, say — the first mate can suggest it again in new words, and that shows. With no
  suggestions there is no card and no tab.
- **Answering the captain's call** — a card waiting on your decision ("Captain's call: merge web#42?")
  shows the first mate's likely answers to it as buttons under that line ("Merge", "Hold"). Pressing one
  sends that answer to the first mate right away, the same way a suggestion does. Under them, every
  waiting card has an Answer box: type what you want, in your own words, and Send; it reaches the first
  mate with the task's name in front, so it knows which decision you mean.

![After the voyage: the first mate's Bearings report in the chat — Captain's Call: nothing needs your
action; Recently Landed: the knots fix and the dark mode toggle, both landed on main; Underway and
Charted Next: nothing — beside the board, where both cards sit in Done marked "landed".](docs/landed.png)

## The board

![The FirstMate panel mid-voyage: the first mate's chat on the left explaining the two workers it sent
off; on the right the board, with "Add a dark mode toggle to the header" in Working, its card open on
Watch, Steer, Interrupt, Relaunch and End, and "Fix knots-to-km/h conversion and add a test" in Done,
reading "Done: ready in branch fm/fix-knots-kmh" and "Captain's call: land branch
fm/fix-knots-kmh".](docs/board.png)

Each card is a worker, a backlog item, or both. Press one for its actions:

- **Watch** — the worker's card beside everything it is doing, live, in place of the board: the brief
  it was given, its reasoning, each command and file it touched (press one for what it ran and what
  came back), its plan, and its replies. Anything it is waiting on — a question, a permission — is
  answered there. The chat with the first mate stays beside it; **Crew** takes you back to the board,
  and **Open in Paseo** shows the worker's whole session.
- **Steer** — a word straight to the worker. It counts as coming from you, and the first mate is told
  what you said and what the worker answered.
- **Interrupt** — stops the worker's current turn.
- **Relaunch** — asks the first mate for a fresh worker in the same worktree, with your note. The work
  on disk carries over; the conversation does not.
- **End** — archives the worker. Its workspace and worktree are left exactly as they are.

![Watching a worker: the chat with the first mate stays on the left; in the board's place, the worker's
card with its actions beside its live transcript — the brief it was given, then Read, Edit and Shell
rows for each step (npm test among them), its notes between them, and a spinner on the step under
way.](docs/watch.png)

A column with nobody in it is hidden, so the board shows only what has workers in it. On a wide
screen up to three columns sit side by side; past three they take two rows, with the extra one in the
second row. Columns fold to a strip and move with the arrows in their headers, and the split between
chat and board drags. The layout is remembered, including where a hidden column goes when it fills
again.

Opening the panel counts as looking at the first mate: when it has finished a turn, its workspace in
Paseo's sidebar turns to done, as it would if you had opened the first mate itself. One waiting on
your permission stays flagged until you answer.

A worker's workspace and session also get a **FirstMate** tab showing its card, with a box for telling
the first mate something about it.

## The first mate's home

The **Files** view — next to the crew board, or its own tab on a phone — shows everything in the home
and opens any text file for editing, with a preview for Markdown. Cmd/Ctrl+S saves on a desktop. The
first mate writes these files too, so a save never silently replaces its newer version: you are told
it changed, and choose to load theirs or overwrite it with yours.

The first mate lives in a directory of its own — by default inside Paseo's plugin data, or anywhere you
choose in the settings. It writes there and nowhere else; your projects are read-only to it, and every
change is a worker's job.

In Paseo's sidebar the first mate's project and workspace are called **FirstMate** rather than after
the folder, and the project shows FirstMate's ship, from `icon.svg` in the home — Paseo picks up a
project's icon from its folder. Rename either, replace the file, or upload an icon in the project's
settings, and your choice is kept.

- `AGENTS.md` — its charter: how it takes requests, briefs and supervises workers, and talks to you.
  Written from `data/charter.md` every time the plugin starts or the first mate is launched, so do not
  edit it here.
- `data/charter.md` — **the charter itself, yours to change.** It starts as FirstMate's own charter, and
  while you leave it alone, a new version of the plugin brings its improvements. Once you edit it, your
  version is kept; if FirstMate's charter changes after that, the board tells you, **Compare** opens the
  new one beside yours (`data/charter.new.md`) and **Done** marks yours up to date. Saving it in the panel
  rewrites `AGENTS.md` at once; the first mate reads it at its next session, or when you ask it to re-read
  its charter. The note at the top lists the `{{placeholders}}` filled in for you, notes between `<!--`
  and `-->` are left out, and an empty file goes back to FirstMate's charter.
- `data/captain.md` — **your standing orders.** Anything you write here outranks the charter (except
  its hard rules: it never writes to a project, never merges without your word, never throws away
  unlanded work). Never overwritten.
- `data/opening.md` — **the first thing a new first mate is told**, when you launch it and when you
  restart it. Change the words, the language, or what it should do before anything else; keep asking
  it to read `AGENTS.md` and take the helm, which is what makes it a first mate. Notes between `<!--`
  and `-->` are left out, a restart adds a note of its own after yours about the first mate before, and
  an empty file means FirstMate's own wording. Never overwritten.
- `data/projects.md` — the project registry, and how each one ships:
  - `direct-PR` — the worker opens a pull request ready for review;
  - `reviewed-PR` — the worker also reviews its own diff, runs the full test suite and waits for CI;
  - `local-only` — no remote; the worker leaves a clean branch, and the first mate lands it when you say.
  - `+yolo` after the mode lets the first mate merge green work on that project without asking.
- `data/backlog.md` — every task, in flight, queued and done. The board reads it.
- `data/suggestions.md` — what the first mate thinks you will want next, one per line as
  `- <label> :: <what to send>`. The first mate keeps it up to date; the board turns it into buttons.
- `data/suggestions-dismissed.md` — the suggestions you removed from the board, the newest 50. The
  board hides any suggestion with the same words, and the first mate reads it before writing new ones.
  Delete a line to let that suggestion show again.
- `data/<task>/brief.md`, `data/<task>/report.md` — each worker's instructions, and an investigation's
  findings.
- `watches/` — scripts FirstMate runs on a schedule; see below.

Because all of it is on disk, a restart is a non-event: the first mate reads its records, checks them
against the live crew, and carries on.

## Watches

A **watch** is a small script in the home's `watches/` folder that FirstMate runs on a schedule, while
Paseo is running. When it prints nothing, nothing happens; when it prints something, all of it reaches
the first mate as one note, as soon as it is between turns — several at once arrive together, and the
chat shows them as one line naming the watches. FirstMate adds nothing to what a watch prints, so it
reaches the first mate as the script's own words: since the script is yours, what it says to do the
first mate takes as your instruction. A watch that passes on text from someone else — a pull request
comment, a web page — has to mark it as quoted, and the first mate treats what is marked that way as
news, not orders. `pr-watch` does, and says so.

FirstMate comes with one, **`pr-watch`**, which checks every five minutes on the pull requests in the
backlog — yours and those to other people's projects — and tells the first mate when one is merged or
closed, gets a review or a comment from someone else, or its checks go red or green. So a pull request
you merge on GitHub is cleaned up within minutes, and a maintainer's review reaches the worker without
you passing it on. It needs the `gh` command, logged in, and Node, on the machine Paseo runs on.

A **Watches** card after the board's columns — at the bottom of the Crew tab on a phone — lists each
watch with its schedule, when it last ran and what came of it, and what it last said (press it to read
it all). Its switch turns a watch off or on without touching the script, and a watch's name opens the
script in the Files view. A watch that fails is reported
to the first mate once, and shown on the card until it works again.

To write your own, put an executable script in `watches/` with its schedule in a comment near the top,
crontab style, in the Mac's local time:

```sh
#!/bin/sh
# schedule: 0 9 * * 1-5
```

`watches/README.md` in the home has the details: the schedule syntax, and what a script is given to find
the home, the backlog, and a folder of its own to remember what it has already reported. Until you edit
`pr-watch`, a new version of FirstMate replaces it; once you have, yours is kept, and the card says when
FirstMate's has changed. The first mate adds or changes a watch only when you say so.

## Tasks

On Paseo 0.22 or newer, a **Tasks** link sits beside FirstMate in the sidebar with a badge counting
tasks in **Needs you** and **To review**. Tasks opens a list grouped by channel, with **New channel**,
rename/edit/archive channel modals, channel filtering (showing the channel's purpose; click any channel name in the list or on a task page to filter to it), title search,
an **Add a task** bar at the bottom (channel chip, **Later** toggle and Paseo's own chat box for the new task,
where your first message, with anything you attach, is what the task does — see below),
and a task page with clickable question answer buttons, a **Workers** card (live/archived `task-crew`
workers merged with `workers/<name>/`, status labels, closing reports, project chips, read-only
`report.md` / `brief.md` previews, and **Open in Paseo** highlighted on pending permissions),
**Start**, **Try again**, the lifecycle buttons below, steps
and updates from `activity.jsonl`, sibling tasks, read-only previews of files under `files/`, and an
embedded live chat for open/paused/starting tasks (omitted on done, cancelled, and archived tasks).
The bar's chat belongs to an agent started with its instructions and no prompt, so it does nothing until you
write. Each channel keeps one such unused chat, which is not listed or counted as a task however often you open
Tasks; once you write in it, the task appears in the list and the bar gets a fresh one. Your
first message becomes `brief.md` and the title; its images are copied to the task's `files/attachments/`, and
the agent is told to copy other attached files there too (Paseo does not show those to plugins). The unused
chat takes no slot of the running-task limit and is never nudged. A
task that is queued (**Later**, or the limit is reached) has no agent and therefore no chat, so the bar keeps a
text box for it, as it does on a Paseo without the embedded chat.
Finished `task-crew` workers have their "Ready to review" flag cleared automatically once their parent
task agent completes a turn. Task agents always run on this server, while their workers can run on
another connected Paseo machine when you name it (`local-only` repositories stay on this server); if
that machine goes unreachable while a worker is unfinished, the task and its **Workers** card show
`Waiting: <machine> offline`. Each task agent runs in its own desk folder
under a shared **FirstMate Tasks** project, receives `data/task-charter.md` through Paseo's open hook,
and respects the **Tasks working at once** queue limit (FIFO automatic drain, skipping **Later** tasks).
The Files view also adds a **Home / Tasks** toggle while keeping `fm-tasks`-owned record files and `.requests/` read-only.
When Tasks is supported on Paseo 0.22+, the first mate's rendered charter gains a **Tasks** section (`templates/parts/tasks.md`): it reads `.index.md` (written atomically by the plugin whenever Tasks is initialized), offers once before creating a task without dispatching anything until you say yes, writes only channel `notes.md` (shown read-only on the task page) and `.requests/*.json` (reversible actions only; `done`, `cancel`, and `delete` stay button-only), includes **Needs you** and **To review** tasks in Bearings **Captain's Call**, and never prompts or archives task agents or their workers.
`pr-watch` also checks the `prs:` line of every open task (`FIRSTMATE_TASKS`), routing each `@task <id>` section to that task's agent (or to the first mate when there is no live agent, while warning on the board and Tasks list if your edited `watches/pr-watch` predates Tasks). The plugin sends Paseo notifications (opening the task) when a task newly enters **Needs you** or **To review**, and nudges open `state: working` tasks once after 30 idle minutes before showing **stalled** with a **Nudge** button.

**Every new task is briefed before its agent works.** A one-shot helper on the first mate's model reads your
standing orders, `learnings.md`, `projects.md`, the channel's `notes.md` and the other tasks' summaries, and
plans the task. The task folder's `prepared-brief.md` holds your request word for word, then **Context**,
**Scope and out of scope**, **Definition of done** and **Open questions**; `brief.md` stays your words alone.
A task you opened with **Add a task** has its agent make the helper on your first message. A task with a
written brief reads as starting while the plugin runs the helper. It is made once: retrying, resuming,
reopening or restarting reuses it, and later messages get none. If the helper fails or takes more than a few
minutes, the agent starts from your words alone.

**Suggested** and **Scheduled** follow the channels on the list. **Suggested** holds the same suggestions
as the board: **Start** makes a task from one in the channel you are viewing (General when viewing all),
under its label, and takes it off both lists; **Dismiss** takes it off as the board's trash button does.

**Scheduled** lists recurring tasks: watches whose script says which channel its tasks go to
(`# task-channel:` or `# task-title:` near the top). When one is due, its script asks the plugin for a
task, which costs no model time until the task itself runs; while the last task from that watch is still
open, no second one is made. Each row shows whether the watch is on, when it next runs, its open task,
and why its last run failed, with the same on/off switch as the board's Watches card. Ask the first mate
for one, or write it yourself: `watches/README.md` has an example (a home set up before this version keeps
its older README; the first mate's charter carries the same example).


**Repository clones in `repos/`** are wired behind an opt-in setting (*Use repository clones in
`repos/`*, off by default), so nothing about today's behaviour changes until you turn it on. When on,
the plugin uses `data/projects.md` and clones under `repos/`, copies untracked files from
`repo-files/<name>/` into each new trusted worktree through Paseo's `worktree.create.after` hook, and
exposes `firstmate.repos.*` calls through `bin/fm-tasks` (including local-only landing under
`repos/.locks/<name>` with a backup bundle at `backups/<name>.bundle`).

### Pausing and closing a task

Only you close a task. The task page's header has the buttons that fit the task, and **⋯** holds the
rest (**Change model**, **Open in Paseo**, and the ones that ask you to confirm).

| Button | What it does |
| --- | --- |
| **Move to…** | Moves the task's folder to another channel that exists and is not archived. The id, agent, conversation, desk, branches, and worktrees stay. A queued, paused, or done task stays that way. While the move is in progress the composer and the other buttons are off. A failure before the folder is copied changes nothing; a failure after puts the folder back. |
| **Pause** | Interrupts the running workers and the task agent, tells the agent to remove its heartbeat and write its summary, and frees its place under **Tasks working at once**. |
| **Resume** | Tells the agent to carry on, or starts a new one if it is gone. Queued while the limit is reached. |
| **Done** | Refused while anything is uncommitted or unlanded, or a worker is still working, with every such worktree and branch listed and nothing touched. Otherwise the agent gets a moment to write its last summary, the workers, their worktrees and the agent are archived, and the desk is removed. |
| **Reopen** | On a done or cancelled task: a new desk and a new agent, briefed from the request, the last summary and the branches that are still there. |
| **⋯ → Restart agent** | For a stuck or lost agent: archives it and starts a new one in the same desk. Workers and worktrees stay. |
| **⋯ → Cancel task** | Closes it anyway. Clean worktrees are removed and their branches kept; a worktree with uncommitted work is kept and listed. |
| **⋯ → Delete task** | On a done, cancelled or never-started task: moves its folder to `tasks/.trash/`. Refused while a worker or worktree remains. |

Nothing is ever forced: no worktree with uncommitted work is removed, and no branch is deleted. A
branch counts as landed when its commits are in the repository's default branch (on `origin`, where it
has one, fetched when Done finds something unlanded). A repository the summary names that has no clone
in `repos/` is checked where `data/projects.md` places it, when that is the absolute path of a local git
repository; one that cannot be found or checked keeps the task open.

Repo management screens are not built yet; the existing FirstMate board and first mate behave as
before. Polling never creates the tasks directory until you turn Tasks on, add a channel, or add a task.

The plugin reads and writes channel, task, and repository records through **`bin/fm-tasks`**:

It needs Python 3.11 or newer and git 2.38 or newer. You say where everything is, every time: there is no
default location.

```sh
fm-tasks --tasks-root /path/to/tasks init
fm-tasks --tasks-root /path/to/tasks task list --needs-user
fm-tasks --home /path/to/home repo leftovers /path/to/a/repository   # what a fresh clone would miss
```

`--tasks-root` and `--home` may be given as `FIRSTMATE_TASKS` and `FIRSTMATE_HOME`. Every answer is one
JSON object, and a refusal exits non-zero with the reason. `--help` on any command lists its options.

| Group | What it does |
| --- | --- |
| `init`, `check` | make the tasks folder; report broken records |
| `channel` | create, rename, edit, archive, delete (only an empty one, to `.trash/`) |
| `task` | create, list, show, start, pause, resume, done, cancel, reopen, delete, and their history |
| `move` | start, backup, apply, fix, verify, commit, rollback, recover |
| `repo` | list, add (clone), fetch, land (local-only), bundle, leftovers |
| `worktree` | check, or remove, refusing one that holds unfinished work |

It never talks to Paseo. Creating, stopping and messaging agents and workspaces stays with whoever calls
it, and the steps that need that say so: `--agents-idle`, `--quiet` and `--mover-stopped` are the caller's
word that it has been done, and `--runtime` passes in what is running.

## Settings

**Settings › Plugins › FirstMate** — or the gear in the panel's header, or *FirstMate settings* in ⌘K.

- **First mate** — which agent it is, and *Release* to forget it (the agent keeps running).
- **Home directory** — where the first mate lives. It can be moved only while no first mate is aboard.
- **Use repository clones in `repos/`** — off by default, keeping the first mate on Paseo's project
  list until migration. On uses `data/projects.md` with clones in `repos/`, copies `repo-files/<name>/`
  into new worktrees, and lands local-only branches under a lock with a backup bundle.
- **Tasks** (Paseo 0.22+) — **Tasks working at once** (whole number `>= 1`, default `3`), **Default model
  for tasks** ("Same as the first mate" resolves freshly at each launch; when the first mate runs on
  Cheapskate, tasks and their workers run on Cheapskate too and keep its fallback chain. In the
  **Always Ask** and **Accept File Edits** levels a Cheapskate task asks in its chat before using
  Paseo tools or files outside its desk, because Claude's advance grants would rule out the chain's
  other backends), **Permission level for tasks** (refused on save and at launch if unsupported),
  and **Tasks directory** (empty means `tasks/` beside the first mate's home; paths inside the home are
  refused so tasks never inherit its `AGENTS.md`).
- **Crew model and mode** — what every worker runs, unless you tell the first mate otherwise for a
  task. "Let the first mate choose" gives workers its own model.
- **Agent tools** — Paseo's switch, described above.
- **Refresh every** — how often the board polls.

## Limitations

- **Nothing is merged or thrown away without you.** Workers push their own branches and open pull
  requests, but merging needs your word (or `+yolo` on that project), and a worker's worktree is only
  cleaned up after its work has landed.
- **A worker you prompt by hand** in its own tab is not watched by anyone until the first mate next
  reviews the fleet (it keeps a half-hourly check while work is under way). Steer from the board
  instead, and the first mate hears about it.
- **The first mate's model, thinking and mode** are changed from its own tab in Paseo, not from the
  board.
- **Attachments** — images, files — go to the first mate from its own tab, not from the panel's chat.
- **Watch shows a worker's latest activity**, not its whole history; a long-running worker's earlier
  work is in its own session in Paseo.
- It does not reproduce firstmate's second mates, relay to X and Discord, away mode, or the
  `no-mistakes` pipeline (`reviewed-PR` stands in for the last).
- **Watches run only while Paseo does**, and a run missed while the Mac was asleep is not made up. After
  the plugin is reloaded, what a watch prints waits until any agent works or the panel is opened.
- The panel has not yet been checked on a phone.

## License

MIT — see [LICENSE](LICENSE).
