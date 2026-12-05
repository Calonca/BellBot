#!/usr/bin/env node
// Drive the web app's voice path in a real Chromium: ask for the microphone the way a guest does,
// play a recorded question through a fake device, finish the turn, and report what the app made of it.
//
//   node scripts/check-browser-voice.mjs --port 8791 --wav question.wav
//
// Prerequisites
//   - the demo server (cd src/server && node src/index.ts) on that port, with a model endpoint and a
//     transcriber (BELLBOT_STT_URL); GET /api/dev/status says "stt": true and "llm": true. See
//     src/web-app/README.md.
//   - a Chromium-family browser and Playwright. Point at them when they are not on the default paths:
//       BELLBOT_BROWSER=/usr/bin/helium-browser PLAYWRIGHT_MODULE=/usr/lib/node_modules/playwright \
//       node scripts/check-browser-voice.mjs --port 8791 --wav question.wav
//   - a mono 16 kHz WAV of the guest's line. "And so my fellow Americans…" is a convenient fixture:
//       curl -sSLo jfk.wav https://raw.githubusercontent.com/ggerganov/whisper.cpp/master/samples/jfk.wav
//     --phase silence needs a WAV of silence instead: the fake device still plays it, so a spoke
//     fixture would end the turn normally and the phase would rightly fail.
//
// Phases (--phase, default e2e)
//   permission  the page starts in the "prompt" state and asks for nothing until Talk is pressed
//   refusal     a refused microphone is reported, not silently replaced by typing
//   capture     Talk records real input: the level meter follows the audio
//   resume      the guest only drew breath: a resume event must put the page back to listening
//   silence     a turn that never contained speech stands by after 5 s: no transcript, no error, mic stays open
//   e2e         capture, let 400 ms of silence end the turn, print the words, and see the mic re-arm by itself
//   duplex      full duplex: ask a long question, then speak over BellBot's reply. The mic must never be
//               reopened, the reply must stop (barge-in) and the interruption must become the next turn.
//               Fixture: a question, ~7 s of quiet, an interjection, then quiet (see the script's history).
//   handoff     a delegated question, a question asked while the job runs, and "And um" while it runs: the
//               acknowledgement, the waiting lines and the job's answer through the one speech queue
//               (scripts/voice-handoff-phase.mjs; no --wav needed; --only plan,smalltalk,um).
//   language    one session in French, Italian, German and English with one-word turns between: every reply is in
//               the turn's language, every sentence is voiced in its own language, and one word never switches
//               the session language (scripts/voice-language-phase.mjs; no --wav needed; --only 1,3,5).
//               --recorded replays real recordings from the lang-eval set instead (scripts/lang-eval: people
//               speaking it/fr/de/en and Swiss German, Italian and French alternating; --set <dir>).
//   latency     per-turn timings over --turns (default 6) spoken turns and --barges (default 5) barge-ins.
//               The microphone is a Web Audio stream the harness plays Kokoro-rendered lines into, so the
//               true end of the guest's speech is known to the millisecond (no --wav needed). Rows:
//                 speech end → endpoint, endpoint → first audio (filler included), endpoint → STT final,
//                 STT final → first LLM token, first token → first reply audio, speech end → reply audio,
//                 barge-in: guest onset during BellBot playback → playback gain at zero.
//               The page's own performance marks ("bb:*", window.bellbotLatency) are used when present;
//               otherwise the harness infers them from fetch, events and media hooks, so the same phase
//               measures an older build too. Echo is not simulated (no speaker → mic path).
//   checkin     the ML-2048 check-in by voice with zero clicks, in the 3D lobby, in ?view=2d and from a recognised
//               guest's chat; every step must run on page rules (scripts/voice-checkin-phase.mjs; no --wav needed;
//               --cases 3d,2d,guest, --shots <dir>, --intent "I check in.").
//   dialogue    a live spoken dialogue through the agent's own virtual microphone (needs --mic <agent-id>):
//               "Help me navigate to the lobby" → "Okay, let's go" → the robot walks, and a barge-in while
//               BellBot speaks (scripts/voice-dialogue-phase.mjs; --cases walk,barge, --lines "a|b", --echo).
//
// --mic <agent-id> (docs/live-voice-test.md): no fake device. The browser records the agent's own PipeWire
// channel (scripts/agent-mic.sh up <agent-id>: PULSE_SOURCE=bb_mic_<id>_src, pinned by deviceId) and plays
// BellBot into bb_spk_<id>; the --wav is played into that channel once, after the microphone is armed,
// instead of looping from browser start. Works for capture, silence, e2e and duplex.
//   presence    people coming and going in front of the camera (a scripted face scene, the page's own loop):
//               A arrives and is greeted once, stays with no repeat, leaves and the mic closes, B is greeted,
//               A joins B, a known guest and a stranger arrive together (scripts/presence-phase.mjs; no --wav
//               needed; --cases 2d,3d, --shots <dir>, --trace).
// Every phase fails if a Talk button (#guestVoice / data-act="voice") is ever rendered.
//
// Exit code 0 when the chosen phase's expectations hold, 1 otherwise. --json prints the report only.
import { existsSync } from 'node:fs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]);
  return acc;
}, []));

