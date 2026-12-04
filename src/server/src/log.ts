/** One place for diagnostics, so a ported route logs like the one it replaced. */

const scrub = (text: string): string => text.replace(/(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]+)/g, "<redacted>");

export const log = (...parts: unknown[]): void => {
  process.stderr.write(scrub(parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ")) + "\n");
};

export const warn = (...parts: unknown[]): void => log("warning:", ...parts);
export const fail = (...parts: unknown[]): void => log("error:", ...parts);
