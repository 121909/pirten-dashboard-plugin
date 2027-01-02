#!/usr/bin/env python3
"""Pirten quality dashboard — pure HTTP client (no Orca browser dependency).

Uses the site's JWT (bound to the User-Agent it was issued to) to call
/contribute/quality and /contribute/status directly.
"""

import hmac
import json
import os
import socket
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.client import HTTPException
from http.server import BaseHTTPRequestHandler, HTTPServer, ThreadingHTTPServer
from pathlib import Path

BASE = Path(__file__).resolve().parent
# The plugin starts this script with Python's isolated mode (-I).
sys.path.insert(0, str(BASE))
from account import fetch_today_cost, public_snapshot
from polling_pause import UpstreamRateLimited, rate_limit
from turn_alerts import TurnAlertNotifier, notification_rows
from worker_links import handle_links
from retraction import Retractions, local_request, read_action, retract_response

WORKER_KEY = os.environ.pop("DASH_WORKER_KEY", "")
HOST = (os.environ.get("DASH_HOST") or "127.0.0.1") if WORKER_KEY else os.environ.get("DASH_HOST", "127.0.0.1")
PORT = int(os.environ.get("DASH_PORT", "8765"))
STATE_DIR = Path(os.environ.get("DASH_STATE_DIR") or Path.home() / ".local/share/pirten-dashboard")
CRED_FILE = BASE / "credentials.json"
ORIGIN = "https://free.pirten.com"
DEFAULT_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/156.0.8078.159 Electron/45.8.2 Safari/537.36"
)

_managed_creds = json.loads(os.environ.pop("DASH_CREDENTIALS", "null")) if WORKER_KEY else None
_managed_creds_changed = False
_request_lock = threading.Lock()
_actions = Retractions(STATE_DIR / "worker-links.json")
_turn_alerts = TurnAlertNotifier(STATE_DIR)
_pause = None


def set_pause(limit):
    global _pause
    _pause = limit
    if limit:
        _actions.clear()


def read_creds() -> dict:
    if WORKER_KEY and _managed_creds is not None:
        return _managed_creds.copy()
    env_tok = os.environ.get("PIRTEN_TOKEN", "").strip()
    if env_tok:
        return {"auth_token": env_tok, "user_agent": os.environ.get("PIRTEN_UA", DEFAULT_UA)}
    if not WORKER_KEY and CRED_FILE.exists():
        return json.loads(CRED_FILE.read_text(encoding="utf-8"))
    return {}


def write_creds(creds: dict) -> None:
    global _managed_creds, _managed_creds_changed
    if WORKER_KEY:
        _managed_creds = creds.copy()
        _managed_creds_changed = True
        return
    CRED_FILE.write_text(json.dumps(creds, indent=2), encoding="utf-8")
    os.chmod(CRED_FILE, 0o600)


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
    try:
        response = urllib.request.urlopen(upstream_request(path, token, ua), timeout=timeout)
    except urllib.error.HTTPError as error:
        response = error
    return read_response(response)


def read_response(response):
    with response:
        try:
            payload = json.loads(response.read())
        except ValueError:
            payload = {}
        except (OSError, HTTPException):
            if response.code != 429:
                raise
            payload = {}
        limit = rate_limit(response.code, payload, response.headers, time.time())
        if limit:
            raise UpstreamRateLimited(limit)
        if not isinstance(payload, dict):
            raise ValueError
        return response.code, payload


def try_refresh(creds: dict) -> dict | None:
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
        try:
            response = urllib.request.urlopen(req, timeout=20)
        except urllib.error.HTTPError as error:
            if error.code != 429:
                return None
            response = error
        _, raw = read_response(response)
        data = raw.get("data") or {}
        if data.get("access_token"):
            creds["auth_token"] = data["access_token"]
            if data.get("refresh_token"):
                creds["refresh_token"] = data["refresh_token"]
            write_creds(creds)
            return creds
    except UpstreamRateLimited:
        raise
    except Exception:
        return None
    return None


_cache: dict = {"ts": 0.0, "data": None}
TTL = 20


def get_data(force: bool = False) -> dict:
    if not _pause or time.time() >= _pause.resume_at:
        try:
            result = fetch_snapshot(force or _pause is not None)
            if not result["ok"]:
                _actions.clear()
            if _pause:
                set_pause(None)
            return result
        except UpstreamRateLimited as error:
            set_pause(error.limit)
        except (OSError, ValueError):
            _actions.clear()
            raise
    return {**(_cache["data"] or {"ok": False}), "cached": bool(_cache["data"]), "polling": {
        "state": "paused", "reason": "rate_limited", "resume_at": _pause.resume_at, "resume_source": _pause.source,
    }}


def fetch_snapshot(force: bool) -> dict:
    now = time.time()
    if not force and _cache["data"] and now - _cache["ts"] < TTL:
        return {**_cache["data"], "cached": True}

    creds = read_creds()
    token = (creds.get("auth_token") or "").strip()
    ua = creds.get("user_agent") or DEFAULT_UA
    if not token:
        return {"ok": False, "need_token": True, "error": "尚未配置登录 Token，请在下方粘贴 auth_token"}

    qs, q = fetch_json("/contribute/quality?limit=20", token, ua)
    ss, s = fetch_json("/contribute/status", token, ua)
    if qs == 401 or ss == 401:
        creds = try_refresh(creds)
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

    payload = {"ok": True, "cached": False, "fetched_at": now, **public_snapshot(q, s)}
    payload["today_cost_usd"] = fetch_today_cost(fetch_json, token, ua)
    _actions.update(q, payload["quality"], creds)
    _turn_alerts.notify(notification_rows(q), "primary", _actions.links)
    _cache.update(ts=now, data=payload)
    return payload


