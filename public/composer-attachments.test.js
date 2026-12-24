import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import "./i18n.test-support.js";

import {
  createComposerAttachmentsController,
} from "./composer-attachments.js";

class FakeElement {
  constructor(tagName = "div") {
    this.tagName = tagName;
    this.children = [];
    this.dataset = {};
    this.files = [];
    this.hidden = false;
    this.listeners = new Map();
    this.value = "";
  }

  addEventListener(name, listener) {
    this.listeners.set(name, listener);
  }

  append(...children) {
    this.children.push(...children);
  }

  replaceChildren(...children) {
    this.children = children;
  }

  setAttribute(name, value) {
    this[name] = value;
  }

  click() {
    this.clicked = true;
  }
}

test("attachments selected offline queue and resume after authentication", async (t) => {
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  t.after(() => {
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
    globalThis.fetch = originalFetch;
  });

  globalThis.document = { createElement: (tagName) => new FakeElement(tagName) };
  const input = new FakeElement("input");
  const list = new FakeElement();
  const requests = [];
  let changes = 0;
  const current = {
    authenticated: false,
    groupId: "group-1",
    canSend: true,
    busy: false,
    commandBusy: false,
    modelPickerBusy: false,
  };
  globalThis.fetch = async (url, options) => {
    assert.equal(url, "/attachments/upload");
    assert.equal(options.headers["x-upload-ticket"], "ticket-1");
    return {
      ok: true,
      json: async () => ({
        attachment: {
          id: "attachment-1",
          originalName: "note.txt",
          size: 4,
          kind: "file",
        },
      }),
    };
  };
  const controller = createComposerAttachmentsController({
    input,
    list,
    request: async (method, payload) => {
      requests.push({ method, payload });
      return { ticket: "ticket-1" };
    },
    context: () => current,
    onWarning() {},
    onChange: () => changes++,
    errorMessage: (error) => error.message,
  });

  input.files = [{ name: "note.txt", size: 4, type: "text/plain" }];
  input.value = "selected";
  input.listeners.get("change")();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(input.value, "");
  assert.equal(controller.active, true);
  assert.equal(controller.hasUnfinished(), true);
  assert.equal(controller.ready().length, 0);
  assert.equal(requests.length, 0);
  assert.equal(list.children[0].dataset.status, "queued");

  current.authenticated = true;
  await controller.flushQueued();

  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, "attachment.ticket");
  assert.deepEqual(requests[0].payload, {
    groupId: "group-1",
    originalName: "note.txt",
    declaredMime: "text/plain",
    expectedSize: 4,
  });
  assert.equal(controller.hasUnfinished(), false);
  assert.equal(controller.ready()[0].id, "attachment-1");
  assert.equal(list.children[0].dataset.status, "ready");
  assert.ok(changes >= 4);

  controller.consumeReady();
  assert.equal(controller.active, false);
  assert.equal(list.hidden, true);
});

function inputHarness(t, options = {}) {
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  const page = new FakeElement();
  page.createElement = (tagName) => new FakeElement(tagName);
  globalThis.document = page;
  globalThis.window = new FakeElement();
  t.after(() => {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  });
  const composer = new FakeElement();
  const classes = new Set();
  composer.classList = { add: (key) => classes.add(key), remove: (key) => classes.delete(key) };
  composer.removeAttribute = (key) => { delete composer[key]; };
  composer.child = {};
  composer.contains = (node) => node === composer || node === composer.child;
  const input = new FakeElement("input");
  const messageInput = new FakeElement("textarea");
  const list = new FakeElement();
  const current = {
    authenticated: true, groupId: "group",
    canSend: true, busy: false, commandBusy: false, modelPickerBusy: false,
  };
  const requests = [];
  const warnings = [];
  const controller = createComposerAttachmentsController({
    input, list, composer, messageInput, context: () => ({ ...current }),
    request(method, payload) {
      requests.push({ method, payload });
      if (options.request) return options.request(method, payload);
      // Keep accepted uploads pending so these tests never use network I/O.
      return new Promise(() => {});
    },
    onWarning: (text) => warnings.push(text), onChange() {}, errorMessage: (error) => error.message,
  });
  function emit(element, name, data = {}) {
    const event = { prevented: false, preventDefault() { this.prevented = true; }, ...data };
    element.listeners.get(name)(event);
    return event;
  }
  const drop = (items) => emit(composer, "drop", { dataTransfer: { items } });
  return { controller, input, composer, messageInput, list, current, requests, warnings, classes, page, emit, drop };
}
const inputFile = (name = "note.txt") => new File(["hello"], name, { type: "text/plain" });
const dragFile = (file) => ({ kind: "file", getAsFile: () => file });
const dragFolder = () => ({ kind: "file", webkitGetAsEntry: () => ({ isDirectory: true }) });