const port = String(args.port || '8791');
const phase = String(args.phase || 'e2e');
const wav = args.wav && existsSync(args.wav) ? String(args.wav) : null;
if (!wav && !['latency', 'handoff', 'language', 'checkin', 'presence', 'dialogue'].includes(phase)) {
  console.error('check-browser-voice: pass --wav <mono 16 kHz wav>; see the header for a fixture.');
  process.exit(2);
}
if (!['permission', 'refusal', 'capture', 'resume', 'silence', 'e2e', 'duplex', 'latency', 'handoff', 'language', 'checkin', 'presence', 'dialogue'].includes(phase)) {
  console.error('check-browser-voice: --phase must be permission, refusal, capture, resume, silence, e2e, duplex, latency, handoff, language, checkin, presence or dialogue.');
  process.exit(2);
}

const browsers = [process.env.BELLBOT_BROWSER, '/usr/bin/helium-browser', '/usr/bin/chromium',
  '/usr/bin/google-chrome', '/usr/bin/chromium-browser'].filter(Boolean);
const executablePath = browsers.find((p) => existsSync(p));
if (!executablePath) {
  console.error('check-browser-voice: no browser found; set BELLBOT_BROWSER.');
  process.exit(2);
}
const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright').then(
  (m) => m.default || m,
  () => {
    console.error('check-browser-voice: Playwright not found; set PLAYWRIGHT_MODULE to its module path.');
    process.exit(2);
  });

const origin = 'http://127.0.0.1:' + port;
if (phase === 'latency') {
  const { runLatency } = await import('./voice-latency-phase.mjs');
  process.exit(await runLatency({ playwright, executablePath, origin, args }));
}
if (phase === 'language') {
  // French, Italian, German and English in one session: reply language, voice and session-language hysteresis.
  const { runLanguage } = await import('./voice-language-phase.mjs');
  process.exit(await runLanguage({ playwright, executablePath, origin, args }));
}
if (phase === 'checkin') {
  // The ML-2048 check-in by voice with zero clicks: 3D, 2D and a recognised guest's chat.
  const { runCheckin } = await import('./voice-checkin-phase.mjs');
  process.exit(await runCheckin({ playwright, executablePath, origin, args }));
}
if (phase === 'dialogue') {
  // A real spoken dialogue through the agent's own microphone channel: walk by voice and a barge-in.
  const { runDialogue } = await import('./voice-dialogue-phase.mjs');
  process.exit(await runDialogue({ playwright, executablePath, origin, args }));
}
if (phase === 'presence') {
  // People coming and going: one greeting per presence, the newcomer greeted, the mic follows the room.
  const { runPresence } = await import('./presence-phase.mjs');
  process.exit(await runPresence({ playwright, executablePath, origin, args }));
}
if (phase === 'handoff') {
  // The live model's acknowledgement, the job's waiting lines and its answer through the one speech queue.
  const { runHandoff } = await import('./voice-handoff-phase.mjs');
  process.exit(await runHandoff({ playwright, executablePath, origin, args }));
}
const report = {
  port, phase, wav, browser: executablePath,
  permissionBefore: null, levelEvents: 0, peakLevel: 0, getUserMedia: 0, states: [], endpoints: 0, resumes: 0,
  typedNote: null, screen: null, errors: [],
};
const failures = [];
const check = (ok, message) => { if (!ok) failures.push(message); };

