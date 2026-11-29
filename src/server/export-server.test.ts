import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest, type IncomingMessage, type IncomingHttpHeaders } from "node:http";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { SharedUploadError, type AttachmentBinding } from "../attachments/types.ts";
import { defaultExportPolicy, type ExportPolicy } from "../group/export-policy.ts";
import { GroupStore, type NewGroup } from "../state/group-store.ts";
import { ExportServer, resolveExportSocketPath, type ExportGroup, type ExportMessage, type ExportServerOptions } from "./export-server.ts";

const ATTACHMENT_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ATTACHMENT_ID = "22222222-2222-4222-8222-222222222222";
const MISSING_GROUP_ID = "00000000-0000-4000-8000-000000000000";
const ATTACHMENT = { id: ATTACHMENT_ID, originalName: "plan.pdf", mimeType: "application/pdf", kind: "file" as const,
  size: 3, path: "/private/storage/plan.pdf" };
const NEW_GROUP: NewGroup = {
  title: "Demo", cwd: "/private/projects/demo", username: "host",
  members: [{ tag: "claude", kind: "claude", color: "orange", settings: { model: null, effort: null, permission: null } }],
};

async function scratch(t: test.TestContext): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "lanting-export-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

type Reply = { status: number; headers: IncomingHttpHeaders; body: Buffer };

function request(socketPath: string, route = "/healthz", method = "GET"): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const client = httpRequest({ socketPath, path: route, method, agent: false }, (response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of response) chunks.push(Buffer.from(chunk));
        resolve({ status: response.statusCode!, headers: response.headers, body: Buffer.concat(chunks) });
      })().catch(reject);
    });
    client.on("error", reject);
    client.setTimeout(3_000, () => client.destroy(new Error("Export request timed out.")));
    client.end();
  });
}

function json<T>(reply: Reply): T {
  return JSON.parse(reply.body.toString("utf8")) as T;
}

async function setup(t: test.TestContext, withUploads = true) {
  const directory = await scratch(t);
  const socketPath = path.join(directory, "local", "export.sock");
  const store = await GroupStore.open(path.join(directory, "data"));
  const policy = defaultExportPolicy();
  policy.default = "allow";
  const download = { bytes: Buffer.from([0, 255, 42]), length: "3", error: null as Error | null,
    calls: [] as { binding: AttachmentBinding; id: string }[], sources: [] as PassThrough[] };
  const uploads: NonNullable<ExportServerOptions["uploads"]> = {
    async getContent(binding, id) {
      download.calls.push({ binding, id });
      if (download.error) throw download.error;
      const source = Object.assign(new PassThrough(), { headers: { "content-length": download.length } });
      download.sources.push(source);
      source.end(download.bytes);
      return source as unknown as IncomingMessage;
    },
  };
  const server = new ExportServer({ socketPath, store, getPolicy: () => policy, ...(withUploads ? { uploads } : {}) });
  t.after(() => server.close());
  await server.listen();
  const group = await store.create(NEW_GROUP);
  const messagesPath = `/v1/groups/${group.id}/messages`;
  const attachmentPath = `/v1/groups/${group.id}/attachments/${ATTACHMENT_ID}`;
  return { directory, socketPath, server, store, policy, group, download, uploads, messagesPath, attachmentPath,
    get: (route = "/healthz", method = "GET") => request(socketPath, route, method) };
}

test("export socket paths support explicit overrides, disabling, XDG and home expansion", () => {
  const home = "/example/home";
  assert.equal(resolveExportSocketPath({}, home), `${home}/.local/share/ai-remote/lanting-export.sock`);
  assert.equal(resolveExportSocketPath({ XDG_DATA_HOME: " /example/data " }, home), "/example/data/ai-remote/lanting-export.sock");
  assert.equal(resolveExportSocketPath({ XDG_DATA_HOME: "~/data" }, home), `${home}/data/ai-remote/lanting-export.sock`);
  assert.equal(resolveExportSocketPath({ XDG_DATA_HOME: "~" }, home), `${home}/ai-remote/lanting-export.sock`);
  assert.equal(resolveExportSocketPath({ LANTING_EXPORT_SOCKET: " ~/export.sock ", XDG_DATA_HOME: "/ignored" }, home), `${home}/export.sock`);
  assert.equal(resolveExportSocketPath({ LANTING_EXPORT_SOCKET: "~" }, home), home);
  assert.equal(resolveExportSocketPath({ LANTING_EXPORT_SOCKET: "relative.sock" }, home), path.resolve("relative.sock"));
  assert.equal(resolveExportSocketPath({ LANTING_EXPORT_SOCKET: " ", XDG_DATA_HOME: " " }, home), `${home}/.local/share/ai-remote/lanting-export.sock`);
  for (const value of ["off", "OFF", " Off "]) assert.equal(resolveExportSocketPath({ LANTING_EXPORT_SOCKET: value }, home), null);
  assert.equal(resolveExportSocketPath({}), path.join(homedir(), ".local/share/ai-remote/lanting-export.sock"));
});

