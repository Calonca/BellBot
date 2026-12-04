#!/usr/bin/env python3
"""Provision whisper.cpp and the Kokoro guest voice for the dev server, so a fresh clone transcribes
and speaks with no configuration. ensure_kokoro() (below) does for Kokoro what this does for whisper.

    import voice_setup
    server, model, error = voice_setup.ensure_whisper(voice_setup.Progress())

What it does, in order:
  1. WHISPER_SERVER and WHISPER_MODEL, when both are set (environment, or twin.local.json, which
     src/web-twin/server.py's load_config merges into cfg): used as they are, nothing is downloaded.
  2. An already provisioned cache: <repo>/.build-voice/ for the server binary, <repo>/Models/ for the
     model. Both are git-ignored.
  3. Otherwise it downloads whisper.cpp v1.8.2, builds only the whisper-server example, and fetches
     the app's own pinned ggml-tiny.en-q5_1.bin into Models/ (the same file and the same place as
     scripts/prepare-speech.sh, which the iPad app builds from).

Every download is checked against a pinned sha256 before it is used, and written to .part then
renamed. The whole provisioning is bounded (TIMEOUT) and its progress is observable through the
Progress object passed in. Standard library only.

The one prerequisite set is a C/C++ toolchain and cmake (and ffmpeg, which the twin already needs
to turn the browser's recording into a WAV): without them ensure_whisper() returns a short reason
instead of a traceback.
"""
import concurrent.futures
import hashlib
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tarfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", ".."))
CACHE = os.path.join(REPO, ".build-voice")
SOURCE = os.path.join(CACHE, "src")
MODELS = os.path.join(REPO, "Models")
BUILD_LOG = os.path.join(CACHE, "build.log")

# Pinned exactly like scripts/prepare-speech.sh pins the iPad's copy (same tag, same model, same hashes).
WHISPER_VERSION = "v1.8.2"
WHISPER_URL = "https://codeload.github.com/ggml-org/whisper.cpp/tar.gz/refs/tags/v1.8.2"
WHISPER_SHA256 = "bcee25589bb8052d9e155369f6759a05729a2022d2a8085c1aa4345108523077"
MODEL_NAME = "ggml-tiny.en-q5_1.bin"
MODEL_URL = ("https://huggingface.co/ggerganov/whisper.cpp/resolve/"
             "5359861c739e955e79d9a303bcbc70fb988958b1/ggml-tiny.en-q5_1.bin")
MODEL_SHA256 = "c77c5766f1cef09b6b7d47f21b546cbddd4157886b3b5d6d4f709e91e66c7c2b"
# The whole first run: download, build, model. Generous because the app's model comes from Hugging
# Face, and a slow link can spend most of this on that one file (measured: about 15 minutes here);
# the download itself is streamed, so a stopped network still fails fast.
TIMEOUT = 1800

_LOCK = threading.Lock()


class Progress:
    """What ensure_whisper() is doing right now: phase, percent (where known), message."""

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
        raise _SetupError("speech recognition setup took longer than %d s" % TIMEOUT)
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


def _safe_members(archive):
    for member in archive.getmembers():
        name = member.name
        if name.startswith("/") or ".." in name.split("/") or not (member.isfile() or member.isdir()):
            raise _SetupError("the whisper.cpp archive contains an unexpected path")
        yield member


def _extract(tarball, progress, deadline):
    """Extract into .build-voice/src atomically, so a killed run never leaves half a tree behind."""
    _remaining(deadline)
    progress.update(phase="extract", percent=30, message="unpacking whisper.cpp")
    staging = SOURCE + ".part-%d" % os.getpid()
    shutil.rmtree(staging, ignore_errors=True)
    os.makedirs(staging)
    try:
        with tarfile.open(tarball, "r:gz") as archive:
            for member in _safe_members(archive):
                _remaining(deadline)
                archive.extract(member, staging)
        roots = [os.path.join(staging, d) for d in os.listdir(staging)]
        roots = [r for r in roots if os.path.isdir(r)]
        if len(roots) != 1:
            raise _SetupError("the whisper.cpp archive did not unpack as expected")
        shutil.rmtree(SOURCE, ignore_errors=True)
        os.replace(roots[0], SOURCE)
    except _SetupError:
        raise
    except (tarfile.TarError, OSError) as e:
        raise _SetupError("could not unpack whisper.cpp (%s)" % e) from None
    finally:
        shutil.rmtree(staging, ignore_errors=True)
    progress.update(percent=34)


