#!/usr/bin/env node
// Server-side voice latency, at the HTTP level: what each hop costs before the page plays a sample.
//
//   node scripts/bench-voice-server.mjs --port 8791 [--llm http://127.0.0.1:8798/v1] [--runs 5] [--json]
//
// Rows (p50 / max over --runs):
//   stt           POST /api/stt with a 2 s spoken WAV (rendered once by /api/tts, so no fixture is needed)
//   tts:<n>w      POST /api/tts for a clause of n words: time to first byte and to the whole clip
//   tts:cached    the same clause again (the phrase cache should make it near zero)
//   answer        POST /api/dev/answer "how is it going": time to first streamed byte, and total
//   llm           POST <llm>/chat/completions stream:true directly: time to first token, and total
// ttfb == total on a row means that hop does not stream.
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]);
  return acc;
}, []));
const origin = 'http://127.0.0.1:' + (args.port || '8791');
const runs = Number(args.runs || 5);
const llm = args.llm ? String(args.llm) : null;

async function timed(url, init) {
  const t0 = performance.now();
  const res = await fetch(url, init);
  const reader = res.body.getReader();
  let first = null, bytes = 0, chunks = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (first === null) first = performance.now() - t0;
    bytes += value.length;
    chunks.push(value);
  }
  return { status: res.status, ttfb: first ?? performance.now() - t0, total: performance.now() - t0, bytes, body: Buffer.concat(chunks) };
}
const q = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))]; };
const rows = [];
async function row(name, fn) {
  const ttfb = [], total = [], notes = new Set();
  for (let i = 0; i < runs; i++) {
    try {
      const r = await fn(i);
      ttfb.push(r.ttfb); total.push(r.total);
      if (r.note) notes.add(r.note);
    } catch (e) { notes.add('error: ' + e.message); }
  }
  const out = { name, n: ttfb.length, ttfbP50: q(ttfb, 0.5), ttfbMax: Math.max(...ttfb), totalP50: q(total, 0.5), totalMax: Math.max(...total), notes: [...notes].slice(0, 3).join(' | ') };
  rows.push(out);
  if (!args.json) console.log(`${name.padEnd(12)} ttfb p50 ${fmt(out.ttfbP50)} max ${fmt(out.ttfbMax)} · total p50 ${fmt(out.totalP50)} max ${fmt(out.totalMax)} · n=${out.n} ${out.notes}`);
}
const fmt = (ms) => (Number.isFinite(ms) ? String(Math.round(ms)).padStart(6) + ' ms' : '     - ');
const tts = (text, bust) => timed(origin + '/api/tts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: bust ? text.replace(/\.$/, '') + ' ' + bust + '.' : text, lang: 'en' }) });

const speech = (await tts('Hello there, how is it going?')).body;
await row('stt', async () => {
  const r = await timed(origin + '/api/stt', { method: 'POST', body: speech });
  const j = JSON.parse(r.body.toString() || '{}');
  return { ...r, note: j.ok ? JSON.stringify(j.text) : 'error ' + (j.error || r.status) };
});
const clauses = { 1: 'Hi!', 3: 'Sure, one moment.', 6: 'Hello there! How can I help?', 12: 'The breakfast room opens at seven and closes at half past ten.' };
const words = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet'];
for (const [n, text] of Object.entries(clauses)) await row('tts:' + n + 'w', (i) => tts(text, n === '1' ? null : words[i % words.length] + Date.now() % 1000));
await row('tts:cached', () => tts(clauses[6]));
await row('answer', async () => {
  const r = await timed(origin + '/api/dev/answer', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'how is it going', lang: 'en' }) });
  return { ...r, note: JSON.stringify(r.body.toString().slice(0, 60)) };
});
if (llm) {
  await row('llm', async () => {
    const r = await timed(llm + '/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'x', stream: true, max_tokens: 60, temperature: 0.3, messages: [{ role: 'system', content: 'You are BellBot, a hotel concierge robot. Answer in one short spoken sentence.' }, { role: 'user', content: 'how is it going' }] }) });
    return r;
  });
}
if (args.json) console.log(JSON.stringify(rows, null, 1));
