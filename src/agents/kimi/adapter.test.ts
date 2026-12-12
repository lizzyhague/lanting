import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { englishText, localText } from "../../i18n/text.ts";
import type { AgentEvent, AgentSession, ApprovalAnswer, ApprovalAsk, SessionOptions } from "../types.ts";
import { KIMI_PERMISSIONS, KimiAdapter, modelOptions, quotaParts } from "./adapter.ts";
import { FAKE_KIMI } from "./fake-kimi.test-support.ts";
import { LocalKimiService } from "./local-service.ts";
import { KimiSession, toolActivity } from "./session.ts";

const LOGIN_REQUIRED = localText("error.kimiLogin");
const QUOTA = [
  { kind: "quota", window: { minutes: 300 }, left: 75, resetsAt: "2030-01-01T12:00:00.000Z" },
  { kind: "quota", window: { name: "Monthly" }, left: 87.5 },
];

type Approval = { ask: ApprovalAsk; signal: AbortSignal | undefined; resolve: (answer: ApprovalAnswer) => void };

async function setup(t: test.TestContext, env: Record<string, string> = {}): Promise<{ adapter: KimiAdapter; cwd: string }> {
  const cwd = await mkdtemp(path.join(tmpdir(), "lanting-kimi-adapter-"));
  const executable = path.join(cwd, "fake-kimi.mjs");
  await writeFile(executable, FAKE_KIMI, "utf8");
  await chmod(executable, 0o700);
  await writeFile(path.join(cwd, "git"), "#!/bin/sh\necho .git/info/exclude\n", { mode: 0o700 });
  env = { PATH: cwd + path.delimiter + process.env.PATH, HTTPS_PROXY: "", HTTP_PROXY: "", ALL_PROXY: "",
    https_proxy: "", http_proxy: "", all_proxy: "", ...env };
  const adapter = new KimiAdapter({ executable, stateDirectory: path.join(cwd, "state") });
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(env)) { saved.set(key, process.env[key]); process.env[key] = value; }
  t.after(async () => {
    await adapter.close();
    for (const [key, value] of saved) value === undefined ? delete process.env[key] : process.env[key] = value;
    await rm(cwd, { recursive: true, force: true });
  });
  return { adapter, cwd };
}

function options(cwd: string, settings = { model: null, effort: null, permission: null } as SessionOptions["settings"], approvals: Approval[] = []): SessionOptions {
  return {
    cwd,
    systemPrompt: "GROUP RULES",
    settings,
    requestApproval: (ask, signal) => new Promise((resolve) => approvals.push({ ask, signal, resolve })),
  };
}

async function drain(session: AgentSession, text: string): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of session.send(text)) events.push(event);
  return events;
}

function endOf(events: AgentEvent[]): Extract<AgentEvent, { type: "end" }> {
  const event = events.at(-1);
  assert.equal(event?.type, "end");
  return event as Extract<AgentEvent, { type: "end" }>;
}

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, "Timed out waiting for Kimi");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("catalog maps Kimi models and thinking levels without creating a session", async (t) => {
  const { adapter, cwd } = await setup(t);
  assert.equal(adapter.kind, "kimi");
  assert.equal(adapter.closeAfterTurn, true);
  assert.deepEqual(Object.keys(adapter.features), ["compact", "models", "permissions", "usage", "deleteSession"]);
  assert.deepEqual(await adapter.features.models!(cwd), [
    { id: "kimi-code/default", label: "K2.8 Preview", description: "", efforts: ["low", "high", "max"], defaultEffort: "max" },
    { id: "kimi-code/k3", label: "K3", description: "Kimi K3", efforts: ["low", "high"], defaultEffort: "high" },
  ]);
  assert.deepEqual(await adapter.features.permissions!(cwd), [...KIMI_PERMISSIONS]);
  assert.deepEqual(JSON.parse(await readFile(path.join(cwd, "sessions.json"), "utf8")), {});
});

