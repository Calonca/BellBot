"""BellBot GPU speech: multilingual EU STT + TTS + full-duplex WebSocket talk.

STT: faster-whisper large-v3-turbo on CUDA (auto language detection, ~99 languages).
TTS: Piper, one voice per EU language (picked at install from rhasspy/piper-voices).
Duplex: /v1/speech/duplex WebSocket. Mic PCM streams in while TTS PCM streams out;
server-side Silero VAD cuts utterances and fires barge-in when the guest talks over a reply.
Optional talk loop: an OpenAI-compatible LLM (vLLM serving Apertus) answers each utterance.
"""

import asyncio
import hmac
import io
import json
import os
import re
import wave
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
import numpy as np
import torch
from faster_whisper import WhisperModel
from piper import PiperVoice
from silero_vad import VADIterator, load_silero_vad
from starlette.applications import Starlette
from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse, Response
from starlette.routing import Route, WebSocketRoute
from starlette.websockets import WebSocket, WebSocketDisconnect

ROOT = Path(os.environ.get("BELLBOT_HOME", str(Path.home() / "bellbot-gpu")))
SR = 16000
VAD_CHUNK = 512
MAX_SECONDS = 30
MAX_TEXT = 2000
LLM_URL = os.environ.get("BELLBOT_LLM_URL", "http://127.0.0.1:8000/v1")
LLM_MODEL = os.environ.get("BELLBOT_LLM_MODEL", "apertus-8b")
SYSTEM = ("You are BellBot, a friendly hotel concierge. Reply in the guest's language, "
          "in one to three short spoken sentences. No markdown, no lists.")


@asynccontextmanager
async def startup(app):
    s = app.state
    s.token = (ROOT / "token").read_text().strip()
    s.whisper = WhisperModel(os.environ.get("BELLBOT_STT_MODEL", "large-v3-turbo"), device="cuda",
                             compute_type="float16", download_root=str(ROOT / "models"))
    catalog = json.loads((ROOT / "voices" / "catalog.json").read_text())
    def load(name):
        try:
            return PiperVoice.load(str(ROOT / "voices" / f"{name}.onnx"), use_cuda=True)
        except Exception as error:  # a voice this Piper build can't read: skip it, keep the rest
            print(f"skipping voice {name}: {error}", flush=True)

    loaded = {lang: load(name) for lang, name in catalog.items()}
    s.voices = {lang: voice for lang, voice in loaded.items() if voice}
    s.voice_names = {lang: catalog[lang] for lang in s.voices}
    s.vad_model = load_silero_vad()
    s.stt_lock = asyncio.Lock()
    s.http = httpx.AsyncClient(timeout=60)
    yield
    await s.http.aclose()


# ---------- core speech functions ----------

def pcm16_to_float(pcm: bytes) -> np.ndarray:
    return np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0


def stt(model, audio: np.ndarray, language=None):
    segments, info = model.transcribe(audio, language=language, beam_size=1, vad_filter=False,
                                      condition_on_previous_text=False)
    text = " ".join(seg.text.strip() for seg in segments).strip()
    return {"text": text, "language": info.language, "probability": round(info.language_probability, 3)}


def pick_voice(voices, language):
    lang = (language or "en").split("-")[0].split("_")[0].lower()
    return voices.get(lang) or voices["en"], lang if lang in voices else "en"


def tts_chunks(voice, text):
    """Yield (sample_rate, pcm16 bytes) per sentence-ish chunk."""
    for chunk in voice.synthesize(text):
        yield chunk.sample_rate, chunk.audio_int16_bytes


def tts_wav(voice, text) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wav:
        first = True
        for rate, pcm in tts_chunks(voice, text):
            if first:
                wav.setnchannels(1), wav.setsampwidth(2), wav.setframerate(rate)
                first = False
            wav.writeframes(pcm)
    return buf.getvalue()


def wav_to_float16k(data: bytes) -> np.ndarray:
    try:
        with wave.open(io.BytesIO(data)) as wav:
            ch, width, rate, n = wav.getnchannels(), wav.getsampwidth(), wav.getframerate(), wav.getnframes()
            if width != 2 or ch not in (1, 2) or not 8000 <= rate <= 48000 or not 0 < n <= rate * MAX_SECONDS:
                raise ValueError()
            pcm = np.frombuffer(wav.readframes(n), dtype=np.int16).astype(np.float32) / 32768.0
    except (EOFError, wave.Error, ValueError):
        raise HTTPException(400, "Expected a PCM16 WAV, mono/stereo, 8-48 kHz, up to 30 s")
    if ch == 2:
        pcm = pcm.reshape(-1, 2).mean(axis=1)
    if rate != SR:
        pcm = np.interp(np.linspace(0, len(pcm), int(len(pcm) * SR / rate), endpoint=False),
                        np.arange(len(pcm)), pcm).astype(np.float32)
    return pcm


# ---------- HTTP ----------

