"""Kokoro (kokoro-onnx, CPU) speech worker for the web twin.

Run by server.py inside the Python environment that has kokoro-onnx installed:
    <python> kokoro_worker.py <kokoro-v1.0.onnx> <voices-v1.0.bin>
Reads one JSON request per line on stdin: {"text", "voice", "lang", "out"}; writes a PCM16 WAV to
"out" and answers one JSON line: {"ok": true, "seconds": synth_seconds} or {"ok": false, "error"}.
"""
import json
import sys
import time
import wave

import numpy as np
from kokoro_onnx import Kokoro


def main():
    k = Kokoro(sys.argv[1], sys.argv[2])
    print(json.dumps({"ready": True}), flush=True)
    for line in sys.stdin:
        try:
            req = json.loads(line)
            t = time.perf_counter()
            samples, sr = k.create(req["text"], voice=req["voice"], speed=1.0, lang=req["lang"])
            pcm = (np.clip(np.asarray(samples, dtype=np.float32), -1, 1) * 32767).astype("<i2")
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
