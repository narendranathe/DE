"""Offline integration tests. Only the loopback listener opens a socket."""
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from http.client import HTTPConnection
import json
import os
import sys
import threading
import unittest
from unittest.mock import Mock, call, patch
from urllib.parse import urlsplit
from uuid import UUID

if __package__:
    # Also exercise the CLI modules from "python -m unittest sync.test_engine".
    from . import github_store, notion
    with patch.dict(sys.modules, notion=notion, github_store=github_store):
        from . import engine
        with patch.dict(sys.modules, engine=engine):
            from . import start
else:
    import engine
    import start


SOURCE = str(UUID(int=1))
TRACKER = json.dumps({"checks": {"day1": 1}})
PLAYGROUND = json.dumps({"code": {"py": "print(1)", "sql": "SELECT 1"}})


def edit(day, key, base, value):
    return dict(day=day, key=key, base=base, value=value)


def batch(*edits, reason="manual"):
    return dict(changes=list(edits), reason=reason)


class Fixture(unittest.TestCase):
    def setUp(self):
        day = dict(progress="Ready", coldScore=None, mockScore=None, miss="", retry=None,
                   planned="2027-01-01", sqlDone=False, pythonDone=False,
                   designDone=False, projectDone=False)
        self.days = {d: day.copy() for d in engine.DAYS}
        self.saved = self.sha = None
        self.revision = 0
        self.notes = Mock(spec=start.Notion)
        self.notes.links = {d: f"https://example.invalid/lesson/{d}" for d in self.days}
        self.notes.read.side_effect = lambda: deepcopy(self.days)
        self.notes.write.side_effect = self.apply
        self.github = Mock(spec=start.GitHubStore)
        self.github.read.side_effect = lambda: (deepcopy(self.saved), self.sha)
        self.github.save.side_effect = self.save
        self.engine = engine.Engine(self.notes, self.github, SOURCE)

    def apply(self, changes):
        for day, fields in changes.items():
            self.days[day].update(fields)

    def save(self, snapshot, sha, reason):
        self.assertEqual(sha, self.sha)
        self.revision += 1
        self.saved = deepcopy(snapshot)
        self.sha = f"{self.revision:040x}"
        return f"{self.revision + 100:040x}"


