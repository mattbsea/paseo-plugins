# Changelog

Notable changes to `firstmate`. The other plugins in this repository version separately.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the version numbers
follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Every version is published to npm
as `@gpambrozio/paseo-firstmate` and tagged here, so a version is something to install and a line to
read before you move.

## [Unreleased]

### Added

- **A new task is briefed before its agent works** (Paseo 0.22+), the way a worker is. A one-shot helper, on the first mate's model, reads your standing orders, the learnings, the project list, the channel's notes and the other tasks' summaries, and writes `prepared-brief.md` in the task folder: your request word for word, then context, scope, definition of done and open questions. For a task filed with a written brief (queued, filed by a watch or by the first mate) the plugin runs the helper first; in **Add a task** the new agent has it done on your first message, before any work. A helper that fails or takes too long never blocks the task: the agent gets your words alone.

### Changed

- **Add a task opens the new task's chat** (Paseo 0.22+): the agent starts with no prompt, and your first message there, attachments included, is the brief. Queued tasks, and hosts without the embedded chat, keep the text box. A task not yet sent a message reads **No message yet**, takes no slot of the running-task limit, is never nudged, and can be deleted.

### Fixed

- **Tasks start again on newer Paseo (seen on 0.23.3).** A task filed by the first mate or a watch, or added with a written request, could be created and never get an agent, going to **Needs you** with “Caller-scoped context.paseo cannot be used after its handler returned”. The same fault could stop the next queued task starting after Done, Cancel, Pause or Delete, a move from finishing, and a watch's output from being sent. Work that runs on after a request now uses the plugin's own Paseo connection. A task already stuck this way: open it and press **Try again**.
- **A composer left halfway up a chat should drop back** (Paseo 0.22+, iPhone and iPad). After sending a message and closing the keyboard, Paseo's composer could stay a keyboard's height up, over the conversation. This is a fault in Paseo's app; the plugin now resizes its task chats by a point once the keyboard has closed, which redraws the composer where it belongs. The cause on the device that showed it is not known, and this has not been tried on a device.
- **The Add a task chat is only as tall as its text box** (Paseo 0.22+, phones and tablets). It left an empty band between the **Later** and **Add** row and the box, bigger with the keyboard up. The box is now measured and followed as it grows; where it cannot be measured the old fixed height is used. Not yet tried on a device.
- **The Add a task chat keeps its text box with the keyboard up** (Paseo 0.22+, phones and tablets). Tapping into it made the box vanish. The chat now sits at the bottom of the Tasks list, with the channel, **Later** and **Add** row above it. Written from Paseo's code and a screenshot; not yet tried on a device.
- **Showing Tasks no longer piles up blank tasks and agents** (Paseo 0.22+). The Add a task bar made a new “New task”, with its own agent and workspace, every time it was shown, on every device, and again when that task was selected. The plugin now keeps one unused chat per channel and hands the same one out each time. It is not listed or counted as a task and takes no slot of the running-task limit until you send it a message, when it appears in the list and the bar gets a fresh one. Blank tasks already made are hidden the same way, one of them is reused, and none is deleted; their agents still show in Paseo's sidebar until you archive them.
- **A decision's options send once.** Pressing one of the buttons on a task page or a board card shuts all of them until what is asked changes, also after leaving and coming back; a failed send opens them again, and **Choose again** does so for a reply that never changes the question. A permission request is answered once however fast it is pressed.
- **Done closes a finished task whose repository has no clone in `repos/`.** With repository clones off, a repository the summary names was found only through a worktree that still existed, so once the worktree was archived after the merge, Done answered “there is no clone to check” for good. It is now looked up at its local path in `data/projects.md`, its task branches are checked as in a clone, and it is fetched when something looks unlanded.
- **Tasks run on Cheapskate when the first mate does** (Paseo 0.22+). "Same as the first mate" used to launch a task directly on the model behind Cheapskate, so the task stopped when that model ran out of quota. Tasks and their workers now keep the fallback chain, and Cheapskate can be chosen as the default task model or with **Change model**. Running tasks keep their model until you change it or restart them.
- **Tasks list shows every open task under its channel** (Paseo 0.22+). **Needs you** and **To review** stay in their sections at the top, and those same rows also appear under the channel heading, in that order ahead of working, waiting, paused, and queued. A channel whose only open task is in one of those sections no longer shows a count and an empty body. All channels, one channel, and search use the same list.

