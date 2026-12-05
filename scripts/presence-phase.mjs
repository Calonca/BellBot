// --phase presence: people coming and going in front of the kiosk camera, with no click anywhere.
// The face model is replaced by a scripted scene (window.__scene): each face has a person id and whether it is
// turned to the screen; the page's own face.recognize loop, presence and greeting logic run unchanged. Alex Morgan
// (ML-2048) is enrolled with a scripted embedding, so a known guest is recognised the same way a real match is.
// Steps (each checks the BellBot lines spoken during it):
//   a-arrives      an unfamiliar person A turns to the screen: greeted exactly once, the microphone opens
//   a-stays        A stays 15 s: no second greeting
//   a-leaves       nobody for 12 s: the microphone closes (voice idle) and the visit ends
//   b-arrives      another unfamiliar person B: greeted exactly once
//   a-joins        A joins B: at most one more line, never the same greeting repeated
//   both-leave     nobody for 12 s: the microphone closes
//   alex-and-a     Alex (known) and A arrive together: one greeting, by name
//   all-leave      nobody for 12 s: the microphone closes
// --cases 2d,3d (default 2d,3d), --shots <dir> keeps a screenshot per step.
const KNOWN = 'ML-2048';
const GREETING = /^(Hello|Hi |Welcome|Oh, )/;

