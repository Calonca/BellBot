# BellBot web UI bridge (`window.bellbotNative`)

The contract between the web UI (`js/app.js`) and its two backends:

- **Native** (iPad): `WKScriptMessageHandlerWithReply` named `bellbotNative`, in `Sources/Concierge/Hybrid/`.
- **Dev** (browser): `js/dev-backend.js`, registered with `bellbotNative.useDevBackend(impl)`.

## Transport

- JS → backend: `bellbotNative.call(method, args)` returns a Promise.
  - Native: `webkit.messageHandlers.bellbotNative.postMessage({ method, args })`.
    Reply `{ ok: true, result }` or `{ ok: false, error: "<user-facing message>" }`.
  - Dev: `impl.call(method, args)` resolves with `result` or rejects with `Error(<user-facing message>)`.
- Backend → JS events: `bellbotNative.on(name, fn)`.
  - Native: `window.__bellbotNativeEvent(name, payload)` via `callAsyncJavaScript` with arguments (never string-built script).
  - Dev: `impl.attach(emit)` gives the backend `emit(name, payload)`.
- Error messages are shown to the guest as they are: write them like the SwiftUI app's texts.
- Unknown method: reject with `Unknown method <name>.`
- Cancelled work (`face.cancel`, `concierge.cancel`, `voice.stop`) rejects the pending call with exactly `Cancelled.`; the UI ignores it.
- Native accepts messages only from the main frame of the bundled `file://` page (`message.frameInfo.isMainFrame`, `securityOrigin.protocol == "file"`).
- Never send to the web layer: face templates, depth data, camera frames, portraits, API keys, speech tokens.

## Assets

- The page loads `../render_lobby.png`: in the app bundle it sits at the root next to `web-app/`; `src/server` maps `/render_lobby.png` to `src/robot-model/render_lobby.png`.

## Types

```
GateState = {
  loaded: bool, busy: bool,          // busy = a scan is running (DepthScanner.busy)
  enrolled: bool, resetting: bool, recordUnavailable: bool,
  deskRequired: bool,                // DepthScanner.deskRequired: the guest must see reception; no scan button
  checkedInGuest: { guestName, bookingReference } | null,
  message: string,                   // DepthScanner.message, shown as-is
  stage: "center" | "turn" | "returnToCenter" | "complete",
  stepPercent: 0...100, progress: 0...12,
  tracking: bool, depthVisible: bool
}
ArrivalState = {
  reservation: { reference, guestName, room, nights } | null,   // set after lookup or a scan found the booking; step 1 shows it for the guest to confirm
  check: {
    state: "idle" | "reading" | "failed" | "assessed",
    progressText?: string,           // reading: "Preparing the on-device model…" | "Reading booking details…" | "Comparing the specimen…" | "Finishing the check…"
    message?: string,                // failed: the instruction from PassportAssessmentSession
    verdict?: "consistent" | "needsReview" | "inconsistent",   // assessed
    issues?: ["nameMismatch" | "docNumberMismatch"],
    eligible?: bool,                 // session.confirmableBinding(for: passport) != nil
    guestName?: string               // binding.guestName when eligible
  },
  signedID: bool,                    // a verified signed ID for this reservation's binding is held
  photoSideRead?: bool,              // native camera read both the printed fields and the portrait
  stagedIDAvailable: bool            // Documents/bellbot-demo-guest.bellbotid exists (native only)
  demoGuest: { guestName } | null    // the stay is a demo guest added in Operator setup (see "Demo guests")
}
Snapshot = {
  stay: { guestName, hotelName, roomName, confirmationCode, checkIn, checkOut, nightlyRateCHF },
  car: { pickup, destination, fareCHF } | null
}                                    // dates: ISO 8601 instants; the UI formats them in Europe/Zurich
Model = {
  id: "local:mini" | "local:eightB" | "cloud:<Keera model id>",
  name: string,          // "Apertus Mini" | "Apertus v1.5 8B" | "Apertus 1.5 70B" (KeeraModel.label)
  short: string,         // "Mini" | "8B" (local) | label (cloud)
  label: string,         // KeeraModel.label for cloud, displayName for local
  pickerLabel: string,   // the BellBotModelPicker row text, e.g. "Apertus v1.5 8B · On this iPad", "Apertus 1.5 70B · Keera cloud"
  available: bool, cloud: bool
}
Models = { models: [Model], selected: id, refreshing: bool, error: string | null, forcedOffline: bool }
// selected comes from the app, never from the page: it is DefaultModels.selection, and it moves onto
// the default model when that download lands unless models.select recorded an explicit choice.
Downloads = {
  models: [{
    id: "apertus-v1.5-8b-text",
    title: "Apertus v1.5 8B",
    detail: string,              // what the model is for
    repo: string,                // "Colby/apertus-v1.5-8b-text-Q4_K_M-GGUF", the pinned source
    state: "waiting" | "downloading" | "verifying" | "ready" | "failed",
    done: number, total: number, // bytes; total is the file size
    message?: string             // failed: the operator-facing reason, shown in Operator setup only
  }]
}                              // the default models the app fetches by itself; the guest sees one line,
                               // "Preparing Apertus v1.5 8B · 42%", while any of them is not ready
Action = { kind: "map" | "navigate" | "nearby" | "ride" | "stay" | "clarify" | "reply", value: string }   // value "" for stay
VoiceStatus = { state: "idle" | "recording" | "standby" | "recorded" | "transcribing" | "preparingSpeech" | "speaking",
                useHotelSpeech: bool, hotelSpeechAvailable: bool }
```

