/**
 * BellBot's server: TypeScript, one process, no Python.
 *
 *   node src/server/src/index.ts          # http://127.0.0.1:8791
 *
 * Serves the portable web UI (`src/web-app`), answers the bridge method table, owns the visit's
 * durable state on pi-durable, and hosts the model routes until the concierge agent layer takes
 * `route`/`classify` over.
 */
import { config, roots } from "./config.ts";
import { openState } from "./durable/store.ts";
import { start } from "./http/server.ts";
import { log } from "./log.ts";
import { createGateway } from "./model/gateway.ts";
import { modelRoutes } from "./model/routes.ts";

const store = await openState(config.storePath);
const gateway = createGateway(config);
const server = await start(modelRoutes({ gateway, store, cfg: config, roots }), { context: {} });

log(`bellbot-server on ${server.url}  web root ${config.webRoot}`);
log(`  durable store  ${config.storePath}  pi-durable ${store.status().piDurable}  owns ${store.status().owns.join(", ")}`);
log(`  model endpoint ${config.modelBaseUrl}  key ${config.modelApiKey ? "set" : "MISSING (keyless allowed)"}`);
log(`  models         ${gateway.list().join(", ")}`);

let closing = false;
const shutdown = async (signal: string): Promise<void> => {
  if (closing) return;
  closing = true;
  log(`${signal}: closing`);
  try {
    await server.close();
  } catch (error) {
    log("server close failed:", error instanceof Error ? error.message : String(error));
  }
  try {
    await store.close();
  } catch (error) {
    log("store close failed:", error instanceof Error ? error.message : String(error));
  }
  process.exit(0);
};

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void shutdown(signal);
  });
}
