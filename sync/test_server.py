"""Exercise browser-shaped requests against a real loopback companion.

The handler, engine and both adapters are real. Only external HTTPS and
the five-minute wait are simulated. All fixture data is synthetic.
"""
import base64
from http.client import HTTPConnection
import io
import json
import sys
from threading import Thread
import time
import unittest
from unittest.mock import Mock, call, patch

if __package__:
    from . import github_store, notion, test_notion
    with patch.dict(sys.modules, notion=notion, github_store=github_store):
        from . import engine
        with patch.dict(sys.modules, engine=engine):
            from . import start
else:
    import github_store
    import notion
    import start
    import test_notion


class GitHubAPI:
    """In-memory GitHub contents endpoint, including expected file versions."""
    repo = "learner/practice"
    base = "/repos/" + repo
    file = base + "/contents/progress/v1.json"

    def __init__(self):
        self.raw = None
        self.sha = None
        self.history = []
        self.calls = []
        self.private = True
        self.reject_next = False

    def request(self, method, path, body, headers):
        assert headers["Authorization"] == "Bearer github-test-only"
        self.calls.append((method, path))
        if method == "GET" and path == self.base:
            self.reply = 200, dict(full_name=self.repo, private=self.private, archived=False,
                                   visibility="private" if self.private else "public")
        elif method == "GET" and path == self.file:
            if self.raw is None:
                self.reply = 404, {}
            else:
                self.reply = 200, dict(type="file", path="progress/v1.json", size=len(self.raw),
                                       encoding="base64", sha=self.sha,
                                       content=base64.b64encode(self.raw).decode())
        elif method == "PUT" and path == self.file:
            data = json.loads(body)
            if self.reject_next or data.get("sha") != self.sha:
                self.reject_next = False
                self.reply = 409, {"message": "provider details"}
                return
            status = 201 if self.raw is None else 200
            self.raw = base64.b64decode(data["content"])
            self.history.append(data["message"])
            self.sha = f"{len(self.history):040x}"
            self.reply = status, {"commit": {"sha": f"{100 + len(self.history):040x}"}}
        else:
            raise AssertionError("Unexpected GitHub route")

    def getresponse(self):
        status, payload = self.reply
        response = io.BytesIO(json.dumps(payload).encode())
        response.status = status
        return response

    def close(self):
        pass


