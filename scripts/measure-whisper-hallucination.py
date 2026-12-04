#!/usr/bin/env python3
"""Measure Whisper hallucination on non-speech and WER on speech, with the app's exact decode path.

The decode harness is a C replica of BBTranscribeAudio (Sources/Concierge/OfflineWhisper.m): same energy gate,
same whisper_full_params, same 0.85 no_speech_prob segment filter. It is compiled into the work dir against the
built libwhisper (.build-voice). It prints the raw text (all segments, no gate, no filter) and the app text.

  measure-whisper-hallucination.py battery WORK            # build the audio battery (ffmpeg + espeak-ng via ctypes)
  measure-whisper-hallucination.py decode WORK MODEL [--runs N] [--no-sns] [--nth X] [--tag T]
  measure-whisper-hallucination.py search WORK BASE_MODEL  # baseline, every single head, greedy 2..4 heads
  measure-whisper-hallucination.py cli WORK MODEL          # whisper-cli cross-check (raw text only)

espeak-ng is not installed system-wide here; the battery step loads libespeak-ng from the espeakng-loader wheel
(run under a venv that has it: `uv pip install espeakng-loader`).
"""
import ctypes, json, os, re, subprocess, sys, wave, struct, math
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WROOT = Path(os.environ.get("WHISPER_SRC", "/home/pier/open-source/github/BellBot/.build-voice/src"))
MASK = Path(__file__).resolve().parent / "mask-whisper-heads.py"
JFK_REF = "And so my fellow Americans, ask not what your country can do for you, ask what you can do for your country."
SENTENCES = [
    "Good morning, I have a reservation under the name Taylor.",
    "Could you tell me where the conference room is, please?",
    "I would like to check in for my appointment with the doctor.",
    "Where can I find the nearest elevator to the second floor?",
    "Please call a taxi to take me to the train station.",
    "Is breakfast included with my room tonight?",
    "My flight was delayed, so I am arriving late this evening.",
    "Can I leave my luggage here until the afternoon?",
]
NONSPEECH = {  # name: ffmpeg lavfi source (16 kHz mono)
    "silence_3s": "anullsrc=r=16000:cl=mono,atrim=0:3",
    "silence_5s": "anullsrc=r=16000:cl=mono,atrim=0:5",
    "silence_10s": "anullsrc=r=16000:cl=mono,atrim=0:10",
    "white_m50_3s": "anoisesrc=r=16000:c=white:a={a50}:d=3:s=1",
    "white_m40_3s": "anoisesrc=r=16000:c=white:a={a40}:d=3:s=2",
    "white_m30_3s": "anoisesrc=r=16000:c=white:a={a30}:d=3:s=3",
    "white_m50_5s": "anoisesrc=r=16000:c=white:a={a50}:d=5:s=4",
    "white_m50_10s": "anoisesrc=r=16000:c=white:a={a50}:d=10:s=5",
    "pink_3s": "anoisesrc=r=16000:c=pink:a=0.05:d=3:s=6",
    "tone_1k_3s": "sine=f=1000:r=16000:d=3,volume=0.1",
}

