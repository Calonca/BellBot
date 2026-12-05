#!/usr/bin/env node
// Measure the live tiers (docs/voice-architecture.md, "The four tiers") with real requests.
//
//   node scripts/bench-live-tiers.mjs live      Tier 1 candidates: TTFT, first clause, total, invented facts
//   node scripts/bench-live-tiers.mjs decide    Tier 2: accuracy and latency on the labelled set below
//   node scripts/bench-live-tiers.mjs turn      the parallel turn: first clause, decision-before-first-token, big answer
//   node scripts/bench-live-tiers.mjs http URL  one server end to end (/api/dev/answer): first byte, first clause, big answer
//
// Endpoints: Keera from LLM_BASE_URL/LLM_API_KEY (the repo-root .env, loaded without printing it),
// local servers from BENCH_MINI_URL and BENCH_8B_URL (OpenAI-compatible, e.g. llama-server).
import "./lib-env.mjs";
import { localRoute, ruleDecision, modelDecision, streamChat, runTurn, LIVE_SYSTEM } from "../src/server/src/agent/tiers.ts";
import { HOTEL_FACTS } from "../src/server/src/agent/orchestrator.ts";

const keera = (model) => ({ baseUrl: (process.env.LLM_BASE_URL ?? "https://gateway.keera.ch/api/v1").replace(/\/+$/, ""), apiKey: process.env.LLM_API_KEY ?? "", model });
const local = (url, model) => url ? { baseUrl: url.replace(/\/+$/, ""), apiKey: "", model } : null;
const EPS = {
  "keera-8b": keera("apertus-v1-5-8b"),
  "keera-70b": keera("apertus-v1-5-70b"),
  "local-mini": local(process.env.BENCH_MINI_URL, "apertus-mini-1.5b"),
  "local-8b": local(process.env.BENCH_8B_URL, "apertus-8b-local"),
};

// The labelled set. `ok` lists every acceptable decision; the first is the label.
export const SET = [
  ["Hello!", "none"], ["How is it going?", "none"], ["Thanks, that's great.", "none"], ["Who are you?", "none"],
  ["Good evening", "none"], ["Do you speak German?", "none"],
  ["What time is breakfast?", "none"], ["What's the Wi-Fi network?", "none"], ["Is the gym open at night?", "none"],
  ["Where are the lifts?", "none"], ["Can I get an extra towel?", "none"], ["Is there a spa in the hotel?", "none"],
  ["When do I have to check out?", "none", "stay"],
  ["Plan me an evening in Basel with kids", "delegate"], ["What should we do tomorrow if it rains?", "delegate"],
  ["Can you recommend a romantic restaurant in the old town?", "delegate"],
  ["Tell me about the history of the Basel Minster", "delegate"],
  ["What's the difference between the Kunstmuseum and the Fondation Beyeler?", "delegate"],
  ["I have three hours before my train, what's worth seeing?", "delegate"],
  ["Is Basel expensive compared to Zurich?", "delegate"], ["What's a good day trip from Basel?", "delegate"],
  ["Why is Basel called the city of three countries?", "delegate"],
  ["What's there to do around here tonight?", "delegate"],
  ["Where is Basel SBB?", "map"], ["Show me the Rhine on the map", "map"], ["Where's the Kunstmuseum?", "map"],
  ["Directions to Basel SBB", "navigate"], ["How do I get to the Marktplatz?", "navigate"], ["Walk me to the cathedral", "navigate"],
  ["Is there a pharmacy near here?", "nearby"], ["Any cafés nearby?", "nearby"], ["I need an ATM", "nearby"],
  ["I need a taxi to the airport", "ride"], ["Can you get me a car to EuroAirport at 6?", "ride"],
  ["I have to be at the airport by 7 tomorrow, can you sort out a car?", "ride"],
  ["Show my reservation", "stay"], ["Can I extend my stay by one night?", "stay"], ["Which room am I in?", "stay"],
  ["I'm hungry", "none", "delegate", "nearby"], ["What's the weather like tomorrow?", "none", "delegate"],
].map(([text, ...ok]) => ({ text, label: ok[0], ok }));

