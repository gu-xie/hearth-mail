// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, Operation, Thread } from "../../../contracts";
import { SplitInboxView } from "../SplitInboxView";
import { animateUndo } from "../triageMotion";
import {
  ACCOUNT_PALETTE,
  buildAccountColorMap,
  decodeHtmlEntities,
} from "../VirtualizedThreadList";
import {
  DEFAULT_SPLIT_CATEGORIES,
  SPAM_CATEGORY,
  type InboxApiAdapter,
} from "../inboxState";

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
    category_id: "needs-reply",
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
      makeThread(0, { category_id: "primary", needs_reply: true }),
      makeThread(1, { category_id: "updates", sub_category_id: "receipts" }),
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

    // ArrowRight: Inbox -> Primary -> Social -> Promotions -> Updates -> Needs Reply -> Inbox (Forums hidden when empty)
    await press("ArrowRight");
    expect(title()).toBe("Primary");
    await press("ArrowRight");
    expect(title()).toBe("Social");
    await press("ArrowRight");
    expect(title()).toBe("Promotions");
    await press("ArrowRight");
    expect(title()).toBe("Updates");
    await press("ArrowRight");
    expect(title()).toBe("Needs Reply");
    await press("ArrowRight");
    expect(title()).toBe("Inbox");

    // ArrowLeft wraps cleanly from Inbox -> Needs Reply -> Updates
    await press("ArrowLeft");
    expect(title()).toBe("Needs Reply");
    await press("ArrowLeft");
    expect(title()).toBe("Updates");

    // Modifier keys must be ignored
    await press("ArrowRight", { metaKey: true });
    await press("ArrowRight", { ctrlKey: true });
    await press("ArrowRight", { altKey: true });
    await press("ArrowRight", { shiftKey: true });
    expect(title()).toBe("Updates");

    // When Shortcuts HUD (?) is open, ArrowLeft/ArrowRight are ignored AND HUD documents ← / →
    await press("?", { shiftKey: true });
    const hud = container.querySelector('[role="dialog"][aria-label="Keyboard Shortcuts"]');
    expect(hud).not.toBeNull();
    expect(hud?.textContent).toContain("Previous / next category");
    expect(hud?.textContent).toContain("←");
    expect(hud?.textContent).toContain("→");
    await press("ArrowRight");
    expect(title()).toBe("Updates");
    await press("Escape");

    // When Spotlight Search (/) is open, ArrowLeft/ArrowRight do NOT switch categories
    await press("/");
    const searchInput = container.querySelector<HTMLInputElement>(".mail-search-main-input")!;
    await press("ArrowRight", {}, searchInput);
    expect(title()).toBe("Updates");
    await press("Escape", {}, searchInput);
  });
});

