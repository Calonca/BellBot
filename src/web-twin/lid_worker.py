"""Spoken language ID for the web twin: Whisper's language detection, restricted to the hotel's languages.

Parakeet writes what it hears but never says which language it heard, and the words it writes can already be
in the wrong language: an Italian "La prima a sinistra" came back as French-looking words and the French session
kept it French (#196). This hears the language from the voice: Whisper's encoder on the clip, one decoder step
from <|startoftranscript|>, and the logits of the language tokens.

Run by server.py in a Python environment with onnxruntime and numpy (the Kokoro venv has both):
    <python> -I lid_worker.py <model_dir> <threads> [<frames>]
<model_dir> holds *encoder*.onnx and *decoder*.onnx (sherpa-onnx's Whisper export, voice_setup.WHISPER_LID).
<frames> is the mel window the encoder sees (3000 = Whisper's 30 s; fewer is faster if the export allows it).
Reads one JSON line per request: {"wav": 16 kHz mono PCM16 WAV path}; answers one JSON line:
    {"ok": true, "lang": "it", "p": 0.93, "probs": {"en": .., "it": .., "fr": .., "de": ..},
     "top": "it", "mass": 0.97, "ms": 120}
probs is the softmax over en/it/fr/de only. top is Whisper's own first choice over all its languages and mass
the share of its probability on the hotel's four: a top outside them (sv, nl, pl...) means the clip is not clearly
any of the four, and server.py never switches the session on it.
"""
import json
import os
import sys
import time
import wave
import glob

import numpy as np
import onnxruntime as ort

HOTEL = ("en", "it", "fr", "de")
SR, N_FFT, HOP, N_MELS, N_FRAMES = 16000, 400, 160, 80, 3000


