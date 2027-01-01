"""The record formats of the design's section 5, and the state shown for a task."""
import json
import os
import re

from .common import CHANNEL_SLUG, Invalid, FmError, now, read_text, write_text

LIFECYCLES = ("queued", "starting", "open", "paused", "moving", "done", "cancelled")
CLOSED = ("done", "cancelled")
CREATED_FROM = ("screen", "first-mate", "suggestion", "recurring")
# A recurring watch's file name: also the name of its state file in `.recurring/`.
WATCH_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,99}")
SUMMARY_STATES = ("working", "question", "review", "waiting", "failed")
AGENT_STATES = ("running", "idle", "error", "gone", "none")

TASK_FIELDS = (
    "id",
    "title",
    "channel",
    "createdAt",
    "createdFrom",
    "lifecycle",
    "agentId",
    "pastAgentIds",
    "workspaceId",
    "provider",
    "model",
    "modeId",
    "thinkingOptionId",
    "closedAt",
    "error",
)

_SUMMARY_LIMIT = 1_000_000


# channel.md


def render_channel(channel):
    purpose = channel["purpose"].strip()
    return (
        f"name: {channel['name']}\n"
        f"icon: {channel['icon']}\n"
        f"created: {channel['created']}\n"
        f"archived: {'yes' if channel['archived'] else 'no'}\n"
        "\n## Purpose\n"
        f"{purpose}\n"
    )


def parse_channel(text):
    """The channel a `channel.md` describes, or None when it is not one."""
    head, marker, purpose = text.partition("\n## Purpose")
    fields = _header(head)
    if not fields.get("name") or fields.get("archived") not in ("yes", "no") or not marker:
        return None
    return {
        "name": fields["name"],
        "icon": fields.get("icon", ""),
        "created": fields.get("created", ""),
        "archived": fields["archived"] == "yes",
        "purpose": purpose.strip(),
    }


def _header(text):
    fields = {}
    for line in text.split("\n"):
        key, separator, value = line.partition(":")
        if separator and key.strip() and " " not in key.strip():
            fields.setdefault(key.strip().lower(), value.strip())
    return fields


# summary.md


def parse_actions(text):
    """`Label => prompt | Label => prompt`, by the backlog's rules (`server/backlog.ts`)."""
    entries = [""]
    index = 0
    while index < len(text):
        char = text[index]
        following = text[index + 1] if index + 1 < len(text) else ""
        if char == "\\" and following and following in "\\|()":
            entries[-1] += following
            index += 2
            continue
        if char == "|":
            entries.append("")
        else:
            entries[-1] += char
        index += 1
    actions = []
    for entry in entries:
        label, arrow, prompt = entry.partition(" => ")
        if arrow and label.strip() and prompt.strip():
            actions.append({"label": label.strip(), "prompt": prompt.strip()})
    return actions


def parse_summary(text):
    """A task agent's summary, leniently. None when it has no usable `state:` line."""
    lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    header = []
    sections = {}
    current = None
    for line in lines:
        if line.startswith("## "):
            current = line[3:].strip().lower()
            sections[current] = []
        elif current is None:
            header.append(line)
        else:
            sections[current].append(line)
    fields = _header("\n".join(header))
    state = fields.get("state", "").lower()
    if state not in SUMMARY_STATES:
        return None

    def section(name):
        return "\n".join(sections.get(name, [])).strip()

    return {
        "state": state,
        "hold": fields.get("hold") or None,
        "actions": parse_actions(fields.get("actions", "")),
        "waitingOn": fields.get("waiting-on") or None,
        "prs": [pr for pr in fields.get("prs", "").replace(",", " ").split()],
        "repos": _repos(fields.get("repos", "")),
        "updated": fields.get("updated") or None,
        "goal": section("goal"),
        "now": section("now"),
        "decisions": section("decisions"),
        "forOtherTasks": section("for the other tasks"),
    }


def _repos(value):
    """`name@branch, name@branch`."""
    repos = []
    for item in value.split(","):
        name, _, branch = item.strip().partition("@")
        if name:
            repos.append({"name": name, "branch": branch or None})
    return repos


def _summary_text(folder):
    try:
        return read_text(os.path.join(folder, "summary.md"), _SUMMARY_LIMIT)
    except OSError:
        return None


def read_summary(folder):
    text = _summary_text(folder)
    return None if text is None else parse_summary(text)


def summary_repos(folder):
    """The `repos:` line, also from a summary too broken to show: a safety check must not miss it."""
    text = _summary_text(folder) or ""
    head = text.replace("\r", "\n").split("\n## ", 1)[0]
    return _repos(_header(head).get("repos", ""))


# Runtime facts: what only the caller can know.