test("group rules are appended to the native profile, never to user messages", async (t) => {
  const { adapter, cwd } = await setup(t);
  const settings = { model: "kimi-code/k3", effort: "high", permission: "ask" };
  const session = await adapter.startSession(options(cwd, settings));
  t.after(() => session.close());
  const id = session.nativeId!;
  const first = endOf(await drain(session, "hello"));
  assert.equal(first.text, "echo:hello");
  const state = JSON.parse(endOf(await drain(session, "state")).text);
  const profile = state.settings.profile;
  assert.match(profile, /^lanting-[a-f0-9]{24}$/u);
  const content = await readFile(path.join(cwd, ".kimi-code", "agents", profile + ".md"), "utf8");
  assert.ok(content.endsWith("${base_prompt}\n\nGROUP RULES\n"));
  assert.deepEqual(state.settings, { profile, permission_mode: "manual", model: "kimi-code/k3", thinking: "high" });
  assert.equal(state.prompts.filter((prompt: string) => prompt.includes("GROUP RULES")).length, 0);
  await session.close();

  const resumed = await adapter.resumeSession(id, { ...options(cwd, { ...settings, effort: "low" }), systemPrompt: "changed" });
  t.after(() => resumed.close());
  const after = JSON.parse(endOf(await drain(resumed, "state")).text);
  assert.equal(after.session, id);
  assert.equal(after.settings.profile, profile);
  assert.equal(after.settings.thinking, "low");
  assert.equal(after.prompts.filter((prompt: string) => prompt.includes("GROUP RULES")).length, 0);
});

test("drops thought chunks, streams text and tool activity, asks once, and records context usage", async (t) => {
  const { adapter, cwd } = await setup(t);
  const approvals: Approval[] = [];
  const session = await adapter.startSession(options(cwd, { model: null, effort: null, permission: "ask" }, approvals));
  t.after(() => session.close());
  const turn = drain(session, "tool");
  await waitFor(() => approvals.length === 1);
  assert.deepEqual(approvals[0]!.ask, { toolName: "bash", detail: "pwd" });
  approvals[0]!.resolve({ decision: "allow", message: "" });
  const events = await turn;
  assert.deepEqual(events.filter((event) => event.type === "activity").map((event) => event.activity), [
    { kind: "note", text: "Let me check" },
    { kind: "tool", toolName: "bash", detail: "", toolCallId: "t-1" },
  ]);
  assert.deepEqual(events.filter((event) => event.type === "activity.update"), [{
    type: "activity.update", toolCallId: "t-1", activity: { kind: "tool", toolName: "bash", detail: "pwd", toolCallId: "t-1" },
  }]);
  assert.equal(endOf(events).text, "approved");
  assert.deepEqual(await adapter.features.usage!({ nativeId: session.nativeId!, cwd, reason: "turn", session: async () => null }), [
    { kind: "context", percent: 25 }, ...QUOTA,
  ]);
});

test("a later tool update fills in the detail but keeps the first tool name", async (t) => {
  const { adapter, cwd } = await setup(t);
  const session = await adapter.startSession(options(cwd));
  t.after(() => session.close());
  const events = await drain(session, "read");
  assert.deepEqual(events.filter((event) => event.type === "activity").map((event) => event.activity), [
    { kind: "tool", toolName: "Read", detail: "", toolCallId: "r-1" },
  ]);
  assert.deepEqual(events.filter((event) => event.type === "activity.update"), [{
    type: "activity.update", toolCallId: "r-1", activity: { kind: "tool", toolName: "Read", detail: "/w/a.md", toolCallId: "r-1" },
  }]);
});

