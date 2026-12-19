import type { LayoutDensity, Thread } from "../../contracts";

export const DEFAULT_ROW_HEIGHT = 76;
export const COMPACT_ROW_HEIGHT = 60;
// Use the list's usable width after sidebar, calendar peek and app zoom.
export const FOCUS_ROW_MIN_WIDTH = 760;
export const FOCUS_ROW_HEIGHTS: Record<LayoutDensity, number> = {
  compact: 38,
  comfortable: 46,
  spacious: 54,
};
export const DEFAULT_OVERSCAN = 6;
export const LOAD_OLDER_THRESHOLD_PX = 300;
export const MAX_CONSECUTIVE_EMPTY_PAGE_LOADS = 50;

export interface VirtualWindowInput {
  totalCount: number;
  scrollTop: number;
  viewportHeight: number;
  itemHeight?: number;
  overscan?: number;
}

export interface VirtualWindowResult {
  startIndex: number;
  endIndex: number;
  offsetTop: number;
  totalHeight: number;
  visibleCount: number;
}

/**
 * Pure windowing calculation for virtualized thread lists.
 * Returns inclusive `startIndex` and exclusive `endIndex`.
 */
export function computeVirtualWindow({
  totalCount,
  scrollTop,
  viewportHeight,
  itemHeight = DEFAULT_ROW_HEIGHT,
  overscan = DEFAULT_OVERSCAN,
}: VirtualWindowInput): VirtualWindowResult {
  if (totalCount <= 0 || itemHeight <= 0) {
    return {
      startIndex: 0,
      endIndex: 0,
      offsetTop: 0,
      totalHeight: 0,
      visibleCount: 0,
    };
  }

  const totalHeight = totalCount * itemHeight;
  const safeScrollTop = Math.max(0, Math.min(scrollTop, Math.max(0, totalHeight - 1)));
  const safeViewport = Math.max(itemHeight, viewportHeight);
  const safeOverscan = Math.max(0, overscan);

  const firstVisible = Math.floor(safeScrollTop / itemHeight);
  const lastVisible = Math.min(
    totalCount - 1,
    Math.floor((safeScrollTop + safeViewport - 1) / itemHeight),
  );

  const startIndex = Math.max(0, firstVisible - safeOverscan);
  const endIndex = Math.min(totalCount, lastVisible + 1 + safeOverscan);

  return {
    startIndex,
    endIndex,
    offsetTop: startIndex * itemHeight,
    totalHeight,
    visibleCount: Math.max(0, endIndex - startIndex),
  };
}

export interface ScrollIntoViewInput {
  index: number;
  scrollTop: number;
  viewportHeight: number;
  itemHeight?: number;
}

/**
 * Computes the minimal new `scrollTop` so row `index` is fully visible
 * inside `[scrollTop, scrollTop + viewportHeight]`.
 * Returns `null` if the row is already fully visible or inputs are invalid.
 */
export function computeScrollTopForIndex({
  index,
  scrollTop,
  viewportHeight,
  itemHeight = DEFAULT_ROW_HEIGHT,
}: ScrollIntoViewInput): number | null {
  if (index < 0 || itemHeight <= 0 || viewportHeight <= 0) return null;

  const rowTop = index * itemHeight;
  const rowBottom = rowTop + itemHeight;
  const viewTop = Math.max(0, scrollTop);
  const viewBottom = viewTop + viewportHeight;

  if (rowTop < viewTop) {
    return rowTop;
  }
  if (rowBottom > viewBottom) {
    return Math.max(0, rowBottom - viewportHeight);
  }
  return null;
}

export interface ShouldLoadOlderInput {
  totalHeight: number;
  scrollTop: number;
  viewportHeight: number;
  thresholdPx?: number;
}

/**
 * Returns true when the remaining scrollable height below the viewport is
 * within `thresholdPx`, including when rendered rows do not yet fill the pane.
 */
