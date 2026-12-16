// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrivacyBadge } from "../../../contracts/types";
import { RichTextEditor, type RichTextEditorHandle } from "../RichTextEditor";
import { prepareOutgoingBody } from "../composeHtml";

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
  if (!el) throw new Error("Missing .ProseMirror element");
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

beforeEach(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("Compose v1 Editor Suite (AC 1–15, 17, 21, 30, 34, 36)", () => {
  it("AC 1–4: renders inline ghost hint after ghost text, handles Tab/Esc, and suppresses ghost during selection, Ask AI, diff, and offline", async () => {
    const editorRef = createRef<RichTextEditorHandle>();
    const onAcceptGhost = vi.fn();
    const onDismissGhost = vi.fn();

    await act(async () => {
      root.render(
        <RichTextEditor
          ref={editorRef}
          ariaLabel="Reply body"
          initialText="Hi Maya,"
          ghostText=" yes, 150ms holds."
          onAcceptGhost={onAcceptGhost}
          onDismissGhost={onDismissGhost}
        />,
      );
    });

    await act(async () => {
      editorRef.current!.focus("end");
    });

    // Inline ghost + inline hint (no old floating .ghost-hint-pill)
    expect(container.querySelector(".ghost-hint-pill")).toBeNull();
    const ghostEl = container.querySelector(".ghost-editor-text");
    const hintEl = container.querySelector(".ghost-hint-inline");
    expect(ghostEl?.textContent).toBe(" yes, 150ms holds.");
    expect(hintEl?.textContent).toContain("Tab");
    expect(hintEl?.textContent).toContain("accept");
    expect(hintEl?.textContent).toContain("Esc");
    expect(hintEl?.textContent).toContain("dismiss");

    // Tab accepts, Esc dismisses
    await dispatchKey(getEditorEl(), { key: "Tab" });
    expect(onAcceptGhost).toHaveBeenCalledTimes(1);
    await dispatchKey(getEditorEl(), { key: "Escape" });
    expect(onDismissGhost).toHaveBeenCalledTimes(1);

    // Suppressed when selection is non-empty
    await act(async () => {
      editorRef.current!.setSelectionRange(0, 7);
    });
    expect(container.querySelector(".ghost-editor-text")).toBeNull();
    expect(container.querySelector(".ghost-hint-inline")).toBeNull();

    // Restored on collapsed caret
    await act(async () => {
      editorRef.current!.setSelectionRange(8, 8);
    });
    expect(container.querySelector(".ghost-editor-text")).toBeTruthy();

    // Suppressed when Ask AI bar is open
    await dispatchKey(getEditorEl(), { key: "j", metaKey: true });
    expect(container.querySelector('[data-testid="ask-ai-bar"]')).toBeTruthy();
    expect(container.querySelector(".ghost-editor-text")).toBeNull();

    // Close Ask AI bar -> ghost returns
    await dispatchKey(
      container.querySelector<HTMLInputElement>(".ask-ai-input")!,
      { key: "Escape" },
    );
    expect(container.querySelector(".ghost-editor-text")).toBeTruthy();

    // Suppressed when offline
    await act(async () => {
      root.render(
        <RichTextEditor
          ref={editorRef}
          ariaLabel="Reply body"
          initialText="Hi Maya,"
          ghostText=" yes, 150ms holds."
          aiOffline
          onAcceptGhost={onAcceptGhost}
          onDismissGhost={onDismissGhost}
        />,
      );
    });
    expect(container.querySelector(".ghost-editor-text")).toBeNull();
    onAcceptGhost.mockClear();
    await dispatchKey(getEditorEl(), { key: "Tab" });
    expect(onAcceptGhost).not.toHaveBeenCalled();
  });

  it("AC 5–7, 25, 36: SelectionToolbar shows all groups on selection, supports Option+F10 + arrow keys, disables AI when offline, and toggles inline code (Cmd+E) and code block (Opt+Cmd+C)", async () => {
    const editorRef = createRef<RichTextEditorHandle>();
    const onRunAiAction = vi.fn().mockResolvedValue({
      text: "shorter",
      requestId: "req-1",
    });

    await act(async () => {
      root.render(
        <RichTextEditor
          ref={editorRef}
          ariaLabel="Message body"
          initialText="Check wal_autocheckpoint latency."
          privacyBadge={LOCAL_PRIVACY_BADGE}
          onRunAiAction={onRunAiAction}
        />,
      );
    });

    const el = getEditorEl();
    expect(container.querySelector('[data-testid="selection-toolbar"]')).toBeNull();
    expect(container.querySelector('[data-testid="editor-hint-row"]')).toBeTruthy();

    // Select "wal_autocheckpoint"
    await act(async () => {
      editorRef.current!.focus();
      editorRef.current!.setSelectionRange(6, 24);
    });

    const toolbar = container.querySelector('[data-testid="selection-toolbar"]');
    expect(toolbar).toBeTruthy();
    expect(container.querySelector('[data-testid="editor-hint-row"]')).toBeNull();

    // Verify AI action buttons exist
    expect(container.querySelector('[data-ai-action="shorten"]')?.textContent).toBe("Shorten");
    expect(container.querySelector('[data-ai-action="friendlier"]')?.textContent).toBe("Friendlier");
    expect(container.querySelector('[data-ai-action="grammar"]')?.textContent).toBe("Fix grammar");
    expect(container.querySelector('[data-ai-action="custom"]')?.textContent).toBe("Custom…");

    // Keyboard reachability via Option+F10 + ArrowRight + Escape (NOT Tab)
    const boldBtn = container.querySelector<HTMLButtonElement>('button[data-format="bold"]')!;
    const italicBtn = container.querySelector<HTMLButtonElement>('button[data-format="italic"]')!;
    expect(boldBtn.tabIndex).toBe(-1);

    await dispatchKey(el, { key: "F10", altKey: true });
    expect(document.activeElement).toBe(boldBtn);

    await dispatchKey(boldBtn, { key: "ArrowRight" });
    expect(document.activeElement).toBe(italicBtn);

    await dispatchKey(italicBtn, { key: "Escape" });
    expect(document.activeElement).toBe(el);

    // Cmd+E toggles inline code
    await dispatchKey(el, { key: "e", metaKey: true });
    expect(editorRef.current!.getHtml()).toContain("<code>wal_autocheckpoint</code>");
    expect(
      container
        .querySelector('button[data-format="code"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");

    // Opt+Cmd+C toggles code block (including macOS 'ç' + KeyC)
    await act(async () => {
      editorRef.current!.setSelectionRange(0, 0);
    });
    await dispatchKey(el, {
      key: "ç",
      code: "KeyC",
      metaKey: true,
      altKey: true,
    });
    const codeBlockHtml = editorRef.current!.getHtml();
    expect(codeBlockHtml).toContain("<pre><code>");

    // Survives outgoing send preparation
    const outgoing = prepareOutgoingBody({ editorHtml: codeBlockHtml });
    expect(outgoing.bodyHtml).toContain("<pre><code>");
    expect(outgoing.bodyText).toContain("wal_autocheckpoint");

    // Offline disables AI actions on SelectionToolbar while formatting remains enabled
    await act(async () => {
      root.render(
        <RichTextEditor
          ref={editorRef}
          ariaLabel="Message body"
          initialText="Check wal_autocheckpoint latency."
          aiOffline
          onRunAiAction={onRunAiAction}
        />,
      );
    });
    await act(async () => {
      editorRef.current!.setSelectionRange(0, 5);
    });
    expect(
      container.querySelector<HTMLButtonElement>('[data-ai-action="shorten"]')?.disabled,
    ).toBe(true);
    expect(
      container.querySelector<HTMLButtonElement>('button[data-format="bold"]')?.disabled,
    ).toBe(false);
  });

  it("AC 8: SlashMenu triggers at line start or after space, ignores URLs/mid-word, filters live, supports arrow/Enter/Tab/Esc, and strips /query", async () => {
    const editorRef = createRef<RichTextEditorHandle>();
    const onInsertSignature = vi.fn();

    await act(async () => {
      root.render(
        <RichTextEditor
          ref={editorRef}
          ariaLabel="Reply body"
          initialText=""
          showSummarizeCommand
          onInsertSignature={onInsertSignature}
        />,
      );
    });

    const el = getEditorEl();

    // URL slash must NOT open slash menu
    await act(async () => {
      editorRef.current!.focus();
      editorRef.current!.insertPlainText("https://example.com/");
    });
    expect(document.querySelector('[data-testid="slash-menu"]')).toBeNull();

    // Mid-word slash must NOT open slash menu
    await act(async () => {
      editorRef.current!.replaceWithPlainText("foo/bar");
    });
    expect(document.querySelector('[data-testid="slash-menu"]')).toBeNull();

    // Typing "/" at line start opens SlashMenu with AI, Format, Insert groups
    await act(async () => {
      editorRef.current!.replaceWithPlainText("/");
    });
    const menu = document.querySelector('[data-testid="slash-menu"]');
    expect(menu).toBeTruthy();
    expect(menu?.querySelector('[data-slash-group="AI"]')).toBeTruthy();
    expect(menu?.querySelector('[data-slash-group="Format"]')).toBeTruthy();
    expect(menu?.querySelector('[data-slash-group="Insert"]')).toBeTruthy();
    expect(menu?.querySelector('[data-slash-id="summarize"]')).toBeTruthy();

    // Attach file and Insert image… are enabled in Phase 2
    const attachBtn = menu?.querySelector<HTMLButtonElement>(
      '[data-slash-id="attach"]',
    );
    expect(attachBtn?.disabled).toBe(false);
    expect(attachBtn?.getAttribute("title")).toMatch(/Attach file/);
    const insertImgBtn = menu?.querySelector<HTMLButtonElement>(
      '[data-slash-id="insertImage"]',
    );
    expect(insertImgBtn?.disabled).toBe(false);
    expect(insertImgBtn?.textContent).toContain("Insert image…");

    // Esc closes SlashMenu keeping "/" in editor
    await dispatchKey(el, { key: "Escape" });
    expect(document.querySelector('[data-testid="slash-menu"]')).toBeNull();
    expect(editorRef.current!.getPlainText()).toBe("/");

    // Typing "/cod" after a space filters to Code block, Enter picks & strips "/cod"
    await act(async () => {
      editorRef.current!.replaceWithPlainText("Hello /cod");
    });
    expect(document.querySelector('[data-testid="slash-menu"]')).toBeTruthy();
    expect(
      document.querySelectorAll('[data-testid="slash-menu"] [role="option"]'),
    ).toHaveLength(1);
    expect(document.querySelector('[data-slash-id="codeBlock"]')).toBeTruthy();

    await dispatchKey(el, { key: "Enter" });
    expect(document.querySelector('[data-testid="slash-menu"]')).toBeNull();
    expect(editorRef.current!.getHtml()).toContain("<pre><code>");
    expect(editorRef.current!.getPlainText()).not.toContain("/cod");

    // Filtering to signature and picking with Tab invokes onInsertSignature and strips "/sig"
    await act(async () => {
      editorRef.current!.setContentFromPlainText("/sig");
      editorRef.current!.focus("end");
    });
    // Trigger slash sync via insertPlainText
    await act(async () => {
      editorRef.current!.replaceWithPlainText("/sig");
    });
    expect(document.querySelector('[data-slash-id="signature"]')).toBeTruthy();
    await dispatchKey(el, { key: "Tab" });
    expect(onInsertSignature).toHaveBeenCalledTimes(1);
    expect(editorRef.current!.getPlainText()).toBe("");
  });

  it("AC 9–10: Cmd+J opens AskAiBar with exact scope labels, Esc returns focus, and empty-body draft reviews with Keep / Discard / Try again", async () => {
    const editorRef = createRef<RichTextEditorHandle>();
    const onAiEditAccepted = vi.fn();
    let resolveDraft!: (v: { text: string; requestId: string } | null) => void;
    const onRunAiAction = vi.fn(
      () =>
        new Promise<{ text: string; requestId: string } | null>((resolve) => {
          resolveDraft = resolve;
        }),
    );

    await act(async () => {
      root.render(
        <RichTextEditor
          ref={editorRef}
          ariaLabel="Message body"
          initialText=""
          privacyBadge={LOCAL_PRIVACY_BADGE}
          onRunAiAction={onRunAiAction}
          onAiEditAccepted={onAiEditAccepted}
        />,
      );
    });

    const el = getEditorEl();
    await act(async () => {
      editorRef.current!.focus();
    });

    // Empty body -> scope "New text"
    await dispatchKey(el, { key: "j", metaKey: true });
    expect(container.querySelector('[data-testid="ask-ai-scope"]')?.textContent).toBe(
      "New text",
    );

    // Esc closes and returns focus to editor
    const askInput = container.querySelector<HTMLInputElement>(".ask-ai-input")!;
    await dispatchKey(askInput, { key: "Escape" });
    expect(container.querySelector('[data-testid="ask-ai-bar"]')).toBeNull();
    expect(document.activeElement).toBe(el);

    // Reopen Ask AI on empty body and submit prompt
    await dispatchKey(el, { key: "j", metaKey: true });
    const input2 = container.querySelector<HTMLInputElement>(".ask-ai-input")!;
    await setInputValue(input2, "Confirm 150ms target");
    await dispatchKey(input2, { key: "Enter" });

    // Streaming phase
    expect(container.querySelector('[data-testid="inline-diff-bar"]')).toBeTruthy();
    expect(
      container.querySelector('[data-testid="inline-diff-bar"]')?.textContent,
    ).toContain("Drafting…");
    expect(container.querySelector('[data-testid="diff-stop-btn"]')).toBeTruthy();

    // Resolve AI draft -> Review phase with Try again, Discard Esc, Keep ↵
    await act(async () => {
      resolveDraft({
        text: "Hi Maya,\n\nYes, the 150ms target holds.",
        requestId: "req-draft-1",
      });
    });

    const bar = container.querySelector('[data-testid="inline-diff-bar"]')!;
    expect(bar.textContent).toContain("Try again");
    expect(bar.textContent).toContain("Discard");
    expect(bar.textContent).toContain("Keep");
    expect(editorRef.current!.getPlainText()).toContain("150ms target holds");

    // While diff/draft review is active, getCleanHtml returns original empty HTML (AC 30)
    expect(editorRef.current!.getCleanHtml()).toBe("");
    expect(editorRef.current!.getCleanPlainText()).toBe("");

    // Keep via Enter accepts draft and fires onAiEditAccepted
    await dispatchKey(el, { key: "Enter" });
    expect(container.querySelector('[data-testid="inline-diff-bar"]')).toBeNull();
    expect(editorRef.current!.getCleanPlainText()).toContain("150ms target holds");
    expect(onAiEditAccepted).toHaveBeenCalledWith("draft", expect.any(String));
  });

  it("AC 11–13, 15, 21, 30, 34: selection & whole-message inline diffs preserve manual edits and rich formatting on Accept, restore exact HTML on Reject, retry cleanly, and block Cmd+Enter while reviewing", async () => {
    const editorRef = createRef<RichTextEditorHandle>();
    const onChange = vi.fn();
    const onActiveDiffChange = vi.fn();
    const onCancelAiAction = vi.fn();
    const parentCmdEnter = vi.fn();

    let callCount = 0;
    const onRunAiAction = vi.fn(async (req) => {
      callCount += 1;
      if (req.scope === "selection") {
        return {
          text:
            callCount === 1
              ? "backfill checkpoint spike"
              : "brief backfill spike",
          requestId: `req-sel-${callCount}`,
        };
      }
      return {
        text: "Hi Maya,\n\n150ms holds cleanly.",
        requestId: `req-whole-${callCount}`,
      };
    });

    const initialHtml =
      '<p><strong>Hi Maya,</strong> WAL checkpointing spiked briefly during initial backfill. See <a href="https://example.com" rel="noopener noreferrer">metrics</a>.</p>';

    await act(async () => {
      root.render(
        <RichTextEditor
          ref={editorRef}
          ariaLabel="Reply body"
          initialHtml={initialHtml}
          privacyBadge={LOCAL_PRIVACY_BADGE}
          onRunAiAction={onRunAiAction}
          onCancelAiAction={onCancelAiAction}
          onChange={onChange}
          onActiveDiffChange={onActiveDiffChange}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              parentCmdEnter();
            }
          }}
        />,
      );
    });

    const el = getEditorEl();
    const initialRenderedHtml = editorRef.current!.getHtml();
    const fullText = editorRef.current!.getPlainText();
    const phrase = "WAL checkpointing spiked briefly during initial backfill";
    const start = fullText.indexOf(phrase);
    const end = start + phrase.length;

    await act(async () => {
      editorRef.current!.focus();
      editorRef.current!.setSelectionRange(start, end);
    });

    onChange.mockClear();

    // Click Shorten on SelectionToolbar
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-ai-action="shorten"]')!
        .click();
    });

    // Inline diff renders both .diff-del and .diff-ins
    const delEl = container.querySelector("del.diff-del");
    const insEl = container.querySelector("ins.diff-ins");
    expect(delEl?.textContent).toBe(phrase);
    expect(insEl?.textContent).toBe("backfill checkpoint spike");
    expect(editorRef.current!.isDiffActive()).toBe(true);
    expect(onActiveDiffChange).toHaveBeenCalledWith(true);

    // AC 30: getCleanHtml returns original pre-diff HTML and onChange was not called with unreviewed diff
    expect(editorRef.current!.getCleanHtml()).toBe(initialRenderedHtml);
    expect(onChange).not.toHaveBeenCalled();

    // AC 21: Cmd+Enter while reviewing does NOT send and pulses the diff bar
    const beforePulse = container
      .querySelector('[data-testid="inline-diff-bar"]')
      ?.getAttribute("data-pulse-seq");
    await dispatchKey(el, { key: "Enter", metaKey: true });
    expect(parentCmdEnter).not.toHaveBeenCalled();
    expect(editorRef.current!.isDiffActive()).toBe(true);
    const afterPulse = container
      .querySelector('[data-testid="inline-diff-bar"]')
      ?.getAttribute("data-pulse-seq");
    expect(Number(afterPulse)).toBeGreaterThan(Number(beforePulse));

    // Try again regenerates with the same action
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="diff-retry-btn"]')!
        .click();
    });
    expect(container.querySelector("ins.diff-ins")?.textContent).toBe(
      "brief backfill spike",
    );

    // Reject via Esc restores exact original HTML & rich formatting (AC 13)
    await dispatchKey(el, { key: "Escape" });
    expect(editorRef.current!.isDiffActive()).toBe(false);
    expect(container.querySelector("del.diff-del")).toBeNull();
    expect(container.querySelector("ins.diff-ins")).toBeNull();
    expect(editorRef.current!.getHtml()).toBe(initialRenderedHtml);

    // Run Shorten again, manually edit inserted text during review, then Accept with Enter (AC 13, 15)
    await act(async () => {
      editorRef.current!.setSelectionRange(start, end);
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-ai-action="shorten"]')!
        .click();
    });
    await act(async () => {
      editorRef.current!.insertPlainText(" (noted)");
    });
    expect(container.querySelector("ins.diff-ins")?.textContent).toContain(
      "(noted)",
    );

    await dispatchKey(el, { key: "Enter" });
    expect(editorRef.current!.isDiffActive()).toBe(false);
    expect(container.querySelector("del.diff-del")).toBeNull();
    expect(container.querySelector("ins.diff-ins")).toBeNull();

    const acceptedHtml = editorRef.current!.getHtml();
    expect(acceptedHtml).toContain("<strong>Hi Maya,</strong>");
    expect(acceptedHtml).toContain('href="https://example.com"');
    expect(acceptedHtml).toContain("(noted)");
    expect(onChange).toHaveBeenCalled();

    // Whole-message rewrite via Cmd+J -> scope "Whole message", renders .diff-block-del + .diff-block-ins (AC 9, 12)
    await act(async () => {
      editorRef.current!.setSelectionRange(0, 0);
    });
    await dispatchKey(el, { key: "j", metaKey: true });
    expect(container.querySelector('[data-testid="ask-ai-scope"]')?.textContent).toBe(
      "Whole message",
    );
    const wholeInput = container.querySelector<HTMLInputElement>(".ask-ai-input")!;
    await setInputValue(wholeInput, "Make it concise");
    await dispatchKey(wholeInput, { key: "Enter" });

    expect(container.querySelector(".diff-block-del")).toBeTruthy();
    expect(container.querySelector(".diff-block-ins")).toBeTruthy();
    expect(editorRef.current!.getCleanHtml()).toBe(acceptedHtml);

    // Reject restores acceptedHtml cleanly
    await dispatchKey(el, { key: "Escape" });
    expect(editorRef.current!.getHtml()).toBe(acceptedHtml);
  });

  it("AC 17 & 18 & Pending AI review: toggles collapsed quotedReply, inserts signature once at bottom with caret at start, and supports startPendingAiDraftReview", async () => {
    const editorRef = createRef<RichTextEditorHandle>();

    await act(async () => {
      root.render(
        <RichTextEditor
          ref={editorRef}
          ariaLabel="Reply body"
          initialText=""
          quotedReply={{
            attribution:
              "On Dec 14, 2026 at 4:12 PM, Maya Lin <maya@example.com> wrote:",
            bodyText: "Can you confirm whether the 150ms target holds?",
          }}
        />,
      );
    });

    // AC 17: Quoted reply collapsed behind "•••" by default
    const toggleBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="quoted-reply-toggle"]',
    )!;
    const quotedBody = container.querySelector<HTMLElement>(
      '[data-testid="quoted-reply-body"]',
    )!;
    expect(toggleBtn.textContent).toBe("•••");
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    expect(quotedBody.hidden).toBe(true);

    await act(async () => toggleBtn.click());
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
    expect(quotedBody.hidden).toBe(false);
    expect(quotedBody.textContent).toContain("150ms target holds");

    await act(async () => toggleBtn.click());
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    expect(quotedBody.hidden).toBe(true);

    // AC 18: insertSignature inserts once at bottom of empty body with caret at start
    let inserted1 = false;
    let inserted2 = false;
    await act(async () => {
      inserted1 = editorRef.current!.insertSignature(
        "<p>--<br>Alex Morgan</p>",
        "--\nAlex Morgan",
      );
      inserted2 = editorRef.current!.insertSignature(
        "<p>--<br>Alex Morgan</p>",
        "--\nAlex Morgan",
      );
    });
    expect(inserted1).toBe(true);
    expect(inserted2).toBe(false);
    expect(editorRef.current!.getPlainText()).toContain("--\nAlex Morgan");
    expect(editorRef.current!.getSelection()).toEqual({ start: 0, end: 0 });

    // Pending AI reply review mode
    await act(async () => {
      editorRef.current!.startPendingAiDraftReview(
        "Thanks Maya, 150ms holds.",
        "AI reply",
      );
    });
    expect(editorRef.current!.isDiffActive()).toBe(true);
    const bar = container.querySelector('[data-testid="inline-diff-bar"]')!;
    expect(bar.textContent).toContain("AI reply · review draft");
    expect(bar.textContent).toContain("Keep");
    expect(bar.textContent).toContain("Discard");
    expect(bar.textContent).toContain("Try again");
  });

  it("handles Stop (Esc) while streaming, slash paragraph rewrite (/shorten), and /summarize blockquote insertion", async () => {
    const editorRef = createRef<RichTextEditorHandle>();
    const onCancelAiAction = vi.fn();
    let resolvePending!: (v: { text: string; requestId: string } | null) => void;
    const onRunAiAction = vi.fn((req) => {
      if (req.action === "friendlier") {
        return new Promise<{ text: string; requestId: string } | null>(
          (resolve) => {
            resolvePending = resolve;
          },
        );
      }
      if (req.action === "shorten") {
        return Promise.resolve({
          text: "Concise paragraph.",
          requestId: "req-para-1",
        });
      }
      if (req.action === "summarize") {
        return Promise.resolve({
          text: "Maya asked about the 150ms target.",
          requestId: "req-sum-1",
        });
      }
      return Promise.resolve(null);
    });

    await act(async () => {
      root.render(
        <RichTextEditor
          ref={editorRef}
          ariaLabel="Reply body"
          initialText={
            "First paragraph.\n\nSecond verbose paragraph that can be shortened."
          }
          showSummarizeCommand
          onRunAiAction={onRunAiAction}
          onCancelAiAction={onCancelAiAction}
        />,
      );
    });

    const el = getEditorEl();

    // 1. Streaming Stop via Esc cancels request and restores cleanly without entering review
    await act(async () => {
      editorRef.current!.focus();
      editorRef.current!.setSelectionRange(0, 16);
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-ai-action="friendlier"]')!
        .click();
    });
    expect(container.querySelector('[data-testid="diff-stop-btn"]')).toBeTruthy();
    await dispatchKey(el, { key: "Escape" });
    expect(onCancelAiAction).toHaveBeenCalledTimes(1);
    expect(editorRef.current!.isDiffActive()).toBe(false);
    expect(editorRef.current!.getPlainText()).toContain("First paragraph.");
    // Late resolution after cancel is safely ignored
    await act(async () => {
      resolvePending({ text: "Late text", requestId: "req-late" });
    });
    expect(editorRef.current!.isDiffActive()).toBe(false);

    // 2. Slash /shorten on collapsed caret acts on current paragraph as inline diff
    await act(async () => {
      editorRef.current!.focus("end");
      editorRef.current!.insertPlainText(" /short");
    });
    expect(document.querySelector('[data-slash-id="shorten"]')).toBeTruthy();
    await dispatchKey(el, { key: "Enter" });
    expect(editorRef.current!.isDiffActive()).toBe(true);
    expect(container.querySelector("del.diff-del")?.textContent).toContain(
      "Second verbose paragraph",
    );
    expect(container.querySelector("ins.diff-ins")?.textContent).toBe(
      "Concise paragraph.",
    );
    await dispatchKey(el, { key: "Enter" });
    expect(editorRef.current!.getPlainText()).toContain("First paragraph.");
    expect(editorRef.current!.getPlainText()).toContain("Concise paragraph.");

    // 3. Slash /summarize inserts a blockquote with "Thread so far:"
    await act(async () => {
      editorRef.current!.focus("end");
      editorRef.current!.insertPlainText(" /sum");
    });
    expect(document.querySelector('[data-slash-id="summarize"]')).toBeTruthy();
    await dispatchKey(el, { key: "Enter" });
    expect(editorRef.current!.getHtml()).toContain("<blockquote>");
    expect(editorRef.current!.getPlainText()).toContain(
      "Thread so far: Maya asked about the 150ms target.",
    );
  });
});
