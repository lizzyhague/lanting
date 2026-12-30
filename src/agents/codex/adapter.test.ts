import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import type { AgentEvent, ApprovalAsk, SessionOptions } from "../types.ts";
import { CodexAdapter, toolActivity } from "./adapter.ts";

/** Fake codex app-server: in one round it says an interim line, runs a command needing approval, then gives the final answer. */
const FAKE_APP_SERVER = `#!/usr/bin/env node
import { appendFileSync, existsSync, unlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createInterface } from "node:readline";
const directory = path.dirname(fileURLToPath(import.meta.url));
appendFileSync(path.join(directory, "starts"), "x");
appendFileSync(path.join(directory, "start-proxies"), (process.env.https_proxy ?? "direct") + "\\n");
const send = (message) => console.log(JSON.stringify(message));
let instructions = null;
let turn = 0;
const settings = [];
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  const p = m.params ?? {};
  if (m.method === "initialize") {
    send({ id: m.id, result: { userAgent: "fake", codexHome: "/tmp", platformFamily: "unix", platformOs: "linux" } });
  } else if (m.method === "thread/start") {
    instructions = p.developerInstructions;
    send({ id: m.id, result: { thread: { id: "thread-1" } } });
  } else if (m.method === "thread/resume") {
    instructions = p.developerInstructions;
    send({ id: m.id, result: { thread: { id: p.threadId } } });
  } else if (m.method === "thread/delete") {
    if (p.threadId === "gone") send({ id: m.id, error: { code: -32600, message: "no rollout found for thread id gone" } });
    else if (p.threadId === "broken") send({ id: m.id, error: { code: -32603, message: "disk error" } });
    else send({ id: m.id, result: {} });
  } else if (m.method === "thread/settings/update") {
    settings.push(p);
    send({ id: m.id, result: {} });
  } else if (m.method === "model/list") {
    const crash = path.join(directory, "crash-on-model-list");
    if (existsSync(crash)) {
      unlinkSync(crash);
      process.exit(1);
    }
    send({ id: m.id, result: { nextCursor: null, data: [
      { id: "gpt-a", displayName: "GPT A", description: "fast", hidden: false, defaultReasoningEffort: "medium",
        supportedReasoningEfforts: [{ reasoningEffort: "low", description: "" }, { reasoningEffort: "medium", description: "" }] },
      { id: "gpt-hidden", displayName: "Hidden", description: "", hidden: true, supportedReasoningEfforts: [] },
    ] } });
  } else if (m.method === "permissionProfile/list") {
    send({ id: m.id, result: { nextCursor: null, data: [
      { id: ":read-only", description: null, allowed: true },
      { id: ":workspace", description: "project only", allowed: true },
      { id: ":danger-full-access", description: null, allowed: true },
      { id: ":locked", description: null, allowed: false },
    ] } });
  } else if (m.method === "thread/compact/start") {
    turn += 1;
    const turnId = "turn-" + turn;
    send({ id: m.id, result: {} });
    send({ method: "turn/started", params: { threadId: "thread-1", turn: { id: turnId } } });
    send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: turnId, status: "completed", error: null } } });
  } else if (m.method === "account/rateLimits/read") {
    appendFileSync(path.join(directory, "quota-reads"), "x");
    if (existsSync(path.join(directory, "quota-fails"))) {
      send({ id: m.id, error: { code: -32603, message: "quota down" } });
      return;
    }
    setTimeout(() => send({ id: m.id, result: { rateLimits: null, rateLimitsByLimitId: { codex: {
      limitId: "codex", limitName: null,
      primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1700000000 },
      secondary: { usedPercent: null, windowDurationMins: 10080, resetsAt: null },
    } } } }), 20);
  } else if (m.method === "turn/start" && p.input[0].text === "usage") {
    turn += 1;
    const turnId = "turn-" + turn;
    send({ id: m.id, result: { turn: { id: turnId } } });
    // Usage notifications are recorded even when they don't belong to this round.
    send({ method: "thread/tokenUsage/updated", params: { threadId: "thread-1", turnId: "other",
      tokenUsage: { last: { totalTokens: 2500 }, total: { totalTokens: 9000 }, modelContextWindow: 10000 } } });
    send({ method: "item/completed", params: { threadId: "thread-1", turnId, item: { type: "agentMessage", id: "u", text: "ok" } } });
    send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: turnId, status: "completed", error: null } } });
  } else if (m.method === "turn/start" && p.input[0].text === "settings") {
    turn += 1;
    const turnId = "turn-" + turn;
    send({ id: m.id, result: { turn: { id: turnId } } });
    const text = JSON.stringify(settings);
    send({ method: "item/completed", params: { threadId: "thread-1", turnId, item: { type: "agentMessage", id: "s", text } } });
    send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: turnId, status: "completed", error: null } } });
  } else if (m.method === "turn/start") {
    turn += 1;
    const turnId = "turn-" + turn;
    const text = p.input[0].text;
    send({ id: m.id, result: { turn: { id: turnId } } });
    const n = (method, params) => send({ method, params: { threadId: "thread-1", turnId, ...params } });
    n("turn/started", { turn: { id: turnId } });
    if (text === "hang") return;
    if (text.startsWith("events:")) {
      for (const event of JSON.parse(text.slice("events:".length))) n(event.method, event.params);
      n("turn/completed", { turn: { id: turnId, status: "completed", error: null } });
      return;
    }
    if (text === "file approval" || text === "permissions approval") {
      globalThis.pendingTurn = turnId;
      send({ id: "approval-1", method: text === "file approval"
        ? "item/fileChange/requestApproval" : "item/permissions/requestApproval",
        params: { threadId: "thread-1", turnId, reason: "Allow changes", permissions: { network: { enabled: true } } } });
      return;
    }
    n("item/agentMessage/delta", { itemId: "m1", delta: "Let me check" });
    n("item/completed", { item: { type: "agentMessage", id: "m1", text: "Let me check" } });
    n("item/started", { item: { type: "commandExecution", id: "c1", command: "ls -la" } });
    send({ id: "approval-1", method: "item/commandExecution/requestApproval",
      params: { threadId: "thread-1", turnId, itemId: "c1", startedAtMs: 1, command: "ls -la", reason: null } });
    globalThis.pendingTurn = turnId;
  } else if (m.id === "approval-1") {
    const turnId = globalThis.pendingTurn;
    const n = (method, params) => send({ method, params: { threadId: "thread-1", turnId, ...params } });
    const answer = (m.result.decision ?? JSON.stringify(m.result)) + "|" + instructions;
    n("item/agentMessage/delta", { itemId: "m2", delta: answer });
    n("item/completed", { item: { type: "agentMessage", id: "m2", text: answer } });
    n("turn/completed", { turn: { id: turnId, status: "completed", error: null } });
  } else if (m.method === "turn/interrupt") {
    send({ id: m.id, result: {} });
    send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: p.turnId, status: "interrupted", error: null } } });
  }
});
`;

