"""Benchmark sherpa-onnx STT candidates: RTF, finalize latency after the endpoint, WER, RSS.
Usage: ASR_DIR=<dir with models + jfk.wav hello16.wav de16.wav noise16.wav> python bench-stt-candidates.py <model-dir> <threads>
"""
import json, os, re, resource, sys, time, wave
import numpy as np
import sherpa_onnx as so

A = os.environ.get("ASR_DIR") or os.path.dirname(os.path.abspath(__file__))
REFS = {
    "jfk.wav": "and so my fellow americans ask not what your country can do for you ask what you can do for your country",
    "hello16.wav": "hello there how is it going",
    "de16.wav": None,
    "noise16.wav": "",
}

def read(p):
    with wave.open(p) as w:
        assert w.getframerate() == 16000 and w.getnchannels() == 1
        return np.frombuffer(w.readframes(w.getnframes()), dtype="<i2").astype(np.float32) / 32768

def norm(t):
    return re.sub(r"[^a-z0-9äöüß' ]", " ", t.lower()).split()

def wer(ref, hyp):
    r, h = norm(ref), norm(hyp)
    if not r:
        return float(len(h))
    d = list(range(len(h) + 1))
    for i in range(1, len(r) + 1):
        p, d[0] = d[0], i
        for j in range(1, len(h) + 1):
            p, d[j] = d[j], min(d[j] + 1, d[j - 1] + 1, p + (r[i - 1] != h[j - 1]))
    return d[len(h)] / len(r)

def rss():
    return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss // 1024

name, threads = sys.argv[1], int(sys.argv[2])
d = os.path.join(A, name)
f = lambda *c: next(os.path.join(d, x) for x in c if os.path.exists(os.path.join(d, x)))
base = rss()
t0 = time.perf_counter()
online = False
if "nemotron" in name or "streaming-zipformer" in name:
    online = True
    kw = dict(tokens=f("tokens.txt"), encoder=f("encoder.int8.onnx", "encoder.onnx"), decoder=f("decoder.int8.onnx", "decoder.onnx"),
              joiner=f("joiner.int8.onnx", "joiner.onnx"), num_threads=threads)
    if "nemotron" in name:
        kw["feature_dim"] = 128
    rec = so.OnlineRecognizer.from_transducer(**kw)
elif "moonshine-tiny" in name:
    rec = so.OfflineRecognizer.from_moonshine(preprocessor=f("preprocess.onnx"), encoder=f("encode.int8.onnx"),
                                              uncached_decoder=f("uncached_decode.int8.onnx"), cached_decoder=f("cached_decode.int8.onnx"),
                                              tokens=f("tokens.txt"), num_threads=threads)
elif "moonshine" in name:
    rec = so.OfflineRecognizer.from_moonshine_v2(encoder=f("encoder_model.ort"), decoder=f("decoder_model_merged.ort"),
                                                 tokens=f("tokens.txt"), num_threads=threads)
else:
    rec = so.OfflineRecognizer.from_transducer(encoder=f("encoder.int8.onnx"), decoder=f("decoder.int8.onnx"), joiner=f("joiner.int8.onnx"),
                                               tokens=f("tokens.txt"), num_threads=threads, model_type="nemo_transducer")
load_ms = (time.perf_counter() - t0) * 1000

def run_offline(x):
    s = rec.create_stream()
    s.accept_waveform(16000, x)
    t = time.perf_counter()
    rec.decode_stream(s)
    return s.result.text, (time.perf_counter() - t) * 1000, (time.perf_counter() - t) * 1000

def run_online(x):
    # Fed as the page would: 160 ms chunks during speech, then 300 ms of trailing silence; finalize =
    # the work after the endpoint (input_finished + the remaining decode).
    s = rec.create_stream()
    step = 2560
    busy = 0.0
    x = np.concatenate([x, np.zeros(4800, np.float32)])
    for i in range(0, len(x), step):
        s.accept_waveform(16000, x[i:i + step])
        t = time.perf_counter()
        while rec.is_ready(s):
            rec.decode_stream(s)
        busy += time.perf_counter() - t
    t = time.perf_counter()
    s.accept_waveform(16000, np.zeros(8000, np.float32))
    s.input_finished()
    while rec.is_ready(s):
        rec.decode_stream(s)
    fin = (time.perf_counter() - t) * 1000
    return rec.get_result(s), busy * 1000 + fin, fin

out = {"model": name, "threads": threads, "loadMs": round(load_ms), "clips": {}}
for clip in REFS:
    x = read(os.path.join(A, clip))
    run = run_online if online else run_offline
    run(x)  # warm
    best = None
    for _ in range(3):
        text, total, fin = run(x)
        if best is None or total < best[1]:
            best = (text, total, fin)
    text, total, fin = best
    dur = len(x) / 16000
    ref = REFS[clip]
    out["clips"][clip] = {"text": text.strip(), "rtf": round(total / 1000 / dur, 3), "finalizeMs": round(fin),
                          "wer": None if ref is None else round(wer(ref, text), 3)}
out["rssMb"] = rss()
out["rssDeltaMb"] = rss() - base
print(json.dumps(out))
