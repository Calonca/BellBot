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
import { log, trace } from "../log.ts";
import { HOTEL, placesForModel, type Maps } from "../maps/google.ts";

/* ------------------------------------------------------------------------------------ prompt */
/** Where the hotel is, said once: maps/google.ts HOTEL is the only source. */
export const HOTEL_WHERE = `${HOTEL.name}, at ${HOTEL.site}, ${HOTEL.address}, in the Dreispitz quarter of Basel`;
/** The guest hears BellBot say it: never "BellBot suggests". */
const FIRST_PERSON = "Write it exactly as BellBot will say it aloud to the guest: first person (I, we) and \"you\" for the guest. Never write " +
  "\"BellBot\" or speak of BellBot in the third person, and never mention a model, a tool or a system. ";
const JOB_RULES = "Answer in at most four short spoken sentences, plain text, no lists or markdown. " +
  "Never say you booked, ordered or reserved anything: rides and bookings are offered separately by the kiosk.";
/** The default, for a thinking model that takes no tools: code gathered the facts before it runs. */
export const JOB_SYSTEM_FACTS =
  `You are the planning mind behind BellBot, the night concierge robot at ${HOTEL_WHERE}. ` +
  "BellBot told the guest it is looking into their question; your final reply is spoken next, in BellBot's voice. " +
  "The message gives you the facts the hotel has verified: the hotel's own facts, places from its city guide with " +
  "walking times and directions, and the guest's booking when there is one. Those are the only facts you may state. " +
  "Name only places that appear in them, and never state an opening hour, a time, a price or a phone number that is " +
  "not in them. When the facts do not cover something, say so or say it is worth checking. " + FIRST_PERSON + JOB_RULES;
/** The fallback (plain 70B), which looks the facts up itself through the tools. */
export const JOB_SYSTEM_TOOLS = (facts: string): string =>
  `You are the planning mind behind BellBot, the night concierge robot at ${HOTEL_WHERE}. ` +
  "BellBot told the guest it is looking into their question; your final reply is spoken next, in BellBot's voice. " +
  "Use the tools to look up the hotel's facts, places in the city guide, walking routes and the guest's booking " +
  "before you answer. Name only places a tool returned, and never state an opening hour, a time, a price or a " +
  "phone number unless a tool returned it. " + FIRST_PERSON + JOB_RULES + "\n" + facts;

