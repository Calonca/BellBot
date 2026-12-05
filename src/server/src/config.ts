/** Everything the server reads from the environment, in one place. */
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
  readonly host: string;
  readonly port: number;
  /** The SQLite file the durable store owns. */
  readonly storePath: string;

  /* ---- models: an OpenAI-compatible endpoint, the same shape dev_server.py talked to ---- */
  readonly modelBaseUrl: string;
  readonly modelApiKey: string;
  /** Model id used when a request names none. */
  readonly defaultModel: string;
  /** Models the UI may offer. */
  readonly models: readonly string[];
  /** Ask for the prompt's JSON form instead of native tool calls (`DEV_ROUTE_JSON=1`). */
  readonly routeJsonForm: boolean;
  /** Model used by `/api/dev/route` when the request names none (`DEV_ROUTE_MODEL`). */
  readonly routeModel: string;
  /** Tier 3, the big model: `/api/dev/answer` with `tier: "big"`, off the audio path (dev_server.py's ANSWER_MODEL). */
  readonly answerModel: string;
  /** Tier 1, the live model on the hot path: a small local OpenAI-compatible streaming endpoint (Apertus Mini). */
  readonly liveBaseUrl: string;
  readonly liveModel: string;
  readonly liveApiKey: string;

  /* ---- optional services, proxied until they are ported ---- */
  readonly ttsUrl: string | undefined;
  readonly sttUrl: string | undefined;
};

const env = (name: string): string | undefined => {
  const value = process.env[name];
  return value === undefined || value === "" ? undefined : value;
};

const number = (name: string, fallback: number): number => {
  const raw = env(name);
  const parsed = raw === undefined ? Number.NaN : Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
};

// fileURLToPath, not .pathname: a checkout under a folder with a space would otherwise serve 404s.
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

export const config: Config = {
  webRoot: env("BELLBOT_WEB_ROOT") ?? path.join(repoRoot, "src/web-app"),
  robotSimRoot: env("BELLBOT_ROBOT_SIM_ROOT") ?? path.join(repoRoot, "src/robot-sim"),
  lobbyImage: env("BELLBOT_LOBBY_IMAGE") ?? path.join(repoRoot, "src/robot-model/render_lobby.png"),
  mapsBrowserKey: env("GOOGLE_MAPS_BROWSER_KEY") ?? "",
  host: env("BELLBOT_HOST") ?? "127.0.0.1",
  port: number("BELLBOT_PORT", 8791),
  storePath: env("BELLBOT_DURABLE_STORE") ?? path.join(repoRoot, "src/server/bellbot.sqlite"),

  modelBaseUrl: (env("LLM_BASE_URL") ?? "https://gateway.keera.ch/api/v1").replace(/\/+$/, ""),
  modelApiKey: env("LLM_API_KEY") ?? "",
  defaultModel: env("BELLBOT_DEFAULT_MODEL") ?? "apertus-v1-5-70b",
  models: (env("BELLBOT_MODELS") ?? "apertus-v1-5-8b,apertus-v1-5-70b,apertus-v1-5-8b-thinking,apertus-v1-5-70b-thinking")
    .split(",").map((id) => id.trim()).filter(Boolean),
  routeJsonForm: env("DEV_ROUTE_JSON") === "1",
  routeModel: env("DEV_ROUTE_MODEL") ?? "route-model",
  answerModel: env("BELLBOT_ANSWER_MODEL") ?? "apertus-v1-5-70b",
  // Never the 70B: the live model answers within the turn. Unset, it falls back to the local llama-server
  // the twin provisions on 8796 (voice_setup), not to the cloud.
  liveBaseUrl: (env("BELLBOT_LIVE_LLM_URL") ?? "http://127.0.0.1:8796/v1").replace(/\/+$/, ""),
  liveModel: env("BELLBOT_LIVE_MODEL") ?? "apertus-mini",
  liveApiKey: env("BELLBOT_LIVE_LLM_KEY") ?? "",

  ttsUrl: env("BELLBOT_TTS_URL"),
  sttUrl: env("BELLBOT_STT_URL")
};

/** The served roots, in the shape `src/http/static.ts` wants. */
export const roots = {
  app: config.webRoot,
  robotSim: config.robotSimRoot,
  lobbyImage: config.lobbyImage
} as const;
