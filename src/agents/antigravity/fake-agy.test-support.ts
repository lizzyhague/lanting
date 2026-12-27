import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

export async function fakeAgy(t: TestContext, scenario = "normal") {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "lanting-agy-")));
  const executable = join(cwd, "fake.mjs");
  await writeFile(executable, SOURCE, { mode: 0o700 });
  await writeFile(join(cwd, "scenario"), scenario);
  const environment = {
    PATH: process.env.PATH, HOME: cwd, HTTPS_PROXY: "http://localhost:8080", no_proxy: "example.org",
    ACCESS_TOKEN: "test-access-token", CLAUDE_CODE_OAUTH_TOKEN: "test-oauth-token", TERM: "test-term", BROWSER: "test-browser",
    GH_TOKEN: "test-gh-token", TEST_GROUP_VALUE: "test-group-value",
  };
  const managers: { close(): Promise<void> }[] = [];
  t.after(async () => {
    try { await Promise.all(managers.map(manager => manager.close())); }
    finally { await rm(cwd, { recursive: true, force: true }); }
  });
  async function events() {
    const lines = await readFile(join(cwd, "events"), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    return lines.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  }
  return { options: { cwd, executable, environment }, events, managers,
    scenario: (value: string) => writeFile(join(cwd, "scenario"), value) };
}

const SOURCE = String.raw`#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
const scenario = readFileSync(new URL("scenario", import.meta.url), "utf8");
const args = process.argv.slice(2);
const log = value => appendFileSync(new URL("events", import.meta.url), JSON.stringify(value) + "\n");
const env = process.env;
log({ args, cwd: process.cwd(), pid: process.pid, proxy: env.HTTPS_PROXY, bypass: env.NO_PROXY, lower: env.no_proxy,
  gh: env.GH_TOKEN === "test-gh-token", ordinary: env.TEST_GROUP_VALUE,
  leaked: Boolean(env.ACCESS_TOKEN || env.CLAUDE_CODE_OAUTH_TOKEN || env.TERM || env.BROWSER) });
function hang() {
  process.on("SIGTERM", () => log({ signal: "term" }));
  setInterval(() => {}, 1000);
}
if (["auth", "proxy", "version"].includes(scenario)) {
  console.error({ auth: "Authentication required", proxy: "proxyconnect tcp failed", version: "unknown flag" }[scenario], "private-detail");
  process.exit(1);
}
if (scenario === "hang") hang();
else if (args[0] === "models") console.log("gemini-neon-high  Neon (High)\ngemini-helium-high  Helium (High)\ngemini-helium-low  Helium (Low)");
else if (args[0] === "conversations") {
  if (args.length !== 4 || args[1] !== "clean" || args[2] !== "--yes") process.exit(2);
  if (scenario === "missing") { console.error('Error: conversation "' + args[3] + '" not found'); process.exit(1); }
  if (scenario === "missing-stdout") { console.log("No matching conversations"); process.exit(1); }
  if (scenario === "busy") { console.error("Conversation is in use"); process.exit(1); }
  if (scenario === "busy-stdout") { console.log("Conversation is locked"); process.exit(0); }
  if (scenario === "failed") { console.error("cleanup failed private-detail"); process.exit(1); }
  if (scenario === "failed-stdout") { console.log("Skipped: cleanup failed"); process.exit(0); }
  console.log("Deleted conversation " + args[3]);
} else if (args[0] === "usage") {
  if (args.length !== 2 || args[1] !== "--json") process.exit(2);
  const groups = ["Neon", "Carbon"].map((name, index) => ({ name, description: "Models within this group: " + name + (index ? ", Helium" : ""),
    buckets: [{ window: "5h", remaining_fraction: index ? 0.3 : 0.8 }] }));
  console.log(JSON.stringify({ command: { data: { groups } } }));
} else if (args[0] === "acp") {
  const frame = value => JSON.stringify({ jsonrpc: "2.0", ...value }) + "\r\n";
  const send = value => process.stdout.write(frame(value));
  const reply = (id, result) => send({ id, result });
  let first, prompt, sessionId;
  const settings = { model: "gemini-neon", thought_level: "high", mode: "default" };
  const selector = (id, values) => ({ id, currentValue: settings[id], options: values.map(value => ({ value, name: value })) });
  const configOptions = () => [
    selector("model", ["gemini-neon", "gemini-helium"]),
    selector("thought_level", settings.model === "gemini-helium" ? ["high", "low"] : ["high"]),
    selector("mode", ["default", "accept-edits", "plan", ...(scenario === "no-auto" ? [] : ["auto"])]),
  ];
  const input = createInterface({ input: process.stdin });
  input.on("line", line => {
    const msg = JSON.parse(line);
    const { id, method, params } = msg;
    log(msg);
    if (method === "initialize") {
      if (scenario === "stubborn") hang();
      reply(id, { protocolVersion: scenario === "v2" ? 2 : 1, agentCapabilities: {} });
    } else if (["session/new", "session/resume"].includes(method)) {
      sessionId = params.sessionId ?? randomUUID();
      reply(id, { sessionId, configOptions: configOptions() });
    } else if (method === "session/set_config_option") {
      if (scenario === "rpc-" + params.configId) return send({ id, error: { code: -1, message: "private-detail" } });
      if (scenario !== "ignore-" + params.configId) settings[params.configId] = params.value;
      if (params.configId === "model") settings.thought_level = "high";
      if (scenario === "reset-model" && params.configId === "mode") { settings.model = "gemini-neon"; settings.thought_level = "high"; }
      if (scenario === "reset-effort" && params.configId === "mode") settings.thought_level = "high";
      reply(id, { configOptions: configOptions() });
    } else if (method === "test/first") first = id;
    else if (method === "test/second") {
      const text = "汉字😀\u2028a\u2029b";
      const data = Buffer.from("non-json noise\n" + frame({ method: "future/event", params: { text } }) +
        frame({ id, result: text }) + frame({ id: first, result: params.value }));
      const split = data.indexOf("😀") + 1;
      process.stdout.write(data.subarray(0, split));
      setTimeout(() => process.stdout.write(data.subarray(split)), 15);
    } else if (method === "session/prompt") {
      prompt = id;
      send({ id: "unsupported", method: "future/tool", params: {} });
      send({ id, method: "session/request_permission", params: {
        sessionId: params.sessionId, options: [{ optionId: "once", kind: "allow_once" }]
      } });
    } else if (method === "session/cancel") reply(prompt, { stopReason: "cancelled" });
    else if (!method && id === prompt) reply(prompt, msg.result);
    else if (method === "test/tree") {
      const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000);console.log('ready')"], { stdio: ["ignore", "pipe", "ignore"] });
      child.stdout.once("data", () => { log({ childPid: child.pid }); reply(id, child.pid); });
    } else if (method === "test/exit") process.exit(7);
    else if (method === "test/eof") { process.stdout.end(); setInterval(() => {}, 1000); }
    else if (method === "test/auth") send({ id, error: { code: -32000, message: "private-detail" } });
    else if (method !== "test/wait" && method) send({ id, error: { code: -32601, message: "unknown" } });
  });
} else process.exit(2);
`;
