/* BellBot durable visit state, on the real @earendil-works/pi-durable 1.8.0.

   What this owns (and the only things it owns):
     - one guest-verification attempt record per booking reference, in the shape the web
       contract declares (src/web-app/js/attempts.js, BRIDGE.md "Guest verification attempts"):
       { qualityFailures, result, active, completed } plus an append-only history;
     - the stay ledger: proposals, confirmations and the end of a session, as an append-only
       pi-durable conversation log plus the folded state, per booking reference;
     - a request journal that makes every mutation exactly-once per requestId.

   What it does not own: models, speech, reservations, enrollment descriptors, the gate.
   Those stay in dev_server.py and the browser. See README.md.

   Surface: createSession() (no Harness, no model provider). A Harness exists to run agents;
   every fact here is a document commit, so the kernel is the right size. */

import { createRequire } from 'node:module';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { createSession, defineDoc, defineDocFamily, defineEntry } from '@earendil-works/pi-durable';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

export const PI_DURABLE_VERSION = createRequire(import.meta.url)('@earendil-works/pi-durable/package.json').version;

export const MAX_STRIKES = 3;      // three quality failures send the guest to the desk
export const MAX_HISTORY = 100;    // entries kept per stay, oldest dropped first
export const MAX_REQUESTS = 200;   // request ids remembered for exactly-once
export const OWNS = ['attempts', 'stay'];

/* Texts mirror IdentityAttempts.guestText and ReservationError in the Swift app (BRIDGE.md).
   The browser renders attempts through src/web-app/js/attempts.js, the declared source of
   that rule; these are here for callers that are not the web UI. */
const TEXT = {
  noMatch: 'Your face did not match the guest identity. Please visit reception with your ID.',
  blocked: 'Three scans could not be completed. Please visit reception with your ID.',
  unavailable: 'The reservation file is unavailable. Please try again.',
  staleProposal: 'Your reservation has changed. Review the current details and try again.',
  invalidCheckout: 'Choose a future checkout after check-in, within a 28-night stay.',
  sameCheckout: 'That is already your checkout date.',
  invalidPickup: 'Choose a future pickup during your stay, including checkout day.',
  invalidDestination: 'Enter a destination of 1 to 100 characters on one line.',
  carOutsideStay: 'Your car pickup falls after this checkout. Change or cancel the car first.',
  missingCar: 'There is no car reservation to cancel.',
  sameCar: 'This pickup and destination are already booked.',
};

/** A rejection the bridge would carry as { ok: false, error: "<user-facing message>" }. */
export class BridgeError extends Error {}

/* ------------------------------------------------------------------ documents */
/* Session-scoped: one hotel, one tablet, one stay in hand. */

const AttemptsDoc = defineDocFamily({
  kind: 'bellbot.attempts',
  version: 1,
  scope: 'session',
  family: true,
  initial: (seed) => ({ reference: String(seed.reference), qualityFailures: 0, result: null, active: null, completed: null, history: [] }),
  checkpointWhen: () => false,
});

const StayDoc = defineDocFamily({
  kind: 'bellbot.stay',
  version: 1,
  scope: 'session',
  family: true,
  initial: (seed) => ({ reference: String(seed.reference), seeded: false, revision: 1, stay: null, car: null, proposals: [] }),
  checkpointWhen: () => false,
});

const RequestDoc = defineDocFamily({
  kind: 'bellbot.request',
  version: 1,
  scope: 'session',
  family: true,
  initial: (seed) => ({ requestId: String(seed.requestId), method: null, result: null }),
  checkpointWhen: () => false,
});

const IndexDoc = defineDoc({
  kind: 'bellbot.index',
  version: 1,
  scope: 'session',
  initial: () => ({ stays: [], requests: [], conversations: {} }),
  checkpointWhen: () => false,
});

/** One line of a stay's history. Append-only: this kind is only ever appended. */
const LedgerEntry = defineEntry('bellbot.ledger');

