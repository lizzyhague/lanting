import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("./app.js", import.meta.url), "utf8");
function section(start, end) { return source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start))); }
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
class Element {
  children = [];
  className = "";
  scrollTop = 0;
  parent = null;
  get scrollHeight() { return this.children.length * 20; }
  append(...items) { for (const item of items) { item.parent = this; this.children.push(item); } }
  prepend(...items) { for (const item of items) item.parent = this; this.children.unshift(...items); }
  replaceChildren(...items) { this.children = []; this.append(...items); }
  querySelector(name) { return this.children.find((item) => `.${item.className}` === name); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((item) => item !== this); }
  addEventListener() {}
}
function entry(seq, from = { role: "host" }, text = String(seq)) { return { seq, from, text }; }
function snapshot(id = "a") {
  return { group: { id, directory: "demo", callOrder: [], usageAgent: "ai" }, transcript: [entry(41)],
    hasMore: true, oldestSeq: 41, remainingCount: 40, lastReplyAtByAgent: { ai: "earlier" },
    round: { speaking: "ai", text: "initial", activities: [] }, compaction: null, approvals: [], usage: null };
}
function harness(t) {
  const sent = [];
  const notices = [];
  const container = new Element();
  const timeline = new Element();
  Object.defineProperty(timeline, "scrollHeight", { get: () => container.scrollHeight });
  const state = { generation: 1, groupOpenNumber: 0, historyRequestNumber: 0, nextRequestId: 1,
    pending: new Map(), groups: new Map([["a", snapshot().group], ["b", snapshot("b").group]]),
    currentGroupId: "a", current: null, openingGroupId: null, drafts: ["draft"], socket: { readyState: 1, send: (data) => sent.push(JSON.parse(data)) } };
  const context = vm.createContext({ state, setTimeout, clearTimeout, REQUEST_TIMEOUT_MS: 1000,
    WebSocket: { OPEN: 1 }, console, t: (key) => key, localText: (_text, fallback) => fallback,
    errorMessage: (error) => error.message, showNotice: (message) => notices.push(message),
    withDeadline: (approval) => approval,
    document: { createElement: () => new Element(), getElementById: () => container },
    elements: { timeline, directorySelect: { value: "demo" }, composerStatus: {}, groupEmpty: {}, groupView: {}, groupTitle: new Element(), groupMembers: new Element() },
    entryElement: (data) => Object.assign(new Element(), { seq: data.seq }),
  });
  for (const name of ["renderGroupList", "renderHeader", "renderTimeline", "renderApprovals", "renderCallPicks", "renderComposer", "resizeComposer", "renderUsage", "renderLive", "closePopovers", "renderDrafts", "closeMobileSidebar", "openMobileSidebar", "applySettings", "brandWordmark", "appendEntry", "captureTimelineAnchor", "restoreTimelineAnchor"]) context[name] = () => {};
  context.brandWordmark = () => new Element();
  vm.runInContext([
    section("function request(", "/* ---------- Events ---------- */"),
    section("function handleEvent(", "async function loadAppState("),
    section("async function openGroup(", "/** Opening a pinned"),
    section("function closeGroup(", "function renderHeader("),
    section("function renderHistoryButton(", "function appendEntry("),
  ].join("\n"), context);
  t.after(() => context.rejectPending(new Error("test ended")));
  const respond = (request, data) => context.handleSocketMessage(JSON.stringify({ type: "response", requestId: request.requestId, ok: true, data }));
  return { context, state, sent, container, timeline, notices, respond };
}

