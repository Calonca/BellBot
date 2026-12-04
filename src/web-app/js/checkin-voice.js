/* Spoken guidance for the check-in screen. Call prompt with fixed, guest-independent copy. */
(() => {
  'use strict';
  const bridge = window.bellbotNative;
  const native = bridge?.backend === 'native';
  const synthesis = native ? null : window.speechSynthesis;
  let localVoice = null;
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
    else synthesis.cancel();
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
    const current = native ? {} : new SpeechSynthesisUtterance(promptText);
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
      current.voice = localVoice;
      current.lang = localVoice.lang;
      current.onend = () => { if (playback === current) playback = null; };
      current.onerror = failed;
      try { synthesis.speak(current); } catch { failed(); }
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
    localVoice = synthesis?.getVoices().find(voice => voice.localService && /^en(?:[-_]|$)/i.test(voice.lang));
    setAvailable(Boolean(localVoice && window.SpeechSynthesisUtterance));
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
    bridge.call('arrival.promptAvailable').then(value => setAvailable(value === true)).catch(() => {});
  } else {
    refreshVoices();
    synthesis?.addEventListener('voiceschanged', refreshVoices);
  }
  window.addEventListener('pagehide', stop);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { cancel(); attempted = false; }
    else play();
  });
})();
