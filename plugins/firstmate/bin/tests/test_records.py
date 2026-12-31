"""Record formats, names, safe writes and the state derivation of section 5."""
import os
import unittest
from unittest import mock

from helpers import Case

from fm_tasks import common, records, repos


class Names(unittest.TestCase):
    def test_path_traversal_and_bad_names_are_rejected(self):
        for bad in ("", "..", "../x", "a/b", ".moves", "-x", "A", "x" * 41, "a b", None, "a\n"):
            with self.subTest(slug=bad), self.assertRaises(common.Invalid):
                common.channel_slug(bad)
        for bad in ("", "plan", "../plan-k7f3", "plan-k7f3/..", "Plan-k7f3", "plan--k7f3", "-plan-k7f3", "plan-k7f3\n"):
            with self.subTest(task=bad), self.assertRaises(common.Invalid):
                common.task_id(bad)
        for bad in ("", "..", "a/b", ".locks", "-x", "a..b", "x.lock", "x.", "a b"):
            with self.subTest(repo=bad), self.assertRaises(common.Invalid):
                common.repo_name(bad)
        self.assertEqual(common.task_id("irrigation-plan-k7f3"), "irrigation-plan-k7f3")

    def test_one_line_fields_cannot_add_lines_to_a_record(self):
        for bad in ("", "  ", "a\nstate: x", "a\rb", "a\u2028b", "a\x00b", "x" * 201):
            with self.subTest(value=bad), self.assertRaises(common.Invalid):
                common.one_line(bad, "title")


