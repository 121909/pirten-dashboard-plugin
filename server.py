#!/usr/bin/env python3
"""Pirten quality dashboard — pure HTTP client (no Orca browser dependency).

Uses the site's JWT (bound to the User-Agent it was issued to) to call
/contribute/quality and /contribute/status directly.
"""

import hashlib
import json
import os
import socket
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, wait
from http.client import HTTPException
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BASE = Path(__file__).resolve().parent
# The production supervisor starts this script with Python's isolated mode (-I).
sys.path.insert(0, str(BASE / "server"))
from account_import import allowed_source, new_slot, read_account
from account import as_dict, fetch_today_cost, public_snapshot
from polling_pause import RETRY_BACKOFF, RateLimit, UpstreamRateLimited, load_pause, rate_limit, save_pause
from turn_alerts import TurnAlertNotifier, notification_rows
from worker_links import handle_links
from retraction import Retractions, local_request, read_action, retract_response

HOST = os.environ.get("DASH_HOST", "0.0.0.0")
PORT = int(os.environ.get("DASH_PORT", "8765"))
STATE_DIR = Path(os.environ.get("DASH_STATE_DIR") or Path.home() / ".local/share/pirten-dashboard")
CRED_FILE = STATE_DIR / "credentials.json"
PAUSE_FILE = STATE_DIR / "polling-pause.json"
ORIGIN = "https://free.pirten.com"
DEFAULT_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/156.0.8078.159 Electron/45.8.2 Safari/537.36"
)
TURN_ALERTS = TurnAlertNotifier(STATE_DIR)


def read_creds(path=CRED_FILE) -> dict:
    env_tok = os.environ.get("PIRTEN_TOKEN", "").strip()
    if path == CRED_FILE and env_tok:
        return {"auth_token": env_tok, "user_agent": os.environ.get("PIRTEN_UA", DEFAULT_UA)}
    if path.exists():
        return as_dict(json.loads(path.read_text(encoding="utf-8")))
    return {}


def write_creds(creds: dict, path=CRED_FILE) -> None:
    with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", encoding="utf-8", delete=False) as file:
        temp = Path(file.name)
        try:
            json.dump(creds, file, indent=2)
            file.close()
            temp.replace(path)
        finally:
            temp.unlink(missing_ok=True)


def read_upstream(req, timeout) -> tuple[int, dict]:
    try:
        response = urllib.request.urlopen(req, timeout=timeout)
    except urllib.error.HTTPError as error:
        response = error
    with response:
        status = response.code
        valid_json = True
        try:
            body = response.read()
            payload = json.loads(body)
        except ValueError:
            valid_json = False
            payload = {"raw": body[:300].decode("utf-8", "replace")}
        except (OSError, HTTPException):
            if status != 429:
                raise
            payload = {}
        limit = rate_limit(status, payload, response.headers, time.time())
        if limit:
            raise UpstreamRateLimited(limit)
        if status == 200 and (not valid_json or not isinstance(payload, dict)):
            raise ValueError("Invalid upstream JSON response")
        return status, payload if isinstance(payload, dict) else {}


def upstream_request(path, token, ua):
    return urllib.request.Request(
        ORIGIN + path,
        headers={
            "Authorization": f"Bearer {token}",
            "User-Agent": ua,
            "Accept": "application/json",
            "X-Lang": "zh",
            "Referer": f"{ORIGIN}/quality",
        },
    )


def fetch_json(path: str, token: str, ua: str, *, timeout=15) -> tuple[int, dict]:
    return read_upstream(upstream_request(path, token, ua), timeout)


def try_refresh(creds: dict, path: Path) -> dict | None:
    rt = (creds.get("refresh_token") or "").strip()
    if not rt:
        return None
    req = urllib.request.Request(
        f"{ORIGIN}/api/v1/auth/refresh",
        data=json.dumps({"refresh_token": rt}).encode(),
        headers={
            "Content-Type": "application/json",
            "User-Agent": creds.get("user_agent") or DEFAULT_UA,
            "Origin": ORIGIN,
            "Referer": f"{ORIGIN}/login",
        },
        method="POST",
    )
    try:
        status, raw = read_upstream(req, 20)
        if status != 200:
            return None
        data = raw.get("data")
        if isinstance(data, dict) and data.get("access_token"):
            creds["auth_token"] = data["access_token"]
            if data.get("refresh_token"):
                creds["refresh_token"] = data["refresh_token"]
            write_creds(creds, path)
            return creds
    except (OSError, ValueError):
        return None
    return None


TTL = 20
MAX_ACCOUNTS = 8


def username_prefix(value):
    name = value.partition("@")[0].strip() if isinstance(value, str) else ""
    return name[:3] if len(name) > 3 else name[:-1] or None


