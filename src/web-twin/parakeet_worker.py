"""Parakeet TDT 0.6B (int8, sherpa-onnx) speech-to-text worker for the web twin.

The default model is Parakeet Ultra int8 (moondream's post-training of NVIDIA Parakeet TDT 0.6B v3,
both CC-BY-4.0); any sherpa-onnx NeMo transducer folder works, e.g. v3 int8.

Run by server.py inside a Python environment that has sherpa-onnx installed:
    <python> -I parakeet_worker.py <model_dir> <threads> <provider> [<english_model_dir>]
<model_dir> holds encoder*.onnx, decoder*.onnx, joiner*.onnx and tokens.txt. The model is loaded once
and stays warm. Reads one JSON request per line on stdin: {"wav": path to a 16 kHz mono PCM16 WAV,
"lang": the guest's language or ""}; answers one JSON line: {"ok": true, "text", "language", "engine", "ms"}
or {"ok": false, "error"}.

With <english_model_dir> (Parakeet TDT 110M English) both models stay resident and the model is picked per
turn: a hint of en (or none) decodes on the English model first; when its average token log probability
says it is unsure (German read as English scored -0.36 against -0.08 to -0.10 for English), or the hint is
another language, the multilingual model decodes the turn. Parakeet reports no language itself: an English
turn the English model is sure of is "en", anything else is left to server.py to read from the words.

With <swiss_model_dir> (Swiss Parakeet Ultra: Swiss German speech in, Standard German text out) a third model
stays resident: a hint of de or gsw decodes on it directly, and a request with "model": "swiss" (server.py
sends one when the 0.6B wrote German or Dutch) decodes on it. Its engine is "parakeet-swiss".
Every answer carries "lp", the average token log probability of the text it returns.
"""
import glob
import json
import os
import sys
import time
import wave

import numpy as np
import sherpa_onnx


def one(model_dir, pattern):
    found = sorted(glob.glob(os.path.join(model_dir, pattern)))
    if not found:
        raise FileNotFoundError("no %s in %s" % (pattern, model_dir))
    return found[0]


def read_wav(path):
    with wave.open(path, "rb") as w:
        if w.getnchannels() != 1 or w.getsampwidth() != 2 or w.getframerate() != 16000:
            raise ValueError("expected 16 kHz mono PCM16")
        pcm = np.frombuffer(w.readframes(w.getnframes()), dtype="<i2")
    return level(pcm.astype(np.float32) / 32768.0)


def level(x):
    """Very quiet input decodes badly (sherpa-onnx frontend, k2-fsa/sherpa-onnx#4024): bring a quiet
    clip's peak up to 0.5, at most 20x, so near-silence is not turned into loud noise."""
    peak = float(np.max(np.abs(x))) if x.size else 0.0
    if 0.0 < peak < 0.25:
        x = x * min(0.5 / peak, 20.0)
    return x


UNSURE = float(os.environ.get("PARAKEET_EN_MIN_LOGPROB", "-0.25"))


def load(model_dir, threads, provider):
    return sherpa_onnx.OfflineRecognizer.from_transducer(
        encoder=one(model_dir, "encoder*.onnx"), decoder=one(model_dir, "decoder*.onnx"),
        joiner=one(model_dir, "joiner*.onnx"), tokens=one(model_dir, "tokens.txt"),
        num_threads=threads, model_type="nemo_transducer", decoding_method="greedy_search", provider=provider)


def decode(rec, samples):
    s = rec.create_stream()
    s.accept_waveform(16000, samples)
    rec.decode_stream(s)
    lp = list(getattr(s.result, "ys_log_probs", None) or [])
    return s.result.text.strip(), (sum(lp) / len(lp) if lp else None)


def main():
    model_dir, threads, provider = sys.argv[1], int(sys.argv[2]), sys.argv[3]
    rec = load(model_dir, threads, provider)
    english = load(sys.argv[4], threads, provider) if len(sys.argv) > 4 and sys.argv[4] else None
    swiss = load(sys.argv[5], threads, provider) if len(sys.argv) > 5 and sys.argv[5] else None
    # One short decode so the first guest does not pay for ONNX Runtime's lazy setup.
    for r in (rec, english, swiss):
        if r:
            decode(r, np.zeros(16000, dtype=np.float32))
    print(json.dumps({"ready": True}), flush=True)
    for line in sys.stdin:
        try:
            req = json.loads(line)
            t = time.perf_counter()
            samples = read_wav(req["wav"])
            hint = (req.get("lang") or "").strip().lower()
            text, lp, engine, lang = "", None, "", ""
            if swiss and (req.get("model") == "swiss" or hint in ("de", "gsw")):
                text, lp = decode(swiss, samples)
                engine, lang = "parakeet-swiss", ""  # it also writes en/fr/it: server.py reads the words
            elif english and hint in ("", "en", "auto") and req.get("model") != "multi":
                text, lp = decode(english, samples)
                engine, lang = "parakeet-110m-en", "en"
                if text and (lp is None or lp < UNSURE):
                    engine = ""  # unsure: probably not English
            if not engine:
                text, lp = decode(rec, samples)
                engine, lang = "parakeet-0.6b", ""
            print(json.dumps({"ok": True, "text": text, "language": lang, "engine": engine, "lp": lp,
                              "ms": round((time.perf_counter() - t) * 1000)}), flush=True)
        except Exception as e:  # keep serving
            print(json.dumps({"ok": False, "error": str(e)[:200]}), flush=True)


if __name__ == "__main__":
    main()
