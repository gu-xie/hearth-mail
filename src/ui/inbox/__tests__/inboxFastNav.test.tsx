// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, Operation, Thread } from "../../../contracts";
import { SplitInboxView } from "../SplitInboxView";
import { decodeHtmlEntities } from "../VirtualizedThreadList";
import { DEFAULT_SPLIT_CATEGORIES, type InboxApiAdapter } from "../inboxState";

const ACCOUNTS: Account[] = [
  {
    id: "acc-personal",
    provider: "gmail",
    email: "maya@hearthdemo.dev",
    display_name: "Personal Gmail",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T09:00:00Z",
  },
  {
    id: "acc-work",
    provider: "outlook",
    email: "maya@pinecone.studio",
    display_name: "Work Outlook",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T09:00:00Z",
  },
];

function makeThread(index: number, overrides: Partial<Thread> = {}): Thread {
  const padded = String(index).padStart(2, "0");
  return {
    id: `t-${padded}`,
    account_id: index % 2 === 0 ? "acc-personal" : "acc-work",
    provider_thread_id: `pt-${padded}`,
    subject: `Thread Subject ${padded}`,
    snippet: `Snippet ${padded}`,
    participants: [{ name: `Sender ${padded}`, email: `sender${padded}@example.com` }],
    category_id: "important",
    is_unread: true,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: `2026-12-14T10:${String(59 - (index % 60)).padStart(2, "0")}:00Z`,
    message_count: 1,
    label_ids: [],
    ai_confidence: 0.92,
    ai_provider_id: "strix",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T10:00:00Z",
    ...overrides,
  };
}