test("export socket and its directory are private and close is idempotent", async (t) => {
  const f = await setup(t);
  assert.equal((await lstat(path.dirname(f.socketPath))).mode & 0o777, 0o700);
  assert.equal((await lstat(f.socketPath)).mode & 0o777, 0o600);
  assert.equal((await lstat(f.socketPath)).isSocket(), true);
  await assert.rejects(f.server.listen(), /already/u);
  await Promise.all([f.server.close(), f.server.close()]);
  await assert.rejects(lstat(f.socketPath), { code: "ENOENT" });
  await f.server.close();
  await f.server.listen();
  assert.equal((await f.get()).status, 200);
});

test("close during startup in an existing private directory leaves no socket", async (t) => {
  const directory = await scratch(t);
  await chmod(directory, 0o700);
  const socketPath = path.join(directory, "export.sock");
  const store = await GroupStore.open(path.join(directory, "data"));
  const server = new ExportServer({ socketPath, store, getPolicy: defaultExportPolicy });
  t.after(() => server.close());
  const starting = server.listen();
  const closing = server.close();
  await Promise.all([starting, closing]);
  assert.equal((await lstat(directory)).mode & 0o777, 0o700);
  await assert.rejects(lstat(socketPath), { code: "ENOENT" });
});

test("existing public directories are rejected without changing permissions or occupied paths", async (t) => {
  for (const mode of [0o755, 0o750]) {
    const directory = await scratch(t);
    const store = await GroupStore.open(path.join(directory, "data"));
    const socketPath = path.join(directory, "export.sock");
    if (mode === 0o755) {
      await writeFile(socketPath, "keep");
    } else {
      const child = spawn(process.execPath, ["-e", `
        require("node:net").createServer().listen(process.argv[1], () => process.exit(0));
      `, socketPath], { stdio: "ignore" });
      t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
      assert.deepEqual(await once(child, "exit"), [0, null]);
    }
    const before = await lstat(socketPath);
    await chmod(directory, mode);
    const server = new ExportServer({ socketPath, store, getPolicy: defaultExportPolicy });
    t.after(() => server.close());
    await assert.rejects(server.listen(), /must not grant group or other access/u);
    await server.close();
    assert.equal((await lstat(directory)).mode & 0o777, mode);
    const after = await lstat(socketPath);
    assert.equal(after.dev, before.dev);
    assert.equal(after.ino, before.ino);
    assert.equal(after.mode, before.mode);
    if (mode === 0o755) assert.equal(await readFile(socketPath, "utf8"), "keep");
    else assert.equal(after.isSocket(), true);
  }
});

test("new socket directories are private without changing existing ancestor permissions", async (t) => {
  const directory = await scratch(t);
  await chmod(directory, 0o755);
  const socketPath = path.join(directory, "new", "local", "export.sock");
  const store = await GroupStore.open(path.join(directory, "data"));
  const server = new ExportServer({ socketPath, store, getPolicy: defaultExportPolicy });
  t.after(() => server.close());
  await server.listen();
  assert.equal((await lstat(directory)).mode & 0o777, 0o755);
  assert.equal((await lstat(path.join(directory, "new"))).mode & 0o777, 0o700);
  assert.equal((await lstat(path.dirname(socketPath))).mode & 0o777, 0o700);
  assert.equal((await request(socketPath)).status, 200);
});

