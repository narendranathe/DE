"""In-memory tests. No system framework, real keychain or provider is contacted."""
import ctypes
from contextlib import redirect_stderr, redirect_stdout
import io
import json
import traceback
import unittest
from unittest.mock import Mock, patch
from uuid import UUID

if __package__:
    from . import vault
else:
    import vault


REPO = "reader/Example"
SOURCE = str(UUID(int=11))
PAIR = ("synthetic-github", "synthetic-notion")


class FakeFrameworks:
    """Represent owned CoreFoundation values by opaque handles and copy on insert."""

    def __init__(self):
        self.cf, self.sec = Mock(), Mock()
        self.refs = {}
        self.next_ref = 100
        self.store = {}
        self.cf.CFStringCreateWithCString.side_effect = lambda _, s, encoding: self.own(s)
        self.cf.CFDictionaryCreateMutable.side_effect = lambda *args: self.own({})
        self.cf.CFDictionarySetValue.side_effect = self.set_field
        self.cf.CFDataCreate.side_effect = lambda _, data, size: self.own(data[:size])
        self.cf.CFGetTypeID.return_value = self.cf.CFDataGetTypeID.return_value = 4
        self.cf.CFDataGetLength.side_effect = lambda ref: len(self.refs[ref])
        self.cf.CFDataGetBytePtr.side_effect = self.data_ptr
        self.cf.CFRelease.side_effect = self.refs.pop
        self.sec.SecItemCopyMatching.side_effect = self.load
        self.sec.SecItemAdd.side_effect = self.add
        self.sec.SecItemUpdate.side_effect = self.update
        self.sec.SecItemDelete.side_effect = self.clear

    def own(self, value):
        self.next_ref += 1
        self.refs[self.next_ref] = value
        return self.next_ref

    def set_field(self, ref, key, value):
        self.refs[ref][key] = self.refs.get(value, value)

    def data_ptr(self, ref):
        self.buffer = ctypes.create_string_buffer(self.refs[ref])
        return ctypes.addressof(self.buffer)

    def identity(self, ref, *extra):
        fields = self.refs[ref]
        expected = {"kSecClass", "kSecAttrAccount", "kSecAttrService", *extra}
        if set(fields) != expected or fields["kSecClass"] != "kSecClassGenericPassword":
            raise AssertionError("Wrong item scope")
        return fields["kSecAttrService"], fields["kSecAttrAccount"]

    def load(self, ref, out):
        key = self.identity(ref, "kSecReturnData", "kSecMatchLimit")
        if (self.refs[ref]["kSecReturnData"] != "kCFBooleanTrue"
                or self.refs[ref]["kSecMatchLimit"] != "kSecMatchLimitOne"):
            raise AssertionError("Unexpected result type")
        if key not in self.store:
            return -25300
        ctypes.cast(out, ctypes.POINTER(ctypes.c_void_p))[0] = self.own(self.store[key])
        return 0

    def add(self, ref, _):
        key = self.identity(ref, "kSecValueData")
        if key in self.store:
            return -25299
        self.store[key] = self.refs[ref]["kSecValueData"]
        return 0

    def update(self, ref, changes):
        key = self.identity(ref)
        if set(self.refs[changes]) != {"kSecValueData"}:
            raise AssertionError("Unexpected update")
        self.store[key] = self.refs[changes]["kSecValueData"]
        return 0

    def clear(self, ref):
        return 0 if self.store.pop(self.identity(ref), None) is not None else -25300


