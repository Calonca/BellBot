/* Voice activity for the dev backend's microphone: Silero VAD v5 (MIT) run with onnxruntime-web on 16 kHz
   frames of 512 samples (32 ms). The model lives in face-models/silero_vad.onnx (scripts/get-face-models.sh,
   never committed); when it is missing, load() resolves false and the caller falls back to a loudness gate.
   capture() also keeps the call's audio as 16 kHz PCM, so the transcriber gets a trimmed WAV, not the
   leading silence. The iPad does not use this file. */
(() => {
  'use strict';
  const BASE = 'face-models/';
  const RATE = 16000, FRAME = 512, CONTEXT = 64; // v5 takes the last 64 samples of the previous frame first
  let session = null, loading = null;

  // One onnxruntime-web for the page, shared with the face recognizer.
  function runtime() {
    if (window.ort) return Promise.resolve(window.ort);
    if (!window.bellbotOrt) {
      window.bellbotOrt = new Promise((ok, fail) => {
        const s = document.createElement('script');
        s.src = BASE + 'ort.wasm.min.js';
        s.onload = ok;
        s.onerror = () => { window.bellbotOrt = null; fail(new Error('missing ort.wasm.min.js')); };
        document.head.appendChild(s);
      });
    }
    return window.bellbotOrt;
  }

  /** Loads the runtime and the model once. Resolves true when Silero is available. */
  function load() {
    if (!loading) loading = (async () => {
      try { if (!(await fetch(BASE + 'silero_vad.onnx', { method: 'HEAD' })).ok) return false; } catch (e) { return false; }
      await runtime();
      const ort = window.ort;
      ort.env.wasm.wasmPaths = new URL(BASE, location.href).href;
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.proxy = true; // inference in a worker, off the page's frames (one runtime with the face recognizer)
      session = await ort.InferenceSession.create(BASE + 'silero_vad.onnx', { executionProviders: ['wasm'] });
      return true;
    })().catch((e) => { console.warn('[vad]', e); return false; });
    return loading;
  }

  /** Records `stream` as 16 kHz PCM and calls onFrame({ prob, end }) for each 32 ms frame: prob is Silero's
      speech probability (null without the model), end the frame's last sample index. */
  function capture(stream, onFrame, onLevel) {
    const ac = new AudioContext();
    // A kiosk arms the microphone from presence, never a gesture. The stream is already open here, and
    // Chromium lets a capturing page run its audio, so this context starts running; a touch is a fallback.
    if (ac.state === 'suspended') {
      const kick = () => { if (ac.state === 'suspended') ac.resume().catch(() => {}); };
      ac.resume().catch(() => {});
      document.addEventListener('pointerdown', kick, { capture: true, passive: true, once: true });
      document.addEventListener('keydown', kick, { capture: true, once: true });
    }
    const src = ac.createMediaStreamSource(stream);
    const node = ac.createScriptProcessor(1024, 1, 1) /* 21 ms at 48 kHz: barge-in reacts within a few frames */;
    const mute = ac.createGain();
    mute.gain.value = 0;
    src.connect(node); node.connect(mute); mute.connect(ac.destination);
    const step = ac.sampleRate / RATE;
    const chunks = [];            // Float32Array frames of FRAME samples, in order
    let frame = new Float32Array(FRAME), filled = 0, pos = 0, last = 0, stopped = false, base = 0;
    const ort = window.ort;
    let state = session && new ort.Tensor('float32', new Float32Array(2 * 128), [2, 1, 128]);
    // A fresh rate tensor per run: the worker takes ownership of (detaches) every input it is sent.
    const sr = () => new ort.Tensor('int64', BigInt64Array.from([BigInt(RATE)]), []);
    let context = new Float32Array(CONTEXT), queue = Promise.resolve();

    function infer(f, end) {
      if (!session) return onFrame({ prob: null, end });
      const x = new Float32Array(CONTEXT + FRAME);
      x.set(context); x.set(f, CONTEXT);
      context = f.slice(FRAME - CONTEXT);
      queue = queue.then(async () => {
        if (stopped) return;
        const out = await session.run({ input: new ort.Tensor('float32', x, [1, CONTEXT + FRAME]), state, sr: sr() });
        state = out.stateN;
        if (!stopped) onFrame({ prob: out.output.data[0], end });
      }).catch((e) => console.warn('[vad]', e));
    }
    node.onaudioprocess = (e) => {
      if (stopped) return;
      const input = e.inputBuffer.getChannelData(0);
      if (onLevel) { let s = 0; for (let i = 0; i < input.length; i++) s += input[i] * input[i]; onLevel(Math.sqrt(s / input.length)); }
      // Linear resampling to 16 kHz. `pos` runs from -1 (the previous buffer's last sample) and carries
      // its fraction across buffers.
      for (; pos < input.length - 1; pos += step) {
        const i = Math.floor(pos), t = pos - i;
        const a = i < 0 ? last : input[i];
        frame[filled++] = a + (input[i + 1] - a) * t;
        if (filled === FRAME) {
          chunks.push(frame);
          infer(frame, base + chunks.length * FRAME);
          frame = new Float32Array(FRAME);
          filled = 0;
        }
      }
      pos -= input.length;
      last = input[input.length - 1];
    };
    return {
      /** Samples recorded so far (16 kHz). */
      samples: () => base + chunks.length * FRAME,
      /** Forgets all but the last `keep` samples: a barge-in keeps a few seconds of pre-roll, not the room. */
      trim(keep) {
        const drop = chunks.length - Math.max(0, Math.floor(keep / FRAME));
        if (drop <= 0) return base;
        chunks.splice(0, drop);
        base += drop * FRAME;
        return base;
      },
      /** A 16-bit mono WAV of the samples from `from` to now. */
      wav(from) {
        const start = Math.max(0, Math.min(chunks.length, Math.floor(((from || 0) - base) / FRAME)));
        const n = (chunks.length - start) * FRAME;
        const buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
        const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
        str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
        v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
        v.setUint32(24, RATE, true); v.setUint32(28, RATE * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
        str(36, 'data'); v.setUint32(40, n * 2, true);
        let o = 44;
        for (let c = start; c < chunks.length; c++) {
          for (const s of chunks[c]) { v.setInt16(o, Math.max(-1, Math.min(1, s)) * 0x7fff, true); o += 2; }
        }
        return new Blob([buf], { type: 'audio/wav' });
      },
      stop() {
        if (stopped) return;
        stopped = true;
        node.onaudioprocess = null;
        try { src.disconnect(); node.disconnect(); } catch (e) { /* gone */ }
        ac.close().catch(() => {});
      },
    };
  }

  window.BellBotVAD = { load, capture, RATE };
})();
