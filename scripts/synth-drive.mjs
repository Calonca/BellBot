#!/usr/bin/env node
// Drive the concierge the way src/web-app/js/dev-backend.js does: POST guest turns to /api/dev/answer
// (NDJSON), record what the tiers decided, what was said and how long each stage took, then read the
// conversation back from /api/dev/transcript.
//
//   node scripts/synth-drive.mjs --port 8901 --out /path/report.json [--only restaurant,basel] [--lang en]
//
// Text only: no browser, no audio. Each scenario is a list of turns; a turn may switch language
// (lang), arrive while the reply is still being streamed (duringReply) or share the server with a
// second conversation (concurrent: two turns, two conversations, one moment).
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]);
  return acc;
}, []));
const port = String(args.port || '8901');
const base = 'http://127.0.0.1:' + port;
const only = args.only ? String(args.only).split(',') : null;
const langFilter = args.lang ? String(args.lang).split(',') : null;

// One script per scenario, per language. Guest lines are what a real guest says, typos kept.
const scenarios = {
  greeting: {
    en: ['Hi there!', 'What is this place?', 'Nice. Is the bar still open?'],
    it: ['Buonasera!', 'Che posto è questo?', 'Bene. Il bar è ancora aperto?'],
    de: ['Guten Abend!', 'Was ist das hier für ein Ort?', 'Schön. Ist die Bar noch offen?'],
    fr: ['Bonsoir !', "C'est quoi, cet endroit ?", 'Bien. Le bar est encore ouvert ?'],
  },
  restaurant: {
    en: ['Can you find me a restaurant near the hotel?', 'Something closer, please', 'Yes'],
    it: ["Mi trovi un ristorante vicino all'hotel?", 'Qualcosa più vicino, per favore', 'Sì'],
    de: ['Kannst du mir ein Restaurant in der Nähe des Hotels finden?', 'Etwas näher, bitte', 'Ja'],
    fr: ["Tu peux me trouver un restaurant près de l'hôtel ?", 'Quelque chose de plus proche, s\'il vous plaît', 'Oui'],
  },
  basel: {
    en: ['How do I get to Basel SBB?', 'How long does that take?'],
    it: ['Come arrivo a Basel SBB?', 'Quanto tempo ci vuole?'],
    de: ['Wie komme ich zum Bahnhof Basel SBB?', 'Wie lange dauert das?'],
    fr: ['Comment aller à Bâle SBB ?', 'Ça prend combien de temps ?'],
  },
  car: {
    en: ['I need a car to the airport tomorrow at 7', 'Yes, book it'],
    it: ["Mi serve un'auto per l'aeroporto domani alle 7", 'Sì, prenota'],
    de: ['Ich brauche morgen um 7 ein Auto zum Flughafen', 'Ja, buch das'],
    fr: ["J'ai besoin d'une voiture pour l'aéroport demain à 7h", 'Oui, réservez'],
  },
  checkin: {
    en: ['I want to check in, booking ML-2048', 'Yes that is me'],
    it: ['Vorrei fare il check-in, prenotazione ML-2048', 'Sì, sono io'],
    de: ['Ich möchte einchecken, Buchung ML-2048', 'Ja, das bin ich'],
    fr: ['Je voudrais faire le check-in, réservation ML-2048', 'Oui, c\'est moi'],
  },
  checkinName: {
    en: ['I am here to check in', 'Maria Lopez'],
    it: ['Devo fare il check-in', 'Maria Lopez'],
    de: ['Ich möchte einchecken', 'Maria Lopez'],
    fr: ['Je viens pour le check-in', 'Maria Lopez'],
  },
  sideRemark: {
    en: ['Is breakfast included?', 'Che dici?', 'Sorry, what time is breakfast?'],
    it: ['La colazione è inclusa?', 'Che dici?', 'Scusa, a che ora è la colazione?'],
    de: ['Ist das Frühstück inklusive?', 'Was sagst du?', 'Entschuldigung, wann gibt es Frühstück?'],
    fr: ['Le petit-déjeuner est inclus ?', 'Che dici?', 'Pardon, à quelle heure le petit-déjeuner ?'],
  },
  switch: {
    en: ['Good evening, I need a taxi', 'In realtà vorrei andare a Basilea', 'Come si dice colazione?'],
    it: ['Buonasera, mi serve un taxi', 'Actually I need to go to Basel', 'What is breakfast called?'],
    de: ['Guten Abend, ich brauche ein Taxi', 'Actually I would like to go to Basel', 'Wie sagt man Frühstück?'],
    fr: ['Bonsoir, il me faut un taxi', 'In realtà vorrei andare a Basilea', 'Come si dice colazione?'],
  },
  // The hotel facts (breakfast, the bar, reception, the tram) and one fact the sheet does not have (a pool).
  hotel: {
    en: ['What time is breakfast, and is it included?', 'Until when is the bar open?', 'Is reception open all night?', 'Which tram goes from the hotel to Basel SBB?', 'Is there a swimming pool?'],
    it: ["A che ora è la colazione, ed è inclusa?", 'Fino a che ora è aperto il bar?', 'La reception è aperta tutta la notte?', "Quale tram va dall'hotel a Basel SBB?", "C'è una piscina?"],
    de: ['Wann gibt es Frühstück, und ist es inklusive?', 'Bis wann ist die Bar offen?', 'Ist die Rezeption die ganze Nacht besetzt?', 'Welches Tram fährt vom Hotel zum Bahnhof SBB?', 'Gibt es ein Schwimmbad?'],
    fr: ["À quelle heure est le petit-déjeuner, et est-il inclus ?", "Jusqu'à quelle heure le bar est-il ouvert ?", 'La réception est-elle ouverte toute la nuit ?', "Quel tram va de l'hôtel à Bâle SBB ?", 'Il y a une piscine ?'],
  },
  barge: {
    en: ['Tell me about the hotel', 'Wait, no, what time is checkout?'],
    it: ["Raccontami dell'hotel", 'Aspetta, no, a che ora è il check-out?'],
    de: ['Erzähl mir vom Hotel', 'Warte, nein, wann ist der Check-out?'],
    fr: ["Parle-moi de l'hôtel", 'Attends, non, à quelle heure le check-out ?'],
  },
};

