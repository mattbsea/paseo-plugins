"""Temporary folders and throwaway repositories. Nothing here can reach a real home."""
import contextlib
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

BIN = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, BIN)
sys.dont_write_bytecode = True

from fm_tasks import cli, repos, store  # noqa: E402

GIT_ENV = {
    "GIT_CONFIG_GLOBAL": "/dev/null",
    "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_AUTHOR_NAME": "Test",
    "GIT_AUTHOR_EMAIL": "test@example.invalid",
    "GIT_COMMITTER_NAME": "Test",
    "GIT_COMMITTER_EMAIL": "test@example.invalid",
}


class Case(unittest.TestCase):
    def setUp(self):
        self.tmp = os.path.realpath(tempfile.mkdtemp(prefix="fm-tasks-test-"))
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.user_home = os.path.join(self.tmp, "userhome")
        os.makedirs(self.user_home, exist_ok=True)
        environment = mock.patch.dict(os.environ, {**GIT_ENV, "HOME": self.user_home})
        environment.start()
        self.addCleanup(environment.stop)
        for name in list(os.environ):
            if name.startswith("FIRSTMATE_") or name in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"):
                del os.environ[name]
        self.root = os.path.join(self.tmp, "tasks")
        self.home = os.path.join(self.tmp, "home")
        os.makedirs(os.path.join(self.home, "data"))
        self.store = store.Store(self.root)
        self.home_obj = repos.Home(self.home)

    # The command

    def raw(self, *args, stdin=""):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), mock.patch("sys.stdin", io.StringIO(stdin)):
            code = cli.main(list(args))
        return code, json.loads(out.getvalue())

    def fm(self, *args, stdin=""):
        """A call that must succeed."""
        code, result = self.raw("--tasks-root", self.root, "--home", self.home, *args, stdin=stdin)
        self.assertEqual(code, 0, result)
        self.assertTrue(result["ok"])
        return result

    def fails(self, code, *args, stdin="", containing=None):
        """A call that must fail with this exit code; returns the error."""
        actual, result = self.raw("--tasks-root", self.root, "--home", self.home, *args, stdin=stdin)
        self.assertEqual(actual, code, result)
        self.assertFalse(result["ok"])
        if containing:
            self.assertIn(containing, json.dumps(result["error"]))
        return result["error"]

    def refused(self, *args, **options):
        return self.fails(4, *args, **options)

    # Tasks

    def init(self):
        self.fm("init")

    def create(self, title="Plan the irrigation", channel="general", *extra):
        return self.fm(
            "task", "create", "--channel", channel, "--title", title, "--brief-file", "-", *extra,
            stdin="Water the raised beds.\n",
        )["task"]["id"]

    def open_task(self, title="Plan the irrigation", channel="general"):
        identifier = self.create(title, channel)
        self.fm("task", "record-agent", identifier, "--agent-id", "agent-1", "--workspace-id", "ws-1")
        self.fm("task", "opened", identifier)
        return identifier

    def folder(self, identifier, channel="general"):
        return os.path.join(self.root, channel, identifier)

    def task(self, identifier):
        return self.fm("task", "show", identifier)["task"]

    def write(self, path, content):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as handle:
            handle.write(content if isinstance(content, bytes) else content.encode())

    def read(self, path):
        with open(path, "rb") as handle:
            return handle.read().decode("utf-8", "replace")

    def summary(self, identifier, state="working", channel="general", **fields):
        lines = [f"state: {state}", *(f"{k.replace('_', '-')}: {v}" for k, v in fields.items())]
        body = "\n\n## Goal\nWater the beds.\n\n## Now\nSizing a drip setup.\n"
        self.write(os.path.join(self.folder(identifier, channel), "summary.md"), "\n".join(lines) + body)

    # Repositories

    def git(self, cwd, *args):
        return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True).stdout.strip()

    def commit(self, repo, name="file.txt", content="one\n", message="change"):
        self.write(os.path.join(repo, name), content)
        self.git(repo, "add", "--", name)
        self.git(repo, "commit", "-q", "-m", message)
        return self.git(repo, "rev-parse", "HEAD")

    def source_repo(self, name="source"):
        path = os.path.join(self.tmp, name)
        os.makedirs(path)
        self.git(path, "init", "-q", "-b", "main")
        self.commit(path, "README.md", "hello\n", "first")
        return path

    def projects(self, *lines):
        self.write(os.path.join(self.home, "data", "projects.md"), "# Projects\n\n" + "\n".join(lines) + "\n")

    def clone(self, name="garden", mode="local-only", source=None):
        source = source or self.source_repo(f"{name}-source")
        self.projects(f"- {name} [{mode}] - {source} - the garden")
        return self.fm("repo", "add", name)["path"]

    def worktree(self, clone, identifier, branch=None, folder=None):
        path = os.path.join(self.tmp, "worktrees", folder or identifier)
        self.git(clone, "worktree", "add", "-q", "-b", branch or f"task/{identifier}", path)
        return path
