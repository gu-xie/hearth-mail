// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Thread } from "../../../contracts";
import { DEFAULT_SPLIT_CATEGORIES } from "../inboxState";
import { buildNotificationListRows } from "../notificationBundles";
import { SplitInboxView } from "../SplitInboxView";
import { VirtualizedThreadList } from "../VirtualizedThreadList";
import { COMPACT_ROW_HEIGHT, DEFAULT_ROW_HEIGHT } from "../virtualization";

function thread(
  id: string,
  minute = 0,
  overrides: Partial<Thread> = {},
): Thread {
  const hour = 10 + Math.floor(minute / 60);
  const min = minute % 60;
  const iso = `2026-12-14T${String(hour).padStart(2, "0")}:${String(min).padStart(2, "0")}:00Z`;
  return {
    id,
    account_id: "acct-1",
    provider_thread_id: id,
    subject: `Subject ${id}`,
    snippet: `Preview for ${id}`,
    participants: [{ name: "Example Sender", email: "sender@example.com" }],
    category_id: "primary",
    is_unread: true,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: iso,
    message_count: 1,
    label_ids: [],
    ai_confidence: null,
    ai_provider_id: null,
    created_at: iso,
    updated_at: iso,
    ...overrides,
  };
}

function stubReducedMotion(reduced: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(prefers-reduced-motion: reduce)" ? reduced : false,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
}

function findPillButtons(): HTMLButtonElement[] {
  return Array.from(
    document.querySelectorAll<HTMLButtonElement>(".mail-arrival-controls button"),
  );
}

function renderedRowIds(): string[] {
  return Array.from(
    document.querySelectorAll<HTMLElement>(".thread-row"),
  ).map((el) => el.dataset.threadId ?? el.dataset.bundleId ?? "");
}

function getRowPixelOffset(
  list: HTMLElement,
  rowIndex: number,
  rowHeight = DEFAULT_ROW_HEIGHT,
): number {
  return rowIndex * rowHeight - list.scrollTop;
}