/* ------------------------------------------------------------------ helpers */

const nowIso = () => new Date().toISOString();

/** pi-durable hands back document drafts inside a commit; the wire wants detached JSON. */
const plain = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

/** The Zurich wall-clock day boundaries the bridge's `date`/`pickup` args are expressed in. */
const ZONE = 'Europe/Zurich';
const parts = (ms) => Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  hourCycle: 'h23', timeZone: ZONE,
}).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
const offset = (ms) => {
  const p = parts(ms);
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000;
};
const zurichMidnight = (y, m, d) => { const wall = Date.UTC(y, m - 1, d); const t = wall - offset(wall); return wall - offset(t); };
export const startOfDay = (ms) => { const p = parts(ms); return zurichMidnight(+p.year, +p.month, +p.day); };
const addDays = (ms, n) => { const p = parts(ms); return zurichMidnight(+p.year, +p.month, +p.day + n); };
const fmtDate = new Intl.DateTimeFormat('en-CH', { dateStyle: 'medium', timeZone: ZONE });
const fmtDateTime = new Intl.DateTimeFormat('en-CH', { dateStyle: 'medium', timeStyle: 'short', timeZone: ZONE });
const fmt = (ms, time) => (time ? fmtDateTime : fmtDate).format(new Date(ms));

/* ------------------------------------------------------------------ the attempt record
   The rule is src/web-app/js/attempts.js (attempts.test.mjs is its executable spec); this is
   the same rule, applied to a record that lives in SQLite instead of localStorage.
   blocked = three quality failures, or one noMatch on a usable frame. */

const isQuality = (r) => !!r && typeof r === 'object' && r.kind === 'quality' && typeof r.cause === 'string';
const sameResult = (x, y) => x === y || (isQuality(x) && isQuality(y) && x.cause === y.cause);
const blocked = (a) => !!a && (a.qualityFailures >= MAX_STRIKES || a.result === 'noMatch');

/** 'matched' | 'noMatch' | { kind: 'quality', cause } -> the stored result, or null. */
function normalizeResult(value) {
  if (value === 'matched' || value === 'noMatch') return value;
  if (isQuality(value)) return { kind: 'quality', cause: String(value.cause).slice(0, 100) };
  return null;
}

function guestText(a) {
  if (!a) return '';
  if (a.result === 'noMatch') return TEXT.noMatch;
  if (isQuality(a.result)) {
    if (blocked(a)) return `${a.result.cause} ${TEXT.blocked}`;
    const left = MAX_STRIKES - a.qualityFailures;
    return `${a.result.cause} You have ${left} more ${left === 1 ? 'attempt' : 'attempts'}.`;
  }
  return '';
}

/** The wire shape: the declared record, detached, with its history and the derived verdict. */
function attemptView(a) {
  const record = a
    ? { qualityFailures: a.qualityFailures, result: plain(a.result), active: a.active, completed: a.completed }
    : { qualityFailures: 0, result: null, active: null, completed: null };
  return {
    reference: a ? a.reference : null,
    record,
    history: a ? a.history.map((h) => ({ result: plain(h.result), requestId: h.requestId, at: h.at })) : [],
    blocked: blocked(record),
    message: guestText(record),
  };
}

/** Arg validation, so a bad call fails like a bridge rejection and never reaches a commit. */
function requireRequestId(args) {
  const id = args.requestId;
  if (id === undefined || id === null) return null;
  if (typeof id !== 'string' || id.length === 0 || id.length > 200) {
    throw new BridgeError('requestId must be a string of 1..200 characters.');
  }
  return id;
}

function requireReference(args) {
  const ref = args.reference === undefined || args.reference === null ? '' : String(args.reference).trim().toUpperCase();
  if (!ref || ref.length > 64) throw new BridgeError('A booking reference is required.');
  return ref;
}

/* ------------------------------------------------------------------ the store */

export class DurableStore {
  #session;
  #ctx = BACKGROUND_CONTEXT;
  #path;

