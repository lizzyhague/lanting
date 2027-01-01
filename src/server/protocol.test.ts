import assert from "node:assert/strict";
import test from "node:test";

import { MAX_BROWSER_MESSAGE_BYTES, parseBrowserRequest, ProtocolError } from "./protocol.ts";

const AGENT_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_AGENT_ID = "22222222-2222-4222-8222-222222222222";

function rejectsWith(source: string, code: string, requestId: string | null): void {
  assert.throws(() => parseBrowserRequest(source), (error: unknown) => {
    assert.ok(error instanceof ProtocolError);
    assert.equal(error.code, code);
    assert.equal(error.requestId, requestId);
    return true;
  });
}

test("parses connection.ready", () => {
  assert.deepEqual(
    parseBrowserRequest(JSON.stringify({ type: "connection.ready", requestId: "r1", extra: 1 })),
    { type: "connection.ready", requestId: "r1" },
  );
});

test("rejects malformed messages and keeps the request id when it is known", () => {
  rejectsWith("{", "invalid_json", null);
  rejectsWith("[]", "invalid_message", null);
  rejectsWith(JSON.stringify({ type: "connection.ready" }), "invalid_field", null);
  rejectsWith(JSON.stringify({ requestId: "x".repeat(129), type: "connection.ready" }), "invalid_field", null);
  rejectsWith(JSON.stringify({ requestId: "r2" }), "invalid_message", "r2");
  rejectsWith(JSON.stringify({ requestId: "r3", type: "nope" }), "unknown_type", "r3");
  rejectsWith(" ".repeat(MAX_BROWSER_MESSAGE_BYTES + 1), "message_too_large", null);
});

test("parses member settings, catalog and compaction requests", () => {
  const groupId = "00000000-0000-4000-8000-000000000000";
  assert.deepEqual(
    parseBrowserRequest(JSON.stringify({ type: "agent.catalog", requestId: "r1", groupId, agent: "my_codex-2" })),
    { type: "agent.catalog", requestId: "r1", groupId, agent: "my_codex-2" },
  );
  assert.deepEqual(
    parseBrowserRequest(JSON.stringify({
      type: "agent.settings", requestId: "r2", groupId, agent: "claude", model: "opus", effort: null, permission: "plan",
    })),
    { type: "agent.settings", requestId: "r2", groupId, agent: "claude", model: "opus", effort: null, permission: "plan" },
  );
  assert.deepEqual(
    parseBrowserRequest(JSON.stringify({ type: "group.compact", requestId: "r3", groupId, agents: ["claude", "grok"] })),
    { type: "group.compact", requestId: "r3", groupId, agents: ["claude", "grok"] },
  );
  rejectsWith(JSON.stringify({ type: "agent.settings", requestId: "r4", groupId, agent: "claude", model: "" }), "invalid_field", "r4");
  rejectsWith(JSON.stringify({
    type: "agent.settings", requestId: "r5", groupId, agent: "claude", model: null, effort: null,
  }), "invalid_field", "r5");
  rejectsWith(JSON.stringify({ type: "agent.catalog", requestId: "r6", groupId, agent: "Claude" }), "invalid_field", "r6");
});

test("settings records and group creation use internal UUIDs", () => {
  assert.deepEqual(
    parseBrowserRequest(JSON.stringify({ type: "settings.catalog", requestId: "r1", agentId: AGENT_ID })),
    { type: "settings.catalog", requestId: "r1", agentId: AGENT_ID },
  );
  assert.deepEqual(
    parseBrowserRequest(JSON.stringify({
      type: "settings.defaults",
      requestId: "r2",
      agentId: AGENT_ID,
      model: null,
      effort: null,
      permission: null,
    })),
    {
      type: "settings.defaults",
      requestId: "r2",
      agentId: AGENT_ID,
      model: null,
      effort: null,
      permission: null,
    },
  );
  assert.deepEqual(
    parseBrowserRequest(JSON.stringify({
      type: "group.create",
      requestId: "r3",
      directory: "demo",
      members: [AGENT_ID, OTHER_AGENT_ID],
      title: "",
    })),
    {
      type: "group.create",
      requestId: "r3",
      directory: "demo",
      members: [AGENT_ID, OTHER_AGENT_ID],
      title: "",
    },
  );
  rejectsWith(JSON.stringify({ type: "settings.catalog", requestId: "r4", agentId: "claude" }), "invalid_field", "r4");
  rejectsWith(JSON.stringify({
    type: "settings.defaults",
    requestId: "r5",
    agentId: "claude",
    model: null,
    effort: null,
    permission: null,
  }), "invalid_field", "r5");
  rejectsWith(JSON.stringify({
    type: "group.create",
    requestId: "r6",
    directory: "demo",
    members: ["claude"],
    title: "",
  }), "invalid_field", "r6");
});

