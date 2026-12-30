import assert from "node:assert/strict";
import test from "node:test";
import { englishText, hasText, textOf } from "../../i18n/text.ts";
import { AcpClient } from "./client.ts";
import { fakeAgy } from "./fake-agy.test-support.ts";
import { AgyError, classifyError } from "./process.ts";

test("every agy error has lanting's localized text without raw diagnostics", () => {
  const kinds = ["authentication", "incompatible", "proxy", "network", "unavailable", "timeout", "cancelled", "exited", "closed", "rpc",
    "shutdown", "missing", "busy", "deletion", "model", "effort", "permission", "unsupported"] as const;
  for (const kind of kinds) {
    const error = new AgyError(kind);
    const key = "error.antigravity_" + kind;
    assert.ok(error instanceof Error);
    assert.ok(hasText(key), key);
    assert.deepEqual(textOf(error), { key });
    assert.equal(error.message, englishText({ key }));
  }
  const oldId = "00000000-0000-4000-8000-000000000001";
  const missing = classifyError(`Error: conversation "${oldId}" not found\n`);
  assert.equal(missing.kind, "missing");
  assert.equal(missing.message.includes(oldId), false);
  assert.equal(classifyError("private-detail", -32002).kind, "missing");
  assert.equal(classifyError("private-detail", -32000).kind, "authentication");
  assert.equal(classifyError("private-detail", -32601).kind, "incompatible");
  assert.equal(classifyError("private-detail", -1).kind, "rpc");
  assert.equal(classifyError("private-detail").kind, "exited");
  assert.equal(classifyError("Conversation is locked").kind, "busy");
  assert.equal(classifyError("No matching conversations").kind, "missing");
  assert.equal(classifyError('Error: Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF\n').kind, "network");
  assert.equal(classifyError("read tcp 127.0.0.1:12345: connection reset by peer").kind, "network");
  assert.equal(classifyError("net/http: TLS handshake timeout").kind, "network");
  assert.equal(classifyError("502 Bad Gateway").kind, "network");
  assert.equal(classifyError("Socket operation failed to CCPA API: Remote end closed connection without response", -32603).kind, "network");
  assert.equal(classifyError("proxyconnect tcp: dial tcp 127.0.0.1:17890: connection refused").kind, "proxy");
});

test("closing ACP reaps tools in its process group even when they ignore SIGTERM", async t => {
  const fake = await fakeAgy(t);
  const client = new AcpClient({ ...fake.options, useProxy: false });
  fake.managers.push(client);
  await client.initialize();
  const child = await client.request("test/tree", {}, { timeoutMs: 5000 });
  assert.equal(typeof child, "number");
  await client.close();
  assert.throws(() => process.kill(child as number, 0), { code: "ESRCH" });
  const [start] = await fake.events();
  assert.throws(() => process.kill(-start.pid, 0), { code: "ESRCH" });
});

test("an executable that cannot start fails cleanly without exposing its path", async t => {
  const fake = await fakeAgy(t);
  const client = new AcpClient({ ...fake.options, executable: fake.options.executable + "-missing", useProxy: false });
  fake.managers.push(client);
  await assert.rejects(client.initialize(), { kind: "exited", message: "Antigravity process stopped unexpectedly." });
  await client.close();
  assert.equal(client.closed, true);
});
