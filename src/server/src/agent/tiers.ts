/**
 * The live tiers of docs/voice-architecture.md, after the transcript exists. All three start at once:
 *
 *   Tier 1, live model: always answers, immediately, streaming its first clause to TTS. It never waits
 *     for the decision and is the only voice the guest hears directly. It states only facts it was
 *     handed; an unknown hotel fact becomes "I'll check with reception", and a question that needs real
 *     work becomes "let me look into that" with no attempted answer.
 *   Tier 2, decision: zero-latency rules first, then one JSON-schema-constrained call that says
 *     side, noise, none, delegate, unclear, or a route action (map, navigate, nearby, ride, stay) the
 *     page opens beside the live reply. It runs beside Tier 1 and never gates it. A rule that fires at
 *     0 ms is known before Tier 1 starts, so its first clause fits ("let me look into that"); a model
 *     decision that lands later leaves the live line neutral.
 *   The first question is always "was this said to BellBot?": side talk (people talking to each other, a
 *     phone call, a TV, talk about BellBot in the third person) and noise (empty transcript, echo) are never
 *     answered (tiers.ts `ignored`), and a fluent sentence is never "unclear".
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
import { bookingPrompt, type BookingInput } from "./booking.ts";
import { statePrompt, transition, type ScreenState, type Stage, type StateKind } from "./states.ts";
import { HOTEL_WHERE, LABEL_DUMP, META_LEAK, THIRD_PERSON, accentTest, guardFacts, nothingNearClaim, tidySentence, type Distance, type JobDebug, type JobStatus, type JobView, type Jobs } from "./jobs.ts";
import { HOTEL, metersBetween } from "../maps/google.ts";
import { log, trace } from "../log.ts";
import { ACK_LINE, COMING_LINE, DELIVER_MOVED_OPENER, DELIVER_OPENERS, DOING_LINE, ECHO_YES, FALLBACK_LINE, OFFER_TO_CHECK, PROGRESS_LINE, STILL_LINE, STOPPED_LINE, TOO_LINE, confirmedAsk, deaccent, detectLang, inLang, isConfirm, line, LANGS, sessionLang, type Lang } from "./lang.ts";
/* ------------------------------------------------------------------------------------ prompts */
const LANGUAGE_NAMES: Readonly<Record<string, string>> = {
  en: "English", de: "German", fr: "French", it: "Italian", es: "Spanish", pt: "Portuguese"
};
/** How to ask for a repeat in each language: the English line in a French conversation is a language switch. */
export const SAY_AGAIN_IN: Readonly<Record<string, string>> = {
  en: "Sorry, could you say that again?", fr: "Pardon, pouvez-vous répéter ?", it: "Scusi, può ripetere?", de: "Entschuldigung, können Sie das wiederholen?",
};
/**
 * The reply language, last in the prompt: the 8B followed the language of the conversation history (an Italian
 * reply to a French turn, spoken with the French voice) when this was one line in the middle of the facts.
 * It also states the languages BellBot speaks, so it never says it does not speak French or Italian.
 */
export const inLanguage = (heard: string | undefined): string => {
  // Swiss German (gsw), and Swiss German that speech recognition misread as Dutch (nl), is answered in Standard German.
  const lang = heard === "gsw" || heard === "nl" ? "de" : heard;
  const name = lang === undefined ? undefined : LANGUAGE_NAMES[lang];
  const speaks = " You speak English, French, Italian and German fluently: never say you do not speak one of them." +
    " You understand Swiss German (Schweizerdeutsch, Baseldytsch) too; Swiss German speakers are answered in Standard German, as is" +
    " normal in Switzerland: never write dialect, never say you do not understand Swiss German.";
  if (name === undefined) return "\nLANGUAGE: reply in the language of the guest's last message." + speaks;
  return `\nLANGUAGE: the guest is speaking ${name} now. Write your whole reply in ${name} only, even when earlier turns of this ` +
    `conversation were in another language; never mix languages and never translate the guest's words into another language.` + speaks +
    (lang === "de" ? " Write Standard German (Hochdeutsch) spelling only, even when the guest's words are Swiss German: \"Wo isch dr Bahnhof?\" is answered \"Der Bahnhof ...\", never \"Dr Bahnhof ...\"." +
      " Write every word in full, never an abbreviation (\"Telefonnummer\", never \"Anrufnr\"). Articles: it is \"die Bar\", never \"der Bar\"." +
      " Speak like a friendly Swiss hotel receptionist, with Sie: short, natural sentences. Say \"Gern geschehen\" only when the guest thanked you; a remark like" +
      " \"Nice.\" or \"Gut.\" gets \"Freut mich.\" or a short question what they need. Check your grammar: \"ein verlängerter Aufenthalt\", \"eine weitere Nacht\"." : "") +
    (lang && SAY_AGAIN_IN[lang] ? ` Only for broken words that cannot be read, say ${JSON.stringify(SAY_AGAIN_IN[lang])}; when the guest stopped mid-sentence, ask how it goes on instead.` : "");
};

export const LIVE_SYSTEM = "You are BellBot, the night concierge robot at Maison du Rhin in Basel, speaking aloud to a guest. " +
  "The guest's words come from speech recognition and can be garbled. Only when the transcript is a run of broken words " +
  "that cannot be read at all, ask the guest to say it again, in a few words and nothing else. " +
  "An unfinished sentence (\"Et je voudrais un peu de...\": ask what they would like), a single word, a mispronounced word, a remark, an opinion, thanks or " +
  "a complaint is never unreadable: answer it, or ask them to go on. " +
  "A fluent sentence is never unreadable, however plain or odd: if the guest says something was not clear, that the audio " +
  "or the microphone was unclear, or complains about what you said, answer that instead and offer to repeat yourself. " +
  "Reply in one or two short sentences of plain spoken text, no lists or markdown. Small talk is welcome. " +
  "For anything about the hotel use only the facts below. If the guest asks for a hotel fact that is not below " +
  "(a time, price, name, number, service or availability), you do not know it, neither yes nor no: say you will check " +
  "with reception. Never guess and never promise to bring, send or arrange anything. " +
  "Breakfast (hours and price, and whether it is in their rate), the bar's hours, reception's hours (open 24 hours: staff 07:00-23:00, you overnight), " +
  "and the tram from the hotel are facts below: state them, never send the guest to reception for them, and never guess a " +
  "different number. " +
  "If answering needs planning, recommendations or knowledge beyond these facts, say in one short natural sentence " +
  "what you will look into, using only the words of what they asked, and do not attempt the answer. " +
  "Only state facts that appear in the hotel facts below, the guest's booking, or the answers handed to you; anything else you do " +
  "not know. Never offer or promise an action (looking something up, getting directions, a tram, a taxi) the guest did not ask for in " +
  "this message. Never list amenities or services unprompted. Never invent how a person is doing or what they think. " +
  "Never offer to check or look something up (\"Shall I check?\", \"Posso controllare per lei?\"): you either answer from the facts or say you are looking into it. " +
  "Never name a restaurant, shop or sight outside the hotel, never state a distance, a walking time or a view, and never describe where something is inside the hotel beyond the facts' own words. " +
  "If what they said is not a request (a remark, a comment about the demo or the system, talk to someone else), reply in a few words " +
  "or ask what they need; do not offer to open, check or arrange anything. Never repeat a sentence you already said in this conversation. " +
  "You are BellBot: always speak as yourself, in the first person; never name BellBot in the third person and never mention " +
  "models, tools, colleagues or a system. " +
  "If the guest asks whether you can hear them, say yes, you can hear them, and ask what they need. " +
  "If the guest asks what they just said, or asks you to repeat yourself, answer from the conversation above: quote their " +
  "own words back, or say your last sentence again. That is a real question, never a garbled transcript. " +
  "A question about you yourself (your name, your surname, where you are, what you are) is always meaningful: " +
  "answer it from the facts, never ask them to say it again. " +
  "Never name a tool, a function, an API or a service: you are speaking aloud to a guest, so say only what you can tell them or check for them. " +
  "Your reply is spoken aloud exactly as you write it: never narrate the request or your own thinking (\"The user is asking me…\", \"I need to…\", " +
  "\"Sie fragen nach…\", \"L'utente chiede…\"), never describe what you are about to do, and never write a fact sheet (\"Name: … Location: …\"): " +
  "your very first word is already the spoken answer. " +
  "A question asking how one says a word (\"Wie sagt man Frühstück?\", \"come si dice colazione?\", \"how do you say breakfast?\") is a translation " +
  "question: answer with the word in the language they name, or in the other languages you speak when they name none — never the same word back. " +
  "Never say you booked, ordered, reserved or arranged anything, and never give directions yourself. " +
  "Never say you are showing, opening or displaying a map, a route, a photo or anything on the screen unless you are told below " +
  "that the guest's screen is showing it this turn; otherwise say you can show it on the map if they want. " +
  "Never invent a phone number, an email address, a website or a contact: state only contacts written in the facts below.\n" + HOTEL_FACTS;

/** Added when the rules already delegated before Tier 1 started. */
export const LIVE_DELEGATED = "\nThe full answer to this message is being prepared right now. Reply with one short sentence that " +
  "names the topic of THIS question in three to six of the guest's own words and then says: let me look into that. " +
  "State no facts and do not answer it yourself.";

export const BIG_SYSTEM = `You are the planning mind behind BellBot, the night concierge robot at ${HOTEL_WHERE}. ` +
  "BellBot told the guest it is looking into their question; your reply is spoken next, in BellBot's voice: write as BellBot, " +
  "in the first person, and never name BellBot in the third person. " +
  "Answer in at most four short spoken sentences, plain text, no lists or markdown. " +
  "You may use general knowledge of Basel; say when opening hours or prices are worth checking. " +
  "For the hotel use only these facts, exactly as written: breakfast, the bar's hours, reception's hours (staff 07:00-23:00, you overnight) and the tram " +
  "from the hotel are all answered here, never with \"worth checking\". Never say you booked, ordered or reserved anything: rides and " +
  "bookings are offered separately by the kiosk.\n" + HOTEL_FACTS;

export const DECISION_SYSTEM = "You triage one speech segment heard by a hotel concierge robot at its kiosk. Answer the first question first: was this said TO BellBot?\n" +
  "side = people talking to each other, a phone call, a TV, or talk about BellBot in the third person. The bracketed line before the words carries the kiosk's cheap signals, and facing=no or sinceBotMs in the thousands is a strong side prior. A segment said to someone else is never answered.\n" +
  "noise = an empty or near-empty transcript, a cough, the robot's own echo, or a lone filler that asks nothing and answers nothing BellBot asked: \"Um\", \"more things\", \"back in.\", \"Nice.\" and \"Cool.\" alone are noise, never none.\n" +
  "Only a segment addressed to BellBot takes one of the route classes:\n" +
  "A question about this conversation is always none, never unclear and never delegate: the guest asks what was just " +
  "said, whether BellBot heard or remembers it, or asks it to repeat itself, and the live reply answers from what it was given.\n" +
  "none = a short spoken reply is enough: greetings, small talk, thanks, questions about the hotel (breakfast, Wi-Fi, " +
  "check-out, gym, lifts, reception), yes/no, \"do you hear me\", \"can you hear me\", \"hello?\", a question about the conversation " +
  "itself (\"what did I say?\", \"what did you say?\", \"can you repeat that?\", \"did you hear me?\", \"do you remember what I asked?\"), " +
  "or anything a receptionist answers in one sentence.\n" +
  "delegate = a concrete guest request that needs thinking or knowledge: planning an evening, a day or a trip, recommendations with conditions, comparisons, " +
  "explanations (\"explain why\"), history, multi-step questions, anything needing more than two sentences. Never delegate a remark, an opinion, " +
  "feedback, or talk about BellBot itself, its tools, delegation, models, the demo or the code: that is none (said to BellBot) or side (said to a colleague).\n" +
  "A question about this conversation is always none, never unclear and never delegate: the guest asks what was just said, whether BellBot " +
  "heard or remembers it, or asks it to repeat itself, and the live reply answers from what it was given.\n" +
  "map = show a named place on a map. navigate = walking directions to a named place. nearby = search a category near " +
  "the hotel (cafes, pharmacies). ride = a car or taxi to a destination. stay = the guest's reservation, dates, price or checkout.\n" +
  "room = the guest, talking to BellBot, asks which room they have, their room number, or where their own room is or how to find it, in any language " +
  "(\"Welches Zimmer habe ich?\", \"Zimmer, ich finde es nicht.\", \"Where is my room?\", \"Qual è la mia camera?\"; speech recognition writes the German Zimmer as Sima or Simmer, so \"Wo ist mein Sima?\" is room), also when other words come before it in the same segment. " +
  "A room question is room, never followup and never delegate, whatever research is open. The key itself is key. " +
  "When broken words or side talk run into a clear question to BellBot at the end of the segment, label that question: \"Try again? Zimmer, ich finde es nicht.\" is room, " +
  "\"I can uh I can maybe speak a bit that uh Hallo, welches Zimmer habe ich?\" is room. A segment that does not name a room (\"Try again?\", \"Where?\") is never room.\n" +
  "unclear = said to BellBot, but the words are a broken speech transcript: a garbled run of words or a fragment of a sentence " +
  "(\"Put it first time.\", \"And the of the\"). A fluent sentence is never unclear, however odd its subject. Never delegate these.\n" +
  "Worked examples: \"can you hear me?\" is none; \"What did I say in the last message?\" is none; \"Could you say that again?\" is none; " +
  "\"Put it first time.\" is unclear; a guest who starts a request and trails off, in any language, is none, never side: \"Et je voudrais un peu de...\" is none, \"Vorrei anche un po' di...\" is none; \"plan our evening, dinner then a museum, and explain why\" is delegate; concrete requests in any language are delegate, even when phrased casually: \"puoi guardarmi i ristoranti vicini con il rating più alto di cucina americana\" is delegate, \"mi consigli un bar carino qui intorno?\" is delegate, \"vous pouvez me trouver les meilleurs restaurants près d'ici ?\" is delegate, \"je cherche un musée pour demain\" is delegate, \"gibt es ein gutes Restaurant in der Nähe?\" is delegate; German and Swiss German (speech recognition writes Swiss German as Standard German, sometimes garbled or as Dutch-looking words) are guest requests like any other, never side because of the language: \"Weisch wo s Hotel isch?\" is none, \"Weisst du, wann das Hotel zumacht?\" is none, \"Chasch mer hälfe?\" is none, \"Kannst du mir helfen?\" is none, \"Kannst du mich verstehen, wenn ich Schweizerdeutsch rede?\" is none, \"Wo isch dr Bahnhof?\" is navigate, \"Wie komme ich zum Bahnhof?\" is navigate, \"Chasch mer e gueti Beiz in dr Nöchi empfehle?\" is delegate, \"Oké, dat is niet slecht\" said to BellBot is none; a short answer to BellBot's own question (BellBot asked \"Che tipo di cucina cerchi?\", the guest says \"americana\") continues that request and is delegate, never side; \"[segment faces=2 facing=no] yeah people have Revolut so they can just use it\" is side, because not one word is for BellBot; developers talking about the system are side: \"We ship this\", \"So maybe it's not built yet\", \"which I guess we are solving\", \"in the backlog so\", \"Better than the crackling for sure\", \"the latency is still too high\" are all side; \"Yes, you should use the tool, you should delegate the thinking in this case\" is none, never delegate, because it asks nothing about Basel or the hotel.\n" +
  "key = the guest, talking to BellBot, asks about their room key in any language, and the words name the key (key, key card, Schlüssel, chiave, clé, or speech recognition's mangled Schlüssel). Set the key field: get = how or where to get it, where it is, they need it; lost = they lost it, cannot find it any more, left it somewhere; broken = it does not open the door or stopped working. For every other decision the key field is empty. " +
  "A segment that only mentions a key inside other talk (\"Schlussserl. Ah, we had it, but then I re-deleted it.\") is side, and a bare \"Wo finde ich\" with no key word is unclear. " +
  "Speech recognition mangles the German word Zimmerschlüssel: \"Wo finde ich die Simmer Schluss?\" is key get, \"Schlussserl.\" alone is key get, \"Wo finde ich den Zimmerschlüssel?\" is key get (where to get it, not lost), \"I need the keys to the room.\" is key get, \"Where do I get my key?\" is key get, \"Dove prendo la chiave?\" is key get, \"Où est ma clé ?\" is key get, " +
  "\"Ich habe meinen Zimmerschlüssel verloren.\" is key lost, \"I lost my room key\" is key lost, \"Ich finde meinen Schlüssel nicht mehr\" is key lost, \"I can't find my key card\" is key lost, \"Non trovo più la chiave\" is key lost, \"My key doesn't open the door\" is key broken, \"La carte ne marche pas\" is key broken. " +
  "A hotel question that only mentions the key (\"is the gym open with the room key?\") is none.\n" +
  "value = the place, category or destination for map, navigate, nearby and ride; empty otherwise.\n" +
  "lang = the language BellBot replies in: en, de, fr or it. The guest state names the conversation language so far; keep it unless this segment is a " +
  "full, clear sentence said to BellBot in another language. A filler, a backchannel, a fragment, a broken or unclear segment, loanwords (\"Nice.\", \"Okay\", \"Hello\"), " +
  "a name and side talk keep the conversation language: in a German conversation \"But it set me told me like where\" keeps de, \"Nice.\" in an English conversation keeps en, " +
  "and \"Bonjour, vous parlez français ?\" in an English conversation is fr. Reply with JSON only.";

export const DECISIONS = ["none", "delegate", "unclear", "side", "noise", "map", "navigate", "nearby", "ride", "stay", "room", "checkin", "followup", "status", "key", "walk"] as const;
/** The key decision's closed value: the model labels, the page acts on the label and the guest's state. */
export const KEY_VALUES = ["get", "lost", "broken"] as const;
/** The guest's state, as facts for the decision model (checked in, room, key). */
/** The state on the guest's screen: the page's own, else what the server holds open (the car review awaiting a yes, the walk offer). */
export const screenOf = (input: { screen?: ScreenState; ride?: RideOffer; indoor?: IndoorOffer }): ScreenState | undefined =>
  input.screen ?? (input.ride ? { kind: "ride", value: input.ride.destination, waiting: true } : input.indoor ? { kind: "indoor", value: input.indoor.name, waiting: false } : undefined);
/** The guest's stage, for which states are reachable from here. */
export const stageOf = (input: { booking?: BookingInput; reference?: string; keyState?: string; indoor?: IndoorOffer; ride?: RideOffer }): Stage =>
  ({ checkedIn: Boolean(input.booking?.reference || input.reference), ...(input.keyState ? { keyState: input.keyState } : {}), indoorOffer: input.indoor !== undefined, rideOffer: input.ride !== undefined });
