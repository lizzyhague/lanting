import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { PathRedactor } from "../../attachments/redact.ts";
import { featureIds, type UsageRequest } from "../../features/index.ts";
import { GroupRuntime } from "../../group/runtime.ts";
import { GroupService } from "../../group/service.ts";
import { GroupStore } from "../../state/group-store.ts";
import { SettingsStore } from "../../state/settings-store.ts";
import { AgentRegistry } from "../registry.ts";
import { DEFAULT_AGENT_SETTINGS, type AgentAdapter, type AgentEvent, type AgentSession, type SessionOptions } from "../types.ts";
import { AntigravityAdapter, type AntigravityAdapterOptions } from "./adapter.ts";
import { fakeAgy } from "./fake-agy.test-support.ts";
import { ALWAYS_APPROVE } from "./settings.ts";
import { toolActivity, Turn } from "./turn.ts";

async function setup(t: test.TestContext, scenario = "normal", extra: Partial<AntigravityAdapterOptions> = {}) {
  const fake = await fakeAgy(t, scenario);
  const adapter = new AntigravityAdapter({ ...fake.options, ...extra });
  fake.managers.push(adapter);
  return { ...fake, adapter };
}

function options(cwd: string, permission: string | null = null): SessionOptions {
  return { cwd, systemPrompt: "Group rules", settings: { ...DEFAULT_AGENT_SETTINGS, permission }, useProxy: false,
    requestApproval: async () => ({ decision: "deny", message: "" }) };
}

async function send(session: AgentSession, text: string): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of session.send(text)) events.push(event);
  return events;
}

function usageRequest(cwd: string, nativeId: string, model?: string | null): UsageRequest {
  return { cwd, nativeId, reason: "view", useProxy: false, ...(model === undefined ? {} : { model }),
    session: async () => { throw new Error("Usage must not open ACP sessions."); } };
}

test("declares short-lived models, permissions, usage and deletion without resident startup", async t => {
  const fake = await setup(t);
  const { adapter } = fake;
  assert.equal(adapter.closeAfterTurn, true);
  assert.equal((adapter as AgentAdapter).start, undefined);
  assert.deepEqual(featureIds(adapter.features), ["deleteSession", "models", "permissions", "usage"]);
  const permissions = await adapter.features.permissions!(fake.options.cwd, false);
  assert.deepEqual(permissions.map(p => p.id), ["default", "accept-edits", "auto", "plan", ALWAYS_APPROVE]);
  assert.equal(permissions.find(p => p.id === "auto")?.disabled, true);
  assert.deepEqual(await fake.events(), []);
  const models = await adapter.features.models!(fake.options.cwd, false);
  assert.ok(models.some(m => m.id === "claude-opus-5-5"));
  assert.deepEqual(models.filter(m => m.id.includes("orchestrator")).map(m => [m.id, m.efforts]), [
    ["gemini-pro-orchestrator-neon", []], ["gemini-pro-orchestrator", []],
  ]);
  assert.ok((await fake.events()).every(e => e.args?.[0] === "models"));
});

test("streams only body text, folds pre-tool prose into notes and updates the same tool", async t => {
  const fake = await setup(t);
  const session = await fake.adapter.startSession(options(fake.options.cwd));
  const events = await send(session, "ask");
  assert.deepEqual(events.at(-1), { type: "end", text: "Final reply?", outcome: "completed" });
  assert.equal(events.some(e => !["text", "activity", "activity.update", "end"].includes(e.type)), false);
  assert.ok(!JSON.stringify(events).includes("Private thought"));
  assert.ok(!JSON.stringify(events).includes("Private final thought"));
  assert.ok(!JSON.stringify(events).includes("secret-data"));
  assert.ok(events.some(e => e.type === "activity" && e.activity.kind === "note" && e.activity.text === "Checking"));
  const tool = events.find(e => e.type === "activity" && e.activity.kind === "tool");
  const update = events.find(e => e.type === "activity.update");
  assert.ok(tool?.type === "activity" && update?.type === "activity.update");
  assert.equal(tool.activity.toolCallId, update.toolCallId);
  assert.equal(tool.activity.toolName, "run_command");
  assert.equal(update.activity.toolName, "run_command");
  assert.equal(update.activity.status, "failed");
  assert.equal(update.activity.output, "result");
  assert.ok(events.some(e => e.type === "activity" && e.activity.kind === "denied" &&
    (e.activity.messageText as { key: string }).key === "denied.permission"));
});

