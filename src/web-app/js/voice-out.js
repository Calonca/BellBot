/* BellBot's voice out (browser dev backend): every clip BellBot says plays through ONE Web Audio graph,
   so an interruption can silence it within a frame instead of waiting on a media element.

   - load(text, lang): a phrase cache of decoded AudioBuffers keyed by text and language; a hold line, a
     greeting or a repeated answer is rendered by Kokoro once and is instant afterwards.
   - session(): an ordered run of clips (a reply, a filler). Sessions share one channel and play in order,
     so a reply queued behind a filler starts the moment the filler ends.
   - duck() / unduck(): barge-in's first step. The gain goes to zero and the context is suspended on the
     first voiced frames; if the "interruption" was a cough, unduck() resumes exactly where it paused.
   - stopAll(): the interruption was real; everything queued is dropped.
   Marks (performance.mark "bb:*", and window.bellbotLatency) let the latency harness and the iPad's web
   view read the same timings. The iPad's native audio plane does not use this file. */
(() => {
  'use strict';
  let ctx = null, gain = null, ducked = false;
  const cache = new Map();          // text|lang -> Promise<AudioBuffer|null>
  const chan = { items: [], playing: null };
  const sessions = new Set();
  const log = (window.bellbotLatency = window.bellbotLatency || []);

  function mark(name, detail) {
    const t = performance.now();
    try { performance.mark('bb:' + name, { detail }); } catch (e) { /* old engines */ }
    log.push({ name, t, detail });
    if (log.length > 500) log.splice(0, log.length - 500);
    return t;
  }
  function ac() {
    if (!ctx) {
      ctx = new AudioContext({ latencyHint: 'interactive' });
      gain = ctx.createGain();
      gain.connect(ctx.destination);
    }
    if (ctx.state === 'suspended' && !ducked) ctx.resume().catch(() => {});
    return ctx;
  }
  /** Call from a user gesture: browsers start an AudioContext suspended until one. */
  function unlock() { ac(); }

  function load(text, lang = 'en') {
    const key = lang + '|' + text;
    if (cache.has(key)) { const p = cache.get(key); cache.delete(key); cache.set(key, p); return p; }
    const p = fetch('/api/tts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, lang }) })
      .then((r) => (r.ok ? r.arrayBuffer() : null))
      .then((b) => (b ? ac().decodeAudioData(b) : null))
      .catch(() => null);
    p.then((b) => { p.__buf = b; if (!b) cache.delete(key); });   // __buf: a synchronous handle; a failure is not cached
    cache.set(key, p);
    while (cache.size > 200) cache.delete(cache.keys().next().value);
    return p;
  }
  const cached = (text, lang = 'en') => cache.has(lang + '|' + text);

  function pump() {
    if (chan.playing || !chan.items.length) return;
    const it = chan.items[0];
    if (it.buf === undefined) {
      if (!it.waiting) { it.waiting = true; Promise.resolve(it.p).then((b) => { it.buf = b || null; pump(); }); }
      return;
    }
    chan.items.shift();
    if (!it.buf || it.s.stopped) { it.s._done(); return pump(); }
    const src = ac().createBufferSource();
    src.buffer = it.buf;
    src.connect(gain);
    chan.playing = { src, it };
    src.onended = () => {
      if (chan.playing && chan.playing.src === src) chan.playing = null;
      it.s._done();
      pump();
    };
    if (!ducked) gain.gain.setValueAtTime(1, ctx.currentTime);
    src.start();
    it.s._started(it);
  }

  /** An ordered run of clips. push(Promise<AudioBuffer>|AudioBuffer), end(), stop(); finished resolves once. */
  function session({ kind = 'reply', onStart } = {}) {
    let resolve;
    const s = {
      kind, stopped: false, ended: false, closed: false, pending: 0, started: false,
      finished: new Promise((r) => { resolve = r; }),
      push(p) { if (s.stopped) return; s.pending++; chan.items.push({ s, p }); pump(); },
      end() { s.ended = true; s._check(); },
      stop() {
        if (s.stopped) return;
        s.stopped = true;
        chan.items = chan.items.filter((i) => i.s !== s);
        if (chan.playing && chan.playing.it.s === s) {
          const src = chan.playing.src;
          chan.playing = null;
          src.onended = null;
          try { src.stop(); } catch (e) { /* not started */ }
        }
        s.pending = 0;
        s.ended = true;
        s._check();
        pump();
      },
      _done() { s.pending = Math.max(0, s.pending - 1); s._check(); },
      _started(it) { if (!s.started) { s.started = true; if (onStart) onStart(it); } },
      _check() { if (s.ended && s.pending === 0 && !s.closed) { s.closed = true; sessions.delete(s); resolve(); } },
    };
    sessions.add(s);
    return s;
  }
  const playing = () => Boolean(chan.playing) && !ducked;

  /** Barge-in, first step: silence now (gain 0, context suspended). True when something was playing. */
  function duck() {
    if (!chan.playing || ducked) return false;
    ducked = true;
    gain.gain.setValueAtTime(0, ctx.currentTime);
    ctx.suspend().catch(() => {});
    mark('barge-stop');
    return true;
  }
  /** The interruption was not one: carry on from the exact sample it paused at. */
  function unduck() {
    if (!ducked) return;
    ducked = false;
    mark('barge-resume');
    ctx.resume().then(() => gain.gain.setValueAtTime(1, ctx.currentTime)).catch(() => {});
  }
  /** Drop everything (a real interruption, or the turn was cancelled). kind limits it to one kind. */
  function stopAll(kind) {
    for (const s of [...sessions]) if (!kind || s.kind === kind) s.stop();
    if (!kind && ducked) { ducked = false; if (ctx) ctx.resume().then(() => gain.gain.setValueAtTime(1, ctx.currentTime)).catch(() => {}); }
  }

  /* Fillers: Tier 0's floor holder. Written, never generated, and never claiming something happened. */
  const FILLERS = { greet: 'Hi!', thanks: 'You’re welcome.', action: 'Sure, one moment.', question: 'Let me see.', ack: 'Okay.' };
  function prefetchFillers(lang = 'en') { for (const t of Object.values(FILLERS)) load(t, lang); load('Let me check.', lang); }
  /** The filler for what the guest has said so far (the last partial; may be empty). */
  function chooseFiller(partial, route) {
    const t = String(partial || '').trim().toLowerCase();
    if (/^(hi|hello|hey|good (morning|afternoon|evening)|hallo|bonjour|ciao|gr[üu]e?zi)\b/.test(t)) return FILLERS.greet;
    if (/\b(thank|thanks|merci|danke|grazie)\b/.test(t)) return FILLERS.thanks;
    if (route && route.kind && route.kind !== 'chat') return FILLERS.action;
    if (/\?$|^(what|when|where|how|is|are|do|does|can|could|would)\b/.test(t)) return FILLERS.question;
    return FILLERS.ack;
  }
  /** Plays a filler now if its clip is decoded (never waits for the network: late filler is worse than none). */
  function filler(text, lang = 'en') {
    const key = lang + '|' + text;
    const p = cache.get(key);
    if (!p) { load(text, lang); return null; }
    const buf = p.__buf;   // decoded already? (a promise cannot be read synchronously)
    if (!buf) return null;
    const s = session({ kind: 'filler', onStart: () => mark('filler', { text }) });
    s.push(buf);
    s.end();
    return s;
  }
  window.BellBotVoiceOut = { unlock, load, cached, session, duck, unduck, stopAll, playing, mark, prefetchFillers, chooseFiller, filler, FILLERS };
})();