class Formats(unittest.TestCase):
    def test_channel_round_trip(self):
        channel = {"name": "Garden", "icon": "sprout", "created": "2026-12-30", "archived": False,
                   "purpose": "Beds.\n\nAnd the controller."}
        text = records.render_channel(channel)
        self.assertTrue(text.startswith("name: Garden\nicon: sprout\ncreated: 2026-12-30\narchived: no\n\n## Purpose\n"))
        self.assertEqual(records.parse_channel(text), channel)
        for broken in ("", "name: x\n", "name: x\narchived: maybe\n## Purpose\n", "archived: no\n## Purpose\n"):
            self.assertIsNone(records.parse_channel(broken))

    def test_summary(self):
        summary = records.parse_summary(
            "state: question\r\nhold: Drip or soaker?\r\n"
            "actions: Drip line => Use the drip line | Soaker \\| hose => Use (the) soaker | bad\r\n"
            "waiting-on:\r\nprs: https://a/pull/1, https://a/pull/2\r\n"
            "repos: garden@task/x-k7f3, shed\r\nupdated: 2026-12-30T14:02:00Z\r\n\r\n"
            "## Goal\r\nWater.\r\n## Now\r\nChoosing.\r\n## For the other tasks\r\nOutlet 2.\r\n"
        )
        self.assertEqual(summary["state"], "question")
        self.assertEqual(summary["hold"], "Drip or soaker?")
        self.assertEqual([a["label"] for a in summary["actions"]], ["Drip line", "Soaker | hose"])
        self.assertIsNone(summary["waitingOn"])
        self.assertEqual(summary["prs"], ["https://a/pull/1", "https://a/pull/2"])
        self.assertEqual(summary["repos"], [{"name": "garden", "branch": "task/x-k7f3"}, {"name": "shed", "branch": None}])
        self.assertEqual((summary["goal"], summary["now"], summary["forOtherTasks"]), ("Water.", "Choosing.", "Outlet 2."))
        for broken in ("", "hello", "state: maybe\n", "## Goal\nstate: working\n"):
            self.assertIsNone(records.parse_summary(broken))

    def test_projects_lines_read_as_the_plugin_reads_them(self):
        parsed = repos.parse_projects(
            "# Projects\n- garden [local-only +yolo] - /srv/garden - Beds - and more\n"
            "- [ ] a backlog item - no\n- web [direct-PR] - git@host:me/web.git\n- two words - no\n"
        )
        self.assertEqual([p["name"] for p in parsed], ["garden", "web"])
        self.assertEqual(
            (parsed[0]["mode"], parsed[0]["yolo"], parsed[0]["location"], parsed[0]["description"]),
            ("local-only", True, "/srv/garden", "Beds - and more"),
        )

    def test_state_rules_apply_in_order(self):
        def state(lifecycle="open", summary=None, error=None, moving_to=None, **facts):
            parsed = records.parse_summary(f"state: {summary}\nwaiting-on: the parts") if summary else None
            return records.derive_state({"lifecycle": lifecycle, "error": error}, parsed, facts, moving_to)

        self.assertEqual(state("done", "question")[0], "done")
        self.assertEqual(state("cancelled", agent="error")[0], "cancelled")
        self.assertEqual(state("moving", "question", moving_to="garden"), ("waiting", "Moving to #garden"))
        self.assertEqual(state("paused", "question")[0], "paused")
        self.assertEqual(state("queued", error="x")[0], "queued")
        self.assertEqual(state("starting", error="no model"), ("needs-you", "no model"))
        for facts in ({"agent": "error"}, {"agent": "gone"}, {"permission": True}):
            self.assertEqual(state(summary="working", **facts)[0], "needs-you")
        self.assertEqual(state(summary="question", agent="running")[0], "needs-you")
        self.assertEqual(state(summary="review", agent="running")[0], "working")
        self.assertEqual(state(summary="waiting", workersRunning=1)[0], "working")
        self.assertEqual(state("starting")[0], "working")
        self.assertEqual(state(summary="review")[0], "to-review")
        self.assertEqual(state(summary="waiting"), ("waiting", "the parts"))
        self.assertEqual(state(summary="failed"), ("waiting", "failed"))
        self.assertEqual(state(summary="working", stalled=True), ("waiting", "stalled"))
        # Only a summary that says working is stalled: what an agent says it waits for outranks the flag.
        self.assertNotEqual(state(summary="waiting", stalled=True), ("waiting", "stalled"))
        self.assertEqual(state(summary="review", stalled=True)[0], "to-review")
        self.assertEqual(state(), ("waiting", "no summary yet"))

    def test_an_unreachable_machine_shows_as_waiting(self):
        def state(summary=None, **facts):
            parsed = records.parse_summary(f"state: {summary}") if summary else None
            return records.derive_state({"lifecycle": "open", "error": None}, parsed, facts)

        for summary in (None, "working", "waiting", "failed"):
            with self.subTest(summary=summary):
                self.assertEqual(state(summary, offline="laptop"), ("waiting", "Waiting: laptop offline"))
        self.assertEqual(state("working", offline="laptop", workersRunning=1)[0], "working")
        self.assertEqual(state("question", offline="laptop")[0], "needs-you")
        self.assertEqual(state("review", offline="laptop")[0], "to-review")
        self.assertEqual(state(offline="nas\nbox")[1], "Waiting: nas box offline")

    def test_runtime_is_validated(self):
        for bad in ("[", "[]", '{"a": 1}', '{"a": {"agnt": "idle"}}', '{"a": {"agent": "busy"}}',
                    '{"a": {"workersRunning": -1}}', '{"a": {"workersRunning": true}}', '{"a": {"stalled": 1}}',
                    '{"a": {"offline": true}}'):
            with self.subTest(runtime=bad), self.assertRaises(common.Invalid):
                records.parse_runtime(bad)


class Writes(Case):
    def test_a_failed_write_leaves_the_old_file_and_no_temporary_one(self):
        path = os.path.join(self.tmp, "record")
        common.write_text(path, "old")
        with mock.patch("os.replace", side_effect=OSError("disk full")), self.assertRaises(OSError):
            common.write_text(path, "new")
        self.assertEqual(self.read(path), "old")
        self.assertEqual([n for n in os.listdir(self.tmp) if n.startswith(common.TEMP_PREFIX)], [])


if __name__ == "__main__":
    unittest.main()