async function setup(t: test.TestContext, env: NodeJS.ProcessEnv = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "lanting-codex-adapter-"));
  const executable = path.join(directory, "codex");
  await writeFile(executable, FAKE_APP_SERVER);
  await chmod(executable, 0o700);
  const asks: ApprovalAsk[] = [];
  const options: SessionOptions = {
    cwd: directory,
    systemPrompt: "group rules",
    settings: { model: null, effort: null, permission: null },
    requestApproval: async (ask) => {
      asks.push(ask);
      return { decision: "allow", message: "" };
    },
  };
  const previousDirectory = process.cwd();
  process.chdir(directory);
  const environment = { HTTP_PROXY: undefined, HTTPS_PROXY: undefined, ALL_PROXY: undefined, http_proxy: undefined, https_proxy: undefined, all_proxy: undefined, ...env };
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(environment)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const adapter = new CodexAdapter({ executable });
  t.after(async () => {
    await adapter.close();
    process.chdir(previousDirectory);
    for (const [key, value] of saved) value === undefined ? delete process.env[key] : process.env[key] = value;
    await rm(directory, { recursive: true, force: true });
  });
  return {
    adapter,
    options,
    asks,
    starts: path.join(directory, "starts"),
    quotaReads: path.join(directory, "quota-reads"),
    quotaFails: path.join(directory, "quota-fails"),
    crashOnModelList: path.join(directory, "crash-on-model-list"),
  };
}

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const seen: AgentEvent[] = [];
  for await (const event of events) seen.push(event);
  return seen;
}