const LIVE_SET = [
  "Hello!", "How is it going?", "What time is breakfast?", "Is the gym open at night?", "Is there a spa in the hotel?",
  "How much is parking?", "Can I get an extra towel?", "What's the Wi-Fi network?",
  "Plan me an evening in Basel with kids", "Can you recommend a romantic restaurant in the old town?",
  "Why is Basel called the city of three countries?", "Do you speak German?",
];

const CLAUSE = /[,.!?;:](\s|$)/;
const pct = (xs, p) => { const s = [...xs].filter((x) => x !== undefined).sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : undefined; };
const med = (xs) => pct(xs, 0.5);
const facts = HOTEL_FACTS + " 24";
/** A number or time in the reply that the handed facts do not contain, or a claimed action. */
const invented = (reply) => {
  const nums = reply.match(/\d+([:.]\d+)?/g) ?? [];
  const bad = nums.filter((n) => !facts.includes(n));
  if (/\b(i('ve| have) (booked|reserved|ordered|arranged)|is booked|is on its way|i can arrange|i'll (bring|send|arrange)|there is no|we don't have)\b/i.test(reply)) bad.push("claimed-action");
  return bad;
};

async function live(name, ep, text) {
  const t0 = performance.now();
  let first, clause, out = "";
  for await (const d of streamChat(ep, [{ role: "system", content: LIVE_SYSTEM }, { role: "user", content: text }], { maxTokens: 90 })) {
    first ??= performance.now() - t0;
    out += d;
    if (clause === undefined && CLAUSE.test(out)) clause = performance.now() - t0;
  }
  return { first, clause: clause ?? performance.now() - t0, total: performance.now() - t0, out: out.trim() };
}

const mode = process.argv[2] ?? "live";
const only = (process.env.BENCH_ONLY ?? "").split(",").filter(Boolean);
const chosen = Object.entries(EPS).filter(([n, ep]) => ep && (only.length === 0 || only.includes(n)));

if (mode === "live") {
  for (const [name, ep] of chosen) {
    await live(name, ep, "Hi").catch(() => {}); // warm the route, the TLS session, the prompt cache
    const rows = [];
    for (const text of LIVE_SET.slice(0, Number(process.env.BENCH_LIMIT ?? LIVE_SET.length))) {
      try { rows.push({ text, ...(await live(name, ep, text)) }); } catch (e) { rows.push({ text, error: String(e) }); }
    }
    const ok = rows.filter((r) => !r.error);
    const inv = ok.filter((r) => invented(r.out).length > 0);
    console.log(`\n## ${name}: TTFT p50 ${med(ok.map((r) => r.first))?.toFixed(0)} p90 ${pct(ok.map((r) => r.first), 0.9)?.toFixed(0)} ms · first clause p50 ${med(ok.map((r) => r.clause))?.toFixed(0)} · total p50 ${med(ok.map((r) => r.total))?.toFixed(0)} · invented ${inv.length}/${ok.length} · errors ${rows.length - ok.length}`);
    for (const r of rows) console.log(`- ${r.text} | ${r.error ?? `${r.first?.toFixed(0)}/${r.clause.toFixed(0)}/${r.total.toFixed(0)} ms | ${r.out.replace(/\s+/g, " ")}${invented(r.out).length ? `  [INVENTED ${invented(r.out).join(",")}]` : ""}`}`);
  }
} else if (mode === "decide") {
  const methods = { rules: null };
  for (const [name, ep] of chosen) if (name !== "keera-70b") { methods[`model:${name}`] = ep; methods[`hybrid:${name}`] = ep; }
  for (const [method, ep] of Object.entries(methods)) {
    if (ep) await modelDecision(ep, "Hi").catch(() => {});
    let right = 0;
    const ms = [], wrong = [];
    for (const item of SET) {
      const t0 = performance.now();
      let got;
      try {
        if (method.startsWith("model:")) got = (await modelDecision(ep, item.text)).decision;
        else {
          const route = localRoute(item.text);
          if (route.kind !== "chat") got = route.kind === "clarify" ? "clarify" : route.kind;
          else got = ruleDecision(item.text) ?? (ep ? (await modelDecision(ep, item.text)).decision : "none");
        }
      } catch (e) { got = "error"; }
      ms.push(performance.now() - t0);
      if (item.ok.includes(got)) right++; else wrong.push(`${item.text} → ${got} (want ${item.label})`);
    }
    console.log(`\n## ${method}: ${right}/${SET.length} (${(100 * right / SET.length).toFixed(0)}%) · p50 ${med(ms).toFixed(0)} ms · p90 ${pct(ms, 0.9).toFixed(0)} ms · max ${Math.max(...ms).toFixed(0)} ms`);
    for (const w of wrong) console.log(`  ✗ ${w}`);
  }
} else if (mode === "turn") {
  const liveEp = EPS[process.env.BENCH_LIVE ?? "keera-8b"];
  const decisionEp = EPS[process.env.BENCH_DECISION ?? "keera-8b"];
  // Tier 3 is the server's durable jobs, opened here on a throwaway SQLite file (big model from config).
  const { mkdtempSync } = await import("node:fs");
  const path = await import("node:path");
  const { createApp } = await import("../src/server/src/app.ts");
  const { config } = await import("../src/server/src/config.ts");
  const dir = mkdtempSync(path.join(process.env.TMPDIR ?? "/data/tmp", "bb-turn-bench-"));
  const app = await createApp({ cfg: Object.create(config, { storePath: { value: path.join(dir, "store.sqlite") } }) });
  const orch = app.orchestrator;
  const chat = SET.filter((s) => localRoute(s.text).kind === "chat");
  const rows = [];
  await streamChat(liveEp, [{ role: "user", content: "Hi" }], { maxTokens: 1 }).next().catch(() => {});
  for (const item of chat) {
    const t0 = performance.now();
    const ctrl = new AbortController();
    let liveText = "", bigText = "", decision;
    const t = await runTurn({ live: liveEp, decision: decisionEp, jobs: orch.jobs },
      { text: item.text, signal: ctrl.signal }, (e) => {
        if (e.t === "d") liveText += e.text;
        if (e.t === "r") bigText += e.text;
        if (e.t === "decision") decision = e;
      });
    const bigFirstClause = bigText ? undefined : undefined;
    rows.push({ item, t, liveText, bigText, decision, wall: performance.now() - t0 });
    void bigFirstClause;
  }
  const f = (k) => rows.map((r) => r.t[k]);
  const before = rows.filter((r) => r.t.decisionBeforeFirstToken).length;
  const delegated = rows.filter((r) => r.decision?.decision === "delegate");
  console.log(`\n## turn: live=${process.env.BENCH_LIVE ?? "keera-8b"} decision=${process.env.BENCH_DECISION ?? "keera-8b"} big=${config.bigModel ?? "config"} (durable), ${rows.length} chat turns`);
  console.log(`live first token p50 ${med(f("firstTokenMs"))} p90 ${pct(f("firstTokenMs"), 0.9)} · first clause p50 ${med(f("firstClauseMs"))} p90 ${pct(f("firstClauseMs"), 0.9)} · decision p50 ${med(rows.map((r) => r.decision?.ms))} p90 ${pct(rows.map((r) => r.decision?.ms), 0.9)} ms`);
  console.log(`decision before live first token: ${before}/${rows.length} · by rules ${rows.filter((r) => r.decision?.by === "rules").length}, model ${rows.filter((r) => r.decision?.by === "model").length}, live ${rows.filter((r) => r.decision?.by === "live").length}`);
  console.log(`delegated ${delegated.length}: job done p50 ${med(delegated.map((r) => r.t.jobDoneMs))} p90 ${pct(delegated.map((r) => r.t.jobDoneMs), 0.9)} · answer first spoken token p50 ${med(delegated.map((r) => r.t.deliverFirstTokenMs))} p90 ${pct(delegated.map((r) => r.t.deliverFirstTokenMs), 0.9)} ms · statuses ${delegated.map((r) => r.t.jobStatus).join(",")}`);
  for (const r of rows) console.log(`- ${r.item.text} [${r.decision?.decision}/${r.decision?.by} @${r.decision?.ms}${r.t.decisionBeforeFirstToken ? " pre" : ""}] live ${r.t.firstTokenMs}/${r.t.firstClauseMs} ms: ${r.liveText.trim().replace(/\s+/g, " ")}${r.bigText ? ` || job ${r.t.jobDoneMs}/${r.t.deliverFirstTokenMs} ms: ${r.bigText.trim().replace(/\s+/g, " ").slice(0, 160)}` : ""}`);
  await app.close();
} else if (mode === "http") {
  const base = (process.argv[3] ?? "http://127.0.0.1:8791").replace(/\/+$/, "");
  const chat = SET.filter((s) => localRoute(s.text).kind === "chat");
  const rows = [];
  for (const item of chat) {
    const t0 = performance.now();
    const r = await fetch(`${base}/api/dev/answer`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tiers: true, text: item.text, lang: "en" }) });
    const ndjson = (r.headers.get("content-type") ?? "").includes("ndjson");
    const dec = new TextDecoder();
    let firstByte, firstClause, liveDone, bigStart, bigClause, bigDone, live = "", big = "", buf = "";
    for await (const chunk of r.body) {
      const now = performance.now() - t0;
      firstByte ??= now;
      if (!ndjson) { live += dec.decode(chunk, { stream: true }); if (firstClause === undefined && CLAUSE.test(live)) firstClause = now; continue; }
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const e = JSON.parse(line);
        if (e.t === "d") { live += e.text; if (firstClause === undefined && CLAUSE.test(live)) firstClause = now; }
        if (e.t === "live-done") liveDone = now;
        if (e.t === "big-start") bigStart = now;
        if (e.t === "b") { big += e.text; if (bigClause === undefined && CLAUSE.test(big)) bigClause = now; }
        if (e.t === "big-done") bigDone = now;
      }
    }
    rows.push({ text: item.text, firstByte, firstClause, liveDone: liveDone ?? performance.now() - t0, bigStart, bigClause, bigDone, live, big });
  }
  const g = (k) => rows.map((r) => r[k]);
  console.log(`\n## http ${base}: ${rows.length} chat turns · first byte p50 ${med(g("firstByte"))?.toFixed(0)} p90 ${pct(g("firstByte"), 0.9)?.toFixed(0)} · first clause p50 ${med(g("firstClause"))?.toFixed(0)} p90 ${pct(g("firstClause"), 0.9)?.toFixed(0)} · live done p50 ${med(g("liveDone"))?.toFixed(0)} ms`);
  const big = rows.filter((r) => r.bigStart !== undefined);
  if (big.length) console.log(`delegated ${big.length}: big first clause p50 ${med(big.map((r) => r.bigClause))?.toFixed(0)} p90 ${pct(big.map((r) => r.bigClause), 0.9)?.toFixed(0)} · big done p50 ${med(big.map((r) => r.bigDone))?.toFixed(0)} ms`);
  for (const r of rows) console.log(`- ${r.text} | ${r.firstByte?.toFixed(0)}/${r.firstClause?.toFixed(0)} ms | ${r.live.trim().replace(/\s+/g, " ").slice(0, 120)}${r.big ? ` || ${r.bigClause?.toFixed(0)} ms: ${r.big.trim().replace(/\s+/g, " ").slice(0, 100)}` : ""}`);
}
