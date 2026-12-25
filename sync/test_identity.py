"""Offline tests of owner checks, device binding, persistence and revocation."""
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import io
import json
import os
from pathlib import Path
import stat
from tempfile import TemporaryDirectory
import traceback
import unittest
from unittest.mock import patch
from uuid import UUID

if __package__:
    from . import github_store, identity
else:
    import github_store
    import identity


TOKEN = "provider-secret-for-this-test-only"
SOURCE = str(UUID(int=99))
REPO = "student/progress"


class IdentityFixture(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "sessions"
        self.user = {"login": "Student", "id": 101}
        self.info = {"private": True, "visibility": "private", "archived": False,
                     "owner": {"id": 101}}
        conn = patch.object(github_store, "HTTPSConnection", autospec=True)
        self.https = conn.start()
        self.addCleanup(conn.stop)
        self.https.return_value.getresponse.side_effect = self.response

    def response(self):
        method, path = self.https.return_value.request.call_args.args
        headers = self.https.return_value.request.call_args.kwargs["headers"]
        self.assertEqual(headers["Authorization"], "Bearer " + TOKEN)
        self.assertEqual(method, "GET")
        if path == "/user":
            data = self.user
        else:
            self.assertTrue(path.startswith("/repos/"))
            data = {"full_name": path.removeprefix("/repos/"), **self.info}
        res = io.BytesIO(json.dumps(data).encode())
        res.status = 200
        return res

    def make(self, remember=False, repo=REPO, source=SOURCE):
        return identity.Identity(TOKEN, repo, source, remember=remember, root=self.root)


class IdentityTests(IdentityFixture):
    def test_verify_owner_then_discard_credential(self):
        owner = self.make()
        self.assertEqual(owner.login, "Student")
        self.assertRegex(owner.account_id, r"^101-[0-9a-f]{64}$")
        self.assertNotIn(SOURCE, owner.account_id)
        self.assertNotIn(TOKEN, repr(vars(owner)))
        self.assertEqual([c.args for c in self.https.return_value.request.call_args_list],
                         [("GET", "/user"), ("GET", "/repos/" + REPO)])
        self.assertTrue(all(c.args == ("api.github.com",) for c in self.https.call_args_list))
        device = owner.issue()
        self.assertRegex(device, r"^[a-zA-Z0-9_-]{43}$")
        self.assertNotIn(device, repr(vars(owner)))
        self.assertTrue(owner.valid(device))
        owner.revoke(device)
        self.assertFalse(owner.valid(device))
        self.assertEqual(self.https.call_count, 2)

    def test_reject_wrong_account_or_unsafe_repo(self):
        for values in ({"login": "other"}, {"id": False}, {"id": 0}, {"id": None}):
            with patch.dict(self.user, values), self.assertRaises(identity.IdentityError):
                self.make()
        for values in ({"owner": {"id": 201}}, {"owner": None}, {"private": False},
                       {"archived": True}, {"full_name": "student/wrong"}):
            with patch.dict(self.info, values), self.assertRaises(github_store.GitHubError):
                self.make()
        with self.assertRaises(identity.IdentityError):
            self.make(source="bad")
        self.assertFalse(self.root.exists())

    def test_login_failure_sanitizes_provider_details(self):
        self.https.return_value.getresponse.side_effect = OSError(TOKEN)
        try:
            self.make()
        except github_store.GitHubError:
            self.assertNotIn(TOKEN, traceback.format_exc())
        else:
            self.fail("Expected GitHub verification to fail")

    def test_memory_only_isolated_and_idempotent(self):
        a, b = self.make(), self.make()
        first, second = a.issue(), a.issue()
        self.assertNotEqual(first, second)
        self.assertFalse(b.valid(first))
        for invalid in (None, "", first + "=", first[:-1], "π" * 43, b"abc", []):
            self.assertFalse(a.valid(invalid))
            a.revoke(invalid)
        a.revoke(first)
        a.revoke(first)
        self.assertFalse(a.valid(first))
        self.assertTrue(a.valid(second))
        a.revoke_all()
        self.assertFalse(a.valid(second))
        self.assertFalse(self.root.exists())


@unittest.skipUnless(os.name == "posix", "POSIX modes required for persistent devices")
class RememberedTests(IdentityFixture):
    def test_forget_is_scoped_and_needs_no_provider_access(self):
        owner = self.make(True)
        another = self.make(True, repo="student/other")
        first, second = owner.issue(), another.issue()
        self.https.reset_mock()
        identity.Identity.forget(REPO.upper(), SOURCE, root=self.root)
        self.assertFalse(owner.valid(first))
        self.assertTrue(another.valid(second))
        self.https.assert_not_called()

    def data_file(self):
        files = list(self.root.glob("*.json"))
        self.assertEqual(len(files), 1)
        return files[0]

    def test_digest_only_with_private_modes(self):
        a = self.make(True)
        token = a.issue()
        file = self.data_file()
        self.assertEqual(stat.S_IMODE(self.root.stat().st_mode), 0o700)
        for f in self.root.iterdir():
            self.assertEqual(stat.S_IMODE(f.stat().st_mode), 0o600)
            for secret in (TOKEN, SOURCE, token, REPO):
                self.assertNotIn(secret, f.read_text() + f.name)
        self.assertEqual(json.loads(file.read_text()), [sha256(token.encode()).hexdigest()])
        self.assertFalse(self.make().valid(token))
        self.assertTrue(self.make(True).valid(token))

    def test_restarting_and_logging_out_one_or_all_devices(self):
        a = self.make(True)
        t = a.issue()
        b = self.make(True, repo=REPO.upper(), source="collection://" + SOURCE.replace("-", ""))
        self.assertEqual(a.account_id, b.account_id)
        self.assertTrue(b.valid(t))
        u, v = b.issue(), a.issue()
        b.revoke(t)
        self.assertFalse(a.valid(t))
        self.assertTrue(a.valid(u))
        self.assertTrue(b.valid(v))
        a.revoke_all()
        for token in (t, u, v):
            self.assertFalse(b.valid(token))
            self.assertFalse(self.make(True).valid(token))

    def test_scoped_to_numeric_owner_repository_and_source(self):
        a = self.make(True)
        t = a.issue()
        others = [self.make(True, repo="student/another"),
                  self.make(True, source=str(UUID(int=100)))]
        self.user["id"] = self.info["owner"]["id"] = 500
        others.append(self.make(True))
        for other in others:
            self.assertNotEqual(other.account_id, a.account_id)
            self.assertFalse(other.valid(t))
            self.assertFalse(a.valid(other.issue()))
            other.revoke_all()
            self.assertTrue(a.valid(t))

    def test_interrupted_replace_does_not_lose_other_devices(self):
        a = self.make(True)
        t = a.issue()
        file = self.data_file()
        before = file.read_bytes()
        files = set(self.root.iterdir())
        with patch.object(identity.os, "replace", side_effect=OSError("disk error")):
            with self.assertRaises(identity.IdentityError):
                a.issue()
            with self.assertRaises(identity.IdentityError):
                a.revoke(t)
        self.assertEqual(file.read_bytes(), before)
        self.assertEqual(set(self.root.iterdir()), files)
        self.assertTrue(self.make(True).valid(t))

    def test_reject_corrupt_or_exposed_files_and_symlinks(self):
        a = self.make(True)
        t = a.issue()
        file = self.data_file()
        file.chmod(0o644)
        self.assertFalse(a.valid(t))
        with self.assertRaises(identity.IdentityError):
            a.issue()
        file.chmod(0o600)
        for bad in ("[]x", "{}", '["wrong"]'):
            file.write_text(bad)
            with self.assertRaises(identity.IdentityError):
                self.make(True)
        target = self.root.parent / "target"
        target.write_text("unchanged")
        file.unlink()
        file.symlink_to(target)
        with self.assertRaises(identity.IdentityError):
            a.issue()
        self.assertEqual(target.read_text(), "unchanged")

    def test_refuse_unsafe_root_before_modifying_contents(self):
        directory = self.root.parent / "other"
        directory.mkdir(mode=0o700)
        self.root.symlink_to(directory, target_is_directory=True)
        with self.assertRaises(identity.IdentityError):
            self.make(True)
        self.assertEqual(list(directory.iterdir()), [])
        self.root.unlink()
        self.root.mkdir()
        self.root.chmod(0o755)
        with self.assertRaises(identity.IdentityError):
            self.make(True)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_parallel_companions_preserve_all_devices_and_revocations(self):
        a, b = self.make(True), self.make(True)
        with ThreadPoolExecutor(max_workers=4) as pool:
            devices = list(pool.map(lambda owner: owner.issue(), [a, b] * 5))
            self.assertTrue(all(a.valid(t) for t in devices))
            list(pool.map(b.revoke, devices[::2]))
        self.assertEqual([a.valid(t) for t in devices], [False, True] * 5)


if __name__ == "__main__":
    unittest.main()
