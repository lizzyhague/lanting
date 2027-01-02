import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const [source, stringsSource, i18nSource] = await Promise.all([
  readFile(new URL("./app.js", import.meta.url), "utf8"),
  readFile(new URL("./strings.js", import.meta.url), "utf8"),
  readFile(new URL("./i18n.js", import.meta.url), "utf8"),
]);
const controls = source.slice(source.indexOf("function settingControls("), source.indexOf("function proxyControls("));
const select = source.slice(source.indexOf("function settingSelect("), source.indexOf("async function saveSettings("));
const permission = source.slice(source.indexOf("function permissionLabel("), source.indexOf("function toolLabel("));

class Element {
  children = [];
  listeners = {};
  disabled = false;
  constructor(tagName = "div") { this.tagName = tagName.toUpperCase(); }
  append(...children) { this.children.push(...children); }
  add(option) { this.children.push(option); }
  get options() {
    return this.children.flatMap((child) => child.tagName === "OPTGROUP" ? child.children : [child]);
  }
  addEventListener(type, listener) { this.listeners[type] = listener; }
}

class Option {
  tagName = "OPTION";
  disabled = false;
  constructor(text, value) { this.text = text; this.value = value; }
}

function setup() {
  const context = vm.createContext({
    document: { createElement: (tag) => new Element(tag) },
    Option,
    t: (key, params) => params?.value ? `${key}: ${params.value}` : key,
    localText: (text, fallback) => text?.key ?? fallback,
  });
  vm.runInContext(controls + select + permission, context);
  return context;
}

function setupLocalized(language = "zh") {
  const window = { addEventListener() {}, dispatchEvent() {} };
  const i18nContext = {
    window,
    navigator: { languages: [language === "zh" ? "zh-CN" : "en-US"], language: language === "zh" ? "zh-CN" : "en-US" },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: { readyState: "complete", documentElement: { setAttribute() {} }, querySelectorAll: () => [] },
    Event: class { constructor(type) { this.type = type; } },
  };
  vm.runInNewContext(`${stringsSource}\n${i18nSource}`, i18nContext);
  const i18n = window.lantingI18n;
  const context = vm.createContext({
    document: { createElement: (tag) => new Element(tag) },
    Option,
    t: (key, params) => i18n.t(key, params),
    localText: (text, fallback) => text?.key ? i18n.t(text.key, text.params) : fallback,
  });
  vm.runInContext(controls + select + permission, context);
  return { context, i18n };
}

test("setting selects keep disabled options visible and preserve their current value", () => {
  const context = setup();
  const { select } = context.settingSelect("Permission", "auto", [
    { value: "default", label: "Default" },
    { value: "auto", label: "Auto (unavailable)", title: "Not offered", disabled: true },
  ], false);
  assert.equal(select.disabled, false);
  assert.equal(select.value, "auto");
  assert.deepEqual(select.options.map((option) => [option.value, option.disabled]), [
    ["", false], ["default", false], ["auto", true],
  ]);
  assert.equal(select.options[2].text, "Auto (unavailable)");
  assert.equal(select.options[2].title, "Not offered");
});

test("setting selects retain unknown legacy values and explain unavailable catalogs", () => {
  const context = setup();
  const legacy = context.settingSelect("Model", "legacy-model", [], false).select;
  assert.equal(legacy.value, "legacy-model");
  assert.equal(legacy.options[1].text, "setting.notInList: legacy-model");
  assert.equal(legacy.options[1].disabled, false);
  const unavailable = context.settingSelect("Model", "legacy-model", [], true, "Not connected").select;
  assert.equal(unavailable.value, "");
  assert.equal(unavailable.disabled, true);
  assert.equal(unavailable.options.length, 1);
  assert.equal(unavailable.options[0].text, "Not connected");
});

