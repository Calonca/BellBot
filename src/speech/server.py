"""BellBot's CPU speech service. Run a single uvicorn worker."""

import asyncio
import hmac
import io
import json
import os
import subprocess
import tempfile
import wave
from contextlib import asynccontextmanager
from pathlib import Path

from faster_whisper import WhisperModel
from starlette.applications import Starlette
from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse, Response
from starlette.routing import Route

MAX_SECONDS = 30
MAX_WAV = 48000 * 2 * 2 * MAX_SECONDS + 4096
MAX_TEXT = 1000


@asynccontextmanager
async def startup(app):
    app.state.token = Path(os.environ["BELLBOT_TOKEN_FILE"]).read_text().strip()
    if len(app.state.token) < 32:
        raise RuntimeError("A strong speech token is required")
    app.state.model = WhisperModel("tiny.en", device="cpu", compute_type="int8",
                                   cpu_threads=2, download_root=os.environ["BELLBOT_MODEL_DIR"],
                                   local_files_only=True)
    app.state.lock = asyncio.Lock()
    yield


async def health(request):
    return JSONResponse({"status": "ok"})


async def read_body(request, limit):
    data = bytearray()
    async for chunk in request.stream():
        if len(data) + len(chunk) > limit:
            raise HTTPException(413, "Request too large")
        data.extend(chunk)
    return bytes(data)


def synthesize(data):
    try:
        payload = json.loads(data)
    except (ValueError, UnicodeError, RecursionError):
        raise HTTPException(400, "Expected JSON")
    text = payload.get("text") if isinstance(payload, dict) else None
    if not isinstance(text, str) or not text.strip() or len(text) > MAX_TEXT:
        raise HTTPException(400, "Expected 1 to 1000 characters")
    try:
        encoded = text.encode("utf-8")
    except UnicodeError:
        raise HTTPException(400, "Invalid text encoding")
    with tempfile.TemporaryDirectory() as directory:
        wav = Path(directory) / "reply.wav"
        subprocess.run(["espeak-ng", "-v", "en-us", "-s", "150", "-w", str(wav), "--stdin"],
                       input=encoded, check=True, timeout=15, stderr=subprocess.DEVNULL)
        return Response(wav.read_bytes(), media_type="audio/wav")


def transcribe(model, data):
    try:
        with wave.open(io.BytesIO(data)) as wav:
            frames, rate = wav.getnframes(), wav.getframerate()
            channels, width = wav.getnchannels(), wav.getsampwidth()
            if channels not in (1, 2) or width != 2 or not 8000 <= rate <= 48000:
                raise ValueError()
            if not 0 < frames <= rate * MAX_SECONDS:
                raise HTTPException(400, "Expected up to 30 seconds of audio")
            pcm = wav.readframes(frames)
            if len(pcm) != frames * channels * width:
                raise ValueError()
    except (EOFError, wave.Error, ValueError):
        raise HTTPException(400, "Expected a PCM16 WAV file")
    # Decode only the validated PCM chunk, including for files with trailing data.
    clean = io.BytesIO()
    with wave.open(clean, "wb") as wav:
        wav.setparams((channels, width, rate, 0, "NONE", ""))
        wav.writeframes(pcm)
    clean.seek(0)
    segments, _ = model.transcribe(clean, language="en", beam_size=1, vad_filter=True)
    return JSONResponse({"text": " ".join(s.text.strip() for s in segments).strip()})


async def speech(request):
    state = request.app.state
    authorization = request.headers.get("x-bellbot-authorization", request.headers.get("authorization", "")).encode("latin1")
    if not hmac.compare_digest(authorization, ("Bearer " + state.token).encode()):
        raise HTTPException(401, "Unauthorized")
    stt = request.url.path.endswith("/transcriptions")
    media = "audio/wav" if stt else "application/json"
    if request.headers.get("content-type", "").partition(";")[0].strip().lower() != media:
        raise HTTPException(415, f"Expected {media}")
    if state.lock.locked():
        raise HTTPException(429, "Speech service busy")
    async with state.lock:
        try:
            data = await asyncio.wait_for(read_body(request, MAX_WAV if stt else 8192), 15)
        except asyncio.TimeoutError:
            raise HTTPException(408, "Upload timed out")
        if stt:
            return await asyncio.to_thread(transcribe, state.model, data)
        return await asyncio.to_thread(synthesize, data)


app = Starlette(lifespan=startup, routes=[
    Route("/health", health),
    Route("/v1/speech/transcriptions", speech, methods=["POST"]),
    Route("/v1/speech/synthesize", speech, methods=["POST"]),
])
