"""Moving a task: every step, every failure, every interruption."""
import json
import os
import shutil
from unittest import mock

from helpers import Case

from fm_tasks import moves


class Crash(BaseException):
    """A process that dies: not an Exception, so nothing in the command handles it."""


class MoveCase(Case):
    def setUp(self):
        super().setUp()
        self.init()
        self.fm("channel", "create", "Garden")
        self.identifier = self.open_task()
        self.prepare()

    def prepare(self):
        """A task whose files name its folder."""
        self.old = self.folder(self.identifier)
        self.new = self.folder(self.identifier, "garden")
        self.summary(self.identifier)
        self.write(os.path.join(self.old, "summary.md"), self.read(os.path.join(self.old, "summary.md"))
                   + f"Notes are in {self.old}/files/notes.md.\nShared with #general.\n")
        self.write(os.path.join(self.old, "files", "notes.md"), f"see {self.old}/files and tasks/general/{self.identifier}.")
        self.write(os.path.join(self.old, "files", "plain.txt"), "nothing to change\n")
        self.write(os.path.join(self.old, "files", "image.bin"), b"\0\1\2")
        self.write(os.path.join(self.old, "workers", "a", "brief.md"), f"write {self.old}/workers/a/report.md\n")
        os.makedirs(os.path.join(self.old, "files", "empty"))
        os.symlink(f"{self.old}/files/plain.txt", os.path.join(self.old, "files", "link"))
        self.original = self.snapshot(self.old)

    def snapshot(self, folder):
        """Every file and link, without the records an outcome is allowed to change."""
        found = {}
        for base, folders, files in os.walk(folder):
            for name in [*folders, *files]:
                path = os.path.join(base, name)
                relative = os.path.relpath(path, folder)
                if relative in ("task.json", "activity.jsonl"):
                    continue
                if os.path.islink(path):
                    found[relative] = ("link", os.readlink(path))
                elif os.path.isfile(path):
                    found[relative] = ("file", self.read(path))
                else:
                    found[relative] = ("dir", None)
        return found

    def move(self, *args):
        return self.fm("move", *args)

    def to_step(self, last):
        steps = {
            "start": ("start", self.identifier, "--to", "garden"),
            "backup": ("backup", self.identifier, "--quiet"),
            "apply": ("apply", self.identifier),
            "fix": ("fix", self.identifier),
            "commit": ("commit", self.identifier, "--mover-stopped"),
        }
        result = None
        for name, args in steps.items():
            result = self.move(*args)
            if name == last:
                return result
        return result

    def assert_one_outcome(self):
        """The task is in exactly one channel, whole, and no move is left behind."""
        places = [p for p in (self.old, self.new) if os.path.lexists(p)]
        self.assertEqual(len(places), 1, places)
        self.assertEqual(self.fm("move", "status")["moves"], [])
        leftovers = os.listdir(os.path.join(self.root, ".moves")) if os.path.isdir(os.path.join(self.root, ".moves")) else []
        self.assertEqual(leftovers, [])
        task = self.task(self.identifier)
        self.assertEqual(task["lifecycle"], "open")
        content = self.snapshot(places[0])
        if places[0] == self.old:
            self.assertEqual(task["channel"], "general")
            self.assertEqual(content, self.original)
            return "rolled-back"
        self.assertEqual(task["channel"], "garden")
        self.assertEqual(set(content), set(self.original))
        for kind, value in content.values():
            self.assertNotIn(self.old, value or "")
        return "moved"


