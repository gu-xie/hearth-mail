// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { mailArrivals } from "../mailArrivals";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, Thread } from "../../../contracts";
import {
  CommandPalette,
  DEFAULT_SPLIT_CATEGORIES,
  InboxWorkspace,
  SplitInboxView,
  UndoToast,
  buildCommandPaletteItems,
} from "../index";

const { mockStartDragging } = vi.hoisted(() => ({
  mockStartDragging: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    startDragging: mockStartDragging,
    listen: vi.fn().mockResolvedValue(() => {}),
  }),
}));

if (typeof window !== "undefined") {
  Object.defineProperty(window, "innerWidth", {
    value: 1440,
    writable: true,
    configurable: true,
  });
}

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
    id: "acc-outlook",
    provider: "outlook",
    email: "m.lin@oakridge.example",
    display_name: "Outlook",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T09:00:00Z",
  },
];

function makeThreads(count: number): Thread[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `t-${i}`,
    account_id: i % 2 === 0 ? "acc-personal" : "acc-outlook",
    provider_thread_id: `pt-${i}`,
    subject: `Thread Subject #${i}`,
    snippet: `Synthetic snippet for thread ${i}`,
    participants: [{ name: `Sender ${i}`, email: `sender${i}@example.com` }],
    category_id: "needs-reply",
    is_unread: i < 5,
    is_starred: i === 0,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-14T10:42:00Z",
    message_count: i === 0 ? 3 : 1,
    label_ids: [],
    ai_confidence: 0.94,
    ai_provider_id: "strix",
    created_at: "2026-12-14T10:00:00Z",
    updated_at: "2026-12-14T10:42:00Z",
  }));
}

