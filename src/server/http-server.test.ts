import assert from "node:assert/strict";
import { once } from "node:events";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { PassThrough } from "node:stream";
import { SharedUploadError, type AttachmentBinding } from "../attachments/types.ts";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { WebSocket } from "ws";

import { FakeAdapter } from "../agents/fake-adapter.test-support.ts";
import { PALETTE } from "../agents/palette.ts";
import { AgentRegistry } from "../agents/registry.ts";
import { GroupRuntime } from "../group/runtime.ts";
import type { ExportOverride, ExportPolicy } from "../group/export-policy.ts";
import { GroupService } from "../group/service.ts";
import { GroupStore } from "../state/group-store.ts";
import { SettingsStore } from "../state/settings-store.ts";
import { COOKIE_NAME } from "./auth.ts";
import { ConnectionHub } from "./hub.ts";
import { WebServer, type WebServerOptions } from "./http-server.ts";

const TOKEN = "0123456789abcdef0123456789abcdef";

async function startServer(t: test.TestContext, options: Partial<WebServerOptions> = {}) {
  const webRoot = await mkdtemp(path.join(tmpdir(), "lanting-web-"));
  await writeFile(path.join(webRoot, "index.html"),
    '<!doctype html><html><head><script src="/app.js"></script></head><body>lanting</body></html>');
  await writeFile(path.join(webRoot, "view.html"),
    '<!doctype html><html><head><script src="/theme.js"></script><script type="module" src="/viewer.js"></script><link href="/viewer.css" rel="stylesheet"></head></html>');
  await writeFile(path.join(webRoot, "composer-attachments.js"), "");
  await writeFile(path.join(webRoot, "app.js"), "console.log('app');\n");
  await writeFile(path.join(webRoot, "agents.js"), "export const agents = [];\n");
  await writeFile(path.join(webRoot, "boot.js"), "");
  await writeFile(path.join(webRoot, "theme.js"), "");
  await writeFile(path.join(webRoot, "confirm-dialog.js"), "");
  await writeFile(path.join(webRoot, "markdown.js"), "");
  await writeFile(path.join(webRoot, "delivery-card.js"), "");
  await writeFile(path.join(webRoot, "notice.js"), "");
  await writeFile(path.join(webRoot, "selection-bar.js"), "");
  await writeFile(path.join(webRoot, "viewer.js"), 'import "./markdown.js";\n');
  await writeFile(path.join(webRoot, "viewer.css"), ".file-viewer {}\n");
  await writeFile(path.join(webRoot, "styles.css"), "");
  await writeFile(path.join(webRoot, "marck-script.ttf"), "font");
  await writeFile(path.join(webRoot, "icon.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  await writeFile(path.join(webRoot, "manifest.webmanifest"), "{}");
  await writeFile(path.join(webRoot, "sw.js"), "// sw\n");
  await writeFile(path.join(webRoot, "icon-192.png"), "png");
  await writeFile(path.join(webRoot, "icon-512.png"), "png");
  await writeFile(path.join(webRoot, "icon-512-maskable.png"), "png");
  const projectRoot = path.join(webRoot, "projects");
  await mkdir(path.join(projectRoot, "demo"), { recursive: true });
  const store = await GroupStore.open(path.join(webRoot, "data"));
  const claude = new FakeAdapter("claude");
  const agents = new AgentRegistry([claude]);
  const runtime = new GroupRuntime({ projectRoot, store, agents });
  const settings = await SettingsStore.open(path.join(webRoot, "data"), ["claude"]);
  const groups = new GroupService({ projectRoot, store, runtime, agents, settings });
  const hub = new ConnectionHub();
  groups.onEvent((event) => {
    hub.handle(event.scope === "global"
      ? { target: "global", payload: event.payload }
      : { target: "group", groupId: event.groupId, payload: event.payload });
  });
  const uploaded: { ticket: string; body: string }[] = [];
  const download = { bytes: Buffer.from([0, 255, 42]), error: null as Error | null,
    calls: [] as { binding: AttachmentBinding; id: string }[], sources: [] as PassThrough[], length: "3" };
  const uploads = {
    async getContent(binding: AttachmentBinding, id: string, _signal?: AbortSignal): Promise<IncomingMessage> {
      download.calls.push({ binding, id });
      if (download.error) throw download.error;
      const source = Object.assign(new PassThrough(), { headers: { "content-length": download.length } });
      download.sources.push(source);
      source.end(download.bytes);
      return source as unknown as IncomingMessage;
    },
    async upload(ticket: string, _length: number, source: AsyncIterable<Buffer>) {
      const chunks: Buffer[] = [];
      for await (const chunk of source) chunks.push(Buffer.from(chunk));
      uploaded.push({ ticket, body: Buffer.concat(chunks).toString("utf8") });
      return { id: "attachment-1", originalName: "a.txt" } as never;
    },
  };
  const server = new WebServer({
    token: TOKEN,
    services: { hub, groups },
    fileRoots: [await realpath(projectRoot)],
    webRoot,
    uploads,
    ...options,
  });
  const { port } = await server.listen(0);
  t.after(async () => {
    await server.close();
    await runtime.shutdown();
    await rm(webRoot, { recursive: true, force: true });
  });
  return { base: `http://127.0.0.1:${port}`, port, hub, claude, uploaded, projectRoot, webRoot, store, groups, settings, uploads, download };
}

async function login(base: string, token = TOKEN): Promise<Response> {
  return fetch(`${base}/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token }),
  });
}

function cookieFrom(response: Response): string {
  const header = response.headers.get("set-cookie") ?? "";
  const cookie = header.split(";")[0] ?? "";
  assert.ok(cookie.startsWith(`${COOKIE_NAME}=`));
  return cookie;
}

test("healthz reports readiness without login", async (t) => {
  const { base } = await startServer(t);
  const response = await fetch(`${base}/healthz`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "ok" });
});

test("static pages default to no embedding and accept only configured frame ancestors", async (t) => {
  for (const frameAncestors of [undefined, [], ["https://SHELL.example.com:443", "https://shell.example.com", "http://localhost:8080"]]) {
    const f = await startServer(t, frameAncestors ? { frameAncestors } : {});
    const expected = frameAncestors?.length
      ? "frame-ancestors https://shell.example.com http://localhost:8080"
      : "frame-ancestors 'none'";
    for (const method of ["GET", "HEAD"]) {
      for (const resource of ["/", "/view", "/app.js"]) {
        const response = await fetch(`${f.base}${resource}`, { method });
        assert.equal(response.status, 200);
        const directives = response.headers.get("content-security-policy")!.split("; ");
        assert.ok(directives.includes(expected));
        assert.ok(directives.includes("script-src 'self'"));
        assert.ok(directives.includes("object-src 'none'"));
      }
    }
    const note = path.join(f.projectRoot, "demo", "note.md");
    await writeFile(note, "# Note");
    const cookie = cookieFrom(await login(f.base));
    const raw = await fetch(`${f.base}/raw?${new URLSearchParams({ path: note })}`, { headers: { cookie } });
    assert.equal(raw.status, 200);
    assert.equal(raw.headers.get("content-security-policy"), "sandbox; default-src 'none'; style-src 'unsafe-inline'");
    if (frameAncestors?.length) {
      const response = await fetch(`${f.base}/auth/login`, {
        method: "POST", headers: { origin: "https://shell.example.com", "content-type": "application/json" },
        body: JSON.stringify({ token: TOKEN }),
      });
      assert.equal(response.status, 403);
      const socket = new WebSocket(`ws://127.0.0.1:${f.port}/ws`, {
        headers: { cookie, origin: "https://shell.example.com" },
      });
      await assert.rejects(once(socket, "open"), /403/u);
    }
  }
});