def _find_server(source):
    for rel in ("build/bin/whisper-server", "build/bin/Release/whisper-server", "build/Release/bin/whisper-server"):
        path = os.path.join(source, rel)
        if os.path.isfile(path) and os.access(path, os.X_OK):
            return path
    return None


def _build(source, progress, deadline):
    """cmake configure and build, whisper-server only. Compiler output goes to .build-voice/build.log."""
    if not shutil.which("cmake"):
        raise _SetupError("cmake is not installed")
    if not any(shutil.which(c) for c in ("c++", "g++", "clang++", "cc")):
        raise _SetupError("no C/C++ compiler is installed")
    progress.update(phase="build", percent=34, message="building whisper-server")
    configure = ["cmake", "-B", "build", "-DWHISPER_BUILD_EXAMPLES=ON",
                 "-DWHISPER_BUILD_TESTS=OFF", "-DCMAKE_BUILD_TYPE=Release"]
    build = ["cmake", "--build", "build", "--target", "whisper-server", "-j", str(os.cpu_count() or 2)]
    os.makedirs(CACHE, exist_ok=True)
    with open(BUILD_LOG, "wb") as log:
        for command in (configure, build):
            log.write(("$ " + " ".join(command) + "\n").encode())
            log.flush()
            try:
                subprocess.run(command, cwd=source, stdin=subprocess.DEVNULL, stdout=log,
                               stderr=subprocess.STDOUT, timeout=_remaining(deadline), check=True)
            except FileNotFoundError:
                raise _SetupError("cmake is not installed") from None
            except subprocess.TimeoutExpired:
                raise _SetupError("the whisper.cpp build took longer than %d s, see %s"
                                  % (TIMEOUT, _rel(BUILD_LOG))) from None
            except subprocess.CalledProcessError:
                raise _SetupError("the compiler failed, see %s" % _rel(BUILD_LOG)) from None
            progress.update(percent=56 if command is configure else 86,
                            message="building whisper-server")
    server = _find_server(source)
    if not server:
        raise _SetupError("the whisper.cpp build did not produce whisper-server, see %s" % _rel(BUILD_LOG))
    return server


def _which_ffmpeg():
    return shutil.which("ffmpeg")


