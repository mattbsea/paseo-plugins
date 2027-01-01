"""Channels, tasks, the lists, the checks, and the command's own contract."""
import json
import os
import shutil
import subprocess
import sys
import threading

from helpers import BIN, Case


class Command(Case):
    def test_locations_must_be_given_and_absolute(self):
        for args, wanted in (
            (["channel", "list"], "--tasks-root"),
            (["--tasks-root", "tasks", "channel", "list"], "absolute"),
            (["repo", "list"], "--home"),
            (["--home", "home", "repo", "list"], "absolute"),
        ):
            with self.subTest(args=args):
                code, result = self.raw(*args)
                self.assertEqual(code, 2)
                self.assertIn(wanted, result["error"]["message"])
        os.environ["FIRSTMATE_TASKS"] = self.root
        self.assertEqual(self.raw("init")[0], 0)
        self.assertTrue(os.path.isdir(os.path.join(self.root, "general")))

    def test_bad_arguments_answer_in_json(self):
        self.init()
        for args in (["nonsense"], ["task"], ["task", "create"], ["task", "start", "a-b123", "--limit", "x"]):
            with self.subTest(args=args):
                self.fails(2, *args)
        self.fails(2, "task", "list", "--runtime", os.path.join(self.tmp, "missing.json"))
        self.fails(3, "task", "show", "nothing-abcd")
        self.fails(2, "task", "show", "../../etc")

    def test_without_a_tasks_folder_or_home_nothing_is_made(self):
        self.fails(3, "channel", "create", "Garden", containing="fm-tasks init")
        self.fails(3, "task", "list")
        self.assertFalse(os.path.exists(self.root))
        code, _ = self.raw("--home", os.path.join(self.tmp, "nowhere"), "repo", "list")
        self.assertEqual(code, 3)

    def test_the_script_itself_runs(self):
        result = subprocess.run(
            [sys.executable, os.path.join(BIN, "fm-tasks"), "--tasks-root", self.root, "init"],
            capture_output=True, text=True, check=True,
        )
        self.assertTrue(json.loads(result.stdout)["createdGeneral"])
        self.assertFalse(self.fm("init")["createdGeneral"])


class Channels(Case):
    def setUp(self):
        super().setUp()
        self.init()

    def test_create_rename_archive_delete(self):
        self.fm("channel", "create", "The Garden!", "--icon", "sprout", "--purpose", "Beds.")
        path = os.path.join(self.root, "the-garden", "channel.md")
        self.assertIn("name: The Garden!", self.read(path))
        self.fm("channel", "rename", "the-garden", "Allotment")
        self.assertIn("name: Allotment", self.read(path))
        self.fm("channel", "edit", "the-garden", "--purpose", "Everything outdoors.")
        self.assertIn("Everything outdoors.", self.read(path))
        self.fm("channel", "archive", "the-garden")
        self.assertIn("archived: yes", self.read(path))
        self.fm("channel", "unarchive", "the-garden")
        trashed = self.fm("channel", "delete", "the-garden")["trashed"]
        self.assertTrue(os.path.isfile(os.path.join(trashed, "channel.md")))
        self.fm("channel", "create", "Allotment", "--slug", "the-garden")
        second = self.fm("channel", "delete", "the-garden")["trashed"]
        self.assertNotEqual(trashed, second)

    def test_refusals(self):
        self.fm("channel", "create", "Garden")
        self.refused("channel", "create", "Garden")
        self.fails(2, "channel", "create", "!!!")
        self.fails(2, "channel", "create", "x", "--slug", "../x")
        self.fails(2, "channel", "create", "a\narchived: yes")
        self.fails(2, "channel", "edit", "garden")
        self.fails(3, "channel", "rename", "shed", "Shed")
        self.refused("channel", "rename", "general", "Other")
        self.refused("channel", "archive", "general")
        self.refused("channel", "delete", "general")

    def test_a_channel_with_work_in_it_is_kept(self):
        self.fm("channel", "create", "Garden")
        identifier = self.open_task(channel="garden")
        self.refused("channel", "archive", "garden", containing=identifier)
        self.refused("channel", "delete", "garden", containing=identifier)
        self.fm("task", "cancel", identifier, "--agents-idle")
        self.fm("channel", "archive", "garden")
        self.refused("channel", "delete", "garden")

    def test_a_broken_task_blocks_archiving_and_deleting(self):
        self.fm("channel", "create", "Garden")
        os.makedirs(os.path.join(self.root, "garden", "odd folder"))
        self.refused("channel", "delete", "garden", containing="odd folder")
        os.makedirs(os.path.join(self.root, "garden", "broken-abcd"))
        self.refused("channel", "archive", "garden", containing="broken-abcd")

    def test_a_channel_being_moved_into_or_out_of_is_kept(self):
        self.fm("channel", "create", "Garden")
        self.fm("channel", "create", "Shed")
        identifier = self.create(channel="shed")
        self.fm("task", "cancel", identifier, "--agents-idle")
        self.fm("move", "start", identifier, "--to", "garden")
        for slug in ("garden", "shed"):
            self.refused("channel", "delete", slug)
            self.refused("channel", "archive", slug, containing=identifier)

    def test_a_broken_channel_is_listed(self):
        os.makedirs(os.path.join(self.root, "odd"))
        result = self.fm("channel", "list")
        self.assertEqual([b["slug"] for b in result["broken"]], ["odd"])
        self.fails(1, "channel", "rename", "odd", "Odd")