function makeOp(threadId: string, kind: Operation["kind"], seq: number): Operation {
  return {
    id: `op-${seq}`,
    account_id: "acc-personal",
    thread_id: threadId,
    kind,
    payload_json: null,
    status: "pending",
    attempts: 0,
    max_attempts: 3,
    last_error: null,
    available_at: "2026-12-14T11:00:00Z",
    created_at: "2026-12-14T11:00:00Z",
    updated_at: "2026-12-14T11:00:00Z",
  };
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function press(key: string, init: KeyboardEventInit = {}, target: EventTarget = document) {
  return act(async () => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }),
    );
  });
}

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
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Async optimistic auto-mark-as-read on fast navigation", () => {
  it("does NOT mark read on passive mount or refresh, and fires independent async mark_read ops for 10+ rapid clicks with deduplication", async () => {
    const threads = Array.from({ length: 12 }, (_, i) => makeThread(i));
    const resolvers = new Map<string, () => void>();
    let seq = 0;
    const enqueueOp = vi.fn(
      (req) =>
        new Promise<Operation>((resolve) => {
          const id = ++seq;
          resolvers.set(req.thread_id, () =>
            resolve(makeOp(req.thread_id, req.kind, id)),
          );
        }),
    );
    const api: InboxApiAdapter = {
      enqueueOp,
      undoOp: vi.fn(async (id) => makeOp("t-00", "mark_unread", Number(id.slice(3)) || 1)),
    };

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          initialCategoryId="all"
          api={api}
        />,
      );
    });

    // Passive mount must NEVER mark the initially selected unread thread read
    expect(enqueueOp).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-thread-id="t-00"]')?.classList.contains("unread"),
    ).toBe(true);

    // Passive refresh (SET_THREADS) must also NOT auto-mark read
    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={[...threads]}
          accounts={ACCOUNTS}
          initialCategoryId="all"
          api={api}
        />,
      );
    });
    expect(enqueueOp).not.toHaveBeenCalled();

    // Rapidly click through 10 unread threads BEFORE any promise resolves
    for (let i = 0; i < 10; i++) {
      const id = `t-${String(i).padStart(2, "0")}`;
      const row = container.querySelector<HTMLElement>(`[data-thread-id="${id}"]`)!;
      expect(row).not.toBeNull();
      await act(async () => {
        row.click();
      });
      // Immediately cleared in UI without waiting on network/IPC
      expect(
        container.querySelector(`[data-thread-id="${id}"]`)?.classList.contains("unread"),
      ).toBe(false);
    }

    // All 10 independent mark_read ops fired concurrently
    expect(enqueueOp).toHaveBeenCalledTimes(10);
    for (let i = 0; i < 10; i++) {
      const id = `t-${String(i).padStart(2, "0")}`;
      expect(enqueueOp).toHaveBeenCalledWith(
        expect.objectContaining({ thread_id: id, kind: "mark_read" }),
      );
    }

    // Silent auto-read must NOT show a noisy Undo toast
    expect(container.querySelector(".toast.visible")).toBeNull();

    // Clicking an already-clicked in-flight thread again must NOT double-fire
    const row0 = container.querySelector<HTMLElement>('[data-thread-id="t-00"]')!;
    await act(async () => {
      row0.click();
    });
    expect(enqueueOp).toHaveBeenCalledTimes(10);

    // Category unread count dropped optimistically from 12 to 2
    const inboxCountPill = container.querySelector(".nav-inbox-row .count-pill");
    expect(inboxCountPill?.textContent).toBe("2");

    // Resolve all 10 in-flight promises cleanly
    await act(async () => {
      for (const resolve of resolvers.values()) resolve();
    });
    expect(enqueueOp).toHaveBeenCalledTimes(10);
  });

  it("preserves manual U mark-unread while selected and naturally marks read again after navigating away and back", async () => {
    const threads = [
      makeThread(0, { is_unread: false }),
      makeThread(1, { is_unread: true }),
    ];
    let seq = 0;
    const enqueueOp = vi.fn(async (req) => makeOp(req.thread_id, req.kind, ++seq));
    const api: InboxApiAdapter = {
      enqueueOp,
      undoOp: vi.fn(async () => makeOp("t-00", "mark_read", 99)),
    };

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          initialCategoryId="all"
          api={api}
        />,
      );
    });

    // User presses U on selected t-00 to mark it Unread
    await press("u");
    expect(enqueueOp).toHaveBeenLastCalledWith(
      expect.objectContaining({ thread_id: "t-00", kind: "mark_unread" }),
    );
    expect(
      container.querySelector('[data-thread-id="t-00"]')?.classList.contains("unread"),
    ).toBe(true);

    // Clicking or pressing Enter on t-00 while it remains manually marked unread must NOT flip it back to read
    await act(async () => {
      container.querySelector<HTMLElement>('[data-thread-id="t-00"]')!.click();
    });
    await press("Enter");
    expect(enqueueOp).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector('[data-thread-id="t-00"]')?.classList.contains("unread"),
    ).toBe(true);

    // Navigate to t-01 via J -> marks t-01 read and clears manual-unread guard on t-00
    await press("j");
    expect(enqueueOp).toHaveBeenCalledTimes(2);
    expect(enqueueOp).toHaveBeenLastCalledWith(
      expect.objectContaining({ thread_id: "t-01", kind: "mark_read" }),
    );
    expect(
      container.querySelector('[data-thread-id="t-01"]')?.classList.contains("unread"),
    ).toBe(false);

    // Returning to t-00 via K now naturally marks t-00 read
    await press("k");
    expect(enqueueOp).toHaveBeenCalledTimes(3);
    expect(enqueueOp).toHaveBeenLastCalledWith(
      expect.objectContaining({ thread_id: "t-00", kind: "mark_read" }),
    );
    expect(
      container.querySelector('[data-thread-id="t-00"]')?.classList.contains("unread"),
    ).toBe(false);
  });

  it("reverts failed background mark_read without yanking selection away from the user's current thread", async () => {
    const threads = [makeThread(0), makeThread(1)];
    let rejectFirst!: (err: Error) => void;
    const enqueueOp = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<Operation>((_resolve, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockResolvedValueOnce(makeOp("t-01", "mark_read", 2));
    const api: InboxApiAdapter = { enqueueOp, undoOp: vi.fn() };

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          initialCategoryId="all"
          api={api}
        />,
      );
    });

    await act(async () => {
      container.querySelector<HTMLElement>('[data-thread-id="t-00"]')!.click();
    });
    await act(async () => {
      container.querySelector<HTMLElement>('[data-thread-id="t-01"]')!.click();
    });

    // Reject first thread's background mark_read
    await act(async () => {
      rejectFirst(new Error("network"));
    });

    // t-00 reverts to unread, but selection stays on t-01!
    expect(
      container.querySelector('[data-thread-id="t-00"]')?.classList.contains("unread"),
    ).toBe(true);
    expect(
      container.querySelector('[data-thread-id="t-01"]')?.getAttribute("aria-selected"),
    ).toBe("true");
  });
});

