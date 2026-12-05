/**
 * Durable visit state on pi-durable: the TypeScript port of `src/web-durable/store.mjs`.
 *
 * Surface: `createSession()` over `openNodeSqliteStorage()` — no Harness. A Harness exists to run
 * agents; the facts below are document commits, and the orchestration layer (../agent) owns the
 * Harness it needs. The append-only stay history is a real pi-durable conversation log.
 *
 * Exactly-once is ours: pi-durable dedupes conversation *submissions* only, so every mutation and
 * its requestId are written in one commit, and a replay answers with the live record.
 *
 * What this owns, and nothing else: one attempt record per booking reference (BRIDGE.md, "Guest
 * verification attempts"), the stay ledger (proposals, confirmations, session end), and a request
 * journal that makes every mutation exactly-once per requestId. Models, speech, reservations and
 * the gate stay elsewhere.
 */
import { createRequire } from "node:module";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Draft } from "@earendil-works/chord/delta";
import type { JsonValue } from "@earendil-works/chord/json";
import { createSession, defineDoc, defineDocFamily, defineEntry } from "@earendil-works/pi-durable";
import type { ConversationId, EntryId, JsonObject, Session, Tx } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { blocked, guestText, MAX_STRIKES, type AttemptView } from "../bridge/contract.ts";
import type { Method } from "../bridge/contract.ts";
import { TurnJournal } from "./turns.ts";

const require = createRequire(import.meta.url);
export const PI_DURABLE_VERSION = (require("@earendil-works/pi-durable/package.json") as { version: string }).version;

export const MAX_HISTORY = 100; // entries kept per stay, oldest dropped first
export const MAX_REQUESTS = 200; // request ids remembered for exactly-once
export const OWNS = ["attempts", "stay", "turns"] as const;

/** A rejection the bridge carries as `{ ok: false, error: "<user-facing message>" }`. */
export class BridgeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BridgeError";
  }
}

/* Texts mirror IdentityAttempts.guestText and ReservationError in the Swift app (BRIDGE.md). The
   browser renders attempts through src/web-app/js/attempts.js, the declared source of that rule;
   these are here for callers that are not the web UI. */
const TEXT = {
  noMatch: "Your face did not match the guest identity. Please visit reception with your ID.",
  blocked: "Three scans could not be completed. Please visit reception with your ID.",
  unavailable: "The reservation file is unavailable. Please try again.",
  staleProposal: "Your reservation has changed. Review the current details and try again.",
  invalidCheckout: "Choose a future checkout after check-in, within a 28-night stay.",
  sameCheckout: "That is already your checkout date.",
  invalidPickup: "Choose a future pickup during your stay, including checkout day.",
  invalidDestination: "Enter a destination of 1 to 100 characters on one line.",
  carOutsideStay: "Your car pickup falls after this checkout. Change or cancel the car first.",
  missingCar: "There is no car reservation to cancel.",
  sameCar: "This pickup and destination are already booked."
} as const;

/** A rejection whose message is guest-facing: never invented here, always a bridge or app text. */
export { BridgeError as StoreBridgeError };

/* ------------------------------------------------------------------ documents
   Session-scoped: one hotel, one tablet, one stay in hand. */

export type QualityResult = { kind: "quality"; cause: string };
export type AttemptResultValue = "matched" | "noMatch" | QualityResult;

export type AttemptHistory = { result: AttemptResultValue; requestId: string; at: string };

export type AttemptsValue = {
  reference: string;
  qualityFailures: number;
  result: AttemptResultValue | null;
  active: string | null;
  completed: string | null;
  history: AttemptHistory[];
};

export type StayFacts = {
  guestName: string;
  hotelName: string;
  roomName: string;
  confirmationCode: string;
  checkIn: string;
  checkOut: string;
  nightlyRateCHF: number;
};

export type CarFacts = { pickup: string; destination: string; fareCHF: number };

