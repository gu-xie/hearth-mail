import { afterEach, describe, expect, it, vi } from "vitest";
import { noteNavigation, shouldAnimateSelection, takeNavigationHint } from "../navigationMotion";

describe("navigation motion", () => {
  afterEach(() => {
    takeNavigationHint();
    vi.useRealTimers();
  });

  it("animates only an adjacent, non-repeating keyboard move in a stable viewport", () => {
    const input = {
      previousIndex: 4, nextIndex: 5, sameThreads: true,
      sameGeometry: true, scrollNeeded: false,
      hint: { delta: 1 as const, repeat: false },
    };
    expect(shouldAnimateSelection(input)).toBe(true);
    expect(shouldAnimateSelection({ ...input, hint: { ...input.hint, repeat: true } })).toBe(false);
    expect(shouldAnimateSelection({ ...input, nextIndex: 7 })).toBe(false);
    expect(shouldAnimateSelection({ ...input, sameThreads: false })).toBe(false);
    expect(shouldAnimateSelection({ ...input, sameGeometry: false })).toBe(false);
    expect(shouldAnimateSelection({ ...input, scrollNeeded: true })).toBe(false);
    expect(shouldAnimateSelection({ ...input, hint: null })).toBe(false);
  });

  it("consumes a key hint once and expires a boundary keypress", () => {
    vi.useFakeTimers();
    noteNavigation(-1, true);
    expect(takeNavigationHint()).toEqual({ delta: -1, repeat: true });
    expect(takeNavigationHint()).toBeNull();
    noteNavigation(1, false);
    vi.runAllTimers();
    expect(takeNavigationHint()).toBeNull();
  });
});
