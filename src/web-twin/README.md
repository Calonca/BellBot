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
- Push-to-talk (whisper.cpp + ffmpeg) and the Kokoro voice (CPU). Neither needs configuration when
  this server is reached through `src/web-app/dev_server.py`, which provisions both — see "Whisper"
  and "Kokoro" below. Run on its own, this server still takes their paths from the environment or
  `twin.local.json`; `twin.example.json` lists the overrides. Without Kokoro: text only.
- Chrome or Firefox; the lobby needs WebGL.
- Tests: `python3 -m unittest discover src/web-twin` (standard library, no key needed).
- Kokoro has no German voice: German lines are shown as text.

## Whisper

The web app's dev server provisions whisper.cpp by itself on first use, so a fresh clone transcribes
with no configuration file and no environment variables:

- downloads whisper.cpp v1.8.2 (sha256-pinned) and builds only `whisper-server` with cmake,
- fetches the app's own pinned `ggml-tiny.en-q5_1.bin` into `Models/` — the same file and place as
  `scripts/prepare-speech.sh` uses for the iPad,
- caches both under `.build-voice/` (git-ignored, with the compiler output in `.build-voice/build.log`).

The whole first run is bounded at 30 minutes (`.build-voice` holds the source, the tarball and the
binary, so later runs only check the cache). On a slow link it is the model download that takes the time.

The download and build run in the background, so the server is usable immediately: `/api/dev/status`
says `"stt": "preparing"` until it is done, then `true`, and `POST /api/stt` answers 503 with a human
sentence while it is still preparing. To warm the cache without starting the server, run
`python3 src/web-twin/voice_setup.py`.

The one prerequisite set is honest: a C/C++ toolchain and `cmake` (`ffmpeg` is already needed to
convert the browser's recording). Without them `/api/dev/status` reports `"stt": false` with the reason
in `"sttDetail"` — `cmake is not installed`, `no C/C++ compiler is installed`, or
`the compiler failed, see .build-voice/build.log` — and the page takes the guest's words by typing.

`WHISPER_SERVER` and `WHISPER_MODEL` (environment or `twin.local.json`) are used as they are when both
are set, and skip the provisioning. Running this server on its own, without the dev server, still needs
them: `twin.example.json` stays valid but is no longer required for the web app.

## Kokoro

The hotel voice is provisioned by the dev server too, so a fresh clone speaks with no configuration:

- creates a venv at `.build-voice/kokoro-venv` and installs `kokoro-onnx` 0.4.7 with its whole
  dependency set pinned by version in `voice_setup.py` (31 pins: `onnxruntime==1.32.0`,
  `numpy==2.5.5`, `espeakng-loader==0.2.4`, `phonemizer-fork==3.3.1`, and the rest of the closure),
- downloads the two Kokoro v1.0 int8 weights into `Models/`: `kokoro-v1.0.int8.onnx` (92,361,271 bytes,
  sha256 `6e742170…`) and `voices-v1.0.bin` (28,214,398 bytes, sha256 `bca610b8…`), each written
  `.part` then renamed and refused if either value differs,
- caches the interpreter in `.build-voice/` and the weights in `Models/` (both git-ignored), recording the
  pin digest last so a second start is a no-op.

Those are the kokoro-onnx release assets its own README points at — the pair `kokoro_worker.py` loads —
and they are not byte-identical to the sherpa-onnx export the iPad pins in
`Sources/Concierge/VoiceBench/VoiceModelFiles.swift` (that `voices.bin` is 28,200,960 bytes with another
hash), so the hashes here are of what this repo downloads.

The venv is built in the background: `/api/dev/status` says `"tts": "preparing"` until it is ready, then
`true`, and `POST /api/tts` answers 503 with a human sentence meanwhile. The one prerequisite set is
`python3 -m venv` and a network; nothing is compiled. Without them the reason is in `"ttsDetail"`.

`KOKORO_PYTHON`, `KOKORO_MODEL` and `KOKORO_VOICES` (environment or `twin.local.json`) are optional
overrides: all three when set, none otherwise. Running this server on its own, without the dev server,
needs them — as before.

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
