/**
 * BellBot's server: TypeScript, one process, no Python.
 *
 *   cd src/server && pnpm install && node src/index.ts     # http://127.0.0.1:8791
 *
 * Serves the portable web UI (`src/web-app`), answers the bridge method table, owns the visit's
 * durable state on pi-durable, and runs the concierge as a pi-durable Harness over the same SQLite
 * file. This is the only way the demo runs: `src/web-app/dev_server.py` and `src/web-durable/` are
 * gone.
 */
import { createApp } from "./app.ts";
import { log } from "./log.ts";

const app = await createApp();
const server = await app.start();

log(`bellbot-server on ${server.url}  web root ${app.cfg.webRoot}`);
log(`  durable store  ${app.cfg.storePath}  pi-durable ${app.store.status().piDurable}  owns ${app.store.status().owns.join(", ")}`);
log(`  concierge      Harness over the same session: route/classify/answer`);
log(`  model endpoint ${app.cfg.modelBaseUrl}  key ${app.cfg.modelApiKey ? "set" : "MISSING (keyless allowed)"}`);
if (app.cfg.localLlm) log(`  live model     provisioned and started here on ${app.localLlm.url}`);
log(`  models         ${app.gateway.list().join(", ")}`);
log(`  live tiers     live ${app.cfg.answerModel} · decision ${app.cfg.decisionModel} · big ${app.cfg.bigModel} (fallback ${app.cfg.bigFallbackModel}) at ${app.cfg.bigBaseUrl}, durable jobs`);

let closing = false;
const shutdown = async (signal: string): Promise<void> => {
  if (closing) return;
  closing = true;
  log(`${signal}: closing`);
  await app.close();
  process.exit(0);
};

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void shutdown(signal);
  });
}
