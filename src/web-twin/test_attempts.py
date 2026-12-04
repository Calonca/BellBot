"""Tests for the durable three-strike store and the /api/attempts route.

    python3 -m unittest discover src/web-twin
"""
import json
import os
import sys
import tempfile
import threading
import types
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import server  # noqa: E402  (the server must stay importable, no model key needed)
from attempts import AttemptStore  # noqa: E402

REF = "ML-2048"


class StoreTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = os.path.join(self.tmp.name, "attempts.store.json")
        self.store = AttemptStore(self.path)

    def reload(self):
        """A fresh process reading the same file."""
        return AttemptStore(self.path)

    def test_persistence_across_reload(self):
        self.store.record(REF, "livenessFailed", "holdStill", "r1")
        self.store.record(REF, "inconclusive", "moreLight", "r2")
        again = self.reload()
        a = again.get(REF)
        self.assertEqual(a["count"], 2)
        self.assertFalse(a["sticky"])
        self.assertEqual([h["result"] for h in a["history"]], ["livenessFailed", "inconclusive"])
        self.assertEqual([h["cause"] for h in a["history"]], ["holdStill", "moreLight"])

    def test_repeated_request_id_is_exactly_once(self):
        first = self.store.record(REF, "inconclusive", "holdStill", "same-id")
        second = self.store.record(REF, "inconclusive", "holdStill", "same-id")
        self.assertEqual(first, second)
        self.assertEqual(second["count"], 1)
        self.assertEqual(len(second["history"]), 1)
        # ... even across a restart: the applied ids are part of the store.
        third = self.reload().record(REF, "inconclusive", "holdStill", "same-id")
        self.assertEqual(third["count"], 1)
        self.assertEqual(len(third["history"]), 1)
        self.assertEqual(self.reload().get(REF)["count"], 1)

    def test_idempotent_reset(self):
        self.store.record(REF, "noMatch", None, "r1")
        a = self.store.new_visit(REF, "reset-1")
        b = self.store.new_visit(REF, "reset-1")
        self.assertEqual(a, b)
        self.assertEqual(self.reload().get(REF), {"count": 0, "sticky": False, "history": []})

    def test_request_id_is_scoped_to_its_operation(self):
        self.store.new_visit(REF, "shared")
        a = self.store.record(REF, "inconclusive", "holdStill", "shared")
        self.assertEqual(a["count"], 1)  # the reset's response is not replayed for a record

    def test_sticky_no_match_survives_reload_and_never_softens(self):
        self.store.record(REF, "noMatch", None, "r1")
        again = self.reload()
        self.assertTrue(again.get(REF)["sticky"])
        blocked = again.record(REF, "match", None, "r2")
        self.assertTrue(blocked["blocked"])
        self.assertEqual(blocked["count"], 1)  # a match under sticky noMatch counts nothing
        blocked = again.record(REF, "inconclusive", "holdStill", "r3")
        self.assertTrue(blocked["blocked"])
        self.assertEqual(blocked["count"], 1)
        self.assertTrue(self.reload().get(REF)["sticky"])

    def test_three_strikes_block_and_survive_reload(self):
        for i in range(3):
            a = self.store.record(REF, "inconclusive", "holdStill", "r%d" % i)
        self.assertEqual(a["count"], 3)
        self.assertTrue(a["blocked"])
        again = self.reload()
        self.assertEqual(again.get(REF)["count"], 3)
        self.assertTrue(again.get(REF)["blocked"])
        # A fourth attempt cannot move the counter past escalation.
        self.assertEqual(again.record(REF, "inconclusive", "holdStill", "r4")["count"], 3)

    def test_reset_only_on_an_explicit_new_visit(self):
        self.store.record(REF, "inconclusive", "holdStill", "r1")
        self.store.record(REF, "match", None, "r2")  # a successful check-in does not clear
        for _ in range(3):
            self.assertEqual(self.reload().get(REF)["count"], 1)
        self.assertEqual(self.reload().get(REF)["count"], 1)
        self.assertEqual(self.reload().new_visit(REF, "visit-2")["count"], 0)
        self.assertEqual(self.reload().get(REF)["count"], 0)

    def test_a_different_booking_reference_clears_the_stale_counter(self):
        self.store.record("ML-2048", "noMatch", None, "r1")
        self.assertTrue(self.store.get("ML-2048")["sticky"])
        other = self.store.get("ML-9999")   # a different guest is opened at the twin
        self.assertEqual(other["count"], 0)
        self.assertFalse(other["sticky"])
        self.assertEqual(self.reload().get("ML-9999")["count"], 0)

    def test_unknown_result_is_rejected_without_writing(self):
        with self.assertRaises(ValueError):
            self.store.record(REF, "maybe", None, "r1")
        self.assertEqual(self.reload().get(REF)["count"], 0)

    def test_writes_are_atomic_and_leave_no_temp_files(self):
        self.store.record(REF, "inconclusive", "holdStill", "r1")
        names = os.listdir(self.tmp.name)
        self.assertEqual(names, ["attempts.store.json"])
        with open(self.path) as f:
            self.assertEqual(json.load(f)["version"], 1)
        self.assertEqual(len(self.store.applied), 1)

    def test_applied_ids_are_bounded(self):
        store = AttemptStore(self.path, max_ids=5)
        for i in range(9):
            store.record(REF, "inconclusive", "holdStill", "id-%d" % i)
        self.assertEqual(len(store.applied), 5)
        self.assertEqual(len(AttemptStore(self.path).applied), 5)
        self.assertEqual(len(store.get(REF)["history"]), 9)
        # The newest id still replays (no growth); an evicted one is applied again (grows).
        store.record(REF, "inconclusive", "holdStill", "id-8")
        self.assertEqual(len(store.get(REF)["history"]), 9)
        store.record(REF, "inconclusive", "holdStill", "id-0")
        self.assertEqual(len(store.get(REF)["history"]), 10)

    def test_history_is_bounded(self):
        for i in range(150):
            self.store.record(REF, "inconclusive", "holdStill", "id-%d" % i)
        self.assertLessEqual(len(self.reload().get(REF)["history"]), 100)

    def test_failed_write_does_not_advance_memory(self):
        store = AttemptStore(os.path.join(self.tmp.name, "missing-dir", "store.json"))
        with self.assertRaises(OSError):
            store.record(REF, "inconclusive", "holdStill", "r1")
        self.assertEqual(store.get(REF)["count"], 0)  # memory still matches the (absent) disk
        self.assertEqual(store.applied, {})

    def test_corrupt_store_is_kept_aside_and_starts_empty(self):
        with open(self.path, "w") as f:
            f.write("{not json")
        again = AttemptStore(self.path)
        self.assertEqual(again.get(REF)["count"], 0)
        self.assertTrue(os.path.exists(self.path + ".corrupt"))

    def test_concurrent_records_count_once_each(self):
        def worker(i):
            self.store.record(REF, "inconclusive", "holdStill", "id-%d" % i)
        threads = [threading.Thread(target=worker, args=(i,)) for i in range(12)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(self.reload().get(REF)["count"], 3)  # 12 attempts, clamped at three
        self.assertEqual(len(self.reload().get(REF)["history"]), 12)


class RouteTest(unittest.TestCase):
    """/api/attempts must use the module, not a second copy of the rules."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = AttemptStore(os.path.join(self.tmp.name, "attempts.store.json"))
        self.handler = object.__new__(server.Handler)
        self.handler.twin = types.SimpleNamespace(attempts=self.store)

    def call(self, body):
        return self.handler.attempts(body)

    def test_route_assigns_the_store(self):
        a = self.call({"op": "record", "result": "inconclusive", "cause": "holdStill", "requestId": "x1"})
        self.assertEqual(a["count"], 1)
        self.assertEqual(self.call({"op": "record", "result": "inconclusive", "requestId": "x1"})["count"], 1)
        self.assertEqual(self.call({"op": "get"})["count"], 1)
        self.assertEqual(self.call({"op": "reset", "requestId": "x2"})["count"], 0)
        self.assertEqual(self.call({"op": "newVisit", "requestId": "x3"})["count"], 0)

    def test_route_rejects_bad_input(self):
        with self.assertRaises(ValueError):
            self.call({"op": "record", "result": "maybe"})
        with self.assertRaises(ValueError):
            self.call({"op": "drop"})
        with self.assertRaises(ValueError):
            self.call({"op": "record", "result": "match", "requestId": ""})
        with self.assertRaises(ValueError):
            self.call({"op": "record", "result": "match", "requestId": "x" * 201})

    def test_route_persists_three_strikes(self):
        for i in range(3):
            a = self.call({"op": "record", "result": "noMatch" if i == 2 else "inconclusive",
                           "requestId": "s%d" % i})
        self.assertTrue(a["blocked"])
        self.assertEqual(AttemptStore(self.store.path).get(REF)["count"], 3)


if __name__ == "__main__":
    unittest.main()
