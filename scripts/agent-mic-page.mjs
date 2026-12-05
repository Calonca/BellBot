// Open the BellBot page in a headless browser wired to an agent's own virtual microphone and speaker
// (scripts/agent-mic.sh), so an agent can hold a real spoken dialogue with it: say a line, wait for the
// reply audio, speak over it, check what the page heard and did.
//
//   import { openMicPage } from './agent-mic-page.mjs';
//   const bb = await openMicPage({ mic: 'my-agent', port: 8791 });       // runs `agent-mic.sh up my-agent`
//   await bb.say('Help me navigate to the lobby.');                       // real audio into the mic, blocks
//   const r = await bb.waitForReply();                                    // { heard, reply, spoke, ms }
//   const speaking = bb.say('Let us go.', { wait: false });               // speak while BellBot talks (barge-in)
//   await bb.close();                                                     // closes the browser; `down` is yours
//
// How the audio is routed: the browser runs with PULSE_SOURCE=bb_mic_<id>_src and PULSE_SINK=bb_spk_<id>
// (Chromium/Helium honour both), and an init script also pins every audio getUserMedia to the device labelled
// bb_mic_<id>_src by deviceId, refusing it when that device is missing, so a typo can never open the owner's
// real microphone (a missing PULSE_SOURCE falls back to the default source). Playwright's headless --mute-audio
// is dropped so BellBot's voice really plays, into bb_spk_<id> only. The camera is a canvas showing a face
// fixture (Tests/SignedArrivalChecks/Fixtures/subject-b-presenter.jpg), so presence arms the microphone the
// way a guest standing in front of the kiosk does; face: false gives no camera and arms by the bridge instead.
//
// Everything the page traces (POST /api/dev/trace) is collected in bb.events ({ t, name, payload }): stt.result
// (what was heard), concierge.text (the reply), voice.state, voice.bargein, concierge.indoor, ui.presence, ...
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const MIC = join(HERE, 'agent-mic.sh');
const FACE = join(HERE, '..', 'Tests', 'SignedArrivalChecks', 'Fixtures', 'subject-b-presenter.jpg');

export async function loadPlaywright() {
  const m = await import(process.env.PLAYWRIGHT_MODULE || 'playwright').catch(() => null);
  if (!m) throw new Error('Playwright not found; set PLAYWRIGHT_MODULE (e.g. .../node_modules/playwright-core/index.mjs)');
  return m.default || m;
}

export function findBrowser() {
  return [process.env.BELLBOT_BROWSER, '/usr/bin/helium-browser', '/usr/bin/chromium', '/usr/bin/google-chrome',
    '/usr/bin/chromium-browser'].filter(Boolean).find((p) => existsSync(p));
}

// `agent-mic.sh up <id>` and its env, as an object. The id comes back sanitized.
export function micUp(id) {
  const out = execFileSync(MIC, ['up', String(id)], { encoding: 'utf8' });
  const env = {};
  for (const m of out.matchAll(/^export (\w+)='?([^'\n]*)'?$/gm)) env[m[1]] = m[2];
  if (!env.PULSE_SOURCE || !env.PULSE_SINK) throw new Error('agent-mic.sh up printed no channel: ' + out);
  return env;
}

// Play a line into the agent's mic. text → the server's /api/tts (Kokoro en/fr/it/es/pt, Piper de), or { wav }.
export function sayInto(id, what, { lang = 'en', tts } = {}) {
  const a = ['say', String(id)];
  if (what && typeof what === 'object' && what.wav) a.push(what.wav); else a.push('--text', String(what), '--lang', lang);
  // A prepared line ({ wav, text }) plays at once; tts only matters for text.
  if (tts) a.push('--tts', tts);
  return new Promise((resolve, reject) => {
    const p = spawn(MIC, a, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error('agent-mic say failed: ' + err.trim()))));
  });
}

