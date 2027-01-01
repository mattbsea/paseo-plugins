"""Tasks: creation, lifecycle (design sections 7 and 12) and the lists shown to the user."""
import os
import re
import shutil
import tempfile

from . import records, safety
from .common import (
    TEMP_PREFIX,
    FmError,
    Invalid,
    Refused,
    channel_slug,
    now,
    one_line,
    write_text,
)

INSTRUCTION_FILES = ("AGENTS.md", "CLAUDE.md", os.path.join(".claude", "CLAUDE.md"))

_STATE_ORDER = ("needs-you", "to-review", "working", "waiting", "paused", "queued", "done", "cancelled")
_NEEDS_USER = ("needs-you", "to-review")
# An agent writes `updated:`; anything else there must not decide the order.
_TIMESTAMP = re.compile(r"\d{4}-\d{2}-\d{2}T")


def instruction_files(root, user_home=None):
    """Instruction files a harness would pick up from a task folder's parents, stopping below $HOME."""
    found = []
    folder = os.path.abspath(root)
    stop_at = os.path.abspath(user_home if user_home is not None else os.path.expanduser("~"))
    home_prefix = stop_at if stop_at == os.sep else stop_at + os.sep
    under_home = folder == stop_at or folder.startswith(home_prefix)
    while True:
        if under_home and folder == stop_at:
            return found
        found.extend(
            os.path.join(folder, name)
            for name in INSTRUCTION_FILES
            if os.path.lexists(os.path.join(folder, name))
        )
        parent = os.path.dirname(folder)
        if parent == folder:
            return found
        folder = parent


def _occupied(store, runtime, excluding):
    """Tasks counting against the limit: an agent or worker running, or one being started.

    A spare being started is not one: it has nothing to do until it is sent a message."""
    count = 0
    for slug in store.channel_slugs():
        for identifier in store.task_dirs(slug):
            if identifier == excluding:
                continue
            try:
                task = store.read_task(store.path(slug, identifier))
            except FmError:
                continue
            if task["lifecycle"] in records.CLOSED:
                continue
            starting = task["lifecycle"] == "starting" and not task["error"] and not records.is_spare(task)
            if starting or records.is_running(runtime.get(identifier, {})):
                count += 1
    return count


def _full(store, limit, runtime, excluding=None):
    if limit is None:
        return False
    if limit < 1:
        raise Invalid("--limit must be 1 or more")
    if runtime is None:
        raise Invalid("--limit needs --runtime, to know which tasks are running")
    return _occupied(store, runtime, excluding) >= limit


def create(
    store, channel, title, brief, created_from="screen", later=False, limit=None, runtime=None, watch=None, await_brief=False
):
    """`await_brief` files a task whose brief is the first message in its chat: it needs an agent now."""
    channel_slug(channel)
    title = one_line(title, "title")
    if created_from not in records.CREATED_FROM:
        raise Invalid(f"--from must be one of {', '.join(records.CREATED_FROM)}")
    if watch is not None:
        if created_from != "recurring":
            raise Invalid("--watch is only for --from recurring")
        if not records.WATCH_NAME.fullmatch(watch):
            raise Invalid("--watch must be a watch file name: letters, digits, dots, dashes and underscores")
    if await_brief:
        if later or brief.strip():
            raise Invalid("--await-brief takes no brief and cannot be queued")
    elif not brief.strip():
        raise Invalid("the brief is empty")
    with store.lock():
        if store.read_channel(channel)["archived"]:
            raise Refused(f"channel {channel} is archived")
        found = instruction_files(store.root)
        if found:
            raise Refused("task agents would inherit instructions from these files", files=found)
        queued = later or _full(store, limit, runtime)
        if queued and await_brief:
            raise Refused(f"the limit of {limit} tasks working at once is reached; write the task to queue it")
        identifier = store.new_id(title)
        at = now()
        task = {
            "id": identifier,
            "title": title,
            "channel": channel,
            "createdAt": at,
            "createdFrom": created_from,
            "lifecycle": "queued" if queued else "starting",
            "agentId": None,
            "pastAgentIds": [],
            "workspaceId": None,
            "provider": None,
            "model": None,
            "modeId": None,
            "thinkingOptionId": None,
            "closedAt": None,
            "error": None,
            **({"awaitingBrief": True} if await_brief else {}),
        }
        temp = tempfile.mkdtemp(prefix=TEMP_PREFIX, dir=store.channel_dir(channel))
        try:
            write_text(os.path.join(temp, "brief.md"), "" if await_brief else brief.rstrip("\n") + "\n")
            created = {"from": created_from, "channel": channel, **({"watch": watch} if watch else {})}
            records.append_activity(temp, "created", created, at)
            store.write_task(temp, task)
            os.chmod(temp, 0o755)
            folder = store.path(channel, identifier)
            os.rename(temp, folder)
        except BaseException:
            shutil.rmtree(temp, ignore_errors=True)
            raise
    return {"task": task, "folder": folder}


