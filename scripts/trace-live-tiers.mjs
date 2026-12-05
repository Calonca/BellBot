// End-to-end trace of the live tiers against one running server: every NDJSON event with its time.
//   node scripts/trace-live-tiers.mjs http://127.0.0.1:8853 [scenario]
// Scenarios: delegate, update, steer, cancel, restart-start, restart-check JOB_ID, all (default: all but restart).
const base = (process.argv[2] ?? "http://127.0.0.1:8853").replace(/\/+$/, "");
const scenario = process.argv[3] ?? "all";

const short = (s, n = 140) => String(s).replace(/\s+/g, " ").trim().slice(0, n);

/** One turn; `stopWhen(event)` closes the stream early (the guest spoke again). */
async function turn(label, text, { job, stopWhen, extra = {} } = {}) {
  const t0 = performance.now();
  const at = () => Math.round(performance.now() - t0);
  const ctrl = new AbortController();
  const out = { live: "", spoken: "", events: [], job: job ?? null };
  console.log(`\n## ${label}: "${text}"${job ? ` (pending ${job})` : ""}`);
  const r = await fetch(`${base}/api/dev/answer`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tiers: true, text, job, ...extra }), signal: ctrl.signal });
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = "", firstD;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const e = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        out.events.push({ at: at(), ...e });
        if (e.t === "d") { out.live += e.text; if (firstD === undefined) { firstD = at(); console.log(`${firstD} ms  first live token`); } continue; }
        if (e.t === "r") { if (!out.spoken) console.log(`${at()} ms  job answer, first spoken token`); out.spoken += e.text; continue; }
        if (e.t === "backchannel") console.log(`${at()} ms  backchannel: no turn`);
        else if (e.t === "live-done") console.log(`${at()} ms  live done: "${short(out.live)}"`);
        else if (e.t === "decision") console.log(`${at()} ms  decision ${e.decision}/${e.by} (server ${e.ms} ms${e.beforeFirstToken ? ", before first token" : ""})`);
        else if (e.t === "job") { out.job = e.id; console.log(`${at()} ms  job ${e.action} ${e.id} status=${e.status}${e.readMs !== undefined ? ` read ${e.readMs} ms` : ""}`); }
        else if (e.t === "progress") console.log(`${at()} ms  progress: ${e.text}`);
        else if (e.t === "hold") console.log(`${at()} ms  hold line: ${e.text}`);
        else if (e.t === "job-done") console.log(`${at()} ms  job ${e.status}: "${short(e.answer, 300)}"`);
        if (stopWhen && stopWhen(e)) { console.log(`${at()} ms  (page closes the stream: the guest speaks)`); ctrl.abort(); }
      }
    }
  } catch (e) { if (e.name !== "AbortError") throw e; }
  if (out.spoken) console.log(`${at()} ms  spoken: "${short(out.spoken, 400)}"`);
  return out;
}

async function poll(id, until = (j) => j.status !== "running", timeoutMs = 90000) {
  const t0 = performance.now();
  for (;;) {
    const j = await (await fetch(`${base}/api/dev/job?id=${encodeURIComponent(id)}`)).json();
    if (!j.ok || until(j.job) || performance.now() - t0 > timeoutMs) return j;
    await new Promise((r) => setTimeout(r, 300));
  }
}

const plan = "Plan me an evening in Basel with kids, starting at the hotel.";
if (scenario === "delegate" || scenario === "all") await turn("delegate", plan);
if (scenario === "update" || scenario === "all") {
  const a = await turn("update 1/3 delegate, guest talks on", "What should we do tomorrow with two kids if it rains?", { stopWhen: (e) => e.t === "live-done" });
  await turn("update 2/3 ask while running", "Any update?", { job: a.job });
  const j = await poll(a.job);
  console.log(`job ${a.job} later: ${j.job?.status} "${short(j.job?.answer ?? "", 300)}"`);
  await turn("update 3/3 ask when done", "Any news on that?", { job: a.job });
}
if (scenario === "duplex" || scenario === "all") {
  await turn("duplex 1/3 backchannel during the reply", "mhm", { extra: { duringReply: true } });
  await turn("duplex 2/3 same word, no reply playing", "ok", { extra: { duringReply: false } });
  await turn("duplex 3/3 real interruption", "Wait, is the gym open right now?", { extra: {
    history: [{ guest: true, text: "What's there to do around here tonight?" }, { guest: false, text: "Walk to the Mittlere Brücke for the river lights. Then climb to the Pfalz terrace behind the cathedral. Confiserie Schiesser across the square has hot chocolate." }],
    interrupted: { spoken: "Walk to the Mittlere Brücke for the river lights.", unsaid: "Then climb to the Pfalz terrace behind the cathedral. Confiserie Schiesser across the square has hot chocolate." } } });
}
if (scenario === "steer" || scenario === "all") {
  const a = await turn("steer 1/2 delegate", "Recommend a museum for this afternoon.", { stopWhen: (e) => e.t === "progress" || e.t === "live-done" });
  await turn("steer 2/2 follow-up", "Actually, recommend something outdoors with a view instead.", { job: a.job });
}
if (scenario === "cancel" || scenario === "all") {
  const a = await turn("cancel 1/2 delegate", "Compare the cathedral and the Kunstmuseum for a first visit.", { stopWhen: (e) => e.t === "live-done" });
  await turn("cancel 2/2 never mind", "Never mind, forget it.", { job: a.job });
  const j = await poll(a.job, () => true);
  console.log(`job ${a.job} after cancel: ${j.job?.status}`);
}
if (scenario === "restart-start") {
  const a = await turn("restart 1/2 delegate, then the server stops", "Plan a relaxed day in Basel for two adults who like art and views.", { stopWhen: (e) => e.t === "live-done" });
  console.log(`JOB ${a.job}`);
}
if (scenario === "restart-check") {
  const id = process.argv[4];
  const j = await poll(id);
  console.log(`after restart, job ${id}: ${j.job?.status} progress=${JSON.stringify(j.job?.progress)} answer="${short(j.job?.answer ?? "", 300)}"`);
}

// Garbled speech-to-text: Tier 1 asks to hear it again and no Tier 3 job starts.
if (scenario === "garbled") {
  const GARBLED = ["Put it first time.", "And the of the.", "So we the in the four.", "Be the wee sock yes.", "Is to make the for."];
  let ok = 0;
  for (const text of GARBLED) {
    const out = await turn("garbled", text);
    const job = out.events.some((e) => e.t === "job");
    const again = /say that again|repeat|didn.t catch/i.test(out.live);
    if (!job && again) ok += 1;
  }
  console.log(`\ngarbled: ${ok}/${GARBLED.length} asked to hear it again with no job`);
}
// A model-decided delegation: the live line acknowledges the question instead of reciting facts.
if (scenario === "ack") {
  for (const text of ["I have three hours before my train, what's worth seeing?", "Is Basel expensive compared to Zurich?", "We'd love somewhere quiet to read tonight, any thoughts?"]) {
    await turn("ack", text, { stopWhen: (e) => e.t === "live-done" });
  }
}
