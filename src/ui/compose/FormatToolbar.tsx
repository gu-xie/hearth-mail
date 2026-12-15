import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { Editor } from "@tiptap/react";
import { formatShortcut } from "../shared/platform";
import { closeHistory } from "@tiptap/pm/history";
import { validateLinkUrl } from "./composeHtml";

export const FORMAT_TOOLBAR_VISIBLE_KEY =
  "hearth-compose-format-toolbar-visible";

const TOOLBAR_VISIBILITY_EVENT = "hearth-format-toolbar-visibility-change";

export function readFormatToolbarVisible(): boolean {
  try {
    const raw = localStorage.getItem(FORMAT_TOOLBAR_VISIBLE_KEY);
    if (raw === null) return true;
    return raw !== "false";
  } catch {
    return true;
  }
}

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

function FormatIcon({
  name,
}: {
  name:
    | "bold"
    | "italic"
    | "underline"
    | "strike"
    | "link"
    | "bulletList"
    | "orderedList"
    | "blockquote"
    | "clearFormatting"
    | "toolbarToggle";
}) {
  switch (name) {
    case "bold":
      return (
        <span className="format-glyph format-glyph-bold" aria-hidden="true">
          B
        </span>
      );
    case "italic":
      return (
        <span className="format-glyph format-glyph-italic" aria-hidden="true">
          I
        </span>
      );
    case "underline":
      return (
        <span className="format-glyph format-glyph-underline" aria-hidden="true">
          U
        </span>
      );
    case "strike":
      return (
        <span className="format-glyph format-glyph-strike" aria-hidden="true">
          S
        </span>
      );
    case "link":
      return <span className="format-glyph-link" aria-hidden="true" />;
    case "bulletList":
      return (
        <span className="format-glyph-list" aria-hidden="true">
          <span className="format-glyph-list-row" />
          <span className="format-glyph-list-row" />
          <span className="format-glyph-list-row" />
        </span>
      );
    case "orderedList":
      return (
        <span className="format-glyph format-glyph-ordered" aria-hidden="true">
          1.
        </span>
      );
    case "blockquote":
      return (
        <span className="format-glyph-quote" aria-hidden="true">
          <span className="format-glyph-quote-line" />
          <span className="format-glyph-quote-line" />
          <span className="format-glyph-quote-line" />
        </span>
      );
    case "clearFormatting":
      return (
        <span className="format-glyph format-glyph-clear" aria-hidden="true">
          Tx
        </span>
      );
    case "toolbarToggle":
      return (
        <span className="format-glyph format-glyph-toggle" aria-hidden="true">
          Aa
        </span>
      );
  }
}

export interface FormatToolbarProps {
  editor: Editor | null;
  disabled?: boolean;
  linkEditorOpen: boolean;
  onOpenLinkEditor: () => void;
  onCloseLinkEditor: () => void;
}

