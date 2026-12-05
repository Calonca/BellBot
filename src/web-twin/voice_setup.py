#!/usr/bin/env python3
"""Provision whisper.cpp and the Kokoro guest voice for the dev server, so a fresh clone transcribes
and speaks with no configuration.

    import voice_setup
    server, model, error = voice_setup.ensure_whisper(voice_setup.Progress())
    python, model, voices, error = voice_setup.ensure_kokoro(voice_setup.Progress())

ensure_kokoro() (see "Kokoro" below) does for the hotel voice what ensure_whisper() does for speech
recognition: a venv under .build-voice/kokoro-venv with the pinned kokoro-onnx dependency set, and the
two pinned weights in Models/. It needs python3 -m venv and a network, nothing to compile.

What it does, in order:
  1. WHISPER_SERVER and WHISPER_MODEL, when both are set (environment, or twin.local.json, which
     src/web-twin/server.py's load_config merges into cfg): used as they are, nothing is downloaded.
  2. An already provisioned cache: <repo>/.build-voice/ for the server binary, <repo>/Models/ for the
     model. Both are git-ignored.
  3. Otherwise it downloads whisper.cpp v1.8.2, builds only the whisper-server example, and fetches
     the pinned multilingual ggml-base-q5_1.bin into Models/ (the iPad app pins its own model in
     scripts/prepare-speech.sh).

Every download is checked against a pinned sha256 before it is used, and written to .part then
renamed. The whole provisioning is bounded (TIMEOUT) and its progress is observable through the
Progress object passed in. Standard library only.

The one prerequisite set is a C/C++ toolchain and cmake (and ffmpeg, which the twin already needs
to turn the browser's recording into a WAV): without them ensure_whisper() returns a short reason
instead of a traceback.
"""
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
SOURCE = os.path.join(CACHE, "src")
MODELS = os.path.join(REPO, "Models")
BUILD_LOG = os.path.join(CACHE, "build.log")

# Pinned exactly like scripts/prepare-speech.sh pins the iPad's copy (same tag, same model, same hashes).
WHISPER_VERSION = "v1.8.2"
WHISPER_URL = "https://codeload.github.com/ggml-org/whisper.cpp/tar.gz/refs/tags/v1.8.2"
WHISPER_SHA256 = "bcee25589bb8052d9e155369f6759a05729a2022d2a8085c1aa4345108523077"
# Multilingual (en/de/fr/it, the languages Basel guests speak): tiny.en transcribed Italian as English
# nonsense. The iPad keeps its own pin in scripts/prepare-speech.sh.
MODEL_NAME = "ggml-base-q5_1.bin"
MODEL_URL = ("https://huggingface.co/ggerganov/whisper.cpp/resolve/"
             "5359861c739e955e79d9a303bcbc70fb988958b1/ggml-base-q5_1.bin")
MODEL_SHA256 = "422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898"  # 59,707,625 bytes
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


def default_whisper():
    """(server, model) where provisioning puts them, whether or not they exist yet.

    The twin falls back to this when WHISPER_SERVER and WHISPER_MODEL are unset, exactly as it falls
    back to default_kokoro(): the Python server that used to hand it these paths is gone (#99).
    """
    return (os.path.join(CACHE, "src", "build", "bin", "whisper-server"),
            os.path.join(MODELS, MODEL_NAME))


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


def _venv_ready():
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

    Precedence, the same shape as ensure_whisper():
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
        if (_venv_ready() and _sized(model, KOKORO_MODEL_SHA256, KOKORO_MODEL_SIZE)
                and _sized(voices, KOKORO_VOICES_SHA256, KOKORO_VOICES_SIZE)):
            progress.update(phase="cached", percent=100, message="found in %s" % _rel(CACHE))
            return python, model, voices, None

        # (c) provision what is missing, within one deadline for the whole first run.
        deadline = time.monotonic() + KOKORO_TIMEOUT
        progress.update(phase="start", percent=3, message="preparing the hotel voice")
        try:
            os.makedirs(CACHE, exist_ok=True)
            os.makedirs(MODELS, exist_ok=True)
            if not _venv_ready():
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
# Where no prebuilt asset exists, the same tag builds from source with cmake, as whisper does.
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

    Precedence, the same shape as ensure_whisper():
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