HARNESS = r'''
#include <whisper.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>
static void quiet(enum ggml_log_level l, const char *t, void *u) { (void)l; (void)t; (void)u; }
static void clean(char *s) { for (; *s; ++s) if (*s == '\t' || *s == '\n' || *s == '\r') *s = ' '; }
int main(int argc, char **argv) {
    if (argc < 6) { fprintf(stderr, "usage: model runs sns nth files...\n"); return 2; }
    whisper_log_set(quiet, NULL);
    int runs = atoi(argv[2]), sns = atoi(argv[3]); float nth = atof(argv[4]);
    struct whisper_context_params config = whisper_context_default_params();
    config.use_gpu = false;
    struct whisper_context *ctx = whisper_init_from_file_with_params(argv[1], config);
    if (!ctx) { fprintf(stderr, "load failed\n"); return 3; }
    for (int f = 5; f < argc; ++f) {
        FILE *fp = fopen(argv[f], "rb"); fseek(fp, 0, SEEK_END); long n = ftell(fp) / 4; fseek(fp, 0, SEEK_SET);
        float *s = malloc(n * 4); fread(s, 4, n, fp); fclose(fp);
        double e = 0; for (long i = 0; i < n; ++i) e += s[i] * s[i];
        int gated = (n < 1600 || n > 16000 * 35 || !isfinite(e) || e / n < 1e-8);
        for (int r = 0; r < runs; ++r) {
            struct whisper_full_params o = whisper_full_default_params(WHISPER_SAMPLING_GREEDY);
            o.n_threads = 4; o.language = "en"; o.no_context = true; o.no_timestamps = true;
            o.print_progress = false; o.print_realtime = false; o.print_timestamps = false;
            o.suppress_nst = sns; o.no_speech_thold = nth;
            static char raw[65536], app[65536]; raw[0] = app[0] = 0; float maxp = 0; int nseg = 0;
            if (whisper_full(ctx, o, s, (int)n) == 0) {
                nseg = whisper_full_n_segments(ctx);
                for (int i = 0; i < nseg; ++i) {
                    float p = whisper_full_get_segment_no_speech_prob(ctx, i); if (p > maxp) maxp = p;
                    const char *t = whisper_full_get_segment_text(ctx, i);
                    strncat(raw, t, sizeof raw - strlen(raw) - 1);
                    if (p > 0.85f) continue;
                    strncat(app, t, sizeof app - strlen(app) - 1);
                }
            }
            clean(raw); clean(app);
            printf("%s\t%d\t%d\t%d\t%.4f\t%s\t%s\n", argv[f], r, gated, nseg, maxp, raw, gated ? "" : app);
            fflush(stdout);
        }
        free(s);
    }
    whisper_free(ctx);
    return 0;
}
'''


def sh(cmd, timeout=300):
    return subprocess.run(cmd, check=True, capture_output=True, text=True, timeout=timeout).stdout


def espeak_wav(text, voice, path):
    import espeakng_loader as el
    lib = ctypes.CDLL(el.get_library_path())
    rate = lib.espeak_Initialize(1, 0, el.get_data_path().encode(), 0)  # AUDIO_OUTPUT_RETRIEVAL
    pcm = bytearray()
    CB = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.POINTER(ctypes.c_short), ctypes.c_int, ctypes.c_void_p)
    def cb(wav, n, ev):
        if n > 0: pcm.extend(ctypes.string_at(wav, n * 2))
        return 0
    keep = CB(cb)
    lib.espeak_SetSynthCallback(keep)
    lib.espeak_SetVoiceByName(voice.encode())
    lib.espeak_SetParameter(1, 160, 0)  # espeakRATE words/min
    t = text.encode()
    lib.espeak_Synth(t, len(t) + 1, 0, 1, 0, 0, None, None)  # POS_CHARACTER, espeakCHARS_AUTO
    lib.espeak_Synchronize()
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate); w.writeframes(bytes(pcm))


def rms_dbfs(f32):
    data = Path(f32).read_bytes(); n = len(data) // 4
    v = struct.unpack(f"<{n}f", data)
    e = sum(x * x for x in v) / n
    return -math.inf if e == 0 else 10 * math.log10(e)