def authorized(headers, query) -> bool:
    raw = headers.get("x-bellbot-authorization") or headers.get("authorization") or ""
    supplied = raw[7:] if raw.startswith("Bearer ") else query.get("token", "")
    return bool(supplied) and hmac.compare_digest(supplied.encode(), TOKEN_REF[0].encode())


TOKEN_REF = [""]


def require_auth(request):
    TOKEN_REF[0] = request.app.state.token
    if not authorized(request.headers, request.query_params):
        raise HTTPException(401, "Unauthorized")


async def health(request):
    s = request.app.state
    return JSONResponse({"status": "ok", "gpu": torch.cuda.get_device_name(0) if torch.cuda.is_available() else None,
                         "tts_languages": sorted(s.voice_names), "stt": "whisper large-v3-turbo"})


async def transcriptions(request):
    require_auth(request)
    data = await request.body()
    if len(data) > 48000 * 4 * MAX_SECONDS + 4096:
        raise HTTPException(413, "Too large")
    audio = wav_to_float16k(data)
    language = request.query_params.get("language") or None
    async with request.app.state.stt_lock:
        return JSONResponse(await asyncio.to_thread(stt, request.app.state.whisper, audio, language))


async def synthesize(request):
    require_auth(request)
    try:
        payload = await request.json()
        text = payload["text"].strip()
        assert 0 < len(text) <= MAX_TEXT
    except Exception:
        raise HTTPException(400, 'Expected {"text": "...", "language": "de"}')
    voice, lang = pick_voice(request.app.state.voices, payload.get("language"))
    wav = await asyncio.to_thread(tts_wav, voice, text)
    return Response(wav, media_type="audio/wav", headers={"X-BellBot-Language": lang})


async def languages(request):
    return JSONResponse({"tts": request.app.state.voice_names})


# ---------- Full duplex ----------

SENTENCE_END = re.compile(r"(?<=[.!?…])\s+")


