/**
 * The model gateway: one OpenAI-compatible endpoint, expressed as a pi-ai provider.
 *
 * dev_server.py hand-built every request body. Here the endpoint is a provider (`createProvider` +
 * `setProvider`), so the routes speak pi-ai's context and receive a normalized AssistantMessage.
 * Two things pi-ai cannot express are plain `fetch`, and say so where they are:
 *   - `/api/dev/answer` streams raw text deltas before headers are committed (below);
 *   - `/api/dev/models` ports KeeraClient's chat-model filter over the raw catalog (below).
 *
 * Keyless is allowed: a local llama-server needs no key, and pi-ai's OpenAI client refuses to be
 * constructed without one, so the literal "unused" is sent and ignored by such servers.
 */
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { createModels, createProvider, type MutableModels } from "@earendil-works/pi-ai/models";
import type { AssistantMessage, Model, Tool } from "@earendil-works/pi-ai";
import { config, type Config } from "../config.ts";
import { log } from "../log.ts";

export const PROVIDER_ID = "bellbot";
/** The BellBot-tuned 8B's llama-server (`config.tunedLlmUrl`): its own provider, keyless. */
const TUNED_PROVIDER_ID = "bellbot-tuned";
export const MODEL_ID = /^[!-~]{1,128}$/;
const OFFLINE = "The Internet connection appears to be offline.";

/** A provider or transport failure, carrying the text dev_server.py showed the dev panel. */
export class GatewayError extends Error {
  readonly code: "keera" | "invalid";
  constructor(message: string, code: "keera" | "invalid" = "keera") {
    super(message);
    this.name = "GatewayError";
    this.code = code;
  }
}

/** What the model routes decode: the provider's finish reason, verbatim, and its message. */
export type RawReply = {
  readonly role: string;
  readonly finish: string | undefined;
  readonly content: string;
  /** Tool calls with their parsed arguments; `argumentsError` is set when the text was not an object. */
  readonly toolCalls: readonly { readonly name: string; readonly fields: unknown; readonly argumentsError?: string }[];
  readonly functionCall: unknown;
};

export type ChatMessage = { readonly role: "user" | "assistant"; readonly text: string };

export type ChatRequest = {
  readonly model: string;
  readonly system?: string;
  readonly messages: readonly ChatMessage[];
  readonly tools?: readonly Tool[];
  readonly toolChoice?: "required";
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly signal?: AbortSignal;
};

export type ModelEntry = {
  readonly id: string;
  readonly name: string;
  readonly reasoning: boolean;
};

/** Whether `id` is the tuned model on its own server rather than an id on the model endpoint. */
const isTuned = (cfg: Config, id: string): boolean => cfg.tunedLlmUrl !== undefined && id === cfg.tunedModel;

const modelEntry = (cfg: Config, id: string): Model<"openai-completions"> => ({
  id,
  name: id,
  api: "openai-completions",
  provider: isTuned(cfg, id) ? TUNED_PROVIDER_ID : PROVIDER_ID,
  // Read per request: a key saved in Operator setup moves the endpoint to Keera without a restart.
  get baseUrl(): string { return isTuned(cfg, id) ? cfg.tunedLlmUrl ?? cfg.modelBaseUrl : cfg.modelBaseUrl; },
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 8192,
  reasoning: /thinking/i.test(id),
  // The Python routes sent a plain function schema; no `strict` flag, which some local servers reject.
  compat: { supportsStrictMode: false }
});

/** dev_server.py's catalog filter: chat models only, sorted, no local ids. */
const NON_CHAT = new Set([
  "embed", "embedding", "embeddings", "rerank", "reranker", "transcribe", "transcription",
  "whisper", "bge", "minilm"
]);
const NON_CHAT_NAMES = [
  "mini_lm_l12_v2", "voxtral-mini-3b", "voxtral mini 3b", "inference-granite-emb-278m",
  "inference-flix-swissgerman-full", "flix swiss german"
];

export const catalogModels = (data: unknown): string[] => {
  const entries = (data as { data?: unknown })?.data;
  if (!Array.isArray(entries)) return [];
  const out = new Set<string>();
  for (const entry of entries as Record<string, unknown>[]) {
    const id = typeof entry?.id === "string" ? entry.id : "";
    const kind = entry?.kind;
    let chat: boolean;
    if (kind !== undefined && kind !== null) {
      chat = kind === "chat" || kind === "router";
    } else if (entry?.destinations !== undefined && entry?.destinations !== null) {
      chat = true;
    } else {
      const display = typeof entry?.display_name === "string" ? entry.display_name : "";
      const names = (id + " " + display).toLowerCase();
      const words = new Set(names.split(/[^a-z0-9]+/).filter(Boolean));
      chat = ![...words].some((word) => NON_CHAT.has(word)) && !NON_CHAT_NAMES.some((name) => names.includes(name));
    }
    if (chat && MODEL_ID.test(id) && !id.startsWith("local-")) out.add(id);
  }
  return [...out].sort();
};

