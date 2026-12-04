import assert from 'node:assert/strict';
import test from 'node:test';
import { seedFor, tempStore } from '../testkit.mjs';

const REF = 'ML-2048';

test('a proposal rejects the same errors the app does', async (t) => {
  const store = await tempStore(t).open();
  t.after(() => store.close());
  const seed = seedFor(REF);
  await store.call('stay.snapshot', { ...seed, requestId: 'v0' });

  await assert.rejects(() => store.call('stay.propose', { reference: REF, kind: 'checkout', date: 'not a date' }), /Choose a future checkout/);
  await assert.rejects(() => store.call('stay.propose', { reference: REF, kind: 'checkout', date: seed.stay.checkOut }), /already your checkout date/);
  await assert.rejects(() => store.call('stay.propose', { reference: REF, kind: 'checkout', date: new Date(Date.parse(seed.stay.checkIn) + 30 * 86400e3).toISOString() }), /28-night/);
  await assert.rejects(() => store.call('stay.propose', { reference: REF, kind: 'cancelCar' }), /no car reservation to cancel/);
  await assert.rejects(() => store.call('stay.propose', { reference: REF, kind: 'car', pickup: new Date(Date.parse(seed.stay.checkIn) + 86400e3).toISOString(), destination: '' }), /Enter a destination/);
  await assert.rejects(() => store.call('stay.propose', { reference: REF, kind: 'nonsense' }), /Unknown change/);

  // No open stay at all: the app's own texts, not an invented one.
  const empty = await tempStore(t).open();
  t.after(() => empty.close());
  await assert.rejects(() => empty.call('stay.snapshot', { reference: REF }), /reservation file is unavailable/);
  await assert.rejects(() => empty.call('stay.propose', { reference: REF, kind: 'cancelCar' }), /reservation file is unavailable/);
  await assert.rejects(() => empty.call('stay.confirm', { reference: REF, id: 'nope' }), /reservation file is unavailable/);
  await assert.rejects(() => empty.call('stay.propose', { kind: 'cancelCar' }), /booking reference is required/);
});

test('the stay history is an append-only pi-durable conversation log', async (t) => {
  const temp = tempStore(t);
  const seed = seedFor(REF);
  const store = await temp.open();
  await store.call('stay.snapshot', { ...seed, requestId: 'l0' });
  const day = Date.parse(seed.stay.checkIn) + 4 * 86400e3;
  const proposal = await store.call('stay.propose', { reference: REF, kind: 'checkout', date: new Date(day).toISOString(), requestId: 'l1' });
  await store.call('stay.confirm', { reference: REF, id: proposal.id, requestId: 'l2' });
  await store.call('session.end', { reference: REF, requestId: 'l3' });

  const first = await store.readLedger(REF);
  assert.deepEqual(first.map((e) => e.type), ['stay.seeded', 'stay.proposed', 'stay.confirmed', 'session.ended']);
  for (const entry of first) assert.ok(entry.at && entry.id, 'every entry carries an id and a time');
  await store.close();

  const reopened = await temp.open();
  t.after(() => reopened.close());
  const second = await reopened.readLedger(REF);
  assert.deepEqual(second, first, 'the log is durable and nothing rewrote it');
});

test('a stale proposal is refused after the ledger moves on', async (t) => {
  const store = await tempStore(t).open();
  t.after(() => store.close());
  const seed = seedFor(REF);
  await store.call('stay.snapshot', { ...seed, requestId: 'w0' });
  const day = Date.parse(seed.stay.checkIn) + 4 * 86400e3;
  const first = await store.call('stay.propose', { reference: REF, kind: 'checkout', date: new Date(day).toISOString(), requestId: 'w1' });
  const second = await store.call('stay.propose', { reference: REF, kind: 'checkout', date: new Date(day + 86400e3).toISOString(), requestId: 'w2' });
  await store.call('stay.confirm', { reference: REF, id: first.id, requestId: 'w3' });
  await assert.rejects(() => store.call('stay.confirm', { reference: REF, id: second.id, requestId: 'w4' }), /Review the current details/);
});

test('session.end drops the pending proposals and keeps the stay and the strikes', async (t) => {
  const store = await tempStore(t).open();
  t.after(() => store.close());
  const seed = seedFor(REF);
  await store.call('stay.snapshot', { ...seed, requestId: 'e0' });
  await store.call('face.begin', { reference: REF, requestId: 'e1' });
  await store.call('face.begin', { reference: REF, requestId: 'e1', result: { kind: 'quality', cause: 'Hold still.' } });
  const day = Date.parse(seed.stay.checkIn) + 4 * 86400e3;
  const proposal = await store.call('stay.propose', { reference: REF, kind: 'checkout', date: new Date(day).toISOString(), requestId: 'e2' });
  const ended = await store.call('session.end', { reference: REF, requestId: 'e3' });
  assert.equal(ended.ended, true);
  assert.equal(ended.record.qualityFailures, 1);
  await assert.rejects(() => store.call('stay.confirm', { reference: REF, id: proposal.id, requestId: 'e4' }), /Review the current details/);
  const back = await store.call('stay.snapshot', { reference: REF });
  assert.equal(back.stay.confirmationCode, REF);
});