describe("ArrowLeft / ArrowRight category cycling", () => {
  it("cycles through Inbox and sidebar label categories with wrap-around and respects modal/input guards", async () => {
    const threads = [
      makeThread(0, { category_id: "important" }),
      makeThread(1, { category_id: "needs-reply" }),
    ];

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

    const title = () => container.querySelector(".list-title")?.textContent;
    expect(title()).toBe("Inbox");

    // ArrowRight: Inbox -> Important -> Needs Reply -> Newsletters -> Receipts -> Notifications -> Inbox (wrap)
    await press("ArrowRight");
    expect(title()).toBe("Important");
    await press("ArrowRight");
    expect(title()).toBe("Needs Reply");
    await press("ArrowRight");
    expect(title()).toBe("Newsletters");
    await press("ArrowRight");
    expect(title()).toBe("Receipts");
    await press("ArrowRight");
    expect(title()).toBe("Notifications");
    await press("ArrowRight");
    expect(title()).toBe("Inbox");

    // ArrowLeft wraps cleanly from Inbox -> Notifications -> Receipts
    await press("ArrowLeft");
    expect(title()).toBe("Notifications");
    await press("ArrowLeft");
    expect(title()).toBe("Receipts");

    // Modifier keys must be ignored
    await press("ArrowRight", { metaKey: true });
    await press("ArrowRight", { ctrlKey: true });
    await press("ArrowRight", { altKey: true });
    await press("ArrowRight", { shiftKey: true });
    expect(title()).toBe("Receipts");

    // When Shortcuts HUD (?) is open, ArrowLeft/ArrowRight are ignored AND HUD documents ← / →
    await press("?", { shiftKey: true });
    const hud = container.querySelector('[role="dialog"][aria-label="Keyboard Shortcuts"]');
    expect(hud).not.toBeNull();
    expect(hud?.textContent).toContain("Previous / next category");
    expect(hud?.textContent).toContain("←");
    expect(hud?.textContent).toContain("→");
    await press("ArrowRight");
    expect(title()).toBe("Receipts");
    await press("Escape");

    // When Spotlight Search (/) is open, ArrowLeft/ArrowRight do NOT switch categories
    await press("/");
    const searchInput = container.querySelector<HTMLInputElement>(".mail-search-main-input")!;
    await press("ArrowRight", {}, searchInput);
    expect(title()).toBe("Receipts");
    await press("Escape", {}, searchInput);
  });
});