class AccountMonitor:
    def __init__(self, directory):
        self.path = directory / CRED_FILE.name
        links_path = directory / "worker-links.json" if directory == STATE_DIR else None
        # Stable across reloads and insertions, without exposing slot names or login data.
        self.slot_id = hashlib.sha256(os.fsencode(directory.name)).hexdigest()[:24]
        self.pause_path = directory / PAUSE_FILE.name
        self.pause = load_pause(self.pause_path)
        self.changed = threading.Condition()
        self.probe_generation = 0
        self.cache = {"ts": 0.0, "data": None}
        self.actions = Retractions(links_path)
        self.prefix = None
        if self.pause:
            try:
                self.prefix = username_prefix(read_creds(self.path).get("username"))
            except (OSError, ValueError):
                pass
        self.next_profile_check = 0
        self.pending = None
        self.scheduling = threading.Lock()

    def identify(self, status, session, ua):
        name = status.get("username") or as_dict(status.get("user")).get("username")
        if name:
            self.prefix = username_prefix(name)
        elif not self.prefix and time.time() >= self.next_profile_check:
            self.next_profile_check = time.time() + 600
            try:
                code, profile = fetch_json("/api/v1/auth/me", session, ua, timeout=2)
                if code == 200:
                    user = as_dict(profile.get("data")) or profile
                    self.prefix = username_prefix(user.get("username") or user.get("email"))
            except (OSError, ValueError, HTTPException):
                pass


    def schedule(self, force):
        with self.scheduling:
            if self.pending is None or self.pending.done():
                self.pending = pool.submit(self.get_data, force)
            return self.pending

    def set_pause(self, pause):
        previous = self.pause
        self.pause = pause
        if pause:
            self.actions.clear()
        save_pause(self.pause_path, pause)
        self.changed.notify_all()
        if pause and not previous and pause.source != "retry_backoff":
            print(f"Pirten next polling attempt at {pause.resume_at:.3f} ({pause.source})", flush=True)
        elif previous and pause is None:
            print("Pirten polling resumed after a successful refresh", flush=True)

    def polling_payload(self, payload):
        pause = self.pause
        return {
            **payload,
            "account_id": "primary" if self is primary else self.slot_id,
            "username_prefix": self.prefix,
            "polling": {
                "state": "paused" if pause else "active",
                "reason": "rate_limited" if pause else None,
                "resume_at": pause.resume_at if pause else None,
                "resume_source": pause.source if pause else None,
            },
        }

    def get_data(self, force: bool = False) -> dict:
        with self.changed:
            if self.pause:
                return self.paused_snapshot()
            if not force and self.cache["data"] and time.time() - self.cache["ts"] < TTL:
                return self.polling_payload({**self.cache["data"], "cached": True})
            return self.refresh_data()

    def paused_snapshot(self):
        cached = self.cache["data"]
        return self.polling_payload({**cached, "cached": True} if cached else {"ok": False, "cached": False})

    def refresh_data(self):
        # The condition lock serializes all upstream traffic, including probes and
        # credential validation, so no queued refresh can slip past a new pause.
        try:
            payload = self.fetch_snapshot()
        except UpstreamRateLimited as error:
            self.set_pause(error.limit)
            return self.paused_snapshot()
        except (OSError, ValueError, HTTPException, TypeError, AttributeError):
            payload = {"ok": False, "error": "暂时无法拉取上游数据"}
        if not payload["ok"]:
            self.actions.clear()
        if payload["ok"] and self.pause:
            self.set_pause(None)
        elif self.pause:
            # A failed early manual probe must not shorten the existing wait.
            if self.pause.resume_at <= time.time():
                self.set_pause(RateLimit(time.time() + RETRY_BACKOFF, "retry_backoff"))
            return self.paused_snapshot()
        return self.polling_payload(payload)

    def probe_manually(self):
        observed_generation = self.probe_generation
        observed_pause = self.pause
        with self.changed:
            if observed_pause is not None and observed_pause is self.pause and observed_generation == self.probe_generation:
                try:
                    return self.refresh_data()
                finally:
                    self.probe_generation += 1
            if self.pause:
                return self.paused_snapshot()
            cached = self.cache["data"]
            return self.polling_payload({**cached, "cached": True} if cached else {"ok": False, "cached": False})

    def resume_polling_at_deadline(self):
        with self.changed:
            while True:
                if not self.pause:
                    self.changed.wait()
                    continue
                remaining = self.pause.resume_at - time.time()
                if remaining > 0:
                    self.changed.wait(min(remaining, 60))
                    continue
                self.refresh_data()

    def fetch_snapshot(self) -> dict:
        creds = read_creds(self.path)
        if "username" in creds:
            self.prefix = username_prefix(creds["username"])
        token = (creds.get("auth_token") or "").strip()
        ua = creds.get("user_agent") or DEFAULT_UA
        if not token:
            return {"ok": False, "need_token": True, "error": "尚未配置登录 Token，请在下方粘贴 auth_token"}

        qs, q = fetch_json("/contribute/quality?limit=20", token, ua)
        ss, s = fetch_json("/contribute/status", token, ua)
        if qs == 401 or ss == 401:
            creds = try_refresh(creds, self.path)
            if creds:
                token = creds["auth_token"]
                qs, q = fetch_json("/contribute/quality?limit=20", token, ua)
                ss, s = fetch_json("/contribute/status", token, ua)
        if qs == 401 or ss == 401:
            return {
                "ok": False,
                "need_token": True,
                "error": "Token 已失效（或 UA 不匹配导致被拒），请在下方粘贴新的 auth_token",
            }
        if qs != 200 or ss != 200:
            return {"ok": False, "error": f"拉取失败: HTTP {qs}/{ss}"}

        if not creds.get("username"):
            self.identify(s, token, ua)
        payload = {"ok": True, "cached": False, **public_snapshot(q, s, primary=self is primary)}
        payload["today_cost_usd"] = fetch_today_cost(fetch_json, token, ua)
        now = time.time()
        payload["fetched_at"] = now
        if self is primary:
            self.actions.update(q, payload["quality"], creds)
            # Notification delivery is queued by TurnAlertNotifier and never
            # holds the account refresh lock while the webhook is in flight.
            TURN_ALERTS.notify(notification_rows(q), "primary", self.actions.links)
        self.cache.update(ts=now, data=payload)
        return payload

    def save_credentials(self, creds, candidates):
        with self.changed:
            self.actions.clear()
            # A new primary account invalidates links restored before the
            # first post-restart quality snapshot was available.
            self.actions.links.reset()
            if self.pause:
                write_creds(creds, self.path)
                self.next_profile_check = 0
                return self.paused_snapshot()
            try:
                for candidate in candidates:
                    creds["user_agent"] = candidate
                    status, _ = fetch_json("/contribute/status", creds["auth_token"], candidate)
                    if status == 200:
                        break
                else:
                    creds["user_agent"] = candidates[0]
            except UpstreamRateLimited as error:
                self.set_pause(error.limit)
            write_creds(creds, self.path)
            self.cache.update(ts=0.0, data=None)
            self.prefix = None
            self.next_profile_check = 0
            return self.get_data(force=True)


