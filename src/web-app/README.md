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

- From the repository root, run `cd src/server && pnpm install && node src/index.ts`, then open
  <http://127.0.0.1:8791/>. That server serves this page, answers the bridge table, owns the durable
  visit state and runs the concierge; it is the only way to run the demo
  ([src/server/README.md](../server/README.md)). With no Keera key it provisions the live model on
  the first start (pinned llama.cpp b12977 + Apertus Mini 1.5B, about 1 GB and 5–6 minutes), serves
  it on `127.0.0.1:8799`, and `/api/dev/status` says `"llm": "preparing"` until it is ready. An
  `LLM_API_KEY` keeps Keera (70B), and an explicit `LLM_BASE_URL` wins.
- `?tablet=1` opens the guest tablet at start.
- **Talk** asks for the real microphone, as on the iPad: the browser's permission prompt appears and the level meter follows the live input. A refused permission is reported, never replaced by a silent mock.
- **Speech-to-text is a URL now.** The server does not build whisper. Set `BELLBOT_STT_URL` to a
  running whisper-server and `POST /api/stt` proxies to it; with no URL the status says `"stt": false`
  and the page takes the guest's words by typing. To provision whisper.cpp by hand, run
  `python3 src/web-twin/voice_setup.py` (it downloads, builds and caches under `.build-voice/`), start
  the `whisper-server` it prints, and point `BELLBOT_STT_URL` at it. `WHISPER_SERVER` and
  `WHISPER_MODEL` in `src/web-twin/twin.local.json` configure the *twin*, which still has its own
  server.
- Live places, directions, the map and BellBot's area answers run on OpenStreetMap by default, with no key (`MAPS_PROVIDER=osm`): places from Nominatim, with OSM opening hours (`src/server/src/maps/osm.ts`, `opening-hours.ts`); walking, cycling and driving routes from OSRM on the FOSSGIS servers; trams, buses and trains from the Swiss open timetable API (transport.opendata.ch); map tiles from OpenStreetMap, fetched by the server (`maps/tiles.ts`). These public services ask for light use: the server caches every answer and spaces Nominatim calls one a second. To self-host, point `MAPS_NOMINATIM_URL`, `MAPS_OSRM_URL`, `MAPS_TRANSIT_URL` or `MAPS_TILE_URL` at your own instances; `MAPS_USER_AGENT` names the client. The hotel's location is FHNW Campus Dreispitz (`src/server/src/maps/google.ts`, `HOTEL`).
- To use Google instead, set `MAPS_PROVIDER=google` and `GOOGLE_MAPS_SERVER_KEY` in the repo-root `.env` (a key restricted to **Places API (New)** and **Routes API**; the page never sees it). The server keeps every SKU under Google's free monthly cap (`src/server/src/maps/budget.ts`; counts in `src/server/maps-usage.json`): Text Search Pro 4,000, Text Search Enterprise 800, Compute Routes Essentials 8,000; override with `MAPS_CAP_*`. The map itself stays on OpenStreetMap tiles.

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
- `e2e` (default): finish the turn and print the guest's line and BellBot's reply. Needs `"stt": true` and `"llm": true` on that server (see `/api/dev/status`); without a transcriber the script prints the app's explanation instead.

Exit code 0 means the phase's expectations held; `--json` prints the whole report.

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
