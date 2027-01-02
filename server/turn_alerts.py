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
from datetime import datetime, timezone


DEFAULT_SWEET_ENTRY = 75
DEFAULT_SWEET_ENTRY_NEAR = 65
DEFAULT_LIMIT = 100
DEFAULT_LIMIT_NEAR = 85
DEFAULT_WEBHOOK_FILE = Path.home() / ".local/share/pirten-dashboard/notify-webhook.url"
DEFAULT_TIMEOUT = 4.0
DEFAULT_ACTIVE_WINDOW = 10 * 60
STATE_VERSION = 1
MAX_STATE_ENTRIES = 512
STATE_TTL = 8 * 24 * 60 * 60
MAX_OBSERVED_SESSIONS = 2048
MAX_PENDING_ALERTS = 512
PENDING_TTL = 10 * 60


def _env_int(*names, default, minimum=0, maximum=100_000):
    for name in names:
        try:
            value = int(os.environ.get(name, ""))
        except (TypeError, ValueError):
            continue
        if minimum <= value <= maximum:
            return value
    return default


def _active_window_from_env():
    return _env_int(
        "DASH_NOTIFY_ACTIVE_WINDOW_SECONDS", "DASH_NOTIFY_ACTIVE_WINDOW",
        "DASH_NOTIFY_SESSION_WINDOW_SECONDS", default=DEFAULT_ACTIVE_WINDOW,
        minimum=0, maximum=7 * 24 * 60 * 60,
    )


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


def _recorded_timestamp(value):
    """Return a Unix timestamp for the two formats used by quality rows."""
    if type(value) in (int, float) and math.isfinite(value):
        # Worker-link evidence uses milliseconds while upstream rows normally
        # use ISO-8601 strings.  Accept seconds as well for local callers.
        return float(value) / 1000.0 if abs(value) >= 100_000_000_000 else float(value)
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.timestamp()


def _safe_link(value, pattern):
    value = _safe_text(value, 128)
    return value if value and pattern.fullmatch(value) else None


