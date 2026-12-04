/* Spoken guidance for the check-in screen. Call prompt with fixed, guest-independent copy. */
(() => {
  'use strict';
  const bridge = window.bellbotNative;
  const native = bridge?.backend === 'native';
  const synthesis = native ? null : window.speechSynthesis;
  let localVoice = null;
  let serverVoice = false;
  let audio = null;
  let audioURL = null;
  let available = false;
  let muted = !native;
  let guestMuted = false;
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
    else {
      synthesis.cancel();
      if (audio) { audio.pause(); audio.src = ''; audio = null; }
      if (audioURL) { URL.revokeObjectURL(audioURL); audioURL = null; }
    }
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
    } else if (localVoice) {
      current.voice = localVoice;
      current.lang = localVoice.lang;
      current.onend = () => { if (playback === current) playback = null; };
      current.onerror = failed;
      try { synthesis.speak(current); } catch { failed(); }
    } else {
      speakWithServer(current, failed);
    }
  }

  /* A browser with no installed voice still has the dev server's Kokoro behind /api/tts. */
  function speakWithServer(current, failed) {
    fetch('/api/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: promptText, lang: 'en' }),
    })
      .then(response => (response.ok ? response.blob() : null))
      .then(blob => {
        if (!blob || playback !== current) return;
        if (audioURL) URL.revokeObjectURL(audioURL);
        audioURL = URL.createObjectURL(blob);
        audio = new Audio(audioURL);
        audio.onended = () => { if (playback === current) playback = null; };
        audio.onerror = failed;
        return audio.play().catch(failed);
      })
      .catch(failed);
  }

  function probeServerVoice(tries = 0) {
    fetch('/api/dev/status')
      .then(response => (response.ok ? response.json() : null))
      .then(status => {
        const tts = status && status.tts;
        if (tts === true) {
          serverVoice = true;
          refreshAvailability();
          if (!guestMuted) setMuted(false);
          return;
        }
        if (tts === 'preparing' && tries < 12) setTimeout(() => probeServerVoice(tries + 1), 2500);
      })
      .catch(() => {});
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
    refreshAvailability();
  }

  function refreshAvailability() {
    setAvailable(Boolean((localVoice && window.SpeechSynthesisUtterance) || serverVoice));
  }

  window.CheckInVoice = {
    get enabled() { return available && !muted; },
    get muted() { return muted; },
    available: () => available,
    setMuted(value) { guestMuted = true; setMuted(value); },
    toggle() {
      if (available) { guestMuted = true; setMuted(!muted); }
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
    probeServerVoice();
  }
  window.addEventListener('pagehide', stop);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { cancel(); attempted = false; }
    else play();
  });
})();
