/**
 * `/api/dev/route` and `/api/dev/classify` against a stub OpenAI-compatible endpoint.
 *
 * Both routes are the concierge's Harness turns (`src/agent/orchestrator.ts`); the strict decoders
 * there enforce the rules WayfinderTools.swift enforces. What is proved here is that a reply
 * arriving over the wire — a native tool call, the prompt's JSON form from PR #82, or neither —
 * reaches those decoders intact through the Harness, and that a rejection carries the guest-facing
 * text verbatim with its diagnostic kept in `detail`.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { config } from "../src/config.ts";
import { createApp } from "../src/app.ts";
import { SELECTION_ERROR } from "../src/model/routes.ts";

/** The two shapes a backend answers with: native tool calls, or content with finish "stop". */
type StubReply = {
  readonly finish: "stop" | "tool_calls";
  readonly content?: string;
  readonly toolCalls?: readonly { readonly name: string; readonly arguments: string }[];
};

/** One request body as the routes sent it; the assertions read a few fields. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Sent = Record<string, any>;

const sse = (payload: unknown): string => "data: " + JSON.stringify(payload) + "\n\n";

/**
 * A stub of the endpoint the gateway talks to. pi-ai always streams (it sends `stream: true`), so the
 * stub answers one SSE delta and one finish chunk, then `[DONE]`.
 */
const stubEndpoint = async (t: TestContext) => {
  let reply: StubReply = { finish: "stop", content: "" };
  const sent: Sent[] = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      raw += chunk;
    });
    request.on("end", () => {
      sent.push(raw ? (JSON.parse(raw) as Sent) : {});
      const delta = reply.toolCalls
        ? {
            role: "assistant",
            content: null,
            tool_calls: reply.toolCalls.map((call, index) => ({
              index,
              id: "call_" + index,
              type: "function",
              function: { name: call.name, arguments: call.arguments }
            }))
          }
        : { role: "assistant", content: reply.content ?? "" };
      const chunk = (choices: unknown): string =>
        sse({ id: "stub", object: "chat.completion.chunk", created: 0, model: "stub", choices });
      response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "close" });
      response.end(
        chunk([{ index: 0, delta, finish_reason: null }]) +
          sse({
            id: "stub",
            object: "chat.completion.chunk",
            created: 0,
            model: "stub",
            choices: [{ index: 0, delta: {}, finish_reason: reply.finish }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
          }) +
          "data: [DONE]\n\n"
      );
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return {
    url: `http://127.0.0.1:${address.port}`,
    sent,
    answer: (next: StubReply): void => {
      reply = next;
    }
  };
};

/**
 * The real service over a throwaway store, with its model endpoint pointed at the stub. `createApp`
 * is what `src/index.ts` runs: the store and the concierge share one Harness over the SQLite file,
 * so these tests drive the routes the demo actually serves.
 */
