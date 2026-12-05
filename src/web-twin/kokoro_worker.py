"""Kokoro (kokoro-onnx, CPU) speech worker for the web twin.

Run by server.py inside the Python environment that has kokoro-onnx installed:
    <python> kokoro_worker.py <kokoro-v1.0.onnx> <voices-v1.0.bin> [threads]
Reads one JSON request per line on stdin: {"text", "voice", "lang", "out"}; writes a PCM16 WAV to
"out" and answers one JSON line: {"ok": true, "seconds": synth_seconds} or {"ok": false, "error"}.
"""
import json
import sys
import time
import wave

import numpy as np
import onnxruntime as ort
from kokoro_onnx import Kokoro


def session(model, threads):
    """ONNX Runtime tuned for a shared, loaded CPU: a few intra-op threads, and no spin-waiting.

    The default (every core, spinning) measured 1.1-1.7 s per clause on the M1 Pro under load, against
    0.65-0.8 s here: spinning threads fight CI for cores and the slowest one gates every op.
    """
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = threads
    opts.inter_op_num_threads = 1
    opts.add_session_config_entry("session.intra_op.allow_spinning", "0")
    opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    return ort.InferenceSession(model, opts, providers=["CPUExecutionProvider"])


def main():
    threads = int(sys.argv[3]) if len(sys.argv) > 3 else 4
    k = Kokoro.from_session(session(sys.argv[1], threads), sys.argv[2])
    print(json.dumps({"ready": True}), flush=True)
    for line in sys.stdin:
        try:
            req = json.loads(line)
            t = time.perf_counter()
            samples, sr = k.create(req["text"], voice=req["voice"], speed=1.0, lang=req["lang"])
            # One fixed peak for every voice: Kokoro's voices differ threefold in loudness (the Italian
            # voice clipped at full scale where the English one peaks at 0.45), so a sentence in one
            # voice blared over another. Normalise to -2 dBFS, then limit: nothing ever clips.
            samples = np.asarray(samples, dtype=np.float32)
            peak = float(np.max(np.abs(samples))) if samples.size else 0.0
            if peak > 1e-6:
                samples = samples * (0.8 / peak)
            pcm = (np.clip(samples, -0.98, 0.98) * 32767).astype("<i2")
            with wave.open(req["out"], "wb") as w:
                w.setnchannels(1)
                w.setsampwidth(2)
                w.setframerate(int(sr))
                w.writeframes(pcm.tobytes())
            print(json.dumps({"ok": True, "seconds": round(time.perf_counter() - t, 3)}), flush=True)
        except Exception as e:  # keep serving
            print(json.dumps({"ok": False, "error": str(e)[:200]}), flush=True)


if __name__ == "__main__":
    main()