export const decisionState = (input: { booking?: BookingInput; reference?: string; keyState?: string; indoor?: IndoorOffer; ride?: RideOffer; screen?: ScreenState; lang?: string; langFrom?: string }): string => {
  const room = input.booking?.roomNumber ? String(input.booking.roomNumber) : "";
  const inStay = Boolean(input.booking?.reference || input.reference);
  const convo = sessionLang(input.langFrom ?? input.lang);
  return `\nGuest state: ${inStay ? `checked in${room ? `, room ${room}` : ""}` : "not checked in"}; room key ${input.keyState === "ready" ? "printed, waiting at reception" : input.keyState === "printing" ? "printing at reception" : "not printed yet"}; conversation language so far: ${convo}.` +
    (input.indoor ? `\nBellBot has just offered to walk the guest to ${input.indoor.name} inside the hotel (the way is on the screen) and is waiting for their answer: ` +
      "walk = the guest, talking to BellBot, accepts that offer in any language (\"yes\", \"let's go\", \"take me there\", \"lead the way\", \"show me\", \"andiamo\", \"gehen wir\", \"allons-y\"). " +
      "A no or \"not now\" is none. Never walk without this offer open." : "") +
    statePrompt(screenOf(input), stageOf(input), true);
};
/** The walk inside the hotel BellBot just offered on the page (the floor plan's "Take me there"), waiting for the guest's answer. */
export type IndoorOffer = { place: string; name: string };
/** Spoken when the guest accepts the walk (code-written, never the live model, which invented corridors and lifts). */
export const WALK_GO: Readonly<Record<Lang, string>> = {
  en: "Follow me, I'll take you there.", de: "Folgen Sie mir, ich bringe Sie hin.", fr: "Suivez-moi, je vous y emmène.", it: "Mi segua, la accompagno.",
};
/** Spoken when the guest declines the walk. */
export const WALK_STAY: Readonly<Record<Lang, string>> = {
  en: "All right, I'll stay here. The way is on the screen.", de: "Gut, ich bleibe hier. Der Weg ist auf dem Bildschirm.",
  fr: "D'accord, je reste ici. Le chemin est à l'écran.", it: "Va bene, resto qui. Il percorso è sullo schermo.",
};
/** A bare no in the four languages. */
export const isNo = (text: string): boolean => /^\s*(no|nope|nein|non|niente|nichts|rien|not now|nicht jetzt|pas maintenant|non ora)[\s.!,]*(thanks?|thank you|danke|merci|grazie)?[\s.!]*$/i.test(text);
/**
 * The open jobs, numbered for the decision model: with them it can route a segment to a job (a follow-up that
 * goes into that job's conversation, or a status question about it) instead of a new job or a live answer.
 */
export const decisionJobs = (jobs: readonly { status: string; question: string }[]): string => jobs.length === 0 ? "" :
  "\nResearch you are already doing or did for this guest (job number, status, request):\n" +
  jobs.map((j, i) => `${i + 1}. ${j.status}: ${j.question.replace(/\s+/g, " ").slice(-160)}`).join("\n") +
  "\nstatus = the guest asks how one of these is going, whether there is news, or what you found so far (\"how's it going?\", \"any news?\"). " +
  "followup = the guest adds to, corrects or continues one of these requests (\"make it vegetarian\", \"actually tomorrow\", \"and after that?\"). " +
  "For status and followup set job to the job number; otherwise job is empty. A new, unrelated request that needs thinking is delegate. " +
  "A remark, praise or comment about how BellBot behaves (\"this is exactly what we were thinking of\", \"the models are collaborating and we can see the flow\") " +
  "is never followup and never delegate: it is side.";
/**
 * Talk about BellBot's own machinery ("use the tool", "delegate the thinking", "the backlog"): never a job. A 70B run
 * on such a sentence comes back as filler, and the retelling then explains the meta-talk to the guest.
 */
export const META_TALK = /\b(the tools?|a tool|delegat\w*|the thinking|the models?|the prompt|backlog|the system|the demo|the code|we ship|ship (it|this)|built yet|latency|crackl\w*|the pipeline|the agent)\b/i;
/** Lines that carry no finding: the fact guard's caveats and the fallback. */
const HOLLOW_SENTENCE = /worth checking|reception can (help|tell)|check with reception|city guide|couldn'?t put a good answer|I'?m not sure|I don'?t (know|have)/i;
/**
 * A finished job whose answer says nothing concrete (only the fact guard's GUARD_LINE or a generic caveat):
 * dropped instead of delivered, so the guest never hears "Opening hours and prices are worth checking" alone.
 */
export const hollowAnswer = (answer: string): boolean => {
  const sentences = answer.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  return sentences.filter((s) => !HOLLOW_SENTENCE.test(s) && s.split(/\s+/).length >= 4).length === 0;
};
/** Tier 1's whole line for a transcript nobody can make sense of: code-written, never a Tier 3 job. */
export const SAY_AGAIN = "Sorry, could you say that again?";
/** How long Tier 1's first words wait for the decision model when no rule decided. */
export const DECISION_WINDOW_MS = 300;
/** The longest a language switch or a rule resume waits for the decision model before Tier 1 (median ~200 ms, max seen 1.2 s). */
export const PRE_DECISION_MS = 1500;
export type Decision = (typeof DECISIONS)[number];
export const DECISION_SCHEMA = {
  type: "object",
  // lang right after decision: the grammar writes fields in this order, and the 8B sometimes pads the tail with newlines until max_tokens.
  properties: { decision: { type: "string", enum: [...DECISIONS] }, lang: { type: "string", enum: ["en", "de", "fr", "it"] }, value: { type: "string", maxLength: 60 }, job: { type: "string", maxLength: 4 }, key: { type: "string", enum: ["", ...KEY_VALUES] }, screen: { type: "string", enum: ["", "same", "other"] } },
  required: ["decision", "lang", "value", "job", "key", "screen"],
  additionalProperties: false,
} as const;

/* ------------------------------------------------------------------------------- hold lines */
/** Fixed fallbacks for when Tier 3 fails; never generated, never claiming anything happened. */
export const DELEGATE_FALLBACK = "I couldn't put a good answer together just now. Reception can help you with that.";

/* ---------------------------------------------------------------------------- tier 2 rules */
export type Decided = { decision: Decision; value: string; by: "rules" | "model" | "live" | "live-promise" | "fallback"; ms: number; job?: string; screen?: "same" | "other"; lang?: string };
/**
 * The guest asked which room they have or where it is (the decision model's room label): code-written from the booking and the
 * hotel facts, never the live model, which invented floors, views and corridors ("im Flur neben den Aufzügen, mit Blick auf den Rhein").
 */
export const roomLine = (booking: BookingInput | undefined, reference: string | undefined, lang: string | undefined): string => {
  const l = sessionLang(lang);
  const n = booking?.roomNumber ? String(booking.roomNumber).trim() : "";
  if (!n) {
    return ({
      en: booking?.reference || reference ? "I can't see your room number on this screen yet. Reception can tell you." : "I can't see a booking on this screen yet. Tap Check in, and I'll tell you your room.",
      de: booking?.reference || reference ? "Ich sehe Ihre Zimmernummer hier noch nicht. Die Rezeption sagt sie Ihnen gerne." : "Ich sehe hier noch keine Buchung. Tippen Sie auf Einchecken, dann sage ich Ihnen Ihr Zimmer.",
      fr: booking?.reference || reference ? "Je ne vois pas encore votre numéro de chambre ici. La réception peut vous le donner." : "Je ne vois pas encore de réservation ici. Touchez Check-in et je vous dirai votre chambre.",
      it: booking?.reference || reference ? "Non vedo ancora il numero della sua camera qui. La reception può dirglielo." : "Non vedo ancora una prenotazione qui. Tocchi Check-in e le dirò la sua camera.",
    } as const)[l];
  }
  // HOTEL_FACTS: lifts on the right of the lobby, rooms 210-215 along the corridor past the lifts. Nothing else is known.
  const known = /^21[0-5]$/.test(n);
  return ({
    en: `You have room ${n}.` + (known ? " Take the corridor past the lifts, on the right of the lobby; your room is along it." : " Reception can show you the way."),
    de: `Sie haben Zimmer ${n}.` + (known ? " Gehen Sie rechts in der Lobby an den Liften vorbei den Gang entlang, dort liegt Ihr Zimmer." : " Die Rezeption zeigt Ihnen gerne den Weg."),
    fr: `Vous avez la chambre ${n}.` + (known ? " Prenez le couloir après les ascenseurs, à droite du hall ; votre chambre s'y trouve." : " La réception peut vous montrer le chemin."),
    it: `Lei ha la camera ${n}.` + (known ? " Prenda il corridoio dopo gli ascensori, a destra della hall: la sua camera è lì." : " La reception può indicarle la strada."),
  } as const)[l];
};