class HappyPath(MoveCase):
    def test_the_whole_move(self):
        started = self.to_step("start")["move"]
        self.assertTrue(started["needsQuiet"])
        self.assertEqual(self.task(self.identifier)["detail"], "Moving to #garden")
        self.assertEqual(self.move("backup", self.identifier, "--quiet")["move"]["step"], "backed-up")
        self.move("apply", self.identifier)
        self.move("apply", self.identifier)
        fixed = self.move("fix", self.identifier)
        self.assertEqual(fixed["changed"], ["files/link", "files/notes.md", "summary.md", "workers/a/brief.md"])
        self.assertEqual(fixed["mentionsOldChannel"], ["summary.md"])
        notes = self.read(os.path.join(self.new, "files", "notes.md"))
        self.assertEqual(notes, f"see {self.new}/files and tasks/garden/{self.identifier}.")
        self.assertEqual(self.move("fix", self.identifier)["changed"], [])
        self.move("verify", self.identifier)
        result = self.move("commit", self.identifier, "--mover-stopped")
        self.assertEqual(result["result"], "moved")
        self.assertTrue(result["tellAgent"])
        self.assertEqual(result["here"], {"task": self.identifier, "folder": self.new, "channel": "garden"})
        self.assertEqual(self.assert_one_outcome(), "moved")
        for channel, text in (("general", "moved to garden"), ("garden", "moved in from general")):
            self.assertIn(text, self.read(os.path.join(self.root, channel, "log.md")))
        self.assertEqual(self.fm("check")["problems"], [])

    def test_the_mover_may_rename_by_hand_and_bring_things_along(self):
        self.to_step("backup")
        os.rename(self.old, self.new)
        self.move("apply", self.identifier)
        self.move("fix", self.identifier)
        self.write(os.path.join(self.new, "files", "brought.md"), "from the old channel")
        self.move("commit", self.identifier, "--mover-stopped")
        self.assertTrue(os.path.isfile(os.path.join(self.new, "files", "brought.md")))

    def test_a_failed_start_keeps_its_error_and_a_failed_move_does_not(self):
        failed = self.create("failed")
        self.fm("task", "fail", failed, "--error", "no such model")
        for command in (["start", failed, "--to", "garden"], ["backup", failed], ["apply", failed],
                        ["fix", failed], ["commit", failed, "--mover-stopped"]):
            self.move(*command)
        self.assertEqual(self.task(failed)["error"], "no such model")

        self.to_step("backup")
        self.move("rollback", self.identifier, "--reason", "not now", "--mover-stopped")
        self.to_step("commit")
        self.assertIsNone(self.task(self.identifier)["error"])

    def test_read_only_folders_do_not_wedge_the_move(self):
        locked = os.path.join(self.old, "files", "cache")
        self.write(os.path.join(locked, "module.txt"), "x")
        os.chmod(locked, 0o555)
        self.original = self.snapshot(self.old)
        self.to_step("commit")
        self.assertEqual(self.assert_one_outcome(), "moved")
        os.chmod(os.path.join(self.new, "files", "cache"), 0o755)

    def test_an_unreadable_journal_answers_in_json(self):
        self.to_step("start")
        self.write(os.path.join(self.root, ".moves", f"{self.identifier}.json"), "{}")
        self.fails(1, "move", "apply", self.identifier)
        self.fails(1, "move", "recover", "--mover-stopped", containing="could not be recovered")

    def test_a_queued_task_has_nothing_to_quiet_and_stays_queued(self):
        queued = self.create("later", "general", "--later")
        self.assertFalse(self.move("start", queued, "--to", "garden")["move"]["needsQuiet"])
        self.move("backup", queued)
        self.move("apply", queued)
        self.move("fix", queued)
        result = self.move("commit", queued, "--mover-stopped")
        self.assertEqual((result["lifecycle"], result["tellAgent"]), ("queued", False))
        self.assertEqual(self.task(queued)["lifecycle"], "queued")


