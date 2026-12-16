// @vitest-environment jsdom
// @ts-expect-error Vitest executes in Node; tsconfig omits @types/node.
import { readFileSync } from "node:fs";
import { StrictMode, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, Thread } from "../../../contracts";
import { DEFAULT_SPLIT_CATEGORIES } from "../inboxState";
import { SplitInboxView } from "../SplitInboxView";
import { VirtualizedThreadList } from "../VirtualizedThreadList";
import type { NotificationBundle, ThreadListItem } from "../notificationBundles";

const ACCOUNTS: Account[] = [
  {
    id: "acc-alpha",
    provider: "gmail",
    email: "alpha@example.com",
    display_name: "Alpha Mail",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T09:00:00Z",
  },
  {
    id: "acc-beta",
    provider: "outlook",
    email: "beta@example.com",
    display_name: "Beta Mail",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T09:00:00Z",
  },
];

function makeThreads(count: number): Thread[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `thr-${i}`,
    account_id: i % 2 === 0 ? "acc-alpha" : "acc-beta",
    provider_thread_id: `pt-${i}`,
    subject: `Subject ${i}`,
    snippet: `Synthetic preview text ${i}`,
    participants: [{ name: `Sender ${i}`, email: `sender${i}@example.com` }],
    category_id: "primary",
    is_unread: i % 3 === 0,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: `2026-12-14T10:${String(59 - (i % 60)).padStart(2, "0")}:00Z`,
    message_count: 1,
    label_ids: ["INBOX"],
    ai_confidence: 0.9,
    ai_provider_id: "local",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T10:00:00Z",
  }));
}

interface ParsedBarTransform {
  y: number;
  scaleY: number;
}

function parseBarTransform(transform: string): ParsedBarTransform {
  const match =
    /^translateY\(\s*(-?\d+(?:\.\d+)?)px\s*\)\s+scaleY\(\s*(-?\d+(?:\.\d+)?)\s*\)$/.exec(
      transform.trim(),
    );
  expect(
    match,
    `Expected exact "translateY(Ypx) scaleY(S)" transform, got "${transform}"`,
  ).not.toBeNull();
  return {
    y: Number(match![1]),
    scaleY: Number(match![2]),
  };
}

interface ControlledRaf {
  pendingCount: () => number;
  step: (dtMs?: number) => boolean;
  stepAll: (maxFrames?: number, dtMs?: number) => number;
  nowMs: () => number;
}

function installControlledRaf(): ControlledRaf {
  let now = 1000;
  let nextId = 1;
  const queue = new Map<number, FrameRequestCallback>();

  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    const id = nextId++;
    queue.set(id, cb);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    queue.delete(id);
  });

  const step = (dtMs = 16.6667): boolean => {
    const entries = Array.from(queue.entries());
    if (entries.length === 0) return false;
    queue.clear();
    now += dtMs;
    for (const [, cb] of entries) {
      cb(now);
    }
    return true;
  };

  const stepAll = (maxFrames = 60, dtMs = 16.6667): number => {
    let frames = 0;
    while (frames < maxFrames && step(dtMs)) {
      frames += 1;
    }
    return frames;
  };

  return {
    pendingCount: () => queue.size,
    step,
    stepAll,
    nowMs: () => now,
  };
}

function installMatchMedia(opts: { reducedMotion?: boolean; forcedColors?: boolean } = {}) {
  const reduced = Boolean(opts.reducedMotion);
  const forced = Boolean(opts.forcedColors);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches:
      query === "(prefers-reduced-motion: reduce)"
        ? reduced
        : query === "(forced-colors: active)"
          ? forced
          : false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.defineProperty(window, "innerWidth", {
    value: 1440,
    writable: true,
    configurable: true,
  });
  if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
  installMatchMedia();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function pressKey(key: string, init: KeyboardEventInit = {}) {
  await act(async () => {
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }),
    );
  });
}

