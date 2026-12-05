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

export const MAX_CONVERSATIONS = 20; // page conversations the index remembers, oldest forgotten first
export const MAX_TURNS_READ = 400; // journal entries a transcript reads back
const MAX_JOB_LINKS = 200;
const MAX_TEXT = 1200;

export type TurnState = "open" | "committed" | "interrupted" | "dropped";
export type TurnJob = { id: string; action: string };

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

type TurnsIndex = {
  conversations: Record<string, { id: ConversationId; seq: number; at: string }>;
  order: string[];
  open: string[];
  /** job id -> the turn that started it, so a delivered answer lands next to its question. */
  jobs: Record<string, string>;
  jobOrder: string[];
};

const TurnDoc = defineDocFamily<TurnRecord, { turnId: string }>({
  kind: "bellbot.turn",
  version: 1,
  scope: "session",
  family: true,
  initial: (seed) => ({
    turnId: String(seed.turnId), conversation: "", state: "open", seq: 0, startedAt: "", text: "", said: "", joins: [],
    decision: "", by: "", reply: "", jobs: [], ignored: "", aborted: false, truncated: false, endedAt: "",
  }),
  checkpointWhen: () => false,
});

const TurnsIndexDoc = defineDoc<TurnsIndex>({
  kind: "bellbot.turns.index",
  version: 1,
  scope: "session",
  initial: () => ({ conversations: {}, order: [], open: [], jobs: {}, jobOrder: [] }),
  checkpointWhen: () => false,
});

/** The turn journal: append-only, one conversation per page conversation. */
const TurnEntry = defineEntry<JsonObject>("bellbot.turns");

/* The vocabulary, and the only keys each verb may carry. Nothing else is ever written: a partial or a
   level has no verb and no key to travel in. */
const VERBS = {
  "turn.committed": ["turnId", "seq", "text", "said", "joins", "decision", "by", "reply", "jobs", "ignored", "aborted", "startedAt"],
  "turn.interrupted": ["turnId", "seq", "text", "said", "joins", "decision", "by", "reply", "jobs", "reason", "startedAt"],
  "turn.superseded": ["turnId", "by"],
  "turn.job": ["turnId", "jobId", "action"],
  "reply.truncated": ["turnId", "spoken", "unsaid"],
  "job.answer": ["jobId", "turnId", "status", "text"],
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

export type TranscriptTurn = {
  turnId: string;
  seq: number;
  at: string;
  startedAt: string;
  text: string;
  said: string;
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
};
export type TranscriptItem =
  | { kind: "turn"; turn: TranscriptTurn }
  | { kind: "answer"; jobId: string; turnId: string; status: string; text: string; at: string };
export type Transcript = { conversation: string; items: TranscriptItem[]; open: TurnRecord[]; superseded: string[] };

export class TurnJournal {
  readonly #session: Session;
  readonly #ctx: Context;

  constructor(session: Session, ctx: Context = BACKGROUND_CONTEXT) {
    this.#session = session;
    this.#ctx = ctx;
  }

  async get(turnId: string): Promise<TurnRecord | undefined> {
    const record = await this.#session.snapshot(TurnDoc, turnId, this.#ctx);
    return record && record.conversation ? plain(record) : undefined;
  }

  async #conversation(tx: Tx, index: TurnsIndex, key: string): Promise<{ id: ConversationId; seq: number; at: string }> {
    if (!index.conversations[key]) {
      const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
      index.conversations = { ...index.conversations, [key]: { id: created.id, seq: 0, at: new Date().toISOString() } };
      index.order = [...index.order.filter((k) => k !== key), key];
      while (index.order.length > MAX_CONVERSATIONS) {
        const dropped = index.order.shift() as string;
        const rest = { ...index.conversations };
        delete rest[dropped];
        index.conversations = rest;
      }
    }
    // The document's own node, not a copy: its seq and time are written with the commit.
    return index.conversations[key] as { id: ConversationId; seq: number; at: string };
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
  async open(turnId: string, conversation: string, start: { text: string; said: string; joins?: readonly string[] }): Promise<OpenResult> {
    return this.#session.commit(async (tx) => {
      const record = await tx.doc(TurnDoc, turnId, { turnId });
      if (record.conversation) return { created: false as const, record: plain(record) as TurnRecord };
      const index = await tx.doc(TurnsIndexDoc);
      const known = await this.#conversation(tx, index, conversation);
      known.seq += 1;
      Object.assign(record, {
        conversation, state: "open", seq: known.seq, startedAt: new Date().toISOString(),
        text: clip(start.text), said: clip(start.said), joins: (start.joins ?? []).filter(validId).slice(0, 4),
      });
      index.open = [...index.open, turnId];
      for (const earlier of record.joins) await this.#append(tx, index, conversation, "turn.superseded", { turnId: earlier, by: turnId });
      return { created: true as const, record: plain(record) as TurnRecord };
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
        turnId, seq: record.seq, text: record.text, said: record.said, joins: record.joins, decision: record.decision, by: record.by,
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
      if (!conversation) return false;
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
          turnId, seq: record.seq, text: record.text, said: record.said, joins: record.joins, decision: record.decision, by: record.by,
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
    const page = await this.#session.commit(async (tx) => tx.scanEntries({ conversationId: known.id }, MAX_TURNS_READ), this.#ctx);
    return plain(page.items.map((item) => (item.data ?? {}) as JsonObject)).reverse();
  }

  /** The folded conversation: committed and interrupted turns, minus superseded ones, with their cuts, jobs and answers. */
  async transcript(conversation: string): Promise<Transcript> {
    const lines = await this.journal(conversation);
    const superseded = new Set<string>();
    const turns = new Map<string, TranscriptTurn>();
    // A cut can land before its turn commits (the page reports it while the stream still follows a job).
    const cuts = new Map<string, { spoken: string; unsaid: string }>();
    const items: TranscriptItem[] = [];
    for (const line of lines) {
      const type = String(line.type);
      const turnId = String(line.turnId ?? "");
      if (type === "turn.superseded") superseded.add(turnId);
      else if (type === "turn.committed" || type === "turn.interrupted") {
        const turn: TranscriptTurn = {
          turnId, seq: Number(line.seq) || 0, at: String(line.at ?? ""), startedAt: String(line.startedAt ?? ""),
          text: String(line.text ?? ""), said: String(line.said ?? ""), joins: (line.joins as string[] | undefined) ?? [],
          decision: String(line.decision ?? ""), by: String(line.by ?? ""), reply: String(line.reply ?? ""),
          jobs: ((line.jobs as TurnJob[] | undefined) ?? []).map((j) => ({ ...j })), ignored: String(line.ignored ?? ""),
          aborted: line.aborted === true, interrupted: type === "turn.interrupted" ? String(line.reason ?? "restart") : "",
          truncated: cuts.get(turnId) ?? null,
        };
        turns.set(turnId, turn);
        items.push({ kind: "turn", turn });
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
        items.push({ kind: "answer", jobId: String(line.jobId), turnId, status: String(line.status ?? ""), text: String(line.text ?? ""), at: String(line.at ?? "") });
      }
    }
    const index = await this.#session.snapshot(TurnsIndexDoc, this.#ctx);
    const open: TurnRecord[] = [];
    for (const turnId of index?.open ?? []) {
      const record = await this.get(turnId);
      if (record && record.conversation === conversation && record.state === "open") open.push(record);
    }
    return {
      conversation,
      items: items.filter((item) => item.kind !== "turn" || !superseded.has(item.turn.turnId)),
      open,
      superseded: [...superseded],
    };
  }
}