test("shared settings controls pass disabled permissions through and save available choices", () => {
  const context = setup();
  const saves = [];
  const settings = { model: null, effort: null, permission: "auto" };
  const catalog = { models: [], permissions: [
    { id: "default", label: "Default", description: "Ask before tools" },
    { id: "auto", label: "Auto (unavailable)", description: "Not offered", disabled: true },
  ] };
  const render = (locked) => context.settingControls(catalog, settings, locked,
    { model: true, permission: true }, (next) => saves.push({ ...next }));
  const rendered = render(false);
  const select = rendered[2].children[1];
  assert.equal(select.options.find((option) => option.value === "auto").disabled, true);
  assert.equal(select.options.find((option) => option.value === "default").disabled, false);
  assert.equal(rendered[3].textContent, "Not offered");
  select.value = "default";
  select.listeners.change();
  assert.deepEqual(saves, [{ model: null, effort: null, permission: "default" }]);
  assert.equal(render(true)[2].children[1].disabled, true);
});

test("grouped model selects order Common before More optgroups and retain default, Auto and legacy values across languages", () => {
  const { context, i18n } = setupLocalized("zh");
  const catalog = {
    models: [
      { id: "gemini-4-neon", label: "Gemini 4 Neon", description: "", efforts: [], group: "more" },
      { id: "default", label: "Auto", description: "", efforts: [], group: "common" },
      { id: "grok-4.7", label: "Grok 4.7", description: "", efforts: ["low", "high"], group: "common" },
      { id: "claude-opus-5-5", label: "Claude Opus 5.5", description: "", efforts: [], group: "more" },
      { id: "grok-4.5", label: "Grok 4.5", description: "", efforts: [], group: "common" },
    ],
    permissions: [],
    modes: [],
  };

  for (const [language, expected] of [
    ["zh", { defaultLabel: "默认", common: "常用", more: "更多", missing: "retired-model（不在列表里）" }],
    ["en", { defaultLabel: "Default", common: "Common", more: "More", missing: "retired-model (not in the list)" }],
  ]) {
    i18n.set(language);
    const defaultRendered = context.settingControls(
      catalog,
      { model: null, effort: null, permission: null },
      false,
      { model: true, permission: true, mode: false },
      () => {},
    );
    const modelSelect = defaultRendered[0].children[1];
    assert.equal(modelSelect.value, "");
    assert.equal(modelSelect.children.length, 3);
    assert.equal(modelSelect.children[0].tagName, "OPTION");
    assert.equal(modelSelect.children[0].value, "");
    assert.equal(modelSelect.children[0].text, expected.defaultLabel);
    assert.equal(modelSelect.children[1].tagName, "OPTGROUP");
    assert.equal(modelSelect.children[1].label, expected.common);
    assert.deepEqual(
      modelSelect.children[1].children.map((option) => [option.value, option.text]),
      [["default", "Auto"], ["grok-4.7", "Grok 4.7"], ["grok-4.5", "Grok 4.5"]],
    );
    assert.equal(modelSelect.children[2].tagName, "OPTGROUP");
    assert.equal(modelSelect.children[2].label, expected.more);
    assert.deepEqual(
      modelSelect.children[2].children.map((option) => [option.value, option.text]),
      [["gemini-4-neon", "Gemini 4 Neon"], ["claude-opus-5-5", "Claude Opus 5.5"]],
    );

    const autoModel = context.settingControls(
      catalog,
      { model: "default", effort: null, permission: null },
      false,
      { model: true, permission: true, mode: false },
      () => {},
    )[0].children[1];
    assert.equal(autoModel.value, "default");
    assert.equal(autoModel.children.length, 3);

    const moreModel = context.settingControls(
      catalog,
      { model: "claude-opus-5-5", effort: null, permission: null },
      false,
      { model: true, permission: true, mode: false },
      () => {},
    )[0].children[1];
    assert.equal(moreModel.value, "claude-opus-5-5");

    const legacyModel = context.settingControls(
      catalog,
      { model: "retired-model", effort: null, permission: null },
      false,
      { model: true, permission: true, mode: false },
      () => {},
    )[0].children[1];
    assert.equal(legacyModel.value, "retired-model");
    assert.equal(legacyModel.children.length, 4);
    assert.equal(legacyModel.children[3].tagName, "OPTION");
    assert.equal(legacyModel.children[3].value, "retired-model");
    assert.equal(legacyModel.children[3].text, expected.missing);
  }
});

