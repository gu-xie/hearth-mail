// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, ListThreadsRequest, Space, Thread } from "../../../contracts";
import {
  ALL_SPACE_ID,
  DEFAULT_SPLIT_CATEGORIES,
  SplitInboxView,
  buildCommandPaletteItems,
  computeSpaceUnreadCounts,
  getNextSpaceId,
  resolveInboxShortcut,
} from "../index";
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
    email: "alex.personal@example.com",
    display_name: "Personal",
    space_id: "space-personal",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T09:00:00Z",
  },
  {
    id: "acc-work-1",
    provider: "gmail",
    email: "alex.work@example.com",
    display_name: "Work Primary",
    space_id: "space-work",
    created_at: "2026-12-14T09:01:00Z",
    updated_at: "2026-12-14T09:01:00Z",
  },
  {
    id: "acc-work-2",
    provider: "imap",
    email: "alex.ops@example.com",
    display_name: "Work Ops",
    space_id: "space-work",
    created_at: "2026-12-14T09:02:00Z",
    updated_at: "2026-12-14T09:02:00Z",
  },
];

const SPACES: Space[] = [
  {
    id: "space-personal",
    name: "Personal",
    color_preset: "emerald",
    sort_order: 0,
    created_at: "2026-12-15T10:00:00Z",
    account_ids: ["acc-personal"],
  },
  {
    id: "space-work",
    name: "Work",
    color_preset: "cobalt",
    sort_order: 1,
    created_at: "2026-12-15T10:01:00Z",
    account_ids: ["acc-work-1", "acc-work-2"],
  },
];

function makeThread(overrides: Partial<Thread> & { id: string }): Thread {
  return {
    account_id: "acc-personal",
    provider_thread_id: `pt-${overrides.id}`,
    subject: `Subject ${overrides.id}`,
    snippet: `Snippet ${overrides.id}`,
    participants: [{ name: "Sender", email: "sender@example.com" }],
    category_id: "cat-primary",
    sub_category_id: null,
    is_unread: true,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-15T10:00:00Z",
    message_count: 1,
    label_ids: ["INBOX", "UNREAD"],
    created_at: "2026-12-15T10:00:00Z",
    updated_at: "2026-12-15T10:00:00Z",
    ...overrides,
  };
}

const THREADS: Thread[] = [
  makeThread({
    id: "thr-p-1",
    account_id: "acc-personal",
    subject: "Personal dinner plan",
    category_id: "cat-primary",
    is_unread: true,
    last_message_at: "2026-12-15T12:00:00Z",
  }),
  makeThread({
    id: "thr-p-spam",
    account_id: "acc-personal",
    subject: "Personal spam junk",
    category_id: "cat-spam",
    label_ids: ["SPAM"],
    is_unread: true,
    last_message_at: "2026-12-15T11:50:00Z",
  }),
  makeThread({
    id: "thr-w1-1",
    account_id: "acc-work-1",
    subject: "Work Q4 architecture",
    category_id: "cat-primary",
    is_unread: true,
    last_message_at: "2026-12-15T11:40:00Z",
  }),
  makeThread({
    id: "thr-w2-1",
    account_id: "acc-work-2",
    subject: "Work Ops incident",
    category_id: "cat-updates",
    sub_category_id: "cat-security",
    is_unread: true,
    last_message_at: "2026-12-15T11:30:00Z",
  }),
  makeThread({
    id: "thr-w2-spam",
    account_id: "acc-work-2",
    subject: "Work cold outreach spam",
    category_id: "cat-spam",
    label_ids: ["SPAM"],
    is_unread: false,
    last_message_at: "2026-12-15T11:20:00Z",
  }),
];

