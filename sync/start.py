#!/usr/bin/env python3
"""Run a loopback-only companion. The website never receives provider credentials."""
import argparse
import getpass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import mimetypes
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
import threading
import time
from urllib.parse import urlsplit
import uuid
import webbrowser

from engine import Engine
from github_store import GitHubStore, GitHubError
from notion import Notion, NotionError
if __package__:
    from .identity import Identity
    from .vault import Vault, VaultError
else:
    from identity import Identity
    from vault import Vault, VaultError

DOCS = Path(__file__).resolve().parents[1] / "docs"
PORT = 8765
PAGES = "https://narendranathe.github.io"
MAX_BYTES = 16 * 1024 * 1024
LOCAL = f"http://127.0.0.1:{PORT}"


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def respond(self, status, data=b"", kind="application/json"):
        if isinstance(data, dict):
            data = json.dumps(data, ensure_ascii=False).encode()
        self.send_response(status)
        if self.headers.get("Origin") in self.server.origins:
            self.send_header("Access-Control-Allow-Origin", self.headers["Origin"])
            self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
            self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Vary", "Origin")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.end_headers()
        if data:
            try:
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError):
                pass

    def valid_host(self):
        return self.headers.get("Host") == "127.0.0.1:" + str(self.server.server_port)

    def do_GET(self):
        if not self.valid_host():
            return self.respond(403)
        path = urlsplit(self.path).path
        if path in ("/", "/sprint/"):
            path += "index.html"
        file = (DOCS / path.lstrip("/")).resolve()
        if not file.is_relative_to(DOCS) or not file.is_file() or file.name.startswith("."):
            return self.respond(404)
        self.respond(200, file.read_bytes(), mimetypes.guess_type(file.name)[0] or "application/octet-stream")

    def allowed(self):
        return (self.valid_host() and self.path in ("/api/sync", "/api/session", "/api/logout")
                and self.headers.get("Origin") in self.server.origins)

    def do_OPTIONS(self):
        self.respond(204 if self.allowed() else 403)

    def do_POST(self):
        if not self.allowed():
            return self.respond(403)
        bearer = self.headers.get("Authorization", "")
        token = bearer[7:] if bearer.startswith("Bearer ") else ""
        identity = self.server.identity
        if self.server.engine is None:
            return self.respond(503, {"error": "Local-only mode. Start the signed-in companion for sync."})
        if not token:
            return self.respond(401, {"error": "Start the companion and sign in."})
        if identity is not None:
            try:
                with self.server.session_lock:
                    if self.path == "/api/session":
                        if (self.server.used or time.monotonic() >= self.server.expires
                                or not secrets.compare_digest(token.encode(), self.server.pair.encode())):
                            return self.respond(401, {"error": "Start the companion again for a fresh sign-in link."})
                        # A short-lived link is exchanged once. The persistent
                        # device credential never appears in a URL or log.
                        device = identity.issue()
                        self.server.used = True
                        return self.respond(200, {"login": identity.login, "account": identity.account_id,
                                                  "device": device})
                    if not identity.valid(token):
                        return self.respond(401, {"error": "Sign in again from the companion."})
                    if self.path == "/api/logout":
                        identity.revoke(token)
                        return self.respond(200, {"signedOut": True})
            except (OSError, ValueError, GitHubError):
                return self.respond(503, {"error": "Could not access the local device list."})
        elif self.path != "/api/sync" or not secrets.compare_digest(token.encode(), self.server.pair.encode()):
            return self.respond(401, {"error": "Pair again using the link from the local companion."})
        if self.headers.get_content_type() != "application/json":
            return self.respond(415)
        try:
            n = int(self.headers.get("Content-Length", "-1"))
            if not 0 < n <= MAX_BYTES:
                return self.respond(413, {"error": "Batch is too large. Export your code, then shorten the drafts."})
            data = json.loads(self.rfile.read(n))
            self.respond(200, self.server.engine.sync(data))
        except (GitHubError, NotionError) as exc:
            self.respond(502, {"error": str(exc)})
        except (ValueError, TypeError, RecursionError):
            self.respond(400, {"error": "Check score, date or text length. Your changes are still queued."})
        except Exception:
            self.respond(503, {"error": "Check the progress repository and notebook. Changes are still queued."})