class TurnAlertNotifier:
    """Queue one short-timeout webhook request per newly observed threshold."""

    def __init__(self, state_dir=None, *, webhook_file=None, state_path=None,
                 thresholds=None, opener=None, timeout=DEFAULT_TIMEOUT,
                 active_window=None):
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
        if active_window is None:
            active_window = _active_window_from_env()
        try:
            active_window = int(active_window)
        except (TypeError, ValueError):
            active_window = DEFAULT_ACTIVE_WINDOW
        self.active_window = min(max(active_window, 0), 7 * 24 * 60 * 60)
        self.lock = threading.Lock()
        self.sent = {}
        # Observation state intentionally stays in memory.  A restart treats
        # rows already present in the first successful snapshot as its new
        # baseline, while sent digests continue to suppress already-delivered
        # events loaded from disk.
        self._observed = {}
        # A fresh event may be observed before its worker association becomes
        # uniquely provable. Pending events stay in memory so a restart cannot
        # replay or backfill an old alert.
        self._pending = {}
        self._baseline_ready = False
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

    @staticmethod
    def _status_text(row):
        values = []
        for name in ("verdict", "status", "pre_retract_status", "adoption"):
            value = row.get(name)
            if isinstance(value, str):
                values.append(value.strip().casefold())
        return " ".join(values)

    def _is_active(self, row, recorded_at, now):
        """Return whether a threshold row still represents an active session."""
        judged = row.get("judged_at")
        if judged is None or (isinstance(judged, str) and not judged.strip()):
            return True
        if isinstance(judged, str):
            normalized = judged.strip().casefold()
            if normalized in {"pending", "in_progress", "in progress", "判定中", "进行中"}:
                return True
        status = self._status_text(row)
        if any(value in status for value in ("pending", "in_progress", "in progress", "判定中", "进行中")):
            return True
        timestamp = _recorded_timestamp(recorded_at)
        if timestamp is None:
            return False
        age = now - timestamp
        return abs(age) <= self.active_window

    @staticmethod
    def _observation_key(account_id, recorded_at):
        return TurnAlertNotifier._identity(account_id, recorded_at)

    @staticmethod
    def _complete_link(link):
        if not isinstance(link, dict):
            return None
        worker_ref = _safe_link(link.get("worker_ref"), re.compile(r"[0-9a-f]{12}"))
        dispatch_id = _safe_link(link.get("dispatch_id"), re.compile(r"ctx_[0-9a-f]{12}"))
        if worker_ref and dispatch_id:
            return {"worker_ref": worker_ref, "dispatch_id": dispatch_id}
        return None

    @staticmethod
    def _event_key(payload, account_id=None):
        return hashlib.sha256((TurnAlertNotifier._identity(
            account_id, payload["recorded_at"],
            payload["user_turns"], payload["assistant_turns"]
        ) + ":" + payload["kind"]).encode("ascii")).hexdigest()

    @staticmethod
    def _pending_row(payload):
        return {name: payload[name] for name in ("recorded_at", "user_turns", "assistant_turns")}

    def _requires_link(self, links):
        """Whether an unresolved association could still become unique."""
        if links is None or not callable(getattr(links, "metadata", None)):
            return False
        # WorkerLinks exposes its live registrations. With no registration,
        # an ordinary unbound webhook remains useful. Unknown link providers
        # are treated conservatively and must prove a complete pair first.
        registrations = getattr(links, "dispatches", None)
        return registrations is None or bool(registrations)

    def _remember_pending(self, key, payload, account_id, now):
        self._pending.setdefault(key, {
            "row": self._pending_row(payload),
            "account_id": account_id,
            "kind": payload["kind"],
            "created_at": now,
        })
        while len(self._pending) > MAX_PENDING_ALERTS:
            self._pending.pop(next(iter(self._pending)))

    def _remember(self, key, assistant_turns, active):
        self._observed[key] = (assistant_turns, active)
        if len(self._observed) > MAX_OBSERVED_SESSIONS:
            # Dicts retain insertion order on supported Python versions.  A
            # bounded map prevents a long-running dashboard from growing
            # without limit while retaining the newest observations.
            self._observed.pop(next(iter(self._observed)))

    def _candidate(self, row, account_id, link=None, kind=None):
        if not isinstance(row, dict):
            return None
        user_turns = _safe_turn(row.get("user_turns"))
        assistant_turns = _safe_turn(row.get("assistant_turns"))
        recorded_at = _safe_recorded_at(row.get("recorded_at"))
        if user_turns is None or assistant_turns is None or recorded_at is None:
            return None
        t = self.thresholds
        if kind is None:
            if t.sweet_entry_near <= assistant_turns < t.sweet_entry:
                kind = "near_sweet_entry"
            elif assistant_turns >= t.limit_near:
                kind = "near_limit"
            elif assistant_turns >= t.sweet_entry:
                kind = "sweet_entry"
        if kind == "near_sweet_entry" and t.sweet_entry_near <= assistant_turns < t.sweet_entry:
            threshold = t.sweet_entry
            message = f"助手轮数 {assistant_turns}，临近黄金区间 {t.sweet_entry}–{t.limit} 入口，请尽快收尾"
        elif kind == "sweet_entry" and assistant_turns >= t.sweet_entry:
            threshold = t.sweet_entry
            message = f"助手轮数 {assistant_turns}，达到黄金区间 {t.sweet_entry} 入口，请尽快收尾"
        elif kind == "near_limit" and assistant_turns >= t.limit_near:
            threshold = t.limit
            status = "已达到" if assistant_turns >= t.limit else "临近"
            message = f"助手轮数 {assistant_turns}，{status}会话上限 {t.limit}，请立即交接"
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
        # A link is useful only as a complete, uniquely verified pair. Never
        # route an alert with one half of an association.
        complete_link = self._complete_link(link)
        if complete_link:
            payload.update(complete_link)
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

    def _post_session(self, url, events):
        # Send a simultaneous handoff first without blocking other sessions.
        for event in sorted(events, key=lambda item: item["kind"] != "near_limit"):
            self._post(url, event)

    def notify(self, rows, account_id=None, links=None):
        """Inspect rows and return immediately after scheduling POSTs.

        The first snapshot observed by a notifier is a startup baseline.  It
        records all valid session rows without sending alerts, which prevents
        a restart from replaying old threshold rows.  Later snapshots alert a
        newly observed active row or a row that crosses one of the configured
        thresholds.  Delivery digests remain persisted, so an already sent
        event is suppressed across restarts as well.
        """
        if not isinstance(rows, list):
            return 0
        url = self._webhook_url()
        try:
            metadata = links.metadata(rows) if links is not None and hasattr(links, "metadata") else {}
        except Exception:
            metadata = {}
        if not isinstance(metadata, dict):
            metadata = {}
        requires_link = self._requires_link(links)
        scheduled = []
        now = time.time()
        with self.lock:
            seen = set()
            for index, row in enumerate(rows):
                if not isinstance(row, dict):
                    continue
                recorded_at = _safe_recorded_at(row.get("recorded_at"))
                assistant_turns = _safe_turn(row.get("assistant_turns"))
                if recorded_at is None or assistant_turns is None:
                    continue
                observation_key = self._observation_key(account_id, recorded_at)
                if observation_key in seen:
                    continue
                seen.add(observation_key)
                active = self._is_active(row, recorded_at, now)
                previous = self._observed.get(observation_key)
                self._remember(observation_key, assistant_turns, active)
                # Rows in the first successful snapshot form the baseline,
                # regardless of whether a webhook is configured.  This keeps
                # a later webhook configuration from replaying history.
                if not self._baseline_ready or previous is None:
                    if not self._baseline_ready:
                        continue
                    # A row first seen after startup is an event only when it
                    # is active and currently over a threshold.
                    crossed = True
                else:
                    previous_turns, previous_active = previous
                    crossed = active and self._crossed_threshold(previous_turns, assistant_turns)
                if not crossed or not active:
                    continue
                previous_turns = previous[0] if previous is not None else None
                for kind in self._crossed_thresholds(previous_turns, assistant_turns):
                    payload = self._candidate(row, account_id, metadata.get(index), kind)
                    if payload is None:
                        continue
                    key = self._event_key(payload, account_id)
                    if key in self.sent:
                        self._pending.pop(key, None)
                        continue
                    if not url:
                        continue
                    if requires_link and self._complete_link(metadata.get(index)) is None:
                        self._remember_pending(key, payload, account_id, now)
                        continue
                    # Mark before starting the daemon request to avoid concurrent
                    # refreshes creating duplicate deliveries.
                    self.sent[key] = now
                    self._pending.pop(key, None)
                    scheduled.append(payload)
            pending_items = list(self._pending.items()) if url and requires_link else []
            if pending_items:
                # Re-check unresolved events against the current snapshot only.
                # This keeps evidence requirements exact and prevents a pending
                # event from being backfilled after its row has disappeared.
                for key, pending in pending_items:
                    if key not in self._pending:
                        continue
                    if now - pending["created_at"] > PENDING_TTL:
                        del self._pending[key]
                        continue
                    pending_row = pending["row"]
                    matches = [
                        index for index, row in enumerate(rows)
                        if (
                            _safe_recorded_at(row.get("recorded_at")),
                            _safe_turn(row.get("user_turns")),
                            _safe_turn(row.get("assistant_turns")),
                        ) == (
                            pending_row["recorded_at"], pending_row["user_turns"],
                            pending_row["assistant_turns"],
                        )
                    ]
                    if len(matches) != 1:
                        continue
                    current_row = rows[matches[0]]
                    if not self._is_active(current_row, pending_row["recorded_at"], now):
                        del self._pending[key]
                        continue
                    link = self._complete_link(metadata.get(matches[0]))
                    if link is None:
                        continue
                    payload = self._candidate(
                        pending_row, pending["account_id"], link, pending["kind"]
                    )
                    if payload is None:
                        del self._pending[key]
                        continue
                    resolved_key = self._event_key(payload, pending["account_id"])
                    if resolved_key != key:
                        del self._pending[key]
                        continue
                    if key in self.sent:
                        del self._pending[key]
                        continue
                    self.sent[key] = now
                    del self._pending[key]
                    scheduled.append(payload)
            self._baseline_ready = True
            if scheduled:
                self._persist()
        if not url:
            return 0
        by_session = {}
        for payload in scheduled:
            session = (payload.get("account_id"), payload["recorded_at"])
            by_session.setdefault(session, []).append(payload)
        for events in by_session.values():
            try:
                threading.Thread(target=self._post_session, args=(url, events), daemon=True).start()
            except Exception:
                self._warn("webhook request failed")
        return len(scheduled)

    def _crossed_threshold(self, previous_turns, current_turns):
        """Whether the current count entered one of the alert ranges."""
        return bool(self._crossed_thresholds(previous_turns, current_turns))

    def _crossed_thresholds(self, previous_turns, current_turns):
        """Return each independently crossed threshold in stable order."""
        t = self.thresholds
        if type(current_turns) is not int or current_turns < 0:
            return ()
        previous = previous_turns if type(previous_turns) is int else -1
        crossed = []
        if t.sweet_entry_near <= current_turns < t.sweet_entry and previous < t.sweet_entry_near:
            crossed.append("near_sweet_entry")
        if current_turns >= t.sweet_entry and previous < t.sweet_entry:
            crossed.append("sweet_entry")
        if current_turns >= t.limit_near and previous < t.limit_near:
            crossed.append("near_limit")
        return tuple(crossed)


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

