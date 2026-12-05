/**
 * One demo server, composed once: the durable store and the concierge share **one** pi-durable
 * Session on **one** SQLite file, and the route table is built over them.
 *
 * Why one Session and not two: a Session is the thing that caches the documents it reads, so two
 * Sessions over the same file would each answer from their own stale cache. The concierge's Harness
 * *is* a Session, so it opens the file and the store attaches to it; the Harness closes both.
 *
 * The agent work that a request can wait for is bounded by the Harness's own scheduling. `close()`
 * shuts the HTTP surface first, then the Harness, which joins its tasks and closes the storage.
 */
import { config, roots as defaultRoots, type Config } from "./config.ts";
import { DurableStore } from "./durable/store.ts";
import { start, type Route, type Started } from "./http/server.ts";
import { log, trace } from "./log.ts";
import { compactUtilities, sqliteShredder } from "./durable/retention.ts";
import { createGateway, type Gateway } from "./model/gateway.ts";
import { startLocalLlm, type LocalLlm } from "./model/local-llm.ts";
import { modelRoutes } from "./model/routes.ts";
import { operatorRoutes } from "./operator/routes.ts";
import type { WebRoots } from "./http/static.ts";
import { openOrchestrator, type Orchestrator } from "./agent/orchestrator.ts";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import path from "node:path";
import { createMaps } from "./maps/google.ts";
import { createOsmMaps } from "./maps/osm.ts";

export type App = {
  readonly cfg: Config;
  readonly store: DurableStore;
  readonly orchestrator: Orchestrator;
  readonly gateway: Gateway;
  /** The provisioned live model, when no key and no explicit endpoint are configured. */
  readonly localLlm: LocalLlm;
  readonly routes: Route<unknown>[];
  /** Listen on `host`/`port` (the configured pair by default, 0 for an ephemeral port). */
  start(options?: { host?: string; port?: number }): Promise<Started>;
  /** Close what `start` opened, if anything, then the Harness (and the storage it owns). */
  close(): Promise<void>;
};

export type AppOptions = {
  readonly cfg?: Config;
  readonly roots?: WebRoots;
  /** Test or host-supplied pi-ai collection; the configured endpoint otherwise. */
  readonly models?: unknown;
};

export const createApp = async (options: AppOptions = {}): Promise<App> => {
  const cfg = options.cfg ?? config;
  const servedRoots = options.roots ?? defaultRoots;
  const storage = await openNodeSqliteStorage(cfg.storePath);
  // One Maps client, so the answer's tools and the map sheet share one cache (and, for Google, one budget).
  const maps = cfg.mapsProvider === "google"
    ? createMaps({ key: cfg.mapsServerKey, usageFile: path.join(path.dirname(cfg.storePath), "maps-usage.json") })
    : createOsmMaps();
  const orchestrator = await openOrchestrator(storage, { cfg, maps, ...(options.models === undefined ? {} : { models: options.models }) });
  // The visit state reads and writes through the Harness's Session; it never closes it.
  const store = DurableStore.over(orchestrator.session, cfg.storePath);
  // Retention: a purge deletes the rows on the same file; finished jobs go with the conversation that started them.
  store.turns.retention({
    shred: sqliteShredder(cfg.storePath, orchestrator.session),
    jobs: async (id) => {
      const view = await orchestrator.jobs.get(id);
      return view ? { conversationId: view.conversationId, status: view.status } : undefined;
    },
    compact: () => compactUtilities(cfg.storePath, orchestrator.session),
    onPurge: (result) => {
      trace("turns.purged", { ...result });
      log(`turns: purged ${result.conversation} (${result.reason}): ${result.turns} turn(s), ${result.jobs} job(s)${result.jobsKept.length ? `, ${result.jobsKept.length} running job(s) kept` : ""}, rows ${JSON.stringify(result.rows)}`);
    },
  });
  // Turns a crash left open are closed with what they heard (turn.interrupted), before the first guest.
  const recovered = await store.turns.recover();
  // A purge a crash interrupted finishes now; then the TTL sweep (abandoned conversations), and every hour after.
  const ttlMs = Number(process.env.BELLBOT_TURNS_TTL_MS) > 0 ? Number(process.env.BELLBOT_TURNS_TTL_MS) : 24 * 3600_000;
  const sweep = (): void => { void store.turns.sweep(ttlMs).catch((error) => log("turns: sweep failed:", error instanceof Error ? error.message : String(error))); };
  await store.turns.resumePurges().catch((error) => log("turns: resume purges failed:", error instanceof Error ? error.message : String(error)));
  sweep();
  const sweeper = setInterval(sweep, Math.min(3600_000, Math.max(5_000, Math.floor(ttlMs / 4))));
  sweeper.unref();
  if (recovered.closed.length || recovered.dropped.length) log(`turns: ${recovered.closed.length} open turn(s) closed after the restart (${recovered.closed.join(", ")}), ${recovered.dropped.length} dropped`);
  // Tier 3's read-only booking tool reads the same stay ledger the page does.
  orchestrator.jobs.setBookingReader((reference) => store.call("stay.snapshot" as never, { reference }));
  const gateway = createGateway(cfg);
  const localLlm = startLocalLlm(cfg);
  // The operator's own routes (the browser's Keera key) answer beside the model routes: one origin.
  const routes = [
    ...modelRoutes({ gateway, store, cfg, roots: servedRoots, orchestrator, localLlm, maps }),
    ...operatorRoutes(cfg),
  ];

  let running: Started | undefined;
  let closing = false;
  return {
    cfg,
    store,
    orchestrator,
    gateway,
    localLlm,
    routes,
    start: async (listen = {}) => {
      // After the routes exist and before the first guest: provisioning runs in the background.
      localLlm.start();
      running = await start(routes, {
        host: listen.host ?? cfg.host,
        port: listen.port ?? cfg.port,
        context: {},
      });
      return running;
    },
    close: async () => {
      if (closing) return;
      closing = true;
      try {
        if (running !== undefined) await running.close();
      } catch (error) {
        log("server close failed:", error instanceof Error ? error.message : String(error));
      }
      clearInterval(sweeper);
      localLlm.close();
      await orchestrator.close();
    },
  };
};
