import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { FakeAdapter } from "../agents/fake-adapter.test-support.ts";
import { AgentRegistry } from "../agents/registry.ts";
import { DEFAULT_AGENT_SETTINGS, localizedMode, localizedPermission, type AgentCatalog } from "../agents/types.ts";
import type { SharedUploadClient } from "../attachments/shared-upload-client.ts";
import type { AttachmentBinding, AttachmentLease } from "../attachments/types.ts";
import { GroupStore } from "../state/group-store.ts";
import { SettingsError, SettingsStore } from "../state/settings-store.ts";
import type { AgentFeatureId } from "../features/index.ts";
import { localText } from "../i18n/text.ts";
import { canExportGroup, type ExportDecision, type ExportOverride } from "./export-policy.ts";
import { GroupError, GroupRuntime, type DeliverReply } from "./runtime.ts";
import { GroupService, type ServiceEvent } from "./service.ts";

async function setup(t: test.TestContext, claudeWithout: readonly AgentFeatureId[] = [], deliverReply?: DeliverReply) {
  const directory = await mkdtemp(path.join(tmpdir(), "lanting-service-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const projectRoot = path.join(directory, "projects");
  await mkdir(path.join(projectRoot, "demo"), { recursive: true });
  const store = await GroupStore.open(path.join(directory, "data"));
  const adapter = new FakeAdapter("claude", undefined, { without: claudeWithout });
  const codexAdapter = new FakeAdapter("codex");
  const agents = new AgentRegistry([adapter, codexAdapter]);
  const runtime = new GroupRuntime({ projectRoot: "/work", store, agents, ...(deliverReply ? { deliverReply } : {}) });
  t.after(() => runtime.shutdown());
  const settings = await SettingsStore.open(path.join(directory, "data"), ["claude", "codex"]);
  const uploads = new FakeUploads(path.join(directory, "blobs"));
  const service = new GroupService({ projectRoot, store, runtime, agents, settings, uploads });
  const events: ServiceEvent[] = [];
  service.onEvent((event) => events.push(event));
  const records = settings.get().agents;
  const agentIds = {
    claude: records.find((record) => record.kind === "claude")!.id,
    codex: records.find((record) => record.kind === "codex")!.id,
  };
  const group = await service.create({ directory: "demo", members: [agentIds.claude], title: "" });
  return {
    service,
    store,
    settings,
    events,
    adapter,
    codexAdapter,
    uploads,
    directory,
    agentIds,
    groupId: group.id,
  };
}

/** Fake ai-remote-upload: records ticket and lease requests and releases. */
class FakeUploads implements Pick<SharedUploadClient, "createTicket" | "createLease" | "renewLease" | "releaseLease"> {
  readonly blobs: string;
  readonly tickets: (AttachmentBinding & { originalName: string })[] = [];
  readonly leases: { binding: AttachmentBinding; ids: string[] }[] = [];
  readonly released: string[] = [];

  constructor(blobs: string) {
    this.blobs = blobs;
  }

  createTicket(input: AttachmentBinding & { originalName: string; declaredMime: string; expectedSize: number }) {
    this.tickets.push(input);
    return Promise.resolve({
      ticket: "ticket-1",
      expiresAtMs: 0,
      attachment: { ...input },
    });
  }

  createLease(binding: AttachmentBinding, ownerId: string, ids: string[]): Promise<AttachmentLease> {
    this.leases.push({ binding, ids });
    return Promise.resolve({
      leaseId: `lease-${this.leases.length}`,
      ownerId,
      expiresAtMs: 0,
      attachments: ids.map((id) => ({
        ...binding,
        id,
        originalName: `${id}.png`,
        declaredMime: "image/png",
        detectedMime: "image/png",
        kind: "image" as const,
        size: 10,
        sha256: "",
        createdAtMs: 0,
        expiresAtMs: 0,
        path: path.join(this.blobs, id),
      })),
    });
  }

  renewLease(leaseId: string) {
    return Promise.resolve({ leaseId, expiresAtMs: 0 });
  }

  releaseLease(leaseId: string): Promise<void> {
    this.released.push(leaseId);
    return Promise.resolve();
  }
}

test("summaries list the features of configured CLIs", async (t) => {
  const { service, groupId } = await setup(t);
  const all = ["compact", "deleteSession", "models", "modes", "permissions", "usage"];
  const group = service.groups().find((item) => item.id === groupId);
  assert.deepEqual(group?.features, { claude: all });
  assert.deepEqual(group?.unavailable, []);
  assert.deepEqual(service.agentKinds(), [
    { kind: "claude", displayName: "Claude Code", configured: true, features: all },
    { kind: "codex", displayName: "Codex CLI", configured: true, features: all },
    { kind: "grok", displayName: "Grok Build", configured: false, features: [] },
    { kind: "pi", displayName: "Pi", configured: false, features: [] },
    { kind: "cursor", displayName: "Cursor", configured: false, features: [] },
    { kind: "antigravity", displayName: "Antigravity", configured: false, features: [] },
    { kind: "kimi", displayName: "Kimi Code", configured: false, features: [] },
    { kind: "kiro", displayName: "Kiro CLI", configured: false, features: [] },
    { kind: "opencode", displayName: "OpenCode", configured: false, features: [] },
  ]);
});

test("missing catalog features return empty lists and require null settings", async (t) => {
  const { service, agentIds, groupId } = await setup(t, ["models", "permissions", "modes"]);
  assert.deepEqual(await service.catalog(groupId, "claude"), { models: [], permissions: [], modes: [] });
  await service.setAgentSettings(groupId, "claude", { model: null, effort: null, permission: null });
  await service.setAgentSettings(groupId, "claude", { model: null, effort: null, permission: null, mode: null });
  await assert.rejects(
    service.setAgentSettings(groupId, "claude", { model: "large", effort: null, permission: null }),
    /doesn't support choosing a model or reasoning effort/u,
  );
  await assert.rejects(
    service.setAgentSettings(groupId, "claude", { model: null, effort: "high", permission: null }),
    /doesn't support choosing a model or reasoning effort/u,
  );
  await assert.rejects(
    service.setAgentSettings(groupId, "claude", { model: null, effort: null, permission: "yolo" }),
    /doesn't support choosing a permission/u,
  );
  await assert.rejects(
    service.setAgentSettings(groupId, "claude", { model: null, effort: null, permission: null, mode: "plan" }),
    /doesn't support choosing a mode/u,
  );
  await service.setDefaultSettings(agentIds.claude, { model: null, effort: null, permission: null });
  await service.setDefaultSettings(agentIds.claude, { model: null, effort: null, permission: null, mode: null });
  await assert.rejects(
    service.setDefaultSettings(agentIds.claude, { model: "large", effort: null, permission: null }),
    /doesn't support choosing a model or reasoning effort/u,
  );
  await assert.rejects(
    service.setDefaultSettings(agentIds.claude, { model: null, effort: null, permission: "yolo" }),
    /doesn't support choosing a permission/u,
  );
  await assert.rejects(
    service.setDefaultSettings(agentIds.claude, { model: null, effort: null, permission: null, mode: "plan" }),
    /doesn't support choosing a mode/u,
  );
});

test("agent settings are checked against the agent's catalog and stored per group", async (t) => {
  const { service, store, events, groupId } = await setup(t);
  assert.deepEqual((await service.catalog(groupId, "claude")).permissions.map((item) => item.id), ["ask", "yolo"]);

  const summary = await service.setAgentSettings(groupId, "claude", { model: "large", effort: "high", permission: "yolo" });
  assert.deepEqual(summary.settings.claude, { model: "large", effort: "high", permission: "yolo" });
  assert.deepEqual(store.get(groupId)?.agents.claude?.settings, { model: "large", effort: "high", permission: "yolo" });
  assert.ok(events.some((event) => event.scope === "global" && event.payload.type === "group.updated"));

  await service.setAgentSettings(groupId, "claude", { model: null, effort: null, permission: null });
  assert.deepEqual(store.get(groupId)?.agents.claude?.settings, { model: null, effort: null, permission: null });
});

test("disabled permissions remain readable but cannot be saved for groups or defaults", async (t) => {
  const { service, store, settings, adapter, groupId, agentIds, directory } = await setup(t);
  const permission = localizedPermission({
    id: "auto", label: "Auto", description: localText("permission.agyAutoDescription"), disabled: false,
  });
  adapter.catalogValue.permissions.push(permission);
  const selected = { model: null, effort: null, permission: "auto" };
  await service.setAgentSettings(groupId, "claude", selected);
  await service.setDefaultSettings(agentIds.claude, selected);
  permission.disabled = true;

  const catalog = await service.catalog(groupId, "claude");
  assert.equal(catalog.permissions.find((item) => item.id === "auto")?.disabled, true);
  assert.deepEqual(permission.descriptionText, localText("permission.agyAutoDescription"));
  assert.deepEqual(service.snapshot(groupId).group.settings.claude, selected);
  const reopened = await GroupStore.open(path.join(directory, "data"));
  assert.deepEqual(reopened.get(groupId)?.agents.claude?.settings, selected);

  await assert.rejects(service.setAgentSettings(groupId, "claude", selected), { code: "invalid_settings" });
  await assert.rejects(service.setDefaultSettings(agentIds.claude, selected), (error: unknown) => {
    assert.ok(error instanceof GroupError);
    assert.equal(error.code, "invalid_settings");
    assert.deepEqual(error.details, { field: "defaults", agentId: agentIds.claude });
    return true;
  });
  assert.deepEqual(store.get(groupId)?.agents.claude?.settings, selected);
  assert.deepEqual(settings.get().agents.find((agent) => agent.id === agentIds.claude)?.defaults, selected);
  await service.setAgentSettings(groupId, "claude", { ...selected, permission: "ask" });
  await service.setDefaultSettings(agentIds.claude, { ...selected, permission: null });
});

test("invalid agent settings are rejected with a clear reason", async (t) => {
  const { service, groupId } = await setup(t);
  const reject = (settings: { model: string | null; effort: string | null; permission: string | null }, pattern: RegExp) =>
    assert.rejects(service.setAgentSettings(groupId, "claude", settings), pattern);
  await reject({ model: "huge", effort: null, permission: null }, /has no model/u);
  await reject({ model: null, effort: "high", permission: null }, /Choose a model before/u);
  await reject({ model: "small", effort: "high", permission: null }, /doesn't support reasoning effort/u);
  await reject({ model: null, effort: null, permission: "root" }, /has no permission option/u);
  await assert.rejects(service.setAgentSettings(groupId, "codex", { model: null, effort: null, permission: null }), /isn't a member of this group/u);
  await assert.rejects(service.catalog(groupId, "codex"), /isn't a member of this group/u);
});

test("the settings AI list keeps its order and incomplete records cannot join a group", async (t) => {
  const { service, settings, agentIds } = await setup(t);
  assert.deepEqual(service.settings().agents.map((agent) => ({
    id: agent.id,
    name: agent.name,
    kind: agent.kind,
    color: agent.color,
    complete: agent.complete,
  })), [
    { id: agentIds.claude, name: "claude", kind: "claude", color: "orange", complete: true },
    { id: agentIds.codex, name: "codex", kind: "codex", color: "mint", complete: true },
  ]);

  await assert.rejects(
    service.create({ directory: "demo", members: ["missing"], title: "" }),
    /No such AI/u,
  );
  await settings.update((next) => {
    next.agents.find((agent) => agent.id === agentIds.codex)!.color = null;
  });
  assert.equal(service.settings().agents[1]?.complete, false);
  await assert.rejects(
    service.create({ directory: "demo", members: [agentIds.codex], title: "" }),
    /isn't fully set up/u,
  );
});

test("settings AI records can be added, updated, reordered and removed", async (t) => {
  const { service, settings, agentIds } = await setup(t);
  const added = await service.addAgent();
  assert.equal(added.settings.agents.at(-1)?.id, added.agentId);
  assert.deepEqual(added.settings.agents.at(-1), {
    id: added.agentId,
    name: "",
    kind: null,
    color: null,
    defaults: DEFAULT_AGENT_SETTINGS,
    complete: false,
  });
  await assert.rejects(
    service.create({ directory: "demo", members: [added.agentId], title: "" }),
    /An unnamed AI isn't fully set up/u,
  );

  const configured = await service.updateAgent(
    added.agentId,
    { name: "reviewer", kind: "codex", color: "yellow" },
  );
  assert.deepEqual(configured.agents.find((agent) => agent.id === added.agentId), {
    id: added.agentId,
    name: "reviewer",
    kind: "codex",
    color: "yellow",
    defaults: DEFAULT_AGENT_SETTINGS,
    complete: true,
  });

  await service.setDefaultSettings(added.agentId, { model: "large", effort: "high", permission: "yolo" });
  const changed = await service.updateAgent(added.agentId, {
    name: "critic",
    kind: "claude",
    color: "blue",
  });
  const critic = changed.agents.find((agent) => agent.id === added.agentId)!;
  assert.equal(critic.name, "critic");
  assert.equal(critic.kind, "claude");
  assert.equal(critic.color, "blue");
  assert.deepEqual(critic.defaults, DEFAULT_AGENT_SETTINGS);

  const order = [added.agentId, agentIds.codex, agentIds.claude];
  assert.deepEqual((await service.reorderAgents(order)).agents.map((agent) => agent.id), order);
  await assert.rejects(service.reorderAgents([agentIds.claude]), (error: unknown) => {
    assert.ok(error instanceof GroupError);
    assert.equal(error.code, "invalid_order");
    return true;
  });

  await settings.update((next) => {
    next.createMembers = [agentIds.claude, added.agentId];
  });
  const removed = await service.removeAgent(added.agentId);
  assert.ok(!removed.agents.some((agent) => agent.id === added.agentId));
  assert.deepEqual(removed.createMembers, [agentIds.claude]);
});

test("settings AI kind errors identify the field and existing record", async (t) => {
  const { service, settings, agentIds } = await setup(t);
  await assert.rejects(service.updateAgent(agentIds.claude, { kind: "grok" }), (error: unknown) => {
    assert.ok(error instanceof SettingsError);
    assert.equal(error.field, "kind");
    assert.equal(error.agentId, agentIds.claude);
    return true;
  });

  await settings.update((next) => {
    next.agents.find((agent) => agent.id === agentIds.claude)!.kind = "grok";
  });
  const renamed = await service.updateAgent(agentIds.claude, { name: "orphan" });
  assert.equal(renamed.agents.find((agent) => agent.id === agentIds.claude)?.name, "orphan");
  assert.equal((await service.updateAgent(agentIds.claude, { kind: "grok" }))
    .agents.find((agent) => agent.id === agentIds.claude)?.kind, "grok");
});

test("default settings errors identify the defaults field and AI record", async (t) => {
  const { service, agentIds } = await setup(t);
  await assert.rejects(
    service.setDefaultSettings(agentIds.codex, { model: null, effort: "high", permission: null }),
    (error: unknown) => {
      assert.ok(error instanceof GroupError);
      assert.deepEqual(error.details, { field: "defaults", agentId: agentIds.codex });
      return true;
    },
  );
});

test("default settings are not saved if the AI kind changes while its catalog is loading", async (t) => {
  const { service, settings, codexAdapter, agentIds } = await setup(t);
  let resolveModels!: (models: AgentCatalog["models"]) => void;
  codexAdapter.features.models = () => new Promise((resolve) => {
    resolveModels = resolve;
  });
  const saving = service.setDefaultSettings(
    agentIds.codex,
    { model: "large", effort: "high", permission: "yolo" },
  );
  await settings.update((next) => {
    next.agents.find((agent) => agent.id === agentIds.codex)!.kind = "claude";
  });
  resolveModels(structuredClone(codexAdapter.catalogValue.models));

  await assert.rejects(saving, /CLI of .* has changed/u);
  assert.deepEqual(
    settings.get().agents.find((agent) => agent.id === agentIds.codex)?.defaults,
    DEFAULT_AGENT_SETTINGS,
  );
});

async function idle(service: GroupService, groupId: string) {
  while (service.groups().find((group) => group.id === groupId)?.busy) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Runs one round so claude opens a native session, and waits for the round to end. */
async function withSession(service: GroupService, groupId: string) {
  await service.startRound(groupId, "hello", ["claude"]);
  await idle(service, groupId);
}

test("group summaries identify the speaking or compacting member", async (t) => {
  const { service, events, groupId } = await setup(t);

  await service.startRound(groupId, "hello", ["claude"]);
  await idle(service, groupId);
  const speaking = events.flatMap((event) =>
    event.scope === "global" && event.payload.type === "group.updated" ? [event.payload.group.busyStatus] : []
  );
  assert.ok(speaking.some((status) => status?.kind === "speaking" && status.agent === null));
  assert.ok(speaking.some((status) => status?.kind === "speaking" && status.agent === "claude"));

  events.length = 0;
  service.compact(groupId, ["claude"]);
  await idle(service, groupId);
  const compacting = events.flatMap((event) =>
    event.scope === "global" && event.payload.type === "group.updated" ? [event.payload.group.busyStatus] : []
  );
  assert.ok(compacting.some((status) => status?.kind === "compacting" && status.agent === null));
  assert.ok(compacting.some((status) => status?.kind === "compacting" && status.agent === "claude"));
  assert.equal(service.groups().find((group) => group.id === groupId)?.busyStatus, null);
});

test("renaming changes only the lanting title and rejects empty names", async (t) => {
  const { service, store, groupId } = await setup(t);
  const summary = await service.rename(groupId, "  design review  ");
  assert.equal(summary.title, "design review");
  assert.equal(store.get(groupId)?.title, "design review");
  await assert.rejects(service.rename(groupId, "   "), /is empty/u);
  await assert.rejects(service.rename(groupId, "x".repeat(101)), /at most 100/u);
});

test("pinning persists without changing recency and survives trash restore", async (t) => {
  const { service, store, events, groupId } = await setup(t);
  const before = store.get(groupId)!.updatedAt;
  const pinned = await service.setPinned(groupId, true);
  assert.equal(pinned.pinned, true);
  assert.equal(pinned.updatedAt, before);
  assert.equal(store.get(groupId)?.pinned, true);
  assert.ok(events.some((event) =>
    event.scope === "global" && event.payload.type === "group.updated" &&
    event.payload.group.id === groupId && event.payload.group.pinned
  ));

  await service.trash([groupId]);
  await assert.rejects(service.setPinned(groupId, false), /trash/u);
  await service.restore([groupId]);
  assert.equal(service.groups().find((group) => group.id === groupId)?.pinned, true);
});

test("export defaults preserve explicit directory decisions and broadcast shared settings", async (t) => {
  const { service, settings, store, events, directory, groupId } = await setup(t);
  assert.deepEqual(service.settings().exportPolicy, { default: "deny", directories: {} });
  assert.equal(service.snapshot(groupId).group.exportPolicy, "inherit");
  await mkdir(path.join(directory, "projects", "other"));
  await service.setExportDirectory("demo", "allow");
  await service.setExportDirectory("other", "deny");
  events.length = 0;
  for (const decision of ["allow", "deny", "allow"] as const) {
    const updated = await service.setExportDefault(decision);
    assert.deepEqual(updated.exportPolicy, { default: decision, directories: { demo: "allow", other: "deny" } });
    assert.deepEqual(settings.get().exportPolicy, updated.exportPolicy);
    assert.equal(canExportGroup(updated.exportPolicy, store.get(groupId)!), true);
    assert.deepEqual(events.at(-1), { scope: "global", payload: { type: "settings.updated", settings: updated } });
  }
  await service.setExportDirectory("demo", "inherit");
  await service.setExportDefault("deny");
  assert.equal(canExportGroup(settings.get().exportPolicy, store.get(groupId)!), false);
  assert.deepEqual((await SettingsStore.open(path.join(directory, "data"), [])).get().exportPolicy,
    { default: "deny", directories: { other: "deny" } });
});

test("directory export rules require existing projects while inherit can remove stale rules", async (t) => {
  const { service, settings, directory } = await setup(t);
  const projectRoot = path.join(directory, "projects");
  await writeFile(path.join(projectRoot, "file"), "not a directory");
  await symlink(directory, path.join(projectRoot, "escape"));
  for (const name of ["missing", "file", "escape", "..", ".hidden", "a/b", "a\\b", "a\0b", "x".repeat(256)]) {
    await assert.rejects(service.setExportDirectory(name, "allow"), (error: unknown) => {
      assert.ok(error instanceof GroupError);
      assert.equal(error.code, "invalid_directory");
      return true;
    });
  }
  for (const name of ["__proto__", "constructor"]) {
    await mkdir(path.join(projectRoot, name));
    await service.setExportDirectory(name, "allow");
    assert.equal(Object.hasOwn(settings.get().exportPolicy.directories, name), true);
    assert.equal(settings.get().exportPolicy.directories[name], "allow");
    await rm(path.join(projectRoot, name), { recursive: true });
    await service.setExportDirectory(name, "inherit");
    assert.equal(Object.hasOwn(settings.get().exportPolicy.directories, name), false);
  }
  await service.setExportDirectory("missing", "inherit");
  await assert.rejects(service.setExportDirectory("../missing", "inherit"), /directory/u);
  await assert.rejects(service.setExportDefault("inherit" as ExportDecision), SettingsError);
  await assert.rejects(service.setExportDirectory("demo", "invalid" as ExportOverride), SettingsError);
  assert.deepEqual(settings.get().exportPolicy, { default: "deny", directories: {} });
});

test("export settings and group summaries share real directory keys across aliases", async (t) => {
  const { service, settings, store, directory, agentIds } = await setup(t);
  const root = path.join(directory, "projects");
  await mkdir(path.join(root, "beta/nested"), { recursive: true });
  await mkdir(path.join(root, "gamma/nested"), { recursive: true });
  await symlink(path.join(root, "demo"), path.join(root, "linked"));
  await symlink(path.join(root, "beta/nested"), path.join(root, "deep"));
  await symlink(path.join(root, "gamma/nested"), path.join(root, "other-deep"));
  assert.deepEqual(await service.exportDirectories(), ["beta", "beta/nested", "demo", "gamma", "gamma/nested"]);
  const linked = await service.create({ directory: "linked", members: [agentIds.claude], title: "" });
  const deep = await service.create({ directory: "deep", members: [agentIds.claude], title: "" });
  const other = await service.create({ directory: "other-deep", members: [agentIds.claude], title: "" });
  assert.equal(linked.directory, "demo");
  assert.equal(linked.exportDirectory, "demo");
  assert.equal(deep.directory, "nested");
  assert.equal(deep.exportDirectory, "beta/nested");
  assert.equal(other.exportDirectory, "gamma/nested");
  await service.setExportDefault("allow");
  await service.setExportDirectory("beta/nested", "deny");
  await service.setExportDirectory("gamma/nested", "allow");
  assert.equal(canExportGroup(settings.get().exportPolicy, store.get(deep.id)!, root), false);
  assert.equal(canExportGroup(settings.get().exportPolicy, store.get(other.id)!, root), true);
  for (const alias of ["linked", "deep", "other-deep"]) {
    await assert.rejects(service.setExportDirectory(alias, "allow"), /directory/u);
  }
  await settings.update((next) => { next.exportPolicy.directories.linked = "deny"; });
  await service.setExportDirectory("linked", "inherit");
  assert.equal(Object.hasOwn(settings.get().exportPolicy.directories, "linked"), false);
  await rm(path.join(root, "deep"));
  await assert.rejects(service.setExportDirectory("beta/nested", "allow"), /directory/u);
  await service.setExportDirectory("beta/nested", "inherit");
  assert.equal(Object.hasOwn(settings.get().exportPolicy.directories, "beta/nested"), false);
});

test("group export changes persist and broadcast without refreshing activity", async (t) => {
  const { service, store, settings, events, groupId, directory } = await setup(t);
  await store.update(groupId, (group) => { group.updatedAt = 1; });
  events.length = 0;
  const allowed = await service.setGroupExportPolicy(groupId, "allow");
  assert.equal(allowed.exportPolicy, "allow");
  assert.equal(allowed.updatedAt, 1);
  assert.equal(canExportGroup(settings.get().exportPolicy, store.get(groupId)!), true);
  assert.deepEqual(events, [{ scope: "global", payload: { type: "group.updated", group: allowed } }]);
  assert.equal((await GroupStore.open(path.join(directory, "data"))).get(groupId)?.exportPolicy, "allow");
  events.length = 0;
  await service.setGroupExportPolicy(groupId, "allow");
  assert.equal(events.length, 0);
  await service.setExportDefault("allow");
  const denied = await service.setGroupExportPolicy(groupId, "deny");
  assert.equal(denied.updatedAt, 1);
  assert.equal(canExportGroup(settings.get().exportPolicy, store.get(groupId)!), false);
  const inherited = await service.setGroupExportPolicy(groupId, "inherit");
  assert.equal(inherited.updatedAt, 1);
  assert.equal(canExportGroup(settings.get().exportPolicy, store.get(groupId)!), true);
  await assert.rejects(service.setGroupExportPolicy(groupId, "invalid" as ExportOverride), SettingsError);

  await service.archive([groupId]);
  assert.equal(canExportGroup(settings.get().exportPolicy, store.get(groupId)!), true);
  await assert.rejects(service.setGroupExportPolicy(groupId, "deny"), /archived/u);
  await service.trash([groupId]);
  assert.equal(canExportGroup(settings.get().exportPolicy, store.get(groupId)!), false);
  await service.restore([groupId]);
  await service.unarchive([groupId]);
  await service.trash([groupId]);
  await assert.rejects(service.setGroupExportPolicy(groupId, "deny"), /trash/u);
});

test("a new group starts untitled and the first text line names it", async (t) => {
  const { service, store, events, groupId } = await setup(t);
  assert.equal(store.get(groupId)?.title, "");

  const firstLine = "一".repeat(61);
  const expected = `${"一".repeat(60)}…`;
  await service.startRound(groupId, `  ${firstLine}\n第二行不进标题`, ["claude"]);
  assert.equal(store.get(groupId)?.title, expected);
  assert.ok(events.some((event) =>
    event.scope === "global" && event.payload.type === "group.updated" &&
    event.payload.group.title === expected
  ));
  await idle(service, groupId);
});

test("existing titles and an attachment-only first message are not renamed later", async (t) => {
  const named = await setup(t);
  await named.service.rename(named.groupId, "已有群名");
  await named.service.startRound(named.groupId, "新的第一句话", ["claude"]);
  assert.equal(named.store.get(named.groupId)?.title, "已有群名");
  await idle(named.service, named.groupId);

  const attachmentOnly = await setup(t);
  const attachmentId = "22222222-2222-4222-8222-222222222222";
  await attachmentOnly.service.startRound(attachmentOnly.groupId, "", ["claude"], [attachmentId]);
  await idle(attachmentOnly.service, attachmentOnly.groupId);
  assert.equal(attachmentOnly.store.get(attachmentOnly.groupId)?.title, "");
  await attachmentOnly.service.startRound(attachmentOnly.groupId, "后来有了正文", ["claude"]);
  assert.equal(attachmentOnly.store.get(attachmentOnly.groupId)?.title, "");
  await idle(attachmentOnly.service, attachmentOnly.groupId);
});

test("group summaries use Relayu recency ordering and visible changes refresh it", async (t) => {
  const { service, store, agentIds, groupId } = await setup(t);
  const other = await service.create({ directory: "demo", members: [agentIds.claude], title: "other" });
  await store.update(groupId, (group) => {
    group.updatedAt = 100;
  });
  await store.update(other.id, (group) => {
    group.updatedAt = 200;
  });
  assert.deepEqual(service.groups().map((group) => group.id), [other.id, groupId]);

  const renamed = await service.rename(groupId, "recent");
  assert.ok(renamed.updatedAt > 200);
  assert.equal(service.groups()[0]?.id, groupId);
});

test("trashed groups keep their data, can be restored, and refuse other operations", async (t) => {
  const { service, store, groupId } = await setup(t);
  const trashed = await service.trash([groupId]);
  assert.deepEqual(trashed, { done: [groupId], failed: [] });
  const summary = service.groups()[0]!;
  assert.ok(summary.trashedAt);
  assert.equal(Date.parse(summary.purgeAt!) - Date.parse(summary.trashedAt!), 30 * 24 * 60 * 60_000);

  assert.throws(() => service.snapshot(groupId), /trash/u);
  await assert.rejects(service.startRound(groupId, "q", ["claude"]), /trash/u);
  await assert.rejects(service.rename(groupId, "new"), /trash/u);
  assert.equal((await service.trash([groupId])).failed[0]?.message, "Already in trash.");

  assert.deepEqual(await service.restore([groupId]), { done: [groupId], failed: [] });
  assert.equal(store.get(groupId)?.trashedAt, null);
  assert.equal(service.snapshot(groupId).group.id, groupId);
});

for (const action of ["archive", "trash"] as const) {
  test(`${action} never reports permanent deletion and rejects overlapping operations`, async (t) => {
    const { service, groupId, adapter, events } = await setup(t);
    await withSession(service, groupId);
    events.length = 0;
    const closing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const session = adapter.sessions[0]!;
    const close = session.close.bind(session);
    t.mock.method(session, "close", async () => {
      closing.resolve();
      await release.promise;
      await close();
    });
    const pending = service[action]([groupId]);
    try {
      await closing.promise;
      assert.equal(service.groups()[0]?.deleting, false);
      for (const overlapping of ["archive", "trash"] as const) {
        const result = await service[overlapping]([groupId]);
        assert.deepEqual(result.done, []);
        assert.equal(result.failed.length, 1);
      }
      await assert.rejects(service.startRound(groupId, "q", ["claude"]), /trash/u);
    } finally {
      release.resolve();
      assert.deepEqual(await pending, { done: [groupId], failed: [] });
    }
    const updates = events.flatMap((event) =>
      event.scope === "global" && event.payload.type === "group.updated" ? [event.payload.group] : []
    );
    assert.ok(updates.some((group) => action === "trash" ? group.trashedAt : group.archived));
    assert.ok(updates.every((group) => group.deleting === false));
    assert.equal(service.groups()[0]?.deleting, false);
    if (action === "trash") {
      assert.deepEqual(await service.restore([groupId]), { done: [groupId], failed: [] });
    }
  });
}

test("archived groups stay archived through trash and restore until explicitly unarchived", async (t) => {
  const { service, store, groupId } = await setup(t);

  assert.deepEqual(await service.archive([groupId]), { done: [groupId], failed: [] });
  assert.equal(service.groups()[0]?.archived, true);
  assert.equal(store.get(groupId)?.archived, true);
  assert.throws(() => service.snapshot(groupId), /archived/u);
  await assert.rejects(service.startRound(groupId, "q", ["claude"]), /archived/u);
  await assert.rejects(service.rename(groupId, "new"), /archived/u);
  assert.equal((await service.archive([groupId])).failed[0]?.message, "Already archived.");

  assert.deepEqual(await service.trash([groupId]), { done: [groupId], failed: [] });
  assert.equal(store.get(groupId)?.archived, true);
  assert.ok(store.get(groupId)?.trashedAt);
  assert.match((await service.unarchive([groupId])).failed[0]?.message ?? "", /restore them first/u);

  assert.deepEqual(await service.restore([groupId]), { done: [groupId], failed: [] });
  assert.equal(store.get(groupId)?.archived, true);
  assert.equal(store.get(groupId)?.trashedAt, null);
  assert.throws(() => service.snapshot(groupId), /archived/u);

  assert.deepEqual(await service.unarchive([groupId]), { done: [groupId], failed: [] });
  assert.equal(store.get(groupId)?.archived, false);
  assert.equal(service.snapshot(groupId).group.id, groupId);
});

test("a busy group cannot be archived or moved to the trash", async (t) => {
  const { service, groupId, adapter } = await setup(t);
  adapter.script = () => "hang";
  await service.startRound(groupId, "q", ["claude"]);
  const archived = await service.archive([groupId]);
  assert.match(archived.failed[0]?.message ?? "", /replying or compacting/u);
  const result = await service.trash([groupId]);
  assert.match(result.failed[0]?.message ?? "", /replying or compacting/u);
  await service.interrupt(groupId);
  await idle(service, groupId);
});

test("purging deletes each agent's native session before the group's own data", async (t) => {
  const { service, store, events, groupId, adapter } = await setup(t);
  await withSession(service, groupId);
  const nativeId = store.get(groupId)!.agents.claude!.nativeSessionId!;

  assert.match((await service.purge([groupId])).failed[0]?.message ?? "", /Only groups in trash can be permanently deleted/u);
  await service.trash([groupId]);
  assert.equal(adapter.sessions[0]!.closed, true);
  const purging = service.purge([groupId]);
  assert.equal(store.get(groupId)?.deletingAt, null);
  assert.equal(service.groups()[0]?.deleting, true);
  assert.deepEqual(await purging, { done: [groupId], failed: [] });
  assert.deepEqual(adapter.deleted, [nativeId]);
  assert.equal(store.get(groupId), null);
  assert.deepEqual(service.groups(), []);
  assert.ok(events.some((event) => event.scope === "global" && event.payload.type === "group.removed"));
});

test("purging abandons a native session whose frozen CLI is no longer configured", async (t) => {
  const { service, store, directory } = await setup(t);
  const group = await store.create({
    title: "orphan",
    cwd: path.join(directory, "projects", "demo"),
    username: "host",
    members: [{
      tag: "orphan",
      kind: "grok",
      color: "yellow",
      settings: { ...DEFAULT_AGENT_SETTINGS },
    }],
  });
  await store.update(group.id, (next) => {
    next.agents.orphan!.nativeSessionId = "grok-session-left-behind";
    next.trashedAt = new Date().toISOString();
  });

  assert.deepEqual(service.groups().find((item) => item.id === group.id)?.unavailable, ["orphan"]);

  assert.deepEqual(await service.purge([group.id]), { done: [group.id], failed: [] });
  assert.equal(store.get(group.id), null);
});

test("purging clears a native session when its CLI does not support deletion", async (t) => {
  const { service, store, codexAdapter, agentIds } = await setup(t, ["deleteSession"]);
  const group = await service.create({
    directory: "demo",
    members: [agentIds.claude, agentIds.codex],
    title: "mixed deletion",
  });
  await service.startRound(group.id, "hello", ["claude", "codex"]);
  await idle(service, group.id);
  await service.trash([group.id]);
  codexAdapter.deleteError = new Error("disk busy");

  assert.match((await service.purge([group.id])).failed[0]?.message ?? "", /disk busy/u);
  assert.equal(store.get(group.id)?.agents.claude?.nativeSessionId, null);
});

test("a failed purge stays in the trash as deleting and is finished by the next sweep", async (t) => {
  const { service, store, groupId, adapter, events } = await setup(t);
  await withSession(service, groupId);
  await service.trash([groupId]);
  events.length = 0;
  adapter.deleteError = new Error("disk busy");
  assert.match((await service.purge([groupId])).failed[0]?.message ?? "", /disk busy/u);
  assert.ok(store.get(groupId)?.deletingAt);
  assert.equal(service.groups()[0]?.deleting, true);
  assert.ok(events.some((event) =>
    event.scope === "global" && event.payload.type === "group.updated" && event.payload.group.deleting
  ));
  assert.match((await service.restore([groupId])).failed[0]?.message ?? "", /can't be restored/u);

  adapter.deleteError = null;
  await service.sweepTrash();
  assert.equal(store.get(groupId), null);
  assert.equal(adapter.deleted.length, 1);
});

test("the sweep permanently deletes groups whose 30 days in the trash are over", async (t) => {
  const { service, store, agentIds, groupId } = await setup(t);
  const other = await service.create({ directory: "demo", members: [agentIds.claude], title: "keep" });
  await service.trash([groupId, other.id]);
  const trashedAt = Date.parse(store.get(groupId)!.trashedAt!);

  await service.sweepTrash(trashedAt + 29 * 24 * 60 * 60_000);
  assert.ok(store.get(groupId));
  await store.update(other.id, (group) => {
    group.trashedAt = new Date(trashedAt + 24 * 60 * 60_000).toISOString();
  });
  await service.sweepTrash(trashedAt + 30 * 24 * 60 * 60_000);
  assert.equal(store.get(groupId), null);
  assert.ok(store.get(other.id));
});

test("the username is validated, and a new group copies the username, default settings and member choice", async (t) => {
  const { service, store, settings, events, agentIds } = await setup(t);
  assert.deepEqual(service.settings().createMembers, [agentIds.claude]);
  await settings.update((next) => {
    next.createMembers = ["missing", agentIds.codex];
  });
  assert.deepEqual(service.settings().createMembers, [agentIds.codex]);
  assert.equal((await service.setUsername("MyClaude")).username, "MyClaude");
  await assert.rejects(service.setUsername("Claude"), (error: unknown) => {
    assert.ok(error instanceof GroupError);
    assert.match(error.message, /"claude"/u);
    assert.deepEqual(error.details, { field: "username" });
    return true;
  });
  await assert.rejects(service.setUsername(""), /is empty/u);
  assert.equal((await service.setUsername("lizzy")).username, "lizzy");
  await assert.rejects(
    service.setDefaultSettings(agentIds.codex, { model: null, effort: "high", permission: null }),
    /Choose a model before/u,
  );
  await service.setDefaultSettings(agentIds.codex, { model: "large", effort: "high", permission: "yolo" });
  assert.ok(events.some((event) => event.scope === "global" && event.payload.type === "settings.updated"));

  const group = await service.create({
    directory: "demo",
    members: [agentIds.codex, agentIds.claude],
    title: "",
  });
  const saved = store.get(group.id)!;
  assert.equal(saved.username, "lizzy");
  assert.deepEqual(saved.members, ["claude", "codex"]);
  assert.deepEqual(group.colors, { claude: "orange", codex: "mint" });
  assert.deepEqual(saved.agents.codex?.settings, { model: "large", effort: "high", permission: "yolo" });
  assert.deepEqual(saved.agents.claude?.settings, { model: null, effort: null, permission: null });
  assert.deepEqual(service.settings().createMembers, [agentIds.claude, agentIds.codex]);

  // Renaming, changing the CLI, changing the color and deleting settings records don't affect groups already created.
  await settings.update((next) => {
    const claude = next.agents.find((record) => record.id === agentIds.claude)!;
    claude.name = "renamed";
    claude.kind = "grok";
    claude.color = "yellow";
    next.agents = next.agents.filter((record) => record.id !== agentIds.codex);
  });
  await service.setUsername("other");
  const unchanged = store.get(group.id)!;
  assert.equal(unchanged.username, "lizzy");
  assert.deepEqual(unchanged.members, ["claude", "codex"]);
  assert.equal(unchanged.agents.claude?.kind, "claude");
  assert.equal(unchanged.agents.claude?.color, "orange");
  assert.equal(unchanged.agents.codex?.kind, "codex");
  assert.equal(unchanged.agents.codex?.color, "mint");
  assert.deepEqual(unchanged.agents.codex?.settings, { model: "large", effort: "high", permission: "yolo" });
});

test("attachments are leased for the round, reach only the called agents, and never carry paths to the browser", async (t) => {
  const { service, store, events, uploads, adapter, groupId } = await setup(t);
  const ticket = await service.createAttachmentTicket(groupId, { originalName: "a.png", declaredMime: "image/png", expectedSize: 10 });
  assert.equal(ticket.ticket, "ticket-1");
  assert.deepEqual(uploads.tickets[0], {
    caller: "lanting", projectId: "demo", sessionId: groupId, originalName: "a.png", declaredMime: "image/png", expectedSize: 10,
  });
  await assert.rejects(
    service.createAttachmentTicket(groupId, { originalName: "big", declaredMime: "", expectedSize: 26 * 1_048_576 }),
    /25 MiB/u,
  );

  const attachmentId = "11111111-1111-4111-8111-111111111111";
  const blobPath = path.join(uploads.blobs, attachmentId);
  adapter.script = () => [
    { type: "ask", toolName: "Bash", detail: `inspect ${blobPath}` },
    { type: "end", outcome: "completed", text: `I read ${blobPath}` },
  ];
  await service.startRound(groupId, "", ["claude"], [attachmentId]);
  let requested: Extract<ServiceEvent, { scope: "group" }> | undefined;
  while (!(requested = events.find((event): event is Extract<ServiceEvent, { scope: "group" }> =>
    event.scope === "group" && event.payload.type === "approval.requested"))) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(requested.payload.type, "approval.requested");
  assert.equal(requested.payload.approval.detail, `inspect ${attachmentId}.png`);
  assert.equal(service.snapshot(groupId).approvals[0]?.detail, `inspect ${attachmentId}.png`);
  assert.equal(service.respondApproval(requested.payload.approval.approvalId, "allow"), true);
  await idle(service, groupId);

  assert.deepEqual(uploads.leases[0]?.ids, [attachmentId]);
  assert.deepEqual(uploads.released, ["lease-1"]);
  assert.match(adapter.received[0]!, /LANTING_ATTACHMENTS_V1/u);
  assert.ok(adapter.received[0]!.includes(blobPath));
  const host = store.transcript(groupId)[0]!;
  assert.deepEqual(host.recipients, ["claude"]);
  assert.equal(host.attachments?.[0]?.path, blobPath);
  // Paths in AI replies are replaced with filenames; records sent to the browser contain no paths.
  assert.equal(store.transcript(groupId)[1]?.text, `I read ${attachmentId}.png`);
  const browserView = JSON.stringify([service.snapshot(groupId), events]);
  assert.ok(!browserView.includes(uploads.blobs), "a storage path reached the browser");
  assert.equal(service.snapshot(groupId).transcript[0]?.attachments?.[0]?.originalName, `${attachmentId}.png`);
});

function usageEvents(events: ServiceEvent[]) {
  return events.flatMap((event) =>
    event.scope === "group" && event.payload.type === "usage.updated" ? [event.payload] : []
  );
}

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/** Yields the event loop so in-flight usage reads can make progress. */
function tick() {
  return new Promise((resolve) => setTimeout(resolve, 1));
}

test("choosing the usage member is validated, kept on the group, and does not change recency", async (t) => {
  const { service, store, events, groupId } = await setup(t);
  const before = store.get(groupId)!.updatedAt;
  await assert.rejects(service.setUsageAgent(groupId, "codex"), /isn't a member of this group/u);
  const summary = await service.setUsageAgent(groupId, "claude");
  assert.equal(summary.usageAgent, "claude");
  assert.equal(summary.updatedAt, before);
  assert.equal(store.get(groupId)?.usageAgent, "claude");
  assert.ok(events.some((event) =>
    event.scope === "global" && event.payload.type === "group.updated" && event.payload.group.usageAgent === "claude"
  ));
  assert.equal((await service.setUsageAgent(groupId, null)).usageAgent, null);

  await service.trash([groupId]);
  await assert.rejects(service.setUsageAgent(groupId, "claude"), /trash/u);
});

test("a member whose CLI has no usage cannot be chosen", async (t) => {
  const { service, groupId } = await setup(t, ["usage"]);
  await assert.rejects(service.setUsageAgent(groupId, "claude"), /doesn't support usage/u);
});

test("usage results are cached per member and reach the snapshot", async (t) => {
  const { service, adapter, events, groupId } = await setup(t);
  await service.setUsageAgent(groupId, "claude");
  await service.refreshUsage(groupId, "view");
  // Hasn't replied yet: the module isn't called.
  assert.equal(adapter.usageRequests.length, 0);
  assert.deepEqual(service.snapshot(groupId).usage, { status: "not_started" });

  await withSession(service, groupId);
  await service.refreshUsage(groupId, "visible");
  assert.deepEqual(service.snapshot(groupId).usage, { status: "ok", parts: [{ kind: "quota", window: { name: "claude" }, left: 50 }] });

  adapter.usageScript = () => Promise.resolve(null);
  const count = usageEvents(events).length;
  await service.refreshUsage(groupId, "visible");
  assert.equal(usageEvents(events).length, count);
  assert.deepEqual(service.snapshot(groupId).usage, { status: "ok", parts: [{ kind: "quota", window: { name: "claude" }, left: 50 }] });

  adapter.usageScript = () => Promise.reject(new Error("boom"));
  await service.refreshUsage(groupId, "visible");
  assert.deepEqual(service.snapshot(groupId).usage, { status: "unavailable" });

  await service.setUsageAgent(groupId, null);
  assert.equal(service.snapshot(groupId).usage, null);
});

test("a finished turn of the usage member refreshes its usage", async (t) => {
  const { service, adapter, groupId } = await setup(t);
  await service.setUsageAgent(groupId, "claude");
  await withSession(service, groupId);
  while (!adapter.usageRequests.some((request) => request.reason === "turn")) await tick();
  assert.ok(adapter.usageRequests.some((request) => request.reason === "turn"));
});

test("in-flight usage reads merge visible but re-read for a later view or turn", async (t) => {
  const { service, adapter, groupId } = await setup(t);
  await withSession(service, groupId);
  await service.setUsageAgent(groupId, "claude");
  while (adapter.usageRequests.length < 1) await tick();
  await tick();
  adapter.usageRequests.length = 0;

  let release = gate();
  adapter.usageScript = async () => {
    await release.promise;
    return [];
  };
  // visible arriving while view is in flight is merged into it.
  const view = service.refreshUsage(groupId, "view");
  const visible = service.refreshUsage(groupId, "visible");
  release.open();
  await Promise.all([view, visible]);
  assert.deepEqual(adapter.usageRequests.map((request) => request.reason), ["view"]);

  // view arriving while visible is in flight: after the read, one more read that may start a process follows.
  adapter.usageRequests.length = 0;
  release = gate();
  const first = service.refreshUsage(groupId, "visible");
  const second = service.refreshUsage(groupId, "view");
  const third = service.refreshUsage(groupId, "view");
  release.open();
  await Promise.all([first, second, third]);
  assert.deepEqual(adapter.usageRequests.map((request) => request.reason), ["visible", "view"]);
});

test("a turn during any read is never swallowed, including during the follow-up read", async (t) => {
  const { service, adapter, groupId } = await setup(t);
  await withSession(service, groupId);
  await service.setUsageAgent(groupId, "claude");
  while (adapter.usageRequests.length < 1) await tick();
  await tick();
  adapter.usageRequests.length = 0;

  const gates = [gate(), gate(), gate()];
  adapter.usageScript = async () => {
    await gates[adapter.usageRequests.length - 1]!.promise;
    return [];
  };
  const done = service.refreshUsage(groupId, "view");
  void service.refreshUsage(groupId, "turn");
  void service.refreshUsage(groupId, "turn");
  gates[0]!.open();
  while (adapter.usageRequests.length < 2) await tick();
  // turn arriving during the follow-up read: another read follows once it finishes.
  void service.refreshUsage(groupId, "turn");
  gates[1]!.open();
  while (adapter.usageRequests.length < 3) await tick();
  gates[2]!.open();
  await done;
  assert.deepEqual(adapter.usageRequests.map((request) => request.reason), ["view", "turn", "turn"]);
});

test("a late usage result is dropped once the group is in the trash", async (t) => {
  const { service, adapter, events, groupId } = await setup(t);
  await withSession(service, groupId);
  await service.setUsageAgent(groupId, "claude");
  while (adapter.usageRequests.length < 1) await tick();
  await tick();

  const release = gate();
  adapter.usageScript = async () => {
    await release.promise;
    return [{ kind: "quota", window: { name: "late" }, left: 50 }];
  };
  const count = usageEvents(events).length;
  const read = service.refreshUsage(groupId, "visible");
  await service.trash([groupId]);
  release.open();
  await read;
  assert.equal(usageEvents(events).length, count);
  await service.restore([groupId]);
  assert.notDeepEqual(service.snapshot(groupId).usage, { status: "ok", parts: [{ kind: "quota", window: { name: "late" }, left: 50 }] });
});

test("delivery bindings stay in storage and are omitted from snapshots and appended events", async (t) => {
  const filePath = "/work/demo/result.txt";
  const f = await setup(t, [], async ({ group }) => [{
    path: filePath, name: "result.txt", status: "available",
    attachmentId: "11111111-1111-4111-8111-111111111111", size: 10, expiresAtMs: 1000,
    binding: { caller: "lanting", projectId: "demo", sessionId: group.id },
  }]);
  f.adapter.script = () => [{ type: "end", outcome: "completed", text: `[result](/deliver?path=${encodeURIComponent(filePath)})` }];
  await f.service.startRound(f.groupId, "question", ["claude"]);
  await idle(f.service, f.groupId);
  const stored = f.store.transcript(f.groupId).at(-1)!.deliveries![0]!;
  assert.equal(stored.status, "available");
  assert.ok("binding" in stored);
  const visible = f.service.snapshot(f.groupId).transcript.at(-1)!.deliveries![0]!;
  assert.equal(visible.status, "available");
  assert.equal("binding" in visible, false);
  const appended = f.events.flatMap((event) =>
    event.scope === "group" && event.payload.type === "entry.appended" && event.payload.entry.deliveries
      ? [event.payload.entry] : []);
  assert.equal(appended.length, 1);
  assert.deepEqual(appended[0]!.deliveries, [visible]);
});

test("proxy defaults persist and affect only newly created groups", async (t) => {
  const proxyKeys = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"];
  const saved = proxyKeys.map((key) => [key, process.env[key]] as const);
  t.after(() => { for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  for (const key of proxyKeys) delete process.env[key];
  process.env.HTTPS_PROXY = "http://localhost:8080";
  const { service, store, directory, agentIds, groupId, adapter } = await setup(t);
  assert.equal(service.settings().proxyAvailable, true);
  assert.equal(store.get(groupId)!.agents.claude!.useProxy, true);
  // Saving the connection choice must work even when the model catalog is unavailable.
  adapter.features.models = async () => { throw new Error("offline"); };
  await store.update(groupId, (next) => { delete next.agents.claude!.useProxy; });
  await service.setProxy(agentIds.claude, false);
  assert.equal(store.get(groupId)!.agents.claude!.useProxy, undefined);
  const fresh = await service.create({ directory: "demo", members: [agentIds.claude], title: "" });
  assert.equal(store.get(fresh.id)!.agents.claude!.useProxy, false);
  await service.startRound(fresh.id, "hello", ["claude"]);
  await idle(service, fresh.id);
  assert.equal(adapter.calls.at(-1)?.options.useProxy, false);
  const reopened = await SettingsStore.open(path.join(directory, "data"), ["claude", "codex"]);
  assert.equal(reopened.get().agents.find((agent) => agent.id === agentIds.claude)!.useProxy, false);
  const reopenedGroups = await GroupStore.open(path.join(directory, "data"));
  assert.equal(reopenedGroups.get(fresh.id)!.agents.claude!.useProxy, false);
  assert.equal(reopenedGroups.get(groupId)!.agents.claude!.useProxy, undefined);
  delete process.env.HTTPS_PROXY;
  assert.equal(service.settings().proxyAvailable, false);
  await assert.rejects(service.setProxy(agentIds.claude, true), /no proxy configured/);
});


test("snapshots page browser history while reply times and stored transcripts stay complete", async (t) => {
  const { service, store, groupId } = await setup(t);
  const reply = await store.append(groupId, { from: { role: "agent", agent: "claude" }, text: "reply", status: "interrupted" });
  for (let i = 0; i < 84; i++) await store.append(groupId, { from: { role: "host" }, text: String(i) });
  const snapshot = service.snapshot(groupId);
  assert.equal(snapshot.transcript.length, 40);
  assert.equal(snapshot.oldestSeq, 46);
  assert.equal(snapshot.lastReplyAtByAgent.claude, reply.at);
  const older = service.history(groupId, { beforeSeq: 46 });
  assert.equal(older.oldestSeq, 6);
  assert.equal(older.remainingCount, 5);
  assert.deepEqual(service.history(groupId, { beforeSeq: 6 }).entries.map((e) => e.seq), [1, 2, 3, 4, 5]);
  assert.equal(service.history(groupId, { beforeSeq: 1 }).entries.length, 0);
  assert.equal(store.transcript(groupId).length, 85);
  for (const beforeSeq of [0, 86, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => service.history(groupId, { beforeSeq }), { code: "invalid_history" });
  }
  await service.archive([groupId]);
  assert.throws(() => service.history(groupId, { beforeSeq: 1 }), { code: "group_archived" });
});

test("session modes and model groups pass through catalogs, validate options, and reject disabled modes", async (t) => {
  const { service, store, settings, adapter, groupId, agentIds, directory } = await setup(t);
  adapter.catalogValue.models[0]!.group = "common";
  adapter.catalogValue.models[1]!.group = "more";
  const betaMode = localizedMode({
    id: "beta",
    label: "Beta",
    description: localText("setting.default"),
    disabled: false,
  });
  adapter.catalogValue.modes!.push(betaMode);

  const groupCatalog = await service.catalog(groupId, "claude");
  assert.deepEqual(groupCatalog.models.map((item) => [item.id, item.group]), [
    ["small", "common"],
    ["large", "more"],
  ]);
  assert.deepEqual(groupCatalog.modes?.map((item) => item.id), ["default", "plan", "beta"]);
  const defaultsCatalog = await service.settingsCatalog(agentIds.claude);
  assert.deepEqual(defaultsCatalog, groupCatalog);

  const selected = { model: null, effort: null, permission: "ask", mode: "beta" };
  const summary = await service.setAgentSettings(groupId, "claude", selected);
  assert.deepEqual(summary.settings.claude, selected);
  await service.setDefaultSettings(agentIds.claude, selected);
  const created = await service.create({ directory: "demo", members: [agentIds.claude], title: "with mode" });
  assert.deepEqual(store.get(created.id)?.agents.claude?.settings, selected);

  await assert.rejects(
    service.setAgentSettings(groupId, "claude", { model: null, effort: null, permission: null, mode: "unknown" }),
    /has no mode option/u,
  );
  await assert.rejects(
    service.setDefaultSettings(agentIds.claude, { model: null, effort: null, permission: null, mode: "unknown" }),
    (error: unknown) => {
      assert.ok(error instanceof GroupError);
      assert.equal(error.code, "invalid_settings");
      assert.match(error.message, /has no mode option/u);
      assert.deepEqual(error.details, { field: "defaults", agentId: agentIds.claude });
      return true;
    },
  );

  betaMode.disabled = true;
  assert.equal((await service.catalog(groupId, "claude")).modes?.find((item) => item.id === "beta")?.disabled, true);
  assert.deepEqual(service.snapshot(groupId).group.settings.claude, selected);
  assert.deepEqual((await GroupStore.open(path.join(directory, "data"))).get(groupId)?.agents.claude?.settings, selected);

  await assert.rejects(service.setAgentSettings(groupId, "claude", selected), { code: "invalid_settings" });
  await assert.rejects(service.setDefaultSettings(agentIds.claude, selected), (error: unknown) => {
    assert.ok(error instanceof GroupError);
    assert.equal(error.code, "invalid_settings");
    assert.deepEqual(error.details, { field: "defaults", agentId: agentIds.claude });
    return true;
  });
  assert.deepEqual(store.get(groupId)?.agents.claude?.settings, selected);
  assert.deepEqual(settings.get().agents.find((agent) => agent.id === agentIds.claude)?.defaults, selected);

  await service.setAgentSettings(groupId, "claude", { ...selected, mode: "plan" });
  assert.deepEqual(store.get(groupId)?.agents.claude?.settings, { ...selected, mode: "plan" });
  await service.setDefaultSettings(agentIds.claude, { ...selected, mode: null });
  assert.deepEqual(settings.get().agents.find((agent) => agent.id === agentIds.claude)?.defaults, { ...selected, mode: null });
});