test("native permissions ask while only always-approve selects one-time allow automatically", async t => {
  const fake = await setup(t);
  let asks = 0;
  for (const permission of ["default", "accept-edits", "auto", "plan", ALWAYS_APPROVE]) {
    const session = await fake.adapter.startSession({ ...options(fake.options.cwd, permission), requestApproval: async () => {
      asks++; return { decision: "deny", message: "" };
    } });
    await send(session, "ask");
    await session.close();
  }
  assert.equal(asks, 4);
  const entries = await fake.events();
  assert.deepEqual(entries.filter(e => e.id === "permission" && e.result).map(e => e.result.outcome.optionId), ["deny", "deny", "deny", "deny", "once"]);
  assert.deepEqual(entries.filter(e => e.method === "session/set_config_option" && e.params.configId === "mode").map(e => e.params.value), ["accept-edits", "auto", "plan"]);
});

test("late tool input and repeated approvals retain the command and working directory", async t => {
  const fake = await setup(t);
  const asks: { toolName: string; detail: string }[] = [];
  const base = { ...options(fake.options.cwd), requestApproval: async (ask: { toolName: string; detail: string }) => {
    asks.push(ask); return { decision: "allow" as const, message: "" };
  } };
  const session = await fake.adapter.startSession(base);
  const events = await send(session, "late-details");
  assert.deepEqual(asks, [{ toolName: "run_command", detail: "echo late\nWorking directory: " + fake.options.cwd + "/outside" }]);
  assert.ok(events.some(e => e.type === "activity.update" && e.activity.detail === "echo late"));
  await session.close();
  const repeated = await fake.adapter.startSession(base);
  await send(repeated, "repeat");
  assert.equal(asks.length, 3);
  const choices = (await fake.events()).filter(e => ["permission", "permission-2"].includes(e.id) && e.result);
  assert.ok(choices.every(e => e.result.outcome.optionId === "once"));
});

test("foreign sessions and ambiguous or permanent-only approvals never gain permission", async t => {
  const fake = await setup(t);
  for (const text of ["foreign", "persistent", "ambiguous", "duplicate-ids"]) {
    const session = await fake.adapter.startSession(options(fake.options.cwd, ALWAYS_APPROVE));
    const events = await send(session, text);
    assert.ok(!JSON.stringify(events).includes("Foreign"));
    await session.close();
  }
  const outcomes = (await fake.events()).filter(e => e.id === "permission" && e.result).map(e => e.result.outcome);
  assert.deepEqual(outcomes, [{ outcome: "cancelled" }, { outcome: "selected", optionId: "deny" },
    { outcome: "selected", optionId: "deny" }, { outcome: "cancelled" }]);
});