test("parses settings AI list mutations and ignores obsolete add fields", () => {
  assert.deepEqual(
    parseBrowserRequest(JSON.stringify({ type: "settings.agent.add", requestId: "r0" })),
    { type: "settings.agent.add", requestId: "r0" },
  );
  assert.deepEqual(
    parseBrowserRequest(JSON.stringify({
      type: "settings.agent.add",
      requestId: "r1",
      name: "Bad Name",
      kind: "future-cli",
      color: null,
    })),
    { type: "settings.agent.add", requestId: "r1" },
  );
  assert.deepEqual(
    parseBrowserRequest(JSON.stringify({
      type: "settings.agent.update",
      requestId: "r2",
      agentId: AGENT_ID,
      color: "orange",
    })),
    { type: "settings.agent.update", requestId: "r2", agentId: AGENT_ID, color: "orange" },
  );
  assert.deepEqual(
    parseBrowserRequest(JSON.stringify({ type: "settings.agent.remove", requestId: "r3", agentId: AGENT_ID })),
    { type: "settings.agent.remove", requestId: "r3", agentId: AGENT_ID },
  );
  assert.deepEqual(
    parseBrowserRequest(JSON.stringify({
      type: "settings.agent.reorder",
      requestId: "r4",
      order: [OTHER_AGENT_ID, AGENT_ID],
    })),
    { type: "settings.agent.reorder", requestId: "r4", order: [OTHER_AGENT_ID, AGENT_ID] },
  );
  rejectsWith(JSON.stringify({
    type: "settings.agent.update",
    requestId: "r5",
    agentId: AGENT_ID,
  }), "invalid_field", "r5");
});

test("parses the collaboration setting as raw text", () => {
  assert.deepEqual(
    parseBrowserRequest(JSON.stringify({ type: "settings.collaboration", requestId: "r0", collaboration: "" })),
    { type: "settings.collaboration", requestId: "r0", collaboration: "" },
  );
  assert.deepEqual(
    parseBrowserRequest(JSON.stringify({ type: "settings.collaboration", requestId: "r1", collaboration: " a\n" })),
    { type: "settings.collaboration", requestId: "r1", collaboration: " a\n" },
  );
  rejectsWith(JSON.stringify({ type: "settings.collaboration", requestId: "r2" }), "invalid_field", "r2");
  rejectsWith(JSON.stringify({
    type: "settings.collaboration",
    requestId: "r3",
    collaboration: "x".repeat(131_073),
  }), "invalid_field", "r3");
});

test("parses all export policy requests and rejects malformed decisions and directories", () => {
  const groupId = "00000000-0000-4000-8000-000000000000";
  for (const decision of ["allow", "deny"]) {
    const request = { type: "settings.export.default", requestId: "default", decision };
    assert.deepEqual(parseBrowserRequest(JSON.stringify(request)), request);
  }
  for (const policy of ["inherit", "allow", "deny"]) {
    const directory = { type: "settings.export.directory", requestId: "directory", directory: "demo", policy };
    assert.deepEqual(parseBrowserRequest(JSON.stringify(directory)), directory);
    const nested = { ...directory, directory: "a/b" };
    assert.deepEqual(parseBrowserRequest(JSON.stringify(nested)), nested);
    const group = { type: "group.export", requestId: "group", groupId, policy };
    assert.deepEqual(parseBrowserRequest(JSON.stringify(group)), group);
  }
  for (const policy of [undefined, null, true, "", "invalid"]) {
    rejectsWith(JSON.stringify({ type: "settings.export.default", requestId: "r", decision: policy }), "invalid_field", "r");
    rejectsWith(JSON.stringify({ type: "settings.export.directory", requestId: "r", directory: "demo", policy }), "invalid_field", "r");
    rejectsWith(JSON.stringify({ type: "group.export", requestId: "r", groupId, policy }), "invalid_field", "r");
  }
  rejectsWith(JSON.stringify({ type: "settings.export.default", requestId: "r", decision: "inherit" }), "invalid_field", "r");
  for (const directory of [undefined, null, "", ".hidden", "/a", "a/", "a//b", "a/../b", "a/.hidden", "a\\b", "a\0b", "x".repeat(256)]) {
    rejectsWith(JSON.stringify({ type: "settings.export.directory", requestId: "r", directory, policy: "inherit" }), "invalid_field", "r");
  }
  for (const id of [undefined, null, "not-a-uuid"]) {
    rejectsWith(JSON.stringify({ type: "group.export", requestId: "r", groupId: id, policy: "allow" }), "invalid_field", "r");
  }
});

