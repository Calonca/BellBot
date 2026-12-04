/**
 * The HTTP surface: the page and its assets, the bridge, and the dev model routes.
 *
 * Deliberately small and dependency-free, like the Python server it replaces: a route table, a
 * JSON helper, and a static file reader that refuses to escape the web root.
 */
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { config } from "../config.ts";
import { log } from "../log.ts";

export type Json = unknown;

export type Route<Ctx> = {
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly handle: (body: unknown, request: IncomingMessage, response: ServerResponse) => Promise<Json | void> | Json | void;
};

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8"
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

const body = (request: IncomingMessage, limit = 1 << 20): Promise<string> =>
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
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });

/** Serves a file under `root`, refusing anything that resolves outside it. */
export const staticFile = async (root: string, urlPath: string, response: ServerResponse): Promise<boolean> => {
  const clean = decodeURIComponent(urlPath.split("?")[0] ?? "/");
  const resolved = path.resolve(root, "." + (clean.endsWith("/") ? clean + "index.html" : clean));
  if (!resolved.startsWith(path.resolve(root) + path.sep) && resolved !== path.resolve(root)) {
    response.writeHead(403).end();
    return true;
  }
  try {
    const info = await stat(resolved);
    if (!info.isFile()) return false;
    response.writeHead(200, {
      "Content-Type": MIME[path.extname(resolved)] ?? "application/octet-stream",
      "Content-Length": String(info.size),
      "Cache-Control": "no-store"
    });
    createReadStream(resolved).pipe(response);
    return true;
  } catch {
    return false;
  }
};

export type Started = { readonly url: string; readonly close: () => Promise<void> };

export const start = async <Ctx>(
  routes: readonly Route<Ctx>[],
  options: { host?: string; port?: number; webRoot?: string; context: Ctx }
): Promise<Started> => {
  const table = new Map(routes.map((route) => [`${route.method} ${route.path}`, route]));
  const server = createServer(async (request, response) => {
    const started = Date.now();
    const url = new URL(request.url ?? "/", "http://localhost");
    try {
      const route = table.get(`${request.method} ${url.pathname}`);
      if (route) {
        const method = request.method === "POST" ? "POST" : "GET";
        const raw = method === "POST" ? await body(request) : "";
        const parsed = raw ? (JSON.parse(raw) as unknown) : undefined;
        const result = await route.handle(parsed, request, response);
        if (result !== undefined && !response.writableEnded) json(response, result);
        log(`${method} ${url.pathname} ${response.statusCode} ${Date.now() - started}ms`);
        return;
      }
      if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/durable/")) {
        json(response, { ok: false, error: "unknown route" }, 404);
        return;
      }
      const served = await staticFile(options.webRoot ?? config.webRoot, url.pathname === "/" ? "/index.html" : url.pathname, response);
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
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
};
