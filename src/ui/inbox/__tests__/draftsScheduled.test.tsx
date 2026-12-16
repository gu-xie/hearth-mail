// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, DraftAttachmentItem, OutboxItem } from "../../../contracts";
import type { LocalDraftListEntry } from "../../compose/localDraftStore";
import { notifyDeviceTimeZoneCheckForTest } from "../../compose/sendLaterTime";
import { DraftsView } from "../DraftsView";
import { OutboxSection } from "../OutboxSection";
import { DEFAULT_SPLIT_CATEGORIES, SplitInboxView } from "../index";

vi.mock("@tauri-apps/api/event", () => ({
  listen: async () => () => {},
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    startDragging: async () => undefined,
    listen: async () => () => {},
    scaleFactor: async () => 1,
    innerSize: async () => ({ width: 1280, height: 800 }),
    onResized: async () => () => {},
    onScaleChanged: async () => () => {},
  }),
}));

const TEST_ACCOUNTS: Account[] = [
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
];

function makeDraftEntry(
  overrides: Partial<LocalDraftListEntry> & { id: string },
): LocalDraftListEntry {
  return {
    accountId: "acc-personal",
    kind: "compose",
    threadId: null,
    subject: "Quarterly roadmap",
    toRaw: "maya@example.com",
    ccRaw: "",
    bccRaw: "",
    bodyText: "Here are the Q1 priorities we discussed yesterday.",
    snippet: "Here are the Q1 priorities we discussed yesterday.",
    updatedAt: Date.now() - 5 * 60_000,
    origin: "hand-written",
    pendingAiReply: false,
    hasConflict: false,
    ...overrides,
  };
}

function makeScheduledItem(
  overrides: Partial<OutboxItem> & { id: string },
): OutboxItem {
  const futureIso = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  return {
    idempotency_key: `idem-${overrides.id}`,
    account_id: "acc-personal",
    draft_id: `draft-${overrides.id}`,
    kind: "new",
    to: [{ name: "Priya Raman", email: "priya@example.com" }],
    cc: [],
    bcc: [],
    subject: "Design review follow-up",
    thread_id: null,
    status: "queued",
    status_detail: null,
    send_at: futureIso,
    scheduled: true,
    missed_at: null,
    body_text: "Hi Priya,\n\nHere are the notes from today's walkthrough.",
    body_html: null,
    attachments: [],
    attempts: 0,
    last_error: null,
    error_code: null,
    created_at: new Date(Date.now() - 30 * 60_000).toISOString(),
    updated_at: new Date(Date.now() - 10 * 60_000).toISOString(),
    ...overrides,
  };
}

