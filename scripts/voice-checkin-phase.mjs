// --phase checkin: walk the ML-2048 voice check-in with zero clicks, through the fake microphone.
// Guest lines are rendered by the server's Kokoro and played into the page's microphone: the intent, the booking
// code spoken as letters and digits, and "yes, that's me". The ID and face steps run by themselves (the browser's
// simulated camera). Cases (--cases, default 3d,2d,guest):
//   3d     the default URL (the 3D lobby), a visitor
//   2d     ?view=2d, a visitor
//   guest  a recognised guest's chat is open (Alex Morgan) when the guest asks to check in
// A case passes when the page enters the check-in, finds the booking, opens the ID camera, reaches the face step
// and issues the key, with no trusted click and no /api/dev/answer call after the check-in started (every step is
// a page rule). --viewport WxH (default 1305x1022). --shots <dir> keeps a screenshot per step. --intent overrides the first line.
// --lang it|de|fr: the same walk in that language (synthesised guest lines; the booking found by name in Italian).
const LANG_LINES = {
  en: ['I would like to check in.', 'M L two zero four eight.', "Yes, that's me."],
  it: ['Vorrei fare il check-in.', 'Mi chiamo Alex Morgan.', 'Sì, sono io.'],
  de: ['Ich möchte einchecken.', 'M L zwei null vier acht.', 'Ja, das bin ich.'],
  fr: ["Je voudrais faire l'enregistrement.", 'M L deux zéro quatre huit.', "Oui, c'est moi."],
};
const LINES = (intent, lang = 'en') => { const l = [...(LANG_LINES[lang] || LANG_LINES.en)]; if (intent) l[0] = intent; return l; };

async function runCase({ playwright, executablePath, origin, args, name, wavs, lines }) {
  const browser = await playwright.chromium.launch({ executablePath, headless: true, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required',
    '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const [vw, vh] = String(args.viewport && args.viewport !== true ? args.viewport : '1305x1022').split('x').map(Number);
  const context = await browser.newContext({ viewport: { width: vw || 1305, height: vh || 1022 } });
  await context.grantPermissions(['microphone', 'camera'], { origin });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  let clicks = 0;
  await page.exposeFunction('__click', () => { clicks++; });
  // --frames <dir>: every camera director transition (ui.director) is filmed, 8 frames over ~1.2 s.
  const director = [];
  let filming = Promise.resolve();
  await page.exposeFunction('__director', (p) => {
    const n = director.push(p);
    if (!args.frames || args.frames === true) return;
    filming = filming.then(async () => {
      for (let i = 0; i < 8; i++) {
        await page.screenshot({ path: `${args.frames}/${name}-${vw}x${vh}-t${String(n).padStart(2, '0')}-${p.to}-${p.why.replace(/[^a-z0-9]+/gi, '_')}-f${i}.png` }).catch(() => {});
        await page.waitForTimeout(110);
      }
    });
  });
  await page.addInitScript(() => {
    document.addEventListener('click', (e) => { if (e.isTrusted) window.__click(); }, true);
    window.__ev = [];
    const t0 = performance.now();
    const keep = /^(checkin\.|ui\.route|tts\.start|stt\.result|concierge\.checkin)/;
    const hook = () => {
      if (!window.bellbotTraceSubscribe) return setTimeout(hook, 50);
      window.bellbotTraceSubscribe((n, p) => {
        if (n === 'ui.director') window.__director({ t: Math.round(performance.now() - t0), ...p }); if (keep.test(n) && !(n === 'stt.result' && p.partial)) window.__ev.push({ t: Math.round(performance.now() - t0), name: n, p }); });
    };
    hook();
    const fetch0 = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = String(typeof input === 'string' ? input : input.url);
      if (url.includes('/api/dev/answer')) window.__ev.push({ t: Math.round(performance.now() - t0), name: 'answer', p: {} });
      return fetch0(input, init);
    };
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
      async load(n, b64) { const m = micCtx(); m.clips[n] = await m.ctx.decodeAudioData(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)).buffer); },
      has(n) { return !!(mic && mic.clips[n]); },
      say(n) { const m = micCtx(); const s = m.ctx.createBufferSource(); s.buffer = m.clips[n]; s.connect(m.dest); realStart.call(s, 0); return s.buffer.duration * 1000; },
    };
    const realGum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (c) => {
      if (!c || !c.audio) return realGum(c);
      const m = micCtx(); await m.ctx.resume();
      if (!m.started) { m.started = true; realStart.call(m.noise, 0); }
      return new MediaStream(m.dest.stream.getAudioTracks().map((t) => t.clone()));
    };
  });
  const url = origin + '/web-app/' + (name === '2d' ? '?view=2d' : '');
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(6000);
  const ensure = async () => { for (const l of lines) if (!(await page.evaluate((n) => window.__mic.has(n), l).catch(() => false))) await page.evaluate(([n, b]) => window.__mic.load(n, b), [l, wavs[l]]); };
  // The browser wants a gesture before the microphone opens: a synthetic pointerdown, not a click.
  const arm = () => page.evaluate(() => (document.getElementById('app') || document.body).dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))).catch(() => {});
  const state = () => page.evaluate(() => window.bellbotNative.call('voice.status', {}).then((s) => s.state).catch(() => '?')).catch(() => 'nav');
  const waitFor = async (ok, ms) => { const t = Date.now(); while (Date.now() - t < ms) { if (await ok()) return true; await page.waitForTimeout(150); } return false; };
  const evs = () => page.evaluate(() => window.__ev.slice()).catch(() => []);
  const has = async (f) => (await evs()).some(f);
  const shot = (n) => args.shots ? page.screenshot({ path: `${args.shots}/checkin-${name}-${n}.png` }).catch(() => {}) : null;
  await ensure();
  if (name === 'guest') {
    await page.evaluate(() => window.bellbotNative.call('session.openSample', {}).catch(() => {}));
    await page.waitForTimeout(2000);
  }
  await arm();
  if (name === 'guest') await page.evaluate(() => window.bellbotNative.call('voice.start', {}).catch(() => {}));
  await waitFor(async () => ['recording', 'standby'].includes(await state()), 40000);
  await page.waitForTimeout(4000);
  await shot('0-start');
  const say = async (l) => {
    await waitFor(async () => (await state()) === 'standby', 30000);
    await page.waitForTimeout(600);
    await ensure();
    if ((await state()) === 'idle') { await arm(); await page.waitForTimeout(1500); }
    await page.evaluate((n) => window.__mic.say(n), l);
  };
  const r = { case: name, entered: false, found: false, id: false, face: false, done: false };
  await say(lines[0]);
  r.entered = await waitFor(() => has((e) => e.name === 'checkin.enter'), 20000);
  await page.waitForTimeout(1500); await shot('1-booking');
  if (r.entered) {
    await say(lines[1]);
    r.found = await waitFor(() => has((e) => e.name === 'checkin.step' && e.p.key === 'stay'), 30000);
    await page.waitForTimeout(800); await shot('2-stay');
  }
  if (r.found) {
    await say(lines[2]);
    r.id = await waitFor(() => has((e) => e.name === 'checkin.step' && e.p.step === 3), 20000);
    await page.waitForTimeout(1200); await shot('3-id');
    r.face = await waitFor(() => has((e) => e.name === 'checkin.step' && e.p.step === 4), 30000);
    await page.waitForTimeout(1500); await shot('4-face');
    r.done = await waitFor(() => has((e) => e.name === 'checkin.done' || (e.name === 'tts.start' && /room key|printed/i.test(e.p.text || ''))), 40000);
    await page.waitForTimeout(2500); await shot('5-done');
    if (args.frames) { await page.waitForTimeout(+args.after || 30000); await shot('6-after'); }
  }
  await filming;
  r.director = director.map((d) => `${d.from}>${d.to}(${d.why})@${(d.t / 1000).toFixed(1)}`);
  const all = await evs();
  const enterAt = all.find((e) => e.name === 'checkin.enter')?.t ?? Infinity;
  const doneAt = all.find((e) => e.name === 'checkin.done')?.t ?? Infinity;
  r.cloudDuringSteps = all.filter((e) => e.name === 'answer' && e.t > enterAt + 500 && e.t < doneAt).length;
  r.clicks = clicks;
  r.errors = errors;
  r.view = await page.evaluate(() => document.querySelector('.view-toggle .on')?.dataset.view).catch(() => null);
  r.heard = all.filter((e) => e.name === 'stt.result').map((e) => e.p.text);
  r.steps = all.filter((e) => e.name === 'checkin.step').map((e) => `${e.p.step}:${e.p.key}@${(e.t / 1000).toFixed(1)}`);
  r.lang = await page.evaluate(() => window.__ev.find((e) => e.name === 'checkin.enter')?.p.lang).catch(() => null);
  r.ok = r.entered && r.found && r.id && r.face && r.done && !clicks && !r.cloudDuringSteps && !errors.length;
  await browser.close();
  return r;
}