let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  stubReducedMotion(false);
  document.body.innerHTML = '<button id="focus-host">Reader</button><div id="app"></div>';
  root = createRoot(document.getElementById("app")!);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("VirtualizedThreadList live new-mail streaming (#145)", () => {
  it("streams new mail at the top (scrollTop 0) even with a thread selected, with no pill and no Back button", () => {
    const original = Array.from({ length: 20 }, (_, i) => thread(`old-${i}`));
    const render = (threads: Thread[], arrivals = new Set<string>()) =>
      act(() =>
        root.render(
          <VirtualizedThreadList
            threads={threads}
            arrivals={arrivals}
            categories={[]}
            accounts={[]}
            selectedThreadId="old-0"
            activeCategoryName="Inbox"
            onSelectThread={vi.fn()}
            onArchiveThread={vi.fn()}
            onToggleStarThread={vi.fn()}
          />,
        ),
      );

    render(original);
    const list = document.querySelector<HTMLElement>('[role="listbox"]')!;
    expect(list.scrollTop).toBe(0);
    expect(renderedRowIds()[0]).toBe("old-0");

    const focusHost = document.getElementById("focus-host")!;
    focusHost.focus();
    expect(document.activeElement).toBe(focusHost);

    render([thread("new-1", 1), ...original], new Set(["new-1"]));

    expect(list.scrollTop).toBe(0);
    expect(renderedRowIds().slice(0, 3)).toEqual(["new-1", "old-0", "old-1"]);
    expect(findPillButtons()).toHaveLength(0);
    expect(document.body.textContent).not.toContain("Back to where I was");
    expect(document.querySelector('[role="status"]')?.textContent).toBe("");
    // Selection and focus stay unchanged (no auto-select of new-1)
    expect(
      document.querySelector('[aria-selected="true"]')?.getAttribute("data-thread-id"),
    ).toBe("old-0");
    expect(document.activeElement).toBe(focusHost);
  });

  it.each([
    { label: "half a row", scroll: DEFAULT_ROW_HEIGHT / 2, dense: false },
    { label: "exactly one row", scroll: DEFAULT_ROW_HEIGHT, dense: false },
    { label: "dense one row", scroll: COMPACT_ROW_HEIGHT, dense: true },
  ])(
    "streams new mail at the top and returns scrollTop to 0 when within one row ($label)",
    ({ scroll, dense }) => {
      const original = Array.from({ length: 20 }, (_, i) => thread(`old-${i}`));
      const render = (threads: Thread[], arrivals = new Set<string>()) =>
        act(() =>
          root.render(
            <VirtualizedThreadList
              threads={threads}
              arrivals={arrivals}
              categories={[]}
              accounts={[]}
              selectedThreadId="old-2"
              activeCategoryName="Inbox"
              dense={dense}
              onSelectThread={vi.fn()}
              onArchiveThread={vi.fn()}
              onToggleStarThread={vi.fn()}
            />,
          ),
        );

      render(original);
      const list = document.querySelector<HTMLElement>('[role="listbox"]')!;
      act(() => {
        list.scrollTop = scroll;
        list.dispatchEvent(new Event("scroll", { bubbles: true }));
      });
      expect(list.scrollTop).toBe(scroll);

      render([thread("new-1", 1), ...original], new Set(["new-1"]));

      expect(list.scrollTop).toBe(0);
      expect(renderedRowIds()[0]).toBe("new-1");
      expect(renderedRowIds()[1]).toBe("old-0");
      expect(findPillButtons()).toHaveLength(0);
      expect(document.body.textContent).not.toContain("Back to where I was");
      expect(
        document.querySelector('[aria-selected="true"]')?.getAttribute("data-thread-id"),
      ).toBe("old-2");
    },
  );

  it("anchors scroll without jumping when scrolled more than one row down, shows 'N new' pill, and clears on click or manual scroll to top", () => {
    const original = Array.from({ length: 30 }, (_, i) => thread(`old-${i}`));
    const render = (threads: Thread[], arrivals = new Set<string>()) =>
      act(() =>
        root.render(
          <VirtualizedThreadList
            threads={threads}
            arrivals={arrivals}
            categories={[]}
            accounts={[]}
            selectedThreadId="old-5"
            activeCategoryName="Inbox"
            onSelectThread={vi.fn()}
            onArchiveThread={vi.fn()}
            onToggleStarThread={vi.fn()}
          />,
        ),
      );

    render(original);
    const list = document.querySelector<HTMLElement>('[role="listbox"]')!;
    // Scroll down with a partial-row offset to verify sub-row pixel accuracy
    const initialScroll = 5 * DEFAULT_ROW_HEIGHT + 20; // 400 px
    act(() => {
      list.scrollTop = initialScroll;
      list.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    const offsetBefore = getRowPixelOffset(list, 5); // -20 px

    const focusHost = document.getElementById("focus-host")!;
    focusHost.focus();

    const updated = [thread("new-1", 1), thread("new-2", 2), ...original];
    render(updated, new Set(["new-1", "new-2"]));

    // old-5 is now at index 7; its pixel offset must remain identical within 1 px
    const offsetAfter = getRowPixelOffset(list, 7);
    expect(Math.abs(offsetAfter - offsetBefore)).toBeLessThanOrEqual(1);
    expect(list.scrollTop).toBe(initialScroll + 2 * DEFAULT_ROW_HEIGHT);

    // Exactly one pill "2 new", no "Back to where I was", live region announced
    const pills = findPillButtons();
    expect(pills).toHaveLength(1);
    expect(pills[0].textContent).toBe("2 new");
    expect(document.querySelector('[role="status"]')?.textContent).toBe("2 new mails above");
    expect(document.body.textContent).not.toContain("Back to where I was");
    expect(document.activeElement).toBe(focusHost);
    expect(
      document.querySelector('[aria-selected="true"]')?.getAttribute("data-thread-id"),
    ).toBe("old-5");

    // Clicking the pill scrolls to top and clears it, with no Back button appearing
    act(() => pills[0].click());
    expect(list.scrollTop).toBe(0);
    expect(findPillButtons()).toHaveLength(0);
    expect(document.body.textContent).not.toContain("Back to where I was");

    // Scroll back down, receive another arrival, then scroll to top by hand to clear
    act(() => {
      list.scrollTop = 380;
      list.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    render([thread("new-3", 3), ...updated], new Set(["new-3"]));
    expect(findPillButtons().map((b) => b.textContent)).toEqual(["1 new"]);
    expect(document.querySelector('[role="status"]')?.textContent).toBe("1 new mail above");

    // Partial scroll still > 1 px keeps pill
    act(() => {
      list.scrollTop = 200;
      list.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    expect(findPillButtons().map((b) => b.textContent)).toEqual(["1 new"]);

    // Manual scroll to top clears pill
    act(() => {
      list.scrollTop = 0;
      list.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    expect(findPillButtons()).toHaveLength(0);
  });

  it("anchors on an unmoved visible row when the first visible / selected thread itself receives a reply and jumps to top", () => {
    const original = Array.from({ length: 30 }, (_, i) => thread(`old-${i}`));
    const render = (threads: Thread[], arrivals = new Set<string>()) =>
      act(() =>
        root.render(
          <VirtualizedThreadList
            threads={threads}
            arrivals={arrivals}
            categories={[]}
            accounts={[]}
            selectedThreadId="old-5"
            activeCategoryName="Inbox"
            onSelectThread={vi.fn()}
            onArchiveThread={vi.fn()}
            onToggleStarThread={vi.fn()}
          />,
        ),
      );

    render(original);
    const list = document.querySelector<HTMLElement>('[role="listbox"]')!;
    act(() => {
      list.scrollTop = 5 * DEFAULT_ROW_HEIGHT; // 380 px; old-5 is first visible, old-6 is second
      list.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    const old6OffsetBefore = getRowPixelOffset(list, 6);

    // old-5 gets a new reply and moves from index 5 to index 0
    const bumped = thread("old-5", 10, { message_count: 2 });
    const updated = [bumped, ...original.filter((t) => t.id !== "old-5")];
    render(updated, new Set(["old-5"]));

    // View must NOT jump to index 0; old-6 stays at its exact pixel offset
    const old6IndexAfter = updated.findIndex((t) => t.id === "old-6");
    expect(getRowPixelOffset(list, old6IndexAfter)).toBe(old6OffsetBefore);
    expect(list.scrollTop).toBe(5 * DEFAULT_ROW_HEIGHT);
    expect(findPillButtons().map((b) => b.textContent)).toEqual(["1 new"]);
  });

  it("holds inserts while pointer hovers a row at the top, and applies latest list once on pointer leave", () => {
    const original = Array.from({ length: 15 }, (_, i) => thread(`old-${i}`));
    const render = (threads: Thread[], arrivals = new Set<string>()) =>
      act(() =>
        root.render(
          <VirtualizedThreadList
            threads={threads}
            arrivals={arrivals}
            categories={[]}
            accounts={[]}
            selectedThreadId="old-0"
            activeCategoryName="Inbox"
            onSelectThread={vi.fn()}
            onArchiveThread={vi.fn()}
            onToggleStarThread={vi.fn()}
          />,
        ),
      );

    render(original);
    const list = document.querySelector<HTMLElement>('[role="listbox"]')!;
    const firstRow = document.querySelector<HTMLElement>('[data-thread-id="old-0"]')!;

    // Pointer hovers over row
    act(() => {
      firstRow.dispatchEvent(new Event("pointerenter"));
    });

    // Two arrivals while hovered, and old-1 archived elsewhere in the latest list
    render([thread("new-1", 1), ...original], new Set(["new-1"]));
    expect(renderedRowIds()[0]).toBe("old-0");
    expect(document.querySelector('[data-thread-id="new-1"]')).toBeNull();
    expect(findPillButtons()).toHaveLength(0);

    const latest = [
      thread("new-2", 2),
      thread("new-1", 1),
      ...original.filter((t) => t.id !== "old-1"),
    ];
    render(latest, new Set(["new-2"]));
    expect(renderedRowIds()[0]).toBe("old-0");
    expect(document.querySelector('[data-thread-id="new-2"]')).toBeNull();

    // Pointer leaves -> latest list applied once at top, no pill
    act(() => {
      list.dispatchEvent(new Event("pointerleave"));
    });
    expect(list.scrollTop).toBe(0);
    expect(renderedRowIds().slice(0, 4)).toEqual(["new-2", "new-1", "old-0", "old-2"]);
    expect(findPillButtons()).toHaveLength(0);
  });

  it("does not block non-arrival local edits (e.g. star/archive) while hovering a row", () => {
    const original = Array.from({ length: 10 }, (_, i) => thread(`old-${i}`));
    const render = (threads: Thread[], arrivals = new Set<string>()) =>
      act(() =>
        root.render(
          <VirtualizedThreadList
            threads={threads}
            arrivals={arrivals}
            categories={[]}
            accounts={[]}
            selectedThreadId="old-0"
            activeCategoryName="Inbox"
            onSelectThread={vi.fn()}
            onArchiveThread={vi.fn()}
            onToggleStarThread={vi.fn()}
          />,
        ),
      );

    const initialArrivals = new Set<string>();
    render(original, initialArrivals);
    const firstRow = document.querySelector<HTMLElement>('[data-thread-id="old-0"]')!;
    act(() => {
      firstRow.dispatchEvent(new Event("pointerenter"));
    });

    // Archiving old-0 while hovering applies immediately (no new arrivals)
    render(original.slice(1), initialArrivals);
    expect(renderedRowIds()[0]).toBe("old-1");
  });

  it("holds inserts while pointer button is down on the list and releases on pointerup or window blur", () => {
    const original = Array.from({ length: 15 }, (_, i) => thread(`old-${i}`));
    const render = (threads: Thread[], arrivals = new Set<string>()) =>
      act(() =>
        root.render(
          <VirtualizedThreadList
            threads={threads}
            arrivals={arrivals}
            categories={[]}
            accounts={[]}
            selectedThreadId="old-0"
            activeCategoryName="Inbox"
            onSelectThread={vi.fn()}
            onArchiveThread={vi.fn()}
            onToggleStarThread={vi.fn()}
          />,
        ),
      );

    render(original);
    const row = document.querySelector<HTMLElement>('[data-thread-id="old-0"]')!;
    act(() => {
      row.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });

    render([thread("new-1", 1), ...original], new Set(["new-1"]));
    expect(renderedRowIds()[0]).toBe("old-0");

    act(() => {
      window.dispatchEvent(new Event("pointerup"));
    });
    expect(renderedRowIds()[0]).toBe("new-1");
    expect(findPillButtons()).toHaveLength(0);

    // Also test release on window blur
    act(() => {
      document
        .querySelector<HTMLElement>('[data-thread-id="new-1"]')!
        .dispatchEvent(new Event("pointerenter"));
    });
    render([thread("new-2", 2), thread("new-1", 1), ...original], new Set(["new-2"]));
    expect(renderedRowIds()[0]).toBe("new-1");

    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(renderedRowIds()[0]).toBe("new-2");
    expect(findPillButtons()).toHaveLength(0);
  });

  it("holds inserts while context menu is open and applies them once when closed (at top and scrolled down)", () => {
    const original = Array.from({ length: 30 }, (_, i) => thread(`old-${i}`));
    const render = (threads: Thread[], arrivals = new Set<string>()) =>
      act(() =>
        root.render(
          <VirtualizedThreadList
            threads={threads}
            arrivals={arrivals}
            categories={[]}
            accounts={[]}
            selectedThreadId="old-0"
            activeCategoryName="Inbox"
            onSelectThread={vi.fn()}
            onArchiveThread={vi.fn()}
            onToggleStarThread={vi.fn()}
          />,
        ),
      );

    // 1) At the top
    render(original);
    const list = document.querySelector<HTMLElement>('[role="listbox"]')!;
    const row0 = document.querySelector<HTMLElement>('[data-thread-id="old-0"]')!;
    act(() => {
      row0.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 40, clientY: 40 }));
    });
    expect(document.querySelector('[role="menu"]')).not.toBeNull();

    const afterTopArrival = [thread("new-1", 1), ...original];
    render(afterTopArrival, new Set(["new-1"]));
    // List held, menu still open
    expect(renderedRowIds()[0]).toBe("old-0");
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    expect(findPillButtons()).toHaveLength(0);

    // Close menu with Escape -> held arrival streams in at top with no pill
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(list.scrollTop).toBe(0);
    expect(renderedRowIds()[0]).toBe("new-1");
    expect(findPillButtons()).toHaveLength(0);

    // 2) Scrolled down
    act(() => {
      list.scrollTop = 5 * DEFAULT_ROW_HEIGHT; // 380 px
      list.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    const rowOld4 = document.querySelector<HTMLElement>('[data-thread-id="old-4"]')!;
    act(() => {
      rowOld4.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, clientX: 40, clientY: 120 }),
      );
    });
    expect(document.querySelector('[role="menu"]')).not.toBeNull();

    const afterScrolledArrival = [thread("new-2", 2), thread("new-3", 3), ...afterTopArrival];
    render(afterScrolledArrival, new Set(["new-2", "new-3"]));
    // Still held while menu is open
    expect(list.scrollTop).toBe(5 * DEFAULT_ROW_HEIGHT);
    expect(findPillButtons()).toHaveLength(0);
    expect(document.querySelector('[role="menu"]')).not.toBeNull();

    // Close menu -> anchors scroll (0 px jump) and shows "2 new" pill
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(list.scrollTop).toBe(7 * DEFAULT_ROW_HEIGHT);
    expect(findPillButtons().map((b) => b.textContent)).toEqual(["2 new"]);
  });

  it("handles a 50-thread burst cleanly at the top (max 3 animated, no pill) and scrolled down ('50 new' pill)", () => {
    const original = Array.from({ length: 25 }, (_, i) => thread(`old-${i}`));
    const burst = Array.from({ length: 50 }, (_, i) => thread(`burst-${i}`, 60 - i));
    const burstIds = new Set(burst.map((t) => t.id));
    const render = (threads: Thread[], arrivals = new Set<string>()) =>
      act(() =>
        root.render(
          <VirtualizedThreadList
            threads={threads}
            arrivals={arrivals}
            categories={[]}
            accounts={[]}
            selectedThreadId="old-0"
            activeCategoryName="Inbox"
            onSelectThread={vi.fn()}
            onArchiveThread={vi.fn()}
            onToggleStarThread={vi.fn()}
          />,
        ),
      );

    // At top
    render(original);
    const list = document.querySelector<HTMLElement>('[role="listbox"]')!;
    render([...burst, ...original], burstIds);
    expect(list.scrollTop).toBe(0);
    expect(renderedRowIds()[0]).toBe("burst-0");
    expect(findPillButtons()).toHaveLength(0);
    expect(document.querySelectorAll(".thread-row.mail-arrival").length).toBeLessThanOrEqual(3);
    expect(document.querySelectorAll(".thread-row.mail-arrival").length).toBe(3);

    // Scrolled down
    const base = Array.from({ length: 25 }, (_, i) => thread(`base-${i}`));
    const burst2 = Array.from({ length: 50 }, (_, i) => thread(`burst2-${i}`, 120 - i));
    const render2 = (threads: Thread[], arrivals = new Set<string>()) =>
      act(() =>
        root.render(
          <VirtualizedThreadList
            threads={threads}
            arrivals={arrivals}
            categories={[]}
            accounts={[]}
            selectedThreadId="base-5"
            activeCategoryName="Primary"
            listViewKey="all:inbox:primary:all"
            onSelectThread={vi.fn()}
            onArchiveThread={vi.fn()}
            onToggleStarThread={vi.fn()}
          />,
        ),
      );
    render2(base);
    act(() => {
      list.scrollTop = 5 * DEFAULT_ROW_HEIGHT; // 380 px
      list.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    render2([...burst2, ...base], new Set(burst2.map((t) => t.id)));
    expect(list.scrollTop).toBe(55 * DEFAULT_ROW_HEIGHT);
    expect(findPillButtons().map((b) => b.textContent)).toEqual(["50 new"]);
  });

  it("handles Updates > Notifications bundled rows accurately at top and when scrolled down", () => {
    const prefs = [
      {
        sender_key: "alerts.example.com",
        display_name: "Example Alerts",
        enabled: true,
        updated_at: 0,
      },
      {
        sender_key: "status.example.com",
        display_name: "Status Alerts",
        enabled: true,
        updated_at: 0,
      },
    ];
    const baseThreads: Thread[] = [
      thread("bundle-a-1", 10, {
        participants: [{ name: "Example Alerts", email: "bot@alerts.example.com" }],
      }),
      thread("bundle-a-2", 9, {
        participants: [{ name: "Example Alerts", email: "bot@alerts.example.com" }],
      }),
      ...Array.from({ length: 15 }, (_, i) =>
        thread(`plain-${i}`, 8, {
          participants: [{ name: `User ${i}`, email: `user${i}@example.com` }],
        }),
      ),
    ];

    const renderBundles = (threads: Thread[], arrivals = new Set<string>()) => {
      const items = buildNotificationListRows(threads, {
        bundlingActive: true,
        prefs,
        expandedBundleIds: new Set(),
      });
      act(() =>
        root.render(
          <VirtualizedThreadList
            threads={threads}
            items={items}
            arrivals={arrivals}
            categories={[]}
            accounts={[]}
            selectedThreadId="plain-4"
            activeCategoryName="Notifications"
            listViewKey="all:inbox:updates:notifications"
            onSelectThread={vi.fn()}
            onArchiveThread={vi.fn()}
            onToggleStarThread={vi.fn()}
          />,
        ),
      );
      return items;
    };

    // 1) At top: new alert joins existing collapsed bundle at row 0
    const items0 = renderBundles(baseThreads);
    expect(items0[0].kind).toBe("bundle");
    const list = document.querySelector<HTMLElement>('[role="listbox"]')!;

    const withJoinedAlert = [
      thread("bundle-a-3", 12, {
        participants: [{ name: "Example Alerts", email: "bot@alerts.example.com" }],
      }),
      ...baseThreads,
    ];
    renderBundles(withJoinedAlert, new Set(["bundle-a-3"]));
    expect(list.scrollTop).toBe(0);
    expect(findPillButtons()).toHaveLength(0);
    expect(document.querySelector(".bundle-row.mail-arrival")).not.toBeNull();

    // 2) Scrolled down: 2 new alerts form a 1-row collapsed bundle above
    act(() => {
      list.scrollTop = 5 * DEFAULT_ROW_HEIGHT; // row 5 is plain-4
      list.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    const withNewBundle = [
      thread("bundle-b-1", 20, {
        participants: [{ name: "Status Alerts", email: "notify@status.example.com" }],
      }),
      thread("bundle-b-2", 19, {
        participants: [{ name: "Status Alerts", email: "notify@status.example.com" }],
      }),
      ...withJoinedAlert,
    ];
    const itemsAfterNewBundle = renderBundles(
      withNewBundle,
      new Set(["bundle-b-1", "bundle-b-2"]),
    );
    expect(itemsAfterNewBundle[0].kind).toBe("bundle");
    // Only 1 row was inserted above (not 2!), so scrollTop shifts by 1 * rowHeight
    expect(list.scrollTop).toBe(6 * DEFAULT_ROW_HEIGHT);
    // Pill counts 2 threads, not 1 row
    expect(findPillButtons().map((b) => b.textContent)).toEqual(["2 new"]);

    // 3) Scrolled down: 2 more alerts join that existing collapsed bundle (0 new rows!)
    const withMoreInBundle = [
      thread("bundle-b-3", 25, {
        participants: [{ name: "Status Alerts", email: "notify@status.example.com" }],
      }),
      thread("bundle-b-4", 24, {
        participants: [{ name: "Status Alerts", email: "notify@status.example.com" }],
      }),
      ...withNewBundle,
    ];
    renderBundles(withMoreInBundle, new Set(["bundle-b-3", "bundle-b-4"]));
    // Row count didn't change so scrollTop stays at 6 * rowHeight (0 px jump)
    expect(list.scrollTop).toBe(6 * DEFAULT_ROW_HEIGHT);
    // Total pending above is now 4 threads
    expect(findPillButtons().map((b) => b.textContent)).toEqual(["4 new"]);
  });

  it.each([
    { name: "Inbox", viewKey: "all:inbox:all:all", accountId: "acct-1" },
    { name: "Primary", viewKey: "all:inbox:primary:all", accountId: "acct-1" },
    { name: "Updates", viewKey: "all:inbox:updates:all", accountId: "acct-1" },
    { name: "Updates › Receipts", viewKey: "all:inbox:updates:receipts", accountId: "acct-1" },
    { name: "Spam", viewKey: "all:spam:all:all", accountId: "acct-1" },
    { name: "Single Account", viewKey: "acct-2:inbox:all:all", accountId: "acct-2" },
    { name: "All Accounts", viewKey: "all:inbox:all:all", accountId: "acct-2" },
  ])("streams at top and anchors when scrolled down in $name view", ({ name, viewKey, accountId }) => {
    const original = Array.from({ length: 20 }, (_, i) =>
      thread(`v-${i}`, 0, { account_id: accountId }),
    );
    const render = (threads: Thread[], arrivals = new Set<string>()) =>
      act(() =>
        root.render(
          <VirtualizedThreadList
            threads={threads}
            arrivals={arrivals}
            categories={[]}
            accounts={[]}
            selectedThreadId="v-3"
            activeCategoryName={name}
            listViewKey={viewKey}
            onSelectThread={vi.fn()}
            onArchiveThread={vi.fn()}
            onToggleStarThread={vi.fn()}
          />,
        ),
      );

    render(original);
    const list = document.querySelector<HTMLElement>('[role="listbox"]')!;

    // At top -> inserts with no pill
    const after1 = [thread("v-new-1", 1, { account_id: accountId }), ...original];
    render(after1, new Set(["v-new-1"]));
    expect(list.scrollTop).toBe(0);
    expect(renderedRowIds()[0]).toBe("v-new-1");
    expect(findPillButtons()).toHaveLength(0);

    // Scrolled down -> anchors with "1 new" pill
    act(() => {
      list.scrollTop = 4 * DEFAULT_ROW_HEIGHT;
      list.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    const after2 = [thread("v-new-2", 2, { account_id: accountId }), ...after1];
    render(after2, new Set(["v-new-2"]));
    expect(list.scrollTop).toBe(5 * DEFAULT_ROW_HEIGHT);
    expect(findPillButtons().map((b) => b.textContent)).toEqual(["1 new"]);
  });

  it("skips arrival slide/glow animation under prefers-reduced-motion: reduce", () => {
    stubReducedMotion(true);
    const original = Array.from({ length: 10 }, (_, i) => thread(`old-${i}`));
    const render = (threads: Thread[], arrivals = new Set<string>()) =>
      act(() =>
        root.render(
          <VirtualizedThreadList
            threads={threads}
            arrivals={arrivals}
            categories={[]}
            accounts={[]}
            selectedThreadId="old-0"
            activeCategoryName="Inbox"
            onSelectThread={vi.fn()}
            onArchiveThread={vi.fn()}
            onToggleStarThread={vi.fn()}
          />,
        ),
      );

    render(original);
    render([thread("new-1", 1), ...original], new Set(["new-1"]));

    expect(renderedRowIds()[0]).toBe("new-1");
    expect(document.querySelector(".thread-row.mail-arrival")).toBeNull();
  });

  it("keeps J/K keyboard navigation on the intended thread and streams arrival at top with no pill", () => {
    vi.useFakeTimers();
    const api = { enqueueOp: vi.fn(), undoOp: vi.fn() };
    const t0 = thread("nav-0", 1, { category_id: "primary", subject: "First" });
    const t1 = thread("nav-1", 0, { category_id: "primary", subject: "Second" });
    const renderInbox = (threads: Thread[]) =>
      act(() =>
        root.render(
          <SplitInboxView
            threads={threads}
            categories={DEFAULT_SPLIT_CATEGORIES}
            initialCategoryId="primary"
            api={api}
          />,
        ),
      );

    renderInbox([t0, t1]);
    // Move selection down to nav-1 with J
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
    });
    expect(
      document.querySelector('[data-thread-id="nav-1"]')?.getAttribute("aria-selected"),
    ).toBe("true");

    // New mail arrives during navigation window
    const arrived = thread("nav-new", 5, { category_id: "primary", subject: "Brand New" });
    renderInbox([arrived, t0, t1]);
    expect(document.querySelector('[data-thread-id="nav-new"]')).toBeNull();

    // After navigation settles, arrival streams in at the top with no pill and selection stays on nav-1
    act(() => {
      vi.advanceTimersByTime(150);
    });
    const list = document.querySelector<HTMLElement>('[role="listbox"]')!;
    expect(list.scrollTop).toBe(0);
    expect(renderedRowIds().slice(0, 3)).toEqual(["nav-new", "nav-0", "nav-1"]);
    expect(findPillButtons()).toHaveLength(0);
    expect(
      document.querySelector('[data-thread-id="nav-1"]')?.getAttribute("aria-selected"),
    ).toBe("true");
  });
});