test("parses rename, archive and trash requests", () => {
  const groupId = "00000000-0000-4000-8000-000000000000";
  assert.deepEqual(
    parseBrowserRequest(JSON.stringify({ type: "group.rename", requestId: "r1", groupId, title: "plan" })),
    { type: "group.rename", requestId: "r1", groupId, title: "plan" },
  );
  assert.deepEqual(
    parseBrowserRequest(JSON.stringify({ type: "group.pin", requestId: "r2", groupId, pinned: true })),
    { type: "group.pin", requestId: "r2", groupId, pinned: true },
  );
  for (const type of [
    "groups.archive",
    "groups.unarchive",
    "groups.trash",
    "groups.restore",
    "groups.purge",
  ]) {
    assert.deepEqual(
      parseBrowserRequest(JSON.stringify({ type, requestId: "r2", groupIds: [groupId] })),
      { type, requestId: "r2", groupIds: [groupId] },
    );
  }
  const maximumBatch = parseBrowserRequest(JSON.stringify({
    type: "groups.trash",
    requestId: "r-limit",
    groupIds: Array.from({ length: 1_000 }, () => groupId),
  }));
  if (maximumBatch.type !== "groups.trash") assert.fail("expected groups.trash");
  assert.equal(maximumBatch.groupIds.length, 1_000);
  rejectsWith(JSON.stringify({ type: "groups.trash", requestId: "r3", groupIds: [] }), "invalid_field", "r3");
  rejectsWith(JSON.stringify({
    type: "groups.trash",
    requestId: "r-too-many",
    groupIds: Array.from({ length: 1_001 }, () => groupId),
  }), "invalid_field", "r-too-many");
  rejectsWith(JSON.stringify({ type: "groups.purge", requestId: "r4", groupIds: ["x"] }), "invalid_field", "r4");
  rejectsWith(JSON.stringify({ type: "group.rename", requestId: "r5", groupId, title: "" }), "invalid_field", "r5");
  rejectsWith(JSON.stringify({ type: "group.pin", requestId: "r6", groupId, pinned: 1 }), "invalid_field", "r6");
});

test("usage requests carry a member tag or null", () => {
  const groupId = "00000000-0000-4000-8000-000000000001";
  assert.deepEqual(
    parseBrowserRequest(JSON.stringify({ type: "group.usage", requestId: "r1", groupId, agent: "claude" })),
    { type: "group.usage", requestId: "r1", groupId, agent: "claude" },
  );
  assert.deepEqual(
    parseBrowserRequest(JSON.stringify({ type: "group.usage", requestId: "r2", groupId, agent: null })),
    { type: "group.usage", requestId: "r2", groupId, agent: null },
  );
  assert.deepEqual(
    parseBrowserRequest(JSON.stringify({ type: "group.usage.refresh", requestId: "r3", groupId })),
    { type: "group.usage.refresh", requestId: "r3", groupId },
  );
  rejectsWith(JSON.stringify({ type: "group.usage", requestId: "r4", groupId }), "invalid_field", "r4");
  rejectsWith(JSON.stringify({ type: "group.usage", requestId: "r5", groupId, agent: "Bad" }), "invalid_field", "r5");
  rejectsWith(JSON.stringify({ type: "group.usage.refresh", requestId: "r6", groupId: "x" }), "invalid_field", "r6");
});

test("proxy choices require a boolean and a valid member id", () => {
  const request = { type: "settings.proxy", requestId: "proxy", agentId: AGENT_ID, useProxy: false };
  assert.deepEqual(parseBrowserRequest(JSON.stringify(request)), request);
  rejectsWith(JSON.stringify({ ...request, useProxy: "false" }), "invalid_field", "proxy");
});


test("parses connection.ping and validates history cursor and page limits", () => {
  assert.deepEqual(parseBrowserRequest('{"type":"connection.ping","requestId":"p"}'), { type: "connection.ping", requestId: "p" });
  const base = { type: "group.history", requestId: "h", groupId: AGENT_ID, beforeSeq: 41 };
  assert.deepEqual(parseBrowserRequest(JSON.stringify(base)), base);
  assert.deepEqual(parseBrowserRequest(JSON.stringify({ ...base, limit: 100 })), { ...base, limit: 100 });
  for (const patch of [{ beforeSeq: 0 }, { beforeSeq: 1.2 }, { beforeSeq: "1" }, { beforeSeq: Number.MAX_SAFE_INTEGER + 1 },
    { limit: 0 }, { limit: 101 }, { limit: null }, { limit: 1.2 }]) {
    rejectsWith(JSON.stringify({ ...base, ...patch }), "invalid_message", "h");
  }
});

test("agent.settings and settings.defaults treat mode as optional and reject malformed values", () => {
  const groupId = "00000000-0000-4000-8000-000000000000";
  for (const mode of ["plan", null] as const) {
    assert.deepEqual(
      parseBrowserRequest(JSON.stringify({
        type: "agent.settings", requestId: "m1", groupId, agent: "grok", model: null, effort: null, permission: "ask", mode,
      })),
      { type: "agent.settings", requestId: "m1", groupId, agent: "grok", model: null, effort: null, permission: "ask", mode },
    );
    assert.deepEqual(
      parseBrowserRequest(JSON.stringify({
        type: "settings.defaults", requestId: "m2", agentId: AGENT_ID, model: null, effort: null, permission: null, mode,
      })),
      { type: "settings.defaults", requestId: "m2", agentId: AGENT_ID, model: null, effort: null, permission: null, mode },
    );
  }
  for (const badMode of ["", 123, true, "x".repeat(201)]) {
    rejectsWith(JSON.stringify({
      type: "agent.settings", requestId: "m3", groupId, agent: "grok", model: null, effort: null, permission: null, mode: badMode,
    }), "invalid_field", "m3");
    rejectsWith(JSON.stringify({
      type: "settings.defaults", requestId: "m4", agentId: AGENT_ID, model: null, effort: null, permission: null, mode: badMode,
    }), "invalid_field", "m4");
  }
});
