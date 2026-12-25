"""One private GitHub snapshot on the repository's default branch.

Use read()'s file SHA for optimistic updates. A failed write can have an
unknown outcome, so always read and reconcile again before another attempt.
Only the explicit setup helper can create a repository.
"""

from base64 import b64decode, b64encode
from http.client import HTTPException, HTTPSConnection
import json
import re


_PATH = "progress/v1.json"
_REPO = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,38}/[A-Za-z0-9._-]{1,100}")
_OID = re.compile(r"[0-9a-f]{40}(?:[0-9a-f]{24})?")
_MAX_FILE = 100 * 1024 * 1024


class GitHubError(RuntimeError):
    """An actionable error without credentials, request data or GitHub bodies."""


def _oid(value) -> str:
    if not isinstance(value, str) or not _OID.fullmatch(value):
        raise GitHubError("Missing or invalid GitHub object ID. Read again before saving.")
    return value


def _invalid_number(_):
    raise ValueError


def _unique_keys(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError
    return obj


def _object(data: bytes) -> dict:
    try:
        item = json.loads(data.decode("utf-8"), parse_constant=_invalid_number,
                          object_pairs_hook=_unique_keys)
    except (ValueError, RecursionError):
        raise GitHubError("Invalid GitHub JSON. Check the remote data before syncing.") from None
    if not isinstance(item, dict):
        raise GitHubError("Expected a GitHub JSON object.")
    return item


class GitHubStore:
    """The constructor validates local inputs. Each operation rechecks privacy."""

    def __init__(self, token: str, repository: str):
        if (not isinstance(repository, str) or not _REPO.fullmatch(repository)
                or repository.lower().endswith(("/.", "/..", ".git"))):
            raise GitHubError("Use a GitHub owner/name without a URL or .git suffix.")
        if not isinstance(token, str) or not re.fullmatch(r"[!-~]+", token):
            raise GitHubError("Missing or invalid GitHub token.")
        self._token = token
        self._repository = repository
        self._base = "/repos/" + repository

    def _request(self, method, path, payload=None, *, missing_ok=False, expected_size=None,
                 accept="application/vnd.github+json") -> dict | None:
        # Direct HTTPS never follows a redirect or a download URL with the token.
        headers = {
            "Authorization": "Bearer " + self._token,
            "Accept": accept,
            "X-GitHub-Api-Version": "2026-03-10",
            "User-Agent": "DE-progress-sync",
        }
        body = None
        if payload is not None:
            headers["Content-Type"] = "application/json"
            body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        try:
            conn = HTTPSConnection("api.github.com", timeout=45)
            try:
                conn.request(method, path, body=body, headers=headers)
                response = conn.getresponse()
                status = response.status
                if status == 404 and missing_ok:
                    return None
                if status in (409, 412, 422):
                    raise GitHubError(
                        f"GitHub conflict or rejected change (HTTP {status}). "
                        "Read again and reconcile before retrying."
                    )
                if status not in {"POST": (201,), "GET": (200,), "PUT": (200, 201)}[method]:
                    raise GitHubError(f"GitHub request failed (HTTP {status}). Check access and repository settings.")
                data = response.read(_MAX_FILE + 1)
                if len(data) > _MAX_FILE:
                    raise GitHubError("GitHub response exceeds the snapshot size limit.")
                if expected_size is not None and len(data) != expected_size:
                    raise GitHubError("Incomplete GitHub progress file.")
            finally:
                conn.close()
        except (HTTPException, OSError, ValueError):
            raise GitHubError("GitHub connection failed. Read again before retrying a write.") from None
        return _object(data)

    def _check_repository(self, info):
        name = info.get("full_name")
        if not isinstance(name, str) or name.lower() != self._repository.lower():
            raise GitHubError("GitHub returned a different repository. Check owner/name.")
        if info.get("private") is not True or info.get("visibility") != "private":
            raise GitHubError("Progress requires a verified private GitHub repository.")
        if info.get("archived") is not False or info.get("disabled", False) is not False:
            raise GitHubError("The progress repository must be active and unarchived.")

    def read(self) -> tuple[dict | None, str | None]:
        """Return (snapshot, blob SHA), or (None, None) for an absent file."""
        self._check_repository(self._request("GET", self._base))
        meta = self._request(
            "GET", self._base + "/contents/" + _PATH, missing_ok=True,
            accept="application/vnd.github.object+json",
        )
        if meta is None:
            return None, None
        size = meta.get("size")
        if (meta.get("type") != "file" or meta.get("path") != _PATH
                or type(size) is not int or not 0 < size <= _MAX_FILE):
            raise GitHubError("Expected a nonempty progress file of at most 100 MiB.")
        sha = _oid(meta.get("sha"))
        if meta.get("encoding") == "none":
            # Above 1 MB GitHub returns metadata only. Pin the blob to avoid
            # pairing new contents with an old SHA during concurrent writes.
            snapshot = self._request(
                "GET", self._base + "/git/blobs/" + sha,
                accept="application/vnd.github.raw+json", expected_size=size,
            )
        elif meta.get("encoding") == "base64" and isinstance(meta.get("content"), str):
            try:
                raw = b64decode("".join(meta["content"].split()), validate=True)
            except ValueError:
                raise GitHubError("Invalid GitHub file encoding.") from None
            if len(raw) != size:
                raise GitHubError("Incomplete GitHub progress file.")
            snapshot = _object(raw)
        else:
            raise GitHubError("Unsupported GitHub progress file encoding.")
        return snapshot, sha

    def save(self, snapshot: dict, sha: str | None, reason: str) -> str:
        """Create if sha is None or replace exactly that blob. Return the commit SHA."""
        if not isinstance(snapshot, dict) or not isinstance(reason, str) or not reason.strip():
            raise GitHubError("A progress object and a commit reason are required.")
        try:
            raw = json.dumps(snapshot, ensure_ascii=False, allow_nan=False,
                             sort_keys=True, separators=(",", ":")).encode("utf-8")
        except (TypeError, ValueError, RecursionError):
            raise GitHubError("Progress is not valid JSON.") from None
        if len(raw) > _MAX_FILE:
            raise GitHubError("GitHub progress file exceeds 100 MiB.")
        payload = {"message": reason.strip(), "content": b64encode(raw).decode("ascii")}
        # GitHub requires the previous blob SHA to replace an existing file.
        # Omitting sha creates only. Never retry a conflict as an unconditional write.
        if sha is not None:
            payload["sha"] = _oid(sha)
        self._check_repository(self._request("GET", self._base))
        result = self._request("PUT", self._base + "/contents/" + _PATH, payload)
        commit = result.get("commit")
        return _oid(commit.get("sha") if isinstance(commit, dict) else None)


def ensure_private_repo(token: str, repository: str) -> bool:
    """Explicit setup only. Return True for a newly created personal repository."""
    store = GitHubStore(token, repository)
    owner, name = repository.split("/")
    login = store._request("GET", "/user").get("login")
    if not isinstance(login, str) or login.lower() != owner.lower():
        raise GitHubError("Setup requires a repository owned by the authenticated GitHub user.")
    info = store._request("GET", store._base, missing_ok=True)
    if info is not None:
        store._check_repository(info)
        return False
    created = store._request("POST", "/user/repos", {
        "name": name, "private": True, "auto_init": True,
    })
    store._check_repository(created)
    return True
