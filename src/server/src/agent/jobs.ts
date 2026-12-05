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
  GenerationTask,
  LiveDoc,
  configure,
  defineDoc,
  defineExtension,
  defineTool,
  hook,
  type Conversation,
  type HookApi,
  type Extension,
  type ModelRef,
  type Session,
} from "@earendil-works/pi-durable";
import type { AssistantMessage } from "@earendil-works/pi-ai";
type Settled = { status: "done"; answer?: unknown; detail?: unknown } | { status: "unanswered"; reason: string; detail?: unknown };
import type { Context } from "@earendil-works/chord/context";
import type { Config } from "../config.ts";
import { log, trace } from "../log.ts";
import { DOING_LINE, ECHO_YES, deaccent, detectLang, sessionLang } from "./lang.ts";
import { HOTEL, placesForModel, type Destination, type Maps, type Place, type Route } from "../maps/google.ts";

/* ------------------------------------------------------------------------------------ prompt */
/** Where the hotel is, said once: maps/google.ts HOTEL is the only source. */
export const HOTEL_WHERE = `${HOTEL.name}, at ${HOTEL.site}, ${HOTEL.address}, in the Dreispitz quarter of Basel`;
/** A cuisine or a dish is a fact like a price: the city guide's category first, OSM's cuisine only for a place the guide lacks. */
export const CUISINE_RULE = "Say what a place serves (a cuisine or a dish such as fondue) only when the facts list it for that place: the " +
  "city guide's category comes first, and a place does not serve a dish just because the guest asked for it. ";
/** Dreispitz is about 3 km from the Old Town: over 20 minutes on foot the tram leads, else the walk and a car. */
export const TRANSIT_RULE = "When the walk is over 20 minutes, lead with the tram or bus connection the facts give (its line and minutes, as " +
  "listed); when the facts give none, state the walking time and suggest a taxi or the hotel car, which the kiosk can arrange. " +
  "Never name a tram line or a travel time the facts do not give. ";
/** The guest hears BellBot say it: never "BellBot suggests". */
const FIRST_PERSON = "Write it exactly as BellBot will say it aloud to the guest: first person (I, we) and \"you\" for the guest. Never write " +
  "\"BellBot\" or speak of BellBot in the third person, and never mention a model, a tool or a system. ";
/** The guest hears the answer cold: one pick, honest about distance, nothing about how it was found. */
const SPOKEN_RULES = "Answer in one to three short spoken sentences: one recommendation first, then at most one other option. " +
  "The answer must stand on its own: do not open with \"Alternatively\" or \"Also\", and do not refer to places the guest has not heard. " +
  "Call a place near, nearby or close only if the facts give it a walk of 15 minutes or less; never call a place the best. " +
  "If the facts say nothing is within a 15-minute walk, say so first (\"There's nothing right next to the hotel; the closest is …\"). " +
  "Never talk about your instructions, your rules, the guide or where the facts came from. " +
  "Never recommend a closed place first: lead with one that is open or not known to be closed. " +
  "Every time you give minutes, say how: on foot (\"5 minutes on foot\") or by tram or bus (\"16 minutes by tram\"), exactly as the facts give it. ";
const JOB_RULES = SPOKEN_RULES + "Plain text, no lists or markdown. " +
  "Never say you booked, ordered or reserved anything: rides and bookings are offered separately by the kiosk. " + CUISINE_RULE + TRANSIT_RULE;
/** The default, for a thinking model that takes no tools: code gathered the facts before it runs. */
export const JOB_SYSTEM_FACTS =
  `You are the planning mind behind BellBot, the night concierge robot at ${HOTEL_WHERE}. ` +
  "BellBot told the guest it is looking into their question; your final reply is spoken next, in BellBot's voice. " +
  "The message gives you the facts the hotel has verified: the hotel's own facts, places from its city guide with " +
  "walking times and directions, and the guest's booking when there is one. Those are the only facts you may state. " +
  "Name only places that appear in them, and never state an opening hour, a time, a price or a phone number that is " +
  "not in them. When the facts do not cover something, say so or say it is worth checking. " + FIRST_PERSON + JOB_RULES;
const LANGUAGE: Record<string, string> = { en: "English", it: "Italian", de: "German", fr: "French", es: "Spanish", pt: "Portuguese", nl: "German", gs: "German" }; // nl/gsw: Swiss German misheard, answered in German
/**
 * Research mode: code gathered several candidates (map searches, details, walking routes) and the
 * thinking model is invited to reason over them, compare, and pick with reasons. Measured on Keera: any
 * system message (even one line) or rules ahead of the request make apertus-v1-5-70b-thinking answer
 * with no reasoning; the same text as the only user message, request first and rules last, reasons
 * 5-10k characters in 20-35 s. So research sends no system prompt and this is the whole message.
 */
export const RESEARCH_PROMPT = (question: string, facts: string, lang: string): string => {
  const language = LANGUAGE[lang.slice(0, 2).toLowerCase()] ?? "the language of the guest's question";
  return `You are BellBot, the night concierge robot at ${HOTEL_WHERE}. A guest asked:\n"${question}"\n\n` +
    `Here is what I just researched for them:\n${facts}\n\n` +
    "Reason carefully about which candidate best fits the guest: weigh how well each one fits the request, its rating if " +
    "there is one, whether it is open, the measured walk from the hotel (the list is closest first), and what is unknown. " +
    `Decide on one pick and at most one other option. Then answer the guest in ${language}: ` + SPOKEN_RULES +
    "If none truly fits, say so honestly and offer the closest match.\n" +
    "Speak as BellBot in the first person, to the guest as you; never mention a model, a tool or a system. Name only places " +
    "listed above and never state a rating, an opening hour, a time, a price or a phone number that is not listed. " + CUISINE_RULE + TRANSIT_RULE +
    "Plain text, no lists or markdown. Never say you booked, ordered or reserved anything.\n" +
    `Think in ${language} and write the whole answer in ${language} only, whatever language the facts or the guest's words are in.`;
};
/** The answer's language, said last in the facts path's message (the thinking model gets no system message, #172). */
export const LANGUAGE_LINE = (lang: string): string => {
  const language = LANGUAGE[lang.slice(0, 2).toLowerCase()];
  return language ? `\n\nAnswer the guest in ${language} only, whatever language the facts or the guest's words are in. Speak to the guest directly; never repeat their words or start with a yes.` : "";
};
export const NOTHING_NEAR: Record<string, string> = {
  en: "There's nothing right next to the hotel.", it: "Proprio accanto all'hotel non c'è nulla.",
  fr: "Il n'y a rien juste à côté de l'hôtel.", de: "Direkt neben dem Hotel gibt es nichts.",
};
const CLOSED = /\b(closed|chius[oai]|geschlossen|ferm[ée]e?s?)\b/i;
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
  /** quick (one fact, the fast path) or research (several searches, then the thinking model reasons). */
  depth?: JobDepth;
  /** Places the gathering found on the map, with coordinates (the pool `places` is picked from). */
  candidates?: MapPlace[];
  /** The places the answer centres on, structured for the page's map (set when done). */
  places?: MapPlace[];
  /** Characters of inline reasoning in the answer that counted. */
  reasoningChars?: number;
  /** Measured walks from the hotel to the gathered places: "near" and "best" in the answer are checked against them. */
  distances?: Distance[];
  /** Set when no gathered place is within a 15-minute walk: the code-written line about the closest one. */
  nearNone?: string;
  /** Time this round has actually run, journaled every few seconds: a dead server does not spend the budget. */
  spentMs?: number;
  /** When the budget runs out, rebased on every (re)start of tracking: now + budget - spentMs. */
  deadlineAt?: number;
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

const MAX_PROGRESS = 10;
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

/* ------------------------------------------------------------ the flow view's live transcript (debug only) */
/**
 * What the flow view shows of a running job, like a coding agent's transcript: each tool call (running, then done
 * or failed with its duration and a one-line result), the thinking model's reasoning as it streams, retries, the end.
 * In memory only: never in the durable record, and the journal gets only the thinking's start, end and size.
 * Summaries name places and walks, never booking or check-in data.
 */
export type JobDebug =
  | { t: "tool"; call: string; tool: string; args: string; status: "running" | "done" | "failed"; ms?: number; summary?: string }
  | { t: "think"; phase: "start" | "delta" | "answer" | "end"; text?: string; chars: number; ms: number; attempt: number; model?: string }
  | { t: "retry"; attempt: number; reason: string; model?: string; maxTokens?: number; giveUp?: boolean }
  | { t: "end"; status: string; answer?: string; places?: string[]; ms?: number };
const debugListeners = new Map<string, Set<(e: JobDebug) => void>>();
/** The model a retry moved the job to: the streamed partial still names the configured one. */
const plannedModel = new Map<string, string>();
/** Each job's events so far, replayed to a late listener; dropped a few minutes after the job ends. */
const debugHistory = new Map<string, JobDebug[]>();
export const jobDebug = (id: string | undefined, e: JobDebug): void => {
  if (!id) return;
  const kept = debugHistory.get(id) ?? [];
  if (!debugHistory.has(id)) debugHistory.set(id, kept);
  kept.push(e);
  if (kept.length > 800) kept.splice(0, kept.length - 800);
  if (e.t === "retry" && e.model) plannedModel.set(id, e.model);
  if (e.t === "end") setTimeout(() => { debugHistory.delete(id); plannedModel.delete(id); }, 5 * 60_000).unref?.();
  for (const fn of debugListeners.get(id) ?? []) { try { fn(e); } catch { /* a closed stream */ } }
};
export const watchJobDebug = (id: string, fn: (e: JobDebug) => void): (() => void) => {
  for (const e of debugHistory.get(id) ?? []) { try { fn(e); } catch { /* a closed stream */ } }
  const bucket = debugListeners.get(id) ?? new Set();
  debugListeners.set(id, bucket);
  bucket.add(fn);
  return () => { bucket.delete(fn); if (bucket.size === 0) debugListeners.delete(id); };
};
/** Runs one step's lookup and shows it as a tool call. */
export type ToolSink = <T>(tool: string, args: string, work: () => Promise<T>, summary: (result: T) => string) => Promise<T>;
let callSeq = 0;
/** Appends a display entry (kind and data only: nothing the model sees) to the job's own conversation. */
type EntryWriter = (kind: string, data: Record<string, unknown>) => Promise<void>;
/**
 * The code-run lookups of a job, stored in its pi-durable conversation the way a pi session stores tool use: a
 * `bellbot.toolCall` entry holding the assistant message with its toolCall block, then a `bellbot.toolResult` entry
 * holding the toolResult message (a one-line result, not the payload). They are display entries, out of the model's
 * context: the thinking model takes no tools (Keera refuses tool history without them) and gets the facts in its prompt.
 */
