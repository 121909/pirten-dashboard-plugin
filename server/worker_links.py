"""Process-local, provisional associations for the primary session list."""
from collections import Counter, defaultdict
from dataclasses import dataclass
import json
import math
import os
from pathlib import Path
import re
import shutil
from threading import Lock
import tempfile
import sys
import time
import uuid

from polling_pause import normalize_timestamp


REGISTER = "/api/worker-links/register"
LOOKUP = "/api/worker-links/lookup"
BIND = "/api/worker-links/bind"
WINDOW_MS = 30 * 60_000
# Keep a short pre-dispatch buffer because a dashboard row is recorded when a
# session finishes, while the worker can already have started before the
# coordinator receives the dispatch acknowledgement.
EARLY_MS = 2 * 60_000
LATE_MS = 2 * 60_000
LIFETIME_MS = 6 * 60 * 60_000
MAX_DISPATCHES = 256
MAX_ROWS = 512
WORKER = re.compile(r"orca_session_id:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
DISPATCH = re.compile(r"ctx_[0-9a-f]{12}")
BASE_FIELDS = {"worker_id", "dispatch_id", "dispatched_at_ms"}
TURN_FIELDS = {"user_turns", "assistant_turns"}


def now_ms():
    return int(time.time() * 1000)


def turns(row):
    values = row.get("user_turns"), row.get("assistant_turns")
    if all(type(n) is int and 0 < n <= 100_000 for n in values):
        return values
    return None


def stamp_ms(row):
    value = row.get("recorded_at")
    if type(value) not in (str, int, float):
        return None
    try:
        seconds = normalize_timestamp(value)
        if seconds and math.isfinite(seconds):
            return round(seconds * 1000)
    except (ValueError, TypeError, OverflowError, OSError):
        pass
    return None


@dataclass
class Dispatch:
    worker: str
    start: int
    expected: tuple | None
    ref: str
    bound: tuple | None = None

    def accepts(self, stamp, pair):
        return (self.start <= stamp <= self.start + WINDOW_MS
                and (not self.expected or not pair or self.expected == pair))

class WorkerLinks:
    """All mutation and both directions of the match share a single lock."""

    STATE_VERSION = 1

    def __init__(self, path=None):
        self.lock = Lock()
        self.dispatches = {}
        # Evidence is independent of row order, verdict, deadline and action IDs.
        self.rows = {}
        self.blocked_through = 0
        self.path = Path(path) if path is not None else None
        self._invalid_state = False
        if self.path is not None:
            self._load()

    @staticmethod
    def _pair(value):
        if (type(value) is not list or len(value) != 2
                or any(type(number) is not int or not 0 < number <= 100_000 for number in value)):
            return None
        return tuple(value)

    @staticmethod
    def _timestamp(value):
        return type(value) is int and -10**15 <= value <= 10**15

    def _warn(self, message):
        # State is local and contains no credentials. Keep malformed files in
        # place so an operator can inspect or recover them after a restart.
        try:
            print(f"Pirten worker-links state ignored: {message}", file=sys.stderr, flush=True)
        except Exception:
            pass

    def _decode_state(self, state):
        if type(state) is not dict or set(state) != {"version", "dispatches", "rows", "blocked_through"}:
            raise ValueError("invalid schema")
        if state["version"] != self.STATE_VERSION or type(state["dispatches"]) is not list:
            raise ValueError("unsupported version")
        if type(state["rows"]) is not list or len(state["dispatches"]) > MAX_DISPATCHES:
            raise ValueError("invalid collections")
        if len(state["rows"]) > MAX_ROWS or not self._timestamp(state["blocked_through"]):
            raise ValueError("invalid limits")

        dispatches = {}
        for item in state["dispatches"]:
            if type(item) is not dict or set(item) != {"worker_id", "dispatch_id", "dispatched_at_ms",
                                                        "expected", "ref", "bound", "status", "basis"}:
                raise ValueError("invalid dispatch")
            worker = item["worker_id"]
            key = item["dispatch_id"]
            if (type(worker) is not str or not WORKER.fullmatch(worker)
                    or type(key) is not str or not DISPATCH.fullmatch(key)
                    or not self._timestamp(item["dispatched_at_ms"])
                    or type(item["ref"]) is not str or not re.fullmatch(r"[0-9a-f]{12}", item["ref"])
                    or item["status"] not in ("pending", "inferred")
                    or type(item["basis"]) is not str
                    or key in dispatches):
                raise ValueError("invalid dispatch fields")
            expected = item["expected"]
            if expected is not None:
                expected = self._pair(expected)
                if expected is None:
                    raise ValueError("invalid expected turns")
            bound = item["bound"]
            if bound is not None:
                if (type(bound) is not list or len(bound) != 2 or not self._timestamp(bound[0])
                        or self._pair(bound[1]) is None):
                    raise ValueError("invalid binding")
                bound = (bound[0], self._pair(bound[1]))
            dispatches[key] = Dispatch(worker, item["dispatched_at_ms"], expected, item["ref"], bound)

        rows = {}
        for item in state["rows"]:
            if type(item) is not dict or set(item) != {"stamp", "pair", "count"}:
                raise ValueError("invalid evidence")
            stamp = item["stamp"]
            pair = item["pair"]
            if not self._timestamp(stamp):
                raise ValueError("invalid evidence timestamp")
            if pair is not None:
                pair = self._pair(pair)
                if pair is None:
                    raise ValueError("invalid evidence turns")
            count = item["count"]
            if type(count) is not int or not 0 < count <= 100_000 or (stamp, pair) in rows:
                raise ValueError("invalid evidence count")
            rows[stamp, pair] = count
        return dispatches, rows, state["blocked_through"]

    def _load(self):
        try:
            if self.path.parent.is_symlink() or self.path.is_symlink() or not self.path.is_file():
                return
            if self.path.stat().st_size > 1_048_576:
                raise ValueError("state file too large")
            state = json.loads(self.path.read_text(encoding="utf-8"))
            dispatches, rows, blocked = self._decode_state(state)
        except (OSError, ValueError, TypeError, RecursionError, OverflowError,
                json.JSONDecodeError) as error:
            self._invalid_state = True
            self._warn(str(error) or "invalid file")
            return
        self.dispatches = dispatches
        self.rows = rows
        self.blocked_through = blocked
        try:
            if self.path.parent != Path("."):
                os.chmod(self.path.parent, 0o700)
            os.chmod(self.path, 0o600)
        except OSError as error:
            self._warn(f"could not tighten state permissions: {error}")
        # Expire stale records during startup. Do not rewrite a file that was
        # rejected above, since the original remains useful for diagnosis.
        with self.lock:
            if self._expire(now_ms()):
                self._persist()

    def _state(self):
        results = self._results()
        return {
            "version": self.STATE_VERSION,
            "dispatches": [
                {"worker_id": entry.worker, "dispatch_id": key, "dispatched_at_ms": entry.start,
                 "expected": list(entry.expected) if entry.expected else None,
                 "ref": entry.ref,
                 "bound": [entry.bound[0], list(entry.bound[1])] if entry.bound else None,
                 "status": results[key]["status"], "basis": results[key]["basis"]}
                for key, entry in self.dispatches.items()
            ],
            "rows": [
                {"stamp": stamp, "pair": list(pair) if pair else None, "count": count}
                for (stamp, pair), count in self.rows.items()
            ],
            "blocked_through": self.blocked_through,
        }

    def _persist(self):
        if self.path is None:
            return
        temporary = None
        try:
            parent = self.path.parent
            if parent.is_symlink():
                raise OSError("state directory is a symlink")
            parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            # A relative test path can have ``.`` as its parent. Never change
            # the repository working directory's permissions as a side effect.
            if parent != Path("."):
                os.chmod(parent, 0o700)
            if self._invalid_state and self.path.exists() and not self.path.is_symlink():
                # Keep the rejected bytes for diagnosis before replacing the
                # live path with the first valid state written after startup.
                backup = parent / f"{self.path.name}.corrupt"
                shutil.copyfile(self.path, backup)
                os.chmod(backup, 0o600)
                self._warn(f"preserved rejected state as {backup.name}")
                self._invalid_state = False
            with tempfile.NamedTemporaryFile(dir=parent, mode="w", encoding="utf-8",
                                             prefix=f".{self.path.name}.", suffix=".tmp",
                                             delete=False) as output:
                temporary = Path(output.name)
                os.fchmod(output.fileno(), 0o600)
                json.dump(self._state(), output, separators=(",", ":"), ensure_ascii=True)
                output.flush()
                os.fsync(output.fileno())
            os.replace(temporary, self.path)
            os.chmod(self.path, 0o600)
        except (OSError, ValueError, TypeError) as error:
            self._warn(f"could not save state: {error}")
        finally:
            if temporary is not None:
                try:
                    temporary.unlink(missing_ok=True)
                except OSError:
                    pass

    def reset(self):
        with self.lock:
            self.dispatches.clear()
            self.rows.clear()
            self.blocked_through = 0
            self._persist()

    def _needed(self, stamp, now):
        # Keep a short buffer for registrations racing the collector. Older
        # rows are retained only inside a live dispatch's recording window.
        return stamp >= now - LATE_MS or any(
            (entry.bound and entry.bound[0] == stamp)
            or entry.start - EARLY_MS <= stamp <= entry.start + WINDOW_MS
            for entry in self.dispatches.values()
        )

    def _expire(self, now):
        changed = False
        cutoff = now - LIFETIME_MS
        for key, entry in list(self.dispatches.items()):
            if entry.start <= cutoff:
                # Expiring a competitor must never upgrade another dispatch.
                self.blocked_through = max(self.blocked_through, entry.start + WINDOW_MS)
                del self.dispatches[key]
                changed = True
        for key in list(self.rows):
            if key[0] <= cutoff or not self._needed(key[0], now):
                del self.rows[key]
                changed = True
        return changed

    def observe(self, rows):
        """Called only on fresh captures, including captures before registration."""
        with self.lock:
            now = now_ms()
            changed = self._expire(now)
            sample = Counter()
            for row in rows:
                stamp = stamp_ms(row)
                if stamp is not None and now - LIFETIME_MS < stamp <= now and self._needed(stamp, now):
                    sample[stamp, turns(row)] += 1

            # Keep evidence across pagination. Fill in missing turns only when
            # the same timestamp no longer has an incomplete row.
            for key, count in sample.items():
                stamp, pair = key
                if pair and (stamp, None) not in sample and self.rows.get((stamp, None)) == 1:
                    del self.rows[stamp, None]
                    changed = True
                previous = self.rows.get(key)
                self.rows[key] = max(count, self.rows.get(key, 0))
                changed |= previous != self.rows[key]
            if len(self.rows) > MAX_ROWS:
                # Do not infer uniqueness from a truncated history.
                oldest = sorted(self.rows, key=lambda k: k[0])[:-MAX_ROWS]
                self.blocked_through = max(self.blocked_through, oldest[-1][0])
                for key in oldest:
                    del self.rows[key]
                changed = True
            if changed:
                self._persist()

    def _results(self):
        candidates = defaultdict(list)
        owners = Counter()
        reserved = Counter(entry.bound for entry in self.dispatches.values() if entry.bound)
        for key, entry in self.dispatches.items():
            # An explicit bind is authoritative. It reserves that exact
            # evidence key so an unrelated temporal inference cannot claim it.
            if entry.bound:
                candidates[key] = [entry.bound]
                continue
            for evidence, count in self.rows.items():
                if entry.accepts(*evidence) and not reserved[evidence]:
                    candidates[key].append(evidence)
                    owners[evidence] += count

        results = {}
        for key, entry in self.dispatches.items():
            result = results[key] = {"ref": entry.ref, "dispatched_at_ms": entry.start,
                                     "status": "pending", "basis": "no_candidate"}
            possible = candidates[key]
            if entry.bound:
                # A bind can arrive just before the next collection. Keep the
                # association pending until the exact row is observed. Once it
                # is present, require a single matching evidence item.
                count = self.rows.get(entry.bound, 0)
                if count > 1 or reserved[entry.bound] > 1:
                    result["basis"] = "ambiguous"
                elif count == 1:
                    stamp, pair = entry.bound
                    result.update(status="inferred", recorded_at_ms=stamp,
                                  user_turns=pair[0], assistant_turns=pair[1],
                                  basis="explicit_binding")
                else:
                    result["basis"] = "binding_pending"
            elif entry.start <= self.blocked_through:
                result["basis"] = "incomplete_history"
            elif len(possible) > 1 or (possible and owners[possible[0]] > 1):
                result["basis"] = "ambiguous"
            elif possible:
                stamp, pair = possible[0]
                if pair is None:
                    result["basis"] = "missing_turns"
                else:
                    result.update(status="inferred", recorded_at_ms=stamp,
                                  user_turns=pair[0], assistant_turns=pair[1],
                                  basis="time_and_turns" if entry.expected else "time_window")
        return results

    def request(self, path, data):
        if (type(data) is not dict or type(data.get("worker_id")) is not str
                or not WORKER.fullmatch(data["worker_id"])):
            raise ValueError
        worker = data["worker_id"]
        with self.lock:
            now = now_ms()
            changed = self._expire(now)
            if changed:
                self._persist()
            if path == LOOKUP:
                if set(data) != {"worker_id"}:
                    raise ValueError
                results = self._results()
                return 200, {"links": [results[key] for key, entry in self.dispatches.items()
                                      if entry.worker == worker]}

            if path == BIND:
                allowed = (BASE_FIELDS - {"dispatched_at_ms"}) | {"recorded_at_ms"}
                with_turns = allowed | TURN_FIELDS
                if set(data) not in (allowed, with_turns):
                    raise ValueError
                key, stamp = data["dispatch_id"], data["recorded_at_ms"]
                expected = turns(data)
                if (type(key) is not str or not DISPATCH.fullmatch(key)
                        or type(stamp) is not int
                        or ("user_turns" in data and expected is None)):
                    raise ValueError
                entry = self.dispatches.get(key)
                if not entry or entry.worker != worker:
                    return 409, {"error": "dispatch_not_found"}
                if not now - LIFETIME_MS <= stamp <= now + WINDOW_MS:
                    raise ValueError
                matches = [(evidence, count) for evidence, count in self.rows.items()
                           if evidence[0] == stamp and (expected is None or evidence[1] == expected)]
                if len(matches) != 1 or matches[0][1] != 1:
                    return 409, {"error": "binding_candidate_ambiguous" if matches else
                                 "binding_candidate_missing"}
                evidence = matches[0][0]
                if entry.bound and entry.bound != evidence:
                    return 409, {"error": "binding_conflict"}
                if entry.expected and evidence[1] != entry.expected:
                    return 409, {"error": "binding_conflict"}
                for other in self.dispatches.values():
                    if other is not entry and other.bound == evidence:
                        return 409, {"error": "binding_conflict"}
                entry.bound = evidence
                if not entry.expected:
                    entry.expected = evidence[1]
                self._persist()
                return 200, self._results()[key]

            if path != REGISTER or set(data) not in (BASE_FIELDS, BASE_FIELDS | TURN_FIELDS):
                raise ValueError
            key, start = data["dispatch_id"], data["dispatched_at_ms"]
            expected = turns(data)
            if (type(key) is not str or not DISPATCH.fullmatch(key) or type(start) is not int
                    or ("user_turns" in data and expected is None)):
                raise ValueError
            entry = self.dispatches.get(key)
            if entry:
                if (entry.worker != worker or entry.start != start
                        or (entry.expected and expected and expected != entry.expected)):
                    return 409, {"error": "dispatch_conflict"}
                if expected:
                    entry.expected = expected
            else:
                if not now - LATE_MS <= start <= now:
                    raise ValueError
                if len(self.dispatches) >= MAX_DISPATCHES:
                    return 429, {"error": "capacity"}
                self.dispatches[key] = Dispatch(worker, start, expected, uuid.uuid4().hex[:12])
            self._persist()
            return 200, self._results()[key]

    def annotate(self, rows):
        """Only decorate the caller's local copy of the public rows."""
        with self.lock:
            if self._expire(now_ms()):
                self._persist()
            candidates = defaultdict(set)
            for dispatch_id, result in self._results().items():
                if result["status"] == "inferred":
                    candidates[(result["recorded_at_ms"],
                                (result["user_turns"], result["assistant_turns"]))].add(
                                    (result["ref"], dispatch_id))
            # A duplicate evidence key is not a safe association. Leave the
            # public row undecorated instead of selecting whichever dispatch
            # happened to be visited last.
            matches = {
                key: next(iter(pairs))[0]
                for key, pairs in candidates.items() if len(pairs) == 1
            }
            if matches:
                for index, row in enumerate(rows):
                    ref = matches.get((stamp_ms(row), turns(row)))
                    if ref:
                        rows[index] = {**row, "worker_ref": ref}

    def metadata(self, rows):
        """Return local link metadata for fresh rows without mutating them.

        The dashboard API intentionally exposes only ``worker_ref`` on local
        rows. Notifications additionally need the dispatch ID, so this method
        keeps that association inside the server and returns it only to the
        notifier.
        """
        if not isinstance(rows, list):
            return {}
        with self.lock:
            if self._expire(now_ms()):
                self._persist()
            candidates = defaultdict(set)
            results = self._results()
            for key, entry in self.dispatches.items():
                result = results.get(key)
                if result and result.get("status") == "inferred":
                    candidates[(result["recorded_at_ms"],
                                (result["user_turns"], result["assistant_turns"]))].add(
                                    (result["ref"], key))
            # Do not guess when two dispatches resolve to the same evidence.
            # The notifier needs both fields from one complete association.
            matches = {}
            for evidence, pairs in candidates.items():
                if len(pairs) == 1:
                    worker_ref, dispatch_id = next(iter(pairs))
                    matches[evidence] = {"worker_ref": worker_ref, "dispatch_id": dispatch_id}
            return {
                index: matches[(stamp_ms(row), turns(row))]
                for index, row in enumerate(rows)
                if isinstance(row, dict) and (stamp_ms(row), turns(row)) in matches
            }


def unique_object(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError
    return result


def handle_links(handler, links, local_request):
    """Dedicated POST routes. Never fall through to a refresh or action."""
    if handler.path not in (REGISTER, LOOKUP, BIND):
        return False
    handler.close_connection = True
    fields = handler.headers
    if (not local_request(handler)
            or any(name.lower().startswith(("sec-fetch-", "x-forwarded-"))
                   or name.lower() in ("origin", "referer", "x-real-ip") for name in fields)):
        handler._json(403, {"error": "local_only"})
        return True
    if fields.get_all("Content-Type") != ["application/json"]:
        handler._json(415, {"error": "json_required"})
        return True
    try:
        lengths = fields.get_all("Content-Length", [])
        if (len(lengths) != 1 or not re.fullmatch(r"[1-9][0-9]{0,2}", lengths[0])
                or int(lengths[0]) > 512 or "Transfer-Encoding" in fields):
            raise ValueError
        size = int(lengths[0])
        body = handler.rfile.read(size)
        if len(body) != size:
            raise ValueError
        data = json.loads(body.decode("ascii"), object_pairs_hook=unique_object)
        code, result = links.request(handler.path, data)
    except (ValueError, RecursionError, OSError):
        code, result = 400, {"error": "invalid_registration"}
    handler._json(code, result)
    return True