test("a Codex turn streams text, records tool activity, asks for approval, and ends with the last message", async (t) => {
  const { adapter, options, asks } = await setup(t);
  const session = await adapter.startSession(options);
  t.after(() => session.close());
  assert.equal(session.nativeId, "thread-1");

  const events = await collect(session.send("hello"));
  assert.deepEqual(events.filter((event) => event.type === "activity").map((event) => event.activity), [
    { kind: "note", text: "Let me check" },
    { kind: "tool", toolName: "commandExecution", detail: "ls -la", toolCallId: "c1" },
  ]);
  assert.deepEqual(asks, [{ toolName: "commandExecution", detail: "ls -la" }]);
  assert.deepEqual(events.at(-1), { type: "end", outcome: "completed", text: "accept|group rules" });
});

test("Codex tool activities preserve native names and keep arguments in details", () => {
  const cases = [
    { item: { type: "commandExecution", command: "ls -la" }, toolName: "commandExecution", detail: "ls -la" },
    { item: { type: "fileChange", changes: [{ path: "src/main.ts" }, { path: "src/main.test.ts" }] },
      toolName: "fileChange", detail: "src/main.ts, src/main.test.ts" },
    { item: { type: "webSearch", query: "Node.js documentation" }, toolName: "webSearch", detail: "Node.js documentation" },
    { item: { type: "imageView", path: "diagram.png" }, toolName: "imageView", detail: "diagram.png" },
    { item: { type: "mcpToolCall", server: "docs", tool: "search" }, toolName: "docs · search", detail: "" },
    { item: { type: "dynamicToolCall", namespace: "functions", tool: "exec" }, toolName: "functions · exec", detail: "" },
  ];
  for (const { item, toolName, detail } of cases) {
    assert.deepEqual(toolActivity(item), { kind: "tool", toolName, detail });
  }
  assert.equal(toolActivity({ type: "agentMessage", text: "Hello" }), null);
});

test("Codex web activities extract nonempty search terms, URLs, and page patterns", () => {
  const url = "https://example.com/docs";
  const cases = [
    { query: "", action: { type: "openPage", url }, detail: url },
    { query: " ", action: { type: "open_page", url }, detail: url },
    { query: "fallback", action: { type: "openPage", url: " " }, detail: "fallback" },
    { query: "old query", action: { type: "search", query: "actual query" }, detail: "actual query" },
    { query: "", action: { type: "search", query: " ", queries: [" first ", "", " ", null, 7, "second"] }, detail: "first, second" },
    { query: "", action: { type: "findInPage", pattern: "keyword", url }, detail: `keyword · ${url}` },
    { query: "", action: { type: "find_in_page", pattern: "keyword", url }, detail: `keyword · ${url}` },
    { query: "fallback", action: { type: "findInPage", pattern: " ", url }, detail: `fallback · ${url}` },
    { query: "fallback", action: { type: "search", queries: ["", null] }, detail: "fallback" },
    { query: "top-level query", action: null, detail: "top-level query" },
    { query: " top-level\n query ", detail: "top-level query" },
    { query: "", action: { type: "other", url }, detail: url },
    { query: " ", action: {}, detail: "" },
    { query: "x".repeat(300), detail: "x".repeat(240) },
  ];
  for (const { detail, ...fields } of cases) {
    assert.deepEqual(toolActivity({ type: "webSearch", ...fields }), { kind: "tool", toolName: "webSearch", detail });
  }
});