describe("Accent selection bar water-glide UI integration", () => {
  it("uses static selected row background with no liquid-fill DOM/CSS and glides one shared .thread-selection-marker via transform only", async () => {
    const raf = installControlledRaf();
    const threads = makeThreads(8);
    let renderCount = 0;

    function TrackedInbox() {
      renderCount += 1;
      return (
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          initialCategoryId="all"
        />
      );
    }

    await act(async () => {
      root.render(<TrackedInbox />);
    });

    // Zero liquid-fill / gradient DOM elements
    expect(container.querySelector(".liquid-selection-highlight")).toBeNull();
    expect(container.querySelector(".liquid-selection-base")).toBeNull();
    expect(container.querySelector(".liquid-selection-flow")).toBeNull();

    // Exactly one shared .thread-selection-marker inside .virtual-spacer
    const markers = container.querySelectorAll<HTMLElement>(".thread-selection-marker");
    expect(markers).toHaveLength(1);
    const marker = markers[0];
    expect(marker.closest(".virtual-spacer")).not.toBeNull();
    expect(marker.style.visibility).toBe("visible");
    expect(marker.style.height).toBe("76px");
    expect(parseBarTransform(marker.style.transform)).toEqual({ y: 0, scaleY: 1 });
    expect(raf.pendingCount()).toBe(0);

    // Click row 3 (y = 228) -> stretches up to <= 1.5x, settles within ~160-200ms, <= 2px overshoot, zero React re-renders per frame
    const row3 = container.querySelector<HTMLElement>('[data-thread-id="thr-3"]')!;
    await act(async () => {
      row3.click();
    });
    expect(raf.pendingCount()).toBe(1);
    const rendersBeforeFrames = renderCount;
    const startMs = raf.nowMs();

    let maxScaleY = 1;
    let maxBottom = 0;
    const forbiddenAnimatedProps = ["top", "left", "width", "background", "background-color", "opacity"];
    while (raf.step(16.6667)) {
      expect(marker.style.height).toBe("76px");
      for (const prop of forbiddenAnimatedProps) {
        expect(marker.style.getPropertyValue(prop)).toBe("");
      }
      const parsed = parseBarTransform(marker.style.transform);
      maxScaleY = Math.max(maxScaleY, parsed.scaleY);
      maxBottom = Math.max(maxBottom, parsed.y + parsed.scaleY * 76);
    }

    const settleMs = raf.nowMs() - startMs;
    expect(renderCount).toBe(rendersBeforeFrames);
    expect(maxScaleY).toBeGreaterThan(1.05);
    expect(maxScaleY).toBeLessThanOrEqual(1.501);
    expect(maxBottom).toBeLessThanOrEqual(228 + 76 + 2.0);
    expect(settleMs).toBeGreaterThanOrEqual(140);
    expect(settleMs).toBeLessThanOrEqual(240);
    expect(parseBarTransform(marker.style.transform)).toEqual({ y: 228, scaleY: 1 });

    // Keyboard j / k / ArrowDown / ArrowUp animate cleanly as well
    await pressKey("j");
    expect(raf.pendingCount()).toBe(1);
    raf.step(16.6667);
    const midDown = parseBarTransform(marker.style.transform);
    expect(midDown.scaleY).toBeGreaterThan(1);
    expect(midDown.scaleY).toBeLessThanOrEqual(1.501);
    raf.stepAll(40, 16.6667);
    expect(parseBarTransform(marker.style.transform)).toEqual({ y: 304, scaleY: 1 });

    await pressKey("ArrowUp");
    expect(raf.pendingCount()).toBe(1);
    raf.step(16.6667);
    const midUp = parseBarTransform(marker.style.transform);
    expect(midUp.y).toBeLessThan(304);
    expect(midUp.scaleY).toBeGreaterThan(1);
    expect(midUp.scaleY).toBeLessThanOrEqual(1.501);
    raf.stepAll(40, 16.6667);
    expect(parseBarTransform(marker.style.transform)).toEqual({ y: 228, scaleY: 1 });

    await pressKey("k");
    expect(raf.pendingCount()).toBe(1);
    raf.stepAll(40, 16.6667);
    expect(parseBarTransform(marker.style.transform)).toEqual({ y: 152, scaleY: 1 });

    await pressKey("ArrowDown");
    expect(raf.pendingCount()).toBe(1);
    raf.stepAll(40, 16.6667);
    expect(parseBarTransform(marker.style.transform)).toEqual({ y: 228, scaleY: 1 });

    // CSS & token audit: static selected background, no liquid-fill/gradient CSS or tokens
    const inboxCss = readFileSync("src/ui/inbox/inbox.css", "utf8");
    const navCss = readFileSync("src/ui/inbox/navigationMotion.css", "utf8");
    const tokensCss = readFileSync("src/ui/shared/tokens.css", "utf8");
    expect(inboxCss).toMatch(/\.thread-row\.selected\s*\{\s*background:\s*var\(--bg-surface-active\);\s*\}/);
    expect(navCss).not.toContain("liquid-selection");
    expect(navCss).not.toMatch(/linear-gradient|background-position|@keyframes/);
    expect(navCss).toMatch(/\.thread-selection-marker[\s\S]*?width:\s*3px;/);
    expect(navCss).toMatch(/\.thread-selection-marker[\s\S]*?background:\s*var\(--accent\);/);
    expect(navCss).toMatch(/\.thread-selection-marker[\s\S]*?transform-origin:\s*0\s+0;/);
    expect(navCss).toMatch(/\.thread-selection-marker[\s\S]*?will-change:\s*transform;/);
    expect(navCss).toMatch(/\.thread-selection-marker[\s\S]*?transition:\s*none;/);
    expect(tokensCss).not.toContain("--liquid-trail-");
  });

  it("retargets smoothly mid-flight on rapid taps/clicks with a single rAF loop, and snaps cleanly on key auto-repeat", async () => {
    const raf = installControlledRaf();
    const threads = makeThreads(20);

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          initialCategoryId="all"
        />,
      );
    });

    const marker = container.querySelector<HTMLElement>(".thread-selection-marker")!;

    // Rapid clicks: row 0 -> row 5 (y = 380), step mid-flight, then retarget upward to row 1 (y = 76)
    await act(async () => {
      container.querySelector<HTMLElement>('[data-thread-id="thr-5"]')!.click();
    });
    expect(raf.pendingCount()).toBe(1);
    raf.step(16.6667);
    raf.step(16.6667);
    const beforeRetarget = parseBarTransform(marker.style.transform);
    expect(beforeRetarget.y).toBeGreaterThan(10);
    expect(beforeRetarget.y).toBeLessThan(360);

    await act(async () => {
      container.querySelector<HTMLElement>('[data-thread-id="thr-1"]')!.click();
    });
    expect(raf.pendingCount()).toBe(1);
    const rightAfterRetarget = parseBarTransform(marker.style.transform);
    expect(Math.abs(rightAfterRetarget.y - beforeRetarget.y)).toBeLessThan(1);

    // Rapid non-repeat key taps j, j mid-flight -> single loop, settles cleanly on row 3 (y = 228)
    await pressKey("j", { repeat: false });
    await pressKey("j", { repeat: false });
    expect(raf.pendingCount()).toBe(1);
    raf.stepAll(50, 16.6667);
    expect(raf.pendingCount()).toBe(0);
    expect(parseBarTransform(marker.style.transform)).toEqual({ y: 228, scaleY: 1 });

    // Key auto-repeat (repeat: true) snaps immediately with scaleY(1) and zero queued rAF
    for (let step = 0; step < 6; step += 1) {
      await pressKey("j", { repeat: true });
      expect(raf.pendingCount()).toBe(0);
      expect(parseBarTransform(marker.style.transform)).toEqual({
        y: (4 + step) * 76,
        scaleY: 1,
      });
    }
  });

  it("always animates under prefers-reduced-motion: reduce with zero reduced-motion fallback", async () => {
    installMatchMedia({ reducedMotion: true, forcedColors: false });
    const raf = installControlledRaf();
    const threads = makeThreads(6);

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          initialCategoryId="all"
        />,
      );
    });

    const marker = container.querySelector<HTMLElement>(".thread-selection-marker")!;

    await pressKey("j");
    expect(raf.pendingCount()).toBe(1);
    raf.step(16.6667);
    const mid = parseBarTransform(marker.style.transform);
    expect(mid.y).toBeGreaterThan(0);
    expect(mid.y).toBeLessThan(76);
    expect(mid.scaleY).toBeGreaterThan(1);
    expect(mid.scaleY).toBeLessThanOrEqual(1.501);

    raf.stepAll(40, 16.6667);
    expect(parseBarTransform(marker.style.transform)).toEqual({ y: 76, scaleY: 1 });

    const navCss = readFileSync("src/ui/inbox/navigationMotion.css", "utf8");
    const navTs = readFileSync("src/ui/inbox/navigationMotion.ts", "utf8");
    expect(navCss).not.toMatch(/prefers-reduced-motion/);
    expect(navTs).not.toMatch(/matchMedia\([^)]*prefers-reduced-motion/);
  });

  it("keeps bar visible in system Highlight under forced-colors: active and snaps with no animation", async () => {
    installMatchMedia({ reducedMotion: false, forcedColors: true });
    const raf = installControlledRaf();
    const threads = makeThreads(5);

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          initialCategoryId="all"
        />,
      );
    });

    const marker = container.querySelector<HTMLElement>(".thread-selection-marker")!;
    expect(marker.style.visibility).toBe("visible");
    expect(parseBarTransform(marker.style.transform)).toEqual({ y: 0, scaleY: 1 });

    await pressKey("j");
    expect(raf.pendingCount()).toBe(0);
    expect(marker.style.visibility).toBe("visible");
    expect(parseBarTransform(marker.style.transform)).toEqual({ y: 76, scaleY: 1 });

    const forcedCss = readFileSync("src/ui/shared/forcedColors.css", "utf8");
    expect(forcedCss).not.toContain(".liquid-selection-");
    expect(forcedCss).toMatch(
      /:root\s+\.thread-selection-marker\s*\{\s*background-color:\s*Highlight\s*!important;\s*forced-color-adjust:\s*none;\s*\}/,
    );
  });

  it("handles StrictMode startup, loading/empty lifecycle, density changes, scrolling, multi-select, bundles, and variable row heights", async () => {
    const raf = installControlledRaf();
    const threads = makeThreads(40);
    const noop = vi.fn();

    // 1. React <StrictMode> startup keeps marker visible and interactive
    await act(async () => {
      root.render(
        <StrictMode>
          <SplitInboxView
            categories={DEFAULT_SPLIT_CATEGORIES}
            threads={threads.slice(0, 6)}
            accounts={ACCOUNTS}
            initialCategoryId="all"
          />
        </StrictMode>,
      );
    });
    const strictMarker = container.querySelector<HTMLElement>(".thread-selection-marker")!;
    expect(strictMarker.style.visibility).toBe("visible");
    expect(strictMarker.style.height).toBe("76px");
    expect(parseBarTransform(strictMarker.style.transform)).toEqual({ y: 0, scaleY: 1 });
    await pressKey("j");
    expect(raf.pendingCount()).toBe(1);
    raf.stepAll(40, 16.6667);
    expect(parseBarTransform(strictMarker.style.transform)).toEqual({ y: 76, scaleY: 1 });

    // 2. Loading -> empty -> loaded lifecycle re-attaches cleanly
    const renderList = (props: Partial<Parameters<typeof VirtualizedThreadList>[0]> = {}) =>
      act(async () => {
        root.render(
          <VirtualizedThreadList
            threads={threads}
            categories={DEFAULT_SPLIT_CATEGORIES}
            accounts={ACCOUNTS}
            selectedThreadId="thr-0"
            activeCategoryName="Inbox"
            onSelectThread={noop}
            onArchiveThread={noop}
            onToggleStarThread={noop}
            {...props}
          />,
        );
      });

    await renderList({ isLoading: true });
    expect(container.querySelector(".thread-selection-marker")).toBeNull();
    await renderList({ threads: [], isLoading: false });
    expect(container.querySelector(".thread-selection-marker")).toBeNull();
    await renderList({ threads, isLoading: false, selectedThreadId: "thr-0" });

    const listEl = container.querySelector<HTMLElement>('[data-testid="virtualized-thread-list"]')!;
    Object.defineProperty(listEl, "clientHeight", { configurable: true, value: 600 });
    const marker = container.querySelector<HTMLElement>(".thread-selection-marker")!;
    expect(marker.style.visibility).toBe("visible");
    expect(marker.style.height).toBe("76px");

    // 3. Mid-flight scrolling does not break or cancel the glide
    await renderList({ selectedThreadId: "thr-3" });
    expect(raf.pendingCount()).toBe(1);
    raf.step(16.6667);
    listEl.scrollTop = 40;
    await act(async () => {
      listEl.dispatchEvent(new Event("scroll"));
    });
    expect(raf.pendingCount()).toBe(1);
    raf.stepAll(40, 16.6667);
    expect(parseBarTransform(marker.style.transform)).toEqual({ y: 228, scaleY: 1 });

    // 4. Density toggle (76px -> 60px) snaps cleanly without spurious animation
    await renderList({ selectedThreadId: "thr-3", dense: true });
    expect(raf.pendingCount()).toBe(0);
    expect(marker.style.height).toBe("60px");
    expect(parseBarTransform(marker.style.transform)).toEqual({ y: 180, scaleY: 1 });

    // 5. Multi-select preserved alongside selected row
    await renderList({
      selectedThreadId: "thr-3",
      selectedThreadIds: new Set(["thr-2", "thr-3"]),
      dense: false,
    });
    expect(
      container.querySelector('[data-thread-id="thr-2"]')?.classList.contains("multi-selected"),
    ).toBe(true);
    expect(
      container.querySelector('[data-thread-id="thr-3"]')?.classList.contains("selected"),
    ).toBe(true);

    // 6. Null selection hides marker cleanly
    await renderList({ selectedThreadId: null });
    expect(marker.style.visibility).toBe("hidden");

    // 7. Bundle row and variable DOM row height measurement
    const bundle: NotificationBundle = {
      id: "bundle-alerts",
      senderKey: "alerts@example.com",
      displayName: "System Alerts",
      dayKey: "Today",
      count: 2,
      unreadCount: 1,
      latestMessageAt: "2026-12-14T10:00:00Z",
      summary: "2 alerts",
      tickers: [],
      visibleTickers: [],
      overflowCount: 0,
      threads: [],
    };
    const items: ThreadListItem[] = [
      { kind: "bundle", id: bundle.id, bundle },
      { kind: "thread", id: threads[0].id, thread: threads[0] },
    ];
    await renderList({ items, focusedItemId: bundle.id, selectedThreadId: null });
    expect(marker.style.visibility).toBe("visible");
    expect(parseBarTransform(marker.style.transform)).toEqual({ y: 0, scaleY: 1 });

    const threadRowEl = container.querySelector<HTMLElement>('[data-thread-id="thr-0"]')!;
    Object.defineProperty(threadRowEl, "offsetTop", { configurable: true, value: 84 });
    Object.defineProperty(threadRowEl, "offsetHeight", { configurable: true, value: 92 });
    await renderList({ items, focusedItemId: threads[0].id, selectedThreadId: threads[0].id });
    raf.stepAll(40, 16.6667);
    const settled = parseBarTransform(marker.style.transform);
    expect(settled.y).toBe(84);
    expect(settled.scaleY).toBeCloseTo(92 / 76, 3);
  });

  it("caps scaleY strictly <= 1.5 across every 16.67ms frame on 10+ row jumps (0 -> 14 and 14 -> 0) including auto-scroll", async () => {
    const raf = installControlledRaf();
    const threads = makeThreads(25);
    const noop = vi.fn();

    const renderList = (selectedThreadId: string) =>
      act(async () => {
        root.render(
          <VirtualizedThreadList
            threads={threads}
            categories={DEFAULT_SPLIT_CATEGORIES}
            accounts={ACCOUNTS}
            selectedThreadId={selectedThreadId}
            activeCategoryName="Inbox"
            onSelectThread={noop}
            onArchiveThread={noop}
            onToggleStarThread={noop}
          />,
        );
      });

    await renderList("thr-0");
    const listEl = container.querySelector<HTMLElement>('[data-testid="virtualized-thread-list"]')!;
    Object.defineProperty(listEl, "clientHeight", { configurable: true, value: 456 }); // 6 rows visible
    const marker = container.querySelector<HTMLElement>(".thread-selection-marker")!;
    expect(parseBarTransform(marker.style.transform)).toEqual({ y: 0, scaleY: 1 });

    // Jump 14 rows down (row 0 -> row 14, y = 1064) triggering list auto-scroll
    await renderList("thr-14");
    expect(listEl.scrollTop).toBeGreaterThan(0);
    expect(raf.pendingCount()).toBe(1);

    let maxScaleYDown = 1;
    let maxBottomDown = 0;
    while (raf.step(16.6667)) {
      const parsed = parseBarTransform(marker.style.transform);
      expect(parsed.scaleY).toBeLessThanOrEqual(1.5);
      maxScaleYDown = Math.max(maxScaleYDown, parsed.scaleY);
      maxBottomDown = Math.max(maxBottomDown, parsed.y + parsed.scaleY * 76);
    }
    expect(maxScaleYDown).toBeGreaterThan(1.3);
    expect(maxScaleYDown).toBeLessThanOrEqual(1.5);
    expect(maxBottomDown).toBeLessThanOrEqual(14 * 76 + 76 + 2.0);
    expect(parseBarTransform(marker.style.transform)).toEqual({ y: 14 * 76, scaleY: 1 });

    // Jump 14 rows back up to top (row 14 -> row 0, y = 0) triggering auto-scroll back to 0
    await renderList("thr-0");
    expect(listEl.scrollTop).toBe(0);
    expect(raf.pendingCount()).toBe(1);

    let maxScaleYUp = 1;
    let minTopUp = 14 * 76;
    while (raf.step(16.6667)) {
      const parsed = parseBarTransform(marker.style.transform);
      expect(parsed.scaleY).toBeLessThanOrEqual(1.5);
      maxScaleYUp = Math.max(maxScaleYUp, parsed.scaleY);
      minTopUp = Math.min(minTopUp, parsed.y);
    }
    expect(maxScaleYUp).toBeGreaterThan(1.3);
    expect(maxScaleYUp).toBeLessThanOrEqual(1.5);
    expect(minTopUp).toBeGreaterThanOrEqual(-2.0);
    expect(parseBarTransform(marker.style.transform)).toEqual({ y: 0, scaleY: 1 });
  });

  it("positions the bar at the true spacer Y after mouse-wheel scrolling past overscan when virtualWindow.offsetTop is 0 (CSS transform translateY)", async () => {
    const raf = installControlledRaf();
    const threads = makeThreads(30);

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          initialCategoryId="all"
        />,
      );
    });

    const listEl = container.querySelector<HTMLElement>('[data-testid="virtualized-thread-list"]')!;
    Object.defineProperty(listEl, "clientHeight", { configurable: true, value: 456 }); // 6 rows visible
    const virtualWindowEl = container.querySelector<HTMLElement>(".virtual-window")!;
    const marker = container.querySelector<HTMLElement>(".thread-selection-marker")!;

    // Mouse-wheel scroll down past overscan window (row 14 at viewport top -> scrollTop = 1064)
    // startIndex = 14 - 6 = 8, virtualWindow.offsetTop = 8 * 76 = 608px
    await act(async () => {
      listEl.dispatchEvent(new WheelEvent("wheel", { deltaY: 1064, bubbles: true }));
      listEl.scrollTop = 1064;
      listEl.dispatchEvent(new Event("scroll"));
    });
    expect(virtualWindowEl.style.transform).toBe("translateY(608px)");

    // Simulate real Chromium/WKWebView/WebView2 layout geometry:
    // CSS offsetTop on .virtual-window is 0 (ignores transform: translateY(608px)),
    // while child row 16 has offsetTop = (16 - 8) * 76 = 608 relative to .virtual-window.
    Object.defineProperty(virtualWindowEl, "offsetTop", { configurable: true, value: 0 });
    const row16 = container.querySelector<HTMLElement>('[data-thread-id="thr-16"]')!;
    expect(row16).not.toBeNull();
    Object.defineProperty(row16, "offsetTop", { configurable: true, value: 8 * 76 });
    Object.defineProperty(row16, "offsetHeight", { configurable: true, value: 76 });

    // Click row 16: bar must settle at true spacer Y = 16 * 76 = 1216 (NOT row16.offsetTop = 608)
    await act(async () => {
      row16.click();
    });
    let maxScaleY = 1;
    while (raf.step(16.6667)) {
      const parsed = parseBarTransform(marker.style.transform);
      expect(parsed.scaleY).toBeLessThanOrEqual(1.5);
      maxScaleY = Math.max(maxScaleY, parsed.scaleY);
    }
    expect(maxScaleY).toBeLessThanOrEqual(1.5);
    expect(parseBarTransform(marker.style.transform)).toEqual({ y: 16 * 76, scaleY: 1 });
  });

  it("snaps immediately on frame 0 with scaleY(1) and zero glide frames for true KeyboardEvent.repeat === true (j/k/ArrowDown/ArrowUp)", async () => {
    const raf = installControlledRaf();
    const threads = makeThreads(15);

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          initialCategoryId="all"
        />,
      );
    });

    const marker = container.querySelector<HTMLElement>(".thread-selection-marker")!;
    expect(parseBarTransform(marker.style.transform)).toEqual({ y: 0, scaleY: 1 });

    // Non-repeat keypress glides normally
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "j", repeat: false, bubbles: true, cancelable: true }),
      );
    });
    expect(raf.pendingCount()).toBe(1);
    raf.stepAll(40, 16.6667);
    expect(parseBarTransform(marker.style.transform)).toEqual({ y: 76, scaleY: 1 });

    // True KeyboardEvent.repeat === true for "j" snaps immediately with zero glide frames
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "j", repeat: true, bubbles: true, cancelable: true }),
      );
    });
    expect(raf.pendingCount()).toBe(0);
    expect(parseBarTransform(marker.style.transform)).toEqual({ y: 152, scaleY: 1 });

    // True KeyboardEvent.repeat === true for "ArrowDown" snaps immediately with zero glide frames
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "ArrowDown",
          repeat: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(raf.pendingCount()).toBe(0);
    expect(parseBarTransform(marker.style.transform)).toEqual({ y: 228, scaleY: 1 });

    // True KeyboardEvent.repeat === true for "k" and "ArrowUp" snap immediately with zero glide frames
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "k", repeat: true, bubbles: true, cancelable: true }),
      );
    });
    expect(raf.pendingCount()).toBe(0);
    expect(parseBarTransform(marker.style.transform)).toEqual({ y: 152, scaleY: 1 });

    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "ArrowUp",
          repeat: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(raf.pendingCount()).toBe(0);
    expect(parseBarTransform(marker.style.transform)).toEqual({ y: 76, scaleY: 1 });
  });
});
