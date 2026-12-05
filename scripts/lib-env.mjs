// Load the repo-root .env into process.env without printing it (the key stays in this process).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
const file = process.env.BELLBOT_ENV_FILE ?? fileURLToPath(new URL("../.env", import.meta.url));
try {
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#") || !t.includes("=")) continue;
    const at = t.indexOf("=");
    const k = t.slice(0, at).replace(/^export\s+/, "").trim();
    const v = t.slice(at + 1).trim().replace(/^["']|["']$/g, "");
    if (process.env[k] === undefined && v) process.env[k] = v;
  }
} catch { /* no .env */ }
