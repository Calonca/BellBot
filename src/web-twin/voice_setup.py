#!/usr/bin/env python3
"""Provision Parakeet for the dev server, so a fresh clone transcribes with no configuration.

    import voice_setup
    python, model_dir, error = voice_setup.ensure_parakeet(voice_setup.Progress())

  1. "stt": {"python", "model_dir"} in twin.local.json (or STT_PYTHON / STT_MODEL_DIR): used as they are.
  2. Otherwise a venv in <repo>/.build-voice/parakeet-venv with pinned sherpa-onnx and numpy wheels, and
     Parakeet TDT 0.6B Ultra int8 (sherpa-onnx export, pinned Hugging Face revision) in
     <repo>/.build-voice/models/. "provider": "webgpu" provisions the onnx-asr + WebGPU flavour instead.

Every download is checked against a pinned sha256 before it is used, and written to .part then
renamed. The first run is bounded (PARAKEET_TIMEOUT) and its progress is observable through the
Progress object passed in. Standard library only.

Prerequisite: python3 with venv and pip (ffmpeg only for recordings that are not already 16 kHz mono
WAV). Without them this returns a short reason instead of a traceback.
"""
import hashlib
import os
import shutil
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", ".."))
CACHE = os.path.join(REPO, ".build-voice")

_LOCK = threading.Lock()


class Progress:
    """What ensure_parakeet() is doing right now: phase, percent (where known), message."""

    def __init__(self):
        self.lock = threading.Lock()
        self.phase = "starting"
        self.percent = 0
        self.message = "preparing speech recognition"

    def update(self, phase=None, percent=None, message=None):
        with self.lock:
            if phase is not None:
                self.phase = phase
            if percent is not None:
                self.percent = max(0, min(100, int(percent)))
            if message is not None:
                self.message = message
        return self

    def snapshot(self):
        with self.lock:
            return {"phase": self.phase, "percent": self.percent, "message": self.message}


class _SetupError(Exception):
    """A short, human reason for the status JSON and the server's log."""


def _rel(path):
    try:
        return os.path.relpath(path, REPO)
    except ValueError:
        return path


def _sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def _matches(path, expected):
    try:
        return os.path.isfile(path) and _sha256(path) == expected
    except OSError:
        return False


def _remaining(deadline):
    left = deadline - time.monotonic()
    if left <= 0:
        raise _SetupError("speech recognition setup ran out of time")
    return left


def _download(url, dest, expected, progress, label, span, deadline):
    """Fetch url into dest, .part then rename, refusing anything whose sha256 is not the pinned one."""
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    part = dest + ".part"
    low, high = span
    progress.update(phase="download", percent=low, message="downloading " + label)
    request = urllib.request.Request(url, headers={"User-Agent": "BellBot-dev-server"})
    try:
        with urllib.request.urlopen(request, timeout=120) as response, open(part, "wb") as out:
            total = int(response.headers.get("Content-Length") or 0)
            done = 0
            while True:
                _remaining(deadline)
                block = response.read(1 << 20)
                if not block:
                    break
                out.write(block)
                done += len(block)
                if total:
                    percent = low + (high - low) * min(1.0, done / total)
                    progress.update(percent=percent,
                                    message="downloading %s (%d%%)" % (label, round(done * 100 / total)))
    except _SetupError:
        _unlink(part)
        raise
    except urllib.error.HTTPError as e:
        _unlink(part)
        raise _SetupError("the download of %s failed (HTTP %d)" % (label, e.code)) from None
    except urllib.error.URLError as e:
        _unlink(part)
        raise _SetupError("could not download %s (%s)" % (label, e.reason)) from None
    except OSError as e:
        _unlink(part)
        raise _SetupError("could not write %s (%s)" % (_rel(dest), e.strerror or e)) from None
    if not _matches(part, expected):
        _unlink(part)
        raise _SetupError("the download of %s did not match its pinned sha256" % label)
    os.replace(part, dest)
    progress.update(percent=high)


def _unlink(path):
    try:
        os.unlink(path)
    except OSError:
        pass


# ------------------------------------------------------------------------------------------ Parakeet
#
# The only engine. Two pinned flavours, each with its own venv under .build-voice/ and its model
# under .build-voice/models/ (both git-ignored):
#   cpu    (default): Parakeet TDT 0.6B Ultra int8, the sherpa-onnx export of moondream/parakeet-ultra
#                     (CC-BY-4.0; a post-training of NVIDIA parakeet-tdt-0.6b-v3, CC-BY-4.0). ~670 MB.
#   webgpu (opt-in, "stt": {"provider": "webgpu"}): Parakeet TDT 0.6B v3 in onnx-asr's layout, fp16
#                     encoder on ONNX Runtime's WebGPU provider, int8 decoder on the CPU. ~1.3 GB. int8
#                     encoders have no WebGPU kernels, and Ultra is only exported in sherpa-onnx's layout,
#                     which onnx-asr does not read, so this one is v3.
# Wheels are pinned by version (pip --only-binary, no source builds); every model file by sha256.