export type Change =
  | { kind: "checkout"; date: string }
  | { kind: "car"; car: CarFacts }
  | { kind: "cancelCar" };

export type ProposalRecord = {
  id: string;
  change: Change;
  revision: number;
  at: string;
  title: string;
  detail: string;
};

export type StayValue = {
  reference: string;
  seeded: boolean;
  revision: number;
  stay: StayFacts | null;
  car: CarFacts | null;
  proposals: ProposalRecord[];
};

export type RequestValue = { requestId: string; method: string | null; result: JsonValue };

export type IndexValue = { stays: string[]; requests: string[]; conversations: Record<string, ConversationId> };

export type LedgerValue = JsonObject;

const AttemptsDoc = defineDocFamily<AttemptsValue, { reference: string }>({
  kind: "bellbot.attempts",
  version: 1,
  scope: "session",
  family: true,
  initial: (seed) => ({
    reference: String(seed.reference),
    qualityFailures: 0,
    result: null,
    active: null,
    completed: null,
    history: []
  }),
  checkpointWhen: () => false
});

const StayDoc = defineDocFamily<StayValue, { reference: string }>({
  kind: "bellbot.stay",
  version: 1,
  scope: "session",
  family: true,
  initial: (seed) => ({
    reference: String(seed.reference),
    seeded: false,
    revision: 1,
    stay: null,
    car: null,
    proposals: []
  }),
  checkpointWhen: () => false
});

const RequestDoc = defineDocFamily<RequestValue, { requestId: string }>({
  kind: "bellbot.request",
  version: 1,
  scope: "session",
  family: true,
  initial: (seed) => ({ requestId: String(seed.requestId), method: null, result: null }),
  checkpointWhen: () => false
});

const IndexDoc = defineDoc<IndexValue>({
  kind: "bellbot.index",
  version: 1,
  scope: "session",
  initial: () => ({ stays: [], requests: [], conversations: {} }),
  checkpointWhen: () => false
});

/** The demo guest directory: the guests Add guest / Operator setup / the enroll page register (operator.addDemoGuest). */
export type GuestsValue = { walkins: JsonObject[]; demoids: Record<string, string> };
const GuestsDoc = defineDoc<GuestsValue>({
  kind: "bellbot.guests",
  version: 1,
  scope: "session",
  initial: () => ({ walkins: [], demoids: {} }),
  checkpointWhen: () => false
});

/** One line of a stay's history. Append-only: this kind is only ever appended. */
const LedgerEntry = defineEntry<LedgerValue>("bellbot.ledger");

/* ------------------------------------------------------------------ helpers */

const nowIso = (): string => new Date().toISOString();

/** pi-durable hands back document drafts inside a commit; the wire wants detached JSON. */
const plain = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));

/* The Zurich wall-clock day boundaries the bridge's `date`/`pickup` args are expressed in. */
const ZONE = "Europe/Zurich";
const parts = (ms: number): Record<string, string> =>
  Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
      timeZone: ZONE
    })
      .formatToParts(new Date(ms))
      .map((part) => [part.type, part.value])
  );
const offset = (ms: number): number => {
  const p = parts(ms);
  return (
    Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second)) -
    Math.floor(ms / 1000) * 1000
  );
};
const zurichMidnight = (year: number, month: number, day: number): number => {
  const wall = Date.UTC(year, month - 1, day);
  const t = wall - offset(wall);
  return wall - offset(t);
};
export const startOfDay = (ms: number): number => {
  const p = parts(ms);
  return zurichMidnight(Number(p.year), Number(p.month), Number(p.day));
};
const addDays = (ms: number, n: number): number => {
  const p = parts(ms);
  return zurichMidnight(Number(p.year), Number(p.month), Number(p.day) + n);
};
const fmtDate = new Intl.DateTimeFormat("en-CH", { dateStyle: "medium", timeZone: ZONE });
const fmtDateTime = new Intl.DateTimeFormat("en-CH", { dateStyle: "medium", timeStyle: "short", timeZone: ZONE });
const fmt = (ms: number, time = false): string => (time ? fmtDateTime : fmtDate).format(new Date(ms));

