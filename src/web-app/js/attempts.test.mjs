// node --test src/web-app/js/attempts.test.mjs
// The rules live in attempts.js (a classic script, as its neighbours are); load it the way the
// page does, through a window object, and exercise it directly.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('./attempts.js', import.meta.url), 'utf8');
globalThis.window = {};                       // the script's only host object, as in the page
vm.runInThisContext(source, { filename: 'attempts.js' });
const A = globalThis.window.BellBotAttempts;

const id = () => crypto.randomUUID();
const scan = (record, outcome) => { const requestId = id(); return A.record(A.begin(record, requestId), outcome, requestId).record; };
const strikes = (n) => { let a = A.empty(); for (let i = 0; i < n; i++) a = scan(a, A.quality('Hold still.')); return a; };

test('three quality failures block the stay', () => {
  const one = strikes(1), two = strikes(2), three = strikes(3);
  assert.equal(A.blocked(one), false);
  assert.equal(A.blocked(two), false);
  assert.equal(three.qualityFailures, 3);
  assert.equal(A.blocked(three), true);
  assert.equal(A.guestText(three), 'Hold still. Three scans could not be completed. Please visit reception with your ID.');
  // A blocked record refuses a new scan and any outcome.
  assert.throws(() => A.begin(three, id()), { code: 'blocked' });
  assert.throws(() => A.record(three, 'matched', id()), { code: 'stale' });
  assert.deepEqual(strikes(0), A.empty());
});

test('sticky noMatch blocks and never clears on a further non-match', () => {
  const first = scan(A.empty(), A.quality('Hold still.'));
  const stuck = scan(first, 'noMatch');
  assert.equal(stuck.result, 'noMatch');
  assert.equal(stuck.qualityFailures, 1);
  assert.equal(A.blocked(stuck), true);
  assert.equal(A.guestText(stuck), 'Your face did not match the guest identity. Please visit reception with your ID.');
  // Every later attempt is refused: another noMatch, a match, a quality failure.
  for (const outcome of ['noMatch', 'matched', A.quality('Face the camera in even light.')]) {
    const requestId = id();
    assert.throws(() => A.begin(stuck, requestId), { code: 'blocked' });
    assert.throws(() => A.record(stuck, outcome, requestId), { code: 'stale' });
  }
  assert.deepEqual({ result: stuck.result, qualityFailures: stuck.qualityFailures }, { result: 'noMatch', qualityFailures: 1 });
});

test('only a new visit clears a blocked record', () => {
  const stuck = scan(strikes(2), 'noMatch');
  assert.equal(A.blocked(stuck), true);
  const fresh = A.clear();
  assert.deepEqual(fresh, A.empty());
  assert.equal(A.blocked(fresh), false);
  const after = scan(fresh, A.quality('Hold still.'));
  assert.equal(after.qualityFailures, 1);   // a new visit starts from zero
  assert.equal(A.blocked(after), false);
  // The sticky record itself is untouched by the new visit and by any outcome offered to it.
  assert.equal(stuck.result, 'noMatch');
  assert.equal(A.blocked(stuck), true);
});

test('a match resets the counter but cannot reach a blocked record', () => {
  const two = strikes(2);
  const passed = scan(two, 'matched');
  assert.deepEqual({ qualityFailures: passed.qualityFailures, result: passed.result, blocked: A.blocked(passed) },
    { qualityFailures: 0, result: 'matched', blocked: false });
  assert.equal(A.guestText(passed), '');
  // Two strikes plus a sticky noMatch is blocked, so the match is refused even at the desk.
  const stuck = scan(two, 'noMatch');
  assert.throws(() => A.record(stuck, 'matched', stuck.completed), { code: 'stale' });
});

test('a different booking reference inherits nothing and drops nothing', () => {
  const alex = strikes(3);
  const all = A.write({}, 'ML-2048', alex);
  assert.equal(A.blocked(A.read(all, 'ML-2048')), true);
  assert.deepEqual(A.read(all, 'ML-3176'), A.empty());
  assert.equal(A.blocked(A.read(all, 'ML-3176')), false);
  // Strikes for one stay leave the other alone, and deleting one keeps the other.
  const noa = A.write(all, 'ML-3176', scan(A.empty(), 'noMatch'));
  assert.equal(A.blocked(A.read(noa, 'ML-2048')), true);
  assert.equal(A.read(noa, 'ML-3176').result, 'noMatch');
  const dropped = A.write(noa, 'ML-3176', null);
  assert.deepEqual(A.read(dropped, 'ML-3176'), A.empty());
  assert.equal(A.blocked(A.read(dropped, 'ML-2048')), true);
});

test('guest text for each outcome', () => {
  assert.equal(A.guestText(A.empty()), '');
  assert.equal(A.guestText(scan(A.empty(), A.quality('The photos were too close to call. Face the camera in even light.'))),
    'The photos were too close to call. Face the camera in even light. You have 2 more attempts.');
  assert.equal(A.guestText(strikes(2)), 'Hold still. You have 1 more attempt.');
  assert.equal(A.guestText(strikes(3)), 'Hold still. Three scans could not be completed. Please visit reception with your ID.');
  assert.equal(A.guestText(scan(A.empty(), 'noMatch')), 'Your face did not match the guest identity. Please visit reception with your ID.');
  assert.equal(A.guestText(scan(A.empty(), 'matched')), '');
});

test('a duplicated requestId records once', () => {
  const requestId = id();
  const begun = A.begin(A.empty(), requestId);
  const first = A.record(begun, 'noMatch', requestId);
  assert.equal(first.changed, true);
  const replay = A.record(first.record, 'noMatch', requestId);
  assert.equal(replay.changed, false);
  assert.deepEqual(replay.record, first.record);
  assert.equal(replay.record.qualityFailures, 0);
  // A different outcome for the same requestId is not a replay.
  assert.throws(() => A.record(first.record, 'matched', requestId), { code: 'stale' });
  // An outcome for a scan that was never begun is refused too.
  assert.throws(() => A.record(A.empty(), 'matched', id()), { code: 'stale' });
});

test('records are values: building one leaves the input untouched', () => {
  const before = A.empty();
  const snapshot = JSON.stringify(before);
  const next = scan(before, A.quality('Hold still.'));
  assert.equal(JSON.stringify(before), snapshot);
  assert.equal(next.qualityFailures, 1);
  assert.notEqual(next, before);
});

test('a stored record from before the contract is migrated', () => {
  const legacy = A.normalize({ quality: 2, result: { quality: 'Hold still.' } });
  assert.deepEqual(legacy, { qualityFailures: 2, result: { kind: 'quality', cause: 'Hold still.' }, active: null, completed: null });
  assert.equal(A.guestText(legacy), 'Hold still. You have 1 more attempt.');
  assert.equal(A.blocked(A.normalize({ quality: 3, result: null })), true);
  assert.equal(A.blocked(A.normalize({ quality: 0, result: 'noMatch' })), true);
  assert.deepEqual(A.normalize(undefined), A.empty());
  assert.deepEqual(A.normalize({ nonsense: true }), A.empty());
});
