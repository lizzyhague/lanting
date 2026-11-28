import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

import { lantingI18n, t } from "./i18n.test-support.js";

const [source, html] = await Promise.all([
  readFile(new URL("./app.js", import.meta.url), "utf8"),
  readFile(new URL("./index.html", import.meta.url), "utf8"),
]);

function section(start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `missing section ${start}`);
  return source.slice(from, to);
}

const plain = (value) => JSON.parse(JSON.stringify(value));
const flush = () => new Promise((resolve) => setImmediate(resolve));
const dataKey = (attribute) => attribute.slice(5).replace(/-([a-z])/gu, (_, letter) => letter.toUpperCase());

class FakeElement {
  constructor(document, tag = "div") {
    this.document = document;
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.dataset = {};
    this.attributes = {};
    this.listeners = {};
    this.textContent = "";
    this.hidden = false;
    this.disabled = false;
    this.tabIndex = 0;
    this.className = "";
    this.value = "";
    this.classList = { add() {} };
  }
  append(...children) {
    for (const child of children) {
      child.parent = this;
      this.children.push(child);
    }
  }
  replaceChildren(...children) {
    if (this.contains(this.document.activeElement)) this.document.activeElement = null;
    for (const child of this.children) child.parent = null;
    this.children = [];
    this.append(...children);
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name.startsWith("data-")) this.dataset[dataKey(name)] = String(value);
    if (name === "class") this.className = value;
    if (name === "hidden") this.hidden = true;
    if (name === "tabindex") this.tabIndex = Number(value);
  }
  getAttribute(name) {
    return name.startsWith("data-") ? this.dataset[dataKey(name)] ?? null : this.attributes[name] ?? null;
  }
  removeAttribute(name) { delete this.attributes[name]; }
  matches(selector) {
    if (selector.startsWith(".")) return this.className.split(" ").includes(selector.slice(1));
    const attribute = /^\[([\w-]+)(?:=["']?([^"'\]]+)["']?)?\]$/u.exec(selector);
    return !!attribute && (attribute[2] === undefined
      ? this.getAttribute(attribute[1]) !== null
      : this.getAttribute(attribute[1]) === attribute[2]);
  }
  closest(selector) {
    if (this.matches(selector)) return this;
    return this.parent?.closest(selector) ?? null;
  }
  contains(element) { return this === element || this.children.some((child) => child.contains(element)); }
  querySelectorAll(selector) {
    return this.children.flatMap((child) => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  addEventListener(name, listener) { (this.listeners[name] ??= []).push(listener); }
  emit(name, fields = {}) {
    const event = { target: this, preventDefault() { this.defaultPrevented = true; }, ...fields };
    for (const listener of this.listeners[name] ?? []) listener(event);
    return event;
  }
  focus() { this.document.activeElement = this; }
  showModal() { this.open = true; }
  close() { this.open = false; }
}

function harness({ directories = ["one", "two", "three"], policy = { default: "deny", directories: {} } } = {}) {
  lantingI18n.set("zh");
  const document = { activeElement: null, createElement: (tag) => new FakeElement(document, tag) };
  const ids = new Map();
  for (const match of html.matchAll(/<([a-z][a-z0-9]*)\b[^>]*\sid="([^"]+)"[^>]*>/gu)) {
    const node = new FakeElement(document, match[1]);
    for (const attribute of match[0].matchAll(/([\w-]+)="([^"]*)"/gu)) node.setAttribute(attribute[1], attribute[2]);
    node.hidden = /\shidden(?:\s|>)/u.test(match[0]);
    ids.set(match[2], node);
  }
  const elements = {};
  // Use the same element-to-ID mapping as app.js, so a misspelled or missing markup ID fails here.
  const mapping = section("const elements = {", "const state = {");
  for (const match of mapping.matchAll(/(\w+): byId\("([^"]+)"\)/gu)) {
    assert.ok(ids.has(match[2]), match[2]);
    elements[match[1]] = ids.get(match[2]);
  }
  const tabs = [...ids.values()].filter((node) => node.getAttribute("role") === "tab");
  elements.settingsTabs.append(...tabs);
  for (const match of html.matchAll(/<button[^>]*data-export-default="([^"]+)"[^>]*>([^<]*)<\/button>/gu)) {
    const button = new FakeElement(document, "button");
    button.dataset.exportDefault = match[1];
    button.textContent = match[2];
    elements.exportDefaultOptions.append(button);
  }
  elements.infoCollaboration.hidePopover = () => { elements.infoCollaboration.popoverOpen = false; };
  const state = {
    settings: { username: "host", collaboration: "saved rules", agents: [], createMembers: [], exportPolicy: policy },
    settingsTab: "general", authenticated: true, directories,
    savingExportDefault: false, savingExportDirectories: new Set(),
    settingsErrors: new Map(), settingsNameDrafts: new Map(), expandedSettingsAgents: new Set(), settingsCatalogs: new Map(),
    openColorAgentId: null, selectedAgentId: null, current: null,
  };
  const requests = [];
  const pending = [];
  const windowListeners = {};
  const context = vm.createContext({
    elements, state, document, t,
    byId: (id) => ids.get(id),
    window: { addEventListener: (name, listener) => { windowListeners[name] = listener; } },
    closeSettingsColorPicker() { state.openColorAgentId = null; },
    loadAvailableSettingsCatalogs() {}, updateSettingsActions() {}, renderCreateForm() {}, renderGroupList() {},
    loadDisplayTimezone: () => "device", selectionBar: { relabel() {} },
    settingsCatalogKey: (id) => id,
    statusLine(text) { const node = document.createElement("p"); node.textContent = text; return node; },
    errorMessage: (error) => error.message,
    settingsAgentRow(agent) { const row = document.createElement("div"); row.dataset.agentId = agent.id; return row; },
    request(type, payload) {
      requests.push({ type, payload: plain(payload) });
      const response = Promise.withResolvers();
      pending.push(response);
      return response.promise;
    },
  });
  vm.runInContext([
    section("function applySettings(", "function renderCreateForm("),
    section("/* ---------- Settings ---------- */", "// Appearance is stored only"),
    section("// Appearance is stored only", 'elements.usernameInput.addEventListener("input"'),
    section("function settingsAgent(", "function configuredKind("),
    section("function renderSettingsDialog(", "function settingsAgentRow("),
    section("function handleEvent(", "/* ---------- App state and group creation ---------- */"),
  ].join("\n"), context);
  return { context, state, elements, tabs, ids, requests, pending, document,
    open: () => elements.settingsButton.emit("click"),
    clickTab: (name) => elements.settingsTabs.emit("click", { target: ids.get(`settings-tab-${name}`) }),
    key: (name, key) => elements.settingsTabs.emit("keydown", { target: ids.get(`settings-tab-${name}`), key }),
    row: (name) => elements.exportDirectoryList.children.find((row) => row.dataset.exportDirectory === name),
    defaultButton: (decision) => elements.exportDefaultOptions.children.find((button) => button.dataset.exportDefault === decision),
    directoryButton(name, policy) { return this.row(name).querySelectorAll("[data-export-policy]").find((button) => button.dataset.exportPolicy === policy); },
    settings: (exportPolicy) => ({ ...state.settings, exportPolicy }),
    async respond(settings) { pending.shift().resolve({ settings }); await flush(); },
    async fail(message) { pending.shift().reject(new Error(message)); await flush(); },
    setLanguage(language) { lantingI18n.set(language); windowListeners["lanting-languagechange"](); },
  };
}

