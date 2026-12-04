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
- Optional voice (Kokoro, CPU) and push-to-talk (whisper.cpp + ffmpeg): copy `twin.example.json`
  to `twin.local.json` (git-ignored) and fill in the paths. Without them: text only, typing only.
- Chrome or Firefox; the lobby needs WebGL.
- Tests: `python3 -m unittest discover src/web-twin` (standard library, no key needed).
- Kokoro has no German voice: German lines are shown as text.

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