def parse_runtime(text):
    """`{"<task id>": {"agent": …, "workersRunning": n, "permission": bool, "stalled": bool,
    "offline": "<machines>"}}`."""
    try:
        value = json.loads(text)
    except ValueError as error:
        raise Invalid(f"runtime is not valid JSON: {error}") from error
    if not isinstance(value, dict):
        raise Invalid("runtime must be an object keyed by task id")
    for key, facts in value.items():
        if not isinstance(facts, dict):
            raise Invalid(f"runtime for {key} must be an object")
        unknown = set(facts) - {"agent", "workersRunning", "permission", "stalled", "offline"}
        if unknown:
            raise Invalid(f"unknown runtime fields for {key}: {', '.join(sorted(unknown))}")
        if facts.get("agent", "none") not in AGENT_STATES:
            raise Invalid(f"runtime agent for {key} must be one of {', '.join(AGENT_STATES)}")
        workers = facts.get("workersRunning", 0)
        if not isinstance(workers, int) or isinstance(workers, bool) or workers < 0:
            raise Invalid(f"runtime workersRunning for {key} must be a whole number")
        for flag in ("permission", "stalled"):
            if not isinstance(facts.get(flag, False), bool):
                raise Invalid(f"runtime {flag} for {key} must be true or false")
        if not isinstance(facts.get("offline", ""), str):
            raise Invalid(f"runtime offline for {key} must be the machine's name")
    return value


def is_spare(task):
    """Opened for Add a task and not yet sent a message. It is not shown as a task: see `listing`."""
    return bool(task.get("awaitingBrief")) and task["lifecycle"] in ("starting", "open")


def is_running(facts):
    return facts.get("agent") == "running" or facts.get("workersRunning", 0) > 0


def derive_state(task, summary, facts, moving_to=None):
    """Section 5.5: the first rule that matches wins. Returns (state, detail)."""
    lifecycle = task["lifecycle"]
    if lifecycle in CLOSED:
        return lifecycle, None
    if lifecycle == "moving":
        return "waiting", f"Moving to #{moving_to}" if moving_to else "Moving"
    if lifecycle in ("paused", "queued"):
        return lifecycle, None
    state = summary["state"] if summary else None
    if task.get("error"):
        return "needs-you", task["error"]
    # "gone" is also how every agent reads after a daemon restart, until it is sent to. A task with no
    # message yet must keep its chat, which is the way to send one, and must not call the captain.
    if facts.get("agent") == "error" or (facts.get("agent") == "gone" and not task.get("awaitingBrief")):
        return "needs-you", f"agent {facts['agent']}"
    if facts.get("permission"):
        return "needs-you", "waiting on a permission"
    if state == "question":
        return "needs-you", summary["hold"]
    if is_running(facts) or lifecycle == "starting":
        return "working", (summary or {}).get("now") or None
    if task.get("awaitingBrief"):
        return "waiting", "No message yet"
    if state == "review":
        return "to-review", summary["now"] or None
    if facts.get("offline"):
        return "waiting", f"Waiting: {' '.join(facts['offline'].split())} offline"
    if summary is None:
        return "waiting", "no summary yet"
    if facts.get("stalled") and state == "working":
        return "waiting", "stalled"
    if state == "failed":
        return "waiting", "failed"
    return "waiting", summary["waitingOn"] or summary["now"] or None


# activity.jsonl and log.md. Both are rewritten whole, so a line is never half there.


def append_activity(folder, event_type, data=None, at=None):
    path = os.path.join(folder, "activity.jsonl")
    event = {**(data or {}), "at": at or now(), "type": event_type}
    text = read_text(path) or ""
    if text and not text.endswith("\n"):
        text += "\n"
    write_text(path, text + json.dumps(event, ensure_ascii=False) + "\n")
    return event


def read_activity(folder):
    events = []
    for line in (read_text(os.path.join(folder, "activity.jsonl")) or "").split("\n"):
        if not line.strip():
            continue
        try:
            event = json.loads(line)
        except ValueError:
            event = None
        events.append(event if isinstance(event, dict) else {"type": "unreadable", "line": line})
    return events


def append_log(channel_folder, line, once=None):
    """Add `- <line>` to the channel's log.md, unless a line already holds the marker `once`."""
    path = os.path.join(channel_folder, "log.md")
    text = read_text(path) or ""
    if once and once in text:
        return
    if text and not text.endswith("\n"):
        text += "\n"
    write_text(path, f"{text}- {line}\n")


def validate_task(value, path):
    """A `task.json` that the rest of the command can rely on."""
    if not isinstance(value, dict):
        raise FmError(f"{path} is not an object")
    missing = [field for field in TASK_FIELDS if field not in value]
    if missing:
        raise FmError(f"{path} lacks {', '.join(missing)}")
    if value["lifecycle"] not in LIFECYCLES:
        raise FmError(f"{path} has an unknown lifecycle: {value['lifecycle']!r}")
    if not isinstance(value["channel"], str) or not CHANNEL_SLUG.fullmatch(value["channel"]):
        raise FmError(f"{path} has a bad channel: {value['channel']!r}")
    if not isinstance(value["pastAgentIds"], list):
        raise FmError(f"{path}: pastAgentIds is not a list")
    return value
