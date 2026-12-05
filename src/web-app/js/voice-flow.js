/* Voice flow: the operator's view of one turn, inside the debug panel's Flow tab.
   One turn reads left to right — mic, STT, the decision, the live reply, TTS, speaker — with the
   thinking model as a branch below the live reply: the decision says which way the turn goes, and a
   delegated turn hands the question down to the big model and takes its answer back up.
   Alongside, the conversation as the guest and BellBot actually had it, each line tagged with the step
   that produced it. Nothing is drawn while the panel is shut: events land in a 200-event ring, and
   opening the tab rebuilds the view from it. Hover, focus or tap a step for what it is and its text. */
(() => {
  'use strict';
  const panel = document.getElementById('cameraDebug');
  const host = document.getElementById('voiceFlow');
  if (!panel || !host) return;
  const tab = panel.querySelector('[data-debug-tab="flow"]');

  const NODES = ['mic', 'stt', 't2', 't1', 't3', 'tts', 'spk'];
  const EDGES = ['mic>stt', 'stt>t2', 't2>t1', 't1>t3', 't3>t1', 't1>tts', 'tts>spk', 'spk>mic'];
  const DECISIONS = ['none', 'unclear', 'delegate', 'side', 'noise', 'map', 'navigate', 'nearby', 'ride', 'stay', 'checkin'];
  const LABEL = { mic: 'Mic &middot; VAD', stt: 'STT', t2: 'Decision', t1: 'Live reply', t3: 'Big model', tts: 'TTS', spk: 'Speaker' };
  const ROLE = {
    mic: 'Microphone and voice activity detection: when the guest spoke, how long, and the words as they were heard.',
    stt: 'Speech to text, on this machine (Parakeet). One final transcript per turn, after the endpoint.',
    t2: 'Decision tier: rules first, then one small model call that classifies the turn — none, unclear, delegate, side talk, noise. It decides which way the turn flows.',
    t1: 'Live reply: the model that answers straight away, streamed token by token while the guest waits. On a delegated turn it also says the big model\u2019s answer as the next line.',
    t3: 'Thinking tier: a background job for the big model. The live reply hands it the question; its answer comes back up to the live reply.',
    tts: 'Text to speech with the open voices on this machine: one request per sentence, played as it arrives.',
    spk: 'The speaker: playback of the rendered reply. A barge-in cuts it where the guest spoke.',
  };
  const shortModel = (id) => {
    const m = String(id || '').match(/(\d+(?:\.\d+)?b(?:[-_][a-z]+)?)$/i);
    return m ? m[1].replace(/(\d+)b/i, '$1B') : String(id || '');
  };
  const NODE = (id) => '<div class="vf-node vf-' + id + '" data-node="' + id + '" tabindex="0" role="button">' +
    '<span class="vf-head"><i class="vf-dot"></i><b>' + LABEL[id] + '</b><span class="vf-model"></span></span>' +
    '<span class="vf-ms">&#8212;</span><span class="vf-line">&#8212;</span></div>';
  const EDGE = (id, vertical) => '<span class="vf-edge' + (vertical ? ' vf-v' : '') + '" data-edge="' + id + '" tabindex="0" role="button">' +
    '<b class="vf-bubble"></b><i></i><s></s></span>';
  host.innerHTML = '<div class="vf-top"><h3 class="vf-title">Voice flow</h3><span class="vf-decision" data-decision>&#8212;</span><span class="vf-decision vf-checkin" data-checkin hidden></span></div>' +
    '<p class="vf-models" data-models>live &#8212; &middot; decision &#8212; &middot; big &#8212;</p>' +
    '<div class="vf-body">' +
      '<div class="vf-grid">' +
        NODE('mic') + NODE('stt') + NODE('t2') + NODE('t1') + NODE('t3') + NODE('tts') + NODE('spk') +
        '<span class="vf-col vf-e0 vf-center">' + EDGE('mic>stt') + '</span>' +
        '<span class="vf-col vf-e1 vf-center">' + EDGE('stt>t2') + '</span>' +
        '<span class="vf-col vf-e2 vf-center">' + EDGE('t2>t1') + '</span>' +
        '<span class="vf-col vf-e4 vf-center">' + EDGE('t1>tts') + '</span>' +
        '<span class="vf-col vf-e5 vf-center">' + EDGE('tts>spk') + '</span>' +
        '<span class="vf-vert">' + EDGE('t1>t3', true) + EDGE('t3>t1', true) + '</span>' +
        '<div class="vf-chips" data-chips>' + DECISIONS.map((d) => '<span data-branch="' + d + '">' + d + '</span>').join('') + '</div>' +
      '</div>' +
      '<aside class="vf-chat"><h4>Conversation</h4><ol data-chat tabindex="0" aria-label="Conversation as it happened"></ol></aside>' +
    '</div>' +
    '<p class="vf-return"><span data-edge="spk>mic" tabindex="0" role="button">Speaker &rarr; mic &middot; barge-in</span></p>' +
    '<p class="vf-detail" data-detail>Hover or tap a step: what it is, what it decided, the whole text.</p>' +
    '<ol class="vf-turns" aria-label="Last turns"></ol>';

  const nodeEls = {}, edgeEls = {};
  for (const id of NODES) {
    const el = host.querySelector('[data-node="' + id + '"]');
    nodeEls[id] = { el, ms: el.querySelector('.vf-ms'), line: el.querySelector('.vf-line'), model: el.querySelector('.vf-model') };
  }
  for (const id of EDGES) {
    const el = host.querySelector('[data-edge="' + id + '"]');
    edgeEls[id] = { el, ms: el.querySelector('s'), bubble: el.querySelector('.vf-bubble') };
  }
  const turnEl = host.querySelector('.vf-turns');
  const detailEl = host.querySelector('[data-detail]');
  const decisionEl = host.querySelector('[data-decision]');
  const modelsEl = host.querySelector('[data-models]');
  const chipsEl = host.querySelector('[data-chips]');
  const checkinEl = host.querySelector('[data-checkin]');
  let checkin = null;   // the check-in route: { step, name } while the guest talks through it
  const chatEl = host.querySelector('[data-chat]');
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  /* ------------------------------------------------------------ state (plain objects; no DOM until draw) */
  const blankNodes = () => NODES.reduce((o, id) => { o[id] = { state: 'idle', ms: null, text: '', full: '', why: '' }; return o; }, {});
  const blankEdges = () => EDGES.reduce((o, id) => { o[id] = { on: false, ms: null, timer: 0, note: '' }; return o; }, {});
  let nodes = blankNodes(), edges = blankEdges(), turns = [], cur = null, seq = 0, lastTurns = '', lastChat = '';
  let models = { decision: '', live: '', big: '' };
  let chosen = '';      // this turn's decision, for the branch chips
  let chat = [];        // the conversation as it happened: { who, text, ignored }
  let answerTurn = null, speakTurn = null;
  const owner = () => answerTurn || cur || begin();
  const voiceOwner = () => speakTurn || answerTurn || cur || begin();

  // What an arrow carries: the words of the step it leaves, so a turn is read as well as watched.
  function carried(id) {
    const cut = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 46);
    switch (id) {
      case 'mic>stt': return cut(nodes.mic.full || nodes.mic.text);
      case 'stt>t2': return cut(nodes.stt.full || nodes.stt.text);
      case 't2>t1': return cut(chosen || nodes.t2.text);
      case 't1>t3': return cut(nodes.stt.full || nodes.stt.text);
      case 't3>t1': return cut(nodes.t3.full || nodes.t3.text);
      case 't1>tts': return cut(nodes.t1.full || nodes.t1.text);
      case 'tts>spk': return cut(nodes.t1.full || nodes.t1.text);
      default: return '';
    }
  }
  const fmt = (ms) => (ms == null || !isFinite(ms) ? '\u2014' : ms >= 1000 ? (ms / 1000).toFixed(ms >= 10000 ? 0 : 1) + 's' : Math.round(ms) + 'ms');
  const slow = (ms) => (ms == null || !isFinite(ms) ? '' : ms > 3000 ? 'vslow' : ms > 1000 ? 'slow' : '');

  function node(id, patch) {
    const n = nodes[id];
    let changed = false;
    for (const k in patch) if (patch[k] !== undefined && n[k] !== patch[k]) { n[k] = patch[k]; changed = true; }
    if (changed) dirty();
  }
  function edgeOn(id, note) { const e = edges[id]; clearTimeout(e.timer); e.on = true; e.ms = null; if (note !== undefined) e.note = note; dirty(); }
  function edgeDone(id, ms) { const e = edges[id]; clearTimeout(e.timer); e.on = false; if (ms != null) e.ms = Math.round(ms); dirty(); }
  function edgeFlash(id, note) {
    const e = edges[id];
    clearTimeout(e.timer);
    e.on = true;
    if (note !== undefined) e.note = note;
    e.timer = setTimeout(() => { e.on = false; dirty(); }, 1600);
    dirty();
  }
  function begin() {
    cur = { n: ++seq, guest: '', spokeAt: null, guestDone: false, ended: false, busy: false, answerAt: null,
      stt: null, dec: null, decBy: '', decWhat: '', decValue: '', decModel: '', live: null, reply: '',
      job: null, jobId: '', jobStatus: '', jobProgress: '', jobAt: null, tts: null, ttsAt: null,
      joined: 0, interrupted: false, ttsDone: false, barge: '' };
    turns.push(cur);
    while (turns.length > 5) turns.shift();
    dirty();
    return cur;
  }
  function say(who, text, id) {
    if (!text) return;
    // One spoken line per job: each streamed chunk and the final line carry the whole text so far, and a reload
    // restores it again, so the line is updated in place, never added twice.
    if (id) {
      const had = chat.find((c) => c.who === who && c.id === id);
      if (had) { if (had.text !== String(text)) { had.text = String(text); dirty(); } return; }
    }
    const entry = { who, text: String(text), ...(id ? { id } : {}) };
    // The live reply reads before the job it handed off: the job's transcript stays below it.
    const last = chat[chat.length - 1];
    if (who === 'live' && last && last.who === 'job' && !last.lived) { last.lived = true; chat.splice(chat.length - 1, 0, entry); }
    else chat.push(entry);
    while (chat.length > 14) chat.shift();
    dirty();
  }
  function jobEntry(id) {
    if (!id || chat.some((c) => c.who === 'job' && c.id === id)) return;
    chat.push({ who: 'job', id, text: '' });
    while (chat.length > 14) chat.shift();
    dirty();
  }

  /* ------------------------------------------------------------ a job's live transcript (job.dbg) */
  // Like a coding agent's: each tool call with its arguments, result and time, the thinking model's reasoning as it
  // streams, retries, the answer. Kept outside the 200-event ring (thinking deltas would push the turn out of it) and
  // across rebuilds; drawn in place, so an opened row stays open while the job grows.
  const jobs = new Map();
  function jobEvent(p) {
    const id = String(p && p.id || ''), e = p && p.e || {};
    if (!id) return;
    let j = jobs.get(id);
    if (!j) {
      j = { id, items: [], status: 'running', at: performance.now(), endAt: 0, answer: '', places: [], ms: null, el: null };
      jobs.set(id, j);
      while (jobs.size > 6) jobs.delete(jobs.keys().next().value);
    }
    const find = (key) => j.items.find((r) => r.key === key);
    if (e.t === 'tool') {
      let row = find(e.call);
      if (!row) { row = { kind: 'tool', key: e.call, at: performance.now() }; j.items.push(row); }
      Object.assign(row, { tool: e.tool, args: e.args || '', status: e.status, ms: e.ms, summary: e.summary || '' });
    } else if (e.t === 'think') {
      const key = 'think' + e.attempt;
      let row = find(key);
      if (!row) { row = { kind: 'think', key, attempt: e.attempt, model: e.model || '', text: '', added: '', chars: 0, ms: 0, at: performance.now(), state: 'streaming' }; j.items.push(row); }
      if (e.phase === 'delta' && e.text) { row.text += e.text; row.added += e.text; }
      row.chars = e.chars || row.text.length;
      row.ms = e.ms || row.ms;
      if (e.phase === 'answer') row.state = 'answered';
      else if (e.phase === 'end' && row.state === 'streaming') row.state = 'ended';
    } else if (e.t === 'retry') {
      j.items.push({ kind: 'retry', key: 'retry' + j.items.length, ...e });
    } else if (e.t === 'end') {
      Object.assign(j, { status: e.status || 'done', answer: e.answer || '', places: e.places || [], ms: e.ms == null ? null : e.ms, endAt: performance.now() });
      for (const r of j.items) { if (r.kind === 'think' && r.state === 'streaming') r.state = 'ended'; if (r.kind === 'tool' && r.status === 'running') r.status = 'failed'; }
    }
    j.changed = true;
    if (built) { jobEntry(id); jobsDirty(); }
  }
  const secs = (ms) => (ms >= 10000 ? Math.round(ms / 1000) : (ms / 1000).toFixed(1)) + 's';
  const jobStats = (j) => {
    const tools = j.items.filter((r) => r.kind === 'tool').length;
    const think = j.items.filter((r) => r.kind === 'think').slice(-1)[0];
    const elapsed = (j.endAt || performance.now()) - j.at;
    const thinking = think && think.state === 'streaming' && j.status === 'running';
    const running = j.items.some((r) => r.kind === 'tool' && r.status === 'running');
    return { tools, think, elapsed, thinking, running };
  };
  function jobLabel(j) {
    const s = jobStats(j);
    const n = s.tools + ' tool' + (s.tools === 1 ? '' : 's');
    if (j.status !== 'running') return j.status + ' ' + secs(j.ms != null ? j.ms : s.elapsed) + ' \u00b7 ' + n;
    if (s.thinking) return 'thinking ' + secs(performance.now() - s.think.at) + ' \u00b7 ' + n;
    if (s.think && s.think.state === 'answered') return 'answering ' + secs(s.elapsed) + ' \u00b7 ' + n;
    return (s.running ? 'looking up ' : 'working ') + secs(s.elapsed) + ' \u00b7 ' + n;
  }
  const make = (tag, cls, html) => { const el = document.createElement(tag); if (cls) el.className = cls; if (html) el.innerHTML = html; return el; };
  function rowEl(r) {
    if (r.kind === 'tool') {
      const el = make('details', 'vf-step vf-tool', '<summary><i class="vf-spin"></i><b></b><code></code><span class="vf-res"></span><span class="vf-sms"></span></summary><p class="vf-more"></p>');
      return el;
    }
    if (r.kind === 'think') {
      const el = make('details', 'vf-step vf-think', '<summary><i class="vf-spin"></i><b></b><span class="vf-res"></span><span class="vf-sms"></span></summary><pre class="vf-thought"></pre>');
      el.open = true;
      el.querySelector('pre').addEventListener('scroll', (ev) => { const pre = ev.currentTarget; r.stuck = pre.scrollHeight - pre.scrollTop - pre.clientHeight <= 8; });
      r.stuck = true;
      return el;
    }
    if (r.kind === 'retry') return make('div', 'vf-step vf-retry', '<i>\u21bb</i> ' + (r.giveUp
      ? 'attempt ' + esc(r.attempt) + ' gave no answer \u00b7 no retry left \u00b7 reason: ' + esc(String(r.reason || '').replace(/-/g, ' '))
      : 'attempt ' + esc(r.attempt) + ' \u00b7 ' + esc(shortModel(r.model) || r.model || '') + ' \u00b7 max_tokens ' + esc(r.maxTokens) + ' \u00b7 reason: ' + esc(String(r.reason || '').replace(/-/g, ' '))));
    return make('div', 'vf-step');
  }
  function fillRow(r) {
    const el = r.el;
    if (r.kind === 'tool') {
      if (el.dataset.st !== r.status) el.dataset.st = r.status;
      setText(el.querySelector('b'), r.tool);
      setText(el.querySelector('code'), r.args);
      setText(el.querySelector('.vf-res'), r.status === 'running' ? '\u2026' : r.summary);
      setText(el.querySelector('.vf-sms'), r.status === 'running' ? secs(performance.now() - r.at) : fmt(r.ms));
      setText(el.querySelector('.vf-more'), (r.args ? r.tool + '(' + r.args + ')' : r.tool) + ' \u2192 ' + (r.summary || r.status));
    } else if (r.kind === 'think') {
      const live = r.state === 'streaming';
      el.dataset.st = live ? 'running' : 'done';
      setText(el.querySelector('b'), live ? 'Thinking\u2026' : 'Thought' + (r.attempt > 1 ? ' (attempt ' + r.attempt + ')' : ''));
      setText(el.querySelector('.vf-res'), r.chars.toLocaleString() + ' chars \u00b7 ~' + Math.round(r.chars / 4).toLocaleString() + ' tok');
      setText(el.querySelector('.vf-sms'), live ? secs(performance.now() - r.at) : r.ms ? secs(r.ms) : '\u2014');
      const pre = el.querySelector('pre');
      if (r.added) { pre.insertAdjacentText('beforeend', r.added); r.added = ''; if (r.stuck) pre.scrollTop = pre.scrollHeight; }
      // The answer started: the reasoning folds to its one line (still there to open).
      if (!live && !r.folded) { r.folded = true; el.open = false; }
    }
  }
  function jobEl(j) {
    if (!j.el) {
      j.el = make('li', 'vf-msg vf-job', '<span class="vf-who"></span><div class="vf-steps"></div><div class="vf-final" hidden></div>');
      j.el.dataset.who = 'job';
      for (const r of j.items) { r.el = null; if (r.kind === 'think') r.added = r.text; }
    }
    return j.el;
  }
  function fillJob(j) {
    const el = jobEl(j);
    el.dataset.st = j.status;
    setText(el.querySelector('.vf-who'), 'Big model \u00b7 ' + shortModel(models.big || 'job') + ' \u00b7 ' + jobLabel(j));
    const steps = el.querySelector('.vf-steps');
    for (const r of j.items) {
      if (!r.el) { r.el = rowEl(r); steps.appendChild(r.el); }
      fillRow(r);
    }
    const fin = el.querySelector('.vf-final');
    const show = j.status !== 'running';
    if (fin.hidden === show) fin.hidden = !show;
    if (show && !fin.dataset.done) {
      fin.dataset.done = '1';
      fin.innerHTML = j.status === 'done'
        ? '<b>Answer</b> <span>' + esc(j.answer || '(empty)') + '</span>' + (j.places.length ? '<span class="vf-places">Map: ' + j.places.map(esc).join(' \u00b7 ') + '</span>' : '')
        : '<b>' + esc(j.status) + '</b>';
    }
  }
  let jobsTimer = 0;
  function jobsDirty() {
    if (jobsTimer || !visible()) return;
    jobsTimer = setTimeout(drawJobs, 120);
  }
  // The big node says what the job is doing right now; a running job ticks its clocks once a second.
  function drawJobs() {
    jobsTimer = 0;
    if (!visible()) return;
    let live = null;
    for (const j of jobs.values()) {
      if (j.el && j.el.isConnected) fillJob(j);
      if (j.status === 'running') live = j;
    }
    if (live) {
      const s = jobStats(live);
      node('t3', { state: 'active', ms: Math.round(s.elapsed), text: jobLabel(live) });
    }
    if (chatStuck) chatEl.scrollTop = chatEl.scrollHeight;
  }
  setInterval(() => { for (const j of jobs.values()) if (j.status === 'running') { jobsDirty(); return; } }, 1000);

  /* ------------------------------------------------------------ events -> state */
  const failNode = { 'fail.voice.finish': 'stt', 'fail.concierge.answer': 't1', 'fail.concierge.route': 't2', 'fail.concierge.speakAnswer': 'tts' };
  function apply(name, p, at) {
    p = p || {};
    if (typeof at !== 'number') at = 0;
    switch (name) {
      case 'concierge.models': {
        // The three configured ids, whole: the header names them and each turn's line repeats its own.
        models = { decision: String(p.decision || ''), live: String(p.live || ''), big: String(p.big || '') };
        const t = owner();
        if (p.joined) t.joined = Number(p.joined) || 1;
        if (p.interrupted) t.interrupted = true;
        const last = chat[chat.length - 1];
        if (last && last.who === 'guest') {
          if (p.joined) last.joined = Number(p.joined) || 1;
          if (p.interrupted) last.interrupted = true;
        }
        dirty();
        return;
      }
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
        const gone = p.ok === false && /cancel/i.test(String(p.text || ''));
        const words = String(p.text || '');
        node('stt', { state: p.ok === false && !gone ? 'error' : 'done', ms: cur.stt, full: words,
          text: p.ok === false ? (gone ? 'turn cancelled' : words.slice(0, 70) || 'transcription failed') : words.slice(0, 70) });
        edgeDone('mic>stt', p.ms);
        if (words && !gone) { say('guest', words); if (cur) cur.guest = words; }
        return;
      }
      // The check-in route: the server's rule moved the page into check-in; then each step is the page's rules,
      // with fixed copy, and no model sees the guest's words or anything read from the ID.
      case 'concierge.checkin': checkin = { step: 1, name: 'booking code' }; chosen = 'checkin'; dirty(); return;
      case 'checkin.enter': checkin = checkin || { step: 1, name: 'booking code' }; dirty(); return;
      case 'checkin.step': checkin = { step: Number(p.step) || 0, name: String(p.name || p.key || '') }; dirty(); return;
      case 'checkin.leave': checkin = null; say('checkin', 'check-in cancelled'); return;
      case 'checkin.done': checkin = null; say('checkin', 'check-in done: the stay is open'); return;
      case 'checkin.turn': {
        const t = cur && !cur.decWhat ? cur : begin();
        t.busy = true;
        t.dec = 0;
        t.decBy = 'rules (page)';
        t.decWhat = 'checkin';
        t.decValue = String(p.action || '') + (p.step ? ' · step ' + p.step : '');
        t.decModel = 'page';
        chosen = 'checkin';
        node('t2', { state: 'done', ms: 0, text: 'checkin · ' + (p.action || '') + ' · rules', full: 'Check-in step ' + (p.step || '?') + ' (' + (p.key || '') + '): ' + (p.action || '') + ', by the page’s rules. No model sees these words.' });
        node('t3', { state: 'skipped', ms: null, why: 'check-in steps run on the page', text: 'not taken · checkin' });
        if (p.action === 'side') { const last = chat[chat.length - 1]; if (last && last.who === 'guest') last.ignored = true; say('side', 'not for the check-in, not answered'); }
        return;
      }
      case 'checkin.say': {
        const t = cur || begin();
        t.reply = String(p.text || '');
        node('t1', { state: 'done', ms: 0, text: 'fixed copy · ' + String(p.text || '').slice(0, 80), full: 'Fixed check-in copy (' + (p.key || '') + '), not the live model: ' + String(p.text || '') });
        say('checkin', p.text);
        return;
      }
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
        t.decValue = String(p.value || '');
        t.decModel = models.decision;
        const what = [p.decision, p.value].filter(Boolean).join(' ');
        // The decision is the switch: its edge carries the word, and only the branch it chose lights up.
        chosen = String(p.decision || '');
        node('t2', { state: 'done', ms: t.dec, text: what + (p.by ? ' \u00b7 ' + p.by : ''),
          full: 'Decision: ' + what + (p.by ? ' (by ' + p.by + ')' : '') + ' in ' + fmt(t.dec) });
        edgeDone('stt>t2', p.ms);
        edgeOn('t2>t1', what);
        if (p.decision !== 'delegate') {
          node('t3', { state: 'skipped', ms: null, why: 'the decision was ' + what, text: 'not taken \u00b7 ' + (p.decision || 'none') });
          if (p.decision === 'side' || p.decision === 'noise') {
            const last = chat[chat.length - 1];
            if (last && last.who === 'guest') last.ignored = true;
            say(p.decision, p.decision === 'side' ? 'side talk, not answered' : 'noise, not answered');
          }
        }
        return;
      }
      case 'call.concierge.answer': {
        if (!cur || cur.ended || cur.answerAt) begin();
        answerTurn = cur;
        cur.busy = true;
        cur.answerAt = at;
        node('t1', { state: 'active', text: '' });
        edgeOn('t2>t1', chosen || 'living');
        return;
      }
      case 'concierge.first': {
        const t = owner();
        t.busy = true;
        t.live = p.ms == null ? null : Math.round(p.ms);
        const words = String(p.text || '');
        t.reply = words;
        node('t1', { state: 'active', ms: t.live, text: words.slice(0, 90), full: words });
        edgeDone('t2>t1', p.ms);
        return;
      }
      case 'concierge.text': {
        const t = owner();
        t.reply = String(p.text || '');
        node('t1', { state: 'done', text: String(p.text || '').slice(0, 90), full: String(p.text || '') });
        if (String(p.text || '').trim().length > 2) say('live', p.text);
        return;
      }
      case 'done.concierge.answer': {
        let said = '';
        try { said = String(JSON.parse(String(p.out || '{}')).text || ''); } catch (e) { /* no text */ }
        const text = nodes.t1.text && nodes.t1.text !== '\u2014' ? nodes.t1.text : said.slice(0, 90);
        node('t1', { state: 'done', ms: nodes.t1.ms != null ? nodes.t1.ms : p.ms, text, full: nodes.t1.full || said });
        return;
      }
      case 'fail.concierge.answer': {
        const cancelled = /cancel/i.test(String(p.error || ''));
        node('t1', { state: 'done', ms: nodes.t1.ms != null ? nodes.t1.ms : p.ms, full: String(p.error || ''),
          text: cancelled ? 'dropped for the route' : String(p.error || 'failed') });
        return;
      }
      case 'concierge.route': {
        // Where the segment went: live, a new job, or an existing job by id (follow-up, status, cancel).
        const t = owner();
        const id = String(p.job || '').slice(0, 14);
        t.route = p.target + (id ? ' ' + id : '');
        if (p.target === 'followup' || p.target === 'status' || p.target === 'cancel') {
          const what = p.target === 'followup' ? (p.action === 'resumed' ? 'follow-up resumes' : 'follow-up into') : p.target === 'status' ? 'status of' : 'cancel';
          edgeOn('t1>t3', what + ' ' + id);
          node('t3', { state: 'active', text: what + ' job ' + id, full: 'Routed by ' + (p.by || '?') + ': ' + what + ' job ' + (p.job || '') });
        }
        return;
      }
      case 'concierge.job': {
        const t = owner();
        const st = String(p.status || '');
        t.busy = true;
        t.jobStatus = st || String(p.action || '');
        t.jobId = String(p.id || t.jobId);
        t.jobAt = t.jobAt || at;
        const id = String(p.id || '').slice(0, 8);
        if ((st === 'running' || st === 'started') && (p.action === 'started' || p.action === 'resumed')) jobEntry(String(p.id || ''));
        if ((st === 'running' || st === 'started') && p.action !== 'read') {
          const verb = p.action === 'steered' ? 'steered' : p.action === 'resumed' ? 'resumed' : 'delegate';
          edgeOn('t1>t3', verb);
          node('t3', { state: 'active', text: (verb === 'delegate' ? '' : verb + ' ') + 'job ' + id, full: 'Thinking job ' + p.id + ' ' + verb });
        }
        if (st === 'done') { edgeDone('t1>t3', p.ms); t.job = p.ms == null ? t.job : p.ms; node('t3', { state: 'done', ms: t.job, text: 'answer ready' }); }
        if (st === 'failed' || st === 'cancelled' || st === 'interrupted') {
          edgeDone('t1>t3', p.ms);
          node('t3', { state: 'error', ms: p.ms, text: st, full: 'Thinking job ' + id + ' ' + st });
        }
        return;
      }
      case 'concierge.next': {
        const text = String(p.text || '');
        if (p.progress) { owner().jobProgress = text; owner().jobStatus = 'running'; node('t3', { state: 'active', text: text.slice(0, 90), full: text }); return; }
        const t = owner();
        t.busy = true;
        if (t.jobAt && t.job == null) t.job = Math.round(at - t.jobAt);
        t.jobStatus = 'done';
        t.jobProgress = text;
        node('t3', { state: 'done', ms: t.job, text: text.slice(0, 90), full: text });
        node('t1', { state: 'done', text: text.slice(0, 90), full: text });
        edgeFlash('t3>t1', 'answer');
        // What BellBot said aloud from the job's answer: not the model's reasoning (that is the job's Thought row).
        say('said', text, String(p.id || t.jobId || ''));
        return;
      }
      case 'speech.ready': {
        // A finished job, before its answer is read: the flow view's BIG line closes with its total ms.
        const t = owner();
        t.busy = true;
        t.jobId = String(p.id || t.jobId);
        t.jobStatus = String(p.status || 'done');
        if (p.ms != null) t.job = Math.round(p.ms);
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
        if (nodes.t3.state === 'idle') node('t3', { state: 'skipped', why: 'no job this turn', text: 'not taken' });
        if (speakTurn) speakTurn.ended = true;
        if (cur) cur.ended = true;
        return;
      case 'reply.truncated': node('spk', { text: 'cut off, ' + String(p.unsaid || '').split(/\s+/).filter(Boolean).length + ' words unsaid' }); return;
      // A reloaded page: the conversation as the server's turn journal holds it (GET /api/dev/transcript), one
      // finished turn each, so the history survives the reload. Timings were not kept; the words and choices were.
      case 'turn.restored': {
        const t = begin();
        Object.assign(t, { guest: String(p.text || ''), guestDone: true, ended: true, busy: true, decWhat: String(p.decision || ''),
          decBy: String(p.by || '') + ' \u00b7 restored', reply: String(p.reply || ''), jobId: String(p.jobId || ''), jobStatus: String(p.jobStatus || ''),
          joined: Array.isArray(p.joins) && p.joins.length ? p.joins.length + 1 : 0, interrupted: !!p.truncated || !!p.interrupted });
        say('guest', t.guest);
        const last = chat[chat.length - 1];
        if (last && last.who === 'guest') { last.joined = t.joined; last.interrupted = t.interrupted; }
        if (p.ignored) { if (last) last.ignored = true; say(p.ignored, p.ignored === 'side' ? 'side talk, not answered' : 'noise, not answered'); }
        else if (t.reply) say('live', t.reply);
        if (t.jobId) jobEntry(t.jobId);
        return;
      }
      case 'answer.restored': say('said', String(p.text || ''), String(p.id || '')); return;
      default:
        if (failNode[name]) {
          const why = String(p.error || 'failed');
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
  const EDGE_ROLE = (id) => ({
    'mic>stt': 'The recording goes to speech to text when the turn ends.',
    'stt>t2': 'The transcript goes to the decision: what kind of turn is this?',
    't2>t1': 'The decision picks the way: none and unclear answer in the live reply, delegate hands the question to the thinking model, side talk and noise are not answered.',
    't1>t3': 'Delegation: the live reply hands the question to the big model and promises an answer.',
    't3>t1': 'The big model\u2019s answer comes back up; the live reply says it as the next line.',
    't1>tts': 'Each sentence of the reply is rendered as it is ready.',
    'tts>spk': 'A rendered sentence goes to the speaker at once.',
    'spk>mic': 'The guest spoke over BellBot: the reply was cut where they began.',
  }[id] || (id.split('>').join(' to ')));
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
      html = '<b>' + id.replace('>', ' \u2192 ').toUpperCase() + '</b> \u2014 ' + EDGE_ROLE(id) +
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
      setText(d.model, shortModel(grade));
      if (d.el.title !== ROLE[id]) d.el.title = ROLE[id];
    }
    for (const id of EDGES) {
      const e = edges[id], d = edgeEls[id];
      const on = e.on ? '1' : '';
      if ((d.el.getAttribute('data-on') || '') !== on) { if (on) d.el.setAttribute('data-on', on); else d.el.removeAttribute('data-on'); }
      setText(d.ms, e.on ? (e.note || '\u2026') : (e.ms != null ? fmt(e.ms) + (e.note && id === 't2>t1' ? ' ' + e.note : '') : fmt(e.ms)));
      setText(d.bubble, carried(id));
    }
    setText(modelsEl, 'live ' + (models.live || '\u2014') + ' \u00b7 decision ' + (models.decision || '\u2014') + ' \u00b7 big ' + (models.big || '\u2014'));
    const busy = turns.filter((t) => t.busy);
    const last = busy.filter((t) => t.decWhat).slice(-1)[0] || busy.slice(-1)[0];
    const dec = last && last.decWhat ? last.decWhat + (last.decBy ? ' \u00b7 ' + last.decBy : '') : '\u2014';
    setText(decisionEl, 'Decision: ' + dec);
    checkinEl.hidden = !checkin;
    setText(checkinEl, checkin ? 'Route: checkin · step ' + checkin.step + ' of 4' + (checkin.name ? ' · ' + checkin.name : '') : '');
    decisionEl.dataset.what = last && last.decWhat || '';
    for (const b of chipsEl.children) b.dataset.on = String(b.dataset.branch === chosen);
    drawChat();
    drawTurns();
  }
  // A conversation that grows must scroll: the newest line is read, not the oldest. Sticking is a property
  // of the panel, not the operator's pointer: scrolling up holds the view (a line about to be read), and
  // coming back to the bottom resumes the stick.
  let chatStuck = true;
  function drawChat() {
    const sig = chat.map((c) => c.who + ':' + (c.id || '') + c.text + (c.ignored ? '!' : '') + (c.joined ? '+' + c.joined : '') + (c.interrupted ? '~' : '')).join('\n');
    if (sig === lastChat) return;
    lastChat = sig;
    chatEl.innerHTML = chat.length ? chat.map((c) => c.who === 'job' ? '<li data-jobslot="' + esc(c.id) + '"></li>' : '<li class="vf-msg" data-who="' + c.who + (c.ignored ? ' ignored' : '') + '">' +
      '<span class="vf-who">' + (c.who === 'guest' ? 'Guest' : c.who === 'live' ? 'Live reply' : c.who === 'said' ? 'BellBot said (job answer)' : c.who === 'side' ? 'Side talk' : c.who === 'checkin' ? 'Check-in (fixed copy)' : 'Noise') +
      (c.joined ? ' <i class="vf-flag">joined:' + c.joined + '</i>' : '') + (c.interrupted ? ' <i class="vf-flag">interrupted</i>' : '') + '</span>' +
      '<span class="vf-said">' + esc(c.text.slice(0, 300)) + '</span></li>').join('')
      : '<li class="vf-msg vf-empty">Nothing yet: the guest\u2019s line and the reply land here.</li>';
    // A job's transcript is one element kept across redraws: its open rows and its thinking's scroll stay.
    for (const slot of chatEl.querySelectorAll('[data-jobslot]')) {
      const j = jobs.get(slot.dataset.jobslot);
      if (j) { slot.replaceWith(jobEl(j)); fillJob(j); } else slot.remove();
    }
    if (chatStuck) chatEl.scrollTop = chatEl.scrollHeight;
  }
  chatEl.addEventListener('scroll', () => {
    // 12 px of slack: a fractional scrollTop on a scaled display must not unstick the panel.
    chatStuck = chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight <= 12;
  });
  // Short labelled text per turn: which model did what, how long it took, and what it said. The same
  // names the server's journal uses (tier1.live, tier2.decision, the big job), without a new vocabulary.
  const mono = (id) => '<code>' + esc(id || '\u2014') + '</code>';
  const quote = (s, n) => {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    return t ? '\u201c' + esc(t.length > n ? t.slice(0, n - 1) + '\u2026' : t) + '\u201d' : '';
  };
  const fact = (tag, html) => '<p class="vf-fact"><span class="vf-tag">' + tag + '</span><span class="vf-val">' + html + '</span></p>';
  function drawTurns() {
    const rows = turns.filter((t) => t.busy).slice(-4);
    const sig = JSON.stringify([models, rows.map((t) => [t.n, t.guest, t.joined, t.interrupted, t.reply, t.live, t.dec,
      t.decWhat, t.decValue, t.decBy, t.decModel, t.jobId, t.jobStatus, t.jobProgress, t.job])]);
    if (sig === lastTurns) return;
    lastTurns = sig;
    turnEl.innerHTML = rows.map((t) => {
      const flags = [t.joined ? 'joined:' + t.joined : '', t.interrupted ? 'interrupted' : ''].filter(Boolean)
        .map((f) => '<i class="vf-flag">' + f + '</i>').join(' ');
      const guest = (quote(t.guest, 90) || '\u2014') + (flags ? ' ' + flags : '');
      const ignored = t.decWhat === 'side' || t.decWhat === 'noise';
      const live = t.decWhat === 'checkin' && t.decModel === 'page'
        ? (t.reply ? 'not called &mdash; fixed check-in copy &middot; ' + quote(t.reply, 120) : 'not called &mdash; nothing said back')
        : t.reply
        ? mono(models.live) + ' <span class="' + slow(t.live) + '">first token ' + fmt(t.live) + '</span> &middot; ' + quote(t.reply, 120)
        : ignored ? mono(models.live) + ' not called &mdash; the turn was ' + esc(t.decWhat)
        : mono(models.live) + ' waiting for the first token &hellip;';
      const dec = t.decWhat
        ? mono(t.decModel || models.decision) + ' ' + esc(t.decWhat) + (t.decValue && t.decValue !== t.decWhat ? ' ' + esc(t.decValue) : '') +
          ' &middot; by ' + esc(t.decBy || '?') + ' &middot; <span class="' + slow(t.dec) + '">' + fmt(t.dec) + '</span>'
        : mono(models.decision) + ' not decided yet';
      const big = t.jobId || t.jobStatus
        ? mono(models.big) + ' job ' + esc(t.jobId || '?') + ' &middot; ' + esc(t.jobStatus || 'running') +
          (t.jobProgress ? ' &middot; ' + quote(t.jobProgress, 60) : '') +
          ' &middot; <span class="' + slow(t.job) + '">' + fmt(t.job) + '</span>'
        : t.decWhat === 'delegate' ? mono(models.big) + ' delegated &mdash; job not started yet'
        : mono(models.big) + ' not called &mdash; decision: ' + esc(t.decWhat || 'none');
      return '<li class="vf-turn">' +
        '<p class="vf-fact vf-guest"><span class="vf-tag">#' + t.n + ' guest</span><span class="vf-val">' + guest + '</span></p>' +
        fact('live', live) + fact('decision', dec) + fact('big', big) + '</li>';
    }).join('');
  }

  /* ------------------------------------------------------------ ring buffer and lifecycle */
  const ring = [], RING = 200;
  let built = false;
  if (typeof window.bellbotTraceSubscribe !== 'function') {
    detailEl.textContent = 'No local trace in this build: the flow is drawn by the dev backend (browser).';
  } else {
    window.bellbotTraceSubscribe((name, payload, at) => {
      if (name === 'job.dbg') { jobEvent(payload); return; }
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
    chosen = '';
    checkin = null;
    chat = [];
    turns = [];
    cur = null;
    seq = 0;
    lastTurns = '';
    lastChat = '';
    for (const ev of ring) apply(ev.name, ev.payload, ev.at);
    for (const id of jobs.keys()) jobEntry(id);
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
      drawJobs();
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
