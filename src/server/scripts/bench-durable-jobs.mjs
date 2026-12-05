// What pi-durable costs a Tier 3 job, against an instant fake model, so only the durable work shows.
//   node src/server/scripts/bench-durable-jobs.mjs [runs=25]
// Paths: job admit (conversation + agent + documents + index, one commit), a progress commit, the
// update read the live model waits on (idle, and while 5 jobs run), reopen + resume after a restart,
// a whole two-step job (tool call, answer) against the same two plain fetches, and once, for
// comparison only, a separate SQLite file + Harness per job.
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai/models";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { config } from "../src/config.ts";
import { openOrchestrator } from "../src/agent/orchestrator.ts";
import { streamChat } from "../src/agent/tiers.ts";

const RUNS = Number(process.argv[2] ?? 25);
const ctx = BACKGROUND_CONTEXT;
const dir = mkdtempSync(path.join(process.env.TMPDIR ?? "/data/tmp", "bb-durable-bench-"));

/* An instant OpenAI-compatible model: with tools and no tool result yet, one `places` call; else text. */
const sse = (res, chunks) => {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const c of chunks) res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "fake", choices: [c] })}\n\n`);
  res.end("data: [DONE]\n\n");
};
const fake = http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => { body += d; });
  req.on("end", () => {
    const j = JSON.parse(body || "{}");
    const toolDone = (j.messages ?? []).some((m) => m.role === "tool");
    if (j.tools && !toolDone) {
      sse(res, [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "places", arguments: '{"query":"museum"}' } }] }, finish_reason: null },
        { index: 0, delta: {}, finish_reason: "tool_calls" }]);
    } else {
      sse(res, [{ index: 0, delta: { role: "assistant", content: "The Kunstmuseum Basel is a short walk from the hotel." }, finish_reason: null },
        { index: 0, delta: {}, finish_reason: "stop" }]);
    }
  });
});
await new Promise((r) => fake.listen(0, "127.0.0.1", r));
const fakeUrl = `http://127.0.0.1:${fake.address().port}/v1`;

const cfg = { ...Object.fromEntries(Object.keys(config).map((k) => [k, config[k]])),
  modelBaseUrl: fakeUrl, modelApiKey: "x", bigBaseUrl: fakeUrl, bigApiKey: "x", bigModel: "apertus-v1-5-70b", bigFallbackModel: "apertus-v1-5-70b",
  storePath: path.join(dir, "store.sqlite"), bigBudgetMs: 30000 };

const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN; };
const fmt = (xs) => `p50 ${pct(xs, 0.5).toFixed(1)} · p95 ${pct(xs, 0.95).toFixed(1)} · max ${Math.max(...xs).toFixed(1)} ms (n=${xs.length})`;
const time = async (fn) => { const t0 = performance.now(); const v = await fn(); return [performance.now() - t0, v]; };
const until = async (jobs, id, ms = 20000) => { const t0 = performance.now(); for (;;) { const v = await jobs.get(id); if (v.status !== "running") return v; if (performance.now() - t0 > ms) return v; await new Promise((r) => setTimeout(r, 2)); } };
const rows = [];
const loop = monitorEventLoopDelay({ resolution: 1 });

let orch = await openOrchestrator(await openNodeSqliteStorage(cfg.storePath), { cfg });
let jobs = orch.jobs;

// Warm up: first commits create tables, first request opens a socket.
for (let i = 0; i < 3; i++) { const v = await jobs.start({ question: "warm up" }); await until(jobs, v.id); }

