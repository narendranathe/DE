"""Private, synchronous Notion adapter for the 30-session Daily practice database.

Use one instance per notebook. Serialize each read/merge/write cycle. Notion
has no cross-page transaction: after an exception, read and reconcile again.
"""
from datetime import date, datetime
from http.client import HTTPException, HTTPSConnection
import json
import random
import re
import time
from urllib.parse import urlencode, urlsplit
from uuid import UUID


API_VERSION = "2026-12-01"
DAYS = tuple(f"{i:02}" for i in range(1, 31))
PROPERTIES = {
    "progress": ("Progress", "select"),
    "coldScore": ("Cold score", "number"),
    "mockScore": ("Mock score", "number"),
    "miss": ("Miss", "rich_text"),
    "retry": ("Retry", "date"),
    "planned": ("Planned", "date"),
}
# Match by content, so reordering blocks or adding personal tasks is harmless.
TASKS = {
    "sqlDone": "Predict the output, write one query, then explain a row that could fool it.",
    "pythonDone": "State the invariant. Run your code, add a boundary case and give time and space costs.",
    "designDone": "Clarify inputs and constraints. Sketch your design and trace one request. Open the change at minute 25.",
    "projectDone": "Save one observable result, failed test, diagram or decision in your notes.",
}


class NotionError(RuntimeError):
    """A remote error or conflict. Messages exclude request and response bodies."""


def _validate(key, value):
    if key in TASKS:
        valid = type(value) is bool
    elif key == "progress":
        valid = value in ("Ready", "In progress", "Done")
    elif key in ("coldScore", "mockScore"):
        low, high = (1, 5) if key == "coldScore" else (0, 12)
        valid = value is None or (type(value) is int and low <= value <= high)
    elif key == "miss":
        valid = isinstance(value, str) and len(value) <= 2000
    elif key in ("retry", "planned"):
        try:
            valid = value is None or date.fromisoformat(value).isoformat() == value
        except (ValueError, TypeError):
            valid = False
    else:
        raise ValueError("Unknown sync field")
    if not valid:
        raise ValueError(f"Invalid {key}")


def _text(parts):
    return "".join(part["plain_text"] for part in parts)


def _decode(properties):
    fields = {}
    for key, (name, kind) in PROPERTIES.items():
        prop = properties[name]
        if prop["type"] != kind or prop.get("has_more"):
            raise NotionError(f"Unexpected or incomplete {name} property")
        v = prop[kind]
        if kind == "select":
            v = v["name"] if v else None
        elif kind == "rich_text":
            v = _text(v)
        elif kind == "date" and v is not None:
            if v.get("end") is not None:
                raise NotionError(f"{name} must be a single day")
            v = v["start"]
        elif kind == "number" and isinstance(v, float) and v.is_integer():
            v = int(v)
        _validate(key, v)
        fields[key] = v
    return fields


def _encode(key, v):
    _, kind = PROPERTIES[key]
    if kind == "select":
        v = {"name": v}
    elif kind == "date" and v is not None:
        v = {"start": v}
    elif kind == "rich_text":
        v = [{"type": "text", "text": {"content": v}}] if v else []
    return {kind: v}


def _id(obj, kind, parent_id):
    parent_type = "data_source_id" if kind == "page" else "page_id"
    parent = obj["parent"]
    if (obj["object"] != kind or obj.get("in_trash") or obj.get("is_archived")
            or parent["type"] != parent_type or str(UUID(parent[parent_type])) != parent_id):
        raise NotionError(f"Unexpected {kind} or parent")
    return str(UUID(obj["id"]))


