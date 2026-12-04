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
  assert.deepEqual(again, first, 'the journal answers the replay with the first result');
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
  assert.deepEqual(replay, original, 'the journal is durable, not in memory');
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
  for (const r of results) assert.deepEqual(r, results[0]);
  assert.equal((await store.call('arrival.lookup', { reference: REF })).record.qualityFailures, 1);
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
