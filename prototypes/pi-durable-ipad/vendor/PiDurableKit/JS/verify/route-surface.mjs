// The route surface ConciergeHarness.swift mirrors, run against the genuine pi-durable 1.8.0 in Node.
//
// This is the executable spec for the Swift port: the six proposal tools, the strict decode (native tool call first,
// the prompt's JSON form as fallback), SELECTION_ERROR on rejection with the diagnostic kept separate, and one
// conversation per booking reference that survives close() + reopen of the same SQLite file.
//
// Run it from this directory, after `pnpm install`:
//
//   node verify/route-surface.mjs
//
// Linux cannot compile the Swift. This runs the same 1.8.0 surface the Swift package binds to, so a decoding or
// durability mistake in the design shows up here even though a binding mistake would not.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness, createRegistry, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";

const SELECTION_ERROR = "Apertus couldn’t select a tool. Try a place name and what you’d like to do there.";

// Verbatim from src/web-app/dev_server.py (WayfinderRouter in Sources/Concierge/WayfinderTools.swift).
const ROUTER_INSTRUCTION = `Choose one concierge tool for the guest's request. Use only the requested place or category as its value.
Use clarify for missing destinations, unrelated requests, or contradictory instructions.
Ride requests only open a proposal. Never claim a booking or invent a destination.`;

const TOOLS = [
	["map", "Show a named place on a map."],
	["navigate", "Get walking directions from the hotel to a named place."],
	["nearby", "Search near the hotel for a category of place, such as cafes or pharmacies."],
	["ride", "Prepare a car proposal to a stated destination for guest review."],
	["stay", "Show the guest's hotel stay or reservation."],
	["clarify", "Ask a short question when the request is unclear, unsupported or lacks a destination."],
];
const TOOL_NAMES = new Set(TOOLS.map(([name]) => name));
const ACTION_SCHEMA = {
	type: "object",
	properties: { kind: { type: "string" }, value: { type: "string" } },
	required: ["kind", "value"],
	additionalProperties: false,
};

/** dev_server.py tool_action(): the one validation both decode paths share. */
function toolAction(name, fields) {
	if (!TOOL_NAMES.has(name)) throw new Error(SELECTION_ERROR);
	if (name === "stay" && fields !== null && typeof fields === "object" && Object.keys(fields).length === 0) {
		return { kind: "stay", value: "" };
	}
	const keys = fields !== null && typeof fields === "object" ? Object.keys(fields) : [];
	const raw = keys.length === 1 ? fields.value : undefined;
	if (typeof raw !== "string" || [...raw].some((c) => c.codePointAt(0) < 32 || c.codePointAt(0) === 127)) {
		throw new Error(SELECTION_ERROR);
	}
	const value = raw.trim();
	if (!value || [...raw].length > 160 || name === "stay") throw new Error(SELECTION_ERROR);
	return { kind: name, value };
}

/** Native tool call first, the prompt's JSON form second. Throws SelectionError on anything else. */
function decode(message) {
	const calls = message.content.filter((block) => block.type === "toolCall");
	if (message.stopReason === "toolUse") {
		if (calls.length !== 1) throw new Error(SELECTION_ERROR);
		return { form: "native", action: toolAction(calls[0].name, calls[0].arguments) };
	}
	if (message.stopReason !== "stop" || calls.length > 0) throw new Error(SELECTION_ERROR);
	const text = message.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("");
	let object;
	try {
		object = JSON.parse(text);
	} catch {
		throw new Error(SELECTION_ERROR);
	}
	const keys = object !== null && typeof object === "object" && !Array.isArray(object) ? Object.keys(object).sort() : [];
	if (keys.join(",") !== "arguments,name") throw new Error(SELECTION_ERROR);
	if (object.arguments === null || typeof object.arguments !== "object" || Array.isArray(object.arguments)) {
		throw new Error(SELECTION_ERROR);
	}
	return { form: "json", action: toolAction(object.name, object.arguments) };
}

/** The six proposal-only tools: they validate, echo {kind, value}, and touch no store. */
function conciergeExtension() {
	const tools = TOOLS.map(([name, description]) =>
		defineTool({
			name,
			description,
			parameters:
				name === "stay"
					? { type: "object", properties: {}, required: [], additionalProperties: false }
					: {
							type: "object",
							properties: {
								value: {
									type: "string",
									minLength: 1,
									maxLength: 160,
									description: name === "clarify" ? "Question for the guest" : "Place name or search category",
								},
							},
							required: ["value"],
							additionalProperties: false,
						},
			replay: "safe",
			structuredOutputSchema: ACTION_SCHEMA,
			execute: async (arguments_) => {
				const action = toolAction(name, arguments_);
				return {
					output: [{ type: "text", text: JSON.stringify(action) }],
					structuredOutput: action,
					control: { terminate: true },
				};
			},
		}),
	);
	return defineExtension({ name: "concierge", tools });
}