test("socket directories reject files and symbolic links without changing their targets", async (t) => {
  const directory = await scratch(t);
  const store = await GroupStore.open(path.join(directory, "data"));
  const target = path.join(directory, "target");
  await writeFile(target, "keep");
  await chmod(target, 0o640);
  const link = path.join(directory, "link");
  await symlink(path.join(directory, "data"), link);
  const targetInfo = await lstat(path.join(directory, "data"));
  for (const parent of [target, link]) {
    const server = new ExportServer({ socketPath: path.join(parent, "export.sock"), store, getPolicy: defaultExportPolicy });
    t.after(() => server.close());
    await assert.rejects(server.listen(), /must be a real directory/u);
    await server.close();
  }
  assert.equal(await readFile(target, "utf8"), "keep");
  assert.equal((await lstat(target)).mode & 0o777, 0o640);
  assert.equal((await lstat(link)).isSymbolicLink(), true);
  assert.equal((await lstat(path.join(directory, "data"))).mode, targetInfo.mode);
  await assert.rejects(lstat(path.join(directory, "data", "export.sock")), { code: "ENOENT" });
});

test("socket directories must belong to the effective user", { skip: !process.geteuid }, async (t) => {
  const directory = await scratch(t);
  const store = await GroupStore.open(path.join(directory, "data"));
  const socketPath = path.join(directory, "export.sock");
  const info = await lstat(directory);
  const server = new ExportServer({ socketPath, store, getPolicy: defaultExportPolicy });
  t.after(() => server.close());
  t.mock.method(process as NodeJS.Process & { geteuid: () => number }, "geteuid", () => info.uid + 1);
  await assert.rejects(server.listen(), /must be owned by the current user/u);
  assert.equal((await lstat(directory)).mode, info.mode);
  await assert.rejects(lstat(socketPath), { code: "ENOENT" });
});

test("an active export socket cannot be replaced or removed by a failed second server", async (t) => {
  const f = await setup(t);
  const second = new ExportServer({ socketPath: f.socketPath, store: f.store, getPolicy: () => f.policy });
  t.after(() => second.close());
  await assert.rejects(second.listen(), /already has a listener/u);
  await second.close();
  assert.equal((await f.get()).status, 200);
});

test("non-socket files and symlinks are preserved when startup fails", async (t) => {
  const directory = await scratch(t);
  const store = await GroupStore.open(path.join(directory, "data"));
  const target = path.join(directory, "keep.txt");
  await writeFile(target, "keep");
  const link = path.join(directory, "link.sock");
  await symlink(target, link);
  for (const socketPath of [target, link]) {
    const server = new ExportServer({ socketPath, store, getPolicy: defaultExportPolicy });
    await assert.rejects(server.listen(), /occupied by another file/u);
    await server.close();
  }
  assert.equal(await readFile(target, "utf8"), "keep");
  assert.equal((await lstat(link)).isSymbolicLink(), true);
});

test("startup replaces a stale socket left by an exited process", async (t) => {
  const directory = await scratch(t);
  const socketPath = path.join(directory, "export.sock");
  const child = spawn(process.execPath, ["-e", `
    require("node:net").createServer().listen(process.argv[1], () => process.exit(0));
  `, socketPath], { stdio: "ignore" });
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
  assert.deepEqual(await once(child, "exit"), [0, null]);
  assert.equal((await lstat(socketPath)).isSocket(), true);
  const store = await GroupStore.open(path.join(directory, "data"));
  const server = new ExportServer({ socketPath, store, getPolicy: defaultExportPolicy });
  t.after(() => server.close());
  await server.listen();
  assert.equal((await request(socketPath)).status, 200);
});

test("health, errors and method restrictions return uncached responses", async (t) => {
  const f = await setup(t);
  const health = await f.get();
  assert.equal(health.status, 200);
  assert.deepEqual(json(health), { status: "ok" });
  for (const route of ["/healthz", "/v1/groups", f.messagesPath, f.attachmentPath]) {
    const response = await f.get(route, "POST");
    assert.equal(response.status, 405);
    assert.equal(response.headers.allow, route === f.attachmentPath ? "GET, HEAD" : "GET");
  }
  for (const route of ["/unknown", "/v1/groups/nope/messages", `/v1/groups/${f.group.id}/attachments/nope`]) {
    const response = await f.get(route);
    assert.equal(response.status, 404);
    assert.equal(response.headers["cache-control"], "no-store");
    assert.equal(response.headers["x-content-type-options"], "nosniff");
    assert.equal(response.headers["content-type"], "application/json; charset=utf-8");
    assert.equal(Number(response.headers["content-length"]), response.body.length);
  }
  assert.equal((await f.get("/healthz", "HEAD")).status, 405);
});

