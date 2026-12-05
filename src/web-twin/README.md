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
- Optional voice (Kokoro, CPU) and push-to-talk (whisper.cpp + ffmpeg). Kokoro still needs paths
  (`twin.example.json` copied to the git-ignored `twin.local.json`); whisper does not, when this server
  is reached through the demo server (`src/server`) — see "Whisper" below. Without Kokoro: text only.
- Chrome or Firefox; the lobby needs WebGL.
- Kokoro has no German voice: German lines are shown as text.

## Whisper

The web app's demo server (`src/server`) no longer provisions whisper: it proxies `POST /api/stt`
to `BELLBOT_STT_URL`, and expects that transcriber to be there. Provisioning whisper.cpp for it by
hand, which is what this server's own `--voice` path always did, is `voice_setup.py`. The
provisioning itself is unchanged:

- downloads whisper.cpp v1.8.2 (sha256-pinned) and builds only `whisper-server` with cmake,
- fetches the app's own pinned `ggml-tiny.en-q5_1.bin` into `Models/` — the same file and place as
  `scripts/prepare-speech.sh` uses for the iPad,
- caches both under `.build-voice/` (git-ignored, with the compiler output in `.build-voice/build.log`).

The whole first run is bounded at 30 minutes (`.build-voice` holds the source, the tarball and the
binary, so later runs only check the cache). On a slow link it is the model download that takes the time.

Run it once with `python3 src/web-twin/voice_setup.py`; it downloads, builds and caches under
`.build-voice/`, provisions the live model too (below), and prints the paths. The `"preparing"` state, and the progress it reported, went with
the deleted `src/web-app/dev_server.py`: the demo server answers `"stt": false` with the reason until
`BELLBOT_STT_URL` names a running `whisper-server`.

The one prerequisite set is honest: a C/C++ toolchain and `cmake` (`ffmpeg` is already needed to
convert the browser's recording). Without them `/api/dev/status` reports `"stt": false` with the reason
in `"sttDetail"` — `cmake is not installed`, `no C/C++ compiler is installed`, or
`the compiler failed, see .build-voice/build.log` — and the page takes the guest's words by typing.

`WHISPER_SERVER` and `WHISPER_MODEL` (environment or `twin.local.json`) are used as they are when both
are set, and skip the provisioning. Running this server on its own needs them: `twin.example.json`
stays valid, and the demo server reaches the same transcriber through `BELLBOT_STT_URL`.

## Live LLM

`ensure_llm()` does for the live model what `ensure_whisper()` does for speech recognition: pinned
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