test("always approve and denial both select one-time options", async (t) => {
  const { adapter, cwd } = await setup(t);
  const auto = await adapter.startSession(options(cwd, { model: null, effort: null, permission: "always-approve" }));
  t.after(() => auto.close());
  assert.equal(endOf(await drain(auto, "tool")).text, "approved");

  const approvals: Approval[] = [];
  const ask = await adapter.startSession(options(cwd, { model: null, effort: null, permission: "ask" }, approvals));
  t.after(() => ask.close());
  const turn = drain(ask, "tool");
  await waitFor(() => approvals.length === 1);
  approvals[0]!.resolve({ decision: "deny", message: "no" });
  assert.equal(endOf(await turn).text, "rejected");
});

test("cancels AskUserQuestion without showing approval or choosing an answer", async (t) => {
  const { adapter, cwd } = await setup(t);
  for (const permission of ["ask", "always-approve"]) {
    const approvals: Approval[] = [];
    const session = await adapter.startSession(options(cwd, { model: null, effort: null, permission }, approvals));
    t.after(() => session.close());
    const events = await drain(session, "question");
    assert.equal(endOf(events).outcome, "completed");
    assert.deepEqual(JSON.parse(endOf(events).text), { first: { kind: "skipped" }, "q-97": { kind: "skipped" } });
    assert.equal(approvals.length, 0);
    assert.deepEqual(events.filter((event) => event.type === "activity").map((event) => event.activity), [{
      kind: "denied",
      toolName: "Question",
      toolKey: "tool.question",
      message: "In the group chat, AIs don't ask you questions directly; questions go in the reply.",
      messageText: localText("denied.askInReply"),
    }]);
    await session.close();
  }
});

test("interrupts a turn and maps auth, early stops and crashes", async (t) => {
  const { adapter, cwd } = await setup(t);
  const session = await adapter.startSession(options(cwd));
  t.after(() => session.close());
  const held = session.send("hold")[Symbol.asyncIterator]();
  assert.deepEqual((await held.next()).value, { type: "text", delta: "working" });
  await session.interrupt();
  assert.deepEqual((await held.next()).value, { type: "end", outcome: "interrupted", text: "working" });
  assert.equal(endOf(await drain(session, "refuse")).outcome, "failed");
  const unauthorized = endOf(await drain(session, "unauthorized"));
  assert.equal(unauthorized.error, englishText(LOGIN_REQUIRED));
  assert.deepEqual(unauthorized.errorText, LOGIN_REQUIRED);
  const second = await adapter.startSession(options(cwd));
  assert.equal(endOf(await drain(second, "crash")).outcome, "failed");
  await new Promise((resolve) => setTimeout(resolve, 100));
  const recovered = await adapter.resumeSession(second.nativeId!, options(cwd));
  assert.equal(endOf(await drain(recovered, "hello")).text, "echo:hello");
  await recovered.close();
});

