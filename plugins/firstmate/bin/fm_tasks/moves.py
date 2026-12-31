"""
Moving a task (design section 16), as separate steps with a journal under `tasks/.moves/`.

    start -> (the caller quiets the task) -> backup -> apply -> fix -> verify -> commit

Every step that changes something is written to the journal first, so an interrupted move is either
finished or rolled back by `recover`. Nothing is deleted except copies this module made itself: the
folder of a failed move is set aside in `.trash/`, with whatever was added to it.
"""
import hashlib
import os
import re
import secrets
import shutil
import stat

from . import records
from .common import (
    TEMP_PREFIX,
    FmError,
    NotFound,
    Refused,
    channel_slug,
    is_real_dir,
    now,
    one_line,
    read_json,
    write_bytes,
    write_json,
)

# The records only this command writes. They are history, never rewritten and never to be edited.
_RECORDS = ("task.json", "brief.md", "activity.jsonl")


_MOVE_FAILED = "the move to "


def _checkpoint(_name):
    """Called after each persisted point of a move. Tests replace it to fail or to stop there."""


class _Paths:
    def __init__(self, store, journal):
        identifier = journal["id"]
        self.source = store.path(journal["from"], identifier)
        self.destination = store.path(journal["to"], identifier)
        self.journal = store.journal_path(identifier)
        self.backup = store.path(".moves", f"{identifier}.bak")
        self.partial = store.path(".moves", f"{identifier}.bak.partial")
        self.restore = store.path(".moves", f"{identifier}.restore")
        self.manifest = store.path(".moves", f"{identifier}.manifest.json")


def _journal(store, identifier):
    journal = store.read_journal(identifier)
    if journal is None:
        raise NotFound(f"no move of {identifier} is in progress")
    return journal


def _save(store, journal, step=None, **extra):
    if step:
        journal["step"] = step
    journal.update(extra)
    write_json(store.journal_path(journal["id"]), journal)
    _checkpoint(journal["step"])


# Looking at a folder


def _old_patterns(store, journal):
    """The ways a file can name the folder the task is leaving, and what each becomes."""
    identifier, source, destination = journal["id"], journal["from"], journal["to"]
    roots = [store.root]
    if os.path.realpath(store.root) != store.root:
        roots.append(os.path.realpath(store.root))
    pairs = [(os.path.join(r, source, identifier), os.path.join(r, destination, identifier)) for r in roots]
    name = os.path.basename(store.root)
    pairs.append((f"{name}/{source}/{identifier}", f"{name}/{destination}/{identifier}"))
    return [
        (re.compile(re.escape(os.fsencode(old)) + rb"(?![A-Za-z0-9_-])"), os.fsencode(new))
        for old, new in pairs
    ]


def _mentions(data, patterns):
    return any(pattern.search(data) for pattern, _ in patterns)


def _rewrite(data, patterns):
    for pattern, new in patterns:
        data = pattern.sub(lambda _match, new=new: new, data)
    return data


def _is_binary(data):
    return b"\0" in data


def _entries(folder):
    """(relative path, full path, lstat) of everything in `folder`, links not followed."""
    stack = [""]
    while stack:
        relative = stack.pop()
        for name in sorted(os.listdir(os.path.join(folder, relative))):
            if name.startswith(TEMP_PREFIX):
                continue
            child = os.path.join(relative, name)
            full = os.path.join(folder, child)
            info = os.lstat(full)
            if stat.S_ISDIR(info.st_mode):
                stack.append(child)
            yield child, full, info


def _read(path):
    with open(path, "rb") as handle:
        return handle.read()