test("new and resumed sessions restore settings, append system rules and pass every extra directory", async t => {
  const fake = await setup(t);
  const extra = [join(fake.options.cwd, "one"), join(fake.options.cwd, "extra dir")];
  const adapter = new AntigravityAdapter({ ...fake.options, additionalDirectories: extra });
  fake.managers.push(adapter);
  const base = { ...options(fake.options.cwd, "auto"), settings: { model: "gemini-helium", effort: "low", permission: "auto" } };
  const first = await adapter.startSession(base);
  assert.deepEqual((await send(first, "echo:User message")).at(-1), { type: "end", text: "User message", outcome: "completed" });
  const id = first.nativeId!;
  await first.close();
  const resumed = await adapter.resumeSession(id, base);
  assert.equal(resumed.nativeId, id);
  await send(resumed, "plain");
  await resumed.close();
  const entries = await fake.events();
  const starts = entries.filter(e => e.args?.[0] === "acp");
  assert.equal(starts.length, 2);
  for (const start of starts) {
    assert.deepEqual(start.args, ["acp", "--add-dir", extra[0], "--add-dir", extra[1]]);
    assert.throws(() => process.kill(-start.pid, 0), { code: "ESRCH" });
  }
  const opens = entries.filter(e => ["session/new", "session/resume"].includes(e.method));
  assert.equal(opens[1].params.sessionId, id);
  assert.ok(opens.every(e => e.params._meta.antigravity.systemPrompt.append === "Group rules"));
  assert.ok(opens.every(e => e.params._meta.antigravity.disabledTools === undefined));
  assert.equal(entries.find(e => e.method === "session/prompt").params.prompt[0].text, "echo:User message");
  assert.deepEqual(entries.filter(e => e.method === "session/set_config_option").map(e => [e.params.configId, e.params.value]),
    Array(2).fill([["model", "gemini-helium"], ["thought_level", "low"], ["mode", "auto"]]).flat());
  const models = await adapter.features.models!(fake.options.cwd, false);
  assert.equal(models.find(m => m.id === "gemini-helium")?.defaultEffort, "high");
});

test("Auto observations are isolated by exact workspace and effective proxy channel", async t => {
  const fake = await setup(t);
  const cwd = fake.options.cwd;
  const session = await fake.adapter.startSession({ ...options(cwd), useProxy: true });
  await session.close();
  const auto = async (directory: string, proxy?: boolean) => (await fake.adapter.features.permissions!(directory, proxy)).find(p => p.id === "auto")!.disabled;
  assert.equal(await auto(cwd, true), false);
  assert.equal(await auto(cwd), false);
  assert.equal(await auto(cwd, false), true);
  assert.equal(await auto(join(cwd, "global-settings"), true), true);
  await fake.scenario("no-auto");
  const direct = await fake.adapter.startSession(options(cwd));
  await direct.close();
  assert.equal(await auto(cwd, false), true);
  assert.equal(await auto(cwd, true), false);
  const environment = { ...fake.options.environment };
  delete (environment as Partial<typeof environment>).HTTPS_PROXY;
  const adapter = new AntigravityAdapter({ ...fake.options, environment });
  fake.managers.push(adapter);
  await fake.scenario("normal");
  const withoutProxy = await adapter.startSession(options(cwd));
  await withoutProxy.close();
  assert.equal((await adapter.features.permissions!(cwd)).find(p => p.id === "auto")?.disabled, false);
});

test("usage keeps each session context and selects Gemini or third-party quota without opening ACP", async t => {
  const fake = await setup(t);
  const base = { ...options(fake.options.cwd), settings: { model: "gemini-helium", effort: "low", permission: null } };
  const session = await fake.adapter.startSession(base);
  await send(session, "usage 50");
  await session.close();
  const request = usageRequest(fake.options.cwd, session.nativeId!);
  assert.deepEqual(await fake.adapter.features.usage!(request), [
    { kind: "context", percent: 25 }, { kind: "quota", window: { minutes: 300 }, left: 30 },
  ]);
  assert.deepEqual(await fake.adapter.features.usage!({ ...request, model: "claude-opus-5-5" }), [
    { kind: "context", percent: 25 }, { kind: "quota", window: { minutes: 300 }, left: 60 },
  ]);
  const unknown = await fake.adapter.features.usage!({ ...request, model: "unknown-model" });
  assert.equal(unknown?.length, 4);
  assert.ok(unknown?.slice(1).every(p => p.kind === "quota" && p.window.name));
  await fake.scenario("usage-error");
  assert.deepEqual(await fake.adapter.features.usage!(request), [{ kind: "context", percent: 25 }, { kind: "unavailable" }]);
  await fake.scenario("normal");
  const changed = await fake.adapter.resumeSession(session.nativeId!, { ...base, settings: { model: "claude-opus-5-5", effort: "low", permission: null } });
  await changed.close();
  assert.deepEqual(await fake.adapter.features.usage!(request), [
    { kind: "context", percent: null }, { kind: "quota", window: { minutes: 300 }, left: 60 },
  ]);
  const fresh = new AntigravityAdapter(fake.options);
  fake.managers.push(fresh);
  assert.deepEqual(await fresh.features.usage!(usageRequest(fake.options.cwd, session.nativeId!, "claude-opus-5-5")), [
    { kind: "context", percent: null }, { kind: "quota", window: { minutes: 300 }, left: 60 },
  ]);
  assert.equal((await fake.events()).filter(e => e.args?.[0] === "acp").length, 2);
});

