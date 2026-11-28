import assert from "node:assert/strict";
import test from "node:test";

import {
  canExportGroup,
  defaultExportPolicy,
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

test("directory rules accept top-level visible names only", () => {
  for (const name of ["demo", "project space", "项目", "__proto__", "x".repeat(255)]) {
    assert.equal(isExportDirectoryName(name), true, name);
  }
  for (const name of [undefined, null, 1, "", ".hidden", "..", "/work/demo", "a/b", "a\\b", "a\0b", "x".repeat(256)]) {
    assert.equal(isExportDirectoryName(name), false, String(name));
  }
});
