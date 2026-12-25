"""Exercise the sync adapter against an in-memory fake of Notion's HTTP API."""
import json
import time
import unittest
from copy import deepcopy
from datetime import datetime, timezone
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit
from uuid import UUID

if __package__:
    from . import notion
else:
    import notion


def uid(n):
    return str(UUID(int=n))


def rich(value):
    return [{"plain_text": value[:5]}, {"plain_text": value[5:]}]


def prop(kind, value):
    return {"type": kind, kind: value}


def session(n):
    return {
        "object": "page", "id": uid(n), "url": "https://app.notion.com/p/" + uid(n),
        "parent": {"type": "data_source_id", "data_source_id": uid(99)},
        "last_edited_time": "2020-01-01T00:00:00.000Z",
        "properties": {
            "Session": prop("title", rich(f"Day {n:02} · Lesson")),
            "Progress": prop("select", {"name": "Ready"}),
            "Miss": prop("rich_text", rich("check NULLs")),
            "Cold score": prop("number", 3.0),
            "Mock score": prop("number", None),
            "Planned": prop("date", {"start": "2027-01-01", "end": None}),
            "Retry": prop("date", None),
        },
    }


def tasks(n):
    return [{
        "object": "block", "type": "to_do", "id": uid(100*n+i),
        "parent": {"type": "page_id", "page_id": uid(n)},
        "to_do": {"rich_text": rich(label), "checked": i == 0},
    } for i, label in enumerate([*notion.TASKS.values(), "Personal task"])][::-1]


class FakeAPI:
    """Synthetic pages, two-page cursors and the partial update semantics we use."""

    def __init__(self):
        self.pages = [session(i) for i in range(1, 31)]
        self.children = {uid(i): tasks(i) for i in range(1, 31)}
        self.calls = []
        self.errors = []
        self.cursor = "more+/=?&"

    @property
    def patches(self):
        return [(path, body) for method, path, body in self.calls if method == "PATCH"]

    def request(self, method, path, body, headers):
        url = urlsplit(path)
        assert headers["Notion-Version"] == "2026-12-01"
        assert headers["Authorization"].startswith("Bearer ")
        data = json.loads(body) if body else None
        self.calls.append((method, url.path, data))
        self.status = self.errors.pop(0) if self.errors else 200
        if self.status != 200:
            self.result = {"message": "sensitive server details"}
            return
        if method == "POST":
            assert url.path == f"/v1/data_sources/{uid(99)}/query"
            assert parse_qs(url.query) == {"filter_properties": [
                "title", "Progress", "Cold score", "Mock score", "Miss", "Retry", "Planned"
            ]}
            self.paginate(self.pages, data.get("start_cursor"), 15)
        elif method == "GET":
            pid = url.path.split("/")[3]
            assert url.path == f"/v1/blocks/{pid}/children"
            cursor = parse_qs(url.query).get("start_cursor", [None])[0]
            self.paginate(self.children[pid], cursor, 3 if pid == uid(1) else 100)
        elif method == "PATCH":
            _, _, kind, target = url.path.split("/")
            if kind == "pages":
                page = next(p for p in self.pages if p["id"] == target)
                for name, fragment in data["properties"].items():
                    [(key, value)] = fragment.items()
                    if key == "rich_text" and value:
                        value = rich(value[0]["text"]["content"])
                    page["properties"][name] = prop(key, value)
                self.result = page
            else:
                assert kind == "blocks"
                block = next(b for row in self.children.values() for b in row if b["id"] == target)
                block["to_do"].update(data["to_do"])
                self.result = block
        else:
            raise AssertionError("Unexpected HTTP method")

    def paginate(self, rows, cursor, split):
        assert cursor in (None, self.cursor)
        more = cursor is None and len(rows) > split
        self.result = {"results": rows[split:] if cursor else rows[:split],
                       "has_more": more, "next_cursor": self.cursor if more else None}

    def getresponse(self):
        return self

    def getheader(self, name, default):
        return "7" if name == "Retry-After" else default

    def read(self):
        return json.dumps(self.result).encode()

    def close(self):
        pass


