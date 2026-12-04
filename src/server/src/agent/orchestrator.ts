/**
 * The concierge, as a pi-durable Harness.
 *
 * This is the piece that makes the route/classify/answer path durable and inspectable: one
 * conversation per visit, the concierge tools registered as durable `pi.tool` tasks (a tool call
 * interrupted by a crash is not re-run unless it declares itself replay-safe), and the model's turn
 * committed before anything reaches the page.
 *
 * The tools are the ones `src/web-app/dev_server.py` used to ask for by hand:
 * map / navigate / nearby / ride / stay / clarify.
 *
 * TODO(port): the reference for the tool schemas and the router instruction is
 * `ROUTER_INSTRUCTION` and `TOOLS` in `src/web-app/dev_server.py` (and `WayfinderTools.swift` on
 * the iPad). Read them before inventing anything.
 */
import { Harness, createRegistry, type Extension } from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Storage } from "@earendil-works/pi-durable";

export type ConciergeAction = { kind: string; value: string };

export type Orchestrator = {
  /** `concierge.route`: one durable turn that chooses a tool and answers with its action. */
  route(text: string, options?: { model?: string; reference?: string }): Promise<ConciergeAction>;
  /** `concierge.classify`: the stay-intent label, on the same conversation. */
  classify(text: string, options?: { model?: string }): Promise<string>;
  /** `concierge.answer`: a streamed free-form reply, as SSE chunks. */
  answer(text: string, options: { model?: string; onChunk: (delta: string) => void }): Promise<void>;
  close(): Promise<void>;
};

export const openOrchestrator = async (storage: Storage, options: { models?: unknown } = {}): Promise<Orchestrator> => {
  const registry = createRegistry();
  const models = (options.models as ReturnType<typeof createModels> | undefined) ?? createModels();
  const harness = await Harness.open(storage, { models: () => models, registry }, BACKGROUND_CONTEXT);
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const _unused = harness;
  throw new Error("orchestration is not ported yet: build the concierge extension, then wire route/classify/answer");
};

/** Exported so the tool set can be tested without a Harness. */
export const conciergeExtension = (): Extension => {
  throw new Error("not implemented");
};
