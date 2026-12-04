import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { bridgeRoutes } from "../src/model/routes.ts";
import { openState } from "../src/durable/store.ts";
import { start } from "../src/http/server.ts";
import type { AttemptView } from "../src/bridge/contract.ts";

/** The wire shape `bridgeRoutes` answers with; the tests read into it. */
/**
 * The wire is JSON the server shapes; the assertions here read it loosely on purpose. A precise
 * type per method would be a second copy of the contract in this package's test file.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Wire = any;

/** Start the real service on an ephemeral port, drive it over HTTP, close it. */
async function service(t: import("node:test").TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), "bellbot-durable-http-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, "state.sqlite");
  const store = await openState(storePath);
  const running = await start(bridgeRoutes(store), { host: "127.0.0.1", port: 0, context: {} });
  t.after(async () => {
    await running.close();
    await store.close();
  });
  return { ...running, store, storePath };
}

const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url + "/durable/call", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body)
  });

/** `fetch` answers `unknown` from `json()`; every read in this file goes through this. */
const readJson = async (response: Response): Promise<Wire> => (await response.json()) as Wire;

/** One scan as the app runs it: claim under the requestId, then commit its outcome. */
async function scan(url: string, reference: string, requestId: string, result: unknown) {
  await post(url, { method: "face.begin", args: { reference, requestId } });
  return post(url, { method: "face.begin", args: { reference, requestId, result } });
}

test("status and a call end to end", async (t) => {
  const running = await service(t);
  assert.match(running.url, /^http:\/\/127\.0\.0\.1:\d+$/);

  const status = await fetch(running.url + "/durable/status").then(readJson);
  assert.equal(status.available, true);
  assert.equal(status.piDurable, "1.8.0");
  assert.deepEqual(status.owns, ["attempts", "stay"]);
  assert.ok(status.store.endsWith("state.sqlite"));

  const args = { reference: "ML-2048", requestId: "http-1", result: "noMatch" };
  const call = await scan(running.url, args.reference, args.requestId, args.result);
  assert.equal(call.status, 200);
  const body = await readJson(call);
  assert.equal(body.ok, true);
  assert.equal(body.result.record.result, "noMatch");
  assert.equal(body.result.blocked, true);

  const replay = await post(running.url, { method: "face.begin", args }).then(readJson);
  assert.equal(replay.result.replayed, true, "exactly-once over HTTP");
  assert.deepEqual(replay.result.record, body.result.record);

  const lookup = await post(running.url, { method: "arrival.lookup", args: { reference: "ML-2048" } }).then(readJson);
  assert.equal(lookup.result.blocked, true);
  assert.equal(lookup.result.returning, true);
});

test("bridge dispatch answers app.info and the store-owned methods on both call routes", async (t) => {
  const running = await service(t);

  const info = await post(running.url, { method: "app.info", args: {} }).then(readJson);
  assert.equal(info.ok, true);
  assert.equal(info.result.backend, "server");
  assert.equal(info.result.localOnly, false);
  assert.equal(info.result.durable.available, true);
  assert.equal(info.result.durable.piDurable, "1.8.0");

  const viaDev = await fetch(running.url + "/api/dev/call", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ method: "gate.load", args: { reference: "ML-2048" } })
  }).then(readJson);
  assert.equal(viaDev.ok, true);
  assert.equal(viaDev.result.loaded, true);
  assert.deepEqual(viaDev.result.stays, []);
  assert.equal(viaDev.result.requests, 0);
});

test("a rejected step is ok:false with the bridge text, and the process stays up", async (t) => {
  const running = await service(t);
  const bad = await post(running.url, { method: "stay.snapshot", args: { reference: "ML-2048" } }).then(readJson);
  assert.equal(bad.ok, false);
  assert.equal(bad.error, "The reservation file is unavailable. Please try again.");

  const unknown = await post(running.url, { method: "nope.nope", args: {} }).then(readJson);
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error, "Unknown method nope.nope.");

  const malformed = await post(running.url, "{not json");
  assert.equal(malformed.status, 400);
  assert.equal((await readJson(malformed)).error, "The request body must be JSON.");

  const missingMethod = await post(running.url, { args: {} });
  assert.equal(missingMethod.status, 400);
  assert.equal((await readJson(missingMethod)).error, "A method is required.");

  assert.equal((await fetch(running.url + "/durable/status")).status, 200, "the server survived");
});

test("CORS answers loopback origins only", async (t) => {
  const running = await service(t);
  const allowed = await fetch(running.url + "/durable/status", { headers: { Origin: "http://localhost:8791" } });
  assert.equal(allowed.headers.get("access-control-allow-origin"), "http://localhost:8791");

  const preflight = await fetch(running.url + "/durable/call", { method: "OPTIONS", headers: { Origin: "http://localhost:8791" } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-methods"), "GET, POST, OPTIONS");

  const refused = await fetch(running.url + "/durable/status", { headers: { Origin: "https://evil.example" } });
  assert.equal(refused.status, 403);
  assert.equal(refused.headers.get("access-control-allow-origin"), null);
});

test("persistence over HTTP: restart the service on the same file", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "bellbot-durable-restart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, "state.sqlite");

  const firstStore = await openState(storePath);
  const first = await start(bridgeRoutes(firstStore), { host: "127.0.0.1", port: 0, context: {} });
  for (const id of ["r1", "r2"]) await scan(first.url, "ML-3176", id, { kind: "quality", cause: "Hold still." });
  await first.close();
  await firstStore.close();

  const secondStore = await openState(storePath);
  const second = await start(bridgeRoutes(secondStore), { host: "127.0.0.1", port: 0, context: {} });
  t.after(async () => {
    await second.close();
    await secondStore.close();
  });
  const gate = await post(second.url, { method: "arrival.lookup", args: { reference: "ML-3176" } }).then(readJson) as Wire;
  assert.equal(gate.result.record.qualityFailures, 2);
  assert.equal(gate.result.blocked, false);
  const replay = await post(second.url, {
    method: "face.begin",
    args: { reference: "ML-3176", requestId: "r2", result: { kind: "quality", cause: "Hold still." } }
  }).then(readJson) as Wire;
  assert.equal(replay.ok, true);
  const after = await post(second.url, { method: "arrival.lookup", args: { reference: "ML-3176" } }).then(readJson) as Wire;
  assert.equal(after.result.record.qualityFailures, 2, "the replay did not add a strike");
});