  constructor(session, path) { this.#session = session; this.#path = path; }

  /** Open (or create) the SQLite file and a pi-durable Session over it. */
  static async open(path) {
    const storage = await openNodeSqliteStorage(path);
    return new DurableStore(createSession(storage), path);
  }

  get path() { return this.#path; }

  status() {
    return { available: true, store: this.#path, piDurable: PI_DURABLE_VERSION, owns: OWNS.slice() };
  }

  async close() { await this.#session.close(this.#ctx); }

  /** The append-only stay history, oldest first: a pi-durable conversation's entries. */
  async readLedger(reference) {
    const index = await this.#index();
    const conversationId = index.conversations[String(reference)];
    if (!conversationId) return [];
    const page = await this.#session.commit(async (tx) => tx.scanEntries({ conversationId }, 200), this.#ctx);
    return plain(page.items.map((item) => ({ id: item.id, ...item.data }))).reverse();
  }

  /* -------------------------------------------------------- reads (never mutate) */

  async #attempts(ref) {
    return this.#session.snapshot(AttemptsDoc, ref, this.#ctx);
  }

  async #index() {
    return (await this.#session.snapshot(IndexDoc, this.#ctx)) || { stays: [], requests: [], conversations: {} };
  }

  async #stay(ref) {
    return this.#session.snapshot(StayDoc, ref, this.#ctx);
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
  async #once(journalKey, args, change, current) {
    const requestId = requireRequestId(args);
    return this.#session.commit(async (tx) => {
      const index = await tx.doc(IndexDoc);
      let record = null;
      if (requestId) {
        record = await tx.doc(RequestDoc, requestId, { requestId });
        if (record.method === journalKey) {
          if (!current) return plain(record.result); // replay: no mutation, recorded result
          return { ...plain(await current(tx)), replayed: true };
        }
      }
      const result = await change(tx, index);
      if (requestId) {
        record.method = journalKey;
        record.result = plain(result);
        index.requests.push(requestId);
        while (index.requests.length > MAX_REQUESTS) {
          const dropped = index.requests.shift();
          await tx.retireDoc(RequestDoc, dropped);
        }
      }
      return result;
    }, this.#ctx);
  }

  async #appendLedger(tx, index, ref, entry) {
    const record = await tx.doc(StayDoc, ref, { reference: ref });
    let conversationId = index.conversations[ref];
    if (!conversationId) {
      const conversation = await tx.createConversation({ ownership: { kind: 'ownerless' } });
      conversationId = conversation.id;
      index.conversations = { ...index.conversations, [ref]: conversationId };
    }
    const appended = await tx.appendEntry(LedgerEntry, conversationId, { data: { ...entry, at: entry.at || nowIso() } });
    return { record, appended, conversationId };
  }

