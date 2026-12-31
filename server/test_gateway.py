import io
import json
import os
import tempfile
import threading
import unittest
import urllib.error
from concurrent.futures import ThreadPoolExecutor
from email.message import Message
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import Mock, patch

from gateway import CACHE_SECONDS, GatewayMonitor, parse_snapshot


PRIVATE = Path(__file__).resolve().parent.parent / ".test-private"
NOW = 1798675200
ADMIN = "example-admin-key"
KEY = "example-inference-key"


def fixture():
    return (
        {"accounts": [
            {"id": "demo-id", "provider": "demo", "name": "old-name", "displayName": f"account {ADMIN}",
             "priority": 0, "enabled": True, "available": True, "maxRpm": 23, "maxConcurrent": 3,
             "expiresAt": (NOW + 7200) * 1000, "lowBalance": {"mode": "skip", "threshold": 0.5},
             "limiters": [{"type": "balance", "action": "skip", "threshold": 0.5, "enabled": True}],
             "limiterGroups": [{"action": "skip", "target": "model", "conditions": [
                 {"metric": "remaining", "comparison": "lt", "threshold": 0, "models": ["gpt-6.3-astra"], "sourceId": "private"},
             ]}],
             "rateLimits": {
                 "gpt-6.3-astra": {"at": NOW * 1000, "resetAt": (NOW + 12) * 1000, "status": 429, "code": 6004,
                                   "scope": "model", "kind": "rate_limit", "message": f"untrusted error {ADMIN} {KEY}"},
                 "gpt-6.1-sol": {"at": (NOW - 90) * 1000, "resetAt": (NOW - 12) * 1000, "status": 429, "scope": "model"},
                 "broken": None,
             },
             "endpoint": "secret endpoint", "tokenTail": "secret credential tail"},
            {"id": "backup-id", "provider": "backup", "enabled": True, "available": True},
        ]},
        {"modelsByProvider": {"demo": ["gpt-6.3-astra", "gpt-6.1-sol"], "backup": ["gpt-6.2-sol"]},
         "usableKeyCount": 3,
         "providers": [{"id": "demo", "label": "演示线路"}, {"id": "backup", "label": "备用线路"}, "broken"], "keys": [
            {"key": KEY, "masked": "secret masked tail", "name": "private key name", "enabled": True, "id": "private key id",
             "allowedAccounts": ["demo-id"], "allowedProviders": ["demo"], "allowedModels": ["gpt-6.3-astra", KEY],
             "allowedRoutingGroups": ["example group"], "routingGroupListMode": "deny", "modelListMode": "allow",
             "maxConcurrent": 2, "inFlight": 1,
             "usage": {"daily": {"requests": 24, "tokens": 128, "resetsAt": (NOW + 60) * 1000, "unknown": KEY}},
             "usageLimit": {"daily": {"requests": 30, "tokens": 1000, "private": KEY}, "maxTokens": 3000}},
            {"enabled": False}, {"enabled": True, "expired": True}, {"enabled": True, "usage": {"exceeded": True}},
            {"enabled": True, "expiresAt": (NOW - 1) * 1000},
         ]},
    )


def response(payload, status=200, retry=None):
    fields = Message()
    if retry is not None:
        fields["Retry-After"] = str(retry)
    body = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
    return urllib.error.HTTPError("http://mock.invalid", status, "fake", fields, io.BytesIO(body))