test("usage received during session creation is retained only for the matching model", async t => {
  const fake = await setup(t, "opening-usage");
  const session = await fake.adapter.startSession(options(fake.options.cwd));
  await session.close();
  assert.equal((await fake.adapter.features.usage!(usageRequest(fake.options.cwd, session.nativeId!)))?.[0]?.kind, "context");
  assert.deepEqual((await fake.adapter.features.usage!(usageRequest(fake.options.cwd, session.nativeId!)))?.[0], { kind: "context", percent: 10 });
  const changed = await fake.adapter.startSession({ ...options(fake.options.cwd), settings: { model: "gemini-helium", effort: null, permission: null } });
  await changed.close();
  assert.deepEqual((await fake.adapter.features.usage!(usageRequest(fake.options.cwd, changed.nativeId!)))?.[0], { kind: "context", percent: null });
});

test("interrupt and close withdraw pending approvals and a late approval cannot grant permission", { timeout: 20000 }, async t => {
  for (const action of ["interrupt", "close"] as const) {
    const fake = await setup(t);
    const asking = Promise.withResolvers<AbortSignal>();
    const answer = Promise.withResolvers<{ decision: "allow"; message: string }>();
    const session = await fake.adapter.startSession({ ...options(fake.options.cwd), requestApproval: (_, signal) => {
      asking.resolve(signal!); return answer.promise;
    } });
    const pending = send(session, "ask");
    const signal = await asking.promise;
    await session[action]();
    assert.equal(signal.aborted, true);
    answer.resolve({ decision: "allow", message: "" });
    const last = (await pending).at(-1);
    assert.ok(last?.type === "end");
    assert.equal(last.outcome, action === "interrupt" ? "interrupted" : "failed");
    await session.close();
    const responses = (await fake.events()).filter(e => e.id === "permission" && e.result);
    assert.deepEqual(responses.map(e => e.result.outcome), [{ outcome: "cancelled" }]);
  }
});

test("failures before or during a reply preserve localized errors and reject unsupported compaction", async t => {
  const fake = await setup(t);
  const session = await fake.adapter.startSession(options(fake.options.cwd));
  await assert.rejects(send(session, "expired"), { kind: "authentication" });
  await assert.rejects(send(session, "network-error"), { kind: "network", message: /^(?!.*private-detail)/ });
  const failed = (await send(session, "expired-mid-turn")).at(-1);
  assert.ok(failed?.type === "end" && failed.outcome === "failed");
  assert.deepEqual(failed.errorText, { key: "error.antigravity_authentication" });
  assert.ok(!failed.error?.includes("private-detail"));
  const stop = (await send(session, "early-stop")).at(-1);
  assert.ok(stop?.type === "end" && stop.outcome === "failed");
  await assert.rejects(send(session, "/compact"), { kind: "unsupported" });
  const disconnected = (await send(session, "disconnect")).at(-1);
  assert.ok(disconnected?.type === "end" && disconnected.outcome === "failed");
  await session.close();
  await fake.scenario("missing");
  await assert.rejects(fake.adapter.resumeSession(session.nativeId!, options(fake.options.cwd)), { kind: "missing" });
  await assert.rejects(fake.adapter.resumeSession("short-id", options(fake.options.cwd)), { kind: "missing" });
  await fake.scenario("wrong-resume");
  await assert.rejects(fake.adapter.resumeSession(session.nativeId!, options(fake.options.cwd)), { kind: "missing" });
});