/* ------------------------------------------------------------------ the attempt record
   The rule is src/web-app/js/attempts.js; the derived verdict and guest text live in
   ../bridge/contract.ts so every backend shares them.
   blocked = three quality failures, or one noMatch on a usable frame. */

const isQuality = (value: unknown): value is QualityResult => {
  if (!value || typeof value !== "object") return false;
  const candidate = value as { kind?: unknown; cause?: unknown };
  return candidate.kind === "quality" && typeof candidate.cause === "string";
};

const sameResult = (x: AttemptResultValue | null, y: AttemptResultValue): boolean =>
  x === y || (isQuality(x) && isQuality(y) && x.cause === y.cause);

/** 'matched' | 'noMatch' | { kind: 'quality', cause } -> the stored result, or null. */
const normalizeResult = (value: unknown): AttemptResultValue | null => {
  if (value === "matched" || value === "noMatch") return value;
  if (isQuality(value)) return { kind: "quality", cause: String(value.cause).slice(0, 100) };
  return null;
};

/** The wire shape: the declared record, detached, with its history and the derived verdict. */
const attemptView = (record: AttemptsValue | null | undefined): AttemptView => {
  const view = record
    ? {
        qualityFailures: record.qualityFailures,
        result: plain(record.result),
        active: record.active,
        completed: record.completed
      }
    : { qualityFailures: 0, result: null, active: null, completed: null };
  return {
    reference: record ? record.reference : null,
    record: view,
    history: record ? record.history.map((h) => ({ result: plain(h.result), requestId: h.requestId, at: h.at })) : [],
    blocked: blocked(view),
    message: guestText(view)
  };
};

/** Arg validation, so a bad call fails like a bridge rejection and never reaches a commit. */
const requireRequestId = (args: Record<string, unknown>): string | null => {
  const id = args.requestId;
  if (id === undefined || id === null) return null;
  if (typeof id !== "string" || id.length === 0 || id.length > 200) {
    throw new BridgeError("requestId must be a string of 1..200 characters.");
  }
  return id;
};

const requireReference = (args: Record<string, unknown>): string => {
  const raw = args.reference === undefined || args.reference === null ? "" : String(args.reference);
  const reference = raw.trim().toUpperCase();
  if (!reference || reference.length > 64) throw new BridgeError("A booking reference is required.");
  return reference;
};

export type StoreStatus = {
  available: true;
  store: string;
  piDurable: string;
  owns: string[];
};

export type LedgerLine = { id: EntryId } & LedgerValue;

export type GateLoad = { loaded: true; stays: AttemptView[]; requests: number };

export interface DurableState {
  readonly path: string;
  /** The conversation: one exchange per turn, in its own journal (./turns.ts). */
  readonly turns: TurnJournal;
  /** `gate.load`: every stay record this store knows. */
  load(): Promise<GateLoad>;
  /** The append-only stay history, oldest first: a pi-durable conversation's entries. */
  readLedger(reference: string): Promise<LedgerLine[]>;
  status(): StoreStatus;
  /** The methods this store owns, keyed by bridge name. */
  call(method: Method, args: Record<string, unknown>): Promise<unknown>;
  /** The demo guest directory (one document), read, or changed in one commit. */
  guests(change?: (g: GuestsValue) => void): Promise<GuestsValue>;
  close(): Promise<void>;
}

/* ------------------------------------------------------------------ the store */

export class DurableStore implements DurableState {
  readonly #session: Session;
  readonly #path: string;
  readonly #owns: boolean;
  readonly #ctx: Context = BACKGROUND_CONTEXT;
  readonly turns: TurnJournal;

