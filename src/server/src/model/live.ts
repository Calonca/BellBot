/**
 * Tier 1, the live model: a small local model (Apertus Mini on the dev box, the 8B on an iPad that fits
 * it) that answers the moment the turn ends and streams, one or two spoken clauses, straight into TTS.
 * It states only the facts it is handed; anything else is "Let me check." and the page hands the turn
 * to Tier 3 (the big model) off the audio path. See docs/voice-architecture.md, "The four tiers".
 *
 * Plain fetch against an OpenAI-compatible streaming endpoint (BELLBOT_LIVE_LLM_URL), with llama.cpp's
 * `cache_prompt` so the fixed system prompt is evaluated once per slot and reused.
 */
import { HOTEL_FACTS } from "../agent/orchestrator.ts";
import { log } from "../log.ts";

export const DELEGATE = "Let me check.";

export const LIVE_SYSTEM = "You are BellBot, the concierge robot at Maison du Rhin, Basel. Reply in ONE short spoken " +
  "sentence (two at most), plain text. Small talk: answer warmly. Questions answered by the facts below: " +
  "answer from them. Anything else (other facts, plans, recommendations, explanations, bookings): reply " +
  "exactly \"" + DELEGATE + "\" and nothing more.\n" + HOTEL_FACTS;

const LANGS: Readonly<Record<string, string>> = { de: "German", fr: "French", it: "Italian" };

export type LiveConfig = { readonly liveBaseUrl: string; readonly liveModel: string; readonly liveApiKey: string };

export async function* streamLive(cfg: LiveConfig, text: string, lang: string | undefined, signal?: AbortSignal): AsyncGenerator<string> {
  const name = lang === undefined ? undefined : LANGS[lang];
  const system = LIVE_SYSTEM + (name ? `\nThe guest speaks ${name}: answer in ${name}.` : "");
  const response = await fetch(cfg.liveBaseUrl + "/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(cfg.liveApiKey ? { Authorization: "Bearer " + cfg.liveApiKey } : {}) },
    body: JSON.stringify({
      model: cfg.liveModel,
      stream: true,
      temperature: 0.3,
      max_tokens: 48,
      cache_prompt: true,
      stop: ["\n"],
      messages: [{ role: "system", content: system }, { role: "user", content: text }]
    }),
    ...(signal === undefined ? {} : { signal })
  });
  if (!response.ok || !response.body) throw new Error(`live model: HTTP ${response.status}`);
  const decoder = new TextDecoder();
  const reader = response.body.getReader();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const raw of lines) {
        const line = raw.trim();
        if (!line.startsWith("data:") || line.endsWith("[DONE]")) continue;
        try {
          const piece = JSON.parse(line.slice(5)).choices?.[0]?.delta?.content;
          if (typeof piece === "string" && piece.length > 0) yield piece;
        } catch { /* a keep-alive or a partial line */ }
      }
    }
  } catch (error) {
    if ((error as { name?: string })?.name !== "AbortError") log("live stream:", error instanceof Error ? error.message : String(error));
  } finally {
    reader.releaseLock();
  }
}