describe("Spaces — account groupings (Issue #33)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;
    setPlatformOverrideForTest("macos");
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    setPlatformOverrideForTest(null);
    vi.useRealTimers();
  });

  it("AC 1 & AC 6: leaves sidebar and Ctrl+Tab unchanged when no Spaces exist", async () => {
    const plainAccounts = ACCOUNTS.map((a) => ({ ...a, space_id: null }));
    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={THREADS}
          accounts={plainAccounts}
          spaces={[]}
        />,
      );
    });

    expect(container.querySelector('[data-testid="sidebar-space-all"]')).toBeNull();
    expect(container.querySelector('[data-testid="space-topbar-indicator"]')).toBeNull();
    expect(container.querySelector(".app-shell")?.classList.contains("has-active-space")).toBe(false);

    // Ctrl+Tab does nothing when no Spaces exist
    expect(
      resolveInboxShortcut(
        { key: "Tab", code: "Tab", ctrlKey: true },
        {
          paletteOpen: false,
          categories: DEFAULT_SPLIT_CATEGORIES,
          accounts: plainAccounts,
          hasSpaces: false,
        },
      ),
    ).toBeNull();

    // Command palette omits Switch Space items when no Spaces exist
    const items = buildCommandPaletteItems({
      selectedThread: THREADS[0],
      categories: DEFAULT_SPLIT_CATEGORIES,
      accounts: plainAccounts,
      spaces: [],
      canUndo: false,
      onArchive: () => {},
      onReply: () => {},
      onCompose: () => {},
      onToggleStar: () => {},
      onToggleUnread: () => {},
      onUndo: () => {},
      onSwitchCategory: () => {},
      onSwitchAccount: () => {},
      onSwitchSpace: () => {},
      onOpenSettings: () => {},
      onToggleTheme: () => {},
    });
    expect(items.some((i) => i.label.includes("Switch Space"))).toBe(false);
  });

  it("AC 6 & AC 14: Ctrl+Tab cycles All -> Spaces -> All, toggles with 1 Space, and announces via aria-live", async () => {
    // Pure cycle logic: 1 Space toggles cleanly; 2 Spaces cycle All -> S1 -> S2 -> All
    expect(getNextSpaceId(ALL_SPACE_ID, [SPACES[0]])).toBe("space-personal");
    expect(getNextSpaceId("space-personal", [SPACES[0]])).toBe(ALL_SPACE_ID);
    expect(getNextSpaceId(ALL_SPACE_ID, SPACES)).toBe("space-personal");
    expect(getNextSpaceId("space-personal", SPACES)).toBe("space-work");
    expect(getNextSpaceId("space-work", SPACES)).toBe(ALL_SPACE_ID);
    expect(getNextSpaceId(ALL_SPACE_ID, [])).toBe(ALL_SPACE_ID);

    const onActiveSpaceChange = vi.fn();
    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={THREADS}
          accounts={ACCOUNTS}
          spaces={SPACES}
          onActiveSpaceChange={onActiveSpaceChange}
        />,
      );
    });

    const live = () =>
      container.querySelector('[data-testid="space-live-announcement"]')?.textContent ?? "";

    // Press Ctrl+Tab -> Personal
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Tab", code: "Tab", ctrlKey: true, bubbles: true }),
      );
    });
    expect(onActiveSpaceChange).toHaveBeenLastCalledWith("space-personal");
    expect(live()).toContain("Personal");
    expect(container.querySelector('[data-testid="space-topbar-indicator"]')?.textContent).toContain("Personal");
    expect(container.querySelector(".app-shell")?.classList.contains("has-active-space")).toBe(true);
    expect(container.querySelector(".app-shell")?.classList.contains("space-preset-emerald")).toBe(true);

    // Press Ctrl+Tab -> Work
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Tab", code: "Tab", ctrlKey: true, bubbles: true }),
      );
    });
    expect(onActiveSpaceChange).toHaveBeenLastCalledWith("space-work");
    expect(live()).toContain("Work");
    expect(container.querySelector('[data-testid="space-topbar-indicator"]')?.textContent).toContain("Work");

    // Press Ctrl+Tab -> All
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Tab", code: "Tab", ctrlKey: true, bubbles: true }),
      );
    });
    expect(onActiveSpaceChange).toHaveBeenLastCalledWith(ALL_SPACE_ID);
    expect(live()).toContain("All");
    expect(container.querySelector('[data-testid="space-topbar-indicator"]')).toBeNull();

    // Command palette lists Switch Space for All and each Space
    const switched: string[] = [];
    const paletteItems = buildCommandPaletteItems({
      selectedThread: THREADS[0],
      categories: DEFAULT_SPLIT_CATEGORIES,
      accounts: ACCOUNTS,
      spaces: SPACES,
      canUndo: false,
      onArchive: () => {},
      onReply: () => {},
      onCompose: () => {},
      onToggleStar: () => {},
      onToggleUnread: () => {},
      onUndo: () => {},
      onSwitchCategory: () => {},
      onSwitchAccount: () => {},
      onSwitchSpace: (id) => switched.push(id),
      onCycleSpace: () => {},
      onOpenSettings: () => {},
      onToggleTheme: () => {},
    });
    const labels = paletteItems.map((i) => i.label);
    expect(labels).toContain("Switch Space: All");
    expect(labels).toContain("Switch Space: Personal");
    expect(labels).toContain("Switch Space: Work");
    paletteItems.find((i) => i.label === "Switch Space: Work")?.run();
    expect(switched).toEqual(["space-work"]);
  });

  it("AC 7, AC 8, AC 10: scopes sidebar accounts, list, category counts, Spam, Ctrl+0, and Compose default to active Space", async () => {
    const onCompose = vi.fn();
    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={THREADS}
          accounts={ACCOUNTS}
          spaces={SPACES}
          onCompose={onCompose}
        />,
      );
    });

    // From All, Compose passes null (keeps accounts[0] default)
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "c", bubbles: true }));
    });
    expect(onCompose).toHaveBeenLastCalledWith(null);

    // Click Work space in sidebar
    const workBtn = container.querySelector<HTMLButtonElement>('[data-testid="sidebar-space-space-work"]');
    expect(workBtn).not.toBeNull();
    await act(async () => {
      workBtn!.click();
    });

    // Accounts section shows ONLY Work accounts (acc-work-1, acc-work-2), NOT acc-personal
    expect(container.querySelector('[data-testid="sidebar-account-acc-personal"]')).toBeNull();
    expect(container.querySelector('[data-testid="sidebar-account-acc-work-1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sidebar-account-acc-work-2"]')).not.toBeNull();
    // Shortcut hints keep global digits (⌃2, ⌃3)
    expect(
      container.querySelector('[data-testid="sidebar-account-acc-work-1"]')?.getAttribute("title"),
    ).toContain("⌃2");
    expect(
      container.querySelector('[data-testid="sidebar-account-acc-work-2"]')?.getAttribute("title"),
    ).toContain("⌃3");

    // Category counts reflect only Work space (Inbox 2, Primary 1, Updates 1)
    expect(
      container.querySelector('[data-testid="sidebar-inbox-nav"] .count-pill')?.textContent,
    ).toBe("2");
    expect(
      container.querySelector('[data-testid="sidebar-cat-primary"] .count-pill')?.textContent,
    ).toBe("1");
    expect(
      container.querySelector('[data-testid="sidebar-cat-updates"] .count-pill')?.textContent,
    ).toBe("1");

    // Click Inbox (0) to view all categories in Work Space
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="sidebar-inbox-nav"]')!.click();
    });

    // List shows only Work threads (thr-w1-1 & thr-w2-1), excluding Personal
    expect(container.textContent).toContain("Work Q4 architecture");
    expect(container.textContent).toContain("Work Ops incident");
    expect(container.textContent).not.toContain("Personal dinner plan");

    // Compose from Work Space combined view starts From on Space's first account (acc-work-1) (AC 10)
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "c", bubbles: true }));
    });
    expect(onCompose).toHaveBeenLastCalledWith("acc-work-1");

    // Spam folder inside Work Space shows only Work spam (AC 8)
    const spamBtn = container.querySelector<HTMLButtonElement>('[data-testid="sidebar-spam-nav"]');
    await act(async () => {
      spamBtn!.click();
    });
    expect(container.textContent).toContain("Work cold outreach spam");
    expect(container.textContent).not.toContain("Personal spam junk");

    // Switch back to Inbox, select acc-work-2 via Ctrl+3, then Ctrl+0 returns to Work Space combined view (AC 7)
    const inboxBtn = container.querySelector<HTMLButtonElement>('[data-testid="sidebar-inbox-nav"]');
    await act(async () => {
      inboxBtn!.click();
    });
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "3", ctrlKey: true, bubbles: true }));
    });
    expect(container.textContent).toContain("Work Ops incident");
    expect(container.textContent).not.toContain("Work Q4 architecture");

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "`", code: "Backquote", ctrlKey: true, bubbles: true }));
    });
    expect(container.textContent).toContain("Work Q4 architecture");
    expect(container.textContent).toContain("Work Ops incident");
    expect(container.textContent).not.toContain("Personal dinner plan");

    // Pressing Ctrl+1 (acc-personal, outside Work Space) opens Personal account cleanly
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "1", ctrlKey: true, bubbles: true }));
    });
    expect(container.textContent).toContain("Personal dinner plan");
    expect(container.textContent).not.toContain("Work Q4 architecture");
  });

  it("AC 9 & AC 15: Space unread counts equal sum of accounts across read/archive/trash/account removal, and empty Space stays with 0", async () => {
    const initial = computeSpaceUnreadCounts(THREADS, ACCOUNTS, SPACES);
    expect(initial.totalUnread).toBe(3); // thr-p-1, thr-w1-1, thr-w2-1 (spam excluded)
    expect(initial.bySpace["space-personal"]).toBe(1);
    expect(initial.bySpace["space-work"]).toBe(2);

    // Mark thr-w1-1 read -> Work drops to 1, All drops to 2
    const afterRead = THREADS.map((t) =>
      t.id === "thr-w1-1" ? { ...t, is_unread: false } : t,
    );
    const countsAfterRead = computeSpaceUnreadCounts(afterRead, ACCOUNTS, SPACES);
    expect(countsAfterRead.bySpace["space-work"]).toBe(1);
    expect(countsAfterRead.totalUnread).toBe(2);

    // Archive thr-w2-1 -> Work drops to 0, All drops to 1
    const afterArchive = afterRead.map((t) =>
      t.id === "thr-w2-1" ? { ...t, is_archived: true } : t,
    );
    const countsAfterArchive = computeSpaceUnreadCounts(afterArchive, ACCOUNTS, SPACES);
    expect(countsAfterArchive.bySpace["space-work"]).toBe(0);
    expect(countsAfterArchive.totalUnread).toBe(1);

    // Trash thr-p-1 -> Personal drops to 0, All drops to 0
    const afterTrash = afterArchive.map((t) =>
      t.id === "thr-p-1" ? { ...t, is_trashed: true } : t,
    );
    const countsAfterTrash = computeSpaceUnreadCounts(afterTrash, ACCOUNTS, SPACES);
    expect(countsAfterTrash.bySpace["space-personal"]).toBe(0);
    expect(countsAfterTrash.totalUnread).toBe(0);

    // Removing the last account in Personal leaves Personal empty with count 0 (AC 15)
    const remainingAccounts = ACCOUNTS.filter((a) => a.id !== "acc-personal");
    const remainingThreads = THREADS.filter((t) => t.account_id !== "acc-personal");
    const spacesAfterRemoval: Space[] = [
      { ...SPACES[0], account_ids: [] },
      SPACES[1],
    ];
    const countsAfterRemoval = computeSpaceUnreadCounts(
      remainingThreads,
      remainingAccounts,
      spacesAfterRemoval,
    );
    expect(countsAfterRemoval.bySpace["space-personal"]).toBe(0);
    expect(countsAfterRemoval.bySpace["space-work"]).toBe(2);
    expect(countsAfterRemoval.totalUnread).toBe(2);

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={remainingThreads}
          accounts={remainingAccounts}
          spaces={spacesAfterRemoval}
          activeSpaceId="space-personal"
        />,
      );
    });
    expect(container.querySelector('[data-testid="sidebar-space-space-personal"]')).not.toBeNull();
    expect(
      container.querySelector('[data-testid="sidebar-space-count-space-personal"]')?.textContent,
    ).toBe("");
    expect(container.textContent).not.toContain("Work Q4 architecture");
  });

  it("AC 11: Search opened in a Space returns only that Space's mail until scope is cleared", async () => {
    vi.useFakeTimers();
    const searchCalls: ListThreadsRequest[] = [];
    const mockSearch = vi.fn(async (query: ListThreadsRequest) => {
      searchCalls.push(query);
      return THREADS.filter((t) => {
        if (t.is_trashed) return false;
        if (query.account_id && t.account_id !== query.account_id) return false;
        if (query.space_id) {
          const sp = SPACES.find((s) => s.id === query.space_id);
          if (!sp || !sp.account_ids.includes(t.account_id)) return false;
        }
        return true;
      });
    });

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={THREADS}
          accounts={ACCOUNTS}
          spaces={SPACES}
          activeSpaceId="space-work"
          searchThreads={mockSearch}
        />,
      );
    });

    // Open search with "/"
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true }));
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
      await Promise.resolve();
    });

    // Search was called scoped to space-work
    expect(searchCalls[searchCalls.length - 1]?.space_id).toBe("space-work");
    const searchDialog = container.querySelector('[role="dialog"][aria-label="Search mail"]')!;
    expect(searchDialog.textContent).toContain("Work Q4 architecture");
    expect(searchDialog.textContent).not.toContain("Personal dinner plan");

    // Clear scope by clicking "All" pill inside Search
    const allPill = searchDialog.querySelector<HTMLButtonElement>(
      '[data-testid="mail-search-scope-all"]',
    );
    expect(allPill).not.toBeNull();
    await act(async () => {
      allPill!.click();
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
      await Promise.resolve();
    });

    expect(searchCalls[searchCalls.length - 1]?.space_id).toBeNull();
    expect(searchDialog.textContent).toContain("Personal dinner plan");
    expect(searchDialog.textContent).toContain("Work Q4 architecture");
  });

  it("AC 4: deleting the active Space falls back to All", async () => {
    const onActiveSpaceChange = vi.fn();
    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={THREADS}
          accounts={ACCOUNTS}
          spaces={SPACES}
          activeSpaceId="space-work"
          onActiveSpaceChange={onActiveSpaceChange}
        />,
      );
    });
    expect(container.querySelector('[data-testid="space-topbar-indicator"]')?.textContent).toContain("Work");

    // Re-render with space-work deleted
    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={THREADS}
          accounts={ACCOUNTS.map((a) =>
            a.space_id === "space-work" ? { ...a, space_id: null } : a,
          )}
          spaces={[SPACES[0]]}
          activeSpaceId="space-work"
          onActiveSpaceChange={onActiveSpaceChange}
        />,
      );
    });

    expect(onActiveSpaceChange).toHaveBeenCalledWith(ALL_SPACE_ID);
    expect(container.querySelector('[data-testid="space-topbar-indicator"]')).toBeNull();
    expect(container.textContent).toContain("Personal dinner plan");
    expect(container.textContent).toContain("Work Q4 architecture");
  });
});
