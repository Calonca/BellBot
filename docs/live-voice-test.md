# Live voice tests with a per-agent microphone channel

Every agent (or person) testing the browser voice demo gets its own virtual microphone and speaker on the host's PipeWire, so it speaks to its own headless browser with real audio, hears only its own BellBot, and never touches the owner's microphone, speakers or default devices.

## Commands

```sh
scripts/agent-mic.sh up <agent-id>        # bb_mic_<id> (say plays here), bb_mic_<id>_src (browser mic), bb_spk_<id> (browser speaker)
scripts/agent-mic.sh say <agent-id> --text "Help me navigate to the lobby." --lang en   # or a WAV; blocks until played
scripts/agent-mic.sh record <agent-id> out.wav --seconds 10   # what BellBot said into bb_spk_<id>
scripts/agent-mic.sh echo <agent-id> on --volume 30%          # speaker mixed back into the mic (barge-in on echo); off to stop
scripts/agent-mic.sh ls | down <agent-id> | reap --hours 6
```

`up` is idempotent and prints `PULSE_SOURCE` / `PULSE_SINK`. Modules are tagged `bb.agent=<id> bb.created=<epoch>`; `down` removes only that agent's, `reap` removes any older than N hours. Always `down` your channel when done.

## Driving the page

```sh
export BELLBOT_BROWSER=/usr/bin/helium-browser PLAYWRIGHT_MODULE=<dir>/node_modules/playwright-core/index.mjs
node scripts/check-browser-voice.mjs --port 8791 --phase dialogue --mic <agent-id>              # walk + barge-in
node scripts/check-browser-voice.mjs --port 8791 --phase dialogue --mic <agent-id> --lines "What time is breakfast?|Thank you."
node scripts/check-browser-voice.mjs --port 8791 --phase e2e --mic <agent-id> --wav line.wav    # the old phases, on the channel
```

Or from a script: `import { openMicPage } from './scripts/agent-mic-page.mjs'`, then `const bb = await openMicPage({ mic: '<agent-id>', port: 8791 })`, `await bb.armed()`, `await bb.say('...')`, `await bb.waitForReply()` (returns what was heard, the reply text, whether it was spoken), `bb.prepare(text)` to render a line ahead so a barge-in lands while BellBot speaks, `bb.close()`.

How it is wired: the browser runs headless with no DISPLAY, `PULSE_SOURCE`/`PULSE_SINK` set to the agent's channel, Playwright's default `--mute-audio` dropped (the voice goes to `bb_spk_<id>` only) and `--autoplay-policy=no-user-gesture-required`. An init script pins every audio getUserMedia to the device labelled `bb_mic_<id>_src` by deviceId and refuses it when that device is missing: a wrong `PULSE_SOURCE` alone falls back to the owner's default microphone. The camera is a canvas showing a face fixture, so presence arms the microphone as for a guest at the kiosk.

## Why the fake-device check "heard nothing"

`--use-file-for-fake-audio-capture` plays one file looped from browser start, so there is no dialogue timing and the microphone arms mid-sentence. On 8791 (2026-12-05) the fake device's raw capture transcribed cleanly, but the page's own turns from it came back empty ("Sorry, could you say that again?") while the e2e phase still reported PASS, since it does not check the words. Adding the autoplay flag did not change it. The same line through an agent channel was heard exactly. The empty-transcript cause on the fake device was not chased further; use `--mic`.