describe("Duplicative account/category labels, HTML entity decoding, sync feedback, and auto-load-on-scroll", () => {
  it("shows account badges ONLY in multi-account All Accounts view and hides them when scoped to one account or with a single account", async () => {
    const threads = [
      makeThread(0, { account_id: "acc-personal", category_id: "important" }),
      makeThread(1, { account_id: "acc-work", category_id: "receipts" }),
    ];

    // Multi-account + All Accounts + All Inbox: account tags AND category pills shown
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
    expect(container.querySelectorAll(".acct-tag")).toHaveLength(2);
    expect(container.querySelectorAll(".cat-pill")).toHaveLength(2);

    // Scoped to a specific category -> redundant category pills hidden
    await press("ArrowRight"); // Important
    expect(container.querySelectorAll(".cat-pill")).toHaveLength(0);
    expect(container.querySelectorAll(".acct-tag")).toHaveLength(1);

    // Scoped to a single account via Ctrl+1 -> account badges hidden
    await press("1", { ctrlKey: true });
    expect(container.querySelectorAll(".acct-tag")).toHaveLength(0);

    // Switching back to All Accounts via Ctrl+0 restores account badges
    await press("0", { ctrlKey: true });
    expect(container.querySelectorAll(".acct-tag")).toHaveLength(1);

    // Only 1 account total even in All Accounts -> account badges hidden
    await act(async () => {
      root.render(
        <SplitInboxView
          key="single-account"
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={[threads[0]]}
          accounts={[ACCOUNTS[0]]}
          initialCategoryId="all"
        />,
      );
    });
    expect(container.querySelectorAll(".acct-tag")).toHaveLength(0);
  });

  it("decodes HTML entities in thread row snippets and subjects", async () => {
    expect(decodeHtmlEntities("You&#39;ve got &quot;mail&quot; &amp; &lt;more&gt;&nbsp;here")).toBe(
      'You\'ve got "mail" & <more> here',
    );
    expect(decodeHtmlEntities("Don&#x27;t miss it&#8217;s live")).toBe(
      "Don't miss it\u2019s live",
    );

    const threads = [
      makeThread(0, {
        subject: "Q4 &amp; Roadmap &mdash; Don&#39;t Miss",
        snippet: "You&#39;ve been invited to &quot;Review&quot;&nbsp;&lt;today&gt;",
      }),
    ];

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

    expect(container.querySelector(".row-subject")?.textContent).toBe(
      "Q4 & Roadmap \u2014 Don't Miss",
    );
    expect(container.querySelector(".row-snippet")?.textContent).toBe(
      'You\'ve been invited to "Review" <today>',
    );
  });

  it("auto-loads older threads when scrolling near bottom and shows only a subtle spinner while loading", async () => {
    const threads = Array.from({ length: 25 }, (_, i) => makeThread(i));
    const onLoadOlderThreads = vi.fn();

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          initialCategoryId="all"
          hasOlderThreads
          onLoadOlderThreads={onLoadOlderThreads}
        />,
      );
    });

    // No permanent Load older mail button
    expect(container.querySelector(".load-older-btn")).toBeNull();
    expect(onLoadOlderThreads).not.toHaveBeenCalled();

    const listEl = container.querySelector<HTMLElement>(
      '[data-testid="virtualized-thread-list"]',
    )!;
    Object.defineProperty(listEl, "clientHeight", { value: 600, configurable: true });
    Object.defineProperty(listEl, "scrollHeight", { value: 25 * 82, configurable: true });

    // Scrolling near top does NOT trigger
    listEl.scrollTop = 100;
    await act(async () => {
      listEl.dispatchEvent(new Event("scroll"));
    });
    expect(onLoadOlderThreads).not.toHaveBeenCalled();

    // Scrolling within 300px of bottom triggers automatically once
    listEl.scrollTop = 25 * 82 - 600 - 200;
    await act(async () => {
      listEl.dispatchEvent(new Event("scroll"));
    });
    expect(onLoadOlderThreads).toHaveBeenCalledTimes(1);

    // Further scroll events before new threads arrive do NOT duplicate the call
    listEl.scrollTop = 25 * 82 - 600 - 100;
    await act(async () => {
      listEl.dispatchEvent(new Event("scroll"));
    });
    expect(onLoadOlderThreads).toHaveBeenCalledTimes(1);

    // While loadingOlderThreads is true, renders minimal subtle spinner row
    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          initialCategoryId="all"
          hasOlderThreads
          loadingOlderThreads
          onLoadOlderThreads={onLoadOlderThreads}
        />,
      );
    });
    expect(
      container.querySelector('[data-testid="thread-list-loading-more"]'),
    ).not.toBeNull();
    expect(container.querySelector(".thread-list-spinner")).not.toBeNull();
  });

  it("shows quiet bottom active-sync count with zero animations while syncing and hides completely when idle", async () => {
    const threads = [makeThread(0)];

    // Idle -> footer is completely hidden, no topbar animation, no sync-feedback banner
    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          initialCategoryId="all"
          isSyncing={false}
        />,
      );
    });
    const syncBtn = () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Sync now"]')!;
    expect(container.querySelector('[data-testid="list-sync-footer"]')).toBeNull();
    expect(container.querySelector(".list-topbar-sync-bar")).toBeNull();
    expect(container.querySelector(".sync-feedback")).toBeNull();
    expect(syncBtn().classList.contains("is-syncing")).toBe(false);
    expect(syncBtn().classList.contains("is-synced")).toBe(false);

    // 1 account syncing -> quiet bottom footer text, zero animation classes
    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          initialCategoryId="all"
          isSyncing={true}
          syncProgress={{
            "acc-personal": { phase: "syncing", processed: 3, total: 10 },
          }}
        />,
      );
    });
    expect(container.querySelector('[data-testid="list-sync-footer"]')?.textContent).toBe(
      "Syncing 1 account…",
    );
    expect(container.querySelector(".list-topbar-sync-bar")).toBeNull();
    expect(container.querySelector(".sync-feedback")).toBeNull();
    expect(syncBtn().classList.contains("is-syncing")).toBe(false);

    // 2 accounts syncing -> plural count
    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          initialCategoryId="all"
          isSyncing={true}
          syncProgress={{
            "acc-personal": { phase: "syncing", processed: 3, total: 10 },
            "acc-work": { phase: "syncing", processed: 1, total: 5 },
          }}
        />,
      );
    });
    expect(container.querySelector('[data-testid="list-sync-footer"]')?.textContent).toBe(
      "Syncing 2 accounts…",
    );

    // Back to idle -> footer disappears completely, no green flash
    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          initialCategoryId="all"
          isSyncing={false}
          syncProgress={{}}
        />,
      );
    });
    expect(container.querySelector('[data-testid="list-sync-footer"]')).toBeNull();
    expect(syncBtn().classList.contains("is-synced")).toBe(false);

    // Sync failure -> top sync-feedback shows error only, bottom footer stays hidden
    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          initialCategoryId="all"
          isSyncing={false}
          syncFailures={{ "acc-personal": true }}
        />,
      );
    });
    expect(container.querySelector('[data-testid="list-sync-footer"]')).toBeNull();
    expect(container.querySelector(".sync-feedback")?.textContent).toContain(
      "Sync failed · showing cached mail",
    );
  });
});