test("group listing obeys all policy layers and includes archives while excluding trash and deletion", async (t) => {
  const f = await setup(t);
  await f.store.update(f.group.id, (group) => { group.updatedAt = 10; });
  const archived = await f.store.create({ ...NEW_GROUP, title: "Archived" });
  await f.store.update(archived.id, (group) => { group.archived = true; group.updatedAt = 10; });
  const other = await f.store.create({ ...NEW_GROUP, cwd: "/private/projects/other" });
  const denied = await f.store.create(NEW_GROUP);
  await f.store.update(denied.id, (group) => { group.exportPolicy = "deny"; });
  const trash = await f.store.create(NEW_GROUP);
  await f.store.update(trash.id, (group) => { group.trashedAt = new Date().toISOString(); group.exportPolicy = "allow"; });
  const deleting = await f.store.create(NEW_GROUP);
  await f.store.update(deleting.id, (group) => { group.deletingAt = new Date().toISOString(); group.exportPolicy = "allow"; });
  f.policy.directories.other = "deny";
  const response = await f.get("/v1/groups");
  const groups = json<{ groups: ExportGroup[] }>(response).groups;
  assert.deepEqual(groups.map((group) => group.id), [f.group.id, archived.id].sort((a, b) => b.localeCompare(a)));
  assert.equal(groups.find((group) => group.id === archived.id)?.archived, true);
  assert.deepEqual(groups.find((group) => group.id === f.group.id), {
    id: f.group.id, title: "Demo", directory: "demo", username: "host", members: ["claude"], archived: false,
    createdAt: f.group.createdAt, updatedAt: 10, lastMessageSeq: 0, lastMessageAt: null,
  });
  assert.equal(response.body.includes("/private/"), false);
  f.policy.default = "deny";
  assert.deepEqual(json(await f.get("/v1/groups")), { groups: [] });
  await f.store.update(other.id, (group) => { group.exportPolicy = "allow"; });
  assert.deepEqual(json<{ groups: ExportGroup[] }>(await f.get("/v1/groups")).groups.map((group) => group.id), [other.id]);
  f.policy.directories.demo = "allow";
  assert.equal(json<{ groups: ExportGroup[] }>(await f.get("/v1/groups")).groups.length, 3);
});

test("export routes use full real directory keys under a configured project root", async (t) => {
  const directory = await scratch(t);
  const projectRoot = path.join(directory, "projects");
  await mkdir(projectRoot);
  const root = await realpath(projectRoot);
  const store = await GroupStore.open(path.join(directory, "data"));
  const policy: ExportPolicy = { default: "allow", directories: { "beta/nested": "deny", "gamma/nested": "allow" } };
  const socketPath = path.join(directory, "local", "export.sock");
  const server = new ExportServer({ socketPath, projectRoot, store, getPolicy: () => policy });
  t.after(() => server.close());
  await server.listen();
  const denied = await store.create({ ...NEW_GROUP, cwd: path.join(root, "beta/nested") });
  const allowed = await store.create({ ...NEW_GROUP, cwd: path.join(root, "gamma/nested") });
  await store.append(denied.id, { from: { role: "host" }, text: "file", attachments: [ATTACHMENT] });
  const groups = json<{ groups: ExportGroup[] }>(await request(socketPath, "/v1/groups")).groups;
  assert.deepEqual(groups.map((group) => [group.id, group.directory]), [[allowed.id, "gamma/nested"]]);
  assert.equal((await request(socketPath, `/v1/groups/${denied.id}/messages`)).status, 403);
  assert.equal((await request(socketPath, `/v1/groups/${denied.id}/attachments/${ATTACHMENT_ID}`)).status, 403);
  const response = await request(socketPath, `/v1/groups/${allowed.id}/messages`);
  assert.equal(json<{ group: ExportGroup }>(response).group.directory, "gamma/nested");
  assert.equal(response.body.includes(root), false);
  policy.directories["beta/nested"] = "allow";
  assert.equal((await request(socketPath, `/v1/groups/${denied.id}/messages`)).status, 200);
});