def _describe(full, info, patterns):
    if stat.S_ISDIR(info.st_mode):
        return {"type": "dir"}
    if stat.S_ISLNK(info.st_mode):
        target = os.readlink(full)
        return {"type": "link", "target": target, "mentionsOld": _mentions(os.fsencode(target), patterns)}
    if not stat.S_ISREG(info.st_mode):
        raise FmError(f"{full} is not a file, folder or link, so it cannot be backed up")
    data = _read(full)
    return {
        "type": "file",
        "sha256": hashlib.sha256(data).hexdigest(),
        "mentionsOld": _mentions(data, patterns),
        "binary": _is_binary(data),
    }


def _manifest(folder, patterns):
    return {relative: _describe(full, info, patterns) for relative, full, info in _entries(folder)}


def _copy(source, destination):
    shutil.copytree(source, destination, symlinks=True, ignore=shutil.ignore_patterns(f"{TEMP_PREFIX}*"))


def _remove(path):
    """Delete a copy this module made. Never a task folder."""
    if os.path.lexists(path):
        if is_real_dir(path):
            # A copy keeps read-only folders read-only, which would stop their removal.
            for base, folders, _files in os.walk(path):
                for folder in (base, *(os.path.join(base, name) for name in folders)):
                    if not os.path.islink(folder):
                        os.chmod(folder, os.stat(folder).st_mode | stat.S_IRWXU)
            shutil.rmtree(path)
        else:
            os.unlink(path)


# Steps 1 and 2


def start(store, identifier, destination):
    channel_slug(destination)
    with store.lock():
        if os.path.exists(store.journal_path(identifier)):
            raise Refused(f"task {identifier} is already being moved")
        folder, task = store.load_task(identifier)
        source = os.path.basename(os.path.dirname(folder))
        lifecycle = task["lifecycle"]
        if lifecycle == "moving":
            raise Refused(f"task {identifier} is marked as moving, but has no journal; see `check`")
        if lifecycle == "starting" and not task["error"]:
            raise Refused(f"task {identifier} is still starting")
        if store.read_channel(destination)["archived"]:
            raise Refused(f"channel {destination} is archived")
        if destination == source:
            raise Refused(f"task {identifier} is already in {destination}")
        if os.path.lexists(store.path(destination, identifier)):
            raise Refused(f"{destination} already has a folder named {identifier}")
        journal = {
            "id": identifier,
            "move": secrets.token_hex(6),
            "from": source,
            "to": destination,
            "previousLifecycle": lifecycle,
            "previousError": task["error"],
            # Nothing to finish for a task that was never sent a message, and telling it would start a turn.
            "needsQuiet": lifecycle == "open" and not task.get("awaitingBrief"),
            "step": "recorded",
            "startedAt": now(),
        }
        os.makedirs(store.path(".moves"), exist_ok=True)
        _save(store, journal)
        task["lifecycle"] = "moving"
        store.write_task(folder, task)
        records.append_activity(folder, "move", {"action": "start", "from": source, "to": destination})
    return {"move": journal}


# Step 4


def backup(store, identifier, quiet=False, runtime=None):
    """The caller must first have had the task agent and every worker go idle (step 3)."""
    with store.lock():
        journal = _journal(store, identifier)
        if journal["step"] != "recorded":
            raise Refused(f"the move of {identifier} is past the backup (step {journal['step']})")
        if records.is_running((runtime or {}).get(identifier, {})):
            raise Refused(f"task {identifier} still has an agent or worker running")
        if journal["needsQuiet"] and not quiet:
            raise Refused(
                "ask the task agent to finish its turn, stop its workers and write its summary, wait until "
                "all of them are idle, then say so with --quiet",
                requires="--quiet",
            )
        paths = _Paths(store, journal)
        try:
            _remove(paths.partial)
            _remove(paths.backup)
            patterns = _old_patterns(store, journal)
            _copy(paths.source, paths.partial)
            manifest = _manifest(paths.source, patterns)
            if _manifest(paths.partial, patterns) != manifest:
                raise FmError("the folder changed while it was being copied; the task is not quiet")
            os.rename(paths.partial, paths.backup)
            write_json(paths.manifest, manifest)
            _save(store, journal, "backed-up")
        except Exception as error:
            # Free the space first: undoing has records to write.
            _remove(paths.partial)
            if journal["step"] == "recorded":
                _remove(paths.backup)
                _remove(paths.manifest)
            _roll_back(store, journal, f"the backup could not be written: {error}")
            raise FmError(f"the move did not start: the backup could not be written: {error}") from error
    return {"move": journal, "files": len(manifest)}


