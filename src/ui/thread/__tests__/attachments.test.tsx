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
  type AttachmentProgressEvent,
  type Message,
} from "../../../contracts";
import {
  DEMO_ATTACHMENT_UNAVAILABLE_MESSAGE,
  browserFallbackCancelAttachmentDownload,
  browserFallbackListMessageAttachments,
  browserFallbackSaveMessageAttachment,
} from "../../../demoFallback";
import { AttachmentSection, formatAttachmentSize } from "../AttachmentSection";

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
    filename: "report.pdf",
    size: null,
    mime_type: null,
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
  it("formats attachment sizes accurately", () => {
    expect(formatAttachmentSize(null)).toBe("Unknown size");
    expect(formatAttachmentSize(512)).toBe("512 B");
    expect(formatAttachmentSize(2048)).toBe("2 KB");
    expect(formatAttachmentSize(1536)).toBe("1.5 KB");
    expect(formatAttachmentSize(1572864)).toBe("1.5 MB");
  });

  it("lists attachment filenames, formatted sizes, and mime types with a loading state", async () => {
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
    expect(items[0].textContent).toContain("summary.txt");
    expect(items[0].textContent).toContain("512 B");
    expect(items[0].textContent).toContain("text/plain");
    expect(items[1].textContent).toContain("report.pdf");
    expect(items[1].textContent).toContain("1.5 MB");
    expect(items[1].textContent).toContain("application/pdf");
    expect(items[2].textContent).toContain("report.pdf");
    expect(items[2].textContent).toContain("Unknown size");
    expect(container.querySelector("section")?.getAttribute("aria-busy")).toBe("false");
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
    expect(buttons).toHaveLength(2);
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
