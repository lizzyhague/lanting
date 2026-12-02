export const DEFAULT_HISTORY_PAGE_LIMIT = 40;
export const MAX_HISTORY_PAGE_LIMIT = 100;
export const HISTORY_PAGE_BYTE_BUDGET = 512 * 1_024;

/** Budget the public JSON array; retain even an oversized entry in full. */
export function historyPage<T, P extends { seq: number }>(
  entries: readonly T[], end: number, project: (entry: T) => P,
  limit = DEFAULT_HISTORY_PAGE_LIMIT, byteBudget = HISTORY_PAGE_BYTE_BUDGET,
): { entries: P[]; hasMore: boolean; remainingCount: number; oldestSeq: number | null } {
  if (!Number.isSafeInteger(end) || end < 0 || end > entries.length ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_HISTORY_PAGE_LIMIT) {
    throw new RangeError("Invalid history page boundary or limit.");
  }
  const page: P[] = [];
  let start = end;
  let bytes = 2;
  while (start > 0 && page.length < limit) {
    const entry = project(entries[start - 1]!);
    const size = Buffer.byteLength(JSON.stringify(entry), "utf8") + (page.length ? 1 : 0);
    if (page.length && bytes + size > byteBudget) break;
    page.push(entry);
    bytes += size;
    start--;
  }
  page.reverse();
  return { entries: page, hasMore: start > 0, remainingCount: start, oldestSeq: page[0]?.seq ?? null };
}
