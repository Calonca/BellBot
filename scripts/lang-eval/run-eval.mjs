#!/usr/bin/env node
// Language-ID evaluation: replays every clip of the lang-eval set through a twin's /api/stt once per session
// language (en/it/fr/de), applies the page's own session-language decision (taken from dev-backend.js), and prints
// per-language confusion matrices, transcript WER and latency.
//
//   node scripts/lang-eval/run-eval.mjs --stt http://127.0.0.1:8815 [--set .build-voice/lang-eval] [--page
//     src/web-app/js/dev-backend.js] [--json out.json] [--only short|long] [--sessions en,it,fr,de]
//
// "STT lang" is what /api/stt answered as the turn's language. "Reply lang" is the session language after the turn,
// which is the language the page asks the answer in. The target: a turn's own language when the turn is clear, the
// session's when the turn is only loanwords ("Hello?", "Merci"), which every guest says in any language.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => (x.startsWith('--') ? [...a, [x.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]] : a), []));
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const LANGS = ['en', 'it', 'fr', 'de'];
const LOANWORDS = new Set('hello hi hey okay ok yes yeah no merci ciao sorry bye super perfect pardon bravo danke hallo salut si oui ja nein mhm hm mm'.split(' '));

export function defaultSet() {
  for (const p of [process.env.LANG_EVAL_DIR, join(repo, '.build-voice', 'lang-eval'), join(repo, '..', 'BellBot', '.build-voice', 'lang-eval')]) if (p && existsSync(join(p, 'manifest.jsonl'))) return p;
  return '';
}

// The page's language decision, from dev-backend.js itself: guessLang and, when present, sessionLangAfter.
export function pageDecision(pagePath) {
  const src = readFileSync(pagePath, 'utf8');
  const block = (start, end) => { const i = src.indexOf(start); if (i < 0) return ''; const j = src.indexOf(end, i); return src.slice(i, j + end.length); };
  const words = block('const LANG_WORDS = {', '\n  };');
  const sets = block('const LANG_SETS = (', '})();');
  const accent = block('const LANG_ACCENT =', ';');
  const guess = block('function guessLang(text) {', "? best : '';\n  }");
  const after = block('/* lang-decision:start */', '/* lang-decision:end */');
  // eslint-disable-next-line no-new-func
  const make = new Function(`${words}\n${sets}\n${accent}\n${guess}\nconst SWISS_LANGS = new Set(['de','fr','it','en']);\nconst spokenText = (t) => String(t || '').replace(/\\[[^\\]]*\\]|\\([^)]*\\)/g, ' ').trim();\n${after}\nreturn { guessLang, spokenText, after: typeof sessionLangAfter === 'function' ? sessionLangAfter : null };`);
  const { guessLang, spokenText, after: fn } = make();
  if (fn) return { kind: 'page', decide: (res, session, turns) => fn(res, session, turns) };
  // Before #196: the words decide, then the twin's language; a switch needs 3 words, or 2 clear words.
  return {
    kind: 'legacy', decide: (res, session, turns) => {
      const heard = res && res.ok ? guessLang(spokenText(res.text)) : '';
      const lang = heard || (res && ['de', 'fr', 'it', 'en'].includes(res.language) ? res.language : '');
      const n = spokenText(res && res.text).split(/\s+/).filter(Boolean).length;
      if (lang && n && lang !== session) { const sure = n >= 3 || (heard && n >= 2) || turns === 0; return sure ? lang : session; }
      return session;
    },
  };
}

