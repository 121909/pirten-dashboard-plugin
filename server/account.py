"""Project Pirten's quality response into the account fields shown by both dashboards."""

import math
import re
from datetime import datetime


TIER_NAMES = {"new": "新号待首检", "S": "S 档", "A": "A 档", "B": "B 档", "C": "C 档", "paused": "暂停续额"}
COMPUTE_LABELS = {
    "flagship": "GPT 新会话优先使用旗舰主力算力池",
    "primary": "GPT 新会话以高配主力算力池为主，自动均衡分流",
    "balanced": "GPT 新会话使用均衡算力池",
    "basic": "GPT 新会话使用基础算力池",
}
REVIEW_LABELS = {
    "review": "暂停续额，待复核",
    "idle": "尚未进入复核",
    "waiting": "等待更多会话后自动复核",
    "pending": "后台自动复核中",
    "retry": "复核将自动重试",
    "approved": "复核通过",
    "stopped": "暂停续额",
}
BENEFIT_LABELS = {
    "standard": "常规模型", "priority": "优先排队", "first": "最高优先队列",
    "flagship": "旗舰模型与高思考优先", "appeal": "申请重审",
    "fast_appeal": "优先重审", "badge": "质量榜勋章",
}
NO_429 = re.compile(
    r"(?:无|未(?:曾)?|没有)\s*(?:(?:触发|出现|收到|遇到|发生)过?\s*)?429|\bno\s+(?:recent\s+)?(?:http\s+)?429",
    re.IGNORECASE,
)
DETECTED_429 = re.compile(r"(?:触发|收到|出现|遇到|发生|记录到)(?:过|了)?\s*429|\b429\b.*\b(?:detected|recorded)\b", re.IGNORECASE)
RESTRICTED = re.compile(r"(?:额度\s*(?:已|暂时)?\s*(?:暂停|耗尽)|停额|\bquota\s+(?:paused|exhausted)\b)", re.IGNORECASE)


def as_dict(value):
    return value if isinstance(value, dict) else {}


def as_text(value):
    if isinstance(value, str):
        return value.strip() or None
    return None


def as_count(value):
    return value if type(value) is int and 0 <= value <= 2**53 - 1 else None


def as_number(value, maximum=2**53 - 1):
    return value if type(value) in (int, float) and 0 <= value <= maximum and math.isfinite(value) else None


def fetch_today_cost(fetch_json, *request_args):
    try:
        status, response = fetch_json(
            "/api/v1/usage/dashboard/stats?timezone=Asia%2FShanghai", *request_args, timeout=2
        )
    except (OSError, ValueError):
        return None
    if status != 200:
        return None
    usage = as_dict(as_dict(response).get("data"))
    actual = as_number(usage.get("today_actual_cost"))
    return actual if actual is not None else as_number(usage.get("today_cost"))


def quota_notice(value):
    quota = as_dict(value)
    status = as_text(quota.get("status"))
    title = as_text(quota.get("title"))
    recovery = as_text(quota.get("recovery"))
    at = as_number(quota.get("at"), 8_640_000_000_000)
    if not (status or title or recovery or at):
        return None

    # The official card uses the occurrence timestamp and historical flag.
    if quota.get("historical") is True:
        state = "historical"
    elif at or DETECTED_429.search(NO_429.sub("", status or "")):
        state = "triggered"
    elif RESTRICTED.search(" ".join(filter(None, (status, title)))):
        state = "restricted"
    elif NO_429.search(status or ""):
        state = "clear"
    else:
        state = "unknown"

    return {
        "state": state,
        "status": status,
        "title": title,
        "at": at or None,
        "recovery": recovery,
    }


