/* Spoken guidance for the check-in screen. Call prompt with fixed, guest-independent copy. */
(() => {
  'use strict';
  const bridge = window.bellbotNative;
  const native = bridge?.backend === 'native';
  const synthesis = native ? null : window.speechSynthesis;
  let localVoice = null;
  let available = false;
  let enabled = false;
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
    if (!enabled || attempted || !promptText || document.hidden) return;
    attempted = true;
    const current = native ? {} : new SpeechSynthesisUtterance(promptText);
    playback = current;
    const failed = () => {
      if (playback !== current) return;
      playback = null;
      enabled = false;
      attempted = false;
      changed();
    };
    if (native) {
      bridge.call('arrival.speakPrompt', { text: promptText }).catch(failed);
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
      enabled = false;
      attempted = false;
      cancel();
    }
    changed();
  }

  function refreshVoices() {
    localVoice = synthesis?.getVoices().find(voice => voice.localService && /^en(?:[-_]|$)/i.test(voice.lang));
    setAvailable(Boolean(localVoice && window.SpeechSynthesisUtterance));
  }

  window.CheckInVoice = {
    get enabled() { return enabled; },
    available: () => available,
    toggle() {
      enabled = available && !enabled;
      attempted = false;
      if (enabled) play();
      else cancel();
      changed();
      return enabled;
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
    bridge.call('arrival.promptAvailable').then(value => setAvailable(value === true)).catch(() => {});
  } else {
    refreshVoices();
    synthesis?.addEventListener('voiceschanged', refreshVoices);
  }
  window.addEventListener('pagehide', stop);
  document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); });
})();
