"""The one repository list, one clone each, and the git rules of the design's sections 6 and 17."""
import contextlib
import os
import re
import shutil
import tempfile

from .common import (
    TEMP_PREFIX,
    FmError,
    Invalid,
    NotFound,
    Refused,
    file_lock,
    git,
    is_real_dir,
    read_text,
    repo_name,
)

MODES = ("direct-PR", "local-only", "reviewed-PR")
DEFAULT_BRANCH_KEY = "firstmate.defaultBranch"
_FULL_SHA = re.compile(r"[0-9a-f]{40}|[0-9a-f]{64}")


def parse_projects(markdown):
    """`- <name> [<mode> +yolo] - <location> - <description>`, as `server/home.ts` reads it."""
    projects = []
    for line in re.split(r"\r\n?|\n", markdown):
        item = re.match(r"\s*[-*]\s+(?!\[[ xX]\])(.+)$", line)
        if not item:
            continue
        head, *rest = [part.strip() for part in re.split(r"\s+[-–—]\s+", item.group(1))]
        bracket = re.match(r"(.*?)\s*\[([^\]]*)\]\s*$", head)
        name = re.sub(r"[`*]", "", bracket.group(1) if bracket else head).strip()
        if not name or name.startswith("(") or re.search(r"\s", name):
            continue
        flags = (bracket.group(2) if bracket else "").split()
        parts = [part for part in rest if part]
        projects.append(
            {
                "name": name,
                "mode": next((flag for flag in flags if not flag.startswith("+")), None),
                "yolo": "+yolo" in flags,
                "location": parts[0] if parts else None,
                "description": " - ".join(parts[1:]) or None,
            }
        )
    return projects


class Home:
    def __init__(self, root):
        self.root = root

    def path(self, *parts):
        return os.path.join(self.root, *parts)

    def require(self):
        if not is_real_dir(self.root):
            raise NotFound(f"no first-mate home at {self.root}")

    def projects(self):
        self.require()
        return parse_projects(read_text(self.path("data", "projects.md")) or "")

    def project(self, name):
        return next((p for p in self.projects() if p["name"] == name), None)

    def clone_path(self, name):
        return self.path("repos", repo_name(name))

    def require_clone(self, name):
        path = self.clone_path(name)
        if not is_real_dir(path) or not is_real_dir(os.path.join(path, ".git")):
            raise NotFound(f"no clone of {name} at {path}")
        return path

    def local_repository(self, name):
        """The repository data/projects.md places `name` in, when its location is the path of one."""
        location = (self.project(name) or {}).get("location")
        if not location or not os.path.isabs(location) or not os.path.isdir(location):
            return None
        top = git(location, "rev-parse", "--show-toplevel", check=False)
        # A folder that merely sits inside another repository is not that repository.
        if top.returncode != 0 or os.path.realpath(top.stdout.strip()) != os.path.realpath(location):
            return None
        return os.path.realpath(location)

    def clones(self):
        """(name, path) of every clone under repos/."""
        self.require()
        folder = self.path("repos")
        if not os.path.isdir(folder):
            return []
        return [
            (name, os.path.join(folder, name))
            for name in sorted(os.listdir(folder))
            if not name.startswith(".") and is_real_dir(os.path.join(folder, name, ".git"))
        ]

    @contextlib.contextmanager
    def repo_lock(self, name):
        """The design's `<home>/repos/.locks/<name>`: agents take it with `flock` to fetch."""
        with file_lock(self.path("repos", ".locks", repo_name(name))):
            yield


def has_origin(clone):
    return "origin" in git(clone, "remote").stdout.split()


def _symbolic_ref(clone, ref):
    result = git(clone, "symbolic-ref", "--quiet", "--short", ref, check=False)
    return result.stdout.strip() if result.returncode == 0 else None


def default_branch(clone):
    recorded = git(clone, "config", "--local", "--get", DEFAULT_BRANCH_KEY, check=False).stdout.strip()
    if recorded:
        return recorded
    remote = _symbolic_ref(clone, "refs/remotes/origin/HEAD")
    if remote:
        return remote.removeprefix("origin/")
    raise Refused(
        f"{clone} does not record its default branch; set it with "
        f"`git -C {clone} config {DEFAULT_BRANCH_KEY} <branch>`"
    )


