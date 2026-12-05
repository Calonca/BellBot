/**
 * The live tiers of docs/voice-architecture.md, after the transcript exists. All three start at once:
 *
 *   Tier 1, live model: always answers, immediately, streaming its first clause to TTS. It never waits
 *     for the decision and is the only voice the guest hears directly. It states only facts it was
 *     handed; an unknown hotel fact becomes "I'll check with reception", and a question that needs real
 *     work becomes "let me look into that" with no attempted answer.
 *   Tier 2, decision: zero-latency rules first, then one JSON-schema-constrained call that says
 *     none, delegate, or a route action (map, navigate, nearby, ride, stay) the page opens beside the
 *     live reply. It runs beside Tier 1 and never gates it. A rule that fires at 0 ms is known before
 *     Tier 1 starts, so its first clause fits ("let me look into that"); a model decision that lands
 *     later leaves the live line neutral.
 *   Tier 3, big model: async, budgeted, cancellable, off the audio path. Its answer is spoken as the
 *     next turn and from then on the page hands it to Tier 1 as a known fact. The page keeps a pending
 *     delegation across later small-talk turns and cancels it when new speech supersedes it.
 *
 * Route actions the page already knows (its synchronous `localRoute`) never reach this file; a ride
 * is proposed by code, never by a model.
 *
 * Plain `fetch` with SSE, not the Harness: the turn is stateless, and a durable single-turn
 * conversation serializes turns (a pending delegation would block the next live reply).
 */
import { HOTEL_FACTS } from "./orchestrator.ts";
/* ------------------------------------------------------------------------------------ prompts */
const LANGUAGE_NAMES: Readonly<Record<string, string>> = {
  en: "English", de: "German", fr: "French", it: "Italian", es: "Spanish", pt: "Portuguese"
};
const inLanguage = (lang: string | undefined): string => {
  const name = lang === undefined ? undefined : LANGUAGE_NAMES[lang];
  return name === undefined ? "" : `\nThe guest speaks ${name}: answer in ${name}.`;
};

export const LIVE_SYSTEM = "You are BellBot, the night concierge robot at Maison du Rhin in Basel, speaking aloud to a guest. " +
  "Reply in one or two short sentences of plain spoken text, no lists or markdown. Small talk is welcome. " +
  "For anything about the hotel use only the facts below. If the guest asks for a hotel fact that is not below " +
  "(a time, price, name, number, service or availability), you do not know it, neither yes nor no: say you will check " +
  "with reception. Never guess and never promise to bring, send or arrange anything. " +
  "If answering needs planning, recommendations or knowledge beyond these facts, say in one short sentence " +
  "\"let me look into that\" and do not attempt the answer. " +
  "Never say you booked, ordered, reserved or arranged anything, and never give directions yourself.\n" + HOTEL_FACTS;

/** Added when the rules already delegated before Tier 1 started. */
export const LIVE_DELEGATED = "\nA colleague is preparing the full answer to this message right now. Acknowledge it warmly in one short " +
  "sentence and say you are looking into it. Do not answer it yourself.";

export const BIG_SYSTEM = "You are the planning mind behind BellBot, the night concierge robot at Maison du Rhin, Marktplatz, Basel. " +
  "BellBot told the guest it is looking into their question; your reply is spoken next, in BellBot's voice. " +
  "Answer in at most four short spoken sentences, plain text, no lists or markdown. " +
  "You may use general knowledge of Basel; say when opening hours or prices are worth checking. " +
  "For the hotel use only these facts. Never say you booked, ordered or reserved anything: rides and " +
  "bookings are offered separately by the kiosk.\n" + HOTEL_FACTS;

export const DECISION_SYSTEM = "You route a hotel concierge robot's conversation. Classify the guest's message.\n" +
  "none = a short spoken reply is enough: greetings, small talk, thanks, questions about the hotel (breakfast, Wi-Fi, " +
  "check-out, gym, lifts, reception), yes/no, or anything a receptionist answers in one sentence.\n" +
  "delegate = needs thinking or knowledge: planning an evening or a day, recommendations with conditions, comparisons, " +
  "explanations, history, multi-step questions, anything needing more than two sentences.\n" +
  "map = show a named place on a map. navigate = walking directions to a named place. nearby = search a category near " +
  "the hotel (cafes, pharmacies). ride = a car or taxi to a destination. stay = the guest's reservation, room or checkout date.\n" +
  "value = the place, category or destination for map, navigate, nearby and ride; empty otherwise. Reply with JSON only.";