export async function runCheckin({ playwright, executablePath, origin, args }) {
  const lang = String(args.lang && args.lang !== true ? args.lang : 'en');
  if (args.line2 && args.line2 !== true) LANG_LINES[lang][1] = String(args.line2);
  const lines = LINES(args.intent && args.intent !== true ? String(args.intent) : '', lang);
  const wavs = {};
  for (const l of lines) {
    const res = await fetch(origin + '/api/tts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: l, lang }) });
    if (!res.ok) { console.error('checkin: /api/tts failed for "' + l + '"'); return 2; }
    wavs[l] = Buffer.from(await res.arrayBuffer()).toString('base64');
  }
  const cases = String(args.cases && args.cases !== true ? args.cases : '3d,2d,guest').split(',');
  let failed = 0;
  const rows = [];
  for (const name of cases) {
    const r = await runCase({ playwright, executablePath, origin, args, name, wavs, lines });
    rows.push(r);
    if (!r.ok) failed++;
    if (!args.json) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${name.padEnd(5)} view=${r.view} lang=${r.lang} entered=${r.entered} found=${r.found} id=${r.id} face=${r.face} done=${r.done} clicks=${r.clicks} cloud=${r.cloudDuringSteps} | steps ${r.steps.join(' ')} | heard ${JSON.stringify(r.heard)}${r.director.length ? ' | director ' + r.director.join(' ') : ''}${r.errors.length ? ' | errors ' + r.errors.join(' | ') : ''}`);
  }
  if (args.json) console.log(JSON.stringify(rows, null, 1));
  console.log(failed ? `${failed} of ${rows.length} check-in walks failed` : `all ${rows.length} check-in walks ok`);
  return failed ? 1 : 0;
}
