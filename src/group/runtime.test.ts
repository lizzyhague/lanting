import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { FakeAdapter } from "../agents/fake-adapter.test-support.ts";
import { AGENT_KINDS, type AgentKind } from "../agents/kinds.ts";
import { PALETTE } from "../agents/palette.ts";
import { AgentRegistry } from "../agents/registry.ts";
import { DEFAULT_AGENT_SETTINGS } from "../agents/types.ts";
import type { AgentFeatureId } from "../features/index.ts";
import { GroupStore } from "../state/group-store.ts";
import { GroupError, GroupRuntime, type DeliverReply, type GroupEvent } from "./runtime.ts";

type TestMember = { tag: string; kind: AgentKind };

async function setup(
  t: test.TestContext,
  input: readonly (AgentKind | TestMember)[] = AGENT_KINDS,
  configured?: readonly AgentKind[],
  without: Readonly<Record<string, readonly AgentFeatureId[] | undefined>> = {},
  deliverReply?: DeliverReply,
) {
  const directory = await mkdtemp(path.join(tmpdir(), "lanting-runtime-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const members = input.map((member): TestMember =>
    typeof member === "string" ? { tag: member, kind: member } : member
  );
  const configuredKinds = configured ?? [...new Set(members.map((member) => member.kind))];
  const adapters: Partial<Record<AgentKind, FakeAdapter>> = {};
  for (const kind of configuredKinds) {
    const missing = without[kind];
    adapters[kind] = new FakeAdapter(kind, undefined, missing ? { without: missing } : undefined);
  }
  const store = await GroupStore.open(directory);
  const configuredAdapters = Object.values(adapters)
    .filter((adapter): adapter is FakeAdapter => adapter !== undefined);
  const runtime = new GroupRuntime({ projectRoot: "/work", store, agents: new AgentRegistry(configuredAdapters), ...(deliverReply ? { deliverReply } : {}) });
  t.after(() => runtime.shutdown());
  const events: GroupEvent[] = [];
  runtime.onEvent((event) => events.push(event));
  const group = await store.create({
    title: "demo",
    cwd: "/work/demo",
    username: "host",
    members: members.map((member, index) => ({
      tag: member.tag,
      kind: member.kind,
      color: PALETTE[index]!.id,
      settings: { ...DEFAULT_AGENT_SETTINGS },
    })),
  });
  return { directory, adapters, store, runtime, events, groupId: group.id };
}

function texts(store: GroupStore, groupId: string): string[] {
  return store.transcript(groupId).map((entry) =>
    `${entry.from.role === "host" ? "host" : entry.from.agent}:${entry.status ?? "-"}:${entry.text}`
  );
}

test("agents speak in call order and later speakers see earlier replies", async (t) => {
  const { adapters, store, runtime, groupId } = await setup(t);
  const outcome = await runtime.startRound(groupId, "question", ["grok", "claude"]).done;

  assert.equal(outcome, "completed");
  assert.deepEqual(texts(store, groupId), [
    "host:-:question",
    "grok:completed:grok reply 1",
    "claude:completed:claude reply 1",
  ]);
  assert.deepEqual(adapters.grok!.received, ["<host>\nquestion\n</host>"]);
  assert.deepEqual(adapters.claude!.received, [
    "<host>\nquestion\n</host>\n\n<grok>\ngrok reply 1\n</grok>",
  ]);
  assert.deepEqual(adapters.codex!.received, []);
  assert.deepEqual(store.get(groupId)?.callOrder, ["grok", "claude"]);
});

test("an agent called for the first time receives everything since the group was created", async (t) => {
  const { adapters, runtime, groupId } = await setup(t);
  await runtime.startRound(groupId, "round 1", ["claude", "codex"]).done;
  await runtime.startRound(groupId, "round 2", ["claude"]).done;
  await runtime.startRound(groupId, "round 3", ["grok"]).done;

  assert.deepEqual(adapters.grok!.received, [[
    "<host>\nround 1\n</host>",
    "<claude>\nclaude reply 1\n</claude>",
    "<codex>\ncodex reply 1\n</codex>",
    "<host>\nround 2\n</host>",
    "<claude>\nclaude reply 2\n</claude>",
    "<host>\nround 3\n</host>",
  ].join("\n\n")]);
  // claude's second message only contains what's new since its last reply, not its own reply.
  assert.deepEqual(adapters.claude!.received[1], [
    "<codex>\ncodex reply 1\n</codex>",
    "<host>\nround 2\n</host>",
  ].join("\n\n"));
});

test("interrupting ends the round and later agents do not speak", async (t) => {
  const { adapters, store, runtime, events, groupId } = await setup(t);
  adapters.claude!.script = () => "hang";
  const round = runtime.startRound(groupId, "question", ["claude", "codex"]);
  while (!events.some((event) => event.type === "agent.text")) await new Promise((r) => setImmediate(r));
  assert.equal(runtime.isBusy(groupId), true);

  assert.equal(await runtime.interrupt(groupId), true);
  assert.equal(await round.done, "interrupted");
  assert.equal(runtime.isBusy(groupId), false);
  assert.deepEqual(texts(store, groupId), ["host:-:question", "claude:interrupted:partial"]);
  assert.deepEqual(adapters.codex!.received, []);
  assert.equal(events.at(-1)?.type, "round.ended");
  assert.equal(await runtime.interrupt(groupId), false);
});

test("an interrupted reply is not forwarded to other agents", async (t) => {
  const { adapters, runtime, events, groupId } = await setup(t);
  adapters.claude!.script = (_, call) => call === 1 ? "hang" : [
    { type: "end", outcome: "completed", text: "ok" },
  ];
  const round = runtime.startRound(groupId, "q1", ["claude"]);
  while (!events.some((event) => event.type === "agent.text")) await new Promise((r) => setImmediate(r));
  await runtime.interrupt(groupId);
  await round.done;

  await runtime.startRound(groupId, "q2", ["codex"]).done;
  assert.deepEqual(adapters.codex!.received, ["<host>\nq1\n</host>\n\n<host>\nq2\n</host>"]);
});

test("an error ends the round, later agents do not speak, and the failed agent gets the content again", async (t) => {
  const { adapters, store, runtime, groupId } = await setup(t);
  adapters.claude!.script = (_, call) => call === 1 ? new Error("CLI crashed") : [
    { type: "end", outcome: "completed", text: "recovered" },
  ];
  assert.equal(await runtime.startRound(groupId, "q1", ["claude", "codex"]).done, "failed");
  const failed = store.transcript(groupId).at(-1);
  assert.equal(failed?.status, "failed");
  assert.equal(failed?.error, "CLI crashed");
  assert.deepEqual(adapters.codex!.received, []);
  assert.equal(store.get(groupId)?.agents.claude?.cursor, 0);

  assert.equal(await runtime.startRound(groupId, "q2", ["claude"]).done, "completed");
  assert.equal(adapters.claude!.received[1], "<host>\nq1\n</host>\n\n<host>\nq2\n</host>");
  // After an error the cached session is dropped and resumed next time from the recorded native session id.
  assert.deepEqual(adapters.claude!.calls.map((call) => call.kind), ["start", "resume"]);
});

test("a reply stream that ends without an end event counts as failed", async (t) => {
  const { adapters, store, runtime, groupId } = await setup(t);
  adapters.claude!.script = () => [{ type: "text", delta: "cut off" }];
  assert.equal(await runtime.startRound(groupId, "q", ["claude", "codex"]).done, "failed");
  assert.deepEqual(texts(store, groupId).at(-1), "claude:failed:cut off");
  assert.deepEqual(adapters.codex!.received, []);
});

test("rejects invalid rounds synchronously and only one round runs at a time", async (t) => {
  const { adapters, runtime, events, groupId } = await setup(t, ["claude", "codex"]);
  const rejects = (fn: () => unknown, code: string) =>
    assert.throws(fn, (error: unknown) => error instanceof GroupError && error.code === code);
  rejects(() => runtime.startRound("missing", "q", ["claude"]), "group_not_found");
  rejects(() => runtime.startRound(groupId, "  ", ["claude"]), "empty_message");
  rejects(() => runtime.startRound(groupId, "q", []), "no_speaker");
  rejects(() => runtime.startRound(groupId, "q", ["claude", "claude"]), "invalid_order");
  rejects(() => runtime.startRound(groupId, "q", ["grok"]), "invalid_order");

  adapters.claude!.script = () => "hang";
  const round = runtime.startRound(groupId, "q", ["claude"]);
  rejects(() => runtime.startRound(groupId, "q", ["codex"]), "busy");
  while (!events.some((event) => event.type === "agent.text")) await new Promise((r) => setImmediate(r));
  await runtime.interrupt(groupId);
  await round.done;
});

test("system prompts list the user and the other members, not the agent itself", async (t) => {
  const { adapters, runtime, groupId } = await setup(t);
  await runtime.startRound(groupId, "q", ["codex"]).done;
  const prompt = adapters.codex!.calls[0]!.options.systemPrompt;
  assert.match(prompt, /- <host>: the user\.\n- <claude>\n- <grok>\n/u);
  assert.doesNotMatch(prompt, /<codex>/u);
  assert.equal(adapters.codex!.calls[0]!.options.cwd, "/work/demo");
  assert.ok(prompt.includes("`/work` and `~/preview`"));
});

test("system prompts carry the collaboration setting read when the session opens", async (t) => {
  const { store, groupId } = await setup(t, ["claude"]);
  const claude = new FakeAdapter("claude");
  let collaboration = "Keep the first round short.";
  const runtime = new GroupRuntime({ projectRoot: "/work", store, agents: new AgentRegistry([claude]), collaboration: () => collaboration });
  t.after(() => runtime.shutdown());
  collaboration = "Say so when nothing is left to add.";
  await runtime.startRound(groupId, "q", ["claude"]).done;
  assert.match(claude.calls[0]!.options.systemPrompt, /# User's collaboration rules[\s\S]*Say so when nothing/u);
});

test("after a restart the group is still there and agents resume their native sessions", async (t) => {
  const { directory, adapters, runtime, groupId } = await setup(t, ["claude", "codex"]);
  await runtime.startRound(groupId, "before restart", ["claude"]).done;
  await runtime.shutdown();

  const store = await GroupStore.open(directory);
  const fresh = { claude: new FakeAdapter("claude"), codex: new FakeAdapter("codex") };
  const restarted = new GroupRuntime({ projectRoot: "/work", store, agents: new AgentRegistry(Object.values(fresh)) });
  t.after(() => restarted.shutdown());

  assert.equal(store.get(groupId)?.agents.claude?.nativeSessionId, "claude-session-1");
  await restarted.startRound(groupId, "after restart", ["claude", "codex"]).done;
  assert.deepEqual(fresh.claude.calls.map((call) => [call.kind, call.nativeId]), [["resume", "claude-session-1"]]);
  assert.deepEqual(fresh.claude.received, ["<host>\nafter restart\n</host>"]);
  assert.deepEqual(fresh.codex.received, [[
    "<host>\nbefore restart\n</host>",
    "<claude>\nclaude reply 1\n</claude>",
    "<host>\nafter restart\n</host>",
    "<claude>\nclaude reply 1\n</claude>",
  ].join("\n\n")]);
  assert.equal(adapters.claude!.received.length, 1);
});

test("approvals are tagged with the group and agent, and their outcome is recorded as activity", async (t) => {
  const { adapters, store, runtime, groupId } = await setup(t, ["claude"]);
  adapters.claude!.script = () => [
    { type: "ask", toolName: "Bash" },
    { type: "end", outcome: "completed", text: "done" },
  ];
  runtime.approvals.onEvent((event) => {
    if (event.type !== "approval.requested") return;
    assert.equal(event.approval.groupId, groupId);
    assert.equal(event.approval.agent, "claude");
    runtime.approvals.respond(event.approval.approvalId, "allow");
  });
  assert.equal(await runtime.startRound(groupId, "q", ["claude"]).done, "completed");
  assert.deepEqual(store.transcript(groupId).at(-1)?.activities, [{ kind: "approval", decision: "allow" }]);
});

test("interrupting denies the pending approval", async (t) => {
  const { adapters, store, runtime, groupId } = await setup(t, ["claude", "codex"]);
  adapters.claude!.script = () => [
    { type: "ask", toolName: "Bash" },
    { type: "end", outcome: "interrupted", text: "" },
  ];
  const round = runtime.startRound(groupId, "q", ["claude", "codex"]);
  while (runtime.approvals.pending(groupId).length === 0) await new Promise((r) => setImmediate(r));
  const snapshot = runtime.round(groupId);
  assert.equal(snapshot?.speaking, "claude");
  await runtime.interrupt(groupId);
  assert.equal(await round.done, "interrupted");
  assert.deepEqual(store.transcript(groupId).at(-1)?.activities, [{ kind: "approval", decision: "deny" }]);
  assert.equal(runtime.approvals.pending(groupId).length, 0);
  assert.equal(runtime.round(groupId), null);
});

test("the live round snapshot tracks streamed text and resets it when activity arrives", async (t) => {
  const { adapters, runtime, events, groupId } = await setup(t, ["claude"]);
  adapters.claude!.script = () => [
    { type: "text", delta: "Let me look" },
    { type: "activity", activity: { kind: "tool", toolName: "Read" } },
    { type: "text", delta: "Answer" },
    { type: "end", outcome: "completed", text: "Answer" },
  ];
  const snapshots: (string | undefined)[] = [];
  runtime.onEvent((event) => {
    if (event.type === "agent.text" || event.type === "agent.activity") snapshots.push(runtime.round(groupId)?.text);
  });
  await runtime.startRound(groupId, "q", ["claude"]).done;
  assert.deepEqual(snapshots, ["Let me look", "", "Answer"]);
  assert.ok(events.some((event) => event.type === "agent.activity"));
});

test("a dead session is replaced by resuming the native session", async (t) => {
  const { adapters, runtime, groupId } = await setup(t, ["claude"]);
  await runtime.startRound(groupId, "q1", ["claude"]).done;
  await adapters.claude!.sessions[0]!.close();
  await runtime.startRound(groupId, "q2", ["claude"]).done;
  assert.deepEqual(adapters.claude!.calls.map((call) => [call.kind, call.nativeId]), [
    ["start", null],
    ["resume", "claude-session-1"],
  ]);
});

test("idle sessions are closed and resumed on the next call", async (t) => {
  const { adapters, runtime, groupId } = await setup(t, ["claude"]);
  await runtime.startRound(groupId, "q1", ["claude"]).done;
  assert.equal(await runtime.closeIdleSessions(Date.now()), 0);
  assert.equal(await runtime.closeIdleSessions(Date.now() + 16 * 60_000), 1);
  assert.equal(adapters.claude!.sessions[0]!.closed, true);
  await runtime.startRound(groupId, "q2", ["claude"]).done;
  assert.equal(adapters.claude!.calls.at(-1)?.kind, "resume");
});

test("agents that close after each turn are resumed for every call", async (t) => {
  const { adapters, runtime, groupId } = await setup(t, ["codex"]);
  adapters.codex!.closeAfterTurn = true;
  await runtime.startRound(groupId, "q1", ["codex"]).done;
  assert.equal(adapters.codex!.sessions[0]!.closed, true);
  await runtime.startRound(groupId, "q2", ["codex"]).done;
  assert.deepEqual(adapters.codex!.calls.map((call) => [call.kind, call.nativeId]), [
    ["start", null],
    ["resume", "codex-session-1"],
  ]);
  assert.equal(adapters.codex!.sessions[1]!.closed, true);
});

test("changed settings take effect on the agent's next call by reopening its session", async (t) => {
  const { adapters, store, runtime, groupId } = await setup(t, ["claude", "codex"]);
  await runtime.startRound(groupId, "q1", ["claude"]).done;
  assert.deepEqual(adapters.claude!.calls[0]!.options.settings, { model: null, effort: null, permission: null });

  // In the second round, codex's settings change after claude speaks and before codex does: codex uses the new settings this round.
  adapters.claude!.script = (_, call) => [{ type: "end", outcome: "completed", text: `claude ${call}` }];
  runtime.onEvent((event) => {
    if (event.type === "entry.appended" && event.entry.from.role === "agent" && event.entry.from.agent === "claude") {
      void store.update(groupId, (group) => {
        group.agents.codex!.settings = { model: "large", effort: "high", permission: "yolo" };
      });
    }
  });
  await runtime.startRound(groupId, "q2", ["claude", "codex"]).done;
  assert.deepEqual(adapters.codex!.calls[0]!.options.settings, { model: "large", effort: "high", permission: "yolo" });

  // claude's settings didn't change, so its session is reused; once they change, the old session is closed and resumed with the new settings.
  assert.equal(adapters.claude!.calls.length, 1);
  await store.update(groupId, (group) => {
    group.agents.claude!.settings = { model: "small", effort: null, permission: null };
  });
  await runtime.startRound(groupId, "q3", ["claude"]).done;
  assert.equal(adapters.claude!.sessions[0]!.closed, true);
  assert.deepEqual(adapters.claude!.calls.map((call) => [call.kind, call.nativeId, call.options.settings.model]), [
    ["start", null, null],
    ["resume", "claude-session-1", "small"],
  ]);
});

test("compaction runs agents in order, skips agents without a session, and only notifies the host", async (t) => {
  const { adapters, store, runtime, events, groupId } = await setup(t);
  adapters.codex!.closeAfterTurn = true;
  await runtime.startRound(groupId, "q1", ["claude", "codex"]).done;

  const compaction = runtime.compact(groupId, ["codex", "grok", "claude"]);
  assert.equal(runtime.isBusy(groupId), true);
  assert.deepEqual(runtime.compaction(groupId)?.agents, ["codex", "grok", "claude"]);
  assert.throws(() => runtime.startRound(groupId, "q", ["claude"]), /compacting context/u);
  assert.throws(() => runtime.compact(groupId, ["claude"]), /busy/u);
  await compaction.done;

  assert.equal(runtime.isBusy(groupId), false);
  assert.deepEqual(adapters.codex!.compacted, ["codex-session-1"]);
  assert.deepEqual(adapters.claude!.compacted, ["claude-session-1"]);
  assert.deepEqual(adapters.grok!.calls, []);
  // codex closes its process after every use, compaction included; claude's session is kept for reuse.
  assert.equal(adapters.codex!.sessions.at(-1)!.closed, true);
  assert.equal(adapters.claude!.sessions.length, 1);
  assert.deepEqual(store.transcript(groupId).slice(-3).map((entry) => [entry.from, entry.text, entry.noticeText]), [
    [{ role: "notice", agent: "codex" }, "Compacted codex's context.", { key: "notice.compacted", params: { agent: "codex" } }],
    [
      { role: "notice", agent: "grok" },
      "grok hasn't replied yet, so there is no context to compact.",
      { key: "notice.compactNoSession", params: { agent: "grok" } },
    ],
    [{ role: "notice", agent: "claude" }, "Compacted claude's context.", { key: "notice.compacted", params: { agent: "claude" } }],
  ]);
  assert.deepEqual(events.filter((event) => event.type.startsWith("compact.")).map((event) => event.type), [
    "compact.started",
    "compact.progress",
    "compact.progress",
    "compact.progress",
    "compact.ended",
  ]);

  // Notices aren't forwarded to any AI.
  await runtime.startRound(groupId, "q2", ["grok"]).done;
  assert.ok(!adapters.grok!.received[0]!.includes("压缩"));
});

test("a failed compaction is reported and the session is reopened next time", async (t) => {
  const { adapters, store, runtime, groupId } = await setup(t, ["claude"]);
  await runtime.startRound(groupId, "q1", ["claude"]).done;
  adapters.claude!.compactError = new Error("context too small");
  await runtime.compact(groupId, ["claude"]).done;
  assert.deepEqual(store.transcript(groupId).at(-1)?.noticeText, {
    key: "notice.compactFailed",
    params: { agent: "claude", error: "context too small" },
  });
  assert.equal(adapters.claude!.sessions[0]!.closed, true);
  await runtime.startRound(groupId, "q2", ["claude"]).done;
  assert.equal(adapters.claude!.calls.at(-1)?.kind, "resume");
});

test("compaction rejects agents outside the group", async (t) => {
  const { runtime, groupId } = await setup(t, ["claude"]);
  assert.throws(() => runtime.compact(groupId, []), /Choose at least one AI/u);
  assert.throws(() => runtime.compact(groupId, ["codex"]), /isn't a member of this group/u);
});

test("two members sharing one CLI keep distinct native sessions across resumes", async (t) => {
  const { adapters, store, runtime, groupId } = await setup(t, [
    { tag: "alice", kind: "codex" },
    { tag: "bob", kind: "codex" },
  ]);
  const adapter = adapters.codex!;
  adapter.closeAfterTurn = true;

  await runtime.startRound(groupId, "first", ["alice", "bob"]).done;
  assert.deepEqual(adapter.calls.map((call) => [call.kind, call.nativeId]), [
    ["start", null],
    ["start", null],
  ]);
  assert.equal(store.get(groupId)?.agents.alice?.nativeSessionId, "codex-session-1");
  assert.equal(store.get(groupId)?.agents.bob?.nativeSessionId, "codex-session-2");

  await runtime.startRound(groupId, "alice again", ["alice"]).done;
  await runtime.startRound(groupId, "bob again", ["bob"]).done;
  assert.deepEqual(adapter.calls.slice(2).map((call) => [call.kind, call.nativeId]), [
    ["resume", "codex-session-1"],
    ["resume", "codex-session-2"],
  ]);
});

test("members sharing one CLI keep approvals and interruption tied to their tags", async (t) => {
  const { adapters, runtime, events, groupId } = await setup(t, [
    { tag: "alice", kind: "codex" },
    { tag: "bob", kind: "codex" },
  ]);
  const adapter = adapters.codex!;
  const approvals: string[] = [];
  adapter.script = () => [
    { type: "ask", toolName: "Bash" },
    { type: "end", outcome: "completed", text: "done" },
  ];
  runtime.approvals.onEvent((event) => {
    if (event.type !== "approval.requested") return;
    approvals.push(event.approval.agent);
    runtime.approvals.respond(event.approval.approvalId, "allow");
  });
  await runtime.startRound(groupId, "approve", ["alice", "bob"]).done;
  assert.deepEqual(approvals, ["alice", "bob"]);

  adapter.script = () => "hang";
  const round = runtime.startRound(groupId, "stop alice", ["alice"]);
  while (!events.some((event) => event.type === "agent.text" && event.agent === "alice")) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  await runtime.interrupt(groupId);
  assert.equal(await round.done, "interrupted");

  adapter.script = () => [{ type: "end", outcome: "completed", text: "bob is fine" }];
  assert.equal(await runtime.startRound(groupId, "call bob", ["bob"]).done, "completed");
  assert.equal(adapter.sessions.at(-1)?.nativeId, "codex-session-2");
});

test("members sharing one CLI compact their own sessions", async (t) => {
  const { adapters, store, runtime, groupId } = await setup(t, [
    { tag: "alice", kind: "codex" },
    { tag: "bob", kind: "codex" },
  ]);
  const adapter = adapters.codex!;
  await runtime.startRound(groupId, "open", ["alice", "bob"]).done;
  await runtime.compact(groupId, ["bob", "alice"]).done;

  assert.deepEqual(adapter.compacted, ["codex-session-2", "codex-session-1"]);
  assert.deepEqual(store.transcript(groupId).slice(-2).map((entry) => entry.text), [
    "Compacted bob's context.",
    "Compacted alice's context.",
  ]);
});

test("an unavailable frozen kind fails when its turn arrives", async (t) => {
  const { adapters, store, runtime, groupId } = await setup(t, [
    { tag: "helper", kind: "claude" },
    { tag: "alice", kind: "codex" },
  ], ["claude"]);

  assert.equal(await runtime.startRound(groupId, "question", ["helper", "alice"]).done, "failed");
  assert.equal(adapters.claude!.received.length, 1);
  assert.match(adapters.claude!.calls[0]!.options.systemPrompt, /- <alice>/u);
  const failed = store.transcript(groupId).at(-1)!;
  assert.deepEqual(failed.from, { role: "agent", agent: "alice" });
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "The Codex CLI used by alice isn't configured in config.json.");
});

test("compaction records an unavailable kind and continues with later members", async (t) => {
  const { adapters, store, runtime, groupId } = await setup(t, [
    { tag: "alice", kind: "codex" },
    { tag: "helper", kind: "claude" },
  ], ["claude"]);
  await runtime.startRound(groupId, "open helper", ["helper"]).done;
  await store.update(groupId, (group) => {
    group.agents.alice!.nativeSessionId = "orphan-codex-session";
  });

  await runtime.compact(groupId, ["alice", "helper"]).done;
  assert.deepEqual(store.transcript(groupId).slice(-2).map((entry) => entry.text), [
    "alice isn't connected; skipped.",
    "Compacted helper's context.",
  ]);
  assert.deepEqual(adapters.claude!.compacted, ["claude-session-1"]);
});

test("compaction records an unsupported member and continues without opening its session", async (t) => {
  const { adapters, store, runtime, groupId } = await setup(t, [
    { tag: "alice", kind: "codex" },
    { tag: "helper", kind: "claude" },
  ], undefined, { codex: ["compact"] });
  await runtime.startRound(groupId, "open helper", ["helper"]).done;
  await store.update(groupId, (group) => {
    group.agents.alice!.nativeSessionId = "codex-session-left-behind";
  });

  await runtime.compact(groupId, ["alice", "helper"]).done;
  assert.deepEqual(store.transcript(groupId).slice(-2).map((entry) => entry.text), [
    "alice doesn't support compaction; skipped.",
    "Compacted helper's context.",
  ]);
  assert.deepEqual(adapters.codex!.calls, []);
  assert.deepEqual(adapters.claude!.compacted, ["claude-session-1"]);
});

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("usage is not_started without a native session and does not call the module", async (t) => {
  const { adapters, runtime, groupId } = await setup(t, ["claude"]);
  assert.deepEqual(await runtime.readUsage(groupId, "claude", "view"), { status: "not_started" });
  assert.equal(adapters.claude!.usageRequests.length, 0);
});

test("usage passes the native id and maps null to none", async (t) => {
  const { adapters, runtime, groupId } = await setup(t, ["claude"]);
  await runtime.startRound(groupId, "hi", ["claude"]).done;
  assert.deepEqual(await runtime.readUsage(groupId, "claude", "turn"), {
    status: "ok",
    parts: [{ kind: "quota", window: { name: "claude" }, left: 50 }],
  });
  const request = adapters.claude!.usageRequests[0]!;
  assert.equal(request.nativeId, "claude-session-1");
  assert.equal(request.model, null);
  assert.equal(request.cwd, "/work/demo");
  assert.equal(request.reason, "turn");
  adapters.claude!.usageScript = () => Promise.resolve(null);
  assert.deepEqual(await runtime.readUsage(groupId, "claude", "visible"), { status: "none" });
});

test("usage follows each member's selected model without reopening its session", async (t) => {
  const { adapters, store, runtime, groupId } = await setup(t, ["claude", "codex"]);
  await runtime.startRound(groupId, "hi", ["claude", "codex"]).done;
  for (const model of ["large", "small", null]) {
    await store.update(groupId, (group) => {
      group.agents.claude!.settings = { model, effort: null, permission: null };
    });
    await runtime.readUsage(groupId, "claude", "view");
    await runtime.readUsage(groupId, "codex", "visible");
  }
  assert.deepEqual(adapters.claude!.usageRequests.map((request) => request.model), ["large", "small", null]);
  assert.deepEqual(adapters.codex!.usageRequests.map((request) => request.model), [null, null, null]);
  assert.equal(adapters.claude!.calls.length, 1);
  assert.equal(adapters.codex!.calls.length, 1);
});

test("session(false) only returns a running session; session(true) resumes one", async (t) => {
  const { adapters, runtime, groupId } = await setup(t, ["claude"]);
  await runtime.startRound(groupId, "hi", ["claude"]).done;
  const adapter = adapters.claude!;
  const seen: unknown[] = [];
  adapter.usageScript = async (request) => {
    seen.push(await request.session(false));
    return [];
  };
  await runtime.readUsage(groupId, "claude", "visible");
  assert.equal(seen[0], adapter.sessions[0]);

  await runtime.closeSessions(groupId);
  await runtime.readUsage(groupId, "claude", "visible");
  assert.equal(seen[1], null);
  assert.equal(adapter.calls.length, 1);

  adapter.usageScript = async (request) => {
    seen.push(await request.session(true));
    return [];
  };
  await runtime.readUsage(groupId, "claude", "view");
  assert.deepEqual(adapter.calls.map((call) => call.kind), ["start", "resume"]);
  assert.equal(seen[2], adapter.sessions[1]);
});

test("usage gets no session while this member speaks, but other members speaking do not matter", async (t) => {
  const { adapters, runtime, groupId, events } = await setup(t, ["claude", "codex"]);
  await runtime.startRound(groupId, "hi", ["claude", "codex"]).done;
  adapters.codex!.script = () => "hang";
  const before = events.length;
  const round = runtime.startRound(groupId, "again", ["codex"]);
  while (!events.slice(before).some((event) => event.type === "agent.text" && event.agent === "codex")) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  const sessions: unknown[] = [];
  for (const adapter of [adapters.claude!, adapters.codex!]) {
    adapter.usageScript = async (request) => {
      sessions.push(await request.session(true));
      return [];
    };
  }
  await runtime.readUsage(groupId, "codex", "view");
  await runtime.readUsage(groupId, "claude", "view");
  assert.equal(sessions[0], null);
  assert.equal(sessions[1], adapters.claude!.sessions[0]);
  await runtime.interrupt(groupId);
  await round.done;
});

test("agent.settled comes after the native id is saved and the process is closed", async (t) => {
  const { adapters, runtime, store, groupId } = await setup(t, ["codex"]);
  const adapter = adapters.codex!;
  adapter.closeAfterTurn = true;
  const gap: unknown[] = [];
  adapter.usageScript = async (request) => {
    gap.push(await request.session(true));
    return [];
  };
  const settled: { nativeId: string | null; closed: boolean | undefined }[] = [];
  runtime.onEvent((event) => {
    // The reply is already in the record but the process isn't closed yet: in this gap usage can't get the session either.
    if (event.type === "entry.appended" && event.entry.from.role === "agent") {
      void runtime.readUsage(groupId, "codex", "view");
    }
    if (event.type === "agent.settled") {
      settled.push({
        nativeId: store.get(groupId)!.agents.codex!.nativeSessionId,
        closed: adapter.sessions[0]?.closed,
      });
    }
  });
  await runtime.startRound(groupId, "hi", ["codex"]).done;
  await runtime.startRound(groupId, "again", ["codex"]).done;
  assert.deepEqual(settled, [
    { nativeId: "codex-session-1", closed: true },
    { nativeId: "codex-session-1", closed: true },
  ]);
  // usage in the gap didn't start a process: only the two replies opened one each.
  assert.deepEqual(gap, [null, null]);
  assert.deepEqual(adapter.calls.map((call) => call.kind), ["start", "resume"]);
});

test("compaction settles after the member is no longer marked busy", async (t) => {
  const { adapters, runtime, groupId, events } = await setup(t, ["claude"]);
  await runtime.startRound(groupId, "hi", ["claude"]).done;
  const seen: unknown[] = [];
  adapters.claude!.usageScript = async (request) => {
    seen.push(await request.session(false));
    return [];
  };
  runtime.onEvent((event) => {
    if (event.type === "agent.settled") void runtime.readUsage(groupId, "claude", "turn");
  });
  await runtime.compact(groupId, ["claude"]).done;
  const types = events.map((event) => event.type);
  assert.ok(types.lastIndexOf("agent.settled") > types.lastIndexOf("entry.appended"));
  assert.equal(seen[0], adapters.claude!.sessions[0]);
});

test("concurrent session opens share one process", async (t) => {
  const { adapters, runtime, groupId } = await setup(t, ["claude"]);
  await runtime.startRound(groupId, "hi", ["claude"]).done;
  await runtime.closeSessions(groupId);
  const adapter = adapters.claude!;
  const gate = deferred();
  const resume = adapter.resumeSession.bind(adapter);
  adapter.resumeSession = async (nativeId, options) => {
    await gate.promise;
    return resume(nativeId, options);
  };
  const sessions: unknown[] = [];
  adapter.usageScript = async (request) => {
    sessions.push(await request.session(true));
    return [];
  };
  const reads = [runtime.readUsage(groupId, "claude", "view"), runtime.readUsage(groupId, "claude", "view")];
  gate.resolve();
  await Promise.all(reads);
  assert.deepEqual(adapter.calls.map((call) => call.kind), ["start", "resume"]);
  assert.equal(sessions[0], sessions[1]);
});

test("a settings change while opening reopens before any waiter gets the session", async (t) => {
  const { adapters, runtime, store, groupId } = await setup(t, ["claude"]);
  await runtime.startRound(groupId, "hi", ["claude"]).done;
  await runtime.closeSessions(groupId);
  const adapter = adapters.claude!;
  const gate = deferred();
  const resume = adapter.resumeSession.bind(adapter);
  adapter.resumeSession = async (nativeId, options) => {
    if (adapter.calls.length === 1) await gate.promise;
    return resume(nativeId, options);
  };
  const sessions: unknown[] = [];
  adapter.usageScript = async (request) => {
    sessions.push(await request.session(true));
    return [];
  };
  const reads = [runtime.readUsage(groupId, "claude", "view"), runtime.readUsage(groupId, "claude", "view")];
  await store.update(groupId, (next) => {
    next.agents.claude!.settings = { model: "large", effort: null, permission: null };
  });
  gate.resolve();
  await Promise.all(reads);
  assert.deepEqual(adapter.calls.map((call) => call.options.settings.model), [null, null, "large"]);
  assert.equal(adapter.sessions[1]!.closed, true);
  assert.equal(sessions[0], adapter.sessions[2]);
  assert.equal(sessions[1], adapter.sessions[2]);
});

test("closing a group's sessions waits for an opening session and closes it too", async (t) => {
  const { adapters, runtime, groupId } = await setup(t, ["claude"]);
  await runtime.startRound(groupId, "hi", ["claude"]).done;
  await runtime.closeSessions(groupId);
  const adapter = adapters.claude!;
  const gate = deferred();
  const resume = adapter.resumeSession.bind(adapter);
  adapter.resumeSession = async (nativeId, options) => {
    await gate.promise;
    return resume(nativeId, options);
  };
  adapter.usageScript = async (request) => {
    await request.session(true);
    return [];
  };
  const read = runtime.readUsage(groupId, "claude", "view");
  await new Promise((resolve) => setTimeout(resolve, 1));
  const closing = runtime.closeSessions(groupId);
  gate.resolve();
  await closing;
  await read;
  assert.equal(adapter.sessions[1]!.closed, true);
});

const deliveredFile = "/work/demo/result.txt";
const deliveryReply = `[result](/deliver?path=${encodeURIComponent(deliveredFile)})`;
const deliveryId = "11111111-1111-4111-8111-111111111111";

function deliveryGate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

test("delivery copies finish before the reply is saved or the next agent starts", async (t) => {
  const started = deliveryGate();
  const finish = deliveryGate();
  const f = await setup(t, ["claude", "codex"], undefined, {}, async ({ group, source, signal }) => {
    assert.equal(source, deliveryReply);
    assert.equal(group.cwd, "/work/demo");
    assert.equal(signal.aborted, false);
    started.open();
    await finish.promise;
    return [{ path: deliveredFile, name: "result.txt", status: "available", attachmentId: deliveryId,
      size: 10, expiresAtMs: 1000, binding: { caller: "lanting", projectId: "demo", sessionId: group.id } }];
  });
  f.adapters.claude!.script = () => [
    { type: "text", delta: deliveryReply }, { type: "end", outcome: "completed", text: deliveryReply },
  ];
  const round = f.runtime.startRound(f.groupId, "question", ["claude", "codex"]);
  await started.promise;
  assert.equal(f.store.transcript(f.groupId).length, 1);
  assert.equal(f.adapters.codex!.received.length, 0);
  assert.equal(f.runtime.round(f.groupId)?.speaking, "claude");
  assert.equal(f.runtime.round(f.groupId)?.text, deliveryReply);
  finish.open();
  assert.equal(await round.done, "completed");
  const entry = f.store.transcript(f.groupId)[1]!;
  assert.equal(entry.text, deliveryReply);
  assert.equal(entry.deliveries?.[0]?.status, "available");
  assert.equal(f.adapters.codex!.received.length, 1);
  const reopened = await GroupStore.open(f.directory);
  assert.deepEqual(reopened.transcript(f.groupId)[1]?.deliveries, entry.deliveries);
  assert.equal(f.store.transcript(f.groupId)[2]?.deliveries, undefined);
});

test("stopping during copying preserves completed text, invalidates every delivery and ends the round", async (t) => {
  const started = deliveryGate();
  const f = await setup(t, ["claude", "codex"], undefined, {}, async ({ signal, group }) => {
    started.open();
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    // Even if a callback returns a previously saved copy, cancellation invalidates it.
    return [{ path: deliveredFile, name: "result.txt", status: "available", attachmentId: deliveryId,
      size: 10, expiresAtMs: 1000, binding: { caller: "lanting", projectId: "demo", sessionId: group.id } }];
  });
  const reply = `${deliveryReply} [two](/deliver?path=%2Fwork%2Fdemo%2Ftwo.txt)`;
  f.adapters.claude!.script = () => [{ type: "end", outcome: "completed", text: reply }];
  const round = f.runtime.startRound(f.groupId, "question", ["claude", "codex"]);
  await started.promise;
  assert.equal(await f.runtime.interrupt(f.groupId), true);
  assert.equal(await round.done, "interrupted");
  const entry = f.store.transcript(f.groupId)[1]!;
  assert.equal(entry.status, "completed");
  assert.equal(entry.text, reply);
  assert.deepEqual(entry.deliveries?.map((item) => item.status === "failed" && item.reason), ["interrupted", "interrupted"]);
  assert.equal(f.adapters.codex!.received.length, 0);
});

test("failed and interrupted model replies never start delivery copying", async (t) => {
  let calls = 0;
  const f = await setup(t, ["claude"], undefined, {}, async () => { calls++; return []; });
  for (const outcome of ["failed", "interrupted"] as const) {
    f.adapters.claude!.script = () => [{ type: "end", outcome, text: deliveryReply }];
    assert.equal(await f.runtime.startRound(f.groupId, "question", ["claude"]).done, outcome);
    const result = f.store.transcript(f.groupId).at(-1)!.deliveries?.[0];
    assert.equal(result?.status === "failed" && result.reason, "interrupted");
  }
  assert.equal(calls, 0);
});

test("missing or throwing delivery handlers preserve the reply with failed deliveries", async (t) => {
  for (const handler of [undefined, async () => { throw new Error("storage unavailable"); }]) {
    const f = await setup(t, ["claude"], undefined, {}, handler);
    f.adapters.claude!.script = () => [{ type: "end", outcome: "completed", text: deliveryReply }];
    assert.equal(await f.runtime.startRound(f.groupId, "question", ["claude"]).done, "completed");
    const entry = f.store.transcript(f.groupId).at(-1)!;
    assert.equal(entry.text, deliveryReply);
    assert.equal(entry.deliveries?.[0]?.status === "failed" && entry.deliveries[0].reason, "upload_failed");
  }
});

test("delivery identification uses the same redacted text that is saved", async (t) => {
  let source = "";
  const f = await setup(t, ["claude"], undefined, {}, async (input) => {
    source = input.source;
    return [{ path: "result.txt", name: "result.txt", status: "failed", reason: "invalid_path" }];
  });
  const storedPath = "/storage/result.txt";
  f.adapters.claude!.script = () => [{ type: "end", outcome: "completed", text: `[file](/deliver?path=${storedPath})` }];
  await f.runtime.startRound(f.groupId, "question", ["claude"], [{
    id: deliveryId, path: storedPath, originalName: "result.txt", mimeType: "text/plain", kind: "file", size: 10,
  }]).done;
  assert.equal(source, "[file](/deliver?path=result.txt)");
  assert.equal(f.store.transcript(f.groupId).at(-1)!.text, source);
});

test("stopping just before copying never calls the delivery handler", async (t) => {
  let calls = 0;
  const f = await setup(t, ["claude", "codex"], undefined, {}, async () => { calls++; return []; });
  f.adapters.claude!.script = () => [
    { type: "text", delta: deliveryReply }, { type: "end", outcome: "completed", text: deliveryReply },
  ];
  f.runtime.onEvent((event) => {
    if (event.type === "agent.text") void f.runtime.interrupt(f.groupId);
  });
  assert.equal(await f.runtime.startRound(f.groupId, "question", ["claude", "codex"]).done, "interrupted");
  assert.equal(calls, 0);
  const entry = f.store.transcript(f.groupId).at(-1)!;
  assert.equal(entry.status, "completed");
  assert.equal(entry.deliveries?.[0]?.status === "failed" && entry.deliveries[0].reason, "interrupted");
  assert.equal(f.adapters.codex!.received.length, 0);
});

test("delivery results reach the author on its next call and are not repeated afterwards", async (t) => {
  for (const outcome of ["completed", "interrupted", "failed"] as const) {
    const f = await setup(t, ["claude", "codex"]);
    f.adapters.claude!.script = (_, call) => [{ type: "end", outcome: call === 1 ? outcome : "completed",
      text: call === 1 ? deliveryReply : "follow-up answer" }];
    await f.runtime.startRound(f.groupId, "first", ["claude"]).done;
    assert.equal(f.store.get(f.groupId)?.agents.claude?.cursor, outcome === "failed" ? 0 : 1);
    await f.runtime.startRound(f.groupId, "second", ["codex", "claude"]).done;
    const own = f.adapters.claude!.received[1]!;
    assert.match(own, /<lanting>\nDelivery results for "claude": "result.txt": failed/);
    assert.equal(own.includes(deliveryReply), false);
    assert.equal(f.adapters.codex!.received[0]!.includes("<lanting>"), outcome === "completed");
    const reopened = await GroupStore.open(f.directory);
    assert.equal(reopened.get(f.groupId)?.agents.claude?.cursor, f.store.transcript(f.groupId).at(-1)?.seq);
    await f.runtime.startRound(f.groupId, "third", ["claude"]).done;
    assert.doesNotMatch(f.adapters.claude!.received[2]!, /<lanting>/);
  }
});


test("tool updates replace the matching activity and preserve streamed reply text", async (t) => {
  const { adapters, runtime, events, store, groupId } = await setup(t, ["claude"]);
  adapters.claude!.script = () => [
    { type: "activity", activity: { kind: "tool", toolName: "bash", toolCallId: "first", detail: "" } },
    { type: "activity", activity: { kind: "tool", toolName: "Read", toolCallId: "second", detail: "" } },
    { type: "text", delta: "Answer" },
    { type: "activity.update", toolCallId: "first", activity: { kind: "tool", toolName: "bash", toolCallId: "first", detail: "pwd" } },
    { type: "activity.update", toolCallId: "missing", activity: { kind: "tool", detail: "ignored" } },
    { type: "end", outcome: "completed", text: "Answer" },
  ];
  runtime.onEvent((event) => {
    if (event.type !== "agent.activity.updated") return;
    assert.equal(runtime.round(groupId)?.text, "Answer");
    assert.equal(runtime.round(groupId)?.activities[0]?.detail, "pwd");
    assert.equal(event.index, 0);
  });
  await runtime.startRound(groupId, "q", ["claude"]).done;
  assert.equal(events.filter((event) => event.type === "agent.activity.updated").length, 1);
  assert.deepEqual(store.transcript(groupId).at(-1)?.activities, [
    { kind: "tool", toolName: "bash", toolCallId: "first", detail: "pwd" },
    { kind: "tool", toolName: "Read", toolCallId: "second", detail: "" },
  ]);
});

test("changing session mode reopens the session while omitted and null modes reuse it", async (t) => {
  const { adapters, store, runtime, groupId } = await setup(t, ["claude"]);
  const claude = adapters.claude!;
  await runtime.startRound(groupId, "q1", ["claude"]).done;
  assert.equal(claude.calls.length, 1);

  // Explicit mode: null matches legacy omitted mode and reuses the open session.
  await store.update(groupId, (group) => {
    group.agents.claude!.settings = { model: null, effort: null, permission: null, mode: null };
  });
  await runtime.startRound(groupId, "q2", ["claude"]).done;
  assert.equal(claude.calls.length, 1);
  assert.equal(claude.sessions[0]!.closed, false);

  // Switching to a specific mode closes the old session and resumes with the new mode.
  await store.update(groupId, (group) => {
    group.agents.claude!.settings = { model: null, effort: null, permission: null, mode: "plan" };
  });
  await runtime.startRound(groupId, "q3", ["claude"]).done;
  assert.equal(claude.sessions[0]!.closed, true);
  assert.equal(claude.calls.length, 2);
  assert.deepEqual([claude.calls[1]!.kind, claude.calls[1]!.nativeId, claude.calls[1]!.options.settings.mode], [
    "resume",
    "claude-session-1",
    "plan",
  ]);

  // Clearing mode back to null closes the plan session and resumes with mode: null.
  await store.update(groupId, (group) => {
    group.agents.claude!.settings = { model: null, effort: null, permission: null, mode: null };
  });
  await runtime.startRound(groupId, "q4", ["claude"]).done;
  assert.equal(claude.sessions[1]!.closed, true);
  assert.equal(claude.calls.length, 3);
  assert.deepEqual([claude.calls[2]!.kind, claude.calls[2]!.nativeId, claude.calls[2]!.options.settings.mode], [
    "resume",
    "claude-session-1",
    null,
  ]);
});
