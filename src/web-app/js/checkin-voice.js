/* Spoken guidance for the check-in screen. Call prompt with fixed, guest-independent copy.
   Open voices only: the iPad speaks it with its Kokoro voice (arrival.speakPrompt); a browser asks the dev
   server's /api/tts (Kokoro). Without either the prompt stays on screen, never the system's closed voice. */
(() => {
  'use strict';
  const bridge = window.bellbotNative;
  const native = bridge?.backend === 'native';
  let audio = null;
  let available = false;
  let muted = !native;
  let active = true;
  let activation = 0;
  let promptKey = null;
  let promptText = '';
  let attempted = false;
  let playback = null;

  const changed = () => window.dispatchEvent(new Event('checkinvoicechange'));

  function cancel() {
    if (!playback) return;
    playback = null;
    if (native) bridge.call('arrival.stopPrompt').catch(() => {});
    else if (audio) { audio.pause(); audio = null; }
  }

  function stop() {
    cancel();
    promptKey = null;
    promptText = '';
    attempted = false;
  }

  function play() {
    if (!available || muted || !active || attempted || !promptText || document.hidden) return;
    attempted = true;
    const current = {};
    playback = current;
    const failed = () => {
      if (playback !== current) return;
      playback = null;
      if (!native) setMuted(true);
    };
    if (native) {
      const startingActivation = activation;
      bridge.call('arrival.speakPrompt', { text: promptText }).then(started => {
        if (started !== false || playback !== current) return;
        playback = null;
        attempted = false;
        if (activation !== startingActivation) play();
      }).catch(failed);
    } else {
      fetch('/api/tts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: promptText, lang: 'en' }) })
        .then(r => (r.ok ? r.blob() : Promise.reject(new Error('no voice'))))
        .then(blob => {
          if (playback !== current) return;
          const url = URL.createObjectURL(blob);
          const a = new Audio(url);
          audio = a;
          const done = () => { URL.revokeObjectURL(url); if (audio === a) audio = null; if (playback === current) playback = null; };
          a.onended = done;
          a.onerror = () => { done(); failed(); };
          return a.play().catch(() => { done(); failed(); });
        })
        .catch(failed);
    }
  }

  function setAvailable(value) {
    if (available === value) return;
    available = value;
    if (!value) {
      attempted = false;
      cancel();
    }
    changed();
    play();
  }

  function setMuted(value) {
    if (muted === value) return;
    muted = value;
    attempted = false;
    if (muted) cancel();
    else play();
    changed();
  }

  function refreshVoices() {
    fetch('/api/dev/status').then(r => r.json())
      .then(s => setAvailable(Boolean(s.tts && (s.ttsLangs || ['en']).includes('en') && window.Audio)))
      .catch(() => setAvailable(false));
  }

  window.CheckInVoice = {
    get enabled() { return available && !muted; },
    get muted() { return muted; },
    available: () => available,
    setMuted,
    toggle() {
      if (available) setMuted(!muted);
      return available && !muted;
    },
    prompt(key, text) {
      if (key !== promptKey) {
        cancel();
        promptKey = key;
        promptText = text;
        attempted = false;
      }
      play();
    },
    stop,
  };

  if (native) {
    bridge.on('app.phase', ({ phase }) => {
      active = phase === 'active';
      if (active) { activation++; play(); }
      else { cancel(); attempted = false; }
    });
    const askAvailable = () => bridge.call('arrival.promptAvailable').then(value => setAvailable(value === true)).catch(() => {});
    askAvailable();
    // The open guest voice may still be downloading: ask again as its progress arrives.
    bridge.on('models.downloads', () => { if (!available) askAvailable(); });
  } else {
    refreshVoices();
  }
  window.addEventListener('pagehide', stop);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { cancel(); attempted = false; }
    else play();
  });
})();
