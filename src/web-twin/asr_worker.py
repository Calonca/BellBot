"""Parakeet speech recognition worker for the web twin (sherpa-onnx, CPU, both models resident).

Run by server.py inside the provisioned environment (voice_setup.ensure_parakeet):
    <asr-venv python> asr_worker.py <english_model_dir> <multilingual_model_dir>
Reads one JSON request per line on stdin: {"wav": path to a 16 kHz mono PCM16 WAV, "lang": hint or ""} and
answers one JSON line: {"ok": true, "text", "language", "engine", "avgLogprob", "ms"} or {"ok": false, "error"}.

The language is picked per turn. A hint of en (or none) tries the 110M English model first (~60 ms); when its
average token log probability says it is unsure (German read as English scored -0.36 against -0.08 to -0.10
for English), or the hint is another language, the 0.6B multilingual model decodes the turn and the language
is read from its words. Parakeet reports no language itself.
"""
import json
import os
import re
import sys
import time
import wave

import numpy as np
import sherpa_onnx as so

UNSURE = float(os.environ.get("PARAKEET_EN_MIN_LOGPROB", "-0.25"))
THREADS = int(os.environ.get("PARAKEET_THREADS", "4"))

# Function words that decide en/de/fr/it on a sentence or two: frequent, short, and rarely shared.
STOP = {
    "en": "the a an and is are was to of in on for you i it that this what how where can could would please my your "
          "me we there here with be do does have has not ask hello hi thanks thank yes no".split(),
    "de": "der die das und ist sind ich du sie wir nicht ein eine einen mit wo wie was kann können bitte danke ja nein "
          "hallo guten tag zum zur auf für ist es mein meine haben habe gibt hat noch auch".split(),
    "fr": "le la les et est sont je tu vous nous il elle ne pas un une des avec où comment quoi peux pouvez s'il merci "
          "oui non bonjour salut du de au aux pour mon ma mes c'est qu'est-ce que qui".split(),
    "it": "il lo la gli le e è sono io tu lei noi non un una uno con dove come cosa posso può per favore grazie sì "
          "no ciao buongiorno del della di al alla mio mia che chi c'è".split(),
}
STOP = {k: set(v) for k, v in STOP.items()}


def language_of(text, hint):
    words = re.findall(r"[\w'’-]+", text.lower().replace("’", "'"))
    if not words:
        return hint or "en"
    score = {k: sum(w in v for w in words) for k, v in STOP.items()}
    if re.search(r"[äöüß]", text.lower()):
        score["de"] += 2
    if re.search(r"[çêâîûœ]", text.lower()):
        score["fr"] += 2
    best = max(score, key=lambda k: (score[k], k == hint))
    return best if score[best] > 0 else (hint or "en")


def load(directory):
    return so.OfflineRecognizer.from_transducer(
        encoder=os.path.join(directory, "encoder.int8.onnx"), decoder=os.path.join(directory, "decoder.int8.onnx"),
        joiner=os.path.join(directory, "joiner.int8.onnx"), tokens=os.path.join(directory, "tokens.txt"),
        num_threads=THREADS, model_type="nemo_transducer")


def decode(rec, samples):
    s = rec.create_stream()
    s.accept_waveform(16000, samples)
    rec.decode_stream(s)
    r = s.result
    lp = list(getattr(r, "ys_log_probs", None) or [])
    return (r.text or "").strip(), (sum(lp) / len(lp) if lp else None)


def read(path):
    with wave.open(path) as w:
        if w.getframerate() != 16000 or w.getnchannels() != 1 or w.getsampwidth() != 2:
            raise ValueError("expected 16 kHz mono PCM16")
        return np.frombuffer(w.readframes(w.getnframes()), dtype="<i2").astype(np.float32) / 32768


def main():
    english, multi = load(sys.argv[1]), load(sys.argv[2])
    quiet = np.zeros(8000, dtype=np.float32)
    decode(english, quiet)
    decode(multi, quiet)
    print(json.dumps({"ready": True}), flush=True)
    for line in sys.stdin:
        try:
            req = json.loads(line)
            t = time.perf_counter()
            samples = read(req["wav"])
            hint = (req.get("lang") or "").strip()
            text, lp, engine = "", None, ""
            if hint in ("", "en", "auto"):
                text, lp = decode(english, samples)
                engine = "parakeet-110m-en"
                if not text:  # nothing heard: noise stays empty, without paying the big model
                    print(json.dumps({"ok": True, "text": "", "language": hint or "en", "engine": engine,
                                      "avgLogprob": None, "ms": round((time.perf_counter() - t) * 1000)}), flush=True)
                    continue
            if not engine or lp is None or lp < UNSURE:
                text, lp = decode(multi, samples)
                engine = "parakeet-tdt-0.6b-v3"
                lang = language_of(text, hint if hint not in ("", "auto") else "")
            else:
                lang = "en"
            print(json.dumps({"ok": True, "text": text, "language": lang, "engine": engine, "avgLogprob": lp,
                              "ms": round((time.perf_counter() - t) * 1000)}), flush=True)
        except Exception as e:  # keep serving
            print(json.dumps({"ok": False, "error": str(e)[:200]}), flush=True)


if __name__ == "__main__":
    main()