class SnapshotTests(unittest.TestCase):
    def test_account_and_key_allowlists(self):
        accounts, keys = fixture()
        data = parse_snapshot(accounts, keys, ADMIN, NOW)
        self.assertEqual(data["usableKeyCount"], 3)
        self.assertEqual(data["providerNames"], {"backup": "备用线路", "demo": "演示线路"})
        self.assertEqual(len(data["keys"]), 1)
        key, = data["keys"]
        self.assertEqual(key["label"], "Key #1")
        self.assertEqual(key["allowedAccounts"], ["demo-id"])
        self.assertEqual(key["allowedModels"], ["gpt-6.3-astra", "[已脱敏]"])
        self.assertEqual(key["allowedProviders"], ["demo"])
        self.assertEqual(key["allowedRoutingGroups"], ["example group"])
        self.assertEqual(key["routingGroupListMode"], "deny")
        self.assertEqual(key["usage"]["daily"], {"requests": 24, "tokens": 128, "resetsAt": NOW + 60})
        self.assertEqual(key["usageLimit"], {"daily": {"requests": 30, "tokens": 1000}, "maxTokens": 3000})
        account = data["accounts"][0]
        self.assertEqual(account["name"], "accoun***")
        self.assertEqual(account["expiresAt"], NOW + 7200)
        self.assertEqual(account["lowBalance"]["threshold"], 0.5)
        self.assertEqual(account["limiterGroups"][0]["conditions"][0]["threshold"], 0)
        self.assertEqual([item["state"] for item in account["rateLimits"]], ["active", "historical"])
        self.assertEqual([item["state"] for item in data["gptModels"]], ["limited", "candidate", "candidate"])
        serialized = json.dumps(data)
        for private in (ADMIN, KEY, "secret endpoint", "secret masked tail", "secret credential tail",
                        "private key name", "private key id", "untrusted error"):
            self.assertNotIn(private, serialized)

    def test_account_names_are_private_in_snapshot_candidates_and_lists(self):
        names = ['1234', 'abcxy', '123****7890', 'abcdef123456', '😀你好世界']
        rows = [{'id': name, 'name': name, 'provider': 'demo'} for name in names]
        data = parse_snapshot({'accounts': rows}, {
            'modelsByProvider': {'demo': ['gpt-6.3-astra']},
            'keys': [{'enabled': True, 'allowedAccounts': names}],
        }, ADMIN, NOW)
        self.assertTrue(data['accountNamesMasked'])
        expected = ['1234', 'abc***', '123***', 'abcdef***', '😀你好***']
        self.assertEqual([row['name'] for row in data['accounts']], expected)
        self.assertEqual([row['name'] for row in data['gptModels'][0]['accounts']], expected)
        for name in names[1:]:
            self.assertNotIn(name, json.dumps(data, ensure_ascii=False))

    def test_provider_names_prefer_keys_labels_and_fall_back_to_custom_or_id(self):
        accounts = {"accounts": [{"provider": "custom-a"}, {"provider": "custom-b"}, {"provider": "custom-c"}]}
        keys = {"modelsByProvider": {"custom-a": ["gpt-6.3-astra"], "custom-d": []},
                "providers": [{"id": "custom-a", "label": ""}, {"id": "custom-b", "label": "取名B"}, "broken"]}
        custom = {"providers": [{"id": "custom-a", "name": "自定义A"}, {"id": "custom-b", "name": "名字B"},
                                {"id": "custom-c", "name": "名字C"}, {"id": "custom-c", "name": ""}]}
        data = parse_snapshot(accounts, keys, ADMIN, NOW, custom)
        self.assertEqual(data["providerNames"],
                         {"custom-a": "自定义A", "custom-b": "取名B", "custom-c": "名字C", "custom-d": "custom-d"})
        self.assertEqual(parse_snapshot(accounts, keys, ADMIN, NOW)["providerNames"],
                         {"custom-a": "custom-a", "custom-b": "取名B", "custom-c": "custom-c", "custom-d": "custom-d"})
        keys["keys"] = [{"enabled": True, "allowedProviders": ["custom-e"]}]
        self.assertEqual(parse_snapshot(accounts, keys, ADMIN, NOW, custom)["providerNames"],
                         {"custom-a": "自定义A", "custom-b": "取名B", "custom-c": "名字C",
                          "custom-d": "custom-d", "custom-e": "custom-e"})

    def test_missing_and_mistyped_fields_are_unknown_not_available(self):
        data = parse_snapshot({"accounts": [{"provider": "demo", "maxRpm": True, "name": {}, "rateLimits": []}]}, {
            "keys": [{"enabled": True, "usage": [], "allowedModels": {}, "usageLimit": float("nan")}],
            "modelsByProvider": {"demo": ["gpt-6.3-astra", None], "invalid": 42},
        }, ADMIN, NOW)
        self.assertEqual(data["modelsByProvider"], {"demo": ["gpt-6.3-astra"], "invalid": []})
        self.assertIsNone(data["accounts"][0]["maxRpm"])
        self.assertIsNone(data["usableKeyCount"])
        self.assertIsNone(data["keys"][0]["usageLimit"])
        self.assertEqual(data["keys"][0]["usage"], {})
        self.assertEqual([item["state"] for item in data["gptModels"]], ["unknown", "unmapped", "unmapped"])
        self.assertEqual(parse_snapshot({}, {}, ADMIN, NOW)["accounts"], [])

    def test_account_limit_expiration_and_partial_routing(self):
        accounts, keys = fixture()
        accounts["accounts"][0]["rateLimits"]["account"] = {"scope": "account", "resetAt": NOW + 10}
        keys["modelsByProvider"]["backup"].append("gpt-6.3-astra")
        data = parse_snapshot(accounts, keys, ADMIN, NOW)
        self.assertEqual([item["state"] for item in data["gptModels"]], ["candidate", "candidate", "limited"])
        accounts["accounts"][0]["expiresAt"] = NOW
        data = parse_snapshot(accounts, keys, ADMIN, NOW)
        self.assertEqual(data["gptModels"][2]["state"], "unavailable")


