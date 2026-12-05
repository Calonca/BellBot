# BellBot iPad concierge

BellBot opens in a 3D hotel lobby. Tap the robot’s tablet to check in. The iPad verifies a hotel-signed demo ID, compares the live guest with its portrait, and uses TrueDepth to open the same stay on return visits. Guests can then request directions, change checkout or book a car.

**Pitch deck:** [open it in your browser](https://calonca.github.io/BellBot/) (3D; arrow keys move between slides).

## Rehearse arrival in a browser

From the repository root, start a local server.

```sh
cd src/robot-sim
python3 -m http.server 8765 --bind 127.0.0.1
```

Open [the local lobby](http://127.0.0.1:8765/), tap the robot’s tablet or **Open tablet**, then enter `ML-2048` for Alex Morgan or `ML-3176` for Noa Keller. Choose the matching specimen to review and confirm the stay. Choose Sam River to see how a mismatch is handled. This fixture-only rehearsal uses a local directory and a scripted comparison. Camera capture, OCR, model inference and depth scans run in the iPad app.

## Run the guest web UI

The iPad screens also run in a desktop browser, served by the one TypeScript server that owns the
durable visit state and runs the concierge as a pi-durable Harness:

```sh
cd src/server && pnpm install && node src/index.ts     # http://127.0.0.1:8791
```

Open <http://127.0.0.1:8791/web-app/> for the full demo: the 3D lobby with BellBot's live screen and voice.
The switch at the bottom left flies between the 3D lobby and the robot screen (2D); `?view=2d` or
`?view=3d` only picks the first view, `?tablet=1` hides the yellow dev buttons, `?audiodebug=1` traces
every clip and keeps what was played. Camera, TrueDepth,
passport scanning and local Apertus stay on the iPad; the browser fakes the sensors and uses the
model endpoint named by `LLM_BASE_URL`.

The first start provisions the **live model** by itself, with no key: pinned llama.cpp b12977 and
Apertus Mini 1.5B Instruct Q4_K_M (the iPad's own GGUF, 980,773,984 bytes, sha256-pinned) into the
git-ignored `.build-voice/` and `Models/`, then serves it on `http://127.0.0.1:8799/v1`. Expect about
1 GB and one to six minutes on the first run (measured: 74 s on a fast link, 337 s on a slow one),
and about 5 s on later starts (cache hit plus model load, nothing downloaded). While it prepares,
`/api/dev/status` answers `"llm": "preparing"`; then `true`. An `LLM_API_KEY` keeps Keera as the
endpoint (the 70B delegation path) and an explicit `LLM_BASE_URL` still wins; `BELLBOT_LIVE_LLM_URL`
names another local endpoint. [Server layout, routes and checks](src/server/README.md) ·
[Web UI](src/web-app/README.md)

## Try the local concierge on a Mac

On an Apple silicon Mac with the Swift 6 compiler, prepare the pinned runtime and model once. These commands download the assets on the first run.

```sh
scripts/prepare-runtime.sh
scripts/prepare-model.sh
```

Run the walkthrough from the repository. After setup it works offline, without an API key or an iPad.

```sh
scripts/demo-local.sh --walkthrough
```

BellBot uses Apertus Mini for conversation and its bundled guide for 11 Basel destinations. Walks start at Maison du Rhin, a fictional hotel that FHNW Campus Dreispitz stands in for. The offline walking directions still trace central Basel and are estimates. The walkthrough also reviews a ride and reopens the local booking before and after confirmation. [Basel SBB](https://www.basel.com/de/attraktionen/bahnhof-basel-sbb-3c8249bc4d)

For interactive chat, run `scripts/demo-local.sh`. Try “Directions to Basel SBB”, “Find nearby cafés” or “Book a car to EuroAirport Basel”. Type `confirm` to save a reviewed ride. Interactive bookings persist under `.build-local-demo/interactive/basel/`. Each scripted walkthrough starts with a fresh stay. Guest check-in, TrueDepth and voice are available in the iPad app.

## Challenge context

The [BellBot challenge brief](https://github.com/Calonca/BellBot/blob/main/challenge_description.md) calls for a standalone guest identity prototype, measured false accepts and rejects, and a contribution from Apertus v1.5 8B or 70B to identity verification. BellBot uses v1.5 8B during passport check-in on the iPad. The face matcher still needs a measured, consent-based evaluation. Physical temi integration is outside the challenge scope.

## Run on an iPad

Colleagues on the build Mac’s Wi-Fi can request and download signed builds from a browser. [Shared iPad builds](tools/ipad-build-server/README.md)

Use a Mac with full Xcode 16.3 or later, an installed iOS SDK, an Apple development signing team and a paired TrueDepth iPad running iPadOS 17 or later with Developer Mode enabled. For newer iPadOS versions, use a compatible Xcode. Keep the iPad connected and unlocked during installation.

Choose the app to install over USB. Each command builds and signs locally, installs its own app, prints the name and build number reported by the iPad, and launches it. Both apps can stay on the same iPad.

```sh
scripts/install-ipad.sh --native   # BellBot
scripts/install-ipad.sh --web      # BellBot Web
```

The Mac downloads checksum-pinned llama.cpp and Apertus Mini when needed. After launch the iPad downloads its speech-recognition model (Parakeet Ultra, 632 MB) and voice (Kokoro) once; voice input is available after that, and typing works from the start. The demo needs no API keys. Set `IPAD_UDID` or `DEVELOPMENT_TEAM` to select a different device or team. Running `scripts/install-ipad.sh` without an interface flag starts the native offline hardware check and waits for the guest walkthrough.

For the selfie demo, tap **Take a selfie** at guest arrival. Review your picture and tap **Use selfie**. BellBot generates a **NO REAL ID · SPECIMEN** card for Mira Rhein on the iPad. Tap **Use this demo ID** to have local Apertus assess its generated fields, then **Continue to face check** and follow the TrueDepth head turn. A match opens a disposable Basel stay. Ending the session discards the demo reservation. The selfie and card stay in memory. The card follows the [event generator’s specimen format](https://github.com/Calonca/BellBot/blob/feat/guest-arrival/Tests/HelblingScanner/alex-morgan.png).

For a booking-backed check-in, use the booking reference field. BellBot fetches the default models by itself: from the first launch it downloads local Apertus v1.5 8B (5.06 GB, from a pinned Hugging Face revision, verified by SHA-256) while the hotel sets up and the guest registers, and the Kokoro v1.0 int8 guest voice (160 MB, the pinned files in `Sources/Concierge/VoiceBench/VoiceModelFiles.swift`, in builds that link sherpa-onnx) next to it, and shows the same progress on the welcome screen and in **Operator setup**. Speech recognition is not downloaded: whisper tiny.en ships in the app (`scripts/prepare-speech.sh`), and **Operator setup** says so under **Guest speech**. A download paused by the lock screen continues on the next launch; **Operator setup** takes the GGUF from Files instead. The default is declared once, in `Sources/Concierge/DefaultModelDownloads.swift` (`DefaultModels`): its rows say what is fetched and where from, `DefaultModels.selection` says which model the app runs, and the picker, the concierge and the web page all read that answer. When the download lands, the app moves from Mini to the 8B by itself unless someone picked a model. Provision the hotel’s public key and issue a signed portrait for a consenting guest before the first check-in. [Issuer setup and two-person iPad test](tools/hotel-id/README.md)

1. Enter `ML-2048` or `ML-3176`. For a signed mock ID, present the file for that booking. For a printed photo specimen, tap **Open camera** and show the photo side to the front camera. For a passport specimen, show the photo page. Follow the live edge guide and capture once when the print is clear. BellBot reads the fields and crops the printed portrait on the iPad. Local Apertus compares the name and document ending with the booking. A staged signed credential supplies the hotel’s reference portrait automatically, or the app prompts for it. Review the stay and tap **Confirm and continue**.
2. Tap **Agree and enroll**. Center your face, turn slightly, then face the camera again. BellBot compares the signed portrait with the live face in the frame that supplied the twelfth depth sample. A match saves a stay-specific template in the device-only Keychain and opens the concierge.
3. On return, enter the same booking and tap **Verify guest**. BellBot checks the current signed enrollment and a fresh TrueDepth scan. Older enrollments created from unsigned specimen cards require a new signed check-in.
4. After verification, tap **Talk to BellBot**, say “Directions to Basel SBB” and tap **Finish recording**. Edit the transcript if needed, tap **Send**, then **View directions**. You can also tap either suggestion bubble for station directions or nearby cafés. **Type a message** opens the keyboard and **History** shows the conversation. Tap the speaker on a reply to hear it again.
5. Say or type “Book a car to EuroAirport Basel.” Tap **Review ride**, choose a pickup time, review the fare and tap **Confirm change**. Under **Guest services**, you can check the saved ride or change checkout. Ride confirmations are stored on this iPad.
6. **End session** or backgrounding the app locks the concierge. Use **Check in another guest** at the gate to start a different arrival. **Clear demo enrollment** requires device-owner authentication and removes the selected guest’s template.

During an installer launch, BellBot also synthesizes and transcribes a sample locally, runs the bundled chat model, checks the Basel guide and confirms a checkout and car in a disposable reservation. That hardware receipt is independent of guest identity. A separate receipt becomes available to the installer when the enrolled guest verifies and the checks pass.

![BellBot’s guest screen with the microphone and Basel suggestions on an iPad](docs/bellbot-ipad.jpg)

The SwiftUI guest screen adapts the team’s live face. Its ears light up during recording, its eyes shift while processing a request, and its mouth moves during playback. Reduce Motion keeps each expression still. [Live face reference](src/pitch/index.html) · [Expression artwork](src/robot-model/faces)

The hotel, bookings and cards are fictional. The Mac issuer signs a portrait and reservation details for 24 hours. An iPad owner approves the public key. On-device signature, booking, portrait and depth checks govern access to the demo stay.

Neon is an operator tool for seeding the two fictional bookings and exporting the snapshot before building the app. Guest check-in reads the bundled JSON offline. No guest scans, booking lookups, assessments or biometric data are sent to Neon. [Directory snapshot](src/robot-sim/GuestDirectory.json) · [Operator seed and export instructions](tools/guest-directory/README.md)

The matcher uses ARKit face geometry, depth frames and a guided head turn. Its thresholds need calibration and its acceptance and rejection rates have not been established. Use consenting participants and demo reservations. Bookings and rides are recorded only in the local demo store. The sample guest’s reservation file survives enrollment reset.

## Choose an inference model

The model switch starts on local **Apertus v1.5 8B** when its verified weights are installed and on bundled **Apertus Mini 1.5B** otherwise. Keera choices include Apertus v1.5 8B and 70B, each in standard and Thinking versions. **Send to Keera** shares the current message with the gateway. Voice starts locally. Open the **Guest services** menu (•••) for speech settings. [Optional speech service](src/speech/README.md) · [BellBot decision map](https://github.com/Calonca/BellBot/issues/1)

Open **Operator setup → Choose a model to test** before guest verification, or **Test selected model** from the guest’s model menu. Choose a model and run the fixed Basel question to see its reply and elapsed time. **Refresh Keera models** loads the catalog for the saved API key. **Send test prompt to Keera** runs a hosted test. To install local 8B, import the 5.06 GB Q4_K_M GGUF through Operator setup. BellBot checks the SHA-256 before making the model available. [Pinned 8B weights](https://huggingface.co/Colby/apertus-v1.5-8b-text-Q4_K_M-GGUF/tree/248ec68a63e219e3f061e4c946fc8a20d63b9975)

To compare on-device text-to-speech models, open the guest’s model menu and choose **Voice models**. [Voice model setup and testing](src/voice-bench/INTEGRATION.md)

If the 8B test app already has the model on a paired development iPad, install both apps under the same development team. With `tidevice==0.12.11` in a Python environment, run `python scripts/copy-ipad-8b.py "$IPAD_UDID" "$DEVELOPMENT_TEAM"`. The helper streams the existing weights over USB and verifies BellBot’s copy before publishing it.

To configure the API key, tap **Operator setup** on the welcome screen. The iPad owner authorizes key changes. The key is kept in the device-only Keychain. For USB setup, run `scripts/install-ipad.sh --configure-keera` and enter the key at the private prompt after signing and installation. The installer’s automatic check always exercises local Mini.

## Monitor passport check-in

In a test build, open **Assessment diagnostics** on the passport result screen for the device’s GPU layer count, prompt and output token counts, load time, generation speed and total assessment time. For a live trace, select the paired iPad in macOS Console and filter by category `PassportAssessment`. Each attempt has its own identifier. Logs contain stage transitions, timings and outcomes. Guest names, document fields, prompts and generated questions stay out of the trace.

For a hands-on check, run `scripts/test-ipad-checkin.sh --manual` with a paired iPad and the local 8B weights installed in BellBot. The script builds BellBot with the `BELLBOT_TEST_GUEST` compilation flag, installs it and opens it for you. Open the guest tablet, tap **Start test guest check-in**, enter `ML-2048`, then use **Read test specimen** with the matching fixture. Confirm the booking and tap **Skip face verification** to enter a disposable guest stay. **End test session** returns to the welcome screen. Ordinary builds keep the TrueDepth step.

For the automated check on the same iPad, run `scripts/test-ipad-checkin.sh`. The UI test is configured to exercise lobby entry, matching and mismatched test specimens, model diagnostics, the confirmation gate and the disposable guest session. It uses injected specimens and skips the physical camera and face scans. Each run saves an Xcode result bundle with the two inference reports under `.build-ipad/check-in/`.

## Run local checks

```sh
swift test
scripts/prepare-model.sh
scripts/prepare-runtime.sh
scripts/test-local-model.sh
scripts/test-keera.sh
scripts/test-wayfinder.sh --local
swiftc Sources/HotelCore/PassportMRZ.swift Sources/Concierge/DepthTemplate.swift Sources/Concierge/GuestEnrollmentStore.swift Sources/HotelCore/DemoPassportCheckIn.swift Tests/DepthChecks/GuestEnrollmentChecks.swift -o .build/guest-enrollment-checks
.build/guest-enrollment-checks
```

Use `scripts/test-keera.sh --live` on the Mac to send two synthetic requests per model to the specified Keera endpoint. The test reads the API key privately, creates a temporary stay per model, confirms checkout and car changes, and reopens each local store.

The Swift package exercises proposal validation, confirmation, persistence, competing updates and action parsing. The model check uses the bundled runtime and weights on an Apple silicon Mac and exercises reservations in a temporary fixture. To run the geometry checks, compile `Sources/Concierge/DepthTemplate.swift` and `Tests/DepthChecks/DepthTemplateChecks.swift` together with `swiftc` and run the executable. Compile `Sources/Concierge/HeadTurnGuide.swift` and `Tests/DepthChecks/HeadTurnGuideChecks.swift` together to exercise the movement sequence. These host checks complement camera testing on a physical iPad.

The English request router narrows the choices to hotel or transport, then uses Apertus to select an action with constrained text generation. For an unresolved request, the booking and car buttons open the same forms. The Mac model check covers eight model-routed messages and two requests the router declines, then reopens the saved checkout and airport pickup. The synthetic geometry checks exercise the face-shape calculation. Physical False Accept Rate (FAR), False Reject Rate (FRR), and iPad latency still need device measurements.

The model is the Q4_K_M GGUF of the Swiss AI Initiative's Apertus Mini v1.1 1.5B Instruct. The native engine uses llama.cpp b12977. The preparation scripts pin the artifacts by SHA-256. The app bundles the model and runtime notices under `Sources/Concierge/Notices`.

## Hack Apertus Basel submission requirements

Template repository for [Hack Apertus](https://hackapertus.ch/) submissions.
Every project keeps the same layout, so organizers and judges find the same
things in the same place.

Submissions must use the v1.5 Apertus model family.
The submission must comply with the [HackApertus T&C](https://hackapertus.ch/terms-and-conditions) and the [model and challenge requirements](https://hackapertus.notion.site/basel-challenges-model-requirements)

## 🎯 The Challenge

Apertus Identity Check - Can A Robot Verify Its Guest?

## 🔧 Resources & Tools

Check our resources & tools page for detailed information:
[Resources & Tools](https://hackapertus.notion.site/basel-resources-tools)

| Models           | URL                                      |
|------------------|------------------------------------------|
| Apertus v1.5 8B  | [huggingface.co/swiss-ai/Apertus-v1.5-8B](https://huggingface.co/swiss-ai/Apertus-v1.5-8B)  |
| Apertus v1.5 70B | [huggingface.co/swiss-ai/Apertus-v1.5-70B](https://huggingface.co/swiss-ai/Apertus-v1.5-70B) |

## The structure

Keep the files and directories as shown below — don't rename or move them.

| Path | What it is |
| --- | --- |
| `README.md` | The submission requirements |
| `technical_report.md` | The deeper write-up: architecture, evaluation, limitations |
| `challenge_description.md` | Complete Challenge description incl. deliverables |
| `LICENSE` | Apache-2.0 |
| `src/` | Your code |

## Environment

- Include instructions for running the project in your technical report.
- Use the following environment variables:
```
LLM_NAME — name and version of the model
LLM_BASE_URL — endpoint base URL
LLM_API_KEY — your API key
```

## 📦 Submission Requirements & Deliverables

The submission must:
1. follow the template repo and include all prerequisite files and definitions
2. run end-to-end when judges try to run it

### Git repo (URL)
- Create your repo from this template (**Use this template**).
- Keep the layout as it is: don't rename or move its files.
- Set the repo to PUBLIC (Settings --> Collaborators --> Manage Visibility)
- Submit the URL of YOUR Git repo.

### Technical Report (pdf)
- Update [technical_report.md](technical_report.md) in this repository with all the details for your submission.
- Upload a pdf of your technical report to the root of the repo, named as `TeamName_Report.pdf`.
- Format: pdf, max. 6 pages w/o references
- Submit the pdf of the technical report.

### Demo video (URL)
- Max. 2 min demo video of your prototype
- Add the link to the **Demo** field at the top of [technical_report.md](technical_report.md)
- Submit the URL of the video.

### Pitch deck (pdf)
- Max. 10 slides
- BellBot's deck: [open the 3D presentation in your browser](https://calonca.github.io/BellBot/) (arrow keys move between slides)

## License

BellBot is released under the Apache License 2.0; see [LICENSE](LICENSE). Copied third-party material — the
development agent skills, the vendored PiDurableKit and its inlined JavaScript packages, the on-device models and
the web fonts — is listed with its licence and upstream revision in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

All Hack Apertus projects are open-sourced. Please check our Terms & Conditions for specific licensing details (6. What you build is open source): https://hackapertus.ch/terms-and-conditions

## Support

### FAQ
💡 https://hackapertus.ch/faq

### Contact

💬 In case you have questions, join the conversation on Discord. Alternatively, send an email to “hello@hackapertus.ch”.