const toolSink = (id: string, write?: EntryWriter): ToolSink => async (tool, args, work, summary) => {
  const call = `c${Date.now().toString(36)}${++callSeq}`;
  const name = tool.replace(/\s+/g, "_");
  const t0 = performance.now();
  jobDebug(id, { t: "tool", call, tool, args: args.slice(0, 120), status: "running" });
  await write?.("bellbot.toolCall", { role: "assistant", content: [{ type: "toolCall", id: call, name, arguments: args ? { query: args.slice(0, 120) } : {} }], timestamp: Date.now() });
  const result = (said: string, isError: boolean, ms: number): Promise<void> | undefined => write?.("bellbot.toolResult",
    { role: "toolResult", toolCallId: call, toolName: name, content: [{ type: "text", text: said }], isError, details: { ms }, timestamp: Date.now() });
  try {
    const value = await work();
    let said = "";
    try { said = summary(value).slice(0, 200); } catch { /* no summary */ }
    const ms = Math.round(performance.now() - t0);
    jobDebug(id, { t: "tool", call, tool, args: args.slice(0, 120), status: "done", ms, summary: said });
    await result(said, false, ms);
    return value;
  } catch (error) {
    const said = (error instanceof Error ? error.message : String(error)).slice(0, 80);
    const ms = Math.round(performance.now() - t0);
    jobDebug(id, { t: "tool", call, tool, args: args.slice(0, 120), status: "failed", ms, summary: said });
    await result(said, true, ms);
    throw error;
  }
};
const noSink: ToolSink = (_tool, _args, work) => work();
const namesOf = (ps: readonly { name: string }[], n = 3): string => `${ps.length} place${ps.length === 1 ? "" : "s"}` +
  (ps.length ? `: ${ps.slice(0, n).map((p) => p.name.replace(/\s*\|.*$/, "")).join(", ")}${ps.length > n ? ", \u2026" : ""}` : "");
const TOOL_LABEL: Record<string, string> = { hotel_facts: "hotel facts", places: "city guide", walking_route: "walking route", booking: "booking", maps: "map search" };

/** The thinking model's agent: the prompt section only. No tools, so no tools or tool_choice are sent. */
export const delegateFactsExtension = (): Extension => defineExtension({
  name: "concierge-delegate-facts",
  sections: [{ key: "concierge-delegate-facts", tag: false, render: () => JOB_SYSTEM_FACTS }],
});

/** The research extension: no sections and no tools, so no system message goes out (see RESEARCH_PROMPT). */
export const delegateResearchExtension = (): Extension => defineExtension({ name: "concierge-delegate-research", sections: [] });

/* ------------------------------------------------------------------------------ research */
export type JobDepth = "quick" | "research";
/** A place the answer can centre on, for the page's map. */
export type MapPlace = { name: string; lat: number; lng: number; placeId: string };
const toMapPlace = (p: Place): MapPlace => ({ name: p.name.replace(/\s*\|.*$/, ""), lat: p.location.lat, lng: p.location.lng, placeId: p.id });
/** The gathered places the answer names, in the answer's order. */
export const answerPlaces = (answer: string, candidates: readonly MapPlace[]): MapPlace[] => {
  const said = ` ${words(answer)} `;
  const seen = new Set<string>();
  return candidates.filter((c) => {
    const n = words(c.name);
    if (n.length < 3 || seen.has(n) || !said.includes(` ${n} `)) return false;
    seen.add(n);
    return true;
  }).sort((a, b) => said.indexOf(` ${words(a.name)} `) - said.indexOf(` ${words(b.name)} `));
};
/** Find, compare, best-rated, plan, recommend several: research. One fact (a time, a walk, a place): quick. */
const RESEARCH = /\b(vicin\w*|dintorni|nearby|closer|nearest|closest|n[äa]her\w*|n[äa]he|proche\w*|restaurants?|ristoranti|mangiare|manger|find|search|look(?:ing)? for|compare|best|top|highest|rated|ratings?|reviews?|plan|itinerary|recommend\w*|suggest\w*|which (?:one|should|is better)|options|alternatives|research|trov\w*|cerc\w*|confront\w*|miglior\w*|consigl\w*|raccomand\w*|pianific\w*|quale (?:scegliere|mi)|finde\w*|suche[nt]?|vergleich\w*|beste\w*|empfehl\w*|trouve\w*|cherche\w*|compar\w*|meilleur\w*|recommand\w*|conseill\w*)\b/i;
/** A place word is the same word however speech recognition wrote its accent: the text is tested as written
 * and diacritic-stripped ("caffè", "caffé", "cafè", "cafe" all count). */
export const accentTest = (re: RegExp, text: string): boolean => re.test(text) || re.test(deaccent(text));
/** The decision model may hint; code decides too: a hint of research wins, a hint of quick only stands when the words agree. */
export const classifyJob = (question: string, hint?: JobDepth): JobDepth =>
  hint === "research" || (hint !== "quick" && (accentTest(RESEARCH, question) || KINDS.some(([re]) => accentTest(re, question)) || CUISINES.some(([re]) => accentTest(re, question)))) ? "research" : "quick";

/** A cuisine the guest names, in their words: its English label and the map searches it takes. */
const CUISINES: [RegExp, string, string[]][] = [
  [/\b(americ\w*|amerikan\w*|am[eé]ricain\w*|burgers?|diners?)\b/i, "American", ["american restaurant", "burger", "diner"]],
  [/\b(italian\w*|italien\w*|pizz\w*)\b/i, "Italian", ["italian restaurant", "pizzeria"]],
  [/\b(swiss|svizzer\w*|schweizer\w*|suisse|fondue|raclette)\b/i, "Swiss", ["swiss restaurant", "fondue"]],
  [/\b(chinese|cines\w*|chinesisch\w*|chinois\w*)\b/i, "Chinese", ["chinese restaurant"]],
  [/\b(japan\w*|giappon\w*|japon\w*|sushi|ramen)\b/i, "Japanese", ["sushi", "japanese restaurant"]],
  [/\b(indian\w*|indisch\w*|indien\w*)\b/i, "Indian", ["indian restaurant"]],
  [/\b(thai\w*|tailandes\w*)\b/i, "Thai", ["thai restaurant"]],
  [/\b(mexic\w*|messican\w*|mexikan\w*)\b/i, "Mexican", ["mexican restaurant"]],
  [/\b(vegan\w*|vegetar\w*|v[eé]g[eé]tarien\w*)\b/i, "vegetarian", ["vegan", "vegetarian restaurant"]],
];
/** The kind of place, in the guest's words, as the map's category word. */
const KINDS: [RegExp, string, RegExp][] = [
  [/\b(restaurant\w*|ristorant\w*|trattori\w*|cucina|cuisine|k[uü]che|dinner|lunch|cena|pranzo|mangiare|essen|eat|food|d[iî]ner|manger)\b/i, "restaurant", /restaurant|fast food|food|diner|cafe|pub|bar|bistro/i],
  [/\b(bars?|pubs?|drinks?|cocktail\w*|kneipe\w*|birr\w*|bier\w*)\b/i, "bar", /bar|pub|biergarten|restaurant/i],
  [/\b(caf[eé]s?|caff[eè]\w*|coffee|kaffee)\b/i, "cafe", /cafe|coffee|bakery|restaurant/i],
  [/\b(muse(?:um|ums|o|i)|mus[eé]es?|galler\w*)\b/i, "museum", /museum|gallery|arts/i],
  [/\b(parks?|parc\w*|parchi|giardin\w*|gardens?)\b/i, "park", /park|garden/i],
];
export const RESEARCH_TOP = 3;
/** The map searches for a question in any language: its cuisine's searches, then its kind of place, then "restaurant". */
export const mapQueries = (question: string): string[] => {
  const cuisine = CUISINES.find(([re]) => accentTest(re, question));
  const kind = KINDS.find(([re]) => accentTest(re, question)) ?? (cuisine ? KINDS[0] : undefined);
  const said = cuisine?.[2].find((q) => accentTest(new RegExp(`\\b${q}`, "i"), question));
  const out = [...(said ? [said] : cuisine?.[2].slice(0, 1) ?? []), kind?.[1] ?? "restaurant"];
  if (!out.includes("restaurant") && kind?.[1] !== "museum" && kind?.[1] !== "park") out.push("restaurant");
  return [...new Set(out)].slice(0, 3);
};
/** Candidates farther than this are not "near the hotel" (the city centre is about 3 km away). */
const NEAR_METERS = 8000;
const within = <T>(work: Promise<T>, ms: number): Promise<T> => Promise.race([
  work, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), ms)),
]);
/** Over this many seconds on foot, the tram leads (TRANSIT_RULE). */
export const LONG_WALK_SECONDS = 20 * 60;
/**
 * The line after a walk of over 20 minutes: the computed tram or bus connection, or, when none could be computed,
 * that none is known and a car is the offer. Undefined for a short walk. Lines and times come only from the route.
 */
export const transitFact = async (maps: Maps, destination: Destination, walk: Route): Promise<string | undefined> => {
  if ((walk.seconds ?? 0) <= LONG_WALK_SECONDS) return undefined;
  try {
    const route = await within(maps.directions(destination, { mode: "transit" }), 8000);
    const rides = route.steps.filter((s) => s.transit);
    if (rides.length > 0 && (route.seconds ?? Infinity) < (walk.seconds ?? 0)) {
      return `  Over 20 minutes on foot, so lead with public transport: about ${route.duration} from the hotel by tram or bus (${rides.map((s) => s.instruction).join("; then ")}).`;
    }
  } catch { /* no connection: the car line below */ }
  return "  Over 20 minutes on foot and no tram or bus connection could be computed: state no tram line or time; give the walking time and suggest a taxi or the hotel car, which the kiosk can arrange.";
};
/** What a place is, as the facts may state it: the city guide's category for a guide place, else the map's category and cuisine. */
export const placeKind = (place: { name: string; category: string; cuisine?: string }, guide: readonly Stop[]): string => {
  const own = guide.find((s) => words(s.name) === words(place.name));
  if (own) return own.category;
  return place.cuisine ? `${place.category}, cuisine listed as ${place.cuisine.replace(/ · /g, ", ")}` : place.category;
};
const list = (names: string[]): string => names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;

/**
 * Research: several real map lookups, each one a progress line that names what it found. Candidates
 * (the cuisine's searches, then the kind of place), the top few's details, then the walking routes from
 * the hotel. Undefined when the request names no kind of place or the map is off: the guide path runs.
 */
