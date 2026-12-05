/** Everything the server reads from the environment, in one place. */
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type Config = {
  /** Where the page and its assets are served from. */
  readonly webRoot: string;
  /** The 3D lobby, served at `/robot-sim/` (dev_server.py's second STATIC_ROOT). */
  readonly robotSimRoot: string;
  /** `/render_lobby.png` → this file (dev_server.py ALIASES). */
  readonly lobbyImage: string;
  /** Public browser key for Google Maps; empty when the site has none (`/api/maps/config`). */
  readonly mapsBrowserKey: string;
  /**
   * Server key for the hosted Places API (New) and Routes API: the concierge's area tools and
   * `/api/maps/places`, `/api/maps/route`. Never sent to the page. Empty: the tools are not offered.
   */
  readonly mapsServerKey: string;
  /**
   * Who answers the area tools and the map sheet (`MAPS_PROVIDER`): "osm" (default) for OpenStreetMap
   * data and open-source services, no key; "google" for the Google Maps Platform with `mapsServerKey`.
   */
  readonly mapsProvider: "osm" | "google";
  readonly host: string;
  /**
   * When set (`BELLBOT_ACCESS_TOKEN`), every `/api/*` and `/durable/*` request must carry
   * `X-BellBot-Authorization: Bearer <token>`: the hosted server is on a public URL. Unset on a laptop.
   */
  readonly accessToken: string;
  readonly port: number;
  /** The SQLite file the durable store owns. */
  readonly storePath: string;

  /* ---- models: an OpenAI-compatible endpoint, the same shape dev_server.py talked to ---- */
  /** The endpoint right now: explicit, Keera when a key exists, otherwise the local model. */
  readonly modelBaseUrl: string;
  /**
   * The key, read live: Operator setup in a browser saves one into the .env and the running process
   * uses it on the next request (`config.modelApiKey` is a getter over the module's mutable value).
   */
  readonly modelApiKey: string;
  /** No key, no explicit endpoint, no explicit live URL: provision and start the local Apertus Mini. */
  readonly localLlm: boolean;
  /** The local server's OpenAI-compatible base URL (`BELLBOT_LIVE_LLM_URL`, default 8799). */
  readonly liveLlmUrl: string;
  readonly liveLlmPort: number;
  /** Constrain the router reply with a JSON schema (`response_format`), for the local model. */
  readonly routeSchema: boolean;
  /** Model id used when a request names none. */
  readonly defaultModel: string;
  /** Models the UI may offer. */
  readonly models: readonly string[];
  /** Ask for the prompt's JSON form instead of native tool calls (`DEV_ROUTE_JSON=1`). */
  readonly routeJsonForm: boolean;
  /** Model used by `/api/dev/route` when the request names none (`DEV_ROUTE_MODEL`). */
  readonly routeModel: string;
  /** Model used by `/api/dev/answer` (dev_server.py's ANSWER_MODEL): the Tier 1 live model. */
  readonly answerModel: string;

  /* ---- the live tiers (docs/voice-architecture.md, "The four tiers") ---- */
  /** Tier 1, on the model endpoint above: Keera's 8B with a key, the local Mini without. */
  readonly liveModel: string;
  /** Tier 2's JSON-schema call, same endpoint (`BELLBOT_DECISION_MODEL`). */
  readonly decisionModel: string;
  /** Tier 3, the big model: its own OpenAI-compatible endpoint, key and model. */
  readonly bigBaseUrl: string;
  readonly bigApiKey: string;
  readonly bigModel: string;
  /** Used when `bigModel` fails with a model error. */
  readonly bigFallbackModel: string;
  /** A delegation that has not answered within this is stopped and the fixed fallback line is spoken. */
  readonly bigBudgetMs: number;

  /* ---- the GPU endpoint: our own vLLM (DeepSeek on Daytona B300s), OpenAI-compatible ---- */
  /** `BELLBOT_GPU_LLM_URL`; empty: no GPU models. When set, every tier defaults to the first GPU model. */
  readonly gpuBaseUrl: string;
  readonly gpuApiKey: string;
  /** `BELLBOT_GPU_MODELS`, the served model names on the GPU endpoint (default `deepseek-v4.1-flash`). */
  readonly gpuModels: readonly string[];
  /** Where a model id is served: the GPU endpoint for a GPU model, the model endpoint otherwise. */
  endpointFor(id: string): { readonly baseUrl: string; readonly apiKey: string };

  /* ---- optional services, proxied until they are ported ---- */
  readonly ttsUrl: string | undefined;
  readonly sttUrl: string | undefined;
};

const env = (name: string): string | undefined => {
  const value = process.env[name];
  return value === undefined || value === "" ? undefined : value;
};