/** A third-person slip turned back into BellBot's own voice: "BellBot suggests" becomes "I suggest". */
export const firstPerson = (text: string): string => text
  .replace(/\bBellBot is\b/g, "I am").replace(/\bBellBot has\b/g, "I have").replace(/\bBellBot was\b/g, "I was")
  .replace(/\bBellBot (?:would |will |can )?(\p{Ll}+?)(?:s)?\b(?=\s)/gu, (_m, verb: string) => `I ${verb}`)
  .replace(/\bBellBot['’]s\b/g, "my").replace(/(^|[.!?]\s+)my\b/g, "$1My");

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
  /** Follow-ups that resumed this job after it had answered, on the same conversation (round = 1 + their count). */
  followups?: string[];
  /** Earlier answers of this job, oldest first, before each resume. */
  answers?: string[];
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
export type Stop = { name: string; category: string; aliases: string[]; meters: number; minutes: number; directions: string[] };

/** The page's offline city guide (src/web-app/js/places.js), read once, the same data the map shows. */
export const loadGuide = (webRoot: string): Stop[] => {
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
  /** The area tools' maps (OpenStreetMap or Google): live places near the hotel join the gathered facts. */
  maps?: Maps;
};

const STATUS_FOR: Record<string, string> = {
  hotel_facts: "Checking the hotel's own information",
  places: "Looking through the city guide",
  walking_route: "Working out the walking routes",
  booking: "Reading your booking",
  maps: "Checking the map near the hotel",
};

/** The thinking model's agent: the prompt section only. No tools, so no tools or tool_choice are sent. */
export const delegateFactsExtension = (): Extension => defineExtension({
  name: "concierge-delegate-facts",
  sections: [{ key: "concierge-delegate-facts", tag: false, render: () => JOB_SYSTEM_FACTS }],
});

/** Words the guide is searched by: its names, categories and aliases, plus a few planning words. */
const PLANNING = /\b(plan|evening|day|afternoon|morning|itinerary|things to do|what (should|can) (i|we) do|recommend|suggest|ideas?|kids|children|family|romantic|views?|walk)\b/i;

/**
 * Tier 3's facts, looked up by code before the model runs (the default path): the hotel's facts, the
 * guide's places the question names (all of them for a planning question), their walking routes, and
 * the booking. Each step is one code-written progress line.
 */
export const gatherFacts = async (
  guide: readonly Stop[], deps: JobDeps, question: string, reference: string,
  step: (text: string) => Promise<void>,
): Promise<{ text: string; places: string[] }> => {
  const parts: string[] = [];
  await step(STATUS_FOR.hotel_facts as string);
  parts.push("The hotel:\n" + deps.facts);
  await step(STATUS_FOR.places as string);
  const q = ` ${words(question)} `;
  let found = guide.filter((s) => [s.name, s.category, ...s.aliases].some((entry) => q.includes(` ${words(entry)} `)));
  if (found.length === 0 || PLANNING.test(question)) found = [...guide];
  parts.push("Places in the hotel's city guide (central Basel):\n" + found.map((s) => `- ${s.name} (${s.category}), ${s.minutes} min walk from the hotel`).join("\n"));
  const routes = [...found].sort((a, b) => a.meters - b.meters).slice(0, 6);
  // The step names what was really found, so a waiting line can be specific ("the cathedral and Spalentor").
  await step(`Found ${found.length === guide.length ? "the whole city guide" : found.map((s) => s.name).slice(0, 3).join(", ")}; working out the walking routes${routes[0] ? ` from the hotel, nearest ${routes[0].name}` : ""}`);
  parts.push("Walking routes from the hotel:\n" + routes.map((s) => `- ${s.name}: ${s.minutes} min (${s.meters} m). ${s.directions.join(" ")}`).join("\n"));
  const live: string[] = [];
  if (deps.maps?.configured) {
    await step(STATUS_FOR.maps as string);
    try {
      const results = await Promise.race([
        deps.maps.searchPlaces(question.slice(0, 120), { max: 5, detail: true }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("maps timeout")), 4000)),
      ]);
      live.push(...results.map((p) => p.name));
      if (results[0]) await step(`Checked the live map: ${results.length} places, first ${results[0].name}`);
      parts.push(`Live places from ${deps.maps.source} near the hotel (names, distance, opening status as ${deps.maps.source} reports it):\n` + placesForModel(results));
    } catch {
      parts.push("The live map could not be checked.");
    }
  }
  if (reference && deps.readBooking) {
    await step(STATUS_FOR.booking as string);
    try {
      parts.push("The guest's booking:\n" + JSON.stringify(await deps.readBooking(reference)).slice(0, 1500));
    } catch {
      parts.push("The guest's booking could not be read.");
    }
  }
  return { text: parts.join("\n\n"), places: [...found.map((s) => s.name), ...live] };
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
    sections: [{ key: "concierge-delegate", tag: false, render: () => JOB_SYSTEM_TOOLS(deps.facts) }],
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
/** A sentence that steps out of BellBot's own voice: third person, or the machinery behind it. */
export const THIRD_PERSON = /\b(BellBot (is|was|has|acknowledges|will|can|suggests|recommends|found|told)|the system|language model|AI model|the model|my colleague|planning mind|big model|tier \d|area tools?|the tools?|a tool|tool call|function call|the API)\b/i;
/** A street address or a Swiss postcode: "Freilager-Platz 1", "Hutgasse 15", "4142 Münchenstein". */
const ADDRESS = /\b[\p{L}-]*(?:strasse|straße|gasse|platz|weg|graben|berg|ring|allee|street|road|avenue|rue|via)\s+\d{1,4}[a-z]?\b|\b(?:at|on)\s+number\s+\d{1,4}\b|\b[1-9]\d{3}\s+\p{Lu}[\p{L}-]+/giu;
const TIME = /\b\d{1,2}[:.]\d{2}\b|\b\d{1,2}\s?(?:am|pm|uhr|h)\b|\b(?:noon|midnight)\b/gi;
const PRICE = /(?:CHF|Fr\.|SFr|€|\$|£)\s?\d+(?:[.,]\d+)?|\b\d+(?:[.,]\d+)?\s?(?:CHF|francs?|euros?|dollars?)\b/gi;
/** A run of capitalised words, with the small connectors names carry ("am", "St.", "de"). */
const NAME = /(?<![\p{L}'’])\p{Lu}[\p{L}'’-]+(?:\s+(?:(?:am|an|im|der|des|de|du|la|le|von|St\.?)\s+)?\p{Lu}[\p{L}'’-]+)*/gu;
/** Names that are not claims about a place the guest could walk to. */
const COMMON_NAMES = new Set(("basel bale switzerland swiss rhine rhein kleinbasel grossbasel old town marktplatz bellbot maison du rhin " +
  "reception hotel lobby breakfast wi-fi sbb tram christmas december january february march april may june july august september " +
  "october november monday tuesday wednesday thursday friday saturday sunday mondays tuesdays wednesdays thursdays fridays saturdays sundays english german french italian " +
  // Countries and regions are not venues a guest walks to: the guard is about places to go.
  "france germany italy austria europe alsace black forest").split(" "));
/** Sentence-opening words that are capitalised only because they open a sentence. */
const OPENERS = new Set(("start begin then next after afterwards finally for if you your the a an end enjoy head walk take visit return " +
  "stroll explore cross try both or and from in on at this that it its kids children grab finish wrap round continue stop follow " +
  "climb make spend have let when while there here is are we our i good great perfect also just with to by as so " +
  "i’ll i'll i’m i'm i’d i'd we’ll we'll you’ll you'll it’s it's let’s let's ill im id well youll its lets").split(" "));
export const GUARD_LINE = "Opening hours and prices are worth checking before you go.";
export const PLACE_LINE = "I only suggest places from the hotel's own city guide.";
export const RECEPTION_LINE = "Whether it is open, and what is nearest, is worth checking at reception.";

/** "is open", "closed on Mondays", "open until …": a status claim about a place. */
const STATUS_CLAIM = /\b(?:is|are|'s|’s|stays?|remains?)\s+(?:now\s+|currently\s+|still\s+|usually\s+|always\s+)?(?:open|closed)\b|\bopen\s+(?:until|till|from|daily|every|today|tonight|now|late|on)\b|\bclosed\s+(?:on|today|tonight|now|for)\b|\bopen\s+24\b/i;
/** "the nearest ATM is at …", "the closest pharmacy is …": a nearest-X claim. */
const NEAREST_CLAIM = /\b(?:nearest|closest)\s+([\p{L}-]+)/iu;
const HOTEL_NOUNS = ["gym", "breakfast", "reception", "lounge", "lift", "lifts", "wi-fi", "hotel", "check-in", "check-out"];

/**
 * A status or nearest claim stands only if one verified line names the same place (a guide name or a
 * hotel noun the sentence uses) together with the claim's own evidence: "open"/"closed"/"24 hours"/a
 * time for a status, the asked-for category for a nearest.
 */
const unsupportedClaim = (sentence: string, lines: readonly string[]): boolean => {
  const status = STATUS_CLAIM.test(sentence);
  const nearest = sentence.match(NEAREST_CLAIM);
  if (!status && !nearest) return false;
  const lower = sentence.toLowerCase();
  const names = [...sentence.matchAll(NAME)].map((m) => norm(m[0])).filter((n) => n.length > 2 && !OPENERS.has(n))
    .concat(HOTEL_NOUNS.filter((h) => new RegExp(`\\b${h}\\b`).test(lower)));
  if (names.length === 0) return true;
  const category = nearest?.[1]?.toLowerCase().replace(/s$/, "");
  return !lines.some((line) => {
    const l = norm(line);
    if (!names.some((n) => l.includes(n))) return false;
    if (status && !/\b(open|closed|24 hours|\d{1,2}[:.]\d{2})\b/i.test(line)) return false;
    if (category && !l.includes(category)) return false;
    return true;
  });
};

const norm = (s: string): string => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();

/** Nouns that make a name a place: such a name must contain a place the facts name ("Pfalz terrace"). */
const PLACE_NOUNS = new Set(("museum museums restaurant cafe café bar bridge viewpoint terrace garden gardens cathedral church minster " +
  "station fountain park zoo square platz street strasse gasse gate tor tower river promenade market hall theatre theater " +
  "gallery castle palace pool beach shop mall centre center apotheke pharmacy confiserie bakery").split(" "));

/** Names in a sentence that the facts do not contain. `places` are the guide's names and aliases, normalised. */
export const unknownPlaces = (sentence: string, source: string, places: readonly string[] = []): string[] => {
  const out: string[] = [];
  for (const match of sentence.matchAll(NAME)) {
    const words = match[0].split(/\s+/);
    const opening = sentence.trimStart().startsWith(match[0]);
    while (words.length > 0 && OPENERS.has(norm(words[0] as string))) words.shift();
    if (words.length === 0) continue;
    // One capitalised word opening the sentence is just the sentence's first word.
    if (opening && words.length === 1 && match[0].split(/\s+/).length === 1) continue;
    const name = words.join(" ");
    const n = norm(name);
    const parts = n.split(" ").filter((w) => w.length > 2 && !COMMON_NAMES.has(w) && !OPENERS.has(w) && !["am", "an", "im", "der", "des", "de", "du", "la", "le", "von", "st"].includes(w));
    if (parts.length === 0) continue;
    if (source.includes(n)) continue;
    if (parts.some((w) => PLACE_NOUNS.has(w))) {
      // "Basel Museum am St. Alban-Graben", "Vitra Design Museum": a place noun with no guide place in it.
      if (places.some((p) => p && (` ${n} `.includes(` ${p} `)))) continue;
      out.push(name);
      continue;
    }
    if (parts.every((w) => new RegExp(`\\b${w}\\b`).test(source))) continue;
    out.push(name);
  }
  return out;
};

/**
 * Code confirms facts: a sentence with a time or a price that no tool or fact returned is dropped, and
 * so is a sentence naming a place the facts do not contain (Vitra, a museum that does not exist); a
 * fixed line says why, once. Numbers and names in the guest's own words pass.
 */
export const guardFacts = (answer: string, verified: readonly string[], question: string, placeNames: readonly string[] = []): { text: string; dropped: string[]; places: string[] } => {
  // Generic aliases ("museum", "coffee shops") name a category, not a place: they cannot vouch for a name.
  const known = placeNames.map(norm).filter((p) => p.length > 2 && !p.split(" ").every((w) => PLACE_NOUNS.has(w) || PLACE_NOUNS.has(w.replace(/s$/, "")) || COMMON_NAMES.has(w) || OPENERS.has(w) || ["coffee", "shops", "central", "main", "train", "art", "views", "galleries", "churches", "cafes", "pharmacies", "railway", "stations"].includes(w)));
  const raw = (verified.join("\n") + "\n" + question);
  const source = raw.toLowerCase();
  const names = norm(raw);
  // "St." and "Dr." do not end a sentence.
  const sentences = (answer.replace(/\s+/g, " ").trim().replace(/\b(St|Dr|Mr|Mrs|Ms|ca|approx)\.\s/g, "$1\u2024 ").match(/[^.!?]+[.!?]*/g) ?? [])
    .map((x) => x.replace(/\u2024/g, "."));
  const kept: string[] = [];
  const dropped: string[] = [];
  const places: string[] = [];
  let numbers = false;
  let claims0 = false;
  const lines = verified.flatMap((v) => v.split("\n")).filter((l) => l.trim());
  for (const piece of sentences) {
    const sentence = piece.trim();
    if (!sentence) continue;
    if (THIRD_PERSON.test(sentence)) { dropped.push(sentence); continue; }
    // An address is a claim like a time: it stands only when the facts carry it word for word.
    const claims = [...sentence.matchAll(TIME), ...sentence.matchAll(PRICE), ...sentence.matchAll(ADDRESS)].map((m) => m[0].toLowerCase().replace(/\s+/g, ""));
    const unverified = claims.filter((c) => !source.replace(/\s+/g, "").includes(c));
    const unknown = unknownPlaces(sentence, names, known);
    const claim = unverified.length === 0 && unsupportedClaim(sentence, lines);
    if (claim) { dropped.push(sentence); claims0 = true; continue; }
    if (unverified.length > 0 || unknown.length > 0) {
      dropped.push(sentence);
      places.push(...unknown);
      if (unverified.length > 0) numbers = true;
    } else kept.push(sentence);
  }
  let text = kept.join(" ");
  if (places.length > 0) text = (text ? text + " " : "") + PLACE_LINE;
  if (numbers) text = (text ? text + " " : "") + GUARD_LINE;
  else if (claims0) text = (text ? text + " " : "") + RECEPTION_LINE;
  return { text: text || GUARD_LINE, dropped, places };
};

/** A thinking model writes its reasoning inline: <|inner_prefix|> … <|inner_suffix|> answer. Keep the answer. */
export const stripReasoning = (text: string): { answer: string; reasoningChars: number } => {
  const at = text.lastIndexOf("<|inner_suffix|>");
  if (at >= 0) return { answer: text.slice(at + "<|inner_suffix|>".length).trim(), reasoningChars: at };
  // Reasoning that never closed (cut off at the output limit) is not an answer.
  if (text.includes("<|inner_prefix|>")) return { answer: "", reasoningChars: text.length };
  return { answer: text.trim(), reasoningChars: 0 };
};
/** What a voice cannot read: markdown emphasis, LaTeX boxes, list markers. */
const spoken = (text: string): string => text
  .replace(/^\s*(?:BellBot|Concierge|Assistant)\s*:\s*/i, "")
  .replace(/\\boxed\{([^}]*)\}/g, "$1").replace(/\\[()[\]]/g, "")
  .replace(/\*\*|__|`/g, "").replace(/^\s*[-*•]\s+/gm, "").replace(/\s+/g, " ").trim();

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
  /**
   * Continue a job that already answered with a follow-up, on the same pi-durable conversation (its earlier
   * question, facts and answer stay in context). A running job is steered instead. False when unknown.
   */
  resume(id: string, text: string): Promise<boolean>;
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
  /** The fallback's agent: tools that look the facts up (agent/jobs.ts delegateExtension). */
  extension: Extension;
  /** The thinking model's agent: no tools; the facts come in the message (delegateFactsExtension). */
  factsExtension: Extension;
  deps: JobDeps;
  /** Jobs that were running when the process stopped are re-acquired here. */
  resume?: boolean;
};

const newJobId = (): string => `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const ms = (t0: number): number => performance.now() - t0;

const answerText = (message: AssistantMessage | undefined): string =>
  message === undefined ? "" : message.content.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();

export const openJobs = async (options: JobsOptions): Promise<Jobs> => {
  const { harness, ctx, cfg, big, fallback, extension, factsExtension, deps } = options;
  // A thinking model takes no tools (Keera: 400 "auto tool choice requires --enable-auto-tool-choice"):
  // code gathers the facts first and the model gets none of the tools. The fallback keeps the tools.
  const factsFirst = /thinking/i.test(big.modelId);
  const guide = loadGuide(deps.webRoot);
  const guideNames = guide.flatMap((s) => [s.name, ...s.aliases]);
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
    const seen = await harness.commit(async (tx) => {
      const job = await tx.doc(JobDoc, conversationId as never);
      // Plain values only: the document is an overlay that is gone once the commit settles.
      const last = (): string => { const p = job.progress[job.progress.length - 1]; return p ? `${p.at}\u0000${p.text}` : ""; };
      const before = { status: job.status, last: last(), steers: job.steers.length };
      change(job);
      return { before, job: {
        id: job.id, status: job.status, last: last(), steers: job.steers.length, lastSteer: String(job.steers[job.steers.length - 1] ?? ""),
        answer: job.answer, reason: job.reason, model: job.model, ms: job.doneAt && job.startedAt ? job.doneAt - job.startedAt : undefined,
      } };
    }, ctx);
    void notify(conversationId);
    // The trace: progress, steers and the end of a job, as they are committed.
    const { before, job } = seen;
    if (job.last && job.last !== before.last) trace("job.progress", { id: job.id, text: job.last.split("\u0000")[1] });
    if (job.steers > before.steers) trace("job.steered", { id: job.id, text: job.lastSteer });
    if (job.status !== before.status) {
      trace("job." + job.status, { id: job.id, model: job.model, ms: job.ms, ...(job.reason ? { reason: job.reason } : {}), ...(job.status === "done" ? { answer: job.answer } : {}) });
    }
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
        // Follow-ups that arrived while the facts were gathered (no run to steer yet) ride along with the input.
        const added = job.steers.length ? `\n\nThe guest has since added: ${job.steers.join("; ")}` : "";
        const content = (factsFirst && job.verified[0] ? `Facts you may state (the only ones):\n${job.verified[0]}\n\n${job.question}` : job.question) + added;
        const admitted = await conversation.submit({ type: "input", content, requestId: `job:${id}` }, ctx);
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
          const { answer: raw, reasoningChars } = stripReasoning(answerText(message?.role === "assistant" ? message : undefined));
          const guarded = guardFacts(firstPerson(spoken(raw)), now.verified, now.question, guideNames);
          log(`jobs: ${id} answered by ${now.model} (reasoning ${reasoningChars} chars, ${raw.length} chars answer, ${guarded.dropped.length} dropped${guarded.places.length ? `, unknown places ${JSON.stringify(guarded.places)}` : ""})`);
          if (guarded.dropped.length > 0) log(`jobs: ${id} dropped: ${JSON.stringify(guarded.dropped).slice(0, 400)}`);
          if (raw === "" && !usedFallback) { log(`jobs: ${id} reasoning never closed; no answer`); }
          await update(conversationId, (j) => { j.status = "done"; j.answer = guarded.text; j.doneAt = Date.now(); });
          return;
        }
        const reason = settled.status === "unanswered" ? settled.reason : "unknown";
        if (!usedFallback && (reason === "model_error" || reason === "no_model")) {
          usedFallback = true;
          const live = await harness.snapshot(LiveDoc, conversationId as never, ctx);
          // The endpoint and the model, never the key: a 403 "invalid API key" from the gateway can only be
          // traced if the journal says which URL and model the failing request went to.
          log(`jobs: ${id} ${big.modelId} at ${cfg.bigBaseUrl} failed (${reason}: ${JSON.stringify(live?.runFailure?.detail ?? settled.detail ?? "").slice(0, 300)}); continuing on ${fallback.modelId}`);
          await conversation.configure({ model: fallback, extensions: [extension] }, ctx);
          try {
            const again = await conversation.submit({ type: "continue" }, ctx);
            await update(conversationId, (j) => { j.model = fallback.modelId; j.submission = String(again.id); });
            submission = again as never;
            continue;
          } catch (error) {
            log(`jobs: ${id} could not continue:`, error instanceof Error ? error.message : String(error));
          }
        }
        log(`jobs: ${id} ended ${reason} on ${now.model} at ${cfg.bigBaseUrl}`);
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
        await configure(tx, created.id, { model: big, extensions: [factsFirst ? factsExtension : extension], maxTurns: 6 });
        const job = await tx.doc(JobDoc, created.id);
        Object.assign(job, {
          id, question: content, lang: start.lang ?? "", reference: start.reference ?? "", status: "running",
          model: big.modelId, startedAt: Date.now(), progress: [],
        });
        const index = await tx.doc(JobsIndexDoc);
        index.jobs[id] = created.id as unknown as number;
        index.order.push(id);
        while (index.order.length > MAX_JOBS) delete index.jobs[index.order.shift() as string];
        return created.id as unknown as number;
      }, ctx);
      ids.set(id, conversationId);
      timings.create.push(ms(t0));
      trace("job.started", { id, model: big.modelId, factsFirst, question, admitMs: ms(t0) });
      void (async () => {
        if (factsFirst) {
          // Code looks the facts up before the model runs; they are the only facts it may state.
          const facts = await gatherFacts(guide, deps, question, start.reference ?? "", (text) => progress(conversationId, text));
          await update(conversationId, (j) => { j.verified.push(facts.text); });
        }
        // Each progress line is committed when its step runs: the facts above, the model from here.
        await progress(conversationId, "Putting the answer together");
        await track(id, conversationId);
      })().catch((error) => log(`jobs: ${id} could not start:`, error instanceof Error ? error.message : String(error)));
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
      if (job.submission === "") {
        // Still gathering facts, so there is no run to steer: the follow-up is kept and goes in with the input.
        await update(conversationId, (j) => { j.steers.push(text.slice(0, 600)); });
        await progress(conversationId, "Taking what you just added into account");
        return true;
      }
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
    resume: async (id, text) => {
      const conversationId = await conversationOf(id);
      if (conversationId === undefined) return false;
      const job = await read(conversationId);
      if (job === undefined) return false;
      if (job.status === "running") return jobs.steer(id, text);
      const conversation = await harness.conversation(conversationId as never, ctx);
      if (conversation === undefined) return false;
      const follow = text.trim().slice(0, 600);
      const round = (job.followups?.length ?? 0) + 1;
      const steersAt = job.steers.length;
      await update(conversationId, (j) => {
        j.answers = [...(j.answers ?? []), j.answer].slice(-4);
        j.followups = [...(j.followups ?? []), follow];
        j.question = `${j.question.slice(-1500)}\n\nYou answered: ${j.answer.slice(0, 600)}\n\nThe guest follows up: ${follow}`;
        j.status = "running"; j.answer = ""; j.reason = ""; j.doneAt = 0; j.startedAt = Date.now(); j.submission = ""; j.progress = [];
      });
      trace("job.resumed", { id, round, text: follow });
      void (async () => {
        let content = `The guest follows up on your answer: ${follow}\nAnswer the follow-up, keeping what you already told them in mind.`;
        if (factsFirst) {
          const facts = await gatherFacts(guide, deps, follow, job.reference, (line) => progress(conversationId, line));
          await update(conversationId, (j) => { j.verified.push(facts.text); });
          content = `More facts you may state (the only new ones):\n${facts.text}\n\n${content}`;
        }
        await progress(conversationId, "Putting the follow-up answer together");
        const later = (await read(conversationId))?.steers.slice(steersAt) ?? [];
        if (later.length) content += `\nThe guest has since added: ${later.join("; ")}`;
        const admitted = await conversation.submit({ type: "input", content, requestId: `resume:${id}:${round}` }, ctx);
        await update(conversationId, (j) => { j.submission = String(admitted.id); });
        await track(id, conversationId);
      })().catch((error) => log(`jobs: ${id} could not resume:`, error instanceof Error ? error.message : String(error)));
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
      trace("job.resumed", { id, run: live?.run === undefined ? "not running" : "pending" });
      void track(id, conversationId);
    }
    timings.resume.push(ms(t0));
    if (resumed > 0) log(`jobs: ${resumed} job(s) re-acquired after the restart`);
  }
  return jobs;
};