test("opening failures remove only a newly created native session, never an existing one", async t => {
  const fake = await setup(t);
  const invalid = { ...options(fake.options.cwd), settings: { model: "unknown-model", effort: null, permission: null } };
  await assert.rejects(fake.adapter.startSession(invalid), { kind: "model" });
  const id = randomUUID();
  await assert.rejects(fake.adapter.resumeSession(id, invalid), { kind: "model" });
  const deletions = (await fake.events()).filter(e => e.args?.[0] === "conversations");
  assert.equal(deletions.length, 1);
  assert.notEqual(deletions[0].args[3], id);
  await fake.scenario("auth");
  await assert.rejects(fake.adapter.startSession(options(fake.options.cwd)), { kind: "authentication" });
  for (const degraded of ["no-models", "empty-models", "omitted-config"]) {
    await fake.scenario(degraded);
    await assert.rejects(fake.adapter.resumeSession(id, options(fake.options.cwd)), { kind: "unavailable" });
    await assert.rejects(fake.adapter.startSession(options(fake.options.cwd)), { kind: "unavailable" });
  }
  const allDeletions = (await fake.events()).filter(e => e.args?.[0] === "conversations");
  assert.equal(allDeletions.length, 4);
  assert.ok(allDeletions.every(e => e.args[3] !== id));
});

test("native deletion refuses active sessions, accepts old UUIDs and clears cached context", async t => {
  const fake = await setup(t);
  const session = await fake.adapter.startSession(options(fake.options.cwd));
  await send(session, "usage 80");
  const id = session.nativeId!;
  await assert.rejects(fake.adapter.features.deleteSession!(id, fake.options.cwd, false), { kind: "busy" });
  await session.close();
  await fake.adapter.features.deleteSession!(id, fake.options.cwd, false);
  assert.deepEqual((await fake.adapter.features.usage!(usageRequest(fake.options.cwd, id)))?.[0], { kind: "context", percent: null });
  await fake.scenario("missing");
  await fake.adapter.features.deleteSession!(randomUUID(), fake.options.cwd, false);
});

test("adapter shutdown closes active ACP and pending query processes and prevents restart", async t => {
  const fake = await setup(t);
  const session = await fake.adapter.startSession(options(fake.options.cwd));
  await fake.scenario("hang");
  const pending = assert.rejects(fake.adapter.features.models!(fake.options.cwd, false), { kind: "cancelled" });
  await fake.adapter.close();
  await pending;
  assert.equal(session.alive, false);
  for (const entry of (await fake.events()).filter(e => e.pid)) assert.throws(() => process.kill(-entry.pid, 0), { code: "ESRCH" });
  await assert.rejects(fake.adapter.startSession(options(fake.options.cwd)), { kind: "closed" });
  await assert.rejects(fake.adapter.features.models!(fake.options.cwd), { kind: "closed" });
  await assert.rejects(fake.adapter.features.permissions!(fake.options.cwd), { kind: "closed" });
  await assert.rejects(fake.adapter.features.deleteSession!(randomUUID(), fake.options.cwd), { kind: "closed" });
  await assert.rejects(fake.adapter.features.usage!(usageRequest(fake.options.cwd, randomUUID())), { kind: "closed" });
});

test("platform rounds close ACP after each turn, resume by ID and render tool updates", async t => {
  const fake = await setup(t);
  const store = await GroupStore.open(join(fake.options.cwd, "data"));
  const registry = new AgentRegistry([fake.adapter]);
  const runtime = new GroupRuntime({ projectRoot: fake.options.cwd, store, agents: registry });
  fake.managers.push({ close: () => runtime.shutdown() });
  const group = await store.create({ title: "demo", cwd: fake.options.cwd, username: "host", members: [
    { tag: "gemini", kind: "antigravity", color: "blue", settings: { ...DEFAULT_AGENT_SETTINGS, permission: ALWAYS_APPROVE } },
  ] });
  const updates: unknown[] = [];
  runtime.onEvent(e => { if (e.type === "agent.activity.updated") updates.push(e.activity); });
  assert.equal(await runtime.startRound(group.id, "ask", ["gemini"]).done, "completed");
  const id = store.get(group.id)!.agents.gemini!.nativeSessionId!;
  assert.equal(store.transcript(group.id).at(-1)?.text, "Final reply?");
  assert.ok(updates.length);
  assert.equal(await runtime.startRound(group.id, "plain", ["gemini"]).done, "completed");
  const entries = await fake.events();
  assert.equal(entries.filter(e => e.method === "session/resume")[0].params.sessionId, id);
  for (const entry of entries.filter(e => e.args?.[0] === "acp")) assert.throws(() => process.kill(-entry.pid, 0), { code: "ESRCH" });
});

