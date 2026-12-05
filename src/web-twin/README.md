# BellBot web twin

A browser twin of the iPad app for testing the **night identity check conversation** without an iPad.

- Left: the iPad screen (face, panels). Right: the 3D lobby (`src/robot-sim`), driven through `window.bellbot`.
- Flow: idle → greet → listen → verify face → Apertus question + answer → result → escort → good night,
  or result → sorry → ID card at the desk.
- Apertus runs the C2 assessment from `docs/c2-identity-assessment.md`: same system prompt, same grammar
  (`docs/identity-assessment.gbnf`), strict parser, `mayCheckIn` gate in code, three strikes, sticky `noMatch`.
- The three-strike counter is **durable**: it belongs to the booking reference, is written to disk
  (atomically) and survives a page reload and a server restart. See "Strike counter" below.
- Face match and liveness are **mocked** with buttons. The document read (C1a) is a fixed fictional fixture.

## Run

Needs only Python 3 (standard library). From the repository root:

```sh
LLM_API_KEY=... python3 src/web-twin/server.py
```

Then open <http://localhost:8790/> (`--port` to change it).

- The Keera key: `LLM_API_KEY` in the environment, or in the git-ignored `.env` at the repo root,
  or in the `.env` named by `LLM_ENV_FILE`. It stays in the server process: never sent to the browser, never logged.
- Optional voice, open weights only (Kokoro for en/fr/it/es/pt, Piper for German, both CPU) and
  push-to-talk (Parakeet Ultra). Kokoro needs paths (`twin.example.json` copied to the git-ignored
  `twin.local.json`) or `python3 src/web-twin/voice_setup.py` to provision it; speech recognition does
  not — see "Speech recognition" below. Without a voice for the language: text only. The browser's own
  voice (`speechSynthesis`) is never used.
- Chrome or Firefox; the lobby needs WebGL.
- German: Kokoro has no German voice, so German is Piper's `de_DE-thorsten-medium` — see "German voice" below.

## Speech recognition

This server provisions Parakeet by itself on first use, so a fresh clone transcribes with no
configuration file and no environment variables. Parakeet is the only engine: whisper.cpp is gone.
The web app's demo server (`src/server`) uses this server as its speech service: it proxies
`/api/tts` and `/api/stt` here and reads `/api/config` for its status (`BELLBOT_SPEECH_URL`, see
`src/web-app/README.md`).

### Parakeet Ultra

- Model: Parakeet TDT 0.6B **Ultra** int8, sherpa-onnx's export
  ([`csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-ultra-int8`](https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-ultra-int8),
  pinned revision, every file sha256-checked). About 670 MB on disk, about 1.1 GB RSS once loaded.
- Licences: the weights are Moondream's [Parakeet Ultra](https://huggingface.co/moondream/parakeet-ultra)
  (CC-BY-4.0), a post-training of NVIDIA's [Parakeet TDT 0.6B v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3)
  (CC-BY-4.0). The ONNX export is by the sherpa-onnx project (Apache-2.0). Neither NVIDIA nor Moondream
  endorses BellBot.
- Runtime: a venv in `.build-voice/parakeet-venv` with pinned wheels (`sherpa-onnx==2.0.3`, `numpy==2.5.5`,
  binary wheels only); pip's output goes to `.build-voice/parakeet-pip.log`. The server itself stays
  standard library only.
- Cache: `.build-voice/models/` (git-ignored). Later runs check sizes and a `.verified` stamp, not 670 MB
  of sha256.
