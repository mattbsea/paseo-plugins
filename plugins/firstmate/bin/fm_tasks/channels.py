"""Channels: create, rename, archive, delete (design section 5.1)."""
import os
import shutil
import tempfile

from . import records
from .common import (
    TEMP_PREFIX,
    FmError,
    Invalid,
    Refused,
    channel_slug,
    file_lock,
    now,
    one_line,
)
from .store import GENERAL


def _slug_from(name):
    words = "".join(c if c.isascii() and c.isalnum() else " " for c in name.lower()).split()
    return "-".join(words)[:40].rstrip("-")


def _build(store, slug, name, icon, purpose):
    """Make the folder under a temporary name, then rename it into place."""
    temp = tempfile.mkdtemp(prefix=TEMP_PREFIX, dir=store.root)
    try:
        channel = {"name": name, "icon": icon, "created": now()[:10], "archived": False, "purpose": purpose}
        store.write_channel(temp, channel)
        os.chmod(temp, 0o755)
        os.rename(temp, store.path(slug))
    except BaseException:
        shutil.rmtree(temp, ignore_errors=True)
        raise
    return {"slug": slug, **channel}


def init(store):
    """Make the tasks folder and its `general` channel. Safe to run again."""
    os.makedirs(store.root, exist_ok=True)
    with file_lock(store.path(".lock")):
        created = not os.path.lexists(store.path(GENERAL))
        if created:
            _build(store, GENERAL, "General", "inbox", "Tasks that belong to no other channel.")
    return {"root": store.root, "createdGeneral": created}


def create(store, name, slug=None, icon="hash", purpose=""):
    name = one_line(name, "channel name", 100)
    icon = one_line(icon, "icon", 40)
    slug = channel_slug(slug if slug is not None else _slug_from(name))
    with store.lock():
        if os.path.lexists(store.path(slug)):
            raise Refused(f"channel {slug} already exists")
        return _build(store, slug, name, icon, purpose.strip())


def edit(store, slug, name=None, icon=None, purpose=None):
    """Renaming changes the `name:` line only, so no path moves."""
    channel_slug(slug)
    if slug == GENERAL and name is not None:
        raise Refused("general cannot be renamed")
    if name is None and icon is None and purpose is None:
        raise Invalid("nothing to change")
    with store.lock():
        channel = store.read_channel(slug)
        if name is not None:
            channel["name"] = one_line(name, "channel name", 100)
        if icon is not None:
            channel["icon"] = one_line(icon, "icon", 40)
        if purpose is not None:
            channel["purpose"] = purpose.strip()
        store.write_channel(store.channel_dir(slug), channel)
    return channel


def _ends(journal):
    return (journal.get("from"), journal.get("to"))


def _moves_into(store, slug):
    return [
        identifier
        for identifier in store.journal_ids()
        if slug in _ends(store.read_journal(identifier) or {})
    ]


def set_archived(store, slug, archived):
    channel_slug(slug)
    if slug == GENERAL:
        raise Refused("general cannot be archived")
    with store.lock():
        channel = store.read_channel(slug)
        if archived:
            open_tasks = []
            for identifier in store.task_dirs(slug):
                try:
                    task = store.read_task(store.path(slug, identifier))
                except FmError:
                    open_tasks.append(identifier)
                    continue
                # A spare nobody has written to does not hold a channel open: the captain cannot see it.
                if task["lifecycle"] not in records.CLOSED and not records.is_spare(task):
                    open_tasks.append(identifier)
            open_tasks.extend(_moves_into(store, slug))
            if open_tasks:
                raise Refused(f"channel {slug} has open tasks", tasks=sorted(set(open_tasks)))
        channel["archived"] = archived
        store.write_channel(store.channel_dir(slug), channel)
    return channel


def delete(store, slug):
    """Only an empty channel, and only as far as the trash."""
    channel_slug(slug)
    if slug == GENERAL:
        raise Refused("general cannot be deleted")
    with store.lock():
        store.read_channel(slug)
        folder = store.channel_dir(slug)
        # Any folder counts, readable as a task or not: move the tasks out first.
        inside = sorted(n for n in os.listdir(folder) if os.path.isdir(os.path.join(folder, n)))
        inside += _moves_into(store, slug)
        if inside:
            raise Refused(f"channel {slug} is not empty", contains=inside)
        destination = store.trash_destination(f"channel-{slug}")
        os.rename(folder, destination)
    return {"slug": slug, "trashed": destination}


def _is_spare(store, slug, identifier):
    try:
        return records.is_spare(store.read_task(store.path(slug, identifier)))
    except FmError:
        return False


def listing(store):
    channels, broken = [], []
    for slug in store.channel_slugs():
        try:
            channel = store.read_channel(slug)
        except FmError as error:
            broken.append({"slug": slug, "problem": error.message})
            continue
        channel["tasks"] = sum(1 for identifier in store.task_dirs(slug) if not _is_spare(store, slug, identifier))
        channels.append(channel)
    return {"channels": channels, "broken": broken}