def landing_base(clone):
    """The ref a task's commits must be in to count as landed."""
    branch = default_branch(clone)
    if has_origin(clone):
        return f"refs/remotes/origin/{branch}"
    return f"refs/heads/{branch}"


def resolve_commit(clone, ref):
    result = git(clone, "rev-parse", "--verify", "--quiet", "--end-of-options", f"{ref}^{{commit}}", check=False)
    return result.stdout.strip() if result.returncode == 0 else None


def is_ancestor(clone, commit, base):
    result = git(clone, "merge-base", "--is-ancestor", commit, base, check=False)
    if result.returncode not in (0, 1):
        raise FmError(f"git merge-base failed in {clone}: {result.stderr.strip()}")
    return result.returncode == 0


def unlanded_commits(clone, commit, base):
    """
    How many commits of `commit` are not in `base`: 0 also when the branch was squash-merged, that
    is, when merging it into the base would change nothing. Anything git cannot decide is unlanded.
    """
    if resolve_commit(clone, base) is None:
        raise FmError(f"{clone} has no {base} to compare with")
    if is_ancestor(clone, commit, base):
        return 0
    merged = git(clone, "merge-tree", "--write-tree", base, commit, check=False)
    if merged.returncode == 0:
        base_tree = git(clone, "rev-parse", f"{base}^{{tree}}").stdout.strip()
        if merged.stdout.split("\n", 1)[0].strip() == base_tree:
            return 0
    return int(git(clone, "rev-list", "--count", f"{base}..{commit}").stdout.strip())


# Adding


def _is_local_source(source):
    """Git's own rule: a colon before the first slash means another machine."""
    return "://" not in source and not re.match(r"[^/]+:", source)


def _branches(path, prefix="refs/heads"):
    out = git(path, "for-each-ref", "--format=%(objectname) %(refname)", prefix).stdout
    result = {}
    for line in out.splitlines():
        sha, ref = line.split(" ", 1)
        result[ref.removeprefix(prefix + "/")] = sha
    return result


def add(home, name, source=None, mode=None, branch=None):
    """
    Clone a repository into `repos/<name>`. A local-only one loses its `origin`, after every branch of
    the source has been made a local branch, so that nothing is left behind with the remote.
    """
    repo_name(name)
    project = home.project(name)
    source = source or (project or {}).get("location")
    mode = mode or (project or {}).get("mode")
    if not source:
        raise Invalid(f"no source for {name}: give --source, or a line with a location in data/projects.md")
    if mode not in MODES:
        raise Invalid(f"no delivery mode for {name}: give --mode ({', '.join(MODES)})")
    if project and project["mode"] and project["mode"] != mode:
        raise Refused(f"data/projects.md says {name} is {project['mode']}, not {mode}")
    # `helper::address` runs a remote helper, which can be any command.
    if source.startswith("-") or re.match(r"[A-Za-z0-9+.-]+::", source):
        raise Invalid(f"not a clone source: {source!r}")
    local = _is_local_source(source)
    if local:
        source = os.path.expanduser(source)
        if not os.path.isabs(source) or not os.path.isdir(source):
            raise Invalid(f"a local source must be an absolute path to a repository: {source}")

    with home.repo_lock(name):
        destination = home.clone_path(name)
        if os.path.lexists(destination):
            raise Refused(f"{destination} already exists")
        repos = home.path("repos")
        os.makedirs(repos, exist_ok=True)
        temp = tempfile.mkdtemp(prefix=TEMP_PREFIX, dir=repos)
        try:
            git(repos, "clone", *(["--no-hardlinks"] if local else []), "--", source, temp)
            head = _symbolic_ref(temp, "HEAD")
            # Git guesses a branch for a detached source; a local one is asked what it really has out.
            chosen = branch or (_symbolic_ref(source, "HEAD") if local else head)
            if not chosen:
                raise Refused(f"{source} has no branch checked out; give --default-branch")
            remote = _branches(temp, "refs/remotes/origin")
            remote.pop("HEAD", None)
            if remote and chosen not in remote:
                raise Refused(f"{source} has no branch {chosen}")
            if mode == "local-only":
                existing = _branches(temp)
                for other, sha in remote.items():
                    if other not in existing:
                        git(temp, "branch", "--no-track", other, sha)
                if remote:
                    git(temp, "checkout", "--quiet", chosen)
                git(temp, "remote", "remove", "origin")
                if local:
                    expected = _branches(source)
                    copied = _branches(temp)
                    differing = sorted(k for k, v in expected.items() if copied.get(k) != v)
                    if differing:
                        raise FmError(f"branches differ from the source after cloning: {', '.join(differing)}")
            elif remote and chosen != head:
                git(temp, "checkout", "--quiet", chosen)
            git(temp, "config", DEFAULT_BRANCH_KEY, chosen)
            os.chmod(temp, 0o755)
            os.rename(temp, destination)
        except BaseException:
            shutil.rmtree(temp, ignore_errors=True)
            raise
    return {
        "name": name,
        "path": destination,
        "mode": mode,
        "defaultBranch": chosen,
        "branches": sorted(_branches(destination)),
        "projectsLine": None if project else f"- {name} [{mode}] - {source} - ",
    }


