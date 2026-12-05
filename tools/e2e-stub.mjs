#!/usr/bin/env node
/* The stub OpenAI-compatible endpoint for tools/e2e.sh.

   pi-ai always streams (it sends "stream": true), so a plain JSON body is not enough: the
   concierge would answer "Keera couldn't answer right now." and the failure would look like a
   server bug. This stub answers SSE and nothing else, like the real endpoint does:

   - a request offering the router's navigate tool gets one streaming tool call (navigate, "Basel SBB");
   - anything else gets streaming text, one delta per word;
   - every request is appended to the capture file as one JSON line, so the e2e can count
     turns and read the system prompt the server actually sent.

   Usage: node tools/e2e-stub.mjs --port-file FILE --capture FILE
   The port is chosen by the OS (listen on 0) and written to the port file, so nothing
   in the e2e guesses or races for a port. */

import { createServer } from "node:http";
import { writeFileSync, appendFileSync } from "node:fs";

const args = process.argv.slice(2);
const flag = (name) => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};
const portFile = flag("--port-file");
const captureFile = flag("--capture");
if (!portFile || !captureFile) {
  console.error("usage: node tools/e2e-stub.mjs --port-file FILE --capture FILE");
  process.exit(2);
}

let calls = 0;

const sseHead = (res) => {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
};

const chunk = (res, delta, finish = null) => {
  res.write(
    "data: " +
      JSON.stringify({
        id: "stub",
        object: "chat.completion.chunk",
        created: 1,
        model: "stub",
        choices: [{ index: 0, delta, finish_reason: finish }],
      }) +
      "\n\n"
  );
};

const REPLY_WORDS = ["Breakfast ", "is from ", "06:30 ", "in the breakfast room."];
export const REPLY = REPLY_WORDS.join("");

const server = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => {
    raw += c;
  });
  req.on("end", () => {
    calls += 1;
    let body = {};
    try {
      body = JSON.parse(raw || "{}");
    } catch {
      /* a non-JSON body is captured as empty */
    }
    const system = (body.messages || []).find((m) => m.role === "system");
    appendFileSync(
      captureFile,
      JSON.stringify({
        seq: calls,
        path: req.url,
        stream: body.stream === true,
        tools: (body.tools || []).map((t) => t?.function?.name),
        system: typeof system?.content === "string" ? system.content : "",
      }) + "\n"
    );

    if (body.stream !== true) {
      // pi-ai never asks this way; a client that does gets the honest OpenAI shape back.
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            { finish_reason: "stop", message: { role: "assistant", content: REPLY } },
          ],
        })
      );
      return;
    }

    sseHead(res);
    // Only the router offers navigate; the answer's own tools (get_booking, the area tools) get text.
    if ((body.tools || []).some((t) => t?.function?.name === "navigate")) {
      chunk(res, {
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: "call_1",
            type: "function",
            function: { name: "navigate", arguments: JSON.stringify({ value: "Basel SBB" }) },
          },
        ],
      });
      chunk(res, {}, "tool_calls");
    } else {
      for (const word of REPLY_WORDS) chunk(res, { content: word });
      chunk(res, {}, "stop");
    }
    res.write("data: [DONE]\n\n");
    res.end();
  });
});

server.listen(0, "127.0.0.1", () => {
  writeFileSync(portFile, String(server.address().port));
  console.error("stub listening on", server.address().port);
});
