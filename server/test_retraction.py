import json
import os
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import Mock, patch

from test_polling_pause import BASE, PRIVATE, QUALITY, STATUS, load_dashboard, start_server


class ExampleSite(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, status, payload):
        self.send_response(status)
        self.send_header("Retry-After", "60")
        if status == 302:
            self.send_header("Location", "/redirect")
        self.end_headers()
        self.wfile.write(json.dumps(payload).encode())

    def do_GET(self):
        if self.path == "/redirect":
            self.server.redirected = True
        self.reply(200, {QUALITY: self.server.quality, STATUS: {"username": "example-account"}}.get(self.path, {}))

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.posts.append((self.path, body))
        self.reply(self.server.status, {"retracted": self.server.success, "debug": "example-private"})


class RetractionTests(unittest.TestCase):
    def setUp(self):
        PRIVATE.mkdir(exist_ok=True, mode=0o700)
        state = tempfile.TemporaryDirectory(dir=PRIVATE)
        self.addCleanup(state.cleanup)
        environment = patch.dict(os.environ, {"DASH_STATE_DIR": state.name, "PIRTEN_TOKEN": "example-pass"})
        environment.start()
        self.addCleanup(environment.stop)
        self.site = ThreadingHTTPServer(("127.0.0.1", 0), ExampleSite)
        self.site.quality = {"summary": {}, "retractable": [{
            "verdict": "pending", "deadline": time.time() + 45, "retract_token": "example-private",
            "action_id": "example-injected",
        }]}
        self.site.status = 200
        self.site.success = True
        self.site.redirected = False
        self.site.posts = []
        self.origin = self.start(self.site)
        self.start_dashboard(BASE / "server.py")

    def start(self, server):
        self.addCleanup(server.server_close)
        url = start_server(server)
        self.addCleanup(server.shutdown)
        return url

    def start_dashboard(self, path):
        self.module = load_dashboard(path)
        self.module.ORIGIN = self.origin

        class Handler(self.module.Handler):
            def setup(self):
                super().setup()
                self.client_address = (self.server.peer, self.client_address[1])

        self.service = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.service.peer = "127.0.0.1"
        self.url = self.start(self.service) + "/api/data"

    def call(self, data=None, status=200, fields=None, query=""):
        request = urllib.request.Request(self.url + query)
        if data is not None:
            request.data = json.dumps(data).encode()
            request.add_header("Content-Type", "application/json")
        for key, value in (fields or {}).items():
            request.add_header(key, value)
        try:
            response = urllib.request.urlopen(request, timeout=5)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            self.assertEqual(response.code, status)
            payload = json.load(response)
        self.assertNotIn("example-private", str(payload))
        self.assertNotIn("example-injected", str(payload))
        self.assertNotIn("retract_token", str(payload))
        return payload

    def action(self):
        row = self.call()["quality"]["retractable"][0]
        return {"action": "retract", "confirmed": True, "id": row["action_id"]}

    def test_multi_account_details_are_read_only_even_on_loopback(self):
        module = self.module
        self.addCleanup(module.pool.shutdown)
        directory = module.STATE_DIR / "accounts.d" / "private-slot"
        extra = module.AccountMonitor(directory)
        module.accounts.append(extra)
        self.site.quality.update({
            "summary": {"passed": 7, "pass_rate_pct": 70, "quality_tier": {"tier": "B"}},
            "quota": {"status": "额度暂时暂停"}, "recent": [{"verdict": "pass"}],
            "internal": True, "retraction_local": True,
        })

        first, second_slot = Mock(), Mock()

        def read_slot(path):
            return {"auth" + "_token": first if path == module.primary.path else second_slot}

        def upstream(path, slot, *_args, **_kwargs):
            is_main = slot is first.strip.return_value
            if path == QUALITY:
                if is_main:
                    return 200, self.site.quality
                summary = {**self.site.quality["summary"], "passed": 3}
                return 200, {**self.site.quality, "summary": summary}
            if path == STATUS:
                return 200, {"standing": {"parallel": 4}, "username": "账户名称"}
            return 200, {"data": {"today_cost": 1 if is_main else 2}}

        with patch.object(module, "read_creds", side_effect=read_slot), patch.object(
            module, "fetch_json", side_effect=upstream
        ):
            data = self.call()
            main, second = data["accounts"]
            self.assertEqual(data["account_id"], "primary")
            self.assertEqual(main["account_id"], data["account_id"])
            self.assertNotEqual(second["account_id"], main["account_id"])
            self.assertEqual(second["account_id"], module.AccountMonitor(directory).slot_id)
            self.assertNotIn("private-slot", str(data))
            for account in (main, second):
                self.assertEqual(account["state"], "ready")
                self.assertEqual(account["quality"]["summary"]["passed"], 7 if account is main else 3)
                self.assertEqual(account["quality"]["recent"][0]["verdict"], "pass")
                self.assertIn("recent_all", account["quality"])
                self.assertIn("standing", account["status"])
                self.assertEqual(account["account_tier"]["name"], "B 档")
                self.assertEqual(account["quota_notice"]["state"], "restricted")
                self.assertEqual(account["today_cost_usd"], 1 if account is main else 2)
                self.assertIn("polling", account)
                self.assertNotRegex(str(account), "action_id|retraction_local|internal")
            self.assertTrue(data["retraction_local"])
            self.assertIn("action_id", data["quality"]["retractable"][0])
            self.assertFalse(extra.actions.records)
            self.service.peer = "172.19.0.2"
            self.assertNotRegex(str(self.call()), "action_id|retraction_local")

    def test_only_exact_loopback_and_same_origin_for_both_servers(self):
        for bundled in (False, True):
            if bundled:
                self.start_dashboard(BASE / "server/server.py")
            action = self.action()
            for peer in ("172.19.0.2", "127.0.0.2", "::ffff:127.0.0.1"):
                self.service.peer = peer
                self.assertNotIn("action_id", str(self.call()))
                self.call(action, 403, {"X-Forwarded-For": "127.0.0.1"})
                self.call(action, 403)
            self.service.peer = "::1"
            self.assertEqual(self.action(), action)
            for fields in ({"Host": "172.19.0.2:8765"}, {"Origin": "http://example.invalid"},
                           {"X-Forwarded-For": "127.0.0.1"}, {"Sec-Fetch-Site": "cross-site"}):
                self.assertNotIn("action_id", str(self.call(fields=fields)))
                self.call(action, 403, fields)
            with patch("sys.platform", "win32"):
                self.assertNotIn("action_id", str(self.call()))
                self.call(action, 403)
        self.assertEqual(self.site.posts, [])

    def test_get_cancel_expiry_stale_and_account_change_never_post(self):
        action = self.action()
        self.call(query="?action=retract&confirmed=true&id=" + action["id"])
        self.call({**action, "confirmed": False}, 400)
        self.call({**action, "id": "unknown"}, 409)
        self.call({**action, "retract_token": "example-forged"}, 400)
        with patch.dict(os.environ, {"PIRTEN_TOKEN": "example-other"}):
            self.call(action, 409)
        with patch("time.time", return_value=time.time() + 46):
            self.call(action, 410)
        self.site.quality["retractable"][0]["deadline"] = time.time() - 1
        self.assertNotIn("action_id", str(self.call(query="?refresh=1")))
        self.call(action, 409)
        self.assertEqual(self.site.posts, [])

    def test_confirmed_post_once_and_rate_limit_replay(self):
        action = self.action()
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda _: self.send(action), range(2)))
        self.assertEqual(sorted(results), [200, 429])
        self.assertEqual(self.site.posts, [("/contribute/quality/retract", {"retract_token": "example-private"})])
        self.assertIsNone(self.module.primary.cache["data"])

    def send(self, action):
        request = urllib.request.Request(self.url, data=json.dumps(action).encode())
        request.add_header("Content-Type", "application/json")
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                self.assertEqual(json.load(response), {"ok": True, "retracted": True})
                return response.code
        except urllib.error.HTTPError as error:
            error.close()
            return error.code

    def test_false_and_redirect_never_retry(self):
        self.site.success = False
        action = self.action()
        self.call(action, 502)
        self.module.primary.actions.next_attempt = 0
        self.call(action, 409)
        self.start_dashboard(BASE / "server/server.py")
        self.site.status = 302
        self.call(self.action(), 502)
        self.assertFalse(self.site.redirected)
        self.assertEqual(len(self.site.posts), 2)

    def test_upstream_limit_pauses_and_removes_actions(self):
        self.site.status = 429
        for bundled in (False, True):
            if bundled:
                self.start_dashboard(BASE / "server/server.py")
            action = self.action()
            self.call(action, 429)
            self.call(action, 429)
            paused = self.call()
            self.assertEqual(paused["polling"]["state"], "paused")
            self.assertNotIn("action_id", str(paused))
        self.assertEqual(len(self.site.posts), 2)
