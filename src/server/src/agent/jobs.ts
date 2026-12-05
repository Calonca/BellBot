/**
 * Tier 3, the big model, as durable jobs on pi-durable (docs/voice-architecture.md, "The four tiers").
 *
 * One job is one ownerless Conversation in the orchestrator's Harness (the same SQLite file as the
 * stay ledger), with its own provider session identity, its own agent (the big model, the
 * `concierge-delegate` extension, a turn limit) and its own documents:
 *
 *   - `bellbot.jobs` (session scope): job id -> conversation id, newest last. How a restart finds them.
 *   - `bellbot.job` (conversation scope): question, status, the latest progress lines, steers, the
 *     answer, and the tool outputs that verify it. What the live model reads for "any update?".
 *
 * The steps themselves are pi-durable's own entries: the input (requestId `job:<id>`), each model turn,
 * each tool call and result. Progress lines are written by code inside the tools, never by the model,
 * so a status can never carry an invented fact. A follow-up that changes the request is a steer
 * (`whenBusy: "steer"`); "never mind" is `conversation.abort`; a restart re-acquires the submission by
 * its requestId and either sees it finish or reports the job interrupted.
 *
 * Live turns never touch these conversations: a running job cannot serialize the live path.
 */
import vm from "node:vm";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  AssistantEntry,
  ConversationIdle,
  LiveDoc,
  configure,
  defineDoc,
  defineExtension,
  defineTool,
  type Conversation,
  type Extension,
  type ModelRef,
  type Session,
} from "@earendil-works/pi-durable";
import type { AssistantMessage } from "@earendil-works/pi-ai";
type Settled = { status: "done"; answer?: unknown; detail?: unknown } | { status: "unanswered"; reason: string; detail?: unknown };
import type { Context } from "@earendil-works/chord/context";
import type { Config } from "../config.ts";
import { log } from "../log.ts";

/* ------------------------------------------------------------------------------------ prompt */
export const JOB_SYSTEM = (facts: string): string =>
  "You are the planning mind behind BellBot, the night concierge robot at Maison du Rhin, Marktplatz, Basel. " +
  "BellBot told the guest it is looking into their question; your final reply is spoken next, in BellBot's voice. " +
  "Use the tools to look up the hotel's facts, places in the city guide, walking routes and the guest's booking " +
  "before you answer. Answer in at most four short spoken sentences, plain text, no lists or markdown. " +
  "You may use general knowledge of Basel, but never state an opening hour, a time, a price or a phone number " +
  "unless a tool returned it: say it is worth checking instead. Never say you booked, ordered or reserved " +
  "anything: rides and bookings are offered separately by the kiosk.\n" + facts;

/* ------------------------------------------------------------------------------- documents */
export type JobStatus = "running" | "done" | "failed" | "cancelled" | "interrupted";
export type JobProgress = { at: number; text: string };
export type JobState = {
  id: string;
  question: string;
  lang: string;
  reference: string;
  status: JobStatus;
  progress: JobProgress[];
  steers: string[];
  answer: string;
  /** Text that tools returned: the only source a time or a price in the answer may come from. */
  verified: string[];
  model: string;
  startedAt: number;
  doneAt: number;
  reason: string;
  /** The submission whose settlement carries the answer: the input, or the fallback's `continue`. */
  submission: string;
};
export type JobView = Readonly<JobState> & { conversationId: number };

export const JobDoc = defineDoc<JobState>({
  kind: "bellbot.job",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({
    id: "", question: "", lang: "", reference: "", status: "running", progress: [], steers: [], answer: "",
    verified: [], model: "", startedAt: 0, doneAt: 0, reason: "", submission: "",
  }),
  checkpointWhen: () => true,
});

export const JobsIndexDoc = defineDoc<{ jobs: Record<string, number>; order: string[] }>({
  kind: "bellbot.jobs",
  version: 1,
  scope: "session",
  initial: () => ({ jobs: {}, order: [] }),
  checkpointWhen: () => true,
});