test("permanent group deletion succeeds for both new native IDs and absent legacy UUIDs", { timeout: 20000 }, async t => {
  const fake = await setup(t);
  const root = fake.options.cwd;
  await mkdir(join(root, "demo"));
  const store = await GroupStore.open(join(root, "data"));
  const agents = new AgentRegistry([fake.adapter]);
  const runtime = new GroupRuntime({ projectRoot: root, store, agents });
  fake.managers.push({ close: () => runtime.shutdown() });
  const settings = await SettingsStore.open(join(root, "data"), ["antigravity"]);
  const service = new GroupService({ projectRoot: root, store, runtime, agents, settings });
  runtime.approvals.onEvent(event => {
    if (event.type === "approval.requested") runtime.approvals.respond(event.approval.approvalId, "allow");
  });
  const record = settings.get().agents[0]!;
  const group = await service.create({ directory: "demo", members: [record.id], title: "new" });
  assert.ok(group.features[record.name]?.includes("deleteSession"));
  assert.equal(await runtime.startRound(group.id, "plain", [record.name]).done, "completed");
  const id = store.get(group.id)!.agents[record.name]!.nativeSessionId;
  await service.trash([group.id]);
  assert.deepEqual(await service.purge([group.id]), { done: [group.id], failed: [] });
  assert.equal(store.get(group.id), null);
  const legacy = await service.create({ directory: "demo", members: [record.id], title: "legacy" });
  const oldId = randomUUID();
  await store.update(legacy.id, group => { group.agents[record.name]!.nativeSessionId = oldId; });
  await fake.scenario("missing");
  await service.trash([legacy.id]);
  assert.deepEqual(await service.purge([legacy.id]), { done: [legacy.id], failed: [] });
  assert.equal(store.get(legacy.id), null);
  assert.deepEqual((await fake.events()).filter(e => e.args?.[0] === "conversations").map(e => e.args[3]), [id, oldId]);
});

test("tool display preserves native names and falls back to kinds instead of descriptive titles", () => {
  const cases = [
    { call: { name: "run_command", kind: "execute", title: "Run test", rawInput: { CommandLine: "echo   test" } }, name: "run_command", detail: "echo test" },
    { call: { name: "read_file", kind: "read", title: "File ../file", rawInput: { Path: "/work/file" } }, name: "read_file", detail: "/work/file" },
    { call: { name: "search_web", kind: "search", title: '"old query" on Web', rawInput: { query: '"Gemini" update' } }, name: "search_web", detail: '"Gemini" update' },
    { call: { name: "grep_search", kind: "search", rawInput: { pattern: "needle", searchPath: "/work" } }, name: "grep_search", detail: "needle · /work" },
    { call: { name: "edit_file", kind: "edit", rawInput: { TargetFile: "/work/file" } }, name: "edit_file", detail: "/work/file" },
    { call: { name: "default_api:read_file", rawInput: { Path: "/work/file" } }, name: "default_api:read_file", detail: "/work/file" },
    { call: { name: "  read_file  ", rawInput: { Path: "/work/file" } }, name: "read_file", detail: "/work/file" },
    { call: { name: " ", kind: " execute ", title: "Run", rawInput: { CommandLine: "echo test" } }, name: "execute", detail: "echo test" },
    { call: { kind: "edit", title: "Edit", rawInput: { TargetFile: "/work/file" } }, name: "edit", detail: "/work/file" },
    { call: { name: "read_file", title: "read_file" }, name: "read_file", detail: "" },
    { call: { name: "read_file", args: { Path: "/work/file" }, rawInput: { credential: "secret-data" } }, name: "read_file", detail: "/work/file" },
    { call: { name: "read_file", args: { Path: "/old/file" }, rawInput: { Path: "/work/file" } }, name: "read_file", detail: "/work/file" },
    { call: { name: "read_file", locations: [{ path: "/work/file" }] }, name: "read_file", detail: "/work/file" },
    { call: { name: "unknown", rawInput: { credential: "secret-data", input: { secret: "secret-data" } } }, name: "unknown", detail: "" },
    { call: { name: "unknown", rawInput: { targets: ["first", " ", null, 4, "second"] } }, name: "unknown", detail: "first, second" },
  ];
  for (const { call, name, detail } of cases) {
    assert.deepEqual(toolActivity(call), { kind: "tool", toolName: name, detail });
  }
  assert.equal(toolActivity({}).toolKey, "tool.generic");
});