def account_slots(directory):
    for slot in sorted((directory / "accounts.d").glob("*")):
        path = slot / CRED_FILE.name
        if path.is_file() and not slot.is_symlink() and not path.is_symlink():
            yield slot


def load_accounts(directory):
    monitors = [AccountMonitor(directory)]
    for slot in account_slots(directory):
        monitors.append(AccountMonitor(slot))
        if len(monitors) == MAX_ACCOUNTS:
            break
    return monitors


def account_detail(data):
    summary = as_dict(as_dict(data.get("quality")).get("summary"))
    standing = as_dict(as_dict(data.get("status")).get("standing"))
    result = {key: data.get(key) for key in (
        "account_id", "username_prefix", "ok", "cached", "fetched_at", "polling", "today_cost_usd",
        "quality", "status", "account_tier", "quota_notice",
    )}
    if data.get("loading"):
        result["state"] = "loading"
    elif data.get("ok"):
        result["state"] = "ready"
    else:
        result["state"] = "login" if data.get("need_token") else "unavailable"
    result["pass_rate_pct"] = summary.get("pass_rate_pct", standing.get("pass_rate"))
    result["concurrency"] = standing.get("parallel", summary.get("concurrency"))
    result["suspended"] = standing.get("suspended") is True or summary.get("status") == "suspended"
    return result


def with_accounts(main, others=()):
    return {**main, "accounts": [account_detail(data) for data in (main, *others)]}


import_lock = threading.Lock()
accounts = load_accounts(STATE_DIR)
primary = accounts[0]
pool = ThreadPoolExecutor(max_workers=MAX_ACCOUNTS)


def add_account(credentials):
    global accounts
    with import_lock:
        # Count both loaded and manually provisioned slots without opening their files.
        if STATE_DIR.is_symlink() or (STATE_DIR / "accounts.d").is_symlink():
            raise OSError
        occupied = {monitor.path.parent for monitor in accounts[1:]}
        occupied.update(account_slots(STATE_DIR))
        if len(occupied) >= MAX_ACCOUNTS - 1:
            return False
        with new_slot(STATE_DIR, credentials, CRED_FILE.name) as slot:
            monitor = AccountMonitor(slot)
            updated = [primary, *sorted([*accounts[1:], monitor], key=lambda item: item.path.parent.name)]
            threading.Thread(target=monitor.resume_polling_at_deadline, daemon=True).start()
            accounts = updated
        return True