/** What a rejection shows: HTTP status, offline, or the server's own sentence. */
const failureText = (raw: string): string => {
  // urllib raised "HTTP 401: ...", pi-ai's client throws "401: ...": both are a status, not a sentence.
  const http = /HTTP\s*(\d{3})/.exec(raw) ?? /^\s*(\d{3})\s*:/.exec(raw);
  if (http) return `Keera returned HTTP ${http[1]}.`;
  if (/network|fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|getaddrinfo|socket|connect/i.test(raw)) return OFFLINE;
  if (/invalid response|too large/i.test(raw)) return raw;
  return raw || "Keera returned an invalid response.";
};

const textOf = (message: AssistantMessage): string =>
  message.content
    .filter((block): block is Extract<AssistantMessage["content"][number], { type: "text" }> => block.type === "text")
    .map((block) => block.text)
    .join("");

const finishOf = (message: AssistantMessage): string | undefined => {
  if (message.rawStopReason) return message.rawStopReason;
  switch (message.stopReason) {
    case "toolUse":
      return "tool_calls";
    case "stop":
      return "stop";
    case "length":
      return "length";
    case "error":
      return "error";
    default:
      return message.stopReason;
  }
};

const toReply = (message: AssistantMessage): RawReply => ({
  role: message.role,
  finish: finishOf(message),
  content: textOf(message),
  toolCalls: message.content
    .filter((block): block is Extract<AssistantMessage["content"][number], { type: "toolCall" }> => block.type === "toolCall")
    .map((block) => ({ name: block.name, fields: block.arguments, ...(block.argumentsError ? { argumentsError: block.argumentsError } : {}) })),
  // The legacy `function_call` envelope is normalized into a tool call by pi-ai, so it never appears.
  functionCall: undefined
});

export type Gateway = {
  readonly models: MutableModels;
  readonly provider: ReturnType<typeof createProvider<"openai-completions">>;
  /** The configured ids the UI may offer (BRIDGE.md `models.list`). */
  list(): string[];
  /** A model for `id`, known or not: dev_server.py accepted any syntactically valid id. */
  modelFor(id: string): Model<"openai-completions">;
  /** One completion, normalized to the fields the strict decoders in ./routes.ts need. */
  chat(request: ChatRequest): Promise<RawReply>;
  /** The endpoint's own catalog, filtered as KeeraClient.models(from:) did. */
  catalog(): Promise<string[]>;
  /** Free-form answer text deltas. Plain fetch: see the header. */
  streamAnswer(request: { system: string; messages: ChatMessage[]; model: string; temperature?: number; maxTokens?: number; signal?: AbortSignal }): AsyncGenerator<string>;
};

