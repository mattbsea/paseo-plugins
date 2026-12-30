"""Clones, fetching, landing, bundles, and every refusal to lose unfinished work."""
import json
import os
import subprocess
from unittest import mock

from helpers import Case

from fm_tasks import common, repos


class Add(Case):
    def test_a_local_only_clone_keeps_every_branch_and_drops_origin(self):
        source = self.source_repo()
        self.git(source, "checkout", "-q", "-b", "side")
        side = self.commit(source, "side.txt")
        self.git(source, "checkout", "-q", "main")
        self.projects(f"- garden [local-only] - {source}")
        result = self.fm("repo", "add", "garden")
        clone = result["path"]
        self.assertEqual(clone, os.path.join(self.home, "repos", "garden"))
        self.assertEqual(result["branches"], ["main", "side"])
        self.assertEqual(self.git(clone, "rev-parse", "side"), side)
        self.assertEqual(self.git(clone, "remote"), "")
        self.assertEqual(self.git(clone, "symbolic-ref", "--short", "HEAD"), "main")
        self.assertEqual(self.fm("repo", "list")["repos"][0]["clone"], clone)
        self.assertEqual(self.fm("repo", "fetch", "garden")["fetched"], False)

    def test_a_remote_clone_keeps_origin_and_can_be_fetched(self):
        source = self.source_repo()
        result = self.fm("repo", "add", "web", "--source", f"file://{source}", "--mode", "direct-PR")
        self.assertEqual(result["projectsLine"], f"- web [direct-PR] - file://{source} - ")
        new = self.commit(source, "new.txt")
        self.assertTrue(self.fm("repo", "fetch", "web")["fetched"])
        self.assertEqual(self.git(result["path"], "rev-parse", "origin/main"), new)

    def test_another_default_branch(self):
        source = self.source_repo()
        self.git(source, "branch", "develop")
        result = self.fm(
            "repo", "add", "web", "--source", source, "--mode", "local-only", "--default-branch", "develop"
        )
        self.assertEqual(self.git(result["path"], "symbolic-ref", "--short", "HEAD"), "develop")

    def test_refusals_leave_nothing_behind(self):
        source = self.source_repo()
        self.fails(2, "repo", "add", "garden", containing="no source")
        self.fails(2, "repo", "add", "garden", "--source", source, containing="no delivery mode")
        self.fails(2, "repo", "add", "garden", "--source", source, "--mode", "whatever")
        for bad in ("--upload-pack=touch x", "ext::sh -c id", "relative/path", "/no/such/dir", "~nobody-here/x"):
            self.fails(2, "repo", "add", "garden", f"--source={bad}", "--mode", "direct-PR")
        self.fails(2, "repo", "add", "../garden", "--source", source, "--mode", "local-only")
        self.refused(
            "repo", "add", "garden", "--source", source, "--mode", "local-only", "--default-branch", "nope"
        )
        self.git(source, "checkout", "-q", "--detach")
        self.refused("repo", "add", "garden", "--source", source, "--mode", "local-only")
        self.git(source, "checkout", "-q", "main")
        self.fails(1, "repo", "add", "garden", "--source", f"file://{self.tmp}/none", "--mode", "direct-PR")
        self.assertEqual([n for n in os.listdir(os.path.join(self.home, "repos")) if n != ".locks"], [])
        self.projects(f"- garden [local-only] - {source}")
        self.refused("repo", "add", "garden", "--mode", "direct-PR")
        self.fm("repo", "add", "garden")
        self.refused("repo", "add", "garden")
        self.fails(3, "repo", "fetch", "shed")


