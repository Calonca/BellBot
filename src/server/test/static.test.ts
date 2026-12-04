import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { start } from "../src/http/server.ts";

/** A throwaway web root: index.html, a script, and a Python file the server must never serve. */
const webRoot = (t: import("node:test").TestContext): string => {
  const dir = mkdtempSync(path.join(tmpdir(), "bellbot-web-"));
  writeFileSync(path.join(dir, "index.html"), "<!doctype html><title>BellBot</title>");
  writeFileSync(path.join(dir, "app.js"), "console.log('bellbot');");
  writeFileSync(path.join(dir, "dev_server.py"), "print('never')");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const served = async (t: import("node:test").TestContext) => {
  const running = await start([], { host: "127.0.0.1", port: 0, webRoot: webRoot(t), context: {} });
  t.after(() => running.close());
  return running;
};

test("/ redirects to /web-app/, and /web-app/ serves the page", async (t) => {
  const running = await served(t);

  const root = await fetch(running.url + "/", { redirect: "manual" });
  assert.equal(root.status, 302);
  assert.equal(root.headers.get("location"), "/web-app/");

  const page = await fetch(running.url + "/web-app/");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type") ?? "", /^text\/html/);
  assert.match(await page.text(), /BellBot/);

  const script = await fetch(running.url + "/web-app/app.js");
  assert.equal(script.status, 200);
  assert.match(script.headers.get("content-type") ?? "", /^text\/javascript/);
});

test("/render_lobby.png is aliased to the robot render", async (t) => {
  const running = await served(t);
  const image = await fetch(running.url + "/render_lobby.png");
  assert.equal(image.status, 200);
  assert.equal(image.headers.get("content-type"), "image/png");
  assert.ok(Number(image.headers.get("content-length")) > 1000);
  await image.arrayBuffer();
});

test("a path that escapes the web root, or a Python file, is refused", async (t) => {
  const running = await served(t);

  const escape = await fetch(running.url + "/web-app/%2e%2e/%2e%2e/etc/passwd");
  assert.equal(escape.status, 404);

  const python = await fetch(running.url + "/web-app/dev_server.py");
  assert.equal(python.status, 404);

  const outside = await fetch(running.url + "/src/server/package.json");
  assert.equal(outside.status, 404);

  assert.equal((await fetch(running.url + "/web-app/")).status, 200, "the server survived");
});