test("Grok Build controls render five permissions with disabled Don't ask, three modes, and preserve sibling fields on save", () => {
  const { context, i18n } = setupLocalized("zh");
  const catalog = {
    models: [
      { id: "default", label: "Auto", description: "", efforts: [], group: "common" },
      { id: "grok-4.7", label: "Grok 4.7", description: "", efforts: ["low", "high"], group: "common" },
      { id: "gemini-4-neon", label: "Gemini 4 Neon", description: "", efforts: [], group: "more" },
    ],
    permissions: [
      { id: "ask", label: "Ask each time", labelText: { key: "permission.ask" }, description: "", descriptionText: { key: "permission.grok.ask" } },
      { id: "acceptEdits", label: "Accept edits", description: "", descriptionText: { key: "permission.grok.acceptEdits" } },
      { id: "auto", label: "Auto", description: "", descriptionText: { key: "permission.grok.auto" } },
      {
        id: "dontAsk",
        label: "Don't ask (unavailable)",
        labelText: { key: "permission.grok.dontAskUnavailable" },
        description: "",
        descriptionText: { key: "permission.grok.dontAsk" },
        disabled: true,
      },
      { id: "always-approve", label: "Always approve", description: "", descriptionText: { key: "permission.grok.alwaysApprove" }, danger: true },
    ],
    modes: [
      { id: "default", label: "Agent", description: "", descriptionText: { key: "mode.grok.default" } },
      { id: "plan", label: "Plan", description: "", descriptionText: { key: "mode.grok.plan" } },
      { id: "ask", label: "Ask", description: "", descriptionText: { key: "mode.grok.ask" } },
    ],
  };

  for (const [language, expected] of [
    ["zh", {
      modeCaption: "模式",
      dontAskLabel: "Don't ask（当前不可用）",
      dontAskReason: "当前 Grok CLI 版本的 Don't ask 仍会发起审批请求，暂时不可选。",
      agentDesc: "默认 Agent 模式，正常执行读写与工具调用。",
      planDesc: "先研究并制定方案，限制直接修改代码文件；可与权限档位叠加。",
    }],
    ["en", {
      modeCaption: "Mode",
      dontAskLabel: "Don't ask (unavailable)",
      dontAskReason: "In the current Grok CLI version, Don't ask still prompts for approval and is temporarily unavailable.",
      agentDesc: "Default Agent mode for normal reading, editing and tool use.",
      planDesc: "Researches and plans before making changes, restricting direct code edits; stacks with permission levels.",
    }],
  ]) {
    i18n.set(language);
    const saves = [];
    // Legacy settings omitting mode default to Agent and show Agent's description.
    const rendered = context.settingControls(
      catalog,
      { model: "grok-4.7", effort: "low", permission: "dontAsk" },
      false,
      { model: true, permission: true, mode: true },
      (next) => saves.push({ ...next }),
    );
    const permissionSelect = rendered[2].children[1];
    assert.deepEqual(
      permissionSelect.options.map((option) => [option.value, option.disabled]),
      [
        ["", false],
        ["ask", false],
        ["acceptEdits", false],
        ["auto", false],
        ["dontAsk", true],
        ["always-approve", false],
      ],
    );
    const dontAskOption = permissionSelect.options.find((option) => option.value === "dontAsk");
    assert.equal(dontAskOption.text, expected.dontAskLabel);
    assert.equal(dontAskOption.title, expected.dontAskReason);
    assert.equal(rendered[3].textContent, expected.dontAskReason);

    const modeRow = rendered[4];
    assert.equal(modeRow.children[0].textContent, expected.modeCaption);
    const modeSelect = modeRow.children[1];
    assert.equal(modeSelect.disabled, false);
    assert.equal(modeSelect.value, "default");
    assert.deepEqual(modeSelect.options.map((option) => [option.value, option.text, option.disabled]), [
      ["default", "Agent", false],
      ["plan", "Plan", false],
      ["ask", "Ask", false],
    ]);
    assert.equal(rendered[5].textContent, expected.agentDesc);

    modeSelect.value = "plan";
    modeSelect.listeners.change();
    assert.deepEqual(saves, [{ model: "grok-4.7", effort: "low", permission: "dontAsk", mode: "plan" }]);

    // Explicit mode: null also echoes Agent.
    const nullMode = context.settingControls(
      catalog,
      { model: null, effort: null, permission: null, mode: null },
      false,
      { model: true, permission: true, mode: true },
      () => {},
    );
    assert.equal(nullMode[3].children[1].value, "default");
    assert.equal(nullMode[4].textContent, expected.agentDesc);

    // Changing model, effort or permission preserves the active mode; switching mode preserves them too.
    const planSaves = [];
    const withPlan = context.settingControls(
      catalog,
      { model: "grok-4.7", effort: "low", permission: "auto", mode: "plan" },
      false,
      { model: true, permission: true, mode: true },
      (next) => planSaves.push({ ...next }),
    );
    assert.equal(withPlan[4].children[1].value, "plan");
    assert.equal(withPlan[5].textContent, expected.planDesc);
    withPlan[0].children[1].value = "default";
    withPlan[0].children[1].listeners.change();
    withPlan[1].children[1].value = "high";
    withPlan[1].children[1].listeners.change();
    withPlan[2].children[1].value = "acceptEdits";
    withPlan[2].children[1].listeners.change();
    withPlan[4].children[1].value = "default";
    withPlan[4].children[1].listeners.change();
    assert.deepEqual(planSaves, [
      { model: "default", effort: null, permission: "auto", mode: "plan" },
      { model: "grok-4.7", effort: "high", permission: "auto", mode: "plan" },
      { model: "grok-4.7", effort: "low", permission: "acceptEdits", mode: "plan" },
      { model: "grok-4.7", effort: "low", permission: "auto", mode: "default" },
    ]);

    // Legacy unknown mode value stays visible; locked state disables the mode select.
    const legacyMode = context.settingControls(
      catalog,
      { model: null, effort: null, permission: null, mode: "legacy-mode" },
      true,
      { model: true, permission: true, mode: true },
      () => {},
    );
    assert.equal(legacyMode[3].children[1].disabled, true);
    assert.equal(legacyMode[3].children[1].value, "legacy-mode");
    assert.equal(legacyMode[3].children[1].options.at(-1).text, i18n.t("setting.notInList", { value: "legacy-mode" }));
  }
});