class Land(Case):
    def setUp(self):
        super().setUp()
        self.clone_path = self.clone()
        self.tree = self.worktree(self.clone_path, "beds-k7f3")
        self.approved = self.commit(self.tree, "beds.txt")

    def land(self, commit=None, branch="task/beds-k7f3"):
        return ("repo", "land", "garden", "--branch", branch, "--commit", commit or self.approved)

    def main(self):
        return self.git(self.clone_path, "rev-parse", "main")

    def test_fast_forwards_to_the_approved_commit_and_bundles(self):
        result = self.fm(*self.land())
        self.assertEqual(self.main(), self.approved)
        self.assertFalse(result["alreadyLanded"])
        heads = self.git(self.clone_path, "bundle", "list-heads", result["bundle"])
        self.assertIn(f"{self.approved} refs/heads/main", heads)
        self.assertTrue(self.fm(*self.land())["alreadyLanded"])
        self.assertEqual(self.fm("repo", "bundle", "garden")["bundle"], result["bundle"])

    def test_an_approval_covers_one_commit(self):
        before = self.main()
        self.commit(self.tree, "more.txt")
        self.refused(*self.land(), containing="ask again")
        self.fails(2, *self.land(self.approved[:12]))
        self.fails(2, *self.land("HEAD"))
        self.assertEqual(self.main(), before)

    def test_only_a_fast_forward(self):
        other = self.commit(self.clone_path, "other.txt")
        self.refused(*self.land(), containing="fast-forward")
        self.assertEqual(self.main(), other)

    def test_the_clone_must_be_clean_and_on_its_default_branch(self):
        before = self.main()
        self.write(os.path.join(self.clone_path, "stray"), "x")
        self.refused(*self.land(), containing="not clean")
        os.unlink(os.path.join(self.clone_path, "stray"))
        self.git(self.clone_path, "checkout", "-q", "-b", "elsewhere")
        self.refused(*self.land(), containing="elsewhere")
        self.assertEqual(self.main(), before)

    def test_other_refusals(self):
        self.fails(3, *self.land(branch="task/none-abcd"))
        self.fails(2, *self.land(branch="bad..name"))
        self.projects("- garden [direct-PR] - /x")
        self.refused(*self.land(), containing="pull request")
        self.projects("")
        self.refused(*self.land())

    def test_a_failed_bundle_says_the_landing_happened(self):
        with mock.patch.object(repos, "_write_bundle", side_effect=OSError("disk full")):
            error = self.fails(1, *self.land(), containing="repo bundle garden")
        self.assertTrue(error["landed"])
        self.assertEqual(self.main(), self.approved)

    def test_hooks_in_the_clone_do_not_run(self):
        hook = os.path.join(self.clone_path, ".git", "hooks", "post-merge")
        self.write(hook, f"#!/bin/sh\ntouch {self.tmp}/ran\n")
        os.chmod(hook, 0o755)
        self.fm(*self.land())
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "ran")))

    def test_waits_for_the_lock_a_shell_holds(self):
        lock = os.path.join(self.home, "repos", ".locks", "garden")
        holder = subprocess.Popen(["flock", lock, "sleep", "0.5"])
        self.addCleanup(holder.wait)
        for _ in range(200):
            if subprocess.run(["flock", "-n", lock, "true"]).returncode != 0:
                break
        with common.file_lock(lock):
            self.assertIsNotNone(holder.wait(timeout=1))


