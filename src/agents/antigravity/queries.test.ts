import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { fakeAgy } from "./fake-agy.test-support.ts";
import { parseConfigOptions, parseModels, reconcileModels } from "./models.ts";
import { AgyQueries, deleteConversation } from "./queries.ts";
import { parseUsage } from "./usage.ts";

const four = ["High", "Medium", "Low", "Minimal"];
const three = ["High", "Medium", "Low"];
const families: [string, string, string[]][] = [
  ["gemini-neon", "Neon", four],
  ["gemini-helium", "Helium", four],
  ["gemini-hydrogen", "Hydrogen", four],
  ["gemini-carbon", "Carbon", three],
  ["claude-opus-5-5", "Claude Opus 5.5", three],
  ["claude-sonnet-5-5", "Claude Sonnet 5.5", three],
  ["gemini-pro-orchestrator-neon", "Orchestrator (Neon)", []],
  ["gemini-pro-orchestrator", "Orchestrator (Carbon)", []],
];
const rows = families.flatMap(([id, label, levels]) => levels.length
  ? levels.map(level => id + "-" + level.toLowerCase() + "  " + label + " (" + level + ")")
  : [id + "  " + label]);
const output = "\r⠋ Fetching available models...\r\x1b[2K" + rows.join("\r\n");

test("CLI model families retain both planners, hyphenated versions and new models", () => {
  const models = parseModels(output);
  assert.deepEqual(models, families.map(([id, label, levels]) => ({
    id, label, description: "", efforts: levels.map(s => s.toLowerCase()),
    ...(levels.length ? { defaultEffort: "high" } : {}),
  })));
  const extra = parseModels("future-2-high  Future (Beta)\nfuture-2  Future (High)\nnext-xhigh  Next (XHigh)");
  assert.deepEqual(extra.map(model => [model.id, model.efforts]), [["future-2-high", []], ["future-2", []], ["next", ["xhigh"]]]);
  assert.throws(() => parseModels("⠋ Loading...\n"), { kind: "incompatible" });
});

