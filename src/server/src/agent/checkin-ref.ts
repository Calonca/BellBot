/**
 * Check-in step 1 (booking code or name), labelled by the decision model, with the guest directory as state.
 *
 * The model classifies the guest's words into a closed result, given the step and the directory as state: a
 * booking code, a directory name, spelled letters/digits, side talk or unclear. The page then looks it up
 * deterministically (exact, then fuzzy with a confirmation). No keyword or regex rules decide the step.
 */
import type { Endpoint } from "./tiers.ts";

export const CHECKIN_REF_KINDS = ["code", "name", "spelled", "side", "unclear"] as const;
export type CheckinRefKind = (typeof CHECKIN_REF_KINDS)[number];
export type DirectoryEntry = { reference: string; guestName: string };

export const CHECKIN_REF_SCHEMA = {
  type: "object",
  properties: { kind: { type: "string", enum: [...CHECKIN_REF_KINDS] }, value: { type: "string", maxLength: 40 } },
  required: ["kind", "value"],
  additionalProperties: false,
} as const;

export const CHECKIN_REF_SYSTEM = "A hotel kiosk robot, BellBot, is checking a guest in. It just asked: \"What's your booking code, or your name?\" " +
  "You read one speech segment from the microphone (speech recognition, often garbled, may contain several sentences and talk to other people) and label what the guest gave as the answer. Reply with JSON only.\n" +
  "kind = code: the segment gives a booking code; value = the code as written in the directory when it matches one, else as heard (e.g. \"ML-2048\", \"ML 3176\", \"2048\"). " +
  "kind = name: the guest gives their name or a booking code that is a word; value = the directory name or code it matches (allow for speech recognition variants: \"Alvis\" may be heard as \"Elvis\", \"Alvies\", \"ALVIS\"), else the name as heard. " +
  "kind = spelled: the guest spells letters or digits one by one (\"A L V I S\", \"A-L-V-I-S\", \"M L 2 0 4 8\"); value = the letters and digits joined, no spaces (\"ALVIS\"). " +
  "kind = side: nothing in the segment answers the question (talk to someone else, remarks). kind = unclear: an answer was attempted but no code or name can be read from it. For side and unclear value is empty.\n" +
  "When the segment mixes side talk with an answer, the answer wins: \"No yeah, it doesn't matter, just say something. Okay my checking code is ALVIS\" is name ALVIS (or code, when ALVIS is a directory code). " +
  "\"It's Alvis.\" is name. \"My name is Noa Keller\" is name Noa Keller. \"Mein Name ist Alex Morgan\" is name. \"Der Code ist M L 2 0 4 8\" is spelled ML2048. \"We need to add him as a guest first\" is side. \"You know, I know\" is side.";

/** The directory as state for the model: names and codes only. */
export const directoryState = (dir: readonly DirectoryEntry[]): string =>
  dir.length ? `\nDirectory (booking code: guest name): ${dir.slice(0, 60).map((d) => `${d.reference}: ${d.guestName}`).join("; ")}.` : "\nDirectory: empty.";

const headers = (ep: Endpoint): Record<string, string> => ({
  "Content-Type": "application/json",
  ...(ep.apiKey ? { Authorization: `Bearer ${ep.apiKey}` } : {}),
});

/** One grammar-constrained call: `{kind, value}` under a JSON schema, temperature 0. */
export const modelCheckinRef = async (ep: Endpoint, text: string, dir: readonly DirectoryEntry[], signal?: AbortSignal): Promise<{ kind: CheckinRefKind; value: string }> => {
  const response = await fetch(`${ep.baseUrl}/chat/completions`, {
    method: "POST",
    headers: headers(ep),
    body: JSON.stringify({
      model: ep.model,
      messages: [{ role: "system", content: CHECKIN_REF_SYSTEM + directoryState(dir) }, { role: "user", content: text }],
      max_tokens: 40,
      temperature: 0,
      response_format: { type: "json_schema", json_schema: { name: "checkin_reference", strict: true, schema: CHECKIN_REF_SCHEMA } },
    }),
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) throw new Error(`decision endpoint answered ${response.status}`);
  const body = await response.json() as { choices?: { message?: { content?: string } }[] };
  const parsed = JSON.parse(body.choices?.[0]?.message?.content ?? "{}") as { kind?: unknown; value?: unknown };
  if (!CHECKIN_REF_KINDS.includes(parsed.kind as CheckinRefKind)) throw new Error("checkin reference outside the schema");
  const kind = parsed.kind as CheckinRefKind;
  const value = kind === "side" || kind === "unclear" ? "" : typeof parsed.value === "string" ? parsed.value.trim().slice(0, 40) : "";
  return { kind: value || kind === "side" || kind === "unclear" ? kind : "unclear", value };
};

