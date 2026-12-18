// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EventCallback } from "@tauri-apps/api/event";
import {
  HEARTH_EVENTS,
  hearthApi,
  type Account,
  type AttachmentInfo,
  type AttachmentPreviewResult,
  type AttachmentProgressEvent,
  type Message,
} from "../../../contracts";
import {
  DEMO_ATTACHMENT_UNAVAILABLE_MESSAGE,
  browserFallbackCancelAttachmentDownload,
  browserFallbackListMessageAttachments,
  browserFallbackSaveMessageAttachment,
} from "../../../demoFallback";
import { dispatchZoomActionOverride } from "../../shared/zoom";
import {
  AttachmentSection,
  classifyAttachmentChip,
  formatAttachmentSize,
} from "../AttachmentSection";

const eventHandlers = new Map<string, Set<EventCallback<unknown>>>();

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, handler: EventCallback<unknown>) => {
    let set = eventHandlers.get(event);
    if (!set) {
      set = new Set();
      eventHandlers.set(event, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }),
}));

function emitAttachmentProgress(payload: AttachmentProgressEvent) {
  const handlers = eventHandlers.get(HEARTH_EVENTS.ATTACHMENT_PROGRESS);
  if (!handlers) return;
  for (const handler of handlers) {
    handler({ event: HEARTH_EVENTS.ATTACHMENT_PROGRESS, id: 1, payload });
  }
}

const account: Account = {
  id: "account",
  provider: "gmail",
  email: "test@example.test",
  created_at: "",
  updated_at: "",
};

const message = {
  id: "message",
  thread_id: "thread",
  account_id: "account",
  has_attachments: true,
} as Message;