test("CLIs without modes or model groups keep flat selects and render no mode row", () => {
  const { context } = setupLocalized("zh");
  const flatCatalog = {
    models: [
      { id: "opus", label: "Opus", description: "", efforts: ["low", "high"] },
      { id: "sonnet", label: "Sonnet", description: "", efforts: [] },
    ],
    permissions: [
      { id: "default", label: "Default", description: "Ask before tools" },
    ],
    modes: [],
  };

  const flat = context.settingControls(
    flatCatalog,
    { model: "opus", effort: "high", permission: "default" },
    false,
    { model: true, permission: true, mode: false },
    () => {},
  );
  assert.equal(flat.length, 4);
  assert.equal(flat[0].children[1].children.some((child) => child.tagName === "OPTGROUP"), false);
  assert.deepEqual(flat[0].children[1].options.map((option) => option.value), ["", "opus", "sonnet"]);

  // Supporting modes with an empty mode catalog still renders no mode row.
  const emptyModes = context.settingControls(
    flatCatalog,
    { model: null, effort: null, permission: null },
    false,
    { model: true, permission: true, mode: true },
    () => {},
  );
  assert.equal(emptyModes.length, 3);

  // Unavailable CLI renders no mode row even when modes were present.
  const disconnected = context.settingControls(
    { models: [], permissions: [], modes: [{ id: "default", label: "Agent", description: "" }] },
    { model: null, effort: null, permission: null },
    true,
    { model: true, permission: true, mode: true },
    () => {},
    true,
  );
  assert.equal(disconnected.length, 3);
});
