"""Read-only, credential-free snapshot of the agent2api management API."""

import hashlib
import json
import math
import os
import stat
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.client import HTTPException
from pathlib import Path

from polling_pause import MAX_TIMESTAMP, normalize_timestamp, rate_limit


DEFAULT_URL = "http://10.1.1.1:3065"
HIGHLIGHT_MODELS = ("gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-sol")
WINDOWS = ("daily", "weekly", "monthly", "total")
LIST_FIELDS = {
    "accountListMode": "allowedAccounts",
    "providerListMode": "allowedProviders",
    "modelListMode": "allowedModels",
    "routingGroupListMode": "allowedRoutingGroups",
}
MAX_BODY = 4 * 1024 * 1024
CACHE_SECONDS = 60


class GatewayError(Exception):
    def __init__(self, reason, limit=None):
        super().__init__(reason)
        self.reason = reason
        self.limit = limit


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def gateway_key(path):
    with path.open(encoding="utf-8") as file:
        info = os.fstat(file.fileno())
        if not stat.S_ISREG(info.st_mode) or (os.name == "posix" and stat.S_IMODE(info.st_mode) != 0o600):
            raise ValueError("Invalid key file permissions")
        return file.read(4097).strip()


def gateway_json(opener, base_url, path, secret, clock):
    request = urllib.request.Request(
        base_url + path, method="GET", headers={"Accept": "application/json", "Authorization": f"Bearer {secret}"},
    )
    try:
        response = opener.open(request, timeout=5)
    except urllib.error.HTTPError as error:
        response = error
    with response:
        if response.code in (401, 403):
            raise GatewayError("unauthorized")
        if response.code not in (200, 429):
            raise GatewayError("upstream_error")
        try:
            body = response.read(MAX_BODY + 1)
            raw = json.loads(body) if len(body) <= MAX_BODY else None
        except (OSError, ValueError, HTTPException):
            if response.code != 429:
                raise
            raw = None
        limit = rate_limit(response.code, raw, response.headers, clock(), fallback_seconds=60)
        if limit:
            raise GatewayError("rate_limited", limit)
        if not isinstance(raw, dict) or raw.get("success") is False:
            raise GatewayError("invalid_response")
        data = raw.get("data", raw)
        if not isinstance(data, dict):
            raise GatewayError("invalid_response")
        return data


def objects(value):
    return (item for item in value if isinstance(item, dict)) if isinstance(value, list) else ()


def referenced_providers(accounts_data, keys_data):
    ids = {row.get("provider") for row in objects(accounts_data.get("accounts"))
           if isinstance(row.get("provider"), str) and row["provider"]}
    mapping = keys_data.get("modelsByProvider") if isinstance(keys_data, dict) else None
    if isinstance(mapping, dict):
        ids.update(value for value in mapping if isinstance(value, str) and value)
    for row in objects(keys_data.get("keys") if isinstance(keys_data, dict) else ()):
        allowed = row.get("allowedProviders")
        if isinstance(allowed, list):
            ids.update(value for value in allowed if isinstance(value, str) and value)
    return ids


def has_provider_labels(keys_data, ids):
    named = {row.get("id") for row in objects(keys_data.get("providers"))
             if isinstance(row.get("id"), str) and isinstance(row.get("label"), str) and row["label"]}
    return ids <= named


def number(value):
    return value if type(value) is int or (type(value) is float and math.isfinite(value)) else None


def flag(value):
    return value if type(value) is bool else None


def timestamp(value):
    result = normalize_timestamp(value)
    return result if result is not None and 0 < result <= MAX_TIMESTAMP else None


def numbers(row, fields):
    return {field: number(row.get(field)) for field in fields.split()}


def usage_limits(value):
    if not isinstance(value, dict):
        return number(value)
    fields = ["requests", "tokens", "maxRequests", "maxTokens"]
    fields += [window + suffix for window in WINDOWS for suffix in ("Requests", "Tokens")]
    result = {field: number(value[field]) for field in fields if number(value.get(field)) is not None}
    for window in (*WINDOWS, "limits"):
        if isinstance(value.get(window), dict):
            limits = {field: number(value[window][field]) for field in fields if number(value[window].get(field)) is not None}
            if limits:
                result[window] = limits
    return result or None


def mask_account(name):
    if not name or len(name) < 5:
        return name
    return name[:6 if len(name) > 11 else 3] + '***'


