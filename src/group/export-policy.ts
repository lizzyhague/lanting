import path from "node:path";

import type { Group } from "./types.ts";

export type ExportDecision = "allow" | "deny";
export type ExportOverride = "inherit" | ExportDecision;
export type ExportPolicy = {
  default: ExportDecision;
  directories: Record<string, ExportDecision>;
};

export function defaultExportPolicy(): ExportPolicy {
  return { default: "deny", directories: {} };
}

export function isExportDecision(value: unknown): value is ExportDecision {
  return value === "allow" || value === "deny";
}

export function isExportOverride(value: unknown): value is ExportOverride {
  return value === "inherit" || isExportDecision(value);
}

export function isExportDirectoryName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 255 &&
    !value.startsWith(".") && !value.includes("/") && !value.includes("\\") && !value.includes("\0");
}

export function isExportPolicy(value: unknown): value is ExportPolicy {
  return isPlainObject(value) && isExportDecision(value.default) && isPlainObject(value.directories) &&
    Object.entries(value.directories).every(([directory, decision]) =>
      isExportDirectoryName(directory) && isExportDecision(decision)
    );
}

export function resolveDirectoryExportPolicy(policy: ExportPolicy, directory: string): ExportDecision {
  return Object.hasOwn(policy.directories, directory) ? policy.directories[directory]! : policy.default;
}

export function resolveGroupExportPolicy(
  policy: ExportPolicy,
  group: Pick<Group, "cwd" | "exportPolicy">,
): ExportDecision {
  return group.exportPolicy === "inherit"
    ? resolveDirectoryExportPolicy(policy, path.basename(group.cwd))
    : group.exportPolicy;
}

export function canExportGroup(
  policy: ExportPolicy,
  group: Pick<Group, "cwd" | "exportPolicy" | "trashedAt" | "deletingAt">,
): boolean {
  return group.trashedAt === null && group.deletingAt === null && resolveGroupExportPolicy(policy, group) === "allow";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