def rename(store, identifier, title):
    title = one_line(title, "title")
    with store.lock():
        store.refuse_if_moving(identifier)
        folder, task = store.load_task(identifier)
        if task["lifecycle"] == "moving":
            raise Refused(f"task {identifier} is being moved")
        previous = task["title"]
        changed = previous != title
        if changed:
            task["title"] = title
            store.write_task(folder, task)
            records.append_activity(folder, "title", {"from": previous, "to": title})
    return {"task": task, "folder": folder, "changed": changed}


def set_brief(store, identifier, brief, title=None):
    """The first message of a task that was waiting for one. Changes nothing for any other task."""
    title = None if title is None else one_line(title, "title")
    if not brief.strip():
        raise Invalid("the brief is empty")
    with store.lock():
        store.refuse_if_moving(identifier)
        folder, task = store.load_task(identifier)
        changed = bool(task.get("awaitingBrief"))
        if changed:
            write_text(os.path.join(folder, "brief.md"), brief.rstrip("\n") + "\n")
            del task["awaitingBrief"]
            if title:
                task["title"] = title
            store.write_task(folder, task)
            records.append_activity(folder, "brief", {"title": task["title"]})
    return {"task": task, "folder": folder, "changed": changed}


def _transition(store, identifier, allowed, verb, change, event=None):
    """One lifecycle step under the lock: check where the task is, change it, record it."""
    with store.lock():
        store.refuse_if_moving(identifier)
        folder, task = store.load_task(identifier)
        if task["lifecycle"] not in allowed:
            raise Refused(f"cannot {verb} a task that is {task['lifecycle']}", lifecycle=task["lifecycle"])
        extra = change(folder, task) or {}
        store.write_task(folder, task)
        records.append_activity(folder, "lifecycle", {"action": verb, "lifecycle": task["lifecycle"], **(event or {})})
    return {"task": task, "folder": folder, **extra}


def _set(**values):
    def change(_folder, task):
        task.update(values)

    return change


def start(store, identifier, limit=None, runtime=None):
    def change(_folder, task):
        if _full(store, limit, runtime, excluding=identifier):
            raise Refused(f"the limit of {limit} tasks working at once is reached")
        task.update(lifecycle="starting", error=None)

    return _transition(store, identifier, ("queued",), "start", change)


def record_agent(store, identifier, **fields):
    """The caller records the id before it creates the agent, so a retry cannot make two."""
    given = {key: one_line(value, key) for key, value in fields.items() if value is not None}
    if not given:
        raise Invalid("nothing to record")

    def change(_folder, task):
        old = task["agentId"]
        if old and given.get("agentId", old) != old:
            task["pastAgentIds"] = [*task["pastAgentIds"], old]
        task.update(given)

    return _transition(store, identifier, ("starting", "open", "paused"), "record-agent", change, given)