class Tasks(Case):
    def setUp(self):
        super().setUp()
        self.init()

    def test_create_writes_the_records(self):
        identifier = self.create("Irrigation plan: drip or soaker hose, and the tap timer too")
        self.assertRegex(identifier, r"^irrigation-plan-drip-or-soaker-[a-z0-9]{4}$")
        folder = self.folder(identifier)
        self.assertEqual(sorted(os.listdir(folder)), ["activity.jsonl", "brief.md", "task.json"])
        task = json.loads(self.read(os.path.join(folder, "task.json")))
        self.assertEqual((task["lifecycle"], task["channel"], task["createdFrom"]), ("starting", "general", "screen"))
        self.assertEqual(self.read(os.path.join(folder, "brief.md")), "Water the raised beds.\n")
        self.assertIn('"type": "created"', self.read(os.path.join(folder, "activity.jsonl")))
        self.assertRegex(self.create("éé!!"), r"^task-[a-z0-9]{4}$")

    def test_create_from_a_recurring_watch_keeps_its_name_in_the_history(self):
        base = ["task", "create", "--title", "Backups", "--brief-file", "-"]
        result = self.fm(*base, "--from", "recurring", "--watch", "backup-check", stdin="Check the backups.")
        first = self.read(os.path.join(result["folder"], "activity.jsonl")).splitlines()[0]
        event = json.loads(first)
        self.assertEqual((event["type"], event["from"], event["watch"]), ("created", "recurring", "backup-check"))
        self.fails(2, *base, "--from", "screen", "--watch", "backup-check", stdin="b", containing="recurring")
        for bad in ("../escape", ".hidden", "a/b", "", "x" * 101, "two words"):
            self.fails(2, *base, "--from", "recurring", "--watch", bad, stdin="b", containing="--watch")

    def test_a_task_can_wait_for_its_first_chat_message_to_be_the_brief(self):
        limit = ["--limit", "1", "--runtime", "-"]
        base = ["task", "create", "--title", "New task", "--await-brief"]
        created = self.fm(*base, *limit, stdin="{}")
        identifier, folder = created["task"]["id"], created["folder"]
        self.fm("task", "opened", identifier)
        shown = self.task(identifier)
        self.assertEqual((shown["awaitingBrief"], shown["state"], shown["detail"]), (True, "waiting", "No message yet"))
        closed = json.dumps({identifier: {"agent": "gone"}})
        after = self.fm("task", "show", identifier, "--runtime", "-", stdin=closed)["task"]
        self.assertEqual((after["state"], after["detail"]), ("waiting", "No message yet"))
        # Nothing runs, so it takes no slot; with the slot taken there is no agent to hold the chat.
        self.assertFalse(self.fm("overview", *limit, stdin="{}")["full"])
        self.create("Busy")
        self.assertTrue(self.fm("overview", *limit, stdin="{}")["full"])
        self.refused(*base, *limit, stdin="{}", containing="limit")
        self.fails(2, *base, "--later")

        recorded = self.fm("task", "brief", identifier, "--brief-file", "-", "--title=Beds", stdin="Water the beds.")
        self.assertTrue(recorded["changed"])
        self.assertEqual(self.read(os.path.join(folder, "brief.md")), "Water the beds.\n")
        shown = self.task(identifier)
        self.assertEqual((shown["title"], shown.get("awaitingBrief", False)), ("Beds", False))
        again = self.fm("task", "brief", identifier, "--brief-file", "-", stdin="Something else.")
        self.assertFalse(again["changed"])
        self.assertEqual(self.read(os.path.join(folder, "brief.md")), "Water the beds.\n")

    def test_a_task_with_no_message_is_not_shown_as_a_task(self):
        self.fm("channel", "create", "Garden")
        base = ["task", "create", "--title", "New task", "--await-brief", "--channel", "garden"]
        identifier = self.fm(*base)["task"]["id"]
        limit = ["--limit", "1", "--runtime", "-"]
        # Being started, it takes no slot of the limit.
        self.assertFalse(self.fm("overview", *limit, stdin="{}")["full"])
        self.fm("task", "opened", identifier)
        # Not in the list or the badge, whatever its agent does short of a message.
        broken = json.dumps({identifier: {"agent": "error"}})
        overview = self.fm("overview", "--runtime", "-", stdin=broken)
        self.assertEqual((overview["tasks"], overview["needsUser"], overview["spareIds"]), ([], 0, [identifier]))
        listed = self.fm("task", "list")
        self.assertEqual((listed["tasks"], [task["id"] for task in listed["spares"]]), ([], [identifier]))
        counts = {channel["slug"]: channel["tasks"] for channel in self.fm("channel", "list")["channels"]}
        self.assertEqual(counts["garden"], 0)
        # Nor does it hold its channel open, or count as a problem once the channel is archived.
        self.fm("channel", "archive", "garden")
        self.assertEqual(self.fm("check")["problems"], [])
        self.fm("channel", "unarchive", "garden")

        self.fm("task", "brief", identifier, "--brief-file", "-", stdin="Water the beds.")
        after = self.fm("overview")
        self.assertEqual(([task["id"] for task in after["tasks"]], after["spareIds"]), ([identifier], []))
        self.refused("channel", "archive", "garden", containing="open tasks")

    def test_a_task_never_sent_a_message_can_be_deleted(self):
        identifier = self.fm("task", "create", "--title", "New task", "--await-brief")["task"]["id"]
        self.fm("task", "opened", identifier)
        self.fm("task", "delete", identifier)
        self.assertFalse(os.path.exists(os.path.join(self.root, "general", identifier)))

    def test_create_refusals(self):
        base = ["task", "create", "--title", "x", "--brief-file", "-"]
        self.fails(3, *base, "--channel", "nowhere", stdin="b")
        self.fails(2, *base, "--channel", "../general", stdin="b")
        self.fails(2, *base, stdin="  \n")
        self.fails(2, *base, "--from", "elsewhere", stdin="b")
        self.fails(2, *base, "--limit", "3", stdin="b", containing="--runtime")
        self.fm("channel", "create", "Old")
        self.fm("channel", "archive", "old")
        self.refused(*base, "--channel", "old", stdin="b")
        self.write(os.path.join(self.tmp, "CLAUDE.md"), "do things")
        self.refused(*base, stdin="b", containing="CLAUDE.md")
        self.assertEqual(os.listdir(os.path.join(self.root, "general")), ["channel.md"])

    def test_instruction_files_detects_dot_claude_and_stops_below_user_home(self):
        from fm_tasks import tasks as fm_tasks_mod

        fake_home = os.path.join(self.tmp, "userhome")
        nested_tasks = os.path.join(fake_home, ".paseo", "plugin-data", "firstmate", "tasks")
        os.makedirs(nested_tasks)
        self.write(os.path.join(fake_home, ".claude", "CLAUDE.md"), "user prefs")
        self.assertEqual(fm_tasks_mod.instruction_files(nested_tasks, user_home=fake_home), [])

        leaked = os.path.join(fake_home, ".paseo", ".claude", "CLAUDE.md")
        self.write(leaked, "should block")
        self.assertEqual(fm_tasks_mod.instruction_files(nested_tasks, user_home=fake_home), [leaked])

    def test_the_limit_queues_and_holds_back(self):
        running = os.path.join(self.tmp, "runtime.json")
        first = self.open_task("first")
        self.write(running, json.dumps({first: {"agent": "idle", "workersRunning": 1}}))
        limit = ["--limit", "1", "--runtime", running]
        second = self.create("second", "general", *limit)
        self.assertEqual(self.task(second)["lifecycle"], "queued")
        self.refused("task", "start", second, *limit)
        self.fails(2, "task", "start", second, "--limit", "0", "--runtime", running)
        self.write(running, "{}")
        self.assertEqual(self.fm("task", "start", second, *limit)["task"]["lifecycle"], "starting")
        third = self.create("third", "general", *limit)
        self.assertEqual(self.task(third)["lifecycle"], "queued", "a starting task holds a place")
        self.assertEqual(self.task(self.create("later", "general", "--later"))["lifecycle"], "queued")
        self.fm("task", "cancel", first, "--agents-idle")
        self.assertEqual(self.fm("task", "reopen", first, *limit)["task"]["lifecycle"], "queued")

    def test_lifecycle(self):
        identifier = self.create()
        self.refused("task", "pause", identifier)
        self.fm("task", "fail", identifier, "--error", "no such model")
        self.assertEqual(self.task(identifier)["state"], "needs-you")
        self.fm("task", "clear-error", identifier)
        self.fails(2, "task", "record-agent", identifier)
        self.fm("task", "record-agent", identifier, "--agent-id", "a1", "--model", "m")
        self.fm("task", "record-agent", identifier, "--agent-id", "a2")
        self.assertEqual(self.task(identifier)["pastAgentIds"], ["a1"])
        self.refused("task", "start", identifier)
        self.fm("task", "opened", identifier)
        self.refused("task", "opened", identifier)
        self.refused("task", "resume", identifier)
        self.fm("task", "pause", identifier)
        self.assertEqual(self.task(identifier)["state"], "paused")
        self.fm("task", "resume", identifier)
        self.refused("task", "reopen", identifier)
        self.refused("task", "delete", identifier)
        self.refused("task", "done", identifier, containing="--agents-idle")
        self.refused("task", "cancel", identifier, containing="--agents-idle")
        busy = os.path.join(self.tmp, "runtime.json")
        self.write(busy, json.dumps({identifier: {"agent": "running"}}))
        self.refused("task", "done", identifier, "--agents-idle", "--runtime", busy, containing="running")
        self.fm("task", "done", identifier, "--agents-idle")
        self.assertIsNotNone(self.task(identifier)["closedAt"])
        for verb in (["done"], ["cancel"], ["pause"], ["opened"]):
            self.refused("task", *verb, identifier)
        self.refused("task", "fail", identifier, "--error", "x")
        self.refused("task", "record-agent", identifier, "--agent-id", "a3")
        self.fm("task", "reopen", identifier)
        task = self.task(identifier)
        self.assertEqual((task["lifecycle"], task["agentId"], task["pastAgentIds"]), ("starting", None, ["a1", "a2"]))
        self.fm("task", "cancel", identifier, "--agents-idle")
        trashed = self.fm("task", "delete", identifier)["trashed"]
        self.assertTrue(os.path.isfile(os.path.join(trashed, "brief.md")))
        self.fails(3, "task", "show", identifier)

    def test_resume_queues_at_the_limit_and_starts_again_for_a_new_agent(self):
        first = self.open_task("first")
        other = self.open_task("other")
        self.fm("task", "pause", first)
        busy = os.path.join(self.tmp, "runtime.json")
        self.write(busy, json.dumps({other: {"agent": "running"}, first: {"agent": "running"}}))
        limit = ["--limit", "1", "--runtime", busy]
        self.assertEqual(self.fm("task", "resume", first, *limit)["task"]["lifecycle"], "queued")
        self.write(busy, json.dumps({first: {"agent": "running"}}))
        self.assertEqual(self.fm("task", "start", first, *limit)["task"]["lifecycle"], "starting")
        self.fm("task", "opened", first)
        self.fm("task", "pause", first)
        self.assertEqual(self.fm("task", "resume", first, *limit)["task"]["lifecycle"], "open", "its own agent")
        self.fm("task", "pause", first)
        self.assertEqual(self.fm("task", "resume", first, "--relaunch")["task"]["lifecycle"], "starting")

    def test_worktrees_outside_the_clones_are_checked_when_named(self):
        identifier = self.open_task()
        source = self.source_repo("elsewhere")
        checkout = os.path.join(self.tmp, "checkout")
        self.git(self.tmp, "clone", "-q", source, checkout)
        outside = os.path.join(self.tmp, "outside")
        self.git(checkout, "worktree", "add", "-q", "-b", f"task/{identifier}", outside)
        self.assertEqual(self.fm("task", "work", identifier)["worktrees"], [], "not found unless named")
        named = ["--worktree", outside, "--worktree", checkout, "--worktree", os.path.join(self.tmp, "gone")]
        work = self.fm("task", "work", identifier, *named)
        self.assertEqual([w["path"] for w in work["worktrees"]], [outside], "never a main checkout")
        self.assertEqual(work["blocking"], [])
        self.write(os.path.join(outside, "new.txt"), "x")
        self.refused("task", "done", identifier, "--agents-idle", *named, containing="new.txt")
        self.git(outside, "add", "new.txt")
        self.git(outside, "commit", "-q", "-m", "work")
        self.refused("task", "done", identifier, "--agents-idle", *named, containing="1 unlanded")
        self.refused("task", "delete", identifier, *named)
        self.write(os.path.join(outside, "more.txt"), "x")
        cancelled = self.fm("task", "cancel", identifier, "--agents-idle", *named)
        self.assertEqual((cancelled["removable"], [k["path"] for k in cancelled["kept"]]), ([], [outside]))
        self.refused("task", "delete", identifier, *named, containing="worktrees")

    def test_an_outside_worktree_whose_landing_cannot_be_told_blocks(self):
        identifier = self.open_task()
        source = self.source_repo("lonely")
        outside = os.path.join(self.tmp, "outside")
        self.git(source, "worktree", "add", "-q", "-b", "scratch", outside)
        self.refused(
            "task", "done", identifier, "--agents-idle", "--worktree", outside, containing="cannot tell"
        )

    def test_outside_worktree_named_in_summary_repos_closes_when_landed(self):
        identifier = self.open_task()
        source = self.source_repo("outside-src")
        checkout = os.path.join(self.tmp, "outside")
        self.git(self.tmp, "clone", "-q", source, checkout)
        branch = f"task/{identifier}"
        wt = os.path.join(self.tmp, "wt-outside")
        self.git(checkout, "worktree", "add", "-q", "-b", branch, wt)
        self.summary(identifier, "review", repos=f"outside@{branch}")
        named = ["--worktree", wt]

        self.write(os.path.join(wt, "ext.txt"), "hello\n")
        self.git(wt, "add", "ext.txt")
        self.git(wt, "commit", "-q", "-m", "ext work")
        work = self.fm("task", "work", identifier, *named)
        self.assertEqual(work["missingClones"], [])
        self.refused("task", "done", identifier, "--agents-idle", *named, containing="1 unlanded")

        # Merge the branch into the remote and fetch in the outside checkout.
        # The source still has main checked out, so it must accept that update.
        self.git(source, "config", "receive.denyCurrentBranch", "ignore")
        self.git(checkout, "merge", "-q", "--no-ff", "-m", "merge ext", branch)
        self.git(checkout, "push", "-q", "origin", "main")
        self.git(checkout, "fetch", "-q", "origin")
        closed = self.fm("task", "done", identifier, "--agents-idle", *named)
        self.assertEqual(closed["task"]["lifecycle"], "done")
        self.assertEqual(closed["removable"], [wt])

    def registered_repo(self, identifier, name="outside"):
        """A repository known only by its path in data/projects.md, after its task's worktree was removed."""
        source = self.source_repo(f"{name}-source")
        checkout = os.path.join(self.tmp, f"{name}-project")
        self.git(self.tmp, "clone", "-q", source, checkout)
        self.projects(f"- {name} [reviewed-PR] - {checkout} - registered")
        branch = f"task/{identifier}"
        worktree = os.path.join(self.tmp, f"{name}-worktree")
        self.git(checkout, "worktree", "add", "-q", "-b", branch, worktree)
        self.commit(worktree, "work.txt", "work\n", "work")
        self.git(checkout, "worktree", "remove", worktree)
        self.summary(identifier, "review", repos=f"{name}@{branch}")
        return source, checkout, branch

    def land(self, source, checkout, branch):
        """Merge the branch on the remote; the checkout has not fetched it yet."""
        self.git(checkout, "push", "-q", "origin", branch)
        self.git(source, "merge", "-q", "--no-ff", "-m", "merge", branch)

    def test_a_registered_repository_without_a_clone_closes_once_landed(self):
        identifier = self.open_task()
        source, checkout, branch = self.registered_repo(identifier)
        desk = os.path.join(self.tmp, "desk")
        os.makedirs(desk)
        named = ["--worktree", desk]
        self.refused("task", "done", identifier, "--agents-idle", *named, containing="1 unlanded")
        self.land(source, checkout, branch)
        self.refused("task", "done", identifier, "--agents-idle", *named, containing="1 unlanded")
        self.assertTrue(self.fm("repo", "fetch", "outside")["fetched"])
        self.assertFalse(os.path.exists(os.path.join(self.home, "repos")))
        closed = self.fm("task", "done", identifier, "--agents-idle", *named)
        self.assertEqual(closed["task"]["lifecycle"], "done")

    def test_a_registered_repository_still_guards_unlanded_work_and_its_worktrees(self):
        identifier = self.open_task()
        _, checkout, branch = self.registered_repo(identifier)
        work = self.fm("task", "work", identifier)
        self.assertEqual(work["missingClones"], [])
        self.assertEqual(work["branches"], [{"repo": "outside", "branch": branch, "unlanded": 1}])
        worktree = os.path.join(self.tmp, "again")
        self.git(checkout, "worktree", "add", "-q", worktree, branch)
        self.write(os.path.join(worktree, "new.txt"), "x")
        self.refused("task", "done", identifier, "--agents-idle", containing="new.txt")
        cancelled = self.fm("task", "cancel", identifier, "--agents-idle")
        self.assertEqual([k["path"] for k in cancelled["kept"]], [worktree])
        self.refused("task", "delete", identifier, containing="worktrees")

    def test_another_checkout_of_a_registered_repository_is_not_hidden(self):
        identifier = self.open_task()
        source, checkout, branch = self.registered_repo(identifier)
        self.land(source, checkout, branch)
        self.fm("repo", "fetch", "outside")
        other = os.path.join(self.tmp, "second", "outside")
        self.git(self.tmp, "clone", "-q", source, other)
        worktree = os.path.join(self.tmp, "second-worktree")
        self.git(other, "worktree", "add", "-q", "-b", branch, worktree)
        self.commit(worktree, "later.txt", "later\n", "later")
        self.git(other, "worktree", "remove", worktree)
        self.refused("task", "done", identifier, "--agents-idle", "--worktree", other, containing="1 unlanded")

    def test_a_registered_repository_that_cannot_be_checked_blocks(self):
        identifier = self.open_task()
        _, checkout, branch = self.registered_repo(identifier)
        self.git(checkout, "remote", "set-head", "origin", "--delete")
        self.refused("task", "done", identifier, "--agents-idle", containing="could not be checked")
        plain = os.path.join(checkout, "folder")
        os.makedirs(plain)
        for location in (plain, os.path.join(self.tmp, "gone"), "https://example.invalid/outside.git"):
            with self.subTest(location=location):
                self.projects(f"- outside [reviewed-PR] - {location} - registered")
                self.refused("task", "done", identifier, "--agents-idle", containing="no clone to check")
                self.fails(3, "repo", "fetch", "outside")

    def test_reopen_needs_a_channel_that_is_shown(self):
        self.fm("channel", "create", "Garden")
        identifier = self.open_task(channel="garden")
        self.fm("task", "cancel", identifier, "--agents-idle")
        self.fm("channel", "archive", "garden")
        self.refused("task", "reopen", identifier, containing="archived")

    def test_queued_tasks_cancel_without_agents_and_failed_starts_delete(self):
        queued = self.create("queued", "general", "--later")
        self.refused("task", "done", queued)
        self.fm("task", "cancel", queued)
        failed = self.create("failed")
        self.refused("task", "delete", failed)
        self.fm("task", "fail", failed, "--error", "boom")
        self.fm("task", "delete", failed)

    def test_log_and_activity(self):
        identifier = self.open_task()
        self.fm("task", "log", identifier, "--type", "turn", "--data", '{"text": "Done.", "type": "forged"}')
        self.fm("task", "log", identifier, "--type", "message", "--data", "-", stdin='{"text": "hi"}')
        events = self.fm("task", "show", identifier, "--activity")["task"]["activity"]
        self.assertEqual([e["type"] for e in events][-2:], ["turn", "message"])
        self.fails(2, "task", "log", identifier, "--type", "x", "--data", "[1]")
        self.fails(2, "task", "log", identifier, "--type", "x", "--data", "{")
        self.fails(3, "task", "log", "nothing-abcd", "--type", "x")

    def test_rename(self):
        queued = self.create("Initial queued prompt", "general", "--later")
        opened = self.open_task("Initial open prompt")
        done = self.open_task("Initial done prompt")
        self.fm("task", "done", done, "--agents-idle")

        for identifier, previous, renamed in (
            (queued, "Initial queued prompt", "Concise queued title"),
            (opened, "Initial open prompt", "Concise open title"),
            (done, "Initial done prompt", "Concise done title"),
        ):
            with self.subTest(identifier=identifier):
                before_folder = self.folder(identifier)
                before_brief = self.read(os.path.join(before_folder, "brief.md"))
                result = self.fm("task", "rename", identifier, renamed)
                self.assertTrue(result["changed"])
                self.assertEqual(result["task"]["id"], identifier)
                self.assertEqual(result["task"]["title"], renamed)
                self.assertEqual(result["folder"], before_folder)
                self.assertEqual(self.read(os.path.join(before_folder, "brief.md")), before_brief)
                stored = json.loads(self.read(os.path.join(before_folder, "task.json")))
                self.assertEqual(stored["title"], renamed)
                events = self.fm("task", "show", identifier, "--activity")["task"]["activity"]
                title_events = [e for e in events if e["type"] == "title"]
                self.assertEqual(len(title_events), 1)
                self.assertEqual((title_events[0]["from"], title_events[0]["to"]), (previous, renamed))

                noop = self.fm("task", "rename", identifier, renamed)
                self.assertFalse(noop["changed"])
                events_after = self.fm("task", "show", identifier, "--activity")["task"]["activity"]
                self.assertEqual(len([e for e in events_after if e["type"] == "title"]), 1)

        self.assertEqual(self.fm("check")["problems"], [])

        for bad_title in ("", "   ", "line one\nline two", "a\x00b", "x" * 201):
            with self.subTest(bad_title=bad_title):
                self.fails(2, "task", "rename", opened, bad_title)
        self.fails(2, "task", "rename", "../../etc", "Valid title")
        self.fails(3, "task", "rename", "missing-abcd", "Valid title")

        self.fm("channel", "create", "Garden")
        self.fm("move", "start", opened, "--to", "garden")
        self.refused("task", "rename", opened, "Blocked during move", containing="being moved")

    def test_concurrent_writers_lose_no_line(self):
        identifier = self.open_task()
        script = [sys.executable, os.path.join(BIN, "fm-tasks"), "--tasks-root", self.root,
                  "task", "log", identifier, "--type", "ping"]
        results = []
        threads = [
            threading.Thread(target=lambda: results.append(subprocess.run(script, capture_output=True).returncode))
            for _ in range(8)
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(results, [0] * 8)
        self.assertEqual(self.read(os.path.join(self.folder(identifier), "activity.jsonl")).count('"ping"'), 8)

    def test_the_lists(self):
        self.fm("channel", "create", "Garden")
        asks = self.open_task("asks", "garden")
        self.summary(asks, "question", "garden", hold="Which hose?", actions="Drip => Use drip")
        review = self.open_task("review")
        self.summary(review, "review")
        quiet = self.open_task("quiet")
        broken = self.create("broken")
        self.write(os.path.join(self.folder(broken), "task.json"), "{")
        result = self.fm("task", "list")
        self.assertEqual([t["id"] for t in result["tasks"]], [asks, review, quiet])
        self.assertEqual(result["needsUser"], 2)
        self.assertEqual([b["id"] for b in result["broken"]], [broken])
        self.assertEqual(result["tasks"][2]["detail"], "no summary yet")
        needs = self.fm("task", "list", "--needs-user")["tasks"]
        self.assertEqual({t["id"] for t in needs}, {asks, review})
        only = self.fm("task", "list", "--channel", "garden")["tasks"]
        self.assertEqual([(t["id"], t["detail"]) for t in only], [(asks, "Which hose?")])
        self.assertEqual(only[0]["summary"]["actions"], [{"label": "Drip", "prompt": "Use drip"}])
        overview = self.fm("overview")
        self.assertEqual([c["slug"] for c in overview["channels"]], ["garden", "general"])
        self.assertEqual([t["id"] for t in overview["tasks"]], [asks, review, quiet])
        self.assertEqual(overview["needsUser"], 2)
        self.assertEqual([b["id"] for b in overview["brokenTasks"]], [broken])
        self.assertEqual(overview["brokenChannels"], [])
        self.fails(3, "task", "list", "--channel", "nowhere")

    def test_odd_lines_in_agent_and_history_files_break_nothing(self):
        first = self.open_task("first")
        self.summary(first, updated="zzz")
        second = self.open_task("second")
        with open(os.path.join(self.folder(first), "activity.jsonl"), "a") as handle:
            handle.write("[1]\n")
        self.summary(second, updated="2099-01-01T00:00:00Z")
        tasks = self.fm("task", "list")["tasks"]
        self.assertEqual([t["id"] for t in tasks], [second, first])
        code, result = self.raw("--tasks-root", self.root, "check")
        self.assertIn("unreadable line", json.dumps(result))

    def test_a_malformed_summary_never_hides_a_task(self):
        identifier = self.open_task()
        self.write(os.path.join(self.folder(identifier), "summary.md"), b"\xff\xfe garbage")
        self.assertEqual(self.task(identifier)["state"], "waiting")
        os.unlink(os.path.join(self.folder(identifier), "summary.md"))
        os.makedirs(os.path.join(self.folder(identifier), "summary.md"))
        self.assertEqual(self.task(identifier)["detail"], "no summary yet")


class Check(Case):
    def test_a_sound_tree_has_no_problems(self):
        self.init()
        self.open_task()
        result = self.fm("check")
        self.assertEqual((result["problems"], result["warnings"]), ([], []))

    def test_broken_records_are_reported(self):
        self.init()
        self.fm("channel", "create", "Garden")
        wrong = self.create("wrong channel")
        shutil.move(self.folder(wrong), self.folder(wrong, "garden"))
        unbriefed = self.create("unbriefed")
        os.unlink(os.path.join(self.folder(unbriefed), "brief.md"))
        self.write(os.path.join(self.folder(unbriefed), "activity.jsonl"), "not json\n")
        self.write(os.path.join(self.folder(unbriefed), "summary.md"), "nothing here")
        stuck = self.create("stuck")
        path = os.path.join(self.folder(stuck), "task.json")
        self.write(path, self.read(path).replace('"starting"', '"moving"'))
        os.makedirs(os.path.join(self.root, "general", "empty-abcd"))
        os.makedirs(os.path.join(self.root, "general", "Not A Task"))
        os.makedirs(os.path.join(self.root, "Bad Channel"))
        os.makedirs(os.path.join(self.root, "nameless"))
        os.symlink(self.tmp, os.path.join(self.root, "general", "link-abcd"))
        self.write(os.path.join(self.root, "stray.txt"), "x")
        os.makedirs(os.path.join(self.root, "general", ".fm-tmp-half"))
        shutil.copytree(self.folder(wrong, "garden"), self.folder(wrong))
        self.write(os.path.join(self.tmp, "AGENTS.md"), "x")

        code, result = self.raw("--tasks-root", self.root, "check")
        self.assertEqual(code, 5)
        text = "\n".join(f"{p['path']}: {p['message']}" for p in result["problems"])
        for wanted in (
            "says channel general, but the folder is in garden", "brief.md is missing", "unreadable line",
            "marked as moving", "empty-abcd", "not a task id", "not a valid channel slug", "nameless",
            "a link", "stray.txt", "in several channels", "AGENTS.md",
        ):
            self.assertIn(wanted, text)
        warnings = json.dumps(result["warnings"])
        self.assertIn("no readable state", warnings)
        self.assertIn("interrupted write", warnings)

    def test_a_missing_general_channel(self):
        self.init()
        shutil.rmtree(os.path.join(self.root, "general"))
        code, result = self.raw("--tasks-root", self.root, "check")
        self.assertEqual(code, 5)
        self.assertIn("general channel is missing", json.dumps(result))
