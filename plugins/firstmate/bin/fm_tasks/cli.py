"""Arguments in, one JSON object out."""
import argparse
import json
import os
import sys

from . import channels, check, moves, records, repos, safety, tasks
from .common import FmError, Invalid, Refused
from .store import Store

EXIT_PROBLEMS = 5

_EPILOG = """
output:   one JSON object on stdout, {"ok": true, ...} or {"ok": false, "error": {...}}
exit:     0 done, 1 failed, 2 bad input, 3 not found, 4 refused, 5 `check` found problems
runtime:  --runtime FILE (or -) takes what only the caller knows:
          {"<task id>": {"agent": "running|idle|error|gone|none", "workersRunning": 0,
                         "permission": false, "stalled": false}}

It never talks to Paseo. Starting, stopping and messaging agents and workspaces is the caller's.
"""


class _Parser(argparse.ArgumentParser):
    def error(self, message):
        raise Invalid(f"{self.prog}: {message}")


def _location(args, attribute, variable, option):
    value = getattr(args, attribute, None) or os.environ.get(variable)
    if not value:
        raise Invalid(f"give {option} or set {variable}")
    if not os.path.isabs(value):
        raise Invalid(f"{option} must be an absolute path: {value}")
    return os.path.normpath(value)


def _store(args):
    return Store(_location(args, "tasks_root", "FIRSTMATE_TASKS", "--tasks-root"))


def _home(args):
    return repos.Home(_location(args, "home", "FIRSTMATE_HOME", "--home"))


def _input(path):
    if path == "-":
        return sys.stdin.read()
    try:
        with open(path, encoding="utf-8") as handle:
            return handle.read()
    except (OSError, UnicodeDecodeError) as error:
        raise Invalid(f"cannot read {path}: {error}") from error


def _runtime(args):
    return None if args.runtime is None else records.parse_runtime(_input(args.runtime))


def _overview(store, runtime, limit=None):
    ch = channels.listing(store)
    tk = tasks.listing(store, None, False, runtime)
    return {
        "channels": ch["channels"],
        "tasks": tk["tasks"],
        "needsUser": tk["needsUser"],
        "spareIds": [task["id"] for task in tk["spares"]],
        "brokenChannels": ch["broken"],
        "brokenTasks": tk["broken"],
        "full": tasks._full(store, limit, runtime),
    }


def _data(text):
    if text is None:
        return {}
    try:
        return json.loads(_input(text) if text == "-" else text)
    except ValueError as error:
        raise Invalid(f"--data is not valid JSON: {error}") from error