  private constructor(session: Session, storePath: string, owns: boolean) {
    this.#session = session;
    this.#path = storePath;
    this.#owns = owns;
    this.turns = new TurnJournal(session, this.#ctx);
  }

  /** Open (or create) the SQLite file and a pi-durable Session over it. */
  static async open(storePath: string): Promise<DurableStore> {
    const storage = await openNodeSqliteStorage(storePath);
    return new DurableStore(createSession(storage), storePath, true);
  }

  /**
   * The visit state over a Session this process already runs — the concierge's Harness, on the same
   * SQLite file. One Session and not two: two would each cache the documents they read and neither
   * would see the other's commits. The owner closes the Session; `close()` here does nothing.
   */
  static over(session: Session, storePath: string): DurableStore {
    return new DurableStore(session, storePath, false);
  }

  get path(): string {
    return this.#path;
  }

  status(): StoreStatus {
    return { available: true, store: this.#path, piDurable: PI_DURABLE_VERSION, owns: [...OWNS] };
  }

  async guests(change?: (g: GuestsValue) => void): Promise<GuestsValue> {
    return plain(await this.#session.commit(async (tx) => {
      const doc = await tx.doc(GuestsDoc);
      if (change) {
        const next = plain({ walkins: doc.walkins, demoids: doc.demoids }) as GuestsValue;
        change(next);
        doc.walkins = next.walkins;
        doc.demoids = next.demoids;
      }
      return plain({ walkins: doc.walkins, demoids: doc.demoids }) as GuestsValue;
    }, this.#ctx));
  }

  async close(): Promise<void> {
    if (!this.#owns) return; // the owner of the shared Session (the concierge's Harness) closes it
    await this.#session.close(this.#ctx);
  }

  /** The append-only stay history, oldest first: a pi-durable conversation's entries. */
  async readLedger(reference: string): Promise<LedgerLine[]> {
    const index = await this.#index();
    const conversationId = index.conversations[String(reference)];
    if (!conversationId) return [];
    const page = await this.#session.commit(async (tx) => tx.scanEntries({ conversationId }, 200), this.#ctx);
    const lines = page.items.map((item) => ({ id: item.id, ...((item.data ?? {}) as JsonObject) })) as LedgerLine[];
    return plain(lines).reverse();
  }

  /* -------------------------------------------------------- reads (never mutate) */

  async #attempts(reference: string): Promise<AttemptsValue | undefined> {
    return this.#session.snapshot(AttemptsDoc, reference, this.#ctx);
  }

  async #index(): Promise<IndexValue> {
    return (
      (await this.#session.snapshot(IndexDoc, this.#ctx)) ?? { stays: [], requests: [], conversations: {} }
    );
  }

  async #stay(reference: string): Promise<StayValue | undefined> {
    return this.#session.snapshot(StayDoc, reference, this.#ctx);
  }

  /* -------------------------------------------------------- the journal */

  /**
   * Exactly-once: the mutation and its requestId are written in one pi-durable commit.
   * A replay of the same requestId does not mutate.
   *
   * A replay must never answer with the recorded snapshot when the state has moved on: a scan
   * replayed after two further strikes used to come back saying "you have 2 more attempts" while
   * the stay was already blocked, and the browser stores what it is told. Pass `current` to answer
   * with the live record instead, marked `replayed`.
   *
   * The journal is a document family, not a runtime primitive: pi-durable's own request-id
   * dedupe exists only for conversation submissions.
   */
  async #once<T>(
    journalKey: string,
    args: Record<string, unknown>,
    change: (tx: Tx, index: Draft<IndexValue>) => Promise<T>,
    current?: (tx: Tx) => Promise<T>
  ): Promise<T> {
    const requestId = requireRequestId(args);
    return this.#session.commit(async (tx) => {
      const index = await tx.doc(IndexDoc);
      if (requestId) {
        const record = await tx.doc(RequestDoc, requestId, { requestId });
        if (record.method === journalKey) {
          if (!current) return plain(record.result) as T;
          return { ...plain(await current(tx)), replayed: true } as T;
        }
        const result = await change(tx, index);
        record.method = journalKey;
        record.result = plain(result) as JsonValue;
        index.requests.push(requestId);
        while (index.requests.length > MAX_REQUESTS) {
          const dropped = index.requests.shift();
          if (dropped) await tx.retireDoc(RequestDoc, dropped);
        }
        return result;
      }
      return change(tx, index);
    }, this.#ctx);
  }

  async #appendLedger(
    tx: Tx,
    index: Draft<IndexValue>,
    reference: string,
    entry: { type: string; requestId?: string | null; proposalId?: string | null; change?: Change | null }
  ): Promise<{ record: Draft<StayValue>; entryId: EntryId }> {
    const record = await tx.doc(StayDoc, reference, { reference });
    let conversationId = index.conversations[reference];
    if (!conversationId) {
      const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
      conversationId = conversation.id;
      index.conversations = { ...index.conversations, [reference]: conversationId };
    }
    const data: LedgerValue = {
      type: entry.type,
      at: nowIso(),
      requestId: entry.requestId ?? null,
      proposalId: entry.proposalId ?? null,
      change: (entry.change ?? null) as JsonValue
    };
    const appended = await tx.appendEntry(LedgerEntry, conversationId, { data });
    return { record, entryId: appended.id };
  }

  /** One guest at a time, as the twin: an explicit new arrival retires the other stays' records. */
  async #retireOtherAttempts(tx: Tx, index: Draft<IndexValue>, reference: string): Promise<void> {
    for (const other of index.stays.slice()) {
      if (other === reference) continue;
      await tx.retireDoc(AttemptsDoc, other);
      index.stays = index.stays.filter((r) => r !== other);
    }
    if (!index.stays.includes(reference)) index.stays.push(reference);
  }

  /* -------------------------------------------------------- the method table
     Bridge method names, exactly as BRIDGE.md and HybridBridge.swift spell them. */

  /** Every result leaves as detached JSON: a draft belongs to the commit that made it. */
  async call(method: Method, args: Record<string, unknown> = {}): Promise<unknown> {
    return plain(await this.execute(method, args));
  }

  async execute(method: string, args: Record<string, unknown> = {}): Promise<unknown> {
    switch (method) {
      /* DepthScanner.load(): arm the gate. Reads every record this service holds, for the dev
         status line. Never clears anything: a re-armed gate is not a new visit. */
      case "gate.load": {
        return this.load();
      }

      /* DepthScanner.startNewArrival(): the explicit new visit. The only operation that clears a
         stay's record; it retires the other stays, as the twin does. */
      case "gate.startNewArrival": {
        const reference = requireReference(args);
        return this.#once("gate.startNewArrival", args, async (tx, index) => {
          await this.#retireOtherAttempts(tx, index, reference);
          const record = await tx.doc(AttemptsDoc, reference, { reference });
          record.qualityFailures = 0;
          record.result = null;
          record.active = null;
          record.completed = null;
          record.history = [];
          return { ...attemptView(record), cleared: true };
        });
      }

      /* PassportCheckInView.lookup() + DepthScanner.returning(): the stay's record decides whether
         the guest may scan or must see reception. A read: no requestId, no write. */
      case "arrival.lookup": {
        const reference = requireReference(args);
        const view = attemptView(await this.#attempts(reference));
        return { returning: view.blocked, ...view };
      }

      /* HybridBridge "arrival.confirm": the arrival is confirmed for this stay. It records the fact
         and leaves the strikes alone (a successful check-in does not clear them). */
      case "arrival.confirm": {
        const reference = requireReference(args);
        return this.#once("arrival.confirm", args, async (tx, index) => {
          await this.#retireOtherAttempts(tx, index, reference);
          const record = await tx.doc(AttemptsDoc, reference, { reference });
          const { entryId } = await this.#appendLedger(tx, index, reference, {
            type: "arrival.confirmed",
            requestId: requireRequestId(args)
          });
          return { enrolled: true, ...attemptView(record), entryId };
        });
      }

      /* The scan lifecycle, split by the wire because the camera is in the browser:
           { reference, requestId }            -> A.begin(): claim the scan under its requestId
           { reference, requestId, result }    -> A.record(): commit its outcome
         A replay of the same requestId is a no-op that answers with the live record, which is the
         contract's own exactly-once marker (attempts.js), kept durably. */
      case "face.begin": {
        const reference = requireReference(args);
        const requestId = requireRequestId(args);
        if (!requestId) throw new BridgeError("A requestId is required for a scan.");
        const result = args.result === undefined ? undefined : normalizeResult(args.result);
        if (args.result !== undefined && !result) {
          throw new BridgeError(`Unknown attempt result ${JSON.stringify(args.result)}.`);
        }
        // Claim and record are two phases of one bridge method: the journal keys them apart.
        return this.#once(
          "face.begin/" + (result === undefined ? "claim" : "record"),
          args,
          async (tx, index) => {
            const record = await tx.doc(AttemptsDoc, reference, { reference });
            if (!index.stays.includes(reference)) index.stays.push(reference);
            if (result === undefined) {
              // A.begin: a blocked stay refuses; a completed requestId is stale.
              if (blocked(record)) throw new BridgeError(TEXT.blocked);
              if (record.completed === requestId) throw new BridgeError("This scan was already completed. Start a new scan.");
              record.active = requestId;
              return { changed: true, ...attemptView(record) };
            }
            // A.record: a replay of the last outcome changes nothing.
            if (record.active === null && record.completed === requestId && sameResult(record.result as AttemptResultValue | null, result as AttemptResultValue)) {
              return { changed: false, ...attemptView(record) };
            }
            if (record.active !== requestId || blocked(record)) {
              throw new BridgeError("This scan could not be recorded. Start a new scan.");
            }
            record.active = null;
            record.completed = requestId;
            record.result = plain(result) as AttemptResultValue;
            if (result === "matched") record.qualityFailures = 0;
            else if (result !== "noMatch") record.qualityFailures = record.qualityFailures + 1;
            record.history.push({ result: plain(result as AttemptResultValue), requestId, at: nowIso() });
            if (record.history.length > MAX_HISTORY) record.history = record.history.slice(-MAX_HISTORY);
            return { changed: true, ...attemptView(record) };
          },
          // A replay answers with the live record, not with the snapshot it produced then.
          async (tx) => ({ changed: false, ...attemptView(await tx.doc(AttemptsDoc, reference, { reference })) })
        );
      }

      /* ReservationStore.snapshot. A booking is seeded once, by the first call that knows its
         facts (the browser); after that the durable ledger is the truth. */
      case "stay.snapshot": {
        const reference = requireReference(args);
        if (args.stay) return this.#seedStay(reference, args);
        const record = await this.#stay(reference);
        if (!record || !record.stay) throw new BridgeError(TEXT.unavailable);
        return snapshotOf(record);
      }

      /* proposeCheckout / proposeCar / proposeCarCancellation: the proposal is stored, so a restart
         does not lose the pending change, and confirm can resolve it. */
      case "stay.propose": {
        const reference = requireReference(args);
        return this.#once("stay.propose", args, async (tx, index) => {
          const record = await tx.doc(StayDoc, reference, { reference });
          if (!record.stay) throw new BridgeError(TEXT.unavailable);
          const { change, title, detail } = describeProposal(args, record);
          const id = `proposal-${record.revision}-${record.proposals.length + 1}-${Date.now().toString(36)}`;
          record.proposals.push({ id, change, revision: record.revision, at: nowIso(), title, detail });
          await this.#appendLedger(tx, index, reference, { type: "stay.proposed", proposalId: id, change });
          return { id, title, detail };
        });
      }

      /* ReservationStore.confirm(proposal): exactly-once on the requestId, and the proposal is
         consumed by the first confirmation. */
      case "stay.confirm": {
        const reference = requireReference(args);
        return this.#once("stay.confirm", args, async (tx, index) => {
          const record = await tx.doc(StayDoc, reference, { reference });
          if (!record.stay) throw new BridgeError(TEXT.unavailable);
          const at = record.proposals.findIndex((p) => p.id === args.id);
          if (at < 0) throw new BridgeError(TEXT.staleProposal);
          const proposal = record.proposals[at]!;
          if (proposal.revision !== record.revision) throw new BridgeError(TEXT.staleProposal);
          validateChange(proposal.change, record);
          if (proposal.change.kind === "checkout") {
            record.stay.checkOut = new Date(proposal.change.date).toISOString();
          } else if (proposal.change.kind === "car") {
            record.car = { ...proposal.change.car, pickup: new Date(proposal.change.car.pickup).toISOString() };
          } else {
            record.car = null;
          }
          record.proposals.splice(at, 1);
          record.revision = record.revision + 1;
          await this.#appendLedger(tx, index, reference, {
            type: "stay.confirmed",
            proposalId: proposal.id,
            change: proposal.change
          });
          return snapshotOf(record);
        });
      }

      /* endSession(): the stay stays durable; only the pending proposals go, as in the app. */
      case "session.end": {
        const reference = requireReference(args);
        // The stay's conversations on this kiosk end with the session (their turns and finished jobs are deleted),
        // except when the page only went hidden (a reload parks the conversation; departure or the TTL ends it).
        if (args.parked !== true) void this.turns.purgeReference(reference, "session.end").catch(() => {});
        return this.#once("session.end", args, async (tx, index) => {
          const record = await tx.doc(StayDoc, reference, { reference });
          record.proposals = [];
          await this.#appendLedger(tx, index, reference, { type: "session.ended" });
          const attempts = await tx.doc(AttemptsDoc, reference, { reference });
          return { ended: true, ...attemptView(attempts) };
        });
      }

      default:
        throw new BridgeError(`Unknown method ${method}.`);
    }
  }

  async load(): Promise<GateLoad> {
    const index = await this.#index();
    const stays: AttemptView[] = [];
    for (const reference of index.stays) stays.push(attemptView(await this.#attempts(reference)));
    return { loaded: true, stays: stays.filter((s) => s.reference), requests: index.requests.length };
  }

  async #seedStay(reference: string, args: Record<string, unknown>): Promise<unknown> {
    const seed = (args.stay ?? {}) as Record<string, unknown>;
    return this.#once("stay.snapshot", args, async (tx, index) => {
      const record = await tx.doc(StayDoc, reference, { reference });
      if (!record.seeded) {
        // A booking is seeded once; the durable ledger wins afterwards.
        record.seeded = true;
        record.stay = {
          guestName: String(seed.guestName || ""),
          hotelName: String(seed.hotelName || ""),
          roomName: String(seed.roomName || ""),
          confirmationCode: String(seed.confirmationCode || reference),
          checkIn: new Date(seed.checkIn as string | number).toISOString(),
          checkOut: new Date(seed.checkOut as string | number).toISOString(),
          nightlyRateCHF: Number(seed.nightlyRateCHF || 0)
        };
        if (!index.stays.includes(reference)) index.stays.push(reference);
        await this.#appendLedger(tx, index, reference, { type: "stay.seeded" });
      }
      return snapshotOf(record);
    });
  }
}