# Steps 5 and 6


def _rolling_back_on_failure(store, journal, what, action):
    try:
        return action()
    except Exception as error:
        _roll_back(store, journal, f"{what}: {error}")
        raise FmError(f"{what}, so the move was rolled back: {error}", rolledBack=True) from error


def apply(store, identifier):
    """Rename the folder into the destination channel."""
    with store.lock():
        journal = _journal(store, identifier)
        if journal["step"] not in ("backed-up", "moving", "moved"):
            raise Refused(f"cannot move the folder at step {journal['step']}")
        paths = _Paths(store, journal)

        def move():
            at_source = os.path.lexists(paths.source)
            at_destination = os.path.lexists(paths.destination)
            if at_source == at_destination:
                raise FmError("the folder is in both channels" if at_source else "the folder is in neither channel")
            if at_source:
                _save(store, journal, "moving")
                os.rename(paths.source, paths.destination)
            _save(store, journal, "moved")

        _rolling_back_on_failure(store, journal, "the folder could not be moved", move)
    return {"move": journal, "folder": paths.destination}


def fix(store, identifier):
    """Rewrite the old folder path. What needs judgement is reported, not changed."""
    with store.lock():
        journal = _journal(store, identifier)
        paths = _Paths(store, journal)
        if journal["step"] not in ("backed-up", "moving", "moved", "fixed") or not os.path.isdir(paths.destination):
            raise Refused(f"the folder of {identifier} has not been moved yet")
        patterns = _old_patterns(store, journal)
        # `#channel`, or a path into it. The bare word would match ordinary prose ("in general").
        old_channel = re.escape(journal["from"].encode())
        channel_mention = re.compile(
            rb"#" + old_channel + rb"(?![A-Za-z0-9_-])|(?<![A-Za-z0-9_-])" + old_channel + rb"/[A-Za-z0-9_.-]"
        )
        changed, unrewritten, mentions = [], [], []

        def rewrite():
            for relative, full, info in _entries(paths.destination):
                if relative in _RECORDS:
                    continue
                if stat.S_ISLNK(info.st_mode):
                    target = os.fsencode(os.readlink(full))
                    if _mentions(target, patterns):
                        temp = os.path.join(os.path.dirname(full), f"{TEMP_PREFIX}link")
                        _remove(temp)
                        os.symlink(os.fsdecode(_rewrite(target, patterns)), temp)
                        os.replace(temp, full)
                        changed.append(relative)
                    continue
                if not stat.S_ISREG(info.st_mode):
                    continue
                data = _read(full)
                if _is_binary(data):
                    if _mentions(data, patterns):
                        unrewritten.append(relative)
                    continue
                if _mentions(data, patterns):
                    data = _rewrite(data, patterns)
                    write_bytes(full, data)
                    changed.append(relative)
                if channel_mention.search(data):
                    mentions.append(relative)
            _save(store, journal, "fixed")

        _rolling_back_on_failure(store, journal, "the paths could not be rewritten", rewrite)
    return {
        "move": journal,
        "folder": paths.destination,
        "changed": sorted(changed),
        "unrewritten": sorted(unrewritten),
        "mentionsOldChannel": sorted(mentions),
    }


# Step 7


