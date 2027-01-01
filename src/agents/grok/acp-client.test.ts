import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";

import { AcpClient } from "./acp-client.ts";

test("keeps U+2028 and U+2029 inside a JSON-RPC message", { timeout: 2_000 }, async () => {
  const stdout = new PassThrough();
  const proc = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout,
    stderr: new PassThrough(),
    killed: false,
  }) as unknown as ChildProcessWithoutNullStreams;
  const client = new AcpClient(proc);
  try {
    const result = client.request("test/echo", {});
    const response = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { text: "a\u2028b\u2029c" } });
    // Written in two chunks, covering cross-chunk joining and trailing CR at once.
    stdout.write(response.slice(0, 10));
    stdout.write(`${response.slice(10)}\r\n`);
    assert.deepEqual(await result, { text: "a\u2028b\u2029c" });
  } finally {
    await client.close();
  }
});

test("sends mutually exclusive yoloMode and autoMode in session/new, session/resume and applies session/set_mode", { timeout: 2_000 }, async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const sent: Array<{ id: number; method: string; params: Record<string, unknown> }> = [];
  stdin.setEncoding("utf8");
  stdin.on("data", (chunk: string) => {
    for (const line of chunk.split("\n").filter(Boolean)) {
      const request = JSON.parse(line) as { id: number; method: string; params: Record<string, unknown> };
      sent.push(request);
      const result = request.method === "session/new" ? { sessionId: "s-1" } : {};
      stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
    }
  });
  const proc = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr: new PassThrough(),
    killed: false,
  }) as unknown as ChildProcessWithoutNullStreams;
  const client = new AcpClient(proc);
  try {
    assert.equal(await client.sessionNew("/work", false, "rules", true), "s-1");
    await client.sessionResume("s-1", "/work", true, false);
    await client.sessionSetMode("s-1", "plan");
    assert.deepEqual(sent.map(({ method, params }) => ({ method, params })), [
      { method: "session/new", params: { cwd: "/work", mcpServers: [], _meta: { yoloMode: false, autoMode: true, rules: "rules" } } },
      { method: "session/resume", params: { sessionId: "s-1", cwd: "/work", mcpServers: [], _meta: { yoloMode: true, autoMode: false } } },
      { method: "session/set_mode", params: { sessionId: "s-1", modeId: "plan" } },
    ]);
    await assert.rejects(client.sessionNew("/work", true, "rules", true), /mutually exclusive/u);
    await assert.rejects(client.sessionResume("s-1", "/work", true, true), /mutually exclusive/u);
  } finally {
    await client.close();
  }
});
