import importlib.util
import unittest
from pathlib import Path
from unittest.mock import patch

from account import recent_all

PASS_NEW = {
    "verdict": "pass", "user_turns": 3, "assistant_turns": 58,
    "reason_label": "", "judged_at": "2026-12-31T08:49:42Z",
    "recorded_at": "2026-12-31T08:49:42Z", "retract_token": "example-pass-secret",
}
PENDING = {
    "verdict": "pending", "user_turns": 2, "assistant_turns": 13,
    "reason_code": "short_trajectory", "reason_label": "助手回复轮数不足",
    "reason_hint": "当前有效历史助手消息为 13 轮，至少需要 15 轮。",
    "adoption": "冷静期内", "judged_at": "",
    "recorded_at": "2026-12-31T08:35:48Z", "pre_retract_status": "pending",
    "retract_hint": "判定中的会话将计入一次未通过。", "retract_token": "example-pending-secret",
}
PASS_OLD = {
    "verdict": "pass", "user_turns": 3, "assistant_turns": 46,
    "reason_label": "", "judged_at": "2026-12-31T08:29:01Z",
    "recorded_at": "2026-12-31T08:29:00Z",
}


class RecentAllTests(unittest.TestCase):
    def test_merges_pending_in_recorded_at_descending_order_without_retract_token(self):
        quality = {
            "recent": [PASS_NEW, PASS_OLD],
            "retractable": [PASS_NEW, PENDING, PASS_OLD],
        }
        merged = recent_all(quality)
        self.assertEqual([r["recorded_at"] for r in merged], [
            "2026-12-31T08:49:42Z", "2026-12-31T08:35:48Z", "2026-12-31T08:29:00Z",
        ])
        self.assertEqual([r["verdict"] for r in merged], ["pass", "pending", "pass"])
        self.assertEqual(merged[1]["reason_label"], "助手回复轮数不足")
        self.assertEqual(merged[1]["adoption"], "冷静期内")
        for item in merged:
            self.assertNotIn("retract_token", item)
        # Upstream recent and retractable dicts are not mutated.
        self.assertIn("retract_token", PASS_NEW)

    def test_dedupes_pending_already_in_recent_and_limits_to_20(self):
        duplicate = dict(PENDING)
        quality = {
            "recent": [PASS_NEW, duplicate] + [dict(PASS_OLD, recorded_at=f"2026-12-30T00:{i:02d}:00Z") for i in range(25)],
            "retractable": [PENDING, duplicate],
        }
        merged = recent_all(quality)
        self.assertEqual(len(merged), 20)
        self.assertEqual(sum(1 for item in merged if item["verdict"] == "pending"), 1)
        self.assertEqual(merged[0]["recorded_at"], "2026-12-31T08:49:42Z")
        self.assertEqual(merged[1]["recorded_at"], "2026-12-31T08:35:48Z")

    def test_unchanged_when_no_pending_and_tolerates_missing_or_invalid_fields(self):
        quality = {"recent": [PASS_OLD, PASS_NEW], "retractable": [PASS_OLD]}
        merged = recent_all(quality)
        self.assertEqual([r["recorded_at"] for r in merged], [
            "2026-12-31T08:49:42Z", "2026-12-31T08:29:00Z",
        ])
        self.assertEqual(recent_all(None), [])
        self.assertEqual(recent_all({}), [])
        messy = recent_all({
            "recent": [None, "bad", {"verdict": "pass"}, {"verdict": "pass", "recorded_at": "not-a-date"}],
            "retractable": [None, {"verdict": "pending", "reason_label": "助手回复轮数不足"}],
        })
        self.assertEqual(len(messy), 3)
        self.assertTrue(all(isinstance(item, dict) for item in messy))


def _load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class ServerPayloadTests(unittest.TestCase):
    def test_both_servers_expose_recent_all_and_preserve_recent(self):
        base = Path(__file__).resolve().parent.parent
        quality_response = {
            "summary": {"pass_rate_pct": 87.5},
            "recent": [dict(PASS_NEW), dict(PASS_OLD)],
            "retractable": [dict(PASS_NEW), dict(PENDING), dict(PASS_OLD)],
        }

        def fake_fetch(path, token, ua, **kwargs):
            if path.startswith("/contribute/quality"):
                return 200, quality_response
            return 200, {"standing": {}}

        root_server = _load_module("root_dashboard_server", base / "server.py")
        local_server = _load_module("local_dashboard_server", base / "server" / "server.py")
        for module in (root_server, local_server):
            with patch.object(module, "read_creds", return_value={"auth_token": "example-pass-token", "user_agent": "test-ua"}), \
                 patch.object(module, "fetch_json", side_effect=fake_fetch), \
                 patch.object(module, "fetch_today_cost", return_value=1.25):
                payload = module.get_data(force=True)
            self.assertTrue(payload["ok"])
            quality = payload["quality"]
            self.assertNotIn("retract_token", str(quality["recent_all"]))
            self.assertEqual([r["recorded_at"] for r in quality["recent_all"][:3]], [
                "2026-12-31T08:49:42Z", "2026-12-31T08:35:48Z", "2026-12-31T08:29:00Z",
            ])
            # Legacy field stays exactly what upstream returned for check-quality.sh.
            self.assertEqual([r["verdict"] for r in quality["recent"]], ["pass", "pass"])
            if module is root_server:
                self.assertNotIn("retract_token", str(payload))
            else:
                self.assertEqual(quality["recent"][0]["retract_token"], "example-pass-secret")


if __name__ == "__main__":
    unittest.main()
