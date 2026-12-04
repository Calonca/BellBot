import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { startOfDay } from "../src/durable/store.ts";
import { call, quality, scan, seedFor, tempStore } from "./testkit.ts";

const REF = "ML-2048";
const begin = (store: Awaited<ReturnType<ReturnType<typeof tempStore>["open"]>>, requestId: string, reference = REF) =>
  call(store, "face.begin", { reference, requestId });

/* ============================================================ attempts (src/web-durable/test/attempts.test.mjs) */

test("three quality strikes block the stay, and the third says so", async (t) => {
  const store = await tempStore(t).open();
  t.after(() => store.close());

  for (let i = 1; i <= 2; i++) {
    const r = await scan(store, quality("Hold still after the head turn."), { requestId: "strike-" + i });
    assert.equal(r.record.qualityFailures, i);
    assert.equal(r.blocked, false);
    assert.match(r.message, new RegExp("You have " + (3 - i) + " more attempt"));
  }
  const third = await scan(store, quality("Face tracked. Waiting for TrueDepth."), { requestId: "strike-3" });
  assert.equal(third.record.qualityFailures, 3);
  assert.equal(third.blocked, true);
  assert.equal(
    third.message,
    "Face tracked. Waiting for TrueDepth. Three scans could not be completed. Please visit reception with your ID."
  );

  const lookup = await call(store, "arrival.lookup", { reference: REF });
  assert.equal(lookup.blocked, true);
  assert.equal(lookup.returning, true);
  await assert.rejects(() => begin(store, "later"), /reception/, "a blocked stay refuses to start another scan");
});

test("noMatch sticks and never clears on retry", async (t) => {
  const store = await tempStore(t).open();
  t.after(() => store.close());

  const first = await scan(store, "noMatch", { requestId: "nm-1" });
  assert.equal(first.record.result, "noMatch");
  assert.equal(first.record.qualityFailures, 0, "a noMatch is not a quality strike");
  assert.equal(first.blocked, true);
  assert.equal(first.message, "Your face did not match the guest identity. Please visit reception with your ID.");

  await assert.rejects(() => scan(store, "matched", { requestId: "nm-2" }), /reception/);
  await assert.rejects(() => scan(store, quality("Too dark."), { requestId: "nm-3" }), /reception/);
  const after = await call(store, "arrival.lookup", { reference: REF });
  assert.equal(after.record.result, "noMatch");
  assert.equal(after.record.qualityFailures, 0, "a blocked stay never counts further attempts");
  assert.equal(after.history.length, 1);
});

test("only an explicit new visit, or a different reference, clears", async (t) => {
  const store = await tempStore(t).open();
  t.after(() => store.close());

  await scan(store, "noMatch", { requestId: "r1" });
  await call(store, "arrival.confirm", { reference: REF, requestId: "r2" }); // a successful check-in does not clear
  assert.equal((await call(store, "arrival.lookup", { reference: REF })).blocked, true);
  await call(store, "session.end", { reference: REF, requestId: "r3" }); // nor does ending the session
  assert.equal((await call(store, "arrival.lookup", { reference: REF })).blocked, true);

  const cleared = await call(store, "gate.startNewArrival", { reference: REF, requestId: "r4" });
  assert.equal(cleared.cleared, true);
  assert.deepEqual(cleared.record, { qualityFailures: 0, result: null, active: null, completed: null });
  const after = await call(store, "arrival.lookup", { reference: REF });
  assert.equal(after.blocked, false);
  assert.equal(after.message, "");
});

test("a different booking reference does not inherit strikes, and retires the old one", async (t) => {
  const store = await tempStore(t).open();
  t.after(() => store.close());

  await scan(store, "noMatch", { reference: "ML-2048", requestId: "a1" });
  const other = await call(store, "arrival.lookup", { reference: "ML-3176" });
  assert.equal(other.record.qualityFailures, 0);
  assert.equal(other.record.result, null);
  assert.equal(other.blocked, false, "a fresh reference starts with no strikes");

  await call(store, "gate.startNewArrival", { reference: "ML-3176", requestId: "a2" });
  const back = await call(store, "arrival.lookup", { reference: "ML-2048" });
  assert.equal(back.blocked, false, "the explicit new arrival retired the other stay");
  assert.equal(back.record.completed, null);
});

test("a matched scan clears the quality count but stays in the history", async (t) => {
  const store = await tempStore(t).open();
  t.after(() => store.close());

  await scan(store, quality("Hold still."), { requestId: "m1" });
  const matched = await scan(store, "matched", { requestId: "m2" });
  assert.equal(matched.record.qualityFailures, 0);
  assert.equal(matched.record.result, "matched");
  assert.equal(matched.history.length, 2);
  assert.deepEqual(matched.history[1].result, "matched");
});