class TestCompanionHTTP(unittest.TestCase):
    def setUp(self):
        self.notes = test_notion.FakeAPI()
        self.git = GitHubAPI()
        for module, name, replacement in (
            (notion, "HTTPSConnection", Mock(return_value=self.notes)),
            (github_store, "HTTPSConnection", Mock(return_value=self.git)),
            (notion, "time", Mock(wraps=time, sleep=Mock())),
        ):
            swap = patch.object(module, name, replacement)
            swap.start()
            self.addCleanup(swap.stop)
        self.listen()

    def listen(self):
        source = test_notion.uid(99)
        engine = start.Engine(start.Notion("notion-test-only", source),
                              start.GitHubStore("github-test-only", self.git.repo), source)
        self.server = start.make_server(engine, pages=True, port=0)
        self.assertEqual(self.server.server_address[0], "127.0.0.1")
        self.assertRegex(self.server.pair, r"^[\w-]{43}$")
        thread = Thread(target=self.server.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(thread.join, 2)
        self.addCleanup(self.server.shutdown)

    def request(self, reason="open", changes=(), *, origin=start.PAGES, pair=None,
                preflight=False, status=200):
        headers = {"Origin": origin}
        method = "OPTIONS" if preflight else "POST"
        body = None
        if preflight:
            headers.update({"Access-Control-Request-Method": "POST",
                            "Access-Control-Request-Headers": "authorization,content-type",
                            "Access-Control-Request-Private-Network": "true"})
        else:
            headers["Content-Type"] = "application/json"
            headers["Authorization"] = "Bearer " + (self.server.pair if pair is None else pair)
            body = json.dumps(dict(reason=reason, changes=changes), ensure_ascii=False).encode()
        conn = HTTPConnection(*self.server.server_address, timeout=5)
        try:
            conn.request(method, "/api/sync", body=body, headers=headers)
            response = conn.getresponse()
            raw = response.read()
            self.assertEqual(response.status, status, raw[:150])
            self.assertEqual(response.getheader("Cache-Control"), "no-store")
            self.assertEqual(response.getheader("Vary"), "Origin")
            self.assertEqual(response.getheader("Access-Control-Allow-Origin"),
                             origin if origin in self.server.origins else None)
            for secret in (self.server.pair, "notion-test-only", "github-test-only"):
                self.assertNotIn(secret.encode(), raw)
            if preflight:
                self.assertEqual(raw, b"")
                if status == 204:
                    self.assertIn("POST", response.getheader("Access-Control-Allow-Methods"))
                    allowed = response.getheader("Access-Control-Allow-Headers").lower()
                    self.assertIn("authorization", allowed)
                    self.assertIn("content-type", allowed)
                    self.assertEqual(response.getheader("Access-Control-Allow-Private-Network"), "true")
            return json.loads(raw) if raw else {}
        finally:
            conn.close()

    def test_preflight_pairing_and_restart(self):
        self.request(preflight=True, status=204)
        self.request(preflight=True, origin="https://other.invalid", status=403)
        self.request(origin="https://other.invalid", status=403)
        self.assertIn("error", self.request(pair="a" * 43, status=401))
        self.assertFalse(self.git.calls or self.notes.calls)
        opened = self.request()
        self.assertEqual(len(opened["links"]), 30)
        self.assertEqual(opened["rows"]["01"]["progress"], "Ready")
        self.assertEqual(len(self.git.history), 1)
        old = self.server.pair
        self.server.shutdown()
        self.listen()
        self.assertNotEqual(self.server.pair, old)
        self.request(pair=old, status=401)
        local = f"http://127.0.0.1:{self.server.server_port}"
        reopened = self.request(origin=local)
        self.assertEqual(reopened["rows"], opened["rows"])
        self.assertIsNone(reopened["commit"])

    def test_checkpoint_refresh_and_scheduled_interval(self):
        initial = self.request()
        edits = [
            dict(day="01", key="pythonDone", base=False, value=True),
            dict(day="01", key="coldScore", base=3, value=4),
            dict(day="01", key="pythonCode", base="", value='print("π")'),
        ]
        saved = self.request("checkpoint", edits)
        self.assertNotEqual(initial["commit"], saved["commit"])
        self.assertIn("checkpoint", self.git.history[-1])
        self.assertEqual(len(self.notes.patches), 2)
        self.assertNotIn("pythonCode", str(self.notes.patches))
        self.assertTrue(saved["rows"]["01"]["pythonDone"])
        self.assertEqual(saved["rows"]["01"]["coldScore"], 4)
        self.assertEqual(json.loads(self.git.raw)["rows"], saved["rows"])
        refreshed = self.request("resume")
        self.assertEqual(refreshed["rows"], saved["rows"])
        self.assertIsNone(refreshed["commit"])
        # The browser interval picks up a Notion edit and preserves code drafts.
        self.notes.pages[0]["properties"]["Cold score"]["number"] = 5
        polled = self.request("interval")
        self.assertEqual(polled["rows"]["01"]["coldScore"], 5)
        self.assertEqual(polled["rows"]["01"]["pythonCode"], 'print("π")')
        self.assertIn("interval", self.git.history[-1])
        # The companion refreshes independently while the browser is closed.
        self.notes.pages[1]["properties"]["Progress"]["select"]["name"] = "Done"
        stop = Mock()
        stop.wait.side_effect = [False, True]
        start.background(self.server.engine, stop)
        self.assertEqual(stop.wait.call_args_list, [call(300), call(300)])
        self.assertEqual(json.loads(self.git.raw)["rows"]["02"]["progress"], "Done")
        self.assertEqual(len(self.git.history), 4)
        self.assertIsNone(self.request("interval")["commit"])
        self.assertEqual(len(self.notes.patches), 2)

    def test_private_storage_failure_then_replay_over_http(self):
        self.request()
        edits = [dict(day="04", key="progress", base="Ready", value="In progress"),
                 dict(day="04", key="sqlCode", base="", value="SELECT 1")]
        self.git.private = False
        self.request("checkpoint", edits, status=502)
        self.assertFalse(self.notes.patches)
        self.git.private = True
        self.git.reject_next = True
        error = self.request("retry", edits, status=502)
        self.assertNotIn("provider details", error["error"])
        self.assertEqual(len(self.notes.patches), 1)
        self.assertEqual(len(self.git.history), 1)
        replay = self.request("retry", edits)
        self.assertEqual(replay["conflicts"], [])
        self.assertEqual(replay["rows"]["04"]["sqlCode"], "SELECT 1")
        self.assertEqual(len(self.notes.patches), 1)
        self.assertEqual(len(self.git.history), 2)


if __name__ == "__main__":
    unittest.main()