class Refusals(MoveCase):
    def test_step_1(self):
        start = ("move", "start", self.identifier, "--to")
        self.refused(*start, "general", containing="already in")
        self.fails(3, *start, "nowhere")
        self.fails(2, *start, "../x")
        self.fails(3, "move", "start", "none-abcd", "--to", "garden")
        self.fm("channel", "create", "Old")
        self.fm("channel", "archive", "old")
        self.refused(*start, "old", containing="archived")
        os.makedirs(self.new)
        self.fails(1, *start, "garden")  # the same id in two channels
        os.rmdir(self.new)
        starting = self.create("starting")
        self.refused("move", "start", starting, "--to", "garden", containing="still starting")
        path = os.path.join(self.old, "task.json")
        self.write(path, self.read(path).replace('"open"', '"moving"'))
        self.refused(*start, "garden", containing="no journal")

    def test_while_moving_the_task_is_left_alone(self):
        self.to_step("start")
        self.refused("move", "start", self.identifier, "--to", "garden", containing="already being moved")
        for verb in (["pause"], ["done", "--agents-idle"], ["cancel", "--agents-idle"], ["clear-error"], ["delete"]):
            self.refused("task", verb[0], self.identifier, *verb[1:], containing="being moved")
        self.fm("task", "log", self.identifier, "--type", "turn")  # the agent saying it is ready
        self.move("backup", self.identifier, "--quiet")
        self.refused("task", "log", self.identifier, "--type", "turn", containing="frozen")

    def test_steps_in_the_wrong_order(self):
        for args in (["backup"], ["apply"], ["fix"], ["verify"]):
            self.fails(3, "move", *args, self.identifier)
        self.to_step("start")
        self.refused("move", "apply", self.identifier)
        self.refused("move", "fix", self.identifier)
        self.refused("move", "verify", self.identifier, containing="not at")
        self.refused("move", "commit", self.identifier, "--mover-stopped", containing="nothing to commit")
        self.move("backup", self.identifier, "--quiet")
        self.refused("move", "backup", self.identifier, "--quiet")
        self.refused("move", "fix", self.identifier, containing="not been moved")

    def test_the_task_must_be_quiet(self):
        self.to_step("start")
        self.refused("move", "backup", self.identifier, containing="--quiet")
        busy = os.path.join(self.tmp, "runtime.json")
        self.write(busy, json.dumps({self.identifier: {"workersRunning": 2}}))
        self.refused("move", "backup", self.identifier, "--quiet", "--runtime", busy, containing="running")

    def test_the_mover_must_be_stopped(self):
        self.to_step("fix")
        for args in (["commit", self.identifier], ["rollback", self.identifier, "--reason", "x"], ["recover"]):
            self.refused("move", *args, containing="--mover-stopped")