test("restoration replays only events after the snapshot while metadata is pending", async (t) => {
  const h = harness(t);
  const metadata = deferred();
  const opening = h.context.openGroup("a", { beforeApply: metadata.promise, restoring: true });
  h.context.handleEvent({ type: "agent.text", groupId: "a", delta: "already in snapshot" });
  h.respond(h.sent[0], snapshot());
  h.context.handleEvent({ type: "agent.text", groupId: "a", delta: " newer" });
  h.context.handleEvent({ type: "approval.requested", approval: { groupId: "a", approvalId: "p" } });
  h.context.handleEvent({ type: "usage.updated", groupId: "a", agent: "ai", usage: { status: "ok" } });
  metadata.resolve();
  await opening;
  assert.equal(h.state.current.round.text, "initial newer");
  assert.equal(h.state.current.approvals.size, 1);
  assert.equal(h.state.current.usage.status, "ok");
  h.context.handleEvent({ type: "approval.settled", approval: { groupId: "a", approvalId: "p" } });
  const final = { ...entry(42, { role: "agent", agent: "ai" }), status: "completed", at: "latest" };
  h.context.handleEvent({ type: "entry.appended", groupId: "a", entry: final });
  h.context.handleEvent({ type: "entry.appended", groupId: "a", entry: final });
  assert.equal(h.state.current.approvals.size, 0);
  assert.equal(h.state.current.transcript.length, 2);
  assert.equal(h.state.current.lastReplyAtByAgent.ai, "latest");
  assert.deepEqual(h.state.drafts, ["draft"]);
});

test("late subscriptions cannot replace a newer group or reopen a closed group", async (t) => {
  const h = harness(t);
  const old = h.context.openGroup("a");
  const newer = h.context.openGroup("b");
  const requests = h.sent.filter((request) => request.type === "group.subscribe");
  h.respond(requests[1], snapshot("b"));
  await newer;
  h.respond(requests[0], snapshot("a"));
  await old;
  assert.equal(h.state.currentGroupId, "b");
  const pending = h.context.openGroup("a");
  const request = h.sent.at(-1);
  h.context.closeGroup();
  h.respond(request, snapshot("a"));
  await pending;
  assert.equal(h.state.current, null);
});

test("restoring a group archived in metadata closes it and discards buffered events", async (t) => {
  const h = harness(t);
  const metadata = deferred();
  const opening = h.context.openGroup("a", { beforeApply: metadata.promise, restoring: true });
  h.respond(h.sent[0], snapshot());
  h.state.groups.get("a").archived = true;
  h.context.handleEvent({ type: "agent.text", groupId: "a", delta: "late" });
  metadata.resolve();
  await opening;
  assert.equal(h.state.current, null);
  assert.equal(h.state.restoringGroup, null);
});

test("history prepends without duplicates, preserves scroll position and allows retry", async (t) => {
  const h = harness(t);
  h.state.current = { ...snapshot(), loadingHistory: false };
  h.container.append(Object.assign(new Element(), { seq: 41 }));
  h.context.renderHistoryButton();
  h.timeline.scrollTop = 7;
  const height = h.timeline.scrollHeight;
  const loading = h.context.loadEarlierHistory();
  await h.context.loadEarlierHistory();
  assert.equal(h.sent.length, 1);
  h.respond(h.sent[0], { entries: [entry(39), entry(40), entry(41)], hasMore: true, remainingCount: 38, oldestSeq: 39 });
  await loading;
  assert.deepEqual(Array.from(h.state.current.transcript, (item) => item.seq), [39, 40, 41]);
  assert.equal(h.timeline.scrollTop, 7 + h.timeline.scrollHeight - height);
  const failed = h.context.loadEarlierHistory();
  h.context.handleSocketMessage(JSON.stringify({ type: "response", requestId: h.sent.at(-1).requestId, ok: false, error: { message: "failed" } }));
  await failed;
  assert.equal(h.state.current.loadingHistory, false);
  assert.deepEqual(h.notices, ["failed"]);
});

for (const change of ["generation", "snapshot"]) {
  test(`history ignores a late response after changing ${change}`, async (t) => {
    const h = harness(t);
    h.state.current = { ...snapshot(), loadingHistory: false };
    const loading = h.context.loadEarlierHistory();
    if (change === "generation") h.state.generation++;
    else h.state.current = { ...snapshot("b"), loadingHistory: false };
    h.respond(h.sent[0], { entries: [entry(1)], hasMore: false, oldestSeq: 1, remainingCount: 0 });
    await loading;
    assert.equal(h.state.current.transcript[0].seq, 41);
  });
}