  /** One guest at a time, as the twin: an explicit new arrival retires the other stays' records. */
  async #retireOtherAttempts(tx, index, ref) {
    for (const other of index.stays.slice()) {
      if (other === ref) continue;
      await tx.retireDoc(AttemptsDoc, other);
      index.stays = index.stays.filter((r) => r !== other);
    }
    if (!index.stays.includes(ref)) index.stays.push(ref);
  }

  /* -------------------------------------------------------- the method table
     Bridge method names, exactly as BRIDGE.md and HybridBridge.swift spell them. */

  /** Every result leaves as detached JSON: a draft belongs to the commit that made it. */
  async call(method, args = {}) {
    return plain(await this.execute(method, args));
  }

  async execute(method, args = {}) {
    switch (method) {
      /* DepthScanner.load(): arm the gate. Reads every record this service holds, for the
         dev status line. Never clears anything: a re-armed gate is not a new visit. */
      case 'gate.load': {
        const index = await this.#index();
        const stays = [];
        for (const ref of index.stays) stays.push(attemptView(await this.#attempts(ref)));
        return { loaded: true, stays: stays.filter((s) => s.reference), requests: index.requests.length };
      }

      /* DepthScanner.startNewArrival(): the explicit new visit. The only operation that
         clears a stay's record; it retires the other stays, as the twin does. */
      case 'gate.startNewArrival': {
        const ref = requireReference(args);
        return this.#once('gate.startNewArrival', args, async (tx, idx) => {
          await this.#retireOtherAttempts(tx, idx, ref);
          const a = await tx.doc(AttemptsDoc, ref, { reference: ref });
          a.qualityFailures = 0; a.result = null; a.active = null; a.completed = null; a.history = [];
          return { ...attemptView(a), cleared: true };
        });
      }

      /* PassportCheckInView.lookup() + DepthScanner.returning(): the stay's record decides
         whether the guest may scan or must see reception. A read: no requestId, no write. */
      case 'arrival.lookup': {
        const ref = requireReference(args);
        const view = attemptView(await this.#attempts(ref));
        return { returning: view.blocked, ...view };
      }

      /* HybridBridge "arrival.confirm": the arrival is confirmed for this stay. It records
         the fact and leaves the strikes alone (a successful check-in does not clear them). */
      case 'arrival.confirm': {
        const ref = requireReference(args);
        return this.#once('arrival.confirm', args, async (tx, idx) => {
          await this.#retireOtherAttempts(tx, idx, ref);
          const a = await tx.doc(AttemptsDoc, ref, { reference: ref });
          const { appended } = await this.#appendLedger(tx, idx, ref, { type: 'arrival.confirmed', requestId: requireRequestId(args) });
          return { enrolled: true, ...attemptView(a), entryId: appended.id };
        });
      }

      /* The scan lifecycle, split by the wire because the camera is in the browser:
           { reference, requestId }            -> A.begin(): claim the scan under its requestId
           { reference, requestId, result }    -> A.record(): commit its outcome
         A replay of the same requestId is a no-op that answers with the stored record, which
         is the contract's own exactly-once marker (attempts.js), kept durably. */
      case 'face.begin': {
        const ref = requireReference(args);
        const requestId = requireRequestId(args);
        if (!requestId) throw new BridgeError('A requestId is required for a scan.');
        const result = args.result === undefined ? undefined : normalizeResult(args.result);
        if (args.result !== undefined && !result) {
          throw new BridgeError(`Unknown attempt result ${JSON.stringify(args.result)}.`);
        }
        // Claim and record are two phases of one bridge method: the journal keys them apart.
        return this.#once('face.begin/' + (result === undefined ? 'claim' : 'record'), args, async (tx, idx) => {
          const a = await tx.doc(AttemptsDoc, ref, { reference: ref });
          if (!idx.stays.includes(ref)) idx.stays.push(ref);
          if (result === undefined) {
            // A.begin: a blocked stay refuses; a completed requestId is stale.
            if (blocked(a)) throw new BridgeError(TEXT.blocked);
            if (a.completed === requestId) throw new BridgeError('This scan was already completed. Start a new scan.');
            a.active = requestId;
            return { changed: true, ...attemptView(a) };
          }
          // A.record: a replay of the last outcome changes nothing.
          if (a.active === null && a.completed === requestId && sameResult(a.result, result)) {
            return { changed: false, ...attemptView(a) };
          }
          if (a.active !== requestId || blocked(a)) throw new BridgeError('This scan could not be recorded. Start a new scan.');
          a.active = null;
          a.completed = requestId;
          a.result = plain(result);
          if (result === 'matched') a.qualityFailures = 0;
          else if (result !== 'noMatch') a.qualityFailures = a.qualityFailures + 1;
          a.history.push({ result: plain(result), requestId, at: nowIso() });
          if (a.history.length > MAX_HISTORY) a.history = a.history.slice(-MAX_HISTORY);
          return { changed: true, ...attemptView(a) };
        }, async (tx) => {
          // A replay answers with the live record, not with the snapshot it produced then.
          const live = await tx.doc(AttemptsDoc, ref, { reference: ref });
          return { changed: false, ...attemptView(live) };
        });
      }

      /* ReservationStore.snapshot. A booking is seeded once, by the first call that knows
         its facts (the browser); after that the durable ledger is the truth. */
      case 'stay.snapshot': {
        const ref = requireReference(args);
        if (args.stay) return this.#seedStay(ref, args);
        const stay = await this.#stay(ref);
        if (!stay || !stay.stay) throw new BridgeError(TEXT.unavailable);
        return snapshotOf(stay);
      }

      /* proposeCheckout / proposeCar / proposeCarCancellation: the proposal is stored, so a
         restart does not lose the pending change, and confirm can resolve it. */
      case 'stay.propose': {
        const ref = requireReference(args);
        return this.#once('stay.propose', args, async (tx, idx) => {
          const record = await tx.doc(StayDoc, ref, { reference: ref });
          if (!record.stay) throw new BridgeError(TEXT.unavailable);
          const { change, title, detail } = describeProposal(args, record);
          const id = `proposal-${record.revision}-${record.proposals.length + 1}-${Date.now().toString(36)}`;
          record.proposals.push({ id, change, revision: record.revision, at: nowIso(), title, detail });
          await this.#appendLedger(tx, idx, ref, { type: 'stay.proposed', proposalId: id, change });
          return { id, title, detail };
        });
      }

      /* ReservationStore.confirm(proposal): exactly-once on the requestId, and the proposal
         is consumed by the first confirmation. */
      case 'stay.confirm': {
        const ref = requireReference(args);
        return this.#once('stay.confirm', args, async (tx, idx) => {
          const record = await tx.doc(StayDoc, ref, { reference: ref });
          if (!record.stay) throw new BridgeError(TEXT.unavailable);
          const at = record.proposals.findIndex((p) => p.id === args.id);
          if (at < 0) throw new BridgeError(TEXT.staleProposal);
          const proposal = record.proposals[at];
          if (proposal.revision !== record.revision) throw new BridgeError(TEXT.staleProposal);
          validate(proposal.change, record);
          if (proposal.change.kind === 'checkout') record.stay.checkOut = new Date(proposal.change.date).toISOString();
          else if (proposal.change.kind === 'car') record.car = { ...proposal.change.car, pickup: new Date(proposal.change.car.pickup).toISOString() };
          else record.car = null;
          record.proposals.splice(at, 1);
          record.revision++;
          await this.#appendLedger(tx, idx, ref, { type: 'stay.confirmed', proposalId: proposal.id, change: proposal.change });
          return snapshotOf(record);
        });
      }

      /* endSession(): the stay stays durable; only the pending proposals go, as in the app. */
      case 'session.end': {
        const ref = requireReference(args);
        return this.#once('session.end', args, async (tx, idx) => {
          const record = await tx.doc(StayDoc, ref, { reference: ref });
          record.proposals = [];
          await this.#appendLedger(tx, idx, ref, { type: 'session.ended' });
          const a = await tx.doc(AttemptsDoc, ref, { reference: ref });
          return { ended: true, ...attemptView(a) };
        });
      }

      default:
        throw new BridgeError(`Unknown method ${method}.`);
    }
  }

  async #seedStay(ref, args) {
    const seed = args.stay || {};
    return this.#once('stay.snapshot', args, async (tx, idx) => {
      const record = await tx.doc(StayDoc, ref, { reference: ref });
      if (!record.seeded) { // a booking is seeded once; the durable ledger wins afterwards
        record.seeded = true;
        record.stay = {
          guestName: String(seed.guestName || ''),
          hotelName: String(seed.hotelName || ''),
          roomName: String(seed.roomName || ''),
          confirmationCode: String(seed.confirmationCode || ref),
          checkIn: new Date(seed.checkIn).toISOString(),
          checkOut: new Date(seed.checkOut).toISOString(),
          nightlyRateCHF: Number(seed.nightlyRateCHF || 0),
        };
        if (!idx.stays.includes(ref)) idx.stays.push(ref);
        await this.#appendLedger(tx, idx, ref, { type: 'stay.seeded' });
      }
      return snapshotOf(record);
    });
  }
}

