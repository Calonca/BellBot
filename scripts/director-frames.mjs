// Films the camera director on a job answer with places (concierge.show): the 3D lobby zooms into the map.
// node scripts/director-frames.mjs --port 8877 --out <dir> --viewport 1180x820 (headless; BELLBOT_BROWSER, PLAYWRIGHT_MODULE)
const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => (x.startsWith('--') ? [...a, [x.slice(2), all[i + 1]]] : a), []));
const pw = await import(process.env.PLAYWRIGHT_MODULE || 'playwright').then((m) => m.default || m);
const [w, h] = String(args.viewport || '1180x820').split('x').map(Number);
const browser = await pw.chromium.launch({ executablePath: process.env.BELLBOT_BROWSER || '/usr/bin/helium-browser', headless: true,
  args: ['--headless=new', '--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await (await browser.newContext({ viewport: { width: w, height: h } })).newPage();
const log = [];
await page.exposeFunction('__director', (p) => log.push(p));
await page.addInitScript(() => { const hook = () => { if (!window.bellbotTraceSubscribe) return setTimeout(hook, 50); window.bellbotTraceSubscribe((n, p) => { if (n === 'ui.director') window.__director(p); }); }; hook(); });
await page.goto('http://127.0.0.1:' + (args.port || 8877) + '/web-app/', { waitUntil: 'domcontentloaded', timeout: 90000 });
await page.waitForFunction(() => document.querySelector('.lobby-scene.ready'), null, { timeout: 90000 });
await page.evaluate(() => window.bellbotNative.call('session.openSample', {}));
await page.waitForTimeout(5000);
const film = async (tag) => { for (let i = 0; i < 8; i++) { await page.screenshot({ path: `${args.out}/${w}x${h}-${tag}-f${i}.png` }); await page.waitForTimeout(110); } };
await page.screenshot({ path: `${args.out}/${w}x${h}-0-before.png` });
await page.evaluate(() => window.__bellbotNativeEvent('concierge.show', { kind: 'navigate', value: 'Kunstmuseum Basel', places: [{ name: 'Kunstmuseum Basel', lat: 47.5541, lng: 7.5943 }] }));
await film('1-map');
await page.waitForTimeout(4000);
await page.screenshot({ path: `${args.out}/${w}x${h}-2-map-settled.png` });
console.log(JSON.stringify(log));
await browser.close();
