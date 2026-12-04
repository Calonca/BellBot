import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startServer } from '../server.mjs';

/** Start the real service on an ephemeral port, drive it over HTTP, close it. */
async function service(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'bellbot-durable-http-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const running = await startServer({ port: 0, storePath: path.join(dir, 'state.sqlite') });
  t.after(() => running.close());
  return running;
}

const post = (url, body, headers = {}) => fetch(url + '/durable/call', {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
});
/** One scan as the app runs it: claim under the requestId, then commit its outcome. */
async function scan(url, reference, requestId, result) {
  await post(url, { method: 'face.begin', args: { reference, requestId } });
  return post(url, { method: 'face.begin', args: { reference, requestId, result } });
}

test('status and a call end to end', async (t) => {
  const running = await service(t);
  assert.match(running.url, /^http:\/\/127\.0\.0\.1:\d+$/);

  const status = await fetch(running.url + '/durable/status').then((r) => r.json());
  assert.equal(status.available, true);
  assert.equal(status.piDurable, '1.8.0');
  assert.deepEqual(status.owns, ['attempts', 'stay', 'turns']);
  assert.ok(status.store.endsWith('state.sqlite'));

  const args = { reference: 'ML-2048', requestId: 'http-1', result: 'noMatch' };
  const call = await scan(running.url, args.reference, args.requestId, args.result);
  assert.equal(call.status, 200);
  const body = await call.json();
  assert.equal(body.ok, true);
  assert.equal(body.result.record.result, 'noMatch');
  assert.equal(body.result.blocked, true);

  const replay = await post(running.url, { method: 'face.begin', args }).then((r) => r.json());
  assert.equal(replay.result.replayed, true, 'exactly-once over HTTP');
  assert.deepEqual(replay.result.record, body.result.record);

  const lookup = await post(running.url, { method: 'arrival.lookup', args: { reference: 'ML-2048' } }).then((r) => r.json());
  assert.equal(lookup.result.blocked, true);
  assert.equal(lookup.result.returning, true);
});

test('a rejected step is ok:false with the bridge text, and the process stays up', async (t) => {
  const running = await service(t);
  const bad = await post(running.url, { method: 'stay.snapshot', args: { reference: 'ML-2048' } }).then((r) => r.json());
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'The reservation file is unavailable. Please try again.');

  const unknown = await post(running.url, { method: 'nope.nope', args: {} }).then((r) => r.json());
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error, 'Unknown method nope.nope.');

  const malformed = await post(running.url, 'not json');
  assert.equal(malformed.status, 400);
  assert.equal((await fetch(running.url + '/durable/status')).status, 200, 'the server survived');
});

test('CORS answers loopback origins only', async (t) => {
  const running = await service(t);
  const allowed = await fetch(running.url + '/durable/status', { headers: { Origin: 'http://localhost:8791' } });
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'http://localhost:8791');

  const preflight = await fetch(running.url + '/durable/call', { method: 'OPTIONS', headers: { Origin: 'http://localhost:8791' } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-methods'), 'GET, POST, OPTIONS');

  const refused = await fetch(running.url + '/durable/status', { headers: { Origin: 'https://evil.example' } });
  assert.equal(refused.status, 403);
  assert.equal(refused.headers.get('access-control-allow-origin'), null);
});

test('persistence over HTTP: restart the service on the same file', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'bellbot-durable-restart-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, 'state.sqlite');

  const first = await startServer({ port: 0, storePath });
  const url = first.url;
  for (const id of ['r1', 'r2']) await scan(url, 'ML-3176', id, { kind: 'quality', cause: 'Hold still.' });
  await first.close();

  const second = await startServer({ port: 0, storePath });
  t.after(() => second.close());
  const gate = await post(second.url, { method: 'arrival.lookup', args: { reference: 'ML-3176' } }).then((r) => r.json());
  assert.equal(gate.result.record.qualityFailures, 2);
  assert.equal(gate.result.blocked, false);
  const replay = await post(second.url, { method: 'face.begin', args: { reference: 'ML-3176', requestId: 'r2', result: { kind: 'quality', cause: 'Hold still.' } } }).then((r) => r.json());
  assert.equal(replay.ok, true);
  const after = await post(second.url, { method: 'arrival.lookup', args: { reference: 'ML-3176' } }).then((r) => r.json());
  assert.equal(after.result.record.qualityFailures, 2, 'the replay did not add a strike');
});