def tier_allowance(tier, code, active):
    legacy = as_text(tier.get("legacy_limit"))
    if active is True and legacy:
        if legacy == "unlimited":
            return "首检前继承原额度和并发 · 无每日上限", None
        if legacy == "dynamic":
            return "首检前继承原额度和并发 · 动态调整", None
        return "首检前继承原额度和并发", as_number(tier.get("legacy_base_usd"))
    if active is True and tier.get("basic_unlimited") is True:
        return "GPT 基础算力不限额度", None
    if code in ("paused", "C"):
        return "暂停续额", None
    if code in ("S", "A"):
        return "复核通过后续额", None
    amount = as_number(tier.get("base_usd"))
    return ("累计额度" if code == "new" else "首次基础额度", amount) if amount is not None else (None, None)


def account_tier(value):
    tier = as_dict(value)
    code = as_text(tier.get("tier"))
    if not code:
        return None

    active = tier.get("active")
    status = {True: "生效中", False: "试算 · 现有限额不变"}.get(active) if isinstance(active, bool) else None
    allowance, amount = tier_allowance(tier, code, active)
    compute = as_text(tier.get("compute"))
    compute_label = COMPUTE_LABELS.get(compute)
    if compute_label and tier.get("overflow") is True:
        compute_label += " · 满载时自动切入备用算力池"
    elif compute_label and tier.get("overflow") is False:
        compute_label += " · 满载时请等待，收到 429 后请退避重试"
    review = as_text(tier.get("review_state"))
    entitlements = tier.get("entitlements")
    benefits = []
    if isinstance(entitlements, list):
        benefits = [BENEFIT_LABELS[item] for item in entitlements if isinstance(item, str) and item in BENEFIT_LABELS]

    return {
        "code": code,
        "name": TIER_NAMES.get(code, code),
        "status": status,
        "pass_rate_pct": as_number(tier.get("pass_rate_pct"), 100),
        "passed": as_count(tier.get("passed")),
        "judged": as_count(tier.get("judged")),
        "concurrency": as_count(tier.get("concurrency")),
        "allowance": allowance,
        "allowance_usd": amount,
        "compute": compute_label if active is not False else None,
        "review": REVIEW_LABELS.get(review, review),
        "benefits": benefits,
        "benefits_label": "已解锁" if active is True else "预计权益" if active is False else None,
    }


def public_data(value):
    if isinstance(value, list):
        return [public_data(item) for item in value]
    if not isinstance(value, dict):
        return value
    result = {}
    for key, item in value.items():
        field = key.lower().replace("_", "").replace("-", "")
        if field in ("actionid", "retractionlocal"):
            continue
        if field in ("user", "username", "email", "profile", "credentials", "authorization"):
            continue
        if any(part in field for part in ("token", "cookie", "password", "secret", "apikey")):
            continue
        result[key] = public_data(item)
    return result


def _recorded_timestamp(item):
    value = item.get("recorded_at")
    if not isinstance(value, str) or not value:
        return 0.0
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return 0.0


def recent_all(quality, limit=20):
    """Merge upstream judged `recent` with pending `retractable` items, newest first.

    Upstream `/contribute/quality` only lists judged rows in `recent`, so `quality.recent`
    is left untouched for pass-rate scripts while `quality.recent_all` includes pending.
    """
    quality = as_dict(quality)
    recent = quality.get("recent")
    recent_items = [item for item in recent if isinstance(item, dict)] if isinstance(recent, list) else []
    retractable = quality.get("retractable")
    pending_items = [
        item for item in retractable
        if isinstance(item, dict) and item.get("verdict") == "pending"
    ] if isinstance(retractable, list) else []

    known_times = {item.get("recorded_at") for item in recent_items if item.get("recorded_at")}
    merged = list(recent_items)
    merged.extend(
        item for item in pending_items
        if not item.get("recorded_at") or item.get("recorded_at") not in known_times
    )
    merged.sort(key=_recorded_timestamp, reverse=True)
    return [
        {key: value for key, value in item.items() if key != "retract_token"}
        for item in merged[:max(0, limit)]
    ]


def account_fields(quality):
    quality = as_dict(quality)
    summary = as_dict(quality.get("summary"))
    return {
        "quota_notice": quota_notice(quality.get("quota")),
        "account_tier": account_tier(summary.get("quality_tier")),
    }