const KEERA_BASE = "https://gateway.keera.ch/api/v1";
export const GPU_MODEL_ID = "deepseek-v4.1-flash";
export const LIVE_MODEL_ID = "apertus-mini-1.5b";
const LOCAL_LLM_URL = "http://127.0.0.1:8799/v1";
export const KEERA_MODEL_IDS = [
  "apertus-v1-5-8b",
  "apertus-v1-5-70b",
  "apertus-v1-5-8b-thinking",
  "apertus-v1-5-70b-thinking",
] as const;

const number = (name: string, fallback: number): number => {
  const raw = env(name);
  const parsed = raw === undefined ? Number.NaN : Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
};

// fileURLToPath, not .pathname: a checkout under a folder with a space would otherwise serve 404s.
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

/**
 * The git-ignored `.env` at the repository root: the deployment file the operator's script writes
 * (LLM_API_KEY, LLM_BASE_URL) and the live units load through `EnvironmentFile=`. A plain
 * `node src/server/src/index.ts` reads it here, with Node's own parser (`KEY=value` lines,
 * `#` comments, optional quotes), so the file the operator writes is the file this process reads.
 *
 * Process environment wins: `loadEnvFile` never overwrites a variable that is already set, so
 * `LLM_API_KEY=... node ...` stays the override.
 */
const envFile = env("LLM_ENV_FILE") ?? env("BELLBOT_ENV_FILE") ?? path.join(repoRoot, ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);

/**
 * The key is mutable on purpose (Operator setup, in a browser) and read through a getter, so the
 * gateway and the orchestrator read the same value this process has *now*, not the one it started
 * with. Nothing logs it and no route returns it.
 */
let modelApiKey = env("LLM_API_KEY") ?? "";

/**
 * The model endpoint, in the order that keeps every existing setup working:
 *   1. an explicit `LLM_BASE_URL` (the live demo, `tools/e2e.sh`, a gateway) wins;
 *   2. `LLM_API_KEY` means Keera, whose 70B stays the delegation path;
 *   3. neither: the local Apertus Mini, which this server provisions and starts.
 * `BELLBOT_LIVE_LLM_URL` names the local endpoint without turning provisioning off.
 */
const configuredBase = env("LLM_BASE_URL");
const explicitBase = configuredBase === undefined ? undefined : configuredBase.replace(/\/+$/, "");
const liveUrl = (env("BELLBOT_LIVE_LLM_URL") ?? LOCAL_LLM_URL).replace(/\/+$/, "");
/** Which endpoint the getters below answer with; a saved key moves it, and removing it moves back. */
let keeraMode = modelApiKey !== "";
/** Only the default local endpoint is ours to start: another URL means someone else runs it. */
const startLocalLlm = explicitBase === undefined && env("BELLBOT_LIVE_LLM_URL") === undefined && !keeraMode;
/** The mode a route table was opened in decides JSON form and schema; those cannot change mid-open. */
const localStart = explicitBase === undefined && !keeraMode;

/** A path on the speech server, when BELLBOT_SPEECH_URL names one. */
function speechUrl(pathname: string): string | undefined {
  const base = env("BELLBOT_SPEECH_URL");
  return base === undefined ? undefined : base.replace(/\/+$/, "") + pathname;
}

/** The GPU endpoint (our vLLM). Set: the server switches every tier onto its first model. */
const gpuBase = env("BELLBOT_GPU_LLM_URL")?.replace(/\/+$/, "");
const gpuModels = gpuBase === undefined ? [] : (env("BELLBOT_GPU_MODELS") ?? GPU_MODEL_ID).split(",").map((id) => id.trim()).filter(Boolean);
const gpuDefault: string | undefined = gpuModels[0];

/** Swap the running key. Called by /api/operator/keera-key after the .env is written. */
export const setModelApiKey = (value: string): void => {
  modelApiKey = value;
  if (explicitBase === undefined) keeraMode = value !== "";
};

