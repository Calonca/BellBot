# Hybrid web UI (native side)

The web UI (`src/web-app/`) runs in a `WKWebView` and calls the app through `window.bellbotNative`.
Contract: `src/web-app/BRIDGE.md`. Default stays the native SwiftUI UI.

## Files

- `HybridSwitch.swift`: the on/off setting, bundle paths, `.hybridWebUI(engine:)` (one line in `HotelConciergeApp`).
- `HybridRootView.swift`: web view, native scan preview overlay, alert.
- `HybridBridge.swift`: message handler, events, method → service mapping, lobby frame relay.
- `HybridArrival.swift`: `PassportCheckInView`'s arrival logic without its screen, camera and file picker.

## Enable

- Launch argument `-BellBotWebUI YES` (Xcode scheme → Arguments), or user default `BellBotWebUI = true`.
- The web UI's Operator setup → "Use web UI" off writes `false` and returns to SwiftUI (until the next launch with the argument).

## Mapping

| Method | Swift |
|---|---|
| `gate.*`, `face.begin/cancel` | `DepthScanner` (from `DepthGate.swift`, now internal instead of private) |
| `face.preview` | `ScanPreview(feed: scanner.feed)` over the page |
| `arrival.lookup` | `AppGuestDirectory.lookup` + `DepthScanner.returning` |
| `arrival.scanID` | `FrontDocumentCamera` presented natively, then `SignedStayStore` + `PassportAssessmentSession.read` |
| `arrival.chooseSignedID`, `presentStagedID` | `UIDocumentPickerViewController` / staged file → `SignedHotelID.verify` |
| `arrival.confirm` | `PassportAssessmentSession.confirm` → `DepthScanner.confirmCheckIn` |
| `stay.*` | `ReservationStore` (same file as the native session: Application Support/LocalGuestDemo) |
| `models.*` | `BellBotModel`, `BellBotCatalog.shared` |
| `concierge.route` | `WayfinderRouter().route` (Keera or local `ApertusEngine`) |
| `concierge.classify` | `KeeraClient().classify` or `ApertusEngine.classify` |
| `voice.*` | `WayfinderVoice` (OfflineSpeech / Whisper, or the hotel speech service) |
| `operator.setWebUI` | `HybridUISetting` |
| `lobby.call` / `lobby.event` | `window.bellbot` in the robot-sim frame (allow-list) |

## Threading

- `HybridBridge`, `HybridArrival` and the pickers are `@MainActor`. WebKit calls the handler on the main thread.
- Model work runs in the engine actor; one route/classify task at a time, `concierge.cancel` cancels it.
- `gate.state` is coalesced to one event per run loop.

## Security

- Handler `bellbotNative` answers only the main frame of the bundled `web-app/index.html` (`file` origin).
- Navigation is limited to files inside the app bundle (+ `about:blank`/`about:srcdoc`). No UI delegate: no popups.
- Events: `callAsyncJavaScript` with the payload as a JSON string argument; no script is built from data.
- Read access is the bundle's resource folder, because the page loads `../robot-sim/` and `../render_lobby.png`.
- Non-persistent website data store. `isInspectable` only in Debug.
- Never sent to the page: face templates, depth data, frames, portraits, document numbers, keys, tokens.

## Camera overlay

- The page reports the preview rect (`face.preview`, CSS px = points, web view origin).
- `ScanPreview` is laid over the web view at that rect while the page shows the scan screen.
- `face.begin` resolves when the scan ends; progress arrives as `gate.state`.
- The document camera is presented full screen over the page and dismissed when it reads, fails or is cancelled.

## Not done yet

- `operator.*` except `setWebUI`, and `native.present`: reply "Unknown method".
- Not compiled or run: written on Linux. First Mac build may need small fixes.
- Untested: overlay alignment after page scroll, picker cancel, lobby frame relay, scene phase handling.
- `src/web-app/` must exist (merge the web UI branch) or the folder reference fails the build.
