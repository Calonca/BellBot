// --phase dialogue --mic <agent-id>: a real spoken dialogue through the agent's own virtual microphone
// (scripts/agent-mic.sh, scripts/agent-mic-page.mjs). No fake device and no typed transcript: Kokoro-voiced
// lines are played into bb_mic_<id>, the page records them like a guest's voice, and BellBot's voice plays
// into bb_spk_<id>, which is recorded to prove the reply was audible.
//
// Cases (--cases, default walk,barge):
//   walk   "Help me navigate to the lobby." → the floor plan offer; "Okay, let's go." → the robot walks
//          (concierge.indoor, "Walking to the lobby" on screen).
//   barge  a question with a long answer, then "Sorry, wait a second." spoken while BellBot speaks: a barge-in
//          from the speaking state, and the interruption heard as the guest's next line.
// --lines "a|b|c" replaces the cases with a free dialogue: each line is said after the previous reply ended.
// --echo mixes the speaker back into the microphone for the whole run (agent-mic.sh echo <id> on).
// --face off arms by the bridge instead of the face fixture. --json prints the report only.
import { execFileSync, spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { openMicPage } from './agent-mic-page.mjs';

const MIC = join(dirname(fileURLToPath(import.meta.url)), 'agent-mic.sh');

// Seconds of sound (|x| > 0.02) in a 16 kHz mono s16 WAV, and its peak.
function loudness(file) {
  try {
    const b = readFileSync(file);
    let loud = 0, peak = 0;
    for (let i = 44; i + 1 < b.length; i += 2) { const v = Math.abs(b.readInt16LE(i)) / 32768; if (v > 0.02) loud++; if (v > peak) peak = v; }
    return { seconds: +(loud / 16000).toFixed(1), peak: +peak.toFixed(2) };
  } catch (e) { return { seconds: 0, peak: 0 }; }
}

export async function runDialogue({ playwright, executablePath, origin, args }) {
  const mic = String(args.mic || '');
  if (!mic || mic === 'true') { console.error('dialogue: pass --mic <agent-id> (scripts/agent-mic.sh up <agent-id>)'); return 2; }
  const cases = String(args.cases || 'walk,barge').split(',');
  const lines = args.lines ? String(args.lines).split('|').map((s) => s.trim()).filter(Boolean) : null;
  const lang = String(args.lang || 'en');
  const bb = await openMicPage({ mic, origin, playwright, executablePath, face: args.face !== 'off', lang, verbose: Boolean(args.verbose) });
  const id = bb.id;
  const scratch = mkdtempSync(join(process.env.TMPDIR && process.env.TMPDIR !== '/tmp' ? process.env.TMPDIR : '/data/tmp', 'bb-dialogue-'));
  const recFile = join(scratch, 'speaker.wav');
  const rec = spawn(MIC, ['record', id, recFile], { stdio: 'ignore' });
  if (args.echo) execFileSync(MIC, ['echo', id, 'on'], { stdio: 'ignore' });
  const report = { mic: id, origin, armedBy: null, turns: [], cases: {}, speaker: null, failures: [], errors: bb.errors };
  const fail = (m) => report.failures.push(m);
  const turn = async (text, opts = {}) => {
    const mark = bb.now();
    await bb.say(text, opts);
    const r = await bb.waitForReply({ mark, ms: opts.ms || 45000 });
    const t = { said: text, heard: r.heard, reply: r.reply, spoke: r.spoke, replyAudioMs: r.started ? r.started - mark : null };
    report.turns.push(t);
    if (!args.json) console.log(`  said ${JSON.stringify(text)} → heard ${JSON.stringify(r.heard)} → reply ${JSON.stringify(r.reply)}${r.spoke ? ' (spoken)' : ' (silent)'}`);
    return t;
  };
  try {
    const armed = await bb.armed(45000);
    report.armedBy = armed ? (bb.events.some((e) => e.name === 'ui.presence' || e.name === 'call.session.openVisitor') ? 'presence' : 'bridge') : null;
    if (!armed) throw new Error('the microphone never armed (' + bb.state() + ')');
    if (lines) {
      for (const l of lines) await turn(l);
    } else {
      if (cases.includes('walk')) {
        const mark = bb.now();
        const t1 = await turn('Help me navigate to the lobby.');
        const t2 = await turn("Okay, let's go.");
        await bb.page.waitForTimeout(2000);
        const indoor = bb.events.filter((e) => e.at >= mark && e.name === 'concierge.indoor').map((e) => e.payload);
        const walking = /Walking to the lobby/.test(await bb.screen());
        report.cases.walk = { indoor, walking, ok: walking && t1.heard.length > 0 && t2.heard.length > 0 };
        if (!report.cases.walk.ok) fail('walk: the robot did not walk (indoor ' + JSON.stringify(indoor) + ', walking ' + walking + ')');
      }
      if (cases.includes('barge')) {
        const interjection = await bb.prepare('Sorry, wait a second.');
        // A reply long enough to speak over: BellBot's own hotel facts, read in several sentences.
        const mark = bb.now();
        await bb.say(String(args.long || 'Tell me everything about breakfast and the spa please.'));
        const started = await bb.waitForReply({ mark, ms: 60000, untilDone: false });
        if (!started.started) fail('barge: BellBot never started speaking');
        // Speak over the reply once it has been audible for a moment and is still going.
        let steady = 0;
        for (let i = 0; i < 100 && steady < Number(args.after || 1200); i++) { await bb.page.waitForTimeout(100); steady = bb.state() === 'speaking' ? steady + 100 : 0; }
        const during = bb.state();
        const bargeMark = bb.now();
        await bb.say(interjection);
        const after = await bb.waitForReply({ mark: bargeMark, ms: 45000 });
        const ev = bb.events.filter((e) => e.at >= bargeMark - 500);
        const barge = ev.filter((e) => e.name === 'voice.state').map((e) => e.payload.state);
        const cut = ev.some((e) => e.name === 'voice.bargein' || /bargein/.test(e.name) || e.name === 'reply.truncated');
        report.cases.barge = { question: started.heard, firstReply: bb.turnsSince(mark).reply.slice(0, 2), stateWhenInterrupted: during, statesAfter: barge.slice(0, 8), cut, heard: after.heard, reply: after.reply };
        report.cases.barge.ok = (during === 'speaking' || during === 'preparingSpeech') && cut && after.heard.some((h) => /wait|sorry|second/i.test(h));
        if (args.verbose) console.log(ev.filter((e) => !/level|ui\.|face\.|gate\./.test(e.name)).map((e) => e.at + ' ' + e.name + ' ' + JSON.stringify(e.payload).slice(0, 120)).join('\n'));
        if (!args.json) console.log(`  barge-in while ${during}: cut=${cut} → heard ${JSON.stringify(after.heard)} → reply ${JSON.stringify(after.reply)}`);
        if (!report.cases.barge.ok) fail('barge: no barge-in while BellBot spoke, or the interruption was not heard (' + JSON.stringify(report.cases.barge) + ')');
      }
    }
  } catch (e) {
    fail(String(e.message || e));
  } finally {
    if (args.echo) { try { execFileSync(MIC, ['echo', id, 'off'], { stdio: 'ignore' }); } catch (e) { /* channel gone */ } }
    rec.kill('SIGINT');
    await new Promise((r) => rec.on('close', r));
    report.speaker = loudness(recFile);
    rmSync(scratch, { recursive: true, force: true });
    await bb.close();
  }
  if (!report.speaker.seconds) fail('nothing was heard on the agent speaker bb_spk_' + id);
  report.result = report.failures.length ? 'FAIL' : 'PASS';
  if (args.json) console.log(JSON.stringify(report, null, 1));
  else {
    console.log(`check-browser-voice: ${report.result} · dialogue · mic ${id} · armed by ${report.armedBy} · speaker ${report.speaker.seconds}s of sound (peak ${report.speaker.peak})`);
    for (const [k, v] of Object.entries(report.cases)) console.log(`  ${k}: ${v.ok ? 'ok' : 'FAIL'}`);
    for (const f of report.failures) console.log('  FAIL: ' + f);
    for (const e of report.errors) console.log('  page error: ' + e);
  }
  return report.failures.length ? 1 : 0;
}
