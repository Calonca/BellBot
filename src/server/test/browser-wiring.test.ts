/* The browser side of the delegation: the real src/web-app/js/dev-backend.js, loaded in this
   process with a minimal DOM shim, against the real service from this package. Not a browser test:
   it proves which backend the dev backend talks to, and that it falls back to localStorage when
   nothing answers. Ported from src/web-durable/test/browser-wiring.test.mjs, with the same two
   traps:

   - dev-backend.js starts a one-second live-reload poll. Loading it leaves that interval holding
     the event loop open, so the runner never finishes; the ids are kept and cleared once, here.
   - globalThis.setInterval must stay the real one (wrapped, not replaced by a mock): the poll has
     to actually run for the file to be the file it claims to load. */

import assert from "node:assert/strict";
import test, { after } from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { bridgeRoutes } from "../src/model/routes.ts";
import { openState } from "../src/durable/store.ts";
import { start } from "../src/http/server.ts";

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../web-app/js");

const intervals = new Set<ReturnType<typeof setInterval>>();
const originalSetInterval = globalThis.setInterval;
globalThis.setInterval = ((callback: () => void, ms?: number) => {
  const id = originalSetInterval(callback, ms);
  intervals.add(id);
  return id;
}) as typeof globalThis.setInterval;
after(() => {
  for (const id of intervals) clearInterval(id);
  intervals.clear();
});

/** The files are classic scripts (IIFE), so they run in this context and re-run on each load. */
const run = (file: string): unknown =>
  vm.runInThisContext(readFileSync(path.join(SRC, file), "utf8"), { filename: path.join(SRC, file) });

const noop = (): void => {};
const el = (): Record<string, unknown> => ({
  style: {},
  dataset: {},
  hidden: false,
  textContent: "",
  innerHTML: "",
  addEventListener: noop,
  querySelector: () => el(),
  querySelectorAll: () => [],
  appendChild: noop
});

/** The DOM, storage and native-bridge globals the classic scripts read. Assigned, never typed. */
const shim = globalThis as unknown as Record<string, unknown>;

/** What the page's backend is, as dev-backend.js hands it over. */
type Impl = { attach: (fn: () => void) => void; call: (method: string, args?: unknown) => Promise<unknown> };

/** Load a fresh copy of the dev backend with a stub DOM and the durable URL in the query string. */
async function loadDevBackend({ durableUrl = null as string | null, records = {} as Record<string, unknown>, controls = {} as Record<string, unknown> } = {}) {
  const mem = new Map<string, string>([
    ["bellbot-dev.controls", JSON.stringify(controls)],
    ["bellbot-dev.records", JSON.stringify(records)]
  ]);
  shim.localStorage = {
    getItem: (key: string) => (mem.has(key) ? mem.get(key) : null),
    setItem: (key: string, value: string) => void mem.set(key, String(value)),
    removeItem: (key: string) => void mem.delete(key)
  };
  shim.document = { body: null, hidden: false, addEventListener: noop, createElement: el, getElementById: () => null, querySelector: () => null };
  shim.addEventListener = noop;
  shim.location = { search: durableUrl ? "?durable=" + durableUrl : "" };
  shim.window = globalThis;
  let impl: Impl | null = null;
  shim.bellbotNative = {
    backend: "dev",
    useDevBackend: (implementation: Impl) => {
      impl = implementation;
      implementation.attach(noop);
    }
  };
  run("attempts.js");
  run("demo-guests.js");
  run("dev-backend.js");
  const page: Impl = impl ?? { attach: noop, call: () => Promise.reject(new Error("the page never registered a dev backend")) };
  return { call: (method: string, args?: unknown) => page.call(method, args), mem };
}

/** The service's own call face, bypassing the page: how the tests seed and inspect. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const service = async (url: string, method: string, args: Record<string, unknown> = {}): Promise<any> =>
  (await (
    await fetch(url + "/durable/call", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ method, args })
    })
  ).json());

/** The real service over a throwaway store, on an ephemeral port. */
const backend = async (t: import("node:test").TestContext) => {
  const dir = mkdtempSync(path.join(tmpdir(), "bellbot-durable-browser-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = await openState(path.join(dir, "state.sqlite"));
  const running = await start(bridgeRoutes(store), { host: "127.0.0.1", port: 0, context: {} });
  t.after(async () => {
    await running.close();
    await store.close();
  });
  return running;
};

test("with no service the dev backend keeps working and says durable: local", async () => {
  const { call, mem } = await loadDevBackend({ durableUrl: "http://127.0.0.1:9" });
  const info = await call("app.info") as any;
  assert.equal(info.durable.live, "local");
  assert.equal(info.durable.state, "down");
  const lookup = await call("arrival.lookup", { reference: "ML-2048" }) as any;
  assert.equal(lookup.returning, false, "a fresh stay with no enrollment");
  const gate = await call("gate.load") as any;
  assert.equal(gate.loaded, true);
  // the local path still writes the declared record shape
  assert.equal(mem.has("bellbot-dev.attempts"), false, "nothing recorded yet");
});

test("with the service up the dev backend delegates the records and the ledger", async (t) => {
  const running = await backend(t);

  // a returning guest with an enrolled face, and three quality strikes already durable
  const { call, mem } = await loadDevBackend({ durableUrl: running.url, records: { "ML-2048": { expiresAt: Date.now() + 3600e3 } }, controls: { face: "pass" } });
  for (let i = 0; i < 3; i++) {
    await service(running.url, "face.begin", { reference: "ML-2048", requestId: "seed-" + i });
    await service(running.url, "face.begin", { reference: "ML-2048", requestId: "seed-" + i, result: { kind: "quality", cause: "Hold still." } });
  }

  const info = await call("app.info") as any;
  assert.equal(info.durable.live, "node");
  assert.equal(info.durable.piDurable, "1.8.0");
  assert.ok(String(info.durable.store).endsWith("state.sqlite"));

  const gate = await call("gate.load") as any;
  assert.equal(gate.deskRequired, true, "the durable record blocks the gate");
  assert.equal(gate.message, "Hold still. Three scans could not be completed. Please visit reception with your ID.");
  assert.equal(mem.get("bellbot-dev.attempts"), undefined, "localStorage is not written while the service owns the record");

  const lookup = await call("arrival.lookup", { reference: "ML-3176" }) as any;
  assert.equal(lookup.returning, false, "another reference starts clean");

  const cleared = await service(running.url, "gate.startNewArrival", { reference: "ML-2048", requestId: "reset-1" });
  assert.equal(cleared.ok, true);
  const after = await service(running.url, "arrival.lookup", { reference: "ML-2048" });
  assert.equal(after.result.blocked, false);
});