test("ACP selects authoritative IDs, grouped choices and only the active model's levels", () => {
  const options = families.map(([value, name]) => ({ value, name }));
  options.push({ value: "new-family", name: "New family" });
  const config = [
    { id: "model", currentValue: "gemini-helium", options: [{ group: "all", options }] },
    { id: "thinking_level", currentValue: "low", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
    { id: "mode", currentValue: "default", options: [{ value: "default", name: "Default" }] },
  ];
  const selectors = parseConfigOptions(config);
  assert.equal(selectors.mode?.currentValue, "default");
  const candidates = parseModels(output + "\nremoved  Old");
  const models = reconcileModels(candidates, selectors, true);
  assert.deepEqual(models.map(m => m.id), options.map(m => m.value));
  assert.deepEqual(models[1]?.efforts, ["low", "high"]);
  assert.equal(models[1]?.defaultEffort, "low");
  assert.equal(reconcileModels(candidates, selectors)[1]?.defaultEffort, "high");
  assert.deepEqual(models[0], candidates[0]);
  assert.deepEqual(models.slice(6, 8), candidates.slice(6, 8));
  assert.deepEqual(models[8]?.efforts, []);
  const noEffort = parseConfigOptions([config[0]]);
  assert.deepEqual(reconcileModels(candidates, noEffort)[1]?.efforts, []);
  assert.throws(() => parseConfigOptions([{ ...config[0], currentValue: "unknown" }]), { kind: "incompatible" });
  assert.throws(() => parseConfigOptions("bad"), { kind: "incompatible" });
  assert.throws(() => parseConfigOptions({}), { kind: "incompatible" });
  assert.throws(() => parseConfigOptions([{ id: "model", currentValue: "gemini-helium", options: "bad" }]), { kind: "incompatible" });
  for (const degraded of [
    undefined,
    null,
    [],
    [config[2]],
    [{ id: "model", currentValue: "", options: [] }],
    [{ id: "model", options: [] }],
    [{ id: "model", currentValue: "gemini-helium", options: [{ group: "all", options: [] }] }],
    [{ id: "model", currentValue: "gemini-helium" }],
  ]) {
    assert.throws(() => parseConfigOptions(degraded), { kind: "unavailable" });
  }
});

const reset = "2030-01-01T00:00:00Z";
const groups = [
  { name: "A", description: "Models within this group: Neon, Helium, Orchestrator (Neon)", buckets: [
    { window: "weekly", remaining_fraction: null, reset_time: "invalid" },
    { window: "5h", remaining_fraction: 0.25, reset_time: reset },
  ] },
  { name: "B", description: "Models within this group: Claude Opus 5.5, Orchestrator (Carbon)", buckets: [
    { window: "5h", remaining_fraction: 1.2 }, { window: "weekly" }, { window: "bonus", remaining_fraction: -1 },
  ] },
];
const usage = JSON.stringify({ command: { data: { groups } } });

test("quota windows are grouped by model and absent amounts and reset times remain unknown", () => {
  assert.deepEqual(parseUsage(usage, "gemini-neon", "Neon"), [
    { kind: "quota", window: { minutes: 300 }, left: 25, resetsAt: reset },
    { kind: "quota", window: { minutes: 10080 }, left: null },
  ]);
  const second = parseUsage(usage, "claude-opus-5-5");
  assert.deepEqual(second, [
    { kind: "quota", window: { minutes: 300 }, left: 100 },
    { kind: "quota", window: { minutes: 10080 }, left: null },
    { kind: "quota", window: { name: "bonus" }, left: 0 },
  ]);
  assert.deepEqual(parseUsage(usage, "gemini-pro-orchestrator", "Orchestrator (Carbon)"), second);
  assert.deepEqual(parseUsage(usage, "gemini-pro-orchestrator"), second);
  assert.deepEqual(parseUsage(usage, "gemini-pro-orchestrator-neon"), parseUsage(usage, "Neon"));
  assert.deepEqual(parseUsage(usage, "gemini-helium"), parseUsage(usage, "Helium"));
  const all = parseUsage(usage, "unknown");
  assert.equal(all.length, 5);
  assert.deepEqual(all[0], { kind: "quota", window: { name: "A", minutes: 300, parenthesized: true }, left: 25, resetsAt: reset });
  assert.deepEqual(all[4], { kind: "quota", window: { name: "B · bonus" }, left: 0 });
  assert.deepEqual(parseUsage(usage, "Neon", "Claude Opus 5.5"), all);
  assert.deepEqual(parseUsage('{"command":{"data":{"groups":[]}}}'), [{ kind: "unavailable" }]);
  assert.throws(() => parseUsage("{}"), { kind: "incompatible" });
});

test("queries coalesce per proxy setting, keep group tool credentials and never open a session", async t => {
  const { options, events } = await fakeAgy(t);
  const queries = new AgyQueries(options);
  t.after(() => queries.close());
  const controller = new AbortController();
  const cancelled = assert.rejects(queries.models(true, controller.signal), { kind: "cancelled" });
  const results = Promise.all([true, false].map(async proxy => {
    const [first, second, neon, carbon] = await Promise.all([
      queries.models(proxy), queries.models(proxy), queries.usage(proxy, "neon"), queries.usage(proxy, "carbon"),
    ]);
    assert.deepEqual(first, second);
    assert.equal(first[0]?.id, "gemini-neon");
    assert.deepEqual(neon, [{ kind: "quota", window: { minutes: 300 }, left: 80 }]);
    assert.deepEqual(carbon, [{ kind: "quota", window: { minutes: 300 }, left: 30 }]);
  }));
  controller.abort();
  await Promise.all([cancelled, results]);
  const starts = await events();
  assert.equal(starts.length, 4);
  for (const command of ["models", "usage --json"]) {
    const calls = starts.filter(e => e.args.join(" ") === command);
    assert.equal(calls.length, 2);
    const direct = calls.find(e => !e.proxy), proxy = calls.find(e => e.proxy);
    assert.equal(direct.bypass, undefined);
    assert.equal(direct.lower, undefined);
    assert.equal(proxy.proxy, options.environment.HTTPS_PROXY);
    assert.equal(proxy.bypass, "example.org,127.0.0.1,localhost,::1");
    assert.equal(proxy.lower, proxy.bypass);
  }
  assert.ok(starts.every(e => !e.leaked && e.gh));
  await queries.models(true);
  assert.equal((await events()).length, 5);
});

test("failed CLI queries do not expose diagnostics or fall back to direct connections", async t => {
  for (const [scenario, kind] of [["auth", "authentication"], ["version", "incompatible"], ["proxy", "proxy"], ["network", "network"]] as const) {
    const { options, events } = await fakeAgy(t, scenario);
    const queries = new AgyQueries(options);
    await assert.rejects(queries.models(true), { kind, message: /^(?!.*private-detail)/ });
    const calls = await events();
    assert.equal(calls.length, 1);
    assert.ok(calls[0].proxy);
  }
});

test("query timeout and cancellation of the last reader stop hung children", async t => {
  const { options, events } = await fakeAgy(t, "hang");
  const queries = new AgyQueries(options, 1500);
  const timeout = assert.rejects(queries.usage(false), { kind: "timeout" });
  const controller = new AbortController();
  const cancelled = assert.rejects(queries.models(false, controller.signal), { kind: "cancelled" });
  controller.abort();
  await Promise.all([timeout, cancelled]);
  for (const call of await events()) {
    if (call.pid) assert.throws(() => process.kill(-call.pid, 0), { code: "ESRCH" });
  }
  await queries.close();
  await assert.rejects(queries.models(false), { kind: "closed" });
});

test("inherited and explicit proxy requests share only their effective channel", async t => {
  const fake = await fakeAgy(t);
  const queries = new AgyQueries(fake.options);
  fake.managers.push(queries);
  await Promise.all([queries.models(), queries.models(true), queries.models(false)]);
  const calls = await fake.events();
  assert.equal(calls.length, 2);
  assert.equal(calls.filter(e => Boolean(e.proxy)).length, 1);
  const environment = { ...fake.options.environment };
  delete (environment as Partial<typeof environment>).HTTPS_PROXY;
  const direct = new AgyQueries({ ...fake.options, environment });
  fake.managers.push(direct);
  const results = [direct.models(), direct.models(false)];
  await assert.rejects(direct.models(true), { kind: "proxy" });
  await Promise.all(results);
  assert.equal((await fake.events()).length, 3);
});

test("closing queries cancels all channels and already cancelled requests start nothing", async t => {
  const fake = await fakeAgy(t, "hang");
  const queries = new AgyQueries(fake.options);
  fake.managers.push(queries);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(queries.models(true, controller.signal), { kind: "cancelled" });
  assert.deepEqual(await fake.events(), []);
  const done = Promise.all([false, true].map(proxy => assert.rejects(queries.models(proxy), { kind: "cancelled" })));
  await queries.close();
  await done;
  for (const call of await fake.events()) {
    if (call.pid) assert.throws(() => process.kill(-call.pid, 0), { code: "ESRCH" });
  }
});

test("native deletion validates full IDs and handles observed missing, busy and failed results", async t => {
  const fake = await fakeAgy(t);
  const id = randomUUID();
  for (const invalid of ["", "--all", id.slice(0, 8), id + " --all", id + "\n"]) {
    await assert.rejects(deleteConversation(fake.options, false, invalid), { kind: "deletion" });
  }
  assert.deepEqual(await fake.events(), []);
  await deleteConversation(fake.options, false, id);
  for (const scenario of ["missing", "missing-stdout"]) {
    await fake.scenario(scenario);
    await deleteConversation(fake.options, undefined, id);
  }
  for (const [scenario, kind] of [
    ["busy", "busy"], ["busy-stdout", "busy"], ["failed", "deletion"], ["failed-stdout", "deletion"],
    ["auth", "authentication"], ["proxy", "proxy"], ["version", "incompatible"],
  ] as const) {
    await fake.scenario(scenario);
    await assert.rejects(deleteConversation(fake.options, false, id), { kind, message: /^(?!.*private-detail)/ });
  }
  const calls = await fake.events();
  assert.equal(calls.length, 10);
  for (const call of calls) assert.deepEqual(call.args, ["conversations", "clean", "--yes", id]);
});
