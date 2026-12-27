import assert from "node:assert/strict";
import test from "node:test";
import { AcpClient } from "./client.ts";
import { fakeAgy } from "./fake-agy.test-support.ts";
import { agyEnvironment } from "./process.ts";

test("proxy choices preserve group tool credentials and remove conflicting CLI environment", () => {
  const source = {
    HTTPS_PROXY: "http://localhost:8080", NO_PROXY: "example.org", no_proxy: "localhost,example.net",
    ACCESS_TOKEN: "test", CLAUDE_CODE_OAUTH_TOKEN: "test", TERM: "test", BROWSER: "test",
    GH_TOKEN: "test", TEST_GROUP_VALUE: "test", HOME: "home",
  };
  const ordinary = { GH_TOKEN: "test", TEST_GROUP_VALUE: "test", HOME: "home" };
  assert.deepEqual(agyEnvironment(false, source), ordinary);
  const bypass = "example.org,localhost,example.net,127.0.0.1,::1";
  assert.deepEqual(agyEnvironment(true, source), {
    ...ordinary, HTTPS_PROXY: source.HTTPS_PROXY, NO_PROXY: bypass, no_proxy: bypass,
  });
  assert.deepEqual(agyEnvironment(undefined, source), agyEnvironment(true, source));
  assert.deepEqual(agyEnvironment(undefined, ordinary), ordinary);
  assert.deepEqual(agyEnvironment(false, ordinary), ordinary);
  assert.throws(() => agyEnvironment(true, {}), { kind: "proxy" });
  assert.equal(source.ACCESS_TOKEN, "test");
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
    const env = { ...ordinary, [key]: "http://localhost:8080" };
    assert.deepEqual(agyEnvironment(false, env), ordinary);
    assert.equal(agyEnvironment(undefined, env).NO_PROXY, "127.0.0.1,localhost,::1");
  }
});