def fetch(home, name):
    """The clone under repos/, or without one the local repository data/projects.md names."""
    local = None if os.path.lexists(home.clone_path(name)) else home.local_repository(name)
    if local:
        # Not ours: nothing is pruned from it, and no repos/ folder is made to lock it.
        return _fetch(name, local)
    with home.repo_lock(name):
        return _fetch(name, home.require_clone(name), "--prune")


def _fetch(name, path, *options):
    if not has_origin(path):
        return {"name": name, "fetched": False, "reason": "no origin remote"}
    git(path, "fetch", *options, "origin")
    return {"name": name, "fetched": True}


# Bundles and landing


def _write_bundle(home, name, clone):
    folder = home.path("backups")
    os.makedirs(folder, exist_ok=True)
    destination = os.path.join(folder, f"{name}.bundle")
    temp = os.path.join(folder, f"{TEMP_PREFIX}{name}.{os.getpid()}.bundle")
    try:
        git(clone, "bundle", "create", temp, "--all")
        git(clone, "bundle", "verify", temp)
        os.replace(temp, destination)
    finally:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(temp)
    return destination


def bundle(home, name):
    with home.repo_lock(name):
        return {"name": name, "bundle": _write_bundle(home, name, home.require_clone(name))}


def land(home, name, branch, commit):
    """Fast-forward a local-only repository to the exact commit that was approved."""
    if not _FULL_SHA.fullmatch(commit or ""):
        raise Invalid("--commit must be the full commit id that was approved")
    project = home.project(repo_name(name))
    if not project or project["mode"] != "local-only":
        raise Refused(f"{name} is not local-only in data/projects.md; land it through its pull request")
    with home.repo_lock(name):
        clone = home.require_clone(name)
        if git(clone, "check-ref-format", f"refs/heads/{branch}", check=False).returncode != 0:
            raise Invalid(f"not a branch name: {branch!r}")
        target = default_branch(clone)
        tip = resolve_commit(clone, f"refs/heads/{branch}")
        if tip is None:
            raise NotFound(f"{name} has no branch {branch}")
        if tip != commit:
            raise Refused(f"{branch} is at {tip}, not the approved {commit}; ask again", tip=tip)
        head = _symbolic_ref(clone, "HEAD")
        if head != target:
            raise Refused(f"the clone of {name} is on {head or 'no branch'}, not {target}")
        status = git(clone, "status", "--porcelain", "--untracked-files=all").stdout.splitlines()
        if status:
            raise Refused(f"the clone of {name} is not clean", changes=status)
        already = is_ancestor(clone, commit, f"refs/heads/{target}")
        if not already:
            if not is_ancestor(clone, f"refs/heads/{target}", commit):
                raise Refused(
                    f"{branch} does not fast-forward {target}: rebase it, check it again and ask again"
                )
            git(clone, "merge", "--ff-only", "--quiet", commit)
        result = {"name": name, "branch": target, "commit": commit, "landed": True, "alreadyLanded": already}
        try:
            result["bundle"] = _write_bundle(home, name, clone)
        except (FmError, OSError) as error:
            raise FmError(
                f"landed {commit} on {target}, but the backup bundle failed: {error}; "
                f"run `fm-tasks repo bundle {name}`",
                landed=True,
            ) from error
    return result


def listing(home):
    clones = dict(home.clones())
    return [
        {**project, "clone": clones.get(project["name"])}
        for project in home.projects()
    ]