const norm = (t) => String(t || '').toLowerCase().replace(/[’']/g, "'").replace(/[^a-zà-ÿßœ0-9' ]+/g, ' ').split(/\s+/).filter(Boolean);
function wer(ref, hyp) {
  const r = norm(ref), h = norm(hyp);
  if (!r.length) return null;
  const d = Array.from({ length: r.length + 1 }, (_, i) => [i, ...Array(h.length).fill(0)]);
  for (let j = 1; j <= h.length; j++) d[0][j] = j;
  for (let i = 1; i <= r.length; i++) for (let j = 1; j <= h.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (r[i - 1] === h[j - 1] ? 0 : 1));
  return { e: d[r.length][h.length], n: r.length };
}
const pct = (a, b) => (b ? Math.round((100 * a) / b) + '%' : '-');
const q = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : 0; };

// --pairs: two sessions per clip, its own language (must stay) and its usual confusion (must switch): it<->fr,
// de->en, en->fr. Half the calls of all four sessions, and the cases that broke live.
const PARTNER = { it: 'fr', fr: 'it', de: 'en', en: 'fr' };
// --partials: replay each clip like the page does, in (scaled, --speed) real time: a partial of the last 8 s every
// 1.3 s while the clip "is spoken", then the final 0.7 s after its end, all under one ?turn= id. Several --stt URLs
// (comma-separated) get the same turn at the same time, so before/after share the host's load.
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
function pcmOf(wav) {
  let o = 12;
  while (o + 8 <= wav.length) { const id = wav.toString('ascii', o, o + 4), n = wav.readUInt32LE(o + 4); if (id === 'data') return wav.subarray(o + 8, o + 8 + n); o += 8 + n + (n & 1); }
  return wav.subarray(44);
}
function wav16k(pcm) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(16000, 24); h.writeUInt32LE(32000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}
async function oneTurn(stt, wav, s, partials, speed, speculate = true) {
  const turn = 'e' + Math.random().toString(36).slice(2, 12);
  const post = async (q, body) => { try { return await (await fetch(`${stt}/api/stt?${q}`, { method: 'POST', body, signal: AbortSignal.timeout(20000) })).json(); } catch (err) { return { ok: false, error: String(err) }; } };
  if (partials) {
    const pcm = pcmOf(wav), dur = pcm.length / 32000, start = Date.now();
    for (let t = 1.3; t < dur; t += 1.3) {
      await sleep(start + (t * 1000) / speed - Date.now());
      const n = Math.floor(t * 16000) * 2;
      await post(`partial=1&lang=${s}&turn=${turn}`, wav16k(pcm.subarray(Math.max(0, n - 8 * 32000), n)));
    }
    // The page starts LID on the trailing audio 100 ms into the quiet, before its 300 ms endpoint.
    await sleep(start + (dur * 1000) / speed - Date.now());
    if (speculate) await post(`lid=1&turn=${turn}`, wav); // a twin before #210 would decode it as a final
    await sleep(start + ((dur + 0.7) * 1000) / speed - Date.now());
  }
  const t0 = Date.now();
  const res = await post(`lang=${s}${partials ? '&turn=' + turn : ''}`, wav);
  return { res, ms: Date.now() - t0 };
}
// --per-lang N: N clips per language, the short (1-2 word) ones first (up to N/2), the rest spread over the long ones.
function perLang(manifest, n) {
  const out = [];
  for (const l of LANGS) {
    const short = manifest.filter((e) => e.lang === l && e.short).slice(0, Math.floor(n / 2));
    const long = manifest.filter((e) => e.lang === l && !e.short), k = n - short.length;
    out.push(...short, ...long.filter((_, i) => i % Math.max(1, Math.floor(long.length / k)) === 0).slice(0, k));
  }
  return out;
}
export async function evaluate({ stt, set, page, sessions = LANGS, only = '', limit = 0, every = 1, pairs = false, partials = false, speed = 1, perLangN = 0, speculate = [], rows = [], log = console.log }) {
  const manifest = readFileSync(join(set, 'manifest.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    .filter((e) => !only || (only === 'short' ? e.short : only === 'long' ? !e.short : e.source === only));
  const items = perLangN ? perLang(manifest, perLangN) : (limit ? manifest.slice(0, limit) : manifest).filter((_, i) => i % every === 0);
  let done = 0;
  const decision = pageDecision(page);
  const stts = String(stt).split(',');
  for (const e of items) {
    const wav = readFileSync(join(set, e.file));
    for (const s of pairs ? [e.lang, PARTNER[e.lang]] : sessions) {
     const outs = await Promise.all(stts.map((u, k) => oneTurn(u, wav, s, partials, speed, speculate[k] !== '0')));
     done += 1;
     process.stderr.write(`[${done}/${items.length * (pairs ? 2 : sessions.length)}] ${e.id} ${s} ${outs.map((o) => o.res.language + '/' + (o.res.by || '-') + ' ' + (o.res.latencyMs || 0) + 'ms').join(' | ')}\n`);
     for (const [k, { res, ms }] of outs.entries()) {
      const words = norm(res.text);
      const loan = words.length > 0 && words.every((w) => LOANWORDS.has(w.replace(/'/g, '')));
      const target = (norm(e.text).every((w) => LOANWORDS.has(w.replace(/'/g, ''))) ? s : e.lang);
      const reply = decision.decide(res, s, 1);
      rows.push({ twin: stts[k], id: e.id, lang: e.lang, dialect: e.dialect || '', short: !!e.short, source: e.source, session: s, text: res.text || '', stt: res.language || '', engine: res.engine || '', lid: res.lid || null, sure: res.sure, by: res.by || '', reply, target, ms, serverMs: res.latencyMs || 0, wer: e.dialect ? null : wer(e.text, res.text), loan });
     }
    }
  }
  return { rows, kind: decision.kind };
}

export function report(rows, title = '') {
  const out = [];
  const matrix = (label, pick, filter = () => true) => {
    const rs = rows.filter(filter);
    const cols = [...LANGS, 'other'];
    out.push(`\n${label} (${rs.length} turns; rows = true language, columns = predicted)`);
    out.push('| true \\ got | ' + cols.join(' | ') + ' | correct |');
    out.push('|---|' + cols.map(() => '---:').join('|') + '|---:|');
    for (const t of LANGS) {
      const r = rs.filter((x) => x.lang === t);
      if (!r.length) continue;
      const c = cols.map((k) => r.filter((x) => (k === 'other' ? !LANGS.includes(pick(x)) : pick(x) === k)).length);
      out.push(`| ${t} | ${c.join(' | ')} | ${pct(r.filter((x) => pick(x) === (x.target || x.lang)).length, r.length)} |`);
    }
    const ok = rs.filter((x) => pick(x) === (x.target || x.lang)).length;
    out.push(`| all | ${cols.map(() => '').join(' | ')} | ${pct(ok, rs.length)} |`);
  };
  out.push(`## ${title}`);
  matrix('STT language, all turns', (x) => x.stt);
  matrix('Reply language, the turn in another session language (a switch is due)', (x) => x.reply, (x) => x.session !== x.lang);
  matrix('Reply language, the turn in the session language (must stay)', (x) => x.reply, (x) => x.session === x.lang);
  matrix('Reply language, short turns (1-2 words) in another session', (x) => x.reply, (x) => x.short && x.session !== x.lang);
  matrix('Reply language, Swiss German (all sessions)', (x) => x.reply, (x) => x.dialect === 'gsw');
  out.push('\nTranscript WER (hint = the session language) and latency');
  out.push('| lang | WER same session | WER other session | client p50/p90 ms | server p50/p90 ms |');
  out.push('|---|---:|---:|---:|---:|');
  for (const t of LANGS) {
    const r = rows.filter((x) => x.lang === t);
    const w = (f) => { const xs = r.filter((x) => x.wer && f(x)); const e = xs.reduce((a, x) => a + x.wer.e, 0), n = xs.reduce((a, x) => a + x.wer.n, 0); return n ? (100 * e / n).toFixed(1) + '%' : '-'; };
    out.push(`| ${t} | ${w((x) => x.session === t)} | ${w((x) => x.session !== t)} | ${q(r.map((x) => x.ms), 0.5)}/${q(r.map((x) => x.ms), 0.9)} | ${q(r.map((x) => x.serverMs), 0.5)}/${q(r.map((x) => x.serverMs), 0.9)} |`);
  }
  const all = rows.map((x) => x.serverMs);
  out.push(`| all | | | ${q(rows.map((x) => x.ms), 0.5)}/${q(rows.map((x) => x.ms), 0.9)} | ${q(all, 0.5)}/${q(all, 0.9)} |`);
  return out.join('\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const set = args.set || defaultSet();
  if (!set) { console.error('no lang-eval set: run scripts/lang-eval/build-set.py first'); process.exit(2); }
  const page = args.page || join(repo, 'src', 'web-app', 'js', 'dev-backend.js');
  // Under `timeout`, SIGTERM still prints the report of the turns done so far.
  const rows = [];
  let printed = false;
  const finish = (kind) => {
    if (printed) return;
    printed = true;
    if (args.json) writeFileSync(args.json, JSON.stringify({ kind, rows }, null, 1));
    const titles = String(args.title || '').split(',');
    String(args.stt || 'http://127.0.0.1:8815').split(',').forEach((u, k) => {
      const rs = rows.filter((x) => x.twin === u);
      const ms = rs.map((x) => x.serverMs);
      console.log(report(rs, `${titles[k] || u} (page decision: ${kind})`));
      console.log(`STT final server p50/p95 ms: ${q(ms, 0.5)}/${q(ms, 0.95)}; client p50/p95: ${q(rs.map((x) => x.ms), 0.5)}/${q(rs.map((x) => x.ms), 0.95)}; by: ${JSON.stringify(rs.reduce((a, x) => ((a[x.by || '-'] = (a[x.by || '-'] || 0) + 1), a), {}))}\n`);
    });
  };
  process.on('SIGTERM', () => { finish('partial run'); process.exit(124); });
  const { kind } = await evaluate({ rows, stt: args.stt || 'http://127.0.0.1:8815', set, page, sessions: args.sessions ? String(args.sessions).split(',') : LANGS, only: args.only || '', limit: Number(args.limit || 0), every: Number(args.every || 1), pairs: !!args.pairs, partials: !!args.partials, speed: Number(args.speed || 1), perLangN: Number(args['per-lang'] || 0), speculate: String(args.speculate || '').split(',') });
  finish(kind);
}
