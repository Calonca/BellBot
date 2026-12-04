"""Durable three-strike attempt store for the BellBot web twin.

The semantics are declared once in src/web-app/BRIDGE.md ("Guest verification attempts");
this module implements them for the twin, which serves one guest at a time.

The strike counter belongs to the stay (keyed by booking reference), not to the page
and not to the server process: every mutation is written to disk atomically (temp file
in the same directory, flush + fsync, then os.replace) and reloaded on startup.

Clearing rules — a counter goes away only when:
  1. the operator explicitly starts a new visit for that stay (new_visit), or
  2. a different booking reference is opened: the twin serves one guest at a time, so
     any operation naming a reference drops the counters of every other reference.

Exactly-once: mutations carry a requestId. Applied ids are remembered (bounded: the
last MAX_IDS) together with the response they produced; a repeat returns the recorded
response without mutating, even across a server restart.

Standard library only. Internally synchronized: callers need no external lock.
"""
import copy
import json
import os
import tempfile
import threading
import time

RESULTS = ("livenessFailed", "inconclusive", "noMatch", "match")
MAX_STRIKES = 3        # three failed attempts send the guest to the desk
MAX_IDS = 200          # request ids remembered for exactly-once
MAX_HISTORY = 100      # entries kept per stay, oldest dropped first
VERSION = 1


def _zero():
    return {"count": 0, "sticky": False, "history": []}


class AttemptStore:
    def __init__(self, path, max_ids=MAX_IDS):
        self.path = path
        self.max_ids = max_ids
        self.lock = threading.Lock()
        self.stays = {}       # booking reference -> {"count", "sticky", "history"}
        self.applied = {}     # requestId -> {"ref", "op", "resp"}: the response it produced
        self.id_order = []    # requestIds in application order, for bounded eviction
        self._load()

    # ------------------------------------------------------------------ persistence

    def _load(self):
        try:
            with open(self.path) as f:
                data = json.load(f)
        except FileNotFoundError:
            return
        except (OSError, ValueError):
            # A corrupt store must not stop the server, but it is evidence: keep it.
            try:
                os.replace(self.path, self.path + ".corrupt")
            except OSError:
                pass
            return
        if not isinstance(data, dict) or data.get("version") != VERSION:
            return
        stays = data.get("stays")
        if isinstance(stays, dict):
            for ref, a in stays.items():
                if isinstance(a, dict) and isinstance(a.get("count"), int) and isinstance(a.get("history"), list):
                    self.stays[str(ref)] = {"count": a["count"], "sticky": bool(a.get("sticky")),
                                            "history": [h for h in a["history"] if isinstance(h, dict)]}
        applied = data.get("applied")
        if isinstance(applied, dict):
            self.applied = {str(k): v for k, v in applied.items()
                            if isinstance(v, dict) and "ref" in v and "op" in v
                            and isinstance(v.get("resp"), dict)}
        order = data.get("idOrder")
        if isinstance(order, list):
            self.id_order = [str(i) for i in order if str(i) in self.applied]
            # Rebuild the map for any ids missing from the order list (defensive).
            for rid in self.applied:
                if rid not in self.id_order:
                    self.id_order.append(rid)
        self._evict_ids()

    def _save(self):
        """Atomic write: temp file in the same directory, flush + fsync, os.replace."""
        directory = os.path.dirname(self.path) or "."
        fd, tmp = tempfile.mkstemp(dir=directory, prefix=".attempts-", suffix=".tmp")
        try:
            with os.fdopen(fd, "w") as f:
                json.dump({"version": VERSION, "stays": self.stays,
                           "applied": self.applied, "idOrder": self.id_order}, f)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, self.path)
            try:  # fsync the directory so the rename itself is durable
                dfd = os.open(directory, os.O_RDONLY)
                try:
                    os.fsync(dfd)
                finally:
                    os.close(dfd)
            except OSError:
                pass
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise

    # ------------------------------------------------------------------ internals (lock held)

    def _drop_other_stays(self, ref):
        """The twin serves one guest at a time: opening a reference retires every other one."""
        others = [r for r in self.stays if r != ref]
        for r in others:
            del self.stays[r]
        return bool(others)

    def _counter(self, ref):
        return self.stays.setdefault(ref, _zero())

    def _evict_ids(self):
        while len(self.id_order) > self.max_ids:
            self.applied.pop(self.id_order.pop(0), None)

    def _snapshot(self, counter, blocked=False):
        out = {"count": counter["count"], "sticky": counter["sticky"],
               "history": copy.deepcopy(counter["history"])}
        if blocked or counter["sticky"] or counter["count"] >= MAX_STRIKES:
            out["blocked"] = True
        return out

    def _state(self):
        return copy.deepcopy(self.stays), copy.deepcopy(self.applied), list(self.id_order)

    def _save_or_restore(self, before):
        """If the durable write fails, memory must not claim what the disk does not have."""
        try:
            self._save()
        except BaseException:
            self.stays, self.applied, self.id_order = before
            raise

    def _once(self, ref, op, request_id, fn):
        """Exactly-once wrapper. fn() applies the mutation and returns the response.

        A requestId is scoped to the stay it was applied for: a repeat returns the
        recorded response untouched, including across a server restart. Replays never
        clear another stay's counter or advance one."""
        if request_id is not None:
            request_id = str(request_id)
            seen = self.applied.get(request_id)
            if seen is not None and seen["ref"] == ref and seen["op"] == op:
                return copy.deepcopy(seen["resp"])  # replay: same result, no mutation
        before = self._state()
        resp = fn()
        if request_id is not None:
            self.applied[request_id] = {"ref": ref, "op": op, "resp": copy.deepcopy(resp)}
            self.id_order.append(request_id)
            self._evict_ids()
        self._save_or_restore(before)
        return copy.deepcopy(resp)

    # ------------------------------------------------------------------ operations

    def get(self, ref):
        """Read the counter for a stay. Never clears it; opening a different reference
        retires the counters of all other references."""
        ref = str(ref)
        with self.lock:
            before = self._state()
            dropped = self._drop_other_stays(ref)
            snap = self._snapshot(self._counter(ref))
            if dropped:
                self._save_or_restore(before)
            return snap

    def record(self, ref, result, cause=None, request_id=None):
        """Record one verification attempt. A match is not a strike; everything else is.
        noMatch additionally sticks: once set, further attempts are blocked forever
        (for this visit) and never counted."""
        if result not in RESULTS:
            raise ValueError("unknown attempt result")
        if cause is not None:
            if not isinstance(cause, str):
                raise ValueError("cause must be a string")
            cause = cause[:100]
        ref = str(ref)
        with self.lock:
            def apply():
                self._drop_other_stays(ref)
                a = self._counter(ref)
                if a["sticky"]:
                    return self._snapshot(a, blocked=True)
                if result != "match":
                    a["count"] = min(a["count"] + 1, MAX_STRIKES)  # never drift past escalation
                if result == "noMatch":
                    a["sticky"] = True
                a["history"].append({"result": result, "cause": cause, "at": time.strftime("%H:%M:%S")})
                del a["history"][:-MAX_HISTORY]
                return self._snapshot(a)
            return self._once(ref, "record", request_id, apply)

    def new_visit(self, ref, request_id=None):
        """Explicit operator action: start a new visit for this stay. The only way,
        besides opening a different booking reference, that a counter clears."""
        ref = str(ref)
        with self.lock:
            def apply():
                self._drop_other_stays(ref)
                self.stays[ref] = _zero()
                return self._snapshot(self.stays[ref])
            return self._once(ref, "newVisit", request_id, apply)
