/* BellBot web twin: the night identity check as a state machine.
   idle → greet → listen → verify → question → result → escort → good night
   (or result → sorry → ID card fallback at the desk).
   The iPad screen follows the approved layout rule: the face is always on screen; a step that needs
   input or shows information splits face | panel; a panel that needs the whole screen shrinks the
   face to a mini face in the corner. The lobby on the right is driven through window.bellbot. */
(function () {
'use strict';
const $ = (s) => document.querySelector(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ------------------------------------------------------------------ robot lines */
const L = {
  en: {
    greet: 'Good evening! Locked out of your room?',
    askRoom: 'Which room are you staying in?',
    noStay: 'I can’t find a stay for room {room}. Let me take you to the desk.',
    verify: 'Before I open room {room}, I need to check it’s you. Please look at my screen for a moment.',
    retry: 'Let’s try once more. ',
    moreLight: 'It’s a bit dark here. Please step into the light.',
    holdStill: 'Please hold still.',
    glasses: 'Please take off your glasses.',
    closer: 'Please come a little closer.',
    liveness: 'Please look straight at my screen.',
    welcome: 'Welcome back, {name}! Your new key is ready. Follow me to room {room}.',
    arrived: 'Here we are. Your door is open. Good night!',
    refuse: 'Sorry, I couldn’t confirm it’s you. Could you show your ID card at the desk?',
    escalate: 'Sorry, I couldn’t confirm it’s you after three tries. Could you show your ID card at the desk?',
    review: 'Sorry, something doesn’t match your booking. Could you show your ID card at the desk?',
    offline: 'Sorry, my identity check isn’t answering. Let me take you to the desk.',
    idPrompt: 'Please place your ID on the scanner.',
    idOk: 'Thank you! Here is your new key for room {room}.',
    idBad: 'I’m sorry, I can’t issue a key tonight. I’ve called the night manager.',
    goodnight: 'Good night!',
  },
  de: {
    greet: 'Guten Abend! Haben Sie sich ausgesperrt?',
    askRoom: 'In welchem Zimmer wohnen Sie?',
    noStay: 'Ich finde keinen Aufenthalt für Zimmer {room}. Ich bringe Sie zur Rezeption.',
    verify: 'Bevor ich Zimmer {room} öffne, muss ich kurz prüfen, dass Sie es sind. Bitte schauen Sie auf meinen Bildschirm.',
    retry: 'Versuchen wir es noch einmal. ',
    moreLight: 'Es ist etwas dunkel. Bitte treten Sie ins Licht.',
    holdStill: 'Bitte halten Sie still.',
    glasses: 'Bitte nehmen Sie die Brille ab.',
    closer: 'Bitte kommen Sie etwas näher.',
    liveness: 'Bitte schauen Sie direkt auf meinen Bildschirm.',
    welcome: 'Willkommen zurück, {name}! Ihr neuer Schlüssel ist bereit. Folgen Sie mir zu Zimmer {room}.',
    arrived: 'Da sind wir. Ihre Tür ist offen. Gute Nacht!',
    refuse: 'Entschuldigung, ich konnte nicht bestätigen, dass Sie es sind. Bitte zeigen Sie Ihren Ausweis an der Rezeption.',
    escalate: 'Entschuldigung, auch nach drei Versuchen konnte ich Sie nicht bestätigen. Bitte zeigen Sie Ihren Ausweis an der Rezeption.',
    review: 'Entschuldigung, etwas passt nicht zu Ihrer Buchung. Bitte zeigen Sie Ihren Ausweis an der Rezeption.',
    offline: 'Entschuldigung, meine Identitätsprüfung antwortet nicht. Ich bringe Sie zur Rezeption.',
    idPrompt: 'Bitte legen Sie Ihren Ausweis auf den Scanner.',
    idOk: 'Danke! Hier ist Ihr neuer Schlüssel für Zimmer {room}.',
    idBad: 'Es tut mir leid, ich kann heute keinen Schlüssel ausgeben. Ich habe die Nachtleitung gerufen.',
    goodnight: 'Gute Nacht!',
  },
  fr: {
    greet: 'Bonsoir ! Vous êtes bloqué hors de votre chambre ?',
    askRoom: 'Dans quelle chambre séjournez-vous ?',
    noStay: 'Je ne trouve pas de séjour pour la chambre {room}. Je vous accompagne à la réception.',
    verify: 'Avant d’ouvrir la chambre {room}, je dois vérifier que c’est bien vous. Regardez mon écran un instant.',
    retry: 'Essayons encore une fois. ',
    moreLight: 'Il fait un peu sombre. Avancez dans la lumière, s’il vous plaît.',
    holdStill: 'Ne bougez pas, s’il vous plaît.',
    glasses: 'Retirez vos lunettes, s’il vous plaît.',
    closer: 'Approchez-vous un peu, s’il vous plaît.',
    liveness: 'Regardez bien mon écran, s’il vous plaît.',
    welcome: 'Bon retour, {name} ! Votre nouvelle clé est prête. Suivez-moi jusqu’à la chambre {room}.',
    arrived: 'Nous y voilà. Votre porte est ouverte. Bonne nuit !',
    refuse: 'Désolé, je n’ai pas pu confirmer que c’est vous. Pouvez-vous montrer votre pièce d’identité à la réception ?',
    escalate: 'Désolé, après trois essais je n’ai pas pu confirmer que c’est vous. Pouvez-vous montrer votre pièce d’identité à la réception ?',
    review: 'Désolé, quelque chose ne correspond pas à votre réservation. Pouvez-vous montrer votre pièce d’identité à la réception ?',
    offline: 'Désolé, ma vérification d’identité ne répond pas. Je vous accompagne à la réception.',
    idPrompt: 'Posez votre pièce d’identité sur le scanner, s’il vous plaît.',
    idOk: 'Merci ! Voici votre nouvelle clé pour la chambre {room}.',
    idBad: 'Désolé, je ne peux pas vous donner de clé ce soir. J’ai appelé le responsable de nuit.',
    goodnight: 'Bonne nuit !',
  },
  it: {
    greet: 'Buonasera! È rimasto chiuso fuori dalla camera?',
    askRoom: 'In quale camera alloggia?',
    noStay: 'Non trovo un soggiorno per la camera {room}. La accompagno alla reception.',
    verify: 'Prima di aprire la camera {room} devo verificare che sia lei. Guardi il mio schermo per un momento.',
    retry: 'Riproviamo ancora una volta. ',
    moreLight: 'È un po’ buio. Si sposti verso la luce, per favore.',
    holdStill: 'Stia fermo, per favore.',
    glasses: 'Tolga gli occhiali, per favore.',
    closer: 'Si avvicini un po’, per favore.',
    liveness: 'Guardi dritto nel mio schermo, per favore.',
    welcome: 'Bentornato, {name}! La nuova chiave è pronta. Mi segua fino alla camera {room}.',
    arrived: 'Eccoci. La porta è aperta. Buonanotte!',
    refuse: 'Mi dispiace, non sono riuscito a confermare che sia lei. Può mostrare un documento alla reception?',
    escalate: 'Mi dispiace, dopo tre tentativi non sono riuscito a confermare che sia lei. Può mostrare un documento alla reception?',
    review: 'Mi dispiace, qualcosa non corrisponde alla prenotazione. Può mostrare un documento alla reception?',
    offline: 'Mi dispiace, la verifica d’identità non risponde. La accompagno alla reception.',
    idPrompt: 'Appoggi il documento sullo scanner, per favore.',
    idOk: 'Grazie! Ecco la nuova chiave per la camera {room}.',
    idBad: 'Mi dispiace, stanotte non posso darle una chiave. Ho chiamato il responsabile di notte.',
    goodnight: 'Buonanotte!',
  },
};
const UI = {
  en: { listening: 'Listening', youSaid: 'You said', look: 'Look at the screen', attempt: 'Attempt {n} of 3', question: 'One more question', answer: 'Your answer', checking: 'Checking', key: 'Room key', room: 'Room', idTitle: 'Show your ID card', idText: 'Please go to the desk and place your ID card on the scanner.', staffQ: 'For the night staff', noVoice: 'No Kokoro voice for German: text only.' },
  de: { listening: 'Ich höre zu', youSaid: 'Sie sagten', look: 'Bitte auf den Bildschirm schauen', attempt: 'Versuch {n} von 3', question: 'Noch eine Frage', answer: 'Ihre Antwort', checking: 'Prüfung läuft', key: 'Zimmerschlüssel', room: 'Zimmer', idTitle: 'Ausweis zeigen', idText: 'Bitte gehen Sie zur Rezeption und legen Sie Ihren Ausweis auf den Scanner.', staffQ: 'Für das Nachtpersonal', noVoice: 'Keine Kokoro-Stimme für Deutsch: nur Text.' },
  fr: { listening: 'Je vous écoute', youSaid: 'Vous avez dit', look: 'Regardez l’écran', attempt: 'Essai {n} sur 3', question: 'Encore une question', answer: 'Votre réponse', checking: 'Vérification', key: 'Clé de chambre', room: 'Chambre', idTitle: 'Montrez votre pièce d’identité', idText: 'Allez à la réception et posez votre pièce d’identité sur le scanner.', staffQ: 'Pour le personnel de nuit', noVoice: '' },
  it: { listening: 'La ascolto', youSaid: 'Ha detto', look: 'Guardi lo schermo', attempt: 'Tentativo {n} di 3', question: 'Ancora una domanda', answer: 'La sua risposta', checking: 'Verifica', key: 'Chiave della camera', room: 'Camera', idTitle: 'Mostri un documento', idText: 'Vada alla reception e appoggi il documento sullo scanner.', staffQ: 'Per il personale di notte', noVoice: '' },
};
const VOICE_LANGS = ['en', 'fr', 'it'];
const fill = (s, v) => s.replace(/\{(\w+)\}/g, (_, k) => (v[k] !== undefined ? v[k] : '{' + k + '}'));

function detectLang(text) {
  const w = ' ' + text.toLowerCase().replace(/[^a-zà-ÿ0-9äöüß ]+/g, ' ') + ' ';
  const score = {
    de: /( ich | mein| zimmer | schlüssel| nicht | habe | bin | der | die | das | und | ist | hallo | guten )/g,
    fr: /( je | ma | mon | chambre | clé | cle | pas | suis | bonsoir | bonjour | la | le | et | est )/g,
    it: /( io | mia | mio | camera | chiave | non | sono | buonasera | ciao | la | il | e | è )/g,
    en: /( i | my | room | key | not | am | the | and | is | hello | hi | locked | lost )/g,
  };
  let best = 'en', n = 0;
  for (const [lang, re] of Object.entries(score)) { const m = (w.match(re) || []).length; if (m > n) { n = m; best = lang; } }
  return best;
}
const KEY_RE = /\b(key|keys|keycard|card|locked|lock(ed)? out|lost|schlüssel|ausgesperrt|karte|clé|cle|clef|carte|bloqué|perdu|chiave|chiavi|tessera|chiuso fuori|perso)\b/i;
const ROOM_RE = /(?<![A-Za-z]-?)\b(\d{3})\b/;   // not a booking reference such as ML-2048

/* ------------------------------------------------------------------ state */
const S = {
  step: 'idle', lang: 'en', room: null, model: null, cfg: null, history: [],
  questionAsked: false, question: '', answer: '', lastC2: null, attempts: null,
  waitingFor: null, token: 0, calls: 0,
};
const face = new BellFace($('#face'));
let sim = null;
const waiters = {};

/* ------------------------------------------------------------------ lobby bridge */
function bridge() {
  try { const w = $('#sim').contentWindow; return w && w.bellbot ? w.bellbot : null; } catch (e) { return null; }
}
function lobby(fn) { const b = bridge(); if (!b) return; try { return fn(b); } catch (e) { console.warn('lobby', e); } }
async function lobbyGo(place) {
  const b = bridge(); if (!b) return;
  try { await Promise.race([b.goTo(place), sleep(30000)]); } catch (e) { console.warn('lobby goTo', e); }
}

/* ------------------------------------------------------------------ screen layout */
function layout(kind, html) {
  const ipad = $('#ipad');
  ipad.className = kind;
  if (html !== undefined) $('#panel').innerHTML = html;
}
function setFace(mode) { face.mode = mode; lobby((b) => b.face(mode)); }

/* ------------------------------------------------------------------ debug */
const stepLog = [];
function step(name, detail) {
  S.step = name;
  stepLog.push({ t: new Date().toLocaleTimeString(), name, detail: detail || '' });
  const li = document.createElement('li');
  li.innerHTML = `<span>${esc(name)}</span> ${esc(detail || '')} <small>${stepLog[stepLog.length - 1].t}</small>`;
  $('#dbgSteps').appendChild(li);
  li.scrollIntoView({ block: 'nearest' });
  renderState();
  $('#caption').textContent = 'Step: ' + name + (detail ? ' · ' + detail : '');
}
function renderState() {
  const a = S.attempts || { count: 0, sticky: false };
  const rows = [
    ['step', S.step], ['waiting for', S.waitingFor || '—'], ['language', S.lang], ['room', S.room || '—'],
    ['strikes', `${a.count} / 3${a.sticky ? ' (noMatch, sticky)' : ''}`],
    ['last verdict', S.lastC2 && S.lastC2.parsed ? S.lastC2.parsed.verdict + ' → ' + S.lastC2.modelRoute : (S.lastC2 ? 'error' : '—')],
    ['C1 reasons', S.lastC2 ? (S.lastC2.c1Reasons.join(', ') || 'none') : '—'],
    ['model reasons', S.lastC2 && S.lastC2.parsed ? (S.lastC2.parsed.reasons.join(', ') || 'none') : '—'],
    ['mayCheckIn', S.lastC2 ? String(!!S.lastC2.mayCheckIn) : '—'],
    ['Apertus calls', String(S.calls)],
  ];
  $('#dbgState').innerHTML = rows.map(([k, v]) => `<b>${esc(k)}</b><span>${esc(v)}</span>`).join('');
  document.querySelectorAll('[data-sensor]').forEach((b) => b.classList.toggle('waiting', S.waitingFor === 'sensor'));
  $('#idcard').classList.toggle('waiting', S.waitingFor === 'idcard');
  $('#approach').classList.toggle('waiting', S.waitingFor === 'approach');
}
function logCall(kind, res) {
  S.calls++;
  const div = document.createElement('div');
  div.className = 'call';
  const v = res.parsed ? res.parsed.verdict : (res.ok ? 'ok' : 'error');
  const msgs = (res.request && res.request.messages) || [];
  div.innerHTML = `<div class="head"><span>${esc(kind)} · ${esc(res.request ? res.request.model : '')}</span>
    <span class="v-${esc(v)}">${esc(v)} · ${res.latencyMs !== undefined ? res.latencyMs + ' ms' : '—'}</span></div>
    ${res.error ? `<div class="v-error">${esc(res.error)}</div>` : ''}
    ${res.parsed ? `<div>route (model): <b>${esc(res.modelRoute)}</b> · mayCheckIn (code gate): <b>${res.mayCheckIn}</b></div>
      <div>model reasons: ${esc(res.parsed.reasons.join(', ') || 'none')} · C1 reasons (authoritative): ${esc(res.c1Reasons.join(', ') || 'none')}</div>
      <div>question: ${esc(res.parsed.question)}</div>` : ''}
    ${res.answerCheck ? `<div>answer check (C1): ${esc(res.answerCheck)}</div>` : ''}
    <details><summary>request (no key)</summary><pre>${esc(msgs.map((m) => '[' + m.role + ']\n' + m.content).join('\n\n'))}</pre>
      <pre>${esc(JSON.stringify(Object.fromEntries(Object.entries(res.request || {}).filter(([k]) => k !== 'messages'))))}</pre></details>
    <details open><summary>raw response</summary><pre>${esc(res.raw || '')}</pre></details>`;
  $('#dbgCalls').prepend(div);
  renderState();
}

/* ------------------------------------------------------------------ voice out */
let audioCtx = null, currentSource = null;
async function speak(text, opts = {}) {
  const lang = S.lang;
  const tok = S.token;
  const voiced = S.cfg && S.cfg.tts && VOICE_LANGS.includes(lang) && !$('#mute').checked;
  const prev = face.mode;
  addLine('b', text);
  if (voiced) {
    try {
      const r = await fetch('/api/tts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, lang }) });
      if (!r.ok) throw new Error('tts ' + r.status);
      const buf = await r.arrayBuffer();
      if (tok !== S.token) return;
      audioCtx = audioCtx || new AudioContext();
      if (audioCtx.state === 'suspended') await audioCtx.resume().catch(() => {});
      const audio = await audioCtx.decodeAudioData(buf);
      lobby((b) => b.say(text, audio.duration));
      await playWithMouth(audio);
      face.mode = prev === 'speak' ? 'idle' : prev;
      return;
    } catch (e) { console.warn('voice', e); }
  }
  const secs = Math.min(8, Math.max(1.4, text.length * .065));
  lobby((b) => b.say(text, secs));
  face.talking = true;
  await sleep(secs * 1000 * (opts.fast ? .5 : 1));
  face.talking = false;
}
function playWithMouth(audio) {
  return new Promise((resolve) => {
    const src = audioCtx.createBufferSource();
    src.buffer = audio;
    const an = audioCtx.createAnalyser();
    an.fftSize = 512;
    src.connect(an); an.connect(audioCtx.destination);
    const data = new Float32Array(an.fftSize);
    let done = false;
    const tick = () => {
      if (done) return;
      an.getFloatTimeDomainData(data);
      let sum = 0; for (const v of data) sum += v * v;
      face.level = Math.sqrt(sum / data.length);
      requestAnimationFrame(tick);
    };
    const finish = () => { if (done) return; done = true; face.level = null; currentSource = null; resolve(); };
    src.onended = finish;
    currentSource = src;
    src.start();
    tick();
    setTimeout(finish, audio.duration * 1000 + 1500);  // safety if the context is suspended
  });
}
function stopVoice() { try { currentSource && currentSource.stop(); } catch (e) { /* already stopped */ } face.level = null; face.talking = false; }

/* ------------------------------------------------------------------ panels */
let lines = [];
function addLine(who, text) { lines.push({ who, text }); lines = lines.slice(-6); const el = $('#lines'); if (el) el.innerHTML = linesHtml(); }
function linesHtml() { return lines.map((l) => `<div class="${l.who}">${esc(l.text)}</div>`).join(''); }
const u = () => UI[S.lang] || UI.en;
const t = (k, v) => fill((L[S.lang] || L.en)[k], v || {});

function panelListen(title) {
  layout('split', `<h3>${esc(title || u().listening)}</h3>
    <div class="transcript live" id="transcript"><span class="interim">…</span></div>
    <div class="lines" id="lines">${linesHtml()}</div>
    ${S.lang === 'de' && S.cfg && S.cfg.tts ? `<div class="note">${esc(u().noVoice)}</div>` : ''}`);
}
function setTranscript(text, interim) {
  const el = $('#transcript'); if (!el) return;
  el.innerHTML = interim ? `<span class="interim">${esc(text || '…')}</span>` : esc(text);
}
function panelVerify(n, hint) {
  layout('split', `<h3>${esc(fill(u().attempt, { n }))}</h3>
    <div class="big">${esc(u().look)}</div>
    <div class="camera" id="camera"><div class="sweep"></div><div class="oval"></div>
      <div class="label">Mock camera · depth + face (use the sensor buttons)</div></div>
    ${hint ? `<div class="note">${esc(hint)}</div>` : ''}`);
  attachCamera();
}
let camStream = null;
async function attachCamera() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.__twinUseCamera) return;
  try {
    camStream = camStream || await navigator.mediaDevices.getUserMedia({ video: true });
    const v = document.createElement('video'); v.autoplay = true; v.muted = true; v.srcObject = camStream;
    const c = $('#camera'); if (c) c.prepend(v);
  } catch (e) { console.warn('camera', e); }
}
function panelQuestion(q) {
  layout('split', `<h3>${esc(u().question)}</h3><div class="big">${esc(q)}</div>
    <h3>${esc(u().answer)}</h3><div class="transcript live" id="transcript"><span class="interim">…</span></div>
    <div class="note">Question written by Apertus (C2). Display only: it never decides the route.</div>`);
}
function panelKey() {
  const b = S.cfg.fixture.booking;
  layout('split', `<h3>${esc(u().key)}</h3><div class="card"><span>${esc(u().key)}</span><span>${esc(u().room)} ${esc(b.room)}</span></div>
    <div class="big">${esc(b.guestName)}</div><div class="note">${esc(b.roomName)} · ${esc(b.reference)} · simulated key</div>`);
}
function panelFallback(kind, c2) {
  const reasons = c2 && c2.c1Reasons ? c2.c1Reasons : [];
  const q = c2 && c2.parsed ? c2.parsed.question : '';
  layout('panelFull', `<h3>${esc(kind)}</h3><div class="big">${esc(u().idTitle)}</div>
    <p>${esc(u().idText)}</p><div class="card id"><span>ID</span><span>Specimen</span></div>
    ${reasons.length ? `<div>${reasons.map((r) => `<span class="pill bad">${esc(r)}</span>`).join('')}</div>` : ''}
    ${q ? `<h3 style="margin-top:14px">${esc(u().staffQ)}</h3><div>${esc(q)}</div>` : ''}`);
}

/* ------------------------------------------------------------------ input plumbing */
function waitFor(kind) {
  S.waitingFor = kind;
  renderState();
  return new Promise((resolve, reject) => { waiters[kind] = { resolve, reject }; });
}
function deliver(kind, value) {
  const w = waiters[kind];
  if (!w || S.waitingFor !== kind) return false;
  delete waiters[kind];
  S.waitingFor = null;
  renderState();
  w.resolve(value);
  return true;
}
function guestSays(text, lang) {
  text = text.trim(); if (!text) return;
  if (S.waitingFor === 'approach') { pendingFirst = { text, lang }; deliver('approach'); return; }
  if (S.waitingFor === 'utterance' || S.waitingFor === 'answer') deliver(S.waitingFor, { text, lang });
}
let pendingFirst = null;

class Cancelled extends Error {}
const check = (tok) => { if (tok !== S.token) throw new Cancelled(); };

/* ------------------------------------------------------------------ API */
async function post(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return r.json();
}
async function assess(facts, label) {
  setFace('think');
  step('assess', label);
  const res = await post('/api/assess', { model: $('#model').value, facts, lang: S.lang });
  S.lastC2 = res;
  logCall('C2 ' + label, res);
  return res;
}
let idCounter = 0;
function newRequestId() {
  try { if (window.crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID(); } catch (e) { /* fall through */ }
  idCounter += 1;
  return 'req-' + Date.now().toString(36) + '-' + idCounter.toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}
/* A mutation carries one requestId and reuses it on every re-send of that same action: the
   server answers a repeat from its applied-ids store instead of counting a second strike. */
async function attempts(op, result, cause, requestId) {
  const id = requestId || newRequestId();
  const body = JSON.stringify({ op, result, cause, requestId: id });
  let lastErr;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch('/api/attempts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
      const res = await r.json();
      if (!r.ok) throw new Error(res.error || ('attempts ' + r.status));
      S.attempts = res;
      renderState();
      return res;
    } catch (e) {
      lastErr = e;
      if (i < 2) await sleep(400 * (i + 1));
    }
  }
  throw lastErr;
}
/* The only two ways a strike counter goes away: an operator starts a new visit for the stay,
   or the twin opens a different booking reference. Reloading, restarting the server, a
   successful check-in and the page Reset all leave the counter exactly where it was. */
async function newVisit() {
  const res = await attempts('newVisit');
  console.info('new visit: strike counter cleared for this stay');
  return res;
}

/* ------------------------------------------------------------------ the flow */
async function session() {
  const tok = ++S.token;
  Object.keys(waiters).forEach((k) => delete waiters[k]);
  S.waitingFor = null; S.room = null; S.lang = 'en'; S.questionAsked = false; S.question = ''; S.answer = ''; S.lastC2 = null; S.history = [];
  S.attempts = null;
  lines = []; pendingFirst = null;
  stopVoice();
  try {
    // idle: the robot sleeps at its dock.
    step('idle');
    layout('full', '');
    setFace('sleep');
    lobby((b) => { b.stopDemo(); b.showGuest(true); });
    lobbyGo('dock').then(() => lobby((b) => b.face(face.mode)));
    await waitFor('approach'); check(tok);

    // greet
    step('greet');
    setFace('idle');
    await lobbyGo('hall'); check(tok);
    lobby((b) => b.lookAtGuest());
    await speak(t('greet')); check(tok);

    // listen until we know it's a key request for a room
    for (;;) {
      step('listen');
      setFace('listen'); lobby((b) => b.listen(true));
      panelListen();
      let said;
      if (pendingFirst) { said = pendingFirst; pendingFirst = null; } else { said = await waitFor('utterance'); }
      check(tok);
      lobby((b) => b.listen(false));
      setTranscript(said.text);
      addLine('g', said.text);
      S.lang = (said.lang && L[said.lang]) ? said.lang : detectLang(said.text);
      S.history.push({ guest: true, text: said.text });
      const room = (said.text.match(ROOM_RE) || [])[1];
      if (room) S.room = room;
      if (KEY_RE.test(said.text) || (S.room && room)) {
        if (!S.room) { setFace('idle'); await speak(t('askRoom')); check(tok); continue; }
        break;
      }
      // Anything else is ordinary concierge chat (the app's conversation instruction).
      setFace('think');
      step('chat', 'not a key request');
      const res = await post('/api/chat', { model: $('#model').value, text: said.text, history: S.history.slice(0, -1) });
      logCall('chat', res); check(tok);
      setFace('idle');
      const reply = res.ok ? res.reply : t('offline');
      S.history.push({ guest: false, text: reply });
      await speak(reply); check(tok);
    }

    const booking = S.cfg.fixture.booking;
    // The counter belongs to the stay: pick it up as it stands (a reload must not unblock anyone).
    await attempts('get'); check(tok);
    if (S.room !== booking.room) {
      setFace('sorry');
      await speak(t('noStay', { room: S.room })); check(tok);
      return fallback(tok, 'No stay for this room', null, 'refuse', true);
    }

    // verify: up to three attempts, with the cause named on each retry.
    let a = await attempts('get'); check(tok);
    if (a.sticky) return fallback(tok, 'Earlier noMatch (sticky)', S.lastC2, 'refuse');
    if (a.count >= 3) return fallback(tok, 'Three strikes', S.lastC2, 'escalate');
    let hint = '';
    for (;;) {
      step('verify', 'attempt ' + (a.count + 1));
      setFace('scan');
      panelVerify(a.count + 1, hint);
      await speak(hint ? t('retry') + hint : t('verify', { room: S.room })); check(tok);
      face.mode = 'scan'; lobby((b) => b.face('scan'));
      const sensed = await waitFor('sensor'); check(tok);
      // One requestId per attempt action; attempts() reuses it if the send is retried.
      a = await attempts('record', sensed.result, sensed.cause, newRequestId()); check(tok);
      const facts = {
        liveness: sensed.result === 'livenessFailed' ? 'failed' : 'passed',
        portrait: { match: 'match', inconclusive: 'inconclusive', noMatch: 'noMatch', livenessFailed: 'inconclusive' }[sensed.result],
        statedRoom: S.room, checkDigitFail: $('#cdfail').checked, answer: S.answer || undefined,
      };
      if (sensed.result === 'match') {
        layout('full');
        let c2 = await assess(facts, 'after match'); check(tok);
        if (c2.ok && !S.questionAsked) {
          await askQuestion(tok, c2);
          c2 = await assess({ ...facts, answer: S.answer }, 'with the answer'); check(tok);
        }
        return decide(tok, c2);
      }
      if (sensed.result === 'noMatch') {
        layout('full');
        const c2 = await assess(facts, 'noMatch'); check(tok);
        return fallback(tok, 'noMatch → refuse', c2, 'refuse');   // sticky: no further automated attempt
      }
      // livenessFailed or inconclusive: one strike each, retry with the cause named.
      if (!S.questionAsked) {
        layout('full');
        const c2 = await assess(facts, sensed.result); check(tok);
        if (c2.ok) await askQuestion(tok, c2);
      }
      if (a.count >= 3) return fallback(tok, 'Three strikes → escalateToDesk', S.lastC2, 'escalate');
      hint = sensed.result === 'livenessFailed' ? t('liveness') : t(sensed.cause || 'holdStill');
    }
  } catch (e) {
    if (!(e instanceof Cancelled)) { console.error(e); step('error', String(e)); }
  }
}

async function askQuestion(tok, c2) {
  S.questionAsked = true;
  S.question = c2.parsed.question.replace(/^["“'](.*)["”']$/, '$1');
  if (!S.question) return;
  step('question', 'from Apertus');
  setFace('idle');
  panelQuestion(S.question);
  await speak(S.question); check(tok);
  setFace('listen'); lobby((b) => b.listen(true));
  const ans = await waitFor('answer'); check(tok);
  lobby((b) => b.listen(false));
  S.answer = ans.text;
  setTranscript(ans.text);
  addLine('g', ans.text);
  await sleep(400);
}

async function decide(tok, c2) {
  step('result', c2.ok ? `${c2.parsed.verdict}, mayCheckIn ${c2.mayCheckIn}` : 'error');
  if (!c2.ok) { setFace('sorry'); await speak(t('offline')); check(tok); return fallback(tok, 'Apertus error → desk', c2, 'offline', true); }
  if (c2.mayCheckIn) return success(tok);
  if (c2.parsed.verdict === 'inconsistent') return fallback(tok, 'inconsistent → refuse', c2, 'refuse');
  return fallback(tok, 'needsReview → escalateToDesk', c2, 'review');
}

async function success(tok) {
  const b = S.cfg.fixture.booking;
  setFace('happy');
  panelKey();
  await speak(t('welcome', { name: b.guestName.split(' ')[0], room: b.room })); check(tok);
  step('escort', 'to room ' + b.room);
  layout('full');
  setFace('idle');
  await lobbyGo('room' + b.room); check(tok);
  lobby((x) => x.lookAtGuest());
  setFace('happy');
  await speak(t('arrived')); check(tok);
  return goodnight(tok);
}

async function fallback(tok, why, c2, kind, spoken) {
  step('fallback', why);
  setFace('sorry');
  panelFallback(why, c2);
  if (!spoken) await speak(t({ refuse: 'refuse', escalate: 'escalate', review: 'review' }[kind] || 'refuse')); check(tok);
  step('escort', 'to the desk');
  setFace('idle');
  await lobbyGo('reception'); check(tok);
  lobby((x) => x.lookAtGuest());
  await speak(t('idPrompt')); check(tok);
  setFace('scan');
  const ok = await waitFor('idcard'); check(tok);
  if (ok) {
    setFace('happy');
    panelKey();
    await speak(t('idOk', { room: S.cfg.fixture.booking.room })); check(tok);
    return goodnight(tok);
  }
  setFace('sorry');
  await speak(t('idBad')); check(tok);
  return goodnight(tok, true);
}

async function goodnight(tok, quiet) {
  step('good night');
  layout('full');
  if (!quiet) { setFace('happy'); await sleep(800); check(tok); }
  setFace('sleep');
  await lobbyGo('dock'); check(tok);
  lobby((b) => b.face('sleep'));
  step('done');
  S.waitingFor = 'done';
  renderState();
}

/* ------------------------------------------------------------------ mic: push to talk, live transcript */
let rec = null, chunks = [], interimBusy = false, interimTimer = 0;
async function toggleMic() {
  if (rec) { rec.stop(); return; }
  if (!S.cfg.stt) { alert('Speech to text is not configured on the server. Type instead.'); return; }
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); } catch (e) { alert('No microphone: ' + e.message); return; }
  chunks = [];
  rec = new MediaRecorder(stream);
  rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  rec.onstop = async () => {
    clearInterval(interimTimer);
    stream.getTracks().forEach((tr) => tr.stop());
    rec = null;
    $('#mic').classList.remove('rec'); $('#mic').textContent = 'Talk';
    const res = await stt(new Blob(chunks, { type: chunks[0] ? chunks[0].type : 'audio/webm' }));
    if (res && res.text) { $('#text').value = ''; guestSays(res.text, res.language); }
    else setTranscript('(nothing heard)', true);
  };
  rec.start(500);
  $('#mic').classList.add('rec'); $('#mic').textContent = 'Stop';
  if (S.waitingFor === 'approach') deliver('approach');
  interimTimer = setInterval(async () => {
    if (interimBusy || !chunks.length) return;
    interimBusy = true;
    const res = await stt(new Blob(chunks, { type: chunks[0].type }));
    interimBusy = false;
    if (rec && res && res.text) setTranscript(res.text, true);
  }, 1500);
}
async function stt(blob) {
  try {
    const r = await fetch('/api/stt?lang=' + (S.step === 'idle' ? '' : S.lang), { method: 'POST', body: blob });
    return await r.json();
  } catch (e) { console.warn('stt', e); return null; }
}

/* ------------------------------------------------------------------ scenarios: typed input + mock sensors */
const GUEST = 'Hi, I locked myself out of my room. It’s room 214.';
const SCENARIOS = {
  happy: [['approach'], ['utterance', GUEST], ['sensor', 'match'], ['answer', 'I’m Alex Morgan, room 214.']],
  unsure: [['approach'], ['utterance', GUEST], ['sensor', 'inconclusive', 'moreLight'], ['answer', 'Alex Morgan, booking ML-2048.'], ['sensor', 'match']],
  fail: [['approach'], ['utterance', GUEST], ['sensor', 'noMatch'], ['idcard', true]],
  strikes: [['approach'], ['utterance', GUEST], ['sensor', 'inconclusive', 'holdStill'], ['answer', 'Alex Morgan.'], ['sensor', 'inconclusive', 'glasses'], ['sensor', 'inconclusive', 'closer'], ['idcard', true]],
};
async function runScenario(name) {
  const plan = SCENARIOS[name]; if (!plan) return;
  await newVisit();  // an operator action: each scripted run starts a new visit for the stay
  await reset();
  const tok = S.token;
  window.__twinScenario = { name, status: 'running' };
  for (const [kind, a, b] of plan) {
    while (S.waitingFor !== kind) {
      if (tok !== S.token) return;
      if (S.waitingFor === 'done') { window.__twinScenario.status = 'ended early before ' + kind; return; }
      await sleep(150);
    }
    await sleep(1500);
    if (kind === 'approach') deliver('approach');
    else if (kind === 'utterance' || kind === 'answer') { $('#text').value = a; $('#text').dispatchEvent(new Event('input')); await sleep(600); $('#text').value = ''; deliver(kind, { text: a }); }
    else if (kind === 'sensor') deliver('sensor', { result: a, cause: b });
    else if (kind === 'idcard') deliver('idcard', a);
  }
  while (S.waitingFor !== 'done' && tok === S.token) await sleep(200);
  window.__twinScenario.status = 'done';
}
async function reset() {
  document.querySelectorAll('#dbgSteps li').forEach((li) => li.remove());
  session();
}

/* ------------------------------------------------------------------ wiring */
async function init() {
  S.cfg = await (await fetch('/api/config')).json();
  const sel = $('#model');
  for (const m of S.cfg.models) { const o = document.createElement('option'); o.value = o.textContent = m; sel.appendChild(o); }
  sel.value = S.cfg.defaultModel;
  $('#services').textContent = `Apertus ${S.cfg.llm ? 'on' : 'no key'} · Kokoro ${S.cfg.tts ? 'on' : 'off'} · Parakeet ${S.cfg.stt === true ? 'on' : S.cfg.stt ? 'preparing' : 'off'}`;
  if (!S.cfg.stt) $('#mic').disabled = true;
  $('#approach').onclick = () => deliver('approach');
  $('#send').onclick = () => { guestSays($('#text').value); $('#text').value = ''; };
  $('#text').addEventListener('keydown', (e) => { if (e.key === 'Enter') { guestSays($('#text').value); $('#text').value = ''; } });
  $('#text').addEventListener('input', () => { if (S.waitingFor === 'utterance' || S.waitingFor === 'answer') setTranscript($('#text').value, true); });
  $('#mic').onclick = toggleMic;
  document.querySelectorAll('[data-sensor]').forEach((b) => b.addEventListener('click', () => deliver('sensor', { result: b.dataset.sensor, cause: $('#cause').value })));
  $('#idcard').onclick = () => deliver('idcard', true);
  $('#idbad').onclick = () => deliver('idcard', false);
  $('#run').onclick = () => runScenario($('#scenario').value);
  $('#reset').onclick = reset;
  $('#newvisit').onclick = newVisit;
  $('#mute').onchange = () => { if ($('#mute').checked) stopVoice(); };
  $('#toggleDebug').onclick = () => { const d = $('#debug'); d.hidden = !d.hidden; $('#toggleDebug').textContent = d.hidden ? 'Debug ▸' : 'Debug ◂'; };
  await new Promise((r) => { const f = $('#sim'); if (bridge()) r(); else f.addEventListener('load', r, { once: true }); });
  for (let i = 0; i < 50 && !bridge(); i++) await sleep(100);
  await attempts('get');
  session();
}
window.twin = { S, runScenario, reset, newVisit, deliver, guestSays };
init();
})();
