"""Non-blocking notifications for sessions nearing the assistant-turn limits.

The notifier deliberately keeps its state separate from the dashboard payload.
Only a digest of a session identity is persisted, so a restart can suppress
duplicates without putting session contents, credentials, or webhook URLs in
the state file.
"""

from dataclasses import dataclass
import hashlib
import json
import math
import os
from pathlib import Path
import re
import tempfile
import sys
import threading
import time
import urllib.parse
import urllib.request


DEFAULT_SWEET_ENTRY = 75
DEFAULT_SWEET_ENTRY_NEAR = 65
DEFAULT_LIMIT = 130
DEFAULT_LIMIT_NEAR = 120
DEFAULT_WEBHOOK_FILE = Path.home() / ".local/share/pirten-dashboard/notify-webhook.url"
DEFAULT_TIMEOUT = 4.0
STATE_VERSION = 1
MAX_STATE_ENTRIES = 512
STATE_TTL = 8 * 24 * 60 * 60


def _env_int(*names, default, minimum=0, maximum=100_000):
    for name in names:
        try:
            value = int(os.environ.get(name, ""))
        except (TypeError, ValueError):
            continue
        if minimum <= value <= maximum:
            return value
    return default


@dataclass(frozen=True)
class AlertThresholds:
    sweet_entry: int = DEFAULT_SWEET_ENTRY
    sweet_entry_near: int = DEFAULT_SWEET_ENTRY_NEAR
    limit: int = DEFAULT_LIMIT
    limit_near: int = DEFAULT_LIMIT_NEAR

    @classmethod
    def from_env(cls):
        sweet_entry = _env_int(
            "DASH_NOTIFY_SWEET_ENTRY_THRESHOLD", "DASH_NOTIFY_SWEET_ENTRY",
            default=DEFAULT_SWEET_ENTRY, minimum=1,
        )
        sweet_near = _env_int(
            "DASH_NOTIFY_SWEET_ENTRY_NEAR", "DASH_NOTIFY_NEAR_SWEET_ENTRY",
            "DASH_NOTIFY_SWEET_ENTRY_MIN", "DASH_NOTIFY_NEAR_ENTRY",
            default=DEFAULT_SWEET_ENTRY_NEAR, minimum=0,
        )
        limit = _env_int(
            "DASH_NOTIFY_LIMIT_THRESHOLD", "DASH_NOTIFY_LIMIT",
            default=DEFAULT_LIMIT, minimum=1,
        )
        limit_near = _env_int(
            "DASH_NOTIFY_LIMIT_NEAR", "DASH_NOTIFY_NEAR_LIMIT", "DASH_NOTIFY_LIMIT_MIN",
            default=DEFAULT_LIMIT_NEAR, minimum=0,
        )
        # Invalid ordering should disable only the affected range rather than
        # making the dashboard refresh fail during startup.
        if sweet_near >= sweet_entry:
            sweet_near = max(0, sweet_entry - 1)
        if limit_near > limit:
            limit_near = limit
        return cls(sweet_entry, sweet_near, limit, limit_near)


def _safe_text(value, maximum=160):
    if isinstance(value, str):
        value = value.strip()
        return value[:maximum] or None
    return None


def _safe_turn(value):
    return value if type(value) is int and 0 <= value <= 2**53 - 1 else None


def _safe_recorded_at(value):
    if type(value) is str:
        value = value.strip()
        return value[:160] if value else None
    if type(value) in (int, float) and math.isfinite(value):
        return value
    return None


def _safe_link(value, pattern):
    value = _safe_text(value, 128)
    return value if value and pattern.fullmatch(value) else None


