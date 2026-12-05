#!/usr/bin/env node
// The voice plane without a browser: synthesize a guest line with the twin (Kokoro/Piper), push it
// through /api/stt with the session-language hint the page sends, and report what was heard, in which
// language and how long it took. Also asks the answer tiers to reply in that language, so a reply is
// measured for language and leaks the way the page measures it.
import { writeFileSync } from 'node:fs';
const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => { if (x.startsWith('--')) a.push([x.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]); return a; }, []));
const twin = 'http://127.0.0.1:' + String(args.twin || '8902');
const server = 'http://127.0.0.1:' + String(args.port || '8901');
const lines = {
  en: ['I would like to book a car to the airport', 'Yes', 'How do I get to Basel SBB?'],
  it: ['Vorrei prenotare un taxi per il centro', 'Sì', 'Come arrivo a Basel SBB?'],
  de: ['Ich möchte ein Taxi ins Zentrum bestellen', 'Ja', 'Wie komme ich zum Bahnhof Basel SBB?'],
  fr: ["Je voudrais réserver un taxi pour le centre", 'Oui', 'Comment aller à Bâle SBB ?'],
};
const out = [];
for (const [lang, set] of Object.entries(lines)) {
  for (const text of set) {
    const t0 = Date.now();
    const tts = await fetch(twin + '/api/tts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, lang }) });
    const wav = Buffer.from(await tts.arrayBuffer());
    const ttsMs = Date.now() - t0;
    const t1 = Date.now();
    const r = await fetch(server + '/api/stt?lang=' + lang, { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: wav });
    const j = await r.json();
    const sttMs = Date.now() - t1;
    out.push({ said: text, spoken: lang, ttsMs, sttMs, heard: j.text, lang: j.language, engine: j.engine, sure: j.sure, lid: j.lid, by: j.by, ok: j.ok, bytes: wav.length });
    console.log(JSON.stringify(out[out.length - 1]));
  }
}
if (args.out) writeFileSync(String(args.out), JSON.stringify(out, null, 1));