test("tool details recognize structured command, query, URL and path aliases without dumping raw input", () => {
  const groups = [
    { keys: ["CommandLine", "commandLine", "command_line", "command", "cmd"], value: "echo   test", detail: "echo test" },
    { keys: ["query", "Query", "pattern", "Pattern", "regex", "glob"], value: "needle", detail: "needle" },
    { keys: ["url", "Url", "uri", "Uri"], value: "https://example.com", detail: "https://example.com" },
    { keys: ["Path", "TargetFile", "targetFile", "target_file", "absolutePath", "absolute_path", "file_path", "path",
      "directoryPath", "DirectoryPath", "notebookPath", "NotebookPath"], value: "/work/file", detail: "/work/file" },
    { keys: ["input", "Input"], value: "continue", detail: "continue" },
  ];
  for (const { keys, value, detail } of groups) {
    for (const key of keys) {
      assert.equal(toolActivity({ name: "native_tool", rawInput: { [key]: value, credential: "secret-data" } }).detail, detail, key);
    }
  }
  for (const key of ["searchPath", "SearchPath", "searchDirectory", "SearchDirectory", "directoryPath", "DirectoryPath", "path", "Path"]) {
    assert.equal(toolActivity({ name: "grep_search", rawInput: { pattern: "needle", [key]: "/work" } }).detail, "needle · /work", key);
  }
  assert.equal(toolActivity({ name: "grep_search", rawInput: { pattern: "needle" }, locations: [{ path: "/work" }] }).detail, "needle · /work");
  assert.equal(toolActivity({ name: "run_command", rawInput: { command: " ", cmd: "echo test" } }).detail, "echo test");
  assert.equal(toolActivity({ name: "search_web", rawInput: { query: "x".repeat(300) } }).detail, "x".repeat(240));
});

test("search title fallback removes Go quoting and the provider suffix", () => {
  for (const provider of ["Web", "Code Search", "Moma"]) {
    assert.equal(toolActivity({ name: "search_web", title: `${JSON.stringify('"Gemini" update')} on ${provider}` }).detail, '"Gemini" update');
  }
  assert.equal(toolActivity({ name: "search_web", title: String.raw`"\u4f60\u597d\x20\U0001f600\nnews" on Web` }).detail, "你好 😀 news");
  assert.equal(toolActivity({ name: "search_web", title: `${JSON.stringify(String.raw`literal\x20`)} on Web` }).detail, String.raw`literal\x20`);
  assert.equal(toolActivity({ name: "custom_tool", title: "Ordinary tool description" }).detail, "Ordinary tool description");
});

test("file details use the structured absolute path so attachment redaction never sees the relative title", () => {
  const path = "/uploads/blobs/ab/file.jpg";
  const redactor = new PathRedactor(new Map([[path, "screenshot.jpg"]]));
  const activity = toolActivity({ name: "read_file", kind: "read", title: "File ../../uploads/blobs/ab/file.jpg", rawInput: { Path: path }, locations: [{ path }] });
  assert.deepEqual(redactor.redactDeep(activity), { kind: "tool", toolName: "read_file", detail: "screenshot.jpg" });
});

