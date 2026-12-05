#!/usr/bin/env node
// Two guests on one server at once: overlapping turns from two page conversations (one en, one it), a delegated
// job in one while the other chats, and a barge-in in one. Each conversation must get only its own replies, jobs,
// progress and maps. Usage: node scripts/two-conversations.mjs http://127.0.0.1:PORT
const base = (process.argv[2] ?? "http://127.0.0.1:8791").replace(/\/$/, "");
const rid = () => Math.random().toString(36).slice(2, 10);
const A = `c-a${rid()}`, B = `c-b${rid()}`;
const results = [];
const check = (name, ok, detail = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`); };

/** One /api/dev/answer turn. `until` stops reading early (the page closed the stream: a barge-in). */
const turn = (conversation, text, lang, extra = {}, until) => {
  const turnId = `t-${rid()}`;
  const ctrl = new AbortController();
  const events = [];
  let firstD;
  const firstDelta = new Promise((r) => { firstD = r; });
  const done = (async () => {
    try {
      const res = await fetch(`${base}/api/dev/answer`, { method: "POST", signal: ctrl.signal, headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tiers: true, text, lang, turnId, conversation, pageDelivers: true, history: [], ...extra }) });
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          if (!line.trim()) continue;
          const e = JSON.parse(line);
          events.push(e);
          if (e.t === "d" || e.t === "live-done") firstD();
          if (until?.(e)) { ctrl.abort(); return events; }
        }
      }
    } catch (error) { if (error.name !== "AbortError") throw error; }
    firstD();
    return events;
  })();
  return { turnId, events, firstDelta, done, abort: () => ctrl.abort() };
};
const reply = (events) => events.filter((e) => e.t === "d").map((e) => e.text).join("");
const jobIds = (events) => events.filter((e) => e.t === "job").map((e) => e.id);
const transcript = async (c) => (await fetch(`${base}/api/dev/transcript?conversation=${c}`)).json();
const words = (t) => JSON.stringify(t).toLowerCase();

console.log(`server ${base}  A=${A} (en)  B=${B} (it)`);
// 1. A asks a chat question; while its live reply streams, B asks for research (a delegated job).
const a1 = turn(A, "What time is breakfast served at the hotel?", "en");
await a1.firstDelta;
const b1 = turn(B, "Mi cerchi un buon ristorante di pesce aperto stasera vicino all'hotel?", "it");
const [a1e, b1e] = await Promise.all([a1.done, b1.done]);
check("B's first turn is not joined to A's words", !b1e.some((e) => e.joined), `joined=${b1e.find((e) => e.joined)?.joined ?? "-"}`);
check("A's first turn is not joined", !a1e.some((e) => e.joined));
const bJob = jobIds(b1e)[0];
console.log(`  A1: ${reply(a1e).slice(0, 90)}\n  B1: ${reply(b1e).slice(0, 90)}  job=${bJob ?? "none"}`);

// 2. While B's job runs, A chats; then A barges in (closes a turn before any reply was heard) while B talks too.
const a2 = turn(A, "Is there a gym I can use?", "en", { jobs: bJob ? [bJob] : [] });
const a2e = await a2.done;
check("A's chat while B's job runs carries no job of B", !jobIds(a2e).includes(bJob), `jobs=${jobIds(a2e).join(",") || "-"}`);
const a3 = turn(A, "Can you recommend a museum", "en", {}, (e) => e.t === "models");
await a3.done;
const b2 = turn(B, "Grazie. A che ora chiude la piscina?", "it");
await b2.firstDelta;
const a4 = turn(A, "for modern art?", "en", { duringReply: true, interrupted: { spoken: "", unsaid: "" }, interruptedTurnId: a3.turnId });
const [a4e, b2e] = await Promise.all([a4.done, b2.done]);
const a4j = a4e.find((e) => e.t === "models");
check("A's barge-in joins A's own earlier words", a4j?.joined === 2, `joined=${a4j?.joined ?? "-"}`);
check("B's turn during A's barge-in is not joined", !b2e.some((e) => e.joined), `joined=${b2e.find((e) => e.joined)?.joined ?? "-"}`);
console.log(`  A4: ${reply(a4e).slice(0, 90)}\n  B2: ${reply(b2e).slice(0, 90)}`);

// 3. B's job belongs to B: A can neither poll it, nor have it delivered, nor steer it.
if (bJob) {
  const asA = await (await fetch(`${base}/api/dev/job?id=${bJob}&conversation=${A}`)).json();
  check("A cannot read B's job state or progress", asA.ok === false, JSON.stringify(asA).slice(0, 80));
  const asB = await (await fetch(`${base}/api/dev/job?id=${bJob}&conversation=${B}`)).json();
  check("B reads its own job", asB.ok === true, `status=${asB.job?.status}`);
  let status = asB.job?.status;
  for (let i = 0; i < 60 && status === "running"; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    status = (await (await fetch(`${base}/api/dev/job?id=${bJob}&conversation=${B}`)).json()).job?.status;
  }
  const dA = await fetch(`${base}/api/dev/deliver`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: bJob, conversation: A, lang: "en" }) });
  const dAText = await dA.text();
  check("B's job is not delivered to A", dA.status !== 200 || !dAText.includes('"t":"r"'), `status=${dA.status}`);
  if (status === "done") {
    const dB = await (await fetch(`${base}/api/dev/deliver`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: bJob, conversation: B, lang: "it" }) })).text();
    console.log(`  B job (${status}) delivered to B: ${dB.split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.t === "r").map((e) => e.text).join("").slice(0, 90)}`);
  }
}

// 4. The durable record: each conversation holds only its own words, jobs and maps.
const [tA, tB] = await Promise.all([transcript(A), transcript(B)]);
const wA = words(tA), wB = words(tB);
check("A's transcript holds none of B's words or jobs", !wA.includes("ristorante") && !wA.includes("piscina") && (!bJob || !wA.includes(bJob)));
check("B's transcript holds none of A's words", !wB.includes("breakfast") && !wB.includes("museum") && !wB.includes("modern art"));
check("A's transcript keeps its joined barge-in", wA.includes("museum for modern art"));
const failed = results.filter((ok) => !ok).length;
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
