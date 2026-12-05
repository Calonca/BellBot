#!/usr/bin/env python3
"""Language ID alone on the lang-eval set: accuracy, confidence and speed of a Whisper LID model (lid_worker.py).

    <kokoro-venv python> scripts/lang-eval/lid-only.py <set dir> <model dir> [threads] [frames ...]
"""
import json
import os
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "src", "web-twin"))
import lid_worker  # noqa: E402

set_dir, model = sys.argv[1], sys.argv[2]
threads = int(sys.argv[3]) if len(sys.argv) > 3 else 2
frame_opts = [int(x) for x in sys.argv[4:]] or [3000]
items = [json.loads(l) for l in open(os.path.join(set_dir, "manifest.jsonl"), encoding="utf-8")]
for frames in frame_opts:
    lid = lid_worker.LID(model, threads, frames)
    lid.detect(lid_worker.np.zeros(16000, dtype=lid_worker.np.float32))
    ok, n, ms, rows = 0, 0, [], []
    for e in items:
        a = lid_worker.read_wav(os.path.join(set_dir, e["file"]))
        t = time.perf_counter()
        r = lid.detect(a)
        ms.append((time.perf_counter() - t) * 1000)
        n += 1
        ok += r["lang"] == e["lang"]
        rows.append({"id": e["id"], "true": e["lang"], "short": e["short"], "dialect": e.get("dialect", ""), **r})
    ms.sort()
    print(json.dumps({"model": os.path.basename(model), "frames": frames, "acc": round(ok / n, 3), "n": n,
                      "p50": round(ms[len(ms) // 2]), "p90": round(ms[int(len(ms) * 0.9)])}))
    for r in rows:
        if r["lang"] != r["true"]:
            print("  wrong %-28s %s->%s p=%.2f top=%s mass=%.2f" % (r["id"], r["true"], r["lang"], r["p"], r["top"], r["mass"]))
    sure = [r for r in rows if r["p"] >= 0.8 and r["top"] in lid_worker.HOTEL]
    print("  sure(p>=.8, top in four): %d/%d, of which wrong %d" % (len(sure), n, sum(r["lang"] != r["true"] for r in sure)))
    out = os.environ.get("LID_ROWS")
    if out:
        with open("%s.%s.%d.jsonl" % (out, os.path.basename(model), frames), "w") as f:
            for r in rows:
                f.write(json.dumps(r) + "\n")
