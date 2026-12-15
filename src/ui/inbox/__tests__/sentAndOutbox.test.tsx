// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, OutboxItem, Thread } from "../../../contracts";
import {
  ALL_ACCOUNT_ID,
  ALL_CATEGORY_ID,
  DEFAULT_SPLIT_CATEGORIES,
  OutboxSection,
  QuitWithQueuedDialog,
  SplitInboxView,
  computeAccountFolderCounts,
  filterInboxThreads,
  formatSentRecipientsLabel,
  isSentOnlyThread,
  isSentThread,
} from "../index";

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
    provider: "imap",
    email: "alex.work@example.com",
    display_name: "Work",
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
    participants: [{ name: "Jordan Reed", email: "jordan@example.com" }],
    category_id: "primary",
    sub_category_id: null,
    is_unread: false,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-14T10:00:00Z",
    message_count: 1,
    label_ids: ["INBOX"],
    ai_confidence: 0.9,
    ai_provider_id: "rules",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T09:00:00Z",
    ...overrides,
  };
}

function makeOutboxItem(
  overrides: Partial<OutboxItem> & { id: string },
): OutboxItem {
  return {
    idempotency_key: `idem-${overrides.id}`,
    account_id: "acc-personal",
    draft_id: null,
    kind: "new",
    to: [{ name: "Taylor Brooks", email: "taylor@example.com" }],
    cc: [],
    bcc: [],
    subject: `Queued Subject ${overrides.id}`,
    thread_id: null,
    status: "queued",
    status_detail: null,
    send_at: "2026-12-15T12:00:07.000Z",
    attempts: 0,
    last_error: null,
    created_at: "2026-12-15T11:59:57.000Z",
    updated_at: "2026-12-15T11:59:57.000Z",
    ...overrides,
  };
}

describe("Sent & Archived folder filtering (Product Decision #2)", () => {
  const threads: Thread[] = [
    makeThread({
      id: "inbox-only",
      account_id: "acc-personal",
      is_archived: false,
      label_ids: ["INBOX", "CATEGORY_PERSONAL"],
      last_message_at: "2026-12-14T12:00:00Z",
    }),
    makeThread({
      id: "sent-only-older",
      account_id: "acc-personal",
      is_archived: true,
      label_ids: ["SENT"],
      participants: [
        { name: "Alex", email: "alex@example.com" },
        { name: "Taylor Brooks", email: "taylor@example.com" },
      ],
      last_message_at: "2026-12-14T11:00:00Z",
    }),
    makeThread({
      id: "sent-only-starred",
      account_id: "acc-work",
      is_archived: true,
      is_starred: true,
      label_ids: ["SENT", "STARRED"],
      participants: [
        { name: "Alex Work", email: "alex.work@example.com" },
        { name: "Sam Chen", email: "sam@example.com" },
      ],
      last_message_at: "2026-12-14T14:00:00Z",
    }),
    makeThread({
      id: "archived-received",
      account_id: "acc-personal",
      is_archived: true,
      label_ids: [],
      last_message_at: "2026-12-14T10:30:00Z",
    }),
    makeThread({
      id: "archived-received-and-sent",
      account_id: "acc-personal",
      is_archived: true,
      label_ids: ["SENT", "CATEGORY_PERSONAL"],
      last_message_at: "2026-12-14T13:00:00Z",
    }),
    makeThread({
      id: "inbox-and-sent",
      account_id: "acc-work",
      is_archived: false,
      label_ids: ["INBOX", "SENT"],
      last_message_at: "2026-12-14T15:00:00Z",
    }),
  ];

  it("places sent-only threads in Sent (newest first) and excludes them from Archived", () => {
    expect(isSentThread(threads[1])).toBe(true);
    expect(isSentOnlyThread(threads[1])).toBe(true);
    expect(isSentOnlyThread(threads[2])).toBe(true);
    expect(isSentOnlyThread(threads[3])).toBe(false);
    expect(isSentOnlyThread(threads[4])).toBe(false);
    expect(isSentOnlyThread(threads[5])).toBe(false);

    const sentIds = filterInboxThreads(threads, {
      accountId: ALL_ACCOUNT_ID,
      categoryId: ALL_CATEGORY_ID,
      folder: "sent",
    }).map((t) => t.id);
    expect(sentIds).toEqual([
      "inbox-and-sent",
      "sent-only-starred",
      "archived-received-and-sent",
      "sent-only-older",
    ]);

    const archivedIds = filterInboxThreads(threads, {
      accountId: ALL_ACCOUNT_ID,
      categoryId: ALL_CATEGORY_ID,
      folder: "archived",
    }).map((t) => t.id);
    expect(archivedIds).toEqual([
      "archived-received",
      "archived-received-and-sent",
    ]);
    expect(archivedIds).not.toContain("sent-only-older");
    expect(archivedIds).not.toContain("sent-only-starred");

    // Account scoping works in Sent and Archived
    const personalSentIds = filterInboxThreads(threads, {
      accountId: "acc-personal",
      categoryId: ALL_CATEGORY_ID,
      folder: "sent",
    }).map((t) => t.id);
    expect(personalSentIds).toEqual([
      "archived-received-and-sent",
      "sent-only-older",
    ]);

    expect(computeAccountFolderCounts(threads, ALL_ACCOUNT_ID)).toEqual({
      inbox: 2,
      sent: 4,
      archived: 2,
      starred: 1,
      all_mail: 6,
      spam: 0,
    });
  });

  it("formats Sent recipient labels excluding self account addresses", () => {
    expect(
      formatSentRecipientsLabel(
        {
          participants: [
            { name: "Alex", email: "alex@example.com" },
            { name: "Taylor Brooks", email: "taylor@example.com" },
          ],
        },
        ACCOUNTS,
      ),
    ).toBe("To Taylor Brooks");

    expect(
      formatSentRecipientsLabel(
        {
          participants: [
            { name: "Alex", email: "alex@example.com" },
            { name: "Taylor Brooks", email: "taylor@example.com" },
            { name: "Sam Chen", email: "sam@example.com" },
            { name: "Riley Kim", email: "riley@example.com" },
          ],
        },
        ACCOUNTS,
      ),
    ).toBe("To Taylor Brooks, Sam Chen +1");

    expect(
      formatSentRecipientsLabel(
        {
          participants: [{ name: "Alex", email: "alex@example.com" }],
        },
        ACCOUNTS,
      ),
    ).toBe("To me");
  });
});