class MonitorTests(unittest.TestCase):
    def setUp(self):
        PRIVATE.mkdir(mode=0o700, exist_ok=True)
        folder = tempfile.TemporaryDirectory(dir=PRIVATE)
        self.addCleanup(folder.cleanup)
        self.state = Path(folder.name)
        env = patch.dict(os.environ, {"AGENT2API_URL": "https://mock.invalid", "AGENT2API_KEY": ADMIN}, clear=True)
        env.start()
        self.addCleanup(env.stop)
        self.now = NOW
        self.opener = Mock()
        self.monitor = GatewayMonitor(self.state, clock=lambda: self.now, opener=self.opener)

    def mock_success(self):
        self.opener.open.side_effect = [response({"success": True, "data": payload}) for payload in fixture()]

    def test_read_only_and_concurrent_requests_share_snapshot(self):
        self.mock_success()
        with ThreadPoolExecutor(max_workers=8) as executor:
            snapshots = list(executor.map(lambda unused: self.monitor.get(), range(12)))
        calls = self.opener.open.call_args_list
        self.assertEqual([call.args[0].selector for call in calls], ["/api/accounts", "/api/keys"])
        for call in calls:
            self.assertEqual(call.args[0].get_method(), "GET")
            self.assertTrue(call.args[0].get_header("Authorization") == f"Bearer {ADMIN}")
        self.assertEqual(sum(not snapshot["cached"] for snapshot in snapshots), 1)
        self.assertTrue(all(snapshot["ok"] for snapshot in snapshots))

    def test_provider_names_fetch_custom_providers_only_when_keys_labels_missing(self):
        accounts, keys = fixture()
        keys["providers"] = [{"id": "demo", "label": "演示线路"}]
        custom = {"providers": [{"id": "backup", "name": "备用线路"}]}
        self.opener.open.side_effect = [response({"success": True, "data": payload})
                                        for payload in (accounts, keys, custom)]
        data = self.monitor.get()
        self.assertTrue(data["ok"])
        self.assertEqual(data["providerNames"], {"backup": "备用线路", "demo": "演示线路"})
        calls = self.opener.open.call_args_list
        self.assertEqual([call.args[0].selector for call in calls],
                         ["/api/accounts", "/api/keys", "/api/custom-providers"])
        self.now += CACHE_SECONDS - 1
        self.assertEqual(self.monitor.get(), {**data, "cached": True})
        self.assertEqual(self.opener.open.call_count, 3)

    def test_custom_providers_failure_keeps_snapshot_with_id_fallback(self):
        accounts, keys = fixture()
        keys.pop("providers")
        self.opener.open.side_effect = [response({"success": True, "data": accounts}),
                                        response({"success": True, "data": keys}),
                                        urllib.error.URLError("fake custom failure")]
        data = self.monitor.get()
        self.assertTrue(data["ok"])
        self.assertEqual(data["providerNames"], {"backup": "backup", "demo": "demo"})
        self.assertEqual(self.monitor.get(), {**data, "cached": True})
        self.assertEqual(self.opener.open.call_count, 3)

    def test_custom_providers_not_fetched_when_keys_labels_cover_all_providers(self):
        self.mock_success()
        data = self.monitor.get()
        self.assertTrue(data["ok"])
        self.assertEqual(data["providerNames"], {"backup": "备用线路", "demo": "演示线路"})
        self.assertEqual([call.args[0].selector for call in self.opener.open.call_args_list],
                         ["/api/accounts", "/api/keys"])

    def test_gateway_unreachable_has_no_provider_names_or_secrets(self):
        self.opener.open.side_effect = urllib.error.URLError("fake network failure")
        data = self.monitor.get()
        self.assertFalse(data["ok"])
        self.assertNotIn("providerNames", data)
        self.assertNotIn(ADMIN, json.dumps(data))

    def test_429_on_second_request_keeps_snapshot_and_respects_hint(self):
        self.mock_success()
        before = self.monitor.get()
        self.now += CACHE_SECONDS
        self.opener.open.side_effect = [response({"data": {"accounts": []}}), response(b"busy", 429, retry=240)]
        paused = self.monitor.get()
        self.assertEqual(paused["polling"], {"state": "paused", "reason": "rate_limited", "resume_at": self.now + 240})
        self.assertEqual(paused["accounts"], before["accounts"])
        self.assertTrue(paused["cached"])
        self.now += 239
        self.assertEqual(self.monitor.get(), paused)
        self.assertEqual(self.opener.open.call_count, 4)
        self.now += 1
        self.mock_success()
        self.assertEqual(self.monitor.get()["polling"]["state"], "active")

    def test_unreachable_backoff_repeated_and_reset_after_success(self):
        self.opener.open.side_effect = urllib.error.URLError("fake network failure")
        for delay in (60, 120, 240, 480, 900, 900):
            paused = self.monitor.get()
            self.assertFalse(paused["ok"])
            self.assertEqual(paused["polling"]["reason"], "unreachable")
            self.assertEqual(paused["polling"]["resume_at"], self.now + delay)
            self.now += delay - 1
            self.assertEqual(self.monitor.get(), paused)
            self.now += 1
        self.assertEqual(self.opener.open.call_count, 6)
        self.mock_success()
        self.assertTrue(self.monitor.get()["ok"])
        self.now += CACHE_SECONDS
        self.opener.open.side_effect = urllib.error.URLError("fake network failure")
        self.assertEqual(self.monitor.get()["polling"]["resume_at"], self.now + 60)

    def test_error_codes_and_invalid_bodies(self):
        cases = [(response({"message": ADMIN}, status), "unauthorized", 300) for status in (401, 403)]
        cases += [(response({"message": ADMIN}, 500), "upstream_error", 60),
                  (response(b"broken gateway page", 429), "rate_limited", 60),
                  (response(b"not-json"), "invalid_response", 60),
                  (response({"success": False, "message": ADMIN}), "invalid_response", 60)]
        for upstream, reason, backoff in cases:
            with self.subTest(reason=reason):
                monitor = GatewayMonitor(self.state, clock=lambda: self.now, opener=self.opener)
                self.opener.open.side_effect = [upstream]
                self.opener.open.reset_mock()
                data = monitor.get()
                self.assertEqual(data["polling"]["reason"], reason)
                self.assertEqual(data["polling"]["resume_at"], self.now + backoff)
                self.assertNotIn(ADMIN, json.dumps(data))
                self.assertEqual(monitor.get(), data)
                self.assertEqual(self.opener.open.call_count, 1)

    def test_key_permissions_and_configurable_path(self):
        custom = self.state / "custom.key"
        custom.write_text(ADMIN, encoding="utf-8")
        with patch.dict(os.environ, {"AGENT2API_KEY": "", "AGENT2API_KEY_FILE": str(custom)}):
            if os.name == "posix":
                custom.chmod(0o644)
                self.assertEqual(self.monitor.get()["polling"]["reason"], "not_configured")
                self.opener.open.assert_not_called()
                self.now += 300
            custom.chmod(0o600)
            self.mock_success()
            self.assertTrue(self.monitor.get()["ok"])

    def test_real_http_client_does_not_forward_credentials_to_redirect(self):
        paths = []

        class RedirectHandler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                paths.append(self.path)
                self.send_response(302)
                self.send_header("Location", "/redirected")
                self.end_headers()

        with ThreadingHTTPServer(("127.0.0.1", 0), RedirectHandler) as server:
            worker = threading.Thread(target=server.serve_forever)
            worker.start()
            try:
                with patch.dict(os.environ, {"AGENT2API_URL": f"http://127.0.0.1:{server.server_port}"}):
                    monitor = GatewayMonitor(self.state, clock=lambda: self.now)
                    self.assertEqual(monitor.get()["polling"]["reason"], "upstream_error")
                self.assertEqual(paths, ["/api/accounts"])
            finally:
                server.shutdown()
                worker.join()