- It writes what was said in the language it was said in (25 European languages) and never translates.
  It reports no language, so the server reads it from the words (de, fr, it or en; nothing when unsure,
  and the page keeps the guest's language).
- The model loads once in a worker (`parakeet_worker.py`) and stays warm. The page's 16 kHz mono WAV goes
  in as it is; anything else goes through ffmpeg first. Very quiet clips are levelled before decoding.
- One clip decodes at a time: a final waits its turn, and a live partial (`/api/stt?partial=1`) is
  skipped while another clip decodes, so partials never delay the final.
- Prerequisite: `python3` with `venv` and `pip` (and network for the first run). The first run is
  bounded at an hour; on a slow link the 650 MB encoder takes most of it.

### Swiss German (the German route)

Parakeet v3 and Ultra have no Swiss German: in the live test of 2026-12-05 a Basel guest came back as Dutch
("Oké, dat is niet slecht") or as German that meant nothing ("Weißt du, wenn es Hotel habe ich zumacht").

- Model: [`Thuul/swiss-parakeet-ultra`](https://huggingface.co/Thuul/swiss-parakeet-ultra), its `sherpa-onnx/`
  int8 export (pinned revision, sha256-checked, about 630 MB, `.build-voice/models/swiss-parakeet-ultra-int8`).
  A fine-tune of Parakeet Ultra on Swiss German (SPC_R) and de/en/fr/it (VoxPopuli): Swiss German speech in,
  Standard German text out. CC-BY-4.0 (commercial use with attribution), like Ultra and v3.
- Route: a turn whose hint is `de` (the session is German, or this turn's partials were) decodes on it
  directly, one pass. A final the 0.6B wrote in German (or in Dutch, which counts as German) is decoded again
  on it; `/api/stt` then answers `"engine": "parakeet-swiss"` and `"first"` (the 0.6B's text). Partials are
  never decoded twice. Its English, French and Italian come out as heard, and the words decide the language.
- Measured on this host (loaded 10-core CPU, 4 threads), 12 ASGDTS clips (3.7-7.8 s, 17 dialect examples
  from the Flurin17 card, MIT) and 60 i4ds city sentences (40 Basel, 20 other, 2-4 s): WER 66.7% → 40.0%
  (ASGDTS), 44.6% → 36.5% (Basel), 61.7% → 50.3% (other dialects); decode p50 200 ms / 141 ms / 128 ms,
  max 427 ms. Details: Goldmine `BellBot/features/2026-12-05-german-swiss-german-goldmine.md`.
- Rejected: Whisper large-v3(-turbo) Swiss German fine-tunes (0.8-1.5B; several seconds per clip on this CPU;
  most are CC-BY-NC) and Flurin17's Parakeet Swiss German (CC-BY-NC, `.nemo`/GGUF only).
- `"swiss_dir"` (or `STT_SWISS_DIR`) points at another folder; `"swiss_dir": ""` turns the route off.

### Settings (`"stt"` in `twin.local.json`)

```json
"stt": {"engine": "parakeet", "model_dir": "~/path/to/sherpa-onnx-nemo-parakeet-tdt-0.6b-ultra-int8",
        "python": "~/path/to/venv-with-sherpa-onnx/bin/python", "provider": "cpu", "threads": 4}
```

- Every key is optional. `model_dir` and `python` are used as they are when set (no download over them);
  any NeMo transducer folder for sherpa-onnx works, e.g. v3 int8. `"engine"` only takes `"parakeet"`.
- `"provider": "webgpu"`: the GPU path below. `"cuda"` needs a GPU build of sherpa-onnx and your own `python`.
- `STT_ENGINE`, `STT_MODEL_DIR`, `STT_PYTHON`, `STT_PROVIDER`, `STT_THREADS` override them.
- To provision without starting the server: `python3 src/web-twin/voice_setup.py`.

### Parakeet on the GPU (`"provider": "webgpu"`, opt-in)

- Parakeet TDT 0.6B **v3** through [onnx-asr](https://github.com/istupakov/onnx-asr) on ONNX Runtime's
  WebGPU provider (Vulkan through Dawn; tested on an AMD Radeon 860M iGPU).
- The fp16 encoder runs on the GPU; the TDT decoder runs as int8 on the CPU (its 20–40 one-token steps
  cost more as GPU dispatches). int8 encoders have no WebGPU kernels, so they would bounce to the CPU.
- Files, pinned and sha256-checked: `visuall/parakeet-tdt-0.6b-v3-onnx-fp16` (encoder, 1.24 GB) and
  `istupakov/parakeet-tdt-0.6b-v3-onnx` (int8 decoder, config). Both CC-BY-4.0 exports of NVIDIA v3.
- Why v3 and not Ultra: Ultra is exported only in sherpa-onnx's layout, which onnx-asr does not read,
  and sherpa-onnx's Python wheel has no WebGPU provider.
- Venv: `.build-voice/parakeet-webgpu-venv` (`onnxruntime==1.32.0`, `onnxruntime-ep-webgpu==0.6.0`,
  `onnx-asr==0.12.0`, `numpy==2.5.5`). Worker: `parakeet_webgpu_worker.py`.
- If it cannot load (no GPU, no Vulkan), this server falls back to Parakeet Ultra on the CPU.

### Status

Everything runs in the background (`SpeechSetup` in `server.py`), so the server is usable immediately:
`/api/dev/status` (and `/api/config`) say `"stt": "preparing"`, with the step in `"sttDetail"`, until it
is done, then `true` with `"sttEngine"` (`parakeet-cpu` or `parakeet-webgpu`). `POST /api/stt` answers
503 with a human sentence while it is preparing. When Parakeet cannot be set up, `"stt"` is `false` with
the reason in `"sttDetail"`, and the page takes the guest's words by typing. `/api/stt`'s answer keeps
its shape: `text`, `language`, `segments` (always `[]` now), `latencyMs`.

## Live LLM

`ensure_llm()` does for the live model what `ensure_parakeet()` does for speech recognition: pinned
llama.cpp **b12977** for this OS/arch (the prebuilt release asset, sha256-pinned from the release;
a source build with cmake where no asset is pinned) and the pinned **Apertus Mini 1.5B Instruct
Q4_K_M** GGUF into `Models/` — 44 MB of binary, 980,773,984 bytes of weights, the same file and hash
`scripts/prepare-model.sh` fetches for the iPad. Measured on this laptop: 74 s and 337 s for two
first runs (the second on a slower link), 4.7 s for a later start — a hash check and a model load.

`--serve-llm` provisions, then `exec`s `llama-server` on `127.0.0.1:8799` (streaming, prompt
cache with `--cache-reuse 256`, one slot, 4096-token context, alias `apertus-mini-1.5b`). The demo
server (`src/server`) starts it by itself when neither `LLM_BASE_URL` nor `LLM_API_KEY` is
configured; run it here to try the endpoint alone:

```sh
python3 src/web-twin/voice_setup.py --serve-llm
```

A second invocation for the same port probes `/health` and exits instead of starting a rival.
`BELLBOT_LLM_SERVER` and `BELLBOT_LLM_MODEL` are used as they are when both are set;
`BELLBOT_LLM_PORT` moves the port.

## German voice

Kokoro has no German, so `/api/tts` with `"lang": "de"` uses a Piper voice (`piper_worker.py`):

- Model: `de_DE-thorsten-medium` (Piper 1.5, medium, 22,050 Hz, about 63 MB), from
  `rhasspy/piper-voices` at revision `0e65c26a`, sha256-pinned.
- Licence: CC0 dataset (Thorsten-Voice) and CC0 base model (rdh), so the whole chain is CC0.
- Fetch: automatic. The server fetches it once in the background into `.build-voice/models/piper/`
  (pinned revision and sha256 in `voice_setup.py`, `PIPER_DE`). An existing `Models/piper/` copy
  (`sh scripts/get-face-models.sh`) is still used. Before this, a host without `Models/piper/` had no German
  voice at all: German replies were silent ("Voice is off") or read by the English Kokoro voice.
- Runtime: the Kokoro Python environment is enough (onnxruntime, numpy, phonemizer, espeakng_loader).
  `PIPER_PYTHON` picks another one; `PIPER_MODEL` another `.onnx` (with its `.onnx.json` beside it).
- Speed here: about 0.1–0.4 s per sentence on 4 CPU threads.
- `/api/dev/status` and `/api/config` list the spoken languages in `"ttsLangs"`.

Alternatives (same licence check needed before switching):

- `de_DE-kerstin-medium`: female, Piper 1.5, CC0 data, fine-tuned from Hi-Fi TTS speaker 92 (CC BY 4.0).
  Matches Kokoro's female English/French/Italian voices better.
- `de_DE-thorsten-high`: Piper 1.0, about 6 s per sentence on this CPU, fine-tuned from lessac
  (Blizzard 2013 Lessac data, non-commercial licence), so not used.
- Swiss German: no Piper voice. `swordi/SwissDial-TTS` on Hugging Face is a VITS model trained on
  SwissDial; its licence and SwissDial's are not checked yet.

## Use

- **Scenario → Run** plays a scripted guest: happy path, unsure → question → pass, fail → ID card, three strikes.
- **Manual**: "Guest walks up", then type (Enter) or **Talk**, then press the mock sensor buttons.
- **Debug** shows the step log, every Apertus request and raw reply with latency, the verdict,
  C1 reason codes (authoritative) next to the model's (advisory), and the strike counter.
- **New visit** (header) is the operator action that clears the strike counter for the stay.
  **Reset** only restarts the flow on screen: it never touches the counter.

## Strike counter

The counter is keyed by booking reference and stored on disk, not in the page and not in the
server process. `ATTEMPTS_FILE` (in `twin.local.json`, or the environment) chooses the file;
the default is `src/web-twin/attempts.store.json`, which is git-ignored.

What clears it:

- **New visit** for that stay — the explicit operator action (`op: "newVisit"`, or the legacy
  `op: "reset"`), for example before showing the demo to the next colleague.
- Opening a **different booking reference**. The twin serves one guest at a time, so any
  operation naming another reference drops the stale counters.

What does **not** clear it: reloading the page, restarting the server, pressing **Reset**,
a successful check-in, a retry, or a duplicate request. Sticky `noMatch` stays sticky across
all of those; only the two actions above clear it.

Every mutation (`record`, `newVisit`) carries a `requestId` and is exactly-once: the applied
ids and the response each produced are persisted (bounded to the last 200), so a retried POST
or a duplicated tap returns the same result instead of counting a second strike. `record`
stops counting at three; `blocked` is true once the stay is at three strikes or has a sticky
`noMatch`. `get` never clears anything.

## What differs from the contract

- The C2 question is written "for staff"; at night there is no staff, so BellBot asks it to the guest.
  The guest's words never reach the model: the server checks the answer against the stay
  (room, booking reference, name, date of birth) and sends only that outcome as one more fact.
- For a non-English guest the system prompt gets one extra line: "Write the question in <language>."
- Keera is a vLLM gateway: the grammar goes in `structured_outputs.grammar`, not llama.cpp's `grammar`.
