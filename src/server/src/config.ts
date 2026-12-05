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
  /** Model used by `/api/dev/answer` (dev_server.py's ANSWER_MODEL). */
  readonly answerModel: string;

  /* ---- optional services, proxied until they are ported ---- */
  readonly ttsUrl: string | undefined;
  readonly sttUrl: string | undefined;
};

const env = (name: string): string | undefined => {
  const value = process.env[name];
  return value === undefined || value === "" ? undefined : value;
};

const KEERA_BASE = "https://gateway.keera.ch/api/v1";
const LOCAL_LLM_URL = "http://127.0.0.1:8799/v1";
const LOCAL_LLM_MODEL = "apertus-mini-1.5b";

const number = (name: string, fallback: number): number => {
  const raw = env(name);
  const parsed = raw === undefined ? Number.NaN : Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
};

// fileURLToPath, not .pathname: a checkout under a folder with a space would otherwise serve 404s.
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

/**
 * The model endpoint, in the order that keeps every existing setup working:
 *   1. an explicit `LLM_BASE_URL` (the live demo, `tools/e2e.sh`, a gateway) wins;
 *   2. `LLM_API_KEY` means Keera, whose 70B stays the delegation path;
 *   3. neither: the local Apertus Mini, which this server provisions and starts.
 * `BELLBOT_LIVE_LLM_URL` names the local endpoint without turning provisioning off.
 */
const liveLlm = (() => {
  const explicit = env("LLM_BASE_URL");
  const key = env("LLM_API_KEY");
  const liveUrl = (env("BELLBOT_LIVE_LLM_URL") ?? LOCAL_LLM_URL).replace(/\/+$/, "");
  const local = explicit === undefined && key === undefined;
  return {
    base: (explicit ?? (local ? liveUrl : KEERA_BASE)).replace(/\/+$/, ""),
    local,
    liveUrl,
    // Only the default endpoint is ours to start: another URL means someone else runs it.
    start: local && env("BELLBOT_LIVE_LLM_URL") === undefined,
    key: key ?? ""
  };
})();

const liveLlmSettings = () => ({
  modelBaseUrl: liveLlm.base,
  modelApiKey: liveLlm.key,
  // A teammate with no key gets the local model as the only offer, and the router asks it for JSON:
  // the 1.5B answers the route schema reliably where native tool calls are a coin flip.
  localLlm: liveLlm.start,
  liveLlmUrl: liveLlm.liveUrl,
  liveLlmPort: number("BELLBOT_LLM_PORT", 8799),
  routeSchema: liveLlm.local && env("BELLBOT_ROUTE_SCHEMA") !== "0",
  defaultModel: env("BELLBOT_DEFAULT_MODEL") ?? (liveLlm.local ? LOCAL_LLM_MODEL : "apertus-v1-5-70b"),
  models: (env("BELLBOT_MODELS") ?? (liveLlm.local
    ? LOCAL_LLM_MODEL
    : "apertus-v1-5-8b,apertus-v1-5-70b,apertus-v1-5-8b-thinking,apertus-v1-5-70b-thinking"))
    .split(",").map((id) => id.trim()).filter(Boolean),
  routeJsonForm: env("DEV_ROUTE_JSON") === "1" || (liveLlm.local && env("DEV_ROUTE_JSON") === undefined),
  answerModel: env("BELLBOT_ANSWER_MODEL") ?? (liveLlm.local ? LOCAL_LLM_MODEL : "apertus-v1-5-70b")
});

export const config: Config = {
  webRoot: env("BELLBOT_WEB_ROOT") ?? path.join(repoRoot, "src/web-app"),
  robotSimRoot: env("BELLBOT_ROBOT_SIM_ROOT") ?? path.join(repoRoot, "src/robot-sim"),
  lobbyImage: env("BELLBOT_LOBBY_IMAGE") ?? path.join(repoRoot, "src/robot-model/render_lobby.png"),
  mapsBrowserKey: env("GOOGLE_MAPS_BROWSER_KEY") ?? "",
  host: env("BELLBOT_HOST") ?? "127.0.0.1",
  port: number("BELLBOT_PORT", 8791),
  storePath: env("BELLBOT_DURABLE_STORE") ?? path.join(repoRoot, "src/server/bellbot.sqlite"),

  ...liveLlmSettings(),
  routeModel: env("DEV_ROUTE_MODEL") ?? "route-model",

  ttsUrl: env("BELLBOT_TTS_URL"),
  sttUrl: env("BELLBOT_STT_URL")
};

/** The served roots, in the shape `src/http/static.ts` wants. */
export const roots = {
  app: config.webRoot,
  robotSim: config.robotSimRoot,
  lobbyImage: config.lobbyImage
} as const;