describe("Automatic async batch classification of visible unclassified threads", () => {
  it("auto-batches visible unclassified threads after debounce, skips evaluated Other & spam threads, deduplicates, and pauses on classifyError", async () => {
    vi.useFakeTimers();
    const threads = [
      ...Array.from({ length: 30 }, (_, i) =>
        makeThread(i, { category_id: null, ai_provider_id: null, ai_confidence: null }),
      ),
      makeThread(50, { category_id: null, ai_provider_id: "strix", ai_confidence: 0.42 }),
      makeThread(51, { category_id: "cat-spam", label_ids: ["SPAM"], ai_provider_id: null }),
    ];
    const onClassifyBacklog = vi.fn();

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          initialCategoryId="all"
          activeClassifierId="strix"
          activeClassifierKind="jev_compatible"
          onClassifyBacklog={onClassifyBacklog}
        />,
      );
    });

    // Idle unclassified nag banner is gone
    expect(container.querySelector(".classify-feedback")).toBeNull();
    // Debounced — has not fired synchronously
    expect(onClassifyBacklog).not.toHaveBeenCalled();

    // After 300ms debounce, batches visible slice (capped at <= 16)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(320);
    });
    expect(onClassifyBacklog).toHaveBeenCalledTimes(1);
    const firstCall = onClassifyBacklog.mock.calls[0][0];
    expect(firstCall.reclassifyAll).toBe(false);
    expect(firstCall.threadIds.length).toBeGreaterThan(0);
    expect(firstCall.threadIds.length).toBeLessThanOrEqual(16);
    expect(firstCall.limit).toBe(firstCall.threadIds.length);
    expect(firstCall.threadIds).not.toContain("t-50");
    expect(firstCall.threadIds).not.toContain("t-51");
    const firstBatchSet = new Set<string>(firstCall.threadIds);

    // Re-rendering with same threads must NOT re-trigger for already-attempted IDs
    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={[...threads]}
          accounts={ACCOUNTS}
          initialCategoryId="all"
          activeClassifierId="strix"
          activeClassifierKind="jev_compatible"
          onClassifyBacklog={onClassifyBacklog}
        />,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(350);
    });
    expect(onClassifyBacklog).toHaveBeenCalledTimes(1);

    // Scrolling down exposes unseen unclassified threads -> batches ONLY the new unseen IDs (never t-50 evaluated Other)
    const listEl = container.querySelector<HTMLElement>(
      '[data-testid="virtualized-thread-list"]',
    )!;
    listEl.scrollTop = 18 * 82;
    await act(async () => {
      listEl.dispatchEvent(new Event("scroll"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(350);
    });
    expect(onClassifyBacklog).toHaveBeenCalledTimes(2);
    const secondCall = onClassifyBacklog.mock.calls[1][0];
    expect(secondCall.threadIds.length).toBeGreaterThan(0);
    expect(secondCall.threadIds).not.toContain("t-50");
    expect(secondCall.threadIds).not.toContain("t-51");
    for (const id of secondCall.threadIds) {
      expect(firstBatchSet.has(id)).toBe(false);
    }

    // When classifyError is set, auto-triggering pauses (even for fresh unseen threads)
    const freshUnseen = [makeThread(99, { category_id: null, ai_provider_id: null, ai_confidence: null })];
    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={freshUnseen}
          accounts={ACCOUNTS}
          initialCategoryId="all"
          activeClassifierId="strix"
          activeClassifierKind="jev_compatible"
          classifyError="Classifier offline"
          onClassifyBacklog={onClassifyBacklog}
        />,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(onClassifyBacklog).toHaveBeenCalledTimes(2);
    expect(container.querySelector(".classify-feedback")?.textContent).toContain(
      "Classifier offline",
    );

    // When autoClassifyEnabled={false}, auto-triggering stays disabled
    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={freshUnseen}
          accounts={ACCOUNTS}
          initialCategoryId="all"
          autoClassifyEnabled={false}
          onClassifyBacklog={onClassifyBacklog}
        />,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(onClassifyBacklog).toHaveBeenCalledTimes(2);
  });
});

