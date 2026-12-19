// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, Category, Thread } from "../../../contracts";
import { DEFAULT_SPLIT_CATEGORIES, SplitInboxView } from "../index";
import { buildAccountColorMap } from "../VirtualizedThreadList";
import { setPlatformOverrideForTest } from "../../shared/platform";

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    startDragging: vi.fn().mockResolvedValue(undefined),
    listen: vi.fn().mockResolvedValue(() => {}),
  }),
}));

const ACCOUNTS: Account[] = [
  {
    id: "acc-personal",
    provider: "gmail",
    email: "alex@example.com",
    display_name: "Personal",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T09:00:00Z",
  },
  {
    id: "acc-work",
    provider: "outlook",
    email: "alex.work@example.com",
    display_name: "Work",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T09:00:00Z",
  },
  {
    id: "acc-studio",
    provider: "imap",
    email: "studio@example.com",
    display_name: "Studio",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T09:00:00Z",
  },
];

function makeThread(overrides: Partial<Thread> & { id: string }): Thread {
  return {
    account_id: "acc-personal",
    provider_thread_id: `pt-${overrides.id}`,
    subject: `Subject ${overrides.id}`,
    snippet: `Snippet ${overrides.id}`,
    participants: [{ name: "Sender", email: "sender@example.com" }],
    category_id: "primary",
    sub_category_id: null,
    is_unread: true,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-14T10:00:00Z",
    message_count: 1,
    label_ids: ["INBOX", "UNREAD"],
    ai_confidence: 0.9,
    ai_provider_id: "rules",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T10:00:00Z",
    ...overrides,
  };
}

function makeFixtureThreads(): Thread[] {
  return [
    makeThread({
      id: "t-p-primary-1",
      account_id: "acc-personal",
      category_id: "primary",
      is_unread: true,
      is_starred: true,
      last_message_at: "2026-12-14T12:00:00Z",
    }),
    makeThread({
      id: "t-p-primary-read",
      account_id: "acc-personal",
      category_id: "primary",
      is_unread: false,
      label_ids: ["INBOX"],
      last_message_at: "2026-12-14T11:50:00Z",
    }),
    makeThread({
      id: "t-p-updates-1",
      account_id: "acc-personal",
      category_id: "updates",
      is_unread: true,
      last_message_at: "2026-12-14T11:40:00Z",
    }),
    makeThread({
      id: "t-w-primary-1",
      account_id: "acc-work",
      category_id: "primary",
      is_unread: true,
      last_message_at: "2026-12-14T11:30:00Z",
    }),
    makeThread({
      id: "t-w-social-1",
      account_id: "acc-work",
      category_id: "social",
      is_unread: true,
      is_starred: true,
      last_message_at: "2026-12-14T11:20:00Z",
    }),
    makeThread({
      id: "t-p-archived",
      account_id: "acc-personal",
      category_id: "primary",
      is_archived: true,
      is_unread: true,
      label_ids: [],
      last_message_at: "2026-12-14T11:10:00Z",
    }),
    makeThread({
      id: "t-w-archived",
      account_id: "acc-work",
      category_id: "primary",
      is_archived: true,
      is_unread: false,
      label_ids: [],
      last_message_at: "2026-12-14T11:00:00Z",
    }),
    makeThread({
      id: "t-p-spam",
      account_id: "acc-personal",
      category_id: "cat-spam",
      is_unread: true,
      label_ids: ["SPAM"],
      last_message_at: "2026-12-14T10:50:00Z",
    }),
    makeThread({
      id: "t-w-spam",
      account_id: "acc-work",
      category_id: "cat-spam",
      is_unread: true,
      label_ids: ["SPAM"],
      last_message_at: "2026-12-14T10:40:00Z",
    }),
  ];
}