describe("Drafts → Scheduled group, read-only detail, chips, timezone & Outbox isolation (ACs 62-64, 67-71, 73)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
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
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function pressKey(key: string, opts: KeyboardEventInit = {}) {
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...opts }),
      );
    });
  }

  it("renders Scheduled group above Pending AI replies and Your drafts, hides when empty, and filters cleanly (AC 62)", async () => {
    const drafts = [
      makeDraftEntry({
        id: "p1",
        subject: "Pending reply",
        origin: "ai-drafted",
        pendingAiReply: true,
      }),
      makeDraftEntry({
        id: "m1",
        subject: "My draft",
        origin: "hand-written",
      }),
    ];
    const scheduled = [
      makeScheduledItem({ id: "sched-1", subject: "Scheduled update" }),
    ];

    // Hidden when empty
    await act(async () => {
      root.render(
        <DraftsView
          drafts={drafts}
          scheduledSends={[]}
          accounts={TEST_ACCOUNTS}
          onCompose={vi.fn()}
          onResumeDraft={vi.fn()}
          onDeleteDraft={vi.fn()}
          onResolveConflict={vi.fn()}
        />,
      );
    });
    expect(container.querySelector('[data-testid="drafts-group-scheduled"]')).toBeNull();
    expect(container.querySelector('[data-testid="drafts-list-count"]')?.textContent).toBe("2");

    // Enabled Scheduled filter option exists and shows "No scheduled messages" when empty
    const filterSelect = container.querySelector<HTMLSelectElement>(
      '[data-testid="drafts-filter-select"]',
    )!;
    const schedOption = Array.from(filterSelect.options).find(
      (opt) => opt.value === "scheduled",
    )!;
    expect(schedOption).toBeDefined();
    expect(schedOption.disabled).toBe(false);
    expect(schedOption.textContent).toBe("Scheduled");

    await act(async () => {
      filterSelect.value = "scheduled";
      filterSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.textContent).toContain("No scheduled messages");

    // With scheduled item present, switch back to All -> Scheduled appears ABOVE Pending AI replies & Your drafts
    await act(async () => {
      root.render(
        <DraftsView
          drafts={drafts}
          scheduledSends={scheduled}
          accounts={TEST_ACCOUNTS}
          onCompose={vi.fn()}
          onResumeDraft={vi.fn()}
          onDeleteDraft={vi.fn()}
          onResolveConflict={vi.fn()}
        />,
      );
    });
    await act(async () => {
      filterSelect.value = "all";
      filterSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });

    const schedGroup = container.querySelector('[data-testid="drafts-group-scheduled"]')!;
    const pendingGroup = container.querySelector('[data-testid="drafts-group-pending-ai"]')!;
    const mineGroup = container.querySelector('[data-testid="drafts-group-your-drafts"]')!;
    expect(schedGroup).not.toBeNull();
    expect(
      Boolean(schedGroup.compareDocumentPosition(pendingGroup) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
    expect(
      Boolean(pendingGroup.compareDocumentPosition(mineGroup) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
    expect(container.querySelector('[data-testid="drafts-list-count"]')?.textContent).toBe("3");

    // Filtering to "scheduled" shows ONLY scheduled items
    await act(async () => {
      filterSelect.value = "scheduled";
      filterSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.querySelector('[data-testid="drafts-group-scheduled"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="drafts-group-pending-ai"]')).toBeNull();
    expect(container.querySelector('[data-testid="drafts-group-your-drafts"]')).toBeNull();

    // Filtering to "hand-written" hides Scheduled group
    await act(async () => {
      filterSelect.value = "hand-written";
      filterSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.querySelector('[data-testid="drafts-group-scheduled"]')).toBeNull();
    expect(container.querySelector('[data-testid="drafts-group-your-drafts"]')).not.toBeNull();
  });

  it("renders strictly read-only preview for scheduled messages, blocks Enter/dblclick/#, and wires Reschedule & Cancel (AC 63, 64)", async () => {
    const attachments: DraftAttachmentItem[] = [
      {
        id: "att-1",
        draft_id: "draft-sched-1",
        account_id: "acc-personal",
        file_name: "Q4-review.pdf",
        mime_type: "application/pdf",
        size: 4_200_000,
        encoded_size: 5_600_000,
        sha256: "abc123",
        is_inline: false,
        use_original_size: false,
        is_image: false,
        created_at: "2026-12-15T10:00:00Z",
      },
    ];
    const scheduled = [
      makeScheduledItem({
        id: "sched-1",
        subject: "Design review follow-up",
        attachments,
      }),
    ];
    const onResumeDraft = vi.fn();
    const onDeleteDraft = vi.fn();
    const onReschedule = vi.fn();
    const onCancel = vi.fn();

    await act(async () => {
      root.render(
        <DraftsView
          drafts={[]}
          scheduledSends={scheduled}
          accounts={TEST_ACCOUNTS}
          onCompose={vi.fn()}
          onResumeDraft={onResumeDraft}
          onDeleteDraft={onDeleteDraft}
          onResolveConflict={vi.fn()}
          onRescheduleScheduled={onReschedule}
          onCancelScheduled={onCancel}
        />,
      );
    });

    const preview = container.querySelector('[data-testid="scheduled-preview-pane"]')!;
    expect(preview).not.toBeNull();
    expect(preview.querySelector("input, textarea, [contenteditable]")).toBeNull();
    expect(preview.querySelector('[data-testid="scheduled-banner"]')?.textContent).toContain(
      "Scheduled for",
    );
    expect(
      preview.querySelector('[data-testid="scheduled-preview-footer-status"]')?.textContent,
    ).toBe("Read-only while scheduled");

    // Attachment chip is read-only (no remove button)
    const attachChip = preview.querySelector('[data-testid="scheduled-attach-chip-att-1"]')!;
    expect(attachChip).not.toBeNull();
    expect(attachChip.textContent).toContain("Q4-review.pdf");
    expect(attachChip.querySelector("button")).toBeNull();

    // Enter, double-click, and # do NOT open editor or delete scheduled row
    const row = container.querySelector<HTMLElement>('[data-testid="scheduled-row-sched-1"]')!;
    await act(async () => {
      row.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    await pressKey("Enter");
    await pressKey("#", { shiftKey: true });
    expect(onResumeDraft).not.toHaveBeenCalled();
    expect(onDeleteDraft).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();

    // Reschedule button opens SendLaterMenu and invokes onRescheduleScheduled
    await act(async () => {
      preview
        .querySelector<HTMLButtonElement>('[data-testid="scheduled-action-reschedule"]')!
        .click();
    });
    const menu = container.querySelector('[data-testid="send-later-menu"]')!;
    expect(menu).not.toBeNull();
    const presetBtn = menu.querySelector<HTMLButtonElement>('[role="menuitem"]')!;
    await act(async () => {
      presetBtn.click();
    });
    expect(onReschedule).toHaveBeenCalledTimes(1);
    expect(onReschedule.mock.calls[0][0].id).toBe("sched-1");
    expect(typeof onReschedule.mock.calls[0][1]).toBe("string");

    // Cancel schedule -> { openEditor: false }
    await act(async () => {
      preview
        .querySelector<HTMLButtonElement>('[data-testid="scheduled-action-cancel"]')!
        .click();
    });
    expect(onCancel).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "sched-1" }),
      { openEditor: false },
    );

    // Cancel schedule and edit -> { openEditor: true }
    await act(async () => {
      preview
        .querySelector<HTMLButtonElement>('[data-testid="scheduled-action-cancel-and-edit"]')!
        .click();
    });
    expect(onCancel).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "sched-1" }),
      { openEditor: true },
    );
  });

  it("renders icon+text chips and exact banners/actions for offline, quota, sending, missed, auth-failed, missing-attachment, and provider-failed states (AC 67, 70, 71, 73)", async () => {
    const items: OutboxItem[] = [
      makeScheduledItem({
        id: "offline-1",
        status: "queued",
        status_detail: "waiting_connection",
      }),
      makeScheduledItem({
        id: "quota-1",
        status: "queued",
        status_detail: "waiting_quota",
      }),
      makeScheduledItem({
        id: "sending-1",
        status: "sending",
      }),
      makeScheduledItem({
        id: "missed-1",
        status: "missed",
        missed_at: new Date().toISOString(),
      }),
      makeScheduledItem({
        id: "fail-auth",
        status: "failed",
        error_code: "auth",
        last_error: "Token expired",
      }),
      makeScheduledItem({
        id: "fail-missing",
        status: "failed",
        error_code: "missing_attachment",
        last_error: "An attachment is missing.",
      }),
      makeScheduledItem({
        id: "fail-other",
        status: "failed",
        error_code: "provider_rejected",
        last_error: "Recipient mailbox full",
      }),
    ];

    const onSendNow = vi.fn();
    const onReconnect = vi.fn();
    const onCancel = vi.fn();

    await act(async () => {
      root.render(
        <DraftsView
          drafts={[]}
          scheduledSends={items}
          accounts={TEST_ACCOUNTS}
          onCompose={vi.fn()}
          onResumeDraft={vi.fn()}
          onDeleteDraft={vi.fn()}
          onResolveConflict={vi.fn()}
          onSendScheduledNow={onSendNow}
          onReconnectAccount={onReconnect}
          onCancelScheduled={onCancel}
        />,
      );
    });

    // Every status chip has BOTH an icon svg AND non-empty text (AC 73)
    const expectedChips: Record<string, string> = {
      "offline-1": "Waiting for connection",
      "quota-1": "Waiting for quota",
      "sending-1": "Sending…",
      "missed-1": "Not sent · scheduled time passed",
      "fail-auth": "Not sent · sign-in needed",
      "fail-missing": "Not sent · missing attachment",
      "fail-other": "Not sent · failed",
    };
    for (const [id, text] of Object.entries(expectedChips)) {
      const chip = container.querySelector(`[data-testid="scheduled-chip-${id}"]`)!;
      expect(chip).not.toBeNull();
      expect(chip.querySelector("svg.hearth-icon")).not.toBeNull();
      expect(chip.textContent).toContain(text);
    }

    // Missed banner: amber + Send now / Reschedule / Cancel schedule (AC 67)
    await act(async () => {
      container.querySelector<HTMLElement>('[data-testid="scheduled-row-missed-1"]')!.click();
    });
    expect(container.querySelector('[data-testid="scheduled-banner"]')?.textContent).toContain(
      "Not sent · scheduled time passed",
    );
    expect(
      container.querySelector('[data-testid="scheduled-preview-footer-status"]')?.textContent,
    ).toBe("Not sent · kept until you decide");
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="scheduled-action-send-now"]')!
        .click();
    });
    expect(onSendNow).toHaveBeenCalledWith(expect.objectContaining({ id: "missed-1" }));

    // Failed auth banner: exact copy + Sign in / Reschedule / Cancel schedule (AC 71)
    await act(async () => {
      container.querySelector<HTMLElement>('[data-testid="scheduled-row-fail-auth"]')!.click();
    });
    expect(container.querySelector('[data-testid="scheduled-banner"]')?.textContent).toContain(
      "the account needs you to sign in again.",
    );
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="scheduled-action-sign-in"]')!
        .click();
    });
    expect(onReconnect).toHaveBeenCalledWith(
      expect.objectContaining({ id: "acc-personal" }),
    );
    expect(container.querySelector('[data-testid="scheduled-action-reschedule"]')).not.toBeNull();

    // Failed missing attachment banner: "An attachment is missing." + Edit / Cancel schedule (NO Reschedule)
    await act(async () => {
      container
        .querySelector<HTMLElement>('[data-testid="scheduled-row-fail-missing"]')!
        .click();
    });
    expect(container.querySelector('[data-testid="scheduled-banner"]')?.textContent).toContain(
      "An attachment is missing.",
    );
    expect(container.querySelector('[data-testid="scheduled-action-reschedule"]')).toBeNull();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="scheduled-action-edit"]')!
        .click();
    });
    expect(onCancel).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "fail-missing" }),
      { openEditor: true },
    );

    // Failed provider error banner: exact provider reason + Edit / Reschedule / Cancel schedule
    await act(async () => {
      container
        .querySelector<HTMLElement>('[data-testid="scheduled-row-fail-other"]')!
        .click();
    });
    expect(container.querySelector('[data-testid="scheduled-banner"]')?.textContent).toContain(
      "Recipient mailbox full",
    );
    expect(container.querySelector('[data-testid="scheduled-action-edit"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="scheduled-action-reschedule"]')).not.toBeNull();
  });

  it("updates displayed scheduled time and zone name when device time zone changes while keeping UTC instant fixed (AC 69)", async () => {
    const fixedUtc = "2026-12-20T15:00:00.000Z";
    const item = makeScheduledItem({ id: "tz-1", send_at: fixedUtc });

    let activeTz = "America/Chicago";
    const OrigDTF = Intl.DateTimeFormat;
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (
      this: unknown,
      locales?: Intl.LocalesArgument,
      options?: Intl.DateTimeFormatOptions,
    ) {
      const effectiveOpts = options?.timeZone
        ? options
        : { ...options, timeZone: activeTz };
      const instance = new OrigDTF(locales, effectiveOpts);
      const origResolved = instance.resolvedOptions.bind(instance);
      instance.resolvedOptions = () => ({
        ...origResolved(),
        timeZone: effectiveOpts.timeZone ?? activeTz,
      });
      return instance;
    } as unknown as typeof Intl.DateTimeFormat);

    await act(async () => {
      root.render(
        <DraftsView
          drafts={[]}
          scheduledSends={[item]}
          accounts={TEST_ACCOUNTS}
          onCompose={vi.fn()}
          onResumeDraft={vi.fn()}
          onDeleteDraft={vi.fn()}
          onResolveConflict={vi.fn()}
        />,
      );
    });

    const bannerBefore =
      container.querySelector('[data-testid="scheduled-banner"]')?.textContent ?? "";
    expect(bannerBefore).toContain("9:00 AM");
    expect(bannerBefore).toContain("Central Time");

    // Simulate travel from Central Time to Pacific Time
    activeTz = "America/Los_Angeles";
    await act(async () => {
      notifyDeviceTimeZoneCheckForTest();
    });

    const bannerAfter =
      container.querySelector('[data-testid="scheduled-banner"]')?.textContent ?? "";
    expect(bannerAfter).toContain("7:00 AM");
    expect(bannerAfter).toContain("Pacific Time");
    // Underlying UTC instant is unchanged
    expect(item.send_at).toBe(fixedUtc);
  });

  it("includes scheduled sends in sidebar Drafts count and excludes scheduled rows from OutboxSection and Sent badge (AC 62, 68)", async () => {
    const undoRow: OutboxItem = makeScheduledItem({
      id: "undo-1",
      scheduled: false,
      status: "queued",
      subject: "Undo window send",
    });
    const schedRow: OutboxItem = makeScheduledItem({
      id: "sched-1",
      scheduled: true,
      status: "queued",
      subject: "Scheduled send",
    });

    // Direct OutboxSection excludes scheduled rows
    await act(async () => {
      root.render(<OutboxSection items={[undoRow, schedRow]} accounts={TEST_ACCOUNTS} />);
    });
    expect(container.querySelector('[data-testid="outbox-row-undo-1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="outbox-row-sched-1"]')).toBeNull();
    expect(container.querySelector('[data-testid="outbox-section-count"]')?.textContent).toBe("1");

    // SplitInboxView sidebar Drafts count = drafts + scheduledSends; Sent Outbox badge excludes scheduled
    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={[]}
          accounts={TEST_ACCOUNTS}
          drafts={[makeDraftEntry({ id: "d1" })]}
          scheduledSends={[schedRow]}
          outboxItems={[undoRow, schedRow]}
        />,
      );
    });
    expect(container.querySelector('[data-testid="sidebar-drafts-count"]')?.textContent).toBe("2");
    expect(
      container.querySelector('[data-testid="sidebar-sent-outbox-badge"]')?.textContent,
    ).toBe("1");
  });
});