const MAX_PROGRESS = 5;
const MAX_JOBS = 50;

/* ---------------------------------------------------------------------------------- tools */
type Stop = { name: string; category: string; aliases: string[]; meters: number; minutes: number; directions: string[] };

/** The page's offline city guide (src/web-app/js/places.js), read once, the same data the map shows. */
const loadGuide = (webRoot: string): Stop[] => {
  try {
    const source = readFileSync(path.join(webRoot, "js/places.js"), "utf8");
    const sandbox = { window: {} as { BaselGuide?: { stops: Stop[] } } };
    vm.runInNewContext(source, sandbox, { timeout: 500 });
    return sandbox.window.BaselGuide?.stops ?? [];
  } catch (error) {
    log("jobs: the city guide did not load:", error instanceof Error ? error.message : String(error));
    return [];
  }
};

const words = (s: string): string => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();

export type JobDeps = {
  facts: string;
  webRoot: string;
  /** A stay's snapshot by booking reference; bound after the durable store opens. */
  readBooking?: (reference: string) => Promise<unknown>;
  /** Told after every committed change of a job, for the page's stream. */
  changed: (conversationId: number) => void;
};

const STATUS_FOR: Record<string, string> = {
  hotel_facts: "Checking the hotel's own information",
  places: "Looking through the city guide",
  walking_route: "Working out the walking routes",
  booking: "Reading your booking",
};

export const delegateExtension = (deps: JobDeps): Extension => {
  const guide = loadGuide(deps.webRoot);
  /** Records the tool's output as verified and its fixed status line, in the tool's own commit. */
  const note = async (api: { conversationId: unknown; commit: <T>(c: (tx: never) => T | Promise<T>, ctx: Context) => Promise<T> }, tool: string, output: string, context: Context): Promise<void> => {
    await api.commit(async (tx: never) => {
      const job = await (tx as { doc: (t: typeof JobDoc, id: unknown) => Promise<JobState> }).doc(JobDoc, api.conversationId);
      job.verified.push(output.slice(0, 4000));
      job.progress.push({ at: Date.now(), text: STATUS_FOR[tool] ?? "Working on it" });
      if (job.progress.length > MAX_PROGRESS) job.progress.splice(0, job.progress.length - MAX_PROGRESS);
    }, context);
    deps.changed(api.conversationId as number);
  };
  const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });
  const stringArg = (description: string) => ({
    type: "object", properties: { query: { type: "string", maxLength: 120, description } }, required: ["query"], additionalProperties: false,
  });
  return defineExtension({
    name: "concierge-delegate",
    sections: [{ key: "concierge-delegate", tag: false, render: () => JOB_SYSTEM(deps.facts) }],
    tools: [
      defineTool({
        name: "hotel_facts",
        description: "The hotel's own facts: breakfast, check-in and check-out, Wi-Fi, gym, lifts, the way to Basel SBB.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
        replay: "safe",
        execute: async (_args, api, context) => {
          await note(api as never, "hotel_facts", deps.facts, context);
          return text(deps.facts);
        },
      }),
      defineTool({
        name: "places",
        description: "Search the hotel's city guide of central Basel by name or category (cafe, museum, cathedral, viewpoint, pharmacy, bridge, restaurant, garden). Returns names, categories and walking minutes from the hotel.",
        parameters: stringArg("A place name or category; empty for the whole guide"),
        replay: "safe",
        execute: async (args, api, context) => {
          const term = words(String((args as { query?: unknown }).query ?? ""));
          const padded = ` ${term} `;
          const found = ["", "basel", "places", "old town"].includes(term) ? guide : guide.filter((s) =>
            [s.name, s.category, ...s.aliases].some((entry) => {
              const label = ` ${words(entry)} `;
              return label.includes(padded) || padded.includes(label);
            }));
          const out = found.length === 0
            ? "No place in the guide matches. The guide covers central Basel only."
            : found.map((s) => `${s.name} (${s.category}): ${s.minutes} min walk from the hotel`).join("\n");
          await note(api as never, "places", out, context);
          return text(out);
        },
      }),
      defineTool({
        name: "walking_route",
        description: "Walking directions and minutes from the hotel to a place in the city guide.",
        parameters: stringArg("The place name"),
        replay: "safe",
        execute: async (args, api, context) => {
          const term = words(String((args as { query?: unknown }).query ?? ""));
          const stop = guide.find((s) => [s.name, ...s.aliases].some((a) => words(a) === term || words(a).includes(term) && term.length > 3));
          const out = stop === undefined
            ? "That place is not in the city guide; no route is known."
            : `${stop.name}: about ${stop.minutes} minutes on foot (${stop.meters} m). ${stop.directions.join(" ")}`;
          await note(api as never, "walking_route", out, context);
          return text(out);
        },
      }),
      defineTool({
        name: "booking",
        description: "The guest's booking: arrival, departure, room, car. Read only.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
        replay: "safe",
        execute: async (_args, api, context) => {
          let out = "No booking is linked to this conversation.";
          const state = await api.commit(async (tx) => ({ ...(await tx.doc(JobDoc, api.conversationId)) }), context);
          if (state.reference && deps.readBooking) {
            try {
              out = JSON.stringify(await deps.readBooking(state.reference)).slice(0, 2000);
            } catch (error) {
              out = `The booking could not be read (${error instanceof Error ? error.message : String(error)}).`;
            }
          }
          await note(api as never, "booking", out, context);
          return text(out);
        },
      }),
    ],
  });
};