describe("Sidebar Mailboxes & Account Scoping (#126)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    Object.defineProperty(window, "innerWidth", {
      value: 1440,
      writable: true,
      configurable: true,
    });
    window.localStorage.clear();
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

  async function pressKey(
    key: string,
    opts: KeyboardEventInit = {},
    target: EventTarget = document,
  ) {
    await act(async () => {
      target.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...opts }),
      );
    });
  }

  async function releaseKey(
    key: string,
    opts: KeyboardEventInit = {},
    target: EventTarget = document,
  ) {
    await act(async () => {
      target.dispatchEvent(
        new KeyboardEvent("keyup", { key, bubbles: true, cancelable: true, ...opts }),
      );
    });
  }

  it("renders exact sidebar order in dark & light themes, 14px mailbox icons with no counts, no chevrons/folder lists, no All Mail, and #114 account monograms (AC 1, 2, 3, 8, 9)", async () => {
    const threads = makeFixtureThreads();

    for (const theme of ["dark", "light"] as const) {
      await act(async () => {
        root.render(
          <SplitInboxView
            key={theme}
            categories={DEFAULT_SPLIT_CATEGORIES}
            threads={threads}
            accounts={ACCOUNTS}
            initialTheme={theme}
          />,
        );
      });

      expect(container.querySelector(".app-shell")?.getAttribute("data-theme")).toBe(theme);

      const sidebar = container.querySelector<HTMLElement>("#inbox-sidebar")!;
      // Exact top-to-bottom structural order
      const orderedAnchors = [
        sidebar.querySelector(".brand-tag")!,
        sidebar.querySelector(".btn-compose")!,
        ...Array.from(sidebar.querySelectorAll(".nav-label")).slice(0, 1),
        sidebar.querySelector('[data-testid="sidebar-inbox-nav"]')!,
        sidebar.querySelector("#inbox-category-list")!,
        sidebar.querySelector('[data-testid="sidebar-drafts-nav"]')!,
        sidebar.querySelector('[data-testid="sidebar-sent-nav"]')!,
        sidebar.querySelector('[data-testid="sidebar-archived-nav"]')!,
        sidebar.querySelector('[data-testid="sidebar-starred-nav"]')!,
        sidebar.querySelector('[data-testid="sidebar-spam-nav"]')!,
        ...Array.from(sidebar.querySelectorAll(".nav-label")).slice(1, 2),
        sidebar.querySelector('[data-testid="sidebar-account-all"]')!,
        sidebar.querySelector('[data-testid="sidebar-account-acc-personal"]')!,
        sidebar.querySelector('[data-testid="sidebar-account-acc-work"]')!,
        sidebar.querySelector('[data-testid="sidebar-account-acc-studio"]')!,
        sidebar.querySelector(".sidebar-footer")!,
      ];

      for (let i = 0; i < orderedAnchors.length - 1; i++) {
        expect(orderedAnchors[i]).not.toBeNull();
        expect(
          Boolean(
            orderedAnchors[i].compareDocumentPosition(orderedAnchors[i + 1]) &
              Node.DOCUMENT_POSITION_FOLLOWING,
          ),
        ).toBe(true);
      }

      // Section labels
      const labels = Array.from(sidebar.querySelectorAll(".nav-label")).map((el) =>
        el.textContent?.trim(),
      );
      expect(labels).toEqual(["Inbox", "Accounts"]);

      // AC 2: Archived, Starred, Spam have 14px icons and NO counts
      for (const testId of [
        "sidebar-archived-nav",
        "sidebar-starred-nav",
        "sidebar-spam-nav",
      ]) {
        const btn = sidebar.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!;
        const svg = btn.querySelector("svg.hearth-icon")!;
        expect(svg).not.toBeNull();
        expect(svg.getAttribute("width")).toBe("14");
        expect(svg.getAttribute("height")).toBe("14");
        expect(btn.querySelector(".count-pill")).toBeNull();
        expect(btn.textContent?.replace(/\s+/g, "")).not.toMatch(/\d/);
      }

      // AC 3: No disclosure chevrons, no per-account folder lists, no All Mail in sidebar
      expect(sidebar.querySelector(".nav-disclosure-btn")).toBeNull();
      expect(sidebar.querySelector(".nav-chevron")).toBeNull();
      expect(sidebar.querySelector(".nav-account-folders")).toBeNull();
      expect(sidebar.querySelector(".nav-account-folder-item")).toBeNull();
      expect(sidebar.textContent).not.toContain("All Mail");

      // No category tab row added to list pane
      expect(container.querySelector(".list-pane .category-tabs")).toBeNull();
      expect(container.querySelector(".list-pane .split-tabs")).toBeNull();

      // AC 8: All Accounts is default on fresh launch
      const allAccountsBtn = sidebar.querySelector<HTMLButtonElement>(
        '[data-testid="sidebar-account-all"]',
      )!;
      expect(allAccountsBtn.classList.contains("active")).toBe(true);
      expect(allAccountsBtn.getAttribute("aria-pressed")).toBe("true");

      // AC 9: Account monograms use #114 color map & letter logic (G, O, S)
      const colorMap = buildAccountColorMap(ACCOUNTS);
      const personalMonogram = sidebar.querySelector<HTMLElement>(
        '[data-testid="sidebar-account-acc-personal"] .acct-monogram',
      )!;
      const workMonogram = sidebar.querySelector<HTMLElement>(
        '[data-testid="sidebar-account-acc-work"] .acct-monogram',
      )!;
      const studioMonogram = sidebar.querySelector<HTMLElement>(
        '[data-testid="sidebar-account-acc-studio"] .acct-monogram',
      )!;
      expect(personalMonogram.textContent).toBe("G");
      expect(workMonogram.textContent).toBe("O");
      expect(studioMonogram.textContent).toBe("S");
      expect(personalMonogram.style.color).toBeTruthy();
      expect(workMonogram.style.color).toBeTruthy();
      expect(studioMonogram.style.color).toBeTruthy();
      // Distinct account colors from buildAccountColorMap
      expect(colorMap.get("acc-personal")).not.toBe(colorMap.get("acc-work"));
      expect(personalMonogram.style.color).not.toBe(workMonogram.style.color);
    }
  });

  it("renders dynamic custom categories (including empty ones) with account-scoped unread counts and blank zeros (AC 4, 5)", async () => {
    const customCategories: Category[] = [
      {
        id: "cat-clients",
        slug: "clients",
        name: "Clients",
        description: "Client threads",
        sort_order: 1,
        is_system: false,
        is_hidden: false,
        color: "#6366f1",
        icon: null,
      },
      {
        id: "cat-billing",
        slug: "billing",
        name: "Billing",
        description: "Invoices",
        sort_order: 2,
        is_system: false,
        is_hidden: false,
        color: "#10b981",
        icon: null,
      },
      {
        id: "cat-empty",
        slug: "empty-bucket",
        name: "Empty Bucket",
        description: "Zero threads",
        sort_order: 3,
        is_system: false,
        is_hidden: false,
        color: "#f59e0b",
        icon: null,
      },
    ];
    const threads: Thread[] = [
      makeThread({ id: "c1", account_id: "acc-personal", category_id: "cat-clients", is_unread: true }),
      makeThread({ id: "c2", account_id: "acc-personal", category_id: "cat-clients", is_unread: false }),
      makeThread({ id: "c3", account_id: "acc-work", category_id: "cat-clients", is_unread: true }),
      makeThread({ id: "b1", account_id: "acc-work", category_id: "cat-billing", is_unread: true }),
      makeThread({ id: "b-arch", account_id: "acc-work", category_id: "cat-billing", is_unread: true, is_archived: true }),
    ];

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={customCategories}
          threads={threads}
          accounts={ACCOUNTS}
          initialCategoryId="all"
        />,
      );
    });

    const catLabels = Array.from(
      container.querySelectorAll<HTMLElement>(".nav-category-item .truncate"),
    ).map((el) => el.textContent?.trim());
    expect(catLabels).toEqual(["Clients", "Billing", "Empty Bucket"]);

    const countOf = (testId: string) =>
      container.querySelector(`[data-testid="${testId}"] .count-pill`)?.textContent ?? null;

    // All Accounts scope: 3 unread total (c1, c3, b1); Clients=2, Billing=1, Empty Bucket=""
    expect(countOf("sidebar-inbox-nav")).toBe("3");
    expect(countOf("sidebar-cat-clients")).toBe("2");
    expect(countOf("sidebar-cat-billing")).toBe("1");
    expect(countOf("sidebar-cat-empty-bucket")).toBe("");

    // Scope to Personal: 1 unread total (c1); Clients=1, Billing="", Empty Bucket=""
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="sidebar-account-acc-personal"]')!
        .click();
    });
    expect(countOf("sidebar-inbox-nav")).toBe("1");
    expect(countOf("sidebar-cat-clients")).toBe("1");
    expect(countOf("sidebar-cat-billing")).toBe("");
    expect(countOf("sidebar-cat-empty-bucket")).toBe("");

    // Scope to Studio (0 unread): Inbox="", all categories=""
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="sidebar-account-acc-studio"]')!
        .click();
    });
    expect(countOf("sidebar-inbox-nav")).toBe("");
    expect(countOf("sidebar-cat-clients")).toBe("");
    expect(countOf("sidebar-cat-billing")).toBe("");
    expect(countOf("sidebar-cat-empty-bucket")).toBe("");
  });

  it("syncs category state & active highlight identically across sidebar click, 0-9, arrow keys, and Cmd+K (AC 6)", async () => {
    const threads = makeFixtureThreads();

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

    const snapshot = () => ({
      title: container.querySelector(".list-title")?.textContent,
      activeNav: container.querySelector('#inbox-sidebar nav[aria-label="Inbox categories"] .active')?.getAttribute("data-testid"),
      ariaCurrent: container.querySelector('#inbox-sidebar nav[aria-label="Inbox categories"] [aria-current="page"]')?.getAttribute("data-testid"),
      threadIds: Array.from(container.querySelectorAll<HTMLElement>("[data-thread-id]")).map((el) =>
        el.getAttribute("data-thread-id"),
      ),
    });

    // 1. Click Updates from Archived -> returns to Inbox/Updates
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="sidebar-archived-nav"]')!.click();
    });
    expect(snapshot().title).toBe("Archived");

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="sidebar-cat-updates"]')!.click();
    });
    const clickSnap = snapshot();
    expect(clickSnap).toEqual({
      title: "Updates",
      activeNav: "sidebar-cat-updates",
      ariaCurrent: "sidebar-cat-updates",
      threadIds: ["t-p-updates-1"],
    });

    // 2. Digit 4 selects Updates identically
    await pressKey("`");
    expect(snapshot().activeNav).toBe("sidebar-inbox-nav");
    await pressKey("4");
    expect(snapshot()).toEqual(clickSnap);

    // 3. ArrowLeft / ArrowRight reaches Updates identically
    await pressKey("ArrowLeft"); // Promotions
    expect(snapshot().activeNav).toBe("sidebar-cat-promotions");
    await pressKey("ArrowRight"); // Updates
    expect(snapshot()).toEqual(clickSnap);

    // 4. Command Palette (Cmd+K) selects Updates identically
    await pressKey("`");
    await pressKey("k", { metaKey: true });
    const paletteUpdates = Array.from(
      container.querySelectorAll<HTMLButtonElement>(".palette-item"),
    ).find((btn) => btn.textContent?.includes("Switch Category: Updates"))!;
    expect(paletteUpdates).toBeDefined();
    await act(async () => {
      paletteUpdates.click();
    });
    expect(snapshot()).toEqual(clickSnap);
  });

  it("opens Archived/Starred/Spam within current account scope and preserves mailbox/category when switching accounts (AC 7, 11)", async () => {
    const threads = makeFixtureThreads();
    const onFolderChange = vi.fn();

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          initialCategoryId="all"
          onFolderChange={onFolderChange}
        />,
      );
    });

    const visibleIds = () =>
      Array.from(container.querySelectorAll<HTMLElement>("[data-thread-id]")).map((el) =>
        el.getAttribute("data-thread-id"),
      );

    // Scope to Work via Ctrl+2
    await pressKey("2", { ctrlKey: true });
    expect(
      container
        .querySelector('[data-testid="sidebar-account-acc-work"]')
        ?.classList.contains("active"),
    ).toBe(true);

    // Open Archived -> stays in Work scope
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="sidebar-archived-nav"]')!.click();
    });
    expect(onFolderChange).toHaveBeenLastCalledWith("archived", "acc-work");
    expect(visibleIds()).toEqual(["t-w-archived"]);

    // Switch account to Personal -> stays in Archived, now Personal's archived threads
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="sidebar-account-acc-personal"]')!
        .click();
    });
    expect(onFolderChange).toHaveBeenLastCalledWith("archived", "acc-personal");
    expect(container.querySelector(".list-title")?.textContent).toBe("Archived");
    expect(visibleIds()).toEqual(["t-p-archived"]);

    // Open Starred -> stays in Personal scope
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="sidebar-starred-nav"]')!.click();
    });
    expect(onFolderChange).toHaveBeenLastCalledWith("starred", "acc-personal");
    expect(visibleIds()).toEqual(["t-p-primary-1"]);

    // Switch account to Work -> stays in Starred, now Work's starred thread
    await pressKey("2", { ctrlKey: true });
    expect(onFolderChange).toHaveBeenLastCalledWith("starred", "acc-work");
    expect(visibleIds()).toEqual(["t-w-social-1"]);

    // Open Spam -> stays in Work scope (does NOT reset to All Accounts!)
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="sidebar-spam-nav"]')!.click();
    });
    expect(onFolderChange).toHaveBeenLastCalledWith("spam", "acc-work");
    expect(visibleIds()).toEqual(["t-w-spam"]);

    // Switch back to All Accounts via Ctrl+` -> stays in Spam, shows both accounts' spam
    await pressKey("`", { ctrlKey: true, code: "Backquote" });
    expect(onFolderChange).toHaveBeenLastCalledWith("spam", "all");
    expect(visibleIds()).toEqual(["t-p-spam", "t-w-spam"]);

    // Open All Mail via Cmd+K -> stays in All Accounts, switching account keeps All Mail
    await pressKey("k", { metaKey: true });
    const allMailItem = Array.from(
      container.querySelectorAll<HTMLButtonElement>(".palette-item"),
    ).find((btn) => btn.textContent?.includes("All Mail"))!;
    expect(allMailItem).toBeDefined();
    await act(async () => {
      allMailItem.click();
    });
    expect(container.querySelector(".list-title")?.textContent).toBe("All Mail");
    await pressKey("1", { ctrlKey: true });
    expect(container.querySelector(".list-title")?.textContent).toBe("All Mail");
    expect(visibleIds()).toEqual([
      "t-p-primary-1",
      "t-p-primary-read",
      "t-p-updates-1",
      "t-p-archived",
    ]);

    // Select Primary category, then switch account to Work -> preserves Primary category
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="sidebar-cat-primary"]')!.click();
    });
    expect(visibleIds()).toEqual(["t-p-primary-1", "t-p-primary-read"]);
    await pressKey("2", { ctrlKey: true });
    expect(container.querySelector(".list-title")?.textContent).toBe("Primary");
    expect(visibleIds()).toEqual(["t-w-primary-1"]);
  });

  it("wires G I, G A, G S, G T (no-op) and preserves standalone A/S in SplitInboxView (AC 10)", async () => {
    const threads = makeFixtureThreads();
    const onReply = vi.fn();
    const enqueueOp = vi.fn().mockResolvedValue({ id: "op-1" });

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          initialAccountId="acc-work"
          initialCategoryId="primary"
          onReply={onReply}
          api={{ enqueueOp, undoOp: vi.fn() }}
        />,
      );
    });

    // G A -> Archived in current scope (Work), does NOT trigger Reply All
    await pressKey("g");
    await pressKey("a");
    expect(container.querySelector(".list-title")?.textContent).toBe("Archived");
    expect(container.querySelector('[data-thread-id="t-w-archived"]')).not.toBeNull();
    expect(onReply).not.toHaveBeenCalled();

    // G S -> Starred in current scope (Work), does NOT toggle star
    await pressKey("g");
    await pressKey("s");
    expect(container.querySelector(".list-title")?.textContent).toBe("Starred");
    expect(container.querySelector('[data-thread-id="t-w-social-1"]')).not.toBeNull();
    expect(enqueueOp).not.toHaveBeenCalled();

    // G T -> reserved no-op (stays on Starred)
    await pressKey("g");
    await pressKey("t");
    expect(container.querySelector(".list-title")?.textContent).toBe("Starred");

    // G I -> Inbox (All) in current scope (Work)
    await pressKey("g");
    await pressKey("i");
    expect(container.querySelector(".list-title")?.textContent).toBe("Work");
    expect(
      container
        .querySelector('[data-testid="sidebar-inbox-nav"]')
        ?.getAttribute("aria-current"),
    ).toBe("page");

    // Standalone A -> Reply All, standalone S -> toggles star on currently selected thread
    await pressKey("a");
    expect(onReply).toHaveBeenCalledWith(expect.objectContaining({ id: "t-w-social-1" }), "replyAll");
    await pressKey("s");
    expect(enqueueOp).toHaveBeenCalledWith(
      expect.objectContaining({ thread_id: "t-w-social-1", kind: "unstar" }),
    );
  });

  it("hides sidebar shortcut hints at rest, reveals them in place of counts while Ctrl is held, restores counts on release/blur/visibilitychange, and includes hints in hover tooltips", async () => {
    const threads = makeFixtureThreads();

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

    const sidebarScroll = container.querySelector<HTMLElement>(".sidebar-scroll")!;

    // At rest: ZERO <kbd> hints on any sidebar nav row
    expect(sidebarScroll.querySelectorAll("kbd")).toHaveLength(0);
    expect(container.querySelector('[data-testid="sidebar-inbox-nav"] .count-pill')?.textContent).toBe("4");
    expect(container.querySelector('[data-testid="sidebar-cat-primary"] .count-pill')?.textContent).toBe("2");
    expect(container.querySelector('[data-testid="sidebar-account-all"] .count-pill')?.textContent).toBe("4");
    expect(container.querySelector('[data-testid="sidebar-account-acc-personal"] .count-pill')?.textContent).toBe("2");
    expect(container.querySelector('[data-testid="sidebar-account-acc-work"] .count-pill')?.textContent).toBe("2");
    // Compose button keeps its C hint at rest
    expect(container.querySelector(".btn-compose kbd")?.textContent).toBe("C");

    // Hover tooltips carry shortcut hints
    expect(container.querySelector('[data-testid="sidebar-inbox-nav"]')?.getAttribute("title")).toContain("`");
    expect(container.querySelector('[data-testid="sidebar-cat-primary"]')?.getAttribute("title")).toContain("(1)");
    expect(container.querySelector('[data-testid="sidebar-archived-nav"]')?.getAttribute("title")).toBe("Archived (G A)");
    expect(container.querySelector('[data-testid="sidebar-starred-nav"]')?.getAttribute("title")).toBe("Starred (G S)");
    expect(container.querySelector('[data-testid="sidebar-spam-nav"]')?.getAttribute("title")).toBe("Spam (9)");
    expect(container.querySelector('[data-testid="sidebar-account-all"]')?.getAttribute("title")).toBe("All Accounts (⌃`)");
    expect(container.querySelector('[data-testid="sidebar-account-acc-personal"]')?.getAttribute("title")).toContain("⌃1");
    expect(container.querySelector('[data-testid="sidebar-account-acc-work"]')?.getAttribute("title")).toContain("⌃2");

    // Hold Control -> hints appear in place of counts on EVERY row with a shortcut
    await pressKey("Control", { ctrlKey: true });

    const kbdOf = (testId: string) =>
      container.querySelector(`[data-testid="${testId}"] kbd`)?.textContent ?? null;
    const countOf = (testId: string) =>
      container.querySelector(`[data-testid="${testId}"] .count-pill`);

    expect(kbdOf("sidebar-inbox-nav")).toBe("`");
    expect(countOf("sidebar-inbox-nav")).toBeNull();
    expect(kbdOf("sidebar-cat-primary")).toBe("1");
    expect(countOf("sidebar-cat-primary")).toBeNull();
    expect(kbdOf("sidebar-cat-social")).toBe("2");
    expect(kbdOf("sidebar-cat-promotions")).toBe("3");
    expect(kbdOf("sidebar-cat-updates")).toBe("4");
    expect(kbdOf("sidebar-cat-needs-reply")).toBe("5");
    expect(container.querySelector('[data-testid="sidebar-cat-forums"]')).toBeNull();
    expect(kbdOf("sidebar-archived-nav")).toBe("G A");
    expect(kbdOf("sidebar-starred-nav")).toBe("G S");
    expect(kbdOf("sidebar-spam-nav")).toBe("9");
    expect(kbdOf("sidebar-account-all")).toBe("⌃`");
    expect(countOf("sidebar-account-all")).toBeNull();
    expect(kbdOf("sidebar-account-acc-personal")).toBe("⌃1");
    expect(countOf("sidebar-account-acc-personal")).toBeNull();
    expect(kbdOf("sidebar-account-acc-work")).toBe("⌃2");
    expect(kbdOf("sidebar-account-acc-studio")).toBe("⌃3");

    // Release Control -> hints vanish, counts return
    await releaseKey("Control", { ctrlKey: false });
    expect(sidebarScroll.querySelectorAll("kbd")).toHaveLength(0);
    expect(countOf("sidebar-inbox-nav")?.textContent).toBe("4");
    expect(countOf("sidebar-cat-primary")?.textContent).toBe("2");
    expect(countOf("sidebar-account-all")?.textContent).toBe("4");
    expect(countOf("sidebar-archived-nav")).toBeNull();
    expect(countOf("sidebar-starred-nav")).toBeNull();
    expect(countOf("sidebar-spam-nav")).toBeNull();

    // Hold Control then window blur -> hints vanish and counts return
    await pressKey("Control", { ctrlKey: true });
    expect(kbdOf("sidebar-archived-nav")).toBe("G A");
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(sidebarScroll.querySelectorAll("kbd")).toHaveLength(0);
    expect(countOf("sidebar-inbox-nav")?.textContent).toBe("4");

    // Hold Control then visibilitychange (hidden) -> hints vanish
    await pressKey("Control", { ctrlKey: true });
    expect(kbdOf("sidebar-starred-nav")).toBe("G S");
    Object.defineProperty(document, "hidden", { value: true, configurable: true });
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(sidebarScroll.querySelectorAll("kbd")).toHaveLength(0);
    Object.defineProperty(document, "hidden", { value: false, configurable: true });
  });

  it("shows Forums as 6 below Needs Reply (5) in hold-Ctrl overlay and opens Needs Reply on 5 across macOS and Windows (#183)", async () => {
    const threads = [
      makeThread({
        id: "t-p1",
        account_id: "acc-personal",
        category_id: "primary",
        needs_reply: true,
        subject: "Direct question from Alex",
      }),
      makeThread({
        id: "t-f1",
        account_id: "acc-personal",
        category_id: "forums",
        subject: "Weekly list digest",
        label_ids: ["INBOX", "UNREAD", "CATEGORY_FORUMS"],
      }),
    ];

    for (const platform of ["macos", "windows"] as const) {
      setPlatformOverrideForTest(platform);
      try {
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

        await pressKey("Control", { ctrlKey: true });
        const rows = Array.from(
          container.querySelectorAll<HTMLButtonElement>(".nav-category-item"),
        );
        expect(
          rows.map((row) => [
            row.getAttribute("data-testid"),
            row.querySelector("kbd")?.textContent ?? null,
          ]),
        ).toEqual([
          ["sidebar-cat-primary", "1"],
          ["sidebar-cat-social", "2"],
          ["sidebar-cat-promotions", "3"],
          ["sidebar-cat-updates", "4"],
          ["sidebar-cat-needs-reply", "5"],
          ["sidebar-cat-forums", "6"],
        ]);
        await releaseKey("Control", { ctrlKey: false });

        // Pressing 5 opens Needs Reply; pressing 6 opens Forums
        await pressKey("5");
        expect(container.querySelector(".list-title")?.textContent).toBe("Needs Reply");
        await pressKey("6");
        expect(container.querySelector(".list-title")?.textContent).toBe("Forums");
      } finally {
        setPlatformOverrideForTest(null);
      }
    }
  });

  it("keeps mailbox icons visible and clickable in collapsed rail mode (AC 13)", async () => {
    const threads = makeFixtureThreads();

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

    // Collapse sidebar to rail mode
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Collapse sidebar"]')!.click();
    });
    expect(container.querySelector(".app-shell")?.getAttribute("data-sidebar")).toBe("rail");

    // All mailbox icon buttons stay mounted and functional
    for (const [testId, expectedTitle] of [
      ["sidebar-sent-nav", "Sent"],
      ["sidebar-archived-nav", "Archived"],
      ["sidebar-starred-nav", "Starred"],
      ["sidebar-spam-nav", "Spam"],
      ["sidebar-inbox-nav", "Inbox"],
    ] as const) {
      const btn = container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!;
      expect(btn).not.toBeNull();
      expect(btn.querySelector("svg.hearth-icon")).not.toBeNull();
      await act(async () => {
        btn.click();
      });
      expect(container.querySelector(".list-title")?.textContent).toBe(expectedTitle);
    }
  });

  it("renders Inbox, five categories, then Drafts, Sent, Archived, Starred, Spam for All Accounts and each account with Sent below Inbox categories directly above Archived and matching keyboard navigation (#162, #160)", async () => {
    const threads = makeFixtureThreads();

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

    const expectedTestIds = [
      "sidebar-inbox-nav",
      "sidebar-cat-primary",
      "sidebar-cat-social",
      "sidebar-cat-promotions",
      "sidebar-cat-updates",
      "sidebar-cat-needs-reply",
      "sidebar-drafts-nav",
      "sidebar-sent-nav",
      "sidebar-archived-nav",
      "sidebar-starred-nav",
      "sidebar-snoozed-nav",
      "sidebar-spam-nav",
    ];
    const expectedLabels = [
      "Inbox",
      "Primary",
      "Social",
      "Promotions",
      "Updates",
      "Needs Reply",
      "Drafts",
      "Sent",
      "Archived",
      "Starred",
      "Snoozed",
      "Spam",
    ];

    const assertSidebarOrderAndHierarchy = () => {
      const nav = container.querySelector<HTMLElement>(
        '#inbox-sidebar nav[aria-label="Inbox categories"]',
      )!;
      const buttons = Array.from(nav.querySelectorAll<HTMLButtonElement>("button.nav-item"));
      expect(buttons.map((btn) => btn.getAttribute("data-testid"))).toEqual(expectedTestIds);
      expect(
        buttons.map((btn) => btn.querySelector(".truncate")?.textContent?.trim()),
      ).toEqual(expectedLabels);

      const inboxBtn = nav.querySelector<HTMLButtonElement>('[data-testid="sidebar-inbox-nav"]')!;
      const catList = nav.querySelector<HTMLElement>("#inbox-category-list")!;
      const mailboxList = nav.querySelector<HTMLElement>(".nav-mailbox-list")!;
      const draftsBtn = nav.querySelector<HTMLButtonElement>('[data-testid="sidebar-drafts-nav"]')!;
      const sentBtn = nav.querySelector<HTMLButtonElement>('[data-testid="sidebar-sent-nav"]')!;
      const archivedBtn = nav.querySelector<HTMLButtonElement>(
        '[data-testid="sidebar-archived-nav"]',
      )!;

      // Categories sit directly under Inbox and stay indented via .nav-category-item
      expect(inboxBtn.nextElementSibling).toBe(catList);
      const catButtons = Array.from(
        catList.querySelectorAll<HTMLButtonElement>("button.nav-category-item"),
      );
      expect(catButtons.map((b) => b.getAttribute("data-testid"))).toEqual([
        "sidebar-cat-primary",
        "sidebar-cat-social",
        "sidebar-cat-promotions",
        "sidebar-cat-updates",
        "sidebar-cat-needs-reply",
      ]);
      for (const catBtn of catButtons) {
        expect(catBtn.classList.contains("nav-category-item")).toBe(true);
      }

      // Drafts then Sent sit in .nav-mailbox-list directly above Archived, at the same level
      expect(catList.nextElementSibling).toBe(mailboxList);
      expect(draftsBtn.parentElement).toBe(mailboxList);
      expect(sentBtn.parentElement).toBe(mailboxList);
      expect(archivedBtn.parentElement).toBe(mailboxList);
      expect(mailboxList.firstElementChild).toBe(draftsBtn);
      expect(draftsBtn.nextElementSibling).toBe(sentBtn);
      expect(sentBtn.nextElementSibling).toBe(archivedBtn);
      expect(draftsBtn.classList.contains("nav-mailbox-item")).toBe(true);
      expect(sentBtn.classList.contains("nav-mailbox-item")).toBe(true);
      expect(sentBtn.classList.contains("nav-category-item")).toBe(false);
    };

    // Verify under All Accounts
    assertSidebarOrderAndHierarchy();

    // Verify under each individual account
    for (const account of ACCOUNTS) {
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(`[data-testid="sidebar-account-${account.id}"]`)!
          .click();
      });
      assertSidebarOrderAndHierarchy();
    }

    // Return to All Accounts and verify keyboard/arrow navigation matches the new order
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="sidebar-account-all"]')!.click();
    });

    const activeNavTestId = () =>
      container
        .querySelector('#inbox-sidebar nav[aria-label="Inbox categories"] [aria-current="page"]')
        ?.getAttribute("data-testid");

    expect(activeNavTestId()).toBe("sidebar-inbox-nav");
    for (const nextId of [
      "sidebar-cat-primary",
      "sidebar-cat-social",
      "sidebar-cat-promotions",
      "sidebar-cat-updates",
      "sidebar-cat-needs-reply",
      "sidebar-inbox-nav",
    ]) {
      await pressKey("ArrowRight");
      expect(activeNavTestId()).toBe(nextId);
    }

    // From Sent, ArrowLeft enters Needs Reply (directly above Sent) and ArrowRight returns to Inbox
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="sidebar-sent-nav"]')!.click();
    });
    expect(activeNavTestId()).toBe("sidebar-sent-nav");
    await pressKey("ArrowLeft");
    expect(activeNavTestId()).toBe("sidebar-cat-needs-reply");

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="sidebar-sent-nav"]')!.click();
    });
    await pressKey("ArrowRight");
    expect(activeNavTestId()).toBe("sidebar-inbox-nav");
  });

  it("places the Mail/Calendar switcher directly above the Settings footer with no up-next badge", async () => {
    const onSwitchToCalendar = vi.fn();
    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={makeFixtureThreads()}
          accounts={ACCOUNTS}
          onSwitchToCalendar={onSwitchToCalendar}
        />,
      );
    });

    const sidebar = container.querySelector<HTMLElement>("#inbox-sidebar")!;
    const switcher = sidebar.querySelector<HTMLElement>(".sidebar-mode-switch-wrap")!;
    const footer = sidebar.querySelector<HTMLElement>(".sidebar-footer")!;
    expect(switcher).toBeTruthy();
    expect(switcher.nextElementSibling).toBe(footer);
    expect(switcher.querySelector(".cal-mode-upnext-chip")).toBeNull();
    expect(switcher.querySelector('[data-testid="mode-switch-calendar"]')?.textContent?.trim()).toBe(
      "Calendar",
    );
  });

  it("expands Updates sub-labels in the left sidebar and switches directly to a sub-label on click", async () => {
    const threads = makeFixtureThreads();
    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          initialCategoryId="primary"
        />,
      );
    });

    // Collapsed by default while outside Updates
    const toggleBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-cat-updates-toggle"]',
    )!;
    expect(toggleBtn).not.toBeNull();
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector('[data-testid="sidebar-updates-sublabels"]')).toBeNull();

    // Expanding via the chevron reveals Receipts, Shipping, Security, Notifications without leaving Primary
    await act(async () => {
      toggleBtn.click();
    });
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
    expect(
      container.querySelector('[data-testid="sidebar-cat-primary"]')?.getAttribute("aria-current"),
    ).toBe("page");
    expect(container.querySelector('[data-testid="sidebar-updates-sub-receipts"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sidebar-updates-sub-shipping"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sidebar-updates-sub-security"]')).not.toBeNull();
    expect(
      container.querySelector('[data-testid="sidebar-updates-sub-notifications"]'),
    ).not.toBeNull();

    // Clicking a sub-label jumps straight to Updates filtered by that sub-label
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="sidebar-updates-sub-receipts"]')!
        .click();
    });
    expect(
      container
        .querySelector('[data-testid="sidebar-updates-sub-receipts"]')
        ?.getAttribute("aria-current"),
    ).toBe("page");
    expect(
      container.querySelector('[data-testid="sidebar-cat-updates"]')?.getAttribute("aria-current"),
    ).toBeNull();

    // Clicking Updates switches back to All Updates
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="sidebar-cat-updates"]')!.click();
    });
    expect(
      container.querySelector('[data-testid="sidebar-cat-updates"]')?.getAttribute("aria-current"),
    ).toBe("page");

    // Clicking chevron collapses the sub-label list
    await act(async () => {
      toggleBtn.click();
    });
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector('[data-testid="sidebar-updates-sublabels"]')).toBeNull();
  });
});