/* ------------------------------------------------------------------ pure helpers */

function snapshotOf(record) {
  const { stay, car } = record;
  return {
    stay: { ...stay },
    car: car ? { pickup: car.pickup, destination: car.destination, fareCHF: car.fareCHF } : null,
  };
}

/** ReservationStore.propose's argument reading and texts. */
function describeProposal(args, record) {
  const stay = record.stay;
  const stayIn = Date.parse(stay.checkIn), stayOut = Date.parse(stay.checkOut);
  if (args.kind === 'checkout') {
    const t = Date.parse(args.date);
    if (!Number.isFinite(t)) throw new BridgeError(TEXT.invalidCheckout);
    const change = { kind: 'checkout', date: new Date(startOfDay(t)).toISOString() };
    validate(change, record);
    const nights = Math.round((Date.parse(change.date) - stayIn) / 86400e3);
    return {
      change,
      title: 'Change checkout',
      detail: `${fmt(stayOut)} → ${fmt(Date.parse(change.date))}. ${nights} nights at CHF ${stay.nightlyRateCHF} per night. Room total CHF ${nights * stay.nightlyRateCHF}.`,
    };
  }
  if (args.kind === 'car') {
    const pickup = Date.parse(args.pickup);
    if (!Number.isFinite(pickup)) throw new BridgeError(TEXT.invalidPickup);
    const change = { kind: 'car', car: { pickup: new Date(pickup).toISOString(), destination: String(args.destination || '').trim(), fareCHF: 85 } };
    validate(change, record);
    return {
      change,
      title: record.car ? 'Change car reservation' : 'Book a car',
      detail: `From ${stay.hotelName} to ${change.car.destination} on ${fmt(pickup, true)} (Basel time). Fixed fare CHF 85.`,
    };
  }
  if (args.kind === 'cancelCar') {
    if (!record.car) throw new BridgeError(TEXT.missingCar);
    return {
      change: { kind: 'cancelCar' },
      title: 'Cancel car reservation',
      detail: `Cancel the pickup to ${record.car.destination} on ${fmt(Date.parse(record.car.pickup), true)} (Basel time). Cancellation fee CHF 0.`,
    };
  }
  throw new BridgeError('Unknown change.');
}

