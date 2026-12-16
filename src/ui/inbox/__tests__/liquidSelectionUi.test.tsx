// @vitest-environment jsdom
// @ts-expect-error Vitest executes in Node; tsconfig omits @types/node.
import { readFileSync } from "node:fs";
import { StrictMode, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, Thread } from "../../../contracts";
import { DEFAULT_SPLIT_CATEGORIES } from "../inboxState";
import { SplitInboxView } from "../SplitInboxView";
import {
  buildAccountColorMap,
  VirtualizedThreadList,
} from "../VirtualizedThreadList";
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

interface ParsedTransform {
  y: number;
  scaleY: number;
}

function parseHighlightTransform(transform: string): ParsedTransform {
  const translateMatch = /translate3d\(\s*0(?:px)?\s*,\s*(-?\d+(?:\.\d+)?)px\s*,\s*0(?:px)?\s*\)/.exec(
    transform,
  );
  const scaleMatch = /scaleY\(\s*(-?\d+(?:\.\d+)?)\s*\)/.exec(transform);
  expect(translateMatch, `Expected translate3d in "${transform}"`).not.toBeNull();
  expect(scaleMatch, `Expected scaleY in "${transform}"`).not.toBeNull();
  return {
    y: Number(translateMatch![1]),
    scaleY: Number(scaleMatch![1]),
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

  const step = (dtMs = 16): boolean => {
    const entries = Array.from(queue.entries());
    if (entries.length === 0) return false;
    queue.clear();
    now += dtMs;
    for (const [, cb] of entries) {
      cb(now);
    }
    return true;
  };

  const stepAll = (maxFrames = 60, dtMs = 16): number => {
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

interface ParsedFlowTransform {
  dir: -1 | 1;
  offsetPct: number;
}

function parseFlowTransform(transform: string): ParsedFlowTransform {
  const match =
    /scaleY\(\s*(-?1)\s*\)\s*translate3d\(\s*0(?:px|%)?\s*,\s*(-?\d+(?:\.\d+)?)%\s*,\s*0(?:px)?\s*\)/.exec(
      transform,
    );
  expect(match, `Expected scaleY(±1) translate3d(0, pct%, 0) in "${transform}"`).not.toBeNull();
  return {
    dir: Number(match![1]) < 0 ? -1 : 1,
    offsetPct: Number(match![2]),
  };
}

async function pressKey(key: string, init: KeyboardEventInit = {}) {
  await act(async () => {
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }),
    );
  });
}

