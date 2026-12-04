/**
 * BellBot's server: TypeScript, one process, no Python.
 *
 *   node src/server/src/index.ts          # http://127.0.0.1:8791
 *
 * Serves the portable web UI (`src/web-app`), answers the bridge method table, owns the visit's
 * durable state on pi-durable, and runs the concierge as a pi-durable Harness.
 */
import { config } from "./config.ts";
import { log } from "./log.ts";
import { start } from "./http/server.ts";

const routes = [] as const;

const server = await start(routes, { context: {} });
log(`bellbot-server on ${server.url}  web root ${config.webRoot}`);
log(`  durable store  ${config.storePath}`);
log(`  model endpoint ${config.modelBaseUrl}  key ${config.modelApiKey ? "set" : "MISSING"}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void server.close().then(() => process.exit(0));
  });
}