// The two-conversations-at-once case, once per language: same server, interleaved turns.
const concurrent = {
  en: [['Can you find me a restaurant near the hotel?', 'How do I get to Basel SBB?']],
  it: [["Mi trovi un ristorante vicino all'hotel?", 'Come arrivo a Basel SBB?']],
  de: [['Kannst du mir ein Restaurant in der Nähe des Hotels finden?', 'Wie komme ich zum Bahnhof Basel SBB?']],
  fr: [["Tu peux me trouver un restaurant près de l'hôtel ?", 'Comment aller à Bâle SBB ?']],
};

const id = (p) => p + '_' + randomUUID().replace(/-/g, '').slice(0, 18);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null);

/** One turn: POST, stream NDJSON, keep every event with the wall clock it arrived at. */
async function turn({ conversation, text, lang, turnId, history, duringReply }) {
  turnId = turnId || id('t');
  const t0 = Date.now();
  const res = await fetch(base + '/api/dev/answer', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tiers: true, text, history: history || [], lang, known: [], duringReply: !!duringReply, turnId, conversation }),
  });
  if (!res.ok) return { turnId, text, lang, ok: false, status: res.status, reply: '', error: (await res.text()).slice(0, 300), events: [] };
  const events = [];
  let reply = '';
  let firstTokenMs = null;
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      ev.at = Date.now() - t0;
      events.push(ev);
      if (ev.t === 'd' && typeof ev.text === 'string') { if (firstTokenMs === null) firstTokenMs = ev.at; reply += ev.text; }
    }
  }
  const pick = (t) => events.filter((e) => e.t === t);
  const decision = pick('decision')[0] || null;
  const jobs = pick('job');
  const models = pick('models')[0] || null;
  const done = pick('live-done')[0] || null;
  return {
    turnId, text, lang, ok: true,
    reply: reply.trim(),
    firstTokenMs, totalMs: Date.now() - t0,
    serverTotalMs: num(done?.ms),
    decision: decision?.decision ?? null, decisionValue: decision?.value ?? null,
    decisionBy: decision?.by ?? null, decisionMs: num(decision?.ms), decisionBeforeToken: decision?.beforeFirstToken ?? null,
    jobs: jobs.map((j) => ({ id: j.id, action: j.action, status: j.status, ms: num(j.ms) })),
    models: models ? { live: models.live, decision: models.decision, big: models.big } : null,
    interrupted: !!pick('interrupted')[0],
    backchannel: !!pick('backchannel')[0],
    ignored: pick('ignored').map((i) => i.reason),
    holds: pick('hold').length, steps: pick('step').map((s) => s.text).filter(Boolean),
    eventKinds: events.map((e) => e.t),
    events,
  };
}

