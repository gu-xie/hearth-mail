import { act } from "react";
import { getComposeModalEditorHandle } from "../ComposeModal";
import { getReplyDraftEditorHandle } from "../ReplyDraftCard";
import type { RichTextEditorHandle } from "../RichTextEditor";

export function findEditorHandle(
  el: HTMLElement | null | undefined,
): RichTextEditorHandle | undefined {
  if (!el) return undefined;
  return getComposeModalEditorHandle(el) ?? getReplyDraftEditorHandle(el);
}

export function getEditorHandle(el: HTMLElement): RichTextEditorHandle {
  const handle = findEditorHandle(el);
  if (!handle) {
    throw new Error("RichTextEditorHandle not registered for element");
  }
  return handle;
}

export function getEditorText(el: HTMLElement): string {
  return getEditorHandle(el).getPlainText();
}

export function getEditorHtml(el: HTMLElement): string {
  return getEditorHandle(el).getHtml();
}

export function getEditorSelection(el: HTMLElement): { start: number; end: number } {
  return getEditorHandle(el).getSelection() ?? { start: 0, end: 0 };
}

export function isEditorEnabled(el: HTMLElement | null): boolean {
  if (!el) return false;
  return (
    el.getAttribute("aria-disabled") !== "true" &&
    el.getAttribute("contenteditable") === "true"
  );
}

export async function setEditorSelection(
  el: HTMLElement,
  start: number,
  end: number = start,
): Promise<void> {
  const handle = getEditorHandle(el);
  await act(async () => {
    handle.setSelectionRange(start, end);
  });
}

export async function focusEditor(
  el: HTMLElement,
  caretPos?: number | "start" | "end",
): Promise<void> {
  const handle = getEditorHandle(el);
  await act(async () => {
    handle.focus(caretPos);
  });
}

/**
 * Simulates typing/editing text into a mounted RichTextEditor (or plain HTMLInputElement)
 * using minimal diff-based ProseMirror transactions so caret position, history, and
 * `onUpdate` callbacks behave identically to real user typing.
 */
export async function editField(
  element: HTMLElement,
  nextValue: string,
  caretPos?: number,
): Promise<void> {
  if (element instanceof HTMLInputElement) {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;
    await act(async () => {
      element.focus();
      setter.call(element, nextValue);
      const pos = caretPos ?? nextValue.length;
      try {
        element.setSelectionRange(pos, pos);
      } catch {
        // Some input types do not support selection range.
      }
      element.dispatchEvent(new Event("input", { bubbles: true }));
    });
    return;
  }

  const handle = getEditorHandle(element);
  await act(async () => {
    if (!handle.isFocused()) {
      handle.focus();
    }
    const current = handle.getPlainText();
    if (current === nextValue) {
      if (caretPos !== undefined) {
        handle.setSelectionRange(caretPos, caretPos);
      }
      return;
    }

    if (nextValue.length === 0) {
      handle.replaceWithPlainText("");
      return;
    }

    // Compute minimal edit range (longest common prefix + suffix).
    let prefixLen = 0;
    const minLen = Math.min(current.length, nextValue.length);
    while (prefixLen < minLen && current[prefixLen] === nextValue[prefixLen]) {
      prefixLen++;
    }
    let suffixLen = 0;
    while (
      suffixLen < minLen - prefixLen &&
      current[current.length - 1 - suffixLen] ===
        nextValue[nextValue.length - 1 - suffixLen]
    ) {
      suffixLen++;
    }

    const inserted = nextValue.slice(prefixLen, nextValue.length - suffixLen);
    const naturalEndCaret = prefixLen + inserted.length;

    if (
      inserted.length === 0 &&
      current.length - suffixLen > prefixLen &&
      ((caretPos === undefined && suffixLen === 0) || caretPos === prefixLen)
    ) {
      handle.setSelectionRange(prefixLen, current.length - suffixLen);
      handle.insertPlainText("");
      return;
    }

    if (
      !inserted.includes("\n\n") &&
      ((caretPos === undefined && suffixLen === 0) ||
        caretPos === naturalEndCaret)
    ) {
      handle.setSelectionRange(prefixLen, current.length - suffixLen);
      handle.insertPlainText(inserted);
      return;
    }

    handle.replaceWithPlainText(nextValue);
    if (caretPos !== undefined) {
      handle.setSelectionRange(caretPos, caretPos);
    }
  });
}

export async function dispatchKey(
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

export function getToolbarButton(
  root: ParentNode,
  format: string,
): HTMLButtonElement {
  const btn = root.querySelector<HTMLButtonElement>(
    `button[data-format="${format}"]`,
  );
  if (!btn) {
    throw new Error(`Missing toolbar button data-format="${format}"`);
  }
  return btn;
}
