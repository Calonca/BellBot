#!/usr/bin/env python3
"""Reproduce the BellBot "the guest said nothing, Whisper said something" failure.

Regenerates non-speech WAVs with ffmpeg, runs the shipped ggml-tiny.en-q5_1
model through the same whisper.cpp 1.8.2 build the app links (whisper-cli when
present, otherwise whisper-server /inference), and prints a table. Exits 1 if
any non-speech input produces a non-empty transcript.

Only scripts/check-stt-noise.py is new; nothing else in the tree is touched.
Scratch WAVs live in a mktemp -d directory and are removed unless --keep.
"""

import argparse
import array
import hashlib
import json
import math
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import wave
from urllib.request import Request, urlopen

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# ---------------------------------------------------------------- discovery


def _git_main_checkout():
    try:
        out = subprocess.run(
            ["git", "-C", ROOT, "rev-parse", "--git-common-dir"],
            capture_output=True, text=True, check=True,
        ).stdout.strip()
    except Exception:
        return None
    gitdir = out if os.path.isabs(out) else os.path.join(ROOT, out)
    return os.path.dirname(os.path.abspath(gitdir))


MAIN = _git_main_checkout()
BUILD = os.path.join(MAIN, ".build-voice", "src") if MAIN else None


def _first(paths):
    for p in paths:
        if p and os.path.isfile(p):
            return p
    return None


def find_cli():
    return _first([
        os.environ.get("WHISPER_CLI"),
        os.path.join(BUILD, "build", "bin", "whisper-cli") if BUILD else None,
        os.path.join(ROOT, ".build-voice", "src", "build", "bin", "whisper-cli"),
    ])


def find_server():
    return _first([
        os.environ.get("WHISPER_SERVER"),
        os.path.join(BUILD, "build", "bin", "whisper-server") if BUILD else None,
        os.path.join(ROOT, ".build-voice", "src", "build", "bin", "whisper-server"),
    ])


def find_model():
    return _first([
        os.environ.get("WHISPER_MODEL"),
        os.path.join(ROOT, "Models", "ggml-tiny.en-q5_1.bin"),
        os.path.join(MAIN, "Models", "ggml-tiny.en-q5_1.bin") if MAIN else None,
    ])


def find_vad():
    return _first([
        os.environ.get("WHISPER_VAD_MODEL"),
        os.path.join(BUILD, "models", "for-tests-silero-v5.1.2-ggml.bin") if BUILD else None,
        os.path.join(ROOT, ".build-voice", "src", "models",
                     "for-tests-silero-v5.1.2-ggml.bin"),
    ])


def find_jfk():
    return _first([
        os.environ.get("WHISPER_JFK"),
        os.path.join(BUILD, "samples", "jfk.wav") if BUILD else None,
    ])


def whisper_version():
    if not BUILD:
        return "unknown (no .build-voice/src)"
    parent = os.path.dirname(BUILD)
    try:
        for name in os.listdir(parent):
            if name.startswith("whisper.cpp-") and name.endswith(".tar.gz"):
                return name[: -len(".tar.gz")]
    except OSError:
        pass
    return "unknown"


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()

# ------------------------------------------------------------------- inputs


def generate(workdir, jfk):
    """Return [(name, kind, path, note)]; kind is 'non-speech' or 'speech'."""
    inputs = []

    def ff(out, args, note=""):
        cmd = (["ffmpeg", "-hide_banner", "-loglevel", "error", "-y"] + args
               + ["-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", out])
        subprocess.run(cmd, check=True)
        inputs.append((os.path.basename(out), "non-speech" if "jfk" not in os.path.basename(out)
                       else "speech", out, note))

    ff(os.path.join(workdir, "silence_3s.wav"),
       ["-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono", "-t", "3"],
       "digital silence (app energy gate rejects this before whisper)")
    for db in (-50, -40, -30):
        amp = 10 ** (db / 20.0)
        for colour in ("white", "pink"):
            ff(os.path.join(workdir, f"{colour}_{abs(db)}dB_3s.wav"),
               ["-f", "lavfi", "-i",
                f"anoisesrc=r=16000:color={colour}:amplitude={amp:.6f}", "-t", "3"],
               "white noise" if colour == "white" else "pink room-ish noise")
    ff(os.path.join(workdir, "tone_1kHz_3s.wav"),
       ["-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=16000", "-t", "3"],
       "1 kHz tone")

    if jfk:
        ff(os.path.join(workdir, "jfk.wav"), ["-i", jfk], "speech control")
        ff(os.path.join(workdir, "jfk_plus_2s_silence.wav"),
           ["-i", jfk, "-af", "apad=pad_dur=2"], "speech control with 2 s trailing silence")
    return inputs