def build_parser():
    common = _Parser(add_help=False)
    common.add_argument(
        "--tasks-root", default=argparse.SUPPRESS, help="the tasks folder (or FIRSTMATE_TASKS)"
    )
    common.add_argument("--home", default=argparse.SUPPRESS, help="the first mate's home (or FIRSTMATE_HOME)")

    parser = _Parser(
        prog="fm-tasks",
        description="Manage FirstMate task channels, tasks and repositories.",
        epilog=_EPILOG,
        formatter_class=argparse.RawDescriptionHelpFormatter,
        parents=[common],
    )
    top = parser.add_subparsers(dest="group", required=True, parser_class=_Parser)

    def group(name, summary):
        child = top.add_parser(name, help=summary, description=summary)
        return child.add_subparsers(dest="command", required=True, parser_class=_Parser)

    def command(parent, name, summary, run, *arguments):
        child = parent.add_parser(name, help=summary, description=summary, parents=[common])
        for flags, options in arguments:
            child.add_argument(*flags, **options)
        child.set_defaults(run=run)

    def arg(*flags, **options):
        return flags, options

    identifier = arg("id", help="task id")
    runtime = arg("--runtime", help="JSON file of what is running, or -")
    slug = arg("slug", help="channel slug")
    repo = arg("name", help="repository name, as in data/projects.md")
    limit = arg("--limit", type=int, help="tasks working at once; needs --runtime")
    command(
        top,
        "overview",
        "every channel and task in one call",
        lambda a: _overview(_store(a), _runtime(a), a.limit),
        limit,
        runtime,
    )
    idle = arg("--agents-idle", action="store_true", help="the caller has stopped or quieted the task's agents")
    used = arg(
        "--worktree",
        action="append",
        default=[],
        help="a worktree the task used, also checked; may repeat",
    )

    command(top, "init", "make the tasks folder and the general channel", lambda a: channels.init(_store(a)))
    command(top, "check", "report broken records", lambda a: check.run(_store(a)))

    channel = group("channel", "create, rename, archive and delete channels")
    command(channel, "list", "every channel", lambda a: channels.listing(_store(a)))
    command(
        channel,
        "create",
        "add a channel",
        lambda a: channels.create(_store(a), a.name, a.slug, a.icon, a.purpose),
        arg("name"),
        arg("--slug", help="folder name; made from the name when absent"),
        arg("--icon", default="hash"),
        arg("--purpose", default=""),
    )
    command(
        channel,
        "rename",
        "change the name shown; no path moves",
        lambda a: channels.edit(_store(a), a.slug, name=a.name),
        slug,
        arg("name"),
    )
    command(
        channel,
        "edit",
        "change icon or purpose",
        lambda a: channels.edit(_store(a), a.slug, icon=a.icon, purpose=a.purpose),
        slug,
        arg("--icon"),
        arg("--purpose"),
    )
    for name, archived, summary in (
        ("archive", True, "hide a channel with no open task"),
        ("unarchive", False, "bring an archived channel back"),
    ):
        command(
            channel,
            name,
            summary,
            lambda a, archived=archived: channels.set_archived(_store(a), a.slug, archived),
            slug,
        )
    command(channel, "delete", "move an empty channel to the trash", lambda a: channels.delete(_store(a), a.slug), slug)

    task = group("task", "create tasks and move them through their lifecycle")
    command(
        task,
        "brief",
        "record the first message of a task created with --await-brief",
        lambda a: tasks.set_brief(_store(a), a.id, _input(a.brief_file), a.title),
        identifier,
        arg("--brief-file", required=True, help="the brief, or -"),
        arg("--title"),
    )
    command(
        task,
        "create",
        "file a task (starting, or queued); the caller then makes the desk and agent",
        lambda a: tasks.create(
            _store(a),
            a.channel,
            a.title,
            "" if a.await_brief else _input(a.brief_file),
            a.created_from,
            a.later,
            a.limit,
            _runtime(a),
            a.watch,
            a.await_brief,
        ),
        arg("--channel", default="general"),
        arg("--title", required=True),
        arg("--brief-file", help="the request as given, or -; required without --await-brief"),
        arg("--await-brief", action="store_true", help="the brief is the first message in the task's chat"),
        arg("--from", dest="created_from", default="screen", help=", ".join(records.CREATED_FROM)),
        arg("--later", action="store_true", help="queue it"),
        arg("--watch", help="with --from recurring: the watch that filed it, kept in the task's history"),
        limit,
        runtime,
    )
    command(
        task,
        "list",
        "every task with the state shown for it",
        lambda a: tasks.listing(_store(a), a.channel, a.needs_user, _runtime(a)),
        arg("--channel"),
        arg("--needs-user", action="store_true", help="only Needs you and To review, newest first"),
        runtime,
    )
    command(
        task,
        "show",
        "one task",
        lambda a: tasks.show(_store(a), a.id, _runtime(a), a.activity),
        identifier,
        arg("--activity", action="store_true"),
        runtime,
    )
    command(
        task,
        "rename",
        "change the title shown; no path or id moves",
        lambda a: tasks.rename(_store(a), a.id, a.title),
        identifier,
        arg("title"),
    )
    command(
        task,
        "start",
        "queued -> starting",
        lambda a: tasks.start(_store(a), a.id, a.limit, _runtime(a)),
        identifier,
        limit,
        runtime,
    )
    command(
        task,
        "record-agent",
        "record the agent and desk, before creating the agent",
        lambda a: tasks.record_agent(
            _store(a),
            a.id,
            agentId=a.agent_id,
            workspaceId=a.workspace_id,
            provider=a.provider,
            model=a.model,
            modeId=a.mode_id,
            thinkingOptionId=a.thinking_option_id,
        ),
        identifier,
        arg("--agent-id"),
        arg("--workspace-id"),
        arg("--provider"),
        arg("--model"),
        arg("--mode-id"),
        arg("--thinking-option-id"),
    )
    command(task, "opened", "starting -> open: the agent exists", lambda a: tasks.opened(_store(a), a.id), identifier)
    command(
        task,
        "fail",
        "record why it could not start or run",
        lambda a: tasks.fail(_store(a), a.id, a.error),
        identifier,
        arg("--error", required=True),
    )
    command(task, "clear-error", "try again, or dismiss", lambda a: tasks.clear_error(_store(a), a.id), identifier)
    command(task, "pause", "open -> paused (stop its workers first)", lambda a: tasks.pause(_store(a), a.id), identifier)
    command(
        task,
        "resume",
        "paused -> open (queued when the limit is reached)",
        lambda a: tasks.resume(_store(a), a.id, a.limit, _runtime(a), a.relaunch),
        identifier,
        limit,
        runtime,
        arg("--relaunch", action="store_true", help="it needs a new agent: paused -> starting"),
    )
    command(
        task,
        "done",
        "close a task whose work has all landed",
        lambda a: tasks.done(_store(a), _home(a), a.id, a.agents_idle, _runtime(a), a.worktree),
        identifier,
        idle,
        runtime,
        used,
    )
    command(
        task,
        "cancel",
        "close a task, keeping unfinished worktrees and every branch",
        lambda a: tasks.cancel(_store(a), _home(a), a.id, a.agents_idle, _runtime(a), a.worktree),
        identifier,
        idle,
        runtime,
        used,
    )
    command(
        task,
        "reopen",
        "done or cancelled -> starting (queued when the limit is reached)",
        lambda a: tasks.reopen(_store(a), a.id, a.limit, _runtime(a)),
        identifier,
        limit,
        runtime,
    )
    command(
        task,
        "delete",
        "move a closed task with no worktrees to the trash",
        lambda a: tasks.delete(_store(a), _home(a), a.id, a.worktree),
        identifier,
        used,
    )
    command(
        task,
        "work",
        "its worktrees and branches, and what is unfinished",
        lambda a: tasks.work(_store(a), _home(a), a.id, a.worktree),
        identifier,
        used,
    )
    command(
        task,
        "log",
        "add an event to its history",
        lambda a: tasks.log(_store(a), a.id, a.type, _data(a.data)),
        identifier,
        arg("--type", required=True, help="message, turn, state, ..."),
        arg("--data", help="a JSON object, or -"),
    )

    move = group("move", "move a task to another channel, one exact step at a time")
    command(
        move,
        "start",
        "1-2: check and record; then the caller quiets the task",
        lambda a: moves.start(_store(a), a.id, a.to),
        identifier,
        arg("--to", required=True, help="destination channel"),
    )
    command(
        move,
        "backup",
        "4: copy the folder and list its files",
        lambda a: moves.backup(_store(a), a.id, a.quiet, _runtime(a)),
        identifier,
        arg("--quiet", action="store_true", help="the task agent and all workers are idle"),
        runtime,
    )
    command(move, "apply", "5: rename the folder", lambda a: moves.apply(_store(a), a.id), identifier)
    command(move, "fix", "6: rewrite the old folder path", lambda a: moves.fix(_store(a), a.id), identifier)
    command(move, "verify", "7: check, changing nothing", lambda a: moves.verify(_store(a), a.id), identifier)

    stopped = arg("--mover-stopped", action="store_true", help="whatever was editing the folder has finished")

    def quiet_mover(a, action):
        if not a.mover_stopped:
            raise Refused("stop the mover first, then say so with --mover-stopped")
        return action()

    command(
        move,
        "commit",
        "7-8: check and make it final, or roll back",
        lambda a: quiet_mover(a, lambda: moves.commit(_store(a), a.id)),
        identifier,
        stopped,
    )
    command(
        move,
        "rollback",
        "put everything back",
        lambda a: quiet_mover(a, lambda: moves.rollback(_store(a), a.id, a.reason)),
        identifier,
        arg("--reason", required=True),
        stopped,
    )
    command(
        move,
        "recover",
        "at plugin start: finish or roll back every interrupted move",
        lambda a: quiet_mover(a, lambda: moves.recover(_store(a))),
        stopped,
    )
    command(move, "status", "moves in progress", lambda a: moves.status(_store(a)))

    repository = group("repo", "one repository list, one clone each")
    command(repository, "list", "the list, and which have clones", lambda a: {"repos": repos.listing(_home(a))})
    command(
        repository,
        "add",
        "clone into repos/ (the first mate writes the projects.md line)",
        lambda a: repos.add(_home(a), a.name, a.source, a.mode, a.default_branch),
        repo,
        arg("--source", help="path or clone URL; else the line's"),
        arg("--mode", help=", ".join(repos.MODES)),
        arg("--default-branch"),
    )
    command(repository, "fetch", "fetch under the repository's lock", lambda a: repos.fetch(_home(a), a.name), repo)
    command(
        repository,
        "land",
        "local-only: fast-forward to the approved commit, then bundle",
        lambda a: repos.land(_home(a), a.name, a.branch, a.commit),
        repo,
        arg("--branch", required=True),
        arg("--commit", required=True, help="the full id that was approved"),
    )
    command(repository, "bundle", "save backups/<name>.bundle", lambda a: repos.bundle(_home(a), a.name), repo)
    command(
        repository,
        "leftovers",
        "what a fresh clone of a repository would leave behind",
        lambda a: safety.leftovers(a.path),
        arg("path", help="absolute path of any repository; it is only read"),
    )

    worktree = group("worktree", "refuse to lose unfinished work")
    path = arg("path", help="a worktree of a clone under repos/")
    command(
        worktree,
        "check",
        "is it safe to remove",
        lambda a: safety.check_worktree(_home(a), a.path),
        path,
    )
    command(
        worktree,
        "remove",
        "remove it if it is safe; the branch is kept",
        lambda a: safety.remove_worktree(_home(a), a.path),
        path,
    )
    return parser


def _emit(value):
    # Surrogates (undecodable file names) are escaped, so the output is always valid UTF-8 and JSON.
    text = json.dumps(value, ensure_ascii=False, indent=2)
    sys.stdout.write(text.encode("utf-8", "backslashreplace").decode("utf-8") + "\n")


def main(argv=None):
    try:
        args = build_parser().parse_args(argv)
        result = args.run(args)
        _emit({"ok": True, **result})
        if args.group == "check" and result["problems"]:
            return EXIT_PROBLEMS
        return 0
    except FmError as error:
        _emit({"ok": False, "error": {"code": error.code, "message": error.message, **error.details}})
        return error.exit_code
    except Exception as error:  # a caller always gets JSON back
        message = str(error) if isinstance(error, OSError) else f"{type(error).__name__}: {error}"
        _emit({"ok": False, "error": {"code": "failed", "message": message}})
        return 1
