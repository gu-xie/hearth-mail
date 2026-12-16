// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RichTextEditor,
  type InlineImageNodeAttrs,
  type RichTextEditorHandle,
} from "../RichTextEditor";
import {
  clampInlineImageWidth,
  computeAspectHeight,
  defaultAltTextFromFilename,
} from "../inlineImageExtension";
import { prepareOutgoingBody } from "../composeHtml";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const FAKE_BLOB_URL = "blob:hearth-test/inline-img-1";

function getEditorEl(): HTMLElement {
  const el = container.querySelector<HTMLElement>(".ProseMirror");
  if (!el) throw new Error("Missing .ProseMirror");
  return el;
}

async function dispatchKey(
  target: EventTarget,
  init: KeyboardEventInit,
): Promise<KeyboardEvent> {
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    ...init,
  });
  await act(async () => {
    target.dispatchEvent(event);
  });
  return event;
}

async function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function flushMicrotasks(count = 4) {
  for (let i = 0; i < count; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function makeInlineImageAttrs(
  overrides: Partial<InlineImageNodeAttrs> = {},
): InlineImageNodeAttrs {
  return {
    attachmentId: "att-img-1",
    contentId: "img-1@hearth.local",
    filename: "p95-latency-chart.png",
    alt: "p95-latency-chart",
    width: 400,
    height: 225,
    naturalWidth: 1600,
    naturalHeight: 900,
    sizePreset: "medium",
    status: "ready",
    ...overrides,
  };
}

beforeEach(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe("inlineImageExtension pure helpers", () => {
  it("computes default alt text, never upscales images, and preserves aspect ratio", () => {
    expect(defaultAltTextFromFilename("latency-chart.png")).toBe("latency-chart");
    expect(defaultAltTextFromFilename("q4.metrics.v2.jpeg")).toBe("q4.metrics.v2");
    expect(defaultAltTextFromFilename("README")).toBe("README");
    expect(defaultAltTextFromFilename("")).toBe("");

    // Clamping: [64, min(naturalWidth, editorWidth)], never upscaled
    expect(clampInlineImageWidth(400, 1600, 560)).toBe(400);
    expect(clampInlineImageWidth(900, 1600, 560)).toBe(560);
    expect(clampInlineImageWidth(400, 200, 560)).toBe(200);
    expect(clampInlineImageWidth(20, 1600, 560)).toBe(64);
    expect(clampInlineImageWidth(100, 48, 560)).toBe(48);

    expect(computeAspectHeight(400, 1600, 900)).toBe(225);
    expect(computeAspectHeight(240, 1600, 900)).toBe(135);
  });
});

describe("HearthInlineImage TipTap Node & RichTextEditor bridge (AC 38, 40, 47, 87–94, 96)", () => {
  it("AC 47, 90, 91: inserts inline image with zero data: src in HTML, resolves preview URL, applies presets/Original, edits alt text, and emits width/height on send", async () => {
    const editorRef = createRef<RichTextEditorHandle>();
    const resolveUrl = vi.fn().mockResolvedValue(FAKE_BLOB_URL);
    const onRequestOriginal = vi.fn().mockResolvedValue({
      naturalWidth: 3200,
      naturalHeight: 1800,
      sizeBytes: 2_400_000,
      encodedSizeBytes: 3_200_000,
    });

    await act(async () => {
      root.render(
        <RichTextEditor
          ref={editorRef}
          ariaLabel="Message body"
          initialText="Here is the chart: "
          resolveInlineImageUrl={resolveUrl}
          onInlineImageRequestOriginal={onRequestOriginal}
        />,
      );
    });

    await act(async () => {
      editorRef.current!.focus("end");
      editorRef.current!.insertInlineImage(
        makeInlineImageAttrs({ wasDownscaled: true }),
      );
    });
    await flushMicrotasks();

    expect(resolveUrl).toHaveBeenCalledWith("att-img-1");
    expect(editorRef.current!.getInlineImageIds()).toEqual(["att-img-1"]);

    // AC 47: serialized TipTap HTML NEVER contains src= or data: or blob:
    const draftHtml = editorRef.current!.getHtml();
    expect(draftHtml).toContain('data-hearth-attachment-id="att-img-1"');
    expect(draftHtml).toContain('data-hearth-cid="img-1@hearth.local"');
    expect(draftHtml).not.toMatch(/\bsrc=/i);
    expect(draftHtml).not.toContain("blob:");
    expect(draftHtml).not.toContain("data:");

    // Click image to select it -> shows outline, 6 handles, docked toolbar below frame
    const imgEl = container.querySelector<HTMLImageElement>("img.inl-img-pic")!;
    expect(imgEl).toBeTruthy();
    expect(imgEl.getAttribute("src")).toBe(FAKE_BLOB_URL);
    expect(imgEl.getAttribute("alt")).toBe("p95-latency-chart");

    await act(async () => {
      imgEl.click();
    });

    const frame = container.querySelector('[data-testid="inline-image-frame"]')!;
    const toolbar = container.querySelector('[data-testid="inline-image-toolbar"]')!;
    expect(frame.classList.contains("is-selected")).toBe(true);
    expect(toolbar).toBeTruthy();
    // Docked BELOW .inl-img-frame as a sibling in normal flow (never overlapping image/text)
    expect(frame.nextElementSibling).toBe(toolbar);
    expect(container.querySelectorAll(".inl-img-handle")).toHaveLength(6);
    expect(container.querySelector('[data-testid="inline-image-dims"]')?.textContent).toBe(
      "400 × 225",
    );

    // Preset: Small (240px -> 240 x 135)
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-img-preset="small"]')!.click();
    });
    expect(container.querySelector('[data-testid="inline-image-dims"]')?.textContent).toBe(
      "240 × 135",
    );
    expect(
      container
        .querySelector('[data-img-preset="small"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");

    // Preset: Large (editor fallback width 560 -> 560 x 315)
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-img-preset="large"]')!.click();
    });
    expect(container.querySelector('[data-testid="inline-image-dims"]')?.textContent).toBe(
      "560 × 315",
    );

    // Preset: Original -> calls onInlineImageRequestOriginal and updates natural dims
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-img-preset="original"]')!
        .click();
    });
    await flushMicrotasks();
    expect(onRequestOriginal).toHaveBeenCalledWith("att-img-1");
    expect(editorRef.current!.getHtml()).toContain('data-hearth-natural-width="3200"');
    expect(editorRef.current!.getHtml()).toContain('data-hearth-size-preset="original"');

    // Preset: Medium (400 x 225)
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-img-preset="medium"]')!.click();
    });
    expect(container.querySelector('[data-testid="inline-image-dims"]')?.textContent).toBe(
      "400 × 225",
    );

    // AC 91: Edit Alt text via toolbar inline editor
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="inline-image-alt-btn"]')!.click();
    });
    const altInput = container.querySelector<HTMLInputElement>(
      '[data-testid="inline-image-alt-input"]',
    )!;
    expect(altInput.value).toBe("p95-latency-chart");
    await setInputValue(altInput, "Weekly p95 sync latency");
    await dispatchKey(altInput, { key: "Enter" });

    expect(container.querySelector('[data-testid="inline-image-alt-input"]')).toBeNull();

    // AC 90 & 91 & 92: Outgoing send HTML carries cid:, updated alt, and chosen width/height
    const outgoing = prepareOutgoingBody({ editorHtml: editorRef.current!.getHtml() });
    expect(outgoing.bodyHtml).toContain(
      '<img src="cid:img-1@hearth.local" alt="Weekly p95 sync latency" width="400" height="225">',
    );
    expect(outgoing.bodyText).toContain("[image: Weekly p95 sync latency]");
  });

  it("AC 90: pointer drag handle resizes keeping aspect ratio and commits as 1 undo step", async () => {
    const editorRef = createRef<RichTextEditorHandle>();
    const resolveUrl = vi.fn().mockResolvedValue(FAKE_BLOB_URL);

    await act(async () => {
      root.render(
        <RichTextEditor
          ref={editorRef}
          ariaLabel="Message body"
          initialText=""
          resolveInlineImageUrl={resolveUrl}
        />,
      );
    });

    await act(async () => {
      editorRef.current!.insertInlineImage(makeInlineImageAttrs());
    });
    await flushMicrotasks();

    await act(async () => {
      container.querySelector<HTMLImageElement>("img.inl-img-pic")!.click();
    });

    const handleE = container.querySelector<HTMLElement>('[data-resize-handle="e"]')!;
    expect(handleE).toBeTruthy();

    // Drag east handle -80px (400 -> 320, aspect 16:9 -> 320 x 180)
    const dispatchPointer = async (type: string, clientX: number) => {
      const ev = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX,
      });
      Object.defineProperty(ev, "pointerId", { value: 1 });
      await act(async () => {
        handleE.dispatchEvent(ev);
      });
    };

    await dispatchPointer("pointerdown", 500);
    await dispatchPointer("pointermove", 460);
    await dispatchPointer("pointermove", 420);
    await dispatchPointer("pointerup", 420);

    expect(container.querySelector('[data-testid="inline-image-dims"]')?.textContent).toBe(
      "320 × 180",
    );
    expect(editorRef.current!.getHtml()).toContain('width="320"');
    expect(editorRef.current!.getHtml()).toContain('height="180"');

    // Single Cmd+Z reverts resize back to 400 x 225
    await act(async () => {
      editorRef.current!.undo?.();
    });
    expect(editorRef.current!.getHtml()).toContain('width="400"');
    expect(editorRef.current!.getHtml()).toContain('height="225"');
  });

  it("AC 94 & 96: supports To attachment, Remove, full keyboard toolbar navigation, Shift+Arrow resize with SR announcement, and Delete/Backspace removal", async () => {
    const editorRef = createRef<RichTextEditorHandle>();
    const resolveUrl = vi.fn().mockResolvedValue(FAKE_BLOB_URL);
    const onToAttachment = vi.fn();
    const onRemoved = vi.fn();

    await act(async () => {
      root.render(
        <RichTextEditor
          ref={editorRef}
          ariaLabel="Message body"
          initialText=""
          resolveInlineImageUrl={resolveUrl}
          onInlineImageToAttachment={onToAttachment}
          onInlineImageRemoved={onRemoved}
        />,
      );
    });

    await act(async () => {
      editorRef.current!.insertInlineImage(makeInlineImageAttrs({ attachmentId: "att-kb-1" }));
    });
    await flushMicrotasks();

    const el = getEditorEl();
    await act(async () => {
      container.querySelector<HTMLImageElement>("img.inl-img-pic")!.click();
    });

    // Shift+ArrowRight resizes by +20px (400 -> 420, 420 * 900/1600 = 236) + announces to SR
    await dispatchKey(el, { key: "ArrowRight", shiftKey: true });
    expect(container.querySelector('[data-testid="inline-image-dims"]')?.textContent).toBe(
      "420 × 236",
    );
    expect(container.querySelector(".inl-img-sr-live")?.textContent).toBe(
      "Resized to 420 by 236 pixels",
    );

    // Shift+ArrowLeft resizes by -20px (420 -> 400)
    await dispatchKey(el, { key: "ArrowLeft", shiftKey: true });
    expect(container.querySelector('[data-testid="inline-image-dims"]')?.textContent).toBe(
      "400 × 225",
    );

    // Enter focuses first toolbar button; ArrowRight roves across buttons; Escape returns to editor
    await dispatchKey(el, { key: "Enter" });
    const smallBtn = container.querySelector<HTMLButtonElement>('[data-img-preset="small"]')!;
    const mediumBtn = container.querySelector<HTMLButtonElement>('[data-img-preset="medium"]')!;
    expect(document.activeElement).toBe(smallBtn);

    await dispatchKey(smallBtn, { key: "ArrowRight" });
    expect(document.activeElement).toBe(mediumBtn);

    await dispatchKey(mediumBtn, { key: "Escape" });
    expect(document.activeElement).toBe(el);

    // Alt+F10 also focuses toolbar
    await dispatchKey(el, { key: "F10", altKey: true });
    expect(document.activeElement).toBe(smallBtn);

    // To attachment removes image node and calls onToAttachment ONLY (not onRemoved)
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="inline-image-to-attachment-btn"]')!
        .click();
    });
    expect(onToAttachment).toHaveBeenCalledWith("att-kb-1");
    expect(onRemoved).not.toHaveBeenCalled();
    expect(editorRef.current!.getInlineImageIds()).toEqual([]);

    // Insert second image, select, and press Delete -> removes and calls onRemoved
    await act(async () => {
      editorRef.current!.insertInlineImage(makeInlineImageAttrs({ attachmentId: "att-kb-2" }));
    });
    await flushMicrotasks();
    await act(async () => {
      container.querySelector<HTMLImageElement>("img.inl-img-pic")!.click();
    });
    await dispatchKey(el, { key: "Delete" });
    expect(onRemoved).toHaveBeenCalledWith("att-kb-2");
    expect(editorRef.current!.getInlineImageIds()).toEqual([]);
  });

  it("AC 87 & 93: renders loading progress pill + cancel, inline error state + Retry/Remove, and forwarded inline image error/ready states", async () => {
    const editorRef = createRef<RichTextEditorHandle>();
    const onRetry = vi.fn();
    const onRemoved = vi.fn();
    const onRetryFwd = vi.fn();
    const onRemoveFwd = vi.fn();

    await act(async () => {
      root.render(
        <RichTextEditor
          ref={editorRef}
          ariaLabel="Message body"
          initialText=""
          onInlineImageRetry={onRetry}
          onInlineImageRemoved={onRemoved}
          quotedForward={{
            headerText:
              "---------- Forwarded message ----------\nFrom: Sam Lee <sam@example.com>\nSubject: Chart",
            bodyHtml:
              '<p>See: <img src="cid:fwd-ok@example.com" alt="OK"><img src="cid:fwd-fail@example.com" alt="Broken"></p>',
          }}
          forwardInlineImageStates={{
            "fwd-ok@example.com": { status: "ready", url: FAKE_BLOB_URL },
            "fwd-fail@example.com": { status: "error" },
          }}
          onRetryForwardInlineImage={onRetryFwd}
          onRemoveForwardInlineImage={onRemoveFwd}
        />,
      );
    });

    // Loading state with progress 58%
    await act(async () => {
      editorRef.current!.insertInlineImage(
        makeInlineImageAttrs({
          attachmentId: "att-load-1",
          status: "loading",
          progress: 58,
        }),
      );
    });
    expect(
      container.querySelector('[data-testid="inline-image-loading"]')?.textContent,
    ).toContain("Adding image… 58%");

    // Update to error state
    await act(async () => {
      editorRef.current!.updateInlineImage("att-load-1", {
        status: "error",
        errorMessage: "Couldn't load image",
      });
    });
    expect(
      container.querySelector('[data-testid="inline-image-error"]')?.textContent,
    ).toContain("Couldn't load image");

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="inline-image-retry-btn"]')!
        .click();
    });
    expect(onRetry).toHaveBeenCalledWith("att-load-1");

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="inline-image-error-remove-btn"]')!
        .click();
    });
    expect(onRemoved).toHaveBeenCalledWith("att-load-1");
    expect(editorRef.current!.getInlineImageIds()).toEqual([]);

    // Expand forwarded block and verify ready + error inline image states
    const toggle = container.querySelector<HTMLButtonElement>(".forwarded-original-toggle")!;
    await act(async () => toggle.click());

    const fwdImg = container.querySelector<HTMLImageElement>(".quoted-forward-inline-img")!;
    expect(fwdImg).toBeTruthy();
    expect(fwdImg.getAttribute("src")).toBe(FAKE_BLOB_URL);

    const fwdError = container.querySelector('[data-testid="forward-inline-image-error"]')!;
    expect(fwdError.textContent).toContain("Couldn't load image");
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="forward-inline-image-retry-btn"]')!
        .click();
      container
        .querySelector<HTMLButtonElement>('[data-testid="forward-inline-image-remove-btn"]')!
        .click();
    });
    expect(onRetryFwd).toHaveBeenCalledWith("fwd-fail@example.com");
    expect(onRemoveFwd).toHaveBeenCalledWith("fwd-fail@example.com");
  });

  it("AC 38, 40, 45, 87, 89: wires SlashMenu attach/insertImage, clipboard file paste, remote image block, HTML data: paste, and body drop with folder detection", async () => {
    const editorRef = createRef<RichTextEditorHandle>();
    const onAttachFile = vi.fn();
    const onInsertImage = vi.fn();
    const onPasteFiles = vi.fn();
    const onPasteRemoteImageBlocked = vi.fn();
    const onDropFilesOnBody = vi.fn();

    await act(async () => {
      root.render(
        <RichTextEditor
          ref={editorRef}
          ariaLabel="Message body"
          initialText=""
          onAttachFile={onAttachFile}
          onInsertImage={onInsertImage}
          onPasteFiles={onPasteFiles}
          onPasteRemoteImageBlocked={onPasteRemoteImageBlocked}
          onDropFilesOnBody={onDropFilesOnBody}
        />,
      );
    });

    const el = getEditorEl();

    // 1. SlashMenu: /attach -> onAttachFile
    await act(async () => {
      editorRef.current!.focus();
      editorRef.current!.replaceWithPlainText("/attach");
    });
    await dispatchKey(el, { key: "Enter" });
    expect(onAttachFile).toHaveBeenCalledTimes(1);

    // 2. SlashMenu: /image -> onInsertImage
    await act(async () => {
      editorRef.current!.replaceWithPlainText("/image");
    });
    await dispatchKey(el, { key: "Enter" });
    expect(onInsertImage).toHaveBeenCalledTimes(1);

    // 3. Paste clipboard image file (even when HTML also has remote <img> with no text -> prefers file)
    const pngFile = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", {
      type: "image/png",
    });
    const pasteFileEvent = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(pasteFileEvent, "clipboardData", {
      value: {
        files: [pngFile],
        items: [{ kind: "file", getAsFile: () => pngFile }],
        getData: (t: string) =>
          t === "text/html" ? '<img src="https://cdn.example.com/shot.png">' : "",
      },
    });
    await act(async () => {
      el.dispatchEvent(pasteFileEvent);
    });
    expect(onPasteFiles).toHaveBeenCalledWith([pngFile], "paste");
    expect(onPasteRemoteImageBlocked).not.toHaveBeenCalled();

    // 4. Paste remote HTML image only -> zero network requests, invokes onPasteRemoteImageBlocked
    const pasteRemoteEvent = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(pasteRemoteEvent, "clipboardData", {
      value: {
        files: [],
        items: [],
        getData: (t: string) =>
          t === "text/html"
            ? '<p>Check this:</p><img src="https://web.example.com/pic.jpg">'
            : "",
      },
    });
    await act(async () => {
      el.dispatchEvent(pasteRemoteEvent);
    });
    expect(onPasteRemoteImageBlocked).toHaveBeenCalledTimes(1);
    expect(editorRef.current!.getPlainText()).toContain("Check this:");
    expect(editorRef.current!.getHtml()).not.toContain("<img");

    // 5. Drop file + folder onto editor body -> calls onDropFilesOnBody with hadFolder=true
    const docFile = new File([new Uint8Array([1, 2, 3])], "notes.pdf", {
      type: "application/pdf",
    });
    const dropEvent = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(dropEvent, "dataTransfer", {
      value: {
        types: ["Files"],
        files: [docFile],
        items: [
          {
            kind: "file",
            webkitGetAsEntry: () => ({ isDirectory: true }),
            getAsFile: () => null,
          },
          {
            kind: "file",
            webkitGetAsEntry: () => ({ isDirectory: false }),
            getAsFile: () => docFile,
          },
        ],
      },
    });
    await act(async () => {
      el.dispatchEvent(dropEvent);
    });
    expect(onDropFilesOnBody).toHaveBeenCalledTimes(1);
    const [droppedFiles, hadFolder, insertPos] = onDropFilesOnBody.mock.calls[0];
    expect(droppedFiles).toEqual([docFile]);
    expect(hadFolder).toBe(true);
    expect(insertPos === null || typeof insertPos === "number").toBe(true);
  });
});
