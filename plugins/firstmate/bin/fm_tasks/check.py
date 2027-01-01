"""Broken records: everything a screen or an agent could not rely on."""
import os

from . import records
from .common import CHANNEL_SLUG, TASK_ID, TEMP_PREFIX, FmError, is_real_dir, read_json, read_text
from .store import GENERAL
from .tasks import instruction_files


def run(store):
    """Returns {"problems": [...], "warnings": [...]}; reads only."""
    store.require()
    problems, warnings = [], []

    def problem(path, message):
        problems.append({"path": path, "message": message})

    def warn(path, message):
        warnings.append({"path": path, "message": message})

    for path in instruction_files(store.root):
        problem(path, "task agents would inherit these instructions")
    if not is_real_dir(store.path(GENERAL)):
        problem(store.path(GENERAL), "the general channel is missing")

    seen = {}
    for name in sorted(os.listdir(store.root)):
        path = store.path(name)
        if name.startswith(TEMP_PREFIX):
            warn(path, "left over from an interrupted write")
            continue
        if name.startswith("."):
            continue
        if not is_real_dir(path):
            problem(path, "not a channel folder")
            continue
        if not CHANNEL_SLUG.fullmatch(name):
            problem(path, "not a valid channel slug, so it is ignored")
            continue
        text = read_text(os.path.join(path, "channel.md"))
        channel = None if text is None else records.parse_channel(text)
        if channel is None:
            problem(os.path.join(path, "channel.md"), "missing or unreadable")
        elif name == GENERAL and channel["archived"]:
            problem(path, "general is archived")
        for entry in sorted(os.listdir(path)):
            folder = os.path.join(path, entry)
            if entry.startswith(TEMP_PREFIX):
                warn(folder, "left over from an interrupted write")
                continue
            if os.path.islink(folder):
                problem(folder, "a link; tasks are real folders")
                continue
            if not os.path.isdir(folder):
                continue
            if not TASK_ID.fullmatch(entry):
                problem(folder, "not a task id, so it is ignored")
                continue
            seen.setdefault(entry, []).append(name)
            _check_task(store, name, entry, folder, channel, problem, warn)

    for identifier, channels in seen.items():
        if len(channels) > 1:
            problem(store.root, f"task {identifier} is in several channels: {', '.join(channels)}")
    for identifier in store.journal_ids():
        warn(store.journal_path(identifier), "a move is in progress or was interrupted (`move recover`)")
    return {"problems": problems, "warnings": warnings}


def _check_task(store, slug, identifier, folder, channel, problem, warn):
    path = os.path.join(folder, "task.json")
    try:
        task = records.validate_task(read_json(path), path)
    except (FmError, OSError, TypeError) as error:
        problem(path, str(error))
        return
    moving = os.path.exists(store.journal_path(identifier))
    if task["id"] != identifier:
        problem(path, f"names another task: {task['id']}")
    if task["channel"] != slug and not moving:
        problem(path, f"says channel {task['channel']}, but the folder is in {slug}")
    if task["lifecycle"] == "moving" and not moving:
        problem(path, "is marked as moving, but no move is recorded")
    if channel and channel["archived"] and task["lifecycle"] not in records.CLOSED and not records.is_spare(task):
        problem(folder, "an open task in an archived channel")
    if read_text(os.path.join(folder, "brief.md")) is None:
        problem(folder, "brief.md is missing")
    for event in records.read_activity(folder):
        if event.get("type") == "unreadable":
            problem(os.path.join(folder, "activity.jsonl"), "has an unreadable line")
            break
    if os.path.lexists(os.path.join(folder, "summary.md")) and records.read_summary(folder) is None:
        warn(os.path.join(folder, "summary.md"), "has no readable state")
