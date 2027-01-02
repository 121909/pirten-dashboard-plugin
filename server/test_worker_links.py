"""No live account, upstream calls or interaction with installed dashboards."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import http.client
from http.server import ThreadingHTTPServer
import importlib.util
import json
import os
from pathlib import Path
import tempfile
from threading import Thread
import time
import unittest
from unittest.mock import patch
import uuid

from account import public_snapshot
from retraction import Retractions
from worker_links import BIND, LATE_MS, LIFETIME_MS, LOOKUP, REGISTER, WINDOW_MS, WorkerLinks


ROOT = Path(__file__).resolve().parents[1]


def registration(start, **extra):
    return dict(worker_id="orca_session_id:" + str(uuid.uuid4()),
                dispatch_id="ctx_" + uuid.uuid4().hex[:12],
                dispatched_at_ms=start, **extra)


def row(stamp, users=1, assistants=2):
    return dict(recorded_at=stamp, user_turns=users, assistant_turns=assistants,
                verdict="pending")


def lookup(data):
    return {"worker_id": data["worker_id"]}


class LinkTests(unittest.TestCase):
    def setUp(self):
        self.now = 1_800_000_000_000
        clock = patch("worker_links.now_ms", side_effect=lambda: self.now)
        clock.start()
        self.addCleanup(clock.stop)
        self.links = WorkerLinks()
        self.a = registration(self.now - 1000)

    def results(self, data):
        return self.links.request(LOOKUP, lookup(data))[1]["links"]

    def test_capture_before_register_old_rows_and_repeat(self):
        self.links.observe([row(self.now - 2000), row(self.now - 10)])
        status, match = self.links.request(REGISTER, self.a)
        self.assertEqual((status, match["status"], match["recorded_at_ms"]),
                         (200, "inferred", self.now - 10))
        self.now += LATE_MS + 1000
        self.assertEqual(self.links.request(REGISTER, self.a)[1], match)
        self.assertEqual(self.results(self.a), [match])
        for field in ("dispatched_at_ms", "worker_id"):
            other = registration(self.now)
            self.assertEqual(self.links.request(REGISTER, {**self.a, field: other[field]})[0], 409)
        self.now += LIFETIME_MS
        self.assertEqual(self.results(self.a), [])
        self.assertFalse(self.links.rows)

    def test_concurrent_registration_and_continuation(self):
        with ThreadPoolExecutor(max_workers=6) as pool:
            refs = list(pool.map(lambda _: self.links.request(REGISTER, self.a)[1]["ref"], range(16)))
        self.assertEqual(len(set(refs)), 1)
        self.links.observe([row(self.now - 20)])
        self.assertEqual(self.results(self.a)[0]["status"], "inferred")
        b = registration(self.now - 500)
        self.links.request(REGISTER, b)
        for data in (self.a, b):
            self.assertEqual(self.results(data)[0]["basis"], "ambiguous")
        self.links.request(REGISTER, dict(b, user_turns=2, assistant_turns=3))
        self.links.observe([row(self.now - 10, 2, 3)])
        self.assertEqual(self.results(self.a)[0]["status"], "pending")
        self.links.request(REGISTER, dict(self.a, user_turns=1, assistant_turns=2))
        self.assertEqual(self.links.request(REGISTER, dict(b, user_turns=1, assistant_turns=2))[0], 409)
        for data in (self.a, b):
            self.assertEqual(self.results(data)[0]["basis"], "time_and_turns")
        self.now += WINDOW_MS + 1
        c = registration(self.now - 10)
        c.update(lookup(self.a))
        self.links.request(REGISTER, c)
        self.links.observe([row(self.now)])
        results = self.results(c)
        self.assertEqual(len({r["ref"] for r in results}), 2)
        self.assertEqual([r["status"] for r in results], ["inferred"] * 2)

    def test_retry_preserves_supplemented_turns(self):
        _, first = self.links.request(REGISTER, self.a)
        self.links.observe([row(self.now), row(self.now - 10, 2, 3)])
        supplemented = dict(self.a, user_turns=2, assistant_turns=3)
        code, result = self.links.request(REGISTER, supplemented)
        self.assertEqual((code, result["ref"], result["basis"]),
                         (200, first["ref"], "time_and_turns"))
        self.assertEqual(self.links.request(REGISTER, self.a), (200, result))
        self.assertEqual(self.results(self.a), [result])

    def test_missing_evidence_duplicates_and_late_conflict(self):
        self.links.request(REGISTER, self.a)
        self.links.observe([row(None), row("invalid"), row(self.now - 5000)])
        self.assertEqual(self.results(self.a)[0]["basis"], "no_candidate")
        self.links.observe([row(self.now, None)])
        self.assertEqual(self.results(self.a)[0]["basis"], "missing_turns")
        self.links.observe([row(self.now)])
        self.assertEqual(self.results(self.a)[0]["status"], "inferred")
        self.links.observe([row(self.now), row(self.now)])
        self.links.observe([row(self.now)])
        self.assertEqual(self.results(self.a)[0]["basis"], "ambiguous")
        self.now += WINDOW_MS
        self.links.observe([row(self.now, 3, 4)])
        self.links.request(REGISTER, dict(self.a, user_turns=3, assistant_turns=4))
        self.assertEqual(self.results(self.a)[0]["basis"], "no_candidate")

    def test_losing_competition_evidence_never_upgrades(self):
        self.links.request(REGISTER, self.a)
        b = registration(self.now)
        self.links.request(REGISTER, b)
        self.links.observe([row(self.now)])
        self.now += LIFETIME_MS - 500
        self.assertEqual(self.results(self.a), [])
        self.assertEqual(self.results(b)[0]["status"], "pending")

    def test_iso_time_and_later_captures_can_withdraw_an_inference(self):
        from datetime import datetime, timezone
        iso = datetime.fromtimestamp(self.now / 1000, timezone.utc).isoformat()
        self.links.request(REGISTER, self.a)
        self.links.observe([row(iso)])
        self.assertEqual(self.results(self.a)[0]["status"], "inferred")
        self.links.observe([row(self.now - 150, 1, 4)])
        self.assertEqual(self.results(self.a)[0]["basis"], "ambiguous")
        self.links.request(REGISTER, dict(self.a, user_turns=1, assistant_turns=2))
        self.assertEqual(self.results(self.a)[0]["recorded_at_ms"], self.now)

    def test_capacity_and_validation(self):
        with patch("worker_links.MAX_DISPATCHES", 1), patch("worker_links.MAX_ROWS", 1):
            self.links.request(REGISTER, self.a)
            self.assertEqual(self.links.request(REGISTER, registration(self.now))[0], 429)
            self.links.observe([row(self.now), row(self.now - 1)])
            self.assertEqual(self.results(self.a)[0]["basis"], "incomplete_history")
        for value in [dict(self.a, note="x"), dict(self.a, worker_id=1),
                      dict(self.a, dispatch_id="ctx_invalid"), registration(self.now + 1),
                      registration(self.now - LATE_MS - 1), dict(self.a, user_turns=1),
                      dict(self.a, user_turns=True, assistant_turns=1), [], None]:
            with self.assertRaises(ValueError):
                self.links.request(REGISTER, value)

    def test_short_unclaimed_buffer_and_independent_worker_queries(self):
        self.links.observe([row(self.now)])
        self.assertTrue(self.links.rows)
        self.now += LATE_MS + 1
        self.assertEqual(self.results(self.a), [])
        self.assertFalse(self.links.rows)
        other = registration(self.now)
        self.links.request(REGISTER, other)
        self.assertEqual(self.results(self.a), [])

    def test_registration_and_binding_survive_restart(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "worker-links.json"
            first = WorkerLinks(path)
            first.request(REGISTER, self.a)
            first.observe([row(self.now - 10)])
            binding = {"worker_id": self.a["worker_id"], "dispatch_id": self.a["dispatch_id"],
                       "recorded_at_ms": self.now - 10, "user_turns": 1, "assistant_turns": 2}
            code, result = first.request(BIND, binding)
            self.assertEqual((code, result["status"], result["basis"]),
                             (200, "inferred", "explicit_binding"))

            second = WorkerLinks(path)
            code, restored = second.request(LOOKUP, lookup(self.a))
            self.assertEqual((code, restored["links"]), (200, [result]))
            decorated = [row(self.now - 10)]
            second.annotate(decorated)
            self.assertEqual(decorated[0]["worker_ref"], result["ref"])
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.assertEqual(Path(directory).stat().st_mode & 0o777, 0o700)

    def test_corrupt_state_is_ignored_without_replacement(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "worker-links.json"
            path.write_text("not-json", encoding="utf-8")
            links = WorkerLinks(path)
            self.assertEqual(links.request(LOOKUP, lookup(self.a)), (200, {"links": []}))
            self.assertEqual(path.read_text(encoding="utf-8"), "not-json")
            links.request(REGISTER, self.a)
            self.assertEqual(path.read_text(encoding="utf-8")[0], "{")
            self.assertTrue((path.parent / "worker-links.json.corrupt").is_file())

    def test_expiration_during_restart_is_persisted(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "worker-links.json"
            WorkerLinks(path).request(REGISTER, self.a)
            self.now += LIFETIME_MS + 1
            restored = WorkerLinks(path)
            self.assertEqual(restored.request(LOOKUP, lookup(self.a)), (200, {"links": []}))
            self.assertEqual(restored.dispatches, {})

    def test_explicit_bind_resolves_multiple_temporal_candidates(self):
        self.links.request(REGISTER, self.a)
        target = row(self.now - 10)
        distractor = row(self.now - 20, 2, 3)
        self.links.observe([target, distractor])
        self.assertEqual(self.results(self.a)[0]["basis"], "ambiguous")
        data = {"worker_id": self.a["worker_id"], "dispatch_id": self.a["dispatch_id"],
                "recorded_at_ms": self.now - 10, "user_turns": 1, "assistant_turns": 2}
        code, result = self.links.request(BIND, data)
        self.assertEqual((code, result["status"], result["basis"]),
                         (200, "inferred", "explicit_binding"))
        self.assertEqual(self.links.request(BIND, data), (200, result))
        rows = [target, distractor]
        self.links.annotate(rows)
        self.assertEqual(rows[0]["worker_ref"], result["ref"])
        self.assertNotIn("worker_ref", rows[1])
        self.now += WINDOW_MS + 1
        self.assertEqual(self.results(self.a)[0]["status"], "inferred")

    def test_explicit_bind_reserves_row_from_concurrent_worker(self):
        self.links.request(REGISTER, self.a)
        b = registration(self.now - 1000)
        self.links.request(REGISTER, b)
        self.links.observe([row(self.now - 10)])
        bind = {"worker_id": self.a["worker_id"], "dispatch_id": self.a["dispatch_id"],
                "recorded_at_ms": self.now - 10}
        code, result = self.links.request(BIND, bind)
        self.assertEqual((code, result["status"]), (200, "inferred"))
        self.assertEqual(self.results(b)[0]["basis"], "no_candidate")

    def test_explicit_bind_rejects_missing_or_duplicate_evidence(self):
        self.links.request(REGISTER, self.a)
        missing = {"worker_id": self.a["worker_id"], "dispatch_id": self.a["dispatch_id"],
                   "recorded_at_ms": self.now - 10}
        self.assertEqual(self.links.request(BIND, missing)[0], 409)
        self.links.observe([row(self.now - 10), row(self.now - 10)])
        self.assertEqual(self.links.request(BIND, missing),
                         (409, {"error": "binding_candidate_ambiguous"}))

    def test_private_copy_and_account_reset(self):
        actions = Retractions()
        actions.links.request(REGISTER, self.a)
        raw = {"retractable": [dict(row(self.now), worker_ref="untrusted")]}
        payload = public_snapshot(raw, {})
        actions.update(raw, payload["quality"], {"slot": 1})
        local = actions.view(payload, True)
        ref = local["quality"]["retractable"][0]["worker_ref"]
        self.assertRegex(ref, "^[0-9a-f]{12}$")
        self.assertNotIn("worker_ref", actions.view(payload, False)["quality"]["retractable"][0])
        self.assertNotIn("worker_ref", payload["quality"]["retractable"][0])
        actions.update(raw, payload["quality"], {"slot": 2})
        self.assertFalse(actions.links.request(LOOKUP, lookup(self.a))[1]["links"])

    def test_metadata_and_annotations_drop_conflicting_evidence(self):
        stamp = self.now - 10
        rows = [row(stamp)]
        results = {
            "first": {"ref": "0123456789ab", "status": "inferred",
                       "recorded_at_ms": stamp, "user_turns": 1, "assistant_turns": 2},
            "second": {"ref": "abcdef012345", "status": "inferred",
                        "recorded_at_ms": stamp, "user_turns": 1, "assistant_turns": 2},
        }
        with patch.object(self.links, "_results", return_value=results):
            self.assertEqual(self.links.metadata(rows), {})
            self.links.annotate(rows)
        self.assertNotIn("worker_ref", rows[0])

    def test_metadata_and_annotations_drop_short_code_collision(self):
        stamp = self.now - 10
        rows = [row(stamp)]
        results = {
            "first": {"ref": "0123456789ab", "status": "inferred",
                       "recorded_at_ms": stamp, "user_turns": 1, "assistant_turns": 2},
            "second": {"ref": "0123456789ab", "status": "inferred",
                        "recorded_at_ms": stamp, "user_turns": 1, "assistant_turns": 2},
        }
        with patch.object(self.links, "_results", return_value=results):
            self.assertEqual(self.links.metadata(rows), {})
            self.links.annotate(rows)
        self.assertNotIn("worker_ref", rows[0])


class InertInput:
    """The collector sees an object with no string or network capabilities."""
    def strip(self):
        return self


class IsolatedState(dict):
    def get(self, name, default=None):
        if name in {"user_agent", "username"}:
            return default
        return InertInput()


@contextmanager
def dashboard(path, quality, *, remote=False):
    with tempfile.TemporaryDirectory() as directory, patch.dict(
            os.environ, {"DASH_STATE_DIR": directory, "HOME": directory}, clear=True):
        spec = importlib.util.spec_from_file_location("test_local_dashboard", path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        module.read_creds = lambda *args: IsolatedState()
        calls = []

        def fake_fetch(*args, **kwargs):
            calls.append(1)
            return 200, quality

        module.fetch_json = fake_fetch
        class SimulatedPeer(module.Handler):
            def setup(self):
                super().setup()
                if remote:
                    self.client_address = ("192.0.2.1", self.client_address[1])

        with ThreadingHTTPServer(("127.0.0.1", 0), SimulatedPeer) as server:
            thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01})
            thread.start()

            def call(path, data=None, fields=None):
                client = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=3)
                try:
                    if data is None:
                        client.request("GET", path)
                    else:
                        body = data if type(data) is bytes else json.dumps(data)
                        client.request("POST", path, body, {"Content-Type": "application/json",
                                                            **(fields or {})})
                    reply = client.getresponse()
                    raw = reply.read()
                    return reply.status, json.loads(raw) if reply.status == 200 else {}
                finally:
                    client.close()
            try:
                yield call, calls
            finally:
                server.shutdown()
                thread.join()
                if hasattr(module, "pool"):
                    module.pool.shutdown()


class ServiceTests(unittest.TestCase):
    def test_bind_route_returns_explicit_link_and_decorates_row(self):
        for path in (ROOT / "server.py", ROOT / "server" / "server.py"):
            stamp = int(time.time() * 1000) - 100
            data = registration(stamp - 100)
            quality = {"summary": {}, "retractable": [row(stamp)]}
            binding = {"worker_id": data["worker_id"], "dispatch_id": data["dispatch_id"],
                       "recorded_at_ms": stamp, "user_turns": 1, "assistant_turns": 2}
            with dashboard(path, quality) as (call, calls):
                self.assertEqual(call(REGISTER, data)[0], 200)
                self.assertEqual(call("/api/data?refresh=1")[0], 200)
                code, link = call(BIND, binding)
                self.assertEqual((code, link["status"], link["basis"]),
                                 (200, "inferred", "explicit_binding"))
                code, result = call(LOOKUP, {"worker_id": data["worker_id"]})
                self.assertEqual((code, result["links"][0]), (200, link))
                code, snapshot = call("/api/data")
                self.assertEqual(snapshot["quality"]["retractable"][0]["worker_ref"], link["ref"])

    def test_windows_loopback_is_read_only(self):
        for path in (ROOT / "server.py", ROOT / "server" / "server.py"):
            with dashboard(path, {}) as (call, calls), patch("retraction.sys.platform", "win32"):
                data = registration(int(time.time() * 1000))
                self.assertEqual(call(REGISTER, data)[0], 403)
                self.assertEqual(call(LOOKUP, lookup(data))[0], 403)
                self.assertFalse(calls)

    def test_remote_peer_denied_even_with_loopback_host(self):
        for path in (ROOT / "server.py", ROOT / "server" / "server.py"):
            with dashboard(path, {}, remote=True) as (call, calls):
                data = registration(int(time.time() * 1000))
                self.assertEqual(call(REGISTER, data)[0], 403)
                self.assertEqual(call(LOOKUP, lookup(data))[0], 403)
                self.assertFalse(calls)

    def test_both_services_register_collect_lookup_and_security(self):
        for path in (ROOT / "server.py", ROOT / "server" / "server.py"):
            with self.subTest(path=path.name):
                stamp = int(time.time() * 1000) - 100
                data = registration(stamp - 100)
                quality = {"summary": {}, "retractable": [row(stamp)]}
                with dashboard(path, quality) as (call, calls):
                    for endpoint in (REGISTER, LOOKUP, BIND):
                        for fields in ({"Host": "example.invalid"}, {"Origin": "null"},
                                       {"X-Forwarded-For": "127.0.0.1"}, {"Via": "proxy"},
                                       {"Sec-Fetch-Site": "same-origin"}):
                            self.assertEqual(call(endpoint, data, fields)[0], 403)
                        self.assertEqual(call(endpoint, data, {"Content-Type": "text/plain"})[0], 415)
                        self.assertEqual(call(endpoint, b"{}" + b" " * 511)[0], 400)
                        self.assertEqual(call(endpoint, b'{"x":1,"x":2}')[0], 400)
                        self.assertEqual(call(endpoint, dict(data, extra="x"))[0], 400)
                        self.assertNotEqual(call(endpoint)[0], 200)
                    self.assertFalse(calls)
                    duplicate = (json.dumps(data)[:-1] + ', "worker_id":"' + data["worker_id"] + '"}').encode()
                    self.assertEqual(call(REGISTER, duplicate)[0], 400)
                    code, first = call(REGISTER, data)
                    self.assertEqual(code, 200)
                    self.assertEqual(first["status"], "pending")
                    self.assertEqual(call(LOOKUP, lookup(data))[1]["links"], [first])
                    self.assertFalse(calls)
                    code, snapshot = call("/api/data?refresh=1")
                    self.assertEqual(code, 200)
                    self.assertTrue(calls)
                    before = len(calls)
                    code, result = call(LOOKUP, lookup(data))
                    self.assertEqual(code, 200)
                    link, = result["links"]
                    self.assertEqual(link["status"], "inferred")
                    self.assertEqual(set(link), {"ref", "dispatched_at_ms", "status", "basis",
                                                "recorded_at_ms", "user_turns", "assistant_turns"})
                    self.assertEqual(first["ref"], link["ref"])
                    self.assertEqual(len(calls), before)
                    session = snapshot["quality"]["retractable"][0]
                    self.assertEqual(session["worker_ref"], link["ref"])
                    self.assertEqual(session["verdict"], "pending")
                    self.assertNotIn("action_id", session)
                    self.assertNotIn("worker_ref", json.dumps(snapshot.get("accounts", [])))
                    self.assertNotIn(data["worker_id"], json.dumps(snapshot))
                    self.assertNotIn(data["dispatch_id"], json.dumps(snapshot))


if __name__ == "__main__":
    unittest.main()