### Added

- **Channel names are clickable** in Tasks (Paseo 0.22+): the channel on the task page, a channel section's heading, and the channel label on a **Needs you** or **To review** row filter the list to that channel. From the task page this closes the task and returns to the list, on wide and compact layouts.
- **Moving a task** (Paseo 0.22+): **Move to…** on the task page, and `move-task` in `.requests/`. The plugin runs `fm-tasks move` (`start`, quiet, `backup`, a short-lived `task-mover`, `apply`, `fix`, `verify`, `commit`). A failure before the backup changes nothing. A failure after it rolls the folder back. Plugin start runs `move recover`, so a task interrupted mid-move ends in exactly one channel. The id, agent, conversation, desk, branches, and worktrees stay. While `lifecycle` is `moving`, the composer and the action buttons are off.
- **Task `pr-watch` routing, notifications, and 30-minute stall nudge** (Paseo 0.22+):
  - **`pr-watch` for tasks:** passes `FIRSTMATE_TASKS=<tasksRoot>` to watch scripts on Paseo 0.22+, scans `summary.md` `prs:` lines for non-closed tasks, quotes all GitHub text on one line (escaping `U+0085`/`U+2028`/`U+2029`), splits output only from task-aware `pr-watch` copies at whole `@task <id>` lines into per-task queues (`watches.json` `taskQueue`/`taskDropped`), delivers to idle task agents (or falls back to the first mate when there is no live agent, including failed `starting` tasks), and keeps customized pre-Tasks `watches/pr-watch` untouched with a warning on both the FirstMate board and the Tasks list.
  - **Notifications (`server/tasks/notifications.ts`):** sends Paseo plugin notifications opening `tasks?id=<id>` when a task newly enters **Needs you** (keyed per reason) or **To review** (staying quiet across follow-up turns whose summary remains `review`), records state in `task-notifications.json` with a silent baseline sweep on startup, and enforces the 10-burst / 1-per-6s rate limit.
  - **30-minute stall nudge (`server/tasks/stall.ts`, `server/tasks/supervise.ts`):** sweeps open tasks every 30s once a Paseo handle is seen; nudges once (`<firstmate-tasks-nudge>`) after 30 idle minutes on `state: working` tasks with no running agent/worker, marks `stalled: true` after a 60s grace period (only while `summary.state === "working"`), resets when the summary changes, a worker runs, or the captain writes, and adds the **Stalled** / **Nudge** card on `TaskPage` backed by `firstmate.tasks.nudge`.
- **Task workers on other machines** (Paseo 0.22+):
  - Adds **Workers on other machines** rules in `templates/data/task-charter.md` (only when named by the captain, `list_hosts` lookup, refusing `local-only` repositories on remote hosts, checking the remote clone via `list_workspaces`, recording `serverId`/`machine` frontmatter in `workers/<name>/brief.md`, passing `serverId` on remote agent/workspace calls, and saving the final message to `report.md`).
  - Adds `server/tasks/remote.ts` (`RemoteHosts`) to discover connected hosts' `task-crew` workers with short timeouts, TTL caching, `dispose()` cleanup, and `paseo.parent-server-id` isolation; guards `server/tasks/repo-files.ts` against remote worktree paths that do not exist locally.
  - Adds `offline` runtime state in `bin/fm_tasks/records.py`, surfacing `"Waiting: <machine> offline"` on the Tasks list, task page header, and **Workers** card (with `"on <host>"` chip and `serverId`-aware **Open in Paseo**) without failing when a host is unreachable.
- **Task lifecycle** (Paseo 0.22+): **Pause**, **Resume**, **Done**, **Reopen** on the task page's header, and **Restart agent**, **Cancel task** and **Delete task** behind **⋯** (where **Change model** and **Open in Paseo** now are).
  - **Done** is refused while any of the task's worktrees has uncommitted changes, any branch has unlanded commits, a worker is still working, or Paseo's own archive check warns, and lists all of it with nothing archived. Nothing is ever forced.
  - **Cancel** removes clean worktrees, keeps every branch, and keeps and lists dirty worktrees.
  - **Reopen** and **Restart agent** start a new agent briefed from the request, the last summary and the task's worktrees and branches.
  - Closing a task archives its agent and workers and removes its desk; **Delete** moves the folder to `tasks/.trash/` once no worker or worktree remains.