describe("Sent sidebar placement, Outbox badge, and Sent list rendering", () => {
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

  it("places Sent below the Inbox categories (directly above Archived) and shows Outbox badge only when > 0", async () => {
    const threads: Thread[] = [
      makeThread({
        id: "t-inbox",
        account_id: "acc-personal",
        label_ids: ["INBOX"],
      }),
      makeThread({
        id: "t-sent-p",
        account_id: "acc-personal",
        is_archived: true,
        label_ids: ["SENT"],
        subject: "Launch checklist",
        participants: [
          { name: "Alex", email: "alex@example.com" },
          { name: "Morgan Lee", email: "morgan@example.com" },
        ],
        last_message_at: "2026-12-14T16:00:00Z",
      }),
      makeThread({
        id: "t-sent-w",
        account_id: "acc-work",
        is_archived: true,
        label_ids: ["SENT"],
        subject: "Quarterly roadmap",
        participants: [
          { name: "Alex Work", email: "alex.work@example.com" },
          { name: "Devon Park", email: "devon@example.com" },
        ],
        last_message_at: "2026-12-14T15:00:00Z",
      }),
    ];

    // 0 outbox items -> badge hidden
    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          outboxItems={[]}
        />,
      );
    });

    const inboxBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-inbox-nav"]',
    )!;
    const draftsBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-drafts-nav"]',
    )!;
    const sentBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-sent-nav"]',
    )!;
    const archivedBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-archived-nav"]',
    )!;
    const catList = container.querySelector<HTMLElement>("#inbox-category-list")!;
    const mailboxList = container.querySelector<HTMLElement>(".nav-mailbox-list")!;

    // Sent sits below Inbox categories (after Drafts) in .nav-mailbox-list, directly above Archived (#162, #160)
    expect(inboxBtn.nextElementSibling).toBe(catList);
    expect(catList.nextElementSibling).toBe(mailboxList);
    expect(mailboxList.firstElementChild).toBe(draftsBtn);
    expect(draftsBtn.nextElementSibling).toBe(sentBtn);
    expect(sentBtn.parentElement).toBe(mailboxList);
    expect(sentBtn.nextElementSibling).toBe(archivedBtn);
    expect(sentBtn.classList.contains("nav-mailbox-item")).toBe(true);
    expect(sentBtn.classList.contains("nav-category-item")).toBe(false);
    expect(sentBtn.querySelector("svg.hearth-icon")?.getAttribute("width")).toBe("14");
    expect(container.querySelector('[data-testid="sidebar-sent-outbox-badge"]')).toBeNull();

    // 4 active outbox items (queued + sending + failed + unknown) across 2 accounts -> badge = 4
    const outbox: OutboxItem[] = [
      makeOutboxItem({ id: "q1", account_id: "acc-personal", status: "queued" }),
      makeOutboxItem({ id: "q2", account_id: "acc-personal", status: "sending" }),
      makeOutboxItem({
        id: "q3",
        account_id: "acc-work",
        status: "failed",
        last_error: "SMTP rejected",
      }),
      makeOutboxItem({ id: "q4", account_id: "acc-work", status: "unknown" }),
    ];

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          outboxItems={outbox}
        />,
      );
    });

    expect(
      container.querySelector('[data-testid="sidebar-sent-outbox-badge"]')?.textContent,
    ).toBe("4");

    // Click Sent -> shows Outbox pinned above Sent list, and Sent rows display "To …"
    await act(async () => {
      sentBtn.click();
    });

    expect(container.querySelector(".list-title")?.textContent).toBe("Sent");
    expect(container.querySelector('[data-testid="outbox-section"]')).not.toBeNull();
    expect(
      container.querySelector('[data-testid="outbox-section-count"]')?.textContent,
    ).toBe("4");

    const senderCells = Array.from(
      container.querySelectorAll<HTMLElement>(".thread-row .row-sender"),
    ).map((el) => el.textContent);
    expect(senderCells).toEqual(["To Morgan Lee", "To Devon Park"]);

    // Switching account to Work preserves Sent view and scopes both badge (2) and Sent list
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="sidebar-account-acc-work"]')!
        .click();
    });
    expect(container.querySelector(".list-title")?.textContent).toBe("Sent");
    expect(
      container.querySelector('[data-testid="sidebar-sent-outbox-badge"]')?.textContent,
    ).toBe("2");
    const workSenders = Array.from(
      container.querySelectorAll<HTMLElement>(".thread-row .row-sender"),
    ).map((el) => el.textContent);
    expect(workSenders).toEqual(["To Devon Park"]);
  });
});