def _problems(store, journal):
    paths = _Paths(store, journal)
    if not os.path.isdir(paths.destination) or os.path.islink(paths.destination):
        return [f"the folder is not at {paths.destination}"]
    problems = []
    if os.path.lexists(paths.source):
        problems.append(f"something is still at {paths.source}")
    if journal["step"] == "recorded" or not os.path.exists(paths.manifest):
        return [*problems, "there is no backup to compare with"]
    before = read_json(paths.manifest)
    patterns = _old_patterns(store, journal)
    after = _manifest(paths.destination, patterns)
    for relative, was in sorted(before.items()):
        is_now = after.get(relative)
        if is_now is None:
            problems.append(f"{relative} is missing")
        elif is_now["type"] != was["type"]:
            problems.append(f"{relative} is now a {is_now['type']}")
        elif was["type"] != "dir":
            may_differ = relative not in _RECORDS and (
                relative == "summary.md" or (was["mentionsOld"] and not was.get("binary"))
            )
            key = "sha256" if was["type"] == "file" else "target"
            if not may_differ and is_now[key] != was[key]:
                problems.append(f"{relative} changed")
    for relative, entry in sorted(after.items()):
        unchanged_binary = entry.get("binary") and before.get(relative, {}).get("sha256") == entry.get("sha256")
        if relative not in _RECORDS and entry.get("mentionsOld") and not unchanged_binary:
            problems.append(f"{relative} still names the old folder")
    return problems


def verify(store, identifier):
    with store.lock():
        problems = _problems(store, _journal(store, identifier))
    if problems:
        raise Refused("the move does not check out", problems=problems)
    return {"id": identifier, "verified": True}


# Step 8


def _finish(store, journal):
    paths = _Paths(store, journal)
    _save(store, journal, "committing")
    task = store.read_task(paths.destination)
    # Why it could not start stays true after a move; the note of an earlier failed move does not.
    error = journal["previousError"]
    if error and error.startswith(_MOVE_FAILED):
        error = None
    task.update(channel=journal["to"], lifecycle=journal["previousLifecycle"], error=error)
    store.write_task(paths.destination, task)
    _checkpoint("task-written")

    marker = f"[move {journal['move']}]"
    for slug, line in (
        (journal["from"], f"{journal['id']} moved to {journal['to']}"),
        (journal["to"], f"{journal['id']} moved in from {journal['from']}"),
    ):
        records.append_log(store.path(slug), f"{now()} {line} {marker}", once=marker)
    if not any(e.get("move") == journal["move"] for e in records.read_activity(paths.destination)):
        records.append_activity(
            paths.destination,
            "move",
            {"action": "done", "move": journal["move"], "from": journal["from"], "to": journal["to"]},
        )
    _checkpoint("logged")
    for leftover in (paths.backup, paths.partial, paths.restore, paths.manifest, paths.journal):
        _remove(leftover)
    lifecycle = journal["previousLifecycle"]
    return {
        "id": journal["id"],
        "result": "moved",
        "from": journal["from"],
        "to": journal["to"],
        "folder": paths.destination,
        "lifecycle": lifecycle,
        # Step 9 is the caller's: write here.json in the desk, and tell an open task's agent.
        "here": {"task": journal["id"], "folder": paths.destination, "channel": journal["to"]},
        "tellAgent": journal["needsQuiet"],
    }


def commit(store, identifier):
    """Check the move (step 7) and make it final. A move that does not check out is rolled back."""
    with store.lock():
        journal = _journal(store, identifier)
        if journal["step"] == "committing":
            return _finish(store, journal)
        if journal["step"] in ("recorded", "rolling-back"):
            raise Refused(f"there is nothing to commit at step {journal['step']}")
        problems = _problems(store, journal)
        if problems:
            _roll_back(store, journal, "; ".join(problems))
            raise Refused("the move did not check out and was rolled back", problems=problems, rolledBack=True)
        return _finish(store, journal)


# Undoing