- **Suggestions, recurring tasks and Scheduled on the Tasks list** (Paseo 0.22+):
  - **Suggested** shows the board's suggestions with **Start** (a task in the viewed channel, else General,
    then the suggestion is taken off) and **Dismiss**.
  - **Recurring tasks** are watches that file a `create-task` request with `"from": "recurring"` and their
    `"watch"` name. No new task is made while the last from that watch is open; what each watch last filed
    is in `<tasksRoot>/.recurring/`, and `fm-tasks task create --watch` also keeps the name in the task's
    history. Recurring titles are dated. Watch scripts now get `FIRSTMATE_TASKS` and
    `FIRSTMATE_TASKS_REQUESTS`.
  - **Scheduled** lists those watches with their next run, open task, last failure and on/off switch.
- **First mate Tasks integration** (Paseo 0.22+):
  - **`.index.md` writer (`server/tasks/index-file.ts`):** atomically writes `<tasksRoot>/.index.md` whenever `tasksRoot` exists (never creating it when uninitialized), highlighting **Needs you** and **To review** first, then active channels and every task.
  - **`.requests/` queue processor (`server/tasks/requests.ts`):** watches/sweeps `<tasksRoot>/.requests/*.json` idempotently with atomic `.result.json` replies, symlink/traversal/malformed-JSON guards, and strict allowlist (`create-channel`, `rename-channel`, `archive-channel`, `create-task`, `move-task` returning a clean step-9 refusal until wired, and `add-repo` forwarded with single-line quoted untrusted fields). Explicitly refuses `done`, `cancel`, `delete`, and unknown actions, and notifies `requesterAgentId` only when it is the configured live first mate or a live task agent owned by a non-closed task record (waiting while mid-turn).
  - **Channel `notes.md`:** exposed read-only on `TaskDetail` and `TaskPage`, untouched by channel rename/edit/archive; `.requests/` marked read-only in the Files view.
  - **First mate charter block (`templates/parts/tasks.md`):** appended when Paseo supports Tasks (0.22+) without modifying `templates/data/charter.md`, covering `.index.md`, `.requests/`, Decision 3a offer-before-creating, task-agent boundaries, `add-repo` approval, and Bearings **Captain's Call**.
  - **Envelope folding & activity filtering:** `<firstmate-tasks-request>` envelopes fold in the FirstMate chat transcript and are skipped as user messages in task `activity.jsonl`.
- **Task workers (`task-crew`), `crew-seen` clearing, and Workers card** (Paseo 0.22+):
  - Standardizes `CREW_LABELS.taskRole` (`"task"`) and `CREW_LABELS.taskCrewRole` (`"task-crew"`), aligns `templates/data/task-charter.md` with `subscribe: true`, `task/<id>` branches, `repo-files/`, and `repos/.locks/` rules, and keeps the FirstMate board and steer relay strictly scoped to `firstmate.role=crew`.
  - Extends `server/crew-seen.ts` to clear `requiresAttention` (`"finished"`) on `firstmate.role=task-crew` children when their parent `firstmate.role=task` agent completes a turn.
  - Extends `TaskDetail` with merged live/archived `task-crew` agents and `<taskFolder>/workers/<name>/{brief,report}.md` folders (using a dedicated `ReportCache` for closing status lines), adds symlink-safe read-only previews for `workers/<name>/brief.md` and `workers/<name>/report.md`, and follows up queue drainage when a `task-crew` worker settles.
  - Adds the **Workers** card on the task page (desktop and phone) with status tone/label, closing report line, project chip, `report.md` / `brief.md` preview buttons, and **Open in Paseo** (highlighted when waiting on a permission).
