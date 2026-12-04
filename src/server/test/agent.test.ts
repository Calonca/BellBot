/**
 * The concierge orchestration, driven end to end on `fauxProvider`: no network, no model server.
 *
 * What is checked here is the contract the bridge relies on: the six router tools and their schemas,
 * the two accepted route envelopes with the strict decode, the guest-facing rejection, conversation
 * reuse across a restart, the classify label set, and answer chunk order.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Model,
  type Models,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { MemoryStorage, type Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  ANSWER_SYSTEM,
  CLASSIFY_INSTRUCTION,
  LABELS,
  ROUTER_INSTRUCTION,
  SELECTION_ERROR,
  SelectionError,
  TOOLS,
  conciergeExtension,
  openOrchestrator,
  toolAction,
  type ConciergeAction,
} from "../src/agent/orchestrator.ts";

const fauxSetup = (): { faux: ReturnType<typeof fauxProvider>; models: Models } => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  return { faux, models };
};

const withOrchestrator = async (
  models: Models,
  body: (orchestrator: Awaited<ReturnType<typeof openOrchestrator>>) => Promise<void>,
  storage: Storage = new MemoryStorage(),
): Promise<void> => {
  const orchestrator = await openOrchestrator(storage, { models });
  try {
    await body(orchestrator);
  } finally {
    await orchestrator.close();
  }
};

/** The `pi.system` sections a scripted response was given, as the provider saw them. */
const sectionsOf = (context: TranscriptContext): Record<string, string> => {
  const system = context.messages.find((message) => message.role === "system");
  return (system as { sections?: Record<string, string> } | undefined)?.sections ?? {};
};

const transcriptOf = (context: TranscriptContext): string => JSON.stringify(context.messages);

const captureStderr = async <T>(body: () => Promise<T>): Promise<{ value: T; output: string }> => {
  const original = process.stderr.write.bind(process.stderr);
  let output = "";
  process.stderr.write = ((chunk: unknown) => {
    output += String(chunk);
    return true;
  }) as typeof process.stderr.write;
  try {
    return { value: await body(), output };
  } finally {
    process.stderr.write = original;
  }
};

/* ------------------------------------------------------------------------------- the extension */

test("the extension declares the six router tools with the frozen schemas", () => {
  const extension = conciergeExtension();
  assert.equal(extension.name, "concierge");
  assert.deepEqual(extension.tools?.map((tool) => tool.name), ["map", "navigate", "nearby", "ride", "stay", "clarify"]);

  const valueField = {
    type: "string",
    minLength: 1,
    maxLength: 160,
    description: "Place name or search category",
  };
  const profile = {
    type: "object",
    properties: { value: valueField },
    required: ["value"],
    additionalProperties: false,
  };
  const byName = new Map(extension.tools?.map((tool) => [tool.name, tool]));
  for (const [name] of TOOLS) {
    const tool = byName.get(name);
    assert.ok(tool, `${name} is registered`);
    assert.deepEqual(tool.parameters, name === "stay"
      ? { type: "object", properties: {}, required: [], additionalProperties: false }
      : name === "clarify"
        ? {
          ...profile,
          properties: { value: { ...valueField, description: "Question for the guest" } },
        }
        : profile, `${name} schema`);
  }

  const section = extension.sections?.find((candidate) => candidate.key === "concierge-router");
  assert.ok(section);
  assert.equal(section.tag, false);
  assert.equal(section.render({} as never, {} as never), ROUTER_INSTRUCTION);
});

test("the tools are proposals: they return the action and never touch a store", async () => {
  const tools = new Map(conciergeExtension().tools?.map((tool) => [tool.name, tool]));
  const navigate = tools.get("navigate");
  assert.ok(navigate);
  const api = new Proxy({}, { get: () => () => { throw new Error("a proposal must not use the tool api"); } });
  const result = await navigate.execute({ value: "  Basel SBB  " }, api as never, {} as never);
  assert.deepEqual(result, {
    output: [{ type: "text", text: '{"kind":"navigate","value":"Basel SBB"}' }],
    structuredOutput: { kind: "navigate", value: "Basel SBB" },
    details: { kind: "navigate", value: "Basel SBB" },
    control: { terminate: true },
  });

  const stay = tools.get("stay");
  assert.ok(stay);
  const parked = await stay.execute({}, api as never, {} as never);
  assert.deepEqual(parked.structuredOutput, { kind: "stay", value: "" });

  const invalid = await navigate.execute({ value: "" }, api as never, {} as never);
  assert.equal(invalid.isError, true);
  assert.deepEqual(invalid.output, [{ type: "text", text: SELECTION_ERROR }]);
});