export const DECISIONS = ["none", "delegate", "map", "navigate", "nearby", "ride", "stay"] as const;
export type Decision = (typeof DECISIONS)[number];
export const DECISION_SCHEMA = {
  type: "object",
  properties: { decision: { type: "string", enum: [...DECISIONS] }, value: { type: "string", maxLength: 60 } },
  required: ["decision", "value"],
  additionalProperties: false,
} as const;

/* ------------------------------------------------------------------------------- hold lines */
/** Fixed fallbacks for when Tier 3 fails; never generated, never claiming anything happened. */
export const DELEGATE_FALLBACK = "I couldn't put a good answer together just now. Reception can help you with that.";

/* ---------------------------------------------------------------------------- tier 2 rules */
export type Decided = { decision: Decision; value: string; by: "rules" | "model" | "live" | "fallback"; ms: number };

const HOTEL_FACT = /\b(breakfast|wi-?fi|wireless|internet|password|check-?in|check-?out|checkout|gym|lift|elevator|reception|lounge|room \d{3}|key|towel|luggage|parking|pool|spa|sauna|laundry|minibar|pillow)\b/i;
const SMALL_TALK = /^(hi|hello|hey|hallo|gr[üu]ezi|bonjour|ciao|good (morning|afternoon|evening|night)|thanks?|thank you|merci|danke|ok(ay)?|cool|great|nice|bye|goodbye|see you|how are you|how('s| is) it going|how are things|who are you|what('s| is) your name|what can you do|are you a robot|yes|no|sure)\b/i;
const NEEDS_THINKING = /\b(plan|itinerary|schedule|recommend|suggest|ideas?|compare|difference between|explain|why|history|tell me (about|more)|what should (i|we) do|where should (i|we)|things to do|spend (a|the|my|our)|day trip|with (kids|children|a baby|my family)|romantic|budget|rainy day|best (way|place|time|restaurant|museum))\b/i;
/** Tier 1's own words for "this needs work": a live line that says it makes the turn a delegation. */
export const LOOKING_INTO = /\b(let me look (into|that up|it up)|look(ing)? into (that|it|this))\b/i;

/** Zero-latency first pass over the chat bucket. `undefined` means: ask the decision model. */
export const ruleDecision = (text: string): "none" | "delegate" | undefined => {
  const t = text.trim();
  if (NEEDS_THINKING.test(t)) return "delegate";
  if (HOTEL_FACT.test(t)) return "none";
  if (SMALL_TALK.test(t) && t.split(/\s+/).length <= 8) return "none";
  return undefined;
};

/* ------------------------------------------------------------------- the browser's localRoute */
/**
 * src/web-app/js/dev-backend.js `localRoute`, ported for the bench and for any server-side caller.
 * The page's copy also asks `FloorPlan.placeFor` for indoor places; this one does not.
 */