PARAKEET_TIMEOUT = 3600  # one first run: a pip install plus 0.7 GB (cpu) or 1.3 GB (webgpu)
HF = "https://huggingface.co/%s/resolve/%s/%s"

PARAKEET_MODELS = {
    "cpu": {
        "name": "sherpa-onnx-nemo-parakeet-tdt-0.6b-ultra-int8",
        "label": "Parakeet Ultra",
        "repo": "csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-ultra-int8",
        "revision": "402e1190ce85b9793118ee223db21fb0d12f52db",
        "files": [
            ("encoder.int8.onnx", 652282345, "b43072e1b721f18a3df03fcfeb763ff7c4debdf29843598a3aba2f703e2780a3"),
            ("decoder.int8.onnx", 11845274, "1fab98fe6c12aded87d2da66272cc9e148d0a0044ce3850a12fe56302ec4a922"),
            ("joiner.int8.onnx", 6355277, "8a71aaccfdba3d451775507a889afd2257d2e754463fd81095a8c8f290f924c2"),
            ("tokens.txt", 93939, "d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d"),
        ],
        "venv": "parakeet-venv",
        "packages": ["sherpa-onnx==2.0.3", "sherpa-onnx-core==2.0.3", "numpy==2.5.5"],
        "probe": "import sherpa_onnx, numpy",
    },
    "webgpu": {
        # visuall's fp16 export of NVIDIA v3 (CC-BY-4.0) for the encoder on the GPU, istupakov's int8
        # decoder_joint (CC-BY-4.0) on the CPU: the 20-40 one-token decoder steps cost more as GPU
        # dispatches than they do on the CPU. The fp16 decoder_joint is only there because onnx-asr
        # needs it to load; the worker replaces it.
        "name": "parakeet-tdt-0.6b-v3-onnx-fp16",
        "label": "Parakeet v3 (fp16)",
        "repo": "visuall/parakeet-tdt-0.6b-v3-onnx-fp16",
        "revision": "125d44237abd9a53d291a3104a563fc0ba104ecb",
        "files": [
            ("encoder-model.fp16.onnx", 1238960245, "d7d3fcfee48f83e2c3a7940a08f4093dcb671a37b029cbcecd3c97cb8b20eb33"),
            ("decoder_joint-model.fp16.onnx", 36266140, "b33a73b7c1d71b9d5a0911f5cb478be3dcbf79f53355c531ab1cd1dcd68ad8ef"),
            ("nemo128.onnx", 139764, "a9fde1486ebfcc08f328d75ad4610c67835fea58c73ba57e3209a6f6cf019e9f"),
            ("vocab.txt", 93939, "d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d"),
            ("decoder_joint-model.int8.onnx", 18202004, "eea7483ee3d1a30375daedc8ed83e3960c91b098812127a0d99d1c8977667a70",
             "istupakov/parakeet-tdt-0.6b-v3-onnx", "8f23f0c03c8761650bdb5b40aaf3e40d2c15f1ce"),
            ("config.json", 97, "666903c76b9798caf2c210afd4f6cd60b08a8dbf9800ec8d7a3bc0d2148ac466",
             "istupakov/parakeet-tdt-0.6b-v3-onnx", "8f23f0c03c8761650bdb5b40aaf3e40d2c15f1ce"),
        ],
        "venv": "parakeet-webgpu-venv",
        "packages": ["onnxruntime==1.32.0", "onnxruntime-ep-webgpu==0.6.0", "onnx-asr==0.12.0", "numpy==2.5.5"],
        "probe": "import onnxruntime, onnxruntime_ep_webgpu, onnx_asr, numpy",
    },
}
PIP_LOG = os.path.join(CACHE, "parakeet-pip.log")


def parakeet_flavour(cfg):
    return "webgpu" if ((cfg or {}).get("stt") or {}).get("provider") == "webgpu" else "cpu"


def parakeet_paths(flavour="cpu"):
    """Where the provisioned venv's python and the model folder live (whether or not they exist yet)."""
    spec = PARAKEET_MODELS[flavour]
    return (os.path.join(CACHE, spec["venv"], "bin", "python"),
            os.path.join(CACHE, "models", spec["name"]))


def _stamp(spec):
    return "".join("%s %d %s\n" % f[:3] for f in spec["files"])


def _model_ready(spec, folder):
    """A verified download leaves a .verified stamp; sizes are rechecked, not 0.7-1.3 GB of sha256."""
    try:
        with open(os.path.join(folder, ".verified")) as f:
            if f.read() != _stamp(spec):
                return False
        return all(os.path.getsize(os.path.join(folder, f[0])) == f[1] for f in spec["files"])
    except OSError:
        return False


