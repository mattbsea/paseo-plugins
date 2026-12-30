"""Errors, safe file writes, locks, names and git."""
import contextlib
import datetime
import fcntl
import json
import os
import re
import subprocess
import tempfile


class FmError(Exception):
    """A failure the command reports as JSON. `exit_code` says what kind."""

    exit_code = 1
    code = "failed"

    def __init__(self, message, **details):
        super().__init__(message)
        self.message = message
        self.details = details


class Invalid(FmError):
    exit_code = 2
    code = "invalid"


class NotFound(FmError):
    exit_code = 3
    code = "not-found"


class Refused(FmError):
    exit_code = 4
    code = "refused"


# Names. Each one becomes a path component, so none may hold a separator or start with a dot.

CHANNEL_SLUG = re.compile(r"[a-z0-9][a-z0-9-]{0,39}")
TASK_ID = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*-[a-z0-9]{4}")
REPO_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,99}")


def channel_slug(value):
    if not isinstance(value, str) or not CHANNEL_SLUG.fullmatch(value):
        raise Invalid(f"not a channel slug ([a-z0-9-], at most 40): {value!r}")
    return value


def task_id(value):
    if not isinstance(value, str) or len(value) > 60 or not TASK_ID.fullmatch(value):
        raise Invalid(f"not a task id: {value!r}")
    return value


def repo_name(value):
    if (
        not isinstance(value, str)
        or not REPO_NAME.fullmatch(value)
        or ".." in value
        or value.endswith((".", ".lock"))
    ):
        raise Invalid(f"not a repository name: {value!r}")
    return value


def one_line(value, what, limit=200):
    text = (value or "").strip()
    if not text:
        raise Invalid(f"{what} is empty")
    if len(text) > limit:
        raise Invalid(f"{what} is longer than {limit} characters")
    if any(ord(c) < 32 or c in "\x7f\x85\u2028\u2029" for c in text):
        raise Invalid(f"{what} must be a single line")
    return text


def now():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


# Files.

TEMP_PREFIX = ".fm-tmp-"


def fsync_dir(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_bytes(path, data):
    """Write through a temporary file and rename, so a reader sees the old file or the new one."""
    directory = os.path.dirname(path)
    mode = 0o644
    with contextlib.suppress(FileNotFoundError):
        mode = os.lstat(path).st_mode & 0o777
    fd, temp = tempfile.mkstemp(prefix=TEMP_PREFIX, dir=directory)
    try:
        with os.fdopen(fd, "wb") as handle:
            os.fchmod(handle.fileno(), mode)
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(temp)
        raise
    fsync_dir(directory)


def write_text(path, text):
    write_bytes(path, text.encode("utf-8", "surrogateescape"))


def write_json(path, value):
    write_text(path, json.dumps(value, indent=2, ensure_ascii=False) + "\n")


def read_text(path, limit=None):
    """The text of a regular file, or None when there is none to read."""
    if os.path.islink(path) or not os.path.isfile(path):
        return None
    with open(path, "rb") as handle:
        data = handle.read() if limit is None else handle.read(limit)
    return data.decode("utf-8", "replace")


def read_json(path):
    text = read_text(path)
    if text is None:
        raise NotFound(f"no file at {path}")
    try:
        return json.loads(text)
    except ValueError as error:
        raise FmError(f"{path} is not valid JSON: {error}") from error


def is_real_dir(path):
    return os.path.isdir(path) and not os.path.islink(path)


@contextlib.contextmanager
def file_lock(path):
    """An exclusive flock, compatible with `flock <path> <command>` in a shell."""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd = os.open(path, os.O_RDWR | os.O_CREAT, 0o644)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


# Git.

_GIT_LOCATION_VARS = (
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_COMMON_DIR",
    "GIT_NAMESPACE",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
)


def git(cwd, *args, check=True):
    """Run git in `cwd`. Hooks and the fsmonitor are off: a repository must not run code through us."""
    env = {k: v for k, v in os.environ.items() if k not in _GIT_LOCATION_VARS}
    env.update(
        GIT_TERMINAL_PROMPT="0",
        GIT_OPTIONAL_LOCKS="0",
        GIT_ALLOW_PROTOCOL="file:git:http:https:ssh",
        LC_ALL="C",
    )
    command = ["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", *args]
    try:
        result = subprocess.run(
            command,
            cwd=cwd,
            env=env,
            capture_output=True,
            encoding="utf-8",
            errors="surrogateescape",
            timeout=600,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        raise FmError(f"git {args[0]} could not run in {cwd}: {error}") from error
    if check and result.returncode != 0:
        raise FmError(f"git {args[0]} failed in {cwd}: {result.stderr.strip()}", git=list(args))
    return result
