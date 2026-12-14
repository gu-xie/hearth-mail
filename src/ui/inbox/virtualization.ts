export const DEFAULT_ROW_HEIGHT = 76;
export const COMPACT_ROW_HEIGHT = 60;
export const DEFAULT_OVERSCAN = 6;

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