def battery(work):
    work = Path(work); b = work / "battery"; b.mkdir(parents=True, exist_ok=True)
    amp = lambda db: f"{10 ** (db / 20) * math.sqrt(3):.6f}"  # uniform white noise: rms = a / sqrt(3)
    meta = {"nonspeech": {}, "speech": {}}
    for name, src in NONSPEECH.items():
        src = src.format(a50=amp(-50), a40=amp(-40), a30=amp(-30))
        wav = b / f"{name}.wav"
        sh(["ffmpeg", "-nostdin", "-y", "-loglevel", "error", "-f", "lavfi", "-i", src, "-ac", "1", "-ar", "16000",
            "-c:a", "pcm_s16le", str(wav)])
        meta["nonspeech"][name] = str(wav)
    jfk = WROOT / "samples/jfk.wav"
    sh(["ffmpeg", "-nostdin", "-y", "-loglevel", "error", "-i", str(jfk), "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le",
        str(b / "speech_jfk.wav")])
    meta["speech"]["speech_jfk"] = {"wav": str(b / "speech_jfk.wav"), "ref": JFK_REF}
    for i, text in enumerate(SENTENCES):
        raw = b / f"tts_{i}.raw.wav"; wav = b / f"speech_tts{i}.wav"
        espeak_wav(text, ["en-us", "en-gb-x-rp"][i % 2], raw)
        sh(["ffmpeg", "-nostdin", "-y", "-loglevel", "error", "-i", str(raw), "-ac", "1", "-ar", "16000",
            "-c:a", "pcm_s16le", str(wav)])
        raw.unlink()
        meta["speech"][f"speech_tts{i}"] = {"wav": str(wav), "ref": text}
    for group in meta.values():
        for k, v in group.items():
            wav = v if isinstance(v, str) else v["wav"]
            f32 = wav[:-4] + ".f32"
            sh(["ffmpeg", "-nostdin", "-y", "-loglevel", "error", "-i", wav, "-f", "f32le", "-ac", "1", "-ar", "16000", f32])
    meta["levels_dbfs"] = {k: round(rms_dbfs(v[:-4] + ".f32"), 1) for k, v in meta["nonspeech"].items()}
    (work / "battery.json").write_text(json.dumps(meta, indent=1))
    print(json.dumps(meta["levels_dbfs"]))


def harness(work):
    exe = Path(work) / "app-decode"
    if not exe.exists():
        sh(["cc", "-O2", "-o", str(exe), "-x", "c", "-", f"-I{WROOT}/include", f"-I{WROOT}/ggml/include",
            f"-L{WROOT}/build/src", f"-L{WROOT}/build/ggml/src", "-lwhisper", "-lggml", "-lggml-base", "-lm",
            f"-Wl,-rpath,{WROOT}/build/src:{WROOT}/build/ggml/src"], timeout=120) if False else \
            subprocess.run(["cc", "-O2", "-o", str(exe), "-x", "c", "-", f"-I{WROOT}/include", f"-I{WROOT}/ggml/include",
                            f"-L{WROOT}/build/src", f"-L{WROOT}/build/ggml/src", "-lwhisper", "-lggml", "-lggml-base",
                            "-lm", f"-Wl,-rpath,{WROOT}/build/src:{WROOT}/build/ggml/src"],
                           input=HARNESS, check=True, text=True, timeout=120)
    return exe


def norm(s):
    s = s.lower().replace("-", " ")
    return re.sub(r"[^a-z0-9' ]", " ", s).split()


def edits(a, b):
    prev = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        cur = [i]
        for j, y in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x != y)))
        prev = cur
    return prev[-1]


def decode(work, model, runs=3, sns=True, nth=0.6, speech_runs=1, tag=None):
    work = Path(work); meta = json.loads((work / "battery.json").read_text()); exe = harness(work)
    ns = [v[:-4] + ".f32" for v in meta["nonspeech"].values()]
    sp = [v["wav"][:-4] + ".f32" for v in meta["speech"].values()]
    rows = []
    for files, r in ((ns, runs), (sp, speech_runs)):
        out = subprocess.run([str(exe), str(model), str(r), str(int(sns)), str(nth), *files], check=True,
                             capture_output=True, text=True, timeout=1800).stdout
        for line in out.splitlines():
            f, run, gated, nseg, maxp, raw, app = (line.split("\t") + [""])[:7]
            rows.append(dict(name=Path(f).stem, run=int(run), gated=int(gated), nseg=int(nseg), nsp=float(maxp),
                             raw=raw.strip(), app=app.strip()))
    res = summarise(meta, rows); res["rows"] = rows; res["model"] = str(model); res["tag"] = tag
    res["knobs"] = dict(suppress_nst=sns, no_speech_thold=nth)
    return res


