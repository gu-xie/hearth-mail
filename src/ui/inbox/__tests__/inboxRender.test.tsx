import { mailArrivals } from "../mailArrivals";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Account, Thread } from "../../../contracts";
import {
  CommandPalette,
  DEFAULT_SPLIT_CATEGORIES,
  InboxWorkspace,
  SplitInboxView,
  UndoToast,
  buildCommandPaletteItems,
} from "../index";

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
    category_id: "important",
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
        initialCategoryId="important"
      />,
    );

    // Dark theme default + Hearth emblem + native macOS titlebar drag regions (no fake HTML traffic lights)
    expect(html).not.toContain("category-navigation");
    expect(html).not.toContain("split-tabs");
    expect(html).not.toContain("More ▾");
    expect(html).toContain('aria-label="Toggle inbox categories"');
    expect(html).toContain('aria-expanded="true"');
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

    // Sidebar Inbox categories 1-5 + 0 Inbox (Other omitted when no unclassified threads exist)
    expect(html).toContain("Important");
    expect(html).toContain("Needs Reply");
    expect(html).toContain("Newsletters");
    expect(html).toContain("Receipts");
    expect(html).toContain("Notifications");
    expect(html).not.toContain('title="Other');

    // No AI confidence score pills on thread rows
    expect(html).not.toContain("ai-conf-pill");
    expect(html).not.toContain("94%");

    // Active category shown cleanly in list topbar
    expect(html).toContain('class="list-title" title="Important">Important<');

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
        initialCategoryId="important"
      />,
    );
    expect(oneHtml).toContain('aria-label="1 loaded thread"');
    expect(oneHtml).toContain(">1<");

    const moreHtml = renderToStaticMarkup(
      <SplitInboxView
        categories={DEFAULT_SPLIT_CATEGORIES}
        threads={makeThreads(2)}
        accounts={ACCOUNTS}
        initialCategoryId="important"
        hasOlderThreads
      />,
    );
    expect(moreHtml).toContain('aria-label="2 loaded threads · more available"');
    expect(moreHtml).toContain(">2+<");
  });

  it("shows Other in sidebar when unclassified threads exist and updates topbar title for Inbox/account/Other", () => {
    const unclassified = { ...makeThreads(1)[0], id: "u-1", category_id: null };
    const allInboxHtml = renderToStaticMarkup(
      <SplitInboxView
        categories={DEFAULT_SPLIT_CATEGORIES}
        threads={[unclassified]}
        accounts={ACCOUNTS}
        initialCategoryId="all"
      />,
    );
    expect(allInboxHtml).toContain("Other");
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

    const otherHtml = renderToStaticMarkup(
      <SplitInboxView
        categories={DEFAULT_SPLIT_CATEGORIES}
        threads={[unclassified]}
        accounts={ACCOUNTS}
        initialCategoryId="__other__"
      />,
    );
    expect(otherHtml).toContain('class="list-title" title="Other">Other<');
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