## Guest verification attempts

One record per stay, keyed by booking reference. It is durable and belongs to the stay, never to the page or the view: a reload, a new scan, `gate.retry` and `gate.startNewArrival` all leave it as it is. Native stores it in the Keychain stay record, dev in `localStorage`; `js/attempts.js` is the shared rule set.

```
AttemptRecord = {
  qualityFailures: number,        // strikes: unusable frames since the stay was last matched (a matched attempt resets it to 0)
  result: null | "matched" | "noMatch" | { kind: "quality", cause: string },
                                  // the last outcome; cause is the instruction the guest was shown
  active: string | null,          // requestId of the scan in flight
  completed: string | null        // requestId of the last recorded outcome
}
```

- `blocked = qualityFailures >= 3 || result === "noMatch"`. A blocked stay sets `GateState.deskRequired` and shows the guest text.
- Outcomes: `matched` (opens the stay and zeroes `qualityFailures`), `{ kind: "quality", cause }` (one strike), `noMatch` (one strike and sticky).
- **Sticky `noMatch` never clears on retry**: no match, reload, new scan or new arrival removes it.
- Guest text (`IdentityAttempts.guestText`): `noMatch` → "Your face did not match the guest identity. Please visit reception with your ID."; a quality failure → "<cause> You have N more attempt(s).", and once blocked → "<cause> Three scans could not be completed. Please visit reception with your ID."; otherwise "".
- Every mutation carries a `requestId`: `begin(requestId)` when a scan starts, `record(outcome, requestId)` when it ends. Applying a `requestId` twice is a no-op, and the answer is the **live** record with `replayed: true` — never the snapshot it produced at the time, which can be several strikes stale and would tell a blocked guest to try again; an outcome for a scan that was not begun, or any outcome once `blocked`, is refused and changes nothing. The bridge takes no `requestId` argument: the backend mints one per scan.
- Clearing: no bridge method does it, and none should be invented. The record goes away only with the stay record — `gate.erase` (device owner) — or, in the web twin, through its explicit new-visit operator action (`new_visit`). `gate.startNewArrival` starts a new arrival for the guest, not a new visit for the stay. A different booking reference has its own record: it inherits nothing and clears nothing. (The twin serves one guest at a time and retires other references' counters; the bridge's backends do not.)

| Method | Attempt record |
|---|---|
| `gate.load` | reads it into `GateState` (`deskRequired`, `message`) |
| `arrival.lookup`, `arrival.scanID` | reads it; answers `{ returning: true }` / `{ status: "returning" }` when blocked |
| `face.begin` | `begin`, then `record` once for that scan's outcome |
| `arrival.scanID` | `record`s a capture-quality failure as one strike |
| `gate.erase` | deletes the stay's record |
| `gate.retry`, `gate.startNewArrival` | never touch it: they reset the gate, not the stay |

`arrival.startSelfie` is the exception that proves the rule: the browser demo has no attempt state, and the iPad keeps that one in memory (`DepthScanner.selfieAttempts`), cleared by `gate.startNewArrival`.

## Methods

