// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { AttachmentChipStrip } from "../AttachmentChipStrip";
import {
  BLOCKED_TYPE_TOOLTIP_GMAIL,
  BLOCKED_TYPE_TOOLTIP_IMAP,
  type DraftAttachmentEntry,
} from "../attachmentTypes";

function makeEntry(
  overrides: Partial<DraftAttachmentEntry> = {},
): DraftAttachmentEntry {
  return {
    localId: "att-1",
    id: "db-att-1",
    filename: "report.pdf",
    mimeType: "application/pdf",
    sizeBytes: 86 * 1024,
    encodedSizeBytes: 120 * 1024,
    inline: false,
    isImage: false,
    status: "ready",
    progress: null,
    ...overrides,
  };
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

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
});

describe("AttachmentChipStrip", () => {
  it("renders ready chips, copying chip with progress bar, and error chips with Retry and tooltips", () => {
    const onCancel = vi.fn();
    const onRemove = vi.fn();
    const onRetry = vi.fn();
    const onPreview = vi.fn();
    const onShowInBody = vi.fn();

    const chips: DraftAttachmentEntry[] = [
      makeEntry({
        localId: "c1",
        filename:
          "very-long-quarterly-architecture-sync-latency-benchmarks-final.csv",
        mimeType: "text/csv",
        sizeBytes: 86 * 1024,
      }),
      makeEntry({
        localId: "c2",
        filename: "IMG_4417.png",
        mimeType: "image/png",
        sizeBytes: 1800 * 1024,
        isImage: true,
        thumbnailUrl: "blob:demo-thumb-1",
      }),
      makeEntry({
        localId: "c3",
        filename: "latency-notes.md",
        status: "copying",
        progress: 62,
      }),
      makeEntry({
        localId: "c4",
        filename: "invoice-viewer.exe",
        status: "error",
        errorCode: "blocked_type",
        errorMessage: "Blocked file type",
        retryable: false,
      }),
      makeEntry({
        localId: "c5",
        filename: "contract-signed.pdf",
        status: "error",
        errorCode: "unreadable_file",
        errorMessage: "Couldn't read file",
        retryable: true,
      }),
    ];

    const host = mount(
      <AttachmentChipStrip
        chips={chips}
        inlineCount={0}
        totalEncodedBytes={16.3 * 1024 * 1024}
        showTotalLine
        isWarningLimit={false}
        isOverLimit={false}
        accountProvider="gmail"
        activeLightbox={null}
        lightboxQuickLookPending={false}
        lightboxQuickLookFeedback={false}
        onPreview={onPreview}
        onCloseLightbox={vi.fn()}
        onRemove={onRemove}
        onCancel={onCancel}
        onRetry={onRetry}
        onShowInBody={onShowInBody}
      />,
    );

    // Middle truncation preserves extension & keeps full name in tooltip.
    const longChip = host.querySelector('[data-testid="attach-chip-c1"]')!;
    expect(longChip.getAttribute("title")).toBe(
      "very-long-quarterly-architecture-sync-latency-benchmarks-final.csv",
    );
    expect(longChip.textContent).toContain(".csv");
    expect(longChip.textContent).toContain("…");

    // Image chip displays 18x18 thumbnail and keyboard-accessible Show in body trigger.
    const imgChip = host.querySelector('[data-testid="attach-chip-c2"]')!;
    const thumb = imgChip.querySelector("img.attach-img")!;
    expect(thumb.getAttribute("src")).toBe("blob:demo-thumb-1");
    act(() => {
      host
        .querySelector<HTMLButtonElement>('[data-testid="attach-chip-inline-c2"]')!
        .click();
    });
    expect(onShowInBody).toHaveBeenCalledWith("c2");

    // Copying chip shows progress percentage and cancel button.
    const copyChip = host.querySelector('[data-testid="attach-chip-c3"]')!;
    expect(copyChip.textContent).toContain("Copying… 62%");
    expect(
      host.querySelector('[data-testid="attach-chip-progress-bar"]'),
    ).not.toBeNull();
    act(() => {
      host
        .querySelector<HTMLButtonElement>('[data-testid="attach-chip-remove-c3"]')!
        .click();
    });
    expect(onCancel).toHaveBeenCalledWith("c3");

    // Blocked chip shows Gmail tooltip & error aria-label.
    const blockedChip = host.querySelector('[data-testid="attach-chip-c4"]')!;
    expect(blockedChip.textContent).toContain("Blocked file type");
    expect(blockedChip.getAttribute("title")).toBe(
      `invoice-viewer.exe — ${BLOCKED_TYPE_TOOLTIP_GMAIL}`,
    );
    expect(blockedChip.getAttribute("aria-label")).toBe(
      "invoice-viewer.exe, error, blocked file type",
    );

    // Unreadable chip shows Retry button.
    act(() => {
      host
        .querySelector<HTMLButtonElement>('[data-testid="attach-chip-retry-c5"]')!
        .click();
    });
    expect(onRetry).toHaveBeenCalledWith("c5");

    // Total line sits outside the 3-row scroll container.
    const totalLine = host.querySelector('[data-testid="attachment-total-line"]')!;
    const scrollContainer = host.querySelector(
      '[data-testid="attachment-chips-scroll"]',
    )!;
    expect(scrollContainer.contains(totalLine)).toBe(false);
    expect(totalLine.textContent).toContain("3 attachments · 16.3 MB of 25 MB");
  });

  it("uses IMAP tooltip copy for blocked types on IMAP accounts", () => {
    const host = mount(
      <AttachmentChipStrip
        chips={[
          makeEntry({
            localId: "c-imap",
            filename: "setup.bat",
            status: "error",
            errorCode: "blocked_type",
            errorMessage: "Blocked file type",
          }),
        ]}
        inlineCount={0}
        totalEncodedBytes={1024}
        showTotalLine={false}
        isWarningLimit={false}
        isOverLimit={false}
        accountProvider="imap"
        activeLightbox={null}
        lightboxQuickLookPending={false}
        lightboxQuickLookFeedback={false}
        onPreview={vi.fn()}
        onCloseLightbox={vi.fn()}
        onRemove={vi.fn()}
        onCancel={vi.fn()}
        onRetry={vi.fn()}
        onShowInBody={vi.fn()}
      />,
    );

    expect(
      host.querySelector('[data-testid="attach-chip-c-imap"]')?.getAttribute("title"),
    ).toBe(`setup.bat — ${BLOCKED_TYPE_TOOLTIP_IMAP}`);
  });

  it("shows amber warning above 20 MB and red error above 25 MB counting inline images separately", () => {
    const host = mount(
      <AttachmentChipStrip
        chips={[makeEntry({ localId: "c1" })]}
        inlineCount={2}
        totalEncodedBytes={21.5 * 1024 * 1024}
        showTotalLine
        isWarningLimit
        isOverLimit={false}
        activeLightbox={null}
        lightboxQuickLookPending={false}
        lightboxQuickLookFeedback={false}
        onPreview={vi.fn()}
        onCloseLightbox={vi.fn()}
        onRemove={vi.fn()}
        onCancel={vi.fn()}
        onRetry={vi.fn()}
        onShowInBody={vi.fn()}
      />,
    );

    const warnLine = host.querySelector('[data-testid="attachment-total-line"]')!;
    expect(warnLine.classList.contains("is-warn")).toBe(true);
    expect(warnLine.textContent).toContain(
      "1 attachment · 2 inline images · 21.5 MB of 25 MB",
    );

    mount(
      <AttachmentChipStrip
        chips={[makeEntry({ localId: "c1" })]}
        inlineCount={1}
        totalEncodedBytes={27.4 * 1024 * 1024}
        showTotalLine
        isWarningLimit={false}
        isOverLimit
        activeLightbox={null}
        lightboxQuickLookPending={false}
        lightboxQuickLookFeedback={false}
        onPreview={vi.fn()}
        onCloseLightbox={vi.fn()}
        onRemove={vi.fn()}
        onCancel={vi.fn()}
        onRetry={vi.fn()}
        onShowInBody={vi.fn()}
      />,
    );

    const errLine = host.querySelector('[data-testid="attachment-total-line"]')!;
    expect(errLine.classList.contains("is-error")).toBe(true);
    expect(errLine.textContent).toContain(
      "1 attachment · 1 inline image · 27.4 MB encoded of 25 MB",
    );
  });

  it("supports keyboard navigation (ArrowLeft/ArrowRight, Space preview, Delete remove, Shift+F10 context menu)", () => {
    const onPreview = vi.fn();
    const onRemove = vi.fn();
    const onShowInBody = vi.fn();
    const onFocusEditor = vi.fn();

    const host = mount(
      <AttachmentChipStrip
        chips={[
          makeEntry({ localId: "c1", filename: "a.pdf" }),
          makeEntry({
            localId: "c2",
            filename: "photo.png",
            mimeType: "image/png",
            isImage: true,
          }),
        ]}
        inlineCount={0}
        totalEncodedBytes={4096}
        showTotalLine={false}
        isWarningLimit={false}
        isOverLimit={false}
        activeLightbox={null}
        lightboxQuickLookPending={false}
        lightboxQuickLookFeedback={false}
        onPreview={onPreview}
        onCloseLightbox={vi.fn()}
        onRemove={onRemove}
        onCancel={vi.fn()}
        onRetry={vi.fn()}
        onShowInBody={onShowInBody}
        onFocusEditor={onFocusEditor}
      />,
    );

    const chip1 = host.querySelector<HTMLElement>('[data-testid="attach-chip-c1"]')!;
    const chip2 = host.querySelector<HTMLElement>('[data-testid="attach-chip-c2"]')!;

    chip1.focus();
    expect(document.activeElement).toBe(chip1);

    act(() => {
      chip1.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(chip2);

    act(() => {
      chip2.dispatchEvent(
        new KeyboardEvent("keydown", { key: " ", bubbles: true }),
      );
    });
    expect(onPreview).toHaveBeenCalledWith("c2");

    // Shift+F10 opens context menu on image chip with Show in body.
    act(() => {
      chip2.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "F10",
          shiftKey: true,
          bubbles: true,
        }),
      );
    });
    const menu = document.querySelector('[data-testid="attach-chip-context-menu"]')!;
    expect(menu).not.toBeNull();
    act(() => {
      menu.querySelector<HTMLButtonElement>("button")!.click();
    });
    expect(onShowInBody).toHaveBeenCalledWith("c2");

    act(() => {
      chip2.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(chip1);

    act(() => {
      chip1.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Delete", bubbles: true }),
      );
    });
    expect(onRemove).toHaveBeenCalledWith("c1");
  });

  it("renders shared AttachmentPreviewLightbox without Save As button for draft previews", () => {
    const onClose = vi.fn();
    mount(
      <AttachmentChipStrip
        chips={[
          makeEntry({
            localId: "c1",
            filename: "shot.png",
            mimeType: "image/png",
            isImage: true,
          }),
        ]}
        inlineCount={0}
        totalEncodedBytes={2048}
        showTotalLine={false}
        isWarningLimit={false}
        isOverLimit={false}
        activeLightbox={{
          localId: "c1",
          attachmentId: "db-att-1",
          result: {
            mode: "inline",
            inline_kind: "image",
            filename: "shot.png",
            mime_type: "image/png",
            size_bytes: 1024,
            data_base64:
              "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
          },
        }}
        lightboxQuickLookPending={false}
        lightboxQuickLookFeedback={false}
        onPreview={vi.fn()}
        onCloseLightbox={onClose}
        onRemove={vi.fn()}
        onCancel={vi.fn()}
        onRetry={vi.fn()}
        onShowInBody={vi.fn()}
      />,
    );

    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    const buttons = Array.from(dialog!.querySelectorAll("button"));
    expect(buttons.some((b) => /Save As/i.test(b.textContent ?? ""))).toBe(false);
    act(() => {
      dialog!
        .querySelector<HTMLButtonElement>('[aria-label="Close preview"]')!
        .click();
    });
    expect(onClose).toHaveBeenCalled();
  });
});
