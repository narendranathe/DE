"""Offline tests for progress storage. No GitHub account or credentials required."""

import base64
import io
import json
import traceback
import unittest
from unittest.mock import patch

if __package__:
    from . import github_store as gh
else:
    import github_store as gh


REPO = "reader/Study.progress"
BASE = "/repos/" + REPO
FILE = BASE + "/contents/progress/v1.json"
TOKEN = "mocked-credential"
PRIVATE = dict(full_name=REPO, private=True, visibility="private", archived=False)
BLOB = "a" * 40
COMMIT = "b" * 40
SAVED = {"commit": {"sha": COMMIT}, "content": {"sha": BLOB}}


def metadata(raw):
    return dict(type="file", path="progress/v1.json", sha=BLOB, size=len(raw),
                encoding="base64", content=base64.encodebytes(raw).decode("ascii"))


class GitHubStoreTests(unittest.TestCase):
    def setUp(self):
        self.steps = []
        self.calls = []
        connection = patch.object(gh, "HTTPSConnection", autospec=True)
        self.addCleanup(connection.stop)
        self.https = connection.start()
        client = self.https.return_value
        client.request.side_effect = self.record
        client.getresponse.side_effect = self.reply
        self.store = gh.GitHubStore(TOKEN, REPO)

    def record(self, method, url, body, headers):
        self.assertEqual(self.https.call_args.args, ("api.github.com",))
        self.assertEqual(headers["Authorization"], "Bearer " + TOKEN)
        self.calls.append((method, url, json.loads(body) if body else None, headers["Accept"]))

    def reply(self):
        step = self.steps.pop(0)
        if isinstance(step, Exception):
            raise step
        status, body = step
        response = io.BytesIO(body if isinstance(body, bytes) else json.dumps(body).encode())
        response.status = status
        return response

    def test_validation_rejects_injected_urls_paths_and_headers(self):
        for bad in ("", "bad", "x/y/z", "me/..", "me/.", "me/a.git", "me/%2F",
                    "https://github.com/me/r", "me/r?x", "me/r#x", "me/r\n", None):
            with self.subTest(repo=bad), self.assertRaises(gh.GitHubError):
                gh.GitHubStore(TOKEN, bad)
        for token in ("", "a\nb", " bad", None):
            with self.assertRaises(gh.GitHubError):
                gh.GitHubStore(token, REPO)
        self.https.assert_not_called()

    def test_read_then_update_uses_file_sha_and_returns_commit_sha(self):
        source = {"z": True, "text": "café" * 30}
        self.steps = [(200, PRIVATE), (200, metadata(json.dumps(source).encode())),
                      (200, PRIVATE), (200, SAVED)]
        obj, sha = self.store.read()
        self.assertEqual((obj, sha), (source, BLOB))
        obj["text"] = "café"
        self.assertEqual(self.store.save(obj, sha, "sync"), COMMIT)
        self.assertEqual([c[:2] for c in self.calls],
                         [("GET", BASE), ("GET", FILE), ("GET", BASE), ("PUT", FILE)])
        self.assertEqual(self.calls[1][3], "application/vnd.github.object+json")
        body = self.calls[-1][2]
        self.assertEqual(body["sha"], BLOB)
        self.assertEqual(body["message"], "sync")
        self.assertEqual(base64.b64decode(body["content"]), '{"text":"café","z":true}'.encode())
        self.assertNotIn("branch", body)

    def test_first_write_omits_sha_only_for_absent_file(self):
        self.steps = [(200, PRIVATE), (404, {}), (200, PRIVATE), (201, SAVED)]
        self.assertEqual(self.store.read(), (None, None))
        self.assertEqual(self.store.save({}, None, "initial"), COMMIT)
        self.assertNotIn("sha", self.calls[-1][2])

    def test_large_snapshot_uses_pinned_blob_instead_of_download_url(self):
        obj = {"notes": "a" * 1_100_000}
        raw = json.dumps(obj).encode()
        meta = dict(metadata(b""), size=len(raw), encoding="none",
                    download_url="https://example.invalid")
        self.steps = [(200, PRIVATE), (200, meta), (200, raw), (200, PRIVATE), (200, SAVED)]
        self.assertEqual(self.store.read(), (obj, BLOB))
        self.assertEqual(self.calls[-1], ("GET", BASE + "/git/blobs/" + BLOB, None,
                                         "application/vnd.github.raw+json"))
        self.assertEqual(self.store.save(obj, BLOB, "large"), COMMIT)
        self.assertEqual(json.loads(base64.b64decode(self.calls[-1][2]["content"])), obj)

    def test_privacy_and_archival_checked_before_every_read_or_write(self):
        self.steps = [(200, PRIVATE), (404, {})]
        self.store.read()
        for delta in ({"private": False}, {"private": 1}, {"visibility": "internal"},
                      {"archived": True}, {"disabled": True}, {"full_name": "other/reading"}):
            unsafe = {**PRIVATE, **delta}
            for call in (self.store.read, lambda: self.store.save({}, None, "resume")):
                self.steps = [(200, unsafe)]
                with self.subTest(delta=delta), self.assertRaises(gh.GitHubError):
                    call()
                self.assertEqual(self.calls[-1][:2], ("GET", BASE))
        for key in PRIVATE:
            self.steps = [(200, {k: v for k, v in PRIVATE.items() if k != key})]
            with self.assertRaises(gh.GitHubError):
                self.store.read()

    def test_missing_repo_never_provisioned_by_normal_reads_or_writes(self):
        self.steps = [(404, {}), (404, {})]
        with self.assertRaises(gh.GitHubError):
            self.store.read()
        with self.assertRaises(gh.GitHubError):
            self.store.save({}, None, "init")
        self.assertEqual([c[:2] for c in self.calls], [("GET", BASE), ("GET", BASE)])

    def test_conflicts_and_ambiguous_writes_are_never_retried(self):
        for sha, response in ((BLOB, (409, {})), (None, (422, {})), (BLOB, (500, {})),
                              (BLOB, (200, {})), (BLOB, TimeoutError(TOKEN))):
            self.steps = [(200, PRIVATE), response]
            start = len(self.calls)
            with self.assertRaises(gh.GitHubError):
                self.store.save({"value": 5}, sha, "manual")
            self.assertEqual(len(self.calls) - start, 2)
            self.assertEqual(self.calls[-1][:2], ("PUT", FILE))

    def test_reject_malformed_inputs_before_writing(self):
        for snapshot, sha in (({}, ""), ({}, "bad"), ([], None),
                              ({"bad": float("nan")}, None), ({"bad": object()}, None)):
            with self.assertRaises(gh.GitHubError):
                self.store.save(snapshot, sha, "sync")
        self.https.assert_not_called()

    def test_corrupt_files_are_never_treated_as_empty(self):
        for meta in ([], metadata(b"null"), metadata(b"[]"), metadata(b"not json"),
                     metadata(b'{"rows":1,"rows":2}'),
                     metadata(b'{"a":NaN}'), dict(metadata(b"{}"), content="!"),
                     dict(metadata(b"{}"), size=11), dict(metadata(b"{}"), type="dir"),
                     dict(metadata(b"{}"), sha="../../elsewhere")):
            self.steps = [(200, PRIVATE), (200, meta)]
            with self.assertRaises(gh.GitHubError):
                self.store.read()

    def test_missing_or_incomplete_blob_is_a_failure(self):
        meta = dict(metadata(b""), size=1_100_000, encoding="none")
        for step in ((404, {}), (200, b"{}")):
            self.steps = [(200, PRIVATE), (200, meta), step]
            with self.assertRaises(gh.GitHubError):
                self.store.read()

    def test_setup_checks_creation_receipt(self):
        self.steps = [(200, {"login": "reader"}), (404, {}), (201, dict(PRIVATE, private=False))]
        with self.assertRaises(gh.GitHubError):
            gh.ensure_private_repo(TOKEN, REPO)
        self.assertEqual(len(self.calls), 3)

    def test_no_redirects_and_no_credentials_or_response_data_in_traceback(self):
        for response in ((301, TOKEN), (401, TOKEN), (403, TOKEN),
                         (200, TOKEN.encode()), OSError(TOKEN)):
            self.steps = [response]
            try:
                self.store.read()
            except gh.GitHubError:
                self.assertNotIn(TOKEN, traceback.format_exc())
            else:
                self.fail("Expected a sanitized failure")

    def test_setup_verifies_owner_before_private_creation(self):
        self.steps = [(200, {"login": "Reader"}), (404, {}), (201, PRIVATE)]
        self.assertTrue(gh.ensure_private_repo(TOKEN, REPO))
        self.assertEqual([c[:2] for c in self.calls],
                         [("GET", "/user"), ("GET", BASE), ("POST", "/user/repos")])
        self.assertEqual(self.calls[-1][2], {"name": "Study.progress",
                                            "private": True, "auto_init": True})

    def test_setup_never_mutates_an_existing_repository(self):
        self.steps = [(200, {"login": "reader"}), (200, PRIVATE)]
        self.assertFalse(gh.ensure_private_repo(TOKEN, REPO))
        for steps in ([(200, {"login": "another"})],
                      [(200, {"login": "reader"}), (403, {})],
                      [(200, {"login": "reader"}), (200, dict(PRIVATE, private=False))],
                      [(200, {"login": "reader"}), (200, dict(PRIVATE, archived=True))]):
            self.steps = steps
            with self.assertRaises(gh.GitHubError):
                gh.ensure_private_repo(TOKEN, REPO)
        self.assertTrue(all(c[0] == "GET" for c in self.calls))


if __name__ == "__main__":
    unittest.main()
