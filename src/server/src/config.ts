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
  readonly host: string;
  readonly port: number;
  /** The SQLite file the durable store owns. */
  readonly storePath: string;

  /* ---- models: an OpenAI-compatible endpoint, the same shape dev_server.py talked to ---- */
  readonly modelBaseUrl: string;
  /**
   * The key, read live: Operator setup in a browser saves one into the .env and the running process
   * uses it on the next request (`config.modelApiKey` is a getter over the module's mutable value).
   */
  readonly modelApiKey: string;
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

/** Swap the running key. Called by /api/operator/keera-key after the .env is written. */
export const setModelApiKey = (value: string): void => {
  modelApiKey = value;
};

export const config: Config = {
  webRoot: env("BELLBOT_WEB_ROOT") ?? path.join(repoRoot, "src/web-app"),
  robotSimRoot: env("BELLBOT_ROBOT_SIM_ROOT") ?? path.join(repoRoot, "src/robot-sim"),
  lobbyImage: env("BELLBOT_LOBBY_IMAGE") ?? path.join(repoRoot, "src/robot-model/render_lobby.png"),
  mapsBrowserKey: env("GOOGLE_MAPS_BROWSER_KEY") ?? "",
  host: env("BELLBOT_HOST") ?? "127.0.0.1",
  port: number("BELLBOT_PORT", 8791),
  storePath: env("BELLBOT_DURABLE_STORE") ?? path.join(repoRoot, "src/server/bellbot.sqlite"),

  modelBaseUrl: (env("LLM_BASE_URL") ?? "https://gateway.keera.ch/api/v1").replace(/\/+$/, ""),
  get modelApiKey(): string {
    return modelApiKey;
  },
  defaultModel: env("BELLBOT_DEFAULT_MODEL") ?? "apertus-v1-5-70b",
  models: (env("BELLBOT_MODELS") ?? "apertus-v1-5-8b,apertus-v1-5-70b,apertus-v1-5-8b-thinking,apertus-v1-5-70b-thinking")
    .split(",").map((id) => id.trim()).filter(Boolean),
  routeJsonForm: env("DEV_ROUTE_JSON") === "1",
  routeModel: env("DEV_ROUTE_MODEL") ?? "route-model",
  answerModel: env("BELLBOT_ANSWER_MODEL") ?? "apertus-v1-5-70b",

  ttsUrl: env("BELLBOT_TTS_URL"),
  sttUrl: env("BELLBOT_STT_URL")
};

/** The served roots, in the shape `src/http/static.ts` wants. */
export const roots = {
  app: config.webRoot,
  robotSim: config.robotSimRoot,
  lobbyImage: config.lobbyImage
} as const;