describe("Duplicative account/category labels, HTML entity decoding, sync feedback, and auto-load-on-scroll", () => {
  it("replaces account email chips with left vertical account color bars in every view, keeps account color stable on selection while .thread-selection-marker overlays it, and stays stable/accessible (#114)", async () => {
    const threads = [
      makeThread(0, { account_id: "acc-personal", category_id: "primary" }),
      makeThread(1, { account_id: "acc-personal", category_id: "updates", sub_category_id: "receipts" }),
      makeThread(2, { account_id: "acc-work", category_id: "custom-label-from-112" }),
    ];

    // Palette never reuses any category dot color (UI defaults, Spam, or SQLite defaults) or selection tokens
    const categoryColors = new Set(
      [
        ...DEFAULT_SPLIT_CATEGORIES.map((c) => c.color),
        SPAM_CATEGORY.color,
        "#dc2626",
        "#059669",
        "#0284c7",
        "#ea580c",
        "#2563eb",
        "#9333ea",
        "#0d9488",
        "#6b7280",
        "#ef4444",
        "#d97706",
      ]
        .filter(Boolean)
        .map((c) => c!.toLowerCase()),
    );
    const selectionColors = new Set(["#2d333d", "#6a7280", "#dde3ed", "#000000", "#ffffff"]);
    for (const color of ACCOUNT_PALETTE) {
      expect(categoryColors.has(color.toLowerCase())).toBe(false);
      expect(selectionColors.has(color.toLowerCase())).toBe(false);
    }

    // Account colors are distinct and stable across restarts regardless of input array order
    const forwardColors = buildAccountColorMap(ACCOUNTS);
    const reversedColors = buildAccountColorMap([...ACCOUNTS].reverse());
    expect(forwardColors.get("acc-personal")).toBe(reversedColors.get("acc-personal"));
    expect(forwardColors.get("acc-work")).toBe(reversedColors.get("acc-work"));
    expect(forwardColors.get("acc-personal")).not.toBe(forwardColors.get("acc-work"));

    // Multi-account + All Accounts + All Inbox: zero email chips, bars on every row, category pills incl. arbitrary label strings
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
    expect(container.querySelectorAll(".acct-tag")).toHaveLength(0);
    expect(container.querySelectorAll(".cat-pill")).toHaveLength(3);
    expect(
      Array.from(container.querySelectorAll(".cat-pill")).map((el) => el.textContent),
    ).toContain("custom-label-from-112");

    // Sidebar account avatars use the exact same account colors
    const sidebarAvatars = Array.from(
      container.querySelectorAll<HTMLElement>(".acct-monogram:not(.unified)"),
    );
    expect(sidebarAvatars).toHaveLength(2);
    const personalColor = forwardColors.get("acc-personal")!;
    const workColor = forwardColors.get("acc-work")!;

    const bars = Array.from(container.querySelectorAll<HTMLElement>(".row-account-bar"));
    expect(bars).toHaveLength(3);

    // Row 0 is selected: its .row-account-bar keeps personalColor while the shared .thread-selection-marker overlays it
    expect(bars[0].dataset.barState).toBe("account");
    expect(bars[0].dataset.accountColor).toBe(personalColor);
    expect(bars[0].style.background).not.toBe("var(--accent)");
    expect(bars[0].getAttribute("title")).toBe("maya@hearthdemo.dev");
    expect(bars[0].getAttribute("role")).toBe("img");
    expect(bars[0].getAttribute("aria-label")).toBe("Account: maya@hearthdemo.dev");
    expect(container.querySelector(".thread-selection-marker")).not.toBeNull();

    expect(bars[1].dataset.barState).toBe("account");
    expect(bars[1].dataset.accountColor).toBe(personalColor);
    expect(bars[1].style.background).not.toBe("var(--accent)");
    expect(bars[1].getAttribute("title")).toBe("maya@hearthdemo.dev");
    expect(bars[1].getAttribute("aria-label")).toBe("Account: maya@hearthdemo.dev");

    expect(bars[2].dataset.barState).toBe("account");
    expect(bars[2].dataset.accountColor).toBe(workColor);
    expect(bars[2].style.background).not.toBe("var(--accent)");
    expect(bars[2].getAttribute("title")).toBe("maya@pinecone.studio");
    expect(bars[2].getAttribute("aria-label")).toBe("Account: maya@pinecone.studio");

    // Moving selection down leaves both rows' account bars unchanged (no premature swap to var(--accent))
    await press("j");
    const movedBars = Array.from(container.querySelectorAll<HTMLElement>(".row-account-bar"));
    expect(movedBars[0].dataset.barState).toBe("account");
    expect(movedBars[0].style.background).not.toBe("var(--accent)");
    expect(movedBars[1].dataset.barState).toBe("account");
    expect(movedBars[1].style.background).not.toBe("var(--accent)");

    // Scoped to a specific category (Primary) -> redundant category pills hidden, account bars stay
    await press("ArrowRight");
    expect(container.querySelectorAll(".cat-pill")).toHaveLength(0);
    expect(container.querySelectorAll(".acct-tag")).toHaveLength(0);
    expect(container.querySelectorAll(".row-account-bar")).toHaveLength(1);

    // Scoped to a single account via Ctrl+1 -> account bars STILL shown (no email chip)
    await press("1", { ctrlKey: true });
    expect(container.querySelectorAll(".acct-tag")).toHaveLength(0);
    expect(container.querySelectorAll(".row-account-bar")).toHaveLength(1);

    // Only 1 account total -> still shows left bar, never email chip
    await act(async () => {
      root.render(
        <SplitInboxView
          key="single-account"
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={[threads[0], threads[1]]}
          accounts={[ACCOUNTS[0]]}
          initialCategoryId="all"
        />,
      );
    });
    expect(container.querySelectorAll(".acct-tag")).toHaveLength(0);
    const singleAccountBars = Array.from(
      container.querySelectorAll<HTMLElement>(".row-account-bar"),
    );
    expect(singleAccountBars).toHaveLength(2);
    expect(singleAccountBars[0].dataset.barState).toBe("account");
    expect(singleAccountBars[1].dataset.barState).toBe("account");
    expect(singleAccountBars[1].getAttribute("title")).toBe("maya@hearthdemo.dev");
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

  it("strips bracketed and bare tracking URLs in message-list row previews", async () => {
    const threads = [
      makeThread(0, {
        id: "t-bracketed-url",
        participants: [{ name: "Store", email: "deals@example.com" }],
        subject: "Spring Offer",
        snippet:
          "[https://cdn.example.com/hero.jpg] ----- Save 25% on spring essentials today.",
      }),
      makeThread(1, {
        id: "t-bare-tracking-url",
        participants: [{ name: "Alerts", email: "alerts@example.com" }],
        subject: "Monthly Report",
        snippet:
          "Sender: https://click.e.example.com/u/?qs=abc123 Your monthly alert is ready.",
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

    const rowSnippet = (id: string) =>
      container.querySelector(`[data-thread-id="${id}"] .row-snippet`)?.textContent ?? "";

    const first = rowSnippet("t-bracketed-url");
    expect(first).toBe("Save 25% on spring essentials today.");
    expect(first).not.toMatch(/https?:\/\//i);

    const second = rowSnippet("t-bare-tracking-url");
    expect(second).toBe("Sender: Your monthly alert is ready.");
    expect(second).not.toMatch(/https?:\/\//i);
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

    // Transient sync failure -> completely silent (no sync-feedback banner, no footer, no sidebar dot)
    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          initialCategoryId="all"
          isSyncing={false}
          syncFailures={{ "acc-personal": { kind: "network", message: "offline" } }}
        />,
      );
    });
    expect(container.querySelector('[data-testid="list-sync-footer"]')).toBeNull();
    expect(container.querySelector(".sync-feedback")).toBeNull();
    expect(
      container.querySelector('[data-testid="sidebar-account-action-acc-personal"]'),
    ).toBeNull();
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

    // Dedicated Spam sidebar row sits in top-level mailboxes under #inbox-category-list inside nav[aria-label="Inbox categories"] before Accounts (with no count)
    expect(container.querySelector(".sidebar-spam-section")).toBeNull();
    const categoriesNav = container.querySelector<HTMLElement>('nav[aria-label="Inbox categories"]')!;
    const mailboxList = container.querySelector<HTMLElement>(".nav-mailbox-list")!;
    const spamNav = container.querySelector<HTMLButtonElement>('[data-testid="sidebar-spam-nav"]')!;
    expect(spamNav).not.toBeNull();
    expect(categoriesNav.contains(spamNav)).toBe(true);
    expect(mailboxList.previousElementSibling?.id).toBe("inbox-category-list");
    const accountsHeading = Array.from(container.querySelectorAll(".nav-label")).find(
      (el) => el.textContent?.trim() === "Accounts",
    )!;
    expect(accountsHeading).toBeDefined();
    expect(
      Boolean(spamNav.compareDocumentPosition(accountsHeading) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
    expect(spamNav.querySelector(".count-pill")).toBeNull();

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

    // Switch back to Inbox and Report Spam on t-inbox -> hides from Inbox and appears in Spam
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
    await act(async () => {
      spamNav.click();
    });
    expect(container.querySelector('[data-thread-id="t-inbox"]')).not.toBeNull();
    expect(container.querySelector('[data-thread-id="t-spam"]')).not.toBeNull();
  });

  it("scopes top-level Spam by selected account and shows per-account bars in unified Spam when display_name is null", async () => {
    const nullDisplayAccounts: Account[] = [
      {
        id: "acc-personal",
        provider: "gmail",
        email: "alex.personal@example.com",
        display_name: null,
        created_at: "2026-12-14T09:00:00Z",
        updated_at: "2026-12-14T09:00:00Z",
      },
      {
        id: "acc-work",
        provider: "gmail",
        email: "alex.work@example.com",
        display_name: null,
        created_at: "2026-12-14T09:00:00Z",
        updated_at: "2026-12-14T09:00:00Z",
      },
    ];
    const threads: Thread[] = [
      makeThread(0, {
        id: "inb-p",
        account_id: "acc-personal",
        category_id: "important",
        subject: "Personal Inbox",
      }),
      makeThread(1, {
        id: "inb-w",
        account_id: "acc-work",
        category_id: "important",
        subject: "Work Inbox",
      }),
      makeThread(2, {
        id: "spam-p1",
        account_id: "acc-personal",
        category_id: "cat-spam",
        label_ids: ["SPAM"],
        subject: "Personal Spam 1",
      }),
      makeThread(3, {
        id: "spam-p2",
        account_id: "acc-personal",
        category_id: "cat-spam",
        label_ids: ["SPAM"],
        subject: "Personal Spam 2",
      }),
      makeThread(4, {
        id: "spam-w1",
        account_id: "acc-work",
        category_id: "cat-spam",
        label_ids: ["SPAM"],
        subject: "Work Spam 1",
      }),
    ];
    const onFolderChange = vi.fn();

    // First verify top-level Spam respects the selected account scope and switching accounts preserves Spam
    await act(async () => {
      root.render(
        <SplitInboxView
          key="named-accounts-spam"
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          initialCategoryId="all"
          onFolderChange={onFolderChange}
        />,
      );
    });

    const personalAccountBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-account-acc-personal"]',
    )!;
    const workAccountBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-account-acc-work"]',
    )!;
    const topSpamBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-spam-nav"]',
    )!;
    expect(topSpamBtn.querySelector(".count-pill")).toBeNull();

    await act(async () => {
      personalAccountBtn.click();
    });
    await act(async () => {
      topSpamBtn.click();
    });
    expect(onFolderChange).toHaveBeenLastCalledWith("spam", "acc-personal");
    expect(container.querySelector('[data-thread-id="spam-p1"]')).not.toBeNull();
    expect(container.querySelector('[data-thread-id="spam-p2"]')).not.toBeNull();
    expect(container.querySelector('[data-thread-id="spam-w1"]')).toBeNull();

    await act(async () => {
      workAccountBtn.click();
    });
    expect(onFolderChange).toHaveBeenLastCalledWith("spam", "acc-work");
    expect(container.querySelector('[data-thread-id="spam-w1"]')).not.toBeNull();
    expect(container.querySelector('[data-thread-id="spam-p1"]')).toBeNull();

    // Now mount accounts with display_name: null and verify unified Inbox & Spam show account color bars (no .acct-tag email chips) with email tooltips/labels
    await act(async () => {
      root.render(
        <SplitInboxView
          key="null-display-name-spam"
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={nullDisplayAccounts}
          initialCategoryId="all"
          onFolderChange={onFolderChange}
        />,
      );
    });

    expect(container.querySelectorAll(".acct-tag")).toHaveLength(0);
    const inboxBarEmails = Array.from(
      container.querySelectorAll<HTMLElement>(".row-account-bar"),
    ).map((el) => el.getAttribute("title"));
    expect(inboxBarEmails).toEqual(["alex.personal@example.com", "alex.work@example.com"]);

    const spamNav = container.querySelector<HTMLButtonElement>('[data-testid="sidebar-spam-nav"]')!;
    expect(spamNav.querySelector(".count-pill")).toBeNull();

    await act(async () => {
      spamNav.click();
    });
    expect(onFolderChange).toHaveBeenLastCalledWith("spam", "all");
    expect(container.querySelector('[data-thread-id="spam-p1"]')).not.toBeNull();
    expect(container.querySelector('[data-thread-id="spam-p2"]')).not.toBeNull();
    expect(container.querySelector('[data-thread-id="spam-w1"]')).not.toBeNull();

    expect(container.querySelectorAll(".acct-tag")).toHaveLength(0);
    const spamBarEmails = Array.from(
      container.querySelectorAll<HTMLElement>(".row-account-bar"),
    ).map((el) => el.getAttribute("title"));
    expect(spamBarEmails).toEqual([
      "alex.personal@example.com",
      "alex.personal@example.com",
      "alex.work@example.com",
    ]);
  });
});

describe("List scroll and triage motion reset across category, account, and folder switches (Fix 5)", () => {
  it("resets scrollTop, virtual-window translateY(0px), and clears triage motion artifacts on category, account, and folder switches", async () => {
    const needsReplyThreads = Array.from({ length: 40 }, (_, i) =>
      makeThread(i, {
        id: `imp-${String(i).padStart(2, "0")}`,
        account_id: i % 2 === 0 ? "acc-personal" : "acc-work",
        category_id: "needs-reply",
        subject: `Needs Reply ${i}`,
      }),
    );
    const receiptsThreads = Array.from({ length: 3 }, (_, i) =>
      makeThread(50 + i, {
        id: `rcp-${i}`,
        account_id: "acc-personal",
        category_id: "receipts",
        subject: `Receipt ${i}`,
      }),
    );
    const archivedThreads = Array.from({ length: 4 }, (_, i) =>
      makeThread(70 + i, {
        id: `arch-${i}`,
        account_id: "acc-personal",
        category_id: "needs-reply",
        is_archived: true,
        subject: `Archived ${i}`,
      }),
    );
    const allThreads = [...needsReplyThreads, ...receiptsThreads, ...archivedThreads];
    const api: InboxApiAdapter = {
      enqueueOp: vi.fn(async (req) => makeOp(req.thread_id, req.kind, 1)),
      undoOp: vi.fn(async () => makeOp("imp-00", "unarchive", 2)),
    };

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={allThreads}
          accounts={ACCOUNTS}
          initialCategoryId="needs-reply"
          api={api}
        />,
      );
    });

    const getListEl = () =>
      container.querySelector<HTMLElement>('[data-testid="virtualized-thread-list"]')!;
    const getVirtualWindow = () =>
      container.querySelector<HTMLElement>(".virtual-window")!;
    const getFirstRenderedThreadId = () =>
      container
        .querySelector<HTMLElement>(".virtual-window .thread-row")
        ?.getAttribute("data-thread-id");

    const seedTriageArtifacts = () => {
      const ghostClip = document.createElement("div");
      ghostClip.className = "triage-ghost-clip";
      document.body.appendChild(ghostClip);
      const row = container.querySelector<HTMLElement>(".virtual-window .thread-row");
      if (row) {
        row.classList.add("triage-shift");
        row.style.setProperty("--triage-offset", "76px");
      }
    };

    const assertZeroedAtTop = (expectedFirstId: string) => {
      expect(getListEl().scrollTop).toBe(0);
      expect(getVirtualWindow().style.transform).toBe("translateY(0px)");
      expect(getFirstRenderedThreadId()).toBe(expectedFirstId);
      expect(container.querySelector(".triage-shift")).toBeNull();
      expect(document.body.querySelector(".triage-ghost-clip")).toBeNull();
      for (const row of container.querySelectorAll<HTMLElement>("[data-thread-id]")) {
        expect(row.style.getPropertyValue("--triage-offset")).toBe("");
      }
    };

    // 1. Scroll down in Needs Reply (40 threads) -> non-zero translateY, then switch to Receipts & Purchases
    const list1 = getListEl();
    Object.defineProperty(list1, "clientHeight", { value: 600, configurable: true });
    list1.scrollTop = 1200;
    await act(async () => {
      list1.dispatchEvent(new Event("scroll"));
    });
    expect(getVirtualWindow().style.transform).not.toBe("translateY(0px)");
    expect(getVirtualWindow().style.transform).toMatch(/^translateY\([1-9]\d*px\)$/);

    seedTriageArtifacts();

    const updatesBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>(".nav-category-item"),
    ).find((btn) => btn.textContent?.includes("Updates"))!;
    expect(updatesBtn).toBeDefined();
    await act(async () => {
      updatesBtn.click();
    });
    expect(container.querySelector(".list-title")?.textContent).toBe("Updates");
    assertZeroedAtTop("rcp-0");

    // 2. Switch back to Needs Reply, scroll down again, then switch Account (Ctrl+1 -> Personal Gmail)
    const needsReplyBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>(".nav-category-item"),
    ).find((btn) => btn.textContent?.includes("Needs Reply"))!;
    await act(async () => {
      needsReplyBtn.click();
    });
    const list2 = getListEl();
    Object.defineProperty(list2, "clientHeight", { value: 600, configurable: true });
    list2.scrollTop = 1200;
    await act(async () => {
      list2.dispatchEvent(new Event("scroll"));
    });
    expect(getVirtualWindow().style.transform).toMatch(/^translateY\([1-9]\d*px\)$/);

    seedTriageArtifacts();

    await press("1", { ctrlKey: true });
    assertZeroedAtTop("imp-00");

    // 3. Scroll down inside Personal Gmail Needs Reply (20 threads), then switch Folder -> Archived
    const list3 = getListEl();
    Object.defineProperty(list3, "clientHeight", { value: 600, configurable: true });
    list3.scrollTop = 760;
    await act(async () => {
      list3.dispatchEvent(new Event("scroll"));
    });
    expect(getVirtualWindow().style.transform).toMatch(/^translateY\([1-9]\d*px\)$/);

    seedTriageArtifacts();

    const archivedBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-archived-nav"]',
    )!;
    await act(async () => {
      archivedBtn.click();
    });
    expect(container.querySelector(".list-title")?.textContent).toBe("Archived");
    assertZeroedAtTop("arch-0");

    // 4. animateUndo schedules an rAF; switching views cancels the pending undo frame via clearTriageMotion
    const queuedFrames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextFrameId++;
      queuedFrames.set(id, cb);
      return id;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      queuedFrames.delete(id);
    });

    await act(async () => {
      animateUndo("imp-00");
    });
    expect(queuedFrames.size).toBe(1);

    await act(async () => {
      needsReplyBtn.click();
    });
    expect(queuedFrames.size).toBe(0);
    expect(container.querySelector(".triage-return")).toBeNull();
  });
});
