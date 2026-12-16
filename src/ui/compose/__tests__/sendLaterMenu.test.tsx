// @vitest-environment jsdom
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { ComposeModal } from "../ComposeModal";
import { ReplyDraftCard } from "../ReplyDraftCard";
import { SendLaterMenu } from "../SendLaterMenu";
import { draftAttachmentItemToMeta } from "../attachmentTypes";
import {
  SEND_LATER_HELPER_OFF_COPY,
  SEND_LATER_HELPER_ON_COPY,
  SEND_LATER_MAX_LEAD_ERROR,
  SEND_LATER_MIN_LEAD_ERROR,
  formatLocalDateInputValue,
  formatLocalTimeInputValue,
} from "../sendLaterTime";
import {
  localDraftId,
  readLocalDraft,
  type ComposeLocalDraft,
  type ReplyLocalDraft,
} from "../localDraftStore";
import {
  browserFallbackDraftAttachmentApi,
  demoCancelScheduledSend,
  demoListScheduledSends,
  demoQueueScheduledSend,
  demoRestoreCanceledScheduledSend,
  resetDemoDraftAttachments,
  resetDemoScheduledSends,
} from "../../../demoFallback";
import { setPlatformOverrideForTest } from "../../shared/platform";
import { dispatchKey, editField, isEditorEnabled } from "./editorTestUtils";
import type {
  Account,
  PrivacyBadge,
  QueueSendResult,
  QueuedSendRequest,
} from "../../../contracts/types";

const ACCOUNTS: Account[] = [
  {
    id: "acc-work",
    provider: "gmail",
    email: "alex@example.com",
    display_name: "Alex Example",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
];

const LOCAL_MAC_BADGE: PrivacyBadge = {
  scope: "on_this_mac",
  host: "127.0.0.1",
  label: "Stays on this Mac",
  leaves_device: false,
  is_cloud: false,
};

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
  }
  if (await predicate()) return;
  throw new Error("Timed out waiting for condition");
}

function setNativeInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  vi.stubGlobal("indexedDB", new IDBFactory());
  resetDemoDraftAttachments();
  resetDemoScheduledSends();
  setPlatformOverrideForTest(null);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  localStorage.clear();
  resetDemoDraftAttachments();
  resetDemoScheduledSends();
  setPlatformOverrideForTest(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function MenuHarness({
  open = true,
  mode = "schedule",
  helperActive = true,
  now,
  initialSendAt = null,
  onSelectTime,
  onClose,
}: {
  open?: boolean;
  mode?: "schedule" | "reschedule";
  helperActive?: boolean;
  now?: Date;
  initialSendAt?: string | null;
  onSelectTime: (iso: string) => void;
  onClose: () => void;
}) {
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  return (
    <div>
      <button
        ref={anchorRef}
        type="button"
        data-testid="menu-anchor"
      >
        Anchor
      </button>
      <SendLaterMenu
        open={open}
        mode={mode}
        anchorRef={anchorRef}
        helperActive={helperActive}
        now={now}
        initialSendAt={initialSendAt}
        onSelectTime={onSelectTime}
        onClose={onClose}
      />
    </div>
  );
}

describe("SendLaterMenu & Custom Date/Time Picker (AC 57–60, 73, 105)", () => {
  it("renders presets, helper-active vs helper-inactive footer copy, and supports full keyboard navigation", async () => {
    const fixedNow = new Date(2026, 11, 15, 10, 0, 0, 0); // Tue 10:00 AM
    const onSelectTime = vi.fn();
    const onClose = vi.fn();

    await act(async () => {
      root.render(
        <MenuHarness
          open
          helperActive={true}
          now={fixedNow}
          onSelectTime={onSelectTime}
          onClose={onClose}
        />,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });

    const menu = container.querySelector<HTMLElement>('[data-testid="send-later-menu"]')!;
    expect(menu).not.toBeNull();
    expect(menu.getAttribute("role")).toBe("menu");
    expect(container.querySelector('[data-testid="send-later-menu-note"]')?.textContent).toContain(
      SEND_LATER_HELPER_ON_COPY,
    );

    const items = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    expect(items).toHaveLength(4);
    expect(document.activeElement).toBe(items[0]);

    // ArrowDown -> items[1] (Tomorrow morning)
    await dispatchKey(items[0], { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);

    // End -> last item ("Pick date and time…")
    await dispatchKey(items[1], { key: "End" });
    expect(document.activeElement).toBe(items[3]);

    // ArrowDown wraps to first item
    await dispatchKey(items[3], { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[0]);

    // ArrowUp wraps to last item
    await dispatchKey(items[0], { key: "ArrowUp" });
    expect(document.activeElement).toBe(items[3]);

    // Home -> first item, then Enter picks Later today (6:00 PM)
    await dispatchKey(items[3], { key: "Home" });
    expect(document.activeElement).toBe(items[0]);
    await dispatchKey(items[0], { key: "Enter" });

    expect(onSelectTime).toHaveBeenCalledTimes(1);
    const pickedDate = new Date(onSelectTime.mock.calls[0][0]);
    expect(pickedDate.getHours()).toBe(18);
    expect(pickedDate.getDate()).toBe(15);
    expect(onClose).toHaveBeenCalledTimes(1);

    // Re-render with helperActive=false and check footer copy + Esc focus restoration
    onClose.mockClear();
    await act(async () => {
      root.render(
        <MenuHarness
          open
          helperActive={false}
          now={fixedNow}
          onSelectTime={onSelectTime}
          onClose={onClose}
        />,
      );
    });
    expect(container.querySelector('[data-testid="send-later-menu-note"]')?.textContent).toContain(
      SEND_LATER_HELPER_OFF_COPY,
    );

    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(
      container.querySelector('[data-testid="menu-anchor"]'),
    );
  });

  it("AC 59: custom date/time picker enforces >= 1 min & <= 1 year validation and submits UTC ISO on valid Schedule", async () => {
    const fixedNow = new Date(2026, 11, 15, 10, 0, 0, 0);
    const onSelectTime = vi.fn();
    const onClose = vi.fn();

    await act(async () => {
      root.render(
        <MenuHarness
          open
          mode="reschedule"
          helperActive={true}
          now={fixedNow}
          onSelectTime={onSelectTime}
          onClose={onClose}
        />,
      );
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="send-later-pick-custom"]')!.click();
    });

    const picker = container.querySelector<HTMLElement>('[data-testid="send-later-picker"]');
    expect(picker).not.toBeNull();
    expect(container.querySelector('[data-testid="send-later-picker-tz"]')?.textContent).toContain(
      "your device's time zone",
    );

    const dateInput = container.querySelector<HTMLInputElement>('[data-testid="send-later-date-input"]')!;
    const timeInput = container.querySelector<HTMLInputElement>('[data-testid="send-later-time-input"]')!;
    const confirmBtn = container.querySelector<HTMLButtonElement>('[data-testid="send-later-picker-confirm"]')!;
    expect(confirmBtn.textContent).toBe("Reschedule");
    expect(confirmBtn.disabled).toBe(false);

    // Pick a time in the past -> exact AC 59 error + disabled confirm
    await act(async () => {
      setNativeInputValue(dateInput, formatLocalDateInputValue(fixedNow));
      setNativeInputValue(timeInput, "09:59");
    });
    expect(container.querySelector('[data-testid="send-later-picker-error"]')?.textContent).toBe(
      SEND_LATER_MIN_LEAD_ERROR,
    );
    expect(confirmBtn.disabled).toBe(true);

    // Pick a time > 1 year ahead -> exact > 1 year error + disabled confirm
    await act(async () => {
      setNativeInputValue(dateInput, "2027-12-16");
      setNativeInputValue(timeInput, "10:00");
    });
    expect(container.querySelector('[data-testid="send-later-picker-error"]')?.textContent).toBe(
      SEND_LATER_MAX_LEAD_ERROR,
    );
    expect(confirmBtn.disabled).toBe(true);

    // Pick a valid future time -> error clears, button enables, click emits exact UTC ISO
    const validTarget = new Date(2026, 11, 18, 7, 30, 0, 0);
    await act(async () => {
      setNativeInputValue(dateInput, formatLocalDateInputValue(validTarget));
      setNativeInputValue(timeInput, formatLocalTimeInputValue(validTarget));
    });
    expect(container.querySelector('[data-testid="send-later-picker-error"]')).toBeNull();
    expect(confirmBtn.disabled).toBe(false);

    await act(async () => {
      confirmBtn.click();
    });
    expect(onSelectTime).toHaveBeenCalledWith(validTarget.toISOString());
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("Composer Send Later Integration (ComposeModal & ReplyDraftCard; AC 57, 60, 61, 65)", () => {
  it("AC 57 & 65: ComposeModal Cmd+Shift+Enter / Ctrl+Shift+Enter opens Send Later, Esc keeps modal open, schedules even with sendDelaySeconds=0, clears IDB draft, and keeps attachments pinned", async () => {
    const draftId = localDraftId(false, "acc-work");
    const onSend = vi.fn();
    const onClose = vi.fn();
    const onQueued = vi.fn();
    const queuedReqs: QueuedSendRequest[] = [];
    const onQueueSend = vi.fn(async (req: QueuedSendRequest): Promise<QueueSendResult> => {
      queuedReqs.push(req);
      return demoQueueScheduledSend(req);
    });

    // Add a real demo attachment for this draft so we can verify releaseRemote: false pinning
    const addRes = await browserFallbackDraftAttachmentApi.addDraftAttachmentFromBytes({
      request_id: "req-sched-att-1",
      account_id: "acc-work",
      draft_id: draftId,
      file_name: "proposal.pdf",
      mime_type: "application/pdf",
      data_base64: btoa("PDF bytes for scheduled send"),
      requested_inline: false,
    });
    expect(addRes.ok).toBe(true);
    const releaseSpy = vi.spyOn(
      browserFallbackDraftAttachmentApi,
      "releaseDraftAttachments",
    );

    await act(async () => {
      root.render(
        <ComposeModal
          isOpen
          draftId={draftId}
          accounts={ACCOUNTS}
          initialAccountId="acc-work"
          initialTo="maya@example.com"
          initialSubject="Scheduled deck"
          initialBody="Here is the deck for tomorrow morning."
          initialAttachments={
            addRes.item ? [draftAttachmentItemToMeta(addRes.item)] : undefined
          }
          demoMode
          attachmentApi={browserFallbackDraftAttachmentApi}
          privacyBadge={LOCAL_MAC_BADGE}
          autoDraftOnReply={false}
          sendDelaySeconds={0}
          helperActive={false}
          onSend={onSend}
          onQueueSend={onQueueSend}
          onQueued={onQueued}
          onClose={onClose}
        />,
      );
    });

    await waitFor(
      async () =>
        isEditorEnabled(container.querySelector<HTMLElement>("#compose-body")) &&
        (await readLocalDraft<ComposeLocalDraft>(draftId))?.subject === "Scheduled deck",
    );

    const editor = container.querySelector<HTMLElement>("#compose-body")!;

    // AC 57: Cmd+Shift+Enter opens Send Later menu without firing immediate Send
    await dispatchKey(editor, { key: "Enter", metaKey: true, shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="send-later-menu"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="send-later-menu-note"]')?.textContent).toContain(
      SEND_LATER_HELPER_OFF_COPY,
    );

    // Esc closes Send Later menu & restores focus to chevron WITHOUT closing ComposeModal
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(container.querySelector('[data-testid="send-later-menu"]')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(
      container.querySelector('[data-testid="send-later-btn"]'),
    );

    // Windows Ctrl+Shift+Enter also opens Send Later menu
    setPlatformOverrideForTest("windows");
    await dispatchKey(editor, { key: "Enter", ctrlKey: true, shiftKey: true });
    expect(container.querySelector('[data-testid="send-later-menu"]')).not.toBeNull();

    // Pick Tomorrow morning -> calls onQueueSend with scheduled: true even though sendDelaySeconds === 0
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="send-later-preset-tomorrow_morning"]')!
        .click();
    });
    await waitFor(() => onQueued.mock.calls.length === 1);

    expect(onSend).not.toHaveBeenCalled();
    expect(onQueueSend).toHaveBeenCalledTimes(1);
    expect(queuedReqs[0].scheduled).toBe(true);
    expect(queuedReqs[0].send_at).toBeTruthy();
    expect(queuedReqs[0].user_confirmed_send).toBe(true);
    expect(queuedReqs[0].attachment_ids).toEqual([addRes.item!.id]);

    // Local IndexedDB draft was cleared
    expect(await readLocalDraft(draftId)).toBeUndefined();

    // Attachments were NOT released remotely (kept pinned in SQLite/demo store!)
    expect(releaseSpy).not.toHaveBeenCalled();
    const stillStored = await browserFallbackDraftAttachmentApi.listDraftAttachments(
      "acc-work",
      draftId,
    );
    expect(stillStored).toHaveLength(1);

    // Verify demo scheduled store round-trip (list -> cancel -> restore) preserves attachments
    const scheduledList = await demoListScheduledSends("acc-work");
    expect(scheduledList).toHaveLength(1);
    expect(scheduledList[0].attachments).toHaveLength(1);

    const canceled = await demoCancelScheduledSend(scheduledList[0].id);
    expect(canceled.scheduled).toBe(true);
    expect(canceled.attachments).toHaveLength(1);

    const restored = await demoRestoreCanceledScheduledSend(canceled.id);
    expect(restored.status).toBe("queued");
    expect(restored.attachments).toHaveLength(1);
  });

  it("AC 57 & 65: ReplyDraftCard disables Send Later when invalid and schedules via chevron when sendDelaySeconds=0", async () => {
    const draftId = localDraftId(false, "acc-work", "thr-reply-sched");
    const onSend = vi.fn();
    const onQueued = vi.fn();
    const queuedReqs: QueuedSendRequest[] = [];
    const onQueueSend = vi.fn(async (req: QueuedSendRequest): Promise<QueueSendResult> => {
      queuedReqs.push(req);
      return {
        id: "q-reply-sched-1",
        idempotency_key: req.idempotency_key ?? "idem-r-1",
        status: "queued",
        delay_seconds: 0,
        send_at: req.send_at ?? null,
        scheduled: true,
      };
    });

    await act(async () => {
      root.render(
        <ReplyDraftCard
          draftId={draftId}
          accounts={ACCOUNTS}
          accountId="acc-work"
          accountEmail="alex@example.com"
          threadId="thr-reply-sched"
          subject="Q4 Architecture"
          to={[{ name: "Maya", email: "maya@example.com" }]}
          privacyBadge={LOCAL_MAC_BADGE}
          autoDraftOnReply={false}
          sendDelaySeconds={0}
          helperActive={true}
          onSend={onSend}
          onQueueSend={onQueueSend}
          onQueued={onQueued}
        />,
      );
    });

    await waitFor(() =>
      isEditorEnabled(container.querySelector<HTMLElement>(".ai-draft-editor")),
    );

    // Empty reply -> Send and Send later chevron are both disabled
    const sendLaterBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="send-later-btn"]',
    )!;
    expect(sendLaterBtn.disabled).toBe(true);

    // Type reply -> both become enabled
    const editor = container.querySelector<HTMLElement>(".ai-draft-editor")!;
    await editField(editor, "Confirmed, we can ship on Monday.");
    await waitFor(
      async () =>
        !sendLaterBtn.disabled &&
        Boolean(
          (await readLocalDraft<ReplyLocalDraft>(draftId))?.body.includes(
            "Confirmed",
          ),
        ),
    );

    await act(async () => {
      sendLaterBtn.click();
    });
    expect(container.querySelector('[data-testid="send-later-menu"]')).not.toBeNull();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="send-later-preset-tomorrow_morning"]')!
        .click();
    });
    await waitFor(() => onQueued.mock.calls.length === 1);

    expect(onSend).not.toHaveBeenCalled();
    expect(onQueueSend).toHaveBeenCalledTimes(1);
    expect(queuedReqs[0].scheduled).toBe(true);
    expect(queuedReqs[0].kind).toBe("reply");
    expect(queuedReqs[0].thread_id).toBe("thr-reply-sched");
    expect(onQueued.mock.calls[0][0].scheduled).toBe(true);
    expect(await readLocalDraft(draftId)).toBeUndefined();
  });
});
