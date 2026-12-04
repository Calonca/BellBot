import assert from 'node:assert/strict';
import test from 'node:test';
import { quality, seedFor, tempStore } from '../testkit.mjs';

const REF = 'ML-2048';

test('the same outcome twice records one strike and returns the first result', async (t) => {
  const store = await tempStore(t).open();
  t.after(() => store.close());

  await store.call('face.begin', { reference: REF, requestId: 'once-1' });
  const first = await store.call('face.begin', { reference: REF, requestId: 'once-1', result: quality('Hold still.') });
  const again = await store.call('face.begin', { reference: REF, requestId: 'once-1', result: quality('Hold still.') });
  assert.equal(first.changed, true);
  assert.equal(again.replayed, true, 'the journal marks the replay');
  assert.equal(again.changed, false, 'a replay mutates nothing');
  assert.deepEqual(again.record, first.record, 'the journal answers the replay with the live record');
  assert.deepEqual(again.history, first.history);
  const read = await store.call('arrival.lookup', { reference: REF });
  assert.equal(read.record.qualityFailures, 1, 'one strike, not two');
  assert.equal(read.history.length, 1);
});

test('exactly-once holds across a reopen', async (t) => {
  const temp = tempStore(t);
  const first = await temp.open();
  await first.call('face.begin', { reference: REF, requestId: 'once-2' });
  const original = await first.call('face.begin', { reference: REF, requestId: 'once-2', result: 'noMatch' });
  await first.close();

  const second = await temp.open();
  t.after(() => second.close());
  const replay = await second.call('face.begin', { reference: REF, requestId: 'once-2', result: 'noMatch' });
  assert.equal(replay.replayed, true, 'the journal is durable, not in memory');
  assert.deepEqual(replay.record, original.record);
  const read = await second.call('arrival.lookup', { reference: REF });
  assert.equal(read.history.length, 1);
  assert.equal(read.record.qualityFailures, 0);
});

test('concurrent calls with one requestId mutate once', async (t) => {
  const store = await tempStore(t).open();
  t.after(() => store.close());
  await store.call('face.begin', { reference: REF, requestId: 'once-race' });
  const args = { reference: REF, requestId: 'once-race', result: quality('Too dark.') };
  const results = await Promise.all([store.call('face.begin', args), store.call('face.begin', args), store.call('face.begin', args)]);
  for (const r of results) assert.deepEqual(r.record, results[0].record);
  assert.equal(results.filter((r) => r.changed).length, 1, 'exactly one call mutates');
  assert.equal((await store.call('arrival.lookup', { reference: REF })).record.qualityFailures, 1);
});

test('a replay answers with the live record, never a stale snapshot', async (t) => {
  // Found by driving the real service: replaying the outcome of the first scan after two more
  // strikes answered "you have 2 more attempts, blocked: false" while the stay was at the desk.
  const store = await tempStore(t).open();
  t.after(() => store.close());

  const scans = ['late-1', 'late-2', 'late-3'];
  for (const id of scans) {
    await store.call('face.begin', { reference: REF, requestId: id });
    await store.call('face.begin', { reference: REF, requestId: id, result: quality('Hold still.') });
  }
  const stale = await store.call('face.begin', { reference: REF, requestId: 'late-1', result: quality('Hold still.') });
  assert.equal(stale.replayed, true);
  assert.equal(stale.blocked, true, 'the replay must not say the guest may try again');
  assert.equal(stale.record.qualityFailures, 3);
  assert.equal(stale.history.length, 3);
});

test('confirm is exactly-once, and the proposal is consumed once', async (t) => {
  const temp = tempStore(t);
  const seed = seedFor(REF);
  const first = await temp.open();
  await first.call('stay.snapshot', { ...seed, requestId: 'c0' });
  const day = Date.parse(seed.stay.checkIn) + 2 * 86400e3;
  const proposal = await first.call('stay.propose', { reference: REF, kind: 'car', pickup: new Date(day).toISOString(), destination: 'Basel SBB', requestId: 'c1' });
  const confirmed = await first.call('stay.confirm', { reference: REF, id: proposal.id, requestId: 'c2' });
  assert.equal(confirmed.car.destination, 'Basel SBB');
  await first.close();

  const second = await temp.open();
  t.after(() => second.close());
  const replay = await second.call('stay.confirm', { reference: REF, id: proposal.id, requestId: 'c2' });
  assert.deepEqual(replay, confirmed, 'a replay after a restart returns the first snapshot');
  await assert.rejects(() => second.call('stay.confirm', { reference: REF, id: proposal.id, requestId: 'c3' }), /Review the current details/);
});

test('the requestId is the identity, not the payload', async (t) => {
  const store = await tempStore(t).open();
  t.after(() => store.close());
  const first = await store.call('arrival.confirm', { reference: REF, requestId: 'shared' });
  const reused = await store.call('arrival.confirm', { reference: REF, requestId: 'shared' });
  assert.deepEqual(reused, first, 'one requestId is one mutation, whatever payload is resent with it');
});

test('one requestId cannot be a claim and an outcome', async (t) => {
  const store = await tempStore(t).open();
  t.after(() => store.close());
  const claimed = await store.call('face.begin', { reference: REF, requestId: 'phase' });
  assert.equal(claimed.record.active, 'phase');
  const recorded = await store.call('face.begin', { reference: REF, requestId: 'phase', result: 'matched' });
  assert.equal(recorded.changed, true, 'the two phases share a requestId and are journaled apart');
  assert.equal(recorded.record.completed, 'phase');
});