def opened(store, identifier):
    return _transition(store, identifier, ("starting",), "open", _set(lifecycle="open", error=None))


def fail(store, identifier, error):
    error = one_line(error, "error", 2000)
    allowed = ("queued", "starting", "open", "paused")
    return _transition(store, identifier, allowed, "fail", _set(error=error), {"error": error})


def clear_error(store, identifier):
    return _transition(store, identifier, records.LIFECYCLES, "clear-error", _set(error=None))


def pause(store, identifier):
    return _transition(store, identifier, ("open",), "pause", _set(lifecycle="paused"))


def resume(store, identifier, limit=None, runtime=None, relaunch=False):
    """Back to open; to starting when a new agent is needed; to the queue when the limit is reached."""

    def change(_folder, task):
        if _full(store, limit, runtime, excluding=identifier):
            lifecycle = "queued"
        else:
            lifecycle = "starting" if relaunch else "open"
        task.update(lifecycle=lifecycle, error=None)

    return _transition(store, identifier, ("paused",), "resume", change)


def _require_idle(identifier, task, agents_idle, runtime):
    if records.is_running((runtime or {}).get(identifier, {})):
        raise Refused(f"task {identifier} still has an agent or worker running")
    if task["lifecycle"] in ("starting", "open", "paused") and not agents_idle:
        raise Refused(
            "stop or quiet the task's agent and workers first, then say so with --agents-idle",
            requires="--agents-idle",
        )


def done(store, home, identifier, agents_idle=False, runtime=None, extra_paths=()):
    """Refused while anything is uncommitted or unlanded. Removes nothing: see `removable`."""

    def change(folder, task):
        _require_idle(identifier, task, agents_idle, runtime)
        work = safety.task_work(home, identifier, records.summary_repos(folder), extra_paths)
        blocking = safety.blocking(work)
        if blocking:
            raise Refused(
                "the task has unfinished or unlanded work (run `repo fetch` if it was merged just now)",
                blocking=blocking,
                **work,
            )
        task.update(lifecycle="done", closedAt=now(), error=None)
        return {"removable": [w["path"] for w in work["worktrees"]], "kept": []}

    return _transition(store, identifier, ("open", "paused"), "done", change)


def cancel(store, home, identifier, agents_idle=False, runtime=None, extra_paths=()):
    """Always allowed once quiet. Clean worktrees may be removed; the rest are kept and listed."""

    def change(folder, task):
        _require_idle(identifier, task, agents_idle, runtime)
        work = safety.task_work(home, identifier, records.summary_repos(folder), extra_paths)
        task.update(lifecycle="cancelled", closedAt=now(), error=None)
        return {
            "removable": [w["path"] for w in work["worktrees"] if not w["unfinished"]],
            "kept": [
                {"path": w["path"], "unfinished": w["unfinished"]} for w in work["worktrees"] if w["unfinished"]
            ],
            "branches": work["branches"],
        }

    return _transition(store, identifier, ("queued", "starting", "open", "paused"), "cancel", change)


def reopen(store, identifier, limit=None, runtime=None):
    """Back to starting, or to the queue when the limit is reached."""

    def change(_folder, task):
        if store.read_channel(task["channel"])["archived"]:
            raise Refused(f"channel {task['channel']} is archived; unarchive it or move the task first")
        if task["agentId"]:
            task["pastAgentIds"] = [*task["pastAgentIds"], task["agentId"]]
        lifecycle = "queued" if _full(store, limit, runtime, excluding=identifier) else "starting"
        task.update(lifecycle=lifecycle, agentId=None, workspaceId=None, closedAt=None, error=None)

    return _transition(store, identifier, records.CLOSED, "reopen", change)


