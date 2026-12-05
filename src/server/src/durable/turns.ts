/**
 * The conversation, durably: one guest exchange per turn, in its own journal.
 *
 * The decisions are the owner's, carried from the design that never landed (405b862 / 4647ad1,
 * "Model a conversation turn durably, in its own journal"), ported to the pi-durable server:
 *
 * - The unit is an **exchange**: the guest's final words (joined, when a barge-in before any reply was
 *   heard continued them) and BellBot's reply, with the decision and the jobs the turn started,
 *   steered or resumed.
 * - The **turn id is minted by the page** and kept across a retry or a resume. It is the identity of
 *   the exchange: the same id is the same turn, never a second model run and never a second job.
 * - Turns live in **their own journal** (`bellbot.turns`, one ownerless conversation per page
 *   conversation), not in the 200-entry request journal, so speech never evicts a proposal id.
 * - `bellbot.turn` is the **open turn**, keyed by turn id: the only mutable part, and only until the
 *   exchange commits. Once `turn.committed` is appended the words and the reply never change; what
 *   happens later (a barge-in cut, a job linked, a job's answer delivered, a later turn that joined
 *   this one) is a further immutable entry, and the transcript folds them.
 * - **Partials and the microphone level cannot enter it**: every entry is built by `entry()` from an
 *   allow-list of keys per verb, and no method here takes a partial or a level. The page's partials go
 *   to `/api/dev/trace` (stdout) and nowhere else.
 * - A **barge-in keeps the full reply text** and appends `reply.truncated` with what was heard and what
 *   was left unsaid.
 * - **Crash recovery** is one reader: `recover()` at startup closes every turn left open with
 *   `turn.interrupted { reason: "restart" }` (with the words and the reply so far), or drops it when it
 *   heard nothing.
 */
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { defineDoc, defineDocFamily, defineEntry } from "@earendil-works/pi-durable";
import type { ConversationId, JsonObject, Session, Tx } from "@earendil-works/pi-durable";

export const MAX_CONVERSATIONS = 200; // page conversations the index remembers; an older one is purged, not forgotten
export const TURNS_PAGE = 400; // journal entries read per page; a transcript reads every page of its conversation
const MAX_ENTRIES_READ = 20_000;
const MAX_MEMBERS = 5_000;
const MAX_JOB_LINKS = 200;
const MAX_TEXT = 1200;

export type TurnState = "open" | "committed" | "interrupted" | "dropped";
export type TurnJob = { id: string; action: string; from?: string };

export type TurnRecord = {
  turnId: string;
  conversation: string;
  state: TurnState;
  seq: number;
  startedAt: string;
  /** The guest's words this turn answers: the joined utterance when it continued earlier words. */
  text: string;
  /** What the guest said in this segment alone. */
  said: string;
  /** The session language the page sent with the turn (en/it/fr/de); every spoken line of the turn follows it. */
  lang?: string;
  /** Earlier turns this one continued (their words are in `text`); the transcript supersedes them. */
  joins: string[];
  decision: string;
  by: string;
  /** BellBot's live reply, whole. Written per clause while open, never per token. */
  reply: string;
  jobs: TurnJob[];
  ignored: string;
  /** The stream closed before the live reply finished (the guest spoke again, or the page went away). */
  aborted: boolean;
  truncated: boolean;
  endedAt: string;
};

/** A conversation being deleted: written before the rows go, dropped once they are gone (so a crash resumes it). */
export type Purge = { conversation: string; id: number; turns: string[]; jobs: string[]; reason: string; at: string };
type KnownConversation = { id: ConversationId; seq: number; at: string; reference?: string; turns?: string[]; jobs?: string[] };

type TurnsIndex = {
  conversations: Record<string, KnownConversation>;
  order: string[];
  open: string[];
  /** job id -> the turn that started it, so a delivered answer lands next to its question. */
  jobs: Record<string, string>;
  jobOrder: string[];
  /** Purges committed whose rows may still be on disk. */
  purging?: Purge[];
  /** Job-answer cuts already recorded (`jobId:n`), so a repeated post is recorded once. */
  cuts?: string[];
  /** Conversations already purged (keys only): a late write (a job answer, a stream finishing) never recreates one. */
  ended?: string[];
};

/** A write to a conversation that has ended: nothing is recorded. */
export class ConversationEnded extends Error {
  constructor(key: string) { super(`conversation ${key} has ended`); this.name = "ConversationEnded"; }
}

const TurnDoc = defineDocFamily<TurnRecord, { turnId: string }>({
  kind: "bellbot.turn",
  version: 1,
  scope: "session",
  family: true,
  initial: (seed) => ({
    turnId: String(seed.turnId), conversation: "", state: "open", seq: 0, startedAt: "", text: "", said: "", joins: [],
    decision: "", by: "", reply: "", jobs: [], ignored: "", aborted: false, truncated: false, endedAt: "",
  }),
  // Every commit writes a base, so the store keeps no history of earlier values (a purged reply leaves no old delta).
  checkpointWhen: () => true,
});

