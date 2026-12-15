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
            from_addr: thread.participants[0],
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

function getMenuItems(): HTMLButtonElement[] {
  return Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menu"] [role="menuitem"]'));
}

function findMenuItem(text: string): HTMLButtonElement {
  const item = getMenuItems().find((btn) => btn.textContent?.includes(text));
  if (!item) {
    throw new Error(`Menu item "${text}" not found in: ${getMenuItems().map((b) => b.textContent).join(" | ")}`);
  }
  return item;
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
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("ThreadContextMenu & WKWebView context menu suppression", () => {
  it("opens rich context menu on thread right-click with expected actions and keyboard navigation", () => {
    const threads = makeThreads();
    const api = createMockApi();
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
          onOpenThreadWindow={onOpenThreadWindow}
        />,
      );
    });

    const event = dispatchContextMenu(getRow("t-1"));
    expect(event.defaultPrevented).toBe(true);

    const menu = document.querySelector<HTMLElement>('[role="menu"]');
    expect(menu).not.toBeNull();
    expect(menu?.textContent).toContain("Reply");
    expect(menu?.textContent).toContain("Reply All");
    expect(menu?.textContent).toContain("Forward");
    expect(menu?.textContent).toContain("Open in New Window");
    expect(menu?.textContent).toContain("Archive");
    expect(menu?.textContent).toContain("Trash");
    expect(menu?.textContent).toContain("Mark as Read");
    expect(menu?.textContent).toContain("Star");
    expect(menu?.textContent).toContain("Move…");
    expect(menu?.textContent).toContain("Move to Category");
    expect(menu?.textContent).not.toContain("Important");
    expect(menu?.textContent).toContain("Needs Reply");
    expect(menu?.textContent).toContain("Receipts & Purchases");
    expect(menu?.textContent).toContain("Shipping & Deliveries");
    expect(menu?.textContent).toContain("Security & Account");
    expect(menu?.textContent).toContain("Newsletters");
    expect(menu?.textContent).toContain("Promotions");
    expect(menu?.textContent).toContain("Social");
    expect(menu?.textContent).toContain("Notifications");
    expect(menu?.textContent).toContain("Select thread");
    expect(menu?.textContent).toContain("Select all in view");

    // Keyboard navigation inside menu
    const items = getMenuItems();
    expect(document.activeElement).toBe(items[0]);
    act(() => {
      menu!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(document.activeElement).toBe(items[1]);
    act(() => {
      menu!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    });
    expect(document.activeElement).toBe(items[items.length - 1]);
    act(() => {
      menu!.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    });
    expect(document.activeElement).toBe(items[0]);

    // Escape closes menu
    act(() => {
      menu!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector('[role="menu"]')).toBeNull();

    // Reopen and verify Mark as Unread + Remove Star on t-2 (read + starred), plus outside pointerdown closes
    dispatchContextMenu(getRow("t-2"));
    expect(document.querySelector('[role="menu"]')?.textContent).toContain("Mark as Unread");
    expect(document.querySelector('[role="menu"]')?.textContent).toContain("Remove Star");

    act(() => {
      document.querySelector(".sidebar")!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    });
    expect(document.querySelector('[role="menu"]')).toBeNull();

    // Window blur closes menu
    dispatchContextMenu(getRow("t-1"));
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(document.querySelector('[role="menu"]')).toBeNull();

    // Scroll closes menu and viewport edge clamps coordinates
    dispatchContextMenu(getRow("t-1"), { clientX: 5000, clientY: 5000 });
    const clampedMenu = document.querySelector<HTMLElement>('[role="menu"]')!;
    expect(Number.parseFloat(clampedMenu.style.left)).toBeLessThanOrEqual(1280);
    expect(Number.parseFloat(clampedMenu.style.top)).toBeLessThanOrEqual(800);
    act(() => {
      document.querySelector(".thread-list")!.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it("triggers Reply, Open in New Window, Star, Mark Read/Unread, Move to Category, and Archive from menu", async () => {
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
    expect(document.querySelector('[role="menu"]')).toBeNull();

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
    await act(async () => { findMenuItem("Star").click(); });
    expect(api.enqueueOp).toHaveBeenCalledWith({
      account_id: "acc-1",
      thread_id: "t-1",
      kind: "star",
      payload_json: null,
    });

    // Mark as Read
    dispatchContextMenu(getRow("t-1"));
    await act(async () => { findMenuItem("Mark as Read").click(); });
    expect(api.enqueueOp).toHaveBeenCalledWith({
      account_id: "acc-1",
      thread_id: "t-1",
      kind: "mark_read",
      payload_json: null,
    });

    // Now t-1 is read -> Mark as Unread
    dispatchContextMenu(getRow("t-1"));
    await act(async () => { findMenuItem("Mark as Unread").click(); });
    expect(api.enqueueOp).toHaveBeenCalledWith({
      account_id: "acc-1",
      thread_id: "t-1",
      kind: "mark_unread",
      payload_json: null,
    });

    // Move to Category (Receipts & Purchases)
    dispatchContextMenu(getRow("t-3"));
    await act(async () => { findMenuItem("Receipts & Purchases").click(); });
    expect(api.enqueueOp).toHaveBeenCalledWith({
      account_id: "acc-1",
      thread_id: "t-3",
      kind: "move_category",
      payload_json: expect.objectContaining({
        category_id: "receipts",
        create_sender_rule: true,
        sender_key: "carol@example.com",
      }),
    });
    expect(document.querySelector('[data-thread-id="t-3"]')).toBeNull();

    // Archive
    dispatchContextMenu(getRow("t-2"));
    await act(async () => { findMenuItem("Archive").click(); });
    expect(api.enqueueOp).toHaveBeenCalledWith({
      account_id: "acc-1",
      thread_id: "t-2",
      kind: "archive",
      payload_json: null,
    });
    expect(document.querySelector('[data-thread-id="t-2"]')).toBeNull();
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

    // Non-editable chrome suppresses native menu
    const sidebarEvent = dispatchContextMenu(document.querySelector(".sidebar")!);
    expect(sidebarEvent.defaultPrevented).toBe(true);

    const topbarEvent = dispatchContextMenu(document.querySelector(".list-topbar")!);
    expect(topbarEvent.defaultPrevented).toBe(true);

    // Readable email body preserves native menu
    const msgBody = document.querySelector(".msg-body");
    expect(msgBody).not.toBeNull();
    const msgBodyEvent = dispatchContextMenu(msgBody!);
    expect(msgBodyEvent.defaultPrevented).toBe(false);

    // Editable elements inside .app-shell preserve native menu
    const appShell = document.querySelector(".app-shell")!;
    const input = document.createElement("input");
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    appShell.append(input, editable);

    expect(dispatchContextMenu(input).defaultPrevented).toBe(false);
    expect(dispatchContextMenu(editable).defaultPrevented).toBe(false);

    // Non-empty text selection preserves native menu on chrome
    const originalGetSelection = window.getSelection;
    window.getSelection = () => ({ toString: () => "selected text" }) as Selection;
    try {
      expect(dispatchContextMenu(document.querySelector(".list-topbar")!).defaultPrevented).toBe(false);
    } finally {
      window.getSelection = originalGetSelection;
    }
  });
});

describe("Multi-select & bulk triage", () => {
  it("supports right-click Select thread, Cmd-click, Shift-click range, Select all in view, bulk actions, and Esc clear", async () => {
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

    // 1. Right-click t-1 -> Select thread
    dispatchContextMenu(getRow("t-1"));
    act(() => findMenuItem("Select thread").click());

    expect(document.querySelector(".bulk-triage-bar")?.textContent).toContain("1 selected");
    const checkboxes = document.querySelectorAll<HTMLInputElement>('input[type="checkbox"][aria-label="Select conversation"]');
    expect(checkboxes.length).toBe(4);
    expect(getRow("t-1").dataset.multiSelected).toBe("true");

    // 2. Cmd-click t-3 adds to selection without opening t-3 or losing t-1
    act(() => {
      getRow("t-3").dispatchEvent(new MouseEvent("click", { bubbles: true, metaKey: true }));
    });
    expect(document.querySelector(".bulk-triage-bar")?.textContent).toContain("2 selected");
    expect(getRow("t-1").dataset.multiSelected).toBe("true");
    expect(getRow("t-3").dataset.multiSelected).toBe("true");
    // Reader stayed on t-1
    expect(document.querySelector(".thread-subject-title")?.textContent).toContain("First Important Thread");

    // 3. Right-click a selected thread opens bulk-labeled context menu
    dispatchContextMenu(getRow("t-1"));
    expect(document.querySelector('[role="menu"]')?.textContent).toContain("Archive 2 selected");
    expect(document.querySelector('[role="menu"]')?.textContent).toContain("Remove from selection");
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

    // 6. Select all in view via right-click -> Bulk U (Mark Read) -> Bulk S (Star) -> Checkbox toggle -> Bulk E (Archive)
    dispatchContextMenu(getRow("t-1"));
    act(() => findMenuItem("Select all in view").click());
    expect(document.querySelector(".bulk-triage-bar")?.textContent).toContain("4 selected");

    // Keyboard U marks unread threads (t-1 and t-3) as read
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "u", bubbles: true }));
    });
    expect(api.enqueueOp).toHaveBeenCalledWith(expect.objectContaining({ thread_id: "t-1", kind: "mark_read" }));
    expect(api.enqueueOp).toHaveBeenCalledWith(expect.objectContaining({ thread_id: "t-3", kind: "mark_read" }));

    // Keyboard S stars remaining unstarred threads (t-1, t-3, t-4)
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "s", bubbles: true }));
    });
    expect(api.enqueueOp).toHaveBeenCalledWith(expect.objectContaining({ thread_id: "t-1", kind: "star" }));
    expect(api.enqueueOp).toHaveBeenCalledWith(expect.objectContaining({ thread_id: "t-3", kind: "star" }));
    expect(api.enqueueOp).toHaveBeenCalledWith(expect.objectContaining({ thread_id: "t-4", kind: "star" }));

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
      expect(api.enqueueOp).toHaveBeenCalledWith(expect.objectContaining({ thread_id: id, kind: "archive" }));
    }
    expect(document.querySelector(".bulk-triage-bar")).toBeNull();
    expect(document.querySelector('[data-thread-id="t-4"]')).not.toBeNull();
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

    const moveBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Move selected to category"]')!;
    act(() => {
      moveBtn.click();
    });
    const newslettersOption = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="dialog"][aria-label="Move to Category"] [role="option"]'),
    ).find((opt) => opt.textContent?.includes("Newsletters"))!;
    await act(async () => {
      newslettersOption.click();
    });
    expect(api.enqueueOp).toHaveBeenCalledWith({
      account_id: "acc-1",
      thread_id: "t-1",
      kind: "move_category",
      payload_json: expect.objectContaining({
        category_id: "newsletters",
        create_sender_rule: true,
        sender_key: "alice@example.com",
      }),
    });
    expect(api.enqueueOp).toHaveBeenCalledWith({
      account_id: "acc-1",
      thread_id: "t-2",
      kind: "move_category",
      payload_json: expect.objectContaining({
        category_id: "newsletters",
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
    const trashBtn = document.querySelector<HTMLButtonElement>('button[title="Trash selected (Delete / D)"]')!;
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