def delete(store, home, identifier, extra_paths=()):
    """To the trash, once closed (or when it never started). None of its worktrees may remain."""
    with store.lock():
        store.refuse_if_moving(identifier)
        folder, task = store.load_task(identifier)
        never_started = task["lifecycle"] == "starting" and task["error"]
        never_asked = task.get("awaitingBrief") and task["lifecycle"] in ("starting", "open")
        if task["lifecycle"] not in records.CLOSED and not never_started and not never_asked:
            raise Refused(f"cannot delete a task that is {task['lifecycle']}; finish or cancel it first")
        work = safety.task_work(home, identifier, records.summary_repos(folder), extra_paths)
        if work["worktrees"]:
            raise Refused("remove the task's worktrees first", worktrees=work["worktrees"])
        destination = store.trash_destination(identifier)
        os.rename(folder, destination)
    return {"id": identifier, "trashed": destination}


def work(store, home, identifier, extra_paths=()):
    folder, _ = store.load_task(identifier)
    found = safety.task_work(home, identifier, records.summary_repos(folder), extra_paths)
    return {"id": identifier, "blocking": safety.blocking(found), **found}


# Activity


def log(store, identifier, event_type, data):
    """An event the caller observed: a message, the end of a turn, a change of state."""
    event_type = one_line(event_type, "event type", 40)
    if not isinstance(data, dict):
        raise Invalid("event data must be a JSON object")
    with store.lock():
        journal = store.read_journal(identifier)
        if journal and journal["step"] != "recorded":
            raise Refused(f"task {identifier} is being moved; its files are frozen until the move ends")
        folder, _ = store.load_task(identifier)
        return {"event": records.append_activity(folder, event_type, data)}


# Reading


def _view(store, slug, folder, task, runtime):
    identifier = task["id"]
    summary = records.read_summary(folder)
    updated = (summary or {}).get("updated") or ""
    if not _TIMESTAMP.match(updated):
        updated = ""
    journal = store.read_journal(identifier) if task["lifecycle"] == "moving" else None
    state, detail = records.derive_state(task, summary, runtime.get(identifier, {}), (journal or {}).get("to"))
    events = records.read_activity(folder)
    last = max((str(e.get("at", "")) for e in events), default="")
    return {
        **task,
        "channel": slug,
        "folder": folder,
        "state": state,
        "detail": detail,
        "updatedAt": max(last, updated, task["createdAt"]),
        "summary": summary,
    }


def show(store, identifier, runtime=None, activity=False):
    folder, task = store.load_task(identifier)
    slug = os.path.basename(os.path.dirname(folder))
    view = _view(store, slug, folder, task, runtime or {})
    if activity:
        view["activity"] = records.read_activity(folder)
    return {"task": view}


def listing(store, channel=None, needs_user=False, runtime=None):
    """Every task with its derived state. A task whose records are broken is listed, not hidden.

    A spare (`records.is_spare`) is not a task to anyone yet: it is returned apart, in `spares`, and
    counts in neither the list nor the badge."""
    if channel is not None:
        store.read_channel(channel)
    tasks, broken = [], []
    for slug in [channel] if channel else store.channel_slugs():
        for identifier in store.task_dirs(slug):
            folder = store.path(slug, identifier)
            try:
                task = store.read_task(folder)
                if task["id"] != identifier:
                    raise FmError(f"task.json names another task: {task['id']}")
                tasks.append(_view(store, slug, folder, task, runtime or {}))
            except (FmError, OSError, TypeError) as error:
                broken.append({"id": identifier, "channel": slug, "problem": str(error)})
    spares = [task for task in tasks if records.is_spare(task)]
    tasks = [task for task in tasks if not records.is_spare(task)]
    badge = sum(1 for task in tasks if task["state"] in _NEEDS_USER)
    tasks.sort(key=lambda t: t["updatedAt"], reverse=True)
    if needs_user:
        tasks = [t for t in tasks if t["state"] in _NEEDS_USER]
    else:
        tasks.sort(key=lambda t: _STATE_ORDER.index(t["state"]))
    return {"tasks": tasks, "needsUser": badge, "broken": broken, "spares": spares}
