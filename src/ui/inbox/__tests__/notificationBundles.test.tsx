// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, FetchedThread, SenderBundlePref, Thread } from "../../../contracts";
import { BROWSER_DEMO_THREADS } from "../../../demoFallback";
import { SplitInboxView } from "../SplitInboxView";
import { DEFAULT_SPLIT_CATEGORIES, computeUpdatesSubCategoryCounts } from "../inboxState";
import {
  DEFAULT_SENDER_BUNDLE_PREFS,
  buildNotificationListRows,
  extractTickersFromText,
  extractTickersFromThread,
  formatBundleSummary,
  utcCalendarDayKey,
} from "../notificationBundles";

function makeAlert(overrides: Partial<Thread> & { id: string }): Thread {
  return {
    account_id: "acc-1",
    provider_thread_id: `pt-${overrides.id}`,
    subject: "Your order was executed",
    snippet: "Alert details",
    participants: [{ name: "Robinhood", email: "alerts@robinhood.com" }],
    category_id: "notifications",
    classification_source: "rule",
    is_unread: false,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-15T16:00:00Z",
    message_count: 1,
    label_ids: ["INBOX"],
    ai_confidence: 0.99,
    ai_provider_id: "rules",
    created_at: "2026-12-15T16:00:00Z",
    updated_at: "2026-12-15T16:00:00Z",
    ...overrides,
  };
}