- **Repository clones, `repo-files/` and local-only safety behind a setting** (*Use repository clones in `repos/`*, off by default). While off, nothing about today's behaviour changes. While on, the plugin creates `repos/`, `repo-files/` and `backups/`, appends the repository-clones instructions to `AGENTS.md`, copies `repo-files/<name>/` into new trusted worktrees via `worktree.create.after`, and exposes `firstmate.repos.*` RPCs backed by `bin/fm-tasks` (locked fetch, locked local-only fast-forward landing to the approved commit with a backup bundle, leftovers inspection, and safe worktree checks/removal).
- **Task creation, desks, charter injection, and live task chat** (Paseo 0.22+):
  - **Add a task…** at the bottom of the Tasks list (channel chip defaulting to the viewed channel or General, **Later** toggle, immediate selection/opening of the created task, auto-initializing `tasks/` if needed).
  - **Tasks settings** under Settings › Plugins › FirstMate › Tasks: **Tasks working at once** (`tasksLimit`, default `3`), **Default model for tasks** (`tasksProvider`, defaulting to "Same as the first mate" with Cheapskate underlying-model lookup and no automatic fallback), and **Permission level for tasks** (`tasksModeId`, refused on save and at launch when unsupported).
  - **Task charter & `agent.open.before` hook:** seeds `data/task-charter.md` without overwriting user edits, appends it on every task agent open (requiring `capabilities.appendSystemPrompt`) with fixed placeholders (`{{id}}`, `{{home}}`, `{{root}}`, `{{tasksRoot}}`), and saves a one-line plugin-off fallback as `systemPrompt`.
  - **Shared-project desks, queueing, retries, and model change:** `directory` desks at `<desksRoot>/<id>/here.json` under one shared `"FirstMate Tasks"` project (`tasksProjectId`), ancestor instruction-file checks (`AGENTS.md`, `CLAUDE.md`, `.claude/CLAUDE.md`, stopping below `$HOME`), Claude `additionalDirectories`/`allowedTools` grants for `acceptEdits`/`default`, FIFO queue drainage (skipping **Later** tasks), **Start**, **Try again**, **Delete** (for failed `starting` tasks), **Change model**, clickable question action buttons, activity logging to `activity.jsonl`, and embedded `<AgentChat>` on live open/paused/starting tasks (omitted on `done`, `cancelled`, and archived tasks).
  - **Files root toggle:** `Home` / `Tasks` switcher in the Files view (refusing edits to `fm-tasks`-owned record files).
