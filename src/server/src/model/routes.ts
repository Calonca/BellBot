/**
 * The HTTP routes of the demo server, and the bridge call face.
 *
 * `/api/dev/route`, `/api/dev/classify` and `/api/dev/answer` are **the concierge's Harness turns**
 * (`src/agent/orchestrator.ts`): this file only translates the wire into a call — a `requestId`, a
 * model id, and for `answer` a text stream written as the model produces it. Nothing here builds a
 * request body for the model and nothing here decodes a reply: the strict decode that
 * `test/routes.test.ts` and `test/agent.test.ts` describe lives in the orchestrator, where the
 * Harness hands it a normalized assistant message.
 *
 * `/api/dev/models` and `/api/dev/test` stay on the gateway: a catalog read and the operator's one
 * question are not conversations, and a Harness turn would give them durable state they do not want.
 * `/api/tts`, `/api/stt` pass through to the services named in config, so the page keeps one origin.
 * `/api/dev/call` and `/durable/*` answer the bridge table this process owns.
 */
import { bookingFor, type BookingInput } from "../agent/booking.ts";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Config } from "../config.ts";
import type { DurableState } from "../durable/store.ts";
import { log, trace } from "../log.ts";
import { applyCors, dispatch, refusedOrigin, turnRequestId, type CallTargets } from "../http/bridge.ts";
import { json, type Route } from "../http/server.ts";
import { webVersion, type WebRoots } from "../http/static.ts";
import { GatewayError, MODEL_ID, type Gateway, type RawReply } from "../model/gateway.ts";
import type { LocalLlm } from "./local-llm.ts";
import { SelectionError, type Orchestrator } from "../agent/orchestrator.ts";
import { HOTEL, MapsError, type Destination, type Maps, type TravelMode } from "../maps/google.ts";
import { TILE_ATTRIBUTION, loadTiles } from "../maps/tiles.ts";
import { deliver, hollowAnswer, runTurn, type RideOffer, type SegmentSignals, type TierEndpoints, type TurnEvent } from "../agent/tiers.ts";
import { validId, type TurnRecord } from "../durable/turns.ts";
import { STATE_KINDS, type StateKind } from "../agent/states.ts";
import { modelCheckinRef, type DirectoryEntry } from "../agent/checkin-ref.ts";
import { GuestError, guestCalls } from "../operator/guests.ts";

/** The guest-facing rejection, re-exported: it is the router's text wherever it is read. */
export { SELECTION_ERROR } from "../agent/orchestrator.ts";

const INVALID_RESPONSE = "Keera returned an invalid response.";
const ANSWER_FAILED = "Keera couldn’t answer right now.";
/** The turn's language code: Swiss German (gsw), and Swiss German misread as Dutch (nl), is German; "gsw" was cut to "gs". */
const turnLang = (v: unknown): string | undefined => {
  const l = typeof v === "string" ? v.toLowerCase().replace(/[^a-z]/g, "").slice(0, 3) : "";
  return l === "gsw" || l === "nl" ? "de" : l.slice(0, 2) || undefined;
};
/** Separates the spoken reply from its trailing suggestions JSON in the `/api/dev/answer` stream. */
export const ANSWER_SUGGESTIONS = "\u001e";
export const TEST_PROMPT = "In which Swiss city is Basel SBB station? Answer with the city name.";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export type RouteDeps = {
  readonly gateway: Gateway;
  readonly store: DurableState;
  readonly cfg: Config;
  readonly roots: WebRoots;
  /** The concierge. `route`/`classify`/`answer` are its Harness turns, not hand-built requests. */
  readonly orchestrator: Orchestrator;
  /** The local live model this server provisions and starts (external endpoint: state "external"). */
  readonly localLlm: LocalLlm;
  /** The maps behind the area tools and the map sheet: OpenStreetMap services, or Google with the server key. */
  readonly maps: Maps;
};

/** Proxy one request to an optional service, keeping its status, type and body. */
const proxy = async (
  request: IncomingMessage,
  response: ServerResponse,
  target: string,
  init: { body?: string | Buffer | Uint8Array; contentType?: string }
): Promise<void> => {
  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method: "POST",
      ...(init.body === undefined ? {} : { body: init.body as unknown as RequestInit["body"] }),
      ...(init.contentType === undefined ? {} : { headers: { "Content-Type": init.contentType } }),
      signal: AbortSignal.timeout(120_000)
    });
  } catch (error) {
    json(response, { ok: false, error: `The service at the configured URL is not reachable (${error instanceof Error ? error.message : String(error)}).` }, 503);
    return;
  }
  const payload = Buffer.from(await upstream.arrayBuffer());
  response.writeHead(upstream.status, {
    "Content-Type": upstream.headers.get("content-type") ?? "application/json",
    "Content-Length": String(payload.length),
    "Cache-Control": "no-store"
  });
  response.end(payload);
  void request;
};

/** The segment signals the page sends, bounded: numbers clamped, booleans only, nothing free-form. */
const segmentSignals = (segment: Record<string, unknown>): SegmentSignals => {
  const num = (value: unknown, max: number): number | undefined =>
    typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.min(max, Math.round(value))) : undefined;
  const bool = (value: unknown): boolean | undefined => (typeof value === "boolean" ? value : undefined);
  const loud = typeof segment.loud === "number" && Number.isFinite(segment.loud) ? Math.max(0, Math.min(1, segment.loud)) : undefined;
  const out: SegmentSignals = {};
  const speechMs = num(segment.speechMs, 60_000); if (speechMs !== undefined) out.speechMs = speechMs;
  const sinceBotMs = num(segment.sinceBotMs, 3_600_000); if (sinceBotMs !== undefined) out.sinceBotMs = sinceBotMs;
  const faces = num(segment.faces, 6); if (faces !== undefined) out.faces = faces;
  if (loud !== undefined) out.loud = Math.round(loud * 100) / 100;
  const duringReply = bool(segment.duringReply); if (duringReply !== undefined) out.duringReply = duringReply;
  // `frontal` is the same signal under the name the page used first; both are accepted.
  const facing = bool(segment.facing) ?? bool(segment.frontal); if (facing !== undefined) out.facing = facing;
  const near = bool(segment.near); if (near !== undefined) out.near = near;
  const known = bool(segment.known); if (known !== undefined) out.known = known;
  return out;
};

/** `_model`: a syntactically valid, non-local id, or a failure like dev_server.py's. */
const requireModel = (cfg: Config, value: unknown, fallback?: string): string => {
  const model = String(value || fallback || "");
  if (!MODEL_ID.test(model) || model.startsWith("local-")) throw new GatewayError("unknown model", "invalid");
  return model;
};

/* ------------------------------------------------------------------------------------- routes */

/** `/api/dev/call` and `/durable/*`: the bridge table this process owns, on its own origin. */
const call = (targets: CallTargets) => async (body: unknown, request: IncomingMessage, response: ServerResponse): Promise<void> => {
  if (request.url?.startsWith("/durable/") && refusedOrigin(request)) {
    json(response, { ok: false, error: "Origin not allowed." }, 403);
    return;
  }
  if (!isRecord(body) || typeof body.method !== "string") {
    json(response, { ok: false, error: "A method is required." }, 400);
    return;
  }
  applyCors(request, response);
  json(response, await dispatch(targets, body.method, body.args));
};

const durableStatus = (store: DurableState) => async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
  if (refusedOrigin(request)) {
    json(response, { available: false, error: "Origin not allowed." }, 403);
    return;
  }
  applyCors(request, response);
  json(response, store.status());
};

/**
 * The bridge face on its own. `orchestrator` is what makes `concierge.*` answerable: without it those
 * names are `Unknown method`, exactly as the durable service answered them before the cutover.
 */