const TurnsIndexDoc = defineDoc<TurnsIndex>({
  kind: "bellbot.turns.index",
  version: 1,
  scope: "session",
  initial: () => ({ conversations: {}, order: [], open: [], jobs: {}, jobOrder: [] }),
  // Every commit writes a base, so the store keeps no history of earlier values (a purged reply leaves no old delta).
  checkpointWhen: () => true,
});

/** The turn journal: append-only, one conversation per page conversation. */
const TurnEntry = defineEntry<JsonObject>("bellbot.turns");

/* The vocabulary, and the only keys each verb may carry. Nothing else is ever written: a partial or a
   level has no verb and no key to travel in. */
const VERBS = {
  "turn.committed": ["turnId", "seq", "text", "said", "lang", "joins", "decision", "by", "reply", "jobs", "ignored", "aborted", "startedAt"],
  "turn.interrupted": ["turnId", "seq", "text", "said", "lang", "joins", "decision", "by", "reply", "jobs", "reason", "startedAt"],
  "turn.superseded": ["turnId", "by"],
  "turn.job": ["turnId", "jobId", "action"],
  "reply.truncated": ["turnId", "spoken", "unsaid"],
  "job.answer": ["jobId", "turnId", "status", "text"],
  // A reply the page made itself (tour, lost key, check-in step, a route answer): its own exchange, or on the turn it answered.
  "page.exchange": ["turnId", "seq", "said", "reply", "kind", "step", "value", "startedAt"],
  "turn.page": ["turnId", "pageId", "said", "reply", "kind", "value"],
  // A map or route the server opened on the page (concierge.show), on the turn (or job) that opened it.
  "turn.shown": ["turnId", "jobId", "kind", "value", "places"],
  // A job's spoken answer cut by a barge-in: what was heard and what was not (n: the cut's number for that answer).
  "answer.truncated": ["jobId", "turnId", "spoken", "unsaid", "n"],
} as const;
export type Verb = keyof typeof VERBS;

const entry = (verb: Verb, data: Record<string, unknown>): JsonObject => {
  const allowed = VERBS[verb] as readonly string[];
  const out: Record<string, JsonValue> = { type: verb, at: new Date().toISOString() };
  for (const [key, value] of Object.entries(data)) {
    if (!allowed.includes(key)) throw new Error(`${verb}.${key} is not a turn field; only ${allowed.join(", ")} are durable.`);
    out[key] = JSON.parse(JSON.stringify(value ?? null)) as JsonValue;
  }
  return out as JsonObject;
};

const ID = /^[A-Za-z0-9._:-]{1,80}$/;
export const validId = (value: unknown): value is string => typeof value === "string" && ID.test(value);
const clip = (s: unknown, n = MAX_TEXT): string => String(s ?? "").slice(0, n);
const plain = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));

export type OpenResult = { created: true; record: TurnRecord } | { created: false; record: TurnRecord };

export type PageReply = { kind: string; reply: string; value: string };
export type Shown = { kind: string; value: string; places: string[]; jobId: string };
export type TranscriptTurn = {
  turnId: string;
  seq: number;
  at: string;
  startedAt: string;
  text: string;
  said: string;
  /** The session language of the turn. */
  lang?: string;
  joins: string[];
  decision: string;
  by: string;
  reply: string;
  jobs: TurnJob[];
  ignored: string;
  aborted: boolean;
  /** `restart` when a crash closed it before it committed. */
  interrupted: string;
  truncated: { spoken: string; unsaid: string } | null;
  /** `page` for an exchange the page answered itself (by: its kind); a page reply on a server turn is in `page`. */
  page: PageReply | null;
  /** The check-in step a page exchange belongs to. */
  step: string;
  shown: Shown[];
};
export type TranscriptItem =
  | { kind: "turn"; turn: TranscriptTurn }
  | { kind: "answer"; jobId: string; turnId: string; status: string; text: string; at: string; truncated: { spoken: string; unsaid: string } | null };
export type Transcript = { conversation: string; known: boolean; entries: number; items: TranscriptItem[]; open: TurnRecord[]; superseded: string[] };

/** Deletes a purge's rows from the SQLite file (pi-durable has no delete). Idempotent: a second run deletes nothing. */
export type Shredder = (purge: Purge, jobConversations: number[]) => Promise<Record<string, number>>;
export type JobLookup = (jobId: string) => Promise<{ conversationId: number; status: string } | undefined>;
export type PurgeResult = { conversation: string; purged: boolean; already?: boolean; turns: number; jobs: number; jobsKept: string[]; rows: Record<string, number>; reason: string };

