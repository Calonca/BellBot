/** Everything the server reads from the environment, in one place. */

export type Config = {
  /** Where the page and its assets are served from. */
  readonly webRoot: string;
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
  /** Ask for the prompt's JSON form instead of native tool calls (a llama-server without tools). */
  readonly routeJsonForm: boolean;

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

const repoRoot = new URL("../../..", import.meta.url).pathname;

export const config: Config = {
  webRoot: env("BELLBOT_WEB_ROOT") ?? repoRoot + "src/web-app",
  host: env("BELLBOT_HOST") ?? "127.0.0.1",
  port: number("BELLBOT_PORT", 8791),
  storePath: env("BELLBOT_DURABLE_STORE") ?? repoRoot + "src/server/bellbot.sqlite",

  modelBaseUrl: (env("LLM_BASE_URL") ?? "https://gateway.keera.ch/api/v1").replace(/\/+$/, ""),
  modelApiKey: env("LLM_API_KEY") ?? "",
  defaultModel: env("BELLBOT_DEFAULT_MODEL") ?? "apertus-v1-5-70b",
  models: (env("BELLBOT_MODELS") ?? "apertus-v1-5-8b,apertus-v1-5-70b,apertus-v1-5-8b-thinking,apertus-v1-5-70b-thinking")
    .split(",").map((id) => id.trim()).filter(Boolean),
  routeJsonForm: env("DEV_ROUTE_JSON") === "1",

  ttsUrl: env("BELLBOT_TTS_URL"),
  sttUrl: env("BELLBOT_STT_URL")
};