export const bridgeRoutes = (store: DurableState, orchestrator?: Orchestrator): Route<unknown>[] => {
  const targets: CallTargets = { store, ...(orchestrator === undefined ? {} : { orchestrator }) };
  return [
    { method: "POST", path: "/api/dev/call", handle: call(targets) },
    { method: "POST", path: "/durable/call", handle: call(targets) },
    { method: "GET", path: "/durable/status", handle: (_body, request, response) => durableStatus(store)(request, response) }
  ];
};

export const modelRoutes = ({ gateway, store, cfg, roots, orchestrator, localLlm, maps }: RouteDeps): Route<unknown>[] => {
  /** `/api/dev/route`: one durable Harness turn per (reference, requestId). */
  const route = async (body: unknown, _request: IncomingMessage, response: ServerResponse): Promise<unknown> => {
    const request = isRecord(body) ? body : {};
    const text = String(request.text ?? "").trim();
    if (!text || text.length > 1200) return { ok: false, error: "Enter a request of up to 1,200 characters." };
    const named = request.model === undefined || request.model === null || request.model === "" ? cfg.routeModel : request.model;
    if (!MODEL_ID.test(String(named)) || String(named).startsWith("local-")) {
      return { ok: false, code: "invalid", error: "unknown model" };
    }
    const { id, minted } = turnRequestId(request);
    try {
      const action = await orchestrator.route(text, { requestId: id, model: String(named) });
      // The turn's requestId comes back so a page retry can reuse it instead of starting a second
      // turn. A header, not a body field: the page reads `{ ok, action }` and nothing else.
      response.setHeader("X-Bellbot-Request-Id", id);
      if (minted) response.setHeader("X-Bellbot-Request-Minted", "1");
      return { ok: true, action };
    } catch (error) {
      if (error instanceof SelectionError) return { ok: false, error: error.message, detail: error.detail };
      if (error instanceof GatewayError) return { ok: false, code: error.code, error: error.message };
      log(`route: ${error instanceof Error ? error.message : String(error)}`);
      return { ok: false, error: error instanceof Error ? error.message : ANSWER_FAILED };
    }
  };

  /** `/api/dev/classify`: one durable turn of the classify conversation; the labels are the Harness's. */
  const classify = async (body: unknown): Promise<unknown> => {
    const request = isRecord(body) ? body : {};
    const text = String(request.text ?? "");
    if (!text.trim() || text.length > 1200) return { ok: true, action: null };
    const named = request.model === undefined || request.model === null || request.model === "" ? undefined : request.model;
    if (named !== undefined && (!MODEL_ID.test(String(named)) || String(named).startsWith("local-"))) {
      return { ok: false, code: "invalid", error: "unknown model" };
    }
    const { id } = turnRequestId(request);
    try {
      const action = await orchestrator.classify(text, { requestId: id, ...(named === undefined ? {} : { model: String(named) }) });
      return { ok: true, action };
    } catch (error) {
      if (error instanceof GatewayError) return { ok: false, code: error.code, error: error.message };
      log(`classify: ${error instanceof Error ? error.message : String(error)}`);
      return { ok: false, error: error instanceof Error ? error.message : INVALID_RESPONSE };
    }
  };

  /**
   * Saves the hotel car the guest just confirmed: the durable store's propose+confirm, exactly what the
   * reservation sheet's own buttons do. A voice turn with no booking reference is the demo kiosk's one guest:
   * the car goes on the demo booking ML-2048, seeded deterministically once, so the confirmation BellBot
   * reads back is a booking that really exists.
   */
  const bookRide = async (offer: RideOffer, reference: string | undefined): Promise<{ ok: boolean; detail?: string }> => {
    const ref = (reference ?? "").trim() || "ML-2048";
    try {
      let seeded = true;
      try { await store.call("stay.snapshot", { reference: ref }); } catch { seeded = false; }
      if (!seeded) {
        const b = bookingFor({ reference: ref });
        await store.call("stay.snapshot", {
          reference: ref,
          stay: {
            guestName: b.guestName, hotelName: "Maison du Rhin", roomName: b.roomType, confirmationCode: ref,
            checkIn: b.checkIn, checkOut: b.checkOut, nightlyRateCHF: b.nightlyRateCHF,
          },
        });
      }
      const destination = offer.destination === "airport" ? "EuroAirport Basel" : offer.destination === "station" ? "Basel SBB" : offer.destination;
      // The same car with the same pickup is already booked (the store refuses an identical change): that is the
      // booking the guest is confirming, so the read-back is honest without a second proposal.
      const snap = await store.call("stay.snapshot", { reference: ref }) as { car?: { pickup?: string; destination?: string } | null };
      const car = snap?.car;
      if (car && car.destination === destination && typeof car.pickup === "string" && Date.parse(car.pickup) === Date.parse(offer.pickup)) {
        return { ok: true, detail: "already booked" };
      }
      const proposal = await store.call("stay.propose", { reference: ref, kind: "car", pickup: offer.pickup, destination }) as { id?: unknown };
      if (!proposal || typeof proposal.id !== "string") return { ok: false };
      await store.call("stay.confirm", { reference: ref, id: proposal.id });
      log(`ride: booked for ${ref}: ${destination} pickup ${offer.pickup}`);
      return { ok: true };
    } catch (error) {
      log("ride: booking failed:", error instanceof Error ? error.message : String(error));
      return { ok: false };
    }
  };

  /** The tiers' endpoints, read per request: a key saved in Operator setup moves them at once. */
  const tierEndpoints = (): TierEndpoints => ({
    live: { baseUrl: cfg.modelBaseUrl, apiKey: cfg.modelApiKey, model: cfg.answerModel },
    decision: { baseUrl: cfg.modelBaseUrl, apiKey: cfg.modelApiKey, model: cfg.decisionModel },
    jobs: orchestrator.jobs,
    bookRide,
  });

  /** The demo guest directory (operator/guests.ts): Add guest, Operator setup and the enroll page call it; check-in reads it. */
  const guestApi = guestCalls(store);
  const guestsGet = async (): Promise<unknown> => ({ ok: true, ...(await guestApi["operator.demoGuests"]!({}) as object) });
  const guestsChange = async (body: unknown): Promise<unknown> => {
    const request = isRecord(body) ? body : {};
    const method = String(request.method ?? "");
    const handle = guestApi[method];
    if (!handle) return { ok: false, error: "unknown method" };
    try {
      const result = await handle(isRecord(request.args) ? request.args : {}) as { walkins?: unknown[] };
      trace("guests.change", { method, count: result.walkins?.length ?? 0 });
      return { ok: true, ...result };
    } catch (error) {
      if (!(error instanceof GuestError)) log(`guests: ${error instanceof Error ? error.message : String(error)}`);
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  };
  /**
   * `/api/dev/checkin/reference`: check-in step 1, labelled by the decision model with the directory as state.
   * A closed result ({kind: code|name|spelled|side|unclear, value}); the page looks it up deterministically.
   */
  const checkinReference = async (body: unknown): Promise<unknown> => {
    const request = isRecord(body) ? body : {};
    const text = String(request.text ?? "").trim().slice(0, 600);
    const dir: DirectoryEntry[] = (Array.isArray(request.bookings) ? request.bookings : []).filter(isRecord)
      .map((b) => ({ reference: String(b.reference ?? "").slice(0, 16), guestName: String(b.guestName ?? "").slice(0, 81) }))
      .filter((b) => b.reference).slice(0, 60);
    if (!text) return { ok: true, kind: "side", value: "", by: "empty" };
    const started = Date.now();
    try {
      const ep = tierEndpoints().decision;
      const r = await modelCheckinRef(ep, text, dir, AbortSignal.timeout(6000));
      trace("checkin.reference", { kind: r.kind, ms: Date.now() - started, model: ep.model });
      return { ok: true, ...r, by: "model", ms: Date.now() - started };
    } catch (error) {
      log(`checkin reference: ${error instanceof Error ? error.message : String(error)}`);
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  };

  /**
   * `/api/dev/answer`: one guest turn through the live tiers (agent/tiers.ts), as NDJSON, one event per
   * line, flushed as it happens: Tier 1's deltas (`d`), Tier 2's decision, and when the turn delegates,
   * the durable job's progress, a hold line after 8 s, and its answer spoken by Tier 1 (`r`). The page
   * may close the stream at any time (the guest spoke again): the live reply stops, the job does not.
   */
  let turnSeq = 0;
  // A turn in flight, by its page-minted id: every line it streamed so far, and who is reading it. A retry of the
  // same id attaches here (or, once it finished, is replayed from the durable record): no second model run, no
  // second job. The run stops only when its last reader leaves (the guest spoke again).
  type LiveTurn = { lines: string[]; readers: Set<ServerResponse>; done: boolean; abort: () => void };
  // Keyed by conversation and turn: a turn id sent from another conversation never attaches to this one's stream.
  const liveTurns = new Map<string, LiveTurn>();
  const liveKey = (conversation: string, turnId: string): string => `${conversation}\u0000${turnId}`;
  // Which conversation a job belongs to: set when a turn starts it, else read from the durable turn that linked it.
  // A job is read, steered, delivered and shown only to its own conversation; several guests share one server.
  const jobOwners = new Map<string, string>();
  const ownerOf = async (jobId: string): Promise<string | undefined> => {
    const known = jobOwners.get(jobId);
    if (known !== undefined) return known;
    const owner = await store.turns.conversationOfJob(jobId).catch(() => undefined);
    if (owner) jobOwners.set(jobId, owner);
    return owner;
  };
  const ownedBy = async (jobId: string, conversation: unknown): Promise<boolean> => {
    const owner = await ownerOf(jobId);
    return owner === undefined || owner === conversation;
  };
  const send = (live: LiveTurn, line: string): void => {
    live.lines.push(line);
    for (const r of live.readers) if (!r.writableEnded) r.write(line);
  };
  const finish = (live: LiveTurn): void => {
    live.done = true;
    for (const r of live.readers) if (!r.writableEnded) r.end();
    live.readers.clear();
  };
  const ndjsonHead = (response: ServerResponse, turnId: string, replayed: boolean): void => {
    response.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", Connection: "close",
      "X-Bellbot-Turn-Id": turnId, ...(replayed ? { "X-Bellbot-Turn-Replayed": "1" } : {}) });
    response.flushHeaders();
  };
  const attach = (live: LiveTurn, response: ServerResponse): void => {
    for (const line of live.lines) response.write(line);
    if (live.done) { response.end(); return; }
    live.readers.add(response);
    response.on("close", () => {
      live.readers.delete(response);
      if (!live.done && live.readers.size === 0) live.abort();
    });
  };
  /** A finished turn asked for again: what it said and did, from the durable record. Nothing runs. */
  const replayLines = async (record: TurnRecord): Promise<string[]> => {
    const out: unknown[] = [{ t: "models", decision: cfg.decisionModel, live: cfg.answerModel, big: cfg.bigModel, replayed: true, turnId: record.turnId, state: record.state }];
    if (record.state === "dropped") out.push({ t: "backchannel" });
    else {
      if (record.decision) out.push({ t: "decision", decision: record.decision, value: "", by: record.by || "replay", ms: 0, beforeFirstToken: false });
      for (const job of record.jobs) {
        const view = await orchestrator.jobs.get(job.id);
        out.push({ t: "job", id: job.id, action: job.action, status: view?.status ?? "running", ms: 0 });
      }
      if (record.ignored) out.push({ t: "ignored", reason: record.ignored, ms: 0 });
      else if (record.reply) out.push({ t: "d", text: record.reply });
      out.push({ t: "live-done", ms: 0 });
    }
    return out.map((e) => JSON.stringify(e) + "\n");
  };
  // The guest's words still waiting for a reply they heard. A segment that cuts the previous reply before any of
  // it played (barge-in from preparingSpeech) continues the same utterance: it is sent joined to the words before
  // it, and the cancelled reply leaves the history. One sentence split by pauses used to become five turns.
  type Utterance = { parts: string[]; at: number; liveDone: boolean; ignored: boolean; turnId: string; jobs: string[] };
  // One per conversation: two guests talking at once must never join each other's words.
  const openUtterances = new Map<string, Utterance>();
  // The hotel car BellBot reviewed aloud and is waiting for the guest's yes on, one per conversation:
  // set by the turn's ride review event, consumed by the yes (or forgotten after ten minutes).
  const pendingRides = new Map<string, { offer: RideOffer; at: number }>();
  const RESUME_WINDOW_MS = 12_000;
  const norm = (s: string): string => s.toLowerCase().replace(/\s+/g, " ").trim();
  const answer = async (body: unknown, request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (!isRecord(body)) {
      json(response, { ok: false, error: "invalid request" }, 400);
      return;
    }
    const said = String(body.text ?? "").trim().slice(0, 1200);
    let text = said;
    if (!text) {
      json(response, { ok: false, error: "Enter a request." }, 400);
      return;
    }
    const lang = turnLang(body.lang);
    // Plain-text callers (the iPad's HotelServer, which reads the body as one string) keep the
    // one-shot answer with main's area tools. The browser page asks for the tiers.
    const booking = isRecord(body.booking) ? body.booking as BookingInput : undefined;
    if (body.tiers !== true) {
      // The plain path is recorded too: under the caller's turnId and conversation when it sends them (the same id is
      // replayed, not run again), else under a fresh id in the "ipad" conversation. A caller without them still works.
      return legacyAnswer(text, lang, response, booking, {
        turnId: validId(body.turnId) ? body.turnId : `srv-${crypto.randomUUID()}`,
        conversation: validId(body.conversation) ? body.conversation : "ipad",
        reference: typeof body.reference === "string" ? body.reference.slice(0, 40) : booking?.reference ? String(booking.reference).slice(0, 40) : "",
      });
    }
    // The turn's identity is the page's, kept across a retry or a resume (a caller without one still gets a durable
    // turn). The same id is the same turn: attached while it runs, replayed from the store once it finished.
    const turnId = validId(body.turnId) ? body.turnId : `srv-${crypto.randomUUID()}`;
    const conversation = validId(body.conversation) ? body.conversation : "kiosk";
    const running = liveTurns.get(liveKey(conversation, turnId));
    if (running) {
      trace("turn.retry", { turn: turnId, attached: true, done: running.done });
      ndjsonHead(response, turnId, true);
      attach(running, response);
      return;
    }
    const live: LiveTurn = { lines: [], readers: new Set([response]), done: false, abort: () => {} };
    liveTurns.set(liveKey(conversation, turnId), live);
    let fullHistory = (Array.isArray(body.history) ? body.history : []).filter(isRecord).map((h) => ({
      role: h.guest ? "user" as const : "assistant" as const, content: String(h.text ?? "").slice(0, 600),
    })).filter((h) => h.content);
    const known = (Array.isArray(body.known) ? body.known : []).map((k) => String(k).slice(0, 600)).slice(-3);
    // Only this conversation's jobs: another guest's job is never read, steered or resumed from here.
    const askedJob = typeof body.job === "string" && body.job ? body.job.slice(0, 80) : undefined;
    const job = askedJob !== undefined && await ownedBy(askedJob, conversation) ? askedJob : undefined;
    const jobs: string[] = [];
    for (const j of (Array.isArray(body.jobs) ? body.jobs : []).filter((j): j is string => typeof j === "string" && j !== "").map((j) => j.slice(0, 80)).slice(-4)) {
      if (await ownedBy(j, conversation)) jobs.push(j);
    }
    const reference = typeof body.reference === "string" && body.reference ? body.reference.slice(0, 40) : undefined;
    const duringReply = body.duringReply === true;
    // The kiosk's cheap signals for this segment (face count, facing, proximity, time since BellBot spoke,
    // loudness): bounded here, never trusted for anything but the triage preamble and the rule gate.
    const segment = isRecord(body.segment) ? segmentSignals(body.segment) : undefined;
    const pageDelivers = body.pageDelivers === true;
    const cut = isRecord(body.interrupted) ? body.interrupted : undefined;
    const cutReply = cut ? { spoken: String(cut.spoken ?? "").slice(0, 1200), unsaid: String(cut.unsaid ?? "").slice(0, 1200) } : undefined;
    // The previous reply's cut belongs to that turn, durably (the page also reports it the moment it happens).
    if (cutReply && validId(body.interruptedTurnId) && (await store.turns.get(body.interruptedTurnId).catch(() => undefined))?.conversation === conversation) {
      const cutTurn = body.interruptedTurnId;
      void store.turns.truncate(cutTurn, cutReply).catch((error) => log(`turns: ${cutTurn} truncate:`, error instanceof Error ? error.message : String(error)));
    }
    // Nothing of the last reply was heard (or its stream was closed before the live reply finished and no audio was
    // reported): this segment continues the guest's previous words.
    const prev = openUtterances.get(conversation);
    const continues = prev !== undefined && !prev.ignored && Date.now() - prev.at < RESUME_WINDOW_MS &&
      (cutReply ? cutReply.spoken.trim() === "" : !prev.liveDone);
    // Capped at the immediately previous unanswered words: a chain of cut replies must not re-join the same earlier
    // text again and again ("Which is like America. … Which is like America. …").
    const parts = continues ? [prev.parts[prev.parts.length - 1] as string, said] : [said];
    if (continues) text = parts.join(" ").slice(-1200);
    // The exchange opens durably before anything runs: the joined words, and the earlier turn it supersedes. An id the
    // store already has is a retry: its record is replayed and nothing runs again.
    let opened: Awaited<ReturnType<typeof store.turns.open>> | undefined;
    try {
      opened = await store.turns.open(turnId, conversation, { text, said, joins: continues && prev.turnId ? [prev.turnId] : [], ...(reference ? { reference } : {}), ...(lang ? { lang } : {}) });
    } catch (error) {
      log(`turns: ${turnId} open:`, error instanceof Error ? error.message : String(error));
    }
    if (opened && !opened.created && opened.record.conversation !== conversation) {
      // A turn id another conversation owns: nothing of it is replayed here.
      trace("turn.refused", { turn: turnId, conversation, owner: opened.record.conversation });
      liveTurns.delete(liveKey(conversation, turnId));
      json(response, { ok: false, error: "That turn belongs to another conversation." }, 409);
      return;
    }
    if (opened && !opened.created) {
      trace("turn.retry", { turn: turnId, state: opened.record.state, replayed: true });
      ndjsonHead(response, turnId, true);
      for (const line of await replayLines(opened.record)) send(live, line);
      finish(live);
      liveTurns.delete(liveKey(conversation, turnId));
      return;
    }
    if (continues) {
      // The earlier fragments and the replies nobody heard leave the history: the joined text replaces them.
      const left = prev.parts.map(norm);
      let i = fullHistory.length;
      while (i > 0 && left.length > 0) {
        const h = fullHistory[i - 1] as { role: "user" | "assistant"; content: string };
        const at = h.role === "user" ? left.lastIndexOf(norm(h.content)) : -1;
        if (h.role === "assistant") i -= 1;
        else if (at >= 0) { left.splice(at, 1); i -= 1; }
        else break;
      }
      fullHistory = fullHistory.slice(0, i);
    }
    const history = fullHistory.slice(-4);
    const interrupted = continues ? undefined : cutReply;
    const mine: Utterance = { parts, at: Date.now(), liveDone: false, ignored: false, turnId, jobs: [] };
    openUtterances.set(conversation, mine);
    const ctrl = new AbortController();
    live.abort = () => ctrl.abort();
    response.on("close", () => {
      live.readers.delete(response);
      if (!live.done && live.readers.size === 0) ctrl.abort();
    });
    // Headers go out now: the page's first byte must not wait for the model.
    ndjsonHead(response, turnId, false);
    // Server trace, one journal line per tier event: the decision, each job step, the update reads.
    // Token deltas are not traced one by one; the turn's live and spoken text close it.
    const seq = ++turnSeq;
    let liveText = "", spokenText = "", spokenJob = "", liveDone = false, liveAborted = false, decided = false, backchannel = false;
    // The durable record, written in order and never in the guest's way: the decision, the reply per clause (never per
    // token), the jobs, and the commit once the live reply is done and the decision is known.
    let writes: Promise<void> = Promise.resolve();
    const write = (step: () => Promise<unknown>): void => {
      writes = writes.then(step).then(() => {}, (error) => log(`turns: ${turnId}:`, error instanceof Error ? error.message : String(error)));
    };
    const commitWhenDone = (): void => {
      if (liveDone && decided) write(() => store.turns.commit(turnId, { reply: liveText, aborted: liveAborted }));
    };
    trace("turn.start", { turn: turnId, seq, conversation, text, ...(lang ? { lang } : {}), ...(job ? { job } : {}), ...(jobs.length ? { jobs } : {}), duringReply: body.duringReply === true, interrupted: cutReply !== undefined, ...(continues ? { joined: parts.length, said, joins: prev.turnId } : {}), ...(segment ? { segment } : {}) });
    // `joined`/`interrupted` ride the first event so the page's flow view can label the guest's turn.
    const emit = (event: TurnEvent & { joined?: number; interrupted?: boolean; turnId?: string }): void => {
      if (event.t === "d") {
        liveText += event.text;
        if (/[,.!?;:]/.test(event.text)) { const reply = liveText; write(() => store.turns.note(turnId, { reply })); }
      } else if (event.t === "r") { spokenText += event.text; spokenJob = event.id; }
      else if (event.t !== "dbg") trace(event.t === "decision" ? "tier2.decision" : event.t === "job" ? `tier3.${event.action}` : event.t === "route" ? "tier2.route" : `turn.${event.t}`, { turn: turnId, ...event });
      if (event.t === "backchannel") backchannel = true;
      if (event.t === "decision") {
        const { decision, by } = event;
        decided = true;
        write(() => store.turns.note(turnId, { decision, by, ...(decision === "side" || decision === "noise" ? { ignored: decision } : {}) }));
        commitWhenDone();
      }
      if (event.t === "ignored") { const reason = event.reason; write(() => store.turns.note(turnId, { ignored: reason })); }
      if (event.t === "ride") {
        if (event.action === "review") pendingRides.set(conversation, { offer: { destination: event.destination, pickup: event.pickup, fareCHF: event.fareCHF }, at: Date.now() });
        else pendingRides.delete(conversation);
      }
      if (event.t === "job") jobOwners.set(event.id, conversation);
      // Older jobs are replaced, never answered over the new state: a joined turn that starts its own job replaces the job
      // the turn it joins started (one question, one answer), and a check-in stops every job the guest still had running.
      const stop = (ids: readonly string[], skip?: string): void => {
        for (const old of new Set(ids)) {
          if (old === skip) continue;
          void orchestrator.jobs.cancel(old).catch(() => false);
          emit({ t: "job", id: old, action: "cancelled", status: "cancelled", ms: 0 });
        }
      };
      if (event.t === "job" && event.action === "started") {
        mine.jobs.push(event.id);
        if (continues && prev) stop(prev.jobs.splice(0), event.id);
      }
      if (event.t === "checkin") stop([...(job ? [job] : []), ...jobs]);
      if (event.t === "job" && event.action !== "read") { const j = { id: event.id, action: event.action }; write(() => store.turns.note(turnId, { job: j })); }
      // A map or route opened on the page is part of what the guest saw: recorded on this turn.
      if (event.t === "show") { const s = { kind: event.kind, value: event.value, places: event.places.map((p) => p.name) }; write(() => store.turns.shown(turnId, conversation, s)); }
      if (event.t === "live-done") {
        mine.liveDone = true; liveDone = true; liveAborted = ctrl.signal.aborted;
        trace("tier1.live", { turn: turnId, text: liveText });
        commitWhenDone();
      }
      if ((event.t === "decision" && (event.decision === "side" || event.decision === "noise")) || event.t === "ignored" || event.t === "backchannel") mine.ignored = true;
      send(live, JSON.stringify(event) + "\n");
    };
    try {
      // The three models behind the tiers, before anything waits on them: the flow names each step.
      emit({ t: "models", decision: cfg.decisionModel, live: cfg.answerModel, big: cfg.bigModel, turnId,
        ...(continues ? { joined: parts.length } : {}), ...(cutReply ? { interrupted: true } : {}) });
      // The walk inside the hotel the page offered (its floor plan is open on "Take me there"): the page knows it, not the server.
      const offer = isRecord(body.indoor) ? body.indoor : undefined;
      const indoor = offer && typeof offer.place === "string" && /^[a-z0-9_-]{1,40}$/i.test(offer.place)
        ? { place: offer.place, name: typeof offer.name === "string" && offer.name.trim() ? offer.name.trim().slice(0, 60) : offer.place } : undefined;
      // What the page's screen shows (states.ts): this turn's decision keeps, replaces, holds or closes it.
      const seen = isRecord(body.screen) ? body.screen : undefined;
      const screen = seen && typeof seen.kind === "string" && (STATE_KINDS as string[]).includes(seen.kind)
        ? { kind: seen.kind as StateKind, value: typeof seen.value === "string" ? seen.value.trim().slice(0, 60) : "", waiting: seen.waiting === true } : undefined;
      const rideEntry = pendingRides.get(conversation);
      const pendingRide = rideEntry !== undefined && Date.now() - rideEntry.at < 10 * 60_000 ? rideEntry.offer : undefined;
      const timings = await runTurn(tierEndpoints(), {
        text, history, known, signal: ctrl.signal, duringReply, pageDelivers,
        ...(pendingRide ? { ride: pendingRide } : {}),
        ...(indoor ? { indoor } : {}),
        ...(screen ? { screen } : {}),
        ...(interrupted ? { interrupted } : {}),
        ...(segment ? { segment } : {}),
        ...(body.keyState === "none" || body.keyState === "printing" || body.keyState === "ready" ? { keyState: body.keyState } : {}),
        ...(lang ? { lang } : {}), ...(lang && turnLang(body.langFrom) ? { langFrom: turnLang(body.langFrom), ...(body.langSure === false ? { langSure: false } : {}) } : {}), ...(continues ? { said } : {}),
        ...(typeof body.heardAlt === "string" && body.heardAlt.trim() ? { heardAlt: body.heardAlt.trim().slice(0, 200) } : {}),
        ...(job ? { job } : {}), ...(jobs.length ? { jobs } : {}), ...(reference ? { reference } : {}), ...(booking ? { booking } : {}),
      }, emit);
      trace("turn.done", { turn: turnId, ...timings, ...(spokenText ? { spoken: spokenText } : {}) });
      log(`answer: decision=${timings.decision?.decision}/${timings.decision?.by}@${timings.decision?.ms}${timings.ignored ? ` ignored=${timings.ignored}` : ""} first=${timings.firstTokenMs} clause=${timings.firstClauseMs}` +
        ` live=${timings.liveDoneMs}${timings.jobReadMs !== undefined ? ` jobRead=${timings.jobReadMs}` : ""}${timings.jobDoneMs !== undefined ? ` job=${timings.jobStatus}@${timings.jobDoneMs} spoken=${timings.deliverDoneMs}` : ""}`);
    } catch (error) {
      log("answer:", error instanceof Error ? error.message : String(error));
    }
    // A turn that ended without its commit (a backchannel, a failure, a stream closed early) is closed here; a
    // committed one is left as it is. A job answer the stream spoke itself is recorded as delivered.
    write(() => store.turns.commit(turnId, { reply: liveText, aborted: liveAborted || !liveDone, drop: backchannel }));
    if (spokenText && spokenJob) { const text = spokenText, id = spokenJob; write(() => store.turns.answer(id, { status: "done", text, conversation })); }
    await writes;
    finish(live);
    liveTurns.delete(liveKey(conversation, turnId));
    for (const [c, u] of openUtterances) if (u.liveDone && Date.now() - u.at > RESUME_WINDOW_MS) openUtterances.delete(c);
  };

  /** The one-shot plain-text answer (orchestrator.answer), as main had it, for callers that read plain text. */
  const legacyRuns = new Map<string, Promise<void>>();
  const legacyAnswer = async (text: string, lang: string | undefined, response: ServerResponse, booking: BookingInput | undefined,
    turn: { turnId: string; conversation: string; reference: string }): Promise<void> => {
    const { turnId, conversation } = turn;
    // The same turnId again: wait for a run in flight, then answer from the record. Nothing runs twice.
    const inFlight = legacyRuns.get(turnId);
    if (inFlight) await inFlight.catch(() => {});
    let opened: Awaited<ReturnType<typeof store.turns.open>> | undefined;
    try {
      opened = await store.turns.open(turnId, conversation, { text, said: text, ...(turn.reference && validId(turn.reference) ? { reference: turn.reference } : {}) });
    } catch (error) {
      log(`turns: ${turnId} open (plain):`, error instanceof Error ? error.message : String(error));
    }
    if (opened && !opened.created) {
      trace("turn.retry", { turn: turnId, state: opened.record.state, replayed: true, plain: true });
      const reply = Buffer.from(opened.record.reply);
      response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", Connection: "close",
        "Content-Length": String(reply.length), "X-Bellbot-Turn-Id": turnId, "X-Bellbot-Conversation": conversation, "X-Bellbot-Turn-Replayed": "1" });
      response.end(reply);
      return;
    }
    let settle: () => void = () => {};
    legacyRuns.set(turnId, new Promise<void>((resolve) => { settle = resolve; }));
    trace("turn.start", { turn: turnId, conversation, text, plain: true, ...(lang ? { lang } : {}) });
    let streaming = false, reply = "", closed = false;
    response.on("close", () => { if (!response.writableFinished) closed = true; });
    const startStream = (): void => {
      if (streaming) return;
      streaming = true;
      response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", Connection: "close",
        "X-Bellbot-Turn-Id": turnId, "X-Bellbot-Conversation": conversation });
    };
    // The exchange is committed once, with the whole reply (the suggestions after the separator are not part of it).
    const record = async (failed: boolean): Promise<void> => {
      try {
        await store.turns.note(turnId, { decision: "plain", by: "legacy" });
        await store.turns.commit(turnId, { reply, aborted: failed || closed });
        trace("turn.done", { turn: turnId, plain: true, reply: reply.slice(0, 400), aborted: failed || closed });
        // The orchestrator's answer conversation keeps the words only until here: the turn is in the turn journal now.
        void store.turns.compact();
      } catch (error) {
        log(`turns: ${turnId} commit (plain):`, error instanceof Error ? error.message : String(error));
      }
      settle();
      legacyRuns.delete(turnId);
    };
    try {
      await orchestrator.answer(text, {
        lang,
        ...(booking ? { booking } : {}),
        onChunk: (delta) => {
          startStream();
          reply += delta;
          response.write(delta);
        },
        // After the reply, one ASCII record separator and the suggestions as JSON. The page cuts the
        // stream at the separator, so this part is never shown or read aloud (js/app.js, splitAnswer).
        onSuggestions: (suggestions) => {
          startStream();
          response.write(ANSWER_SUGGESTIONS + JSON.stringify(suggestions));
        },
      });
    } catch (error) {
      if (!streaming) {
        await record(true);
        json(response, { ok: false, error: error instanceof Error ? error.message : ANSWER_FAILED }, 502);
        return;
      }
      log("answer stream:", error instanceof Error ? error.message : String(error));
    }
    await record(false);
    startStream();
    response.end();
  };

  /** `/api/dev/job?id=`: a pending job's state, for a page whose turn stream closed before it finished. */
  const jobState = async (_body: unknown, request: IncomingMessage): Promise<unknown> => {
    const params = new URL(request.url ?? "/", "http://localhost").searchParams;
    const id = (params.get("id") ?? "").slice(0, 80);
    if (id && !(await ownedBy(id, params.get("conversation") ?? ""))) return { ok: false, error: "unknown job" };
    const view = id ? await orchestrator.jobs.get(id) : undefined;
    if (!view) return { ok: false, error: "unknown job" };
    // A job that found nothing concrete reads as cancelled: the page drops it instead of speaking filler.
    if (view.status === "done" && hollowAnswer(view.answer)) return { ok: true, job: { id: view.id, status: "cancelled", progress: view.progress.map((p) => p.text), answer: "" } };
    return { ok: true, job: { id: view.id, status: view.status, progress: view.progress.map((p) => p.text), answer: view.status === "done" ? view.answer : "" } };
  };

  /** `/api/dev/deliver`: a finished job spoken by Tier 1 as the next turn (NDJSON `r` events). */
  const deliverJob = async (body: unknown, _request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const request = isRecord(body) ? body : {};
    const owned = typeof request.id === "string" && await ownedBy(request.id.slice(0, 80), request.conversation ?? "");
    const view = owned && typeof request.id === "string" ? await orchestrator.jobs.get(request.id.slice(0, 80)) : undefined;
    if (!view || view.status !== "done") {
      json(response, { ok: false, error: "no finished job" }, 404);
      return;
    }
    if (hollowAnswer(view.answer)) {
      trace("job.dropped", { id: view.id, reason: "hollow", answer: view.answer });
      response.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", Connection: "close" });
      response.end();
      return;
    }
    const ctrl = new AbortController();
    response.on("close", () => { if (!response.writableFinished) ctrl.abort(); });
    response.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", Connection: "close" });
    response.flushHeaders();
    const lang = turnLang(request.lang);
    const t0 = performance.now();
    const shows: { kind: string; value: string; places: string[] }[] = [];
    const spoken = await deliver(tierEndpoints(), view, lang, ctrl.signal, (event) => {
      if (event.t === "show") shows.push({ kind: event.kind, value: event.value, places: event.places.map((p) => p.name) });
      if (!response.writableEnded) response.write(JSON.stringify(event) + "\n");
    }, false, request.moved === true);
    for (const s of shows) await store.turns.shown("", validId(request.conversation) ? request.conversation : "", { ...s, jobId: view.id }).catch(() => {});
    trace("job.delivered", { id: view.id, moved: request.moved === true, firstTokenMs: spoken.firstTokenMs, ms: Math.round(performance.now() - t0), text: spoken.text });
    // The answer as the guest got it, in the conversation next to the turn that asked.
    if (spoken.text.trim()) {
      await store.turns.answer(view.id, { status: view.status, text: spoken.text, ...(validId(request.conversation) ? { conversation: request.conversation } : {}) })
        .catch((error) => log(`turns: ${view.id} answer:`, error instanceof Error ? error.message : String(error)));
    }
    response.end();
  };

  /** `/api/dev/turn/truncated`: a barge-in cut this turn's reply. The full text stays; what was heard and what was not is added. */
  const truncated = async (body: unknown): Promise<unknown> => {
    const request = isRecord(body) ? body : {};
    // A job's spoken answer cut by the guest: the same spoken/unsaid record as a live reply, once per cut.
    if (validId(request.jobId)) {
      if (!(await ownedBy(request.jobId, request.conversation ?? ""))) return { ok: false, error: "unknown job" };
      const n = typeof request.n === "number" && Number.isFinite(request.n) ? Math.max(0, Math.min(9, Math.round(request.n))) : 0;
      const recorded = await store.turns.answerTruncated(request.jobId, { spoken: String(request.spoken ?? ""), unsaid: String(request.unsaid ?? ""), n,
        ...(validId(request.conversation) ? { conversation: request.conversation } : {}) });
      trace("answer.truncated", { job: request.jobId, n, recorded, spoken: String(request.spoken ?? "").slice(0, 200), unsaid: String(request.unsaid ?? "").slice(0, 200) });
      return { ok: true, recorded };
    }
    if (!validId(request.turnId)) return { ok: false, error: "A turnId is required." };
    if (validId(request.conversation) && (await store.turns.get(request.turnId).catch(() => undefined))?.conversation !== request.conversation) return { ok: false, error: "unknown turn" };
    const recorded = await store.turns.truncate(request.turnId, { spoken: String(request.spoken ?? ""), unsaid: String(request.unsaid ?? "") });
    trace("turn.truncated", { turn: request.turnId, recorded, spoken: String(request.spoken ?? "").slice(0, 200), unsaid: String(request.unsaid ?? "").slice(0, 200) });
    return { ok: true, recorded };
  };

  /**
   * `/api/dev/transcript?conversation=`: the conversation as the store holds it, for a page that reloaded: every
   * exchange (joined, superseded ones left out, cuts and jobs attached), the job answers as delivered, and each job's
   * live state so status, follow-up and resume keep working. Same origin only; the id is the page's own.
   */
  const transcript = async (_body: unknown, request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (refusedOrigin(request)) { json(response, { ok: false, error: "Origin not allowed." }, 403); return; }
    const conversation = new URL(request.url ?? "/", "http://localhost").searchParams.get("conversation") ?? "";
    if (!validId(conversation)) { json(response, { ok: false, error: "A conversation id is required." }, 400); return; }
    const folded = await store.turns.transcript(conversation);
    const ids = new Set<string>();
    for (const item of folded.items) {
      if (item.kind === "answer") ids.add(item.jobId);
      else for (const j of item.turn.jobs) ids.add(j.id);
    }
    for (const turn of folded.open) for (const j of turn.jobs) ids.add(j.id);
    const jobs = [];
    for (const id of ids) {
      const view = await orchestrator.jobs.get(id);
      if (!view) continue;
      const hollow = view.status === "done" && hollowAnswer(view.answer);
      jobs.push({
        id, status: hollow ? "cancelled" : view.status, question: view.question.slice(-400), progress: view.progress.map((p) => p.text),
        answer: view.status === "done" && !hollow ? view.answer : "", followups: view.followups ?? [], places: view.places ?? [],
        startedAt: view.startedAt, doneAt: view.doneAt, reason: view.reason,
        delivered: folded.items.filter((i) => i.kind === "answer" && i.jobId === id).length,
        // The flow view's job transcript, from the job's own conversation: tool calls, thinking, retries, the end.
        log: (await orchestrator.jobs.history?.(id)) ?? [],
      });
    }
    json(response, { ok: true, ...folded, jobs });
  };

  /**
   * `/api/dev/turn/page`: a reply the page made itself (the hotel tour, the lost key, a check-in step, a route or map
   * answer), under the page's own id. With `turnId` it lands on that server turn. Check-in records carry the step and
   * fixed copy only; anything that looks like ID data (an MRZ line, a long number) is refused, never stored.
   */
  const pageReply = async (body: unknown, request: IncomingMessage, response: ServerResponse): Promise<unknown> => {
    if (refusedOrigin(request)) { json(response, { ok: false, error: "Origin not allowed." }, 403); return; }
    const b = isRecord(body) ? body : {};
    if (!validId(b.id) || !validId(b.conversation)) return { ok: false, error: "An id and a conversation are required." };
    const kind = String(b.kind ?? "").replace(/[^a-zA-Z]/g, "").slice(0, 20);
    if (!["tour", "lostKey", "key", "checkin", "route", "indoor", "checkInFirst", "greeting", "notice"].includes(kind)) return { ok: false, error: "Unknown reply kind." };
    const said = String(b.said ?? "").slice(0, 1200), reply = String(b.reply ?? "").slice(0, 4000);
    if (!said.trim() && !reply.trim() && kind !== "checkin") return { ok: true, recorded: false };
    if (kind === "checkin" && /<<|\d{7,}|[A-Z0-9<]{25,}/.test(said + " " + reply)) {
      trace("page.refused", { id: b.id, kind, step: String(b.step ?? "") });
      return { ok: false, error: "Check-in records carry the step and fixed copy only." };
    }
    const recorded = await store.turns.page(b.id, b.conversation, { said, reply, kind, step: String(b.step ?? "").slice(0, 20), value: String(b.value ?? "").slice(0, 200),
      ...(validId(b.turnId) ? { onTurn: b.turnId } : {}) });
    trace("page.reply", { id: b.id, conversation: b.conversation, kind, step: String(b.step ?? ""), ...(validId(b.turnId) ? { turn: b.turnId } : {}), recorded });
    return { ok: true, recorded };
  };

  /**
   * `/api/dev/conversation/end`: the stay or visitor session ended (session.end, departure, checkout): the conversation's
   * turns, its journal and its finished jobs are deleted from the store. Idempotent: a second call reports `already`.
   */
  const conversationEnd = async (body: unknown, request: IncomingMessage, response: ServerResponse): Promise<unknown> => {
    if (refusedOrigin(request)) { json(response, { ok: false, error: "Origin not allowed." }, 403); return; }
    const b = isRecord(body) ? body : {};
    if (!validId(b.conversation)) return { ok: false, error: "A conversation id is required." };
    const reason = String(b.reason ?? "session.end").replace(/[^a-zA-Z.:-]/g, "").slice(0, 30) || "session.end";
    const result = await store.turns.purge(b.conversation, reason);
    if (!result.purged) trace("turns.purge", { conversation: b.conversation, reason, already: true });
    return { ok: true, ...result };
  };

  /** Test hook, only with BELLBOT_TURNS_CLOCK=1: move a conversation's last activity back, as if time had passed. */
  const backdate = async (body: unknown): Promise<unknown> => {
    const b = isRecord(body) ? body : {};
    if (!validId(b.conversation) || typeof b.ms !== "number") return { ok: false, error: "conversation and ms are required." };
    const moved = await store.turns.backdate(b.conversation, b.ms);
    trace("turns.backdate", { conversation: b.conversation, ms: b.ms, moved });
    return { ok: moved, ...(await store.turns.describe(b.conversation)) };
  };
  const sweepNow = async (body: unknown): Promise<unknown> => {
    const b = isRecord(body) ? body : {};
    const ttl = typeof b.ttlMs === "number" ? b.ttlMs : 24 * 3600_000;
    return { ok: true, purged: await store.turns.sweep(ttl) };
  };

  const models = async (): Promise<unknown> => {
    try {
      return { ok: true, models: await gateway.catalog() };
    } catch (error) {
      if (error instanceof GatewayError) return { ok: false, code: error.code, error: error.message };
      throw error;
    }
  };

  /**
   * What the speech server says about itself (its `/api/config`): which languages have an open voice,
   * and whether speech recognition is ready, still "preparing", or off and why. Unreachable or not
   * configured, both are off with one sentence; the page then answers in text and takes typed words.
   */
  const speechStatus = async (): Promise<Record<string, unknown>> => {
    const base = cfg.ttsUrl ?? cfg.sttUrl;
    const off = (detail: string) => ({ tts: false, ttsLangs: [], stt: false, sttDetail: detail, sttEngine: "" });
    if (base === undefined) return off("speech recognition is not available");
    let speech: unknown;
    try {
      const reply = await fetch(new URL("/api/config", base), { signal: AbortSignal.timeout(1500) });
      speech = reply.ok ? await reply.json() : undefined;
    } catch {
      speech = undefined;
    }
    if (!isRecord(speech)) return off("the speech server is not reachable");
    const ready = (value: unknown) => (value === "preparing" ? "preparing" : value === true);
    return {
      tts: cfg.ttsUrl === undefined ? false : ready(speech.tts),
      ttsLangs: cfg.ttsUrl !== undefined && Array.isArray(speech.ttsLangs) ? speech.ttsLangs : [],
      stt: cfg.sttUrl === undefined ? false : ready(speech.stt),
      sttDetail: cfg.sttUrl === undefined ? "speech recognition is not available"
        : typeof speech.sttDetail === "string" ? speech.sttDetail : "",
      sttEngine: typeof speech.sttEngine === "string" ? speech.sttEngine : ""
    };
  };

  // The twin's per-model readiness (GET /api/ready next to /api/stt): "loading" until each speech model has
  // been warmed once. An older twin without the route reads as unknown, and the page treats unknown as warm.
  const speechReady = async (): Promise<Record<string, unknown>> => {
    const base = cfg.sttUrl ?? cfg.ttsUrl;
    if (base === undefined) return {};
    try {
      const r = await fetch(new URL("/api/ready", base), { signal: AbortSignal.timeout(400) });
      if (!r.ok) return {};
      const j = (await r.json()) as { stt?: string; tts?: string; sttWarmMs?: number; ttsWarmMs?: number };
      return { sttWarm: j.stt, ttsWarm: j.tts, sttWarmMs: j.sttWarmMs, ttsWarmMs: j.ttsWarmMs };
    } catch {
      return {};
    }
  };
  const status = async (): Promise<unknown> => {
    const state = localLlm.state();
    return {
      ...(await speechReady()),
      // "preparing" is a string on purpose, exactly like tts/stt: only true means ready.
      llm: state === "preparing" ? "preparing" : state !== "failed",
      llmDetail: state === "failed" ? localLlm.detail() : state === "preparing" ? localLlm.detail() : "",
      llmUrl: cfg.modelBaseUrl,
      // The one bit the page may know about the key: whether the dev server holds one.
      keeraConfigured: cfg.modelApiKey !== "",
      ...(await speechStatus()),
      models: [...cfg.models],
      defaultModel: cfg.defaultModel
    };
  };

  const testModel = async (body: unknown): Promise<unknown> => {
    const request = isRecord(body) ? body : {};
    const model = requireModel(cfg, request.model);
    let reply: RawReply;
    try {
      reply = await gateway.chat({
        model,
        messages: [{ role: "user", text: TEST_PROMPT }],
        maxTokens: 2048
      });
    } catch (error) {
      if (error instanceof GatewayError) return { ok: false, code: error.code, error: error.message };
      throw error;
    }
    if (reply.finish !== "stop" || reply.role !== "assistant" || reply.toolCalls.length > 0 || reply.functionCall || !reply.content.trim()) {
      return { ok: false, error: INVALID_RESPONSE };
    }
    return { ok: true, prompt: TEST_PROMPT, reply: reply.content.trim().slice(0, 2000) };
  };

  const stt = async (body: unknown, request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (cfg.sttUrl === undefined) {
      json(response, { ok: false, error: "speech recognition is not available" }, 404);
      return;
    }
    const url = new URL(request.url ?? "/api/stt", "http://localhost");
    const lang = (url.searchParams.get("lang") ?? "").replace(/[^a-z]/g, "").slice(0, 3);
    // A live partial (?partial=1) is skipped by the speech server while a final decodes.
    const params = new URLSearchParams();
    if (lang) params.set("lang", lang);
    if (url.searchParams.get("partial") === "1") params.set("partial", "1");
    const query = params.size ? `?${params}` : "";
    const bodyBuffer = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : "");
    await proxy(request, response, cfg.sttUrl + query, {
      body: bodyBuffer,
      contentType: request.headers["content-type"] ?? "application/octet-stream"
    });
  };

  const tts = async (body: unknown, request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (cfg.ttsUrl === undefined) {
      json(response, { ok: false, error: "no speech voice is configured (Kokoro, Piper)" }, 404);
      return;
    }
    await proxy(request, response, cfg.ttsUrl, {
      body: JSON.stringify(body ?? {}),
      contentType: "application/json"
    });
  };

  /** The map sheet's live results: Places API (New) through the server key, biased to the hotel. */
  const mapsPlaces = async (body: unknown, _request: IncomingMessage, response: ServerResponse) => {
    const query = isRecord(body) && typeof body.query === "string" ? body.query.trim().slice(0, 120) : "";
    try {
      const places = await maps.searchPlaces(query || "points of interest", {
        max: 8, openNow: isRecord(body) && body.openNow === true,
      });
      return { ok: true, hotel: HOTEL, places: places.sort((a, b) => a.meters - b.meters) };
    } catch (error) {
      json(response, { ok: false, error: error instanceof MapsError ? error.message : `${maps.source} is unavailable.` }, 502);
    }
  };

  /** Directions from the hotel: Routes API through the server key, path already decoded. */
  const mapsRoute = async (body: unknown, _request: IncomingMessage, response: ServerResponse) => {
    const b = isRecord(body) ? body : {};
    const mode: TravelMode = ["walk", "transit", "drive", "bicycle"].includes(b.mode as string) ? b.mode as TravelMode : "walk";
    const name = typeof b.name === "string" ? b.name.slice(0, 120) : undefined;
    const destination: Destination | undefined =
      typeof b.placeId === "string" && b.placeId ? { placeId: b.placeId, ...(name ? { name } : {}) }
      : typeof b.query === "string" && b.query.trim() ? { query: b.query.trim().slice(0, 120) }
      : undefined;
    if (destination === undefined) {
      json(response, { ok: false, error: "Name a destination." }, 400);
      return;
    }
    try {
      return { ok: true, route: await maps.directions(destination, { mode }) };
    } catch (error) {
      json(response, { ok: false, error: error instanceof MapsError ? error.message : `${maps.source} is unavailable.` }, 502);
    }
  };

  // Map tiles for the page's map, as data URLs (maps/tiles.ts): the iPad's page reaches no tile host itself.
  const mapsTiles = async (body: unknown, _request: IncomingMessage, response: ServerResponse) => {
    const b = isRecord(body) ? body : {};
    try {
      const tiles = await loadTiles({ z: Number(b.z), tiles: Array.isArray(b.tiles) ? b.tiles as [number, number][] : [] });
      return { ok: true, tiles, attribution: TILE_ATTRIBUTION };
    } catch (error) {
      json(response, { ok: false, error: error instanceof MapsError ? error.message : "The map is unavailable." }, 502);
    }
  };

  return [
    {
      method: "GET",
      path: "/api/maps/config",
      handle: () => ({ browserKey: cfg.mapsProvider === "google" ? cfg.mapsBrowserKey : "", places: maps.configured, source: maps.source, attribution: TILE_ATTRIBUTION, hotel: HOTEL, usage: maps.usage() }),
    },
    { method: "POST", path: "/api/maps/places", handle: mapsPlaces },
    { method: "POST", path: "/api/maps/route", handle: mapsRoute },
    { method: "POST", path: "/api/maps/tiles", handle: mapsTiles },
    { method: "GET", path: "/api/dev/status", handle: status },
    { method: "GET", path: "/api/dev/version", handle: async () => ({ version: await webVersion(roots) }) },
    {
      method: "POST",
      path: "/api/dev/audio",
      // ?audiodebug=1 in the page: a reply's played audio, and the raw /api/tts WAV beside it, under the
      // git-ignored .build-voice/audio-debug/, so the crackle can be listened to instead of guessed at.
      binary: true,
      handle: async (input: unknown, request: IncomingMessage) => {
        const name = (new URL(request.url ?? "/", "http://localhost").searchParams.get("name") ?? "")
          .replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 80);
        if (!name.endsWith(".wav") || name.startsWith(".")) return { ok: false, error: "name a .wav file" };
        const dir = path.resolve(roots.app, "..", "..", ".build-voice", "audio-debug");
        await mkdir(dir, { recursive: true });
        const bytes = Buffer.isBuffer(input) ? input : Buffer.from([]);
        await writeFile(path.join(dir, name), bytes);
        log(`audio-debug: ${name} ${bytes.length}b`);
        return { ok: true, file: path.join(dir, name), bytes: bytes.length };
      },
    },
    {
      method: "POST",
      path: "/api/dev/trace",
      // The page's voice trace, batched: state changes, partials, endpoints, barge-in marks, errors.
      // One journal line per event so a live session can be read back from the server log.
      handle: (input: unknown) => {
        const events = Array.isArray((input as { events?: unknown })?.events) ? (input as { events: unknown[] }).events : [];
        for (const e of events.slice(0, 200)) console.log("trace " + JSON.stringify(e).slice(0, 1200));
        return { ok: true };
      },
    },
    { method: "GET", path: "/api/dev/models", handle: models },
    { method: "POST", path: "/api/dev/route", handle: route },
    { method: "POST", path: "/api/dev/classify", handle: classify },
    { method: "POST", path: "/api/dev/test", handle: testModel },
    { method: "POST", path: "/api/dev/answer", handle: answer },
    { method: "GET", path: "/api/dev/guests", handle: guestsGet },
    { method: "POST", path: "/api/dev/guests", handle: guestsChange },
    { method: "POST", path: "/api/dev/checkin/reference", handle: checkinReference },
    { method: "GET", path: "/api/dev/job", handle: jobState },
    { method: "POST", path: "/api/dev/deliver", handle: deliverJob },
    { method: "POST", path: "/api/dev/turn/truncated", handle: truncated },
    { method: "GET", path: "/api/dev/transcript", handle: transcript },
    { method: "POST", path: "/api/dev/turn/page", handle: pageReply },
    { method: "POST", path: "/api/dev/conversation/end", handle: conversationEnd },
    ...(process.env.BELLBOT_TURNS_CLOCK === "1" ? [
      { method: "POST" as const, path: "/api/dev/turns/backdate", handle: backdate },
      { method: "POST" as const, path: "/api/dev/turns/sweep", handle: sweepNow },
    ] : []),
    { method: "POST", path: "/api/tts", handle: tts },
    { method: "POST", path: "/api/stt", handle: stt, binary: true },
    ...bridgeRoutes(store, orchestrator)
  ];
};
