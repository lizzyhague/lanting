import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  canExportGroup,
  defaultExportPolicy,
  exportDirectoryForGroup,
  isExportDirectoryName,
  resolveDirectoryExportPolicy,
  resolveGroupExportPolicy,
  type ExportDecision,
  type ExportOverride,
  type ExportPolicy,
} from "./export-policy.ts";

test("exports are denied by default and each default policy is independent", () => {
  const policy = defaultExportPolicy();
  assert.deepEqual(policy, { default: "deny", directories: {} });
  assert.equal(resolveDirectoryExportPolicy(policy, "new-project"), "deny");
  policy.directories.demo = "allow";
  assert.deepEqual(defaultExportPolicy().directories, {});
});

test("group overrides take precedence over directory overrides and the default", () => {
  const cases: [ExportDecision, ExportDecision | null, ExportOverride, ExportDecision][] = [
    ["deny", null, "inherit", "deny"],
    ["allow", null, "inherit", "allow"],
    ["deny", "allow", "inherit", "allow"],
    ["allow", "deny", "inherit", "deny"],
    ["deny", "deny", "allow", "allow"],
    ["allow", "allow", "deny", "deny"],
    ["deny", null, "allow", "allow"],
    ["allow", null, "deny", "deny"],
  ];
  for (const [decision, directory, override, expected] of cases) {
    const policy: ExportPolicy = { default: decision, directories: directory === null ? {} : { demo: directory } };
    assert.equal(resolveGroupExportPolicy(policy, { cwd: "/work/demo", exportPolicy: override }), expected);
    assert.equal(resolveDirectoryExportPolicy(policy, "other"), decision);
  }
});

test("archived groups remain exportable but trash and deletion always block export", () => {
  const policy: ExportPolicy = { default: "allow", directories: {} };
  const group = { cwd: "/work/demo", exportPolicy: "inherit" as const, archived: false, trashedAt: null, deletingAt: null };
  const archived = { ...group, archived: true };
  assert.equal(canExportGroup(policy, group), true);
  assert.equal(canExportGroup(policy, archived), true);
  assert.equal(canExportGroup(policy, { ...group, exportPolicy: "deny" }), false);
  assert.equal(canExportGroup(policy, { ...group, exportPolicy: "allow", trashedAt: "2026-01-01T00:00:00.000Z" }), false);
  assert.equal(canExportGroup(policy, { ...group, exportPolicy: "allow", deletingAt: "2026-01-01T00:00:00.000Z" }), false);
});

test("only own directory keys count, including names shared with object properties", () => {
  const policy = defaultExportPolicy();
  for (const name of ["constructor", "toString", "__proto__"]) {
    assert.equal(resolveDirectoryExportPolicy(policy, name), "deny");
  }
  policy.directories = JSON.parse('{"__proto__":"allow","constructor":"allow","toString":"deny"}');
  assert.equal(resolveDirectoryExportPolicy(policy, "__proto__"), "allow");
  assert.equal(resolveDirectoryExportPolicy(policy, "constructor"), "allow");
  assert.equal(resolveDirectoryExportPolicy(policy, "toString"), "deny");
  policy.directories = Object.create({ inherited: "allow" }) as ExportPolicy["directories"];
  assert.equal(resolveDirectoryExportPolicy(policy, "inherited"), "deny");
});

test("directory rules accept visible relative paths only", () => {
  for (const name of ["demo", "project space", "项目", "__proto__", "x".repeat(255), "a/b", "beta/nested"]) {
    assert.equal(isExportDirectoryName(name), true, name);
  }
  for (const name of [undefined, null, 1, "", ".hidden", "..", "/work/demo", "a/", "a//b", "a/.hidden", "a/../b",
    "a\\b", "a\0b", "x".repeat(256), "a/".repeat(513) + "b"]) {
    assert.equal(isExportDirectoryName(name), false, String(name));
  }
});

test("nested directory policies remain distinct and project root aliases resolve consistently", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "lanting-export-policy-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = path.join(directory, "root");
  await mkdir(root);
  const alias = path.join(directory, "alias");
  await symlink(root, alias);
  const actualRoot = await realpath(root);
  const policy: ExportPolicy = { default: "allow", directories: { "beta/nested": "deny", "gamma/nested": "allow", nested: "deny" } };
  const group = { cwd: path.join(actualRoot, "beta/nested"), exportPolicy: "inherit" as const, trashedAt: null, deletingAt: null };
  assert.equal(exportDirectoryForGroup(group.cwd, alias), "beta/nested");
  assert.equal(canExportGroup(policy, group, alias), false);
  assert.equal(canExportGroup(policy, { ...group, cwd: path.join(actualRoot, "gamma/nested") }, alias), true);
  assert.equal(exportDirectoryForGroup(path.join(actualRoot, ".hidden/nested"), root), ".hidden/nested");
  assert.equal(exportDirectoryForGroup(path.join(actualRoot, "beta/nested")), "nested");
  assert.equal(exportDirectoryForGroup(path.join(directory, "outside/nested"), root), "nested");
  assert.equal(exportDirectoryForGroup(path.join(directory, "missing/beta/nested"), path.join(directory, "missing")), "beta/nested");
});
