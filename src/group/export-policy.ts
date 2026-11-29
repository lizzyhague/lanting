import { realpathSync } from "node:fs";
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
  return typeof value === "string" && value.length > 0 && value.length <= 1024 &&
    !value.includes("\\") && !value.includes("\0") &&
    value.split("/").every((part) => part.length > 0 && part.length <= 255 && !part.startsWith("."));
}

export function canonicalProjectRoot(projectRoot: string): string {
  try { return realpathSync(projectRoot); }
  catch { return path.resolve(projectRoot); }
}

/** Stored working directories are already real paths; export keys retain their full relative location. */
export function exportDirectoryForGroup(cwd: string, projectRoot?: string): string {
  if (projectRoot !== undefined) {
    const relative = path.relative(canonicalProjectRoot(projectRoot), cwd);
    if (relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
      return relative.split(path.sep).join("/");
    }
  }
  return path.basename(cwd);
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
  projectRoot?: string,
): ExportDecision {
  return group.exportPolicy === "inherit"
    ? resolveDirectoryExportPolicy(policy, exportDirectoryForGroup(group.cwd, projectRoot))
    : group.exportPolicy;
}

export function canExportGroup(
  policy: ExportPolicy,
  group: Pick<Group, "cwd" | "exportPolicy" | "trashedAt" | "deletingAt">,
  projectRoot?: string,
): boolean {
  return group.trashedAt === null && group.deletingAt === null && resolveGroupExportPolicy(policy, group, projectRoot) === "allow";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