class TestEngine(Fixture):
    def test_initial_snapshot_and_no_op(self):
        first = self.engine.sync(batch(reason="open"))
        self.assertEqual(set(first["rows"]), set(engine.DAYS) | {"classic", "resume"})
        self.assertEqual(first["rows"]["classic"], {"tracker": None, "playground": None})
        self.assertEqual(first["rows"]["resume"], {"location": None})
        self.assertEqual(first["rows"]["01"]["sqlCode"], "")
        self.assertEqual(first["links"], self.notes.links)
        self.assertEqual(self.saved, {"version": 1, "source": SOURCE, "rows": first["rows"]})
        self.assertTrue(first["commit"])
        self.assertIsNone(self.engine.sync(batch(reason="interval"))["commit"])
        self.assertEqual(self.github.save.call_count, 1)
        self.notes.write.assert_not_called()

    def test_older_snapshot_defaults_to_no_location_without_an_upgrade_commit(self):
        self.engine.sync(batch(edit("04", "sqlCode", "", "SELECT 4")))
        del self.saved["rows"]["resume"]
        self.github.save.reset_mock()
        for reason in ("open", "interval", "resume"):
            result = self.engine.sync(batch(reason=reason))
            self.assertEqual(result["rows"]["resume"], {"location": None})
            self.assertEqual(result["rows"]["04"]["sqlCode"], "SELECT 4")
            self.assertIsNone(result["commit"])
        self.github.save.assert_not_called()
        self.assertNotIn("resume", self.saved["rows"])
        self.engine.sync(batch(edit("resume", "location", None, "04:1")))
        self.assertEqual(self.saved["rows"]["resume"], {"location": "04:1"})
        self.assertEqual(self.github.save.call_count, 1)
        self.notes.write.assert_not_called()

    def test_resume_follows_last_navigation_across_devices_and_ignores_replay(self):
        self.engine.sync(batch(edit("resume", "location", None, "01:0")))
        other = engine.Engine(self.notes, self.github, SOURCE)
        self.assertEqual(other.sync(batch(reason="open"))["rows"]["resume"]["location"], "01:0")
        move = edit("resume", "location", None, "30:5")
        latest = other.sync(batch(move))
        self.assertEqual(latest["conflicts"], [])
        self.assertEqual(latest["rows"]["resume"], {"location": "30:5"})
        self.assertIsNone(self.engine.sync(batch(move, reason="retry"))["commit"])
        self.assertEqual(self.revision, 2)
        self.assertEqual(self.engine.sync(batch(reason="resume"))["rows"]["resume"]["location"], "30:5")
        self.engine.sync(batch(edit("resume", "location", "30:5", None)))
        self.assertEqual(self.saved["rows"]["resume"], {"location": None})
        self.notes.write.assert_not_called()

    def test_invalid_resume_edits_fail_before_io(self):
        for bad in ("", "1:0", "00:0", "31:0", "04:6", "30:05", "01:-1", "01:0\n", 1, False, [], {}):
            for base, value in [(bad, None), (None, bad)]:
                with self.subTest(base=base, value=value), self.assertRaises(ValueError):
                    self.engine.sync(batch(edit("resume", "location", base, value)))
        for day, key in [("resume", "sqlDone"), ("01", "location"), ("classic", "location")]:
            with self.subTest(day=day, key=key), self.assertRaises(ValueError):
                self.engine.sync(batch(edit(day, key, None, "01:0")))
        self.assertFalse(self.github.mock_calls)
        self.assertFalse(self.notes.mock_calls)

    def test_invalid_resume_snapshot_never_overwritten(self):
        self.engine.sync(batch())
        self.notes.read.reset_mock()
        for row in (None, {}, {"location": "01:9"}, {"location": None, "extra": None}):
            self.saved["rows"]["resume"] = row
            with self.subTest(row=row), self.assertRaises((ValueError, RuntimeError)):
                self.engine.sync(batch(edit("01", "sqlDone", False, True)))
        self.notes.read.assert_not_called()
        self.notes.write.assert_not_called()
        self.assertEqual(self.revision, 1)

    def test_one_batch_and_restore_after_restart(self):
        shared = {"01": {"progress": "In progress", "miss": "left join", "coldScore": 2,
                         "retry": "2027-01-02", "planned": None, "sqlDone": True},
                  "30": {"mockScore": 12, "designDone": True, "projectDone": True, "pythonDone": True}}
        extra = {"sqlCode": "SELECT 1", "pythonCode": "print(1)", "designNotes": "key",
                 "projectNotes": "rollback", "recallNotes": "why?"}
        edits = [edit(d, k, self.days[d][k], v) for d, row in shared.items() for k, v in row.items()]
        edits += [edit("01", k, "", v) for k, v in extra.items()]
        edits += [edit("resume", "location", None, "04:1"),
                  edit("classic", "tracker", None, TRACKER),
                  edit("classic", "playground", None, PLAYGROUND)]
        saved = self.engine.sync(batch(*edits, reason="checkpoint"))
        self.notes.write.assert_called_once_with(shared)
        self.assertEqual(self.github.save.call_count, 1)
        self.assertFalse(saved["conflicts"])
        self.assertEqual(saved["rows"]["01"], {**self.days["01"], **extra})
        # A change from Notion must supersede the stale shared value, while
        # GitHub-only drafts and the classic export survive a new process.
        self.days["01"]["miss"] = "fixed"
        restart = engine.Engine(self.notes, self.github, SOURCE)
        restored = restart.sync(batch(reason="resume"))
        self.assertEqual(restored["rows"]["01"], {**self.days["01"], **extra})
        self.assertEqual(restored["rows"]["classic"], {"tracker": TRACKER, "playground": PLAYGROUND})
        self.assertEqual(restored["rows"]["resume"], {"location": "04:1"})
        self.assertEqual(self.saved["rows"], restored["rows"])
        self.assertEqual(self.revision, 2)
        self.assertEqual(self.notes.write.call_count, 1)

    def test_conflict_keeps_the_whole_batch_pending(self):
        self.engine.sync(batch(edit("01", "sqlCode", "", "other draft"),
                               edit("resume", "location", None, "01:1")))
        self.days["02"]["coldScore"] = 3
        self.github.save.reset_mock()
        result = self.engine.sync(batch(edit("30", "pythonDone", False, True),
                                        edit("resume", "location", None, "30:2"),
                                        edit("01", "sqlCode", "", "my draft"),
                                        edit("02", "coldScore", None, 4)))
        self.assertCountEqual(result["conflicts"], [["01", "sqlCode"], ["02", "coldScore"]])
        self.assertIsNone(result["commit"])
        self.assertFalse(result["rows"]["30"]["pythonDone"])
        self.assertEqual(result["rows"]["resume"], {"location": "01:1"})
        self.assertEqual(result["rows"]["01"]["sqlCode"], "other draft")
        self.assertEqual(result["rows"]["02"]["coldScore"], 3)
        self.notes.write.assert_not_called()
        self.github.save.assert_not_called()

    def test_partial_notion_failure_retries_only_missing_fields(self):
        def partial(changes):
            self.days["01"].update(changes["01"])
            raise start.NotionError("Interrupted")

        payload = batch(edit("01", "sqlDone", False, True), edit("02", "miss", "", "retry"))
        self.notes.write.side_effect = partial
        with self.assertRaises(start.NotionError):
            self.engine.sync(payload)
        self.github.save.assert_not_called()
        self.notes.write.side_effect = self.apply
        self.engine.sync(payload)
        self.assertEqual(self.notes.write.call_args_list, [
            call({"01": {"sqlDone": True}, "02": {"miss": "retry"}}), call({"02": {"miss": "retry"}})])
        self.assertTrue(self.saved["rows"]["01"]["sqlDone"])
        self.assertEqual(self.saved["rows"]["02"]["miss"], "retry")

    def test_retry_when_github_fails_before_save(self):
        payload = batch(edit("10", "progress", "Ready", "Done"), edit("10", "sqlCode", "", "SELECT 1"))
        self.github.save.side_effect = start.GitHubError("Interrupted")
        with self.assertRaises(start.GitHubError):
            self.engine.sync(payload)
        self.github.save.side_effect = self.save
        result = self.engine.sync({**payload, "reason": "retry"})
        self.assertEqual(self.revision, 1)
        self.assertEqual(result["rows"]["10"]["sqlCode"], "SELECT 1")
        self.notes.write.assert_called_once_with({"10": {"progress": "Done"}})

    def test_retry_when_github_saved_but_response_was_lost(self):
        def save_and_disconnect(*args):
            self.save(*args)
            raise start.GitHubError("Lost response")

        payload = batch(edit("07", "mockScore", None, 10), edit("07", "recallNotes", "", "practice"))
        self.github.save.side_effect = save_and_disconnect
        with self.assertRaises(start.GitHubError):
            self.engine.sync(payload)
        replay = self.engine.sync({**payload, "reason": "retry"})
        self.assertIsNone(replay["commit"])
        self.assertFalse(replay["conflicts"])
        self.assertEqual(self.github.save.call_count, 1)
        self.assertEqual(self.notes.write.call_count, 1)

    def test_concurrent_retries_collapse_to_one_save(self):
        payload = batch(edit("04", "projectDone", False, True))
        with ThreadPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(self.engine.sync, [payload] * 8))
        self.assertEqual(sum(bool(r["commit"]) for r in results), 1)
        self.assertEqual(self.notes.write.call_count, 1)
        self.assertEqual(self.github.save.call_count, 1)

    def test_invalid_or_incomplete_backups_never_overwritten(self):
        self.engine.sync(batch())
        self.github.save.reset_mock()
        self.notes.read.reset_mock()
        original = self.saved
        for change in ({"source": "other"}, {"version": 2}, {"rows": {}},
                       {"rows": {**original["rows"], "30": {"progress": "Ready"}}}):
            with self.subTest(key=list(change)), self.assertRaises(RuntimeError):
                self.saved = {**original, **change}
                self.engine.sync(batch(edit("01", "coldScore", None, 3)))
        self.notes.read.assert_not_called()
        self.notes.write.assert_not_called()
        self.github.save.assert_not_called()

    def test_malformed_payloads_fail_before_io(self):
        good = edit("01", "coldScore", None, 3)
        invalid = [None, {}, batch(reason="unknown"), {"reason": "open", "changes": {}},
                   batch(good, good), batch(*([good]*501)), batch({**good, "unexpected": 1}),
                   batch({"key": "progress"}), batch({**good, "day": "31"}),
                   batch({**good, "base": True}), batch({**good, "value": 0}),
                   batch(edit("01", "sqlDone", False, 1)), batch(edit("01", "retry", None, "2027-02-29")),
                   batch(edit("01", "sqlCode", "", "x" * 100001)), batch(edit("01", "secret", "", "")),
                   batch(edit("classic", "tracker", None, PLAYGROUND)),
                   batch(edit("classic", "playground", None, "{broken"))]
        for i, data in enumerate(invalid):
            with self.subTest(case=i), self.assertRaises(ValueError):
                self.engine.sync(data)
        self.assertFalse(self.github.mock_calls)
        self.assertFalse(self.notes.mock_calls)

    def test_reject_malformed_classic_values_on_both_sides_of_edit(self):
        for key, data in [
            ("tracker", {"checks": None}), ("tracker", {"checks": []}),
            ("playground", {"code": 42}), ("playground", {"code": "print(1)"}),
            ("playground", {"code": {"py": [], "sql": ""}}),
            ("playground", {"code": {"py": "", "sql": False}}),
        ]:
            bad = json.dumps(data)
            for base, value in [(bad, None), (None, bad)]:
                with self.subTest(key=key, base=base, value=value), self.assertRaises(ValueError):
                    self.engine.sync(batch(edit("classic", key, base, value)))
        self.assertFalse(self.github.mock_calls)
        self.assertFalse(self.notes.mock_calls)

    def test_invalid_classic_backup_cannot_be_restored_or_overwritten(self):
        self.engine.sync(batch(edit("classic", "playground", None, PLAYGROUND)))
        self.saved["rows"]["classic"]["playground"] = json.dumps({"code": {"sql": None}})
        self.notes.read.reset_mock()
        with self.assertRaises((ValueError, RuntimeError)):
            self.engine.sync(batch(edit("03", "sqlDone", False, True)))
        self.notes.read.assert_not_called()
        self.notes.write.assert_not_called()
        self.assertEqual(self.revision, 1)


