"""Serialize batches. Notion owns the ten shared fields. GitHub also holds drafts and the resume position."""
from copy import deepcopy
import json
from threading import Lock
from notion import DAYS, PROPERTIES, TASKS, _validate

SHARED = set(PROPERTIES) | set(TASKS)
EXTRA = {"sqlCode", "pythonCode", "designNotes", "projectNotes", "recallNotes"}
CLASSIC = {"tracker", "playground"}
SPECIAL_ROWS = {"classic": CLASSIC, "resume": {"location"}}
LOCATIONS = {f"{day}:{block}" for day in DAYS for block in range(6)}
REASONS = {"checkpoint", "manual", "interval", "open", "retry", "resume", "close"}


def validate(day, key, value):
    if day == "resume" and key == "location":
        if value is not None and (not isinstance(value, str) or value not in LOCATIONS):
            raise ValueError("Invalid resume location")
    elif day == "classic" and key in CLASSIC:
        if value is None:
            return
        if not isinstance(value, str) or len(value) > 5_000_000:
            raise ValueError("Invalid classic export")
        exported = json.loads(value)
        field = "checks" if key == "tracker" else "code"
        if not isinstance(exported, dict) or not isinstance(exported.get(field), dict):
            raise ValueError("Invalid classic export")
        if field == "code" and not all(isinstance(s, str) for s in exported[field].values()):
            raise ValueError("Invalid classic export")
    elif day in DAYS and key in SHARED:
        _validate(key, value)
    elif day in DAYS and key in EXTRA and isinstance(value, str) and len(value) <= 100_000:
        return
    else:
        raise ValueError("Invalid day or progress field")


def check_batch(payload):
    if not isinstance(payload, dict) or payload.get("reason") not in REASONS:
        raise ValueError("Invalid request")
    changes = payload.get("changes")
    if not isinstance(changes, list) or len(changes) > 500:
        raise ValueError("Invalid batch")
    seen = set()
    for entry in changes:
        if not isinstance(entry, dict) or set(entry) != {"day", "key", "base", "value"}:
            raise ValueError("Invalid edit")
        day, field = entry["day"], entry["key"]
        validate(day, field, entry["base"])
        validate(day, field, entry["value"])
        if (day, field) in seen:
            raise ValueError("Duplicate edit")
        seen.add((day, field))


class Engine:
    def __init__(self, notion, github, source):
        self.notion = notion
        self.github = github
        self.source = source
        self.lock = Lock()

    def sync(self, payload):
        check_batch(payload)
        with self.lock:
            return self._reconcile(payload)

    def _reconcile(self, payload):
        saved, sha = self.github.read()
        stored = {}
        if saved is not None:
            if (saved.get("version") != 1 or saved.get("source") != self.source or
                    set(saved) != {"version", "source", "rows"}):
                raise RuntimeError("Wrong notebook or snapshot version. Check the configured repository.")
            stored = saved["rows"]
            if not isinstance(stored, dict) or set(stored) - {"resume"} != set(DAYS) | {"classic"}:
                raise RuntimeError("Incomplete backup. Inspect the private snapshot.")
            for day, row in stored.items():
                if not isinstance(row, dict) or set(row) != SPECIAL_ROWS.get(day, SHARED | EXTRA):
                    raise RuntimeError("Invalid progress snapshot. Inspect the private backup.")
                for k, v in row.items():
                    validate(day, k, v)
            # Project older v1 snapshots into the current shape in memory. A
            # clean refresh must not create a commit merely to add this row.
            if "resume" not in stored:
                stored = {**stored, "resume": {"location": None}}

        # Always re-read after an interrupted save. A Notion write may already
        # have succeeded even when the previous GitHub PUT or response failed.
        fresh = self.notion.read()
        rows = {d: {**fresh[d], **{k: stored.get(d, {}).get(k, "") for k in EXTRA}} for d in DAYS}
        rows["classic"] = {k: stored.get("classic", {}).get(k) for k in CLASSIC}
        rows["resume"] = stored.get("resume", {"location": None})
        merged = deepcopy(rows)
        patches, conflicts = {}, []
        for edit in payload["changes"]:
            day, k = edit["day"], edit["key"]
            current = rows[day][k]
            if current == edit["value"]:
                continue
            # Only the navigation pointer follows the latest submitted choice.
            # A stale answer, score or checkbox still blocks the whole batch.
            if current != edit["base"] and (day, k) != ("resume", "location"):
                conflicts.append([day, k])
                continue
            merged[day][k] = edit["value"]
            if k in SHARED:
                patches.setdefault(day, {})[k] = edit["value"]

        if conflicts:
            # No partial commit on a known conflict. The browser retains the
            # entire outbox, including unrelated edits, until the next flush.
            return dict(rows=rows, links=self.notion.links, conflicts=conflicts, commit=None)
        if patches:
            self.notion.write(patches)
        commit = None
        if merged != stored:
            days = [day for day, row in merged.items() if stored.get(day) != row]
            reason = payload["reason"]
            label = "initial snapshot" if not stored else "sessions " + ", ".join(sorted(days))
            commit = self.github.save({"version": 1, "source": self.source, "rows": merged},
                                      sha, f"Practice {reason} · {label}")
        return dict(rows=merged, links=self.notion.links, conflicts=[], commit=commit)