/* ---------------------------------------------------------------------------- fact guard */
const TIME = /\b\d{1,2}[:.]\d{2}\b|\b\d{1,2}\s?(?:am|pm|uhr|h)\b|\b(?:noon|midnight)\b/gi;
const PRICE = /(?:CHF|Fr\.|SFr|€|\$|£)\s?\d+(?:[.,]\d+)?|\b\d+(?:[.,]\d+)?\s?(?:CHF|francs?|euros?|dollars?)\b/gi;
export const GUARD_LINE = "Opening hours and prices are worth checking before you go.";

/**
 * Code confirms facts: a sentence with a time or a price that no tool returned is dropped, and the
 * fixed guard line is added once. Numbers the guest's own words or the hotel facts carry pass.
 */
export const guardFacts = (answer: string, verified: readonly string[], question: string): { text: string; dropped: string[] } => {
  const source = (verified.join("\n") + "\n" + question).toLowerCase();
  const sentences = answer.replace(/\s+/g, " ").trim().match(/[^.!?]+[.!?]*/g) ?? [];
  const kept: string[] = [];
  const dropped: string[] = [];
  for (const raw of sentences) {
    const sentence = raw.trim();
    if (!sentence) continue;
    const claims = [...sentence.matchAll(TIME), ...sentence.matchAll(PRICE)].map((m) => m[0].toLowerCase().replace(/\s+/g, ""));
    const unverified = claims.filter((c) => !source.replace(/\s+/g, "").includes(c));
    if (unverified.length > 0) dropped.push(sentence);
    else kept.push(sentence);
  }
  let text = kept.join(" ");
  if (dropped.length > 0) text = (text ? text + " " : "") + GUARD_LINE;
  return { text: text || GUARD_LINE, dropped };
};

/* ------------------------------------------------------------------------------- the jobs */
export type JobEvent =
  | { t: "progress"; text: string }
  | { t: "status"; status: JobStatus; answer?: string; reason?: string };

export type StartOptions = { question: string; history?: readonly { role: string; content: string }[]; lang?: string; reference?: string; requestId?: string };