def parse_snapshot(accounts_data, keys_data, secret, now, custom_data=None):
    key_rows = list(objects(keys_data.get("keys")))
    secrets = sorted({secret} | {row["key"] for row in key_rows if isinstance(row.get("key"), str) and row["key"]},
                     key=len, reverse=True)

    def text(value):
        if not isinstance(value, str):
            return None
        for credential in filter(None, secrets):
            value = value.replace(credential, "[已脱敏]")
        return value[:240] or None

    def strings(value):
        return list(dict.fromkeys(filter(None, map(text, value)))) if isinstance(value, list) else []

    def limiter(row):
        return {field: text(row.get(field)) for field in ("type", "action", "reset")} | {
            "enabled": flag(row.get("enabled")), "threshold": number(row.get("threshold")),
        }

    def condition(row):
        return {field: text(row.get(field)) for field in ("metric", "comparison", "join", "window")} | {
            "threshold": number(row.get("threshold")), "models": strings(row.get("models")),
        }

    def event(model, row):
        reset = timestamp(row.get("resetAt"))
        return {
            "model": text(model), "at": timestamp(row.get("at")), "resetAt": reset,
            "state": ("active" if reset > now else "historical") if reset else "unknown",
            "scope": text(row.get("scope")), "kind": text(row.get("kind")), "code": number(row.get("code")),
            "status": number(row.get("status")), "guessed": flag(row.get("guessed")),
        }

    accounts = []
    aliases = set()
    for row in objects(accounts_data.get("accounts")):
        for field in ("displayName", "name"):
            name = text(row.get(field))
            if name and len(name) >= 5:
                aliases.add(name)

    def account_ref(value):
        if value and any(name in value for name in aliases):
            return 'account-' + hashlib.sha256(value.encode()).hexdigest()[:24]
        return value

    for row in objects(accounts_data.get("accounts")):
        balance, limits = row.get("lowBalance"), row.get("rateLimits")
        events = [event(model, item) for model, item in limits.items() if isinstance(item, dict)] if isinstance(limits, dict) else []
        accounts.append({
            "id": account_ref(text(row.get("id"))), "provider": text(row.get("provider")),
            "name": mask_account(text(row.get("displayName")) or text(row.get("name"))),
            "routingGroups": strings(row.get("routingGroups")) if isinstance(row.get("routingGroups"), list) else None,
            "enabled": flag(row.get("enabled")), "available": flag(row.get("available")),
            "allowRouteSkip": flag(row.get("allowRouteSkip")), "expiresAt": timestamp(row.get("expiresAt")),
            **numbers(row, "priority maxRpm maxConcurrent rpmWaitSeconds"),
            "lowBalance": {"mode": text(balance.get("mode")), "threshold": number(balance.get("threshold")),
                           "active": flag(balance.get("active"))}
            if isinstance(balance, dict) else flag(balance),
            "limiters": [limiter(item) for item in objects(row.get("limiters"))],
            "limiterGroups": [
                {"action": text(item.get("action")), "target": text(item.get("target")),
                 "enabled": flag(item.get("enabled")), "conditions": [condition(rule) for rule in objects(item.get("conditions"))]}
                for item in objects(row.get("limiterGroups"))
            ],
            "rateLimits": sorted(events, key=lambda item: item["at"] or 0, reverse=True),
        })

    keys = []
    for index, row in enumerate(key_rows, 1):
        usage = row.get("usage") if isinstance(row.get("usage"), dict) else {}
        expires = timestamp(row.get("expiresAt"))
        if (row.get("enabled") is not True or row.get("expired") is True or
                (expires is not None and expires <= now) or usage.get("exceeded") is True):
            continue
        keys.append({
            "label": f"Key #{index}", **numbers(row, "maxConcurrent inFlight"),
            **{mode: text(row.get(mode)) for mode in LIST_FIELDS},
            **{field: [account_ref(item) for item in strings(row.get(field))] if field == "allowedAccounts"
               else strings(row.get(field)) for field in LIST_FIELDS.values()},
            "usage": {window: numbers(usage[window], "requests tokens") | {"resetsAt": timestamp(usage[window].get("resetsAt"))}
                      for window in WINDOWS if isinstance(usage.get(window), dict)},
            "usageLimit": usage_limits(row.get("usageLimit")),
        })

    mapping = keys_data.get("modelsByProvider")
    models_by_provider = {text(provider): strings(models) for provider, models in mapping.items() if text(provider)} if isinstance(mapping, dict) else {}

    def provider_names(custom, referenced):
        names = {}
        for data, field in ((keys_data, "label"), (custom, "name")):
            for row in objects(data.get("providers")) if isinstance(data, dict) else ():
                provider, label = text(row.get("id")), text(row.get(field))
                if provider and label:
                    names.setdefault(provider, label)
        return {provider: names.get(provider) or provider for provider in sorted(referenced)}

    referenced = ({row["provider"] for row in accounts if row["provider"]} | set(models_by_provider)
                  | {provider for key in keys for provider in key["allowedProviders"]})
    return {
        "accounts": accounts, "accountNamesMasked": True, "keys": keys, "modelsByProvider": models_by_provider,
        "providerNames": provider_names(custom_data, referenced),
        "usableKeyCount": number(keys_data.get("usableKeyCount")),
        "gptModels": model_states(accounts, models_by_provider, now),
    }