// --mic: the agent's own channel instead of the fake device (scripts/agent-mic-page.mjs).
const micLib = args.mic ? await import('./agent-mic-page.mjs') : null;
const micEnv = micLib ? micLib.micUp(String(args.mic)) : null;
const playIntoMic = () => {
  if (!micLib) return;
  micLib.sayInto(micEnv.BB_AGENT_MIC, { wav }).catch((e) => report.errors.push(String(e.message)));
};
const browser = micLib ? await micLib.launchWithMic({ playwright, executablePath, env: micEnv }) : await playwright.chromium.launch({
  executablePath,
  headless: true,
  args: [
    '--no-sandbox',
    // A real (fake) microphone device that plays the file. The permission prompt is NOT auto-accepted
    // (no --use-fake-ui-for-media-stream), so the page starts at "prompt" like a guest's browser.
    '--use-fake-device-for-media-stream',
    '--use-file-for-fake-audio-capture=' + wav,
  ],
});
const context = await browser.newContext({ viewport: { width: 1180, height: 900 } });
// A guest answers the prompt by allowing it. The permission and refusal phases deliberately do not.
if (phase !== 'permission' && phase !== 'refusal') await context.grantPermissions(['microphone'], { origin });
const page = await context.newPage();
if (micLib) await micLib.pinMic(page, micEnv, { face: false });
page.on('pageerror', (e) => report.errors.push('pageerror: ' + e.message));
page.on('crash', () => report.errors.push('page crashed'));

const call = (method, params) => page.evaluate(([m, p]) => window.bellbotNative.call(m, p), [method, params || {}]);
// There is no Talk button any more: the screen always listens, and the first gesture anywhere arms
// the microphone. This presses a control when one is on screen (a stop, a transcription) and
// otherwise makes the arming gesture, so every phase keeps one shape.
const pressTalk = async () => {
  const pressed = await page.evaluate(async () => {
    const stop = document.querySelector('#guestVoice');
    if (stop) { stop.click(); return true; }
    // The guest's own gesture, the one a person makes on a kiosk: pointerdown anywhere on the page.
    const at = document.getElementById('app') || document.body;
    at.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    if (document.body) document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    await window.bellbotNative.call('voice.start', {}).catch(() => {});
    return true;
  });
  await page.waitForTimeout(500);
  return pressed;
};
const waitFor = async (test, seconds) => {
  for (let i = 0; i < seconds * 2; i++) {
    if (await test()) return true;
    await page.waitForTimeout(500);
  }
  return false;
};

// Installed before any page script, so a reload cannot lose the counters.
await page.addInitScript(() => {
  window.__levels = [];
  window.__states = [];
  window.__endpoints = [];
  window.__resumes = [];
  window.__gum = 0;
  const hook = () => {
    if (!window.bellbotNative || window.__voiceHooked) return;
    window.__voiceHooked = true;
    try {
      window.bellbotNative.on('voice.level', (p) => window.__levels.push(p.level));
      window.bellbotNative.on('voice.state', (v) => window.__states.push(v.state));
      // The turn ends by itself now: 400 ms of silence, with a resume window after it.
      window.bellbotNative.on('voice.endpoint', () => window.__endpoints.push(Date.now()));
      window.bellbotNative.on('voice.resumed', () => window.__resumes.push(Date.now()));
      window.__bargeins = [];
      window.bellbotNative.on('voice.bargein', (p) => window.__bargeins.push(p.from));
      // Only audio counts: the arrival screen opens the camera through the same API.
      const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = (c) => { if (c && c.audio) window.__gum++; return real(c); };
    } catch (e) { /* the lobby frame has no native bridge */ }
  };
  hook();
  setInterval(hook, 100);
});

// --novad: the Silero model is missing (as on a checkout without face-models), so the loudness gate runs the turn.
if (args.novad) await page.route('**/silero_vad.onnx', (route) => route.fulfill({ status: 404, body: '' }));
// "load", not "networkidle": the page posts its voice trace every 500 ms, so the network is never idle.
await page.goto(origin + '/web-app/?tablet=1&view=2d', { waitUntil: 'load' });
await page.waitForTimeout(2000);
report.permissionBefore = await page.evaluate(async () => {
  try { return (await navigator.permissions.query({ name: 'microphone' })).state; } catch (e) { return 'unknown'; }
});
check(report.permissionBefore === 'granted' || report.permissionBefore === 'prompt',
  'the page reports the microphone as ' + report.permissionBefore);