/** Open a store over `path`. The one entry point the server uses. */
export const openState = (storePath: string): Promise<DurableStore> => DurableStore.open(storePath);

/* ------------------------------------------------------------------ pure helpers */

const snapshotOf = (record: Pick<StayValue, "stay" | "car">): { stay: StayFacts; car: CarFacts | null } => {
  const { stay, car } = record;
  return {
    stay: { ...(stay as StayFacts) },
    car: car ? { pickup: car.pickup, destination: car.destination, fareCHF: car.fareCHF } : null
  };
};

/** ReservationStore.propose's argument reading and texts. */
const describeProposal = (
  args: Record<string, unknown>,
  record: StayValue
): { change: Change; title: string; detail: string } => {
  const stay = record.stay as StayFacts;
  const stayIn = Date.parse(stay.checkIn);
  const stayOut = Date.parse(stay.checkOut);
  if (args.kind === "checkout") {
    const t = Date.parse(String(args.date));
    if (!Number.isFinite(t)) throw new BridgeError(TEXT.invalidCheckout);
    const change: Change = { kind: "checkout", date: new Date(startOfDay(t)).toISOString() };
    validateChange(change, record);
    const nights = Math.round((Date.parse(change.date) - stayIn) / 86400e3);
    return {
      change,
      title: "Change checkout",
      detail: `${fmt(stayOut)} → ${fmt(Date.parse(change.date))}. ${nights} nights at CHF ${stay.nightlyRateCHF} per night. Room total CHF ${nights * stay.nightlyRateCHF}.`
    };
  }
  if (args.kind === "car") {
    const pickup = Date.parse(String(args.pickup));
    if (!Number.isFinite(pickup)) throw new BridgeError(TEXT.invalidPickup);
    const change: Change = {
      kind: "car",
      car: { pickup: new Date(pickup).toISOString(), destination: String(args.destination || "").trim(), fareCHF: 85 }
    };
    validateChange(change, record);
    return {
      change,
      title: record.car ? "Change car reservation" : "Book a car",
      detail: `From ${stay.hotelName} to ${change.car.destination} on ${fmt(pickup, true)} (Basel time). Fixed fare CHF 85.`
    };
  }
  if (args.kind === "cancelCar") {
    if (!record.car) throw new BridgeError(TEXT.missingCar);
    return {
      change: { kind: "cancelCar" },
      title: "Cancel car reservation",
      detail: `Cancel the pickup to ${record.car.destination} on ${fmt(Date.parse(record.car.pickup), true)} (Basel time). Cancellation fee CHF 0.`
    };
  }
  throw new BridgeError("Unknown change.");
};

