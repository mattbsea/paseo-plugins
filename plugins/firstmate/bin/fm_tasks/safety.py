"""Unfinished work: what a worktree holds, what a task has not landed, what a clone would leave behind."""
import os
import re

from . import repos
from .common import FmError, Invalid, NotFound, Refused, git, is_real_dir

_IN_PROGRESS = (
    ("rebase-merge", "a rebase is in progress"),
    ("rebase-apply", "a rebase or am is in progress"),
    ("MERGE_HEAD", "a merge is in progress"),
    ("CHERRY_PICK_HEAD", "a cherry-pick is in progress"),
    ("REVERT_HEAD", "a revert is in progress"),
    ("BISECT_LOG", "a bisect is in progress"),
)


def list_worktrees(clone):
    """`git worktree list`, the main checkout first."""
    out = git(clone, "worktree", "list", "--porcelain", "-z").stdout
    worktrees = []
    current = None
    for item in out.split("\0"):
        if not item:
            current = None
            continue
        key, _, value = item.partition(" ")
        if key == "worktree":
            current = {"path": value, "branch": None, "head": None, "locked": False, "prunable": False}
            worktrees.append(current)
        elif current is not None:
            if key == "HEAD":
                current["head"] = value
            elif key == "branch":
                current["branch"] = value.removeprefix("refs/heads/")
            elif key in ("locked", "prunable"):
                current[key] = True
    return worktrees


def _status(path):
    return git(path, "status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none").stdout.splitlines()


def _hidden_changes(path):
    """Changed files that `git status` is told not to look at (assume-unchanged, skip-worktree)."""
    changed = []
    for entry in git(path, "ls-files", "-v", "-s", "-z").stdout.split("\0"):
        if not entry:
            continue
        info, _, name = entry.partition("\t")
        tag, _mode, sha, *_ = info.split(" ")
        if not (tag.islower() or tag == "S"):
            continue
        full = os.path.join(path, name)
        if not os.path.lexists(full):
            # A sparse checkout leaves skipped files out; that is not a change. A file merely assumed
            # unchanged and then deleted is one.
            if tag.upper() != "S":
                changed.append(name)
            continue
        if os.path.islink(full):
            changed.append(name)  # cannot be compared cheaply, so it counts
            continue
        if os.path.isdir(full):
            continue
        if git(path, "hash-object", f"--path={name}", "--", full).stdout.strip() != sha:
            changed.append(name)
    return changed


