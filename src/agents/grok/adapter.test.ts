import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import type { AgentEvent, ApprovalAsk, SessionOptions } from "../types.ts";
import type { UsagePart, UsageRequest } from "../../features/index.ts";
import { LocalizedError } from "../../i18n/text.ts";
import { GrokAdapter, modelOptions, sessionContextPercent, toolActivity, usageParts } from "./adapter.ts";

/** Fake `grok`: handles `[--permission-mode <m>] agent --no-leader stdio`, `usage --json`, and `sessions delete <id>`. */
const FAKE_GROK = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
if (args[0] === "usage" && args[1] === "--json") {
  console.log(JSON.stringify({ status: "unavailable" }));
  process.exit(0);
}
if (args[0] === "sessions" && args[1] === "delete") {
  appendFileSync("deleted", args[2] + "\\n");
  console.log("Deleted session " + args[2]);
  process.exit(0);
}
appendFileSync("spawn-args", JSON.stringify(args) + "\\n");
const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
let rules = null;
let promptId = null;
const state = { args, yolo: null, auto: null, model: null, effort: null, mode: null, modes: [], compacted: 0 };
const update = (u) => send({ method: "session/update", params: { sessionId: "grok-1", update: u } });
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  const p = m.params ?? {};
  if (m.method === "initialize") send({ id: m.id, result: { _meta: { modelState: { availableModels: [
    { modelId: "default", name: "Auto" },
    { modelId: "grok-4.7", name: "Grok 4.7", _meta: { reasoningEfforts: [{ id: "low" }, { id: "high", default: true }] } },
    { modelId: "grok-4.6", name: "Grok 4.6" },
    { modelId: "claude-opus-5-6", name: "Claude Opus 5.6" },
    { modelId: "claude-opus-5-5", name: "Claude Opus 5.5" },
    { modelId: "claude-opus-5", name: "Claude Opus 5" },
    { modelId: "claude-fable-5-2", name: "Claude Fable 5.2" },
    { modelId: "claude-fable-5", name: "Claude Fable 5" },
    { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
    { modelId: "grok-4.5", name: "Grok 4.5" },
  ] } } } });
  else if (m.method === "session/new") {
    rules = p._meta.rules;
    state.yolo = p._meta.yoloMode;
    state.auto = p._meta.autoMode;
    send({ id: m.id, result: { sessionId: "grok-1" } });
  }
  else if (m.method === "session/resume") {
    state.yolo = p._meta.yoloMode;
    state.auto = p._meta.autoMode;
    send({ id: m.id, result: {} });
  }
  else if (m.method === "session/set_mode") {
    if (!["default", "plan", "ask"].includes(p.modeId)) {
      send({ id: m.id, error: { code: -32602, message: "unknown mode id: " + p.modeId } });
      return;
    }
    state.mode = p.modeId;
    state.modes.push(p.modeId);
    send({ id: m.id, result: {} });
  }
  else if (m.method === "session/set_model") {
    state.model = p.modelId; state.effort = p._meta?.reasoningEffort ?? null; send({ id: m.id, result: {} });
  }
  else if (m.method === "_x.ai/compact_conversation") { state.compacted += 1; send({ id: m.id, result: {} }); }
  else if (m.method === "_x.ai/session/info") {
    appendFileSync("info-reads", "x");
    let mode = "success";
    try { mode = readFileSync("context-mode", "utf8"); } catch {}
    if (mode === "hang") return;
    if (mode === "exit") process.exit(1);
    if (mode === "error") { send({ id: m.id, error: { code: -32601, message: "Unsupported context" } }); return; }
    send({ id: m.id, result: { result: { sessionId: p.sessionId, context: {
      used: state.compacted ? 500 : 12345, total: 1000000, usagePct: state.compacted ? 0 : 1,
    } } } });
  }
  else if (m.method === "session/close") send({ id: m.id, result: {} });
  else if (m.method === "session/prompt") {
    promptId = m.id;
    if (p.prompt[0].text === "hang") return;
    if (p.prompt[0].text === "state") {
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(state) } });
      send({ id: promptId, result: { stopReason: "end_turn" } });
      return;
    }
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Let me look" } });
    update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Run", kind: "execute", rawInput: { command: "ls" } });
    send({ id: "perm-1", method: "session/request_permission", params: { sessionId: "grok-1",
      toolCall: { title: "Run", kind: "execute", rawInput: { command: "ls" } },
      options: [
        { optionId: "allow-always", name: "Always", kind: "allow_always" },
        { optionId: "allow-once", name: "Allow", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ] } });
  } else if (m.id === "perm-1") {
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: m.result.outcome.optionId + "|" + rules } });
    send({ id: promptId, result: { stopReason: "end_turn" } });
  } else if (m.method === "session/cancel") {
    send({ id: promptId, result: { stopReason: "cancelled" } });
  }
});
`;

async function setup(t: test.TestContext, decision: "allow" | "deny" = "allow", contextTimeoutMs = 2000) {
  const directory = await mkdtemp(path.join(tmpdir(), "lanting-grok-adapter-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const executable = path.join(directory, "grok");
  await writeFile(executable, FAKE_GROK);
  await chmod(executable, 0o700);
  const asks: ApprovalAsk[] = [];
  const options: SessionOptions = {
    cwd: directory,
    systemPrompt: "group rules",
    settings: { model: null, effort: null, permission: null },
    requestApproval: async (ask) => {
      asks.push(ask);
      return { decision, message: "" };
    },
  };
  return { adapter: new GrokAdapter({ executable, grokHome: path.join(directory, "grok-home"), contextTimeoutMs }), options, asks };
}

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const seen: AgentEvent[] = [];
  for await (const event of events) seen.push(event);
  return seen;
}

test("a Grok turn streams text, records tool activity, picks one-time options, and ends with the last segment", async (t) => {
  const { adapter, options, asks } = await setup(t);
  const session = await adapter.startSession(options);
  t.after(() => session.close());
  assert.equal(session.nativeId, "grok-1");

  const events = await collect(session.send("hello"));
  assert.deepEqual(events.filter((event) => event.type === "activity").map((event) => event.activity), [
    { kind: "note", text: "Let me look" },
    { kind: "tool", toolName: "Run", detail: "ls" },
  ]);
  assert.deepEqual(asks, [{ toolName: "Run", detail: "ls" }]);
  assert.deepEqual(events.at(-1), { type: "end", outcome: "completed", text: "allow-once|group rules" });
});

test("a denied Grok permission selects the one-time reject option", async (t) => {
  const { adapter, options } = await setup(t, "deny");
  const session = await adapter.startSession(options);
  t.after(() => session.close());
  const events = await collect(session.send("hello"));
  assert.deepEqual(events.at(-1), { type: "end", outcome: "completed", text: "reject-once|group rules" });
});

test("interrupting a Grok turn ends it as interrupted and close stops the process", async (t) => {
  const { adapter, options } = await setup(t);
  const session = await adapter.resumeSession("grok-1", options);
  t.after(() => session.close());
  const collected = collect(session.send("hang"));
  await new Promise((resolve) => setTimeout(resolve, 100));
  await session.interrupt();
  assert.deepEqual((await collected).at(-1), { type: "end", outcome: "interrupted", text: "" });
  await assert.rejects(readFile(path.join(options.cwd, "info-reads")), { code: "ENOENT" });
  await session.close();
  assert.equal(session.alive, false);
});

test("the Grok catalog lists grouped models, five permission levels and three session modes", async (t) => {
  const { adapter, options } = await setup(t);
  const catalog = {
    models: await adapter.features.models!(options.cwd),
    permissions: await adapter.features.permissions!(options.cwd),
    modes: await adapter.features.modes!(options.cwd),
  };
  assert.deepEqual(catalog.models.map((model) => [model.id, model.label, model.efforts, model.group]), [
    ["default", "Auto", [], "common"],
    ["grok-4.7", "Grok 4.7", ["low", "high"], "common"],
    ["grok-4.6", "Grok 4.6", [], "common"],
    ["claude-opus-5-6", "Claude Opus 5.6", [], "common"],
    ["claude-opus-5-5", "Claude Opus 5.5", [], "more"],
    ["claude-opus-5", "Claude Opus 5", [], "more"],
    ["claude-fable-5-2", "Claude Fable 5.2", [], "common"],
    ["claude-fable-5", "Claude Fable 5", [], "more"],
    ["gemini-4-neon", "Gemini 4 Neon", [], "more"],
    ["grok-4.5", "Grok 4.5", [], "common"],
  ]);
  assert.deepEqual(
    catalog.permissions.map((item) => [item.id, Boolean(item.disabled), Boolean(item.danger)]),
    [
      ["ask", false, false],
      ["acceptEdits", false, false],
      ["auto", false, false],
      ["dontAsk", true, false],
      ["always-approve", false, true],
    ],
  );
  assert.deepEqual(catalog.modes.map((item) => [item.id, item.label]), [
    ["default", "Agent"],
    ["plan", "Plan"],
    ["ask", "Ask"],
  ]);
  // Catalog loading never passes --permission-mode.
  assert.deepEqual(
    (await readFile(path.join(options.cwd, "spawn-args"), "utf8")).trim().split("\n").map((line) => JSON.parse(line)),
    [["agent", "--no-leader", "stdio"]],
  );
});

test("Grok settings are applied when the session opens, and always-approve answers permissions itself", async (t) => {
  const { adapter, options, asks } = await setup(t);
  const settings = { model: "grok-4.7", effort: "low", permission: "always-approve", mode: "plan" };
  const session = await adapter.resumeSession("grok-1", { ...options, settings });
  t.after(() => session.close());
  const state = await collect(session.send("state"));
  assert.deepEqual(JSON.parse((state.at(-1) as { text: string }).text), {
    args: ["agent", "--no-leader", "stdio"],
    yolo: true,
    auto: false,
    model: "grok-4.7",
    effort: "low",
    mode: "plan",
    modes: ["plan"],
    compacted: 0,
  });

  const events = await collect(session.send("hello"));
  assert.deepEqual(asks, []);
  assert.match((events.at(-1) as { text: string }).text, /^allow-once\|/u);

  await adapter.features.compact!(session);
  const after = await collect(session.send("state"));
  assert.equal(JSON.parse((after.at(-1) as { text: string }).text).compacted, 1);
});

test("Grok maps all permission levels, stacks session modes, resets resumed mode to default, and rejects disabled/unknown values", async (t) => {
  const { adapter, options, asks } = await setup(t);

  const openAndReadState = async (
    kind: "start" | "resume",
    settings: SessionOptions["settings"],
  ) => {
    const session = kind === "start"
      ? await adapter.startSession({ ...options, settings })
      : await adapter.resumeSession("grok-1", { ...options, settings });
    try {
      const stateEvents = await collect(session.send("state"));
      return JSON.parse((stateEvents.at(-1) as { text: string }).text) as {
        args: string[];
        yolo: boolean;
        auto: boolean;
        mode: string;
        modes: string[];
      };
    } finally {
      await session.close();
    }
  };

  // ask (and null): plain args, yoloMode=false, autoMode=false, mode defaults to "default".
  const askState = await openAndReadState("start", { model: null, effort: null, permission: "ask" });
  assert.deepEqual(askState.args, ["agent", "--no-leader", "stdio"]);
  assert.equal(askState.yolo, false);
  assert.equal(askState.auto, false);
  assert.equal(askState.mode, "default");

  // acceptEdits + default: passes --permission-mode acceptEdits before agent --no-leader stdio; approvals still prompt.
  const acceptEditsSession = await adapter.startSession({
    ...options,
    settings: { model: null, effort: null, permission: "acceptEdits", mode: "default" },
  });
  try {
    const st = JSON.parse(((await collect(acceptEditsSession.send("state"))).at(-1) as { text: string }).text);
    assert.deepEqual(st.args, ["--permission-mode", "acceptEdits", "agent", "--no-leader", "stdio"]);
    assert.equal(st.yolo, false);
    assert.equal(st.auto, false);
    assert.equal(st.mode, "default");
    await collect(acceptEditsSession.send("hello"));
    assert.equal(asks.length, 1);
  } finally {
    await acceptEditsSession.close();
  }

  // auto + plan: _meta.autoMode=true, yoloMode=false, plain args, mode="plan"; approvals still prompt.
  asks.length = 0;
  const autoPlanSession = await adapter.startSession({
    ...options,
    settings: { model: null, effort: null, permission: "auto", mode: "plan" },
  });
  try {
    const st = JSON.parse(((await collect(autoPlanSession.send("state"))).at(-1) as { text: string }).text);
    assert.deepEqual(st.args, ["agent", "--no-leader", "stdio"]);
    assert.equal(st.yolo, false);
    assert.equal(st.auto, true);
    assert.equal(st.mode, "plan");
    await collect(autoPlanSession.send("hello"));
    assert.equal(asks.length, 1);
  } finally {
    await autoPlanSession.close();
  }

  // Resuming an existing session in ask mode, then switching back to default (mode: null) explicitly sends set_mode("default").
  const resumedAsk = await openAndReadState("resume", { model: null, effort: null, permission: "auto", mode: "ask" });
  assert.equal(resumedAsk.auto, true);
  assert.equal(resumedAsk.yolo, false);
  assert.equal(resumedAsk.mode, "ask");

  const resumedBackToDefault = await openAndReadState("resume", { model: null, effort: null, permission: null, mode: null });
  assert.deepEqual(resumedBackToDefault.args, ["agent", "--no-leader", "stdio"]);
  assert.equal(resumedBackToDefault.auto, false);
  assert.equal(resumedBackToDefault.yolo, false);
  assert.equal(resumedBackToDefault.mode, "default");
  assert.deepEqual(resumedBackToDefault.modes, ["default"]);

  // Reject disabled dontAsk, unknown permissions and unknown modes without spawning Grok.
  const spawnCountBefore = (await readFile(path.join(options.cwd, "spawn-args"), "utf8")).trim().split("\n").length;
  for (const badPermission of ["dontAsk", "unknown-perm", ""]) {
    await assert.rejects(
      adapter.startSession({ ...options, settings: { model: null, effort: null, permission: badPermission } }),
      (error: unknown) => error instanceof LocalizedError && error.text.key === "error.grokPermissionUnavailable",
    );
    await assert.rejects(
      adapter.resumeSession("grok-1", { ...options, settings: { model: null, effort: null, permission: badPermission } }),
      (error: unknown) => error instanceof LocalizedError && error.text.key === "error.grokPermissionUnavailable",
    );
  }
  for (const badMode of ["auto", "acceptEdits", "unknown-mode", ""]) {
    await assert.rejects(
      adapter.startSession({ ...options, settings: { model: null, effort: null, permission: "ask", mode: badMode } }),
      (error: unknown) => error instanceof LocalizedError && error.text.key === "error.grokModeUnavailable",
    );
  }
  const spawnCountAfter = (await readFile(path.join(options.cwd, "spawn-args"), "utf8")).trim().split("\n").length;
  assert.equal(spawnCountAfter, spawnCountBefore);
});

test("modelOptions preserves all 60 models in order, selects common models dynamically, and falls back on unparseable versions", () => {
  const mk = (modelId: string) => ({ modelId, name: modelId });
  const sixtyIds = [
    "default",
    "grok-4.7",
    "grok-4.6",
    "claude-opus-5-5",
    "claude-opus-5",
    "claude-opus-5-6",
    "claude-opus-4-8",
    "claude-fable-5",
    "claude-fable-5-2",
    "claude-fable-5-1",
    ...Array.from({ length: 13 }, (_, index) => `third-party-a-${index + 1}`),
    "grok-4.5",
    ...Array.from({ length: 36 }, (_, index) => `third-party-b-${index + 1}`),
  ];
  assert.equal(sixtyIds.length, 60);
  const current = modelOptions({ _meta: { modelState: { availableModels: sixtyIds.map(mk) } } });
  assert.deepEqual(current.map((item) => item.id), sixtyIds);
  assert.deepEqual(
    current.filter((item) => item.group === "common").map((item) => item.id),
    ["default", "grok-4.7", "grok-4.6", "claude-opus-5-6", "claude-fable-5-2", "grok-4.5"],
  );
  assert.equal(current.filter((item) => item.group === "more").length, 54);

  // Future model versions (including multi-digit minor versions and dated variants) update common selection dynamically.
  const futureIds = [
    ...sixtyIds,
    "grok-4.8",
    "claude-opus-5-7-20270501",
    "claude-opus-5-7",
    "claude-opus-5-10",
    "claude-fable-5-3",
  ];
  const future = modelOptions({ _meta: { modelState: { availableModels: futureIds.map(mk) } } });
  assert.deepEqual(future.map((item) => item.id), futureIds);
  assert.deepEqual(
    future.filter((item) => item.group === "common").map((item) => item.id),
    ["default", "grok-4.7", "grok-4.6", "grok-4.5", "grok-4.8", "claude-opus-5-10", "claude-fable-5-3"],
  );

  // Equal numeric versions prefer the bare canonical id over a dated/suffixed variant.
  const canonical = modelOptions({
    _meta: {
      modelState: {
        availableModels: ["claude-opus-5-7-20270501", "claude-opus-5-7"].map(mk),
      },
    },
  });
  assert.deepEqual(canonical.map((item) => [item.id, item.group]), [
    ["claude-opus-5-7-20270501", "more"],
    ["claude-opus-5-7", "common"],
  ]);

  // When no version can be parsed in a family, fall back to the first returned entry in that family.
  const fallback = modelOptions({
    _meta: {
      modelState: {
        availableModels: [
          "default",
          "claude-opus-preview",
          "claude-opus-beta",
          "claude-fable-next",
          "claude-fable-alpha",
          "other-model",
        ].map(mk),
      },
    },
  });
  assert.deepEqual(
    fallback.map((item) => [item.id, item.group]),
    [
      ["default", "common"],
      ["claude-opus-preview", "common"],
      ["claude-opus-beta", "more"],
      ["claude-fable-next", "common"],
      ["claude-fable-alpha", "more"],
      ["other-model", "more"],
    ],
  );
});

test("deleting a Grok session calls native delete, removes legacy directories, and tolerates missing cwds", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "lanting-grok-delete-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const grokHome = path.join(root, "grok-home");
  const sessionDir = path.join(grokHome, "sessions", "some-group", "grok-1");
  const otherDir = path.join(grokHome, "sessions", "some-group", "grok-2");
  await mkdir(sessionDir, { recursive: true });
  await mkdir(otherDir, { recursive: true });
  await writeFile(path.join(sessionDir, "updates.jsonl"), "{}\n");

  const logFile = path.join(root, "calls.log");
  const failFlag = path.join(root, "fail");
  const executable = path.join(root, "grok");
  await writeFile(executable, `#!/usr/bin/env node
