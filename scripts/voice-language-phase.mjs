// --phase language: one guest session that speaks French, Italian, German and English through the fake
// microphone, with one-word turns in between. Per turn it records what the page did: the STT hint, engine and
// language, the language the answer was asked in, the reply text and the voice each sentence was rendered with.
// It fails when a reply is not in the turn's language, a sentence is voiced in another language than its own
// words, or a one-word turn switches the session language.
//
// Guest lines are voiced by the server in their own language: Kokoro for en/fr/it, Piper thorsten for German. The
// Swiss German lines ("Weisch wo s Hotel isch?") are Piper reading dialect spelling with German phonemes: a rough
// Swiss accent, enough to check that the turn is German, answered in Standard German and never judged side talk.

// The order matters: an Italian conversation first, so the French turns that follow have Italian history (the
// live demo answered French in Italian after exactly that), then one-word turns in another language.
const TURNS = [
  { lang: 'it', text: 'Buonasera, a che ora chiude la reception stasera?' },
  { lang: 'it', text: "Grazie, c'è il Wi-Fi in camera?" },
  { lang: 'fr', text: 'Bonjour, je voudrais un peu de café, s’il vous plaît.' },
  { lang: 'fr', text: 'Et je voudrais aussi un peu de...' },
  { lang: 'fr', text: 'Hello?', oneWord: true },
  { lang: 'fr', text: "Est-ce qu'il y a une salle de sport dans l'hôtel ?" },
  // German, then a one-word English turn that must not flip it (the live test: "Yes." switched de to en), then
  // Swiss German requests, which must be answered in Standard German and never ignored as side talk.
  { lang: 'de', text: 'Guten Abend, wann gibt es morgen Frühstück?' },
  { lang: 'de', text: 'Yes.', oneWord: true, voice: 'en' },
  // Piper reading dialect is not a Basel guest: a German "say that again" is reported, not failed, on these.
  { lang: 'de', text: 'Weisch wo s Hotel isch?', answered: true, repeatOk: true },
  { lang: 'de', text: 'Chasch mer hälfe?', answered: true, repeatOk: true },
  { lang: 'de', text: 'Wo isch dr Bahnhof?', answered: true, repeatOk: true },
  { lang: 'en', text: 'Okay, the French is still better. Thank you for confirming.' },
  { lang: 'en', text: 'Merci.', oneWord: true },
  { lang: 'fr', text: 'Merci beaucoup, et à quelle heure est le petit-déjeuner ?' },
];

