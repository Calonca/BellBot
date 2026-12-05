/* BellBot dev backend: runs the web UI in a desktop browser, without the iPad.
   Real through the server in src/server (node src/index.ts): the concierge as a pi-durable Harness,
   the durable visit state, open voices and Parakeet when their URLs are configured.
   Faked here: local ID reading and assessment, signed IDs, TrueDepth enrollment/verification, Keychain records, reservations.
   Dev controls: press ` (backquote) or the "Dev controls" button to force sensor outcomes.
   Contract: BRIDGE.md. The Keera key stays in the dev server; this file never sees it. */
(() => {
  'use strict';
  const N = window.bellbotNative;
  if (!N || N.backend !== 'dev') return;
  const A = window.BellBotAttempts; // the three-strike rules, shared with the native app: BRIDGE.md
  let emit = () => {};
  // Live trace to the server log (POST /api/dev/trace), batched every 500 ms. voice.level is sampled once a second.
  const traceQueue = []; let traceLevelAt = 0; const traceT0 = performance.now();
  // The page's own views follow these events too (the debug panel's voice flow): a listener is called
  // with (name, payload, ms) as each one is traced. Nothing here waits on it, and a listener cannot break it.
  const traceListeners = new Set();
  window.bellbotTraceSubscribe = (fn) => { if (typeof fn === 'function') traceListeners.add(fn); return () => traceListeners.delete(fn); };
  // concierge.delta carries the whole text so far on every token: traced as the first delta (with ms since
  // the answer was asked for) and the final text once the deltas stop, not once per token.
  let deltaFirst = false, deltaLast = '', deltaTimer = null, answerAt = 0;
  // One traced event: batched for the server log and handed to the page's own listeners as it happens,
  // so a view in the page sees the same names the server does (concierge.first, not every delta).
  // (not `record`: the durable store below has a function of that name, and declarations hoist)
  function traceRecord(name, payload, t) {
    traceQueue.push({ t, name, payload });
    if (traceListeners.size) for (const fn of traceListeners) { try { fn(name, payload, t); } catch (e) { /* a view must not break the trace */ } }
  }
  // The trace goes to the server's log: nothing read from an ID (names, document numbers, MRZ, portraits)
  // and no check-in sheet's HTML is in it. ID events keep their state only.
  const ID_TRACE = /^(?:(?:call|done|fail)\.(?:idtest\.|arrival\.(?:scanID|chooseSignedID|presentStagedID|acceptDemoID))|idtest\.)/;
  function traceSafe(name, payload) {
    if (name === 'arrival.state' && payload) {
      const c = payload.check || {};
      return { reservation: payload.reservation ? { reference: payload.reservation.reference } : null,
        check: { state: c.state, eligible: c.eligible, verdict: c.verdict }, signedID: payload.signedID, demoGuest: !!payload.demoGuest };
    }
    if (name === 'dev.sheet') return { open: !!payload };
    if (ID_TRACE.test(name)) {
      let status;
      try { status = JSON.parse(String(payload && payload.out || '{}')).status; } catch (e) { /* not JSON */ }
      return { ms: payload && payload.ms, status, error: name.startsWith('fail.') ? payload && payload.error : undefined };
    }
    return payload;
  }
  function traceEvent(name, raw) {
    const payload = traceSafe(name, raw);
    const t = Math.round(performance.now() - traceT0);
    if (name === 'voice.speechLevel') return;
    if (name === 'voice.level') { if (t - traceLevelAt < 1000) return; traceLevelAt = t; }
    if (name === 'concierge.delta') {
      const text = String((payload && payload.text) || '');
      if (!deltaFirst || text.length < deltaLast.length) {
        deltaFirst = true;
        traceRecord('concierge.first', { ms: answerAt ? Math.round(performance.now() - answerAt) : null, text: text.slice(0, 80) }, t);
      }
      deltaLast = text;
      clearTimeout(deltaTimer);
      deltaTimer = setTimeout(() => {
        traceRecord('concierge.text', { ms: answerAt ? Math.round(performance.now() - answerAt - 800) : null, text: deltaLast.slice(0, 600) }, Math.round(performance.now() - traceT0));
        deltaFirst = false;
        deltaLast = '';
      }, 800);
      return;
    }
    traceRecord(name, payload, t);
  }
  window.bellbotTrace = traceEvent;
  setInterval(() => {
    if (!traceQueue.length) return;
    const events = traceQueue.splice(0, traceQueue.length);
    // keepalive bodies share a 64 KB budget: a face-check burst (gate.state every 100 ms) went over it and the batch
    // was dropped without a word. Only small batches ride keepalive; a failed batch is retried once.
    const body = JSON.stringify({ events });
    const post = () => fetch('/api/dev/trace', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: body.length < 48000 });
    post().catch(() => setTimeout(() => post().catch(() => {}), 1000));
  }, 500);
  window.addEventListener('error', (e) => traceEvent('page.error', { message: String(e.message), at: e.filename + ':' + e.lineno }));
  window.addEventListener('unhandledrejection', (e) => traceEvent('page.rejection', { message: String(e.reason && e.reason.message || e.reason) }));
  for (const level of ['warn', 'error']) { const orig = console[level].bind(console); console[level] = (...a) => { traceEvent('console.' + level, { text: a.map(String).join(' ').slice(0, 300) }); orig(...a); }; }
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const fail = (msg) => { throw new Error(msg); };
  const OFFLINE = 'The Internet connection appears to be offline.';

  /* ------------------------------------------------------------ settings (non-secret, per browser) */
  const store = {
    get(k, d) { try { const v = localStorage.getItem('bellbot-dev.' + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('bellbot-dev.' + k, JSON.stringify(v)); } catch (e) { /* private window */ } },
  };
  const ctl = Object.assign({ face: 'pass', id: 'normal', check: 'normal', offline: false, mic: 'auto', fakeDownload: false }, store.get('controls', {}));
  const saveCtl = () => store.set('controls', ctl);

  /* ------------------------------------------------------------ server */
  let server = { llm: false, tts: false, stt: false, defaultModel: 'apertus-v1-5-70b' };
  // The browser routes the way the iPad does (WayfinderRouter.explicitLocalAction): a fixed rule
  // list decides the ordinary requests and everything else is conversation. The forced-tool router
  // answered "stay" for both "directions to Basel SBB" and "how is it going", so it is not asked.
  const CITY_PLACE = /\b(sbb|station|airport|museum|m[üu]nster|cathedral|marktplatz|rhine|bridge|old town|basel)\b/i;
  function placeValue(text, place) {
    if (place) return place;
    const s = String(text);
    const m = s.match(/\b(?:to|for|at|in)\s+([^\n]{2,40})$/i)
      || s.match(/\b(?:where(?:'s| is| are)|find|locate|show me)\s+(?:the\s+|a\s+|an\s+)?([^\n]{2,40})$/i);
    return m ? m[1].trim().replace(/[.?!]+$/, '') : '';
  }
  function localRoute(text) {
    const t = String(text || '').trim();
    if (!t) return { kind: 'chat', value: '' };
    const place = (window.FloorPlan && window.FloorPlan.placeFor(t)) || null;
    if (/\b(reservation|booking|my stay|my room|which room|what room|room number|checkout|check-out|check out|late check)\b/i.test(t)) return { kind: 'stay', value: '' };
    if (/\b(ride|taxi|cab|car|chauffeur|driver|transfer|pick me up)\b/i.test(t)) {
      const dest = placeValue(t, place);
      return dest ? { kind: 'ride', value: dest } : { kind: 'clarify', value: 'Where should the car take you?' };
    }
    if (/\b(directions?|walk|walking|route|navigate|take me|bring me|lead me|way to|how (do|can) i get|how to get|which (tram|bus))\b/i.test(t)) {
      const dest = placeValue(t, place);
      const mode = /\b(tram|bus|train|transit|public transport|s-bahn|metro)\b/i.test(t) ? 'transit'
        : /\b(bike|bicycle|cycle|cycling)\b/i.test(t) ? 'bicycle' : /\b(drive|driving)\b/i.test(t) ? 'drive' : 'walk';
      return dest ? { kind: 'navigate', value: dest, mode } : { kind: 'clarify', value: 'Where would you like to go?' };
    }
    if (/\b(nearby|near me|near here|near the hotel|around here|nearest|closest)\b/i.test(t)) {
      const cat = (t.match(/\b(caf[ée]|coffee|restaurant|bar|pharmacy|chemist|atm|bank|supermarket|shop|hospital|bakery)\b/i) || [])[1];
      return { kind: 'nearby', value: cat || 'caf\u00e9' };
    }
    // Naming a place is not a request to see it: "what time is breakfast" is a question.
    if (/\b(where|show me|find|map|locate)\b/i.test(t) && (place || CITY_PLACE.test(t))) {
      return { kind: 'map', value: placeValue(t, place) };
    }
    return { kind: 'chat', value: '' };
  }
  let serverAt = 0; // when /api/dev/status last answered: before that every gate is simply unknown
  const ready = fetch('/api/dev/status').then((r) => r.json()).then((s) => { server = s; serverAt = performance.now(); }).catch(() => {});
  // Speech models warm up after the twin starts (Parakeet ~3.1 s and Kokoro 2.0-2.7 s cold, tens of ms when
  // warm; see the 2026-12-05 traces). The ready bar names every gate the first turn needs: the two speech
  // models, the language model, the audio context and the microphone. Unknown (an older twin) counts as done.
  const speechWarmAt0 = performance.now();
  let speechWatchOn = false;
  async function watchSpeechWarm() {
    if (speechWatchOn) return;
    speechWatchOn = true;
    try {
      await ready;
      if (!serverAt) serverAt = performance.now();
      for (let i = 0; i < 600; i++) {
        const s = server || {};
        const pending = ['sttWarm', 'ttsWarm'].filter((k) => s[k] === 'loading');
        emit('speech.ready', { warm: !pending.length, stt: s.sttWarm || 'unknown', tts: s.ttsWarm || 'unknown', llm: s.llm, sttWarmMs: s.sttWarmMs, ttsWarmMs: s.ttsWarmMs });
        if (!pending.length && s.llm !== 'preparing') {
          traceEvent('models.ready', { ms: Math.round(performance.now() - speechWarmAt0), stt: s.sttWarm, tts: s.ttsWarm, sttWarmMs: s.sttWarmMs, ttsWarmMs: s.ttsWarmMs, llm: s.llm });
          return;
        }
        await sleep(1000);
        try { server = await (await fetch('/api/dev/status')).json(); serverAt = performance.now(); } catch (e) { /* keep the last one */ }
      }
    } finally { speechWatchOn = false; }
  }
  ready.then(watchSpeechWarm);
  // A keyless clone prepares the live model while the page loads, and whisper may still be warming:
  // the copy fetched at load can say "preparing". Only true ever means ready.
  async function watchPreparing() {
    if (server.llm !== 'preparing' && server.stt !== 'preparing' && server.tts !== 'preparing') return;
    await new Promise((resolve) => setTimeout(resolve, 3000));
    await serverStatus();
    watchPreparing();
  }
  ready.then(watchPreparing);
  // /api/dev/status again. The dev server prepares whisper in the background, so the copy fetched at
  // load can still say "preparing" when the guest finally speaks.
  async function serverStatus() {
    try { server = await (await fetch('/api/dev/status')).json(); serverAt = performance.now(); } catch (e) { /* keep the last one */ }
    return server;
  }
  // The gates the page's ready bar draws, in the order the guest meets them. A value the server does not
  // state (an older twin) counts as done; only "loading" and a stated false hold a gate back.
  let micOk = false, micError = '';
  function readyGates() {
    const s = server || {};
    return {
      known: serverAt > 0,
      speech: serverAt > 0 && s.sttWarm !== 'loading' && s.stt !== false,
      voice: serverAt > 0 && s.ttsWarm !== 'loading',
      model: serverAt > 0 && s.llm === true,
      audio: !!ctx && ctx.state === 'running',
      mic: micOk,
      micError,
      sttWarmMs: typeof s.sttWarmMs === 'number' ? s.sttWarmMs : null,
      ttsWarmMs: typeof s.ttsWarmMs === 'number' ? s.ttsWarmMs : null,
    };
  }
  // The microphone opens only once the recogniser, the voice and the model can take the turn: a word
  // said during a cold start must not become "It loaded." as the guest's first question (traces, 2026-12-05).
  async function waitReady(ms = 25000) {
    const t0 = performance.now();
    for (;;) {
      const g = readyGates();
      if (g.speech && g.voice && g.model) return g;
      if (performance.now() - t0 > ms) return g;
      await sleep(500);
      await serverStatus();
    }
  }
  const aborts = new Set();
  async function api(path, body, { cloud = true, signal } = {}) {
    if (cloud && ctl.offline) fail(OFFLINE);
    let r;
    try {
      r = await fetch(path, { method: body ? 'POST' : 'GET', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, signal });
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      fail('The server is not reachable. Start it with: cd src/server && node src/index.ts');
    }
    const data = await r.json().catch(() => ({ ok: false, error: 'The dev server returned an invalid response.' }));
    return data;
  }

  /* ------------------------------------------------------------ durable state (src/server, same origin)
     The server in src/server answers /durable/status and /durable/call itself, on the page's own
     origin: it owns the attempt records and the stay ledger (durable in one SQLite file,
     exactly-once per requestId). It is the only backend there is now; when it does not answer, this
     file keeps the same records as before, in localStorage.
     `durableBackend()` is what the dev panel and app.info report, so a stale localStorage can never
     quietly stand in for a server that is down. */
  // Same origin by default: the page's Content Security Policy allows connect-src 'self', not an
  // arbitrary loopback port, and the server answers /durable/* on the port it serves the page from.
  // `?durable=http://host:port` still points at another process, which needs that origin in the CSP.
  const DURABLE_BASE = String(new URLSearchParams(location.search).get('durable') || store.get('durableUrl', '')).replace(/\/+$/, '');
  const durable = { state: 'probing', url: DURABLE_BASE || 'same origin', store: null, piDurable: null, owns: [], error: null };
  const durableUp = () => durable.state === 'up';
  const durableBackend = () => ({
    live: durableUp() ? 'node' : 'local', state: durable.state, url: durable.url,
    store: durable.store, piDurable: durable.piDurable, owns: durable.owns, error: durable.error,
  });
  let refreshPanel = () => {};
  let requestSeq = 0;
  const newRequestId = () => `web-${Date.now().toString(36)}-${(++requestSeq).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  // One requestId per user action, reused if that action is retried (a scan, a confirmation).
  const actions = new Map();
  function requestIdFor(key) {
    const now = Date.now();
    for (const [k, v] of actions) if (now - v.at > 60000) actions.delete(k);
    if (!actions.has(key)) actions.set(key, { id: newRequestId(), at: now });
    return actions.get(key).id;
  }
  const durableReady = fetch(DURABLE_BASE + '/durable/status', { cache: 'no-store' })
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error('status ' + r.status))))
    .then((s) => {
      if (!s || s.available !== true) throw new Error('not available');
      Object.assign(durable, { state: 'up', store: s.store, piDurable: s.piDurable, owns: s.owns || [], error: null });
    })
    .catch((e) => {
      Object.assign(durable, { state: 'down', error: e.message || 'unreachable' });
      console.info('[dev] no durable service at ' + durable.url + ' (' + durable.error + '): attempt records and the stay ledger stay in localStorage. Start it with: cd src/server && node src/index.ts');
    })
    .finally(() => refreshPanel());
  async function durableCall(method, args) {
    await durableReady;
    if (!durableUp()) fail('The durable service is not running.');
    let r;
    try {
      r = await fetch(DURABLE_BASE + '/durable/call', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ method, args: args || {} }) });
    } catch (e) {
      durable.state = 'down'; durable.error = e.message || 'unreachable'; refreshPanel();
      fail('The durable service stopped answering. Start it with: cd src/server && node src/index.ts, or reload to fall back to localStorage.');
    }
    const body = await r.json().catch(() => null);
    if (!body) fail('The durable service returned an invalid response.');
    if (body.ok !== true) fail(body.error || 'The durable service could not save this step.');
    return body.result;
  }

  /* ------------------------------------------------------------ fixtures (HotelCore) */
  const DIRECTORY = [ // src/robot-sim/GuestDirectory.json, as AppGuestDirectory loads it
    { reference: 'ML-2048', guestName: 'Alex Morgan', documentEnding: '2048', room: 'River View King', roomNumber: '214', nights: 3, nightlyRateCHF: 260 },
    { reference: 'ML-3176', guestName: 'Noa Keller', documentEnding: '7316', room: 'Garden Twin', roomNumber: '212', nights: 2, nightlyRateCHF: 210 },
  ];
  const HOTEL = 'Maison du Rhin';
  // Demo guests the operator added in this browser under their real names: js/demo-guests.js keeps them (localStorage).
  const D = window.BellBotDemoGuests;
  const addedGuests = () => D.added();
  const stays = () => DIRECTORY.concat(addedGuests());
  const lookup = (ref) => stays().find((r) => r.reference === String(ref || '').trim().toUpperCase()) || null;
  const isDemoGuest = (r) => D.isDemo(r);
  /** Operator setup adds a demo guest under their real name (rules and store: js/demo-guests.js). */
  // One directory, on the server (operator.addDemoGuest there): this page only caches it (js/demo-guests.js).
  const addDemoGuest = async (args) => (await D.serverCall('operator.addDemoGuest', args)).stay;
  async function removeDemoGuest(reference) {
    const ref = String(reference || '').toUpperCase();
    if (ledger && ledger.stay.confirmationCode === ref) fail('End this guest’s session first.');
    await D.serverCall('operator.removeDemoGuest', { reference: ref }); // also voids their demo ID
    saveRecord(ref, null); // forgets their face enrollment too
    saveAttempts(ref, null);
    ledgers.delete(ref);
    if (arrival && arrival.reservation && arrival.reservation.reference === ref) resetArrival(true), pushArrival();
  }
  function demoGuestList() {
    backfillDemoIDs().catch(() => {});
    return stays().map((r) => ({ reference: r.reference, guestName: r.guestName, room: r.room, nights: r.nights, language: r.language || 'en',
      demo: isDemoGuest(r), enrolled: !!record(r.reference) }));
  }
  /* Demo IDs: the operator issues one per demo guest in Operator setup (a card with a QR code); the guest scans it
     at step 3. Signed with the demo's fixed, public secret (js/demo-guests.js). */
  const demoIDs = () => D.ids();
  const issueDemoIDFor = (stay) => D.issueID(stay);
  const readDemoID = (token) => D.readID(token, lookup);
  const demoIDCard = (reference) => D.card(reference, lookup);
  // Step 3 for a demo stay, or "Scan ID" with demo IDs issued: the mock camera offers the issued cards.
  const backfillDemoIDs = () => D.backfill();
  async function scanDemoID() {
    await backfillDemoIDs();
    const a = arrival, own = a.reservation && a.reservation.reference;
    // this booking's card first, so the mock camera "sees" the guest's own ID unless another is picked
    const issued = Object.entries(demoIDs()).filter(([ref]) => lookup(ref)).sort(([x], [y]) => (y === own) - (x === own));
    const key = await chooser('Mock ID camera', 'Hold up the demo ID card the hotel gave you.',
      issued.map(([ref]) => ['demo:' + ref, `Demo ID · ${lookup(ref).guestName} · ${ref}`]).concat([['specimen', 'Another ID (specimen card)']]));
    if (!key || a !== arrival) return { status: 'cancelled' };
    if (key === 'specimen') return null;
    const { stay, signedID } = await readDemoID(demoIDs()[key.slice(5)]);
    if (a.reservation && a.reservation.reference !== stay.reference) fail('This demo ID belongs to another booking. Change the booking or call the hotel on +41 61 000 00 00.');
    if (!a.reservation) {
      if (await returning(stay)) return { status: 'returning' };
      a.reservation = stay;
    }
    a.signedID = signedID;
    a.scanned = signedID.passport;
    readPassport(signedID.passport);
    return { status: 'read' };
  }
  const binding = (r) => ({ guestName: r.guestName, bookingReference: r.reference });
  const passportName = (p) => [p.givenName, p.surname].filter(Boolean).join(' ');
  const matches = (r, p) => r.guestName.toLowerCase() === passportName(p).toLowerCase() && p.documentEnding === r.documentEnding;
  const samePassport = (a, b) => !!a && !!b && a.givenName === b.givenName && a.surname === b.surname && a.documentEnding === b.documentEnding;
  const uniqueMatch = (p) => { const m = stays().filter((r) => matches(r, p)); return m.length === 1 ? m[0] : null; };
  // Specimen cards the mock camera can "read" (HelblingSpecimen / DemoPassport fixtures).
  const SPECIMENS = {
    alex: { label: 'Alex Morgan · specimen TST002048', passport: { givenName: 'Alex', surname: 'Morgan', documentEnding: '2048' } },
    noa: { label: 'Noa Keller · specimen TST007316', passport: { givenName: 'Noa', surname: 'Keller', documentEnding: '7316' } },
    sam: { label: 'Sam River · no booking', passport: { givenName: 'Sam', surname: 'River', documentEnding: '2048' } },
    alexSpelling: { label: 'Alex Morgen · name misspelt', passport: { givenName: 'Alex', surname: 'Morgen', documentEnding: '2048' } },
  };
  const SCAN_ERRORS = {
    unreadable: 'The image was unreadable. Please scan the specimen again.',
    notSpecimen: 'Scan a fictional hotel card with the SPECIMEN label visible.',
    expired: 'The specimen dates are invalid or expired.',
  };
  // Hotel-signed IDs (SignedHotelID): valid for 24 h, bound to a reservation, with a portrait.
  const SIGNED_IDS = {
    alex: { label: 'Alex Morgan · ML-2048 · valid', reference: 'ML-2048', valid: true },
    noa: { label: 'Noa Keller · ML-3176 · valid', reference: 'ML-3176', valid: true },
    expired: { label: 'Alex Morgan · ML-2048 · expired', reference: 'ML-2048', valid: false },
    forged: { label: 'Alex Morgan · ML-2048 · other issuer', reference: 'ML-2048', valid: false },
  };
  const ID_REJECTED = 'This ID could not be verified for this booking. Choose a current hotel-signed ID or call the hotel on +41 61 000 00 00.';

  /* ------------------------------------------------------------ Keychain stand-in: enrollments and attempts
     Only flags and counters (no face data exists in the browser). */
  const records = () => store.get('records', {});
  function record(ref) { const r = records()[ref]; return r && r.expiresAt > Date.now() ? r : null; }
  function saveRecord(ref, value) { const all = records(); if (value) all[ref] = value; else delete all[ref]; store.set('records', all); }
  const attemptsAll = () => store.get('attempts', {});
  const saveAttempts = (ref, a) => store.set('attempts', A.write(attemptsAll(), ref, a || null));
  const blocked = (a) => A.blocked(a);
  const guestText = (a) => A.guestText(a);
  /** A stay's record: the durable service's when it is up, localStorage otherwise. Same shape either way. */
  async function attempts(ref) {
    if (!durableUp()) return A.read(attemptsAll(), ref);
    return (await durableCall('arrival.lookup', { reference: ref })).record;
  }
  async function clearAttemptsFor(ref) {
    if (durableUp()) await durableCall('gate.startNewArrival', { reference: ref, requestId: requestIdFor('gate.retryFace:' + ref + ':' + (++scanSeq)) }).catch(() => {});
    else saveAttempts(ref, A.clear());
  }
  /** A.begin: claim the scan under its requestId. */
  async function beginAttempt(ref, requestId) {
    if (!durableUp()) return saveAttempts(ref, A.begin(A.read(attemptsAll(), ref), requestId));
    await durableCall('face.begin', { reference: ref, requestId });
  }
  // Exactly-once: a duplicated reply, or a refused attempt, leaves the stored record as it is.
  async function recordOutcome(ref, outcome, requestId) {
    if (durableUp()) {
      try {
        return (await durableCall('face.begin', { reference: ref, requestId, result: outcome })).record;
      } catch (e) {
        return attempts(ref); // refused (blocked or stale): the stored record is the answer, as in A.record
      }
    }
    try {
      const next = A.record(A.read(attemptsAll(), ref), outcome, requestId).record;
      saveAttempts(ref, next);
      return next;
    } catch (e) {
      return A.read(attemptsAll(), ref);
    }
  }

  /* ------------------------------------------------------------ gate (DepthScanner) */
  const gate = {
    loaded: false, busy: false, enrolled: false, resetting: false, recordUnavailable: false, deskRequired: false,
    checkedInGuest: null, message: 'Register the demo guest to begin.', stage: 'center', stepPercent: 0, progress: 0,
    tracking: false, depthVisible: false,
  };
  let gateQueued = false;
  function pushGate() {
    if (gateQueued) return;
    gateQueued = true;
    queueMicrotask(() => { gateQueued = false; emit('gate.state', { ...gate, checkedInGuest: gate.checkedInGuest && { ...gate.checkedInGuest } }); });
  }
  let signedForGate = null; // the verified signed ID handed over by arrival.confirm
  let scanToken = 0;
  let scanSeq = 0; // identifies one scan for its requestId (stable across a retry of that scan)
  function startArrival() {
    Object.assign(gate, { checkedInGuest: null, enrolled: false, deskRequired: false, recordUnavailable: false, message: 'Find your booking to begin.' });
    signedForGate = null;
    resetArrival(true);
    pushGate();
  }
  function resetTracking() { Object.assign(gate, { stage: 'center', stepPercent: 0, progress: 0, tracking: false, depthVisible: false }); }
  function stop(message) {
    scanToken++;
    gate.resetting = false;
    gate.busy = false;
    resetTracking();
    gate.message = message;
    camera.scanning(false);
    pushGate();
  }
  async function returning(r) { // DepthScanner.returning
    if (gate.busy || gate.resetting || gate.checkedInGuest) return false;
    return setReturningGate(r, await attempts(r.reference));
  }
  function setReturningGate(r, a) {
    if (blocked(a)) { Object.assign(gate, { checkedInGuest: binding(r), deskRequired: true, message: guestText(a) }); pushGate(); return true; }
    if (!record(r.reference)) return false;
    Object.assign(gate, { checkedInGuest: binding(r), enrolled: true, message: 'Verify your enrolled face to open your stay.' });
    pushGate();
    return true;
  }
  async function failAttempt(outcome, requestId) {
    const a = await recordOutcome(gate.checkedInGuest.bookingReference, outcome, requestId);
    gate.deskRequired = blocked(a);
    stop(guestText(a));
  }

  async function faceBegin() {
    const guest = gate.checkedInGuest;
    if (gate.busy || gate.resetting || gate.recordUnavailable || gate.deskRequired || !guest) return;
    const ref = guest.bookingReference;
    const a = await attempts(ref);
    if (blocked(a)) { gate.deskRequired = true; gate.message = guestText(a); pushGate(); return; }
    const enrolledRecord = record(ref);
    if (!enrolledRecord && !(signedForGate && signedForGate.reference === ref && signedForGate.expiresAt > Date.now())) { startArrival(); return; }
    // this scan's attempt: every mutation carries it (exactly-once)
    const requestId = durableUp() ? requestIdFor('face.begin:' + ref + ':' + (++scanSeq)) : crypto.randomUUID();
    try { await beginAttempt(ref, requestId); }
    catch (e) { gate.deskRequired = blocked(a); gate.message = guestText(a) || e.message; pushGate(); return; }
    const token = ++scanToken;
    const live = () => token === scanToken && gate.busy;
    gate.busy = true;
    resetTracking();
    gate.message = 'Waiting for camera permission.';
    pushGate();
    camera.scanning(true);
    await sleep(350); if (!live()) return;
    gate.message = 'Opening the front camera…'; pushGate();
    await sleep(450); if (!live()) return;
    // Simulated ARKit frames: the head-turn guide with the native instructions.
    const outcome = () => camera.outcome || ctl.face;
    gate.tracking = true;
    gate.message = 'Face the camera and hold still for a moment.';
    for (let p = 0; p <= 25; p += 5) { gate.stepPercent = p; pushGate(); await sleep(90); if (!live()) return; }
    gate.stage = 'turn'; gate.message = 'Slowly turn your head a little to either side.';
    for (let p = 25; p <= 65; p += 5) { gate.stepPercent = p; pushGate(); await sleep(90); if (!live()) return; }
    gate.stage = 'returnToCenter'; gate.message = 'Turn back to face the camera.';
    for (let p = 65; p <= 100; p += 5) { gate.stepPercent = p; pushGate(); await sleep(80); if (!live()) return; }
    gate.stage = 'complete';
    if (outcome() === 'liveness') { // no depth: the 35 s deadline (shortened) records a quality failure
      gate.message = 'Face tracked. Waiting for TrueDepth. Keep the front sensor clear.'; pushGate();
      await sleep(2500); if (!live()) return;
      return failAttempt(A.quality(gate.message), requestId);
    }
    gate.depthVisible = true;
    gate.message = 'Hold still with a relaxed expression while the depth samples fill in.';
    for (let s = 1; s <= 12; s++) { gate.progress = s; pushGate(); await sleep(110); if (!live()) return; }
    const result = outcome();
    if (enrolledRecord) { // returning guest: depth template check
      if (result === 'fail') return failAttempt('noMatch', requestId);
      if (result === 'unsure') return failAttempt(A.quality('Hold still after the head turn so the depth samples agree.'), requestId);
      await recordOutcome(ref, 'matched', requestId);
      stop('Guest verified.');
      return openSession(ref, false, true);
    }
    camera.scanning(false);
    gate.message = 'Comparing your live face with the ID portrait on this iPad…'; pushGate();
    await sleep(700); if (!live()) return;
    if (result === 'fail') return failAttempt('noMatch', requestId);
    if (result === 'unsure') return failAttempt(A.quality('The photos were too close to call. Face the camera in even light.'), requestId);
    await recordOutcome(ref, 'matched', requestId);
    // The guest enrolled (consented): keep their face embedding with the stay record, if the browser model
    // is configured, so the arrival screen can recognize them later. Unknown faces are never stored.
    saveRecord(ref, { expiresAt: signedForGate.expiresAt, embedding: await enrollEmbedding(camera.video()) });
    stop('Signed portrait matched. Guest checked in.');
    signedForGate = null;
    gate.enrolled = true;
    pushGate();
    return openSession(ref, false, true);
  }

  /* ------------------------------------------------------------ arrival (PassportCheckInView) */
  let arrival = null;
  function resetArrival(clearReservation) {
    if (arrival && arrival.task) arrival.task.abort();
    const reservation = clearReservation || !arrival ? null : arrival.reservation;
    arrival = { reservation, check: { state: 'idle' }, passport: null, signedID: null, scanned: null, task: null };
    pushArrival();
  }
  function pushArrival() {
    const a = arrival, r = a.reservation, c = a.check;
    const out = { state: c.state };
    if (c.state === 'reading') out.progressText = c.progressText;
    if (c.state === 'failed') out.message = c.message;
    if (c.state === 'assessed') {
      out.verdict = c.verdict; out.issues = c.issues.slice();
      const eligible = confirmable();
      out.eligible = !!eligible;
      if (eligible) out.guestName = r.guestName;
    }
    emit('arrival.state', {
      reservation: r ? { reference: r.reference, guestName: r.guestName, room: r.room, nights: r.nights } : null, check: out,
      signedID: !!(a.signedID && r && a.signedID.reference === r.reference), stagedIDAvailable: !!r && !isDemoGuest(r),
      demoGuest: isDemoGuest(r) ? { guestName: r.guestName } : null,
    });
  }
  function confirmable() {
    const a = arrival, c = a.check;
    return c.state === 'assessed' && c.verdict === 'consistent' && !c.issues.length && a.reservation && matches(a.reservation, a.passport) ? a.reservation : null;
  }
  function deterministicCheck(p, r) {
    const issues = [];
    if (passportName(p).toLowerCase() !== r.guestName.toLowerCase()) issues.push('nameMismatch');
    if (p.documentEnding !== r.documentEnding) issues.push('docNumberMismatch');
    return { verdict: issues.length ? 'inconsistent' : 'consistent', issues };
  }
  async function readPassport(passport) { // PassportAssessmentSession.read
    const r = arrival.reservation;
    if (arrival.task) arrival.task.abort();
    const task = new AbortController();
    arrival.task = task;
    arrival.passport = passport;
    const step = (text) => { if (arrival.task === task) { arrival.check = { state: 'reading', progressText: text }; pushArrival(); } };
    step('Preparing the on-device model…');
    await sleep(400);
    step('Reading booking details…');
    await sleep(300);
    if (arrival.task !== task) return;
    arrival.task = null;
    if (ctl.check === 'missing') {
      arrival.check = { state: 'failed', message: 'Ask the operator to import the offline Apertus 8B model in Operator setup, then retry.' };
    } else if (ctl.check === 'fail') {
      arrival.check = { state: 'failed', message: 'The on-device check could not finish. Retry or ask the operator for help.' };
    } else {
      arrival.check = { state: 'assessed', ...deterministicCheck(passport, r) };
    }
    pushArrival();
  }

  function chooser(title, text, items) { // a dev.sheet with one button per item; resolves the chosen key or null
    return new Promise((resolve) => {
      const html = `<div class="overlay"><div class="dev-sheet" role="dialog" aria-label="${esc(title)}"><h3>${esc(title)}</h3>
        ${text ? `<p>${esc(text)}</p>` : ''}
        ${items.map(([k, label]) => `<button data-act="dev:pick" data-key="${esc(k)}">${esc(label)}</button>`).join('')}
        <button class="cancel" data-act="dev:pick" data-key="">Cancel</button></div></div>`;
      pendingChooser = (key) => { pendingChooser = null; emit('dev.sheet', null); resolve(key || null); };
      emit('dev.sheet', html);
    });
  }
  let pendingChooser = null;
  window.addEventListener('bellbot-dev', (e) => {
    const { name, el } = e.detail || {};
    if (name === 'pick' && pendingChooser) pendingChooser(el && el.dataset.key);
    if (name === 'close') emit('dev.sheet', null);
  });

  async function startSelfie() {
    if (pendingChooser || ledger || gate.checkedInGuest || gate.busy) fail('Return to guest arrival to start a selfie.');
    const specimen = await chooser('Simulated selfie', 'Use the fictional Mira Rhein specimen for this browser demo. The camera stays off.',
      [['mira', 'Use Mira’s specimen ID']]);
    if (specimen !== 'mira') return { status: 'cancelled' };
    const outcome = await chooser('Simulated face check', 'Choose the result of the demo face check.',
      [['match', 'Simulate a match'], ['mismatch', 'Simulate a mismatch']]);
    if (!outcome) return { status: 'cancelled' };
    if (outcome !== 'match') fail('The simulated face did not match Mira’s specimen. Try the selfie demo again.');
    if (ledger || gate.checkedInGuest || gate.busy) fail('Return to guest arrival to start a selfie.');
    openDisposableStay({ guestName: 'Mira Rhein', reference: 'ML-9901', room: 'Basel demo room', nights: 1, nightlyRateCHF: 180 }, false);
    return { status: 'verified' };
  }

  // auto: the guest talks through the check-in. The simulated camera "sees" a steady card and takes the
  // photo by itself after a moment (the iPad's edge guide does this for real: three steady frames).
  function captureSpecimen(initialKey, forced, auto = false) {
    let steady = 0;
    const samples = Object.entries(SPECIMENS).map(([key, specimen]) => [key, specimen.label]).concat([
      ['unreadable', 'Blurry photo'], ['notSpecimen', 'Missing specimen marking'], ['expired', 'Expired specimen'],
    ]);
    let selected = initialKey;
    function show() {
      const person = SPECIMENS[selected]?.passport || SPECIMENS.alex.passport;
      const options = samples.map(([key, label]) =>
        `<button type="button" data-act="dev:fixture" data-key="${key}" aria-pressed="${key === selected}">${esc(label)}</button>`).join('');
      emit('dev.sheet', `<div class="scan-camera" role="dialog" aria-modal="true" aria-label="Capture the photo side of your ID">
        <div class="scan-layout">
          <header class="scan-bar"><button type="button" class="scan-cancel" data-act="dev:pick" data-key=""><span aria-hidden="true">‹</span> Cancel</button>
            <span class="scan-simulation">Simulated camera</span></header>
          <div class="scan-prompt"><span>Photo side only</span><h2>Fit the photo side of your ID inside the frame.</h2></div>
          <div class="scan-field"><div class="scan-guide"><i></i><i></i><i></i><i></i>
            <div class="scan-card" aria-hidden="true">
              <div class="scan-waves"></div><small>Maison du Rhin</small>
              <div class="scan-portrait"></div><strong>${esc(passportName(person))}</strong>
              <span>SPECIMEN</span>
            </div>
          </div></div>
          <footer class="scan-actions">
            ${auto ? '<p class="scan-auto" role="status">Hold it still: the photo is taken when the card is steady.</p>' : ''}
            <button type="button" class="scan-shutter" data-act="dev:pick" data-key="${esc(selected)}"><i aria-hidden="true"></i>Capture photo side</button>
            <details class="scan-samples"><summary>Demo samples</summary><div>${forced ? `<p>${esc(SCAN_ERRORS[forced])}</p>` : ''}${options}</div></details>
          </footer>
        </div></div>`);
    }
    return new Promise((resolve) => {
      function selectFixture(e) {
        const { name, el } = e.detail || {};
        if (name === 'fixture' && samples.some(([key]) => key === el?.dataset.key)) {
          selected = el.dataset.key;
          show();
          armSteady();
          document.querySelector('.scan-samples summary')?.focus();
        }
      }
      window.addEventListener('bellbot-dev', selectFixture);
      function armSteady() {
        if (!auto) return;
        clearTimeout(steady);
        steady = setTimeout(() => { if (pendingChooser === done) done(selected); }, 2500);
      }
      const done = (key) => {
        clearTimeout(steady);
        window.removeEventListener('bellbot-dev', selectFixture);
        pendingChooser = null;
        emit('dev.sheet', null);
        resolve(key || null);
      };
      pendingChooser = done;
      show();
      armSteady();
      document.querySelector('.scan-shutter')?.focus();
    });
  }

  async function scanID(args = {}) {
    const a = arrival;
    const forced = ctl.id !== 'normal' ? ctl.id : null;
    if (pendingChooser) fail('Finish the current capture first.');
    if (!forced && (isDemoGuest(a.reservation) || (!a.reservation && addedGuests().length))) {
      const r = await scanDemoID();
      if (r) return r;
    }
    const defaultKey = a.reservation?.reference === 'ML-3176' ? 'noa' : 'alex';
    const key = await captureSpecimen(defaultKey, forced, !!args.autoCapture);
    if (!key || a !== arrival) return { status: 'cancelled' };
    const error = forced || (SCAN_ERRORS[key] ? key : null);
    if (error) {
      const stay = a.reservation;
      if (stay && error === 'unreadable') { // HybridArrival.scanID: an unusable capture is one attempt on the stay
        const requestId = durableUp() ? requestIdFor('arrival.scanID:' + stay.reference + ':' + (++scanSeq)) : crypto.randomUUID();
        try { await beginAttempt(stay.reference, requestId); } catch (e) { /* already blocked */ }
        const at = await recordOutcome(stay.reference, A.quality(SCAN_ERRORS[error]), requestId);
        if (blocked(at) && await returning(stay)) return { status: 'returning' };
        fail(guestText(at) || SCAN_ERRORS[error]);
      }
      fail(SCAN_ERRORS[error]);
    }
    const passport = SPECIMENS[key].passport;
    const stay = a.reservation || uniqueMatch(passport);
    if (!stay) fail('We couldn’t identify a single booking from this ID. Enter your booking reference or call the hotel on +41 61 000 00 00.');
    if (!a.reservation) {
      if (await returning(stay)) return { status: 'returning' };
      a.reservation = stay;
    }
    a.scanned = passport;
    // The staged demo ID on the iPad is used when it matches the scanned card (bellbot-demo-guest.bellbotid = Alex Morgan).
    if (stay.reference === 'ML-2048' && samePassport(passport, SPECIMENS.alex.passport)) a.signedID = signed('alex');
    readPassport(passport);
    return { status: 'read' };
  }
  function signed(key) {
    const s = SIGNED_IDS[key], r = lookup(s.reference);
    return { reference: r.reference, passport: { givenName: r.guestName.split(' ')[0], surname: r.guestName.split(' ').slice(1).join(' '), documentEnding: r.documentEnding }, expiresAt: Date.now() + 24 * 3600e3 };
  }
  function importID(key) {
    const a = arrival, stay = a.reservation;
    if (!stay) return;
    a.signedID = null;
    const s = SIGNED_IDS[key];
    if (!s.valid || s.reference !== stay.reference) { pushArrival(); fail(ID_REJECTED); }
    const verified = signed(key);
    if (a.scanned && !samePassport(a.scanned, verified.passport)) { pushArrival(); fail('The scanned document details differ from the signed ID. Please visit reception.'); }
    a.signedID = verified;
    if (a.check.state === 'assessed' && samePassport(a.passport, verified.passport)) return pushArrival();
    readPassport(verified.passport);
  }

  /* ------------------------------------------------------------ reservations (ReservationStore, in memory) */
  const ZONE = 'Europe/Zurich';
  const parts = (ms) => Object.fromEntries(new Intl.DateTimeFormat('en-GB', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZone: ZONE }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  const offset = (ms) => { const p = parts(ms); return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000; };
  function zurichMidnight(y, m, d) { const wall = Date.UTC(y, m - 1, d); let t = wall - offset(wall); return wall - offset(t); }
  function startOfDay(ms) { const p = parts(ms); return zurichMidnight(+p.year, +p.month, +p.day); }
  function addDays(ms, n) { const p = parts(ms); return zurichMidnight(+p.year, +p.month, +p.day + n); }
  const fmtDate = new Intl.DateTimeFormat('en-CH', { dateStyle: 'medium', timeZone: ZONE });
  const fmtTime = new Intl.DateTimeFormat('en-CH', { dateStyle: 'medium', timeStyle: 'short', timeZone: ZONE });
  const fmt = (ms, time) => (time ? fmtTime : fmtDate).format(new Date(ms));
  const ERR = {
    invalidCheckout: 'Choose a future checkout after check-in, within a 28-night stay.', sameCheckout: 'That is already your checkout date.',
    invalidPickup: 'Choose a future pickup during your stay, including checkout day.', invalidDestination: 'Enter a destination of 1 to 100 characters on one line.',
    carOutsideStay: 'Your car pickup falls after this checkout. Change or cancel the car first.', missingCar: 'There is no car reservation to cancel.',
    sameCar: 'This pickup and destination are already booked.', staleProposal: 'Your reservation has changed. Review the current details and try again.',
    unavailable: 'The reservation file is unavailable. Please try again.',
  };
  const ledgers = new Map(); // by booking reference: survives "End session", not a page reload
  let ledger = null; // the open session's { snap, revision }
  let localOnly = false;
  const proposals = new Map();
  function freshLedger(r) {
    const day = startOfDay(Date.now());
    return { revision: 1, stay: { guestName: r.guestName, hotelName: HOTEL, roomName: r.room, confirmationCode: r.reference, checkIn: day, checkOut: addDays(day, r.nights), nightlyRateCHF: r.nightlyRateCHF }, car: null };
  }
  const iso = (ms) => new Date(ms).toISOString();
  function seedOfLedger() {
    const { stay } = ledger;
    return { guestName: stay.guestName, hotelName: stay.hotelName, roomName: stay.roomName, confirmationCode: stay.confirmationCode, checkIn: iso(stay.checkIn), checkOut: iso(stay.checkOut), nightlyRateCHF: stay.nightlyRateCHF };
  }
  /* In durable mode the service owns the ledger; this mirror keeps the local shape so
     snapshot(), the session.opened payload and every guard above need no second code path. */
  function adopt(s) {
    if (!ledger || !s || !s.stay || s.stay.confirmationCode !== ledger.stay.confirmationCode) return;
    const st = s.stay;
    ledger.stay = { ...st, checkIn: Date.parse(st.checkIn), checkOut: Date.parse(st.checkOut) };
    ledger.car = s.car ? { pickup: Date.parse(s.car.pickup), destination: s.car.destination, fareCHF: s.car.fareCHF } : null;
    ledger.revision++;
  }
  const stayIsDurable = () => durableUp() && !!ledger && !localOnly;
  async function seedDurableStay(ref) {
    if (!stayIsDurable()) return;
    adopt(await durableCall('stay.snapshot', { reference: ref, stay: seedOfLedger(), requestId: requestIdFor('stay.snapshot:' + ref) }));
  }
  async function staySnapshot() {
    if (!stayIsDurable()) return snapshot();
    adopt(await durableCall('stay.snapshot', { reference: ledger.stay.confirmationCode, requestId: requestIdFor('stay.snapshot:' + ledger.stay.confirmationCode) }));
    return snapshot();
  }
  async function proposeStay(args) {
    if (!stayIsDurable()) return propose(args);
    const key = 'stay.propose:' + ledger.stay.confirmationCode + ':' + ledger.revision + ':' + JSON.stringify(args);
    return durableCall('stay.propose', { reference: ledger.stay.confirmationCode, ...args, requestId: requestIdFor(key) });
  }
  async function confirmStay(args) {
    if (!stayIsDurable()) return confirm(args);
    adopt(await durableCall('stay.confirm', { reference: ledger.stay.confirmationCode, id: args.id, requestId: requestIdFor('stay.confirm:' + ledger.stay.confirmationCode + ':' + args.id) }));
    return snapshot();
  }
  function snapshot() {
    if (!ledger) fail(ERR.unavailable);
    const { stay, car } = ledger;
    return { stay: { ...stay, checkIn: iso(stay.checkIn), checkOut: iso(stay.checkOut) }, car: car && { pickup: iso(car.pickup), destination: car.destination, fareCHF: car.fareCHF } };
  }
  function validate(change, cur) {
    const now = Date.now();
    if (change.kind === 'checkout') {
      const d = change.date;
      if (!(d > startOfDay(now) && d > cur.stay.checkIn && d <= addDays(cur.stay.checkIn, 28))) fail(ERR.invalidCheckout);
      if (d === cur.stay.checkOut) fail(ERR.sameCheckout);
      if (cur.car && cur.car.pickup >= addDays(d, 1)) fail(ERR.carOutsideStay);
    } else if (change.kind === 'car') {
      const c = change.car;
      if (!c.destination || [...c.destination].length > 100 || new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]').test(c.destination)) fail(ERR.invalidDestination);
      if (!(c.pickup > now && c.pickup >= cur.stay.checkIn && c.pickup < addDays(cur.stay.checkOut, 1))) fail(ERR.invalidPickup);
      if (cur.car && cur.car.pickup === c.pickup && cur.car.destination === c.destination && cur.car.fareCHF === c.fareCHF) fail(ERR.sameCar);
    } else if (!cur.car) fail(ERR.missingCar);
  }
  function propose(args) {
    if (!ledger) fail(ERR.unavailable);
    const cur = ledger, stay = cur.stay;
    let change, title, detail;
    if (args.kind === 'checkout') {
      const t = Date.parse(args.date);
      if (!Number.isFinite(t)) fail(ERR.invalidCheckout);
      change = { kind: 'checkout', date: startOfDay(t) };
      validate(change, cur);
      const nights = Math.round((change.date - stay.checkIn) / 86400e3);
      title = 'Change checkout';
      detail = `${fmt(stay.checkOut)} → ${fmt(change.date)}. ${nights} nights at CHF ${stay.nightlyRateCHF} per night. Room total CHF ${nights * stay.nightlyRateCHF}.`;
    } else if (args.kind === 'car') {
      const pickup = Date.parse(args.pickup);
      if (!Number.isFinite(pickup)) fail(ERR.invalidPickup);
      change = { kind: 'car', car: { pickup, destination: String(args.destination || '').trim(), fareCHF: 85 } };
      validate(change, cur);
      title = cur.car ? 'Change car reservation' : 'Book a car';
      detail = `From ${stay.hotelName} to ${change.car.destination} on ${fmt(pickup, true)} (Basel time). Fixed fare CHF 85.`;
    } else if (args.kind === 'cancelCar') {
      if (!cur.car) fail(ERR.missingCar);
      change = { kind: 'cancelCar' };
      title = 'Cancel car reservation';
      detail = `Cancel the pickup to ${cur.car.destination} on ${fmt(cur.car.pickup, true)} (Basel time). Cancellation fee CHF 0.`;
    } else fail('Unknown change.');
    const id = crypto.randomUUID();
    proposals.set(id, { change, revision: cur.revision });
    return { id, title, detail };
  }
  function confirm({ id }) {
    const p = proposals.get(id);
    if (!ledger || !p) fail(ERR.staleProposal);
    proposals.delete(id);
    if (p.revision !== ledger.revision) fail(ERR.staleProposal);
    validate(p.change, ledger);
    if (p.change.kind === 'checkout') ledger.stay.checkOut = p.change.date;
    else if (p.change.kind === 'car') ledger.car = { ...p.change.car };
    else ledger.car = null;
    ledger.revision++;
    return snapshot();
  }
  let sessionModel = null;
  /// True once the operator picked a model here; until then the twin follows its default.
  let choseModel = false;
  let visitEpoch = 0;
  // takeover: a face match opens the stay even when a guest chat is still open (a recognised guest who asked to
  // check in by voice): that chat's ledger gives way, the voice and conversation stay up.
  async function openSession(ref, sampleChat = false, takeover = false) {
    if (ledger && takeover) ledger = null;
    if (ledger) return;
    sessionFaceVerified = !sampleChat; // every other caller opens after a face match (check-in, verify, recognition)
    const r = lookup(ref);
    if (!ledgers.has(ref)) ledgers.set(ref, freshLedger(r));
    ledger = ledgers.get(ref);
    proposals.clear();
    const epoch = ++visitEpoch;
    // A returning guest resumes the durable ledger; on a fresh stay the seeded facts are what
    // the payload below already computed.
    if (stayIsDurable()) await seedDurableStay(ref).catch((e) => console.warn('[dev] durable stay seed failed:', e.message));
    if (!ledger || visitEpoch !== epoch) return;
    emit('session.opened', { snapshot: snapshot(), guest: binding(r), localOnly: false, sampleChat, demoGuest: isDemoGuest(r) });
  }
  function openDisposableStay(r, sampleChat) {
    if (ledger) return;
    if (gate.busy || gate.resetting) stop('Scan ended.');
    resetArrival(true);
    ledger = freshLedger(r);
    localOnly = true;
    sessionModel = defaultSessionModel();
    voiceStop();
    voice.useHotelSpeech = false;
    proposals.clear();
    sessionFaceVerified = !sampleChat; // the selfie demo's simulated face match
    emit('session.opened', { snapshot: snapshot(), guest: binding(r), localOnly, sampleChat });
  }

  /* ------------------------------------------------------------ models (BellBotModel, BellBotCatalog) */
  const KEERA = ['apertus-v1-5-8b', 'apertus-v1-5-70b', 'apertus-v1-5-8b-thinking', 'apertus-v1-5-70b-thinking'];
  let catalog = KEERA.slice();
  const models = { refreshing: false, error: null };
  function keeraLabel(id) {
    if (!KEERA.includes(id)) return id;
    return `Apertus 1.5 ${/(^|-)8b/.test(id) ? '8B' : '70B'}${id.includes('thinking') ? ' Thinking' : ''}`;
  }
  function modelsState() {
    const local = [
      { id: 'local:mini', name: 'Apertus Mini', short: 'Mini', label: 'Apertus Mini', pickerLabel: 'Apertus Mini · On the iPad only', available: false, cloud: false },
      { id: 'local:eightB', name: 'Apertus v1.5 8B BellBot-tuned', short: '8B', label: 'Apertus v1.5 8B BellBot-tuned', pickerLabel: 'Apertus v1.5 8B BellBot-tuned IQ3_M · On the iPad only · Default', default: true, quantization: 'IQ3_M', available: false, cloud: false },
    ];
    const cloud = catalog.map((id) => ({ id: 'cloud:' + id, name: keeraLabel(id), short: keeraLabel(id), label: keeraLabel(id), pickerLabel: keeraLabel(id) + (ctl.offline ? ' · Cloud offline' : ' · Keera cloud'), available: !ctl.offline, cloud: true }));
    const all = localOnly ? local : local.concat(cloud);
    // The default model is decided once, in defaultSessionModel(); the twin only mirrors it.
    if (!sessionModel || !all.some((m) => m.id === sessionModel)) sessionModel = defaultSessionModel();
    return { models: all, selected: sessionModel, refreshing: models.refreshing, error: models.error, forcedOffline: ctl.offline };
  }
  /* The default models: the iPad fetches Apertus v1.5 8B by itself while the hotel sets up and the
     guest registers. A browser cannot install one, so this replays the same progress so the line on
     the welcome screen and the row in Operator setup can be reviewed here. */
  // The default set, named once, mirroring DefaultModels in the app.
  const DEFAULT_MODEL = { id: 'apertus-v1.5-8b-text', title: 'Apertus v1.5 8B', short: '8B', repo: 'Colby/apertus-v1.5-8b-text-Q4_K_M-GGUF', total: 5059027136 };
  // The guest voice downloads through the same machinery on the iPad, so it gets a row of its own.
  const VOICE_MODEL = { id: 'kokoro-guest-voice', title: 'Kokoro guest voice', short: 'Voice', repo: 'hexgrad/Kokoro-82M', total: 167772160, detail: 'Reads replies aloud on this iPad.' };
  const downloads = { ready: false, voiceReady: false, done: 0, voiceDone: 0, total: DEFAULT_MODEL.total, timer: null };
  // One place decides the twin's default model, mirroring DefaultModels.selection in the app:
  // the 8B is the declared default, and the browser runs it only once the simulated download lands.
  // A configured Keera model stands in for it only because a browser cannot run an on-device one.
  const defaultSessionModel = () => (!localOnly && server.llm === true && catalog.includes(server.defaultModel))
    ? 'cloud:' + server.defaultModel
    : 'local:eightB';
  function downloadsState() {
    // A browser runs Apertus on Keera and fetches nothing; the progress is only replayed on request (dev controls).
    if (!ctl.fakeDownload) return { models: [] };
    const state = downloads.ready ? 'ready' : downloads.timer ? 'downloading' : 'waiting';
    const voiceState = downloads.voiceReady ? 'ready' : downloads.timer ? 'downloading' : 'waiting';
    return { models: [{ ...DEFAULT_MODEL, detail: 'Reads the ID at check-in on this iPad.',
      done: downloads.ready ? downloads.total : downloads.done, state },
      { ...VOICE_MODEL, done: downloads.voiceReady ? VOICE_MODEL.total : downloads.voiceDone, state: voiceState }] };
  }
  function startDefaultDownload() {
    if (downloads.ready || downloads.timer) return;
    downloads.timer = setInterval(() => {
      downloads.done = Math.min(downloads.total, downloads.done + downloads.total / 40);
      downloads.voiceDone = Math.min(VOICE_MODEL.total, downloads.voiceDone + VOICE_MODEL.total / 8);
      if (downloads.voiceDone >= VOICE_MODEL.total) downloads.voiceReady = true;
      if (downloads.done >= downloads.total) {
        downloads.ready = true;
        clearInterval(downloads.timer);
        downloads.timer = null;
        // The app switches onto the default model it just fetched; so does the twin.
        emit('models.state', modelsState());
      }
      emit('models.downloads', downloadsState());
    }, 700);
    emit('models.downloads', downloadsState());
  }

  function cloudModel(id) {
    if (localOnly) fail('Demo guest chat uses on-device Apertus on the iPad. In this browser, open Guest services to explore the map, stay or rides.');
    const m = String(id || sessionModel || '');
    if (!m.startsWith('cloud:')) fail('On-device Apertus runs only on the iPad. Choose a Keera model.');
    if (ctl.offline) fail(OFFLINE);
    return m.slice(6);
  }

  /* ------------------------------------------------------------ concierge */
  function cancelConcierge() { for (const c of aborts) c.abort(); aborts.clear(); }

  /* ------------------------------------------------------------ free-form answers, streamed (the live tiers) */
  // One turn through src/server's live tiers (agent/tiers.ts), as NDJSON: Tier 1's deltas (d) start
  // the voice on the first clause; Tier 2's decision; and when the turn delegates, Tier 3's durable
  // job: progress lines, a hold line after 8 s, and its answer spoken by Tier 1 as the next line (r).
  // The turn resolves when the live reply is done; the job's part of the stream carries on in the
  // background, survives barge-in and later turns, and is only stopped by "never mind".
  let answerRun = null;
  // Full duplex: the reply playing now (its sentences and how many were heard), and the last one the
  // guest cut off. A backchannel during a reply is no turn; a real interruption sends what was heard.
  let replying = null, lastReply = null, cutByGuest = false;
  const BACKCHANNEL = /^\s*(m+h?m+|h+m+|uh[- ]?huh|mhm|yeah|yes|yep|yup|ja|oui|si|ok(ay)?|right|sure|i see|cool|great|nice|alright|all right|got it|aha|ah|oh|wow|really|good)[\s.!?,]*$/i;
  // Pure filler ("Mm-hmm.", "Mhm", "Hm.", "Uh-huh") is never a turn, whether or not a reply is playing:
  // it only says the guest is listening, and answered it becomes the previous reply said again (#138).
  // The bare acknowledgements above are a backchannel only while a reply is still playing.
  const FILLER = /^\s*(m+|mhm+|mm+[- ]hmm+|h+h*m*|uh[- ]?huh|ah+|aha)[\s.!?,…]*$/i;
  const replyActive = () => !!replying;
  let pendingJob = null;          // the job still working for this guest; sent with every turn
  // Every job this guest still has (running, or answered and resumable), newest last: the server routes a segment
  // to one of them (a status question, a follow-up into it) or starts a new one beside them.
  let liveJobs = [];
  const touchJob = (id) => { liveJobs = liveJobs.filter((x) => x !== id).concat(id).slice(-4); };
  const knownAnswers = [];        // what Tier 3 already told the guest: Tier 1 states it as fact
  // The conversation, durably on the server (src/server/src/durable/turns.ts): its id is minted here and kept in
  // localStorage, so a reloaded page asks GET /api/dev/transcript for it and rebuilds the chat, the jobs and the
  // flow view. It lives as long as the stay or visitor session: a reload restores it whatever the time. The session's
  // end (session.end, departure, the visitor idle timeout, checkout) ends it, and the server deletes its rows
  // (POST /api/dev/conversation/end); the server's TTL sweep deletes one left abandoned.
  // Per tab (sessionStorage), not per browser: two tabs are two guests with two conversations, and a reload of a
  // tab still restores its own. localStorage made a second tab adopt the first one's conversation.
  const tabStore = {
    get(k, d) { try { const v = sessionStorage.getItem('bellbot-dev.' + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { sessionStorage.setItem('bellbot-dev.' + k, JSON.stringify(v)); } catch (e) { /* private window */ } }
  };
  let convo = tabStore.get('conversation', null); // { id, at, visitor, reference, parkedAt? }
  // A page that goes hidden ends the visit (app.phase background, as on the iPad). A reload goes hidden too, so the
  // conversation is parked, not ended: the page that loads next restores it. A parked one replaced by a new session
  // without a reload (the page came back and a new guest started) is ended then.
  const SAFE_ID = /^[A-Za-z0-9._:-]{1,80}$/;
  const mintId = (p) => p + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  let lastTurnId = null; // the last server turn this page opened: a reply the page makes for it is recorded on it
  function endConversation(id, reason) {
    if (!id || !SAFE_ID.test(String(id))) return;
    traceEvent('conversation.end', { conversation: id, reason });
    fetch('/api/dev/conversation/end', { method: 'POST', headers: { 'Content-Type': 'application/json' }, keepalive: true,
      body: JSON.stringify({ conversation: id, reason }) }).catch(() => {});
  }
  function conversationId() {
    if (convo && convo.parkedAt) { endConversation(convo.id, 'replaced'); convo = null; }
    if (!convo || !SAFE_ID.test(String(convo.id))) { convo = { id: mintId('c'), at: Date.now(), visitor: !ledger, reference: ledger ? ledger.stay.confirmationCode : '' }; }
    convo.at = Date.now();
    tabStore.set('conversation', convo);
    return convo.id;
  }
  // A reply the page made itself (tour, lost key, a check-in step, a route answer): recorded so the transcript is what
  // the guest heard and saw. Check-in records carry the step and fixed copy only (app.js decides what to send).
  function recordPage({ kind, said = '', reply = '', step = '', value = '', onTurn = false } = {}) {
    if (localOnly || ctl.offline) return;
    const body = { id: mintId('p'), conversation: conversationId(), kind, said: String(said || ''), reply: String(reply || ''), step: String(step || ''), value: String(value || ''),
      ...(onTurn && lastTurnId ? { turnId: lastTurnId } : {}) };
    traceEvent('page.record', { kind, step, onTurn: !!body.turnId });
    // One at a time, so the record keeps the order the guest saw (a step's words before the prompt they caused).
    recordChain = recordChain.then(() => fetch('/api/dev/turn/page', { method: 'POST', headers: { 'Content-Type': 'application/json' }, keepalive: true, body: JSON.stringify(body) })).catch(() => {});
  }
  let recordChain = Promise.resolve();
  // The flow view's own events, not the server log: a restored turn was traced when it happened.
  const traceLocal = (name, payload) => { for (const fn of traceListeners) { try { fn(name, payload, Math.round(performance.now() - traceT0)); } catch (e) { /* a view */ } } };
  const claimedJobs = new Set();  // a job's answer is spoken once, by whichever stream gets it first
  let lastReadAloud = false;
  // First clause as soon as it ends (a comma will do once there are a few words), then sentences.
  function cutClauses(run, pending, final) {
    let m;
    if (!run.sentences.length && !run.firstCut && (m = pending.match(/^([\s\S]{12,}?[,;:.!?])\s+([\s\S]*)$/))) {
      run.firstCut = true; run.sentences.push(m[1].trim()); pending = m[2];
    }
    while ((m = pending.match(/^([\s\S]*?[.!?])\s+([\s\S]*)$/))) { if (m[1].trim()) run.sentences.push(m[1].trim()); pending = m[2]; }
    if (final && pending.trim()) { run.sentences.push(pending.trim()); pending = ''; }
    return pending;
  }
  async function readNdjson(response, onEvent) {
    const reader = response.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) { let e = null; try { e = JSON.parse(line); } catch (err) { /* one bad line */ } if (e) onEvent(e); }
      }
    }
  }
  /** The loudest the microphone has been since the last turn: a cheap near/far proxy for the triage. */
  let lastLevel = 0;
  // The kiosk's cheap signals for one segment (src/server/src/agent/tiers.ts `SegmentSignals`): the last camera
  // look if it is recent, how long ago BellBot stopped speaking, how loud the room was. Empty when nothing is
  // known, and the server then treats the segment as addressed, as before the triage.
  function segmentSignals() {
    const out = {};
    const look = recognizer.look;
    if (look && Date.now() - look.at < 4000) {
      out.faces = look.faces; out.facing = look.facing; out.near = look.near; out.known = look.known;
    }
    if (lastSpokeAt) out.sinceBotMs = Math.round(performance.now() - lastSpokeAt);
    if (lastLevel > 0) out.loud = Math.round(lastLevel * 100) / 100;
    return Object.keys(out).length ? out : null;
  }
  async function conciergeAnswer({ text, history, booking, keyState, indoor, screen, turnId: given }) {
    // The turn's id is known before anything waits, so a page reply recorded for this turn never lands on the last one.
    const turnId = SAFE_ID.test(String(given || '')) ? given : mintId('t');
    lastTurnId = turnId;
    if (ctl.offline || localOnly) fail(OFFLINE);
    await ready;
    if (!server.llm) fail('Enter a valid Keera API key.');
    const ctrl = new AbortController();
    aborts.add(ctrl);
    // The turn's identity: minted here, kept across a retry, and sent so the server dedupes it (no second run, no second job).
    const run = { text: '', sentences: [], spoken: 0, speaker: null, done: false, ctrl, firstCut: false, turnId };
    const switched = langSwitch;
    langSwitch = null;
    const alt = heardAlt;
    heardAlt = '';
    answerAt = performance.now();
    deltaFirst = false;
    answerRun = run;
    guestTurns += 1;
    let liveDone, liveFailed;
    const live = new Promise((res, rej) => { liveDone = res; liveFailed = rej; });
    const interrupted = lastReply && lastReply.truncated && !lastReply.sent ? { spoken: lastReply.spoken, unsaid: lastReply.unsaid } : null;
    const interruptedTurnId = interrupted && lastReply.turnId ? lastReply.turnId : null;
    if (interrupted) lastReply.sent = true;
    // The segment carries what the kiosk already knows for free: the last camera look, the time since BellBot
    // last spoke, how loud the room was. The server triages "was this said to me?" with them (agent/tiers.ts).
    const segment = segmentSignals();
    // A switch the speech recognition proposed goes with its old language: the server's decision model confirms or keeps it.
    const body = { tiers: true, text, history: (history || []).slice(-6), lang: guestLang, ...(switched && switched.to === guestLang ? { langFrom: switched.from, ...(switched.unsure ? { langSure: false } : {}) } : {}), ...(alt ? { heardAlt: alt } : {}), known: knownAnswers.slice(-3), duringReply: replyActive(), ...(booking ? { booking, reference: booking.reference } : {}), ...(keyState ? { keyState } : {}),
      ...(indoor && indoor.place ? { indoor: { place: String(indoor.place), name: String(indoor.name || indoor.place) } } : {}),
      ...(screen && screen.kind ? { screen: { kind: String(screen.kind), value: String(screen.value || ''), waiting: !!screen.waiting } } : {}),
      ...(segment ? { segment } : {}), ...(interrupted ? { interrupted } : {}), ...(interruptedTurnId ? { interruptedTurnId } : {}), ...(pendingJob ? { job: pendingJob } : {}), ...(liveJobs.length ? { jobs: liveJobs.slice() } : {}), pageDelivers: true,
      turnId, conversation: conversationId() };
    traceEvent('turn.id', { turnId, conversation: body.conversation, retry: !!given, ...(pendingMic ? { mic: pendingMic } : {}) });
    pendingMic = '';
    // A dropped connection is retried with the same turnId: the server attaches to the running turn or replays the
    // finished one, so the retry never starts a second model run or a second job. A cancel is never retried.
    const open = async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          const res = await fetch('/api/dev/answer', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctrl.signal });
          if (!res.ok || !res.body) { const j = await res.json().catch(() => ({})); throw Object.assign(new Error(j.error || 'Keera couldn’t answer right now.'), { final: true }); }
          return res;
        } catch (e) {
          if (e.name === 'AbortError' || e.final || attempt >= 3) throw e;
          traceEvent('turn.retry', { turnId, attempt: attempt + 1, error: String(e.message || e) });
          await sleep(400 * 2 ** attempt);
        }
      }
    };
    (async () => {
      let r;
      try {
        r = await open();
      } catch (e) { aborts.delete(ctrl); run.done = true; if (run.speaker) run.speaker.end(); return liveFailed(e.name === 'AbortError' ? new Error('Cancelled.') : e); }
      let pending = '', isLive = true;
      // A retried stream starts again from the turn's first line: words already shown are skipped, not repeated.
      let again = '', replaying = false;
      const endLive = () => {
        if (!isLive) return;
        isLive = false;
        pending = cutClauses(run, pending, true);
        run.done = true;
        feedAnswer(run);
        // From here on the stream is the job's: a new turn's cancel must not cut it.
        aborts.delete(ctrl);
        liveDone({ text: run.text.trim(), ...(run.ignored ? { ignored: true, reason: run.ignored } : {}), ...(run.key ? { key: run.key } : {}), ...(run.indoor ? { indoor: run.indoor } : {}) });
        pumpSpeech();
      };
      const onLine = (e) => {
          if (e.t === 'd') {
            if (!isLive) return;
            if (replaying) {
              again += e.text;
              if (again.length <= run.text.length) return;
              e = { ...e, text: again.slice(run.text.length) };
              replaying = false;
            }
            run.text += e.text; pending += e.text;
            if (answerRun === run) emit('concierge.delta', { text: run.text });
            pending = cutClauses(run, pending, false);
            feedAnswer(run);
          } else if (e.t === 'ignored') {
            // Said to someone else (side talk) or not speech: no reply, no line, no job. A reply that had
            // already started (a triage that landed after the window) is cut here.
            run.ignored = e.reason;
            // Room talk ("This is a little bit slow" between German questions) never switches the session language.
            if (switched && guestLang === switched.to) {
              guestLang = switched.from;
              traceEvent('voice.language', { from: switched.to, to: switched.from, reverted: true, reason: e.reason, turnId });
            }
            if (run.spoken > 0 || run.sentences.length) stopPlayback();
            emit('concierge.ignored', { reason: e.reason });
          } else if (e.t === 'lang') {
            // The decision model read the proposed switch: an unclear fragment or a filler keeps the guest's language.
            if (e.lang && e.lang !== guestLang) guestLang = e.lang;
            traceEvent('voice.language', { from: e.heard, to: e.lang, confirmed: e.lang === e.heard, by: e.by, turnId });
          } else if (e.t === 'key') {
            // The decision model labelled a room-key turn (get, lost, broken): the page acts on it and the guest's state.
            run.key = e.value || 'get';
            if (run.spoken > 0 || run.sentences.length) stopPlayback();
            traceEvent('concierge.key', e);
          } else if (e.t === 'indoor') {
            // The guest's yes or no to the walk the page offered: the page walks or closes the floor plan on it.
            run.indoor = e.action;
            traceEvent('concierge.indoor', e);
          } else if (e.t === 'live-done') endLive();
          else if (e.t === 'decision') emit('concierge.decision', e);
          else if (e.t === 'models') emit('concierge.models', e);
          else if (e.t === 'route') { traceEvent('concierge.route', e); emit('concierge.route', e); }
          else if (e.t === 'job') {
            if (e.action === 'started') jobStarted(e.id);
            if (e.action === 'resumed') jobResumed(e.id);
            if (e.action === 'started' || e.action === 'steered' || e.action === 'resumed') { pendingJob = e.id; touchJob(e.id); }
            if (e.action === 'cancelled') { jobCancelled(e.id); liveJobs = liveJobs.filter((x) => x !== e.id); }
            emit('concierge.job', e);
          } else if (e.t === 'progress' && e.say) queueProgress(e.id, e.say, e.text);
          else if (e.t === 'job-done') jobDone(e.id, e.status);
          else if (e.t === 'dbg') traceLocal('job.dbg', e);
          // The map tool fired (a job's place, or the guest asked to see it): the page shows it.
          else if (e.t === 'show') { traceEvent('concierge.show', e); emit('concierge.show', e); }
          // The screen state machine's transition for this turn (keep, replace, hold, close): the page applies it.
          else if (e.t === 'state') { traceEvent('concierge.state', e); emit('concierge.state', e); }
          else if (e.t === 'checkin') { dropJobsForCheckin(); emit('concierge.checkin', e); }
      };
      try {
        await readNdjson(r, onLine);
      } catch (e) {
        // Closed: the guest spoke, or the page cancelled. A connection lost before the live reply finished is
        // resumed under the same turnId (attached or replayed by the server).
        if (isLive && !ctrl.signal.aborted) {
          try {
            traceEvent('turn.retry', { turnId, attempt: 'stream', error: String(e.message || e) });
            const again2 = await open();
            replaying = true; again = '';
            await readNdjson(again2, (ev) => { if (ev.t !== 'models') onLine(ev); });
          } catch (err) { /* gone for good: the turn is durable, a reload restores it */ }
        }
      }
      endLive();
      if (pendingJob && jobsById.get(pendingJob)?.state === 'running') watchJob(pendingJob);
    })();
    return live;
  }

  /* ------------------------------------------------------------ one speech queue */
  // Everything BellBot says after the live reply goes through here: the job's waiting lines and its answer.
  // The live reply (acknowledgement included) is the guest's turn and always goes first; a queued item
  // plays only when the floor is free (the guest is not speaking, no turn is being answered, nothing plays)
  // and has stayed free for a short pause. An answer cut by the guest or by a new live reply comes back
  // at the next pause ("as I was saying"); one whose job was cancelled or replaced by a newer job is
  // dropped; a waiting line that went stale is dropped. Nothing is said twice (claimedJobs).
  const ANSWER_GAP_MS = 600, PROGRESS_GAP_MS = 400, PROGRESS_STALE_MS = 4000;
  const RESUME = { en: 'So, as I was saying.', de: 'Also, wie gesagt.', fr: 'Donc, comme je disais.', it: 'Dunque, dicevo.' };
  // Spoken when a job fails, in the session language like every line the guest hears (the server's FALLBACK_LINE).
  const JOB_FALLBACKS = { en: 'I couldn\'t put a good answer together just now. Reception can help you with that.',
    it: 'Non sono riuscito a mettere insieme una buona risposta. La reception può aiutarla.',
    fr: 'Je n\'ai pas pu préparer une bonne réponse. La réception peut vous aider.',
    de: 'Ich konnte gerade keine gute Antwort zusammenstellen. Die Rezeption hilft Ihnen gerne weiter.' };
  const speech = { items: [], cur: null, timer: null };
  const jobsById = new Map();     // id -> { id, turnAt, state: running|ready|spoken|cancelled|dropped, startedAt }
  let guestTurns = 0, floorBusyAt = 0;
  const BUSY_STATES = ['recording', 'transcribing', 'recorded', 'speaking', 'preparingSpeech'];
  const liveBusy = () => !!(answerRun && (!answerRun.done || answerRun.speakerPending));
  const floorTaken = () => ['recording', 'transcribing', 'recorded'].includes(voice.state) || !!playback || liveBusy();
  function jobStarted(id) {
    // A new job while an older answer still waits: the guest moved to a new request, the old answer is stale.
    // Several jobs can be alive at once: a new one no longer supersedes the others; each answer is told in turn.
    if (!jobsById.has(id)) jobsById.set(id, { id, turnAt: guestTurns, state: 'running', startedAt: performance.now() });
    pumpSpeech();
  }
  // A finished job continued with a follow-up on its own conversation: its next answer is a new one to tell.
  function jobResumed(id) {
    claimedJobs.delete(id);
    speech.items = speech.items.filter((x) => x.jobId !== id);
    jobsById.set(id, { id, turnAt: guestTurns, state: 'running', startedAt: performance.now() });
    pumpSpeech();
  }
  function jobCancelled(id) {
    const j = jobsById.get(id);
    if (j) j.state = 'cancelled';
    if (pendingJob === id) pendingJob = null;
    pumpSpeech();
  }
  // The voice check-in takes the floor: every job admitted before it is dropped, queued, running or ready, so no
  // answer or waiting line is spoken over its prompts (a job that finishes later stays dropped: jobDone needs running).
  function dropJobsForCheckin() {
    const gone = [];
    for (const j of jobsById.values()) if (j.state === 'running' || j.state === 'ready') { j.state = 'dropped'; gone.push(j.id); }
    if (pendingJob && !jobsById.has(pendingJob)) gone.push(pendingJob);
    pendingJob = null;
    liveJobs = liveJobs.filter((x) => !gone.includes(x));
    if (speech.cur && speech.cur.jobId && gone.includes(speech.cur.jobId)) stopPlayback();
    traceEvent('speech.checkin.drop', { jobs: gone });
    pumpSpeech();
  }
  function jobDone(id, status) {
    if (pendingJob === id) pendingJob = null;
    const j = jobsById.get(id) || { id, turnAt: guestTurns, state: 'running', startedAt: performance.now() };
    jobsById.set(id, j);
    if (j.state !== 'running' || claimedJobs.has(id)) return;
    if (status === 'cancelled') { j.state = 'cancelled'; return; }
    claimedJobs.add(id);
    j.state = 'ready';
    traceEvent('speech.ready', { id, status, ms: Math.round(performance.now() - j.startedAt) });
    const item = { kind: 'answer', prio: 2, jobId: id, at: performance.now(), text: '', fetched: false, resumes: 0, prefix: 0, start: 0,
      run: { sentences: [], spoken: 0, speaker: null, done: false, firstCut: false } };
    if (status !== 'done') { const fb = JOB_FALLBACKS[guestLang] || JOB_FALLBACKS.en; item.fetched = true; item.text = fb; item.run.sentences.push(fb); item.run.done = true; emit('concierge.next', { id, text: fb, final: true }); }
    speech.items = speech.items.filter((x) => !(x.kind === 'progress' && x.jobId === id));
    speech.items.push(item);
    pumpSpeech();
  }
  function queueProgress(id, say, step) {
    const j = jobsById.get(id);
    if (!j || j.state !== 'running') return;
    traceEvent('speech.progress', { id, say, step, ms: Math.round(performance.now() - j.startedAt) });
    emit('concierge.next', { id, text: say, progress: true });
    speech.items = speech.items.filter((x) => !(x.kind === 'progress' && x.jobId === id));
    speech.items.push({ kind: 'progress', prio: 1, jobId: id, at: performance.now(), text: say });
    pumpSpeech();
  }
  // The answer's words, phrased by the live model when it is about to be said: "By the way, about …" when
  // the guest has spoken since they asked, "I've looked into it: …" when not.
  async function fetchAnswer(item) {
    if (item.fetched) return;
    item.fetched = true;
    const j = jobsById.get(item.jobId);
    const moved = !!j && guestTurns > j.turnAt;
    const t0 = performance.now();
    let pending = '';
    try {
      const r = await fetch('/api/dev/deliver', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: item.jobId, lang: guestLang, moved, ...(convo ? { conversation: convo.id } : {}) }) });
      if (!r.ok || !r.body) throw new Error('deliver ' + r.status);
      await readNdjson(r, (e) => {
        if (e.t !== 'r') return;
        if (!item.text) traceEvent('speech.answer.first', { id: item.jobId, moved, ms: Math.round(performance.now() - t0) });
        item.text += e.text;
        pending = cutClauses(item.run, pending + e.text, false);
        feedAnswer(item.run);
        emit('concierge.next', { id: item.jobId, text: item.text.trim() });
      });
      pending = cutClauses(item.run, pending, true);
    } catch (e) {
      if (!item.text) { const fb = JOB_FALLBACKS[guestLang] || JOB_FALLBACKS.en; item.text = fb; item.run.sentences.push(fb); }
    }
    item.run.done = true;
    feedAnswer(item.run);
    knownAnswers.push(item.text.trim());
    emit('concierge.next', { id: item.jobId, text: item.text.trim(), final: true });
    pumpSpeech();
  }
  function itemAlive(item) {
    const j = jobsById.get(item.jobId);
    if (item.kind === 'answer') return !j || (j.state !== 'cancelled' && j.state !== 'dropped');
    return !!j && j.state === 'running' && performance.now() - item.at < PROGRESS_STALE_MS;
  }
  function pumpSpeech() {
    clearTimeout(speech.timer);
    speech.timer = null;
    const before = speech.items.length;
    speech.items = speech.items.filter(itemAlive);
    if (speech.items.length < before) traceEvent('speech.drop', { n: before - speech.items.length });
    if (speech.cur || !speech.items.length) return;
    const now = performance.now();
    if (floorTaken()) { floorBusyAt = now; speech.timer = setTimeout(pumpSpeech, 150); return; }
    speech.items.sort((x, y) => y.prio - x.prio || x.at - y.at);
    const item = speech.items[0];
    // The words are written while the pause settles, but not in the first instant: a turn that has just been
    // transcribed is about to start, and it decides whether this is "by the way".
    if (item.kind === 'answer' && !item.fetched && now - floorBusyAt >= 250) fetchAnswer(item);
    else if (item.kind === 'answer' && !item.fetched) { speech.timer = setTimeout(pumpSpeech, 260 - (now - floorBusyAt)); return; }
    const wait = (item.kind === 'answer' ? ANSWER_GAP_MS : PROGRESS_GAP_MS) - (now - floorBusyAt);
    if (wait > 0) { speech.timer = setTimeout(pumpSpeech, wait); return; }
    speech.items.shift();
    playItem(item);
  }
  function playItem(item) {
    speech.cur = item;
    const j = jobsById.get(item.jobId);
    if (!lastReadAloud || !serverVoice(guestLang)) {
      // Text only: the line is already in the chat.
      if (item.kind === 'answer' && j) j.state = 'spoken';
      speech.cur = null;
      return pumpSpeech();
    }
    traceEvent('speech.play', { kind: item.kind, id: item.jobId, resumed: item.resumes > 0, ms: j ? Math.round(performance.now() - j.startedAt) : undefined });
    const speaker = streamSpeaker({ onClose: (heard) => itemClosed(item, heard) });
    if (item.kind === 'progress') { speaker.push(item.text); speaker.end(); return; }
    item.prefix = 0;
    // "As I was saying" only when part of it was heard; an answer cut in its first words starts again.
    if (item.resumes > 0 && item.run.spoken > 0) { speaker.push(RESUME[guestLang] || RESUME.en); item.prefix = 1; }
    item.start = item.run.spoken;
    item.run.speaker = speaker;
    feedAnswer(item.run);
  }
  function itemClosed(item, heard) {
    if (speech.cur === item) speech.cur = null;
    if (item.kind === 'answer') {
      item.run.speaker = null;
      const j = jobsById.get(item.jobId);
      const done = Math.max(0, heard.done - item.prefix);
      if (item.run.done && item.start + done >= item.run.sentences.length) {
        if (j) j.state = 'spoken';
        traceEvent('speech.answer.spoken', { id: item.jobId, ms: j ? Math.round(performance.now() - j.startedAt) : undefined });
      } else {
        // Cut before the end: what was heard and what was not, recorded like a live reply's cut (once per cut).
        const heardTo = item.start + done, all = item.run.sentences;
        const cut = { jobId: item.jobId, n: item.resumes, spoken: all.slice(0, heardTo).join(' '), unsaid: all.slice(heardTo).join(' ') + (item.run.done ? '' : ' …'), ...(convo ? { conversation: convo.id } : {}) };
        traceEvent('speech.answer.truncated', { id: item.jobId, n: item.resumes, heard: heardTo, of: all.length });
        fetch('/api/dev/turn/truncated', { method: 'POST', headers: { 'Content-Type': 'application/json' }, keepalive: true, body: JSON.stringify(cut) }).catch(() => {});
      }
      if (!(item.run.done && item.start + done >= item.run.sentences.length) && item.resumes < 2 && (!j || (j.state !== 'cancelled' && j.state !== 'dropped'))) {
        // Cut before the end (the guest spoke, or a live reply took the floor): the rest comes back later.
        item.run.spoken = item.start + done;
        item.resumes += 1;
        item.at = performance.now();
        speech.items.push(item);
        traceEvent('speech.answer.cut', { id: item.jobId, heard: done, of: item.run.sentences.length });
      }
    }
    floorBusyAt = performance.now();
    pumpSpeech();
  }
  // A job whose stream closed before it finished (the page reloaded the stream, or it failed): ask after it.
  const watching = new Set();
  async function watchJob(id) {
    if (watching.has(id)) return;
    watching.add(id);
    try {
      for (let i = 0; i < 180; i++) {
        await new Promise((r) => setTimeout(r, 700));
        const known = jobsById.get(id);
        if (claimedJobs.has(id) || (known && known.state !== 'running')) return;
        const j = await fetch('/api/dev/job?id=' + encodeURIComponent(id) + (convo ? '&conversation=' + encodeURIComponent(convo.id) : '')).then((r) => r.json()).catch(() => null);
        if (!j || !j.ok || j.job.status === 'running') continue;
        return jobDone(id, j.job.status);
      }
    } finally { watching.delete(id); }
  }
  // A reloaded page: the conversation from the server's turn journal (GET /api/dev/transcript). It rebuilds the chat
  // lines app.js shows, this page's job list (so status, follow-up and resume reach the restored jobs), the answers
  // already told, and the flow view's history. A job still running is watched again; one that finished while the page
  // was away is told now, once; one already delivered is not told again.
  let restored = null;
  let fetched = null; // the transcript conversation.restorable already read, so the restore does not read it twice
  const readTranscript = (id) => fetch('/api/dev/transcript?conversation=' + encodeURIComponent(id), { cache: 'no-store' }).then((r) => r.json());
  async function restoreTranscript() {
    if (!convo || !SAFE_ID.test(String(convo.id))) return null;
    if (restored && restored.conversation === convo.id) return restored;
    let t = fetched && fetched.conversation === convo.id ? fetched : null;
    fetched = null;
    if (!t) {
      try { t = await readTranscript(convo.id); }
      catch (e) { return null; }
    }
    if (!t || !t.ok) return null;
    const jobs = new Map((t.jobs || []).map((j) => [j.id, j]));
    const lines = [];
    for (const item of t.items || []) {
      if (item.kind === 'answer') {
        lines.push({ guest: false, text: item.text, jobId: item.jobId, answered: true, truncated: item.truncated || null });
        claimedJobs.add(item.jobId);
        knownAnswers.push(item.text);
        traceLocal('answer.restored', { id: item.jobId, text: item.text });
        continue;
      }
      const turn = item.turn;
      // A page exchange (tour, lost key, check-in step) and a page reply on a server turn show what the page said.
      if (turn.text) lines.push({ guest: true, text: turn.text, aside: !!turn.ignored, spoken: true });
      const reply = turn.page ? turn.page.reply : turn.reply;
      if (reply && !turn.ignored) lines.push({ guest: false, text: reply.trim(), truncated: turn.truncated || null, interrupted: turn.interrupted || '', ...(turn.page ? { page: turn.page.kind } : {}) });
      const lastJob = turn.jobs[turn.jobs.length - 1];
      traceLocal('turn.restored', { ...turn, jobId: lastJob ? lastJob.id : '', jobStatus: lastJob && jobs.get(lastJob.id) ? jobs.get(lastJob.id).status : '' });
      // The flow view's job transcript, as the job's conversation stored it (tool calls, thinking, retries, the end).
      for (const j of turn.jobs) {
        const stored = jobs.get(j.id);
        if (stored && Array.isArray(stored.log) && !stored.replayed) { stored.replayed = true; for (const e of stored.log) traceLocal('job.dbg', { id: j.id, e }); }
      }
      for (const j of turn.jobs) {
        if (j.action === 'cancelled') { liveJobs = liveJobs.filter((x) => x !== j.id); continue; }
        touchJob(j.id);
      }
    }
    while (knownAnswers.length > 6) knownAnswers.shift();
    for (const [id, j] of jobs) {
      if (j.status === 'cancelled') { liveJobs = liveJobs.filter((x) => x !== id); jobsById.set(id, { id, turnAt: guestTurns, state: 'cancelled', startedAt: performance.now() }); continue; }
      const told = claimedJobs.has(id) && j.delivered >= 1 + (j.followups || []).length;
      jobsById.set(id, { id, turnAt: guestTurns, state: told ? 'spoken' : 'running', startedAt: performance.now() });
      if (j.status === 'running') { pendingJob = id; watchJob(id); }
      else if (!told) { claimedJobs.delete(id); setTimeout(() => jobDone(id, j.status), 1500); }
    }
    traceEvent('turn.restored', { conversation: convo.id, turns: (t.items || []).filter((i) => i.kind === 'turn').length, jobs: jobs.size, running: [...jobs.values()].filter((j) => j.status === 'running').map((j) => j.id) });
    restored = { conversation: convo.id, lines, jobs: [...jobs.values()] };
    return restored;
  }
  function feedAnswer(run) {
    if (!run.speaker) return;
    while (run.spoken < run.sentences.length) run.speaker.push(run.sentences[run.spoken++]);
    if (run.done) run.speaker.end();
  }
  function speakAnswer() {
    lastReadAloud = true;
    const run = answerRun;
    if (!run) return;
    // The live reply holds the floor until its audio ends: the speech queue waits for it.
    run.speakerPending = true;
    run.speaker = streamSpeaker({ turnId: run.turnId, onClose: () => { run.speakerPending = false; floorBusyAt = performance.now(); pumpSpeech(); } });
    feedAnswer(run);
    return run.speaker.finished;
  }
  function dropAnswer() { if (answerRun) { answerRun.ctrl.abort(); answerRun = null; } }
  async function keeraCall(path, body) {
    const c = new AbortController();
    aborts.add(c);
    try {
      await ready;
      const res = await api(path, body, { signal: c.signal });
      if (!res.ok) fail(res.error || 'Keera returned an invalid response.');
      return res;
    } catch (e) {
      if (e.name === 'AbortError') fail('Cancelled.');
      throw e;
    } finally { aborts.delete(c); }
  }

  /* ------------------------------------------------------------ live reload (browser only) */
  // Reloads the page when a web file changes on disk, unless the guest is mid-sentence or BellBot is talking.
  (() => {
    let seen = null;
    setInterval(async () => {
      try {
        const { version } = await (await fetch('/api/dev/version', { cache: 'no-store' })).json();
        if (seen === null) seen = version;
        else if (version !== seen && voice.state === 'idle') location.reload();
      } catch (e) { /* server restarting */ }
    }, 1000);
  })();

  /* ------------------------------------------------------------ voice (WayfinderVoice) */
  const voice = { state: 'idle', useHotelSpeech: false };
  const voiceStatus = () => ({ state: voice.state, useHotelSpeech: voice.useHotelSpeech, hotelSpeechAvailable: !localOnly && !!(server.tts && server.stt),
    // Always listening needs a real microphone: the typed stand-in would pop its sheet after every turn.
    autoListen: !localOnly && ctl.mic !== 'typed' && !!navigator.mediaDevices && !!window.MediaRecorder,
    // the guest's language, as speech recognition last heard it (the hotel video's narration follows it)
    language: guestLang });
  // When BellBot last stopped talking: the segment triage reads it as sinceBotMs (a guest right after a reply
  // is likely answering; one long after it is likely talking to someone else).
  let lastSpokeAt = 0;
  function setVoice(state) {
    if (state === 'recording' && voice.state !== 'recording') voice.since = performance.now();
    if (state !== 'speaking' && state !== 'preparingSpeech' && (voice.state === 'speaking' || voice.state === 'preparingSpeech')) lastSpokeAt = performance.now();
    if (BUSY_STATES.includes(state) || BUSY_STATES.includes(voice.state)) floorBusyAt = performance.now();
    voice.state = state;
    emit('voice.state', voiceStatus());
    if (speech.items.length && !speech.cur) pumpSpeech();
  }
  // A turn starts on an empty buffer: what the microphone heard while nobody was speaking (standby, a
  // finished reply) is not the guest's words. The stream and its meter stay open, so nothing is reopened.
  function freshRecorder(r) {
    if (!r || !r.capture) return;
    if (r.capture.trim) r.capture.trim(0);
    r.sent = 0;
    r.from = 0;
    r.partialLang = '';
    r.lidTurn = '';
    r.spoke = false;
    r.speechMs = 0;
    r.startedAt = performance.now();
  }
  let rec = null, playback = null, voiceAttempt = 0;
  function voiceStop() {
    voiceAttempt++;
    if (rec?.cancelTranscript) rec.cancelTranscript();
    ducked = null;
    if (rec) { if (rec.meter) rec.meter(); clearInterval(rec.partials); rec.capture && rec.capture.stop(); rec.stream && rec.stream.getTracks().forEach((t) => t.stop()); clearTimeout(rec.timer); rec = null; }
    if (playback) { playback.stop(); playback = null; }
    if (voice.state !== 'idle') setVoice('idle');
  }
  // Full duplex: one microphone stream for the whole conversation. It keeps listening while BellBot
  // thinks and speaks (echo cancellation keeps BellBot's own voice out), so the guest can interrupt.
  function stopPlayback() {
    voiceAttempt++;
    ducked = null;
    if (playback) { playback.stop(); playback = null; }
  }
  const micAlive = () => rec && !rec.typed && rec.stream && rec.stream.active && rec.capture;
  // Debug hooks exist only with ?debug or while the debug panel is open, never as globals on the guest page.
  const DEBUG_URL = new URLSearchParams(location.search).has('debug');
  const BARGE_ENERGY = new URLSearchParams(location.search).get('bargeEnergy') !== '0'; // ?bargeEnergy=0: Silero-only, for A/B
  const debugOn = () => DEBUG_URL || !!document.querySelector('#cameraDebug[open]');
  if (DEBUG_URL) window.bellbotVoiceDebug = () => ({ state: voice.state, rec: !!rec, active: !!(rec && rec.stream && rec.stream.active), samples: rec && rec.capture ? rec.capture.samples() : -1, spoke: !!(rec && rec.spoke), playback: !!playback, ducked: !!ducked, attempt: voiceAttempt });
  // Barge-in in two steps: the reply goes silent on the first voiced frames (about 64 ms of speech),
  // and only 250 ms of speech makes it an interruption. A cough or a breath un-ducks it where it was.
  let ducked = null;
  /* Echo-aware barge-in. The iPad's speaker feeds the microphone: echoCancellation removes most of it, but
     not all, so the VAD used to hear BellBot's own voice and ducked the reply 150-400 ms after it started
     and un-ducked it 250-350 ms later, over and over: the guest heard the reply pump in volume (#143).
     Two cheap guards, both relative to what is playing, not absolute:
       · the reply has to have been audible for ECHO_GUARD_MS before its own onset can count (the first
         300 ms of a clip is the part echo cancellation and the room take longest to settle), and
       · speech only counts as the guest's when the microphone is louder than the level the output was
         last measured at: BellBot's own echo never is, a guest talking over it is. The reference level is
         written by the playback tap (tapNode) when it runs, and moves with the clip's gain otherwise. */
  const ECHO_GUARD_MS = 300;
  // What reaches the microphone from the speaker, relative to the clip's own level: echo cancellation leaves
  // the residual far below what plays, so a frame 10 dB under the playing clip is BellBot, not the guest.
  const ECHO_RESIDUAL = 0.32; // -10 dB
  let playbackFrom = 0;       // when the current reply became audible (0: nothing playing)
  const echoReference = () => {
    const c = playback && playback.clip ? playback.clip() : null;
    if (!c || !c.started || c.stopped || ducked) return 0; // nothing audible: any speech is the guest's
    return (c.rms || 0) * ECHO_RESIDUAL;
  };
  const mark = (name, detail) => { try { performance.mark('bb:' + name, { detail }); } catch (e) { /* old WebKit */ } };
  // The reply is never ducked (owner): a duck muted BellBot for 100-300 ms on its own echo or a cough and chopped
  // words and numbers out of the reply. Only a confirmed barge-in stops it. ?duck=1 brings the duck back for A/B.
  const DUCK = new URLSearchParams(location.search).get('duck') === '1';
  function duckPlayback(by = 'voice') {
    if (!DUCK) return;
    if (ducked || !playback) return;
    const c = playback.clip ? playback.clip() : null;
    ducked = { clip: null, hold: null, synth: false };
    // A clip already playing is ramped down and keeps its place (a paused element used to click on resume).
    if (c && c.started && !c.stopped) { c.duck(); ducked.clip = c; }
    else { try { if (speechSynthesis.speaking) { speechSynthesis.pause(); ducked.synth = true; } } catch (e) { /* none */ } }
    mark('barge-stop', { by });
  }
  function unduckPlayback() {
    if (!ducked) return;
    const d = ducked;
    ducked = null;
    if (d.clip && playback && playback.clip && playback.clip() === d.clip) d.clip.unduck();
    if (d.hold && playback && playback.clip && playback.clip() === d.hold) { d.hold.start(); if (voice.state === 'preparingSpeech') setVoice('speaking'); }
    if (d.synth) try { speechSynthesis.resume(); } catch (e) { /* none */ }
    mark('barge-undo');
  }
  // A clip that is ready while the reply is ducked waits for the un-duck instead of starting.
  const heldByDuck = (clip) => { if (!ducked) return false; ducked.hold = clip; return true; };

  /* ------------------------------------------------------------ TTS playback (WebAudio)
     Kokoro writes a 24 kHz mono WAV; the iPad's audio runs at 44.1 or 48 kHz. An <audio> element resamples
     the clip itself and starts it on an arbitrary sample at full gain, so the first sample (never exactly 0)
     and the resampling smear around it reach the speaker as a click, and every sentence after the first
     starts on top of the previous one's cut tail: that was the crackle at the start of a reply (#138).
     decodeAudioData resamples the clip to the context's own rate, and every clip here starts and stops on a
     short linear ramp; a duck is a ramp too, never an instant gain jump. */
  let ctx = null;
  const CLIP_RAMP = 0.01; // 10 ms: long enough to kill the click, short enough to be inaudible
  // ?audiodebug=1 (or localStorage bellbot-dev.audiodebug = '1'): trace every clip and keep what was played.
  const AUDIODEBUG = new URLSearchParams(location.search).has('audiodebug')
    || (() => { try { return store.get('audiodebug', false) === true; } catch (e) { return false; } })();
  let clipSeq = 0, lastClipEnd = 0, ctxState = '';
  function audioContext() {
    if (!ctx) {
      ctx = new (window.AudioContext || window.webkitAudioContext)();
      // One line for the device: the rate the clips are decoded to decides how they are resampled.
      traceEvent('audio.ctx', { rate: ctx.sampleRate, base: ctx.baseLatency, out: ctx.outputLatency, state: ctx.state });
      ctxState = ctx.state;
      emit('audio.state', { state: ctx.state, rate: ctx.sampleRate });
      ctx.onstatechange = () => { traceEvent('audio.ctx', { state: ctx.state, rate: ctx.sampleRate }); ctxState = ctx.state; emit('audio.state', { state: ctx.state, rate: ctx.sampleRate }); };
    }
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
      // No gesture needed: Chromium lets a page that is capturing (camera or microphone) start its audio, so
      // captureUnlocksAudio() resumes this once the arrival camera opens. A touch is only a fallback.
      document.addEventListener('pointerdown', () => { if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {}); }, { capture: true, passive: true, once: true });
      document.addEventListener('keydown', () => { if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {}); }, { capture: true, once: true });
    }
    return ctx;
  }
  // Chromium's autoplay policy exempts a document that is capturing: once getUserMedia has resolved, a
  // suspended AudioContext resumes and new ones start running, with no user activation (measured in Helium
  // --headless=new without --autoplay-policy, 2026-12-05; it stays allowed after the stream stops). The
  // arrival camera opens at load, so the reply voice is ready before anyone stands there.
  function captureUnlocksAudio() { try { const c = audioContext(); if (c.state === 'suspended') c.resume().catch(() => {}); } catch (e) {} }
  /* Dev capture: a ScriptProcessor tap on the reply's gain nodes collects what was actually played (up to
     10 s per reply) and POSTs it, plus the first raw /api/tts WAV of that reply, to /api/dev/audio, which
     writes .build-voice/audio-debug/reply-<stamp>-<turnId>.played.wav and .raw.wav (git-ignored). The guest's own
     microphone turn is kept too, as guest-<stamp>-<id>.wav (16 kHz mono, exactly what /api/stt heard), so a live
     session becomes a labelled evaluation set (scripts/lang-eval). Names never repeat: an earlier session's
     turn-N files were overwritten by the next session's turn-N. Opt-in: only with ?audiodebug=1, local only. */
  const tap = { node: null, chunks: [], samples: 0, recording: false, turn: 0, raw: null, name: '' };
  const debugStamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
  let pendingMic = '';
  function keepGuestAudio(wav) {
    if (!AUDIODEBUG || !wav) return '';
    const name = 'guest-' + debugStamp() + '-' + mintId('m').slice(2) + '.wav';
    void postAudio(name, wav);
    traceEvent('audio.guest', { file: '.build-voice/audio-debug/' + name, bytes: wav.size || wav.byteLength || 0 });
    return (pendingMic = name);
  }
  function tapNode() {
    if (!AUDIODEBUG) return null;
    const ac = audioContext();
    if (tap.node) return tap.node;
    const proc = ac.createScriptProcessor(4096, 1, 1);
    proc.onaudioprocess = (e) => {
      if (!tap.recording) return;
      const d = e.inputBuffer.getChannelData(0);
      if (tap.samples >= ac.sampleRate * 10) return;
      tap.chunks.push(new Float32Array(d));
      tap.samples += d.length;
    };
    const sink = ac.createGain();
    sink.gain.value = 0; // keeps the processor pulled, adds no sound
    proc.connect(sink); sink.connect(ac.destination);
    tap.node = proc;
    return proc;
  }
  function wavFromFloats(chunks, rate) {
    const n = chunks.reduce((s, c) => s + c.length, 0);
    const pcm = new Uint8Array(44 + n * 2), dv = new DataView(pcm.buffer);
    const str = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); str(8, 'WAVEfmt ');
    dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
    dv.setUint32(24, rate, true); dv.setUint32(28, rate * 2, true); dv.setUint16(32, 2, true);
    dv.setUint16(34, 16, true); str(36, 'data'); dv.setUint32(40, n * 2, true);
    let o = 44;
    for (const c of chunks) for (let i = 0; i < c.length; i++, o += 2) dv.setInt16(o, Math.max(-1, Math.min(1, c[i])) * 32767, true);
    return pcm;
  }
  const postAudio = (name, body) => fetch('/api/dev/audio?name=' + encodeURIComponent(name), { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body }).catch(() => {});
  function tapStart(turnId) {
    if (!AUDIODEBUG) return;
    tap.chunks = []; tap.samples = 0; tap.recording = true; tap.turn = ++clipSeq; tap.raw = null;
    tap.name = 'reply-' + debugStamp() + '-' + String(turnId || 'clip' + tap.turn).replace(/[^a-zA-Z0-9-]/g, '').slice(0, 40);
  }
  function tapFlush() {
    if (!AUDIODEBUG || !tap.recording) return;
    tap.recording = false;
    const rate = ctx ? ctx.sampleRate : 0;
    const turn = tap.turn;
    if (tap.chunks.length && tap.samples > 0) void postAudio(`${tap.name}.played.wav`, wavFromFloats(tap.chunks, rate));
    if (tap.raw) void postAudio(`${tap.name}.raw.wav`, tap.raw);
    traceEvent('audio.capture', { turn, file: '.build-voice/audio-debug/' + tap.name, ms: Math.round(1000 * tap.samples / (rate || 1)), raw: !!tap.raw });
    tap.chunks = []; tap.samples = 0;
  }
  // What a decoded clip looks like on its own: head and tail peaks, DC offset, clipping (all in one pass).
  function clipStats(buffer) {
    const d = buffer.getChannelData(0);
    const win = Math.min(d.length, Math.round(buffer.sampleRate * 0.01));
    let headPeak = 0, headRms = 0, headDc = 0, tailPeak = 0, peak = 0, clipped = 0, all = 0;
    for (let i = 0; i < win; i++) { const v = d[i]; headPeak = Math.max(headPeak, Math.abs(v)); headRms += v * v; headDc += v; if (Math.abs(v) >= 1) clipped++; }
    for (let i = Math.max(0, d.length - win); i < d.length; i++) tailPeak = Math.max(tailPeak, Math.abs(d[i]));
    for (let i = 0; i < d.length; i++) { const v = d[i], a = Math.abs(v); if (a > peak) peak = a; if (a >= 0.99) clipped++; all += v * v; }
    const r3 = (x) => Math.round(x * 1000) / 1000;
    return { headPeak: r3(headPeak), headRms: r3(Math.sqrt(headRms / Math.max(1, win))), headDc: r3(headDc / Math.max(1, win)),
      tailPeak: r3(tailPeak), peak: r3(peak), clipped, rms: r3(Math.sqrt(all / Math.max(1, d.length))) };
  }
  // A clip is decoded once: a reply's sentences are played once, and the URL is revoked after.
  function decodeClip(url) {
    const ac = audioContext();
    const t0 = performance.now();
    return fetch(url).then((r) => r.arrayBuffer()).then((b) => {
      // Read everything from the bytes BEFORE decoding: decodeAudioData detaches (empties) the ArrayBuffer,
      // and a DataView on it afterwards throws, which left the reply stuck in "preparing voice".
      // The source rate is in the WAV's own fmt chunk: kokoro writes 24000, the context runs at 44100/48000.
      const bytes = b.byteLength;
      const srcRate = bytes > 28 ? new DataView(b).getUint32(24, true) : 0;
      if (AUDIODEBUG && !tap.raw) tap.raw = b.slice(0);
      return new Promise((res, rej) => ac.decodeAudioData(b, (buffer) => {
        res({ buffer, srcRate, bytes, decodeMs: Math.round(performance.now() - t0) });
      }, rej));
    });
  }
  // One decoded clip on its own gain, so its start, its end and a duck are all linear ramps.
  function clipPlayer(decoded, { onEnded, onError } = {}) {
    const ac = audioContext();
    const buffer = decoded.buffer || decoded;
    const src = ac.createBufferSource();
    src.buffer = buffer;
    const gain = ac.createGain();
    src.connect(gain).connect(ac.destination);
    const tapOut = tapNode();
    if (tapOut) gain.connect(tapOut);
    // BellBot's mouth follows this level (voice.speechLevel), about 30 times a second while the clip plays.
    const meter = ac.createAnalyser();
    meter.fftSize = 512;
    gain.connect(meter);
    const meterBuf = new Float32Array(meter.fftSize);
    let meterRaf = 0;
    const meterTick = () => {
      meter.getFloatTimeDomainData(meterBuf);
      let sum = 0;
      for (const v of meterBuf) sum += v * v;
      emit('voice.speechLevel', { level: Math.min(1, Math.sqrt(sum / meterBuf.length) * 5) });
      meterRaf = setTimeout(meterTick, 33);
    };
    gain.gain.setValueAtTime(0.0001, ac.currentTime);
    const id = ++clipSeq;
    const stat = clipStats(buffer);
    // One compact line per clip: what the buffer holds (rate, head/tail, DC, clipping) and what it cost.
    traceEvent('audio.clip', { id, turn: tap.turn, srcRate: decoded.srcRate || buffer.sampleRate, ctxRate: ac.sampleRate,
      resampled: (decoded.srcRate || 0) !== ac.sampleRate, ms: Math.round(buffer.duration * 1000),
      decodeMs: decoded.decodeMs, headPeak: stat.headPeak, headRms: stat.headRms, dc: stat.headDc,
      tailPeak: stat.tailPeak, peak: stat.peak, clipped: stat.clipped });
    const gainTo = (to, rampMs, reason) => { if (AUDIODEBUG || reason === 'duck' || reason === 'unduck') traceEvent('audio.gain', { id, to, rampMs, reason, from: Math.round((gain.gain.value || 0) * 1000) / 1000 }); };
    const clip = {
      id, started: false, stopped: false, muted: false, t0: 0, dur: buffer.duration || 0, gain, readyAt: performance.now(), rms: stat.rms,
      // The tail ramp, re-applied after a duck cancelled whatever was scheduled.
      scheduleTail() {
        const at = clip.t0 + clip.dur;
        if (!(at > ac.currentTime + CLIP_RAMP)) return;
        gain.gain.setValueAtTime(gain.gain.value || 1, Math.max(ac.currentTime, at - CLIP_RAMP));
        gain.gain.linearRampToValueAtTime(0.0001, at);
      },
      start() {
        if (clip.started) return;
        clip.started = true;
        const t = ac.currentTime;
        clip.t0 = t;
        const gapMs = lastClipEnd ? Math.round((t - lastClipEnd) * 1000) : null;
        const lateMs = Math.round(performance.now() - clip.readyAt);
        lastClipEnd = t + clip.dur;
        traceEvent('audio.play', { id, turn: tap.turn, lateMs, gapMs, gain: 1, at: Math.round(t * 1000) / 1000,
          sinceNow: Math.round((t - ac.currentTime) * 1000) });
        if (lateMs > 5) traceEvent('audio.glitch', { kind: 'late-start', id, lateMs });
        if (gapMs !== null && gapMs < -5) traceEvent('audio.glitch', { kind: 'overlap', id, gapMs });
        if (ctxState !== ac.state) { traceEvent('audio.glitch', { kind: 'ctx-state', id, state: ac.state }); ctxState = ac.state; }
        gain.gain.cancelScheduledValues(t);
        gain.gain.setValueAtTime(0.0001, t);
        gain.gain.linearRampToValueAtTime(1, t + CLIP_RAMP);
        gainTo(1, Math.round(CLIP_RAMP * 1000), 'fade-in');
        clip.scheduleTail();
        src.onended = () => { clearTimeout(meterRaf); emit('voice.speechLevel', { level: 0 }); if (!clip.stopped) { clip.stopped = true; onEnded && onEnded(); } };
        meterTick();
        src.start(t);
        src.stop(t + clip.dur + 0.02);
      },
      duck() {
        const t = ac.currentTime;
        gainTo(0.0001, Math.round(CLIP_RAMP * 1.5 * 1000), 'duck');
        gain.gain.cancelScheduledValues(t);
        gain.gain.setValueAtTime(Math.max(0.0001, gain.gain.value || 1), t);
        gain.gain.linearRampToValueAtTime(0.0001, t + CLIP_RAMP * 1.5);
      },
      unduck() {
        if (clip.stopped) return;
        const t = ac.currentTime;
        gainTo(1, Math.round(CLIP_RAMP * 1.5 * 1000), 'unduck');
        gain.gain.cancelScheduledValues(t);
        gain.gain.setValueAtTime(Math.max(0.0001, gain.gain.value || 0.0001), t);
        gain.gain.linearRampToValueAtTime(1, t + CLIP_RAMP * 1.5);
        clip.scheduleTail();
      },
      // A stopped clip is ramped out, never cut: a cut mid-sample is the same click at the other end.
      stop() {
        if (clip.stopped) return;
        const t = ac.currentTime;
        gainTo(0.0001, Math.round(CLIP_RAMP * 1000), 'stop');
        try {
          gain.gain.cancelScheduledValues(t);
          gain.gain.setValueAtTime(Math.max(0.0001, gain.gain.value || 1), t);
          gain.gain.linearRampToValueAtTime(0.0001, t + CLIP_RAMP);
          src.stop(t + CLIP_RAMP + 0.005);
        } catch (e) { /* already stopped */ }
        clip.stopped = true;
      },
    };
    src.onerror = () => { if (!clip.stopped) { clip.stopped = true; onError && onError(); } };
    return clip;
  }
  // The screen always listens: once the guest has touched the page the microphone stays armed, and
  // after a reply it rests in standby instead of going dark. There is no Talk button to press.
  let armed = false;
  // Called when a reply ends: its state is still 'speaking' (or 'preparingSpeech' when nothing played), so
  // requiring 'idle' left the page speaking forever after every reply, deaf to a new turn until a barge-in.
  async function restVoice() {
    if (!armed || !['idle', 'speaking', 'preparingSpeech'].includes(voice.state)) return;
    if (voice.useHotelSpeech && ctl.offline) return;
    try {
      await voiceStart();
      if (voice.state === 'recording') setVoice('standby'); // resting: the guest speaks when they like
    } catch (e) { /* a refused microphone is reported by voiceStart itself */ }
  }
  // The guest spoke over BellBot's thinking or reply: the reply stops, and the words already in the
  // buffer (up to 3 s of pre-roll, the first words included) become the next turn.
  function bargeIn() {
    const was = voice.state;
    if (!micAlive() || !['idle', 'preparingSpeech', 'speaking'].includes(was)) return;
    cutByGuest = true; // the reply that stops now was cut by the guest: its heard part goes with the next turn
    stopPlayback();
    rec.sent = 0;
    rec.from = 0;      // transcribe the pre-roll, so the first words of the interruption are kept
    rec.spoke = true;
    rec.speechMs = 250;
    mark('barge-confirm');
    setVoice('recording');
    emit('voice.bargein', { from: was });
  }
  async function voiceStart() {
    armed = true;
    // The first touch is the gesture an AudioContext needs: create (or resume) it here, so the reply
    // voice's gate is real before the guest speaks rather than when the first reply happens to play.
    try { audioContext(); } catch (e) { /* no WebAudio: the gate stays open for an older twin */ }
    // Talk in standby asks for the same turn back: the recorder never stopped, so nothing new opens.
    if (voice.state === 'standby' && rec) { setVoice('recording'); return; }
    // The microphone is still open from the last turn: a new turn starts on it, nothing is asked again.
    // A reply being prepared or spoken is never cut by re-arming (presence arms the mic on every look): the open
    // microphone keeps listening and only a real barge-in stops the reply.
    if (micAlive() && ['preparingSpeech', 'speaking'].includes(voice.state)) return;
    if (micAlive() && voice.state === 'idle') { stopPlayback(); freshRecorder(rec); setVoice('recording'); return; }
    voiceStop();
    if (voice.useHotelSpeech && ctl.offline) fail('This session is running in offline-only mode.');
    const current = voiceAttempt;
    await ready;
    if (current !== voiceAttempt) fail('Cancelled.');
    if (server.stt !== true) await serverStatus(); // the background Parakeet setup may have finished
    if (current !== voiceAttempt) fail('Cancelled.');
    // The real microphone is asked for even when this dev server cannot transcribe: the guest gets the
    // browser's permission prompt and the level meter either way, and a refusal is reported, not hidden.
    const useMic = !localOnly && ctl.mic !== 'typed' && navigator.mediaDevices && window.AudioContext && window.BellBotVAD;
    rec = { typed: !useMic, transcribe: server.stt };
    if (useMic) {
      // Silero VAD decides when the guest speaks; without its model, a stricter loudness gate does.
      const vad = await window.BellBotVAD.load();
      if (current !== voiceAttempt) fail('Cancelled.');
      rec.vad = vad;
      let stream;
      const gates = await waitReady();
      if (current !== voiceAttempt) fail('Cancelled.');
      if (!gates.speech) fail('Speech recognition is still loading. Give it a moment, then talk again.');
      if (!gates.voice) fail('The reply voice is still loading. Give it a moment, then talk again.');
      if (!gates.model) fail('The language model is not reachable yet. Give it a moment, then talk again.');
      // waitReady polls the status itself: hand the page the same answer now, before the microphone opens,
      // so the ready bar is complete in the same breath as the microphone (never Listening before it).
      emit('speech.ready', { warm: true, stt: server.sttWarm || 'unknown', tts: server.ttsWarm || 'unknown', llm: server.llm, sttWarmMs: server.sttWarmMs, ttsWarmMs: server.ttsWarmMs });
      emit('mic.state', { state: 'asking' });
      try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }); captureUnlocksAudio(); }
      catch (e) {
        rec = null;
        micOk = false;
        micError = 'The browser did not give BellBot the microphone.';
        emit('mic.state', { state: 'denied', error: micError });
        fail('The browser did not give BellBot the microphone. Allow it in the address bar, then talk again, or type your message.');
      }
      micOk = true;
      micError = '';
      emit('mic.state', { state: 'open' });
      traceEvent('mic.open', {});
      if (current !== voiceAttempt) { stream && stream.getTracks().forEach((t) => t.stop()); fail('Cancelled.'); }
      if (stream) {
        rec.stream = stream;
        rec.meter = meterLevel(stream, current, rec); // also records the audio as 16 kHz PCM (rec.capture)
        // Partial transcripts need the transcriber; without one the recording is still taken.
        if (rec.transcribe) rec.partials = setInterval(() => partialTranscript(rec, current), 1300);
        // 30 s cap on a turn, counted only once the guest has started speaking; silence just keeps listening.
        const turn = rec;
        const cap = () => { if (rec === turn && voice.state === 'recording') { if (!turn.spoke) { turn.timer = setTimeout(cap, 30000); return; } setVoice('recorded'); } };
        turn.timer = setTimeout(cap, 30000);
      } else rec.typed = true;
    }
    setVoice('recording');
  }
  // Sends the mic volume (0–1) as voice.level about 20 times a second, like the iPad's recorder meter.
  // Streams words while the guest speaks: re-transcribes the audio so far, one request at a time.
  async function partialTranscript(r, attempt) {
    // Nothing is sent to the transcriber before the guest has started speaking: silence gives Whisper nothing
    // to read and it invents words ("you", "Thank you."). The stream outlives a turn, so the live
    // microphone is recognised by identity, not by the attempt that happened to open it.
    if (!r || r !== rec || !r.spoke || r.busy || voice.state !== 'recording' || !r.capture || r.capture.samples() === r.sent) return;
    r.busy = true;
    r.sent = r.capture.samples();
    traceEvent("stt.partial.send", { samples: r.sent });
    try {
      // A partial only needs the last few seconds: re-sending the whole turn grows without bound on an
      // always-open microphone (it once passed the server's 1 MiB body limit and every request failed).
      const res = await transcribeSwiss(r.capture.wav(Math.max(r.from, r.sent - 8 * 16000)), true, r.partialLang, lidTurnOf(r));
      const words = res.ok ? heardWords(res, r) : '';
      // The language this turn is being spoken in, from its partials: the final transcript is decoded with it as
      // the hint, so a French turn in an English session goes to the multilingual model, not the English one.
      if (words && SWISS_LANGS.has(res.language) && words.split(/\s+/).length >= 2) r.partialLang = res.language;
      if (r === rec && voice.state === 'recording' && words) emit('voice.partial', { text: words });
    } catch (e) { /* the final transcript still runs */ }
    r.busy = false;
  }
  // Whisper's markers for silence or noise ("[BLANK_AUDIO]", "(silence)", "[Music]") are not words.
  const spokenText = (t) => String(t || '').replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]*\*/g, ' ').replace(/\s+/g, ' ').trim();
  // Whisper invents these on a breath or a click: dropped on speech this short, or always behind the loudness gate.
  const HALLUCINATIONS = /^(thank you( (so much|very much))?|thanks( for watching)?|thank you for watching|you|bye|okay|so|subtitles? by.*|.*amara\.org.*)$/i;
  // The words of a transcript, or '' when Whisper itself says they are not speech: every segment has a
  // high no-speech probability or a low average log probability, or a known hallucination on short audio.
  function heardWords(res, r) {
    const text = spokenText(res.text);
    if (!text) return '';
    const segs = Array.isArray(res.segments) ? res.segments : [];
    if (segs.length && segs.every((g) => g.noSpeechProb > 0.6 || g.avgLogprob < -1.0)) return '';
    if ((!r.vad || (r.speechMs || 0) < 600) && HALLUCINATIONS.test(text.replace(/[.!?,…\s]+$/g, '').trim())) return '';
    return text;
  }
  // Sends the mic volume (0–1) as voice.level about 20 times a second, like the iPad's recorder meter.
  // Whether the guest is speaking comes from Silero VAD (r.vad) on 32 ms frames. A segment is one speech run:
  // it starts after 250 ms above 0.5 and ends after 300 ms below 0.5 (one threshold, no 0.35-0.5 dead zone, or
  // two people talking in the room never reach "quiet"), with a forced cut at the first quiet frame after 6 s.
  // Without the model, loudness decides, with a higher bar.
  // The near-voice gate (meterLevel): dB over the room's quiet floor, and an absolute floor in dBFS.
  // ?near=N overrides NEAR_DB for a louder or quieter room (0 turns the gate off).
  const NEAR_DB = (() => { const v = Number(new URLSearchParams(location.search).get('near')); return Number.isFinite(v) && new URLSearchParams(location.search).has('near') ? v : 18; })();
  const NEAR_MIN_DB = NEAR_DB > 0 ? -50 : -200;
  function meterLevel(stream, attempt, r) {
    const ac = new AudioContext();
    const an = ac.createAnalyser();
    an.fftSize = 1024;
    ac.createMediaStreamSource(stream).connect(an);
    const buf = new Float32Array(an.fftSize);
    let spoke = false, endedAt = 0, run = 0, runFrom = 0, quiet = 0, seg = 0;
    // One step of the segment gate: `on` is speech, anything else is quiet, `ms` the step, `at` its last sample,
    // `endMs` how much quiet ends the segment. A segment is one speech run, never more: 300 ms of quiet below
    // 0.5 on the VAD path, or a forced cut at the first quiet frame after 6 s, so background talk becomes
    // several short segments (each triaged on its own) instead of one long turn.
    const gate = (on, off, ms, at, endMs = 300) => {
      const now = performance.now();
      if (on) {
        if (!run) runFrom = at - Math.round(ms * 16);
        run += ms;
        quiet = 0;
        if (spoke) { r.speechMs += ms; seg += ms; }
        else if (run >= 250) {
          spoke = true;
          seg = run;
          r.speechMs = (r.speechMs || 0) + run;
          // Whisper gets the audio from 300 ms before the speech began, not the silence before it.
          if (!r.spoke) r.from = Math.max(0, runFrom - 0.3 * 16000);
          r.spoke = true;
          if (voice.state === 'standby') setVoice('recording'); // the guest took the turn back
          // Speech that returns inside the grace window keeps the same segment (500 ms, not 1.6 s: two people
          // talking should not be glued into one turn).
          if (endedAt && now - endedAt < 500) { endedAt = 0; emit('voice.resumed', {}); }
        }
      } else if (!spoke) run = 0;
      else {
        quiet += ms; seg += ms; r.speechMs += ms;
        // Trailing audio: 100 ms into the quiet, language ID starts on the turn so far, before the endpoint and
        // the final (speculative; the final commits it if it still covers the turn, #210).
        if (quiet >= 100 && quiet - ms < 100) speculateLid(r);
        const forced = seg >= 6000 && quiet <= endMs; // the first quiet frame after 6 s of speech
        if ((quiet > endMs || forced) && r === rec && r.stream === stream && voice.state === 'recording') {
          // End of the segment: 300 ms of quiet, or the 6 s forced cut. The next words are a new task.
          spoke = false;
          run = 0;
          quiet = 0;
          seg = 0;
          endedAt = now;
          mark(forced ? 'segment-cut' : 'endpoint');
          emit('voice.endpoint', {});
        }
      }
    };
    // Barge-in on Silero frames: duck after 2 voiced frames, confirm after 250 ms, un-duck after 200 ms quiet.
    // Two echo-aware guards while BellBot is audible (#143): no voiced frame counts in the first 300 ms of a
    // clip (the part echo cancellation takes longest to settle, and the part that used to duck every reply),
    // and the microphone has to be louder than the echo the speaker leaves in it. BellBot's own voice is
    // never louder than itself; a guest talking over it is.
    let voicedMs = 0, unvoicedMs = 0;
    const echoGuard = () => ['speaking', 'preparingSpeech'].includes(voice.state) && playbackFrom > 0
      && performance.now() - playbackFrom < ECHO_GUARD_MS;
    const bargeFrame = (prob, rms) => {
      const live = r === rec && r.stream === stream;
      if (!live || !['idle', 'preparingSpeech', 'speaking'].includes(voice.state)) { voicedMs = 0; unvoicedMs = 0; return; }
      const echoing = prob > 0.5 && (echoGuard() || (playback && rms !== null && rms <= echoReference()));
      if (echoing) { voicedMs = 0; return; }
      if (prob > 0.5) {
        voicedMs += 32;
        unvoicedMs = 0;
        if (voicedMs >= 64) duckPlayback();
        if (voicedMs >= 250) { voicedMs = 0; bargeIn(); seenState = 'recording'; spoke = true; quietSince = performance.now(); loudSince = 0; }
      } else if ((unvoicedMs += 32) >= 200) { voicedMs = 0; unduckPlayback(); }
    };
    // The loudness jump: the reply pauses when the microphone jumps 15 dB over its quiet floor for two
    // buffers (about 42 ms), before Silero has a verdict; Silero un-ducks it 200 ms later if nobody speaks.
    let floorDb = -60, jumps = 0, lastRms = null;
    const onLevel = (rms) => {
      const db = 20 * Math.log10(rms + 1e-7);
      const live = r === rec && r.stream === stream;
      const duplex = live && playback && ['preparingSpeech', 'speaking'].includes(voice.state);
      // The loudness jump also has to clear the echo: BellBot's own voice never jumps over what it is playing.
      const overEcho = rms > echoReference();
      if (db > floorDb + 15 && db > -45) jumps++;
      else { jumps = 0; floorDb += (db - floorDb) * (db < floorDb ? 0.3 : 0.02); }
      // Only a near voice (#269's gate) may duck the reply: talk across the room never lowers it.
      const nearNow = db >= Math.max(NEAR_MIN_DB, floorDb + NEAR_DB);
      if (BARGE_ENERGY && duplex && r.vad && jumps >= 2 && nearNow && !ducked && overEcho && !echoGuard()) { unvoicedMs = 0; duckPlayback('energy'); }
      lastRms = rms;
    };
    r.capture = window.BellBotVAD.capture(stream, ({ prob, end }) => {
      if (r.vad && prob !== null) {
        // A far voice (under #269's near gate) counts as silence for barge-in, so it can neither duck nor stop a reply.
        const nearVoice = lastRms !== null && 20 * Math.log10(lastRms + 1e-7) >= Math.max(NEAR_MIN_DB, floorDb + NEAR_DB);
        bargeFrame(nearVoice ? prob : 0, lastRms);
        // Only a near voice starts a segment: Silero hears speech, and the microphone is at least NEAR_DB over its
        // quiet floor (and above an absolute minimum). People talking across the room stay under it; once a
        // segment has started, Silero alone carries it, so the guest's quieter words are not cut.
        const near = lastRms !== null && 20 * Math.log10(lastRms + 1e-7) >= Math.max(NEAR_MIN_DB, floorDb + NEAR_DB);
        gate(prob > 0.5 && (spoke || near), prob < 0.5, 32, end);
        // The last 300 frames, for the latency harness and the iPad web inspector (debug only).
        if (!debugOn()) return;
        const tr = window.bellbotVadTrace || (window.bellbotVadTrace = []);
        tr.push([Math.round(performance.now()), Math.round(prob * 100), voice.state, spoke ? 1 : 0, quiet, r === rec ? 1 : 0]);
        if (tr.length > 300) tr.shift();
      }
    }, onLevel);
    const timer = setInterval(() => {
      an.getFloatTimeDomainData(buf);
      let sum = 0;
      for (const x of buf) sum += x * x;
      const db = 20 * Math.log10(Math.sqrt(sum / buf.length) + 1e-6);
      const level = Math.max(0, Math.min(1, (db + 55) / 40));
      lastLevel = level;
      emit('voice.level', { level: r.vad && !spoke ? Math.min(level, 0.3) : level });
      if (!r.vad) gate(level > 0.5, level < 0.2, 50, r.capture.samples(), 300);
      // Silence is not a turn: a guest who has not said a word after 5 s (mic noise, a chair, a
      // passing trolley) has nothing to answer yet, so the turn stands by instead of ending: the
      // recorder stays open, the partial is cleared, and nothing is transcribed until the guest
      // speaks. Only a minute of standby abandons the turn; a turn that did contain speech belongs
      // to the endpoint gate above, and the 30 s cap in voiceStart.
      const now = performance.now();
      const live = r === rec && r.stream === stream; // this stream is still the open microphone
      // A new posture starts the silence clock again: the count that stands a turn by belongs to the
      // spell of listening, not to the recording object.
      // A new posture starts the silence clock again: the count that stands a turn by belongs to the
      // spell of listening, not to the recording object.
      if (voice.state !== seenState) { seenState = voice.state; quietSince = now; spoke = false; loudSince = 0; }
      // Full duplex: the guest speaks while BellBot thinks or talks. A higher bar, held for 250 ms, so a
      // cough or what echo cancellation leaves of BellBot's own voice does not cut it off. While nobody
      // speaks the buffer keeps only the last 3 s: the pre-roll the interruption keeps its first words in.
      if (live && ['idle', 'preparingSpeech', 'speaking'].includes(voice.state)) {
        // Without Silero, loudness ducks on its first loud tick and confirms at 250 ms; Silero's frames do both otherwise.
        if (level > 0.5) {
          loudSince = loudSince || now;
          lastLoud = now;
          if (!r.vad) duckPlayback();
          if (!r.vad && now - loudSince > 250) { bargeIn(); seenState = 'recording'; spoke = true; quietSince = now; loudSince = 0; }
        } else {
          if (!r.vad && now - lastLoud > 200) unduckPlayback();
          loudSince = 0;
          if (r.capture.trim) r.capture.trim(3 * 16000); // ≤3 s of pre-roll
        }
        return;
      }
      // Without the Silero model the loudness gate above (gate()) is the turn: it starts the turn's audio
      // (r.spoke, r.from) and ends it. A second loudness gate here used to set `spoke` first, so gate()
      // never marked the turn as spoken and every endpoint was read as silence (standby, no transcript).
      if (!r.vad && level > 0.35 && spoke) quietSince = now;
      // Silence is not a turn: a guest who has not said a word after 5 s (mic noise, a chair, a
      // passing trolley) has nothing to answer yet, so the turn stands by instead of ending: the
      // recorder stays open, the partial is cleared, and nothing is transcribed until the guest
      // speaks. Only a minute of standby resets it; a turn with speech hits the 30 s cap in voiceStart.
      // Hard cap on any spoken turn, however it started (voiceStart, standby, a barge-in): background
      // talk or a TV can keep the speech gate open for minutes, and the guest then never gets an answer.
      if (r.spoke && live && voice.state === 'recording' && voice.since && now - voice.since > 15000 && now - endedAt > 15000) {
        traceEvent('voice.cap', { ms: Math.round(now - voice.since) });
        spoke = false;
        endedAt = now;
        emit('voice.endpoint', {});
      }
      // A spoken turn that nobody is finishing (a finish that failed or was cancelled after the guest spoke)
      // would keep r.from while the buffer grows: past 30 s it is dropped, so an upload stays bounded.
      if (r.spoke && live && !['recording', 'recorded', 'transcribing'].includes(voice.state) && r.capture.samples() - (r.from || 0) > 30 * 16000) {
        traceEvent('voice.reset', { reason: 'stale turn', state: voice.state });
        freshRecorder(r);
      }
      if (!r.spoke && live && now - quietSince > 5000) {
        if (voice.state === 'recording') { emit('voice.partial', { text: '' }); setVoice('standby'); }
        else if (voice.state === 'standby' && now - quietSince > 60000) { quietSince = now - 5001; freshRecorder(r); }
      }
    }, 50);
    let quietSince = performance.now(), seenState = voice.state, loudSince = 0, lastLoud = 0;
    return () => { clearInterval(timer); r.capture.stop(); ac.close().catch(() => {}); };
  }
  // r.from stayed stale for 30 s and more in a live test (#127): a finish that threw after the guest had spoken
  // ("Cancelled." when a reply's playback moved voiceAttempt, a failed upload) left r.spoke and r.from set,
  // so the buffer kept growing from that old start until the next upload passed the body limit. Whatever
  // ends the finish, a turn that is not being resumed starts again on an empty buffer.
  async function voiceFinish() {
    const r = rec;
    try { return await voiceFinishTurn(); } catch (e) {
      if (r && r === rec && !r.typed && r.capture && voice.state !== 'recording') {
        traceEvent('voice.reset', { reason: 'finish failed', error: String(e && e.message || e).slice(0, 80) });
        freshRecorder(r);
        if (voice.state === 'transcribing' || voice.state === 'recorded') setVoice('standby');
      }
      throw e;
    }
  }
  async function voiceFinishTurn() {
    if (!rec || !['recording', 'recorded', 'standby'].includes(voice.state)) fail('The microphone couldn’t record. Try again or type your message.');
    const r = rec;
    // Belt and braces: a gate that fell over after the microphone opened (the twin restarted, the model
    // went away) drops the clip instead of sending it as a turn. Typed messages are unaffected.
    if (!r.typed) {
      const g = readyGates();
      if (!g.speech || !g.model) {
        traceEvent('turn.blocked', { gate: !g.speech ? 'speech' : 'model' });
        freshRecorder(r);
        if (voice.state !== 'standby') setVoice('standby');
        fail(!g.speech ? 'Speech recognition is not ready yet, so that audio was not sent. Try again in a moment.'
          : 'The language model is not ready yet, so that audio was not sent. Try again in a moment.');
      }
    }
    const current = voiceAttempt;
    clearTimeout(r.timer);
    let text;
    if (r.typed) {
      setVoice('recorded');
      text = await typedTranscript(r);
      if (current !== voiceAttempt) fail('Cancelled.');
      setVoice('transcribing');
      await sleep(300);
    } else {
      // The stream and its meter stay open: the guest may interrupt the reply this turn starts. The
      // words of this turn are taken now, before the buffer is trimmed for the next one.
      // At most the last 28 s: a turn is capped at 30 s, and a stale start must never make an unbounded upload.
      const turnWav = r.capture.wav(Math.max(r.from, r.capture.samples() - 28 * 16000));
      r.sent = 0;
      if (r.spoke) keepGuestAudio(turnWav);
      if (current !== voiceAttempt) fail('Cancelled.');
      if (!r.spoke) {
        // The microphone never heard speech: nothing is sent, and the turn ends quietly.
        freshRecorder(r);
        setVoice('standby');
        return { text: '', noSpeech: true };
      }
      setVoice('transcribing');
      if (!r.transcribe) {
        // Recorded through the real microphone, but whisper was not ready when Talk was pressed. The
        // dev server is still preparing it, so ask once more before falling back.
        const s = await serverStatus();
        if (current !== voiceAttempt) fail('Cancelled.');
        r.transcribe = s.stt === true;
        if (!r.transcribe) setVoice('recorded');
      }
      if (!r.transcribe) {
        // No transcriber behind it after all: say why in the guest's language, and take the words by
        // typing rather than inventing a transcript.
        const s = server;
        text = await typedTranscript(r, s.stt === 'preparing'
          ? 'BellBot is still setting up speech recognition in the dev server. Try again in a moment, or type what you said.'
          : `The dev server could not set up speech recognition${s.sttDetail ? ': ' + s.sttDetail : ''}, or type what you said.`);
        if (current !== voiceAttempt) fail('Cancelled.');
      } else {
        let res;
        try { res = await transcribeSwiss(turnWav, false, r.partialLang, lidTurnOf(r)); } catch (e) { res = { ok: false }; }
        mark('stt-final', { text: res && res.text });
        // The guest's language, as speech recognition heard it: the answer and BellBot's voice follow it.
        // Parakeet reports none of its own (#134), so a turn with no language leaves the last one in place.
        // The transcriber's own verdict when the words agree with it; Parakeet's English model always says
        // "en", so the words decide there and the reply, and its voice, follow the guest.
        const nextLang = sessionLangAfter(res, guestLang, guestTurns);
        if (res && res.ok && res.language && res.language !== guestLang) {
          traceEvent('voice.language', { from: guestLang, to: nextLang, heard: res.language, words: spokenText(res.text).split(/\s+/).filter(Boolean).length, engine: res.engine, by: res.by || 'words', lid: res.lid || null, sure: res.sure, kept: nextLang === guestLang });
        }
        // An unsure voice in another of the hotel's languages is proposed too, never applied: a noisy German "Wo ist mein
        // Zimmer?" came back as "Wo ist mein Sima?" with language ID unsure, so the session stayed English and the guest
        // was asked again in English. The server's decision model settles the proposal; with no verdict the session stays.
        const unsure = nextLang === guestLang && res && res.ok && res.sure === false && SWISS_LANGS.has(res.language) &&
          res.language !== guestLang && !!spokenText(res.text).trim();
        const proposed = unsure ? res.language : nextLang;
        // What the other decoder wrote (the 0.6B before the German re-decode): the decision model reads both hypotheses.
        heardAlt = res && res.ok && res.first && spokenText(res.first).trim() !== spokenText(res.text).trim() ? String(res.first).slice(0, 200) : '';
        // A switch is provisional until the turn is triaged: side talk or noise never moves the session (#243).
        langSwitch = proposed !== guestLang ? { from: guestLang, to: proposed, ...(unsure ? { unsure: true } : {}) } : null;
        guestLang = proposed;
        if (current !== voiceAttempt) fail('Cancelled.');
        // The dev server's own sentence (still preparing, or why whisper is missing) beats a guess.
        if (!res.ok) { voiceStop(); fail(res.error || 'The microphone couldn’t record. Try again or type your message.'); }
        text = heardWords(res, r);
        if (!text && spokenText(res.text)) {
          // Whisper heard noise and wrote words for it: the turn ends quietly, as for silence.
          freshRecorder(r);
          setVoice('standby');
          return { text: '', noSpeech: true };
        }
      }
    }
    if (current !== voiceAttempt) fail('Cancelled.');
    if (r.typed) { rec = null; voiceStop(); return text && text.trim() ? { text: text.trim() } : { text: '', noSpeech: true }; }
    else { freshRecorder(r); setVoice('idle'); } // the live mic keeps listening: the reply can be interrupted
    if (!text || !text.trim()) {
      // The microphone heard speech but recognition wrote nothing (a quiet "Hello?", a broken word): the
      // guest is never left in silence — one re-prompt in the session language, at most once in a run of
      // empty turns (15 s), so a noisy corner cannot loop it. A typed empty sheet stays quiet.
      if (performance.now() - lastRepromptAt > 15000) {
        lastRepromptAt = performance.now();
        const say = SAY_AGAIN_IN_PAGE[guestLang] || SAY_AGAIN_IN_PAGE.en;
        traceEvent('voice.reprompt', { lang: guestLang });
        const speaker = streamSpeaker({});
        speaker.push(say);
        speaker.end();
        speaker.finished.catch(() => {});
      }
      return { text: '', noSpeech: true };
    }
    return { text: text.trim() };
  }
  // The mic stand-in: lives outside #app so the UI's re-renders keep the text.
  function typedTranscript(recording, note) {
    return new Promise((resolve) => {
      const box = document.createElement('div');
      box.className = 'dev-typed';
      box.style.cssText = 'position:fixed;inset:0;z-index:250;display:grid;place-items:center;background:rgba(0,0,0,.35)';
      box.innerHTML = `<div class="dev-sheet" role="dialog" aria-label="Mock microphone"><h3>Mock microphone</h3><p>${esc(note || 'Type what the guest said.')}</p>
        <input id="devTranscript" class="text-input" placeholder="e.g. Directions to Basel SBB" autocomplete="off">
        <button data-k="ok">Use transcript</button><button class="cancel" data-k="">Say nothing</button></div>`;
      document.body.appendChild(box);
      const input = box.querySelector('input');
      const done = (v) => { recording.cancelTranscript = null; box.remove(); resolve(v); };
      recording.cancelTranscript = () => done('');
      box.addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) done(b.dataset.k ? input.value : ''); });
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') done(input.value); });
      setTimeout(() => input.focus(), 0);
    });
  }
  // The one re-prompt for speech that was heard but not recognized, in the session language (the server's
  // SAY_AGAIN_IN in agent/tiers.ts). Spoken once per run of empty turns, never silence.
  const SAY_AGAIN_IN_PAGE = {
    en: 'Sorry, could you say that again?', fr: 'Pardon, pouvez-vous répéter ?',
    it: 'Scusi, può ripetere?', de: 'Entschuldigung, können Sie das wiederholen?',
  };
  let lastRepromptAt = 0;
  // Languages heard and spoken: Whisper detects the guest's language; the dev server speaks the languages it
  // lists in ttsLangs, all with open voices (Kokoro; Piper for German). Without one the reply stays text only.
  let guestLang = 'en';
  // The language switch the last transcribed turn made, undone when the server triages that turn as side or noise.
  let langSwitch = null;
  // The other decoder's text for the last transcribed turn, when it differs: sent once with that turn.
  let heardAlt = '';
  // Only Switzerland's languages (German, French, Italian; Romansh isn't in Whisper) plus English, the hotel's
  // default. Anything else Whisper thinks it heard is transcribed again in the guest's current language.
  const SWISS_LANGS = new Set(['de', 'fr', 'it', 'en']);
  /* The language of a transcript, from the words themselves. Parakeet's English model reports "en" for every
     turn it decodes, so a guest asking "Et tu parles français?" came back as English and the French reply was
     rendered with the English voice (#143). A word that belongs to one of the hotel's languages and to no
     other decides it; two of them, or an accent that only one language has, is enough. */
  // Whole words only, and English too, so a reply's own language can be read back and spoken with the matching
  // voice. (The old patterns carried literal backspace characters where \\b was meant, so they never matched and
  // the page's own language guess was always empty.)
  const LANG_WORDS = {
    en: 'the a an is are was what where when how can could would should you your my me i it to of for and do does did this that please thanks thank yes hello hi have has sorry here there with about from tonight help need want know think okay'.split(' '),
    fr: "bonjour merci oui parle parles parlez français francais vous nous avec pour bien s'il plaît plait bonsoir où comment pourquoi combien petit déjeuner chambre je j' suis est les des une qui que quoi voudrais pouvez peux c'est d' l' qu' n' votre notre ici aussi très ce cette au aux du pas".split(' '),
    it: "ciao grazie sì parli parla italiano buongiorno buonasera arrivederci dove come perché perche quanto colazione camera sono non capisci capisce capisco favore mi tu lei posso può puoi della dello nella alle dalle gli il che è c'è un' dell' anche questo questa vorrei molto bene cosa di per po' abbiamo bisogno potrei".split(' '),
    de: ('hallo guten morgen abend tag danke bitte ja nein sprechen spreche deutsch frühstück fruhstuck zimmer wie wo warum nicht ich sie wir und ist das der die mit für fur gibt es ein eine einen kann können haben möchte uhr bis von im zum zur ' +
      'du dich dir mich mir auch wenn aber noch schon mal gut gerne verstehen kannst weißt weisst wann hier sehr hochdeutsch schweizerdeutsch ' +
      // Swiss German, typed or as speech recognition writes it, is German: the reply is Standard German.
      'isch nöd nid chasch weisch gsi hesch het öppis chönd mer dr gärn grüezi hoi sali salü uf luege hälfe verstoh schwiizerdütsch ' +
      // Swiss German misread as Dutch ("Oké, dat is niet slecht") is German too: the hotel speaks no Dutch.
      'niet dat een veel slecht ook maar wat zijn jij heb').split(' '),
  };
  const LANG_SETS = (() => {
    const all = Object.values(LANG_WORDS).flat();
    const shared = new Set(all.filter((w, i) => all.indexOf(w) !== i));
    return Object.fromEntries(Object.entries(LANG_WORDS).map(([k, v]) => [k, new Set(v.filter((w) => !shared.has(w)))]));
  })();
  const LANG_ACCENT = { fr: /[çêîôûœ]/gi, it: /[ìò]/gi, de: /[äöüß]/gi };
  function guessLang(text) {
    const t = String(text || '').toLowerCase().replace(/’/g, "'");
    if (!t.trim()) return '';
    const words = t.match(/[a-zà-ÿœ]+'?/g) || [];
    const score = {};
    for (const [lang, set] of Object.entries(LANG_SETS)) {
      score[lang] = words.filter((w) => set.has(w) || set.has(w.replace(/'$/, ''))).length + ((LANG_ACCENT[lang] && t.match(LANG_ACCENT[lang])) || []).length;
    }
    const ranked = Object.entries(score).sort((a, b) => b[1] - a[1]);
    const [best, n] = ranked[0];
    return n >= 2 && n > ranked[1][1] ? best : '';
  }
  /* lang-decision:start */
  /* The session language after a turn (scripts/lang-eval replays the eval set through this same function).
     The twin hears the language from the voice (Whisper language ID over en/it/fr/de, #196) and says whether the
     turn is sure: a confident voice switches even on a short turn ("Come?", "Danke schön"), an unsure one, a turn
     of loanwords only ("Hello?", "Merci") or a voice outside the four (Swedish, Dutch) keeps the session. Without
     language ID (res.sure absent) the words decide: three words, or two clear words, switch; one never does. The
     first turn of a session switches on any signal. */
  function sessionLangAfter(res, session, turns) {
    if (!res || !res.ok) return session;
    const n = spokenText(res.text).split(/\s+/).filter(Boolean).length;
    if (!n) return session;
    if (typeof res.sure === 'boolean') {
      const lang = SWISS_LANGS.has(res.language) ? res.language : '';
      return lang && lang !== session && (res.sure || turns === 0) ? lang : session;
    }
    const heard = guessLang(spokenText(res.text));
    const lang = heard || (SWISS_LANGS.has(res.language) ? res.language : '');
    if (!lang || lang === session) return session;
    return n >= 3 || (heard && n >= 2) || turns === 0 ? lang : session;
  }
  /* lang-decision:end */
  // A partial may be skipped by the server while another clip decodes (Parakeet), so finals never wait for it.
  // One id per spoken turn: the twin runs language ID on the partials under it, so the final only reads it (#210).
  function speculateLid(r) {
    if (!r || r !== rec || !r.transcribe || !r.capture || localOnly) return;
    const n = r.capture.samples();
    fetch('/api/stt?lid=1&turn=' + lidTurnOf(r), { method: 'POST', body: r.capture.wav(Math.max(r.from, n - 8 * 16000)) }).catch(() => {});
  }
  function lidTurnOf(r) { if (!r.lidTurn) r.lidTurn = 'v' + Math.random().toString(36).slice(2, 12); return r.lidTurn; }
  async function transcribeSwiss(wav, partial, turnLang, turn) {
    const t0 = performance.now();
    // This turn's own language (from its partials) beats the session's: a fr partial means a fr final.
    const hint = turnLang || guestLang;
    // The guest's current language goes with the clip as the hint: the speech server decodes a known
    // non-English language on its multilingual model at once instead of trying the English one first, and
    // a turn in another language still wins, because the words decide (twin server.py, guess_lang).
    const query = (partial ? '?partial=1&' : '?') + 'lang=' + hint + (turn ? '&turn=' + turn : '');
    const res = await (await fetch('/api/stt' + query, { method: 'POST', body: wav })).json();
    const seg = (x) => (Array.isArray(x.segments) ? x.segments.map((g) => [+(g.noSpeechProb || 0).toFixed(2), +(g.avgLogprob || 0).toFixed(2)]) : []);
    traceEvent('stt.result', { ms: Math.round(performance.now() - t0), bytes: wav.size || wav.byteLength, ok: res.ok, partial: !!partial, lang: res.language, hint, engine: res.engine, text: res.text, seg: seg(res) });
    if (partial || !res.ok || !res.language || SWISS_LANGS.has(res.language)) return res;
    // A language the hotel does not speak: hear the clip again with no hint at all, so the words alone decide.
    const again = await (await fetch('/api/stt' + (partial ? '?partial=1' : ''), { method: 'POST', body: wav })).json();
    traceEvent('stt.result.relang', { ms: Math.round(performance.now() - t0), lang: again.language, text: again.text, seg: seg(again) });
    return again;
  }
  // "preparing" is a string, and must not read as ready: only true means the voice is there.
  const serverVoice = (lang) => server.tts === true && !localOnly && (server.ttsLangs || ['en', 'fr', 'it']).includes(lang);
  // No open voice for the reply (no server TTS, or not for this language): the text is already in the chat,
  // so nothing is spoken; the first time, one quiet note says why. Never the browser's own (closed) voice.
  let textOnlyNoted = false;
  const textOnlyNote = () => (textOnlyNoted ? null
    : (textOnlyNoted = true, Object.assign(new Error('Voice is off: no open voice is available for this language. The reply is in the chat.'), { textOnly: true })));
  // The language a sentence is read in: its own words when they are clear and a voice exists for them, else the session's.
  const voiceLangFor = (sentence) => { const own = guessLang(sentence); return own && serverVoice(own) ? own : guestLang; };
  // One TTS request, traced: the flow view keeps the render (tts.*) and the playback (audio.*) apart.
  const renderTts = (sentence) => {
    const t0 = performance.now();
    // The voice follows the sentence's own language: an Italian sentence is never read with the French voice.
    const lang = voiceLangFor(sentence);
    traceEvent('tts.start', { text: String(sentence).slice(0, 120), lang, session: guestLang });
    return fetch('/api/tts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: sentence, lang }) })
      .then((r) => (r.ok ? r.blob() : null))
      .then((b) => {
        if (b) traceEvent('tts.done', { ms: Math.round(performance.now() - t0), bytes: b.size, text: String(sentence).slice(0, 60) });
        else traceEvent('tts.fail', { ms: Math.round(performance.now() - t0), text: String(sentence).slice(0, 60) });
        return b ? URL.createObjectURL(b) : null;
      })
      .catch(() => { traceEvent('tts.fail', { ms: Math.round(performance.now() - t0) }); return null; });
  };
  // A voice that takes sentences as they arrive: each is rendered at once and played in order.
  function streamSpeaker(opts = {}) {
    stopPlayback();
    tapStart(opts.turnId);
    const current = voiceAttempt;
    setVoice('preparingSpeech');
    const kokoro = serverVoice(guestLang);
    if (!kokoro) {
      const note = textOnlyNote();
      setVoice('idle');
      if (opts.onClose) queueMicrotask(() => opts.onClose({ texts: [], started: 0, done: 0 }));
      return { finished: note ? Promise.reject(note) : Promise.resolve(), push() {}, end() {} };
    }
    const queue = [], urls = [];
    let ended = false, playing = false, audio = null, closed = false, resolveFinished;
    // What the guest actually heard: sentences pushed, started and finished (reply.truncated).
    const heard = { texts: [], started: 0, done: 0 };
    replying = heard;
    const finished = new Promise((r) => { resolveFinished = r; });
    const close = () => {
      if (closed) return;
      closed = true;
      traceEvent('audio.end', { heard: heard.done });
      if (replying === heard) replying = null;
      // What the guest heard is what finished playing, not what started: a sentence counted as "started"
      // before its clip decoded, so a reply cut in its first 250 ms was reported as heard in full (#143).
      if (cutByGuest && heard.done < heard.texts.length) {
        lastReply = { spoken: heard.texts.slice(0, heard.done).join(' '), unsaid: heard.texts.slice(heard.done).join(' '), truncated: true, sent: false, turnId: opts.turnId || null };
        emit('reply.truncated', { spoken: lastReply.spoken, unsaid: lastReply.unsaid });
        // The cut is the turn's, durably and at once: the full reply stays, this adds what was heard and what was not.
        if (opts.turnId) fetch('/api/dev/turn/truncated', { method: 'POST', headers: { 'Content-Type': 'application/json' }, keepalive: true,
          body: JSON.stringify({ turnId: opts.turnId, spoken: lastReply.spoken, unsaid: lastReply.unsaid, ...(convo ? { conversation: convo.id } : {}) }) }).catch(() => {});
      }
      cutByGuest = false;
      tapFlush();
      urls.forEach((u) => URL.revokeObjectURL(u));
      if (opts.onClose) try { opts.onClose(heard); } catch (e) { /* the queue's bookkeeping */ }
      if (playback && playback.id === current) playback = null;
      // The reply is over: back to idle first, so restVoice re-arms the normal listening (standby), not
      // the louder barge-in bar that only applies while BellBot is actually talking.
      playbackFrom = 0;
      if (current === voiceAttempt) { if (voice.state === 'speaking' || voice.state === 'preparingSpeech') setVoice('idle'); restVoice(); }
      resolveFinished();
    };
    playback = { id: current, clip: () => audio, stop: () => { ended = true; queue.length = 0; if (audio) audio.stop(); try { speechSynthesis.cancel(); } catch (e) { /* none */ } close(); } };
    const started = () => { traceEvent('audio.play', { synth: 'kokoro' }); playbackFrom = performance.now(); if (current === voiceAttempt && voice.state !== 'speaking') setVoice('speaking'); };
    const next = async () => {
      if (closed || current !== voiceAttempt) return;
      if (playing) heard.done = Math.min(heard.started, heard.done + 1);
      if (!queue.length) { playing = false; if (ended) close(); return; }
      playing = true;
      heard.started += 1;
      const url = await queue.shift();
      if (closed || current !== voiceAttempt) { if (url) URL.revokeObjectURL(url); return; }
      if (!url) return next();
      urls.push(url);
      const decoded = await decodeClip(url).catch(() => null);
      if (!decoded || closed || current !== voiceAttempt) return next();
      audio = clipPlayer(decoded, { onEnded: next, onError: next });
      if (heldByDuck(audio)) return;
      started();
      audio.start();
    };
    return {
      finished,
      push(sentence) { heard.texts.push(String(sentence)); queue.push(renderTts(sentence)); if (!playing) next(); },
      end() { ended = true; if (!playing) close(); },
    };
  }
  async function voiceSpeak({ text }) {
    stopPlayback();
    if (voice.useHotelSpeech && ctl.offline) fail('This session is running in offline-only mode.');
    const current = voiceAttempt;
    setVoice('preparingSpeech');
    await ready;
    if (current !== voiceAttempt) return;
    // Streamed: the reply is cut into sentences; the first one plays as soon as it's ready
    // while the next ones are rendered in the background, one request ahead.
    const parts = String(text || '').slice(0, 600).match(/[^.!?;:]+[.!?;:]*\s*/g) || [];
    const sentences = parts.reduce((out, p) => {
      if (out.length && out[out.length - 1].length < 30) out[out.length - 1] += p; else out.push(p);
      return out;
    }, []).map((x) => x.trim()).filter(Boolean);
    const render = renderTts;
    tapStart();
    let first = serverVoice(guestLang) && sentences.length ? await render(sentences[0]) : null;
    if (current !== voiceAttempt) { if (first) URL.revokeObjectURL(first); return; }
    await new Promise((resolve, reject) => {
      const urls = [];
      const finish = (err) => { tapFlush(); traceEvent('audio.end', { error: err ? String(err.message || err) : '' }); if (playback && playback.id === current) playback = null; urls.forEach((u) => u && URL.revokeObjectURL(u)); if (current === voiceAttempt) { if (voice.state === 'speaking' || voice.state === 'preparingSpeech') setVoice('idle'); restVoice(); } err ? reject(err) : resolve(); };
      if (first) {
        let audio = null, stopped = false;
        playback = { id: current, clip: () => audio, stop: () => { stopped = true; if (audio) audio.stop(); finish(); } };
        const playAt = async (i, urlP) => {
          const url = await urlP;
          if (stopped || current !== voiceAttempt) return;
          if (!url) return i + 1 < sentences.length ? playAt(i + 1, render(sentences[i + 1])) : finish();
          urls.push(url);
          const next = i + 1 < sentences.length ? render(sentences[i + 1]) : null;
          const decoded = await decodeClip(url).catch(() => null);
          if (!decoded) return finish(new Error('The reply could not be played. Its text is available in the chat.'));
          if (stopped || current !== voiceAttempt) return;
          audio = clipPlayer(decoded, {
            onEnded: () => (next ? playAt(i + 1, next) : finish()),
            onError: () => finish(new Error('The reply could not be played. Its text is available in the chat.')),
          });
          if (heldByDuck(audio)) return;
          traceEvent('audio.play', { synth: 'kokoro', rate: audioContext().sampleRate });
          if (current === voiceAttempt && voice.state !== 'speaking') setVoice('speaking');
          audio.start();
        };
        playAt(0, Promise.resolve(first));
      } else finish(textOnlyNote()); // no open voice: text only
    });
  }

  /* ------------------------------------------------------------ face.recognize: who stands in front of the robot
     Real when face-models/ is installed (YuNet + SFace in the browser), compared only with guests who enrolled
     in this browser; otherwise "not configured". Nothing is kept for a face that matches nobody. */
  const MATCH = 0.363; // SFace's demo cosine threshold: a starting point, not a calibrated operating point
  // The last camera look, kept for the segment triage: how many faces, whether the closest one is turned to the
  // kiosk and near it, whether one of them is enrolled. Stamped, so a stale look (camera off, loop stopped) is
  // simply not sent with a turn.
  const recognizer = { video: null, stream: null, as: null, last: new Map(), look: null };

/** Facing and proximity from the largest face's keypoints and box (Look and Talk's cheap tricks). */
function lookSignals(faces, video, matched) {
  const face = faces[0];
  if (!face) return { faces: 0, facing: false, near: false, known: matched > 0 };
  const [, , w, h] = face.box;
  const [rightEye, leftEye, nose] = face.kps || [];
  let facing = false;
  if (rightEye && leftEye && nose) {
    // Looking at the kiosk the nose sits between the eyes; turned away it drifts past one of them.
    const eyeMid = (rightEye[0] + leftEye[0]) / 2;
    const eyeDist = Math.abs(leftEye[0] - rightEye[0]) || 1;
    facing = Math.abs(nose[0] - eyeMid) < 0.35 * eyeDist;
  }
  const frame = ((video && video.videoWidth) || 640) * ((video && video.videoHeight) || 480);
  return { faces: faces.length, facing, near: (w * h) / frame > 0.05, known: matched > 0 };
}
  async function enrollEmbedding(video) {
    try {
      const F = window.bellbotFace;
      if (!F || !video || !(await F.load())) return null;
      const face = await F.detect(video);
      return face ? await F.embed(video, face) : null;
    } catch (e) { return null; }
  }
  let cameraVersion = 0;
  function debugCamera(status, faces = []) {
    const video = document.getElementById('cameraDebugVideo');
    const stream = ['live', 'noModel', 'starting'].includes(status) ? recognizer.stream : null;
    if (video && video.srcObject !== stream) {
      video.srcObject = stream;
      if (stream) video.play().catch(() => {});
    }
    const overlay = document.getElementById('cameraDebugBoxes');
    if (overlay) {
      overlay.replaceChildren();
      if (faces.length) {
        overlay.setAttribute('viewBox', `0 0 ${recognizer.video.videoWidth} ${recognizer.video.videoHeight}`);
        overlay.setAttribute('preserveAspectRatio', 'xMidYMid slice');
        for (const { box: [x, y, width, height], label, known } of faces) {
          const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
          for (const [name, value] of Object.entries({ x, y, width, height })) rect.setAttribute(name, value);
          rect.setAttribute('vector-effect', 'non-scaling-stroke');
          if (label && !known) rect.classList.add('unknown');
          overlay.appendChild(rect);
          if (label) {
            const text = document.createElementNS('http://www.w3.org/2000/svg', 'text');
            // The debug view is mirrored (scaleX(-1)): flip the text back so it reads normally, at the box's left edge.
            text.setAttribute('x', -(x + width));
            text.setAttribute('transform', 'scale(-1,1)');
            text.setAttribute('y', Math.max(48, y - 10));
            text.setAttribute('font-size', Math.max(28, recognizer.video.videoWidth / 14));
            if (!known) text.classList.add('unknown');
            text.textContent = label;
            overlay.appendChild(text);
          }
        }
      }
    }
    emit('face.debugState', { status, faces: faces.length });
    emit('face.debugLabels', { faces: status === 'live' ? faces.map((f) => f.debug || { label: 'Face', matched: false }) : [] });
  }
  async function recognizeCamera(generation) {
    if (!recognizer.video) {
      recognizer.video = document.createElement('video');
      recognizer.video.muted = true; recognizer.video.playsInline = true;
      recognizer.video.className = 'recognize-video';
    }
    // Kept in the page (tiny and invisible): Chrome may stop updating a detached or off-screen video's frames.
    if (!recognizer.video.isConnected) {
      recognizer.video.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0.01;pointer-events:none;z-index:-1';
      document.body.appendChild(recognizer.video);
    }
    // a stream whose track ended (device released, tab suspended, another capture) is restarted
    if (recognizer.stream && recognizer.stream.getVideoTracks().some((t) => t.readyState === 'live')) {
      if (recognizer.video.paused) recognizer.video.play().catch(() => {});
      return true;
    }
    if (recognizer.stream) { recognizer.stream.getTracks().forEach((t) => t.stop()); recognizer.stream = null; }
    if (!navigator.mediaDevices || ctl.webcam === false) return false;
    debugCamera('starting');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480, facingMode: 'user' } });
      captureUnlocksAudio();
      if (generation !== cameraVersion) {
        stream.getTracks().forEach((track) => track.stop());
        return false;
      }
      recognizer.stream = stream;
      stream.getVideoTracks()[0].addEventListener('ended', () => {
        if (recognizer.stream === stream) recognizeStop('unavailable');
      }, { once: true });
      recognizer.video.srcObject = stream;
      debugCamera('starting');
      await recognizer.video.play();
      return true;
    } catch (e) {
      if (generation === cameraVersion && recognizer.stream) recognizeStop('unavailable');
      return false;
    }
  }
  function recognizeStop(status = 'paused') {
    cameraVersion++;
    if (recognizer.stream) recognizer.stream.getTracks().forEach((t) => t.stop());
    recognizer.stream = null;
    if (recognizer.video) recognizer.video.srcObject = null;
    debugCamera(status);
  }
  function recognized(ref) {
    const r = lookup(ref);
    recognizer.last.set(ref, Date.now());
    return { status: 'recognized', reference: ref, guestName: r ? r.guestName : ref, checkedIn: !!record(ref) };
  }
  // One look at the camera: every face in view, each matched on its own (people move; nothing is held).
  async function recognize() {
    if (gate.busy) {
      recognizeStop();
      return { status: 'paused' };
    }
    if (performance.now() < recognizer.absentUntil) {
      debugCamera('paused');
      return { status: 'noFace', recognized: [], unknown: 0 };
    }
    const generation = cameraVersion;
    if (recognizer.as) { // dev: report this guest for a few looks, as a real face in view would be
      debugCamera('paused');
      const ref = recognizer.as.ref;
      if (--recognizer.as.looks <= 0) recognizer.as = null;
      const r = recognized(ref);
      // The simulated guest stands in front of the kiosk looking at it: presence as a real look reports it.
      return { ...r, recognized: [{ reference: r.reference, guestName: r.guestName, checkedIn: r.checkedIn }], unknown: 0, faces: 1, facing: true, near: true };
    }
    if (!(await recognizeCamera(generation))) {
      if (generation === cameraVersion) debugCamera('unavailable');
      return { status: 'noCamera', message: 'The camera is not available.' };
    }
    const F = window.bellbotFace;
    const loaded = F && await F.load();
    if (generation !== cameraVersion) return { status: 'paused' };
    if (!loaded) {
      debugCamera('noModel');
      return { status: 'unavailable', message: 'Recognition model not configured.' };
    }
    let faces;
    try {
      faces = F.detectAll ? await F.detectAll(recognizer.video) : [await F.detect(recognizer.video)].filter(Boolean);
    } catch (error) {
      if (generation === cameraVersion) debugCamera('noModel');
      throw error;
    }
    if (generation !== cameraVersion) return { status: 'paused' };
    if (!faces.length) {
      recognizer.look = { at: Date.now(), faces: 0, facing: false, near: false, known: false };
      debugCamera('live', faces);
      return { status: 'noFace', recognized: [], unknown: 0, faces: 0, facing: false, near: false };
    }
    const enrolled = Object.entries(records()).filter(([, r]) => r && r.embedding && r.expiresAt > Date.now());
    const seen = new Map();
    let unknown = 0;
    for (const face of faces) {
      const probe = await F.embed(recognizer.video, face);
      let best = null, bestScore = -1;
      for (const [ref, r] of enrolled) {
        const score = F.cosine(probe, r.embedding);
        if (score > bestScore) { best = ref; bestScore = score; }
      }
      if (best && bestScore >= MATCH) { if (!seen.has(best)) seen.set(best, recognized(best)); } else unknown++;
      // Debug camera label: who this face matched (or the closest enrolled guest when below the threshold).
      const who = best && (lookup(best)?.guestName || best);
      face.label = best && bestScore >= MATCH ? `${who} · ${bestScore.toFixed(2)}` : `Unknown${who ? ` (closest ${who} · ${bestScore.toFixed(2)})` : ''}`;
      face.known = !!best && bestScore >= MATCH;
      face.debug = { label: face.label, matched: face.known, guestName: who || undefined, reference: best || undefined,
        score: best ? bestScore : undefined, threshold: MATCH, enrolledFaces: enrolled.length };
    }
    if (generation !== cameraVersion) return { status: 'paused' };
    recognizer.look = { at: Date.now(), ...lookSignals(faces, recognizer.video, seen.size) };
    debugCamera('live', faces);
    const list = [...seen.values()].map((r) => ({ reference: r.reference, guestName: r.guestName, checkedIn: r.checkedIn }));
    // The presence the page arms its microphone with: a face in view, and whether the closest one is
    // turned to the screen. The signals the segment triage already reads (facing, near); nothing new measured.
    const presence = { faces: faces.length, facing: !!recognizer.look.facing, near: !!recognizer.look.near };
    const first = list[0];
    return first ? { status: 'recognized', ...first, recognized: list, unknown, ...presence }
      : { status: 'unknown', recognized: [], unknown, ...presence };
  }

  /* ------------------------------------------------------------ mock camera at the face.preview rect */
  const camera = (() => {
    let el = null, video = null, stream = null, active = false;
    const api = { outcome: null };
    function ensure() {
      if (el) return;
      el = document.createElement('div');
      el.className = 'dev-camera-host';
      el.style.cssText = 'position:fixed;z-index:60;overflow:hidden;background:#171717;display:none';
      el.innerHTML = `<div class="dev-camera"><svg viewBox="0 0 200 200" aria-hidden="true"><ellipse cx="100" cy="92" rx="42" ry="54" fill="none" stroke="#5b6b66" stroke-width="3"/>
        <circle cx="84" cy="84" r="4" fill="#5b6b66"/><circle cx="116" cy="84" r="4" fill="#5b6b66"/><path d="M84 116q16 10 32 0" fill="none" stroke="#5b6b66" stroke-width="3"/></svg></div>
        <video muted playsinline style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover;transform:scaleX(-1);display:none"></video>
        <div class="dev-camera" style="pointer-events:none"><span class="dev-tag">Simulated TrueDepth</span></div>
        <div class="dev-camera" style="pointer-events:none"><div class="dev-tools" style="pointer-events:auto">
          <button data-o="pass">The guest</button><button data-o="unsure">Too close to call</button><button data-o="fail">Another person</button><button data-o="liveness">No depth (photo)</button></div></div>`;
      video = el.querySelector('video');
      el.addEventListener('click', (e) => {
        const b = e.target.closest('button[data-o]');
        if (!b) return;
        api.outcome = b.dataset.o;
        el.querySelectorAll('button[data-o]').forEach((x) => { x.style.outline = x === b ? '2px solid #fff' : ''; });
      });
      document.body.appendChild(el);
    }
    async function startVideo() {
      if (stream || !navigator.mediaDevices || ctl.webcam === false) return;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480 } });
        if (!el || el.style.display === 'none') { stopVideo(); return; }
        video.srcObject = stream; video.style.display = 'block'; await video.play();
      } catch (e) { stream = null; }
    }
    function stopVideo() { if (stream) stream.getTracks().forEach((t) => t.stop()); stream = null; if (video) { video.srcObject = null; video.style.display = 'none'; } }
    api.place = (rect) => {
      ensure();
      if (!rect) { el.style.display = 'none'; stopVideo(); return; }
      Object.assign(el.style, { display: 'block', left: rect.x + 'px', top: rect.y + 'px', width: rect.width + 'px', height: rect.height + 'px', borderRadius: (rect.radius || 0) + 'px' });
      startVideo();
    };
    api.scanning = (on) => { active = on; if (on) api.outcome = null; if (el) el.querySelectorAll('button[data-o]').forEach((x) => { x.style.outline = ''; x.disabled = !on; }); };
    // Keep the overlay over the preview while the page scrolls or resizes (the UI only reports on render).
    addEventListener('scroll', () => { const p = document.getElementById('scanPreview'); if (p && el && el.style.display !== 'none') { const r = p.getBoundingClientRect(); el.style.left = r.left + 'px'; el.style.top = r.top + 'px'; } }, true);
    api.video = () => (stream ? video : null);
    return api;
  })();

  /* ------------------------------------------------------------ room keys (simulated hotel lock system)
     The hotel's lock system issues key cards; BellBot only asks it to, for the open stay after a face match.
     A new key voids the stay's previous one. At most KEY_LIMIT keys per stay per hour. */
  const KEY_LIMIT = 3, KEY_WINDOW = 60 * 60 * 1000;
  const issuedKeys = new Map(); // by booking reference: [{ keyId, room, reason, issuedAt, valid }]
  let sessionFaceVerified = false;
  const roomNumberOf = (r) => (r && (r.roomNumber || (String(r.room || '').match(/\b\d{2,4}\b/) || [])[0])) || '214';
  function issueKey({ reference, reason }) {
    const ref = String(reference || '').trim().toUpperCase();
    if (!ledger || ledger.stay.confirmationCode !== ref) fail('Open your stay first.');
    if (!sessionFaceVerified) fail('I need a quick face check before I can ask for a new key.');
    if (!['checkIn', 'lost', 'notWorking'].includes(reason)) fail('Choose why you need a new key.');
    const r = lookup(ref);
    const room = roomNumberOf(r || { room: ledger.stay.roomName });
    const list = issuedKeys.get(ref) || [];
    const now = Date.now();
    if (list.filter((k) => now - k.issuedAt < KEY_WINDOW).length >= KEY_LIMIT) {
      fail('I’ve already printed three keys for this stay in the last hour. Please call the hotel on +41 61 000 00 00 for another one.');
    }
    const previous = list.find((k) => k.valid) || null;
    for (const k of list) k.valid = false;
    const key = { keyId: 'K-' + Math.random().toString(36).slice(2, 8).toUpperCase(), room, reason, issuedAt: now, valid: true };
    list.unshift(key);
    issuedKeys.set(ref, list);
    return { keyId: key.keyId, room, issuedAt: new Date(now).toISOString(), invalidated: previous ? previous.keyId : null };
  }

  let endReason = '';
  function clearVisit() {
    const closing = stayIsDurable() ? durableCall('session.end', {
      reference: ledger.stay.confirmationCode,
      // Hidden: a reload parks the conversation, so the server keeps the stay's turns (departure or the TTL ends them).
      parked: document.hidden,
      requestId: requestIdFor('session.end:' + ledger.stay.confirmationCode + ':' + visitEpoch),
    }).catch((e) => console.warn('[dev] durable session.end failed:', e.message)) : null;
    visitEpoch++;
    recognizer.last.clear();
    recognizer.as = null;
    if (pendingChooser) pendingChooser(null);
    if (gate.busy || gate.resetting) stop('Scan ended.');
    // A new visit is a new conversation: the next guest's page never restores this one, and the server deletes it.
    // A page that only went hidden (a reload) parks it instead: the page that loads next restores it.
    if (convo && document.hidden) tabStore.set('conversation', { ...convo, parkedAt: Date.now() });
    else { if (convo) endConversation(convo.id, endReason || 'session.end'); tabStore.set('conversation', null); }
    endReason = '';
    convo = null; restored = null; claimedJobs.clear(); knownAnswers.length = 0;
    cancelConcierge(); voiceStop(); speech.items.length = 0; jobsById.clear(); pendingJob = null; liveJobs = []; ledger = null; localOnly = false; sessionFaceVerified = false; proposals.clear(); sessionModel = null; choseModel = false;
    voice.useHotelSpeech = false;
    emit('dev.sheet', null);
    startArrival();
    return closing;
  }

  let kioskWatching = false;
  let kioskCheckIn = false;
  let watchVersion = 0;
  function enrolledVisitor() {
    return Object.keys(records()).filter((ref) => record(ref)).map(lookup).find(Boolean);
  }
  async function simulateArrival(known) {
    recognizer.absentUntil = 0;
    if (!kioskWatching || kioskCheckIn || document.hidden) return;
    const version = ++watchVersion;
    const guest = known && enrolledVisitor();
    if (known && (!guest || guest.reference === ledger?.stay.confirmationCode ||
        guest.reference === gate.checkedInGuest?.bookingReference)) return;
    const attempt = guest && await attempts(guest.reference);
    if (version !== watchVersion || document.hidden || (guest && !record(guest.reference))) return;
    clearVisit();
    const matched = guest && setReturningGate(guest, attempt);
    // pushGate publishes in a microtask. Deliver the fresh gate before changing screens.
    queueMicrotask(() => emit('kiosk.arrival', { known: !!matched }));
  }

  /* ------------------------------------------------------------ dev controls panel */
  function panel() {
    const box = document.createElement('div');
    box.id = 'devControls';
    box.style.cssText = 'position:fixed;right:10px;bottom:10px;z-index:200;font:13px/1.35 system-ui,sans-serif;color:#0b1220';
    const opt = (k, v, label) => `<label style="display:block"><input type="radio" name="dc-${k}" value="${v}" ${String(ctl[k]) === v ? 'checked' : ''}> ${label}</label>`;
    box.innerHTML = `<button id="devControlsToggle" hidden style="background:#ffd166;border-radius:8px;padding:6px 10px;font-weight:600">Dev controls</button>
      <div id="devControlsBody" hidden style="margin-top:6px;width:250px;max-height:70vh;overflow:auto;background:#fffdf5;border-radius:12px;padding:12px;box-shadow:0 0 0 2px #ffd166,0 12px 40px rgba(0,0,0,.3)">
        <b>Simulate kiosk arrival</b><div><button id="dcUnknown">Unrecognized visitor</button> <button id="dcKnown">Recognized guest</button></div>
        <div><button id="dcWalkAway">Walk away (8 seconds)</button></div>
        <div><button id="dcRecognizeAlex">Camera recognizes Alex Morgan</button></div>
        <small id="dcArrivalHint"></small><br>
        <b>Face scan result</b>${opt('face', 'pass', 'Pass (the guest)')}${opt('face', 'unsure', 'Unsure (quality)')}${opt('face', 'fail', 'Fail (another person)')}${opt('face', 'liveness', 'Liveness fail (no depth)')}
        <b>ID camera</b>${opt('id', 'normal', 'Choose a card')}${opt('id', 'unreadable', 'Unreadable')}${opt('id', 'notSpecimen', 'No SPECIMEN marking')}${opt('id', 'expired', 'Expired')}
        <b>Arrival check (on-device model)</b>${opt('check', 'normal', 'Simulated on-device assessment')}${opt('check', 'fail', 'Check fails')}${opt('check', 'missing', '8B not installed')}
        <b>Microphone</b>${opt('mic', 'auto', 'Mic + Parakeet, else typed')}${opt('mic', 'typed', 'Always typed')}
        <label style="display:block;margin-top:6px"><input type="checkbox" id="dcOffline" ${ctl.offline ? 'checked' : ''}> Offline (no Keera)</label>
        <label style="display:block"><input type="checkbox" id="dcFakeDownload" ${ctl.fakeDownload ? 'checked' : ''}> Replay the 8B download (UI review)</label>
        <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px">
          <button id="dcBackground" style="background:#fff;box-shadow:inset 0 0 0 1px #ccc;border-radius:6px;padding:4px 8px">App to background</button>
          <button id="dcForget" style="background:#fff;box-shadow:inset 0 0 0 1px #ccc;border-radius:6px;padding:4px 8px">Forget enrollments</button>
        </div>
        <p id="dcStatus" style="margin-top:8px;color:#555"></p>
      </div>`;
    document.body.appendChild(box);
    const body = box.querySelector('#devControlsBody');
    const toggle = () => { body.hidden = !body.hidden; status(); };
    const status = () => {
      const enrolled = !!enrolledVisitor();
      box.querySelector('#dcUnknown').disabled = !kioskWatching || kioskCheckIn;
      box.querySelector('#dcWalkAway').disabled = !kioskWatching;
      box.querySelector('#dcKnown').disabled = !kioskWatching || kioskCheckIn || !enrolled;
      box.querySelector('#dcArrivalHint').textContent = !kioskWatching ? 'Arrival detection paused.' : !enrolled ? 'Check in and enroll a demo guest to simulate recognition.' : '';
      const d = durableBackend();
      const where = d.state === 'up' ? `node · pi-durable ${d.piDurable} · ${d.store}` : d.state === 'probing' ? 'probing…' : `local — ${d.url} unreachable`;
      const state = (v, on) => (v === true ? on : v === 'preparing' ? 'preparing' : 'off');
      box.querySelector('#dcStatus').textContent = `Server: Apertus ${server.llm === true ? 'on' : server.llm === 'preparing' ? 'preparing' : 'off (no key)'} · voices ${state(server.tts, (server.ttsLangs || []).join('/') || 'on')} · ${server.sttEngine || 'speech-to-text'} ${state(server.stt, 'on')}\ndurable: ${where}`;
      box.querySelector('#dcStatus').style.whiteSpace = 'pre-wrap';
    };
    refreshPanel = status;
    status();
    box.querySelector('#devControlsToggle').addEventListener('click', toggle);
    addEventListener('keydown', (e) => { if (e.key === '`' && !/INPUT|TEXTAREA/.test((e.target.tagName || ''))) toggle(); });
    body.addEventListener('change', (e) => {
      const t = e.target;
      if (t.type === 'radio') ctl[t.name.slice(3)] = t.value;
      if (t.id === 'dcFakeDownload') {
        ctl.fakeDownload = t.checked;
        if (ctl.fakeDownload) startDefaultDownload();
        else { clearInterval(downloads.timer); Object.assign(downloads, { ready: false, voiceReady: false, done: 0, voiceDone: 0, timer: null }); }
        emit('models.downloads', downloadsState());
      }
      if (t.id === 'dcOffline') { ctl.offline = t.checked; emit('models.state', modelsState()); emit('voice.state', voiceStatus()); }
      saveCtl();
    });
    // the browser camera reports Alex Morgan (ML-2048) for a few looks, as if he stood in front of BellBot
    box.querySelector('#dcRecognizeAlex').addEventListener('click', () => { recognizer.as = { ref: 'ML-2048', looks: 3 }; });
    box.querySelector('#dcWalkAway').addEventListener('click', () => {
      recognizer.as = null;
      recognizer.absentUntil = performance.now() + 8500;
      const version = ++watchVersion;
      const visit = visitEpoch;
      body.hidden = true;
      // Also simulate a departure while a webcam permission prompt is unanswered.
      setTimeout(() => {
        if (version !== watchVersion || visit !== visitEpoch || !kioskWatching || document.hidden) return;
        clearVisit();
        emit('kiosk.departure', {});
      }, 8000);
    });
    for (const id of ['dcUnknown', 'dcKnown']) {
      box.querySelector('#' + id).addEventListener('click', () => {
        simulateArrival(id === 'dcKnown').then(() => { body.hidden = true; }, (error) => {
          box.querySelector('#dcArrivalHint').textContent = error.message;
        });
      });
    }
    box.querySelector('#dcBackground').addEventListener('click', () => { emit('app.phase', { phase: 'background' }); voiceStop(); });
    box.querySelector('#dcForget').addEventListener('click', async () => {
      store.set('records', {}); store.set('attempts', {}); D.reset(); ledgers.clear();
      // The durable service keeps its records: forget them for the stay in hand too, explicitly.
      const held = (arrival && arrival.reservation && arrival.reservation.reference) || (gate.checkedInGuest && gate.checkedInGuest.bookingReference) || null;
      if (durableUp() && held) {
        await durableCall('gate.startNewArrival', { reference: held, requestId: requestIdFor('gate.erase:' + held + ':' + (++scanSeq)) }).catch(() => {});
      }
      if (!gate.busy) startArrival();
      status();
    });
  }
  if (document.body) panel(); else addEventListener('DOMContentLoaded', panel);

  /* ------------------------------------------------------------ dev sheets for native screens */
  async function present({ screen, model }) {
    const visit = visitEpoch;
    if (screen === 'voiceModels') {
      await ready;
      if (visit !== visitEpoch) return;
      const html = `<div class="overlay"><div class="dev-sheet" role="dialog" aria-label="Voice models"><h3>Voice models (dev)</h3>
        <p>Open voices on the dev server (Kokoro, Piper for German): ${server.tts ? (server.ttsLangs || []).join(', ') || 'ready' : 'not configured'}. ${server.sttEngine || 'speech-to-text'}: ${server.stt === true ? 'ready' : 'not configured'}. Without a voice, replies are text only.</p>
        <p>Speech detection: ${(await window.BellBotVAD.load()) ? 'Silero VAD in the browser.' : 'Silero VAD model missing (run scripts/get-face-models.sh), so a loudness gate decides; noise may pass it.'}</p>
        <p>The iPad's voice bench (Chatterbox, system voices) is native only.</p><button class="cancel" data-act="dev:close">Close</button></div></div>`;
      return emit('dev.sheet', html);
    }
    if (screen !== 'modelTest') fail('Unknown screen.');
    const id = model || sessionModel;
    emit('dev.sheet', `<div class="overlay"><div class="dev-sheet" role="dialog" aria-label="Model test"><h3>Test selected model</h3><p>Asking ${esc(id)}…</p></div></div>`);
    let out;
    try { const res = await keeraCall('/api/dev/test', { model: cloudModel(id) }); out = `<p>${esc(res.prompt)}</p><p><b>${esc(res.reply)}</b></p>`; } catch (e) { out = `<p>${esc(e.message)}</p>`; }
    if (visit !== visitEpoch) return;
    emit('dev.sheet', `<div class="overlay"><div class="dev-sheet" role="dialog" aria-label="Model test"><h3>Test selected model</h3>${out}<button class="cancel" data-act="dev:close">Close</button></div></div>`);
  }

  /* ------------------------------------------------------------ methods */
  const methods = {
    'app.info': async () => {
      await Promise.all([ready, durableReady]);
      return { backend: 'dev', localOnly: false, forcedOffline: !!ctl.offline, version: 'dev', openTablet: new URLSearchParams(location.search).has('tablet'), durable: durableBackend(), visitorChat: true };
    },
    'gate.load': async () => {
      // DepthScanner.load(): arm the gate. The durable service is asked which records it holds; it is
      // never asked to clear one here (only gate.startNewArrival is an explicit new visit).
      gate.loaded = true;
      const visit = visitEpoch;
      const currentArrival = arrival;
      let held = null;
      if (durableUp()) held = await durableCall('gate.load', {}).catch(() => null);
      if (visit !== visitEpoch || currentArrival !== arrival || gate.busy || gate.checkedInGuest || arrival.reservation) return { ...gate };
      startArrival();
      const blockedStay = held && Array.isArray(held.stays) ? held.stays.find((s) => s.blocked) : null;
      if (blockedStay) {
        const known = lookup(blockedStay.reference);
        if (known && !gate.checkedInGuest) Object.assign(gate, { checkedInGuest: binding(known), deskRequired: true, message: A.guestText(blockedStay.record) });
      }
      pushGate();
      return { ...gate };
    },
    'gate.startNewArrival': async () => {
      // The explicit new visit: the only operation that clears a stay's record (A.clear).
      if (!(gate.loaded && !gate.busy && !gate.resetting)) return;
      const ref = (arrival && arrival.reservation && arrival.reservation.reference) || (gate.checkedInGuest && gate.checkedInGuest.bookingReference) || null;
      if (ref) {
        if (durableUp()) await durableCall('gate.startNewArrival', { reference: ref, requestId: requestIdFor('gate.startNewArrival:' + ref + ':' + (++scanSeq)) }).catch((e) => console.warn('[dev] durable new arrival failed:', e.message));
        else saveAttempts(ref, A.clear());
      }
      startArrival();
    },
    'gate.retry': () => { gate.loaded = true; startArrival(); },
    // "Try again" after a failed face match: forget the stay's attempts and reopen the verify step.
    'gate.retryFace': async () => {
      const g = gate.checkedInGuest;
      if (!g || gate.busy || gate.resetting) return { ...gate };
      await clearAttemptsFor(g.bookingReference);
      Object.assign(gate, { deskRequired: false, recordUnavailable: false });
      if (record(g.bookingReference)) Object.assign(gate, { enrolled: true, message: 'Let’s try again. Look straight at the camera.' });
      else if (signedForGate && signedForGate.reference === g.bookingReference) gate.message = 'Let’s try again. Look straight at the camera.';
      else startArrival();
      pushGate();
      return { ...gate };
    },
    // "Skip face check" after a failed match: clears the attempts and opens the stay without enrolling a face.
    'face.skip': async () => {
      const g = gate.checkedInGuest;
      if (!g || gate.busy || gate.resetting) throw new Error('There is no stay to open. Start the check-in again.');
      await clearAttemptsFor(g.bookingReference);
      Object.assign(gate, { deskRequired: false, recordUnavailable: false });
      stop('Face check skipped.');
      pushGate();
      return openSession(g.bookingReference, false, true);
    },
    'debug.guests': async () => { await D.sync(); return Promise.all(stays().map(async (r) => {
      const rec = record(r.reference);
      const a = await attempts(r.reference).catch(() => A.empty());
      return { reference: r.reference, guestName: r.guestName, room: r.room, enrolled: !!rec, hasFace: !!(rec && rec.embedding),
        blocked: blocked(a), qualityFailures: a.qualityFailures || 0, attemptText: guestText(a),
        inSession: !!(ledger && ledger.stay && ledger.stay.confirmationCode === r.reference),
        atGate: !!(gate.checkedInGuest && gate.checkedInGuest.bookingReference === r.reference) };
    })); },
    'debug.reverify': async ({ reference } = {}) => {
      const r = lookup(reference);
      if (!r) throw new Error(`No booking ${reference}.`);
      if (gate.busy) throw new Error('A face scan is running. Cancel it first.');
      await clearVisit();
      await clearAttemptsFor(r.reference);
      if (!(await returning(r))) throw new Error(`${r.guestName} has no current face enrollment. Check them in first.`);
      return { returning: true };
    },
    'gate.erase': async () => {
      if (gate.busy || gate.resetting) return;
      gate.resetting = true; gate.message = 'The device owner must authenticate to clear enrollment.'; pushGate();
      const ok = await chooser('Device owner authentication', 'Delete the hotel demo guest’s face template from this device.', [['yes', 'Authenticate as device owner']]);
      stop('Enrollment reset cancelled. Access stays locked.');
      if (!ok || !gate.checkedInGuest) return;
      saveRecord(gate.checkedInGuest.bookingReference, null);
      saveAttempts(gate.checkedInGuest.bookingReference, null);
      if (durableUp()) await durableCall('gate.startNewArrival', { reference: gate.checkedInGuest.bookingReference, requestId: requestIdFor('gate.erase:' + gate.checkedInGuest.bookingReference + ':' + (++scanSeq)) }).catch(() => {});
      startArrival();
    },
    'face.begin': () => faceBegin(),
    'face.cancel': () => { if (gate.busy) stop('Scan cancelled. Access stays locked.'); },
    'face.recognize': () => recognize(),
    'face.recognizeStop': () => recognizeStop(),
    // Opens the session of the guest face.recognize just reported (within 30 s), never any other reference.
    'face.openRecognized': async ({ reference }) => {
      const at = recognizer.last.get(reference);
      if (!at || Date.now() - at > 30000) fail('Look at the camera again.');
      if (ledger) {
        if (reference === ledger.stay.confirmationCode) return;
        const version = visitEpoch + 1;
        await clearVisit();
        if (version !== visitEpoch || kioskCheckIn || !kioskWatching || document.hidden || ledger) return;
      }
      await openSession(reference);
    },
    // dev only: the next face.recognize reports this guest, as if the camera had recognized them
    'dev.recognizeAs': ({ reference }) => { recognizer.as = { ref: reference, looks: 3 }; },
    'face.preview': ({ rect }) => { camera.place(rect && Number.isFinite(rect.x) ? rect : null); },
    'arrival.lookup': async ({ reference }) => {
      await D.sync();
      const found = lookup(reference);
      if (!found) fail('We couldn’t find that reference. Check your confirmation and try again.');
      if (await returning(found)) return { returning: true };
      arrival.reservation = found;
      pushArrival();
      return { returning: false };
    },
    'arrival.startSelfie': () => startSelfie(),
    'operator.demoGuests': async () => { await D.sync(); return demoGuestList(); },
    // Saved on the server: the check-in lookup in any tab or browser reads the same directory.
    'operator.addDemoGuest': async (args) => { const st = await addDemoGuest(args || {}); await issueDemoIDFor(st); return { reference: st.reference, guestName: st.guestName }; },
    'operator.demoIDCard': ({ reference }) => demoIDCard(reference),
    'operator.removeDemoGuest': async ({ reference }) => { await removeDemoGuest(reference); },
    'arrival.scanID': (args) => scanID(args),
    // Operator ID card test: one side, simulated read and assessment (the iPad uses Vision + local Apertus 8B).
    'idtest.scan': async (args) => {
      const key = await captureSpecimen('alex', ctl.id !== 'normal' ? ctl.id : null);
      if (!key) return { status: 'cancelled' };
      if (SCAN_ERRORS[key]) fail(SCAN_ERRORS[key]);
      const p = SPECIMENS[key].passport;
      const guestName = p.givenName + ' ' + p.surname;
      const expectedName = (args && args.guestName || '').trim() || guestName;
      const expectedEnding = ((args && args.documentEnding || '').trim() || p.documentEnding).slice(-4);
      emit('idtest.read', { status: 'read', guestName, documentEnding: p.documentEnding, portrait: true, expectedName, expectedEnding });
      await new Promise((r) => setTimeout(r, 1200));
      const issues = [];
      if (expectedName.toLowerCase() !== guestName.toLowerCase()) issues.push('nameMismatch');
      if (expectedEnding !== p.documentEnding) issues.push('docNumberMismatch');
      const verdict = !issues.length ? 'consistent' : issues.length === 1 && issues[0] === 'nameMismatch' ? 'needsReview' : 'inconsistent';
      return { status: 'read', guestName, documentEnding: p.documentEnding, portrait: true, expectedName, expectedEnding,
        verdict, issues, question: issues.length ? 'Does the guest have another ID that matches the booking?' : '', seconds: 1.2 };
    },
    'arrival.chooseSignedID': async () => {
      if (!arrival.reservation) return { status: 'cancelled' };
      const key = await chooser('Choose a signed demo ID', 'Files on this iPad (mock).', Object.entries(SIGNED_IDS).map(([k, v]) => [k, v.label + '.bellbotid']));
      if (!key) return { status: 'cancelled' };
      importID(key);
      return { status: 'accepted' };
    },
    'arrival.presentStagedID': () => { importID('alex'); return { status: 'accepted' }; },
    'arrival.rescan': () => resetArrival(false),
    'arrival.startOver': () => resetArrival(true),
    'arrival.confirm': async () => {
      const stay = confirmable(), a = arrival;
      if (!stay || !a.signedID || a.signedID.reference !== stay.reference || !samePassport(a.signedID.passport, a.passport)) return;
      if (gate.busy || gate.resetting || gate.recordUnavailable || gate.checkedInGuest) return;
      // The confirmed arrival is a durable fact (it goes in the stay log); the record stays put.
      if (durableUp()) await durableCall('arrival.confirm', { reference: stay.reference, requestId: requestIdFor('arrival.confirm:' + stay.reference) }).catch((e) => console.warn('[dev] durable arrival.confirm failed:', e.message));
      signedForGate = a.signedID;
      gate.checkedInGuest = binding(stay);
      gate.message = 'Match your live face to the signed portrait to enroll for this stay.';
      resetArrival(true);
      pushGate();
    },
    // The demo guest opens the same full stay as a checked-in guest (Keera models included), not an on-device-only one.
    'session.openSample': () => openSession('ML-2048', true),
    // A visitor (no booking, not checked in) talks with BellBot: no stay, no ledger, no key. The concierge
    // methods work as for a guest; stay.* and keys.issue refuse, as with no session (the page never calls them).
    'session.openVisitor': () => {
      if (ledger) fail('End this guest’s session first.');
      sessionModel = defaultSessionModel();
      emit('session.opened', { snapshot: null, guest: null, visitor: true, localOnly: false, sampleChat: false });
    },
    'session.end': clearVisit,
    'kiosk.watch': ({ enabled, checkIn }) => {
      kioskCheckIn = !!checkIn;
      if (!enabled) recognizeStop();
      kioskWatching = enabled === true;
      watchVersion++;
      emit('kiosk.status', { state: kioskWatching ? 'watching' : 'paused' });
      refreshPanel();
    },
    'stay.snapshot': () => staySnapshot(),
    'keys.issue': (args) => issueKey(args),
    'stay.propose': (args) => proposeStay(args),
    'stay.confirm': (args) => confirmStay(args),
    'models.list': async () => { await ready; return modelsState(); },
    'models.downloads': () => { if (ctl.fakeDownload) startDefaultDownload(); return downloadsState(); },
    'models.select': ({ id }) => { if (!localOnly || String(id).startsWith('local:')) { sessionModel = String(id); choseModel = true; } },
    'models.refresh': async () => {
      if (localOnly || ctl.offline || models.refreshing) return modelsState();
      models.refreshing = true; emit('models.state', modelsState());
      try {
        const res = await api('/api/dev/models');
        if (res.ok) { catalog = res.models; models.error = null; } else models.error = res.error;
      } catch (e) { models.error = e.message; }
      models.refreshing = false;
      const state = modelsState();
      emit('models.state', state);
      return state;
    },
    // Decided here, not by the router: the iPad has always routed with a fixed rule list, and the
    // guest's own words are the only thing a route needs. A chat turn streams the concierge's own
    // answer in app.js; a greeting never becomes "open your reservation".
    'concierge.route': async ({ text }) => localRoute(text),
    'concierge.classify': async ({ text, model }) => {
      const res = await keeraCall('/api/dev/classify', { text, model: cloudModel(model) });
      return { action: res.action };
    },
    'concierge.cancel': () => { dropAnswer(); cancelConcierge(); },
    'concierge.answer': (args) => conciergeAnswer(args),
    'concierge.transcript': () => restoreTranscript(),
    // The page made a reply itself: recorded (app.js sends the step and fixed copy only for check-in).
    'concierge.record': (args) => recordPage(args),
    // The session ended for a reason the backend does not see by itself (the kiosk saw the guest leave).
    'conversation.end': ({ reason } = {}) => {
      if (!convo) return false;
      endConversation(convo.id, String(reason || 'departure'));
      convo = null; restored = null; tabStore.set('conversation', null);
      return true;
    },
    // A reload in the middle of a conversation: which session it was in, whatever the time, as long as its session has
    // not ended (a session end clears it here) and the server still holds it (a TTL sweep may have deleted it).
    'conversation.restorable': async () => {
      if (!convo || !SAFE_ID.test(String(convo.id))) return null;
      let t = null;
      try { t = await readTranscript(convo.id); } catch (e) { t = null; }
      if (!t || !t.ok || !t.known) {
        traceEvent('conversation.gone', { conversation: convo.id, known: !!(t && t.known) });
        if (!ledger) { convo = null; tabStore.set('conversation', null); }
        return null;
      }
      fetched = t;
      traceEvent('conversation.restorable', { conversation: convo.id, idleMs: Date.now() - (convo.at || 0), parkedMs: convo.parkedAt ? Date.now() - convo.parkedAt : 0, entries: t.entries });
      return { id: convo.id, visitor: !!convo.visitor, reference: convo.reference || '' };
    },
    'session.restore': async () => {
      if (!convo || ledger) return false;
      if (convo.parkedAt) { delete convo.parkedAt; tabStore.set('conversation', convo); }
      if (convo.reference && lookup(convo.reference)) { await openSession(convo.reference); return true; }
      sessionModel = defaultSessionModel();
      emit('session.opened', { snapshot: null, guest: null, visitor: true, localOnly: false, sampleChat: false, restored: true });
      return true;
    },
    // "mhm" while BellBot talks: the guest is listening. app.js makes no turn of it.
    'concierge.isBackchannel': ({ text }) => FILLER.test(String(text || '')) || (replyActive() && BACKCHANNEL.test(String(text || ''))),
    'concierge.speakAnswer': () => speakAnswer(),
    'concierge.dropAnswer': () => dropAnswer(),
    'voice.status': async () => { await ready; return voiceStatus(); },
    'voice.start': () => voiceStart(),
    // The ready bar's retry and its first reading: re-poll now, restart the warm watch after a failure.
    'ready.status': async () => {
      await serverStatus();
      if (!readyGates().audio) { try { audioContext(); } catch (e) { /* no WebAudio */ } }
      watchSpeechWarm();
      return readyGates();
    },
    'voice.finish': () => voiceFinish(),
    'voice.speak': (args) => voiceSpeak(args),
    'voice.stop': () => voiceStop(),
    'voice.setHotelSpeech': ({ on }) => { voice.useHotelSpeech = !localOnly && !!on; emit('voice.state', voiceStatus()); return voiceStatus(); },
    'native.present': (args) => present(args),
    'operator.status': async () => {
      await ready;
      // The key lives on the server: the only thing the page learns is whether one is configured.
      const s = await serverStatus();
      return { issuerInstalled: true, issuerStaged: false, eightBInstalled: downloads.ready, eightBNote: 'Not used in the browser (Apertus runs on the server endpoint).', eightBFile: 'apertus-v1.5-8b-text-q4_k_m.gguf', keeraConfigured: !!s.keeraConfigured, speechHost: s.tts ? 'speech server (Kokoro, Piper, Parakeet)' : null, speechAddress: '', webUI: true };
    },
    'operator.chooseIssuerKey': () => ({ message: 'The browser uses a built-in demo issuer. Hotel public key installed.' }),
    'operator.importEightB': () => fail('The offline 8B model runs only on the iPad. In a browser, Apertus runs on Keera through the dev server.'),
    'operator.cancelImport': () => {},
    // In a browser the key is the dev server's: one POST to the same origin, and the server writes it
    // to the git-ignored .env (0600) and swaps it into the running config. Nothing comes back but
    // "configured", and the field is cleared before the call so the key is not left in the DOM.
    'operator.saveKeeraKey': async ({ key } = {}) => {
      const r = await fetch('/api/operator/keera-key', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key }) });
      const data = await r.json().catch(() => ({ ok: false, error: 'The dev server returned an invalid response.' }));
      if (!r.ok || !data.ok) throw new Error(data.error || 'The dev server refused the key.');
      await serverStatus();
      return { message: 'Key saved on the dev server. It never reaches this page, and the next request uses it.' };
    },
    'operator.removeKeeraKey': async () => {
      const r = await fetch('/api/operator/keera-key', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ remove: true }) });
      const data = await r.json().catch(() => ({ ok: false, error: 'The dev server returned an invalid response.' }));
      if (!r.ok || !data.ok) throw new Error(data.error || 'The dev server could not remove the key.');
      await serverStatus();
      return { message: 'Key removed from the dev server.' };
    },
    'operator.saveSpeech': () => fail('In a browser the speech server provides speech (Kokoro, Piper and Parakeet).'),
    'operator.setWebUI': () => fail('The native SwiftUI screens exist only on the iPad.'),
    'lobby.call': () => {},
  };

  // A job's line (concierge.next) carries its whole text so far on every chunk: the trace keeps its first
  // and its final, not every cumulative copy (concierge.delta is condensed in traceEvent).
  const traceOpen = new Set();
  function traceWorthy(name, p) {
    if (name !== 'concierge.next' || !p || p.progress) return true;
    const key = 'next:' + p.id;
    if (p.final) { traceOpen.delete(key); return true; }
    if (traceOpen.has(key)) return false;
    traceOpen.add(key);
    return true;
  }
  N.useDevBackend({
    attach(fn) { emit = (name, payload) => { if (traceWorthy(name, payload)) traceEvent(name, payload); return fn(name, payload); }; },
    async call(method, args) {
      const fn = Object.prototype.hasOwnProperty.call(methods, method) ? methods[method] : null;
      if (!fn) throw new Error(`Unknown method ${method}.`);
      const quiet = /^(voice\.status|face\.|camera\.|durable\.|app\.status)/.test(method);
      const t0 = performance.now();
      if (!quiet) traceEvent('call.' + method, args && JSON.stringify(args).length < 400 ? args : { size: JSON.stringify(args || {}).length });
      try {
        const out = await fn(args || {});
        if (!quiet) traceEvent('done.' + method, { ms: Math.round(performance.now() - t0), out: out && JSON.stringify(out).slice(0, 300) });
        return out;
      } catch (e) {
        if (!quiet) traceEvent('fail.' + method, { ms: Math.round(performance.now() - t0), error: String(e && e.message || e) });
        throw e;
      }
    },
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      recognizeStop();
      emit('app.phase', { phase: 'background' });
    }
  });
  resetArrival(true);
})();