const CITY_PLACE = /\b(sbb|station|airport|museum|m[üu]nster|cathedral|marktplatz|rhine|bridge|old town|basel)\b/i;
const placeValue = (text: string): string => {
  const m = text.match(/\b(?:to|for|at|in)\s+([^\n]{2,40})$/i)
    ?? text.match(/\b(?:where(?:'s| is| are)|find|locate|show me)\s+(?:the\s+|a\s+|an\s+)?([^\n]{2,40})$/i);
  return m?.[1] ? m[1].trim().replace(/[.?!]+$/, "") : "";
};
export type RouteKind = "map" | "navigate" | "nearby" | "ride" | "stay" | "clarify" | "chat";
export const localRoute = (text: string): { kind: RouteKind; value: string } => {
  const t = String(text || "").trim();
  if (!t) return { kind: "chat", value: "" };
  if (/\b(reservation|booking|my stay|my room|checkout|check-out|check out|late check)\b/i.test(t)) return { kind: "stay", value: "" };
  if (/\b(ride|taxi|cab|car|chauffeur|driver|transfer|pick me up)\b/i.test(t)) {
    const dest = placeValue(t);
    return dest ? { kind: "ride", value: dest } : { kind: "clarify", value: "Where should the car take you?" };
  }
  if (/\b(directions?|walk|walking|route|navigate|take me|bring me|lead me|way to|how (do|can) i get|how to get)\b/i.test(t)) {
    const dest = placeValue(t);
    return dest ? { kind: "navigate", value: dest } : { kind: "clarify", value: "Where would you like to go?" };
  }
  if (/\b(nearby|near me|near here|near the hotel|around here|nearest|closest)\b/i.test(t)) {
    const cat = t.match(/\b(caf[ée]|coffee|restaurant|bar|pharmacy|chemist|atm|bank|supermarket|shop|hospital|bakery)\b/i)?.[1];
    return { kind: "nearby", value: cat ?? "café" };
  }
  if (/\b(where|show me|find|map|locate)\b/i.test(t) && CITY_PLACE.test(t)) return { kind: "map", value: placeValue(t) };
  return { kind: "chat", value: "" };
};

/* ------------------------------------------------------------------------- the endpoints */
export type Endpoint = { baseUrl: string; apiKey: string; model: string };
export type Message = { role: "system" | "user" | "assistant"; content: string };

const headers = (ep: Endpoint): Record<string, string> => ({
  "Content-Type": "application/json",
  ...(ep.apiKey ? { Authorization: `Bearer ${ep.apiKey}` } : {}),
});

/** One OpenAI-compatible streamed completion, yielding text deltas. */
export async function* streamChat(
  ep: Endpoint,
  messages: readonly Message[],
  options: { maxTokens: number; temperature?: number; signal?: AbortSignal },
): AsyncGenerator<string> {
  const response = await fetch(`${ep.baseUrl}/chat/completions`, {
    method: "POST",
    headers: headers(ep),
    body: JSON.stringify({
      model: ep.model,
      messages,
      stream: true,
      max_tokens: options.maxTokens,
      temperature: options.temperature ?? 0.3,
    }),
    signal: options.signal,
  });
  if (!response.ok || !response.body) throw new Error(`model endpoint answered ${response.status}`);
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") return;
      try {
        const delta = JSON.parse(data)?.choices?.[0]?.delta?.content;
        if (typeof delta === "string" && delta !== "") yield delta;
      } catch {
        // a keep-alive or a partial line: skip
      }
    }
  }
}

/** Tier 2's one call: `{decision, value}` under a JSON schema, temperature 0, a handful of tokens. */
export const modelDecision = async (ep: Endpoint, text: string, signal?: AbortSignal): Promise<{ decision: Decision; value: string }> => {
  const response = await fetch(`${ep.baseUrl}/chat/completions`, {
    method: "POST",
    headers: headers(ep),
    body: JSON.stringify({
      model: ep.model,
      messages: [{ role: "system", content: DECISION_SYSTEM }, { role: "user", content: text }],
      max_tokens: 40,
      temperature: 0,
      response_format: { type: "json_schema", json_schema: { name: "decision", strict: true, schema: DECISION_SCHEMA } },
    }),
    signal,
  });
  if (!response.ok) throw new Error(`decision endpoint answered ${response.status}`);
  const body = await response.json() as { choices?: { message?: { content?: string } }[] };
  const parsed = JSON.parse(body.choices?.[0]?.message?.content ?? "{}") as { decision?: unknown; value?: unknown };
  if (!DECISIONS.includes(parsed.decision as Decision)) throw new Error("decision outside the schema");
  return { decision: parsed.decision as Decision, value: typeof parsed.value === "string" ? parsed.value.trim().slice(0, 60) : "" };
};

/* ------------------------------------------------------------------------------- one turn */
export type TierEndpoints = {
  live: Endpoint;
  decision: Endpoint;
  big: Endpoint;
  /** The big model must start answering within this; otherwise the fixed fallback is spoken. */
  bigFirstTokenMs: number;
  bigTotalMs: number;
};

export type TurnInput = {
  text: string;
  history?: readonly Message[];
  lang?: string;
  /** Answers Tier 3 already gave this guest: handed to Tier 1 as known facts. */
  known?: readonly string[];
  /** A question still with Tier 3, so Tier 1 can say its answer is coming. */
  pending?: string;
  signal: AbortSignal;
};

/** What the page receives, one NDJSON line each. */
export type TurnEvent =
  | { t: "d"; text: string }
  | { t: "decision"; decision: Decision; value: string; by: Decided["by"]; ms: number; beforeFirstToken: boolean }
  | { t: "live-done"; ms: number }
  | { t: "big-start"; ms: number }
  | { t: "b"; text: string }
  | { t: "big-done"; ms: number; outcome: NonNullable<TurnTimings["bigOutcome"]> };

export type TurnTimings = {
  decision?: Decided;
  decisionBeforeFirstToken?: boolean;
  firstTokenMs?: number;
  firstClauseMs?: number;
  liveDoneMs?: number;
  bigFirstTokenMs?: number;
  bigDoneMs?: number;
  bigOutcome?: "answered" | "timeout" | "error" | "cancelled";
};

const CLAUSE_END = /[,.!?;:](\s|$)/;

const liveSystem = (input: TurnInput, delegated: boolean): string => {
  let system = LIVE_SYSTEM + inLanguage(input.lang);
  const known = (input.known ?? []).slice(-3).map((k) => k.trim().slice(0, 600)).filter(Boolean);
  if (known.length > 0) system += "\nAnswers you already gave this guest (known facts, state them as such):\n- " + known.join("\n- ");
  if (input.pending) system += `\nYour colleague is still preparing the answer to the guest's earlier question "${input.pending.slice(0, 200)}"; if they ask, say it is coming.`;
  if (delegated) system += LIVE_DELEGATED;
  return system;
};

/**
 * One guest turn after the page's `localRoute` said "chat". Tier 1, Tier 2 and (on delegation) Tier 3
 * all write to `emit`. Resolves when the last tier has finished; never rejects for a tier failure.
 */
export const runTurn = async (eps: TierEndpoints, input: TurnInput, emit: (event: TurnEvent) => void): Promise<TurnTimings> => {
  const t0 = performance.now();
  const since = (): number => Math.round(performance.now() - t0);
  const lang = inLanguage(input.lang);
  const history = (input.history ?? []).slice(-4);
  const timings: TurnTimings = {};

  // Tier 2, the zero-latency half: a rule known before Tier 1 starts shapes its first clause.
  const ruled = ruleDecision(input.text);
  let decided: Decided | undefined;
  let bigStarted: Promise<void> | undefined;
  const announce = (d: Decided): void => {
    if (decided !== undefined) return;
    decided = d;
    timings.decision = d;
    timings.decisionBeforeFirstToken = timings.firstTokenMs === undefined;
    emit({ t: "decision", decision: d.decision, value: d.value, by: d.by, ms: d.ms, beforeFirstToken: timings.decisionBeforeFirstToken });
    if (d.decision === "delegate") bigStarted = big();
  };

  // Tier 3: off the audio path, budgeted, aborted with the request.
  const big = async (): Promise<void> => {
    const ctrl = new AbortController();
    const cancel = (): void => ctrl.abort();
    input.signal.addEventListener("abort", cancel, { once: true });
    const firstToken = setTimeout(() => { if (timings.bigFirstTokenMs === undefined) ctrl.abort(); }, eps.bigFirstTokenMs);
    const total = setTimeout(() => ctrl.abort(), eps.bigTotalMs);
    let started = false;
    try {
      for await (const delta of streamChat(eps.big, [
        { role: "system", content: BIG_SYSTEM + lang }, ...history, { role: "user", content: input.text },
      ], { maxTokens: 220, signal: ctrl.signal })) {
        if (!started) {
          started = true;
          timings.bigFirstTokenMs = since();
          emit({ t: "big-start", ms: timings.bigFirstTokenMs });
        }
        emit({ t: "b", text: delta });
      }
      timings.bigOutcome = "answered";
    } catch {
      timings.bigOutcome = input.signal.aborted ? "cancelled" : started ? "answered" : "timeout";
      if (!input.signal.aborted && !started) {
        emit({ t: "big-start", ms: since() });
        emit({ t: "b", text: DELEGATE_FALLBACK });
      }
    } finally {
      clearTimeout(firstToken);
      clearTimeout(total);
      input.signal.removeEventListener("abort", cancel);
    }
    timings.bigDoneMs = since();
    if (!input.signal.aborted) emit({ t: "big-done", ms: timings.bigDoneMs, outcome: timings.bigOutcome ?? "error" });
  };

  if (ruled !== undefined) announce({ decision: ruled, value: "", by: "rules", ms: since() });

  // Tier 2, the model half: beside Tier 1, never in front of it.
  const decision = ruled !== undefined ? Promise.resolve() : modelDecision(eps.decision, input.text, input.signal)
    .then((d) => announce({ ...d, by: "model", ms: since() }))
    .catch(() => { /* advisory: Tier 1 has answered either way */ });

  // Tier 1: always, now.
  let liveText = "";
  try {
    for await (const delta of streamChat(eps.live, [
      { role: "system", content: liveSystem(input, ruled === "delegate") }, ...history, { role: "user", content: input.text },
    ], { maxTokens: 90, signal: input.signal })) {
      timings.firstTokenMs ??= since();
      liveText += delta;
      if (timings.firstClauseMs === undefined && CLAUSE_END.test(liveText)) timings.firstClauseMs = since();
      emit({ t: "d", text: delta });
    }
  } catch {
    // The live model failed: the page shows its own line. A pending decision still lands.
  }
  timings.liveDoneMs = since();
  emit({ t: "live-done", ms: timings.liveDoneMs });

  await decision;
  // Tier 1 said it would look into it and nothing else delegated: keep its word.
  if (!input.signal.aborted && LOOKING_INTO.test(liveText) && (decided === undefined || decided.decision === "none")) {
    decided = undefined;
    announce({ decision: "delegate", value: "", by: "live", ms: since() });
  }
  if (decided === undefined) announce({ decision: "none", value: "", by: "fallback", ms: since() });
  await bigStarted;
  return timings;
};
