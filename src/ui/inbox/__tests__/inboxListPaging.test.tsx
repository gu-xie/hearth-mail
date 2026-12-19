// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, LayoutDensity, Thread } from "../../../contracts";
import { DEFAULT_SPLIT_CATEGORIES } from "../inboxState";
import { SplitInboxView } from "../SplitInboxView";
import { VirtualizedThreadList } from "../VirtualizedThreadList";
import {
  DEFAULT_ROW_HEIGHT,
  MAX_CONSECUTIVE_EMPTY_PAGE_LOADS,
  compareThreadsDescending,
  mergeThreadPages,
  shouldLoadOlderThreads,
} from "../virtualization";

const ACCOUNTS: Account[] = [
  {
    id: "acc-alpha",
    provider: "gmail",
    email: "alpha@example.com",
    display_name: "Alpha Mail",
    sync_cursor: null,
    last_sync_at: "2026-03-14T12:00:00Z",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-03-14T12:00:00Z",
  },
  {
    id: "acc-beta",
    provider: "gmail",
    email: "beta@example.com",
    display_name: "Beta Mail",
    sync_cursor: null,
    last_sync_at: "2026-03-14T12:00:00Z",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-03-14T12:00:00Z",
  },
];

function makeThread(
  index: number,
  overrides: Partial<Thread> = {},
): Thread {
  const accountId = overrides.account_id ?? (index % 2 === 0 ? "acc-alpha" : "acc-beta");
  const timestamp =
    overrides.last_message_at ??
    new Date(Date.UTC(2026, 2, 14, 12, 0, 0) - index * 60_000).toISOString();
  return {
    id: overrides.id ?? `${accountId}:thr-${String(index).padStart(4, "0")}`,
    account_id: accountId,
    provider_thread_id: `p-${index}`,
    subject: overrides.subject ?? `Synthetic thread ${index}`,
    snippet: overrides.snippet ?? `Preview body for synthetic conversation ${index}.`,
    participants: [
      {
        name: `Sender ${index}`,
        email: `sender${index}@example.com`,
      },
    ],
    category_id: "cat-personal",
    label_ids: [],
    is_unread: false,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: timestamp,
    message_count: 1,
    ai_confidence: 0.9,
    ai_provider_id: "rules",
    classification_source: "rules",
    created_at: timestamp,
    updated_at: timestamp,
    ...overrides,
  };
}

