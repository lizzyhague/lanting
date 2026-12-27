import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_AGENT_SETTINGS } from "../types.ts";
import { AcpClient } from "./client.ts";
import { fakeAgy } from "./fake-agy.test-support.ts";
import { parseConfigOptions } from "./models.ts";
import { ALWAYS_APPROVE, applySettings, permissions, type Config } from "./settings.ts";

async function setup(t: test.TestContext, scenario = "normal") {
  const fake = await fakeAgy(t, scenario);
  const client = new AcpClient({ ...fake.options, useProxy: false });
  fake.managers.push(client);
  await client.initialize();
  const result = await client.request("session/new", { cwd: fake.options.cwd, mcpServers: [] }) as {
    sessionId: string; configOptions: unknown;
  };
  return { ...fake, client, id: result.sessionId, initial: parseConfigOptions(result.configOptions) };
}

test("five permissions keep unobserved or unavailable Auto visible but disabled", async t => {
  const unseen = permissions();
  assert.deepEqual(unseen.map(p => p.id), ["default", "accept-edits", "auto", "plan", ALWAYS_APPROVE]);
  assert.equal(unseen.find(p => p.id === "auto")?.disabled, true);
  assert.equal(unseen.find(p => p.id === "auto")?.labelText?.key, "permission.agyAutoUnavailable");
  assert.equal(unseen.find(p => p.id === ALWAYS_APPROVE)?.danger, true);
  assert.match(unseen.find(p => p.id === ALWAYS_APPROVE)!.description, /^lanting /);
  const normal = await setup(t);
  assert.ok(permissions(normal.initial).every(p => p.disabled === false));
  const unavailable = await setup(t, "no-auto");
  assert.equal(permissions(unavailable.initial).find(p => p.id === "auto")?.disabled, true);
  assert.ok(permissions({ ...normal.initial, mode: undefined }).every(p => p.disabled));
});

test("settings apply model then effort then permission and report observed configs", async t => {
  const fake = await setup(t);
  const observed: Config[] = [];
  const config = await applySettings(fake.client, fake.id, fake.initial,
    { model: "gemini-helium", effort: "low", permission: "auto" }, value => observed.push(value));
  assert.equal(config.model.currentValue, "gemini-helium");
  assert.equal(config.effort?.currentValue, "low");
  assert.equal(config.mode?.currentValue, "auto");
  assert.equal(observed.length, 4);
  assert.deepEqual((await fake.events()).filter(e => e.method === "session/set_config_option").map(e => [e.params.configId, e.params.value]), [
    ["model", "gemini-helium"], ["thought_level", "low"], ["mode", "auto"],
  ]);
  const always = await applySettings(fake.client, fake.id, config,
    { model: "gemini-helium", effort: "low", permission: ALWAYS_APPROVE }, () => {});
  assert.equal(always.mode?.currentValue, "default");
  assert.equal((await fake.events()).filter(e => e.method === "session/set_config_option").at(-1).params.value, "default");
});

test("native permissions remain distinct and unsupported choices never silently fall back", async t => {
  const fake = await setup(t);
  let config = fake.initial;
  for (const mode of ["accept-edits", "auto", "plan", "default"]) {
    config = await applySettings(fake.client, fake.id, config, { ...DEFAULT_AGENT_SETTINGS, permission: mode }, () => {});
    assert.equal(config.mode?.currentValue, mode);
  }
  await assert.rejects(applySettings(fake.client, fake.id, config,
    { ...DEFAULT_AGENT_SETTINGS, model: "missing" }, () => {}), { kind: "model" });
  await assert.rejects(applySettings(fake.client, fake.id, config,
    { ...DEFAULT_AGENT_SETTINGS, effort: "low" }, () => {}), { kind: "effort" });
  await assert.rejects(applySettings(fake.client, fake.id, config,
    { ...DEFAULT_AGENT_SETTINGS, permission: "ask" }, () => {}), { kind: "permission" });
  const noAuto = await setup(t, "no-auto");
  await assert.rejects(applySettings(noAuto.client, noAuto.id, noAuto.initial,
    { ...DEFAULT_AGENT_SETTINGS, permission: "auto" }, () => {}), { kind: "permission" });
});

test("ignored settings, RPC errors and later selector resets are rejected", async t => {
  for (const [scenario, kind] of [
    ["ignore-model", "model"], ["ignore-thought_level", "effort"], ["ignore-mode", "permission"],
    ["rpc-mode", "permission"], ["reset-model", "model"], ["reset-effort", "effort"],
  ] as const) {
    const fake = await setup(t, scenario);
    await assert.rejects(applySettings(fake.client, fake.id, fake.initial,
      { model: "gemini-helium", effort: "low", permission: "plan" }, () => {}), { kind });
  }
});
