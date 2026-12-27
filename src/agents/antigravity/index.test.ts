import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { DEFAULT_AGENT_SETTINGS } from "../types.ts";
import { fakeAgy } from "./fake-agy.test-support.ts";
import { antigravityModule, resolveAdditionalDirectories } from "./index.ts";

test("validates the Antigravity executable when creating its adapter", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "lanting-antigravity-module-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const executable = path.join(directory, "agy");
  await writeFile(executable, "#!/bin/sh\n", { mode: 0o700 });

  assert.equal((await antigravityModule.create({ executable }, "agents.antigravity", { stateDirectory: directory })).kind, "antigravity");
  await assert.rejects(antigravityModule.create({}, "agents.antigravity", { stateDirectory: directory }), /must be a non-empty string/u);
  await assert.rejects(antigravityModule.create({ executable: "agy" }, "agents.antigravity", { stateDirectory: directory }), /must be an absolute path/u);
  await chmod(executable, 0o600);
  await assert.rejects(antigravityModule.create({ executable }, "agents.antigravity", { stateDirectory: directory }), /does not exist or is not executable/u);
});

test("merges default and configured additionalDirectories while validating configured entries", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "lanting-antigravity-dirs-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const executable = path.join(directory, "agy");
  const extraDir = path.join(directory, "refs");
  const defaultDir = path.join(directory, "projects");
  const missingDefault = path.join(directory, "blobs-not-yet-created");
  const regularFile = path.join(directory, "note.txt");
  await writeFile(executable, "#!/bin/sh\n", { mode: 0o700 });
  await mkdir(extraDir);
  await mkdir(defaultDir);
  await writeFile(regularFile, "hi");

  const resolved = await resolveAdditionalDirectories(
    [defaultDir, missingDefault, "/"],
    [extraDir, defaultDir],
    "agents.antigravity.additionalDirectories",
  );
  assert.deepEqual(resolved, [await realpath(defaultDir), path.resolve(missingDefault), await realpath(extraDir)]);

  assert.equal(
    (await antigravityModule.create(
      { executable, additionalDirectories: [extraDir] },
      "agents.antigravity",
      { stateDirectory: directory, defaultAdditionalDirectories: [defaultDir, missingDefault] },
    )).kind,
    "antigravity",
  );

  for (const [bad, pattern] of [
    ["not-an-array", /must be an array/u],
    [[""], /must be a non-empty string/u],
    [["relative/dir"], /must be an absolute path/u],
    [["/"], /must not be the filesystem root/u],
    [[path.join(directory, "missing")], /does not exist/u],
    [[regularFile], /is not a directory/u],
  ] as const) {
    await assert.rejects(
      antigravityModule.create({ executable, additionalDirectories: bad }, "agents.antigravity", { stateDirectory: directory }),
      pattern,
    );
  }
});

test("the module passes merged default and configured roots to agy without creating catalog state", async t => {
  const fake = await fakeAgy(t);
  const extra = path.join(fake.options.cwd, "extra");
  const stateDirectory = path.join(fake.options.cwd, "unused-state");
  await mkdir(extra);
  const adapter = await antigravityModule.create({ executable: fake.options.executable, additionalDirectories: [extra] },
    "agents.antigravity", { stateDirectory, defaultAdditionalDirectories: [fake.options.cwd] });
  fake.managers.push({ close: () => adapter.close!() });
  const session = await adapter.startSession({ cwd: fake.options.cwd, systemPrompt: "Rules", settings: { ...DEFAULT_AGENT_SETTINGS },
    useProxy: false, requestApproval: async () => ({ decision: "deny", message: "" }) });
  await session.close();
  const [start] = await fake.events();
  assert.deepEqual(start.args, ["acp", "--add-dir", fake.options.cwd, "--add-dir", extra]);
  await assert.rejects(realpath(stateDirectory), { code: "ENOENT" });
});
