#!/usr/bin/env python3
"""Pirten quality dashboard — pure HTTP client (no Orca browser dependency).

Uses the site's JWT (bound to the User-Agent it was issued to) to call
/contribute/quality and /contribute/status directly.
"""

import json
import os
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.client import HTTPException
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BASE = Path(__file__).resolve().parent
# The production supervisor starts this script with Python's isolated mode (-I).
sys.path.insert(0, str(BASE / "server"))
from account import account_fields, fetch_today_cost, recent_all
from gateway import GatewayMonitor
from polling_pause import RateLimit, UpstreamRateLimited, load_pause, rate_limit, save_pause

HOST = os.environ.get("DASH_HOST", "0.0.0.0")
PORT = int(os.environ.get("DASH_PORT", "8765"))
STATE_DIR = Path(os.environ.get("DASH_STATE_DIR") or Path.home() / ".local/share/pirten-dashboard")
CRED_FILE = STATE_DIR / "credentials.json"
PAUSE_FILE = STATE_DIR / "polling-pause.json"
GATEWAY = GatewayMonitor(STATE_DIR)
ORIGIN = "https://free.pirten.com"
DEFAULT_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/156.0.8078.159 Electron/45.8.2 Safari/537.36"
)


def read_creds() -> dict:
    env_tok = os.environ.get("PIRTEN_TOKEN", "").strip()
    if env_tok:
        return {"auth_token": env_tok, "user_agent": os.environ.get("PIRTEN_UA", DEFAULT_UA)}
    if CRED_FILE.exists():
        return json.loads(CRED_FILE.read_text(encoding="utf-8"))
    return {}


def write_creds(creds: dict) -> None:
    with tempfile.NamedTemporaryFile(dir=CRED_FILE.parent, mode="w", encoding="utf-8", delete=False) as file:
        temp = Path(file.name)
        try:
            json.dump(creds, file, indent=2)
            file.close()
            temp.replace(CRED_FILE)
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
    return read_upstream(req, timeout)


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
        status, raw = read_upstream(req, 20)
        if status != 200:
            return None
        data = raw.get("data")
        if isinstance(data, dict) and data.get("access_token"):
            creds["auth_token"] = data["access_token"]
            if data.get("refresh_token"):
                creds["refresh_token"] = data["refresh_token"]
            write_creds(creds)
            return creds
    except (OSError, ValueError):
        return None
    return None


_cache: dict = {"ts": 0.0, "data": None}
TTL = 20
PROBE_BACKOFF = 60
_polling_changed = threading.Condition()
_pause = None
_probe_generation = 0


def set_pause(pause):
    global _pause
    previous = _pause
    _pause = pause
    save_pause(PAUSE_FILE, pause)
    _polling_changed.notify_all()
    if pause and pause.source != "retry_backoff":
        print(f"Pirten polling paused until {pause.resume_at:.3f} ({pause.source})", flush=True)
    elif previous and pause is None:
        print("Pirten polling resumed after a successful refresh", flush=True)


def polling_payload(payload):
    pause = _pause
    return {
        **payload,
        "polling": {
            "state": "paused" if pause else "active",
            "reason": "rate_limited" if pause else None,
            "resume_at": pause.resume_at if pause else None,
            "resume_source": pause.source if pause else None,
        },
    }


def get_data(force: bool = False) -> dict:
    with _polling_changed:
        if _pause:
            return paused_snapshot()
        if not force and _cache["data"] and time.time() - _cache["ts"] < TTL:
            return polling_payload({**_cache["data"], "cached": True})
        return refresh_data()


def paused_snapshot():
    cached = _cache["data"]
    return polling_payload({**cached, "cached": True} if cached else {"ok": False, "cached": False})


def refresh_data():
    # The condition lock serializes all upstream traffic, including probes and
    # credential validation, so no queued refresh can slip past a new pause.
    try:
        payload = fetch_snapshot()
    except UpstreamRateLimited as error:
        set_pause(error.limit)
        return paused_snapshot()
    except (OSError, ValueError, HTTPException):
        payload = {"ok": False, "error": "暂时无法拉取上游数据"}
    if payload["ok"]:
        if _pause:
            set_pause(None)
    elif _pause:
        # A failed early manual probe must not shorten the existing wait.
        if _pause.resume_at <= time.time():
            set_pause(RateLimit(time.time() + PROBE_BACKOFF, "retry_backoff"))
        return paused_snapshot()
    return polling_payload(payload)