function expectTab(h, selected) {
  assert.equal(h.state.settingsTab, selected);
  for (const tab of h.tabs) {
    const active = tab.dataset.settingsTab === selected;
    assert.equal(tab.getAttribute("aria-selected"), String(active));
    assert.equal(tab.tabIndex, active ? 0 : -1);
    assert.equal(h.ids.get(tab.getAttribute("aria-controls")).hidden, !active);
  }
}

test("settings markup separates general, member and export controls into three linked panels", () => {
  const h = harness();
  assert.deepEqual(h.tabs.map((tab) => tab.dataset.settingsTab), ["general", "agents", "export"]);
  for (const tab of h.tabs) {
    const panel = h.ids.get(tab.getAttribute("aria-controls"));
    assert.equal(panel.getAttribute("role"), "tabpanel");
    assert.equal(panel.getAttribute("aria-labelledby"), tab.getAttribute("id"));
  }
  const general = html.slice(html.indexOf('id="settings-panel-general"'), html.indexOf('id="settings-panel-agents"'));
  assert.ok(general.includes('id="username-form"'));
  assert.ok(general.includes('id="collaboration-form"'));
  assert.ok(!general.includes('id="settings-agent-list"'));
});

test("clicking settings tabs closes transient controls and preserves unsaved collaboration text", () => {
  const h = harness();
  h.open();
  h.elements.collaborationInput.value = "unsaved rules";
  h.state.openColorAgentId = "member";
  h.elements.infoCollaboration.popoverOpen = true;
  for (const tab of ["agents", "export", "general"]) {
    h.clickTab(tab);
    expectTab(h, tab);
    assert.equal(h.document.activeElement, h.ids.get(`settings-tab-${tab}`));
  }
  assert.equal(h.state.openColorAgentId, null);
  assert.equal(h.elements.infoCollaboration.popoverOpen, false);
  assert.equal(h.elements.collaborationInput.value, "unsaved rules");
});