test("message time and sequence ignore notices and metadata activity", async (t) => {
  const f = await setup(t);
  await f.store.append(f.group.id, { from: { role: "notice", agent: "claude" }, text: "notice" });
  let groups = json<{ groups: ExportGroup[] }>(await f.get("/v1/groups")).groups;
  assert.equal(groups[0]!.lastMessageSeq, 0);
  assert.equal(groups[0]!.lastMessageAt, null);
  const message = await f.store.append(f.group.id, { from: { role: "host" }, text: "hello" });
  await f.store.append(f.group.id, { from: { role: "notice", agent: "claude" }, text: "compacted" });
  await f.store.update(f.group.id, (group) => { group.title = "Renamed"; group.archived = true; group.updatedAt = 123; });
  groups = json<{ groups: ExportGroup[] }>(await f.get("/v1/groups")).groups;
  assert.equal(groups[0]!.lastMessageSeq, message.seq);
  assert.equal(groups[0]!.lastMessageAt, message.at);
  assert.equal(groups[0]!.updatedAt, 123);
});

test("incremental messages preserve sequence gaps and reply states while excluding internal fields", async (t) => {
  const f = await setup(t);
  await f.store.append(f.group.id, { from: { role: "host" }, text: "hello", attachments: [ATTACHMENT], recipients: ["claude"] });
  await f.store.append(f.group.id, { from: { role: "notice", agent: "claude" }, text: "compacted" });
  for (const status of ["completed", "interrupted", "failed"] as const) {
    await f.store.append(f.group.id, { from: { role: "agent", agent: "claude" }, text: status, status,
      error: "/private/error", activities: [{ kind: "tool", path: "/private/tool" }], deliveries: [] });
  }
  await f.store.append(f.group.id, { from: { role: "notice", agent: "claude" }, text: "notice" });
  const first = json<{ group: ExportGroup; messages: ExportMessage[]; hasMore: boolean }>(await f.get(`${f.messagesPath}?limit=2`));
  assert.equal(first.hasMore, true);
  assert.deepEqual(first.messages.map((entry) => entry.seq), [1, 3]);
  assert.equal(first.group.lastMessageSeq, 5);
  assert.deepEqual(first.messages[0]!.attachments, [{ id: ATTACHMENT_ID, originalName: "plan.pdf", mimeType: "application/pdf",
    kind: "file", size: 3, path: ATTACHMENT.path, contentPath: f.attachmentPath }]);
  const second = json<{ messages: ExportMessage[]; hasMore: boolean }>(await f.get(`${f.messagesPath}?afterSeq=3&limit=2`));
  assert.equal(second.hasMore, false);
  assert.deepEqual(second.messages.map((entry) => [entry.seq, entry.status]), [[4, "interrupted"], [5, "failed"]]);
  assert.deepEqual(Object.keys(second.messages[0]!).sort(), ["at", "from", "seq", "status", "text"]);
  const all = await f.get(f.messagesPath);
  assert.equal(all.body.includes("/private/projects/"), false);
  assert.equal(all.body.includes("/private/error"), false);
  assert.equal(all.body.includes("/private/tool"), false);
  assert.deepEqual(json<{ messages: ExportMessage[] }>(all).messages.map((entry) => entry.status), [undefined, "completed", "interrupted", "failed"]);
  assert.deepEqual(json<{ messages: ExportMessage[]; hasMore: boolean }>(await f.get(`${f.messagesPath}?afterSeq=6`)).messages, []);
  assert.equal(json<{ hasMore: boolean }>(await f.get(`${f.messagesPath}?afterSeq=999`)).hasMore, false);
});

test("pagination parameters reject duplicates, unsafe numbers and out-of-range values", async (t) => {
  const f = await setup(t);
  const invalid = ["afterSeq=-1", "afterSeq=1.5", "afterSeq=1e2", "afterSeq=+1", "afterSeq=", "afterSeq=NaN",
    "afterSeq=9007199254740992", "afterSeq=1&afterSeq=2", "limit=0", "limit=501", "limit=2.5", "limit=-1", "limit=",
    "limit=2&limit=2", "limit=9007199254740992"];
  for (const query of invalid) {
    const reply = await f.get(`${f.messagesPath}?${query}`);
    assert.equal(reply.status, 400, query);
    assert.equal(json<{ error: { code: string } }>(reply).error.code, "invalid_query");
  }
  for (const query of ["", "afterSeq=0&limit=1", "afterSeq=9007199254740991&limit=500"]) {
    assert.equal((await f.get(`${f.messagesPath}?${query}`)).status, 200, query);
  }
});

