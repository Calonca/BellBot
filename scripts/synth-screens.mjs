#!/usr/bin/env node
// Photograph the ready lobby at the two kiosk sizes, windowless only: headless Chromium, spawned
// with no DISPLAY and no WAYLAND_DISPLAY in its environment, so it can never pop a visible window.
//
//   node scripts/synth-screens.mjs --url http://localhost:8791/web-app/?view=2d --out shots/
//
// Prerequisites: the demo server on that URL (cd src/server && node src/index.ts), a Chromium-family
// browser and Playwright; point at them when they are not on the default paths:
//   BELLBOT_BROWSER=/usr/bin/helium-browser PLAYWRIGHT_MODULE=/path/to/playwright node scripts/synth-screens.mjs ...
import { existsSync, mkdirSync } from 'node:fs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]);
  return acc;
}, []));
const url = String(args.url || 'http://localhost:8791/web-app/?view=2d');
const out = String(args.out || '.scratch/shots');
console.log('usage: node scripts/synth-screens.mjs [--url ' + url + '] --out <dir>');

const pw = await import(process.env.PLAYWRIGHT_MODULE || 'playwright').then(
  (m) => m.default || m,
  () => { console.error('synth-screens: Playwright not found; set PLAYWRIGHT_MODULE to its module path.'); process.exit(2); });
const exe = [process.env.BELLBOT_BROWSER, '/usr/bin/helium-browser', '/usr/bin/chromium'].find((p) => p && existsSync(p));
if (!exe) { console.error('synth-screens: no browser found; set BELLBOT_BROWSER.'); process.exit(2); }
mkdirSync(out, { recursive: true });

// The browser's own environment never carries a display server: windowless is a property of the
// spawn, not a hope. headless is set as well, so either alone would do; both are the point.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'DISPLAY' && k !== 'WAYLAND_DISPLAY'));
const browser = await pw.chromium.launch({
  executablePath: exe, headless: true, env,
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--no-sandbox',
    '--autoplay-policy=no-user-gesture-required', '--lang=en-US'],
});

const shots = [];
for (const [w, h] of [[1180, 820], [1366, 1024]]) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, permissions: ['microphone', 'camera'], locale: 'en-US' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForTimeout(6000);                       // fonts, the 3D/canvas layer and the first checks settle
  // The microphone step of getting ready waits for the guest's own gesture, exactly as on the kiosk:
  // a pointerdown anywhere arms it. Without it the lobby never leaves "Getting ready".
  await page.evaluate(async () => {
    const at = document.getElementById('app') || document.body;
    at.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    if (document.body) document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    await window.bellbotNative.call('voice.start', {}).catch(() => {});
  });
  // Ready means the readiness bar (#readyBar) has run every gate and been taken down.
  await page.waitForSelector('#readyBar', { timeout: 8000 }).catch(() => {});
  await page.waitForFunction(() => !document.getElementById('readyBar'), null, { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(2000);
  const path = out + '/ready-' + w + 'x' + h + '.png';
  await page.screenshot({ path, fullPage: false });
  shots.push(path);
  // What the guest can touch, so the report can name the real controls.
  const acts = await page.evaluate(() => Array.from(document.querySelectorAll('[data-act],button,[role="button"]')).slice(0, 60)
    .map((e) => ({ act: e.getAttribute('data-act'), label: (e.getAttribute('aria-label') || e.textContent || '').trim().slice(0, 40), vis: !!(e.offsetWidth || e.offsetHeight) })).filter((e) => e.vis));
  console.log(JSON.stringify({ view: w + 'x' + h, shot: path, acts: acts.slice(0, 25), errors: errors.slice(0, 5) }));
  await ctx.close();
}
await browser.close();
console.log('SHOTS ' + shots.join(' '));