# ---------------------------------------------------------------------------------------------- Parakeet STT
# Two resident recognizers, int8 ONNX through sherpa-onnx (k2-fsa, Apache-2.0), both NVIDIA Parakeet TDT
# (CC-BY-4.0): the 110M English model answers an English turn in ~60 ms; the 0.6B v3 model (25 European
# languages, German, French and Italian included) takes the turn when the guest's language is not English
# or the English model is unsure. Measured on this host under CI load (0.6B v3): "hello there" 0.17-0.21 s,
# German 0.38-0.43 s, Italian 0.32 s, all word-exact; whisper base took 0.9-5 s for the same clips.
# Each archive is pinned by sha256, and each extracted file by size and sha256; a marker records the
# verification so a restart does not hash 650 MB again.
ASR_VENV = os.path.join(CACHE, "asr-venv")
ASR_MARKER = os.path.join(ASR_VENV, ".bellbot-pins")
ASR_INSTALL_LOG = os.path.join(CACHE, "asr-install.log")
# sherpa-onnx 2.0.3 ships cp314 aarch64/x86_64 and macOS wheels; numpy is what it imports.
ASR_PINS = ("sherpa-onnx==2.0.3", "sherpa-onnx-core==2.0.3", "numpy==2.5.5")
_ASR_BASE = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/"
PARAKEET_MODELS = {
    "en": ("sherpa-onnx-nemo-parakeet_tdt_transducer_110m-en-36000-int8",
           "f628312e9fdf8686374cb01a69425c41732529d540860311f16f37cbc32cfe9b", 108035095, (
               ("encoder.int8.onnx", 131113202, "0f35509ddeb9b39002fb077d979a9fe74f06eb0bc4dd5c34f512f82e5111d657"),
               ("decoder.int8.onnx", 3955863, "f7c331c5504c2e593c76ed22b728e3f554af6c4a383dde862e719ced08b1da19"),
               ("joiner.int8.onnx", 1411403, "bf7dff69e9f2cdbe9943d70da358f38b361c115ba0105bae7e908e0d6ec782f6"),
               ("tokens.txt", 9953, "450e56bd2f036fe5b6aa821865838cc5aa9d8b0106134ce9a9ba0664abe6cd10"))),
    "multi": ("sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8",
              "1495e91b59d7fc53ddca91f3431758ec99f8fa253fdb0e1e851be0f72b14b0f9", 487211443, (
                  ("encoder.int8.onnx", 652282294, "1afbe69c1ffdabee94755f42e4daf1d93549131a3da11356bda84fcef0f2c479"),
                  ("decoder.int8.onnx", 11845274, "0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5"),
                  ("joiner.int8.onnx", 6355277, "cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98"),
                  ("tokens.txt", 93939, "d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d"))),
}
ASR_TIMEOUT = 1800
_ASR_LOCK = threading.Lock()


def asr_python():
    return os.path.join(ASR_VENV, "bin", "python")


def default_parakeet():
    """(python, english_dir, multilingual_dir) where provisioning puts them, whether or not they exist yet."""
    return (asr_python(), os.path.join(MODELS, PARAKEET_MODELS["en"][0]), os.path.join(MODELS, PARAKEET_MODELS["multi"][0]))


def _asr_digest():
    return hashlib.sha256("\n".join(ASR_PINS).encode()).hexdigest()


def _model_marker(directory):
    return os.path.join(directory, ".bellbot-verified")


def _model_ready(key):
    name, tar_sha, _size, files = PARAKEET_MODELS[key]
    directory = os.path.join(MODELS, name)
    try:
        with open(_model_marker(directory)) as f:
            if f.read().strip() != tar_sha:
                return False
    except OSError:
        return False
    return all(os.path.isfile(os.path.join(directory, n)) and os.path.getsize(os.path.join(directory, n)) == size
               for n, size, _ in files)


def _provision_model(key, progress, span, deadline):
    name, tar_sha, _size, files = PARAKEET_MODELS[key]
    directory = os.path.join(MODELS, name)
    os.makedirs(MODELS, exist_ok=True)
    # Files already in place (a teammate's copy, an interrupted run) count when every one is the pinned file.
    if not all(_sized(os.path.join(directory, n), sha, size) for n, size, sha in files):
        tarball = os.path.join(CACHE, name + ".tar.bz2")
        os.makedirs(CACHE, exist_ok=True)
        if not _matches(tarball, tar_sha):
            _download(_ASR_BASE + name + ".tar.bz2", tarball, tar_sha, progress, name, span, deadline,
                      "speech recognition setup")
        progress.update(message="unpacking " + name)
        with tarfile.open(tarball, "r:bz2") as archive:
            wanted = {name + "/" + n for n, _, _ in files}
            members = [m for m in archive.getmembers() if m.name in wanted and m.isfile()]
            for m in members:
                m.name = os.path.basename(m.name)
            os.makedirs(directory, exist_ok=True)
            archive.extractall(directory, members=members, filter="data")
        for n, size, sha in files:
            if not _sized(os.path.join(directory, n), sha, size):
                raise _SetupError("%s/%s does not match its pinned sha256" % (name, n))
        _unlink(tarball)
    with open(_model_marker(directory), "w") as f:
        f.write(tar_sha + "\n")