class Duplex:
    """One guest connection. Reader task feeds mic audio; speaker task streams replies."""

    def __init__(self, ws: WebSocket, state):
        self.ws, self.s = ws, state
        self.language = None          # None = auto-detect per utterance
        self.reply = False            # run the LLM talk loop
        self.in_rate = SR
        self.vad = VADIterator(state.vad_model, sampling_rate=SR, threshold=0.5,
                               min_silence_duration_ms=int(os.environ.get("BELLBOT_SILENCE_MS", "550")),
                               speech_pad_ms=120)
        self.pending = np.zeros(0, dtype=np.float32)
        self.utterance: list[np.ndarray] | None = None
        self.preroll: list[np.ndarray] = []
        self.speaking_task: asyncio.Task | None = None
        self.partial_task: asyncio.Task | None = None
        self.history: list[dict] = []
        self.send_lock = asyncio.Lock()

    async def send_json(self, obj):
        async with self.send_lock:
            await self.ws.send_text(json.dumps(obj, ensure_ascii=False))

    async def send_bytes(self, data):
        async with self.send_lock:
            await self.ws.send_bytes(data)

    def tts_active(self):
        return self.speaking_task is not None and not self.speaking_task.done()

    async def cancel_tts(self, reason):
        if self.tts_active():
            self.speaking_task.cancel()
            await self.send_json({"type": "barge_in" if reason == "vad" else "tts_cancelled", "reason": reason})

    # --- mic path ---
    async def on_audio(self, pcm: bytes):
        audio = pcm16_to_float(pcm)
        if self.in_rate != SR:
            audio = np.interp(np.linspace(0, len(audio), int(len(audio) * SR / self.in_rate), endpoint=False),
                              np.arange(len(audio)), audio).astype(np.float32)
        self.pending = np.concatenate([self.pending, audio])
        while len(self.pending) >= VAD_CHUNK:
            chunk, self.pending = self.pending[:VAD_CHUNK], self.pending[VAD_CHUNK:]
            event = self.vad(torch.from_numpy(chunk))
            if self.utterance is not None:
                self.utterance.append(chunk)
            else:
                self.preroll = (self.preroll + [chunk])[-8:]   # ~256 ms pre-roll
            if event and "start" in event:
                self.utterance = list(self.preroll)
                await self.send_json({"type": "vad", "speaking": True})
                await self.cancel_tts("vad")
                self.partial_task = asyncio.create_task(self.partials())
            elif event and "end" in event and self.utterance is not None:
                audio_all, self.utterance = np.concatenate(self.utterance), None
                if self.partial_task:
                    self.partial_task.cancel()
                await self.send_json({"type": "vad", "speaking": False})
                asyncio.create_task(self.finalize(audio_all))
            if self.utterance is not None and len(self.utterance) * VAD_CHUNK > SR * MAX_SECONDS:
                audio_all, self.utterance = np.concatenate(self.utterance), None
                self.vad.reset_states()
                asyncio.create_task(self.finalize(audio_all))

    async def partials(self):
        try:
            while True:
                await asyncio.sleep(0.8)
                if not self.utterance or self.s.stt_lock.locked():
                    continue
                audio = np.concatenate(self.utterance)
                async with self.s.stt_lock:
                    out = await asyncio.to_thread(stt, self.s.whisper, audio, self.language)
                if out["text"]:
                    await self.send_json({"type": "transcript", "final": False, **out})
        except asyncio.CancelledError:
            pass

    async def finalize(self, audio):
        if len(audio) < SR * 0.25:
            return
        async with self.s.stt_lock:
            out = await asyncio.to_thread(stt, self.s.whisper, audio, self.language)
        if not out["text"]:
            return
        await self.send_json({"type": "transcript", "final": True, **out})
        if self.reply:
            await self.cancel_tts("new_turn")
            self.speaking_task = asyncio.create_task(self.talk(out["text"], out["language"]))

    # --- speaker path ---
    async def speak(self, text, language, turn_id=None):
        voice, lang = pick_voice(self.s.voices, language or self.language)
        rate = voice.config.sample_rate
        await self.send_json({"type": "tts_start", "id": turn_id, "sample_rate": rate, "language": lang})
        queue: asyncio.Queue = asyncio.Queue(maxsize=8)
        loop = asyncio.get_running_loop()

        def produce():
            for _, pcm in tts_chunks(voice, text):
                asyncio.run_coroutine_threadsafe(queue.put(pcm), loop).result()
            asyncio.run_coroutine_threadsafe(queue.put(None), loop).result()

        producer = loop.run_in_executor(None, produce)
        try:
            while (pcm := await queue.get()) is not None:
                for i in range(0, len(pcm), rate // 5 * 2):      # 200 ms frames
                    await self.send_bytes(pcm[i:i + rate // 5 * 2])
            await self.send_json({"type": "tts_end", "id": turn_id})
        finally:
            while not producer.done():
                try:
                    queue.get_nowait()
                except asyncio.QueueEmpty:
                    await asyncio.sleep(0.01)

    async def talk(self, text, language):
        """Stream an LLM reply and speak it sentence by sentence."""
        self.history = (self.history + [{"role": "user", "content": text}])[-12:]
        messages = [{"role": "system", "content": SYSTEM}] + self.history
        reply, buffer = "", ""
        try:
            async with self.s.http.stream("POST", f"{LLM_URL}/chat/completions", json={
                    "model": LLM_MODEL, "messages": messages, "stream": True,
                    "max_tokens": 200, "temperature": 0.6}) as r:
                if r.status_code != 200:
                    await self.send_json({"type": "error", "message": f"LLM {r.status_code}"})
                    return
                async for line in r.aiter_lines():
                    if not line.startswith("data: ") or line == "data: [DONE]":
                        continue
                    delta = json.loads(line[6:])["choices"][0]["delta"].get("content") or ""
                    reply += delta
                    buffer += delta
                    await self.send_json({"type": "reply_delta", "text": delta})
                    *done, buffer = SENTENCE_END.split(buffer)
                    for sentence in done:
                        if sentence.strip():
                            await self.speak(sentence, language)
            if buffer.strip():
                await self.speak(buffer, language)
        except httpx.HTTPError as e:
            await self.send_json({"type": "error", "message": f"LLM unavailable: {e.__class__.__name__}"})
        finally:
            if reply:
                self.history.append({"role": "assistant", "content": reply})

    async def on_control(self, msg):
        kind = msg.get("type")
        if kind == "config":
            lang = msg.get("language")
            self.language = None if lang in (None, "", "auto") else lang
            self.reply = bool(msg.get("reply", self.reply))
            self.in_rate = int(msg.get("sample_rate", self.in_rate))
            await self.send_json({"type": "ready", "language": self.language or "auto",
                                  "reply": self.reply, "tts_languages": sorted(self.s.voice_names)})
        elif kind == "speak":
            await self.cancel_tts("new_speak")
            self.speaking_task = asyncio.create_task(self.speak(str(msg["text"])[:MAX_TEXT], msg.get("language"), msg.get("id")))
        elif kind == "cancel":
            await self.cancel_tts("client")
        elif kind == "reset":
            self.history = []


async def duplex(ws: WebSocket):
    TOKEN_REF[0] = ws.app.state.token
    if not authorized(ws.headers, ws.query_params):
        await ws.close(code=4401)
        return
    await ws.accept()
    session = Duplex(ws, ws.app.state)
    await session.on_control({"type": "config"})
    try:
        while True:
            msg = await ws.receive()
            if msg["type"] == "websocket.disconnect":
                break
            if msg.get("bytes"):
                await session.on_audio(msg["bytes"])
            elif msg.get("text"):
                await session.on_control(json.loads(msg["text"]))
    except WebSocketDisconnect:
        pass
    finally:
        for t in (session.speaking_task, session.partial_task):
            if t:
                t.cancel()


app = Starlette(lifespan=startup, routes=[
    Route("/health", health),
    Route("/v1/speech/languages", languages),
    Route("/v1/speech/transcriptions", transcriptions, methods=["POST"]),
    Route("/v1/speech/synthesize", synthesize, methods=["POST"]),
    WebSocketRoute("/v1/speech/duplex", duplex),
])