export function FormatToolbar({
  editor,
  disabled = false,
  linkEditorOpen,
  onOpenLinkEditor,
  onCloseLinkEditor,
}: FormatToolbarProps) {
  const [toolbarVisible, setToolbarVisible] = useState<boolean>(() =>
    readFormatToolbarVisible(),
  );
  const [, setEditorTick] = useState(0);

  const [urlValue, setUrlValue] = useState("");
  const [linkTextValue, setLinkTextValue] = useState("");
  const [showTextInput, setShowTextInput] = useState(false);
  const [isEditingExistingLink, setIsEditingExistingLink] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);

  // Sync formatting toolbar visibility across compose instances & windows.
  useEffect(() => {
    const handleCustom = (event: Event) => {
      const detail = (event as CustomEvent<boolean>).detail;
      if (typeof detail === "boolean") {
        setToolbarVisible(detail);
      }
    };
    const handleStorage = (event: StorageEvent) => {
      if (event.key === FORMAT_TOOLBAR_VISIBLE_KEY) {
        setToolbarVisible(event.newValue !== "false");
      }
    };
    window.addEventListener(TOOLBAR_VISIBILITY_EVENT, handleCustom);
    window.addEventListener("storage", handleStorage);
    return () => {
      window.removeEventListener(TOOLBAR_VISIBILITY_EVENT, handleCustom);
      window.removeEventListener("storage", handleStorage);
    };
  }, []);

  // Re-render toolbar button active states when TipTap selection/marks change.
  useEffect(() => {
    if (!editor) return;
    const onTransaction = () => {
      setEditorTick((tick) => tick + 1);
    };
    editor.on("transaction", onTransaction);
    return () => {
      editor.off("transaction", onTransaction);
    };
  }, [editor]);

  // Populate inline link editor when opened.
  useEffect(() => {
    if (!linkEditorOpen) {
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

    // Focus the URL field synchronously/on next tick so keyboard users can type right away.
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
  }, [linkEditorOpen, editor]);

  const toggleToolbarVisibility = useCallback(() => {
    setToolbarVisible((prev) => {
      const next = !prev;
      writeFormatToolbarVisible(next);
      return next;
    });
  }, []);

  const handleCloseLinkEditor = useCallback(() => {
    setLinkError(null);
    onCloseLinkEditor();
    editor?.view.dom.focus({ preventScroll: true });
  }, [editor, onCloseLinkEditor]);

  const runFormatCommand = useCallback(
    (action: (ed: Editor) => void) => {
      if (!editor || disabled) return;
      // Close any open typing history group so formatting is its own undo step.
      editor.view.dispatch(closeHistory(editor.state.tr));
      action(editor);
      editor.view.dom.focus({ preventScroll: true });
    },
    [disabled, editor],
  );

  const handleToggleBlockquote = useCallback(() => {
    runFormatCommand((ed) => {
      if (ed.isActive("blockquote") || ed.can().toggleBlockquote()) {
        ed.chain().toggleBlockquote().run();
      } else {
        ed.chain().liftListItem("listItem").toggleBlockquote().run();
      }
    });
  }, [runFormatCommand]);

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
    onCloseLinkEditor();
  }, [
    disabled,
    editor,
    isEditingExistingLink,
    linkTextValue,
    onCloseLinkEditor,
    urlValue,
  ]);

  const handleRemoveLink = useCallback(() => {
    if (!editor || disabled) return;
    editor.view.dispatch(closeHistory(editor.state.tr));
    editor.chain().extendMarkRange("link").unsetLink().run();
    editor.view.dom.focus({ preventScroll: true });
    setLinkError(null);
    onCloseLinkEditor();
  }, [disabled, editor, onCloseLinkEditor]);

  const handleLinkPopoverKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        handleCloseLinkEditor();
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        handleApplyLink();
      }
    },
    [handleApplyLink, handleCloseLinkEditor],
  );

  const isBold = Boolean(editor?.isActive("bold"));
  const isItalic = Boolean(editor?.isActive("italic"));
  const isUnderline = Boolean(editor?.isActive("underline"));
  const isStrike = Boolean(editor?.isActive("strike"));
  const isLink = Boolean(editor?.isActive("link"));
  const isBulletList = Boolean(editor?.isActive("bulletList"));
  const isOrderedList = Boolean(editor?.isActive("orderedList"));
  const isBlockquote = Boolean(editor?.isActive("blockquote"));

  const controlsDisabled = disabled || !editor;

  return (
    <div className="format-toolbar-shell">
      <div
        className={`format-toolbar-row ${toolbarVisible ? "" : "is-collapsed"}`}
        role="toolbar"
        aria-label="Formatting toolbar"
      >
        {toolbarVisible ? (
          <div className="format-toolbar-controls">
            <button
              type="button"
              className={`format-toolbar-btn ${isBold ? "is-active" : ""}`}
              data-format="bold"
              aria-label="Bold"
              title={`Bold (${formatShortcut({ mod: true, key: "B" })})`}
              aria-pressed={isBold}
              disabled={controlsDisabled}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() =>
                runFormatCommand((ed) => ed.chain().toggleBold().run())
              }
            >
              <FormatIcon name="bold" />
            </button>
            <button
              type="button"
              className={`format-toolbar-btn ${isItalic ? "is-active" : ""}`}
              data-format="italic"
              aria-label="Italic"
              title={`Italic (${formatShortcut({ mod: true, key: "I" })})`}
              aria-pressed={isItalic}
              disabled={controlsDisabled}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() =>
                runFormatCommand((ed) => ed.chain().toggleItalic().run())
              }
            >
              <FormatIcon name="italic" />
            </button>
            <button
              type="button"
              className={`format-toolbar-btn ${isUnderline ? "is-active" : ""}`}
              data-format="underline"
              aria-label="Underline"
              title={`Underline (${formatShortcut({ mod: true, key: "U" })})`}
              aria-pressed={isUnderline}
              disabled={controlsDisabled}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() =>
                runFormatCommand((ed) => ed.chain().toggleUnderline().run())
              }
            >
              <FormatIcon name="underline" />
            </button>
            <button
              type="button"
              className={`format-toolbar-btn ${isStrike ? "is-active" : ""}`}
              data-format="strike"
              aria-label="Strikethrough"
              title={`Strikethrough (${formatShortcut({ mod: true, shift: true, key: "S" })})`}
              aria-pressed={isStrike}
              disabled={controlsDisabled}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() =>
                runFormatCommand((ed) => ed.chain().toggleStrike().run())
              }
            >
              <FormatIcon name="strike" />
            </button>

            <span className="format-toolbar-sep" aria-hidden="true" />

            <button
              type="button"
              className={`format-toolbar-btn ${isLink || linkEditorOpen ? "is-active" : ""}`}
              data-format="link"
              aria-label="Link"
              title={`Link (${formatShortcut({ mod: true, key: "K" })})`}
              aria-pressed={isLink || linkEditorOpen}
              disabled={controlsDisabled}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                if (linkEditorOpen) {
                  handleCloseLinkEditor();
                } else {
                  onOpenLinkEditor();
                }
              }}
            >
              <FormatIcon name="link" />
            </button>

            <span className="format-toolbar-sep" aria-hidden="true" />

            <button
              type="button"
              className={`format-toolbar-btn ${isBulletList ? "is-active" : ""}`}
              data-format="bulletList"
              aria-label="Bulleted list"
              title={`Bulleted list (${formatShortcut({ mod: true, shift: true, key: "8" })})`}
              aria-pressed={isBulletList}
              disabled={controlsDisabled}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() =>
                runFormatCommand((ed) => ed.chain().toggleBulletList().run())
              }
            >
              <FormatIcon name="bulletList" />
            </button>
            <button
              type="button"
              className={`format-toolbar-btn ${isOrderedList ? "is-active" : ""}`}
              data-format="orderedList"
              aria-label="Numbered list"
              title={`Numbered list (${formatShortcut({ mod: true, shift: true, key: "7" })})`}
              aria-pressed={isOrderedList}
              disabled={controlsDisabled}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() =>
                runFormatCommand((ed) => ed.chain().toggleOrderedList().run())
              }
            >
              <FormatIcon name="orderedList" />
            </button>
            <button
              type="button"
              className={`format-toolbar-btn ${isBlockquote ? "is-active" : ""}`}
              data-format="blockquote"
              aria-label="Block quote"
              title={`Block quote (${formatShortcut({ mod: true, shift: true, key: "9" })})`}
              aria-pressed={isBlockquote}
              disabled={controlsDisabled}
              onMouseDown={(e) => e.preventDefault()}
              onClick={handleToggleBlockquote}
            >
              <FormatIcon name="blockquote" />
            </button>

            <span className="format-toolbar-sep" aria-hidden="true" />

            <button
              type="button"
              className="format-toolbar-btn"
              data-format="clearFormatting"
              aria-label="Clear formatting"
              title="Clear formatting"
              aria-pressed={false}
              disabled={controlsDisabled}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() =>
                runFormatCommand((ed) =>
                  ed.chain().unsetAllMarks().clearNodes().run(),
                )
              }
            >
              <FormatIcon name="clearFormatting" />
            </button>
          </div>
        ) : (
          <span className="format-toolbar-collapsed-spacer" />
        )}

        <button
          type="button"
          className={`format-toolbar-toggle ${toolbarVisible ? "is-active" : ""}`}
          aria-label={
            toolbarVisible
              ? "Hide formatting toolbar"
              : "Show formatting toolbar"
          }
          title={
            toolbarVisible
              ? "Hide formatting toolbar"
              : "Show formatting toolbar"
          }
          aria-expanded={toolbarVisible}
          disabled={disabled}
          onMouseDown={(e) => e.preventDefault()}
          onClick={toggleToolbarVisibility}
        >
          <FormatIcon name="toolbarToggle" />
        </button>
      </div>

      {linkEditorOpen && (
        <div
          className="format-link-popover"
          role="dialog"
          aria-label="Edit link"
          onKeyDown={handleLinkPopoverKeyDown}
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
              onClick={handleCloseLinkEditor}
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
      )}
    </div>
  );
}