export const createGateway = (cfg: Config = config): Gateway => {
  const models = createModels();
  // Read per request, not captured: the operator can save a key while this process runs.
  const key = (): string => cfg.modelApiKey;
  const provider = createProvider<"openai-completions">({
    id: PROVIDER_ID,
    name: "BellBot models",
    baseUrl: cfg.modelBaseUrl,
    models: cfg.models.filter((id) => !isTuned(cfg, id)).map((id) => modelEntry(cfg, id)),
    api: openAICompletionsApi(),
    auth: {
      apiKey: {
        name: "BellBot model endpoint",
        resolve: async () => ({
          auth: { apiKey: key() || "unused" },
          source: key() ? "LLM_API_KEY" : "keyless"
        })
      }
    }
  });
  models.setProvider(provider);
  const tunedUrl = cfg.tunedLlmUrl;
  const tuned = tunedUrl === undefined ? undefined : createProvider<"openai-completions">({
    id: TUNED_PROVIDER_ID,
    name: "BellBot-tuned Apertus 8B",
    baseUrl: tunedUrl,
    models: [modelEntry(cfg, cfg.tunedModel)],
    api: openAICompletionsApi(),
    auth: { apiKey: { name: "none", resolve: async () => ({ auth: { apiKey: "unused" }, source: "keyless" }) } }
  });
  if (tuned) models.setProvider(tuned);

  const template = modelEntry(cfg, cfg.models.find((id) => !isTuned(cfg, id)) ?? cfg.defaultModel);
  const modelFor = (id: string): Model<"openai-completions"> => {
    const known = [...provider.getModels(), ...(tuned?.getModels() ?? [])].find((model) => model.id === id);
    return known ?? { ...template, id, name: id };
  };

  const headers = (): Record<string, string> =>
    key() ? { Authorization: "Bearer " + key(), "Content-Type": "application/json" } : { "Content-Type": "application/json" };

  const chat = async (request: ChatRequest): Promise<RawReply> => {
    const model = modelFor(request.model);
    // The model routes here send user turns only; an assistant turn has no place in a one-shot decode.
    const messages = request.messages.map((message) => ({
      role: "user" as const,
      content: message.text,
      timestamp: Date.now()
    }));
    let message: AssistantMessage;
    try {
      message = await models.complete(
        model,
        {
          ...(request.system === undefined ? {} : { systemPrompt: request.system }),
          messages,
          ...(request.tools === undefined ? {} : { tools: [...request.tools] })
        },
        {
          ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
          ...(request.maxTokens === undefined ? {} : { maxTokens: request.maxTokens }),
          ...(request.toolChoice === undefined ? {} : { toolChoice: request.toolChoice }),
          ...(request.signal === undefined ? {} : { signal: request.signal })
        }
      );
    } catch (error) {
      throw new GatewayError(failureText(error instanceof Error ? error.message : String(error)));
    }
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      throw new GatewayError(failureText(message.errorMessage ?? "invalid response"));
    }
    return toReply(message);
  };

  const catalog = async (): Promise<string[]> => {
    let response: Response;
    try {
      response = await fetch(cfg.modelBaseUrl + "/models", {
        headers: key() ? { Authorization: "Bearer " + key() } : {},
        signal: AbortSignal.timeout(15_000)
      });
    } catch (error) {
      throw new GatewayError(/network|fetch failed|ECONN|ENOTFOUND|getaddrinfo/i.test(String(error)) ? OFFLINE : failureText(String(error)));
    }
    if (!response.ok) throw new GatewayError(`Keera returned HTTP ${response.status}.`);
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      throw new GatewayError("Keera returned an invalid response.");
    }
    return catalogModels(data);
  };

  /**
   * Plain fetch, not pi-ai: the page consumes raw text chunks while Apertus writes, and the Python
   * route committed `text/plain` headers only after the upstream connection opened. pi-ai's stream
   * normalizes deltas into an event protocol and only surfaces connection errors after the response
   * has started, so it cannot answer 502 before the first byte.
   */
  async function* streamAnswer(request: {
    system: string;
    messages: ChatMessage[];
    model: string;
    temperature?: number;
    maxTokens?: number;
    signal?: AbortSignal;
  }): AsyncGenerator<string> {
    let response: Response;
    try {
      const tunedId = isTuned(cfg, request.model);
      response = await fetch((tunedId ? cfg.tunedLlmUrl : cfg.modelBaseUrl) + "/chat/completions", {
        method: "POST",
        headers: tunedId ? { "Content-Type": "application/json" } : headers(),
        body: JSON.stringify({
          model: request.model,
          stream: true,
          temperature: request.temperature ?? 0.3,
          max_tokens: request.maxTokens ?? 160,
          messages: [
            { role: "system", content: request.system },
            ...request.messages.map((message) => ({ role: message.role, content: message.text }))
          ]
        }),
        ...(request.signal === undefined ? {} : { signal: request.signal })
      });
    } catch (error) {
      log("keera stream:", error instanceof Error ? error.message : String(error));
      throw new GatewayError("Keera couldn’t answer right now.");
    }
    if (!response.ok || !response.body) {
      log("keera stream: HTTP", response.status);
      throw new GatewayError("Keera couldn’t answer right now.");
    }
    const decoder = new TextDecoder();
    let buffer = "";
    const reader = response.body.getReader();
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
          let delta: { choices?: { delta?: { content?: unknown } }[] };
          try {
            delta = JSON.parse(line.slice(5));
          } catch {
            continue;
          }
          const piece = delta.choices?.[0]?.delta?.content;
          if (typeof piece === "string" && piece.length > 0) yield piece;
        }
      }
    } catch (error) {
      if ((error as { name?: string })?.name === "AbortError") return;
      log("keera stream:", error instanceof Error ? error.message : String(error));
    } finally {
      reader.releaseLock();
    }
  }

  return {
    models,
    provider,
    list: () => [...provider.getModels(), ...(tuned?.getModels() ?? [])].map((model) => model.id),
    modelFor,
    chat,
    catalog,
    streamAnswer
  };
};
