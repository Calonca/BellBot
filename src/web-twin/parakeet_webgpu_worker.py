"""Parakeet TDT 0.6B v3 on ONNX Runtime's WebGPU provider (onnx-asr): the web twin's opt-in GPU worker.

Opt-in with "stt": {"provider": "webgpu"}. Same protocol as parakeet_worker.py:
    <python> -I parakeet_webgpu_worker.py <model_dir> <threads> webgpu
<model_dir> is onnx-asr's nemo-conformer-tdt layout: encoder-model.fp16.onnx, decoder_joint-model.fp16.onnx,
nemo128.onnx, vocab.txt (visuall/parakeet-tdt-0.6b-v3-onnx-fp16), config.json and
decoder_joint-model.int8.onnx (istupakov/parakeet-tdt-0.6b-v3-onnx). The fp16 encoder runs on the GPU
(int8 encoders have no WebGPU kernels); the TDT decoder_joint runs as int8 on the CPU, because its 20-40
one-token steps per clip cost more as GPU dispatches. Answers {"error": ...} instead of {"ready": true}
when WebGPU is not there, so the server falls back to the CPU model.
"""
import json
import os
import sys
import time
import wave

import numpy as np
import onnx_asr
import onnxruntime as ort
import onnxruntime_ep_webgpu as ep_webgpu


def read_wav(path):  # as in parakeet_worker.py, which this venv cannot import (no sherpa-onnx)
    with wave.open(path, "rb") as w:
        if w.getnchannels() != 1 or w.getsampwidth() != 2 or w.getframerate() != 16000:
            raise ValueError("expected 16 kHz mono PCM16")
        x = np.frombuffer(w.readframes(w.getnframes()), dtype="<i2").astype(np.float32) / 32768.0
    peak = float(np.max(np.abs(x))) if x.size else 0.0
    return x * min(0.5 / peak, 20.0) if 0.0 < peak < 0.25 else x


def main():
    model_dir, threads = sys.argv[1], int(sys.argv[2])
    try:
        ort.register_execution_provider_library(ep_webgpu.get_ep_name(), ep_webgpu.get_library_path())
        so = ort.SessionOptions()
        so.intra_op_num_threads = threads
        so.inter_op_num_threads = 1
        model = onnx_asr.load_model("nemo-conformer-tdt", path=model_dir, quantization="fp16", sess_options=so,
                                    providers=["WebGpuExecutionProvider", "CPUExecutionProvider"],
                                    preprocessor_config={"providers": ["CPUExecutionProvider"], "sess_options": so})
        if "WebGpuExecutionProvider" not in model.asr._encoder.get_providers():
            raise RuntimeError("no WebGPU device")
        # onnx-asr 0.12 has no option for this: swap its decoder_joint session for the int8 one on the CPU.
        model.asr._decoder_joint = ort.InferenceSession(os.path.join(model_dir, "decoder_joint-model.int8.onnx"),
                                                        sess_options=so, providers=["CPUExecutionProvider"])
        model.recognize(np.zeros(16000, dtype=np.float32), sample_rate=16000)  # compiles the GPU pipelines once
    except Exception as e:
        print(json.dumps({"error": "WebGPU Parakeet did not load: %s" % str(e)[:160]}), flush=True)
        return
    print(json.dumps({"ready": True}), flush=True)
    for line in sys.stdin:
        try:
            req = json.loads(line)
            t = time.perf_counter()
            text = model.recognize(read_wav(req["wav"]), sample_rate=16000)
            print(json.dumps({"ok": True, "text": str(text).strip(),
                              "ms": round((time.perf_counter() - t) * 1000)}), flush=True)
        except Exception as e:  # keep serving
            print(json.dumps({"ok": False, "error": str(e)[:200]}), flush=True)


if __name__ == "__main__":
    main()
