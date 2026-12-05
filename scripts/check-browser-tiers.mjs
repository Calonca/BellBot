#!/usr/bin/env node
// The live tiers in a real browser page, typed: the page's own dev backend reads /api/dev/answer's
// NDJSON, starts the voice on the first clause, and turns the durable job's answer into the next line.
//   PLAYWRIGHT_MODULE=.../playwright-core/index.mjs BELLBOT_BROWSER=/usr/bin/helium-browser \
//   node scripts/check-browser-tiers.mjs --port 8853
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => { if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1]]); return acc; }, []));
const port = String(args.port || '8853');
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const browser = await chromium.launch({ executablePath: process.env.BELLBOT_BROWSER || '/usr/bin/helium-browser', headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage();
await page.goto(`http://127.0.0.1:${port}/web-app/?view=2d`);
await page.waitForFunction(() => window.bellbotNative && window.bellbotNative.backend === 'dev');
const report = await page.evaluate(async () => {
  const N = window.bellbotNative;
  const t0 = performance.now();
  const at = () => Math.round(performance.now() - t0);
  const log = [];
  N.on('*', (name, p) => {
    if (name === 'concierge.delta' && !log.some((l) => l.name === name)) log.push({ at: at(), name, text: p.text });
    if (name === 'concierge.decision' || name === 'concierge.job') log.push({ at: at(), name, ...p });
    if (name === 'concierge.next' && (p.progress || p.final || !log.some((l) => l.name === name && !l.progress))) log.push({ at: at(), name, text: String(p.text).slice(0, 160), progress: !!p.progress, final: !!p.final });
  });
  const a = await N.call('concierge.answer', { text: 'Plan me an evening in Basel with kids.', history: [] });
  log.push({ at: at(), name: 'answer resolved (live done)', text: a.text });
  for (let i = 0; i < 200 && !log.some((l) => l.name === 'concierge.next' && l.final); i++) await new Promise((r) => setTimeout(r, 200));
  const b = await N.call('concierge.answer', { text: 'Thanks! What time is breakfast?', history: [] });
  log.push({ at: at(), name: 'second turn (known answer sent)', text: b.text });
  return log;
});
for (const l of report) console.log(`${String(l.at).padStart(6)} ms  ${l.name}  ${JSON.stringify(Object.fromEntries(Object.entries(l).filter(([k]) => k !== 'at' && k !== 'name')))}`);
await browser.close();