/** ReservationStore.validate, unchanged in meaning. */
function validate(change, record) {
  const now = Date.now();
  const stayIn = Date.parse(record.stay.checkIn);
  const stayOut = Date.parse(record.stay.checkOut);
  const car = record.car ? { ...record.car, pickup: Date.parse(record.car.pickup) } : null;
  if (change.kind === 'checkout') {
    const d = Date.parse(change.date);
    if (!(d > startOfDay(now) && d > stayIn && d <= addDays(stayIn, 28))) throw new BridgeError(TEXT.invalidCheckout);
    if (d === stayOut) throw new BridgeError(TEXT.sameCheckout);
    if (car && car.pickup >= addDays(d, 1)) throw new BridgeError(TEXT.carOutsideStay);
  } else if (change.kind === 'car') {
    const c = { ...change.car, pickup: Date.parse(change.car.pickup) };
    if (!c.destination || [...c.destination].length > 100 || new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]').test(c.destination)) throw new BridgeError(TEXT.invalidDestination);
    if (!(c.pickup > now && c.pickup >= stayIn && c.pickup < addDays(stayOut, 1))) throw new BridgeError(TEXT.invalidPickup);
    if (car && car.pickup === c.pickup && car.destination === c.destination && car.fareCHF === c.fareCHF) throw new BridgeError(TEXT.sameCar);
  } else if (!car) throw new BridgeError(TEXT.missingCar);
}