async function transcript(conversation) {
  const r = await fetch(base + '/api/dev/transcript?conversation=' + encodeURIComponent(conversation), { cache: 'no-store' });
  return r.json();
}

const report = { base, startedAt: new Date().toISOString(), runs: [] };
const history = [];

for (const [name, byLang] of Object.entries(scenarios)) {
  if (only && !only.includes(name)) continue;
  for (const [lang, lines] of Object.entries(byLang)) {
    if (langFilter && !langFilter.includes(lang)) continue;
    const conversation = id('c');
    const turns = [];
    const hist = [];
    for (const text of lines) {
      const r = await turn({ conversation, text, lang, history: hist.slice(-6), duringReply: name === 'barge' && turns.length > 0 });
      turns.push(r);
      hist.push({ role: 'guest', text });
      if (r.reply) hist.push({ role: 'bellbot', text: r.reply });
      if (r.jobs.some((j) => j.status !== 'done')) await new Promise((res) => setTimeout(res, 2500));
    }
    const tr = await transcript(conversation);
    report.runs.push({ scenario: name, lang, conversation, turns, transcript: { items: tr.items?.length ?? 0, open: tr.open?.length ?? 0, jobs: tr.jobs?.length ?? 0 } });
    if (args.out) writeFileSync(String(args.out), JSON.stringify(report, null, 1));
    console.log(name, lang, turns.map((t) => (t.decision || '?') + '/' + (t.firstTokenMs ?? 'x') + 'ms:' + String(t.reply).slice(0, 90).replace(/\n/g, ' ')).join(' || '));
  }
}

// Two conversations at once: the turns go out together, so a shared session would answer both.
for (const [lang, pairs] of Object.entries(concurrent)) {
  if (only && !only.includes('concurrent')) continue;
  if (langFilter && !langFilter.includes(lang)) continue;
  for (const [a, b] of pairs) {
    const ca = id('c'), cb = id('c');
    const [ra, rb] = await Promise.all([turn({ conversation: ca, text: a, lang }), turn({ conversation: cb, text: b, lang })]);
    const [ta, tb] = await Promise.all([transcript(ca), transcript(cb)]);
    report.runs.push({ scenario: 'concurrent', lang, conversation: ca + ' + ' + cb, turns: [ra, rb], transcript: { a: ta.items?.length ?? 0, b: tb.items?.length ?? 0 } });
    console.log('concurrent', lang, 'A:', (ra.decision || '?'), String(ra.reply).slice(0, 80).replace(/\n/g, ' '), '| B:', (rb.decision || '?'), String(rb.reply).slice(0, 80).replace(/\n/g, ' '));
  }
}

report.finishedAt = new Date().toISOString();
const out = String(args.out || '');
if (out) { mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, JSON.stringify(report, null, 1)); console.log('report', out); }
if (args.json) console.log(JSON.stringify(report, null, 1));