def ensure_whisper(progress=None, cfg=None):
    """Return (whisper_server, model_path, error). error is None on success, a short sentence otherwise.

    Safe to call repeatedly and from a thread: the work happens once, under a lock, and every step
    either finds what is already there or leaves it in place. cfg is the twin's merged settings
    (src/web-twin/server.py's load_config), so twin.local.json and the environment both win over the
    cache, exactly as before.
    """
    progress = progress or Progress()
    with _LOCK:
        settings = cfg or {}
        server = (settings.get("WHISPER_SERVER") or os.environ.get("WHISPER_SERVER") or "").strip()
        model = (settings.get("WHISPER_MODEL") or os.environ.get("WHISPER_MODEL") or "").strip()
        if server or model:
            # (a) an explicit choice: use it as it is, never download over it.
            server, model = os.path.expanduser(server), os.path.expanduser(model)
            if not server or not model:
                return None, None, "set both WHISPER_SERVER and WHISPER_MODEL, or neither"
            for label, path in (("WHISPER_SERVER", server), ("WHISPER_MODEL", model)):
                if not os.path.isfile(path):
                    return None, None, "%s points to %s, which does not exist" % (label, path)
            if not _which_ffmpeg():
                return None, None, "ffmpeg is not installed"
            progress.update(phase="configured", percent=100, message="configured by WHISPER_SERVER/WHISPER_MODEL")
            return server, model, None

        if not _which_ffmpeg():
            # The twin converts the browser's recording with ffmpeg before whisper sees it.
            return None, None, "ffmpeg is not installed"

        # (b) an already provisioned cache, including a model scripts/prepare-speech.sh fetched.
        cached_server = _find_server(SOURCE) if os.path.isdir(SOURCE) else None
        cached_model = os.path.join(MODELS, MODEL_NAME)
        if cached_server and _matches(cached_model, MODEL_SHA256):
            progress.update(phase="cached", percent=100, message="found in %s" % _rel(CACHE))
            return cached_server, cached_model, None

        # (c) provision what is missing, within one deadline for the whole first run.
        deadline = time.monotonic() + TIMEOUT
        progress.update(phase="start", percent=3, message="preparing speech recognition")
        try:
            os.makedirs(CACHE, exist_ok=True)
            os.makedirs(MODELS, exist_ok=True)
            tarball = os.path.join(CACHE, "whisper.cpp-%s.tar.gz" % WHISPER_VERSION.lstrip("v"))
            if cached_server:
                server = cached_server
            else:
                if not _matches(tarball, WHISPER_SHA256):
                    _download(WHISPER_URL, tarball, WHISPER_SHA256, progress,
                              "whisper.cpp " + WHISPER_VERSION, (3, 25), deadline)
                if not os.path.isdir(SOURCE):
                    _extract(tarball, progress, deadline)
                server = _find_server(SOURCE) or _build(SOURCE, progress, deadline)
            if _matches(cached_model, MODEL_SHA256):
                model = cached_model
            else:
                _download(MODEL_URL, cached_model, MODEL_SHA256, progress, MODEL_NAME, (86, 98), deadline)
                model = cached_model
        except _SetupError as e:
            progress.update(phase="failed", message=str(e))
            return None, None, str(e)
        except Exception as e:  # never a traceback in /api/dev/status
            reason = "speech recognition setup failed (%s)" % e
            progress.update(phase="failed", message=reason)
            return None, None, reason
        progress.update(phase="ready", percent=100, message="ready")
        return server, model, None


# ---------------------------------------------------------------------------------------------- Kokoro
#
# The guest voice for the dev server: the same Kokoro v1.0 int8 files the iPad's guest voice runs
# (VoiceBenchWorker.installedGuestModel tries kokoroInt8 first), read from the one place that pins them,
# Sources/Concierge/VoiceBench/VoiceModelFiles.swift (generated by src/voice-bench/pin_files.py): repo,
# commit, path, size and, for the Git LFS files, SHA-256. Model: Kokoro-82M v1.0 (hexgrad, Apache-2.0),
# exported for sherpa-onnx by csukuangfj; espeak-ng-data is GPL-3.0. The runtime is sherpa-onnx 1.13.8
# (Apache-2.0), the version scripts/prepare-voice-bench.sh vendors for the iPad, as PyPI's wheels
# pinned below by URL and SHA-256 and unpacked into the cache (no pip, no venv).

