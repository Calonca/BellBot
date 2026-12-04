/**
 * The Python server's static surface, ported: `translate_path`, ALIASES, NO_STATIC.
 *
 * dev_server.py served two roots and nothing else — `src/web-app` at `/web-app/` and the lobby at
 * `/robot-sim/` — aliased `/render_lobby.png` to the robot render, refused every `.py` and refused
 * anything that resolved outside a root. `/` redirected to `/web-app/`. All of it is here.
 */
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { ServerResponse } from "node:http";

export type WebRoots = {
  /** `src/web-app`, served under `/web-app/`. */
  readonly app: string;
  /** `src/robot-sim`, served under `/robot-sim/`. */
  readonly robotSim: string;
  /** `/render_lobby.png` → `src/robot-model/render_lobby.png` (BRIDGE.md, "Assets"). */
  readonly lobbyImage: string;
};

export const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8"
};

/** The query and fragment are not part of a path. */
const barePath = (urlPath: string): string => {
  let clean = urlPath.split("?")[0] ?? "/";
  clean = clean.split("#")[0] ?? "/";
  try {
    return decodeURIComponent(clean);
  } catch {
    return clean; // a malformed escape is just a path that will not be found
  }
};

const inside = (root: string, file: string): boolean => {
  const resolvedRoot = path.resolve(root);
  return file === resolvedRoot || file.startsWith(resolvedRoot + path.sep);
};

/**
 * dev_server.py's `translate_path`: an absolute file path, or null where it answered `__nope__`.
 * Only the two served roots, never `.py`, never outside a root.
 */
export const translatePath = (urlPath: string, roots: WebRoots): string | null => {
  const clean = barePath(urlPath);
  if (clean === "/render_lobby.png") return roots.lobbyImage;

  const [top, ...rest] = clean.replace(/^\/+/, "").split("/");
  const rel = rest.join("/");
  const root = top === "web-app" ? roots.app : top === "robot-sim" ? roots.robotSim : undefined;
  if (!root) return null;
  if (path.basename(rel) === "dev_server.py" || rel.endsWith(".py")) return null;
  const full = path.resolve(root, "." + path.sep + rel);
  if (!inside(root, full)) return null;
  return full;
};

/** Send one file, or answer false when it is not a readable file. */
export const sendFile = async (file: string, response: ServerResponse): Promise<boolean> => {
  try {
    const info = await stat(file);
    if (!info.isFile()) return false;
    response.writeHead(200, {
      "Content-Type": MIME[path.extname(file)] ?? "application/octet-stream",
      "Content-Length": String(info.size),
      "Cache-Control": "no-store"
    });
    createReadStream(file).pipe(response);
    return true;
  } catch {
    return false;
  }
};

/** `server.ts`'s original helper: a file under `root`, refusing anything that escapes it. */
export const staticFile = async (root: string, urlPath: string, response: ServerResponse): Promise<boolean> => {
  const clean = barePath(urlPath);
  const resolved = path.resolve(root, "." + (clean.endsWith("/") ? clean + "index.html" : clean));
  if (!inside(root, resolved)) {
    response.writeHead(403).end();
    return true;
  }
  return sendFile(resolved, response);
};

/**
 * The page: `/` and `/index.html` redirect to `/web-app/` exactly as dev_server.py did, every other
 * path goes through `translatePath`, and a directory means its `index.html`.
 */
export const serveWeb = async (urlPath: string, response: ServerResponse, roots: WebRoots): Promise<boolean> => {
  const clean = barePath(urlPath);
  if (clean === "/" || clean === "/index.html") {
    response.writeHead(302, { Location: "/web-app/" }).end();
    return true;
  }
  const file = translatePath(clean, roots);
  if (!file) return false;
  const target = clean.endsWith("/") ? path.join(file, "index.html") : file;
  if (!inside(roots.app, file) && !inside(roots.robotSim, file) && file !== roots.lobbyImage) return false;
  if (await sendFile(target, response)) return true;
  return clean.endsWith("/") ? false : sendFile(path.join(file, "index.html"), response);
};

/** Every file under every root except `.py`, as a plain list. */
const walk = async (root: string): Promise<string[]> => {
  const out: string[] = [];
  const visit = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await visit(full);
      else if (entry.isFile()) out.push(full);
    }
  };
  await visit(root);
  return out;
};

/**
 * `/api/dev/version`: the newest change time of the served web files, in seconds. The page reloads
 * itself when it moves (dev-backend.js, "live reload"). dev_server.py walked both roots and skipped
 * `.py`.
 */
export const webVersion = async (roots: WebRoots): Promise<number> => {
  let newest = 0;
  for (const root of [roots.app, roots.robotSim]) {
    for (const file of await walk(root)) {
      if (file.endsWith(".py")) continue;
      try {
        const info = await stat(file);
        newest = Math.max(newest, info.mtimeMs / 1000);
      } catch {
        // a file that vanished mid-walk is not a version
      }
    }
  }
  return newest;
};