describe("notificationBundles pure logic", () => {
  it("extracts unique tickers in order of first appearance with subject -> snippet -> body fallback", () => {
    expect(
      extractTickersFromText("Your limit buy order for AAPL and $MSFT was filled (AAPL)"),
    ).toEqual(["AAPL", "MSFT"]);

    expect(extractTickersFromText("Order executed: Bought 3 shares of BRK.B")).toEqual([
      "BRK.B",
    ]);

    expect(extractTickersFromText("URGENT ACCOUNT NOTICE FOR YOUR ORDER")).toEqual([]);

    const snippetFallback = makeAlert({
      id: "snip-1",
      subject: "Your Robinhood order was filled",
      snippet: "You bought 5 shares of NVDA at $138.40.",
    });
    expect(extractTickersFromThread(snippetFallback)).toEqual(["NVDA"]);

    const bodyFallback = makeAlert({
      id: "body-1",
      subject: "Your Robinhood order was filled",
      snippet: "Order details inside.",
    });
    expect(
      extractTickersFromThread(bodyFallback, "Execution confirmation: Bought 2 shares of $VOO"),
    ).toEqual(["VOO"]);
  });

  it("formats 7 distinct tickers as 5 + '+2' and handles zero-ticker alerts cleanly", () => {
    expect(
      formatBundleSummary(7, ["AAPL", "MSFT", "NVDA", "TSLA", "AMZN", "META", "GOOGL"]),
    ).toBe("7 alerts: AAPL, MSFT, NVDA, TSLA, AMZN +2");

    expect(formatBundleSummary(3, ["AAPL", "MSFT", "NVDA"])).toBe(
      "3 alerts: AAPL, MSFT, NVDA",
    );

    expect(formatBundleSummary(4, [])).toBe("4 alerts");
  });

  it("groups per sender per calendar day, keeps unparseable alerts counted & expanded with none lost", () => {
    const day1Tickers = ["AAPL", "MSFT", "NVDA", "TSLA", "AMZN", "META", "GOOGL"];
    const day1Alerts: Thread[] = [
      ...day1Tickers.map((ticker, idx) =>
        makeAlert({
          id: `rh-d1-${idx}`,
          subject: `Your market buy order for ${ticker} was executed`,
          snippet: `Bought 1 share of ${ticker}.`,
          last_message_at: `2026-12-15T1${8 - idx}:00:00Z`,
          is_unread: idx === 0,
        }),
      ),
      makeAlert({
        id: "rh-d1-unparseable",
        subject: "Your Robinhood account notice",
        snippet: "Account summary is ready to view.",
        last_message_at: "2026-12-15T10:30:00Z",
      }),
    ];
    const day2Alerts: Thread[] = [
      makeAlert({
        id: "rh-d2-1",
        subject: "Your market buy order for AMD was executed",
        last_message_at: "2026-12-14T17:00:00Z",
      }),
      makeAlert({
        id: "rh-d2-2",
        subject: "Your limit sell order for AMD was canceled",
        last_message_at: "2026-12-14T15:00:00Z",
      }),
    ];
    const otherSender = makeAlert({
      id: "ci-1",
      subject: "[CI] build passed",
      participants: [{ name: "Build Runner", email: "ci@northstar-demo.example" }],
      last_message_at: "2026-12-15T11:00:00Z",
    });

    const threads = [...day1Alerts, otherSender, ...day2Alerts];
    const collapsed = buildNotificationListRows(threads, {
      bundlingActive: true,
      prefs: DEFAULT_SENDER_BUNDLE_PREFS,
      expandedBundleIds: new Set(),
      getDayKey: utcCalendarDayKey,
    });

    // 2 bundles (Dec 15 + Dec 14) + 1 unbundled CI row = 3 rows
    expect(collapsed).toHaveLength(3);
    expect(collapsed[0].kind).toBe("bundle");
    expect(collapsed[1].kind).toBe("thread");
    expect(collapsed[2].kind).toBe("bundle");

    if (collapsed[0].kind === "bundle") {
      expect(collapsed[0].bundle.count).toBe(8);
      expect(collapsed[0].bundle.threads).toHaveLength(8);
      expect(collapsed[0].bundle.threads.map((t) => t.id)).toContain("rh-d1-unparseable");
      expect(collapsed[0].bundle.summary).toBe(
        "8 alerts: AAPL, MSFT, NVDA, TSLA, AMZN +2",
      );
      expect(collapsed[0].bundle.visibleTickers).toEqual([
        "AAPL",
        "MSFT",
        "NVDA",
        "TSLA",
        "AMZN",
      ]);
      expect(collapsed[0].bundle.overflowCount).toBe(2);
      expect(collapsed[0].bundle.latestMessageAt).toBe("2026-12-15T18:00:00Z");
    }

    if (collapsed[2].kind === "bundle") {
      expect(collapsed[2].bundle.count).toBe(2);
      expect(collapsed[2].bundle.summary).toBe("2 alerts: AMD");
    }

    // Expanding day 1 bundle exposes EVERY alert inside (count === expanded alert count)
    const expanded = buildNotificationListRows(threads, {
      bundlingActive: true,
      prefs: DEFAULT_SENDER_BUNDLE_PREFS,
      expandedBundleIds: new Set(["bundle:robinhood.com:2026-12-15"]),
      getDayKey: utcCalendarDayKey,
    });
    const expandedChildren = expanded.filter(
      (row) => row.kind === "thread" && row.inBundleId === "bundle:robinhood.com:2026-12-15",
    );
    expect(expandedChildren).toHaveLength(8);
    expect(expandedChildren.map((r) => r.id)).toContain("rh-d1-unparseable");
  });

  it("supports body fallback via fetchedThreadsById", () => {
    const t1 = makeAlert({
      id: "b1",
      subject: "Robinhood update",
      snippet: "Tap to view details.",
      last_message_at: "2026-12-15T16:00:00Z",
    });
    const t2 = makeAlert({
      id: "b2",
      subject: "Robinhood update",
      snippet: "Tap to view details.",
      last_message_at: "2026-12-15T15:00:00Z",
    });
    const fetched: Record<string, FetchedThread> = {
      b1: {
        thread: t1,
        labels: [],
        messages: [
          {
            id: "m1",
            thread_id: "b1",
            account_id: "acc-1",
            provider_message_id: "pm1",
            from_addr: { name: "Robinhood", email: "alerts@robinhood.com" },
            to_addrs: [],
            cc_addrs: [],
            bcc_addrs: [],
            subject: t1.subject,
            snippet: t1.snippet,
            body_text: "Confirmed: Bought 10 shares of $QQQ",
            body_html: null,
            sent_at: t1.last_message_at,
            is_unread: false,
            is_draft: false,
            has_attachments: false,
            label_ids: [],
            created_at: t1.created_at,
          },
        ],
      },
    };
    const rows = buildNotificationListRows([t1, t2], {
      bundlingActive: true,
      prefs: DEFAULT_SENDER_BUNDLE_PREFS,
      expandedBundleIds: new Set(),
      fetchedThreadsById: fetched,
      getDayKey: utcCalendarDayKey,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].kind === "bundle" && rows[0].bundle.summary).toBe("2 alerts: QQQ");
  });
});