// 1. Admit, and a whole job end to end against the same two plain fetches.
const admit = [], whole = [], plain = [];
loop.enable();
for (let i = 0; i < RUNS; i++) {
  const t0 = performance.now();
  const [dt, v] = await time(() => jobs.start({ question: `Which museum, run ${i}?` }));
  admit.push(dt);
  const done = await until(jobs, v.id);
  if (done.status !== "done") console.log("job", i, done.status, done.reason);
  whole.push(performance.now() - t0);
  const p0 = performance.now();
  const ep = { baseUrl: fakeUrl, apiKey: "x", model: "apertus-v1-5-70b" };
  for await (const _ of streamChat(ep, [{ role: "user", content: "q" }], { maxTokens: 10 })) { /* drain */ }
  for await (const _ of streamChat(ep, [{ role: "user", content: "q" }, { role: "tool", content: "r" }], { maxTokens: 10 })) { /* drain */ }
  plain.push(performance.now() - p0);
}
loop.disable();
rows.push(["job admit (create conversation + agent + docs + index, 1 commit)", fmt(admit)]);
rows.push(["whole job, 2 model steps + 1 tool, durable", fmt(whole)]);
rows.push(["same 2 model requests, plain fetch", fmt(plain)]);
rows.push(["event-loop delay while jobs ran", `p50 ${(loop.percentile(50) / 1e6).toFixed(1)} · p99 ${(loop.percentile(99) / 1e6).toFixed(1)} · max ${(loop.max / 1e6).toFixed(1)} ms`]);

// 2. A progress commit, and the update read, idle.
const last = (await jobs.start({ question: "progress target" })).id;
await until(jobs, last);
const prog = [], readIdle = [];
for (let i = 0; i < RUNS; i++) prog.push((await time(() => jobs.progress(last, "Looking through the city guide")))[0]);
for (let i = 0; i < RUNS; i++) readIdle.push((await time(() => jobs.get(last)))[0]);
rows.push(["progress commit", fmt(prog)]);
rows.push(["update read (live path), idle", fmt(readIdle)]);

// 3. The update read while 5 jobs run.
const readBusy = [];
for (let i = 0; i < RUNS; i++) {
  const running = await Promise.all(Array.from({ length: 5 }, (_, k) => jobs.start({ question: `busy ${i}.${k}` })));
  readBusy.push((await time(() => jobs.get(last)))[0]);
  await Promise.all(running.map((v) => until(jobs, v.id)));
}
rows.push(["update read (live path), 5 jobs running", fmt(readBusy)]);

// 4. Restart: close, reopen the same file (Harness open + resume + job scan). Every other run leaves one job running.
const reopen = [], scan = [], recovered = [];
for (let i = 0; i < Math.min(RUNS, 20); i++) {
  let pending;
  if (i % 2 === 0) pending = (await jobs.start({ question: `cut off ${i}` })).id;
  await orch.close();
  const [dt, o] = await time(async () => openOrchestrator(await openNodeSqliteStorage(cfg.storePath), { cfg }));
  orch = o; jobs = o.jobs;
  reopen.push(dt);
  scan.push(jobs.timings.resume.at(-1));
  if (pending) { const v = await until(jobs, pending); recovered.push(v.status); }
}
rows.push(["restart: open storage + Harness + resume + job scan", fmt(reopen)]);
rows.push(["  of which the job scan", fmt(scan)]);
rows.push(["  jobs cut off by the restart", recovered.reduce((m, s) => ({ ...m, [s]: (m[s] ?? 0) + 1 }), {})]);

// 5. Comparison only: a separate SQLite file and Harness per job.
const separate = [];
for (let i = 0; i < Math.min(RUNS, 20); i++) {
  const [dt] = await time(async () => {
    const storage = await openNodeSqliteStorage(path.join(dir, `job-${i}.sqlite`));
    const h = await Harness.open(storage, { models: createModels(), registry: createRegistry() }, ctx);
    await h.commit(async (tx) => { await tx.createConversation({ ownership: { kind: "ownerless" } }); }, ctx);
    await h.close(ctx);
  });
  separate.push(dt);
}
rows.push(["comparison: new file + Harness + conversation per job", fmt(separate)]);

await orch.close();
fake.close();
rmSync(dir, { recursive: true, force: true });
console.log(`\n| path | time |\n|---|---|`);
for (const [k, v] of rows) console.log(`| ${k} | ${typeof v === "string" ? v : JSON.stringify(v)} |`);