def _roll_back(store, journal, reason):
    """Put the folder back as it was before the move. Safe to run again after any interruption."""
    if journal["step"] == "committing":
        raise Refused("the move was verified and is being committed; `recover` finishes it")
    paths = _Paths(store, journal)
    if journal["step"] != "rolling-back":
        # Decided once, before anything is touched: has the folder been moved or half rewritten?
        # A rename that was announced but never happened leaves nothing to restore.
        touched = (
            journal["step"] in ("moved", "fixed")
            or os.path.lexists(paths.destination)
            or not os.path.lexists(paths.source)
        )
        _save(
            store,
            journal,
            "rolling-back",
            reason=reason,
            restore=touched and journal["step"] != "recorded",
            restoreReady=False,
            setAside=[],
        )
    identifier = journal["id"]

    if journal["restore"]:
        if not journal["restoreReady"]:
            manifest = read_json(paths.manifest)
            patterns = _old_patterns(store, journal)
            _remove(paths.restore)
            _copy(paths.backup, paths.restore)
            if _manifest(paths.restore, patterns) != manifest:
                raise FmError(f"the backup at {paths.backup} does not match its list; nothing was changed")
            _save(store, journal, restoreReady=True)
        # The restored copy disappears only by taking the old place, so this is safe to repeat.
        if os.path.lexists(paths.restore):
            for current in (paths.destination, paths.source):
                if os.path.lexists(current):
                    aside = store.trash_destination(f"{identifier}-failed-move")
                    _save(store, journal, setAside=[*journal["setAside"], aside])
                    os.rename(current, aside)
                    _checkpoint("set-aside")
            os.rename(paths.restore, paths.source)
            _checkpoint("restored")
    elif not os.path.lexists(paths.source) and os.path.lexists(paths.destination):
        os.rename(paths.destination, paths.source)

    task = store.read_task(paths.source)
    error = f"{_MOVE_FAILED}{journal['to']} failed: {journal['reason']}"
    task.update(channel=journal["from"], lifecycle=journal["previousLifecycle"], error=error[:2000])
    store.write_task(paths.source, task)
    if not any(e.get("move") == journal["move"] for e in records.read_activity(paths.source)):
        records.append_activity(
            paths.source,
            "move",
            {"action": "cancelled", "move": journal["move"], "to": journal["to"], "error": journal["reason"]},
        )
    set_aside = [path for path in journal["setAside"] if os.path.lexists(path)]
    for leftover in (paths.backup, paths.partial, paths.restore, paths.manifest, paths.journal):
        _remove(leftover)
    return {
        "id": identifier,
        "result": "rolled-back",
        "from": journal["from"],
        "to": journal["to"],
        "folder": paths.source,
        "lifecycle": journal["previousLifecycle"],
        "reason": journal["reason"],
        # The failed copy, kept: anything added to the folder during the move is in it.
        "setAside": set_aside,
        "tellAgent": journal["needsQuiet"],
    }


def rollback(store, identifier, reason):
    reason = one_line(reason, "reason", 1000)
    with store.lock():
        return _roll_back(store, _journal(store, identifier), reason)


def recover(store):
    """
    At plugin start, with no mover running: finish every move that checks out, roll back the rest.
    """
    results, failures = [], []
    with store.lock():
        for identifier in store.journal_ids():
            try:
                journal = _journal(store, identifier)
                if journal["step"] == "committing":
                    results.append(_finish(store, journal))
                elif journal["step"] == "rolling-back":
                    results.append(_roll_back(store, journal, journal["reason"]))
                elif journal["step"] != "recorded" and not _problems(store, journal):
                    results.append(_finish(store, journal))
                else:
                    results.append(_roll_back(store, journal, "the move was interrupted"))
            except (FmError, OSError, KeyError, TypeError, ValueError) as error:
                failures.append({"id": identifier, "problem": str(error)})
    if failures:
        raise FmError("some moves could not be recovered", failures=failures, recovered=results)
    return {"recovered": results}


def status(store):
    return {"moves": [store.read_journal(identifier) for identifier in store.journal_ids()]}
