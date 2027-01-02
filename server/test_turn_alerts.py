import json
import tempfile
import threading
import time
import unittest
import uuid
from pathlib import Path

from turn_alerts import AlertThresholds, TurnAlertNotifier
from worker_links import REGISTER, WorkerLinks


class Response:
    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def read(self, amount=-1):
        return b"{}"


class TurnAlertTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(self.directory.name)
        self.webhook = self.root / "notify-webhook.url"
        self.webhook.write_text("http://127.0.0.1:1/notify\n", encoding="utf-8")
        self.calls = []
        self.ready = threading.Event()

        def opener(request, timeout):
            self.calls.append((request, timeout))
            self.ready.set()
            return Response()

        self.notifier = TurnAlertNotifier(
            self.root, webhook_file=self.webhook, opener=opener,
            thresholds=AlertThresholds(), timeout=4,
        )
        # A real service primes its first quality snapshot as a startup
        # baseline.  Prime an empty snapshot here so each test exercises a
        # session appearing after startup.
        self.assertEqual(self.notifier.notify([]), 0)

    def tearDown(self):
        self.directory.cleanup()

    def row(self, assistants=66):
        return {"recorded_at": "2027-01-02T12:00:00Z", "user_turns": 20,
                "assistant_turns": assistants, "action_id": "private-action"}

    def wait(self, count=1):
        self.assertTrue(self.ready.wait(1))
        deadline = time.monotonic() + 1
        while len(self.calls) < count and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertEqual(len(self.calls), count)
        return json.loads(self.calls[-1][0].data)

    def test_threshold_payload_and_duplicate_suppression(self):
        self.assertEqual(self.notifier.notify([self.row()], "primary"), 1)
        payload = self.wait()
        self.assertEqual(payload["kind"], "near_sweet_entry")
        self.assertEqual(payload["threshold"], 75)
        self.assertEqual(payload["assistant_turns"], 66)
        self.assertEqual(payload["user_turns"], 20)
        self.assertEqual(payload["account_id"], "primary")
        self.assertNotIn("action_id", json.dumps(payload))
        self.assertEqual(self.notifier.notify([self.row(70)], "primary"), 0)

    def test_limit_and_invalid_url_are_quiet(self):
        self.assertEqual(self.notifier.notify([self.row(85)]), 2)
        self.wait(2)
        self.assertEqual({json.loads(request.data)["kind"] for request, _ in self.calls},
                         {"sweet_entry", "near_limit"})
        first = json.loads(self.calls[0][0].data)
        self.assertEqual(first["kind"], "near_limit")
        self.assertEqual(first["threshold"], 100)
        self.webhook.write_text("not-a-url\n", encoding="utf-8")
        self.assertEqual(self.notifier.notify([self.row(100)]), 0)

    def test_webhook_failure_does_not_raise_or_block(self):
        self.notifier.opener = lambda *args, **kwargs: (_ for _ in ()).throw(OSError("private"))
        started = time.monotonic()
        self.assertEqual(self.notifier.notify([self.row()]), 1)
        self.assertLess(time.monotonic() - started, 0.5)

    def test_persisted_digest_suppresses_after_restart(self):
        self.assertEqual(self.notifier.notify([self.row()], "primary"), 1)
        self.wait()
        second_calls = []
        second = TurnAlertNotifier(
            self.root, webhook_file=self.webhook,
            opener=lambda request, timeout: second_calls.append(request) or Response(),
        )
        self.assertEqual(second.notify([self.row(70)], "primary"), 0)
        self.assertEqual(second_calls, [])
        self.assertEqual((self.root / "notify-alerts.json").stat().st_mode & 0o777, 0o600)

    def test_startup_baseline_skips_old_terminal_rows(self):
        old = self.row(120)
        old["recorded_at"] = time.time() - 3600
        old["judged_at"] = "2027-01-01T00:00:00Z"
        self.assertEqual(self.notifier.notify([old]), 0)
        self.assertEqual(self.calls, [])

    def test_active_row_alerts_when_it_crosses_threshold_once(self):
        row = self.row(64)
        row["recorded_at"] = time.time()
        self.assertEqual(self.notifier.notify([row]), 0)
        row["assistant_turns"] = 66
        self.assertEqual(self.notifier.notify([row]), 1)
        self.wait()
        row["assistant_turns"] = 70
        self.assertEqual(self.notifier.notify([row]), 0)

    def test_active_window_can_be_configured(self):
        old = self.row(120)
        old["recorded_at"] = time.time() - 61
        old["judged_at"] = "2027-01-01T00:00:00Z"
        narrow = TurnAlertNotifier(
            self.root, webhook_file=self.webhook, opener=lambda request, timeout: Response(),
            active_window=60,
        )
        narrow.notify([])
        self.assertEqual(narrow.notify([old]), 0)
        wide = TurnAlertNotifier(
            self.root, webhook_file=self.webhook, opener=lambda request, timeout: Response(),
            active_window=120,
        )
        wide.notify([])
        self.assertEqual(wide.notify([old]), 2)

    def test_inferred_worker_metadata_is_added_without_private_fields(self):
        links = WorkerLinks()
        now = int(time.time() * 1000)
        registration = {
            "worker_id": "orca_session_id:" + str(uuid.uuid4()),
            "dispatch_id": "ctx_" + uuid.uuid4().hex[:12],
            "dispatched_at_ms": now - 100,
        }
        links.request(REGISTER, registration)
        row = self.row()
        row["recorded_at"] = now
        links.observe([row])
        self.assertEqual(self.notifier.notify([row], "primary", links), 1)
        payload = self.wait()
        self.assertRegex(payload["worker_ref"], r"^[0-9a-f]{12}$")
        self.assertEqual(payload["dispatch_id"], registration["dispatch_id"])
        self.assertNotIn("worker_id", payload)

    def test_sweet_entry_is_independent_and_crossing_is_once(self):
        row = self.row(64)
        self.assertEqual(self.notifier.notify([row]), 0)
        row["assistant_turns"] = 66
        self.assertEqual(self.notifier.notify([row]), 1)
        self.assertEqual(self.wait()["kind"], "near_sweet_entry")
        row["assistant_turns"] = 75
        self.assertEqual(self.notifier.notify([row]), 1)
        self.assertEqual(self.wait(2)["kind"], "sweet_entry")
        row["assistant_turns"] = 80
        self.assertEqual(self.notifier.notify([row]), 0)

    def test_partial_worker_link_is_not_routed(self):
        payload = self.notifier._candidate(
            self.row(75), "primary", {"dispatch_id": "ctx_0123456789ab"}, "sweet_entry")
        self.assertNotIn("dispatch_id", payload)
        self.assertNotIn("worker_ref", payload)

    def test_delayed_unique_worker_link_routes_fresh_event_once(self):
        class DelayedLinks:
            def __init__(self):
                self.dispatches = {"ctx_0123456789ab": object()}
                self.ready = False

            def metadata(self, rows):
                if not self.ready:
                    return {}
                return {0: {"worker_ref": "0123456789ab",
                            "dispatch_id": "ctx_0123456789ab"}}

        links = DelayedLinks()
        row = self.row(66)
        self.assertEqual(self.notifier.notify([row], "primary", links), 0)
        self.assertEqual(self.calls, [])
        links.ready = True
        row["assistant_turns"] = 67
        self.assertEqual(self.notifier.notify([row], "primary", links), 0)
        row["assistant_turns"] = 66
        self.assertEqual(self.notifier.notify([row], "primary", links), 1)
        payload = self.wait()
        self.assertEqual(payload["worker_ref"], "0123456789ab")
        self.assertEqual(payload["dispatch_id"], "ctx_0123456789ab")
        self.assertEqual(self.notifier.notify([row], "primary", links), 0)


if __name__ == "__main__":
    unittest.main()