def pcm_stats(path):
    with wave.open(path, "rb") as w:
        frames, rate, channels, width = (w.getnframes(), w.getframerate(),
                                         w.getnchannels(), w.getsampwidth())
        raw = w.readframes(frames)
    if width != 2:
        return frames, 0.0
    samples = array.array("h")
    samples.frombytes(raw)
    if channels > 1:
        samples = samples[::channels]
    if not samples:
        return frames, 0.0
    acc = 0.0
    for s in samples:
        x = s / 32768.0
        acc += x * x
    return frames, acc / len(samples)


def dbfs(mean_square):
    if mean_square <= 0:
        return "-inf"
    return f"{10 * math.log10(mean_square):.1f}"


def app_energy_gate(frames, mean_square):
    """Mirror BBTranscribeAudio: count<1600 or >35 s or energy/count < 1e-8 -> nil."""
    return frames < 1600 or frames > 16000 * 35 or mean_square < 1e-8


# ---------------------------------------------------------------- decoding


def cli_transcribe(cli, model, wav, extra, timeout=240):
    cmd = ([cli, "-m", model, "-f", wav, "-l", "en", "-nt", "-np",
            "-bo", "5", "-t", "4"] + extra)
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        return None, "timeout"
    if p.returncode != 0:
        tail = (p.stderr.strip().splitlines() or [""])[-1]
        return None, f"exit {p.returncode}: {tail}"
    # -np leaves only the result on stdout; stderr carries model-load chatter.
    return p.stdout.strip(), "ok"


def _free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def _multipart(path, fields):
    boundary = "----bellbot" + os.urandom(16).hex()
    with open(path, "rb") as f:
        blob = f.read()
    body = bytearray()
    for k, v in fields.items():
        body += f"--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n".encode()
    body += (f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; "
             f"filename=\"{os.path.basename(path)}\"\r\n"
             f"Content-Type: audio/wav\r\n\r\n").encode()
    body += blob
    body += f"\r\n--{boundary}--\r\n".encode()
    return bytes(body), f"multipart/form-data; boundary={boundary}"


def server_transcribe(server, model, wav, vad_model=None, vad=False, timeout=180):
    """whisper-server as a one-shot decoder: fresh process == fresh context, like the app."""
    port = _free_port()
    cmd = [server, "-m", model, "-t", "4", "-l", "en", "-nc", "-sns",
           "-nt", "-bo", "5", "--host", "127.0.0.1", "--port", str(port)]
    if vad and vad_model:
        cmd += ["--vad", "-vm", vad_model]
    proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        ready = False
        for _ in range(200):
            if proc.poll() is not None:
                return None, "server died on startup"
            try:
                urlopen(f"http://127.0.0.1:{port}/", timeout=1).read()
                ready = True
                break
            except Exception as exc:  # noqa: BLE001
                if type(exc).__name__ == "HTTPError":  # responding == ready
                    ready = True
                    break
                time.sleep(0.1)
        if not ready:
            return None, "server did not become ready"
        body, ctype = _multipart(wav, {"response_format": "verbose_json", "temperature": "0"})
        req = Request(f"http://127.0.0.1:{port}/inference", data=body,
                      headers={"Content-Type": ctype})
        raw = urlopen(req, timeout=timeout).read()
        return json.loads(raw), "ok"
    except Exception as exc:  # noqa: BLE001 - report, do not hide
        return None, f"{type(exc).__name__}: {exc}"
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()