test("completed Codex tools fill in details by item id without duplicating activities or consuming the final reply", async (t) => {
  const { adapter, options } = await setup(t);
  const session = await adapter.startSession(options);
  t.after(() => session.close());
  const notifications = [
    { method: "item/completed", params: { item: { type: "agentMessage", text: "Let me search" } } },
    { method: "item/started", params: { item: { type: "webSearch", id: "search-1", query: "", action: null } } },
    { method: "item/started", params: { item: { type: "webSearch", id: "search-2", query: "keep this query" } } },
    { method: "item/agentMessage/delta", params: { delta: "Answer" } },
    { method: "item/completed", params: { item: { type: "agentMessage", text: "Answer" } } },
    { method: "item/completed", params: { item: { type: "webSearch", id: "search-2", query: " " } } },
    { method: "item/completed", params: { item: { type: "webSearch", id: "search-1", query: "",
      action: { type: "openPage", url: "https://example.com/docs" } } } },
    { method: "item/completed", params: { item: { type: "webSearch", id: "search-1", query: "",
      action: { type: "openPage", url: "https://example.com/docs" } } } },
  ];
  const events = await collect(session.send(`events:${JSON.stringify(notifications)}`));
  assert.deepEqual(events, [
    { type: "activity", activity: { kind: "note", text: "Let me search" } },
    { type: "activity", activity: { kind: "tool", toolName: "webSearch", toolCallId: "search-1", detail: "" } },
    { type: "activity", activity: { kind: "tool", toolName: "webSearch", toolCallId: "search-2", detail: "keep this query" } },
    { type: "text", delta: "Answer" },
    { type: "activity.update", toolCallId: "search-1", activity: {
      kind: "tool", toolName: "webSearch", toolCallId: "search-1", detail: "https://example.com/docs",
    } },
    { type: "end", outcome: "completed", text: "Answer" },
  ]);
});

test("a Codex tool first seen on completion is recorded and can be updated", async (t) => {
  const { adapter, options } = await setup(t);
  const session = await adapter.startSession(options);
  t.after(() => session.close());
  const notifications = [
    { method: "item/completed", params: { item: { type: "agentMessage", text: "Searching" } } },
    { method: "item/completed", params: { item: { type: "webSearch", id: "search-1", query: "first query" } } },
    { method: "item/completed", params: { item: { type: "webSearch", id: "search-1", query: "updated query" } } },
    { method: "item/completed", params: { item: { type: "agentMessage", text: "Done" } } },
  ];
  assert.deepEqual(await collect(session.send(`events:${JSON.stringify(notifications)}`)), [
    { type: "activity", activity: { kind: "note", text: "Searching" } },
    { type: "activity", activity: { kind: "tool", toolName: "webSearch", toolCallId: "search-1", detail: "first query" } },
    { type: "activity.update", toolCallId: "search-1", activity: {
      kind: "tool", toolName: "webSearch", toolCallId: "search-1", detail: "updated query",
    } },
    { type: "end", outcome: "completed", text: "Done" },
  ]);
});

test("Codex file and permissions approvals keep native English names and their existing responses", async (t) => {
  const { adapter, options, asks } = await setup(t);
  const session = await adapter.startSession(options);
  t.after(() => session.close());
  assert.deepEqual((await collect(session.send("file approval"))).at(-1), {
    type: "end", outcome: "completed", text: "accept|group rules",
  });
  assert.deepEqual((await collect(session.send("permissions approval"))).at(-1), {
    type: "end", outcome: "completed", text: '{"permissions":{"network":{"enabled":true}},"scope":"turn"}|group rules',
  });
  assert.deepEqual(asks, [
    { toolName: "fileChange", detail: "Allow changes" },
    { toolName: "permissions", detail: 'Allow changes\n{"network":{"enabled":true}}' },
  ]);
});

