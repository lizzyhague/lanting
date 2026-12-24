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
  height = 20;
  scrollTop = 0;
  parent = null;
  get scrollHeight() { return this.children.reduce((height, item) => height + item.height, 0); }
  mutate(change) {
    const anchor = this.beforeChange?.();
    change();
    this.afterChange?.(anchor);
  }
  append(...items) { this.mutate(() => { for (const item of items) { item.parent = this; this.children.push(item); } }); }
  prepend(...items) { this.mutate(() => { for (const item of items) item.parent = this; this.children.unshift(...items); }); }
  replaceChildren(...items) { this.mutate(() => { this.children = []; this.append(...items); }); }
  querySelector(name) { return this.children.find((item) => `.${item.className}` === name); }
  remove() {
    const parent = this.parent;
    if (parent) parent.mutate(() => { parent.children = parent.children.filter((item) => item !== this); this.parent = null; });
  }
  addEventListener() {}
}
function entry(seq, from = { role: "host" }, text = String(seq)) { return { seq, from, text }; }
function snapshot(id = "a") {
  return { group: { id, directory: "demo", callOrder: [], usageAgent: "ai" }, transcript: [entry(41)],
    hasMore: true, oldestSeq: 41, remainingCount: 40, lastReplyAtByAgent: { ai: "earlier" },
    round: { speaking: "ai", text: "initial", activities: [] }, compaction: null, approvals: [], usage: null };
}
function harness(t, { nativeAnchoring = false, smooth = false } = {}) {
  const sent = [];
  const notices = [];
  const container = new Element();
  const timeline = new Element();
  let top = 0;
  let pendingScroll;
  let live = null;
  timeline.clientHeight = 40;
  Object.defineProperties(timeline, {
    scrollHeight: { get: () => container.scrollHeight + (live?.height ?? 0) },
    scrollTop: {
      get: () => top,
      set: (value) => { if (smooth) pendingScroll = value; else top = value; },
    },
  });
  timeline.getBoundingClientRect = () => ({ top: 100, bottom: 100 + timeline.clientHeight });
  timeline.querySelectorAll = () => [...container.children.filter((node) => node.seq !== undefined), ...(live ? [live] : [])];
  timeline.contains = (node) => container.children.includes(node) || node === live;
  timeline.scrollTo = (options) => { assert.equal(options.behavior, "instant"); top = options.top; pendingScroll = undefined; };
  const visible = () => {
    const node = timeline.querySelectorAll().find((item) => {
      const rect = item.getBoundingClientRect();
      return rect.height > 0 && rect.bottom > 100 && rect.top < 100 + timeline.clientHeight;
    });
    return node ? { node, offset: node.getBoundingClientRect().top } : null;
  };
  container.beforeChange = () => nativeAnchoring ? visible() : null;
  container.afterChange = (anchor) => {
    if (anchor && timeline.contains(anchor.node)) top += anchor.node.getBoundingClientRect().top - anchor.offset;
  };
  const entryElement = (data) => {
    const node = Object.assign(new Element(), { seq: data.seq });
    node.getBoundingClientRect = () => {
      const offset = node === live ? container.scrollHeight
        : container.children.slice(0, container.children.indexOf(node)).reduce((height, item) => height + item.height, 0);
      return { top: 100 + offset - top, bottom: 100 + offset - top + node.height, height: node.height };
    };
    return node;
  };
  const state = { generation: 1, groupOpenNumber: 0, historyRequestNumber: 0, nextRequestId: 1,
    pending: new Map(), groups: new Map([["a", snapshot().group], ["b", snapshot("b").group]]),
    currentGroupId: "a", current: null, openingGroupId: null, socket: { readyState: 1, send: (data) => sent.push(JSON.parse(data)) } };
  let attachmentClears = 0;
  const context = vm.createContext({ attachmentController: { clear() { attachmentClears++; } }, state, setTimeout, clearTimeout, REQUEST_TIMEOUT_MS: 1000,
    WebSocket: { OPEN: 1 }, console, t: (key) => key, localText: (_text, fallback) => fallback,
    errorMessage: (error) => error.message, showNotice: (message) => notices.push(message),
    withDeadline: (approval) => approval,
    document: { createElement: () => {
      const node = new Element();
      Object.defineProperty(node, "textContent", { set: (value) => { node.height = value === "history.loading" ? 32 : 20; } });
      return node;
    }, getElementById: () => container },
    elements: { timeline, directorySelect: { value: "demo" }, composerStatus: {}, groupEmpty: {}, groupView: {}, groupTitle: new Element(), groupMembers: new Element() },
    entryElement,
  });
  for (const name of ["renderGroupList", "renderHeader", "renderTimeline", "renderApprovals", "renderCallPicks", "renderComposer", "resizeComposer", "renderUsage", "renderLive", "closePopovers", "closeMobileSidebar", "openMobileSidebar", "applySettings", "brandWordmark", "appendEntry", "captureTimelineAnchor", "restoreTimelineAnchor"]) context[name] = () => {};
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
  return { context, state, sent, container, timeline, notices, respond, visible, entryElement,
    scroll: (value) => { top = value; },
    get attachmentClears() { return attachmentClears; },
    get pendingScroll() { return pendingScroll; },
    addLive() { live = entryElement({}); live.height = 120; return live; },
  };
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
  assert.equal(h.attachmentClears, 0);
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
  assert.equal(h.attachmentClears, 1);
  const pending = h.context.openGroup("a");
  const request = h.sent.at(-1);
  h.context.closeGroup();
  h.respond(request, snapshot("a"));
  await pending;
  assert.equal(h.state.current, null);
  assert.equal(h.attachmentClears, 2);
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
  h.container.append(h.entryElement(entry(41)));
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

function prepareHistory(h) {
  h.state.current = { ...snapshot(), transcript: Array.from({ length: 6 }, (_, i) => entry(41 + i)), loadingHistory: false };
  h.container.append(...h.state.current.transcript.map(h.entryElement));
  h.context.renderHistoryButton();
  h.scroll(7);
}

for (const nativeAnchoring of [false, true]) {
  for (const smooth of [false, true]) {
    test(`history keeps the visible entry fixed (browser anchoring ${nativeAnchoring}, smooth ${smooth})`, async (t) => {
      const h = harness(t, { nativeAnchoring, smooth });
      prepareHistory(h);
      const before = h.visible();
      const loading = h.context.loadEarlierHistory();
      assert.equal(before.node.getBoundingClientRect().top, before.offset, "loading label must not move the entry");
      h.respond(h.sent[0], { entries: [entry(39), entry(40)], hasMore: true, remainingCount: 38, oldestSeq: 39 });
      await loading;
      assert.equal(before.node.getBoundingClientRect().top, before.offset);
      assert.equal(h.pendingScroll, undefined, "history correction must not animate");
      assert.equal(h.state.current.loadingHistory, false);
    });
  }
}

test("history preserves the current reading position after scrolling and receiving a new entry while waiting", async (t) => {
  const h = harness(t, { nativeAnchoring: true, smooth: true });
  prepareHistory(h);
  const loading = h.context.loadEarlierHistory();
  h.scroll(65);
  h.state.current.transcript.push(entry(47));
  h.container.append(h.entryElement(entry(47)));
  const before = h.visible();
  assert.ok(before.offset < 100);
  h.respond(h.sent[0], { entries: [entry(39), entry(40)], hasMore: true, remainingCount: 38, oldestSeq: 39 });
  await loading;
  assert.equal(before.node.getBoundingClientRect().top, before.offset);
  assert.equal(h.pendingScroll, undefined);
  assert.equal(h.state.current.transcript.at(-1).seq, 47);
});

test("loading the last page preserves the visible entry when the history button disappears", async (t) => {
  const h = harness(t, { nativeAnchoring: true, smooth: true });
  prepareHistory(h);
  const before = h.visible();
  const loading = h.context.loadEarlierHistory();
  h.respond(h.sent[0], { entries: [entry(39), entry(40)], hasMore: false, remainingCount: 0, oldestSeq: 39 });
  await loading;
  assert.equal(before.node.getBoundingClientRect().top, before.offset);
  assert.equal(h.container.querySelector(".load-more-history"), undefined);
  assert.equal(h.pendingScroll, undefined);
});

test("history ignores zero-height entries when capturing the visible position", async (t) => {
  const h = harness(t, { smooth: true });
  prepareHistory(h);
  h.container.children.find((node) => node.seq === 41).height = 0;
  const before = h.visible();
  assert.equal(before.node.seq, 42);
  const loading = h.context.loadEarlierHistory();
  h.respond(h.sent[0], { entries: [entry(40)], hasMore: true, remainingCount: 39, oldestSeq: 40 });
  await loading;
  assert.equal(before.node.getBoundingClientRect().top, before.offset);
});

test("history preserves a visible live reply near the bottom without a saved entry in view", async (t) => {
  const h = harness(t, { nativeAnchoring: true, smooth: true });
  prepareHistory(h);
  const live = h.addLive();
  h.scroll(h.timeline.scrollHeight - h.timeline.clientHeight);
  const before = h.visible();
  assert.equal(before.node, live);
  const loading = h.context.loadEarlierHistory();
  h.respond(h.sent[0], { entries: [entry(40)], hasMore: true, remainingCount: 39, oldestSeq: 40 });
  await loading;
  assert.equal(live.getBoundingClientRect().top, before.offset);
  assert.equal(h.pendingScroll, undefined);
});

test("history with no visible entry preserves the scroll offset without animation", async (t) => {
  const h = harness(t, { smooth: true });
  h.state.current = { ...snapshot(), loadingHistory: false };
  h.context.renderHistoryButton();
  const loading = h.context.loadEarlierHistory();
  h.respond(h.sent[0], { entries: [entry(40)], hasMore: true, remainingCount: 39, oldestSeq: 40 });
  await loading;
  assert.equal(h.timeline.scrollTop, 0);
  assert.equal(h.pendingScroll, undefined);
});

test("a failed history request preserves the visible entry and leaves the button retryable", async (t) => {
  const h = harness(t, { nativeAnchoring: true, smooth: true });
  prepareHistory(h);
  const before = h.visible();
  const failed = h.context.loadEarlierHistory();
  h.context.handleSocketMessage(JSON.stringify({ type: "response", requestId: h.sent[0].requestId, ok: false, error: { message: "offline" } }));
  await failed;
  assert.equal(before.node.getBoundingClientRect().top, before.offset);
  assert.equal(h.state.current.loadingHistory, false);
  assert.deepEqual(h.notices, ["offline"]);
  const retry = h.context.loadEarlierHistory();
  h.respond(h.sent.at(-1), { entries: [entry(40)], hasMore: true, remainingCount: 39, oldestSeq: 40 });
  await retry;
  assert.equal(before.node.getBoundingClientRect().top, before.offset);
  assert.equal(h.sent.length, 2);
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