test("settings tabs support wrapping arrows, Home and End with roving keyboard focus", () => {
  const h = harness();
  h.open();
  for (const [from, key, expected] of [
    ["general", "ArrowRight", "agents"], ["agents", "ArrowRight", "export"], ["export", "ArrowRight", "general"],
    ["general", "ArrowLeft", "export"], ["export", "Home", "general"], ["general", "End", "export"],
  ]) {
    const event = h.key(from, key);
    assert.equal(event.defaultPrevented, true);
    expectTab(h, expected);
    assert.equal(h.document.activeElement, h.ids.get(`settings-tab-${expected}`));
  }
  assert.equal(h.key("export", "Tab").defaultPrevented, undefined);
  expectTab(h, "export");
});

test("opening settings always returns to general and clears the previous export error", () => {
  const h = harness();
  h.open();
  h.clickTab("export");
  h.elements.exportPolicyStatus.textContent = "previous error";
  h.elements.settingsDialog.close();
  h.open();
  expectTab(h, "general");
  assert.equal(h.elements.exportPolicyStatus.textContent, "");
});

test("export settings list every current directory and distinguish inheritance from matching explicit decisions", () => {
  const h = harness({ directories: ["one", "two", "three", "__proto__", "constructor"], policy: {
    default: "deny", directories: JSON.parse('{"one":"allow","two":"deny","__proto__":"allow","stale":"deny"}'),
  } });
  h.open();
  assert.deepEqual(h.elements.exportDirectoryList.children.map((row) => row.dataset.exportDirectory), h.state.directories);
  for (const [name, selected] of [["one", "allow"], ["two", "deny"], ["three", "inherit"], ["__proto__", "allow"], ["constructor", "inherit"]]) {
    assert.equal(h.directoryButton(name, selected).getAttribute("aria-pressed"), "true");
  }
  assert.equal(h.defaultButton("deny").getAttribute("aria-pressed"), "true");
  const empty = harness({ directories: [] });
  empty.open();
  assert.equal(empty.elements.exportDirectoryList.children[0].textContent, "没有可用的项目目录。");
  const legacy = harness({ policy: undefined });
  delete legacy.state.settings.exportPolicy;
  legacy.open();
  assert.equal(legacy.defaultButton("deny").getAttribute("aria-pressed"), "true");
  assert.equal(legacy.directoryButton("one", "inherit").getAttribute("aria-pressed"), "true");
});

test("changing the export default saves once and keeps explicit directory rules", async () => {
  const h = harness({ policy: { default: "deny", directories: { one: "allow", two: "deny" } } });
  h.open();
  h.elements.exportDefaultOptions.emit("click", { target: h.defaultButton("deny") });
  assert.equal(h.requests.length, 0);
  h.elements.exportDefaultOptions.emit("click", { target: h.defaultButton("allow") });
  assert.deepEqual(h.requests, [{ type: "settings.export.default", payload: { decision: "allow" } }]);
  assert.equal(h.defaultButton("deny").disabled, true);
  assert.equal(h.defaultButton("allow").disabled, true);
  await h.context.saveExportDefault("allow");
  assert.equal(h.requests.length, 1);
  await h.respond(h.settings({ default: "allow", directories: { one: "allow", two: "deny" } }));
  assert.equal(h.defaultButton("allow").disabled, false);
  assert.equal(h.defaultButton("allow").getAttribute("aria-pressed"), "true");
  assert.equal(h.directoryButton("one", "allow").getAttribute("aria-pressed"), "true");
  assert.equal(h.directoryButton("two", "deny").getAttribute("aria-pressed"), "true");
  assert.equal(h.directoryButton("three", "inherit").getAttribute("aria-pressed"), "true");
});