class Failures(MoveCase):
    """Steps 1 to 4 change nothing; 5 to 7 are undone."""

    def assert_rolled_back(self, reason):
        self.assertEqual(self.assert_one_outcome(), "rolled-back")
        self.assertIn(reason, self.task(self.identifier)["error"])
        self.assertEqual(self.task(self.identifier)["state"], "needs-you")

    def test_step_4_disk_full(self):
        self.to_step("start")
        with mock.patch("shutil.copytree", side_effect=OSError(28, "No space left on device")):
            self.fails(1, "move", "backup", self.identifier, "--quiet", containing="did not start")
        self.assert_rolled_back("No space left")

    def test_step_4_folder_changing(self):
        self.to_step("start")
        copy = moves._copy

        def copy_then_change(source, destination):
            copy(source, destination)
            self.write(os.path.join(source, "files", "late.txt"), "x")
            self.original = self.snapshot(source)

        with mock.patch.object(moves, "_copy", copy_then_change):
            self.fails(1, "move", "backup", self.identifier, "--quiet", containing="not quiet")
        self.assert_rolled_back("changed while")

    def test_step_4_something_that_cannot_be_copied(self):
        os.mkfifo(os.path.join(self.old, "files", "pipe"))
        self.to_step("start")
        self.fails(1, "move", "backup", self.identifier, "--quiet", containing="did not start")
        self.assertEqual(self.task(self.identifier)["lifecycle"], "open")
        self.assertTrue(os.path.exists(os.path.join(self.old, "files", "pipe")))

    def test_step_5_rename_fails(self):
        self.to_step("backup")
        rename = os.rename

        def fail_the_move(source, destination):
            if destination == self.new:
                raise OSError("cross-device link")
            rename(source, destination)

        with mock.patch("os.rename", fail_the_move):
            error = self.fails(1, "move", "apply", self.identifier, containing="rolled back")
        self.assertTrue(error["rolledBack"])
        self.assert_rolled_back("cross-device")
        self.assertFalse(os.path.exists(os.path.join(self.root, ".trash")), "nothing had moved")

    def test_step_5_folder_in_both_places(self):
        self.to_step("backup")
        shutil.copytree(self.old, self.new, symlinks=True)
        self.fails(1, "move", "apply", self.identifier, containing="both channels")
        self.assert_rolled_back("both channels")
        aside = [n for n in os.listdir(os.path.join(self.root, ".trash")) if "failed-move" in n]
        self.assertEqual(len(aside), 2)

    def test_step_6_write_fails_half_way(self):
        self.to_step("apply")
        write = moves.write_bytes
        calls = []

        def fail_second(path, data):
            calls.append(path)
            if len(calls) == 2:
                raise OSError("disk full")
            write(path, data)

        with mock.patch.object(moves, "write_bytes", fail_second):
            self.fails(1, "move", "fix", self.identifier, containing="rolled back")
        self.assert_rolled_back("disk full")

    def test_step_6_mover_gives_up(self):
        self.to_step("fix")
        self.write(os.path.join(self.new, "files", "brought.md"), "from the old channel")
        result = self.move("rollback", self.identifier, "--reason", "timed out", "--mover-stopped")
        self.assertEqual(result["result"], "rolled-back")
        kept = os.path.join(result["setAside"][0], "files", "brought.md")
        self.assertEqual(self.read(kept), "from the old channel", "nothing the mover added is lost")
        self.assert_rolled_back("timed out")

    def test_step_7_every_check(self):
        def missing():
            os.unlink(os.path.join(self.new, "files", "plain.txt"))

        def changed():
            self.write(os.path.join(self.new, "files", "plain.txt"), "edited")

        def binary():
            self.write(os.path.join(self.new, "files", "image.bin"), b"\0\3")

        def record():
            self.write(os.path.join(self.new, "brief.md"), "rewritten")

        def old_path():
            self.write(os.path.join(self.new, "files", "notes.md"), f"{self.old}/files")

        def new_file_with_old_path():
            self.write(os.path.join(self.new, "files", "added.md"), self.old)

        def old_link():
            os.symlink(self.old, os.path.join(self.new, "files", "again"))

        def retargeted():
            os.unlink(os.path.join(self.new, "files", "link"))
            os.mkdir(os.path.join(self.new, "files", "link"))

        def both():
            os.makedirs(self.old)

        for damage, wanted in (
            (missing, "plain.txt is missing"),
            (changed, "plain.txt changed"),
            (binary, "image.bin changed"),
            (record, "brief.md changed"),
            (old_path, "notes.md still names"),
            (new_file_with_old_path, "added.md still names"),
            (old_link, "again still names"),
            (retargeted, "link is now a dir"),
            (both, "something is still at"),
        ):
            with self.subTest(damage=damage.__name__):
                self.to_step("fix")
                damage()
                self.refused("move", "verify", self.identifier, containing=wanted)
                self.assertEqual(self.move("status")["moves"][0]["step"], "fixed", "verify changes nothing")
                self.refused("move", "commit", self.identifier, "--mover-stopped", containing=wanted)
                if damage is both:
                    self.assertTrue(os.path.isdir(self.old))
                self.assert_rolled_back(wanted)
                self.fm("task", "clear-error", self.identifier)

    def test_commit_without_fixing_is_rolled_back(self):
        self.to_step("apply")
        self.refused("move", "commit", self.identifier, "--mover-stopped", containing="still names")
        self.assert_rolled_back("still names")

    def test_a_damaged_backup_is_not_restored_over_the_folder(self):
        self.to_step("fix")
        self.write(os.path.join(self.root, ".moves", f"{self.identifier}.bak", "files", "plain.txt"), "rot")
        self.fails(1, "move", "rollback", self.identifier, "--reason", "x", "--mover-stopped",
                   containing="does not match")
        self.assertTrue(os.path.isdir(self.new))
        self.assertEqual(self.move("status")["moves"][0]["step"], "rolling-back")
        self.fails(1, "move", "recover", "--mover-stopped", containing="does not match")