test("tool_action mirrors WayfinderTools.swift", () => {
  assert.deepEqual(toolAction("stay", {}), { kind: "stay", value: "" });
  assert.equal(toolAction("stay", { value: "x" }), undefined);
  assert.deepEqual(toolAction("map", { value: " Marktplatz " }), { kind: "map", value: "Marktplatz" });
  assert.equal(toolAction("map", { value: "" }), undefined);
  assert.equal(toolAction("map", { value: "   " }), undefined);
  assert.equal(toolAction("map", { value: "a".repeat(161) }), undefined);
  assert.equal(toolAction("map", { value: "bell\u0007" }), undefined);
  assert.equal(toolAction("map", { value: "two", extra: "x" }), undefined);
  assert.equal(toolAction("teleport", { value: "Basel" }), undefined);
  assert.equal(toolAction("map", null), undefined);
});

/* -------------------------------------------------------------------------------------- route */

test("route decodes a native tool call", async () => {
  const { faux, models } = fauxSetup();
  await withOrchestrator(models, async (orchestrator) => {
    let sections: Record<string, string> = {};
    faux.setResponses([(context) => {
      sections = sectionsOf(context);
      return fauxAssistantMessage(fauxToolCall("navigate", { value: "Basel SBB" }), { stopReason: "toolUse" });
    }]);
    assert.deepEqual(await orchestrator.route("How do I walk to Basel SBB?", { reference: "REF-1" }), {
      kind: "navigate",
      value: "Basel SBB",
    });
    assert.equal(sections["concierge-router"], ROUTER_INSTRUCTION);
  });
});

test("route decodes the JSON form and logs that envelope", async () => {
  const { faux, models } = fauxSetup();
  await withOrchestrator(models, async (orchestrator) => {
    faux.setResponses([fauxAssistantMessage('{"name":"map","arguments":{"value":"Marktplatz"}}')]);
    const { value, output } = await captureStderr(async () =>
      orchestrator.route("Where is Marktplatz?", { reference: "REF-2" }));
    assert.deepEqual(value, { kind: "map", value: "Marktplatz" });
    assert.match(output, /route: faux-1 answered in the JSON form, not native tool calls \(finish='stop'\)/);
  });
});