test("message and attachment access checks current policy and lifecycle", async (t) => {
  const f = await setup(t);
  await f.store.append(f.group.id, { from: { role: "host" }, text: "file", attachments: [ATTACHMENT] });
  const routes = [f.messagesPath, f.attachmentPath];
  f.policy.default = "deny";
  for (const route of routes) {
    const reply = await f.get(route);
    assert.equal(reply.status, 403);
    assert.equal(json<{ error: { code: string } }>(reply).error.code, "export_forbidden");
  }
  assert.equal(f.download.calls.length, 0);
  await f.store.update(f.group.id, (group) => { group.exportPolicy = "allow"; group.archived = true; });
  for (const route of routes) assert.equal((await f.get(route)).status, 200);
  await f.store.update(f.group.id, (group) => { group.trashedAt = "2026-01-01T00:00:00.000Z"; });
  for (const route of routes) assert.equal((await f.get(route)).status, 404);
  await f.store.update(f.group.id, (group) => { group.trashedAt = null; group.deletingAt = "2026-01-01T00:00:00.000Z"; });
  for (const route of routes) assert.equal((await f.get(route)).status, 404);
  await f.store.remove(f.group.id);
  for (const route of routes) assert.equal((await f.get(route)).status, 404);
  assert.equal((await f.get(`/v1/groups/${MISSING_GROUP_ID}/messages`)).status, 404);
});

test("attachments stream exact bytes with the group binding and HEAD returns headers only", async (t) => {
  const f = await setup(t);
  await f.store.append(f.group.id, { from: { role: "host" }, text: "file", attachments: [ATTACHMENT] });
  const response = await f.get(f.attachmentPath);
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, f.download.bytes);
  assert.equal(response.headers["content-type"], "application/octet-stream");
  assert.equal(response.headers["content-length"], "3");
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.headers["x-content-type-options"], "nosniff");
  assert.deepEqual(f.download.calls, [{ binding: { caller: "lanting", projectId: "demo", sessionId: f.group.id }, id: ATTACHMENT_ID }]);
  const head = await f.get(f.attachmentPath, "HEAD");
  assert.equal(head.status, 200);
  assert.equal(head.headers["content-length"], "3");
  assert.equal(head.body.length, 0);
  assert.equal(f.download.sources[1]!.destroyed, true);
});

test("attachment lookup prevents cross-group reads and ignores notice-only attachments", async (t) => {
  const f = await setup(t);
  const other = await f.store.create(NEW_GROUP);
  await f.store.append(other.id, { from: { role: "host" }, text: "file", attachments: [ATTACHMENT] });
  await f.store.append(f.group.id, { from: { role: "notice", agent: "claude" }, text: "notice", attachments: [ATTACHMENT] });
  for (const id of [ATTACHMENT_ID, OTHER_ATTACHMENT_ID]) {
    const reply = await f.get(`/v1/groups/${f.group.id}/attachments/${id}`);
    assert.equal(reply.status, 404);
    assert.equal(json<{ error: { code: string } }>(reply).error.code, "attachment_not_found");
  }
  assert.equal(f.download.calls.length, 0);
});

test("attachment errors distinguish expiry, unavailable services and upstream failures without exposing details", async (t) => {
  const f = await setup(t);
  await f.store.append(f.group.id, { from: { role: "host" }, text: "file", attachments: [ATTACHMENT] });
  const errors: [Error, number][] = [
    [new SharedUploadError("attachment_unavailable", "/private/expired", 404), 410],
    [new SharedUploadError("not_found", "/private/endpoint", 404), 503],
    [new SharedUploadError("unavailable", "/private/unavailable", 503), 503],
    [new SharedUploadError("invalid_response", "/private/invalid", 502), 502],
    [new Error("/private/error"), 502],
  ];
  for (const [error, expected] of errors) {
    f.download.error = error;
    for (const method of ["GET", "HEAD"]) {
      const response = await f.get(f.attachmentPath, method);
      assert.equal(response.status, expected);
      assert.equal(response.body.includes("/private/"), false);
    }
  }
  const noUploads = await setup(t, false);
  await noUploads.store.append(noUploads.group.id, { from: { role: "host" }, text: "file", attachments: [ATTACHMENT] });
  assert.equal((await noUploads.get(noUploads.attachmentPath)).status, 503);
});

