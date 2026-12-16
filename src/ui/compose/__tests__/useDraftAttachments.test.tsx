// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import type { Account, Message } from "../../../contracts/types";
import {
  browserFallbackDraftAttachmentApi,
  resetDemoDraftAttachments,
} from "../../../demoFallback";
import {
  MAX_ATTACHMENT_COUNT,
  TOAST_FOLDER_NOT_SUPPORTED,
  TOAST_TOO_MANY_ITEMS,
  TOAST_UNSUPPORTED_INLINE_IMAGE,
  type DraftAttachmentApi,
} from "../attachmentTypes";
import { ComposeModal, getComposeModalEditorHandle } from "../ComposeModal";
import { ReplyDraftCard } from "../ReplyDraftCard";

const TEST_ACCOUNTS: Account[] = [
  {
    id: "acc-1",
    provider: "gmail",
    email: "alex@example.com",
    display_name: "Alex",
    created_at: "2026-12-15T00:00:00Z",
    updated_at: "2026-12-15T00:00:00Z",
  },
  {
    id: "acc-2",
    provider: "imap",
    email: "alex.work@example.com",
    display_name: "Alex Work",
    created_at: "2026-12-15T00:00:00Z",
    updated_at: "2026-12-15T00:00:00Z",
  },
];

const FORWARD_MESSAGE: Message = {
  id: "msg-orig-1",
  thread_id: "thr-orig-1",
  account_id: "acc-1",
  provider_message_id: "p-msg-1",
  from_addr: { name: "Maya", email: "maya@example.com" },
  to_addrs: [{ name: "Alex", email: "alex@example.com" }],
  cc_addrs: [],
  bcc_addrs: [],
  subject: "Q4 Review",
  snippet: "See attached deck and inline chart.",
  body_text: "See attached deck and inline chart.",
  body_html:
    '<p>See attached deck and chart:</p><img src="cid:chart1@example.com" alt="Latency chart">',
  sent_at: "2026-12-15T10:00:00Z",
  is_unread: false,
  is_draft: false,
  has_attachments: true,
  headers_json: null,
  label_ids: ["INBOX"],
  created_at: "2026-12-15T10:00:00Z",
};

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 2500,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
  }
  throw new Error("Timed out waiting for condition");
}