describe("Notification bundling UI, keyboard Enter expand/collapse, and per-sender toggle", () => {
  const ACCOUNTS: Account[] = [
    {
      id: "acc-demo-personal",
      provider: "gmail",
      email: "alex.morgan@hearth-demo.example",
      display_name: "Personal",
      created_at: "2026-12-14T09:00:00Z",
      updated_at: "2026-12-14T09:00:00Z",
    },
    {
      id: "acc-demo-work",
      provider: "gmail",
      email: "alex@northstar-demo.example",
      display_name: "Work",
      created_at: "2026-12-14T09:00:00Z",
      updated_at: "2026-12-14T09:00:00Z",
    },
  ];

  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  function press(key: string) {
    return act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );
    });
  }

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true });
    if (!globalThis.ResizeObserver) {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;
    }
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("renders demo Robinhood bundle with 7 tickers -> 5 + '+2', expands all 8 alerts on Enter, navigates with j/k, and toggles per sender", async () => {
    const onSetSenderBundleEnabled = vi.fn();
    const initialPrefs: SenderBundlePref[] = [...DEFAULT_SENDER_BUNDLE_PREFS];

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={BROWSER_DEMO_THREADS}
          accounts={ACCOUNTS}
          initialCategoryId="notifications"
          onSetSenderBundleEnabled={onSetSenderBundleEnabled}
          api={{ enqueueOp: vi.fn(), undoOp: vi.fn() }}
        />,
      );
    });

    // Collapsed bundle row shows summary with 5 tickers + "+2" and all 8 alerts counted
    const bundleRow = container.querySelector<HTMLElement>(".bundle-row");
    expect(bundleRow).not.toBeNull();
    expect(bundleRow?.getAttribute("aria-expanded")).toBe("false");
    expect(bundleRow?.textContent).toContain("Robinhood");
    expect(bundleRow?.textContent).toContain(
      "8 alerts: AAPL, MSFT, NVDA, TSLA, AMZN +2",
    );
    expect(container.querySelectorAll("[data-bundle-child]")).toHaveLength(0);

    // Enter expands the focused bundle row to show EVERY alert inside (8 alerts, including unparseable)
    await press("Enter");
    expect(bundleRow?.getAttribute("aria-expanded")).toBe("true");
    const children = container.querySelectorAll("[data-bundle-child]");
    expect(children).toHaveLength(8);
    expect(container.querySelector('[data-thread-id="thr-demo-rh-8"]')).not.toBeNull();

    // j navigates into the first child alert, k returns focus to the bundle header
    await press("j");
    expect(
      container
        .querySelector('[data-thread-id="thr-demo-rh-1"]')
        ?.getAttribute("aria-selected"),
    ).toBe("true");
    await press("k");
    expect(bundleRow?.getAttribute("aria-selected")).toBe("true");

    // Enter again collapses the bundle cleanly
    await press("Enter");
    expect(bundleRow?.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelectorAll("[data-bundle-child]")).toHaveLength(0);

    // Clicking Unbundle right on the bundle row disables bundling for robinhood.com and shows all 8 rows unbundled
    const unbundleBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="bundle-toggle-robinhood.com"]',
    )!;
    expect(unbundleBtn).not.toBeNull();
    await act(async () => {
      unbundleBtn.click();
    });
    expect(onSetSenderBundleEnabled).toHaveBeenCalledWith(
      "robinhood.com",
      false,
      "Robinhood",
    );
    expect(container.querySelector(".bundle-row")).toBeNull();
    expect(container.querySelector('[data-thread-id="thr-demo-rh-1"]')).not.toBeNull();
    expect(container.querySelector('[data-thread-id="thr-demo-rh-8"]')).not.toBeNull();

    // Hover bar must not render a row-bundle-toggle-* button; re-bundling lives in the context menu
    expect(container.querySelector('[data-testid^="row-bundle-toggle-"]')).toBeNull();
    expect(container.querySelector('.row-actions-hover .btn-bundle-toggle')).toBeNull();

    // Right-clicking an unbundled Robinhood row offers "Group Robinhood by day" and re-enables bundling
    const rhRow = container.querySelector<HTMLElement>('[data-thread-id="thr-demo-rh-1"]')!;
    expect(rhRow).not.toBeNull();
    await act(async () => {
      rhRow.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 120,
          clientY: 160,
        }),
      );
    });
    const rebundleMenuItem = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((btn) => btn.textContent?.includes("Group Robinhood by day"));
    expect(rebundleMenuItem).toBeDefined();
    await act(async () => {
      rebundleMenuItem!.click();
    });
    expect(onSetSenderBundleEnabled).toHaveBeenLastCalledWith(
      "robinhood.com",
      true,
      "Robinhood",
    );
    expect(container.querySelector(".bundle-row")).not.toBeNull();
    expect(initialPrefs[0].enabled).toBe(true);
  });

  it("bundles Robinhood order alerts in Updates (All) AND Updates › Notifications while keeping non-notification Updates threads unbundled (AC 6)", async () => {
    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={BROWSER_DEMO_THREADS}
          accounts={ACCOUNTS}
          initialCategoryId="updates"
          api={{ enqueueOp: vi.fn(), undoOp: vi.fn() }}
        />,
      );
    });

    // In Updates (All): Robinhood order alerts bundle into a single day bundle row,
    // while Receipts / Shipping / Security threads remain visible unbundled rows.
    const allBundleRow = container.querySelector<HTMLElement>(".bundle-row");
    expect(allBundleRow).not.toBeNull();
    expect(allBundleRow?.textContent).toContain("Robinhood");
    expect(allBundleRow?.textContent).toContain("8 alerts: AAPL, MSFT, NVDA, TSLA, AMZN +2");
    expect(container.querySelector('[data-thread-id="thr-demo-3"]')).not.toBeNull();
    expect(container.querySelector('[data-thread-id="thr-demo-ship-1"]')).not.toBeNull();
    expect(container.querySelector('[data-thread-id="thr-demo-sec-1"]')).not.toBeNull();

    // Switching to Updates › Notifications keeps Robinhood bundled and hides Receipts/Shipping/Security
    const notifSubTab = container.querySelector<HTMLButtonElement>(
      '[data-testid="updates-sublabel-notifications"]',
    )!;
    await act(async () => {
      notifSubTab.click();
    });
    expect(container.querySelector(".bundle-row")?.textContent).toContain("Robinhood");
    expect(container.querySelector('[data-thread-id="thr-demo-3"]')).toBeNull();

    // Switching to Updates › Receipts disables bundling and shows only Receipts
    const receiptsSubTab = container.querySelector<HTMLButtonElement>(
      '[data-testid="updates-sublabel-receipts"]',
    )!;
    await act(async () => {
      receiptsSubTab.click();
    });
    expect(container.querySelector(".bundle-row")).toBeNull();
    expect(container.querySelector('[data-thread-id="thr-demo-3"]')).not.toBeNull();
  });

  it("defensively deduplicates duplicate thread IDs in notification bundles and excludes snoozed threads from Updates sub-label counts", () => {
    const t1 = makeAlert({
      id: "rh-dup-1",
      subject: "Your buy order for AAPL was executed",
      last_message_at: "2026-12-15T16:00:00Z",
      category_id: "updates",
      sub_category_id: "notifications",
    });
    const t2 = makeAlert({
      id: "rh-dup-2",
      subject: "Your buy order for MSFT was executed",
      last_message_at: "2026-12-15T15:00:00Z",
      category_id: "updates",
      sub_category_id: "notifications",
    });
    const snoozed = makeAlert({
      id: "rh-snoozed-1",
      subject: "Your buy order for NVDA was executed",
      last_message_at: "2026-12-15T14:00:00Z",
      category_id: "updates",
      sub_category_id: "notifications",
      snoozed_until: "2026-12-16T14:00:00Z",
    });

    const rows = buildNotificationListRows([t1, t2, t1, t2], {
      bundlingActive: true,
      prefs: DEFAULT_SENDER_BUNDLE_PREFS,
      expandedBundleIds: new Set(["bundle:robinhood.com:2026-12-15"]),
      getDayKey: utcCalendarDayKey,
    });
    expect(rows[0].kind).toBe("bundle");
    if (rows[0].kind === "bundle") {
      expect(rows[0].bundle.count).toBe(2);
      expect(rows[0].bundle.threads).toHaveLength(2);
    }
    const children = rows.filter((r) => r.kind === "thread");
    expect(children).toHaveLength(2);

    const subCounts = computeUpdatesSubCategoryCounts(
      [t1, t2, snoozed],
      DEFAULT_SPLIT_CATEGORIES,
      "all",
    );
    expect(subCounts.all).toBe(2);
    expect(subCounts.bySlug.notifications).toBe(2);
  });

  it("refetches cached thread details when message_count updates and keeps middle-panel count aligned with hydrated messages", async () => {
    const makeMessage = (id: string, sentAt: string) => ({
      id,
      thread_id: "thr-sync-count",
      account_id: "acc-1",
      provider_message_id: id,
      from_addr: { name: "Alex", email: "alex@example.com" },
      to_addrs: [{ name: "Sam", email: "sam@example.com" }],
      cc_addrs: [],
      bcc_addrs: [],
      subject: "Conversation Count",
      snippet: `Body ${id}`,
      body_text: `Body ${id}`,
      body_html: null,
      sent_at: sentAt,
      is_unread: false,
      is_draft: false,
      has_attachments: false,
      label_ids: ["INBOX"],
      created_at: sentAt,
    });

    const initialThread: Thread = makeAlert({
      id: "thr-sync-count",
      category_id: "primary",
      subject: "Conversation Count",
      message_count: 2,
      last_message_at: "2026-12-15T15:00:00Z",
    });

    const updatedThread: Thread = {
      ...initialThread,
      message_count: 4,
      last_message_at: "2026-12-15T16:00:00Z",
    };

    const getThread = vi
      .fn<() => Promise<FetchedThread>>()
      .mockResolvedValueOnce({
        thread: initialThread,
        labels: [],
        messages: [
          makeMessage("m1", "2026-12-15T14:00:00Z"),
          makeMessage("m2", "2026-12-15T15:00:00Z"),
        ],
      })
      .mockResolvedValueOnce({
        thread: updatedThread,
        labels: [],
        messages: [
          makeMessage("m1", "2026-12-15T14:00:00Z"),
          makeMessage("m2", "2026-12-15T15:00:00Z"),
          makeMessage("m3", "2026-12-15T15:30:00Z"),
          makeMessage("m4", "2026-12-15T16:00:00Z"),
        ],
      });

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={[initialThread]}
          accounts={ACCOUNTS}
          initialCategoryId="primary"
          api={{ enqueueOp: vi.fn(), undoOp: vi.fn(), getThread }}
        />,
      );
    });

    expect(getThread).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".row-msg-count")?.textContent?.trim()).toBe("[2]");
    expect(container.querySelector(".thread-meta-bar")?.textContent).toContain("2 messages");

    // Simulate background sync updating the thread to 4 messages: cached 2-message snapshot must refresh.
    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={[updatedThread]}
          accounts={ACCOUNTS}
          initialCategoryId="primary"
          api={{ enqueueOp: vi.fn(), undoOp: vi.fn(), getThread }}
        />,
      );
    });

    expect(getThread).toHaveBeenCalledTimes(2);
    expect(container.querySelector(".row-msg-count")?.textContent?.trim()).toBe("[4]");
    expect(container.querySelector(".thread-meta-bar")?.textContent).toContain("4 messages");
  });
});