describe("Liquid selection highlight UI integration", () => {
  it("renders a single shared highlight layer and animates on click and keyboard j/k/Arrow navigation with leading-edge colour flow and zero React re-renders per frame", async () => {
    const raf = installControlledRaf();
    const threads = makeThreads(8);
    const colorMap = buildAccountColorMap(ACCOUNTS);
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

    // Exactly one shared highlight layer inside .virtual-spacer
    const highlights = container.querySelectorAll('[data-testid="liquid-selection-highlight"]');
    expect(highlights).toHaveLength(1);
    const highlight = highlights[0] as HTMLElement;
    const flow = container.querySelector<HTMLElement>('[data-testid="liquid-selection-flow"]')!;
    expect(flow).not.toBeNull();
    expect(highlight.closest(".virtual-spacer")).not.toBeNull();

    // Initial mount snaps cleanly onto row 0 with zero animation queued
    expect(raf.pendingCount()).toBe(0);
    expect(parseHighlightTransform(highlight.style.transform)).toEqual({ y: 0, scaleY: 0.76 });
    expect(highlight.style.opacity).toBe("1");
    expect(highlight.style.getPropertyValue("--liquid-accent")).toBe(colorMap.get("acc-alpha"));
    expect(flow.style.opacity).toBe("0");

    // Click row 3 (3 rows down -> y = 228, acc-beta)
    const row3 = container.querySelector<HTMLElement>('[data-thread-id="thr-3"]')!;
    await act(async () => {
      row3.click();
    });
    expect(raf.pendingCount()).toBe(1);
    expect(highlight.style.getPropertyValue("--liquid-accent")).toBe(colorMap.get("acc-beta"));

    // Advance 2 frames mid-flight: leading edge stretches ahead of trailing edge & colour flow faces downward
    const rendersBeforeFrames = renderCount;
    raf.step(16);
    raf.step(16);
    const midDown = parseHighlightTransform(highlight.style.transform);
    expect(midDown.y).toBeGreaterThan(0);
    expect(midDown.y).toBeLessThan(228);
    expect(midDown.scaleY).toBeGreaterThan(0.76);
    expect(flow.style.transform).toContain("scaleY(1)");
    expect(Number(flow.style.opacity)).toBeGreaterThan(0);

    // Finish settling on row 3 with zero React re-renders across all animation frames
    const framesToSettle = raf.stepAll(40, 16);
    expect(framesToSettle).toBeGreaterThan(0);
    expect(renderCount).toBe(rendersBeforeFrames);
    expect(raf.pendingCount()).toBe(0);
    expect(parseHighlightTransform(highlight.style.transform)).toEqual({ y: 228, scaleY: 0.76 });
    expect(flow.style.opacity).toBe("0");

    // Keyboard j (down) -> row 4 (y = 304)
    await pressKey("j");
    expect(raf.pendingCount()).toBe(1);
    raf.step(16);
    expect(flow.style.transform).toContain("scaleY(1)");
    raf.stepAll(40, 16);
    expect(parseHighlightTransform(highlight.style.transform)).toEqual({ y: 304, scaleY: 0.76 });

    // Keyboard ArrowUp -> row 3 (y = 228), colour flow flips upward via scaleY(-1)
    await pressKey("ArrowUp");
    expect(raf.pendingCount()).toBe(1);
    raf.step(16);
    raf.step(16);
    const midUp = parseHighlightTransform(highlight.style.transform);
    expect(midUp.y).toBeLessThan(304);
    expect(midUp.y).toBeGreaterThan(228);
    expect(midUp.scaleY).toBeGreaterThan(0.76);
    expect(flow.style.transform).toContain("scaleY(-1)");
    expect(Number(flow.style.opacity)).toBeGreaterThan(0);
    raf.stepAll(40, 16);
    expect(parseHighlightTransform(highlight.style.transform)).toEqual({ y: 228, scaleY: 0.76 });

    // Keyboard k (up) -> row 2 (y = 152) and ArrowDown -> row 3 (y = 228)
    await pressKey("k");
    expect(raf.pendingCount()).toBe(1);
    raf.stepAll(40, 16);
    expect(parseHighlightTransform(highlight.style.transform)).toEqual({ y: 152, scaleY: 0.76 });

    await pressKey("ArrowDown");
    expect(raf.pendingCount()).toBe(1);
    raf.stepAll(40, 16);
    expect(parseHighlightTransform(highlight.style.transform)).toEqual({ y: 228, scaleY: 0.76 });
  });

  it("retargets mid-flight from current visual position with a single rAF loop and no animation queue", async () => {
    const raf = installControlledRaf();
    const threads = makeThreads(10);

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

    const highlight = container.querySelector<HTMLElement>('[data-testid="liquid-selection-highlight"]')!;
    const flow = container.querySelector<HTMLElement>('[data-testid="liquid-selection-flow"]')!;

    // Start moving from row 0 (y = 0) -> row 5 (y = 380)
    await act(async () => {
      container.querySelector<HTMLElement>('[data-thread-id="thr-5"]')!.click();
    });
    expect(raf.pendingCount()).toBe(1);

    // Step 2 frames mid-flight
    raf.step(16);
    raf.step(16);
    const beforeRetarget = parseHighlightTransform(highlight.style.transform);
    expect(beforeRetarget.y).toBeGreaterThan(20);
    expect(beforeRetarget.y).toBeLessThan(350);

    // Rapidly retarget upward to row 1 (y = 76) mid-flight — must NOT queue another rAF or jump back to 0/380
    await act(async () => {
      container.querySelector<HTMLElement>('[data-thread-id="thr-1"]')!.click();
    });
    expect(raf.pendingCount()).toBe(1);
    const immediatelyAfterRetarget = parseHighlightTransform(highlight.style.transform);
    expect(Math.abs(immediatelyAfterRetarget.y - beforeRetarget.y)).toBeLessThan(1);

    // Next frame continues smoothly and reverses direction to upward
    raf.step(16);
    raf.step(16);
    expect(flow.style.transform).toContain("scaleY(-1)");

    // Retarget again via rapid j/j before settling -> single loop, settles at row 3 (y = 228)
    await pressKey("j");
    await pressKey("j");
    expect(raf.pendingCount()).toBe(1);
    raf.stepAll(45, 16);
    expect(raf.pendingCount()).toBe(0);
    expect(parseHighlightTransform(highlight.style.transform)).toEqual({ y: 228, scaleY: 0.76 });
    expect(flow.style.opacity).toBe("0");
  });

  it("still animates identically under prefers-reduced-motion: reduce (no fallback)", async () => {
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

    const highlight = container.querySelector<HTMLElement>('[data-testid="liquid-selection-highlight"]')!;
    const flow = container.querySelector<HTMLElement>('[data-testid="liquid-selection-flow"]')!;

    await pressKey("j");
    expect(raf.pendingCount()).toBe(1);
    raf.step(16);
    raf.step(16);
    const mid = parseHighlightTransform(highlight.style.transform);
    expect(mid.y).toBeGreaterThan(0);
    expect(mid.y).toBeLessThan(76);
    expect(mid.scaleY).toBeGreaterThan(0.76);
    expect(Number(flow.style.opacity)).toBeGreaterThan(0);

    raf.stepAll(40, 16);
    expect(parseHighlightTransform(highlight.style.transform)).toEqual({ y: 76, scaleY: 0.76 });

    // CSS audit: navigationMotion.css must not disable or hide liquid selection under prefers-reduced-motion
    const navCss = readFileSync("src/ui/inbox/navigationMotion.css", "utf8");
    expect(navCss).not.toMatch(/prefers-reduced-motion/);
  });

  it("skips/hides custom liquid highlight under forced-colors: active and preserves solid Highlight/HighlightText in forcedColors.css", async () => {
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

    const highlight = container.querySelector<HTMLElement>('[data-testid="liquid-selection-highlight"]')!;
    const flow = container.querySelector<HTMLElement>('[data-testid="liquid-selection-flow"]')!;
    expect(highlight.style.opacity).toBe("0");
    expect(flow.style.opacity).toBe("0");

    await pressKey("j");
    expect(raf.pendingCount()).toBe(0);
    expect(highlight.style.opacity).toBe("0");
    expect(flow.style.opacity).toBe("0");
    expect(
      container.querySelector('.thread-row.selected[data-thread-id="thr-1"]'),
    ).not.toBeNull();

    // Static CSS audit of forcedColors.css
    const forcedCss = readFileSync("src/ui/shared/forcedColors.css", "utf8");
    expect(forcedCss).toContain(".liquid-selection-highlight");
    expect(forcedCss).toContain(".liquid-selection-base");
    expect(forcedCss).toContain(".liquid-selection-flow");
    expect(forcedCss).toContain(".thread-selection-marker");
    expect(forcedCss).toMatch(
      /\.liquid-selection-highlight[\s\S]*?display:\s*none\s*!important;/,
    );
    expect(forcedCss).toContain(".thread-row.selected");
    expect(forcedCss).toContain("background-color: Highlight !important;");
    expect(forcedCss).toContain("color: HighlightText !important;");
  });

  it("mutates ONLY transform and opacity during animation frames and uses transform/opacity-only CSS", async () => {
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

    const highlight = container.querySelector<HTMLElement>('[data-testid="liquid-selection-highlight"]')!;
    const flow = container.querySelector<HTMLElement>('[data-testid="liquid-selection-flow"]')!;
    const marker = container.querySelector<HTMLElement>(".thread-selection-marker")!;

    await act(async () => {
      container.querySelector<HTMLElement>('[data-thread-id="thr-4"]')!.click();
    });

    // Audit inline style properties on highlight & flow during every rAF frame
    const forbiddenAnimatedProps = ["top", "left", "height", "width", "background-position", "background-position-y"];
    while (raf.step(16)) {
      for (const prop of forbiddenAnimatedProps) {
        expect(highlight.style.getPropertyValue(prop)).toBe("");
        expect(flow.style.getPropertyValue(prop)).toBe("");
      }
      expect(marker.style.getPropertyValue("top")).toBe("");
      expect(marker.style.getPropertyValue("left")).toBe("");
      expect(marker.style.getPropertyValue("background-position")).toBe("");
      expect(highlight.style.transform).toContain("translate3d(");
      expect(flow.style.transform).toContain("translate3d(");
      const flowParsed = parseFlowTransform(flow.style.transform);
      expect(flowParsed.offsetPct).toBeGreaterThanOrEqual(-16);
      expect(flowParsed.offsetPct).toBeLessThanOrEqual(6);
    }

    // Audit navigationMotion.css, tokens.css, inbox.css, interactions.css, and useInboxShortcuts.ts
    const navCss = readFileSync("src/ui/inbox/navigationMotion.css", "utf8");
    const tokensCss = readFileSync("src/ui/shared/tokens.css", "utf8");
    const inboxCss = readFileSync("src/ui/inbox/inbox.css", "utf8");
    const interactionsCss = readFileSync("src/ui/shared/interactions.css", "utf8");
    const shortcutsTs = readFileSync("src/ui/inbox/useInboxShortcuts.ts", "utf8");
    expect(navCss).not.toMatch(/background-position/);
    expect(navCss).not.toMatch(/@keyframes/);
    expect(navCss).toMatch(/\.liquid-selection-highlight[\s\S]*?will-change:\s*transform,\s*opacity;/);
    expect(navCss).toMatch(/\.liquid-selection-highlight[\s\S]*?transition:\s*none;/);
    expect(navCss).toMatch(/\.liquid-selection-flow[\s\S]*?top:\s*-25%;[\s\S]*?height:\s*150%;/);
    expect(navCss).toMatch(/\.liquid-selection-flow[\s\S]*?transform-origin:\s*50%\s+50%;/);
    expect(navCss).toMatch(/\.liquid-selection-flow[\s\S]*?will-change:\s*transform,\s*opacity;/);
    expect(navCss).toMatch(/\.liquid-selection-flow[\s\S]*?transition:\s*none;/);
    // Accent-to-black gradient stops present via design tokens in both dark (default) and light themes
    const darkFlowMatch = /\.liquid-selection-flow\s*\{([\s\S]*?)\}/.exec(navCss);
    const lightFlowMatch = /\[data-theme="light"\]\s+\.liquid-selection-flow\s*\{([\s\S]*?)\}/.exec(navCss);
    expect(darkFlowMatch).not.toBeNull();
    expect(lightFlowMatch).not.toBeNull();
    expect(darkFlowMatch![1]).toContain("var(--liquid-accent");
    expect(darkFlowMatch![1]).toContain("var(--liquid-trail-edge)");
    expect(darkFlowMatch![1]).toContain("var(--liquid-trail-body)");
    expect(lightFlowMatch![1]).toContain("var(--liquid-accent");
    expect(lightFlowMatch![1]).toContain("var(--liquid-trail-edge)");
    expect(lightFlowMatch![1]).toContain("var(--liquid-trail-body)");
    expect(tokensCss).toMatch(/--liquid-trail-edge:\s*rgba\(\s*0,\s*0,\s*0,/);
    expect(tokensCss).toMatch(/--liquid-trail-body:\s*rgba\(\s*0,\s*0,\s*0,/);
    expect(tokensCss).toMatch(/\[data-theme="light"\][\s\S]*?--liquid-trail-edge:\s*rgba\(\s*0,\s*0,\s*0,/);
    expect(navCss).toMatch(/\.thread-list\s+\.virtual-window\s*\{[^}]*z-index:\s*1;/);
    expect(inboxCss).toMatch(/\.thread-row\.selected[\s\S]*?background:\s*transparent;/);
    expect(inboxCss).toMatch(/\.bundle-row\.selected[\s\S]*?background:\s*transparent;/);
    expect(inboxCss).toMatch(/\.thread-row\.bundle-child\.selected[\s\S]*?background:\s*transparent;/);
    expect(interactionsCss).toMatch(
      /\.thread-row\.thread-row\.selected\s+\.row-actions-hover\s*\{\s*background:\s*transparent;\s*\}/,
    );
    expect(shortcutsTs).not.toContain("noteNavigation");
  });

  it("handles virtualization edge cases: native scroll clipping without fades, mid-flight scroll, density toggle, loading/empty lifecycle, multi-select, bundles, and variable row heights", async () => {
    const raf = installControlledRaf();
    const threads = makeThreads(60);
    const noop = vi.fn();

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

    // 1. Lifecycle: loading -> empty -> loaded re-attaches cleanly
    await renderList({ isLoading: true });
    expect(container.querySelector('[data-testid="liquid-selection-highlight"]')).toBeNull();
    await renderList({ threads: [], isLoading: false });
    expect(container.querySelector('[data-testid="liquid-selection-highlight"]')).toBeNull();
    await renderList({ threads, isLoading: false, selectedThreadId: "thr-0" });

    const listEl = container.querySelector<HTMLElement>('[data-testid="virtualized-thread-list"]')!;
    Object.defineProperty(listEl, "clientHeight", { configurable: true, value: 600 });
    const highlight = container.querySelector<HTMLElement>('[data-testid="liquid-selection-highlight"]')!;
    const marker = container.querySelector<HTMLElement>(".thread-selection-marker")!;
    expect(highlight.style.opacity).toBe("1");
    expect(marker.style.height).toBe("76px");

    // 2. Off-screen target: scrolling row 0 far above viewport relies on native scroll clipping (no opacity fade/pop)
    listEl.scrollTop = 2400;
    await act(async () => {
      listEl.dispatchEvent(new Event("scroll"));
    });
    raf.stepAll(40, 16);
    expect(highlight.style.opacity).toBe("1");
    expect(parseHighlightTransform(highlight.style.transform)).toEqual({ y: 0, scaleY: 0.76 });

    // Scrolling back to top keeps highlight cleanly positioned on row 0
    listEl.scrollTop = 0;
    await act(async () => {
      listEl.dispatchEvent(new Event("scroll"));
    });
    raf.stepAll(40, 16);
    expect(highlight.style.opacity).toBe("1");
    expect(parseHighlightTransform(highlight.style.transform)).toEqual({ y: 0, scaleY: 0.76 });

    // 3. Scrolling slightly during a mid-flight animation does NOT break or stop the glide
    await renderList({ selectedThreadId: "thr-3" });
    expect(raf.pendingCount()).toBe(1);
    raf.step(16);
    listEl.scrollTop = 40;
    await act(async () => {
      listEl.dispatchEvent(new Event("scroll"));
    });
    expect(raf.pendingCount()).toBe(1);
    raf.stepAll(40, 16);
    expect(parseHighlightTransform(highlight.style.transform)).toEqual({ y: 228, scaleY: 0.76 });

    // 4. Density toggle (76px -> 60px) snaps cleanly without spurious animation
    await renderList({ selectedThreadId: "thr-3", dense: true });
    expect(raf.pendingCount()).toBe(0);
    expect(marker.style.height).toBe("60px");
    expect(parseHighlightTransform(highlight.style.transform)).toEqual({ y: 180, scaleY: 0.6 });

    // 5. Multi-select styling preserved alongside selected row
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
    expect(
      container.querySelector('[data-thread-id="thr-3"]')?.classList.contains("multi-selected"),
    ).toBe(true);

    // 6. Empty selection (selectedThreadId = null) fades out cleanly
    await renderList({ selectedThreadId: null });
    raf.stepAll(40, 16);
    expect(highlight.style.opacity).toBe("0");

    // 7. Bundle row with missing account falls back cleanly (no crash, accent unset -> var(--accent))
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
    await renderList({
      items,
      focusedItemId: bundle.id,
      selectedThreadId: null,
    });
    expect(highlight.style.opacity).toBe("1");
    expect(highlight.style.getPropertyValue("--liquid-accent")).toBe("");
    expect(parseHighlightTransform(highlight.style.transform)).toEqual({ y: 0, scaleY: 0.76 });

    // 8. Variable row height measurement when DOM layout provides offsetTop/offsetHeight
    const threadRowEl = container.querySelector<HTMLElement>('[data-thread-id="thr-0"]')!;
    Object.defineProperty(threadRowEl, "offsetTop", { configurable: true, value: 84 });
    Object.defineProperty(threadRowEl, "offsetHeight", { configurable: true, value: 92 });
    await renderList({
      items,
      focusedItemId: threads[0].id,
      selectedThreadId: threads[0].id,
    });
    raf.stepAll(40, 16);
    expect(parseHighlightTransform(highlight.style.transform)).toEqual({ y: 84, scaleY: 0.92 });
  });

  it("keeps initial highlight and marker visible (opacity: 1) and animates cleanly under React <StrictMode>", async () => {
    const raf = installControlledRaf();
    const threads = makeThreads(6);

    await act(async () => {
      root.render(
        <StrictMode>
          <SplitInboxView
            categories={DEFAULT_SPLIT_CATEGORIES}
            threads={threads}
            accounts={ACCOUNTS}
            initialCategoryId="all"
          />
        </StrictMode>,
      );
    });

    const highlight = container.querySelector<HTMLElement>(
      '[data-testid="liquid-selection-highlight"]',
    )!;
    const marker = container.querySelector<HTMLElement>(".thread-selection-marker")!;
    expect(highlight).not.toBeNull();
    expect(marker).not.toBeNull();
    expect(highlight.style.opacity).toBe("1");
    expect(marker.style.opacity).toBe("1");
    expect(parseHighlightTransform(highlight.style.transform)).toEqual({ y: 0, scaleY: 0.76 });
    expect(marker.style.height).toBe("76px");

    // Subsequent keyboard navigation still animates cleanly on the remounted controller
    await pressKey("j");
    expect(raf.pendingCount()).toBe(1);
    raf.step(16);
    const mid = parseHighlightTransform(highlight.style.transform);
    expect(mid.y).toBeGreaterThan(0);
    expect(mid.y).toBeLessThan(76);
    raf.stepAll(40, 16);
    expect(parseHighlightTransform(highlight.style.transform)).toEqual({ y: 76, scaleY: 0.76 });
    expect(highlight.style.opacity).toBe("1");
    expect(marker.style.opacity).toBe("1");
  });

  it("handles sustained held-key repeats (15+ j/k auto-scroll repeats) with continuous mid-flight retargeting, zero opacity fades, and a single rAF loop", async () => {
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
    const highlight = container.querySelector<HTMLElement>(
      '[data-testid="liquid-selection-highlight"]',
    )!;
    const flow = container.querySelector<HTMLElement>('[data-testid="liquid-selection-flow"]')!;

    let lastY = 0;
    // Hold 'j' for 16 steps (~48ms between repeats -> crosses auto-scroll boundary well past row 6)
    for (let step = 0; step < 16; step += 1) {
      await pressKey("j", { repeat: step > 0 });
      expect(raf.pendingCount()).toBe(1);
      expect(highlight.style.opacity).toBe("1");

      // Advance 3 frames (48ms) per repeat — mid-flight, never settled between repeats
      for (let f = 0; f < 3; f += 1) {
        raf.step(16);
        const current = parseHighlightTransform(highlight.style.transform);
        expect(highlight.style.opacity).toBe("1");
        expect(current.y).toBeGreaterThanOrEqual(lastY - 0.01);
        expect(current.y).toBeLessThanOrEqual((step + 1) * 76 + 0.01);
        lastY = current.y;
      }
      expect(parseFlowTransform(flow.style.transform).dir).toBe(1);
    }

    // List scrolled cleanly ahead of FLIP measurement
    expect(listEl.scrollTop).toBeGreaterThan(0);

    // Reverse immediately mid-flight by holding 'k' for 5 repeats (row 16 -> row 11)
    for (let step = 0; step < 5; step += 1) {
      await pressKey("k", { repeat: step > 0 });
      expect(raf.pendingCount()).toBe(1);
      expect(highlight.style.opacity).toBe("1");
      raf.step(16);
      raf.step(16);
      expect(highlight.style.opacity).toBe("1");
    }
    expect(parseFlowTransform(flow.style.transform).dir).toBe(-1);

    // Settle cleanly onto row 11 (11 * 76 = 836)
    raf.stepAll(45, 16);
    expect(raf.pendingCount()).toBe(0);
    expect(highlight.style.opacity).toBe("1");
    expect(parseHighlightTransform(highlight.style.transform)).toEqual({ y: 11 * 76, scaleY: 0.76 });
    expect(flow.style.opacity).toBe("0");
  });
});