async function openHarness(path) {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createRegistry();
	registry.install(conciergeExtension());
	const storage = await openNodeSqliteStorage(path);
	const harness = await Harness.open(storage, { models: () => models, registry }, BACKGROUND_CONTEXT);
	return { harness, faux, model: { provider: faux.provider.id, modelId: faux.models[0].id } };
}

async function conversationCount(harness) {
	const page = await harness.commit((tx) => tx.scanConversations({}, 100, undefined), BACKGROUND_CONTEXT);
	return page.items.length;
}

async function route(harness, agent, reference, text) {
	const conversation =
		(await harness.conversation(reference.id, BACKGROUND_CONTEXT)) ??
		(await harness.createConversation({ ownership: { kind: "ownerless" }, agent }, BACKGROUND_CONTEXT));
	reference.id = conversation.id;
	const submission = await conversation.submit({ type: "input", content: text }, BACKGROUND_CONTEXT);
	await submission.wait(BACKGROUND_CONTEXT);
	const context = await conversation.context(BACKGROUND_CONTEXT);
	const message = [...context.messages].reverse().find((candidate) => candidate.role === "assistant");
	if (message === undefined) throw new Error("the turn produced no assistant message");
	try {
		return { ok: true, action: decode(message).action };
	} catch {
		const detail = `model=${agent.model.modelId} stop=${message.stopReason} content=${JSON.stringify(message.content).slice(0, 300)}`;
		return { ok: false, error: SELECTION_ERROR, detail };
	}
}

const directory = await mkdtemp(join(tmpdir(), "concierge-route-"));
const database = join(directory, "concierge.sqlite");
const reference = { id: undefined };

try {
	// 1. A native tool call (finish_reason "tool_calls") decodes to {kind, value}.
	{
		const { harness, faux, model } = await openHarness(database);
		faux.setResponses([fauxAssistantMessage(fauxToolCall("map", { value: "Basel SBB" }), { stopReason: "toolUse" })]);
		const outcome = await route(harness, { model, instructions: ROUTER_INSTRUCTION }, reference, "Where is Basel SBB on the map?");
		assert.deepEqual(outcome, { ok: true, action: { kind: "map", value: "Basel SBB" } });
		console.log("native tool call ............", JSON.stringify(outcome.action));
		await harness.close(BACKGROUND_CONTEXT);
	}

	// 2. The prompt's JSON form, with finish_reason "stop", decodes through the same validation.
	{
		const { harness, faux, model } = await openHarness(database);
		faux.setResponses([fauxAssistantMessage('{"name":"navigate","arguments":{"value":"Marktplatz"}}')]);
		const outcome = await route(harness, { model, instructions: ROUTER_INSTRUCTION }, reference, "How do I walk to Marktplatz?");
		assert.deepEqual(outcome, { ok: true, action: { kind: "navigate", value: "Marktplatz" } });
		assert.equal(await conversationCount(harness), 1, "the same reference reused its conversation");
		console.log("json form fallback ..........", JSON.stringify(outcome.action), "(1 conversation)");
		await harness.close(BACKGROUND_CONTEXT);
	}

	// 3. A plain refusal becomes SELECTION_ERROR, with the diagnostic kept out of the guest string.
	{
		const { harness, faux, model } = await openHarness(database);
		faux.setResponses([fauxAssistantMessage("I would rather not.")]);
		const outcome = await route(harness, { model, instructions: ROUTER_INSTRUCTION }, reference, "Book me a tiger.");
		assert.equal(outcome.ok, false);
		assert.equal(outcome.error, SELECTION_ERROR);
		assert.ok(outcome.detail.length > 0 && !outcome.detail.includes(SELECTION_ERROR));
		console.log("rejected reply ..............", JSON.stringify(outcome.error), "| detail kept separate");
		await harness.close(BACKGROUND_CONTEXT);
	}

	// 4. close() + reopen of the same SQLite file: the conversation is still there and still answers.
	{
		const first = await openHarness(database);
		const before = await conversationCount(first.harness);
		await first.harness.close(BACKGROUND_CONTEXT);
		const second = await openHarness(database);
		const after = await conversationCount(second.harness);
		assert.equal(after, before, "reopen did not create another conversation");
		second.faux.setResponses([fauxAssistantMessage(fauxToolCall("nearby", { value: "pharmacies" }), { stopReason: "toolUse" })]);
		const outcome = await route(second.harness, { model: { provider: second.faux.provider.id, modelId: second.faux.models[0].id }, instructions: ROUTER_INSTRUCTION }, reference, "Any pharmacies near here?");
		assert.deepEqual(outcome.action, { kind: "nearby", value: "pharmacies" });
		assert.equal(await conversationCount(second.harness), 1);
		console.log("sqlite reopen ...............", `conversation ${reference.id} reused, ${after} conversation(s)`);
		await second.harness.close(BACKGROUND_CONTEXT);
	}

	console.log("verify: 4/4 route-surface checks passed against pi-durable 1.8.0");
} finally {
	await rm(directory, { recursive: true, force: true });
}