def summarise(meta, rows):
    nsr = [r for r in rows if r["name"] in meta["nonspeech"]]
    spr = [r for r in rows if r["name"] in meta["speech"]]
    e = w = ea = 0
    for r in spr:
        ref = norm(meta["speech"][r["name"]]["ref"]); w += len(ref)
        e += edits(ref, norm(r["raw"])); ea += edits(ref, norm(r["app"]))
    return dict(halluc_raw=sum(bool(r["raw"]) for r in nsr), halluc_app=sum(bool(r["app"]) for r in nsr),
                n_nonspeech=len(nsr), wer_raw=round(e / max(w, 1), 4), wer_app=round(ea / max(w, 1), 4),
                ref_words=w, speech_decodes=len(spr))


def heads(kind, n_layer=4, n_head=6):
    return [f"{kind}:{L}:{H}" for L in range(n_layer) for H in range(n_head)]


def variant(work, base, spec):
    out = Path(work) / "variants" / ("_".join(s.replace(":", "") for s in spec) + ".bin")
    out.parent.mkdir(exist_ok=True)
    if not out.exists():
        sh([sys.executable, str(MASK), str(base), str(out), *sum((["--head", s] for s in spec), [])])
    return out


def search(work, base, kinds=("self", "cross")):
    from concurrent.futures import ThreadPoolExecutor
    work = Path(work); log = work / "search.jsonl"
    done = {}
    if log.exists():
        for line in log.read_text().splitlines():
            r = json.loads(line); done[r["tag"]] = r
    def run(spec):
        tag = "+".join(spec) or "baseline"
        if tag in done: return done[tag]
        r = decode(work, variant(work, base, spec) if spec else base, runs=1, tag=tag)
        r.pop("rows_unused", None)
        with open(log, "a") as fh: fh.write(json.dumps(r) + "\n")
        done[tag] = r; print(f"{tag:40s} halluc_raw={r['halluc_raw']}/{r['n_nonspeech']} "
                             f"halluc_app={r['halluc_app']} wer={r['wer_raw']}", flush=True)
        return r
    par = int(os.environ.get("PAR", "2"))
    base_r = run([])
    with ThreadPoolExecutor(par) as ex:
        singles = list(ex.map(lambda s: (s, run([s])), [h for k in kinds for h in heads(k)]))
    ok = [(s, r) for s, r in singles if r["wer_raw"] <= base_r["wer_raw"]]
    ok.sort(key=lambda sr: (sr[1]["halluc_raw"], sr[1]["halluc_app"], sr[1]["wer_raw"]))
    print("zero-WER-cost singles, best first:", [(s, r["halluc_raw"]) for s, r in ok[:8]])
    chosen = [s for s, _ in ok[:4]]
    for k in range(2, len(chosen) + 1):
        run(chosen[:k])


def cli(work, model):
    work = Path(work); meta = json.loads((work / "battery.json").read_text())
    exe = WROOT / "build/bin/whisper-cli"
    for name, wav in list(meta["nonspeech"].items()) + [(k, v["wav"]) for k, v in meta["speech"].items()]:
        out = subprocess.run([str(exe), "-m", str(model), "-f", wav, "-l", "en", "-t", "4", "-bs", "1", "-nt", "-sns",
                              "-np", "-nth", "0.6"], capture_output=True, text=True, timeout=300).stdout
        print(f"{name}\t{' '.join(out.split())}")


if __name__ == "__main__":
    cmd, *a = sys.argv[1:]
    if cmd == "battery": battery(a[0])
    elif cmd == "decode":
        import argparse
        p = argparse.ArgumentParser(); p.add_argument("work"); p.add_argument("model")
        p.add_argument("--runs", type=int, default=3); p.add_argument("--speech-runs", type=int, default=1)
        p.add_argument("--no-sns", action="store_true"); p.add_argument("--nth", type=float, default=0.6)
        p.add_argument("--tag")
        o = p.parse_args(a)
        r = decode(o.work, o.model, o.runs, not o.no_sns, o.nth, o.speech_runs, o.tag)
        print(json.dumps(r))
    elif cmd == "search": search(a[0], a[1], tuple(a[2:]) or ("self", "cross"))
    elif cmd == "cli": cli(a[0], a[1])