/** ReservationStore.validate, unchanged in meaning. */
const validateChange = (change: Change, record: Pick<StayValue, "stay" | "car">): void => {
  const now = Date.now();
  const stayIn = Date.parse((record.stay as StayFacts).checkIn);
  const stayOut = Date.parse((record.stay as StayFacts).checkOut);
  const car = record.car ? { ...record.car, pickup: Date.parse(record.car.pickup) } : null;
  if (change.kind === "checkout") {
    const d = Date.parse(change.date);
    if (!(d > startOfDay(now) && d > stayIn && d <= addDays(stayIn, 28))) throw new BridgeError(TEXT.invalidCheckout);
    if (d === stayOut) throw new BridgeError(TEXT.sameCheckout);
    if (car && car.pickup >= addDays(d, 1)) throw new BridgeError(TEXT.carOutsideStay);
  } else if (change.kind === "car") {
    const c = { ...change.car, pickup: Date.parse(change.car.pickup) };
    if (
      !c.destination ||
      [...c.destination].length > 100 ||
      new RegExp("[\u0000-\u001f\u007f-\u009f\u2028\u2029]").test(c.destination)
    ) {
      throw new BridgeError(TEXT.invalidDestination);
    }
    if (!(c.pickup > now && c.pickup >= stayIn && c.pickup < addDays(stayOut, 1))) throw new BridgeError(TEXT.invalidPickup);
    if (car && car.pickup === c.pickup && car.destination === c.destination && car.fareCHF === c.fareCHF) {
      throw new BridgeError(TEXT.sameCar);
    }
  } else if (!car) {
    throw new BridgeError(TEXT.missingCar);
  }
};

export { MAX_STRIKES };
