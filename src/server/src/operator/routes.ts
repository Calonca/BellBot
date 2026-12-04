/**
 * The operator routes the page calls on its own origin.
 *
 * `POST /api/operator/keera-key` is how a key reaches the dev server in the browser: the field in
 * Operator setup posts it once, the server writes it to the git-ignored .env and swaps it into the
 * running config. The reply carries `keeraConfigured` and nothing else — never the key.
 *
 * Loopback only: the request must arrive on a loopback socket with a loopback Host header, so a
 * guest on the LAN (or a rebound DNS name) cannot plant a key in the operator's process.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Config } from "../config.ts";
import { setModelApiKey } from "../config.ts";
import { refusedOrigin } from "../http/bridge.ts";
import { json, type Route } from "../http/server.ts";
import { log } from "../log.ts";
import { removeKeeraKey, saveKeeraKey, validateKeeraKey } from "./key.ts";

const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const LOOPBACK_HOSTS = new Set(["", "localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0", "[::]"]);

const loopback = (request: IncomingMessage): boolean => {
  if (!LOOPBACK_ADDRESSES.has(request.socket.remoteAddress ?? "")) return false;
  const host = (request.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();
  return LOOPBACK_HOSTS.has(host);
};

export const operatorRoutes = (cfg: Config): Route<unknown>[] => [
  {
    method: "POST",
    path: "/api/operator/keera-key",
    handle: async (body: unknown, request: IncomingMessage, response: ServerResponse): Promise<void> => {
      if (!loopback(request)) {
        json(response, { ok: false, error: "The Keera key can only be set on the machine running the server." }, 403);
        return;
      }
      if (refusedOrigin(request)) {
        json(response, { ok: false, error: "Origin not allowed." }, 403);
        return;
      }
      const record = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
      const removing = record.remove === true;
      try {
        if (removing) {
          await removeKeeraKey();
          setModelApiKey("");
        } else {
          const checked = validateKeeraKey(record.key);
          if (!checked.ok) {
            json(response, { ok: false, error: checked.error }, 400);
            return;
          }
          await saveKeeraKey(checked.key);
          setModelApiKey(checked.key);
        }
      } catch (error) {
        // The message can name a path but never the key: the key is not on this line.
        log(`operator: keera key ${removing ? "remove" : "save"} failed: ${error instanceof Error ? error.message : String(error)}`);
        json(response, { ok: false, error: "The key could not be written to the server's .env." }, 500);
        return;
      }
      json(response, { ok: true, keeraConfigured: cfg.modelApiKey !== "" });
    }
  }
];