export type Jobs = {
  /** Admit a job; it runs in the background. Resolves once it is durable (conversation, documents, input). */
  start(options: StartOptions): Promise<JobView>;
  /** The job's state, as the live model reads it for "any update?". */
  get(id: string): Promise<JobView | undefined>;
  /** Fold a follow-up into a running job. False when the job is no longer running. */
  steer(id: string, text: string): Promise<boolean>;
  cancel(id: string): Promise<boolean>;
  /** Append one code-written status line (what a tool does on each step). */
  progress(id: string, text: string): Promise<void>;
  /** Listen to one job's changes; returns the unsubscribe. */
  watch(id: string, listener: (view: JobView) => void): () => void;
  /** Late binding of the booking reader (the store opens after the orchestrator). */
  setBookingReader(reader: (reference: string) => Promise<unknown>): void;
  /** Timings of the durable operations, for the overhead bench. */
  readonly timings: { create: number[]; progress: number[]; read: number[]; resume: number[] };
};

export type JobsOptions = {
  harness: Session & { conversation(id: never, ctx: Context): Promise<Conversation | undefined> };
  ctx: Context;
  cfg: Config;
  big: ModelRef;
  fallback: ModelRef;
  extension: Extension;
  deps: JobDeps;
  /** Jobs that were running when the process stopped are re-acquired here. */
  resume?: boolean;
};

