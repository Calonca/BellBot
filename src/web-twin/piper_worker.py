"""Piper (VITS, ONNX, CPU) speech worker for the web twin: the open German voice.

Run by server.py inside a Python environment with onnxruntime, numpy, phonemizer and espeakng_loader
(the Kokoro environment already has all four: kokoro-onnx depends on them):
    <python> piper_worker.py <voice.onnx>            (the <voice.onnx>.json config sits next to it)
Reads one JSON request per line on stdin: {"text", "out"}; writes a PCM16 WAV to "out" and answers one
JSON line: {"ok": true, "seconds": synth_seconds} or {"ok": false, "error"}.

Phonemes come from espeak-ng (the voice's "espeak.voice", "de"), split into code points after NFD the
way piper-phonemize does, with Piper 1.5's vowel clusters ("aɪ", "aʊ", ...) kept as one symbol when the
voice lists them, then mapped with the voice's phoneme_id_map: BOS, each id followed by the pad, EOS.
"""
import json
import sys
import time
import unicodedata
import wave

import espeakng_loader
import numpy as np
import onnxruntime as ort
from phonemizer.backend import EspeakBackend
from phonemizer.backend.espeak.wrapper import EspeakWrapper


class Piper:
    def __init__(self, model):
        with open(model + ".json", encoding="utf-8") as f:
            self.cfg = json.load(f)
        self.ids = self.cfg["phoneme_id_map"]
        self.clusters = {"".join(c) for c in self.cfg.get("vowel_clusters", []) if "".join(c) in self.ids}
        inf = self.cfg.get("inference", {})
        self.scales = np.array([inf.get("noise_scale", 0.667), inf.get("length_scale", 1.0),
                                inf.get("noise_w", 0.8)], dtype=np.float32)
        self.rate = int(self.cfg["audio"]["sample_rate"])
        EspeakWrapper.set_library(espeakng_loader.get_library_path())
        EspeakWrapper.set_data_path(espeakng_loader.get_data_path())
        self.espeak = EspeakBackend(self.cfg["espeak"]["voice"], preserve_punctuation=True, with_stress=True,
                                    language_switch="remove-flags")
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = 4
        opts.add_session_config_entry("session.intra_op.allow_spinning", "0")
        self.session = ort.InferenceSession(model, opts, providers=["CPUExecutionProvider"])

    def symbols(self, text):
        phonemes = unicodedata.normalize("NFD", self.espeak.phonemize([text], strip=True)[0])
        out, i = [], 0
        while i < len(phonemes):
            pair = phonemes[i:i + 2]
            if pair in self.clusters:
                out.append(pair)
                i += 2
            else:
                out.append(phonemes[i])
                i += 1
        return out

    def ids_for(self, text):
        pad = self.ids["_"][0]
        ids = list(self.ids["^"]) + [pad]
        for s in self.symbols(text):
            if s in self.ids:
                ids += self.ids[s] + [pad]
        return ids + list(self.ids["$"])

    def create(self, text):
        ids = np.array([self.ids_for(text)], dtype=np.int64)
        audio = self.session.run(None, {"input": ids, "input_lengths": np.array([ids.shape[1]], dtype=np.int64),
                                        "scales": self.scales})[0]
        return np.asarray(audio, dtype=np.float32).reshape(-1)


def main():
    p = Piper(sys.argv[1])
    print(json.dumps({"ready": True, "rate": p.rate}), flush=True)
    for line in sys.stdin:
        try:
            req = json.loads(line)
            t = time.perf_counter()
            samples = p.create(req["text"])
            peak = float(np.max(np.abs(samples))) if samples.size else 0.0
            if peak > 1.0:
                samples = samples / peak
            pcm = (np.clip(samples, -1, 1) * 32767).astype("<i2")
            with wave.open(req["out"], "wb") as w:
                w.setnchannels(1)
                w.setsampwidth(2)
                w.setframerate(p.rate)
                w.writeframes(pcm.tobytes())
            print(json.dumps({"ok": True, "seconds": round(time.perf_counter() - t, 3)}), flush=True)
        except Exception as e:  # keep serving
            print(json.dumps({"ok": False, "error": str(e)[:200]}), flush=True)


if __name__ == "__main__":
    main()