KOKORO_SPEC = "kokoroInt8"
KOKORO_ID = "kokoro-v1.0-int8"  # VoiceModelID.kokoroInt8, the iPad's folder name for the same files
KOKORO_MODEL_FILE = "model.int8.onnx"
VOICE_FILES = os.path.join(REPO, "Sources", "Concierge", "VoiceBench", "VoiceModelFiles.swift")
SHERPA_VERSION = "1.13.8"
# (wheel, url, sha256) as PyPI publishes them for sherpa-onnx 1.13.8 and sherpa-onnx-core 1.13.8.
SHERPA_WHEELS = [
    ("sherpa_onnx-1.13.8-cp311-cp311-macosx_11_0_arm64.whl", "https://files.pythonhosted.org/packages/a9/74/dafb3c1c1ff82fc00abd098ade44811e48f3af88b4e3c2f1628567d0e80b/sherpa_onnx-1.13.8-cp311-cp311-macosx_11_0_arm64.whl", "8bb2b86ce44b5c5bb9949977177ddc36954c51097f81284d5ac48588e821ec07"),
    ("sherpa_onnx-1.13.8-cp311-cp311-manylinux2014_aarch64.manylinux_2_17_aarch64.whl", "https://files.pythonhosted.org/packages/c6/02/f2300e5cb07a611afcac5699a97c8d6f229f53a7c751882818ed40a7f72f/sherpa_onnx-1.13.8-cp311-cp311-manylinux2014_aarch64.manylinux_2_17_aarch64.whl", "b56808d19a79368dcaa507d02a4c1ce537ca713fab9fedd91256b4ec599c6bf7"),
    ("sherpa_onnx-1.13.8-cp311-cp311-manylinux2014_x86_64.manylinux_2_17_x86_64.whl", "https://files.pythonhosted.org/packages/ae/c6/1fe91047af08b30806f18fac55639037d3cf0247aeec97b7b7884407d6bf/sherpa_onnx-1.13.8-cp311-cp311-manylinux2014_x86_64.manylinux_2_17_x86_64.whl", "94fd1476b56ed36b851da8db9bd5144e92f669007ad54e0d8094913e4fbf1418"),
    ("sherpa_onnx-1.13.8-cp312-cp312-macosx_11_0_arm64.whl", "https://files.pythonhosted.org/packages/78/6e/8d9b92e95896ec500084e706529f5637eff797246e74c498922f6aa13a53/sherpa_onnx-1.13.8-cp312-cp312-macosx_11_0_arm64.whl", "04b9268c348e9f4bd61315754ad06b02a3c185d3d7770acd8e2dcee9c2e039f9"),
    ("sherpa_onnx-1.13.8-cp312-cp312-manylinux2014_aarch64.manylinux_2_17_aarch64.whl", "https://files.pythonhosted.org/packages/1f/5f/22e1571146b2c0b581657562d5919b69da13ed93dc70049f42d45fe9e84c/sherpa_onnx-1.13.8-cp312-cp312-manylinux2014_aarch64.manylinux_2_17_aarch64.whl", "2520b1e7b779a29a493a8cec893612218dfad7304786bf3f64df2ff7ac6c3302"),
    ("sherpa_onnx-1.13.8-cp312-cp312-manylinux2014_x86_64.manylinux_2_17_x86_64.whl", "https://files.pythonhosted.org/packages/13/78/2f712b7408ddbb64614c20388912414705b728516224e737b63f2adec94a/sherpa_onnx-1.13.8-cp312-cp312-manylinux2014_x86_64.manylinux_2_17_x86_64.whl", "6949773017647febc0c3696dffb2c67dd3febd4737b87e3dd135a42773704a06"),
    ("sherpa_onnx-1.13.8-cp313-cp313-macosx_11_0_arm64.whl", "https://files.pythonhosted.org/packages/ce/7b/9829c8e222e6103fd3571523252974c1095c49ae7d1511babf46c4f0d6ea/sherpa_onnx-1.13.8-cp313-cp313-macosx_11_0_arm64.whl", "2c5a1799c326715b1ee69dae3be48883ddc6fb922fb813067606f7e9a29ea234"),
    ("sherpa_onnx-1.13.8-cp313-cp313-manylinux2014_aarch64.manylinux_2_17_aarch64.whl", "https://files.pythonhosted.org/packages/13/e3/115476caa9f80cd5f55e4e7b777a6c2d01a133d10f8fae574ba869fc48c3/sherpa_onnx-1.13.8-cp313-cp313-manylinux2014_aarch64.manylinux_2_17_aarch64.whl", "916ec38242e779ee3a99f7b161bd1bf3b02a7fad34cb073d091021c0469e0b58"),
    ("sherpa_onnx-1.13.8-cp313-cp313-manylinux2014_x86_64.manylinux_2_17_x86_64.whl", "https://files.pythonhosted.org/packages/8f/eb/b77acde02d9eee359436ade9239d9ade4351b09fbe85387a293f341c19ed/sherpa_onnx-1.13.8-cp313-cp313-manylinux2014_x86_64.manylinux_2_17_x86_64.whl", "0e5d870fb0648befb94e260c11de4cf4b293b2a90a63e3a6a2869be698927bc4"),
    ("sherpa_onnx-1.13.8-cp314-cp314-macosx_11_0_arm64.whl", "https://files.pythonhosted.org/packages/33/f5/ff7f45799a1a77f165410fce5080be2cb59cfc98375bf4a56d7d1fe80540/sherpa_onnx-1.13.8-cp314-cp314-macosx_11_0_arm64.whl", "7fa6ec595a8b4bba2b91e6f8e58647777050ac4eb9845f5a5026c20636c0e2be"),
    ("sherpa_onnx-1.13.8-cp314-cp314-manylinux2014_aarch64.manylinux_2_17_aarch64.whl", "https://files.pythonhosted.org/packages/4f/9a/51821829b5735b3d7ce607992a62fe93d5f7215cda324c11191c77d49b9b/sherpa_onnx-1.13.8-cp314-cp314-manylinux2014_aarch64.manylinux_2_17_aarch64.whl", "45f16c9fabc3d7ce31ba9722ff8196627ddcaa5ffd02413ad0664ad1952ba419"),
    ("sherpa_onnx-1.13.8-cp314-cp314-manylinux2014_x86_64.manylinux_2_17_x86_64.whl", "https://files.pythonhosted.org/packages/2d/e2/b1af63c1f6a9e0025cbc9aa3b1814ba97ede63db0ad9f297bb9f268fdfc2/sherpa_onnx-1.13.8-cp314-cp314-manylinux2014_x86_64.manylinux_2_17_x86_64.whl", "97309e4b5d9850490085da61e35b0fca002a39ec9da93cd9e21d2d0dcc1cc62a"),
    ("sherpa_onnx_core-1.13.8-py3-none-macosx_11_0_arm64.whl", "https://files.pythonhosted.org/packages/8c/2a/2a47b423fe009bbbcb6d7eed7bcba755d6f9ae923b5664c7208128c32d06/sherpa_onnx_core-1.13.8-py3-none-macosx_11_0_arm64.whl", "9312bbd46c93e31cecd3abda9cc8e71881d86cc3da3c35c7445ab04025b9fc3e"),
    ("sherpa_onnx_core-1.13.8-py3-none-manylinux2014_aarch64.whl", "https://files.pythonhosted.org/packages/9c/72/02227b14cd3fb3d504a8814ad144ed321a53331948c893821e02f4abb1d7/sherpa_onnx_core-1.13.8-py3-none-manylinux2014_aarch64.whl", "a51a03d55c376c32e15dd63ea852236042ba91a5cd73e253bbf7cf21f6582ba9"),
    ("sherpa_onnx_core-1.13.8-py3-none-manylinux2014_x86_64.whl", "https://files.pythonhosted.org/packages/b6/ca/e27c1fb5c54b181d4a5450f3d5c789d9da02eb42dc9b20cfdab5dda4c864/sherpa_onnx_core-1.13.8-py3-none-manylinux2014_x86_64.whl", "4da90acf435373d7b2ba9cc0be806e7e274d28f63f5780880b5dea6721626e36"),
]
_KOKORO_LOCK = threading.Lock()
_REMOTE_FILE = re.compile(r'RemoteFile\(repo: "([^"]+)", revision: "([0-9a-f]{40})", path: "((?:[^"\\]|\\.)+)", '
                          r'size: (\d+)(?:, sha256: "([0-9a-f]{64})")?\)')


