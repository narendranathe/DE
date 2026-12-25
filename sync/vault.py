"""Optional macOS Keychain storage for one companion's two credentials.

The CLI must request explicit consent before calling save(). Initialization
only binds system libraries. No files, subprocess arguments, or cloud sync.
Apple TN3137 describes the default macOS keychain used by SecItem.
"""
from contextlib import ExitStack
import ctypes as c
from hashlib import sha256
import json
import re
import sys
from uuid import UUID


_SERVICE = b"DE Study Companion v1"
_NOT_FOUND = -25300
_DUPLICATE = -25299
_UTF8 = 0x08000100  # kCFStringEncodingUTF8
_MAX_BYTES = 65536


class VaultError(RuntimeError):
    """Safe to display without including the credential or native error."""


def _function(lib, name, result, *args):
    fn = getattr(lib, name)
    fn.restype, fn.argtypes = result, args
    return fn


def _constant(lib, name):
    # The callbacks are exported structs. The other constants are pointers.
    if name.endswith("CallBacks"):
        return c.addressof(c.c_byte.in_dll(lib, name))
    return c.c_void_p.in_dll(lib, name).value


class _Keychain:
    """Small ownership-aware binding to the Security and CoreFoundation APIs."""

    def __init__(self):
        root = "/System/Library/Frameworks/"
        cf = c.CDLL(root + "CoreFoundation.framework/CoreFoundation")
        sec = c.CDLL(root + "Security.framework/Security")
        ptr, size, status = c.c_void_p, c.c_long, c.c_int32
        self.string = _function(cf, "CFStringCreateWithCString", ptr, ptr, c.c_char_p, c.c_uint32)
        self.data = _function(cf, "CFDataCreate", ptr, ptr, c.c_char_p, size)
        self.length = _function(cf, "CFDataGetLength", size, ptr)
        self.bytes_ptr = _function(cf, "CFDataGetBytePtr", ptr, ptr)
        self.type_id = _function(cf, "CFGetTypeID", c.c_ulong, ptr)
        self.data_type_id = _function(cf, "CFDataGetTypeID", c.c_ulong)
        self.dictionary = _function(cf, "CFDictionaryCreateMutable", ptr, ptr, size, ptr, ptr)
        self.put = _function(cf, "CFDictionarySetValue", None, ptr, ptr, ptr)
        self.release = _function(cf, "CFRelease", None, ptr)
        self.find = _function(sec, "SecItemCopyMatching", status, ptr, c.POINTER(ptr))
        self.add = _function(sec, "SecItemAdd", status, ptr, c.POINTER(ptr))
        self.update = _function(sec, "SecItemUpdate", status, ptr, ptr)
        self.delete = _function(sec, "SecItemDelete", status, ptr)
        self.key_callbacks = _constant(cf, "kCFTypeDictionaryKeyCallBacks")
        self.value_callbacks = _constant(cf, "kCFTypeDictionaryValueCallBacks")
        self.true = _constant(cf, "kCFBooleanTrue")
        names = ("Class", "ClassGenericPassword", "AttrService", "AttrAccount",
                 "ValueData", "ReturnData", "MatchLimit", "MatchLimitOne")
        self.keys = {name: _constant(sec, "kSec" + name) for name in names}
        if not self.true or not all(self.keys.values()):
            raise ValueError("Missing Keychain constants")

    def perform(self, action, account, payload):
        with ExitStack() as stack:
            def own(ref):
                if not ref:
                    raise VaultError("Unable to allocate Keychain data.")
                stack.callback(self.release, ref)
                return ref

            def dictionary(entries):
                obj = own(self.dictionary(None, 0, self.key_callbacks, self.value_callbacks))
                for key, val in entries.items():
                    self.put(obj, self.keys[key], val)
                return obj

            # Omitting kSecAttrSynchronizable confines these operations to
            # nonsynchronizing items. Scope every operation to the same pair.
            identity = {
                "Class": self.keys["ClassGenericPassword"],
                "AttrService": own(self.string(None, _SERVICE, _UTF8)),
                "AttrAccount": own(self.string(None, account, _UTF8)),
            }
            if action == "load":
                result = c.c_void_p()
                query = dict(identity, ReturnData=self.true, MatchLimit=self.keys["MatchLimitOne"])
                status = self.find(dictionary(query), c.byref(result))
                if status == _NOT_FOUND:
                    return None
                if status == 0:
                    ref = own(result.value)
                    if self.type_id(ref) != self.data_type_id():
                        raise VaultError("Unexpected Keychain item type.")
                    count = self.length(ref)
                    ptr = self.bytes_ptr(ref)
                    if not ptr or not 0 < count <= _MAX_BYTES:
                        raise VaultError("Invalid Keychain item length.")
                    return c.string_at(ptr, count)
            elif action == "save":
                # One item prevents saving one token without the other.
                data = own(self.data(None, payload, len(payload)))
                status = self.add(dictionary(dict(identity, ValueData=data)), None)
                if status == _DUPLICATE:
                    status = self.update(dictionary(identity), dictionary({"ValueData": data}))
            elif action == "clear":
                status = self.delete(dictionary(identity))
                if status == _NOT_FOUND:
                    return None
            else:
                raise ValueError("Unknown Keychain operation")
            if status != 0:
                raise VaultError("Keychain access failed. Check the login keychain and permissions.")


def _pair_ok(pair):
    return (isinstance(pair, list) and len(pair) == 2
            and all(isinstance(s, str) and re.fullmatch(r"[!-~]+", s) for s in pair))


class Vault:
    def __init__(self, repo: str, source: str):
        try:
            source = str(UUID(source.strip().lower().removeprefix("collection://")))
            repo = repo.strip().lower()
            if not repo:
                raise ValueError
        except (ValueError, AttributeError, TypeError):
            raise VaultError("Check the progress repository and Notion source.") from None
        # The account label is visible in the Keychain UI. Keep private
        # notebook and repository names out of that label.
        self._account = sha256(json.dumps([repo, source]).encode()).hexdigest().encode("ascii")
        self._native = None
        if sys.platform == "darwin":
            try:
                self._native = _Keychain()
            except (OSError, ValueError, AttributeError):
                pass
        self.available = self._native is not None

    def _perform(self, action, payload=None):
        if not self.available:
            raise VaultError("macOS Keychain is unavailable.")
        try:
            return self._native.perform(action, self._account, payload)
        except VaultError:
            raise
        except Exception:
            raise VaultError("macOS Keychain operation failed.") from None

    def load(self) -> tuple[str, str] | None:
        """Return the pair if saved. Missing or unsupported stores return None."""
        if not self.available:
            return None
        raw = self._perform("load")
        if raw is None:
            return None
        try:
            pair = json.loads(raw)
        except (ValueError, RecursionError):
            pair = None
        if not _pair_ok(pair):
            raise VaultError("Saved credentials are invalid. Re-enter both tokens.")
        return pair[0], pair[1]

    def save(self, gh: str, notion: str) -> None:
        """Explicitly create or replace the pair after the user opts in."""
        pair = [gh, notion]
        if not _pair_ok(pair):
            raise VaultError("Both tokens must be valid before saving.")
        data = json.dumps(pair).encode("ascii")
        if len(data) > _MAX_BYTES:
            raise VaultError("Credentials are too long to save.")
        self._perform("save", data)

    def clear(self) -> None:
        """Remove this pair only. An absent pair requires no change."""
        self._perform("clear")
