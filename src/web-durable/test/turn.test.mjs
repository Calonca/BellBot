import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { seedFor, tempStore } from '../testkit.mjs';

const REF = 'ML-2048';
const STAY = seedFor(REF);

/** One exchange as the page runs it: speech starts, the endpoint confirms, the robot answers. */
async function exchange(store, turnId, transcript, startedAtMs = Date.now() - 4000) {
  await store.call('turn.start', { turnId, stayReference: REF, startedAtMs });
  const committed = await store.call('turn.commit', {
    turnId,
    transcript,
    endedAtMs: startedAtMs + 2200,
    offsets: { finalTranscriptMs: 2300 },
  });
  await store.call('reply.spoken', { turnId, text: 'Your room is ready. Enjoy your stay.', clauses: ['Your room is ready.', 'Enjoy your stay.'] });
  return committed;
}

const history = async (store) => (await store.call('turn.history', { reference: REF })).turns;

test('a turn commits once, and a replay of the same id is a no-op', async (t) => {
  const temp = tempStore(t);
  const store = await temp.open();
  const startedAtMs = Date.now() - 5000;
  const first = await exchange(store, 'turn-1', 'I would like a late checkout.', startedAtMs);
  assert.equal(first.committed, true);
  assert.equal(first.replayed, false);
  assert.equal(first.transcript, 'I would like a late checkout.');
  assert.equal(first.offsets.endOfSpeechMs, 2200, 'the offset from the turn start is derived');
  assert.ok(Number.isFinite(first.offsets.finalTranscriptMs));

  const replay = await store.call('turn.commit', {
    turnId: 'turn-1',
    transcript: 'a different phrase',
    endedAtMs: startedAtMs + 9000,
  });
  assert.equal(replay.replayed, true);
  assert.equal(replay.transcript, 'I would like a late checkout.', 'the first commit is the identity, not the payload');

  const journal = await store.readTurnJournal(REF);
  assert.deepEqual(journal.map((e) => e.type), ['turn.committed', 'reply.spoken'], 'one commit, one reply: no duplicate line');
  assert.equal(journal[0].requestId, 'turn-1', 'the turn id is carried as the request id');
  assert.ok(journal[0].at && journal[0].atMs >= 0, 'wall clock and offset from the turn start');
  assert.equal((await history(store)).length, 1);

  await store.close();
  const reopened = await temp.open();
  t.after(() => reopened.close());
  const afterRestart = await reopened.call('turn.commit', { turnId: 'turn-1', transcript: 'I would like a late checkout.', endedAtMs: startedAtMs + 2200 });
  assert.equal(afterRestart.replayed, true, 'the dedupe is durable, not in memory');
  assert.equal((await reopened.readTurnJournal(REF)).filter((e) => e.type === 'turn.committed').length, 1);
});

test('a resume leaves no history: speech that came back before the endpoint is never a turn', async (t) => {
  const store = await tempStore(t).open();
  t.after(() => store.close());
  const startedAtMs = Date.now() - 3000;
  const opened = await store.call('turn.start', { turnId: 'turn-resume', stayReference: REF, startedAtMs });
  assert.equal(opened.state, 'open');
  assert.equal(opened.resumed, false);

  const resumed = await store.call('turn.start', { turnId: 'turn-resume', stayReference: REF, startedAtMs });
  assert.equal(resumed.resumed, true, 'the same id across a resume: one turn, not two');
  assert.equal(resumed.state, 'open');
  assert.equal(resumed.resumes, 1, 'the abandoned read is a debug counter, nothing else');

  assert.deepEqual(await store.readTurnJournal(REF), [], 'no journal conversation, no entry');
  assert.deepEqual(await history(store), [], 'no open turn in the folded history');

  const status = await store.call('turn.status', {});
  assert.equal(status.open.length, 1, 'the recovery reader can find it');
  assert.equal(status.open[0].turnId, 'turn-resume');
  assert.equal(status.open[0].hasTranscript, false);
});