def model_states(accounts, mapping, now):
    def account_state(account, model):
        if (account["enabled"] is False or account["available"] is False or
                (account["expiresAt"] is not None and account["expiresAt"] <= now)):
            return "unavailable"
        states = {event["state"] for event in account["rateLimits"] if
                  event["model"] == model or event["scope"] == "account"}
        if "active" in states:
            return "limited"
        if "unknown" in states or account["enabled"] is None or account["available"] is None:
            return "unknown"
        return "candidate"

    result = []
    for model in HIGHLIGHT_MODELS:
        providers = [provider for provider, models in mapping.items() if model in models]
        candidates = [{"id": account["id"], "provider": account["provider"], "name": account["name"],
                       "state": account_state(account, model)} for account in accounts if account["provider"] in providers]
        states = {item["state"] for item in candidates}
        if not providers:
            state = "unmapped"
        elif "candidate" in states:
            state = "candidate"
        elif "unknown" in states or set(providers) - {item["provider"] for item in candidates}:
            state = "unknown"
        elif "limited" in states:
            state = "limited"
        else:
            state = "unavailable"
        result.append({"model": model, "providers": providers, "accounts": candidates, "state": state})
    return result


class GatewayMonitor:
    def __init__(self, state_dir, *, clock=time.time, opener=None):
        self.state_dir = state_dir
        self.clock = clock
        self.opener = opener or urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
        self.lock = threading.Lock()
        self.snapshot = None
        self.next_fetch = 0
        self.failure = None
        self.failures = 0

    def fetch(self):
        base = os.environ.get("AGENT2API_URL", DEFAULT_URL).strip().rstrip("/")
        try:
            url = urllib.parse.urlsplit(base)
            if (url.scheme not in ("http", "https") or not url.hostname or url.username is not None or
                    url.password is not None or url.path or url.query or url.fragment):
                raise ValueError("Invalid gateway URL")
            key_path = Path(os.environ.get("AGENT2API_KEY_FILE") or self.state_dir / "agent2api.key")
            secret = os.environ.get("AGENT2API_KEY", "").strip() or gateway_key(key_path)
            if not secret or len(secret) > 4096 or not secret.isascii() or any(not 33 <= ord(char) <= 126 for char in secret):
                raise ValueError("Invalid gateway key")
        except (OSError, ValueError):
            raise GatewayError("not_configured") from None

        accounts = gateway_json(self.opener, base, "/api/accounts", secret, self.clock)
        keys = gateway_json(self.opener, base, "/api/keys", secret, self.clock)
        custom = None
        try:
            if not has_provider_labels(keys, referenced_providers(accounts, keys)):
                custom = gateway_json(self.opener, base, "/api/custom-providers", secret, self.clock)
        except (GatewayError, OSError, HTTPException, ValueError):
            custom = None
        now = self.clock()
        return {**parse_snapshot(accounts, keys, secret, now, custom), "fetched_at": now}

    def get(self):
        with self.lock:
            cached = True
            if self.clock() >= self.next_fetch:
                failure = limit = None
                try:
                    self.snapshot = self.fetch()
                except GatewayError as error:
                    failure, limit = error.reason, error.limit
                except (OSError, HTTPException):
                    failure = "unreachable"
                except (ValueError, RecursionError):
                    failure = "invalid_response"
                now = self.clock()
                if failure:
                    self.failures = min(self.failures + 1, 5) if self.failure == failure else 1
                    minimum = 300 if failure in ("unauthorized", "not_configured") else 60
                    delay = min(900, minimum * 2 ** (self.failures - 1))
                    self.next_fetch = max(now + delay, limit.resume_at if limit else 0)
                else:
                    self.failures = 0
                    self.next_fetch = now + CACHE_SECONDS
                    cached = False
                self.failure = failure

            return {
                **(self.snapshot or {}), "ok": self.snapshot is not None,
                "cached": cached and self.snapshot is not None,
                "polling": {"state": "paused" if self.failure else "active", "reason": self.failure,
                            "resume_at": self.next_fetch if self.failure else None},
            }