def app_view(response):
    """Reproduce BBTranscribeAudio's segment loop: skip no_speech_prob > 0.85."""
    segs = response.get("segments") or []
    kept, probs, temps = [], [], []
    for s in segs:
        prob = float(s.get("no_speech_prob", 0.0))
        probs.append(prob)
        temps.append(float(s.get("temperature", 0.0)))
        if prob <= 0.85:
            kept.append(s.get("text", ""))
    return "".join(kept).strip(), probs, temps


def quoted(text):
    return json.dumps(text, ensure_ascii=False)


def summarize(trials):
    texts = [t[0] for t in trials]
    notes = sorted({t[1] for t in trials if t[1] != "ok"})
    if notes:
        return f"ERROR {notes[0]}", True
    if len(set(texts)) == 1:
        return f"{quoted(texts[0])} x{len(texts)}", texts[0] == ""
    return " | ".join(quoted(t) for t in texts) + "  (VARIES)", any(texts)

# -------------------------------------------------------------------- main


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--trials", type=int, default=5, help="repeats per input (default 5)")
    ap.add_argument("--keep", action="store_true", help="keep the scratch WAV directory")
    ap.add_argument("--no-server", action="store_true", help="skip no_speech_prob probing")
    args = ap.parse_args()

    cli, server, model = find_cli(), find_server(), find_model()
    if not model:
        sys.exit("error: Models/ggml-tiny.en-q5_1.bin not found (set WHISPER_MODEL)")
    if not cli and not server:
        sys.exit("error: neither whisper-cli nor whisper-server found (set WHISPER_CLI)")
    if not shutil.which("ffmpeg"):
        sys.exit("error: ffmpeg not found")

    workdir = tempfile.mkdtemp(prefix="bellbot-stt-")
    try:
        inputs = generate(workdir, find_jfk())
        non_speech = [i for i in inputs if i[1] == "non-speech"]
        speech = [i for i in inputs if i[1] == "speech"]

        print(f"repo worktree      {ROOT}")
        print(f"whisper.cpp        {whisper_version()}")
        print(f"decoder            {cli or '(none)'} {os.path.basename(server) if server else ''}")
        print(f"model              {model}")
        print(f"model sha256       {sha256(model)}")
        print(f"scratch            {workdir}")
        print("app decode params  language=en no_context=true no_timestamps=true "
              "suppress_nst=true n_threads=4\n"
              "                   temperature=0 greedy.best_of=5 entropy_thold=2.4 "
              "no_speech_thold=0.6 logprob_thold=-1.0")
        print("caveat             whisper-cli 1.8.2 exposes no --no-context flag; the "
              "server run uses -nc.\n"
              "                   For a single clip the two are equivalent (no prior "
              "context exists).")
        print()

        trials = max(1, args.trials)
        rows = []
        for name, kind, path, note in inputs:
            frames, ms = pcm_stats(path)
            gated = app_energy_gate(frames, ms)
            runs = []
            for _ in range(trials):
                if cli:
                    runs.append(cli_transcribe(cli, model, path, ["-sns"]))
                else:
                    runs.append(("", "cli unavailable"))
            cli_text, cli_nonempty = summarize(runs)

            app_text, probs, temps = "", [], []
            srv_note = ""
            if server and not args.no_server:
                response, srv_note = server_transcribe(server, model, path)
                if response is not None:
                    app_text, probs, temps = app_view(response)

            if gated:
                app_display = "(discarded by energy gate)"
            elif server and not args.no_server and srv_note == "ok":
                app_display = quoted(app_text)
            else:
                app_display = quoted(runs[0][0] or "") + " (cli fallback)"
            rows.append({
                "name": name, "kind": kind, "db": dbfs(ms), "gated": gated,
                "cli": cli_text, "cli_nonempty": cli_nonempty,
                "app": app_text, "app_display": app_display,
                "probs": probs, "temps": temps, "note": note, "srv": srv_note,
            })

        w = max(len(r["name"]) for r in rows) + 1
        print(f"{'input'.ljust(w)} | {'rms dBFS':>8} | {'transcript (' + str(trials) + 'x)':<34} "
              f"| {'no_speech_prob':<16} | app-visible transcript")
        print("-" * (w + 8 + 37 + 18 + 40))
        for r in rows:
            probs = ",".join(f"{p:.3g}" for p in r["probs"]) or "-"
            note = r["note"]
            if r["gated"]:
                note += "; energy gate"
            print(f"{r['name'].ljust(w)} | {r['db']:>8} | {r['cli']:<34} | {probs:<16} "
                  f"| {r['app_display']}")
            print(f"{''.ljust(w)} | {'':>8} | {r['kind']:<34} | {'':<16} | {note}")

        failed = [r for r in rows
                  if r["kind"] == "non-speech"
                  and (r["cli_nonempty"] or (r["app"] and not r["gated"]))]

        # ------------------------------------------------------- suppressors
        vad_model = find_vad()
        probes = [
            ("baseline (app: suppress_nst=on)", ["-sns"]),
            ("suppress_nst=off", []),
            ("no_speech_thold=0.4", ["-sns", "-nth", "0.4"]),
            ("no_speech_thold=0.6", ["-sns", "-nth", "0.6"]),
            ("no_speech_thold=0.8", ["-sns", "-nth", "0.8"]),
            ("entropy_thold=3.0 + max_context=0", ["-sns", "-et", "3.0", "-mc", "0"]),
        ]
        if vad_model and cli:
            probes.append(("silero VAD (v5.1.2)", ["-sns", "--vad", "-vm", vad_model]))

        targets = [r["name"] for r in failed if not r["gated"] and r["app"]]
        if not targets:
            targets = [r["name"] for r in failed]
        if targets:
            print("\nsuppressors, one at a time (single run; temperature 0 is deterministic)")
            pw = max(len(p[0]) for p in probes) + 1
            print(f"{'knob'.ljust(pw)} | " + " | ".join(t.ljust(22) for t in targets))
            print("-" * (pw + 4 + 25 * len(targets)))
            paths = {r["name"]: os.path.join(workdir, r["name"]) for r in rows}
            for label, extra in probes:
                cells = []
                for t in targets:
                    text, note = cli_transcribe(cli, model, paths[t], extra)
                    cells.append((quoted(text) if note == "ok" else f"ERROR {note}").ljust(22))
                print(f"{label.ljust(pw)} | " + " | ".join(cells))
            if vad_model:
                print(f"\nVAD model          {vad_model}\n"
                      f"                   sha256 {sha256(vad_model)} (Silero VAD v5.1.2, MIT; "
                      f"ggml-org/whisper-vad on HuggingFace, downloaded by "
                      f"models/download-vad-model.sh)")
            else:
                print("\nVAD model missing: download silero-v5.1.2 via "
                      "models/download-vad-model.sh (ggml-org/whisper-vad, ~865 KB, MIT)")
            print("\nspeech controls under the candidate knob")
            cw = max(len(p[0]) for p in probes) + 1
            for name, kind, path, note in speech:
                for label, extra in [probes[0], probes[-1]] if vad_model else [probes[0]]:
                    text, err = cli_transcribe(cli, model, path, extra)
                    shown = quoted(text) if err == "ok" else f"ERROR {err}"
                    print(f"{name.ljust(w)} | {label.ljust(cw)} | {shown}")

        print()
        if failed:
            print("FAIL: non-speech input(s) produced a transcript: "
                  + ", ".join(r["name"] for r in failed))
            return 1
        print("PASS: every non-speech input decoded to an empty transcript")
        return 0
    finally:
        if args.keep:
            print(f"\nkept scratch dir {workdir}")
        else:
            shutil.rmtree(workdir, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
