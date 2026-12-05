# BellBot web UI

The iPad app's screens as a web page: develop in any browser, run on the iPad inside the native app.

## Architecture

```
 browser (dev)                               iPad (native app)
 ─────────────                               ─────────────────
 index.html + js/app.js  ← same files →      index.html + js/app.js   (bundled, file://)
        │ window.bellbotNative (js/bridge.js)        │
        ▼                                            ▼
 js/dev-backend.js                           WKScriptMessageHandlerWithReply "bellbotNative"
   mock sensors (ID, face, depth)              Sources/Concierge/Hybrid/ (HybridRootView, HybridBridge)
   → dev server (src/web-twin)                 → existing services: DepthScanner / ARKit, PassportAssessmentSession,
     Keera key stays server-side                  SignedHotelID, ReservationStore, WayfinderRouter, KeeraClient,
     open voices (Kokoro, Piper), Parakeet        ApertusEngine (llama.cpp), WayfinderVoice, VoiceBench, Keychain
```

- The lobby is `src/robot-sim` in a frame, under the screens, as in `LobbyGuestExperience`.
- Camera preview: native. The page reserves `#scanPreview` and sends its rectangle (`face.preview`);
  the app draws `ScanPreview` over the web view there. No frames reach the page.

## Run in a browser

- From the repository root, run `cd src/server && pnpm install && node src/index.ts`, then open
  <http://127.0.0.1:8791/>. That server serves this page, answers the bridge table, owns the durable
  visit state and runs the concierge; it is the only way to run the demo
  ([src/server/README.md](../server/README.md)). With no Keera key it provisions the live model on
  the first start (pinned llama.cpp b12977 + Apertus Mini 1.5B, about 1 GB and 5–6 minutes), serves
  it on `127.0.0.1:8799`, and `/api/dev/status` says `"llm": "preparing"` until it is ready. An
  `LLM_API_KEY` keeps Keera (70B), and an explicit `LLM_BASE_URL` wins.
