"""Import one standalone account without inspecting existing account contents."""
import ipaddress
import json
import os
import re
import tempfile
from contextlib import ExitStack, contextmanager

MAX_BYTES = 16 * 1024
LAN = tuple(map(ipaddress.ip_network, ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7")))
FIELDS = {"auth_token", "refresh_token", "user_agent", "username"}


def allowed_source(address, fields):
    ip = ipaddress.ip_address(address)
    return (
        (ip.is_loopback or any(ip in network for network in LAN))
        and not any(key.lower() in ("origin", "forwarded", "x-real-ip", "via")
                    or key.lower().startswith("x-forwarded-") for key in fields)
    )


def unique_fields(pairs):
    data = dict(pairs)
    if len(data) != len(pairs):
        raise ValueError
    return data


def parse_account(raw):
    if len(raw) > MAX_BYTES:
        raise ValueError
    data = json.loads(raw.decode("utf-8-sig"), object_pairs_hook=unique_fields)
    if not isinstance(data, dict) or "auth_token" not in data or data.keys() - FIELDS:
        raise ValueError
    for key, value in data.items():
        if not isinstance(value, str) or not value or value.strip() != value:
            raise ValueError
        if key in ("auth_token", "refresh_token"):
            if len(value) > 8192 or not re.fullmatch(r"[A-Za-z0-9._~+/-]+=*", value):
                raise ValueError
        elif key == "user_agent":
            if not re.fullmatch(r"[ -~]{1,1024}", value):
                raise ValueError
        elif len(value) > 128 or not value.isprintable():
            raise ValueError
    return data


def read_account(handler):
    fields = handler.headers
    lengths = fields.get_all("Content-Length", [])
    if (len(fields.get_all("Content-Type", [])) != 1 or fields.get_content_type() != "application/json"
            or "Transfer-Encoding" in fields or "Content-Encoding" in fields
            or len(lengths) != 1 or not re.fullmatch(r"[0-9]{1,5}", lengths[0])):
        raise ValueError
    length = int(lengths[0])
    if not 0 < length <= MAX_BYTES:
        raise ValueError
    handler.connection.settimeout(5)
    raw = handler.rfile.read(length)
    if len(raw) != length:
        raise ValueError
    return parse_account(raw)


@contextmanager
def new_slot(directory, credentials, filename):
    """Roll back only paths created by this import until its monitor is ready."""
    root = directory / "accounts.d"
    if directory.is_symlink() or directory.stat().st_mode & 0o022:
        raise OSError
    with ExitStack() as rollback:
        try:
            root.mkdir(mode=0o700)
        except FileExistsError:
            if root.is_symlink() or not root.is_dir() or root.stat().st_mode & 0o022:
                raise OSError
        else:
            rollback.callback(root.rmdir)
        number = 1
        while True:
            slot = root / str(number)
            try:
                slot.mkdir(mode=0o700)
                break
            except FileExistsError:
                number += 1
        rollback.callback(slot.rmdir)
        path = slot / filename
        with tempfile.NamedTemporaryFile(dir=slot, mode="w", encoding="utf-8") as file:
            json.dump(credentials, file, ensure_ascii=False)
            file.flush()
            os.fsync(file.fileno())
            # A hard link publishes the complete 0600 file without replacing a destination.
            os.link(file.name, path)
            rollback.callback(path.unlink, missing_ok=True)
        yield slot
        rollback.pop_all()