def probe_manually():
    global _probe_generation
    observed_generation = _probe_generation
    observed_pause = _pause
    with _polling_changed:
        if observed_pause is not None and observed_pause is _pause and observed_generation == _probe_generation:
            try:
                return refresh_data()
            finally:
                _probe_generation += 1
        if _pause:
            return paused_snapshot()
        cached = _cache["data"]
        return polling_payload({**cached, "cached": True} if cached else {"ok": False, "cached": False})


def resume_polling_at_deadline():
    with _polling_changed:
        while True:
            if not _pause:
                _polling_changed.wait()
                continue
            remaining = _pause.resume_at - time.time()
            if remaining > 0:
                _polling_changed.wait(min(remaining, 60))
                continue
            refresh_data()


def fetch_snapshot() -> dict:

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
    payload = {"ok": True, "quality": quality, "status": s, "cached": False, **account_fields(q)}
    payload["today_cost_usd"] = fetch_today_cost(fetch_json, token, ua)
    now = time.time()
    payload["fetched_at"] = now
    _cache.update(ts=now, data=payload)
    return payload


def save_credentials(creds, candidates):
    with _polling_changed:
        if _pause:
            write_creds(creds)
            return paused_snapshot()
        try:
            for candidate in candidates:
                creds["user_agent"] = candidate
                status, _ = fetch_json("/contribute/status", creds["auth_token"], candidate)
                if status == 200:
                    break
            else:
                creds["user_agent"] = candidates[0]
        except UpstreamRateLimited as error:
            set_pause(error.limit)
        write_creds(creds)
        _cache["ts"] = 0.0
        return get_data(force=True)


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

    def _json(self, code, payload):
        self._send(code, json.dumps(payload, ensure_ascii=False).encode(), "application/json; charset=utf-8")

    def do_POST(self):
        if self.path == "/api/polling/retry":
            if self.headers.get_content_type() != "application/json":
                self._json(415, {"ok": False})
                return
            self._json(200, probe_manually())
        elif self.path == "/api/token":
            try:
                length = int(self.headers.get("Content-Length") or 0)
                if not 0 < length <= 64 * 1024:
                    raise ValueError("invalid length")
                data = json.loads(self.rfile.read(length))
                if not isinstance(data, dict):
                    raise ValueError("invalid JSON object")
            except ValueError:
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
                self._json(200, save_credentials(out_creds, candidates))
            except (OSError, ValueError, HTTPException):
                self._json(502, {"ok": False, "error": "暂时无法保存登录信息或拉取数据"})
        else:
            self._send(404, b"not found", "text/plain")

    def do_GET(self):
        url = urllib.parse.urlsplit(self.path)
        if url.path == "/api/data":
            force = urllib.parse.parse_qs(url.query).get("refresh") == ["1"]
            self._json(200, get_data(force=force))
        elif url.path == "/api/gateway":
            self._json(200, GATEWAY.get())
        elif url.path == "/routes.js":
            self._send(200, (BASE / "src" / "routes.js").read_bytes(), "text/javascript; charset=utf-8")
        elif url.path == "/api/health":
            self._json(200, polling_payload({"ok": True}))
        elif url.path in ("/", "/index.html"):
            self._send(200, (BASE / "index.html").read_bytes(), "text/html; charset=utf-8")
        else:
            self._send(404, b"not found", "text/plain")


def serve():
    global _pause
    STATE_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    with ThreadingHTTPServer((HOST, PORT), Handler) as server:
        _pause = load_pause(PAUSE_FILE)
        threading.Thread(target=resume_polling_at_deadline, daemon=True).start()
        print(f"Serving Pirten dashboard (standalone HTTP) on http://{HOST}:{PORT}", flush=True)
        server.serve_forever()


if __name__ == "__main__":
    serve()