class Worktrees(Case):
    def setUp(self):
        super().setUp()
        self.clone_path = self.clone()
        self.tree = self.worktree(self.clone_path, "beds-k7f3")

    def unfinished(self, wanted):
        self.refused("worktree", "check", self.tree, containing=wanted)
        self.refused("worktree", "remove", self.tree, containing=wanted)
        self.assertTrue(os.path.isdir(self.tree))

    def test_a_clean_worktree_is_removed_and_its_branch_kept(self):
        tip = self.commit(self.tree, "beds.txt")
        self.write(os.path.join(self.clone_path, ".git", "info", "exclude"), "*.log\n")
        self.write(os.path.join(self.tree, "run.log"), "x")
        self.assertEqual(self.fm("worktree", "check", self.tree)["ignored"], ["run.log"])
        self.assertTrue(self.fm("worktree", "remove", self.tree)["removed"])
        self.assertFalse(os.path.exists(self.tree))
        self.assertEqual(self.git(self.clone_path, "rev-parse", "task/beds-k7f3"), tip)

    def test_untracked_changed_and_staged_files(self):
        self.write(os.path.join(self.tree, "new.txt"), "x")
        self.unfinished("new.txt")
        self.git(self.tree, "add", "new.txt")
        self.unfinished("new.txt")
        os.unlink(os.path.join(self.tree, "new.txt"))
        self.git(self.tree, "reset", "-q")
        self.write(os.path.join(self.tree, "README.md"), "changed\n")
        self.unfinished("README.md")

    def test_changes_git_status_is_told_to_ignore(self):
        for flag in ("--assume-unchanged", "--skip-worktree"):
            with self.subTest(flag=flag):
                self.git(self.tree, "update-index", flag, "README.md")
                self.write(os.path.join(self.tree, "README.md"), "secret change\n")
                self.unfinished("hidden")
                self.write(os.path.join(self.tree, "README.md"), "hello\n")
                self.fm("worktree", "check", self.tree)
                self.git(self.tree, "update-index", "--no-" + flag[2:], "README.md")

    def test_a_deleted_file_assumed_unchanged(self):
        self.git(self.tree, "update-index", "--assume-unchanged", "README.md")
        os.unlink(os.path.join(self.tree, "README.md"))
        self.unfinished("hidden")

    def test_an_operation_in_progress(self):
        git_dir = self.git(self.tree, "rev-parse", "--absolute-git-dir")
        for name in ("MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG"):
            with self.subTest(name=name):
                self.write(os.path.join(git_dir, name), self.git(self.tree, "rev-parse", "HEAD") + "\n")
                self.unfinished("in progress")
                os.unlink(os.path.join(git_dir, name))
        for name in ("rebase-merge", "rebase-apply"):
            os.makedirs(os.path.join(git_dir, name))
            self.unfinished("in progress")
            os.rmdir(os.path.join(git_dir, name))

    def test_commits_on_no_branch(self):
        self.git(self.tree, "checkout", "-q", "--detach")
        self.fm("worktree", "check", self.tree)
        self.commit(self.tree, "lost.txt")
        self.unfinished("detached HEAD")

    def test_a_locked_worktree(self):
        self.git(self.clone_path, "worktree", "lock", self.tree)
        self.unfinished("locked")

    def test_one_that_cannot_be_checked_is_kept(self):
        with mock.patch("fm_tasks.safety._status", side_effect=common.FmError("broken index")):
            self.unfinished("could not be checked")

    def test_only_linked_worktrees_of_our_clones(self):
        self.refused("worktree", "remove", self.clone_path, containing="the clone itself")
        other = self.source_repo("other")
        self.fails(3, "worktree", "remove", other)
        self.fails(3, "worktree", "remove", os.path.join(self.tmp, "nowhere"))


class TaskWork(Case):
    def setUp(self):
        super().setUp()
        self.init()
        self.clone_path = self.clone()
        self.identifier = self.open_task()

    def done(self):
        return ("task", "done", self.identifier, "--agents-idle")

    def test_done_is_refused_until_everything_is_committed_and_landed(self):
        tree = self.worktree(self.clone_path, self.identifier)
        self.write(os.path.join(tree, "beds.txt"), "x\n")
        self.refused(*self.done(), containing="uncommitted")
        self.git(tree, "add", "beds.txt")
        self.git(tree, "commit", "-q", "-m", "beds")
        error = self.refused(*self.done(), containing="1 unlanded")
        self.assertEqual(error["branches"][0]["unlanded"], 1)
        self.assertEqual(self.task(self.identifier)["lifecycle"], "open")
        self.git(self.clone_path, "merge", "-q", "--ff-only", f"task/{self.identifier}")
        self.assertEqual(self.fm(*self.done())["removable"], [tree])
        self.assertTrue(os.path.isdir(tree), "done removes nothing itself")
        self.refused("task", "delete", self.identifier, containing="worktrees")
        self.fm("worktree", "remove", tree)
        self.fm("task", "delete", self.identifier)

    def test_a_squash_merge_counts_as_landed(self):
        tree = self.worktree(self.clone_path, self.identifier)
        self.commit(tree, "a.txt")
        self.commit(tree, "b.txt")
        self.git(self.clone_path, "merge", "-q", "--squash", f"task/{self.identifier}")
        self.git(self.clone_path, "commit", "-q", "-m", "squashed")
        self.commit(self.clone_path, "later.txt")
        self.fm(*self.done())

    def test_a_branch_without_a_worktree_still_counts(self):
        tree = self.worktree(self.clone_path, self.identifier, f"task/{self.identifier}-2", f"{self.identifier}-2")
        self.commit(tree, "a.txt")
        self.fm("worktree", "remove", tree)
        self.refused(*self.done(), containing="-2: 1 unlanded")

    def test_work_named_only_by_the_summary(self):
        tree = self.worktree(self.clone_path, self.identifier, "fix/pump", "pump")
        self.commit(tree, "a.txt")
        self.fm(*self.done())  # nothing says it belongs to the task
        self.fm("task", "reopen", self.identifier)
        self.fm("task", "opened", self.identifier)
        self.summary(self.identifier, repos="garden@fix/pump")
        self.refused(*self.done(), containing="fix/pump: 1 unlanded")
        summary = os.path.join(self.folder(self.identifier), "summary.md")
        self.write(summary, "state: nonsense\nrepos: garden@fix/pump\n")
        self.refused(*self.done(), containing="fix/pump")

    def test_a_worktree_in_the_task_folder_name_on_another_branch(self):
        tree = self.worktree(self.clone_path, self.identifier, "odd-branch")
        self.write(os.path.join(tree, "x"), "x")
        self.refused(*self.done(), containing="uncommitted")

    def test_a_repository_that_cannot_be_checked(self):
        self.summary(self.identifier, repos="shed@task/x")
        self.refused(*self.done(), containing="no clone to check")

    def test_remote_work_lands_on_origin_not_on_the_local_branch(self):
        source = self.source_repo("web-source")
        self.git(source, "config", "receive.denyCurrentBranch", "ignore")
        web = self.clone("web", "direct-PR", f"file://{source}")
        tree = self.worktree(web, self.identifier)
        tip = self.commit(tree, "a.txt")
        self.git(web, "merge", "-q", "--ff-only", f"task/{self.identifier}")
        self.refused(*self.done(), containing="unlanded")
        self.git(web, "push", "-q", "origin", f"{tip}:refs/heads/main")
        self.fm("repo", "fetch", "web")
        self.fm(*self.done())

    def test_cancel_keeps_what_is_unfinished_and_every_branch(self):
        clean = self.worktree(self.clone_path, self.identifier)
        self.commit(clean, "a.txt")
        dirty = self.worktree(self.clone_path, self.identifier, f"task/{self.identifier}-2", f"{self.identifier}-2")
        self.write(os.path.join(dirty, "wip"), "x")
        result = self.fm("task", "cancel", self.identifier, "--agents-idle")
        self.assertEqual(result["removable"], [clean])
        self.assertEqual([k["path"] for k in result["kept"]], [dirty])
        work = self.fm("task", "work", self.identifier)
        self.assertEqual(len(work["worktrees"]), 2)
        self.refused("task", "delete", self.identifier)