// --recorded: real people instead of synthesized voices, from the lang-eval set (scripts/lang-eval/build-set.py:
// MINDS-14 callers and LibriSpeech readers in it/fr/de/en, Swiss German speakers, and ?audiodebug=1 guest turns
// when labelled). Italian and French alternate, because each was heard as the other (#196). A recorded short turn
// may keep the session or switch to its own language, never to a third one. --set <dir> picks another set.
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const RECORDED = [
  ['it', 'minds14-it-IT-02'], ['fr', 'minds14-fr-FR-03'], ['it', 'mls-it-01'], ['fr', 'minds14-fr-FR-11'],
  ['it', 'minds14-it-IT-12'], ['it', 'tts-short-it-01', 'short'], ['fr', 'mls-fr-02'], ['fr', 'tts-short-fr-00', 'short'],
  ['de', 'minds14-de-DE-04'], ['de', 'gsw-zh'], ['de', 'tts-short-de-01', 'short'], ['en', 'minds14-en-US-01'],
  ['en', 'tts-short-en-04', 'short'], ['it', 'minds14-it-IT-15'], ['fr', 'minds14-fr-FR-15'],
];
function recordedTurns(setArg) {
  const here = dirname(fileURLToPath(import.meta.url));
  const set = [setArg, process.env.LANG_EVAL_DIR, resolve(here, '..', '.build-voice', 'lang-eval'), resolve(here, '..', '..', 'BellBot', '.build-voice', 'lang-eval')]
    .find((p) => p && existsSync(join(p, 'manifest.jsonl')));
  if (!set) return null;
  const byId = Object.fromEntries(readFileSync(join(set, 'manifest.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).map((e) => [e.id, e]));
  const guest = Object.values(byId).filter((e) => e.source === 'guest').map((e) => [e.lang, e.id, e.short ? 'short' : '']);
  return [...RECORDED, ...guest].filter(([, id]) => byId[id]).map(([lang, id, kind]) => ({ lang, text: byId[id].text, file: join(set, byId[id].file), id, recorded: true, short: kind === 'short' }));
}

// The page's own guess, mirrored: the reply's words decide its language ("" when they do not).
const WORDS = {
  en: 'the is are was what where when how can could would you your my it to of for and do this that please thanks thank yes hello have sorry here there with about from tonight help need want know think breakfast room'.split(' '),
  fr: "bonjour merci oui vous nous avec pour bien est les des une qui que je voudrais pouvez c'est votre notre ici très ce cette au aux du pas petit-déjeuner chambre heures salle".split(' '),
  it: "ciao grazie sì dove come sono non posso può della nella alle dalle gli il che è c'è anche questo questa molto camera colazione ore stasera".split(' '),
  de: 'hallo danke bitte ja nein ich sie wir und ist das der die mit für gibt es ein eine kann uhr bis von im zum zur morgen frühstück zimmer ihnen gerne helfen bahnhof auf den dem nach'.split(' '),
};
const shared = (() => { const all = Object.values(WORDS).flat(); return new Set(all.filter((w, i) => all.indexOf(w) !== i)); })();
export const replyLang = (text) => {
  const t = String(text || '').toLowerCase().replace(/\u2019/g, "'");
  const words = t.match(/[a-zà-ÿœ'-]+/g) || [];
  const score = Object.fromEntries(Object.entries(WORDS).map(([k, v]) => [k, words.filter((w) => v.includes(w) && !shared.has(w)).length]));
  score.de += (t.match(/[äöüß]/g) || []).length; score.fr += (t.match(/[çêîôûœ]/g) || []).length; score.it += (t.match(/[ìò]|\bè\b/g) || []).length;
  const r = Object.entries(score).sort((a, b) => b[1] - a[1]);
  return r[0][1] >= 2 && r[0][1] > r[1][1] ? r[0][0] : '';
};

export async function runLanguage({ playwright, executablePath, origin, args }) {
  const browser = await playwright.chromium.launch({ executablePath, headless: true, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
  const context = await browser.newContext({ viewport: { width: 1180, height: 900 } });
  await context.grantPermissions(['microphone'], { origin });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(() => {
    const log = [];
    window.__lang = log;
    let mic = null;
    const realStart = AudioBufferSourceNode.prototype.start;
    const micCtx = () => {
      if (mic) return mic;
      const ctx = new AudioContext({ sampleRate: 48000 });
      const dest = ctx.createMediaStreamDestination();
      const noise = ctx.createBuffer(1, 48000, 48000), d = noise.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * 0.0008;
      const n = ctx.createBufferSource(); n.buffer = noise; n.loop = true; n.connect(dest);
      mic = { ctx, dest, clips: {}, noise: n };
      return mic;
    };
    window.__mic = {
      async load(name, b64) { const m = micCtx(); m.clips[name] = await m.ctx.decodeAudioData(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)).buffer); },
      say(name) { const m = micCtx(); const s = m.ctx.createBufferSource(); s.buffer = m.clips[name]; s.connect(m.dest); realStart.call(s, 0); return s.buffer.duration * 1000; },
    };
    const realGum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (c) => {
      if (!c || !c.audio) return realGum(c);
      const m = micCtx(); await m.ctx.resume();
      if (!m.started) { m.started = true; realStart.call(m.noise, 0); }
      return new MediaStream(m.dest.stream.getAudioTracks().map((t) => t.clone()));
    };
    const fetch0 = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = String(typeof input === 'string' ? input : input.url);
      const body = init && typeof init.body === 'string' ? init.body : '';
      const res = await fetch0(input, init);
      try {
        if (url.includes('/api/stt') && !url.includes('partial=1')) res.clone().json().then((j) => log.push({ k: 'stt', hint: (url.match(/lang=(\w+)/) || [])[1] || '', lang: j.language, engine: j.engine, text: j.text }));
        if (url.includes('/api/tts')) { const b = JSON.parse(body); log.push({ k: 'tts', lang: b.lang, text: b.text }); }
        if (url.includes('/api/dev/answer')) {
          const b = JSON.parse(body);
          const item = { k: 'answer', lang: b.lang, text: b.text, reply: '' };
          log.push(item);
          res.clone().text().then((t) => { for (const l of t.split('\n')) { try { const e = JSON.parse(l); if (e.t === 'd') item.reply += e.text || ''; } catch {} } });
        }
      } catch {}
      return res;
    };
  });
  const only = args.only ? String(args.only).split(',').map(Number) : null;
  const script = args.recorded ? recordedTurns(args.set) : TURNS;
  if (!script) { console.error('language: --recorded needs the lang-eval set (python3 scripts/lang-eval/build-set.py --out .build-voice/lang-eval)'); await browser.close(); return 2; }
  const turns = script.filter((_, i) => !only || only.includes(i + 1));
  const wavs = {};
  for (const t of turns) {
    if (t.file) { wavs[t.text] = readFileSync(t.file).toString('base64'); continue; }
    const r = await fetch(origin + '/api/tts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: t.text, lang: t.voice || t.lang }) });
    if (!r.ok) { console.error('language: /api/tts failed for "' + t.text + '"'); await browser.close(); return 2; }
    wavs[t.text] = Buffer.from(await r.arrayBuffer()).toString('base64');
  }
  await page.goto(origin + '/web-app/?tablet=1&view=2d&debug=1', { waitUntil: 'load' });
  await page.waitForTimeout(1500);
  for (const t of turns) await page.evaluate(([n, b]) => window.__mic.load(n, b), [t.text, wavs[t.text]]);
  await page.evaluate(() => { const s = document.querySelector('#chatAsAlexMorgan'); if (s) return s.click(); return window.bellbotNative.call('session.openSample', {}).catch(() => {}); });
  await page.waitForTimeout(1500);
  await page.evaluate(async () => { (document.getElementById('app') || document.body).dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); await window.bellbotNative.call('voice.start', {}).catch(() => {}); });
  const state = () => page.evaluate(() => window.bellbotNative.call('voice.status', {}).then((s) => s.state).catch(() => '?'));
  const waitState = async (ok, ms) => { const t = Date.now(); while (Date.now() - t < ms) { if (ok(await state())) return true; await page.waitForTimeout(100); } return false; };
  await waitState((s) => s === 'recording' || s === 'standby', 10000);
  await page.waitForTimeout(Number(args.warm || 4000));

  const rows = [];
  let session = 'en', failures = 0;
  for (const turn of turns) {
    await waitState((s) => s === 'standby', 45000);
    await page.waitForTimeout(800);
    const from = await page.evaluate(() => window.__lang.length);
    const ms = await page.evaluate((n) => window.__mic.say(n), turn.text);
    const t0 = Date.now();
    let spoke = false;
    while (Date.now() - t0 < 40000) {
      const s = await state();
      if (Date.now() - t0 > ms && (s === 'speaking' || s === 'preparingSpeech')) spoke = true;
      if (spoke && s === 'standby') break;
      if (!spoke && Date.now() - t0 > ms + 12000 && s === 'standby') break;
      await page.waitForTimeout(100);
    }
    await page.waitForTimeout(300);
    const log = (await page.evaluate(() => window.__lang.slice())).slice(from);
    const stt = log.find((x) => x.k === 'stt') || {};
    const ans = log.find((x) => x.k === 'answer') || {};
    const tts = log.filter((x) => x.k === 'tts');
    // A recorded short turn may keep the session or switch to its own language: never a third language.
    const expectSession = turn.oneWord ? session : turn.short && ans.lang === session ? session : turn.lang;
    const reply = ans.reply || '';
    const rl = replyLang(reply);
    const ttsMismatch = tts.filter((x) => { const own = replyLang(x.text); return own && own !== x.lang; });
    const problems = [];
    if (!ans.lang) problems.push('no answer');
    else if (ans.lang !== expectSession) problems.push('session ' + ans.lang + '≠' + expectSession);
    if (rl && rl !== expectSession) problems.push('reply in ' + rl);
    if (ttsMismatch.length) problems.push('voice ' + ttsMismatch.map((x) => x.lang).join('/') + ' for ' + ttsMismatch.map((x) => replyLang(x.text)).join('/'));
    if (/say that again|ripetere|répéter|wiederholen|noch einmal/i.test(reply) && !turn.oneWord) problems.push(turn.repeatOk ? '(asked to repeat)' : 'asked to repeat');
    if (/(don'?t|do not|cannot|can'?t) speak (italian|french|german)|non parlo|ne parle pas|spreche kein/i.test(reply)) problems.push('denies a language');
    if (ans.lang) session = ans.lang;
    if (!reply && ans.lang) problems.push(turn.answered ? 'ignored' : 'silent');
    if (/schweizerdeutsch nicht|kein schweizerdeutsch|nur (englisch|hochdeutsch)|only (speak )?english/i.test(reply)) problems.push('denies Swiss German');
    if (turn.unasserted && problems.length) problems.unshift('(unasserted)');
    if (problems.some((p) => p !== 'silent' && !p.startsWith('(')) && !turn.unasserted) failures++;
    rows.push({ turn: turn.lang + (turn.oneWord ? '*' : turn.short ? '~' : '') + (turn.recorded ? ' rec' : ''), said: turn.text, stt: (stt.engine || '') + ':' + (stt.hint || '') + '>' + (stt.lang || '') + ' ' + JSON.stringify(stt.text || ''), asked: ans.lang || '-', reply: reply.slice(0, 90), replyLang: rl || '?', voice: [...new Set(tts.map((x) => x.lang))].join('/') || 'text', ok: problems.length ? 'FAIL ' + problems.join('; ') : 'ok', voiced: tts.map((x) => x.lang + ':' + x.text.slice(0, 50)) });
  }
  await browser.close();
  if (args.json) console.log(JSON.stringify({ rows, errors }, null, 1));
  else for (const r of rows) console.log([r.turn.padEnd(4), r.ok.padEnd(28), 'asked=' + r.asked, 'reply=' + r.replyLang, 'voice=' + r.voice, '|', r.stt, '|', JSON.stringify(r.reply), r.ok === 'ok' ? '' : '| voiced ' + JSON.stringify(r.voiced)].join(' '));
  if (errors.length) console.log('page errors: ' + errors.join(' | '));
  console.log(failures ? failures + ' of ' + rows.length + ' turns failed' : 'all ' + rows.length + ' turns ok');
  return failures ? 1 : 0;
}