export const gatherResearch = async (
  deps: JobDeps, question: string, reference: string, step: (text: string) => Promise<void>, tool: ToolSink = noSink,
): Promise<{ text: string; places: string[]; top: string[]; mapped: MapPlace[]; distances: Distance[]; nearNone?: string } | undefined> => {
  const cuisine = CUISINES.find(([re]) => accentTest(re, question));
  const kind = KINDS.find(([re]) => accentTest(re, question)) ?? (cuisine ? KINDS[0] : undefined);
  const maps = deps.maps;
  if (kind === undefined || !maps?.configured) return undefined;
  const parts: string[] = [];
  await step(STATUS_FOR.hotel_facts as string);
  await tool("hotel facts", "", async () => deps.facts, (f) => `${f.split("\n").filter(Boolean).length} facts`);
  parts.push("The hotel:\n" + deps.facts);
  const label = `${cuisine ? cuisine[1] + " " : ""}${kind[1]}s`;
  const queries = [...(cuisine?.[2] ?? []), kind[1]];
  type Candidate = Place & { fits: boolean; walk?: string; transit?: string; walkSeconds?: number; walkMeters?: number };
  const guide = deps.webRoot ? loadGuide(deps.webRoot) : [];
  const found = new Map<string, Candidate>();
  for (const [i, query] of queries.entries()) {
    const fits = !cuisine || i < queries.length - 1;
    await step(`Searching the map for ${fits ? query : `any ${kind[1]}`} near the hotel`);
    try {
      const results = (await tool("map search", query, () => within(maps.searchPlaces(query, { max: 10, detail: true }), 8000), (r) => namesOf(r)))
        .filter((p) => p.meters <= NEAR_METERS && kind[2].test(p.category) && !found.has(p.id));
      for (const p of results) found.set(p.id, { ...p, name: p.name.replace(/\s*\|.*$/, ""), fits });
      const hits = [...found.values()].filter((c) => c.fits);
      await step(fits
        ? `Found ${hits.length} ${label} so far${hits.length ? `: ${list(hits.slice(0, 3).map((c) => c.name))}` : ""}`
        : `Found ${results.length} more ${kind[1]}s near the hotel to compare with`);
    } catch (error) {
      log(`jobs: research search "${query}" failed:`, error instanceof Error ? error.message : String(error));
    }
  }
  const ranked = [...found.values()].sort((a, b) => Number(b.fits) - Number(a.fits) || (b.rating ?? 0) - (a.rating ?? 0) ||
    Number(b.openNow === true) - Number(a.openNow === true) || a.meters - b.meters);
  if (ranked.length === 0) {
    await step(`Found no ${label} on the map near the hotel`);
    return undefined;
  }
  // Distinct names: two branches of one chain are one candidate (the better-ranked branch).
  const top = ranked.filter((c, i) => ranked.findIndex((o) => o.name === c.name) === i).slice(0, RESEARCH_TOP);
  const fitting = ranked.filter((c) => c.fits).length;
  await step(`Found ${fitting} ${label}${ranked.length > fitting ? ` and ${ranked.length - fitting} other ${kind[1]}s` : ""}; checking ratings and opening hours for the top ${top.length}: ${list(top.map((c) => c.name))}`);
  for (const [i, c] of top.entries()) {
    if (c.rating !== undefined && c.hours !== undefined) continue;
    try {
      const [same] = (await tool("place details", c.name, () => within(maps.searchPlaces(c.name, { max: 3, detail: true }), 6000), (r) => {
        const p = r.find((x) => x.id === c.id || x.name === c.name) ?? r[0];
        return p ? [p.rating === undefined ? "no rating" : `rated ${p.rating} (${p.ratingCount ?? 0})`, p.openNow === undefined ? "hours unknown" : p.openNow ? "open now" : "closed now", p.cuisine].filter(Boolean).join(" \u00b7 ") : "no match";
      })).filter((p) => p.id === c.id || p.name === c.name && Math.abs(p.meters - c.meters) < 150);
      if (same) top[i] = { ...c, ...Object.fromEntries(Object.entries(same).filter(([, v]) => v !== undefined)), fits: c.fits };
    } catch { /* the candidate keeps what the search gave */ }
  }
  const rated = top.filter((c) => c.rating !== undefined).length;
  const hours = top.filter((c) => c.hours !== undefined || c.openNow !== undefined).length;
  await step(`${maps.source} has ${rated ? `ratings for ${rated}` : "no ratings"} and opening hours for ${hours} of the top ${top.length}; working out the walking routes from the hotel`);
  for (const c of top) {
    try {
      const route = await tool("walking route", `hotel \u2192 ${c.name}`, () => within(maps.directions({ placeId: c.id, name: c.name }, { mode: "walk" }), 8000), (r) => `${r.distance} \u00b7 ${r.duration}`);
      c.walk = `${route.duration} on foot (${route.distance})`;
      c.walkSeconds = route.seconds;
      c.walkMeters = metersOf(route.distance);
      c.transit = (await transitFact(maps, { placeId: c.id, name: c.name }, route))?.trim();
    } catch { /* no route: the straight-line distance stays */ }
  }
  const walks = top.filter((c) => c.walk).map((c) => `${c.name} ${c.walk?.replace(/ on foot.*/, "")}`);
  if (walks.length) await step(`Walking times from the hotel: ${list(walks)}`);
  // Code ranks by the measured walk: the model's "near" and its pick follow distances, not its impression.
  const dist = (c: Candidate): Distance => ({ name: c.name, meters: c.walkMeters ?? c.meters, ...(c.walkSeconds ? { seconds: c.walkSeconds } : {}) });
  top.sort((a, b) => Number(b.fits) - Number(a.fits) || walkSecondsOf(dist(a)) - walkSecondsOf(dist(b)));
  const pool = top.some((c) => c.fits) ? top.filter((c) => c.fits) : top;
  const close = pool.filter((c) => !isFar(dist(c)));
  const closest = pool[0] as Candidate;
  const nearNone = close.length ? undefined : closestLine(closest.name, dist(closest), closest.transit);
  const ranking = close.length
    ? `Within a 15-minute walk of the hotel: ${list(close.map((c) => `${c.name} (${c.walk ?? distanceWords(dist(c).meters)})`))}. Only these may be called near or close.`
    : `Nothing within a 15-minute walk of the hotel. The closest is ${closest.name}: ${closest.walk ?? `${distanceWords(dist(closest).meters)} in a straight line`}${transitShort(closest.transit) ? `, or ${transitShort(closest.transit)}` : ""}. ` +
      "Say plainly that there is nothing right next to the hotel, and call none of these near, nearby or close.";
  parts.push(`What the guest asked for: ${label}. ${ranking}\nCandidates from ${maps.source}, closest first` +
    ` (a rating appears only where ${maps.source} has one${rated ? "" : "; it has none for these, so do not mention ratings as known"}):\n` +
    top.map((c, i) => [
      `${i + 1}. ${c.name} (${placeKind(c, guide)})${cuisine ? (c.fits ? `, matches the ${cuisine[1]} search` : `, not listed as ${cuisine[1]}`) : ""}`,
      c.address || undefined,
      c.walk ? `walk from the hotel: ${c.walk}` : `${(c.meters / 1000).toFixed(1)} km from the hotel in a straight line`,
      c.transit,
      c.openNow === undefined ? "opening hours unknown" : c.openNow ? "open now" : "closed now",
      c.hours?.length ? `hours: ${c.hours.join(", ")}` : undefined,
      c.rating === undefined ? undefined : `rated ${c.rating} by ${c.ratingCount ?? 0} reviewers`,
    ].filter(Boolean).join("; ")).join("\n") +
    (ranked.length > top.length ? `\nAlso found, not checked further: ${ranked.slice(top.length, 8).map((c) => `${c.name} (${(c.meters / 1000).toFixed(1)} km)`).join(", ")}` : ""));
  if (reference && deps.readBooking) {
    await step(STATUS_FOR.booking as string);
    try {
      parts.push("The guest's booking:\n" + JSON.stringify(await deps.readBooking(reference)).slice(0, 1500));
    } catch {
      parts.push("The guest's booking could not be read.");
    }
  }
  return { text: parts.join("\n\n"), places: ranked.map((c) => c.name), top: top.map((c) => c.name), mapped: ranked.slice(0, 8).map(toMapPlace),
    distances: [...top.map(dist), ...ranked.slice(top.length, 8).map((c) => ({ name: c.name, meters: c.meters }))], ...(nearNone ? { nearNone } : {}) };
};

/** Words the guide is searched by: its names, categories and aliases, plus a few planning words. */
const PLANNING = /\b(plan|evening|day|afternoon|morning|itinerary|things to do|what (should|can) (i|we) do|recommend|suggest|ideas?|kids|children|family|romantic|views?|walk)\b/i;

/**
 * Tier 3's facts, looked up by code before the model runs (the default path): the hotel's facts, the
 * guide's places the question names (all of them for a planning question), their walking routes, and
 * the booking. Each step is one code-written progress line.
 */
export const gatherFacts = async (
  guide: readonly Stop[], deps: JobDeps, question: string, reference: string,
  step: (text: string) => Promise<void>, tool: ToolSink = noSink,
): Promise<{ text: string; places: string[]; mapped: MapPlace[]; distances: Distance[] }> => {
  const parts: string[] = [];
  const distances: Distance[] = [];
  await step(STATUS_FOR.hotel_facts as string);
  await tool("hotel facts", "", async () => deps.facts, (f) => `${f.split("\n").filter(Boolean).length} facts`);
  parts.push("The hotel:\n" + deps.facts);
  await step(STATUS_FOR.places as string);
  const q = ` ${words(question)} `;
  const named = guide.filter((s) => [s.name, s.category, ...s.aliases].some((entry) => q.includes(` ${words(entry)} `)));
  const found = await tool("city guide", named.length ? named.slice(0, 3).map((s) => s.name).join(", ") : "whole guide",
    async () => named.length === 0 || PLANNING.test(question) ? [...guide] : named, (f) => namesOf(f));
  // The guide's minutes and directions start at the old Marktplatz location, not the hotel (Dreispitz):
  // only its names go in; walking routes are computed from HOTEL on the map.
  parts.push("Places in the hotel's city guide (central Basel, a tram ride or a long walk from the hotel):\n" + found.map((s) => `- ${s.name} (${s.category})`).join("\n"));
  const whole = found.length === guide.length;
  const routes: string[] = [];
  const mapped: MapPlace[] = [];
  if (named.length > 0 && named.length <= 4 && deps.maps?.configured) {
    // The step names what was really found, so a waiting line can be specific ("the cathedral and Spalentor").
    await step(`Found ${list(named.slice(0, 3).map((s) => s.name))} in the city guide; working out the walking routes from the hotel`);
    for (const s of named.slice(0, 3)) {
      try {
        const route = await tool("walking route", `hotel \u2192 ${s.name}`, () => within((deps.maps as Maps).directions({ query: `${s.name}, Basel` }, { mode: "walk" }), 8000), (r) => `${r.distance} \u00b7 ${r.duration}`);
        routes.push(`- ${s.name}: ${route.duration} on foot (${route.distance}) from the hotel. ${route.steps.slice(0, 4).map((x) => x.instruction).join(". ")}`);
        distances.push({ name: s.name, meters: metersOf(route.distance) ?? 0, ...(route.seconds ? { seconds: route.seconds } : {}) });
        const transit = await transitFact(deps.maps, { query: `${s.name}, Basel` }, route);
        if (transit) routes.push(transit);
        mapped.push({ name: s.name, lat: route.destination.location.lat, lng: route.destination.location.lng, placeId: route.destination.id });
      } catch { /* no route: no walking time is stated */ }
    }
  } else {
    await step(`Found ${whole ? "the whole city guide" : list(found.slice(0, 3).map((s) => s.name))}`);
  }
  parts.push(routes.length ? "Walking routes from the hotel (computed on the map from the hotel at Dreispitz):\n" + routes.join("\n")
    : "Walking times from the hotel to these places are not known here; do not state any.");
  const live: string[] = [];
  if (deps.maps?.configured) {
    await step(STATUS_FOR.maps as string);
    try {
      // The map gets a keyword, never the guest's sentence ("Where can I get a burger…" found 0 places): the dish or
      // cuisine first, then the broader kind of place when that finds nothing.
      const queries = mapQueries(question);
      let results: Awaited<ReturnType<Maps["searchPlaces"]>> = [];
      for (const query of queries) {
        results = await tool("map search", query, () => Promise.race([
          (deps.maps as Maps).searchPlaces(query, { max: 5, detail: true }),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error("maps timeout")), 4000)),
        ]), (r) => namesOf(r));
        if (results.length > 0) break;
      }
      live.push(...results.map((p) => p.name));
      distances.push(...results.map((p) => ({ name: p.name.replace(/\s*\|.*$/, ""), meters: p.meters })));
      mapped.push(...results.map(toMapPlace));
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
  return { text: parts.join("\n\n"), places: [...found.map((s) => s.name), ...live], mapped, distances };
};