class TurnAlertNotifier:
    """Queue one short-timeout webhook request per newly observed threshold."""

    def __init__(self, state_dir=None, *, webhook_file=None, state_path=None,
                 thresholds=None, opener=None, timeout=DEFAULT_TIMEOUT):
        self.state_dir = Path(state_dir) if state_dir is not None else DEFAULT_WEBHOOK_FILE.parent
        self.webhook_file = Path(webhook_file) if webhook_file is not None else Path(
            os.environ.get("DASH_NOTIFY_WEBHOOK_FILE") or DEFAULT_WEBHOOK_FILE
        )
        self.state_path = Path(state_path) if state_path is not None else Path(
            os.environ.get("DASH_NOTIFY_STATE_FILE") or self.state_dir / "notify-alerts.json"
        )
        self.thresholds = thresholds or AlertThresholds.from_env()
        self.opener = opener
        self.timeout = min(max(float(timeout), 0.1), 5.0)
        self.lock = threading.Lock()
        self.sent = {}
        self._load()

    def _warn(self, message):
        # Never include an exception, URL, response, or row in this log line.
        try:
            print(f"Pirten turn alert skipped: {message}", file=sys.stderr, flush=True)
        except Exception:
            pass

    def _load(self):
        path = self.state_path
        try:
            if path.is_symlink() or not path.is_file() or path.stat().st_size > 65_536:
                return
            raw = json.loads(path.read_text(encoding="utf-8"))
            if type(raw) is not dict or raw.get("version") != STATE_VERSION or type(raw.get("sent")) is not list:
                return
            now = time.time()
            for item in raw["sent"][-MAX_STATE_ENTRIES:]:
                if (type(item) is dict and type(item.get("key")) is str
                        and len(item["key"]) == 64 and all(c in "0123456789abcdef" for c in item["key"])
                        and type(item.get("sent_at")) in (int, float)
                        and math.isfinite(item["sent_at"])
                        and now - STATE_TTL <= item["sent_at"] <= now + 300):
                    self.sent[item["key"]] = item["sent_at"]
        except (OSError, ValueError, TypeError, RecursionError):
            return

    def _persist(self):
        path = self.state_path
        temporary = None
        try:
            parent = path.parent
            if parent.is_symlink():
                return
            parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            if parent != Path("."):
                os.chmod(parent, 0o700)
            now = time.time()
            self.sent = {
                key: stamp for key, stamp in self.sent.items()
                if now - STATE_TTL <= stamp <= now + 300
            }
            with tempfile.NamedTemporaryFile(
                    dir=parent, mode="w", encoding="utf-8", prefix=f".{path.name}.",
                    suffix=".tmp", delete=False) as output:
                temporary = Path(output.name)
                os.fchmod(output.fileno(), 0o600)
                json.dump({"version": STATE_VERSION, "sent": [
                    {"key": key, "sent_at": stamp}
                    for key, stamp in list(self.sent.items())[-MAX_STATE_ENTRIES:]
                ]}, output, separators=(",", ":"), ensure_ascii=True)
                output.flush()
                os.fsync(output.fileno())
            os.replace(temporary, path)
            os.chmod(path, 0o600)
        except (OSError, ValueError, TypeError):
            # A read-only state directory must not affect the dashboard.
            if temporary is not None:
                try:
                    temporary.unlink(missing_ok=True)
                except OSError:
                    pass

    def _webhook_url(self):
        try:
            if self.webhook_file.is_symlink() or not self.webhook_file.is_file():
                return None
            value = self.webhook_file.read_text(encoding="utf-8").splitlines()[0].strip()
        except (OSError, UnicodeError, IndexError):
            return None
        if not value or len(value) > 4096:
            return None
        try:
            parsed = urllib.parse.urlsplit(value)
        except ValueError:
            return None
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            return None
        return value

    @staticmethod
    def _identity(account_id, recorded_at, user_turns=None, assistant_turns=None):
        # A digest keeps the persisted file free of account and session data.
        value = json.dumps([account_id or "", recorded_at],
                           ensure_ascii=True, separators=(",", ":"))
        return hashlib.sha256(value.encode("utf-8")).hexdigest()

    def _candidate(self, row, account_id, link=None):
        if not isinstance(row, dict):
            return None
        user_turns = _safe_turn(row.get("user_turns"))
        assistant_turns = _safe_turn(row.get("assistant_turns"))
        recorded_at = _safe_recorded_at(row.get("recorded_at"))
        if user_turns is None or assistant_turns is None or recorded_at is None:
            return None
        t = self.thresholds
        if t.sweet_entry_near <= assistant_turns < t.sweet_entry:
            kind, threshold = "near_sweet_entry", t.sweet_entry
            message = f"助手轮数 {assistant_turns}，临近黄金区间 {t.sweet_entry}–{t.limit} 入口，请尽快收尾"
        elif assistant_turns >= t.limit_near:
            kind, threshold = "near_limit", t.limit
            message = f"助手轮数 {assistant_turns}，临近会话上限 {t.limit}，请尽快收尾"
        else:
            return None
        payload = {
            "kind": kind,
            "threshold": threshold,
            "assistant_turns": assistant_turns,
            "user_turns": user_turns,
            "recorded_at": recorded_at,
            "message": message,
        }
        account = _safe_text(account_id, 128)
        if account:
            payload["account_id"] = account
        if isinstance(link, dict):
            worker_ref = _safe_link(link.get("worker_ref"), re.compile(r"[0-9a-f]{12}"))
            dispatch_id = _safe_link(link.get("dispatch_id"), re.compile(r"ctx_[0-9a-f]{12}"))
            if worker_ref:
                payload["worker_ref"] = worker_ref
            if dispatch_id:
                payload["dispatch_id"] = dispatch_id
        return payload

    def _post(self, url, payload):
        try:
            request = urllib.request.Request(
                url,
                data=json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8"),
                headers={"Content-Type": "application/json", "Accept": "application/json"},
                method="POST",
            )
            opener = self.opener or urllib.request.urlopen
            with opener(request, timeout=self.timeout) as response:
                response.read(1)
        except Exception:
            self._warn("webhook request failed")

    def notify(self, rows, account_id=None, links=None):
        """Inspect fresh rows and return immediately after scheduling POSTs."""
        if not isinstance(rows, list):
            return 0
        url = self._webhook_url()
        if not url:
            return 0
        try:
            metadata = links.metadata(rows) if links is not None and hasattr(links, "metadata") else {}
        except Exception:
            metadata = {}
        scheduled = []
        now = time.time()
        with self.lock:
            for index, row in enumerate(rows):
                payload = self._candidate(row, account_id, metadata.get(index))
                if payload is None:
                    continue
                key = hashlib.sha256((self._identity(
                    account_id, payload["recorded_at"], payload["user_turns"], payload["assistant_turns"]
                ) + ":" + payload["kind"]).encode("ascii")).hexdigest()
                if key in self.sent:
                    continue
                # Mark before starting the daemon request to avoid concurrent
                # refreshes creating duplicate deliveries.
                self.sent[key] = now
                scheduled.append(payload)
            if scheduled:
                self._persist()
        for payload in scheduled:
            try:
                threading.Thread(target=self._post, args=(url, payload), daemon=True).start()
            except Exception:
                self._warn("webhook request failed")
        return len(scheduled)


def notification_rows(quality):
    """Select the least-private session lists while tolerating old responses."""
    if not isinstance(quality, dict):
        return []
    result = []
    seen = set()
    for name in ("retractable", "recent_all", "recent"):
        rows = quality.get(name)
        if not isinstance(rows, list):
            continue
        for row in rows:
            if not isinstance(row, dict):
                continue
            recorded = _safe_recorded_at(row.get("recorded_at"))
            users = _safe_turn(row.get("user_turns"))
            assistants = _safe_turn(row.get("assistant_turns"))
            identity = (recorded, users, assistants)
            if recorded is not None and identity in seen:
                continue
            if recorded is not None:
                seen.add(identity)
            result.append(row)
    return result

