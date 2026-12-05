/** One place for diagnostics, so a ported route logs like the one it replaced. */

const scrub = (text: string): string => text.replace(/(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]+)/g, "<redacted>");

export const log = (...parts: unknown[]): void => {
  process.stderr.write(scrub(parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ")) + "\n");
};

/**
 * One journal line per server-side tier event, in the page trace's shape (POST /api/dev/trace):
 * `trace {"src":"server","t":…,"name":…,"payload":…}`, so a live session reads back from one log.
 */
export const trace = (name: string, payload: Record<string, unknown>): void => {
  process.stdout.write("trace " + scrub(JSON.stringify({ src: "server", t: Date.now(), name, payload })).slice(0, 1600) + "\n");
};

export const warn = (...parts: unknown[]): void => log("warning:", ...parts);
export const fail = (...parts: unknown[]): void => log("error:", ...parts);