export const config: Config = {
  webRoot: env("BELLBOT_WEB_ROOT") ?? path.join(repoRoot, "src/web-app"),
  robotSimRoot: env("BELLBOT_ROBOT_SIM_ROOT") ?? path.join(repoRoot, "src/robot-sim"),
  lobbyImage: env("BELLBOT_LOBBY_IMAGE") ?? path.join(repoRoot, "src/robot-model/render_lobby.png"),
  mapsBrowserKey: env("GOOGLE_MAPS_BROWSER_KEY") ?? "",
  mapsServerKey: env("GOOGLE_MAPS_SERVER_KEY") ?? env("GOOGLE_MAPS_API_KEY") ?? "",
  mapsProvider: env("MAPS_PROVIDER") === "google" ? "google" : "osm",
  host: env("BELLBOT_HOST") ?? "127.0.0.1",
  accessToken: env("BELLBOT_ACCESS_TOKEN") ?? "",
  port: number("BELLBOT_PORT", 8791),
  storePath: env("BELLBOT_DURABLE_STORE") ?? path.join(repoRoot, "src/server/bellbot.sqlite"),

  get modelBaseUrl(): string {
    if (explicitBase !== undefined) return explicitBase;
    return keeraMode ? KEERA_BASE : liveUrl;
  },
  get modelApiKey(): string {
    return modelApiKey;
  },
  get localLlm(): boolean {
    return startLocalLlm;
  },
  liveLlmUrl: liveUrl,
  liveLlmPort: number("BELLBOT_LLM_PORT", 8799),
  routeSchema: localStart && env("BELLBOT_ROUTE_SCHEMA") !== "0",
  get defaultModel(): string {
    return env("BELLBOT_DEFAULT_MODEL") ?? gpuDefault ?? (keeraMode ? "apertus-v1-5-70b" : LIVE_MODEL_ID);
  },
  get models(): readonly string[] {
    const configured = env("BELLBOT_MODELS");
    // A keyless clone offers only the local model; the picker does not list endpoints it lacks.
    const fallback = keeraMode ? KEERA_MODEL_IDS.join(",") : LIVE_MODEL_ID;
    const listed = (configured ?? fallback).split(",").map((id) => id.trim()).filter(Boolean);
    // GPU models first: with a GPU endpoint they are the default, and the picker leads with them.
    return [...new Set([...gpuModels, ...listed])];
  },
  // A teammate with no key gets the JSON form for the 1.5B: it reads the route reliably there.
  routeJsonForm: env("DEV_ROUTE_JSON") === "1" || (localStart && env("DEV_ROUTE_JSON") === undefined),
  routeModel: env("DEV_ROUTE_MODEL") ?? "route-model",
  get answerModel(): string {
    return env("BELLBOT_ANSWER_MODEL") ?? config.liveModel;
  },
  get liveModel(): string {
    return env("BELLBOT_LIVE_MODEL") ?? gpuDefault ?? (keeraMode ? "apertus-v1-5-8b" : LIVE_MODEL_ID);
  },
  get decisionModel(): string {
    return env("BELLBOT_DECISION_MODEL") ?? config.liveModel;
  },
  get bigBaseUrl(): string {
    const named = env("BELLBOT_BIG_LLM_URL");
    if (named !== undefined) return named.replace(/\/+$/, "");
    return config.endpointFor(config.bigModel).baseUrl;
  },
  get bigApiKey(): string {
    return env("BELLBOT_BIG_API_KEY") ?? (env("BELLBOT_BIG_LLM_URL") !== undefined ? modelApiKey : config.endpointFor(config.bigModel).apiKey);
  },
  get bigModel(): string {
    return env("BELLBOT_BIG_MODEL") ?? gpuDefault ?? (keeraMode || env("BELLBOT_BIG_LLM_URL") !== undefined ? "apertus-v1-5-70b-thinking" : LIVE_MODEL_ID);
  },
  get bigFallbackModel(): string {
    return env("BELLBOT_BIG_FALLBACK_MODEL") ?? gpuDefault ?? (keeraMode || env("BELLBOT_BIG_LLM_URL") !== undefined ? "apertus-v1-5-70b" : LIVE_MODEL_ID);
  },
  bigBudgetMs: number("BELLBOT_BIG_BUDGET_MS", 45_000),

  gpuBaseUrl: gpuBase ?? "",
  gpuApiKey: env("BELLBOT_GPU_API_KEY") ?? "",
  gpuModels,
  endpointFor(id: string) {
    if (gpuBase !== undefined && gpuModels.includes(id)) return { baseUrl: gpuBase, apiKey: config.gpuApiKey };
    return { baseUrl: config.modelBaseUrl, apiKey: modelApiKey };
  },

  // BELLBOT_SPEECH_URL names the speech server (src/web-twin/server.py: Kokoro, Piper, Parakeet) once;
  // BELLBOT_TTS_URL / BELLBOT_STT_URL still point either service somewhere else.
  ttsUrl: env("BELLBOT_TTS_URL") ?? speechUrl("/api/tts"),
  sttUrl: env("BELLBOT_STT_URL") ?? speechUrl("/api/stt")
};

/** The served roots, in the shape `src/http/static.ts` wants. */
export const roots = {
  app: config.webRoot,
  robotSim: config.robotSimRoot,
  lobbyImage: config.lobbyImage
} as const;