test("directory options save independently and can return to inheritance", async () => {
  const h = harness();
  h.open();
  h.directoryButton("one", "inherit").emit("click");
  assert.equal(h.requests.length, 0);
  h.directoryButton("one", "allow").emit("click");
  assert.equal(h.directoryButton("one", "deny").disabled, true);
  assert.equal(h.directoryButton("two", "allow").disabled, false);
  await h.context.saveExportDirectory("one", "deny");
  h.directoryButton("two", "deny").emit("click");
  assert.deepEqual(h.requests, [
    { type: "settings.export.directory", payload: { directory: "one", policy: "allow" } },
    { type: "settings.export.directory", payload: { directory: "two", policy: "deny" } },
  ]);
  await h.respond(h.settings({ default: "deny", directories: { one: "allow" } }));
  assert.equal(h.directoryButton("one", "allow").disabled, false);
  assert.equal(h.directoryButton("two", "deny").disabled, true);
  await h.respond(h.settings({ default: "deny", directories: { one: "allow", two: "deny" } }));
  h.directoryButton("one", "inherit").emit("click");
  await h.respond(h.settings({ default: "deny", directories: { two: "deny" } }));
  assert.equal(h.directoryButton("one", "inherit").getAttribute("aria-pressed"), "true");
  assert.equal(Object.hasOwn(h.state.settings.exportPolicy.directories, "one"), false);
});

test("failed export saves report the error, retain saved choices and unlock their controls", async () => {
  const h = harness();
  h.open();
  h.elements.exportDefaultOptions.emit("click", { target: h.defaultButton("allow") });
  await h.fail("default save failed");
  assert.equal(h.elements.exportPolicyStatus.textContent, "default save failed");
  assert.equal(h.defaultButton("deny").getAttribute("aria-pressed"), "true");
  assert.equal(h.defaultButton("allow").disabled, false);
  h.directoryButton("one", "allow").emit("click");
  assert.equal(h.elements.exportPolicyStatus.textContent, "");
  await h.fail("directory save failed");
  assert.equal(h.elements.exportPolicyStatus.textContent, "directory save failed");
  assert.equal(h.directoryButton("one", "inherit").getAttribute("aria-pressed"), "true");
  assert.equal(h.directoryButton("one", "allow").disabled, false);
});

test("shared settings updates refresh exports while an AI name field keeps its draft and focus", () => {
  const h = harness();
  h.open();
  h.state.settings.agents = [{ id: "member", kind: null }];
  const row = h.document.createElement("div");
  row.className = "settings-agent-row";
  row.dataset.agentId = "member";
  const input = h.document.createElement("input");
  input.value = "draft name";
  row.append(input);
  h.elements.settingsAgentList.replaceChildren(row);
  input.focus();
  h.context.handleEvent({ type: "settings.updated", settings: h.settings({ default: "allow", directories: { one: "deny" } }) });
  assert.equal(h.state.settingsRenderPending, true);
  assert.equal(h.defaultButton("allow").getAttribute("aria-pressed"), "true");
  assert.equal(h.directoryButton("one", "deny").getAttribute("aria-pressed"), "true");
  assert.equal(h.document.activeElement, input);
  assert.equal(input.value, "draft name");
});

test("language changes relabel export options and shared updates preserve their keyboard focus", () => {
  const h = harness();
  h.open();
  h.clickTab("export");
  const button = h.directoryButton("one", "inherit");
  button.focus();
  h.setLanguage("en");
  assert.equal(button.textContent, "Follow default");
  assert.equal(h.row("one").querySelector("[role=group]").getAttribute("aria-label"), "Conversation export rule for one");
  assert.equal(h.document.activeElement, button);
  expectTab(h, "export");
  h.context.handleEvent({ type: "settings.updated", settings: h.settings({ default: "allow", directories: {} }) });
  assert.equal(h.document.activeElement, button);
  h.setLanguage("zh");
});

test("export controls are disabled while disconnected and cannot start a save", async () => {
  const h = harness();
  h.state.authenticated = false;
  h.open();
  assert.equal(h.defaultButton("allow").disabled, true);
  assert.equal(h.directoryButton("one", "allow").disabled, true);
  await h.context.saveExportDefault("allow");
  await h.context.saveExportDirectory("one", "allow");
  assert.equal(h.requests.length, 0);
});
