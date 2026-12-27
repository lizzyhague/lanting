import type { UsagePart, UsageWindow } from "../../features/index.ts";
import { AgyError, isObject } from "./process.ts";

type Quota = Extract<UsagePart, { kind: "quota" }>;

function windowFor(value: string): UsageWindow {
  if (value === "weekly") return { minutes: 10080 };
  if (value === "daily") return { minutes: 1440 };
  const duration = /^(\d+)(m|h|d)$/.exec(value);
  if (!duration) return { name: value };
  const unit = duration[2] === "d" ? 1440 : duration[2] === "h" ? 60 : 1;
  return { minutes: Number(duration[1]) * unit };
}

function normalized(name: string) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

// Some group descriptions use the short display name instead of the ACP ID.
function familyName(id: string) {
  if (id === "gemini-pro-orchestrator-neon") return "orchestrator-neon";
  if (id === "gemini-pro-orchestrator") return "orchestrator-carbon";
  return id.replace(/^gemini-(?:pro-)?(?=neon$|carbon$|helium$|hydrogen$)/, "");
}

export function parseUsage(output: string, modelId?: string | null, modelLabel?: string): UsagePart[] {
  let raw: unknown;
  try { raw = JSON.parse(output); } catch { throw new AgyError("incompatible"); }
  if (!isObject(raw) || !isObject(raw.command) || !isObject(raw.command.data) || !Array.isArray(raw.command.data.groups)) {
    throw new AgyError("incompatible");
  }
  const groups = raw.command.data.groups.filter(isObject);
  const identifiers = [modelId, modelLabel].map(name => familyName(normalized(name ?? ""))).filter(Boolean);
  const matches = groups.filter(group => {
    if (typeof group.description !== "string") return false;
    const listed = /Models within this group:\s*([^\n]+)/i.exec(group.description)?.[1];
    return listed?.split(",").some(name => identifiers.includes(familyName(normalized(name))));
  });
  const known = matches.length === 1;
  const parts: Quota[] = [];
  for (const group of known ? matches : groups) {
    const name = typeof group.name === "string" ? group.name : "";
    if (!Array.isArray(group.buckets)) continue;
    const quotas: Quota[] = [];
    for (const bucket of group.buckets) {
      if (!isObject(bucket)) continue;
      const key = typeof bucket.window === "string" ? bucket.window : "";
      const window = windowFor(key || (typeof bucket.name === "string" ? bucket.name : ""));
      if (!known && name) {
        if (window.minutes !== undefined) Object.assign(window, { name, parenthesized: true });
        else window.name = [name, window.name].filter(Boolean).join(" · ");
      }
      const fraction = bucket.remaining_fraction;
      const left = typeof fraction === "number" && Number.isFinite(fraction) ? Math.max(0, Math.min(100, fraction * 100)) : null;
      const part: Quota = { kind: "quota", window, left };
      if (typeof bucket.reset_time === "string" && Number.isFinite(Date.parse(bucket.reset_time))) part.resetsAt = bucket.reset_time;
      quotas.push(part);
    }
    parts.push(...quotas.sort((a, b) => (a.window.minutes ?? Infinity) - (b.window.minutes ?? Infinity)));
  }
  return parts.length ? parts : [{ kind: "unavailable" }];
}