const HOTEL_FACT = /\b(breakfast|wi-?fi|wireless|internet|password|check-?in|check-?out|checkout|gym|lift|elevator|reception|lounge|room \d{3}|towel|luggage|parking|pool|spa|sauna|laundry|minibar|pillow|where are you|address|surname)\b/i;
/** The hotel's own bar, definite ("the bar", "die Bar", "il bar", "le bar" — never "a bar" or "un bar carino", which are a search). */
const HOTEL_BAR = /\b(the|die|il|le|l['’]|hotel|nostr[ao]|notre|unsere?|ihre?)\s*bar\b|\bbar\s+(dell'hotel|dell’hotel|de l'h[ôo]tel|des hotels|im hotel|of the hotel)\b/i;
/** A definite ask about the hotel's own bar (hours, open or not): a hotel fact, never a place search. */
const hotelBarAsk = (text: string): boolean => HOTEL_BAR.test(text) && !SEARCH_ASK.test(text) && !NEEDS_THINKING_INTL.test(text);
const SMALL_TALK = /^(hi|hello|hey|hallo|gr[üu]ezi|bonjour|ciao|good (morning|afternoon|evening|night)|thanks?|thank you|merci|danke|ok(ay)?|cool|great|nice|bye|goodbye|see you|how are you|how('s| is) it going|how are things|who are you|what('s| is) your (name|surname|job)|where are you( from| located| based)?|where (is|are) (the hotel|this|it)|what can you do|are you (a robot|real|human|there|listening|awake)|yes|no|sure|ja|nein|si|sì|oui|non|((can|do) you (still )?(hear|heard|see|understand) me|you (there|ok\b))|hello[?.!]*$)/i;
const NEEDS_THINKING = /\b(plan|itinerary|schedule|recommend|suggest|ideas?|compare|difference between|explain|why|history|tell me (about|more)|what should (i|we) do|where should (i|we)|things to do|spend (a|the|my|our)|day trip|with (kids|children|a baby|my family)|romantic|budget|rainy day|best (way|place|time|restaurant|museum))\b/i;
/** A question about the conversation itself: recalled, repeated, or confirmed. Always a live reply. */
const RECALL = /\b(what did (i|you) (just )?(say|ask|mean|tell)|what was (my|your) (last|last question|previous)|did you (hear|catch|get|understand|remember)|do you remember|(if|what) i (said|asked)|say (that|it) again|repeat (that|it|yourself)|come again|sorry,? what|pardon)\b/i;
/** The meta questions never delegate and are never "unclear": Tier 1 answers them from what it was handed (#143). */
export const isRecall = (text: string): boolean => RECALL.test(text);
/** Hotel facts, language, room and stay: Tier 1 answers from the facts and never promises to look further. */
export const LIVE_PINNED = "\nAnswer this yourself from the hotel facts. Never say you will look into it. If the facts do not have it, " +
  "say reception can help; for their room or booking, answer from their booking below.";
/** Tier 1's own words for "this needs work": a live line that says it makes the turn a delegation. */
export const LOOKING_INTO = new RegExp([
  String.raw`\b(let me (look (into|that up|it up)|check(?! with (reception|the front desk))|find (you|out)|look up|see what)|look(ing)? into (that|it|this|the|your|\w+)|i('ll| will) (look|check|find|search|get back)|i('m| am) (looking|checking|searching)( (for|into|up))?)\b`,
  // Italian, French, German: "cercherò", "controllo", "verifico", "je vais chercher", "ich schaue nach".
  String.raw`\b(cercher[òo]|controller[òo]|verificher[òo]|guarder[òo]|sto cercando|ora cerco|adesso cerco|controllo(?! con la reception)|verifico|do un'occhiata|vado a vedere)`,
  String.raw`\b(je vais (chercher|v[ée]rifier|regarder|trouver)|je cherche|je regarde|laissez-moi (chercher|v[ée]rifier|regarder))`,
  String.raw`\b(ich schaue|ich sehe nach|ich suche|ich pr[üu]fe|ich werde (nachsehen|suchen|pr[üu]fen|schauen)|lass(en sie)? mich (nachsehen|suchen|schauen))`,
].join("|"), "i");

/** The guest's language, and their own room and stay: Tier 1 and code answer these, never Tier 3. */
const LANGUAGE = /\b(speak|language|languages|english|german|deutsch|hochdeutsch|schweizerdeutsch|schwiizerd[üu]tsch|baseldytsch|dialekt|french|fran[cç]ais|italian|italiano|spanish|espa[nñ]ol|translate)\b/i;
const ROOM_STAY = /\b(my room|which room|what room|room number|my booking|my reservation|my stay|reservation|booking|check-?in|check-?out|checkout|late check|extend|extra night|nights?|my bill|invoice)\b/i;
/** A hotel fact, a language or a room/stay question: pinned to Tier 1 and code; nothing may delegate it. */
export const staysLocal = (text: string): boolean => HOTEL_FACT.test(text) || hotelBarAsk(text) || LANGUAGE.test(text) || ROOM_STAY.test(text);

/** A place category to search for, in English, Italian, French and German. */
const PLACE_CATEGORY = /\b(burgers?|pizza|sushi|kebab|coffee|caff[eè]|kaffee|drinks?|mangiar\w*|cenare|pranzare|eat|dinner|lunch|manger|d[îi]ner|abendessen|mittagessen|restaurants?|ristorant[ei]|trattori[ae]|pizzeri[ae]|osteri[ae]|caf[ée]s?|bars?|pubs?|museums?|muse[io]|mus[ée]es?|shops?|negozi|boutiques?|gesch[äa]ft\w*|bakery|panifici\w*|boulangeri\w*|b[äa]ckerei\w*|places? to eat|somewhere to eat|dove mangiare|o[ùu] manger|wo (man )?essen|food|cibo|essen|bouffe|cuisine|cucina|k[üu]che|ristorazione|gaststätte\w*|lokal\w*)\b/i;
/** A search, a quality bar or a recommendation, in English, Italian, French and German. */
const SEARCH_ASK = /\b(nearby|near (here|me|the hotel)|around here|in the area|closest|nearest|vicin\w*|nei dintorni|in zona|della zona|qui intorno|pr[èe]s d'ici|[àa] proximit[ée]|dans le quartier|autour|in der n[äa]he|hier in der|umgebung|best|top|highest|rated|rating|reviews?|migliori?|recensioni|valutazion\w*|voti|meilleur\w*|avis|not[ée]s?|beste\w*|bewertung\w*|empfehl\w*|recommend\w*|suggest\w*|consigli\w*|suggeri\w*|conseill\w*|sugg[ée]r\w*|find|look for|search|cerca\w*|trova\w*|guarda\w*|cherche\w*|trouve\w*|such\w*|finde\w*|american|americana?|italian[ao]?|chinese|cinese|japanese|giappones[ei]|indian[ao]?|thai|vegetarian[ao]?|vegan[ao]?|halal|kebab|sushi|burger)\b/i;
/** A recommendation or a plan asked for in Italian, French or German (English is NEEDS_THINKING). */
const NEEDS_THINKING_INTL = /\b(consigli\w*|suggeri\w*|raccomand\w*|pianific\w*|programma|itinerario|cosa (posso|possiamo) (fare|vedere)|conseill\w*|recommand\w*|que (faire|visiter)|planifi\w*|empfehl\w*|was (kann|k[öo]nnen) (ich|wir) (machen|unternehmen|sehen)|planen|ausflug)\b/i;
/** A concrete search, plan or recommendation: a job for the big model, whatever the decision model thinks. */
const PLACE_QUESTION = /\?|\b(quali|qual[ei]?|quale|which|welche[snr]?|quels?|quelles?|come sono|wie sind|comment sont|ci sono|gibt es|y a-t-il|any|altr[iea]|other|another|andere[snm]?|autres?|pi[ùu] vicin\w*|n[äa]her\w*|plus proches?|closer|nearer)\b/i;
/** "Uno più vicino?", "a closer one", "ein näheres": a nearer or another place, after places were talked about. */
const NEARER = /\b(pi[ùu] vicin\w*|meno lontan\w*|vicino a me|qua vicino|lì (vicino|dintorni)|dintorni|altr[iea] (posti|ristoranti|post[oi])|closer|nearer|another (one|place)|other (places|ones)|n[äa]her\w*|in der n[äa]he|andere[snm]? (lokal|restaurant|ort)\w*|plus pr[èe]s|plus proches?|d'autres)\b/i;
export const nearerAsk = (text: string, history: readonly Message[]): string | undefined => {
  if (!accentTest(NEARER, text) || META_TALK.test(text)) return undefined;
  const ask = [...history].reverse().find((m) => m.role === "user" && accentTest(PLACE_CATEGORY, m.content))?.content.trim();
  const talked = history.some((m) => accentTest(PLACE_CATEGORY, m.content)) || accentTest(PLACE_CATEGORY, text);
  if (!talked) return undefined;
  if (ask && norm(ask) !== norm(text)) return `${ask} — ${text.trim()}`.slice(-600);
  // No earlier words of the guest's in reach: the kind of place BellBot was talking about goes with the words.
  const kind = accentTest(PLACE_CATEGORY, text) ? "" : [...history].reverse().map((m) => m.content.match(PLACE_CATEGORY)?.[0] ?? deaccent(m.content).match(PLACE_CATEGORY)?.[0]).find(Boolean);
  return kind ? `${text.trim()} (${kind})` : text.trim();
};
export const concreteRequest = (text: string): boolean =>
  !META_TALK.test(text) && ((accentTest(PLACE_CATEGORY, text) && (accentTest(SEARCH_ASK, text) || accentTest(PLACE_QUESTION, text))) || accentTest(NEEDS_THINKING_INTL, text) ||
    /\b(rating|recensioni|bewertung\w*|avis)\b/i.test(text));

/** The guest's most recent concrete request in the recent history, newest first. */
export const lastConcreteAsk = (history: readonly Message[]): string | undefined =>
  [...history].reverse().find((m) => m.role === "user" && concreteRequest(m.content))?.content;
const NOT_A_SLOT = /^(no|non|nein|nope|grazie|merci|danke|niente|nothing|rien|nichts|va bene|d'accord|alles klar)\b/i;
/**
 * A short answer to BellBot's own question fills a slot of the guest's earlier request: BellBot asked "Che tipo di
 * cucina cerchi?" and the guest says "americana". That is the same request, never side talk: the combined text.
 */
export const slotFill = (text: string, history: readonly Message[]): string | undefined => {
  const last = history[history.length - 1];
  const t = text.trim();
  if (!last || last.role !== "assistant" || !/\?\s*$/.test(last.content.trim())) return undefined;
  if (t.split(/\s+/).length > 10 || isRecall(t) || META_TALK.test(t) || SMALL_TALK.test(t) || NOT_A_SLOT.test(t)) return undefined;
  const ask = lastConcreteAsk(history);
  return ask === undefined || norm(ask) === norm(t) ? undefined : `${ask.trim()} ${t}`.slice(-600);
};
const norm = (s: string): string => s.toLowerCase().replace(/\s+/g, " ").trim();
/** What a live promise should look up: the guest's words, or their earlier concrete request plus these words. */
export const promiseQuestion = (text: string, history: readonly Message[]): string => {
  if (concreteRequest(text)) return text;
  const ask = lastConcreteAsk(history);
  return ask === undefined ? text : `${ask.trim()} ${text.trim()}`.slice(-600);
};

/**
 * Two to three capitalized words and nothing else ("Maria Lopez"): a bare name. Not a place the kiosk knows
 * ("Basel SBB" is a place ask), never side talk — a guest who says their name is talking to BellBot.
 */
export const bareName = (text: string): string | undefined => {
  const t = text.trim().replace(/[.!?…]+$/, "").trim();
  if (!/^[A-ZÀ-Þ][\p{L}'’-]+(?:\s+[A-ZÀ-Þ][\p{L}'’-]+){1,2}$/u.test(t)) return undefined;
  if (/\d/.test(t) || CITY_PLACE.test(t) || HOTEL_FACT.test(t) || concreteRequest(t)) return undefined;
  const first = t.split(/\s+/)[0] as string;
  return NOT_A_PLACE.test(first) ? undefined : first;
};
/** A bare name with no question pending: a short greeting in the session language, by fixed copy, never silence. */
export const NAME_GREETING: Record<Lang, (name: string) => string> = {
  en: (n) => `Nice to meet you, ${n}! How can I help you?`,
  it: (n) => `Piacere, ${n}! Come posso aiutarla?`,
  de: (n) => `Freut mich, ${n}! Wie kann ich Ihnen helfen?`,
  fr: (n) => `Enchanté, ${n}! Comment puis-je vous aider ?`,
};

/* ----------------------------------------------------------------------- the hotel car */
/** A ride the guest asked for, parsed by rules: the destination key (or raw words), the day and the time. */
export type RideAsk = { destination: string; hour: number; minute: number; dayOffset: number };
/** A ride waiting for the guest's yes: what the review line said, as the store's proposal wants it. */
export type RideOffer = { destination: string; pickup: string; fareCHF: number };
const RIDE_WORD = /\b(cars?|taxis?|cabs?|ride|transfer|chauffeur|autos?|macchina|voitures?|wagen)\b/i;
const RIDE_DEST_KEYS: readonly [RegExp, string][] = [
  [/airport|flughafen|a[ée]roport/i, "airport"],
  [/\bsbb\b|\bstation\b|bahnhof|\bgare\b|stazione/i, "station"],
];
const RIDE_DAY = /\b(tomorrow|domani|morgen|demain)\b/i;
/** "at 7", "alle 7", "um 7", "à 7h", "7:30", "7h30": the pickup time in the guest's words. */
const rideTime = (t: string): { hour: number; minute: number } | undefined => {
  const m = t.match(/\b(?:at|alle|um|à|a|gegen)\s+(\d{1,2})(?:[:.h](\d{2}))?/i)
    ?? t.match(/\b(\d{1,2})\s*(?:h\b|uhr|o'?clock)/i)
    ?? t.match(/\b(\d{1,2})[:.](\d{2})\b/);
  if (!m) return undefined;
  const hour = Number(m[1]);
  if (!Number.isFinite(hour) || hour > 24) return undefined;
  return { hour: hour % 24, minute: m[2] ? Math.min(59, Number(m[2])) : 0 };
};
/**
 * The guest asks for a car ("I need a car to the airport tomorrow at 7", "mi serve un'auto per l'aeroporto"):
 * rules only, never a model. With no destination the answer is the clarify question; with one, the review.
 */
export const rideAsk = (text: string): RideAsk | "clarify" | undefined => {
  const t = text.trim();
  if (!RIDE_WORD.test(t) || isConfirm(t)) return undefined;
  let destination = "";
  for (const [re, key] of RIDE_DEST_KEYS) if (re.test(t)) { destination = key; break; }
  if (!destination) {
    const m = t.match(/\b(?:to|zum|zur|nach|ins?|per|pour|vers|for|für)\s+(?:the|den|die|das|dem|der|le|la|les|l'|il|lo|gli|un[ao]?|une|d')?\s*([\p{L}][\p{L}'’ -]{1,38}?)(?=\s+(?:tomorrow|domani|morgen|demain|today|heute|oggi|tonight|stasera|ce soir|at|alle|um|à|in\b)|[,.!?]|$)/iu);
    destination = (m?.[1] ?? "").trim().replace(/\s+/g, " ");
  }
  if (!destination) return "clarify";
  const time = rideTime(t);
  const now = new Date();
  const dayOffset = RIDE_DAY.test(t) ? 1 : 0;
  const hour = time?.hour ?? (now.getHours() + 1) % 24;
  return { destination, hour, minute: time?.minute ?? 0, dayOffset: time === undefined && dayOffset === 0 ? 0 : dayOffset };
};
/** Europe/Zurich's offset from UTC at one instant, so a wall-clock pickup becomes a correct ISO instant. */
const zurichOffsetMs = (utc: number): number => {
  const dtf = new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Zurich", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
  const parts = Object.fromEntries(dtf.formatToParts(new Date(utc)).map((p) => [p.type, p.value]));
  return Date.parse(`${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}Z`) - utc;
};
/** The pickup instant for a Zurich wall time, today or tomorrow; a time already past today is tomorrow's. */
export const zurichPickup = (dayOffset: number, hour: number, minute: number): { iso: string; dayOffset: number } => {
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Zurich", year: "numeric", month: "2-digit", day: "2-digit" });
  const today = fmt.format(new Date());
  const mk = (off: number): string => {
    const date = fmt.format(new Date(Date.parse(`${today}T12:00:00Z`) + off * 86_400_000));
    const hm = `T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00Z`;
    const guess = Date.parse(date + hm);
    return new Date(guess - zurichOffsetMs(guess)).toISOString();
  };
  let iso = mk(dayOffset);
  if (Date.parse(iso) < Date.now() + 5 * 60_000 && dayOffset === 0) { iso = mk(1); return { iso, dayOffset: 1 }; }
  return { iso, dayOffset };
};
const RIDE_DEST_NAME: Record<Lang, Record<string, string>> = {
  en: { airport: "the airport", station: "Basel SBB station" },
  it: { airport: "l'aeroporto", station: "la stazione Basel SBB" },
  de: { airport: "zum Flughafen", station: "zum Bahnhof Basel SBB" },
  fr: { airport: "l'aéroport", station: "la gare de Bâle SBB" },
};
/** The pickup time as the guest hears it: "tomorrow at 7:00", "domani alle 7:00", "morgen um 7:00 Uhr", "demain à 7h00". */
const rideWhen = (lang: Lang, dayOffset: number, hour: number, minute: number): string => {
  const day = ({ en: ["today", "tomorrow"], it: ["oggi", "domani"], de: ["heute", "morgen"], fr: ["aujourd'hui", "demain"] } as const)[lang][dayOffset > 0 ? 1 : 0];
  const mm = String(minute).padStart(2, "0");
  const at = ({ en: "at", it: "alle", de: "um", fr: "à" } as const)[lang];
  const hm = lang === "fr" ? `${hour}h${mm}` : lang === "de" ? `${hour}:${mm} Uhr` : `${hour}:${mm}`;
  return `${day} ${at} ${hm}`;
};
/** The spoken pickup time read back from the stored ISO instant (the confirmation re-states what the review said). */
export const rideWhenIso = (lang: Lang, iso: string): string => {
  const dayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Zurich", year: "numeric", month: "2-digit", day: "2-digit" });
  const hmFmt = new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Zurich", hour: "2-digit", minute: "2-digit", hour12: false });
  const dayOffset = Math.round((Date.parse(dayFmt.format(new Date(iso)) + "T12:00:00Z") - Date.parse(dayFmt.format(new Date()) + "T12:00:00Z")) / 86_400_000);
  const parts = Object.fromEntries(hmFmt.formatToParts(new Date(iso)).map((p) => [p.type, p.value]));
  return rideWhen(lang, Math.max(0, Math.min(1, dayOffset)), Number(parts.hour) % 24, Number(parts.minute));
};
/** The drive-time estimate by destination, the same demo numbers the page's sheet shows. */
const rideDrive = (lang: Lang, destination: string): string => {
  const airport = destination === "airport";
  const station = destination === "station";
  const minutes = airport ? 20 : station ? 8 : 15;
  return ({ en: `about ${minutes} minutes`, it: `circa ${minutes} minuti`, de: `etwa ${minutes} Minuten`, fr: `environ ${minutes} minutes` } as const)[lang];
};
/** The destination as a spoken phrase; canonical keys are localized, a raw extraction stays the guest's word. */
export const rideDestText = (lang: Lang, destination: string): string =>
  RIDE_DEST_NAME[lang][destination] ?? (lang === "de" ? `nach ${destination}` : destination);
/** The review the guest confirms with a yes: destination, pickup time, fare and drive time, then the question. */
export const rideReviewLine = (lang: Lang, destination: string, when: string, drive: string): string => ({
  en: `A hotel car to ${destination}, pickup ${when} at the hotel entrance. Fixed fare CHF 85, ${drive}. Shall I book it?`,
  it: `Un'auto dell'hotel per ${destination}, partenza ${when} dall'ingresso. Prezzo fisso 85 franchi, ${drive}. La prenoto?`,
  de: `Ein Hotelwagen ${destination}, Abholung ${when} am Hoteleingang. Festpreis 85 Franken, ${drive}. Soll ich ihn buchen?`,
  fr: `Une voiture de l'hôtel pour ${destination}, départ ${when} à l'entrée. Tarif fixe 85 francs, ${drive}. Je la réserve ?`,
} as const)[lang];
/** The read-back once the car is saved: the booking is real, the facts are the review's own. */
export const rideConfirmedLine = (lang: Lang, destination: string, when: string): string => ({
  en: `Done, the car is booked: pickup ${when} at the hotel entrance, to ${destination}. The fixed fare is CHF 85.`,
  it: `Fatto, l'auto è prenotata: partenza ${when} dall'ingresso, per ${destination}. Il prezzo fisso è 85 franchi.`,
  de: `Erledigt, der Wagen ist gebucht: Abholung ${when} am Hoteleingang, ${destination}. Der Festpreis ist 85 Franken.`,
  fr: `C'est fait, la voiture est réservée : départ ${when} à l'entrée, pour ${destination}. Le tarif fixe est de 85 francs.`,
} as const)[lang];
/** No destination in the guest's words: the one question the review needs. */
export const RIDE_CLARIFY: Record<Lang, string> = {
  en: "Of course. Where should the car take you?",
  it: "Certo. Dove la deve portare l'auto?",
  de: "Gerne. Wohin soll Sie der Wagen bringen?",
  fr: "Bien sûr. Où doit-on vous emmener ?",
};

/**
 * "I'd like to check in", "vorrei fare il check-in", "je voudrais m'enregistrer", "ich möchte einchecken": the guest
 * wants to start the check-in. A question about check-in ("what time is check-in?") is not this.
 */
const CHECKIN_INTENT = new RegExp([
  String.raw`\b(i'?d like to|i would like to|i want to|i wanna|i need to|can i|could i|may i|let'?s|let me|help me|i'?m here to|i am here to|want to|like to)\s+(\w+\s+){0,2}check[- ]?in\b`,
  String.raw`\bcheck (me|us) in\b`, String.raw`^\s*(check[- ]?in|start (the )?check[- ]?in)(,? please)?[.!]?\s*$`,
  // Short forms heard live: "I check in." (triaged as noise before #177's rule saw it), "checking in", "here for check-in".
  String.raw`^\s*(so,? |ok(ay)?,? |hi,? |hello,? )?(i|we) check[- ]?in\b`, String.raw`^\s*(i'?m |we'?re )?checking in\b`, String.raw`\b(here|came) (for|to) (the |a )?check[- ]?in\b`,
  String.raw`\b(vorrei|voglio|devo|posso|vorremmo|vogliamo|dobbiamo|possiamo)\s+(\w+\s+){0,2}(check[- ]?in|registrar(mi|ci))\b`, String.raw`\bfare il check[- ]?in\b`,
  String.raw`\b(je voudrais|je veux|je dois|je peux|nous voudrions|on voudrait|j'aimerais|puis-je)\s+(\w+\s+){0,2}(m'enregistrer|nous enregistrer|enregistrer|check[- ]?in)\b`, String.raw`\bm'enregistrer\b`, String.raw`\bfaire (le|mon) check[- ]?in\b`, String.raw`\b(faire|commencer) (l'|mon )?enregistrement\b`,
  // "Je viens pour le check-in", "j'arrive pour m'enregistrer": the guest is at the desk to check in.
  String.raw`\b(je viens|j'arrive|je suis (ici|là|la)) (pour|au) (le |la |mon )?(check[- ]?in|enregistrement|m'enregistrer)\b`,
  String.raw`\beinchecken\b`, String.raw`\b(ich m[öo]chte|ich will|wir m[öo]chten|kann ich)\s+(\w+\s+){0,2}(check[- ]?in|anmelden)\b`,
].join("|"), "i");
export const checkinIntent = (text: string): boolean => CHECKIN_INTENT.test(text) && !/\b(what time|when|wann|quando|a che ora|quand|à quelle heure|until|bis)\b/i.test(text);
/** The check-in's first line: fixed copy (the page drives every step from here, by rules, with no model). */
/**
 * The guest's answer to the check-in's first question (a name or a booking code, in any of the four languages) when the
 * page missed the start: it goes to the page's check-in, never to the live model (which once invented "your booking
 * code is ML-2048"). A code is "ML" or its spoken letters followed by digits; a name only right after the check-in line.
 */
const BOOKING_CODE = /\b(ml|m\.? ?l\.?|emme elle|em+e? el+e?|elle)[\s-]*(\d|zero|uno|due|tre|quattro|one|two|four|null|eins|zwei|drei|vier|deux|trois|quatre|z[eé]ro)/i;
const GIVES_NAME = /\b(my name is|i'?m|mi chiamo|sono|il mio nome [eè]|ich hei(ss|ß)e|mein name ist|je m'?appelle|mon nom est)\b/i;
const ASKED_BOOKING = /booking code|codice di prenotazione|Buchungscode|code de r[eé]servation/i;
export const bookingAnswer = (text: string, history: readonly Message[]): boolean => {
  const last = [...history].reverse().find((m) => m.role === "assistant")?.content ?? "";
  return BOOKING_CODE.test(text) || (ASKED_BOOKING.test(last) && (GIVES_NAME.test(text) || /\d{3,}/.test(text) || bareName(text) !== undefined));
};
export const CHECKIN_LINE: Record<string, string> = {
  // One short line (the live test's four sentences took 7.8 s before the guest could answer); the example code is on screen.
  en: "Of course. What's your booking code, or your name?",
  it: "Certo. Qual è il suo codice di prenotazione, o il suo nome?",
  fr: "Bien sûr. Quel est votre code de réservation, ou votre nom ?",
  de: "Gerne. Wie lautet Ihr Buchungscode oder Ihr Name?",
};

/** Zero-latency first pass over the chat bucket. `undefined` means: ask the decision model. */
export const ruleDecision = (text: string): "none" | "delegate" | undefined => {
  const t = text.trim();
  if (isRecall(t)) return "none";
  // "Italian food nearby" names a language but asks a search: the search wins over the language pin.
  if (concreteRequest(t) && !HOTEL_FACT.test(t) && !hotelBarAsk(t) && !ROOM_STAY.test(t)) return "delegate";
  if (staysLocal(t)) return "none";
  if (NEEDS_THINKING.test(t) && !META_TALK.test(t)) return "delegate";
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
  if (/\b(reservation|booking|my stay|my room|which room|what room|room number|checkout|check-out|check out|late check)\b/i.test(t)) return { kind: "stay", value: "" };
  if (/\b(ride|taxi|cab|car|chauffeur|driver|transfer|pick me up)\b/i.test(t)) {
    const dest = placeValue(t);
    return dest ? { kind: "ride", value: dest } : { kind: "clarify", value: "Where should the car take you?" };
  }
  if (/\b(directions?|walk|walking|route|navigate|take me|bring me|lead me|way to|how (do|can) i get|how to get)\b/i.test(t)) {
    const dest = placeValue(t);
    return dest ? { kind: "navigate", value: dest } : { kind: "clarify", value: "Where would you like to go?" };
  }
  if (/\b(nearby|near me|near here|near the hotel|around here|nearest|closest)\b/i.test(t)) {
    const cat = t.match(/\b(caf[ée]|coffee|restaurant|bar|pharmacy|chemist|atm|bank|supermarket|shop|hospital|bakery)\b/i)?.[1]
      ?? deaccent(t).match(/\b(cafe|coffee|restaurant|bar|pharmacy|chemist|atm|bank|supermarket|shop|hospital|bakery)\b/i)?.[1];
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

/* ------------------------------------------------------------------- the segment's signals */
/**
 * What the kiosk knows about one speech segment before any model runs: how many faces the camera saw and
 * whether one was facing and near the kiosk, how long ago BellBot stopped speaking, whether the guest spoke
 * over the reply, and how loud the segment was. All optional: a page with no camera or no meter sends none,
 * and then every segment is treated as addressed, exactly as before this triage.
 */
export type SegmentSignals = {
  /** Seconds of speech in the segment (0 for a batch caller). */
  speechMs?: number;
  /** The guest spoke while BellBot's reply was still playing. */
  duringReply?: boolean;
  /** Milliseconds since BellBot's last spoken line ended. */
  sinceBotMs?: number;
  /** Faces in the camera frame, largest first (0 with the camera off). */
  faces?: number;
  /** The largest face is frontal: the nose sits between the eyes (yaw proxy). */
  facing?: boolean;
  /** The largest face is near the kiosk: its box covers enough of the frame. */
  near?: boolean;
  /** A face in view matched an enrolled guest. */
  known?: boolean;
  /** Peak loudness of the segment, 0-1 from the page's meter. */
  loud?: number;
};

/** The signals as one short line in front of the words: cheap prior art for the decision model. */
export const segmentPreamble = (segment: SegmentSignals | undefined): string => {
  if (segment === undefined) return "";
  const parts: string[] = [];
  if (typeof segment.faces === "number") parts.push(`faces=${Math.max(0, Math.min(6, Math.round(segment.faces)))}`);
  if (segment.facing !== undefined) parts.push(`facing=${segment.facing ? "yes" : "no"}`);
  if (segment.near !== undefined) parts.push(`near=${segment.near ? "yes" : "no"}`);
  if (segment.known !== undefined) parts.push(`known=${segment.known ? "yes" : "no"}`);
  if (typeof segment.sinceBotMs === "number") parts.push(`sinceBotMs=${Math.max(0, Math.min(3_600_000, Math.round(segment.sinceBotMs)))}`);
  if (segment.duringReply !== undefined) parts.push(`duringReply=${segment.duringReply ? "yes" : "no"}`);
  if (typeof segment.loud === "number") parts.push(`loud=${Math.max(0, Math.min(1, segment.loud)).toFixed(2)}`);
  return parts.length === 0 ? "" : `[segment ${parts.join(" ")}]\n`;
};

/**
 * Two or more faces and none of them facing the kiosk: the people the microphone hears are talking to each
 * other. A rule never delegates on this prior; the decision model decides inside the window instead.
 */
export const addresseeInDoubt = (segment: SegmentSignals | undefined): boolean =>
  segment !== undefined && typeof segment.faces === "number" && segment.faces >= 2 && segment.facing !== true;

/** Saying "you" (or a greeting, or asking a question): the words are for BellBot, whatever the camera saw. */
const ADDRESSES_BELLBOT = /\b(you|your|yours|yourself|bellbot|bot|please|could you|would you|can you|do you|are you|hey|hi|hello|hallo|gr[üu]ezi|bonjour|ciao|du|dich|dir|ihnen|kannst|k[öo]nnen sie|chasch|ch[öo]nd|weisch|weisst|weißt|bitte|h[äa]lfe|hoi|sal[üu]|tu|vous|toi|pouvez|peux|puoi|pu[òo]|per favore)\b|\?/i;

/**
 * The kiosk's own side rule, decided at 0 ms with no model call: two or more faces and none turned to the
 * kiosk, and a segment that never addresses BellBot. That is two guests talking to each other.
 */
export const sidePrior = (text: string, segment: SegmentSignals | undefined): boolean =>
  addresseeInDoubt(segment) && !ADDRESSES_BELLBOT.test(text);

/** Only fillers: "and um", "sorry. so um", "mhm ok". Nothing to answer, nothing to ask again. */
const FILLER_ONLY = /^(?:(?:and|so|but|or|um+|uh+|er+|ah+|oh|hmm+|mm|okay|ok|yeah|well|sorry|right|like|hey there)[\s,.:;!?…-]*)+$/i;
/** A sentence that stops mid-way ("that's the", "and then the"): the guest is still going. */
const OPEN_ENDED = /\b(the|a|an|and|or|but|to|of|in|on|at|for|with|from|is|was|are|were|that|this|my|your|it|just|even)$/i;

/**
 * Not a message yet: a filler ("and um") or a fragment that stops mid-sentence ("that's the"). It is triaged as
 * noise, so nothing is spoken and nothing is asked again: "sorry, could you say that again?" is exactly wrong for
 * a guest who has not finished.
 */
export const noisePrior = (text: string): boolean => {
  const t = text.trim();
  if (t === "") return true;
  const bare = t.replace(/[.!?…]+$/, "").trim();
  if (FILLER_ONLY.test(bare)) return true;
  return !/\?$/.test(t) && bare.split(/\s+/).length <= 4 && OPEN_ENDED.test(bare);
};

/** The zero-latency triage: a segment the kiosk can rule out before any model call. */
export const triageEarly = (text: string, segment: SegmentSignals | undefined): "side" | "noise" | undefined =>
  noisePrior(text) ? "noise" : sidePrior(text, segment) || isRemark(text) ? "side" : undefined;

/**
 * Praise and meta commentary about BellBot itself ("this is exactly what we were thinking of", "the models are collaborating
 * and we can see the flow"): not a request, never a job follow-up, never a new job. Side talk.
 */
const REMARK = /\b(exactly what (we|i) (were|was|are|am) (thinking|looking for|expecting|hoping)|what we (were thinking|wanted|had in mind)|how it should (behave|work|be)|(is|are|looks?|was) (great|perfect|amazing|awesome|impressive|cool|nice|beautiful|brilliant)|we can see|very well|works? (well|great|nicely|fine)|collaborat\w*|the models?|the flow|well done|good job|love (it|this|that))\b/i;
export const isRemark = (text: string): boolean => {
  const t = text.trim();
  return REMARK.test(t) && !/\?\s*$/.test(t) && !concreteRequest(t) && !FOLLOW_CUE.test(t) && !SHOW_ASK.test(t);
};

/* -------------------------------------------------------------------- the page's map tool */
/** A place the page can put on its map: a job's own places (lat/lng/placeId), else a name the places lookup resolves. */
export type ShownPlace = { name: string; lat?: number; lng?: number; placeId?: string };
/** "Are you showing us the map?", "show me the route", "can I see it on the map": the guest asks to see a place. */
export const SHOW_ASK = /\b(show(ing)?|see|display(ing)?|open(ing)?|pull up|bring up)\b[^.?!]{0,30}\b(map|route|directions|way there|where it is)\b|\b(the|a|on the) map\b[^.!]{0,12}\?\s*$/i;
/** A short yes ("If you have it, yes.", "yes please", "sure", "gerne"). */
const AFFIRM = /^(?:(?:oh|well|ok(?:ay)?|if you (?:have|can|could|do)(?: it| that| one)?|that would be (?:great|nice|good|lovely))[\s,.]*)*(?:yes|yeah|yep|sure|please|ok(?:ay)?|of course|definitely|absolutely|go ahead|why not|great|ja|gerne|oui|volontiers|s[iì]|certo|volentieri)\b[^?]{0,40}$/i;
/** BellBot's own offer, ending its last line ("Would you like the exact step-by-step route?", "Let me know if you'd like me to search for vegetarian meals."). */
const OFFER = /([^.!?]*\b(would you like|do you want|shall i|should i|want me to|can i|may i|vuoi|voulez-vous|m[öo]chten sie|soll ich)\b[^.!?]*\?|[^.!?]*\b(?:let me know|tell me|just say) if you(?:'d|’d| would)? (?:like|want)\b[^.!?]*[.!?])\s*$/i;
/**
 * An internal "label: value" line the live model read out instead of speaking ("map shown: Restaurant Löwenzorn. The screen is
 * showing it on the map…"). Stripped from the start of a live reply, with the sentence it opens.
 */
const LIVE_MARKER = /^\s*["“]?(?:map|route|screen|place) shown\s*:[^\n]*?(?:[.!?](?=\s|$)|$)\s*/i;
const LIVE_MARKERS = ["map shown:", "route shown:", "screen shown:", "place shown:"];
/** The live reply without a leaked marker line; `partial` holds back a start that may still become one. */
export const stripLiveMarker = (text: string, partial = false): string | undefined => {
  const head = text.trimStart().toLowerCase().replace(/^["“]/, "");
  if (partial && head.length < 14 && LIVE_MARKERS.some((m) => m.startsWith(head))) return undefined;
  if (partial && LIVE_MARKERS.some((m) => head.startsWith(m)) && !/[.!?](\s|$)/.test(head.slice(head.indexOf(":")))) return undefined;
  // The 8B copied its own third-person openers from the history ("BellBot hears you.", "BellBot: Das WLAN ..."): dropped.
  if (partial && head.length < 22 && BOT_OPENERS.some((m) => m.startsWith(head))) return undefined;
  return text.replace(LIVE_MARKER, "").replace(BOT_OPENER, "");
};
const BOT_OPENERS = ["bellbot hears you.", "bellbot understands.", "bellbot:"];
const BOT_OPENER = /^\s*["“]?BellBot(?:\s*:|\s+(?:hears you|understands)\s*[.!,])\s*/i;

/* ----------------------------------------------------------- the planning-leak guard (live stream) */
/**
 * How a leaked planning sentence opens, in the four languages ("The user is asking…", "Sie fragen nach…",
 * "I need to provide…", "Devo fornire…", "You can use the area tools…"). A live sentence whose first words
 * run into one of these stems is never released; a fragment that is still a prefix of a stem is held back
 * until enough words have arrived to tell ("The bar…" clears as soon as no stem starts with it).
 */
const META_STEMS: readonly string[] = [
  // English
  "the user", "the guest", "the customer", "the client", "this user", "i need to", "i should", "i must", "i have to", "i will now", "i'll now",
  "you can use", "use the area", "use the tools", "the area tools", "the instructions", "my instructions", "the system", "the prompt",
  "the request", "this request", "the question", "as instructed", "we need to", "let me think", "first, i",
  // German
  "sie fragen", "der gast", "der nutzer", "die nutzerin", "der benutzer", "die frage", "ich muss", "ich soll", "ich werde jetzt",
  "die anweisungen", "laut den anweisungen", "laut anweisung", "das system", "das werkzeug", "die werkzeuge",
  // Italian
  "l'utente", "l’utente", "l'ospite", "l’ospite", "il cliente", "la cliente", "devo", "le istruzioni", "gli strumenti", "lo strumento",
  "il sistema", "puoi usare", "può usare", "la domanda", "la richiesta",
  // French
  "l'utilisateur", "l’utilisateur", "le client", "la cliente", "l'invité", "je dois", "les instructions", "les outils", "l'outil",
  "le système", "vous pouvez utiliser", "la question", "la demande",
  // A fact-sheet dump read aloud, or the plan for one ("Key facts to include: …")
  "name:", "location:", "facts:", "hotel facts", "answer:", "reply:", "response:",
  "key facts", "facts to", "main facts", "important facts", "facts about", "the facts", "fakten", "wichtige fakten", "wichtigsten fakten",
  "fatti", "informazioni", "principali informazioni", "faits", "informations", "points cl[ée]s", "les points",
];
const normFrag = (s: string): string => s.toLowerCase().replace(/[‘’]/g, "'").replace(/^[\s"“„»«'‘’]+/, "").replace(/\s+/g, " ");
/** How the start of one sentence reads: "meta" planning talk, "clean" guest-facing, or still "unclear" (a prefix of a stem). */
const fragClass = (frag: string): "meta" | "clean" | "unclear" => {
  const f = normFrag(frag);
  if (f === "") return "unclear";
  let unclear = false;
  for (const stem of META_STEMS) {
    if (f.startsWith(stem) && (f.length === stem.length || /^[\s.,!?'’]/.test(f.slice(stem.length, stem.length + 1)))) return "meta";
    if (stem.startsWith(f)) unclear = true;
  }
  return unclear ? "unclear" : "clean";
};
const SENT_END = /^[\s\S]*?[.!?](?=\s|$)/;
/**
 * German template abbreviations the model wrote instead of a word ("Möchten Sie eine Anrufnr für ein Taxi"):
 * repaired in the whole sentence before it is released, so the guest hears "Telefonnummer".
 */
const ABBREV: readonly [RegExp, string][] = [
  [/\bAnrufnr\.?\b/gi, "Telefonnummer"], [/\bTel\.?-?Nr\.?\b/g, "Telefonnummer"], [/\bRufnr\.?\b/gi, "Telefonnummer"],
  [/\bNr\.(?=\s)/g, "Nummer"], [/\bStr\.(?=\s|$)/g, "Straße"],
];
const repairAbbrev = (s: string): string => ABBREV.reduce((acc, [re, word]) => acc.replace(re, word), s);
/**
 * The live reply as the guest may hear it: marker lines stripped, and planning or instruction sentences
 * (META_LEAK, in any of the four languages) dropped whole. While the reply streams (`partial`), a sentence
 * start that can still turn into planning talk is held back — once it is clearly meta it never goes out,
 * and once it is clearly clean it streams on. Dropped text never enters the output, so the output only grows.
 */
export const cleanLiveOutput = (raw: string, partial = false): string | undefined => {
  const marked = stripLiveMarker(raw, partial);
  if (marked === undefined) return undefined;
  let out = "";
  let rest = marked;
  for (;;) {
    const m = rest.match(SENT_END);
    if (!m) break;
    const rawSentence = m[0];
    const sentence = repairAbbrev(rawSentence);
    if (fragClass(sentence) !== "meta" && !META_LEAK.test(sentence) && !LABEL_DUMP.test(sentence)) out += out === "" ? sentence.trimStart() : sentence;
    rest = rest.slice(rawSentence.length);
  }
  if (!rest.trim()) return out;
  const cls = fragClass(rest);
  const meta = cls === "meta" || META_LEAK.test(rest) || LABEL_DUMP.test(rest);
  const repaired = partial ? rest : repairAbbrev(rest);
  const piece = out === "" ? repaired.trimStart() : repaired;
  if (!partial) return meta ? out : out + piece;
  if (meta || cls === "unclear") return out;
  return out + piece;
};
const ROUTE_OFFER = /\b(route|map|directions?|way there|walk(ing)? (route|directions|path)|show you|the way|wegbeschreibung|karte|itinéraire|carte|percorso|mappa)\b/i;
const PLACE_KIND = "Restaurant|Ristorante|Trattoria|Pizzeria|Osteria|Caf[ée]|Bar|Brasserie|Bistro|Gasthaus|Gasthof|Wirtshaus|Hotel|Museum|Kunstmuseum|Galerie|Gallery|Park|Kirche|Church|Theater|Theatre|Markthalle|Bäckerei|Konditorei|Club|Pub|Zoo";
const NAME_WORD = "[A-ZÄÖÜÉÈ][\\p{L}'’&-]+";
const PLACE_NAME = new RegExp(`\\b((?:${PLACE_KIND})\\s+(?:(?:zum|zur|am|im|de|du|la|le|del|della|des|of|the)\\s+)?${NAME_WORD}(?:\\s+${NAME_WORD})?)`, "u");
const NAMED = new RegExp(`(?<=[a-zà-ÿ,;:]\\s)(${NAME_WORD}(?:\\s+(?:zum|zur|am|im|de|du|la|le|des)?\\s*${NAME_WORD})*)`, "gu");
const NOT_A_PLACE = /^(Basel|Maison du Rhin|BellBot|Rhine|Rhein|Switzerland|I|Would|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|English|German|French|Italian|CHF)$/;
/** The specific place a text is about: a kind and a name ("Restaurant Löwenzorn"), else a capitalized name mid-sentence. */
export const placeFromText = (text: string): string | undefined => {
  const kind = text.match(PLACE_NAME)?.[1];
  if (kind) return kind.trim();
  for (const m of text.matchAll(NAMED)) { const n = (m[1] as string).trim(); if (!NOT_A_PLACE.test(n) && n.length > 3) return n; }
  return undefined;
};
/** A job's places: its own list when the research tool kept one, else the name its answer is about. */
export const jobPlaces = (view: JobView | undefined): ShownPlace[] => {
  if (!view) return [];
  const own = (view as JobView & { places?: ShownPlace[] }).places;
  if (Array.isArray(own) && own.length > 0) return own.filter((p) => p && typeof p.name === "string" && p.name.trim() !== "").slice(0, 6);
  const name = view.status === "done" ? placeFromText(view.answer) : undefined;
  return name ? [{ name }] : [];
};
/** What a guest turn asks of the page's map, or of the job whose offer it accepts. */
export type MapAsk = { show: { kind: "map" | "navigate"; value: string; places: ShownPlace[] } } | { resume: JobView } | undefined;
export const mapAsk = (text: string, history: readonly Message[], views: readonly JobView[]): MapAsk => {
  const t = text.trim();
  const lastBot = [...history].reverse().find((m) => m.role === "assistant")?.content.trim() ?? "";
  const done = [...views].reverse().filter((v) => v.status === "done");
  // The place in play: one the guest names, else the newest answered job's, else BellBot's last line's.
  const placesInPlay = (): ShownPlace[] => {
    const named = placeFromText(t) ?? placeFromText(lastBot);
    const all = done.flatMap((v) => jobPlaces(v));
    if (named) {
      const n = named.toLowerCase();
      const own = all.find((p) => p.name.toLowerCase().includes(n) || n.includes(p.name.toLowerCase()));
      return [own ?? { name: named }];
    }
    for (const v of done) { const ps = jobPlaces(v); if (ps.length > 0) return ps; }
    return [];
  };
  const offer = lastBot.match(OFFER)?.[1];
  if (offer && t.split(/\s+/).length <= 8 && AFFIRM.test(t)) {
    if (ROUTE_OFFER.test(offer)) {
      const places = placesInPlay();
      if (places.length > 0) return { show: { kind: "navigate", value: (places[0] as ShownPlace).name, places: places.slice(0, 1) } };
    }
    const job = done.find((v) => norm(lastBot).includes(norm(v.answer).slice(-60))) ?? done[0];
    if (job) return { resume: job };
    return undefined;
  }
  if (SHOW_ASK.test(t)) {
    const places = placesInPlay();
    if (places.length > 0) {
      const route = /\b(route|directions|way there|walk)\b/i.test(t) || places.length === 1;
      return { show: { kind: route ? "navigate" : "map", value: (places[0] as ShownPlace).name, places } };
    }
  }
  return undefined;
};
/** The decision JSON, also when the 8B padded it with newlines until max_tokens cut it: the fields written so far are closed and read. */
const parseDecisionJson = (raw: string): unknown => {
  try { return JSON.parse(raw); } catch {
    const cut = raw.replace(/\s+$/, "").replace(/,\s*"[^"]*"?\s*:?\s*"?[^",}]*$/, "").replace(/,\s*$/, "");
    return JSON.parse(cut.endsWith("}") ? cut : cut + "}");
  }
};
/** Tier 2's one call: `{decision, value}` under a JSON schema, temperature 0, a handful of tokens. */
export const modelDecision = async (ep: Endpoint, text: string, segment?: SegmentSignals, signal?: AbortSignal, jobs: readonly JobView[] = [], state = ""): Promise<{ decision: Decision; value: string; job?: string; screen?: "same" | "other"; lang?: string }> => {
  const response = await fetch(`${ep.baseUrl}/chat/completions`, {
    method: "POST",
    headers: headers(ep),
    body: JSON.stringify({
      model: ep.model,
      messages: [{ role: "system", content: DECISION_SYSTEM + decisionJobs(jobs) + state }, { role: "user", content: segmentPreamble(segment) + text }],
      // Room for the 8B's padded JSON: at 48 tokens, with screen and lang, it was cut mid-object ("Expected ',' or '}'").
      max_tokens: 128,
      temperature: 0,
      response_format: { type: "json_schema", json_schema: { name: "decision", strict: true, schema: DECISION_SCHEMA } },
    }),
    signal,
  });
  if (!response.ok) throw new Error(`decision endpoint answered ${response.status}`);
  const body = await response.json() as { choices?: { message?: { content?: string } }[] };
  const parsed = parseDecisionJson(body.choices?.[0]?.message?.content ?? "{}") as { decision?: unknown; value?: unknown; job?: unknown; key?: unknown; screen?: unknown; lang?: unknown };
  const screen: { screen?: "same" | "other" } = parsed.screen === "same" || parsed.screen === "other" ? { screen: parsed.screen } : {};
  if (!DECISIONS.includes(parsed.decision as Decision)) throw new Error("decision outside the schema");
  let decision = parsed.decision as Decision;
  const lang = typeof parsed.lang === "string" && (LANGS as readonly string[]).includes(parsed.lang) ? { lang: parsed.lang } : {};
  // A job route names a job the guest really has; anything else is a plain live answer.
  const target = jobs[Number(String(parsed.job ?? "").trim()) - 1] ?? (jobs.length === 1 ? jobs[0] : undefined);
  if ((decision === "followup" || decision === "status") && target === undefined) decision = "none";
  if (decision === "key") {
    const v = typeof parsed.key === "string" && parsed.key ? parsed.key : typeof parsed.value === "string" ? parsed.value.trim().toLowerCase() : "";
    return { decision, value: (KEY_VALUES as readonly string[]).includes(v) ? v : "get", ...screen, ...lang };
  }
  return {
    decision, value: typeof parsed.value === "string" ? parsed.value.trim().slice(0, 60) : "",
    ...((decision === "followup" || decision === "status") && target ? { job: target.id } : {}), ...screen, ...lang,
  };
};

/**
 * Tier 1's line when the turn is delegated: one sentence that names what was asked, then "let me look
 * into that". Its own short prompt with two worked turns, so the 8B neither recites hotel facts nor
 * copies one fixed example.
 */
export const ACK_SYSTEM = "You are BellBot, a hotel concierge robot, speaking aloud to a guest. You are about to look into their " +
  "request yourself. Reply with ONE short, warm, natural sentence in the first person that says what you are going to check, " +
  "in the guest's own terms, the way a good receptionist would (\"Let me check the trams to the airport for you.\"). Vary the " +
  "wording. Never answer the question, never state a fact, a time, a price or a place, and never mention models, colleagues " +
  "or a system.";
const ACK_SHOTS: Record<string, readonly [string, string][]> = {
  en: [["Where could we eat something late tonight?", "Let me find you somewhere to eat late tonight."], ["How old is the town hall and who built it?", "Good question, let me look into the town hall's history for you."], ["How do I get to the airport early tomorrow?", "Let me check the best way to the airport for you."]],
  it: [["Dove possiamo mangiare qualcosa stasera?", "Cerco subito dove potete mangiare stasera."], ["Quanto è vecchio il municipio?", "Bella domanda, controllo la storia del municipio."], ["Come arrivo all'aeroporto domattina?", "Controllo il modo migliore per arrivare all'aeroporto."]],
  fr: [["Où pouvons-nous manger ce soir ?", "Je cherche où vous pouvez manger ce soir."], ["De quand date l'hôtel de ville ?", "Bonne question, je regarde l'histoire de l'hôtel de ville."], ["Comment aller à l'aéroport demain tôt ?", "Je vérifie le meilleur moyen d'aller à l'aéroport."]],
  de: [["Wo können wir heute Abend noch essen?", "Ich suche Ihnen gleich etwas zum Essen für heute Abend."], ["Wie alt ist das Rathaus?", "Gute Frage, ich sehe mir die Geschichte des Rathauses an."], ["Wie komme ich morgen früh zum Flughafen?", "Ich prüfe den besten Weg zum Flughafen."]],
};
const ackMessages = (input: TurnInput): Message[] => [
  { role: "system", content: ACK_SYSTEM + inLanguage(sessionLang(input.lang)) },
  ...(ACK_SHOTS[sessionLang(input.lang)] ?? []).flatMap(([q, a]) => [{ role: "user" as const, content: q }, { role: "assistant" as const, content: a }]),
  { role: "user", content: input.text },
];
/** The delegation ack, whole and guarded: in the session language, no digits, no offer, no invented place; else a fixed line. */
export const ackLine = async (eps: TierEndpoints, input: TurnInput, extra = ""): Promise<string> => {
  const messages = ackMessages(input);
  if (extra) (messages[0] as Message).content += extra;
  let text = "";
  try { for await (const delta of streamChat(eps.live, messages, { maxTokens: 40, temperature: 0.4, signal: input.signal })) text += delta; } catch { text = ""; }
  const sentence = (text.replace(/\s+/g, " ").trim().replace(/^["“]|["”]$/g, "").match(/^[^.!?]*[.!?]?/)?.[0] ?? "").trim();
  const ok = sentence.length > 3 && inLang(sentence, input.lang) && !/\d/.test(sentence) && !OFFER_TO_CHECK.test(sentence) && !/\?$/.test(sentence) &&
    guardFacts(sentence, [input.text], input.text).dropped.length === 0 &&
    !(/\b(river|fiume|Rhein|Rhin|Reno)\b/i.test(sentence) && !/\b(river|fiume|Rhein|Rhin|Reno)\b/i.test(input.text));
  return ok ? sentence : line(ACK_LINE, input.lang);
};

/**
 * The waiting line while a job runs: the live model phrases the job's real current step (code-written,
 * agent/jobs.ts) as one short first-person sentence in the guest's language. It may name only what the step
 * names; a line the fact guard rejects falls back to the step itself.
 */
export const PROGRESS_SYSTEM = "You are BellBot, a hotel concierge robot, speaking aloud while you look into the guest's request. " +
  "Say in ONE short sentence (at most fourteen words) that starts with \"I'm\" or \"I've\" what you have done and what you are doing " +
  "right now, taken only from the steps below (\"I've gone through the city guide and I'm now checking the map near the hotel.\"). " +
  "Do not answer the request, do not name a place, and add no fact, time or price. " +
  "Never mention models, colleagues or a system.";
export const phraseProgress = async (
  eps: TierEndpoints, question: string, step: string, done: readonly string[], lang: string | undefined, signal: AbortSignal,
): Promise<string> => {
  let text = "";
  const ctrl = new AbortController();
  const stop = (): void => ctrl.abort();
  signal.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(stop, 1500);
  try {
    for await (const delta of streamChat(eps.live, [
      { role: "system", content: PROGRESS_SYSTEM + inLanguage(sessionLang(lang)) },
      { role: "user", content: `The guest's request: ${question.slice(-300)}\nSteps already done: ${done.join("; ") || "none"}\nWhat you are doing right now: ${step}` },
    ], { maxTokens: 40, temperature: 0.5, signal: ctrl.signal })) text += delta;
  } catch {
    text = "";
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
  text = text.replace(/\s+/g, " ").trim().replace(/^["“]|["”]$/g, "");
  const sentence = text.match(/^[^.!?]*[.!?…]?/)?.[0]?.trim() ?? "";
  if (!sentence || THIRD_PERSON.test(sentence) || !inLang(sentence, lang) || guardFacts(sentence, [step, ...done, question], question).dropped.length > 0) {
    return line(PROGRESS_LINE, lang);
  }
  return sentence;
};


/* ------------------------------------------------------------------------------- one turn */
export type TierEndpoints = {
  live: Endpoint;
  decision: Endpoint;
  /** Tier 3, durable (agent/jobs.ts). Without it a delegation is spoken as the fixed fallback. */
  jobs?: Jobs;
  /** Saves a confirmed hotel car (the durable store's propose+confirm); the guest's reference rides along when known. */
  bookRide?: (offer: RideOffer, reference: string | undefined) => Promise<{ ok: boolean; detail?: string }>;
  /** After this long without an answer the guest hears where the job is (default 8 s). */
  partialAfterMs?: number;
  /** How long Tier 1's words wait for the decision model when no rule decided (default DECISION_WINDOW_MS). */
  decisionWindowMs?: number;
};

export type TurnInput = {
  text: string;
  history?: readonly Message[];
  lang?: string;
  /** The session language before this turn, when the page's speech recognition proposes a switch to `lang`: the decision model confirms it. */
  langFrom?: string;
  /** False when the page's language ID was unsure of the proposed language: with no verdict from the decision model the session stays. */
  langSure?: boolean;
  /** What the other speech decoder wrote for this turn, when it differs from `text`: a second hypothesis for the decision model. */
  heardAlt?: string;
  /** The newest words, when the server joined this segment to the guest's previous one (`text` is the joined whole). */
  said?: string;
  /** The booking this guest is on, for the job's read-only booking tool. */
  reference?: string;
  /** What the page knows of the guest's booking; missing details are generated from the reference. */
  booking?: BookingInput;
  /** The room key as the page knows it: none printed yet, printing at reception, or ready there. */
  keyState?: "none" | "printing" | "ready";
  /** Answers Tier 3 already gave this guest: handed to Tier 1 as known facts. */
  known?: readonly string[];
  /** The job still pending for this guest, if any: its state is read and handed to Tier 1. */
  job?: string;
  /** The hotel car BellBot just reviewed for this guest and is waiting for a yes on (server-kept, per conversation). */
  ride?: RideOffer;
  /** The walk inside the hotel the page just offered, waiting for the guest's yes or no. */
  indoor?: IndoorOffer;
  /** What the page's screen shows now (states.ts): kept, replaced, held or closed on this turn's decision. */
  screen?: ScreenState;
  /** Every job the page still holds for this guest (running or recently answered), newest last: routing targets. */
  jobs?: readonly string[];
  /** The guest spoke while BellBot's reply was still playing (ducked, not stopped). */
  duringReply?: boolean;
  /** The kiosk's cheap signals for this speech segment (face count, facing, proximity, timing, loudness). */
  segment?: SegmentSignals;
  /** BellBot's previous reply was cut off by this turn: what was actually heard, and what was not. */
  interrupted?: { spoken: string; unsaid: string };
  /**
   * The page's speech queue speaks a finished job itself (POST /api/dev/deliver when the floor is free), so
   * the turn stream only reports job-done and paced, phrased progress lines; it does not deliver.
   */
  pageDelivers?: boolean;
  signal: AbortSignal;
};

/** What the page receives, one NDJSON line each. */
export type TurnEvent =
  | { t: "d"; text: string }
  | { t: "backchannel" }
  | { t: "lang"; lang: Lang; from: Lang; heard: Lang; by: "model" | "fallback"; ms: number }
  /** Said to someone else, or not speech: no reply, no job, no line in the chat. */
  | { t: "ignored"; reason: "side" | "noise"; ms: number }
  | { t: "decision"; decision: Decision; value: string; by: Decided["by"]; ms: number; beforeFirstToken: boolean }
  /** The guest asked to check in: the page moves into its check-in steps (rules and page state only). */
  | { t: "checkin"; lang: string; by: Decided["by"]; ms: number; text?: string }
  | { t: "key"; value: string; by: Decided["by"]; ms: number }
  | { t: "indoor"; action: "go" | "stay"; place: string; by: Decided["by"]; ms: number }
  /** The screen state machine's transition for this turn (states.ts): the page closes the state on "close". */
  | { t: "state"; from: StateKind; value: string; action: "keep" | "replace" | "hold" | "close"; by: Decided["by"]; ms: number }
  | { t: "live-done"; ms: number }
  // Which models this turn runs, so the page can name them: the decision, the live reply, the big job.
  | { t: "models"; decision: string; live: string; big: string }
  | { t: "job"; id: string; action: "started" | "steered" | "resumed" | "cancelled" | "read"; status: JobStatus; ms: number; readMs?: number }
  /** The hotel car: reviewed for the guest (a yes is expected), or confirmed and saved, or the save failed. */
  | { t: "ride"; action: "review" | "confirmed" | "failed"; destination: string; pickup: string; fareCHF: number; ms: number }
  /** Where this segment went: a live answer, a new job, or an existing job (follow-up, status, cancel), by rule or model. */
  | { t: "route"; target: "live" | "new" | "followup" | "status" | "cancel" | "side" | "noise" | "checkin" | "key"; job?: string; action?: string; by: string; ms: number }
  | { t: "progress"; id: string; text: string; ms: number; say?: string }
  | { t: "hold"; id: string; text: string; ms: number }
  /** Debug only, for the flow view: one event of a job's live transcript. Not traced, not durable. */
  | { t: "dbg"; id: string; e: JobDebug }
  | { t: "r"; id: string; text: string }
  | { t: "job-done"; id: string; status: JobStatus; ms: number; answer: string; places?: ShownPlace[] }
  /** The page's map tool: show these places (a job's own, or names the page's places lookup resolves). */
  | { t: "show"; kind: "map" | "navigate" | "nearby"; value: string; places: ShownPlace[]; by: string; ms: number };

export type TurnTimings = {
  decision?: Decided;
  /** How long the turn waited for the decision model before Tier 1 (a language switch or a rule resume to confirm). */
  preDecisionMs?: number;
  /** The segment was triaged as not addressed (or not speech): nothing was said and no job was started. */
  ignored?: "side" | "noise";
  decisionBeforeFirstToken?: boolean;
  firstTokenMs?: number;
  firstClauseMs?: number;
  liveDoneMs?: number;
  /** When Tier 1's words were released after waiting for the decision (no rule decided). */
  decisionWindowMs?: number;
  jobReadMs?: number;
  jobAdmitMs?: number;
  jobDoneMs?: number;
  jobStatus?: JobStatus;
  deliverFirstTokenMs?: number;
  deliverDoneMs?: number;
};

const CLAUSE_END = /[,.!?;:](\s|$)/;
/**
 * "mhm", "yeah", "ok" while BellBot is talking: the guest is listening, not taking the turn. Such a
 * line heard during a reply makes no new turn: no answer, no decision call, no job steer.
 */
export const BACKCHANNEL = /^\s*(m+h?m+|h+m+|uh[- ]?huh|mhm|yeah|yes|yep|yup|ja|oui|si|ok(ay)?|right|sure|i see|cool|great|nice|alright|all right|got it|aha|ah|oh|wow|really|good)[\s.!?,]*$/i;
/**
 * Pure filler ("Mm-hmm.", "Mhm", "Hm.", "Uh-huh") is never a turn of its own, whether or not BellBot is
 * still talking: it says the guest is listening, and answered it becomes the previous reply said again
 * (#138). The bare acknowledgements in BACKCHANNEL are a backchannel only while a reply is playing.
 */
export const FILLER = /^\s*(m+|mhm+|mm+[- ]hmm+|h+h*m*|uh[- ]?huh|ah+|aha)[\s.!?,…]*$/i;
export const isBackchannel = (text: string, duringReply: boolean): boolean =>
  FILLER.test(text) || (duringReply && BACKCHANNEL.test(text));

/** "never mind": the pending job is cancelled. */
export const CANCEL_JOB = /\b(never ?mind|forget (it|that|about it)|cancel (that|it|the search)|don'?t bother|stop (looking|searching)|no need)\b/i;
/** "any update?": the live model reads the job and says where it is. */
export const ASK_UPDATE = /\b(any (update|news|luck)|how long|still (working|looking|there|thinking)|what did you find|are you done|is it ready|found anything|how('s| is) it going with)\b/i;

/** "how's it going?" and friends: a status question only while a job of this guest is running. */
export const ASK_STATUS = /^(?:so,?\s*|and,?\s*|hey,?\s*)?(?:how('s| is) it going|how are you getting on|how far are you|any (progress|news)|news\??|what have you (found|got)( so far)?|what do you have so far|status)\b/i;
/** A correction, an addition or a continuation of an earlier request: it goes into that job's conversation. */
export const FOLLOW_UP = /^(?:oh,?\s*)?(?:and |also |actually|wait|instead|make it|change (it|that)|but |what about|how about|and what about|plus |no,? (make|i meant|rather)|rather )|\b(make it|instead|actually|rather than|vegetarian|vegan|gluten|for (two|three|four|five|\d+)( people| of us)?|tomorrow|after that|then what|cheaper|closer|nearer|with (kids|children|a baby|my (wife|husband|family|partner))|take that into account|one more thing)\b/i;
/** A real correction or addition: words that change the request, not a bare "and"/"but"/"also" opening a remark. */
export const FOLLOW_CUE = /^(?:oh,?\s*)?(?:actually|wait|instead|make it|change (it|that)|what about|how about|and what about|no,? (make|i meant|rather)|rather )|\b(make it|instead|rather than|vegetarian|vegan|gluten|for (two|three|four|five|\d+)( people| of us)?|tomorrow|after that|then what|cheaper|closer|nearer|with (kids|children|a baby|my (wife|husband|family|partner))|take that into account|one more thing)\b/i;
/**
 * A follow-up needs a request: a correction cue, or a question, or the words of the job's own topic. "And yeah, this is
 * exactly what we were thinking of" opens like one ("and ...") and is a remark, never a steer or a resume.
 */
export const followsJob = (text: string, job: JobView): boolean => {
  const t = text.trim();
  if (isRemark(t) || META_TALK.test(t)) return false;
  return FOLLOW_CUE.test(t) || (FOLLOW_UP.test(t) && (/\?\s*$/.test(t) || refersBack(t, job.question + " " + job.steers.join(" ") + " " + job.answer)));
};
/** How a segment reaches an existing job: a status question, a follow-up (steer or resume), or "never mind". */
export type JobRoute = { kind: "status" | "followup" | "cancel"; job: JobView; by: "rules" | "model" };

const contentWords = (s: string): Set<string> => new Set(s.toLowerCase().match(/[a-zà-ÿ]{4,}/g) ?? []);
/** The job a segment is about: the one sharing the most content words with it, else the newest (page order). */
export const targetJob = (text: string, views: readonly JobView[]): JobView | undefined => {
  const said = contentWords(text);
  let best: JobView | undefined, score = -1;
  views.forEach((v) => {
    const s = [...contentWords(v.question + " " + v.steers.join(" "))].filter((w) => said.has(w)).length;
    if (s >= score) { best = v; score = s; }
  });
  return best;
};
/** Zero-latency routing of a segment to one of the guest's jobs (the decision model covers the rest). */
export const routeJob = (text: string, views: readonly JobView[], now = Date.now()): JobRoute | undefined => {
  if (views.length === 0) return undefined;
  const running = views.filter((v) => v.status === "running");
  if (running.length > 0 && CANCEL_JOB.test(text)) return { kind: "cancel", job: targetJob(text, running) as JobView, by: "rules" };
  if (ASK_UPDATE.test(text) || (running.length > 0 && ASK_STATUS.test(text.trim()))) {
    return { kind: "status", job: targetJob(text, running.length > 0 ? running : views) as JobView, by: "rules" };
  }
  if (FOLLOW_UP.test(text) && !isRemark(text)) {
    if (running.length > 0) {
      const target = targetJob(text, running) as JobView;
      return followsJob(text, target) ? { kind: "followup", job: target, by: "rules" } : undefined;
    }
    // A finished job is resumed only on a fresh follow-up that is about it (or opens like one, within 10 min).
    const recent = views.filter((v) => v.status === "done" && now - (v.doneAt || 0) < 10 * 60_000);
    const job = targetJob(text, recent);
    // Within three minutes any follow-up cue continues the newest answered job ("actually, make it vegetarian").
    if (job && followsJob(text, job) && (refersBack(text, job.question + " " + job.answer) || now - (job.doneAt || 0) < 3 * 60_000 ||
      /^(?:and |also |what about|how about|and what about|then what|after that)/i.test(text.trim()))) {
      return { kind: "followup", job, by: "rules" };
    }
  }
  return undefined;
};

/** What the guest hears when a correction went into the running job. */
export const STEER_ACK: Record<string, string> = {
  en: "Got it, I'll take that into account.", de: "Verstanden, das berücksichtige ich.", fr: "Compris, j'en tiens compte.", it: "Capito, ne tengo conto.",
};

/**
 * "How's it going?" while a job runs: the live model tells the job's REAL intermediate state (the steps done, the
 * places a step found, what it is doing now, what the guest added), guarded so it names nothing the steps do not.
 */
export const STATUS_SYSTEM = "You are BellBot, a hotel concierge robot, speaking aloud. The guest asks how your research on their " +
  "request is going. Below is exactly where you are. In at most two short first-person sentences, tell them what you have done so " +
  "far and what you are doing right now, using only these steps (you may name the places a step names), and that you will tell " +
  "them as soon as it is ready. Do not answer the request itself, add no fact, time or price, and never mention models, colleagues or a system.";
export const statusFacts = (job: JobView, now = Date.now()): string => {
  const steps = job.progress.map((p) => p.text);
  return `The guest's request: ${job.question.slice(-300)}\n` +
    (job.steers.length ? `What the guest added since: ${job.steers.join("; ")}\n` : "") +
    `Steps done: ${steps.slice(0, -1).join("; ") || "none yet"}\nWhat you are doing right now: ${steps[steps.length - 1] ?? "thinking it through"}\n` +
    `Working on it for ${Math.max(1, Math.round((now - job.startedAt) / 1000))} seconds.`;
};
export const phraseStatus = async (
  eps: TierEndpoints, job: JobView, lang: string | undefined, signal: AbortSignal, out: (sentence: string) => void,
): Promise<string> => {
  let said = "", pending = "";
  const evidence = [job.question, ...job.steers, ...job.progress.map((p) => p.text)];
  const flush = (all: boolean): void => {
    for (;;) {
      const m = pending.match(/^([\s\S]*?[.!?])(\s+)([\s\S]*)$/);
      const sentence = m ? m[1] as string : all ? pending : "";
      if (!sentence.trim()) { if (all) pending = ""; return; }
      pending = m ? m[3] as string : "";
      if (!THIRD_PERSON.test(sentence) && inLang(sentence, lang) && guardFacts(sentence, evidence, job.question).dropped.length === 0) {
        const piece = (said ? " " : "") + sentence.trim();
        said += piece;
        out(piece);
      }
      if (!m) return;
    }
  };
  try {
    for await (const delta of streamChat(eps.live, [
      { role: "system", content: STATUS_SYSTEM + inLanguage(lang) }, { role: "user", content: statusFacts(job) },
    ], { maxTokens: 70, temperature: 0.3, signal })) { pending += delta; flush(false); }
    flush(true);
  } catch { pending = ""; }
  if (!said && !signal.aborted) { said = holdLine(job.progress[job.progress.length - 1]?.text, lang) + " " + line(COMING_LINE, lang); out(said); }
  return said;
};

/**
 * Fixed hold lines while a job runs. The progress texts are code-written English for the debug panel
 * (agent/jobs.ts STATUS_FOR): only an English session may hear one; every other language gets its fixed line.
 */
export const holdLine = (progress: string | undefined, lang?: string): string =>
  sessionLang(lang) === "en"
    ? progress ? `Still working on it. ${progress.replace(/[.]$/, "")}.` : "Still working on it, one moment."
    : line(STILL_LINE, lang);

const jobLine = (job: JobView): string => {
  const latest = job.progress[job.progress.length - 1]?.text;
  switch (job.status) {
    case "running": return `you are still looking into "${job.question.slice(-200)}" (so far: ${job.progress.map((p) => p.text).join("; ") || "just started"}${latest ? `; now: ${latest}` : ""}). ` +
      "If the guest now asks something else, answer that normally and do not mention the research; if they ask about that request, " +
      "say you are on it and will tell them in a moment. You will tell them the result yourself as soon as you have it";
    case "done": return `finished; its answer was already spoken to the guest: ${job.answer}`;
    case "cancelled": return "stopped, at the guest's request";
    default: return "could not finish; say reception can help";
  }
};

/**
 * Whether this turn refers back to an answer already given (a follow-up: "and the tram?"), by sharing a
 * content word with it. A finished answer used to be handed to Tier 1 as a known fact on every turn that
 * still carried the job, so on a turn with its own words ("Mm-hmm.", a question in another language) the
 * 8B restated that answer word for word: the guest heard the same sentence twice (#138).
 */
const refersBack = (text: string, answer: string): boolean => {
  const content = (s: string): Set<string> => new Set(s.toLowerCase().match(/[a-zà-ÿ]{4,}/g) ?? []);
  const said = content(text);
  return [...content(answer)].some((word) => said.has(word));
};

/**
 * A place so far from Dreispitz that the walk is surely over 20 minutes: 1.6 km in a straight line is 20 minutes at a brisk
 * 80 m a minute, and streets are longer. The page then leads with the tram (or a car); the live reply says the same.
 */
/** Hotel services the facts sheet does not list, in the four languages: the answer is "I'll check with reception", never a yes or no. */
const UNKNOWN_AMENITY = /\b(pool|swimming|piscin[ae]|schwimmbad|hallenbad|spa|sauna|wellness|massag\w*|parking|parkplatz|garage|parcheggio|laundry|w[äa]scherei|lavanderia|blanchisserie|room service|zimmerservice|servizio in camera|service en chambre|minibar|pets?|dogs?|hunde?|cani|chiens?|shuttle|navetta|navette|safe|tresor|cassaforte|coffre)\b/i;
const HOW_TO_SAY = /\b(how (do you|do i|to) say|what is .{1,30} called|wie sagt man|wie hei(ss|ß)t|come si dice|comment (dit-on|on dit|se dit))\b/i;
const LANG_NAMED = /\b(in (english|german|french|italian|inglese|tedesco|francese|italiano|englisch|deutsch|franz[öo]sisch|italienisch|anglais|allemand|fran[çc]ais|italien)|auf (englisch|deutsch|franz[öo]sisch|italienisch)|en (anglais|allemand|fran[çc]ais|italien))\b/i;
const unknownAmenity = (text: string): boolean => UNKNOWN_AMENITY.test(text);
export const LONG_WALK_METERS = 1600;
export const longWalk = (places: readonly ShownPlace[] = []): boolean =>
  places.some((p) => typeof p.lat === "number" && typeof p.lng === "number" && metersBetween(HOTEL.location, { lat: p.lat, lng: p.lng }) > LONG_WALK_METERS);

const liveSystem = (input: TurnInput, delegated: boolean, job: JobView | undefined, cancelled: boolean, askedUpdate: boolean, shownPlace?: { value: string; places: ShownPlace[] }, extra = ""): string => {
  let system = LIVE_SYSTEM;
  const shown = shownPlace?.value;
  // Phrased as an instruction with the sentence to say, never as a "label: value" line the model can read out (#165 leaked
  // "map shown: Restaurant Löwenzorn. The screen is showing it…" word for word); stripLiveMarker removes any that slips through.
  if (shown && longWalk(shownPlace?.places)) system += `\nRight now the guest's screen is showing ${shown} on the map with the route from the hotel. It is more than a twenty-minute walk from here. Reply with one or two short natural sentences such as "Here is ${shown} on the screen. It is more than twenty minutes on foot, so the tram is easier, or I can call you a car." Do not describe these instructions, and name no tram line, time or contact of your own.`;
  else if (shown) system += `\nRight now the guest's screen is showing ${shown} on the map, with the walking route from the hotel. Reply with one short natural sentence such as "Here is ${shown} on the screen, with the walking route." Do not describe these instructions, and add no directions, times or contacts of your own.`;
  // The current screen state and what can be reached from it (states.ts): never denied, never invented.
  system += statePrompt(screenOf(input), stageOf(input));
  // A fresh remark gets a fresh reply: a finished answer in the prompt is not something to say again.
  system += "\nAnswer only what the guest just said. Never repeat one of your own earlier replies word for word: " +
    "if they did not ask about it again, say something new or ask what they need.";
  system += "\n" + bookingPrompt(input.booking ?? (input.reference ? { reference: input.reference } : undefined));
  // Only the answers this turn actually refers back to: an unrelated reply is not a known fact about it.
  const known = (input.known ?? []).slice(-3).map((k) => k.trim().slice(0, 600)).filter((k) => k !== "" && refersBack(input.text, k));
  if (known.length > 0) system += "\nAnswers you already gave this guest, which they are asking about again (known facts, state them as such):\n- " + known.join("\n- ");
  if (input.interrupted && input.interrupted.spoken.trim()) {
    system += `\nThe guest just interrupted you. Of your last reply they heard only: "${input.interrupted.spoken.trim().slice(-400)}". ` +
      (input.interrupted.unsaid.trim() ? `The rest ("${input.interrupted.unsaid.trim().slice(0, 300)}") was never said. ` : "") +
      "Answer what they just said first. Do not repeat the part they did not hear unless they ask for it.";
  }
  if (cancelled) system += "\nThe guest asked you to stop looking into their earlier question; you have stopped. Acknowledge it in a few words.";
  else if (job !== undefined && askedUpdate) {
    system += job.status === "done"
      ? `\nThe guest asks for an update. You have the answer now. Tell them this answer, keeping its facts and adding none: ${job.answer}`
      : job.status === "running"
        ? `\nThe guest asks for an update. You are still working on it${job.progress.length ? ` (${job.progress[job.progress.length - 1]?.text.toLowerCase()})` : ""}. Say so in one sentence and that the answer is coming.`
        : "\nThe guest asks for an update. You could not finish it; say reception can help.";
  } else if (job !== undefined && job.status === "done") {
    // The answer is restated only when the guest asks about it again (#138): it was spoken once.
    system += refersBack(input.text, job.answer)
      ? `\nYou already answered this guest earlier question; the answer was: ${job.answer}. They are asking about it again, so you may restate it.`
      : `\nYou already answered this guest earlier question "${job.question.slice(-200)}" and it was spoken to them. Do not repeat it: answer only what they just said.`;
  } else if (job !== undefined) system += `\nYour earlier work for this guest: ${jobLine(job)}.`;
  if (delegated) system += LIVE_DELEGATED;
  if (HOW_TO_SAY.test(input.text) && !LANG_NAMED.test(input.text)) system += "\nThe guest asks how a word is said and names no language: give the word in the other languages you speak " +
    "(English, German, French, Italian), one short sentence, never the same word back as the answer.";
  if (unknownAmenity(input.text)) system += "\nThe guest asks about a hotel service the facts above do not mention: you do not know whether the hotel has it, " +
    "neither yes nor no. Say in one short sentence that you will check with reception, in the guest's language.";
  return system + extra + inLanguage(input.lang);
};

/* ---------------------------------------------------------- the retelling's fact guard */
/** lowercase, diacritics stripped, non-letters collapsed to single spaces: the form names and number words compare in. */
const foldNorm = (s: string): string => deaccent(s.toLowerCase()).replace(/[^\p{L}\d]+/gu, " ").replace(/\s+/g, " ").trim();
/** Number words 1-19 per language (index = the number). */
const UNITS: Record<string, readonly string[]> = {
  en: ["", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"],
  it: ["", "uno", "due", "tre", "quattro", "cinque", "sei", "sette", "otto", "nove", "dieci", "undici", "dodici", "tredici", "quattordici", "quindici", "sedici", "diciassette", "diciotto", "diciannove"],
  fr: ["", "un", "deux", "trois", "quatre", "cinq", "six", "sept", "huit", "neuf", "dix", "onze", "douze", "treize", "quatorze", "quinze", "seize", "dix sept", "dix huit", "dix neuf"],
  de: ["", "eins", "zwei", "drei", "vier", "fünf", "sechs", "sieben", "acht", "neun", "zehn", "elf", "zwölf", "dreizehn", "vierzehn", "fünfzehn", "sechzehn", "siebzehn", "achtzehn", "neunzehn"],
};
const TENS: Record<string, readonly string[]> = {
  en: ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"],
  it: ["", "", "venti", "trenta", "quaranta", "cinquanta", "sessanta", "settanta", "ottanta", "novanta"],
  fr: ["", "", "vingt", "trente", "quarante", "cinquante", "soixante", "soixante", "quatre vingt", "quatre vingt"],
  de: ["", "", "zwanzig", "dreißig", "vierzig", "fünfzig", "sechzig", "siebzig", "achtzig", "neunzig"],
};
/** Every written form a small integer can take in one language, normalized (hyphens and accents already folded). */
export const numForms = (n: number, lang: string): string[] => {
  const units = UNITS[lang] ?? UNITS.en as readonly string[];
  const tens = TENS[lang] ?? TENS.en as readonly string[];
  if (n < 1 || n > 99) return [];
  if (n < 20) return [foldNorm(units[n] as string)];
  const ten = Math.floor(n / 10), unit = n % 10;
  const out: string[] = [];
  if (lang === "de") {
    // One word, unit first: sechsundzwanzig; "eins" shortens to "ein".
    const u = unit === 1 ? "ein" : (units[unit] ?? "");
    out.push(foldNorm(unit === 0 ? (tens[ten] as string) : `${u}und${tens[ten]}`));
  } else if (lang === "fr") {
    if (n < 70) {
      if (unit === 0) out.push(foldNorm(tens[ten] as string));
      else if (unit === 1) out.push(foldNorm(`${tens[ten]} et un`));
      else out.push(foldNorm(`${tens[ten]} ${units[unit]}`));
    } else if (n < 80) {
      // soixante-dix … soixante-dix-neuf: 60 + the teens.
      const rest = n - 60;
      out.push(foldNorm(rest === 11 ? "soixante et onze" : `soixante ${units[rest]}`));
    } else {
      // quatre-vingt(s) … quatre-vingt-dix-neuf: 80 + the teens past 90.
      if (n === 80) out.push(foldNorm("quatre vingts"), foldNorm("quatre vingt"));
      else if (n < 90) out.push(foldNorm(`quatre vingt ${units[unit]}`));
      else { const rest = n - 80; out.push(foldNorm(rest === 11 ? "quatre vingt onze" : `quatre vingt ${units[rest]}`)); }
    }
  } else if (lang === "it") {
    if (unit === 0) out.push(foldNorm(tens[ten] as string));
    else {
      // Elision before uno/otto (ventuno, trentotto), else plain concatenation (ventidue); a spaced form never hurts.
      const t = unit === 1 || unit === 8 ? (tens[ten] as string).replace(/[aeiou]$/, "") : tens[ten];
      out.push(foldNorm(`${t}${units[unit]}`), foldNorm(`${tens[ten]} ${units[unit]}`));
    }
  } else {
    out.push(foldNorm(unit === 0 ? (tens[ten] as string) : `${tens[ten]} ${units[unit]}`));
  }
  return [...new Set(out)].filter((w) => w.length > 1);
};
/** A number from the answer, present in the retelling as digits (either decimal separator) or as a number word. */
const numberPresent = (n: string, raw: string, folded: string, lang: string): boolean => {
  // The decimal separator is either way ("1.9" retold as "1,9"); a trailing comma or full stop is punctuation,
  // but "400,5" is another number and does not count for "400".
  const esc = (x: string): string => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pat = n.split(/[.,]/).map(esc).join("[.,]");
  if (new RegExp(`(?<![\\d.,])${pat}(?![\\d.,]\\d)`).test(raw)) return true;
  if (!/^\d{1,2}$/.test(n)) return false;
  return numForms(parseInt(n, 10), lang).some((w) => folded.includes(` ${w} `));
};
/** Leading kind and article words of a place name are how it is introduced, not the name itself ("Restaurant Löwenzorn" → "löwenzorn"). */
const KIND_TOKENS = new Set("the la le il lo l der die das les aux restaurant ristorante trattoria pizzeria osteria cafe caffe cafeteria bar bistro brasserie gasthaus gasthof wirtshaus hotel museum museo musee kunstmuseum park confiserie konditorei conditorei backerei boulangerie bakery diner locale posto endroit ort".split(" "));
const nameCore = (name: string): string => {
  const tokens = foldNorm(name).split(" ").filter(Boolean);
  while (tokens.length > 1 && KIND_TOKENS.has(tokens[0] as string)) tokens.shift();
  return tokens.join(" ");
};
/** The places a job's answer may centre on: its own map places first, then every place a walk was measured to. */
const factPool = (job: JobView): string[] =>
  [...new Set([...(job.places ?? []).map((p) => p.name), ...(job.distances ?? []).map((d: Distance) => d.name)])].filter((n) => typeof n === "string" && foldNorm(n).length > 1);
const hasName = (foldedHaystack: string, name: string): boolean => {
  const full = foldNorm(name), core = nameCore(name);
  return foldedHaystack.includes(` ${full} `) || (core.length >= 3 && foldedHaystack.includes(` ${core} `));
};
/**
 * Every place name and every number the job's answer states must survive the retelling: the live model retelling
 * an English answer in German lost both ("Ich habe nachgesehen: Es gibt keine Restaurants direkt in der Nähe.").
 * What is missing, as a list for the log; empty means the retelling is complete.
 */
export const missingFacts = (job: JobView, retelling: string, lang: string): string[] => {
  const aNorm = ` ${foldNorm(job.answer)} `;
  const rNorm = ` ${foldNorm(retelling)} `;
  const missing: string[] = [];
  for (const name of factPool(job)) {
    if (hasName(aNorm, name) && !hasName(rNorm, name)) missing.push(name);
  }
  for (const n of new Set(job.answer.match(/\d+(?:[.,]\d+)?/g) ?? [])) {
    if (!numberPresent(n, retelling, rNorm, sessionLang(lang))) missing.push(n);
  }
  return missing;
};

/* ------------------------------------------------------------ the template retelling */
type SpokenFact = { place: string; minutes?: number; mode?: "foot" | "transit" };
const MODE_FOOT = /\b(on foot|a piedi|à pied|zu fu[ßs]|walking|walk|a pied\b)/i;
const MODE_TRANSIT = /\b(tram|bus|busse|öffis|transit|public transport)\w*/i;
/** The minutes+mode pairs of one sentence: each minutes mention paired with the closest mode word near it. */
const minutesModes = (sentence: string): { minutes: number; mode?: "foot" | "transit" }[] => {
  const out: { minutes: number; mode?: "foot" | "transit" }[] = [];
  for (const m of sentence.matchAll(/(\d{1,3})\s*[-–]?\s*(minuten|minuti|minutes?|mins?)\b/gi)) {
    const at = m.index ?? 0;
    const window = sentence.slice(Math.max(0, at - 40), at + 70);
    const foot = window.match(MODE_FOOT), transit = window.match(MODE_TRANSIT);
    let mode: "foot" | "transit" | undefined;
    if (foot && transit) {
      const centre = at - Math.max(0, at - 40);
      mode = Math.abs((foot.index ?? 0) - centre) <= Math.abs((transit.index ?? 0) - centre) ? "foot" : "transit";
    } else mode = foot ? "foot" : transit ? "transit" : undefined;
    out.push({ minutes: parseInt(m[1] as string, 10), ...(mode ? { mode } : {}) });
  }
  return out;
};
/**
 * The facts the template retelling is built from, parsed out of the job's answer: each place it names with the
 * minutes and the way there (on foot, by tram or bus) its sentence states, in the answer's order. A minutes-only
 * sentence belongs to the place named just before it.
 */
export const parseFacts = (job: JobView): SpokenFact[] => {
  const pool = factPool(job);
  const sentences = job.answer.replace(/\s+/g, " ").match(/[^.!?]+[.!?]*/g) ?? [];
  const facts: SpokenFact[] = [];
  const seen = new Set<string>();
  for (const piece of sentences) {
    const folded = ` ${foldNorm(piece)} `;
    const place = pool.find((name) => hasName(folded, name));
    const mm = minutesModes(piece);
    // A long walk leading with the tram (TRANSIT_RULE): the transit pair is the one the guest should hear.
    const pair = mm.length > 1 ? mm.find((m) => m.mode === "transit" && (mm[0]?.minutes ?? 0) > 20) ?? mm[0] : mm[0];
    if (place !== undefined && !seen.has(foldNorm(place))) {
      seen.add(foldNorm(place));
      facts.push({ place: place.replace(/\s*\|.*$/, ""), ...(pair?.minutes ? { minutes: pair.minutes } : {}), ...(pair?.mode ? { mode: pair.mode } : {}) });
    } else if (pair && facts.length > 0 && (facts[facts.length - 1] as SpokenFact).minutes === undefined) {
      const last = facts[facts.length - 1] as SpokenFact;
      last.minutes = pair.minutes;
      if (pair.mode) last.mode = pair.mode;
    }
  }
  return facts.slice(0, 2);
};
/** "on foot"/"a piedi"/"à pied"/"zu Fuß" and the tram, per language. */
const MODE_WORDS: Record<string, { foot: string; transit: string }> = {
  en: { foot: "on foot", transit: "by tram or bus" },
  it: { foot: "a piedi", transit: "in tram o bus" },
  fr: { foot: "à pied", transit: "en tram ou en bus" },
  de: { foot: "zu Fuß", transit: "mit Tram oder Bus" },
};
/**
 * The template retelling: when the live model's retelling drops a place or a number of the job's answer, the
 * answer is retold in the session language from its own facts instead — the nothing-next-door line, the closest
 * place with its minutes and the way there, at most one other option. Never invented: only what the answer said.
 */
export const templateRetelling = (job: JobView, lang: string): string | undefined => {
  const l = sessionLang(lang);
  const facts = parseFacts(job);
  if (facts.length === 0) return undefined;
  const none = nothingNearClaim(job.answer);
  const mm = (f: SpokenFact): string => f.minutes === undefined ? "" : {
    en: `, about ${f.minutes} minutes ${(MODE_WORDS.en as { foot: string; transit: string })[f.mode ?? "foot"]}`,
    it: `, a circa ${f.minutes} minuti ${(MODE_WORDS.it as { foot: string; transit: string })[f.mode ?? "foot"]}`,
    fr: `, à environ ${f.minutes} minutes ${(MODE_WORDS.fr as { foot: string; transit: string })[f.mode ?? "foot"]}`,
    de: `, etwa ${f.minutes} Minuten ${(MODE_WORDS.de as { foot: string; transit: string })[f.mode ?? "foot"]}`,
  }[l] ?? "";
  const f1 = facts[0] as SpokenFact, f2 = facts[1];
  const first: string = {
    en: none ? `I've looked into it: there's nothing right next to the hotel; the closest is ${f1.place}${mm(f1)}.`
      : `I've looked into it: I suggest ${f1.place}${mm(f1)}.`,
    it: none ? `Ho controllato: proprio accanto all'hotel non c'è nulla; il posto più vicino è ${f1.place}${mm(f1)}.`
      : `Ho controllato: consiglio ${f1.place}${mm(f1)}.`,
    fr: none ? `J'ai regardé : il n'y a rien juste à côté de l'hôtel ; l'endroit le plus proche est ${f1.place}${mm(f1)}.`
      : `J'ai regardé : je suggère ${f1.place}${mm(f1)}.`,
    de: none ? `Ich habe nachgesehen: direkt neben dem Hotel gibt es nichts; am nächsten ist ${f1.place}${mm(f1)}.`
      : `Ich habe nachgesehen: ich empfehle ${f1.place}${mm(f1)}.`,
  }[l] as string;
  if (!f2) return first;
  const second: string = {
    en: `Another option is ${f2.place}${mm(f2)}.`, it: `Un'altra opzione è ${f2.place}${mm(f2)}.`,
    fr: `Une autre option est ${f2.place}${mm(f2)}.`, de: `Eine weitere Option ist ${f2.place}${mm(f2)}.`,
  }[l] as string;
  return `${first} ${second}`;
};

/** The retelling: BellBot's own research, first person, the facts exactly as found. */
export const DELIVER_SYSTEM = `You are BellBot, the night concierge robot at ${HOTEL_WHERE}, speaking aloud. ` +
  "You looked into the guest's request yourself, and below is what you found. Tell the guest, in the first person, as your own " +
  "research. Plain spoken text, at most four short sentences. Keep every fact exactly as given and add no fact, time, price, " +
  "address or place of your own. Never speak of BellBot in the third person and never mention a colleague, a model, a tool, " +
  "a search or a system, and never mention rules, instructions or where the facts came from. Call a place near or close only " +
  "if what you found says so; never call it the best. ";
export const deliverNow = (lang?: string): string => `Open with a short natural phrase such as ${line(DELIVER_OPENERS, lang)} (vary it). ` +
  "Never open by repeating the guest's words, a yes (\"sì\", \"yes\") or what you are doing; start with what you found. ";
export const DELIVER_NOW = deliverNow("en");
export const deliverMoved = (lang?: string): string => `The conversation has moved on since they asked, so open with "${line(DELIVER_MOVED_OPENER, lang)}" and their request ` +
  "in three to five words, then a colon, then what you found. ";
export const DELIVER_MOVED = deliverMoved("en");
/** The guest's request inside a job question ("Earlier in the conversation: … The guest now asks: X" is X). */
export const requestOf = (question: string): string => question.split(/The guest now asks:\s*/).pop()?.trim() ?? question;

/**
 * The job's answer as the next turn, spoken by Tier 1 and grounded in it: the live model restates it
 * and may add nothing. Streams `r` events; resolves with the text.
 */
export const deliver = async (
  eps: TierEndpoints, job: JobView, lang: string | undefined, signal: AbortSignal,
  emit: (event: TurnEvent) => void, asLive = false, moved = false,
): Promise<{ text: string; firstTokenMs?: number; doneMs: number }> => {
  const t0 = performance.now();
  let text = "";
  let firstTokenMs: number | undefined;
  // The restatement is guarded sentence by sentence against the job's own answer and verified facts:
  // a sentence that adds a time, price, place, status or nearest claim is not spoken. It is buffered, not
  // emitted while it streams: the fact guard below judges the whole retelling before a word of it is heard.
  let pending = "";
  const evidence = [job.answer, ...job.verified];
  const out = (piece: string): void => {
    text += piece;
  };
  const flush = (all: boolean): void => {
    for (;;) {
      const m = pending.match(/^([\s\S]*?[.!?])(\s+)([\s\S]*)$/);
      const sentence = m ? m[1] as string : all ? pending : "";
      if (!sentence.trim()) { if (all) pending = ""; return; }
      pending = m ? m[3] as string : "";
      // The retelling is tidied like the answer: no "best", no "near" past a 15-minute walk, no talk of rules or sources.
      // The first sentence never echoes the guest's yes or restates what BellBot is doing; every sentence is in the session language.
      let s = sentence;
      if (text === "") { s = s.replace(ECHO_YES, ""); if (DOING_LINE.test(s)) s = ""; else s = s.charAt(0).toUpperCase() + s.slice(1); }
      const tidy = s && inLang(s, lang) && !THIRD_PERSON.test(s) && !META_LEAK.test(s) && !LABEL_DUMP.test(s) && guardFacts(s, evidence, job.question).dropped.length === 0
        ? tidySentence(s, job.distances ?? [], { first: text === "", names: 2 }) : "";
      if (tidy) out((text ? " " : "") + tidy);
      if (!m) return;
    }
  };
  const say = (delta: string): void => { pending += delta; flush(false); };
  const session = sessionLang(lang ?? job.lang);
  const name = ({ en: "English", it: "Italian", fr: "French", de: "German" } as const)[session];
  const foreign = !inLang(job.answer, session);
  const system = DELIVER_SYSTEM + (moved ? deliverMoved(session) : deliverNow(session)) + inLanguage(session) +
    (foreign ? ` What you found below is written in another language: say it in ${name}, keeping every name and number.` : "") + "\nWhat you found:\n" + job.answer;
  const run = async (sys: string, user: string): Promise<void> => {
    try {
      for await (const delta of streamChat(eps.live, [{ role: "system", content: sys }, { role: "user", content: user }], { maxTokens: 200, temperature: 0.2, signal })) say(delta);
      flush(true);
    } catch {
      pending = "";
    }
  };
  await run(system, `The guest's request: ${requestOf(job.question).slice(-400)}\nTell the guest what you found, in ${name}.`);
  // Every sentence was dropped (another language, an echo): once more, as a plain translation of the answer.
  if (!signal.aborted && text === "") await run(`Translate the text into ${name}. Keep every name and number. Output only the translation.`, job.answer);
  if (!signal.aborted && text !== "") {
    // The fact guard: every place name and every number of the job's answer must survive the retelling. When one
    // is missing (a German retelling of an English answer lost both), the answer is retold from its own facts —
    // verbatim when it already is in the session language, else as the template in the session language.
    const missing = missingFacts(job, text, session);
    if (missing.length > 0) {
      const replacement = inLang(job.answer, session) ? job.answer : templateRetelling(job, session);
      if (replacement) {
        log(`tiers: the retelling lost ${missing.map((x) => JSON.stringify(x)).join(", ")}; ${replacement === job.answer ? "speaking the answer as written" : "retold from the template"}`);
        trace("job.retell-guard", { id: job.id, missing, templated: replacement !== job.answer });
        text = replacement;
      } else {
        log(`tiers: the retelling lost ${missing.map((x) => JSON.stringify(x)).join(", ")} and no template fits; keeping it`);
      }
    }
  }
  // The live model failed: the job's own (guarded) answer when it is in the session language, else the fixed line.
  if (!signal.aborted && text === "") text = inLang(job.answer, session) ? job.answer : line(FALLBACK_LINE, session);
  if (!signal.aborted && text !== "") {
    firstTokenMs = Math.round(performance.now() - t0);
    // Sentence by sentence, as the stream would have carried them: the page's speech queue paces them the same.
    // Each piece is trimmed and one space apart, exactly as the buffered text joins them.
    const parts = text.trim().split(/(?<=[.!?])\s+/).filter(Boolean);
    parts.forEach((piece, i) => {
      const chunk = (i === 0 ? "" : " ") + piece;
      emit(asLive ? { t: "d", text: chunk } : { t: "r", id: job.id, text: chunk });
    });
    text = parts.join(" ");
  }
  return { text, ...(firstTokenMs === undefined ? {} : { firstTokenMs }), doneMs: Math.round(performance.now() - t0) };
};

/**
 * One guest turn after the page's `localRoute` said "chat". Tier 1, Tier 2 and Tier 3 all write to
 * `emit`. Resolves once the live reply is done and, when this turn started or steered a job, once that
 * job has been spoken (or the page went away; the job carries on durably either way).
 */
export const runTurn = async (eps: TierEndpoints, input: TurnInput, emit: (event: TurnEvent) => void): Promise<TurnTimings> => {
  const t0 = performance.now();
  const since = (): number => Math.round(performance.now() - t0);
  const timings: TurnTimings = {};
  // The guest heard only part of the last reply: the history says what was actually said.
  const history = (input.history ?? []).slice(-4).map((m, i, all) =>
    input.interrupted && i === all.length - 1 && m.role === "assistant" ? { ...m, content: `${input.interrupted.spoken.trim()} —` } : m);
  /**
   * BellBot just asked the guest something (an offer, a confirmation, the check-in prompt, the ride review):
   * a short answer answers that question — it is never side talk and never noise, however the decision model reads it.
   */
  const lastBotLine = [...history].reverse().find((m) => m.role === "assistant")?.content.trim() ?? "";
  const answering = /\?\s*$/.test(lastBotLine) && input.text.trim().split(/\s+/).length <= 8;
  /** A bare name ("Maria Lopez") is a guest talking to BellBot: never side talk, never noise. */
  const nameOnly = bareName(input.text);
  /**
   * A bare yes or no in any of the four languages ("Ja", "Sì", "Oui", "Yes", "va bene", "genau", the STT's "C")
   * is an answer to BellBot, whatever the decision model reads it as: a guest confirming the thing BellBot just
   * said gets a line, never dead air.
   */
  const yesNo = isConfirm(input.text, input.lang) || isNo(input.text);
  // A backchannel during the reply is not a turn: the reply goes on and nothing else runs. A yes to a question
  // BellBot just asked — or to the ride review — is a real answer, never a backchannel.
  if (isBackchannel(input.text, input.duringReply === true) && !answering && input.ride === undefined && input.indoor === undefined) {
    emit({ t: "backchannel" });
    return timings;
  }
  // The yes to the hotel car BellBot just reviewed: booked by code, read back by fixed copy, never a job, never the
  // live model. The review's own facts (destination, pickup, fare) are what the confirmation states.
  if (input.ride !== undefined && isConfirm(input.text, input.lang)) {
    const offer = input.ride;
    const lang = sessionLang(input.lang);
    const result = eps.bookRide === undefined ? { ok: false } : await eps.bookRide(offer, input.reference).catch(() => ({ ok: false }));
    const when = rideWhenIso(lang, offer.pickup);
    const spoken = result.ok ? rideConfirmedLine(lang, rideDestText(lang, offer.destination), when) : line(FALLBACK_LINE, lang);
    timings.decision = { decision: "ride", value: offer.destination, by: "rules", ms: since() };
    timings.decisionBeforeFirstToken = true;
    emit({ t: "decision", decision: "ride", value: offer.destination, by: "rules", ms: since(), beforeFirstToken: true });
    emit({ t: "ride", action: result.ok ? "confirmed" : "failed", destination: offer.destination, pickup: offer.pickup, fareCHF: offer.fareCHF, ms: since() });
    emit({ t: "route", target: "live", by: "rules", ms: since() });
    timings.firstTokenMs = timings.firstClauseMs = timings.liveDoneMs = since();
    emit({ t: "d", text: spoken });
    emit({ t: "live-done", ms: timings.liveDoneMs });
    return timings;
  }
  // The yes or no to the walk BellBot just offered inside the hotel: the page walks (or closes the floor plan) on the
  // label, and the line is fixed copy. A plain yes/no is known at 0 ms; anything else goes to the decision model ("walk").
  if (input.indoor !== undefined && (isConfirm(input.text, input.lang) || isNo(input.text))) {
    const go = isConfirm(input.text, input.lang);
    const lang = sessionLang(input.lang);
    timings.decision = { decision: go ? "walk" : "none", value: input.indoor.place, by: "rules", ms: since() };
    timings.decisionBeforeFirstToken = true;
    emit({ t: "decision", decision: go ? "walk" : "none", value: input.indoor.place, by: "rules", ms: since(), beforeFirstToken: true });
    emit({ t: "indoor", action: go ? "go" : "stay", place: input.indoor.place, by: "rules", ms: since() });
    emit({ t: "route", target: "live", by: "rules", ms: since() });
    timings.firstTokenMs = timings.firstClauseMs = timings.liveDoneMs = since();
    emit({ t: "d", text: (go ? WALK_GO : WALK_STAY)[lang] });
    emit({ t: "live-done", ms: timings.liveDoneMs });
    return timings;
  }
  // A short answer to BellBot's own question continues the earlier request: the job gets the combined words.
  // A yes to BellBot's offer to check, or "a nearer one?" after places were talked about: the resolved request, delegated now.
  const filled = slotFill(input.text, history) ?? confirmedAsk(input.text, history) ?? nearerAsk(input.text, history);
  let jobQuestion = filled ?? input.text;

  // The pending job first: "never mind" cancels it, anything else reads it for the live prompt.
  // Every job the guest still has is read (a commit-free snapshot each, ~0.1 ms): the routing targets.
  let job: JobView | undefined;
  let cancelled = false;
  const views: JobView[] = [];
  const wanted = [...new Set([...(input.jobs ?? []), ...(input.job ? [input.job] : [])])].slice(-4);
  if (wanted.length > 0 && eps.jobs) {
    const r0 = performance.now();
    for (const id of wanted) { const v = await eps.jobs.get(id); if (v) views.push(v); }
    timings.jobReadMs = Math.round((performance.now() - r0) * 10) / 10;
  }
  // The page's map tool: "show us the map" or a yes to BellBot's own route offer shows the place; a yes to another
  // offer of a job resumes that job.
  const asked = mapAsk(input.text, history, views);
  const shown = asked && "show" in asked ? asked.show : undefined;
  // Zero-latency routing to an existing job: a status question, a follow-up into it, or "never mind".
  let route = shown ? undefined : asked && "resume" in asked ? { kind: "followup" as const, job: asked.resume, by: "rules" as const } : routeJob(input.text, views);
  job = route?.job ?? views.find((v) => v.id === input.job) ?? [...views].reverse().find((v) => v.status === "running") ?? views[views.length - 1];
  // Two things the rules cannot take back wait for the decision model before any word: a language switch the page's speech
  // recognition proposes (one unclear English fragment flipped a German guest's reply to English), and a rule resuming a
  // finished job (a German room question joined to side talk resumed an unrelated job). The model labels, the code decides.
  const switching = input.langFrom !== undefined && sessionLang(input.langFrom) !== sessionLang(input.lang);
  // A joined segment is shown to the decision model as earlier words and the latest words: side talk before a German room
  // question made the whole read as unclear, and the question at the end went unanswered.
  const latest = (input.said ?? "").trim();
  const earlier = latest && input.text.trim().endsWith(latest) ? input.text.trim().slice(0, -latest.length).trim() : "";
  const alt = (input.heardAlt ?? "").trim();
  const decisionText = (earlier ? `Earlier words, joined because they came just before (may be side talk): "${earlier}"\nLatest words: "${latest}"` : input.text) +
    (alt ? `\nSpeech recognition also heard: "${alt}"` : "");
  const ruleResume = route?.kind === "followup" && route.by === "rules" && route.job.status !== "running";
  let pre: Decided | undefined;
  if (switching || ruleResume) {
    const p0 = performance.now();
    const ctrl = new AbortController();
    const stop = (): void => ctrl.abort();
    input.signal.addEventListener("abort", stop, { once: true });
    const timer = setTimeout(stop, PRE_DECISION_MS);
    try {
      const d = await modelDecision(eps.decision, decisionText, input.segment, ctrl.signal, views, decisionState(input));
      pre = { ...d, by: "model", ms: since() };
    } catch (error) {
      // No verdict: the page's switch and the rule's route stand, as before this check existed.
      log(`tiers: decision before Tier 1 failed after ${since()} ms: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      clearTimeout(timer);
      input.signal.removeEventListener("abort", stop);
    }
    timings.preDecisionMs = Math.round(performance.now() - p0);
  }
  if (switching) {
    const heard = sessionLang(input.lang), from = sessionLang(input.langFrom);
    // The switch stands only when the model replies in the language heard and the segment is a real message to BellBot.
    // With no verdict a sure switch stands (as before this check); an unsure one, proposed only for the model, does not.
    const keep = pre !== undefined ? pre.lang !== heard || pre.decision === "side" || pre.decision === "noise" || pre.decision === "unclear" : input.langSure === false;
    const lang = keep ? from : heard;
    emit({ t: "lang", lang, from, heard, by: pre ? "model" : "fallback", ms: since() });
    input = { ...input, lang };
  }
  if (route?.kind === "followup" && pre && (pre.decision === "room" || pre.decision === "side" || pre.decision === "noise")) {
    route = undefined;
    job = views.find((v) => v.id === input.job) ?? [...views].reverse().find((v) => v.status === "running") ?? views[views.length - 1];
  }
  if (route?.kind === "cancel" && eps.jobs) {
    cancelled = await eps.jobs.cancel(route.job.id);
    if (cancelled) emit({ t: "job", id: route.job.id, action: "cancelled", status: "cancelled", ms: since() });
  } else if (job) {
    emit({ t: "job", id: job.id, action: "read", status: job.status, ms: since(), readMs: timings.jobReadMs });
  }
  if (route) emit({ t: "route", target: route.kind, job: route.job.id, by: route.by, ms: since() });
  const askedUpdate = route?.kind === "status";
  const followUp = route?.kind === "followup";

  // Tier 2, the zero-latency half: a rule known before Tier 1 starts shapes its first clause. A rule never
  // delegates while the addressee is in doubt (two faces, none turned to the kiosk): two people talking to each
  // other must not start a 70B job on one phrase, so the model decides inside the window instead.
  const answersBooking = !shown && !checkinIntent(input.text) && bookingAnswer(input.text, history);
  // The hotel car is asked for and confirmed by rules, in every language: never a job, never a model's refusal.
  const ride = rideAsk(input.text);
  const ruledByRule: Decision | undefined = shown ? shown.kind : checkinIntent(input.text) || answersBooking ? "checkin" : cancelled || askedUpdate || followUp ? "none" : ride !== undefined ? "ride" : filled !== undefined ? "delegate" : nameOnly !== undefined ? "none" : ruleDecision(input.text);
  // A filler or a half sentence is no message yet ("and um", "that's the"): noise, so nothing is said.
  // "I check in." is three words that end in "in": never a half sentence when it is the check-in intent.
  // A short answer to BellBot's own question is never noise or side, and neither is a bare name.
  let early = shown || cancelled || askedUpdate || followUp || ruledByRule === "checkin" || ruledByRule === "ride" || answering || yesNo || nameOnly !== undefined ? undefined : triageEarly(input.text, input.segment);
  let ruled = early !== undefined ? undefined : ruledByRule === "delegate" && addresseeInDoubt(input.segment) ? undefined : ruledByRule;
  // The model already read this segment (above): its side, noise or room label beats a zero-latency rule ("Nice." is not small talk to answer).
  if (pre && (pre.decision === "side" || pre.decision === "noise" || pre.decision === "room") && !shown && !cancelled && !askedUpdate && ruledByRule !== "checkin" && ruledByRule !== "ride") {
    early = undefined;
    ruled = undefined;
  }
  // A rule's "none" only says a short live reply is enough; it no longer pre-empts the decision model, which labels the segment
  // (room, key, side, noise) inside the window Tier 1 already waits. A bare yes/no, an answer to BellBot's question and a name keep the rule.
  if (ruled === "none" && nameOnly === undefined && !followUp && !askedUpdate && !cancelled && !yesNo && !answering && !shown) ruled = undefined;
  const pinned = !cancelled && !askedUpdate && !followUp && ruledByRule !== "delegate" && staysLocal(input.text);
  let decided: Decided | undefined;
  let following: Promise<void> | undefined;
  // A side talk or a noise segment is never answered: Tier 1 is aborted before a word plays, no job runs.
  let ignored: "side" | "noise" | undefined;
  let releaseIgnored: () => void = () => {};
  const ignoredAt = new Promise<void>((resolve) => { releaseIgnored = resolve; });
  const announce = (d: Decided): void => {
    if (decided !== undefined) return;
    // A short answer to a question BellBot just asked (an offer, a confirmation, the check-in prompt) — or a bare
    // name — answers BellBot: the model's side/noise read of it never stands, so the turn is never dead air.
    if ((d.decision === "side" || d.decision === "noise") && (answering || yesNo || nameOnly !== undefined)) d = { ...d, decision: "none" };
    // A walk with no walk on offer is nothing to act on.
    if (d.decision === "walk" && input.indoor === undefined) d = { ...d, decision: "none" };
    decided = d;
    timings.decision = d;
    timings.decisionBeforeFirstToken = timings.firstTokenMs === undefined;
    emit({ t: "decision", decision: d.decision, value: d.value, by: d.by, ms: d.ms, beforeFirstToken: timings.decisionBeforeFirstToken });
    // The screen follows the conversation: one transition rule from the state on screen and this decision.
    const onScreen = screenOf(input), step = transition(onScreen, d);
    if (onScreen && step) emit({ t: "state", from: onScreen.kind, value: onScreen.value, action: step, by: d.by, ms: since() });
    // The map tool fires: the page shows the place (with its coordinates when a job found them).
    if ((d.decision === "map" || d.decision === "navigate" || d.decision === "nearby") && d.value) {
      emit({ t: "show", kind: d.decision, value: d.value, places: shown && shown.value === d.value ? shown.places : [], by: d.by, ms: since() });
    }
    if (d.decision === "checkin") emit({ t: "checkin", lang: (input.lang ?? "en").slice(0, 2), by: d.by, ms: since(), ...(answersBooking ? { text: input.text } : {}) });
    if (d.decision === "side" || d.decision === "noise") { ignored = d.decision; releaseIgnored(); emit({ t: "route", target: d.decision, by: d.by, ms: since() }); }
    else if (d.decision === "delegate") following = delegate();
    else if (d.decision === "followup" && d.job && !route) {
      // The model routed it to a job the rules missed: the words go into that job's conversation, only when they
      // carry a request or the job's topic (a remark while a job exists is not a follow-up).
      const target = views.find((v) => v.id === d.job);
      if (target && followsJob(input.text, target)) { route = { kind: "followup", job: target, by: "model" }; following = intoJob(target); }
    } else if (d.decision === "status" && d.job && !route) {
      const target = views.find((v) => v.id === d.job);
      if (target) { route = { kind: "status", job: target, by: "model" }; emit({ t: "route", target: "status", job: target.id, by: "model", ms: since() }); }
    } else if (d.decision === "checkin") emit({ t: "route", target: "checkin", by: d.by, ms: since() });
    else if (d.decision === "key") { emit({ t: "key", value: d.value, by: d.by, ms: since() }); emit({ t: "route", target: "key", by: d.by, ms: since() }); }
    else if (d.decision === "walk" && input.indoor) { emit({ t: "indoor", action: "go", place: input.indoor.place, by: d.by, ms: since() }); emit({ t: "route", target: "live", by: d.by, ms: since() }); }
    else if (!route) emit({ t: "route", target: "live", by: d.by, ms: since() });
  };

  /** A follow-up into an existing job: steered while it runs, resumed on its own conversation once it answered. */
  let jobAction: "steered" | "resumed" | undefined;
  const intoJob = async (target: JobView): Promise<void> => {
    if (!eps.jobs) return;
    const a0 = performance.now();
    let action: "steered" | "resumed" = "steered";
    let ok = target.status === "running" && await eps.jobs.steer(target.id, input.text);
    // It finished meanwhile (a steer on an idle conversation is rejected): continue it instead.
    if (!ok) { ok = await eps.jobs.resume(target.id, input.text); action = "resumed"; }
    if (!ok) return;
    jobAction = action;
    timings.jobAdmitMs = Math.round(performance.now() - a0);
    emit({ t: "job", id: target.id, action, status: "running", ms: since() });
    emit({ t: "route", target: "followup", job: target.id, action, by: route?.by ?? "rules", ms: since() });
    await follow(target.id);
  };

  // Tier 3: steer the running job with a follow-up, or admit a new one; then follow it for the page.
  const delegate = async (): Promise<void> => {
    if (!eps.jobs) return;
    const a0 = performance.now();
    let id: string;
    // A new request is a new job beside the running ones (several can be alive); corrections are follow-ups.
    const action = "started" as const;
    const started = await eps.jobs.start({
      question: jobQuestion, history, ...(input.lang ? { lang: input.lang } : {}), ...(input.reference ? { reference: input.reference } : {}),
    });
    id = started.id;
    timings.jobAdmitMs = Math.round(performance.now() - a0);
    emit({ t: "job", id, action, status: "running", ms: since() });
    emit({ t: "route", target: "new", job: id, by: decided?.by ?? "rules", ms: since() });
    await follow(id);
  };

  const follow = async (id: string): Promise<void> => {
    const jobs = eps.jobs as Jobs;
    let settledView: JobView | undefined;
    await new Promise<void>((resolve) => {
      let partial: NodeJS.Timeout | undefined;
      const finish = (): void => { clearTimeout(partial); clearInterval(partial); stop(); unDbg(); input.signal.removeEventListener("abort", finish); resolve(); };
      const onView = (view: JobView): void => {
        for (const p of view.progress) {
          const key = `${p.at}:${p.text}`;
          if (seenKeys.has(key)) continue;
          seenKeys.add(key);
          if (!input.pageDelivers) emit({ t: "progress", id, text: p.text, ms: since() });
        }
        if (view.status !== "running") { settledView = view; finish(); }
      };
      const seenKeys = new Set<string>();
      const stop = jobs.watch(id, onView);
      // The flow view's live transcript of the job: tool calls, thinking deltas, retries. Page stream only.
      const unDbg = jobs.debug ? jobs.debug(id, (e) => emit({ t: "dbg", id, e })) : () => {};
      input.signal.addEventListener("abort", finish, { once: true });
      if (input.pageDelivers) {
        // Waiting lines, phrased by the live model from the job's real steps: none before 2.5 s (a fast job
        // says nothing), then at most one every 3 s, only on a new step or after 9 s on the same one, four at most.
        const t1 = performance.now();
        let lastSaid = -Infinity, lastStep = "", lines = 0, phrasing = false;
        const tick = async (): Promise<void> => {
          // One waiting line at most, and only when the job runs past ~6 s: the conversation is the ack and the answer.
          if (settledView || phrasing || lines >= 1 || input.signal.aborted) return;
          const now = performance.now();
          if (now - t1 < 6000 || now - lastSaid < 3000) return;
          phrasing = true;
          try {
            const v = await jobs.get(id);
            if (!v || v.status !== "running") return;
            const steps = v.progress.map((p) => p.text);
            const step = steps[steps.length - 1] ?? "Thinking it through";
            if (step === lastStep && now - lastSaid < 9000) return;
            const say = await phraseProgress(eps, v.question, step, steps.slice(0, -1), input.lang, input.signal);
            if (settledView) return; // it finished while the line was written: say nothing
            lastStep = step; lastSaid = performance.now(); lines += 1;
            if (say) emit({ t: "progress", id, text: step, say, ms: since() });
          } finally { phrasing = false; }
        };
        const ticker = setInterval(() => { void tick(); }, 250);
        partial = ticker;
        input.signal.addEventListener("abort", () => clearInterval(ticker), { once: true });
      } else partial = setTimeout(() => {
        void jobs.get(id).then((v) => {
          if (v?.status === "running") emit({ t: "hold", id, text: holdLine(v.progress[v.progress.length - 1]?.text, input.lang), ms: since() });
        });
      }, eps.partialAfterMs ?? 8000);
      // It may have settled before the watch was attached.
      void jobs.get(id).then((v) => { if (v) onView(v); });
    });
    if (settledView === undefined || input.signal.aborted) return;
    timings.jobDoneMs = since();
    timings.jobStatus = settledView.status;
    // A job that found nothing concrete is dropped like a cancelled one: no filler is spoken.
    if (settledView.status === "done" && hollowAnswer(settledView.answer)) {
      emit({ t: "job-done", id, status: "cancelled", ms: timings.jobDoneMs, answer: "" });
      return;
    }
    // An answer about a specific place puts it on the page's map.
    const places = settledView.status === "done" ? jobPlaces(settledView) : [];
    emit({ t: "job-done", id, status: settledView.status, ms: timings.jobDoneMs, answer: settledView.status === "done" ? settledView.answer : "", places });
    if (places.length > 0) emit({ t: "show", kind: places.length === 1 ? "navigate" : "map", value: (places[0] as ShownPlace).name, places, by: "job", ms: since() });
    if (input.pageDelivers) return;
    if (settledView.status === "done") {
      const d0 = performance.now();
      const spoken = await deliver(eps, settledView, input.lang, input.signal, emit);
      if (spoken.firstTokenMs !== undefined) timings.deliverFirstTokenMs = since() - Math.round(performance.now() - d0) + spoken.firstTokenMs;
      timings.deliverDoneMs = since();
    } else if (settledView.status !== "cancelled") {
      emit({ t: "r", id, text: line(FALLBACK_LINE, input.lang) });
    }
  };

  if (early !== undefined) announce({ decision: early, value: "", by: "rules", ms: since() });
  if (ruled !== undefined) announce({ decision: ruled, value: shown?.value ?? (ruled === "ride" && ride !== undefined && ride !== "clarify" ? ride.destination : ""), by: "rules", ms: since() });

  // Tier 2, the model half: beside Tier 1, never in front of it.
  if (pre && ruled === undefined && early === undefined) announce({ ...pre, ...(pre.decision === "delegate" && META_TALK.test(input.text) ? { decision: "none" as const } : {}) });
  const decision = ruled !== undefined || early !== undefined || pre ? Promise.resolve() : modelDecision(eps.decision, decisionText, input.segment, input.signal, views, decisionState(input))
    .then((d) => announce({ ...d, ...(d.decision === "delegate" && META_TALK.test(input.text) ? { decision: "none" as const } : {}), by: "model", ms: since() }))
    .catch(() => { /* advisory: Tier 1 has answered either way */ });

  // Tier 1: always, now.
  let liveText = "";
  const say = (piece: string): void => {
    timings.firstTokenMs ??= since();
    liveText += piece;
    if (timings.firstClauseMs === undefined && CLAUSE_END.test(liveText)) timings.firstClauseMs = since();
    emit({ t: "d", text: piece });
  };
  if (ruled === "checkin" && answersBooking) {
    // The guest already answered (a name or a code): the page looks the booking up and says the next step itself.
    timings.firstTokenMs = since();
    timings.firstClauseMs = timings.firstTokenMs;
  } else if (ruled === "checkin") {
    // The check-in starts with fixed copy, never the live model: the steps after it run on the page.
    liveText = CHECKIN_LINE[(input.lang ?? "en").slice(0, 2)] ?? (CHECKIN_LINE.en as string);
    timings.firstTokenMs = since();
    timings.firstClauseMs = timings.firstTokenMs;
    emit({ t: "d", text: liveText });
  } else if (ruled === "ride" && ride !== undefined) {
    // The hotel car, by fixed copy in the session language: the review the guest confirms with a yes (destination,
    // pickup, fare, drive time), or the one question a ride without a destination needs. Never the live model,
    // which used to refuse ("I don't provide transportation") while the decision said ride.
    const lang = sessionLang(input.lang);
    if (ride === "clarify") {
      liveText = RIDE_CLARIFY[lang];
    } else {
      const pickup = zurichPickup(ride.dayOffset, ride.hour, ride.minute);
      liveText = rideReviewLine(lang, rideDestText(lang, ride.destination), rideWhen(lang, pickup.dayOffset, ride.hour, ride.minute), rideDrive(lang, ride.destination));
      emit({ t: "ride", action: "review", destination: ride.destination, pickup: pickup.iso, fareCHF: 85, ms: since() });
    }
    timings.firstTokenMs = since();
    timings.firstClauseMs = timings.firstTokenMs;
    emit({ t: "d", text: liveText });
  } else if (ruled === "none" && nameOnly !== undefined && !answering) {
    // A bare name with no question pending: a short greeting by name in the session language, never silence.
    liveText = NAME_GREETING[sessionLang(input.lang)](nameOnly);
    timings.firstTokenMs = since();
    timings.firstClauseMs = timings.firstTokenMs;
    emit({ t: "d", text: liveText });
  } else if (decided?.decision === "room") {
    // Which room, where it is: from the booking and the hotel facts, by code.
    liveText = roomLine(input.booking, input.reference, input.lang);
    timings.firstTokenMs = since();
    timings.firstClauseMs = timings.firstTokenMs;
    emit({ t: "d", text: liveText });
  } else if (followUp && route) {
    // The words go into the job's own conversation; Tier 1 only acknowledges (a steer) or says what it will check (a resume).
    following = intoJob(route.job);
    if (route.job.status === "running") say(STEER_ACK[(input.lang ?? "en").slice(0, 2)] ?? STEER_ACK.en as string);
    else {
      // The ack knows what it continues, so it cannot invent a trip the guest never asked about.
      say(await ackLine(eps, input, `\nThis continues the guest's earlier request, which you already answered: "${requestOf(route.job.question).replace(/\s+/g, " ").slice(-240)}".`));
      if (!liveText.trim()) say(line(TOO_LINE, input.lang));
    }
  } else if (askedUpdate && job !== undefined && !cancelled && job.status === "running") {
    // "How's it going?": the job's real intermediate state, phrased by the live model and guarded against it.
    await phraseStatus(eps, job, input.lang, input.signal, say);
  } else if (askedUpdate && job !== undefined && !cancelled) {
    // "Any update?": the 8B ignored the job state it was handed ("no further updates"), so the update is
    // not left to it. Done: Tier 1 restates the job's answer under the grounded deliver prompt. Running or
    // failed: a code-written line from the job's own progress.
    // An update only restates the job state's own words: the guarded answer, or code-written progress.
    if (job.status === "done") {
      liveText = job.answer;
      timings.firstTokenMs = since();
      emit({ t: "d", text: liveText });
    } else {
      const l = sessionLang(input.lang);
      liveText = job.status === "running" ? `${holdLine(job.progress[job.progress.length - 1]?.text, l)} ${line(COMING_LINE, l)}`
        : job.status === "cancelled" ? line(STOPPED_LINE, l) : line(FALLBACK_LINE, l);
      timings.firstTokenMs = since();
      emit({ t: "d", text: liveText });
    }
    timings.firstClauseMs = timings.firstTokenMs;
  } else {
    // The kiosk can triage a side segment with no model at all: two faces, none turned this way, and not one word
    // addressed to BellBot. Nothing is said and nothing is admitted.
    if (!cancelled && !askedUpdate && !answering && !yesNo && nameOnly === undefined && sidePrior(input.text, input.segment)) {
      announce({ decision: "side", value: "", by: "rules", ms: since() });
    }
    // Tier 1 starts now. When no rule decided, its words wait a short window for Tier 2 (the request is
    // already in flight): a delegate inside the window turns the line into an acknowledgement of the
    // question, a side/noise triage drops the segment unanswered, and "unclear" is only advisory.
    const liveCtrl = new AbortController();
    const stopLive = (): void => liveCtrl.abort();
    input.signal.addEventListener("abort", stopLive, { once: true });
    const pending: string[] = [];
    let open = ruled !== undefined;
    // The raw stream; liveText is what was released after stripLiveMarker (a held start waits for its sentence).
    let rawLive = "";
    const flush = (final = false): void => {
      while (open && pending.length > 0) {
        rawLive += pending.shift() as string;
        const clean = cleanLiveOutput(rawLive, !final);
        if (clean === undefined || clean.length <= liveText.length) continue;
        const delta = clean.slice(liveText.length);
        timings.firstTokenMs ??= since();
        liveText = clean;
        if (timings.firstClauseMs === undefined && CLAUSE_END.test(liveText)) timings.firstClauseMs = since();
        emit({ t: "d", text: delta });
      }
      if (final && open && rawLive !== "") {
        const clean = cleanLiveOutput(rawLive) ?? "";
        if (clean.length > liveText.length && clean.startsWith(liveText)) { emit({ t: "d", text: clean.slice(liveText.length) }); liveText = clean; }
      }
    };
    // Kept for the log: a live reply that comes back empty used to be swallowed, so a failing endpoint or a
    // rejected request left no trace anywhere (the guest just heard nothing).
    let liveError = "";
    // The reply language is the session language (#243): the 8B followed a long English history and answered a German
    // session in English. The start is held until its language is clear; a wrong one is asked again without the history,
    // and a second miss says the fixed fallback line in the session language. Nothing in another language is released.
    const liveSys = liveSystem(input, false, job, cancelled, askedUpdate, shown, pinned ? LIVE_PINNED : "");
    const streamInLang = async (signal: AbortSignal): Promise<void> => {
      const attempt = async (messages: readonly Message[]): Promise<string | true> => {
        let held = "";
        let checked = !input.lang;
        try {
          for await (const delta of streamChat(eps.live, messages, { maxTokens: askedUpdate && job?.status === "done" ? 220 : 90, signal })) {
            if (checked) { pending.push(delta); flush(); continue; }
            held += delta;
            const got = detectLang(held.slice(0, held.lastIndexOf(" ") + 1)); // whole words only
            if (got === "") continue;
            if (got !== sessionLang(input.lang)) return held;
            checked = true;
            pending.push(held);
            flush();
          }
          if (!checked) { pending.push(held); flush(); }
          flush(true);
        } catch (error) {
          if (liveError === "" && !signal.aborted) liveError = error instanceof Error ? error.message : String(error);
        }
        return true;
      };
      const first = await attempt([{ role: "system", content: liveSys }, ...history, { role: "user", content: input.text }]);
      if (first === true || signal.aborted) return;
      log(`tiers: live reply not in ${sessionLang(input.lang)}, asked again without history: "${first.slice(0, 80)}"`);
      const second = await attempt([{ role: "system", content: liveSys }, { role: "user", content: input.text }]);
      if (second === true || signal.aborted) return;
      pending.push(line(FALLBACK_LINE, input.lang));
      flush(true);
    };
    const primary = ruled === "delegate" ? ackLine(eps, { ...input, text: jobQuestion }).then((a) => { pending.push(a); flush(); }) : streamInLang(liveCtrl.signal);
    if (!open) {
      // The wait ends on the decision, on a side/noise triage, or on the window: whichever comes first.
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([decision, ignoredAt, new Promise<void>((resolve) => { timer = setTimeout(resolve, eps.decisionWindowMs ?? DECISION_WINDOW_MS); })]);
      clearTimeout(timer);
      timings.decisionWindowMs = since();
      // Read again after the wait: the model may have labelled it meanwhile (TS narrowed it on the room branch above).
      const shaped = (decided as Decided | undefined)?.decision;
      if (route?.by === "model" && (shaped === "status" || shaped === "followup")) {
        // The model routed it to a job inside the window: Tier 1's own words give way to the job's state or an ack.
        liveCtrl.abort();
        await primary;
        pending.length = 0;
        open = true;
        const target = route.job;
        if (shaped === "status") {
          if (target.status === "running") await phraseStatus(eps, target, input.lang, input.signal, (p) => { pending.push(p); flush(); });
          else { pending.push(target.status === "done" ? target.answer : DELEGATE_FALLBACK); flush(); }
        } else {
          pending.push(target.status === "running" ? STEER_ACK[(input.lang ?? "en").slice(0, 2)] ?? STEER_ACK.en as string : line(TOO_LINE, input.lang));
          flush();
        }
      } else if (shaped === "walk" && input.indoor) {
        // The guest accepted the walk: fixed copy, never Tier 1's own directions.
        liveCtrl.abort();
        await primary;
        pending.length = 0;
        open = true;
        pending.push(WALK_GO[sessionLang(input.lang)]);
        flush();
      } else if (shaped === "room") {
        // The guest asked for their room: the booking's room number and the facts' way there, never Tier 1's own directions.
        liveCtrl.abort();
        await primary;
        pending.length = 0;
        open = true;
        pending.push(roomLine(input.booking, input.reference, input.lang));
        flush();
      } else if (shaped === "key") {
        // The room key is the page's: it acts on the label and the guest's state, in the session language. Not a word of Tier 1.
        liveCtrl.abort();
        await primary;
        pending.length = 0;
      } else if (ignored !== undefined) {
        // Said to someone else, or not speech: not one word of Tier 1 is released and no job runs.
        liveCtrl.abort();
        await primary;
        pending.length = 0;
      } else if (shaped === "delegate" && !pinned) {
        liveCtrl.abort();
        await primary;
        pending.length = 0;
        open = true;
        pending.push(await ackLine(eps, { ...input, text: jobQuestion }));
        flush();
      } else {
        // "unclear" is advisory now: Tier 1 already answers a garbled transcript with "say that again" when it
        // reads one, and the decision model no longer overrules a fluent sentence.
        open = true;
        flush();
      }
    }
    await primary;
    flush();
    input.signal.removeEventListener("abort", stopLive);
    if (liveText.trim() === "" && liveError !== "" && ignored === undefined) {
      log(`tiers: the live model returned no text (${eps.live.model} at ${eps.live.baseUrl}): ${liveError}`);
    } else if (liveText.trim() === "" && ignored === undefined) {
      log(`tiers: the live model returned no text (${eps.live.model} at ${eps.live.baseUrl}) for "${input.text.slice(0, 80)}"`);
    }
  }
  timings.liveDoneMs = since();
  emit({ t: "live-done", ms: timings.liveDoneMs });

  await decision;
  // A side/noise triage that landed after the window: the words are dropped and nothing more runs. A page that
  // already started speaking this segment stops on the ignored event.
  if (ignored !== undefined) {
    timings.ignored = ignored;
    emit({ t: "ignored", reason: ignored, ms: since() });
    return timings;
  }
  // Tier 1 promised a lookup ("I'm looking into", "cercherò", "je vais chercher") and nothing else delegated: keep its
  // word with a real job on the guest's request, never an empty promise.
  if (!input.signal.aborted && !cancelled && !askedUpdate && !followUp && route === undefined && !pinned && !META_TALK.test(input.text) && LOOKING_INTO.test(liveText) && (decided === undefined || decided.decision === "none" || decided.decision === "unclear")) {
    decided = undefined;
    jobQuestion = promiseQuestion(input.text, history);
    announce({ decision: "delegate", value: "", by: "live-promise", ms: since() });
  }
  if (decided === undefined) announce({ decision: "none", value: "", by: "fallback", ms: since() });
  await following;
  return timings;
};