- <http://127.0.0.1:8791/web-app/> is the full demo: the 3D lobby, BellBot's live screen and voice.
  The 3D/2D switch (bottom left: "Third person view" / "Robot screen") is always there. URL flags are
  optional overrides: `?view=2d` or `?view=3d` picks the first view (default 3D; the iPad and reduced
  motion start in 2D), `?tablet=1` hides the yellow dev buttons except Add guest, which is always
  there (the menu's "Toggle browser preview tools" brings the rest back), `?audiodebug=1` traces every
  clip and keeps what was played.
- <http://127.0.0.1:8791/web-app/enroll.html> is the operator's enrollment page, for a phone or laptop
  at the event: it starts no model, microphone, camera or 3D scene. It lists the guests (name, booking
  code, nights, face enrolled), adds one (name required; an empty code becomes ML-xxxx) and removes
  one, through the same `operator.demoGuests` / `addDemoGuest` / `removeDemoGuest` methods as Add guest
  and Operator setup, so the guest is in the server's directory for every tab and for voice check-in.
  After adding, it shows the code big ("your code is ML-4821, or just say your name") and the guest's
  demo ID card (QR) for the ID step.
- **Talk** asks for the real microphone, as on the iPad: the browser's permission prompt appears and the level meter follows the live input. A refused permission is reported, never replaced by a silent mock.
- **Nobody touches the kiosk to start the microphone.** The camera look that already runs every 400 ms
  (face.recognize, YuNet keypoints) *is* the gesture: a face turned to the screen opens the visitor chat
  and the microphone with it, and a chat that is already open goes from idle to listening. Nobody in view
  for 8 s (the same DEPARTURE_MS the departure uses) and the microphone goes back to idle with its stream
  closed; the next face arms it again. The tap-to-start path stays only as a fallback for a browser that
  refuses a microphone before any gesture, and it is never something the guest is asked for.
- **No gesture, no autoplay flag.** Measured on 2026-12-05 in Helium (Chromium) `--headless=new` with fake
  media and **without** `--autoplay-policy=no-user-gesture-required`, at `http://127.0.0.1:8903/web-app/`,
  with `navigator.userActivation.hasBeenActive === false` for the whole run (page reads over CDP with
  `userGesture: false`; a Playwright `page.evaluate` or `page.screenshot` grants activation and hides this):
  - `getUserMedia` (granted permission) resolves without a gesture: camera and microphone need no tap.
  - An `AudioContext` made before any capture is **suspended** and `resume()` does nothing; a click and a
    reload do not carry activation over (localStorage cannot either).
  - Once any `getUserMedia` has resolved, Chromium exempts the capturing document: `resume()` works,
    new contexts start `running`, and `<audio>.play()` with sound resolves, even after the stream stops.
    The arrival camera opens at load, so the dev backend resumes the reply voice's context right then
    (`captureUnlocksAudio`), and the VAD's context, made after the microphone opens, starts running.
  - So the ready bar's Voice row says "starts with the camera" until then, and nobody is asked to tap.
  - Still recommended for a real kiosk: launch with `--autoplay-policy=no-user-gesture-required` and allow
    camera and microphone for the origin once (Chromium keeps the decision per origin). It covers a
    browser whose camera is off or denied, where the capture exemption never applies.
- **Speech goes through the speech server.** `src/web-twin/server.py` hosts the open voices and
  speech recognition; this server proxies `/api/tts` and `/api/stt` to it and reads its
  `/api/config` for `/api/dev/status` (`ttsLangs`, `stt`, `sttDetail`, `sttEngine`). Start it on its
  own port and set `BELLBOT_SPEECH_URL` (or `BELLBOT_TTS_URL` / `BELLBOT_STT_URL` separately):

  ```sh
  python3 src/web-twin/server.py --port 8796 &
  cd src/server && BELLBOT_SPEECH_URL=http://127.0.0.1:8796 node src/index.ts
  ```

  Without it the status says `"stt": false` and the page takes the guest's words by typing.
- **Speech-to-text needs no configuration.** On first use the speech server provisions Parakeet TDT 0.6B Ultra int8 (Moondream's post-training of NVIDIA Parakeet v3, both CC-BY-4.0; sherpa-onnx export) in the background: a venv with pinned `sherpa-onnx` wheels and the pinned, sha256-checked model (about 670 MB), both in the git-ignored `.build-voice/`. `/api/dev/status` reports `"stt": "preparing"` with the step in `"sttDetail"` until that finishes, and `POST /api/stt` answers 503 with a human sentence meanwhile, so the page says it is still setting itself up instead of pretending. Then `"sttEngine"` says what runs (`parakeet-cpu` or `parakeet-webgpu`).
  - Prerequisites: `python3` with `venv` and `pip`, and `ffmpeg` for recordings that are not 16 kHz mono WAV.
  - Parakeet is the only engine. If it cannot be set up, `"stt"` is `false` with the reason in `"sttDetail"`, and the page takes the guest's words by typing.
  - Optional GPU path: `"stt": {"provider": "webgpu"}` (Parakeet v3 fp16 on ONNX Runtime WebGPU). Settings and licences: [web twin README](../web-twin/README.md#speech-recognition). To warm the cache without starting the server: `python3 src/web-twin/voice_setup.py`.
- **Voices are open weights only.** Kokoro (en/fr/it/es/pt) and Piper's `de_DE-thorsten-medium` for German (run `sh scripts/get-face-models.sh` once to fetch it into `Models/piper/`). The browser's own voice (`speechSynthesis`) is never used: without a server voice for the language the reply is text only, with one quiet note. Details: [web twin README](../web-twin/README.md#german-voice).
- Live places, directions, the map and BellBot's area answers run on OpenStreetMap by default, with no key (`MAPS_PROVIDER=osm`): places from Nominatim, with OSM opening hours (`src/server/src/maps/osm.ts`, `opening-hours.ts`); walking, cycling and driving routes from OSRM on the FOSSGIS servers; trams, buses and trains from the Swiss open timetable API (transport.opendata.ch); map tiles from OpenStreetMap, fetched by the server (`maps/tiles.ts`). These public services ask for light use: the server caches every answer and spaces Nominatim calls one a second. To self-host, point `MAPS_NOMINATIM_URL`, `MAPS_OSRM_URL`, `MAPS_TRANSIT_URL` or `MAPS_TILE_URL` at your own instances; `MAPS_USER_AGENT` names the client. The hotel's location is FHNW Campus Dreispitz (`src/server/src/maps/google.ts`, `HOTEL`).
- To use Google instead, set `MAPS_PROVIDER=google` and `GOOGLE_MAPS_SERVER_KEY` in the repo-root `.env` (a key restricted to **Places API (New)** and **Routes API**; the page never sees it). The server keeps every SKU under Google's free monthly cap (`src/server/src/maps/budget.ts`; counts in `src/server/maps-usage.json`): Text Search Pro 4,000, Text Search Enterprise 800, Compute Routes Essentials 8,000; override with `MAPS_CAP_*`. The map itself stays on OpenStreetMap tiles.

## Camera director

In the browser demo the view follows what BellBot's screen shows (`VIEW_FOR` and `director` in `js/app.js`). One table maps the screen kind to a view; nothing else picks a view.

| Screen kind (`directorKind()`) | View |
|---|---|
| `lobby` (BellBot's face: idle, greeting) | `lobby3d` |
| `concierge` (the chat: small talk, captions in the HUD) | `lobby3d` |
| `arrival` (check-in steps: stay, ID, face) | `screen2d` |
| `dash` (the stay after check-in) | `screen2d` |
| `sheet` (stay or booking review, car ride review, map, places, history) | `screen2d` |
| `indoor:offer` (floor plan, "Take me there") | `screen2d` |
| `indoor:walking` (walking to reception, show the way, to the key desk) | `follow3d` |
| `indoor:arrived` ("Here is…", "Your key for room 214") | `screen2d` |
| `key:printing` (the desk encoder writes the card) | `follow3d` |
| `key:ready` (key status) | `screen2d` |
| `setup` (operator form) | no change |

- States: `lobby3d | zoomingIn | screen2d | zoomingOut | follow3d`. `screen2d`: the camera dollies into the tablet (800 ms, ease in-out) and a still of the screen crossfades into the 2D Robot screen; the reverse flies out. `follow3d` flies out without the observer shot, so the escort keeps its framing (`flyTo('follow')` in robot-sim). Reduced motion cuts.
- Only the screen and the open sheet count: chat lines, captions, progress and the HUD never move the camera. A new kind must hold 300 ms and a view holds at least 1.5 s.
- Manual override: tapping the switch (or the tablet in 3D) wins until the screen kind changes. `?view=` counts as the operator's choice for the first screen; `?director=off` disables it.
- iPad: off. The device is the robot screen (2D only).
- Every transition is traced as `ui.director` `{from, to, why, kind}`; `--phase checkin --frames <dir>` films each one (8 frames over ~1.2 s).

## Check voice in a browser

`scripts/check-browser-voice.mjs` drives the real page in a Chromium-family browser with a fake microphone that plays a WAV, and checks what the app did with it:

```sh
curl -sSLo jfk.wav https://raw.githubusercontent.com/ggerganov/whisper.cpp/master/samples/jfk.wav
BELLBOT_BROWSER=/usr/bin/helium-browser PLAYWRIGHT_MODULE=/path/to/playwright \
  node scripts/check-browser-voice.mjs --port 8791 --wav jfk.wav --phase e2e
```

- `permission`: with a face in front of the fake camera the page opens the microphone on its own; with nobody in view it reports the microphone as `prompt` and asks for nothing.
- `refusal`: a refused microphone is reported to the guest, and nothing pretends to record.
- `capture`: the level meter follows the input the browser is given.
- `e2e` (default): finish the turn and print the guest's line and BellBot's reply. Needs `"stt": true` and `"llm": true` on that server (see `/api/dev/status`); without a transcriber the script prints the app's explanation instead.

Exit code 0 means the phase's expectations held; `--json` prints the whole report.

The synthetic drivers replay a guest without a microphone fixture: `scripts/synth-drive.mjs` posts scripted turns to `/api/dev/answer` and records the decision, timings and reply verbatim (`--out report.json`), `scripts/synth-stt-probe.mjs` posts speech synthesized by the web twin to `/api/stt` (heard text, language, engine, ms), and `scripts/synth-screens.mjs` photographs the ready lobby headlessly at 1180x820 and 1366x1024 into `--out <dir>`.

## Enable on the iPad

- Select **Build with web UI** on the shared iPad build server to install **BellBot Web** alongside **BellBot**. To try the web interface inside the native app, enable **Operator setup → Use web UI**. Xcode launches also accept `-BellBotWebUI YES`.
- The native build selects SwiftUI on first launch. Both builds remember the operator's interface preference.
- Xcode: `src/web-app` is a folder reference (blue folder) in Copy Bundle Resources, like `src/robot-sim`.

## Durable backend (same origin, part of the server)

The attempt records and the stay ledger live in the server that serves this page
([`src/server`](../server/README.md)), on `@earendil-works/pi-durable` 1.8.0 and one SQLite file it
also runs the concierge on. The dev backend probes `/durable/status` at load, delegates
`gate.load`, `gate.startNewArrival`, `arrival.lookup`, `arrival.confirm`, `face.begin`,
`stay.snapshot`, `stay.propose`, `stay.confirm` and `session.end` when it answers, and keeps using
localStorage when it does not. `app.info.durable.live` and the last line of the dev controls panel
say which one is live (`durable: node` or `durable: local`), so a stale localStorage cannot stand in
for a server that is down. There is no second process and no port to forward: the page's own origin
answers `/durable/*`, which is what the CSP's `connect-src 'self'` allows. `?durable=<url>` points the
page at another process, which needs that origin in the CSP.

## Bridge API

- Full method and event table: [BRIDGE.md](BRIDGE.md).
- `bellbotNative.call(method, args)` → Promise; `bellbotNative.on(event, fn)`.
- Guest verification attempts (three strikes, sticky `noMatch`, exactly-once) are declared in
  [BRIDGE.md](BRIDGE.md#guest-verification-attempts); `js/attempts.js` holds the rules, the dev backend only stores them.
  The rules are exercised live by `tools/e2e.sh` at the repository root; there are no unit tests.

## Native vs web

- Web: every screen, layout, text, state machine of the screens, the face canvas, the map plan.
- Native: camera, ARKit/TrueDepth, Vision, Core ML, llama.cpp, speech, Keychain, files, device-owner prompts,
  `LocalModelTestView` and `VoiceBenchView` (shown as native sheets).

## Design

- Same colours, type scale and spacing as the SwiftUI views.
- Open replacements: Inter, Source Serif 4, JetBrains Mono (OFL, `fonts/`), Lucide icons (ISC, `js/icons.js`).
- Own simple dialogs, sheets, menus and steppers instead of system alerts, sheets, pickers and navigation bars.

## Untested

- Nothing here has run on an iPad yet: the native bridge, the preview overlay, the frame in `file://`.
- If the page cannot reach the lobby frame directly, it falls back to `lobby.call`; if that fails, the lobby image shows.
