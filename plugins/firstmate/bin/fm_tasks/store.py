"""The tasks folder: where channels and tasks are, and how they are found."""
import contextlib
import os
import secrets

from . import records
from .common import (
    CHANNEL_SLUG,
    TASK_ID,
    FmError,
    NotFound,
    Refused,
    channel_slug,
    file_lock,
    is_real_dir,
    now,
    read_json,
    read_text,
    task_id,
    write_json,
    write_text,
)

GENERAL = "general"


class Store:
    def __init__(self, root):
        self.root = root

    def path(self, *parts):
        return os.path.join(self.root, *parts)

    @contextlib.contextmanager
    def lock(self):
        """Held around every change to a record, so two calls cannot lose each other's lines."""
        self.require()
        with file_lock(self.path(".lock")):
            yield

    def require(self):
        if not is_real_dir(self.root):
            raise NotFound(f"no tasks folder at {self.root}; run `fm-tasks init`")

    # Channels

    def channel_dir(self, slug):
        return self.path(channel_slug(slug))

    def channel_slugs(self):
        """Every folder that could be a channel. Dot folders are the command's own."""
        self.require()
        return sorted(
            name
            for name in os.listdir(self.root)
            if CHANNEL_SLUG.fullmatch(name) and is_real_dir(self.path(name))
        )

    def read_channel(self, slug):
        folder = self.channel_dir(slug)
        if not is_real_dir(folder):
            raise NotFound(f"no channel {slug}")
        text = read_text(os.path.join(folder, "channel.md"))
        channel = None if text is None else records.parse_channel(text)
        if channel is None:
            raise FmError(f"channel {slug} has no readable channel.md")
        return {"slug": slug, **channel}

    def write_channel(self, folder, channel):
        write_text(os.path.join(folder, "channel.md"), records.render_channel(channel))

    # Tasks

    def task_dirs(self, slug):
        folder = self.channel_dir(slug)
        if not is_real_dir(folder):
            return []
        return sorted(
            name
            for name in os.listdir(folder)
            if TASK_ID.fullmatch(name) and is_real_dir(os.path.join(folder, name))
        )

    def find_task(self, identifier):
        """The one folder of a task. Returns (channel slug, folder)."""
        task_id(identifier)
        found = [
            (slug, self.path(slug, identifier))
            for slug in self.channel_slugs()
            if is_real_dir(self.path(slug, identifier))
        ]
        if not found:
            raise NotFound(f"no task {identifier}")
        if len(found) > 1:
            raise FmError(f"task {identifier} is in more than one channel: {[s for s, _ in found]}")
        return found[0]

    def read_task(self, folder):
        path = os.path.join(folder, "task.json")
        return records.validate_task(read_json(path), path)

    def write_task(self, folder, task):
        write_json(os.path.join(folder, "task.json"), task)

    def load_task(self, identifier):
        _, folder = self.find_task(identifier)
        task = self.read_task(folder)
        if task["id"] != identifier:
            raise FmError(f"{folder}/task.json names another task: {task['id']}")
        return folder, task

    def new_id(self, title):
        words = "".join(c if c.isascii() and c.isalnum() else " " for c in title.lower()).split()
        slug = ""
        for word in words:
            candidate = f"{slug}-{word}" if slug else word[:32]
            if len(candidate) > 32:
                break
            slug = candidate
        taken = set()
        for channel in self.channel_slugs():
            taken.update(self.task_dirs(channel))
        trash = self.path(".trash")
        if os.path.isdir(trash):
            taken.update(os.listdir(trash))
        alphabet = "abcdefghjkmnpqrstuvwxyz23456789"
        while True:
            candidate = f"{slug or 'task'}-{''.join(secrets.choice(alphabet) for _ in range(4))}"
            if candidate not in taken:
                return candidate

    # Moves (read here because other operations must respect a move in progress)

    def journal_path(self, identifier):
        return self.path(".moves", f"{task_id(identifier)}.json")

    def read_journal(self, identifier):
        path = self.journal_path(identifier)
        return read_json(path) if os.path.exists(path) else None

    def journal_ids(self):
        folder = self.path(".moves")
        if not os.path.isdir(folder):
            return []
        return sorted(
            name[: -len(".json")]
            for name in os.listdir(folder)
            if name.endswith(".json")
            and not name.endswith(".manifest.json")
            and TASK_ID.fullmatch(name[: -len(".json")])
        )

    def refuse_if_moving(self, identifier):
        if os.path.exists(self.journal_path(identifier)):
            raise Refused(f"task {identifier} is being moved")

    def trash_destination(self, name):
        trash = self.path(".trash")
        os.makedirs(trash, exist_ok=True)
        stamp = now().replace(":", "").replace("-", "")
        candidate = os.path.join(trash, name)
        counter = 1
        while os.path.lexists(candidate):
            candidate = os.path.join(trash, f"{name}.{stamp}.{counter}")
            counter += 1
        return candidate