test("file drop accepts multiple files while skipping directories", (t) => {
  const h = inputHarness(t);
  h.drop([dragFile(inputFile()), dragFolder(), dragFile(inputFile("second.txt"))]);
  assert.deepEqual(h.requests.map(({ payload }) => payload.originalName), ["note.txt", "second.txt"]);
  assert.match(h.warnings[0], /不支持文件夹/);
});

test("web drops are rejected and drops elsewhere cannot navigate", (t) => {
  const h = inputHarness(t);
  assert.equal(h.drop([{ kind: "string", type: "text/uri-list" }]).prevented, true);
  assert.equal(h.requests.length, 0);
  assert.match(h.warnings[0], /不支持链接或网页内容/);
  assert.equal(h.emit(h.page, "drop").prevented, true);
});

test("paste renames screenshots with timestamps and sequence numbers but preserves other names", (t) => {
  const h = inputHarness(t);
  const image = new File(["image"], "image.png", { type: "image/png" });
  const event = h.emit(h.messageInput, "paste", { clipboardData: { files: [image, image, inputFile()] } });
  assert.equal(event.prevented, true);
  assert.match(h.requests[0].payload.originalName, /^screenshot-\d{8}-\d{6}-1\.png$/);
  assert.match(h.requests[1].payload.originalName, /-2\.png$/);
  assert.equal(h.requests[2].payload.originalName, "note.txt");
});

test("plain text paste retains default behavior", (t) => {
  const h = inputHarness(t);
  assert.equal(h.emit(h.messageInput, "paste", { clipboardData: { files: [] } }).prevented, false);
  assert.equal(h.requests.length, 0);
});

test("picker, drop and paste share count limits and full drafts still warn on drop and paste", (t) => {
  for (const entry of ["picker", "drop", "paste"]) {
    const h = inputHarness(t);
    h.controller.replace(Array.from({ length: 99 }, (_, index) => ({ id: String(index), status: "ready" })));
    const files = [inputFile(), inputFile("second.txt")];
    if (entry === "picker") { h.input.files = files; h.emit(h.input, "change"); }
    if (entry === "drop") h.drop(files.map(dragFile));
    if (entry === "paste") h.emit(h.messageInput, "paste", { clipboardData: { files } });
    assert.equal(h.list.children.length, 100);
    assert.equal(h.requests.length, 1);
    assert.equal(h.controller.canChoose(), false);
    assert.match(h.warnings[0], /100/);
    h.drop([dragFolder(), dragFile(inputFile())]);
    assert.equal(h.requests.length, 1);
    assert.match(h.warnings.at(-1), /100/);
    assert.match(h.warnings.at(-1), /不支持文件夹/);
    assert.equal(h.emit(h.messageInput, "paste", { clipboardData: { files } }).prevented, true);
    assert.match(h.warnings.at(-1), /100/);
  }
});

test("unavailable contexts block file input without interfering with text paste", (t) => {
  for (const field of ["groupId"]) {
    const h = inputHarness(t);
    h.current[field] = null;
    h.emit(h.composer, "dragover", { dataTransfer: { types: ["Files"] } });
    h.drop([dragFile(inputFile())]);
    const paste = h.emit(h.messageInput, "paste", { clipboardData: { files: [inputFile()] } });
    assert.equal(h.classes.size, 0);
    assert.equal(h.requests.length, 0);
    assert.equal(paste.prevented, false);
  }
});