def kokoro_dir():
    return os.path.join(CACHE, KOKORO_ID)


def kokoro_files():
    """The pinned Kokoro int8 file list, read from VoiceModelFiles.swift: [(repo, rev, path, size, sha256|None)]."""
    try:
        with open(VOICE_FILES, encoding="utf-8") as f:
            text = f.read()
    except OSError as e:
        raise _SetupError("could not read %s (%s)" % (_rel(VOICE_FILES), e.strerror or e)) from None
    start = text.find("static let %s: [RemoteFile] = [" % KOKORO_SPEC)
    end = text.find("]  //", start)
    if start < 0 or end < 0:
        raise _SetupError("%s does not declare %s" % (_rel(VOICE_FILES), KOKORO_SPEC))
    files = [(m.group(1), m.group(2), json.loads('"%s"' % m.group(3)), int(m.group(4)), m.group(5))
             for m in _REMOTE_FILE.finditer(text, start, end)]
    if not any(f[2] == KOKORO_MODEL_FILE for f in files):
        raise _SetupError("%s lists no %s" % (KOKORO_SPEC, KOKORO_MODEL_FILE))
    return files


def _hf_url(repo, revision, path):
    """RemoteFile.url, byte for byte."""
    return "https://huggingface.co/%s/resolve/%s/%s" % (repo, revision, urllib.parse.quote(path, safe="/"))


