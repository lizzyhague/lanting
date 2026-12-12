import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { KapClient, type KapEvent } from "./kap-client.ts";
import { KapError, LocalKimiService } from "./local-service.ts";

async function fixture(t: TestContext, mode = "normal"): Promise<{ env: NodeJS.ProcessEnv; executable: string; cwd: string; pid: () => Promise<number> }> {
  const directory = await mkdtemp(join(tmpdir(), "lanting-kap-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const executable = join(directory, "fake-kimi.mjs");
  const options = {
    env: { PATH: process.env.PATH }, executable, cwd: directory,
    pid: async () => Number(await readFile(join(directory, "pid"), "utf8")),
  };
  if (mode === "silent") {
    await writeFile(executable, "#!/bin/sh\necho $$ > pid\nexec sleep 60\n", { mode: 0o700 });
    return options;
  }
  const wsModule = import.meta.resolve("ws");
  await writeFile(executable, `#!/usr/bin/env node
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
import { WebSocketServer } from ${JSON.stringify(wsModule)};
writeFileSync(new URL('./pid', import.meta.url), String(process.pid));
const mode = ${JSON.stringify(mode)};
const token = 'fixture-token-do-not-print';
let pongs = 0;
let redirects = 0;
const server = createServer(async (req, res) => {
  const envelope = (data) => res.end(JSON.stringify({code:0,msg:'success',data}));
  if (req.url === '/api/v1/healthz') return envelope({ok:true});
  if (req.headers.authorization !== 'Bearer '+token) { res.writeHead(401); return res.end('{}'); }
  if (req.url === '/api/v1/fail') { res.writeHead(409); return res.end(JSON.stringify({code:40931,msg:'blocked '+token})); }
  if (req.url === '/api/v1/redirect') { res.writeHead(302,{location:'/api/v1/redirected'}); return res.end(); }
  if (req.url === '/api/v1/redirected') redirects++;
  if (req.url === '/api/v1/hang') return;
  if (req.url === '/api/v1/meta') return envelope({pongs,redirects});
  if (req.url === '/api/v1/sessions') {
    let body=''; for await (const chunk of req) body+=chunk;
    return envelope(JSON.parse(body));
  }
  return envelope({});
});
const wss = new WebSocketServer({server});
wss.on('connection', (socket, request) => {
  if (request.headers.authorization !== 'Bearer '+token) return socket.close();
  socket.on('message', (buffer) => {
    const message=JSON.parse(buffer.toString());
    if (message.type === 'pong') { pongs++; return; }
    if (message.type !== 'subscribe') return;
    socket.send(JSON.stringify({type:'response',request_id:message.request_id,code:message.session_id==='missing'?40401:0}));
    if (message.session_id==='missing') return;
    socket.send(JSON.stringify({type:'item.delta',session_id:'unrelated',field:'text',delta:'unrelated'}));
    setTimeout(() => {
      if (socket.readyState !== 1) return;
      socket.send(JSON.stringify({type:message.session_id==='bad-history'?'turns.failed':'turns',session_id:message.session_id,turns:[]}));
      socket.send(JSON.stringify({type:'ping'}));
    }, 30);
  });
});
server.listen(0,'127.0.0.1',()=>{
  const origin=mode==='remote'?'http://example.invalid':'http://127.0.0.1:'+server.address().port;
  if (mode === 'bad-version') {
    console.error('Authorization: Bearer private-placeholder');
    console.error('Incompatible protocol '+token);
  }
  console.log(JSON.stringify({origin,token,kimi_agent_protocol_version:mode==='bad-version'?'99':'1.0.0'}));
});
`, { mode: 0o700 });
  return options;
}

test("owned service authenticates requests, defaults to manual approval, and keeps credentials private", async (t) => {
  const options = await fixture(t);
  const service = await LocalKimiService.start(options);
  t.after(() => service.close());
  const created = await new KapClient(service).createSession({ cwd: options.cwd, profile: "lanting-test" });
  assert.deepEqual((created as unknown as { agent_config: unknown }).agent_config, { permission_mode: "manual", profile: "lanting-test" });
  await assert.rejects(service.request("GET", "/api/v1/fail"), (error: unknown) => {
    assert.ok(error instanceof KapError);
    assert.equal(error.code, 40931);
    assert.ok(!error.message.includes("fixture-token-do-not-print"));
    return true;
  });
  await assert.rejects(service.request("GET", "https://example.invalid"), /Unsupported/);
  await assert.rejects(service.request("GET", "//example.invalid/api/v1/meta"), /Unsupported/);
  await assert.rejects(service.request("GET", "/api/v1/redirect"));
  assert.deepEqual(await service.request("GET", "/api/v1/meta"), { pongs: 0, redirects: 0 });
  assert.equal(JSON.stringify(service), "{}");
  const pending = service.request("GET", "/api/v1/hang");
  const rejection = assert.rejects(pending);
  const pid = await options.pid();
  await service.close();
  await rejection;
  await assert.rejects(service.request("GET", "/api/v1/meta"), /not running/);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("invalid startup origin stops the owned child", async (t) => {
  const options = await fixture(t, "remote");
  await assert.rejects(LocalKimiService.start(options), /Invalid Kimi startup announcement/);
  const pid = await options.pid();
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("startup stderr is bounded and redacted in the server log and stays out of the caller error", async (t) => {
  const options = await fixture(t, "bad-version");
  const log = t.mock.method(console, "error", () => {});
  await assert.rejects(LocalKimiService.start(options), { message: "Unsupported Kimi Agent Protocol version." });
  const output = log.mock.calls.flatMap((call) => call.arguments).join(" ");
  assert.match(output, /Incompatible protocol \[redacted\]/u);
  assert.doesNotMatch(output, /fixture-token|private-placeholder|Authorization/u);
  assert.ok(output.length < 600);
});

test("startup deadline stops a silent child", async (t) => {
  const options = await fixture(t, "silent");
  // The deadline can expire before the OS schedules the child's first instruction.
  // Observe the spawn in the parent instead of racing a pid file in the child.
  const children: ChildProcess[] = [];
  const spawns = channel("child_process");
  const track = (message: unknown) => {
    if (typeof message === "object" && message && "process" in message && message.process instanceof ChildProcess) {
      children.push(message.process);
    }
  };
  spawns.subscribe(track);
  try {
    await assert.rejects(LocalKimiService.start({ ...options, startupTimeoutMs: 250 }), /startup timed out/);
  } finally {
    spawns.unsubscribe(track);
  }
  const pid = children.find((child) => child.spawnfile === options.executable)?.pid;
  assert.ok(pid);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("caller cancellation stops a service while startup is pending", async (t) => {
  const options = await fixture(t, "silent");
  const controller = new AbortController();
  const starting = LocalKimiService.start({ ...options, signal: controller.signal });
  const rejection = assert.rejects(starting, /Stopped by caller/);
  let pid: number | undefined;
  for (let attempt = 0; attempt < 250 && !pid; attempt++) {
    try { pid = await options.pid(); } catch { await delay(20); }
  }
  controller.abort(new Error("Stopped by caller"));
  await rejection;
  assert.ok(pid);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("subscription waits for history, filters sessions, answers heartbeats, and can be opened again", async (t) => {
  const service = await LocalKimiService.start(await fixture(t));
  t.after(() => service.close());
  const client = new KapClient(service);
  const events: KapEvent[] = [];
  const subscription = await client.subscribe("test-session", (event) => events.push(event));
  assert.deepEqual(events.map((event) => event.type), ["turns"]);
  assert.equal(subscription.connected, true);
  await delay(50);
  assert.deepEqual(await service.request("GET", "/api/v1/meta"), { pongs: 1, redirects: 0 });
  subscription.close();
  assert.equal(await subscription.closed, undefined);
  const second = await client.subscribe("test-session", (event) => events.push(event));
  assert.deepEqual(events.map((event) => event.type), ["turns", "turns"]);
  await service.close();
  assert.ok(await second.closed instanceof Error);
});

test("subscription rejects missing sessions and failed history loads", async (t) => {
  const service = await LocalKimiService.start(await fixture(t));
  t.after(() => service.close());
  const client = new KapClient(service);
  await assert.rejects(client.subscribe("missing", () => {}), /40401/);
  await assert.rejects(client.subscribe("bad-history", () => {}), /could not restore/);
});