describe("Inbox UI SSR smoke & spec checks", () => {
  it("renders 3-pane Direction A workspace with virtualized 10,000+ threads and clean sidebar", () => {
    const threads = makeThreads(10_500);
    const html = renderToStaticMarkup(
      <InboxWorkspace
        categories={DEFAULT_SPLIT_CATEGORIES}
        threads={threads}
        accounts={ACCOUNTS}
        initialCategoryId="needs-reply"
      />,
    );

    // Dark theme default + Hearth emblem + native macOS titlebar drag regions (no fake HTML traffic lights)
    expect(html).not.toContain("category-navigation");
    expect(html).not.toContain("split-tabs");
    expect(html).not.toContain("More ▾");
    expect(html).not.toContain('aria-label="Toggle inbox categories"');
    expect(html).not.toContain("nav-disclosure-btn");
    expect(html).not.toContain("nav-account-folders");
    expect(html).not.toContain("All Mail");
    expect(html).toContain('data-testid="sidebar-archived-nav"');
    expect(html).toContain('data-testid="sidebar-starred-nav"');
    expect(html).toContain('data-testid="sidebar-spam-nav"');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('class="thread-selection-marker" aria-hidden="true"');
    expect(html).toContain('data-theme="dark"');
    expect(html).not.toContain("traffic-lights");
    expect(html).toContain("data-tauri-drag-region");
    expect(html).toContain("Hearth Mail");
    expect(html).toContain("hearth-emblem");
    expect(html).toContain("All Accounts");
    expect(html).toContain("Personal Gmail");
    expect(html).toContain("Outlook");
    expect(html).toContain("⌃0");
    expect(html).toContain("⌃1");
    expect(html).toContain("⌃2");

    // Sidebar Inbox tabs: Primary, Social, Promotions, Updates (Forums hidden when empty), Needs Reply, Spam (Important, Newsletters, Receipts/Shipping/Security/Notifications NEVER top-level)
    expect(html).not.toContain("Important");
    expect(html).not.toContain("Newsletters");
    expect(html).not.toContain('title="Other');
    expect(html).toContain("Primary");
    expect(html).toContain("Social");
    expect(html).toContain("Promotions");
    expect(html).toContain("Updates");
    expect(html).not.toContain('data-testid="sidebar-cat-forums"');
    expect(html).toContain("Needs Reply");
    expect(html).not.toContain('data-testid="sidebar-cat-receipts"');
    expect(html).not.toContain('data-testid="sidebar-cat-shipping"');
    expect(html).not.toContain('data-testid="sidebar-cat-security"');
    expect(html).not.toContain('data-testid="sidebar-cat-notifications"');
    expect(html).toContain("Spam");

    // No AI confidence score pills on thread rows
    expect(html).not.toContain("ai-conf-pill");
    expect(html).not.toContain("94%");

    // Active category shown cleanly in list topbar
    expect(html).toContain('class="list-title" title="Needs Reply">Needs Reply<');

    // Single Settings button + subtle theme & keyboard shortcuts controls in sidebar footer (no static shortcuts legend, no data-palette)
    expect(html).toContain("Settings");
    expect(html).toContain("⌘,");
    expect(html).toContain('aria-label="Keyboard shortcuts"');
    expect(html).toContain('aria-label="Toggle theme"');
    expect(html).not.toContain("shortcuts-legend");
    expect(html).not.toContain("data-palette=");
    expect(html).not.toContain("sync-feedback");

    // CRITICAL USER DIRECTION: AI & Privacy / What Left My Mac must NOT be in the main inbox sidebar
    expect(html).not.toContain("AI &amp; Privacy");
    expect(html).not.toContain("What Left My Mac");

    // Virtualization: 10,500 threads must NOT render 10,500 DOM rows
    const renderedRows = (html.match(/data-thread-id="/g) ?? []).length;
    expect(renderedRows).toBeGreaterThan(0);
    expect(renderedRows).toBeLessThan(30);
    expect(html).toContain('aria-label="10500 loaded threads"');
    expect(html).toContain(">10500<");

    // Compact topbar icon buttons and command palette trigger (no raw Unicode or verbose labels)
    expect(html).not.toContain("☰");
    expect(html).not.toContain("◧");
    expect(html).toContain('aria-label="Collapse sidebar"');
    expect(html).toContain('aria-label="Search mail"');
    expect(html).toContain('aria-label="Hide thread list"');
    expect(html).toContain('aria-label="Sync now"');
    expect(html).toContain('aria-label="Open Command Palette (⌘K)"');
    expect(html).not.toContain("<span>Command</span>");
  });

  it("renders light theme, empty state, CommandPalette, and UndoToast cleanly", () => {
    const emptyHtml = renderToStaticMarkup(
      <SplitInboxView
        categories={DEFAULT_SPLIT_CATEGORIES}
        threads={[]}
        accounts={ACCOUNTS}
        initialTheme="light"
      />,
    );
    expect(emptyHtml).toContain('data-theme="light"');
    expect(emptyHtml).toContain("Inbox Zero");
    expect(emptyHtml).toContain("No thread selected");

    const items = buildCommandPaletteItems({
      selectedThread: null,
      categories: DEFAULT_SPLIT_CATEGORIES,
      accounts: ACCOUNTS,
      canUndo: false,
      onArchive: vi.fn(),
      onReply: vi.fn(),
      onCompose: vi.fn(),
      onToggleStar: vi.fn(),
      onToggleUnread: vi.fn(),
      onUndo: vi.fn(),
      onSwitchCategory: vi.fn(),
      onSwitchAccount: vi.fn(),
      onOpenSettings: vi.fn(),
      onToggleTheme: vi.fn(),
    });
    const paletteHtml = renderToStaticMarkup(
      <CommandPalette open={true} items={items} onClose={vi.fn()} />,
    );
    expect(paletteHtml).toContain('role="dialog"');
    expect(paletteHtml).toContain("Open Settings (AI, Privacy &amp; Network Log)");

    const toastHtml = renderToStaticMarkup(
      <UndoToast
        toast={{ localId: "1", message: 'Archived "Test"', canUndo: true }}
        onUndo={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );
    expect(toastHtml).toContain("Undo");
    expect(toastHtml).toContain("Archived");
  });

  it("uses singular/plural accessible labels on compact topbar thread count badges and icon controls", () => {
    const oneHtml = renderToStaticMarkup(
      <SplitInboxView
        categories={DEFAULT_SPLIT_CATEGORIES}
        threads={makeThreads(1)}
        accounts={ACCOUNTS}
        initialCategoryId="needs-reply"
      />,
    );
    expect(oneHtml).toContain('aria-label="1 loaded thread"');
    expect(oneHtml).toContain(">1<");

    const moreHtml = renderToStaticMarkup(
      <SplitInboxView
        categories={DEFAULT_SPLIT_CATEGORIES}
        threads={makeThreads(2)}
        accounts={ACCOUNTS}
        initialCategoryId="needs-reply"
        hasOlderThreads
      />,
    );
    expect(moreHtml).toContain('aria-label="2 loaded threads · more available"');
    expect(moreHtml).toContain(">2+<");
  });

  it("omits Other from sidebar even when unclassified threads exist while keeping them visible in Inbox", () => {
    const unclassified = { ...makeThreads(1)[0], id: "u-1", category_id: null };
    const allInboxHtml = renderToStaticMarkup(
      <SplitInboxView
        categories={DEFAULT_SPLIT_CATEGORIES}
        threads={[unclassified]}
        accounts={ACCOUNTS}
        initialCategoryId="all"
      />,
    );
    expect(allInboxHtml).not.toContain('title="Other');
    expect(allInboxHtml).toContain('data-thread-id="u-1"');
    expect(allInboxHtml).toContain('class="list-title" title="Inbox">Inbox<');

    const accountHtml = renderToStaticMarkup(
      <SplitInboxView
        categories={DEFAULT_SPLIT_CATEGORIES}
        threads={[unclassified]}
        accounts={ACCOUNTS}
        initialAccountId="acc-personal"
        initialCategoryId="all"
      />,
    );
    expect(accountHtml).toContain('class="list-title" title="Personal Gmail">Personal Gmail<');
  });

  it("hides idle unclassified nag strip and renders active classifying, error, notice, and folder titles in SSR", () => {
    const unclassified = { ...makeThreads(1)[0], id: "u-1", category_id: null };
    const archived = { ...makeThreads(1)[0], id: "arch-1", is_archived: true };

    const idleHtml = renderToStaticMarkup(
      <SplitInboxView
        categories={DEFAULT_SPLIT_CATEGORIES}
        threads={[unclassified]}
        accounts={ACCOUNTS}
        initialCategoryId="all"
        activeClassifierId="strix"
        activeClassifierKind="jev_compatible"
        onClassifyBacklog={vi.fn()}
      />,
    );
    expect(idleHtml).not.toContain("classify-feedback");
    expect(idleHtml).not.toContain("1 unclassified");
    expect(idleHtml).not.toContain("Classify with strix");

    const noticeHtml = renderToStaticMarkup(
      <SplitInboxView
        categories={DEFAULT_SPLIT_CATEGORIES}
        threads={[unclassified]}
        accounts={ACCOUNTS}
        initialCategoryId="all"
        activeClassifierId="strix"
        activeClassifierKind="jev_compatible"
        classifyNotice="Classified 3 threads"
        onDismissClassifyNotice={vi.fn()}
      />,
    );
    expect(noticeHtml).toContain("Classified 3 threads");
    expect(noticeHtml).toContain("Dismiss");

    const classifyingHtml = renderToStaticMarkup(
      <SplitInboxView
        categories={DEFAULT_SPLIT_CATEGORIES}
        threads={[unclassified]}
        accounts={ACCOUNTS}
        initialCategoryId="all"
        activeClassifierId="strix"
        activeClassifierKind="jev_compatible"
        isClassifying
      />,
    );
    expect(classifyingHtml).toContain("Classifying mail with strix");

    const errorHtml = renderToStaticMarkup(
      <SplitInboxView
        categories={DEFAULT_SPLIT_CATEGORIES}
        threads={[unclassified]}
        accounts={ACCOUNTS}
        initialCategoryId="all"
        activeClassifierId="strix"
        activeClassifierKind="jev_compatible"
        classifyError="Classifier timed out"
        onClassifyBacklog={vi.fn()}
        onOpenAiSettings={vi.fn()}
      />,
    );
    expect(errorHtml).toContain("Classifier timed out");
    expect(errorHtml).toContain("AI Settings");
    expect(errorHtml).toContain("Retry");

    const archivedHtml = renderToStaticMarkup(
      <SplitInboxView
        categories={DEFAULT_SPLIT_CATEGORIES}
        threads={[archived]}
        accounts={ACCOUNTS}
        initialFolder="archived"
        initialCategoryId="all"
      />,
    );
    expect(archivedHtml).toContain('class="list-title" title="Archived">Archived<');
  });
});

describe("Inbox interactive folder switching, search toggle, and window dragging", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    Object.defineProperty(window, "innerWidth", { value: 1440, writable: true, configurable: true });
    mockStartDragging.mockReset();
    mockStartDragging.mockResolvedValue(undefined);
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

  it("switches account scope and opens top-level Archived to run Move to Inbox (unarchive)", async () => {
    const enqueueOp = vi.fn().mockResolvedValue({ id: "op-1" });
    const undoOp = vi.fn().mockResolvedValue({ id: "op-1-undo" });
    const archivedThread: Thread = {
      ...makeThreads(1)[0],
      id: "arch-1",
      subject: "Archived Invoice",
      is_archived: true,
    };
    const inboxThread: Thread = {
      ...makeThreads(1)[0],
      id: "inb-1",
      subject: "Inbox Note",
      is_archived: false,
    };

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={[inboxThread, archivedThread]}
          accounts={ACCOUNTS}
          initialCategoryId="all"
          api={{ enqueueOp, undoOp }}
        />,
      );
    });

    // No disclosure chevrons or per-account folder lists
    expect(container.querySelector(".nav-disclosure-btn")).toBeNull();
    expect(container.querySelector(".nav-account-folder-item")).toBeNull();

    const personalBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-account-acc-personal"]',
    )!;
    expect(personalBtn).not.toBeNull();
    await act(async () => {
      personalBtn.click();
    });

    const archivedBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-archived-nav"]',
    )!;
    expect(archivedBtn).not.toBeNull();
    await act(async () => {
      archivedBtn.click();
    });

    expect(container.querySelector(".list-title")?.textContent).toBe("Archived");
    const row = container.querySelector<HTMLElement>('[data-thread-id="arch-1"]');
    expect(row).not.toBeNull();

    // Multi-select archived thread -> bulk bar shows "Move to Inbox"
    await act(async () => {
      row!.dispatchEvent(
        new MouseEvent("click", { bubbles: true, metaKey: true }),
      );
    });

    const moveToInboxBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>(".bulk-triage-btn"),
    ).find((b) => b.textContent?.includes("Move to Inbox"));
    expect(moveToInboxBtn).not.toBeUndefined();

    await act(async () => {
      moveToInboxBtn!.click();
    });

    expect(enqueueOp).toHaveBeenCalledWith(
      expect.objectContaining({ thread_id: "arch-1", kind: "unarchive" }),
    );
  });

  it("toggles MailSearch via the topbar search button while keeping the thread list rendered", async () => {
    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={makeThreads(2)}
          accounts={ACCOUNTS}
          initialCategoryId="needs-reply"
        />,
      );
    });

    const searchBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Search mail"]',
    )!;
    expect(searchBtn.getAttribute("aria-pressed")).toBe("false");

    await act(async () => {
      searchBtn.click();
    });
    expect(searchBtn.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector(".mail-search")).not.toBeNull();
    // Underlying thread list stays mounted and visible (not hidden/display:none)
    const threadList = container.querySelector<HTMLElement>(
      '[data-testid="virtualized-thread-list"]',
    );
    expect(threadList).not.toBeNull();
    expect(threadList!.closest("[hidden]")).toBeNull();

    await act(async () => {
      searchBtn.click();
    });
    expect(searchBtn.getAttribute("aria-pressed")).toBe("false");
    expect(container.querySelector(".mail-search-backdrop.is-open")).toBeNull();
    const exitingSearch = container.querySelector<HTMLElement>(".mail-search-backdrop.is-exiting");
    if (exitingSearch) {
      expect(exitingSearch.hasAttribute("inert")).toBe(true);
      await act(async () => {
        exitingSearch.dispatchEvent(new Event("animationend", { bubbles: true }));
      });
    }
    expect(container.querySelector(".mail-search")).toBeNull();
  });

  it("starts Tauri window dragging on primary single-click of .titlebar and .list-topbar outside buttons and traffic lights", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={makeThreads(1)}
          accounts={ACCOUNTS}
          initialCategoryId="needs-reply"
        />,
      );
    });

    const titlebar = container.querySelector<HTMLElement>(".titlebar")!;
    const listTopbar = container.querySelector<HTMLElement>(".list-topbar")!;
    const searchBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Search mail"]',
    )!;

    // Inside traffic-light exclusion zone (<76, <48) -> should NOT drag
    await act(async () => {
      titlebar.dispatchEvent(
        new MouseEvent("mousedown", {
          bubbles: true,
          button: 0,
          detail: 1,
          clientX: 20,
          clientY: 20,
        }),
      );
    });
    expect(mockStartDragging).not.toHaveBeenCalled();

    // Outside exclusion zone on .list-topbar -> should drag
    await act(async () => {
      listTopbar.dispatchEvent(
        new MouseEvent("mousedown", {
          bubbles: true,
          button: 0,
          detail: 1,
          clientX: 300,
          clientY: 20,
        }),
      );
    });
    expect(mockStartDragging).toHaveBeenCalledTimes(1);

    // Click on button inside .list-topbar -> should NOT drag
    await act(async () => {
      searchBtn.dispatchEvent(
        new MouseEvent("mousedown", {
          bubbles: true,
          button: 0,
          detail: 1,
          clientX: 350,
          clientY: 20,
        }),
      );
    });
    expect(mockStartDragging).toHaveBeenCalledTimes(1);
  });
});

