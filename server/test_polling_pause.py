import importlib.util
import json
import os
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from email.message import Message
from email.utils import formatdate
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from polling_pause import RateLimit, load_pause, rate_limit, save_pause


BASE = Path(__file__).resolve().parent.parent
PRIVATE = BASE / ".test-private"
QUALITY = "/contribute/quality?limit=20"
STATUS = "/contribute/status"
USAGE = "/api/v1/usage/dashboard/stats?timezone=Asia%2FShanghai"
AUTH_REFRESH = "/api/v1/auth/refresh"
NOW = datetime(2026, 12, 31, 15, 58, tzinfo=timezone.utc).timestamp()


def clock(value):
    return datetime.fromisoformat(value).timestamp()


class LimitDetectionTests(unittest.TestCase):
    def test_retry_after_seconds_takes_precedence_over_reset(self):
        headers = Message()
        headers["retry-after"] = "120"
        headers["X-RateLimit-Reset"] = str(NOW + 500)
        self.assertEqual(rate_limit(429, None, headers, NOW), RateLimit(NOW + 120, "retry_after"))

    def test_retry_after_http_date(self):
        headers = {"Retry-After": formatdate(NOW + 180, usegmt=True)}
        self.assertEqual(rate_limit(429, {}, headers, NOW), RateLimit(NOW + 180, "retry_after"))

    def test_upstream_reset_headers_and_body(self):
        cases = [
            (429, {}, {"X-RateLimit-Reset": str(NOW + 11)}),
            (429, {}, {"RateLimit-Reset": "11"}),
            (403, {"error": {"code": "QUOTA_EXHAUSTED", "reset_at": (NOW + 11) * 1000}}, {}),
            (200, {"code": 429, "resetAt": "2026-12-31T23:58:11+08:00"}, {}),
            (200, {"success": False, "data": {"message": "今日额度已用尽，请明天重试", "reset_time": "2026-12-31T23:58:11"}}, {}),
        ]
        for status, payload, headers in cases:
            with self.subTest(status=status, payload=payload, headers=headers):
                self.assertEqual(rate_limit(status, payload, headers, NOW), RateLimit(NOW + 11, "upstream_reset"))

    def test_temporary_limit_falls_back_to_one_minute_even_before_midnight(self):
        before_reset = clock("2027-01-02T15:59:59+00:00")
        unusable = {"Retry-After": "infinite", "X-RateLimit-Reset": str(NOW - 1)}
        payload = {"resetAt": "0001-01-01", "retry_after": -2}
        for status, body in (
            (429, payload), (429, {"code": "quota_exhausted"}),
            (200, {"code": 429}), (200, {"error": {"code": "too_many_requests"}}),
            (503, {"message": "Too many requests"}),
        ):
            with self.subTest(status=status, body=body):
                self.assertEqual(rate_limit(status, body, unusable, before_reset),
                                 RateLimit(before_reset + 60, "retry_backoff"))
        self.assertEqual(rate_limit(429, {}, {"Retry-After": "0"}, NOW),
                         RateLimit(NOW + 60, "retry_backoff"))

    def test_explicit_quota_is_distinct_from_legacy_midnight_pause(self):
        now = clock("2027-01-02T11:00:00+00:00")
        midnight = clock("2027-01-02T16:00:00+00:00")
        quota = RateLimit(midnight, "beijing_midnight")
        for body in ({"code": "quota_exhausted"}, {"message": "今日额度已用尽"}):
            self.assertEqual(rate_limit(403, body, {}, now), quota)
        PRIVATE.mkdir(mode=0o700, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=PRIVATE) as tmp:
            path = Path(tmp) / "polling-pause.json"
            path.write_text(json.dumps(quota._asdict()))
            with patch("polling_pause.time.time", return_value=now):
                self.assertEqual(load_pause(path), RateLimit(now + 60, "retry_backoff"))
            self.assertEqual(load_pause(path), RateLimit(now + 60, "retry_backoff"))
            save_pause(path, quota)
            self.assertEqual(load_pause(path), quota)
            hinted = RateLimit(midnight, "retry_after")
            save_pause(path, hinted)
            self.assertEqual(load_pause(path), hinted)

    def test_metadata_and_other_failures_do_not_trigger_pause(self):
        for status, payload in [
            (200, {"quota": {"status": "触发 429", "historical": True}}),
            (200, {"summary": {"status": "额度已用尽"}}),
            (401, {"message": "unauthorized"}),
            (503, {"error": "busy"}),
        ]:
            with self.subTest(status=status, payload=payload):
                self.assertIsNone(rate_limit(status, payload, {"Retry-After": "30"}, NOW))


