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

    // Split inbox tabs 1-5 + 0 All
    expect(html).toContain("Important");
    expect(html).toContain("Needs Reply");
    expect(html).toContain("Newsletters");
    expect(html).toContain("Receipts");
    expect(html).toContain("Notifications");

    // Single Settings button in sidebar footer
    expect(html).toContain("Settings");
    expect(html).toContain("⌘,");

    // CRITICAL USER DIRECTION: AI & Privacy / What Left My Mac must NOT be in the main inbox sidebar
    expect(html).not.toContain("AI &amp; Privacy");
    expect(html).not.toContain("What Left My Mac");

    // Virtualization: 10,500 threads must NOT render 10,500 DOM rows
    const renderedRows = (html.match(/data-thread-id="/g) ?? []).length;
    expect(renderedRows).toBeGreaterThan(0);
    expect(renderedRows).toBeLessThan(30);
    expect(html).toContain("10500 threads");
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
    expect(emptyHtml).toContain("Inbox Zero in Important");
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
});
