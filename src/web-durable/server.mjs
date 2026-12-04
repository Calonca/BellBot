/* The durable backend's HTTP face: two routes, no auth, loopback only.

   GET  /durable/status            -> { available, store, piDurable, owns }
   POST /durable/call {method,args} -> { ok: true, result } | { ok: false, error }

   A call-level failure is HTTP 200 with ok:false, mirroring the bridge's reply object.
   A malformed request (bad JSON, unknown route) is 4xx. */

import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { BridgeError, DurableStore } from './store.mjs';

const DEFAULT_PORT = 8792;
const DEFAULT_HOST = '127.0.0.1';
const MAX_BODY = 256 * 1024;

export const defaultStorePath = () => process.env.BELLBOT_DURABLE_STORE
  || path.join(import.meta.dirname, 'bellbot-durable.sqlite');

/** Loopback origins only: the page is served from localhost by dev_server.py. */
function allowedOrigin(origin) {
  if (!origin) return null;
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin) ? origin : null;
}

function cors(req, res) {
  const origin = allowedOrigin(req.headers.origin);
  if (origin) res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Max-Age', '600');
  return !!origin;
}

const json = (res, status, body) => {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(payload), 'Cache-Control': 'no-store' });
  res.end(payload);
};

async function body(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new BridgeError('Request body is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Start the service. `port: 0` binds an ephemeral port (the HTTP test uses it).
 * Resolves with { server, store, port, url, close }.
 */
export async function startServer({ port = DEFAULT_PORT, host = DEFAULT_HOST, storePath = defaultStorePath() } = {}) {
  const store = await DurableStore.open(storePath);
  const server = createServer(async (req, res) => {
    const origin = cors(req, res);
    const url = new URL(req.url, 'http://localhost');
    try {
      if (req.method === 'OPTIONS') { res.writeHead(origin ? 204 : 403); res.end(); return; }
      if (req.method === 'GET' && url.pathname === '/durable/status') {
        if (req.headers.origin && !origin) { json(res, 403, { available: false, error: 'Origin not allowed.' }); return; }
        json(res, 200, store.status());
        return;
      }
      if (req.method === 'POST' && url.pathname === '/durable/call') {
        if (req.headers.origin && !origin) { json(res, 403, { ok: false, error: 'Origin not allowed.' }); return; }
        let parsed;
        try { parsed = JSON.parse(await body(req)); } catch { json(res, 400, { ok: false, error: 'The request body must be JSON.' }); return; }
        if (!parsed || typeof parsed.method !== 'string') { json(res, 400, { ok: false, error: 'A method is required.' }); return; }
        try {
          const result = await store.call(parsed.method, parsed.args && typeof parsed.args === 'object' ? parsed.args : {});
          json(res, 200, { ok: true, result });
        } catch (e) {
          if (e instanceof BridgeError) json(res, 200, { ok: false, error: e.message });
          else { console.error('[durable]', parsed.method, e); json(res, 200, { ok: false, error: 'The durable service failed to save this step.' }); }
        }
        return;
      }
      json(res, 404, { ok: false, error: `Unknown route ${req.method} ${url.pathname}.` });
    } catch (e) {
      console.error('[durable]', e);
      if (!res.headersSent) json(res, 500, { ok: false, error: 'The durable service failed.' });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.off('error', reject); resolve(); });
  });
  const bound = server.address();
  const url = `http://${host}:${bound.port}`;

  return {
    server, store, port: bound.port, url,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      await store.close();
    },
  };
}

/* ------------------------------------------------------------ CLI */
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const arg = (name, fallback) => {
    const at = process.argv.indexOf('--' + name);
    return at > 0 && process.argv[at + 1] ? process.argv[at + 1] : fallback;
  };
  const port = Number(arg('port', process.env.BELLBOT_DURABLE_PORT || DEFAULT_PORT));
  const host = arg('host', process.env.BELLBOT_DURABLE_HOST || DEFAULT_HOST);
  const storePath = arg('store', defaultStorePath());
  const running = await startServer({ port, host, storePath });
  console.log(`BellBot durable state on ${running.url} (no auth, loopback only)`);
  console.log(`  store: ${running.store.path}`);
  console.log(`  owns:  ${running.store.status().owns.join(', ')} · pi-durable ${running.store.status().piDurable}`);
  console.log('  the guest face-verification strikes and the stay ledger are durable here; model calls stay in dev_server.py');
  const stop = async () => { await running.close(); process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
