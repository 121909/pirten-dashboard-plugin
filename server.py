#!/usr/bin/env python3
"""Pirten quality dashboard — pure HTTP client (no Orca browser dependency).

Uses the site's JWT (bound to the User-Agent it was issued to) to call
/contribute/quality and /contribute/status directly.
"""

import json
import os
import sys
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BASE = Path(__file__).resolve().parent
# The production supervisor starts this script with Python's isolated mode (-I).
sys.path.insert(0, str(BASE / "server"))
from account import account_fields, fetch_today_cost, recent_all

HOST = "0.0.0.0"
PORT = int(os.environ.get("DASH_PORT", "8765"))
CRED_FILE = BASE / "credentials.json"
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

    def do_POST(self):
        if self.path == "/api/token":
            length = int(self.headers.get("Content-Length") or 0)
            try:
                data = json.loads(self.rfile.read(length) or b"{}")
            except Exception:
                self._send(400, b'{"ok":false,"error":"invalid json"}', "application/json")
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
            candidates = []
            if ua:
                candidates.append(ua)
            saved_ua = read_creds().get("user_agent")
            if saved_ua and saved_ua not in candidates:
                candidates.append(saved_ua)
            if DEFAULT_UA not in candidates:
                candidates.append(DEFAULT_UA)
            chosen_ua = candidates[0]
            for c in candidates:
                st, _ = fetch_json("/contribute/status", tok, c)
                if st == 200:
                    chosen_ua = c
                    break
            out_creds = {"auth_token": tok, "user_agent": chosen_ua}
            rt = (data.get("refresh_token") or data.get("rt") or "").strip()
            if rt:
                out_creds["refresh_token"] = rt
            write_creds(out_creds)
            _cache["ts"] = 0.0
            res = get_data(force=True)
            self._send(200, json.dumps(res, ensure_ascii=False).encode(), "application/json; charset=utf-8")
        else:
            self._send(404, b"not found", "text/plain")

    def do_GET(self):
        if self.path.startswith("/api/data"):
            payload = json.dumps(get_data(force="refresh=1" in self.path), ensure_ascii=False).encode()
            self._send(200, payload, "application/json; charset=utf-8")
        elif self.path in ("/", "/index.html"):
            self._send(200, (BASE / "index.html").read_bytes(), "text/html; charset=utf-8")
        else:
            self._send(404, b"not found", "text/plain")


if __name__ == "__main__":
    print(f"Serving Pirten dashboard (standalone HTTP) on http://{HOST}:{PORT}", flush=True)
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