test("deletes native sessions and rewrites login failure while opening", async (t) => {
  const { adapter, cwd } = await setup(t);
  const session = await adapter.startSession(options(cwd));
  const id = session.nativeId!;
  await session.close();
  await adapter.features.deleteSession!(id, cwd);
  await adapter.features.deleteSession!(id, cwd);
  assert.deepEqual(JSON.parse(await readFile(path.join(cwd, "sessions.json"), "utf8")), {});

  await writeFile(path.join(cwd, "unauthorized"), "");
  await assert.rejects(adapter.startSession(options(cwd)), new RegExp(englishText(LOGIN_REQUIRED).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("model and tool helpers tolerate empty model lists and partial tool records", () => {
  assert.deepEqual(modelOptions([]), []);
  assert.deepEqual(toolActivity("Read", { path: "/x" }), {
    kind: "tool", toolName: "Read", detail: "/x",
  });
});


test("tool details include search patterns and their scope", () => {
  assert.deepEqual(toolActivity("Grep", { pattern: "tool_call", path: "src" }), {
    kind: "tool", toolName: "Grep", detail: "tool_call · src",
  });
  assert.deepEqual(toolActivity("Glob", { glob: "**/*.ts" }), {
    kind: "tool", toolName: "Glob", detail: "**/*.ts",
  });
});

async function starts(cwd: string): Promise<string[]> {
  return (await readFile(path.join(cwd, "starts"), "utf8")).trim().split("\n").map((line) => line.split(" ")[0]!);
}

test("concurrent groups share a service and isolate profiles, approvals and cancellation", async (t) => {
  const { adapter, cwd } = await setup(t);
  const left: Approval[] = [];
  const right: Approval[] = [];
  const a = await adapter.startSession({ ...options(cwd, undefined, left), useProxy: false });
  const turnA = drain(a, "tool");
  await waitFor(() => left.length > 0);
  const b = await adapter.startSession({ ...options(cwd, undefined, right), systemPrompt: "OTHER RULES", useProxy: true });
  const turnB = drain(b, "tool");
  await waitFor(() => right.length > 0);
  await a.interrupt();
  assert.equal(endOf(await turnA).outcome, "interrupted");
  assert.equal(left[0]!.signal?.aborted, true);
  assert.equal(right[0]!.signal?.aborted, false);
  right[0]!.resolve({ decision: "allow", message: "" });
  assert.equal(endOf(await turnB).text, "approved");
  assert.deepEqual(await starts(cwd), ["direct"]);
  const sessions = JSON.parse(await readFile(path.join(cwd, "sessions.json"), "utf8"));
  assert.equal(Object.keys(sessions).length, 2);
  assert.notEqual(sessions[a.nativeId!].settings.profile, sessions[b.nativeId!].settings.profile);
  assert.equal((await readdir(path.join(cwd, ".kimi-code", "agents"))).length, 2);
  assert.equal((await readFile(path.join(cwd, ".git/info/exclude"), "utf8")).trim(), "**/.kimi-code/agents/lanting-*.md");
  await Promise.all([a.close(), b.close()]);
});

test("the second resident starts only on demand and proxy settings survive concurrent opens", async (t) => {
  const { adapter, cwd } = await setup(t, { HTTPS_PROXY: "http://proxy.invalid" });
  await assert.rejects(starts(cwd), { code: "ENOENT" });
  const [a, b] = await Promise.all([adapter.startSession(options(cwd)), adapter.startSession({ ...options(cwd), useProxy: true })]);
  assert.deepEqual(await starts(cwd), ["proxy"]);
  await a.close();
  await b.close();
  const direct = await adapter.startSession({ ...options(cwd), useProxy: false });
  assert.equal(JSON.parse(endOf(await drain(direct, "state")).text).proxy, "direct");
  await direct.close();
  await adapter.features.models!(cwd, true);
  await adapter.features.models!(cwd, false);
  assert.deepEqual(await starts(cwd), ["proxy", "direct"]);
  assert.equal((await readdir(path.join(cwd, ".kimi-code", "agents"))).length, 1);
});

test("a failed socket ends only its own session and does not replay old turns", async (t) => {
  const { adapter, cwd } = await setup(t);
  const a = await adapter.startSession(options(cwd));
  const b = await adapter.startSession(options(cwd));
  assert.equal(endOf(await drain(a, "disconnect")).outcome, "failed");
  assert.equal(endOf(await drain(b, "check")).text, "echo:check");
  await b.close();
});

test("refuses to write group rules through a symlink", async (t) => {
  const { adapter, cwd } = await setup(t);
  await symlink(cwd, path.join(cwd, ".kimi-code"));
  await assert.rejects(adapter.startSession(options(cwd)), { code: "EEXIST" });
  await assert.rejects(readdir(path.join(cwd, "agents")), { code: "ENOENT" });
});

test("a declined prompt fails without waiting for an event that will never arrive", { timeout: 15_000 }, async (t) => {
  const { adapter, cwd } = await setup(t);
  const session = await adapter.startSession(options(cwd));
  const end = endOf(await drain(session, "declined"));
  assert.equal(end.outcome, "failed");
  assert.match(end.error!, /did not accept/u);
  await session.close();
});

test("closing a turn and resuming an abandoned session both clear only their own background work", async (t) => {
  const { adapter, cwd } = await setup(t);
  const a = await adapter.startSession(options(cwd));
  const b = await adapter.startSession(options(cwd));
  assert.equal(endOf(await drain(a, "background")).outcome, "completed");
  assert.equal(endOf(await drain(b, "background")).outcome, "completed");
  await a.close();
  const cancellations = async () => (await readFile(path.join(cwd, "cancelled"), "utf8")).trim().split("\n");
  assert.deepEqual(await cancellations(), [a.nativeId]);
  // Simulate a missed close by opening another handle to B while work is still pending.
  const resumed = await adapter.resumeSession(b.nativeId!, options(cwd));
  assert.deepEqual(await cancellations(), [a.nativeId, b.nativeId]);
  assert.equal(endOf(await drain(resumed, "hello")).text, "echo:hello");
  await Promise.all([b.close(), resumed.close()]);
  assert.deepEqual(await cancellations(), [a.nativeId, b.nativeId]);
});

test("two groups racing to replace a crashed resident launch and reap a single replacement", async (t) => {
  const { adapter, cwd } = await setup(t);
  const launch = t.mock.method(LocalKimiService, "start");
  const a = await adapter.startSession(options(cwd));
  const b = await adapter.startSession(options(cwd));
  const old = await launch.mock.calls[0]!.result!;
  assert.equal(endOf(await drain(a, "crash")).outcome, "failed");
  await waitFor(() => !old.running);
  const [left, right] = await Promise.all([a, b].map((s) => adapter.resumeSession(s.nativeId!, options(cwd))));
  assert.ok(left && right);
  assert.equal(launch.mock.callCount(), 2);
  assert.deepEqual(await starts(cwd), ["direct", "direct"]);
  assert.equal(endOf(await drain(left, "a")).text, "echo:a");
  assert.equal(endOf(await drain(right, "b")).text, "echo:b");
  await Promise.all([left.close(), right.close()]);
  await adapter.close();
  const replacement = await launch.mock.calls[1]!.result!;
  assert.equal(replacement.running, false);
  const pids = (await readFile(path.join(cwd, "starts"), "utf8")).trim().split("\n");
  for (const line of pids) assert.throws(() => process.kill(Number(line.split(" ")[1]), 0), { code: "ESRCH" });
});

function usage(adapter: KimiAdapter, cwd: string, nativeId: string, useProxy = false) {
  return adapter.features.usage!({
    nativeId, cwd, useProxy, reason: "view",
    session: async () => { throw new Error("Quota queries must not open a chat session."); },
  });
}

test("Kimi quota reports only usable allowance windows and validates reset times", () => {
  const parse = (usages: unknown) => quotaParts({ kind: "ok", quota: { usages } });
  assert.deepEqual(parse({ limit5h: { usedRatio: 1.2, resetAt: "invalid" }, monthCode: { usedRatio: 0 } }), [
    { kind: "quota", window: { minutes: 300 }, left: 0 },
  ]);
  assert.deepEqual(parse({ limit5h: { usedRatio: "0" }, monthTotal: { usedRatio: -0.1, resetAt: "2030-01-01T20:00:00+08:00" } }), [
    { kind: "quota", window: { name: "Monthly" }, left: 100, resetsAt: "2030-01-01T12:00:00.000Z" },
  ]);
  for (const data of [null, { kind: "error" }, { kind: "ok", quota: { usages: { limit5h: { usedRatio: NaN } } } }]) {
    assert.deepEqual(quotaParts(data), [{ kind: "unavailable" }]);
  }
});

test("concurrent reads share only the resident's quota and retain each session's context on failure", async (t) => {
  const { adapter, cwd } = await setup(t);
  const a = await adapter.startSession(options(cwd));
  await drain(a, "hello");
  await a.close();
  const b = await adapter.startSession(options(cwd));
  const [first, second] = await Promise.all([
    usage(adapter, cwd, a.nativeId!), usage(adapter, cwd, b.nativeId!, true),
  ]);
  assert.deepEqual(first, [{ kind: "context", percent: 25 }, ...QUOTA]);
  assert.deepEqual(second, [{ kind: "context", percent: null }, ...QUOTA]);
  assert.equal(await readFile(path.join(cwd, "usage-requests"), "utf8"), "direct\n");
  await writeFile(path.join(cwd, "usage-error"), "");
  assert.deepEqual(await usage(adapter, cwd, a.nativeId!), [{ kind: "context", percent: 25 }, { kind: "unavailable" }]);
  assert.deepEqual(await starts(cwd), ["direct"]);
  await b.close();
});

test("quota queries use separate proxy routes without creating native sessions", async (t) => {
  const { adapter, cwd } = await setup(t, { HTTPS_PROXY: "http://proxy.invalid" });
  await Promise.all([usage(adapter, cwd, "a", true), usage(adapter, cwd, "b", false)]);
  const queries = await readFile(path.join(cwd, "usage-requests"), "utf8");
  assert.deepEqual(queries.trim().split("\n").sort(), ["direct", "proxy"]);
  assert.deepEqual(JSON.parse(await readFile(path.join(cwd, "sessions.json"), "utf8")), {});
});

test("compaction waits for native completion, refreshes context and preserves the session", { timeout: 20_000 }, async (t) => {
  const { adapter, cwd } = await setup(t);
  const original = await adapter.startSession(options(cwd));
  const id = original.nativeId!;
  const compact = adapter.features.compact!;
  await assert.rejects(compact(original), /No messages to compact/u);
  await drain(original, "hello");
  await original.close();
  const resumed = await adapter.resumeSession(id, options(cwd));
  const pending = compact(resumed);
  await assert.rejects(compact(resumed), /already compacting/u);
  await assert.rejects(drain(resumed, "overlap"), /already compacting/u);
  await pending;
  await resumed.close();
  assert.deepEqual(await usage(adapter, cwd, id), [{ kind: "context", percent: 10 }, ...QUOTA]);
  const after = await adapter.resumeSession(id, options(cwd));
  await drain(after, "early-compact");
  await compact(after);
  const state = JSON.parse(endOf(await drain(after, "state")).text);
  assert.equal(state.session, id);
  assert.deepEqual(state.prompts, ["hello", "early-compact", "state"]);
  assert.deepEqual(await starts(cwd), ["direct"]);
  await after.close();
});

test("compaction rejects error notices, failed items, disconnects and unconfirmed idle snapshots", { timeout: 20_000 }, async (t) => {
  const { adapter, cwd } = await setup(t);
  const session = await adapter.startSession(options(cwd));
  assert.ok(session instanceof KimiSession);
  for (const [mode, expected] of [
    ["error-compact", /Could not summarize/u],
    ["failed-item", /did not complete/u],
    ["no-start", /Timed out/u],
    ["disconnect-compact", /disconnect/u],
  ] as const) {
    await drain(session, mode);
    await assert.rejects(session.compact(mode === "no-start" ? 200 : 5000), expected);
  }
  await session.close();
});

test("compaction stays scoped to the group and closing a session releases a pending request", { timeout: 20_000 }, async (t) => {
  const { adapter, cwd } = await setup(t);
  const a = await adapter.startSession(options(cwd));
  const b = await adapter.startSession(options(cwd));
  await drain(a, "hold-compact");
  const rejected = assert.rejects(adapter.features.compact!(a), /closed during compaction/u);
  const held = b.send("hold")[Symbol.asyncIterator]();
  await held.next();
  await assert.rejects(adapter.features.compact!(b), /previous round/u);
  await b.interrupt();
  assert.equal((await held.next()).value.outcome, "interrupted");
  await drain(b, "other group");
  await adapter.features.compact!(b);
  await a.close();
  await rejected;
  assert.deepEqual(await usage(adapter, cwd, a.nativeId!), [{ kind: "context", percent: 25 }, ...QUOTA]);
  await b.close();
});
