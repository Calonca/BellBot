#!/usr/bin/env python3
"""Provision the dev machine's speech and live model, so a fresh clone transcribes, speaks and answers
with no configuration.

    import voice_setup
    python, model_dir, error = voice_setup.ensure_parakeet(voice_setup.Progress())
    python, model, voices, error = voice_setup.ensure_kokoro(voice_setup.Progress())
    server, model, error = voice_setup.ensure_llm(voice_setup.Progress())

Parakeet (speech recognition, the only engine):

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
import glob
import hashlib
import os
import platform
import shutil
import subprocess
import sys
import tarfile
import threading
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", ".."))
CACHE = os.path.join(REPO, ".build-voice")
MODELS = os.path.join(REPO, "Models")  # the Kokoro weights and the live model, beside the app's own
TIMEOUT = 3600  # the default bound of one first run, for _remaining() callers that name none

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


def _remaining(deadline, timeout=TIMEOUT, what="speech recognition setup"):
    left = deadline - time.monotonic()
    if left <= 0:
        raise _SetupError("%s took longer than %d s" % (what, timeout))
    return left


def _download(url, dest, expected, progress, label, span, deadline, what="speech recognition setup"):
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
                _remaining(deadline, TIMEOUT, what)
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

# The English model, resident beside the multilingual one on the cpu flavour: NVIDIA Parakeet TDT 110M
# (CC-BY-4.0), sherpa-onnx's int8 export (k2-fsa release asset; Hugging Face has no copy of the files).
# An English turn decodes in ~60-500 ms instead of the 0.6B model's 0.2-1.2 s; the worker hands the turn
# to the multilingual model when the guest's language is not English or the English model is unsure.
# The archive is pinned by sha256, and each extracted file by size and sha256.
PARAKEET_EN = {
    "name": "sherpa-onnx-nemo-parakeet_tdt_transducer_110m-en-36000-int8",
    "label": "Parakeet 110M English",
    "url": "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/"
           "sherpa-onnx-nemo-parakeet_tdt_transducer_110m-en-36000-int8.tar.bz2",
    "archive": (108035095, "f628312e9fdf8686374cb01a69425c41732529d540860311f16f37cbc32cfe9b"),
    "files": [
        ("encoder.int8.onnx", 131113202, "0f35509ddeb9b39002fb077d979a9fe74f06eb0bc4dd5c34f512f82e5111d657"),
        ("decoder.int8.onnx", 3955863, "f7c331c5504c2e593c76ed22b728e3f554af6c4a383dde862e719ced08b1da19"),
        ("joiner.int8.onnx", 1411403, "bf7dff69e9f2cdbe9943d70da358f38b361c115ba0105bae7e908e0d6ec782f6"),
        ("tokens.txt", 9953, "450e56bd2f036fe5b6aa821865838cc5aa9d8b0106134ce9a9ba0664abe6cd10"),
    ],
}


def parakeet_en_dir():
    return os.path.join(CACHE, "models", PARAKEET_EN["name"])


def ensure_parakeet_en(progress=None, cfg=None):
    """Return (english_model_dir, error). "stt": {"english_dir": ...} is used as it is; "english_dir": ""
    turns the English model off. Otherwise the pinned archive is fetched once and its files verified."""
    progress = progress or Progress()
    stt = (cfg or {}).get("stt") or {}
    if "english_dir" in stt:
        folder = os.path.expanduser(str(stt["english_dir"] or ""))
        if not folder:
            return None, None
        return (folder, None) if os.path.isfile(os.path.join(folder, "tokens.txt")) else \
            (None, "stt.english_dir %s has no tokens.txt" % folder)
    spec, folder = PARAKEET_EN, parakeet_en_dir()
    with _LOCK:
        if _model_ready(spec, folder):
            return folder, None
        deadline = time.monotonic() + PARAKEET_TIMEOUT
        try:
            os.makedirs(folder, exist_ok=True)
            _unlink(os.path.join(folder, ".verified"))
            if not all(os.path.isfile(os.path.join(folder, n)) and os.path.getsize(os.path.join(folder, n)) == s
                       and _matches(os.path.join(folder, n), h) for n, s, h in spec["files"]):
                tarball = os.path.join(CACHE, spec["name"] + ".tar.bz2")
                if not _matches(tarball, spec["archive"][1]):
                    _download(spec["url"], tarball, spec["archive"][1], progress, spec["label"], (15, 98), deadline)
                progress.update(message="unpacking " + spec["label"])
                wanted = {n for n, _, _ in spec["files"]}
                with tarfile.open(tarball, "r:bz2") as archive:
                    for m in archive.getmembers():
                        base = os.path.basename(m.name)
                        if m.isfile() and base in wanted:
                            with archive.extractfile(m) as src, open(os.path.join(folder, base + ".part"), "wb") as dst:
                                shutil.copyfileobj(src, dst)
                            os.replace(os.path.join(folder, base + ".part"), os.path.join(folder, base))
                for n, s, h in spec["files"]:
                    p = os.path.join(folder, n)
                    if not (os.path.isfile(p) and os.path.getsize(p) == s and _matches(p, h)):
                        raise _SetupError("%s in %s does not match its pinned sha256" % (n, spec["name"]))
                _unlink(tarball)
            with open(os.path.join(folder, ".verified"), "w") as f:
                f.write(_stamp(spec))
            return folder, None
        except _SetupError as e:
            return None, str(e)
        except Exception as e:
            return None, "English model setup failed (%s)" % e


# Swiss German: Thuul/swiss-parakeet-ultra (CC-BY-4.0, like the Parakeet Ultra and v3 it is fine-tuned from),
# the sherpa-onnx int8 export, a drop-in for the Ultra folder. Swiss German speech in, Standard German text out;
# also trained on de/en/fr/it. Resident beside the 0.6B on the cpu flavour; the twin sends it a turn when the
# guest's language is German or the 0.6B wrote German or Dutch (Parakeet v3 has no Swiss German: a Basel guest
# came back as "Oké, dat is niet slecht"). 6.3 vs 3.7 errors per 13 ASGDTS clips' words, see the twin README.
PARAKEET_SWISS = {
    "name": "swiss-parakeet-ultra-int8",
    "label": "Swiss Parakeet Ultra",
    "repo": "Thuul/swiss-parakeet-ultra",
    "revision": "ed269f70b86bf2f438549f2217917123b00ad08f",
    "subdir": "sherpa-onnx/",
    "files": [
        ("encoder.int8.onnx", 614377537, "10d59e43fffd6c22cd77bae77d08f64df235a8269301ff746b4b0d1acf1ffece"),
        ("decoder.int8.onnx", 11895671, "2ad805fdc676b1a4c4044d204163284f475c2f207db3e55fa53e62cd0ecd6e9c"),
        ("joiner.int8.onnx", 6402320, "b7653179085a528aac6919cf680936b9154b3bdef0f0df92bf179a50b94e2527"),
        ("tokens.txt", 93939, "d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d"),
    ],
}


def parakeet_swiss_dir():
    return os.path.join(CACHE, "models", PARAKEET_SWISS["name"])


def ensure_parakeet_swiss(progress=None, cfg=None):
    """Return (swiss_model_dir, error). "stt": {"swiss_dir": ...} is used as it is; "swiss_dir": "" turns the
    Swiss German model off. Otherwise the pinned files are fetched once and checked against their sha256."""
    progress = progress or Progress()
    stt = (cfg or {}).get("stt") or {}
    if "swiss_dir" in stt:
        folder = os.path.expanduser(str(stt["swiss_dir"] or ""))
        if not folder:
            return None, None
        return (folder, None) if os.path.isfile(os.path.join(folder, "tokens.txt")) else \
            (None, "stt.swiss_dir %s has no tokens.txt" % folder)
    spec, folder = PARAKEET_SWISS, parakeet_swiss_dir()
    with _LOCK:
        if _model_ready(spec, folder):
            return folder, None
        try:
            os.makedirs(folder, exist_ok=True)
            _fetch_model(spec, folder, progress, time.monotonic() + PARAKEET_TIMEOUT)
            return folder, None
        except _SetupError as e:
            return None, str(e)
        except Exception as e:
            return None, "Swiss German model setup failed (%s)" % e


# Spoken language ID: Whisper's language detection, restricted to the hotel's en/it/fr/de (lid_worker.py), so the
# language is heard from the voice instead of read from a transcript that is already wrong (#196: Italian came
# back from Parakeet as French words, and the French session hint kept it French). OpenAI Whisper (MIT), the
# sherpa-onnx int8 export; only the encoder and one decoder step run. tiny is the default (latency); "lid_size":
# "base" (STT_LID_SIZE=base) is 3 points more accurate (see the lang-eval note). Fetched into .build-voice/models/, pinned by revision and sha256.
WHISPER_LID = {
    "tiny": {
        "name": "whisper-lid-tiny-int8", "label": "Whisper tiny language ID",
        "repo": "csukuangfj/sherpa-onnx-whisper-tiny", "revision": "65176e2deb88badc814a94058666cadccc29b61c",
        "subdir": "",
        "files": [
            ("tiny-encoder.int8.onnx", 12937772, "d24fb083ae3b1041fc24e97971d60e280c9342201fbb67b0ab428a8b4a51a434"),
            ("tiny-decoder.int8.onnx", 89855401, "d2fece8dd42771f1df975c6c0445770d0c292bf7547c2cae04a6c0cc57540925"),
        ],
    },
    "base": {
        "name": "whisper-lid-base-int8", "label": "Whisper base language ID",
        "repo": "csukuangfj/sherpa-onnx-whisper-base", "revision": "bb53ee204431c90d314c1cc08d28d23e5b7927cc",
        "subdir": "",
        "files": [
            ("base-encoder.int8.onnx", 29120534, "0b8fb1304b6109976038efff5ace81720e00386f3ff6b54ee8c75291ca0a1e11"),
            ("base-decoder.int8.onnx", 130672026, "9759d217388a01b3a4c7c15533201067b48ae819c4daafc8624e64b9409dc02d"),
        ],
    },
}


def whisper_lid_dir(size="base"):
    return os.path.join(CACHE, "models", WHISPER_LID[size]["name"])


def ensure_whisper_lid(progress=None, cfg=None):
    """Return (lid_model_dir, error). "stt": {"lid_dir": ...} is used as it is ("" turns language ID off, and the
    words decide as before); "lid_size": "tiny" picks the small model. Otherwise the pinned files are fetched once."""
    progress = progress or Progress()
    stt = (cfg or {}).get("stt") or {}
    if "lid_dir" in stt:
        folder = os.path.expanduser(str(stt["lid_dir"] or ""))
        if folder in ("", "off"):
            return None, None
        return (folder, None) if glob.glob(os.path.join(folder, "*encoder*.onnx")) else \
            (None, "stt.lid_dir %s has no encoder" % folder)
    size = stt.get("lid_size") or "tiny"  # base is surer on short turns but cost ~+430 ms p50 on this loaded host
    spec, folder = WHISPER_LID[size], whisper_lid_dir(size)
    with _LOCK:
        if _model_ready(spec, folder):
            return folder, None
        try:
            os.makedirs(folder, exist_ok=True)
            _fetch_model(spec, folder, progress, time.monotonic() + PARAKEET_TIMEOUT)
            return folder, None
        except _SetupError as e:
            return None, str(e)
        except Exception as e:
            return None, "language ID model setup failed (%s)" % e


# The German voice: Piper de_DE-thorsten-medium (Piper 1.5; CC0 data, CC0 base model), run by piper_worker.py
# in the Kokoro venv. Provisioned here so German replies are spoken with no manual step: the live test of
# 2026-12-05 had no Models/piper/ on the dev host, so every German reply was silent ("Voice is off") or read by
# the English Kokoro voice.
PIPER_DE = {
    "name": "piper",
    "label": "German voice",
    "repo": "rhasspy/piper-voices",
    "revision": "0e65c26a78e9a841beb05f417d0240aca74d38cb",
    "subdir": "de/de_DE/thorsten/medium/",
    "files": [
        ("de_DE-thorsten-medium.onnx", 63221984, "fd270eb3d1ebf91d763f8a0f949b1b1bebdfefaea18c3aaf8577dd34536e064f"),
        ("de_DE-thorsten-medium.onnx.json", 6455, "e5bb7410dcbbcc0be6f4544f6bc66612b315ab5cb3099ec44bb46d860bc7cca9"),
    ],
}


def piper_model_path():
    return os.path.join(CACHE, "models", PIPER_DE["name"], PIPER_DE["files"][0][0])


def ensure_piper(progress=None):
    """Return (model.onnx, error): the pinned German Piper voice in .build-voice/models/piper/."""
    progress = progress or Progress()
    folder = os.path.dirname(piper_model_path())
    with _LOCK:
        if _model_ready(PIPER_DE, folder):
            return piper_model_path(), None
        try:
            os.makedirs(folder, exist_ok=True)
            _fetch_model(PIPER_DE, folder, progress, time.monotonic() + TIMEOUT)
            return piper_model_path(), None
        except _SetupError as e:
            return None, str(e)
        except Exception as e:
            return None, "German voice setup failed (%s)" % e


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
            _download(HF % (repo, revision, spec.get("subdir", "") + name), dest, sha, progress,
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


# --------------------------------------------------------------------------------------- Kokoro
#
# The guest voice: Kokoro v1.0 int8 on the CPU through kokoro-onnx, the same model family the iPad app
# ships (Kokoro-82M, Apache-2.0; the espeak-ng data it phonemizes with is GPL-3.0). The two weights are
# the kokoro-onnx release assets its own README points at, which is what src/web-twin/kokoro_worker.py
# loads. They are NOT the bytes pinned for the iPad in Sources/Concierge/VoiceBench/VoiceModelFiles.swift:
# that export's voices.bin is 28,200,960 bytes with sha256 1c5a5b98…, this release's is 28,214,398 bytes
# with a different hash, so the sha256 below is of what this repo actually downloads.
KOKORO_ONNX = "0.4.7"
KOKORO_VENV = os.path.join(CACHE, "kokoro-venv")
KOKORO_MARKER = os.path.join(KOKORO_VENV, ".bellbot-kokoro-pins")
KOKORO_INSTALL_LOG = os.path.join(CACHE, "kokoro-install.log")
KOKORO_MODEL_NAME = "kokoro-v1.0.int8.onnx"
KOKORO_MODEL_URL = ("https://github.com/thewh1teagle/kokoro-onnx/releases/download/"
                    "model-files-v1.0/kokoro-v1.0.int8.onnx")
KOKORO_MODEL_SIZE = 92361271
KOKORO_MODEL_SHA256 = "6e742170d309016e5891a994e1ce1559c702a2ccd0075e67ef7157974f6406cb"
KOKORO_VOICES_NAME = "voices-v1.0.bin"
KOKORO_VOICES_URL = ("https://github.com/thewh1teagle/kokoro-onnx/releases/download/"
                     "model-files-v1.0/voices-v1.0.bin")
KOKORO_VOICES_SIZE = 28214398
KOKORO_VOICES_SHA256 = "bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d"
# kokoro-onnx 0.4.7 and its whole installed dependency set, pinned by version so pip's resolver has
# nothing to decide. 0.4.7 is the newest release whose requires_python admits this host's Python 3.14
# (0.4.8 and later cap at <3.14); onnxruntime 1.32.0 is the release with an aarch64 manylinux cp314
# wheel, and espeakng-loader 0.2.4 ships an aarch64 wheel too. Captured from the working environment
# with pip freeze, so it is the closure pip actually installed, not a guess.
KOKORO_PINS = (
    "kokoro-onnx==0.4.7",
    "onnxruntime==1.32.0",
    "numpy==2.5.5",
    "espeakng-loader==0.2.4",
    "phonemizer-fork==3.3.1",
    "colorlog==6.9.0",
    "attrs==26.1.0",
    "dlinfo==2.0.0",
    "joblib==1.6.0",
    "segments==2.4.0",
    "typing-extensions==4.16.0",
    "babel==2.19.0",
    "cloudpickle==3.1.3",
    "csvw==4.2.0",
    "flatbuffers==25.12.19",
    "isodate==0.7.2",
    "jsonschema==4.26.0",
    "jsonschema-specifications==2025.9.1",
    "language-tags==1.3.2",
    "packaging==26.4",
    "protobuf==7.36.2",
    "pyparsing==3.3.3",
    "python-dateutil==4.0.0",
    "rdflib==7.6.0",
    "referencing==0.37.0",
    "regex==2026.12.2",
    "rfc3986==1.5.0",
    "rpds-py==2026.9.1",
    "termcolor==3.3.0",
    "tzdata==2026.6",
    "uritemplate==4.2.0",
)
# venv creation, pip install and both downloads, all inside one deadline.
KOKORO_TIMEOUT = 900

_KOKORO_LOCK = threading.Lock()


def kokoro_python(venv=None):
    """The interpreter inside the provisioned venv (POSIX layout: this repo's hosts are macOS/Linux)."""
    return os.path.join(venv or KOKORO_VENV, "bin", "python")


def default_kokoro():
    """(python, model, voices) where provisioning puts them, whether or not they exist yet."""
    return (kokoro_python(), os.path.join(MODELS, KOKORO_MODEL_NAME),
            os.path.join(MODELS, KOKORO_VOICES_NAME))


def _pins_digest():
    return hashlib.sha256("\n".join(KOKORO_PINS).encode()).hexdigest()


def _sized(path, expected, size):
    """True when path is the pinned file: same length and same sha256 (no hashing when the length is wrong)."""
    try:
        return os.path.isfile(path) and os.path.getsize(path) == size and _sha256(path) == expected
    except OSError:
        return False


def _kokoro_venv_ready():
    """True when the venv below was installed from exactly the pins above: the marker is written last."""
    python = kokoro_python()
    try:
        with open(KOKORO_MARKER) as f:
            recorded = f.read().strip()
    except OSError:
        return False
    return recorded == _pins_digest() and os.path.isfile(python) and os.access(python, os.X_OK)


def _provision_venv(progress, deadline):
    """Create the venv if it is missing, install the pinned set, then prove the worker's import works."""
    python = kokoro_python()
    if not os.path.isfile(python):
        host = sys.executable or shutil.which("python3")
        if not host:
            raise _SetupError("python3 is not installed")
        progress.update(phase="venv", percent=6, message="creating the Kokoro environment")
        os.makedirs(CACHE, exist_ok=True)
        try:
            subprocess.run([host, "-m", "venv", KOKORO_VENV], stdin=subprocess.DEVNULL,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                           timeout=_remaining(deadline, KOKORO_TIMEOUT, "the hotel voice setup"), check=True)
        except _SetupError:
            raise
        except subprocess.TimeoutExpired:
            raise _SetupError("creating the Kokoro environment took longer than %d s" % KOKORO_TIMEOUT) from None
        except (subprocess.CalledProcessError, OSError):
            raise _SetupError("python3 -m venv failed; is the venv module installed?") from None
        if not os.path.isfile(python):
            raise _SetupError("the Kokoro environment has no %s" % _rel(python))
    progress.update(phase="install", percent=12, message="installing kokoro-onnx " + KOKORO_ONNX)
    os.makedirs(CACHE, exist_ok=True)
    command = [python, "-m", "pip", "install", "--disable-pip-version-check", "--no-input",
               "--no-cache-dir"] + list(KOKORO_PINS)
    with open(KOKORO_INSTALL_LOG, "wb") as log:
        log.write(("$ " + " ".join(command) + "\n").encode())
        log.flush()
        try:
            subprocess.run(command, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                           timeout=_remaining(deadline, KOKORO_TIMEOUT, "the hotel voice setup"), check=True)
        except _SetupError:
            raise
        except subprocess.TimeoutExpired:
            raise _SetupError("installing the Kokoro environment took longer than %d s, see %s"
                              % (KOKORO_TIMEOUT, _rel(KOKORO_INSTALL_LOG))) from None
        except subprocess.CalledProcessError:
            raise _SetupError("pip could not install the Kokoro environment, see %s" % _rel(KOKORO_INSTALL_LOG)) from None
        except OSError as e:
            raise _SetupError("could not run %s (%s)" % (_rel(python), e.strerror or e)) from None
    progress.update(phase="install", percent=26, message="checking the Kokoro environment")
    try:
        probe = subprocess.run([python, "-c", "import kokoro_onnx, onnxruntime; print('ok')"],
                               stdin=subprocess.DEVNULL, capture_output=True,
                               timeout=_remaining(deadline, KOKORO_TIMEOUT, "the hotel voice setup"))
    except _SetupError:
        raise
    except subprocess.TimeoutExpired:
        raise _SetupError("checking the Kokoro environment took longer than %d s" % KOKORO_TIMEOUT) from None
    except OSError as e:
        raise _SetupError("could not run %s (%s)" % (_rel(python), e.strerror or e)) from None
    if probe.returncode != 0:
        with open(KOKORO_INSTALL_LOG, "ab") as log:
            log.write(b"\n$ import kokoro_onnx, onnxruntime\n" + (probe.stderr or b"")[-2000:] + b"\n")
        raise _SetupError("the Kokoro environment does not import onnxruntime, see %s"
                          % _rel(KOKORO_INSTALL_LOG))
    with open(KOKORO_MARKER, "w") as f:  # written last: its digest is what makes the fast path safe
        f.write(_pins_digest() + "\n")
    return python


def ensure_kokoro(progress=None, cfg=None):
    """Return (python, model, voices, error). error is None on success, a short sentence otherwise.

    Precedence, the same shape as ensure_parakeet():
      1. KOKORO_PYTHON, KOKORO_MODEL and KOKORO_VOICES when set (environment, or twin.local.json,
         which src/web-twin/server.py's load_config merges into cfg): used as they are, nothing is
         downloaded. All three or none.
      2. An already provisioned cache: the venv under .build-voice/, the weights in Models/. Both
         git-ignored.
      3. Otherwise it builds the venv, installs the pinned set, and downloads the two weights.

    Safe to call repeatedly and from a thread: the work happens once, under a lock, and every step
    either finds what is already there or leaves it in place.
    """
    progress = progress or Progress()
    with _KOKORO_LOCK:
        settings = cfg or {}
        chosen = [(label, (settings.get(label) or os.environ.get(label) or "").strip())
                  for label in ("KOKORO_PYTHON", "KOKORO_MODEL", "KOKORO_VOICES")]
        if any(path for _, path in chosen):
            # (a) an explicit choice: use it as it is, never download over it.
            if not all(path for _, path in chosen):
                return None, None, None, "set all of KOKORO_PYTHON, KOKORO_MODEL and KOKORO_VOICES, or none"
            paths = [os.path.expanduser(path) for _, path in chosen]
            for (label, _), path in zip(chosen, paths):
                if not os.path.isfile(path):
                    return None, None, None, "%s points to %s, which does not exist" % (label, path)
            progress.update(phase="configured", percent=100,
                            message="configured by KOKORO_PYTHON/KOKORO_MODEL/KOKORO_VOICES")
            return paths[0], paths[1], paths[2], None

        # (b) an already provisioned cache.
        python, model, voices = default_kokoro()
        if (_kokoro_venv_ready() and _sized(model, KOKORO_MODEL_SHA256, KOKORO_MODEL_SIZE)
                and _sized(voices, KOKORO_VOICES_SHA256, KOKORO_VOICES_SIZE)):
            progress.update(phase="cached", percent=100, message="found in %s" % _rel(CACHE))
            return python, model, voices, None

        # (c) provision what is missing, within one deadline for the whole first run.
        deadline = time.monotonic() + KOKORO_TIMEOUT
        progress.update(phase="start", percent=3, message="preparing the hotel voice")
        try:
            os.makedirs(CACHE, exist_ok=True)
            os.makedirs(MODELS, exist_ok=True)
            if not _kokoro_venv_ready():
                _provision_venv(progress, deadline)
            if _sized(model, KOKORO_MODEL_SHA256, KOKORO_MODEL_SIZE):
                progress.update(percent=82, message="found " + KOKORO_MODEL_NAME)
            else:
                _download(KOKORO_MODEL_URL, model, KOKORO_MODEL_SHA256, progress,
                          KOKORO_MODEL_NAME, (30, 82), deadline, "the hotel voice setup")
                if not _sized(model, KOKORO_MODEL_SHA256, KOKORO_MODEL_SIZE):
                    raise _SetupError("%s is not the pinned file" % KOKORO_MODEL_NAME)
            if _sized(voices, KOKORO_VOICES_SHA256, KOKORO_VOICES_SIZE):
                progress.update(percent=98)
            else:
                _download(KOKORO_VOICES_URL, voices, KOKORO_VOICES_SHA256, progress,
                          KOKORO_VOICES_NAME, (82, 98), deadline, "the hotel voice setup")
                if not _sized(voices, KOKORO_VOICES_SHA256, KOKORO_VOICES_SIZE):
                    raise _SetupError("%s is not the pinned file" % KOKORO_VOICES_NAME)
        except _SetupError as e:
            progress.update(phase="failed", message=str(e))
            return None, None, None, str(e)
        except Exception as e:  # never a traceback in /api/dev/status
            reason = "hotel voice setup failed (%s)" % e
            progress.update(phase="failed", message=reason)
            return None, None, None, reason
        progress.update(phase="ready", percent=100, message="ready")
        return python, model, voices, None


# -------------------------------------------------------------------------------------- live LLM
#
# The live concierge model: Apertus Mini 1.5B Instruct, the same Q4_K_M GGUF the iPad app ships,
# on llama.cpp's llama-server. It is OpenAI-compatible and streams natively, on 127.0.0.1:8799.
# This is what answers the demo when no API key and no explicit LLM_BASE_URL are configured;
# Keera stays the path for the 70B, and an explicit LLM_BASE_URL still wins (src/server/src/config.ts).
#
# Pinned exactly like the rest of this file, and like scripts/prepare-model.sh: the iPad's own GGUF
# (same URL, same sha256), and llama.cpp b12977, the tag scripts/prepare-runtime.sh pins for the
# XCFramework and the build that runs Apertus correctly (b9518 silently emitted empty output).
LLAMA_VERSION = "b12977"
LLAMA_RELEASE = "https://github.com/ggml-org/llama.cpp/releases/download/" + LLAMA_VERSION + "/"
LLAMA_DIR = os.path.join(CACHE, "llama-" + LLAMA_VERSION)
LLAMA_SERVER = "llama-server.exe" if os.name == "nt" else "llama-server"
LLAMA_BUILD_LOG = os.path.join(CACHE, "llama-build.log")
# Prebuilt server binaries: (asset, sha256, bytes). The digest is the release asset's own digest.
LLAMA_ASSETS = {
    ("linux", "x86_64"): ("llama-%s-bin-ubuntu-x64.tar.gz" % LLAMA_VERSION,
                          "59087e9af2e630a53bc41949c297b69a34d8c2b5aa6b60e1aa1fe11804d0a76b", 23770604),
    ("linux", "aarch64"): ("llama-%s-bin-ubuntu-arm64.tar.gz" % LLAMA_VERSION,
                           "529eec8ca95e3efda5bfe0adc5d9b14ea034dfeb43d6916028f75e74aa071b8d", 19314037),
    ("darwin", "arm64"): ("llama-%s-bin-macos-arm64.tar.gz" % LLAMA_VERSION,
                          "3eca6041c3a4e1a42c56136c34b88c55f5dc52028b8947f3e688548de1d7b1c9", 17066377),
    ("darwin", "x86_64"): ("llama-%s-bin-macos-x64.tar.gz" % LLAMA_VERSION,
                           "3c8fd1a9910907f13bb47481499222bad2ad47d23772347cb1c16663ace83a0f", 12780508),
}
# Where no prebuilt asset exists, the same tag builds from source with cmake.
LLAMA_SOURCE_URL = "https://codeload.github.com/ggml-org/llama.cpp/tar.gz/refs/tags/" + LLAMA_VERSION
LLAMA_SOURCE_SHA256 = "1c4ba891dd2411e1f09cf1b3c914439a272a0aaffd13f7314a1e1aea1b1e2f8d"
LLM_MODEL_NAME = "ApertusMini.gguf"
LLM_MODEL_SIZE = 980773984
LLM_MODEL_URL = ("https://huggingface.co/mradermacher/Apertus-v1.1-1.5B-Instruct-GGUF/resolve/"
                 "cec44a8c27def2fad9785a3c6a8209f8d6fbda30/Apertus-v1.1-1.5B-Instruct.Q4_K_M.gguf")
LLM_MODEL_SHA256 = "45adddbb065e6c6dd6f8e9153ba3b0fa3a376699117b60e064a08cfb8bd940de"
LLM_ALIAS = "apertus-mini-1.5b"
LLM_PORT = 8799
# llama.cpp binary, the model, and the start of the server, all inside one deadline.
LLM_TIMEOUT = 1800

_LLM_LOCK = threading.Lock()


def llm_base_url(port=None):
    """The OpenAI-compatible endpoint the live model is served on, with or without it running."""
    return "http://127.0.0.1:%d/v1" % (port or int(os.environ.get("BELLBOT_LLM_PORT") or LLM_PORT))


def _llama_platform():
    machine = platform.machine().lower()
    machine = {"amd64": "x86_64", "x64": "x86_64", "aarch64": "aarch64", "arm64": "arm64"}.get(machine, machine)
    system = "linux" if sys.platform.startswith("linux") else "darwin" if sys.platform == "darwin" else sys.platform
    return system, machine


def _find_llama_server(root):
    """llama-server under root, at the archive root or one directory down."""
    for name in (LLAMA_SERVER, "llama-server"):
        direct = os.path.join(root, name)
        if os.path.isfile(direct) and os.access(direct, os.X_OK):
            return direct
    for dirpath, _dirs, files in os.walk(root):
        for name in (LLAMA_SERVER, "llama-server"):
            if name in files:
                path = os.path.join(dirpath, name)
                if os.access(path, os.X_OK):
                    return path
    return None


def default_llm():
    """(server, model, base_url) where provisioning puts them, whether or not they exist yet."""
    return (_find_llama_server(LLAMA_DIR) or os.path.join(LLAMA_DIR, LLAMA_SERVER),
            os.path.join(MODELS, LLM_MODEL_NAME), llm_base_url())


def _llama_members(archive):
    """Release archives carry the libggml*.so symlinks llama-server loads from beside itself."""
    for member in archive.getmembers():
        name = member.name
        if name.startswith("/") or ".." in name.split("/") or not (
                member.isfile() or member.isdir() or member.issym() or member.islnk()):
            raise _SetupError("the llama.cpp archive contains an unexpected path")
        if member.issym() or member.islnk():
            target = member.linkname
            if target.startswith("/") or ".." in target.split("/"):
                raise _SetupError("the llama.cpp archive contains a link outside it")
        yield member


def _extract_llama(archive, progress, deadline):
    """Unpack a b12977 release into .build-voice/llama-b12977 atomically, libs beside the binary."""
    _remaining(deadline, LLM_TIMEOUT, "the live model setup")
    progress.update(phase="extract", percent=27, message="unpacking llama.cpp " + LLAMA_VERSION)
    staging = LLAMA_DIR + ".part-%d" % os.getpid()
    shutil.rmtree(staging, ignore_errors=True)
    os.makedirs(staging)
    try:
        with tarfile.open(archive, "r:gz") as tar:
            for member in _llama_members(tar):
                _remaining(deadline, LLM_TIMEOUT, "the live model setup")
                tar.extract(member, staging)
        entries = [os.path.join(staging, entry) for entry in os.listdir(staging)]
        inner = [entry for entry in entries if os.path.isdir(entry) and _find_llama_server(entry)]
        root = inner[0] if len(inner) == 1 else staging
        shutil.rmtree(LLAMA_DIR, ignore_errors=True)
        os.replace(root, LLAMA_DIR)
    except _SetupError:
        raise
    except (tarfile.TarError, OSError) as e:
        raise _SetupError("could not unpack llama.cpp (%s)" % e) from None
    finally:
        shutil.rmtree(staging, ignore_errors=True)
    if not _find_llama_server(LLAMA_DIR):
        raise _SetupError("the llama.cpp archive did not contain llama-server")
    progress.update(percent=32)


def _build_llama(progress, deadline):
    """No pinned prebuilt for this platform: build llama-server from the pinned source with cmake."""
    if not shutil.which("cmake") or not any(shutil.which(c) for c in ("c++", "g++", "clang++", "cc")):
        raise _SetupError("there is no pinned llama.cpp build for %s/%s; install cmake and a C++ compiler"
                          % _llama_platform())
    tarball = os.path.join(CACHE, "llama.cpp-%s.tar.gz" % LLAMA_VERSION)
    if not _matches(tarball, LLAMA_SOURCE_SHA256):
        _download(LLAMA_SOURCE_URL, tarball, LLAMA_SOURCE_SHA256, progress,
                  "llama.cpp " + LLAMA_VERSION + " source", (3, 20), deadline, "the live model setup")
    progress.update(phase="build", percent=22, message="building llama-server")
    source = os.path.join(CACHE, "llama.cpp-" + LLAMA_VERSION)
    if not os.path.isdir(source):
        staging = source + ".part-%d" % os.getpid()
        shutil.rmtree(staging, ignore_errors=True)
        os.makedirs(staging)
        try:
            with tarfile.open(tarball, "r:gz") as tar:
                for member in _llama_members(tar):
                    _remaining(deadline, LLM_TIMEOUT, "the live model setup")
                    tar.extract(member, staging)
            roots = [os.path.join(staging, entry) for entry in os.listdir(staging)]
            roots = [entry for entry in roots if os.path.isdir(entry)]
            if len(roots) != 1:
                raise _SetupError("the llama.cpp source archive did not unpack as expected")
            os.replace(roots[0], source)
        except _SetupError:
            raise
        except (tarfile.TarError, OSError) as e:
            raise _SetupError("could not unpack llama.cpp (%s)" % e) from None
        finally:
            shutil.rmtree(staging, ignore_errors=True)
    configure = ["cmake", "-B", "build", "-DLLAMA_BUILD_TESTS=OFF", "-DLLAMA_BUILD_EXAMPLES=OFF",
                 "-DLLAMA_BUILD_SERVER=ON", "-DCMAKE_BUILD_TYPE=Release"]
    build = ["cmake", "--build", "build", "--target", "llama-server", "-j", str(os.cpu_count() or 2)]
    os.makedirs(CACHE, exist_ok=True)
    with open(LLAMA_BUILD_LOG, "wb") as log:
        for command, percent in ((configure, 24), (build, 70)):
            log.write(("$ " + " ".join(command) + "\n").encode())
            log.flush()
            try:
                subprocess.run(command, cwd=source, stdin=subprocess.DEVNULL, stdout=log,
                               stderr=subprocess.STDOUT, timeout=_remaining(deadline, LLM_TIMEOUT, "the live model setup"),
                               check=True)
            except subprocess.TimeoutExpired:
                raise _SetupError("the llama.cpp build took longer than %d s, see %s"
                                  % (LLM_TIMEOUT, _rel(LLAMA_BUILD_LOG))) from None
            except (subprocess.CalledProcessError, OSError):
                raise _SetupError("the llama.cpp build failed, see %s" % _rel(LLAMA_BUILD_LOG)) from None
            progress.update(percent=percent, message="building llama-server")
    server = _find_llama_server(source)
    if not server:
        raise _SetupError("the llama.cpp build did not produce llama-server, see %s" % _rel(LLAMA_BUILD_LOG))
    # Copy the whole bin directory: the binary loads libggml*.so from beside itself.
    os.makedirs(LLAMA_DIR, exist_ok=True)
    for entry in os.listdir(os.path.dirname(server)):
        src = os.path.join(os.path.dirname(server), entry)
        dst = os.path.join(LLAMA_DIR, entry)
        if os.path.isfile(src) and not os.path.exists(dst):
            shutil.copy2(src, dst)
    return _find_llama_server(LLAMA_DIR)


def ensure_llm(progress=None, cfg=None):
    """Return (server, model, error). error is None on success, a short sentence otherwise.

    Precedence, the same shape as ensure_parakeet():
      1. BELLBOT_LLM_SERVER and BELLBOT_LLM_MODEL when both are set (environment, or the twin's
         merged settings): used as they are, nothing is downloaded.
      2. An already provisioned cache: llama.cpp under .build-voice/, the GGUF in Models/. Both
         git-ignored, and the model is the very file scripts/prepare-model.sh fetches.
      3. Otherwise it downloads the pinned b12977 server for this OS/arch (or builds it from the
         pinned source), then the pinned Apertus Mini GGUF.
    """
    progress = progress or Progress()
    with _LLM_LOCK:
        settings = cfg or {}
        chooser = [(label, (settings.get(label) or os.environ.get(label) or "").strip())
                   for label in ("BELLBOT_LLM_SERVER", "BELLBOT_LLM_MODEL")]
        if any(path for _, path in chooser):
            if not all(path for _, path in chooser):
                return None, None, "set both BELLBOT_LLM_SERVER and BELLBOT_LLM_MODEL, or neither"
            server, model = (os.path.expanduser(path) for _, path in chooser)
            for label, path in zip(("BELLBOT_LLM_SERVER", "BELLBOT_LLM_MODEL"), (server, model)):
                if not os.path.isfile(path):
                    return None, None, "%s points to %s, which does not exist" % (label, path)
            progress.update(phase="configured", percent=100,
                            message="configured by BELLBOT_LLM_SERVER/BELLBOT_LLM_MODEL")
            return server, model, None

        model = os.path.join(MODELS, LLM_MODEL_NAME)
        cached = _find_llama_server(LLAMA_DIR) if os.path.isdir(LLAMA_DIR) else None
        if cached and _sized(model, LLM_MODEL_SHA256, LLM_MODEL_SIZE):
            progress.update(phase="cached", percent=100, message="found in %s" % _rel(CACHE))
            return cached, model, None

        deadline = time.monotonic() + LLM_TIMEOUT
        progress.update(phase="start", percent=3, message="preparing the live model")
        try:
            os.makedirs(CACHE, exist_ok=True)
            os.makedirs(MODELS, exist_ok=True)
            if cached:
                server = cached
            else:
                asset = LLAMA_ASSETS.get(_llama_platform())
                if asset:
                    name, digest, size = asset
                    archive = os.path.join(CACHE, name)
                    if not (_sized(archive, digest, size)):
                        _download(LLAMA_RELEASE + name, archive, digest, progress,
                                  "llama.cpp " + LLAMA_VERSION, (3, 26), deadline, "the live model setup")
                        if not _sized(archive, digest, size):
                            raise _SetupError("%s is not the pinned file" % name)
                    _extract_llama(archive, progress, deadline)
                    server = _find_llama_server(LLAMA_DIR)
                else:
                    server = _build_llama(progress, deadline)
            if _sized(model, LLM_MODEL_SHA256, LLM_MODEL_SIZE):
                progress.update(percent=98, message="found " + LLM_MODEL_NAME)
            else:
                _download(LLM_MODEL_URL, model, LLM_MODEL_SHA256, progress,
                          LLM_MODEL_NAME, (32, 98), deadline, "the live model setup")
                if not _sized(model, LLM_MODEL_SHA256, LLM_MODEL_SIZE):
                    raise _SetupError("%s is not the pinned file" % LLM_MODEL_NAME)
        except _SetupError as e:
            progress.update(phase="failed", message=str(e))
            return None, None, str(e)
        except Exception as e:  # never a traceback in /api/dev/status
            reason = "live model setup failed (%s)" % e
            progress.update(phase="failed", message=reason)
            return None, None, reason
        progress.update(phase="ready", percent=100, message="ready")
        return server, model, None


def _healthy(port, timeout=1.0):
    try:
        with urllib.request.urlopen("http://127.0.0.1:%d/health" % port, timeout=timeout) as response:
            return response.status == 200
    except (OSError, ValueError):
        return False


def serve_llm(port=None):
    """Provision the live model, then hand this process to llama-server (streaming, prompt cache)."""
    port = int(port or os.environ.get("BELLBOT_LLM_PORT") or LLM_PORT)
    if _healthy(port):
        print("llama-server already answers on port %d" % port, flush=True)
        return 0
    os.makedirs(CACHE, exist_ok=True)
    try:
        import fcntl
        lock = open(os.path.join(CACHE, "llama-server-%d.lock" % port), "w")
        fcntl.flock(lock, fcntl.LOCK_EX)
    except (ImportError, OSError):
        lock = None
    if _healthy(port):  # another invocation provisioned and started it while we waited
        print("llama-server already answers on port %d" % port, flush=True)
        return 0
    progress = Progress().update(phase="start", message="preparing the live model")
    result = {}

    def provision():
        result["value"] = ensure_llm(progress)

    worker = threading.Thread(target=provision, name="llama-provision", daemon=True)
    worker.start()
    last = None
    # Echo progress while the download runs, so the parent's log shows what "preparing" is doing.
    while worker.is_alive():
        worker.join(1.0)
        snapshot = progress.snapshot()
        if snapshot["message"] != last:
            last = snapshot["message"]
            print("llama-server: %s" % last, flush=True)
    server, model, error = result.get("value", (None, None, "live model setup stopped"))
    if error:
        print("llama-server: %s" % error, file=sys.stderr, flush=True)
        return 1
    threads = max(2, min(8, os.cpu_count() or 4))
    command = [server, "-m", model, "--host", "127.0.0.1", "--port", str(port),
               "--alias", LLM_ALIAS, "-c", os.environ.get("BELLBOT_LLM_CONTEXT") or "4096",
               "-t", str(threads), "-tb", str(threads), "-np", "1",
               "--cache-prompt", "--cache-reuse", "256", "--no-webui"]
    print("llama-server: %s" % " ".join(command), flush=True)
    sys.stdout.flush()
    sys.stderr.flush()
    os.execv(server, command)


# ---------------------------------------------------------------------------------------------- browser models
# The page's microphone gate (Silero VAD) and face recognition (YuNet + SFace) run in the browser from
# src/web-app/face-models/ (git-ignored), the same files scripts/get-face-models.sh fetches. Without
# silero_vad.onnx the page falls back to a loudness gate, so the twin fetches them at start: a fresh
# clone hears. (name, url, sha256); the sha256 is of what these URLs serve today.
FACE_MODELS_DIR = os.path.join(REPO, "src", "web-app", "face-models")
_ORT = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.17.3/dist/"
_ZOO = "https://github.com/opencv/opencv_zoo/raw/main/models/"
FACE_MODELS = [
    ("silero_vad.onnx", "https://github.com/snakers4/silero-vad/raw/v5.1.2/src/silero_vad/data/silero_vad.onnx",
     "2623a2953f6ff3d2c1e61740c6cdb7168133479b267dfef114a4a3cc5bdd788f"),
    ("ort.wasm.min.js", _ORT + "ort.wasm.min.js", "654435ead2d823e56d5893ec53be49f6ddb7e827096561aae63501071470cf23"),
    ("ort-wasm-simd.wasm", _ORT + "ort-wasm-simd.wasm", "6783fcd6647ce1b426a527c31412a9c40894552faa609e9c931b3239a3438071"),
    ("ort-wasm.wasm", _ORT + "ort-wasm.wasm", "969afd00c79afead28a90b6acd01bd64abe4b5ac8bc9650c3dee3aefc6e0cea6"),
    ("yunet.onnx", _ZOO + "face_detection_yunet/face_detection_yunet_2023mar.onnx",
     "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4"),
    ("sface.onnx", _ZOO + "face_recognition_sface/face_recognition_sface_2021dec.onnx",
     "0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79"),
]
_FACE_LOCK = threading.Lock()


def ensure_face_models(progress=None, directory=None):
    """Fetch the browser's VAD and face models into src/web-app/face-models/. Returns None or a short error.

    A file already there is kept when its sha256 is the pinned one (or it is a symlink, a teammate's
    shared copy); anything else is downloaded to .part, checked, then renamed. The VAD comes first.
    """
    progress = progress or Progress()
    directory = directory or FACE_MODELS_DIR
    deadline = time.monotonic() + TIMEOUT
    with _FACE_LOCK:
        try:
            for i, (name, url, sha) in enumerate(FACE_MODELS):
                dest = os.path.join(directory, name)
                if os.path.islink(dest) and os.path.exists(dest):
                    continue
                if _matches(dest, sha):
                    continue
                span = (i * 100 // len(FACE_MODELS), (i + 1) * 100 // len(FACE_MODELS))
                _download(url, dest, sha, progress, name, span, deadline, "browser model setup")
        except _SetupError as e:
            progress.update(phase="error", message=str(e))
            return str(e)
    progress.update(phase="ready", percent=100, message="browser models ready in " + _rel(directory))
    return None


if __name__ == "__main__":  # python3 src/web-twin/voice_setup.py: provision, and say where things landed
    if "--serve-llm" in sys.argv:
        port = None
        if "--port" in sys.argv:
            port = sys.argv[sys.argv.index("--port") + 1]
        raise SystemExit(serve_llm(port))
    browser = Progress()
    browser_failure = ensure_face_models(browser)
    print("browser models: %s" % (browser_failure or browser.snapshot()["message"]))
    status = Progress()
    found, model_file, failure = ensure_parakeet(status)
    print(status.snapshot()["message"])
    print("python: %s" % (found or "-"))
    print("model:  %s" % (model_file or "-"))
    voice = Progress()
    kokoro_python_bin, kokoro_model, kokoro_voices, kokoro_failure = ensure_kokoro(voice)
    print("kokoro: %s" % voice.snapshot()["message"])
    print("python: %s" % (kokoro_python_bin or "-"))
    print("kokoro model:  %s" % (kokoro_model or "-"))
    print("kokoro voices: %s" % (kokoro_voices or "-"))
    if failure:
        raise SystemExit("speech recognition setup failed: " + failure)
    if kokoro_failure:
        raise SystemExit("Kokoro setup failed: " + kokoro_failure)
    live = Progress()
    llm_server, llm_model, llm_failure = ensure_llm(live)
    print("live model: %s" % live.snapshot()["message"])
    print("llama-server: %s" % (llm_server or "-"))
    print("live model:   %s" % (llm_model or "-"))
    print("live url:     %s" % llm_base_url())
    if llm_failure:
        raise SystemExit("live model setup failed: " + llm_failure)