def parse_token(data: dict) -> tuple[str, str, str]:
    token = (data.get("token") or "").strip()
    ua = (data.get("ua") or "").strip()
    refresh = (data.get("refresh_token") or data.get("rt") or "").strip()
    if token.startswith("{"):
        snippet = json.loads(token)
        ua = ua or (snippet.get("ua") or snippet.get("userAgent") or "").strip()
        refresh = refresh or (snippet.get("refresh_token") or snippet.get("rt") or "").strip()
        token = (snippet.get("token") or snippet.get("auth_token") or "").strip()
    if token.lower().startswith("bearer "):
        token = token[7:].strip()
    if not token:
        raise ValueError("missing token")
    return token, ua, refresh


def save_token(token: str, ua: str, refresh: str) -> dict:
    candidates = list(dict.fromkeys(filter(None, (ua, read_creds().get("user_agent"), DEFAULT_UA))))
    chosen_ua = candidates[0]
    for candidate in candidates:
        status, _ = fetch_json("/contribute/status", token, candidate)
        if status == 200:
            chosen_ua = candidate
            break
    creds = {"auth_token": token, "user_agent": chosen_ua}
    if refresh:
        creds["refresh_token"] = refresh
    write_creds(creds)
    _actions.clear()
    _actions.links.reset()
    _cache.update(ts=0.0, data=None)
    return {"ok": True} if WORKER_KEY else get_data(force=True)


class DashboardServer(ThreadingHTTPServer):
    address_family = socket.AF_INET6 if HOST == "::1" else socket.AF_INET

    def server_bind(self):
        # BaseHTTPRequestHandler.server_bind calls socket.getfqdn(), which blocks ~10s
        # on Windows with EasyTier / mihomo DNS; the JSON API never uses server_name.
        super(HTTPServer, self).server_bind()
        self.server_name = "localhost"
        self.server_port = self.server_address[1]


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def _send(self, code: int, body: bytes, ctype: str):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _is_worker(self) -> bool:
        key = self.headers.get("X-Pirten-Worker-Key", "")
        return bool(WORKER_KEY) and hmac.compare_digest(key.encode(), WORKER_KEY.encode())

    def _json(self, status: int, payload: dict):
        self._send(status, json.dumps(payload, ensure_ascii=False).encode(), "application/json; charset=utf-8")

    def _include_credentials(self, payload: dict) -> dict:
        if _managed_creds_changed and self._is_worker():
            return {**payload, "worker_credentials": _managed_creds}
        return payload

    def do_POST(self):
        if handle_links(self, _actions.links, local_request):
            return
        if self.path not in ("/api/token", "/api/data"):
            self._json(404, {"ok": False})
            return
        if WORKER_KEY and not self._is_worker():
            self._json(403, {"ok": False})
            return
        if self.headers.get_content_type() != "application/json":
            self._json(415, {"ok": False})
            return
        try:
            data = read_action(self)
            if self.path == "/api/data" and data.get("action") != "save":
                if not local_request(self):
                    self._json(403, {"ok": False})
                    return
                with _request_lock:
                    if _pause:
                        self._json(429, {"ok": False})
                        return
                    retract_response(self, _actions, data, read_creds, upstream_request, DEFAULT_UA, _cache, set_pause)
                return
            token, ua, refresh = parse_token(data)
        except (AttributeError, ValueError, RecursionError):
            self._json(400, {"ok": False})
            return
        try:
            with _request_lock:
                if _pause and time.time() < _pause.resume_at:
                    self._json(429, {"ok": False})
                    return
                try:
                    payload = self._include_credentials(save_token(token, ua, refresh))
                except UpstreamRateLimited as error:
                    set_pause(error.limit)
                    self._json(429, {"ok": False})
                    return
        except (OSError, ValueError):
            self._json(502, {"ok": False})
            return
        self._json(200, payload)

    def do_GET(self):
        url = urllib.parse.urlsplit(self.path)
        if self._is_worker() and url.path in ("/api/health", "/api/data") and (
            url.path == "/api/health" or self.headers.get("X-Dashboard-Probe") == "1"
        ):
            self._json(200, {"pid": os.getpid()})
        elif url.path == "/api/data":
            try:
                with _request_lock:
                    force = urllib.parse.parse_qs(url.query).get("refresh") == ["1"]
                    local = local_request(self) and (not WORKER_KEY or self._is_worker())
                    payload = self._include_credentials(_actions.view(get_data(force=force), local))
            except (OSError, ValueError):
                self._json(502, {"ok": False})
                return
            self._json(200, payload)
        else:
            self._json(404, {"ok": False})


def stop_on_worker_exit():
    # A terminated Orca worker closes its stdin pipe even if deactivate cannot run.
    sys.stdin.buffer.read()
    os._exit(0)


if __name__ == "__main__":
    with DashboardServer((HOST, PORT), Handler) as server:
        if WORKER_KEY:
            threading.Thread(target=stop_on_worker_exit, daemon=True).start()
        server.serve_forever()
