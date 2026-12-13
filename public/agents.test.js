import assert from "node:assert/strict";
import test from "node:test";
import { lantingI18n } from "./i18n.test-support.js";

import {
  colorChoices,
  createCandidates,
  DEFAULT_DISPLAY_TIMEZONE,
  DISPLAY_TIMEZONE_KEY,
  effectiveCreateMembers,
  kindSupports,
  formatLocalTime,
  kindOptions,
  lastReplyAt,
  loadDisplayTimezone,
  memberSupports,
  moveAgent,
  paletteColor,
  selectionAfterRemove,
  saveDisplayTimezone,
  settingsCatalogKey,
  usageCandidates,
  usageTexts,
  visibleUsageAgent,
} from "./agents.js";

const SETTINGS = {
  agents: [
    { id: "a", complete: true },
    { id: "b", complete: false },
    { id: "c", complete: true },
  ],
};

test("create candidates stay in settings order and omit incomplete records", () => {
  assert.deepEqual(createCandidates(SETTINGS).map((agent) => agent.id), ["a", "c"]);
  assert.deepEqual(effectiveCreateMembers(null, SETTINGS), ["a", "c"]);
  assert.deepEqual(effectiveCreateMembers(["c", "b", "missing"], SETTINGS), ["c"]);
});

test("an incomplete member can stay selected until it becomes complete again", () => {
  const selected = ["b"];
  assert.deepEqual(effectiveCreateMembers(selected, SETTINGS), []);
  assert.deepEqual(effectiveCreateMembers(selected, {
    agents: SETTINGS.agents.map((agent) => agent.id === "b" ? { ...agent, complete: true } : agent),
  }), ["b"]);
});

test("unavailable members stay visible on request but cannot be used to create groups", () => {
  const settings = { agents: [
    { id: "ready", name: "Ready", kind: "claude", color: "orange", complete: true },
    { id: "offline", name: "Offline", kind: "cursor", color: "blue", complete: false },
    { id: "unnamed", name: "", kind: "cursor", color: "green", complete: false },
    { id: "no-kind", name: "Draft", kind: null, color: "green", complete: false },
    { id: "no-color", name: "Draft", kind: "cursor", color: null, complete: false },
  ] };
  assert.deepEqual(createCandidates(settings, true).map((agent) => agent.id), ["ready", "offline"]);
  assert.deepEqual(effectiveCreateMembers(null, settings), ["ready"]);
  assert.deepEqual(effectiveCreateMembers(["offline"], settings), []);
  assert.deepEqual(effectiveCreateMembers(["offline"], {
    agents: settings.agents.map((agent) => agent.id === "offline" ? { ...agent, complete: true } : agent),
  }), ["offline"]);
});

test("colors used by other records are disabled but the current color stays available", () => {
  const palette = [{ id: "orange", color: "#f00" }, { id: "blue", color: "#00f" }];
  const agents = [{ id: "a", color: "orange" }, { id: "b", color: "blue" }];
  assert.deepEqual(colorChoices(palette, agents, "a"), [
    { id: "orange", color: "#f00", disabled: false },
    { id: "blue", color: "#00f", disabled: true },
  ]);
  assert.equal(paletteColor(palette, "blue"), "#00f");
  assert.equal(paletteColor(palette, null), null);
});

test("all CLI kinds stay visible and unavailable ones are disabled", () => {
  assert.deepEqual(kindOptions([
    { kind: "claude", displayName: "Claude Code", configured: true },
    { kind: "grok", displayName: "Grok Build", configured: false },
  ], "grok"), [
    { value: "", label: "", disabled: false, selected: false },
    { value: "claude", label: "Claude Code", disabled: false, selected: false },
    { value: "grok", label: "Grok Build", disabled: true, selected: true },
  ]);
});

test("moving and removing records preserve the intended selection", () => {
  assert.deepEqual(moveAgent(["a", "b", "c"], "b", -1), ["b", "a", "c"]);
  assert.deepEqual(moveAgent(["a", "b", "c"], "a", -1), ["a", "b", "c"]);
  assert.deepEqual(moveAgent(["a", "b", "c"], "c", 1), ["a", "b", "c"]);
  assert.equal(selectionAfterRemove(["a", "b", "c"], "b"), "c");
  assert.equal(selectionAfterRemove(["a", "b", "c"], "c"), "b");
  assert.equal(selectionAfterRemove(["a"], "a"), null);
});

test("settings catalogs are separated by record and CLI kind", () => {
  assert.equal(settingsCatalogKey("a", "claude"), "a:claude");
  assert.equal(settingsCatalogKey("a", "codex"), "a:codex");
});

test("feature support comes from the group member or CLI kind", () => {
  const group = { features: { alice: ["compact"], bob: [] } };
  assert.equal(memberSupports(group, "alice", "compact"), true);
  assert.equal(memberSupports(group, "alice", "models"), false);
  assert.equal(memberSupports(group, "bob", "compact"), false);

  const kinds = [
    { kind: "claude", features: ["models", "permissions"] },
    { kind: "codex", features: [] },
  ];
  assert.equal(kindSupports(kinds, "claude", "models"), true);
  assert.equal(kindSupports(kinds, "codex", "models"), false);
  assert.equal(kindSupports(kinds, "missing", "models"), false);
});

test("usage members must be available and support usage", () => {
  const group = {
    members: ["alice", "bob", "carol"],
    unavailable: ["carol"],
    features: { alice: ["usage"], bob: [], carol: [] },
    usageAgent: "alice",
  };
  assert.deepEqual(usageCandidates(group), ["alice"]);
  assert.equal(visibleUsageAgent(group), "alice");
  assert.equal(visibleUsageAgent({ ...group, usageAgent: "bob" }), null);
  assert.equal(visibleUsageAgent({ ...group, usageAgent: null }), null);
  assert.equal(visibleUsageAgent({ ...group, unavailable: ["alice"] }), null);
});

