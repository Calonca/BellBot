import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { startOfDay } from '../store.mjs';
import { quality, seedFor, tempStore } from '../testkit.mjs';

const REF = 'ML-2048';

test('the attempt record survives closing and reopening the same SQLite file', async (t) => {
  const temp = tempStore(t);
  const first = await temp.open();
  const scan = async (store, id, result) => {
    await store.call('face.begin', { reference: REF, requestId: id });
    return store.call('face.begin', { reference: REF, requestId: id, result });
  };
  await scan(first, 'p1', quality('Hold still.'));
  await scan(first, 'p2', 'noMatch');
  await first.close();

  assert.ok(existsSync(temp.file), 'the SQLite file is on disk');
  const second = await temp.open();
  t.after(() => second.close());
  const after = await second.call('arrival.lookup', { reference: REF });
  assert.equal(after.record.qualityFailures, 1);
  assert.equal(after.record.result, 'noMatch');
  assert.equal(after.record.completed, 'p2');
  assert.equal(after.blocked, true);
  assert.equal(after.history.length, 2);
  assert.deepEqual(after.history[1].result, 'noMatch');
});

test('the stay ledger and its proposals survive a reopen', async (t) => {
  const temp = tempStore(t);
  const seed = seedFor(REF);
  const first = await temp.open();
  const opened = await first.call('stay.snapshot', { ...seed, requestId: 's0' });
  assert.equal(opened.stay.confirmationCode, REF);
  assert.equal(opened.car, null);

  const day = Date.parse(seed.stay.checkIn) + 4 * 86400e3;
  const proposal = await first.call('stay.propose', { reference: REF, kind: 'checkout', date: new Date(day).toISOString(), requestId: 's1' });
  assert.equal(proposal.title, 'Change checkout');
  await first.close();

  const second = await temp.open();
  t.after(() => second.close());
  const reopened = await second.call('stay.snapshot', { reference: REF });
  assert.equal(reopened.stay.checkOut, seed.stay.checkOut, 'nothing was confirmed yet');
  const confirmed = await second.call('stay.confirm', { reference: REF, id: proposal.id, requestId: 's2' });
  // the bridge's `date` is noon UTC and the ledger stores the Zurich day start, as ReservationStore does
  assert.equal(Date.parse(confirmed.stay.checkOut), startOfDay(day), 'the proposal stored before the restart is still confirmable');
});

test('a booking is seeded once: a stale seed never overwrites the durable ledger', async (t) => {
  const temp = tempStore(t);
  const store = await temp.open();
  t.after(() => store.close());
  const seed = seedFor(REF);
  await store.call('stay.snapshot', { ...seed, requestId: 'k1' });
  const day = Date.parse(seed.stay.checkIn) + 4 * 86400e3;
  const p = await store.call('stay.propose', { reference: REF, kind: 'checkout', date: new Date(day).toISOString(), requestId: 'k2' });
  await store.call('stay.confirm', { reference: REF, id: p.id, requestId: 'k3' });
  const again = await store.call('stay.snapshot', { ...seed, requestId: 'k4' });
  assert.equal(Date.parse(again.stay.checkOut), startOfDay(day));
});