test("drag highlight survives child transitions and clears on leave or cancellation", (t) => {
  const h = inputHarness(t);
  const enter = () => h.emit(h.composer, "dragover", { dataTransfer: { types: ["Files"] } });
  enter();
  assert.ok(h.classes.has("file-drag-over"));
  h.emit(h.composer, "dragleave", { relatedTarget: h.composer.child });
  assert.ok(h.classes.has("file-drag-over"));
  h.emit(h.composer, "dragleave", { relatedTarget: null });
  assert.equal(h.classes.size, 0);
  enter();
  h.emit(h.page, "dragend");
  assert.equal(h.classes.size, 0);
});

test("oversized dropped files fail locally before requesting a ticket", (t) => {
  const h = inputHarness(t);
  h.drop([dragFile({ name: "big.bin", size: 25 * 1_048_576 + 1 })]);
  assert.equal(h.requests.length, 0);
  assert.equal(h.list.children[0].dataset.status, "failed");
});

const flush = () => new Promise((resolve) => setImmediate(resolve));

function mockUpload(t, implementation) {
  const previous = globalThis.fetch;
  globalThis.fetch = implementation;
  t.after(() => { globalThis.fetch = previous; });
}
const uploaded = () => ({
  ok: true,
  json: async () => ({ attachment: { id: "uploaded", originalName: "note.txt", size: 5 } }),
});

test("ticket interruption queues the retained file and retries after reconnect", async (t) => {
  let rejectTicket;
  let interrupted = true;
  const h = inputHarness(t, { request: () => interrupted
    ? new Promise((_resolve, reject) => { rejectTicket = reject; })
    : Promise.resolve({ ticket: "retry-ticket" }) });
  const file = inputFile();
  h.drop([dragFile(file)]);
  h.current.authenticated = false;
  rejectTicket(new Error("connection lost"));
  await flush();
  assert.equal(h.list.children[0].dataset.status, "queued");
  assert.equal(h.controller.hasUnfinished(), true);
  mockUpload(t, async (_url, options) => {
    assert.equal(options.body, file);
    assert.equal(options.cache, "no-store");
    assert.equal(options.headers["content-type"], "application/octet-stream");
    return uploaded();
  });
  interrupted = false;
  h.current.authenticated = true;
  await h.controller.flushQueued();
  assert.equal(h.controller.ready().length, 1);
  assert.equal(h.controller.hasUnfinished(), false);
});

test("upload interruption queues the file and resumes with a fresh ticket", async (t) => {
  let failUpload;
  const h = inputHarness(t, { request: async () => ({ ticket: "ticket" }) });
  mockUpload(t, () => new Promise((_resolve, reject) => { failUpload = reject; }));
  h.drop([dragFile(inputFile())]);
  await flush();
  assert.equal(h.list.children[0].dataset.status, "uploading");
  h.current.authenticated = false;
  failUpload(new TypeError("offline"));
  await flush();
  assert.equal(h.list.children[0].dataset.status, "queued");
  globalThis.fetch = async () => uploaded();
  h.current.authenticated = true;
  await h.controller.flushQueued();
  assert.equal(h.requests.length, 2);
  assert.equal(h.controller.ready().length, 1);
});

test("ordinary upload failures retain the file and expose a working retry action", async (t) => {
  const h = inputHarness(t, { request: async () => ({ ticket: "ticket" }) });
  const file = inputFile();
  mockUpload(t, async () => ({ ok: false, json: async () => ({ error: { message: "try again" } }) }));
  h.drop([dragFile(file)]);
  await flush();
  const item = h.list.children[0];
  assert.equal(item.dataset.status, "failed");
  assert.equal(item.children[1].textContent, "try again");
  assert.equal(h.controller.hasUnfinished(), false);
  const retry = item.children[2].children[0];
  assert.equal(retry.className, "quiet attachment-retry");
  globalThis.fetch = async (_url, options) => { assert.equal(options.body, file); return uploaded(); };
  retry.listeners.get("click")();
  await flush();
  assert.equal(h.controller.ready().length, 1);
  assert.equal(h.controller.ready()[0].file, null);
});

test("oversized attachments have only a remove action", (t) => {
  const h = inputHarness(t);
  h.drop([dragFile({ name: "big.bin", size: 25 * 1_048_576 + 1 })]);
  const actions = h.list.children[0].children[2].children;
  assert.equal(actions.length, 1);
  assert.equal(actions[0].className, "quiet attachment-remove");
});