def get_data(force=False):
    current = accounts
    if len(current) == 1:
        return with_accounts(primary.get_data(force))
    futures = [monitor.schedule(force) for monitor in current]
    wait(futures, timeout=3.5)
    results = []
    for monitor, future in zip(current, futures):
        if future.done():
            results.append(future.result())
        else:
            results.append(monitor.polling_payload({"ok": False, "loading": True}))
    return with_accounts(results[0], results[1:])


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def _send(self, code: int, body: bytes, ctype: str):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Frame-Options", "DENY")
        self.end_headers()
        self.wfile.write(body)

    def _json(self, code, payload):
        self._send(code, json.dumps(payload, ensure_ascii=False).encode(), "application/json; charset=utf-8")

    def import_account(self):
        if not allowed_source(self.client_address[0], self.headers):
            return self._json(403, {"ok": False})
        try:
            credentials = read_account(self)
        except (ValueError, RecursionError, OSError):
            return self._json(400, {"ok": False})
        try:
            added = add_account(credentials)
        except (OSError, RuntimeError):
            return self._json(500, {"ok": False})
        self._json(201 if added else 409, {"ok": added})

    def do_POST(self):
        if handle_links(self, primary.actions.links, local_request):
            return
        if self.path == "/api/accounts/import":
            return self.import_account()
        data = None
        if self.path == "/api/data":
            try:
                data = read_action(self)
            except (ValueError, RecursionError):
                self._json(400, {"ok": False})
                return
            if data == {"action": "retry"}:
                self._json(200, with_accounts(primary.probe_manually()))
                return
            if not local_request(self):
                self._json(403, {"ok": False})
                return
            if data.get("action") != "save":
                with primary.changed:
                    if primary.pause:
                        self._json(429, {"ok": False})
                        return
                    retract_response(self, primary.actions, data, lambda: read_creds(primary.path),
                                     upstream_request, DEFAULT_UA, primary.cache, primary.set_pause)
                return
        if self.path == "/api/polling/retry":
            if self.headers.get_content_type() != "application/json":
                self._json(415, {"ok": False})
                return
            self._json(200, with_accounts(primary.probe_manually()))
        elif self.path in ("/api/token", "/api/data"):
            try:
                if data is None:
                    data = read_action(self)
                if not all(isinstance(data.get(key, ""), str) for key in ("token", "ua", "refresh_token", "rt")):
                    raise ValueError
                if not data.get("token", "").strip():
                    raise ValueError
            except (ValueError, RecursionError):
                self._json(400, {"ok": False, "error": "invalid json"})
                return
            tok = (data.get("token") or "").strip()
            ua = (data.get("ua") or "").strip()
            # Allow pasting the JSON snippet copied from the browser console
            if tok.startswith("{") and tok.endswith("}"):
                try:
                    j = json.loads(tok)
                    ua = ua or (j.get("ua") or j.get("userAgent") or "").strip()
                    tok = (j.get("token") or j.get("auth_token") or "").strip()
                except Exception:
                    pass
            if tok.lower().startswith("bearer "):
                tok = tok[7:].strip()
            candidates = list(dict.fromkeys(filter(None, (ua, read_creds().get("user_agent"), DEFAULT_UA))))
            out_creds = {"auth_token": tok, "user_agent": candidates[0]}
            rt = (data.get("refresh_token") or data.get("rt") or "").strip()
            if rt:
                out_creds["refresh_token"] = rt
            try:
                self._json(200, with_accounts(primary.save_credentials(out_creds, candidates)))
            except (OSError, ValueError, HTTPException):
                self._json(502, {"ok": False, "error": "暂时无法保存登录信息或拉取数据"})
        else:
            self._send(404, b"not found", "text/plain")

    def do_GET(self):
        url = urllib.parse.urlsplit(self.path)
        if url.path == "/api/data":
            force = urllib.parse.parse_qs(url.query).get("refresh") == ["1"]
            payload = get_data(force=force)
            if local_request(self) and payload.get("ok"):
                with primary.changed:
                    payload = primary.actions.view(payload, not primary.pause)
            self._json(200, payload)
        elif url.path == "/api/health":
            self._json(200, primary.polling_payload({"ok": True}))
        else:
            self._send(404, b"not found", "text/plain")


class DashboardServer(ThreadingHTTPServer):
    address_family = socket.AF_INET6 if HOST == "::1" else socket.AF_INET


def serve():
    STATE_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    with DashboardServer((HOST, PORT), Handler) as server:
        for monitor in accounts:
            threading.Thread(target=monitor.resume_polling_at_deadline, daemon=True).start()
        print(f"Serving Pirten dashboard (standalone HTTP) on http://{HOST}:{PORT}", flush=True)
        server.serve_forever()


if __name__ == "__main__":
    serve()
