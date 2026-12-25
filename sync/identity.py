"""Account-bound device credentials for the local study companion.

The GitHub credential is used only for initial identity and ownership checks.
The optional local store contains SHA-256 digests of random device tokens.
"""
from contextlib import contextmanager
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import secrets
import stat
from threading import Lock
from uuid import UUID

if __package__:
    from .github_store import GitHubError, GitHubStore
else:
    from github_store import GitHubError, GitHubStore


class IdentityError(GitHubError):
    """Safe to display without including any provider or device secret."""


def _verify(token, repo):
    client = GitHubStore(token, repo)
    user = client._request("GET", "/user")
    login, uid = user.get("login"), user.get("id")
    if (not isinstance(login, str) or login.lower() != repo.split("/")[0].lower()
            or type(uid) is not int or uid <= 0):
        raise IdentityError("Use the GitHub account that owns the private progress repository.")
    info = client._request("GET", "/repos/" + repo)
    client._check_repository(info)
    owner = info.get("owner")
    if (not isinstance(owner, dict) or type(owner.get("id")) is not int
            or owner["id"] != uid):
        raise IdentityError("Could not verify ownership of the private progress repository.")
    return login, uid


def _check_mode(fd, mode):
    info = os.fstat(fd)
    if (info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != mode
            or (mode == 0o600 and (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1))):
        raise IdentityError("Use an owner-only device directory (0700) and regular files (0600).")


def _read(directory, name):
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    except FileNotFoundError:
        return set()
    try:
        _check_mode(fd, 0o600)
        with os.fdopen(fd, "rb", closefd=False) as f:
            values = json.load(f)
    finally:
        os.close(fd)
    if not isinstance(values, list) or not all(
        isinstance(v, str) and re.fullmatch(r"[0-9a-f]{64}", v) for v in values
    ):
        raise IdentityError("Invalid remembered device file.")
    return set(values)


def _write(directory, name, digests):
    temp = ".devices-" + secrets.token_hex(16)
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=directory)
    try:
        with os.fdopen(fd, "w", encoding="ascii") as f:
            os.fchmod(fd, 0o600)
            json.dump(sorted(digests), f, separators=(",", ":"))
            f.flush()
            os.fsync(fd)
        os.replace(temp, name, src_dir_fd=directory, dst_dir_fd=directory)
    finally:
        try:
            os.unlink(temp, dir_fd=directory)
        except FileNotFoundError:
            pass


@contextmanager
def _locked_directory(root):
    # A stable lock file serializes read-modify-replace operations even across
    # restarts or overlapping processes. Replacing the data file changes its inode.
    import fcntl

    root.mkdir(mode=0o700, exist_ok=True)
    directory = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        _check_mode(directory, 0o700)
        flags = os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK
        lock = os.open(".devices.lock", flags, 0o600, dir_fd=directory)
        try:
            _check_mode(lock, 0o600)
            fcntl.flock(lock, fcntl.LOCK_EX)
            yield directory
        finally:
            os.close(lock)
    finally:
        os.close(directory)


def _digest(token):
    if not isinstance(token, str) or not re.fullmatch(r"[A-Za-z0-9_-]{43}", token):
        return None
    return sha256(token.encode("ascii")).hexdigest()


def _scope(repo, source):
    return sha256(f"{repo.lower()}/{UUID(source.removeprefix('collection://'))}".encode()).hexdigest()


class Identity:
    """Verify a GitHub owner once, then issue and revoke opaque device tokens."""

    def __init__(self, token: str, repo: str, source: str, remember=False, root=None):
        try:
            source = str(UUID(source.removeprefix("collection://")))
        except (ValueError, TypeError, AttributeError):
            raise IdentityError("Use a Notion data source UUID for the account binding.") from None
        self.login, uid = _verify(token, repo)
        binding = sha256(f"{uid}/{repo.lower()}/{source}".encode()).hexdigest()
        self.account_id = f"{uid}-{binding}"
        self._name = "devices-" + _scope(repo, source) + "-" + binding + ".json"
        self._lock = Lock()
        self._memory = set()
        self._root = None
        if remember:
            if os.name != "posix":
                raise IdentityError("Remembering devices requires POSIX file permissions.")
            self._root = Path(root) if root is not None else Path.home() / ".de-practice"
            with self._devices():
                pass  # Refuse unsafe state before offering a login.

    @contextmanager
    def _devices(self):
        with self._lock:
            if self._root is None:
                yield self._memory
                return
            try:
                with _locked_directory(self._root) as directory:
                    # Re-read on every check so logout is visible to other processes.
                    old = _read(directory, self._name)
                    current = old.copy()
                    yield current
                    if current != old:
                        _write(directory, self._name, current)
            except (OSError, ValueError, RecursionError):
                raise IdentityError("Unable to access remembered devices safely. Check local permissions.") from None

    def issue(self) -> str:
        token = secrets.token_urlsafe(32)
        with self._devices() as devices:
            devices.add(_digest(token))
        return token

    def valid(self, token: str) -> bool:
        digest = _digest(token)
        if digest is None:
            return False
        try:
            with self._devices() as devices:
                return any(secrets.compare_digest(digest, saved) for saved in devices)
        except IdentityError:
            return False

    def revoke(self, token: str) -> None:
        with self._devices() as devices:
            devices.discard(_digest(token))

    def revoke_all(self) -> None:
        """Revoke every device for this GitHub identity, repository and notebook."""
        with self._devices() as devices:
            devices.clear()

    @staticmethod
    def forget(repo, source, root=None):
        """Revoke local grants even if the service credentials have expired."""
        folder = Path(root) if root is not None else Path.home() / ".de-practice"
        if not folder.exists():
            return
        name_pattern = "devices-" + _scope(repo, source) + r"-[a-f0-9]{64}\.json"
        try:
            with _locked_directory(folder) as directory:
                for name in os.listdir(directory):
                    if re.fullmatch(name_pattern, name):
                        _write(directory, name, set())
        except OSError:
            raise IdentityError("Unable to revoke the local profile. Check device list permissions.") from None