describe("Inbox list auto-paging, viewport resize, and multi-account boundary merge (#203)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("uses the measured list width and one height for placeholders, rows, selection and paging", async () => {
    let width = 759;
    vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function (this: Element) {
      return this.classList.contains("thread-list") ? width : 1440;
    });
    const threads = Array.from({ length: 14 }, (_, i) => makeThread(i));
    const loadOlder = vi.fn();
    const render = async (density: LayoutDensity, isLoading = false) => {
      await act(async () => {
        root.render(
          <VirtualizedThreadList
            twoPane density={density} isLoading={isLoading}
            threads={threads} accounts={ACCOUNTS} categories={DEFAULT_SPLIT_CATEGORIES}
            selectedThreadId={threads[0].id} activeCategoryName="Inbox"
            hasOlderThreads onLoadOlderThreads={loadOlder}
            onSelectThread={vi.fn()} onArchiveThread={vi.fn()} onToggleStarThread={vi.fn()}
          />,
        );
      });
    };
    const resize = async (next: number) => {
      width = next;
      await act(async () => { window.dispatchEvent(new Event("resize")); });
    };
    const height = (selector: string) => container.querySelector<HTMLElement>(selector)?.style.height;

    await render("comfortable", true);
    expect(height(".thread-row-skeleton")).toBe("76px");
    await resize(760);
    expect(height(".thread-row-skeleton")).toBe("46px");
    expect(container.querySelectorAll(".thread-row-skeleton")).toHaveLength(Math.ceil(600 / 46));
    await resize(759);
    await render("comfortable");
    expect(height(".thread-row")).toBe("76px");
    expect(loadOlder).not.toHaveBeenCalled();
    await resize(760);
    // 14 stacked rows fill the viewport + threshold. The same 14 inline rows do not.
    expect(loadOlder).toHaveBeenCalledTimes(1);
    for (const [density, pixels] of [["comfortable", 46], ["compact", 38], ["spacious", 54]] as const) {
      await render(density);
      expect(height(".focus-row.selected")).toBe(`${pixels}px`);
      expect(height(".thread-selection-marker")).toBe(`${pixels}px`);
      expect(height(".virtual-spacer")).toBe(`${threads.length * pixels}px`);
    }
    await resize(0);
    expect(height(".thread-row")).toBe("54px");
    await resize(759);
    expect(height(".thread-row")).toBe("76px");
    await render("compact");
    expect(height(".thread-row")).toBe("60px");
  });

  it("keeps loading older pages automatically when a short list does not fill the pane until filled", async () => {
    // 600px default viewport + 300px threshold => needs > 900px (> 11 rows at 76px) to fill.
    const page1 = Array.from({ length: 4 }, (_, i) => makeThread(i));
    const page2 = Array.from({ length: 4 }, (_, i) => makeThread(4 + i));
    const page3 = Array.from({ length: 6 }, (_, i) => makeThread(8 + i));
    const page4 = Array.from({ length: 6 }, (_, i) => makeThread(14 + i));
    const pages = [page2, page3, page4];
    const requestedPages: number[] = [];

    function Harness() {
      const [threads, setThreads] = useState<Thread[]>(page1);
      const [pageIdx, setPageIdx] = useState(0);
      const [loading, setLoading] = useState(false);

      const loadOlder = async () => {
        if (loading) return;
        const nextIdx = pageIdx;
        requestedPages.push(nextIdx);
        setLoading(true);
        await Promise.resolve();
        const nextPage = pages[nextIdx] ?? [];
        setThreads((prev) => mergeThreadPages(prev, nextPage).threads);
        setPageIdx(nextIdx + 1);
        setLoading(false);
      };

      return (
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          initialCategoryId="all"
          hasOlderThreads={pageIdx < pages.length}
          loadingOlderThreads={loading}
          onLoadOlderThreads={loadOlder}
        />
      );
    }

    await act(async () => {
      root.render(<Harness />);
    });
    // Allow chained async auto-fill rounds to settle.
    for (let step = 0; step < 5; step++) {
      await act(async () => {
        await Promise.resolve();
      });
    }

    // 4 (initial) + 4 (page2 = 8 rows = 608px <= 900px) + 6 (page3 = 14 rows = 1064px > 900px).
    // Stops once pane + threshold is filled without fetching page4 unnecessarily.
    expect(requestedPages).toEqual([0, 1]);
    const spacer = container.querySelector<HTMLElement>(".virtual-spacer");
    expect(spacer?.style.height).toBe(`${14 * DEFAULT_ROW_HEIGHT}px`);
    expect(container.querySelector('[data-testid="thread-list-loading-more"]')).toBeNull();
  });

  it("loads until the end of available mail and shows loading then subtle end-of-list state", async () => {
    const page1 = [makeThread(0), makeThread(1)];
    const page2 = [makeThread(2), makeThread(3)];
    let resolvePage2!: () => void;

    function Harness() {
      const [threads, setThreads] = useState<Thread[]>(page1);
      const [hasOlder, setHasOlder] = useState(true);
      const [loading, setLoading] = useState(false);

      const loadOlder = async () => {
        setLoading(true);
        await new Promise<void>((resolve) => {
          resolvePage2 = resolve;
        });
        setThreads((prev) => mergeThreadPages(prev, page2).threads);
        setHasOlder(false);
        setLoading(false);
      };

      return (
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          initialCategoryId="all"
          hasOlderThreads={hasOlder}
          loadingOlderThreads={loading}
          onLoadOlderThreads={loadOlder}
        />
      );
    }

    await act(async () => {
      root.render(<Harness />);
    });

    // While loading the remaining older page, loading indicator is shown and end-of-list is hidden.
    expect(container.querySelector('[data-testid="thread-list-loading-more"]')?.textContent).toContain(
      "Loading older mail…",
    );
    expect(container.querySelector('[data-testid="thread-list-end"]')).toBeNull();

    await act(async () => {
      resolvePage2();
      await Promise.resolve();
    });

    // Once no older threads remain, loading hides and end-of-list indicator appears.
    expect(container.querySelector('[data-testid="thread-list-loading-more"]')).toBeNull();
    expect(container.querySelector('[data-testid="thread-list-end"]')?.textContent).toContain(
      "No older mail",
    );
    expect(container.querySelectorAll('[data-thread-id]').length).toBe(4);
  });

  it("does not stall when intermediate loaded pages add zero visible rows to the active view", async () => {
    // Page 1: 3 inbox threads + 2 archived threads (only 3 visible -> does not fill pane)
    const page1 = [
      makeThread(0),
      makeThread(1, { is_archived: true }),
      makeThread(2),
      makeThread(3, { is_archived: true }),
      makeThread(4),
    ];
    // Page 2 & Page 3: 100% archived -> adds 0 visible rows in Inbox!
    const page2 = Array.from({ length: 5 }, (_, i) =>
      makeThread(10 + i, { is_archived: true }),
    );
    const page3 = Array.from({ length: 5 }, (_, i) =>
      makeThread(20 + i, { is_archived: true }),
    );
    // Page 4: 12 visible inbox threads across both accounts -> fills pane!
    const page4 = Array.from({ length: 12 }, (_, i) => makeThread(30 + i));
    const pages = [page2, page3, page4];
    let loadCalls = 0;

    function Harness() {
      const [threads, setThreads] = useState<Thread[]>(page1);
      const [pageIdx, setPageIdx] = useState(0);
      const [loading, setLoading] = useState(false);

      const loadOlder = async () => {
        if (loading) return;
        const idx = pageIdx;
        loadCalls += 1;
        setLoading(true);
        await new Promise((r) => setTimeout(r, 0));
        setThreads((prev) => mergeThreadPages(prev, pages[idx] ?? []).threads);
        setPageIdx(idx + 1);
        setLoading(false);
      };

      return (
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          initialCategoryId="all"
          hasOlderThreads={pageIdx < pages.length}
          loadingOlderThreads={loading}
          onLoadOlderThreads={loadOlder}
        />
      );
    }

    await act(async () => {
      root.render(<Harness />);
    });
    for (let step = 0; step < 8; step++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }

    // Must have continued past both 0-visible-row pages (page2, page3) to fetch page4.
    expect(loadCalls).toBe(3);
    const spacer = container.querySelector<HTMLElement>(".virtual-spacer");
    expect(spacer?.style.height).toBe(`${15 * DEFAULT_ROW_HEIGHT}px`);
  });

  it("attaches ResizeObserver after initial skeleton load and auto-loads when the pane grows", async () => {
    const observers: Array<{
      callback: ResizeObserverCallback;
      elements: Element[];
    }> = [];
    class FakeResizeObserver {
      callback: ResizeObserverCallback;
      elements: Element[] = [];
      constructor(cb: ResizeObserverCallback) {
        this.callback = cb;
        observers.push({ callback: cb, elements: this.elements });
      }
      observe(el: Element) {
        this.elements.push(el);
      }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);

    // 14 threads = 1064px (> 600 + 300 = 900px, so initially filled at 600px viewport)
    const threads = Array.from({ length: 14 }, (_, i) => makeThread(i));
    const onLoadOlderThreads = vi.fn();

    // 1. Mount initially in loading skeleton state (containerRef is null!)
    await act(async () => {
      root.render(
        <VirtualizedThreadList
          threads={[]}
          categories={DEFAULT_SPLIT_CATEGORIES}
          accounts={ACCOUNTS}
          selectedThreadId={null}
          activeCategoryName="Inbox"
          isLoading
          hasOlderThreads
          onLoadOlderThreads={onLoadOlderThreads}
          onSelectThread={vi.fn()}
          onArchiveThread={vi.fn()}
          onToggleStarThread={vi.fn()}
        />,
      );
    });
    expect(onLoadOlderThreads).not.toHaveBeenCalled();

    // 2. Transition to loaded state -> ResizeObserver MUST attach now
    await act(async () => {
      root.render(
        <VirtualizedThreadList
          threads={threads}
          categories={DEFAULT_SPLIT_CATEGORIES}
          accounts={ACCOUNTS}
          selectedThreadId={threads[0].id}
          activeCategoryName="Inbox"
          isLoading={false}
          hasOlderThreads
          onLoadOlderThreads={onLoadOlderThreads}
          onSelectThread={vi.fn()}
          onArchiveThread={vi.fn()}
          onToggleStarThread={vi.fn()}
        />,
      );
    });
    expect(onLoadOlderThreads).not.toHaveBeenCalled();

    const listEl = container.querySelector<HTMLElement>('[data-testid="virtualized-thread-list"]')!;
    const activeObserver = observers.find((o) => o.elements.includes(listEl));
    expect(activeObserver).toBeDefined();

    // 3. Resize pane to 1200px tall (14 * 76 = 1064px < 1200px -> exposed gap!)
    Object.defineProperty(listEl, "clientHeight", { value: 1200, configurable: true });
    await act(async () => {
      activeObserver!.callback([], {} as ResizeObserver);
    });

    // All 14 rows rendered for the taller viewport and older page requested automatically
    expect(container.querySelectorAll('[data-thread-id]').length).toBe(14);
    expect(onLoadOlderThreads).toHaveBeenCalledTimes(1);
  });

  it("auto-fills after switching to a sparse single-account, category, or Updates sub-label view", async () => {
    // Page 1 has 15 personal threads for acc-alpha (fills All Accounts Inbox),
    // but 0 threads for acc-beta and 0 Finance sub-label threads.
    const page1 = Array.from({ length: 15 }, (_, i) =>
      makeThread(i, {
        account_id: "acc-alpha",
        category_id: "cat-personal",
      }),
    );
    // Page 2 has acc-beta threads in Updates > Finance sub-label
    const page2 = Array.from({ length: 12 }, (_, i) =>
      makeThread(20 + i, {
        account_id: "acc-beta",
        category_id: "cat-updates",
        sub_category_id: "cat-finance",
      }),
    );
    let loadCalls = 0;

    function Harness({
      accountId,
      categoryId,
      subCategoryId,
    }: {
      accountId: string;
      categoryId: string;
      subCategoryId?: string | null;
    }) {
      const [threads, setThreads] = useState<Thread[]>(page1);
      const [hasOlder, setHasOlder] = useState(true);
      const [loading, setLoading] = useState(false);

      const loadOlder = async () => {
        if (loading || !hasOlder) return;
        loadCalls += 1;
        setLoading(true);
        await new Promise((r) => setTimeout(r, 0));
        setThreads((prev) => mergeThreadPages(prev, page2).threads);
        setHasOlder(false);
        setLoading(false);
      };

      return (
        <SplitInboxView
          key={`${accountId}:${categoryId}:${subCategoryId ?? "all"}`}
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          initialAccountId={accountId}
          initialCategoryId={categoryId}
          initialSubCategoryId={subCategoryId}
          hasOlderThreads={hasOlder}
          loadingOlderThreads={loading}
          onLoadOlderThreads={loadOlder}
        />
      );
    }

    // All Accounts Inbox is already filled by page1 (15 rows = 1140px > 900px) -> 0 loads
    await act(async () => {
      root.render(<Harness accountId="all" categoryId="all" />);
    });
    expect(loadCalls).toBe(0);

    // Switch to acc-beta + Updates > Finance sub-label (0 loaded rows initially) -> auto-loads page2!
    await act(async () => {
      root.render(
        <Harness
          accountId="acc-beta"
          categoryId="cat-updates"
          subCategoryId="cat-finance"
        />,
      );
    });
    for (let step = 0; step < 4; step++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }

    expect(loadCalls).toBe(1);
    expect(container.querySelectorAll('[data-thread-id]').length).toBeGreaterThan(0);
    expect(container.querySelector('[data-testid="thread-list-end"]')?.textContent).toContain(
      "No older mail",
    );
  });

  it("resets paging state and auto-fills on in-place account and category switches without remounting", async () => {
    const page1 = Array.from({ length: 15 }, (_, i) =>
      makeThread(i, {
        account_id: "acc-alpha",
        category_id: "cat-personal",
      }),
    );
    const page2 = Array.from({ length: 10 }, (_, i) =>
      makeThread(20 + i, {
        account_id: "acc-beta",
        category_id: "cat-personal",
      }),
    );
    let loadCalls = 0;

    function InPlaceHarness() {
      const [threads, setThreads] = useState<Thread[]>(page1);
      const [hasOlder, setHasOlder] = useState(true);
      const [loading, setLoading] = useState(false);

      const loadOlder = async () => {
        if (loading || !hasOlder) return;
        loadCalls += 1;
        setLoading(true);
        await new Promise((r) => setTimeout(r, 0));
        setThreads((prev) => mergeThreadPages(prev, page2).threads);
        setHasOlder(false);
        setLoading(false);
      };

      return (
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          initialAccountId="all"
          initialCategoryId="all"
          hasOlderThreads={hasOlder}
          loadingOlderThreads={loading}
          onLoadOlderThreads={loadOlder}
        />
      );
    }

    await act(async () => {
      root.render(<InPlaceHarness />);
    });
    expect(loadCalls).toBe(0);

    // Click Beta Mail account in sidebar in place (same mounted SplitInboxView & VirtualizedThreadList)
    const betaAccountBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.includes("Beta Mail"),
    );
    expect(betaAccountBtn).toBeDefined();
    await act(async () => {
      betaAccountBtn!.click();
    });
    for (let step = 0; step < 5; step++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }

    expect(loadCalls).toBe(1);
    expect(container.querySelectorAll('[data-thread-id]').length).toBeGreaterThan(0);
    expect(container.querySelector('[data-testid="thread-list-end"]')?.textContent).toContain(
      "No older mail",
    );
  });

  it("guards against infinite loops on error and after bounded empty pages", async () => {
    const initial = [makeThread(0), makeThread(1)];
    let emptyCalls = 0;

    function CappedHarness() {
      const [loading, setLoading] = useState(false);
      const loadOlder = async () => {
        emptyCalls += 1;
        setLoading(true);
        await new Promise((r) => setTimeout(r, 0));
        setLoading(false);
      };
      return (
        <VirtualizedThreadList
          threads={initial}
          categories={DEFAULT_SPLIT_CATEGORIES}
          accounts={ACCOUNTS}
          selectedThreadId={initial[0].id}
          activeCategoryName="Inbox"
          hasOlderThreads
          loadingOlderThreads={loading}
          onLoadOlderThreads={loadOlder}
          onSelectThread={vi.fn()}
          onArchiveThread={vi.fn()}
          onToggleStarThread={vi.fn()}
        />
      );
    }

    await act(async () => {
      root.render(<CappedHarness />);
    });
    for (let step = 0; step < MAX_CONSECUTIVE_EMPTY_PAGE_LOADS + 10; step++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }

    expect(emptyCalls).toBe(MAX_CONSECUTIVE_EMPTY_PAGE_LOADS);
    expect(container.querySelector('[data-testid="thread-list-load-more"]')).not.toBeNull();

    // Error guard: stops auto-loading on olderThreadsError, resumes on Retry click
    const retrySpy = vi.fn();
    await act(async () => {
      root.render(
        <VirtualizedThreadList
          threads={initial}
          categories={DEFAULT_SPLIT_CATEGORIES}
          accounts={ACCOUNTS}
          selectedThreadId={initial[0].id}
          activeCategoryName="Inbox"
          hasOlderThreads
          olderThreadsError
          onLoadOlderThreads={retrySpy}
          onSelectThread={vi.fn()}
          onArchiveThread={vi.fn()}
          onToggleStarThread={vi.fn()}
        />,
      );
    });
    expect(retrySpy).not.toHaveBeenCalled();
    const retryBtn = container.querySelector<HTMLButtonElement>(".thread-list-retry-btn")!;
    expect(retryBtn.textContent).toBe("Retry");
    await act(async () => {
      retryBtn.click();
    });
    expect(retrySpy).toHaveBeenCalledTimes(1);
  });

  it("merges multi-account pages at the boundary preserving order, dropping no thread, and adding no duplicate", () => {
    // Page 1 ends at 2026-03-14T10:00:00Z with acc-beta:thr-b2.
    // Page 2 starts with an exact-timestamp tie from acc-alpha:thr-a2 (id < acc-beta:thr-b2),
    // a sub-millisecond timestamp, a different timezone offset representing the same instant,
    // an overlapping duplicate from page 1, and older interleaved threads across 3 accounts.
    const page1: Thread[] = [
      makeThread(1, {
        id: "acc-alpha:thr-01",
        account_id: "acc-alpha",
        last_message_at: "2026-03-14T10:05:00Z",
        subject: "Alpha newest",
      }),
      makeThread(2, {
        id: "acc-beta:thr-02",
        account_id: "acc-beta",
        last_message_at: "2026-03-14T10:02:00.500000100Z",
        subject: "Beta sub-ms newer",
      }),
      makeThread(3, {
        id: "acc-beta:thr-b2",
        account_id: "acc-beta",
        last_message_at: "2026-03-14T10:00:00Z",
        subject: "Boundary tie (beta)",
      }),
    ];

    const page2: Thread[] = [
      // Duplicate of boundary row from page 1 (with stale subject — existing entry must win)
      makeThread(3, {
        id: "acc-beta:thr-b2",
        account_id: "acc-beta",
        last_message_at: "2026-03-14T10:00:00Z",
        subject: "Duplicate stale copy",
      }),
      // Exact timestamp tie at boundary with different timezone format (+02:00 == 10:00:00Z)
      makeThread(4, {
        id: "acc-alpha:thr-a2",
        account_id: "acc-alpha",
        last_message_at: "2026-03-14T12:00:00+02:00",
        subject: "Boundary tie (alpha)",
      }),
      // Sub-millisecond earlier than acc-beta:thr-02 (tests interleaving across accounts)
      makeThread(5, {
        id: "acc-gamma:thr-03",
        account_id: "acc-gamma",
        last_message_at: "2026-03-14T10:02:00.500000050Z",
        subject: "Gamma sub-ms older",
      }),
      makeThread(6, {
        id: "acc-alpha:thr-04",
        account_id: "acc-alpha",
        last_message_at: "2026-03-14T09:59:00Z",
        subject: "Alpha older",
      }),
      makeThread(7, {
        id: "acc-beta:thr-05",
        account_id: "acc-beta",
        last_message_at: "2026-03-14T09:58:00Z",
        subject: "Beta older",
      }),
    ];

    const merged = mergeThreadPages(page1, page2);

    // 3 from page1 + 4 unique from page2 = 7 total, 0 dropped, 0 duplicates
    expect(merged.addedCount).toBe(4);
    expect(merged.threads).toHaveLength(7);
    const ids = merged.threads.map((t) => t.id);
    expect(new Set(ids).size).toBe(7);

    // Strict descending (last_message_at, id) order across all accounts
    expect(ids).toEqual([
      "acc-alpha:thr-01",
      "acc-beta:thr-02",
      "acc-gamma:thr-03",
      "acc-beta:thr-b2",
      "acc-alpha:thr-a2",
      "acc-alpha:thr-04",
      "acc-beta:thr-05",
    ]);

    // Existing entry preserved on duplicate ID
    const boundaryBeta = merged.threads.find((t) => t.id === "acc-beta:thr-b2");
    expect(boundaryBeta?.subject).toBe("Boundary tie (beta)");

    // Verify pairwise comparator monotonicity across the entire merged output
    for (let i = 1; i < merged.threads.length; i++) {
      expect(compareThreadsDescending(merged.threads[i - 1], merged.threads[i])).toBeLessThan(0);
    }

    // Merging the exact same page again adds 0 threads (cursor stall detection)
    const repeat = mergeThreadPages(merged.threads, page2);
    expect(repeat.addedCount).toBe(0);
    expect(repeat.threads.map((t) => t.id)).toEqual(ids);
  });

  it("shouldLoadOlderThreads returns true when content does not fill the viewport or is within threshold", () => {
    expect(shouldLoadOlderThreads({ totalHeight: 0, scrollTop: 0, viewportHeight: 800 })).toBe(true);
    expect(shouldLoadOlderThreads({ totalHeight: 380, scrollTop: 0, viewportHeight: 800 })).toBe(true);
    expect(shouldLoadOlderThreads({ totalHeight: 1000, scrollTop: 0, viewportHeight: 800 })).toBe(true);
    expect(shouldLoadOlderThreads({ totalHeight: 1200, scrollTop: 0, viewportHeight: 800 })).toBe(false);
    expect(shouldLoadOlderThreads({ totalHeight: 1200, scrollTop: 150, viewportHeight: 800 })).toBe(true);
    expect(shouldLoadOlderThreads({ totalHeight: 380, scrollTop: 0, viewportHeight: 0 })).toBe(false);
  });
});