def _ignored(path):
    out = git(path, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z").stdout
    return sorted(name for name in out.split("\0") if name)


def _referenced(path, commit):
    out = git(path, "for-each-ref", "--count=1", "--contains", commit, "refs/heads", "refs/remotes", "refs/tags")
    return bool(out.stdout.strip())


def unfinished(worktree):
    """Why removing a linked worktree would lose something. Empty when it would not."""
    path = worktree["path"]
    if worktree["locked"]:
        return ["the worktree is locked"]
    if not is_real_dir(path):
        if worktree["branch"] is None:
            return ["the folder is missing and its commit is on no branch"]
        return []
    reasons = []
    try:
        changes = _status(path)
        if changes:
            reasons.append(f"uncommitted changes: {', '.join(line[3:] for line in changes[:20])}")
        hidden = _hidden_changes(path)
        if hidden:
            reasons.append(f"changes hidden from git status: {', '.join(hidden[:20])}")
        git_dir = git(path, "rev-parse", "--absolute-git-dir").stdout.strip()
        reasons.extend(text for name, text in _IN_PROGRESS if os.path.exists(os.path.join(git_dir, name)))
        if worktree["branch"] is None and worktree["head"] and not _referenced(path, worktree["head"]):
            reasons.append("commits on no branch (detached HEAD)")
    except FmError as error:
        reasons.append(f"could not be checked: {error.message}")
    return reasons


def _linked_worktree(home, path):
    """The clone and entry for a linked worktree of one of our clones; anything else is refused."""
    wanted = os.path.realpath(path)
    for name, clone in home.clones():
        for index, entry in enumerate(list_worktrees(clone)):
            if os.path.realpath(entry["path"]) != wanted:
                continue
            if index == 0:
                raise Refused(f"{path} is the clone itself, not a worktree")
            return name, clone, entry
    raise NotFound(f"{path} is not a worktree of any clone under {home.path('repos')}")


def check_worktree(home, path):
    name, _, entry = _linked_worktree(home, path)
    reasons = unfinished(entry)
    ignored = _ignored(entry["path"]) if is_real_dir(entry["path"]) else []
    report = {
        "repo": name,
        "path": entry["path"],
        "branch": entry["branch"],
        "unfinished": reasons,
        "ignored": ignored,
    }
    if reasons:
        raise Refused(f"{path} holds unfinished work: {'; '.join(reasons)}", **report)
    return report


def remove_worktree(home, path):
    """Remove a finished worktree. Its branch is kept, and there is no way to force."""
    name, _, _ = _linked_worktree(home, path)
    with home.repo_lock(name):
        report = check_worktree(home, path)
        git(home.require_clone(name), "worktree", "remove", "--", report["path"])
    return {**report, "removed": True}


def _other_worktree(path, branch_pattern, named, seen):
    """
    A worktree the caller says the task used, from a repository that need not be under repos/.
    Returns `(worktree_or_none, repo_name, branches)`, or None when there is nothing to check:
    the folder is gone, is not in git, is already listed, or is an unnamed main checkout.
    Passing a named repo's main checkout lets `task done` re-check its branches after its
    linked worktree was removed without listing the main checkout as a worktree.
    """
    if not is_real_dir(path):
        return None
    top = git(path, "rev-parse", "--show-toplevel", check=False)
    if top.returncode != 0:
        return None
    wanted = os.path.realpath(top.stdout.strip())
    if wanted in seen:
        return None
    entries = list_worktrees(wanted)
    index = next((i for i, e in enumerate(entries) if os.path.realpath(e["path"]) == wanted), None)
    if index is None:
        return None
    main = entries[0]["path"]
    name, entry = os.path.basename(main), entries[index]
    if index == 0 and name not in named:
        return None
    reasons = [] if index == 0 else unfinished(entry)
    unlanded, branches = 0, []
    try:
        base = repos.landing_base(main)
        default = repos.default_branch(main)
        if index > 0 and entry["head"]:
            unlanded = repos.unlanded_commits(main, entry["head"], base)
        mine = set(named.get(name, ()))
        for ref in git(main, "for-each-ref", "--format=%(refname:short)", "refs/heads").stdout.split():
            if branch_pattern.fullmatch(ref):
                mine.add(ref)
        for branch in sorted(mine):
            tip = repos.resolve_commit(main, f"refs/heads/{branch}")
            if tip is None or branch == default:
                continue
            count = repos.unlanded_commits(main, tip, base)
            branches.append({"repo": name, "branch": branch, "unlanded": count})
    except FmError as error:
        reasons = [*reasons, f"cannot tell whether its commits have landed: {error.message}"]
        if index == 0:
            branches.append({"repo": name, "branch": "(unknown)", "unlanded": 1})
    if index == 0:
        return None, name, branches
    worktree = {
        "repo": name,
        "repoPath": main,
        "path": entry["path"],
        "branch": entry["branch"],
        "unlanded": unlanded,
        "unfinished": reasons,
        "ignored": _ignored(entry["path"]),
    }
    return worktree, name, branches


def _repository_work(name, clone, mine, branch_pattern, folder_pattern):
    """The task's worktrees and branches in one repository, `mine` being what the summary names there."""
    worktrees, branches = [], []
    mine = set(mine)
    for ref in git(clone, "for-each-ref", "--format=%(refname:short)", "refs/heads").stdout.split():
        if branch_pattern.fullmatch(ref):
            mine.add(ref)
    base = None
    for branch in sorted(mine):
        tip = repos.resolve_commit(clone, f"refs/heads/{branch}")
        if tip is None:
            continue
        base = base or repos.landing_base(clone)
        if branch == repos.default_branch(clone):
            continue
        branches.append({"repo": name, "branch": branch, "unlanded": repos.unlanded_commits(clone, tip, base)})
    for entry in list_worktrees(clone)[1:]:
        branch = entry["branch"]
        named_here = branch in mine and branch != repos.default_branch(clone)
        if not (
            named_here
            or (branch and branch_pattern.fullmatch(branch))
            or folder_pattern.fullmatch(os.path.basename(entry["path"]))
        ):
            continue
        unlanded = 0
        if entry["head"]:
            unlanded = repos.unlanded_commits(clone, entry["head"], repos.landing_base(clone))
        worktrees.append(
            {
                "repo": name,
                "path": entry["path"],
                "branch": entry["branch"],
                "unlanded": unlanded,
                "unfinished": unfinished(entry),
                "ignored": _ignored(entry["path"]) if is_real_dir(entry["path"]) else [],
            }
        )
    return worktrees, branches


def task_work(home, identifier, summary_repos=(), extra_paths=()):
    """
    Everything a task has: its worktrees and branches, and why each is not yet safe. Branches are
    `task/<id>` (`-2`, …), and whatever the summary names, in the clones under repos/; a repository
    the summary names that has no clone there is looked for where data/projects.md says it is.
    `extra_paths` adds worktrees the caller saw the task use, wherever their repository is.
    """
    branch_pattern = re.compile(rf"task/{re.escape(identifier)}(-\d{{1,3}})?")
    folder_pattern = re.compile(rf"{re.escape(identifier)}(-\d{{1,3}})?")
    named = {}
    for item in summary_repos:
        named.setdefault(item["name"], set()).update([item["branch"]] if item["branch"] else [])

    clones = home.clones()
    checked_repos = {name for name, _ in clones}
    worktrees, branches, unchecked = [], [], {}
    for name, clone in clones:
        found = _repository_work(name, clone, named.get(name, ()), branch_pattern, folder_pattern)
        worktrees.extend(found[0])
        branches.extend(found[1])
    registered = set()
    for name in sorted(set(named) - checked_repos):
        try:
            path = home.local_repository(name)
            if path is None:
                continue
            found = _repository_work(name, path, named[name], branch_pattern, folder_pattern)
        except FmError as error:
            unchecked[name] = error.message
            continue
        registered.add(name)
        worktrees.extend({**entry, "repoPath": path} for entry in found[0])
        branches.extend(found[1])
    seen = {os.path.realpath(entry["path"]) for entry in worktrees}
    counted = {(entry["repo"], entry["branch"]): entry for entry in branches}
    for path in extra_paths:
        found = _other_worktree(path, branch_pattern, named, seen)
        if found is None:
            continue
        entry, repo_name, others = found
        checked_repos.add(repo_name)
        if entry is not None:
            seen.add(os.path.realpath(entry["path"]))
            worktrees.append(entry)
        for branch in others:
            key = (branch["repo"], branch["branch"])
            if key not in counted:
                counted[key] = branch
                branches.append(branch)
            elif branch["repo"] in registered:
                # Another checkout of the same name may be ahead of the registered one.
                counted[key]["unlanded"] = max(counted[key]["unlanded"], branch["unlanded"])
    missing = sorted((set(named) - checked_repos - registered) | set(unchecked))
    return {"worktrees": worktrees, "branches": branches, "missingClones": missing, "unchecked": unchecked}


def blocking(work):
    """The lines that stop a task from being Done."""
    lines = []
    for name in work["missingClones"]:
        reason = work["unchecked"].get(name)
        lines.append(
            f"{name}: the summary names it, but it could not be checked: {reason}"
            if reason
            else f"{name}: the summary names it, but there is no clone to check, "
            "and data/projects.md gives no local repository"
        )
    counted = {(b["repo"], b["branch"]) for b in work["branches"]}
    for entry in work["worktrees"]:
        lines.extend(f"{entry['path']}: {reason}" for reason in entry["unfinished"])
        if entry["unlanded"] and (entry["repo"], entry["branch"]) not in counted:
            lines.append(f"{entry['path']}: {entry['unlanded']} unlanded commits")
    for branch in work["branches"]:
        if branch["unlanded"]:
            lines.append(f"{branch['repo']} {branch['branch']}: {branch['unlanded']} unlanded commits")
    return lines


def leftovers(path):
    """What a fresh clone of the repository at `path` would not have. Reads only."""
    if not os.path.isabs(path) or not os.path.isdir(path):
        raise Invalid(f"give the absolute path of a repository: {path}")
    if git(path, "rev-parse", "--git-dir", check=False).returncode != 0:
        raise NotFound(f"{path} is not a git repository")
    top = git(path, "rev-parse", "--show-toplevel").stdout.strip()

    remote_tips = git(path, "for-each-ref", "--format=%(refname)", "refs/remotes").stdout.split()
    unpushed = []
    refs = git(path, "for-each-ref", "--format=%(objectname) %(refname:short)", "refs/heads").stdout
    for line in refs.splitlines():
        sha, branch = line.split(" ", 1)
        missing = git(path, "rev-list", "--count", sha, "--not", "--remotes").stdout.strip()
        if missing != "0":
            unpushed.append({"branch": branch, "commits": int(missing)})

    unpushed_tags = [
        tag
        for tag in git(path, "for-each-ref", "--format=%(refname:short)", "refs/tags").stdout.split()
        if git(path, "rev-list", "--count", f"refs/tags/{tag}", "--not", "--remotes").stdout.strip() != "0"
    ]

    others = []
    for index, entry in enumerate(list_worktrees(path)):
        if os.path.realpath(entry["path"]) != os.path.realpath(top):
            others.append(
                {
                    "path": entry["path"],
                    "branch": entry["branch"],
                    "main": index == 0,
                    "unfinished": unfinished(entry),
                }
            )

    common = git(path, "rev-parse", "--path-format=absolute", "--git-common-dir").stdout.strip()
    hooks = os.path.join(common, "hooks")
    detached = None
    if git(path, "symbolic-ref", "--quiet", "HEAD", check=False).returncode != 0:
        count = git(path, "rev-list", "--count", "HEAD", "--not", "--branches", "--remotes").stdout.strip()
        detached = int(count)

    report = {
        "path": top,
        "uncommitted": _status(top),
        "hiddenChanges": _hidden_changes(top),
        "stashes": git(path, "stash", "list", "--format=%gd %gs").stdout.splitlines(),
        "unpushedBranches": unpushed,
        "unpushedTags": unpushed_tags,
        "detachedCommits": detached or 0,
        "otherRefs": sorted(
            ref
            for ref in git(path, "for-each-ref", "--format=%(refname)").stdout.split()
            if not ref.startswith(("refs/heads/", "refs/remotes/", "refs/tags/", "refs/stash"))
        ),
        "ignored": _ignored(top),
        "worktrees": others,
        "hooks": sorted(n for n in os.listdir(hooks) if not n.endswith(".sample")) if os.path.isdir(hooks) else [],
        "hasRemote": bool(remote_tips),
    }
    report["clean"] = not any(
        report[key]
        for key in (
            "uncommitted",
            "hiddenChanges",
            "stashes",
            "unpushedBranches",
            "unpushedTags",
            "detachedCommits",
            "otherRefs",
            "ignored",
            "worktrees",
            "hooks",
        )
    )
    return report
