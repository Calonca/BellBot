"""Parakeet TDT 0.6B (int8, sherpa-onnx) speech-to-text worker for the web twin.

The default model is Parakeet Ultra int8 (moondream's post-training of NVIDIA Parakeet TDT 0.6B v3,
both CC-BY-4.0); any sherpa-onnx NeMo transducer folder works, e.g. v3 int8.

Run by server.py inside a Python environment that has sherpa-onnx installed:
    <python> -I parakeet_worker.py <model_dir> <threads> <provider>
<model_dir> holds encoder*.onnx, decoder*.onnx, joiner*.onnx and tokens.txt. The model is loaded once
and stays warm. Reads one JSON request per line on stdin: {"wav": path to a 16 kHz mono PCM16 WAV};
answers one JSON line: {"ok": true, "text", "ms"} or {"ok": false, "error"}.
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


def main():
    model_dir, threads, provider = sys.argv[1], int(sys.argv[2]), sys.argv[3]
    rec = sherpa_onnx.OfflineRecognizer.from_transducer(
        encoder=one(model_dir, "encoder*.onnx"), decoder=one(model_dir, "decoder*.onnx"),
        joiner=one(model_dir, "joiner*.onnx"), tokens=one(model_dir, "tokens.txt"),
        num_threads=threads, model_type="nemo_transducer", decoding_method="greedy_search", provider=provider)
    # One short decode so the first guest does not pay for ONNX Runtime's lazy setup.
    s = rec.create_stream()
    s.accept_waveform(16000, np.zeros(16000, dtype=np.float32))
    rec.decode_stream(s)
    print(json.dumps({"ready": True}), flush=True)
    for line in sys.stdin:
        try:
            req = json.loads(line)
            t = time.perf_counter()
            s = rec.create_stream()
            s.accept_waveform(16000, read_wav(req["wav"]))
            rec.decode_stream(s)
            print(json.dumps({"ok": True, "text": s.result.text.strip(),
                              "ms": round((time.perf_counter() - t) * 1000)}), flush=True)
        except Exception as e:  # keep serving
            print(json.dumps({"ok": False, "error": str(e)[:200]}), flush=True)


if __name__ == "__main__":
    main()
