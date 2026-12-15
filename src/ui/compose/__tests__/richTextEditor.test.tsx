// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RichTextEditor, type RichTextEditorHandle } from "../RichTextEditor";
import { FORMAT_TOOLBAR_VISIBLE_KEY } from "../FormatToolbar";
import { prepareOutgoingBody } from "../composeHtml";
import {
  isEditableEventTarget,
  resolveInboxShortcut,
  resolveInboxShortcutWithChord,
} from "../../inbox/useInboxShortcuts";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function getEditorEl(): HTMLElement {
  const el = container.querySelector<HTMLElement>(".ProseMirror");
  if (!el) throw new Error("Missing .ProseMirror editor element");
  return el;
}

function getToolbarButton(format: string): HTMLButtonElement {
  const btn = container.querySelector<HTMLButtonElement>(
    `button[data-format="${format}"]`,
  );
  if (!btn) throw new Error(`Missing toolbar button data-format="${format}"`);
  return btn;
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

async function dispatchPaste(
  target: EventTarget,
  data: { html?: string; text?: string },
): Promise<Event> {
  const event = new Event("paste", {
    bubbles: true,
    cancelable: true,
  });
  Object.defineProperty(event, "clipboardData", {
    value: {
      getData(type: string) {
        if (type === "text/html") return data.html ?? "";
        if (type === "text/plain") return data.text ?? "";
        return "";
      },
    },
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

describe("RichTextEditor & FormatToolbar", () => {
  it("renders all 9 toolbar controls with tooltips, toggles formatting, updates aria-pressed, and clears formatting", async () => {
    const editorRef = createRef<RichTextEditorHandle>();
    await act(async () => {
      root.render(
        <RichTextEditor
          ref={editorRef}
          id="compose-body"
          ariaLabel="Message body"
          initialText="Hello world"
        />,
      );
    });

    const formats = [
      "bold",
      "italic",
      "underline",
      "strike",
      "link",
      "bulletList",
      "orderedList",
      "blockquote",
      "clearFormatting",
    ] as const;

    for (const fmt of formats) {
      const btn = getToolbarButton(fmt);
      expect(btn.getAttribute("title")).toBeTruthy();
      expect(btn.getAttribute("aria-pressed")).toBe("false");
    }

    // Select "Hello world"
    await act(async () => {
      editorRef.current!.focus();
      editorRef.current!.setSelectionRange(0, 11);
    });

    // Bold
    await act(async () => getToolbarButton("bold").click());
    expect(getToolbarButton("bold").getAttribute("aria-pressed")).toBe("true");
    expect(editorRef.current!.getHtml()).toContain("<strong>Hello world</strong>");

    // Italic
    await act(async () => getToolbarButton("italic").click());
    expect(getToolbarButton("italic").getAttribute("aria-pressed")).toBe("true");
    expect(editorRef.current!.getHtml()).toContain("<em>");

    // Underline
    await act(async () => getToolbarButton("underline").click());
    expect(getToolbarButton("underline").getAttribute("aria-pressed")).toBe("true");
    expect(editorRef.current!.getHtml()).toContain("<u>");

    // Strikethrough
    await act(async () => getToolbarButton("strike").click());
    expect(getToolbarButton("strike").getAttribute("aria-pressed")).toBe("true");
    expect(editorRef.current!.getHtml()).toContain("<s>");

    // Bulleted list
    await act(async () => getToolbarButton("bulletList").click());
    expect(getToolbarButton("bulletList").getAttribute("aria-pressed")).toBe("true");
    expect(editorRef.current!.getHtml()).toContain("<ul>");

    // Numbered list
    await act(async () => getToolbarButton("orderedList").click());
    expect(getToolbarButton("orderedList").getAttribute("aria-pressed")).toBe("true");
    expect(getToolbarButton("bulletList").getAttribute("aria-pressed")).toBe("false");
    expect(editorRef.current!.getHtml()).toContain("<ol>");

    // Block quote
    await act(async () => getToolbarButton("blockquote").click());
    expect(getToolbarButton("blockquote").getAttribute("aria-pressed")).toBe("true");
    expect(editorRef.current!.getHtml()).toContain("<blockquote>");

    // Clear formatting strips all marks and block wrappers
    await act(async () => {
      editorRef.current!.setSelectionRange(0, 11);
    });
    await act(async () => getToolbarButton("clearFormatting").click());
    expect(getToolbarButton("bold").getAttribute("aria-pressed")).toBe("false");
    expect(getToolbarButton("italic").getAttribute("aria-pressed")).toBe("false");
    expect(getToolbarButton("underline").getAttribute("aria-pressed")).toBe("false");
    expect(getToolbarButton("strike").getAttribute("aria-pressed")).toBe("false");
    expect(getToolbarButton("orderedList").getAttribute("aria-pressed")).toBe("false");
    expect(getToolbarButton("blockquote").getAttribute("aria-pressed")).toBe("false");
    expect(editorRef.current!.getHtml()).toBe("<p>Hello world</p>");
  });

  it("shows toolbar by default and persists hide/show toggle in localStorage", async () => {
    await act(async () => {
      root.render(<RichTextEditor ariaLabel="Message body" />);
    });

    const hideBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Hide formatting toolbar"]',
    )!;
    expect(hideBtn).toBeTruthy();
    expect(hideBtn.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelectorAll(".format-toolbar-btn")).toHaveLength(9);

    await act(async () => hideBtn.click());
    expect(localStorage.getItem(FORMAT_TOOLBAR_VISIBLE_KEY)).toBe("false");
    expect(container.querySelectorAll(".format-toolbar-btn")).toHaveLength(0);

    // Remount to confirm persistence across close/reopen/pop-out/relaunch
    await act(async () => {
      root.unmount();
      root = createRoot(container);
    });
    await act(async () => {
      root.render(<RichTextEditor ariaLabel="Message body" />);
    });
    expect(container.querySelectorAll(".format-toolbar-btn")).toHaveLength(0);
    const showBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show formatting toolbar"]',
    )!;
    expect(showBtn).toBeTruthy();
    expect(showBtn.getAttribute("aria-expanded")).toBe("false");

    await act(async () => showBtn.click());
    expect(localStorage.getItem(FORMAT_TOOLBAR_VISIBLE_KEY)).toBe("true");
    expect(container.querySelectorAll(".format-toolbar-btn")).toHaveLength(9);
  });

  it("supports keyboard shortcuts Cmd+B/I/U/K and Cmd+Shift+7/8/9 while focused in editor", async () => {
    const editorRef = createRef<RichTextEditorHandle>();
    const parentKeyDown = vi.fn();
    await act(async () => {
      root.render(
        <div onKeyDown={parentKeyDown}>
          <RichTextEditor
            ref={editorRef}
            ariaLabel="Message body"
            initialText="Format me"
          />
        </div>,
      );
    });

    const el = getEditorEl();
    await act(async () => {
      editorRef.current!.focus();
      editorRef.current!.setSelectionRange(0, 9);
    });

    await dispatchKey(el, { key: "b", metaKey: true });
    expect(editorRef.current!.getHtml()).toContain("<strong>");
    expect(getToolbarButton("bold").getAttribute("aria-pressed")).toBe("true");

    await dispatchKey(el, { key: "i", metaKey: true });
    expect(editorRef.current!.getHtml()).toContain("<em>");
    expect(getToolbarButton("italic").getAttribute("aria-pressed")).toBe("true");

    await dispatchKey(el, { key: "u", metaKey: true });
    expect(editorRef.current!.getHtml()).toContain("<u>");
    expect(getToolbarButton("underline").getAttribute("aria-pressed")).toBe("true");

    // Cmd+Shift+7 (test shifted symbol '&' with code 'Digit7' as macOS produces)
    await dispatchKey(el, { key: "&", code: "Digit7", metaKey: true, shiftKey: true });
    expect(editorRef.current!.getHtml()).toContain("<ol>");
    expect(getToolbarButton("orderedList").getAttribute("aria-pressed")).toBe("true");

    // Cmd+Shift+8 (bulleted list)
    await dispatchKey(el, { key: "*", code: "Digit8", metaKey: true, shiftKey: true });
    expect(editorRef.current!.getHtml()).toContain("<ul>");
    expect(getToolbarButton("bulletList").getAttribute("aria-pressed")).toBe("true");

    // Cmd+Shift+9 (block quote)
    await dispatchKey(el, { key: "(", code: "Digit9", metaKey: true, shiftKey: true });
    expect(editorRef.current!.getHtml()).toContain("<blockquote>");
    expect(getToolbarButton("blockquote").getAttribute("aria-pressed")).toBe("true");

    // Cmd+Enter must NOT insert <br> and MUST bubble up to parent send handler
    parentKeyDown.mockClear();
    const htmlBeforeCmdEnter = editorRef.current!.getHtml();
    await dispatchKey(el, { key: "Enter", metaKey: true });
    expect(parentKeyDown).toHaveBeenCalledTimes(1);
    expect(editorRef.current!.getHtml()).toBe(htmlBeforeCmdEnter);
  });

  it("Cmd+K inside editor opens link editor and blocks global command palette; Cmd+K outside opens command palette", async () => {
    const editorRef = createRef<RichTextEditorHandle>();
    const paletteSpy = vi.fn();

    const docHandler = (event: KeyboardEvent) => {
      const action = resolveInboxShortcut(event, {
        paletteOpen: false,
        categories: [],
        accounts: [],
        activeElement: document.activeElement,
      });
      if (action?.type === "toggle_palette") {
        paletteSpy();
      }
    };
    document.addEventListener("keydown", docHandler);

    try {
      await act(async () => {
        root.render(
          <div>
            <button type="button" id="outside-btn">
              Outside
            </button>
            <RichTextEditor
              ref={editorRef}
              ariaLabel="Message body"
              initialText="Visit Hearth"
            />
          </div>,
        );
      });

      const el = getEditorEl();
      await act(async () => {
        editorRef.current!.focus();
        editorRef.current!.setSelectionRange(6, 12);
      });

      // Cmd+K INSIDE editor: opens link editor, prevents default, does NOT trigger command palette
      const insideEvent = await dispatchKey(el, { key: "k", metaKey: true });
      expect(insideEvent.defaultPrevented).toBe(true);
      expect(
        resolveInboxShortcut(insideEvent, {
          paletteOpen: false,
          categories: [],
          accounts: [],
          activeElement: el,
        }),
      ).toBeNull();
      expect(paletteSpy).not.toHaveBeenCalled();
      expect(
        container.querySelector('[role="dialog"][aria-label="Edit link"]'),
      ).toBeTruthy();

      // Close link editor via Escape
      const urlInput = container.querySelector<HTMLInputElement>(
        'input[aria-label="Link URL"]',
      )!;
      await dispatchKey(urlInput, { key: "Escape" });
      expect(
        container.querySelector('[role="dialog"][aria-label="Edit link"]'),
      ).toBeNull();

      // Cmd+K OUTSIDE editor: resolves to toggle_palette and fires global palette handler
      const outsideBtn = container.querySelector<HTMLButtonElement>("#outside-btn")!;
      outsideBtn.focus();
      const outsideEvent = await dispatchKey(outsideBtn, {
        key: "k",
        metaKey: true,
      });
      expect(
        resolveInboxShortcut(outsideEvent, {
          paletteOpen: false,
          categories: [],
          accounts: [],
          activeElement: outsideBtn,
        }),
      ).toEqual({ type: "toggle_palette" });
      expect(paletteSpy).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener("keydown", docHandler);
    }
  });

  it("Cmd+A inside editor selects editor content without selecting all threads; Cmd+A outside editor resolves to select_all threads", async () => {
    const editorRef = createRef<RichTextEditorHandle>();
    const selectAllThreadsSpy = vi.fn();

    const docHandler = (event: KeyboardEvent) => {
      const action = resolveInboxShortcut(event, {
        paletteOpen: false,
        categories: [],
        accounts: [],
        activeElement: document.activeElement,
      });
      if (action?.type === "select_all") {
        selectAllThreadsSpy();
      }
    };
    document.addEventListener("keydown", docHandler);

    try {
      const initialText = "Hello Hearth\n\nSecond paragraph";
      await act(async () => {
        root.render(
          <div>
            <button type="button" id="outside-btn">
              Outside
            </button>
            <RichTextEditor
              ref={editorRef}
              ariaLabel="Message body"
              initialText={initialText}
              quotedForward={{
                headerText:
                  "---------- Forwarded message ----------\nFrom: Alex <alex@example.com>",
                bodyHtml: "<p>Forwarded body</p>",
              }}
            />
          </div>,
        );
      });

      const el = getEditorEl();
      await act(async () => {
        editorRef.current!.focus(3);
      });
      expect(editorRef.current!.getSelection()).toEqual({ start: 3, end: 3 });

      // Even without defaultPrevented, useInboxShortcuts must ignore Cmd+A inside contenteditable
      expect(
        resolveInboxShortcut(
          { key: "a", metaKey: true, target: el },
          {
            paletteOpen: false,
            categories: [],
            accounts: [],
            activeElement: el,
          },
        ),
      ).toBeNull();

      // Cmd+A INSIDE editor (with quotedForward): selects all editable content without selecting all threads
      const insideEvent = await dispatchKey(el, { key: "a", metaKey: true });
      expect(insideEvent.defaultPrevented).toBe(true);
      expect(selectAllThreadsSpy).not.toHaveBeenCalled();
      expect(editorRef.current!.getSelection()).toEqual({
        start: 0,
        end: initialText.length,
      });

      // Cmd+A INSIDE plain editor (no quotedForward): also selects all content without triggering select_all
      await act(async () => {
        root.render(
          <div>
            <button type="button" id="outside-btn">
              Outside
            </button>
            <RichTextEditor
              ref={editorRef}
              ariaLabel="Message body"
              initialText={initialText}
            />
          </div>,
        );
      });
      await act(async () => {
        editorRef.current!.focus(4);
      });
      expect(editorRef.current!.getSelection()).toEqual({ start: 4, end: 4 });
      const plainInsideEvent = await dispatchKey(getEditorEl(), {
        key: "a",
        metaKey: true,
      });
      expect(plainInsideEvent.defaultPrevented).toBe(true);
      expect(selectAllThreadsSpy).not.toHaveBeenCalled();
      expect(editorRef.current!.getSelection()).toEqual({
        start: 0,
        end: initialText.length,
      });

      // Cmd+A OUTSIDE editor: resolves to select_all and fires selectAllThreadsSpy
      const outsideBtn = container.querySelector<HTMLButtonElement>("#outside-btn")!;
      outsideBtn.focus();
      const outsideCmdEvent = await dispatchKey(outsideBtn, {
        key: "a",
        metaKey: true,
      });
      expect(
        resolveInboxShortcut(outsideCmdEvent, {
          paletteOpen: false,
          categories: [],
          accounts: [],
          activeElement: outsideBtn,
        }),
      ).toEqual({ type: "select_all" });
      expect(selectAllThreadsSpy).toHaveBeenCalledTimes(1);

      // Ctrl+A OUTSIDE editor: also resolves to select_all
      const outsideCtrlEvent = await dispatchKey(outsideBtn, {
        key: "a",
        ctrlKey: true,
      });
      expect(
        resolveInboxShortcut(outsideCtrlEvent, {
          paletteOpen: false,
          categories: [],
          accounts: [],
          activeElement: outsideBtn,
        }),
      ).toEqual({ type: "select_all" });
      expect(selectAllThreadsSpy).toHaveBeenCalledTimes(2);
    } finally {
      document.removeEventListener("keydown", docHandler);
    }
  });

  it("ignores G-prefix inbox shortcuts while focused inside the contenteditable editor", async () => {
    const editorRef = createRef<RichTextEditorHandle>();
    await act(async () => {
      root.render(
        <RichTextEditor
          ref={editorRef}
          ariaLabel="Message body"
          initialText="Typing..."
        />,
      );
    });

    const el = getEditorEl();
    await act(async () => {
      editorRef.current!.focus();
    });

    expect(isEditableEventTarget(el)).toBe(true);

    const gStep = resolveInboxShortcutWithChord(
      { key: "g", target: el },
      {
        paletteOpen: false,
        categories: [],
        accounts: [],
        activeElement: el,
      },
      null,
    );
    expect(gStep).toEqual({ action: null, nextPendingChord: null, consumed: false });

    const iStep = resolveInboxShortcutWithChord(
      { key: "i", target: el },
      {
        paletteOpen: false,
        categories: [],
        accounts: [],
        activeElement: el,
      },
      "g",
    );
    expect(iStep).toEqual({ action: null, nextPendingChord: null, consumed: false });
  });

  it("handles link editor insert, edit, remove, and strict protocol validation (http, https, mailto only)", async () => {
    const editorRef = createRef<RichTextEditorHandle>();
    await act(async () => {
      root.render(
        <RichTextEditor
          ref={editorRef}
          ariaLabel="Message body"
          initialText="Read docs"
        />,
      );
    });

    const el = getEditorEl();
    await act(async () => {
      editorRef.current!.focus();
      editorRef.current!.setSelectionRange(5, 9);
    });

    // Open link editor via Cmd+K
    await dispatchKey(el, { key: "k", metaKey: true });
    const urlInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Link URL"]',
    )!;

    // Reject javascript: protocol
    await setInputValue(urlInput, "javascript:alert(1)");
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(".format-link-apply")!
        .click();
    });
    expect(container.querySelector(".format-link-error")?.textContent).toMatch(
      /http:.*https:.*mailto:/i,
    );
    expect(editorRef.current!.getHtml()).not.toContain("<a ");

    // Accept https: URL
    await setInputValue(urlInput, "https://docs.example.com");
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(".format-link-apply")!
        .click();
    });
    expect(editorRef.current!.getHtml()).toContain(
      'href="https://docs.example.com"',
    );
    expect(editorRef.current!.getHtml()).toContain('rel="noopener noreferrer"');

    // Edit existing link: reopen while cursor inside link
    await act(async () => {
      editorRef.current!.setSelectionRange(6, 6);
    });
    await act(async () => getToolbarButton("link").click());
    const editInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Link URL"]',
    )!;
    expect(editInput.value).toBe("https://docs.example.com");

    // Update to mailto:
    await setInputValue(editInput, "mailto:support@example.com");
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(".format-link-apply")!
        .click();
    });
    expect(editorRef.current!.getHtml()).toContain(
      'href="mailto:support@example.com"',
    );

    // Remove link
    await act(async () => {
      editorRef.current!.setSelectionRange(6, 6);
    });
    await act(async () => getToolbarButton("link").click());
    const removeBtn = container.querySelector<HTMLButtonElement>(
      ".format-link-remove",
    )!;
    expect(removeBtn).toBeTruthy();
    await act(async () => removeBtn.click());
    expect(editorRef.current!.getHtml()).not.toContain("<a ");
    expect(editorRef.current!.getPlainText()).toBe("Read docs");

    // Insert link at collapsed caret with http: and custom text
    await act(async () => {
      editorRef.current!.setSelectionRange(9, 9);
    });
    await act(async () => getToolbarButton("link").click());
    await setInputValue(
      container.querySelector<HTMLInputElement>('input[aria-label="Link URL"]')!,
      "http://status.example.com",
    );
    await setInputValue(
      container.querySelector<HTMLInputElement>('input[aria-label="Link text"]')!,
      " Status",
    );
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(".format-link-apply")!
        .click();
    });
    expect(editorRef.current!.getHtml()).toContain(
      'href="http://status.example.com"',
    );
  });

  it("sanitizes rich paste (dropping styles/images/scripts, flattening tables) and supports Cmd+Shift+V plain-text paste", async () => {
    const editorRef = createRef<RichTextEditorHandle>();
    await act(async () => {
      root.render(
        <RichTextEditor ref={editorRef} ariaLabel="Message body" initialText="" />,
      );
    });

    const el = getEditorEl();
    await act(async () => {
      editorRef.current!.focus();
    });

    const dirtyHtml = [
      '<p style="color:red;font-family:Comic Sans;font-size:32px">',
      '<strong>Bold</strong> and <em>italic</em> and <a href="https://example.com" onclick="evil()">link</a>',
      "</p>",
      '<img src="https://tracker.example.com/pixel.png" />',
      "<script>window.pwned = true;</script>",
      "<table><tr><td>Cell A</td><td>Cell B</td></tr></table>",
    ].join("");

    await dispatchPaste(el, {
      html: dirtyHtml,
      text: "Bold and italic and link Cell A Cell B",
    });

    const pastedHtml = editorRef.current!.getHtml();
    expect(pastedHtml).toContain("<strong>Bold</strong>");
    expect(pastedHtml).toContain("<em>italic</em>");
    expect(pastedHtml).toContain('href="https://example.com"');
    expect(pastedHtml).toContain("Cell A");
    expect(pastedHtml).toContain("Cell B");
    expect(pastedHtml).not.toContain("<script");
    expect(pastedHtml).not.toContain("<img");
    expect(pastedHtml).not.toContain("<table");
    expect(pastedHtml).not.toContain("style=");
    expect(pastedHtml).not.toContain("onclick");
    expect(pastedHtml).not.toContain("Comic Sans");

    // Now test Cmd+Shift+V plain-text paste (via keydown + paste event)
    await act(async () => {
      editorRef.current!.setContentFromPlainText("Prefix ");
      editorRef.current!.setSelectionRange(7, 7);
    });

    await dispatchKey(el, { key: "v", metaKey: true, shiftKey: true });
    await dispatchPaste(el, {
      html: "<strong>Formatted Paste</strong>",
      text: "Plain Paste",
    });
    expect(editorRef.current!.getHtml()).not.toContain("<strong>");
    expect(editorRef.current!.getPlainText()).toBe("Prefix Plain Paste");

    // Also test Cmd+Shift+V via navigator.clipboard.readText (WKWebView path)
    const readTextMock = vi.fn().mockResolvedValue(" + Clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { readText: readTextMock },
    });
    await dispatchKey(el, { key: "V", metaKey: true, shiftKey: true });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(readTextMock).toHaveBeenCalledTimes(1);
    expect(editorRef.current!.getPlainText()).toBe("Prefix Plain Paste + Clipboard");
  });

  it("reverses typing, formatting, paste, and AI insert one step at a time with Cmd+Z / Cmd+Shift+Z and WebKit beforeinput", async () => {
    const editorRef = createRef<RichTextEditorHandle>();
    await act(async () => {
      root.render(
        <RichTextEditor ref={editorRef} ariaLabel="Message body" initialText="" />,
      );
    });

    const el = getEditorEl();
    await act(async () => {
      editorRef.current!.focus();
    });

    // Step 1: Typing
    await act(async () => {
      editorRef.current!.insertPlainText("Hello");
    });
    expect(editorRef.current!.getPlainText()).toBe("Hello");

    // Step 2: Formatting (Bold on "Hello")
    await act(async () => {
      editorRef.current!.setSelectionRange(0, 5);
    });
    await dispatchKey(el, { key: "b", metaKey: true });
    expect(editorRef.current!.getHtml()).toContain("<strong>Hello</strong>");

    // Step 3: Paste
    await act(async () => {
      editorRef.current!.setSelectionRange(5, 5);
    });
    await dispatchPaste(el, { text: " world" });
    expect(editorRef.current!.getPlainText()).toBe("Hello world");

    // Step 4: AI Insert (single undoable step)
    await act(async () => {
      editorRef.current!.insertPlainText(" — AI draft");
    });
    expect(editorRef.current!.getPlainText()).toBe("Hello world — AI draft");

    // Undo Step 4 (AI Insert)
    await dispatchKey(el, { key: "z", metaKey: true });
    expect(editorRef.current!.getPlainText()).toBe("Hello world");

    // Undo Step 3 (Paste)
    await dispatchKey(el, { key: "z", metaKey: true });
    expect(editorRef.current!.getPlainText()).toBe("Hello");
    expect(editorRef.current!.getHtml()).toContain("<strong>Hello</strong>");

    // Undo Step 2 (Formatting) via macOS WebKit native beforeinput historyUndo
    await act(async () => {
      const ev = new Event("beforeinput", { bubbles: true, cancelable: true });
      Object.defineProperty(ev, "inputType", { value: "historyUndo" });
      el.dispatchEvent(ev);
    });
    expect(editorRef.current!.getPlainText()).toBe("Hello");
    expect(editorRef.current!.getHtml()).not.toContain("<strong>");

    // Undo Step 1 (Typing)
    await dispatchKey(el, { key: "z", metaKey: true });
    expect(editorRef.current!.getPlainText()).toBe("");

    // Redo Step 1 via Cmd+Shift+Z
    await dispatchKey(el, { key: "z", metaKey: true, shiftKey: true });
    expect(editorRef.current!.getPlainText()).toBe("Hello");

    // Redo Step 2 via WebKit beforeinput historyRedo
    await act(async () => {
      const ev = new Event("beforeinput", { bubbles: true, cancelable: true });
      Object.defineProperty(ev, "inputType", { value: "historyRedo" });
      el.dispatchEvent(ev);
    });
    expect(editorRef.current!.getHtml()).toContain("<strong>Hello</strong>");

    // Redo Step 3 & Step 4
    await dispatchKey(el, { key: "Z", metaKey: true, shiftKey: true });
    expect(editorRef.current!.getPlainText()).toBe("Hello world");
    await dispatchKey(el, { key: "Z", metaKey: true, shiftKey: true });
    expect(editorRef.current!.getPlainText()).toBe("Hello world — AI draft");
  });

  it("renders non-editable forwarded HTML block while keeping text above editable and preserving ghost Tab/Esc", async () => {
    const editorRef = createRef<RichTextEditorHandle>();
    const onAcceptGhost = vi.fn();
    const onDismissGhost = vi.fn();
    const quotedForward = {
      headerText:
        "---------- Forwarded message ----------\nFrom: Sam Lee <sam@example.com>\nSubject: Q4 Update",
      bodyHtml:
        '<p><strong>Quarterly</strong> update</p><script>alert("xss")</script><img src="https://evil.example.com/px.gif" />',
    };

    await act(async () => {
      root.render(
        <RichTextEditor
          ref={editorRef}
          ariaLabel="Reply draft body"
          initialText="FYI team"
          quotedForward={quotedForward}
          ghostText=", please review today."
          onAcceptGhost={onAcceptGhost}
          onDismissGhost={onDismissGhost}
        />,
      );
    });

    const el = getEditorEl();
    const forwardBlock = container.querySelector<HTMLElement>(
      '[data-quoted-forward="true"]',
    )!;
    expect(forwardBlock).toBeTruthy();
    expect(forwardBlock.getAttribute("contenteditable")).toBe("false");
    expect(forwardBlock.textContent).toContain(
      "---------- Forwarded message ----------",
    );
    expect(forwardBlock.innerHTML).toContain("<strong>Quarterly</strong>");
    expect(forwardBlock.innerHTML).not.toContain("<script");
    expect(forwardBlock.innerHTML).not.toContain("<img");

    // Editable note above is independent of the non-editable block
    expect(editorRef.current!.getPlainText()).toBe("FYI team");
    expect(editorRef.current!.getHtml()).toBe("<p>FYI team</p>");

    // Inline ghost decoration is rendered with .ghost-editor-text
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      ", please review today.",
    );

    // Tab accepts ghost; Esc dismisses ghost
    await act(async () => {
      editorRef.current!.focus("end");
    });
    await dispatchKey(el, { key: "Tab" });
    expect(onAcceptGhost).toHaveBeenCalledTimes(1);

    await dispatchKey(el, { key: "Escape" });
    expect(onDismissGhost).toHaveBeenCalledTimes(1);

    // Replacing editable plain text preserves the non-editable forwarded block
    await act(async () => {
      editorRef.current!.replaceWithPlainText("Updated intro");
    });
    expect(editorRef.current!.getPlainText()).toBe("Updated intro");
    expect(
      container.querySelector('[data-quoted-forward="true"]')?.textContent,
    ).toContain("Quarterly update");

    // Outgoing body cleanly combines editable HTML + non-editable forwarded HTML
    const outgoing = prepareOutgoingBody({
      editorHtml: editorRef.current!.getHtml(),
      quotedForward,
    });
    expect(outgoing.bodyText).toContain("Updated intro");
    expect(outgoing.bodyText).toContain("---------- Forwarded message ----------");
    expect(outgoing.bodyText).toContain("Quarterly update");
    expect(outgoing.bodyHtml).toContain("<strong>Quarterly</strong>");
    expect(outgoing.bodyHtml).not.toContain("<script");
  });

  it("still opens inline link editor via Cmd+K when formatting toolbar is hidden, and preserves bold when accepting ghost text", async () => {
    localStorage.setItem(FORMAT_TOOLBAR_VISIBLE_KEY, "false");
    const editorRef = createRef<RichTextEditorHandle>();
    const acceptSpy = vi.fn(() => {
      editorRef.current!.insertPlainText(" tomorrow");
    });

    await act(async () => {
      root.render(
        <RichTextEditor
          ref={editorRef}
          ariaLabel="Message body"
          initialHtml="<p><strong>Meet</strong></p>"
          ghostText=" tomorrow"
          onAcceptGhost={acceptSpy}
        />,
      );
    });

    // Toolbar controls are hidden, yet Cmd+K still opens the inline link editor
    expect(container.querySelectorAll(".format-toolbar-btn")).toHaveLength(0);
    const el = getEditorEl();
    await act(async () => {
      editorRef.current!.focus("end");
    });
    await dispatchKey(el, { key: "k", metaKey: true });
    expect(
      container.querySelector('[role="dialog"][aria-label="Edit link"]'),
    ).toBeTruthy();
    await dispatchKey(
      container.querySelector<HTMLInputElement>('input[aria-label="Link URL"]')!,
      { key: "Escape" },
    );

    // Accepting ghost via Tab inserts text while preserving existing <strong> formatting, undoable in 1 step
    await act(async () => {
      editorRef.current!.focus("end");
    });
    await dispatchKey(el, { key: "Tab" });
    expect(acceptSpy).toHaveBeenCalledTimes(1);
    expect(editorRef.current!.getPlainText()).toBe("Meet tomorrow");
    expect(editorRef.current!.getHtml()).toContain("<strong>Meet</strong>");

    await dispatchKey(el, { key: "z", metaKey: true });
    expect(editorRef.current!.getPlainText()).toBe("Meet");
    expect(editorRef.current!.getHtml()).toContain("<strong>Meet</strong>");
  });

  it("maps plain-text selection offsets accurately in multi-paragraph documents (including plain-text forwards)", async () => {
    const editorRef = createRef<RichTextEditorHandle>();
    const initial =
      "Hi Dana, passing this along.\n\n---------- Forwarded message ----------\nFrom: Sam <sam@example.com>\nSubject: Q4\n\nOriginal body";

    await act(async () => {
      root.render(
        <RichTextEditor
          ref={editorRef}
          ariaLabel="Reply draft body"
          initialText={initial}
        />,
      );
    });

    await act(async () => {
      editorRef.current!.focus(28);
    });
    expect(editorRef.current!.getSelection()).toEqual({ start: 28, end: 28 });

    await act(async () => {
      editorRef.current!.setSelectionRange(3, 7);
    });
    expect(editorRef.current!.getSelection()).toEqual({ start: 3, end: 7 });
  });
});
