# Live voice test on the iPad

Ten minutes, one iPad, one operator. Six checks with a PASS/FAIL line each, on the new audio plane.

**None of this is compiled.** The Swift added for this protocol (`VoiceTrace` in `ConversationAudio.swift`, the
noise probe in `ModelSelectionSetup.swift`) has never been through a Swift compiler. If the build fails,
start at [Triage](#triage-the-first-build-failures).

The plane is `Sources/Concierge/ConversationAudio.swift`: one `AVAudioEngine`, `.playAndRecord` + `.voiceChat`,
voice processing on the input node, a 20 ms energy gate with an adaptive floor, a 400 ms silence endpoint, a
resume window, barge-in with a 1 s pre-roll, and clause-by-clause playback. `WayfinderVoice` drives it.

## 1. Install and launch with the trace (2 min)

```sh
cd /path/to/BellBot-voice-phase0-audit
export IPAD_UDID=<the iPad's identifier from: xcrun devicectl list devices>
scripts/install-ipad.sh --native
```

That builds, signs, installs and launches BellBot. It does not pass the trace switch, so relaunch once with it:

```sh
bundle=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' \
  .build-ipad/Build/Products/Release-iphoneos/Concierge.app/Info.plist)
DEVICECTL_CHILD_BELLBOT_VOICE_TRACE=1 \
  xcrun devicectl device process launch --device "$IPAD_UDID" --terminate-existing "$bundle"
```

`devicectl` forwards any `DEVICECTL_CHILD_*` variable into the launched app, which is how
`install-ipad.sh` already passes `BELLBOT_FORCE_OFFLINE`. `BELLBOT_VOICE_TRACE=1` is the only switch for the
instrumentation: it is not build-flag dependent, so a normal Release build carries it and prints nothing until
it is set.

**Build-server alternative:** on the Mac with Xcode run `scripts/start-ipad-build-server.sh`, open the HTTPS
address it prints on the same Wi-Fi, sign in as **team**, select **Build with native UI**, then **Download signed
IPA** and drag it onto the iPad in Apple Configurator. The trace still needs the `devicectl` relaunch above, so
run that from the build Mac.

Now open **Console.app**, pick the iPad under *Devices*, press **Start streaming**, and filter on
`BellBot voice turn`. (Or `idevicesyslog -m 'BellBot voice turn'` if libimobiledevice is installed.)

Then, on the iPad: **Chat as Alex Morgan**. The voice button is the mint capsule labelled **Talk to BellBot**
(`guestVoice`); the state line under it reads *On-device voice* (`guestState`). Check the **⋯ Guest services**
menu once and make sure **Read voice replies aloud** is on and **Send audio and reply text to hotel speech
service** is off — that toggle is hidden in the sample chat, so check (f) needs a real guest session.

## 2. The line every turn prints

One `NSLog` line per turn, from `VoiceTrace.flush()`:

```
BellBot voice turn id=%@ start=%ldms end=%ldms silence=%ldms transcribe=%ldms answer=%ldms lastAudio=%ldms clauses=%ld interrupted=%@ clause=%ld peak=%.3f voiced=%.2f text=%@
```

Example:

```
BellBot voice turn id=6F2B4C10-… start=18432ms end=2140ms silence=412ms transcribe=805ms answer=1372ms lastAudio=4210ms clauses=3 interrupted=no clause=0 peak=0.121 voiced=0.63 text=What time is checkout?
```

| Field | Meaning |
|---|---|
| `start` | ms on the session clock at turn start (the tap on **Talk to BellBot**) |
| `end` | how long the guest spoke before the endpoint; `-1` means the turn never reached one |
| `silence` | ms between the last voiced 20 ms frame and the endpoint; the gate is set to 400 |
| `transcribe` | ms from the endpoint to the finished transcript |
| `answer` | ms from the endpoint to the first audio out; this is the wait the guest feels |
| `lastAudio` | ms from the endpoint to the end of the last clause that played |
| `clauses` | clauses handed to the speaker (`SpokenReply.clauses`) |
| `interrupted`, `clause` | the guest took the floor, and after which clause |
| `peak`, `voiced` | loudest 20 ms RMS of the turn, and the fraction of frames the gate called voiced |
| `text` | the transcript; `—` when the turn produced none |

A turn that is dropped for silence logs a line with `end=-1`, `clauses=0`, `text=—`. A turn the guest resumes
logs twice: first the abandoned read (`end=-1`, `text=—`), then the answer.

## 3. The protocol

Say every line twice if a check fails, before writing it down. Time budget in brackets.

### (a) Turn end, no second tap [2 min]

Tap **Talk to BellBot**. Say: *"What time is checkout?"* Stop talking and count to one.

| | |
|---|---|
| **PASS** | The button returns to **Talk to BellBot**, one line appears, the reply starts inside that second, and it says the checkout time without a tap. `silence` 350–520, `end` 1000–4000, `answer` ≤ 1400 on Keera and ≤ 2600 on the local 8B. |
| **FAIL** | No line at all (the gate never fired) · `answer` > 2500 · the screen stays on *Listening* or *Transcribe recording* · the reply needs **Finish recording** pressed by hand. |

### (b) Barge-in [2 min]

Tap, say: *"Book a car to EuroAirport Basel."* While the reply is speaking (it is several clauses), talk over
it at normal volume: *"Wait, make it tomorrow morning."*

| | |
|---|---|
| **PASS** | The voice stops within about half a second, `interrupted=yes` with `clause` ≥ 1, and a second line follows whose `text` is those words and which is answered. `lastAudio` is shorter than a completed reply. |
| **FAIL** | The reply talks over the guest · `interrupted=no` · `interrupted=yes` but `text=—` (the words were dropped, only the stop happened) · the phrase is answered only after a second tap. |

### (c) Resume inside the pause [2 min]

Tap, say: *"I need a taxi to the"* — pause about 600 ms (one slow count) — *"airport."* Then stop.

| | |
|---|---|
| **PASS** | Exactly one answer, and it is to the whole sentence. Two lines: the abandoned read (`end=-1`, `text=—`) then the answer, whose `text` contains both halves. |
| **FAIL** | Two answers · the first line already carries `text=I need a taxi to the` and a reply · `end` on the second line is under 200 ms (the pause was read as the end). |

### (d) Room noise [1 min]

Tap, stay completely silent for 4 seconds, then tap **Finish recording**.

| | |
|---|---|
| **PASS** | Nothing is answered. The line shows `end=-1`, `clauses=0`, `text=—`; the screen returns to **Talk to BellBot**. |
| **FAIL** | A line with a transcript, especially the single word `You` · any reply to the silence · the screen stuck on *Listening*. |

Then the actual bug, which is not this turn but the transcription behind it: **Operator setup → Noise probe → Run
noise probe**, stay silent for the three seconds. This records 3 s at 16 kHz mono — the guest path's own
container — and runs the bundled Whisper tiny.en.

| | |
|---|---|
| **PASS** | The probe answers "no words: the guard held." |
| **FAIL** | The probe shows a quoted **one word** and "this is the reported bug". Host experiments say it will: room noise comes back as `You` with `no_speech_prob` around 4e-05, far under the wrapper's 0.85 guard, and only Silero rejects it. Write down the words and whether the guest turn above was sent. |

### (e) Echo, nobody talking [1 min]

Send a turn that gets a long reply — tap and say *"Tell me about the hotel"*, or type it and press send — then
put your hands in your lap and let the whole reply play. Nobody speaks.

| | |
|---|---|
| **PASS** | One line, `interrupted=no`, `lastAudio` ≥ 3000, playback runs to the end and the state returns to *Talk to BellBot*. |
| **FAIL** | `interrupted=yes` with `text=—` (the robot heard itself) · the reply restarts or repeats a clause · the app answers its own voice. If it fails here, echo cancellation is not on — the console shows `tapped` fell back to the non-voice-processing tap only when `setVoiceProcessingEnabled` threw. |

### (f) The hotel speech path is unchanged [2 min]

This needs a real guest session — the toggle is hidden in the sample chat (`localGuestServicesOnly`).
Check in as the guest (or run `scripts/test-ipad-checkin.sh --manual` and use the test guest), open **⋯ Guest
services**, turn on **Send audio and reply text to hotel speech service**, then take one turn: *"Is my room
ready?"*

| | |
|---|---|
| **PASS** | The transcript appears, the hotel voice answers, the state line reads *Hotel speech service*, and **no** `BellBot voice turn` line is printed — the old record-then-upload path did not touch the plane. |
| **FAIL** | A plane line appears for that turn · the turn ends on 400 ms instead of the hotel path's 1.2 s · `HTTP 4xx/5xx` instead of a transcript. |

### Record it

| # | Check | Result | Numbers |
|---|---|---|---|
| a | Turn end, no second tap | | silence / answer |
| b | Barge-in | | clause / lastAudio |
| c | Resume | | lines / end |
| d | Noise, silent turn | | text |
| d′ | Noise probe | | quoted words |
| e | Echo | | interrupted / lastAudio |
| f | Hotel speech path | | plane line? |

## Triage: the first-build failures

Nobody has compiled this. In likely order:

**1. AVFoundation call shapes.** `ConversationAudio.swift` was written from the headers, not against a
compiler. Expect:
```
error: value of type 'AVAudioInputNode' has no member 'setVoiceProcessingEnabled'
error: extra argument 'completionCallbackType' in call
error: cannot convert value of type '(AVAudioPlayerNodeCompletionCallbackType) -> Void' to expected
       argument type 'AVAudioPlayerNodeCompletionHandler?'
```
`setVoiceProcessingEnabled(_:)` is on `AVAudioInputNode` (iOS 13+), `scheduleBuffer(_:at:options:completionCallbackType:completionHandler:)`
is iOS 11+ with a `@Sendable` handler. If only the callback shape is wrong, drop the label and use
`scheduleBuffer(buffer, at: nil, options: []) { _ in … }` — it still fires on stop, which `finishPlayback`
already handles with `playID`. Also check `AVAudioApplication.shared.recordPermission` (iOS 17+) against the
deployment target in `Concierge.xcconfig`.

**2. Actor isolation on the plane's init.** `WayfinderVoice` is `@MainActor final class … : NSObject` and holds
`private let plane = ConversationAudioPlane()`, whose type is `@MainActor`. Under Swift 6:
```
error: call to main actor-isolated initializer 'init()' in a synchronous nonisolated context
```
or, on the `[weak self]` in the playback completion:
```
error: capture of 'self' with non-sendable type 'ConversationAudioPlane?' in a '@Sendable' closure
```
Fix by making the property `private var plane: ConversationAudioPlane!` set in `init()`, or mark
`ConversationAudioPlane.init()` `nonisolated` (it only builds an `AVAudioEngine`), and keep every hop back to
the plane inside `Task { @MainActor in … }`.

**3. The `installTap` ordering.** A compile is not enough here: the wrong order is a crash at launch, not a
diagnostic. `*** Terminating app due to uncaught exception 'com.apple.coreaudio.avfaudio',
reason: 'required condition is false: nullptr == Tap()'` means a tap is already on bus 0 — either `stop()` did
not remove it, or `start()` was entered twice; the guard is `isRunning`/`tapped`, and `stop()` sets both.
`reason: 'required condition is false: format.sampleRate == hwFormat.sampleRate'` means the format was read
before `setVoiceProcessingEnabled(true)` swapped it — the tap must be installed with
`node.outputFormat(forBus: 0)` **after** enabling voice processing and after `setActive(true)`, which the
current order does. If instead `beginTurn()` throws `VoiceError.microphone`, both taps failed to install and the
UI says "Allow microphone access for BellBot in Settings" even though permission was granted.

**4. The `AVAudioConverter` input block.** The block may return `nil` only with `.noDataNow`/`.endOfStream`;
returning `nil` with `.haveData` spins forever and the app freezes on the first buffer with no log. The resampler
is 48 kHz stereo → 16 kHz mono; if `AVAudioConverter(from:to:)` returns `nil`, `MicrophoneQueue`'s failable init
returns `nil`, `installTap` returns `false` for both taps, and the failure surfaces as the microphone error — not
as a conversion error. Watch for
`error: cannot pass immutable value as inout argument: 'error' is a 'let' constant` if `var error: NSError?` was
declared `let` above the block.

**5. The two `#if BELLBOT_TEST_GUEST` blocks.** They are in `WayfinderVoice` (`journey`, `transcriptReply`,
`playingTranscriptReply`) and in `WayfinderChatView` (`@Environment(\.guestJourney)`). The flag only arrives
through `scripts/test-ipad-checkin.sh`, never through `install-ipad.sh`, so a mismatch shows up as
```
error: cannot find type 'GuestJourneyEvidence' in scope
error: value of type 'EnvironmentValues' has no member 'guestJourney'
error: cannot find 'journey' in scope
```
Those blocks are the only conditional compilation in the voice path. The turn trace is deliberately **not**
inside them (`VoiceTrace` in `ConversationAudio.swift` is always compiled and gated at runtime by
`BELLBOT_VOICE_TRACE`), so the instrumentation cannot be the thing that fails to build — and if you build with
`BELLBOT_TEST_GUEST` for the check-in test, the trace still works.
