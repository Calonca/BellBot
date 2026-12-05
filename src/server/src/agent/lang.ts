/**
 * The session language, threaded through every line BellBot speaks: the page decides it (#209 `sessionLangAfter`),
 * never one noisy utterance ("Sí, va a ser." in an Italian session is Italian). Fixed lines live here in en/it/fr/de,
 * and `detectLang` is the guard that keeps a line in another language off the guest's ears.
 */

export type Lang = "en" | "it" | "fr" | "de";
export const LANGS: readonly Lang[] = ["en", "it", "fr", "de"];
/** Diacritics stripped, NFD-folded ("café", "caffè", "cafè" all read as plain letters): intent matching never
 * depends on which accent speech recognition happened to write. */
export const deaccent = (s: string): string => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
/** The session language from the page's code: Swiss German (gsw) and Dutch (nl, misheard Swiss German) are German. */
export const sessionLang = (v: string | undefined): Lang => {
  const l = (v ?? "").toLowerCase().replace(/[^a-z]/g, "");
  if (l === "gsw" || l === "nl" || l.startsWith("gs")) return "de";
  const two = l.slice(0, 2);
  return (LANGS as readonly string[]).includes(two) ? two as Lang : "en";
};

const WORDS: Record<string, Set<string>> = {
  en: new Set(["the","and","is","are","you","your","i","i'm","i've","it","of","to","for","with","there","this","that","from","near","minutes","walk","let","me","what","which","have","has","on","at","by","or","about","can","would","looked","checked","found"]),
  it: new Set(["il","lo","la","le","gli","di","del","della","dei","che","è","sono","per","con","un","una","uno","non","più","ho","ha","lei","ti","mi","si","ci","anche","minuti","piedi","tram","vicino","ristorante","ristoranti","controllo","cerco","subito","ecco","questo","quello","nel","nella","alla","al","dal","da","ma","oppure","chiuso","aperto"]),
  fr: new Set(["le","la","les","des","du","de","et","est","sont","pour","avec","un","une","je","vous","il","elle","ce","cette","pas","plus","minutes","pied","tram","près","restaurant","restaurants","j'ai","c'est","qui","que","dans","au","aux","sur","ou","fermé","ouvert"]),
  de: new Set(["der","die","das","den","dem","des","und","ist","sind","für","mit","ein","eine","einen","ich","sie","ihnen","nicht","mehr","minuten","fuß","zu","tram","nähe","restaurant","restaurants","habe","es","auf","im","in","vom","von","oder","bei","geschlossen","geöffnet","nachgesehen","gerne"]),
  es: new Set(["el","los","las","del","que","es","son","para","con","una","unos","unas","pero","más","hay","también","usted","le","lamentablemente","restaurantes","información","cerca","está","están","necesita","como","opciones","ambas"]),
};
/** The language a line is written in, by its function words; "" when it is too short or too mixed to tell. */
export const detectLang = (text: string): string => {
  const words = text.toLowerCase().replace(/[’]/g, "'").split(/[^\p{L}']+/u).filter(Boolean);
  const scores = Object.entries(WORDS).map(([l, set]) => [l, words.filter((w) => set.has(w) || set.has(w.replace(/s$/, ""))).length] as const).sort((a, b) => b[1] - a[1]);
  const [best, second] = scores as [readonly [string, number], readonly [string, number]];
  if (best[1] < 2 || best[1] < second[1] * 1.5) return "";
  return best[0];
};
/** True unless the line is clearly in another language than `lang`. */
export const inLang = (text: string, lang: string | undefined): boolean => {
  if (!lang) return true;
  const got = detectLang(text);
  return got === "" || got === sessionLang(lang);
};

type Lines = Record<Lang, string>;
const pick = (lines: Lines, lang: string | undefined): string => lines[sessionLang(lang)];

/** The delegation ack when the live model's own line is in the wrong language or states a fact. */
export const ACK_LINE: Lines = {
  en: "Let me look into that for you.", it: "Controllo subito per lei.", fr: "Je regarde ça pour vous.", de: "Ich sehe gleich für Sie nach.",
};
/** The one waiting line, when the job runs past ~6 s and the live model's phrasing failed the guard. */
export const PROGRESS_LINE: Lines = {
  en: "I'm still comparing the places, one moment.", it: "Sto ancora confrontando i posti, un attimo.",
  fr: "Je compare encore les adresses, un instant.", de: "Ich vergleiche noch die Orte, einen Moment.",
};
/** Openers the retelling may use (the prompt's examples), per language. */
export const DELIVER_OPENERS: Lines = {
  en: "\"I've looked into it:\" or \"I checked, and\"", it: "\"Ho controllato:\" oppure \"Ecco cosa ho trovato:\"",
  fr: "\"J'ai regardé :\" ou \"Voilà ce que j'ai trouvé :\"", de: "\"Ich habe nachgesehen:\" oder \"Ich habe Folgendes gefunden:\"",
};
export const DELIVER_MOVED_OPENER: Lines = {
  en: "By the way, about", it: "A proposito di", fr: "Au fait, pour", de: "Übrigens, zu",
};
export const FALLBACK_LINE: Lines = {
  en: "I couldn't put a good answer together just now. Reception can help you with that.",
  it: "Non sono riuscito a mettere insieme una buona risposta. La reception può aiutarla.",
  fr: "Je n'ai pas pu préparer une bonne réponse. La réception peut vous aider.",
  de: "Ich konnte gerade keine gute Antwort zusammenstellen. Die Rezeption hilft Ihnen gerne weiter.",
};
export const TOO_LINE: Lines = {
  en: "Let me look into that too.", it: "Controllo anche questo.", fr: "Je regarde ça aussi.", de: "Ich sehe auch das nach.",
};
export const STILL_LINE: Lines = {
  en: "Still working on it, one moment.", it: "Ci sto ancora lavorando, un attimo.", fr: "J'y travaille encore, un instant.", de: "Ich bin noch dran, einen Moment.",
};
export const COMING_LINE: Lines = {
  en: "The answer is coming.", it: "La risposta arriva subito.", fr: "La réponse arrive.", de: "Die Antwort kommt gleich.",
};
export const STOPPED_LINE: Lines = {
  en: "I stopped looking into that, as you asked. Shall I start again?", it: "Ho smesso di cercare, come mi ha chiesto. Vuole che ricominci?",
  fr: "J'ai arrêté de chercher, comme vous l'avez demandé. Voulez-vous que je recommence ?", de: "Ich habe aufgehört zu suchen, wie gewünscht. Soll ich neu anfangen?",
};
export const line = pick;

/** A short yes to BellBot's offer, in the four languages (and the Spanish STT often writes for Italian). */
const CONFIRM = /^(?:(?:eh|oh|ah|well|ok(?:ay)?|allora|alors|also|ja|s[iìí]|yes|oui)[\s,.!]*)*(?:yes|yeah|yep|sure|please|ok(?:ay)?|of course|go ahead|ja|jawohl|gerne|genau|bitte|klar|natürlich|oui|volontiers|d'accord|bien s[ûu]r|s[iìí]|certo|certamente|volentieri|va bene|perfetto|grazie|por favor|vale|claro|dai|prego)(?=$|[\s,.!])[^?]{0,30}$/i;
export const isConfirm = (text: string, lang?: string): boolean => {
  const t = text.trim().replace(/^[¡¿"“]/, "");
  // The STT writes a spoken Italian "Sì" as the single letter "C": a bare "C" is a yes only in an Italian session.
  if (/^c[.!,]?$/i.test(t)) return sessionLang(lang) === "it";
  return t.split(/\s+/).length <= 7 && CONFIRM.test(t);
};
/** BellBot offering to check ("Posso controllare per lei?", "Shall I look?", "Soll ich nachsehen?"). */
export const OFFER_TO_CHECK = /\b(posso|vuole che|desidera che|devo|shall i|should i|can i|may i|do you want me|would you like me|want me to|soll ich|darf ich|kann ich|möchten sie, dass ich|voulez-vous que|puis-je|dois-je|je peux)\b[^.!?]*\?\s*$/i;
/** The guest's yes to BellBot's offer to check: the job is the earlier request, never "the guest now asks: sì". */
export const confirmedAsk = (text: string, history: readonly { role: string; content: string }[]): string | undefined => {
  const last = history[history.length - 1];
  if (!last || last.role !== "assistant" || !isConfirm(text) || !/\?\s*$/.test(last.content.trim())) return undefined;
  const offer = last.content.trim().match(/[^.!?]*\?\s*$/)?.[0]?.trim() ?? "";
  if (!OFFER_TO_CHECK.test(offer) && !/\b(controll|cerc|check|look|search|find|trov|nachseh|such|cherch|regard|vérifi)\w*/i.test(offer)) return undefined;
  const ask = [...history].reverse().find((m) => m.role === "user" && !isConfirm(m.content) && m.content.trim().split(/\s+/).length >= 2)?.content.trim();
  if (!ask) return undefined;
  return `${ask} (BellBot offered: "${offer}" and the guest said yes)`.slice(-600);
};

/** A retelling that opens by echoing a yes ("sì, preparo…", "Sí, …", "Yes, I'm searching…"). */
export const ECHO_YES = /^\s*(?:s[iìí]|yes|yeah|ja|oui|certo|certainly|sure|ok(?:ay)?)\s*[,.!:–-]+\s*/i;
/** A first sentence that only restates what BellBot is doing ("sto cercando ristoranti più vicini", "preparo l'elenco"). */
export const DOING_LINE = /^\s*(?:(?:s[iìí]|yes|ja|oui)[,.!\s]+)?(?:sto (?:cercando|preparando|controllando)|preparo|cerco|i'?m (?:searching|looking|preparing|checking)|i (?:am )?prepar\w*|ich (?:suche|bereite)|je (?:cherche|prépare))\b[^.!?]*[.!?]\s*/i;
