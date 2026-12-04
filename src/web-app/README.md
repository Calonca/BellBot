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
     Kokoro voice, optional Whisper               ApertusEngine (llama.cpp), WayfinderVoice, VoiceBench, Keychain
```

- The lobby is `src/robot-sim` in a frame, under the screens, as in `LobbyGuestExperience`.
- Camera preview: native. The page reserves `#scanPreview` and sends its rectangle (`face.preview`);
  the app draws `ScanPreview` over the web view there. No frames reach the page.

## Run in a browser

- From the repository root, run `python3 src/web-app/dev_server.py`, then open the printed URL.
- `?tablet=1` opens the guest tablet at start.
- **Talk** asks for the real microphone, as on the iPad: the browser's permission prompt appears and the level meter follows the live input. A refused permission is reported, never replaced by a silent mock.
- **Speech-to-text needs no configuration.** On first use the dev server provisions whisper itself, in the background: it downloads whisper.cpp v1.8.2, builds only `whisper-server` with cmake, and fetches the app's own pinned `ggml-tiny.en-q5_1.bin` into `Models/` (the same file `scripts/prepare-speech.sh` uses for the iPad). The cache is `.build-voice/`; both locations are git-ignored. `/api/dev/status` reports `"stt": "preparing"` until that finishes, and `POST /api/stt` answers 503 with a human sentence meanwhile, so the page says it is still setting itself up instead of pretending.
  - Prerequisites: a C/C++ toolchain, `cmake` and `ffmpeg` (the twin already needs ffmpeg to convert the recording). Without them the dev server says why in `"sttDetail"` (`cmake is not installed`, or `the compiler failed, see .build-voice/build.log`), and the recording stays on the computer while the app takes the words by typing.
  - `WHISPER_SERVER` and `WHISPER_MODEL` (environment or `src/web-twin/twin.local.json`) are still honoured when both are set, and skip the provisioning entirely; neither is required. To warm the cache without starting the server: `python3 src/web-twin/voice_setup.py`.
- **The hotel voice needs no configuration either.** The same background start creates a venv at `.build-voice/kokoro-venv` with `kokoro-onnx` and its whole dependency set pinned by version, and downloads the two Kokoro v1.0 int8 weights into `Models/` (`kokoro-v1.0.int8.onnx`, `voices-v1.0.bin`), each checked against a pinned sha256 and length. That is about 230 MB of venv and 115 MB of weights, once; later starts only check the cache (under a second). `/api/dev/status` reports `"tts": "preparing"` until it finishes, then `true`, and `POST /api/tts` answers 503 with a human sentence meanwhile.
  - Prerequisites: `python3 -m venv` and a network. Nothing is compiled. Without them the reason is in `"ttsDetail"`; with them, a fresh clone speaks without `twin.local.json`.
  - `KOKORO_PYTHON`, `KOKORO_MODEL` and `KOKORO_VOICES` (environment or `src/web-twin/twin.local.json`) are optional overrides: set all three to use your own; set none to use what the dev server provisions.
- For Google Maps, set `GOOGLE_MAPS_BROWSER_KEY` in the server environment or repository-root `.env` and restart the dev server. Use a browser key restricted to the Maps JavaScript API and Routes API, with website referrers for the origins you serve, such as `http://localhost:8791/*` and `http://127.0.0.1:8791/*`. The browser receives this key from `/api/maps/config`.

## Check voice in a browser

`scripts/check-browser-voice.mjs` drives the real page in a Chromium-family browser with a fake microphone that plays a WAV, and checks what the app did with it:

```sh
curl -sSLo jfk.wav https://raw.githubusercontent.com/ggerganov/whisper.cpp/master/samples/jfk.wav
BELLBOT_BROWSER=/usr/bin/helium-browser PLAYWRIGHT_MODULE=/path/to/playwright \
  node scripts/check-browser-voice.mjs --port 8791 --wav jfk.wav --phase e2e
```

- `permission`: the page reports the microphone as `prompt` and asks for nothing until **Talk** is pressed.
- `refusal`: a refused microphone is reported to the guest, and nothing pretends to record.
- `capture`: the level meter follows the input the browser is given.
- `e2e` (default): finish the turn and print the guest's line and BellBot's reply. Needs `"stt": true` and `"llm": true` on that dev server (see `/api/dev/status`); without a transcriber the script prints the app's explanation instead.

Exit code 0 means the phase's expectations held; `--json` prints the whole report.

## Enable on the iPad

- Select **Build with web UI** on the shared iPad build server to install **BellBot Web** alongside **BellBot**. To try the web interface inside the native app, enable **Operator setup → Use web UI**. Xcode launches also accept `-BellBotWebUI YES`.
- The native build selects SwiftUI on first launch. Both builds remember the operator's interface preference.
- Xcode: `src/web-app` is a folder reference (blue folder) in Copy Bundle Resources, like `src/robot-sim`.

## Durable backend (optional)

The attempt records and the stay ledger can live in a small Node service instead of localStorage:
[`src/web-durable/`](../web-durable/README.md), on `@earendil-works/pi-durable` 1.8.0 and one SQLite
file. Start it with `cd src/web-durable && pnpm install && node server.mjs` (127.0.0.1:8792); the dev
backend probes it at load, delegates `gate.load`, `gate.startNewArrival`, `arrival.lookup`,
`arrival.confirm`, `face.begin`, `stay.snapshot`, `stay.propose`, `stay.confirm` and `session.end`
when it answers, and keeps using localStorage when it does not. `app.info.durable.live` and the last
line of the dev controls panel say which one is live (`durable: node` or `durable: local`), so a
stale localStorage cannot stand in for a service that is down. Nothing to install if you do not want
it: with the service absent the page behaves exactly as before. This server proxies `/durable/*` to
it, so the page stays on one origin and the CSP's `connect-src 'self'` is enough; `?durable=<url>` points
the page at a different service directly, which needs that origin in the CSP.

## Bridge API

- Full method and event table: [BRIDGE.md](BRIDGE.md).
- `bellbotNative.call(method, args)` → Promise; `bellbotNative.on(event, fn)`.
- Guest verification attempts (three strikes, sticky `noMatch`, exactly-once) are declared in
  [BRIDGE.md](BRIDGE.md#guest-verification-attempts); `js/attempts.js` holds the rules, the dev backend only stores them.
  Tests: `node --test src/web-app/js/attempts.test.mjs`.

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
