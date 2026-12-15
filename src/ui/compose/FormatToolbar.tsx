import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { Editor } from "@tiptap/react";
import { closeHistory } from "@tiptap/pm/history";
import { validateLinkUrl } from "./composeHtml";

/** @deprecated Fixed top formatting toolbar was replaced by SelectionToolbar in Compose v1. */
export const FORMAT_TOOLBAR_VISIBLE_KEY =
  "hearth-compose-format-toolbar-visible";

const TOOLBAR_VISIBILITY_EVENT = "hearth-format-toolbar-visibility-change";

/** @deprecated Retained for backward import compatibility. */
export function readFormatToolbarVisible(): boolean {
  try {
    const raw = localStorage.getItem(FORMAT_TOOLBAR_VISIBLE_KEY);
    if (raw === null) return true;
    return raw !== "false";
  } catch {
    return true;
  }
}

/** @deprecated Retained for backward import compatibility. */
export function writeFormatToolbarVisible(visible: boolean): void {
  try {
    localStorage.setItem(
      FORMAT_TOOLBAR_VISIBLE_KEY,
      visible ? "true" : "false",
    );
  } catch {
    // Ignore storage failures (private mode / quota).
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent<boolean>(TOOLBAR_VISIBILITY_EVENT, { detail: visible }),
    );
  }
}

export interface LinkPopoverProps {
  editor: Editor | null;
  disabled?: boolean;
  open: boolean;
  onClose: () => void;
}

/**
 * Standalone inline link editor popover mounted directly in `RichTextEditor`,
 * so `⌘K` and `/link` work whether text is selected or the caret is collapsed.
 */
export function LinkPopover({
  editor,
  disabled = false,
  open,
  onClose,
}: LinkPopoverProps) {
  const [urlValue, setUrlValue] = useState("");
  const [linkTextValue, setLinkTextValue] = useState("");
  const [showTextInput, setShowTextInput] = useState(false);
  const [isEditingExistingLink, setIsEditingExistingLink] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) {
      setLinkError(null);
      return;
    }
    const existingHref =
      editor && editor.isActive("link")
        ? String(editor.getAttributes("link").href ?? "")
        : "";
    const hasSelection = Boolean(editor && !editor.state.selection.empty);
    setUrlValue(existingHref);
    setLinkTextValue("");
    setIsEditingExistingLink(existingHref.length > 0);
    setShowTextInput(existingHref.length === 0 && !hasSelection);
    setLinkError(null);

    const focusInput = () => {
      const input = urlInputRef.current;
      if (input) {
        input.focus();
        if (existingHref.length > 0) {
          input.select();
        }
      }
    };
    focusInput();
    const raf =
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(focusInput)
        : null;
    return () => {
      if (raf !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(raf);
      }
    };
  }, [open, editor]);

  const handleClose = useCallback(() => {
    setLinkError(null);
    onClose();
    editor?.view.dom.focus({ preventScroll: true });
  }, [editor, onClose]);

  const handleApplyLink = useCallback(() => {
    if (!editor || disabled) return;
    const validation = validateLinkUrl(urlValue);
    if (!validation.valid) {
      setLinkError(validation.error);
      urlInputRef.current?.focus();
      return;
    }

    const href = validation.url;
    editor.view.dispatch(closeHistory(editor.state.tr));
    if (isEditingExistingLink) {
      editor.chain().extendMarkRange("link").setLink({ href }).run();
      editor.view.dom.focus({ preventScroll: true });
    } else if (!editor.state.selection.empty) {
      editor.chain().setLink({ href }).run();
      editor.view.dom.focus({ preventScroll: true });
    } else {
      const displayText = linkTextValue.trim() || href;
      const linkMarkType = editor.state.schema.marks.link;
      if (linkMarkType) {
        const mark = linkMarkType.create({
          href,
          rel: "noopener noreferrer",
        });
        const textNode = editor.state.schema.text(displayText, [mark]);
        const tr = editor.state.tr.replaceSelectionWith(textNode, false);
        tr.removeStoredMark(linkMarkType);
        editor.view.dispatch(tr);
        editor.view.dispatch(closeHistory(editor.state.tr));
        editor.view.dom.focus({ preventScroll: true });
      }
    }

    setLinkError(null);
    onClose();
  }, [
    disabled,
    editor,
    isEditingExistingLink,
    linkTextValue,
    onClose,
    urlValue,
  ]);

  const handleRemoveLink = useCallback(() => {
    if (!editor || disabled) return;
    editor.view.dispatch(closeHistory(editor.state.tr));
    editor.chain().extendMarkRange("link").unsetLink().run();
    editor.view.dom.focus({ preventScroll: true });
    setLinkError(null);
    onClose();
  }, [disabled, editor, onClose]);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        handleClose();
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        handleApplyLink();
      }
    },
    [handleApplyLink, handleClose],
  );

  if (!open) return null;

  return (
    <div
      className="format-link-popover"
      role="dialog"
      aria-label="Edit link"
      onKeyDown={handleKeyDown}
    >
      <div className="format-link-fields">
        <input
          ref={urlInputRef}
          type="text"
          className="format-link-input"
          aria-label="Link URL"
          placeholder="https://example.com or mailto:user@example.com"
          value={urlValue}
          disabled={disabled}
          onChange={(e) => {
            setUrlValue(e.target.value);
            if (linkError) setLinkError(null);
          }}
        />
        {showTextInput && (
          <input
            type="text"
            className="format-link-input format-link-text-input"
            aria-label="Link text"
            placeholder="Link text (optional)"
            value={linkTextValue}
            disabled={disabled}
            onChange={(e) => setLinkTextValue(e.target.value)}
          />
        )}
      </div>
      <div className="format-link-actions">
        <button
          type="button"
          className="btn-triage primary format-link-apply"
          disabled={disabled}
          onClick={handleApplyLink}
        >
          {isEditingExistingLink ? "Update" : "Apply"}
        </button>
        {isEditingExistingLink && (
          <button
            type="button"
            className="btn-triage format-link-remove"
            disabled={disabled}
            onClick={handleRemoveLink}
          >
            Remove link
          </button>
        )}
        <button
          type="button"
          className="btn-triage format-link-cancel"
          disabled={disabled}
          onClick={handleClose}
        >
          Cancel
        </button>
      </div>
      {linkError && (
        <div className="format-link-error" role="alert">
          {linkError}
        </div>
      )}
    </div>
  );
}

/** @deprecated Use `LinkPopover` and `SelectionToolbar` instead. */
export interface FormatToolbarProps {
  editor: Editor | null;
  disabled?: boolean;
  linkEditorOpen: boolean;
  onOpenLinkEditor: () => void;
  onCloseLinkEditor: () => void;
}

/** @deprecated Retained as a minimal wrapper rendering only `LinkPopover` when open. */
export function FormatToolbar({
  editor,
  disabled = false,
  linkEditorOpen,
  onCloseLinkEditor,
}: FormatToolbarProps) {
  return (
    <LinkPopover
      editor={editor}
      disabled={disabled}
      open={linkEditorOpen}
      onClose={onCloseLinkEditor}
    />
  );
}