def _provision_asr_venv(progress, deadline):
    python = asr_python()
    if not os.path.isfile(python):
        host = sys.executable or shutil.which("python3")
        progress.update(phase="venv", message="creating the speech recognition environment")
        os.makedirs(CACHE, exist_ok=True)
        subprocess.run([host, "-m", "venv", ASR_VENV], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL, timeout=_remaining(deadline, ASR_TIMEOUT), check=True)
    progress.update(phase="install", message="installing sherpa-onnx")
    command = [python, "-m", "pip", "install", "--disable-pip-version-check", "--no-input", "--no-cache-dir"] + list(ASR_PINS)
    with open(ASR_INSTALL_LOG, "wb") as log:
        try:
            subprocess.run(command, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                           timeout=_remaining(deadline, ASR_TIMEOUT), check=True)
        except subprocess.CalledProcessError:
            raise _SetupError("pip could not install sherpa-onnx, see %s" % _rel(ASR_INSTALL_LOG)) from None
    probe = subprocess.run([python, "-c", "import sherpa_onnx, numpy"], stdin=subprocess.DEVNULL, capture_output=True,
                           timeout=_remaining(deadline, ASR_TIMEOUT))
    if probe.returncode != 0:
        raise _SetupError("sherpa-onnx does not import in %s" % _rel(ASR_VENV))
    with open(ASR_MARKER, "w") as f:
        f.write(_asr_digest() + "\n")


def ensure_parakeet(progress=None):
    """Return (python, english_dir, multilingual_dir, error): the venv and both pinned Parakeet models.

    Safe to call repeatedly and from a thread. error is None on success, a short sentence otherwise.
    """
    progress = progress or Progress()
    with _ASR_LOCK:
        python, en_dir, multi_dir = default_parakeet()
        deadline = time.monotonic() + ASR_TIMEOUT
        try:
            try:
                with open(ASR_MARKER) as f:
                    venv_ok = f.read().strip() == _asr_digest() and os.path.isfile(python)
            except OSError:
                venv_ok = False
            if not venv_ok:
                _provision_asr_venv(progress, deadline)
            if not _model_ready("en"):
                _provision_model("en", progress, (10, 30), deadline)
            if not _model_ready("multi"):
                _provision_model("multi", progress, (30, 95), deadline)
        except _SetupError as e:
            progress.update(phase="failed", message=str(e))
            return None, None, None, str(e)
        except Exception as e:  # never a traceback in the status
            progress.update(phase="failed", message="Parakeet setup failed: %s" % e)
            return None, None, None, "Parakeet setup failed: %s" % e
        progress.update(phase="ready", percent=100, message="Parakeet ready")
        return python, en_dir, multi_dir, None


if __name__ == "__main__":  # python3 src/web-twin/voice_setup.py: provision, and say where things landed
    if "--serve-llm" in sys.argv:
        port = None
        if "--port" in sys.argv:
            port = sys.argv[sys.argv.index("--port") + 1]
        raise SystemExit(serve_llm(port))
    browser = Progress()
    browser_failure = ensure_face_models(browser)
    print("browser models: %s" % (browser_failure or browser.snapshot()["message"]))
    asr = Progress()
    asr_python_bin, en_dir, multi_dir, asr_failure = ensure_parakeet(asr)
    print("parakeet: %s" % (asr_failure or asr.snapshot()["message"]))
    status = Progress()
    server_bin, model_file, failure = ensure_whisper(status)
    print(status.snapshot()["message"])
    print("server: %s" % (server_bin or "-"))
    print("model:  %s" % (model_file or "-"))
    voice = Progress()
    kokoro_python_bin, kokoro_model, kokoro_voices, kokoro_failure = ensure_kokoro(voice)
    print("kokoro: %s" % voice.snapshot()["message"])
    print("python: %s" % (kokoro_python_bin or "-"))
    print("kokoro model:  %s" % (kokoro_model or "-"))
    print("kokoro voices: %s" % (kokoro_voices or "-"))
    if failure:
        raise SystemExit("whisper setup failed: " + failure)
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