test("WebServer validates frame ancestors before creating listeners", async (t) => {
  const f = await startServer(t);
  for (const origin of ["*", "https://*.example.com", "https://%2a.example.com", "https://shell.example.com/path", "https://shell.example.com;", "https://shell.example.com\r\nX-Test: injected"]) {
    assert.throws(() => new WebServer({
      token: TOKEN, services: { hub: f.hub, groups: f.groups }, frameAncestors: [origin],
    }), /FRAME_ANCESTORS/u);
  }
});

test("login issues a cookie that authenticates the session endpoint", async (t) => {
  const { base } = await startServer(t);

  assert.equal((await fetch(`${base}/auth/session`)).status, 401);
  assert.equal((await login(base, "wrong")).status, 401);
  assert.equal((await fetch(`${base}/auth/login`)).status, 405);
  const notJson = await fetch(`${base}/auth/login`, { method: "POST", body: "{}" });
  assert.equal(notJson.status, 415);

  const response = await login(base);
  assert.equal(response.status, 200);
  const cookie = cookieFrom(response);
  const session = await fetch(`${base}/auth/session`, { headers: { cookie } });
  assert.equal(session.status, 200);
  assert.deepEqual(await session.json(), { authenticated: true });
});

test("login and session reject a foreign origin", async (t) => {
  const { base } = await startServer(t);
  const response = await fetch(`${base}/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://elsewhere.example" },
    body: JSON.stringify({ token: TOKEN }),
  });
  assert.equal(response.status, 403);
});

test("serves only allow-listed static files and rewrites assets to versioned paths", async (t) => {
  const { base } = await startServer(t);
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy") ?? "", /script-src 'self'/u);
  const html = await page.text();
  const match = /src="(\/assets\/[a-f0-9]{64}\/app\.js)"/u.exec(html);
  assert.ok(match, html);
  assert.match(html, /<meta name="lanting-assets"/u);

  const asset = await fetch(`${base}${match[1]}`);
  assert.equal(asset.status, 200);
  assert.equal(await asset.text(), "console.log('app');\n");
  assert.match(asset.headers.get("cache-control") ?? "", /immutable/u);

  const fontPath = /content="[^"]*(\/assets\/[a-f0-9]{64}\/marck-script\.ttf)/u.exec(html)?.[1];
  assert.ok(fontPath, html);
  const font = await fetch(`${base}${fontPath}`);
  assert.equal(font.headers.get("content-type"), "font/ttf");
  assert.equal(await font.text(), "font");
  assert.match(font.headers.get("cache-control") ?? "", /immutable/u);

  const icon = await fetch(`${base}/icon.svg`);
  assert.equal(icon.status, 200);
  assert.equal(icon.headers.get("content-type"), "image/svg+xml");

  const deliveryModulePath = /content="[^"]*(\/assets\/[a-f0-9]{64}\/delivery-card\.js)/u.exec(html)?.[1];
  assert.ok(deliveryModulePath, "the offline asset list includes the delivery card module");
  const deliveryModule = await fetch(`${base}${deliveryModulePath}`);
  assert.equal(deliveryModule.status, 200);
  assert.match(deliveryModule.headers.get("content-type") ?? "", /text\/javascript/u);
  assert.equal((await fetch(`${base}/delivery-card.js`)).status, 200);

  assert.equal((await fetch(`${base}/package.json`)).status, 404);
  assert.equal((await fetch(`${base}/`, { method: "POST" })).status, 405);
});

test("serves the PWA shell assets with their own content types", async (t) => {
  const { base } = await startServer(t);

  const manifest = await fetch(`${base}/manifest.webmanifest`);
  assert.equal(manifest.status, 200);
  assert.match(manifest.headers.get("content-type") ?? "", /application\/manifest\+json/u);

  const worker = await fetch(`${base}/sw.js`);
  assert.equal(worker.status, 200);
  assert.match(worker.headers.get("content-type") ?? "", /text\/javascript/u);
  assert.match(worker.headers.get("cache-control") ?? "", /no-cache/u);

  for (const name of ["icon-192.png", "icon-512.png", "icon-512-maskable.png"]) {
    const icon = await fetch(`${base}/${name}`);
    assert.equal(icon.status, 200);
    assert.equal(icon.headers.get("content-type"), "image/png");
  }
});

test("raw serves only caged Markdown and images with authentication and sandbox headers", async (t) => {
  const { base, projectRoot, webRoot } = await startServer(t);
  const project = path.join(projectRoot, "demo");
  const note = path.join(project, "note.md");
  const image = path.join(project, "image.svg");
  const source = path.join(project, "source.ts");
  const secret = path.join(webRoot, "secret.md");
  await Promise.all([
    writeFile(note, "# hello"),
    writeFile(image, '<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
    writeFile(source, "code"),
    writeFile(secret, "outside"),
  ]);
  await symlink(secret, path.join(project, "escape.md"));
  const cookie = cookieFrom(await login(base));

  const markdown = await fetch(`${base}/raw?${new URLSearchParams({ path: note })}`, {
    headers: { cookie },
  });
  assert.equal(markdown.status, 200);
  assert.equal(markdown.headers.get("content-type"), "text/markdown; charset=utf-8");
  assert.equal(await markdown.text(), "# hello");
  assert.equal(markdown.headers.get("cache-control"), "no-store");
  assert.equal(markdown.headers.get("x-content-type-options"), "nosniff");
  assert.match(markdown.headers.get("content-security-policy") ?? "", /sandbox/u);

  const svg = await fetch(`${base}/raw?${new URLSearchParams({ path: image })}`, {
    method: "HEAD",
    headers: { cookie },
  });
  assert.equal(svg.status, 200);
  assert.equal(svg.headers.get("content-type"), "image/svg+xml");
  assert.match(svg.headers.get("content-security-policy") ?? "", /default-src 'none'/u);

  for (const denied of ["note.md", secret, path.join(project, "escape.md"), source]) {
    const response = await fetch(`${base}/raw?${new URLSearchParams({ path: denied })}`, {
      headers: { cookie },
    });
    assert.equal(response.status, 404, denied);
  }
  assert.equal((await fetch(`${base}/raw?${new URLSearchParams({ path: note })}`)).status, 401);
  assert.equal((await fetch(`${base}/raw?${new URLSearchParams({ path: note })}`, {
    headers: { cookie, origin: "https://attacker.example" },
  })).status, 403);
  assert.equal((await fetch(`${base}/raw?${new URLSearchParams({ path: note })}`, {
    method: "POST",
    headers: { cookie },
  })).status, 405);

  const view = await (await fetch(`${base}/view?path=anything`)).text();
  assert.match(view, /\/assets\/[a-f0-9]{64}\/viewer\.js/u);
  assert.match(view, /\/assets\/[a-f0-9]{64}\/viewer\.css/u);
  assert.match(view, /\/assets\/[a-f0-9]{64}\/theme\.js/u);
  for (const asset of [
    "/viewer.js",
    "/viewer.css",
    "/theme.js",
    "/agents.js",
    "/composer-attachments.js",
    "/confirm-dialog.js",
    "/notice.js",
    "/selection-bar.js",
  ]) {
    assert.equal((await fetch(`${base}${asset}`)).status, 200, asset);
  }
});

test("websocket requires login and answers connection.ready", async (t) => {
  const { base, port, hub } = await startServer(t);

  const anonymous = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  anonymous.on("error", () => {});
  const [upgrade, rejected] = await once(anonymous, "unexpected-response");
  assert.equal(rejected.statusCode, 401);
  upgrade.destroy();

  const cookie = cookieFrom(await login(base));
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie } });
  t.after(() => socket.terminate());
  await once(socket, "open");
  assert.equal(hub.size, 1);

  const messages: unknown[] = [];
  socket.on("message", (data) => messages.push(JSON.parse(String(data))));
  const next = async (): Promise<unknown> => {
    while (messages.length === 0) await once(socket, "message");
    return messages.shift();
  };

  // Global events before connection.ready are buffered and sent after the response.
  hub.handle({ target: "global", payload: { type: "hello" } });
  socket.send(JSON.stringify({ type: "connection.ready", requestId: "r1" }));
  assert.deepEqual(await next(), { type: "response", requestId: "r1", ok: true, data: {} });
  assert.deepEqual(await next(), { type: "event", event: { type: "hello" } });

  socket.send("not json");
  assert.deepEqual(await next(), {
    type: "error",
    requestId: null,
    error: { code: "invalid_json", message: "The message is not valid JSON." },
  });
});

test("a browser can create a group, run a round, and answer an approval over the websocket", async (t) => {
  const { base, port, claude, projectRoot } = await startServer(t);
  await mkdir(path.join(projectRoot, "demo/nested"));
  await symlink(path.join(projectRoot, "demo"), path.join(projectRoot, "linked"));
  await symlink(path.join(projectRoot, "demo/nested"), path.join(projectRoot, "deep"));
  claude.script = () => [
    { type: "text", delta: "thinking" },
    { type: "ask", toolName: "Bash" },
    { type: "end", outcome: "completed", text: "final answer" },
  ];
  const cookie = cookieFrom(await login(base));
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie } });
  t.after(() => socket.terminate());
  await once(socket, "open");

  const inbox: { type: string; requestId?: string; event?: { type: string; [key: string]: unknown }; [key: string]: unknown }[] = [];
  socket.on("message", (data) => inbox.push(JSON.parse(String(data))));
  const waitFor = async <T>(pick: () => T | undefined): Promise<T> => {
    for (;;) {
      const found = pick();
      if (found !== undefined) return found;
      await once(socket, "message");
    }
  };
  let nextId = 0;
  const call = async (type: string, fields: Record<string, unknown> = {}) => {
    const requestId = `r${++nextId}`;
    socket.send(JSON.stringify({ ...fields, type, requestId }));
    const response = await waitFor(() => inbox.find((message) => message.requestId === requestId));
    assert.equal(response.ok, true, JSON.stringify(response));
    return response.data as Record<string, unknown>;
  };
  const callError = async (type: string, fields: Record<string, unknown> = {}) => {
    const requestId = `r${++nextId}`;
    socket.send(JSON.stringify({ ...fields, type, requestId }));
    const response = await waitFor(() => inbox.find((message) => message.requestId === requestId));
    assert.equal(response.ok, false, JSON.stringify(response));
    return response.error as { code: string; message: string; details?: Record<string, string> };
  };
  const event = (type: string) => waitFor(() => inbox.find((message) => message.event?.type === type)?.event);

  await call("connection.ready");
  const state = await call("app.state") as {
    directories: string[];
    exportDirectories: string[];
    settings: {
      username: string;
      agents: {
        id: string;
        name: string;
        kind: string | null;
        color: string | null;
        defaults: { model: string | null; effort: string | null; permission: string | null };
        complete: boolean;
      }[];
      initialized: boolean;
      createMembers: string[] | null;
    };
    agentKinds: { kind: string; displayName: string; configured: boolean; features: string[] }[];
    palette: unknown;
  };
  assert.deepEqual(state.directories, ["deep", "demo", "linked"]);
  assert.deepEqual(state.exportDirectories, ["demo", "demo/nested"]);
  assert.deepEqual(state.agentKinds, [
    {
      kind: "claude",
      displayName: "Claude Code",
      configured: true,
      features: ["compact", "deleteSession", "models", "modes", "permissions", "usage"],
    },
    { kind: "codex", displayName: "Codex CLI", configured: false, features: [] },
    { kind: "grok", displayName: "Grok Build", configured: false, features: [] },
    { kind: "pi", displayName: "Pi", configured: false, features: [] },
    { kind: "cursor", displayName: "Cursor", configured: false, features: [] },
    { kind: "antigravity", displayName: "Antigravity", configured: false, features: [] },
    { kind: "kimi", displayName: "Kimi Code", configured: false, features: [] },
    { kind: "kiro", displayName: "Kiro CLI", configured: false, features: [] },
    { kind: "opencode", displayName: "OpenCode", configured: false, features: [] },
  ]);
  assert.deepEqual(state.palette, PALETTE);
  assert.equal(state.settings.agents.length, 1);
  assert.deepEqual(
    { ...state.settings.agents[0], id: "<uuid>" },
    {
      id: "<uuid>",
      name: "claude",
      kind: "claude",
      color: "orange",
      defaults: { model: null, effort: null, permission: null },
      complete: true,
    },
  );
  const claudeId = state.settings.agents[0]!.id;

  const added = await call("settings.agent.add", {
    name: "claude",
    kind: "claude",
    color: "mint",
  }) as {
    agentId: string;
    settings: { agents: {
      id: string;
      name: string;
      kind: string | null;
      color: string | null;
      defaults: { model: string | null; effort: string | null; permission: string | null };
      complete: boolean;
    }[] };
  };
  assert.deepEqual(
    added.settings.agents.find((agent) => agent.id === added.agentId),
    { id: added.agentId, name: "", kind: null, color: null, defaults: { model: null, effort: null, permission: null }, complete: false },
  );
  const updateConflict = await callError("settings.agent.update", {
    agentId: added.agentId,
    name: "claude",
  });
  assert.deepEqual(updateConflict.details, { field: "name", agentId: added.agentId });

  const { group } = await call("group.create", { directory: "demo", members: [claudeId], title: "" }) as {
    group: { id: string; title: string; directory: string; features: Record<string, string[]>; unavailable: string[] };
  };
  assert.equal(group.title, "");
  assert.equal(group.directory, "demo");
  assert.deepEqual(group.features.claude, ["compact", "deleteSession", "models", "modes", "permissions", "usage"]);
  assert.deepEqual(group.unavailable, []);
  await event("group.created");

  const pinned = await call("group.pin", { groupId: group.id, pinned: true }) as {
    group: { pinned: boolean };
  };
  assert.equal(pinned.group.pinned, true);

  const directoryExport = await call("settings.export.directory", { directory: "demo", policy: "allow" }) as {
    settings: { exportPolicy: ExportPolicy };
  };
  assert.deepEqual(directoryExport.settings.exportPolicy, { default: "deny", directories: { demo: "allow" } });
  const defaultExport = await call("settings.export.default", { decision: "allow" }) as {
    settings: { exportPolicy: ExportPolicy };
  };
  assert.deepEqual(defaultExport.settings.exportPolicy, { default: "allow", directories: { demo: "allow" } });
  const groupExport = await call("group.export", { groupId: group.id, policy: "deny" }) as {
    group: { exportPolicy: ExportOverride };
  };
  assert.equal(groupExport.group.exportPolicy, "deny");
  assert.equal((await callError("settings.export.directory", { directory: "missing", policy: "allow" })).code, "invalid_directory");

  const usage = await call("group.usage", { groupId: group.id, agent: "claude" }) as {
    group: { usageAgent: string | null };
  };
  assert.equal(usage.group.usageAgent, "claude");
  assert.deepEqual(await call("group.usage.refresh", { groupId: group.id }), {});
  const closed = await call("group.usage", { groupId: group.id, agent: null }) as {
    group: { usageAgent: string | null };
  };
  assert.equal(closed.group.usageAgent, null);
  assert.equal((await event("group.updated") as unknown as { group: { pinned: boolean } }).group.pinned, true);

  const snapshot = await call("group.subscribe", { groupId: group.id });
  assert.deepEqual(snapshot.transcript, []);
  assert.deepEqual((snapshot.group as { callOrder: string[] }).callOrder, ["claude"]);
  const cleared = await call("group.callOrder", { groupId: group.id, order: [] }) as { group: { callOrder: string[] } };
  assert.deepEqual(cleared.group.callOrder, []);
  await event("group.updated");
  socket.send(JSON.stringify({ type: "group.callOrder", requestId: "bad", groupId: group.id, order: ["grok"] }));
  const rejected = await waitFor(() => inbox.find((message) => message.requestId === "bad"));
  assert.equal(rejected.ok, false);
  await call("round.start", { groupId: group.id, text: "hello", order: ["claude"] });

  const requested = await event("approval.requested") as unknown as { approval: { approvalId: string; agent: string } };
  assert.equal(requested.approval.agent, "claude");
  const midRound = await call("group.subscribe", { groupId: group.id }) as {
    round: { speaking: string; text: string };
    approvals: unknown[];
  };
  assert.equal(midRound.round.speaking, "claude");
  assert.equal(midRound.round.text, "thinking");
  assert.equal(midRound.approvals.length, 1);
  await call("approval.respond", { approvalId: requested.approval.approvalId, decision: "allow" });

  const ended = await event("round.ended");
  assert.equal(ended.outcome, "completed");
  const final = await call("group.subscribe", { groupId: group.id }) as {
    transcript: { text: string; status?: string }[];
    group: { busy: boolean };
  };
  assert.deepEqual(final.transcript.map((entry) => [entry.text, entry.status]), [
    ["hello", undefined],
    ["final answer", "completed"],
  ]);
  assert.equal(final.group.busy, false);
  const latestGroupUpdate = () => [...inbox].reverse()
    .find((message) => message.event?.type === "group.updated")?.event as unknown as {
      group: { archived: boolean; trashedAt: string | null };
    };

  assert.deepEqual(await call("groups.archive", { groupIds: [group.id] }), {
    done: [group.id],
    failed: [],
  });
  assert.equal(latestGroupUpdate().group.archived, true);
  assert.match((await callError("group.subscribe", { groupId: group.id })).message, /archived/u);

  assert.deepEqual(await call("groups.trash", { groupIds: [group.id] }), {
    done: [group.id],
    failed: [],
  });
  assert.ok(latestGroupUpdate().group.trashedAt);
  assert.deepEqual(await call("groups.restore", { groupIds: [group.id] }), {
    done: [group.id],
    failed: [],
  });
  assert.equal(latestGroupUpdate().group.archived, true);
  assert.equal(latestGroupUpdate().group.trashedAt, null);

  assert.deepEqual(await call("groups.unarchive", { groupIds: [group.id] }), {
    done: [group.id],
    failed: [],
  });
  assert.equal(latestGroupUpdate().group.archived, false);
  assert.equal((await call("group.subscribe", { groupId: group.id }) as { transcript: unknown[] }).transcript.length, 2);
});

test("uploads require login and are streamed to the upload service with their ticket", async (t) => {
  const { base, uploaded } = await startServer(t);
  const post = (headers: Record<string, string>) =>
    fetch(`${base}/attachments/upload`, { method: "POST", headers, body: "hello" });
  assert.equal((await post({ "x-upload-ticket": "t1" })).status, 401);

  const cookie = cookieFrom(await login(base));
  assert.equal((await post({ cookie })).status, 401);
  assert.equal((await fetch(`${base}/attachments/upload`, { headers: { cookie } })).status, 405);
  assert.equal((await post({ cookie, "x-upload-ticket": "t1", origin: "https://elsewhere.example" })).status, 403);

  const response = await post({ cookie, "x-upload-ticket": "t1" });
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), { attachment: { id: "attachment-1", originalName: "a.txt" } });
  assert.deepEqual(uploaded, [{ ticket: "t1", body: "hello" }]);
});

const DOWNLOAD_ID = "11111111-1111-4111-8111-111111111111";

async function deliveryFixture(t: test.TestContext, name = "中文.txt", expiresAtMs = Date.now() + 60_000, options: Partial<WebServerOptions> = {}) {
  const f = await startServer(t, options);
  const group = await f.groups.create({ directory: "demo", members: [f.settings.get().agents[0]!.id], title: "" });
  const binding = { caller: "lanting", projectId: "demo", sessionId: group.id } as const;
  await f.store.append(group.id, {
    from: { role: "agent", agent: "claude" }, text: "file", status: "completed",
    deliveries: [{ path: `/work/demo/${name}`, name, status: "available", attachmentId: DOWNLOAD_ID,
      size: f.download.bytes.length, expiresAtMs, binding }],
  });
  const cookie = cookieFrom(await login(f.base));
  return { ...f, cookie, groupId: group.id, binding, url: `${f.base}/deliveries/${DOWNLOAD_ID}` };
}

test("delivery downloads require authentication, allowed origin and a saved delivery ID", async (t) => {
  const f = await deliveryFixture(t);
  assert.equal((await fetch(f.url)).status, 401);
  assert.equal((await fetch(f.url, { headers: { cookie: f.cookie, origin: "https://elsewhere.example" } })).status, 403);
  for (const id of ["invalid", "22222222-2222-4222-8222-222222222222", `${DOWNLOAD_ID}/extra`]) {
    assert.equal((await fetch(`${f.base}/deliveries/${id}`, { headers: { cookie: f.cookie } })).status, 404);
  }
  const method = await fetch(f.url, { method: "POST", headers: { cookie: f.cookie } });
  assert.equal(method.status, 405);
  assert.equal(method.headers.get("allow"), "GET, HEAD");
  assert.equal(f.download.calls.length, 0);
});

test("expired delivery records return 410 without contacting the upload service", async (t) => {
  const f = await deliveryFixture(t, "old.txt", Date.now() - 1);
  for (const method of ["GET", "HEAD"]) {
    const response = await fetch(f.url, { method, headers: { cookie: f.cookie } });
    assert.equal(response.status, 410);
    if (method === "HEAD") assert.equal(await response.text(), "");
  }
  assert.equal(f.download.calls.length, 0);
});

test("missing stored bytes become expired and upload service outages return 503", async (t) => {
  const f = await deliveryFixture(t);
  f.download.error = new SharedUploadError("attachment_unavailable", "internal storage details", 404);
  const missing = await fetch(f.url, { headers: { cookie: f.cookie } });
  assert.equal(missing.status, 410);
  assert.equal((await missing.text()).includes("internal storage details"), false);
  f.download.error = new SharedUploadError("upload_service_unavailable", "unavailable", 503);
  assert.equal((await fetch(f.url, { headers: { cookie: f.cookie } })).status, 503);
});

test("delivery downloads stream exact bytes with safe attachment headers and the stored binding", async (t) => {
  const f = await deliveryFixture(t);
  const response = await fetch(f.url, { headers: { cookie: f.cookie } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/octet-stream");
  assert.equal(response.headers.get("content-length"), "3");
  assert.equal(response.headers.get("content-disposition"), `attachment; filename="__.txt"; filename*=UTF-8''%E4%B8%AD%E6%96%87.txt`);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.match(response.headers.get("content-security-policy") ?? "", /sandbox; default-src 'none'/);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), f.download.bytes);
  assert.deepEqual(f.download.calls, [{ binding: f.binding, id: DOWNLOAD_ID }]);
});

test("allowing a frame ancestor preserves delivery download sandbox headers", async (t) => {
  const f = await deliveryFixture(t, "note.txt", Date.now() + 60_000, { frameAncestors: ["https://shell.example.com:9443"] });
  for (const method of ["GET", "HEAD"]) {
    const response = await fetch(f.url, { method, headers: { cookie: f.cookie } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-security-policy"), "sandbox; default-src 'none'; style-src 'unsafe-inline'");
  }
});

test("download filenames cannot inject headers and RFC 5987 characters are encoded", async (t) => {
  const name = 'bad"\\\r\nX-Injected: yes\x00\x7f\'()*.txt';
  const f = await deliveryFixture(t, name);
  const response = await fetch(f.url, { headers: { cookie: f.cookie } });
  assert.equal(response.status, 200);
  const disposition = response.headers.get("content-disposition")!;
  assert.ok(disposition.startsWith(`attachment; filename="bad____X-Injected: yes__'()*.txt";`));
  assert.ok(disposition.endsWith("%27%28%29%2A.txt"));
  assert.ok(disposition.includes("%0D%0A"));
  assert.equal(response.headers.get("x-injected"), null);
  await response.arrayBuffer();
});

test("HEAD validates availability and closes the upstream without returning file bytes", async (t) => {
  const f = await deliveryFixture(t);
  const response = await fetch(f.url, { method: "HEAD", headers: { cookie: f.cookie } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-length"), "3");
  assert.equal(await response.text(), "");
  assert.equal(f.download.calls.length, 1);
  assert.equal(f.download.sources[0]!.destroyed, true);
});

test("downloads remain available in trash but disappear during permanent deletion", async (t) => {
  const f = await deliveryFixture(t);
  await f.store.update(f.groupId, (group) => { group.trashedAt = new Date().toISOString(); });
  const trashed = await fetch(f.url, { headers: { cookie: f.cookie } });
  assert.equal(trashed.status, 200);
  await trashed.arrayBuffer();
  await f.store.update(f.groupId, (group) => { group.deletingAt = new Date().toISOString(); });
  assert.equal((await fetch(f.url, { headers: { cookie: f.cookie } })).status, 404);
  assert.equal(f.download.calls.length, 1);
});

test("invalid upstream file lengths return 502 and close the upstream", async (t) => {
  const f = await deliveryFixture(t);
  f.download.length = "4";
  assert.equal((await fetch(f.url, { headers: { cookie: f.cookie } })).status, 502);
  assert.equal(f.download.sources[0]!.destroyed, true);
});

test("browser disconnect cancels an outstanding request to the upload service", async (t) => {
  const f = await deliveryFixture(t);
  let ready!: () => void;
  let aborted!: () => void;
  const started = new Promise<void>((resolve) => { ready = resolve; });
  const cancelled = new Promise<void>((resolve) => { aborted = resolve; });
  f.uploads.getContent = async (_binding, _id, signal) => {
    ready();
    return new Promise((_resolve, reject) => {
      signal!.addEventListener("abort", () => { aborted(); reject(signal!.reason); }, { once: true });
    });
  };
  const request = httpRequest(f.url, { headers: { cookie: f.cookie } });
  request.on("error", () => {});
  request.end();
  await started;
  request.destroy();
  await cancelled;
});

test("browser disconnect during a download destroys the upstream stream", async (t) => {
  const f = await deliveryFixture(t);
  const source = Object.assign(new PassThrough(), { headers: { "content-length": "3" } });
  const closed = new Promise<void>((resolve) => source.once("close", resolve));
  f.uploads.getContent = async () => source as unknown as IncomingMessage;
  const received = new Promise<void>((resolve) => {
    const request = httpRequest(f.url, { headers: { cookie: f.cookie } }, (response) => {
      response.once("data", () => { request.destroy(); resolve(); });
      response.on("error", () => {});
    });
    request.on("error", () => {});
    request.end();
  });
  source.write(Buffer.from([42]));
  await received;
  await closed;
  assert.equal(source.destroyed, true);
});

test("upstream failure during a download aborts the browser response", async (t) => {
  const f = await deliveryFixture(t);
  const source = Object.assign(new PassThrough(), { headers: { "content-length": "3" } });
  f.uploads.getContent = async () => source as unknown as IncomingMessage;
  const aborted = new Promise<void>((resolve, reject) => {
    const request = httpRequest(f.url, { headers: { cookie: f.cookie } }, (response) => {
      response.once("data", () => source.destroy(new Error("upstream failed")));
      response.once("aborted", resolve);
      response.once("end", () => reject(new Error("Truncated download must not finish successfully")));
      response.on("error", () => {});
    });
    request.on("error", reject);
    request.end();
  });
  source.write(Buffer.from([42]));
  await aborted;
  assert.equal(source.destroyed, true);
});

test("an unknown upload service endpoint is unavailable rather than an expired delivery", async (t) => {
  const f = await deliveryFixture(t);
  f.download.error = new SharedUploadError("not_found", "The upload endpoint does not exist.", 404);
  for (const method of ["HEAD", "GET"]) {
    const response = await fetch(f.url, { method, headers: { cookie: f.cookie } });
    assert.equal(response.status, 503);
    if (method === "GET") {
      assert.deepEqual(await response.json(), { error: { message: "The shared upload service is unavailable." } });
    }
  }
});


for (const wsCompression of [true, false]) {
  test(`WebSocket compression ${wsCompression} negotiates and round trips large messages`, async (t) => {
    const { base, port, hub } = await startServer(t, { wsCompression });
    const cookie = cookieFrom(await login(base));
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie } });
    t.after(() => socket.terminate());
    await once(socket, "open");
    assert.equal(socket.extensions.includes("permessage-deflate"), wsCompression);
    const response = once(socket, "message");
    socket.send(JSON.stringify({ type: "connection.ping", requestId: "ping" }));
    assert.equal(JSON.parse(String((await response)[0])).ok, true);
    // Releasing global events also checks compressed server-to-browser delivery.
    const payload = { type: "large", text: "abc".repeat(10_000) };
    hub.handle({ target: "global", payload });
    const large = new Promise<string>((resolve) => socket.on("message", (data) => {
      const message = JSON.parse(String(data));
      if (message.type === "event") resolve(message.event.text);
    }));
    socket.send(JSON.stringify({ type: "connection.ready", requestId: "ready", padding: "x".repeat(5000) }));
    assert.equal(await large, payload.text);
  });
}

for (const reset of ["none", "invalid", "valid", "pong"] as const) {
  test(`heartbeat tolerates three probes and resets only for valid traffic: ${reset}`, { timeout: 5000 }, async (t) => {
    const { base, port } = await startServer(t, { heartbeatIntervalMs: 60, heartbeatMaxMissed: 3 });
    const cookie = cookieFrom(await login(base));
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie }, autoPong: false });
    t.after(() => socket.terminate());
    let probes = 0;
    socket.on("ping", () => {
      probes++;
      if (reset === "invalid") socket.send('{"type":"unknown","requestId":"bad"}');
      if (probes === 3 && reset === "valid") socket.send('{"type":"connection.ping","requestId":"ok"}');
      if (probes === 3 && reset === "pong") socket.pong();
    });
    await once(socket, "open");
    await once(socket, "close");
    assert.equal(probes, reset === "valid" || reset === "pong" ? 6 : 3);
  });
}

test("connection.ping bypasses a pending app.state request", { timeout: 5000 }, async (t) => {
  const { base, port, groups } = await startServer(t);
  let release!: () => void;
  groups.directories = () => new Promise<string[]>((resolve) => { release = () => resolve([]); });
  const cookie = cookieFrom(await login(base));
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie } });
  t.after(() => { release?.(); socket.terminate(); });
  await once(socket, "open");
  const reply = once(socket, "message");
  socket.send(JSON.stringify({ type: "app.state", requestId: "slow" }));
  socket.send(JSON.stringify({ type: "connection.ping", requestId: "fast" }));
  assert.deepEqual(JSON.parse(String((await reply)[0])), { type: "response", requestId: "fast", ok: true, data: {} });
  const state = once(socket, "message");
  release();
  assert.equal(JSON.parse(String((await state)[0])).requestId, "slow");
});

test("group.subscribe returns a recent page and group.history returns the preceding page", async (t) => {
  const { base, port, groups, store, settings } = await startServer(t);
  const group = await groups.create({ directory: "demo", members: [settings.get().agents[0]!.id], title: "" });
  for (let i = 0; i < 45; i++) await store.append(group.id, { from: { role: "host" }, text: String(i) });
  const cookie = cookieFrom(await login(base));
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie } });
  t.after(() => socket.terminate());
  await once(socket, "open");
  const response = once(socket, "message");
  socket.send(JSON.stringify({ type: "group.subscribe", requestId: "sub", groupId: group.id }));
  const latest = JSON.parse(String((await response)[0])).data;
  assert.equal(latest.transcript.length, 40);
  assert.equal(latest.oldestSeq, 6);
  const older = once(socket, "message");
  socket.send(JSON.stringify({ type: "group.history", requestId: "old", groupId: group.id, beforeSeq: 6 }));
  const page = JSON.parse(String((await older)[0])).data;
  assert.deepEqual(page.entries.map((item: { seq: number }) => item.seq), [1, 2, 3, 4, 5]);
  assert.equal(page.hasMore, false);
});

test("websocket forwards optional session mode in catalogs, group settings and defaults", async (t) => {
  const { base, port, settings, store } = await startServer(t);
  const claudeId = settings.get().agents[0]!.id;
  const cookie = cookieFrom(await login(base));
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie } });
  t.after(() => socket.terminate());
  await once(socket, "open");
  const inbox: { type: string; requestId?: string; ok?: boolean; data?: Record<string, unknown> }[] = [];
  socket.on("message", (data) => inbox.push(JSON.parse(String(data))));
  let seq = 0;
  const call = async (type: string, fields: Record<string, unknown>) => {
    const requestId = `m${++seq}`;
    socket.send(JSON.stringify({ ...fields, type, requestId }));
    for (;;) {
      const found = inbox.find((message) => message.requestId === requestId);
      if (found) {
        assert.equal(found.ok, true, JSON.stringify(found));
        return found.data!;
      }
      await once(socket, "message");
    }
  };

  const defaultsCatalog = await call("settings.catalog", { agentId: claudeId }) as { modes: { id: string }[] };
  assert.deepEqual(defaultsCatalog.modes.map((item) => item.id), ["default", "plan"]);

  await call("settings.defaults", { agentId: claudeId, model: null, effort: null, permission: "ask", mode: "plan" });
  assert.deepEqual(settings.get().agents[0]!.defaults, { model: null, effort: null, permission: "ask", mode: "plan" });

  const { group } = await call("group.create", { directory: "demo", members: [claudeId], title: "modes" }) as {
    group: { id: string; settings: Record<string, { mode?: string | null }> };
  };
  assert.equal(group.settings.claude?.mode, "plan");

  const groupCatalog = await call("agent.catalog", { groupId: group.id, agent: "claude" }) as { modes: { id: string }[] };
  assert.deepEqual(groupCatalog.modes.map((item) => item.id), ["default", "plan"]);

  // Legacy-style request omitting mode clears it without adding a mode property.
  await call("agent.settings", { groupId: group.id, agent: "claude", model: null, effort: null, permission: "ask" });
  assert.deepEqual(store.get(group.id)?.agents.claude?.settings, { model: null, effort: null, permission: "ask" });
  assert.equal("mode" in store.get(group.id)!.agents.claude!.settings, false);

  await call("agent.settings", { groupId: group.id, agent: "claude", model: null, effort: null, permission: "ask", mode: "plan" });
  assert.deepEqual(store.get(group.id)?.agents.claude?.settings, { model: null, effort: null, permission: "ask", mode: "plan" });
});