def make_server(engine, pages=False, port=PORT, identity=None):
    srv = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    srv.engine = engine
    srv.identity = identity
    srv.session_lock = threading.Lock()
    srv.expires = time.monotonic() + 300
    srv.used = False
    srv.pair = secrets.token_urlsafe(32)
    srv.origins = {f"http://127.0.0.1:{srv.server_port}"}
    if pages:
        srv.origins.add(PAGES)
    return srv


def github_token():
    if os.getenv("DE_GITHUB_TOKEN"):
        return os.environ["DE_GITHUB_TOKEN"]
    if shutil.which("gh"):
        result = subprocess.run(["gh", "auth", "token", "--hostname", "github.com"],
                                capture_output=True, text=True, check=False)
        if result.returncode == 0:
            return result.stdout.strip()
    return getpass.getpass("GitHub token for the private progress repo (hidden) > ").strip()


def background(engine, stop):
    while not stop.wait(300):
        try:
            engine.sync({"reason": "interval", "changes": []})
        except Exception:
            print("Background refresh failed. Check both connections. Retrying in five minutes.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pages", action="store_true", help="Open and pair the deployed DE GitHub Pages site")
    parser.add_argument("--source", default=os.getenv("DE_NOTION_SOURCE"))
    parser.add_argument("--repo", default=os.getenv("DE_PROGRESS_REPO", "narendranathe/de-progress"))
    parser.add_argument("--local", action="store_true", help="Study offline from cloud sync")
    parser.add_argument("--keychain", action="store_true", help="Save verified service credentials in macOS Keychain")
    parser.add_argument("--forget", action="store_true", help="Revoke all local devices and clear this profile's Keychain entry")
    parser.add_argument("--no-open", action="store_true")
    opts = parser.parse_args()
    engine = identity = None
    if opts.local and (opts.keychain or opts.forget):
        parser.error("Keychain and sign-out options require a connected profile")
    if not opts.local:
        source = opts.source or input("Notion Daily practice data source UUID > ").strip()
        source = str(uuid.UUID(source.removeprefix("collection://")))
        vault = Vault(opts.repo, source)
        if opts.keychain and not vault.available:
            sys.exit("This Mac cannot access Keychain. Run without --keychain for terminal prompts.")
        if opts.forget:
            Identity.forget(opts.repo, source)
            if vault.available:
                vault.clear()
            print("Signed out trusted browsers and removed this companion's saved credentials.")
            return
        saved = vault.load() if opts.keychain else None
        github = saved[0] if saved else github_token()
        identity = Identity(github, opts.repo, source, remember=True)
        gh = GitHubStore(github, opts.repo)
        token = saved[1] if saved else (os.getenv("DE_NOTION_TOKEN") or
                                       getpass.getpass("Notion integration secret (hidden) > ").strip())
        engine = Engine(Notion(token, source), gh, source)
        print("Checking the private repository and 30 Notion sessions…", flush=True)
        engine.sync({"reason": "open", "changes": []})
        if opts.keychain and not saved:
            vault.save(github, token)
        print("Verified GitHub user @" + identity.login + ". Use only your own browser profile.")
    server = make_server(engine, opts.pages, identity=identity)
    stop = threading.Event()
    if engine:
        threading.Thread(target=background, args=(engine, stop), daemon=True).start()
    url = (PAGES + "/DE" if opts.pages and engine else LOCAL) + "/sprint/"
    if engine:
        url += "#pair=" + server.pair
    print("Keep this terminal open. Press Ctrl+C to stop. Keep the session link private.")
    if opts.no_open or not webbrowser.open(url):
        print(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        stop.set()
        server.server_close()


if __name__ == "__main__":
    try:
        main()
    except (GitHubError, NotionError, VaultError) as exc:
        sys.exit(str(exc))
    except ValueError:
        sys.exit("Invalid setup. Verify the Notion data source ID and credentials.")
    except OSError:
        sys.exit("Could not start. Check whether port 8765 is already in use.")
