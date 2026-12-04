import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_STRIKES } from '../store.mjs';
import { quality, tempStore } from '../testkit.mjs';

const REF = 'ML-2048';
const begin = (store, requestId, reference = REF) => store.call('face.begin', { reference, requestId });
/** One scan as the app runs it: claim under the requestId (A.begin), then commit the outcome (A.record). */
async function scan(store, result, { reference = REF, requestId } = {}) {
  const id = requestId || 'scan-' + Math.random().toString(36).slice(2, 10);
  await begin(store, id, reference);
  return store.call('face.begin', { reference, requestId: id, result });
}

test('three quality strikes block the stay, and the third says so', async (t) => {
  const store = await tempStore(t).open();
  t.after(() => store.close());

  for (let i = 1; i <= MAX_STRIKES - 1; i++) {
    const r = await scan(store, quality('Hold still after the head turn.'), { requestId: 'strike-' + i });
    assert.equal(r.record.qualityFailures, i);
    assert.equal(r.blocked, false);
    assert.match(r.message, new RegExp('You have ' + (MAX_STRIKES - i) + ' more attempt'));
  }
  const third = await scan(store, quality('Face tracked. Waiting for TrueDepth.'), { requestId: 'strike-3' });
  assert.equal(third.record.qualityFailures, MAX_STRIKES);
  assert.equal(third.blocked, true);
  assert.equal(third.message, 'Face tracked. Waiting for TrueDepth. Three scans could not be completed. Please visit reception with your ID.');

  const lookup = await store.call('arrival.lookup', { reference: REF });
  assert.equal(lookup.blocked, true);
  assert.equal(lookup.returning, true);
  await assert.rejects(() => begin(store, 'later'), /reception/, 'a blocked stay refuses to start another scan');
});

test('noMatch sticks and never clears on retry', async (t) => {
  const store = await tempStore(t).open();
  t.after(() => store.close());

  const first = await scan(store, 'noMatch', { requestId: 'nm-1' });
  assert.equal(first.record.result, 'noMatch');
  assert.equal(first.record.qualityFailures, 0, 'a noMatch is not a quality strike');
  assert.equal(first.blocked, true);
  assert.equal(first.message, 'Your face did not match the guest identity. Please visit reception with your ID.');

  await assert.rejects(() => scan(store, 'matched', { requestId: 'nm-2' }), /reception/);
  await assert.rejects(() => scan(store, quality('Too dark.'), { requestId: 'nm-3' }), /reception/);
  const after = await store.call('arrival.lookup', { reference: REF });
  assert.equal(after.record.result, 'noMatch');
  assert.equal(after.record.qualityFailures, 0, 'a blocked stay never counts further attempts');
  assert.equal(after.history.length, 1);
});

test('only an explicit new visit, or a different reference, clears', async (t) => {
  const store = await tempStore(t).open();
  t.after(() => store.close());

  await scan(store, 'noMatch', { requestId: 'r1' });
  await store.call('arrival.confirm', { reference: REF, requestId: 'r2' }); // a successful check-in does not clear
  assert.equal((await store.call('arrival.lookup', { reference: REF })).blocked, true);
  await store.call('session.end', { reference: REF, requestId: 'r3' });     // nor does ending the session
  assert.equal((await store.call('arrival.lookup', { reference: REF })).blocked, true);

  const cleared = await store.call('gate.startNewArrival', { reference: REF, requestId: 'r4' });
  assert.equal(cleared.cleared, true);
  assert.deepEqual(cleared.record, { qualityFailures: 0, result: null, active: null, completed: null });
  const after = await store.call('arrival.lookup', { reference: REF });
  assert.equal(after.blocked, false);
  assert.equal(after.message, '');
});

test('a different booking reference does not inherit strikes, and retires the old one', async (t) => {
  const store = await tempStore(t).open();
  t.after(() => store.close());

  await scan(store, 'noMatch', { reference: 'ML-2048', requestId: 'a1' });
  const other = await store.call('arrival.lookup', { reference: 'ML-3176' });
  assert.equal(other.record.qualityFailures, 0);
  assert.equal(other.record.result, null);
  assert.equal(other.blocked, false, 'a fresh reference starts with no strikes');

  await store.call('gate.startNewArrival', { reference: 'ML-3176', requestId: 'a2' });
  const back = await store.call('arrival.lookup', { reference: 'ML-2048' });
  assert.equal(back.blocked, false, 'the explicit new arrival retired the other stay');
  assert.equal(back.record.completed, null);
});

test('a matched scan clears the quality count but stays in the history', async (t) => {
  const store = await tempStore(t).open();
  t.after(() => store.close());

  await scan(store, quality('Hold still.'), { requestId: 'm1' });
  const matched = await scan(store, 'matched', { requestId: 'm2' });
  assert.equal(matched.record.qualityFailures, 0);
  assert.equal(matched.record.result, 'matched');
  assert.equal(matched.history.length, 2);
  assert.deepEqual(matched.history[1].result, 'matched');
});

test('a scan is claimed under its requestId, and an outcome without a claim is refused', async (t) => {
  const store = await tempStore(t).open();
  t.after(() => store.close());

  const claimed = await begin(store, 'scan-1');
  assert.equal(claimed.record.active, 'scan-1');
  assert.equal((await begin(store, 'scan-1')).record.active, 'scan-1', 're-claiming the same scan is not a second one');
  await assert.rejects(() => store.call('face.begin', { reference: REF, requestId: 'other', result: 'matched' }), /could not be recorded/);
  const done = await store.call('face.begin', { reference: REF, requestId: 'scan-1', result: 'matched' });
  assert.equal(done.changed, true);
  assert.equal(done.record.active, null);
  assert.equal(done.record.completed, 'scan-1');
  await assert.rejects(() => begin(store, 'scan-1'), /already completed/, 'a finished requestId cannot start another scan');
});
