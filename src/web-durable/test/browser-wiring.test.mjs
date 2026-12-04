/* The browser side of the delegation: the real src/web-app/js/dev-backend.js, loaded with a
   minimal DOM shim, against the real service. Not a browser test: it proves which backend the
   dev backend talks to, and that it falls back to localStorage when nothing answers. */

import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../web-app/js');

/* dev-backend.js starts a one-second live-reload poll (it fetches /api/dev/version for the
   browser). Loading it here leaves that interval holding the event loop open, so this file
   never finished: 27 tests, 26 passing, and the runner waiting until it killed the process.
   Keep every interval this file starts and clear them once, after the last test. */
const intervals = new Set();
const setIntervalInProcess = globalThis.setInterval;
globalThis.setInterval = (fn, ms, ...rest) => {
  const id = setIntervalInProcess(fn, ms, ...rest);
  intervals.add(id);
  return id;
};
after(() => { for (const id of intervals) clearInterval(id); intervals.clear(); });

/** The files are classic scripts (IIFE), so they run in this context and re-run on each load. */
const run = (file) => vm.runInThisContext(readFileSync(path.join(SRC, file), 'utf8'), { filename: path.join(SRC, file) });

const noop = () => {};
const el = () => ({ style: {}, dataset: {}, hidden: false, textContent: '', innerHTML: '', addEventListener: noop, querySelector: () => el(), querySelectorAll: () => [], appendChild: noop });

let instances = 0;
/** Load a fresh copy of the dev backend with a stub DOM and the durable URL in the query string. */
async function loadDevBackend({ durableUrl = null, records = {}, controls = {} } = {}) {
  const mem = new Map([
    ['bellbot-dev.controls', JSON.stringify(controls)],
    ['bellbot-dev.records', JSON.stringify(records)],
  ]);
  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };
  globalThis.document = { body: null, hidden: false, addEventListener: noop, createElement: el, getElementById: () => null, querySelector: () => null };
  globalThis.addEventListener = noop;
  globalThis.location = { search: durableUrl ? '?durable=' + durableUrl : '' };
  globalThis.window = globalThis;
  let impl = null;
  globalThis.bellbotNative = { backend: 'dev', useDevBackend: (i) => { impl = i; i.attach(noop); } };
  run('attempts.js');
  run('demo-guests.js');
  run('dev-backend.js');
  instances++;
  return { call: (method, args) => impl.call(method, args), mem };
}

const service = async (url, method, args) => (await (await fetch(url + '/durable/call', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ method, args }),
})).json());

test('with no service the dev backend keeps working and says durable: local', async () => {
  const { call, mem } = await loadDevBackend({ durableUrl: 'http://127.0.0.1:9' });
  const info = await call('app.info');
  assert.equal(info.durable.live, 'local');
  assert.equal(info.durable.state, 'down');
  const lookup = await call('arrival.lookup', { reference: 'ML-2048' });
  assert.equal(lookup.returning, false, 'a fresh stay with no enrollment');
  const gate = await call('gate.load');
  assert.equal(gate.loaded, true);
  // the local path still writes the declared record shape
  assert.equal(mem.has('bellbot-dev.attempts'), false, 'nothing recorded yet');
});

test('with the service up the dev backend delegates the records and the ledger', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'bellbot-durable-browser-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const running = await startServer({ port: 0, storePath: path.join(dir, 'state.sqlite') });
  t.after(() => running.close());

  // a returning guest with an enrolled face, and three quality strikes already durable
  const { call, mem } = await loadDevBackend({ durableUrl: running.url, records: { 'ML-2048': { expiresAt: Date.now() + 3600e3 } }, controls: { face: 'pass' } });
  for (let i = 0; i < 3; i++) {
    await service(running.url, 'face.begin', { reference: 'ML-2048', requestId: 'seed-' + i });
    await service(running.url, 'face.begin', { reference: 'ML-2048', requestId: 'seed-' + i, result: { kind: 'quality', cause: 'Hold still.' } });
  }

  const info = await call('app.info');
  assert.equal(info.durable.live, 'node');
  assert.equal(info.durable.piDurable, '1.8.0');

  const gate = await call('gate.load');
  assert.equal(gate.deskRequired, true, 'the durable record blocks the gate');
  assert.equal(gate.message, 'Hold still. Three scans could not be completed. Please visit reception with your ID.');
  assert.equal(mem.get('bellbot-dev.attempts'), undefined, 'localStorage is not written while the service owns the record');

  const lookup = await call('arrival.lookup', { reference: 'ML-3176' });
  assert.equal(lookup.returning, false, 'another reference starts clean');

  const cleared = await service(running.url, 'gate.startNewArrival', { reference: 'ML-2048', requestId: 'reset-1' });
  assert.equal(cleared.ok, true);
  const after = await service(running.url, 'arrival.lookup', { reference: 'ML-2048' });
  assert.equal(after.result.blocked, false);
});
