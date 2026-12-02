import assert from "node:assert/strict";
import test from "node:test";
import { historyPage, HISTORY_PAGE_BYTE_BUDGET } from "./history-page.ts";

const project = (entry: { seq: number; text: string }) => ({ seq: entry.seq, text: entry.text });
test("history pages preserve order, cover every entry and report absolute remaining counts", () => {
  const entries = Array.from({ length: 93 }, (_, i) => ({ seq: i + 1, text: "hello" }));
  const latest = historyPage(entries, entries.length, project);
  assert.equal(latest.entries.length, 40);
  assert.equal(latest.oldestSeq, 54);
  assert.equal(latest.remainingCount, 53);
  const older = historyPage(entries, 53, project);
  const first = historyPage(entries, 13, project);
  assert.deepEqual([...first.entries, ...older.entries, ...latest.entries], entries);
  assert.equal(first.hasMore, false);
  assert.equal(historyPage(entries, 0, project).oldestSeq, null);
});

test("history budgets public UTF-8 JSON including brackets and separators", () => {
  const entries = [{ seq: 1, text: "界", private: "x".repeat(HISTORY_PAGE_BYTE_BUDGET) }, { seq: 2, text: "界" }];
  const budget = Buffer.byteLength(JSON.stringify(entries.map(project)));
  assert.equal(historyPage(entries, 2, project, 40, budget).entries.length, 2);
  assert.equal(historyPage(entries, 2, project, 40, budget - 1).entries.length, 1);
});

test("history keeps a single oversized entry whole and stops before adjoining entries", () => {
  const entries = [{ seq: 1, text: "small" }, { seq: 2, text: "x".repeat(HISTORY_PAGE_BYTE_BUDGET) }];
  assert.deepEqual(historyPage(entries, 2, project).entries, [entries[1]]);
  assert.equal(historyPage(entries, 2, project).remainingCount, 1);
});