test('a truncation after the commit keeps the full text and the exact clause cut', async (t) => {
  const store = await tempStore(t).open();
  t.after(() => store.close());
  await exchange(store, 'turn-cut', 'Tell me about the spa.');
  const cut = await store.call('turn.truncateReply', { turnId: 'turn-cut', clauseIndex: 0, playedMs: 640 });
  assert.equal(cut.truncated, true);
  assert.equal(cut.replayed, false);

  const again = await store.call('turn.truncateReply', { turnId: 'turn-cut', clauseIndex: 0, playedMs: 640 });
  assert.equal(again.replayed, true, 'a replay of the same cut writes nothing');

  const [turn] = await history(store);
  assert.equal(turn.transcript, 'Tell me about the spa.', 'the committed write was never cancelled');
  assert.equal(turn.reply.text, 'Your room is ready. Enjoy your stay.', 'the full text stays');
  assert.deepEqual(turn.truncated, { clauseIndex: 0, playedMs: 640 });
  assert.deepEqual(turn.reply.clausesHeard, ['Your room is ready.'], 'context folds from heard clauses only');
  assert.equal(turn.reply.heard, 'Your room is ready.');

  const journal = await store.readTurnJournal(REF);
  assert.deepEqual(journal.map((e) => e.type), ['turn.committed', 'reply.spoken', 'reply.truncated']);
  assert.deepEqual({ turnId: journal[2].turnId, clauseIndex: journal[2].clauseIndex, playedMs: journal[2].playedMs }, { turnId: 'turn-cut', clauseIndex: 0, playedMs: 640 });
});

test('a restart closes an open turn that heard something and drops one that heard nothing', async (t) => {
  const temp = tempStore(t);
  const store = await temp.open();
  const startedAtMs = Date.now() - 60_000;
  // Heard, but the endpoint never landed: the final transcript is on the open record only.
  await store.call('turn.start', { turnId: 'turn-lost', stayReference: REF, startedAtMs, transcript: 'Is breakfast included?' });
  // Nothing heard at all: a breath, then the process died.
  await store.call('turn.start', { turnId: 'turn-empty', stayReference: 'ML-9001', startedAtMs });
  await store.close();

  const restarted = await temp.open();
  t.after(() => restarted.close());
  const recovered = await restarted.call('turn.recover', {});
  assert.deepEqual(recovered.closed.map((c) => c.turnId), ['turn-lost']);
  assert.equal(recovered.closed[0].reason, 'restart');
  assert.deepEqual(recovered.dropped.map((d) => d.turnId), ['turn-empty']);

  const [turn] = await history(restarted);
  assert.equal(turn.turnId, 'turn-lost');
  assert.deepEqual(turn.interrupted, { reason: 'restart' });
  assert.equal(turn.transcript, 'Is breakfast included?', 'what was heard is not lost');
  assert.equal(turn.committed, false);

  const journal = await restarted.readTurnJournal(REF);
  assert.deepEqual(journal.map((e) => e.type), ['turn.interrupted']);
  assert.equal(journal[0].reason, 'restart');

  const status = await restarted.call('turn.status', {});
  assert.deepEqual(status.open, [], 'nothing is left open');
  assert.equal((await restarted.call('turn.recover', {})).closed.length, 0, 'recovering twice writes nothing');
  assert.equal((await history(restarted)).length, 1);
});

test('two turns in one stay fold in order, and a reply-less one still counts', async (t) => {
  const store = await tempStore(t).open();
  t.after(() => store.close());
  const start = Date.now() - 20_000;
  await exchange(store, 'turn-a', 'What time is breakfast?', start);
  await store.call('turn.start', { turnId: 'turn-b', stayReference: REF, startedAtMs: start + 6000 });
  await store.call('turn.commit', { turnId: 'turn-b', transcript: 'Can I have a late checkout?', endedAtMs: start + 8200 });

  const turns = await history(store);
  assert.deepEqual(turns.map((t) => t.turnId), ['turn-a', 'turn-b']);
  assert.deepEqual(turns.map((t) => t.transcript), ['What time is breakfast?', 'Can I have a late checkout?']);
  assert.equal(turns[0].reply.text, 'Your room is ready. Enjoy your stay.');
  assert.equal(turns[1].reply, null, 'a turn is the exchange; a missing reply is visible, not invented');
  assert.ok(turns[0].endedAtMs < turns[1].endedAtMs);
  const journal = await store.readTurnJournal(REF);
  assert.equal(journal.filter((e) => e.type === 'turn.committed').length, 2, 'one stay, one turn conversation');
});