test("invalid upstream lengths return 502 and close the upstream", async (t) => {
  const f = await setup(t);
  await f.store.append(f.group.id, { from: { role: "host" }, text: "file", attachments: [ATTACHMENT] });
  for (const length of ["4", "", "-1", "1.5", "9007199254740992"]) {
    f.download.length = length;
    assert.equal((await f.get(f.attachmentPath)).status, 502);
    assert.equal(f.download.sources.at(-1)!.destroyed, true);
  }
});

test("policy revocation while the upload service opens an attachment prevents its response", async (t) => {
  const f = await setup(t);
  await f.store.append(f.group.id, { from: { role: "host" }, text: "file", attachments: [ATTACHMENT] });
  const original = f.uploads.getContent;
  f.uploads.getContent = async (...args) => {
    f.policy.default = "deny";
    return original(...args);
  };
  assert.equal((await f.get(f.attachmentPath)).status, 403);
  assert.equal(f.download.sources[0]!.destroyed, true);
});

test("client disconnect aborts a pending upstream request", { timeout: 5_000 }, async (t) => {
  const f = await setup(t);
  await f.store.append(f.group.id, { from: { role: "host" }, text: "file", attachments: [ATTACHMENT] });
  const started = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  f.uploads.getContent = async (_binding, _id, signal) => {
    started.resolve();
    return new Promise((_resolve, reject) => {
      signal!.addEventListener("abort", () => { aborted.resolve(); reject(signal!.reason); }, { once: true });
    });
  };
  const client = httpRequest({ socketPath: f.socketPath, path: f.attachmentPath });
  client.on("error", () => {});
  client.end();
  await started.promise;
  client.destroy();
  await aborted.promise;
});

test("closing the export server aborts an attachment stream and removes the socket", { timeout: 5_000 }, async (t) => {
  const f = await setup(t);
  await f.store.append(f.group.id, { from: { role: "host" }, text: "file", attachments: [ATTACHMENT] });
  const source = Object.assign(new PassThrough(), { headers: { "content-length": "3" } });
  const closed = new Promise<void>((resolve) => source.once("close", resolve));
  f.uploads.getContent = async () => source as unknown as IncomingMessage;
  const received = Promise.withResolvers<void>();
  const client = httpRequest({ socketPath: f.socketPath, path: f.attachmentPath }, (response) => {
    response.once("data", () => received.resolve());
    response.on("error", () => {});
  });
  client.on("error", () => {});
  client.end();
  source.write(Buffer.from([42]));
  await received.promise;
  await f.server.close();
  await closed;
  assert.equal(source.destroyed, true);
  await assert.rejects(lstat(f.socketPath), { code: "ENOENT" });
});

test("client disconnect during streaming destroys the upstream", { timeout: 5_000 }, async (t) => {
  const f = await setup(t);
  await f.store.append(f.group.id, { from: { role: "host" }, text: "file", attachments: [ATTACHMENT] });
  const source = Object.assign(new PassThrough(), { headers: { "content-length": "3" } });
  const closed = new Promise<void>((resolve) => source.once("close", resolve));
  f.uploads.getContent = async () => source as unknown as IncomingMessage;
  const received = new Promise<void>((resolve) => {
    const client = httpRequest({ socketPath: f.socketPath, path: f.attachmentPath }, (response) => {
      response.once("data", () => { client.destroy(); resolve(); });
      response.on("error", () => {});
    });
    client.on("error", () => {});
    client.end();
  });
  source.write(Buffer.from([42]));
  await received;
  await closed;
  assert.equal(source.destroyed, true);
});

test("an upstream stream failure aborts the response instead of returning truncated content", { timeout: 5_000 }, async (t) => {
  const f = await setup(t);
  await f.store.append(f.group.id, { from: { role: "host" }, text: "file", attachments: [ATTACHMENT] });
  const source = Object.assign(new PassThrough(), { headers: { "content-length": "3" } });
  f.uploads.getContent = async () => source as unknown as IncomingMessage;
  const aborted = new Promise<void>((resolve, reject) => {
    const client = httpRequest({ socketPath: f.socketPath, path: f.attachmentPath }, (response) => {
      response.once("data", () => source.destroy(new Error("upstream failed")));
      response.once("aborted", resolve);
      response.once("end", () => reject(new Error("A truncated response must not finish successfully.")));
      response.on("error", () => {});
    });
    client.on("error", reject);
    client.end();
  });
  source.write(Buffer.from([42]));
  await aborted;
  assert.equal(source.destroyed, true);
});