export async function openMicPage({
  mic, port = 8791, origin, path = '/web-app/?tablet=1', face = true, playwright, executablePath,
  viewport = { width: 1180, height: 900 }, verbose = false, lang = 'en', tts,
}) {
  if (!mic) throw new Error('openMicPage: pass { mic: "<agent id>" }');
  const env = micUp(mic);
  const id = env.BB_AGENT_MIC;
  origin = origin || 'http://127.0.0.1:' + port;
  tts = tts || origin + '/api/tts';
  playwright = playwright || await loadPlaywright();
  executablePath = executablePath || findBrowser();
  const browser = await launchWithMic({ playwright, executablePath, env });
  const context = await browser.newContext({ viewport });
  await context.grantPermissions(face ? ['microphone', 'camera'] : ['microphone'], { origin });
  const page = await context.newPage();
  const events = [];
  const t0 = Date.now();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  if (verbose) page.on('console', (m) => console.log('  [page]', m.text()));
  page.on('request', (req) => {
    if (!req.url().includes('/api/dev/trace')) return;
    let body; try { body = JSON.parse(req.postData() || 'null'); } catch (e) { return; }
    const list = Array.isArray(body) ? body : (body && (body.events || body.trace || body.items)) || [];
    for (const e of list) if (e && e.name) events.push({ at: Date.now() - t0, name: e.name, payload: e.payload || {} });
  });
  await pinMic(page, env, { face });
  await page.goto(origin + path, { waitUntil: 'domcontentloaded', timeout: 120000 });
  return micControls({ page, browser, env, events, errors, t0, origin, face, lang, tts });
}

// Headless, no window, the agent's channel as the browser's default devices, sound not muted.
export async function launchWithMic({ playwright, executablePath, env, args = [] }) {
  const browserEnv = { ...process.env, PULSE_SOURCE: env.PULSE_SOURCE, PULSE_SINK: env.PULSE_SINK };
  delete browserEnv.DISPLAY; delete browserEnv.WAYLAND_DISPLAY;           // never a visible window
  return playwright.chromium.launch({
    executablePath, headless: true, env: browserEnv,
    ignoreDefaultArgs: ['--mute-audio'],                                   // BellBot's voice goes to bb_spk_<id>
    args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required',
      '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', ...args],
  });
}

// Every audio getUserMedia gets the agent's source by deviceId (or fails); video gets the face fixture.
export async function pinMic(page, env, { face = true } = {}) {
  const faceUrl = face && existsSync(FACE) ? 'data:image/jpeg;base64,' + readFileSync(FACE).toString('base64') : null;
  await page.addInitScript(([label, faceUrl]) => {
    const md = navigator.mediaDevices;
    const real = md.getUserMedia.bind(md);
    let cam = null;
    const camera = () => {
      if (cam) return cam;
      const c = document.createElement('canvas'); c.width = 640; c.height = 480;
      const g = c.getContext('2d'); const img = new Image(); img.src = faceUrl;
      const draw = () => { g.fillStyle = '#777'; g.fillRect(0, 0, 640, 480); if (img.complete) g.drawImage(img, 120, 40, 400, 400); };
      setInterval(draw, 100); draw();
      return (cam = c.captureStream(10));
    };
    md.getUserMedia = async (c) => {
      if (c && c.video && !c.audio) {
        if (!faceUrl) throw Object.assign(new Error('no camera'), { name: 'NotFoundError' });
        return new MediaStream(camera().getVideoTracks().map((t) => t.clone()));
      }
      if (c && c.audio) {
        // Pin the agent's own channel; without it, refuse rather than fall back to a real microphone.
        const devs = await md.enumerateDevices();
        const dev = devs.find((d) => d.kind === 'audioinput' && d.label === label);
        if (!dev) throw Object.assign(new Error('agent mic ' + label + ' not found'), { name: 'NotFoundError' });
        const audio = Object.assign({}, typeof c.audio === 'object' ? c.audio : {}, { deviceId: { exact: dev.deviceId } });
        return real(Object.assign({}, c, { audio }));
      }
      return real(c);
    };
  }, [env.PULSE_SOURCE, faceUrl]);
}

