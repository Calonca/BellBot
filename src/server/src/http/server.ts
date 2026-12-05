/**
 * The HTTP surface: the page and its assets, the bridge, and the dev model routes.
 *
 * Deliberately small and dependency-free, like the Python server it replaces: a route table, a
 * JSON helper, and a static file reader that refuses to escape the web root.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import type { AddressInfo } from "node:net";
import { config, roots } from "../config.ts";
import { log } from "../log.ts";
import { allowedOrigin } from "./bridge.ts";
import { serveWeb, staticFile } from "./static.ts";

export { staticFile } from "./static.ts";

export type Json = unknown;

export type Route<Ctx> = {
  readonly method: "GET" | "POST";
  readonly path: string;
  /** Pass the request body as a Buffer (audio for `/api/stt`) instead of parsing JSON. */
  readonly binary?: boolean;
  readonly handle: (body: unknown, request: IncomingMessage, response: ServerResponse) => Promise<Json | void> | Json | void;
};

export const json = (response: ServerResponse, value: Json, status = 200): void => {
  const body = Buffer.from(JSON.stringify(value));
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.length),
    "Cache-Control": "no-store"
  });
  response.end(body);
};

const rawBody = (request: IncomingMessage, limit = 1 << 20): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("request too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });

const body = async (request: IncomingMessage, limit = 1 << 20): Promise<string> =>
  (await rawBody(request, limit)).toString("utf8");

const digest = (value: string): Buffer => createHash("sha256").update(value).digest();

/** The hosted server's gate: `X-BellBot-Authorization: Bearer <BELLBOT_ACCESS_TOKEN>`, compared in constant time. */
const authorized = (request: IncomingMessage, token: string): boolean => {
  if (!token) return true;
  const header = request.headers["x-bellbot-authorization"];
  const presented = typeof header === "string" ? header.replace(/^Bearer\s+/i, "") : "";
  return timingSafeEqual(digest(presented), digest(token));
};

export type Started = { readonly url: string; readonly close: () => Promise<void> };

export const start = async <Ctx>(
  routes: readonly Route<Ctx>[],
  options: { host?: string; port?: number; webRoot?: string; context: Ctx }
): Promise<Started> => {
  const table = new Map(routes.map((route) => [`${route.method} ${route.path}`, route]));
  const webRoots = options.webRoot ? { ...roots, app: options.webRoot } : roots;
  const server = createServer(async (request, response) => {
    const started = Date.now();
    const url = new URL(request.url ?? "/", "http://localhost");
    try {
      if ((url.pathname.startsWith("/api/") || url.pathname.startsWith("/durable/")) && request.method !== "OPTIONS" &&
          !authorized(request, config.accessToken)) {
        json(response, { ok: false, error: "unauthorized" }, 401);
        log(`${request.method} ${url.pathname} 401`);
        return;
      }
      const route = table.get(`${request.method} ${url.pathname}`);
      if (route) {
        const method = request.method === "POST" ? "POST" : "GET";
        let parsed: unknown;
        if (method === "POST") {
          if (route.binary) {
            parsed = await rawBody(request, 4 << 20); // up to ~2 min of 16 kHz speech
          } else {
            const raw = await body(request);
            try {
              parsed = raw ? (JSON.parse(raw) as unknown) : undefined;
            } catch {
              json(response, { ok: false, error: "The request body must be JSON." }, 400);
              return;
            }
          }
        }
        const result = await route.handle(parsed, request, response);
        if (result !== undefined && !response.writableEnded) json(response, result);
        log(`${method} ${url.pathname} ${response.statusCode} ${Date.now() - started}ms`);
        return;
      }
      if (url.pathname.startsWith("/durable/")) {
        // src/web-durable/server.mjs answered preflights for loopback origins only.
        if (request.method === "OPTIONS") {
          const origin = allowedOrigin(typeof request.headers.origin === "string" ? request.headers.origin : undefined);
          if (origin) response.setHeader("Access-Control-Allow-Origin", origin);
          response.setHeader("Vary", "Origin");
          response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
          response.setHeader("Access-Control-Allow-Headers", "Content-Type");
          response.setHeader("Access-Control-Max-Age", "600");
          response.writeHead(origin ? 204 : 403).end();
          return;
        }
        json(response, { ok: false, error: "unknown route" }, 404);
        return;
      }
      if (url.pathname.startsWith("/api/")) {
        json(response, { ok: false, error: "unknown route" }, 404);
        return;
      }
      const served = await serveWeb(url.pathname, response, webRoots);
      if (!served) response.writeHead(404).end("not found");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(`${request.method} ${url.pathname} failed: ${message}`);
      if (!response.writableEnded) json(response, { ok: false, error: message }, 500);
    }
  });

  await new Promise<void>((resolve) => server.listen(options.port ?? config.port, options.host ?? config.host, resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://${address.address}:${address.port}`,
    // An idle keep-alive socket holds `close` open for the whole keep-alive timeout (5 s), so every
    // test that closed the server waited on a connection nobody was using. Dropping idle sockets
    // only affects connections between requests: a request in flight is untouched. The socket of the
    // response that just finished is not yet counted idle when we get here, hence the sweep.
    close: () =>
      new Promise<void>((resolve) => {
        const sweep = setInterval(() => server.closeIdleConnections(), 25);
        sweep.unref();
        server.close(() => {
          clearInterval(sweep);
          resolve();
        });
        server.closeIdleConnections();
      })
  };
};
