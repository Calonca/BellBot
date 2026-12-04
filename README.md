# BellBot iPad concierge

A native hotel demo for a physical TrueDepth iPad. A consenting guest enrolls and verifies against a local face-shape template. The camera pauses before the concierge opens. Apertus Mini v1.1 1.5B Instruct interprets short requests on the iPad. The app confirms and saves sample booking changes and car reservations in local storage.

## Challenge context

The [BellBot challenge brief](https://github.com/Calonca/BellBot/blob/main/challenge_description.md) calls for a standalone guest identity prototype, measured false accepts and rejects, and a contribution from Apertus v1.5 8B or 70B to identity verification. This iPad experiment uses Mini v1.1 after authentication. A challenge submission still needs the specified model in the identity workflow and a measured, consent-based evaluation of the matcher. Physical temi integration is outside the challenge scope.

## Run on an iPad

Use a Mac with full Xcode 16.3 or later, an installed iOS SDK, an Apple development signing team and a paired TrueDepth iPad running iPadOS 17 or later with Developer Mode enabled. For newer iPadOS versions, use a compatible Xcode. Keep the iPad connected and unlocked during installation.

```sh
scripts/install-ipad.sh
```

The script downloads checksum-pinned llama.cpp and Q4_K_M model files when needed, builds and signs the app, installs it, and launches an on-device flow check. It picks a single wired iPad and an Apple development certificate. Set `IPAD_UDID` or `DEVELOPMENT_TEAM` to select a different device or team. A release build includes the entire model, so the app can run offline. For a regular launch without the automatic check, open BellBot from the iPad Home Screen, or run the Concierge scheme in Xcode after preparing the model and runtime.

1. Tap **Agree and enroll**, allow camera access, and follow the blink and hold-still prompts. Enrollment saves a device-only Keychain template.
2. Tap **Verify guest** and complete a second scan. During a check launched by the install script, the concierge now tests the booking and car flows in a fresh sample record. A receipt appears on the iPad and the Mac.
3. To use your own demo record, ask “I’d like to extend my stay.” Select a checkout date, review the room total and confirm. Ask “Book a car to Zurich airport.” Enter the destination and pickup time, review the fare and confirm. Review or cancel the ride under **Your car**.
4. **End session** locks the concierge. Moving the app out of the active state also locks the guest session. To delete enrollment, use **Clear demo enrollment** at the locked gate and authenticate as the iPad owner.

The sample stay, prices and rides are fictional. The matcher uses ARKit face geometry, depth frames and a blink challenge. Its thresholds need calibration and its acceptance and rejection rates have not been established. Use consenting participants and demo reservations. The app includes no live booking, dispatch or cloud inference integration. The sample guest’s reservation file survives enrollment reset.

## Run local checks

```sh
swift test
scripts/prepare-model.sh
scripts/prepare-runtime.sh
scripts/test-local-model.sh
```

The Swift package exercises proposal validation, confirmation, persistence, competing updates and action parsing. The model check uses the bundled runtime and weights on an Apple silicon Mac and exercises reservations in a temporary fixture. To run the geometry checks, compile `Sources/Concierge/DepthTemplate.swift` and `Tests/DepthChecks/DepthTemplateChecks.swift` together with `swiftc` and run the executable. These host checks complement camera testing on a physical iPad.

The English request router narrows the choices to hotel or transport, then uses Apertus to select an action with constrained text generation. For an unresolved request, the booking and car buttons open the same forms. The Mac model check covers eight model-routed messages and two requests the router declines, then reopens the saved checkout and airport pickup. The synthetic geometry checks exercise the face-shape calculation. Physical False Accept Rate (FAR), False Reject Rate (FRR), and iPad latency still need device measurements.

The model is the Q4_K_M GGUF of the Swiss AI Initiative's Apertus Mini v1.1 1.5B Instruct. The native engine uses llama.cpp b12977. The preparation scripts pin the artifacts by SHA-256. The app bundles the model and runtime notices under `Sources/Concierge/Notices`.