def load_dashboard(path=BASE / "server.py"):
    spec = importlib.util.spec_from_file_location("standalone_dashboard_under_test", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class MockUpstream(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        mock = self.server
        mock.calls.append(self.path)
        if self.path == mock.limited_path:
            self.send_response(mock.limit_status)
            for key, value in mock.limit_headers.items():
                self.send_header(key, value)
            body = mock.limit_body
        else:
            status, data = mock.responses.get(self.path, (404, {}))
            self.send_response(status)
            body = json.dumps(data).encode()
        self.end_headers()
        self.wfile.write(body)

    do_POST = do_GET


def start_server(server):
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return "http://127.0.0.1:" + str(server.server_port)


class DashboardHttpTests(unittest.TestCase):
    def setUp(self):
        PRIVATE.mkdir(mode=0o700, exist_ok=True)
        state = tempfile.TemporaryDirectory(dir=PRIVATE)
        self.addCleanup(state.cleanup)
        self.upstream = ThreadingHTTPServer(("127.0.0.1", 0), MockUpstream)
        self.upstream.calls = []
        self.upstream.limited_path = None
        self.upstream.limit_status = 429
        self.upstream.limit_headers = {"Retry-After": "120"}
        self.upstream.limit_body = b"Too many requests"
        self.upstream.responses = {
            QUALITY: (200, {"summary": {"passed": 10}}),
            STATUS: (200, {"standing": {}, "username": "example-account"}),
            USAGE: (200, {"data": {"today_actual_cost": 1.25}}),
        }
        self.addCleanup(self.upstream.server_close)
        upstream_url = start_server(self.upstream)
        self.addCleanup(self.upstream.shutdown)
        with patch.dict(os.environ, {"DASH_STATE_DIR": state.name, "PIRTEN_TOKEN": "example-pass"}):
            self.module = load_dashboard(Path(os.environ.get("DASH_TEST_ENTRY", BASE / "server.py")))
        self.module.ORIGIN = upstream_url
        self.file_reader = self.module.read_creds
        creds = patch.dict(os.environ, {"PIRTEN_TOKEN": "example-pass"})
        creds.start()
        self.addCleanup(creds.stop)
        self.dashboard = ThreadingHTTPServer(("127.0.0.1", 0), self.module.Handler)
        self.addCleanup(self.dashboard.server_close)
        self.url = start_server(self.dashboard)
        self.addCleanup(self.dashboard.shutdown)

    def request(self, path="/api/data", data=None):
        request = urllib.request.Request(self.url + path)
        if data is not None:
            request.data = json.dumps(data).encode()
            request.add_header("Content-Type", "application/json")
        with urllib.request.urlopen(request, timeout=5) as response:
            self.assertEqual(response.status, 200)
            return json.load(response)

    def set_latest(self):
        self.upstream.limited_path = None
        self.upstream.responses[QUALITY] = (200, {"summary": {"passed": 11}})

    def test_profile_prefix_is_cached_and_never_returns_identity_fields(self):
        self.upstream.responses[STATUS] = (200, {"standing": {}})
        self.upstream.responses["/api/v1/auth/me"] = (200, {"data": {"username": "山河🌟示例"}})
        self.upstream.responses[QUALITY] = (200, {
            "summary": {"passed": 10}, "recent": [{"username": "private-name", "auth_token": "example-pass"}],
        })
        data = self.request()
        self.assertEqual(data["username_prefix"], "山河🌟")
        self.assertEqual(data["accounts"][0]["username_prefix"], "山河🌟")
        self.assertNotRegex(str(data), "示例|private-name|example-pass")
        self.request("/api/data?refresh=1")
        self.assertEqual(self.upstream.calls.count("/api/v1/auth/me"), 1)
        self.assertEqual(self.module.username_prefix("abc"), "ab")
        self.assertIsNone(self.module.username_prefix("x"))

    def test_login_prefix_fallback_never_includes_domain(self):
        self.upstream.responses[STATUS] = (200, {"standing": {}})
        self.upstream.responses["/api/v1/auth/me"] = (200, {"data": {"username": "", "email": "demo-user@example.org"}})
        data = self.request()
        self.assertEqual(data["accounts"][0]["username_prefix"], "dem")
        self.assertNotRegex(str(data), "demo-user|example.org")
        self.assertIsNone(self.module.username_prefix("x@example.org"))

    def test_account_files_and_pauses_are_independent(self):
        module = self.module
        directory = module.STATE_DIR
        extra = directory / "accounts.d" / "second"
        extra.mkdir(parents=True)
        invalid = extra.parent / "third"
        invalid.mkdir()
        (invalid / module.CRED_FILE.name).write_text("not JSON", encoding="utf-8")
        module.write_creds({"username": "example-one", "auth_token": "example-first"})
        module.write_creds({"username": "安静的示例", "auth_token": "example-second"}, extra / module.CRED_FILE.name)
        module.accounts = module.load_accounts(directory)
        module.primary = module.accounts[0]
        self.addCleanup(module.pool.shutdown)
        original = module.fetch_json
        limited = True

        def fake_response(path, session, ua, **options):
            if session == "example-second" and limited:
                raise module.UpstreamRateLimited(RateLimit(time.time() + 120, "retry_after"))
            return original(path, session, ua, **options)

        with patch.object(module, "read_creds", new=self.file_reader), \
             patch.object(module, "fetch_json", side_effect=fake_response):
            data = self.request()
            main, second, third = data["accounts"]
            self.assertEqual([main["username_prefix"], second["username_prefix"]], ["exa", "安静的"])
            self.assertTrue(main["ok"])
            self.assertEqual(second["polling"]["state"], "paused")
            self.assertFalse(second["ok"])
            self.assertEqual(third["state"], "unavailable")
            self.assertNotRegex(str(data), "example-|示例|second|third")
            self.assertIsNone(load_pause(module.PAUSE_FILE))
            self.assertEqual(load_pause(extra / module.PAUSE_FILE.name).source, "retry_after")
            reloaded = module.load_accounts(directory)[1].get_data()
            self.assertEqual(reloaded["username_prefix"], "安静的")
            self.assertEqual(reloaded["polling"], second["polling"])
            limited = False
            again = self.request("/api/data?refresh=1")
            self.assertEqual(again["accounts"][1], second)
            self.assertTrue(module.accounts[1].probe_manually()["ok"])
            self.assertEqual(self.request()["accounts"][1]["polling"]["state"], "active")

    def test_pause_serves_cache_and_manual_success_restores_polling(self):
        original = self.request()
        self.upstream.limited_path = QUALITY
        limited = self.request("/api/data?refresh=1")
        self.assertEqual(self.upstream.calls, [QUALITY, STATUS, USAGE, QUALITY])
        self.assertEqual(limited["polling"]["state"], "paused")
        self.assertEqual(limited["polling"]["reason"], "rate_limited")
        self.assertEqual(limited["polling"]["resume_source"], "retry_after")
        self.assertAlmostEqual(limited["polling"]["resume_at"], time.time() + 120, delta=2)
        self.assertTrue(limited["cached"])
        self.assertEqual(limited["fetched_at"], original["fetched_at"])
        self.assertEqual(limited["quality"], original["quality"])
        self.assertEqual(load_pause(self.module.PAUSE_FILE).resume_at, limited["polling"]["resume_at"])
        with ThreadPoolExecutor(max_workers=4) as pool:
            for result in pool.map(self.request, ["/api/data", "/api/data?refresh=1"] * 4):
                self.assertEqual(result, limited)
        self.assertEqual(len(self.upstream.calls), 4)
        self.assertEqual(self.request("/api/token", {"token": "example-new"}), limited)
        self.assertEqual(len(self.upstream.calls), 4)
        self.assertEqual(self.request("/api/health")["polling"], limited["polling"])
        self.assertEqual(len(self.upstream.calls), 4)

        self.upstream.limit_headers = {"Retry-After": "180"}
        still_limited = self.request("/api/polling/retry", {})
        self.assertGreater(still_limited["polling"]["resume_at"], limited["polling"]["resume_at"])
        self.assertEqual(len(self.upstream.calls), 5)
        self.set_latest()
        fresh = self.request("/api/polling/retry", {})
        self.assertEqual(fresh["polling"]["state"], "active")
        self.assertEqual(fresh["quality"]["summary"]["passed"], 11)
        self.assertFalse(fresh["cached"])
        self.assertIsNone(load_pause(self.module.PAUSE_FILE))
        self.assertEqual(self.upstream.calls[5:], [QUALITY, STATUS, USAGE])
        self.assertTrue(self.request()["cached"])
        self.assertEqual(len(self.upstream.calls), 8)
        self.request("/api/data?refresh=1")
        self.assertEqual(self.upstream.calls[8:], [QUALITY, STATUS, USAGE])

    def test_repeated_429s_without_hints_retry_on_deadlines_and_restore_ttl(self):
        original = self.request()
        self.upstream.limited_path = QUALITY
        self.upstream.limit_headers = {}
        monitor = self.module.primary
        with patch.object(self.module, "time") as clock_mock:
            clock_mock.time.return_value = NOW
            limited = self.request("/api/data?refresh=1")
            self.assertEqual(limited["polling"], {
                "state": "paused", "reason": "rate_limited",
                "resume_source": "retry_backoff", "resume_at": NOW + 60,
            })
            self.assertEqual(limited["accounts"][0]["polling"], limited["polling"])
            for attempt in range(1, 4):
                clock_mock.time.return_value = NOW + 60 * attempt - 1
                for _ in range(3):
                    cached = self.request("/api/data?refresh=1")
                    self.assertTrue(cached["cached"])
                    self.assertEqual(cached["fetched_at"], original["fetched_at"])
                    self.assertEqual(cached["polling"]["resume_at"], NOW + 60 * attempt)
                self.assertEqual(len(self.upstream.calls), 3 + attempt)
                if attempt == 3:
                    self.set_latest()
                clock_mock.time.return_value += 1
                # Run the real scheduler until it goes back to sleep.
                with patch.object(monitor.changed, "wait", side_effect=StopIteration) as wait:
                    with self.assertRaises(StopIteration):
                        monitor.resume_polling_at_deadline()
                    if attempt < 3:
                        wait.assert_called_once_with(60)
                    else:
                        wait.assert_called_once_with()
            fresh = self.request()
            self.assertEqual(fresh["polling"], {
                "state": "active", "reason": None, "resume_source": None, "resume_at": None,
            })
            self.assertEqual(fresh["quality"]["summary"]["passed"], 11)
            self.assertIsNone(load_pause(self.module.PAUSE_FILE))
            self.assertEqual(len(self.upstream.calls), 9)
            clock_mock.time.return_value += self.module.TTL
            self.assertFalse(self.request()["cached"])
            self.assertEqual(len(self.upstream.calls), 12)

    def test_managed_server_uses_same_backoff_without_bypassing_it_on_refresh(self):
        with patch.dict(os.environ, {"DASH_STATE_DIR": str(self.module.STATE_DIR)}):
            managed = load_dashboard(BASE / "server" / "server.py")
        managed.ORIGIN = self.module.ORIGIN
        self.upstream.limited_path = QUALITY
        self.upstream.limit_headers = {}
        with patch.object(managed, "read_creds", self.module.read_creds), patch.object(managed, "time") as timer:
            timer.time.return_value = NOW
            result = managed.get_data()
            self.assertEqual(result["polling"]["resume_source"], "retry_backoff")
            self.assertEqual(result["polling"]["resume_at"], NOW + 60)
            timer.time.return_value += 59
            self.assertEqual(managed.get_data(force=True), result)
            self.assertEqual(self.upstream.calls, [QUALITY])
            self.set_latest()
            timer.time.return_value += 1
            self.assertTrue(managed.get_data()["ok"])
            self.assertIsNone(managed._pause)
            self.assertEqual(self.upstream.calls, [QUALITY, QUALITY, STATUS, USAGE])

    def test_managed_refresh_propagates_429_but_keeps_login_failures(self):
        with patch.dict(os.environ, {"DASH_STATE_DIR": str(self.module.STATE_DIR)}):
            managed = load_dashboard(BASE / "server" / "server.py")
        managed.ORIGIN = self.module.ORIGIN
        self.upstream.limited_path = AUTH_REFRESH
        self.upstream.limit_headers = {"Retry-After": "45"}
        creds = {"refresh_token": os.urandom(16).hex()}
        with patch.object(managed, "time") as timer:
            timer.time.return_value = NOW
            with self.assertRaises(managed.UpstreamRateLimited) as caught:
                managed.try_refresh(creds)
            self.assertEqual(caught.exception.limit, RateLimit(NOW + 45, "retry_after"))
            for status in (401, 403, 503):
                self.upstream.limit_status = status
                self.assertIsNone(managed.try_refresh(creds))

    def test_network_failure_on_due_probe_retries_without_losing_cache(self):
        original = self.request()
        monitor = self.module.primary
        with monitor.changed:
            monitor.set_pause(RateLimit(NOW, "retry_backoff"))
            with patch.object(self.module, "time") as timer, patch.object(
                monitor, "fetch_snapshot", side_effect=OSError
            ):
                timer.time.return_value = NOW
                waiting = monitor.refresh_data()
                self.assertEqual(waiting["polling"]["resume_at"], NOW + 60)
                self.assertEqual(waiting["fetched_at"], original["fetched_at"])
                self.assertTrue(waiting["cached"])

    def test_deadline_refreshes_without_dashboard_traffic(self):
        self.upstream.limited_path = QUALITY
        self.upstream.limit_headers = {"Retry-After": "1"}
        limited = self.request()
        self.assertFalse(limited["ok"])
        self.assertFalse(limited["cached"])
        self.assertEqual(limited["polling"]["state"], "paused")
        self.set_latest()
        threading.Thread(target=self.module.primary.resume_polling_at_deadline, daemon=True).start()
        for _ in range(3):
            self.assertEqual(self.request(), limited)
        self.assertEqual(self.upstream.calls, [QUALITY])
        until = time.monotonic() + 4
        while len(self.upstream.calls) < 4 and time.monotonic() < until:
            time.sleep(0.025)
        self.assertEqual(self.upstream.calls, [QUALITY, QUALITY, STATUS, USAGE])
        result = self.request()
        self.assertEqual(result["polling"]["state"], "active")
        self.assertEqual(result["quality"]["summary"]["passed"], 11)

    def test_limit_from_status_or_usage_stops_requests(self):
        for path, calls in [(STATUS, [QUALITY, STATUS]), (USAGE, [QUALITY, STATUS, USAGE])]:
            with self.subTest(path=path):
                self.module.primary.pause = None
                self.upstream.calls.clear()
                self.upstream.limited_path = path
                self.upstream.limit_status = 403
                self.upstream.limit_body = b'{"error":{"code":"quota_exhausted"}}'
                self.assertEqual(self.request()["polling"]["state"], "paused")
                self.assertEqual(self.request()["polling"]["state"], "paused")
                self.assertEqual(self.upstream.calls, calls)

    def test_limit_from_credential_probe_and_refresh_stops_retry(self):
        self.upstream.limited_path = STATUS
        self.assertEqual(self.request("/api/token", {"token": "example-new", "ua": "test-ua"})["polling"]["state"], "paused")
        self.assertEqual(self.upstream.calls, [STATUS])
        self.upstream.calls.clear()
        self.module.primary.pause = None
        self.upstream.limited_path = AUTH_REFRESH
        self.upstream.responses[QUALITY] = (401, {})
        with patch.object(self.module, "read_creds", return_value={"auth_token": "example-pass", "refresh_token": "example-refresh"}):
            self.assertEqual(self.request()["polling"]["state"], "paused")
        self.assertEqual(self.upstream.calls, [QUALITY, STATUS, AUTH_REFRESH])

    def test_failed_manual_probe_keeps_pause_without_browser_errors(self):
        self.upstream.limited_path = QUALITY
        limited = self.request()
        self.upstream.limited_path = None
        self.upstream.responses[QUALITY] = (503, {})
        self.assertEqual(self.request("/api/polling/retry", {}), limited)
        self.assertEqual(self.request(), limited)


if __name__ == "__main__":
    unittest.main()