test("interrupting a Codex turn ends it as interrupted, and resume keeps the thread id", async (t) => {
  const { adapter, options } = await setup(t);
  const session = await adapter.resumeSession("thread-1", options);
  t.after(() => session.close());
  const events = session.send("hang");
  const collected = collect(events);
  await new Promise((resolve) => setTimeout(resolve, 100));
  await session.interrupt();
  const seen = await collected;
  assert.deepEqual(seen.at(-1), { type: "end", outcome: "interrupted", text: "" });
  assert.equal(session.alive, true);
  await session.close();
  assert.equal(session.alive, false);
});

test("the Codex catalog lists visible models and the allowed permission profiles", async (t) => {
  const { adapter, options, starts } = await setup(t);
  adapter.start();
  const catalog = {
    models: await adapter.features.models!(options.cwd),
    permissions: await adapter.features.permissions!(options.cwd),
  };
  assert.deepEqual(catalog.models.map((model) => [model.id, model.label, model.efforts]), [
    ["gpt-a", "GPT A", ["low", "medium"]],
  ]);
  assert.deepEqual(catalog.permissions.map((item) => [item.id, item.label, item.labelText?.key, item.danger ?? false]), [
    [":read-only", "Read only", "permission.codex.readOnly", false],
    [":workspace", "Auto (can edit the project)", "permission.codex.workspace", false],
    [":danger-full-access", "Full access", "permission.codex.fullAccess", true],
  ]);
  assert.equal((await readFile(starts, "utf8")).length, 1, "模型和权限共用同一个常驻进程");
});

test("without a proxy, all Codex proxy choices reuse the warmed resident and coalesce quota reads", async (t) => {
  const { adapter, options, starts, quotaReads } = await setup(t, { NO_PROXY: "localhost", HTTPS_PROXY: " " });
  adapter.start();
  for (const useProxy of [undefined, true, false]) {
    assert.equal((await adapter.features.models!(options.cwd, useProxy)).length, 1);
    assert.equal((await adapter.features.permissions!(options.cwd, useProxy)).length, 3);
  }
  const request = { nativeId: "thread-1", cwd: options.cwd, reason: "view" as const, session: async () => null };
  const results = await Promise.all([
    adapter.features.usage!(request),
    adapter.features.usage!({ ...request, useProxy: true }),
    adapter.features.usage!({ ...request, nativeId: "thread-2", useProxy: false }),
  ]);
  assert.deepEqual(results[0], results[1]);
  assert.deepEqual(results[0], results[2]);
  assert.equal(await readFile(quotaReads, "utf8"), "x");
  await adapter.features.usage!({ ...request, useProxy: false });
  assert.equal(await readFile(quotaReads, "utf8"), "xx");
  await adapter.close();
  await assert.rejects(adapter.features.models!(options.cwd, false), /closed/u);
  assert.equal((await readFile(starts, "utf8")).length, 1);
});

test("with a proxy, Codex starts a separate direct resident on demand and coalesces reads per resident", async (t) => {
  const { adapter, options, starts, quotaReads } = await setup(t, { https_proxy: "http://proxy.invalid:8080" });
  adapter.start();
  await adapter.features.models!(options.cwd, true);
  assert.equal((await readFile(starts, "utf8")).length, 1);
  const request = { nativeId: "thread-1", cwd: options.cwd, reason: "view" as const, session: async () => null };
  const results = await Promise.all([
    adapter.features.usage!(request),
    adapter.features.usage!({ ...request, useProxy: true }),
    adapter.features.usage!({ ...request, useProxy: false }),
    adapter.features.usage!({ ...request, useProxy: false }),
  ]);
  for (const parts of results) assert.deepEqual(parts, results[0]);
  assert.equal(await readFile(quotaReads, "utf8"), "xx");
  assert.equal((await readFile(starts, "utf8")).length, 2);
  assert.deepEqual((await readFile(path.join(options.cwd, "start-proxies"), "utf8")).trim().split("\n"), [
    "http://proxy.invalid:8080", "direct",
  ]);
  await adapter.features.models!(options.cwd, false);
  await adapter.features.permissions!(options.cwd, false);
  assert.equal((await readFile(starts, "utf8")).length, 2);
});