class TestLocalService(Fixture):
    def test_background_refresh_continues_after_provider_error(self):
        stop = Mock()
        stop.wait.side_effect = [False, False, True]
        self.github.read.side_effect = [start.GitHubError("private failure"), (None, None)]
        with patch("builtins.print") as output:
            start.background(self.engine, stop)
        self.assertEqual(stop.wait.call_args_list, [call(300)] * 3)
        self.assertNotIn("private failure", str(output.call_args_list))
        self.assertEqual(self.revision, 1)
        self.assertIn("interval", self.github.save.call_args.args[2])

    def listen(self, pages=False):
        self.server = start.make_server(self.engine, pages=pages, port=0)
        self.assertEqual(self.server.server_address[0], "127.0.0.1")
        self.origin = f"http://127.0.0.1:{self.server.server_port}"
        thread = threading.Thread(target=self.server.serve_forever, args=(0.02,), daemon=True)
        thread.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(thread.join, 2)
        self.addCleanup(self.server.shutdown)

    def send(self, method="POST", path="/api/sync", body=None, **overrides):
        conn = HTTPConnection("127.0.0.1", self.server.server_port, timeout=4)
        headers = {"Origin": self.origin, "Authorization": "Bearer " + self.server.pair,
                   "Content-Type": "application/json", **overrides}
        headers = {k: v for k, v in headers.items() if v is not None}
        if method == "POST" and body is None:
            body = json.dumps(batch())
        try:
            conn.request(method, path, body=body, headers=headers)
            response = conn.getresponse()
            data = response.read()
            self.assertNotIn(self.server.pair.encode(), data)
            return response.status, response.headers, data
        finally:
            conn.close()

    def test_pair_link_is_fragment_only_and_restores_private_links(self):
        self.listen(pages=True)
        env = {"DE_NOTION_SOURCE": SOURCE, "DE_GITHUB_TOKEN": "fake-github",
               "DE_NOTION_TOKEN": "fake-notion", "DE_PROGRESS_REPO": "demo/example"}
        # main() builds the URL. Use the same temporary server without
        # entering its serve loop a second time or starting the refresh job.
        stub = Mock(pair=self.server.pair)
        with (patch.dict(os.environ, env), patch.object(sys, "argv", ["start.py", "--pages"]),
              patch.object(start, "GitHubStore", return_value=self.github),
              patch.object(start, "Identity", return_value=Mock(login="demo")),
              patch.object(start, "Notion", return_value=self.notes),
              patch.object(start, "make_server", return_value=stub),
              patch.object(start, "background", return_value=None),
              patch.object(start.webbrowser, "open", return_value=True) as browser,
              patch("builtins.print")):
            start.main()
        link = urlsplit(browser.call_args.args[0])
        self.assertEqual(f"{link.scheme}://{link.netloc}", start.PAGES)
        self.assertEqual((link.path, link.query, link.fragment), ("/DE/sprint/", "", "pair=" + stub.pair))
        status, headers, body = self.send(Origin=start.PAGES)
        self.assertEqual(status, 200)
        self.assertEqual(headers["Access-Control-Allow-Origin"], start.PAGES)
        self.assertEqual(json.loads(body)["links"], self.notes.links)
        self.assertEqual(self.revision, 1)

    def test_origin_host_and_bearer_boundary(self):
        self.listen()
        status, headers, _ = self.send("GET", "/", Origin=None, Authorization=None)
        self.assertEqual(status, 200)
        self.assertEqual(headers["Referrer-Policy"], "no-referrer")
        status, headers, _ = self.send("OPTIONS", Authorization=None)
        self.assertEqual(status, 204)
        self.assertEqual(headers["Access-Control-Allow-Origin"], self.origin)
        self.assertIn("Authorization", headers["Access-Control-Allow-Headers"])
        for origin in (None, "null", "https://example.invalid", start.PAGES):
            for method in ("OPTIONS", "POST"):
                status, headers, _ = self.send(method, Origin=origin)
                self.assertEqual(status, 403)
                self.assertIsNone(headers.get("Access-Control-Allow-Origin"))
        self.assertEqual(self.send(Host="example.invalid")[0], 403)
        self.assertEqual(self.send("GET", "/", Host="example.invalid")[0], 403)
        self.assertEqual(self.send(path="/api/other")[0], 403)
        for token in (None, "Bearer wrong", self.server.pair):
            self.assertEqual(self.send(Authorization=token)[0], 401)
        self.github.read.assert_not_called()
        self.notes.read.assert_not_called()

    def test_save_restore_and_conflicting_http_edit(self):
        self.listen()
        payload = batch(edit("03", "coldScore", None, 4), edit("03", "designNotes", "", "grain"))
        status, headers, body = self.send(body=json.dumps(payload))
        self.assertEqual(status, 200)
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertEqual(headers["Content-Type"], "application/json")
        self.assertTrue(json.loads(body)["commit"])
        restored = json.loads(self.send()[2])
        self.assertEqual(restored["rows"]["03"]["designNotes"], "grain")
        self.assertIsNone(restored["commit"])
        self.days["03"]["coldScore"] = 5
        conflict = json.loads(self.send(body=json.dumps(payload))[2])
        self.assertEqual(conflict["conflicts"], [["03", "coldScore"]])
        self.assertEqual(self.revision, 1)

    def test_bad_requests_and_upstream_errors(self):
        self.listen()
        self.assertEqual(self.send(**{"Content-Type": "text/plain"})[0], 415)
        self.assertEqual(self.send(body="{")[0], 400)
        self.assertEqual(self.send(body="{}")[0], 400)
        with patch.object(start, "MAX_BYTES", 2):
            self.assertEqual(self.send(body="123")[0], 413)
        self.github.read.assert_not_called()
        self.github.read.side_effect = start.GitHubError("Provider unavailable")
        self.assertEqual(self.send()[0], 502)
        self.github.read.side_effect = RuntimeError("private exception details")
        status, _, body = self.send()
        self.assertEqual(status, 503)
        self.assertNotIn(b"private exception details", body)
        self.notes.write.assert_not_called()


if __name__ == "__main__":
    unittest.main()
