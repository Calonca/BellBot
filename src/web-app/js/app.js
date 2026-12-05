/* BellBot web UI: the SwiftUI app's screens re-created in HTML.
   Lobby (LobbyGuestExperience) → guest tablet → arrival (PassportCheckInView) → face enrollment or
   verification (DepthGateView) → concierge (WayfinderChatView, ConciergeView dashboard, sheets).
   All device work goes through window.bellbotNative (js/bridge.js). */
(() => {
  'use strict';
  const N = window.bellbotNative;
  const G = window.BaselGuide;
  const REDUCED = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const app = document.getElementById('app');
  // ?tablet=1 (browser only): a clean guest screen, without the yellow dev buttons. It never hides the 3D/2D
  // switch and never picks the view: ?view=2d or ?view=3d does that, and the default is the 3D lobby.
  const tabletPreview = N.backend === 'dev' && new URLSearchParams(location.search).has('tablet');
  document.body.classList.toggle('guest-tablet-preview', tabletPreview);

  /* ------------------------------------------------------------ helpers */
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const icon = (name, cls = '') => `<svg class="i ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${window.LUCIDE[name] || ''}</svg>`;
  const ZONE = 'Europe/Zurich';
  const dateFmt = new Intl.DateTimeFormat('en-CH', { dateStyle: 'medium', timeZone: ZONE });
  const dateTimeFmt = new Intl.DateTimeFormat('en-CH', { dateStyle: 'medium', timeStyle: 'short', timeZone: ZONE });
  const hotelDate = (iso, time) => (time ? dateTimeFmt : dateFmt).format(new Date(iso));
  const dayFmt = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: ZONE });
  const partsFmt = new Intl.DateTimeFormat('en-GB', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: ZONE });
  const zurichDay = (iso) => dayFmt.format(new Date(iso));
  function zurichMinutes(iso) {
    const p = Object.fromEntries(partsFmt.formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
    return +p.hour * 60 + +p.minute;
  }
  function zurichOffset(ms) {
    const p = Object.fromEntries(partsFmt.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - Math.floor(ms / 60000) * 60000;
  }
  function zurichInstant(day, minutes) {
    const [y, m, d] = day.split('-').map(Number);
    const wall = Date.UTC(y, m - 1, d, Math.floor(minutes / 60), minutes % 60);
    let t = wall - zurichOffset(wall);
    t = wall - zurichOffset(t);
    return new Date(t).toISOString();
  }
  function addDays(day, n) {
    const [y, m, d] = day.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
  }
  const dayLabel = (day) => dateFmt.format(new Date(day + 'T12:00:00Z'));
  const timeLabel = (min) => String(Math.floor(min / 60)).padStart(2, '0') + ':' + String(min % 60).padStart(2, '0');
  const errorText = (e) => (e && e.message) || String(e || 'Something went wrong.');
  // Every line BellBot says also shows on its face (BellBotAvatar.say picks the feeling from the words).
  let saidAt = 0;
  const call = (method, args) => {
    if (method === 'voice.speak' && window.BellBotAvatar) { saidAt = Date.now(); window.BellBotAvatar.say(args && args.text); }
    return N.call(method, args);
  };
  const avatarReact = (what) => { if (window.BellBotAvatar) window.BellBotAvatar.react(what); };

  /* ------------------------------------------------------------ 2D / 3D view */
  function initialView() {
    const v = new URLSearchParams(location.search).get('view');
    if (v === '2d' || v === '3d') return v;
    return N.backend === 'native' || REDUCED ? '2d' : '3d';
  }
  const viewBar = document.createElement('div');
  viewBar.className = 'view-toggle';
  document.body.appendChild(viewBar);
  const sceneStatus = document.createElement('span');
  sceneStatus.className = 'scene-status';
  sceneStatus.setAttribute('role', 'status');
  viewBar.after(sceneStatus);
  let sceneLoading = false;
  let zoomed = false;
  function renderViewBar() {
    viewBar.hidden = N.backend === 'native' && !!S.gate.busy; // Keep the live camera preview in screen coordinates.
    viewBar.innerHTML = `<div class="segmented" role="group" aria-label="View">
        <button data-view="2d" class="${(S.pendingView || S.view) === '2d' ? 'on' : ''}" aria-pressed="${(S.pendingView || S.view) === '2d'}" title="What the guest sees on BellBot’s screen">${icon('square')}Robot screen</button>
        <button data-view="3d" class="${(S.pendingView || S.view) === '3d' ? 'on' : ''}" aria-pressed="${(S.pendingView || S.view) === '3d'}" title="The lobby seen by an observer, with BellBot’s live screen">${icon('box')}Third person view</button></div>`;
  }
  viewBar.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.view) { director.manual(b.dataset.view); setView(b.dataset.view); }
    else if (b.dataset.zoom) { zoomed = !zoomed; sceneCall(zoomed ? 'focusTablet' : 'observe'); renderViewBar(); }
  });
  // Robot screen ⇄ third person: the camera flies out of BellBot's screen (filling the window) to the
  // observer shot, or back in; a still copy of the screen cross-fades so nothing jumps.
  const FLY_MS = +new URLSearchParams(location.search).get('flyMs') || 800; // ?flyMs= slows it down for checks
  let flight = null; // { target, timer }
  // shot: where a 3D view lands, 'observer' (the guest in front of BellBot) or 'follow' (keep the escort framed).
  function setView(v, immediate = false, shot = 'observer') {
    sceneStatus.textContent = '';
    S.pendingView = null;
    if (v === '3d' && !S.sceneReady) {
      S.pendingView = v;
      sceneStatus.textContent = 'Opening lobby…';
      renderViewBar();
      loadScene();
      return;
    }
    const animate = S.sceneReady && !immediate && !REDUCED && tablet;
    if (flight) { clearTimeout(flight.timer); flight = null; }
    if (S.view === v) {
      S.pendingView = null;
      // clicked again mid-flight (back toward the view we are still in): fly back out
      if (v === '3d' && animate) sceneCall('flyTo', shot, FLY_MS);
      renderViewBar();
      return;
    }
    if (location.protocol !== 'file:') {
      const url = new URL(location.href);
      url.searchParams.set('view', v);
      history.replaceState(null, '', url);
    }
    if (!animate) {
      switchView(v);
      applyView(false, shot);
      return;
    }
    if (v === '3d') {
      sceneCall('resume');
      sceneCall('flyTo', shot, FLY_MS, true); // starts with the screen fitted to the window, then flies out
      switchView('3d');
    } else {
      flight = { target: '2d', timer: 0 };
      S.pendingView = '2d';
      renderViewBar();
      sceneCall('flyTo', 'screen', FLY_MS);
      flight.timer = setTimeout(() => {
        flight = null;
        S.pendingView = null;
        switchView('2d');
        sceneCall('pause');
      }, FLY_MS + 40);
    }
  }
  function switchView(v) {
    S.view = v;
    zoomed = false;
    // Same element, same layout: only its transform changes (fitted in 2D, on the robot in 3D).
    if (tablet) tablet.root.style.visibility = '';
    lastMatrix = ''; lastVisible = null;
    sceneCall('draw', v === '3d'); // Robot screen view covers the lobby: it keeps running (escorts), undrawn
    applyView(true);
    render();
  }
  // Third person view: BellBot's screen is for looking at, not using. A click on it is not passed to the app;
  // it flies the camera into the screen (Robot screen view), where the guest UI is usable.
  document.addEventListener('click', (e) => {
    // Operator setup is a form: its clicks belong to the form (Save key), not to the camera.
    if (S.screen === 'setup') return;
    if (S.view !== '3d' || !tablet || !tablet.root.contains(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    director.manual('2d');
    setView('2d');
  }, true);
  function applyView(quiet, shot = 'observer') {
    lobby.classList.toggle('view-2d', S.view === '2d');
    lobby.classList.toggle('view-3d', S.view === '3d');
    renderViewBar();
    if (!S.sceneReady || quiet) return;
    sceneCall('draw', S.view === '3d');
    if (S.view === '3d') { sceneCall('resume'); if (shot === 'observer') sceneCall('observe'); } else sceneCall('pause');
  }

  /* ------------------------------------------------------------ camera director */
  /* One table maps what BellBot's screen shows to a view (README "Camera director"). The kind comes from the
     screen and the open sheet only: chat lines, captions, progress and the HUD never move the camera.
     screen2d: the camera dollies into the tablet and ends in the Robot screen view. lobby3d: the observer shot
     with the HUD. follow3d: the lobby while BellBot drives, the scene camera framing the escort. null: no change. */
  const VIEW_FOR = {
    lobby: 'lobby3d',            // BellBot's face: idle, greeting
    concierge: 'lobby3d',        // the chat: small talk (captions in the HUD)
    arrival: 'screen2d',         // check-in steps: stay, ID, face
    dash: 'screen2d',            // the stay after check-in
    sheet: 'screen2d',           // stay or booking review, car ride review, maps, places, history
    'indoor:offer': 'screen2d',  // the floor plan, "Take me there"
    'indoor:walking': 'follow3d',// walking to reception, show the way, going to the key desk
    'indoor:arrived': 'screen2d',// "Here is…", "Your key for room 214"
    'key:printing': 'follow3d',  // the desk encoder writes the card
    'key:ready': 'screen2d',     // key status
    setup: null,                 // operator form: leave the view alone
  };
  function directorKind() {
    const sc = uiScreen().screen, sh = uiSheet(), c = S.screen === 'concierge' ? S.chat : null;
    if (sc === 'setup') return { kind: 'setup', major: 'setup' };
    if (sh.kind === 'indoor') return { kind: 'indoor:' + sh.state, major: 'indoor:' + sh.state + ':' + sh.value };
    if (sh.kind) return { kind: 'sheet', major: 'sheet:' + sh.kind };
    if (c && c.key) return { kind: 'key:' + (c.key.state === 'printing' ? 'printing' : 'ready'), major: 'key:' + c.key.state };
    return { kind: sc, major: sc };
  }
  /* The screen state machine's page half (the table and the transition rule are the server's, agent/states.ts). Each screen
     or sheet BellBot opens is a state owned by a conversation topic: how the page reads it (sent with every turn, with
     waiting = a flow the guest has not finished) and closes it (on the server's "close"). */
  const SCREEN_STATE = {
    map: { state: 'map', close: (c) => { c.map = null; } },
    navigate: { state: 'map', close: (c) => { c.map = null; } },
    nearby: { state: 'map', close: (c) => { c.map = null; } },
    indoor: { state: 'indoor', waiting: (c) => c.indoor.state === 'walking', close: (c) => { c.indoor = null; } },
    stay: { state: 'stay', waiting: () => !!(S.sheet && S.sheet.proposal && !S.sheet.receipt), close: () => { S.sheet = null; } },
    carEditor: { state: 'ride', waiting: () => !!(S.sheet && S.sheet.proposal && !S.sheet.receipt), close: () => { S.sheet = null; } },
    key: { state: 'key', waiting: (c) => c.key.state === 'printing', close: (c) => { c.key = null; } },
    arrival: { state: 'checkin', waiting: () => true, close: () => {} },
  };
  function screenState() {
    const sh = uiSheet(), c = S.screen === 'concierge' ? S.chat : null;
    const kind = sh.kind || (c && c.key ? 'key' : uiScreen().screen === 'arrival' ? 'arrival' : null);
    const row = kind && (SCREEN_STATE[kind] || (S.sheet ? SCREEN_STATE.stay : null));
    if (!row) return null;
    const value = String(sh.value || (kind === 'key' ? c.key.room || '' : '') || '');
    return { kind: row.state, value, waiting: !!(row.waiting && row.waiting(c)), row };
  }
  const director = (() => {
    const SETTLE_MS = 300, DWELL_MS = 1500; // a kind must hold 300 ms; a view holds at least 1.5 s
    const off = N.backend === 'native' || new URLSearchParams(location.search).get('director') === 'off';
    let state = null; // set on the first update (S is not built yet): lobby3d | zoomingIn | screen2d | zoomingOut | follow3d
    let major = null, override = null, settle = 0, since = 0, flyTimer = 0;
    const explicit = new URLSearchParams(location.search).get('view'); // ?view= is the operator's choice for the first screen
    const trace = (to, why) => uiTrace('ui.director', { from: state, to, why, kind: directorKind().kind });
    function enter(s) { state = s; since = Date.now(); }
    function go(target, why) {
      clearTimeout(flyTimer);
      const want2d = target === 'screen2d';
      if (want2d === (S.view === '2d') && !S.pendingView) {
        if (state !== target) { trace(target, why); enter(target); }
        return;
      }
      trace(target, why);
      enter(want2d ? 'zoomingIn' : 'zoomingOut');
      setView(want2d ? '2d' : '3d', false, target === 'follow3d' ? 'follow' : 'observer');
      flyTimer = setTimeout(() => enter(target), REDUCED ? 0 : FLY_MS + 60);
    }
    function decide() {
      settle = 0;
      const k = directorKind(), target = VIEW_FOR[k.kind];
      if (k.major !== major) { major = k.major; override = null; }
      if (override || !target) return;
      if (state === 'zoomingIn' || state === 'zoomingOut') { settle = setTimeout(decide, FLY_MS); return; }
      const want = target, have = state;
      if (want === have) return;
      const wait = DWELL_MS - (Date.now() - since);
      if (wait > 0) { settle = setTimeout(decide, wait); return; }
      go(want, k.kind);
    }
    return {
      get state() { return state; },
      update() {
        if (off) return;
        const k = directorKind();
        if (major === null) { major = k.major; state = S.view === '2d' ? 'screen2d' : 'lobby3d'; if (explicit) override = { view: explicit }; }
        if (k.major === major && (override || VIEW_FOR[k.kind] === state)) return;
        clearTimeout(settle);
        settle = setTimeout(decide, SETTLE_MS);
      },
      // The guest or operator chose a view: keep it until the screen shows something else.
      manual(v) { override = { view: v }; clearTimeout(settle); clearTimeout(flyTimer); trace(v === '2d' ? 'screen2d' : 'lobby3d', 'manual'); enter(v === '2d' ? 'screen2d' : 'lobby3d'); },
    };
  })();
  window.bellbotDirector = director;
  // 3D: map the live screen (a 768×512 DOM element) onto the robot screen's projected corners every frame.
  // The guest's screen is laid out once at the robot screen's aspect (512:342), sized from the window so
  // text stays readable; only window resizes change it, never the view switch.
  const SCREEN_ASPECT = 512 / 342;
  let SCREEN_W = 768, SCREEN_H = 513;
  function screenLayout() {
    const W = window.innerWidth, H = window.innerHeight;
    SCREEN_W = Math.round(Math.max(768, Math.min(1366, Math.min(W, H * SCREEN_ASPECT))));
    SCREEN_H = Math.round(SCREEN_W / SCREEN_ASPECT);
    const scale = Math.min(W / SCREEN_W, H / SCREEN_H);
    return { scale, x: (W - SCREEN_W * scale) / 2, y: (H - SCREEN_H * scale) / 2 };
  }
  function adj(m) {
    return [m[4] * m[8] - m[5] * m[7], m[2] * m[7] - m[1] * m[8], m[1] * m[5] - m[2] * m[4],
      m[5] * m[6] - m[3] * m[8], m[0] * m[8] - m[2] * m[6], m[2] * m[3] - m[0] * m[5],
      m[3] * m[7] - m[4] * m[6], m[1] * m[6] - m[0] * m[7], m[0] * m[4] - m[1] * m[3]];
  }
  function mul(a, b) {
    const c = [];
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) c[3 * i + j] = a[3 * i] * b[j] + a[3 * i + 1] * b[3 + j] + a[3 * i + 2] * b[6 + j];
    return c;
  }
  function basis(p) {
    const m = [p[0][0], p[1][0], p[2][0], p[0][1], p[1][1], p[2][1], 1, 1, 1];
    const a = adj(m), v = [p[3][0], p[3][1], 1];
    const k = [a[0] * v[0] + a[1] * v[1] + a[2] * v[2], a[3] * v[0] + a[4] * v[1] + a[5] * v[2], a[6] * v[0] + a[7] * v[1] + a[8] * v[2]];
    return mul(m, [k[0], 0, 0, 0, k[1], 0, 0, 0, k[2]]);
  }
  // Runs inside robot-sim's render loop, right after renderer.render, so the screen never lags the camera.
  let lastMatrix = '', lastVisible = null;
  function projectScreen(api) {
    if (S.view !== '3d' || !tablet) return;
    const shot = api.screenCorners();
    const src = [[0, 0], [SCREEN_W, 0], [SCREEN_W, SCREEN_H], [0, SCREEN_H]];
    const t = mul(basis(shot.corners), adj(basis(src)));
    // 7 significant digits: sub-pixel exact, and a camera at rest gives the same string (no style write per frame)
    const n = t.map((x) => +(x / t[8]).toPrecision(7));
    const matrix = `matrix3d(${n[0]},${n[3]},0,${n[6]},${n[1]},${n[4]},0,${n[7]},0,0,1,0,${n[2]},${n[5]},0,${n[8]})`;
    if (matrix !== lastMatrix) { tablet.root.style.transform = matrix; lastMatrix = matrix; }
    if (shot.facing !== lastVisible) { tablet.root.style.visibility = shot.facing ? '' : 'hidden'; lastVisible = shot.facing; }
  }
  function hookScene() {
    try {
      const api = scene.contentWindow && scene.contentWindow.bellbot;
      if (api && api.onFrame) api.onFrame(() => projectScreen(api));
      if (api && api.frontCanvas) api.frontCanvas(frontCanvas);
    } catch (e) { /* frame not reachable: the screen stays 2D-only */ }
  }
  // Wheel and trackpad pinch (ctrl+wheel) over the 3D view dolly the camera, never the page.
  window.addEventListener('wheel', (e) => {
    if (S.view !== '3d') return;
    e.preventDefault();
    if (e.target.closest && e.target.closest('.tablet.in3d .scroll, .tablet.in3d .sheet-body, .tablet.in3d .page-body, .tablet.in3d .dash-body') && !e.ctrlKey) {
      // let the app's own lists scroll, without page zoom
      const box = e.target.closest('.scroll, .sheet-body, .page-body, .dash-body');
      box.scrollTop += e.deltaY;
      return;
    }
    sceneCall('dolly', e.ctrlKey ? e.deltaY * 4 : e.deltaY);
  }, { passive: false });
  for (const type of ['gesturestart', 'gesturechange']) document.addEventListener(type, (e) => { if (S.view === '3d') e.preventDefault(); }, { passive: false });
  // Mirror BellBot's mood on the robot in 3D (ears, mouth, scan beam).
  let sceneMood = null;
  function mirrorMood() {
    if (S.view !== '3d' || !S.sceneReady) return;
    const m = S.screen === 'concierge' ? mood() : (S.gate && S.gate.busy ? 'scan' : 'idle');
    if (m === sceneMood) return;
    sceneMood = m;
    sceneCall('face', m);
    sceneCall('listen', m === 'listening');
  }

  /* ------------------------------------------------------------ state */
  const START_SCREEN = 'home'; // BellBot's face; check-in is one tap (or one recognition) away
  const S = {
    camera: null, // browser: 'active' | 'noModel' | 'unavailable', from the recognition loop
    recognize: { greeted: {}, quietUntil: 0, greeting: null, invite: '', invitedAt: 0 },
    tabletOpen: false, expanded: false, sceneReady: false,
    view: initialView(), // 2d: the guest's screen full size · 3d: the lobby seen by an observer, the screen on the robot
    // home (BellBot's face, looking for a known guest) | gate (check-in) | setup | concierge. The iPad starts at
    // check-in until it can recognize guests (face.recognize is a native TODO).
    screen: START_SCREEN,
    gate: { loaded: false }, arrival: { reservation: null, check: { state: 'idle' } },
    reference: '', note: '', enterReference: false, showingOptions: false, arrivalPending: null,
    showingHelp: false, confirmingReset: false,
    setup: null, chat: null, dash: null, sheet: null, models: null, menu: null, dialog: null, devSheet: null,
    downloads: { models: [] },
    info: { localOnly: false, backend: N.backend },
  };

  /* ------------------------------------------------------------ ready bar
     Until 2026-12-05 the page said "Listening" as soon as it rendered, while Parakeet and Kokoro were
     still loading and before any touch had opened the microphone. The traces show what that cost: the
     first guest turn was "It loaded." / "You can talk now.", answered "Sorry, could you say that again?"
     with reply heard:0. Four labelled gates, each filled by its own event; the listening line appears
     only when all four are true. The estimates are the measured cold starts: speech recognition 3.1 s
     (sttWarmMs), the reply voice 2.0-2.7 s (ttsWarmMs), the model under 1 s (much longer while a local
     model prepares), the microphone on the first face in front of the camera. */
  const READY_ORDER = ['speech', 'voice', 'model', 'mic'];
  const READY_LABEL = { speech: 'Speech recognition', voice: 'Voice', model: 'Language model', mic: 'Microphone' };
  const READY_WAIT = { speech: 'loading the recogniser', voice: 'loading the reply voice', model: 'reaching the model', mic: 'waiting for someone in front of the camera' };
  const READY_TIMEOUT = { speech: 30000, voice: 25000, model: 45000, mic: Infinity };
  S.ready = {
    t0: performance.now(), known: false, ready: false, allTraced: false, tts: false, audio: false,
    gates: {
      speech: { done: false, at: null, failed: '', note: '', est: 3100 },
      voice: { done: false, at: null, failed: '', note: '', est: 2400 },
      model: { done: false, at: null, failed: '', note: '', est: 1600 },
      mic: { done: false, at: null, failed: '', note: '', est: 0 },
    },
  };
  const traceUi = (name, payload) => { try { window.bellbotTrace && window.bellbotTrace(name, payload); } catch (e) { /* no dev trace */ } };
  // In the browser the gates always exist: the bar shows from the first paint (all pending), not only
  // after the first status poll. On the iPad no gate events arrive, so the page keeps its old line.
  const readyKnown = () => N.backend === 'dev' || N.backend === 'native';
  const readyNow = () => !readyKnown() || S.ready.ready;
  function applyGate(key, done, opts) {
    const o = opts || {};
    const r = S.ready, g = r.gates[key];
    let changed = false;
    if (o.fail) {
      if (g.failed !== o.fail) {
        g.failed = o.fail; g.done = false; changed = true;
        traceUi('ui.ready', { gate: key, ms: Math.round(performance.now() - r.t0), failed: true });
      }
      return changed;
    }
    if (g.failed) { g.failed = ''; changed = true; }
    if (done) { if (g.note) { g.note = ''; changed = true; } }
    else if (o.note && g.note !== o.note) { g.note = o.note; changed = true; }
    if (o.est > 0 && g.est !== o.est) g.est = o.est;
    if (done && !g.done) {
      g.done = true; g.at = Math.round(performance.now() - r.t0);
      traceUi('ui.ready', { gate: key, ms: g.at });
      changed = true;
    } else if (!done && g.done) { g.done = false; g.at = null; changed = true; }
    return changed;
  }
  function refreshReady() {
    const r = S.ready;
    // The sound starts once the arrival camera is open (a capturing page may play without a gesture,
    // src/web-app/README.md). Nobody is asked to tap.
    applyGate('voice', r.tts && r.audio, { note: !r.tts ? READY_WAIT.voice : !r.audio ? 'starts with the camera' : '' });
    const all = READY_ORDER.every((k) => r.gates[k].done);
    if (all && !r.ready) {
      r.ready = true;
      if (!r.allTraced) { r.allTraced = true; traceUi('ui.ready', { gate: 'all', ms: Math.round(performance.now() - r.t0) }); }
    } else if (!all) { r.ready = false; }
    return all;
  }
  function applyReadyStatus(g) {
    if (!g) return false;
    const r = S.ready;
    r.known = true;
    let changed = applyGate('speech', g.speech, { note: g.speech ? '' : READY_WAIT.speech, est: g.sttWarmMs || 0 });
    changed = applyGate('mic', g.mic, { note: g.mic ? '' : READY_WAIT.mic, fail: g.micError || '' }) || changed;
    r.tts = g.voice;
    r.audio = g.audio;
    changed = applyGate('model', g.model, { note: g.model ? '' : READY_WAIT.model }) || changed;
    refreshReady();
    return changed;
  }
  // The bar itself: four labelled tracks, filled from the estimates until their event arrives.
  function readyBar() {
    const r = S.ready;
    const rows = READY_ORDER.map((k) => {
      const g = r.gates[k];
      const cls = g.failed ? 'failed' : g.done ? 'done' : '';
      const note = g.failed || g.note || (g.done ? 'ready' : READY_WAIT[k]);
      return '<div class="ready-step ' + cls + '" id="ready-' + k + '">'
        + '<span class="ready-label">' + READY_LABEL[k] + '<b id="ready-' + k + '-pct"></b></span>'
        + '<div class="bar"><i id="ready-' + k + '-fill"></i></div>'
        + '<span class="ready-note" id="ready-' + k + '-note">' + esc(note) + '</span></div>';
    }).join('');
    const failed = READY_ORDER.find((k) => r.gates[k].failed);
    const head = failed ? READY_LABEL[failed] + ' is not ready' : 'Getting ready';
    const foot = failed
      ? '<div class="ready-foot failed">' + esc(r.gates[failed].failed) + ' <button class="guide-link" data-act="retryReady" id="readyRetry">Retry</button></div>'
      : '<div class="ready-foot">The guest can talk once every step is done.</div>';
    return '<div class="ready-bar" id="readyBar" role="status" aria-live="polite">'
      + '<div class="ready-head"><span>' + esc(head) + '</span><span class="ready-ms" id="readyMs">' + ((performance.now() - r.t0) / 1000).toFixed(1) + ' s</span></div>'
      + '<div class="ready-steps">' + rows + '</div>' + foot + '</div>';
  }
  let readyFrame = 0;
  function paintReady() {
    readyFrame = 0;
    const r = S.ready;
    if (!document.getElementById('readyBar')) return;
    if (r.ready) return;
    const now = performance.now();
    for (const k of READY_ORDER) {
      const g = r.gates[k];
      const fill = document.getElementById('ready-' + k + '-fill');
      if (!fill) continue;
      if (!g.done && !g.failed && READY_TIMEOUT[k] !== Infinity && now - r.t0 > READY_TIMEOUT[k]) {
        applyGate(k, false, { fail: READY_LABEL[k] + ' is taking too long.' });
        render();
        return;
      }
      const pct = g.done || g.failed ? 100 : g.est > 0 ? Math.min(88, Math.round(((now - r.t0) / g.est) * 88)) : 8;
      fill.style.width = pct + '%';
      const step = document.getElementById('ready-' + k);
      if (step) step.className = 'ready-step ' + (g.failed ? 'failed' : g.done ? 'done' : '');
      const pctEl = document.getElementById('ready-' + k + '-pct');
      if (pctEl) pctEl.textContent = g.done ? '✓' : g.failed ? '!' : pct + '%';
      const note = document.getElementById('ready-' + k + '-note');
      if (note) note.textContent = g.failed || g.note || (g.done ? 'ready' : READY_WAIT[k]);
    }
    const ms = document.getElementById('readyMs');
    if (ms) ms.textContent = ((now - r.t0) / 1000).toFixed(1) + ' s';
    readyFrame = requestAnimationFrame(paintReady);
  }
  function startReadyPaint() {
    if (!readyFrame && readyKnown() && !S.ready.ready && document.getElementById('readyBar')) readyFrame = requestAnimationFrame(paintReady);
  }
  function retryReady() {
    const r = S.ready;
    for (const k of READY_ORDER) Object.assign(r.gates[k], { done: false, at: null, failed: '', note: '' });
    Object.assign(r, { ready: false, allTraced: false, known: true, t0: performance.now() });
    if (N.backend === 'dev' || N.backend === 'native') {
      call('ready.status').then((g) => { applyReadyStatus(g); render(); })
        .catch((e) => { applyGate('model', false, { fail: errorText(e) }); render(); });
    }
    if (S.chat && S.chat.voice && S.chat.voice.state === 'idle') call('voice.start').catch(() => {});
    traceUi('ui.ready', { gate: 'retry', ms: 0 });
    render();
  }

  let tour = null; // { el, video, audio }: the hotel video playing over BellBot's face (hotelTour)
  let kioskWanted = null;
  let kioskState = 'paused';
  let kioskCheckIn = null;
  let watchVersion = 0;
  let visitVersion = 0;
  function kioskEligible() {
    if (document.hidden || S.setup || S.arrivalPending || S.gate.busy || S.gate.resetting ||
        S.arrival.check.state === 'reading') return false;
    return S.screen === 'home' || S.screen === 'gate' || S.screen === 'concierge';
  }

  const debugPanel = document.getElementById('cameraDebug');
  // Folded for the demo; ?debug=1 or ?audiodebug=1 (how the team works) opens it. The summary unfolds it either way.
  if (/[?&](debug|audiodebug)\b/.test(location.search)) debugPanel.open = true;
  /* An open panel never covers the map sheet: the sheet gives up the strip the panel sits in (body.debug-docked). */
  function dockDebug() {
    const overlay = document.querySelector('.overlay:has(> .sheet.gm)');
    let room = 0;
    if (overlay && !debugPanel.hidden && debugPanel.open) {
      const o = overlay.getBoundingClientRect(), p = debugPanel.getBoundingClientRect();
      if (p.width > 0 && p.left < o.right && p.top < o.bottom && p.bottom > o.top) room = Math.ceil(o.right - p.left + 12);
    }
    document.body.classList.toggle('debug-docked', room > 16);
    if (room > 16) document.body.style.setProperty('--debug-dock', room + 'px');
  }
  debugPanel.addEventListener('toggle', dockDebug);
  const debugViewport = document.getElementById('cameraDebugViewport');
  const debugStatus = document.getElementById('cameraDebugStatus');
  const debugLabels = { starting: 'Starting camera…', paused: 'Camera paused',
    noImage: 'Front camera is sending a blank image',
    unavailable: 'Camera unavailable', noModel: 'Face model unavailable' };
  let lastDebugRect;
  let sendingDebugRect = false;
  function placeDebugPreview() {
    if (N.backend !== 'native' || sendingDebugRect) return;
    const r = debugViewport.getBoundingClientRect();
    const visible = !document.hidden && !debugPanel.hidden && debugPanel.open && r.width > 0 && r.height > 0;
    const rect = visible ? { x: r.x, y: r.y, width: r.width, height: r.height, radius: 0 } : null;
    const key = JSON.stringify(rect);
    if (key === lastDebugRect) return;
    // A watcher restart can hide and reopen the panel while WebKit awaits the reply.
    // Deliver one rectangle at a time and remeasure the current layout after it lands.
    sendingDebugRect = true;
    call('face.debugPreview', { rect }).then(() => {
      lastDebugRect = key;
      sendingDebugRect = false;
      requestAnimationFrame(placeDebugPreview);
    }, () => {
      sendingDebugRect = false;
      lastDebugRect = undefined;
    });
  }
  N.on('face.debugState', ({ status, faces }) => {
    const label = status === 'live'
      ? (faces === 0 ? 'No faces detected' : faces + (faces === 1 ? ' face detected' : ' faces detected'))
      : debugLabels[status];
    if (!label) return;
    if (debugPanel.dataset.state !== status) {
      debugPanel.dataset.state = status;
      // The paused state collapses the viewport. Restore native placement after layout.
      lastDebugRect = undefined;
      requestAnimationFrame(placeDebugPreview);
    }
    if (debugStatus.textContent !== label) debugStatus.textContent = label;
  });
  /* Debug info: who the camera sees, the gate/session state, and one-tap re-verify for any enrolled guest. */
  const debugFacesEl = document.getElementById('cameraDebugFaces');
  const debugStateEl = document.getElementById('cameraDebugState');
  const debugGuestsEl = document.getElementById('cameraDebugGuests');
  const debugNoteEl = document.getElementById('cameraDebugNote');
  let debugFacesAt = 0;
  N.on('face.debugLabels', ({ faces }) => {
    debugFacesAt = Date.now();
    debugFacesEl.innerHTML = (faces || []).map((f) => {
      const score = typeof f.score === 'number' ? `<b class="score">${f.score.toFixed(2)}${f.threshold ? ` / ${Number(f.threshold).toFixed(2)}` : ''}</b>` : '';
      const name = f.matched ? f.guestName : f.guestName ? `Unknown · closest ${f.guestName}` : f.label;
      return `<li class="${f.matched ? 'matched' : 'unknown'}"><span>${esc(name || 'Face')}</span>${score}</li>`;
    }).join('');
  });
  function renderDebugState() {
    if (debugPanel.hidden || !debugPanel.open) return;
    if (Date.now() - debugFacesAt > 2500 && debugFacesEl.childElementCount) debugFacesEl.innerHTML = '';
    const g = S.gate || {};
    const who = S.session?.guest ? `${S.session.guest.guestName} (${S.session.guest.bookingReference})` : S.session?.visitor ? 'Visitor' : '—';
    const rows = [
      ['Backend', N.backend], ['Screen', S.screen], ['Arrival cam', kioskState], ['Session', who],
      ['Gate guest', g.checkedInGuest ? `${g.checkedInGuest.guestName} (${g.checkedInGuest.bookingReference})` : '—'],
      ['Gate', [g.busy && 'scanning', g.enrolled && 'enrolled', g.deskRequired && 'desk required', g.recordUnavailable && 'record unavailable'].filter(Boolean).join(', ') || 'idle'],
      ['Message', g.message || '—'],
    ];
    const html = rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(String(v))}</dd>`).join('');
    if (debugStateEl.innerHTML !== html) debugStateEl.innerHTML = html;
  }
  let debugGuestsBusy = false;
  async function loadDebugGuests() {
    if (debugGuestsBusy || debugPanel.hidden || !debugPanel.open) return;
    debugGuestsBusy = true;
    try {
      const guests = await call('debug.guests');
      debugGuestsEl.innerHTML = (guests || []).map((g) => {
        const bits = [g.reference, g.room, g.enrolled ? (g.hasFace ? 'enrolled + face' : 'enrolled') : 'not enrolled',
          g.inSession && 'in session', g.atGate && 'at gate'].filter(Boolean).join(' · ');
        const warn = g.blocked ? `<small class="warn">Blocked: ${esc(g.attemptText || 'needs reception')}</small>`
          : g.qualityFailures ? `<small class="warn">${g.qualityFailures} failed scan(s)</small>` : '';
        return `<li><button type="button" data-reverify="${esc(g.reference)}" ${g.enrolled ? '' : 'disabled'}>
          <span>${esc(g.guestName)}</span><small>${esc(bits)}</small>${warn}</button></li>`;
      }).join('') || '<li><small>No bookings</small></li>';
    } catch (e) {
      debugNoteEl.textContent = errorText(e);
    } finally { debugGuestsBusy = false; }
  }
  debugGuestsEl.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('[data-reverify]');
    if (!btn) return;
    const reference = btn.dataset.reverify;
    debugNoteEl.textContent = `Starting verify for ${reference}…`;
    try {
      if (S.gate?.busy) await call('face.cancel').catch(() => {});
      clearGuestUI();
      await call('debug.reverify', { reference });
      S.automaticArrival = false;
      S.screen = 'gate';
      S.note = '';
      if (!S.tabletOpen) openTablet();
      render();
      debugNoteEl.textContent = '';
    } catch (e) {
      debugNoteEl.textContent = errorText(e);
      render();
    }
    loadDebugGuests();
  });
  document.getElementById('cameraDebugRefresh').addEventListener('click', (ev) => { ev.preventDefault(); loadDebugGuests(); });
  setInterval(renderDebugState, 700);
  setInterval(loadDebugGuests, 4000);
  debugPanel.addEventListener('toggle', () => { renderDebugState(); loadDebugGuests(); });
  /* Debug tabs: Camera (above) and Audio. The guest UI has no audio controls since the always-listening
     cutover, so the Audio tab is the operator's way to see and drive the voice plane. */
  let debugTab = 'camera';
  const debugTabs = [...debugPanel.querySelectorAll('[data-debug-tab]')];
  const debugPanes = [...debugPanel.querySelectorAll('.debug-pane')];
  function showDebugTab(tab) {
    debugTab = tab;
    debugTabs.forEach((b) => b.setAttribute('aria-selected', String(b.dataset.debugTab === tab)));
    debugPanes.forEach((p) => { p.hidden = p.dataset.pane !== tab; });
    requestAnimationFrame(placeDebugPreview);
    if (tab === 'audio') { refreshVoiceStatus(); renderAudioDebug(); renderAudioLog(); }
  }
  debugTabs.forEach((b) => b.addEventListener('click', () => showDebugTab(b.dataset.debugTab)));

  const audioLevelEl = document.getElementById('audioDebugLevel');
  const audioStateEl = document.getElementById('audioDebugState');
  const audioPartialEl = document.getElementById('audioDebugPartial');
  const audioLogEl = document.getElementById('audioDebugLog');
  const audioNoteEl = document.getElementById('audioDebugNote');
  const audioTextEl = document.getElementById('audioDebugText');
  const audioBtn = (name) => debugPanel.querySelector(`[data-audio="${name}"]`);
  const audio = { voice: { state: 'idle', useHotelSpeech: false, hotelSpeechAvailable: false }, level: 0, peak: 0, partial: '', log: [] };
  const audioVisible = () => !debugPanel.hidden && debugPanel.open && debugTab === 'audio';
  const clock = () => new Date().toTimeString().slice(0, 8);
  function audioLog(event, detail = '', err = false) {
    audio.log.unshift({ at: clock(), event, detail: String(detail ?? ''), err });
    audio.log.length = Math.min(audio.log.length, 60);
    if (audioVisible()) renderAudioLog();
  }
  function renderAudioLog() {
    audioLogEl.innerHTML = audio.log.map((l) => `<li class="${l.err ? 'err' : ''}">${l.at} <b>${esc(l.event)}</b> ${esc(l.detail)}</li>`).join('');
  }
  const voiceNow = () => (S.chat ? { ...audio.voice, ...S.chat.voice } : audio.voice);
  function renderAudioDebug() {
    if (!audioVisible()) return;
    const v = voiceNow();
    const c = S.chat;
    const rows = [
      ['Backend', N.backend], ['Screen', S.screen], ['Voice', v.state],
      ['Chat', c ? [c.working && 'thinking', c.audio && 'audio busy', c.playback && 'playing', c.resumed && 'resumed'].filter(Boolean).join(', ') || 'open' : '— (no chat)'],
      ['Level', `${audio.level.toFixed(2)} · peak ${audio.peak.toFixed(2)}`],
      ['Hotel speech', v.hotelSpeechAvailable ? (v.useHotelSpeech ? 'on' : 'off') : 'unavailable'],
      ['Read replies', c ? (c.readVoiceReplies ? 'on' : 'off') : '—'],
      ['Check-in voice', window.CheckInVoice ? (window.CheckInVoice.available() ? (window.CheckInVoice.muted ? 'muted' : 'on') : 'unavailable') : '—'],
    ];
    const html = rows.map(([k, val]) => `<dt>${esc(k)}</dt><dd>${esc(String(val))}</dd>`).join('');
    if (audioStateEl.innerHTML !== html) audioStateEl.innerHTML = html;
    const partial = c ? c.partial || '' : audio.partial;
    if (audioPartialEl.textContent !== partial) audioPartialEl.textContent = partial;
    const listening = ['recording', 'standby', 'recorded'].includes(v.state);
    audioBtn('listen').textContent = listening ? 'Listening…' : 'Listen';
    audioBtn('listen').disabled = listening || !!c?.audio;
    audioBtn('finish').disabled = !['recording', 'recorded'].includes(v.state);
    audioBtn('hotel').disabled = !v.hotelSpeechAvailable;
    audioBtn('hotel').setAttribute('aria-pressed', String(!!v.useHotelSpeech));
    audioBtn('readReplies').disabled = !c;
    audioBtn('readReplies').setAttribute('aria-pressed', String(!!c?.readVoiceReplies));
    audioBtn('checkinVoice').disabled = !window.CheckInVoice?.available();
    audioBtn('checkinVoice').setAttribute('aria-pressed', String(!!window.CheckInVoice?.enabled));
  }
  async function refreshVoiceStatus() {
    try { Object.assign(audio.voice, await call('voice.status') || {}); renderAudioDebug(); }
    catch (e) { audioLog('voice.status', errorText(e), true); }
  }
  N.on('voice.state', (v) => { const before = audio.voice.state; Object.assign(audio.voice, v || {}); if (v?.state !== before) audioLog('state', `${before} → ${v?.state}`); renderAudioDebug(); });
  N.on('voice.partial', (p) => { audio.partial = String(p?.text || ''); renderAudioDebug(); });
  N.on('voice.endpoint', (p) => audioLog('endpoint', p?.state || ''));
  N.on('voice.resumed', () => audioLog('resumed', 'guest kept talking'));
  N.on('debug.route', (p) => { const d = String(p?.detail || ''); audioLog('route', d, /failed/.test(d)); console.log('[route]', d); });
  N.on('debug.memory', (p) => {
    const d = String(p?.detail || '');
    audioLog('memory', d);
    console.log('[memory]', d);
    if (p?.summary && S.models) { S.models.memory = String(p.summary); }
  });
  N.on('voice.level', (p) => {
    audio.level = Math.max(0, Math.min(1, Number(p?.level) || 0));
    audio.peak = Math.max(audio.level, audio.peak * 0.97);
    if (audioVisible()) audioLevelEl.style.width = `${Math.round(audio.level * 100)}%`;
    hudLevel(audio.level);
  });
  async function audioAction(name, label, run) {
    audioNoteEl.textContent = '';
    audioLog(name, label);
    try {
      const result = await run();
      if (result !== undefined) audioLog(`${name} ✓`, typeof result === 'string' ? result : JSON.stringify(result));
    } catch (e) {
      audioLog(`${name} ✗`, errorText(e), true);
      audioNoteEl.textContent = errorText(e);
    }
    renderAudioDebug();
  }
  debugPanel.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-audio]');
    if (!btn) return;
    ev.preventDefault();
    const c = S.chat;
    switch (btn.dataset.audio) {
      case 'listen':
        return audioAction('listen', c ? 'chat turn' : 'opening BellBot chat', async () => {
          if (!S.chat) await openVisitor();
          if (S.chat && !['recording', 'standby', 'recorded'].includes(S.chat.voice.state)) await toggleRecording(false);
        });
      case 'finish':
        return audioAction('finish', '', async () => {
          if (c) return toggleRecording(true);
          return (await call('voice.finish'))?.text || '(no text)';
        });
      case 'stop':
        return audioAction('stop', '', async () => {
          await call('voice.stop');
          if (S.chat) { S.chat.playback = null; S.chat.audio = false; render(); }
        });
      case 'hotel':
        return audioAction('hotel speech', voiceNow().useHotelSpeech ? 'off' : 'on', async () => {
          const v = await call('voice.setHotelSpeech', { on: !voiceNow().useHotelSpeech });
          Object.assign(audio.voice, v || {});
          if (S.chat) { Object.assign(S.chat.voice, v || {}); render(); }
        });
      case 'readReplies':
        if (!c) return;
        c.readVoiceReplies = !c.readVoiceReplies;
        audioLog('read replies', c.readVoiceReplies ? 'on' : 'off');
        render();
        return renderAudioDebug();
      case 'checkinVoice':
        audioLog('check-in voice', window.CheckInVoice?.toggle() ? 'on' : 'muted');
        return renderAudioDebug();
      case 'speak': {
        const text = audioTextEl.value.trim();
        if (!text) return;
        return audioAction('speak', text, () => (S.chat ? play(text) : call('voice.speak', { text })));
      }
      case 'clear':
        audio.log = [];
        return renderAudioLog();
    }
  });
  audioTextEl.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); audioBtn('speak').click(); } });
  setInterval(renderAudioDebug, 500);
  debugPanel.addEventListener('toggle', () => { if (debugTab === 'audio') { refreshVoiceStatus(); renderAudioLog(); } });
  debugPanel.addEventListener('toggle', placeDebugPreview);
  const debugLayout = new ResizeObserver(() => { placeDebugPreview(); dockDebug(); });
  debugLayout.observe(debugViewport);
  debugLayout.observe(debugPanel);
  window.addEventListener('resize', placeDebugPreview);
  window.visualViewport?.addEventListener('resize', placeDebugPreview);

  // In the browser the arrival camera is the real webcam of the recognition loop: one status (S.camera) drives
  // this line and the Camera on dot, so they never disagree. The iPad reports its own (kiosk.status).
  const CAMERA_TEXT = { active: 'Arrival camera active', noModel: 'Arrival camera · no face model', unavailable: 'Arrival camera unavailable' };
  function showKioskStatus() {
    const el = document.getElementById('kioskStatus');
    if (!el) return;
    let label;
    if (N.backend === 'dev') label = recognizeRunning && S.camera ? CAMERA_TEXT[S.camera] : '';
    else label = kioskState === 'unavailable' ? 'Arrival camera unavailable' : kioskState === 'watching' ? 'Arrival camera active' : '';
    // No status strip across the top of the guest screen (user decision): the camera state stays in the debug camera panel.
    el.textContent = label;
    el.hidden = true;
    if (N.backend === 'dev' && S.screen === 'home' && tablet && tablet.content.querySelector('.home-ui')) {
      const dot = document.getElementById('cameraOn'), html = homeUI();
      if (dot && !html.includes(dot.outerHTML)) tablet.content.querySelector('.home-ui').innerHTML = html;
    }
  }

  function syncKioskWatch() {
    const enabled = kioskEligible();
    debugPanel.hidden = !enabled || !!(S.sheet || S.menu || S.dialog || S.devSheet ||
      S.showingOptions || S.showingHelp || S.confirmingReset || S.chat?.showingEditor || S.chat?.showingHistory);
    placeDebugPreview();
    dockDebug();
    const checkIn = S.screen === 'gate';
    if (enabled === kioskWanted && checkIn === kioskCheckIn) return;
    watchVersion++;
    kioskCheckIn = checkIn;
    kioskWanted = enabled;
    kioskState = enabled ? 'starting' : 'paused';
    showKioskStatus();
    call('kiosk.watch', { enabled, checkIn }).catch(() => {
      if (enabled && kioskWanted) { kioskState = 'unavailable'; showKioskStatus(); }
    });
  }

  function newChat() {
    return {
      showingChat: true, lines: [], draft: '', working: false, notice: '', showingHistory: false, showingEditor: false,
      voiceDraft: false, dismissedReply: null, readVoiceReplies: N.backend !== 'native' || !window.CheckInVoice?.muted,
      map: null, audio: false, playback: null, token: 0,
      voice: { state: 'idle', useHotelSpeech: false, hotelSpeechAvailable: false },
    };
  }

  /* ------------------------------------------------------------ lobby scene (src/robot-sim in a frame) */
  // ../render_lobby.png: the app bundle copies src/robot-model/render_lobby.png to its root, next to web-app/;
  // the server in src/server serves the same file at /render_lobby.png.
  const lobby = document.createElement('div');
  lobby.className = 'lobby';
  lobby.innerHTML = `<img class="lobby-image" src="../render_lobby.png" alt="" aria-hidden="true">
    <iframe class="lobby-scene" title="BellBot in the hotel lobby" aria-hidden="true" tabindex="-1"></iframe>
    <div class="lobby-ui"></div>`;
  app.appendChild(lobby);
  // What stands in front of BellBot's screen (the guest, furniture) is drawn here, above the live screen.
  const frontCanvas = document.createElement('canvas');
  frontCanvas.className = 'lobby-front';
  frontCanvas.setAttribute('aria-hidden', 'true');
  lobby.appendChild(frontCanvas);
  const scene = lobby.querySelector('iframe');
  const lobbyUI = lobby.querySelector('.lobby-ui');

  function sceneCall(fn, ...args) {
    try {
      const api = scene.contentWindow && scene.contentWindow.bellbot;
      if (api && typeof api[fn] === 'function') { api[fn](...args); return; }
    } catch (e) { /* cross-origin frame inside the app: use the bridge */ }
    if (N.backend === 'native') call('lobby.call', { fn, args }).catch(() => {});
  }
  function onSceneEvent(msg) {
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'ready') {
      sceneLoading = false;
      sceneStatus.textContent = '';
      hookScene();
      S.sceneReady = true;
      scene.classList.add('ready');
      if (S.pendingView === '3d') {
        S.pendingView = null;
        setView('3d');
        return;
      }
      applyView();
      render();
    }
    if (msg.type === 'openCheckIn' && !S.tabletOpen) openTablet();
    if (msg.type === 'pose') indoorPose(msg);
    if (msg.type === 'keyPrinted') keyReady();
    if (msg.type === 'arrived') indoorArrived(msg.place);
    // the path BellBot actually drives (around the guest), for the floor map
    if (msg.type === 'departed' && Array.isArray(msg.path) && S.chat && S.chat.indoor && S.chat.indoor.state === 'walking' && msg.place === S.chat.indoor.place) {
      S.chat.indoor.route = msg.path;
      redrawIndoor();
    }
  }
  window.addEventListener('message', (e) => {
    if (e.source === scene.contentWindow && e.data) onSceneEvent(e.data.bellbotScene);
  });
  function sceneUnavailable() {
    sceneLoading = false;
    S.pendingView = null;
    switchView('2d');
    sceneStatus.textContent = 'Lobby unavailable. Tap Third person view to retry.';
  }
  scene.addEventListener('load', () => {
    if (sceneLoading && scene.hasAttribute('srcdoc') && !scene.contentWindow?.bellbot) sceneUnavailable();
  });
  async function loadScene() {
    if (sceneLoading || S.sceneReady) return;
    sceneLoading = true;
    try {
      // srcdoc inherits the host origin, so the scene can project the live tablet every frame.
      const html = N.backend === 'native'
        ? await call('lobby.document')
        : await (await fetch('../robot-sim/index.html')).text();
      const base = new URL('../robot-sim/', location.href).href;
      const head = '<head><base href="' + base + '"><style>#open-tablet,.bubble{display:none!important}#stage{touch-action:none}</style><script>window.bellbotEmbed=true;window.bellbotCheckInHost=true;' +
        'addEventListener("bellbot",function(e){parent.postMessage({bellbotScene:e.detail},"*")});<\/script>';
      scene.srcdoc = html.replace('<head>', () => head);
    } catch (e) { sceneUnavailable(); }
  }

  function openTablet() {
    S.tabletOpen = true;
    render();
    if (!REDUCED) {
      sceneCall('focusTablet');
      setTimeout(() => { if (S.tabletOpen) sceneCall('pause'); }, 350);
    }
  }
  function closeTablet() {
    if (tablet && tablet.avatar) tablet.avatar.destroy();
    S.tabletOpen = false;
    S.expanded = false;
    if (!REDUCED) { sceneCall('leaveTablet'); sceneCall('resume'); }
    render();
  }

  /* ------------------------------------------------------------ render */
  let tablet = null; // { root, header, content, kind, avatar }

  const readyDock = document.createElement('div');
  readyDock.className = 'ready-dock';
  document.body.appendChild(readyDock);

  /* ------------------------------------------------------------ 3D HUD: the voice state in screen space
     In the Third person view the guest's screen is a small texture on the robot, so the ready bar, the turn
     line and the captions are unreadable there (owner test, 2026-12-05). This overlay mirrors them in the
     window's top-right corner, clear of the robot, the guest, the view switch and the Debug panel. It reads
     the same state the tablet draws (S.ready, S.chat.voice, the chat lines, voice.level) and hides in the
     Robot screen view, which already shows all of it. */
  const HUD_COPY = {
    en: { listening: 'Listening — speak now', listenSub: 'BellBot hears you', speaking: 'BellBot is speaking', speakSub: 'Just talk to interrupt',
      thinking: 'Thinking…', standby: 'Standby — look at the screen', standbySub: 'The microphone opens when you face BellBot', heard: 'Heard', ready: 'Ready — say hello' },
    it: { listening: 'In ascolto — parli pure', listenSub: 'BellBot la sente', speaking: 'BellBot sta parlando', speakSub: 'Parli pure per interromperlo',
      thinking: 'Sto pensando…', standby: 'In attesa — guardi lo schermo', standbySub: 'Il microfono si apre quando guarda BellBot', heard: 'Ho sentito', ready: 'Pronto — mi saluti' },
    de: { listening: 'Ich höre zu — sprechen Sie jetzt', listenSub: 'BellBot hört Sie', speaking: 'BellBot spricht', speakSub: 'Sprechen Sie einfach, um zu unterbrechen',
      thinking: 'Ich denke nach…', standby: 'Bereit — schauen Sie auf den Bildschirm', standbySub: 'Das Mikrofon öffnet sich, wenn Sie BellBot ansehen', heard: 'Gehört', ready: 'Bereit — sagen Sie Hallo' },
    fr: { listening: 'À l’écoute — parlez maintenant', listenSub: 'BellBot vous entend', speaking: 'BellBot parle', speakSub: 'Parlez pour l’interrompre',
      thinking: 'Je réfléchis…', standby: 'En veille — regardez l’écran', standbySub: 'Le micro s’ouvre quand vous regardez BellBot', heard: 'Entendu', ready: 'Prêt — dites bonjour' },
  };
  const HUD_GATE = { speech: 'Speech', voice: 'Voice', model: 'Model', mic: 'Mic' };
  const hudEl = document.createElement('div');
  hudEl.className = 'hud3d';
  hudEl.hidden = true;
  hudEl.innerHTML = '<div class="hud-ready" role="status"><div class="hud-ready-head"><span class="hud-ready-title">Getting ready</span><span class="hud-ready-ms"></span></div>'
    + '<div class="hud-gates">' + READY_ORDER.map((k) => '<div class="hud-gate" data-gate="' + k + '"><span>' + HUD_GATE[k] + '</span><b></b><div class="hud-gate-bar"><i></i></div></div>').join('') + '</div><p class="hud-ready-note"></p></div>'
    + '<div class="hud-turn" role="status" aria-live="polite"><span class="hud-icon"></span><div class="hud-turn-text"><b class="hud-title"></b><small class="hud-sub"></small></div>'
    + '<span class="hud-level" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span></div>'
    + '<p class="hud-job"></p><p class="hud-heard"><span class="hud-heard-k"></span><span class="hud-heard-t"></span></p><p class="hud-said"><span class="hud-heard-k">BellBot</span><span class="hud-said-t"></span></p>';
  document.body.appendChild(hudEl);
  const hudQ = (s) => hudEl.querySelector(s);
  const hud = { kind: '', readyShown: false, readyDoneAt: 0, heardKey: '', heardAt: 0, saidKey: '', saidAt: 0 };
  function hudLang() {
    let l = S.chat && S.chat.voice && S.chat.voice.language;
    if (!l) { try { l = vci && vci.lang; } catch (e) { /* before the check-in code has loaded */ } }
    l = String(l || 'en').slice(0, 2).toLowerCase();
    return HUD_COPY[l] ? l : 'en';
  }
  function hudTurn() {
    const c = S.chat;
    if (!c) return 'standby';
    let m = 'ready';
    try { m = mood(); } catch (e) { /* tour not declared yet */ }
    const st = c.voice.state;
    if (c.playback || st === 'speaking' || m === 'speaking') return 'speaking';
    if (st === 'recording' || st === 'recorded' || st === 'standby') return 'listening';
    if (st === 'transcribing' || st === 'preparingSpeech' || c.working) return 'thinking';
    return 'standby';
  }
  const setText = (el, t) => { if (el.textContent !== t) el.textContent = t; };
  function renderHud() {
    const show = S.view === '3d' && !S.pendingView && S.sceneReady && S.screen !== 'setup';
    if (hudEl.hidden === show) hudEl.hidden = !show;
    document.body.classList.toggle('hud-on', show);
    if (!show) return;
    const now = performance.now();
    const L = HUD_COPY[hudLang()];
    // Ready strip: the four gates, then it fades once all are done.
    // Once everything has been ready, a microphone closed by an empty lobby is standby, not "getting ready".
    const r = S.ready;
    const micOnly = r.allTraced && READY_ORDER.every((k) => (k === 'mic' ? !r.gates[k].failed : r.gates[k].done));
    const pending = readyKnown() && !readyNow() && !micOnly;
    if (pending) { hud.readyShown = true; hud.readyDoneAt = 0; }
    else if (hud.readyShown && !hud.readyDoneAt) hud.readyDoneAt = now;
    const strip = pending || (hud.readyShown && now - hud.readyDoneAt < 1800);
    const readyBox = hudQ('.hud-ready');
    readyBox.hidden = !strip;
    readyBox.classList.toggle('done', !pending);
    if (strip) {
      const failed = READY_ORDER.find((k) => r.gates[k].failed);
      setText(hudQ('.hud-ready-title'), failed ? r.gates[failed].failed : pending ? 'Getting ready' : L.ready);
      readyBox.classList.toggle('failed', !!failed);
      setText(hudQ('.hud-ready-ms'), pending ? ((now - r.t0) / 1000).toFixed(1) + ' s' : '');
      // The step still open, in words: "Mic · waiting for someone in front of the camera".
      const open = READY_ORDER.find((k) => !r.gates[k].done);
      const og = open && r.gates[open];
      setText(hudQ('.hud-ready-note'), og && !og.failed ? READY_LABEL[open] + ' · ' + (og.note || READY_WAIT[open]) : '');
      for (const k of READY_ORDER) {
        const g = r.gates[k], el = hudEl.querySelector('[data-gate="' + k + '"]');
        const pct = g.done || g.failed ? 100 : g.est > 0 ? Math.min(88, Math.round(((now - r.t0) / g.est) * 88)) : 8;
        el.className = 'hud-gate ' + (g.failed ? 'failed' : g.done ? 'done' : '');
        el.querySelector('i').style.width = pct + '%';
        setText(el.querySelector('b'), g.done ? '✓' : g.failed ? '!' : pct + '%');
        el.title = g.failed || g.note || (g.done ? 'ready' : READY_WAIT[k]);
      }
    }
    // Turn line: when to talk. Hidden while the strip says the guest cannot talk yet.
    const c = S.chat;
    const kind = pending ? '' : hudTurn();
    const turn = hudQ('.hud-turn');
    turn.hidden = !kind;
    if (kind !== hud.kind) {
      hud.kind = kind;
      turn.className = 'hud-turn ' + kind;
      hudQ('.hud-icon').innerHTML = !kind ? '' : kind === 'thinking' ? '<span class="spinner small"></span>' : icon({ listening: 'mic', speaking: 'volume-2', standby: 'eye' }[kind]);
    }
    const job = c ? [...c.lines].reverse().find((l) => l.jobId && l.pending && l.text) : null;
    if (kind) {
      setText(hudQ('.hud-title'), L[kind]);
      setText(hudQ('.hud-sub'), kind === 'listening' ? L.listenSub : kind === 'speaking' ? L.speakSub : kind === 'standby' ? L.standbySub : '');
    }
    // A Tier 3 job still working: its latest progress line, one line.
    const jobEl = hudQ('.hud-job');
    jobEl.hidden = !(job && !pending);
    if (job) setText(jobEl, job.text);
    // What BellBot heard: the live partial while the guest talks, then their last spoken line for a few seconds.
    let heard = '', hkey = '';
    if (c && kind === 'listening' && c.partial) { heard = c.partial; hkey = 'p'; }
    else if (c) {
      const g = [...c.lines].reverse().find((l) => l.guest);
      if (g && g.spoken) { heard = g.text; hkey = 'l' + g.id; }
    }
    if (hkey !== hud.heardKey) { hud.heardKey = hkey; hud.heardAt = now; }
    const heardEl = hudQ('.hud-heard');
    const showHeard = !!heard && !pending && (hkey === 'p' || now - hud.heardAt < 7000);
    heardEl.hidden = !showHeard;
    heardEl.classList.toggle('live', hkey === 'p');
    if (showHeard) { setText(hudQ('.hud-heard-k'), L.heard); setText(hudQ('.hud-heard-t'), '“' + heard + '”'); }
    // BellBot's current line: while it speaks or thinks, and a while after.
    const last = c ? [...c.lines].reverse().find((l) => !l.guest && l.text && !(l.jobId && l.pending)) : null;
    const skey = last ? last.id + ':' + last.text.length : '';
    if (skey !== hud.saidKey) { hud.saidKey = skey; hud.saidAt = now; }
    const saidEl = hudQ('.hud-said');
    const showSaid = !!last && !pending && (kind === 'speaking' || now - hud.saidAt < 10000);
    saidEl.hidden = !showSaid;
    if (showSaid) setText(hudQ('.hud-said-t'), last.text);
  }
  function hudLevel(level) {
    if (hudEl.hidden || hud.kind !== 'listening') return;
    const bars = hudEl.querySelectorAll('.hud-level i');
    const shape = [0.55, 0.85, 1, 0.85, 0.55];
    bars.forEach((b, i) => { b.style.transform = 'scaleY(' + Math.max(0.18, Math.min(1, level * 2.6 * shape[i])).toFixed(2) + ')'; });
  }
  setInterval(renderHud, 200);

  // The iPad keeps the open session across a page reload, but the chat lives here: kept per tab, read back on a
  // restored session.opened (the browser backend keeps it on the server instead).
  const NATIVE_LINES = 'bellbot.native.lines';
  function saveNativeLines() {
    if (N.backend !== 'native' || !S.chat) return;
    try { sessionStorage.setItem(NATIVE_LINES, JSON.stringify(S.chat.lines.filter((l) => l.text).slice(-40)
      .map((l) => ({ guest: !!l.guest, text: String(l.text), aside: !!l.aside, spoken: !!l.spoken })))); } catch (e) { /* no storage */ }
  }
  function nativeLines() {
    try { const lines = JSON.parse(sessionStorage.getItem(NATIVE_LINES) || '[]'); return { lines: Array.isArray(lines) ? lines : [] }; }
    catch (e) { return null; }
  }
  function dropNativeLines() { try { sessionStorage.removeItem(NATIVE_LINES); } catch (e) { /* no storage */ } }
  function render() {
    saveNativeLines();
    const active = document.activeElement;
    const focusId = active && active.id;
    const sel = focusId && 'selectionStart' in active ? [active.selectionStart, active.selectionEnd] : null;
    const scroll = [...app.querySelectorAll('[data-keep-scroll]')].map((el) => [el.dataset.keepScroll, el.scrollTop]);

    S.tabletOpen = true; // both views always show the guest's screen
    if (!S.tabletOpen) {
      tablet = null;
      lobbyUI.innerHTML = lobbyCard();
    } else {
      renderTablet();
    }
    devButtons();
    for (const [key, top] of scroll) {
      const el = app.querySelector(`[data-keep-scroll="${key}"]`);
      if (el) el.scrollTop = top;
    }
    if (focusId) {
      const el = document.getElementById(focusId);
      if (el && el !== document.activeElement) {
        el.focus({ preventScroll: true });
        if (sel && el.setSelectionRange) try { el.setSelectionRange(sel[0], sel[1]); } catch (e) { /* number inputs */ }
      }
    }
    syncKioskWatch();
    syncRecognize();
    // The bar must be on screen whatever the screen is (the plain URL opens the 3D lobby, where the
    // home/chat markup is not mounted): dock it at the bottom when the screen does not already carry it.
    if (readyKnown() && !readyNow() && !document.getElementById('readyBar') && !(S.view === '3d' && S.sceneReady)) readyDock.innerHTML = readyBar();
    else readyDock.innerHTML = '';
    startReadyPaint();
    requestAnimationFrame(syncPreview);
    mirrorMood();
    traceUI();
    renderHud();
    director.update();
  }

  /* ------------------------------------------------------------ UI trace: what is on screen */
  /* Compact ui.* events through the page trace (POST /api/dev/trace): the route and screen, the open sheet,
     what the map shows and the viewport, each with the turn that caused it, so a later reader can line up
     what was said with what was on screen. Screen names, sheet kinds and place names only: never ID or
     passport fields, booking data or images. */
  const uiTrace = (name, payload) => { if (typeof window.bellbotTrace === 'function') window.bellbotTrace(name, payload); };
  let uiTurn = null; // the last turn the server named (turn.id, concierge.show)
  if (typeof window.bellbotTraceSubscribe === 'function') {
    window.bellbotTraceSubscribe((name, p) => {
      if (name === 'turn.id' && p?.turnId) uiTurn = p.turnId;
      else if (name === 'concierge.show' && p?.turn) uiTurn = p.turn;
    });
  }
  const uiLast = {};
  const uiEmit = (key, name, payload) => {
    const s = JSON.stringify(payload);
    if (uiLast[key] === s) return;
    uiLast[key] = s;
    uiTrace(name, { ...payload, turn: uiTurn || undefined });
  };
  function uiScreen() {
    let vk = null; try { vk = vci && vci.key; } catch (e) { /* before the check-in code has loaded */ }
    if (S.screen === 'gate') return { screen: 'arrival', step: vk || (S.gate?.busy ? 'scanning' : tablet?.content.querySelector('[data-guide-key]')?.dataset.guideKey) || null };
    if (S.screen === 'concierge') return { screen: S.chat?.showingChat ? 'concierge' : 'dash' };
    return { screen: S.screen === 'home' ? 'lobby' : S.screen };
  }
  function uiSheet() {
    const c = S.screen === 'concierge' ? S.chat : null;
    if (S.sheet) return { kind: S.sheet.screen, value: S.sheet.screen === 'carEditor' ? (S.sheet.dropoff || null) : null };
    if (!c) return { kind: null };
    if (c.indoor) return { kind: 'indoor', value: c.indoor.place || null, state: c.indoor.state };
    if (c.map) return { kind: c.map.action.kind, value: c.map.action.value || null, mode: mapMode(c.map) };
    if (c.showingEditor) return { kind: 'editor' };
    if (c.showingHistory) return { kind: 'history' };
    return { kind: null };
  }
  function uiMap() {
    const m = S.screen === 'concierge' ? S.chat?.map : null;
    if (!m) return null;
    const matches = mapMatches(m);
    const selected = matches.find((s) => s.id === m.selection) || null;
    const live = !!matches[0]?.live;
    const routing = !!selected && (m.walking || m.action.kind === 'navigate');
    const rs = routing && selected.live ? m.routes?.[`${selected.id}|${mapMode(m)}`] : null;
    const r = rs?.status === 'ready' ? rs.data : null;
    return {
      places: matches.slice(0, 6).map((s) => s.name), count: matches.length, selected: selected?.name || null,
      loading: m.places?.status === 'loading',
      source: m.places?.status === 'loading' ? 'loading' : live ? mapSource(m) : 'guide', // guide: the bundled offline schematic of central Basel
      route: r ? { drawn: (r.path?.length || 0) > 1, distance: r.distance || null, time: routeTime(r), mode: r.mode }
        : routing ? { drawn: !selected.live && !!selected.path, status: rs?.status || (selected.live ? 'none' : 'guide') } : null,
      fallback: m.places?.status === 'loading' ? null : !live ? 'static-guide' : rs?.status === 'failed' ? 'route-failed' : m.places?.status === 'failed' ? 'places-failed' : null,
    };
  }
  function traceUI() {
    const url = location.pathname + location.search + location.hash;
    uiEmit('route', 'ui.route', { url, view: S.view, ...uiScreen() });
    const sheet = uiSheet();
    // An open sheet (map, stay, car) owns the bottom corners: the 3D/2D switch steps aside until it closes.
    document.body.classList.toggle('sheet-open', !!sheet.kind);
    uiEmit('sheet', 'ui.sheet', sheet.kind ? { open: true, ...sheet } : { open: false });
    const map = uiMap();
    if (map) uiEmit('map', 'ui.map', map); else uiLast.map = '';
  }
  const uiViewport = () => uiTrace('ui.viewport', { w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio || 1,
    tablet: tabletPreview, view: S.view, touch: navigator.maxTouchPoints > 0 });
  let uiResize = 0;
  window.addEventListener('resize', () => { clearTimeout(uiResize); uiResize = setTimeout(uiViewport, 400); });
  setTimeout(uiViewport, 0);

  function lobbyCard() {
    const live = !REDUCED && S.sceneReady;
    return `<div class="lobby-card-wrap"><div class="lobby-card">
      <h1 class="large-title" id="checkInLobby">Maison du Rhin</h1>
      <p class="body">${live ? 'Explore the lobby. Tap BellBot’s tablet to check in.' : 'Welcome to Basel. Open the guest tablet to check in.'}</p>
      <button class="btn-prominent" data-act="openTablet" id="openGuestTablet">${icon('tablet')}<span class="headline">Open guest tablet</span></button>
    </div></div>`;
  }

  function faceVisible() { return S.screen === 'concierge' && S.chat && S.chat.showingChat; }

  function renderTablet() {
    const W = window.innerWidth, H = window.innerHeight;
    const width = Math.min(W * 0.9, H * 1.35, 770);
    const roomy = S.expanded || REDUCED || !S.sceneReady || H < 500;
    const full = faceVisible();
    if (!tablet) {
      lobbyUI.innerHTML = '<div class="tablet-dim"></div><div class="tablet"><div class="tablet-header"></div><div id="kioskStatus" class="kiosk-status" role="status" hidden></div><div class="tablet-content"></div><div class="privacy-footer" role="note"><span class="privacy-mark" aria-hidden="true"></span>Voice processed on this device<span class="privacy-sep" aria-hidden="true"></span>Images processed on this device</div></div>';
      tablet = { root: lobbyUI.querySelector('.tablet'), dim: lobbyUI.querySelector('.tablet-dim'), header: lobbyUI.querySelector('.tablet-header'), content: lobbyUI.querySelector('.tablet-content'), kind: null, avatar: null };
    }
    const in3d = S.view === '3d';
    tablet.root.classList.toggle('in3d', in3d);
    tablet.root.classList.toggle('guest-arrival', S.screen === 'gate' && !!S.automaticArrival);
    tablet.dim.classList.toggle('roomy', roomy);
    tablet.root.classList.toggle('roomy', false);
    tablet.root.classList.toggle('full', false);
    const fit = screenLayout();
    // Give the guest the full device viewport. The observer's projected tablet keeps the robot screen aspect.
    const deviceCheckIn = !in3d && S.screen === 'gate' && !flight;
    document.body.classList.toggle('device-check-in', deviceCheckIn);
    document.body.classList.toggle('native-check-in', deviceCheckIn && N.backend === 'native');
    const w = deviceCheckIn ? W : SCREEN_W, h = deviceCheckIn ? H : SCREEN_H;
    tablet.root.style.width = w + 'px';
    tablet.root.style.height = h + 'px';
    if (!in3d) {
      const t = deviceCheckIn ? 'translate(0px, 0px)' : `translate(${fit.x}px, ${fit.y}px) scale(${fit.scale})`;
      if (tablet.root.style.transform !== t) tablet.root.style.transform = t;
      // letterbox in the screen's own background
      const first = tablet.content.firstElementChild;
      const bg = first ? getComputedStyle(first).backgroundColor : '';
      lobby.style.background = bg && bg !== 'rgba(0, 0, 0, 0)' ? bg : '#020611';
    } else lobby.style.background = '';
    tablet.header.hidden = true; // the guest's screen has no host chrome in either view
    if (false) {
      const canExpand = !REDUCED && S.sceneReady;
      tablet.header.innerHTML = `<span class="headline" style="display:inline-flex;gap:8px;align-items:center">${icon('tablet')}Guest tablet</span><span class="grow"></span>
        ${canExpand ? `<button class="btn icon-btn" data-act="toggleExpand" aria-label="${S.expanded ? 'Fit tablet to robot' : 'Expand tablet'}">${icon(S.expanded ? 'minimize-2' : 'maximize-2')}</button>` : ''}
        <button class="btn" data-act="closeTablet" id="returnToLobby">${icon('undo-2')}<span>Return to lobby</span></button>`;
    }
    renderContent(w, h);
  }

  function setKind(kind, skeleton) {
    if (tablet.kind === kind) return false;
    if (tablet.avatar) { tablet.avatar.destroy(); tablet.avatar = null; }
    tablet.kind = kind;
    tablet.content.innerHTML = skeleton;
    return true;
  }

  function renderContent(w, h) {
    if (tour && !(S.screen === 'concierge' && S.chat.showingChat)) stopHotelTour(true);
    if (S.screen === 'setup') {
      setKind('setup', '<div class="page"></div>');
      tablet.content.querySelector('.page').innerHTML = setupPage();
    } else if (S.screen === 'concierge') {
      if (S.chat.showingChat) {
        if (setKind('chat', '<div class="chat"><div class="avatar-host"></div><div class="chat-ui"></div></div>')) {
          tablet.avatar = window.BellBotAvatar(tablet.content.querySelector('.avatar-host'), mood());
        }
        tablet.avatar.setMood(mood());
        tablet.content.querySelector('.chat-ui').outerHTML = chatUI(w, h);
      } else {
        setKind('dashboard', '<div class="dashboard"></div>');
        tablet.content.querySelector('.dashboard').innerHTML = dashboard(w);
      }
    } else if (S.screen === 'home') {
      if (setKind('home', '<div class="chat home"><div class="avatar-host"></div><div class="home-ui"></div></div>')) {
        tablet.avatar = window.BellBotAvatar(tablet.content.querySelector('.avatar-host'), mood());
      }
      tablet.avatar.setMood(mood());
      // Only when it changed: a redraw would replay the hello sign's and the face-check dialog's entrance.
      const homeEl = tablet.content.querySelector('.home-ui'), homeHTML = homeUI();
      if (homeEl.dataset.html !== homeHTML) { homeEl.innerHTML = homeHTML; homeEl.dataset.html = homeHTML; }
      patchSignIn();
    } else {
      setKind('gate', '<div class="session"><div class="gate"></div></div>');
      tablet.content.querySelector('.gate').innerHTML = gateView(w, h);
    }
    syncDownloads();
    // Overlays: menus, sheets, dialogs, browser-only dev sheets.
    let layer = tablet.content.querySelector(':scope > .layers');
    if (!layer) { layer = document.createElement('div'); layer.className = 'layers'; tablet.content.appendChild(layer); }
    layer.innerHTML = overlays();
    const gateSection = tablet.content.querySelector('.session');
    if (gateSection) gateSection.inert = !!layer.childElementCount;
    const slot = layer.querySelector('#googleMapSlot');
    if (slot) {
      const sheet = S.chat.map;
      const matches = mapMatches(sheet);
      const selected = matches.find((s) => s.id === sheet.selection) || matches[0];
      const walking = sheet.walking || sheet.action.kind === 'navigate';
      const srv = walking && selected?.live ? routeState(sheet, selected) : null;
      window.BellBotMaps.attach(sheet, slot, matches, selected, walking,
        render, (id) => { sheet.selection = id; render(); }, srv?.status === 'ready' ? srv.data.path : null);
    } else window.BellBotMaps.close();
    syncGoogleMap(layer);
    const guide = tablet.content.querySelector('[data-guide-key]');
    const cameraPrompt = layer.querySelector('.scan-camera .scan-prompt h2');
    if (vci && S.screen === 'gate') {
      window.CheckInVoice.stop();
      vciRender();
    } else if (cameraPrompt) {
      window.CheckInVoice.prompt(cameraPrompt.textContent, cameraPrompt.textContent);
    } else if (guide && !S.arrivalPending && !S.showingOptions && !S.showingHelp && !S.devSheet && !S.confirmingReset) {
      window.CheckInVoice.prompt(guide.dataset.guideKey, guide.dataset.guideSpeech);
    } else window.CheckInVoice.stop();
  }

  /* ------------------------------------------------------------ gate: DepthGateView */
  function gateView(w, h) {
    const g = S.gate;
    if (!g.loaded) return '<div class="loading-center"><div class="progress-label"><span class="spinner"></span><span class="body">Loading check-in</span></div></div>';
    if (g.busy) return scanningView(w, h);
    if (!g.recordUnavailable && !g.checkedInGuest) return arrivalView();
    return welcomeView();
  }

  // The default models the iPad fetches on its own while the hotel sets up and the guest registers.
  function downloadLine() {
    const models = S.downloads.models || [];
    const row = models.find((m) => m.state !== 'ready') || models[0];
    if (!row) return '';
    if (row.state === 'ready') {
      return `<div class="progress-label left" id="defaultModelProgress">${icon('circle-check')}<span class="body">${esc(row.title)} · Ready on this iPad</span></div>`;
    }
    if (row.state === 'failed') {
      return `<button class="btn-plain" data-act="openSetup">Check ${esc(row.title)} download in Operator setup</button>`;
    }
    const percent = Math.round(((row.done || 0) / Math.max(row.total || 1, 1)) * 100);
    const text = row.state === 'downloading' ? `Preparing ${row.title} · ${percent}%`
      : row.state === 'verifying' ? `Verifying ${row.title}`
        : row.state === 'waiting' ? `Preparing ${row.title}` : '';
    if (!text) return '';
    return `<div class="progress-label left" id="defaultModelProgress"><span class="spinner"></span><span class="body">${esc(text)}</span></div>`;
  }

  // The Operator setup row for one default model: what arrived, what is arriving, what failed.
  function downloadRow(row) {
    const percent = Math.round(((row.done || 0) / Math.max(row.total || 1, 1)) * 100);
    const size = (bytes) => (bytes >= 1e9 ? (bytes / 1e9).toFixed(2) + ' GB' : Math.round(bytes / 1e6) + ' MB');
    if (row.state === 'ready') return `${icon('circle-check')}<span>Downloaded from ${esc(row.repo)} · ${size(row.total)}</span>`;
    if (row.state === 'failed') return `${icon('triangle-alert')}<span>${esc(row.message || 'The download failed.')}</span>`;
    const label = row.state === 'verifying' ? `Verifying ${row.title}`
      : row.state === 'downloading' ? `Downloading ${row.title} · ${percent}% of ${size(row.total)}` : `Waiting to download ${row.title} · ${size(row.total)}`;
    return `<div style="flex:1;display:flex;flex-direction:column;gap:6px"><span>${esc(label)}</span><div class="bar"><i style="width:${row.state === 'downloading' ? percent : 100}%"></i></div></div>`;
  }

  // Progress arrives several times a second: patch these two slots instead of re-rendering the tablet,
  // so a booking reference being typed and a running scan keep their place.
  // The "Speech recognition" row of models.downloads (the iPad's Parakeet), as a percent while it downloads.
  function speechPercent() {
    const row = (S.downloads.models || []).find((m) => m.id === 'parakeet-ultra-coreml');
    return row && row.state === 'downloading' ? Math.round((row.done || 0) / Math.max(row.total || 1, 1) * 100) : null;
  }

  function speechWaitText(sr) {
    const pct = speechPercent();
    if (sr.state === 'downloading') return 'Voice input after download' + (pct === null ? '' : ` · ${pct}%`) + ' · type meanwhile';
    if (sr.state === 'loading') return 'Voice input loading · type meanwhile';
    return 'Voice input unavailable · type instead';
  }

  let shownSpeechPercent = null;
  function syncDownloads() {
    const pct = speechPercent();
    if (S.chat && S.chat.voice.speechRecognition && pct !== shownSpeechPercent) { shownSpeechPercent = pct; render(); }
    const line = downloadLine();
    for (const slot of document.querySelectorAll('[data-download-line]')) slot.innerHTML = line;
    // Every row of the default set, not just the first: the guest voice downloads through the same
    // machinery, so its row is shown in the same style with the same states.
    const rows = (S.downloads.models || []).map((row) => `<div class="row" data-download-row>${downloadRow(row)}</div>`).join('');
    for (const slot of document.querySelectorAll('[data-download-rows]')) slot.innerHTML = rows;
    const percent = modelProgressText();
    for (const badge of document.querySelectorAll('[data-model-progress]')) badge.textContent = percent;
  }

  function welcomeView() {
    const g = S.gate;
    if (g.recordUnavailable || g.deskRequired || g.resetting) {
      const retry = g.missingIssuer
        ? guideAction('Open hotel key setup', 'settings', 'openHotelKeySetup', 'hotelKeySetup') + guideLink('Retry guest record', 'gateRetry', 'gateRetry')
        : guideAction('Retry guest record', 'rotate-cw', 'gateRetry', 'gateRetry');
      return guidedScreen({ key: 'reception', title: g.resetting ? 'One moment.' : g.deskRequired ? 'Let’s get you some help.' : g.missingIssuer ? 'This iPad needs the hotel key.' : 'Your stay is unavailable.',
        speech: 'Please follow the instructions on screen.', body: `<p class="guide-caption" id="depthStatus" role="status">${esc(g.message)}</p>`,
        actions: g.resetting ? '' : g.recordUnavailable ? retry
          : (g.deskRequired && g.checkedInGuest ? guideAction('Try again', 'rotate-cw', 'faceRetry', 'faceRetry') + guideLink('Call the hotel', 'help', 'askDesk') : guideAction('Call the hotel', 'phone', 'askDesk', 'help')) });
    }
    const title = g.enrolled ? 'Welcome back.' : 'Ready for a face check?';
    const caption = g.enrolled ? 'Look at the iPad so I can open your stay.' : 'With your permission, I’ll match your face to the photo on your ID.';
    const status = g.message && !g.message.startsWith('Match your live face') ? `<p class="guide-status" id="depthStatus" role="status">${esc(g.message)}</p>` : '';
    const privacy = `<details class="guide-privacy"><summary>How the face check works</summary><p>The iPad keeps a face template in its Keychain until the signed ID expires. Camera images stay in memory. The device owner can clear the enrollment. This demo can accept another person or reject the guest.</p></details>`;
    return guidedScreen({ key: g.enrolled ? 'verify' : 'enroll', step: 4, title, caption, speech: caption, body: status,
      actions: guideAction(g.enrolled ? 'Verify my face' : 'Agree and scan my face', 'scan-face', 'faceEnrollmentAction', 'faceBegin') + privacy });
  }

  const STAGES = {
    center: ['Center your face', 'scan'], turn: ['Turn to either side', 'move-horizontal'],
    returnToCenter: ['Return to center', 'undo-2'], complete: ['Capture depth', 'focus'],
  };

  function scanningView(w, h) {
    const g = S.gate;
    const wide = w > 700 && w > h;
    const previewH = Math.max(175, Math.min(wide ? 460 : 430, h * (wide ? 0.73 : 0.48)));
    const [title, stageIcon] = STAGES[g.stage] || STAGES.center;
    const value = 0.65 * (g.stepPercent || 0) / 100 + 0.35 * (g.progress || 0) / 12;
    return `<div class="scroll" data-keep-scroll="scan"><div class="scanning ${wide ? 'wide' : ''}">
      <p class="guide-step-label">4 of 4 · Scan your face</p>
      <h1 class="large-title">${g.enrolled ? 'Verify your face' : 'Enroll your face'}</h1>
      <div class="scan-layout">
        <div class="scan-preview" id="scanPreview" style="height:${previewH}px" aria-hidden="true"></div>
        <div class="scan-feedback">
          <h2 class="title3" style="display:flex;gap:8px;align-items:center">${icon(stageIcon)}${title}</h2>
          <p class="headline" id="depthStatus" aria-live="polite">${esc(g.message)}</p>
          <div class="bar" role="progressbar" aria-label="Face scan progress" aria-valuenow="${Math.round(value * 100)}"><i style="width:${Math.min(100, value * 100)}%"></i></div>
          ${g.stage === 'complete' ? `<p class="body tabular">${g.progress || 0} of 12 depth samples</p>` : ''}
          <div class="scan-checks callout">
            <span>${icon(g.tracking ? 'circle-check' : 'scan')}${g.tracking ? 'Face tracked' : 'Looking for one face'}</span>
            <span>${icon(g.depthVisible ? 'circle-check' : 'radar')}${g.depthVisible ? 'Depth detected' : 'Waiting for depth'}</span>
          </div>
          <button class="btn-bordered large" data-act="faceCancel">Cancel scan</button>
        </div>
      </div>
    </div></div>`;
  }

  // The camera preview is native (ARKit) on the iPad: report where it goes.
  let lastRect = null;
  function syncPreview() {
    const el = tablet && tablet.content.querySelector('#scanPreview');
    let rect = null;
    if (el) {
      const r = el.getBoundingClientRect();
      rect = { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height), radius: 18 };
    }
    const key = JSON.stringify(rect);
    if (key === lastRect) return;
    lastRect = key;
    call('face.preview', { rect }).catch(() => {});
  }

  /* ------------------------------------------------------------ arrival: PassportCheckInView */

  // BellBot works when nobody is at the front desk, so help means a phone call, not "ask the front desk" (demo number).
  const HOTEL_PHONE = '+41 61 000 00 00';
  // The check-in screen's words in the voice check-in's language (the spoken prompts already are): headings, steps, buttons.
  const VCI_UI = {
    'What’s your booking code?': ['Qual è il suo codice di prenotazione?', 'Wie lautet Ihr Buchungscode?', 'Quel est votre code de réservation ?'],
    'Is this your stay?': ['È il suo soggiorno?', 'Ist das Ihr Aufenthalt?', 'Est-ce votre séjour ?'],
    'Let’s try that again.': ['Riproviamo.', 'Versuchen wir es noch einmal.', 'Réessayons.'],
    'One more thing.': ['Ancora una cosa.', 'Noch eine Sache.', 'Encore une chose.'],
    'Your ID matches your booking.': ['Il documento corrisponde alla prenotazione.', 'Ihr Ausweis passt zur Buchung.', 'Votre pièce d’identité correspond à la réservation.'],
    'Check your demo ID.': ['Controlli il documento demo.', 'Prüfen Sie Ihren Demo-Ausweis.', 'Vérifiez votre pièce d’identité de démo.'],
    'Scan your demo ID.': ['Scansioni il documento demo.', 'Scannen Sie Ihren Demo-Ausweis.', 'Scannez votre pièce d’identité de démo.'],
    'Scan your ID.': ['Scansioni il documento.', 'Scannen Sie Ihren Ausweis.', 'Scannez votre pièce d’identité.'],
    'Booking code': ['Codice di prenotazione', 'Buchungscode', 'Code de réservation'],
    'Confirm your stay': ['Confermi il soggiorno', 'Aufenthalt bestätigen', 'Confirmez votre séjour'],
    'Scan your ID': ['Scansioni il documento', 'Ausweis scannen', 'Scannez votre pièce d’identité'],
    'Scan your face': ['Scansione del volto', 'Gesicht scannen', 'Scannez votre visage'],
    'Find my booking': ['Trova la prenotazione', 'Buchung finden', 'Trouver ma réservation'],
    'Back to BellBot': ['Torna a BellBot', 'Zurück zu BellBot', 'Retour à BellBot'],
    'Yes, that’s my stay': ['Sì, è il mio soggiorno', 'Ja, das ist mein Aufenthalt', 'Oui, c’est mon séjour'],
    'That’s not my stay': ['Non è il mio soggiorno', 'Das ist nicht mein Aufenthalt', 'Ce n’est pas mon séjour'],
    'Use a different booking': ['Usa un’altra prenotazione', 'Andere Buchung verwenden', 'Utiliser une autre réservation'],
    'Scan my ID': ['Scansiona il mio documento', 'Meinen Ausweis scannen', 'Scanner ma pièce d’identité'],
    'Skip, use a demo ID': ['Salta, usa un documento demo', 'Überspringen, Demo-Ausweis verwenden', 'Passer, utiliser une pièce de démo'],
    'Scan your demo ID': ['Scansiona il documento demo', 'Demo-Ausweis scannen', 'Scanner la pièce de démo'],
    'Check demo ID': ['Controlla il documento demo', 'Demo-Ausweis prüfen', 'Vérifier la pièce de démo'],
    'Guest check-in': ['Check-in ospiti', 'Gäste-Check-in', 'Enregistrement'],
    'of': ['di', 'von', 'sur'],
  };
  const vciT = (s) => { const i = { it: 0, de: 1, fr: 2 }[vci && vci.lang]; return i === undefined ? s : (VCI_UI[s] && VCI_UI[s][i]) || s; };
  // Every other screen a voice check-in passes through (the ID camera, the face scan and its live messages, the walk to
  // the key) is translated where it is drawn: text nodes in the language the check-in was spoken in, until the session ends.
  let ciLang = '';
  const CI_TEXT = {
    'cancel': ['Annulla', 'Abbrechen', 'Annuler'],
    'simulated camera': ['Fotocamera simulata', 'Simulierte Kamera', 'Caméra simulée'],
    'photo side only': ['Solo il lato con la foto', 'Nur die Fotoseite', 'Face photo uniquement'],
    'fit the photo side of your id inside the frame.': ['Inquadri il lato con la foto del documento.', 'Halten Sie die Fotoseite Ihres Ausweises in den Rahmen.', 'Placez la face photo de votre pièce dans le cadre.'],
    'hold it still: the photo is taken when the card is steady.': ['Lo tenga fermo: la foto viene scattata quando il documento è stabile.', 'Halten Sie ihn still: das Foto wird aufgenommen, sobald die Karte ruhig ist.', 'Ne bougez plus : la photo est prise quand la carte est stable.'],
    'capture photo side': ['Scatta il lato con la foto', 'Fotoseite aufnehmen', 'Prendre la face photo'],
    'demo samples': ['Esempi demo', 'Demo-Beispiele', 'Exemples de démo'],
    'enroll your face': ['Registri il suo volto', 'Gesicht registrieren', 'Enregistrez votre visage'],
    'verify your face': ['Verifichi il suo volto', 'Gesicht prüfen', 'Vérifiez votre visage'],
    '4 of 4 · scan your face': ['4 di 4 · Scansione del volto', '4 von 4 · Gesicht scannen', '4 sur 4 · Scannez votre visage'],
    'center your face': ['Centri il volto', 'Gesicht zentrieren', 'Centrez votre visage'],
    'turn to either side': ['Giri da un lato', 'Zur Seite drehen', 'Tournez d’un côté'],
    'return to center': ['Torni al centro', 'Zurück zur Mitte', 'Revenez au centre'],
    'capture depth': ['Acquisizione profondità', 'Tiefe erfassen', 'Capture de profondeur'],
    'face tracked': ['Volto rilevato', 'Gesicht erkannt', 'Visage suivi'],
    'looking for one face': ['Cerco un volto', 'Suche ein Gesicht', 'Recherche d’un visage'],
    'depth detected': ['Profondità rilevata', 'Tiefe erkannt', 'Profondeur détectée'],
    'waiting for depth': ['Attendo la profondità', 'Warte auf Tiefe', 'En attente de profondeur'],
    'cancel scan': ['Annulla scansione', 'Scan abbrechen', 'Annuler le scan'],
    'welcome back.': ['Bentornato.', 'Willkommen zurück.', 'Bon retour.'],
    'ready for a face check?': ['Pronto per il controllo del volto?', 'Bereit für die Gesichtsprüfung?', 'Prêt pour le contrôle du visage ?'],
    'look at the ipad so i can open your stay.': ['Guardi l’iPad così apro il suo soggiorno.', 'Schauen Sie auf das iPad, damit ich Ihren Aufenthalt öffne.', 'Regardez l’iPad pour que j’ouvre votre séjour.'],
    'with your permission, i’ll match your face to the photo on your signed id.': ['Con il suo permesso, confronto il suo volto con la foto del documento firmato.', 'Mit Ihrer Erlaubnis vergleiche ich Ihr Gesicht mit dem Foto auf Ihrem signierten Ausweis.', 'Avec votre accord, je compare votre visage à la photo de votre pièce signée.'],
    'verify my face': ['Verifica il mio volto', 'Mein Gesicht prüfen', 'Vérifier mon visage'],
    'agree and scan my face': ['Accetto, scansiona il volto', 'Zustimmen und Gesicht scannen', 'Accepter et scanner mon visage'],
    'how the face check works': ['Come funziona il controllo del volto', 'So funktioniert die Gesichtsprüfung', 'Comment fonctionne le contrôle du visage'],
    'waiting for camera permission.': ['Attendo il permesso per la fotocamera.', 'Warte auf die Kameraerlaubnis.', 'En attente de l’autorisation de la caméra.'],
    'opening the front camera…': ['Apro la fotocamera frontale…', 'Frontkamera wird geöffnet…', 'Ouverture de la caméra frontale…'],
    'face the camera and hold still for a moment.': ['Guardi la fotocamera e resti fermo un momento.', 'Schauen Sie in die Kamera und halten Sie kurz still.', 'Regardez la caméra et ne bougez plus un instant.'],
    'slowly turn your head a little to either side.': ['Giri lentamente la testa un po’ da un lato.', 'Drehen Sie den Kopf langsam etwas zur Seite.', 'Tournez lentement la tête un peu sur le côté.'],
    'turn back to face the camera.': ['Torni a guardare la fotocamera.', 'Schauen Sie wieder in die Kamera.', 'Revenez face à la caméra.'],
    'face tracked. waiting for truedepth. keep the front sensor clear.': ['Volto rilevato. Attendo TrueDepth. Lasci libero il sensore frontale.', 'Gesicht erkannt. Warte auf TrueDepth. Halten Sie den Frontsensor frei.', 'Visage suivi. En attente de TrueDepth. Dégagez le capteur avant.'],
    'hold still with a relaxed expression while the depth samples fill in.': ['Resti fermo e rilassato mentre raccolgo i campioni di profondità.', 'Halten Sie still und entspannt, während die Tiefenproben erfasst werden.', 'Restez immobile et détendu pendant la capture de profondeur.'],
    'comparing your live face with the id portrait on this ipad…': ['Confronto il suo volto con la foto del documento su questo iPad…', 'Vergleiche Ihr Gesicht mit dem Ausweisfoto auf diesem iPad…', 'Comparaison de votre visage avec la photo de la pièce sur cet iPad…'],
    'match your live face to the signed portrait to enroll for this stay.': ['Confronti il suo volto con la foto firmata per registrarsi a questo soggiorno.', 'Gleichen Sie Ihr Gesicht mit dem signierten Foto ab, um sich für diesen Aufenthalt zu registrieren.', 'Faites correspondre votre visage au portrait signé pour ce séjour.'],
    'verify your enrolled face to open your stay.': ['Verifichi il volto registrato per aprire il soggiorno.', 'Prüfen Sie Ihr registriertes Gesicht, um den Aufenthalt zu öffnen.', 'Vérifiez votre visage enregistré pour ouvrir votre séjour.'],
    'let’s try again. look straight at the camera.': ['Riproviamo. Guardi dritto nella fotocamera.', 'Noch einmal. Schauen Sie direkt in die Kamera.', 'Réessayons. Regardez droit vers la caméra.'],
    'scan another id': ['Scansiona un altro documento', 'Anderen Ausweis scannen', 'Scanner une autre pièce'],
    'choose signed id': ['Scegli il documento firmato', 'Signierten Ausweis wählen', 'Choisir la pièce signée'],
    'use the id on this ipad': ['Usa il documento su questo iPad', 'Ausweis auf diesem iPad verwenden', 'Utiliser la pièce de cet iPad'],
    'continue': ['Continua', 'Weiter', 'Continuer'],
    'choose a signed id instead': ['Scegli invece un documento firmato', 'Stattdessen signierten Ausweis wählen', 'Choisir plutôt une pièce signée'],
    'i only need the photo side of your id or the photo page of your passport. keep the portrait and all four corners in view.': ['Mi serve solo il lato con la foto del documento o la pagina con la foto del passaporto. Tenga visibili la foto e i quattro angoli.', 'Ich brauche nur die Fotoseite Ihres Ausweises oder die Fotoseite Ihres Passes. Halten Sie das Foto und alle vier Ecken im Bild.', 'Il me faut seulement la face photo de votre pièce ou la page photo de votre passeport. Gardez le portrait et les quatre coins visibles.'],
    'use the demo id saved on this ipad for your booking.': ['Usi il documento demo salvato su questo iPad.', 'Verwenden Sie den auf diesem iPad gespeicherten Demo-Ausweis.', 'Utilisez la pièce de démo enregistrée sur cet iPad.'],
    'please add your hotel-signed id so i can verify your portrait.': ['Aggiunga il documento firmato dall’hotel per verificare la foto.', 'Fügen Sie Ihren vom Hotel signierten Ausweis hinzu, damit ich das Foto prüfen kann.', 'Ajoutez votre pièce signée par l’hôtel pour que je vérifie le portrait.'],
    'i couldn’t match that id with this booking. is there another id you’d like to use?': ['Questo documento non corrisponde alla prenotazione. Vuole usarne un altro?', 'Dieser Ausweis passt nicht zur Buchung. Möchten Sie einen anderen verwenden?', 'Cette pièce ne correspond pas à la réservation. Voulez-vous en utiliser une autre ?'],
    'inside the hotel · ground floor': ['In hotel · Piano terra', 'Im Hotel · Erdgeschoss', 'Dans l’hôtel · Rez-de-chaussée'],
    'on the way…': ['In cammino…', 'Unterwegs…', 'En route…'],
    'follow bellbot. the arrow shows where it is.': ['Segua BellBot. La freccia mostra dove si trova.', 'Folgen Sie BellBot. Der Pfeil zeigt, wo er ist.', 'Suivez BellBot. La flèche montre où il est.'],
    'reception': ['Reception', 'Rezeption', 'Réception'], 'breakfast': ['Colazione', 'Frühstück', 'Petit-déjeuner'], 'lifts': ['Ascensori', 'Aufzüge', 'Ascenseurs'],
    'lounge': ['Salotto', 'Lounge', 'Salon'], 'lobby': ['Hall', 'Lobby', 'Hall'], 'entrance': ['Ingresso', 'Eingang', 'Entrée'], 'gym': ['Palestra', 'Fitness', 'Salle de sport'],
    'you': ['Lei', 'Sie', 'Vous'],
    'sound on': ['Audio attivo', 'Ton an', 'Son activé'], 'sound off': ['Audio spento', 'Ton aus', 'Son coupé'], 'help': ['Aiuto', 'Hilfe', 'Aide'],
    'checking your id.': ['Controllo il documento.', 'Ich prüfe Ihren Ausweis.', 'Je vérifie votre pièce.'],
    'photo side read.': ['Lato con la foto letto.', 'Fotoseite gelesen.', 'Face photo lue.'],
    'reading booking details…': ['Leggo i dettagli della prenotazione…', 'Lese die Buchungsdetails…', 'Lecture de la réservation…'],
    'cancel check': ['Annulla controllo', 'Prüfung abbrechen', 'Annuler la vérification'],
    'simulated truedepth': ['TrueDepth simulato', 'Simuliertes TrueDepth', 'TrueDepth simulé'],
    'voice processed on this device': ['Voce elaborata su questo dispositivo', 'Sprache auf diesem Gerät verarbeitet', 'Voix traitée sur cet appareil'],
    'images processed on this device': ['Immagini elaborate su questo dispositivo', 'Bilder auf diesem Gerät verarbeitet', 'Images traitées sur cet appareil'],
  };
  const CI_PATTERNS = [
    [/^Walking to reception$/, ['In cammino verso la reception', 'Unterwegs zur Rezeption', 'En route vers la réception']],
    [/^Follow BellBot\. Your key for room (\S+) is printing there\.$/, ['Segua BellBot. La chiave della camera $1 si sta stampando lì.', 'Folgen Sie BellBot. Ihr Schlüssel für Zimmer $1 wird dort gedruckt.', 'Suivez BellBot. La clé de la chambre $1 s’imprime là-bas.']],
    [/^About (\d+) m$/, ['Circa $1 m', 'Etwa $1 m', 'Environ $1 m']],
    [/^(\d+) min on foot$/, ['$1 min a piedi', '$1 Min. zu Fuß', '$1 min à pied']],
    [/^Room (\S+)$/, ['Camera $1', 'Zimmer $1', 'Chambre $1']],
    [/^1 night$/, ['1 notte', '1 Nacht', '1 nuit']],
    [/^(\d+) nights$/, ['$1 notti', '$1 Nächte', '$1 nuits']],
    [/^Booking (\S+)$/, ['Prenotazione $1', 'Buchung $1', 'Réservation $1']],
    [/^(\d+) of 12 depth samples$/, ['$1 di 12 campioni di profondità', '$1 von 12 Tiefenproben', '$1 sur 12 échantillons de profondeur']],
  ];
  function ciTranslate(root) {
    const i = { it: 0, de: 1, fr: 2 }[ciLang];
    if (i === undefined || !root) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const raw = n.nodeValue, s = raw.trim();
      if (!s || s.length > 200 || n.parentElement?.closest('script,style,textarea,.dev-panel,.debug-panel')) continue;
      let out = CI_TEXT[s.toLowerCase().replace(/\.\.\.$/, '…')]?.[i];
      if (!out) for (const [re, tr] of CI_PATTERNS) if (re.test(s)) { out = s.replace(re, tr[i]); break; }
      if (out && out !== s) { if (!ciOrig.has(n)) ciOrig.set(n, raw); n.nodeValue = raw.replace(s, out); }
    }
  }
  const ciOrig = new Map();
  function ciSet(lang) { // a new language translates what is already drawn; none puts the English back
    ciLang = lang === 'en' ? '' : lang || '';
    if (!ciLang) { for (const [n, raw] of ciOrig) if (n.isConnected) n.nodeValue = raw; ciOrig.clear(); }
    else ciTranslate(document.body);
  }
  new MutationObserver((ms) => { if (ciLang) for (const m of ms) ciTranslate(m.type === 'characterData' ? m.target.parentElement : m.target); })
    .observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  function guideAction(label0, glyph, id, act, disabled = false) {
    const label = vciT(label0);
    return `<button type="button" class="guide-primary" data-act="${act}" id="${id}" ${disabled || S.arrivalPending ? 'disabled' : ''}>
      ${icon(glyph)}<span>${esc(label)}</span>${icon('arrow-right', 'guide-arrow')}</button>`;
  }

  function guideLink(label0, act, id = '') {
    const label = vciT(label0);
    return `<button type="button" class="guide-link" data-act="${act}" ${id ? `id="${id}"` : ''} ${S.arrivalPending ? 'disabled' : ''}>${esc(label)}</button>`;
  }

  // The ID check's result in one line (the on-device Apertus assessment).
  function modelSummary(check) {
    if (check.verdict === 'consistent') return 'Apertus found the name and document ending consistent.';
    const fields = (check.issues || []).map((i) => (i === 'nameMismatch' ? 'guest name' : 'document ending')).join(' and ');
    return check.verdict === 'needsReview' ? `Apertus flagged the ${fields} for review.` : `Apertus found a mismatch in the ${fields}.`;
  }
  function guidedScreen({ key, step, title, caption = '', speech, body = '', actions = '', footer = '', headingId = 'checkInHeading' }) {
    const voice = window.CheckInVoice;
    const note = S.note ? `<p class="guide-notice" id="checkInNotice" role="alert">${icon('circle-alert')}${esc(S.note)}</p>` : '';
    const stepNames = ['Booking code', 'Confirm your stay', 'Scan your ID', 'Scan your face'].map(vciT);
    title = vciT(title);
    const voiceButton = voice.available() ? `<button class="guide-sound" data-act="guideVoice" aria-pressed="${voice.enabled}" aria-label="${voice.enabled ? 'Mute BellBot' : 'Read BellBot’s guidance aloud'}">
      ${icon('volume-2')}<span>Sound ${voice.enabled ? 'on' : 'off'}</span></button>` : '';
    return `<div class="guide scroll" data-keep-scroll="guide-${key}" data-guide-key="${key}" data-guide-speech="${esc(speech)}">
      <div class="guide-page">
        <header class="guide-header">
          <div class="guide-brand"><span class="guide-monogram" aria-hidden="true">${icon('waves')}</span><span>Maison du Rhin</span></div>
          <span class="guide-header-divider" aria-hidden="true"></span><span class="guide-context">${vciT('Guest check-in')}</span>
          <div class="guide-utilities">${voiceButton}<button class="guide-help" data-act="help" id="checkInHelp">${icon('messages-square')}Help</button>
          <button class="guide-more" data-act="guideOptions" aria-label="More check-in options" aria-haspopup="dialog">${icon('ellipsis')}</button></div>
        </header>
        <main class="guide-main">
          <figure class="guide-scene"><img src="images/bellbot-welcome.webp" alt="BellBot, your robot concierge, in the hotel lobby" draggable="false">
            <figcaption><span class="guide-dot" aria-hidden="true"></span>BellBot <span class="guide-role">Your concierge</span></figcaption>
          </figure>
          <section class="guide-panel" aria-labelledby="${headingId}">
            ${step ? `<div class="guide-progress" aria-label="Step ${step} of 4, ${stepNames[step - 1]}">
              <span class="guide-tracks" aria-hidden="true">${[1, 2, 3, 4].map(n => `<i class="${n <= step ? 'on' : ''}"></i>`).join('')}</span>
              <span>${step} ${vciT('of')} 4 <b>·</b> ${stepNames[step - 1]}</span></div>` : ''}
            <h1 id="${headingId}">${esc(title)}</h1>
            ${caption ? `<p class="guide-caption">${esc(caption)}</p>` : ''}
            ${body}${note}${vci ? vciListening() : ''}
            ${actions ? `<div class="guide-actions">${actions}</div>` : ''}
            ${footer ? `<p class="guide-foot">${footer}</p>` : ''}
            <div data-download-line></div>
          </section>
        </main>
      </div></div>`;
  }

  // One path, four steps: 1 booking code → 2 confirm the stay → 3 scan the ID → 4 scan the face (welcomeView).
  function arrivalView() {
    const { reservation: room, check, signedID, stagedIDAvailable, photoSideRead, demoGuest } = S.arrival;
    const change = guideLink('Use a different booking', 'startOver', 'changeBooking');
    const savedDemoID = demoGuest && N.backend === 'native';
    // Every check-in: scanning the ID is the main button, skipping with a dummy (demo) ID the backup.
    // On the iPad a demo stay scans its card with the camera (scanIDCard); its saved demo ID is the skip.
    const scanAct = savedDemoID ? 'scanIDCard' : 'scanID';
    const scan = guideAction('Scan my ID', 'scan', 'passportScan', scanAct);
    const skip = guideLink('Skip, use a demo ID', 'skipID', 'passportSkip');
    if (!room) {
      return guidedScreen({ key: 'reference', step: 1, title: 'What’s your booking code?', speech: 'Welcome to Basel. What’s your booking code? You can find it in your confirmation.',
        caption: vci ? vciHeardCopy().caption : 'Welcome to Basel. You can find the code in your confirmation.',
        body: `<label class="guide-field" for="bookingReference">${esc(vciT('Booking code'))}</label><input class="text-input mono" id="bookingReference" placeholder="e.g. ML-2048" autocomplete="off" autocapitalize="characters" spellcheck="false" enterkeyhint="go" value="${esc(S.reference)}">`,
        actions: guideAction('Find my booking', 'key-round', 'bookingLookup', 'lookup', !S.reference.trim())
          + (START_SCREEN === 'home' ? guideLink('Back to BellBot', 'goHome', 'backToBellBot') : '') });
    }
    if (check.state === 'idle' && S.stayConfirmed !== room.reference) {
      return guidedScreen({ key: 'stay', step: 2, title: 'Is this your stay?', speech: 'I found your booking. Is this your stay?',
        body: `<div class="guide-stay"><div class="guide-stay-name">${icon('bed-double')}<strong>${esc(room.guestName || '')}</strong></div>
          <p>${esc(room.room)} <span aria-hidden="true">·</span> ${esc(room.nights)} ${room.nights === 1 ? 'night' : 'nights'}</p>
          <p class="guide-reference">Booking ${esc(room.reference)}</p></div>`,
        actions: guideAction('Yes, that’s my stay', 'check', 'stayConfirm', 'confirmStay') + guideLink('That’s not my stay', 'startOver', 'changeBooking') });
    }
    if (check.state === 'reading') {
      return guidedScreen({ key: 'reading', step: 3, title: photoSideRead ? 'Photo side read.' : 'Checking your ID.',
        speech: photoSideRead ? 'I read the print and found the portrait. You can put your ID away while I check your booking.' : 'I’m checking your ID against your booking.',
        caption: photoSideRead ? 'You can put your ID away while I check your booking.' : '',
        body: `<p id="passportProgress" class="guide-working" role="status"><span class="spinner small"></span>${esc(check.progressText || 'Checking your booking…')}</p>`,
        actions: guideLink('Cancel check', 'rescan', 'passportCancel') });
    }
    if (check.state === 'failed') {
      return guidedScreen({ key: 'unavailable', step: 3, title: photoSideRead ? 'Photo read. Booking check incomplete.' : 'I couldn’t finish the check.',
        speech: photoSideRead ? 'I read your photo. Please ask the operator for help with the booking check.' : 'I couldn’t finish the check. Please follow the instructions on screen.',
        caption: check.message, actions: guideAction('Try again', 'rotate-cw', 'passportRetry', 'rescan') + skip + guideLink('Call the hotel', 'help') });
    }
    if (check.state === 'assessed' && !check.eligible) {
      return guidedScreen({ key: 'mismatch', step: 3, title: 'Let’s try that again.', headingId: 'passportVerdict',
        speech: 'I couldn’t match that ID with this booking. Scan another ID or change the booking.',
        caption: 'I couldn’t match that ID with this booking. Is there another ID you’d like to use?',
        actions: guideAction('Scan another ID', 'scan', 'passportChooseAnother', scanAct) + skip + change });
    }
    if (check.state === 'assessed' && !signedID) {
      return guidedScreen({ key: 'portrait', step: 3, title: 'One more thing.', speech: 'Please add your hotel-signed ID so I can verify your portrait.',
        caption: 'Please add your hotel-signed ID so I can verify your portrait.',
        actions: scan + skip });
    }
    if (check.state === 'assessed') {
      return guidedScreen({ key: 'idChecked', step: 3, title: 'Your ID matches your booking.', headingId: 'passportVerdict',
        speech: 'Your ID matches your booking. Next, a quick face check.',
        caption: `${check.guestName || room.guestName || ''} · Booking ${room.reference}`,
        body: `<p class="guide-status" id="passportModelVerdict">${icon('circle-check')}${S.arrival.portraitFromID ? esc(modelSummary(check)) + ' Your face will be matched to the photo on your ID.' : savedDemoID ? 'Demo ID checked on this iPad.' : esc(modelSummary(check))}</p>`,
        actions: guideAction('Continue', 'arrow-right', 'passportConfirm', 'confirm') + change });
    }
    const opening = S.arrivalPending?.method === 'arrival.scanID'
      ? `<p class="guide-working" role="status"><span class="spinner small"></span>${savedDemoID ? 'Checking the saved demo ID…' : N.backend === 'native' ? 'Opening the ID camera…' : 'Opening the demo scanner…'}</p>`
      : '';
    return guidedScreen({ key: 'identify', step: 3, title: 'Scan your ID.', speech: 'Show the photo side of your ID or the photo page of your passport.',
      caption: 'I only need the photo side of your ID or the photo page of your passport. Keep the portrait and all four corners in view. No ID with you? Skip and use a demo ID.',
      body: opening, actions: scan + skip + change });
  }

  /* ------------------------------------------------------------ home: BellBot's face, recognizing who stands there
     The camera runs quietly (face.recognize, enrolled guests only). Recognized → their session opens with a
     greeting in the chat ("Hi Alex!" if checked in, else an offer to check in), at most once per 10 s per guest.
     A face that matches nobody for ~2 s → a short line, then the check-in page. No face → idle. */
  let recognizeRunning = false;
  function homeUI() {
    const ask = visitorChat();
    const hello = S.recognize.invite && S.recognize.hello;
    const line = hello ? `<div class="hello-sign" role="status" id="helloSign"><span class="hello-name">Hello ${esc(S.recognize.hello)}</span>
        <button class="hello-signin" data-act="signBackIn">${icon('scan-face')}Sign back in</button></div>`
      : S.recognize.invite ? `<p class="home-line ${ask ? 'above-ask' : ''}" id="homeInvite" role="status">${esc(S.recognize.invite)}</p>` : '';
    // the browser runs its own recognition camera; on the iPad the arrival watcher reports through kioskStatus
    const camText = S.camera === 'noModel' ? 'No face model' : S.camera === 'unavailable' ? 'Camera off' : 'Camera on';
    const dot = N.backend === 'dev' ? `<span class="camera-on ${S.camera && S.camera !== 'active' ? 'off' : ''}" id="cameraOn"><i></i>${camText}</span>` : '';
    // The model capsule sits beside Check in, so the operator can switch models before a guest opens a chat.
    if (!S.models) loadHomeModels();
    // Check in sits top right; anyone (no booking needed) can ask BellBot from the big mic at the bottom.
    return `${line}${S.signIn ? signInDialog() : ''}<div class="home-top">${dot}<span class="grow"></span>${modelControl(false)}
      <button class="capsule home-checkin ${S.recognize.invite ? 'invite' : ''}" data-act="goCheckIn" id="homeCheckIn">${icon('key-round')}Check in</button></div>
      ${ask ? `<div class="home-bar"><div class="voice">${readyKnown() && !readyNow()
        ? readyBar()
        : '<div class="voice-state" id="homeListen"><i></i>Listening — say hello whenever you are ready</div>'}</div></div>` : ''}`;
  }
  // "Sign back in": the face check as a dialog over BellBot's face, not a page of its own.
  function signInDialog() {
    const g = S.gate || {};
    const d = S.signIn;
    // The scan's stage, message and progress change many times a second: patchSignIn writes them in place,
    // so the dialog (and the native camera placed over its preview box) is never rebuilt mid-scan.
    const body = d.error
      ? `<p class="signin-msg error" role="alert">${esc(d.error)}</p>
         <div class="signin-actions"><button class="btn-bordered large" data-act="signInClose">Close</button>
         ${g.deskRequired ? '' : `<button class="hello-signin small" data-act="signBackIn">${icon('rotate-cw')}Try again</button>`}</div>`
      : `<div class="scan-preview signin-preview" id="scanPreview" aria-hidden="true"></div>
         <p class="signin-stage"><span data-signin-icon></span><span data-signin-stage></span></p>
         <p class="signin-msg" id="depthStatus" aria-live="polite" data-signin-msg></p>
         <div class="bar" role="progressbar" aria-label="Face check progress" data-signin-bar><i></i></div>
         <div class="signin-actions"><button class="btn-bordered large" data-act="signInClose">Cancel</button></div>`;
    return `<div class="signin-backdrop"><div class="signin-dialog" role="dialog" aria-modal="true" aria-label="Face check">
      <h2 class="signin-title">${d.name ? `Welcome back, ${esc(d.name)}` : 'Welcome back'}</h2>
      <p class="signin-sub">Look at the iPad to sign back in.</p>${body}</div></div>`;
  }
  function patchSignIn() {
    const root = S.signIn && tablet && tablet.content.querySelector('.signin-dialog');
    if (!root) return;
    const g = S.gate || {};
    const [stage, stageIcon] = STAGES[g.stage] || STAGES.center;
    const value = Math.min(100, (0.65 * (g.stepPercent || 0) / 100 + 0.35 * (g.progress || 0) / 12) * 100);
    const set = (sel, fn) => { const el = root.querySelector(sel); if (el) fn(el); };
    set('[data-signin-icon]', (el) => { if (el.dataset.icon !== stageIcon) { el.dataset.icon = stageIcon; el.innerHTML = icon(stageIcon); } });
    set('[data-signin-stage]', (el) => { const t = g.busy ? stage : 'Starting the camera…'; if (el.textContent !== t) el.textContent = t; });
    set('[data-signin-msg]', (el) => { const t = g.busy ? g.message || '' : ''; if (el.textContent !== t) el.textContent = t; });
    set('[data-signin-bar]', (el) => { el.setAttribute('aria-valuenow', String(Math.round(value))); el.firstElementChild.style.width = `${value}%`; });
  }
  let homeModelsLoading = false;
  function loadHomeModels() {
    if (homeModelsLoading) return;
    homeModelsLoading = true;
    call('models.list').then((m) => { if (m && !S.models) { S.models = m; render(); } })
      .catch(() => {}).finally(() => { homeModelsLoading = false; });
  }
  // Visitor chat: hotel info and wayfinding without a stay. Shown only when the backend says it has it (app.info).
  const visitorChat = () => !!S.info.visitorChat;
  const isVisitor = () => !!S.session?.visitor;
  let visitorListen = false; // opened from the mic or Space: start listening as soon as the chat is up
  async function openVisitor() {
    if (S.session || S.arrivalPending || !visitorChat()) return;
    visitorListen = true;
    S.recognize.invite = ''; S.recognize.hello = '';
    try { await call('session.openVisitor'); }
    catch (e) {
      visitorListen = false;
      if (/^Unknown method/.test(errorText(e))) S.info.visitorChat = false;
      render();
    }
  }
  // What a visitor asks for that belongs to a stay: say so and offer Check in.
  const CHECK_IN_FIRST = {
    key: 'I can print a room key once you’re checked in. Tap Check in to start.',
    ride: 'I can book a hotel ride once you’re checked in. Tap Check in to start.',
    stay: 'Your stay details show here once you’re checked in. Tap Check in to start.',
  };
  function checkInFirst(kind, readAloud) {
    const c = S.chat, text = CHECK_IN_FIRST[kind] || CHECK_IN_FIRST.stay;
    c.lines.push(line(false, text, { kind: 'checkin', value: '' }));
    render();
    if (readAloud && c.readVoiceReplies) play(text);
  }
  /**
   * Shows a line and a prominent Check in button on the face; spoken once per presence. The recognize
   * loop calls this on every look while a face stands there, so "is this line already up" is the latch:
   * the same line is never spoken twice, and a departure clears it for the next person (kioskDeparture).
   */
  function invite(text) {
    S.recognize.invite = text;
    // Say each invitation once per visitor: the face loop keeps reporting them, and the line stays on screen.
    if (S.recognize.spokenInvite !== text) {
      S.recognize.spokenInvite = text;
      S.recognize.invitedAt = Date.now();
      call('voice.speak', { text }).catch(() => {});
    }
    if (S.screen === 'home') render();
  }
  function syncRecognize() {
    if (N.backend !== 'dev') return; // face.recognize is a native TODO; the iPad uses kiosk.watch
    if (watching() && !recognizeRunning) recognizeLoop();
  }
  const watching = () => S.tabletOpen && kioskEligible();
  document.addEventListener('visibilitychange', () => { syncKioskWatch(); syncRecognize(); });
  // Only consecutive valid camera observations can establish absence.
  const DEPARTURE_MS = 8000;
  const LOOKS = 5, HITS = 2;
  // The current guest is never reset while they are talking with BellBot (recording, transcribing, a reply in
  // progress or being spoken) or for 20 s after the last exchange, and seeing them again never reopens their
  // session. Only once they have been out of view for 8 s and the chat is idle can someone else take over.
  // Talking means a turn or a reply: a microphone that presence opened and that rests in standby (nobody
  // speaking) is the room listening, not a conversation to protect.
  let chatActiveAt = 0;
  const EXCHANGE = ['recording', 'recorded', 'transcribing', 'preparingSpeech', 'speaking'];
  const chatBusy = () => !!S.chat && (EXCHANGE.includes(S.chat.voice.state) || S.chat.working || S.chat.audio ||
    Date.now() - chatActiveAt < 20000);
  // A chat nobody has spoken in yet (presence opened it a moment ago) is no one's conversation yet.
  const chatUntouched = () => !S.chat || !S.chat.lines.some((l) => l.guest);
  async function recognizeLoop() {
    recognizeRunning = true;
    const looks = [];
    let absentSince = null;
    let generation;
    let visit;
    let seenAt = Date.now(), seenRef = null;
    try {
      while (watching()) {
        if (generation !== watchVersion || visit !== visitVersion) {
          looks.length = 0;
          absentSince = null;
          generation = watchVersion;
          visit = visitVersion;
        }
        let r = null;
        try { r = await call('face.recognize', {}); } catch (e) { r = { status: 'unavailable', message: errorText(e) }; }
        if (!watching()) break;
        if (generation !== watchVersion || visit !== visitVersion) continue;
        const off = !!r && (r.status === 'unavailable' || r.status === 'noCamera');
        if (r && r.status !== 'paused') {
          S.camera = r.status === 'noCamera' ? 'unavailable' : r.status === 'unavailable' ? 'noModel' : 'active';
          showKioskStatus();
        }
        if (r && r.status !== 'paused' && !off) {
          // Presence, from the same look: a face in view, and "looking" when it is turned to the screen
          // (YuNet keypoints, dev-backend lookSignals). A passer-by is present but not looking; they do
          // not open the microphone, and a guest who glances away keeps it: only leaving closes it.
          presenceLook(typeof r.faces === 'number' ? r.faces : (r.status === 'recognized' || r.status === 'unknown' ? 1 : 0), r.facing !== false);
          const guests = r.recognized || (r.status === 'recognized' ? [r] : []);
          const unknown = r.unknown !== undefined ? r.unknown : (r.status === 'unknown' ? 1 : 0);
          // Any face after an empty look: react on this look, not after the 2-of-5 identity vote.
          const prev = looks[looks.length - 1];
          const seen = !!(guests.length || unknown), seenBefore = !!prev && !!(prev.refs.size || prev.unknown);
          if (seen && !seenBefore) avatarReact('arrive');
          if (!seen && seenBefore) avatarReact('lost');
          looks.push({ refs: new Set(guests.map((g) => g.reference)), unknown });
          if (looks.length > 2 * LOOKS) looks.shift();
          const recent = looks.slice(-LOOKS);
          const current = S.session && S.session.guest && S.session.guest.bookingReference;
          // A visitor has no stay to match: a known guest takes over only once the chat is idle,
          // and unfamiliar faces (the visitor's own among them) never end it.
          const visitor = isVisitor();
          if (current !== seenRef) { seenRef = current; seenAt = Date.now(); }
          if (current && guests.some((g) => g.reference === current)) seenAt = Date.now();
          const currentGone = () => visitor ? chatUntouched() || !chatBusy() : !current || (Date.now() - seenAt > 8000 && !chatBusy());
          // Known guests seen steadily (2 of the last 5 looks) who are not the current guest.
          const ready = S.screen === 'gate' || S.recognize.invite ? [] : guests.filter((g) => g.reference !== current &&
            recent.filter((l) => l.refs.has(g.reference)).length >= HITS);
          if ((current || visitor) && !currentGone()) {
            // Someone joins the guest or visitor who is talking: greet them in the same chat, once per session.
            for (const g of ready) if (!S.recognize.greeted[g.reference]) onJoined(g);
          } else if (ready.length) {
            // Two or more at once: one session (the first guest's), greeted together.
            if (await onRecognized(ready[0], ready.slice(1))) looks.length = 0;
          }
          // An unfamiliar face is greeted once per presence: on BellBot's face, or as the first line of the visitor
          // chat presence opened for them (a visitor already greeted in this presence is not greeted again).
          if ((!visitor || !S.recognize.spokenInvite) && S.screen !== 'gate' && unknown && recent.filter((l) => l.unknown > 0).length >= HITS && !guests.length) {
            if (!current && Date.now() > S.recognize.quietUntil) {
              if (S.gate.checkedInGuest) call('session.end').catch(() => {});
              onUnknown();
            }
            else if (current && currentGone()) {
              call('session.end').catch(() => {});
              onUnknown();
              looks.length = 0;
            }
          }
          if (r.status === 'noFace' && (S.screen !== 'home' || S.recognize.invite)) {
            absentSince ??= performance.now();
            if (performance.now() - absentSince >= DEPARTURE_MS && !chatBusy()) {
              call('session.end').catch(() => {});
              kioskDeparture();
            }
          } else absentSince = null;
        } else {
          absentSince = null;
          looks.length = 0;
        }
        await new Promise((ok) => setTimeout(ok, off ? 4000 : 400));
      }
    } finally {
      recognizeRunning = false;
      showKioskStatus();
      if (!watching()) call('face.recognizeStop').catch(() => {});
      else syncRecognize();
    }
  }
  const firstName = (g) => String(g.guestName || '').split(' ')[0] || 'there';
  function onJoined(g) {
    S.recognize.greeted[g.reference] = Date.now();
    avatarReact('arrive');
    const c = S.chat;
    if (!c) return;
    const text = g.checkedIn
      ? `Oh, ${firstName(g)}! I see you’ve also joined. How was your stay?`
      : `Oh, ${firstName(g)}! I see you’ve also joined. Welcome!`;
    c.lines.push(line(false, text));
    render();
    if (c.voice.state === 'idle' && !c.working && !c.audio) play(text); // never talks over the guest or a reply
  }
  async function onRecognized(r, others = []) {
    const last = S.recognize.greeted[r.reference] || 0;
    if (Date.now() - last < 10000) return false;
    S.recognize.greeted[r.reference] = Date.now(); // a failed open is retried after 10 s, not every look
    const first = firstName(r);
    const names = [first, ...others.map(firstName)];
    const together = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : first;
    const greeting = r.checkedIn || others.length
      ? { text: `Hi ${together}!` }
      : { text: `Welcome, ${r.guestName}, shall we check you in?`, action: { kind: 'checkin', value: r.reference } };
    avatarReact('arrive');
    try {
      if (S.session) {
        clearGuestUI();
        render();
      }
      S.recognize.greeting = greeting;
      await call('face.openRecognized', { reference: r.reference });
      // after clearGuestUI: everyone greeted here is not greeted again as "also joined"
      for (const g of [r, ...others]) S.recognize.greeted[g.reference] = Date.now();
      return true;
    } catch (e) { S.recognize.greeting = null; return false; }
  }
  // An unfamiliar face never opens check-in by itself: BellBot's face stays, with a line and a Check in button.
  function onUnknown() {
    if (S.screen === 'gate') return;
    // Presence opened the visitor chat before the face was told apart from the guests: the greeting is the chat's
    // first line, said once per presence, and the chat (and its open microphone) stays.
    if (isVisitor() && S.chat) {
      const text = 'Hello! I don’t think we’ve met. Tap Check in to start, or just ask me.';
      if (S.recognize.spokenInvite === text) return;
      S.recognize.spokenInvite = text;
      avatarReact('arrive');
      S.chat.lines.push(line(false, text, { kind: 'checkin', value: '' }));
      render();
      if (!S.chat.working && !S.chat.audio) play(text);
      return;
    }
    S.recognize.hello = '';
    const fresh = !S.recognize.invite; // the loop may report the same visitor again: react once
    if (S.screen !== 'home' || S.session) { clearGuestUI(); S.screen = 'home'; }
    if (fresh) avatarReact('arrive');
    invite(visitorChat() ? 'Hello! I don’t think we’ve met. Tap Check in to start, or just ask me.'
      : 'Hello! I don’t think we’ve met. Tap Check in to start.');
    render();
  }
  function kioskDeparture() {
    // The guest left: their conversation ends (the server deletes its turns), so the next person never restores it.
    if (N.backend === 'dev') call('conversation.end', { reason: 'departure' }).catch(() => {});
    else endNativeConversation('departure');
    S.recognize.spokenInvite = '';
    avatarReact('leave');
    clearGuestUI();
    S.gate = { loaded: true };
    S.recognize.quietUntil = 0;
    S.recognize.invite = ''; S.recognize.hello = ''; // one presence, one greeting: the next person is greeted afresh
    if (N.backend === 'native') setView('2d', true); // the browser demo keeps the view the operator chose
    render();
  }
  // From the recognized guest's chat: leave the session and go straight into check-in for their booking.

  /* ------------------------------------------------------------ voice check-in
     "I'd like to check in" (the server's rule, a concierge.checkin event) moves a visitor's chat into the check-in,
     and the guest talks through the four steps. Every step is driven here, by rules and the page's state: what the
     guest says at a step never goes to a model, and every line BellBot says is fixed copy or templated from the
     booking, never from the ID. The microphone stays open (barge-in works); the buttons stay as the fallback. */
  let vci = null;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  function vciListening() {
    const c = S.chat;
    if (!c) return '';
    const talking = c.playback || c.voice.state === 'speaking';
    // What BellBot heard last and what it did with it, so the guest sees a misheard code at once.
    const h = vci && vci.heard;
    const L = vciHeardCopy();
    const heard = h && !c.partial ? `<p class="guide-heard ${h.ok ? 'ok' : h.aside ? 'aside' : 'miss'}" id="checkInHeard" role="status">${icon(h.ok ? 'circle-check' : h.aside ? 'messages-square' : 'circle-alert')}<span>${esc(L.heard)} “${esc(h.text)}”${h.result ? ' <b>·</b> ' + esc(h.result) : ''}</span></p>` : '';
    return heard + `<p class="guide-listen" role="status">${icon('mic')}<span>${c.partial ? esc(c.partial)
      : talking ? L.talking : L.listening}</span></p>`;
  }
  // The "heard" line and the listening line, in the check-in's language.
  const VCI_HEARD = {
    en: { heard: 'Heard', talking: 'BellBot is talking. Answer whenever you like.', listening: 'I’m listening. Just say it, or use the buttons.',
      lookingUp: (r) => 'Looking up ' + r, found: (r) => 'Found ' + r, notFound: (r) => r + ' not found', noBooking: (d) => 'no booking with ' + d,
      confirmed: 'Stay confirmed', ignored: 'not for the check-in, ignored', caption: 'Say it letter by letter, for example “M L 2 0 4 8”, or say your name.' },
    it: { heard: 'Ho sentito', talking: 'BellBot sta parlando. Risponda quando vuole.', listening: 'La ascolto. Lo dica pure, o usi i pulsanti.',
      lookingUp: (r) => 'Cerco ' + r, found: (r) => 'Trovata ' + r, notFound: (r) => r + ' non trovata', noBooking: (d) => 'nessuna prenotazione con ' + d,
      confirmed: 'Soggiorno confermato', ignored: 'non per il check-in, ignorato', caption: 'Lo dica lettera per lettera, per esempio “emme elle due zero quattro otto”, o dica il suo nome.' },
    fr: { heard: 'Entendu', talking: 'BellBot parle. Répondez quand vous voulez.', listening: 'Je vous écoute. Dites-le, ou utilisez les boutons.',
      lookingUp: (r) => 'Recherche de ' + r, found: (r) => r + ' trouvée', notFound: (r) => r + ' introuvable', noBooking: (d) => 'aucune réservation avec ' + d,
      confirmed: 'Séjour confirmé', ignored: 'pas pour l’enregistrement, ignoré', caption: 'Dites-le lettre par lettre, par exemple « M L deux zéro quatre huit », ou dites votre nom.' },
    de: { heard: 'Gehört', talking: 'BellBot spricht. Antworten Sie, wann Sie möchten.', listening: 'Ich höre zu. Sagen Sie es einfach, oder nutzen Sie die Tasten.',
      lookingUp: (r) => 'Suche ' + r, found: (r) => r + ' gefunden', notFound: (r) => r + ' nicht gefunden', noBooking: (d) => 'keine Buchung mit ' + d,
      confirmed: 'Aufenthalt bestätigt', ignored: 'nicht für den Check-in, ignoriert', caption: 'Sagen Sie ihn Buchstabe für Buchstabe, zum Beispiel „M L zwei null vier acht“, oder Ihren Namen.' },
  };
  function vciHeardCopy() { return VCI_HEARD[vci && vci.lang] || VCI_HEARD.en; }
  // BellBot's own prompt picked up by the microphone (the speaker feeds it): a transcript that starts with words of a
  // prompt it just said loses them, so "Può anche dire il suo nome. ML due zero quattro otto" is the code alone.
  function vciDropEcho(text) {
    const prompts = (vci && vci.prompts) || [];
    const words = String(text || '').trim().split(/\s+/).filter(Boolean);
    const key = (w) => vciNorm(w).replace(/[^a-z0-9]/g, '');
    const tw = words.map(key);
    const same = (a, b) => a === b || (a.length >= 3 && b.length >= 3 && (a.startsWith(b.slice(0, 3)) && b.startsWith(a.slice(0, 3))));
    let best = 0;
    for (const p of prompts) {
      const pw = String(p).split(/\s+/).map(key).filter(Boolean);
      for (let s = 0; s < pw.length; s++) {
        let k = 0, ti = 0;
        while (ti < tw.length && s + k < pw.length) {
          if (!tw[ti]) { ti++; continue; }
          if (!same(tw[ti], pw[s + k])) break;
          k++; ti++;
        }
        if (k >= 3 && ti > best) best = ti;
      }
    }
    return best ? words.slice(best).join(' ') : String(text || '').trim();
  }
  const vtrace = (name, payload) => { if (window.bellbotTrace) window.bellbotTrace(name, payload); };
  const VCI_STEP = { reference: 1, stay: 2, identify: 3, reading: 3, unavailable: 3, mismatch: 3, portrait: 3, idChecked: 3, enroll: 4, verify: 4, scanning: 4, reception: 4 };
  const VCI_STEP_NAMES = ['booking code', 'confirm your stay', 'scan your ID', 'scan your face'];
  const VCI_COPY = {
    en: { reference: 'Of course. What’s your booking code, or your name?',
      again: 'Let’s start again. What’s your booking code, or your name?',
      notFound: 'I couldn’t find that booking. Please say the code again, letter by letter.',
      notFound2: 'I still can’t find it. You can also type the code on the screen, or tell me your name.',
      missName: 'I couldn’t find {name}. Could you spell the booking code?',
      unclear: 'Sorry, I didn’t catch that. What’s your booking code, or your name?',
      stay: (r) => 'I found the booking for ' + r.guestName + ': ' + r.room + ', ' + r.nights + (r.nights === 1 ? ' night' : ' nights') + '. Is that you?',
      notSure: 'Please say yes if this is your stay, or no to look for another booking.',
      identify: 'Thank you. Now hold the photo side of your ID up to the camera.',
      unavailable: 'I couldn’t finish the check. Say try again, or ask reception for help.',
      mismatch: 'That ID doesn’t match this booking. Say try again to scan another ID, or start over.',
      portrait: 'I also need your hotel-signed ID. Say use the ID on this iPad, or choose it on the screen.',
      enroll: 'Your ID matches. Now look at the camera and slowly turn your head.',
      verify: 'Look at the camera for a quick face check.',
      reception: 'I can’t finish this here. Say try again, or ask reception for help.',
      cancelled: 'Okay, I stopped the check-in. What else can I do for you?' },
    it: { reference: 'Certo. Qual è il suo codice di prenotazione, o il suo nome?',
      again: 'Ricominciamo. Qual è il suo codice di prenotazione, o il suo nome?',
      notFound: 'Non trovo questa prenotazione. Ripeta il codice, lettera per lettera.',
      notFound2: 'Non la trovo ancora. Può anche scrivere il codice sullo schermo, o dirmi il suo nome.',
      missName: 'Non trovo {name}. Può sillabare il codice di prenotazione?',
      unclear: 'Scusi, non ho capito. Qual è il suo codice di prenotazione, o il suo nome?',
      stay: (r) => 'Ho trovato la prenotazione di ' + r.guestName + ': ' + r.room + ', ' + r.nights + (r.nights === 1 ? ' notte' : ' notti') + '. È lei?',
      notSure: 'Dica sì se è la sua prenotazione, oppure no per cercarne un’altra.',
      identify: 'Grazie. Ora mostri alla fotocamera il lato con la foto del documento.',
      unavailable: 'Non sono riuscito a completare il controllo. Dica riprova, oppure chieda alla reception.',
      mismatch: 'Questo documento non corrisponde alla prenotazione. Dica riprova per scansionarne un altro, oppure ricominciamo.',
      portrait: 'Mi serve anche il documento firmato dall’hotel. Dica usa il documento sull’iPad, oppure lo scelga sullo schermo.',
      enroll: 'Il documento corrisponde. Ora guardi la fotocamera e giri lentamente la testa.',
      verify: 'Guardi la fotocamera per un rapido controllo del volto.',
      reception: 'Non posso completare qui. Dica riprova, oppure chieda alla reception.',
      cancelled: 'Va bene, ho interrotto il check-in. Cos’altro posso fare per lei?' },
    fr: { reference: 'Bien sûr. Quel est votre code de réservation, ou votre nom ?',
      again: 'Recommençons. Quel est votre code de réservation, ou votre nom ?',
      notFound: 'Je ne trouve pas cette réservation. Redites le code, lettre par lettre.',
      notFound2: 'Je ne la trouve toujours pas. Vous pouvez aussi taper le code à l’écran, ou me dire votre nom.',
      missName: 'Je ne trouve pas {name}. Pouvez-vous épeler le code de réservation ?',
      unclear: 'Pardon, je n’ai pas compris. Quel est votre code de réservation, ou votre nom ?',
      stay: (r) => 'J’ai trouvé la réservation de ' + r.guestName + ' : ' + r.room + ', ' + r.nights + (r.nights === 1 ? ' nuit' : ' nuits') + '. Est-ce bien vous ?',
      notSure: 'Dites oui si c’est votre séjour, ou non pour chercher une autre réservation.',
      identify: 'Merci. Montrez maintenant la face avec photo de votre pièce d’identité à la caméra.',
      unavailable: 'Je n’ai pas pu terminer la vérification. Dites réessayer, ou demandez à la réception.',
      mismatch: 'Cette pièce d’identité ne correspond pas à la réservation. Dites réessayer pour en scanner une autre, ou recommencer.',
      portrait: 'J’ai aussi besoin de votre pièce d’identité signée par l’hôtel. Dites utiliser celle de l’iPad, ou choisissez-la à l’écran.',
      enroll: 'Votre pièce d’identité correspond. Regardez maintenant la caméra et tournez lentement la tête.',
      verify: 'Regardez la caméra pour un rapide contrôle du visage.',
      reception: 'Je ne peux pas terminer ici. Dites réessayer, ou demandez à la réception.',
      cancelled: 'D’accord, j’ai arrêté l’enregistrement. Que puis-je faire d’autre pour vous ?' },
    de: { reference: 'Gerne. Wie lautet Ihr Buchungscode oder Ihr Name?',
      again: 'Fangen wir noch einmal an. Wie lautet Ihr Buchungscode oder Ihr Name?',
      notFound: 'Ich finde diese Buchung nicht. Bitte sagen Sie den Code noch einmal, Buchstabe für Buchstabe.',
      notFound2: 'Ich finde sie immer noch nicht. Sie können den Code auch auf dem Bildschirm eingeben, oder mir Ihren Namen sagen.',
      missName: 'Ich finde {name} nicht. Können Sie den Buchungscode buchstabieren?',
      unclear: 'Entschuldigung, das habe ich nicht verstanden. Wie lautet Ihr Buchungscode oder Ihr Name?',
      stay: (r) => 'Ich habe die Buchung von ' + r.guestName + ' gefunden: ' + r.room + ', ' + r.nights + (r.nights === 1 ? ' Nacht' : ' Nächte') + '. Sind Sie das?',
      notSure: 'Sagen Sie ja, wenn das Ihre Buchung ist, oder nein für eine andere.',
      identify: 'Danke. Halten Sie jetzt die Fotoseite Ihres Ausweises vor die Kamera.',
      unavailable: 'Ich konnte die Prüfung nicht abschließen. Sagen Sie nochmal, oder fragen Sie an der Rezeption.',
      mismatch: 'Dieser Ausweis passt nicht zur Buchung. Sagen Sie nochmal, um einen anderen zu scannen, oder von vorne.',
      portrait: 'Ich brauche auch Ihren vom Hotel signierten Ausweis. Sagen Sie Ausweis vom iPad, oder wählen Sie ihn auf dem Bildschirm.',
      enroll: 'Ihr Ausweis passt. Schauen Sie jetzt in die Kamera und drehen Sie den Kopf langsam zur Seite.',
      verify: 'Schauen Sie für eine kurze Gesichtsprüfung in die Kamera.',
      reception: 'Ich kann das hier nicht abschließen. Sagen Sie nochmal, oder fragen Sie an der Rezeption.',
      cancelled: 'In Ordnung, ich habe den Check-in abgebrochen. Was kann ich sonst für Sie tun?' },
  };
  // The guest's words at a step, in English, Italian, French and German (lower case, no accents).
  const VCI = {
    cancel: /\b(cancel|stop (the )?check.?in|never ?mind|forget it|annulla\w*|lascia (stare|perdere)|annuler|laisse tomber|abbrechen|vergiss es)\b/,
    over: /\b(start (over|again)|restart|from the (beginning|start)|ricominci\w*|da capo|dall'?inizio|recommenc\w*|depuis le debut|von vorne|neu (starten|anfangen))\b/,
    back: /\b(go back|back|previous|indietro|torn\w* indietro|retour|revenir|zuruck)\b/,
    no: /\b(no|nope|not me|not my|wrong|non|nein|nicht|falsch|pas moi|sbagliat\w*)\b/,
    yes: /\b(yes|yeah|yep|yup|that'?s me|that is me|it'?s me|correct|right|confirm\w*|sure|exactly|si|esatto|sono io|conferm\w*|giusto|certo|oui|c'?est moi|c'?est (ca|bien ca|exact)|exact\w*|d'?accord|ja|genau|das bin ich|richtig|stimmt|bestatig\w*)\b/,
    take: /\b(take (it|the (picture|photo))|ready|go ahead|capture|now|snap|scatta\w*|pronto|fatto|vai|vas-?y|prends?|pret|c'?est bon|allez|jetzt|los|fertig|nimm|aufnehmen)\b/,
    retry: /\b(try again|again|retry|riprov\w*|di nuovo|reessa\w*|encore|nochmal|noch einmal|erneut)\b/,
    staged: /\b(ipad|this device)\b/,
    start: /\b(start|begin|ready|go|ok(ay)?|pronto|inizia\w*|vas-?y|pret|commenc\w*|los|bereit|starte\w*)\b/,
  };
  const vciNorm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ß/g, 'ss').replace(/[’‘]/g, "'");
  // Spoken numbers to digits: "two zero four eight", "twenty forty-eight", "duemila quarantotto",
  // "deux mille quarante-huit", "zweitausendachtundvierzig", or the digits the transcriber wrote.
  const NUM = (() => {
    const m = {};
    const add = (v, ...ws) => ws.forEach((w) => { m[w] = v; });
    add(0, 'zero', 'oh', 'null', 'nul'); add(1, 'one', 'uno', 'un', 'una', 'une', 'eins', 'ein', 'eine'); add(2, 'two', 'due', 'deux', 'zwei', 'zwo');
    add(3, 'three', 'tre', 'trois', 'drei'); add(4, 'four', 'quattro', 'quatre', 'vier'); add(5, 'five', 'cinque', 'cinq', 'funf');
    add(6, 'six', 'sei', 'sechs'); add(7, 'seven', 'sette', 'sept', 'sieben'); add(8, 'eight', 'otto', 'huit', 'acht'); add(9, 'nine', 'nove', 'neuf', 'neun');
    add(10, 'ten', 'dieci', 'dix', 'zehn'); add(11, 'eleven', 'undici', 'onze', 'elf'); add(12, 'twelve', 'dodici', 'douze', 'zwolf');
    add(13, 'thirteen', 'tredici', 'treize', 'dreizehn'); add(14, 'fourteen', 'quattordici', 'quatorze', 'vierzehn'); add(15, 'fifteen', 'quindici', 'quinze', 'funfzehn');
    add(16, 'sixteen', 'sedici', 'seize', 'sechzehn'); add(17, 'seventeen', 'diciassette', 'siebzehn'); add(18, 'eighteen', 'diciotto', 'achtzehn'); add(19, 'nineteen', 'diciannove', 'neunzehn');
    add(20, 'twenty', 'venti', 'vent', 'vingt', 'zwanzig'); add(30, 'thirty', 'trenta', 'trent', 'trente', 'dreissig');
    add(40, 'forty', 'fourty', 'quaranta', 'quarant', 'quarante', 'vierzig'); add(50, 'fifty', 'cinquanta', 'cinquant', 'cinquante', 'funfzig');
    add(60, 'sixty', 'sessanta', 'sessant', 'soixante', 'sechzig'); add(70, 'seventy', 'settanta', 'settant', 'siebzig');
    add(80, 'eighty', 'ottanta', 'ottant', 'quatrevingt', 'quatrevingts', 'achtzig'); add(90, 'ninety', 'novanta', 'novant', 'neunzig');
    add(100, 'hundred', 'cento', 'cent', 'hundert'); add(1000, 'thousand', 'mille', 'mila', 'tausend');
    add(-1, 'und', 'and', 'e', 'et');
    return m;
  })();
  const NUM_KEYS = Object.keys(NUM).sort((a, b) => b.length - a.length);
  function numberTokens(word) { // a word that is all number morphemes, longest first; else null
    const out = [];
    let i = 0;
    while (i < word.length) {
      const k = NUM_KEYS.find((w) => word.startsWith(w, i) && (NUM[w] !== -1 || out.length));
      if (!k) return null;
      out.push(NUM[k]);
      i += k.length;
    }
    return out;
  }
  function runDigits(vals) {
    // German "acht und vierzig": a unit, "und", then tens is one number.
    const v = [];
    for (let i = 0; i < vals.length; i++) {
      if (vals[i] === -1 && v.length && v[v.length - 1] < 10 && vals[i + 1] >= 20 && vals[i + 1] < 100) { v.push(v.pop() + vals[++i]); continue; }
      if (vals[i] !== -1) v.push(vals[i]);
    }
    if (v.some((x) => x >= 100)) { // "two thousand forty eight": arithmetic
      let total = 0, cur = 0;
      for (const x of v) { if (x === 1000) { total += (cur || 1) * 1000; cur = 0; } else if (x === 100) cur = (cur || 1) * 100; else cur += x; }
      return String(total + cur);
    }
    // "twenty forty eight" or "two zero four eight": chunks, written one after the other.
    const chunks = [];
    for (const x of v) {
      const last = chunks[chunks.length - 1];
      if (last !== undefined && last >= 20 && last % 10 === 0 && x < 10) chunks[chunks.length - 1] = last + x;
      else chunks.push(x);
    }
    return chunks.join('');
  }
  function spokenDigits(text) {
    let s = vciNorm(text).replace(/quatre[\s-]+vingts?/g, 'quatrevingt').replace(/(\d)\s+(?=\d)/g, '$1');
    let digits = '', run = [];
    const flush = () => { if (run.length) digits += runDigits(run); run = []; };
    for (const w of s.split(/[^a-z0-9']+/).filter(Boolean)) {
      if (/^\d+$/.test(w)) { flush(); digits += w; continue; }
      const toks = w.length > 1 || w === 'e' ? numberTokens(w.replace(/'/g, '')) : null;
      if (toks && !(toks.length === 1 && toks[0] === -1 && !run.length)) run.push(...toks);
      else { const d = w.match(/\d+/g); flush(); if (d) digits += d.join(''); }
    }
    flush();
    return digits;
  }
  // The booking the guest said: its digits, or the guest's name, matched against this device's bookings.
  function spokenBooking(text) {
    const books = vci.bookings || [];
    const said = spokenDigits(text);
    const digitsOf = (ref) => String(ref).replace(/\D/g, '');
    if (said.length >= 3) {
      const exact = books.filter((b) => digitsOf(b.reference) === said);
      const within = books.filter((b) => digitsOf(b.reference).length >= 3 && said.includes(digitsOf(b.reference)));
      if (exact.length === 1) return exact[0].reference;
      if (within.length === 1) return within[0].reference;
      return 'ML-' + said.slice(-4);
    }
    const t = ' ' + vciNorm(text).replace(/[^a-z' -]/g, ' ').replace(/\s+/g, ' ') + ' ';
    const byName = books.filter((b) => {
      const n = vciNorm(b.guestName || '').trim();
      const last = n.split(/\s+/).pop();
      return n && (t.includes(' ' + n + ' ') || (last.length >= 3 && t.includes(' ' + last + ' ')));
    });
    return byName.length === 1 ? byName[0].reference : '';
  }

  /* Step 1, decided by the decision model: it labels the guest's words, given the step and the directory (names and
     codes), as a closed result {kind: code|name|spelled|side|unclear, value}. The code below looks it up: exact code or
     name first, then the nearest code, name or part of a name (speech recognition variants, spelled letters). */
  async function checkinLabel(text) {
    const bookings = (vci.bookings || []).map((b) => ({ reference: b.reference, guestName: b.guestName }));
    if (N.backend === 'dev' || viaNative()) {
      try { const r = await serverPost('/api/dev/checkin/reference', { text, bookings }, 8000); if (r && r.kind) return r; }
      catch (e) { vtrace('checkin.label', { error: String(e && e.message || e).slice(0, 120) }); }
    }
    // No server to label it: the page's own reading (digits, or a directory name in the words).
    const ref = spokenBooking(text);
    return ref ? { kind: 'code', value: ref, by: 'rules' } : { kind: 'side', value: '', by: 'rules' };
  }
  function editDistance(a, b) {
    const d = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      let prev = d[0]; d[0] = i;
      for (let j = 1; j <= b.length; j++) { const t = d[j]; d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = t; }
    }
    return d[b.length];
  }
  /** The booking a label names: { ref, exact } or null. */
  function resolveBooking(label) {
    const books = vci.bookings || [];
    const key = (s) => vciNorm(s).replace(/[^a-z0-9]/g, '');
    const raw = String(label.value || '');
    const v = key(raw), dig = spokenDigits(raw);
    if (!v) return null;
    const one = (list) => (list.length === 1 ? list[0] : null);
    let b = one(books.filter((x) => key(x.reference) === v));
    if (b) return { ref: b.reference, exact: true };
    b = one(books.filter((x) => { const n = vciNorm(x.guestName || ''); return key(n) === v || n.split(/\s+/).some((p) => p.length >= 3 && key(p) === v); }));
    if (b) return { ref: b.reference, exact: true };
    if (dig.length >= 3) {
      b = one(books.filter((x) => { const d = key(x.reference).replace(/\D/g, ''); return d.length >= 3 && (d === dig || dig.endsWith(d)); }));
      if (b) return { ref: b.reference, exact: true };
    }
    // Nearest code, full name or part of a name: one edit per four letters (at least one), and only one booking that close.
    let best = null, bestD = Infinity, tie = false;
    for (const x of books) {
      const n = vciNorm(x.guestName || '');
      const forms = [key(x.reference), key(n), ...n.split(/\s+/).map(key).filter((p) => p.length >= 3)];
      const d = Math.min(...forms.filter(Boolean).map((f) => { const e = editDistance(v, f); return e <= Math.max(1, Math.floor(f.length / 4)) ? e : Infinity; }));
      if (d < bestD) { best = x; bestD = d; tie = false; } else if (d === bestD && d !== Infinity) tie = true;
    }
    return best && bestD !== Infinity && !tie ? { ref: best.reference, exact: false } : null;
  }

  function enterVoiceCheckIn(p) {
    const c = S.chat;
    // The server already chose check-in by rule and spoke its first line: the page must follow, whatever screen it
    // is on (3D lobby, concierge) and even when the kiosk greeted a recognised face. Bailing out here sent the
    // guest's booking words to the cloud chat instead of the page's check-in rules.
    if (vci) return;
    if (!c) { vtrace('checkin.skip', { reason: 'no chat', screen: S.screen }); return; }
    // The server already said the first step's line (fixed copy): the page takes it from there.
    vci = { lang: VCI_COPY[p.lang] ? p.lang : 'en', key: '', said: 'reference', auto: {}, bookings: [], chain: Promise.resolve() };
    vci.prompts = [VCI_COPY[vci.lang].reference, 'Certo, facciamo il check-in. Qual è il suo codice di prenotazione? Per esempio M L 2 0 4 8. Può anche dirmi il suo nome.'];
    vci.booksReady = call('operator.demoGuests').then((l) => { if (vci) vci.bookings = l || []; }).catch(() => {});
    c.map = null;
    S.reference = ''; S.enterReference = true; S.stayConfirmed = null; S.note = '';
    S.screen = 'gate';
    vtrace('checkin.enter', { lang: vci.lang, by: p.by || 'rules' });
    ciSet(vci.lang);
    call('arrival.startOver').catch(() => {});
    render();
    // The guest already gave a name or a code (the page missed the start): that turn is the booking step's.
    if (p.text) { const mine = vci; setTimeout(() => { if (vci === mine && S.screen === 'gate') { checkInTurn(String(p.text), true); } }, 400); }
  }
  function vciCopy(key) {
    const copy = VCI_COPY[vci.lang] || VCI_COPY.en;
    if (key === 'stay') return S.arrival.reservation ? copy.stay(S.arrival.reservation) : '';
    if (key === 'reference') return vci.started ? copy.again : copy.reference;
    if (key === 'verify' || key === 'enroll') return S.gate?.enrolled ? copy.verify : copy.enroll;
    if (key === 'missName') return copy.missName.replace('{name}', vci.missName || '');
    return copy[key] || '';
  }
  // One prompt at a time, in the chat voice (so the guest can talk over it); a prompt for a step the guest has
  // already left is dropped.
  function vciSay(key, force = false) {
    if (!vci) return;
    const sayKey = key === 'stay' ? 'stay:' + (S.arrival.reservation?.reference || '') : key;
    if (!force && vci.said === sayKey) return;
    // A re-ask at the booking step (not found, unclear) already asked for the code: not the step's prompt again on top.
    if (!force && key === 'reference' && ['notFound', 'notFound2', 'missName', 'unclear'].includes(vci.said)) return;
    const text = vciCopy(key);
    if (!text) return;
    vci.said = sayKey;
    const c = S.chat, mine = vci;
    if (key === 'notFound' || key === 'notFound2' || key === 'missName') vci.heardPrompt = text;
    vci.prompts = [text, ...(vci.prompts || [])].slice(0, 3);
    c.lines.push({ ...line(false, text), local: true });
    // Recorded with its step: fixed copy, or the booking's name, room and nights (never anything read from the ID).
    if (vci.flushTurn) vci.flushTurn();
    recordPage({ kind: 'checkin', reply: text, step: key });
    vtrace('checkin.say', { key, step: VCI_STEP[key] || 0, text });
    mine.chain = mine.chain.then(async () => {
      for (let i = 0; i < 40 && c.audio && !c.playback; i++) await sleep(150);
      if (vci !== mine || S.chat !== c || (mine.key !== key && !force)) return;
      mine.playing = key;
      await play(text);
      if (mine.playing === key) mine.playing = '';
    });
  }
  function vciRender() {
    const g = S.gate || {};
    let key = g.busy ? 'scanning' : tablet.content.querySelector('[data-guide-key]')?.dataset.guideKey || '';
    // arrival.confirm clears the booking a moment before the gate takes the guest: not a new booking step.
    if (key === 'reference' && vci.auto.confirm && !S.arrivalPending) key = vci.key === 'idChecked' ? 'idChecked' : key;
    if (key === 'reference' && S.arrivalPending?.method === 'arrival.confirm') key = 'idChecked';
    if (key !== vci.key) {
      vci.key = key;
      if (key === 'reference' && vci.said !== 'reference') vci.started = true;
      // The ID was read before "hold your ID up to the camera" finished: that line is stale, cut it so the
      // face prompt is not queued behind it (the live test heard it after the ID had passed).
      if (vci.playing === 'identify' && (key === 'idChecked' || key === 'enroll' || key === 'verify') && S.chat?.playback) {
        vci.playing = '';
        S.chat.playback = null; S.chat.audio = false;
        call('voice.start').catch(() => {}); // stops the reply, keeps the open microphone
      }
      if (VCI_STEP[key] !== VCI_STEP[vci.key0]) vci.heard = null; // a new step starts with a clean "heard" line
      vci.key0 = key;
      const step = VCI_STEP[key] || 0;
      vtrace('checkin.step', { step, key, name: VCI_STEP_NAMES[step - 1] || '' });
    }
    if (key === 'reference' && vci.said === 'reference') vci.started = true;
    const ref = S.arrival.reservation?.reference || g.checkedInGuest?.bookingReference || '';
    const free = !S.arrivalPending && !S.devSheet;
    // The face prompt is said once, as the check starts; the welcome screen between a match and the stay is silent.
    // A finished enrolment can land on 'verify' (the face is now on file, the stay opens on a match): that is one more
    // automatic scan, so the guest never has to tap Begin.
    const faceKey = key + ':' + ref;
    const faceDone = (key === 'enroll' || key === 'verify') && vci.auto.face === faceKey;
    // The steps that need no words: the camera opens, a checked ID goes on to the face, the face check starts.
    // The prompt says "hold your ID up to the camera", so a voice check-in always opens the ID camera: on the iPad a
    // demo stay's saved ID would pass with no card shown and the ID step would flash by.
    const idAct = N.backend === 'native' && S.arrival.demoGuest ? 'scanIDCard' : 'scanID';
    if (key === 'identify' && free && vci.auto.id !== ref) { vci.auto.id = ref; setTimeout(() => vci && act(idAct), 0); }
    // The verdict stays on screen long enough to read before the face check starts.
    if (key === 'idChecked' && free && vci.auto.confirm !== ref) { vci.auto.confirm = ref; setTimeout(() => vci && vci.key === 'idChecked' && !S.arrivalPending && act('confirm'), 2500); }
    if ((key === 'enroll' || key === 'verify') && free && vci.auto.face !== faceKey) { vci.auto.face = faceKey; setTimeout(() => vci && act('faceBegin'), 0); }
    if (!S.arrivalPending && key !== 'scanning' && key !== 'reading' && key !== 'idChecked' && !faceDone) vciSay(key);
  }
  function vciCloseCamera() {
    if (document.querySelector('.scan-camera')) window.dispatchEvent(new CustomEvent('bellbot-dev', { detail: { name: 'pick', el: { dataset: { key: '' } } } }));
  }
  function vciStartOver() {
    vciCloseCamera();
    vci.auto = {};
    vci.said = '';
    S.stayConfirmed = null; S.reference = ''; S.note = '';
    if (S.gate?.busy) call('face.cancel').catch(() => {});
    if (S.gate?.checkedInGuest) return act('newArrival');
    if (vci.key === 'reference') vciSay('reference', true);
    return act('startOver');
  }
  function leaveCheckIn() {
    const c = S.chat;
    vciCloseCamera();
    if (S.gate?.busy) call('face.cancel').catch(() => {});
    const copy = (VCI_COPY[vci.lang] || VCI_COPY.en).cancelled;
    vtrace('checkin.leave', { step: VCI_STEP[vci.key] || 0 });
    ciSet('');
    if (vci.flushTurn) vci.flushTurn();
    vci = null;
    S.stayConfirmed = null; S.reference = ''; S.note = '';
    call(S.gate?.checkedInGuest ? 'gate.startNewArrival' : 'arrival.startOver').catch(() => {});
    S.screen = 'concierge';
    c.lines.push({ ...line(false, copy), local: true });
    recordPage({ kind: 'checkin', reply: copy, step: 'cancelled' });
    render();
    play(copy);
  }
  async function checkInTurn(text0, spoken) {
    const c = S.chat, key = vci.key, step = VCI_STEP[key] || 0;
    const L = vciHeardCopy();
    const text = spoken ? vciDropEcho(text0) || text0 : text0;
    if (text !== text0) vtrace('checkin.echo', { dropped: text0.slice(0, text0.length - text.length).trim(), kept: text });
    const t = vciNorm(text);
    if (step === 1 && vci.booksReady) await vci.booksReady;
    const guestLine = { ...line(true, text), spoken, local: true };
    c.lines.push(guestLine);
    let action = '';
    const said = vci.said;
    // The guest's words are kept for the booking steps only; at the ID and face steps only the action is (words
    // there could carry ID data, which is never stored). Recorded before the step's reply, so the order holds.
    let recorded = false;
    const record = () => { if (recorded) return; recorded = true; if (vci && vci.flushTurn === record) vci.flushTurn = null; recordPage({ kind: 'checkin', said: step <= 2 ? text : '', step: key, value: action || 'side' }); };
    vci.flushTurn = record; // a prompt this turn causes is recorded after it (vciSay, leaveCheckIn flush it first)
    let by = 'rules';
    if (VCI.cancel.test(t)) { action = 'cancel'; record(); leaveCheckIn(); }
    else if (VCI.over.test(t)) { action = 'startOver'; vciStartOver(); }
    else if (VCI.back.test(t)) {
      action = 'back';
      if (step <= 1) leaveCheckIn();
      else if (step === 3) { vciCloseCamera(); vci.auto = {}; vci.said = ''; S.stayConfirmed = null; act('rescan'); }
      else vciStartOver();
    } else if (step === 1) {
      const miss = (first = 'notFound') => { vci.misses = (vci.misses || 0) + 1; vciSay(vci.misses >= 2 ? 'notFound2' : first, true); };
      const label = await checkinLabel(text);
      if (!vci) return;
      by = label.by || 'model';
      let hit = label.kind === 'side' || label.kind === 'unclear' ? null : resolveBooking(label);
      // A code with digits this page does not list (the iPad's bundled stays): the device's own lookup decides.
      const dig = label.kind === 'name' ? '' : spokenDigits(String(label.value || ''));
      if (!hit && dig.length >= 3) hit = { ref: 'ML-' + dig.slice(-4), exact: false };
      vtrace('checkin.label', { kind: label.kind, by, found: !!hit, exact: !!(hit && hit.exact) });
      if (hit) {
        // Not an exact match: the next step reads the booking's name back and the guest confirms it (yes / no).
        const reference = hit.ref;
        action = hit.exact ? 'lookup' : 'lookupNear';
        S.reference = reference;
        record();
        vci.heard = { text, result: L.lookingUp(reference), ok: true };
        await runArrival('arrival.lookup', { reference });
        if (vci && S.note) { S.note = ''; action = 'notFound'; vci.heard = { text, result: L.notFound(reference) }; miss(); }
        else if (vci) vci.heard = { text, result: L.found(reference), ok: true };
      } else if (label.kind === 'unclear') { action = 'unclear'; vci.heard = { text, result: L.ignored }; vciSay('unclear', true); }
      else if (label.kind !== 'side') {
        const said = String(label.value || '').trim();
        action = 'notFound';
        vci.missName = said.length < 2 || said.length > 24 ? '' : label.kind === 'name' ? said.charAt(0).toUpperCase() + said.slice(1).toLowerCase() : said.toUpperCase();
        vci.heard = { text, result: L.noBooking(said) };
        miss(vci.missName ? 'missName' : 'notFound');
      }
    } else if (step === 2) {
      if (VCI.no.test(t)) { action = 'notMyStay'; vciStartOver(); }
      else if (VCI.yes.test(t)) { action = 'confirmStay'; vci.heard = { text, result: L.confirmed, ok: true }; act('confirmStay'); }
      else if (t.split(/\s+/).length <= 4) { action = 'notSure'; vciSay('notSure', true); }
    } else if (key === 'identify') {
      if (VCI.take.test(t) || VCI.retry.test(t)) {
        action = 'capture';
        const shutter = document.querySelector('.scan-shutter');
        if (shutter) window.dispatchEvent(new CustomEvent('bellbot-dev', { detail: { name: 'pick', el: shutter } }));
        else act('scanID');
      }
    } else if (key === 'mismatch' || key === 'unavailable') {
      if (VCI.retry.test(t) || VCI.take.test(t)) { action = 'retry'; vci.said = ''; act(key === 'mismatch' ? 'scanID' : 'rescan'); }
    } else if (key === 'portrait') {
      if (VCI.staged.test(t) && S.arrival.stagedIDAvailable) { action = 'stagedID'; act('stagedID'); }
      else if (S.arrival.demoGuest && (VCI.take.test(t) || VCI.retry.test(t))) { action = 'scanID'; act('scanID'); }
    } else if (key === 'reception') {
      if (VCI.retry.test(t) && S.gate?.deskRequired && S.gate?.checkedInGuest) { action = 'faceRetry'; vci.auto.face = ''; act('faceRetry'); }
    } else if (key === 'enroll' || key === 'verify') {
      if (VCI.start.test(t) || VCI.retry.test(t)) { action = 'faceBegin'; act('faceBegin'); }
    }
    // Anything else at a step is not for the check-in (side talk, a remark): kept on record, not answered.
    if (!action) { guestLine.aside = true; if (vci) vci.heard = { text, result: L.ignored, aside: true }; }
    record();
    vtrace('checkin.turn', { step, key, action: action || 'side', by });
    render();
    // Nothing to say back: the microphone goes on listening.
    if (vci && vci.said === said && !c.playback) setTimeout(() => { if (vci && S.chat === c && c.voice.state === 'idle' && !c.audio) call('voice.start').catch(() => {}); }, 50);
  }

  function startCheckIn(reference) {
    endSession(false);
    S.screen = 'gate';
    render();
    if (reference) return runArrival('arrival.lookup', { reference }); // a visitor starts at the booking code
  }

  /* ------------------------------------------------------------ guest registration (one form, one call)
     The quick Add guest button and Operator setup show the same form and register through registerGuest():
     operator.addDemoGuest, which in a browser is the dev backend and on the iPad is js/demo-guests.js, which
     also tells the native app about the new stay (demo.addGuest). */
  const guestForms = {}; // form id → { msg, name, reference, busy }
  function guestFormHTML(id) {
    const f = guestForms[id] || (guestForms[id] = { msg: '' });
    const input = (k, ph, max) => `<input class="text-input" id="${id}${k}" placeholder="${ph}" maxlength="${max}" value="${esc(f[k.toLowerCase()] || '')}" autocomplete="off" spellcheck="false" ${f.busy ? 'disabled' : ''}>`;
    return `<div class="guest-form" data-guest-form="${id}">${input('Name', 'Name', 60)}${input('Reference', 'Booking code (any, e.g. 7)', 16)}
      <button class="dev-badge guest-form-add" data-register="${id}" ${f.busy ? 'disabled' : ''}>Add guest</button>
      ${f.msg ? `<p class="guest-form-msg" role="status">${esc(f.msg)}</p>` : ''}</div>`;
  }
  const guestFormRedraw = { quick: () => { devBar.dataset.html = ''; devButtons(); }, setup: () => render() };
  async function registerGuest(id) {
    const root = document.querySelector(`[data-guest-form="${id}"]`);
    const f = guestForms[id] || (guestForms[id] = {});
    f.name = root?.querySelector(`#${id}Name`)?.value || '';
    f.reference = root?.querySelector(`#${id}Reference`)?.value || '';
    f.busy = true; f.msg = ''; guestFormRedraw[id]?.();
    try {
      const r = await call('operator.addDemoGuest', { name: f.name, reference: f.reference, nights: 2 });
      Object.assign(f, { msg: `Added ${f.name.trim()}: check in with code ${r.reference}.`, name: '', reference: '' });
      if (S.setup) loadSetup();
    } catch (e) { f.msg = errorText(e); }
    f.busy = false;
    guestFormRedraw[id]?.();
  }
  document.addEventListener('click', (e) => { const b = e.target.closest('button[data-register]'); if (b && !b.disabled) { e.preventDefault(); registerGuest(b.dataset.register); } });
  // typed values survive a re-render of the page around the form
  document.addEventListener('input', (e) => { const f = e.target.closest('[data-guest-form]'); if (!f) return; const g = guestForms[f.dataset.guestForm] || (guestForms[f.dataset.guestForm] = {}); g[e.target.id.endsWith('Name') ? 'name' : 'reference'] = e.target.value; });
  document.addEventListener('keydown', (e) => { const f = e.key === 'Enter' && e.target.closest('[data-guest-form]'); if (f) { e.preventDefault(); registerGuest(f.dataset.guestForm); } });

  /* Yellow developer shortcuts in the bottom-right corner, not part of the guest UI: in a browser Add guest and
     Operator setup; on the iPad Add guest (Operator setup is in the check-in options there). */
  let devBar = null, quickGuest = false;
  function devButtons() {
    if (!devBar) {
      devBar = document.createElement('div');
      devBar.className = 'dev-bar';
      devBar.addEventListener('click', (e) => {
        const b = e.target.closest('button[data-dev]');
        if (!b) return;
        if (b.dataset.dev === 'setup') act('openSetup');
        if (b.dataset.dev === 'guest') { quickGuest = !quickGuest; devButtons(); devBar.querySelector('#quickName')?.focus(); }
      });
      document.body.appendChild(devBar);
    }
    // One quick way to register a guest for the demo: a name and any booking code.
    const form = quickGuest ? `<div class="quick-guest dev-sheet" role="dialog" aria-label="Add a guest">${guestFormHTML('quick')}</div>` : '';
    const html = form + '<button class="dev-badge" data-dev="guest" id="addGuestButton">Add guest</button>'
      + (S.session || N.backend !== 'dev' ? '' : '<button class="dev-badge" data-dev="setup" id="operatorSetup">Operator setup</button>');
    if (devBar.dataset.html !== html) { devBar.innerHTML = html; devBar.dataset.html = html; }
  }

  /* ------------------------------------------------------------ concierge chat: WayfinderChatView */
  function mood() {
    const c = S.chat;
    if (!c) return 'ready';
    if (tour) return 'speaking';
    switch (c.voice.state) {
      case 'recording': return 'listening';
      case 'speaking': return 'speaking';
      case 'transcribing': case 'preparingSpeech': return 'thinking';
      default: return c.working ? 'thinking' : 'ready';
    }
  }
  function voiceStatus() {
    const c = S.chat;
    return { recording: 'Listening', standby: 'Standing by', recorded: 'Recording ready', transcribing: 'Transcribing', preparingSpeech: 'Preparing voice', speaking: 'Speaking' }[c.voice.state]
      || (c.working ? 'Thinking' : 'Ready to help');
  }
  // Standby counts as free: the guest may type and send while the microphone waits for them.
  const canSubmit = () => !S.chat.working && ['idle', 'standby'].includes(S.chat.voice.state) && !S.chat.audio && !tour;
  const isPlayback = () => ['preparingSpeech', 'speaking'].includes(S.chat.voice.state);

  function selectedModel() {
    const m = S.models;
    if (!m) return null;
    return m.models.find((x) => x.id === m.selected) || m.models[0];
  }
  // The capsule already names the model; this only says how far the default download got.
  function modelProgressText() {
    const row = (S.downloads.models || []).find((m) => m.state !== 'ready') || null;
    if (!row) return '';
    const percent = Math.round(((row.done || 0) / Math.max(row.total || 1, 1)) * 100);
    if (row.state === 'downloading') return `${percent}%`;
    return row.state === 'verifying' || row.state === 'waiting' ? '…' : '';
  }
  function modelProgressBadge() {
    const text = modelProgressText();
    return `<span class="model-progress" data-model-progress title="Preparing the default model">${esc(text)}</span>`;
  }
  function modelControl(compact) {
    const m = selectedModel();
    if (!m) return '';
    const label = m.cloud ? m.label : m.short;
    return `<button class="capsule model-capsule ${compact ? 'icon-capsule' : ''}" data-act="modelMenu" aria-label="Model, ${esc(m.cloud ? m.label : m.name)}">${icon(m.cloud ? 'cloud' : 'cpu')}${compact ? '' : esc(label)}${modelProgressBadge()}</button>`;
  }

  const ACTION_ICON = { cloudMaps: 'cloud', checkin: 'key-round', keyFaceCheck: 'scan-face', indoor: 'footprints', map: 'map', nearby: 'map-pin', navigate: 'signpost', ride: 'car', stay: 'bed-double' };
  function buttonTitle(a) {
    return { cloudMaps: 'Send to cloud', checkin: 'Check in', keyFaceCheck: 'Quick face check', indoor: 'Show the way', map: 'Open map', nearby: 'See nearby places', navigate: 'View directions', ride: 'Review ride', stay: 'View stay' }[a.kind] || 'Reply';
  }

  function chatUI(w, h) {
    const c = S.chat;
    const compact = w < 760;
    const portrait = h > w, short = h < 530;
    const last = c.lines[c.lines.length - 1];
    const reply = last && !last.guest && last.id !== c.dismissedReply ? last : null;
    const showSuggestions = (!reply || ['map', 'nearby', 'navigate'].includes(reply.action?.kind)) && !c.notice && canSubmit();
    const brand = `<div class="stage-brand"><span class="bell-badge">${icon('bell')}</span>
      <div><div class="brand-name">BellBot</div>${isVisitor() ? '<div class="brand-sub" id="visitorTag">Visitor</div>' : compact ? '' : `<div class="brand-sub">${G.hotelName} · Basel</div>`}</div></div>`;
    const header = `<div class="stage-header">${brand}<div class="status-area" role="status" aria-live="polite">${keyStatus()}</div>${modelControl(compact)}
      <button class="capsule icon-capsule" data-act="guestMenu" aria-label="Guest services">${icon('ellipsis')}</button></div>`;

    let top = '';
    if (c.notice) {
      top = `<div class="notice capsule"><p>${esc(c.notice)}</p><button data-act="dismissNotice" aria-label="Dismiss notice">${icon('x')}</button></div>`;
    } else if (reply && !tour) {
      top = `<div class="reply-bar"><button class="reply-text" data-act="history">${esc(reply.text)}</button>
        <div class="reply-actions">
          ${reply.action ? `<button class="tbtn primary" data-act="openReplyAction" id="guestReplyAction">${icon(ACTION_ICON[reply.action.kind] || 'arrow-up-right')}<span>${esc(buttonTitle(reply.action))}</span></button>` : ''}
          ${isPlayback() ? '' : `<button class="tbtn glass round" data-act="readReply" aria-label="Read aloud" id="guestReadAloud" ${canSubmit() ? '' : 'disabled'}>${icon('volume-2')}</button>`}
          <button class="tbtn glass round" data-act="dismissReply" aria-label="Dismiss reply">${icon('x')}</button>
        </div></div>${placeCards(reply)}`;
    }
    const suggestion = (title, ic, id, kind, value) => `<button class="suggestion capsule" data-act="suggest" data-text="${esc(title)}" data-kind="${kind}" data-value="${esc(value)}" id="${id}">
      <span class="lead">${icon(ic)}</span>${esc(title)}${icon('arrow-up-right', 'trail')}</button>`;
    const suggestions = showSuggestions ? `<div class="suggestions">${suggestion('Directions to Basel SBB', 'tram-front', 'guestStation', 'navigate', 'Basel SBB')}${suggestion('About the hotel', 'circle-play', 'guestHotel', 'hotelTour', '')}<span class="spacer"></span>${suggestion('Find a nearby café', 'coffee', 'guestCafe', 'nearby', 'café')}</div>` : '';

    const st = c.voice.state;
    // There is no Talk button: the screen always listens, and standby is where it rests. What is left
    // is the control a live turn needs — stop the playback, cancel the transcription, discard a clip.
    // iPad: Parakeet is the only speech-to-text, so voice input waits for its download (typing works).
    // The browser dev backend sends no speechRecognition, so its microphone is never held back here.
    const sr = c.voice.speechRecognition;
    const micOff = !c.voice.useHotelSpeech && !!sr && sr.state !== 'ready' && ['idle', 'standby'].includes(st) && !c.working;
    const symbol = st === 'recorded' ? 'audio-waveform' : 'square';
    const vtitle = { preparingSpeech: 'Stop playback', speaking: 'Stop playback', recorded: 'Transcribe recording', transcribing: 'Cancel transcription' }[st];
    const round = portrait && !compact;
    const voiceBtn = vtitle ? round
      ? `<button class="voice-btn round" data-act="voice" id="guestVoice"><span class="disc">${icon(symbol, symbol === 'square' ? 'fill' : '')}</span><span class="headline">${vtitle}</span></button>`
      : `<button class="voice-btn" data-act="voice" id="guestVoice">${icon(symbol, symbol === 'square' ? 'fill' : '')}${vtitle}</button>` : '';
    const stateLine = `<div class="voice-state" id="guestState" aria-label="${esc(voiceStatus())}"><i class="${st === 'recording' ? 'rec' : ''}"></i>${esc(micOff ? speechWaitText(sr) : st === 'idle' && !c.working ? (readyKnown() && !readyNow() ? 'Getting ready' : c.voice.useHotelSpeech ? 'Hotel speech service' : 'On-device voice') : voiceStatus())}</div>`;
    const guestTurn = last?.guest ? last : c.lines[c.lines.length - 2];
    const capturing = st === 'recording' || st === 'recorded' || st === 'transcribing';
    const caption = capturing ? c.partial : (guestTurn?.spoken ? guestTurn.text : '');
    const live = caption ? `<div class="live-caption" aria-live="polite">${esc(caption)}</div>` : '';
    // Nothing is transcribed while the turn stands by, so the guest is told the microphone is still
    // theirs rather than being asked to say it again (the iPad draws the same line).
    // Until every gate is done (speech models, voice, model, microphone) the page shows the ready bar,
    // never the listening line: the old line was on screen at 0 s and the first turn was "It loaded.".
    const hint = readyKnown() && !readyNow()
      ? readyBar()
      : st === 'standby'
      ? `<div class="voice-hint caption" id="guestStandby" style="color:var(--muted);text-align:center;display:flex;gap:10px;align-items:center;justify-content:center">Listening — speak whenever you are ready.<button class="guide-link" data-act="stopListening" id="guestListenStop" aria-label="Stop listening">Stop</button></div>`
      : '';
    // Manual fallback when audio capture fails to start or gets stuck: one tap toggles listening.
    const micOn = st === 'recording' || st === 'standby';
    const listenToggle = micOff || vtitle || st === 'transcribing' ? ''
      : `<button class="guide-link" data-act="toggleListen" id="guestListenToggle" style="margin-top:8px;display:inline-flex;gap:6px;align-items:center" aria-pressed="${micOn}">${icon(micOn ? 'mic-off' : 'mic')}${micOn ? 'Stop listening' : 'Start listening'}</button>`;
    const voice = `<div class="voice">${live}${voiceBtn}${stateLine}${hint}${listenToggle}</div>`;
    let zone;
    if (round) zone = `<div class="voice-zone portrait">${showSuggestions ? `<div style="width:100%;padding-bottom:18px">${suggestions}</div>` : ''}${voice}</div>`;
    else if (!compact && !short) zone = `<div class="voice-zone">${suggestions}${voice}</div>`;
    else zone = `${showSuggestions ? `<div style="overflow-x:auto">${suggestions}</div>` : ''}<div class="voice-zone" style="min-height:0">${voice}</div>`;

    const recording = st === 'recording' || st === 'recorded';
    const bottom = `<div class="bottom-row">
      <span class="bottom-balance" aria-hidden="true"></span>
      <span class="grow"></span>${recording ? '<button data-act="cancel" aria-label="Discard recording">Discard</button>' : ''}<span class="grow"></span>
      <span class="bottom-balance" aria-hidden="true"></span></div>`;
    // BellBot's reply (or a notice) sits at the top, under the header, above the face; the mic stays at the bottom.
    return `<div class="chat-ui ${w < 600 ? 'narrow' : ''}">${header}${top ? `<div class="stage-top">${top}</div>` : ''}<div class="stage-spacer"></div>
      <div class="stage-controls ${short ? 'short' : ''}">${zone}${bottom}</div></div>`;
  }

  function respond(action) {
    const c = S.chat;
    const v = action.value || '';
    let text;
    if (isVisitor() && (action.kind === 'ride' || action.kind === 'stay')) {
      c.lines.push(line(false, CHECK_IN_FIRST[action.kind], { kind: 'checkin', value: '' }));
      return;
    }
    switch (action.kind) {
      case 'map': text = v ? `Open the map to look for ${v}.` : 'Open the map to explore the area.'; break;
      case 'nearby': text = `Search the map for ${v} nearby.`; break;
      case 'navigate': text = `View directions to ${v}.`; break;
      case 'ride': text = `Review your ride to ${v} and choose a pickup time.`; break;
      case 'stay': text = 'Open your stay details to review your reservation.'; break;
      case 'checkin': text = 'Shall we check you in?'; break;
      default:
        c.lines.push(line(false, v));
        return;
    }
    c.lines.push(line(false, text, action));
  }
  let lineSeq = 0;
  const line = (guest, text, action) => ({ id: ++lineSeq, guest, text, action: action || null });
  // A reply the page made itself goes to the conversation's record too (browser backend; the iPad's server records its own path).
  // The transcript is what the guest heard and saw: a reply the page made itself is recorded on the server. Check-in
  // records carry the step and fixed copy only. On the iPad it goes through server.post when the server is reachable.
  let recordChain = Promise.resolve();
  function recordPage(args) {
    if (N.backend === 'dev') { call('concierge.record', args).catch(() => {}); return; }
    if (!viaNative() || !mapsLive()) return;
    const { kind, said = '', reply = '', step = '', value = '' } = args || {};
    const body = { id: mintTurnId('p'), conversation: nativeConversation(), kind, said: String(said || ''), reply: String(reply || ''), step: String(step || ''), value: String(value || '') };
    recordChain = recordChain.then(() => serverPost('/api/dev/turn/page', body)).catch(() => {});
  }
  const newReplies = (c, from) => c.lines.slice(from).filter((l) => !l.guest && l.text).map((l) => l.text).join(' ');

  /* On the iPad no server sees the visitor's words first, so the page applies the server's check-in rule itself
     (src/server/src/agent/tiers.ts, CHECKIN_INTENT and checkinIntent; keep the two in step): "I'd like to check in"
     in English, Italian, French or German starts the voice check-in, and the words never reach a model. */
  const CHECKIN_INTENT = new RegExp([
  String.raw`\b(i'?d like to|i would like to|i want to|i wanna|i need to|can i|could i|may i|let'?s|let me|help me|i'?m here to|i am here to|want to|like to)\s+(\w+\s+){0,2}check[- ]?in\b`,
  String.raw`\bcheck (me|us) in\b`, String.raw`^\s*(check[- ]?in|start (the )?check[- ]?in)(,? please)?[.!]?\s*$`,
  // Short forms heard live: "I check in." (triaged as noise before #177's rule saw it), "checking in", "here for check-in".
  String.raw`^\s*(so,? |ok(ay)?,? |hi,? |hello,? )?(i|we) check[- ]?in\b`, String.raw`^\s*(i'?m |we'?re )?checking in\b`, String.raw`\b(here|came) (for|to) (the |a )?check[- ]?in\b`,
  String.raw`\b(vorrei|voglio|devo|posso|vorremmo|vogliamo|dobbiamo|possiamo)\s+(\w+\s+){0,2}(check[- ]?in|registrar(mi|ci))\b`, String.raw`\bfare il check[- ]?in\b`,
  String.raw`\b(je voudrais|je veux|je dois|je peux|nous voudrions|on voudrait|j'aimerais|puis-je)\s+(\w+\s+){0,2}(m'enregistrer|nous enregistrer|enregistrer|check[- ]?in)\b`, String.raw`\bm'enregistrer\b`, String.raw`\bfaire (le|mon) check[- ]?in\b`, String.raw`\b(faire|commencer) (l'|mon )?enregistrement\b`,
  String.raw`\beinchecken\b`, String.raw`\b(ich m[öo]chte|ich will|wir m[öo]chten|kann ich)\s+(\w+\s+){0,2}(check[- ]?in|anmelden)\b`,
].join('|'), 'i');
  const checkinIntent = (text) => CHECKIN_INTENT.test(text) && !/\b(what time|when|wann|quando|a che ora|quand|à quelle heure|until|bis)\b/i.test(text);
  const checkinLang = (text) => /\b(vorrei|voglio|devo|posso|vorremmo|vogliamo|dobbiamo|possiamo|fare il|registrar(mi|ci))\b/i.test(text) ? 'it'
    : /\b(je|nous|on|j'aimerais|puis-je|m'enregistrer|faire (le|mon))\b/i.test(text) ? 'fr'
    : /\b(einchecken|ich|wir|kann|m[öo]chte|anmelden)\b/i.test(text) ? 'de' : 'en';
  function nativeCheckIn(text, readAloud, spoken) {
    const c = S.chat, lang = checkinLang(text), first = (VCI_COPY[lang] || VCI_COPY.en).reference;
    c.lines.push({ ...line(true, text), spoken });
    c.lines.push(line(false, first));
    vtrace('checkin.intent', { lang, by: 'page rule (iPad)' });
    enterVoiceCheckIn({ lang, by: 'rules' });
    if (readAloud !== false && c.readVoiceReplies) play(first);
  }
  // The browser backend's backchannel rule (dev-backend.js BACKCHANNEL / FILLER), for the iPad: pure filler is never a
  // turn; a bare "yeah", "ok", "right" is listening only while BellBot is still talking.
  const BACKCHANNEL = /^\s*(m+h?m+|h+m+|uh[- ]?huh|mhm|yeah|yes|yep|yup|ja|oui|si|ok(ay)?|right|sure|i see|cool|great|nice|alright|all right|got it|aha|ah|oh|wow|really|good)[\s.!?,]*$/i;
  const FILLER = /^\s*(m+|mhm+|mm+[- ]hmm+|h+h*m*|uh[- ]?huh|ah+|aha)[\s.!?,…]*$/i;
  const localBackchannel = (text) => !vci && (FILLER.test(String(text || ''))
    || (!!S.chat && (S.chat.audio || !!S.chat.playback || S.chat.voice.state === 'speaking') && BACKCHANNEL.test(String(text || ''))));
  /* Navigation and maps questions go to a cloud model (Keera's Apertus 8B); the guest confirms once per session first. */
  const CLOUD_MAPS_MODEL = 'cloud:apertus-v1-5-8b';
  const CLOUD_MAPS_ASK = 'Maps and directions questions are sent to a cloud model. Is that okay?';
  const mapsIntent = (t) => /\b(directions?|walk(ing)?|route|navigat\w*|maps?|where is|where's|how (do|can) (i|we) get|get to|go(ing)? to|travel(l?ing)? to|trip to|drive to|train to|tram to|bus to|fly to|reach|take me|way to|how far|nearby|near (me|here|the hotel)|nearest|closest|around here|wie komme|wo ist|wo isch|in der n[aä]he|o[uù] est|comment (aller|me rendre)|pr[eè]s d'ici|dove|come (arrivo|si arriva)|vicino)\b/i.test(t);
  const cloudYes = (t) => /^\s*(yes|yeah|yep|ok(ay)?|sure|go ahead|fine|continue|ja|oui|s[iì]|d'accord|va bene)\b/i.test(t);
  const cloudNo = (t) => /^\s*(no|nope|nein|non|not now)\b/i.test(t);
  function confirmCloudMaps(ok, readAloud, spoken) {
    const c = S.chat, ask = c?.cloudAsk;
    if (!ask) return;
    c.cloudAsk = null;
    c.lines = c.lines.filter((l) => l !== ask.line && l !== ask.guestLine);
    if (!ok) { c.lines.push(line(false, 'Okay. I can still help with the hotel, a ride or your stay.')); render(); return; }
    S.cloudMapsOk = true;
    return submit(ask.text, readAloud ?? ask.readAloud, false, spoken ?? ask.spoken);
  }

  async function submit(text, readAloud, restoreDraft, spoken = false) {
    // Full duplex: "mhm", "yeah", "ok" heard while BellBot talks is listening, not a turn. No line, no
    // answer, no decision, no job steer; the reply carries on (the voice layer only ducked it).
    if (spoken && N.backend === 'dev' && await call('concierge.isBackchannel', { text }).catch(() => false)) return;
    if (spoken && N.backend !== 'dev' && localBackchannel(text)) return;
    chatActiveAt = Date.now();
    const c = S.chat;
    if (!canSubmit()) return;
    if (c.cloudAsk && (cloudYes(text) || cloudNo(text))) return confirmCloudMaps(cloudYes(text), readAloud, spoken);
    if (c.cloudAsk) { c.lines = c.lines.filter((l) => l !== c.cloudAsk.line); c.cloudAsk = null; }
    // At a check-in step the page's rules take the words: nothing goes to a model.
    if (vci && S.screen === 'gate') return checkInTurn(text, spoken);
    // A visitor on the iPad asking to check in: the page's rule starts the voice check-in (the browser's server does
    // this itself and sends concierge.checkin).
    if (N.backend !== 'dev' && isVisitor() && !vci && checkinIntent(text)) return nativeCheckIn(text, readAloud, spoken);
    // A turn sent out of standby ends it: the microphone must not stay open behind a typed line, and
    // the stop takes the nudge that would follow with it. A guest who speaks instead goes back to
    // recording first, which canSubmit then refuses, so their words still get a spoken turn.
    if (c.voice.state === 'standby') {
      c.voice.state = 'idle';
      c.partial = '';
      call('voice.stop').catch(() => {});
    }
    c.notice = '';
    c.showingEditor = false;
    c.working = true;
    // A side-talk line triaged as background is kept on screen but never sent again as context.
    const history = c.lines.filter((l) => !l.aside && !l.local).slice(-6).map((l) => ({ guest: l.guest, text: l.text }));
    const guestLine = { ...line(true, text), spoken };
    c.lines.push(guestLine);
    const token = ++c.token;
    render();
    const about = hotelTourIntent(text);
    if (about) {
      c.working = false;
      const from = c.lines.length;
      hotelTour(about);
      recordPage({ kind: 'tour', said: text, reply: newReplies(c, from), value: about });
      return;
    }
    // Only on the iPad's own router (no decision tier there): the server's decision model labels key turns otherwise.
    const lost = N.backend === 'dev' ? null : lostKeyIntent(text);
    if (lost) {
      c.working = false;
      const from = c.lines.length;
      const done = lostKey(lost, readAloud, text);
      const reply = newReplies(c, from);
      if (reply) recordPage({ kind: 'lostKey', said: text, reply, value: lost });
      return done;
    }
    // A place inside the hotel (the lobby, reception, the lifts) is the floor plan's, never a cloud maps question.
    // Words first (instant); otherwise the on-device model, told to prefer navigation, decides (the iPad only).
    const maps = !FP.placeFor(text) && (mapsIntent(text) || (N.backend === 'native' && !hotelTourIntent(text) && !checkinIntent(text)
      && await call('concierge.isMaps', { text, model: S.models && S.models.selected }).catch(() => false) === true));
    if (token !== c.token) return;
    if (maps && !S.cloudMapsOk) {
      c.working = false;
      const ask = line(false, CLOUD_MAPS_ASK, { kind: 'cloudMaps', value: text });
      c.lines.push(ask);
      c.cloudAsk = { text, readAloud, spoken, line: ask, guestLine };
      if (readAloud) play(CLOUD_MAPS_ASK);
      render();
      return;
    }
    try {
      // Apertus writes a free answer (streamed) while it also picks an action; open questions get the answer.
      // The iPad's router supplies its final reply. The browser backend also streams a separate answer.
      // The booking the page knows; the server fills in room type, breakfast and extras when they're missing.
      const st = S.session?.snapshot?.stay, ref = S.session?.guest?.bookingReference || st?.confirmationCode || S.reference;
      const booking = st || ref ? { reference: ref || '', guestName: st?.guestName || S.session?.guest?.guestName || '', roomName: st?.roomName || '', roomNumber: S.session ? stayRoom(S.session) : '',
        checkIn: st?.checkIn || '', checkOut: st?.checkOut || '', nightlyRateCHF: st?.nightlyRateCHF || 0 } : undefined;
      // The walk BellBot offered is still open: the server resolves the guest's yes or no (rules, then the decision model's "walk").
      const indoorOpen = c.indoor && c.indoor.state === 'offer' ? { place: c.indoor.place, name: FP.NAMES[c.indoor.place] || c.indoor.place } : null;
      // What the screen shows goes with the turn: the server's transition keeps, replaces, holds or closes it.
      const onScreen = screenState();
      const answer = N.backend === 'dev' ? call('concierge.answer', { text, history, booking, keyState: keyStateOf(), ...(indoorOpen ? { indoor: indoorOpen } : {}), ...(onScreen ? { screen: { kind: onScreen.kind, value: onScreen.value, waiting: onScreen.waiting } } : {}) }).catch((e) => ({ error: e }))
        // On the iPad the hosted server answers open questions, with its map tools.
        : viaNative() && mapsLive() ? serverPost('/api/dev/answer', { text, history, booking, turnId: mintTurnId(), conversation: nativeConversation() }, 30000).catch((e) => ({ error: e })) : null;
      if (indoorOpen && answer) {
        const res = await answer;
        if (token !== c.token) return;
        if (res && res.indoor && c.indoor && c.indoor.place === indoorOpen.place && c.indoor.state === 'offer') {
          call('concierge.dropAnswer').catch(() => {});
          c.working = false;
          const said = (res.text || '').trim();
          if (said) { c.lines.push(line(false, said)); if (readAloud && c.readVoiceReplies) play(said); }
          recordPage({ kind: 'indoor', said: text, reply: said, value: res.indoor + ':' + indoorOpen.place, onTurn: true });
          if (res.indoor === 'go') indoorGo();
          else { c.indoor = null; render(); }
          return;
        }
      }
      const selectedModel = S.models && S.models.selected;
      const action = maps
        ? await call('concierge.route', { text, history, booking, model: CLOUD_MAPS_MODEL })
          .catch((e) => { console.log('[route] cloud maps model failed, using', selectedModel, e); return call('concierge.route', { text, history, booking, model: selectedModel }); })
        : await call('concierge.route', { text, history, booking, model: selectedModel });
      if (token !== c.token) return;
      const indoor = indoorTarget(action, text);
      if (indoor) {
        if (answer) call('concierge.dropAnswer').catch(() => {});
        const from = c.lines.length;
        offerIndoor(indoor, readAloud && c.readVoiceReplies);
        recordPage({ kind: 'indoor', said: text, reply: newReplies(c, from), value: indoor, onTurn: !!answer });
      } else if (answer && (action.kind === 'clarify' || action.kind === 'chat') && !(await Promise.race([answer, Promise.resolve(null)]))?.error) {
        const ln = line(false, '');
        c.lines.push(ln);
        c.streamLine = ln;
        if (readAloud) call('concierge.speakAnswer').catch((e) => { if (e?.textOnly && S.chat === c) { c.notice = errorText(e); render(); } });
        render();
        const res = await answer;
        c.streamLine = null;
        if (token !== c.token) return;
        // Side talk or noise: the server triaged the segment as not addressed. No reply, and no line of
        // BellBot's: the guest's words stay, dimmed, so the operator can see what the microphone heard.
        // A room-key turn, labelled by the decision model: the code acts on the label and the guest's state.
        if (res && res.key) {
          c.lines = c.lines.filter((l) => l !== ln);
          c.working = false;
          const from = c.lines.length;
          await keyDecision(res.key, readAloud, text);
          recordPage({ kind: 'key', said: text, reply: newReplies(c, from), value: res.key, onTurn: true });
          render();
          return;
        }
        if (res && res.ignored) {
          guestLine.aside = true;
          c.lines = c.lines.filter((l) => l !== ln);
          c.working = false;
          render();
          return;
        }
        const split = res.error ? { text: '', suggestions: null } : splitAnswer(res);
        ln.text = split.text || action.value || ln.text || 'I’m here. Ask me for directions, a ride, or your stay.';
        ln.suggestions = split.suggestions;
        if ((res.error || N.backend === 'native') && readAloud) play(ln.text);
      } else {
        if (answer) call('concierge.dropAnswer').catch(() => {});
        const from = c.lines.length;
        respond(action);
        // The route answer is what the guest saw, on the server turn that heard the words (its live reply was dropped).
        recordPage({ kind: 'route', said: text, reply: newReplies(c, from), value: action.kind + (action.value ? ':' + action.value : ''), onTurn: !!answer });
        if (readAloud && c.readVoiceReplies) play(c.lines[c.lines.length - 1].text);
      }
    } catch (e) {
      if (token !== c.token) return;
      c.notice = errorText(e);
      if (restoreDraft && !c.draft) c.draft = text;
    }
    c.working = false;
    render();
  }

  function sendDraft() {
    const c = S.chat;
    const text = c.draft.trim();
    if (!canSubmit() || !text) return;
    const speak = c.readVoiceReplies && (c.voiceDraft || N.backend === 'native');
    c.draft = '';
    c.voiceDraft = false;
    submit(text, speak, true);
  }

  /* ------------------------------------------------------------ room keys: the reception desk's encoder
     The hotel's lock system issues the card (`keys.issue`); BellBot asks for it only for a stay opened by a face
     match in this visit, then the lobby scene plays the encoder (`printKey`). A new key voids the previous one. */
  const KEY_PRINT_MS = 4400;
  const KEY_READY_MS = 8000;
  let pendingFaceAuth = null; // 'checkIn' | 'verify' while a face scan or selfie check runs; read when the stay opens
  let keyAfterFaceCheck = null; // { reference, reason, until }: a lost key waits for the face check it asked for
  const LOST_KEY = [
    // (no \b next to accented letters: JavaScript's \b only knows ASCII word characters)
    /\b(lost|lose|losing|misplaced|can'?t find|cannot find|couldn'?t find|forgot|left)\b.*\b(room ?key|key ?card|room ?card|key)s?\b/,
    /\blocked (myself )?out\b/,
    /\b(new|another|replacement|spare|second) (room ?key|key ?card|room ?card|key)\b/,
    /\b(verloren|verlegt|finde|vergessen)\b.*(schl(ü|ue)ssel|zimmerkarte)|(schl(ü|ue)ssel|zimmerkarte).*\b(verloren|verlegt|finde|vergessen)\b/,
    /\b(perdu|égaré|egare|oublié|oublie|trouve (plus|pas))\b.*\b(cl[ée]|clef|carte)|\b(cl[ée]|clef|carte)\b.*\b(perdu|perdue|égaré|egare)/,
    /\b(perso|persa|smarrit[oa]|dimenticat[oa]|trovo)\b.*\b(chiave|chiavi|tessera)\b|\b(chiave|tessera)\b.*\b(perso|persa|smarrit[oa])\b/,
  ];
  const BROKEN_KEY = [
    /\b(key|card|key ?card)\b.*\b(doesn'?t|does not|won'?t|isn'?t|not|stopped) (work|working|open|opening)/,
    /(karte|schl(ü|ue)ssel).*(funktioniert|geht|öffnet|oeffnet) (nicht|nichts)\b/,
    /\b(cl[ée]|clef|carte).*\b(marche|fonctionne|ouvre) (pas|plus)\b/,
    /\b(chiave|tessera)\b.*\bnon (funziona|apre)\b/,
  ];
  /* The room key, decided by the decision model's label (get, lost, broken) and acted on here from the guest's state:
     not checked in, check in first (it prints the key); checked in with no key yet, print it and walk to reception;
     printed, it is at reception. Lost or broken: the face check, then a new key that voids the old one. */
  const KEY_LINES = {
    notIn: { en: 'I print your room key at reception as soon as you are checked in. Tap Check in to start.', de: 'Ich drucke Ihren Zimmerschlüssel an der Rezeption, sobald Sie eingecheckt sind. Tippen Sie auf Check-in, um zu beginnen.',
      fr: 'J’imprime votre clé à la réception dès que vous êtes enregistré. Touchez Check-in pour commencer.', it: 'Stampo la sua chiave alla reception appena ha fatto il check-in. Tocchi Check-in per iniziare.' },
    ready: { en: 'Your key for room {room} is waiting at reception: I printed it there.', de: 'Ihr Schlüssel für Zimmer {room} liegt an der Rezeption bereit: Ich habe ihn dort gedruckt.',
      fr: 'Votre clé de la chambre {room} vous attend à la réception : je l’y ai imprimée.', it: 'La chiave della camera {room} la aspetta alla reception: l’ho stampata lì.' },
    printing: { en: 'Your key for room {room} is printing at reception right now.', de: 'Ihr Schlüssel für Zimmer {room} wird gerade an der Rezeption gedruckt.',
      fr: 'Votre clé de la chambre {room} s’imprime en ce moment à la réception.', it: 'La chiave della camera {room} si sta stampando ora alla reception.' },
  };
  const keyLang = () => { const l = S.chat?.voice?.language; return KEY_LINES.ready[l] ? l : 'en'; };
  function keyStateOf() {
    const k = S.chat?.key;
    return k ? k.state : S.session?.keyIssued ? 'ready' : 'none';
  }
  function keyDecision(label, readAloud, said) {
    const c = S.chat, session = S.session, lang = keyLang();
    if (!c) return;
    if (label === 'lost' || label === 'broken') return lostKey(label === 'broken' ? 'notWorking' : 'lost', readAloud, said);
    if (!session?.guest || session?.visitor) {
      const text = KEY_LINES.notIn[lang];
      c.lines.push(line(false, text, { kind: 'checkin', value: '' }));
      render();
      if (readAloud && c.readVoiceReplies) play(text);
      return;
    }
    const state = keyStateOf();
    if (state === 'none') return printRoomKey('checkIn', readAloud && c.readVoiceReplies, said);
    const text = KEY_LINES[state === 'printing' ? 'printing' : 'ready'][lang].replace('{room}', stayRoom(session));
    c.lines.push(line(false, text));
    render();
    if (readAloud && c.readVoiceReplies) play(text);
  }
  function lostKeyIntent(text) {
    const t = String(text || '').toLowerCase().replace(/[’‘`]/g, "'");
    if (BROKEN_KEY.some((r) => r.test(t))) return 'notWorking';
    if (LOST_KEY.some((r) => r.test(t))) return 'lost';
    return null;
  }
  // The stay's room number: the backend's, else the one in the room name, else the lobby scene's guest room.
  function stayRoom(session) {
    const st = session?.snapshot?.stay || {};
    return String(st.roomNumber || (String(st.roomName || '').match(/\b\d{2,4}\b/) || [])[0] || '214');
  }
  // The key's progress lives in the header's status area (top right), not in the conversation: the reply already
  // says it in words. Once written it reads "Key ready at reception" for KEY_READY_MS, then fades away.
  function keyStatus() {
    const k = S.chat && S.chat.key;
    if (!k) return '';
    const card = `<span class="key-card" aria-hidden="true">${icon('key-round')}</span>`;
    if (k.state === 'printing') {
      return `<span class="status-item key printing" id="keyStatus">${card}<span class="status-text">Writing key · room ${esc(k.room)}</span>
        <span class="key-bar" aria-hidden="true"><i style="animation-delay:-${Math.min(KEY_PRINT_MS, Date.now() - k.at)}ms"></i></span></span>`;
    }
    return `<button class="status-item key ready" id="keyStatus" data-act="dismissKey" aria-label="Key ready at reception for room ${esc(k.room)}. Dismiss"
      style="animation-delay:-${Math.min(KEY_READY_MS, Date.now() - k.readyAt)}ms">${card}<span class="status-text">Key ready at reception · room ${esc(k.room)}</span></button>`;
  }
  function keyReady() {
    const c = S.chat, k = c && c.key;
    if (!k || k.state !== 'printing') return;
    k.state = 'ready';
    k.readyAt = Date.now();
    setTimeout(() => { if (S.chat === c && c.key === k) { c.key = null; render(); } }, KEY_READY_MS);
    render();
  }
  async function printRoomKey(reason, readAloud = true, said = '') {
    const c0 = S.chat, from = c0 ? c0.lines.length : 0;
    try { return await printRoomKeyLines(reason, readAloud); }
    finally { if (c0 && S.chat === c0) { const reply = newReplies(c0, from); if (reply) recordPage({ kind: 'key', said, reply, value: reason }); } }
  }
  async function printRoomKeyLines(reason, readAloud) {
    const c = S.chat, session = S.session;
    if (!c || !session?.guest) return;
    let room = stayRoom(session);
    try {
      const r = await call('keys.issue', { reference: session.guest.bookingReference, room, reason });
      if (r && r.room) room = String(r.room);
    } catch (e) {
      const msg = errorText(e);
      if (!/^Unknown method/.test(msg)) { // the native side has no keys.issue yet: the demo still shows the card
        if (S.session !== session) return;
        c.lines.push(line(false, msg));
        render();
        if (readAloud) play(msg);
        return;
      }
    }
    if (S.session !== session || S.chat !== c) return;
    const text = reason === 'checkIn'
      ? `Your room key is ready at reception: I’ve just printed it for room ${room}.`
      : `No problem, I’m printing a new key for room ${room} at reception. Your old key no longer works.`;
    const k = c.key = { room, state: 'printing', at: Date.now() };
    session.keyIssued = room;
    sceneCall('printKey', { room });
    setTimeout(() => { if (S.chat === c && c.key === k) keyReady(); }, KEY_PRINT_MS);
    // BellBot leads the guest to the encoder while it prints (the usual escort); already there, the guest only
    // steps up to the tray (keyEscort places both: the guest at the tray, BellBot beside them).
    const robot = currentPose(), [rx, rz] = FP.NODES.keyDesk;
    if (Math.hypot(robot.x - rx, robot.z - rz) > 0.8) {
      const follow = 'Follow me to reception, your key is printing there.';
      c.lines.push(line(false, text), line(false, follow));
      offerIndoor('keyDesk', false, true);
      c.indoor.key = room;
      c.indoor.card = k; // the status chip may clear itself before they arrive
      indoorGo();
      if (readAloud) play(text + ' ' + follow);
      return;
    }
    c.lines.push(line(false, text));
    sceneCall('resume');
    sceneCall('keyEscort');
    render();
    if (readAloud) play(text);
    keyHandover(c, k, readAloud);
  }
  // At the encoder: once the card is in the tray, BellBot hands it over and the guest takes it.
  function keyHandover(c, k, readAloud = true) {
    const give = () => {
      if (S.chat !== c) return;
      const text = `Here’s your key for room ${k.room}.`;
      c.lines.push(line(false, text));
      sceneCall('face', 'happy');
      render();
      if (readAloud) play(text); // the lobby scene's guest takes the card from the tray (keyEscort)
    };
    const left = KEY_PRINT_MS - (Date.now() - k.at);
    setTimeout(give, Math.max(0, left));
  }
  function lostKey(reason, readAloud, said = '') {
    const c = S.chat, session = S.session;
    if (session?.visitor) return checkInFirst('key', readAloud);
    if (session?.faceAuth) return printRoomKey(reason, readAloud && c.readVoiceReplies, said);
    const text = 'I can print a new key at reception, but first I need a quick face check to make sure it’s you.';
    const ref = session?.guest?.bookingReference;
    c.lines.push(line(false, text, ref ? { kind: 'keyFaceCheck', value: ref, reason } : null));
    render();
    if (readAloud && c.readVoiceReplies) play(text);
  }

  /* ------------------------------------------------------------ about the hotel: a 15 s video over BellBot's face,
     narrated in the guest's language (the words name the language; the chip uses the voice's). Space or a tap stops it. */
  const HOTEL_TOUR = {
    en: [/\babout (the|this|your) hotel\b[\s,]*(please)?[\s?.!]*$/, /\bwhat('s| is) (the|this|your) hotel like\b/,
      /\b(describe|introduce|show me) (the|this|your) hotel\b[\s?.!]*$/, /\b(hotel tour|tour of the hotel)\b/],
    de: [/(^|\s)(über|ueber|von) (das|dem|dieses|diesem|ihr|ihrem|euer) hotel[\s?.!]*$/, /\b(vom|zum) hotel[\s?.!]*$/,
      /\bwas (ist das|für ein|fuer ein) .*hotel\b/, /\bwie ist (das|dieses|ihr|euer) hotel\b/],
    fr: [/\bparle[sz]?[- ]moi (de l' ?|de cet |de votre |du )h[ôo]tel/, /\bcomment est (l' ?|cet |votre )h[ôo]tel/,
      /\bpropos de (l' ?|cet |votre )h[ôo]tel/, /\bquoi (cet|l' ?|votre) ?h[ôo]tel/],
    it: [/\b(parlami|parlarmi|mi parli|raccontami|mi racconti)\b.*\b(dell' ?|del |di questo |sull' ?)(hotel|albergo)/,
      /\bcom'(è|e) (l' ?|questo |il vostro )(hotel|albergo)/, /\b(sull' ?|dell' ?)(hotel|albergo)[\s?.!]*$/],
  };
  const TOUR_LINE = { en: 'Here’s a short look at Maison du Rhin.', de: 'Hier ein kurzer Blick auf die Maison du Rhin.',
    fr: 'Voici un petit aperçu de la Maison du Rhin.', it: 'Ecco un breve sguardo sulla Maison du Rhin.' };
  function hotelTourIntent(text) {
    const t = String(text || '').toLowerCase().replace(/[’‘`]/g, "'").trim();
    return Object.keys(HOTEL_TOUR).find((lang) => HOTEL_TOUR[lang].some((r) => r.test(t))) || null;
  }
  function hotelTour(lang) {
    const c = S.chat;
    if (!TOUR_LINE[lang]) lang = TOUR_LINE[c.voice.language] ? c.voice.language : 'en';
    stopHotelTour(true);
    call('voice.stop').catch(() => {});
    c.lines.push(line(false, TOUR_LINE[lang]));
    const host = tablet && tablet.content.querySelector('.chat');
    if (!host) return render();
    const el = document.createElement('div');
    el.className = 'hotel-tour';
    el.dataset.act = 'stopTour';
    el.innerHTML = `<video muted playsinline preload="auto" poster="media/hotel-tour.jpg" src="media/hotel-tour.mp4"></video>
      <audio preload="auto" src="media/hotel-tour-${lang}.m4a"></audio><button class="tour-close" data-act="stopTour" aria-label="Close video">${icon('x')}</button>`;
    host.appendChild(el);
    const video = el.querySelector('video'), audio = el.querySelector('audio');
    const me = tour = { el, video, audio };
    const ready = (m) => new Promise((ok) => {
      if (m.readyState >= 3) return ok();
      m.addEventListener('canplaythrough', ok, { once: true });
      m.addEventListener('error', ok, { once: true });
    });
    // Start both together; the narration sets the end. iOS may not preload, so don't wait long.
    Promise.race([Promise.all([ready(video), ready(audio)]), new Promise((ok) => setTimeout(ok, 1500))]).then(() => {
      if (tour !== me) return;
      video.currentTime = 0;
      audio.currentTime = 0;
      video.play().catch(() => {});
      audio.play().catch(() => { if (tour === me) stopHotelTour(); });
    });
    audio.addEventListener('playing', () => { if (Math.abs(video.currentTime - audio.currentTime) > 0.25) video.currentTime = audio.currentTime; });
    audio.addEventListener('ended', () => { if (tour === me) stopHotelTour(); });
    audio.addEventListener('error', () => { if (tour === me) stopHotelTour(); });
    render();
  }
  function stopHotelTour(quiet) {
    if (!tour) return;
    const t = tour;
    tour = null;
    t.audio.pause();
    t.video.pause();
    t.el.remove();
    if (!quiet) render();
  }

  /* ------------------------------------------------------------ indoor wayfinding: floor plan + escort */
  const FP = window.FloorPlan;
  let lastPose = null;
  function indoorTarget(action, text) {
    if (['map', 'navigate', 'nearby'].includes(action.kind)) return FP.placeFor(action.value) || (!action.value ? FP.placeFor(text) : null);
    if (/\b(directions?|where('s| is| are)|take me|bring me|lead me|show me the way|way to|how (do|can) i (get|find))\b/i.test(text)) return FP.placeFor(text);
    return null;
  }
  function currentPose() {
    try { const api = scene.contentWindow && scene.contentWindow.bellbot; if (api && api.pose) return api.pose(); } catch (e) { /* not reachable */ }
    return lastPose || FP.dock;
  }
  function offerIndoor(place, readAloud, reopen) {
    const c = S.chat;
    const robot = currentPose();
    let route = null;
    try { const api = scene.contentWindow && scene.contentWindow.bellbot; route = api && api.plan && api.plan(place); } catch (e) { /* not reachable */ }
    c.indoor = { place, state: 'offer', robot, guest: robot.gx !== undefined ? { x: robot.gx, z: robot.gz } : null, route: route || FP.route([robot.x, robot.z], place) };
    if (!reopen) {
      const text = `I can take you to ${FP.NAMES[place]}. The way is on the map. Shall I take you there?`;
      c.lines.push(line(false, text, { kind: 'indoor', value: place }));
      if (readAloud) play(text);
    }
    render();
  }
  const capital = (t) => t.charAt(0).toUpperCase() + t.slice(1);
  function indoorPanel() {
    const ind = S.chat.indoor, name = FP.NAMES[ind.place];
    const metres = Math.round(FP.length(ind.route)), minutes = Math.max(1, Math.round(metres / 60));
    let title, note, actions;
    if (ind.state === 'offer') {
      title = `Way to ${esc(name)}`;
      note = 'BellBot leads the way. Walk beside it.';
      actions = `<button class="tbtn secondary" data-act="indoorClose">${icon('x')}<span>Not now</span></button><span class="spacer"></span>
        <button class="tbtn primary wide" data-act="indoorGo" id="indoorGo">${icon('footprints')}<span>Take me there</span></button>`;
    } else if (ind.state === 'walking') {
      title = `Walking to ${esc(name)}`;
      note = ind.key ? `Follow BellBot. Your key for room ${esc(ind.key)} is printing there.` : 'Follow BellBot. The arrow shows where it is.';
      actions = `<p class="indoor-status" role="status"><span class="spinner small"></span>On the way…</p>`;
    } else {
      title = ind.key ? `Your key for room ${esc(ind.key)}` : `Here is ${esc(name)}`;
      note = ind.key ? 'Take it from the tray. BellBot waits here or goes back to the lobby.' : 'BellBot goes back to the lobby when you are ready.';
      actions = `<button class="tbtn secondary" data-act="indoorClose">${icon('check')}<span>Stay here</span></button><span class="spacer"></span>
        <button class="tbtn primary wide" data-act="indoorBack" id="indoorBack">${icon('undo-2')}<span>Back to the lobby</span></button>`;
    }
    const facts = ind.state === 'arrived' ? '' : `<div class="pd-chips"><span class="tchip">${icon('route')}About ${metres} m</span><span class="tchip">${icon('clock')}${minutes} min on foot</span></div>`;
    return `<div class="overlay indoor-layer"><div class="indoor tsheet paper" role="dialog" aria-label="${esc(capital(name))}">
      <header class="tsheet-head"><div class="tsheet-titles"><p class="eyebrow">${icon('map-pin')}Inside the hotel · Ground floor</p><h1 class="tsheet-title">${title}</h1>
        <p class="indoor-note">${note}</p></div>${facts}</header>
      <div class="indoor-map" id="indoorMap">${FP.svg({ route: ind.route, goal: ind.place, robot: ind.robot, guest: ind.guest })}</div>
      <div class="fp-legend" aria-hidden="true"><span><i class="lg-robot"></i>BellBot</span><span><i class="lg-guest"></i>You</span><span><i class="lg-goal"></i>${esc(capital(name))}</span></div>
      <footer class="tsheet-foot indoor-actions">${actions}</footer></div></div>`;
  }
  function redrawIndoor() {
    const ind = S.chat && S.chat.indoor, el = document.getElementById('indoorMap');
    if (ind && el) el.innerHTML = FP.svg({ route: ind.route, goal: ind.place, robot: ind.robot, guest: ind.guest });
  }
  let simulated = 0;
  function indoorPose(p) {
    lastPose = p;
    const ind = S.chat && S.chat.indoor;
    if (!ind || ind.state !== 'walking') return;
    ind.posed = true;
    ind.robot = p;
    ind.guest = { x: p.gx, z: p.gz };
    redrawIndoor();
  }
  function indoorArrived(place) {
    const c = S.chat, ind = c && c.indoor;
    if (!ind || ind.state !== 'walking' || place !== ind.place) return;
    cancelAnimationFrame(simulated);
    ind.state = 'arrived';
    if (ind.key) { render(); return keyHandover(c, ind.card, N.backend !== 'native' || c.readVoiceReplies); }
    const text = `Here is ${FP.NAMES[place]}.`;
    c.lines.push(line(false, capital(text)));
    sceneCall('face', 'happy');
    render();
    if (N.backend !== 'native' || c.readVoiceReplies) play(capital(text));
  }
  function indoorGo() {
    const ind = S.chat.indoor;
    ind.state = 'walking';
    ind.posed = false;
    sceneCall('resume');
    sceneCall(ind.key ? 'keyEscort' : 'escort', ind.place);
    render();
    // Without the lobby scene (or its events) the map still shows the walk, at BellBot's pace.
    setTimeout(() => { if (ind.state === 'walking' && !ind.posed && S.chat && S.chat.indoor === ind) simulateWalk(ind); }, 1500);
  }
  function simulateWalk(ind) {
    const pts = ind.route, total = FP.length(pts), speed = .8;
    const t0 = performance.now();
    const step = (now) => {
      if (S.chat.indoor !== ind || ind.state !== 'walking') return;
      let d = (now - t0) / 1000 * speed, i = 1;
      while (i < pts.length - 1 && d > Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1])) { d -= Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]); i++; }
      const a = pts[i - 1], b = pts[i], seg = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, t = Math.min(1, d / seg);
      const x = a[0] + (b[0] - a[0]) * t, z = a[1] + (b[1] - a[1]) * t, yaw = Math.atan2(b[0] - a[0], b[1] - a[1]);
      ind.robot = { x, z, yaw };
      ind.guest = { x: x - Math.sin(yaw) * .9, z: z - Math.cos(yaw) * .9 };
      redrawIndoor();
      if ((now - t0) / 1000 * speed >= total) indoorArrived(ind.place);
      else simulated = requestAnimationFrame(step);
    };
    simulated = requestAnimationFrame(step);
  }

  function openAction(a) {
    const c = S.chat;
    if (a.kind === 'cloudMaps') return confirmCloudMaps(true);
    if (a.kind === 'indoor') return offerIndoor(a.value, false, true);
    if (a.kind === 'checkin') return startCheckIn(a.value);
    if (a.kind === 'keyFaceCheck') {
      keyAfterFaceCheck = { reference: a.value, reason: a.reason || 'lost', until: Date.now() + 10 * 60 * 1000 };
      return startCheckIn(a.value);
    }
    if (a.kind === 'ride') openSheet({ kind: 'carEditor', place: a.value || '' });
    else if (a.kind === 'stay') openSheet({ kind: 'stay' });
    else if (['map', 'nearby', 'navigate'].includes(a.kind)) { c.map = { action: a, selection: null, walking: false }; loadLivePlaces(c.map); render(); }
    else { c.showingEditor = true; render(); }
  }

  async function toggleRecording(finish = false) {
    const c = S.chat;
    if (!c || c.audio) return;
    const token = c.token;
    finish = finish || c.voice.state === 'recording' || c.voice.state === 'recorded';
    c.notice = '';
    c.audio = true;
    render();
    try {
      if (finish) {
        const result = await call('voice.finish');
        if (S.chat !== c || c.token !== token) return;
        // The recorder is idle when finish resolves, even if WebKit delivers the state event later.
        c.voice.state = 'idle';
        const text = (result?.text || '').trim();
        if (!text && result?.noSpeech) { c.partial = ''; c.audio = false; render(); return; } // silence: nothing sent
        if (!text) throw new Error('No speech was recognized. Try again or type your message.');
        c.partial = '';
        c.audio = false;
        c.resumed = false;
        // The guest interrupted BellBot while it was still thinking or speaking: the new words win,
        // the old turn is cancelled (its reply stops) and this one is answered instead.
        if (c.working) {
          c.token++;
          c.working = false;
          c.streamLine = null;
          c.playback = null;
          call('concierge.cancel').catch(() => {});
        }
        if (!canSubmit()) {
          if (c.draft) c.draft += ' ';
          c.draft += text;
          c.voiceDraft = true;
          render();
          return;
        }
        return submit(text, c.readVoiceReplies, true, true);
      }
      c.partial = '';
      await call('voice.start');
    } catch (e) {
      if (S.chat !== c || c.token !== token) return;
      // A finish the resume window abandoned rejects by design: still talking, not failing.
      if (c.resumed) c.resumed = false;
      else c.notice = errorText(e);
    }
    if (S.chat !== c || c.token !== token) return;
    c.audio = false;
    render();
  }

  async function play(text) {
    const c = S.chat;
    if (c.audio && !c.playback) return;
    const playback = Symbol();
    c.playback = playback;
    c.notice = '';
    c.audio = true;
    render();
    // The reply is already on screen: a voice that fails to play is logged, not shown to the guest.
    try { await call('voice.speak', { text }); }
    catch (e) { console.warn('[voice] speak failed', errorText(e)); if (c.playback === playback) c.notice = errorText(e); }
    if (S.chat !== c || c.playback !== playback) return;
    c.playback = null;
    c.audio = false;
    render();
  }

  function cancelChat() {
    const c = S.chat;
    c.token++;
    c.playback = null;
    c.working = false;
    c.audio = false;
    call('concierge.cancel').catch(() => {});
    call('voice.stop').catch(() => {});
    render();
  }

  function prepare(title, question, prefix) {
    const c = S.chat;
    c.lines.push(line(true, title), line(false, question));
    c.draft = prefix;
    c.voiceDraft = false;
    c.showingEditor = true;
    S.menu = null;
    render();
    if (N.backend === 'native' && c.readVoiceReplies) play(question);
  }

  /* ------------------------------------------------------------ dashboard: ConciergeView */
  function dashboard(w) {
    const d = S.dash, snap = S.session.snapshot;
    const m = selectedModel();
    const cloud = m && m.cloud;
    const stayCard = `<div class="hotel-card">${tile('stay', 'bed-double')}<span class="card-kicker">Your stay</span>
      <p class="hero-title">${esc(snap.stay.roomName)}</p><p class="card-sub">Checkout ${hotelDate(snap.stay.checkOut)}</p>
      <button class="tbtn secondary" data-act="sheet" data-kind="stay">${icon('bed-double')}<span>View booking</span></button></div>`;
    const carCard = `<div class="hotel-card">${tile('car', 'car')}<span class="card-kicker">Your car</span>
      <p class="hero-title">${esc(snap.car ? snap.car.destination : 'No car booked')}</p>
      <p class="card-sub">${snap.car ? hotelDate(snap.car.pickup, true) : 'Pickup at the hotel entrance'}</p>
      <button class="tbtn secondary" data-act="sheet" data-kind="${snap.car ? 'car' : 'carEditor'}">${icon('car')}<span>${snap.car ? 'View car reservation' : 'Arrange a car'}</span></button></div>`;
    const empty = !d.message.trim();
    return `<div class="bar-top">
        <button class="tbtn primary" data-act="showChat">${icon('messages-square')}<span>Chat with BellBot</span></button><span class="grow"></span>
        <button class="tbtn secondary" data-act="modelMenu">${icon(cloud ? 'cloud' : 'cpu')}<span>${esc(m ? (cloud ? m.label : m.short) : '')}</span>${modelProgressBadge()}</button>
        <button class="tbtn secondary" data-act="endSession">${icon('lock')}<span>End session</span></button></div>
      <div class="dash-body" data-keep-scroll="dash"><div class="dash">
        <div class="dash-head"><p class="eyebrow">Guest concierge</p><h1 class="tsheet-title">${esc(snap.stay.hotelName)}</h1></div>
        <div class="cards ${w < 660 ? 'stacked' : ''}">${stayCard}${carCard}</div>
        <div class="hotel-card ask">
          <span class="card-kicker">${icon('message-square-text')}Ask the concierge</span>
          <button class="select-btn" data-act="modelPicker">${esc(m ? m.pickerLabel : '')}${icon('chevrons-up-down')}</button>
          ${S.models.memory ? `<p class="card-sub" style="margin-top:-4px">Memory: ${esc(S.models.memory)}</p>` : ''}
          ${cloud ? `<p class="card-sub" style="display:flex;gap:8px;align-items:center">${icon('cloud')}Sending shares the text you type below with Keera.</p>` : ''}
          <textarea class="rounded-input" id="dashMessage" rows="1" placeholder="For example, “I’d like to extend my stay”" ${d.thinking ? 'disabled' : ''}>${esc(d.message)}</textarea>
          <div style="display:flex;gap:12px;align-items:center;flex-wrap:wrap">
            <button class="tbtn primary" data-act="ask" id="dashAsk" ${d.thinking || empty ? 'disabled' : ''}>${icon('arrow-up')}<span>${cloud ? 'Send to Keera' : 'Ask ' + esc(m ? m.name : '')}</span></button>
            ${d.thinking ? `<span class="inline-progress"><span class="spinner small"></span><span class="card-sub">${cloud ? 'Waiting for Keera…' : 'Reading on this iPad…'}</span></span><button class="tbtn secondary" data-act="dashCancel">Cancel</button>` : ''}
          </div>
          ${d.result ? `<p class="callout" id="modelStatus">${esc(d.result)}</p>` : ''}
        </div>
      </div></div>`;
  }

  async function ask() {
    const d = S.dash;
    if (d.thinking) return;
    const m = selectedModel();
    const token = ++d.token;
    d.thinking = true;
    d.result = '';
    render();
    try {
      const { action } = await call('concierge.classify', { text: d.message, model: m.id });
      if (token !== d.token) return;
      if (!action) {
        d.result = 'Try asking about your checkout or a car pickup. You can also use the buttons above.';
        if (N.backend === 'native' && S.chat.readVoiceReplies) play(d.result);
      } else {
        const kind = { list: 'stay', changeCheckout: 'checkout', bookCar: 'carEditor', showCar: 'car', cancelCar: 'cancelCar' }[action];
        d.message = '';
        d.result = '';
        d.thinking = false;
        openSheet({ kind });
        return;
      }
    } catch (e) {
      if (token !== d.token) return;
      d.result = `${m.cloud ? 'Keera' : m.name} could not process that request. ${errorText(e)}`;
    }
    d.thinking = false;
    render();
  }

  /* ------------------------------------------------------------ reservation sheet: ReservationSheet */
  function openSheet({ kind, place }) {
    S.menu = null;
    if (!S.session?.snapshot) return checkInFirst(kind === 'carEditor' || kind === 'car' ? 'ride' : 'stay'); // visitor
    const snap = S.session.snapshot;
    const pickup = snap.car ? snap.car.pickup : new Date(Date.now() + 3600e3).toISOString();
    S.sheet = {
      screen: kind, snapshot: snap, proposal: null, error: null, receipt: null,
      checkout: addDays(zurichDay(snap.stay.checkOut), 1),
      pickupDay: zurichDay(pickup), pickupMin: Math.ceil(zurichMinutes(pickup) / 5) * 5 % 1440,
      dropoff: kind === 'carEditor' && place ? place : (snap.car ? snap.car.destination : ''),
    };
    S.menu = null;
    render();
  }

  /* Touch sheets: one frame (header with Back and Close, scrolling body, action bar at the bottom), one card,
     one button set (.tbtn primary mint, secondary glass, danger). */
  const tbtn = (kind, act, label, ic = '', extra = '') => `<button class="tbtn ${kind}" data-act="${act}" ${extra}>${ic ? icon(ic) : ''}<span>${label}</span></button>`;
  const closeButton = (act, label = 'Close') => `<button class="tbtn secondary" data-act="${act}">${icon('x')}<span>${label}</span></button>`;
  const backButton = (act, extra = '', label = 'Back') => `<button class="tbtn secondary" data-act="${act}" ${extra}>${icon('chevron-left')}<span>${label}</span></button>`;
  function touchSheet({ label, eyebrow = '', title, back = '', close, body, foot = '', cls = '', keep = 'sheet' }) {
    return `<div class="overlay sheet-layer"><div class="tsheet ${cls}" role="dialog" aria-label="${esc(label)}">
      <header class="tsheet-head">${back}<div class="tsheet-titles">${eyebrow ? `<p class="eyebrow">${eyebrow}</p>` : ''}<h1 class="tsheet-title">${title}</h1></div>${close}</header>
      <div class="tsheet-body" data-keep-scroll="${keep}">${body}</div>${foot ? `<footer class="tsheet-foot">${foot}</footer>` : ''}</div></div>`;
  }
  const trow = (ic, label, value) => `<div class="trow">${icon(ic)}<span class="label">${esc(label)}</span><span class="value">${esc(value)}</span></div>`;
  const tile = (kind, ic, cls = '') => `<span class="ptile k-${kind} ${cls}" aria-hidden="true">${icon(ic)}</span>`;
  const nightsBetween = (a, b) => Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / 864e5);
  const stepper = (act, n, value, less, more, caption = '') => `<div class="tstepper">
      <button class="tbtn secondary round" data-act="${act}" data-n="${-n}" aria-label="${less}">−</button>
      <div class="tstepper-value"><output>${value}</output>${caption ? `<span>${caption}</span>` : ''}</div>
      <button class="tbtn secondary round" data-act="${act}" data-n="${n}" aria-label="${more}">+</button></div>`;
  // A demo estimate for the hotel car: drive time by destination; the fare is the one the review confirms.
  function rideEstimate(destination) {
    const d = String(destination || '').toLowerCase();
    if (/airport|euroairport|flughafen|aéroport|aeroport/.test(d)) return 'About 20 min drive';
    if (/\bsbb\b|station|bahnhof|gare/.test(d)) return 'About 8 min drive';
    return d.trim() ? 'About 10–25 min in town' : 'Add a destination';
  }
  const vehicleCard = (sub) => `<div class="tcard ride-vehicle">${tile('car', 'car', 'wide')}
      <div class="grow"><p class="card-title">Hotel car</p><p class="card-sub">Electric sedan · up to 3 guests · 3 bags</p>${sub ? `<p class="card-sub">${sub}</p>` : ''}</div></div>`;

  function reservationSheet() {
    const s = S.sheet, snap = s.snapshot, stay = snap.stay, car = snap.car;
    const close = closeButton('closeSheet');
    const demo = '<p class="sample-note">Demo reservation. No payment, no real car and no dispatch.</p>';
    let view;
    if (s.receipt) {
      view = { label: 'Saved', title: 'All set', eyebrow: 'Guest services', close: '',
        body: `<div class="tstack narrow"><div class="tcard done-card"><span class="done-mark" aria-hidden="true">${icon('check')}</span>
          <p class="card-title">Saved on this iPad</p><p class="card-text">${esc(s.receipt)}</p></div>${demo}</div>`,
        foot: `<span class="spacer"></span>${tbtn('primary wide', 'closeSheet', 'Done', 'check')}` };
    } else if (s.proposal) {
      const cancel = /cancel/i.test(s.proposal.title || '') || s.screen === 'cancelCar';
      const isCar = /car/i.test(s.proposal.title || '') && !cancel;
      view = { label: 'Review your change', eyebrow: 'Review your change', title: esc(s.proposal.title), close,
        body: `<div class="tstack narrow">${isCar ? vehicleCard(esc(rideEstimate(s.dropoff))) : ''}<div class="tcard review-card">${tile(cancel ? 'danger' : /car/i.test(s.proposal.title) ? 'car' : 'stay', cancel ? 'circle-x' : /car/i.test(s.proposal.title) ? 'car' : 'calendar-days')}
          <p class="card-text">${esc(s.proposal.detail)}</p></div>${demo}</div>`,
        foot: `${tbtn('secondary', 'dropProposal', 'Go back')}<span class="spacer"></span>${tbtn(cancel ? 'danger strong' : 'primary', 'confirmProposal', cancel ? 'Confirm cancellation' : 'Confirm change', 'check')}` };
    } else if (s.screen === 'stay') {
      const inDay = zurichDay(stay.checkIn), outDay = zurichDay(stay.checkOut), nights = nightsBetween(inDay, outDay);
      const ride = car
        ? `<div class="tcard link-card">${tile('car', 'car')}<div class="grow"><p class="card-title">Hotel car to ${esc(car.destination)}</p><p class="card-sub">Pickup ${esc(hotelDate(car.pickup, true))}</p></div>${tbtn('secondary', 'sheetScreen', 'View ride', '', 'data-kind="car"')}</div>`
        : `<div class="tcard link-card">${tile('car', 'car')}<div class="grow"><p class="card-title">Need a ride?</p><p class="card-sub">A hotel car from the entrance</p></div>${tbtn('secondary', 'sheetScreen', 'Arrange a car', '', 'data-kind="carEditor"')}</div>`;
      view = { label: 'Your stay', eyebrow: esc(stay.hotelName), title: 'Your stay', close,
        body: `<div class="tstack narrow">
          <div class="tcard stay-hero">${tile('stay', 'bed-double', 'wide')}<div class="grow"><p class="card-kicker">Room ${esc(stayRoom(S.session))}</p><p class="hero-title">${esc(stay.roomName)}</p>
            <p class="card-sub">${esc(stay.guestName)}</p></div></div>
          <div class="stay-dates"><div class="tcard"><span class="card-kicker">Check-in</span><b>${esc(hotelDate(stay.checkIn))}</b></div>
            <span class="nights">${icon('moon')}${nights} ${nights === 1 ? 'night' : 'nights'}</span>
            <div class="tcard"><span class="card-kicker">Checkout</span><b>${esc(hotelDate(stay.checkOut))}</b></div></div>
          <div class="tcard rows">${trow('id-card', 'Reservation', stay.confirmationCode)}${trow('banknote', 'Nightly rate', 'CHF ' + stay.nightlyRateCHF)}${trow('calendar-days', 'Room total', 'CHF ' + nights * stay.nightlyRateCHF)}</div>
          ${ride}</div>`,
        foot: `${tbtn('secondary', 'closeSheet', 'Done')}<span class="spacer"></span>${tbtn('primary', 'sheetScreen', 'Change checkout', 'calendar-days', 'data-kind="checkout"')}` };
    } else if (s.screen === 'checkout') {
      const nights = nightsBetween(zurichDay(stay.checkIn), s.checkout);
      view = { label: 'Change checkout', eyebrow: 'Your stay', title: 'Change checkout', close,
        back: backButton('sheetScreen', 'data-kind="stay"'),
        body: `<div class="tstack narrow"><div class="tcard"><p class="card-kicker">New checkout day</p>
          ${stepper('checkoutStep', 1, dayLabel(s.checkout), 'Earlier', 'Later', `${nights} ${nights === 1 ? 'night' : 'nights'} · CHF ${nights * stay.nightlyRateCHF} room total`)}</div>
          <p class="sample-note">Now ${esc(hotelDate(stay.checkOut))}. You review the change before anything is saved.</p></div>`,
        foot: `${backButton('sheetScreen', 'data-kind="stay"')}<span class="spacer"></span>${tbtn('primary', 'propose', 'Review change', 'arrow-right', 'data-kind="checkout"')}` };
    } else if ((s.screen === 'car' || s.screen === 'cancelCar') && car) {
      view = { label: 'Your ride', eyebrow: 'Hotel car', title: `Ride to ${esc(car.destination)}`, close,
        body: `<div class="tstack narrow">${vehicleCard('')}
          <div class="tcard rows">${trow('map-pin', 'From', `${stay.hotelName}, ${G.originName}`)}${trow('flag', 'To', car.destination)}
            ${trow('clock', 'Pickup', hotelDate(car.pickup, true))}${trow('timer', 'Drive', rideEstimate(car.destination))}${trow('banknote', 'Fare', 'CHF ' + car.fareCHF)}</div>
          <p class="sample-note">The car waits at the hotel entrance from five minutes before pickup. Demo ride, nothing is dispatched.</p></div>`,
        foot: `${tbtn('danger', 'propose', 'Cancel ride', 'circle-x', 'data-kind="cancelCar"')}<span class="spacer"></span>
          ${s.screen === 'car' ? tbtn('secondary', 'sheetScreen', 'Edit pickup', 'pencil', 'data-kind="carEditor"') : ''}${tbtn('primary', 'closeSheet', 'Done', 'check')}` };
    } else if (s.screen === 'car' || s.screen === 'cancelCar') {
      view = { label: 'Your ride', eyebrow: 'Hotel car', title: 'No ride booked', close,
        body: `<div class="tstack narrow">${vehicleCard('Book a car from the hotel entrance to anywhere in the region.')}</div>`,
        foot: `${tbtn('secondary', 'closeSheet', 'Close')}<span class="spacer"></span>${tbtn('primary', 'sheetScreen', 'Arrange a car', 'car', 'data-kind="carEditor"')}` };
    } else {
      view = { label: 'Arrange a ride', eyebrow: 'Hotel car', title: car ? 'Change your ride' : 'Arrange a ride', close,
        back: car ? backButton('sheetScreen', 'data-kind="car"') : '',
        body: `<div class="tstack narrow">${vehicleCard('')}
          <div class="tcard ride-where">
            <div class="ride-stop">${icon('locate-fixed')}<div class="grow"><span class="card-kicker">Pickup</span><b>${esc(stay.hotelName)}, ${esc(G.originName)}</b></div></div>
            <label class="ride-stop">${icon('flag')}<div class="grow"><span class="card-kicker">Destination</span>
              <input class="touch-input" id="dropoff" placeholder="e.g. EuroAirport Basel" aria-label="Destination" value="${esc(s.dropoff)}" autocomplete="off"></div></label></div>
          <div class="ride-when"><div class="tcard"><p class="card-kicker">Pickup day</p>${stepper('pickupDay', 1, dayLabel(s.pickupDay), 'Previous day', 'Next day')}</div>
            <div class="tcard"><p class="card-kicker">Pickup time · Basel</p>${stepper('pickupTime', 15, timeLabel(s.pickupMin), 'Earlier', 'Later')}</div></div>
          <div class="tcard estimate">${icon('banknote')}<div class="grow"><span class="card-kicker">Estimate</span><b>CHF ${car ? esc(car.fareCHF) : 85} · fixed hotel fare</b></div>
            ${icon('timer')}<div class="grow"><span class="card-kicker">Trip</span><b>${esc(rideEstimate(s.dropoff))}</b></div></div></div>`,
        foot: `${car ? backButton('sheetScreen', 'data-kind="car"') : tbtn('secondary', 'closeSheet', 'Close')}<span class="spacer"></span>${tbtn('primary', 'propose', 'Review ride', 'arrow-right', 'data-kind="car"')}` };
    }
    if (s.error) view.body += `<div class="tcard error-card narrow" role="alert">${icon('circle-alert')}<span>${esc(s.error)}</span></div>`;
    return touchSheet({ ...view, cls: 'paper form' });
  }

  async function propose(kind) {
    const s = S.sheet;
    const args = { kind };
    if (kind === 'checkout') args.date = s.checkout + 'T12:00:00Z';
    if (kind === 'car') { args.pickup = zurichInstant(s.pickupDay, s.pickupMin); args.destination = s.dropoff; }
    try { s.proposal = await call('stay.propose', args); s.error = null; }
    catch (e) { await refreshSnapshot(); s.error = errorText(e); }
    render();
  }
  async function confirmProposal() {
    const s = S.sheet;
    const proposal = s.proposal;
    try {
      const snap = await call('stay.confirm', { id: proposal.id });
      if (S.sheet !== s) return;
      S.session.snapshot = s.snapshot = snap;
      s.proposal = null;
      s.receipt = proposal.detail;
      s.error = null;
    } catch (e) { await refreshSnapshot(); s.error = errorText(e); s.proposal = null; }
    render();
  }
  async function refreshSnapshot() {
    const session = S.session;
    if (!session || session.visitor) return;
    try {
      const snap = await call('stay.snapshot');
      if (S.session !== session) return;
      session.snapshot = snap;
      if (S.sheet) S.sheet.snapshot = snap;
    } catch (e) { /* keep */ }
  }

  /* ------------------------------------------------------------ map: WayfinderMap */
  /* Live places and routes come from the server's maps (OpenStreetMap services by default, or Google); the
     bundled Basel guide answers when the server has no key or the network is down. */
  const MAP_ICONS = [[/caf|coffee|bakery/i, 'coffee'], [/restaurant|food|bistro|pizza|kebab/i, 'utensils'],
    [/pharmac|apothe|drug/i, 'briefcase-medical'], [/station|tram|bus|train/i, 'tram-front'],
    [/museum|gallery|church|cathedral|landmark|monument/i, 'landmark'], [/park|garden/i, 'tree-deciduous']];
  const mapIcon = (category) => (MAP_ICONS.find(([re]) => re.test(category)) || [null, 'map-pin'])[1];
  /* The curated city guide says what its places are (Löwenzorn: 'Swiss restaurant'); OpenStreetMap's tags can disagree
     (its cuisine tag there is 'regional;asian'), so a guide place shows the guide's category and no OSM cuisine. */
  const plain = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const guideStop = (name) => G.stops.find((s) => plain(s.name) === plain(name));
  const toStop = (p) => {
    const own = guideStop(p.name);
    const category = own ? own.category : p.category;
    return { id: p.id, placeId: p.id, live: true, name: p.name, category, cuisine: own ? undefined : p.cuisine, icon: mapIcon(category),
      location: p.location, meters: p.meters, minutes: Math.max(1, Math.round(p.meters / 75)), address: p.address,
      openNow: p.openNow, mapsUri: p.mapsUri, directions: [] };
  };
  // The iPad loads this page from its bundle (file:), so it reaches the hosted server through the native
  // bridge (server.post, token in the Keychain); a browser served by the server calls it on its own origin.
  const viaNative = () => N.backend === 'native' && S.info.server === true;
  // The iPad's plain-text path (HotelServer -> /api/dev/answer without tiers): the server records each exchange under
  // this conversation id. A session end or a departure ends it, and the server deletes its turns (durable/turns.ts).
  const NATIVE_CONVO = 'bellbot.native.conversation';
  const SAFE_ID = /^[A-Za-z0-9._:-]{1,80}$/;
  const mintTurnId = (p = 't') => p + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  function nativeConversation() {
    let id = '';
    try { id = localStorage.getItem(NATIVE_CONVO) || ''; } catch (e) { /* no storage */ }
    if (!SAFE_ID.test(id)) { id = mintTurnId('n'); try { localStorage.setItem(NATIVE_CONVO, id); } catch (e) { /* no storage */ } }
    return id;
  }
  function endNativeConversation(reason) {
    let id = '';
    try { id = localStorage.getItem(NATIVE_CONVO) || ''; localStorage.removeItem(NATIVE_CONVO); } catch (e) { /* no storage */ }
    if (id && viaNative()) serverPost('/api/dev/conversation/end', { conversation: id, reason }).catch(() => {});
  }
  async function serverPost(path, body, timeout = 12000) {
    const data = viaNative() ? await call('server.post', { path, body })
      : await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeout) }).then((r) => r.json());
    if (!data || data.ok === false) throw new Error(data?.error || 'The BellBot server is unavailable.');
    return data;
  }
  const mapsLive = () => (/^https?:$/.test(location.protocol) || viaNative()) && navigator.onLine && !localOnly()
    && !(S.models?.forcedOffline ?? S.info.forcedOffline);
  let mapsConfig;
  const mapsConfigured = () => (viaNative() ? Promise.resolve({ places: true })
    : (mapsConfig ||= fetch('/api/maps/config', { cache: 'no-store' }).then((r) => r.json()).catch(() => ({ places: false }))));
  async function loadLivePlaces(m) {
    if (!mapsLive() || !(await mapsConfigured()).places) return;
    m.places = { status: 'loading', stops: [] };
    render();
    try {
      const data = await serverPost('/api/maps/places', { query: m.action.value || '' }, 10000);
      m.places = { status: 'ready', stops: data.places.map(toStop) };
    } catch (e) {
      m.places = { status: 'failed', stops: [], error: e.message };
    }
    if (S.chat?.map === m) render();
  }
  const mapMatches = (m) => (m.places?.status === 'ready' && m.places.stops.length ? m.places.stops : G.results(m.action.value || ''));
  const mapMode = (m) => m.action.mode || 'walk';
  /** The server route for `stop`, fetched once per stop and mode. */
  function routeState(m, stop, mode = mapMode(m)) {
    const key = `${stop.id}|${mode}`;
    m.routes ||= {};
    if (!m.routes[key]) {
      const entry = m.routes[key] = { status: 'loading' };
      serverPost('/api/maps/route', { placeId: stop.placeId, name: stop.name, mode })
        .then((data) => Object.assign(entry, { status: 'ready', data: data.route }))
        .catch((e) => Object.assign(entry, { status: 'failed', error: e.message }))
        .finally(() => { if (S.chat?.map === m) render(); });
    }
    return m.routes[key];
  }
  const MODE_WORD = { walk: 'Walk', transit: 'By tram and train', drive: 'Drive', bicycle: 'Cycle' };
  /* Over about 20 minutes on foot the sheet leads with the tram: once the walk is known to be long, it fetches the
     transit route and opens on Transit when that route really rides something. With no connection, the walk stays and
     the sheet offers the hotel car (the ride booking, carEditor). A mode the guest picked is never changed. */
  const LONG_WALK_S = 20 * 60;
  function leadWithTransit(m, stop) {
    if (m.modePicked) return;
    const walk = m.routes?.[`${stop.id}|walk`];
    if (mapMode(m) !== 'walk' || walk?.status !== 'ready' || !(walk.data.seconds > LONG_WALK_S)) return;
    const t = routeState(m, stop, 'transit');
    if (t.status === 'loading') return;
    const rides = t.status === 'ready' && t.data.steps.some((s) => s.transit) && !(t.data.seconds >= walk.data.seconds);
    if (rides) { m.action = { ...m.action, mode: 'transit' }; m.ledTransit = walk.data; } else m.longWalk = walk.data;
  }
  const longWalkNote = (walk) => `<div class="gm-ride"><p>${icon('footprints')}<span>On foot it is ${esc(routeTime(walk))} (${esc(walk.distance)}). A taxi or the hotel car is quicker.</span></p>
      <button class="gm-btn primary" data-act="gmRide">${icon('car')}Arrange a car</button></div>`;

  /* Map suggestions under an answer. The server appends them to the reply after U+001E only when
     the guest asked about the area (a Maps tool ran); a tap opens the Places sheet already filled, so it
     costs no second lookup. */
  function splitAnswer(res) {
    const raw = String(res?.text || '');
    const cut = raw.indexOf('\u001e');
    if (cut < 0) return { text: raw.trim(), suggestions: res?.suggestions || null };
    let suggestions = null;
    try { suggestions = JSON.parse(raw.slice(cut + 1)); } catch (e) { /* plain answer */ }
    return { text: raw.slice(0, cut).trim(), suggestions };
  }
  const distanceLabel = (m) => (m < 1000 ? `${Math.max(10, Math.round(m / 10) * 10)} m` : `${(m / 1000).toFixed(1)} km`);
  const metersFromHotel = (p) => {
    const rad = (d) => d * Math.PI / 180, o = G.origin;
    const h = Math.sin(rad(p.lat - o.lat) / 2) ** 2 + Math.cos(rad(o.lat)) * Math.cos(rad(p.lat)) * Math.sin(rad(p.lng - o.lng) / 2) ** 2;
    return Math.round(2 * 6371000 * Math.asin(Math.sqrt(h)));
  };
  function placeCards(l) {
    const s = l.suggestions;
    if (!s || (!s.places?.length && !s.route)) return '';
    const card = (attrs, ic, title, meta, go) => `<button class="place-card capsule" data-act="placeSuggestion" data-line="${l.id}" ${attrs}>
      <span class="lead">${icon(ic)}</span><span class="body"><b>${esc(title)}</b><span>${esc(meta)}</span></span><span class="go">${esc(go)}${icon('arrow-up-right')}</span></button>`;
    const r = s.route;
    const route = r ? card('data-route="1"', r.mode === 'transit' ? 'tram-front' : 'footprints', r.destination.name,
      `${MODE_WORD[r.mode] || 'Walk'} · ${r.duration} · ${r.distance}`, 'Route') : '';
    const places = (s.places || []).map((p) => card(`data-id="${esc(p.id)}"`, mapIcon(p.category), p.name,
      [distanceLabel(p.meters), p.openNow === undefined ? p.category : p.openNow ? 'Open now' : 'Closed now'].join(' · '), 'Map')).join('');
    return `<div class="place-cards" role="list" aria-label="Places on the map">${route}${places}</div>`;
  }
  function openPlaceSuggestion(el) {
    const l = S.chat.lines.find((x) => x.id === +el.dataset.line);
    const s = l?.suggestions;
    if (!s) return;
    if (el.dataset.route && s.route) {
      const r = s.route, d = r.destination;
      const stop = { ...toStop({ id: d.id || 'route', name: d.name, category: MODE_WORD[r.mode] || 'Destination', location: d.location,
        meters: metersFromHotel(d.location), address: d.address, mapsUri: r.mapsUri }), placeId: d.id || undefined };
      S.chat.map = { action: { kind: 'navigate', value: d.name, mode: r.mode }, places: { status: 'ready', stops: [stop] },
        selection: stop.id, walking: true, routes: { [`${stop.id}|${r.mode}`]: { status: 'ready', data: r } },
        said: l.text, saidRoute: `${stop.id}|${r.mode}` };
    } else {
      const stops = (s.places || []).map(toStop);
      S.chat.map = { action: { kind: 'nearby', value: stops[0]?.category || '' }, places: { status: 'ready', stops },
        selection: el.dataset.id, walking: false, said: l.text };
    }
    render();
  }

  /* ------------------------------------------------------------ Google Maps style sheet (live results) */
  /* Laid out like Google Maps on an iPad: a side panel (search pill, numbered results, then a route with
     mode tabs, the travel time, a step timeline, Start and a QR code for the guest's phone) beside the map.
     The map is a Static Maps picture the server renders with its own key (no browser key, no Maps SDK on the
     iPad); until it arrives, or when it cannot, a drawn map of the same pins and route stands in. */
  const GM_MODES = [['walk', 'footprints', 'Walk'], ['transit', 'tram-front', 'Transit'], ['drive', 'car', 'Drive'], ['bicycle', 'bike', 'Cycle']];
  const GM_TURNS = [[/UTURN/, 'undo-2'], [/ROUNDABOUT/, 'rotate-cw'], [/MERGE/, 'merge'], [/SLIGHT_LEFT|FORK_LEFT|RAMP_LEFT/, 'arrow-up-left'],
    [/SLIGHT_RIGHT|FORK_RIGHT|RAMP_RIGHT/, 'arrow-up-right'], [/LEFT/, 'corner-up-left'], [/RIGHT/, 'corner-up-right'], [/DEPART/, 'navigation']];
  const turnIcon = (maneuver) => (GM_TURNS.find(([re]) => re.test(maneuver || '')) || [null, 'arrow-up'])[1];
  const vehicleIcon = (vehicle) => (/bus/i.test(vehicle) ? 'bus' : /tram|street/i.test(vehicle) ? 'tram-front' : /train|rail|s-bahn|metro|subway/i.test(vehicle) ? 'train-front' : 'tram-front');
  const minutesText = (seconds) => {
    const min = Math.max(1, Math.round(seconds / 60));
    return min < 60 ? `${min} min` : `${Math.floor(min / 60)} hr${min % 60 ? ` ${min % 60} min` : ''}`;
  };
  const routeTime = (r) => (r.seconds ? minutesText(r.seconds) : String(r.duration || '').replace(/\bmins\b/, 'min'));
  const clockAt = (seconds) => new Date(Date.now() + seconds * 1000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  /** "HH:MM" moved by `seconds` (wraps past midnight). */
  const shiftClock = (hhmm, seconds) => {
    const [h, m] = hhmm.split(':').map(Number);
    const t = ((h * 60 + m + Math.round(seconds / 60)) % 1440 + 1440) % 1440;
    return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
  };
  /** When to leave and when you arrive. Transit follows the timetable: leave in time for the first ride,
      arrive after the last ride and the walk after it; other modes leave now. */
  function routeClock(r) {
    const rides = r.steps.map((s, i) => [s, i]).filter(([s]) => s.transit?.departs && s.transit?.arrives);
    const clock = /^\d{1,2}:\d{2}$/;
    if (rides.length && clock.test(rides[0][0].transit.departs) && clock.test(rides[rides.length - 1][0].transit.arrives)) {
      const walk = (list) => list.reduce((sum, s) => sum + (s.seconds || 0), 0);
      const [first, firstAt] = rides[0], [last, lastAt] = rides[rides.length - 1];
      return { leave: shiftClock(first.transit.departs, -walk(r.steps.slice(0, firstAt))),
        arrive: shiftClock(last.transit.arrives, walk(r.steps.slice(lastAt + 1))) };
    }
    return r.seconds ? { leave: clockAt(0), arrive: clockAt(r.seconds) } : {};
  }
  const lineBadge = (t) => `<span class="gm-line" style="${t.color ? `background:${esc(t.color)};color:${esc(t.textColor || '#fff')}` : ''}">${icon(vehicleIcon(t.vehicle))}${esc(t.line || t.vehicle)}</span>`;
  /** Where a link opens, by its host: the server's maps are OpenStreetMap services unless it runs Google. */
  const linkName = (uri) => (/google\./.test(uri || '') ? 'Google Maps' : /search\.ch|sbb\.ch/.test(uri || '') ? 'the timetable' : 'OpenStreetMap');
  const mapSource = (m) => {
    const uris = [...(m.places?.stops || []).map((s) => s.mapsUri), ...Object.values(m.routes || {}).map((e) => e.data?.mapsUri)];
    return uris.some((u) => /google\./.test(u || '')) ? 'Google Maps' : 'OpenStreetMap';
  };
  // The route's own link, when it fits the QR encoder's 213 bytes; the guest's phone opens it.
  function phoneQR(r) {
    if (!r.mapsUri || new TextEncoder().encode(r.mapsUri).length > 210) return '';
    try { return window.BellBotQR.svg(r.mapsUri, 112).replace('aria-label="Demo ID code"', `aria-label="QR code for this route in ${esc(r.mapsName || linkName(r.mapsUri))}"`); }
    catch (e) { return ''; }
  }

  function gmRouteSteps(r, stop) {
    const ends = (cls, ic, name, time) => `<li class="gm-stop ${cls}"><span class="gm-rail">${icon(ic)}</span><b>${esc(name)}</b>${time ? `<span class="gm-time-r">${esc(time)}</span>` : ''}</li>`;
    const rows = r.steps.map((s) => {
      const t = s.transit;
      if (t) {
        const style = `--line:${esc(t.color || '#1A73E8')}`;
        return `<li class="gm-stop" style="${style}"><span class="gm-rail dot"></span><b>${esc(t.from || 'Board')}</b>${t.departs ? `<span class="gm-time-r">${esc(t.departs)}</span>` : ''}</li>
          <li class="gm-ride" style="${style}"><span class="gm-rail line"></span><div>${lineBadge(t)}${t.headsign ? `<span class="gm-sub">towards ${esc(t.headsign)}</span>` : ''}
            <span class="gm-sub">${[t.stops ? `${t.stops} stop${t.stops === 1 ? '' : 's'}` : '', (s.duration || '').replace(/\bmins\b/, 'min')].filter(Boolean).map(esc).join(' · ')}</span></div></li>
          <li class="gm-stop" style="${style}"><span class="gm-rail dot"></span><b>${esc(t.to || 'Get off')}</b>${t.arrives ? `<span class="gm-time-r">${esc(t.arrives)}</span>` : ''}</li>`;
      }
      if (r.mode === 'transit' && s.mode === 'walk') {
        return `<li class="gm-walk"><span class="gm-rail dots"></span><div>${icon('footprints')}<span>Walk${s.duration ? ` · about ${esc(s.duration.replace(/\bmins\b/, 'min'))}` : ''}${s.distance ? ` (${esc(s.distance)})` : ''}</span></div></li>`;
      }
      return `<li class="gm-turn"><span class="gm-rail">${icon(turnIcon(s.maneuver))}</span><div><span>${esc(s.instruction)}</span>${s.distance ? `<span class="gm-sub">${esc(s.distance)}</span>` : ''}</div></li>`;
    }).join('');
    const when = routeClock(r);
    return `<ol class="gm-steps ${r.mode}" aria-label="Steps">${ends('origin', 'circle-dot', G.hotelName, r.mode === 'transit' ? when.leave : '')}${rows}${ends('dest', 'map-pin', stop.name, when.arrive)}</ol>`;
  }

  /** What BellBot would say about a route: the line it reads aloud and shows in its bubble. */
  function spokenRoute(r, stop) {
    const when = routeClock(r);
    const rides = r.steps.filter((s) => s.transit);
    let how;
    if (rides.length) {
      how = rides.map((s, i) => {
        const t = s.transit;
        return `${i ? 'then change to' : `Take ${t.vehicle.toLowerCase()}`} ${i ? `${t.vehicle.toLowerCase()} ` : ''}${t.line}${t.from ? ` from ${t.from}` : ''}${t.departs ? ` at ${t.departs}` : ''}${t.to ? ` and get off at ${t.to}` : ''}${t.stops ? `, ${t.stops} stop${t.stops === 1 ? '' : 's'}` : ''}`;
      }).join(', ') + '.';
    } else {
      how = `${{ walk: 'It is a walk', drive: 'It is a drive', bicycle: 'It is a ride by bike', transit: 'It is a walk' }[r.mode] || 'It is'} of ${r.distance}.`;
    }
    return `${stop.name} is about ${routeTime(r)} away. ${how}${when.arrive ? ` You will be there around ${when.arrive}.` : ''}`;
  }
  const saidBubble = (text) => `<div class="gm-said"><span class="gm-bell">${icon('bell')}</span><div><span class="gm-who">BellBot</span><p>${esc(text)}</p>
      <button class="gm-read" data-act="gmRead">${icon('volume-2')}Read aloud</button></div></div>`;
  const privacy = (m) => {
    const source = mapSource(m);
    return `<p class="gm-privacy">${icon('map')}Places and routes from ${source}${source === 'OpenStreetMap' ? ', open map data' : ''}. Only your search leaves the hotel, never your name or booking.</p>`;
  };
  const sheetHead = (back, title) => `<div class="sheet-head">${back ? `<button class="btn btn-plain left" data-act="gmBack">${icon('chevron-left')}Results</button>` : '<span></span>'}
      <span class="sheet-title">${esc(title)}</span><button class="btn btn-plain right" data-act="closeMap" style="font-weight:600">Done</button></div>`;

  /** The job's answer the sheet was opened for (concierge.show), once it has arrived: read live from its chat line. */
  const mapAnswer = (m) => {
    const l = m.answerId != null && S.chat?.lines.find((x) => x.id === m.answerId);
    return l && l.answered && l.text ? l.text : '';
  };
  /** BellBot's answer beside the map, large enough to read while it is spoken. */
  const answerBubble = (text) => `<div class="gm-said gm-answer" aria-live="polite"><span class="gm-bell">${icon('bell')}</span><div><span class="gm-who">BellBot found</span><p>${esc(text)}</p>
      <button class="gm-read" data-act="gmRead">${icon('volume-2')}Read aloud</button></div></div>`;
  /** What the place is, from the fields we have: category, OSM cuisine, then whether it is open now. */
  const placeKind = (stop) => {
    const open = stop.openNow === undefined ? '' : stop.openNow ? '<span class="gm-open">Open now</span>' : '<span class="gm-closed">Closed now</span>';
    const what = [stop.category, stop.cuisine].filter(Boolean).map(esc).join(' · ');
    return `<p class="gm-kind">${icon(stop.icon || 'map-pin')}<span>${what}${what && open ? ' · ' : ''}${open}</span></p>`;
  };

  function gmRoutePanel(m, stop) {
    leadWithTransit(m, stop);
    const mode = mapMode(m);
    const st = routeState(m, stop);
    const r = st.status === 'ready' ? st.data : null;
    const answer = mapAnswer(m);
    const known = (k) => m.routes?.[`${stop.id}|${k}`]?.data;
    const tabs = GM_MODES.map(([k, ic, word]) => {
      const d = known(k);
      return `<button class="chip ${k === mode ? 'on' : ''}" data-act="gmMode" data-mode="${k}" aria-pressed="${k === mode}">${icon(ic)}${word}${d ? ` · ${esc(routeTime(d))}` : ''}</button>`;
    }).join('');
    const rides = r?.mode === 'transit' ? r.steps.map((s) => (s.transit ? lineBadge(s.transit) : `<span class="gm-walk-chip">${icon('footprints')}</span>`)).join(`<span class="gm-chev">${icon('chevron-right')}</span>`) : '';
    let body;
    if (r) {
      const when = routeClock(r);
      const qr = phoneQR(r);
      const opens = r.mapsName || linkName(r.mapsUri);
      // BellBot's own answer when the guest asked for this very route; otherwise its spoken summary.
      m.speech = answer || (m.said && m.saidRoute === `${stop.id}|${mode}` ? m.said : spokenRoute(r, stop));
      body = `<div class="gm-summary"><p><b class="gm-big">${esc(routeTime(r))}</b><span class="gm-dist">${esc(r.distance)}</span></p>
          <span class="gm-sub">${esc(MODE_WORD[r.mode] || 'Walk')} from ${esc(G.originName)}${when.arrive ? ` · ${r.mode === 'transit' && when.leave ? `leave ${esc(when.leave)}, ` : ''}arrive around ${esc(when.arrive)}` : ''}</span>
          ${rides ? `<div class="gm-rides">${rides}</div>` : ''}
          ${mode === 'transit' && m.ledTransit ? `<span class="gm-sub">On foot it is ${esc(routeTime(m.ledTransit))} (${esc(m.ledTransit.distance)}), so the tram comes first.</span>` : ''}</div>
        ${mode === 'walk' && m.longWalk ? longWalkNote(m.longWalk) : ''}
        ${answer ? '' : saidBubble(m.speech)}
        <div class="gm-actions"><a class="gm-btn primary" href="${esc(r.mapsUri)}" target="_blank" rel="noopener noreferrer">${icon(r.mode === 'transit' && opens !== 'Google Maps' ? 'clock' : 'navigation')}${r.mode === 'transit' && opens !== 'Google Maps' ? 'Open the timetable' : `Open in ${esc(opens)}`}</a></div>
        ${qr ? `<div class="gm-phone">${qr}<div><b>Take these directions with you</b><span class="gm-sub">Point your phone camera here. The ${r.mode === 'transit' ? 'connection' : 'route'} opens in ${esc(opens)} on your phone.</span></div></div>` : ''}
        <p class="gm-section">Step by step</p>
        ${gmRouteSteps(r, stop)}
        ${mode === 'walk' && opens === 'Google Maps' ? '<p class="gm-note">Google’s walking directions are in beta and may miss sidewalks or footpaths.</p>' : ''}
        ${(r.warnings || []).map((w) => `<p class="gm-note">${esc(w)}</p>`).join('')}`;
    } else if (st.status === 'failed') {
      m.speech = answer;
      body = `${saidBubble(`I couldn’t find a ${MODE_WORD[mode]?.toLowerCase() || ''} route to ${stop.name} just now. ${st.error || ''} Reception can help too.`.replace(/\s+/g, ' '))}`;
    } else {
      m.speech = answer;
      body = `<div class="gm-skel" aria-label="BellBot is finding a route"><i></i><i></i><i></i></div>`;
    }
    return `${sheetHead(true, 'Directions')}
      <div class="gm-scroll" data-keep-scroll="gm-route">
        <h1 class="large-title gm-title">${esc(stop.name)}</h1>
        ${placeKind(stop)}${stop.address ? `<p class="gm-from">${icon('map-pin')}${esc(stop.address)}</p>` : ''}
        ${answer ? answerBubble(answer) : ''}
        <div class="gm-modes" role="group" aria-label="Travel mode">${tabs}</div>
        ${body}${privacy(m)}</div>`;
  }

  function gmListPanel(m, matches, selected) {
    const loading = m.places?.status === 'loading';
    const query = (m.action.value || '').trim();
    const rows = loading ? '<div class="gm-skel" aria-label="BellBot is searching"><i></i><i></i><i></i></div>' : matches.map((s, i) => {
      const on = selected && s.id === selected.id;
      const open = s.openNow === undefined ? '' : s.openNow ? '<span class="gm-open">Open now</span>' : '<span class="gm-closed">Closed now</span>';
      return `<div class="gm-row ${on ? 'on' : ''}" role="button" tabindex="0" data-act="pickStop" data-id="${esc(s.id)}" aria-current="${on}">
        <span class="gm-lead">${icon(s.icon)}<i>${i + 1}</i></span>
        <div class="gm-row-body"><b>${esc(s.name)}</b><span class="gm-sub">${esc(distanceLabel(s.meters))} from the hotel${open ? ' · ' : ''}${open}</span>
          <span class="gm-sub">${esc([s.category, s.address?.split(',')[0]].filter(Boolean).join(' · '))}</span>
          ${on ? `<div class="gm-actions"><button class="gm-btn primary" data-act="gmDirections" data-id="${esc(s.id)}">${icon('signpost')}Directions</button>
            ${s.mapsUri ? `<a class="gm-btn" href="${esc(s.mapsUri)}" target="_blank" rel="noopener noreferrer">${icon('arrow-up-right')}${esc(linkName(s.mapsUri))}</a>` : ''}</div>` : ''}</div>
        ${on ? '' : `<button class="gm-go" data-act="gmDirections" data-id="${esc(s.id)}" aria-label="Directions to ${esc(s.name)}">${icon('signpost')}</button>`}</div>`;
    }).join('') || saidBubble(m.places?.error || `I couldn’t find ${query || 'anything'} near the hotel on the map. Reception may know more.`);
    m.speech = mapAnswer(m) || m.said || '';
    return `${sheetHead(false, 'Around the hotel')}
      <div class="gm-scroll" data-keep-scroll="gm-list">
        <h1 class="large-title gm-title">${esc(query ? query[0].toUpperCase() + query.slice(1) : 'Nearby')}</h1>
        <p class="gm-from">${icon('bed-double')}${loading ? 'Searching near the hotel…' : `${matches.length} place${matches.length === 1 ? '' : 's'} near ${esc(G.hotelName)}, closest first`}</p>
        ${mapAnswer(m) ? answerBubble(mapAnswer(m)) : m.said && !loading ? saidBubble(m.said) : ''}
        <div class="gm-list">${rows}</div>${privacy(m)}</div>`;
  }

  function gmapsSheet(m, found, picked) {
    // While the server searches, the bundled guide's matches are not shown: the list waits for the real results.
    const matches = m.places?.status === 'loading' ? [] : found;
    const selected = matches.length ? picked : undefined;
    const routing = !!selected?.live && (m.walking || m.action.kind === 'navigate');
    if (routing) leadWithTransit(m, selected);
    const st = routing ? routeState(m, selected) : null;
    const r = st?.status === 'ready' ? st.data : null;
    // What the map shows; the post-render hook draws it over the map tiles.
    m.view = routing
      ? { places: [selected.location], selected: 0, path: r?.path || [], label: selected.name }
      : { places: matches.map((s) => s.location), selected: Math.max(0, matches.indexOf(selected)), path: [] };
    return `<div class="overlay"><div class="sheet tall gm" role="dialog" aria-label="Places and directions"><div class="gm-body">
      <section class="gm-panel">${routing ? gmRoutePanel(m, selected) : gmListPanel(m, matches, selected)}</section>
      <div class="gm-map" id="gmMap" role="img" aria-label="Map${routing ? ` of the route to ${esc(selected.name)}` : ' of the results'}"><canvas></canvas>
        <span class="gm-attrib">© OpenStreetMap contributors</span></div>
    </div></div></div>`;
  }

  /* The map: OpenStreetMap tiles (fetched by the server, which the iPad's page can reach) in Web Mercator,
     with the hotel, the numbered places and the route drawn on top. Tiles are kept for the page's life. */
  const TILE = 256;
  const tileImages = new Map(); // "z/x/y" → HTMLImageElement, or 'loading' / 'failed'
  const worldPx = (p, z) => {
    const s = TILE * 2 ** z, sin = Math.sin(p.lat * Math.PI / 180);
    return [(p.lng + 180) / 360 * s, (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * s];
  };
  /** The zoom and centre that fit every point in a w×h box with room for the pins. */
  function fitView(points, w, h) {
    for (let z = 17; z >= 3; z--) {
      const px = points.map((p) => worldPx(p, z));
      const xs = px.map((q) => q[0]), ys = px.map((q) => q[1]);
      if (Math.max(...xs) - Math.min(...xs) <= w - 90 && Math.max(...ys) - Math.min(...ys) <= h - 110) {
        return { z, cx: (Math.max(...xs) + Math.min(...xs)) / 2, cy: (Math.max(...ys) + Math.min(...ys)) / 2 - 12 };
      }
    }
    const [cx, cy] = worldPx(G.origin, 3);
    return { z: 3, cx, cy };
  }

  function syncGoogleMap(layer) {
    const el = layer.querySelector('#gmMap');
    const m = S.chat?.map;
    if (!el || !m?.view) return;
    const canvas = el.querySelector('canvas');
    const view = drawAreaMap(canvas, m.view);
    if (!view) return;
    // Fetch the tiles this view still lacks, then draw again.
    const missing = view.tiles.filter((t) => !tileImages.has(t.key));
    if (!missing.length) return;
    for (const t of missing) tileImages.set(t.key, 'loading');
    serverPost('/api/maps/tiles', { z: view.z, tiles: missing.map((t) => [t.x, t.y]) }, 15000)
      .then((d) => Promise.all(d.tiles.map((t) => new Promise((res) => {
        const img = new Image();
        img.onload = () => { tileImages.set(`${view.z}/${t.x}/${t.y}`, img); res(); };
        img.onerror = () => { tileImages.set(`${view.z}/${t.x}/${t.y}`, 'failed'); res(); };
        img.src = t.image;
      }))))
      .catch(() => {})
      .finally(() => {
        for (const t of missing) if (tileImages.get(t.key) === 'loading') tileImages.set(t.key, 'failed');
        const now = document.getElementById('gmMap')?.querySelector('canvas');
        if (now && S.chat?.map === m) drawAreaMap(now, m.view);
      });
  }

  /** Draws the view; returns its zoom and the tiles it covers, so the caller can fetch the missing ones. */
  function drawAreaMap(canvas, v) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return null;
    canvas.width = w * dpr; canvas.height = h * dpr;
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    ctx.fillStyle = '#EFEDE6'; ctx.fillRect(0, 0, w, h);
    const { z, cx, cy } = fitView([G.origin, ...v.places, ...v.path], w, h);
    const left = cx - w / 2, top = cy - h / 2;
    const tiles = [];
    for (let x = Math.floor(left / TILE); x <= Math.floor((left + w) / TILE); x++) {
      for (let y = Math.floor(top / TILE); y <= Math.floor((top + h) / TILE); y++) {
        const key = `${z}/${x}/${y}`, img = tileImages.get(key);
        tiles.push({ key, x, y });
        if (img instanceof HTMLImageElement) ctx.drawImage(img, x * TILE - left, y * TILE - top, TILE, TILE);
      }
    }
    // A light paper wash keeps BellBot's palette and lets the route and pins stand out.
    ctx.fillStyle = 'rgba(250,247,240,.28)'; ctx.fillRect(0, 0, w, h);
    const pr = (p) => { const [x, y] = worldPx(p, z); return [x - left, y - top]; };
    if (v.path.length > 1) {
      const line = (color, width) => { ctx.beginPath(); v.path.forEach((p, i) => ctx[i ? 'lineTo' : 'moveTo'](...pr(p)));
        ctx.strokeStyle = color; ctx.lineWidth = width; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.stroke(); };
      line('#fff', 10); line('#1F6F5C', 6);
    }
    const [hx, hy] = pr(G.origin);
    ctx.fillStyle = 'rgba(143,245,230,.45)'; ctx.beginPath(); ctx.arc(hx, hy, 20, 0, 7); ctx.fill();
    ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(hx, hy, 11, 0, 7); ctx.fill();
    ctx.fillStyle = '#1A3029'; ctx.beginPath(); ctx.arc(hx, hy, 8.5, 0, 7); ctx.fill();
    ctx.fillStyle = '#fff'; ctx.font = '700 10px Inter, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText('H', hx, hy + .5);
    v.places.forEach((p, i) => {
      const [x, y] = pr(p), big = i === v.selected ? 1.25 : 1;
      ctx.fillStyle = i === v.selected ? '#1A4A3B' : '#2F8F7A';
      ctx.beginPath(); ctx.arc(x, y - 16 * big, 11 * big, Math.PI * 0.85, Math.PI * 2.15); ctx.lineTo(x, y); ctx.closePath(); ctx.fill();
      ctx.fillStyle = '#fff'; ctx.font = `600 ${Math.round(11 * big)}px Inter, sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(String(i + 1), x, y - 16 * big);
      // One place with its route: its name beside the pin, so the map says where it goes.
      if (v.label && i === v.selected) {
        ctx.font = '600 14px Inter, sans-serif';
        const tw = ctx.measureText(v.label).width, bx = Math.min(x + 18, w - tw - 28), by = y - 44;
        ctx.fillStyle = 'rgba(26,74,59,.18)'; ctx.beginPath(); ctx.roundRect(bx + 1, by + 2, tw + 20, 28, 14); ctx.fill();
        ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.roundRect(bx, by, tw + 20, 28, 14); ctx.fill();
        ctx.fillStyle = '#1A4A3B'; ctx.textAlign = 'left'; ctx.fillText(v.label, bx + 10, by + 14.5);
      }
    });
    return { z, tiles };
  }

  function mapSheet() {
    const m = S.chat.map;
    const query = m.action.value || '';
    const matches = mapMatches(m);
    const picked = matches.find((s) => s.id === m.selection);
    const selected = picked || matches[0];
    if (m.places?.status === 'loading' || selected?.live) return gmapsSheet(m, matches, selected);
    const showsRoute = m.action.kind === 'navigate' || m.walking;
    const mode = mapMode(m);
    // A list of places until the guest picks one (or there is only one, or directions were asked for one place).
    const detail = !!picked || matches.length === 1;
    const srv = detail && showsRoute && selected?.live ? routeState(m, selected) : null;
    const srvRoute = srv?.status === 'ready' ? srv.data : null;
    const canRequestRoute = !localOnly() && !(S.models?.forcedOffline ?? S.info.forcedOffline) && navigator.onLine;
    const online = /^https?:$/.test(location.protocol) && canRequestRoute;
    const nativeRoute = location.protocol === 'file:' && N.backend === 'native' && canRequestRoute;
    const live = online && m.live?.status === 'ready';
    const livePlaces = !!matches[0]?.live; // Google Places results (server key) instead of the hotel's guide
    const jsRoute = !selected?.live && live && m.live.request === selected?.id && m.live.route;
    const route = srvRoute
      ? { legs: [{ steps: srvRoute.steps.map((s) => ({ instructions: s.instruction })) }], localizedValues: { duration: srvRoute.duration, distance: srvRoute.distance }, warnings: srvRoute.warnings }
      : jsRoute;
    const routeFailed = srv ? srv.status === 'failed' : live && m.live.request === selected?.id && m.live.routeError;
    let directions = '', routeLink = '';
    if (detail && showsRoute) {
      const steps = route ? (route.legs || []).flatMap((leg) => (leg.steps || []).map((step) => step.instructions).filter(Boolean)) : selected.directions;
      const finding = srv ? srv.status === 'loading' : live && !routeFailed;
      const heading = route ? `${MODE_WORD[mode] || 'Walk'} from ${G.originName}` : finding ? 'Finding a route…' : selected.live ? 'Directions unavailable' : `Walking route from ${G.originName}`;
      const navigation = new URL('https://www.google.com/maps/dir/');
      navigation.search = new URLSearchParams({ api: '1', origin: `${G.origin.lat},${G.origin.lng}`,
        destination: `${selected.location.lat},${selected.location.lng}`, travelmode: { walk: 'walking', transit: 'transit', drive: 'driving', bicycle: 'bicycling' }[mode], dir_action: 'navigate' });
      const handoff = srvRoute?.mapsUri || navigation.href;
      directions = `<section class="route-card"><p class="route-head" aria-live="polite">${icon(mode === 'transit' ? 'tram-front' : 'footprints')}${esc(heading)}</p>
        ${routeFailed ? `<p class="sample-note">${esc(srv?.error || 'Google directions are unavailable.')}${selected.live ? '' : ' Showing the hotel’s saved directions.'}</p>` : ''}
        ${(route || (!live && !srv) || routeFailed) && steps.length ? `<ol class="route-steps">${steps.map((d, i) => `<li><span class="n">${i + 1}</span><span>${esc(d)}</span></li>`).join('')}
          <li class="arrive"><span class="n">${icon('flag')}</span><span>Arrive at ${esc(selected.name)}</span></li></ol>` : ''}
        ${route && mode === 'walk' ? '<p class="sample-note">Google’s walking routes are in beta and may omit sidewalks or pedestrian paths.</p>' : ''}
        ${route ? (route.warnings || []).map((warning) => `<p class="sample-note">${esc(warning)}</p>`).join('') : ''}</section>`;
      if (online) routeLink = `<a class="tbtn secondary" href="${esc(handoff)}" target="_blank" rel="noopener noreferrer">${icon('arrow-up-right')}<span>Continue in Google Maps</span></a>`;
    }
    const distance = (s) => (s.meters >= 1000 ? (s.meters / 1000).toFixed(1) + ' km' : (s.live ? Math.round(s.meters / 10) * 10 : s.meters) + ' m');
    const walkText = (s) => `${s.minutes} min walk · ${distance(s)}`;
    // Live places carry only Google's open-now flag; the guide's stops carry sample hours, ratings and prices.
    const openState = (s) => (s.live ? (s.openNow === undefined ? null : { open: s.openNow, text: s.openNow ? 'Open now' : 'Closed now' }) : G.openNow(s));
    const placeMeta = (s) => {
      const o = openState(s);
      return `${o ? `<span class="${o.open ? 'open' : 'closed'}">${esc(o.text)}</span>` : ''}${s.rating ? `<span>${icon('star', 'star')}${s.rating.toFixed(1)}</span>` : ''}${s.priceText ? `<span>${esc(s.priceText)}</span>` : ''}`;
    };
    const sampleNote = livePlaces ? '<p class="sample-note">Places from the live map.</p>' : '<p class="sample-note">Hours, prices and ratings are sample details for this demo.</p>';
    let side, foot, title;
    if (!selected) {
      const searching = m.places?.status === 'loading';
      title = searching ? 'Searching…' : 'No places found';
      side = searching ? `<div class="tcard empty-card">${icon('map-pin')}<p class="card-title">Searching the map for “${esc(query)}”…</p></div>`
        : `<div class="tcard empty-card">${icon('map-pin')}<p class="card-title">No local matches for “${esc(query)}”</p>
        <p class="card-text">The hotel’s guide covers central Basel. Ask BellBot for Basel SBB, the Kunstmuseum, cafés or pharmacies.</p></div>`;
      foot = `<span class="spacer"></span>${tbtn('primary', 'closeMap', 'Done', 'check')}`;
    } else if (!detail) {
      title = query ? `${esc(capital(query))} nearby` : m.action.kind === 'navigate' ? 'Where to?' : 'Around the hotel';
      side = `<p class="list-note">${matches.length} places · walking times from ${esc(G.hotelName)}</p>
        ${matches.map((s) => `<button class="place-card" data-act="pickStop" data-id="${esc(s.id)}">${tile(s.kind || 'live', s.icon)}
          <span class="pc-main"><span class="pc-name">${esc(s.name)}</span><span class="pc-sub">${esc(s.category)} · ${walkText(s)}</span>
          <span class="pc-meta">${placeMeta(s)}</span></span>${icon('chevron-right', 'pc-go')}</button>`).join('')}
        ${sampleNote}`;
      foot = `<span class="spacer"></span>${tbtn('primary', 'closeMap', 'Done', 'check')}`;
    } else {
      const o = openState(selected);
      const walk = route ? esc([route.localizedValues?.duration, route.localizedValues?.distance].filter(Boolean).join(' · ')) : walkText(selected);
      title = showsRoute ? (mode === 'walk' ? 'Walking directions' : 'Directions') : esc(selected.category);
      side = `<div class="place-detail">${tile(selected.kind || 'live', selected.icon, 'hero')}
        <div><h2 class="pd-title">${esc(selected.name)}</h2><p class="pd-sub">${esc(selected.category)} · ${G.originName} ${icon('arrow-right', 'inline')} ${walk}</p></div>
        <div class="pd-chips">${o ? `<span class="tchip ${o.open ? 'good' : 'warn'}">${icon('clock')}${esc(o.text)}</span>` : ''}
          ${selected.rating ? `<span class="tchip">${icon('star', 'star')}${selected.rating.toFixed(1)}</span>` : ''}${selected.priceText ? `<span class="tchip">${icon('banknote')}${esc(selected.priceText)}</span>` : ''}</div>
        ${showsRoute ? directions : selected.live ? `${selected.address ? `<p class="pd-blurb">${esc(selected.address)}</p>` : ''}
          <div class="facts"><div class="fact">${icon('footprints')}<div><b>${selected.minutes} min</b><span>on foot</span></div></div>
            <div class="fact">${icon('route')}<div><b>${distance(selected)}</b><span>from the hotel</span></div></div></div>`
        : `<p class="pd-blurb">${esc(selected.blurb || '')}</p>
          <div class="facts"><div class="fact">${icon('footprints')}<div><b>${selected.minutes} min</b><span>on foot</span></div></div>
            <div class="fact">${icon('route')}<div><b>${distance(selected)}</b><span>from the hotel</span></div></div>
            <div class="fact">${icon('clock')}<div><b>${esc(selected.hoursText)}</b><span>sample hours</span></div></div></div>`}
        ${sampleNote}</div>`;
      foot = `${matches.length > 1 ? backButton('placesBack', '', 'All places') : ''}<span class="spacer"></span>
        ${nativeRoute && !selected.live ? tbtn('secondary', 'googleRoute', 'Google walking route', 'navigation', `data-id="${esc(selected.id)}"`) : ''}${routeLink}
        ${showsRoute ? tbtn('primary', 'closeMap', 'Done', 'check') : tbtn('primary', 'walk', mode === 'walk' ? 'Show the way' : 'Directions', 'footprints')}`;
    }
    const routeStop = detail && showsRoute && selected?.path ? selected : null;
    const pins = matches.filter((s) => s.path).map((s) => {
      const end = s.path[s.path.length - 1], on = detail && selected && s.id === selected.id;
      return `<button class="map-pin k-${s.kind} ${on ? 'on' : ''}" style="left:${end.x}%;top:${end.y}%" data-act="pickStop" data-id="${esc(s.id)}" aria-label="${esc(s.name)}"><span>${icon(s.icon)}</span>${on ? `<em>${esc(s.name)}</em>` : ''}</button>`;
    }).join('');
    const you = `<span class="you-dot" style="left:${G.hotel.x}%;top:${G.hotel.y}%" role="img" aria-label="You are here: ${G.hotelName}, ${G.originName}"><em>You are here</em></span>`;
    const labels = G.mapLabels.map(([t, x, y, k]) => `<span class="cm-label ${k}" style="left:${x}%;top:${y}%">${esc(t)}</span>`).join('');
    const plan = `<div class="city-map">${G.mapSVG(routeStop)}${labels}${pins}${you}</div>`;
    const mapLabel = live ? 'Google Maps' : online && (!m.live || m.live.status === 'loading') ? 'Loading Google Maps…' : 'Offline city guide · North up';
    return touchSheet({ label: 'Places', eyebrow: `${icon('map')}${livePlaces ? 'Around the hotel' : 'Central Basel'}`, title, close: closeButton('closeMap'), cls: 'places', keep: 'map-sheet',
      body: `<div class="places-body"><div class="places-map"><div class="map-fill" ${online ? 'id="googleMapSlot"' : ''}>${live || livePlaces ? '' : plan}</div>
          <span class="map-badge">${icon('map')}${mapLabel}</span></div>
        <div class="places-side" data-keep-scroll="map">${side}</div></div>`,
      foot });
  }

  /* ------------------------------------------------------------ editor + history sheets */
  function editorSheet() {
    const c = S.chat;
    const m = selectedModel();
    const sendLabel = c.working ? 'Cancel' : (m && m.cloud ? 'Send to Keera' : 'Send');
    const disabled = !c.working && (!c.draft.trim() || !['idle', 'standby'].includes(c.voice.state));
    const title = c.voiceDraft ? 'Review transcript' : 'Type a message';
    return touchSheet({ label: title, eyebrow: 'Message BellBot', title, close: closeButton('closeEditor'), cls: 'paper compact',
      body: `<textarea class="composer" id="guestDraft" rows="3" placeholder="Message BellBot">${esc(c.draft)}</textarea>`,
      foot: `<span class="spacer"></span><button class="tbtn ${c.working ? 'secondary' : 'primary'} wide" data-act="${c.working ? 'cancel' : 'send'}" id="guestSend" ${disabled ? 'disabled' : ''}>${icon(c.working ? 'x' : 'arrow-up')}<span>${sendLabel}</span></button>` });
  }

  function historySheet() {
    const c = S.chat;
    const rows = c.lines.map((l) => `<div class="msg ${l.guest ? 'guest' : ''}${l.aside ? ' aside' : ''}"><span class="who">${l.guest ? (l.aside ? 'Background' : 'You') : 'BellBot'}</span><span class="msg-text" style="user-select:text">${esc(l.text)}</span>
      ${l.action || !l.guest ? `<div class="msg-actions">${l.action ? `<button class="tbtn primary small" data-act="historyAction" data-id="${l.id}">${icon(ACTION_ICON[l.action.kind] || 'arrow-up-right')}<span>${esc(buttonTitle(l.action))}</span></button>` : ''}
      ${!l.guest ? `<button class="tbtn secondary small" data-act="historyRead" data-id="${l.id}" ${!canSubmit() && !isPlayback() ? 'disabled' : ''}>${icon('volume-2')}<span>${isPlayback() ? 'Stop playback' : 'Read aloud'}</span></button>` : ''}</div>` : ''}</div>`).join('');
    return touchSheet({ label: 'Conversation', eyebrow: 'BellBot', title: 'Conversation', back: backButton('closeHistory', '', 'Back to BellBot'), close: '', cls: 'paper', keep: 'history-sheet',
      body: c.lines.length ? `<div class="history-list" data-keep-scroll="history">${rows}</div>` : '<p class="card-text muted">Your conversation will appear here.</p>' });
  }

  /* ------------------------------------------------------------ menus */
  function modelPickerItems() {
    const m = S.models;
    return m.models.filter((x) => !x.cloud || !localOnly()).map((x) => `<button data-act="pickModel" data-id="${esc(x.id)}" ${x.available ? '' : 'disabled'}>
      <span class="check">${x.id === m.selected ? icon('check') : ''}</span><span class="grow">${esc(x.pickerLabel)}</span></button>`).join('');
  }

  function menuView() {
    const { kind, x, y, alignRight } = S.menu;
    let items = '';
    if (kind === 'model' || kind === 'picker') {
      items = modelPickerItems();
      if (kind === 'model') {
        const m = S.models;
        items += '<div class="sep"></div>';
        if (!localOnly()) {
          items += `<button data-act="refreshModels" ${m.refreshing || m.forcedOffline ? 'disabled' : ''}><span class="check"></span><span class="grow">${m.refreshing ? 'Refreshing Keera models…' : 'Refresh Keera models'}</span></button>`;
          if (m.error) items += `<div class="menu-note">${esc(m.error)}</div>`;
        }
        items += `<button data-act="present" data-screen="modelTest"><span class="check">${icon('circle-play')}</span><span class="grow">Test selected model</span></button>
          <button data-act="present" data-screen="voiceModels"><span class="check">${icon('audio-waveform')}</span><span class="grow">Voice models</span></button>`;
      }
    } else if (kind === 'guest') {
      const c = S.chat;
      const dis = canSubmit() ? '' : 'disabled';
      const item = (act, ic, label, extra = '') => `<button data-act="${act}" ${extra}><span class="check">${icon(ic)}</span><span class="grow">${label}</span></button>`;
      const visitor = isVisitor(); // no stay: no dashboard, ride or stay; Check in instead
      items = (visitor ? '' : item('showDashboard', 'bed-double', 'Stay and car dashboard'))
        + item('exploreMap', 'map', 'Explore the map', dis)
        + item('prepare', 'map-pin', 'Find nearby places', `${dis} data-kind="nearby"`)
        + item('prepare', 'signpost', 'Get directions', `${dis} data-kind="directions"`)
        + (visitor ? item('visitorCheckIn', 'key-round', 'Check in')
          : item('prepare', 'car', 'Arrange a ride', `${dis} data-kind="ride"`) + item('viewStay', 'bed-double', 'View stay', dis))
        + '<div class="sep"></div>'
        + `<button data-act="toggleRead"><span class="grow">${N.backend === 'native' ? 'Read replies aloud' : 'Read voice replies aloud'}</span><span class="switch ${c.readVoiceReplies ? 'on' : ''}"></span></button>`
        + (localOnly() || S.info.forcedOffline ? '' : `<button data-act="toggleHotelSpeech" ${dis}><span class="grow">Send audio and reply text to hotel speech service</span><span class="switch ${c.voice.useHotelSpeech ? 'on' : ''}"></span></button>`)
        + '<div class="sep"></div>'
        + item('endSession', 'lock', 'End session');
    }
    const pos = alignRight ? `right:${x}px;top:${y}px` : `left:${x}px;top:${y}px`;
    return `<div class="menu-layer" data-act="closeMenu"><div class="menu" role="menu" style="${pos};--tint:var(--hotel-green)">${items}</div></div>`;
  }

  function openMenu(kind, anchor) {
    const r = anchor.getBoundingClientRect();
    const box = tablet.content.getBoundingClientRect();
    const right = r.left + r.width / 2 > box.left + box.width / 2;
    S.menu = { kind, y: r.bottom - box.top + 6, x: right ? box.right - r.right : r.left - box.left, alignRight: right };
    render();
  }

  /* ------------------------------------------------------------ dialogs and overlays */
  function dialog(title, message, actions) {
    return `<div class="overlay"><div class="dialog" role="alertdialog" aria-label="${esc(title)}"><div class="dialog-text">
      <p class="headline">${esc(title)}</p>${message ? `<p class="footnote">${esc(message)}</p>` : ''}</div>
      <div class="dialog-actions">${actions}</div></div></div>`;
  }

  function overlays() {
    let out = '';
    if (S.screen === 'gate' && S.showingOptions) {
      const entry = (label, act, id) => `<button data-act="${act}" ${id ? `id="${id}"` : ''}>${label}</button>`;
      const arrival = !S.gate.checkedInGuest && !S.gate.recordUnavailable;
      let choices = '';
      if (arrival && !S.arrival.reservation) {
        // the browser has its own dev buttons and starts guests from the face screen
        if (N.backend === 'native') choices += entry('Use demo booking ML-2048', 'sampleBooking', 'skipBookingNumber') + entry('Start a selfie demo', 'startSelfie', 'startSelfieID');
      }
      if (arrival && S.arrival.reservation) {
        choices += entry('Change booking', 'startOver');
        if (S.arrival.stagedIDAvailable && !S.arrival.signedID) choices += entry('Use the signed ID on this iPad', 'stagedID');
      }
      if (!arrival && !S.gate.resetting) {
        choices += entry('Check in another guest', 'newArrival');
        if (S.gate.enrolled || S.gate.recordUnavailable || S.gate.deskRequired) choices += entry('Clear demo enrollment', 'askReset');
      }
      if (tabletPreview) choices += entry('Toggle browser preview tools', 'togglePreviewTools');
      // In a browser these two are the yellow dev buttons; the iPad reaches them here.
      if (N.backend === 'native') choices += entry('Chat as Alex Morgan', 'openSample', 'chatAsAlexMorgan') + entry('Operator setup', 'openSetup', 'operatorSetup');
      choices += entry('Close', 'closeGuideOptions');
      out += dialog('Check-in options', '', choices);
    }
    if (S.screen === 'gate' && S.showingHelp) {
      out += dialog('Call the hotel', `BellBot looks after arrivals while nobody is at the front desk. Call the hotel team on ${HOTEL_PHONE} and have your booking reference ready; they can help you check in.`,
        '<button data-act="closeHelp">Return to check-in</button>');
    }
    if (S.screen === 'gate' && S.confirmingReset) {
      out += dialog('Delete the enrolled guest’s face template?', '',
        '<button class="btn-danger" data-act="erase">Delete enrollment</button><button data-act="cancelReset">Cancel</button>');
    }
    if (S.dialog) out += dialog(S.dialog.title, S.dialog.message, S.dialog.actions);
    if (S.screen === 'concierge') {
      const c = S.chat;
      if (S.sheet) out += reservationSheet();
      else if (c.indoor) out += indoorPanel();
      else if (c.map) out += mapSheet();
      else if (c.showingEditor) out += editorSheet();
      else if (c.showingHistory) out += historySheet();
    }
    if (S.menu) out += menuView();
    if (S.devSheet) out += S.devSheet;
    return out;
  }

  /* ------------------------------------------------------------ operator setup: ModelSelectionSetup */
  function setupPage() {
    const s = S.setup;
    const st = s.status || {};
    const busy = !!s.authenticating;
    const dev = N.backend === 'dev';
    const group = (title, rows, foot) => `<div class="group"><div class="group-title">${title}</div><div class="group-card">${rows}</div>${foot ? `<div class="group-foot">${foot}</div>` : ''}</div>`;
    const rowEl = (inner) => `<div class="row">${inner}</div>`;
    const issuer = group('Signed demo IDs',
      rowEl(`<button class="btn-plain" data-act="issuerKey" ${busy ? 'disabled' : ''}>Choose hotel public key from Files</button>`)
      + (st.issuerStaged ? rowEl(`<button class="btn-plain" data-act="issuerKey" data-staged="1" ${busy ? 'disabled' : ''}>Use hotel key staged by USB</button>`) : '')
      + rowEl(`<span class="footnote">${esc(s.issuerStatus || (st.issuerInstalled ? 'Hotel public key installed. Replacing it invalidates existing stays.' : "Import the public.bellbotkey file from the hotel's issuer."))}</span>`));
    const eightB = group('Offline Apertus 8B',
      rowEl(`${icon(st.eightBInstalled ? 'circle-check' : 'hard-drive')}<span>${st.eightBInstalled ? 'Installed on this iPad' : st.eightBNote ? esc(st.eightBNote) : 'Not installed · 5.06 GB'}</span>`)
      + '<div data-download-rows></div>'
      + (s.importing ? rowEl(`<div style="flex:1;display:flex;flex-direction:column;gap:6px"><span>Importing and verifying · ${s.importProgress || 0}%</span><div class="bar"><i style="width:${s.importProgress || 0}%"></i></div></div>`) + rowEl('<button class="btn-plain" data-act="cancelImport">Cancel import</button>')
        : rowEl(`<button class="btn-plain" data-act="importEightB" ${busy ? 'disabled' : ''}>${st.eightBInstalled ? 'Replace GGUF from Files' : 'Import GGUF from Files'}</button>`))
      + (s.importError ? rowEl(`<span>${esc(s.importError)}</span>`) : ''),
      `Choose ${esc(st.eightBFile || 'apertus-v1.5-8b-text-q4_k_m.gguf')} from Files.`);
    const tests = group('Model tests', rowEl(`<button class="btn-plain" data-act="present" data-screen="modelTest" ${s.importing || busy ? 'disabled' : ''}>Choose a model to test</button>`));
    const keera = group('Keera API key',
      (st.keeraConfigured === undefined || st.keeraConfigured === null ? '' : rowEl(`${icon(st.keeraConfigured ? 'key-round' : 'key')}<span>${st.keeraConfigured ? (dev ? 'Key saved on the dev server' : 'Key saved on this iPad') : 'No key configured'}</span>`))
      + rowEl(`<input class="text-input" type="password" id="keeraKey" placeholder="Enter a new API key" autocomplete="off" autocapitalize="none" spellcheck="false" ${busy ? 'disabled' : ''}>`)
      + rowEl(`<button class="btn-plain" data-act="saveKey" ${busy ? 'disabled' : ''}>${st.keeraConfigured ? 'Replace key' : 'Save key'}</button>`)
      + (st.keeraConfigured ? rowEl(`<button class="btn-danger" data-act="askRemoveKey" ${busy ? 'disabled' : ''}>Remove key</button>`) : ''),
      dev ? 'The key is saved on the dev server, in the git-ignored .env at the repository root (mode 0600, other lines kept), and never returns to the page. The server loads that .env at start and uses a new key from the next request, without a restart.' : '');
    const speech = group('Hotel speech service',
      (st.speechHost ? rowEl(`${icon('audio-waveform')}<span>Saved service · ${esc(st.speechHost)}</span>`) : '')
      + rowEl(`<input class="text-input" id="speechAddress" placeholder="HTTPS service address" inputmode="url" autocapitalize="none" spellcheck="false" value="${esc(s.speechAddress)}" ${busy || dev ? 'disabled' : ''}>`)
      + rowEl(`<input class="text-input" type="password" id="speechToken" placeholder="Speech service access key" autocomplete="off" autocapitalize="none" ${busy || dev ? 'disabled' : ''}>`)
      + rowEl(`<button class="btn-plain" data-act="saveSpeech" ${busy || dev ? 'disabled' : ''}>Save speech service</button>`));
    const ui = group('Interface',
      `<button class="row" data-act="toggleWebUI" style="width:100%;text-align:left" ${dev ? 'disabled' : ''}><span class="grow">Use web UI (beta)</span><span class="switch ${st.webUI !== false ? 'on' : ''}"></span></button>`,
      dev ? 'On the iPad this switches between this web UI and the native SwiftUI screens.' : 'Off returns to the native SwiftUI screens.');
    // Demo guests: the same section in a browser and on the iPad (js/demo-guests.js).
    let demo = '';
    if (s.demoGuests) {
      const f = s.demoForm;
      const field = (k, ph, extra = '') => `<input class="text-input" data-demo="${k}" id="demoGuest_${k}" placeholder="${ph}" value="${esc(f[k] || '')}" autocomplete="off" spellcheck="false" ${busy ? 'disabled' : ''} ${extra}>`;
      const list = s.demoGuests.map((g) => rowEl(`<span class="grow"><span>${esc(g.guestName)}</span> <span class="mono footnote">${esc(g.reference)}</span>
          ${g.demo ? '<span class="demo-tag">Demo</span>' : '<span class="footnote">sample</span>'}${g.enrolled ? ' <span class="footnote">· face enrolled</span>' : ''}
          <br><span class="footnote">${esc(g.room)} · ${g.nights} ${g.nights === 1 ? 'night' : 'nights'}</span></span>
          ${g.demo ? `<button class="btn-plain" data-act="showDemoID" data-ref="${esc(g.reference)}" ${busy ? 'disabled' : ''}>Demo ID</button>` : ''}
          ${g.demo ? `<button class="btn-danger" data-act="removeDemoGuest" data-ref="${esc(g.reference)}" ${busy ? 'disabled' : ''}>Remove</button>` : ''}`)).join('');
      demo = group('Demo guests', list
        + rowEl(guestFormHTML('setup')),
        dev ? 'Demo guests live in this browser only. Adding one issues their demo ID (Demo ID: a QR card to print or show on a phone). They check in with their code or by scanning that card, then enroll their face. Removing one voids the ID and forgets their face enrollment.'
          : 'Demo guests live on this iPad only. Adding one issues their demo ID (a QR card to print). They check in with their code; at the ID step the iPad uses the demo ID it issued (it does not read the card) and enrolls their face without an ID portrait. Removing one voids the ID and forgets their face enrollment.');
    }
    if (s.idTest) return idTestPage(s.idTest);
    const idTestEntry = group('ID card verification', rowEl('<button class="btn-plain" data-act="openIdTest" id="openIdTest">Test ID card verification</button>'),
      'Scans one side of a specimen card. PaddleOCR reads it and Apertus 8B on this iPad checks it. Nothing is sent to the cloud.');
    return `<div class="page-head"><button class="btn btn-plain" data-act="closeSetup">Done</button><span class="headline">Operator setup</span><span style="width:44px"></span></div>
      <div class="page-body" data-keep-scroll="setup"><div class="inner">${idTestEntry}${demo}${dev ? issuer + eightB + tests + keera + speech + ui
        : group('More settings', rowEl(`<button class="btn-plain" data-act="present" data-screen="operatorSetup" ${busy ? 'disabled' : ''}>Hotel key, models, keys and speech</button>`))}
      ${s.status && s.message ? `<p class="body">${esc(s.message)}</p>` : ''}</div></div>`;
  }

  // Operator test: scan one side of an ID card, then the local Apertus 8B assessment (idtest.scan).
  function idTestPage(t) {
    const group = (title, rows, foot) => `<div class="group"><div class="group-title">${title}</div><div class="group-card">${rows}</div>${foot ? `<div class="group-foot">${foot}</div>` : ''}</div>`;
    const rowEl = (inner) => `<div class="row">${inner}</div>`;
    const busy = t.state === 'scanning' || t.state === 'assessing';
    const field = (k, ph, extra) => `<input class="text-input" data-idtest="${k}" placeholder="${ph}" value="${esc(t[k] || '')}" autocomplete="off" spellcheck="false" ${busy ? 'disabled' : ''} ${extra}>`;
    const r = t.result;
    const VERDICT = { consistent: ['circle-check', 'Consistent: the card matches'], needsReview: ['circle-alert', 'Needs review'], inconsistent: ['x', 'Inconsistent: the card does not match'] };
    const ISSUE = { nameMismatch: 'Name differs from the expected name', docNumberMismatch: 'Document number ending differs' };
    const kv = (k, v) => rowEl(`<span class="grow">${k}</span><span class="mono">${esc(v)}</span>`);
    let out = '';
    if (r) {
      out = group('Read from the card (PaddleOCR)',
        kv('Name', r.guestName) + kv('Document ending', '••••' + r.documentEnding) + kv('Portrait found', r.portrait ? 'Yes' : 'No')
        + kv('Checksums and dates', 'Valid'));
      const v = r.verdict && VERDICT[r.verdict];
      out += group('Assessment (Apertus 8B on this iPad)',
        t.state === 'assessing' ? rowEl(`<span>Checking against ${esc(r.expectedName)} · ••••${esc(r.expectedEnding)}…</span>`)
        : r.modelError ? rowEl(`${icon('circle-alert')}<span>${esc(r.modelError)}</span>`)
        : v ? rowEl(`${icon(v[0])}<span class="grow"><b>${v[1]}</b></span>${r.seconds != null ? `<span class="footnote">${r.seconds.toFixed(1)} s</span>` : ''}`)
          + (r.issues || []).map((i) => rowEl(`<span>${ISSUE[i] || esc(i)}</span>`)).join('')
          + (r.question ? rowEl(`<span class="footnote">${esc(r.question)}</span>`) : '')
          + kv('Compared with', `${r.expectedName} · ••••${r.expectedEnding}`) : '');
    }
    return `<div class="page-head"><button class="btn btn-plain" data-act="closeIdTest" ${busy ? 'disabled' : ''}>Back</button><span class="headline">Test ID card</span><span style="width:44px"></span></div>
      <div class="page-body" data-keep-scroll="idtest"><div class="inner">
      ${group('Expected holder (optional)', rowEl(field('guestName', 'Name, e.g. Alex Morgan', 'maxlength="60"') + field('documentEnding', 'Last 4 of document no.', 'maxlength="4" inputmode="numeric" style="max-width:220px"')),
        'Leave empty to check the card against what it says. Fill in to test a mismatch.')}
      ${group('Scan', rowEl(`<button class="btn-plain" data-act="idTestScan" id="idTestScan" ${busy ? 'disabled' : ''}>${t.state === 'scanning' ? 'Scanning…' : r ? 'Scan another card' : 'Scan ID card (photo side)'}</button>`))}
      ${t.error ? `<p class="body">${esc(t.error)}</p>` : ''}${out}</div></div>`;
  }
  async function idTestScan() {
    const t = S.setup && S.setup.idTest;
    if (!t) return;
    t.state = 'scanning'; t.error = ''; t.result = null; render();
    try {
      const r = await call('idtest.scan', { guestName: t.guestName || '', documentEnding: t.documentEnding || '' });
      if (r.status === 'cancelled') { t.state = 'idle'; t.result = null; }
      else { t.state = 'done'; t.result = r; }
    } catch (e) { t.state = 'idle'; t.error = errorText(e); }
    if (S.setup && S.setup.idTest === t) render();
  }

  async function loadSetup() {
    const setup = S.setup;
    if (!setup) return;
    try {
      setup.status = N.backend === 'dev' ? await call('operator.status') : {}; // the iPad's other settings are its native form
      setup.demoGuests = await call('operator.demoGuests').catch(() => null);
      if (setup.status.speechAddress) setup.speechAddress = setup.status.speechAddress;
    } catch (e) { setup.status = {}; setup.message = errorText(e); }
    if (S.setup === setup) render();
  }
  // The demo ID card the operator hands the guest: printable, or shown on a phone for the robot's camera.
  async function showDemoID(reference) {
    try {
      const c = await call('operator.demoIDCard', { reference });
      const until = new Date(c.expiresAt).toLocaleDateString('en-CH', { dateStyle: 'medium' });
      S.dialog = { title: 'Demo ID', message: '', actions: `<div class="demo-id-card" id="demoIDCard">
          <div class="demo-id-head"><span class="demo-tag">Demo</span><span>${esc(G.hotelName)} · demo issuer</span></div>
          <div class="demo-id-body">${window.BellBotQR.svg(c.token, 168)}
            <div><p class="demo-id-name">${esc(c.guestName)}</p><p class="mono">${esc(c.reference)}</p><p class="footnote">Valid until ${esc(until)}</p>
            <p class="footnote">Not an identity document.</p></div></div></div>
        <button data-act="printDemoID">Print</button><button data-act="closeDialog">Close</button>` };
    } catch (e) { S.setup.message = errorText(e); }
    render();
  }
  async function setupAction(method, args, done) {
    const s = S.setup;
    s.authenticating = true;
    s.message = '';
    render();
    try { const r = await call(method, args); s.message = (r && r.message) || ''; if (done) done(r); }
    catch (e) { s.message = errorText(e); }
    s.authenticating = false;
    await loadSetup();
  }

  /* ------------------------------------------------------------ session */
  const localOnly = () => S.info.localOnly || S.session?.localOnly;
  async function openConcierge(payload) {
    // Read before anything renders: a render saves the (new, empty) chat over the stored lines.
    const nativePast = N.backend !== 'native' ? null : payload && payload.restored ? nativeLines() : (dropNativeLines(), null);
    if (!S.tabletOpen) { call('session.end').catch(() => {}); return; }
    if (vci) vtrace('checkin.done', { step: 4 });
    vci = null;
    S.session = payload;
    S.chat = newChat();
    S.dash = { message: '', result: '', thinking: false, token: 0 };
    S.sheet = null;
    S.menu = null;
    visitVersion++;
    S.automaticArrival = false;
    S.screen = 'concierge';
    S.signIn = null;
    S.recognize.invite = ''; S.recognize.hello = '';
    const greeting = S.recognize.greeting;
    S.recognize.greeting = null;
    // Face-authenticated: opened by face recognition (it leaves a greeting) or after a face scan in this visit.
    const faceKind = payload.sampleChat || payload.visitor ? null : greeting ? 'recognized' : pendingFaceAuth;
    const listen = !!payload.visitor && visitorListen;
    visitorListen = false;
    if (payload.visitor) chatActiveAt = Date.now();
    payload.faceAuth = faceKind;
    pendingFaceAuth = null;
    const keyWait = keyAfterFaceCheck;
    keyAfterFaceCheck = null;
    const keyReason = !faceKind ? null
      : keyWait && keyWait.until > Date.now() && keyWait.reference === payload.guest?.bookingReference ? keyWait.reason
        : faceKind === 'checkIn' ? 'checkIn' : null;
    if (greeting) S.chat.lines.push(line(false, greeting.text, greeting.action));
    // The browser backend keeps the conversation on the server (its turn journal): after a reload the chat comes back
    // as it was, and the jobs it started keep working.
    const [models, voice, past] = await Promise.all([call('models.list').catch(() => null), call('voice.status').catch(() => null),
      N.backend === 'dev' ? call('concierge.transcript').catch(() => null) : nativePast]);
    if (S.session !== payload) return;
    if (past && Array.isArray(past.lines) && past.lines.length) {
      S.chat.lines = past.lines.map((l) => ({ ...line(!!l.guest, String(l.text || '')), aside: !!l.aside, spoken: !!l.spoken,
        ...(l.jobId ? { jobId: l.jobId, answered: !!l.answered } : {}) })).concat(S.chat.lines);
    }
    S.models = models;
    Object.assign(S.chat.voice, voice);
    render();
    if (keyReason) printRoomKey(keyReason);
    else if (greeting) play(greeting.text);
    else if (listen) toggleRecording(); // the visitor tapped the mic (or pressed Space): the mic opens at once
  }
  function clearGuestUI() {
    visitVersion++;
    S.automaticArrival = false;
    S.arrival = { reservation: null, check: { state: 'idle' } };
    S.stayConfirmed = null;
    S.setupFrom = null;
    cancelAnimationFrame(simulated);
    if (S.chat?.indoor) sceneCall('goTo', 'dock');
    lastPose = null;
    if (S.chat) S.chat.token++;
    if (S.dash) S.dash.token++;
    S.session = null; S.cloudMapsOk = false; S.chat = null; S.dash = null; S.sheet = null; S.menu = null; S.dialog = null; S.devSheet = null;
    S.models = null; S.setup = null; S.showingHelp = false; S.confirmingReset = false;
    S.screen = START_SCREEN;
    S.recognize.quietUntil = Date.now() + 20000; // the guest who just left is still standing there
    Object.assign(S.recognize, { invite: '', hello: '', invitedAt: 0, spokenInvite: '', greeting: null, greeted: {} });
    S.reference = ''; S.note = ''; S.enterReference = false; S.showingOptions = false; S.arrivalPending = null;
    pendingFaceAuth = null;
    vci = null;
    window.CheckInVoice.stop();
  }
  function endSession(close = S.session?.sampleChat) {
    ciSet('');
    const leaving = S.session?.guest?.bookingReference;
    call('session.end').catch(() => {});
    if (N.backend === 'native') endNativeConversation('session.end');
    clearGuestUI();
    S.gate = { loaded: true };
    if (leaving) S.recognize.greeted[leaving] = Date.now();
    if (close) closeTablet(); else render();
  }
  // A visitor chat left alone (no turn for 90 s, no map or walk open) returns to BellBot's face.
  const VISITOR_IDLE_MS = 90000;
  setInterval(() => {
    const c = S.chat;
    if (!isVisitor() || S.screen !== 'concierge' || !c || c.map || c.indoor || c.showingEditor || S.menu) return;
    if (!chatBusy() && Date.now() - chatActiveAt > VISITOR_IDLE_MS) endSession(false);
  }, 5000);

  /* ------------------------------------------------------------ events from the backend */
  N.on('kiosk.status', ({ state }) => { kioskState = state; showKioskStatus(); });
  N.on('kiosk.departure', kioskDeparture);
  // A face just came into view (the first tracked camera frame, before any identity match): BellBot reacts now.
  N.on('presence.state', (p) => { if (p && p.present) avatarReact('arrive'); presenceLook(p && p.present ? (p.faces || 1) : 0, true); });
  // The guest's face left the camera (0.4 s) or came back: BellBot looks around for them, then lights up.
  N.on('face.inView', (p) => {
    avatarReact(p && p.inView ? 'arrive' : 'lost');
    if (p && p.inView) { clearTimeout(helloGoneTimer); helloGoneTimer = 0; return; }
    // The recognized guest walked off without signing in: drop the sign and listen again.
    if (S.recognize.hello && !S.signIn && !helloGoneTimer) {
      helloGoneTimer = setTimeout(() => {
        helloGoneTimer = 0;
        if (!S.recognize.hello || S.signIn) return;
        S.recognize.hello = ''; S.recognize.invite = ''; S.recognize.spokenInvite = '';
        armedAt = 0;
        render();
        resumeListening();
      }, 2500);
    }
  });
  N.on('kiosk.arrival', ({ known, guestName }) => {
    if (!kioskEligible()) return;
    // On the check-in screen only a recognized guest who has not started a booking or a scan is greeted.
    if (S.screen === 'gate' && (!known || S.gate?.busy || S.arrival?.reservation || S.arrivalPending)) return;
    if (!known) return onUnknown();
    // A recognized guest signs in with a tap: the microphone stops, so nothing they say opens a chat over the
    // Sign back in sign. The iPad already ended the old session and loaded their enrollment: no session.end here
    // (it reloads the gate and forgets them, which sent Sign back in to the check-in page).
    clearGuestUI();
    call('voice.stop').catch(() => {});
    clearTimeout(helloGoneTimer); helloGoneTimer = 0;
    if (N.backend === 'native') setView('2d', true);
    avatarReact('arrive');
    // The face model knows them: a big "Hello <name>" sign with Sign back in (face verification opens the stay).
    const first = String(guestName || '').trim().split(/\s+/)[0];
    S.recognize.hello = first || 'again';
    invite(first ? `Hello ${first}, sign back in.` : 'Welcome back! Tap Sign back in to verify your face and open your stay.');
  });
  N.on('gate.state', (g) => {
    S.gate = g;
    if (g && g.busy) pendingFaceAuth = g.enrolled ? 'verify' : 'checkIn';
    renderViewBar();
    if (S.screen === 'home' && g && g.busy && !S.signIn) S.screen = 'gate'; // a scan started (e.g. from the native UI)
    if (S.signIn && g && !g.busy && g.message && !S.signIn.error && (g.deskRequired || /not match|again|attempt/i.test(g.message))) S.signIn.error = g.message;
    if (S.screen === 'gate' || S.signIn) render();
  });
  N.on('idtest.read', (r) => { const t = S.setup && S.setup.idTest; if (t && t.state === 'scanning') { t.state = 'assessing'; t.result = r; render(); } });
  N.on('arrival.state', (a) => { S.arrival = a; if (a.reservation) S.enterReference = false; else S.stayConfirmed = null; if (S.screen === 'gate') render(); });
  window.addEventListener('checkinvoicechange', () => { if (S.screen === 'gate') render(); });
  N.on('session.opened', (p) => openConcierge(p));
  N.on('voice.state', (v) => {
    if (!S.chat) return;
    // A streamed reply starts speaking without voice.speak: show the feeling of its latest line.
    if (v && v.state === 'speaking' && S.chat.voice.state !== 'speaking' && Date.now() - saidAt > 1500 && window.BellBotAvatar) {
      const bot = [...S.chat.lines].reverse().find((l) => !l.guest && l.text);
      if (bot) window.BellBotAvatar.say(bot.text);
    }
    Object.assign(S.chat.voice, v);
    if (v && EXCHANGE.includes(v.state) && v.state !== 'recording') chatActiveAt = Date.now(); // a turn or a reply, not the mic resting
    render();
  });
  // Tier 3's job: its progress, then its answer, as one bot line of its own (the next turn).
  N.on('concierge.next', (p) => {
    const c = S.chat;
    if (!c || !p || !p.id) return;
    let ln = c.lines.find((l) => l.jobId === p.id);
    if (!ln) { ln = { ...line(false, ''), jobId: p.id }; c.lines.push(ln); }
    // A late progress line never replaces the answer.
    if (p.progress && ln.answered) return;
    // The answer is the next turn: when the conversation moved on, it comes after what was said since.
    if (!p.progress && !ln.answered && c.lines[c.lines.length - 1] !== ln) { c.lines.splice(c.lines.indexOf(ln), 1); c.lines.push(ln); }
    if (!p.progress) ln.answered = true;
    ln.text = String(p.text || '');
    ln.pending = !!p.progress;
    chatActiveAt = Date.now();
    render();
  });
  // The map tool: the server says a turn or a job is about a specific place. The page's own map sheet shows it, with
  // the walking route when it is one place; a job's places carry coordinates, a bare name goes through the places lookup.
  N.on('concierge.checkin', (p) => enterVoiceCheckIn(p || {}));
  N.on('concierge.show', (p) => {
    const c = S.chat;
    if (p?.turn) uiTurn = p.turn;
    if (!c || !p || !p.value) return;
    const kind = ['map', 'navigate', 'nearby'].includes(p.kind) ? p.kind : 'map';
    // The job's answer goes on the sheet beside the map: the job line that names the place, else the latest job line.
    // Its text is read when the sheet renders, so the answer arriving (or still streaming) after the map shows up too.
    const jobLines = c.lines.filter((l) => l.jobId);
    const answerLine = [...jobLines].reverse().find((l) => (l.text || '').includes(p.value)) || jobLines[jobLines.length - 1];
    const answerId = answerLine ? answerLine.id : null;
    const located = (p.places || []).filter((x) => typeof x.lat === 'number' && typeof x.lng === 'number');
    if (located.length) {
      const stops = located.map((x, i) => ({ ...toStop({ id: x.placeId || 'job-' + i, name: x.name, category: 'Place',
        location: { lat: x.lat, lng: x.lng }, meters: metersFromHotel({ lat: x.lat, lng: x.lng }) }), placeId: x.placeId || undefined }));
      c.map = { action: { kind, value: p.value, mode: 'walk' }, places: { status: 'ready', stops }, selection: stops[0].id, walking: kind === 'navigate', answerId };
      render();
    } else {
      c.map = { action: { kind, value: p.value, mode: 'walk' }, selection: null, walking: kind === 'navigate', answerId };
      loadLivePlaces(c.map).then(() => {
        const m = c.map;
        if (m && m.action.value === p.value && !m.selection && m.places?.stops?.length) { m.selection = m.places.stops[0].id; render(); }
      });
      render();
    }
  });
  // The screen state machine's transition (server: agent/states.ts): "close" closes the state the turn was sent with, and the
  // camera director follows what is left open. keep, replace (the new state's own event) and hold leave it.
  N.on('concierge.state', (p) => {
    if (!p || p.action !== 'close') return;
    const now = screenState();
    if (!now || now.kind !== p.from || now.value !== String(p.value || '') || now.waiting) return; // it changed since: leave it
    now.row.close(S.chat);
    render();
  });
  // Streamed words and live captions change one line of text: patch it when it is on screen, else render.
  const patchText = (selector, text) => {
    const el = tablet && tablet.kind === 'chat' && tablet.content.querySelector(selector);
    if (!el || !text) return false;
    el.textContent = text;
    return true;
  };
  N.on('concierge.delta', (p) => {
    const c = S.chat;
    if (!c || !c.streamLine) return;
    c.streamLine.text = String(p && p.text || '');
    if (c.showingHistory || c.lines[c.lines.length - 1] !== c.streamLine || !patchText('.reply-text', c.streamLine.text)) render();
  });
  // The server triaged the segment as side talk or noise: not said to BellBot, so nothing is spoken and
  // nothing is answered. The guest's line stays dimmed as background, and an empty reply line (a triage
  // that landed after the window) is dropped.
  N.on('concierge.ignored', () => {
    const c = S.chat;
    if (!c) return;
    const guest = [...c.lines].reverse().find((l) => l.guest && l.spoken);
    if (guest) guest.aside = true;
    if (c.streamLine && !c.streamLine.text) { const gone = c.streamLine; c.lines = c.lines.filter((l) => l !== gone); }
    c.streamLine = null;
    render();
  });
  N.on('voice.partial', (p) => { if (S.chat && S.chat.voice.state === 'recording') { S.chat.partial = String(p && p.text || ''); if (!patchText('.live-caption', S.chat.partial)) render(); } });
  N.on('voice.endpoint', (event) => {
    const c = S.chat;
    if (!c) return;
    // While a reply is playing, the guest took the floor: the interruption is this turn.
    if (c.playback) { c.playback = null; c.audio = false; return toggleRecording(true); }
    if (c.audio) return;
    if (c.voice.state === 'recording' || (event?.state === 'recorded' && c.voice.state === 'recorded')) {
      toggleRecording(true);
    }
  });
  // The guest only drew breath: the turn goes on, so the read the pause started is dropped.
  N.on('voice.resumed', () => {
    const c = S.chat;
    if (!c) return;
    c.voice.state = 'recording';
    // c.audio stays with the finish in flight: clearing it here would free the flag for a second
    // finish, whose ownership the abandoned finish's epilogue would then clear from under it.
    // Mark the resume instead, so that finish's rejection reads as the guest talking, not failing.
    c.resumed = true;
    c.partial = '';
    render();
  });
  N.on('models.state', (m) => { S.models = m; render(); });
  N.on('speech.ready', (p) => {
    const was = S.speechReady && S.speechReady.warm;
    S.speechReady = p;
    const r = S.ready;
    const before = readyNow();
    r.known = true;
    applyGate('speech', p.stt !== 'loading', { note: p.stt === 'loading' ? READY_WAIT.speech : '', est: Number(p.sttWarmMs) > 0 ? Number(p.sttWarmMs) : 0 });
    r.tts = p.tts !== 'loading';
    if (Number(p.ttsWarmMs) > 0) r.gates.voice.est = Number(p.ttsWarmMs);
    applyGate('model', p.llm === undefined ? true : p.llm === true, {
      note: p.llm === 'preparing' ? 'the local model is starting' : p.llm === true ? '' : READY_WAIT.model,
      est: p.llm === 'preparing' ? 20000 : 0,
      fail: p.llm === false ? 'The language model is not reachable.' : '',
    });
    refreshReady();
    if (was !== p.warm || before !== readyNow()) render();
  });
  N.on('audio.state', (p) => {
    S.ready.audio = !!p && p.state === 'running';
    S.ready.known = true;
    refreshReady();
    render();
  });
  N.on('mic.state', (p) => {
    S.ready.known = true;
    applyGate('mic', p && p.state === 'open', {
      note: p && p.state === 'asking' ? 'asking the browser for permission' : READY_WAIT.mic,
      fail: p && p.state === 'denied' ? (p.error || 'The microphone is blocked.') : '',
    });
    refreshReady();
    render();
  });
  // A warm reload can answer /api/dev/status before these listeners exist: ask once, now.
  if (N.backend === 'dev' || N.backend === 'native') call('ready.status').then((g) => { if (applyReadyStatus(g)) render(); }).catch(() => {});
  // The iPad has no warm-up events: its gates are read again when the guest voice finishes downloading or the
  // microphone changes (permission is asked on the first voice.start).
  if (N.backend === 'native') {
    const reread = () => { if (!S.ready.ready) call('ready.status').then((g) => { if (applyReadyStatus(g)) render(); }).catch(() => {}); };
    N.on('models.downloads', reread);
    N.on('voice.state', reread);
  }
  N.on('models.downloads', (d) => { S.downloads = d || { models: [] }; syncDownloads(); });
  N.on('operator.import', (p) => {
    if (!S.setup) return;
    S.setup.importing = !p.done;
    S.setup.importProgress = p.progress || 0;
    if (p.error) S.setup.importError = p.error;
    if (p.done) loadSetup(); else render();
  });
  N.on('app.phase', ({ phase }) => {
    if (phase === 'background') {
      if (S.tabletOpen) endSession(true);
    } else if (phase === 'inactive' && S.session) {
      endSession();
    }
  });
  N.on('dev.sheet', (html) => { S.devSheet = html; render(); });

  /* ------------------------------------------------------------ input handling */
  app.addEventListener('input', (e) => {
    const t = e.target;
    if (t.id === 'bookingReference') {
      S.reference = t.value;
      const b = document.getElementById('bookingLookup');
      if (b) b.disabled = !S.reference.trim() || !!S.arrivalPending;
    } else if (t.id === 'guestDraft') {
      S.chat.draft = t.value;
      const b = document.getElementById('guestSend');
      if (b && !S.chat.working) b.disabled = !S.chat.draft.trim() || !['idle', 'standby'].includes(S.chat.voice.state);
    } else if (t.id === 'dashMessage') {
      S.dash.message = t.value;
      const b = document.getElementById('dashAsk');
      if (b) b.disabled = S.dash.thinking || !S.dash.message.trim();
    } else if (t.id === 'dropoff') S.sheet.dropoff = t.value;
    else if (t.id === 'speechAddress') S.setup.speechAddress = t.value;
    else if (t.dataset && t.dataset.demo && S.setup) S.setup.demoForm[t.dataset.demo] = t.value;
    else if (t.dataset && t.dataset.idtest && S.setup && S.setup.idTest) S.setup.idTest[t.dataset.idtest] = t.value;
  });
  app.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.id === 'bookingReference') { e.preventDefault(); act('lookup', e.target); }
    if (e.key === 'Enter' && !e.shiftKey && e.target.id === 'dashMessage') { e.preventDefault(); if (S.dash.message.trim()) ask(); }
    if (e.key === 'Escape' && (S.showingOptions || S.showingHelp)) { S.showingOptions = false; S.showingHelp = false; render(); }
    if (e.key === 'Escape' && S.menu) { S.menu = null; render(); }
  });
  // Space starts voice mode in a guest's chat (and finishes the turn if pressed again), unless the guest is typing.
  // The 3D lobby is a same-origin iframe: after a click in it, keys go there, so it gets the same handler.
  scene.addEventListener('load', () => { try { scene.contentWindow.addEventListener('keydown', spaceKey); } catch (e) { /* other origin */ } });
  try { if (scene.contentDocument?.readyState === 'complete') scene.contentWindow.addEventListener('keydown', spaceKey); } catch (e) { /* not loaded */ }
  document.addEventListener('keydown', spaceKey);
  function spaceKey(e) {
    if (e.code !== 'Space' || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
    // On BellBot's face, Space is the Ask BellBot mic: a visitor chat that starts listening.
    const home = S.screen === 'home' && !S.session && visitorChat() && !S.devSheet;
    if (!home && (!S.chat || S.screen !== 'concierge')) return;
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(t.tagName))) return;
    e.preventDefault();
    act(home ? 'askBellBot' : 'voice'); // the mic button's own action: start, finish, or stop a reply in progress
  }
  /* ------------------------------------------------------------ presence: the guest is the gesture
     The screen is a kiosk: whoever stands in front of it is talking to BellBot, and nobody reads a
     "touch to allow the microphone" line at a kiosk (owner, 2026-12-05). The camera already looks every
     400 ms (recognizeLoop), so the look itself arms the microphone: a face turned to the screen opens the
     visitor chat, which starts listening, and a live chat goes from idle to listening. Nobody in view
     for PRESENCE_MS and the microphone goes back to idle, stream closed: the same 8 s the departure
     uses, so the two never disagree about who is standing there.
     The gesture path stays as the fallback for a browser that does refuse the microphone or the sound
     before any gesture (README: the kiosk launch flag); it is never what the guest is asked for. */
  const PRESENCE_MS = 8000;
  let presentAt = 0, armedAt = 0, goneTimer = 0;
  // One presence signal from two sources: the browser's own look (face.recognize every 0.4 s, with facing)
  // and the iPad's presence.state (KioskFaceWatcher, first tracked face; no facing, so present = looking).
  let helloGoneTimer = 0;
  // Listening again after a recognized guest left: the home screen's visitor chat, or the open chat's microphone.
  function resumeListening() {
    if (S.devSheet || S.screen === 'gate' || S.screen === 'arrival' || S.screen === 'setup' || S.signIn) return;
    if (S.screen === 'home' && !S.session && visitorChat()) { armedAt = Date.now(); openVisitor(); return; }
    if (S.chat && S.screen === 'concierge' && S.chat.voice.state === 'idle') call('voice.start').then(render).catch(() => {});
  }
  function presenceLook(faces, facing) {
    if (faces > 0) {
      clearTimeout(goneTimer); goneTimer = 0;
      if (facing) { presentAt = performance.now(); presenceArms(); }
      else if (!presentAt) presentAt = performance.now();
    } else if (presentAt && !goneTimer) {
      goneTimer = setTimeout(() => { goneTimer = 0; presentAt = 0; presenceGone(); }, Math.max(0, PRESENCE_MS - (performance.now() - presentAt)));
    }
  }
  function presenceArms() {
    if (S.devSheet || S.screen === 'gate' || S.screen === 'arrival' || S.screen === 'setup') return;
    if (S.recognize.hello || S.signIn) return; // a recognized guest taps Sign back in; no microphone meanwhile
    const home = S.screen === 'home' && !S.session && visitorChat();
    // One session is opened, then the chat is up and this branch is not taken again; a failed open is
    // retried after 15 s, never every look.
    if (home) { if (Date.now() - armedAt > 15000) { armedAt = Date.now(); openVisitor(); } return; }
    if (!S.chat || S.screen !== 'concierge') return;
    if (S.chat.voice.state !== 'idle' || S.chat.working || S.chat.audio) return;
    if (Date.now() - armedAt < 3000) return; // one attempt per few looks: never a voice.start storm
    armedAt = Date.now();
    traceUi('ui.presence', { arm: true, mic: 'idle' });
    call('voice.start').then(render).catch(() => {});
  }
  // Nobody in front of the camera: the microphone closes (voice.stop stops the stream) and the chat says
  // so in its own line. A turn in flight is never cut: the guest may be in the middle of it.
  function presenceGone() {
    armedAt = 0;
    S.recognize.spokenInvite = ''; // the presence ended: whoever stands here next is greeted afresh
    if (!S.chat || S.screen !== 'concierge' || S.chat.working || S.chat.audio) return;
    if (!['idle', 'recording', 'standby'].includes(S.chat.voice.state)) return;
    traceUi('ui.presence', { arm: false, mic: S.chat.voice.state, ms: PRESENCE_MS });
    call('voice.stop').catch(() => {});
  }
  let armedByGesture = false;
  function armOnGesture(e) {
    if (armedByGesture) return;
    // Switching models is the operator's gesture, not a guest saying hello.
    if (e && e.target && e.target.closest && e.target.closest('.model-capsule, .menu-layer, [data-act="pickModel"], [data-act="refreshModels"], [data-act="present"]')) return;
    if (S.devSheet || S.screen === 'gate' || S.screen === 'arrival' || S.screen === 'setup') return;
    // Tapping Sign back in (or anything while the sign or its dialog is up) is not a hello: no visitor chat.
    if (S.recognize.hello || S.signIn) return;
    if (e && e.target && e.target.closest && e.target.closest('[data-act="signBackIn"], .hello-sign, .signin-dialog')) return;
    const home = S.screen === 'home' && !S.session && visitorChat();
    if (!home && !(S.chat && S.screen === 'concierge')) return;
    armedByGesture = true;
    if (home) { openVisitor(); return; }
    if (S.chat.voice.state === 'idle') call('voice.start').then(render).catch(() => {});
  }
  document.addEventListener('pointerdown', armOnGesture, { capture: true, passive: true });
  document.addEventListener('keydown', armOnGesture, { capture: true });
  app.addEventListener('click', (e) => {
    const el = e.target.closest('[data-act]');
    if (!el || el.disabled) return;
    if (el.dataset.act === 'closeMenu' && e.target !== el) return; // clicks inside the menu panel
    e.preventDefault();
    act(el.dataset.act, el);
  });

  async function runArrival(method, args) {
    if (S.arrivalPending) return;
    const attempt = { method };
    S.arrivalPending = attempt;
    S.note = '';
    render();
    try { await call(method, args); }
    catch (e) {
      if (S.arrivalPending === attempt && errorText(e) !== 'Cancelled.') {
        if (S.chat && S.screen !== 'gate') S.chat.notice = errorText(e);
        else S.note = errorText(e);
      }
    }
    finally {
      if (S.arrivalPending === attempt) { S.arrivalPending = null; render(); }
    }
  }

  async function act(name, el) {
    const a = S.arrival, c = S.chat;
    if (S.showingOptions && name !== 'guideOptions') S.showingOptions = false;
    switch (name) {
      // lobby
      case 'openTablet': return openTablet();
      case 'openSample':
        if (!S.tabletOpen) openTablet();
        return runArrival('session.openSample');
      case 'closeTablet': return endSession(true);
      case 'toggleExpand': S.expanded = !S.expanded; return render();
      // gate
      case 'openSetup':
        if (S.screen === 'setup') return;
        S.setupFrom = S.screen; S.screen = 'setup'; S.setup = { speechAddress: '', demoForm: { language: 'en' } }; render(); return loadSetup();
      case 'guideVoice': window.CheckInVoice.toggle(); return;
      case 'guideOptions': S.showingOptions = true; return render();
      case 'closeGuideOptions': return render();
      case 'togglePreviewTools': document.body.classList.toggle('show-preview-tools'); return render();
      case 'guideReference': S.enterReference = true; S.note = ''; render(); return document.getElementById('bookingReference')?.focus();
      case 'guideWelcome': S.reference = ''; S.enterReference = false; S.note = ''; return render();
      case 'sampleBooking':
      case 'lookup': {
        if (name === 'lookup' && !S.reference.trim()) return;
        const input = document.getElementById('bookingReference');
        if (input) input.blur();
        return runArrival('arrival.lookup', { reference: name === 'sampleBooking' ? 'ML-2048' : S.reference.trim() });
      }
      case 'startSelfie': pendingFaceAuth = 'checkIn'; return runArrival('arrival.startSelfie');
      case 'scanID': return runArrival('arrival.scanID', { spokenGuidance: !vci && window.CheckInVoice.enabled, autoCapture: !!vci });
      case 'scanIDCard': return runArrival('arrival.scanID', { camera: true, spokenGuidance: !vci && window.CheckInVoice.enabled, autoCapture: !!vci });
      case 'chooseID': return runArrival('arrival.chooseSignedID');
      // The backup on every ID step: a dummy ID instead of a scan. A demo stay on the iPad uses the demo ID it issued
      // (no camera); otherwise the signed demo ID on this iPad, else a signed ID file.
      case 'skipID': {
        const a = S.arrival || {};
        if (N.backend === 'native' && a.demoGuest) return runArrival('arrival.scanID', {});
        if (a.stagedIDAvailable) return runArrival('arrival.presentStagedID');
        return runArrival('arrival.chooseSignedID');
      }
      case 'stagedID': return runArrival('arrival.presentStagedID');
      case 'rescan': return runArrival('arrival.rescan');
      case 'startOver':
        S.reference = ''; S.enterReference = true; return runArrival('arrival.startOver');
      case 'confirm':
        if (a.check.eligible && a.signedID) return runArrival('arrival.confirm');
        return;
      case 'help': S.showingHelp = true; return render();
      case 'closeHelp': S.showingHelp = false; return render();
      case 'faceBegin':
        window.CheckInVoice.stop();
        if (N.backend === 'native') setView('2d', true);
        return runArrival('face.begin');
      case 'faceCancel': return call('face.cancel').catch(() => {});
      case 'newArrival': S.reference = ''; S.note = ''; S.enterReference = false; return runArrival('gate.startNewArrival');
      case 'hotelKeySetup': return runArrival('native.present', { screen: 'operatorSetup' });
      case 'gateRetry': return call('gate.retry').catch(() => {});
      case 'askReset': S.confirmingReset = true; return render();
      case 'cancelReset': S.confirmingReset = false; return render();
      case 'erase': S.confirmingReset = false; return runArrival('gate.erase');
      // operator setup
      case 'closeSetup': S.screen = S.setupFrom === 'home' ? 'home' : 'gate'; S.setup = null; return render();
      case 'faceRetry':
        S.note = '';
        return call('gate.retryFace').then((g) => { if (g) { S.gate = g; render(); } }, (e) => { S.note = errorText(e); render(); });
      // "Hello <name>, Sign back in": straight to the face verification camera for the recognized stay.
      case 'signBackIn': {
        // Face check in a dialog over BellBot's face; the stay opens from session.opened as usual.
        // The face model recognized them, so the gate may just be stale: read it before giving up on the dialog.
        if (!S.gate?.enrolled) { try { const g = await call('gate.load'); if (g) S.gate = g; } catch (e) { /* keep the old state */ } }
        call('voice.stop').catch(() => {});
        if (!S.gate?.enrolled || S.gate.deskRequired) {
          S.automaticArrival = false; S.screen = 'gate'; S.recognize.invite = ''; S.recognize.hello = '';
          return render();
        }
        S.signIn = { name: S.recognize.hello || S.signIn?.name || '', error: '' };
        window.CheckInVoice?.stop();
        if (N.backend === 'native') setView('2d', true);
        render();
        try { await call('face.begin'); }
        catch (e) { if (S.signIn && errorText(e) !== 'Cancelled.') { S.signIn.error = errorText(e); render(); } }
        return;
      }
      case 'signInClose':
        if (S.gate?.busy) call('face.cancel').catch(() => {});
        S.signIn = null;
        return render();
      case 'goCheckIn': S.automaticArrival = false; S.screen = 'gate'; S.recognize.invite = ''; S.recognize.hello = ''; return render();
      case 'goHome': return endSession(false);
      case 'askBellBot': return openVisitor();
      case 'visitorCheckIn': S.menu = null; return startCheckIn('');
      case 'addDemoGuest': {
        const f = S.setup.demoForm;
        return setupAction('operator.addDemoGuest', { name: f.name, reference: f.reference, nights: 2 },
          (r) => { S.setup.demoForm = { language: 'en' }; S.setup.message = `Added demo guest with booking code ${r.reference}.`; });
      }
      case 'removeDemoGuest': return setupAction('operator.removeDemoGuest', { reference: el.dataset.ref });
      case 'showDemoID': return showDemoID(el.dataset.ref);
      case 'openIdTest': S.setup.idTest = { state: 'idle' }; return render();
      case 'closeIdTest': S.setup.idTest = null; return render();
      case 'idTestScan': return idTestScan();
      case 'confirmStay': S.stayConfirmed = S.arrival.reservation && S.arrival.reservation.reference; return render();
      case 'printDemoID': return window.print();
      case 'issuerKey': return setupAction('operator.chooseIssuerKey', { staged: !!el.dataset.staged }, (r) => { if (r && r.message) S.setup.issuerStatus = r.message; });
      case 'importEightB': S.setup.importError = null; return setupAction('operator.importEightB');
      case 'cancelImport': return call('operator.cancelImport').catch(() => {});
      case 'saveKey': {
        const input = document.getElementById('keeraKey');
        const key = input ? input.value.trim() : '';
        if (input) input.value = '';
        if (!key) return;
        return setupAction('operator.saveKeeraKey', { key });
      }
      case 'askRemoveKey':
        S.dialog = { title: 'Remove the saved Keera key?', message: '', actions: '<button class="btn-danger" data-act="removeKey">Remove key</button><button data-act="closeDialog">Cancel</button>' };
        return render();
      case 'removeKey': S.dialog = null; return setupAction('operator.removeKeeraKey');
      case 'closeDialog': S.dialog = null; return render();
      case 'saveSpeech': {
        const token = document.getElementById('speechToken');
        const value = token ? token.value.trim() : '';
        if (token) token.value = '';
        if (!S.setup.speechAddress || !value) return;
        return setupAction('operator.saveSpeech', { address: S.setup.speechAddress.trim(), token: value });
      }
      case 'toggleWebUI': return setupAction('operator.setWebUI', { on: false });
      case 'present': S.menu = null; return runArrival('native.present', { screen: el.dataset.screen, model: S.models && S.models.selected });
      // concierge chat
      case 'guestMenu': return openMenu('guest', el);
      case 'modelMenu': return openMenu('model', el);
      case 'modelPicker': return openMenu('picker', el);
      case 'closeMenu': S.menu = null; return render();
      case 'pickModel': S.menu = null; S.models.selected = el.dataset.id; if (c) cancelChat(); if (S.dash) { S.dash.result = ''; S.dash.token++; S.dash.thinking = false; } render(); return call('models.select', { id: el.dataset.id }).catch(() => {});
      case 'refreshModels': return call('models.refresh').then((m) => { if (m && S.chat === c) { S.models = m; render(); } }).catch(() => {});
      case 'showDashboard': S.menu = null; c.showingChat = false; return cancelChat();
      case 'showChat': S.dash.token++; S.dash.thinking = false; c.showingChat = true; return render();
      case 'exploreMap': S.menu = null; return openAction({ kind: 'map', value: '' });
      case 'prepare': {
        const k = el.dataset.kind;
        if (k === 'nearby' || k === 'directions') {
          S.menu = null;
          return openAction({ kind: k === 'nearby' ? 'nearby' : 'navigate', value: '' });
        }
        return prepare('Arrange a ride', 'Where would you like the ride to take you?', 'Arrange a ride to ');
      }
      case 'viewStay': return openSheet({ kind: 'stay' });
      case 'toggleRead':
        c.readVoiceReplies = !c.readVoiceReplies;
        if (N.backend === 'native') window.CheckInVoice.setMuted(!c.readVoiceReplies);
        if (N.backend === 'native' && !c.readVoiceReplies && c.playback) {
          c.playback = null;
          c.audio = false;
          call('voice.stop').catch(() => {});
        }
        return render();
      case 'toggleHotelSpeech': {
        const on = !c.voice.useHotelSpeech;
        return call('voice.setHotelSpeech', { on }).then((v) => { Object.assign(c.voice, v || { useHotelSpeech: on }); render(); }).catch((e) => { if (S.chat === c) { c.notice = errorText(e); S.menu = null; render(); } });
      }
      case 'endSession': S.menu = null; return endSession();
      case 'dismissNotice': c.notice = ''; return render();
      case 'dismissKey': c.key = null; sceneCall('collectKey'); return render();
      case 'dismissReply': c.dismissedReply = c.lines[c.lines.length - 1].id; return render();
      case 'readReply': return play(c.lines[c.lines.length - 1].text);
      case 'openReplyAction': return openAction(c.lines[c.lines.length - 1].action);
      case 'stopTour': return stopHotelTour();
      case 'suggest': {
        if (!canSubmit()) return;
        if (el.dataset.kind === 'hotelTour') { c.lines.push(line(true, el.dataset.text)); return hotelTour(null); }
        const action = { kind: el.dataset.kind, value: el.dataset.value };
        c.lines.push(line(true, el.dataset.text));
        respond(action);
        if (N.backend === 'native' && c.readVoiceReplies) play(c.lines[c.lines.length - 1].text);
        return openAction(action);
      }
      case 'voice':
        if (tour) return stopHotelTour();
        if (c.working || isPlayback() || c.voice.state === 'transcribing') return cancelChat();
        return toggleRecording();
      case 'retryReady': return retryReady();
      case 'toggleListen': {
        const on = c.voice.state === 'recording' || c.voice.state === 'standby';
        c.partial = '';
        c.notice = '';
        c.audio = false;
        if (on) {
          c.voice.state = 'idle';
          call('voice.stop').catch(() => {});
          return render();
        }
        // Restart capture from scratch: stop whatever half-open recorder is left, then open the mic.
        render();
        return call('voice.stop').catch(() => {}).then(() => call('voice.start'))
          .catch((e) => { if (S.chat === c) { c.notice = errorText(e); render(); } });
      }
      case 'stopListening':
        c.voice.state = 'idle';
        c.partial = '';
        call('voice.stop').catch(() => {});
        return render();
      case 'cancel': return cancelChat();
      case 'compose': c.showingEditor = true; render(); { const t = document.getElementById('guestDraft'); if (t && !c.voiceDraft) t.focus(); } return;
      case 'closeEditor': c.showingEditor = false; return render();
      case 'send': return sendDraft();
      case 'history': c.showingHistory = true; return render();
      case 'closeHistory': c.showingHistory = false; return render();
      case 'historyAction': { const l = c.lines.find((x) => x.id === +el.dataset.id); c.showingHistory = false; return openAction(l.action); }
      case 'historyRead': { if (isPlayback()) return cancelChat(); const l = c.lines.find((x) => x.id === +el.dataset.id); return play(l.text); }
      case 'closeMap': c.map = null; return render();
      case 'indoorGo': return indoorGo();
      case 'indoorClose': cancelAnimationFrame(simulated); c.indoor = null; return render();
      case 'indoorBack': c.indoor = null; sceneCall('goTo', 'dock'); return render();
      case 'pickStop': c.map.selection = el.dataset.id; return render();
      case 'placesBack': c.map.selection = null; c.map.walking = false; return render();
      case 'placeSuggestion': return openPlaceSuggestion(el);
      case 'googleRoute':
        return call('maps.openRoute', { id: el.dataset.id }).catch((e) => {
          if (S.chat !== c) return;
          S.dialog = { title: 'Google walking directions', message: errorText(e), actions: '<button data-act="closeDialog">Close</button>' };
          render();
        });
      case 'walk': c.map.walking = true; return render();
      case 'gmDirections': c.map.selection = el.dataset.id; c.map.walking = true; return render();
      case 'gmMode': c.map.action = { ...c.map.action, mode: el.dataset.mode }; c.map.modePicked = true; return render();
      case 'gmRide': { const place = c.map?.places?.stops?.find((s) => s.id === c.map.selection)?.name || c.map?.action?.value || ''; c.map = null; return openSheet({ kind: 'carEditor', place }); }
      case 'gmRead': if (isPlayback()) return cancelChat(); return c.map.speech ? play(c.map.speech) : undefined;
      case 'gmBack': c.map.walking = false; c.map.action = { ...c.map.action, kind: 'nearby' }; return render();
      // dashboard + reservation sheet
      case 'ask': return ask();
      case 'dashCancel': S.dash.token++; S.dash.thinking = false; call('concierge.cancel').catch(() => {}); return render();
      case 'sheet': S.dash.token++; S.dash.thinking = false; return openSheet({ kind: el.dataset.kind });
      case 'closeSheet': S.sheet = null; await refreshSnapshot(); return render();
      case 'sheetScreen': S.sheet.screen = el.dataset.kind; return render();
      case 'checkoutStep': S.sheet.checkout = addDays(S.sheet.checkout, +el.dataset.n); return render();
      case 'pickupDay': S.sheet.pickupDay = addDays(S.sheet.pickupDay, +el.dataset.n); return render();
      case 'pickupTime': {
        let m = S.sheet.pickupMin + +el.dataset.n;
        if (m < 0) { m += 1440; S.sheet.pickupDay = addDays(S.sheet.pickupDay, -1); }
        if (m >= 1440) { m -= 1440; S.sheet.pickupDay = addDays(S.sheet.pickupDay, 1); }
        S.sheet.pickupMin = m;
        return render();
      }
      case 'propose': return propose(el.dataset.kind);
      case 'confirmProposal': return confirmProposal();
      case 'dropProposal': S.sheet.proposal = null; S.sheet.error = null; return render();
      default:
        if (name.startsWith('dev:')) window.dispatchEvent(new CustomEvent('bellbot-dev', { detail: { name: name.slice(4), el } }));
    }
  }

  for (const event of ['online', 'offline']) window.addEventListener(event, () => {
    if (!S.chat?.map) return;
    delete S.chat.map.live;
    render();
  });
  window.addEventListener('resize', () => render());

  /* ------------------------------------------------------------ start */
  applyView();
  render();
  if (S.view === '3d' || (N.backend === 'dev' && !REDUCED)) loadScene();

  (async () => {
    try { Object.assign(S.info, await call('app.info')); } catch (e) { /* defaults */ }
    if (S.info.openTablet && !S.tabletOpen) openTablet();
    // Reloaded mid-conversation: reopen the same session, and openConcierge restores the conversation from the server.
    if ((N.backend === 'dev' || N.backend === 'native') && !S.session) {
      const past = await call('conversation.restorable').catch(() => null);
      if (past && !S.session) { if (!S.tabletOpen) openTablet(); await call('session.restore').catch(() => {}); }
    }
    if (S.info.visitorChat && S.screen === 'home') render(); // shows the Ask BellBot mic
  })();
  (async () => {
    try { S.downloads = await call('models.downloads'); } catch (e) { /* the line stays hidden */ }
    const visit = visitVersion;
    try {
      const gate = await call('gate.load');
      if (visit === visitVersion) S.gate = gate;
    } catch (e) {
      if (visit === visitVersion) S.gate = { loaded: true, message: errorText(e), recordUnavailable: true };
    }
    render();
  })();
})();
