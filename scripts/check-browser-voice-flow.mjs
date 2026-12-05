#!/usr/bin/env node
// Drive one guest turn in a real Chromium with the debug panel's Flow tab open, and keep a screenshot.
//
//   BELLBOT_BROWSER=/usr/bin/helium-browser PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs \
//     node scripts/check-browser-voice-flow.mjs --port 8817 --wav question.wav --out /data/tmp/shot
//
// Needs the same dev server and fixture as check-browser-voice.mjs (its --phase e2e).
import { existsSync } from 'node:fs';
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]);
  return acc;
}, []));
const port = String(args.port || '8817');
const wav = String(args.wav || '');
const out = String(args.out || '.');
if (!existsSync(wav)) { console.error('pass --wav <mono 16 kHz wav>'); process.exit(2); }
const browsers = [process.env.BELLBOT_BROWSER, '/usr/bin/helium-browser', '/usr/bin/chromium', '/usr/bin/google-chrome'].filter(Boolean);
const executablePath = browsers.find((p) => existsSync(p));
if (!executablePath) { console.error('no browser; set BELLBOT_BROWSER'); process.exit(2); }
const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright').then((m) => m.default || m);
const origin = 'http://127.0.0.1:' + port;
const browser = await playwright.chromium.launch({ executablePath, headless: true, args: [
  '--no-sandbox', '--use-fake-device-for-media-stream', '--use-file-for-fake-audio-capture=' + wav] });
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await context.grantPermissions(['microphone'], { origin });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.addInitScript(() => {
  window.__seen = [];
  const hook = () => {
    if (typeof window.bellbotTraceSubscribe !== 'function' || window.__traceHooked) return;
    window.__traceHooked = true;
    window.bellbotTraceSubscribe((name, payload, at) => window.__seen.push({ name, at, payload }));
  };
  hook();
  setInterval(hook, 50);
});
await page.goto(origin + '/web-app/?tablet=1&view=2d', { waitUntil: 'load' });
await page.waitForTimeout(2000);
// The debug panel is off by default in a desktop browser; the operator opens it and its Flow tab.
await page.evaluate(() => {
  const panel = document.getElementById('cameraDebug');
  panel.hidden = false;
  panel.open = true;
  const flow = panel.querySelector('[data-debug-tab="flow"]');
  if (flow) flow.click();
});
await page.waitForTimeout(300);
await page.evaluate(() => {
  const sample = document.querySelector('#chatAsAlexMorgan');
  if (sample) return sample.click();
  return window.bellbotNative.call('session.openSample', {}).catch(() => {});
});
const waitFor = async (test, seconds) => {
  for (let i = 0; i < seconds * 2; i++) { if (await test()) return true; await page.waitForTimeout(500); }
  return false;
};
await waitFor(() => page.evaluate(() => Boolean(document.querySelector('.chat-ui') || document.querySelector('#guestState'))), 10);
await page.evaluate(async () => {
  const at = document.getElementById('app') || document.body;
  at.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
  if (document.body) document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
  await window.bellbotNative.call('voice.start', {}).catch(() => {});
});
// A whole turn: endpoint, transcript, decision, the live line and the job, the speech, the speaker.
const done = await waitFor(() => page.evaluate(() => (window.__seen || []).some((e) => e.name === 'audio.end') &&
  (window.__seen || []).some((e) => e.name === 'audio.play')), 120);
// A delegated turn keeps working after the first line is spoken: wait for the job's answer too.
const jobDone = await waitFor(() => page.evaluate(() => (window.__seen || []).some((e) =>
  (e.name === 'concierge.job' && e.payload && e.payload.status === 'done') ||
  (e.name === 'concierge.next' && e.payload && e.payload.final))), 90);
if (jobDone) await page.waitForTimeout(900);
const flow = await page.evaluate(() => ({
  events: (window.__seen || []).map((e) => e.name + (typeof e.payload?.ms === 'number' ? '(' + e.payload.ms + 'ms)' : '')),
  nodes: [...document.querySelectorAll('.vf-node')].map((n) => [n.dataset.node, n.dataset.state, n.querySelector('.vf-ms').textContent, n.querySelector('.vf-line').textContent]),
  edges: [...document.querySelectorAll('.vf-edge')].map((e) => [e.dataset.edge, e.getAttribute('data-on') || '-', e.querySelector('s').textContent]),
  turns: [...document.querySelectorAll('.vf-turn')].map((r) => r.textContent),
}));
// --tap <selector>: leave the explanation box open on that step, as a tap on the iPad would.
if (args.tap) await page.evaluate((sel) => {
  const el = document.querySelector(sel);
  if (el) { el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true })); el.click(); }
}, String(args.tap));
const panel = await page.$('#cameraDebug');
await panel.screenshot({ path: out + '/voice-flow.png' });
await page.screenshot({ path: out + '/voice-flow-page.png' });
const report = { port, done, errors, flow, shots: [out + '/voice-flow.png', out + '/voice-flow-page.png'] };
console.log(JSON.stringify(report, null, 2));
await browser.close();
process.exit(done && !errors.length ? 0 : 1);