class Interrupted(MoveCase):
    """The process dies at each point a move persists something; `recover` settles it."""

    def reset(self):
        shutil.rmtree(self.root)
        self.init()
        self.fm("channel", "create", "Garden")
        self.identifier = self.open_task()
        self.prepare()

    def crash_at(self, number, action):
        """Run `action`, dying at its `number`th checkpoint. Returns that point's name, or None."""
        seen = []

        def checkpoint(name):
            seen.append(name)
            if len(seen) == number:
                raise Crash(name)

        with mock.patch.object(moves, "_checkpoint", checkpoint):
            try:
                action()
            except Crash as crash:
                return str(crash)
        return None

    def whole_move(self):
        self.to_step("commit")

    def undone_move(self):
        self.to_step("fix")
        self.move("rollback", self.identifier, "--reason", "no", "--mover-stopped")

    def every_point(self, action):
        outcomes = []
        number = 1
        while True:
            point = self.crash_at(number, action)
            if point is None:
                return outcomes
            with self.subTest(point=point, number=number):
                self.move("recover", "--mover-stopped")
                outcomes.append((point, self.assert_one_outcome()))
                self.assertEqual(self.move("recover", "--mover-stopped")["recovered"], [])
            self.reset()
            number += 1

    def test_at_every_point_of_a_move(self):
        outcomes = self.every_point(self.whole_move)
        self.assertEqual(
            outcomes,
            [
                ("recorded", "rolled-back"),
                ("backed-up", "rolled-back"),
                ("moving", "rolled-back"),
                ("moved", "rolled-back"),  # the paths were not rewritten yet
                ("fixed", "moved"),
                ("committing", "moved"),
                ("task-written", "moved"),
                ("logged", "moved"),
            ],
        )

    def test_at_every_point_of_a_rollback(self):
        points = []
        for point, outcome in self.every_point(self.undone_move):
            if point in ("rolling-back", "set-aside", "restored"):
                points.append(point)
                self.assertEqual(outcome, "rolled-back")
        self.assertEqual(
            points, ["rolling-back", "rolling-back", "rolling-back", "set-aside", "restored"]
        )

    def test_a_task_without_paths_to_rewrite_finishes_from_the_rename(self):
        for name in ("summary.md", "files/notes.md", "workers/a/brief.md", "files/link"):
            os.unlink(os.path.join(self.old, name))
        self.original = self.snapshot(self.old)
        self.assertEqual(self.crash_at(4, lambda: self.to_step("commit")), "moved")
        self.assertEqual(self.move("recover", "--mover-stopped")["recovered"][0]["result"], "moved")
        self.assertEqual(self.assert_one_outcome(), "moved")

    def test_log_lines_are_not_repeated(self):
        self.crash_at(8, self.whole_move)
        self.move("recover", "--mover-stopped")
        self.assertEqual(self.read(os.path.join(self.root, "garden", "log.md")).count(self.identifier), 1)
        activity = self.read(os.path.join(self.new, "activity.jsonl"))
        self.assertEqual(activity.count('"action": "done"'), 1)

    def test_a_partial_backup_is_cleared(self):
        self.to_step("start")

        def die(source, destination):
            os.makedirs(destination)
            raise Crash("copying")

        with mock.patch.object(moves, "_copy", die), self.assertRaises(Crash):
            self.move("backup", self.identifier, "--quiet")
        self.move("recover", "--mover-stopped")
        self.assertEqual(self.assert_one_outcome(), "rolled-back")
