# AGENTS.md

A Paseo plugin that adds a **FirstMate** screen: a conversation with one "first mate" agent
beside a board of the "crew" of agents it runs, each in its own git worktree. A Paseo-native port of
[kunchenguid/firstmate](https://github.com/kunchenguid/firstmate) — the agent distro — by way of
[ABorakati/paseo-firstmate](https://github.com/ABorakati/paseo-firstmate), which was a dashboard over
that distro's bash scripts and does not install on Paseo 0.9.

The repo root `AGENTS.md` covers what every plugin here shares: the per-folder npm layout, the
typecheck/reload loop, the client/server bundle split, and the constraints nothing catches at
compile time. This file covers only what is specific to `firstmate`.

## Orientation

| File                          | What it owns                                                                              |
| ----------------------------- | ----------------------------------------------------------------------------------------- |
| `index.server.ts`             | Wiring — the RPCs, the display settings document, the steer relay hook.                    |
| `index.client.tsx`            | Wiring — the screen, sidebar item, two panels, settings screen, ⌘K items, `/fm` `/bearings` `/ahoy`. |
| `shared/fleet.ts`             | Every RPC contract, the card/fleet shapes, the daemon config shape, and `CREW_LABELS`.     |
| `shared/settings.ts`          | The host settings document: column order and folds, the chat's width, the poll interval.   |
| `templates/`                  | **Every file the plugin writes into the home**, as Markdown laid out as it lands there, and the parts that go inside them. The first mate's behaviour is `templates/data/charter.md`. |
| `server/templates.ts`         | Finds `templates/` — through `paseo plugin ls`, since the compiled plugin cannot say where it lives — and reads it. |
| `server/charter.ts`           | Renders `AGENTS.md`: the charter's placeholders filled, under its heading note.            |
| `server/charter-file.ts`      | `data/charter.md`, the captain's copy it is rendered from: follows the plugin until edited. |
| `server/home.ts`              | The home directory: writes the charter and records, reads the backlog and project registry. |
| `server/backlog.ts`           | `data/backlog.md` → `BacklogItem[]`, `(actions: …)` included. Lenient, because an agent writes the file. |
| `server/suggestions.ts`       | `data/suggestions.md` → `Suggestion[]`, the board's next-step buttons, taking one out, and the dismissed list that hides it after. Lenient, likewise. |
| `server/crew-report.ts`       | A crewmate's closing status line (`done: PR …`) → state and text.                          |
| `server/fleet.ts`             | The board: first mate, crew by label, backlog, status lines → cards in columns.            |
| `server/mate.ts`              | Launching, adopting and releasing the first mate; carrying the captain's words to it.      |
| `server/crew.ts`              | Steer, interrupt, end, relaunch one crewmate; the relay that tells the first mate about a steer. |
| `server/turn.ts`              | The turn an `agent.turn.after` is about, read back from the agent's timeline.                     |
| `server/crew-seen.ts`         | Clears a crewmate's "finished" flag after a completed first-mate turn, and a `task-crew` worker's flag after its parent `task` agent completes a turn. |
| `server/watches.ts`           | The watch runner: the minute timer, runs, the queue, `<firstmate-watch>` notes, `watches.json`. |
| `server/watch-service.ts`     | The runner wired to Paseo: the kept Paseo handle, delivery to the first mate, the on/off switch. |
| `bin/fm-tasks`, `bin/fm_tasks/` | The Tasks command, in Python: records, moves, clones and the git safety rules; called by `server/tasks/`. See *Tasks records have one writer*. |
| `shared/tasks.ts`, `server/tasks/` | Tasks RPC contracts, `fm-tasks` runners, the new-task briefing (`briefing.ts`), ancestor instruction checks, model/Cheapskate lookup, `task-charter.md` open hook, shared-project desks, launch/queue/retry/delete/model-change/restart, the lifecycle buttons (`lifecycle.ts`), moving a task (`move.ts`), activity logging, `.index.md` writer, `.requests/` processor, read-only channel `notes.md`, worker merging (including connected hosts via `remote.ts`) and `workers/<name>/{brief,report}.md` previews, file preview, recurring task watches (`recurring.ts`), task notifications (`notifications.ts`), 30-minute stall tracker (`stall.ts`), and sweep (`supervise.ts`) (gated on Paseo 0.22+), repository RPCs (`firstmate.repos.*`), and `worktree.create.after` `repo-files/` copy (behind `useRepoClones`). |
| `client/tasks/` | The Tasks sidebar item (with `Needs you + To review` badge), channel list with **Add a task…**, **Suggested**, **Scheduled**, and `pr-watch` warning banner, channel modals, and task page (question action buttons, **Stalled** / **Nudge** card, Workers card with `report.md`/`brief.md` previews and remote host status, Start/Move to…/Pause/Resume/Done/Reopen, the `⋯` menu (`lifecycle.tsx`), Try again/Delete/Change model/Open in Paseo, read-only channel notes, embedded `<AgentChat>` for live tasks). |
| `server/watch-files.ts`       | `watches/`: which files are watches, their `schedule:` and recurring-task lines, seeding the built-ins. |
| `server/watch-schedule.ts`    | A crontab line → `Schedule`, whether a local minute matches it, and the next run. Pure.    |
| `server/watch-run.ts`         | One script run: its own process group, a timeout, stdout capped, stderr's tail.           |
| `server/send.ts`              | Sending to an agent without interrupting its turn where the provider allows (`"steer"`).   |
| `shared/attachments.ts`       | What the captain can attach: the message's shape, image-or-file by Paseo's rules, the size cap. |
| `server/uploads.ts`           | An attached file written to `$PASEO_HOME/uploads/`, described as Paseo's `uploaded_file`.     |
| `server/cli.ts`               | `paseo stop` and `paseo project rename`, for what the SDK does not have.                   |
| `server/home-name.ts`         | Names the home's project and workspace "FirstMate" instead of the folder's "home".         |
| `server/daemon-session.ts`    | One raw session request over the plugin's channel: clearing an agent's attention.          |
| `server/config.ts`            | `$PASEO_HOME/plugin-data/firstmate/config.json`, read on every call; the default home.     |
| `server/data-dir.ts`          | `$PASEO_HOME/plugin-data/firstmate/`, and moving the plugin's files out of `plugins/`.     |
| `server/serialize.ts`         | Runs the config update and each home file's save one at a time, per file.                  |
| `server/host-types.ts`        | Paseo types projected out of `@getpaseo/plugin`; see the root AGENTS.md.                    |
| `client/fleet.tsx`            | The screen: header, banners, chat/board split, compact tabs, the shared fleet query. The header's version is `pluginVersion` on that query. |
| `shared/plugin-version.ts`    | `v` plus the version string the daemon read from `package.json`. Pure.                      |
| `server/plugin-version.ts`    | Reads `package.json`'s `version`. Beside the source in tests; `paseo plugin ls` once compiled. |
| `client/screen.ts`            | The screen's id, and the count of working and idle crewmates on its sidebar row. Pure.     |
| `client/sidebar.tsx`          | The sidebar item: the FirstMate row and its badge.                                         |
| `client/chat.tsx`             | The first mate's conversation, folded to the words, and the composer. Parley sits with Bearings and Ahoy. |
| `client/parley.ts`            | The Parley prompt, sent like a typed message. The draft is not touched.                    |
| `client/host-chat.tsx`, `host-composer.ts`, `parley-pill.tsx` | The opt-in host composer: `AgentChat` under our quick row, its gate and the Parley pill. |
| `docs/firstmate-voice-feasibility.md` | Why the plugin's composer has no dictation or voice-mode control, and what the host composer route gives and costs (Paseo 0.21.1). |
| `client/draft.ts`, `attachments.ts` | The unsent message and what is attached to it, kept on `globalThis` across reloads.  |
| `shared/files.ts`, `server/files.ts` | The home as files: list, read, write — confined to the home, saved against the version opened. |
| `client/files.tsx`            | The Files view: the home's folders, a text editor, a Markdown preview.                     |
| `client/open-file.ts`         | The file open in the Files view, and what a save changes about it. Pure.                   |
| `client/permission-card.tsx`  | What an agent is waiting on — a question, a permission, a plan — answered in the chat or in Watch. |
| `client/questions.ts`         | The question form's rules, ported from Paseo's own card. Pure.                             |
| `client/keyboard.ts`          | How far the on-screen keyboard covers a view, measured in window coordinates.              |
| `client/keys.ts`              | Enter sends, Shift+Enter is a new line — web and wide layouts only, as in Paseo. Pure.     |
| `client/transcript-rows.ts`   | Timeline entries → chat rows. Pure.                                                        |
| `client/board.tsx`, `card.tsx`| The columns, and one card with its actions.                                                |
| `client/card-answer.ts`       | A card's `(actions: …)` buttons and a held card's Answer box: what they send, the kept drafts. Pure. |
| `client/decision-lock.ts`     | One press per decision: options stay shut until what is asked changes (`decision-status.tsx`).       |
| `client/suggestions.tsx`      | The first mate's suggestions as buttons: a card on the wide board, a tab on a phone.       |
| `client/suggestion-removals.ts` | Which suggestions have a removal on its way, by label and prompt. Pure.                  |
| `client/suggestion-fold.ts`   | Whether a folded suggestion card cuts its text, measured against an invisible twin. Pure. |
| `client/watches.tsx`          | The Watches card: each watch's schedule, last run and output, and its on/off switch.       |
| `client/mate-send.ts`         | Sending to the first mate — Send, Bearings, Ahoy, Parley, a suggestion — one message at a time. |
| `client/crewmate.tsx`         | Watch: one crewmate's card beside its live transcript, in the board's place.               |
| `client/activity-rows.ts`     | Timeline entries → Watch rows, machinery kept: reasoning, tool detail, the latest plan. Pure. |
| `client/mate-controls.tsx`    | The context meter, Compact and Restart (with its confirmation), at the end of the chat's buttons. |
| `client/context-meter.tsx`    | How full the first mate's context is: Paseo's ring, built from views; the numbers in a tooltip. |
| `client/follow-end.ts`        | A streaming transcript that follows its end, brings a new request into view, jumps back.   |
| `client/launch.tsx`           | What shows before there is a first mate: launch one, or adopt a running agent.             |
| `client/panels.tsx`           | The workspace and agent panels: the crewmate's card beside its own tab.                    |
| `client/settings-screen.tsx`  | Settings › Plugins › FirstMate.                                                            |
| `client/markdown.tsx`         | A trimmed copy of `github-board`'s renderer, for the first mate's replies.                 |
| `client/markdown-parse.ts`    | The renderer's blocks, and the inline text in them — what `file-links.ts` walks. Pure.     |
| `client/file-links.ts`        | A reply's inline tokens, and the home files it names that the daemon (`firstmate.files.find`) says exist. Pure. |
| `client/type-scale.ts`        | Every font size, by role, at Paseo's default sizes; the one file to change when the theme carries Paseo's font setting. |
| `client/option-picker.tsx`    | A copy of `herald`'s searchable picker, for the model lists.                               |
| `client/web.ts`, `resize-handle.tsx` | The chat/board split's drag (a copy of `github-board`'s); the chat's file picker, paste and drop. |

## Paseo's composer instead of ours (`usePaseoComposer`, off by default)

`client/host-chat.tsx` renders the host's `AgentChat` (from `@getpaseo/plugin/client/ui`, 0.21+) under a row
of Bearings, Ahoy, Parley and `MateControls`, in place of `MateChat`, when the display setting is on **and**
the host exports the component (`usesHostChat`). That is the only way a plugin gets Paseo's mic and voice
mode, because dictation is inside the host `MessageInput` and no API returns its text. What `MateChat` does
that the host's chat replaces: the folded transcript, home-file links, the plugin's attach/paste/drop,
`drafts`/`pendingAttachments`, `PermissionCard`. `AgentChat` takes only `agentId`, `hostId`, `composer` and `testID`:
no slots, pills or footer of ours inside it, and the embed draws **no** `addComposerPillItem` pills (the
host reserves its pill track for the pane surface only), so our Parley button stays in `HostMateChat`'s row.
Parley is also a pill (`client/parley-pill.tsx`) for the first mate's own *real* agent tab; it is layered so
that with the setting off, or on another agent's tab, no fleet poll or sender is built. Sends differ: ours use
`activeTurnBehavior: "steer"` (`server/send.ts`), the host composer uses Paseo's interrupt/queue. `HostMateChat`
pads itself by `useKeyboardOverlap`. The 0.22.4 source says the embed does move for the keyboard (see
**Phones**), so this is likely a second shift; not checked on a device, remove it if the captain sees it. Keep `MateChat` the default until the captain says otherwise.

## The plugin never dispatches a crewmate

The first mate does, with **Paseo's own MCP tools** — `create_workspace` for the worktree,
`create_agent` for the crewmate, `send_agent_prompt` to steer, `archive_agent` to clean up. The plugin
gives it a home and a charter, starts it, carries the captain's words to it, and draws the result.
That was ABorakati's rule too ("the plugin deliberately does NOT dispatch crewmates itself"), and it
keeps authority in one place: the first mate owns intake, the brief and the backlog.

What that costs:

- **Paseo's agent tools must be on** — `daemon.mcp.injectIntoAgents`, **off by default** in Paseo. The
  board reads it through `paseo.config.get()` and offers a button that patches it on. A session gets
  its tool set when it starts or resumes, so a first mate launched before the switch needs a reload.
- **The charter is a contract with a model, not with code.** A weaker model can misuse the tools — a
  Haiku first mate on the test daemon tried to run `mcp__paseo__list_agents` as a shell command — which
  is why the charter names the tools and says outright that they are never shell commands.

## Supervision is Paseo's, not ours

FirstMate's "zero-token supervision" was a bash watcher sleeping on status files. Paseo already has it:
when an agent creates or prompts another through the MCP tools with `notifyOnFinish` (on by default
for agent-scoped calls), the daemon sends the creator a `<paseo-system>` note when the child finishes,
errors, is closed or asks for a permission — with the child's last message, delivered with the same
`activeTurnBehavior: "steer"` described under *Sending without interrupting*. The charter tells the first
mate to keep it on and to read the crewmate's **status line**, the last line of that message.

Two gaps, and what fills them:

- **A turn the captain started from the board** was prompted by nobody Paseo knows to notify.
  `registerSteerRelay` remembers each steer (`CaptainSteers`, in memory, an hour at most) and sends
  the first mate a `<firstmate-board>` note with what was said and answered — on the first
  `agent.turn.after` whose turn **contains** the steer as a user message, and never on a cancelled
  one. The event carries no history (its `timeline` has been empty since Paseo 0.13, and off the SDK's types since 0.16), so
  `server/turn.ts` reads the latest whole turn back, only while a steer is waiting. The first turn to end is not always the answer: the one that was running may end first, and a
  provider that cannot steer cancels it. A steer whose send failed is taken back, so it is never
  relayed as said.
- **Nothing wakes a first mate whose crew went quiet.** The charter has it keep one `create_heartbeat`
  while work is under way.

The notification watches once per prompt. A crewmate prompted by hand in its own tab is not watched
by anyone; the heartbeat is what catches it.

## A handler's Paseo handle closes when it returns

Paseo (seen on 0.23.3) gives each RPC handler its own `context.paseo`, acting as the calling account, and closes it
when the handler returns: any later call throws `Caller-scoped context.paseo cannot be used after its
handler returned`. Hooks get the plugin's own handle, `server.paseo`, which stays open. So anything that
runs on after the call — a handle kept for a timer, a briefing, a title, a queue drain, a move — takes
`lastingPaseo(server, paseo)` (`server/lasting-paseo.ts`; in `server/tasks/`, `hooks.lastingPaseo`). What
the handler awaits stays on the caller's handle. The SDK this plugin is built against does not declare
`server.paseo`, and typechecking says nothing when a handle is kept; `server/tasks/lasting-paseo.test.ts`
closes handler handles the way Paseo does, so put a new background path there. `nameHomeOnce` does not
await and still uses the caller's handle, so naming the home's workspace can fail there.

## Sending without interrupting

`PaseoAgentHandle.send` **interrupts a running turn by default.** For the first mate that is wrong — it
may be halfway through a dispatch — so `server/send.ts` sets `activeTurnBehavior: "steer"`, which the
SDK declares since 0.11 (`PaseoAgentSendOptions` is the daemon client's `SendMessageOptions`); 0.9's
handle passed it through undeclared. Everything the plugin sends goes through it.

"Steer" is only as gentle as the provider. The message joins the running turn where the provider
can take one mid-turn; where it cannot, the daemon's `steerOrReplaceActiveTurn` **cancels** the turn
and starts a new one from the message. That is the same path Paseo's own finish notifications take,
so it is no worse than what the first mate already lives with, but it is not a guarantee — and it is
why the steer relay above cannot assume the first `agent.turn.after` after a steer is the answer to it.

## The crew is found by label

The charter tells the first mate to create every crewmate with the labels in `CREW_LABELS`
(`firstmate.role=crew`, `firstmate.task`, `firstmate.kind`, `firstmate.project`), and the board lists
`agents.list({ filter: { labels: { "firstmate.role": "crew" } } })`. The charter imports the same
object, so the two cannot drift. A crewmate created without them is invisible to the board, which is
the first thing to check when the board is empty and the first mate says otherwise.

A card joins a crewmate to its backlog line by the task label, or by the `(agent: …)` the line records;
whatever is left on either side is a card of its own.

**The first mate itself is found only by `config.mateAgentId`.** It is labelled
`firstmate.role=first-mate` at launch, for `paseo ls --label`, but the label is not consulted: the SDK
cannot take a label off, so falling back to it would bring a released first mate straight back.

## Status lines are read on the daemon, cached by `updatedAt`

`ReportCache` fetches a crewmate's timeline tail only when its `updatedAt` has moved and it is not
mid-turn, so a poll every few seconds costs one agent listing and nothing else while the crew is
quiet. `closingText` joins the assistant messages at the very end — a streamed reply arrives in pieces
that split anywhere, even mid-word — and `parseCrewReport` looks for the status line only in the last
few lines, so "the build is done: …" earlier in a message is not a report.

Columns: a pending permission, an error or a running turn win (blocked, failed, working); once the
turn has ended the status line decides; an ended turn with no status line is **Idle**. So is a
`done:` or `resolved:` one: **Done** is for work the backlog records as Done, and a crewmate that has
reported done is still alive and In flight until the first mate lands it and moves the item. Its card
keeps the status line and the item's hold, so "Done: PR …" still reads on it from the Idle column.

The board draws only columns with a card in them, folded or not (`board.tsx`); the wide layout puts
the shown ones in `boardRows` — one row up to three, two past that, the extra in the second — after
the suggestions card when there is one (`boardItems`), which counts as a column there but never folds
or moves. The saved
`columnOrder` still holds all seven. A header's arrows reorder the *shown* columns (`moveColumn` with
`shown`): the moved column hops past any hidden neighbour to land beside the next shown one, and the
hidden ones keep their place relative to each other, so a press always moves something on screen and
no column's slot is lost while it is empty.

## The first mate is told it lives in Paseo

Charter §0 says what the first mate cannot work out for itself: that it runs inside Paseo, and that
Paseo — not its memory or its records — is where the captain's projects, workspaces, agents,
providers and schedules are. It names both ways in: the MCP tools for acting on the crew, and the
`paseo` CLI for looking things up, with the exact commands. Without it a first mate asked "which
projects do you know?" answered from `data/projects.md` alone. So the registry now holds only each
project's delivery mode; which projects exist is `paseo project ls`.

The crew is listed with `paseo ls -g --label firstmate.role=crew`, not the MCP `list_agents`:
that tool defaults to the last 48 hours and 50 agents, and a crewmate older than that would silently
drop out of the first mate's view. Agents get `PASEO_CLI`, `PASEO_HOME` and their own
`PASEO_AGENT_ID` in their environment (seen on 0.9.1), which is what the charter points at.

## The templates

**No text the plugin writes into the home, or says to the first mate, lives in code.** Parley is
the exception: its prompt is the constant `PARLEY_PROMPT` in `client/parley.ts`, because the button
sends it the way Send sends typed words (`firstmate.mate.ask`), not as a daemon template. `templates/`
holds, in three places:

- **The home's files**, laid out as they land there — `AGENTS.md`, `icon.svg`, `data/captain.md` and the
  other records, `data/charter.md` with its note, `data/charter.new.md`, and `watches/` with the built-in
  watches and the folder's README.
- **`parts/`** — the sentences that fill `{{crewProviderRule}}` and `{{crewModeRule}}` in the charter, one
  for a setting left open and one for a setting chosen.
- **`messages/`** — everything the plugin sends the first mate: the note a restart adds after the opening,
  the Relaunch request, the note relaying a Steer (with the words for an answer that was too long or
  never came), and Bearings and Ahoy, each with a second form for words typed after `/bearings` or
  `/ahoy`. A template cannot branch, so a message that reads differently when something is missing is
  two files. Bearings and Ahoy are worded on the daemon — the app cannot read the plugin's files — so
  the buttons, ⌘K and the slash commands send `firstmate.mate.command` with the command's name and what
  followed it, and `commandText` picks the template. A watch message has no wrapper: it is `watch-output.md`
  and `watch-failed.md` blocks one after another, led by `watch-dropped.md`'s self-closing
  `<firstmate-watch-dropped count="N"/>` when a full queue dropped some.

`TEMPLATES` in `server/templates.ts` names every one, and `templates.test.ts` fails if the folder and that
list disagree, or if `package.json` stops shipping the folder (`files` names it; a top-level directory it
does not name is silently left out of the npm package).

HTML comments in a template are notes for whoever edits it. Where a template becomes a message or a part
of another file, `withoutNotes` leaves them out, so each part and message starts with a note saying where
it goes and what its placeholders are;
where a template is copied into the home as a file, its notes go with it and speak to the captain.
Placeholders are `{{name}}` throughout, filled by `fill` in a single pass, which leaves any name it was
not given alone and never reads a filled-in value for placeholders — a crewmate's answer relayed through
a Steer can say `{{title}}` and arrives as written.

**Finding the folder is the one hard part.** Paseo compiles the server half into one CommonJS script and
evaluates it from memory: `import.meta` is an empty object in it (esbuild's CommonJS output), the process
runs in the daemon's directory, and nothing in the plugin API names the plugin's. The daemon knows, and
`paseo plugin ls --json` says — the folder of a directory install, and for an npm install the package
itself, inside the daemon's `node_modules` — so `templatesDirectory` asks it, once per process, through the
same CLI lookup as `paseo stop`. In the tests, where the code runs from its own files, `import.meta.url` is
real and the folder beside it is used. A failed lookup is not kept; the next call tries again.

Templates are read once per process, so a changed template reaches a home in use on the next reload, and
only as far as the home takes it: the charter is re-rendered, an untouched `data/charter.md` follows, and a
record the home already has is never rewritten.

Checked on a throwaway 0.9.1 daemon from the packed tarball, unpacked and installed as a directory: a home
got every file, `AGENTS.md` with no placeholder left; and on the real daemon a reload rendered the same
`AGENTS.md`, byte for byte, as the charter held in code before the move. An npm install of 0.1.0 lists its
`path` as the package folder in the daemon's `node_modules`, where `templates/` ships from 0.1.1.

## The home

`server/home.ts` writes `AGENTS.md` (the charter, **rendered from `data/charter.md` on every launch,
every settings save, every plugin start and every save of that file in the panel** — it names the crew's
model, and a charter change should reach a home in use without a relaunch; a running first mate still
has to be asked to re-read it) and creates `data/captain.md`, `projects.md`, `backlog.md`,
`suggestions.md`, `suggestions-dismissed.md`, `learnings.md` and `opening.md` only when missing, so a relaunch never loses a record. `data/captain.md` is the
captain's to edit and outranks the charter below its hard rules; that is where customisation that
should survive an upgrade goes.

**The default home is `$PASEO_HOME/plugin-data/firstmate/home`**, and it used to be
`$PASEO_HOME/plugins/firstmate/home` — Paseo's install root, deleted by `paseo plugin remove` (see the root
AGENTS.md). `migrateLegacyFiles` (`server/config.ts`) moves the config on start, and the old default home
only when nothing knows it by path: not while a first mate is aboard in it, since the agent keeps working
in the directory it was launched in, and not while `projects/` holds clones, which are Paseo projects and
registry entries by absolute path (and the roots of their crewmates' worktrees). Nor when the settings
name that very directory as the home. A home that has to stay is used where it is — `defaultHome()`
prefers it while `plugin-data/` has none — and the reason is logged on every start. A home the config
names elsewhere is never touched. The config and the home are each used from wherever `dataPath` finds
them, so one that failed to move keeps working where it is and moves on a later start. Once the old home has moved, the Paseo project
still registered at its old path is left for the captain to remove.

There is **no `CLAUDE.md`**. Claude Code and Codex both read `AGENTS.md`, and a `CLAUDE.md` importing
it risks the charter twice in every turn. The opening asks the agent to read the file if it is not
already in its instructions, for a harness that reads neither.

**The opening is the captain's.** A new first mate's first message — what it is told at launch and at
restart, before the captain has said anything — is `data/opening.md`, written once with the plugin's own
wording (`templates/data/opening.md`) and read at every launch by `readOpening`. It is a file
in the home rather than a setting because it sits with the captain's other records, is edited in the Files
view, and survives an upgrade. HTML comments are notes to the captain and are left out, which is where the
file explains itself; a file with nothing else in it — emptied, or deleted and not yet rewritten — gives
the template's wording, so a first mate is never started with nothing to act on. A restart appends its
note (`templates/messages/restart-note.md`) after it: the heartbeat that note asks for is not optional, so it does not depend on
what the captain wrote. The charter's records table marks the file as the captain's, so the first mate
leaves it alone. An existing home gets the file on the next plugin start, like any missing record.

**The charter is the captain's to edit, too.** `AGENTS.md` is rendered, so an edit there is lost at the
next reload; it is rendered from `data/charter.md`, which starts as `templates/data/charter.md` — the
plugin's charter under a note — and is the file to edit. The note lists the placeholders and records a fingerprint of the
plugin charter the copy was taken from, and that fingerprint is how `syncCharter` (`server/charter-file.ts`)
tells the two cases apart when a new plugin version changes the charter:

- **Untouched** — the copy still matches its fingerprint, so the captain never edited it. It is replaced
  with the new charter: a home nobody customised keeps getting the plugin's improvements.
- **Edited** — the captain's text is kept and rendered. If the plugin's charter has changed since the
  version the edit started from, the new one is written beside it as `data/charter.new.md` and the board
  shows a notice with **Compare**, which opens that file in the Files view (`firstmate.charter.compare`
  writes it first, so it is there even for a copy the sync has not seen yet), and **Done**, which moves the
  fingerprint on and removes the file (`firstmate.charter.acknowledge`). Done restores the note if the
  captain deleted it; a copy without one counts as edited from nothing, so every plugin charter is news
  to it.

An emptied or deleted copy goes back to the plugin's charter. HTML comments are notes, left out of both
`AGENTS.md` and the comparison, so the fingerprint is of the words alone and a note of the captain's own
does not count as an edit. The board reads the state on every poll (`readCharterState`, one small file);
only a sync or the two calls write. The charter's records table tells the first mate that both files are
the captain's.

The backlog format is the contract between an agent and `server/backlog.ts`. Changing one means
changing both, and the parser stays lenient: unknown groups are ignored, a line it cannot read is
skipped, and `(since …)` is accepted without the colon because that is how the charter spells it.

**A title never changes** (charter §2). In the demo dry run a first mate waiting for the word to land
two local branches wrote "…, ready in branch fm/…, awaiting captain's approval to land" into both titles,
and the cards grew with them. The charter now says where status lives — the section, the crewmate's
status line, and `(hold: …)` for anything waiting on the captain, which the card already shows as
"Captain's call".

## Watches run on the plugin's own clock

A watch is an executable script in the home's `watches/` folder that declares a crontab schedule in a
comment near its top (`server/watch-files.ts` says exactly which files count, and `templates/watches/README.md`
is the captain's documentation, env vars included). `WatchRunner` (`server/watches.ts`) ticks on every
minute's boundary and runs whatever is due, enabled and valid. Paseo's own schedules are no use here: each
fire prompts an agent, and a watch's usual run should cost nothing. The schedule is read in the daemon's
local time, and a minute the daemon missed is not made up.

**Output goes to the first mate only between turns.** Non-empty stdout is queued; a flush sends the whole
queue as one message, from `templates/messages/watch-*.md`, through `sendWithoutInterrupting`. It waits
while the first mate is `running` or `initializing`, or absent, and asks Paseo afresh before every send —
never assumes, since a note sent into a newer turn can replace that turn where the provider cannot steer.
The first mate's own `agent.turn.after` tries the queue 1, 5 and 15 seconds later (`flushAfterTurn`: its
snapshot can still say running for a moment, and a crewmate's finish note may start a turn at once), and
every tick tries again. The queue holds `MAX_QUEUED` and counts what it drops, and one message holds at
most `MAX_MESSAGE_CHARS` (32,000), tags included: `fitWatchNote` keeps the newest blocks that fit and drops
the oldest whole, counting them in the same `<firstmate-watch-dropped>` tag and marking their watches
`dropped` on the card. The newest block always goes — two blocks at the 16,000 cap come to a little over
32,000 with their tags and marker, so only one is certain. **A run is one block**,
everything it printed, never a turn per line, and **a message carries nothing of the plugin's** — just
`<firstmate-watch name=… ran=…>` blocks one after another, oldest first, with the plugin's own facts
(a `failed=` block, a leading `<firstmate-watch-dropped count="N"/>`). How output is to be
read is the script's to say: charter §7 has the first mate take a script's own instructions as the
captain's, since the captain approved the script, and what it marks as quoted from others as information
only, so a script that relays outside text has to mark it (`pr-watch` prints its own line saying the
text it takes from GitHub — titles, check names, reviews, comments — is other people's, and prints every
piece of it JSON-quoted, so a hostile title cannot pass for a line of the script's own).

Two defences keep a watch message honest, and both are needed:

- **What a script prints cannot write a tag.** `quoted` (`server/watches.ts`) turns the `<` of anything
  tag-shaped into `&lt;`, stdout and stderr alike — not only the watch's own tags but `<firstmate-board>`,
  `<paseo-system>` and whatever envelope comes next, since the charter tells the first mate to trust
  those.
- **The chat folds only what the plugin sent.** A watch message goes out with a `messageId` starting
  `firstmate-watch-` (`WATCH_MESSAGE_ID_PREFIX`), which the daemon records as the timeline item's
  `clientMessageId` (`agent-prompt.ts` in Paseo). `watchSummary` (`client/transcript-rows.ts`) folds a
  message into one line naming the watches only when it carries that id and is watch-shaped; the captain's
  words, even a pasted watch block, stay as they are. A timeline rebuilt without the id shows a watch
  message in full rather than hiding anything. `<paseo-system>` and `<firstmate-board>` notes are still
  recognised by their text alone.

**The timer keeps a handle that outlives its call.** `server/watch-service.ts` takes one from
`firstmate.fleet.load`, the toggle RPC, or any agent's `agent.turn.before`/`agent.turn.after`, and keeps
`lastingPaseo` of it (below). Until then, after a plugin start, watches run and their output waits.

What the card shows and the queue itself are in `$PASEO_HOME/plugin-data/firstmate/watches.json`, so a
reload neither loses an output the script has already moved past (the PR watch's baseline has advanced)
nor reports a failure twice. A failure — non-zero exit, timeout, a script that will not start — is queued
once, with stderr's tail, and marks the watch `failing` until a run succeeds; its stdout is not sent. A
run is its own process group (`detached`), so a timeout's SIGTERM, and SIGKILL two seconds later, reach its
`gh` — the SIGKILL fires even when the script itself has exited, since a child that ignores SIGTERM and has
closed its pipes outlives it. A plugin stop aborts running scripts the same way, and starts nothing after,
even from a tick already under way (`runWatchScript` checks an already-aborted signal before spawning). A watch still running when it is due again is
skipped, not queued.

**On and off is the daemon's config** (`disabledWatches`), not a settings document: the runner acts on it,
and a toggle from the card is `firstmate.watch.toggle`, read and written under `serialized` so two quick
presses cannot undo each other. The script is never touched.

**Built-in watches follow the plugin until edited**, like `data/charter.md`: each carries a
`firstmate-watch <fingerprint>` comment, and `seedWatches` (on `prepareHome` and every tick) rewrites an
untouched copy of an older version and keeps an edited one — the card says when the plugin's has moved on,
and deleting the file takes it. A deleted built-in is written again, which is why the card's switch is the
way to silence one. `pr-watch` is Node, with only dynamic `import()`s, so it runs whether Node treats the
extensionless file as CommonJS or ESM; its test (`server/pr-watch.test.ts`) seeds it into a temporary home
and runs it against a stand-in `gh` on a `PATH` of its own. It skips the backlog's `## Done` section,
subsections included, and comments by the account `gh` is logged in as — the crew's and the captain's own.
It has to finish inside the runner's two minutes, so it looks up four pull requests at a time, starts none
after a 70-second budget, and takes the least recently checked first, saving what it checked: a long or
slow backlog is covered over a few runs instead of timing out on every one.

The card sits after the columns in `boardItems`, and on a phone at the foot of the Crew tab rather than in
a tab of its own: it is looked at now and then, and a fifth tab does not fit a phone's width. A watch's
name opens its script (`watchPath`, the same `watches/` the server reads) through the surface's `openFile`,
the charter Compare's way into the Files view: the Files tab on a phone, the right-hand pane otherwise.

## Suggestions are the first mate's, and a press sends one

`data/suggestions.md` is what the captain might do next — `- <label> :: <prompt>`, one per line — and
the first mate rewrites it whenever that changes (charter §2 and §9). The board reads it with the fleet
on every poll (`parseSuggestions`): notes are left out, a line without a label and a prompt either side
of the first `::` is skipped, and at most `MAX_SUGGESTIONS` are kept. Nothing in code writes a
suggestion; an empty or missing file draws no card and no tab.

The one thing code does to the file is take a suggestion out, for a card's trash button
(`firstmate.suggestion.remove`, `removeSuggestion` in `server/home.ts`). It is found by the label and
prompt the board showed, not by position, because the first mate may have rewritten the list since the
board loaded it. Parsing and removal share one scanner (`scan` in `server/suggestions.ts`) that takes
notes out of the whole text, as the board always has, while remembering each visible character's
offset in the file: a note that splits a suggestion across lines is read the way the board reads it,
and removal deletes only that suggestion's own characters and its line break, never a note's bytes —
deleting the whole physical line could take a `<!--` with it and bring what the note hid onto the board.
A suggestion the file no longer has writes nothing. The write is `replaceTextIfUnchanged` in
`server/files.ts`: confined to the home, staged and renamed, and refused with `FileChangedError` unless
the file still reads exactly as it did — by content, since two writes in one millisecond share an
mtime — checked before staging and again just before the rename. A refusal is the first mate writing
at the same moment, and the removal starts over from its version, `REMOVE_ATTEMPTS` times at most. A
write landing between that last check and the rename is still lost: a rename cannot compare and swap.
The Files view's own saves get the same second check, by modification time as before. The RPC answers
with the list left, which the board puts in the fleet query at once.

**A removal is remembered, because deleting the line alone does not stick.** The first mate rewrites
the whole file from its records, and nothing in them said the captain had removed a suggestion, so one
kept on the backlog came straight back, again and again. So before the line goes, `recordDismissal`
appends it to `data/suggestions-dismissed.md` as `- <label> :: <prompt> (dismissed YYYY-MM-DD)`, the
newest `MAX_DISMISSED` (50) kept and each prompt once, by its latest dismissal, written the same staged,
compare-before-rename way and started over when two removals race. The board leaves out of
`data/suggestions.md` any suggestion whose prompt matches a dismissed one, whitespace collapsed, before
counting to `MAX_SUGGESTIONS`, and never edits the file to do it. Recording comes first, so a removal that
then fails still hides the card. Charter §2 has the first mate read the file before every rewrite, never
write a dismissed suggestion again, and say in new words what changed when one should come back — a new
pull request, new commits, a new decision — which the board shows, since the prompt no longer matches.
The file is a record from its template, so an existing home gets it on the next plugin start, and the
captain lets a suggestion back by deleting its line there. **bb's FirstMate keeps the same file in the
same line shape**; change one only with the other. Pressing a card is acting on it, not dismissing it:
the send never reaches this code, so nothing is recorded.

On the card, the trash is a sibling of the send `Pressable` rather than inside it, so pressing it can
never press the card. A removal on its way shuts that card by label and prompt, not position
(`client/suggestion-removals.ts`), since a poll can move it; identical twins wait together, and the gate
is checked synchronously, so two presses before a redraw start one removal. The gate is in module scope,
like the send gate, because the list unmounts on a phone's tab switch and on the wide layout's board/Files
switch while a request can still be out.

A button sends its prompt to the first mate at once, and brings the chat into view to show it go out:
the First mate tab on a phone, the chat unfolded on a wide layout. The draft is not touched. The send is
the chat's own: `useMateSender` (`client/mate-send.ts`) is what Send, Bearings and Ahoy go through too,
so a suggestion is the same `firstmate.mate.ask` with the same failure toast, the transcript echoes it
like a typed message, and a first mate mid-turn gets it the way `server/send.ts` delivers any message.
The sender's gate — one message on its way at a time — is per first mate in module scope, not in the
chat's state, because the surface's buttons and the chat both read it, and a phone switching tabs
unmounts the chat mid-send; the buttons are disabled while it is shut, and a double press that gets in
before the re-render is refused by it. A phone left on the Suggestions tab when the list empties shows,
and then switches to, First mate.

Only a card's main button sends. The chevron that opens the whole suggestion and the trash are its
siblings, not its children, so neither can press it. The chevron shows only when the folded card cuts
its label or prompt, and React Native cannot say that portably — `onTextLayout` is absent on the web
renderer and reports the whole text on iOS — so the card lays the same text out unclamped, invisible
and at the same width, and compares the two `onLayout` heights (`client/suggestion-fold.ts`). Until both
are in, the chevron shows.

## A held card answers the captain's call

A backlog line can carry `(actions: <label> => <prompt> | …)`, the captain's likely answers, which
charter §2 has the first mate write on every `(hold: …)` item. The card draws each as a button under
"Captain's call" — on any card that has them, held or not, open or folded — and a held card adds an
Answer box that sends `<id> — <title>: <typed text>` (`answerText`). Both go through the board's
sender, the one a suggestion uses (`MateAsk`, built from `useMateSender` in `fleet.tsx` and in the
panels), so they share its one message at a time, its failure toast and the chat coming into view.
An answer lives in the chat's draft store on `globalThis` (`answerKey`), since a card remounts when it
changes column and a phone's send swaps the board for the chat. It stays in the box, which is disabled
while any message is on its way, until the daemon has taken it, and is cleared then (`submitAnswer`'s
`onSent`) whether the card is mounted or not; a failure leaves it to send again. Clearing as the send
started and putting it back on failure was the first version; the disabled box is bb's fix for its
review's finding that words typed while an answer was on its way were wiped when that answer landed,
on the card or, after a send navigated away, on the way back. In the panels, where no chat is in view, a toast says it went.

**The Answer box is outside the card's `Pressable`**, at the card's foot. react-native-web fires a
`Pressable`'s `onPress` from the DOM `click`, which bubbles up from a `TextInput` inside it, so a click
into a box inside the card opened or folded the card (checked in Chromium through react-native-web). A
`View` claiming the responder does not stop it. A button inside is fine — an inner `Pressable` takes the
click. The Steer and Relaunch boxes are still inside, and on a compact web layout, where they are not
focused for you, clicking into one folds the card and hides it.

The field is the one backlog group whose value may hold parentheses and URLs, so `takeActions`
(`server/backlog.ts`) takes it out of the line before anything else is read. Only an `(actions:` outside
every other parenthesis is a field — one inside `(hold: …)` or a note is that group's text, and a stray
`)` outside any group is ignored. It runs from `(actions:`, any case, to its matching `)`; a backslash makes `\`, `|`, `(` and `)` literal and is kept before
anything else (`C:\Users`); every unescaped `|` separates buttons, spaced or not; a button splits at its
first ` => `, and one with no arrow, label or prompt is skipped. An unclosed field runs to the end of
the line and gives no buttons, and only the first field gives any — later ones are taken out all the
same. **bb's FirstMate (`firstmate-crew` in gpambrozio/bb-plugins) parses the same field with the same
function and the same tests, and its charter paragraph is the same text**; change one only with the
other.

## The home is called FirstMate in the sidebar, with a ship for its icon

Paseo names a project and its workspace after their directory, and the default home is
`…/plugin-data/firstmate/home`, so the sidebar said "home" twice under a generic folder icon. `nameHome`
(`server/home-name.ts`) calls both "FirstMate" — the workspace through the SDK's `setTitle`, the project
through `paseo project rename`, since the SDK has no call for it. It runs on every launch and restart,
and — for a first mate launched before this existed — once per plugin process from the board's first
`firstmate.fleet.load`, only when the first mate works in its home (an adopted agent's workspace
elsewhere is not the plugin's to name).
A title or project name the captain set is kept, and the project is renamed only when its root is the
home itself: a home chosen inside another project keeps that project's name. A failure is logged and
never fails the launch or the board.

**The icon is a file, not a call.** Paseo looks for an icon in every project's own folder — `favicon.svg`,
`favicon.png`, `icon.svg`, `icon.png` and more, in `public/`, `assets/` and the like first and then the
root, square and 32 KB at most, an SVG taken as square (`project-icon.ts` in Paseo) — and shows it unless
an icon was uploaded in the project's settings. So `prepareHome` writes `icon.svg` into the home when it is
missing: the plugin's own sidebar ship, white on blue, 640 bytes (`templates/icon.svg`). The captain can
replace it, in the Files view or on disk, or upload one in Paseo, which wins. An earlier build set the icon
with the daemon's internal `project.icon.set.request` instead; a project it reached keeps that upload until
it is reset to automatic in the project's settings.

Checked on a throwaway 0.9.1 daemon: a launch made both "FirstMate", Paseo served the home's `icon.svg` as
the project's icon with no custom icon set, and with the project reset to its directory name, a plugin
reload and one board load named it again.

## Interrupting needs the CLI

The handle has no cancel. `server/cli.ts` runs `paseo stop <id> --home $PASEO_HOME`, preferring
`PASEO_CLI` — the daemon hands its plugins the path of the CLI it shipped with (seen on 0.9.1) — and
falling back to `PATH` and the usual install directories.

## Questions and permissions are answered in the chat

When the first mate asks the captain something (Claude's `AskUserQuestion`) or needs a permission, it
stops on a pending permission request. The chat draws each one at the end of the conversation and
answers it with `respondToPermission` from the client — the same call and payload the agent's own tab
sends, so nothing server-side is involved:

- **A question** (`kind: "question"`) is a form: one tab per question, options as radio buttons or
  checkboxes, a free-text box where the daemon added `allowOther`, and Dismiss / Next / Submit.
  `client/questions.ts` is a port of Paseo's `question-form-card-core.ts`, and the payload must stay
  identical to it: `allow` with `{ ...request.input, answers }` keyed by each question's **header**
  (the daemon re-keys them by question text for Claude), or `deny` with "Dismissed by user".
- **Anything else** is a card with the request's own `actions` as buttons, or Allow and Deny.

The request reaches the chat through the timeline: every timeline page carries the agent's snapshot,
pending requests included, and the request is itself a stream event, so it shows up with the next
re-read. The board's poll of the first mate (`updatedAt` and the pending count) is a second trigger for
a re-read, for a request the stream did not announce. The "waiting for your answer" banner now shows
only when the chat is out of sight — folded, or behind the Crew tab — with a button that brings it back.

Checked on a throwaway 0.9.1 daemon: a Claude agent's AskUserQuestion arrived in the timeline page's
snapshot with `allowOther` set, and answering it with `buildAnswers` got "I picked Blue." back.

## The screen and its sidebar row

Paseo 0.11 replaced the static sidebar row and the bare surface with `addScreen` and
`addSidebarHeaderItem`, and both keep the old id, `fleet` (`FLEET_SCREEN_ID`): the sidebar item's id is
the key Settings › Sidebar keeps its order and hidden state under, and a saved
`/plugin/firstmate/sidebar/fleet` link resolves to a screen of that id. The screen is titled
"FirstMate" — the old surface's header read "fleet" — and every way in — the sidebar, "Open FirstMate",
"FirstMate: bearings", `/bearings`, `/ahoy` — is `openScreen`. Two things Paseo draws differently for a
non-legacy item, and nothing here can change: the screen header has no ship, and Settings › Sidebar
shows a generic plugin icon.

The item (`client/sidebar.tsx`) is the one FirstMate row, with a badge in `trailing`: how many crewmates
Paseo still runs have their card in the Working or the Idle column (`activeCrewCount`), and no badge at
zero. It reads **the board's own fleet query** (`useFleet`) rather than an agent observation of its own:
the screen, the panels and the item share one cache and one poll, and the count agrees with the
board's columns. The cost is that the poll now runs whenever the app shows this host — before, only
while the screen or a panel was open.

A row per crewmate was tried and dropped after the captain used it: a backlog title is a sentence with
notes, and Paseo's row draws its label with no line limit, so the rows were paragraphs; one count says
what the sidebar needs to.

## Watching a crewmate

A card's **Watch** shows that crewmate in the board's place — the right-hand pane, or the Crew tab on a
phone — so the chat with the first mate stays beside it: its card, with the board's actions, and its
live transcript. Pressing *Crew* again, or the view's own back button, returns to the board; the
crewmate being watched is kept in module scope like the open tab. *Open in Paseo* is in the view's
bar, not on the card — the card's first action is the caller's (`CardOpener`), so the board says
Watch and the workspace panels, already beside the agent, say Open.

The transcript is `useAgentTimeline` on the crewmate, the tail of 200 projected entries, turned into
rows by `activityRows`. Where the chat folds the first mate's machinery away, this keeps it: reasoning,
every tool call with an expandable detail (a shell command's output from its end, an edit's diff, a
file's content from its start, all clipped to 40 lines), and only the **latest** plan, because each
update restates the whole list. Claude's task tools reach the timeline as that plan
(`claude/task-state.ts` in Paseo); Codex, OpenCode and ACP providers send it directly. `hasOlder` on
the page says when the tail is not the whole story, and the view points at Paseo for the rest.

Rows — here and in the chat — are keyed by their entry's `seqStart` (`rowKey`). The entry's end grows
while a tool call runs or a reply streams, and its position in the page shifts by one with every new
entry once the tail is full; a key built from either remounts the row, which closes an open tool
detail just as its output arrives.

A crewmate's pending questions and permissions are answered here exactly as the first mate's are in
the chat — `usePendingRequests` and `PermissionCard`, shared — and the transcript follows its end the
same way (`useFollowEnd`, also shared).

"At the end" (`isAtEnd`) is judged against the **shorter** of the live content height and the one
`onContentSizeChange` last reported. On the web that report waits for a ResizeObserver and a
`setTimeout`, while react-native-web's scroll-end event, 100 ms after a scroll settles, reads the live
height — so an event landing in between saw a reply that had grown but not yet been followed, decided
the captain had scrolled up, and the chat stopped following until they scrolled down by hand. Jumps
are instant for the same reason: mid-animation, every scroll event reads as away from the end. A round
button over the transcript's foot, as in Paseo's own agent view, goes back to the end while the reader
is away from it.

Checked on a throwaway 0.9.1 daemon: a Sonnet agent's projected timeline came through as prompt, shell
calls with their output, and replies, and the compiled client bundle carried the view.

## The home's files, in the panel

A Files view — beside the crew board on a wide layout, a third tab on a phone — lists the home folder by
folder and opens any text file in an editor, with a Markdown preview for `.md`. Three calls in
`shared/files.ts`, handled in `server/files.ts`, and a fourth for the chat:

- **Confined to the home, twice over.** A path is normalized and refused if it is absolute or climbs
  above the home; then it is resolved through symlinks and refused if it lands outside the home's real
  path — for a file about to be created, through its nearest existing ancestor. A clone under
  `projects/` can contain links to anywhere, and the panel must not follow them out.
- **Saved against the version opened.** The first mate writes these same files, so a save carries the
  modification time the editor opened the file at and is refused if the file has changed since; the
  editor then offers *Overwrite*, which sends `force`. A file that changes on disk while open and
  unedited is reloaded quietly, off the list's ten-second poll. A save is a temporary file renamed over
  the old one, so the first mate never reads half of it.
- **Text only, up to a megabyte.** A NUL byte in the first 8 KB marks a file binary; either kind is
  listed but not opened.
- **The chat links only what the daemon vouches for.** `client/file-links.ts` picks anything
  path-shaped out of the first mate's replies — plain text, inline code, a Markdown link's target,
  never a fenced code block; a `/` or an extension, a trailing `:line` dropped, at most 1024
  characters — and `firstmate.files.find` answers which are files, through the same confinement,
  absolute paths included when they sit under the home. One query for the whole conversation, the
  500 most recently mentioned paths, re-asked every 30 s so a file named before it was written
  becomes a link. Opening one unhides a hidden right pane. Captain's messages are plain `Text`, not the Markdown renderer, so they are not linked.

`AGENTS.md` opens with a note that the plugin rewrites it on every start, pointing at
`data/captain.md` for anything that should last. The open folder, the open file and its unsaved text
are kept in module scope, like the chat's draft, so a remount does not lose an edit in progress.

Errors from any RPC reach the app wrapped as `Request failed: … requestType=… code=…`;
`errorText` (`client/format.ts`) strips that, so the panel shows the handler's own sentence.

## Context, Compact and Restart

The chat's button row ends with how full the first mate's context window is, the way Paseo's composer
shows it: `lastUsage.contextWindowUsedTokens` over `contextWindowMaxTokens`, read from the agent snapshot
every timeline page carries (so it moves with the stream, and the board's poll re-reads it too), coloured
at Paseo's thresholds — a warning from 70%, danger past 90%. Paseo draws its ring in SVG, and
`react-native-svg` is not a module a plugin may import, so `ProgressRing` builds the same ring from views:
each half of the circle is an `overflow: hidden` clip holding a ring whose border is coloured on two
adjacent sides only — a rounded border splits its sides at the diagonals, so that is exactly half a ring —
rotated so the coloured half slides into view clockwise from the top. At 0% the fill is not drawn at all,
since its edge showed as a hairline on the seam. Rendered through react-native-web in Chromium at 0–100%
and at 14 points to check the angles; iOS and Android draw per-side border colours on a rounded view the
same way, but have not been looked at. No usage yet — before the first turn ends — draws nothing, as
Paseo's does.

The ring is all the row shows, as in Paseo; the numbers — the share, the tokens — are in a tooltip above
it. It opens on hover (`Pressable`'s `onHoverIn`/`onHoverOut`, the web renderer's) and toggles on a tap
where there is no pointer, a phone; a tap under a hovering pointer is ignored, or clicking the ring would
hide the tooltip being pointed at. The box has a fixed width because an absolutely positioned view is
measured against its parent, the 28-point ring, and would wrap to it. Checked in Chromium through
react-native-web, hover, click and leave.

- **Compact** (`firstmate.mate.compact`) sends `/compact`, the command Paseo's own composer sends; Claude
  Code (a root-only command there, and the first mate is a root agent), Codex and OpenCode each compact on
  it. It is a plain send and refused while a turn runs — the button is disabled then, and the daemon
  refuses too: a slash command must be a turn of its own, where a send would interrupt the running turn
  and a steer would bury the command inside it. The compaction's
  two timeline entries — started, finished — fold into one line (`pushCompaction`).
- **Restart** (`firstmate.mate.restart`) archives the first mate and launches a new one in the home with
  the live agent's model, mode and thinking — not the config's, since they can be changed in its tab and
  an adopted first mate has none there — and the opening followed by the restart note, which tells it it is
  taking over. Archived
  *first*, under the same lock as a launch, so two first mates never hold the helm at once; a launch that
  then fails leaves none, and says so. Archiving retires its heartbeat, because Paseo completes a schedule
  whose agent is archived; the conversation stays readable in Paseo's history. Refused mid-turn, like
  Compact, button and daemon both: a turn cut off halfway through a dispatch can leave a crewmate the
  records never heard of.

What a restart costs: **crewmates the old first mate started no longer wake anyone.** Paseo's finish
notification goes to the agent that created or prompted the crewmate and is dropped when that agent is
archived (`setupFinishNotification` in Paseo returns early for an archived caller), and archiving a first
mate also takes the parent label off its cross-workspace children — which is why Herald 0.5 announces
them from then on. The restart note and charter §7 tell the new first mate to keep a heartbeat while any
are in flight, which is how it finds out.

Checked on a throwaway 0.9.1 daemon with a Haiku first mate: 33,969 of 200,000 tokens after launch,
4,949 after Compact, and Restart archived it and brought up the same model and mode, with the config
pointing at the new one.

## Opening the panel marks the first mate seen

While the surface is mounted, a first mate flagged "finished" or "error" is cleared the way opening
it in Paseo clears it, so its workspace reads as done in the sidebar (`deriveAgentStateBucket`: an
idle agent without `requiresAttention` is `done`). The effect is keyed by the agent's `updatedAt`, so
a turn that ends while the panel is open is cleared too, and a failed clear is not retried until
something changes. A first mate waiting on a permission keeps its flag — Paseo's own "mark as read"
(`workspace.clear_attention`) skips those too, because the flag is the prompt to answer it.

The SDK has no call for it, so `server/daemon-session.ts` writes a `clear_agent_attention` session
message on the plugin's own IPC channel — the frame envelope the plugin's `DaemonClient` already
uses — and waits for the response carrying its own `requestId`. That is the protocol, not an
interface: a daemon that changes the message answers with a timeout, which is logged and costs
nothing. Only complete, valid session messages go this way; a malformed frame is a protocol
violation, and the daemon closes the socket every other call from the plugin rides on.

## A crewmate the first mate has read about leaves "Ready to review"

Paseo's sidebar puts a workspace in "Ready to review" while one of its agents has `requiresAttention`
set, which the daemon does on every running → idle transition (`attentionReason: "finished"`), and
leaves it there until someone looks at the agent. Nobody looks at a crewmate in Paseo — the first mate
reads about it in the `<paseo-system>` finish note — so without help every crewmate the first mate
ever ran piled up there.

**The note is not in any timeline a plugin can read.** The daemon drops every user message that is a
whole `<paseo-system>` envelope (`isSystemInjectedEnvelope` in Paseo's agent manager) before recording
it, so neither the agent's timeline nor `paseo logs` ever shows one, even though the provider's
own session holds every note. The first version parsed the notes out of the hook's timeline and so
never cleared anything. Checked on the live 0.9.1 daemon: the first mate's Claude session held 23 notes,
its Paseo timeline none.

So `server/crew-seen.ts` goes by time. It hooks **the first mate's** `agent.turn.before` and
`agent.turn.after`: when a first-mate turn *completes*, every crewmate the first mate created
(`firstmate.role=crew` and Paseo's own `paseo.parent-agent-id` set to the first mate — the note goes to
the creator) whose `attentionTimestamp` is no later than that turn's start is cleared, the same way
`markMateSeen` clears the first mate. The daemon sets the flag before it sends the note, and the note
either starts a turn or is steered into a running one, so a finish from before a turn started has
reached the first mate by the time that turn completes. A finish during a turn waits for the next one.
The first-mate hooks rather than the crewmate's own `agent.turn.after`, because that fires from the
crewmate's stream and can run before the daemon sets the flag. A cancelled or failed turn leaves the
work for the next completed one, and a turn whose start the plugin did not see — one running across a
reload — is skipped. Each clear logs `cleared N crewmates` to `paseo plugin logs firstmate`.

Only a crewmate of this first mate whose flag is still `"finished"`, with no pending permission, not
running and not in error, is cleared. A permission or an error still reaches the captain, and Paseo
ranks both above the flag regardless. The first mate itself does nothing, so the charter is unchanged.

**This relies on Paseo's internal message format, like `markMateSeen`**: `clear_agent_attention` over
`server/daemon-session.ts`, because neither `PaseoApi`, the MCP tools nor the CLI can clear attention
in 0.9. A daemon that changes the message answers with a timeout, which is logged, and crewmates go
back to waiting in "Ready to review". The follow-up is an upstream API — an `agents.clearAttention`
(or `workspaces.clearAttention`) on `PaseoApi` — and moving both callers onto it.

## Phones: the home indicator and the keyboard

The host pads a surface's top, under its header, and nothing else: not the home indicator, and not
the keyboard — Paseo moves its own composer with `react-native-keyboard-controller` and
`react-native-safe-area-context`, and neither is a module a plugin may import. So the chat does both
itself, with what `react-native` offers:

- **The home indicator.** The composer is wrapped in `SafeAreaView` (deprecated in React Native
  0.81, still present). It replaces the padding in its own style, which is why the composer's padding
  is on the view inside it. It does nothing on Android.
- **The keyboard.** `useKeyboardOverlap` (`client/keyboard.ts`) measures the chat pane with
  `measureInWindow` — the space the keyboard's frame is reported in — and the pane pads its bottom
  by the overlap. `KeyboardAvoidingView` is not used because it measures against its parent, which
  inside the host's screen needs an offset nobody here knows. Lifted above the keyboard, the composer
  no longer overlaps the home indicator, so its safe-area padding drops to zero instead of stacking.
- **The lists with text boxes in them** — the compact board, the panels, the launch screen,
  settings — use `automaticallyAdjustKeyboardInsets`, iOS-only, which insets a `ScrollView` and
  scrolls the focused box into view.

- **Paseo's chat inside a plugin** (`AgentChat`) moves its own composer, and assumes the chat ends at
  the bottom of the window (read in the 0.22.4 app, `composer/dock`): it rises by the whole keyboard,
  and caps its height at the chat's height less the keyboard, a cap it keeps after the keyboard
  closes. So never pad below it, and never give it a box shorter than the keyboard plus the composer.
  The task page's chat is tall and unpadded. The **Add a task** chat (`AddTaskChatSlot`,
  `client/tasks/screen.tsx`) is last in the list pane, which then does not pad, and stays tall behind a
  slot clipped to its composer, so the empty transcript does not show. Paseo tells a plugin no height
  for the composer, so `client/tasks/composer-slot.ts` reads it from the view tree (DOM-like refs,
  React Native 0.82+): the chat's last text input, then out to the last view shorter than the chat,
  polled because nothing announces a new line or attachment. If that finds nothing, the slot is 220 pt,
  or the keyboard plus 320. Under 120 pt (a hardware keyboard's bar) Paseo does not move, so the pane
  pads.
  On iOS the composer can be left raised after the keyboard closes
  (https://github.com/getpaseo/paseo/issues/11551). Paseo 0.23.0 fixes one cause; the report here
  appears to be from a 0.23.0 app, so there is another, not yet known. Only a size change redraws it, so both task chats change width by 1 pt
  after `keyboardDidHide` (`useRepaintAfterKeyboard`). Drop that once Paseo no longer does it. Upstream
  https://github.com/getpaseo/paseo/pull/14393 would make the composer measure the room under it; a
  chat with nothing under it is right either way.

All of it was written against a screenshot and has to be checked on a device.

## Attachments go the way Paseo's composer sends them

Paseo 0.9 gives a plugin no composer to embed: composer pills and attachment sources contribute *to*
Paseo's own composer, and `@getpaseo/plugin/client/*` exports no input, picker or chip. So the chat
has its own, and sends what Paseo's composer sends (read in the 0.9.0 app and daemon):

- **An image** goes in the send's `images`, base64 with its type — raster types only, by Paseo's list;
  an SVG is a file.
- **Any other file** is written to `$PASEO_HOME/uploads/upload_<uuid>/<safe name>` and goes in
  `attachments` as `{ type: "uploaded_file", id, fileName, mimeType, size, path }`; the provider tells
  the agent the path. Paseo's app uploads over a binary channel a plugin cannot reach, so the bytes
  ride the `firstmate.mate.ask` RPC as base64 and `server/uploads.ts` writes them in Paseo's layout —
  only once the first mate is known to exist. Paseo caps one file at 50 MB and nothing else, since each
  upload is its own stream; here one RPC carries the whole message in one WebSocket frame, and the
  daemon's socket takes `ws`'s default 100 MiB. So the contract holds images and files alike to 50 MB
  each, 20 per message and 64 MB together (about 85 MiB as base64), and the client checks the same
  before it reads a byte.

Picking, pasting and dropping are all `client/web.ts`, and **all of it is web-only**. Paseo's native
app picks with Expo's image and document pickers and pastes through a third-party text input; none
of those is a host module, so on iOS and Android the attach button is not drawn and the chat takes
words only. A phone *browser* gets the button, and its picker offers the photo library and camera.
Paste takes images only, as Paseo's does, so pasting text or a copied file still pastes text.

The chat's text is also saved through `firstmate.drafts.read/write` in
`plugin-data/firstmate/chat-drafts/<mate UUID>.txt`, shared by clients of that host.
The synchronous store stays authoritative during typing; hydration cannot replace
an edit, and one retained controller per mate serializes writes across navigation
and plugin re-evaluation. Nonempty edits debounce for 300 ms, clears flush
immediately, and AppState background, chat unmount and plugin disposal flush.
The text stays in the composer until a successful send; a changed follow-up is
kept. A failed send leaves the text intact. Neither lifecycle flush nor an RPC
guarantees delivery before OS termination: the last 300 ms plus transport time
can be lost, and offline writes remain memory-only until retried on a later edit,
mount or lifecycle event. A success whose clear never reaches storage can reappear.
Attachments and card answers are not persisted. A new mate UUID gets a new draft.

The pending attachments live beside the draft on `globalThis` (`client/attachments.ts`), bytes and
all, so a lost connection keeps them; a failed send puts them back unless something new was attached.

## Tasks records have one writer: `fm-tasks`

`channel.md`, `task.json`, `log.md` and `activity.jsonl` are written by `bin/fm-tasks` and nothing else.
Server code (`server/tasks/`) runs the command (`server/tasks/command.ts`, and `server/tasks/fm-tasks.ts` stripping `FIRSTMATE_HOME` and `FIRSTMATE_TASKS` from the child env) for channel, task, and repository operations; it does not write those files or re-implement a rule (state derivation, what counts as landed, how a move is undone). Polling `firstmate.tasks.load` never creates the tasks folder on disk. `summary.md`, `notes.md` and a task's `files/` belong to agents, and are read leniently.

- **Tasks location.** `config.tasksDir` defaults to `tasks/` beside the first mate's home (`resolveTasksRoot`), and refuses paths equal to or inside the home so tasks never inherit its `AGENTS.md`. Desks live at `desks/` beside `tasks/` (`resolveDesksRoot`). Before creating or launching a task, `server/tasks/ancestors.ts` and `fm-tasks` refuse any `AGENTS.md`, `CLAUDE.md`, or `.claude/CLAUDE.md` in ancestors of `tasks/`, `desks/`, or `$PASEO_HOME`, stopping below `$HOME`.
- **Shared-project desks.** Each task agent runs in a `directory` workspace at `<desksRoot>/<id>/` containing `here.json` (`{"task","folder","channel"}`), grouped under one `"FirstMate Tasks"` Paseo project persisted in `config.tasksProjectId` (recovering cleanly if deleted). Do not use `managed_directory`: Paseo `0.22.4`'s plugin process omits `projectless_workspaces`.
- **Task charter & `agent.open.before`.** `templates/data/task-charter.md` is seeded into `<home>/data/task-charter.md` only when missing. `registerTaskOpenHook` appends it on `agent.open.before` for `firstmate.role=task` (refusing providers without `capabilities.appendSystemPrompt`), substituting only fixed `{{id}}`, `{{home}}`, `{{root}}`, and `{{tasksRoot}}` while saving a one-line plugin-off fallback as `systemPrompt`.
- **The first chat message is the brief (`server/tasks/first-message.ts`).** **Add a task** has an `awaitingBrief` task and its agent, created with no `prompt` (Paseo opens the session, so the charter is in place, and starts no turn). The message is read back from the timeline (turn hooks, the sweep, and before anything that replaces or closes the agent), then `fm-tasks task brief` records it. The timeline has a message's words and images; **other attached files are not in it**, so `templates/parts/task-first-message.md`, appended to every charter, has the agent copy them into `files/attachments/`. Nothing may send to such a task first: it would be read as the request.
- **Add a task keeps one spare per channel (`offerSpare`, `server/tasks/launch.ts`).** `AgentChat` needs an agent, so the bar asks for one before anything is typed, on every mount, on every client and on every channel change. `tasks.create` with `awaitBrief` therefore returns the channel's **spare** (`records.is_spare`: `awaitingBrief` and `starting` or `open`) and makes one only when there is none, under the task lock. Never move this into client state: efa6437 did, and added a task and an agent on every remount. Asking first reads each candidate's chat, so a used one is never handed out. A gone or archived agent is replaced under the same record (`closed` is not gone: every agent reads so after a daemon restart). A failed start or an errored agent is returned with its error and tried again only with `retry`, which the bar sends when **Add** is pressed. **A spare is not a task to anyone:** `fm-tasks task list` and `overview` return it apart (`spares`, `spareIds`), so the list, counts, badge, `.index.md`, notifications and the stall nudge never see it; it takes no slot of the limit, does not block archiving its channel, and is not a `check` problem. The sweep reads `spareIds` for a missed first message. The bar (`client/tasks/screen.tsx`) learns a spare was used by seeing it in the list, then asks for another. It shows only a chat of the channel picked, and does not take focus when it swaps one out. Extra blank tasks an older build left are spares too: hidden, one of them reused, none deleted. `task delete` removes only the record; archive its agent and desk workspace yourself, and delete `desks/<id>/`.
- **Briefing a new task (`server/tasks/briefing.ts`, `briefing-records.ts`).** A new task agent gets `prepared-brief.md` (the request verbatim, then a helper's plan) as its first prompt and in takeover and reopen prompts; `brief.md` stays the captain's words. The helper prompt is one template, `templates/parts/task-briefing.md`, used by both paths, and the helper is `firstmate.role=task-briefer`, never `task-crew`, on the first mate's model (`resolveBrieferModel`, ignoring `tasksProvider`). **Written brief:** `launchStartingTaskUnlocked` leaves a task that never had an agent in `starting`, logs `briefing` `started`, and calls `hooks.requestBriefing`; `TaskBriefer` runs the helper **outside the task lock** (desk under `desks/.briefers/`), takes the lock to write the file and log `prepared` or `failed`, and launches. The sweep calls `resume` for a `starting` task with a `briefing` event, which is how one survives a restart. `prepared` or `failed` settles it: nothing briefs that task again. **Add a task:** the plugin cannot run a helper before the first turn, so `charter.ts` appends `templates/parts/task-first-briefing.md` to tasks that are `awaitingBrief` or have a `brief` event (stable across resumes), and `launch.ts` writes the helper's model to the desk's `briefer.json`. That agent writes `prepared-brief.md` itself, and records a failed helper in `summary.md`, not the history. Cancel and Done archive any helper still out.
- **Model resolution & Claude permissions.** `"Same as the first mate"` resolves fresh on every launch (`server/tasks/model.ts`) to the first mate's own provider and model, Cheapskate included: Cheapskate runs its backends' Paseo tool calls as the visible agent, so wake-ups and heartbeats reach the task chat. The backend (`labels["cheapskate.owner"] === mate.id`) is read only for a mode the first mate does not report. A Cheapskate task agent also gets `templates/parts/task-cheapskate.md` appended, since the session it inspects is the backend. Never give a Cheapskate agent Claude `providerOptions`: it skips every backend that cannot honor them. Unsupported `tasksModeId` values are refused on save and at launch. Claude task agents in `acceptEdits` or `default` receive `additionalDirectories` and `allowedTools` (`mcp__paseo__*`, plus `//`-prefixed path rules in `default`).
- **Retry & Paseo `CreationService` claims.** Paseo `0.22.4` permanently claims every attempted `agentId` even when provider `session.open` fails (`agent_id_conflict`). `launchStartingTaskUnlocked` adopts an existing live agent when found (crash recovery), and otherwise mints a fresh UUID so `fm-tasks task record-agent` moves the unclaimed id to `pastAgentIds`.
- **Lifecycle (`server/tasks/lifecycle.ts`).** Done, Cancel and Delete ask `fm-tasks task work` what is unfinished or unlanded, passing as `--worktree=` the worker agents' folders and the worktree workspaces named after the task, since a worker's worktree may be of a repository outside `repos/`. A Paseo `0.22.4` workspace archive without `force` does not throw on warnings: it returns `{archivedAt: null, error}`, so read the result. Archiving only warns about uncommitted changes, never unlanded commits. Archiving a task agent detaches its cross-workspace workers (their parent label goes), which is why workers are found by label, never by parent. The plugin's own lifecycle messages carry `LIFECYCLE_PROMPT_ID_PREFIX` so activity does not record them as the captain's words.
- **Archived `<AgentChat>` guard.** `TaskPage` omits `<AgentChat>` on `done`, `cancelled`, `queued`, `moving`, failed `starting`, and archived/gone tasks: Paseo `0.22.4`'s shared footer renders `ArchivedAgentCallout` (enabled **Unarchive**) before checking `embed` `composer`.
- **First mate integration (`.index.md`, `.requests/`, `notes.md`, charter block).** `server/tasks/index-file.ts` atomically writes `<tasksRoot>/.index.md` (grouping **Needs you** and **To review** first) only when `tasksRoot` already exists. `server/tasks/requests.ts` watches/sweeps `<tasksRoot>/.requests/*.json` idempotently (`.result.json` written atomically), accepts only `create-channel`, `rename-channel`, `archive-channel`, `create-task`, `move-task`, and `add-repo` (forwarded to the first mate with single-line quoted fields), explicitly refuses `done`/`cancel`/`delete`/unknown, and notifies `requesterAgentId` only when it is the configured live first mate or a live `firstmate.role=task` agent owned by a non-closed task record (waiting while mid-turn). Channel `notes.md` is exposed read-only on `TaskDetail`/`TaskPage` and untouched by channel rename/edit/archive. The first mate's Tasks instructions live in `templates/parts/tasks.md` and are appended by `renderCharter` only on Paseo `>= 0.22` (keeping `templates/data/charter.md` untouched).
- **Moving a task (`server/tasks/move.ts`).** The page's **Move to…** and `.requests/` `move-task` call `fm-tasks move` and nothing else. `start` checks the destination and records `.moves/<id>.json` with `lifecycle: moving`. An open task is asked to finish and stop its workers (10 minutes); queued, paused, and done skip that and the resume. Then `backup`, a short-lived `firstmate.role=task-mover` on its own desk under `desks/.movers/` (stopped before it can edit; the plugin runs `apply` and `fix`), `verify`, and `commit` (rewrites `here.json` when the task desk exists, logs both channels, deletes the journal and the backup). The id, agent, conversation, heartbeat, and desk stay. A failure before the backup restores the earlier lifecycle and changes nothing else. A failure during apply, fix, or verify rolls the folder back and, if the agent was quieted, tells it the move was cancelled. The first Paseo handle runs `move recover` (`--mover-stopped` after any live mover is stopped): a move that checks out is committed, and anything else is rolled back, so the task is in exactly one channel. While `lifecycle` is `moving`, the composer and the action buttons are off.
- **Recurring tasks.** A recurring watch is an ordinary watch with `# task-channel:`, `# task-title:` or
  `# recurring-task:` in its header; the script itself writes the `create-task` request. The no-duplicate
  guard is in `.requests/` processing (`server/tasks/recurring.ts`): `.recurring/<watch>.json` is a
  shortcut, and the `watch` that `fm-tasks task create --watch` writes into the `created` activity event is
  what survives a lost record or a daemon stopped mid-launch. Requests are processed one at a time, which
  is what keeps two runs from both finding nothing open. A request with no `watch` is not guarded. Request
  and result files are never pruned. The recipe in `templates/parts/tasks.md` is run by `step10.test.ts`;
  change it and `templates/watches/README.md` together.
- **Paseo 0.22+ gate.** `server/cli.ts` (`daemonSupportsTasks`) checks `paseo --version` for `>= 0.22`, and `index.client.tsx` registers Tasks only when `hostHasAgentChat` is true. `TasksSidebarItem` stays hidden until the daemon confirms support.
- **Task workers, labels & `crew-seen`.** `CREW_LABELS` defines `taskRole: "task"` (with `taskAgentRole` kept as an alias) and `taskCrewRole: "task-crew"`. `loadFleet` and `server/crew.ts` stay strictly scoped to `firstmate.role=crew`. `registerCrewSeen` also clears qualifying `firstmate.role=task-crew` children (`paseo.parent-agent-id === taskAgent.id`) when a `firstmate.role=task` agent completes a turn; because Paseo `0.22.4` omits `labels` from lifecycle hook `event.agent`, `registerCrewSeen` resolves non-mate roles via `fetchLiveAgent` (cached, bounded). `loadTaskDetail` merges live and archived `task-crew` agents (using a dedicated `ReportCache` so `loadFleet`'s `retain()` never evicts worker reports) with `<taskFolder>/workers/<name>/{brief,report}.md`, and `readTaskProducedFile` previews only `workers/<name>/brief.md` and `workers/<name>/report.md` with symlink checks on every path component.
- **`pr-watch` routing, notifications, and 30-minute stall nudge.** Watch scripts receive `FIRSTMATE_TASKS=<tasksRoot>` on Paseo `>= 0.22` (never inheriting the daemon's own value). `templates/watches/pr-watch` also scans `summary.md` `prs:` lines for every task whose `lifecycle` is not `done`/`cancelled`, quoting all GitHub strings (escaping `U+0085`/`U+2028`/`U+2029` as well) on one line so external text cannot forge a column-0 `@task <id>` marker. Only when `<home>/watches/pr-watch` passes `readsTasks` (`FIRSTMATE_TASKS` + `@task `) does `WatchRunner` split its output at whole `@task <id>` lines into `watches.json` `taskQueue`/`taskDropped`, delivering each block to that task's idle agent (`deliverToTask`, waiting mid-turn or during `moving`/active `starting`, routing to the first mate when there is no live agent, including failed `starting`); an edited pre-Tasks `watches/pr-watch` is kept untouched and surfaced via `prWatchTaskWarning` on both `TasksOverview.prWatchWarning` and `fleet.warnings`. `TaskSupervisor` (`server/tasks/supervise.ts`) sweeps open tasks every 30s (and after turn/permission hooks) once a `paseo` handle has been seen: `TaskNotifier` (`task-notifications.json`) records a silent baseline on its first sweep, notifies once per `needs-you` reason and once per `to-review` round (staying silent while a `summary.state === "review"` task runs a follow-up turn), opens `tasks` with `{ id }`, and enforces Paseo's 10-burst / 1-per-6s token bucket; `StallTracker` (`task-stalls.json`) nudges once (`<firstmate-tasks-nudge>`) when an open `state: working` task has no running agent or `task-crew` worker, no pending permission, and no activity for 30 minutes (skipping `error`/`closed`), marks `stalled: true` after a 60s grace period (only while `summary.state === "working"`), resets when the summary moves on, a worker runs, or the captain writes, and backs `firstmate.tasks.nudge` and the **Stalled** / **Nudge** card on `TaskPage`. The sweep's agent list includes workers `RemoteHosts` currently sees on other machines, so a worker still running there is not treated as idle.
- **Task workers on other machines.** `server/tasks/remote.ts` (`RemoteHosts`) queries `paseo.hosts.list()` and `paseo.hosts.client(serverId)` with short timeouts (2.5 s) and 4 s snapshot caching, always disposing opened clients (including late-resolving ones), filtering out other servers' workers via `paseo.parent-server-id`, and remembering host labels and last-seen workers. `brief.md` `serverId:`/`machine:` frontmatter records the owning machine on disk so unreachable hosts stay known after restart; `collectTaskRuntime` passes `runtime[id].offline` to `fm-tasks`, which derives `Waiting: <machine> offline`. `repo-files.ts` returns a no-op when a remote worktree path is absent locally.
- **Repository clones are behind `config.useRepoClones` (default `false`).** While off, `prepareHome` writes the unchanged charter and skips creating `repos/`, `repo-files/` and `backups/`, the `firstmate.repos.*` RPCs refuse (and `list` returns `enabled: false`), and `worktree.create.after` does nothing. While on, `templates/parts/repo-clones.md` is appended to `AGENTS.md`, `worktree.create.after` copies `<home>/repo-files/<name>/` into new trusted worktrees of `<home>/repos/<name>` (refusing symlinks and `.git`, never overwriting existing files), and `legacyHomeMustStay` also protects a legacy home whose `repos/` holds clones.

- **Paseo stays outside it.** The command takes facts it cannot know (`--runtime`, `--agents-idle`,
  `--quiet`, `--mover-stopped`) and never creates or stops anything in Paseo. `task done` and `cancel`
  remove no worktree; they return the ones the caller may remove.
- **A move is separate steps with a journal** in `tasks/.moves/`: `start`, then the caller quiets the
  task, then `backup`, `apply`, `fix`, `commit`. `server/tasks/move.ts` is that caller, and it runs
  `move recover` on the first Paseo handle. Every persisted point calls `_checkpoint`
  (`bin/fm_tasks/moves.py`), and the tests kill the move at each one; a new step needs a checkpoint and
  its row there.
- **Nothing is forced.** There is no option to discard uncommitted or unlanded work, or to remove a
  dirty worktree. A rollback sets the failed folder aside in `.trash/`, never deletes it.
- **Tests are Python**, apart from `npm test`: `npm run test:tasks`. Temporary folders and throwaway
  repositories only; the command has no default location, so a test cannot reach a real home.

## What was left out

From FirstMate the distro: the session backends (tmux, Herdr, cmux, Zellij, Orca), treehouse, the
watcher and its wake queue, secondmates, Relay, `/afk`, calm mode and self-update — each is either
plumbing Paseo replaces or a feature for another day. `no-mistakes` is an external tool; its place is
taken by a `reviewed-PR` mode the crewmate carries out itself.

From ABorakati's plugin: changing the first mate's model, thinking or mode from the board (0.9's SDK
cannot; ABorakati's plugin sent raw daemon frames over the plugin's IPC channel, which is not an
interface — Paseo's own agent view does it), and dragging columns (arrows instead). Attachments came
later, web-only — see *Attachments go the way Paseo's composer sends them*.

## Checking it

`npm test` covers the parsers, the column rules, the card join, the charter's placeholders, the home's
write-once records, the relay text, the transcript rows, the column order, and the watches — schedules,
the runner's queue and guardrails, seeding, and `pr-watch` against a stand-in `gh`. What it cannot cover,
check against a **throwaway daemon** (see the root AGENTS.md — never the real one, whose agents are
the user's):

1. `paseo plugin install "$PWD" --home /tmp/paseo-check`, then `paseo plugin ls --home /tmp/paseo-check`:
   `running`. The daemon sets `PASEO_HOME` for its plugins, so the plugin's files land under the
   throwaway home even when the shell's `PASEO_HOME` names the real one.
2. A throwaway `*.tmp.test.ts` can drive every RPC the way the app does:
   `new DaemonClient({ url: "ws://127.0.0.1:6799/ws", clientType: "cli", … })` from
   `@getpaseo/client/internal/daemon-client`, then `client.invokePluginRpc("firstmate", "<wire name>",
   input)`. Delete it afterwards.
3. The loop worth watching once per charter change: launch a first mate with a capable model, register
   a scratch `local-only` repository in `data/projects.md`, ask for a one-line change, and watch a
   crewmate appear on the board in its own worktree, report `done: ready in branch fm/<id>`, and the
   first mate relay it.
4. Then look at the screen and the sidebar row's badge, wide and compact, in two themes — there is no
   harness for plugin UI.