test("empty tool updates and permissions retain native names, locations and partial input", async () => {
  const turn = new Turn();
  const calls = [
    { toolCallId: "file", name: "read_file", kind: "read", title: "File ../file", locations: [{ path: "/work/file" }] },
    { toolCallId: "search", name: "grep_search", kind: "search", title: "Search", rawInput: { pattern: "needle" }, args: { directoryPath: "/work" } },
    { toolCallId: "title", name: "search_web", kind: "search", title: '"fallback query" on Web' },
  ];
  for (const call of calls) turn.update({ sessionUpdate: "tool_call", ...call });
  for (const call of calls) turn.update({ sessionUpdate: "tool_call_update", toolCallId: call.toolCallId,
    name: "", kind: " ", title: "", rawInput: { credential: "secret-data" }, args: { ignored: true }, locations: [], status: "completed" });
  const asks: { toolName: string; detail: string }[] = [];
  const result = await turn.permission({ toolCall: { toolCallId: "file", name: "", kind: "", title: "", locations: [], args: { cwd: "/work" } },
    options: [{ optionId: "once", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] },
    { ...options("/work"), requestApproval: async ask => { asks.push(ask); return { decision: "allow", message: "" }; } }, new AbortController().signal);
  assert.equal(result, "once");
  assert.deepEqual(asks, [{ toolName: "read_file", detail: "/work/file\nWorking directory: /work" }]);
  turn.finish({ stopReason: "end_turn" });
  const events: AgentEvent[] = [];
  for await (const event of turn.events) events.push(event);
  const updates = events.filter(event => event.type === "activity.update");
  assert.deepEqual(updates.map(event => [event.activity.toolName, event.activity.detail, event.activity.status]), [
    ["read_file", "/work/file", "completed"], ["grep_search", "needle · /work", "completed"], ["search_web", "fallback query", "completed"],
  ]);
  assert.ok(!JSON.stringify(events).includes("secret-data"));
});

test("name-only permission metadata is accepted and retained for later updates with cwd aliases", async () => {
  for (const key of ["Cwd", "cwd", "working_dir"]) {
    const turn = new Turn();
    const asks: { toolName: string; detail: string }[] = [];
    const result = await turn.permission({ toolCall: { toolCallId: "command", name: "run_command", args: { command: "echo test", [key]: "/work" } },
      options: [{ optionId: "once", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] },
      { ...options("/work"), requestApproval: async ask => { asks.push(ask); return { decision: "allow", message: "" }; } }, new AbortController().signal);
    assert.equal(result, "once");
    assert.deepEqual(asks, [{ toolName: "run_command", detail: "echo test\nWorking directory: /work" }]);
    turn.update({ sessionUpdate: "tool_call_update", toolCallId: "command", name: "", args: { credential: "secret-data" } });
    turn.finish({ stopReason: "end_turn" });
    const events: AgentEvent[] = [];
    for await (const event of turn.events) events.push(event);
    assert.ok(events.some(event => event.type === "activity" && event.activity.toolName === "run_command" && event.activity.detail === "echo test"));
    assert.ok(!JSON.stringify(events).includes("secret-data"));
  }
});

test("a busy turn can be cancelled even without output and opening shutdown leaves no ACP group", async t => {
  const fake = await setup(t);
  const session = await fake.adapter.startSession(options(fake.options.cwd));
  const pending = send(session, "silent-hang");
  await assert.rejects(send(session, "plain"), { kind: "busy" });
  await session.interrupt();
  assert.deepEqual((await pending).at(-1), { type: "end", text: "", outcome: "interrupted" });
  await session.close();
  await fake.scenario("initialize-wait");
  const opening = assert.rejects(fake.adapter.startSession(options(fake.options.cwd)), { kind: "closed" });
  await fake.adapter.close();
  await opening;
  for (const row of (await fake.events()).filter(e => e.pid)) assert.throws(() => process.kill(-row.pid, 0), { code: "ESRCH" });
});
