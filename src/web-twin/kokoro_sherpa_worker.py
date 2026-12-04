"""Kokoro (sherpa-onnx, CPU) speech worker for the web twin: the iPad's own guest-voice files.

Run by server.py when src/web-twin/voice_setup.py provisioned the voice (no KOKORO_* settings):
    <python> -I kokoro_sherpa_worker.py <sherpa-onnx site dir> <kokoro-v1.0-int8 dir>
Same line protocol as kokoro_worker.py: one JSON request per line on stdin, {"text", "voice", "lang",
"out"}; writes a PCM16 WAV to "out" and answers {"ok": true, "seconds": s} or {"ok": false, "error"}.
Standard library plus the unpacked sherpa-onnx wheels.
"""
import array
import json
import os
import sys
import time
import wave

sys.path.insert(0, sys.argv[1])
import sherpa_onnx  # noqa: E402  (lives in the provisioned site directory)

# Speaker IDs in sherpa-onnx's Kokoro v1.0 voices.bin, as VoiceModelCatalog.kokoroVoices names them.
SPEAKERS = {"af_heart": 3, "af_bella": 2, "af_sarah": 9, "am_michael": 16, "am_liam": 15, "bf_emma": 21,
            "bm_george": 26, "ff_siwis": 30, "if_sara": 35, "im_nicola": 36}

# server.py names espeak voices for kokoro-onnx; KokoroEngine.espeakVoice uses these for sherpa-onnx.
ESPEAK = {"fr-fr": "fr", "it-it": "it", "en": "en-us"}


def main():
    root = sys.argv[2]
    kokoro = sherpa_onnx.OfflineTtsKokoroModelConfig(
        model=os.path.join(root, "model.int8.onnx"), voices=os.path.join(root, "voices.bin"),
        tokens=os.path.join(root, "tokens.txt"), data_dir=os.path.join(root, "espeak-ng-data"),
        lang="en-us", length_scale=1.0)  # as KokoroEngine.load: espeak-ng phonemizes every language
    config = sherpa_onnx.OfflineTtsConfig(
        model=sherpa_onnx.OfflineTtsModelConfig(kokoro=kokoro, num_threads=4, provider="cpu"),
        max_num_sentences=1, silence_scale=0.2)
    tts = sherpa_onnx.OfflineTts(config)
    print(json.dumps({"ready": True}), flush=True)
    for line in sys.stdin:
        try:
            req = json.loads(line)
            t = time.perf_counter()
            generation = sherpa_onnx.GenerationConfig()
            generation.sid = SPEAKERS.get(req.get("voice"), 3)
            generation.speed = 1.0
            generation.silence_scale = 0.2
            lang = req.get("lang") or "en-us"
            generation.extra = {"lang": ESPEAK.get(lang, lang)}
            audio = tts.generate(req["text"], generation)
            if not len(audio.samples) or audio.sample_rate <= 0:
                raise RuntimeError("Kokoro returned no audio")
            pcm = array.array("h", (int(max(-1.0, min(1.0, x)) * 32767) for x in audio.samples))
            if sys.byteorder != "little":
                pcm.byteswap()
            with wave.open(req["out"], "wb") as w:
                w.setnchannels(1)
                w.setsampwidth(2)
                w.setframerate(int(audio.sample_rate))
                w.writeframes(pcm.tobytes())
            print(json.dumps({"ok": True, "seconds": round(time.perf_counter() - t, 3)}), flush=True)
        except Exception as e:  # keep serving
            print(json.dumps({"ok": False, "error": str(e)[:200]}), flush=True)


if __name__ == "__main__":
    main()
