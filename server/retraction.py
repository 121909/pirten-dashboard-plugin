import json
import secrets
import sys
import time
import urllib.error
import urllib.request
from http.client import HTTPException

from worker_links import WorkerLinks
from polling_pause import UpstreamRateLimited, normalize_timestamp, rate_limit


def local_request(handler):
    if sys.platform == "win32" or handler.client_address[0] not in ("127.0.0.1", "::1"):
        return False
    fields = handler.headers
    if any(key.lower() in ("forwarded", "x-real-ip", "via") or key.lower().startswith("x-forwarded-") for key in fields):
        return False
    port = handler.server.server_port
    suffix = f":{port}" if port != 80 else ""
    host = fields.get("Host")
    return (
        fields.get_all("Host") == [host] and host in (f"127.0.0.1{suffix}", f"[::1]{suffix}")
        and fields.get_all("Origin", []) in ([], [f"http://{host}"])
        and fields.get("Sec-Fetch-Site", "none") in ("same-origin", "none")
    )


def read_action(handler):
    fields = handler.headers
    if fields.get_content_type() != "application/json" or "Transfer-Encoding" in fields:
        raise ValueError
    lengths = fields.get_all("Content-Length", [])
    if len(lengths) != 1 or not 0 < int(lengths[0]) <= 65536:
        raise ValueError
    data = json.loads(handler.rfile.read(int(lengths[0])))
    if not isinstance(data, dict):
        raise ValueError
    return data


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def submit(request, private_value):
    request.data = json.dumps({"retract_token": private_value}).encode()
    request.add_header("Content-Type", "application/json")
    try:
        response = urllib.request.build_opener(NoRedirect).open(request, timeout=15)
    except urllib.error.HTTPError as error:
        response = error
    with response:
        try:
            result = json.loads(response.read())
        except (ValueError, OSError, HTTPException):
            result = {}
        limit = rate_limit(response.code, result, response.headers, time.time())
        if limit:
            raise UpstreamRateLimited(limit)
        return response.code == 200 and isinstance(result, dict) and result.get("retracted") is True


class Retractions:
    def __init__(self, links_path=None):
        self.links = WorkerLinks(links_path)
        self.next_attempt = 0
        self._clear_actions()

    def clear(self):
        # Keep the prior lifecycle rule. Before a quality snapshot exists,
        # polling failures do not invalidate a registration waiting for its
        # first capture.
        if self.quality is not None:
            self.links.reset()
        self._clear_actions()

    def _clear_actions(self):
        self.quality = None
        self.credentials = None
        self.records = {}

    def update(self, raw, public, credentials):
        rows = raw.get("retractable")
        same_account = credentials == self.credentials
        previous = {item: key for key, item in self.records.items()} if same_account else {}
        if (self.quality is not None and (not same_account or not isinstance(rows, list))) \
                or (self.credentials is not None and not same_account):
            self.links.reset()
        self._clear_actions()
        if not isinstance(rows, list):
            return
        self.links.observe(public.get("retractable", []))
        self.quality = public
        self.credentials = credentials.copy()
        self.valid_until = time.time() + 90
        for index, row in enumerate(rows):
            if not isinstance(row, dict) or row.get("retracted") or row.get("can_retract") is False:
                continue
            verdict = row.get("verdict") or row.get("pre_retract_status")
            if verdict not in ("pending", "pass", "fail", "covered", "excluded"):
                continue
            value = row.get("retract_token")
            deadline = normalize_timestamp(row.get("deadline"))
            if not isinstance(value, str) or not value.strip() or not deadline or deadline <= time.time():
                continue
            record = (index, deadline, verdict, value)
            self.records[previous.get(record) or secrets.token_hex(16)] = record

    def view(self, payload, local):
        if not local or self.quality is None or self.quality is not payload.get("quality"):
            return payload
        if time.time() >= self.valid_until:
            return payload
        if time.monotonic() < self.next_attempt:
            return {**payload, "retraction_local": True}
        rows = self.quality["retractable"].copy()
        for key, (index, deadline, _, _) in self.records.items():
            if time.time() < deadline:
                rows[index] = {**rows[index], "action_id": key}
        self.links.annotate(rows)
        return {**payload, "retraction_local": True, "quality": {**self.quality, "retractable": rows}}

    def execute(self, data, read_credentials, make_request, default_ua):
        if (set(data) != {"action", "id", "confirmed"} or data["action"] != "retract"
                or data["confirmed"] is not True or not isinstance(data["id"], str)):
            return 400
        if time.monotonic() < self.next_attempt:
            return 429
        record = self.records.get(data["id"])
        if not record or self.credentials != read_credentials():
            return 409
        if time.time() >= min(record[1], self.valid_until):
            return 410
        self.next_attempt = time.monotonic() + 5
        del self.records[data["id"]]
        request = make_request("/contribute/quality/retract", self.credentials["auth_token"].strip(),
                               self.credentials.get("user_agent") or default_ua)
        if not submit(request, record[3]):
            return 502
        self.clear()
        return 200


def retract_response(handler, actions, data, read_credentials, make_request, default_ua, cache, on_limit):
    try:
        status = actions.execute(data, read_credentials, make_request, default_ua)
    except UpstreamRateLimited as error:
        on_limit(error.limit)
        status = 429
    except (OSError, HTTPException, ValueError, TypeError, AttributeError, RecursionError):
        status = 502
    if status == 200:
        cache.update(ts=0.0, data=None)
    handler._json(status, {"ok": status == 200, "retracted": status == 200})