export function shouldLoadOlderThreads({
  totalHeight,
  scrollTop,
  viewportHeight,
  thresholdPx = LOAD_OLDER_THRESHOLD_PX,
}: ShouldLoadOlderInput): boolean {
  const safeViewport = Math.max(0, viewportHeight);
  if (safeViewport <= 0) return false;
  const safeScrollTop = Math.max(0, scrollTop);
  const safeTotalHeight = Math.max(0, totalHeight);
  const distanceFromBottom = safeTotalHeight - (safeScrollTop + safeViewport);
  return distanceFromBottom <= thresholdPx;
}

const RFC3339_FRACTION_RE = /\.(\d+)([zZ]|[+-]\d{2}:\d{2})$/;

function parseTimestampSortKey(ts: string): { seconds: number; nanos: string } | null {
  const match = RFC3339_FRACTION_RE.exec(ts);
  const wholeIso = match ? `${ts.slice(0, match.index)}${match[2]}` : ts;
  const ms = Date.parse(wholeIso);
  if (!Number.isFinite(ms)) return null;
  const seconds = Math.trunc(ms / 1000);
  const nanos = match ? match[1].slice(0, 9).padEnd(9, "0") : "000000000";
  return { seconds, nanos };
}

/**
 * Deterministic descending comparator matching SQLite's `query_threads` order:
 * `(sort_seconds DESC, sort_fraction DESC, id DESC)`.
 */
export function compareThreadsDescending(
  a: Pick<Thread, "last_message_at" | "id">,
  b: Pick<Thread, "last_message_at" | "id">,
): number {
  const keyA = parseTimestampSortKey(a.last_message_at);
  const keyB = parseTimestampSortKey(b.last_message_at);
  if (keyA && keyB) {
    if (keyA.seconds !== keyB.seconds) return keyB.seconds - keyA.seconds;
    if (keyA.nanos !== keyB.nanos) return keyA.nanos > keyB.nanos ? -1 : 1;
  } else if (a.last_message_at !== b.last_message_at) {
    return a.last_message_at > b.last_message_at ? -1 : 1;
  }
  if (a.id !== b.id) {
    return a.id > b.id ? -1 : 1;
  }
  return 0;
}

export interface MergeThreadPagesResult {
  threads: Thread[];
  addedCount: number;
}

/**
 * Merges a newly fetched page of threads into an existing list across one or
 * more accounts: preserves descending `(last_message_at, id)` order at the
 * page boundary, preserves existing page order on initial load, drops no
 * thread, and adds no duplicate IDs (existing entries win on duplicate IDs).
 */
export function mergeThreadPages(
  previous: readonly Thread[],
  page: readonly Thread[],
): MergeThreadPagesResult {
  const seen = new Set<string>();
  const prevUnique: Thread[] = [];
  for (const thread of previous) {
    if (seen.has(thread.id)) continue;
    seen.add(thread.id);
    prevUnique.push(thread);
  }
  const newRows: Thread[] = [];
  for (const thread of page) {
    if (seen.has(thread.id)) continue;
    seen.add(thread.id);
    newRows.push(thread);
  }
  if (newRows.length === 0) {
    return { threads: prevUnique, addedCount: 0 };
  }
  if (prevUnique.length === 0) {
    return { threads: newRows, addedCount: newRows.length };
  }

  // Sort only the incoming page items if they are out of order among themselves,
  // then stably two-pointer merge with `prevUnique` so existing order is kept
  // and any multi-account boundary overlap lands in deterministic descending order.
  const sortedIncoming = [...newRows].sort(compareThreadsDescending);
  const lastPrev = prevUnique[prevUnique.length - 1];
  if (compareThreadsDescending(lastPrev, sortedIncoming[0]) <= 0) {
    return {
      threads: [...prevUnique, ...sortedIncoming],
      addedCount: sortedIncoming.length,
    };
  }

  const merged: Thread[] = [];
  let i = 0;
  let j = 0;
  while (i < prevUnique.length && j < sortedIncoming.length) {
    if (compareThreadsDescending(prevUnique[i], sortedIncoming[j]) <= 0) {
      merged.push(prevUnique[i++]);
    } else {
      merged.push(sortedIncoming[j++]);
    }
  }
  while (i < prevUnique.length) merged.push(prevUnique[i++]);
  while (j < sortedIncoming.length) merged.push(sortedIncoming[j++]);
  return { threads: merged, addedCount: sortedIncoming.length };
}