def _file_complete(path, size, sha256):
    try:
        if os.path.getsize(path) != size:
            return False
    except OSError:
        return False
    return sha256 is None or _sha256(path) == sha256


def _wheel_tags():
    """(python tag, platform words) for this interpreter, or None where no wheel is pinned."""
    machine = platform.machine().lower()
    py = "cp%d%d" % sys.version_info[:2]
    if sys.platform == "darwin" and machine == "arm64":
        return py, "macosx_11_0_arm64"
    if sys.platform.startswith("linux") and machine in ("x86_64", "amd64", "aarch64", "arm64"):
        return py, "manylinux2014_%s" % ("x86_64" if machine in ("x86_64", "amd64") else "aarch64")
    return py, None


def sherpa_site():
    py, plat = _wheel_tags()
    return os.path.join(CACHE, "sherpa-onnx-%s-%s-%s" % (SHERPA_VERSION, py, plat or "unsupported"))


def _sherpa_wheels():
    py, plat = _wheel_tags()
    picks = [w for w in SHERPA_WHEELS if plat and plat in w[0] and ("-%s-%s-" % (py, py) in w[0] or "-py3-none-" in w[0])]
    if len(picks) != 2:
        raise _SetupError("no pinned sherpa-onnx %s wheel for Python %d.%d on %s %s; set KOKORO_PYTHON, "
                          "KOKORO_MODEL and KOKORO_VOICES instead" % (SHERPA_VERSION, sys.version_info[0],
                                                                       sys.version_info[1], sys.platform,
                                                                       platform.machine()))
    return picks


def _sherpa_imports(site):
    """Import sherpa_onnx from the unpacked wheels in a child process: a broken runtime never takes the server down."""
    probe = "import sys; sys.path.insert(0, sys.argv[1]); import sherpa_onnx; sherpa_onnx.OfflineTts"
    try:
        return subprocess.run([sys.executable, "-I", "-c", probe, site], stdin=subprocess.DEVNULL,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=60).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def _install_sherpa(progress, deadline):
    site = sherpa_site()
    if os.path.isfile(os.path.join(site, "sherpa_onnx", "__init__.py")) and _sherpa_imports(site):
        return site
    wheels = _sherpa_wheels()
    staging = site + ".part-%d" % os.getpid()
    shutil.rmtree(staging, ignore_errors=True)
    os.makedirs(staging)
    try:
        for i, (name, url, sha) in enumerate(wheels):
            wheel = os.path.join(CACHE, "wheels", name)
            if not _matches(wheel, sha):
                _download(url, wheel, sha, progress, "sherpa-onnx %s" % SHERPA_VERSION, (3 + 4 * i, 7 + 4 * i), deadline)
            with zipfile.ZipFile(wheel) as archive:
                for member in archive.namelist():
                    if member.startswith("/") or ".." in member.split("/"):
                        raise _SetupError("the sherpa-onnx wheel contains an unexpected path")
                archive.extractall(staging)
        shutil.rmtree(site, ignore_errors=True)
        os.replace(staging, site)
    except zipfile.BadZipFile as e:
        raise _SetupError("could not unpack sherpa-onnx (%s)" % e) from None
    finally:
        shutil.rmtree(staging, ignore_errors=True)
    if not _sherpa_imports(site):
        raise _SetupError("sherpa-onnx %s does not load in this Python (%s)" % (SHERPA_VERSION, sys.executable))
    return site


