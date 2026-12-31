#!/usr/bin/env python3
"""Pirten quality dashboard — pure HTTP client (no Orca browser dependency).

Uses the site's JWT (bound to the User-Agent it was issued to) to call
/contribute/quality and /contribute/status directly.
"""

import hmac
import json
import os
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer, ThreadingHTTPServer
from pathlib import Path

BASE = Path(__file__).resolve().parent
# The plugin starts this script with Python's isolated mode (-I).
sys.path.insert(0, str(BASE))
from account import account_fields, fetch_today_cost, recent_all

WORKER_KEY = os.environ.pop("DASH_WORKER_KEY", "")
HOST = (os.environ.get("DASH_HOST") or "127.0.0.1") if WORKER_KEY else os.environ.get("DASH_HOST", "127.0.0.1")
PORT = int(os.environ.get("DASH_PORT", "8765"))
CRED_FILE = BASE / "credentials.json"
ORIGIN = "https://free.pirten.com"
DEFAULT_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/156.0.8078.159 Electron/45.8.2 Safari/537.36"
)

_managed_creds = json.loads(os.environ.pop("DASH_CREDENTIALS", "null")) if WORKER_KEY else None
_managed_creds_changed = False
_request_lock = threading.Lock()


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


def fetch_json(path: str, token: str, ua: str, *, timeout=15) -> tuple[int, dict]:
    req = urllib.request.Request(
        ORIGIN + path,
        headers={
            "Authorization": f"Bearer {token}",
            "User-Agent": ua,
            "Accept": "application/json",
            "X-Lang": "zh",
            "Referer": f"{ORIGIN}/quality",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "ignore")
        try:
            return e.code, json.loads(body)
        except Exception:
            return e.code, {"raw": body[:300]}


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
        with urllib.request.urlopen(req, timeout=20) as r:
            raw = json.loads(r.read())
        data = raw.get("data") or {}
        if data.get("access_token"):
            creds["auth_token"] = data["access_token"]
            if data.get("refresh_token"):
                creds["refresh_token"] = data["refresh_token"]
            write_creds(creds)
            return creds
    except Exception:
        return None
    return None


_cache: dict = {"ts": 0.0, "data": None}
TTL = 20


def get_data(force: bool = False) -> dict:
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
        msg = (q.get("message") or q.get("error") or f"HTTP {qs}/{ss}")
        return {"ok": False, "error": f"拉取失败: {msg}"}

    quality = {**q, "recent_all": recent_all(q)} if isinstance(q, dict) else q
    payload = {"ok": True, "quality": quality, "status": s, "fetched_at": now, "cached": False, **account_fields(q)}
    payload["today_cost_usd"] = fetch_today_cost(fetch_json, token, ua)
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
    _cache.update(ts=0.0, data=None)
    return {"ok": True} if WORKER_KEY else get_data(force=True)


class DashboardServer(ThreadingHTTPServer):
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
        if self.path != "/api/token":
            self._json(404, {"ok": False})
            return
        if WORKER_KEY and not self._is_worker():
            self._json(403, {"ok": False})
            return
        if self.headers.get_content_type() != "application/json":
            self._json(415, {"ok": False})
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
            if not 0 < length <= 64 * 1024:
                raise ValueError("invalid body length")
            token, ua, refresh = parse_token(json.loads(self.rfile.read(length)))
        except (AttributeError, ValueError):
            self._json(400, {"ok": False})
            return
        try:
            with _request_lock:
                payload = self._include_credentials(save_token(token, ua, refresh))
        except (OSError, ValueError):
            self._json(502, {"ok": False})
            return
        self._json(200, payload)

    def do_GET(self):
        url = urllib.parse.urlsplit(self.path)
        if url.path == "/api/health" and self._is_worker():
            self._json(200, {"pid": os.getpid()})
        elif url.path == "/api/data":
            try:
                with _request_lock:
                    force = urllib.parse.parse_qs(url.query).get("refresh") == ["1"]
                    payload = self._include_credentials(get_data(force=force))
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
