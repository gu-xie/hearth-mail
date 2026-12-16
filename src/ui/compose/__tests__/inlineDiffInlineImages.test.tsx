// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrivacyBadge } from "../../../contracts/types";
import {
  RichTextEditor,
  type RichTextEditorHandle,
} from "../RichTextEditor";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const LOCAL_PRIVACY_BADGE: PrivacyBadge = {
  scope: "on_this_mac",
  label: "Stays on this Mac",
  host: "127.0.0.1:11434",
  leaves_device: false,
  is_cloud: false,
};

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

describe("AI Ghost, Rewrite & Inline Diff image preservation (AC 95)", () => {
  it("suppresses ghost text and text SelectionToolbar when an inline image NodeSelection is active, and skips atom image nodes in setSelectionRange", async () => {
    const editorRef = createRef<RichTextEditorHandle>();
    const onAcceptGhost = vi.fn();
    const resolveUrl = vi.fn().mockResolvedValue("blob:hearth-test/img-ghost");

    const initialHtml =
      '<p>Hello <img data-hearth-attachment-id="att-g1" data-hearth-cid="g1@hearth.local" data-hearth-filename="chart.png" alt="Chart" width="400" height="200" data-hearth-natural-width="800" data-hearth-natural-height="400" data-hearth-size-preset="medium"> world</p>';

    await act(async () => {
      root.render(
        <RichTextEditor
          ref={editorRef}
          ariaLabel="Reply body"
          initialHtml={initialHtml}
          ghostText=" — looks great!"
          resolveInlineImageUrl={resolveUrl}
          onAcceptGhost={onAcceptGhost}
        />,
      );
    });
    await flushMicrotasks();

    const el = getEditorEl();

    // Moving caret to end of plain text skips past the inline image cleanly
    await act(async () => {
      editorRef.current!.focus("end");
    });
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      " — looks great!",
    );

    // Clicking the inline image creates a NodeSelection -> suppresses BOTH ghost text AND text SelectionToolbar
    await act(async () => {
      container.querySelector<HTMLImageElement>("img.inl-img-pic")!.click();
    });
    expect(container.querySelector(".ghost-editor-text")).toBeNull();
    expect(container.querySelector('[data-testid="selection-toolbar"]')).toBeNull();
    expect(container.querySelector('[data-testid="inline-image-toolbar"]')).toBeTruthy();

    // Tab while image is selected does NOT accept suppressed ghost text
    await dispatchKey(el, { key: "Tab" });
    expect(onAcceptGhost).not.toHaveBeenCalled();

    // setSelectionRange after the image lands after the image (never behind it)
    const plainLen = editorRef.current!.getPlainText().length;
    await act(async () => {
      editorRef.current!.setSelectionRange(plainLen, plainLen);
      editorRef.current!.insertPlainText("!");
    });
    expect(editorRef.current!.getPlainText()).toBe("Hello  world!");
    expect(editorRef.current!.getInlineImageIds()).toEqual(["att-g1"]);
  });

  it("preserves standalone inline images untouched across whole-message AI rewrite (streaming, review, Accept, and Reject)", async () => {
    const editorRef = createRef<RichTextEditorHandle>();
    const resolveUrl = vi.fn().mockResolvedValue("blob:hearth-test/img-whole");
    const onRunAiAction = vi.fn().mockResolvedValue({
      text: "Hi Maya,\n\nLatency stays under 150ms. Let me know if you want to lock this.",
      requestId: "req-whole-img-1",
    });

    const initialHtml =
      "<p>Hi Maya, here is a long verbose intro about sync latency.</p>" +
      '<p><img data-hearth-attachment-id="att-chart-1" data-hearth-cid="chart-1@hearth.local" data-hearth-filename="p95.png" alt="p95 sync chart" width="400" height="225" data-hearth-natural-width="1200" data-hearth-natural-height="675" data-hearth-size-preset="medium"></p>' +
      "<p>Please let me know whether we should lock this target for the Q4 review deck.</p>";

    await act(async () => {
      root.render(
        <RichTextEditor
          ref={editorRef}
          ariaLabel="Reply body"
          initialHtml={initialHtml}
          privacyBadge={LOCAL_PRIVACY_BADGE}
          resolveInlineImageUrl={resolveUrl}
          onRunAiAction={onRunAiAction}
        />,
      );
    });
    await flushMicrotasks();

    const el = getEditorEl();
    const originalHtml = editorRef.current!.getHtml();

    // Trigger whole-message rewrite via Cmd+J
    await act(async () => {
      editorRef.current!.focus("start");
    });
    await dispatchKey(el, { key: "j", metaKey: true });
    const askInput = container.querySelector<HTMLInputElement>(".ask-ai-input")!;
    await setInputValue(askInput, "Make it concise");
    await dispatchKey(askInput, { key: "Enter" });
    await flushMicrotasks();

    // During review:
    // 1. Inline image is STILL present with exact attrs and NO diffIns mark
    expect(editorRef.current!.getInlineImageIds()).toEqual(["att-chart-1"]);
    const reviewHtml = editorRef.current!.getHtml();
    expect(reviewHtml).toContain('data-hearth-attachment-id="att-chart-1"');
    expect(reviewHtml).toContain('width="400"');
    expect(reviewHtml).toContain('height="225"');
    expect(reviewHtml).toContain('alt="p95 sync chart"');
    // Image must NOT be wrapped in <ins class="diff-ins">
    const parsedReview = new DOMParser().parseFromString(reviewHtml, "text/html");
    const reviewImg = parsedReview.body.querySelector("img")!;
    expect(reviewImg.closest("ins")).toBeNull();

    // 2. Standalone image is placed proportionally between the 2 rewritten paragraphs
    const reviewParagraphs = Array.from(parsedReview.body.querySelectorAll("p"));
    expect(reviewParagraphs).toHaveLength(3);
    expect(reviewParagraphs[0].textContent).toContain("Hi Maya");
    expect(reviewParagraphs[1].querySelector("img")).toBeTruthy();
    expect(reviewParagraphs[2].textContent).toContain("Latency stays under 150ms");

    // 3. Original block decoration (.diff-block-del) replaces <img> with [image: alt] text (no duplicated/struck image)
    const delBlock = container.querySelector(".diff-block-del")!;
    expect(delBlock.querySelector("img")).toBeNull();
    expect(delBlock.textContent).toContain("[image: p95 sync chart]");

    // 4. Reject via Esc restores exact original HTML and image attrs
    await dispatchKey(el, { key: "Escape" });
    expect(editorRef.current!.isDiffActive()).toBe(false);
    expect(editorRef.current!.getHtml()).toBe(originalHtml);
    expect(editorRef.current!.getInlineImageIds()).toEqual(["att-chart-1"]);

    // 5. Run whole-message rewrite again and Accept via Enter -> image preserved cleanly with zero diffIns
    await dispatchKey(el, { key: "j", metaKey: true });
    const askInput2 = container.querySelector<HTMLInputElement>(".ask-ai-input")!;
    await setInputValue(askInput2, "Make it concise");
    await dispatchKey(askInput2, { key: "Enter" });
    await flushMicrotasks();

    await dispatchKey(el, { key: "Enter" });
    expect(editorRef.current!.isDiffActive()).toBe(false);
    const acceptedHtml = editorRef.current!.getHtml();
    expect(acceptedHtml).not.toContain("diff-ins");
    expect(acceptedHtml).toContain('data-hearth-attachment-id="att-chart-1"');
    expect(acceptedHtml).toContain('alt="p95 sync chart"');
    expect(acceptedHtml).toContain("Latency stays under 150ms");
  });

  it("preserves inline image inside a paragraph rewrite (/shorten) and no-ops on an image-only paragraph", async () => {
    const editorRef = createRef<RichTextEditorHandle>();
    const resolveUrl = vi.fn().mockResolvedValue("blob:hearth-test/img-para");
    const onRunAiAction = vi.fn().mockResolvedValue({
      text: "Short note.",
      requestId: "req-para-img-1",
    });

    const initialHtml =
      '<p>Very verbose sentence that should be shortened <img data-hearth-attachment-id="att-inline-p" data-hearth-cid="inline-p@hearth.local" data-hearth-filename="badge.png" alt="Status badge" width="240" height="120" data-hearth-natural-width="480" data-hearth-natural-height="240" data-hearth-size-preset="small"></p>';

    await act(async () => {
      root.render(
        <RichTextEditor
          ref={editorRef}
          ariaLabel="Reply body"
          initialHtml={initialHtml}
          privacyBadge={LOCAL_PRIVACY_BADGE}
          resolveInlineImageUrl={resolveUrl}
          onRunAiAction={onRunAiAction}
        />,
      );
    });
    await flushMicrotasks();

    const el = getEditorEl();

    // Invoke /shorten on the mixed text+image paragraph
    await act(async () => {
      editorRef.current!.focus("start");
      editorRef.current!.insertPlainText("/short");
    });
    await dispatchKey(el, { key: "Enter" });
    await flushMicrotasks();

    expect(editorRef.current!.isDiffActive()).toBe(true);
    expect(editorRef.current!.getInlineImageIds()).toEqual(["att-inline-p"]);

    const reviewHtml = editorRef.current!.getHtml();
    const parsed = new DOMParser().parseFromString(reviewHtml, "text/html");
    const img = parsed.body.querySelector("img")!;
    expect(img).toBeTruthy();
    expect(img.closest("ins")).toBeNull();
    expect(img.getAttribute("data-hearth-attachment-id")).toBe("att-inline-p");

    // Accept via Enter -> keeps shortened text AND untouched inline image
    await dispatchKey(el, { key: "Enter" });
    expect(editorRef.current!.isDiffActive()).toBe(false);
    expect(editorRef.current!.getPlainText()).toContain("Short note.");
    expect(editorRef.current!.getInlineImageIds()).toEqual(["att-inline-p"]);

    // Image-only paragraph: /shorten is a safe no-op (never deletes the image)
    onRunAiAction.mockClear();
    await act(async () => {
      editorRef.current!.setContentFromHtml(
        '<p><img data-hearth-attachment-id="att-only" data-hearth-cid="only@hearth.local" alt="Solo" width="300" height="200"></p>',
      );
      editorRef.current!.focus("start");
      editorRef.current!.insertPlainText("/short");
    });
    await dispatchKey(el, { key: "Enter" });
    await flushMicrotasks();
    expect(onRunAiAction).not.toHaveBeenCalled();
    expect(editorRef.current!.getInlineImageIds()).toEqual(["att-only"]);
  });
});