test("queued attachments cannot resume in a different group", async (t) => {
  const h = inputHarness(t);
  h.current.authenticated = false;
  h.drop([dragFile(inputFile())]);
  h.current.groupId = "another-group";
  h.current.authenticated = true;
  await h.controller.flushQueued();
  assert.equal(h.requests.length, 0);
  assert.equal(h.list.children[0].dataset.status, "failed");
  assert.equal(h.list.children[0].children[2].children.length, 1);
});

test("clearing or removing an attachment aborts its in-flight upload", async (t) => {
  for (const action of ["clear", "remove"]) {
    const h = inputHarness(t, { request: async () => ({ ticket: "ticket" }) });
    let signal;
    mockUpload(t, (_url, options) => new Promise((_resolve, reject) => {
      signal = options.signal;
      signal.addEventListener("abort", () => reject(new DOMException("cancelled", "AbortError")));
    }));
    h.drop([dragFile(inputFile())]);
    await flush();
    if (action === "clear") h.controller.clear();
    else h.list.children[0].children[2].children[0].listeners.get("click")();
    assert.equal(signal.aborted, true);
    await flush();
    assert.equal(h.controller.active, false);
    assert.equal(h.controller.hasUnfinished(), false);
    assert.equal(h.list.hidden, true);
  }
});

test("group changes while requesting a ticket prevent uploading to another group", async (t) => {
  let resolveTicket;
  const h = inputHarness(t, { request: () => new Promise((resolve) => { resolveTicket = resolve; }) });
  mockUpload(t, () => { assert.fail("must not upload after switching groups"); });
  h.drop([dragFile(inputFile())]);
  h.current.groupId = "another-group";
  resolveTicket({ ticket: "old-ticket" });
  await flush();
  assert.equal(h.list.children[0].dataset.status, "failed");
  assert.equal(h.controller.ready().length, 0);
});

test("offline drop and paste accept attachments while the group is busy or sending", (t) => {
  const h = inputHarness(t);
  Object.assign(h.current, { authenticated: false, busy: true, sending: true, canSend: false });
  assert.equal(h.controller.canChoose(), true);
  h.drop([dragFile(inputFile())]);
  const paste = h.emit(h.messageInput, "paste", { clipboardData: { files: [inputFile("other.txt")] } });
  assert.equal(paste.prevented, true);
  assert.equal(h.list.children.length, 2);
  assert.ok(h.list.children.every((item) => item.dataset.status === "queued"));
  assert.equal(h.requests.length, 0);
});


const appSource = await readFile(new URL("./app.js", import.meta.url), "utf8");
const sendSource = appSource.slice(appSource.indexOf("async function send("), appSource.indexOf("async function interrupt("));

for (const result of ["success", "failure", "failure-after-switch"]) {
  test(`sending consumes only the submitted attachments: ${result}`, async (t) => {
    const h = inputHarness(t);
    h.controller.replace([{ id: "submitted", status: "ready", originalName: "submitted.txt", size: 5 }]);
    let resolveSend;
    let rejectSend;
    const state = { current: { group: { id: "group" } }, currentGroupId: "group", callOrder: ["ai"] };
    const context = vm.createContext({
      state,
      attachmentController: h.controller,
      elements: { messageInput: { value: "message" }, taskButton: { dataset: { action: "send" }, disabled: false }, composerStatus: {} },
      renderComposer() {}, resizeComposer() {}, errorMessage: (error) => error.message,
      request(type, payload) {
        assert.equal(type, "round.start");
        assert.deepEqual(Array.from(payload.attachmentIds), ["submitted"]);
        return new Promise((resolve, reject) => { resolveSend = resolve; rejectSend = reject; });
      },
    });
    vm.runInContext(sendSource, context);
    const sending = context.send();
    assert.equal(h.controller.active, false);
    h.controller.replace([{ id: "next-message", status: "ready", originalName: "next.txt", size: 4 }]);
    if (result === "success") resolveSend();
    else {
      if (result === "failure-after-switch") state.currentGroupId = "another-group";
      rejectSend(new Error("failed"));
    }
    await sending;
    assert.deepEqual(h.controller.ready().map((attachment) => attachment.id),
      result === "failure" ? ["submitted", "next-message"] : ["next-message"]);
  });
}