test("a scan is claimed under its requestId, and an outcome without a claim is refused", async (t) => {
  const store = await tempStore(t).open();
  t.after(() => store.close());

  const claimed = await begin(store, "scan-1");
  assert.equal(claimed.record.active, "scan-1");
  assert.equal((await begin(store, "scan-1")).record.active, "scan-1", "re-claiming the same scan is not a second one");
  await assert.rejects(
    () => call(store, "face.begin", { reference: REF, requestId: "other", result: "matched" }),
    /could not be recorded/
  );
  const done = await call(store, "face.begin", { reference: REF, requestId: "scan-1", result: "matched" });
  assert.equal(done.changed, true);
  assert.equal(done.record.active, null);
  assert.equal(done.record.completed, "scan-1");
  await assert.rejects(() => begin(store, "scan-1"), /already completed/, "a finished requestId cannot start another scan");
});

/* ============================================================ exactly-once (src/web-durable/test/exactly-once.test.mjs) */

test("the same outcome twice records one strike and returns the first result", async (t) => {
  const store = await tempStore(t).open();
  t.after(() => store.close());

  await call(store, "face.begin", { reference: REF, requestId: "once-1" });
  const first = await call(store, "face.begin", { reference: REF, requestId: "once-1", result: quality("Hold still.") });
  const again = await call(store, "face.begin", { reference: REF, requestId: "once-1", result: quality("Hold still.") });
  assert.equal(first.changed, true);
  assert.equal(again.replayed, true, "the journal marks the replay");
  assert.equal(again.changed, false, "a replay mutates nothing");
  assert.deepEqual(again.record, first.record, "the journal answers the replay with the live record");
  assert.deepEqual(again.history, first.history);
  const read = await call(store, "arrival.lookup", { reference: REF });
  assert.equal(read.record.qualityFailures, 1, "one strike, not two");
  assert.equal(read.history.length, 1);
});

test("exactly-once holds across a reopen", async (t) => {
  const temp = tempStore(t);
  const first = await temp.open();
  await call(first, "face.begin", { reference: REF, requestId: "once-2" });
  const original = await call(first, "face.begin", { reference: REF, requestId: "once-2", result: "noMatch" });
  await first.close();

  const second = await temp.open();
  t.after(() => second.close());
  const replay = await call(second, "face.begin", { reference: REF, requestId: "once-2", result: "noMatch" });
  assert.equal(replay.replayed, true, "the journal is durable, not in memory");
  assert.deepEqual(replay.record, original.record);
  const read = await call(second, "arrival.lookup", { reference: REF });
  assert.equal(read.history.length, 1);
  assert.equal(read.record.qualityFailures, 0);
});

test("concurrent calls with one requestId mutate once", async (t) => {
  const store = await tempStore(t).open();
  t.after(() => store.close());
  await call(store, "face.begin", { reference: REF, requestId: "once-race" });
  const args = { reference: REF, requestId: "once-race", result: quality("Too dark.") };
  const results = await Promise.all([
    call(store, "face.begin", args),
    call(store, "face.begin", args),
    call(store, "face.begin", args)
  ]);
  for (const r of results) assert.deepEqual(r.record, results[0].record);
  assert.equal(results.filter((r: { changed?: boolean }) => r.changed).length, 1, "exactly one call mutates");
  assert.equal((await call(store, "arrival.lookup", { reference: REF })).record.qualityFailures, 1);
});

test("a replay answers with the live record, never a stale snapshot", async (t) => {
  // Found by driving the real service: replaying the outcome of the first scan after two more
  // strikes answered "you have 2 more attempts, blocked: false" while the stay was at the desk.
  const store = await tempStore(t).open();
  t.after(() => store.close());

  for (const id of ["late-1", "late-2", "late-3"]) {
    await call(store, "face.begin", { reference: REF, requestId: id });
    await call(store, "face.begin", { reference: REF, requestId: id, result: quality("Hold still.") });
  }
  const stale = await call(store, "face.begin", { reference: REF, requestId: "late-1", result: quality("Hold still.") });
  assert.equal(stale.replayed, true);
  assert.equal(stale.blocked, true, "the replay must not say the guest may try again");
  assert.equal(stale.record.qualityFailures, 3);
  assert.equal(stale.history.length, 3);
});

test("confirm is exactly-once, and the proposal is consumed once", async (t) => {
  const temp = tempStore(t);
  const seed = seedFor(REF);
  const first = await temp.open();
  await call(first, "stay.snapshot", { ...seed, requestId: "c0" });
  const day = Date.parse(seed.stay.checkIn) + 2 * 86400e3;
  const proposal = await call(first, "stay.propose", {
    reference: REF,
    kind: "car",
    pickup: new Date(day).toISOString(),
    destination: "Basel SBB",
    requestId: "c1"
  });
  const confirmed = await call(first, "stay.confirm", { reference: REF, id: proposal.id, requestId: "c2" });
  assert.equal(confirmed.car.destination, "Basel SBB");
  await first.close();

  const second = await temp.open();
  t.after(() => second.close());
  const replay = await call(second, "stay.confirm", { reference: REF, id: proposal.id, requestId: "c2" });
  assert.deepEqual(replay, confirmed, "a replay after a restart returns the first snapshot");
  await assert.rejects(
    () => call(second, "stay.confirm", { reference: REF, id: proposal.id, requestId: "c3" }),
    /Review the current details/
  );
});