export const delegateExtension = (deps: JobDeps): Extension => {
  const guide = loadGuide(deps.webRoot);
  /** Records the tool's output as verified and its fixed status line, in the tool's own commit. */
  const note = async (api: { conversationId: unknown; commit: <T>(c: (tx: never) => T | Promise<T>, ctx: Context) => Promise<T> }, tool: string, output: string, context: Context, args = ""): Promise<void> => {
    await api.commit(async (tx: never) => {
      const job = await (tx as { doc: (t: typeof JobDoc, id: unknown) => Promise<JobState> }).doc(JobDoc, api.conversationId);
      // The flow view's row for the model's own tool call; a booking is shown as read, never its contents.
      jobDebug(job.id, { t: "tool", call: `m${++callSeq}`, tool: TOOL_LABEL[tool] ?? tool, args: args.slice(0, 120), status: "done", summary: tool === "booking" ? "read" : output.replace(/\s+/g, " ").slice(0, 160) });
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
            : found.map((s) => `${s.name} (${s.category})`).join("\n") + "\nWalking times: ask walking_route (from the hotel at Dreispitz).";
          await note(api as never, "places", out, context, term);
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
          // The guide's own minutes start at the old Marktplatz location: the route is computed from HOTEL.
          let out = "That place is not in the city guide; no route is known.";
          if (stop !== undefined) {
            out = `No walking route to ${stop.name} could be computed; do not state a walking time.`;
            if (deps.maps?.configured) {
              try {
                const route = await within(deps.maps.directions({ query: `${stop.name}, Basel` }, { mode: "walk" }), 8000);
                out = `${stop.name}: ${route.duration} on foot (${route.distance}) from the hotel. ${route.steps.slice(0, 4).map((x) => x.instruction).join(". ")}`;
                const transit = await transitFact(deps.maps, { query: `${stop.name}, Basel` }, route);
                if (transit) out += "\n" + transit.trim();
              } catch { /* keep the no-route line */ }
            }
          }
          await note(api as never, "walking_route", out, context, `hotel \u2192 ${term}`);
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
/**
 * Planning and instruction talk in any of the four languages: about the user, the request, the tools or the
 * instructions ("The user is asking me to…", "I need to provide…", "Sie fragen nach…", "You can use the area
 * tools…", "devo fornire…", "je dois fournir…"). A guest never hears these: the live stream withholds them
 * (tiers.ts cleanLiveOutput) and the retelling drops the whole sentence.
 */
export const META_LEAK = new RegExp([
  // English: narrating the request, planning the answer, or pointing at tools.
  String.raw`\b(the (user|guest|customer|client) (is asking|asked|asks|wants|has asked|said|says|is saying)|the guest's (question|request)|i need to (provide|answer|give|tell|write|check)|i (am|was|have been) (asked|instructed|supposed) to|you can use (the )?(area )?tools?|use the (area )?tools|the instructions (say|tell|state)|according to (my|the) instructions|as instructed|my instructions (say|tell)|the prompt (says|tells))\b`,
  // German: "Sie fragen nach dem Namen…", "ich muss jetzt die…", "laut den Anweisungen".
  String.raw`\b(sie fragen (nach|mich|jetzt)|der gast (fragt|hat gefragt)|der nutzer (fragt|hat gefragt)|ich muss (jetzt )?(die|das|eine|einen|dem|den|ihnen)|ich soll (jetzt )?(die|das|eine|einen|dem|den)|laut (den )?anweisungen|die anweisungen (sagen|lauten)|die werkzeuge (nutzen|verwenden)|sie k[öo]nnen die (bereichs)?werkzeuge)\b`,
  // Italian: "l'utente sta chiedendo…", "devo fornire…", "puoi usare gli strumenti".
  String.raw`\b(l'utente (sta chiedendo|chiede|ha chiesto|vuole)|l'ospite (sta chiedendo|chiede|ha chiesto)|devo (fornire|rispondere|dire|scrivere|verificare)|le istruzioni (dicono|indicano)|secondo le istruzioni|puoi usare (gli strumenti|lo strumento)|pu[òo] usare (gli strumenti|lo strumento)|usa (gli strumenti|lo strumento))\b`,
  // French: "l'utilisateur demande…", "je dois fournir…", "vous pouvez utiliser les outils".
  String.raw`\b(l'utilisateur (demande|a demand[ée]|veut|est en train)|le client (demande|a demand[ée])|je dois (fournir|r[ée]pondre|dire|[ée]crire|v[ée]rifier)|les instructions (disent|indiquent)|selon les instructions|vous pouvez utiliser (les )?outils?|utilisez (les )?outils?)\b`,
  // A fact sheet or a plan for one, anywhere in the sentence ("Let me gather the key facts: - Location: …").
  String.raw`\b(?:key|main|important|the|hotel)\s+facts?\s*[:\uFF1A]|\b(?:fakten|fatti|faits|informations?|informazioni)\s*[:\uFF1A]|\s[-•*–]\s*(?:location|posizione|lokation|lage|address|adresse|indirizzo|name|nome|nom|öffnungszeiten|hours)\s*[:\uFF1A]|(?:^|[\s.;!?])(?:location|posizione|lokation|lage|adresse|address|hours|öffnungszeiten)\s*[:\uFF1A]`,
].join("|"), "i");
/**
 * A "label: value" dump read aloud ("Name: Maison du Rhin - Location: FHNW…", "Key facts about the hotel: - Location: …",
 * "Informazioni principali: - Posizione: …"): a fact sheet, never a spoken sentence, whatever language it is written in.
 */
// A label's colon, never the colon inside a clock time ("17:00", "23:00").
const LABEL_COLON = String.raw`[:\uFF1A](?!\d)`;
export const LABEL_DUMP = new RegExp([
  String.raw`^\s*(?:(?:key|main|hotel|important)\s+)?(?:facts?|info(?:rmation)?s?|details?|data|answer|reply|response|name|location|address|summary)\b[^.!?]{0,40}` + LABEL_COLON,
  String.raw`^\s*(?:wichtige|die wichtigsten|fakten|haupt|informationen|angaben|details|antwort|name|lage|adresse)\b[^.!?]{0,40}` + LABEL_COLON,
  String.raw`^\s*(?:informazioni|dati|fatti|dettagli|risposta|nome|posizione|indirizzo)\b[^.!?]{0,40}` + LABEL_COLON,
  String.raw`^\s*(?:informations?|donn[ée]es|faits|d[ée]tails|r[ée]ponse|nom|adresse|situation)\b[^.!?]{0,40}` + LABEL_COLON,
  // Bulleted fact lists, and a line that is mostly "label: value" pairs (clock times are not labels).
  String.raw`^\s*[-•*–]\s`,
  String.raw`^(?:(?:[^:]|:(?=\d)|(?<=\d):){1,24}` + LABEL_COLON + String.raw`[^.!?]{0,60}){2,}`,
].join("|"), "iu");
/** A street address or a Swiss postcode: "Freilager-Platz 1", "Hutgasse 15", "4142 Münchenstein". */
const ADDRESS = /\b[\p{L}-]*(?:strasse|straße|gasse|platz|weg|graben|berg|ring|allee|street|road|avenue|rue|via)\s+\d{1,4}[a-z]?\b|\b(?:at|on)\s+number\s+\d{1,4}\b|\b[1-9]\d{3}\s+\p{Lu}[\p{L}-]+/giu;
const TIME = /\b\d{1,2}[:.]\d{2}\b|\b\d{1,2}\s?(?:am|pm|uhr|h)\b|\b(?:noon|midnight)\b/gi;
const PRICE = /(?:CHF|Fr\.|SFr|€|\$|£)\s?\d+(?:[.,]\d+)?|\b\d+(?:[.,]\d+)?\s?(?:CHF|francs?|euros?|dollars?)\b/gi;
/** A run of capitalised words, with the small connectors names carry ("am", "St.", "de"). */
const NAME = /(?<![\p{L}'’])\p{Lu}[\p{L}'’-]+(?:\s+(?:(?:am|an|im|der|des|de|du|la|le|von|St\.?)\s+)?\p{Lu}[\p{L}'’-]+)*/gu;
/** Names that are not claims about a place the guest could walk to. */
const COMMON_NAMES = new Set(("basel bale switzerland swiss rhine rhein kleinbasel grossbasel old town marktplatz bellbot maison du rhin " +
  // German capitalises every noun: these are words of a German answer, never place names.
  "minute minuten gehminuten stunde stunden öffis tram trams bus busse fuß fussweg fußweg nähe stadt altstadt innenstadt küche option optionen alternative " +
  "restaurantplatz restaurants lokal lokale ort orte platz weg fahrt essen abend auto taxi rezeption zentrum spaziergang tipp wahl hotel hotels " +
  "öffnungszeiten oeffnungszeiten uhr preise montag dienstag mittwoch donnerstag freitag samstag sonntag montags freitags wochentags tage tag " +
  "reception hotel lobby breakfast wi-fi sbb tram christmas december january february march april may june july august september " +
  "october november monday tuesday wednesday thursday friday saturday sunday mondays tuesdays wednesdays thursdays fridays saturdays sundays english german french italian " +
  // Countries and regions are not venues a guest walks to: the guard is about places to go.
  "france germany italy austria europe alsace black forest").split(" "));
/** Sentence-opening words that are capitalised only because they open a sentence. */
const OPENERS = new Set(("start begin then next after afterwards finally for if you your the a an end enjoy head walk take visit return " +
  "stroll explore cross try both or and from in on at this that it its kids children grab finish wrap round continue stop follow " +
  "climb make spend have let when while there here is are we our i good great perfect also just with to by as so " +
  "i’ll i'll i’m i'm i’d i'd we’ll we'll you’ll you'll it’s it's let’s let's ill im id well youll its lets " +
  // German, French and Italian articles open a name the way "the" does: "Die SBB Kantine" is the SBB Kantine.
  "der die das den dem des ein eine einen einem le la les un une il lo gli una").split(" "));
export const GUARD_LINE = "Opening hours and prices are worth checking before you go.";
export const PLACE_LINE = "I only suggest places from the hotel's own city guide.";
export const RECEPTION_LINE = "Whether it is open, and what is nearest, is worth checking at reception.";

/** "is open", "closed on Mondays", "open until …": a status claim about a place. */
const STATUS_CLAIM = /\b(?:is|are|'s|’s|stays?|remains?)\s+(?:now\s+|currently\s+|still\s+|usually\s+|always\s+)?(?:open|closed)\b|\bopen\s+(?:until|till|from|daily|every|today|tonight|now|late|on)\b|\bclosed\s+(?:on|today|tonight|now|for)\b|\bopen\s+24\b/i;
/** "the nearest ATM is at …", "the closest pharmacy is …": a nearest-X claim. */
const NEAREST_CLAIM = /\b(?:nearest|closest)\s+([\p{L}-]+)/iu;
/** Dishes: claimed of a place in a sentence that says it serves, offers or is known for something. */
const DISH = /\b(fondue|raclette|r[öo]sti|rösti|cheese|sushi|sashimi|ramen|pizzas?|pasta|risotto|burgers?|kebabs?|curry|curries|noodles|dumplings|steaks?|tapas|schnitzel|tacos?|dim sum|seafood|fish|sausages?|bratwurst|geschnetzeltes|älplermagronen|cordon bleu|crêpes?|crepes?|flammkuchen|tarte flambée)\b/giu;
/** A cuisine said of a place: "Swiss food", "an Asian restaurant", "Italian cuisine". */
const CUISINE_CLAIM = /\b(swiss|italian|french|german|asian|chinese|japanese|thai|indian|vietnamese|korean|mexican|turkish|lebanese|greek|spanish|american|regional|mediterranean|vegan|vegetarian|alsatian|traditional|local)\s+(?:food|cuisine|dishes|specialit(?:y|ies)|restaurants?|kitchen|menu|cooking|fare|meals?)\b/giu;
const SERVES = /\b(serv(?:e|es|ed|ing)|offers?|offering|known for|famous for|speciali[sz]\w*|menu|dishes|cuisine|food|cooks?|makes?|try|get|have|enjoy|order|for|including|such as|like their)\b/i;
const NEGATED = /\b(no|not|don['’]t|doesn['’]t|isn['’]t|aren['’]t|without|never|cannot|can['’]t)\b/i;
export const MENU_LINE = "What a restaurant serves is worth checking with them before you go.";
/** The dishes and cuisines a sentence claims of a place that no verified line lists (the guest's words do not count). */
export const unsupportedFood = (sentence: string, lines: readonly string[]): string[] => {
  if (NEGATED.test(sentence)) return [];
  const claimed = [...sentence.matchAll(CUISINE_CLAIM)].map((m) => (m[1] as string).toLowerCase())
    .concat(SERVES.test(sentence) ? [...sentence.matchAll(DISH)].map((m) => m[0].toLowerCase()) : []);
  const facts = ` ${norm(lines.join(" "))} `;
  return [...new Set(claimed)].filter((w) => !facts.includes(` ${norm(w).replace(/s$/, "")}`));
};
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
  // German capitalises every noun ("auf direktem Wege", "in Frage", "der Industriekante"): in a German sentence a
  // lone capitalised word with no place noun in it is a noun, not a venue; multi-word names are still checked.
  const german = detectLang(sentence) === "de";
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
    if (german && words.length === 1) continue;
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
  const sentences = (answer.replace(/\s+/g, " ").trim().replace(/\b(St|Dr|Mr|Mrs|Ms|ca|approx)\.\s/g, "$1\u2024 ").replace(/(\d)[.](\d)/g, "$1\u2024$2").match(/[^.!?]+[.!?]*/g) ?? [])
    .map((x) => x.replace(/\u2024/g, "."));
  const kept: string[] = [];
  const dropped: string[] = [];
  const places: string[] = [];
  let numbers = false;
  let claims0 = false;
  let food = false;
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
    // A cuisine or a dish is a fact like a price: "they serve fondue" stands only when a verified line lists it.
    if (unverified.length === 0 && unknown.length === 0 && unsupportedFood(sentence, lines).length > 0) { dropped.push(sentence); food = true; continue; }
    if (unverified.length > 0 || unknown.length > 0) {
      dropped.push(sentence);
      places.push(...unknown);
      if (unverified.length > 0) numbers = true;
    } else kept.push(sentence);
  }
  let text = kept.join(" ");
  // An unknown place is dropped silently: a disclaimer about the guide is the machinery talking, not an answer.
  if (numbers) text = (text ? text + " " : "") + GUARD_LINE;
  else if (claims0) text = (text ? text + " " : "") + RECEPTION_LINE;
  // Before a closing offer ("Would you like directions…?"), so the offer stays the last thing the guest hears.
  if (food) text = kept.length > 0 && /\?$/.test(kept[kept.length - 1] as string) && text.endsWith(kept[kept.length - 1] as string)
    ? text.slice(0, text.length - (kept[kept.length - 1] as string).length) + MENU_LINE + " " + kept[kept.length - 1]
    : (text ? text + " " : "") + MENU_LINE;
  return { text: text || GUARD_LINE, dropped, places };
};

/* ------------------------------------------------------------ grounded, guest-facing answer (post-pass) */
/** A measured walk (or a straight-line distance) from the hotel to a gathered place. */
export type Distance = { name: string; meters: number; seconds?: number };
/** Over a 15-minute walk a place is not "near" the hotel. */
export const NEAR_WALK_SECONDS = 15 * 60;
/** Seconds on foot: the measured walk, else the straight line at about 4.8 km/h. */
export const walkSecondsOf = (d: Distance): number => d.seconds ?? Math.round(d.meters * 0.75);
export const isFar = (d: Distance): boolean => walkSecondsOf(d) > NEAR_WALK_SECONDS;
/** "2.7 km" or "650 m" as metres. */
export const metersOf = (s: string | undefined): number | undefined => {
  const m = s?.match(/([\d.,]+)\s*(km|m)\b/);
  if (!m) return undefined;
  const v = parseFloat((m[1] as string).replace(",", "."));
  return Number.isFinite(v) ? Math.round(m[2] === "km" ? v * 1000 : v) : undefined;
};
export const distanceWords = (m: number): string => m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(1)} km`;
/** "about 19 min by tram or bus" out of transitFact's line. */
export const transitShort = (t: string | undefined): string | undefined => {
  const m = t?.match(/about (.+?) from the hotel by tram or bus/);
  return m ? `about ${m[1]} by tram or bus` : undefined;
};
/** The honest line when nothing is within a 15-minute walk: code writes it from the measured ranking. */
export const closestLine = (name: string, d: Distance, transit?: string): string =>
  `There's nothing right next to the hotel; the closest I found is ${name}, ${distanceWords(d.meters)} away` +
  `${d.seconds ? `, about ${Math.round(d.seconds / 60)} minutes on foot` : ""}${transitShort(transit) ? ` or ${transitShort(transit)}` : ""}.`;
/** A sentence about the answer's own rules or sources: the guest never hears the machinery. */
const META = /\b(I only (?:suggest|recommend|name|mention|use|list)|only (?:suggest|recommend|name) places|according to (?:my|the) (?:instructions|rules|facts|data|list|information)|(?:my|the) (?:instructions|rules|guidelines)|as instructed|the facts (?:I have|given|provided|say|list|show)|from the facts|based on the (?:facts|information|data) (?:I have|given|provided)|listed above|in the list|I (?:was|have been|am) (?:told|asked|instructed)|I (?:cannot|can['’]t|am not able to) (?:browse|search|verify|check))\b/i;
const GUIDE_DISCLAIMER = /\s*,?\s*\b(?:from|in|of|on) the hotel['’]s own (?:city )?guide\b,?/gi;
const FILLER = /\s*,?\s*\bas (?:expected|requested|you asked|listed|mentioned)\b,?/gi;
const OPENING = /^(?:Alternatively|Also|Additionally|However|Otherwise|Instead|Besides|Moreover|Furthermore|Plus|Still|Anyway|And|But|Or|So|In addition|On the other hand|As an alternative|That said)\b[,:]?\s+/i;
/** An apology opening a sentence ("Entschuldigung,", "Sorry,", "Mi scusi,"): filler a spoken answer never needs;
 * stripped so what follows can be told on its merits — or dropped when it only repeats what was just said. */
export const APOLOGY = /^(?:sorry|entschuldigung(?:\s+bitte)?|(?:es\s+)?tut mir leid|scusi|mi scusi|scusa|mi dispiace|mi spiace|scusatemi|d[ée]sol[ée]e?|pardon|je (?:m'excuse|regrette))\b\s*[,!.:;—–-]*\s*/i;
/** Absence said in any of the four languages: "nothing", "there is no", "nichts/kein", "non c'è/nessun", "il n'y a rien/pas". */
export const ABSENT = /\b(nothing|nichts|kein\w*|nulla|niente|nessun\w*|rien|aucun\w*)\b|there(?:'s|'re| is| are) no\b|non c'(?:è|e)\b|non ci sono|il n'y a (?:rien|pas|aucun\w*)|gibt es (?:nichts|kein\w*)/i;
/** The hotel's doorstep, in any of the four languages: "right next to", "direkt neben", "proprio accanto", "juste à côté". */
export const DOORSTEP = /\b(?:right next to|next to (?:the |our )?hotel|directly next to|next door|direkt neben(?: dem hotel)?|neben dem hotel|unmittelbar (?:neben|bei)(?: dem)? hotel|proprio accanto(?: all'hotel)?|accanto all'hotel|juste à côté(?: de l'hôtel)?|à côté de l'hôtel)\b/i;
/** "Nothing right next to the hotel", whichever language says it: an absence claim about the doorstep. */
export const nothingNearClaim = (s: string): boolean => ABSENT.test(s) && DOORSTEP.test(s);
const BOTH = /\b(both (?:places|options|restaurants|spots|cafes|bars|of them|are|serve|offer)|either (?:place|one|option|of them)|the other (?:one|place|option|restaurant)|these two|the two (?:places|options|restaurants)|neither)\b/i;
const NEAR = /\s*\b(?:right |just |very )?(?:near(?:by)?(?: the hotel| here| us| you)?|close by|close to (?:the hotel|here|us|you)|next to the hotel|around the corner|within (?:easy |a short )?walking distance|a short walk(?: away| from the hotel)?|steps from the hotel)(?![\p{L}])/giu;
const NEGATION = /\b(no|nothing|none|not|isn['’]t|aren['’]t|nowhere|neither)\b/i;
const HAS_DISTANCE = /\d+(?:[.,]\d+)?\s*(?:km|m|min|mins|minutes?|kilomet\w*|met(?:er|re)s?)\b/i;
const namedIn = (sentence: string, distances: readonly Distance[]): Distance[] => {
  const s = ` ${norm(sentence)} `;
  const seen = new Set<string>();
  return distances.filter((d) => {
    const n = norm(d.name);
    if (n.length < 3 || seen.has(n) || !s.includes(` ${n} `)) return false;
    seen.add(n);
    return true;
  });
};
/**
 * One sentence made guest-facing, or "" to drop it: no talk of rules or sources, no leading "Alternatively" on the
 * first sentence, no "both places" the guest never heard, no unsupported "best", and no "near" for a place over a
 * 15-minute walk (it becomes the measured distance).
 */
export const tidySentence = (sentence: string, distances: readonly Distance[], opts: { first?: boolean; names?: number } = {}): string => {
  let s = sentence.trim();
  if (!s) return "";
  // A leading apology is filler ("Entschuldigung, direkt neben dem Hotel gibt es …"): what follows stands alone.
  for (;;) { const cut = s.match(APOLOGY); if (!cut) break; s = s.slice(cut[0].length); }
  if (!s) return "";
  s = s.replace(/^(\p{Ll})/u, (c) => c.toUpperCase());
  const named = namedIn(s, distances);
  if (META.test(s) || META_LEAK.test(s) || LABEL_DUMP.test(s)) return "";
  if (GUIDE_DISCLAIMER.test(s)) { GUIDE_DISCLAIMER.lastIndex = 0; if (named.length === 0) return ""; s = s.replace(GUIDE_DISCLAIMER, ""); }
  GUIDE_DISCLAIMER.lastIndex = 0;
  s = s.replace(FILLER, "");
  if (BOTH.test(s) && Math.max(named.length, opts.names ?? 0) < 2) return "";
  if (opts.first) {
    // "I've looked into it: Alternatively, …": the discourse word after an opening phrase goes too.
    const lead = s.match(/^([^:]{0,40}:\s*)(.*)$/);
    if (lead && OPENING.test(lead[2] as string)) s = (lead[1] as string) + (lead[2] as string).replace(OPENING, "");
    else s = s.replace(OPENING, "");
    // "If you prefer to stay closer…, the gym…": a condition that compares with something the guest never heard.
    s = s.replace(/^(?:If you(?:['’]d| would)? (?:prefer|rather|want something|like something)[^,]{0,80},\s*)/i, "");
    s = s.replace(/^(\p{Ll})/u, (c) => c.toUpperCase()).replace(/(:\s*)(\p{Ll})/u, (_m, a: string, c: string) => a + c);
  }
  // Superlatives the facts cannot back: "the best" is an opinion, the ranking is by distance.
  s = s.replace(/\b(?:the )?(?:very )?(?:best|finest|greatest)(?![- ]rated)\b/gi, (m) => /^the/i.test(m) ? (m[0] === "T" ? "A good" : "a good") : (m[0] === "B" || m[0] === "F" || m[0] === "G" ? "Good" : "good"))
    .replace(/\b(my|our) top (pick|choice|recommendation)\b/gi, "$1 $2").replace(/\b(your|a) good bet\b/gi, "a good choice");
  // "near" follows the measured distance.
  const far = named.find(isFar) ?? (named.length === 0 && distances.length > 0 && distances.every(isFar)
    ? [...distances].sort((a, b) => walkSecondsOf(a) - walkSecondsOf(b))[0] : undefined);
  if (far && !NEGATION.test(s)) {
    const numbered = HAS_DISTANCE.test(s);
    let once = false;
    s = s.replace(NEAR, () => { if (numbered || once) return ""; once = true; return ` ${distanceWords(far.meters)} from the hotel`; });
  }
  s = s.replace(/\s+([,.!?;:])/g, "$1").replace(/,\s*([.!?])/g, "$1").replace(/,\s*,/g, ",").replace(/\s{2,}/g, " ").trim();
  if (!/[.!?]$/.test(s)) s += ".";
  return /\p{L}/u.test(s) ? s : "";
};
const FIXED_LINES = new Set<string>();
/** The whole answer after the fact guard: tidied, one to three sentences, honest when nothing is near. */
export const tidyAnswer = (text: string, distances: readonly Distance[], nearNone?: string, lang = "en"): string => {
  if (FIXED_LINES.size === 0) [GUARD_LINE, RECEPTION_LINE, MENU_LINE, PLACE_LINE].forEach((l) => FIXED_LINES.add(l));
  const sentences = (text.replace(/\s+/g, " ").trim().replace(/\b(St|Dr|Mr|Mrs|Ms|ca|approx)\.\s/g, "$1\u2024 ").replace(/(\d)[.](\d)/g, "$1\u2024$2")
    .match(/[^.!?]+[.!?]*/g) ?? []).map((x) => x.replace(/\u2024/g, ".").trim()).filter(Boolean);
  const names = namedIn(text, distances).length;
  const kept: string[] = [];
  const fixed: string[] = [];
  let saidNothingNear = false;
  for (const raw of sentences) {
    // The answer opens with what was found: never the guest's yes echoed back, never "I'm searching for …".
    const sentence = kept.length === 0 ? raw.replace(ECHO_YES, "").replace(/^\p{Ll}/u, (c) => c.toUpperCase()) : raw;
    if (kept.length === 0 && DOING_LINE.test(sentence) && sentence.replace(DOING_LINE, "").trim() === "") continue;
    if (FIXED_LINES.has(sentence)) { if (sentence !== PLACE_LINE && !fixed.includes(sentence)) fixed.push(sentence); continue; }
    const s = tidySentence(sentence, distances, { first: kept.length === 0, names });
    if (!s) continue;
    // "Direkt neben dem Hotel gibt es nichts. Entschuldigung, direkt neben dem Hotel gibt es kein Restaurant.":
    // the doorstep absence is said once; a sentence that only says it again (often behind an apology) is dropped.
    if (nothingNearClaim(s)) {
      if (saidNothingNear) continue;
      saidNothingNear = true;
    }
    kept.push(s);
  }
  const l = lang.slice(0, 2).toLowerCase();
  if (nearNone && !kept.some((s) => NEGATION.test(s) && /\b(near|close|next to|around|walk|nearby)\b/i.test(s)) &&
    (l === "en" || !kept.some((s) => /(nulla|niente|nessun|nichts|kein|neben|rien|aucun|accanto|vicin|nähe|côté)/i.test(s)))) {
    if (kept.length === 0) kept.push(nearNone);
    else kept.unshift(NOTHING_NEAR[l] ?? NOTHING_NEAR.en as string);
  }
  // A closed place never leads: the first open option goes first.
  const open = kept.findIndex((s) => !CLOSED.test(s));
  if (kept.length > 1 && CLOSED.test(kept[0] as string) && open > 0) kept.unshift(...kept.splice(open, 1));
  // A fixed caveat follows an answer it is about: the menu line only after a place that serves food.
  const said = kept.slice(0, 3);
  const caveat = l !== "en" ? [] : said.length ? fixed.filter((l) => l !== MENU_LINE || /\b(restaurant|caf[eé]|diner|bar|bistro|food|burger|eat|dinner|lunch)\b/i.test(said.join(" "))).slice(0, 1) : fixed.slice(0, 1);
  return [...said, ...caveat].join(" ") || text;
};

/** A thinking model writes its reasoning inline: <|inner_prefix|> … <|inner_suffix|> answer. Keep the answer. */
export const stripReasoning = (text: string): { answer: string; reasoningChars: number } => {
  const at = text.lastIndexOf("<|inner_suffix|>");
  if (at >= 0) return { answer: text.slice(at + "<|inner_suffix|>".length).trim(), reasoningChars: at };
  // Reasoning that never closed (cut off at the output limit) is not an answer.
  if (text.includes("<|inner_prefix|>")) return { answer: "", reasoningChars: text.length };
  return { answer: text.trim(), reasoningChars: 0 };
};
/**
 * The stored form of a thinking model's answer, as a pi session stores one: the inline <|inner_prefix|> … <|inner_suffix|>
 * reasoning becomes a thinking block, what follows the suffix the text. Keera returns it inline, so pi-durable would
 * journal the raw tags in a text block; afterResponse runs before the entry is journaled. Reasoning that never closed
 * (cut off) is all thinking and no text. False when there is nothing to split.
 */
export const splitThinking = (message: AssistantMessage): boolean => {
  const text = message.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  if (!text.includes("<|inner_prefix|>") && !text.includes("<|inner_suffix|>")) return false;
  const at = text.lastIndexOf("<|inner_suffix|>");
  const thinking = (at >= 0 ? text.slice(0, at) : text).replace(/<\|inner_(?:prefix|suffix)\|>/g, "").trim();
  const answer = at >= 0 ? text.slice(at + "<|inner_suffix|>".length).trim() : "";
  const others = message.content.filter((b) => b.type !== "text");
  message.content = [...others.filter((b) => b.type === "thinking"), { type: "thinking", thinking, thinkingSignature: "" },
    ...(answer ? [{ type: "text" as const, text: answer }] : []), ...others.filter((b) => b.type !== "thinking")];
  return true;
};
export const thinkingChars = (message: AssistantMessage): number =>
  message.content.reduce((n, b) => n + (b.type === "thinking" ? b.thinking.length : 0), 0);
/** What a voice cannot read: markdown emphasis, LaTeX boxes, list markers. */
const spoken = (text: string): string => text
  .replace(/^\s*(?:BellBot|Concierge|Assistant)\s*:\s*/i, "")
  .replace(/\\boxed\{([^}]*)\}/g, "$1").replace(/\\[()[\]]/g, "")
  .replace(/\*\*|__|`/g, "").replace(/^\s*[-*•]\s+/gm, "").replace(/\s+/g, " ").trim();

/* -------------------------------------------------------------- the durable retry (#162) */
/**
 * 70B-thinking can reach max_tokens inside <|inner_prefix|> and return no answer. Such a response is
 * successful for the provider, so the `afterResponse` hook turns it into a retryable error before
 * pi-durable classifies it: pi-durable journals the attempt (an error assistant entry, skipped in the
 * next request's context), sleeps its backoff durably and runs the request again under
 * `settings.retry`. The entry's errorMessage carries the next attempt's plan as JSON, and
 * `beforeProviderRequest` reads the newest plan of the run from the journal: attempt 2 doubles
 * max_tokens, attempt 3 (or 2, when there is no time or no open thinking) goes to plain 70B.
 * A restart in the backoff resumes on the journaled plan.
 */
export const RETRY_MARK = "bellbot-retry";
export type RetryPlan = { attempt: number; reason: "open-reasoning" | "empty"; model: string; maxTokens: number };
const MAX_ATTEMPTS = 3;
/** Plain 70B's attempt: four short spoken sentences need far less; it answers in a few seconds. */
const FALLBACK_MAX_TOKENS = 400;
/** Kept free after a thinking attempt: the backoff (2-4 s) and plain 70B's answer. */
const RETRY_SHARE_MS = 12_000;
/** 70B-thinking on Keera streams about 50-60 tokens/s (438 in 8.8 s, 4096 in 67 s). */
const THINK_TOKENS_PER_S = 55;
/** The max_tokens a thinking attempt starting `inMs` from now can spend and still leave the retry its share. */
const fitTokens = (deadlineAt: number | undefined, inMs = 0): number =>
  deadlineAt ? Math.max(256, Math.floor((deadlineAt - Date.now() - inMs - RETRY_SHARE_MS) / 1000 * THINK_TOKENS_PER_S)) : 16384;

const planOf = (message: unknown): RetryPlan | undefined => {
  const m = message as { role?: string; stopReason?: string; errorMessage?: string } | undefined;
  if (m?.role !== "assistant" || m.stopReason !== "error" || !m.errorMessage?.startsWith(RETRY_MARK)) return undefined;
  try { return JSON.parse(m.errorMessage.slice(RETRY_MARK.length + 1, m.errorMessage.indexOf("}") + 1)) as RetryPlan; } catch { return undefined; }
};
/** The newest plan since the newest user message: the attempt this request is. */
const latestPlan = async (api: HookApi, context: Context): Promise<RetryPlan | undefined> => {
  let cursor: unknown;
  for (let page = 0; page < 4; page++) {
    const { items, next } = await api.entries({ order: "descending" }, 25, cursor as never, context);
    for (const entry of items) {
      const message = entry.model?.[0];
      if (message?.role === "user") return undefined;
      const plan = planOf(message);
      if (plan) return plan;
    }
    if (next === undefined) return undefined;
    cursor = next;
  }
  return undefined;
};

export const durableRetryExtension = (cfg: Config, bigModel: string, fallbackModel: string): Extension => defineExtension({
  name: "concierge-durable-retry",
  hooks: [hook(GenerationTask, {
    afterResponse: async (message, api, context) => {
      // Stored as a pi session stores a thinking answer: the reasoning in a thinking block, the answer as text.
      splitThinking(message);
      if (message.stopReason !== "stop" && message.stopReason !== "length") return;
      if (message.content.some((b) => b.type === "toolCall")) return;
      const text = answerText(message);
      if (stripReasoning(text).answer !== "") return;
      const prev = await latestPlan(api, context);
      const attempt = prev?.attempt ?? 1;
      const job = await api.snapshot(JobDoc, api.conversationId, context);
      const reason: RetryPlan["reason"] = thinkingChars(message) > 0 || text.includes("<|inner_prefix|>") ? "open-reasoning" : "empty";
      const remaining = (job?.deadlineAt || Date.now() + cfg.bigBudgetMs) - Date.now();
      if (attempt >= MAX_ATTEMPTS || prev?.model === fallbackModel || remaining < 6000) {
        log(`jobs: ${job?.id} attempt ${attempt} ${reason}, no retry left (${Math.round(remaining)} ms of budget)`);
        trace("job.retry", { id: job?.id, attempt, reason, giveUp: true, remainingMs: Math.round(remaining) });
        jobDebug(job?.id, { t: "retry", attempt, reason, giveUp: true });
        return;
      }
      // More room only helps a thought that was cut off, and only when the doubled room still fits the budget.
      const used = prev?.maxTokens ?? (cfg.bigMaxTokens || fitTokens(job?.deadlineAt, -(Date.now() - message.timestamp)));
      const room = Math.min(used * 2, fitTokens(job?.deadlineAt, 2000 * 2 ** (attempt - 1)));
      const plan: RetryPlan = attempt === 1 && reason === "open-reasoning" && room > used * 1.3
        ? { attempt: attempt + 1, reason, model: bigModel, maxTokens: room }
        : { attempt: attempt + 1, reason, model: fallbackModel, maxTokens: FALLBACK_MAX_TOKENS };
      // Retryable for pi-durable (pi-ai's "returned an empty response"): journaled, backed off, sent again.
      message.stopReason = "error";
      message.errorMessage = `${RETRY_MARK} ${JSON.stringify(plan)} the model returned an empty response (${reason}, ${text.length + thinkingChars(message)} chars)`;
      log(`jobs: ${job?.id} attempt ${attempt} gave no answer (${reason}); pi-durable retries as attempt ${plan.attempt} on ${plan.model}, max_tokens ${plan.maxTokens}`);
      trace("job.retry", { id: job?.id, ...plan, remainingMs: Math.round(remaining) });
      jobDebug(job?.id, { t: "retry", ...plan });
    },
    beforeProviderRequest: async ({ model, payload }, api, context) => {
      if (model.api !== "openai-completions") return undefined;
      const plan = await latestPlan(api, context);
      const job = await api.snapshot(JobDoc, api.conversationId, context);
      const body = { ...(payload as Record<string, unknown>) };
      if (plan) body.model = plan.model;
      let maxTokens = plan?.maxTokens ?? cfg.bigMaxTokens;
      // A thinking attempt ends with time left for one more on plain 70B: its max_tokens follows the budget left.
      if (/thinking/i.test(String(body.model)) && job?.deadlineAt) maxTokens = Math.min(maxTokens || 8192, fitTokens(job.deadlineAt));
      if (maxTokens) {
        if ("max_completion_tokens" in body) body.max_completion_tokens = maxTokens; else body.max_tokens = maxTokens;
      }
      log(`jobs: ${job?.id} request attempt ${plan?.attempt ?? 1} on ${String(body.model)}, max_tokens ${maxTokens || "default"}`);
      return { payload: body };
    },
  })],
});

/* ------------------------------------------------------------------------------- the jobs */
export type JobEvent =
  | { t: "progress"; text: string }
  | { t: "status"; status: JobStatus; answer?: string; reason?: string };

export type StartOptions = { question: string; history?: readonly { role: string; content: string }[]; lang?: string; reference?: string; requestId?: string;
  /** The decision model's hint; jobs.ts classifies the question too (classifyJob). */
  depth?: JobDepth };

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
  /** The flow view's live transcript of one job (tool calls, thinking deltas, retries); in memory only. */
  debug?(id: string, listener: (e: JobDebug) => void): () => void;
  /** The job's transcript as its conversation stores it (tool calls, thinking blocks, retries, the end). */
  history?(id: string): Promise<JobDebug[]>;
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
  /** Research jobs' agent: the reasoning prompt, no tools (delegateResearchExtension). Quick prompt when absent. */
  researchExtension?: Extension;
  /** The durable retry of an answerless response (durableRetryExtension), selected by every job. */
  retryExtension?: Extension;
  deps: JobDeps;
  /** Jobs that were running when the process stopped are re-acquired here. */
  resume?: boolean;
};

/** Research's hard cap: gathering (about 8 s) plus thinking (20-35 s measured), plus the durable retry's share. */
const RESEARCH_CAP_MS = 60_000;
/** When a still-running comparison says so, once. */
const THINKING_NOTE_MS = 10_000;
const newJobId = (): string => `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const ms = (t0: number): number => performance.now() - t0;

const answerText = (message: AssistantMessage | undefined): string =>
  message === undefined ? "" : message.content.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();

export const openJobs = async (options: JobsOptions): Promise<Jobs> => {
  const { harness, ctx, cfg, big, fallback, extension, factsExtension, researchExtension, retryExtension, deps } = options;
  const withRetry = (e: Extension): Extension[] => retryExtension ? [e, retryExtension] : [e];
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
        answer: job.answer, places: (job.places ?? []).map((p) => ({ ...p })), reason: job.reason, model: job.model, ms: job.doneAt && job.startedAt ? job.doneAt - job.startedAt : undefined,
      } };
    }, ctx);
    void notify(conversationId);
    // The trace: progress, steers and the end of a job, as they are committed.
    const { before, job } = seen;
    if (job.last && job.last !== before.last) trace("job.progress", { id: job.id, text: job.last.split("\u0000")[1] });
    if (job.steers > before.steers) trace("job.steered", { id: job.id, text: job.lastSteer });
    if (job.status !== before.status) {
      jobDebug(job.id, { t: "end", status: job.status, ...(job.ms !== undefined ? { ms: job.ms } : {}), ...(job.status === "done" ? { answer: job.answer, places: job.places.map((p) => p.name) } : {}) });
      trace("job." + job.status, { id: job.id, model: job.model, ms: job.ms, ...(job.reason ? { reason: job.reason } : {}), ...(job.status === "done" ? { answer: job.answer, places: job.places } : {}) });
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
   * The thinking model's reasoning as it streams, for the flow view only: pi-durable commits the partial answer to
   * `pi.live` every 100 ms; this reads it about 4-5 times a second and sends what grew, markers stripped. The journal
   * gets only the start, the end and the size.
   */
  const writer = (conversationId: number): EntryWriter => async (kind, data) => {
    try {
      const conversation = await harness.conversation(conversationId as never, ctx);
      await conversation?.submit({ type: "write", entry: { kind, data: data as never } }, ctx);
    } catch (error) {
      log(`jobs: could not store ${kind}:`, error instanceof Error ? error.message : String(error));
    }
  };
  /**
   * A job's transcript as its conversation stores it, for a page that reloaded: the tool calls and results, each
   * attempt's thinking block (with how long it took), each retry's plan, the end. Gone with the conversation.
   */
  const history = async (id: string): Promise<JobDebug[]> => {
    const conversationId = await conversationOf(id);
    if (conversationId === undefined) return [];
    const items: { id: unknown; kind: string; data?: unknown; model?: readonly unknown[] }[] = [];
    let cursor: unknown;
    do {
      const page = await harness.commit(async (tx) => (tx as unknown as { scanEntries(q: unknown, n: number, c: unknown): Promise<{ items: typeof items; next?: unknown }> })
        .scanEntries({ conversationId }, 400, cursor), ctx);
      items.push(...page.items);
      cursor = page.next;
    } while (cursor !== undefined && items.length < 4000);
    items.sort((a, b) => Number(a.id) - Number(b.id));
    type Block = { type: string; text?: string; thinking?: string; id?: string; name?: string; arguments?: Record<string, unknown> };
    type Msg = { role?: string; content?: Block[] | string; toolCallId?: string; toolName?: string; isError?: boolean; details?: { ms?: number }; stopReason?: string; errorMessage?: string; model?: string };
    const out: JobDebug[] = [];
    const calls = new Map<string, { tool: string; args: string }>();
    const times = items.filter((e) => e.kind === "bellbot.think").map((e) => e.data as { ms?: number; model?: string });
    let attempt = 0;
    const label = (name = ""): string => TOOL_LABEL[name] ?? name.replace(/_/g, " ");
    const textOf = (m: Msg): string => typeof m.content === "string" ? m.content : (m.content ?? []).filter((b) => b.type === "text").map((b) => b.text ?? "").join("");
    const onMessage = (m: Msg, display: boolean): void => {
      if (m.role === "assistant") {
        for (const b of Array.isArray(m.content) ? m.content : []) {
          if (b.type !== "toolCall" || !b.id) continue;
          const args = String(b.arguments?.query ?? Object.values(b.arguments ?? {}).join(", "));
          calls.set(b.id, { tool: label(b.name), args });
          out.push({ t: "tool", call: b.id, tool: label(b.name), args, status: "running" });
        }
        const thought = (Array.isArray(m.content) ? m.content : []).filter((b) => b.type === "thinking").map((b) => b.thinking ?? "").join("");
        if (!display && thought) {
          attempt += 1;
          const took = times[attempt - 1];
          out.push({ t: "think", phase: "start", chars: 0, ms: 0, attempt, model: m.model ?? took?.model ?? "" });
          out.push({ t: "think", phase: "delta", text: thought, chars: thought.length, ms: took?.ms ?? 0, attempt });
          out.push({ t: "think", phase: textOf(m).trim() ? "answer" : "end", chars: thought.length, ms: took?.ms ?? 0, attempt });
        }
        const plan = planOf(m);
        if (plan) out.push({ t: "retry", ...plan });
      } else if (m.role === "toolResult" && m.toolCallId) {
        const known = calls.get(m.toolCallId) ?? { tool: label(m.toolName), args: "" };
        const said = m.toolName === "booking" ? "read" : textOf(m).replace(/\s+/g, " ").slice(0, 200);
        out.push({ t: "tool", call: m.toolCallId, ...known, status: m.isError ? "failed" : "done", ...(m.details?.ms !== undefined ? { ms: m.details.ms } : {}), summary: said });
      }
    };
    for (const entry of items) {
      if (entry.kind === "bellbot.toolCall" || entry.kind === "bellbot.toolResult") onMessage(entry.data as Msg, true);
      for (const m of entry.model ?? []) onMessage(m as Msg, false);
    }
    const view = await read(conversationId);
    if (view && view.status !== "running") {
      out.push({ t: "end", status: view.status, ...(view.doneAt && view.startedAt ? { ms: view.doneAt - view.startedAt } : {}),
        ...(view.status === "done" ? { answer: view.answer, places: (view.places ?? []).map((p) => p.name) } : {}) });
    }
    return out;
  };

  const streamThinking = (id: string, conversationId: number): (() => void) => {
    let attempt = -1, sent = 0, answered = false, started = 0, busy = false, model = "";
    const end = (): void => {
      if (!started) return;
      const took = Date.now() - started;
      trace("job.think", { id, phase: "end", attempt, model, chars: sent, ms: took });
      jobDebug(id, { t: "think", phase: "end", chars: sent, ms: took, attempt });
      // How long it thought, beside the thinking block the answer's entry stores (a display entry).
      void writer(conversationId)("bellbot.think", { attempt, model, chars: sent, ms: took, at: Date.now() });
      started = 0;
    };
    const poll = async (): Promise<void> => {
      if (busy) return;
      busy = true;
      try {
        const gen = (await harness.snapshot(LiveDoc, conversationId as never, ctx))?.generation;
        const message = gen?.message as { model?: string; content?: { type: string; text?: string; thinking?: string }[] } | undefined;
        if (!gen || !message) return;
        if (gen.attempt !== attempt) { end(); attempt = gen.attempt; sent = 0; answered = false; }
        model = plannedModel.get(id) ?? String(message.model ?? "");
        const blocks = message.content ?? [];
        const thought = blocks.filter((b) => b.type === "thinking").map((b) => b.thinking ?? "").join("");
        const text = blocks.filter((b) => b.type === "text").map((b) => b.text ?? "").join("");
        let reasoning = thought, answer = text;
        if (!thought) {
          const at = text.indexOf("<|inner_suffix|>");
          if (at >= 0) { reasoning = text.slice(0, at); answer = text.slice(at + "<|inner_suffix|>".length); }
          else if (/thinking/i.test(model || big.modelId) || text.includes("<|inner_prefix|>")) { reasoning = text.replace(/<\|[a-z_]*\|?$/, ""); answer = ""; }
          else reasoning = "";
        }
        reasoning = reasoning.replace(/<\|inner_(?:prefix|suffix)\|>/g, "");
        if (reasoning.length > sent) {
          if (!started) {
            started = Date.now();
            trace("job.think", { id, phase: "start", attempt, model });
            jobDebug(id, { t: "think", phase: "start", chars: 0, ms: 0, attempt, model });
          }
          const delta = reasoning.slice(sent);
          sent = reasoning.length;
          jobDebug(id, { t: "think", phase: "delta", text: delta, chars: sent, ms: Date.now() - started, attempt });
        }
        if (!answered && answer.trim()) {
          answered = true;
          if (started) jobDebug(id, { t: "think", phase: "answer", chars: sent, ms: Date.now() - started, attempt });
          end();
        }
      } catch { /* the next poll tries again */ } finally { busy = false; }
    };
    const timer = setInterval(() => { void poll(); }, 220);
    return () => { clearInterval(timer); end(); };
  };

  /**
   * Wait for the job's run, under its budget, and settle its document once. The submission whose
   * settlement carries the answer is recorded in the job's document (the input, or after a model error
   * the `continue` on the fallback model), so a restart waits on exactly the run it left behind.
   */
  const track = async (id: string, conversationId: number): Promise<void> => {
    if (tracking.has(id)) return;
    tracking.add(id);
    let ticker: NodeJS.Timeout | undefined;
    let stopStream: (() => void) | undefined;
    try {
      const conversation = await harness.conversation(conversationId as never, ctx);
      if (conversation === undefined) return;
      const job = await read(conversationId);
      if (job === undefined || job.status !== "running") return;
      // Research gets the longer cap; the durable retry (durableRetryExtension) sizes each attempt to fit in it.
      const research = job.depth === "research";
      const budget = research ? Math.max(cfg.bigBudgetMs, RESEARCH_CAP_MS) : cfg.bigBudgetMs;
      // The budget counts only time this process ran the job: spentMs is journaled every few seconds, and
      // a restart rebases the deadline on it instead of on startedAt (a dead server spent nothing).
      const segmentStart = Date.now();
      const spent = Math.max(0, job.spentMs ?? (segmentStart - job.startedAt));
      const deadline = segmentStart + budget - spent;
      await harness.commit(async (tx) => { const j = await tx.doc(JobDoc, conversationId as never); j.spentMs = spent; j.deadlineAt = deadline; }, ctx);
      if (job.spentMs !== undefined) trace("job.budget", { id, spentMs: Math.round(spent), remainingMs: Math.round(deadline - segmentStart), deadMs: Math.round(segmentStart - job.startedAt - spent) });
      ticker = setInterval(() => {
        void harness.commit(async (tx) => { const j = await tx.doc(JobDoc, conversationId as never); if (j.status === "running") j.spentMs = spent + (Date.now() - segmentStart); }, ctx).catch(() => {});
      }, 2000);
      let usedFallback = job.model === fallback.modelId;
      let thinking: NodeJS.Timeout | undefined;
      let submission = job.submission
        ? await (harness as unknown as { submission(id: string, ctx: Context): Promise<{ wait(ctx: Context): Promise<Settled> } | undefined> }).submission((/^\d+$/.test(job.submission) ? Number(job.submission) : job.submission) as never, ctx)
        : undefined;
      if (submission === undefined) {
        // Follow-ups that arrived while the facts were gathered (no run to steer yet) ride along with the input.
        const added = job.steers.length ? `\n\nThe guest has since added: ${job.steers.join("; ")}` : "";
        const content = research && factsFirst && job.verified[0] ? RESEARCH_PROMPT(job.question + added, job.verified[0], job.lang)
          : (factsFirst && job.verified[0] ? `Facts you may state (the only ones):\n${job.verified[0]}\n\n${job.question}` : job.question) + added + LANGUAGE_LINE(job.lang);
        const admitted = await conversation.submit({ type: "input", content, requestId: `job:${id}` }, ctx);
        await harness.commit(async (tx) => { (await tx.doc(JobDoc, conversationId as never)).submission = String(admitted.id); }, ctx);
        submission = admitted as never;
      }
      stopStream = streamThinking(id, conversationId);
      // A guest asking at 10-20 s hears that the comparison is still going, which is true until it settles.
      if (research && !usedFallback) {
        const thinkingOn = String((submission as { id?: unknown }).id ?? "");
        thinking = setTimeout(() => {
          void read(conversationId).then((j) => {
            if (j?.status === "running" && j.submission === thinkingOn) return progress(conversationId, "Still weighing the options against each other");
          }).catch(() => {});
        }, THINKING_NOTE_MS);
      }
      // Thinking cut off or empty is retried inside the run by pi-durable (durableRetryExtension), never here.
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
          const said = message?.role === "assistant" ? message : undefined;
          const { answer: raw, reasoningChars: inline } = stripReasoning(answerText(said));
          const reasoningChars = (said ? thinkingChars(said) : 0) || inline;
          const checked = guardFacts(firstPerson(spoken(raw)), now.verified, now.question, guideNames);
          const guarded = { ...checked, text: tidyAnswer(checked.text, now.distances ?? [], now.nearNone, now.lang || "en") };
          if (guarded.text !== checked.text) log(`jobs: ${id} tidied: ${JSON.stringify(checked.text).slice(0, 300)} -> ${JSON.stringify(guarded.text).slice(0, 300)}`);
          log(`jobs: ${id} answered by ${now.model} (reasoning ${reasoningChars} chars, ${raw.length} chars answer, ${guarded.dropped.length} dropped${guarded.places.length ? `, unknown places ${JSON.stringify(guarded.places)}` : ""})`);
          if (guarded.dropped.length > 0) log(`jobs: ${id} dropped: ${JSON.stringify(guarded.dropped).slice(0, 400)}`);
          clearTimeout(thinking);
          await update(conversationId, (j) => { j.status = "done"; j.answer = guarded.text; j.doneAt = Date.now(); j.reasoningChars = reasoningChars; j.places = answerPlaces(guarded.text, j.candidates ?? []); });
          return;
        }
        const reason = settled.status === "unanswered" ? settled.reason : "unknown";
        if (!usedFallback && (reason === "model_error" || reason === "no_model")) {
          usedFallback = true;
          const live = await harness.snapshot(LiveDoc, conversationId as never, ctx);
          // The endpoint and the model, never the key: a 403 "invalid API key" from the gateway can only be
          // traced if the journal says which URL and model the failing request went to.
          log(`jobs: ${id} ${big.modelId} at ${cfg.bigBaseUrl} failed (${reason}: ${JSON.stringify(live?.runFailure?.detail ?? settled.detail ?? "").slice(0, 300)}); continuing on ${fallback.modelId}`);
          await conversation.configure({ model: fallback, extensions: withRetry(extension) }, ctx);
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
      clearInterval(ticker);
      stopStream?.();
      tracking.delete(id);
    }
  };

  const jobs: Jobs = {
    timings,
    debug: watchJobDebug,
    history,
    setBookingReader: (reader) => { deps.readBooking = reader; },
    start: async (start) => {
      const t0 = performance.now();
      const id = newJobId();
      const context = (start.history ?? []).slice(-4).map((m) => `${m.role === "user" ? "Guest" : "BellBot"}: ${m.content}`).join("\n");
      const question = start.question.trim().slice(0, 1200);
      const content = context ? `Earlier in the conversation:\n${context}\n\nThe guest now asks: ${question}` : question;
      const depth = classifyJob(start.question, start.depth);
      const researching = depth === "research" && factsFirst && researchExtension !== undefined;
      const conversationId = await harness.commit(async (tx) => {
        const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
        await configure(tx, created.id, { model: big, extensions: withRetry(factsFirst ? (researching ? researchExtension as Extension : factsExtension) : extension), maxTurns: 6 });
        const job = await tx.doc(JobDoc, created.id);
        Object.assign(job, {
          id, question: content, lang: sessionLang(start.lang), reference: start.reference ?? "", status: "running",
          model: big.modelId, startedAt: Date.now(), progress: [], depth: researching ? "research" : "quick",
        });
        const index = await tx.doc(JobsIndexDoc);
        index.jobs[id] = created.id as unknown as number;
        index.order.push(id);
        while (index.order.length > MAX_JOBS) delete index.jobs[index.order.shift() as string];
        return created.id as unknown as number;
      }, ctx);
      ids.set(id, conversationId);
      timings.create.push(ms(t0));
      trace("job.started", { id, model: big.modelId, factsFirst, depth: researching ? "research" : "quick", question, admitMs: ms(t0) });
      void (async () => {
        let compare: string[] = [];
        if (factsFirst) {
          // Code looks the facts up before the model runs; they are the only facts it may state.
          const step = (text: string): Promise<void> => progress(conversationId, text);
          const researched = researching ? await gatherResearch(deps, start.question, start.reference ?? "", step, toolSink(id, writer(conversationId))) : undefined;
          const facts = researched ?? await gatherFacts(guide, deps, question, start.reference ?? "", step, toolSink(id, writer(conversationId)));
          compare = researched?.top ?? [];
          await update(conversationId, (j) => {
            j.verified.push(facts.text); j.candidates = [...(j.candidates ?? []), ...facts.mapped].slice(-24);
            j.distances = [...(j.distances ?? []), ...facts.distances].slice(-24);
            if (researched?.nearNone) j.nearNone = researched.nearNone;
          });
        }
        // Each progress line is committed when its step runs: the facts above, the model from here.
        await progress(conversationId, researching ? (compare.length > 1 ? `Comparing ${list(compare)} to pick the best one for you` : "Weighing what I found to pick the best for you") : "Putting the answer together");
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
        j.status = "running"; j.answer = ""; j.reason = ""; j.doneAt = 0; j.startedAt = Date.now(); j.submission = ""; j.progress = []; delete j.spentMs; delete j.deadlineAt;
      });
      trace("job.resumed", { id, round, text: follow });
      void (async () => {
        let content = `The guest follows up on your answer: ${follow}\nAnswer the follow-up, keeping what you already told them in mind.`;
        if (factsFirst) {
          const facts = await gatherFacts(guide, deps, follow, job.reference, (line) => progress(conversationId, line), toolSink(id, writer(conversationId)));
          await update(conversationId, (j) => { j.verified.push(facts.text); j.candidates = [...(j.candidates ?? []), ...facts.mapped].slice(-24); j.distances = [...(j.distances ?? []), ...facts.distances].slice(-24); });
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
