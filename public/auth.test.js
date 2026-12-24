import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("./app.js", import.meta.url), "utf8");
const connectSource = source.slice(
  source.indexOf("async function connect("),
  source.indexOf("function scheduleReconnect("),
);

function harness(fetch, search = "") {
  const sockets = [];
  const actions = [];
  const context = vm.createContext({
    attachmentController: { clear() {}, flushQueued() {} },
    t: (key) => key,
    fetch,
    URL,
    URLSearchParams,
    location: {
      protocol: "https:",
      host: "example.com",
      origin: "https://example.com",
      search,
      replace: (href) => actions.push(["redirect", href]),
    },
    state: {
      generation: 0,
      historyRequestNumber: 0,
      hasAuthenticatedOnce: false,
      connecting: false,
      lastSessionRefreshAt: Date.now(),
      lastSocketActivityAt: Date.now(),
      reconnectTimer: null,
      reconnectAllowed: true,
      authenticated: false,
      socket: null,
      currentGroupId: null,
      groups: new Map(),
    },
    elements: {
      tokenInput: { value: "credential" },
      loginStatus: { textContent: "" },
      connectButton: { disabled: false },
    },
    clearTimeout() {},
    rejectPending() {},
    showLogin: () => actions.push(["login"]),
    showApp: () => actions.push(["app"]),
    setConnectionStatus() {},
    errorMessage: (error) => error.message,
    scheduleReconnect() {},
    loadAppState: async () => {},
    request: async () => {},
    closeGroup() {},
    openGroup: async () => {},
    handleSocketMessage() {},
    renderComposer() {},
    WebSocket: class {
      listeners = {};
      readyState = 1;
      static OPEN = 1;
      static CLOSING = 2;
      constructor(url) {
        this.url = url;
        sockets.push(this);
      }
      addEventListener(name, listener) { this.listeners[name] = listener; }
      close() {}
    },
  });
  context.setLoginStatus = (text) => { context.elements.loginStatus.textContent = text; };
  vm.runInContext(connectSource, context);
  return { context, sockets, actions };
}

test("successful login returns only to a same-origin viewer", async () => {
  for (const target of [
    "/view?path=%2Fprojects%2Fdemo%2Fnote.md",
    "https://attacker.example/view?path=note.md",
    "//attacker.example/view?path=note.md",
  ]) {
    const { context, actions } = harness(
      async () => new Response("{}"),
      `?${new URLSearchParams({ returnTo: target })}`,
    );
    await context.connect();
    assert.equal(
      actions.some(([action]) => action === "redirect"),
      target.startsWith("/view?"),
    );
  }
});


test("authenticated reconnect builds the socket without a session HTTP request", async () => {
  let calls = 0;
  const h = harness(async () => { calls++; return new Response("{}"); });
  h.context.state.hasAuthenticatedOnce = true;
  await h.context.connect();
  assert.equal(calls, 0);
  assert.equal(h.sockets.length, 1);
  await h.sockets[0].listeners.open();
  assert.equal(calls, 0);
});

test("a skipped-auth socket closing before open checks for an expired login", async () => {
  const h = harness(async () => new Response("{}", { status: 401 }));
  h.context.state.hasAuthenticatedOnce = true;
  await h.context.connect();
  await h.sockets[0].listeners.close();
  assert.equal(h.context.state.reconnectAllowed, false);
  assert.equal(h.context.state.hasAuthenticatedOnce, false);
  assert.ok(h.actions.some(([action]) => action === "login"));
});

test("six-hour renewal runs after open and a late 401 cannot log out a newer connection", async () => {
  let finish;
  const h = harness(() => new Promise((resolve) => { finish = resolve; }));
  h.context.state.hasAuthenticatedOnce = true;
  h.context.state.lastSessionRefreshAt = Date.now() - 6 * 60 * 60_000;
  await h.context.connect();
  const opening = h.sockets[0].listeners.open();
  assert.equal(typeof finish, "function");
  h.context.state.generation++;
  finish(new Response("{}", { status: 401 }));
  await opening;
  assert.equal(h.context.state.reconnectAllowed, true);
});

test("initialization starts metadata and group restoration together and always releases global events", async () => {
  const h = harness(async () => new Response("{}"));
  const calls = [];
  let finish;
  h.context.state.currentGroupId = "g";
  h.context.loadAppState = () => { calls.push("metadata"); return new Promise((resolve) => { finish = resolve; }); };
  h.context.openGroup = async (_id, options) => { calls.push("subscribe"); await options.beforeApply; throw new Error("archived"); };
  h.context.request = async (type) => { calls.push(type); };
  await h.context.connect();
  const opening = h.sockets[0].listeners.open();
  assert.deepEqual(calls, ["metadata", "subscribe"]);
  finish();
  await opening;
  assert.equal(calls.at(-1), "connection.ready");
});

test("foreground recovery deduplicates probes and rebuilds the socket after a failed probe", async () => {
  const h = harness(async () => new Response("{}"));
  await h.context.connect();
  await h.sockets[0].listeners.open();
  h.context.state.lastSocketActivityAt = Date.now() - 5000;
  let fail;
  let probes = 0;
  h.context.request = (type, _fields, timeout) => {
    assert.equal(type, "connection.ping");
    assert.equal(timeout, 4000);
    probes++;
    return new Promise((_resolve, reject) => { fail = reject; });
  };
  const pending = h.context.recoverForegroundConnection();
  await h.context.recoverForegroundConnection();
  assert.equal(probes, 1);
  fail(new Error("timeout"));
  await pending;
  assert.equal(h.sockets.length, 2);
});

test("foreground recovery connects immediately while a connection in progress is reused", async () => {
  const h = harness(async () => new Response("{}"));
  await h.context.recoverForegroundConnection();
  await h.context.recoverForegroundConnection();
  assert.equal(h.sockets.length, 1);
});


test("queued uploads resume only after restoration and do not block connection.ready", async () => {
  const h = harness(async () => new Response("{}"));
  let restored = false;
  let flushes = 0;
  let ready = false;
  h.context.openGroup = async () => { restored = true; };
  h.context.state.currentGroupId = "g";
  h.context.attachmentController.flushQueued = () => {
    assert.equal(restored, true);
    flushes++;
    return new Promise(() => {});
  };
  h.context.request = async (type) => { if (type === "connection.ready") ready = true; };
  await h.context.connect();
  await h.sockets[0].listeners.open();
  assert.equal(flushes, 1);
  assert.equal(ready, true);
});

test("reconnecting marks the context offline before rejecting pending attachment tickets", async () => {
  const h = harness(async () => new Response("{}"));
  h.context.state.authenticated = true;
  h.context.rejectPending = () => { assert.equal(h.context.state.authenticated, false); };
  await h.context.connect();
});