class TestNotion(unittest.TestCase):
    def setUp(self):
        self.api = FakeAPI()
        self.client = notion.Notion("test", "collection://" + uid(99).replace("-", ""))
        http = patch.object(notion, "HTTPSConnection", return_value=self.api)
        sleep = patch.object(time, "sleep")
        self.http, self.sleep = http.start(), sleep.start()
        self.addCleanup(http.stop)
        self.addCleanup(sleep.stop)

    def test_read_pages_and_tasks_by_label(self):
        rows = self.client.read()
        self.assertEqual(list(rows), list(notion.DAYS))
        self.assertEqual(rows["01"], {
            "progress": "Ready", "coldScore": 3, "mockScore": None, "miss": "check NULLs",
            "planned": "2027-01-01", "retry": None, "sqlDone": True,
            "pythonDone": False, "designDone": False, "projectDone": False,
        })
        self.assertEqual(self.client.links["30"], self.api.pages[-1]["url"])
        self.http.assert_called_with("api.notion.com", timeout=20)
        self.assertEqual(len(self.api.calls), 33)
        self.api.calls.clear()
        rows["01"]["sqlDone"] = False
        self.assertTrue(self.client.read()["01"]["sqlDone"])
        self.assertEqual(len(self.api.calls), 2)

    def test_recheck_same_minute_changes(self):
        self.api.pages[0]["last_edited_time"] = datetime.now(timezone.utc).isoformat()
        self.client.read()
        self.api.children[uid(1)][-1]["to_do"]["checked"] = False
        self.assertFalse(self.client.read()["01"]["sqlDone"])

    def test_sparse_idempotent_write(self):
        self.client.read()
        updates = {"01": {"coldScore": 3, "mockScore": 0, "miss": "",
                          "progress": "In progress", "retry": "2028-02-29",
                          "planned": None, "sqlDone": False, "designDone": True}}
        self.client.write(updates)
        self.assertEqual(self.api.patches, [
            (f"/v1/blocks/{uid(100)}", {"to_do": {"checked": False}}),
            (f"/v1/blocks/{uid(102)}", {"to_do": {"checked": True}}),
            (f"/v1/pages/{uid(1)}", {"properties": {
                "Progress": {"select": {"name": "In progress"}}, "Miss": {"rich_text": []},
                "Mock score": {"number": 0}, "Retry": {"date": {"start": "2028-02-29"}},
                "Planned": {"date": None},
            }}),
        ])
        self.client.write(updates)
        self.assertEqual(len(self.api.patches), 3)
        self.assertTrue(updates["01"].items() <= self.client.read()["01"].items())

    def test_direct_write_only_scans_affected_session(self):
        self.client.write({"30": {"miss": "off by one", "coldScore": None}})
        self.assertEqual([p for m, p, _ in self.api.calls if m == "GET"],
                         [f"/v1/blocks/{uid(30)}/children"])
        self.assertEqual(self.api.patches[0][1]["properties"], {
            "Miss": {"rich_text": [{"type": "text", "text": {"content": "off by one"}}]},
            "Cold score": {"number": None},
        })

    def test_input_validation_before_io(self):
        for bad in ({"31": {}}, {"01": {"Session": "renamed"}}, {"01": {"sqlDone": 1}},
                    {"01": {"mockScore": 13}}, {"01": {"retry": "2027-02-29"}},
                    {"01": {"coldScore": False}}, {"01": {"coldScore": 0}},
                    {"01": {"miss": "x" * 2001}}, {"01": {"progress": "finished"}}):
            with self.subTest(fields=list(bad)), self.assertRaises(ValueError):
                self.client.write(bad)
        self.client.write({})
        self.assertEqual(self.api.calls, [])

    def test_fail_closed_on_identity_or_schema_change(self):
        original = deepcopy(self.api.pages)
        for defect in ("missing", "duplicate", "moved", "wrong_type", "external_url"):
            with self.subTest(defect=defect):
                self.api.pages = deepcopy(original)
                page = self.api.pages[0]
                if defect == "missing":
                    self.api.pages.pop()
                elif defect == "duplicate":
                    page["properties"]["Session"] = self.api.pages[1]["properties"]["Session"]
                elif defect == "moved":
                    page["parent"]["data_source_id"] = uid(98)
                elif defect == "wrong_type":
                    page["properties"]["Cold score"] = prop("rich_text", [])
                else:
                    page["url"] = "https://example.invalid"
                with self.assertRaises(notion.NotionError):
                    self.client.write({"30": {"progress": "Done"}})
        self.assertFalse(self.api.patches)

    def test_all_affected_tasks_checked_before_any_patch(self):
        self.client.read()
        row = self.api.children[uid(30)]
        original = deepcopy(row)
        for issue in ("missing", "duplicate", "moved"):
            with self.subTest(issue=issue):
                row[:] = deepcopy(original)
                if issue == "missing":
                    row.pop()
                elif issue == "duplicate":
                    row.append(row[-1])
                else:
                    row[-1]["parent"]["page_id"] = uid(7)
                with self.assertRaises(notion.NotionError):
                    self.client.write({"01": {"pythonDone": True}, "30": {"sqlDone": False}})
        self.assertFalse(self.api.patches)

    def test_concurrent_change_does_not_get_overwritten(self):
        self.client.read()
        self.api.pages[-1]["properties"]["Progress"]["select"]["name"] = "In progress"
        with self.assertRaisesRegex(notion.NotionError, "changed in Notion"):
            self.client.write({"01": {"coldScore": 4}, "30": {"progress": "Done"}})
        self.assertFalse(self.api.patches)

    def test_changed_stamp_and_unrelated_edit(self):
        self.client.read()
        self.api.pages[1]["last_edited_time"] = "2020-01-01T00:01:00.000Z"
        self.api.children[uid(2)][-1]["to_do"]["checked"] = False
        self.api.calls.clear()
        self.assertFalse(self.client.read()["02"]["sqlDone"])
        self.assertEqual([p for m, p, _ in self.api.calls if m == "GET"],
                         [f"/v1/blocks/{uid(2)}/children"])
        self.api.pages[1]["properties"]["Miss"] = prop("rich_text", rich("personal note"))
        self.client.write({"02": {"coldScore": 5}})
        self.assertEqual(self.client.read()["02"]["miss"], "personal note")

    def test_no_blind_retry_on_uncertain_patch(self):
        self.client.read()
        self.api.errors.extend([200, 200, 500])
        with self.assertRaisesRegex(notion.NotionError, "500"):
            self.client.write({"02": {"coldScore": 4}})
        self.assertEqual(len(self.api.patches), 1)

    def test_incorrect_patch_echo_fails_closed(self):
        self.client.read()
        original = self.api.read

        def mismatched():
            if self.api.patches:
                return json.dumps(session(2)).encode()
            return original()

        with patch.object(self.api, "read", side_effect=mismatched):
            with self.assertRaisesRegex(notion.NotionError, "update response"):
                self.client.write({"02": {"coldScore": 5}})

    def test_repeated_cursor_is_rejected(self):
        with patch.object(self.client, "_request", return_value={
            "results": [], "has_more": True, "next_cursor": self.api.cursor
        }):
            with self.assertRaisesRegex(notion.NotionError, "pagination"):
                self.client.read()

    def test_rate_limit_retry_and_redaction(self):
        self.api.errors.extend([429, 529, 403])
        with self.assertRaisesRegex(notion.NotionError, "403") as err:
            self.client.read()
        self.assertNotIn("sensitive", str(err.exception))
        self.assertEqual(len(self.api.calls), 3)
        self.assertTrue(all(a.args[0] > 6.9 for a in self.sleep.call_args_list[1:]))


if __name__ == "__main__":
    unittest.main()
