/**
 * The bridge method table over this store: `POST /call {method, args}` → `{ok, result}` or
 * `{ok:false, error}`.
 *
 * This is `src/web-durable/server.mjs`'s call face plus the methods the page asks of the same
 * origin, with the reply object the native bridge uses (BRIDGE.md, "Transport"). Rejections carry
 * the store's guest-facing text verbatim; nothing is invented at this layer.
 */
import type { BookingInput } from "../agent/booking.ts";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Method } from "../bridge/contract.ts";
import { BridgeError, type DurableState } from "../durable/store.ts";
import { log } from "../log.ts";
import { SelectionError, type Orchestrator } from "../agent/orchestrator.ts";

/**
 * `requestId` is the exactly-once key of a `concierge.route` turn. The page sends one when it has
 * it (a retried turn must be the same turn); when it does not, one is minted here and echoed in the
 * reply, so the page can retry with it instead of starting a second turn.
 */
export const turnRequestId = (args: Record<string, unknown>): { id: string; minted: boolean } => {
  const given = args.requestId;
  if (typeof given === "string" && given.length > 0 && given.length <= 200) return { id: given, minted: false };
  return { id: `turn-${crypto.randomUUID()}`, minted: true };
};

/** The concierge names, answered by the Harness and not by the store. */
const CONCIERGE = new Set<string>(["concierge.route", "concierge.classify", "concierge.answer"]);

export type Reply =
  | { ok: true; result: unknown; requestId?: string; minted?: boolean }
  | { ok: false; error: string; detail?: string };

/** What a call is answered over: the durable store, and the Harness for the concierge names. */
export type CallTargets = { readonly store: DurableState; readonly orchestrator?: Orchestrator };

/** `src/web-durable/server.mjs`'s CORS: loopback origins only, because the page is served locally. */
export const allowedOrigin = (origin: string | undefined): string | null => {
  if (!origin) return null;
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin) ? origin : null;
};

/** True when a request carries an Origin this service refuses. */
export const refusedOrigin = (request: IncomingMessage): boolean => {
  const origin = request.headers.origin;
  return typeof origin === "string" && origin.length > 0 && allowedOrigin(origin) === null;
};

export const applyCors = (request: IncomingMessage, response: ServerResponse): void => {
  const origin = allowedOrigin(typeof request.headers.origin === "string" ? request.headers.origin : undefined);
  if (origin) response.setHeader("Access-Control-Allow-Origin", origin);
  response.setHeader("Vary", "Origin");
  response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  response.setHeader("Access-Control-Allow-Headers", "Content-Type");
  response.setHeader("Access-Control-Max-Age", "600");
};

/** `app.info`: the dev backend's shape, with this process as the backend and the store as durability. */
export const appInfo = (store: DurableState): Record<string, unknown> => ({
  backend: "server",
  localOnly: false,
  forcedOffline: false,
  version: "dev",
  openTablet: false,
  durable: store.status()
});

/**
 * The concierge names, one durable Harness turn each. `route` is the only one the page can replay:
 * its reply carries the requestId that was used, minted when the caller did not send one.
 */
const conciergeCall = async (orchestrator: Orchestrator, method: string, args: Record<string, unknown>): Promise<Reply> => {
  const text = typeof args.text === "string" ? args.text : "";
  const model = typeof args.model === "string" && args.model.length > 0 ? args.model : undefined;
  // The booking reference picks the durable router conversation, so a returning guest continues it.
  const reference = typeof args.reference === "string" && args.reference.trim().length > 0 ? args.reference : undefined;
  try {
    if (method === "concierge.route") {
      const { id, minted } = turnRequestId(args);
      const action = await orchestrator.route(text, {
        requestId: id,
        ...(model === undefined ? {} : { model }),
        ...(reference === undefined ? {} : { reference }),
      });
      return { ok: true, result: action, requestId: id, ...(minted ? { minted } : {}) };
    }
    if (method === "concierge.classify") {
      const { id } = turnRequestId(args);
      return { ok: true, result: { action: await orchestrator.classify(text, { requestId: id, ...(model === undefined ? {} : { model }) }) } };
    }
    let reply = "";
    const lang = typeof args.lang === "string" ? args.lang : undefined;
    await orchestrator.answer(text, {
      onChunk: (delta) => {
        reply += delta;
      },
      ...(model === undefined ? {} : { model }),
      ...(lang === undefined ? {} : { lang }),
      ...(args.booking && typeof args.booking === "object" ? { booking: args.booking as BookingInput } : {}),
    });
    return { ok: true, result: { text: reply } };
  } catch (error) {
    if (error instanceof SelectionError) return { ok: false, error: error.message, detail: error.detail };
    const message = error instanceof Error ? error.message : String(error);
    log(`${method}: failed (${message})`);
    return { ok: false, error: message };
  }
};

/** `Unknown method <name>.`, as BRIDGE.md spells it and the store answers it. */
export const dispatch = async (targets: CallTargets, method: unknown, args: unknown): Promise<Reply> => {
  const { store, orchestrator } = targets;
  if (typeof method !== "string" || method.length === 0) return { ok: false, error: "A method is required." };
  const params = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
  if (CONCIERGE.has(method)) {
    if (orchestrator === undefined) return { ok: false, error: `Unknown method ${method}.` };
    return await conciergeCall(orchestrator, method, params);
  }
  try {
    const result = method === "app.info" ? appInfo(store) : await store.call(method as Method, params);
    return { ok: true, result };
  } catch (error) {
    if (error instanceof BridgeError) return { ok: false, error: error.message };
    log("bridge failed", method, error instanceof Error ? error.message : String(error));
    return { ok: false, error: "The durable service failed to save this step." };
  }
};
