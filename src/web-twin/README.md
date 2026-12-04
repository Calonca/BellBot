# BellBot web twin

A browser twin of the iPad app for testing the **night identity check conversation** without an iPad.

- Left: the iPad screen (face, panels). Right: the 3D lobby (`src/robot-sim`), driven through `window.bellbot`.
- Flow: idle → greet → listen → verify face → Apertus question + answer → result → escort → good night,
  or result → sorry → ID card at the desk.
- Apertus runs the C2 assessment from `docs/c2-identity-assessment.md`: same system prompt, same grammar
  (`docs/identity-assessment.gbnf`), strict parser, `mayCheckIn` gate in code, three strikes, sticky `noMatch`.
- Face match and liveness are **mocked** with buttons. The document read (C1a) is a fixed fictional fixture.

## Run

```sh
cp src/web-twin/twin.example.json src/web-twin/twin.local.json   # fill in paths; git-ignored
python3 src/web-twin/server.py                                   # http://localhost:8790/
```

- `LLM_API_KEY` comes from the environment or from the `.env` named by `LLM_ENV_FILE`.
  It stays in the server process: never sent to the browser, never logged.
- Kokoro (voice) and whisper.cpp (push-to-talk) are optional. Without them: text only, typing only.
- Kokoro has no German voice: German lines are shown as text.

## Use

- **Scenario → Run** plays a scripted guest: happy path, unsure → question → pass, fail → ID card, three strikes.
- **Manual**: "Guest walks up", then type (Enter) or **Talk**, then press the mock sensor buttons.
- **Debug** shows the step log, every Apertus request and raw reply with latency, the verdict,
  C1 reason codes (authoritative) next to the model's (advisory), and the strike counter.

## What differs from the contract

- The C2 question is written "for staff"; at night there is no staff, so BellBot asks it to the guest.
  The guest's words never reach the model: the server checks the answer against the stay
  (room, booking reference, name, date of birth) and sends only that outcome as one more fact.
- For a non-English guest the system prompt gets one extra line: "Write the question in <language>."
- Keera is a vLLM gateway: the grammar goes in `structured_outputs.grammar`, not llama.cpp's `grammar`.