const newJobId = (): string => `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const ms = (t0: number): number => performance.now() - t0;

const answerText = (message: AssistantMessage | undefined): string =>
  message === undefined ? "" : message.content.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();

export const openJobs = async (options: JobsOptions): Promise<Jobs> => {
  const { harness, ctx, cfg, big, fallback, extension, deps } = options;
  const listeners = new Map<number, Set<(view: JobView) => void>>();
  const ids = new Map<string, number>();
  const timings = { create: [] as number[], progress: [] as number[], read: [] as number[], resume: [] as number[] };
  const tracking = new Set<string>();

  const read = async (conversationId: number): Promise<JobView | undefined> => {
    const state = await harness.snapshot(JobDoc, conversationId as never, ctx);
    return state === undefined || state.id === "" ? undefined : { ...state, conversationId };
  };
  const notify = async (conversationId: number): Promise<void> => {
    const bucket = listeners.get(conversationId);
    if (!bucket || bucket.size === 0) return;
    const view = await read(conversationId);
    if (view) for (const listener of bucket) { try { listener(view); } catch { /* a closed stream */ } }
  };
  deps.changed = (conversationId) => { void notify(conversationId); };

  const update = async (conversationId: number, change: (job: JobState) => void): Promise<void> => {
    await harness.commit(async (tx) => change(await tx.doc(JobDoc, conversationId as never)), ctx);
    void notify(conversationId);
  };
  const progress = async (conversationId: number, text: string): Promise<void> => {
    const t0 = performance.now();
    await update(conversationId, (job) => {
      job.progress.push({ at: Date.now(), text });
      if (job.progress.length > MAX_PROGRESS) job.progress.splice(0, job.progress.length - MAX_PROGRESS);
    });
    timings.progress.push(ms(t0));
  };
  const conversationOf = async (id: string): Promise<number | undefined> => {
    const known = ids.get(id);
    if (known !== undefined) return known;
    const index = await harness.snapshot(JobsIndexDoc, ctx);
    const found = index?.jobs[id];
    if (found !== undefined) ids.set(id, found);
    return found;
  };

  /**
   * Wait for the job's run, under its budget, and settle its document once. The submission whose
   * settlement carries the answer is recorded in the job's document (the input, or after a model error
   * the `continue` on the fallback model), so a restart waits on exactly the run it left behind.
   */
  const track = async (id: string, conversationId: number): Promise<void> => {
    if (tracking.has(id)) return;
    tracking.add(id);
    try {
      const conversation = await harness.conversation(conversationId as never, ctx);
      if (conversation === undefined) return;
      const job = await read(conversationId);
      if (job === undefined || job.status !== "running") return;
      const deadline = job.startedAt + cfg.bigBudgetMs;
      let usedFallback = job.model === fallback.modelId;
      let submission = job.submission
        ? await (harness as unknown as { submission(id: string, ctx: Context): Promise<{ wait(ctx: Context): Promise<Settled> } | undefined> }).submission((/^\d+$/.test(job.submission) ? Number(job.submission) : job.submission) as never, ctx)
        : undefined;
      if (submission === undefined) {
        const admitted = await conversation.submit({ type: "input", content: job.question, requestId: `job:${id}` }, ctx);
        await harness.commit(async (tx) => { (await tx.doc(JobDoc, conversationId as never)).submission = String(admitted.id); }, ctx);
        submission = admitted as never;
      }
      for (;;) {
        let timer: NodeJS.Timeout | undefined;
        const settled = await Promise.race([
          (submission as { wait(ctx: Context): Promise<Settled> }).wait(ctx),
          new Promise<"budget">((resolve) => { timer = setTimeout(() => resolve("budget"), Math.max(0, deadline - Date.now())); }),
        ]);
        clearTimeout(timer);
        const now = await read(conversationId);
        if (now === undefined || now.status !== "running") return; // cancelled meanwhile: keep that
        if (settled === "budget") {
          await conversation.abort(ctx);
          await update(conversationId, (j) => { j.status = "failed"; j.reason = "budget"; j.doneAt = Date.now(); });
          return;
        }
        if (settled.status === "done" && settled.answer !== undefined) {
          // A steered run settles its input with the run's final answer: that is the one that counts.
          const entry = await conversation.commit((tx) => tx.entry(AssistantEntry, settled.answer as never), ctx);
          const message = entry?.model?.[0];
          const raw = answerText(message?.role === "assistant" ? message : undefined);
          const guarded = guardFacts(raw, now.verified, now.question);
          if (guarded.dropped.length > 0) log(`jobs: ${id} dropped ${guarded.dropped.length} unverified sentence(s): ${JSON.stringify(guarded.dropped).slice(0, 300)}`);
          await update(conversationId, (j) => { j.status = "done"; j.answer = guarded.text; j.doneAt = Date.now(); });
          return;
        }
        const reason = settled.status === "unanswered" ? settled.reason : "unknown";
        if (!usedFallback && (reason === "model_error" || reason === "no_model")) {
          usedFallback = true;
          const live = await harness.snapshot(LiveDoc, conversationId as never, ctx);
          log(`jobs: ${id} ${big.modelId} failed (${reason}: ${JSON.stringify(live?.runFailure?.detail ?? settled.detail ?? "").slice(0, 300)}); continuing on ${fallback.modelId}`);
          await conversation.configure({ model: fallback }, ctx);
          try {
            const again = await conversation.submit({ type: "continue" }, ctx);
            await update(conversationId, (j) => { j.model = fallback.modelId; j.submission = String(again.id); });
            submission = again as never;
            continue;
          } catch (error) {
            log(`jobs: ${id} could not continue:`, error instanceof Error ? error.message : String(error));
          }
        }
        await update(conversationId, (j) => {
          j.status = reason === "interrupted" || reason === "restart_limit" ? "interrupted" : reason === "aborted" ? "cancelled" : "failed";
          j.reason = reason;
          j.doneAt = Date.now();
        });
        return;
      }
    } catch (error) {
      // A close mid-job leaves the document "running": the next process re-acquires it.
      if (error instanceof Error && /closed/i.test(error.message)) return;
      log(`jobs: ${id} failed:`, error instanceof Error ? error.message : String(error));
      try { await update(conversationId, (j) => { if (j.status === "running") { j.status = "failed"; j.reason = "error"; j.doneAt = Date.now(); } }); } catch { /* closed */ }
    } finally {
      tracking.delete(id);
    }
  };

  const jobs: Jobs = {
    timings,
    setBookingReader: (reader) => { deps.readBooking = reader; },
    start: async (start) => {
      const t0 = performance.now();
      const id = newJobId();
      const context = (start.history ?? []).slice(-4).map((m) => `${m.role === "user" ? "Guest" : "BellBot"}: ${m.content}`).join("\n");
      const question = start.question.trim().slice(0, 1200);
      const content = context ? `Earlier in the conversation:\n${context}\n\nThe guest now asks: ${question}` : question;
      const conversationId = await harness.commit(async (tx) => {
        const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
        await configure(tx, created.id, { model: big, extensions: [extension], maxTurns: 6 });
        const job = await tx.doc(JobDoc, created.id);
        Object.assign(job, {
          id, question: content, lang: start.lang ?? "", reference: start.reference ?? "", status: "running",
          model: big.modelId, startedAt: Date.now(), progress: [{ at: Date.now(), text: "Thinking it through" }],
        });
        const index = await tx.doc(JobsIndexDoc);
        index.jobs[id] = created.id as unknown as number;
        index.order.push(id);
        while (index.order.length > MAX_JOBS) delete index.jobs[index.order.shift() as string];
        return created.id as unknown as number;
      }, ctx);
      ids.set(id, conversationId);
      timings.create.push(ms(t0));
      void track(id, conversationId);
      return (await read(conversationId)) as JobView;
    },
    get: async (id) => {
      const t0 = performance.now();
      const conversationId = await conversationOf(id);
      const view = conversationId === undefined ? undefined : await read(conversationId);
      timings.read.push(ms(t0));
      return view;
    },
    steer: async (id, text) => {
      const conversationId = await conversationOf(id);
      if (conversationId === undefined) return false;
      const job = await read(conversationId);
      const conversation = await harness.conversation(conversationId as never, ctx);
      if (job?.status !== "running" || conversation === undefined) return false;
      try {
        await conversation.submit({ type: "input", content: `The guest adds: ${text.slice(0, 600)}`, whenBusy: "steer", whenIdle: "reject", requestId: `steer:${id}:${job.steers.length}` }, ctx);
      } catch (error) {
        if (error instanceof ConversationIdle) return false;
        throw error;
      }
      await update(conversationId, (j) => { j.steers.push(text.slice(0, 600)); });
      await progress(conversationId, "Adjusting to what you just added");
      return true;
    },
    cancel: async (id) => {
      const conversationId = await conversationOf(id);
      if (conversationId === undefined) return false;
      const job = await read(conversationId);
      if (job?.status !== "running") return false;
      await update(conversationId, (j) => { j.status = "cancelled"; j.reason = "guest"; j.doneAt = Date.now(); });
      const conversation = await harness.conversation(conversationId as never, ctx);
      await conversation?.abort(ctx);
      return true;
    },
    progress: async (id, text) => {
      const conversationId = await conversationOf(id);
      if (conversationId !== undefined) await progress(conversationId, text);
    },
    watch: (id, listener) => {
      const conversationId = ids.get(id);
      if (conversationId === undefined) return () => {};
      const bucket = listeners.get(conversationId) ?? new Set();
      bucket.add(listener);
      listeners.set(conversationId, bucket);
      return () => { bucket.delete(listener); };
    },
  };

  // After a restart: every job that was running is tracked again. The same requestId finds the same
  // submission; a run the restart cut off ends `interrupted` and the document says so.
  if (options.resume !== false) {
    const t0 = performance.now();
    const index = await harness.snapshot(JobsIndexDoc, ctx);
    let resumed = 0;
    for (const id of index?.order ?? []) {
      const conversationId = index?.jobs[id];
      if (conversationId === undefined) continue;
      ids.set(id, conversationId);
      const job = await read(conversationId);
      if (job?.status !== "running") continue;
      resumed += 1;
      const live = await harness.snapshot(LiveDoc, conversationId as never, ctx);
      log(`jobs: resuming ${id} (run ${live?.run === undefined ? "not running" : "pending"})`);
      void track(id, conversationId);
    }
    timings.resume.push(ms(t0));
    if (resumed > 0) log(`jobs: ${resumed} job(s) re-acquired after the restart`);
  }
  return jobs;
};