| Method | Args | Result | Native implementation (reuse) |
|---|---|---|---|
| `app.info` | – | `{ backend, localOnly, forcedOffline, version, openTablet?, visitorChat? }` | Bundle version; `BELLBOT_FORCE_OFFLINE`. `openTablet: true` opens the tablet at start (dev: `?tablet=1`). `visitorChat: true` shows the Ask BellBot mic on the face screen (dev: true; native: not yet, see `session.openVisitor`). |
| `gate.load` | – | `GateState` | `DepthScanner.load()` |
| `gate.startNewArrival` | – | – | `DepthScanner.startNewArrival()`; also resets the arrival state |
| `gate.retry` | – | – | `DepthScanner.load()` |
| `gate.erase` | – | – | `DepthScanner.erase()` (device-owner authentication) |
| `face.begin` | – | – | `DepthScanner.begin { guest in … }`; on success opens the stay and emits `session.opened` |
| `face.cancel` | – | – | `DepthScanner.stop("Scan cancelled. Access stays locked.")`; a pending call for that scan rejects with `Cancelled.` |
| `face.preview` | `{ rect: { x, y, width, height, radius } \| null }` | – | Positions the native camera preview (`ScanPreview`) over the page, in CSS px = points of the web view. `null` hides it. Dev: positions the mock camera. |
| `face.debugPreview` (native) | Same rect as `face.preview` | `{ status, faces }` | Places the arrival camera and its face boxes over the debug panel. A null rect detaches the view. The kiosk watcher owns the camera session. |
| `face.recognize` | `{ rect }` (preview placement, as `face.preview`) | `{ status: 'recognized', reference, guestName, checkedIn, recognized: [{ reference, guestName, checkedIn }], unknown, faces, facing, near } \| { status: 'unknown' \| 'noFace', recognized: [], unknown, faces, facing, near } \| { status: 'paused' } \| { status: 'unavailable' \| 'noCamera', message }` | One look at every face in view (several at once), each matched on its own; `unknown` counts faces that match nobody. `faces` is how many were in view, `facing` whether the largest one is turned to the screen (its nose between its eyes) and `near` whether it fills enough of the frame: the page arms the microphone on a face that is `facing` and never asks for a tap (dev backend; native gets the same three from `KioskFaceWatcher.onPresence`). The page calls it about every 0.4 s while BellBot's face shows and holds no lock: a guest counts when matched in 2 of the last 5 looks, an unknown visitor likewise. Compares the face only with guests who enrolled for a stay; nothing is stored for a face that matches nobody. `checkedIn`: the stay is already open on this device. Native: TODO, returns `unavailable`. Dev: YuNet + SFace in the browser when `face-models/` is installed (`scripts/get-face-models.sh`), against embeddings saved with this browser's enrollments; else `unavailable` ("Recognition model not configured."). |
| `gate.retryFace` | – | `GateState` | "Try again" on the failed-face-match screen: clears the checked-in stay's attempt record (including a sticky `noMatch`) and reopens the verify step. Hackathon override of the sticky rule below. |
| `face.skip` | – | – | "Skip face check" on the failed-face-match screen: clears the checked-in stay's attempts and opens the stay (`session.opened`) without enrolling a face. Hackathon override. |
| `debug.guests` | – | `[{ reference, guestName, room, enrolled, hasFace, blocked, qualityFailures, attemptText, inSession, atGate }]` | Debug panel: every booking on the device and its enrollment/attempt state. |
| `debug.reverify` | `{ reference }` | `{ returning: true }` | Debug panel: ends any visit, clears that stay's attempts and opens the returning-guest verify step for it. Rejects when the guest has no current enrollment. |
| `face.recognizeStop` | – | – | Stops the recognition camera. |
| `face.openRecognized` | `{ reference }` | – | Opens the session (emits `session.opened`) of the guest the last `face.recognize` reported, within 30 s; any other reference is refused. Native: TODO, rejects. |
| `operator.demoIDCard` | `{ reference }` | `{ token, guestName, reference, expiresAt }` | The demo ID the operator hands a demo guest (shown as a QR card, printable). Issued when the guest is added; signed by the demo issuer. The guest scans it at step 3 of 4 (`arrival.scanID`; the browser's mock camera lists the issued cards). iPad: answered in the page (`js/demo-guests.js`). |
| `operator.demoGuests` | – | `[{ reference, guestName, room, nights, language, demo, enrolled }]` | The stays this device knows: samples (`demo: false`) and demo guests added by the operator. iPad: answered in the page; lists the demo guests only, `enrolled: false`. |
| `operator.addDemoGuest` | `{ givenName, surname, reference?, nights?, room?, language? }` | `{ reference }` | Adds a demo guest under their real name. Names: letters, spaces, hyphens, apostrophes, 1–40 each. `reference`: 2–16 letters, digits or hyphens, unique; empty → `ML-xxxx`. One directory on the server's durable store (`src/server/src/operator/guests.ts`): `POST /api/dev/guests {method:"operator.addDemoGuest", args}` → `{ ok, reference, stay, walkins, demoids }` (also `operator.demoGuests`, `operator.removeDemoGuest`); `GET /api/dev/guests` lists it. The browser and the iPad (via `server.post`) call it; `js/demo-guests.js` keeps only a cache (iPad: mirrored with `demo.save`, `demo.addGuest` to the app; its own store only with no server). The voice check-in looks guests up in it. |
| `operator.removeDemoGuest` | `{ reference }` | – | Removes an added demo guest and forgets their face enrollment and attempts. iPad: the page calls `arrival.forgetDemoStay`, then drops the guest. |
| `arrival.useDemoStay` | `{ reference, guestName, room, nights }` | `{ returning: bool }` | iPad only. The page's `arrival.lookup` for a demo guest's code: the app takes the stay as the reservation (memory only, merged into `AppGuestDirectory`). Bundled codes are refused. |
| `arrival.acceptDemoID` | `{ reference, guestName }` | `{ status: "accepted" }` | iPad only. The page's `arrival.scanID` for a demo stay: the page checks the demo ID this iPad issued (no camera reads the card) and the app marks the ID step done. Swift does not check demo signatures. `arrival.confirm` then starts a face enrollment with no portrait match (`DepthScanner.confirmDemoStay`); it needs the hotel public key installed, like every check-in. |
| `arrival.forgetDemoStay` | `{ reference }` | – | iPad only. Deletes a demo code's stay record (enrollment, attempts), depth template and ledger. Bundled codes are refused. |
| `demo.load` / `demo.save` | – / `{ state }` | JSON string / – | iPad only. The web view keeps no storage between launches: the demo guest store is mirrored to Application Support/DemoGuests.json. |
| `dev.recognizeAs` | `{ reference }` | – | Dev only: the next few `face.recognize` looks report that guest. The page no longer calls it (the dev controls panel has "Camera recognizes Alex Morgan"). |
| `arrival.startSelfie` | – | `{ status: "verified" \| "cancelled" }` | Presents the native selfie specimen, local ID assessment, and TrueDepth check. A verified Mira Rhein binding opens a fresh disposable local stay and emits `session.opened`. Images remain native. The browser offers an explicitly simulated specimen and face-check result. |
| `arrival.lookup` | `{ reference }` | `{ returning: bool }` | `PassportCheckInView.lookup()`: `AppGuestDirectory.lookup`, then `DepthScanner.returning`. Not found → reject "We couldn’t find that reference. Check your confirmation and try again." |
| `arrival.scanID` | `{ spokenGuidance?: bool }` | `{ status: "read" \| "returning" \| "cancelled" }` | Presents `FrontDocumentCamera` natively; then `readScannedPassport` logic. Failure → reject with the scanner's or the lookup's message. |
| `arrival.chooseSignedID` | – | `{ status: "accepted" \| "cancelled" }` | Document picker + `importID` logic (`SignedHotelID.verify`); starts the assessment. Reject "This ID could not be verified for this booking. Choose a current hotel-signed ID or ask reception." |
| `arrival.presentStagedID` | – | `{ status: "accepted" }` | `importID(DemoIDImport.staged("bellbot-demo-guest.bellbotid"))` |
| `arrival.promptAvailable` | – | `bool` | True once the open Kokoro guest voice is installed. Never the system voice; the page asks again on `models.downloads`. In a browser, `checkin-voice.js` asks the dev server's `/api/tts` instead. |
| `arrival.speakPrompt` | `{ text }` | `bool` | Starts a fixed check-in instruction with the local guest voice. Returns false when the check-in screen cannot speak or the guest voice is still downloading. |
| `arrival.stopPrompt` | – | – | Stops the current check-in instruction. |
| `arrival.rescan` | – | – | `rescan()`: reset the assessment and the signed ID |
| `arrival.startOver` | – | – | `startOver()`: also clears the reservation |
| `arrival.confirm` | – | – | `session.confirm(passport)` → `DepthScanner.confirmCheckIn(binding, id: signedID, mode: .enrolledGuest)` |
| `session.openSample` | – | – | Open Alex Morgan’s ML-2048 chat in a fresh local-only sample stay and emit `session.opened`. |
| `session.openVisitor` | – | – | Opens a chat for a visitor with no booking: emits `session.opened` with `{ snapshot: null, guest: null, visitor: true, localOnly, sampleChat: false }`. No stay, no ledger, no key: the page answers stay, ride, key and checkout requests with "check in first" and a Check in button, and never calls `stay.*` or `keys.issue`. `concierge.*` and `voice.*` work as for a guest; `session.end` closes it. Rejects "End this guest’s session first." while a stay is open. Dev: implemented. Native: TODO. `route`/`classify` guard on `store != nil` and the visit flags (`kioskWatcher.setDepartureArmed`, the inactive-phase `endSession`) key on `store`; add a `visitorOpen` flag beside `store`, accept it in those guards, clear it in `endSession`, then answer `visitorChat: true` in `app.info`. Until then the page hides the mic (and also hides it on `Unknown method`). |
| `session.end` | – | – | Stop voice and scanning, reset arrival, and drop the open stay. Discard the temporary ledger for a sample chat or selfie stay. |
| `stay.snapshot` | – | `Snapshot` | `ReservationStore.snapshot` |
| `stay.propose` | `{ kind: "checkout", date }` \| `{ kind: "car", pickup, destination }` \| `{ kind: "cancelCar" }` | `{ id, title, detail }` | `proposeCheckout` / `proposeCar` / `proposeCarCancellation`; keep the proposal by `id`. Reject with `ReservationError` text. `date` is noon UTC of the chosen Zurich day. |
| `stay.confirm` | `{ id }` | `Snapshot` | `ReservationStore.confirm(proposal)` |
| `keys.issue` | `{ reference, room, reason: "checkIn" \| "lost" \| "notWorking" }` | `{ keyId, room, issuedAt, invalidated }` | Asks the hotel's lock system for a new key card for the open stay, written by the reception encoder. Only for a stay opened by a face match (check-in, verification or recognition), never the sample chat. Voids the stay's previous key (`invalidated`: its id or `null`). At most 3 per stay per hour, then rejects with a text sending the guest to the front desk. `room` is a hint: the backend answers with the stay's room. Dev: simulated (in memory). Native: TODO (the page then still shows the chat line and the encoder). |
| `models.list` | – | `Models` | `BellBotModel`, `BellBotCatalog.shared`, default `BellBotModel.localDefault` |
| `models.select` | `{ id }` | – | Remembered for the session |
| `models.refresh` | – | `Models` | `BellBotCatalog.shared.refresh()` |
| `models.downloads` | – | `Downloads` | `DefaultModelDownloads.shared`: the default models the app fetches by itself (native), then a `BellBot voice` row for the Kokoro guest voice (`ModelDownloader`); the dev backend replays the same progress, since a browser cannot install one |
| `concierge.route` | `{ text, history: [{ guest, text }], model }` | `Action` | `WayfinderRouter().route(text, model:, engine:, history:, localModel:)` |
| `concierge.answer` | `{ text, history }` | `{ text }` | Free-form answer from Apertus, streamed as `concierge.delta` events; used when `concierge.route` returns `clarify`. Native: not yet (the UI then falls back to the clarify text). |
| `concierge.speakAnswer` | – | resolves when spoken | Speaks the streaming answer sentence by sentence as it arrives |
| `concierge.dropAnswer` | – | – | Stops the streaming answer (the route chose an action) |
| `concierge.classify` | `{ text, model }` | `{ action: "list" \| "changeCheckout" \| "bookCar" \| "showCar" \| "cancelCar" \| null }` | `KeeraClient().classify` or `ApertusEngine.classify` |
| `concierge.cancel` | – | – | Cancel the running route/classify task; that call rejects with `Cancelled.` |
| `voice.status` | – | `VoiceStatus` | `WayfinderVoice` |
| `voice.start` | – | – | `WayfinderVoice.startRecording()`: opens the audio plane (microphone and speaker together, echo-subtracted); 400 ms after the guest stops speaking the turn ends by itself and the transcript follows |
| `voice.finish` | – | `{ text }` | `WayfinderVoice.finishRecording()` |
| `voice.speak` | `{ text }` | – (resolves when playback ends, the guest takes the floor, or playback stops) | `WayfinderVoice.speak(text)`: clause by clause through the audio plane (the resident Kokoro voice only; until it has downloaded the reply is text only, never AVSpeech). The microphone stays open while it talks, so an interruption is already being recorded when the call returns |
| `voice.stop` | – | – | `WayfinderVoice.stop()` |
| `voice.setHotelSpeech` | `{ on }` | `VoiceStatus` | `WayfinderVoice.useHotelSpeech` |
| `native.present` | `{ screen: "operatorSetup" \| "modelTest" \| "voiceModels", model? }` | – | On iPad, presents the native operator form at arrival or the selected model test / voice bench during a guest session. The browser emulator uses its own operator form and test sheets. |
| `operator.status` | – | `{ issuerInstalled, issuerStaged, eightBInstalled, eightBFile, keeraConfigured, speechHost, speechAddress, webUI }` | `SignedStayStore.issuer()`, `LocalEightBWeights`, `KeeraKeyStore.isConfigured()`, `HotelSpeechService.configured()`. Browser: `keeraConfigured` is the dev server's (`/api/dev/status`), never the key itself. |
| `operator.chooseIssuerKey` | `{ staged: bool }` | `{ message }` | `SignedIssuerSetupSection.authorize` logic (picker or staged key, device-owner auth) |
| `operator.importEightB` | – | – (progress as `operator.import`) | Document picker + `LocalEightBWeights.shared.install(from:)` |
| `operator.cancelImport` | – | – | Cancel the import task |
| `operator.saveKeeraKey` | `{ key }` | `{ message }` | Device-owner auth, `KeeraKeyStore.save`. The key is never sent back. Browser: `POST /api/operator/keera-key` on the page's origin; the dev server writes the one `LLM_API_KEY=` line into the git-ignored repo-root `.env` (0600, other lines kept), keeps the rest of that file as it found it, and uses the new key from the next request, no restart. The server loads that same `.env` at start (`process.loadEnvFile`; process environment wins). 1–1024 bytes, no whitespace, loopback only. |
| `operator.removeKeeraKey` | – | `{ message }` | Device-owner auth, `KeeraKeyStore.remove`. Browser: `POST /api/operator/keera-key {remove:true}` drops the line from that `.env`. |
| `operator.saveSpeech` | `{ address, token }` | `{ message }` | Device-owner auth, `HotelSpeechService.save()` |
| `operator.setWebUI` | `{ on }` | – | Writes the `BellBotWebUI` user default; `false` returns to the native SwiftUI root |
| `lobby.document` | – | string | Reads the bundled robot-sim HTML for the same-origin lobby frame. |
| `lobby.call` | `{ fn, args: [] }` | – | Native only: runs `window.bellbot[fn](...args)` in the robot-sim frame when the page cannot reach it directly (`fn` from a fixed allow-list: focusTablet, leaveTablet, pause, resume, face, say, listen, goTo; TODO: add printKey, collectKey, keyEscort) |

## Events

| Event | Payload | When |
|---|---|---|
| `gate.state` | `GateState` | Any change of the scanner state (coalesce to one per run loop) |
| `arrival.state` | `ArrivalState` | Any change of reservation, assessment or signed ID |
| `session.opened` | `{ snapshot: Snapshot, guest: { guestName, bookingReference }, localOnly, sampleChat, demoGuest? }`, or for a visitor `{ snapshot: null, guest: null, visitor: true, localOnly, sampleChat: false }` | A verified stay, selfie stay or Alex Morgan sample chat opened. Browser: sample chat shows a "Chatting as Alex Morgan" dev pill, a demo guest (`demoGuest: true`) a "Demo guest · name" pill; and returns to the lobby when locked. |
| `voice.state` | `VoiceStatus` | Voice state changes. `standby`: the microphone is open and nothing is being recorded; a turn is abandoned only after a minute. |
| `concierge.delta` | `{ text }` | While `concierge.answer` streams: the answer so far |
| `concierge.next` | `{ id, text, progress?, final? }` | Tier 3's durable job `id`: a progress line (`progress`), then its answer spoken as the next turn; one bot line per job |
| `concierge.job` | `{ id, action, status }` | A job was started, steered, read or cancelled by this turn |
| `concierge.decision` | `{ decision, value, by, ms, beforeFirstToken }` | Tier 2's decision for this turn (rules, model or the live model's own "let me look into that") |
| `voice.partial` | `{ text }` | While recording: the words heard so far (replaces the previous partial) |
| `voice.endpoint` | iPad: `{ state: "recorded" }`, browser: `{}` | Ends a spoken turn after 400 ms of silence. On iPad the audio so far is ready for `voice.finish`; capture goes on for the resume window, so a guest who only drew breath can take the turn back. The hotel speech service path still ends a turn on its own 1.2 s of silence and has no resume window. |
| `voice.resumed` | `{}` | The guest spoke again inside the resume window: the turn is not over, and the `voice.finish` in flight is abandoned. Keep listening. |
| `voice.level` | `{ level: 0...1 }` | While listening, about 20 times a second: mic volume, from the audio plane's own meter (the ears' colour follows it). |
| `voice.speechLevel` | `{ level: 0...1 }` | While BellBot speaks, about 30 times a second: the playback loudness of its own voice (native: the clip's envelope, played alongside it; dev: an analyser on the clip). BellBot's mouth opens with it; `0` when a clip ends. |
| `models.state` | `Models` | Catalog refreshed |
| `models.downloads` | `Downloads` | A default model started, progressed, verified, failed or completed |
| `operator.import` | `{ progress: 0...100, done: bool, error?: string }` | 8B import progress |
| `app.phase` | `{ phase: "active" \| "inactive" \| "background" }` | Scene phase (native). Background ends the session and closes the tablet. |
| `lobby.event` | robot-sim event, e.g. `{ type: "ready" }`, `{ type: "openCheckIn" }` | Native only: forwards the robot-sim frame's `bellbot` messages |
| `dev.sheet` | HTML string, or `null` to close | Dev only: a mock chooser (ID scan result, signed ID file, model test). Buttons use `data-act="dev:<name>"`; the app then dispatches `window` event `bellbot-dev` with `detail: { name, el }`. |

## Notes for the dev backend

- Mirror the native texts (DepthScanner messages, PassportAssessmentSession failures, ReservationError, scanner errors).
- `face.begin` runs a simulated scan (stages center → turn → returnToCenter → complete, 12 samples) with mock controls
  in a camera overlay placed at the `face.preview` rect; controls for "the guest" and "another person".
- The browser simulates one capture of the specimen’s photo side. The iPad shows live framing guidance, reads the printed fields and portrait from that side using PaddleOCR on the iPad, and assesses the fields using local Apertus.
- Local models (`local:*`) are not available in a browser: `available: false`.
- **Browser speech detection.** In the browser, Silero VAD v5 (`js/voice-activity.js`, model fetched by
  `scripts/get-face-models.sh`) decides when the guest speaks, not loudness: speech starts after 250 ms
  above 0.5, ends after 400 ms below 0.35; `voice.endpoint`/`voice.resumed` keep the iPad's semantics.
  Only audio from 300 ms before speech starts goes to `/api/stt`, as a 16 kHz WAV. A transcript is dropped
  quietly (`{ noSpeech: true }`) when every whisper segment has `no_speech_prob > 0.6` or
  `avg_logprob < -1.0`, or when it is a known hallucination ("Thank you.", "you", "Thanks for watching",
  "Subtitles by…") on less than 0.6 s of speech. Without the model, a stricter loudness gate decides and
  the Voice models sheet says so (the phrase filter then applies at any length). The iPad path is unchanged; it could adopt the same three steps:
  a VAD on the audio plane's frames instead of the level threshold in the TurnGate, trimming the
  leading silence before whisper, and the same segment and phrase filter on its transcripts.
- **Durable backend (`src/server`, same origin).** The dev backend delegates the attempts record
  and the stay ledger to the server that serves the page, which speaks this method table over HTTP
  (`POST /durable/call {method, args}`). Same names, same payloads, with two additions: every
  delegated mutation also carries `requestId` (`face.begin`, `arrival.confirm`, `gate.startNewArrival`,
  `stay.confirm`, `session.end`), and because the sensor is in the browser `face.begin` accepts
  `{ reference, requestId, result? }` — without `result` it is `A.begin`, with it `A.record`. A service
  also needs the stay it is acting for, so `reference` is passed explicitly even where this table shows
  no args. Extra args are ignored natively. `concierge.route`, `concierge.classify` and
  `concierge.answer` are the server's pi-durable Harness turns; `concierge.route` takes a `requestId`
  and the reply repeats it (`requestId`, and a response header `X-Bellbot-Request-Id` on
  `/api/dev/route`), so a retried turn is the same durable turn. See `src/server/README.md`.

## Lobby scene (robot-sim) and indoor wayfinding

The page loads the bundled 3D lobby in a same-origin iframe and drives its `window.bellbot` API directly.
On iPad, `lobby.document` supplies its HTML when the guest first selects Third person view.

- Views: "Robot screen" (`?view=2d`, what the guest sees) and "Third person view" (`?view=3d`, the lobby seen by an observer,
  with the live screen mapped onto BellBot's screen). The iPad starts on "Robot screen" and returns there for live face capture.
- Scene functions used by the page: `focusTablet`, `leaveTablet`, `pause`, `resume`, `face`, `listen`, `goTo`,
  `observe`, `dolly`, `escort`, `followRobot`, `printKey`, `collectKey`, `keyEscort`.
  - `keyEscort()`: BellBot leads the guest to `keyDesk` (beside the encoder); the guest steps up to the tray, takes the
    card once printed (`collectKey`) and BellBot stays there. Emits `arrived` `{ place: 'keyDesk' }`, then `keyCollected`.
  - `printKey({ room })`: the key-card encoder on the reception desk writes a card (LED blinks, a blank card goes in,
    writing glow and progress, the card comes out into the tray). In Third person view the camera frames the desk meanwhile,
    then returns. Emits `keyPrinting` `{ room }`, then `keyPrinted` `{ room }`; resolves `true` when done.
    `collectKey()` hides the card in the tray.
  - `escort(place)`: BellBot walks the waypoint graph to `place`, the guest figure follows a step behind.
  - `followRobot(on)`: the guest figure follows BellBot or stops.
  - Same-origin frame methods: `screenCorners()`, `onFrame(fn)`, `pose()`.
- Scene event types used by the page:
  - `ready`, `openCheckIn`.
  - `pose` `{ x, z, yaw, gx, gz, place, moving }`: about 10 times a second while BellBot moves, then once when it stops.
    `x, z` in metres on the floor; `yaw` in radians (heading `sin(yaw), cos(yaw)`); `gx, gz` the guest.
  - `departed` `{ place, path }` (path: `[[x, z], …]` actually driven, around the guest), `arrived` `{ place }`.
- Room keys: after a check-in by face, BellBot says the key is ready at reception and calls `printKey` with the stay's room.
  In the chat, "I lost my key" / "my card doesn't work" (and basic DE/FR/IT) is caught on the page before `concierge.route`:
  a face-authenticated session calls `keys.issue` with `lost` / `notWorking`, then `printKey`; otherwise the reply offers a
  quick face check (the returning-guest check-in for that booking) and prints after it passes. The chat shows a small
  "Hotel lock system · writing a key" status. BellBot holds no key itself.
- Places: `breakfast`, `gym`, `lifts`, `reception`, `lounge`, `entrance`, `hall`, `room214`, `corridor`, `dock`
  (robot-sim `NODES` / `ALIASES`; the page's copy is `js/floorplan.js`).
- Flow: a `concierge.route` action `navigate` / `map` / `nearby` (or a "where is / take me to" text) naming an indoor place
  opens the floor plan with the route instead of the city map. "Take me there" calls `escort`; `pose` events move the arrow;
  `arrived` shows "Here is …" and speaks it with `voice.speak`. "Back to the lobby" calls `goTo('dock')`.
  Without `pose` events (no scene), the map animates the walk on its own.

## Foreground kiosk arrivals

The page calls `kiosk.watch` with `{ enabled: boolean, checkIn: boolean }` as the screen changes. The foreground iPad watches for visitors on BellBot’s home and concierge screens. On check-in screens it can still detect a departure while the guest enters a booking code or reviews a stay. Document capture and explicit face verification have exclusive use of the camera.

- `kiosk.status` carries `{ state: "starting" | "watching" | "paused" | "unavailable" }`. Guests can still start check-in manually when the arrival camera is unavailable.
- `face.debugLabels` carries `{ faces: [{ label, matched, guestName?, reference?, score?, threshold?, enrolledFaces? }] }` about every 0.6 s while the debug panel is open (native) or per recognition look (dev): the closest enrolled guest per face in view.
- `face.debugState` carries `{ status, faces }` for the arrival camera. When the status is `live`, `faces` is the number of detections. The iPad reports `noImage` when successive untracked frames have practically uniform near-black luma for one second. Blank frames cannot establish guest departure. The preview stays available and usable camera input restores `live`. Other states are `starting`, `paused`, `unavailable`, and browser-only `noModel`, where the webcam is available but detection is unavailable. The iPad renders frames and boxes natively.
- `presence.state` carries `{ present: boolean, faces }` on the first tracked camera frame with a face (and when presence is lost). No identity: BellBot's face reacts to it at once, seconds before `kiosk.arrival`.
- `face.inView` carries `{ inView: boolean }`: `false` once no face has been tracked for 0.4 s, `true` on the first frame one is back. Only BellBot's face uses it (it looks around for the guest, then lights up); departure still waits for `kiosk.departure`.
- `kiosk.arrival` carries `{ known: boolean, guestName? }` (`guestName` when `known`: the page shows a big "Hello <first name>" sign with **Sign back in**, which opens face verification). The native bridge ends the previous visit before publishing the new gate and arrival state. An unfamiliar visitor opens the Maison du Rhin booking-code screen automatically. The screen slides in from the right when motion is enabled. A recognized visitor sees the returning verification invitation. Recognizing the current guest keeps their session open.
- `kiosk.departure` carries `{}` after the native bridge has ended the visit and reset its temporary guest state. The page clears its guest data and returns to full-screen BellBot. The iPad waits for approximately eight seconds of reliable, empty-scene observations. Camera interruptions suspend that decision. Leaving ends the visit while preserving the booking, enrollment and verification-attempt history.

## Guest check-in path

The page uses one path in four steps: 1 booking code (`arrival.lookup`), 2 confirm the stay (page only), 3 scan the ID (`arrival.scanID`, or `arrival.chooseSignedID` / `arrival.presentStagedID`, then `arrival.confirm`), 4 scan the face (`face.begin`). It no longer calls `arrival.scanID` without a reservation ("scan ID to find my booking"); backends still accept it.


`demo.addGuest { reference, guestName, room, nights }` (iPad): registers a demo guest added in the page (Operator setup or the Add guest button) in the native guest directory, without starting a check-in. The page calls it after every add and, at launch, for every saved guest. The same rules as `arrival.useDemoStay`.
