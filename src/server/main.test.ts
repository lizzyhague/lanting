import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { request as httpRequest } from "node:http";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { readFrameAncestors, readWsCompression } from "./main.ts";

async function launch(t: test.TestContext, mode: "default" | "off" | "occupied", environment: NodeJS.ProcessEnv = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "lanting-export-main-"));
  const projectRoot = path.join(directory, "projects");
  await mkdir(projectRoot);
  const config = path.join(directory, "config.json");
  await writeFile(config, JSON.stringify({ projectRoot, agents: {} }));
  const reservation = createServer();
  await new Promise<void>((resolve) => reservation.listen(0, "127.0.0.1", resolve));
  const port = (reservation.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => reservation.close((error) => error ? reject(error) : resolve()));
  const socketPath = mode === "occupied" ? path.join(directory, "occupied.sock")
    : path.join(directory, "share", "ai-remote", "lanting-export.sock");
  if (mode === "occupied") await writeFile(socketPath, "keep");
  const child = spawn(process.execPath, [fileURLToPath(new URL("./main.ts", import.meta.url))], {
    cwd: directory,
    env: {
      PATH: process.env.PATH,
      HOME: path.join(directory, "home"),
      XDG_DATA_HOME: path.join(directory, "share"),
      ACCESS_TOKEN: "test-token-for-export-main-with-no-real-data",
      CONFIG_PATH: config,
      DATA_DIR: path.join(directory, "data"),
      PORT: String(port),
      LANTING_EXPORT_SOCKET: mode === "off" ? "off" : mode === "occupied" ? socketPath : "",
      AI_REMOTE_UPLOAD_SOCKET: path.join(directory, "unused-upload.sock"),
      ...environment,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += String(chunk); });
  child.stderr.on("data", (chunk) => { output += String(chunk); });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
    await rm(directory, { recursive: true, force: true });
  });
  const ready = async (pattern: RegExp) => {
    const deadline = Date.now() + 5_000;
    while (!pattern.test(output)) {
      if (child.exitCode !== null || child.signalCode !== null || Date.now() >= deadline) {
        assert.fail(`The test server did not become ready: ${output}`);
      }
      await setTimeout(20);
    }
  };
  return { child, exited, ready, port, socketPath, output: () => output };
}

test("main starts export on its XDG socket and removes it after SIGTERM", { timeout: 10_000 }, async (t) => {
  const f = await launch(t, "default");
  await f.ready(/Conversation export listening/u);
  const health = await new Promise<string>((resolve, reject) => {
    const client = httpRequest({ socketPath: f.socketPath, path: "/healthz", agent: false }, (response) => {
      let body = "";
      response.on("data", (chunk) => { body += String(chunk); });
      response.once("end", () => resolve(body));
    });
    client.on("error", reject);
    client.end();
  });
  assert.deepEqual(JSON.parse(health), { status: "ok" });
  f.child.kill("SIGTERM");
  assert.deepEqual(await f.exited, { code: 0, signal: null });
  await assert.rejects(lstat(f.socketPath), { code: "ENOENT" });
});

test("main can disable export while serving the web app", { timeout: 10_000 }, async (t) => {
  const f = await launch(t, "off");
  await f.ready(/Conversation export disabled/u);
  assert.equal((await fetch(`http://127.0.0.1:${f.port}/healthz`)).status, 200);
  await assert.rejects(lstat(f.socketPath), { code: "ENOENT" });
  f.child.kill("SIGTERM");
  assert.deepEqual(await f.exited, { code: 0, signal: null });
});

test("export startup failure closes the web listener and preserves the occupied file", { timeout: 10_000 }, async (t) => {
  const f = await launch(t, "occupied");
  assert.deepEqual(await f.exited, { code: 1, signal: null });
  assert.match(f.output(), /occupied by another file/u);
  assert.equal(await readFile(f.socketPath, "utf8"), "keep");
  await assert.rejects(fetch(`http://127.0.0.1:${f.port}/healthz`));
});

test("web startup failure exits without leaving an export socket", { timeout: 10_000 }, async (t) => {
  const f = await launch(t, "default", { PORT: "0" });
  assert.deepEqual(await f.exited, { code: 1, signal: null });
  assert.match(f.output(), /PORT must be an integer/u);
  await assert.rejects(lstat(f.socketPath), { code: "ENOENT" });
});

test("main applies frame ancestors from the environment", { timeout: 10_000 }, async (t) => {
  const f = await launch(t, "off", { FRAME_ANCESTORS: "https://shell.example.com:9443" });
  await f.ready(/Conversation export disabled/u);
  const response = await fetch(`http://127.0.0.1:${f.port}/`);
  assert.equal(response.status, 200);
  assert.ok(response.headers.get("content-security-policy")!.split("; ").includes("frame-ancestors https://shell.example.com:9443"));
  f.child.kill("SIGTERM");
  assert.deepEqual(await f.exited, { code: 0, signal: null });
});

test("invalid frame ancestors fail startup before web and export listeners open", { timeout: 10_000 }, async (t) => {
  const f = await launch(t, "default", { FRAME_ANCESTORS: "https://*.example.com" });
  assert.deepEqual(await f.exited, { code: 1, signal: null });
  assert.match(f.output(), /FRAME_ANCESTORS/u);
  await assert.rejects(lstat(f.socketPath), { code: "ENOENT" });
  await assert.rejects(fetch(`http://127.0.0.1:${f.port}/healthz`));
});


test("WebSocket compression defaults on and accepts only explicit boolean values", () => {
  assert.equal(readWsCompression(undefined), true);
  for (const value of ["1", "true", "on", " TRUE "]) assert.equal(readWsCompression(value), true);
  for (const value of ["0", "false", "off", " OFF "]) assert.equal(readWsCompression(value), false);
  for (const value of ["", "yes", "2"]) assert.throws(() => readWsCompression(value), /WS_COMPRESSION/u);
});

test("frame ancestors default to none and normalize a comma-separated origin list", () => {
  for (const source of [undefined, "", "   "]) assert.deepEqual(readFrameAncestors(source), []);
  assert.deepEqual(readFrameAncestors("https://shell.example.com:9443"), ["https://shell.example.com:9443"]);
  assert.deepEqual(readFrameAncestors("https://SHELL.example.com:443, http://localhost:8080,https://shell.example.com"), [
    "https://shell.example.com", "http://localhost:8080",
  ]);
  assert.deepEqual(readFrameAncestors("https://[::1]:9443"), ["https://[::1]:9443"]);
});

test("frame ancestors reject broad sources, non-origins and policy injection", () => {
  for (const source of [
    "*", "https://*.example.com", "https://%2a.example.com", "'self'", "'none'", "https:",
    "ftp://example.com", "//example.com", "null", "data:text/html,hello", "https://",
    "https://shell.example.com/", "https://shell.example.com/path", "https://shell.example.com?x=1",
    "https://shell.example.com#part", "https://user:pass@shell.example.com", "https://@shell.example.com",
    "https://shell.example.com;script-src https://evil.example.com", "https://shell.example.com;",
    "https://shell.example.com https://other.example.com", "https://shell.exa\nmple.com",
    "https://shell.example.com\u0000", "https://shell.example.com\u001b",
    "https://shell.example.com\\path", "https://shell.example.com:99999",
    "https://shell.example.com,", ",https://shell.example.com", "https://shell.example.com,,https://other.example.com",
  ]) assert.throws(() => readFrameAncestors(source), /FRAME_ANCESTORS/u, source);
});