import { appendFileSync, existsSync } from "node:fs";
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + "\\n");
if (existsSync(${JSON.stringify(failFlag)})) { console.error("delete boom"); process.exit(1); }
const id = process.argv[4];
console.log(id === "grok-missing" ? "Session '" + id + "' not found." : "Deleted session " + id);
`);
  await chmod(executable, 0o700);
  const adapter = new GrokAdapter({ executable, grokHome });

  await adapter.features.deleteSession!("grok-1", root);
  await assert.rejects(stat(sessionDir), { code: "ENOENT" });
  assert.ok((await stat(otherDir)).isDirectory());
  // Already-missing sessions and deleted group cwds still succeed.
  await adapter.features.deleteSession!("grok-missing", path.join(root, "removed-cwd"));
  // Malformed ids are rejected before spawning the CLI.
  await assert.rejects(adapter.features.deleteSession!("../grok-2", root), /Malformed/u);
  assert.ok((await stat(otherDir)).isDirectory());
  assert.deepEqual(
    (await readFile(logFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line)),
    [["sessions", "delete", "grok-1"], ["sessions", "delete", "grok-missing"]],
  );
  // Real CLI failures propagate instead of pretending deletion succeeded.
  await writeFile(failFlag, "1");
  await assert.rejects(adapter.features.deleteSession!("grok-2", root), /delete boom/u);
  assert.ok((await stat(otherDir)).isDirectory());
});

test("Grok tool activity shows the path for read_file, list_dir and grep", () => {
  assert.deepEqual(toolActivity({ title: "read_file", kind: "read", rawInput: { target_file: "/w/a.md" } }), {
    kind: "tool",
    toolName: "read_file",
    detail: "/w/a.md",
  });
  assert.deepEqual(toolActivity({ title: "list_dir", kind: "read", rawInput: { target_directory: "/w" } }), {
    kind: "tool",
    toolName: "list_dir",
    detail: "/w",
  });
  assert.deepEqual(toolActivity({ title: "grep", kind: "search", rawInput: { pattern: "todo", path: "/w" } }), {
    kind: "tool",
    toolName: "grep",
    detail: "/w",
  });
});

function contextAndQuota(percent: number | null, quota = weeklyQuota(98)): UsagePart[] {
  return [{ kind: "context", percent }, ...quota];
}

test("Grok context keeps fractional precision and falls back to an explicit percentage", () => {
  assert.equal(sessionContextPercent({ result: { context: { used: 12345, total: 1000000, usagePct: 1 } } }), 1.2345);
  assert.equal(sessionContextPercent({ result: { context: { usagePct: 12.5 } } }), 12.5);
  assert.equal(sessionContextPercent({ result: { context: { used: 0, total: 1000000, usagePct: 0 } } }), 0);
  assert.equal(sessionContextPercent({ result: { context: { used: 2000000, total: 1000000 } } }), 100);
});

test("Grok context stays pending for missing, malformed, and zero-window data", () => {
  for (const value of [null, {}, [], { result: {} }, { result: { context: {} } },
    { result: { context: { used: 0, total: 0, usagePct: 0 } } },
    { result: { context: { used: 10, total: -1 } } },
    { result: { context: { used: -1, total: 100 } } },
    { result: { context: { used: "10", total: 100 } } },
    { result: { context: { usagePct: NaN } } },
    { result: { context: { usagePct: Infinity } } }]) {
    assert.equal(sessionContextPercent(value), null);
  }
});

test("Grok records live context before the reply ends, refreshes after compaction, and clears on delete", async (t) => {
  const { adapter, options } = await setup(t);
  const session = await adapter.startSession(options);
  t.after(() => session.close());
  const usage = () => adapter.features.usage!({
    nativeId: session.nativeId!, cwd: options.cwd, reason: "turn", session: async () => null,
  });
  assert.equal((await collect(session.send("state"))).at(-1)?.type, "end");
  await session.close();
  assert.deepEqual(await usage(), contextAndQuota(1.2345, [{ kind: "unavailable" }]));
  const resumed = await adapter.resumeSession(session.nativeId!, options);
  t.after(() => resumed.close());
  await adapter.features.compact!(resumed);
  await resumed.close();
  assert.deepEqual(await usage(), contextAndQuota(0.05, [{ kind: "unavailable" }]));
  assert.equal(await readFile(path.join(options.cwd, "info-reads"), "utf8"), "xx");
  await adapter.features.deleteSession!(session.nativeId!, options.cwd);
  assert.deepEqual(await usage(), contextAndQuota(null, [{ kind: "unavailable" }]));
});

test("unsupported or slow Grok live context never fails a reply or compaction", async (t) => {
  const { adapter, options } = await setup(t, "allow", 40);
  const session = await adapter.startSession(options);
  t.after(() => session.close());
  for (const mode of ["error", "hang"]) {
    await writeFile(path.join(options.cwd, "context-mode"), mode);
    const started = Date.now();
    const end = (await collect(session.send("state"))).at(-1);
    assert.equal(end?.type === "end" && end.outcome, "completed");
    await adapter.features.compact!(session);
    assert.ok(Date.now() - started < 1000);
  }
});

test("a Grok exit during the context read ends the reply once as failed", async (t) => {
  const { adapter, options } = await setup(t);
  const session = await adapter.startSession(options);
  t.after(() => session.close());
  await writeFile(path.join(options.cwd, "context-mode"), "exit");
  const endings = (await collect(session.send("state"))).filter((event) => event.type === "end");
  assert.equal(endings.length, 1);
  assert.equal(endings[0]?.outcome, "failed");
});

test("interrupting during a Grok context lookup still ends the reply as interrupted", async (t) => {
  const { adapter, options } = await setup(t, "allow", 150);
  const session = await adapter.startSession(options);
  t.after(() => session.close());
  await writeFile(path.join(options.cwd, "context-mode"), "hang");
  const pending = collect(session.send("state"));
  await waitForFile(path.join(options.cwd, "info-reads"));
  await session.interrupt();
  const endings = (await pending).filter((event) => event.type === "end");
  assert.equal(endings.length, 1);
  assert.equal(endings[0]?.outcome, "interrupted");
});

async function waitForFile(filename: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await stat(filename).then(() => true, () => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`Timed out waiting for ${filename}`);
}

const RESETS_AT = "2026-06-08T00:00:00Z";

function weeklyQuota(left: number | null): UsagePart[] {
  return [{ kind: "quota", window: { minutes: 10080 }, left, resetsAt: "2026-06-08T00:00:00.000Z" }];
}

test("Grok usage parses weekly percentage including zero and clamps out-of-range values", () => {
  for (const [used, left] of [[2, 98], [0, 100], [100, 0], [120, 0], [-5, 100]] as const) {
    assert.deepEqual(usageParts({
      status: "ok", plan: "Premium", period: "weekly", usedPercent: used, resetsAt: RESETS_AT,
    }), weeklyQuota(left));
  }
});

test("a Grok usage payload without a valid percentage keeps usage unknown", () => {
  for (const usedPercent of [undefined, null, "2", NaN, Infinity]) {
    assert.deepEqual(usageParts({ status: "ok", period: "weekly", usedPercent, resetsAt: RESETS_AT }), weeklyQuota(null));
  }
  assert.deepEqual(usageParts({ status: "ok", resetsAt: RESETS_AT }), [{
    kind: "quota", window: { name: "Grok" }, left: null, resetsAt: "2026-06-08T00:00:00.000Z",
  }]);
});

test("Grok usage selects period window labels without inventing reset dates", () => {
  assert.deepEqual(usageParts({ status: "ok", period: "daily", usedPercent: 10 }), [
    { kind: "quota", window: { minutes: 1440 }, left: 90 },
  ]);
  assert.deepEqual(usageParts({ status: "ok", period: "monthly", usedPercent: 20 }), [
    { kind: "quota", window: { name: "Monthly" }, left: 80 },
  ]);
  assert.deepEqual(usageParts({ status: "ok", period: "5h", usedPercent: 25, resetsAt: "invalid" }), [
    { kind: "quota", window: { name: "5h" }, left: 75 },
  ]);
});

test("missing, non-ok, or malformed Grok usage data is unavailable", () => {
  for (const usage of [
    null, [], {}, { status: "error", period: "weekly", usedPercent: 10 },
    { status: "unavailable" }, { status: "ok" },
    { status: "ok", period: "", resetsAt: "invalid", usedPercent: "2" },
  ]) assert.deepEqual(usageParts(usage), [{ kind: "unavailable" }]);
});

/** Account-only CLI fixture: expects `grok usage --json` without opening ACP or a session. */
const FAKE_USAGE_GROK = `#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
assert.deepEqual(process.argv.slice(2), ["usage", "--json"]);
appendFileSync("starts", JSON.stringify({ pid: process.pid }) + "\\n");
const mode = readFileSync("mode", "utf8");
let helper;
process.on("SIGTERM", () => {
  if (helper && helper.exitCode === null && helper.signalCode === null) helper.once("exit", () => process.exit(0));
  else process.exit(0);
});
if (mode === "error") {
  console.error("usage failed");
  process.exit(1);
}
if (mode === "bad-json") {
  console.log("not json");
  process.exit(0);
}
if (mode === "hang" || mode === "stubborn-child") {
  const script = mode === "stubborn-child"
    ? "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync('helper.pid', String(process.pid)); setInterval(() => {}, 1000);"
    : "require('node:fs').writeFileSync('helper.pid', String(process.pid)); setInterval(() => {}, 1000);";
  helper = spawn(process.execPath, ["-e", script], { stdio: "ignore" });
  if (mode === "stubborn-child") {
    // Parent exits immediately on SIGTERM while its child ignores SIGTERM.
    process.removeAllListeners("SIGTERM");
    process.on("SIGTERM", () => process.exit(0));
  }
  setInterval(() => {}, 1000);
} else {
  setTimeout(() => {
    console.log(readFileSync("usage.json", "utf8"));
    process.exit(0);
  }, 30);
}
`;

async function readStarts(cwd: string): Promise<Array<{ pid: number }>> {
  const text = await readFile(path.join(cwd, "starts"), "utf8").catch(() => "");
  return text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function setupUsage(t: test.TestContext, mode = "success", usageTimeoutMs = 2000) {
  const cwd = await mkdtemp(path.join(tmpdir(), "lanting-grok-usage-"));
  t.after(async () => {
    for (const { pid } of await readStarts(cwd)) {
      try { process.kill(-pid, "SIGKILL"); } catch { /* Already closed. */ }
    }
    await rm(cwd, { recursive: true, force: true });
  });
  const executable = path.join(cwd, "grok");
  await writeFile(executable, FAKE_USAGE_GROK);
  await chmod(executable, 0o700);
  await writeFile(path.join(cwd, "mode"), mode);
  await writeFile(path.join(cwd, "usage.json"), JSON.stringify({
    status: "ok", plan: "Premium", period: "weekly", usedPercent: 2, resetsAt: RESETS_AT,
  }));
  const adapter = new GrokAdapter({ executable, grokHome: path.join(cwd, "grok-home"), usageTimeoutMs });
  const usage = (useProxy?: boolean, nativeId = "existing-chat") => adapter.features.usage!({
    nativeId, cwd, reason: "view", ...(useProxy === undefined ? {} : { useProxy }),
    session: async () => { throw new Error("Usage lookup must not open a chat session."); },
  } satisfies UsageRequest);
  return { adapter, cwd, usage };
}

test("Grok account usage runs `grok usage --json` and exits cleanly without opening a session", async (t) => {
  const { cwd, usage } = await setupUsage(t);
  assert.deepEqual(await usage(), contextAndQuota(null));
  const starts = await readStarts(cwd);
  assert.equal(starts.length, 1);
  assert.equal(processExists(starts[0]!.pid), false);
  await writeFile(path.join(cwd, "usage.json"), JSON.stringify({
    status: "ok", period: "weekly", resetsAt: RESETS_AT,
  }));
  assert.deepEqual(await usage(), contextAndQuota(null, weeklyQuota(null)));
  assert.equal((await readStarts(cwd)).length, 2);
});

test("concurrent Grok account queries merge by proxy channel, with fresh reads after completion", async (t) => {
  const { cwd, usage } = await setupUsage(t);
  assert.deepEqual(await Promise.all([usage(), usage(true), usage(false), usage(false)]),
    Array.from({ length: 4 }, () => contextAndQuota(null)));
  assert.equal((await readStarts(cwd)).length, 2);
  await writeFile(path.join(cwd, "usage.json"), JSON.stringify({
    status: "ok", period: "weekly", usedPercent: 25, resetsAt: RESETS_AT,
  }));
  assert.deepEqual(await usage(), contextAndQuota(null, weeklyQuota(75)));
  assert.equal((await readStarts(cwd)).length, 3);
});

test("Grok usage CLI errors and malformed output are unavailable and allow the next query to recover", async (t) => {
  const { cwd, usage } = await setupUsage(t, "error");
  assert.deepEqual(await usage(), contextAndQuota(null, [{ kind: "unavailable" }]));
  await writeFile(path.join(cwd, "mode"), "bad-json");
  assert.deepEqual(await usage(), contextAndQuota(null, [{ kind: "unavailable" }]));
  await writeFile(path.join(cwd, "mode"), "success");
  assert.deepEqual(await usage(), contextAndQuota(null));
  const starts = await readStarts(cwd);
  assert.equal(starts.length, 3);
  assert.ok(starts.every(({ pid }) => !processExists(pid)));
});

test("a hung Grok usage query times out, reaps its process group, and permits a fresh query", async (t) => {
  const { cwd, usage } = await setupUsage(t, "hang", 1500);
  const started = Date.now();
  assert.deepEqual(await usage(), contextAndQuota(null, [{ kind: "unavailable" }]));
  assert.ok(Date.now() - started < 5000);
  const helperPid = Number(await readFile(path.join(cwd, "helper.pid"), "utf8"));
  assert.equal(processExists(helperPid), false);
  assert.ok((await readStarts(cwd)).every(({ pid }) => !processExists(pid)));
  await writeFile(path.join(cwd, "mode"), "success");
  assert.deepEqual(await usage(), contextAndQuota(null));
});

test("a Grok timeout still SIGKILLs descendants that ignore SIGTERM after the parent exits", async (t) => {
  const { cwd, usage } = await setupUsage(t, "stubborn-child", 1500);
  const started = Date.now();
  assert.deepEqual(await usage(), contextAndQuota(null, [{ kind: "unavailable" }]));
  assert.ok(Date.now() - started < 5000);
  const helperPid = Number(await readFile(path.join(cwd, "helper.pid"), "utf8"));
  t.after(() => {
    try { process.kill(helperPid, "SIGKILL"); } catch { /* Already reaped. */ }
  });
  assert.equal(processExists(helperPid), false);
  assert.ok((await readStarts(cwd)).every(({ pid }) => !processExists(pid)));
});

test("a missing Grok executable is unavailable rather than leaving a pending query", async (t) => {
  const { adapter, options } = await setup(t);
  await rm(path.join(options.cwd, "grok"));
  assert.deepEqual(await adapter.features.usage!({
    nativeId: "existing-chat", cwd: options.cwd, reason: "view", session: async () => null,
  }), contextAndQuota(null, [{ kind: "unavailable" }]));
});