class Notion:
    def __init__(self, token: str, data_source_id: str):
        if not isinstance(token, str) or not re.fullmatch(r"[!-~]+", token):
            raise ValueError("Invalid Notion token")
        self._token = token
        try:
            self._source = str(UUID(data_source_id.removeprefix("collection://")))
        except (AttributeError, ValueError, TypeError):
            raise ValueError("Use the Notion data source UUID") from None
        self._next_request = 0.0
        self._ids = {}
        self._links = {}
        self._before = {}
        self._cache = {}

    @property
    def links(self) -> dict[str, str]:
        """Private session URLs from the last validated roster."""
        return self._links.copy()

    def _request(self, method, path, payload=None):
        # A fixed HTTPS host and no redirects keep credentials server-side.
        headers = {"Authorization": "Bearer " + self._token,
                   "Content-Type": "application/json", "Notion-Version": API_VERSION}
        body = None if payload is None else json.dumps(payload).encode()
        for attempt in range(4):
            time.sleep(max(0.0, self._next_request - time.monotonic()))
            self._next_request = time.monotonic() + 0.35
            conn = HTTPSConnection("api.notion.com", timeout=20)
            try:
                conn.request(method, "/v1/" + path, body, headers)
                response = conn.getresponse()
                raw = response.read()
                status = response.status
                retry_after = response.getheader("Retry-After", "0")
            except (OSError, HTTPException):
                # Do not silently retry an ambiguous PATCH.
                raise NotionError("Notion connection failed. Refresh before retrying.") from None
            finally:
                conn.close()
            if status == 200:
                try:
                    result = json.loads(raw)
                except ValueError:
                    raise NotionError("Invalid Notion response") from None
                if not isinstance(result, dict):
                    raise NotionError("Invalid Notion object")
                return result
            if status in (429, 529):
                delay = int(retry_after) if retry_after.isdigit() else 0
                self._next_request = time.monotonic() + max(delay, 2**attempt) + random.random()
                if attempt < 3:
                    continue
            raise NotionError(f"Notion returned HTTP {status}. Check access and refresh.")

    def _list(self, path, method="GET"):
        params, seen = {"page_size": 100}, set()
        while True:
            if method == "POST":
                result = self._request(method, path, params)
            else:
                result = self._request(method, path + "?" + urlencode(params))
            if result.get("request_status", {}).get("type") == "incomplete":
                raise NotionError("Incomplete Notion query")
            yield from result["results"]
            if result["has_more"] is False:
                return
            cursor = result.get("next_cursor")
            if not cursor or cursor in seen:
                raise NotionError("Invalid Notion pagination")
            seen.add(cursor)
            params["start_cursor"] = cursor

    def _roster(self):
        pages = {}
        links = {}
        try:
            # List queries default to title only as of 2026-12-01. Send each
            # needed property as its own query parameter, including on retries.
            fields = ["title", *(name for name, _ in PROPERTIES.values())]
            query = urlencode({"filter_properties": fields}, doseq=True)
            for page in self._list(f"data_sources/{self._source}/query?{query}", "POST"):
                pid = _id(page, "page", self._source)
                props = page["properties"]
                match = re.fullmatch(r"Day (\d{2})\s+·\s+.+", _text(props["Session"]["title"]))
                if not match or match[1] not in DAYS or match[1] in pages:
                    raise NotionError("Expected one session each for Days 01–30")
                day = match[1]
                if self._ids.get(day, pid) != pid:
                    raise NotionError(f"Day {day} changed page identity")
                url = page["url"]
                target = urlsplit(url)
                if (target.scheme != "https" or target.netloc not in
                        ("app.notion.com", "www.notion.so", "notion.so", "www.notion.com")):
                    raise NotionError(f"Day {day} has an unexpected Notion URL")
                links[day] = url
                pages[day] = (pid, page["last_edited_time"], _decode(props))
        except (ValueError, TypeError, KeyError, AttributeError):
            raise NotionError("Check the Daily practice schema, scores and dates") from None
        ids = {day: row[0] for day, row in pages.items()}
        if set(ids) != set(DAYS) or len(set(ids.values())) != len(DAYS):
            raise NotionError("Expected 30 distinct Daily practice pages")
        self._ids = ids
        self._links = links
        return pages

    def _tasks(self, day, pid, stamp, force=False):
        try:
            cached = self._cache.get(pid)
            if cached and not force and cached[0] == stamp and time.monotonic() < cached[1]:
                return cached[2]
            tasks = {}
            for block in self._list(f"blocks/{pid}/children"):
                if block["type"] != "to_do":
                    continue
                todo = block["to_do"]
                label = " ".join(_text(todo["rich_text"]).split())
                for key, expected in TASKS.items():
                    if label == expected:
                        if key in tasks:
                            raise NotionError(f"Day {day} has duplicate {key} tasks")
                        _validate(key, todo["checked"])
                        tasks[key] = (_id(block, "block", pid), todo["checked"])
            if set(tasks) != set(TASKS) or len({bid for bid, _ in tasks.values()}) != 4:
                raise NotionError(f"Day {day} needs its four original practice tasks")
            # Notion can round edit timestamps down to a minute. Only cache
            # after that minute has closed, with a margin for clock skew.
            edited = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
            if edited.tzinfo and time.time() - edited.timestamp() > 120:
                self._cache[pid] = (stamp, time.monotonic() + 300, tasks)
            else:
                self._cache.pop(pid, None)
            return tasks
        except (ValueError, TypeError, KeyError, AttributeError):
            raise NotionError(f"Invalid tasks on Day {day}") from None

    def read(self) -> dict[str, dict]:
        """Read all 30 rows, retaining an independent baseline for write conflicts."""
        pages = self._roster()
        rows = {}
        for day in DAYS:
            pid, stamp, fields = pages[day]
            tasks = self._tasks(day, pid, stamp)
            rows[day] = {**fields, **{k: checked for k, (_, checked) in tasks.items()}}
        self._before = {day: row.copy() for day, row in rows.items()}
        return rows

    def write(self, changes: dict[str, dict]) -> None:
        """Preflight the full patch before sending sparse, idempotent updates."""
        if not isinstance(changes, dict):
            raise ValueError("Expected a dictionary of changes")
        for day, updates in changes.items():
            if day not in DAYS or not isinstance(updates, dict):
                raise ValueError("Expected changes keyed by 01 through 30")
            for key, value in updates.items():
                _validate(key, value)
        if not any(changes.values()):
            return

        pages = self._roster()
        patches = []
        for day, updates in changes.items():
            if not updates:
                continue
            pid, stamp, current = pages[day]
            properties = {}
            if updates.keys() & TASKS.keys() or day not in self._before:
                tasks = self._tasks(day, pid, stamp, force=True)
                current.update({k: checked for k, (_, checked) in tasks.items()})
            for key, value in updates.items():
                if current[key] == value:
                    continue
                if self._before.get(day, {}).get(key, current[key]) != current[key]:
                    raise NotionError(f"Day {day} {key} changed in Notion. Refresh and merge.")
                if key in TASKS:
                    patches.append((pid, "blocks/" + tasks[key][0], {"to_do": {"checked": value}}))
                else:
                    properties[PROPERTIES[key][0]] = _encode(key, value)
            if properties:
                patches.append((pid, "pages/" + pid, {"properties": properties}))

        for pid, path, payload in patches:
            self._cache.pop(pid, None)
            result = self._request("PATCH", path, payload)
            try:
                if "to_do" in payload:
                    verified = (_id(result, "block", pid) == path.split("/")[1]
                                and result["to_do"]["checked"] is payload["to_do"]["checked"])
                else:
                    fields = _decode(result["properties"])
                    actual = {PROPERTIES[key][0]: _encode(key, value)
                              for key, value in fields.items()}
                    verified = (_id(result, "page", self._source) == pid
                                and all(actual[k] == v for k, v in payload["properties"].items()))
            except (KeyError, ValueError, TypeError, AttributeError):
                verified = False
            if not verified:
                raise NotionError("Unexpected Notion update response. Refresh and merge.")
        for day, updates in changes.items():
            self._before.setdefault(day, {}).update(updates)