- **Tasks screens** (Paseo 0.22+): a **Tasks** link in the sidebar beside FirstMate (badge counts Needs you + To review), the task list grouped by channel with title search and channel filtering, new/rename/edit/archive channel modals, a **Tasks directory** setting (defaulting to `tasks/` beside the first mate's home), and a task page over task folders (brief, summary, steps, updates, sibling tasks, and read-only file previews under `files/`). Every channel and task record read/write goes through `bin/fm-tasks`, and polling never creates the tasks folder on disk. Task workers tracking, Pause/Resume/Done/Cancel/Reopen buttons, moving tasks, PR watches, and repo management are not built yet; the FirstMate board and first mate are unchanged.
- **`bin/fm-tasks`**, a Python 3 command (standard library only, 3.11) for the Tasks feature: channels and tasks kept as folders, moving a task between channels with backup and rollback, one clone per repository with local-only landing and a backup bundle, and refusing to remove unfinished work. See *Tasks* in `README.md`.

## [0.5.0-fork.2]

_Follow-up cleanups after review: wording of the iOS claims and the keyboard evidence, the Parley pill is registered only where `ComposerPill` exists, and a test for the keyboard padding._

### Added

- **"Use Paseo's composer"** (Settings › Plugins › FirstMate › Chat), **off by default**. On, the chat pane shows the first mate in Paseo's own `AgentChat`: Paseo's message list and composer, which in Paseo's own tabs carry the microphone dictation, voice mode, attachments and slash commands. The mic and voice mode inside this pane are **expected, not yet tried on iOS** (or anywhere). Bearings, Ahoy, Parley and the context meter, Compact and Restart stay above it. Off, nothing changes. A Paseo that does not export `AgentChat` keeps the plugin's chat whatever the setting says.
- With the setting on, Parley is also a pill above the composer in the first mate's own agent tab (`addComposerPillItem`; Paseo 0.21+).
- **A different send rule with the setting on.** This plugin sends with `activeTurnBehavior: "steer"` (`server/send.ts`), so a message never cuts the first mate off mid-turn. Typing in Paseo's composer uses Paseo's own interrupt/queue behaviour instead.
- On iOS the pane pads itself by the keyboard's overlap, as the plugin's own chat does. If Paseo's composer already lifts itself you will see a double gap; say so and the padding goes.
- With the setting on you lose the plugin's own transcript rendering (collapsed tool runs, home-file links), its draft and attachment handling, and its inline question/permission card in this pane: Paseo's tab does those its own way. See `docs/firstmate-voice-feasibility.md`.

### Changed

- Development dependencies are `@getpaseo/plugin`, `client`, `protocol` 0.21.1 (for `AgentChat` and the pill types) and `zod` 4.4.3, which that plugin version pins. The plugin still requires Paseo 0.16.

## [0.5.0-fork.1]

Fork of upstream 0.5.0 (`edf41b2`). The plugin id and `$PASEO_HOME/plugin-data/firstmate/` are unchanged.

### Added

- The FirstMate title on the board and on the workspace and agent panels shows this plugin's version, read from `package.json` on the daemon (for example `v0.5.0-fork.1`).
- Dictation and voice mode stay off the composer. Paseo 0.18.1 does not expose them to plugins; see `docs/firstmate-voice-feasibility.md`.
- **Parley**, beside Bearings and Ahoy, sends a fixed prompt through the same path as a typed message, asking the first mate to put the open questions now.

## [0.5.0] — 2026-11-20

**Requires Paseo 0.16.** This version does not load on Paseo 0.15 or older; stay on 0.4.2 until you
update Paseo.

### Changed

- **The first mate keeps hearing about your crew after Paseo retires the old way plugins listen.**
  Relaying your steers, clearing crewmates the first mate has read about, and delivering watch
  results after its turns now use the way Paseo 0.16 expects, ahead of Paseo removing the older way
  next year. Nothing changes in how the first mate or the board behaves.

## [0.4.2] — 2026-11-20

### Fixed

- **The first mate hears about your steers again.** When you steer a crewmate from the board, the first
  mate is meant to get what you said and what the crewmate answered once that turn ends. Since Paseo
  0.13 it has not: the event the first mate listens for no longer carries the turn's messages, so no
  steer was found. The first mate now reads the turn from the crewmate's history, only while a steer is waiting.
  This also keeps the first mate working once Paseo stops sending the empty field altogether.

## [0.4.1]

- Save unsent chat text on the host so it returns after an app reload or relaunch. Typing is saved after 300 ms and flushed when the app backgrounds or the chat closes; an app killed before delivery can still lose the latest edit. Keep the draft until a send succeeds.

## [0.4.0] — 2026-10-08

### Added

- **Answer a waiting card from the board.** A card waiting on your call now shows the first mate's
  likely answers as buttons right under "Captain's call" — "Merge", "Hold", "Postgres", "SQLite" —
  and pressing one sends that answer to the first mate at once, just like a suggestion. Every waiting
  card also has an Answer box for anything else: what you type goes to the first mate with the task's
  name in front, so it knows which decision you are answering. On a phone, as with a suggestion, the
  chat comes into view to show it go out.

  The first mate writes those answers itself, so it needs its new instructions: a home whose charter
  you have not edited picks them up on its own; if you have edited yours, the board offers the new one
  to compare. A running first mate follows them once it re-reads its instructions or is restarted.

## [0.3.4] — 2026-10-07

### Fixed

- **A suggestion you remove stays removed.** Taking a suggestion off the board with its trash button
  used to last only until the first mate next updated its list, and then it came back. FirstMate now
  remembers what you removed: the board keeps it hidden, and the first mate is told not to suggest it
  again. If something about it really changes — a new pull request, new work, a new decision — the
  first mate can suggest it again in words that say what changed, and that one shows. Pressing a
  suggestion to send it does not count as removing it.

  What you removed is listed in `data/suggestions-dismissed.md` in the first mate's home, the newest
  50; open it in Files and delete a line to let that suggestion show again. A home whose charter you
  have not edited picks up the first mate's new instructions on its own; if you have edited yours, the
  board offers the new one to compare. A running first mate follows them once it re-reads its
  instructions or is restarted.

## [0.3.3] — 2026-10-07

### Changed

- **Larger, easier-to-read text.** Everything in FirstMate is a size up and now matches Paseo's own
  default text sizes: the chat, the cards, the suggestions, the watches and the files read at the
  size Paseo's own screens do, titles stay above body text and the small print stays below it.
  FirstMate does not yet follow the font sizes you choose in Paseo's Settings, because Paseo does not
  share them with plugins; it will as soon as it does.

## [0.3.2] — 2026-10-07

### Changed

- **Requires the released Paseo 0.11.0.** FirstMate was built against a Paseo 0.11 preview; it now
  follows the final release, and no longer loads on the 0.11 previews. Nothing changes in FirstMate
  itself.

## [0.3.1] — 2026-10-04

### Added

- **Read a whole suggestion before sending it.** A suggestion too long for its card now has a chevron
  beside the trash. Press it to open the full request below the card, wrapped and ready to select and
  copy; press it again to fold it. Opening a card never sends it, and pressing the card itself sends it
  as before. It works with the keyboard and on a phone.

## [0.3.0] — 2026-10-01

**Requires Paseo 0.11.** This version does not load on Paseo 0.10 or older; stay on 0.2.1 until you
update Paseo.

### Added

- **The FirstMate row in the sidebar counts your crew.** A small number beside it says how many workers
  are working or idle right now, and it goes away when there are none.

### Changed

- **The FirstMate page is titled "FirstMate".** Opened from the Command Center, `/bearings` or `/ahoy`,
  its title read "fleet"; only the sidebar row said FirstMate. Your sidebar order, a hidden FirstMate
  row and saved links to it all carry over.
- Settings › Sidebar now shows a generic plugin icon for FirstMate instead of the ship, and the page's
  title no longer has the ship beside it. Paseo draws both that way for every plugin on its new sidebar.

## [0.2.1] — 2026-09-26

### Removed

- **The chat no longer has an "Open in Paseo" button next to "Ahoy".** The first mate can still be
  opened in Paseo from the button at the top of the panel.

## [0.2.0] — 2026-09-26

### Added

- **The first mate hears about your pull requests within minutes.** When a pull request on its backlog
  is merged or closed on GitHub, gets a review or a comment from someone else, or its checks go red or
  green, the first mate is now told within about five minutes, instead of at its next half-hourly check
  or when you mention it. That covers pull requests to other people's projects too, so a maintainer's
  review reaches the worker without you passing it on. Everything that changed since the last check
  arrives together, as one short list with a link to each pull request. It needs the `gh` command,
  logged in.

  This is the first of FirstMate's **watches**: small scripts in a `watches/` folder in the first mate's
  home that run on a schedule while Paseo is running. Everything a run prints — up to 16,000 characters —
  reaches the first mate as one message, shown in the chat as one line naming the watches, and saying
  nothing costs nothing. What piles up while the first mate is busy arrives together, up to 32,000
  characters; past that the oldest are left out, and the card shows which. You can add your own — a README
  in the folder explains how — or ask the first mate to write one for you — it asks for your approval
  first, and knows how to build and try one. FirstMate adds nothing to what a watch prints, so a watch can
  tell the first mate what to do about what it finds, and since you approved it, the first mate takes that
  as your instruction. A watch that passes on text from someone else, such as a pull request comment,
  marks it as quoted, and the first mate treats that as news, not orders; the pull request watch does this
  itself. A new **Watches** card, after the board's columns (at the bottom of the Crew tab on a phone),
  lists each one with when it last ran and what it last said, and switches any of them off or on. Press a
  watch's name to open its script in the Files view. The card appears only when there are watches.

- **Suggested next steps, one press away.** When the first mate reports something you will probably
  act on — a pull request ready to land, a review to run, a decision to make — it now also offers it as
  a button. On a wide screen the buttons sit in a Suggestions card before the board's columns; on a
  phone they have a tab of their own, right after First mate. Pressing one sends that request to the
  first mate straight away, as if you had typed it and pressed Send, and shows you the chat; whatever
  you were typing is left in the message box. The card and the tab appear only when there is something
  to suggest. The first mate keeps the list in `data/suggestions.md` in its home, which you can edit too.
  A suggestion you do not want goes with the trash button beside it, which takes it off the list without
  sending anything; the rest of the list stays as it was.

- **Images and files can go with a message to the first mate.** The chat has an attach button beside
  the message box, and you can also paste a screenshot or drop files onto the chat. What you attach
  shows above the box, where you can remove it before sending, and it stays there if Paseo loses its
  connection while you are still writing. The first mate sees images as images, and gets other files
  the same way it would from Paseo's own message box. This works in the Mac app and in a browser,
  phone browsers included; in the iPhone and Android apps the button does not appear yet, because
  Paseo does not let plugins open the photo library or the file picker there.
- **Files the first mate mentions are links.** When a reply in the chat names a file in the first
  mate's home — `data/backlog.md`, `AGENTS.md`, a watch script, or the file's full path — it is a link
  that opens the file in the Files view: beside the chat on a wide window, in the Files tab on a phone.
  Only files that are really there are linked; anything outside the home, or not written yet, stays
  plain text.

### Changed

- **Removing the plugin no longer deletes the first mate's files.** Its settings, and its home when you
  have not chosen one, used to sit inside the folder Paseo installs the plugin into, which Paseo deletes
  when you remove the plugin. They now live in `~/.paseo/plugin-data/firstmate/`, and the plugin moves
  them there the first time it starts. A home you picked yourself stays where it is. The old home also
  stays put, and is still used, while a first mate is aboard in it — it moves on the first start after
  you release it — or while it holds projects the first mate cloned for you, because Paseo knows those
  by their location; the plugin's log says which. Once the home has moved, the project Paseo still lists
  for its old location can be removed.

- **The board hides columns with nobody in them.** Only the columns that have workers show, and on a
  wide screen they fill the space: up to three sit side by side, and more than three take two rows, with
  the extra one in the second row. On a phone the list simply skips the empty ones. When there is no crew
  at all, the board says so. The arrows that move a column skip over hidden ones, and a hidden column
  comes back in the place you gave it.
- **A worker that has finished waits in Idle, not Done.** When a worker reports it is done, its card now
  moves to the Idle column until the first mate lands the work and records it as done; only then does it
  reach Done. The card still shows what the worker said and anything waiting on your call. Before, a
  finished worker's card sat in Done beside work that had really landed, even while it was still waiting
  on a review or on you.
- **The first mate's instructions close a few gaps that let work stall or land badly.**
  - A worker no longer stops on "still working": it keeps going until it is done or really waiting on
    something, and one that stops anyway is nudged to carry on.
  - Before merging a pull request — even under a standing order such as merging green dependency
    updates — the first mate checks it again: it will not merge while a required check is still running,
    missing or failing, or when the pull request has changed since it showed it to you — then it shows
    you the new version instead — and it confirms the merge went through. It notes the pull request's
    address on the work, and which version it showed you, so it can tell.
  - Its regular check-in now looks at every pull request it is tracking. One you merge on GitHub is
    cleaned up and the work waiting on it starts; one you close without merging still holds work that
    never landed, so it asks you what to do with it rather than throwing it away. It also notices a worker
    that has stopped making progress in the middle of a task.
  - Each worker starts from the latest version of the project rather than a local copy that may be days
    behind.
  - It picks how hard each worker thinks for its task: less for clear, well-understood work, more for
    investigation or design, and never the maximum unless you ask for it.

  A home whose charter you have not edited picks this up on its own; if you have edited yours, the board
  offers the new one to compare.

### Fixed

- **Saving a file in the Files view keeps its permissions.** A script you could run — a watch, say —
  used to lose that after an edit and save, so the Watches card called it "not executable". It now stays
  as it was; a new file is created as before.
- **Changing a FirstMate setting no longer lets go of the first mate.** Saving one setting — the crew's
  model, say — quietly reset the others, including which agent is the first mate and where its home is,
  so the board could lose track of a first mate that was still running. A save now changes only the
  setting you changed.
- **A message you were typing to the first mate is still there when you come back.** Leaving Paseo for
  another app, putting the phone down, or letting the Mac sleep could clear the box, so a half-written
  message was gone by the time you returned. It now stays until you send it, for as long as Paseo is
  open.
- **Finished workers no longer pile up in Paseo's "Ready to review".** Every worker the first mate ran
  stayed in that part of Paseo's sidebar after it finished, as if you still had to look at it, even
  though the first mate had already read what it said. Once the first mate has read that a worker
  finished, the worker now moves to the Done section of Paseo's sidebar, as it would if you had opened
  it yourself. A worker that needs your permission or has failed still shows up for you as before, and
  your own agents are never touched.

## [0.1.1] — 2026-09-23

### Added

- **Your own first words to the first mate.** What a new first mate is told when you launch or restart
  it is now a file in its home, `data/opening.md`, beside your standing orders — change the wording,
  the language, or what it should do first. It starts as the message FirstMate has always sent, and
  your version is never overwritten.
- **The first mate's charter is yours to edit.** The instructions it works by now come from a file in its
  home, beside your standing orders. Leave it alone and it keeps up with FirstMate's own; change it and
  your version is kept. When FirstMate's charter changes after you have edited yours, the board tells you
  and opens the new one for you to compare, so you can bring over what you want.

### Changed

- **A clearer sign of work under way.** The Working column now shows a hammer, and steps still running in
  the chat and in Watch show a spinner that actually turns — the old sign was a spinner drawn standing
  still, which looked stuck.

### Fixed

- **Task titles on the board stay as you asked for them.** While finished work waited for your go-ahead,
  the first mate wrote its status into the title ("…, ready in branch …, awaiting approval to land"), and
  the card grew with it. The title now stays put, and what the first mate needs from you shows on the
  card as your call.
- **A card you opened closes again when its work moves on.** A worker finishing or starting again used to
  carry its card into the new column still open, with its buttons showing. Now it arrives closed — unless
  you were in the middle of something in it, like a message half-typed to the worker, which is kept.

## [0.1.0] — 2026-09-22

### Added

- **A first mate that runs a crew of agents for you.** Launch it from the new FirstMate panel in the
  sidebar and tell it what you need; it hands each task to a worker agent in its own git worktree,
  supervises it to the end, and brings you pull requests, findings, and only the decisions that are
  yours. Workers are ordinary Paseo agents you can open and read like any other.
- **A board of the crew** beside the conversation: queued, working, blocked, parked, done, failed and
  idle, with each worker's last word and its pull request. Steer a worker, interrupt it, end it, or
  have the first mate relaunch it, from its card.
- **`/fm`, `/bearings` and `/ahoy`** in any composer: talk to the first mate from anywhere, get a
  four-part catch-up on where everything stands, or a recap of what happened with every open decision.
- **See how full the first mate's memory is, and do something about it.** A meter beside the chat
  shows how much of its context window is used, as Paseo's own chat does. Compact it to free room, or
  restart it from scratch with the same settings; its records carry over, and the old conversation stays
  in Paseo's history.
- **Watch a worker without leaving FirstMate.** A worker's card opens beside its live activity — its
  brief, reasoning, every command and file edit with what came back, its plan and its replies — in
  place of the board, with the chat still beside it. Answer its questions and permissions right there.
- **A FirstMate tab** beside a worker's workspace and session, showing its card.
- **Answer the first mate's questions in the panel.** When it asks you to choose, or needs your
  permission or a plan approved, the question appears in the chat and you answer it there, without
  opening the first mate itself.
- **The first mate's files, in the panel.** Browse its home, read any file — its instructions, your
  standing orders, the backlog, each worker's brief and report — and edit and save it there. If the
  first mate changed a file while you were editing it, you choose which version to keep.
- **The first mate's home is easy to spot in Paseo's sidebar**: it is called FirstMate, with a ship
  for its icon, rather than "home" under a folder. A name or icon you give it yourself is kept.
- **Opening the panel marks the first mate as seen**, so its workspace in the sidebar reads as done
  rather than waiting for you, just as if you had opened the first mate itself.
- **Standing orders you write yourself**, in the first mate's home, which it reads every session and
  follows ahead of its own charter.
