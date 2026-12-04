# Robot scene in the iPad app

The lobby scene is a web page (three.js, no network needed).
The app shows it in a `WKWebView` through `Sources/Concierge/RobotSceneView.swift`.

## Files

- `index.html`, `robot-sim.js`: the scene, the demos and the `window.bellbot` API.
- `vendor/three.min.js`: three.js r160 (MIT, `vendor/three.LICENSE`).
  Its first line, a console deprecation warning, is replaced by `0,`.
- `screenshots/`: the demos captured in a headless browser.

## Try it on a computer

- From this folder: `python3 -m http.server 8765`
- Open <http://localhost:8765/> and pick a demo (drag to orbit, wheel or pinch to zoom).
- `?embed=1` hides the buttons and captions, as in the app.
- `?demo=nightKey`, `?demo=wayfinding&arg=breakfast` or `?demo=fallback` starts a demo on load.

## Add it to the Xcode target

- Drag `src/robot-sim` into the project navigator.
- Choose **Create folder references** (blue folder), not groups, and tick the app target.
- The folder must land in the bundle as `robot-sim/` (it needs `index.html`, `robot-sim.js`, `vendor/`).
- `screenshots/` is only for review; remove it from Copy Bundle Resources if size matters.
- Add `RobotSceneView.swift` to the same target (it is already under `Sources/Concierge`).

## Put it on the left of the guest session

```swift
@StateObject private var scene = RobotSceneController()

HStack(spacing: 0) {
    RobotSceneView(controller: scene)
        .frame(width: 420)            // or .frame(maxWidth: .infinity) inside a GeometryReader split
        .accessibilityHidden(true)
    WayfinderChatView(/* as today */)
}
.onAppear {
    scene.onEvent = { event in
        if event["type"] as? String == "arrived" { /* e.g. read the next line aloud */ }
    }
}
```

## Which app event calls what

| App event | Call |
|---|---|
| Voice state `.recording` | `scene.show(.listening)` (ears glow, screen tilts to the guest) |
| `.transcribing`, or `working` | `scene.show(.thinking)` |
| `.speaking` with the reply text | `scene.say(reply)` (bubble + mouth; length sets the time) |
| Back to idle | `scene.show(.ready)` |
| `WayfinderAction.navigate` / `.map` for a city place | `scene.goTo("entrance")` (leads the guest to the front door) |
| Guest asks for the gym, breakfast, lifts, reception | `scene.goTo("gym")` and so on |
| Identity check starts (depth + face) | `scene.face("scan")` |
| Check passed | `scene.face("happy")`, then `scene.goTo("room214")` for an escort |
| Check failed / low confidence | `scene.face("sorry")`, `scene.say(...)`, `scene.goTo("reception")` |
| Session locked, nobody around | `scene.goTo("dock")`, then `scene.face("sleep")` |

## JavaScript API (`window.bellbot`)

- `goTo(place)`: returns a promise; sends `{type: "arrived", place}` when there.
- `face(mode)`: idle, listen, speak, think, happy, sorry, sleep, scan.
  The avatar's ready, listening, thinking, speaking work too.
- `say(text, seconds?)`, `listen(on)`, `tilt(deg | null)`, `lookAtGuest()`, `showGuest(on)`.
- `runDemo(name, arg?)`, `stopDemo()`, `pause()`, `resume()`, `places()`, `state()`.
- `printKey({ room })`: the reception desk's key-card encoder writes a key card for `room` and drops it in its tray
  (the camera frames the desk meanwhile); `collectKey()` hides the card. The hotel's lock system issues the key, not BellBot.
- Events go to `window.webkit.messageHandlers.bellbot` when present, else to the console:
  ready, departed, arrived, sayDone, demoStep, demoDone, keyPrinting, keyPrinted, error.

## Performance

- 60 to 95 draw calls (measured), one soft shadow that follows the robot, pixel ratio capped at 2.
- Rendering stops while the page is hidden; call `pause()` when the panel is off screen.