describe("Incoming mail feedback", () => {
  it("skips startup, repeated syncs, classification and marking unread", () => {
    const threads = makeThreads(3);
    expect(mailArrivals(null, threads).size).toBe(0);
    expect(mailArrivals(threads, [...threads]).size).toBe(0);
    expect(mailArrivals(
      threads.map((thread) => ({ ...thread, is_unread: false, category_id: null })),
      threads,
    ).size).toBe(0);
  });

  it("detects a new thread and a reply without replaying on refresh", () => {
    const [original, incoming] = makeThreads(2);
    const reply = { ...original, last_message_at: "2026-12-14T10:45:00Z" };
    const next = [reply, incoming];
    expect(mailArrivals([original], next)).toEqual(new Set([reply.id, incoming.id]));
    expect(mailArrivals(next, next).size).toBe(0);
    expect(mailArrivals([], [incoming])).toEqual(new Set([incoming.id]));
  });

  it("ignores older backfill, read, archived and trashed rows", () => {
    const [old, read, backfill, archived, trashed] = makeThreads(5);
    expect(mailArrivals([old], [
      { ...read, is_unread: false },
      { ...backfill, last_message_at: "2026-12-12T10:00:00Z" },
      { ...archived, is_archived: true },
      { ...trashed, is_trashed: true },
    ]).size).toBe(0);
  });

  it("uses per-account timestamps and handles replies in the same second", () => {
    const [a, b, , incoming] = makeThreads(4);
    const older = { ...b, last_message_at: "2026-12-14T09:00:00Z" };
    const next = { ...incoming, last_message_at: "2026-12-14T09:30:00Z" };
    expect(mailArrivals([a, older], [{ ...a, message_count: 4 }, next]))
      .toEqual(new Set([a.id, next.id]));
  });
});
