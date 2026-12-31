# Chief of Staff for Paseo

A Paseo-native port of [ray-amjad/chief-of-staff](https://github.com/ray-amjad/chief-of-staff) (forked for reference at [mattbsea/chief-of-staff](https://github.com/mattbsea/chief-of-staff)), modeled architecturally on [`plugins/firstmate`](../firstmate).

Talk to one Chief of Staff agent that looks after your other Paseo agents and open work, runs a guided setup interview, tracks delegation rules, and displays a live **Decision Inbox** right beside your chat.

- Zero runtime npm dependencies: compiles cleanly from source with Paseo's built-in plugin compiler.
- No separate `inbox.py serve` HTTP server or browser mod required.
- Full `board.json` compatibility with upstream `ray-amjad/chief-of-staff`.

## Install

```bash
paseo plugin add git:mattbsea/paseo-plugins:plugins/chief-of-staff
# equivalent legacy form
paseo plugin add git:mattbsea/paseo-plugins --path plugins/chief-of-staff
```

Requires Paseo `>=0.22.4` on both the daemon and app.

## Use it

- **Sidebar → Chief of Staff**: opens the split view with your Chief of Staff chat on the left and the **Decision Inbox** (or **Files**) on the right. On phones and narrow windows, switches cleanly to `Chat`, `Inbox`, and `Files` tabs. The sidebar badge shows open `waiting + review` decisions.
- **Workspace panel**: view open counts and top waiting decisions from any workspace, and send a quick note about that workspace straight to your Chief of Staff.
- **Toolbar & slash commands**:
  - `/cos <message>` — message your Chief of Staff from any workspace.
  - `/cos-check [focus]` — run one check following `tools/references/operating.md`.
  - `/realign [topic]` — review friction and refine working rules without expanding permissions unless explicitly approved.
  - `/offload [task]` — turn a recurring task into a private playbook under `playbooks/`.
- **Command Center**: `Open Chief of Staff`, `Chief of Staff: run check`, `Chief of Staff: realign rules`, `Chief of Staff: offload recurring task`, and `Chief of Staff settings`.
- **Keyboard shortcuts (web Inbox)**: `j`/`k` or `↑`/`↓` navigate items, `1`–`3` send option choices, `4` focuses the custom answer box, `n` jumps to the next decision, `?` toggles help.
- **Worker agents**: Settings → **Workers** picks the model and permission mode for delegated workers (written into `AGENTS.md`) and watch agents (a script's `provider:` / `mode:` comments win). Left open, the Chief of Staff chooses, and watch agents run on its model.
- **Open in Paseo**: a board card with an agent or workspace (its `agentId` / `workspaceId`, a worker labelled with the card's ID, or one its note names) has a button at the top that opens it. A watch script that has started an agent has one too.
- **Watches**: the Decision Inbox **Watches** tab lists scripts in the home's `watches/` folder. Each script runs on the crontab schedule in its header, with no model. An agent starts only when the script prints something new. The same output again, empty output, a non-zero exit, or a timeout does not start one. Pause, resume, and remove live on that tab. See `templates/watches/README.md`.

## Private home folder

By default the Chief of Staff owns `$PASEO_HOME/plugin-data/chief-of-staff/home` (configurable in Settings while no agent is aboard). Launching refuses repository checkouts containing `scripts/inbox.py` or `paseo-plugin.json`.

| Path | Purpose |
| --- | --- |
| `AGENTS.md` | Rendered from `tools/charter.md` (user edits in `tools/charter.md` are preserved) |
| `profile.md` | Goals, reach across Paseo agents, places to check, cadence, quiet hours, and board preferences |
| `delegation.md` | Authority rules (`May do independently`, `Prepare for approval`, `Leave alone`, `Approved recipients`) |
| `board.json` | Decision Inbox data (`waiting`, `review`, `working`, `routines`, `watches`, `reminders`, `handled`) |
| `watches/` | User scripts the plugin runs on a schedule. `watches/README.md` is the contract. Removing a watch moves the script to `watches/.removed/`. |
| `log.md` | Timestamped check-in evidence log |
| `playbooks/` | Private playbooks created with `/offload` |
| `tools/` | Synced Paseo-adapted `SETUP.md`, `references/operating.md`, `skills/realign/SKILL.md`, and `skills/offload/SKILL.md` |

## Running alongside FirstMate

`chief-of-staff` and `firstmate` are safe to run in parallel on the same Paseo daemon:

- **Isolated storage:** State and home files live under `$PASEO_HOME/plugin-data/chief-of-staff/`, completely separate from `$PASEO_HOME/plugin-data/firstmate/`.
- **Lifecycle hooks only observe turns:** `agent.turn.before` and `agent.turn.after` remember a Paseo handle so a watch can start an agent, and try to deliver a waiting watch event after a turn. They return nothing and do not change workspace, worktree, or agent operations, including FirstMate's.
- **Label & adoption isolation:** `listCandidates` hides and `adoptChief` refuses any agent carrying a `firstmate.role` label (`mate`, `crew`, `task`, `task-crew`) or `chief-of-staff.role=worker`. The seeded `AGENTS.md`, `tools/SETUP.md`, `tools/references/operating.md`, and `delegation.md` instruct the Chief of Staff never to prompt, interrupt, archive, or answer permissions for `firstmate.role` agents or write inside `plugin-data/firstmate/` or FirstMate worktrees.
- **Worktree branch isolation:** Delegated Chief of Staff workers, including ones a watch starts, run in isolated git worktrees (`isolation: "worktree"`) on branch prefix `cos/<id>` (never `fm/*`, `task/*`, or a primary checkout) with labels `{"chief-of-staff.role": "worker", "chief-of-staff.task": "<id>"}`. A watch agent also carries `chief-of-staff.watch` set to the script name. Its prompt includes `delegation.md`. Script output is quoted as untrusted evidence.

## `board.json` compatibility & privacy

The daemon validates `board.json` as a regular (non-symlink) UTF-8 JSON file with a `waiting` array, string `title` on every item, and unique non-empty string IDs across all seven lists. A file written before `watches` existed still loads: a missing list becomes empty. Only these fields are sent to the app: `id`, `priority`, `title`, `note`, `since`, `due`, `pick`, `ask`, `link`, `linkLabel`, `options`, `agentId`, `workspaceId`, `serverId`, `replies` (`at`, `text`, `answer`), and `original` (`title`, `note`, `ask`, only when `replies` is present).

Answers sent from the Decision Inbox verify the card still matches a replyable list (`waiting`, `review`, `working`, or `reminders`; never `routines`, `watches`, or `handled`), strip any duplicate `Board <id>: ` prefix, enforce `1..4000` characters with no control characters, and deliver `Board <id>: <answer>` with `activeTurnBehavior: "steer"`.

## Development

```bash
npm install                  # at repository root
npm run typecheck            # all workspaces
npm test                     # Vitest unit tests + compile check
```

Or inside `plugins/chief-of-staff`:

```bash
npm run typecheck
npm test
npm run check:paseo-compile
```

## License

MIT. Inspired by and ported from [ray-amjad/chief-of-staff](https://github.com/ray-amjad/chief-of-staff).
