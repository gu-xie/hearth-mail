// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, FetchedThread, Thread } from "../../../contracts";
import { SplitInboxView } from "../SplitInboxView";
import { DEFAULT_SPLIT_CATEGORIES, type InboxApiAdapter } from "../inboxState";

const ACCOUNTS: Account[] = [
  {
    id: "acc-1",
    provider: "gmail",
    email: "maya@hearthdemo.dev",
    display_name: "Personal Gmail",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T09:00:00Z",
  },
];

function makeThreads(): Thread[] {
  return [
    {
      id: "t-1",
      account_id: "acc-1",
      provider_thread_id: "pt-1",
      subject: "First Important Thread",
      snippet: "First snippet",
      participants: [{ name: "Alice", email: "alice@example.com" }],
      category_id: "needs-reply",
      is_unread: true,
      is_starred: false,
      is_archived: false,
      is_trashed: false,
      snoozed_until: null,
      last_message_at: "2026-12-14T11:00:00Z",
      message_count: 2,
      label_ids: [],
      ai_confidence: 0.95,
      ai_provider_id: "strix",
      created_at: "2026-12-14T10:00:00Z",
      updated_at: "2026-12-14T11:00:00Z",
    },
    {
      id: "t-2",
      account_id: "acc-1",
      provider_thread_id: "pt-2",
      subject: "Second Important Thread",
      snippet: "Second snippet",
      participants: [{ name: "Bob", email: "bob@example.com" }],
      category_id: "needs-reply",
      is_unread: false,
      is_starred: true,
      is_archived: false,
      is_trashed: false,
      snoozed_until: null,
      last_message_at: "2026-12-14T10:30:00Z",
      message_count: 1,
      label_ids: [],
      ai_confidence: 0.92,
      ai_provider_id: "strix",
      created_at: "2026-12-14T09:30:00Z",
      updated_at: "2026-12-14T10:30:00Z",
    },
    {
      id: "t-3",
      account_id: "acc-1",
      provider_thread_id: "pt-3",
      subject: "Third Important Thread",
      snippet: "Third snippet",
      participants: [{ name: "Carol", email: "carol@example.com" }],
      category_id: "needs-reply",
      is_unread: true,
      is_starred: false,
      is_archived: false,
      is_trashed: false,
      snoozed_until: null,
      last_message_at: "2026-12-14T10:00:00Z",
      message_count: 1,
      label_ids: [],
      ai_confidence: 0.9,
      ai_provider_id: "strix",
      created_at: "2026-12-14T09:00:00Z",
      updated_at: "2026-12-14T10:00:00Z",
    },
    {
      id: "t-4",
      account_id: "acc-1",
      provider_thread_id: "pt-4",
      subject: "Fourth Important Thread",
      snippet: "Fourth snippet",
      participants: [{ name: "Dave", email: "dave@example.com" }],
      category_id: "needs-reply",
      is_unread: false,
      is_starred: false,
      is_archived: false,
      is_trashed: false,
      snoozed_until: null,
      last_message_at: "2026-12-14T09:00:00Z",
      message_count: 1,
      label_ids: [],
      ai_confidence: 0.89,
      ai_provider_id: "strix",
      created_at: "2026-12-14T08:00:00Z",
      updated_at: "2026-12-14T09:00:00Z",
    },
  ];
}

function makeFetchedThreads(threads: Thread[]): Record<string, FetchedThread> {
  return Object.fromEntries(
    threads.map((thread) => [
      thread.id,
      {
        thread,
        labels: [],
        messages: [
          {
            id: `msg-${thread.id}`,
            thread_id: thread.id,
            account_id: thread.account_id,
            provider_message_id: `pm-${thread.id}`,
            from_addr: thread.participants[0] ?? { name: "Unknown", email: "" },
            to_addrs: [{ name: "Maya", email: "maya@hearthdemo.dev" }],
            cc_addrs: [],
            bcc_addrs: [],
            subject: thread.subject,
            snippet: thread.snippet,
            body_text: `Readable body for ${thread.subject}`,
            body_html: null,
            sent_at: thread.last_message_at,
            is_unread: thread.is_unread,
            is_draft: false,
            has_attachments: false,
            label_ids: [],
            created_at: thread.created_at,
          },
        ],
      },
    ]),
  );
}

let root: ReturnType<typeof createRoot>;

function createMockApi(): InboxApiAdapter {
  let seq = 0;
  return {
    enqueueOp: vi.fn(async (req) => ({
      id: `op-${++seq}`,
      account_id: req.account_id,
      thread_id: req.thread_id,
      kind: req.kind,
      payload_json: req.payload_json ?? null,
      status: "pending" as const,
      attempts: 0,
      max_attempts: 3,
      last_error: null,
      available_at: "2026-12-14T11:00:00Z",
      created_at: "2026-12-14T11:00:00Z",
      updated_at: "2026-12-14T11:00:00Z",
    })),
    undoOp: vi.fn(async (id) => ({
      id: `undo-${id}`,
      account_id: "acc-1",
      thread_id: "t-1",
      kind: "unarchive" as const,
      payload_json: null,
      status: "undone" as const,
      attempts: 0,
      max_attempts: 3,
      last_error: null,
      available_at: "2026-12-14T11:00:00Z",
      created_at: "2026-12-14T11:00:00Z",
      updated_at: "2026-12-14T11:00:00Z",
    })),
  };
}