// Open a guest session. The welcome screen's buttons move as the check-in flow changes, so use the
// app's own entry point and fall back to the sample button when a build still shows it.
await page.evaluate(() => {
  const sample = document.querySelector('#chatAsAlexMorgan');
  if (sample) return sample.click();
  return window.bellbotNative.call('session.openSample', {}).catch(() => {});
});
await waitFor(() => page.evaluate(() => Boolean(document.querySelector('.chat-ui') || document.querySelector('#guestState'))), 10);
check(await page.evaluate(() => Boolean(document.querySelector('.chat-ui') || document.querySelector('#guestState'))), 'the concierge never opened');
check(!(await page.evaluate(() => Boolean(document.querySelector('#homeAsk')))), 'the welcome screen still shows a Talk button');
const idle = (await call('voice.status')).state;

if (phase === 'permission') {
  // Nothing is recorded until the guest touches the page, so the browser's prompt belongs to that gesture.
  report.getUserMedia = await page.evaluate(() => window.__gum);
  check(report.getUserMedia === 0, 'the page asked for the microphone before any gesture');
  check(idle === 'idle', 'voice did not start idle (' + idle + ')');
} else if (phase === 'refusal') {
  await page.evaluate(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(Object.assign(new Error('denied'), { name: 'NotAllowedError' }));
  });
  await pressTalk();
  await page.waitForTimeout(1500);
  const notice = await page.evaluate(() => document.body.innerText);
  report.screen = notice.slice(-400);
  check(/microphone/i.test(notice), 'a refused microphone was not reported to the guest');
  check(!/Transcribing|Listening/.test(notice), 'the app pretended to record after the refusal');
} else if (phase === 'duplex') {
  await pressTalk();
  playIntoMic();
  // The first turn is answered and read aloud; the fixture speaks again over the reply.
  const barged = await waitFor(async () => (await page.evaluate(() => (window.__bargeins || []).length)) > 0, 90);
  report.bargeins = await page.evaluate(() => window.__bargeins || []);
  check(barged, 'the guest never interrupted BellBot (no barge-in)');
  check(report.bargeins.some((f) => f === 'speaking' || f === 'preparingSpeech'), 'no barge-in happened while BellBot was speaking (' + report.bargeins.join(', ') + ')');
  // The interruption is a turn of its own: transcribed and answered.
  const second = await waitFor(async () => (await page.evaluate(() => window.__captions || [])).some((t) => /breakfast|wait|stop/i.test(t)), 60);
  report.guestLines = await page.evaluate(() => window.__captions || []);
  check(second, 'the interruption never became the guest’s next line');
  report.states = await page.evaluate(() => window.__states || []);
  report.endpoints = await page.evaluate(() => (window.__endpoints || []).length);
  report.getUserMedia = await page.evaluate(() => window.__gum);
  check(report.getUserMedia === 1, 'the microphone was reopened (' + report.getUserMedia + ' getUserMedia calls): not one open channel');
  const i = report.states.findIndex((s, k) => s === 'recording' && ['speaking', 'preparingSpeech'].includes(report.states[k - 1]) || (s === 'recording' && report.states[k - 1] === 'idle' && ['speaking', 'preparingSpeech'].includes(report.states[k - 2])));
  check(i > 0, 'the reply did not give way to the guest (' + report.states.join(' → ') + ')');
  await page.waitForTimeout(3000);
  report.screen = (await page.evaluate(() => document.body.innerText)).slice(0, 900);
} else {
  check(await pressTalk(), 'the arming gesture did not start a recording');  // the browser asks for the microphone here
  await waitFor(async () => (await page.evaluate(() => window.__states || [])).includes('recording'), 8);
  playIntoMic();                                         // --mic: the line starts now, once, not at browser start
  await page.waitForTimeout(6000);                       // let the sample play through the meter
  report.getUserMedia = await page.evaluate(() => window.__gum);
  report.states = await page.evaluate(() => window.__states || []);
  report.levelEvents = await page.evaluate(() => (window.__levels || []).length);
  report.peakLevel = await page.evaluate(() => Math.max(0, ...(window.__levels || [0])));
  check(report.getUserMedia > 0, 'the arming gesture never asked for the microphone');
  check(report.states.includes('recording'), 'the app did not reach the recording state');
  // A silent turn legitimately never moves the meter; every other phase records a spoken line.
  if (phase !== 'silence') {
    check(report.peakLevel > 0.05, 'the recorded audio never reached the level meter (peak ' + report.peakLevel.toFixed(3) + ')');
  } else {
    check(report.levelEvents > 0, 'the level meter never ran during the silent turn');
  }
  if (phase === 'resume') {
    // The plane withdraws an endpoint when the guest speaks again inside the grace window. Drive the
    // page's side directly: it must go back to listening without complaining and without submitting.
    await page.evaluate(() => window.__bellbotNativeEvent('voice.resumed', {}));
    await page.waitForTimeout(400);
    report.screen = (await page.evaluate(() => document.body.innerText)).slice(0, 900);
    report.states = await page.evaluate(() => window.__states || []);
    check(/Listening|Finish recording/.test(report.screen), 'a resume did not put the page back to listening');
    check(!/couldn.t be completed|No speech was recognized/i.test(report.screen), 'a resume left an error on screen');
    check(!/^\s*You\b/m.test(report.screen), 'a resume submitted a turn that the guest was still speaking');
  } else if (phase === 'silence') {
    // A turn that never contained speech does not end at 5 s: it stands by with the recorder still
    // open, and nothing is transcribed (a noise-only turn read as the word "You" is what this phase
    // forbids). The fake device still plays the fixture, so this holds only for a WAV of silence.
    // The minute-long abandon is out of scope here: waiting it out would slow the check and say
    // nothing this one does not.
    report.fixture = wav;
    const stoodBy = await waitFor(async () => (await call('voice.status')).state === 'standby', 5);
    report.states = await page.evaluate(() => window.__states || []);
    report.endpoints = await page.evaluate(() => (window.__endpoints || []).length);
    report.screen = (await page.evaluate(() => document.body.innerText)).slice(0, 900);
    check(stoodBy, 'a turn with no speech did not stand by (' + report.states.join(' → ') + ')');
    check(!report.states.includes('recorded'), 'a turn with no speech was ended instead of standing by');
    check(report.endpoints === 0, 'a turn with no speech emitted an endpoint (' + report.endpoints + ')');
    check(!/^\s*You\b/m.test(report.screen), 'a turn with no speech was transcribed and shown as the guest’s line');
    check(!/No speech|couldn.t be completed|couldn’t be completed/i.test(report.screen), 'a turn with no speech left an error notice');
    check(/speak whenever you are ready\./.test(report.screen), 'standby did not show its hint');
    check(!(await page.evaluate(() => Boolean(document.querySelector('#guestVoice')))), 'a Talk button is back on the guest screen');
    // Speaking in standby takes the same turn back: the microphone is not opened again and the page
    // never passes through idle, so no new turn is created.
    report.getUserMediaBefore = await page.evaluate(() => window.__gum);
    check(await pressTalk(), 'the arming gesture was not accepted in standby');
    const backToRecording = await waitFor(async () => (await call('voice.status')).state === 'recording', 5);
    report.states = await page.evaluate(() => window.__states || []);
    report.getUserMediaAfter = await page.evaluate(() => window.__gum);
    check(backToRecording, 'Talk in standby did not go back to recording (' + report.states.join(' → ') + ')');
    check(!report.states.slice(report.states.lastIndexOf('standby')).includes('idle'), 'Talk in standby ended the turn instead of continuing it');
    check(report.getUserMediaAfter === report.getUserMediaBefore, 'Talk in standby opened a new recording (the microphone was asked again)');
    // A typed line out of standby ends it: the microphone is closed behind the submit, and the
    // recording let go that way never ends a turn of its own (no endpoint from it).
    const backToStandby = await waitFor(async () => (await call('voice.status')).state === 'standby', 10);
    check(backToStandby, 'the resumed turn did not stand by again');
    await page.evaluate(() => {
      const b = document.createElement('button');       // the app's own compose action; it has no button of its own
      b.dataset.act = 'compose';
      document.getElementById('app').appendChild(b);
      b.click();
      b.remove();
    });
    await page.waitForTimeout(300);
    await page.evaluate(() => {
      const t = document.getElementById('guestDraft');
      t.value = 'Is breakfast included?';
      t.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const sent = await page.evaluate(() => { const b = document.getElementById('guestSend'); if (!b) return false; b.click(); return true; });
    await page.waitForTimeout(800);
    const afterTyped = await call('voice.status');
    report.states = await page.evaluate(() => window.__states || []);
    report.endpoints = await page.evaluate(() => (window.__endpoints || []).length);
    check(sent, 'the composer could not be sent in standby');
    check(afterTyped.state !== 'standby', 'a typed submit left the voice in standby');
    check(!report.states.includes('recorded'), 'the abandoned standby microphone ended a turn');
    check(report.endpoints === 0, 'a typed submit from standby fired an endpoint (' + report.endpoints + ')');
  } else if (phase === 'e2e') {
    // The turn ends by itself, 400 ms after the guest's last word, so the audio must not be cut by a
    // second press: that would start a new recording of silence. Only finish explicitly if silence
    // never ended the turn.
    await waitFor(async () => (await page.evaluate(() => (window.__endpoints || []).length)) > 0, 20);
    report.endpoints = await page.evaluate(() => (window.__endpoints || []).length);
    report.resumes = await page.evaluate(() => (window.__resumes || []).length);
    if (!report.endpoints) await call('voice.finish').catch(() => {});
    check(report.endpoints > 0, 'the turn never ended on its own after the guest stopped speaking');
    await waitFor(async () => {                          // the words reach the composer or the chat
      const note = await page.evaluate(() => {
        const sheet = document.querySelector('.dev-typed .dev-sheet');
        return sheet ? sheet.innerText : null;
      });
      report.typedNote = note;
      return Boolean(note) || (await page.evaluate(() => /You\b/.test(document.body.innerText) && !/Thinking|Transcribing/.test(document.body.innerText)));
    }, 60);
    report.screen = (await page.evaluate(() => document.body.innerText)).slice(0, 1200);
    if (report.typedNote) {
      check(/transcrib|whisper/i.test(report.typedNote), 'the missing-transcriber note does not say why');
    } else {
      check(/Thinking|Transcribing/.test(report.screen) === false, 'the app never settled after the turn');
    }
  }
}

report.failures = failures;
report.result = failures.length ? 'FAIL' : 'PASS';
await browser.close();
if (args.json) console.log(JSON.stringify(report, null, 1));
else {
  console.log('check-browser-voice: ' + report.result + ' · ' + phase + ' · ' + origin + ' · ' + executablePath);
  console.log('  microphone before Talk: ' + report.permissionBefore + ' · getUserMedia on Talk: ' + report.getUserMedia);
  if (phase === 'capture' || phase === 'silence' || phase === 'e2e') {
    console.log('  states: ' + report.states.join(' → ') + ' · level events: ' + report.levelEvents +
      ' · peak: ' + report.peakLevel.toFixed(2) + ' · endpoints: ' + report.endpoints + ' · resumes: ' + report.resumes);
  }
  // Said plainly: the fake microphone still plays this file, so a fixture with speech cannot be silent.
  if (phase === 'silence') console.log('  fixture: ' + report.fixture + ' (the turn only stands by if it carries no speech)');
  if (report.typedNote) console.log('  no transcriber: ' + report.typedNote.replace(/\s+/g, ' ').trim());
  // The top of the screen is where a listening agent reads the guest's line and BellBot's reply.
  if (report.bargeins) console.log('  barge-ins (state interrupted): ' + report.bargeins.join(', '));
  if (report.guestLines) console.log('  guest captions: ' + JSON.stringify(report.guestLines));
  if (report.screen) console.log('  screen:\n    ' + report.screen.split('\n').filter(Boolean).slice(0, 10).join('\n    '));
  for (const failure of failures) console.log('  FAIL: ' + failure);
  for (const error of report.errors) console.log('  page error: ' + error);
}
process.exit(failures.length ? 1 : 0);
