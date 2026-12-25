"""Real localhost sign-in and logout with temporary, account-bound device storage."""
from contextlib import contextmanager
from http.client import HTTPConnection
import json
import os
import sys
from threading import Thread
import unittest
from unittest.mock import Mock, patch

if __package__:
    from . import github_store, notion, test_identity
    with patch.dict(sys.modules, notion=notion, github_store=github_store):
        from . import engine
        with patch.dict(sys.modules, engine=engine):
            from . import start
else:
    import start
    import test_identity


@unittest.skipUnless(os.name == "posix", "Remembered devices require POSIX file permissions")
class SessionTests(test_identity.IdentityFixture):
    def setUp(self):
        super().setUp()
        self.engine = Mock(spec=start.Engine)
        self.engine.sync.return_value = {"rows": {}, "conflicts": []}

    @contextmanager
    def running(self):
        # Each restart constructs a new Identity reading the same temporary home.
        server = start.make_server(self.engine, pages=True, port=0, identity=self.make(True))
        self.assertEqual(server.server_address[0], "127.0.0.1")
        thread = Thread(target=server.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        try:
            yield server
        finally:
            server.shutdown()
            thread.join(2)
            server.server_close()

    def send(self, server, route, token, expected=200, origin=start.PAGES, method="POST"):
        conn = HTTPConnection(*server.server_address, timeout=4)
        headers = {"Origin": origin}
        body = None
        if method == "POST":
            headers.update({"Authorization": "Bearer " + token, "Content-Type": "application/json"})
            body = b'{"changes":[],"reason":"open"}'
        else:
            headers.update({"Access-Control-Request-Method": "POST",
                            "Access-Control-Request-Headers": "authorization,content-type"})
        try:
            conn.request(method, "/api/" + route, body=body, headers=headers)
            response = conn.getresponse()
            data = response.read()
            self.assertEqual(response.status, expected)
            self.assertEqual(response.getheader("Cache-Control"), "no-store")
            self.assertEqual(response.getheader("Access-Control-Allow-Origin"),
                             origin if origin in server.origins else None)
            self.assertNotIn(token.encode(), data)
            self.assertNotIn(test_identity.TOKEN.encode(), data)
            return json.loads(data) if data else {}
        finally:
            conn.close()

    def test_one_time_exchange_restart_and_persistent_logout(self):
        with self.running() as server:
            pair = server.pair
            self.send(server, "session", pair, 204, method="OPTIONS")
            self.send(server, "sync", pair, 401)
            result = self.send(server, "session", pair)
            self.assertEqual(result["login"], "Student")
            self.assertEqual(result["account"], server.identity.account_id)
            device = result["device"]
            self.assertNotEqual(device, pair)
            self.send(server, "session", pair, 401)
            self.send(server, "sync", pair, 401)
            self.send(server, "sync", device)
        with self.running() as server:
            self.send(server, "session", pair, 401)
            self.send(server, "sync", device)
            result = self.send(server, "logout", device)
            self.assertTrue(result["signedOut"])
            self.send(server, "sync", device, 401)
        with self.running() as server:
            self.send(server, "sync", device, 401)
            self.send(server, "logout", device, 401)
        self.assertEqual(self.engine.sync.call_count, 2)

    def test_unused_pair_expires_at_five_minutes(self):
        # Replace just the companion's clock, leaving socket timeouts real.
        with patch.object(start, "time") as clock:
            clock.monotonic.return_value = 100.0
            with self.running() as server:
                with patch.object(server.identity, "issue", wraps=server.identity.issue) as issue:
                    clock.monotonic.return_value = 400.0
                    self.send(server, "session", server.pair, 401)
                    clock.monotonic.return_value = 401.0
                    self.send(server, "session", server.pair, 401)
                    self.assertFalse(server.used)
                    issue.assert_not_called()
        self.engine.sync.assert_not_called()

    def test_foreign_origin_cannot_pair_read_or_revoke(self):
        foreign = "https://other.invalid"
        with self.running() as server:
            for method in ("OPTIONS", "POST"):
                self.send(server, "session", server.pair, 403, foreign, method)
            device = self.send(server, "session", server.pair)["device"]
            for route in ("sync", "logout"):
                for method in ("OPTIONS", "POST"):
                    self.send(server, route, device, 403, foreign, method)
            self.engine.sync.assert_not_called()
            self.send(server, "sync", device)
            self.engine.sync.assert_called_once()


if __name__ == "__main__":
    unittest.main()