function dispatchContextMenu(target: Element, init: MouseEventInit = {}): MouseEvent {
  const event = new MouseEvent("contextmenu", {
    bubbles: true,
    cancelable: true,
    clientX: 120,
    clientY: 160,
    ...init,
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

function getRow(id: string): HTMLElement {
  const row = document.querySelector<HTMLElement>(`[data-thread-id="${id}"]`);
  if (!row) throw new Error(`Missing row ${id}`);
  return row;
}

function getPrimaryMenu(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[role="menu"][aria-label="Thread actions"]');
}

function getSubmenu(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[role="menu"][aria-label="Move to"]');
}

function getMenuItems(menu: HTMLElement | null = getPrimaryMenu()): HTMLButtonElement[] {
  if (!menu) return [];
  return Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
}

function getMenuLabels(menu: HTMLElement | null = getPrimaryMenu()): string[] {
  return getMenuItems(menu).map(
    (btn) => btn.querySelector(".thread-context-item-label")?.textContent?.trim() ?? "",
  );
}

function findMenuItem(text: string, menu: HTMLElement | null = getPrimaryMenu()): HTMLButtonElement {
  const item = getMenuItems(menu).find((btn) => btn.textContent?.includes(text));
  if (!item) {
    throw new Error(
      `Menu item "${text}" not found in: ${getMenuItems(menu).map((b) => b.textContent).join(" | ")}`,
    );
  }
  return item;
}

function openMoveSubmenu(): HTMLElement {
  const trigger = findMenuItem("Move");
  act(() => {
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  });
  const submenu = getSubmenu();
  if (!submenu) throw new Error("Move to submenu did not open");
  return submenu;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => {
    fn(0);
    return 1;
  });
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
  document.body.innerHTML = '<div id="app"></div>';
  root = createRoot(document.getElementById("app")!);
});

afterEach(() => {
  vi.useRealTimers();
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("ThreadContextMenu & WKWebView context menu suppression", () => {
  it("keeps top-level actions only for an Updates + Needs Reply thread (11 rows in exact order, no flat labels)", () => {
    const updatesThread: Thread = {
      ...makeThreads()[0],
      id: "t-upd",
      subject: "Security alert",
      category_id: "updates",
      sub_category_id: "security",
      needs_reply: true,
      is_unread: true,
      is_starred: false,
    };
    const api = createMockApi();
    const onOpenThreadWindow = vi.fn();

    act(() => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={[updatesThread]}
          accounts={ACCOUNTS}
          fetchedThreadsById={makeFetchedThreads([updatesThread])}
          initialCategoryId="updates"
          api={api}
          onOpenThreadWindow={onOpenThreadWindow}
        />,
      );
    });

    const event = dispatchContextMenu(getRow("t-upd"));
    expect(event.defaultPrevented).toBe(true);

    const menu = getPrimaryMenu();
    expect(menu).not.toBeNull();
    expect(getSubmenu()).toBeNull();

    // Criterion 1: exact 11 top-level rows in exact order
    expect(getMenuLabels(menu)).toEqual([
      "Reply",
      "Reply All",
      "Forward",
      "Open in New Window",
      "Archive",
      "Trash",
      "Mark as Read",
      "Star",
      "Remove Needs Reply",
      "Move to",
      "Report Spam",
    ]);

    // No section headers, flat tab/sub-label rows, Move…, Select thread, or Select all in view
    expect(menu!.querySelectorAll(".thread-context-section-label")).toHaveLength(0);
    expect(menu!.textContent).not.toContain("Move…");
    expect(menu!.textContent).not.toContain("Move to Tab");
    expect(menu!.textContent).not.toContain("Updates sub-label");
    expect(menu!.textContent).not.toContain("Primary");
    expect(menu!.textContent).not.toContain("Receipts");
    expect(menu!.textContent).not.toContain("Select thread");
    expect(menu!.textContent).not.toContain("Select all in view");
    expect(menu!.textContent).not.toContain("Clear selection");

    const moveTrigger = findMenuItem("Move to", menu);
    expect(moveTrigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(moveTrigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("shows tabs, Updates sub-labels (with current checked), and Other label/folder… in Move to submenu; omits sub-labels outside Updates", async () => {
    const updatesThread: Thread = {
      ...makeThreads()[0],
      id: "t-upd",
      category_id: "updates",
      sub_category_id: "security",
      needs_reply: false,
      is_unread: false,
      is_starred: false,
    };
    const primaryThread: Thread = {
      ...makeThreads()[1],
      id: "t-pri",
      category_id: "primary",
      sub_category_id: null,
      needs_reply: false,
      is_unread: false,
      is_starred: false,
    };
    const api = createMockApi();

    act(() => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={[updatesThread, primaryThread]}
          accounts={ACCOUNTS}
          fetchedThreadsById={makeFetchedThreads([updatesThread, primaryThread])}
          initialCategoryId="all"
          api={api}
        />,
      );
    });

    // 1. Updates thread: submenu shows 5 tabs + Updates sub-label section (4 sub-labels) + Other label/folder…
    dispatchContextMenu(getRow("t-upd"));
    const updatesSubmenu = openMoveSubmenu();

    expect(getMenuLabels(updatesSubmenu)).toEqual([
      "Primary",
      "Social",
      "Promotions",
      "Updates",
      "Forums",
      "Receipts",
      "Shipping",
      "Security",
      "Notifications",
      "Other label/folder…",
    ]);
    expect(updatesSubmenu.querySelector(".thread-context-section-label")?.textContent).toBe(
      "Updates sub-label",
    );

    // Current tab (Updates) and current sub-label (Security) are checked
    const updatesTabBtn = findMenuItem("Updates", updatesSubmenu);
    const securitySubBtn = findMenuItem("Security", updatesSubmenu);
    const receiptsSubBtn = findMenuItem("Receipts", updatesSubmenu);
    expect(updatesTabBtn.getAttribute("aria-checked")).toBe("true");
    expect(updatesTabBtn.querySelector(".thread-context-check")).not.toBeNull();
    expect(securitySubBtn.getAttribute("aria-checked")).toBe("true");
    expect(securitySubBtn.querySelector(".thread-context-check")).not.toBeNull();
    expect(receiptsSubBtn.getAttribute("aria-checked")).toBe("false");
    expect(receiptsSubBtn.querySelector(".thread-context-check")).toBeNull();

    // Choosing a sub-label calls move_category exactly like the old flat row
    await act(async () => {
      receiptsSubBtn.click();
    });
    expect(api.enqueueOp).toHaveBeenCalledWith({
      account_id: "acc-1",
      thread_id: "t-upd",
      kind: "move_category",
      payload_json: expect.objectContaining({
        category_id: "receipts",
        create_sender_rule: true,
        sender_key: "alice@example.com",
      }),
    });
    expect(getPrimaryMenu()).toBeNull();

    // 2. Outside Updates (Primary thread without popout -> 10 top-level rows, no sub-labels in submenu)
    dispatchContextMenu(getRow("t-pri"));
    expect(getMenuItems().length).toBeLessThanOrEqual(10);
    const primarySubmenu = openMoveSubmenu();
    expect(getMenuLabels(primarySubmenu)).toEqual([
      "Primary",
      "Social",
      "Promotions",
      "Updates",
      "Forums",
      "Other label/folder…",
    ]);
    expect(primarySubmenu.querySelector(".thread-context-section-label")).toBeNull();
    expect(findMenuItem("Primary", primarySubmenu).getAttribute("aria-checked")).toBe("true");
    expect(findMenuItem("Other label/folder…", primarySubmenu).textContent).toContain("V");

    // Clicking "Other label/folder…" closes context menu and opens MoveCategoryPicker
    act(() => {
      findMenuItem("Other label/folder…", primarySubmenu).click();
    });
    expect(getPrimaryMenu()).toBeNull();
    expect(
      document.querySelector('[role="dialog"][aria-label="Move to Category"]'),
    ).not.toBeNull();
  });

  it("supports full keyboard navigation in primary menu and Move to submenu without leaking arrows or Tab", async () => {
    const updatesThread: Thread = {
      ...makeThreads()[0],
      id: "t-upd",
      category_id: "updates",
      sub_category_id: "shipping",
      is_unread: true,
    };
    const updatesThread2: Thread = {
      ...makeThreads()[1],
      id: "t-upd-2",
      category_id: "updates",
      sub_category_id: "receipts",
    };
    const primaryThread: Thread = {
      ...makeThreads()[2],
      id: "t-pri",
      category_id: "primary",
    };
    const api = createMockApi();

    act(() => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={[updatesThread, updatesThread2, primaryThread]}
          accounts={ACCOUNTS}
          fetchedThreadsById={makeFetchedThreads([updatesThread, updatesThread2, primaryThread])}
          initialCategoryId="updates"
          api={api}
        />,
      );
    });

    const triggerFocusEl = document.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-cat-updates"]',
    )!;
    triggerFocusEl.focus();

    dispatchContextMenu(getRow("t-upd"));
    const menu = getPrimaryMenu()!;
    const items = getMenuItems(menu);
    expect(document.activeElement).toBe(items[0]);

    // ArrowDown, End, Home in primary menu
    act(() => {
      menu.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(document.activeElement).toBe(items[1]);
    act(() => {
      menu.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    });
    expect(document.activeElement).toBe(items[items.length - 1]);
    act(() => {
      menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    });
    expect(document.activeElement).toBe(items[0]);

    // Tab must not move focus out of the menu
    const tabEvent = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    act(() => {
      items[0].dispatchEvent(tabEvent);
    });
    expect(tabEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(items[0]);

    // ArrowLeft / ArrowRight on non-submenu item must NOT switch inbox category
    act(() => {
      items[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
      items[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(
      document.querySelector('[data-testid="sidebar-cat-updates"]')?.getAttribute("aria-current"),
    ).toBe("page");

    // Focus Move to -> ArrowRight opens submenu and focuses first item
    const moveTrigger = findMenuItem("Move to", menu);
    act(() => {
      moveTrigger.focus();
      moveTrigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(moveTrigger.getAttribute("aria-expanded")).toBe("true");
    const submenu = getSubmenu()!;
    const subItems = getMenuItems(submenu);
    expect(document.activeElement).toBe(subItems[0]);

    // ArrowUp wraps to last item, ArrowDown wraps back to first, End/Home work
    act(() => {
      subItems[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    });
    expect(document.activeElement).toBe(subItems[subItems.length - 1]);
    act(() => {
      subItems[subItems.length - 1].dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(subItems[0]);
    act(() => {
      subItems[0].dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    });
    expect(document.activeElement).toBe(subItems[subItems.length - 1]);
    act(() => {
      subItems[subItems.length - 1].dispatchEvent(
        new KeyboardEvent("keydown", { key: "Home", bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(subItems[0]);

    // ArrowLeft closes ONLY submenu and refocuses Move to
    act(() => {
      subItems[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    });
    expect(getSubmenu()).toBeNull();
    expect(getPrimaryMenu()).not.toBeNull();
    expect(moveTrigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(moveTrigger);

    // Space opens submenu again and focuses first item
    act(() => {
      moveTrigger.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
    });
    expect(getSubmenu()).not.toBeNull();
    expect(document.activeElement).toBe(getMenuItems(getSubmenu())[0]);

    // First Escape (captured on window) closes ONLY the submenu and refocuses Move to
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(getSubmenu()).toBeNull();
    expect(getPrimaryMenu()).not.toBeNull();
    expect(document.activeElement).toBe(moveTrigger);

    // Enter on Move to reopens submenu, then Enter on Primary chooses it and closes everything
    act(() => {
      moveTrigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(getSubmenu()).not.toBeNull();
    await act(async () => {
      document.activeElement!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    });
    expect(api.enqueueOp).toHaveBeenCalledWith(
      expect.objectContaining({
        thread_id: "t-upd",
        kind: "move_category",
        payload_json: expect.objectContaining({ category_id: "primary" }),
      }),
    );
    expect(getPrimaryMenu()).toBeNull();
    expect(getSubmenu()).toBeNull();

    // Second Escape test: open menu -> open submenu -> Esc -> Esc closes menu & restores previous focus
    triggerFocusEl.focus();
    dispatchContextMenu(getRow("t-upd-2"));
    const moveTrigger2 = findMenuItem("Move to");
    act(() => {
      moveTrigger2.focus();
      moveTrigger2.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(getSubmenu()).not.toBeNull();
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(getSubmenu()).toBeNull();
    expect(getPrimaryMenu()).not.toBeNull();
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(getPrimaryMenu()).toBeNull();
    expect(document.activeElement).toBe(triggerFocusEl);
  });

  it("handles mouse hover open/close delay, edge flipping/clamping, submenu scroll, outside click, and blur", () => {
    vi.useFakeTimers();
    const threads = makeThreads();
    const api = createMockApi();

    act(() => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          fetchedThreadsById={makeFetchedThreads(threads)}
          initialCategoryId="needs-reply"
          api={api}
        />,
      );
    });

    // Hover opens submenu, moving into submenu cancels close, leaving closes after delay
    dispatchContextMenu(getRow("t-1"));
    const moveTrigger = findMenuItem("Move to");
    act(() => {
      moveTrigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    const submenu = getSubmenu();
    expect(submenu).not.toBeNull();

    // Scrolling inside the submenu must NOT close the menu
    act(() => {
      submenu!.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    expect(getPrimaryMenu()).not.toBeNull();
    expect(getSubmenu()).not.toBeNull();

    // Leave trigger -> enter submenu before delay expires -> stays open
    act(() => {
      moveTrigger.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: submenu }));
      submenu!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: moveTrigger }));
    });
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(getSubmenu()).not.toBeNull();

    // Leave submenu -> closes after delay while primary menu remains open
    act(() => {
      submenu!.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
    });
    expect(getSubmenu()).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(getSubmenu()).toBeNull();
    expect(getPrimaryMenu()).not.toBeNull();

    // Outside pointerdown closes menu
    act(() => {
      document.querySelector(".sidebar")!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    });
    expect(getPrimaryMenu()).toBeNull();

    // Window blur closes menu
    dispatchContextMenu(getRow("t-1"));
    expect(getPrimaryMenu()).not.toBeNull();
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(getPrimaryMenu()).toBeNull();

    // Near right & bottom edges: submenu flips left and clamps inside viewport
    const origGetRect = HTMLElement.prototype.getBoundingClientRect;
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains("thread-context-submenu")) {
          return new DOMRect(0, 0, 220, 320);
        }
        if (this.classList.contains("thread-context-menu")) {
          return new DOMRect(1020, 420, 240, 360);
        }
        if (this.getAttribute("aria-haspopup") === "menu") {
          return new DOMRect(1024, 710, 232, 32);
        }
        return origGetRect.call(this);
      });
    try {
      dispatchContextMenu(getRow("t-1"), { clientX: 1180, clientY: 740 });
      const flippedSub = openMoveSubmenu();
      expect(flippedSub.dataset.side).toBe("left");
      const subLeft = Number.parseFloat(flippedSub.style.left);
      const subTop = Number.parseFloat(flippedSub.style.top);
      expect(subLeft).toBeLessThanOrEqual(1020 - 220);
      expect(subLeft).toBeGreaterThanOrEqual(8);
      expect(subTop).toBeGreaterThanOrEqual(8);
      expect(subTop + 320).toBeLessThanOrEqual(800 - 8);
    } finally {
      rectSpy.mockRestore();
    }

    // Scroll outside menu (on .thread-list) closes menu
    act(() => {
      document.querySelector(".thread-list")!.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    expect(getPrimaryMenu()).toBeNull();
  });

  it("portals the context menu and submenu to document.body outside .list-pane so pane stacking contexts cannot layer or clip it behind the reader", () => {
    const threads = makeThreads();
    const api = createMockApi();

    act(() => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          fetchedThreadsById={makeFetchedThreads(threads)}
          initialCategoryId="needs-reply"
          api={api}
        />,
      );
    });

    dispatchContextMenu(getRow("t-1"), { clientX: 380, clientY: 220 });
    const menu = getPrimaryMenu();
    expect(menu).not.toBeNull();
    expect(menu!.closest(".list-pane")).toBeNull();
    expect(menu!.closest(".app-shell")).toBeNull();
    expect(menu!.parentElement?.parentElement).toBe(document.body);

    const submenu = openMoveSubmenu();
    expect(submenu.closest(".list-pane")).toBeNull();
    expect(submenu.closest(".app-shell")).toBeNull();
    expect(submenu.parentElement?.parentElement).toBe(document.body);
  });

  it("triggers Reply, Open in New Window, Star, Mark Read/Unread, Move via submenu, Report Spam, Not Spam, and Archive", async () => {
    const threads = makeThreads();
    const api = createMockApi();
    const onReply = vi.fn();
    const onOpenThreadWindow = vi.fn();

    act(() => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          fetchedThreadsById={makeFetchedThreads(threads)}
          initialCategoryId="needs-reply"
          api={api}
          onReply={onReply}
          onOpenThreadWindow={onOpenThreadWindow}
        />,
      );
    });

    // Reply
    dispatchContextMenu(getRow("t-1"));
    act(() => findMenuItem("Reply").click());
    expect(onReply).toHaveBeenCalledWith(expect.objectContaining({ id: "t-1" }));
    expect(getPrimaryMenu()).toBeNull();

    // Reply All & Forward
    dispatchContextMenu(getRow("t-1"));
    act(() => findMenuItem("Reply All").click());
    expect(onReply).toHaveBeenCalledWith(expect.objectContaining({ id: "t-1" }), "replyAll");

    dispatchContextMenu(getRow("t-1"));
    act(() => findMenuItem("Forward").click());
    expect(onReply).toHaveBeenCalledWith(expect.objectContaining({ id: "t-1" }), "forward");

    // Open in New Window
    dispatchContextMenu(getRow("t-1"));
    act(() => findMenuItem("Open in New Window").click());
    expect(onOpenThreadWindow).toHaveBeenCalledWith(expect.objectContaining({ id: "t-1" }));

    // Star
    dispatchContextMenu(getRow("t-1"));
    await act(async () => {
      findMenuItem("Star").click();
    });
    expect(api.enqueueOp).toHaveBeenCalledWith({
      account_id: "acc-1",
      thread_id: "t-1",
      kind: "star",
      payload_json: null,
    });

    // Mark as Read
    dispatchContextMenu(getRow("t-1"));
    await act(async () => {
      findMenuItem("Mark as Read").click();
    });
    expect(api.enqueueOp).toHaveBeenCalledWith({
      account_id: "acc-1",
      thread_id: "t-1",
      kind: "mark_read",
      payload_json: null,
    });

    // Now t-1 is read -> Mark as Unread
    dispatchContextMenu(getRow("t-1"));
    await act(async () => {
      findMenuItem("Mark as Unread").click();
    });
    expect(api.enqueueOp).toHaveBeenCalledWith({
      account_id: "acc-1",
      thread_id: "t-1",
      kind: "mark_unread",
      payload_json: null,
    });

    // Move to Tab (Updates) via submenu
    dispatchContextMenu(getRow("t-3"));
    const submenu = openMoveSubmenu();
    await act(async () => {
      findMenuItem("Updates", submenu).click();
    });
    expect(api.enqueueOp).toHaveBeenCalledWith({
      account_id: "acc-1",
      thread_id: "t-3",
      kind: "move_category",
      payload_json: expect.objectContaining({
        category_id: "updates",
        create_sender_rule: true,
        sender_key: "carol@example.com",
      }),
    });
    expect(document.querySelector('[data-thread-id="t-3"]')).toBeNull();

    // Archive
    dispatchContextMenu(getRow("t-2"));
    await act(async () => {
      findMenuItem("Archive").click();
    });
    expect(api.enqueueOp).toHaveBeenCalledWith({
      account_id: "acc-1",
      thread_id: "t-2",
      kind: "archive",
      payload_json: null,
    });
    expect(document.querySelector('[data-thread-id="t-2"]')).toBeNull();

    // Spam folder shows Not Spam in place of Report Spam (Criterion 10)
    const spamThread: Thread = {
      ...makeThreads()[0],
      id: "t-spam",
      category_id: "cat-spam",
      label_ids: ["SPAM"],
    };
    act(() => {
      root.render(
        <SplitInboxView
          key="spam-view"
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={[spamThread]}
          accounts={ACCOUNTS}
          fetchedThreadsById={makeFetchedThreads([spamThread])}
          initialFolder="spam"
          api={api}
          onOpenThreadWindow={onOpenThreadWindow}
        />,
      );
    });
    dispatchContextMenu(getRow("t-spam"));
    const spamLabels = getMenuLabels();
    expect(spamLabels[spamLabels.length - 1]).toBe("Not Spam");
    expect(spamLabels).not.toContain("Report Spam");
    await act(async () => {
      findMenuItem("Not Spam").click();
    });
    expect(api.enqueueOp).toHaveBeenCalledWith(
      expect.objectContaining({ thread_id: "t-spam", kind: "unmark_spam" }),
    );
  });

  it("suppresses default browser context menu on chrome while preserving native menu in inputs, .msg-body, and text selection", () => {
    const threads = makeThreads();
    const api = createMockApi();

    act(() => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          fetchedThreadsById={makeFetchedThreads(threads)}
          initialCategoryId="needs-reply"
          api={api}
        />,
      );
    });

    const sidebarEvent = dispatchContextMenu(document.querySelector(".sidebar")!);
    expect(sidebarEvent.defaultPrevented).toBe(true);

    const topbarEvent = dispatchContextMenu(document.querySelector(".list-topbar")!);
    expect(topbarEvent.defaultPrevented).toBe(true);

    const msgBody = document.querySelector(".msg-body");
    expect(msgBody).not.toBeNull();
    expect(dispatchContextMenu(msgBody!).defaultPrevented).toBe(false);

    const appShell = document.querySelector(".app-shell")!;
    const input = document.createElement("input");
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    appShell.append(input, editable);

    expect(dispatchContextMenu(input).defaultPrevented).toBe(false);
    expect(dispatchContextMenu(editable).defaultPrevented).toBe(false);

    const originalGetSelection = window.getSelection;
    window.getSelection = () => ({ toString: () => "selected text" }) as Selection;
    try {
      expect(dispatchContextMenu(document.querySelector(".list-topbar")!).defaultPrevented).toBe(false);
    } finally {
      window.getSelection = originalGetSelection;
    }
  });
});

describe("Multi-select, bulk context menu & Cmd/Ctrl+A select all", () => {
  it("supports X toggle, Cmd-click, Shift-click range, Cmd+A / Ctrl+A select all, bulk context menu (<= 8 rows), and Esc clear", async () => {
    const threads = makeThreads();
    const api = createMockApi();

    act(() => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          fetchedThreadsById={makeFetchedThreads(threads)}
          initialCategoryId="needs-reply"
          api={api}
        />,
      );
    });

    // 1. X toggles selection on active thread (t-1)
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "x", bubbles: true }));
    });

    expect(document.querySelector(".bulk-triage-bar")?.textContent).toContain("1 selected");
    const checkboxes = document.querySelectorAll<HTMLInputElement>(
      'input[type="checkbox"][aria-label="Select conversation"]',
    );
    expect(checkboxes.length).toBe(4);
    expect(getRow("t-1").dataset.multiSelected).toBe("true");

    // 2. Cmd-click t-3 adds to selection without opening t-3 or losing t-1
    act(() => {
      getRow("t-3").dispatchEvent(new MouseEvent("click", { bubbles: true, metaKey: true }));
    });
    expect(document.querySelector(".bulk-triage-bar")?.textContent).toContain("2 selected");
    expect(getRow("t-1").dataset.multiSelected).toBe("true");
    expect(getRow("t-3").dataset.multiSelected).toBe("true");
    expect(document.querySelector(".thread-subject-title")?.textContent).toContain(
      "First Important Thread",
    );

    // 3. Right-click a selected thread opens bulk-labeled context menu (<= 8 rows, no reply rows, Clear selection last)
    dispatchContextMenu(getRow("t-1"));
    const bulkLabels = getMenuLabels();
    expect(bulkLabels.length).toBeLessThanOrEqual(8);
    expect(bulkLabels).toEqual([
      "Archive 2 selected",
      "Trash 2 selected",
      "Mark 2 as Read",
      "Star 2 selected",
      "Remove Needs Reply (2)",
      "Move 2 to",
      "Report Spam (2 selected)",
      "Clear selection",
    ]);
    expect(bulkLabels).not.toContain("Reply");
    expect(bulkLabels).not.toContain("Reply All");
    expect(bulkLabels).not.toContain("Forward");
    expect(bulkLabels).not.toContain("Open in New Window");

    act(() => findMenuItem("Clear selection").click());
    expect(document.querySelector(".bulk-triage-bar")).toBeNull();

    // 4. Shift-click range selection from active t-1 to t-3 selects t-1, t-2, t-3
    act(() => {
      getRow("t-3").dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    });
    expect(document.querySelector(".bulk-triage-bar")?.textContent).toContain("3 selected");
    expect(getRow("t-1").dataset.multiSelected).toBe("true");
    expect(getRow("t-2").dataset.multiSelected).toBe("true");
    expect(getRow("t-3").dataset.multiSelected).toBe("true");
    expect(getRow("t-4").dataset.multiSelected).toBeUndefined();

    // 5. Esc clears selection
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector(".bulk-triage-bar")).toBeNull();

    // 6. Cmd+A selects all threads in view -> Bulk U -> Bulk S -> Checkbox toggle -> Bulk E
    const cmdA = new KeyboardEvent("keydown", {
      key: "a",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      document.dispatchEvent(cmdA);
    });
    expect(cmdA.defaultPrevented).toBe(true);
    expect(document.querySelector(".bulk-triage-bar")?.textContent).toContain("4 selected");

    // Keyboard U marks unread threads (t-1 and t-3) as read
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "u", bubbles: true }));
    });
    expect(api.enqueueOp).toHaveBeenCalledWith(
      expect.objectContaining({ thread_id: "t-1", kind: "mark_read" }),
    );
    expect(api.enqueueOp).toHaveBeenCalledWith(
      expect.objectContaining({ thread_id: "t-3", kind: "mark_read" }),
    );

    // Keyboard S stars remaining unstarred threads (t-1, t-3, t-4)
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "s", bubbles: true }));
    });
    expect(api.enqueueOp).toHaveBeenCalledWith(
      expect.objectContaining({ thread_id: "t-1", kind: "star" }),
    );
    expect(api.enqueueOp).toHaveBeenCalledWith(
      expect.objectContaining({ thread_id: "t-3", kind: "star" }),
    );
    expect(api.enqueueOp).toHaveBeenCalledWith(
      expect.objectContaining({ thread_id: "t-4", kind: "star" }),
    );

    // Checkbox on t-4 unselects only t-4 (leaving 3 selected)
    const t4Checkbox = getRow("t-4").querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    act(() => {
      t4Checkbox.click();
    });
    expect(document.querySelector(".bulk-triage-bar")?.textContent).toContain("3 selected");
    expect(getRow("t-4").dataset.multiSelected).toBeUndefined();

    // Keyboard E archives remaining 3 selected threads and clears selection
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "e", bubbles: true }));
    });
    for (const id of ["t-1", "t-2", "t-3"]) {
      expect(api.enqueueOp).toHaveBeenCalledWith(
        expect.objectContaining({ thread_id: id, kind: "archive" }),
      );
    }
    expect(document.querySelector(".bulk-triage-bar")).toBeNull();
    expect(document.querySelector('[data-thread-id="t-4"]')).not.toBeNull();
  });

  it("applies bulk Move to submenu and Report Spam to every selected thread", async () => {
    const threads = makeThreads().map((t, idx) => ({
      ...t,
      category_id: "updates",
      sub_category_id: idx % 2 === 0 ? "receipts" : "shipping",
    }));
    const api = createMockApi();

    act(() => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          fetchedThreadsById={makeFetchedThreads(threads)}
          initialCategoryId="updates"
          api={api}
        />,
      );
    });

    // Select t-1 and t-2 via Ctrl-click
    act(() => {
      getRow("t-1").dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
      getRow("t-2").dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
    });

    // Bulk Move to submenu applies move_category to both threads
    dispatchContextMenu(getRow("t-1"));
    const submenu = openMoveSubmenu();
    // Both targets are in Updates -> Updates sub-label section appears
    expect(submenu.querySelector(".thread-context-section-label")?.textContent).toBe(
      "Updates sub-label",
    );
    await act(async () => {
      findMenuItem("Promotions", submenu).click();
    });
    expect(api.enqueueOp).toHaveBeenCalledWith(
      expect.objectContaining({
        thread_id: "t-1",
        kind: "move_category",
        payload_json: expect.objectContaining({ category_id: "promotions" }),
      }),
    );
    expect(api.enqueueOp).toHaveBeenCalledWith(
      expect.objectContaining({
        thread_id: "t-2",
        kind: "move_category",
        payload_json: expect.objectContaining({ category_id: "promotions" }),
      }),
    );

    // Select remaining t-3 and t-4 and Report Spam via context menu
    act(() => {
      getRow("t-3").dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
      getRow("t-4").dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
    });
    dispatchContextMenu(getRow("t-3"));
    await act(async () => {
      findMenuItem("Report Spam (2 selected)").click();
    });
    expect(api.enqueueOp).toHaveBeenCalledWith(
      expect.objectContaining({ thread_id: "t-3", kind: "mark_spam" }),
    );
    expect(api.enqueueOp).toHaveBeenCalledWith(
      expect.objectContaining({ thread_id: "t-4", kind: "mark_spam" }),
    );
  });

  it("supports Ctrl+A, Command Palette Select all in view, and never hijacks Cmd/Ctrl+A in text inputs, contenteditable, search, or open menus", () => {
    const threads = makeThreads();
    const api = createMockApi();

    act(() => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          fetchedThreadsById={makeFetchedThreads(threads)}
          initialCategoryId="needs-reply"
          api={api}
        />,
      );
    });

    // 1. Native Cmd+A / Ctrl+A inside input, textarea, contenteditable must NOT be prevented
    const appShell = document.querySelector(".app-shell")!;
    const input = document.createElement("input");
    const textarea = document.createElement("textarea");
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    appShell.append(input, textarea, editable);

    for (const el of [input, textarea, editable]) {
      el.focus();
      const metaA = new KeyboardEvent("keydown", {
        key: "a",
        metaKey: true,
        bubbles: true,
        cancelable: true,
      });
      const ctrlA = new KeyboardEvent("keydown", {
        key: "a",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        el.dispatchEvent(metaA);
        el.dispatchEvent(ctrlA);
      });
      expect(metaA.defaultPrevented).toBe(false);
      expect(ctrlA.defaultPrevented).toBe(false);
    }
    expect(document.querySelector(".bulk-triage-bar")).toBeNull();
    input.remove();
    textarea.remove();
    editable.remove();

    // 2. While context menu is open, Cmd+A is ignored
    dispatchContextMenu(getRow("t-1"));
    const menuCmdA = new KeyboardEvent("keydown", {
      key: "a",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      document.dispatchEvent(menuCmdA);
    });
    expect(document.querySelector(".bulk-triage-bar")).toBeNull();
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    // 3. Ctrl+A in inbox selects all threads in view
    const ctrlA = new KeyboardEvent("keydown", {
      key: "a",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      document.dispatchEvent(ctrlA);
    });
    expect(ctrlA.defaultPrevented).toBe(true);
    expect(document.querySelector(".bulk-triage-bar")?.textContent).toContain("4 selected");

    // Clear selection, then run "Select all in view" from Command Palette (Cmd+K)
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector(".bulk-triage-bar")).toBeNull();

    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }));
    });
    const selectAllOption = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((opt) => opt.textContent?.includes("Select all in view"));
    expect(selectAllOption).toBeDefined();
    act(() => {
      selectAllOption!.click();
    });
    expect(document.querySelector(".bulk-triage-bar")?.textContent).toContain("4 selected");
  });

  it("supports bulk Move picker and Trash in bulk-triage-bar", async () => {
    const threads = makeThreads();
    const api = createMockApi();

    act(() => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          fetchedThreadsById={makeFetchedThreads(threads)}
          initialCategoryId="needs-reply"
          api={api}
        />,
      );
    });

    // Ctrl-click t-1 and t-2
    act(() => {
      getRow("t-1").dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
      getRow("t-2").dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
    });
    expect(document.querySelector(".bulk-triage-bar")?.textContent).toContain("2 selected");

    const moveBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Move selected to category"]',
    )!;
    act(() => {
      moveBtn.click();
    });
    const promotionsOption = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[role="dialog"][aria-label="Move to Category"] [role="option"]',
      ),
    ).find((opt) => opt.textContent?.includes("Promotions"))!;
    await act(async () => {
      promotionsOption.click();
    });
    expect(api.enqueueOp).toHaveBeenCalledWith({
      account_id: "acc-1",
      thread_id: "t-1",
      kind: "move_category",
      payload_json: expect.objectContaining({
        category_id: "promotions",
        create_sender_rule: true,
        sender_key: "alice@example.com",
      }),
    });
    expect(api.enqueueOp).toHaveBeenCalledWith({
      account_id: "acc-1",
      thread_id: "t-2",
      kind: "move_category",
      payload_json: expect.objectContaining({
        category_id: "promotions",
        create_sender_rule: true,
        sender_key: "bob@example.com",
      }),
    });
    expect(document.querySelector(".bulk-triage-bar")).toBeNull();

    // Select t-3 and t-4 and Trash via bulk-triage-bar
    act(() => {
      getRow("t-3").dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
      getRow("t-4").dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
    });
    const trashBtn = document.querySelector<HTMLButtonElement>(
      'button[title="Trash selected (Delete / D)"]',
    )!;
    await act(async () => {
      trashBtn.click();
    });
    expect(api.enqueueOp).toHaveBeenCalledWith({
      account_id: "acc-1",
      thread_id: "t-3",
      kind: "trash",
      payload_json: null,
    });
    expect(api.enqueueOp).toHaveBeenCalledWith({
      account_id: "acc-1",
      thread_id: "t-4",
      kind: "trash",
      payload_json: null,
    });
    expect(document.querySelector(".bulk-triage-bar")).toBeNull();
  });
});

