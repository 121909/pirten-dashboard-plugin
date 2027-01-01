import http.client
import json
import os
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from account_import import MAX_BYTES, allowed_source
from test_polling_pause import PRIVATE, load_dashboard, start_server


EXAMPLE = {
    "auth_token": "example-pass",
    "refresh_token": "example-refresh",
    "user_agent": "Example/1.0",
    "username": "示例账号",
}
IMPORT = "/api/accounts/import"


class ImportTests(unittest.TestCase):
    def setUp(self):
        PRIVATE.mkdir(mode=0o700, exist_ok=True)
        state = tempfile.TemporaryDirectory(dir=PRIVATE)
        self.addCleanup(state.cleanup)
        self.root = Path(state.name) / "accounts.d"
        with patch.dict(os.environ, {"DASH_STATE_DIR": state.name, "PIRTEN_TOKEN": ""}):
            self.module = load_dashboard()
        self.addCleanup(self.module.pool.shutdown)
        # No external calls or long-lived polling threads, even after a successful import.
        for name, result in (("resume_polling_at_deadline", None), ("fetch_snapshot", {"ok": False})):
            mock = patch.object(self.module.AccountMonitor, name, return_value=result)
            mock.start()
            self.addCleanup(mock.stop)
        self.server = self.module.DashboardServer(("127.0.0.1", 0), self.module.Handler)
        self.addCleanup(self.server.server_close)
        start_server(self.server)
        self.addCleanup(self.server.shutdown)

    def request(self, path=IMPORT, body=None, **fields):
        connection = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        try:
            if isinstance(body, dict):
                body = json.dumps(body).encode()
            connection.request("GET" if body is None else "POST", path, body,
                               {"Content-Type": "application/json", **fields})
            response = connection.getresponse()
            raw = response.read()
            return response.status, json.loads(raw) if response.status != 404 else None
        finally:
            connection.close()

    def test_only_api_routes_remain(self):
        for path in ("/", "/index.html", "/index.html?old", "/static/app.js", "/style.css", IMPORT):
            self.assertEqual(self.request(path)[0], 404)
        for path in ("/api/health", "/api/data"):
            status, payload = self.request(path)
            self.assertEqual(status, 200)
            self.assertIn("polling", payload)

    def test_add_only_atomic_private_and_live(self):
        first = self.root / "1"
        first.mkdir(parents=True)
        existing = first / "credentials.json"
        existing.write_bytes(b"{}")
        body = b"\xef\xbb\xbf" + json.dumps(EXAMPLE, ensure_ascii=False).encode()
        with patch.object(self.module, "read_creds", side_effect=AssertionError):
            self.assertEqual(self.request(body=body), (201, {"ok": True}))
        self.assertEqual(existing.read_bytes(), b"{}")
        slot = self.root / "2"
        path = slot / "credentials.json"
        self.assertEqual(list(slot.iterdir()), [path])
        self.assertEqual(slot.stat().st_mode & 0o777, 0o700)
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.module.read_creds(path), EXAMPLE)
        self.assertEqual(self.module.load_accounts(self.module.STATE_DIR)[-1].path, path)
        status, data = self.request("/api/data")
        self.assertEqual(status, 200)
        self.assertEqual(len(data["accounts"]), 2)
        for value in EXAMPLE.values():
            self.assertNotIn(value, json.dumps(data, ensure_ascii=False))

    def test_reject_bad_files_and_browser_requests_before_writing(self):
        for invalid in (
            b"", b"[]", b"bad", b"\xff", {}, {"auth_token": 1}, {"auth_token": ""},
            b'{"auth_token":"example-pass","auth_token":"example-pass"}',
            b" " * (MAX_BYTES + 1), {**EXAMPLE, "auth_token": "a" * 8193},
            {**EXAMPLE, "path": "../other"}, {**EXAMPLE, "user_agent": "a\rb"},
            {**EXAMPLE, "refresh_token": []}, {**EXAMPLE, "username": "\x00"},
            {**EXAMPLE, "auth_token": "a b"},
        ):
            self.assertEqual(self.request(body=invalid), (400, {"ok": False}))
        self.assertEqual(self.request(body=EXAMPLE, **{"Content-Type": "text/plain"}), (400, {"ok": False}))
        self.assertEqual(self.request(body=EXAMPLE, Origin="https://example.org"), (403, {"ok": False}))
        self.assertTrue(allowed_source("192.168.1.15", {}))
        self.assertFalse(allowed_source("203.0.113.10", {}))
        self.assertFalse(allowed_source("10.0.0.1", {"X-Forwarded-For": "127.0.0.1"}))
        self.assertFalse(self.root.exists())

    def test_rejects_unsupported_request_formats_without_side_effects(self):
        for fields in ({"Content-Type": "text/plain"}, {"Content-Encoding": "gzip"},
                       {"Content-Length": "0"}, {"Content-Length": str(MAX_BYTES + 1)}):
            self.assertEqual(self.request(body=EXAMPLE, **fields), (400, {"ok": False}))
        self.assertFalse(self.root.exists())

    def test_rollback_on_failure_and_reject_symlinks(self):
        for operation in ("fsync", "link"):
            with patch("account_import.os." + operation, side_effect=OSError):
                self.assertEqual(self.request(body=EXAMPLE), (500, {"ok": False}))
            self.assertFalse(self.root.exists())
        self.root.mkdir(mode=0o700)
        with patch("account_import.os.link", side_effect=OSError):
            self.assertEqual(self.request(body=EXAMPLE), (500, {"ok": False}))
        with patch.object(self.module, "AccountMonitor", side_effect=RuntimeError):
            self.assertEqual(self.request(body=EXAMPLE), (500, {"ok": False}))
        self.assertEqual(list(self.root.iterdir()), [])
        self.assertEqual(len(self.module.accounts), 1)
        self.root.rmdir()
        target = self.root.parent / "other"
        target.mkdir()
        self.root.symlink_to(target)
        self.assertEqual(self.request(body=EXAMPLE), (500, {"ok": False}))
        self.assertEqual(list(target.iterdir()), [])

    def test_refuses_writable_parent_and_skips_unrelated_slots(self):
        self.root.mkdir()
        self.root.chmod(0o777)
        self.assertEqual(self.request(body=EXAMPLE), (500, {"ok": False}))
        self.assertFalse(list(self.root.iterdir()))
        self.root.chmod(0o700)
        (self.root / "1").mkdir()
        (self.root / "2").symlink_to(self.root / "1")
        self.assertEqual(self.request(body=EXAMPLE), (201, {"ok": True}))
        self.assertFalse(list((self.root / "1").iterdir()))
        self.assertTrue((self.root / "3" / "credentials.json").is_file())

    def test_concurrent_import_stops_at_seven_additional_accounts(self):
        with ThreadPoolExecutor(max_workers=4) as pool:
            replies = list(pool.map(lambda i: self.request(body={"auth_token": f"example-pass-{i}"}), range(9)))
        self.assertEqual(replies.count((201, {"ok": True})), 7)
        self.assertEqual(replies.count((409, {"ok": False})), 2)
        self.assertEqual(len(self.module.accounts), 8)
        paths = list(self.root.glob("*/credentials.json"))
        self.assertEqual(len({path.read_bytes() for path in paths}), 7)