class TestVault(unittest.TestCase):
    def setUp(self):
        self.fake = FakeFrameworks()
        libs = {"/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation": self.fake.cf,
                "/System/Library/Frameworks/Security.framework/Security": self.fake.sec}
        self.loader = Mock(side_effect=libs.__getitem__)
        for p in (patch.object(vault.c, "CDLL", self.loader),
                  patch.object(vault, "_constant", side_effect=lambda lib, name: name),
                  patch.object(vault.sys, "platform", "darwin")):
            p.start()
            self.addCleanup(p.stop)

    def tearDown(self):
        self.assertEqual(len(self.fake.refs), 0, "CoreFoundation ownership leak")

    def test_no_storage_without_explicit_save(self):
        client = vault.Vault(REPO, SOURCE)
        self.assertTrue(client.available)
        self.assertFalse(self.fake.sec.mock_calls)
        self.assertIsNone(client.load())
        self.fake.sec.SecItemAdd.assert_not_called()
        self.fake.sec.SecItemUpdate.assert_not_called()
        self.fake.sec.SecItemDelete.assert_not_called()

    def test_pair_round_trip_replace_and_clear(self):
        client = vault.Vault(REPO, SOURCE)
        client.save(*PAIR)
        self.assertEqual(client.load(), PAIR)
        self.assertEqual(len(self.fake.store), 1)
        key = next(iter(self.fake.store))
        for value in (REPO, SOURCE, *PAIR):
            self.assertNotIn(value, str(key))
            self.assertNotIn(value, str(vars(client)))
        rotated = ("new-github", "new-notion")
        client.save(*rotated)
        self.assertEqual(client.load(), rotated)
        self.fake.sec.SecItemUpdate.assert_called_once()
        self.fake.sec.SecItemDelete.assert_not_called()
        client.clear()
        client.clear()
        self.assertIsNone(client.load())
        self.assertFalse(self.fake.store)

    def test_scoped_to_one_repo_and_notebook(self):
        client = vault.Vault(REPO, SOURCE)
        alias = vault.Vault(REPO.lower(), "collection://" + SOURCE.replace("-", ""))
        other_repo = vault.Vault("reader/different", SOURCE)
        other_source = vault.Vault(REPO, str(UUID(int=12)))
        client.save(*PAIR)
        self.assertEqual(alias.load(), PAIR)
        for other in (other_repo, other_source):
            self.assertIsNone(other.load())
            other.save("gh", "notion")
        alias.clear()
        self.assertIsNone(client.load())
        self.assertEqual(other_repo.load(), ("gh", "notion"))
        self.assertEqual(other_source.load(), ("gh", "notion"))

    def test_unsupported_platform_never_loads_frameworks(self):
        with patch.object(vault.sys, "platform", "linux"):
            client = vault.Vault(REPO, SOURCE)
        self.loader.assert_not_called()
        self.assertFalse(client.available)
        self.assertIsNone(client.load())
        with self.assertRaises(vault.VaultError):
            client.save(*PAIR)
        with self.assertRaises(vault.VaultError):
            client.clear()

    def test_unavailable_framework_has_no_fallback_storage(self):
        self.loader.side_effect = OSError("not installed")
        client = vault.Vault(REPO, SOURCE)
        self.assertFalse(client.available)
        self.assertIsNone(client.load())
        with self.assertRaises(vault.VaultError):
            client.save(*PAIR)
        self.assertFalse(self.fake.store)

    def test_invalid_input_fails_before_writing(self):
        client = vault.Vault(REPO, SOURCE)
        for token in (None, "", 1, "a\nb", " a", "x\0y", "a" * 65536):
            with self.assertRaises(vault.VaultError):
                client.save(token, PAIR[1])
            with self.assertRaises(vault.VaultError):
                client.save(PAIR[0], token)
        self.assertFalse(self.fake.sec.mock_calls)

    def test_cancellation_and_permission_failures_do_not_recreate(self):
        client = vault.Vault(REPO, SOURCE)
        client.save(*PAIR)
        self.fake.sec.SecItemCopyMatching.side_effect = lambda *_: -128
        self.fake.sec.SecItemUpdate.side_effect = lambda *_: -25293
        self.fake.sec.SecItemDelete.side_effect = lambda *_: -25308
        with self.assertRaises(vault.VaultError):
            client.load()
        with self.assertRaises(vault.VaultError):
            client.save("revised", "pair")
        self.fake.sec.SecItemDelete.assert_not_called()
        with self.assertRaises(vault.VaultError):
            client.clear()
        self.fake.sec.SecItemCopyMatching.side_effect = self.fake.load
        self.assertEqual(client.load(), PAIR)

    def test_corrupt_pair_and_wrong_result_type_are_rejected(self):
        client = vault.Vault(REPO, SOURCE)
        client.save(*PAIR)
        key = next(iter(self.fake.store))
        for value in (b"", b"not-json", b"[]", b'["one"]', b"[1,2]", b'["a",""]',
                      json.dumps([*PAIR, "extra"]).encode(), b"\xff", b"x" * 65537):
            self.fake.store[key] = value
            with self.assertRaises(vault.VaultError):
                client.load()
        self.fake.cf.CFGetTypeID.return_value = 5
        self.fake.store[key] = json.dumps(PAIR).encode()
        with self.assertRaises(vault.VaultError):
            client.load()

    def test_no_arguments_or_error_output_expose_tokens(self):
        client = vault.Vault(REPO, SOURCE)
        self.fake.sec.SecItemAdd.side_effect = OSError(" ".join(PAIR))
        output = io.StringIO()
        with (redirect_stdout(output), redirect_stderr(output),
              patch("subprocess.Popen") as spawned, patch("builtins.open") as written):
            try:
                client.save(*PAIR)
            except vault.VaultError:
                failure = traceback.format_exc()
            else:
                self.fail("Expected a redacted VaultError")
        spawned.assert_not_called()
        written.assert_not_called()
        for token in PAIR:
            self.assertNotIn(token, failure + output.getvalue())


if __name__ == "__main__":
    unittest.main()
