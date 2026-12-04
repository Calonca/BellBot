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

## Enable on the iPad

- Select **Build with web UI** on the shared iPad build server, or enable **Operator setup → Use web UI** on an existing installation. Xcode launches also accept `-BellBotWebUI YES`.
- The native build selects SwiftUI on first launch. Both builds remember the operator's interface preference.
- Xcode: `src/web-app` is a folder reference (blue folder) in Copy Bundle Resources, like `src/robot-sim`.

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