test("the requestId is the identity, not the payload", async (t) => {
  const store = await tempStore(t).open();
  t.after(() => store.close());
  const first = await call(store, "arrival.confirm", { reference: REF, requestId: "shared" });
  const reused = await call(store, "arrival.confirm", { reference: REF, requestId: "shared" });
  assert.deepEqual(reused, first, "one requestId is one mutation, whatever payload is resent with it");
});

test("one requestId cannot be a claim and an outcome", async (t) => {
  const store = await tempStore(t).open();
  t.after(() => store.close());
  const claimed = await call(store, "face.begin", { reference: REF, requestId: "phase" });
  assert.equal(claimed.record.active, "phase");
  const recorded = await call(store, "face.begin", { reference: REF, requestId: "phase", result: "matched" });
  assert.equal(recorded.changed, true, "the two phases share a requestId and are journaled apart");
  assert.equal(recorded.record.completed, "phase");
});

/* ============================================================ persistence (src/web-durable/test/persistence.test.mjs) */

test("the attempt record survives closing and reopening the same SQLite file", async (t) => {
  const temp = tempStore(t);
  const first = await temp.open();
  await scan(first, quality("Hold still."), { requestId: "p1" });
  await scan(first, "noMatch", { requestId: "p2" });
  await first.close();

  assert.ok(existsSync(temp.file), "the SQLite file is on disk");
  const second = await temp.open();
  t.after(() => second.close());
  const after = await call(second, "arrival.lookup", { reference: REF });
  assert.equal(after.record.qualityFailures, 1);
  assert.equal(after.record.result, "noMatch");
  assert.equal(after.record.completed, "p2");
  assert.equal(after.blocked, true);
  assert.equal(after.history.length, 2);
  assert.deepEqual(after.history[1].result, "noMatch");
});

test("the stay ledger and its proposals survive a reopen", async (t) => {
  const temp = tempStore(t);
  const seed = seedFor(REF);
  const first = await temp.open();
  const opened = await call(first, "stay.snapshot", { ...seed, requestId: "s0" });
  assert.equal(opened.stay.confirmationCode, REF);
  assert.equal(opened.car, null);

  const day = Date.parse(seed.stay.checkIn) + 4 * 86400e3;
  const proposal = await call(first, "stay.propose", {
    reference: REF,
    kind: "checkout",
    date: new Date(day).toISOString(),
    requestId: "s1"
  });
  assert.equal(proposal.title, "Change checkout");
  await first.close();

  const second = await temp.open();
  t.after(() => second.close());
  const reopened = await call(second, "stay.snapshot", { reference: REF });
  assert.equal(reopened.stay.checkOut, seed.stay.checkOut, "nothing was confirmed yet");
  const confirmed = await call(second, "stay.confirm", { reference: REF, id: proposal.id, requestId: "s2" });
  // the bridge's `date` is noon UTC and the ledger stores the Zurich day start, as ReservationStore does
  assert.equal(Date.parse(confirmed.stay.checkOut), startOfDay(day), "the proposal stored before the restart is still confirmable");
});

test("a booking is seeded once: a stale seed never overwrites the durable ledger", async (t) => {
  const temp = tempStore(t);
  const store = await temp.open();
  t.after(() => store.close());
  const seed = seedFor(REF);
  await call(store, "stay.snapshot", { ...seed, requestId: "k1" });
  const day = Date.parse(seed.stay.checkIn) + 4 * 86400e3;
  const p = await call(store, "stay.propose", { reference: REF, kind: "checkout", date: new Date(day).toISOString(), requestId: "k2" });
  await call(store, "stay.confirm", { reference: REF, id: p.id, requestId: "k3" });
  const again = await call(store, "stay.snapshot", { ...seed, requestId: "k4" });
  assert.equal(Date.parse(again.stay.checkOut), startOfDay(day));
});

/* ============================================================ stay (src/web-durable/test/stay.test.mjs) */