test("ACP handles split UTF-8, CRLF, noise, late and out-of-order responses and unknown events", async t => {
  const { options, events } = await fakeAgy(t);
  const notifications: unknown[] = [];
  const client = new AcpClient({ ...options, useProxy: true, args: ["--add-dir", options.cwd, "--add-dir", options.cwd + "/extra"],
    onNotification: (method, params) => notifications.push([method, params]) });
  t.after(() => client.close());
  await client.initialize();
  const text = "汉字😀\u2028a\u2029b";
  const order: string[] = [];
  await Promise.all([
    client.request("test/first", {}).then(value => { assert.equal(value, text); order.push("first"); }),
    client.request("test/second", { value: text }).then(value => { assert.equal(value, text); order.push("second"); }),
  ]);
  assert.deepEqual(order, ["second", "first"]);
  assert.deepEqual(notifications, [["future/event", { text }]]);
  await assert.rejects(client.request("test/auth", {}), { kind: "authentication", code: -32000 });
  await assert.rejects(client.request("unknown", {}), { kind: "incompatible", code: -32601 });
  await assert.rejects(client.request("test/wait", {}, { timeoutMs: 25 }), { kind: "timeout" });
  await client.initialize();
  const [start, init] = await events();
  assert.deepEqual(start.args, ["acp", "--add-dir", options.cwd, "--add-dir", options.cwd + "/extra"]);
  assert.ok(start.gh && !start.leaked);
  assert.equal(start.ordinary, "test-group-value");
  assert.equal(init.params.protocolVersion, 1);
  assert.deepEqual(init.params.clientInfo, { name: "lanting", title: "lanting", version: "0.1.0" });
  assert.deepEqual(init.params.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
});

test("bidirectional IDs are independent and unknown methods return method not found", async t => {
  const { options, events } = await fakeAgy(t);
  const client = new AcpClient({ ...options, useProxy: false, onPermission: async () => "once" });
  t.after(() => client.close());
  await client.initialize();
  const response = await client.request("session/prompt", { sessionId: "s", prompt: [] }, { timeoutMs: 3000 });
  assert.deepEqual(response, { outcome: { outcome: "selected", optionId: "once" } });
  const entries = await events();
  assert.equal(entries.find(e => e.id === "unsupported").error.code, -32601);
  assert.equal(entries[0].gh, true);
  assert.equal(entries[0].leaked, false);
});

for (const action of ["cancel", "abort", "close"]) {
  test("pending approval is cancelled once on " + action, { timeout: 8000 }, async t => {
    const { options, events } = await fakeAgy(t);
    const asking = Promise.withResolvers<AbortSignal>();
    const answer = Promise.withResolvers<string>();
    const client = new AcpClient({ ...options, useProxy: false, onPermission: (_, signal) => {
      asking.resolve(signal);
      return answer.promise;
    } });
    t.after(() => client.close());
    await client.initialize();
    const controller = new AbortController();
    const done = assert.rejects(client.request("session/prompt", { sessionId: "s", prompt: [] },
      { signal: controller.signal }), { kind: action === "close" ? "closed" : "cancelled" });
    const signal = await asking.promise;
    if (action === "close") await client.close();
    else if (action === "abort") controller.abort();
    else client.cancel("s");
    assert.ok(signal.aborted);
    answer.resolve("once");
    await done;
    await client.close();
    const entries = await events();
    const outcomes = entries.filter(e => e.result?.outcome).map(e => e.result.outcome);
    assert.deepEqual(outcomes, [{ outcome: "cancelled" }]);
    assert.equal(entries.filter(e => e.method === "session/cancel").length, action === "close" ? 0 : 1);
  });
}

for (const method of ["test/exit", "test/eof"]) {
  test("loss of ACP stream rejects all requests and reaps the process on " + method, async t => {
    const { options, events } = await fakeAgy(t);
    const client = new AcpClient({ ...options, useProxy: false });
    t.after(() => client.close());
    await client.initialize();
    await Promise.all(["test/wait", method].map(name =>
      assert.rejects(client.request(name, {}, { timeoutMs: 4000 }), { kind: "exited" })));
    await client.close();
    const [start] = await events();
    assert.throws(() => process.kill(-start.pid, 0), { code: "ESRCH" });
  });
}

test("close is idempotent and escalates for an unresponsive ACP process", async t => {
  const { options, events } = await fakeAgy(t, "stubborn");
  const client = new AcpClient({ ...options, useProxy: false });
  await client.initialize();
  const closing = client.close();
  assert.equal(client.close(), closing);
  await closing;
  const entries = await events();
  assert.ok(entries.some(e => e.signal === "term"));
  assert.throws(() => process.kill(-entries[0].pid, 0), { code: "ESRCH" });
  await assert.rejects(client.request("test/wait", {}), { kind: "closed" });
});

test("reject incompatible ACP and surface startup failures without raw diagnostics", async t => {
  for (const [scenario, kind] of [["v2", "incompatible"], ["proxy", "proxy"], ["auth", "authentication"]] as const) {
    const { options } = await fakeAgy(t, scenario);
    const client = new AcpClient({ ...options, useProxy: true });
    await assert.rejects(client.initialize(), { kind });
    await client.close();
  }
});

test("a signal error during exit still requires a closed client and an absent process group", async t => {
  const { options, events } = await fakeAgy(t, "stubborn");
  const client = new AcpClient({ ...options, useProxy: false });
  await client.initialize();
  const [{ pid }] = await events();
  const kill = process.kill.bind(process);
  let raced = false;
  t.mock.method(process, "kill", (target: number, signal: NodeJS.Signals | 0) => {
    const result = kill(target, signal);
    if (target === -pid && signal === "SIGKILL") {
      raced = true;
      throw Object.assign(new Error("signal failed during exit"), { code: "EPERM" });
    }
    return result;
  });
  await client.close();
  assert.equal(raced, true);
  assert.throws(() => kill(-pid, 0), { code: "ESRCH" });
});
