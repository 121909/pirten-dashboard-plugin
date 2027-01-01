import json
import unittest
from unittest.mock import Mock

from account import account_fields, account_tier, fetch_today_cost, public_snapshot, quota_notice


class AccountFieldsTests(unittest.TestCase):
    def test_today_cost_prefers_actual_cost_including_zero(self):
        fetch = Mock(return_value=(200, {"data": {"today_actual_cost": 0, "today_cost": 3.25}}))
        self.assertEqual(fetch_today_cost(fetch), 0)
        fetch.assert_called_once_with("/api/v1/usage/dashboard/stats?timezone=Asia%2FShanghai", timeout=2)

    def test_today_cost_tolerates_missing_fields_and_failed_requests(self):
        cases = [
            (200, {"data": {"today_cost": 2.125}}, 2.125),
            (200, {"data": {"today_actual_cost": "invalid", "today_cost": 2}}, 2),
            (200, {"data": {"today_actual_cost": -1, "today_cost": True}}, None),
            (200, {"data": {}}, None),
            (200, None, None),
            (503, {}, None),
        ]
        for status, response, expected in cases:
            with self.subTest(status=status, response=response):
                self.assertEqual(fetch_today_cost(Mock(return_value=(status, response))), expected)
        for error in (TimeoutError, ValueError):
            self.assertIsNone(fetch_today_cost(Mock(side_effect=error)))

    def test_quota_uses_event_timestamp_history_and_status_wording(self):
        cases = [
            ({"status": "额度状态 · 近期无 429 记录"}, "clear"),
            ({"status": "本周未触发过 429"}, "clear"),
            ({"status": "额度状态 · 近期触发过 429"}, "triggered"),
            ({"status": "额度状态 · 已拦截请求", "at": 1_700_000_000, "recovery": "次日恢复"}, "triggered"),
            ({"status": "额度状态 · 历史记录", "at": 1_700_000_000, "historical": True}, "historical"),
            ({"status": "额度暂时暂停，请等待恢复"}, "restricted"),
            ({"status": "额度状态 · 等待更新"}, "unknown"),
        ]
        for quota, state in cases:
            with self.subTest(state=state):
                result = quota_notice(quota)
                self.assertEqual(result["state"], state)
                for key in ("status", "at", "recovery"):
                    self.assertEqual(result[key], quota.get(key))

    def test_tier_uses_sample_counts_and_inherited_usd(self):
        raw = {
            "tier": "new", "active": True, "pass_rate_pct": 62.5, "passed": 5, "judged": 8,
            "concurrency": 2, "legacy_limit": "trial", "legacy_base_usd": 6, "base_usd": 0,
            "compute": "flagship", "overflow": True, "review_state": "idle",
            "entitlements": ["standard", "unrecognized"],
        }
        result = account_fields({"summary": {"quality_tier": raw, "pass_rate_pct": 90}})["account_tier"]
        self.assertEqual(result, {
            "code": "new", "name": "新号待首检", "status": "生效中",
            "pass_rate_pct": 62.5, "passed": 5, "judged": 8, "concurrency": 2,
            "allowance": "首检前继承原额度和并发", "allowance_usd": 6,
            "compute": "GPT 新会话优先使用旗舰主力算力池 · 满载时自动切入备用算力池",
            "review": "尚未进入复核", "benefits": ["常规模型"], "benefits_label": "已解锁",
        })
        self.assertIsNone(account_tier(dict(raw, legacy_limit="unlimited"))["allowance_usd"])
        preview = account_tier(dict(raw, tier="B", active=False, base_usd=3.5))
        self.assertEqual(preview["status"], "试算 · 现有限额不变")
        self.assertEqual(preview["allowance_usd"], 3.5)
        self.assertIsNone(preview["compute"])

    def test_missing_and_invalid_fields_are_optional(self):
        self.assertEqual(account_fields(None), {"quota_notice": None, "account_tier": None})
        self.assertEqual(account_fields({"quota": [], "summary": "invalid"}), account_fields(None))
        result = account_tier({
            "tier": "A", "active": [], "pass_rate_pct": float("nan"), "passed": True,
            "judged": -1, "concurrency": "1", "compute": {}, "entitlements": [None, [], "future"],
        })
        self.assertEqual(result["name"], "A 档")
        for key in ("status", "pass_rate_pct", "passed", "judged", "concurrency", "compute", "allowance_usd", "review"):
            self.assertIsNone(result[key])
        self.assertEqual(result["benefits"], [])

    def test_public_snapshot_projects_nested_scalars_and_bounds_secondary_history(self):
        marker = object()
        private = dict.fromkeys(("internal_params", "coo" + "kie", "access" + "_token",
                                 "action_id", "retraction_local"), marker)
        row = {
            **private, "verdict": "pass", "user_turns": 2, "assistant_turns": 16,
            "can_retract": True, "retract_hint": "unused",
            "recorded_at": "2026-12-31T08:49:42Z", "judged_at": private, "adoption": private,
            "reason_label": "public", "all_reasons": [{**private, "label": "public", "hint": private}],
        }
        quality = {
            **private, "summary": {**private, "passed": 5, "failed": private, "pass_rate_pct": 80,
                                   "quality_tier": {**private, "tier": "A"}},
            "recent": [row] * 25, "retractable": [row] * 25, "recent_all": [private],
            "quota": {**private, "status": "近期无 429 记录"}, "reason_counts": [private],
        }
        status = {**private, "standing": {**private, "parallel": 3, "suspended": False}}
        for primary in (False, True):
            data = public_snapshot(quality, status, primary=primary)
            self.assertNotRegex(json.dumps(data), "internal_params|action_id|retraction_local|can_retract|retract_hint")
            self.assertEqual("reason_counts" in data["quality"], primary)
            public = data["quality"]
            self.assertEqual(public["summary"]["passed"], 5)
            self.assertEqual(data["status"]["standing"]["parallel"], 3)
            self.assertEqual(data["quota_notice"]["state"], "clear")
            self.assertEqual(data["account_tier"]["name"], "A 档")
            self.assertEqual(len(public["recent"]), 20)
            self.assertEqual(len(public["recent_all"]), 20)
            self.assertEqual(len(public["retractable"]), 25 if primary else 20)
            self.assertEqual(public["recent_all"][0]["all_reasons"][0]["label"], "public")