class Leftovers(Case):
    def test_reports_what_a_clone_would_not_have(self):
        source = self.source_repo("origin")
        work = os.path.join(self.tmp, "work")
        self.git(self.tmp, "clone", "-q", source, work)
        report = self.fm("repo", "leftovers", work)
        self.assertTrue(report["clean"], json.dumps(report))

        self.write(os.path.join(work, "README.md"), "stashed\n")
        self.git(work, "stash", "-q")
        self.commit(work, "local.txt")
        self.git(work, "branch", "feature")
        self.git(work, "tag", "mine")
        self.write(os.path.join(work, ".git", "info", "exclude"), ".env\n")
        self.write(os.path.join(work, ".env"), "KEY=1")
        self.write(os.path.join(work, "untracked"), "x")
        self.write(os.path.join(work, ".git", "hooks", "pre-push"), "#!/bin/sh\n")
        self.git(work, "notes", "add", "-m", "note")
        tree = os.path.join(self.tmp, "extra")
        self.git(work, "worktree", "add", "-q", "--detach", tree)
        before = self.git(work, "for-each-ref")

        report = self.fm("repo", "leftovers", work)
        self.assertFalse(report["clean"])
        self.assertEqual(report["uncommitted"], ["?? untracked"])
        self.assertEqual(len(report["stashes"]), 1)
        self.assertEqual({b["branch"] for b in report["unpushedBranches"]}, {"main", "feature"})
        self.assertEqual(report["unpushedTags"], ["mine"])
        self.assertEqual(report["ignored"], [".env"])
        self.assertEqual(report["hooks"], ["pre-push"])
        self.assertEqual(report["otherRefs"], ["refs/notes/commits"])
        self.assertEqual([w["path"] for w in report["worktrees"]], [tree])
        self.assertEqual(self.git(work, "for-each-ref"), before)

    def test_detached_commits_and_bad_paths(self):
        source = self.source_repo()
        self.git(source, "checkout", "-q", "--detach")
        self.commit(source, "x")
        self.assertEqual(self.fm("repo", "leftovers", source)["detachedCommits"], 1)
        self.fails(2, "repo", "leftovers", "relative")
        self.fails(3, "repo", "leftovers", self.home)