test('the level meter and partials never appear anywhere durable', async (t) => {
  const temp = tempStore(t);
  const store = await temp.open();
  const startedAtMs = Date.now() - 4000;
  const level = { level: 0.42, meter: 'ZQXLEVEL' };
  const partial = 'ZQXPARTIAL how are';
  await store.call('turn.start', { turnId: 'turn-meter', stayReference: REF, startedAtMs, ...level, partial });
  await store.call('turn.commit', { turnId: 'turn-meter', transcript: 'How are you?', endedAtMs: startedAtMs + 1800, ...level, partial });
  await store.call('reply.spoken', { turnId: 'turn-meter', text: 'Very well.', clauses: ['Very well.'], ...level });

  // An offset is the only place a time may ride along, and the level meter is not one.
  await assert.rejects(() => store.call('turn.commit', { turnId: 'turn-never', transcript: 'x', endedAtMs: startedAtMs + 900 }), /never started/);
  await store.call('turn.start', { turnId: 'turn-meter-2', stayReference: REF, startedAtMs });
  await assert.rejects(
    () => store.call('turn.commit', { turnId: 'turn-meter-2', transcript: 'Fine.', endedAtMs: startedAtMs + 900, offsets: { level: 0.3 } }),
    /offsets.level is not a turn offset/,
  );
  await assert.rejects(
    () => store.call('turn.commit', { turnId: 'turn-meter-2', transcript: 'Fine.', endedAtMs: startedAtMs + 900, offsets: { partial: 1 } }),
    /offsets.partial is not a turn offset/,
  );

  const turns = await history(store);
  assert.equal(turns.length, 1, 'the refused commits wrote nothing');
  assert.deepEqual(Object.keys(turns[0].offsets).sort(), ['commitMs', 'endOfSpeechMs']);
  await store.close();

  // Nothing durable carries the meter or a partial: not the journal, not the records, not the file.
  const reopened = await temp.open();
  t.after(() => reopened.close());
  const journal = await reopened.readTurnJournal(REF);
  for (const entry of journal) {
    assert.equal(entry.level, undefined);
    assert.equal(entry.partial, undefined);
    assert.equal(JSON.stringify(entry).includes('ZQX'), false);
  }
  const bytes = readFileSync(temp.file).toString('latin1');
  assert.equal(bytes.includes('ZQXLEVEL'), false, 'the level meter is not in the SQLite file');
  assert.equal(bytes.includes('ZQXPARTIAL'), false, 'a partial transcript is not in the SQLite file');
});

test('turn ids never enter the request journal, so a proposal is never evicted', async (t) => {
  const store = await tempStore(t).open();
  t.after(() => store.close());
  await store.call('stay.snapshot', { ...STAY, requestId: 'propose-0' });
  const day = Date.parse(STAY.stay.checkIn) + 4 * 86400e3;
  const proposal = await store.call('stay.propose', { reference: REF, kind: 'checkout', date: new Date(day).toISOString(), requestId: 'propose-1' });
  const before = (await store.call('gate.load', {})).requests;

  for (let i = 0; i < 12; i += 1) await exchange(store, 'turn-' + i, 'Phrase number ' + i + '.');

  const after = (await store.call('gate.load', {})).requests;
  assert.equal(after, before, 'no turn id was pushed into bellbot.request');
  const replay = await store.call('stay.propose', { reference: REF, kind: 'checkout', date: new Date(day).toISOString(), requestId: 'propose-1' });
  assert.deepEqual(replay, proposal, 'the proposal id still replays');
  const confirmed = await store.call('stay.confirm', { reference: REF, id: proposal.id, requestId: 'propose-2' });
  assert.ok(confirmed.stay.checkOut, 'the proposal is still confirmable after twelve turns');
  assert.equal((await history(store)).length, 12, 'the turns are all there, on their own conversation');
});

test('a reply cannot be recorded for a turn that never committed, and a turn cannot be truncated before its commit', async (t) => {
  const store = await tempStore(t).open();
  t.after(() => store.close());
  await store.call('turn.start', { turnId: 'turn-open', stayReference: REF, startedAtMs: Date.now() });
  await assert.rejects(() => store.call('turn.truncateReply', { turnId: 'turn-open', clauseIndex: 0, playedMs: 100 }), /not committed/);
  await assert.rejects(() => store.call('turn.commit', { transcript: 'no id', endedAtMs: Date.now() }), /turnId must be a string/);
  await assert.rejects(() => store.call('turn.commit', { turnId: 'never-started', transcript: 'x', endedAtMs: Date.now() }), /never started/);
  await assert.rejects(() => store.call('turn.start', { turnId: 'turn-x', startedAtMs: Date.now() }), /booking reference is required/);
  assert.deepEqual(await store.readTurnJournal(REF), [], 'a refused call writes nothing');
});

test('a backchannel is a counter on the open turn, never a turn', async (t) => {
  const store = await tempStore(t).open();
  t.after(() => store.close());
  await store.call('turn.start', { turnId: 'turn-bc', stayReference: REF, startedAtMs: Date.now() });
  const first = await store.call('turn.backchannel', { turnId: 'turn-bc' });
  const second = await store.call('turn.backchannel', { turnId: 'turn-bc' });
  assert.equal(first.counted, true);
  assert.equal(second.backchannels, 2);
  assert.deepEqual(await store.readTurnJournal(REF), [], 'a backchannel is not an entry');
  assert.deepEqual(await history(store), []);
});