describe("Sender bundling toggle in ThreadContextMenu (#157)", () => {
  function makeNotificationThread(overrides: Partial<Thread> & { id: string }): Thread {
    return {
      ...makeThreads()[0],
      category_id: "updates",
      sub_category_id: "notifications",
      needs_reply: false,
      is_unread: false,
      is_starred: false,
      last_message_at: "2026-12-15T16:00:00Z",
      ...overrides,
    };
  }

  it("removes row-bundle-toggle-* from row-actions-hover and toggles grouping via right-click menu on rows and collapsed bundle rows", async () => {
    const onSetSenderBundleEnabled = vi.fn();
    const acme1 = makeNotificationThread({
      id: "n-acme-1",
      subject: "Acme deploy succeeded",
      participants: [{ name: "Acme", email: "alerts@acme.example.com" }],
      last_message_at: "2026-12-15T17:00:00Z",
    });
    const acme2 = makeNotificationThread({
      id: "n-acme-2",
      subject: "Acme build passed",
      participants: [{ name: "Acme", email: "alerts@acme.example.com" }],
      last_message_at: "2026-12-15T16:00:00Z",
    });
    const soloEnabled = makeNotificationThread({
      id: "n-solo-1",
      subject: "Solo status ping",
      participants: [{ name: "SoloCo", email: "notify@soloco.example.com" }],
      last_message_at: "2026-12-15T15:00:00Z",
    });
    const threads = [acme1, acme2, soloEnabled];
    const api = createMockApi();

    act(() => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          fetchedThreadsById={makeFetchedThreads(threads)}
          initialCategoryId="updates"
          onSetSenderBundleEnabled={onSetSenderBundleEnabled}
          api={api}
        />,
      );
    });

    // AC 1: hover bar has no row-bundle-toggle-* button (only icon actions)
    expect(document.querySelector('[data-testid^="row-bundle-toggle-"]')).toBeNull();
    const hoverBar = getRow("n-acme-1").querySelector(".row-actions-hover");
    expect(hoverBar).not.toBeNull();
    expect(hoverBar!.querySelector(".btn-bundle-toggle")).toBeNull();
    expect(hoverBar!.textContent?.trim()).toBe("");

    // AC 2: right-click unbundled notification row -> "Group Acme by day" in sender-level section
    dispatchContextMenu(getRow("n-acme-1"));
    const labelsBefore = getMenuLabels();
    expect(labelsBefore).toEqual([
      "Reply",
      "Reply All",
      "Forward",
      "Archive",
      "Trash",
      "Mark as Unread",
      "Star",
      "Flag as Needs Reply",
      "Move to",
      "Group Acme by day",
      "Report Spam",
    ]);

    // Clicking "Group Acme by day" bundles Acme's same-day alerts into a collapsed bundle row
    await act(async () => {
      findMenuItem("Group Acme by day").click();
    });
    expect(onSetSenderBundleEnabled).toHaveBeenCalledWith(
      "acme.example.com",
      true,
      "Acme",
    );
    expect(getPrimaryMenu()).toBeNull();

    const bundleRow = document.querySelector<HTMLElement>(
      '.bundle-row[data-sender-key="acme.example.com"]',
    );
    expect(bundleRow).not.toBeNull();
    expect(bundleRow!.getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector('[data-thread-id="n-acme-1"]')).toBeNull();

    // AC 4: right-click collapsed bundle row -> offers "Stop grouping Acme"
    const bundleEvent = dispatchContextMenu(bundleRow!);
    expect(bundleEvent.defaultPrevented).toBe(true);
    const bundleMenuLabels = getMenuLabels();
    expect(bundleMenuLabels).toContain("Stop grouping Acme");
    expect(bundleMenuLabels).not.toContain("Group Acme by day");

    // Clicking "Stop grouping Acme" undoes bundling and restores individual rows
    await act(async () => {
      findMenuItem("Stop grouping Acme").click();
    });
    expect(onSetSenderBundleEnabled).toHaveBeenLastCalledWith(
      "acme.example.com",
      false,
      "Acme",
    );
    expect(document.querySelector('.bundle-row[data-sender-key="acme.example.com"]')).toBeNull();
    expect(document.querySelector('[data-thread-id="n-acme-1"]')).not.toBeNull();
    expect(document.querySelector('[data-thread-id="n-acme-2"]')).not.toBeNull();

    // Single-alert row: Group -> Stop grouping -> undo (without collapsing since only 1 row)
    dispatchContextMenu(getRow("n-solo-1"));
    expect(getMenuLabels()).toContain("Group SoloCo by day");
    await act(async () => {
      findMenuItem("Group SoloCo by day").click();
    });
    expect(onSetSenderBundleEnabled).toHaveBeenLastCalledWith(
      "soloco.example.com",
      true,
      "SoloCo",
    );

    dispatchContextMenu(getRow("n-solo-1"));
    expect(getMenuLabels()).toContain("Stop grouping SoloCo");
    await act(async () => {
      findMenuItem("Stop grouping SoloCo").click();
    });
    expect(onSetSenderBundleEnabled).toHaveBeenLastCalledWith(
      "soloco.example.com",
      false,
      "SoloCo",
    );
  });

  it("hides grouping rows outside notifications views, on non-notification rows, and when sender key is missing", () => {
    const noSenderNotif = makeNotificationThread({
      id: "n-no-sender",
      subject: "System notification without sender",
      participants: [],
    });
    const receiptInUpdates = makeNotificationThread({
      id: "n-receipt",
      subject: "Order receipt",
      sub_category_id: "receipts",
      participants: [{ name: "Shop", email: "receipts@shop.example.com" }],
    });
    const primaryThread: Thread = {
      ...makeThreads()[0],
      id: "n-primary",
      category_id: "primary",
      sub_category_id: null,
      participants: [{ name: "PrimarySender", email: "hello@primary.example.com" }],
    };
    const threads = [noSenderNotif, receiptInUpdates, primaryThread];
    const api = createMockApi();

    act(() => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          fetchedThreadsById={makeFetchedThreads(threads)}
          initialCategoryId="updates"
          api={api}
        />,
      );
    });

    // Missing sender key in Updates › Notifications -> neither row
    dispatchContextMenu(getRow("n-no-sender"));
    expect(getMenuLabels().some((l) => l.startsWith("Group ") || l.startsWith("Stop grouping "))).toBe(
      false,
    );
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    // Non-notification Updates thread (Receipts) -> neither row
    dispatchContextMenu(getRow("n-receipt"));
    expect(getMenuLabels().some((l) => l.startsWith("Group ") || l.startsWith("Stop grouping "))).toBe(
      false,
    );
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    // Outside notifications views (Primary tab) -> neither row
    act(() => {
      root.render(
        <SplitInboxView
          key="primary-view"
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          fetchedThreadsById={makeFetchedThreads(threads)}
          initialCategoryId="primary"
          api={api}
        />,
      );
    });
    dispatchContextMenu(getRow("n-primary"));
    expect(getMenuLabels().some((l) => l.startsWith("Group ") || l.startsWith("Stop grouping "))).toBe(
      false,
    );
  });

  it("hides grouping row for multi-sender bulk selection and shows it when every selected row shares one sender", async () => {
    const onSetSenderBundleEnabled = vi.fn();
    const acme1 = makeNotificationThread({
      id: "b-acme-1",
      subject: "Acme event 1",
      participants: [{ name: "Acme", email: "alerts@acme.example.com" }],
      last_message_at: "2026-12-15T17:00:00Z",
    });
    const acme2 = makeNotificationThread({
      id: "b-acme-2",
      subject: "Acme event 2",
      participants: [{ name: "Acme", email: "alerts@acme.example.com" }],
      last_message_at: "2026-12-15T16:00:00Z",
    });
    const beta1 = makeNotificationThread({
      id: "b-beta-1",
      subject: "Beta event 1",
      participants: [{ name: "Beta", email: "alerts@beta.example.com" }],
      last_message_at: "2026-12-15T15:00:00Z",
    });
    const threads = [acme1, acme2, beta1];
    const api = createMockApi();

    act(() => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          fetchedThreadsById={makeFetchedThreads(threads)}
          initialCategoryId="updates"
          onSetSenderBundleEnabled={onSetSenderBundleEnabled}
          api={api}
        />,
      );
    });

    // Multi-sender selection (Acme + Beta) -> hidden
    act(() => {
      getRow("b-acme-1").dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
      getRow("b-beta-1").dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
    });
    dispatchContextMenu(getRow("b-acme-1"));
    expect(
      getMenuLabels().some((l) => l.startsWith("Group ") || l.startsWith("Stop grouping ")),
    ).toBe(false);
    act(() => {
      findMenuItem("Clear selection").click();
    });

    // Same-sender selection (Acme 1 + Acme 2) -> shown and bundles Acme when clicked
    act(() => {
      getRow("b-acme-1").dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
      getRow("b-acme-2").dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
    });
    dispatchContextMenu(getRow("b-acme-1"));
    expect(getMenuLabels()).toContain("Group Acme by day");
    await act(async () => {
      findMenuItem("Group Acme by day").click();
    });
    expect(onSetSenderBundleEnabled).toHaveBeenCalledWith(
      "acme.example.com",
      true,
      "Acme",
    );
    expect(
      document.querySelector('.bundle-row[data-sender-key="acme.example.com"]'),
    ).not.toBeNull();
  });

  it("preserves Robinhood default bundling and offers Stop grouping Robinhood on the bundle row", async () => {
    const onSetSenderBundleEnabled = vi.fn();
    const rh1 = makeNotificationThread({
      id: "rh-1",
      subject: "Your market buy order for AAPL was executed",
      participants: [{ name: "Robinhood", email: "alerts@robinhood.com" }],
      last_message_at: "2026-12-15T17:00:00Z",
    });
    const rh2 = makeNotificationThread({
      id: "rh-2",
      subject: "Your market buy order for MSFT was executed",
      participants: [{ name: "Robinhood", email: "alerts@robinhood.com" }],
      last_message_at: "2026-12-15T16:00:00Z",
    });
    const threads = [rh1, rh2];
    const api = createMockApi();

    act(() => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          fetchedThreadsById={makeFetchedThreads(threads)}
          initialCategoryId="updates"
          onSetSenderBundleEnabled={onSetSenderBundleEnabled}
          api={api}
        />,
      );
    });

    const rhBundleRow = document.querySelector<HTMLElement>(
      '.bundle-row[data-sender-key="robinhood.com"]',
    );
    expect(rhBundleRow).not.toBeNull();

    dispatchContextMenu(rhBundleRow!);
    expect(getMenuLabels()).toContain("Stop grouping Robinhood");
    await act(async () => {
      findMenuItem("Stop grouping Robinhood").click();
    });
    expect(onSetSenderBundleEnabled).toHaveBeenCalledWith(
      "robinhood.com",
      false,
      "Robinhood",
    );
    expect(
      document.querySelector('.bundle-row[data-sender-key="robinhood.com"]'),
    ).toBeNull();
    expect(document.querySelector('[data-testid^="row-bundle-toggle-"]')).toBeNull();
  });
});
