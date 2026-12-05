// The `latency` phase of check-browser-voice.mjs: per-turn voice timings in a real Chromium.
//
// The microphone is replaced before any page script runs: getUserMedia({audio}) returns a Web Audio
// stream that this harness plays Kokoro-rendered guest lines into, so the true onset and end of the
// guest's speech are known on the page's own clock (performance.now()). Everything else is read from
// the page: its "bb:*" performance marks (window.bellbotLatency) when the build has them, and fetch,
// bridge-event and media hooks otherwise, so an older build is measured the same way.
const TURNS = [
  'Hello there, how is it going?',
  'What time is breakfast served?',
  'Do you have a gym in the hotel?',
  'Can I get a late checkout tomorrow?',
  'Tell me something fun about Basel.',
  'Is there a pharmacy nearby?',
  'Thank you, that is very helpful.',
];
const BARGE_LINE = 'Sorry, wait a second.';
const LONG_REPLY = 'Basel sits on the Rhine where France, Germany and Switzerland meet. The old town has a red sandstone cathedral, more than forty museums, and ferries that cross the river on the current alone. In summer people swim downstream with a waterproof bag.';

const q = (xs, p) => { const s = xs.filter(Number.isFinite).sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))] : NaN; };

export async function runLatency({ playwright, executablePath, origin, args }) {
  const turns = Number(args.turns || 6), barges = Number(args.barges || 5);
  const browser = await playwright.chromium.launch({
    executablePath, headless: true,
    args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'],
  });
  const context = await browser.newContext({ viewport: { width: 1180, height: 900 } });
  await context.grantPermissions(['microphone'], { origin });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  if (args.verbose) page.on('console', (m) => console.log('  [page]', m.text()));

  await page.addInitScript(() => {
    const ev = [];
    const mark = (name, d) => ev.push({ name, t: performance.now(), d });
    window.__lat = { ev, mark };
    // The fake microphone: one AudioContext whose destination stream is what the page records.
    let mic = null;
    const micCtx = () => {
      if (mic) return mic;
      const ctx = new AudioContext({ sampleRate: 48000 });
      const dest = ctx.createMediaStreamDestination();
      // A faint noise floor, as a real room has: digital silence is not what Silero sees in a lobby.
      const noise = ctx.createBuffer(1, 48000, 48000), d = noise.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * 0.0008;
      const n = ctx.createBufferSource(); n.buffer = noise; n.loop = true; n.connect(dest); n.__harness = true;
      mic = { ctx, dest, clips: {}, noise: n };
      return mic;
    };
    const realStart = AudioBufferSourceNode.prototype.start;
    window.__mic = {
      async load(name, b64) {
        const m = micCtx();
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        m.clips[name] = await m.ctx.decodeAudioData(bytes.buffer);
        return m.clips[name].duration;
      },
      say(name) {
        const m = micCtx();
        const src = m.ctx.createBufferSource();
        src.buffer = m.clips[name];
        src.connect(m.dest);
        const onset = performance.now() + (m.ctx.baseLatency || 0) * 1000;
        realStart.call(src, 0);
        const end = onset + src.buffer.duration * 1000;
        mark('guest-onset', { name }); ev[ev.length - 1].t = onset;
        ev.push({ name: 'guest-end', t: end, d: { name } });
        return { onset, end };
      },
    };
    const realGum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (c) => {
      if (!c || !c.audio) return realGum(c);
      const m = micCtx();
      await m.ctx.resume();
      if (!m.started) { m.started = true; realStart.call(m.noise, 0); }
      return new MediaStream(m.dest.stream.getAudioTracks().map((t) => t.clone()));
    };
    // Any audio BellBot starts: media elements and Web Audio buffer sources (the harness's own excluded).
    const play0 = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (...a) {
      this.addEventListener('playing', () => mark('audio-start', { via: 'element', src: String(this.src).slice(0, 40) }), { once: true });
      return play0.apply(this, a);
    };
    const pause0 = HTMLMediaElement.prototype.pause;
    HTMLMediaElement.prototype.pause = function (...a) { if (!this.paused) mark('audio-stop', { via: 'element' }); return pause0.apply(this, a); };
    AudioBufferSourceNode.prototype.start = function (...a) {
      if (!this.__harness && this.context !== (mic && mic.ctx)) mark('audio-start', { via: 'buffer', dur: this.buffer && this.buffer.duration });
      return realStart.apply(this, a);
    };
    // STT requests and their answers; the page's own marks win when present.
    const fetch0 = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = String(typeof input === 'string' ? input : input.url);
      const stt = url.includes('/api/stt');
      const id = Math.random();
      if (stt) mark('stt-req', { id });
      const res = await fetch0(input, init);
      if (stt) res.clone().json().then((j) => mark('stt-res', { id, text: j.text })).catch(() => {});
      return res;
    };
    const hook = () => {
      if (!window.bellbotNative || window.__latHooked) return;
      window.__latHooked = true;
      const on = window.bellbotNative.on;
      on('voice.endpoint', () => mark('endpoint'));
      on('voice.resumed', () => mark('resumed'));
      on('voice.bargein', () => mark('bargein-event'));
      on('voice.state', (v) => mark('state', { state: v.state }));
      on('concierge.delta', (p) => mark('delta', { len: String(p && p.text || '').length }));
    };
    hook();
    setInterval(hook, 50);
  });

  // Guest lines, voiced once by the server's own Kokoro (af voice), as WAV bytes for the fake mic.
  const lines = [...new Set([...TURNS.slice(0, turns), BARGE_LINE])];
  const wavs = {};
  for (const text of lines) {
    const r = await fetch(origin + '/api/tts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, lang: 'en' }) });
    if (!r.ok) { console.error('latency: /api/tts failed for the guest fixture: HTTP ' + r.status); await browser.close(); return 2; }
    wavs[text] = Buffer.from(await r.arrayBuffer()).toString('base64');
  }

  page.on('console', (m) => { if (/vad|rror/i.test(m.text())) console.log('  console: ' + m.text().slice(0, 200)); });
  await page.goto(origin + '/web-app/?tablet=1&view=2d&debug=1' + (args.query ? '&' + args.query : ''), { waitUntil: 'networkidle' });
  await page.waitForTimeout(1500);
  for (const text of lines) await page.evaluate(([n, b]) => window.__mic.load(n, b), [text, wavs[text]]);
  await page.evaluate(() => {
    const sample = document.querySelector('#chatAsAlexMorgan');
    if (sample) return sample.click();
    return window.bellbotNative.call('session.openSample', {}).catch(() => {});
  });
  await page.waitForTimeout(1500);
  await page.evaluate(async () => {
    const at = document.getElementById('app') || document.body;
    at.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    await window.bellbotNative.call('voice.start', {}).catch(() => {});
  });
  const state = () => page.evaluate(() => window.bellbotNative.call('voice.status', {}).then((s) => s.state).catch(() => '?'));
  const waitState = async (ok, ms) => { const t = Date.now(); while (Date.now() - t < ms) { if (ok(await state())) return true; await page.waitForTimeout(100); } return false; };
  await waitState((s) => s === 'recording' || s === 'standby', 10000);
  // Let the fillers and the VAD warm up, as a kiosk has before its first guest.
  await page.waitForTimeout(Number(args.warm || 4000));

  const events = () => page.evaluate(() => {
    const marks = performance.getEntriesByType('mark').filter((m) => m.name.startsWith('bb:')).map((m) => ({ name: m.name, t: m.startTime, d: m.detail }));
    return { ev: window.__lat.ev.slice(), marks };
  });
  const listening = (s) => s === 'standby' || s === 'recording' || s === 'idle';

  const rows = [];
  for (let i = 0; i < turns; i++) {
    const text = TURNS[i % TURNS.length];
    // A turn starts only from rest (standby): never over BellBot's previous reply, which would be a barge-in.
    await waitState((s) => s === 'standby', 45000);
    await page.waitForTimeout(600);
    const { end, onset } = await page.evaluate((n) => window.__mic.say(n), text);
    // The turn is over when BellBot has spoken after the guest's line and rests in standby again (or 45 s passed).
    const t0 = Date.now(), lineMs = end - onset;
    let spoke = false;
    while (Date.now() - t0 < 45000) {
      const s = await state();
      if (Date.now() - t0 > lineMs && (s === 'speaking' || s === 'preparingSpeech')) spoke = true;
      if (spoke && s === 'standby') break;
      await page.waitForTimeout(100);
    }
    const { ev, marks } = await events();
    const after = (name, from, pred = () => true) => {
      const pm = marks.find((m) => m.name === 'bb:' + name && m.t >= from && pred(m));
      if (pm) return pm.t;
      const e = ev.find((x) => x.name === name && x.t >= from && pred(x));
      return e ? e.t : NaN;
    };
    const endpoint = after('endpoint', end - 2000);
    if (!Number.isFinite(endpoint)) {
      const seen = ev.filter((x) => x.t >= end - 4000 && x.name !== 'delta').map((x) => (x.t - end).toFixed(0) + ':' + x.name + (x.d && x.d.state ? '=' + x.d.state : ''));
      console.log('  no endpoint for "' + text + '"; events around speech end: ' + seen.slice(0, 30).join(' '));
      const d1 = await page.evaluate(() => window.bellbotVoiceDebug && window.bellbotVoiceDebug());
      await page.waitForTimeout(500);
      const d2 = await page.evaluate(() => window.bellbotVoiceDebug && window.bellbotVoiceDebug());
      console.log('  voice debug: ' + JSON.stringify(d1) + ' then ' + JSON.stringify(d2));
      const tr = await page.evaluate((e) => (window.bellbotVadTrace || []).filter((f) => f[0] >= e - 600), end);
      console.log('  vad frames [t-end, prob%, state, spoke, quiet, live]: ' + tr.filter((_, k) => k % 3 === 0).map((f) => [f[0] - Math.round(end), ...f.slice(1)].join('/')).join(' '));
    }
    const firstAudio = after('audio-start', endpoint);
    let sttFinal = marks.find((m) => m.name === 'bb:stt-final' && m.t >= endpoint - 2000)?.t;
    if (!Number.isFinite(sttFinal)) {
      const req = ev.find((x) => x.name === 'stt-req' && x.t >= endpoint - 50);
      sttFinal = req ? (ev.find((x) => x.name === 'stt-res' && x.d.id === req.d.id)?.t ?? NaN) : NaN;
    }
    const llmFirst = after('llm-first', endpoint, () => true) || NaN;
    const llm = Number.isFinite(llmFirst) ? llmFirst : after('delta', endpoint);
    const reply = marks.find((m) => m.name === 'bb:reply-audio' && m.t >= endpoint)?.t
      ?? ev.filter((x) => x.name === 'audio-start' && x.t >= (Number.isFinite(llm) ? llm : endpoint)).map((x) => x.t)[0] ?? NaN;
    const filler = marks.find((m) => m.name === 'bb:filler' && m.t >= endpoint - 50);
    const delegated = marks.find((m) => m.name === 'bb:delegate-done' && m.t >= endpoint);
    const delegateStart = marks.find((m) => m.name === 'bb:delegate' && m.t >= endpoint - 50);
    const transcript = marks.find((m) => m.name === 'bb:stt-final' && m.t >= endpoint - 2000)?.d?.text
      ?? ev.filter((x) => x.name === 'stt-res' && x.t >= endpoint - 50).map((x) => x.d.text)[0] ?? '';
    // A pause while the reply plays and nobody speaks is a false barge (the guest's line ended 300 ms before).
    const falsePauses = marks.filter((m) => m.name === 'bb:barge-stop' && m.t > end + 300).length;
    rows.push({
      text, transcript, filler: filler?.d?.text || '', falsePauses,
      endpointLag: endpoint - end,
      firstAudio: firstAudio - endpoint,
      sttFinal: sttFinal - endpoint,
      llmFirst: llm - sttFinal,
      replyAudio: reply - llm,
      mouthToReply: reply - end,
      delegation: delegated && delegateStart ? delegated.t - delegateStart.t : NaN,
    });
  }

  // Barge-in: BellBot reads a long line; 700 ms into its audio the guest speaks over it.
  const bargeRows = [];
  for (let i = 0; i < barges; i++) {
    await waitState((s) => s === 'standby', 30000);
    await page.waitForTimeout(600);
    page.evaluate((t) => window.bellbotNative.call('voice.speak', { text: t }).catch(() => {}), LONG_REPLY);
    const t0 = Date.now();
    let playing = false;
    while (Date.now() - t0 < 20000) { const { ev } = await events(); const s = await state(); if (s === 'speaking' && ev.some((x) => x.name === 'audio-start' && x.t > ev.at(-1).t - 30000)) { playing = true; break; } await page.waitForTimeout(50); }
    if (!playing) { bargeRows.push({ stop: NaN, note: 'BellBot never started speaking' }); continue; }
    await page.waitForTimeout(700);
    const { onset } = await page.evaluate((n) => window.__mic.say(n), BARGE_LINE);
    await page.waitForTimeout(2500);
    const { ev, marks } = await events();
    const pm = marks.find((m) => m.name === 'bb:barge-stop' && m.t >= onset - 20);
    const stopEv = ev.find((x) => (x.name === 'audio-stop' || x.name === 'bargein-event' || (x.name === 'state' && !['speaking', 'preparingSpeech'].includes(x.d.state))) && x.t >= onset - 20);
    const stop = pm ? pm.t : stopEv ? stopEv.t : NaN;
    const confirm = marks.find((m) => m.name === 'bb:barge-confirm' && m.t >= onset - 20);
    bargeRows.push({ stop: stop - onset, confirm: confirm ? confirm.t - onset : NaN, note: Number.isFinite(stop) ? '' : 'playback never stopped' });
    // Let the interruption's own turn finish before the next trial.
    await page.waitForTimeout(1500);
    await waitState(listening, 30000);
    await page.evaluate(() => window.bellbotNative.call('concierge.cancel', {}).catch(() => {}));
  }
  // Quiet replies: BellBot reads the long line with nobody speaking; every pause is a false one.
  let quietPauses = 0, quietReplies = 0;
  for (let i = 0; i < Number(args.quiet ?? 2); i++) {
    await waitState((s) => s === 'standby', 30000);
    const from = await page.evaluate(() => performance.now());
    await page.evaluate((t) => window.bellbotNative.call('voice.speak', { text: t }).catch(() => {}), LONG_REPLY);
    await page.waitForTimeout(1000);
    await waitState((s) => s === 'standby', 40000);
    const { marks } = await events();
    quietPauses += marks.filter((m) => m.name === 'bb:barge-stop' && m.t > from).length;
    quietReplies++;
  }
  await browser.close();

  const lines2 = [
    ['speech end → endpoint', rows.map((r) => r.endpointLag)],
    ['endpoint → first audio', rows.map((r) => r.firstAudio)],
    ['endpoint → STT final', rows.map((r) => r.sttFinal)],
    ['STT final → first token', rows.map((r) => r.llmFirst)],
    ['first token → reply audio', rows.map((r) => r.replyAudio)],
    ['speech end → reply audio', rows.map((r) => r.mouthToReply)],
    ['delegation (tier 3)', rows.map((r) => r.delegation)],
    ['barge onset → gain 0', bargeRows.map((r) => r.stop)],
    ['barge onset → confirmed', bargeRows.map((r) => r.confirm)],
  ];
  const fmt = (v) => (Number.isFinite(v) ? String(Math.round(v)).padStart(6) : '     -');
  const report = { origin, rows, bargeRows, errors, quietPauses, quietReplies, falsePauses: rows.reduce((a, r) => a + r.falsePauses, 0), summary: lines2.map(([name, xs]) => ({ name, p50: q(xs, 0.5), p95: q(xs, 0.95), max: Math.max(...xs.filter(Number.isFinite)), n: xs.filter(Number.isFinite).length, of: xs.length })) };
  if (args.json) console.log(JSON.stringify(report, null, 1));
  else {
    console.log('check-browser-voice: latency · ' + origin + ' · ' + turns + ' turns, ' + barges + ' barge-ins');
    for (const r of rows) console.log('  turn ' + JSON.stringify(r.text) + ' → ' + JSON.stringify(r.transcript) + (r.filler ? ' (filler ' + JSON.stringify(r.filler) + ')' : '') + ' · endpoint ' + fmt(r.endpointLag) + ' · audio ' + fmt(r.firstAudio) + ' · stt ' + fmt(r.sttFinal) + ' · tok ' + fmt(r.llmFirst) + ' · reply ' + fmt(r.replyAudio));
    for (const b of bargeRows) console.log('  barge stop ' + fmt(b.stop) + ' ms · confirmed ' + fmt(b.confirm) + ' ms ' + (b.note || ''));
    console.log('\n  budget line                    p50 ms   p95 ms   max ms   n');
    for (const s of report.summary) console.log('  ' + s.name.padEnd(28) + fmt(s.p50) + '   ' + fmt(s.p95) + '   ' + fmt(s.max) + '   ' + s.n + '/' + s.of);
    console.log('  false pauses: ' + report.falsePauses + ' during ' + rows.length + ' replies after a turn, ' + quietPauses + ' during ' + quietReplies + ' quiet replies');
    for (const e of errors) console.log('  page error: ' + e);
  }
  return 0;
}