export class TurnJournal {
  readonly #session: Session;
  readonly #ctx: Context;
  #shred: Shredder | undefined;
  #jobs: JobLookup | undefined;
  #onPurge: ((result: PurgeResult) => void) | undefined;
  #compact: (() => Promise<Record<string, number>>) | undefined;
  #draining: Promise<void> = Promise.resolve();

  constructor(session: Session, ctx: Context = BACKGROUND_CONTEXT) {
    this.#session = session;
    this.#ctx = ctx;
  }

  /** Retention wiring: the SQL that deletes rows, the job reader (finished jobs go with their conversation), a tracer. */
  retention(options: { shred?: Shredder; jobs?: JobLookup; onPurge?: (result: PurgeResult) => void; compact?: () => Promise<Record<string, number>> }): void {
    if (options.compact) this.#compact = options.compact;
    if (options.shred) this.#shred = options.shred;
    if (options.jobs) this.#jobs = options.jobs;
    if (options.onPurge) this.#onPurge = options.onPurge;
  }

  async get(turnId: string): Promise<TurnRecord | undefined> {
    const record = await this.#session.snapshot(TurnDoc, turnId, this.#ctx);
    return record && record.conversation ? plain(record) : undefined;
  }

  async #conversation(tx: Tx, index: TurnsIndex, key: string): Promise<KnownConversation> {
    if (!index.conversations[key] && (index.ended ?? []).includes(key)) throw new ConversationEnded(key);
    if (!index.conversations[key]) {
      const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
      index.conversations = { ...index.conversations, [key]: { id: created.id, seq: 0, at: new Date().toISOString(), turns: [], jobs: [] } };
      index.order = [...index.order.filter((k) => k !== key), key];
      // The oldest conversation over the cap is purged (its rows deleted), never just forgotten with its rows on disk.
      while (index.order.length > MAX_CONVERSATIONS) await this.#tombstone(tx, index, index.order[0] as string, "evicted");
    }
    // The document's own node, not a copy: its seq and time are written with the commit.
    return index.conversations[key] as KnownConversation;
  }

  #member(known: KnownConversation, turnId: string): void {
    const turns = known.turns ?? [];
    if (!turns.includes(turnId)) known.turns = [...turns, turnId].slice(-MAX_MEMBERS);
  }

  /**
   * In one commit: the conversation leaves the index, its turn documents are retired, its job links go, and a purge
   * record is written. The rows themselves are deleted after the commit (`#drain`), and again after a crash.
   */
  async #tombstone(tx: Tx, index: TurnsIndex, key: string, reason: string): Promise<Purge | undefined> {
    const known = index.conversations[key];
    index.order = index.order.filter((k) => k !== key);
    if (!known) return undefined;
    const turns = [...(known.turns ?? [])];
    const turnSet = new Set(turns);
    const jobs = [...new Set([...(known.jobs ?? []), ...Object.entries(index.jobs).filter(([, t]) => turnSet.has(t)).map(([j]) => j)])];
    for (const turnId of turns) {
      try { await tx.retireDoc(TurnDoc, turnId); } catch { /* never created, or already retired */ }
    }
    const rest = { ...index.conversations };
    delete rest[key];
    index.conversations = rest;
    index.open = index.open.filter((id) => !turnSet.has(id));
    const jobSet = new Set(jobs);
    const links = { ...index.jobs };
    for (const j of jobs) delete links[j];
    index.jobs = links;
    index.jobOrder = index.jobOrder.filter((j) => !jobSet.has(j));
    index.cuts = (index.cuts ?? []).filter((c) => !jobSet.has(c.split(":")[0] as string));
    index.ended = [...(index.ended ?? []).filter((k) => k !== key), key].slice(-1000);
    const purge: Purge = { conversation: key, id: Number(known.id), turns, jobs, reason, at: new Date().toISOString() };
    index.purging = [...(index.purging ?? []), purge];
    return purge;
  }

  /** Delete the rows of every committed purge, then drop its record. Serialized; safe to run again after a crash. */
  async #drain(): Promise<PurgeResult[]> {
    const results: PurgeResult[] = [];
    const run = this.#draining.then(async () => {
      const index = await this.#session.snapshot(TurnsIndexDoc, this.#ctx);
      for (const purge of index?.purging ?? []) {
        const jobConversations: number[] = [];
        const kept: string[] = [];
        for (const jobId of purge.jobs) {
          const job = this.#jobs ? await this.#jobs(jobId).catch(() => undefined) : undefined;
          if (!job) continue;
          // A job still running for a guest who left is kept until it settles; the sweep takes it then.
          if (job.status === "running") kept.push(jobId);
          else jobConversations.push(job.conversationId);
        }
        const rows = this.#shred ? await this.#shred(purge, jobConversations) : {};
        await this.#session.commit(async (tx) => {
          const idx = await tx.doc(TurnsIndexDoc);
          idx.purging = (idx.purging ?? []).filter((p) => !(p.conversation === purge.conversation && p.id === purge.id));
          // Kept jobs wait in a purge record of their own, with no turns left to delete.
          if (kept.length) idx.purging = [...idx.purging, { ...purge, turns: [], jobs: kept, reason: purge.reason + "+job-running", id: -1 }];
        }, this.#ctx);
        const result: PurgeResult = { conversation: purge.conversation, purged: true, turns: purge.turns.length, jobs: jobConversations.length, jobsKept: kept, rows, reason: purge.reason };
        results.push(result);
        this.#onPurge?.(result);
      }
    });
    this.#draining = run.catch(() => {});
    await run;
    return results;
  }

  /** The end of a stay or visitor session: the conversation's turns, entries and finished jobs are deleted. Idempotent. */
  async purge(conversation: string, reason: string): Promise<PurgeResult> {
    const purge = await this.#session.commit(async (tx) => {
      const index = await tx.doc(TurnsIndexDoc);
      return this.#tombstone(tx, index, conversation, reason);
    }, this.#ctx);
    // Test hook: crash between the purge record and the deletion, to show a restart finishes it.
    if (purge && process.env.BELLBOT_TURNS_CRASH_AFTER_TOMBSTONE === "1") process.kill(process.pid, "SIGKILL");
    if (!purge) {
      await this.#drain();
      return { conversation, purged: false, already: true, turns: 0, jobs: 0, jobsKept: [], rows: {}, reason };
    }
    const done = await this.#drain();
    return done.find((r) => r.conversation === conversation) ?? { conversation, purged: true, turns: purge.turns.length, jobs: 0, jobsKept: [], rows: {}, reason };
  }

  /** Every conversation a stay (booking reference) had on this kiosk, purged at its session end or checkout. */
  async purgeReference(reference: string, reason: string): Promise<PurgeResult[]> {
    const index = await this.#session.snapshot(TurnsIndexDoc, this.#ctx);
    const keys = Object.entries(index?.conversations ?? {}).filter(([, c]) => c.reference === reference).map(([k]) => k);
    const out: PurgeResult[] = [];
    for (const key of keys) out.push(await this.purge(key, reason));
    return out;
  }

  /** TTL: a conversation with no exchange for `ttlMs` (and no open turn) is abandoned and purged; then pending purges resume. */
  async sweep(ttlMs: number, now = Date.now()): Promise<PurgeResult[]> {
    const index = await this.#session.snapshot(TurnsIndexDoc, this.#ctx);
    const open = new Set(index?.open ?? []);
    const stale = Object.entries(index?.conversations ?? {})
      .filter(([, c]) => now - Date.parse(c.at) > ttlMs && !(c.turns ?? []).some((t) => open.has(t)))
      .map(([k]) => k);
    const out: PurgeResult[] = [];
    for (const key of stale) out.push(await this.purge(key, "ttl"));
    if (!stale.length && (index?.purging ?? []).length) out.push(...(await this.#drain()));
    await this.compact();
    return out;
  }

  /** The concierge's utility conversations lose every turn before their latest reset (see retention.ts). */
  async compact(): Promise<Record<string, number>> {
    return this.#compact ? this.#compact().catch(() => ({})) : {};
  }

  /** Startup: purges a crash interrupted are finished. */
  async resumePurges(): Promise<PurgeResult[]> {
    return this.#drain();
  }

  /** Whether the store still holds this conversation (a purged or unknown one is not restorable). */
  async knows(conversation: string): Promise<boolean> {
    const index = await this.#session.snapshot(TurnsIndexDoc, this.#ctx);
    return !!index?.conversations[conversation];
  }

  /** The conversation's index entry, for traces and tests: id, last activity, reference, turn count. */
  async describe(conversation: string): Promise<{ id: number; at: string; reference: string; turns: number } | undefined> {
    const index = await this.#session.snapshot(TurnsIndexDoc, this.#ctx);
    const c = index?.conversations[conversation];
    return c ? { id: Number(c.id), at: c.at, reference: c.reference ?? "", turns: (c.turns ?? []).length } : undefined;
  }

  /** Test hook (BELLBOT_TURNS_CLOCK): move a conversation's last activity, as if the guest had been gone that long. */
  async backdate(conversation: string, ms: number): Promise<boolean> {
    return this.#session.commit(async (tx) => {
      const index = await tx.doc(TurnsIndexDoc);
      const c = index.conversations[conversation];
      if (!c) return false;
      c.at = new Date(Date.parse(c.at) - ms).toISOString();
      return true;
    }, this.#ctx);
  }

  async #append(tx: Tx, index: TurnsIndex, conversation: string, verb: Verb, data: Record<string, unknown>): Promise<void> {
    const known = await this.#conversation(tx, index, conversation);
    known.at = new Date().toISOString();
    await tx.appendEntry(TurnEntry, known.id, { data: entry(verb, data) });
  }

  /**
   * Open the turn under the page's id. The same id again answers the record it already has and writes
   * nothing: that is the dedupe a retry relies on. A turn that joins earlier ones supersedes them.
   */
  /** Throws ConversationEnded for a conversation already purged: the turn runs, unrecorded. */
  async open(turnId: string, conversation: string, start: { text: string; said: string; joins?: readonly string[]; reference?: string; lang?: string }): Promise<OpenResult> {
    const result = await this.#session.commit(async (tx) => {
      const record = await tx.doc(TurnDoc, turnId, { turnId });
      if (record.conversation) return { created: false as const, record: plain(record) as TurnRecord };
      const index = await tx.doc(TurnsIndexDoc);
      const known = await this.#conversation(tx, index, conversation);
      known.seq += 1;
      known.at = new Date().toISOString();
      this.#member(known, turnId);
      if (start.reference && validId(start.reference) && known.reference !== start.reference) known.reference = start.reference;
      Object.assign(record, {
        conversation, state: "open", seq: known.seq, startedAt: new Date().toISOString(),
        text: clip(start.text), said: clip(start.said), joins: (start.joins ?? []).filter(validId).slice(0, 4), lang: (start.lang ?? "").slice(0, 3),
      });
      index.open = [...index.open, turnId];
      for (const earlier of record.joins) await this.#append(tx, index, conversation, "turn.superseded", { turnId: earlier, by: turnId });
      return { created: true as const, record: plain(record) as TurnRecord };
    }, this.#ctx);
    if ((await this.#session.snapshot(TurnsIndexDoc, this.#ctx))?.purging?.length) void this.#drain().catch(() => {});
    return result;
  }

  /**
   * A reply the page made itself, recorded under the page's own id (a repeat writes nothing). With `onTurn` it is an
   * entry on that server turn (the guest's words are already there); otherwise it is an exchange of its own.
   */
  async page(pageId: string, conversation: string, item: { said: string; reply: string; kind: string; step?: string; value?: string; onTurn?: string }): Promise<boolean> {
    return this.#ended(this.#session.commit(async (tx) => {
      const record = await tx.doc(TurnDoc, pageId, { turnId: pageId });
      if (record.conversation) return false;
      const index = await tx.doc(TurnsIndexDoc);
      const known = await this.#conversation(tx, index, conversation);
      this.#member(known, pageId);
      const now = new Date().toISOString();
      Object.assign(record, { conversation, state: "committed", startedAt: now, endedAt: now, text: clip(item.said), said: clip(item.said),
        reply: clip(item.reply, 4000), decision: "page", by: clip(item.kind, 20) });
      if (item.onTurn && validId(item.onTurn)) {
        await this.#append(tx, index, conversation, "turn.page", { turnId: item.onTurn, pageId, said: clip(item.said), reply: clip(item.reply, 4000), kind: clip(item.kind, 20), value: clip(item.value, 200) });
        return true;
      }
      known.seq += 1;
      record.seq = known.seq;
      await this.#append(tx, index, conversation, "page.exchange", { turnId: pageId, seq: known.seq, said: clip(item.said), reply: clip(item.reply, 4000),
        kind: clip(item.kind, 20), step: clip(item.step, 20), value: clip(item.value, 200), startedAt: now });
      return true;
    }, this.#ctx));
  }

  /** A write refused because its conversation ended reads as "not recorded", not as a failure. */
  async #ended<T>(write: Promise<T>): Promise<T | false> {
    try { return await write; } catch (error) { if (error instanceof ConversationEnded) return false; throw error; }
  }

  /** A map or route the server opened on the page, on the turn that opened it (or the job's turn). */
  async shown(turnId: string, conversation: string, show: { kind: string; value: string; places?: readonly string[]; jobId?: string }): Promise<void> {
    await this.#session.commit(async (tx) => {
      const index = await tx.doc(TurnsIndexDoc);
      const origin = show.jobId ? index.jobs[show.jobId] : undefined;
      const owner = turnId || origin || "";
      const record = owner ? await tx.doc(TurnDoc, owner, { turnId: owner }) : undefined;
      const key = record?.conversation || conversation;
      if (!key || !index.conversations[key]) return;
      await this.#append(tx, index, key, "turn.shown", { turnId: owner, jobId: show.jobId ?? "", kind: clip(show.kind, 20), value: clip(show.value, 200),
        places: (show.places ?? []).slice(0, 8).map((p) => clip(p, 120)) });
    }, this.#ctx);
  }

  /** A job's spoken answer cut by the guest: once per (job, cut number). */
  async answerTruncated(jobId: string, cut: { spoken: string; unsaid: string; n: number; conversation?: string }): Promise<boolean> {
    return this.#session.commit(async (tx) => {
      const index = await tx.doc(TurnsIndexDoc);
      const key = `${jobId}:${cut.n}`;
      if ((index.cuts ?? []).includes(key)) return false;
      const turnId = index.jobs[jobId] ?? "";
      const origin = turnId ? await tx.doc(TurnDoc, turnId, { turnId }) : undefined;
      const conversation = origin?.conversation || (validId(cut.conversation) ? cut.conversation : "");
      if (!conversation || !index.conversations[conversation]) return false;
      index.cuts = [...(index.cuts ?? []), key].slice(-MAX_JOB_LINKS);
      await this.#append(tx, index, conversation, "answer.truncated", { jobId, turnId, spoken: clip(cut.spoken), unsaid: clip(cut.unsaid), n: cut.n });
      return true;
    }, this.#ctx);
  }

  /** While open: the decision, the reply so far (per clause), a job. After the commit only a job link is kept. */
  async note(turnId: string, patch: { decision?: string; by?: string; reply?: string; ignored?: string; job?: TurnJob }): Promise<void> {
    await this.#session.commit(async (tx) => {
      const record = await tx.doc(TurnDoc, turnId, { turnId });
      if (!record.conversation) return;
      if (patch.job && validId(patch.job.id)) {
        const job = { id: patch.job.id, action: clip(patch.job.action, 20) };
        if (!record.jobs.some((j) => j.id === job.id && j.action === job.action)) {
          record.jobs.push(job);
          const index = await tx.doc(TurnsIndexDoc);
          const owner = index.conversations[record.conversation];
          if (owner && !(owner.jobs ?? []).includes(job.id)) owner.jobs = [...(owner.jobs ?? []), job.id].slice(-MAX_JOB_LINKS);
          if (job.action === "started" && !index.jobs[job.id]) {
            index.jobs = { ...index.jobs, [job.id]: turnId };
            index.jobOrder = [...index.jobOrder, job.id];
            while (index.jobOrder.length > MAX_JOB_LINKS) {
              const gone = index.jobOrder.shift() as string;
              const rest = { ...index.jobs };
              delete rest[gone];
              index.jobs = rest;
            }
          }
          // After the exchange committed, a job that the turn admitted later is its own entry.
          if (record.state !== "open") await this.#append(tx, index, record.conversation, "turn.job", { turnId, jobId: job.id, action: job.action });
        }
      }
      if (record.state !== "open") return;
      if (patch.decision !== undefined) record.decision = clip(patch.decision, 20);
      if (patch.by !== undefined) record.by = clip(patch.by, 20);
      if (patch.reply !== undefined) record.reply = clip(patch.reply, 4000);
      if (patch.ignored !== undefined) record.ignored = clip(patch.ignored, 20);
    }, this.#ctx);
  }

  /** The exchange is complete: append `turn.committed` once. Later calls change nothing. */
  async commit(turnId: string, final: { reply?: string; aborted?: boolean; drop?: boolean }): Promise<void> {
    await this.#session.commit(async (tx) => {
      const record = await tx.doc(TurnDoc, turnId, { turnId });
      if (!record.conversation || record.state !== "open") return;
      const index = await tx.doc(TurnsIndexDoc);
      index.open = index.open.filter((id) => id !== turnId);
      if (final.reply !== undefined) record.reply = clip(final.reply, 4000);
      record.aborted = final.aborted === true;
      record.endedAt = new Date().toISOString();
      // A backchannel is not a turn: nothing is appended, the record only remembers the id was seen.
      if (final.drop) { record.state = "dropped"; return; }
      record.state = "committed";
      await this.#append(tx, index, record.conversation, "turn.committed", {
        turnId, seq: record.seq, text: record.text, said: record.said, lang: record.lang ?? "", joins: record.joins, decision: record.decision, by: record.by,
        reply: record.reply, jobs: record.jobs, ignored: record.ignored, aborted: record.aborted, startedAt: record.startedAt,
      });
    }, this.#ctx);
  }

  /** A barge-in cut the reply: the full text stays, this records what was heard and what was not. Once per turn. */
  async truncate(turnId: string, cut: { spoken: string; unsaid: string }): Promise<boolean> {
    return this.#session.commit(async (tx) => {
      const record = await tx.doc(TurnDoc, turnId, { turnId });
      if (!record.conversation || record.truncated || record.state === "dropped") return false;
      record.truncated = true;
      const index = await tx.doc(TurnsIndexDoc);
      await this.#append(tx, index, record.conversation, "reply.truncated", { turnId, spoken: clip(cut.spoken), unsaid: clip(cut.unsaid) });
      return true;
    }, this.#ctx);
  }

  /** A job's answer as it was delivered to the guest, next to the turn that asked for it. */
  async answer(jobId: string, delivered: { status: string; text: string; conversation?: string }): Promise<boolean> {
    return this.#session.commit(async (tx) => {
      const index = await tx.doc(TurnsIndexDoc);
      const turnId = index.jobs[jobId] ?? "";
      const origin = turnId ? await tx.doc(TurnDoc, turnId, { turnId }) : undefined;
      const conversation = origin?.conversation || (validId(delivered.conversation) ? delivered.conversation : "");
      if (!conversation || (!index.conversations[conversation] && (index.ended ?? []).includes(conversation))) return false;
      await this.#append(tx, index, conversation, "job.answer", { jobId, turnId, status: clip(delivered.status, 20), text: clip(delivered.text, 4000) });
      return true;
    }, this.#ctx);
  }

  /** The conversation a job was started in, if this store linked it. */
  async conversationOfJob(jobId: string): Promise<string | undefined> {
    const index = await this.#session.snapshot(TurnsIndexDoc, this.#ctx);
    const turnId = index?.jobs[jobId];
    return turnId ? (await this.get(turnId))?.conversation : undefined;
  }

  /** Startup: every turn a crash left open is closed with what it has, or dropped when it heard nothing. */
  async recover(): Promise<{ closed: string[]; dropped: string[] }> {
    return this.#session.commit(async (tx) => {
      const index = await tx.doc(TurnsIndexDoc);
      const closed: string[] = [], dropped: string[] = [];
      for (const turnId of index.open.slice()) {
        const record = await tx.doc(TurnDoc, turnId, { turnId });
        index.open = index.open.filter((id) => id !== turnId);
        if (!record.conversation || record.state !== "open") continue;
        record.endedAt = new Date().toISOString();
        if (!record.text.trim()) { record.state = "dropped"; dropped.push(turnId); continue; }
        record.state = "interrupted";
        await this.#append(tx, index, record.conversation, "turn.interrupted", {
          turnId, seq: record.seq, text: record.text, said: record.said, lang: record.lang ?? "", joins: record.joins, decision: record.decision, by: record.by,
          reply: record.reply, jobs: record.jobs, reason: "restart", startedAt: record.startedAt,
        });
        closed.push(turnId);
      }
      return { closed, dropped };
    }, this.#ctx);
  }

  /** The raw journal of one page conversation, oldest first. */
  async journal(conversation: string): Promise<JsonObject[]> {
    const index = await this.#session.snapshot(TurnsIndexDoc, this.#ctx);
    const known = index?.conversations[conversation];
    if (!known) return [];
    // Every page of the conversation, newest first as the scan gives them, then reversed: nothing is cut at 400.
    const out: JsonObject[] = [];
    let cursor: unknown;
    do {
      const page = await this.#session.commit(async (tx) => tx.scanEntries({ conversationId: known.id }, TURNS_PAGE, cursor as never), this.#ctx);
      out.push(...page.items.map((item) => (item.data ?? {}) as JsonObject));
      cursor = page.next;
    } while (cursor !== undefined && out.length < MAX_ENTRIES_READ);
    return plain(out).reverse();
  }

  /**
   * The folded conversation: committed and interrupted turns and the page's own exchanges, minus superseded turns (their
   * jobs move to the turn that superseded them), with their cuts, page replies, maps shown, jobs and answers.
   */
  async transcript(conversation: string): Promise<Transcript> {
    const known = await this.knows(conversation);
    const lines = await this.journal(conversation);
    const superseded = new Map<string, string>();
    const turns = new Map<string, TranscriptTurn>();
    // A cut, a page reply or a map can land before its turn commits (the page reports it while the stream still runs).
    const cuts = new Map<string, { spoken: string; unsaid: string }>();
    const pages = new Map<string, { page: PageReply; said: string; at: string }>();
    const shows = new Map<string, Shown[]>();
    const answerCuts = new Map<string, { spoken: string; unsaid: string }>();
    const items: TranscriptItem[] = [];
    const blank = (turnId: string, line: JsonObject): TranscriptTurn => ({
      turnId, seq: Number(line.seq) || 0, at: String(line.at ?? ""), startedAt: String(line.startedAt ?? ""), text: "", said: "", joins: [],
      decision: "", by: "", reply: "", jobs: [], ignored: "", aborted: false, interrupted: "", truncated: null, page: null, step: "", shown: [],
    });
    for (const line of lines) {
      const type = String(line.type);
      const turnId = String(line.turnId ?? "");
      if (type === "turn.superseded") superseded.set(turnId, String(line.by ?? ""));
      else if (type === "turn.committed" || type === "turn.interrupted") {
        const turn: TranscriptTurn = {
          ...blank(turnId, line),
          text: String(line.text ?? ""), said: String(line.said ?? ""), lang: String(line.lang ?? ""), joins: (line.joins as string[] | undefined) ?? [],
          decision: String(line.decision ?? ""), by: String(line.by ?? ""), reply: String(line.reply ?? ""),
          jobs: ((line.jobs as TurnJob[] | undefined) ?? []).map((j) => ({ ...j })), ignored: String(line.ignored ?? ""),
          aborted: line.aborted === true, interrupted: type === "turn.interrupted" ? String(line.reason ?? "restart") : "",
          truncated: cuts.get(turnId) ?? null, page: pages.get(turnId)?.page ?? null, shown: shows.get(turnId) ?? [],
        };
        pages.delete(turnId);
        turns.set(turnId, turn);
        items.push({ kind: "turn", turn });
      } else if (type === "page.exchange") {
        const turn: TranscriptTurn = { ...blank(turnId, line), text: String(line.said ?? ""), said: String(line.said ?? ""), decision: "page",
          by: String(line.kind ?? ""), reply: String(line.reply ?? ""), step: String(line.step ?? ""),
          page: { kind: String(line.kind ?? ""), reply: String(line.reply ?? ""), value: String(line.value ?? "") } };
        turns.set(turnId, turn);
        items.push({ kind: "turn", turn });
      } else if (type === "turn.page") {
        const page = { kind: String(line.kind ?? ""), reply: String(line.reply ?? ""), value: String(line.value ?? "") };
        const turn = turns.get(turnId);
        if (turn) turn.page = page;
        else pages.set(turnId, { page, said: String(line.said ?? ""), at: String(line.at ?? "") });
      } else if (type === "turn.shown") {
        const shown: Shown = { kind: String(line.kind ?? ""), value: String(line.value ?? ""), places: (line.places as string[] | undefined) ?? [], jobId: String(line.jobId ?? "") };
        const turn = turns.get(turnId);
        if (turn) turn.shown.push(shown);
        else shows.set(turnId, [...(shows.get(turnId) ?? []), shown]);
      } else if (type === "turn.job") {
        const turn = turns.get(turnId);
        const job = { id: String(line.jobId), action: String(line.action) };
        if (turn && !turn.jobs.some((j) => j.id === job.id && j.action === job.action)) turn.jobs.push(job);
      } else if (type === "reply.truncated") {
        const cut = { spoken: String(line.spoken ?? ""), unsaid: String(line.unsaid ?? "") };
        cuts.set(turnId, cut);
        const turn = turns.get(turnId);
        if (turn) turn.truncated = cut;
      } else if (type === "job.answer") {
        const jobId = String(line.jobId);
        items.push({ kind: "answer", jobId, turnId, status: String(line.status ?? ""), text: String(line.text ?? ""), at: String(line.at ?? ""), truncated: null });
      } else if (type === "answer.truncated") {
        const jobId = String(line.jobId);
        const cut = { spoken: String(line.spoken ?? ""), unsaid: String(line.unsaid ?? "") };
        // The cut belongs to the latest answer of that job already told; one told after it is a later delivery.
        const told = [...items].reverse().find((i) => i.kind === "answer" && i.jobId === jobId);
        if (told && told.kind === "answer" && !told.truncated) told.truncated = cut;
        else answerCuts.set(jobId, cut);
      }
    }
    // A page reply whose server turn never committed (the page dropped the stream first) is an exchange of its own.
    for (const [turnId, p] of pages) {
      const turn: TranscriptTurn = { ...blank(turnId, {}), at: p.at, text: p.said, said: p.said, decision: "page", by: p.page.kind, reply: p.page.reply, page: p.page };
      turns.set(turnId, turn);
      items.push({ kind: "turn", turn });
    }
    for (const item of items) if (item.kind === "answer" && !item.truncated && answerCuts.has(item.jobId)) item.truncated = answerCuts.get(item.jobId) ?? null;
    // A superseded turn's jobs (and maps) move to the turn that superseded it, following a chain of joins.
    const heir = (turnId: string): string => {
      let at = turnId;
      for (let i = 0; i < 8 && superseded.has(at); i++) at = superseded.get(at) as string;
      return at;
    };
    for (const [gone] of superseded) {
      const from = turns.get(gone);
      const to = turns.get(heir(gone));
      if (!from || !to || from === to) continue;
      for (const j of from.jobs) if (!to.jobs.some((x) => x.id === j.id && x.action === j.action)) to.jobs.push({ ...j, from: gone } as TurnJob);
      to.shown.push(...from.shown);
    }
    const index = await this.#session.snapshot(TurnsIndexDoc, this.#ctx);
    const open: TurnRecord[] = [];
    for (const turnId of index?.open ?? []) {
      const record = await this.get(turnId);
      if (record && record.conversation === conversation && record.state === "open") open.push(record);
    }
    // A superseded turn with jobs nobody inherited (its heir never committed) stays visible, so its jobs are not lost.
    return {
      conversation,
      known,
      entries: lines.length,
      items: items.filter((item) => item.kind !== "turn" || !superseded.has(item.turn.turnId) || (item.turn.jobs.length > 0 && !turns.has(heir(item.turn.turnId)))),
      open,
      superseded: [...superseded.keys()],
    };
  }
}