function setFileInputFiles(input: HTMLInputElement, files: File[]) {
  Object.defineProperty(input, "files", {
    configurable: true,
    value: files,
  });
  act(() => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

let container: HTMLDivElement | null = null;
let root: ReturnType<typeof createRoot> | null = null;

function mount(node: React.ReactElement) {
  if (!container) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  }
  act(() => {
    root!.render(node);
  });
  return container;
}

function unmountCurrent() {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
}

describe("Compose Phase 2 attachments & inline images integration", () => {
  beforeEach(() => {
    resetDemoDraftAttachments();
  });

  afterEach(() => {
    unmountCurrent();
  });

  it("attaches files via paperclip, blocks executable types, and enforces 25 MB limit and Send disable", async () => {
    const onSend = vi.fn().mockResolvedValue({
      provider_message_id: "sent-1",
      provider_thread_id: "thr-1",
      sent_at: "2026-12-15T20:00:00Z",
    });

    const mockApi: DraftAttachmentApi = {
      ...browserFallbackDraftAttachmentApi,
      addDraftAttachmentFromBytes: vi.fn(async (req) => {
        if (req.file_name === "huge.mov") {
          return {
            ok: true,
            item: {
              id: "att-huge",
              draft_id: req.draft_id,
              account_id: req.account_id,
              file_name: "huge.mov",
              mime_type: "video/quicktime",
              size: 20 * 1024 * 1024,
              encoded_size: Math.round(27.4 * 1024 * 1024),
              sha256: "b".repeat(64),
              is_inline: false,
              use_original_size: false,
              is_image: false,
              created_at: "2026-12-15T20:00:00Z",
            },
            preview_data_url: null,
            converted_to_attachment: false,
            error_code: null,
            error_message: null,
            file_name: "huge.mov",
            source_path: null,
            size: 20 * 1024 * 1024,
            encoded_size: Math.round(27.4 * 1024 * 1024),
          };
        }
        return browserFallbackDraftAttachmentApi.addDraftAttachmentFromBytes(req);
      }),
    };

    const host = mount(
      <ComposeModal
        isOpen
        demoMode
        attachmentApi={mockApi}
        accounts={TEST_ACCOUNTS}
        initialAccountId="acc-1"
        initialTo="sam@example.com"
        initialSubject="Quarterly report"
        initialBody="Here are the files."
        onSend={onSend}
      />,
    );

    expect(host.querySelector('[data-testid="composer-attach-btn"]')).not.toBeNull();
    const fileInput = host.querySelector<HTMLInputElement>(
      '[data-testid="composer-file-input"]',
    )!;

    // 1. Attach a valid CSV file.
    const csvFile = new File(["a,b,c\n1,2,3"], "benchmarks.csv", {
      type: "text/csv",
    });
    setFileInputFiles(fileInput, [csvFile]);

    await waitFor(
      () =>
        Boolean(host.querySelector('[data-attachment-status="ready"]')) &&
        (host.textContent?.includes("benchmarks.csv") ?? false),
    );

    // 2. Attach a blocked executable (.exe) -> error chip blocks Send.
    const exeFile = new File(["MZ"], "installer.exe", {
      type: "application/x-msdownload",
    });
    setFileInputFiles(fileInput, [exeFile]);

    await waitFor(
      () => host.textContent?.includes("Blocked file type") ?? false,
    );
    const sendBtn = host.querySelector<HTMLButtonElement>(".btn-send-explicit")!;
    expect(sendBtn.disabled).toBe(true);

    // Remove the blocked chip -> Send becomes enabled again.
    act(() => {
      host
        .querySelector<HTMLButtonElement>('[aria-label="Remove installer.exe"]')!
        .click();
    });
    await waitFor(
      () => !(host.textContent?.includes("Blocked file type") ?? false),
    );
    expect(sendBtn.disabled).toBe(false);

    // 3. Attach an over-25-MB file -> exact §13.6 banner & Send disabled.
    const hugeFile = new File(["x"], "huge.mov", { type: "video/quicktime" });
    setFileInputFiles(fileInput, [hugeFile]);

    await waitFor(() =>
      Boolean(host.querySelector('[data-testid="attach-limit-banner"]')),
    );
    expect(
      host.querySelector('[data-testid="attach-limit-banner"]')?.textContent,
    ).toContain(
      "Attachments are over the 25 MB limit (encoded size 27.4 MB). Remove or replace a file to send.",
    );
    expect(sendBtn.disabled).toBe(true);

    // Remove huge file -> Send succeeds with attachment_ids for benchmarks.csv!
    act(() => {
      host
        .querySelector<HTMLButtonElement>('[aria-label="Remove huge.mov"]')!
        .click();
    });
    await waitFor(
      () => !host.querySelector('[data-testid="attach-limit-banner"]'),
    );

    act(() => {
      sendBtn.click();
    });
    await waitFor(() => onSend.mock.calls.length === 1);
    const sentReq = onSend.mock.calls[0][0];
    expect(sentReq.attachment_ids).toHaveLength(1);
  });

  it("refuses dropped folders, converts SVG inline inserts to chips, and enforces the 50-item cap", async () => {
    const host = mount(
      <ComposeModal
        isOpen
        demoMode
        accounts={TEST_ACCOUNTS}
        initialAccountId="acc-1"
        initialTo="sam@example.com"
        initialSubject="Drop tests"
        initialBody="Testing drops"
      />,
    );

    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;

    // Folder drop shows overlay on dragenter and toast on drop (AC 45).
    const dragEnterEv = new Event("dragenter", { bubbles: true, cancelable: true });
    Object.defineProperty(dragEnterEv, "dataTransfer", {
      value: { types: ["Files"] },
    });
    act(() => {
      dialog.dispatchEvent(dragEnterEv);
    });
    expect(
      host.querySelector('[data-testid="composer-drop-overlay"]')?.textContent,
    ).toContain("Drop files to attach");

    const dropEv = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(dropEv, "dataTransfer", {
      value: {
        types: ["Files"],
        items: [
          {
            kind: "file",
            webkitGetAsEntry: () => ({ isDirectory: true }),
            getAsFile: () => null,
          },
        ],
        files: [],
      },
    });
    act(() => {
      dialog.dispatchEvent(dropEv);
    });

    await waitFor(
      () =>
        host
          .querySelector('[data-testid="attach-toast"]')
          ?.textContent?.includes(TOAST_FOLDER_NOT_SUPPORTED) ?? false,
    );
    expect(host.querySelector('[data-testid="composer-drop-overlay"]')).toBeNull();

    // SVG chosen through image picker converts to attachment chip + toast (AC 88).
    const imageInput = host.querySelector<HTMLInputElement>(
      '[data-testid="composer-image-input"]',
    )!;
    const svgFile = new File(["<svg></svg>"], "diagram.svg", {
      type: "image/svg+xml",
    });
    setFileInputFiles(imageInput, [svgFile]);

    await waitFor(
      () =>
        (host.textContent?.includes("diagram.svg") ?? false) &&
        (host
          .querySelector('[data-testid="attach-toast"]')
          ?.textContent?.includes(TOAST_UNSUPPORTED_INLINE_IMAGE) ??
          false),
    );

    // Adding 50 more files hits the 50-item cap (1 already attached -> 49 added, 51st refused, AC 44).
    const fileInput = host.querySelector<HTMLInputElement>(
      '[data-testid="composer-file-input"]',
    )!;
    const batch = Array.from({ length: MAX_ATTACHMENT_COUNT }, (_, idx) =>
      new File([`file-${idx}`], `doc-${idx}.txt`, { type: "text/plain" }),
    );
    setFileInputFiles(fileInput, batch);

    await waitFor(
      () =>
        host
          .querySelector('[data-testid="attach-toast"]')
          ?.textContent?.includes(TOAST_TOO_MANY_ITEMS) ?? false,
    );
    await waitFor(
      () => host.querySelectorAll('[role="listitem"]').length === MAX_ATTACHMENT_COUNT,
    );
  });

  it("handles Cmd+Shift+A / Ctrl+Shift+A shortcut and migrates attachments on From account switch", async () => {
    const migrateSpy = vi.fn(
      browserFallbackDraftAttachmentApi.migrateDraftAttachmentsAccount,
    );
    const mockApi: DraftAttachmentApi = {
      ...browserFallbackDraftAttachmentApi,
      migrateDraftAttachmentsAccount: migrateSpy,
    };

    const host = mount(
      <ComposeModal
        isOpen
        demoMode
        attachmentApi={mockApi}
        accounts={TEST_ACCOUNTS}
        initialAccountId="acc-1"
        initialTo="sam@example.com"
        initialSubject="Switch account"
        initialBody="Body"
      />,
    );

    const fileInput = host.querySelector<HTMLInputElement>(
      '[data-testid="composer-file-input"]',
    )!;
    const clickSpy = vi.spyOn(fileInput, "click");
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;

    // Cmd+Shift+A (Mac) and Ctrl+Shift+A (Windows) both trigger file picker.
    act(() => {
      dialog.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "A",
          metaKey: true,
          shiftKey: true,
          bubbles: true,
        }),
      );
      dialog.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "a",
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
        }),
      );
    });
    await waitFor(() => clickSpy.mock.calls.length === 2);

    // Attach a file then switch From account -> migrateDraftAttachmentsAccount is called.
    const txt = new File(["hello"], "notes.txt", { type: "text/plain" });
    setFileInputFiles(fileInput, [txt]);
    await waitFor(
      () =>
        Boolean(host.querySelector('[data-attachment-status="ready"]')) &&
        (host.textContent?.includes("notes.txt") ?? false),
    );

    const fromSelect = host.querySelector<HTMLSelectElement>("#compose-from")!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLSelectElement.prototype,
        "value",
      )?.set;
      setter?.call(fromSelect, "acc-2");
      fromSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });

    await waitFor(() => migrateSpy.mock.calls.length === 1);
    expect(migrateSpy).toHaveBeenCalledWith(
      "acc-1",
      expect.any(String),
      "acc-2",
      expect.any(String),
    );
  });

  it("Forward hydrates regular attachments (deduplicating inline cid:) and Reply/Reply All never carry original attachments", async () => {
    const listSpy = vi.fn(async () => [
      {
        part_id: "part-deck",
        filename: "Q4-deck.pdf",
        size: 12000,
        mime_type: "application/pdf",
        content_id: null,
      },
      {
        part_id: "part-inline-dup",
        filename: "chart.png",
        size: 5000,
        mime_type: "image/png",
        content_id: "<chart1@example.com>",
      },
    ]);
    const importAttSpy = vi.fn(
      browserFallbackDraftAttachmentApi.importMessageAttachmentToDraft,
    );
    const importInlineSpy = vi.fn(
      browserFallbackDraftAttachmentApi.importMessageInlineImageToDraft,
    );

    const mockApi: DraftAttachmentApi = {
      ...browserFallbackDraftAttachmentApi,
      listMessageAttachments: listSpy,
      importMessageAttachmentToDraft: importAttSpy,
      importMessageInlineImageToDraft: importInlineSpy,
    };

    // 1. Reply mode NEVER calls listMessageAttachments or imports anything (AC 51).
    mount(
      <ReplyDraftCard
        demoMode
        attachmentApi={mockApi}
        accounts={TEST_ACCOUNTS}
        accountId="acc-1"
        threadId="thr-orig-1"
        subject="Q4 Review"
        to={[{ email: "maya@example.com" }]}
        initialMode="reply"
        message={FORWARD_MESSAGE}
      />,
    );
    expect(listSpy).not.toHaveBeenCalled();
    expect(importAttSpy).not.toHaveBeenCalled();
    expect(importInlineSpy).not.toHaveBeenCalled();
    unmountCurrent();

    // 2. Forward mode downloads regular attachments as chips and cid: inline images inline, deduplicated (AC 50, 93).
    const host = mount(
      <ReplyDraftCard
        demoMode
        attachmentApi={mockApi}
        accounts={TEST_ACCOUNTS}
        accountId="acc-1"
        threadId="thr-orig-1"
        subject="Q4 Review"
        to={[]}
        initialMode="forward"
        message={FORWARD_MESSAGE}
      />,
    );

    await waitFor(() => host.textContent?.includes("Q4-deck.pdf") ?? false);
    // Inline cid: image was imported inline and NOT duplicated as a chip!
    expect(importInlineSpy).toHaveBeenCalledTimes(1);
    expect(importAttSpy).toHaveBeenCalledTimes(1);
    expect(host.textContent).not.toContain("chart.png");

    // User adds their own attachment, then switches mode Forward -> Reply:
    // auto-carried Q4-deck.pdf is dropped, while user-added file stays (AC 51).
    const fileInput = host.querySelector<HTMLInputElement>(
      '[data-testid="composer-file-input"]',
    )!;
    const userFile = new File(["mine"], "my-notes.txt", { type: "text/plain" });
    setFileInputFiles(fileInput, [userFile]);
    await waitFor(() => host.textContent?.includes("my-notes.txt") ?? false);

    const modeSelect = host.querySelector<HTMLSelectElement>("#reply-mode")!;
    act(() => {
      modeSelect.value = "reply";
      modeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });

    await waitFor(
      () =>
        !(host.textContent?.includes("Q4-deck.pdf") ?? false) &&
        (host.textContent?.includes("my-notes.txt") ?? false),
    );
  });

  it("blocks Send when a forwarded attachment fails to download and unblocks on Retry", async () => {
    let attempts = 0;
    const mockApi: DraftAttachmentApi = {
      ...browserFallbackDraftAttachmentApi,
      listMessageAttachments: vi.fn(async () => [
        {
          part_id: "part-1",
          filename: "audit.pdf",
          size: 4096,
          mime_type: "application/pdf",
          content_id: null,
        },
      ]),
      importMessageAttachmentToDraft: vi.fn(async (req) => {
        attempts += 1;
        if (attempts === 1) {
          return {
            ok: false,
            item: null,
            preview_data_url: null,
            converted_to_attachment: false,
            error_code: "download_failed" as const,
            error_message: "Couldn't download",
            file_name: req.file_name,
            source_path: null,
            size: 4096,
            encoded_size: 6000,
          };
        }
        return browserFallbackDraftAttachmentApi.importMessageAttachmentToDraft(req);
      }),
    };

    const host = mount(
      <ReplyDraftCard
        demoMode
        attachmentApi={mockApi}
        accounts={TEST_ACCOUNTS}
        accountId="acc-1"
        threadId="thr-orig-1"
        subject="Q4 Review"
        to={[{ email: "sam@example.com" }]}
        initialMode="forward"
        initialBody="Forwarding this over."
        message={FORWARD_MESSAGE}
      />,
    );

    await waitFor(
      () => host.textContent?.includes("Couldn't download") ?? false,
    );

    const sendBtn = host.querySelector<HTMLButtonElement>(".btn-send-explicit")!;
    expect(sendBtn.disabled).toBe(true);

    const retryBtn = host.querySelector<HTMLButtonElement>(".attach-chip-retry")!;
    act(() => {
      retryBtn.click();
    });
    await waitFor(
      () =>
        Boolean(host.querySelector('[data-attachment-status="ready"]')) &&
        !(host.textContent?.includes("Couldn't download") ?? false) &&
        !(host.textContent?.includes("Copying") ?? false) &&
        (host.textContent?.includes("audit.pdf") ?? false),
    );
    expect(sendBtn.disabled).toBe(false);
  });

  it("allows sending image-only and attachment-only messages with empty body text (AC 87, 92)", async () => {
    const onSendCompose = vi.fn().mockResolvedValue({
      provider_message_id: "sent-img-only",
      provider_thread_id: "thr-img-only",
      sent_at: "2026-12-15T20:00:00Z",
    });

    // 1. ComposeModal: inline image only, no body text.
    const host = mount(
      <ComposeModal
        isOpen
        demoMode
        sendDelaySeconds={0}
        accounts={TEST_ACCOUNTS}
        initialAccountId="acc-1"
        initialTo="sam@example.com"
        initialSubject="Chart only"
        initialBody=""
        onSend={onSendCompose}
      />,
    );

    const imageInput = host.querySelector<HTMLInputElement>(
      '[data-testid="composer-image-input"]',
    )!;
    const pngFile = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "chart.png", {
      type: "image/png",
    });
    setFileInputFiles(imageInput, [pngFile]);

    const editorEl = host.querySelector<HTMLElement>(".ProseMirror")!;
    await waitFor(
      () =>
        Boolean(host.querySelector('[data-inline-image-status="ready"]')) &&
        (getComposeModalEditorHandle(editorEl)?.getInlineImageIds().length ?? 0) === 1,
    );

    const sendBtn = host.querySelector<HTMLButtonElement>(".btn-send-explicit")!;
    expect(sendBtn.disabled).toBe(false);
    act(() => {
      sendBtn.click();
    });
    await waitFor(() => onSendCompose.mock.calls.length === 1);
    expect(onSendCompose.mock.calls[0][0].attachment_ids).toHaveLength(1);
    expect(onSendCompose.mock.calls[0][0].body_html).toContain('src="cid:');
    unmountCurrent();

    // 2. ComposeModal: regular attachment only, no body text.
    const onSendFileOnly = vi.fn().mockResolvedValue({
      provider_message_id: "sent-file-only",
      provider_thread_id: "thr-file-only",
      sent_at: "2026-12-15T20:01:00Z",
    });
    const host2 = mount(
      <ComposeModal
        isOpen
        demoMode
        sendDelaySeconds={0}
        accounts={TEST_ACCOUNTS}
        initialAccountId="acc-1"
        initialTo="sam@example.com"
        initialSubject="Receipt attached"
        initialBody=""
        onSend={onSendFileOnly}
      />,
    );
    const fileInput = host2.querySelector<HTMLInputElement>(
      '[data-testid="composer-file-input"]',
    )!;
    setFileInputFiles(fileInput, [
      new File(["invoice"], "receipt.pdf", { type: "application/pdf" }),
    ]);
    await waitFor(() =>
      Boolean(host2.querySelector('[data-attachment-status="ready"]')),
    );
    act(() => {
      host2.querySelector<HTMLButtonElement>(".btn-send-explicit")!.click();
    });
    await waitFor(() => onSendFileOnly.mock.calls.length === 1);
    expect(onSendFileOnly.mock.calls[0][0].attachment_ids).toHaveLength(1);
    unmountCurrent();

    // 3. ReplyDraftCard: attachment-only reply with empty body text.
    const onSendReply = vi.fn().mockResolvedValue({
      provider_message_id: "sent-reply-att",
      provider_thread_id: "thr-orig-1",
      sent_at: "2026-12-15T20:02:00Z",
    });
    const host3 = mount(
      <ReplyDraftCard
        demoMode
        sendDelaySeconds={0}
        accounts={TEST_ACCOUNTS}
        accountId="acc-1"
        threadId="thr-orig-1"
        subject="Q4 Review"
        to={[{ email: "maya@example.com" }]}
        initialMode="reply"
        initialBody=""
        message={FORWARD_MESSAGE}
        onSend={onSendReply}
      />,
    );
    const replyFileInput = host3.querySelector<HTMLInputElement>(
      '[data-testid="composer-file-input"]',
    )!;
    setFileInputFiles(replyFileInput, [
      new File(["notes"], "notes.txt", { type: "text/plain" }),
    ]);
    await waitFor(() =>
      Boolean(host3.querySelector('[data-attachment-status="ready"]')),
    );
    act(() => {
      host3.querySelector<HTMLButtonElement>(".btn-send-explicit")!.click();
    });
    await waitFor(() => onSendReply.mock.calls.length === 1);
    expect(onSendReply.mock.calls[0][0].attachment_ids).toHaveLength(1);
  });

  it("releases SQLite draft attachments on direct confirmed send (sendDelaySeconds=0) but keeps them alive for queued sends (AC 49)", async () => {
    const releaseSpy = vi.fn(
      browserFallbackDraftAttachmentApi.releaseDraftAttachments,
    );
    const mockApi: DraftAttachmentApi = {
      ...browserFallbackDraftAttachmentApi,
      releaseDraftAttachments: releaseSpy,
    };

    // 1. Direct confirmed send in ComposeModal (sendDelaySeconds=0) -> releases remote refs.
    const onSendDirect = vi.fn().mockResolvedValue({
      provider_message_id: "sent-direct-1",
      provider_thread_id: "thr-direct-1",
      sent_at: "2026-12-15T20:05:00Z",
    });
    const host1 = mount(
      <ComposeModal
        isOpen
        demoMode
        sendDelaySeconds={0}
        attachmentApi={mockApi}
        accounts={TEST_ACCOUNTS}
        initialAccountId="acc-1"
        initialTo="sam@example.com"
        initialSubject="Direct send"
        initialBody="See attached."
        onSend={onSendDirect}
      />,
    );
    setFileInputFiles(
      host1.querySelector<HTMLInputElement>('[data-testid="composer-file-input"]')!,
      [new File(["direct"], "direct.txt", { type: "text/plain" })],
    );
    await waitFor(() =>
      Boolean(host1.querySelector('[data-attachment-status="ready"]')),
    );
    act(() => {
      host1.querySelector<HTMLButtonElement>(".btn-send-explicit")!.click();
    });
    await waitFor(() => onSendDirect.mock.calls.length === 1);
    await waitFor(() => releaseSpy.mock.calls.length === 1);
    unmountCurrent();

    // 2. Queued send in ComposeModal (sendDelaySeconds=5) -> keeps refs alive for Undo Send.
    releaseSpy.mockClear();
    const onQueueSend = vi.fn().mockResolvedValue({
      id: "queue-1",
      status: "queued" as const,
      send_at: "2026-12-15T20:06:00Z",
      remaining_ms: 5000,
    });
    const host2 = mount(
      <ComposeModal
        isOpen
        demoMode
        sendDelaySeconds={5}
        attachmentApi={mockApi}
        accounts={TEST_ACCOUNTS}
        initialAccountId="acc-1"
        initialTo="sam@example.com"
        initialSubject="Queued send"
        initialBody="See attached."
        onQueueSend={onQueueSend}
      />,
    );
    setFileInputFiles(
      host2.querySelector<HTMLInputElement>('[data-testid="composer-file-input"]')!,
      [new File(["queued"], "queued.txt", { type: "text/plain" })],
    );
    await waitFor(() =>
      Boolean(host2.querySelector('[data-attachment-status="ready"]')),
    );
    act(() => {
      host2.querySelector<HTMLButtonElement>(".btn-send-explicit")!.click();
    });
    await waitFor(() => onQueueSend.mock.calls.length === 1);
    expect(releaseSpy).not.toHaveBeenCalled();
    unmountCurrent();

    // 3. Direct confirmed send in ReplyDraftCard (sendDelaySeconds=0) -> releases remote refs.
    releaseSpy.mockClear();
    const onSendReplyDirect = vi.fn().mockResolvedValue({
      provider_message_id: "sent-reply-direct-1",
      provider_thread_id: "thr-orig-1",
      sent_at: "2026-12-15T20:07:00Z",
    });
    const host3 = mount(
      <ReplyDraftCard
        demoMode
        sendDelaySeconds={0}
        attachmentApi={mockApi}
        accounts={TEST_ACCOUNTS}
        accountId="acc-1"
        threadId="thr-orig-1"
        subject="Q4 Review"
        to={[{ email: "maya@example.com" }]}
        initialMode="reply"
        initialBody="Replying with file."
        message={FORWARD_MESSAGE}
        onSend={onSendReplyDirect}
      />,
    );
    setFileInputFiles(
      host3.querySelector<HTMLInputElement>('[data-testid="composer-file-input"]')!,
      [new File(["reply-direct"], "reply-direct.txt", { type: "text/plain" })],
    );
    await waitFor(() =>
      Boolean(host3.querySelector('[data-attachment-status="ready"]')),
    );
    act(() => {
      host3.querySelector<HTMLButtonElement>(".btn-send-explicit")!.click();
    });
    await waitFor(() => onSendReplyDirect.mock.calls.length === 1);
    await waitFor(() => releaseSpy.mock.calls.length === 1);
  });

  it("prunes stale inline image entries and SQLite rows when range-deleted or cut from the editor (AC 49, 92)", async () => {
    const removeSpy = vi.fn(
      browserFallbackDraftAttachmentApi.removeDraftAttachment,
    );
    const mockApi: DraftAttachmentApi = {
      ...browserFallbackDraftAttachmentApi,
      removeDraftAttachment: removeSpy,
    };
    const onSend = vi.fn().mockResolvedValue({
      provider_message_id: "sent-after-cut",
      provider_thread_id: "thr-after-cut",
      sent_at: "2026-12-15T20:10:00Z",
    });

    const host = mount(
      <ComposeModal
        isOpen
        demoMode
        sendDelaySeconds={0}
        attachmentApi={mockApi}
        accounts={TEST_ACCOUNTS}
        initialAccountId="acc-1"
        initialTo="sam@example.com"
        initialSubject="Cut inline image"
        initialBody="Before image"
        onSend={onSend}
      />,
    );

    const imageInput = host.querySelector<HTMLInputElement>(
      '[data-testid="composer-image-input"]',
    )!;
    const pngFile = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "cut-me.png", {
      type: "image/png",
    });
    setFileInputFiles(imageInput, [pngFile]);

    const editorEl = host.querySelector<HTMLElement>(".ProseMirror")!;
    await waitFor(
      () =>
        Boolean(host.querySelector('[data-inline-image-status="ready"]')) &&
        (getComposeModalEditorHandle(editorEl)?.getInlineImageIds().length ?? 0) === 1,
    );
    const insertedId = getComposeModalEditorHandle(editorEl)!.getInlineImageIds()[0];
    expect(insertedId).toBeTruthy();

    // Simulate Cmd+A + Backspace / cut replacing the editor document with plain text (no image).
    await act(async () => {
      getComposeModalEditorHandle(editorEl)!.replaceWithPlainText(
        "Plain text after deleting image",
      );
    });

    await waitFor(() => removeSpy.mock.calls.length === 1);
    expect(removeSpy).toHaveBeenCalledWith(
      "acc-1",
      expect.any(String),
      insertedId,
    );

    // Send must NOT include the deleted inline image ID in attachment_ids.
    act(() => {
      host.querySelector<HTMLButtonElement>(".btn-send-explicit")!.click();
    });
    await waitFor(() => onSend.mock.calls.length === 1);
    expect(onSend.mock.calls[0][0].attachment_ids ?? []).toEqual([]);
  });
});