test("route rejects an invalid reply with the guest-facing string and keeps the detail apart", async () => {
  const { faux, models } = fauxSetup();
  await withOrchestrator(models, async (orchestrator) => {
    const rejections: Array<{ name: string; message: string; detail: string }> = [];
    const cases = [
      fauxAssistantMessage("I am not sure what you mean."),
      fauxAssistantMessage('{"name":"map","arguments":{}}'),
      fauxAssistantMessage('{"name":"map","arguments":{"value":""}}'),
      fauxAssistantMessage('{"name":"teleport","arguments":{"value":"Basel"}}'),
      fauxAssistantMessage('{"tool":"map","arguments":{"value":"Basel"}}'),
    ];
    for (const [index, reply] of cases.entries()) {
      faux.setResponses([reply]);
      const { output } = await captureStderr(async () => {
        await assert.rejects(
          orchestrator.route(`request ${index}`, { reference: "REF-3" }),
          (error: unknown) => {
            assert.ok(error instanceof SelectionError);
            assert.equal(error.name, "SelectionError");
            assert.equal(error.message, SELECTION_ERROR);
            assert.equal(error.message.includes("finish="), false);
            rejections.push({ name: error.name, message: error.message, detail: error.detail });
            return true;
          },
        );
      });
      assert.match(output, /route: rejected a reply \(model=faux-1 native=true/);
    }
    assert.equal(rejections.length, cases.length);
    for (const rejection of rejections) {
      assert.equal(rejection.message, "Apertus couldn’t select a tool. Try a place name and what you’d like to do there.");
      assert.match(rejection.detail, /^model=faux-1 native=true finish=/);
    }
  });
});

test("route in the prompt's JSON form does not offer native tools", async () => {
  const { faux, models } = fauxSetup();
  const orchestrator = await openOrchestrator(new MemoryStorage(), { models, routeJsonForm: true });
  try {
    let system: { toolsAdded?: unknown; sections?: Record<string, string> } | undefined;
    faux.setResponses([(context) => {
      system = context.messages.find((message) => message.role === "system") as never;
      return fauxAssistantMessage('{"name":"clarify","arguments":{"value":"Which station?"}}');
    }]);
    assert.deepEqual(await orchestrator.route("take me there", { reference: "REF-4" }), {
      kind: "clarify",
      value: "Which station?",
    });
    assert.equal(system?.toolsAdded, undefined);
    assert.match(system?.sections?.["concierge-router"] ?? "", /Reply with one JSON object with keys name and arguments/);
    assert.ok((system?.sections?.["concierge-router"] ?? "").startsWith(ROUTER_INSTRUCTION));
  } finally {
    await orchestrator.close();
  }
});

test("one conversation per reference, reused on the next call and after a restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bellbot-agent-"));
  const path = join(directory, "conversations.sqlite");
  const { faux, models } = fauxSetup();
  const transcripts: string[] = [];
  const reply = (context: TranscriptContext) => {
    transcripts.push(transcriptOf(context));
    return fauxAssistantMessage(fauxToolCall("stay", {}), { stopReason: "toolUse" });
  };

  try {
    const first = await openOrchestrator(await openNodeSqliteStorage(path), { models });
    faux.setResponses([reply]);
    assert.deepEqual(await first.route("show my reservation", { reference: "REF-9" }), { kind: "stay", value: "" } satisfies ConciergeAction);
    faux.setResponses([reply]);
    assert.deepEqual(await first.route("and again", { reference: "REF-9" }), { kind: "stay", value: "" } satisfies ConciergeAction);
    await first.close();

    const reopened = await openOrchestrator(await openNodeSqliteStorage(path), { models });
    faux.setResponses([reply]);
    assert.deepEqual(await reopened.route("one more time", { reference: "REF-9" }), { kind: "stay", value: "" } satisfies ConciergeAction);
    faux.setResponses([reply]);
    assert.deepEqual(await reopened.route("show my reservation", { reference: "OTHER-REF" }), { kind: "stay", value: "" } satisfies ConciergeAction);
    await reopened.close();

    assert.equal(transcripts.length, 4);
    const [fresh, second, afterRestart, otherReference] = transcripts;
    assert.ok(fresh && second && afterRestart && otherReference);
    assert.equal(JSON.parse(fresh).length, 2, "a fresh reference starts with the system prompt and the request");
    assert.ok(second.includes("show my reservation"), "the second call sees the first turn");
    assert.ok(afterRestart.includes("show my reservation"), "the reopened process reads the same conversation");
    assert.ok(afterRestart.includes("and again"), "including the turn before the restart");
    assert.equal(JSON.parse(otherReference).length, 2, "another reference is another conversation");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("route reports a failed turn as an error, not as a selection failure", async () => {
  const { faux, models } = fauxSetup();
  await withOrchestrator(models, async (orchestrator) => {
    faux.setResponses([]);
    const { output } = await captureStderr(async () => {
      await assert.rejects(
        orchestrator.route("show my reservation", { reference: "REF-FAILED" }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.equal(error instanceof SelectionError, false);
          assert.equal(error.message, "Keera couldn’t answer right now.");
          return true;
        },
      );
    });
    assert.match(output, /route: the turn ended without an answer \(model=faux-1 submission=unanswered:model_error\)/);
  });
});

test("a repeated requestId is one durable turn, not two", async () => {
  const { faux, models } = fauxSetup();
  await withOrchestrator(models, async (orchestrator) => {
    faux.setResponses([fauxAssistantMessage(fauxToolCall("nearby", { value: "pharmacies" }), { stopReason: "toolUse" })]);
    const first = await orchestrator.route("find a pharmacy", { reference: "REF-5", requestId: "turn-1" });
    const callsAfterFirst = faux.state.callCount;
    const again = await orchestrator.route("find a pharmacy", { reference: "REF-5", requestId: "turn-1" });
    assert.deepEqual(first, { kind: "nearby", value: "pharmacies" });
    assert.deepEqual(again, first);
    assert.equal(faux.state.callCount, callsAfterFirst, "the retry reuses the admitted submission");
  });
});

/* ----------------------------------------------------------------------------------- classify */

test("classify accepts only the declared labels", async () => {
  const { faux, models } = fauxSetup();
  await withOrchestrator(models, async (orchestrator) => {
    for (const label of [...LABELS]) {
      let sections: Record<string, string> = {};
      faux.setResponses([(context) => {
        sections = sectionsOf(context);
        return fauxAssistantMessage(label);
      }]);
      assert.equal(await orchestrator.classify(`label ${label}`), label);
      assert.equal(sections["concierge-classify"], CLASSIFY_INSTRUCTION);
    }

    faux.setResponses([fauxAssistantMessage("unknown")]);
    assert.equal(await orchestrator.classify("how tall is the Eiffel tower?"), null);

    for (const rejected of ["Unknown", "bookcar", "list.", "list\nchangeCheckout", ""]) {
      faux.setResponses([fauxAssistantMessage(rejected)]);
      await assert.rejects(orchestrator.classify(`rejected ${JSON.stringify(rejected)}`), {
        message: "Keera returned an invalid response.",
      });
    }

    assert.equal(await orchestrator.classify("   "), null, "an empty request is not sent");
  });
});

/* ------------------------------------------------------------------------------------- answer */

test("answer delivers the reply as ordered chunks under the hotel facts", async () => {
  const { faux, models } = fauxSetup();
  await withOrchestrator(models, async (orchestrator) => {
    const text = "Breakfast is served from 06:30 to 10:30 in the breakfast room. Ask reception for anything else.";
    let sections: Record<string, string> = {};
    let transcript = "";
    faux.setResponses([(context) => {
      sections = sectionsOf(context);
      transcript = transcriptOf(context);
      return fauxAssistantMessage(text);
    }]);
    const chunks: string[] = [];
    let closed = false;
    await orchestrator.answer("when is breakfast?", {
      onChunk: (delta) => {
        assert.equal(closed, false, "chunks arrive before answer() resolves");
        chunks.push(delta);
      },
    });
    closed = true;

    assert.ok(chunks.length > 1, "the reply is streamed, not delivered in one piece");
    assert.ok(chunks.every((chunk) => chunk.length > 0));
    assert.equal(chunks.join(""), text);
    assert.equal(sections["concierge-answer"], ANSWER_SYSTEM);
    assert.match(sections["concierge-answer"] ?? "", /Maison du Rhin/);
    assert.match(transcript, /when is breakfast\?/);

    await assert.rejects(orchestrator.answer("   ", { onChunk: () => {} }), { message: "Enter a request." });
  });
});

test("answer keeps its context per call, so a second answer does not see the first", async () => {
  const { faux, models } = fauxSetup();
  await withOrchestrator(models, async (orchestrator) => {
    const transcripts: string[] = [];
    const reply = (context: TranscriptContext) => {
      transcripts.push(transcriptOf(context));
      return fauxAssistantMessage("Two short sentences.");
    };
    faux.setResponses([reply]);
    await orchestrator.answer("first question", { onChunk: () => {} });
    faux.setResponses([reply]);
    await orchestrator.answer("second question", { onChunk: () => {} });
    assert.ok(transcripts[1]?.includes("second question"));
    assert.equal(transcripts[1]?.includes("first question"), false);
  });
});

test("a closed orchestrator refuses new turns", async () => {
  const { faux, models } = fauxSetup();
  const orchestrator = await openOrchestrator(new MemoryStorage(), { models });
  await orchestrator.close();
  await orchestrator.close();
  faux.setResponses([fauxAssistantMessage("never read")]);
  await assert.rejects(orchestrator.route("hello"), /closed/);
});

/* ----------------------------------------------------------------------- model catalog wiring */

test("the endpoint catalog resolves a key even against a keyless local server", async () => {
  const { endpointModels } = await import("../src/agent/orchestrator.ts");
  const models = endpointModels();
  const providers = models.getProviders();
  assert.equal(providers.length, 1);
  const provider = providers[0];
  assert.ok(provider);
  assert.ok(models.getModels(provider.id).length > 0);
  const auth = await models.getAuth(provider.id);
  assert.ok(auth, "a keyless local server still resolves auth");
  assert.equal(typeof auth.auth.apiKey, "string");
  const model = models.getModels(provider.id)[0] as Model<string>;
  assert.equal(model.api, "openai-completions");
});
