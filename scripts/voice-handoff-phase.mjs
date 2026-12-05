// The handoff phase of check-browser-voice.mjs (--phase handoff): the live model's acknowledgement, the
// job's waiting lines and its answer through the page's one speech queue, in a real Chromium with a
// Web Audio microphone the harness plays Kokoro-rendered guest lines into.
//
//   node scripts/check-browser-voice.mjs --port 8802 --phase handoff [--only plan|smalltalk|um]
//
// Scenarios: plan (a planning question that delegates), smalltalk (a small-talk question while the job
// runs: answered, the job's answer still spoken afterwards), um ("And um" while the job runs: the answer
// is not lost). Each prints a timeline of what BellBot said and when, from the page's own trace.
const PLAN = 'Can you plan us a relaxed evening in Basel with dinner and a nice view?';
const PLAN2 = 'What could we do tomorrow afternoon in Basel with two kids?';
const PLAN3 = 'Where should we go for a romantic dinner tonight, and what is nice to see on the way?';
const SMALL = 'By the way, what time is breakfast?';
const UM = 'And um';

export async function runHandoff({ playwright, executablePath, origin, args }) {
  const browser = await playwright.chromium.launch({ executablePath, headless: true, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
  const lines = [PLAN, PLAN2, PLAN3, SMALL, UM];
  const wavs = {};
  for (const text of lines) {
    const r = await fetch(origin + '/api/tts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, lang: 'en' }) });
    if (!r.ok) { console.error('handoff: /api/tts failed: HTTP ' + r.status); await browser.close(); return 2; }
    wavs[text] = Buffer.from(await r.arrayBuffer()).toString('base64');
  }
  const scenarios = [
    { name: 'plan', steps: [[PLAN, 0]] },
    // The second line goes in once the acknowledgement has been said and the job is running.
    { name: 'smalltalk', steps: [[PLAN2, 0], [SMALL, 'after-job']] },
    { name: 'um', steps: [[PLAN3, 0], [UM, 'after-ack']] },
  ].filter((s) => !args.only || String(args.only).split(',').includes(s.name));
  let failed = 0;
  for (const sc of scenarios) {
    const context = await browser.newContext({ viewport: { width: 1180, height: 900 } });
    await context.grantPermissions(['microphone'], { origin });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
    await page.addInitScript(() => {
      const tl = [];
      window.__tl = tl;
      let mic = null;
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
      const realStart = AudioBufferSourceNode.prototype.start;
      window.__mic = {
        async load(name, b64) { const m = micCtx(); const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)); m.clips[name] = await m.ctx.decodeAudioData(bytes.buffer); },
        say(name) {
          const m = micCtx(); const src = m.ctx.createBufferSource(); src.buffer = m.clips[name]; src.connect(m.dest);
          const onset = performance.now(); realStart.call(src, 0);
          tl.push({ t: onset, name: 'guest.say', d: { text: name } });
          tl.push({ t: onset + src.buffer.duration * 1000, name: 'guest.end', d: { text: name } });
          return onset + src.buffer.duration * 1000;
        },
      };
      const realGum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async (c) => {
        if (!c || !c.audio) return realGum(c);
        const m = micCtx(); await m.ctx.resume();
        if (!m.started) { m.started = true; realStart.call(m.noise, 0); }
        return new MediaStream(m.dest.stream.getAudioTracks().map((t) => t.clone()));
      };
      const hook = () => {
        if (!window.bellbotTraceSubscribe || window.__tlHooked) return;
        window.__tlHooked = true;
        window.bellbotTraceSubscribe((name, payload) => {
          const p = (typeof name === 'object' && name) ? name : { name, payload };
          tl.push({ t: performance.now(), name: p.name, d: p.payload });
        });
      };
      hook(); setInterval(hook, 50);
    });
    await page.goto(origin + '/web-app/?tablet=1&view=2d&debug=1', { waitUntil: 'load' });
    await page.waitForTimeout(1500);
    for (const text of lines) await page.evaluate(([n, b]) => window.__mic.load(n, b), [text, wavs[text]]);
    await page.evaluate(() => { const s = document.querySelector('#chatAsAlexMorgan'); if (s) return s.click(); return window.bellbotNative.call('session.openSample', {}).catch(() => {}); });
    await page.waitForTimeout(1500);
    await page.evaluate(async () => { (document.getElementById('app') || document.body).dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); await window.bellbotNative.call('voice.start', {}).catch(() => {}); });
    const state = () => page.evaluate(() => window.bellbotNative.call('voice.status', {}).then((s) => s.state).catch(() => '?'));
    const waitState = async (ok, ms) => { const t = Date.now(); while (Date.now() - t < ms) { if (ok(await state())) return true; await page.waitForTimeout(100); } return false; };
    await waitState((s) => s === 'standby', 10000);
    await page.waitForTimeout(Number(args.warm || 3000));
    const tl = () => page.evaluate(() => window.__tl.slice());
    for (const [text, when] of sc.steps) {
      if (when === 'after-job') {
        // the job is running: the guest asks something else 1.2 s after it started (over the acknowledgement)
        const t = Date.now();
        while (Date.now() - t < 20000) {
          const ev = await tl();
          if (ev.some((e) => e.name === 'concierge.job')) break;
          await page.waitForTimeout(50);
        }
        await page.waitForTimeout(1200);
      } else if (when === 'after-ack') {
        // the acknowledgement played and ended, and the job has not been spoken yet
        const t = Date.now();
        while (Date.now() - t < 20000) {
          const ev = await tl();
          if (ev.some((e) => e.name === 'audio.end') && (await state()) === 'standby') break;
          await page.waitForTimeout(100);
        }
        await page.waitForTimeout(300);
      } else await waitState((s) => s === 'standby', 30000);
      await page.evaluate((n) => window.__mic.say(n), text);
    }
    // Done when the job's answer was spoken to the end, or 60 s.
    const t0 = Date.now();
    while (Date.now() - t0 < 60000) {
      const ev = await tl();
      if (ev.some((e) => e.name === 'speech.answer.spoken') && (await state()) === 'standby') break;
      await page.waitForTimeout(250);
    }
    const ev = (await tl()).sort((a, b) => a.t - b.t);
    const first = ev.find((e) => e.name === 'guest.say');
    const base = first ? first.t : 0;
    const keep = /^(guest\.|voice\.endpoint|stt\.result$|tts\.start|audio\.play|audio\.end|speech\.|concierge\.job|concierge\.ignored|reply\.truncated|voice\.bargein)/;
    console.log('\n=== ' + sc.name + ' ===');
    for (const e of ev) {
      if (!keep.test(e.name)) continue;
      if (e.name === 'stt.result' && e.d && e.d.partial) continue;
      const d = e.d ? JSON.stringify(e.d).slice(0, 220) : '';
      console.log(String(Math.round(e.t - base)).padStart(7) + ' ms  ' + e.name.padEnd(22) + d);
    }
    const spoken = ev.some((e) => e.name === 'speech.answer.spoken');
    const ends = ev.filter((e) => e.name === 'guest.end');
    const firstEnd = ends[0] ? ends[0].t : base;
    const firstAudio = ev.find((e) => e.name === 'audio.play' && e.t > firstEnd);
    const ready = ev.find((e) => e.name === 'speech.ready');
    const play = ev.find((e) => e.name === 'speech.play' && e.d && e.d.kind === 'answer');
    console.log('  summary: ack first audio ' + (firstAudio ? Math.round(firstAudio.t - firstEnd) : '-') + ' ms after the guest stopped; job done ' +
      (ready ? Math.round(ready.t - firstEnd) : '-') + ' ms; answer started ' + (play ? Math.round(play.t - firstEnd) : '-') + ' ms; answer spoken to the end: ' + spoken);
    if (errors.length) console.log('  errors: ' + errors.join(' | '));
    if (!spoken) failed += 1;
    await context.close();
  }
  await browser.close();
  return failed ? 1 : 0;
}
