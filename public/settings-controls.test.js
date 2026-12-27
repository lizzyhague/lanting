import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("./app.js", import.meta.url), "utf8");
const controls = source.slice(source.indexOf("function settingControls("), source.indexOf("function proxyControls("));
const select = source.slice(source.indexOf("function settingSelect("), source.indexOf("async function saveSettings("));
const permission = source.slice(source.indexOf("function permissionLabel("), source.indexOf("function toolLabel("));

class Element {
  children = [];
  options = [];
  listeners = {};
  disabled = false;
  append(...children) { this.children.push(...children); }
  add(option) { this.options.push(option); }
  addEventListener(type, listener) { this.listeners[type] = listener; }
}

class Option {
  disabled = false;
  constructor(text, value) { this.text = text; this.value = value; }
}

function setup() {
  const context = vm.createContext({
    document: { createElement: () => new Element() },
    Option,
    t: (key, params) => params?.value ? `${key}: ${params.value}` : key,
    localText: (text, fallback) => text?.key ?? fallback,
  });
  vm.runInContext(controls + select + permission, context);
  return context;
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
  const controls = render(false);
  const select = controls[2].children[1];
  assert.equal(select.options.find((option) => option.value === "auto").disabled, true);
  assert.equal(select.options.find((option) => option.value === "default").disabled, false);
  assert.equal(controls[3].textContent, "Not offered");
  select.value = "default";
  select.listeners.change();
  assert.deepEqual(saves, [{ model: null, effort: null, permission: "default" }]);
  assert.equal(render(true)[2].children[1].disabled, true);
});