test("the last reply time counts only completed and interrupted replies", () => {
  const transcript = [
    { from: { role: "agent", agent: "alice" }, status: "completed", at: "2026-10-10T01:00:00Z" },
    { from: { role: "agent", agent: "alice" }, status: "interrupted", at: "2026-10-10T02:00:00Z" },
    { from: { role: "agent", agent: "bob" }, status: "completed", at: "2026-10-10T03:00:00Z" },
    { from: { role: "agent", agent: "alice" }, status: "failed", at: "2026-10-10T04:00:00Z" },
    { from: { role: "notice", agent: "alice" }, at: "2026-10-10T05:00:00Z" },
  ];
  assert.equal(lastReplyAt(transcript, "alice"), "2026-10-10T02:00:00Z");
  assert.equal(lastReplyAt(transcript, "carol"), null);
});

test("usage text fills local times, shows only 未启动 before a session, and ends with the last reply", () => {
  const time = "2026-10-10T12:34:00Z";
  const local = formatLocalTime(time);
  assert.match(local, /^\d{2}-\d{2} \d{2}:\d{2}$/u);
  assert.deepEqual(usageTexts({ status: "not_started" }, time), ["未启动"]);
  assert.deepEqual(
    usageTexts({ status: "ok", parts: [
      { kind: "context", percent: 1 },
      { kind: "quota", window: { minutes: 300 }, left: 9, resetsAt: time },
    ] }, time),
    ["上下文 1.0%", `5 小时剩余 9.0%，${local} 重置`, `最后回复时间 ${local}`],
  );
  assert.deepEqual(
    usageTexts({ status: "ok", parts: [
      { kind: "context", percent: null, approximate: true },
      { kind: "context", percent: 25, approximate: true },
      { kind: "quota", window: { name: "Opus", minutes: 10_080 }, left: null },
      { kind: "quota", window: { name: "gpt-mini", minutes: 90, parenthesized: true }, left: 50 },
      { kind: "quota", window: { name: "plan" }, left: 12.34 },
      { kind: "unavailable" },
    ] }, null),
    ["上下文等待更新", "上下文约 25.0%", "Opus 7 天剩余 未知", "gpt-mini（90 分钟）剩余 50.0%", "plan剩余 12.3%", "额度查询不可用", "最后回复时间不可用"],
  );
  assert.deepEqual(
    usageTexts({ status: "ok", parts: [
      { kind: "credits", name: "Credits", left: 1017.24, total: 1100, resetsOn: "2026-12-01" },
      { kind: "credits", name: "Trial credits", left: 500, total: 500, expiresInDays: 364 },
      { kind: "credits", name: "Add-on pack", left: 87.745, total: 100 },
    ] }, null),
    ["Credits 剩余 1017.24/1100，12-01 重置", "Trial credits 剩余 500/500，364 天后过期", "Add-on pack 剩余 87.75/100", "最后回复时间不可用"],
  );
  assert.deepEqual(usageTexts({ status: "unavailable" }, null), ["额度查询不可用", "最后回复时间不可用"]);
  assert.deepEqual(usageTexts(null, null), ["额度查询不可用", "最后回复时间不可用"]);
});

test("five-hour and monthly limits show remaining percentages in both languages", (t) => {
  const choice = lantingI18n.get();
  t.after(() => lantingI18n.set(choice));
  const time = "2030-01-01T12:00:00Z";
  const local = formatLocalTime(time);
  const usage = { status: "ok", parts: [
    { kind: "quota", window: { minutes: 300 }, left: 75, resetsAt: time },
    { kind: "quota", window: { name: "Monthly" }, left: 80 },
  ] };
  lantingI18n.set("zh");
  assert.deepEqual(usageTexts(usage, null).slice(0, 2), [`5 小时剩余 75.0%，${local} 重置`, "月剩余 80.0%"]);
  lantingI18n.set("en");
  assert.deepEqual(usageTexts(usage, null).slice(0, 2), [`5 hours: 75.0% left, resets ${local}`, "Monthly: 80.0% left"]);
});

test("display time zone defaults to Shanghai, persists valid choices, and rejects unknown zones", () => {
  const values = new Map();
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
  assert.equal(loadDisplayTimezone(storage), DEFAULT_DISPLAY_TIMEZONE);
  assert.equal(saveDisplayTimezone("device", storage), "device");
  assert.equal(values.get(DISPLAY_TIMEZONE_KEY), "device");
  assert.equal(loadDisplayTimezone(storage), "device");
  assert.equal(saveDisplayTimezone("Etc/Unknown", storage), DEFAULT_DISPLAY_TIMEZONE);
});

test("a display time zone choice stays active when browser storage is blocked", () => {
  const blocked = { setItem: () => { throw new Error("blocked"); } };
  assert.equal(saveDisplayTimezone("Europe/Paris", blocked), "Europe/Paris");
});

test("display time formatting uses the chosen city and handles daylight saving time", () => {
  const winter = "2026-01-10T12:34:00Z";
  const summer = "2026-07-10T12:34:00Z";
  assert.equal(formatLocalTime(winter, "Asia/Shanghai"), "01-10 20:34");
  assert.equal(formatLocalTime(winter, "America/New_York"), "01-10 07:34");
  assert.equal(formatLocalTime(summer, "America/New_York"), "07-10 08:34");
});