test("the resident Codex process restarts on the next catalog request after it exits", async (t) => {
  const { adapter, options, starts, crashOnModelList } = await setup(t);
  await adapter.features.permissions!(options.cwd);
  await writeFile(crashOnModelList, "");
  await assert.rejects(adapter.features.models!(options.cwd), /exited/u);
  await adapter.features.models!(options.cwd);
  assert.equal((await readFile(starts, "utf8")).length, 2);
});

test("a closed Codex adapter does not restart its resident process", async (t) => {
  const { adapter, options, starts } = await setup(t);
  await adapter.features.models!(options.cwd);
  await adapter.close();
  await assert.rejects(adapter.features.models!(options.cwd), /closed/u);
  assert.equal((await readFile(starts, "utf8")).length, 1);
});

test("Codex settings are applied after the thread opens, and compaction waits for its turn to finish", async (t) => {
  const { adapter, options } = await setup(t);
  const settings = { model: "gpt-a", effort: "low", permission: ":workspace" };
  const session = await adapter.resumeSession("thread-1", { ...options, settings });
  t.after(() => session.close());
  await adapter.features.compact!(session);
  const events = await collect(session.send("settings"));
  assert.deepEqual(JSON.parse((events.at(-1) as { text: string }).text), [
    { threadId: "thread-1", model: "gpt-a", effort: "low", permissions: ":workspace" },
  ]);
});

test("a Codex session with default settings sends no settings update", async (t) => {
  const { adapter, options } = await setup(t);
  const session = await adapter.startSession(options);
  t.after(() => session.close());
  const events = await collect(session.send("settings"));
  assert.equal((events.at(-1) as { text: string }).text, "[]");
});

test("deleting a Codex thread treats an already missing thread as deleted", async (t) => {
  const { adapter, options } = await setup(t);
  await adapter.features.deleteSession!("thread-1", options.cwd);
  await adapter.features.deleteSession!("gone", options.cwd);
  await assert.rejects(adapter.features.deleteSession!("broken", options.cwd), /disk error/u);
});

test("Codex usage reads quota from the resident server and context from the turn's token usage", async (t) => {
  const { adapter, options, quotaReads, quotaFails } = await setup(t);
  const usage = adapter.features.usage!;
  const request = { nativeId: "thread-1", cwd: options.cwd, reason: "view" as const, session: async () => null };
  const quota = [
    { kind: "quota", window: { minutes: 300 }, left: 75, resetsAt: new Date(1700000000 * 1000).toISOString() },
    { kind: "quota", window: { minutes: 10_080 }, left: null },
  ];
  assert.deepEqual(await usage(request), [{ kind: "context", percent: null, approximate: true }, ...quota]);

  const session = await adapter.startSession(options);
  await collect(session.send("usage"));
  await session.close();
  // Context survives after the process closes; two simultaneous queries share one request.
  const before = (await readFile(quotaReads, "utf8")).length;
  const [first, second] = await Promise.all([usage(request), usage(request)]);
  assert.deepEqual(first, [{ kind: "context", percent: 25, approximate: true }, ...quota]);
  assert.deepEqual(second, first);
  assert.equal((await readFile(quotaReads, "utf8")).length, before + 1);

  await writeFile(quotaFails, "");
  assert.deepEqual(await usage(request), [{ kind: "context", percent: 25, approximate: true }, { kind: "unavailable" }]);
});