def _venv_ready(spec, python):
    try:
        with open(os.path.join(os.path.dirname(os.path.dirname(python)), ".bellbot-packages")) as f:
            if f.read() != " ".join(spec["packages"]):
                return False
        return subprocess.run([python, "-I", "-c", spec["probe"]], stdin=subprocess.DEVNULL,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=120).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def _make_venv(spec, python, progress, deadline):
    """A fresh venv with the pinned wheels; pip's output goes to .build-voice/parakeet-pip.log."""
    venv = os.path.dirname(os.path.dirname(python))
    progress.update(phase="venv", percent=3, message="installing %s" % spec["packages"][0])
    shutil.rmtree(venv, ignore_errors=True)
    os.makedirs(CACHE, exist_ok=True)
    pip = [python, "-m", "pip", "install", "--disable-pip-version-check", "--no-input",
           "--only-binary=:all:"] + spec["packages"]
    with open(PIP_LOG, "wb") as log:
        for command in ([sys.executable, "-m", "venv", venv], pip):
            log.write(("$ " + " ".join(command) + "\n").encode())
            log.flush()
            try:
                subprocess.run(command, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                               timeout=_remaining(deadline), check=True)
            except subprocess.TimeoutExpired:
                shutil.rmtree(venv, ignore_errors=True)
                raise _SetupError("installing the Parakeet runtime took too long, see %s" % _rel(PIP_LOG)) from None
            except (OSError, subprocess.CalledProcessError):
                shutil.rmtree(venv, ignore_errors=True)
                raise _SetupError("could not install the Parakeet runtime, see %s" % _rel(PIP_LOG)) from None
    with open(os.path.join(venv, ".bellbot-packages"), "w") as f:
        f.write(" ".join(spec["packages"]))
    if not _venv_ready(spec, python):
        shutil.rmtree(venv, ignore_errors=True)
        raise _SetupError("the Parakeet runtime installed but does not import, see %s" % _rel(PIP_LOG))
    progress.update(percent=15)


def _fetch_model(spec, folder, progress, deadline):
    _unlink(os.path.join(folder, ".verified"))
    total = sum(f[1] for f in spec["files"])
    done = 0
    for name, size, sha, *source in spec["files"]:
        repo, revision = source or (spec["repo"], spec["revision"])
        dest = os.path.join(folder, name)
        span = (15 + 83 * done / total, 15 + 83 * (done + size) / total)
        if not (os.path.isfile(dest) and os.path.getsize(dest) == size and _matches(dest, sha)):
            _download(HF % (repo, revision, name), dest, sha, progress,
                      "%s %s" % (spec["label"], name), span, deadline)
        done += size
    with open(os.path.join(folder, ".verified"), "w") as f:
        f.write(_stamp(spec))


def ensure_parakeet(progress=None, cfg=None):
    """Return (python, model_dir, error) for Parakeet; error is None on success, a short sentence otherwise.

    "stt": {"python": ..., "model_dir": ...} (twin.local.json, or STT_PYTHON / STT_MODEL_DIR) is used as
    it is, never downloaded over. Whatever is not set is provisioned under .build-voice/: a venv with the
    pinned wheels, and the pinned model checked against its sha256. Safe to call from a thread.
    """
    progress = progress or Progress()
    with _LOCK:
        stt = (cfg or {}).get("stt") or {}
        flavour = parakeet_flavour(cfg)
        spec = PARAKEET_MODELS[flavour]
        default_python, default_dir = parakeet_paths(flavour)
        python = os.path.expanduser(str(stt.get("python") or "")) or default_python
        model_dir = os.path.expanduser(str(stt.get("model_dir") or "")) or default_dir
        marker = "tokens.txt" if flavour == "cpu" else "config.json"
        if stt.get("python") and not os.path.exists(python):
            return None, None, "stt.python points to %s, which does not exist" % python
        if stt.get("model_dir") and not os.path.isfile(os.path.join(model_dir, marker)):
            return None, None, "stt.model_dir %s has no %s" % (model_dir, marker)

        deadline = time.monotonic() + PARAKEET_TIMEOUT
        try:
            if python == default_python and not _venv_ready(spec, python):
                _make_venv(spec, python, progress, deadline)
            if model_dir == default_dir and not _model_ready(spec, model_dir):
                os.makedirs(model_dir, exist_ok=True)
                _fetch_model(spec, model_dir, progress, deadline)
        except _SetupError as e:
            progress.update(phase="failed", message=str(e))
            return None, None, str(e)
        except Exception as e:  # never a traceback in /api/dev/status
            reason = "Parakeet setup failed (%s)" % e
            progress.update(phase="failed", message=reason)
            return None, None, reason
        progress.update(phase="load", percent=99, message="loading %s" % spec["label"])
        return python, model_dir, None


if __name__ == "__main__":  # python3 src/web-twin/voice_setup.py: provision, and say where things landed
    status = Progress()
    found, model_file, failure = ensure_parakeet(status)
    print(status.snapshot()["message"])
    print("python: %s" % (found or "-"))
    print("model:  %s" % (model_file or "-"))
    if failure:
        raise SystemExit("speech recognition setup failed: " + failure)