def _fetch_one(entry, dest, deadline, on_bytes):
    repo, revision, path, size, sha = entry
    part = dest + ".part"
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    request = urllib.request.Request(_hf_url(repo, revision, path), headers={"User-Agent": "BellBot-dev-server"})
    try:
        with urllib.request.urlopen(request, timeout=120) as response, open(part, "wb") as out:
            while True:
                _remaining(deadline)
                block = response.read(1 << 20)
                if not block:
                    break
                out.write(block)
                on_bytes(len(block))
    except _SetupError:
        _unlink(part)
        raise
    except urllib.error.HTTPError as e:
        _unlink(part)
        raise _SetupError("the download of Kokoro's %s failed (HTTP %d)" % (path, e.code)) from None
    except (urllib.error.URLError, OSError) as e:
        _unlink(part)
        raise _SetupError("could not download Kokoro's %s (%s)" % (path, getattr(e, "reason", e))) from None
    if not _file_complete(part, size, sha):
        _unlink(part)
        raise _SetupError("Kokoro's %s did not match its pinned %s" % (path, "sha256" if sha else "size"))
    os.replace(part, dest)


def _fetch_kokoro(files, root, progress, deadline):
    missing = [f for f in files if not _file_complete(os.path.join(root, f[2]), f[3], f[4])]
    if not missing:
        return
    total = sum(f[3] for f in files)
    done = [total - sum(f[3] for f in missing)]
    lock = threading.Lock()

    def on_bytes(n):
        with lock:
            done[0] += n
            share = min(1.0, done[0] / total)
        progress.update(phase="download", percent=12 + 86 * share,
                        message="downloading the Kokoro voice (%d%% of %d MB)" % (round(share * 100), total // 1_000_000))

    on_bytes(0)
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        jobs = [pool.submit(_fetch_one, f, os.path.join(root, f[2]), deadline, on_bytes) for f in missing]
        for job in concurrent.futures.as_completed(jobs):
            error = job.exception()
            if error:
                for other in jobs:
                    other.cancel()
                raise error


def ensure_kokoro(progress=None, cfg=None):
    """Return (python, sherpa_site, model_dir, error), or (None, None, None, None) when KOKORO_* is configured.

    Like ensure_whisper(): once, under its own lock (STT and TTS provision side by side), every step
    finds what is there or leaves it in place, and nothing complete is downloaded again. An explicit
    KOKORO_PYTHON/KOKORO_MODEL/KOKORO_VOICES (kokoro-onnx, as before) wins and is left to server.py.
    """
    progress = progress or Progress()
    with _KOKORO_LOCK:
        settings = cfg or {}
        explicit = [k for k in ("KOKORO_PYTHON", "KOKORO_MODEL", "KOKORO_VOICES")
                    if (settings.get(k) or os.environ.get(k) or "").strip()]
        if explicit:
            progress.update(phase="configured", percent=100, message="configured by KOKORO_PYTHON/KOKORO_MODEL/KOKORO_VOICES")
            return None, None, None, None
        deadline = time.monotonic() + TIMEOUT
        progress.update(phase="start", percent=2, message="preparing the guest voice")
        try:
            os.makedirs(CACHE, exist_ok=True)
            files = kokoro_files()
            site = _install_sherpa(progress, deadline)
            _fetch_kokoro(files, kokoro_dir(), progress, deadline)
        except _SetupError as e:
            progress.update(phase="failed", message=str(e))
            return None, None, None, str(e)
        except Exception as e:  # never a traceback in /api/dev/status
            reason = "guest voice setup failed (%s)" % e
            progress.update(phase="failed", message=reason)
            return None, None, None, reason
        progress.update(phase="ready", percent=100, message="ready")
        return sys.executable, site, kokoro_dir(), None


if __name__ == "__main__":  # python3 src/web-twin/voice_setup.py: provision, and say where things landed
    status = Progress()
    server_bin, model_file, failure = ensure_whisper(status)
    print(status.snapshot()["message"])
    print("server: %s" % (server_bin or "-"))
    print("model:  %s" % (model_file or "-"))
    if failure:
        raise SystemExit("whisper setup failed: " + failure)
    voice_status = Progress()
    _, site_dir, voice_dir, failure = ensure_kokoro(voice_status)
    print(voice_status.snapshot()["message"])
    print("kokoro: %s" % (voice_dir or "-"))
    if failure:
        raise SystemExit("Kokoro setup failed: " + failure)
