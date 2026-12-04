/**
 * The Keera API key the operator pastes in Operator setup, in a browser.
 *
 * The page never keeps it: the key travels once from the field to this process
 * (js/dev-backend.js `operator.saveKeeraKey` → POST /api/operator/keera-key), is written to the
 * git-ignored `.env` at the repository root (mode 0600, the file the twin reads and a restart reads),
 * and is swapped into the running config. It is never returned, never logged, never rendered.
 */
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { log } from "../log.ts";

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const KEY_LINE = /^\s*(?:export\s+)?LLM_API_KEY\s*=/;

/** The git-ignored file the key lives in: the repo-root `.env` (LLM_ENV_FILE for the twin). */
export const keeraEnvFile = (): string =>
  process.env.LLM_ENV_FILE ?? process.env.BELLBOT_ENV_FILE ?? path.join(repoRoot, ".env");

export type KeeraKey = { ok: true; key: string } | { ok: false; error: string };

/** 1–1024 bytes of UTF-8 and no whitespace: what KeeraKeyStore and HotelSpeechService accept. */
export function validateKeeraKey(value: unknown): KeeraKey {
  if (typeof value !== "string") return { ok: false, error: "Enter the Keera API key." };
  const key = value.trim();
  if (key.length === 0) return { ok: false, error: "Enter the Keera API key." };
  if (Buffer.byteLength(key, "utf8") > 1024) return { ok: false, error: "A Keera API key is at most 1,024 bytes." };
  if (/[\s\u0000-\u001f\u007f]/.test(key)) return { ok: false, error: "A Keera API key has no spaces or line breaks." };
  return { ok: true, key };
}

/** Rewrite the file with the one `LLM_API_KEY=` line replaced (`null` removes it), mode 0600. */
const rewrite = async (value: string | null): Promise<string> => {
  const file = keeraEnvFile();
  let existing = "";
  try {
    existing = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const kept = existing.split("\n").filter((line) => !KEY_LINE.test(line));
  while (kept.length > 0 && (kept.at(-1) ?? "").trim() === "") kept.pop();
  if (value !== null) kept.push(`LLM_API_KEY=${value}`);
  const body = kept.length === 0 ? "" : kept.join("\n") + "\n";
  await mkdir(path.dirname(file), { recursive: true });
  // A dot-prefixed sibling of the target, so the rename is atomic on the same filesystem and the
  // tmp file is already covered by .gitignore's `.env.*`.
  const tmp = path.join(path.dirname(file), `.env.${process.pid}.${Date.now()}.tmp`);
  await writeFile(tmp, body, { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, file);
  await chmod(file, 0o600);
  return file;
};

/** Save (or replace) the key. The file path is logged; the key is not. */
export const saveKeeraKey = async (value: string): Promise<void> => {
  const file = await rewrite(value);
  log(`operator: Keera key saved to ${file} (0600)`);
};

/** Remove the key line, leaving every other variable in the file alone. */
export const removeKeeraKey = async (): Promise<void> => {
  const file = await rewrite(null);
  log(`operator: Keera key removed from ${file}`);
};
