/**
 * The live model: Apertus Mini on the laptop, provisioned and started with this server.
 *
 * A teammate's fresh clone has no Keera key. With no `LLM_BASE_URL` and no `LLM_API_KEY`,
 * `config.localLlm` is true and the concierge talks to a local llama-server on 127.0.0.1:8799.
 * The provisioning is `src/web-twin/voice_setup.py --serve-llm`: pinned llama.cpp b12977 and the
 * pinned Apertus Mini GGUF (the iPad's own file) into the git-ignored `.build-voice/` and `Models/`,
 * then `exec` of llama-server, which streams natively and keeps its prompt cache warm.
 *
 * This module only spawns that process, owns its lifetime, and reports what it is doing:
 * `preparing` until `/health` answers, then ready; a short reason if provisioning fails. An explicit
 * endpoint or a Keera key never reaches this code, so nothing is downloaded there.
 */
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "../config.ts";
import { log } from "../log.ts";

export type LlmState = "external" | "preparing" | "ready" | "failed";

export type LocalLlm = {
  readonly url: string;
  readonly state: () => LlmState;
  readonly detail: () => string;
  /** Spawn the provisioning process and poll its health endpoint. Safe to call once. */
  readonly start: () => void;
  readonly close: () => void;
};

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));

export const startLocalLlm = (cfg: Config): LocalLlm => {
  const url = cfg.liveLlmUrl;
  const health = new URL(url).origin + "/health";
  let state: LlmState = cfg.localLlm ? "preparing" : "external";
  let detail = cfg.localLlm ? "preparing the live model" : "";
  let child: ChildProcess | undefined;
  let poll: NodeJS.Timeout | undefined;
  let closed = false;
  let started = false;

  const set = (next: LlmState, why = ""): void => {
    if (state === next && detail === why) return;
    state = next;
    detail = why;
    if (next === "ready") log("live model: ready on " + url);
    else if (next === "failed") log("live model: " + why);
  };

  const probe = async (): Promise<boolean> => {
    try {
      const response = await fetch(health, { signal: AbortSignal.timeout(1500) });
      if (response.ok) return true;
    } catch {
      // Not up yet: the provisioning process is still downloading, building or loading.
    }
    return false;
  };

  const watch = (): void => {
    if (closed || state === "ready" || state === "failed") return;
    poll = setTimeout(async () => {
      poll = undefined;
      if (closed) return;
      if (await probe()) set("ready");
      else watch();
    }, 1000);
    poll.unref();
  };

  const start = (): void => {
    if (!cfg.localLlm || started || closed) return;
    started = true;
    const python = process.env.BELLBOT_PYTHON ?? process.env.PYTHON ?? "python3";
    const script = path.join(repoRoot, "src/web-twin/voice_setup.py");
    log("live model: provisioning with " + path.relative(repoRoot, script) + " (first run downloads Apertus Mini)");
    child = spawn(python, [script, "--serve-llm", "--port", String(cfg.liveLlmPort)], {
      cwd: repoRoot,
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"]
    });
    const lines = (chunk: Buffer): string[] =>
      chunk.toString("utf8").split("\n").map((line) => line.trim()).filter(Boolean);
    child.stdout?.on("data", (chunk: Buffer) => {
      for (const line of lines(chunk)) {
        log("  " + line);
        // "llama-server: downloading ApertusMini.gguf (43%)" is what "preparing" means right now.
        const progress = /^llama-server:\s*(.+)$/.exec(line)?.[1];
        if (progress) detail = progress;
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      for (const line of lines(chunk)) {
        log("  " + line);
        // llama-server's own log lines are not progress; its failures are a plain sentence.
        if (!/^\d+\.\d+\.\d+ /.test(line)) detail = line;
      }
    });
    child.on("error", (error) => set("failed", error.message));
    child.on("exit", (code) => {
      child = undefined;
      if (closed) return;
      void probe().then((healthy) => {
        // A second server for the same port exits 0 because the first one is healthy: that is ready.
        if (healthy) set("ready");
        else if (state !== "ready") set("failed", detail || `provisioning exited (${code ?? "signal"})`);
      });
    });
    watch();
  };

  const close = (): void => {
    closed = true;
    if (poll !== undefined) clearTimeout(poll);
    child?.kill("SIGTERM");
    child = undefined;
  };

  return { url, state: () => state, detail: () => detail, start, close };
};
