#!/usr/bin/env python3
"""Provision whisper.cpp for the dev server, so a fresh clone transcribes with no configuration.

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
import hashlib
import os
import shutil
import subprocess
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


if __name__ == "__main__":  # python3 src/web-twin/voice_setup.py: provision, and say where things landed
    status = Progress()
    server_bin, model_file, failure = ensure_whisper(status)
    print(status.snapshot()["message"])
    print("server: %s" % (server_bin or "-"))
    print("model:  %s" % (model_file or "-"))
    if failure:
        raise SystemExit("whisper setup failed: " + failure)