test("a proposal rejects the same errors the app does", async (t) => {
  const store = await tempStore(t).open();
  t.after(() => store.close());
  const seed = seedFor(REF);
  await call(store, "stay.snapshot", { ...seed, requestId: "v0" });

  await assert.rejects(
    () => call(store, "stay.propose", { reference: REF, kind: "checkout", date: "not a date" }),
    /Choose a future checkout/
  );
  await assert.rejects(
    () => call(store, "stay.propose", { reference: REF, kind: "checkout", date: seed.stay.checkOut }),
    /already your checkout date/
  );
  await assert.rejects(
    () =>
      call(store, "stay.propose", {
        reference: REF,
        kind: "checkout",
        date: new Date(Date.parse(seed.stay.checkIn) + 30 * 86400e3).toISOString()
      }),
    /28-night/
  );
  await assert.rejects(() => call(store, "stay.propose", { reference: REF, kind: "cancelCar" }), /no car reservation to cancel/);
  await assert.rejects(
    () =>
      call(store, "stay.propose", {
        reference: REF,
        kind: "car",
        pickup: new Date(Date.parse(seed.stay.checkIn) + 86400e3).toISOString(),
        destination: ""
      }),
    /Enter a destination/
  );
  await assert.rejects(() => call(store, "stay.propose", { reference: REF, kind: "nonsense" }), /Unknown change/);

  // No open stay at all: the app's own texts, not an invented one.
  const empty = await tempStore(t).open();
  t.after(() => empty.close());
  await assert.rejects(() => call(empty, "stay.snapshot", { reference: REF }), /reservation file is unavailable/);
  await assert.rejects(() => call(empty, "stay.propose", { reference: REF, kind: "cancelCar" }), /reservation file is unavailable/);
  await assert.rejects(() => call(empty, "stay.confirm", { reference: REF, id: "nope" }), /reservation file is unavailable/);
  await assert.rejects(() => call(empty, "stay.propose", { kind: "cancelCar" }), /booking reference is required/);
});

test("the stay history is an append-only pi-durable conversation log", async (t) => {
  const temp = tempStore(t);
  const seed = seedFor(REF);
  const store = await temp.open();
  await call(store, "stay.snapshot", { ...seed, requestId: "l0" });
  const day = Date.parse(seed.stay.checkIn) + 4 * 86400e3;
  const proposal = await call(store, "stay.propose", { reference: REF, kind: "checkout", date: new Date(day).toISOString(), requestId: "l1" });
  await call(store, "stay.confirm", { reference: REF, id: proposal.id, requestId: "l2" });
  await call(store, "session.end", { reference: REF, requestId: "l3" });

  const first = await store.readLedger(REF);
  assert.deepEqual(first.map((e) => e.type), ["stay.seeded", "stay.proposed", "stay.confirmed", "session.ended"]);
  for (const entry of first) assert.ok(entry.at && entry.id, "every entry carries an id and a time");
  await store.close();

  const reopened = await temp.open();
  t.after(() => reopened.close());
  const second = await reopened.readLedger(REF);
  assert.deepEqual(second, first, "the log is durable and nothing rewrote it");
});

test("a stale proposal is refused after the ledger moves on", async (t) => {
  const store = await tempStore(t).open();
  t.after(() => store.close());
  const seed = seedFor(REF);
  await call(store, "stay.snapshot", { ...seed, requestId: "w0" });
  const day = Date.parse(seed.stay.checkIn) + 4 * 86400e3;
  const first = await call(store, "stay.propose", { reference: REF, kind: "checkout", date: new Date(day).toISOString(), requestId: "w1" });
  const second = await call(store, "stay.propose", {
    reference: REF,
    kind: "checkout",
    date: new Date(day + 86400e3).toISOString(),
    requestId: "w2"
  });
  await call(store, "stay.confirm", { reference: REF, id: first.id, requestId: "w3" });
  await assert.rejects(() => call(store, "stay.confirm", { reference: REF, id: second.id, requestId: "w4" }), /Review the current details/);
});

test("session.end drops the pending proposals and keeps the stay and the strikes", async (t) => {
  const store = await tempStore(t).open();
  t.after(() => store.close());
  const seed = seedFor(REF);
  await call(store, "stay.snapshot", { ...seed, requestId: "e0" });
  await call(store, "face.begin", { reference: REF, requestId: "e1" });
  await call(store, "face.begin", { reference: REF, requestId: "e1", result: { kind: "quality", cause: "Hold still." } });
  const day = Date.parse(seed.stay.checkIn) + 4 * 86400e3;
  const proposal = await call(store, "stay.propose", { reference: REF, kind: "checkout", date: new Date(day).toISOString(), requestId: "e2" });
  const ended = await call(store, "session.end", { reference: REF, requestId: "e3" });
  assert.equal(ended.ended, true);
  assert.equal(ended.record.qualityFailures, 1);
  await assert.rejects(() => call(store, "stay.confirm", { reference: REF, id: proposal.id, requestId: "e4" }), /Review the current details/);
  const back = await call(store, "stay.snapshot", { reference: REF });
  assert.equal(back.stay.confirmationCode, REF);
});