def mel_filters():
    """librosa.filters.mel(sr=16000, n_fft=400, n_mels=80), Slaney scale and norm: the matrix Whisper uses."""
    f_sp, min_log_hz, min_log_mel, logstep = 200.0 / 3, 1000.0, 15.0, np.log(6.4) / 27.0

    def hz_to_mel(f):
        f = np.asarray(f, dtype=np.float64)
        return np.where(f >= min_log_hz, min_log_mel + np.log(np.maximum(f, 1e-10) / min_log_hz) / logstep, f / f_sp)

    def mel_to_hz(m):
        m = np.asarray(m, dtype=np.float64)
        return np.where(m >= min_log_mel, min_log_hz * np.exp(logstep * (m - min_log_mel)), f_sp * m)

    fft = np.linspace(0, SR / 2, N_FFT // 2 + 1)
    hz = mel_to_hz(np.linspace(hz_to_mel(0.0), hz_to_mel(SR / 2), N_MELS + 2))
    fdiff, ramps = np.diff(hz), hz[:, None] - fft[None, :]
    w = np.zeros((N_MELS, len(fft)))
    for i in range(N_MELS):
        w[i] = np.maximum(0, np.minimum(-ramps[i] / fdiff[i], ramps[i + 2] / fdiff[i + 1]))
    w *= (2.0 / (hz[2:N_MELS + 2] - hz[:N_MELS]))[:, None]
    return w.astype(np.float32)


MEL = mel_filters()
WINDOW = (0.5 - 0.5 * np.cos(2 * np.pi * np.arange(N_FFT) / N_FFT)).astype(np.float32)  # periodic Hann


def log_mel(audio, frames):
    """Whisper's log_mel_spectrogram(audio, padding=30 s)[:, :frames], computed on the window only: the STFT used to
    run over the clip plus 30 s of padding (3000+ frames) to keep 1000 of them. Same output for a clip shorter than
    the window (the zero padding never sets the max)."""
    a = audio[-SR * 30:][:frames * HOP]
    audio = np.zeros(frames * HOP, dtype=np.float32)
    audio[:len(a)] = a
    x = np.pad(audio, N_FFT // 2, mode="reflect")
    n = 1 + (len(x) - N_FFT) // HOP
    idx = np.arange(N_FFT)[None, :] + HOP * np.arange(n)[:, None]
    spec = np.abs(np.fft.rfft(x[idx] * WINDOW, axis=1)) ** 2  # (n, 201)
    mel = MEL @ spec[:-1].T  # (80, n-1)
    logs = np.log10(np.maximum(mel, 1e-10))
    logs = np.maximum(logs, logs.max() - 8.0)
    return ((logs + 4.0) / 4.0)[:, :frames].astype(np.float32)


def read_wav(path):
    with wave.open(path, "rb") as w:
        if w.getnchannels() != 1 or w.getsampwidth() != 2 or w.getframerate() != SR:
            raise ValueError("expected 16 kHz mono PCM16")
        pcm = np.frombuffer(w.readframes(w.getnframes()), dtype="<i2")
    return pcm.astype(np.float32) / 32768.0


class LID:
    def __init__(self, model_dir, threads, frames=N_FRAMES):
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = threads
        opts.inter_op_num_threads = 1
        opts.log_severity_level = 3
        one = lambda pat: sorted(glob.glob(os.path.join(model_dir, pat)))[0]
        self.enc = ort.InferenceSession(one("*encoder*.onnx"), opts, providers=["CPUExecutionProvider"])
        self.dec = ort.InferenceSession(one("*decoder*.onnx"), opts, providers=["CPUExecutionProvider"])
        meta = self.enc.get_modelmeta().custom_metadata_map
        self.sot = int(meta["sot"])
        self.n_layer, self.n_ctx, self.n_state = int(meta["n_text_layer"]), int(meta["n_text_ctx"]), int(meta["n_text_state"])
        codes = meta["all_language_codes"].split(",")
        tokens = [int(t) for t in meta["all_language_tokens"].split(",")]
        self.codes, self.tokens = codes, np.array(tokens)
        self.hotel = [tokens[codes.index(c)] for c in HOTEL]
        self.frames = frames

    def detect(self, audio, frames=None):
        mel = log_mel(audio, frames or self.frames)[None]
        k, v = self.enc.run(None, {self.enc.get_inputs()[0].name: mel})
        cache = np.zeros((self.n_layer, 1, self.n_ctx, self.n_state), dtype=np.float32)
        feeds = {"tokens": np.array([[self.sot]], dtype=np.int64), "in_n_layer_self_k_cache": cache,
                 "in_n_layer_self_v_cache": cache.copy(), "n_layer_cross_k": k, "n_layer_cross_v": v,
                 "offset": np.zeros(1, dtype=np.int64)}
        logits = self.dec.run(None, feeds)[0][0, -1].astype(np.float64)
        langs = logits[self.tokens]
        p_all = np.exp(langs - langs.max())
        p_all /= p_all.sum()
        hotel = logits[self.hotel]
        p4 = np.exp(hotel - hotel.max())
        p4 /= p4.sum()
        best = int(np.argmax(p4))
        mass = float(sum(p_all[self.codes.index(c)] for c in HOTEL))
        return {"lang": HOTEL[best], "p": round(float(p4[best]), 4),
                "probs": {c: round(float(p), 4) for c, p in zip(HOTEL, p4)},
                "top": self.codes[int(np.argmax(p_all))], "mass": round(mass, 4)}


def main():
    model_dir, threads = sys.argv[1], int(sys.argv[2])
    frames = int(sys.argv[3]) if len(sys.argv) > 3 and sys.argv[3] else N_FRAMES
    lid = LID(model_dir, threads, frames)
    lid.detect(np.zeros(SR, dtype=np.float32))  # ONNX Runtime's lazy setup, before the first guest
    print(json.dumps({"ready": True}), flush=True)
    for line in sys.stdin:
        try:
            req = json.loads(line)
            t = time.perf_counter()
            out = lid.detect(read_wav(req["wav"]), req.get("frames"))
            out.update(ok=True, ms=round((time.perf_counter() - t) * 1000))
            print(json.dumps(out), flush=True)
        except Exception as e:  # keep serving
            print(json.dumps({"ok": False, "error": str(e)[:200]}), flush=True)


if __name__ == "__main__":
    main()