describe("OutboxSection states, countdown, and actions", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    vi.useRealTimers();
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("renders nothing when Outbox list is empty", () => {
    act(() => {
      root.render(<OutboxSection items={[]} accounts={ACCOUNTS} />);
    });
    expect(container.querySelector('[data-testid="outbox-section"]')).toBeNull();
    expect(container.innerHTML).toBe("");
  });

  it("renders live 1-second countdown and all status variants with exact button sets", () => {
    vi.useFakeTimers();
    const baseTime = Date.parse("2026-12-15T12:00:00.000Z");
    vi.setSystemTime(baseTime);

    const onUndo = vi.fn();
    const onEdit = vi.fn();
    const onSendNow = vi.fn();
    const onRetry = vi.fn();

    const items: OutboxItem[] = [
      makeOutboxItem({
        id: "queued-countdown",
        status: "queued",
        send_at: new Date(baseTime + 7_000).toISOString(),
        to: [{ name: "Casey Patel", email: "casey@example.com" }],
        subject: "Draft contract",
      }),
      makeOutboxItem({
        id: "queued-offline",
        status: "queued",
        status_detail: "waiting_connection",
        subject: "Offline note",
      }),
      makeOutboxItem({
        id: "queued-quota",
        status: "queued",
        status_detail: "waiting_quota",
        subject: "Rate limited note",
      }),
      makeOutboxItem({
        id: "sending-row",
        status: "sending",
        subject: "In flight",
      }),
      makeOutboxItem({
        id: "failed-row",
        status: "failed",
        last_error: "Authentication expired",
        subject: "Failed send",
      }),
      makeOutboxItem({
        id: "unknown-row",
        status: "unknown",
        subject: "Ambiguous send",
      }),
    ];

    act(() => {
      root.render(
        <OutboxSection
          items={items}
          accounts={ACCOUNTS}
          onUndo={onUndo}
          onEdit={onEdit}
          onSendNow={onSendNow}
          onRetry={onRetry}
        />,
      );
    });

    // Queued countdown starts at 0:07 and ticks down to 0:06 after 1s
    expect(
      container.querySelector('[data-testid="outbox-status-queued-countdown"]')?.textContent,
    ).toBe("Sends in 0:07");
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(
      container.querySelector('[data-testid="outbox-status-queued-countdown"]')?.textContent,
    ).toBe("Sends in 0:06");

    // Queued offline & quota detail text
    expect(
      container.querySelector('[data-testid="outbox-status-queued-offline"]')?.textContent,
    ).toBe("Waiting for connection");
    expect(
      container.querySelector('[data-testid="outbox-status-queued-quota"]')?.textContent,
    ).toBe("Waiting to send");

    // Queued buttons fire callbacks
    const undoBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="outbox-undo-queued-countdown"]',
    )!;
    const editBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="outbox-edit-queued-countdown"]',
    )!;
    const sendNowBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="outbox-send-now-queued-countdown"]',
    )!;
    expect(undoBtn.textContent).toBe("Undo");
    expect(editBtn.textContent).toBe("Edit");
    expect(sendNowBtn.textContent).toBe("Send now");

    act(() => {
      undoBtn.click();
      editBtn.click();
      sendNowBtn.click();
    });
    expect(onUndo).toHaveBeenCalledWith(items[0]);
    expect(onEdit).toHaveBeenCalledWith(items[0]);
    expect(onSendNow).toHaveBeenCalledWith(items[0]);

    // Sending row: "Sending…" and NO buttons
    const sendingRow = container.querySelector('[data-testid="outbox-row-sending-row"]')!;
    expect(
      sendingRow.querySelector('[data-testid="outbox-status-sending-row"]')?.textContent,
    ).toBe("Sending…");
    expect(sendingRow.querySelectorAll("button")).toHaveLength(0);

    // Failed row: error message + Retry button
    const failedRow = container.querySelector('[data-testid="outbox-row-failed-row"]')!;
    expect(
      failedRow.querySelector('[data-testid="outbox-status-failed-row"]')?.textContent,
    ).toBe("Authentication expired");
    const retryBtn = failedRow.querySelector<HTMLButtonElement>(
      '[data-testid="outbox-retry-failed-row"]',
    )!;
    expect(retryBtn.textContent).toBe("Retry");
    act(() => {
      retryBtn.click();
    });
    expect(onRetry).toHaveBeenCalledWith(items[4]);

    // Unknown row: "Checking Sent…" and NO Retry button
    const unknownRow = container.querySelector('[data-testid="outbox-row-unknown-row"]')!;
    expect(
      unknownRow.querySelector('[data-testid="outbox-status-unknown-row"]')?.textContent,
    ).toBe("Checking Sent…");
    expect(unknownRow.querySelectorAll("button")).toHaveLength(0);
  });
});

describe("QuitWithQueuedDialog", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("offers Send now, Keep queued, and Cancel choices and handles Escape", () => {
    const onChoose = vi.fn();

    act(() => {
      root.render(
        <QuitWithQueuedDialog open={true} queuedCount={2} onChoose={onChoose} />,
      );
    });

    expect(container.textContent).toContain("2 messages queued to send");

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="quit-dialog-send-now"]')!
        .click();
      container
        .querySelector<HTMLButtonElement>('[data-testid="quit-dialog-keep-queued"]')!
        .click();
      container
        .querySelector<HTMLButtonElement>('[data-testid="quit-dialog-cancel"]')!
        .click();
    });

    expect(onChoose).toHaveBeenNthCalledWith(1, "send_now");
    expect(onChoose).toHaveBeenNthCalledWith(2, "keep_queued");
    expect(onChoose).toHaveBeenNthCalledWith(3, "cancel");

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    });
    expect(onChoose).toHaveBeenNthCalledWith(4, "cancel");
  });
});
