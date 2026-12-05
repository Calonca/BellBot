# BellBot GPU speech (multilingual EU, full duplex)

Optional cloud companion to `src/speech`. Runs on a Daytona GPU sandbox. Voice audio only: document images and extracted fields never go here.

| Piece | What |
| --- | --- |
| STT | faster-whisper `large-v3-turbo`, CUDA fp16, auto language detection (all 24 EU official languages) |
| TTS | Piper, one voice per EU language available in `rhasspy/piper-voices` (see `GET /v1/speech/languages`) |
| Duplex | `WS /v1/speech/duplex`: mic PCM16 in, TTS PCM16 out at the same time, Silero VAD, server-side barge-in |

## Routes

All except `/health` and `/languages` need `Authorization: Bearer <token>` (or `X-BellBot-Authorization` through the Daytona preview, or `?token=` on the WebSocket).

- `GET /health` → GPU name, TTS languages
- `POST /v1/speech/transcriptions[?language=de]` raw PCM16 WAV ≤30 s → `{"text","language","probability"}`
- `POST /v1/speech/synthesize` `{"text":"Guten Tag","language":"de"}` → `audio/wav`
- `WS /v1/speech/duplex`
  - client → binary PCM16 mono mic frames (16 kHz unless `config.sample_rate` says otherwise)
  - client → `{"type":"config","language":"auto|de|…","reply":true,"sample_rate":16000}`, `{"type":"speak","text":"…","language":"fr"}`, `{"type":"cancel"}`, `{"type":"reset"}`
  - server → `ready`, `vad {speaking}`, `transcript {final,text,language}`, `tts_start {sample_rate,language}`, binary PCM16, `tts_end`, `barge_in`, `reply_delta`, `error`
  - Use browser echo cancellation on the mic, or barge-in will trigger on BellBot's own voice.

Test page: open `duplex.html` locally, paste the `wss://…/v1/speech/duplex` URL and token.

## Deploy (Daytona CLI)

```sh
daytona image create bellbot-gpu-torch --ref pytorch/pytorch:2.5.1-cuda12.4-cudnn9-runtime   # once
sh src/speech-gpu/create_gpu_sandbox.sh      # CLI has no GPU create verb yet: mints a 2h key, POST /sandboxes/gpu
id=<sandbox id>
daytona sandbox cp -r src/speech-gpu "$id:/opt/bellbot-gpu/app"
daytona sandbox exec "$id" -- sh /opt/bellbot-gpu/app/install.sh
daytona sandbox exec "$id" -- sh -c 'nohup sh /opt/bellbot-gpu/app/run.sh </dev/null >/opt/bellbot-gpu/service.log 2>&1 &'
daytona sandbox port expose "$id" 8080 --public
daytona sandbox exec "$id" -- cat /opt/bellbot-gpu/token
```

The sandbox deletes itself after 45 idle minutes or 4 hours (GPU sandboxes cannot stop/pause).