const sampleAttachments: AttachmentInfo[] = [
  {
    part_id: "1",
    filename: "summary.txt",
    size: 512,
    mime_type: "text/plain",
  },
  {
    part_id: "2",
    filename: "report.pdf",
    size: 1572864,
    mime_type: "application/pdf",
  },
  {
    part_id: "3",
    filename: "screenshot.png",
    size: null,
    mime_type: "image/png",
  },
];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  eventHandlers.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe("AttachmentSection", () => {
  it("formats attachment sizes and classifies file-type chips accurately", () => {
    expect(formatAttachmentSize(null)).toBe("Unknown size");
    expect(formatAttachmentSize(512)).toBe("512 B");
    expect(formatAttachmentSize(2048)).toBe("2 KB");
    expect(formatAttachmentSize(1536)).toBe("1.5 KB");
    expect(formatAttachmentSize(1572864)).toBe("1.5 MB");

    expect(classifyAttachmentChip("invoice.pdf", "application/pdf")).toEqual({
      label: "PDF",
      kind: "pdf",
    });
    expect(classifyAttachmentChip("photo.png", "image/png")).toEqual({
      label: "IMG",
      kind: "img",
    });
    expect(classifyAttachmentChip("notes.md", "text/markdown")).toEqual({
      label: "TXT",
      kind: "txt",
    });
    expect(
      classifyAttachmentChip(
        "proposal.docx",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      ),
    ).toEqual({
      label: "DOC",
      kind: "doc",
    });
    expect(classifyAttachmentChip("archive.zip", "application/zip")).toEqual({
      label: "ZIP",
      kind: "zip",
    });
    expect(classifyAttachmentChip("mystery.bin", "application/octet-stream")).toEqual({
      label: "FILE",
      kind: "file",
    });
  });

  it("renders sleek Smoked Glass cards with chips, filenames, and tabular sizes", async () => {
    const listPending = deferred<AttachmentInfo[]>();
    const listSpy = vi
      .spyOn(hearthApi, "listMessageAttachments")
      .mockReturnValueOnce(listPending.promise);

    await act(async () => {
      root.render(<AttachmentSection message={message} account={account} isPreview={false} />);
    });

    expect(listSpy).toHaveBeenCalledWith("thread", "message");
    expect(container.textContent).toContain("Loading attachments");
    expect(container.querySelector("section")?.getAttribute("aria-busy")).toBe("true");

    await act(async () => {
      listPending.resolve(sampleAttachments);
    });

    const items = container.querySelectorAll(".attachment-item");
    expect(items).toHaveLength(3);
    expect(container.textContent).toContain("3 files");
    expect(items[0].querySelector(".attachment-type-chip")?.textContent).toBe("TXT");
    expect(items[0].textContent).toContain("summary.txt");
    expect(items[0].textContent).toContain("512 B");
    expect(items[1].querySelector(".attachment-type-chip")?.textContent).toBe("PDF");
    expect(items[1].textContent).toContain("report.pdf");
    expect(items[1].textContent).toContain("1.5 MB");
    expect(items[2].querySelector(".attachment-type-chip")?.textContent).toBe("IMG");
    expect(items[2].textContent).toContain("screenshot.png");
    expect(items[2].textContent).toContain("Unknown size");
    // Open in Gmail is not shown on healthy cards
    expect(container.textContent).not.toContain("Open in Gmail");
    expect(container.querySelector("section")?.getAttribute("aria-busy")).toBe("false");
  });

  it("opens inline image preview lightbox on primary card click and closes via Esc or backdrop", async () => {
    vi.spyOn(hearthApi, "listMessageAttachments").mockResolvedValueOnce(
      sampleAttachments.slice(2, 3),
    );
    const previewSpy = vi.spyOn(hearthApi, "previewMessageAttachment").mockResolvedValue({
      mode: "inline",
      inline_kind: "image",
      filename: "screenshot.png",
      mime_type: "image/png",
      size_bytes: 4096,
      data_base64: "iVBORw0KGgo=",
    });

    await act(async () => {
      root.render(<AttachmentSection message={message} account={account} isPreview={false} />);
    });

    const cardTrigger = container.querySelector(
      'button[aria-label="Open preview for screenshot.png"]',
    ) as HTMLButtonElement;
    expect(cardTrigger).not.toBeNull();

    await act(async () => {
      cardTrigger.click();
    });

    expect(previewSpy).toHaveBeenCalledWith(
      "thread",
      "message",
      "3",
      expect.any(String),
      false,
    );

    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    expect(dialog?.textContent).toContain("screenshot.png");
    expect(dialog?.textContent).toContain("4 KB");
    const img = dialog?.querySelector("img.attachment-lightbox-image") as HTMLImageElement;
    expect(img).not.toBeNull();
    expect(img.src).toBe("data:image/png;base64,iVBORw0KGgo=");

    // Escape closes the lightbox
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();

    // Re-open via trailing Preview icon button and close via backdrop click
    const eyeBtn = container.querySelector(
      'button[aria-label="Preview screenshot.png"]',
    ) as HTMLButtonElement;
    await act(async () => {
      eyeBtn.click();
    });
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();

    const backdrop = document.body.querySelector(
      ".attachment-lightbox-backdrop",
    ) as HTMLDivElement;
    await act(async () => {
      backdrop.click();
    });
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  });

  it("supports image preview zoom controls, keyboard/wheel shortcuts, small-image toggle, and app-zoom interception", async () => {
    vi.spyOn(hearthApi, "listMessageAttachments").mockResolvedValueOnce(
      sampleAttachments.slice(2, 3),
    );
    vi.spyOn(hearthApi, "previewMessageAttachment").mockResolvedValueOnce({
      mode: "inline",
      inline_kind: "image",
      filename: "screenshot.png",
      mime_type: "image/png",
      size_bytes: 4096,
      data_base64: "iVBORw0KGgo=",
    });

    await act(async () => {
      root.render(<AttachmentSection message={message} account={account} isPreview={false} />);
    });

    await act(async () => {
      (
        container.querySelector(
          'button[aria-label="Open preview for screenshot.png"]',
        ) as HTMLButtonElement
      ).click();
    });

    const stage = document.body.querySelector(".attachment-lightbox-image-stage") as HTMLDivElement;
    const img = document.body.querySelector("img.attachment-lightbox-image") as HTMLImageElement;
    Object.defineProperty(stage, "clientWidth", { value: 1000, configurable: true });
    Object.defineProperty(stage, "clientHeight", { value: 800, configurable: true });
    // Small image (400x300) already fits at 100% inside the 1000x800 stage
    Object.defineProperty(img, "naturalWidth", { value: 400, configurable: true });
    Object.defineProperty(img, "naturalHeight", { value: 300, configurable: true });
    await act(async () => {
      img.dispatchEvent(new Event("load"));
    });

    const zoomInBtn = document.body.querySelector('button[aria-label="Zoom in"]') as HTMLButtonElement;
    const zoomOutBtn = document.body.querySelector('button[aria-label="Zoom out"]') as HTMLButtonElement;
    const zoomToggleBtn = () =>
      document.body.querySelector(".attachment-lightbox-zoom-label") as HTMLButtonElement;

    expect(zoomToggleBtn().textContent).toBe("Fit");
    expect(img.dataset.zoomScale).toBe("fit");

    // Clicking a small image visibly zooms to 200% instead of being a no-op
    await act(async () => {
      img.click();
    });
    expect(zoomToggleBtn().textContent).toBe("200%");
    expect(img.style.width).toBe("800px");
    expect(img.style.height).toBe("600px");

    // Zoom in button steps 200% -> 300%
    await act(async () => {
      zoomInBtn.click();
    });
    expect(zoomToggleBtn().textContent).toBe("300%");
    expect(img.style.width).toBe("1200px");

    // Zoom out button steps 300% -> 200%
    await act(async () => {
      zoomOutBtn.click();
    });
    expect(zoomToggleBtn().textContent).toBe("200%");

    // Keyboard 0 resets to Fit
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "0", bubbles: true }));
    });
    expect(zoomToggleBtn().textContent).toBe("Fit");
    expect(img.style.width).toBe("");

    // App-level zoom override (Cmd/Ctrl+=) is intercepted and steps the image, not the window
    let intercepted = false;
    await act(async () => {
      intercepted = dispatchZoomActionOverride("in");
    });
    expect(intercepted).toBe(true);
    expect(zoomToggleBtn().textContent).toBe("125%");
    expect(img.style.width).toBe("500px");

    // Ctrl+wheel (pinch/zoom) zooms out and calls preventDefault()
    const wheelEvt = new WheelEvent("wheel", { deltaY: 120, ctrlKey: true, cancelable: true });
    await act(async () => {
      stage.dispatchEvent(wheelEvt);
    });
    expect(wheelEvt.defaultPrevented).toBe(true);
    expect(zoomToggleBtn().textContent).toBe("100%");

    // Plain + zooms in again
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "+", bubbles: true }));
    });
    expect(zoomToggleBtn().textContent).toBe("125%");

    // Large image (3000x2000) toggles from Fit -> 100%
    Object.defineProperty(img, "naturalWidth", { value: 3000, configurable: true });
    Object.defineProperty(img, "naturalHeight", { value: 2000, configurable: true });
    await act(async () => {
      img.dispatchEvent(new Event("load"));
      zoomToggleBtn().click(); // 125% -> Fit
    });
    expect(zoomToggleBtn().textContent).toBe("Fit");
    await act(async () => {
      zoomToggleBtn().click(); // Fit -> 100%
    });
    expect(zoomToggleBtn().textContent).toBe("100%");
    expect(img.style.width).toBe("3000px");

    // Close lightbox and verify override is released
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(dispatchZoomActionOverride("in")).toBe(false);
  });

  it("renders PDF inline in a Blob URL iframe and revokes the Blob URL on close", async () => {
    vi.spyOn(hearthApi, "listMessageAttachments").mockResolvedValueOnce(
      sampleAttachments.slice(1, 2),
    );
    vi.spyOn(hearthApi, "previewMessageAttachment").mockResolvedValueOnce({
      mode: "inline",
      inline_kind: "pdf",
      filename: "report.pdf",
      mime_type: "application/pdf",
      size_bytes: 1024,
      data_base64: btoa("%PDF-1.7 sample"),
    });

    const createObjectURL = vi.fn(() => "blob:hearth-test-pdf");
    const revokeObjectURL = vi.fn();
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = revokeObjectURL;

    try {
      await act(async () => {
        root.render(<AttachmentSection message={message} account={account} isPreview={false} />);
      });

      const cardTrigger = container.querySelector(
        'button[aria-label="Open preview for report.pdf"]',
      ) as HTMLButtonElement;
      await act(async () => {
        cardTrigger.click();
      });

      expect(createObjectURL).toHaveBeenCalledTimes(1);
      const iframe = document.body.querySelector(
        'iframe[title="report.pdf"]',
      ) as HTMLIFrameElement;
      expect(iframe).not.toBeNull();
      expect(iframe.getAttribute("src")).toBe("blob:hearth-test-pdf");

      const closeBtn = document.body.querySelector(
        'button[aria-label="Close preview"]',
      ) as HTMLButtonElement;
      await act(async () => {
        closeBtn.click();
      });

      expect(revokeObjectURL).toHaveBeenCalledWith("blob:hearth-test-pdf");
      expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it("renders inline text preview and supports Quick Look and Save As from the lightbox header", async () => {
    vi.spyOn(hearthApi, "listMessageAttachments").mockResolvedValueOnce(
      sampleAttachments.slice(0, 1),
    );
    const previewSpy = vi
      .spyOn(hearthApi, "previewMessageAttachment")
      .mockResolvedValueOnce({
        mode: "inline",
        inline_kind: "text",
        filename: "summary.txt",
        mime_type: "text/plain",
        size_bytes: 18,
        text_content: "Quarterly OKRs:\n- Ship preview",
      })
      .mockResolvedValueOnce({
        mode: "native_quick_look",
        filename: "summary.txt",
        mime_type: "text/plain",
        size_bytes: 18,
      });
    const saveSpy = vi
      .spyOn(hearthApi, "saveMessageAttachment")
      .mockResolvedValueOnce("saved");

    await act(async () => {
      root.render(<AttachmentSection message={message} account={account} isPreview={false} />);
    });

    await act(async () => {
      (
        container.querySelector(
          'button[aria-label="Open preview for summary.txt"]',
        ) as HTMLButtonElement
      ).click();
    });

    const pre = document.body.querySelector("pre.attachment-lightbox-text");
    expect(pre?.textContent).toBe("Quarterly OKRs:\n- Ship preview");

    const dialog = document.body.querySelector('[role="dialog"]')!;
    const quickLookBtn = Array.from(dialog.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Quick Look"),
    )!;
    await act(async () => {
      quickLookBtn.click();
    });

    expect(previewSpy).toHaveBeenNthCalledWith(
      2,
      "thread",
      "message",
      "1",
      expect.any(String),
      true,
    );
    expect(dialog.textContent).toContain("Opened in Quick Look");

    const saveAsBtn = Array.from(dialog.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Save As"),
    )!;
    await act(async () => {
      saveAsBtn.click();
    });

    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(dialog.textContent).toContain("Saved");
  });

  it("shows quiet transient Opened in Quick Look feedback for non-inline attachments", async () => {
    vi.spyOn(hearthApi, "listMessageAttachments").mockResolvedValueOnce([
      {
        part_id: "9",
        filename: "deck.pptx",
        size: 8192,
        mime_type: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      },
    ]);
    const nativeResult: AttachmentPreviewResult = {
      mode: "native_quick_look",
      filename: "deck.pptx",
      mime_type: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      size_bytes: 8192,
    };
    vi.spyOn(hearthApi, "previewMessageAttachment").mockResolvedValueOnce(nativeResult);

    await act(async () => {
      root.render(<AttachmentSection message={message} account={account} isPreview={false} />);
    });

    await act(async () => {
      (
        container.querySelector(
          'button[aria-label="Open preview for deck.pptx"]',
        ) as HTMLButtonElement
      ).click();
    });

    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(container.querySelector(".attachment-badge.quick-look")?.textContent).toBe(
      "Opened in Quick Look",
    );
    expect(container.querySelector('[aria-live="polite"]')?.textContent).toContain(
      "Opened deck.pptx in Quick Look",
    );
  });

  it("surfaces preview errors cleanly with Open in Gmail fallback", async () => {
    vi.spyOn(hearthApi, "listMessageAttachments").mockResolvedValueOnce(
      sampleAttachments.slice(0, 1),
    );
    vi.spyOn(hearthApi, "previewMessageAttachment").mockRejectedValueOnce(
      new Error("preview network timeout"),
    );

    await act(async () => {
      root.render(<AttachmentSection message={message} account={account} isPreview={false} />);
    });

    await act(async () => {
      (
        container.querySelector(
          'button[aria-label="Open preview for summary.txt"]',
        ) as HTMLButtonElement
      ).click();
    });

    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "preview network timeout",
    );
    expect(container.textContent).toContain("Open in Gmail");
  });

  it("tracks download progress phases through completion", async () => {
    vi.spyOn(hearthApi, "listMessageAttachments").mockResolvedValueOnce(
      sampleAttachments.slice(0, 1),
    );
    const savePending = deferred<"saved" | "cancelled">();
    const saveSpy = vi
      .spyOn(hearthApi, "saveMessageAttachment")
      .mockReturnValueOnce(savePending.promise);

    await act(async () => {
      root.render(<AttachmentSection message={message} account={account} isPreview={false} />);
    });

    const downloadBtn = container.querySelector(
      'button[aria-label="Download summary.txt"]',
    ) as HTMLButtonElement;
    expect(downloadBtn).not.toBeNull();

    await act(async () => {
      downloadBtn.click();
    });

    expect(saveSpy).toHaveBeenCalledTimes(1);
    const [threadId, msgId, partId, requestId] = saveSpy.mock.calls[0];
    expect(threadId).toBe("thread");
    expect(msgId).toBe("message");
    expect(partId).toBe("1");
    expect(requestId).toBeTruthy();

    expect(container.querySelector('[data-phase="preparing"]')?.textContent).toContain(
      "Preparing",
    );

    for (const [phase, expectedText] of [
      ["choose_location", "Choose save location"],
      ["downloading", "Downloading"],
      ["saving", "Saving"],
      ["saved", "Saved"],
    ] as const) {
      await act(async () => {
        emitAttachmentProgress({ request_id: requestId, phase });
      });
      expect(container.querySelector(`[data-phase="${phase}"]`)?.textContent).toContain(
        expectedText,
      );
      expect(container.querySelector('[aria-live="polite"]')?.textContent).toContain(
        expectedText,
      );
    }

    await act(async () => {
      savePending.resolve("saved");
    });

    expect(container.querySelector(".attachment-badge.saved")?.textContent).toBe("Saved");
    expect(
      container.querySelector('button[aria-label="Download summary.txt again"]'),
    ).not.toBeNull();
    expect(container.querySelector('[aria-live="polite"]')?.textContent).toContain(
      "Saved summary.txt",
    );
  });

  it("cancels an in-flight download", async () => {
    vi.spyOn(hearthApi, "listMessageAttachments").mockResolvedValueOnce(
      sampleAttachments.slice(0, 1),
    );
    const savePending = deferred<"saved" | "cancelled">();
    const saveSpy = vi
      .spyOn(hearthApi, "saveMessageAttachment")
      .mockReturnValueOnce(savePending.promise);
    const cancelSpy = vi
      .spyOn(hearthApi, "cancelAttachmentDownload")
      .mockResolvedValueOnce();

    await act(async () => {
      root.render(<AttachmentSection message={message} account={account} isPreview={false} />);
    });

    await act(async () => {
      (
        container.querySelector(
          'button[aria-label="Download summary.txt"]',
        ) as HTMLButtonElement
      ).click();
    });

    const requestId = saveSpy.mock.calls[0][3];
    const cancelBtn = container.querySelector(
      'button[aria-label="Cancel downloading summary.txt"]',
    ) as HTMLButtonElement;
    expect(cancelBtn).not.toBeNull();

    await act(async () => {
      cancelBtn.click();
    });

    expect(cancelSpy).toHaveBeenCalledWith(requestId);

    await act(async () => {
      savePending.resolve("cancelled");
    });

    expect(container.querySelector(".attachment-badge.cancelled")?.textContent).toBe(
      "Cancelled",
    );
    expect(container.querySelector('[aria-live="polite"]')?.textContent).toContain(
      "Cancelled downloading summary.txt",
    );
    expect(
      container.querySelector('button[aria-label="Download summary.txt"]'),
    ).not.toBeNull();
  });

  it("handles failed download with Retry and Open in Gmail fallback, plus duplicate filename errors", async () => {
    vi.spyOn(hearthApi, "listMessageAttachments").mockResolvedValueOnce(
      sampleAttachments.slice(0, 2),
    );
    const saveSpy = vi
      .spyOn(hearthApi, "saveMessageAttachment")
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(
        new Error("A file already exists at that location. Choose a different name."),
      )
      .mockResolvedValueOnce("saved");
    const openSpy = vi
      .spyOn(hearthApi, "openAttachmentInProvider")
      .mockResolvedValueOnce();

    await act(async () => {
      root.render(<AttachmentSection message={message} account={account} isPreview={false} />);
    });

    await act(async () => {
      (
        container.querySelector(
          'button[aria-label="Download summary.txt"]',
        ) as HTMLButtonElement
      ).click();
    });

    expect(container.querySelector('[role="alert"]')?.textContent).toContain("offline");
    const openGmailBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Open in Gmail",
    )!;
    expect(openGmailBtn).toBeDefined();

    await act(async () => {
      openGmailBtn.click();
    });
    expect(openSpy).toHaveBeenCalledWith("thread", "message");

    // Retry fails with duplicate filename error
    const retryBtn = container.querySelector(
      'button[aria-label="Retry downloading summary.txt"]',
    ) as HTMLButtonElement;
    await act(async () => {
      retryBtn.click();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "A file already exists at that location",
    );

    // Retry succeeds
    const retryBtn2 = container.querySelector(
      'button[aria-label="Retry downloading summary.txt"]',
    ) as HTMLButtonElement;
    await act(async () => {
      retryBtn2.click();
    });

    expect(saveSpy).toHaveBeenCalledTimes(3);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector(".attachment-badge.saved")?.textContent).toBe("Saved");
  });

  it("offers Retry and Open in Gmail fallback when listing fails offline", async () => {
    const listSpy = vi
      .spyOn(hearthApi, "listMessageAttachments")
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(sampleAttachments.slice(0, 1));
    const openSpy = vi
      .spyOn(hearthApi, "openAttachmentInProvider")
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce();

    await act(async () => {
      root.render(<AttachmentSection message={message} account={account} isPreview={false} />);
    });

    expect(container.querySelector('[role="alert"]')?.textContent).toContain("offline");

    const openBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Open in Gmail",
    )!;
    await act(async () => {
      openBtn.click();
    });
    expect(openSpy).toHaveBeenCalledWith("thread", "message");
    expect(container.textContent).toContain("Couldn't open Gmail");

    await act(async () => {
      openBtn.click();
    });
    expect(openSpy).toHaveBeenCalledTimes(2);

    const retryListBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Retry",
    )!;
    await act(async () => {
      retryListBtn.click();
    });

    expect(listSpy).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("summary.txt");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("shows honest unavailable messaging for demo mode, preview, unknown, and non-Gmail accounts", async () => {
    await expect(browserFallbackListMessageAttachments("t", "m")).rejects.toThrow(
      DEMO_ATTACHMENT_UNAVAILABLE_MESSAGE,
    );
    await expect(
      browserFallbackSaveMessageAttachment("t", "m", "1", "req-1"),
    ).rejects.toThrow(DEMO_ATTACHMENT_UNAVAILABLE_MESSAGE);
    await expect(browserFallbackCancelAttachmentDownload("req-1")).resolves.toBeUndefined();

    const listSpy = vi
      .spyOn(hearthApi, "listMessageAttachments")
      .mockRejectedValueOnce(new Error(DEMO_ATTACHMENT_UNAVAILABLE_MESSAGE));

    await act(async () => {
      root.render(<AttachmentSection message={message} account={account} isPreview={false} />);
    });

    expect(container.textContent).toContain("Attachments are unavailable in demo mode.");
    expect(container.querySelector("button")).toBeNull();
    expect(listSpy).toHaveBeenCalledTimes(1);

    for (const [acct, preview, expected] of [
      [account, true, "conversation preview"],
      [null, false, "unavailable for this message account"],
      [{ ...account, provider: "outlook" as const }, false, "aren't available for this provider"],
    ] as const) {
      await act(async () => {
        root.render(<AttachmentSection message={message} account={acct} isPreview={preview} />);
      });
      expect(container.querySelector("button")).toBeNull();
      expect(container.textContent).toContain(expected);
    }
    expect(listSpy).toHaveBeenCalledTimes(1);
  });

  it("supports keyboard focus navigation and aria-live announcements without focus traps", async () => {
    vi.spyOn(hearthApi, "listMessageAttachments").mockResolvedValueOnce(
      sampleAttachments.slice(0, 2),
    );

    await act(async () => {
      root.render(<AttachmentSection message={message} account={account} isPreview={false} />);
    });

    const buttons = Array.from(container.querySelectorAll("button"));
    // Each attachment card exposes card-main preview trigger + Preview icon + Download icon
    expect(buttons).toHaveLength(6);
    for (const button of buttons) {
      expect(button.type).toBe("button");
      expect(button.tabIndex).toBeGreaterThanOrEqual(0);
      button.focus();
      expect(document.activeElement).toBe(button);
    }
    expect(container.querySelector('[aria-live="polite"]')?.textContent).toContain(
      "2 attachments available",
    );
  });
});
