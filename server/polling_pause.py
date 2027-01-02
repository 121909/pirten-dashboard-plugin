"""Recognize an upstream rate limit and choose the next probe time."""

import json
import math
import re
import tempfile
import time
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path
from typing import NamedTuple


BEIJING = timezone(timedelta(hours=8))
RETRY_BACKOFF = 60
TEMPORARY_CODES = {"429", "rate_limit", "rate_limited", "rate_limit_exceeded", "too_many_requests"}
QUOTA_CODES = {
    "quota_exhausted", "quota_exceeded", "insufficient_quota", "daily_quota_exhausted",
    "daily_quota_exceeded", "daily_limit_exceeded", "daily_quota_used_up",
}
RATE_LIMIT_MESSAGE = re.compile(
    r"^(?:too many requests|rate[ _-]?limit(?:ed| exceeded| reached)|insufficient quota|"
    r"(?:daily )?(?:quota|quota limit|daily limit) (?:has been |is )?(?:exceeded|exhausted|used up|reached)|"
    r"(?:今日|每日|当日|当天)?(?:请求|使用|调用)?(?:额度|配额)(?:已|已经)?(?:用尽|耗尽|用完|不足)|"
    r"请求(?:过于)?频繁|请求次数过多|(?:达到|超过)(?:今日|每日|当日|当天)?(?:额度|配额)(?:上限)?|"
    r"(?:已)?触发(?:请求)?限流)(?:\b|[，。；：、！ ]|$)",
    re.IGNORECASE,
)
MAX_TIMESTAMP = 253402300799  # Last whole Unix second representable as an ISO year.


class RateLimit(NamedTuple):
    resume_at: float
    source: str


class UpstreamRateLimited(Exception):
    def __init__(self, limit: RateLimit):
        super().__init__("Upstream rate limit")
        self.limit = limit


def _number(value):
    if type(value) not in (int, float, str):
        return None
    try:
        number = float(value)
    except (ValueError, OverflowError):
        return None
    return number if math.isfinite(number) and number >= 0 else None


def normalize_timestamp(value):
    number = _number(value)
    if number is not None:
        return number / 1000 if number >= 1e12 else number
    if not isinstance(value, str):
        return None
    try:
        date = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError:
        try:
            date = parsedate_to_datetime(value)
        except (ValueError, OverflowError):
            return None
    try:
        return (date if date.tzinfo else date.replace(tzinfo=BEIJING)).timestamp()
    except (ValueError, OverflowError, OSError):
        return None


def _retry_after(value, now):
    number = _number(value)
    if number is not None:
        return now + max(1, number) if number else None
    return normalize_timestamp(value)


def _error_objects(payload, status):
    if not isinstance(payload, dict):
        return []
    objects = [payload]
    for key in ("error", "detail"):
        if isinstance(payload.get(key), dict):
            objects.append(payload[key])
    if status >= 400 or payload.get("ok") is False or payload.get("success") is False:
        if isinstance(payload.get("data"), dict):
            objects.append(payload["data"])
    return objects


def _limit_kind(objects, status):
    if status == 429:
        return "temporary"
    quota = False
    for obj in objects:
        for key in ("code", "error_code", "type", "status", "status_code", "error"):
            value = str(obj.get(key, "")).strip().lower().replace("-", "_").replace(" ", "_")
            if value in TEMPORARY_CODES:
                return "temporary"
            if value in QUOTA_CODES:
                quota = True
        for key in ("message", "msg", "error", "detail", "raw"):
            value = obj.get(key)
            if not isinstance(value, str) or (key == "raw" and status < 400):
                continue
            match = RATE_LIMIT_MESSAGE.match(value.strip())
            if match:
                if not re.search(r"quota|daily limit|额度|配额", match.group(), re.I):
                    return "temporary"
                quota = True
    return "quota" if quota else None


def rate_limit(status, payload, response_headers, now, *, fallback_seconds=None):
    objects = _error_objects(payload, status)
    kind = _limit_kind(objects, status)
    if not kind:
        return None

    # Check response retry hints before reset timestamps. A stale or malformed
    # timestamp cannot suppress another usable hint or the fallback.
    hints = [("retry_after", _retry_after(response_headers.get("Retry-After"), now))]
    for obj in objects:
        for key in ("retry_after", "retryAfter"):
            hints.append(("retry_after", _retry_after(obj.get(key), now)))
    hints.extend([
        ("upstream_reset", normalize_timestamp(response_headers.get("X-RateLimit-Reset"))),
        ("upstream_reset", _retry_after(response_headers.get("RateLimit-Reset"), now)),
    ])
    for obj in objects:
        for key in ("reset_at", "resetAt", "reset_time", "resetTime", "quota_reset_at", "quotaResetAt",
                    "rate_limit_reset", "resume_at"):
            hints.append(("upstream_reset", normalize_timestamp(obj.get(key))))
    for source, resume_at in hints:
        if resume_at is not None and now < resume_at <= MAX_TIMESTAMP:
            return RateLimit(resume_at, source)

    if kind == "temporary" and fallback_seconds is None:
        fallback_seconds = RETRY_BACKOFF
    if fallback_seconds is not None:
        return RateLimit(now + fallback_seconds, "retry_backoff")
    tomorrow = datetime.fromtimestamp(now, BEIJING) + timedelta(days=1)
    return RateLimit(tomorrow.replace(hour=0, minute=0, second=0, microsecond=0).timestamp(), "beijing_midnight")


def load_pause(path):
    try:
        saved = json.loads(path.read_text(encoding="utf-8"))
        deadline = saved["resume_at"]
        source = saved["source"]
        if type(deadline) in (int, float) and 0 < deadline <= MAX_TIMESTAMP and source in (
            "retry_after", "upstream_reset", "beijing_midnight", "retry_backoff",
        ):
            # Older releases also used midnight for plain 429s. Only retain a
            # long wait when the writer explicitly identified quota exhaustion.
            if source == "beijing_midnight" and saved.get("quota") is not True:
                limit = RateLimit(min(deadline, time.time() + RETRY_BACKOFF), "retry_backoff")
                save_pause(path, limit)
                return limit
            return RateLimit(deadline, source)
    except FileNotFoundError:
        return None
    except (OSError, ValueError, TypeError, KeyError):
        pass
    print("Could not load the saved Pirten polling pause", flush=True)
    return None


def save_pause(path, limit):
    temp = None
    try:
        if limit is None:
            path.unlink(missing_ok=True)
        else:
            with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False, encoding="utf-8") as file:
                temp = Path(file.name)
                saved = limit._asdict()
                if limit.source == "beijing_midnight":
                    saved["quota"] = True
                json.dump(saved, file)
            temp.replace(path)
            temp = None
    except OSError:
        print("Could not save the Pirten polling pause", flush=True)
    finally:
        if temp is not None:
            try:
                temp.unlink(missing_ok=True)
            except OSError:
                pass