async function runCase({ playwright, executablePath, origin, args, name }) {
  const browser = await playwright.chromium.launch({ executablePath, headless: true, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required',
    '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const context = await browser.newContext({ viewport: { width: 1305, height: 1022 } });
  await context.grantPermissions(['microphone', 'camera'], { origin });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  let clicks = 0;
  await page.exposeFunction('__click', () => { clicks++; });
  await page.addInitScript((known) => {
    document.addEventListener('click', (e) => { if (e.isTrusted) window.__click(); }, true);
    // Alex is enrolled in this browser with a scripted embedding (the face model below returns the same vector).
    localStorage.setItem('bellbot-dev.records', JSON.stringify({ [known]: { expiresAt: Date.now() + 864e5, embedding: [1, 0, 0, 0] } }));
    window.__scene = { faces: [] };
    const EMB = { alex: [1, 0, 0, 0], A: [0, 1, 0, 0], B: [0, 0, 1, 0] };
    const fake = {
      load: async () => true,
      detectAll: async () => (window.__looks = (window.__looks || 0) + 1, window.__scene.faces).map((f, i) => ({ who: f.who, box: [80 + i * 220, 100, 200, 220],
        kps: f.facing === false ? [[130 + i * 220, 170], [230 + i * 220, 170], [250 + i * 220, 220]] : [[130 + i * 220, 170], [230 + i * 220, 170], [180 + i * 220, 220]] })),
      detect: async () => (await fake.detectAll())[0] || null,
      embed: async (_video, face) => EMB[face.who] || [0, 0, 0, 1],
      cosine: (a, b) => a.reduce((s, v, i) => s + v * b[i], 0),
    };
    Object.defineProperty(window, 'bellbotFace', { get: () => fake, set: () => {}, configurable: false });
    window.__ev = [];
    const t0 = performance.now();
    const keep = /^(call\.voice\.(speak|start|stop)|tts\.start|session\.opened|ui\.presence|call\.session\.|call\.face\.openRecognized|call\.conversation\.end|voice\.state|ui\.route)$/;
    const hook = () => {
      if (!window.bellbotTraceSubscribe) return setTimeout(hook, 50);
      window.bellbotTraceSubscribe((n, p) => { if (keep.test(n)) window.__ev.push({ t: Math.round(performance.now() - t0), name: n, p }); });
    };
    hook();
    // A quiet microphone: low noise, no speech, so no turn starts by itself.
    let mic = null;
    const realGum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (c) => {
      if (!c || !c.audio) return realGum(c);
      if (!mic) {
        const ctx = new AudioContext({ sampleRate: 48000 });
        const dest = ctx.createMediaStreamDestination();
        const noise = ctx.createBuffer(1, 48000, 48000), d = noise.getChannelData(0);
        for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * 0.0008;
        const n = ctx.createBufferSource(); n.buffer = noise; n.loop = true; n.connect(dest); n.start();
        mic = { ctx, dest };
      }
      await mic.ctx.resume();
      return new MediaStream(mic.dest.stream.getAudioTracks().map((t) => t.clone()));
    };
  }, KNOWN);
  const url = origin + '/web-app/' + (name === '2d' ? '?view=2d' : '');
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 120000 });
  // The first person arrives once the page's camera loop is looking (a slow start is not an arrival to judge).
  for (let i = 0; i < 120 && !((await page.evaluate(() => window.__looks || 0).catch(() => 0)) >= 3); i++) await page.waitForTimeout(250);
  await page.waitForTimeout(1000);
  const scene = (faces) => page.evaluate((f) => { window.__scene.faces = f; }, faces);
  const evs = () => page.evaluate(() => window.__ev.slice()).catch(() => []);
  const now = () => page.evaluate(() => performance.now()).catch(() => 0);
  const state = () => page.evaluate(() => window.bellbotNative.call('voice.status', {}).then((s) => s.state).catch(() => '?')).catch(() => 'nav');
  const shot = (n) => args.shots && args.shots !== true ? page.screenshot({ path: `${args.shots}/presence-${name}-${n}.png` }).catch(() => {}) : null;
  // A BellBot line: what the page asked to be spoken (voice.speak) or played (tts.start). The voice synthesises
  // a line sentence by sentence, so a sentence of a line counted in the last 5 s is that line, not a new one.
  const spoken = (all, from, to) => {
    const out = [];
    for (const e of all) {
      if (e.t < from || e.t >= to) continue;
      const text = e.name === 'call.voice.speak' || e.name === 'tts.start' ? String(e.p?.text || '') : '';
      if (!text) continue;
      const same = out.find((o) => e.t - o.t < 5000 && (o.text.includes(text) || text.includes(o.text)));
      if (same) { if (text.length > same.text.length) same.text = text; continue; }
      out.push({ t: e.t, text });
    }
    return out;
  };
  const steps = [];
  let last = 0;
  // Windows are contiguous: a line said while the previous step was being read and photographed counts here.
  const step = async (id, faces, ms, check) => {
    await scene(faces);
    const from = last || await now();
    await page.waitForTimeout(ms);
    const to = last = await now();
    const lines = spoken(await evs(), from, to);
    const greetings = lines.filter((l) => GREETING.test(l.text));
    const voice = await state();
    const screen = await page.evaluate(() => document.querySelector('[data-screen]')?.dataset.screen || null).catch(() => null);
    const r = { id, greetings: greetings.map((g) => g.text), voice, screen, after: greetings.map((g) => Math.round(g.t - from)),
      said: lines.map((l) => `${Math.round(l.t - from)}:${l.text.slice(0, 40)}`) };
    r.ok = check(r);
    steps.push(r);
    await shot(`${steps.length}-${id}`);
  };
  const A = { who: 'A' }, B = { who: 'B' }, ALEX = { who: 'alex' };
  // The microphone is open: listening, or BellBot greeting over it (full duplex keeps it open while it speaks).
  const listening = (v) => !['idle', '?', 'nav'].includes(v);
  await step('a-arrives', [A], 6000, (r) => r.greetings.length === 1 && listening(r.voice));
  await step('a-stays', [A], 15000, (r) => r.greetings.length === 0);
  await step('a-leaves', [], 12000, (r) => r.greetings.length === 0 && r.voice === 'idle');
  await step('b-arrives', [B], 6000, (r) => r.greetings.length === 1 && listening(r.voice));
  await step('a-joins', [B, A], 8000, (r) => r.greetings.length <= 1 && !steps[3].greetings.some((g) => r.greetings.includes(g)));
  await step('both-leave', [], 12000, (r) => r.voice === 'idle');
  await step('alex-and-a', [ALEX, A], 8000, (r) => r.greetings.length === 1 && /Alex/.test(r.greetings[0] || ''));
  await step('all-leave', [], 12000, (r) => r.voice === 'idle');
  const all = await evs();
  const result = { case: name, steps, clicks, errors, ok: steps.every((s) => s.ok) && !clicks && !errors.length,
    trace: all.filter((e) => /session\.opened|ui\.presence|call\.session|openRecognized|conversation\.end/.test(e.name)).map((e) => `${(e.t / 1000).toFixed(1)} ${e.name}`) };
  await browser.close();
  return result;
}

export async function runPresence({ playwright, executablePath, origin, args }) {
  const cases = String(args.cases && args.cases !== true ? args.cases : '2d,3d').split(',');
  let failed = 0;
  const rows = [];
  for (const name of cases) {
    const r = await runCase({ playwright, executablePath, origin, args, name });
    rows.push(r);
    if (!r.ok) failed++;
    if (!args.json) {
      console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${name} clicks=${r.clicks}${r.errors.length ? ' errors ' + r.errors.join(' | ') : ''}`);
      for (const s of r.steps) console.log(`  ${s.ok ? 'ok  ' : 'FAIL'} ${s.id.padEnd(11)} voice=${s.voice} greetings=${JSON.stringify(s.greetings)}${s.after.length ? ' after ' + s.after.join(',') + ' ms' : ''}`);
      if (args.trace) { console.log('  trace ' + r.trace.join(' · ')); for (const s of r.steps) if (s.said.length) console.log(`  said ${s.id}: ${s.said.join(' | ')}`); }
    }
  }
  if (args.json) console.log(JSON.stringify(rows, null, 1));
  console.log(failed ? `${failed} of ${rows.length} presence walks failed` : `all ${rows.length} presence walks ok`);
  return failed ? 1 : 0;
}