describe("Spam carve-out UI, optimistic mark/unmark spam with Undo, and remote image safety", () => {
  it("excludes cat-spam from Inbox splits & unread counts, isolates Spam in its dedicated sidebar row, blocks remote images in Spam, and supports Report Spam / Not Spam + Undo", async () => {
    const inboxThread = makeThread(0, {
      id: "t-inbox",
      category_id: "important",
      is_unread: true,
      subject: "Quarterly Board Update",
    });
    const spamThread = makeThread(1, {
      id: "t-spam",
      category_id: "cat-spam",
      label_ids: ["SPAM", "UNREAD"],
      is_unread: true,
      subject: "WIN A FREE PRIZE NOW",
    });
    const categoriesWithSpam = [
      ...DEFAULT_SPLIT_CATEGORIES,
      {
        id: "cat-spam",
        slug: "spam",
        name: "Spam",
        description: "Unsolicited bulk junk",
        sort_order: 99,
        is_system: true,
        color: null,
        icon: null,
      },
    ];
    let seq = 0;
    const enqueueOp = vi.fn(async (req) => makeOp(req.thread_id, req.kind, ++seq));
    const undoOp = vi.fn(async (opId) => makeOp("t-inbox", "unmark_spam", Number(opId.slice(3)) || 1));
    const onFolderChange = vi.fn();

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={categoriesWithSpam}
          threads={[inboxThread, spamThread]}
          accounts={ACCOUNTS}
          initialCategoryId="all"
          loadRemoteImagesByDefault={true}
          onFolderChange={onFolderChange}
          fetchedThreadsById={{
            "t-spam": {
              thread: spamThread,
              labels: [],
              messages: [
                {
                  id: "m-spam",
                  thread_id: "t-spam",
                  account_id: spamThread.account_id,
                  provider_message_id: "pm-spam",
                  from_addr: { name: "Spammer", email: "spam@evil.example" },
                  to_addrs: [{ email: "maya@hearthdemo.dev" }],
                  cc_addrs: [],
                  bcc_addrs: [],
                  subject: spamThread.subject,
                  snippet: spamThread.snippet,
                  body_text: "Claim prize",
                  body_html: '<p>Hello</p><img src="https://tracker.evil.example/px.png" alt="tracker" />',
                  sent_at: spamThread.last_message_at,
                  is_unread: true,
                  is_draft: false,
                  has_attachments: false,
                  headers_json: null,
                  label_ids: ["SPAM"],
                  created_at: spamThread.created_at,
                },
              ],
            },
          }}
          api={{ enqueueOp, undoOp }}
        />,
      );
    });

    // cat-spam is excluded from core Inbox split category list
    const splitCategoryLabels = Array.from(
      container.querySelectorAll(".nav-category-item"),
    ).map((el) => el.textContent?.trim());
    expect(splitCategoryLabels.some((label) => label?.includes("Spam"))).toBe(false);

    // Inbox unread count is 1 (only t-inbox, NOT t-spam)
    expect(container.querySelector(".nav-inbox-row .count-pill")?.textContent).toBe("1");
    expect(container.querySelector('[data-thread-id="t-inbox"]')).not.toBeNull();
    expect(container.querySelector('[data-thread-id="t-spam"]')).toBeNull();

    // Dedicated Spam sidebar row shows muted count 1 and switches to Spam folder
    const spamNav = container.querySelector<HTMLButtonElement>('[data-testid="sidebar-spam-nav"]')!;
    expect(spamNav).not.toBeNull();
    expect(spamNav.querySelector(".count-pill-muted")?.textContent).toBe("1");

    await act(async () => {
      spamNav.click();
    });
    expect(onFolderChange).toHaveBeenCalledWith("spam", "all");
    expect(container.querySelector(".list-title")?.textContent).toBe("Spam");
    expect(container.querySelector('[data-thread-id="t-spam"]')).not.toBeNull();
    expect(container.querySelector('[data-thread-id="t-inbox"]')).toBeNull();

    // Safety: remote images stay strictly blocked in Spam even when loadRemoteImagesByDefault=true
    expect(container.querySelector('[data-testid="spam-quarantine-banner"]')).not.toBeNull();
    expect(container.textContent).toContain("Remote images");

    // Click "Not Spam" in toolbar -> optimistic unmark_spam removes from Spam view + Undo restores
    const notSpamBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Not Spam"]')!;
    expect(notSpamBtn).not.toBeNull();
    await act(async () => {
      notSpamBtn.click();
    });
    expect(enqueueOp).toHaveBeenCalledWith(
      expect.objectContaining({ thread_id: "t-spam", kind: "unmark_spam" }),
    );
    expect(container.querySelector('[data-thread-id="t-spam"]')).toBeNull();

    // Undo (Z) restores t-spam back to Spam
    await press("z");
    expect(undoOp).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-thread-id="t-spam"]')).not.toBeNull();

    // Switch back to Inbox and Report Spam on t-inbox -> hides from Inbox and increments Spam count
    const inboxBtn = container.querySelector<HTMLButtonElement>(".nav-inbox-btn")!;
    await act(async () => {
      inboxBtn.click();
    });
    const reportSpamBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Report Spam"]')!;
    await act(async () => {
      reportSpamBtn.click();
    });
    expect(enqueueOp).toHaveBeenCalledWith(
      expect.objectContaining({ thread_id: "t-inbox", kind: "mark_spam" }),
    );
    expect(container.querySelector('[data-thread-id="t-inbox"]')).toBeNull();
    expect(spamNav.querySelector(".count-pill-muted")?.textContent).toBe("2");
  });
});
