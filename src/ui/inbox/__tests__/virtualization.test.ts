import { describe, expect, it } from "vitest";
import {
  DEFAULT_ROW_HEIGHT,
  computeScrollTopForIndex,
  computeVirtualWindow,
} from "../virtualization";

describe("VirtualizedThreadList windowing math", () => {
  it("handles an empty list cleanly", () => {
    const win = computeVirtualWindow({
      totalCount: 0,
      scrollTop: 0,
      viewportHeight: 600,
    });
    expect(win).toEqual({
      startIndex: 0,
      endIndex: 0,
      offsetTop: 0,
      totalHeight: 0,
      visibleCount: 0,
    });
  });

  it("windows 12,000 threads at the top, middle, and bottom with overscan", () => {
    const totalCount = 12_000;
    const itemHeight = DEFAULT_ROW_HEIGHT; // 76
    const viewportHeight = 608; // 8 rows visible
    const overscan = 4;

    const topWin = computeVirtualWindow({
      totalCount,
      scrollTop: 0,
      viewportHeight,
      itemHeight,
      overscan,
    });
    expect(topWin.startIndex).toBe(0);
    expect(topWin.endIndex).toBe(12); // rows 0..7 + 4 overscan
    expect(topWin.offsetTop).toBe(0);
    expect(topWin.totalHeight).toBe(totalCount * itemHeight);
    expect(topWin.visibleCount).toBe(12);

    // Middle of 12,000 threads (~row 5000)
    const midScroll = 5000 * itemHeight;
    const midWin = computeVirtualWindow({
      totalCount,
      scrollTop: midScroll,
      viewportHeight,
      itemHeight,
      overscan,
    });
    expect(midWin.startIndex).toBe(4996);
    expect(midWin.endIndex).toBe(5012);
    expect(midWin.offsetTop).toBe(4996 * itemHeight);
    expect(midWin.visibleCount).toBe(16);

    // Bottom of 12,000 threads
    const bottomWin = computeVirtualWindow({
      totalCount,
      scrollTop: totalCount * itemHeight,
      viewportHeight,
      itemHeight,
      overscan,
    });
    expect(bottomWin.endIndex).toBe(totalCount);
    expect(bottomWin.startIndex).toBe(totalCount - 1 - overscan);
  });

  it("computes minimal scroll adjustment to keep focused row in view", () => {
    const itemHeight = 76;
    const viewportHeight = 380; // 5 rows

    // Row 2 is inside [0, 380) -> no scroll needed
    expect(
      computeScrollTopForIndex({
        index: 2,
        scrollTop: 0,
        viewportHeight,
        itemHeight,
      }),
    ).toBeNull();

    // Row 6 (bottom = 532) is below [0, 380) -> scroll down to 532 - 380 = 152
    expect(
      computeScrollTopForIndex({
        index: 6,
        scrollTop: 0,
        viewportHeight,
        itemHeight,
      }),
    ).toBe(532 - 380);

    // Row 1 (top = 76) is above [200, 580) -> scroll up to 76
    expect(
      computeScrollTopForIndex({
        index: 1,
        scrollTop: 200,
        viewportHeight,
        itemHeight,
      }),
    ).toBe(76);
  });
});
