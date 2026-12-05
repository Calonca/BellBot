/* Voice flow: the operator's view of one turn, inside the debug panel's Flow tab.
   The dev backend traces every step of the voice pipeline (window.bellbotTrace, see dev-backend.js);
   this draws those events as a flow diagram whose arrows run while an edge is in flight, and a strip
   of the last turns with the slow steps lit. Nothing is drawn while the panel is shut or hidden: the
   events land in a 200-event ring, and opening the tab rebuilds the view from it at once.
   Hover, focus or tap a node or an arrow for what that step is and the whole text it handled. */
(() => {
  'use strict';
  const panel = document.getElementById('cameraDebug');
  const host = document.getElementById('voiceFlow');
  if (!panel || !host) return;
  const tab = panel.querySelector('[data-debug-tab="flow"]');

  const NODES = ['mic', 'stt', 't2', 't1', 't3', 'tts', 'spk'];
  const EDGES = ['mic>stt', 'stt>t2', 'stt>t1', 'stt>t3', 't2>tts', 't1>tts', 't3>tts', 'tts>spk', 't3>t1', 'spk>mic'];
  const LABEL = { mic: 'Mic &middot; VAD', stt: 'STT', t2: 'Decision', t1: 'Live reply', t3: 'Thinking', tts: 'TTS', spk: 'Speaker' };
  // The tier's short model name: apertus-v1-5-8b is "8B", apertus-v1-5-70b-thinking is "70B-thinking".
  const shortModel = (id) => String(id || '').replace(/^apertus-v\d+(?:\.\d+)*-/i, '').replace(/(\d+)b/i, '$1B') || String(id || '');
  const ROLE = {
    mic: 'Microphone and voice activity detection: when the guest spoke, how long, and the words as they were heard.',
    stt: 'Speech to text, on this machine (Parakeet). One final transcript per turn, after the endpoint.',
    t2: 'Decision tier: rules first, then one small model call that says none, unclear, delegate or backchannel. It runs on the hotel server.',
    t1: 'Live reply: the model that answers straight away, streamed token by token while the guest waits.',
    t3: 'Thinking tier: a background job for the big model. The live reply acknowledges it; its answer comes back as the next line.',
    tts: 'Text to speech with the open voices on this machine: one request per sentence, played as it arrives.',
    spk: 'The speaker: playback of the rendered reply. A barge-in cuts it where the guest spoke.',
  };
  const NODE = (id) => '<div class="vf-node vf-' + id + '" data-node="' + id + '" tabindex="0" role="button">' +
    '<span class="vf-head"><i class="vf-dot"></i><b>' + LABEL[id] + '</b><span class="vf-model"></span></span>' +
    '<span class="vf-ms">&#8212;</span><span class="vf-line">&#8212;</span></div>';
  const EDGE = (id) => '<span class="vf-edge" data-edge="' + id + '" tabindex="0" role="button"><i></i><s></s></span>';
  host.innerHTML = '<div class="vf-top"><h3 class="vf-title">Voice flow</h3><span class="vf-decision" data-decision>&#8212;</span></div>' +
    '<div class="vf-grid">' +
      NODE('mic') + NODE('stt') + NODE('t2') + NODE('t1') + NODE('t3') + NODE('tts') + NODE('spk') +
      '<span class="vf-col vf-e0 vf-center">' + EDGE('mic>stt') + '</span>' +
      '<span class="vf-col vf-e1">' + EDGE('stt>t2') + EDGE('stt>t1') + EDGE('stt>t3') + '</span>' +
      '<span class="vf-col vf-e2">' + EDGE('t2>tts') + EDGE('t1>tts') + EDGE('t3>tts') + '</span>' +
      '<span class="vf-col vf-e3 vf-center">' + EDGE('tts>spk') + '</span>' +
    '</div>' +
    '<p class="vf-return"><span data-edge="t3>t1" tabindex="0" role="button">Thinking answer &rarr; next line</span>' +
      '<span data-edge="spk>mic" tabindex="0" role="button">Speaker &rarr; mic &middot; barge-in</span></p>' +
    '<p class="vf-detail" data-detail>Hover or tap a step: what it is, what it decided, the whole text.</p>' +
    '<ol class="vf-turns" aria-label="Last turns"></ol>';

  const nodeEls = {}, edgeEls = {};
  for (const id of NODES) {
    const el = host.querySelector('[data-node="' + id + '"]');
    nodeEls[id] = { el, ms: el.querySelector('.vf-ms'), line: el.querySelector('.vf-line'), model: el.querySelector('.vf-model') };
  }
  for (const id of EDGES) {
    const el = host.querySelector('[data-edge="' + id + '"]');
    edgeEls[id] = { el, ms: el.querySelector('s') };
  }
  const turnEl = host.querySelector('.vf-turns');
  const detailEl = host.querySelector('[data-detail]');
  const decisionEl = host.querySelector('[data-decision]');
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  /* ------------------------------------------------------------ state (plain objects; no DOM until draw) */
  const blankNodes = () => NODES.reduce((o, id) => { o[id] = { state: 'idle', ms: null, text: '', full: '', why: '' }; return o; }, {});
  const blankEdges = () => EDGES.reduce((o, id) => { o[id] = { on: false, ms: null, timer: 0, full: '' }; return o; }, {});
  let nodes = blankNodes(), edges = blankEdges(), turns = [], cur = null, seq = 0, lastTurns = '';
  // The models behind the tiers as this server names them (concierge.models, the turn's first event).
  let models = { decision: '', live: '', big: '' };
  // A reply outlives the turn that asked for it (the guest may already be talking over it), so the
  // answer's steps are attributed to the turn that owns the answer, not to whoever holds the mic now.
  let answerTurn = null, speakTurn = null;
  const owner = () => answerTurn || cur || begin();
  const voiceOwner = () => speakTurn || answerTurn || cur || begin();

  const fmt = (ms) => (ms == null || !isFinite(ms) ? '\u2014' : ms >= 1000 ? (ms / 1000).toFixed(ms >= 10000 ? 0 : 1) + 's' : Math.round(ms) + 'ms');
  const slow = (ms) => (ms == null || !isFinite(ms) ? '' : ms > 3000 ? 'vslow' : ms > 1000 ? 'slow' : '');

  function node(id, patch) {
    const n = nodes[id];
    let changed = false;
    for (const k in patch) if (patch[k] !== undefined && n[k] !== patch[k]) { n[k] = patch[k]; changed = true; }
    if (changed) dirty();
  }
  function edgeOn(id) { const e = edges[id]; clearTimeout(e.timer); e.on = true; e.ms = null; dirty(); }
  function edgeDone(id, ms) { const e = edges[id]; clearTimeout(e.timer); e.on = false; if (ms != null) e.ms = Math.round(ms); dirty(); }
  // An edge with no request of its own (the job's answer taking the voice): a short burst.
  function edgeFlash(id) {
    const e = edges[id];
    clearTimeout(e.timer);
    e.on = true;
    e.timer = setTimeout(() => { e.on = false; dirty(); }, 1400);
    dirty();
  }
  function begin() {
    cur = { n: ++seq, guest: '', spokeAt: null, guestDone: false, ended: false, busy: false, answerAt: null,
      stt: null, dec: null, decBy: '', decWhat: '', live: null, job: null, jobStatus: '', jobAt: null, tts: null, ttsAt: null,
      ttsDone: false, barge: '' };
    turns.push(cur);
    while (turns.length > 5) turns.shift();
    dirty();
    return cur;
  }

  /* ------------------------------------------------------------ events -> state */
  const failNode = { 'fail.voice.finish': 'stt', 'fail.concierge.answer': 't1', 'fail.concierge.route': 't2', 'fail.concierge.speakAnswer': 'tts' };
  function apply(name, p, at) {
    p = p || {};
    if (typeof at !== 'number') at = 0;
    switch (name) {
      case 'voice.state': {
        const s = p.state;
        if (s === 'recording') {
          if (!cur || cur.ended || cur.guestDone) begin();
          cur.spokeAt = cur.spokeAt || at;
          node('mic', { state: 'active', text: '' });
        } else if (s === 'standby') {
          if (cur && cur.busy) cur.ended = true;
          if (nodes.mic.state === 'active') node('mic', { state: 'idle' });
        } else if (s === 'recorded') node('mic', { state: 'done' });
        else if (s === 'transcribing') {
          if (!cur) begin();
          node('stt', { state: 'active' });
          edgeOn('mic>stt');
        } else if (s === 'preparingSpeech') { speakTurn = speakTurn || answerTurn || cur; node('tts', { state: 'active' }); }
        else if (s === 'speaking') node('spk', { state: 'active' });
        return;
      }
      case 'voice.partial': {
        const words = String(p.text || '');
        if (!words) return;
        if (!cur || cur.ended) begin();
        cur.guest = words.length > 60 ? '\u2026' + words.slice(-60) : words;
        node('mic', { state: 'active', text: cur.guest, full: words });
        return;
      }
      case 'voice.endpoint': {
        if (!cur || cur.ended) begin();
        cur.guestDone = true;
        if (cur.spokeAt) node('mic', { ms: Math.round(at - cur.spokeAt) });
        node('mic', { state: 'done', text: cur.guest || 'endpoint' });
        edgeOn('mic>stt');
        return;
      }
      case 'voice.bargein': {
        if (cur) cur.barge = 'yes';
        edgeFlash('spk>mic');
        node('spk', { text: 'cut by guest' });
        return;
      }
      case 'voice.cap': node('mic', { text: 'turn capped, listening again' }); return;
      case 'voice.resumed': node('mic', { text: 'resumed, still listening' }); return;
      case 'stt.result': {
        if (!cur) begin();
        cur.busy = true;
        cur.stt = p.ms == null ? null : Math.round(p.ms);
        // A superseded turn comes back as "Cancelled.": the guest cut in, that is not a failure to show in red.
        const gone = p.ok === false && /cancel/i.test(String(p.text || ''));
        const words = String(p.text || '');
        node('stt', { state: p.ok === false && !gone ? 'error' : 'done', ms: cur.stt, full: words,
          text: p.ok === false ? (gone ? 'turn cancelled' : words.slice(0, 70) || 'transcription failed') : words.slice(0, 70) });
        edgeDone('mic>stt', p.ms);
        return;
      }
      case 'concierge.models': models = { decision: shortModel(p.decision), live: shortModel(p.live), big: shortModel(p.big) }; dirty(); return;
      case 'call.concierge.route': edgeOn('stt>t2'); node('t2', { state: 'active' }); return;
      case 'done.concierge.route': {
        edgeDone('stt>t2', p.ms);
        node('t2', { state: 'done', ms: p.ms, text: routeText(p.out) });
        return;
      }
      case 'concierge.decision': {
        const t = owner();
        t.busy = true;
        t.dec = p.ms == null ? null : Math.round(p.ms);
        t.decBy = String(p.by || '');
        t.decWhat = String(p.decision || '');
        const what = [p.decision, p.value].filter(Boolean).join(' ');
        node('t2', { state: 'done', ms: t.dec, text: what + (p.by ? ' \u00b7 ' + p.by : ''),
          full: 'Decision: ' + what + (p.by ? ' (by ' + p.by + ')' : '') + ' in ' + fmt(t.dec) });
        if (edges['stt>t2'].on) edgeDone('stt>t2', p.ms);
        // The thinking tier only runs for a delegation; say so instead of leaving it grey and unexplained.
        if (p.decision !== 'delegate' && !t.jobStatus) {
          node('t3', { state: 'skipped', why: 'no job: the decision was ' + what, text: 'not needed \u00b7 ' + (p.decision || 'none') });
        }
        return;
      }
      case 'call.concierge.answer': {
        if (!cur || cur.ended || cur.answerAt) begin();
        answerTurn = cur;
        cur.busy = true;
        cur.answerAt = at;
        node('t1', { state: 'active', text: '' });
        edgeOn('stt>t1');
        return;
      }
      case 'concierge.first': {
        const t = owner();
        t.busy = true;
        t.live = p.ms == null ? null : Math.round(p.ms);
        const words = String(p.text || '');
        node('t1', { state: 'active', ms: t.live, text: words.slice(0, 90), full: words });
        edgeDone('stt>t1', p.ms);
        return;
      }
      case 'concierge.text': node('t1', { state: 'done', text: String(p.text || '').slice(0, 90), full: String(p.text || '') }); return;
      case 'done.concierge.answer': {
        // A line the server wrote whole (no deltas) arrives here only.
        let said = '';
        try { said = String(JSON.parse(String(p.out || '{}')).text || ''); } catch (e) { /* no text */ }
        const text = nodes.t1.text && nodes.t1.text !== '\u2014' ? nodes.t1.text : said.slice(0, 90);
        node('t1', { state: 'done', ms: nodes.t1.ms != null ? nodes.t1.ms : p.ms, text, full: nodes.t1.full || said });
        return;
      }
      case 'fail.concierge.answer': {
        // A structured route drops the streamed answer on purpose; that is not a failure to show in red.
        const cancelled = /cancel/i.test(String(p.error || ''));
        node('t1', { state: 'done', ms: nodes.t1.ms != null ? nodes.t1.ms : p.ms, full: String(p.error || ''),
          text: cancelled ? 'dropped for the route' : String(p.error || 'failed') });
        return;
      }
      case 'concierge.job': {
        const t = owner();
        const st = String(p.status || '');
        t.busy = true;
        t.jobStatus = st;
        t.jobAt = t.jobAt || at;
        const id = String(p.id || '').slice(0, 8);
        if (st === 'running') { edgeOn('stt>t3'); node('t3', { state: 'active', text: 'job ' + id, full: 'Thinking job ' + id + ' running' }); }
        if (st === 'done') { edgeDone('stt>t3', p.ms); t.job = p.ms == null ? t.job : p.ms; node('t3', { state: 'done', ms: t.job, text: 'answer ready' }); }
        if (st === 'failed' || st === 'cancelled' || st === 'interrupted') {
          edgeDone('stt>t3', p.ms);
          node('t3', { state: 'error', ms: p.ms, text: st, full: 'Thinking job ' + id + ' ' + st });
        }
        return;
      }
      case 'concierge.next': {
        const text = String(p.text || '');
        if (p.progress) { node('t3', { state: 'active', text: text.slice(0, 90), full: text }); return; }
        const t = owner();
        t.busy = true;
        if (t.jobAt && t.job == null) t.job = Math.round(at - t.jobAt);
        t.jobStatus = 'done';
        node('t3', { state: 'done', ms: t.job, text: text.slice(0, 90), full: text });
        node('t1', { state: 'done', text: text.slice(0, 90), full: text });
        edgeFlash('t3>t1');
        return;
      }
      case 'call.concierge.speakAnswer': speakTurn = voiceOwner(); node('tts', { state: 'active' }); edgeOn('t1>tts'); return;
      case 'tts.start': {
        const t = voiceOwner();
        t.busy = true;
        t.ttsAt = t.ttsAt == null ? at : t.ttsAt;
        node('tts', { state: 'active', text: String(p.text || '').slice(0, 50) || 'rendering', full: String(p.text || '') });
        edgeOn('t1>tts');
        return;
      }
      case 'tts.done': {
        edgeDone('t1>tts', p.ms);
        node('tts', { state: 'done', ms: p.ms, text: p.bytes ? Math.round(p.bytes / 1024) + ' kB' : 'rendered' });
        const t = voiceOwner();
        if (t.tts == null) t.tts = p.ms == null ? null : Math.round(p.ms);
        if (!t.ttsDone) { t.ttsDone = true; edgeOn('tts>spk'); }
        return;
      }
      case 'tts.fail': edgeDone('t1>tts'); node('tts', { state: 'error', text: 'no audio' }); return;
      case 'audio.play': {
        const t = voiceOwner();
        t.busy = true;
        if (t.tts == null && t.ttsAt != null) t.tts = Math.round(at - t.ttsAt);
        node('spk', { state: 'active', ms: t.tts, text: String(p.text || '').slice(0, 60) || nodes.t1.text || 'playing', full: nodes.t1.full || String(p.text || '') });
        edgeDone('tts>spk', t.tts);
        return;
      }
      case 'audio.end':
        node('spk', { state: 'done' });
        if (nodes.t3.state === 'idle') node('t3', { state: 'skipped', why: 'no job this turn', text: 'not needed' });
        if (speakTurn) speakTurn.ended = true;
        if (cur) cur.ended = true;
        return;
      case 'reply.truncated': node('spk', { text: 'cut off, ' + String(p.unsaid || '').split(/\s+/).filter(Boolean).length + ' words unsaid' }); return;
      default:
        if (failNode[name]) {
          const why = String(p.error || 'failed');
          // A turn cancelled because the guest spoke over it is not a failure: show it quietly.
          node(failNode[name], { state: /cancel/i.test(why) ? 'done' : 'error', ms: p.ms, text: why.slice(0, 60), full: why });
        }
    }
  }
  function routeText(out) {
    try {
      const o = JSON.parse(String(out || ''));
      return [o.kind, o.value].filter(Boolean).join(' \u00b7 ') || 'route';
    } catch (e) { return String(out || '').replace(/"/g, '').slice(0, 40) || 'route'; }
  }

  /* ------------------------------------------------------------ explain (hover, focus, tap) */
  const EDGE_ROLE = (id) => {
    const [a, b] = id.split('>');
    const map = {
      'mic>stt': 'The recording is sent to speech to text when the turn ends.',
      'stt>t2': 'The transcript goes to the decision tier: what kind of turn is this?',
      'stt>t1': 'The transcript goes to the live model, which starts answering at once.',
      'stt>t3': 'The transcript goes to the big model as a background job.',
      't2>tts': 'A decided turn is spoken.',
      't1>tts': 'The live reply is cut into sentences and rendered one by one.',
      't3>tts': 'A finished job is spoken.',
      'tts>spk': 'Each rendered sentence goes to the speaker as soon as it is ready.',
      't3>t1': 'The job\u2019s answer comes back and becomes the next spoken line.',
      'spk>mic': 'The guest spoke over BellBot: the reply was cut where they began.',
    };
    return map[id] || (a + ' to ' + b);
  };
  function explain(kind, id) {
    let html = '';
    if (kind === 'node') {
      const n = nodes[id];
      const grade = id === 't2' ? models.decision : id === 't1' ? models.live : id === 't3' ? models.big : '';
      html = '<b>' + LABEL[id].replace(/&middot;/g, '\u00b7') + (grade ? ' \u00b7 ' + grade : '') + '</b> \u2014 ' + ROLE[id] +
        ' <span class="vf-dt">Now: ' + n.state + (n.ms != null ? ', ' + fmt(n.ms) : '') + (n.why ? ' (' + esc(n.why) + ')' : '') + '.</span>' +
        (n.full ? ' <span class="vf-dt">Text: \u201c' + esc(n.full.slice(0, 400)) + '\u201d</span>' : '');
    } else {
      const e = edges[id];
      const [a, b] = id.split('>');
      html = '<b>' + a.toUpperCase() + ' \u2192 ' + b.toUpperCase() + '</b> \u2014 ' + EDGE_ROLE(id) +
        ' <span class="vf-dt">' + (e.on ? 'In flight now.' : e.ms != null ? 'Took ' + fmt(e.ms) + '.' : 'Not used this turn.') + '</span>';
    }
    if (detailEl.innerHTML !== html) detailEl.innerHTML = html;
  }
  host.addEventListener('pointerover', (ev) => {
    const el = ev.target.closest && ev.target.closest('[data-node],[data-edge]');
    if (el) explain(el.dataset.node ? 'node' : 'edge', el.dataset.node || el.dataset.edge);
  });
  host.addEventListener('focusin', (ev) => {
    const el = ev.target.closest && ev.target.closest('[data-node],[data-edge]');
    if (el) explain(el.dataset.node ? 'node' : 'edge', el.dataset.node || el.dataset.edge);
  });
  host.addEventListener('click', (ev) => {
    const el = ev.target.closest && ev.target.closest('[data-node],[data-edge]');
    if (el) explain(el.dataset.node ? 'node' : 'edge', el.dataset.node || el.dataset.edge);
  });

  /* ------------------------------------------------------------ draw (only while the tab is showing) */
  function visible() {
    return !!(panel.open && !panel.hidden && !document.hidden && tab && tab.getAttribute('aria-selected') === 'true');
  }
  let timer = 0;
  function dirty() {
    if (timer || !visible()) return;
    timer = setTimeout(draw, 90);
  }
  const setText = (el, text) => { if (el && el.textContent !== text) el.textContent = text; };
  function draw() {
    timer = 0;
    if (!visible()) return;
    for (const id of NODES) {
      const n = nodes[id], d = nodeEls[id];
      if (d.el.dataset.state !== n.state) d.el.dataset.state = n.state;
      setText(d.ms, fmt(n.ms));
      setText(d.line, n.text || '\u2014');
      const grade = id === 't2' ? models.decision : id === 't1' ? models.live : id === 't3' ? models.big : '';
      setText(d.model, grade);
      if (d.el.title !== ROLE[id]) d.el.title = ROLE[id];
    }
    for (const id of EDGES) {
      const e = edges[id], d = edgeEls[id];
      const on = e.on ? '1' : '';
      if ((d.el.getAttribute('data-on') || '') !== on) { if (on) d.el.setAttribute('data-on', on); else d.el.removeAttribute('data-on'); }
      setText(d.ms, e.on ? '\u2026' : fmt(e.ms));
    }
    const busy = turns.filter((t) => t.busy);
    const last = busy.filter((t) => t.decWhat).slice(-1)[0] || busy.slice(-1)[0];
    const dec = last && last.decWhat ? last.decWhat + (last.decBy ? ' \u00b7 ' + last.decBy : '') : '\u2014';
    setText(decisionEl, 'Decision: ' + dec);
    decisionEl.dataset.what = last && last.decWhat || '';
    drawTurns();
  }
  function drawTurns() {
    const rows = turns.filter((t) => t.busy).slice(-5);
    const sig = rows.map((t) => [t.n, t.stt, t.dec, t.live, t.job, t.jobStatus, t.tts, t.barge].join('|')).join(';');
    if (sig === lastTurns) return;
    lastTurns = sig;
    turnEl.innerHTML = '<li class="vf-turn vf-head"><span>#</span><span>STT</span><span>decide</span><span>live</span>' +
      '<span>job</span><span>TTS</span><span>barge</span></li>' + rows.map((t) => '<li class="vf-turn">' +
      '<span>' + t.n + '</span>' +
      '<span class="' + slow(t.stt) + '">' + fmt(t.stt) + '</span>' +
      '<span class="' + slow(t.dec) + '" title="' + esc(t.decBy) + '">' + fmt(t.dec) + '</span>' +
      '<span class="' + slow(t.live) + '">' + fmt(t.live) + '</span>' +
      '<span class="' + slow(t.job) + '">' + (t.job == null && !t.jobStatus ? '\u2014' : fmt(t.job) + (t.jobStatus ? ' ' + esc(t.jobStatus) : '')) + '</span>' +
      '<span class="' + slow(t.tts) + '">' + fmt(t.tts) + '</span>' +
      '<span>' + (t.barge ? 'barge-in' : '\u2014') + '</span></li>').join('');
  }

  /* ------------------------------------------------------------ ring buffer and lifecycle */
  const ring = [], RING = 200;
  let built = false;
  if (typeof window.bellbotTraceSubscribe !== 'function') {
    detailEl.textContent = 'No local trace in this build: the flow is drawn by the dev backend (browser).';
  } else {
    window.bellbotTraceSubscribe((name, payload, at) => {
      ring.push({ name, payload, at: typeof at === 'number' ? at : 0 });
      if (ring.length > RING) ring.shift();
      if (built) apply(name, payload, at);
    });
  }
  function rebuild() {
    for (const id of EDGES) clearTimeout(edges[id].timer);
    answerTurn = null;
    speakTurn = null;
    nodes = blankNodes();
    edges = blankEdges();
    models = { decision: '', live: '', big: '' };
    turns = [];
    cur = null;
    seq = 0;
    lastTurns = '';
    for (const ev of ring) apply(ev.name, ev.payload, ev.at);
    built = true;
  }
  let shown = false;
  function sync() {
    const v = visible();
    if (v) {
      panel.dataset.voiceFlow = '1';
      rebuild();
      if (timer) { clearTimeout(timer); timer = 0; }
      draw();
    } else if (shown) {
      delete panel.dataset.voiceFlow;
      if (timer) { clearTimeout(timer); timer = 0; }
    }
    shown = v;
  }
  panel.addEventListener('toggle', sync);
  panel.addEventListener('click', (ev) => { if (ev.target.closest && ev.target.closest('[data-debug-tab]')) requestAnimationFrame(sync); });
  document.addEventListener('visibilitychange', sync);
  sync();
})();