function micControls({ page, browser, env, events, errors, t0, origin, face, lang, tts }) {
  const id = env.BB_AGENT_MIC;
  let scratch = null, lines = 0;

  const since = (mark) => events.filter((e) => e.at >= mark);
  const state = () => { const s = events.filter((e) => e.name === 'voice.state'); return s.length ? s[s.length - 1].payload.state : null; };
  const waitUntil = async (test, ms) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { const v = test(); if (v) return v; await page.waitForTimeout(100); }
    return null;
  };

  const bb = {
    id, env, browser, page, events, errors, origin,
    now: () => Date.now() - t0,
    state,
    // Presence (the face fixture) or the bridge: wait until the microphone records.
    async armed(ms = 30000) {
      const ok = await waitUntil(() => ['recording', 'standby'].includes(state()), face ? ms : 2000);
      if (ok) return true;
      await page.evaluate(() => window.bellbotNative && window.bellbotNative.call('voice.start', {}).catch(() => {}));
      return Boolean(await waitUntil(() => ['recording', 'standby'].includes(state()), ms));
    },
    // Real audio into this agent's microphone. Resolves when the line has been played (wait: false returns
    // the promise at once, to speak over BellBot). Returns the time the line started, on bb.now()'s clock.
    say(text, opts = {}) {
      const at = Date.now() - t0;
      return sayInto(id, text, { lang: opts.lang || lang, tts: opts.tts || tts }).then(() => at);
    },
    // Render a line once (the server's /api/tts), so a later say({ wav }) starts within milliseconds:
    // a barge-in has to land while BellBot is still speaking.
    async prepare(text, opts = {}) {
      scratch = scratch || mkdtempSync(join(process.env.TMPDIR && process.env.TMPDIR !== '/tmp' ? process.env.TMPDIR : '/data/tmp', 'bb-mic-'));
      const r = await fetch(opts.tts || tts, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, lang: opts.lang || lang }) });
      if (!r.ok) throw new Error('prepare: /api/tts HTTP ' + r.status);
      const file = join(scratch, 'line-' + (++lines) + '.wav');
      writeFileSync(file, Buffer.from(await r.arrayBuffer()));
      return { wav: file, text };
    },
    // What the page heard since `mark` (final STT texts), the reply text, and whether BellBot spoke.
    turnsSince(mark = 0) {
      const ev = since(mark);
      return {
        heard: ev.filter((e) => e.name === 'stt.result' && !e.payload.partial && e.payload.text).map((e) => e.payload.text),
        reply: ev.filter((e) => e.name === 'concierge.text').map((e) => e.payload.text),
        spoke: ev.some((e) => e.name === 'voice.state' && e.payload.state === 'speaking'),
        bargeins: ev.filter((e) => e.name === 'voice.bargein' || e.name === 'bargein.confirmed').map((e) => e.payload),
        states: ev.filter((e) => e.name === 'voice.state').map((e) => e.payload.state),
      };
    },
    // Wait for BellBot to start speaking after `mark` and (unless untilDone: false) finish.
    async waitForReply({ mark, ms = 60000, untilDone = true } = {}) {
      mark = mark ?? (Date.now() - t0);
      const started = await waitUntil(() => since(mark).find((e) => e.name === 'voice.state' && e.payload.state === 'speaking'), ms);
      if (started && untilDone) {
        await waitUntil(() => state() !== 'speaking' && state() !== 'preparingSpeech' && (Date.now() - t0) - events[events.length - 1].at > 600, ms);
      }
      return { ...bb.turnsSince(mark), started: started ? started.at : null };
    },
    screen: () => page.evaluate(() => document.body.innerText),
    async close() { await browser.close().catch(() => {}); if (scratch) rmSync(scratch, { recursive: true, force: true }); },
  };
  return bb;
}