const service = async (t: TestContext, modelBaseUrl: string) => {
  const dir = mkdtempSync(path.join(tmpdir(), "bellbot-routes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfg: typeof config = {
    ...config,
    storePath: path.join(dir, "state.sqlite"),
    modelBaseUrl,
    modelApiKey: "",
    models: ["apertus-v1-5-8b", "apertus-v1-5-70b"],
    defaultModel: "apertus-v1-5-70b",
    routeModel: "apertus-v1-5-8b",
    routeJsonForm: false,
    answerModel: "apertus-v1-5-70b",
    ttsUrl: undefined,
    sttUrl: undefined
  };
  const app = await createApp({ cfg });
  const running = await app.start({ host: "127.0.0.1", port: 0 });
  t.after(() => app.close());
  return { ...running, cfg, app };
};

/** One route call; the wire is JSON this package shapes, so the body is read loosely. */
const post = async (url: string, route: string, body: unknown) => {
  const response = await fetch(url + route, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: response.status, body: (await response.json()) as any };
};

/** The JSON form the prompt asks for, exactly as a backend without native tool calls writes it. */
const jsonForm = (name: string, fields: Record<string, unknown>): string => JSON.stringify({ name, arguments: fields });

/** Capture this process's stderr for one test: `log` writes there, and the fallback line is a claim. */
const captureLog = (t: TestContext): string[] => {
  const lines: string[] = [];
  const original = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  t.after(() => {
    process.stderr.write = original;
  });
  return lines;
};

test("route: a native tool call decodes to the action", async (t) => {
  const stub = await stubEndpoint(t);
  stub.answer({ finish: "tool_calls", toolCalls: [{ name: "map", arguments: JSON.stringify({ value: "Basel SBB" }) }] });
  const running = await service(t, stub.url);

  const { status, body } = await post(running.url, "/api/dev/route", { text: "Show me Basel SBB station", model: "apertus-v1-5-8b" });
  assert.equal(status, 200);
  assert.deepEqual(body, { ok: true, action: { kind: "map", value: "Basel SBB" } });

  const sent = stub.sent.at(-1)!;
  assert.equal(sent.tool_choice, "required", "a native model is asked with tools required");
  assert.deepEqual(
    sent.tools.map((tool: Sent) => tool.function.name),
    ["map", "navigate", "nearby", "ride", "stay", "clarify"]
  );
});

test("route: the prompt's JSON form decodes through the fallback, and the fallback is logged", async (t) => {
  const stub = await stubEndpoint(t);
  const logged = captureLog(t);
  stub.answer({ finish: "stop", content: jsonForm("nearby", { value: "pharmacies" }) });
  const running = await service(t, stub.url);

  const { body } = await post(running.url, "/api/dev/route", { text: "Where is a pharmacy?", model: "apertus-v1-5-8b" });
  assert.deepEqual(body, { ok: true, action: { kind: "nearby", value: "pharmacies" } });
  assert.ok(
    logged.some((line) => line.includes("route: apertus-v1-5-8b answered in the JSON form, not native tool calls")),
    "the log says which shape arrived: " + logged.join("")
  );
});

test("route: a reply that is neither shape is rejected with the guest text and a detail", async (t) => {
  const stub = await stubEndpoint(t);
  stub.answer({ finish: "stop", content: "I would show you a map." });
  const running = await service(t, stub.url);

  const { status, body } = await post(running.url, "/api/dev/route", { text: "Show me Basel SBB", model: "apertus-v1-5-8b" });
  assert.equal(status, 200);
  assert.equal(body.ok, false);
  assert.equal(body.error, "Apertus couldn’t select a tool. Try a place name and what you’d like to do there.");
  assert.equal(body.error, SELECTION_ERROR);
  assert.match(body.detail, /^model=apertus-v1-5-8b native=true finish="stop" content="I would show you a map\."/);
});

test("route: an empty, over-long or control-character value is rejected, and stay with {} is accepted", async (t) => {
  const stub = await stubEndpoint(t);
  const running = await service(t, stub.url);

  const rejected = [
    ["empty", jsonForm("map", { value: "" })],
    ["whitespace only", jsonForm("map", { value: "   " })],
    ["over 160 characters", jsonForm("map", { value: "x".repeat(161) })],
    ["a control character", '{"name":"map","arguments":{"value":"bad\\u0001value"}}']
  ] as const;
  for (const [label, content] of rejected) {
    stub.answer({ finish: "stop", content });
    const { body } = await post(running.url, "/api/dev/route", { text: "Show me something", model: "apertus-v1-5-8b" });
    assert.equal(body.ok, false, label);
    assert.equal(body.error, SELECTION_ERROR, label);
    assert.ok(typeof body.detail === "string" && body.detail.length > 0, label + ": the detail is kept");
  }

  stub.answer({ finish: "stop", content: jsonForm("stay", {}) });
  const stay = await post(running.url, "/api/dev/route", { text: "When is checkout?", model: "apertus-v1-5-8b" });
  assert.deepEqual(stay.body, { ok: true, action: { kind: "stay", value: "" } });
});

test("classify accepts only the five labels, and unknown is no action", async (t) => {
  const stub = await stubEndpoint(t);
  const running = await service(t, stub.url);

  for (const label of ["list", "changeCheckout", "bookCar", "showCar", "cancelCar"]) {
    stub.answer({ finish: "stop", content: label });
    const { body } = await post(running.url, "/api/dev/classify", { text: "a guest request", model: "apertus-v1-5-8b" });
    assert.deepEqual(body, { ok: true, action: label }, label);
  }

  const sent = stub.sent.at(-1)!;
  assert.equal(sent.tools, undefined, "classify asks for one label, not a tool call");

  stub.answer({ finish: "stop", content: "unknown" });
  assert.deepEqual(
    (await post(running.url, "/api/dev/classify", { text: "where is the gym?", model: "apertus-v1-5-8b" })).body,
    { ok: true, action: null }
  );

  stub.answer({ finish: "stop", content: "BookCar" });
  assert.deepEqual(
    (await post(running.url, "/api/dev/classify", { text: "a car, please", model: "apertus-v1-5-8b" })).body,
    { ok: false, error: "Keera returned an invalid response." },
    "the labels are case-sensitive"
  );

  assert.deepEqual(
    (await post(running.url, "/api/dev/classify", { text: "   ", model: "apertus-v1-5-8b" })).body,
    { ok: true, action: null },
    "an empty request goes nowhere"
  );
});

/* ------------------------------------------------------------------------------- the cutover */

test("a route call is one Harness turn: the requestId is echoed, and a retry is that same turn", async (t) => {
  const stub = await stubEndpoint(t);
  const running = await service(t, stub.url);
  stub.answer({ finish: "tool_calls", toolCalls: [{ name: "navigate", arguments: JSON.stringify({ value: "Basel SBB" }) }] });

  const first = await fetch(running.url + "/api/dev/route", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: "How do I walk to Basel SBB?", model: "apertus-v1-5-8b", requestId: "page-turn-1" })
  });
  assert.deepEqual(await first.json(), { ok: true, action: { kind: "navigate", value: "Basel SBB" } });
  assert.equal(first.headers.get("x-bellbot-request-id"), "page-turn-1", "the caller's requestId is the turn's");
  const calls = stub.sent.length;

  const retry = await fetch(running.url + "/api/dev/route", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: "How do I walk to Basel SBB?", model: "apertus-v1-5-8b", requestId: "page-turn-1" })
  });
  assert.deepEqual(await retry.json(), { ok: true, action: { kind: "navigate", value: "Basel SBB" } });
  assert.equal(stub.sent.length, calls, "the retry reuses the admitted submission: no second model call");

  const minted = await fetch(running.url + "/api/dev/route", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: "Where is the station?", model: "apertus-v1-5-8b" })
  });
  await minted.json();
  assert.match(minted.headers.get("x-bellbot-request-id") ?? "", /^turn-/, "a turn without one gets one");
  assert.equal(minted.headers.get("x-bellbot-request-minted"), "1", "and says it minted it");
});

test("answer streams the Harness's chunks to the page, framed as the Python route framed them", async (t) => {
  const stub = await stubEndpoint(t);
  const running = await service(t, stub.url);
  const reply = "Breakfast is served from 06:30 to 10:30 in the breakfast room.";
  stub.answer({ finish: "stop", content: reply });

  const response = await fetch(running.url + "/api/dev/answer", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: "when is breakfast?", history: [{ guest: true, text: "hello" }] })
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/plain; charset=utf-8/);
  const body = await response.text();
  assert.equal(body, reply, "the page receives the reply and nothing else: no data: framing");
  assert.match(stub.sent.at(-1)!.messages.find((m: { role: string }) => m.role === "system").content, /Maison du Rhin/);
  assert.equal(stub.sent.at(-1)!.stream, true, "the model is asked to stream");
});

test("answer refuses an empty request before it calls the model", async (t) => {
  const stub = await stubEndpoint(t);
  const running = await service(t, stub.url);
  const response = await fetch(running.url + "/api/dev/answer", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: "   " })
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { ok: false, error: "Enter a request." });
  assert.equal(stub.sent.length, 0);
});
