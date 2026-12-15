import { formatShortcut } from "../shared/platform";
import {
  forwardRef,
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import type { Editor } from "@tiptap/react";
import { closeHistory } from "@tiptap/pm/history";
import { Icon } from "../shared/Icon";
import type { AiRewriteAction } from "./aiStatus";

export interface SelectionToolbarProps {
  editor: Editor | null;
  visible: boolean; // non-empty selection, no active diff, no active ghost, not disabled
  aiDisabled?: boolean;
  onOpenLinkEditor: () => void;
  onRunAiRewrite: (action: Exclude<AiRewriteAction, "custom">) => void;
  onOpenCustomAsk: () => void;
}

export const SelectionToolbar = forwardRef<HTMLDivElement, SelectionToolbarProps>(
  function SelectionToolbar(
    {
      editor,
      visible,
      aiDisabled = false,
      onOpenLinkEditor,
      onRunAiRewrite,
      onOpenCustomAsk,
    },
    ref,
  ) {
    const [, setTick] = useState(0);
    const localRef = useRef<HTMLDivElement | null>(null);

    const setToolbarRef = useCallback(
      (node: HTMLDivElement | null) => {
        localRef.current = node;
        if (typeof ref === "function") {
          ref(node);
        } else if (ref) {
          ref.current = node;
        }
      },
      [ref],
    );

    useEffect(() => {
      if (!editor || !visible) return;
      const bump = () => setTick((n) => n + 1);
      editor.on("transaction", bump);
      editor.on("selectionUpdate", bump);
      return () => {
        editor.off("transaction", bump);
        editor.off("selectionUpdate", bump);
      };
    }, [editor, visible]);

    const runFormatCommand = useCallback(
      (action: (ed: Editor) => void) => {
        if (!editor) return;
        editor.view.dispatch(closeHistory(editor.state.tr));
        action(editor);
        editor.view.dispatch(closeHistory(editor.state.tr));
        editor.view.dom.focus({ preventScroll: true });
      },
      [editor],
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

    const handleKeyDown = useCallback(
      (event: KeyboardEvent<HTMLDivElement>) => {
        const container = localRef.current;
        if (!container) return;

        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          editor?.view.dom.focus({ preventScroll: true });
          return;
        }

        if (
          event.key === "ArrowRight" ||
          event.key === "ArrowLeft" ||
          event.key === "Home" ||
          event.key === "End"
        ) {
          const buttons = Array.from(
            container.querySelectorAll<HTMLButtonElement>(
              "button:not(:disabled)",
            ),
          );
          if (buttons.length === 0) return;
          event.preventDefault();
          event.stopPropagation();
          const activeIdx = buttons.findIndex(
            (btn) => btn === document.activeElement,
          );
          let nextIdx = 0;
          if (event.key === "Home") {
            nextIdx = 0;
          } else if (event.key === "End") {
            nextIdx = buttons.length - 1;
          } else if (event.key === "ArrowRight") {
            nextIdx = activeIdx < 0 ? 0 : (activeIdx + 1) % buttons.length;
          } else {
            nextIdx =
              activeIdx <= 0
                ? buttons.length - 1
                : (activeIdx - 1 + buttons.length) % buttons.length;
          }
          buttons[nextIdx]?.focus();
        }
      },
      [editor],
    );

    if (!visible) return null;

    const isBold = Boolean(editor?.isActive("bold"));
    const isItalic = Boolean(editor?.isActive("italic"));
    const isUnderline = Boolean(editor?.isActive("underline"));
    const isStrike = Boolean(editor?.isActive("strike"));
    const isLink = Boolean(editor?.isActive("link"));
    const isBulletList = Boolean(editor?.isActive("bulletList"));
    const isOrderedList = Boolean(editor?.isActive("orderedList"));
    const isBlockquote = Boolean(editor?.isActive("blockquote"));
    const isCode = Boolean(editor?.isActive("code"));
    const controlsDisabled = !editor;
    const aiTitleSuffix = aiDisabled ? " (Local AI offline)" : "";

    return (
      <div className="selection-toolbar-dock" data-testid="selection-toolbar-dock">
        <div
          ref={setToolbarRef}
          className="selection-toolbar"
          role="toolbar"
          aria-label="Selection formatting and AI"
          data-testid="selection-toolbar"
          onKeyDown={handleKeyDown}
        >
          <button
            type="button"
            tabIndex={-1}
            className={`selection-toolbar-btn${isBold ? " is-active" : ""}`}
            data-format="bold"
            aria-label="Bold"
            title={`Bold (${formatShortcut({ mod: true, key: "B" })})`}
            aria-pressed={isBold}
            disabled={controlsDisabled}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => runFormatCommand((ed) => ed.chain().toggleBold().run())}
          >
            <span className="sel-glyph sel-glyph-bold" aria-hidden="true">
              B
            </span>
          </button>
          <button
            type="button"
            tabIndex={-1}
            className={`selection-toolbar-btn${isItalic ? " is-active" : ""}`}
            data-format="italic"
            aria-label="Italic"
            title={`Italic (${formatShortcut({ mod: true, key: "I" })})`}
            aria-pressed={isItalic}
            disabled={controlsDisabled}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => runFormatCommand((ed) => ed.chain().toggleItalic().run())}
          >
            <span className="sel-glyph sel-glyph-italic" aria-hidden="true">
              I
            </span>
          </button>
          <button
            type="button"
            tabIndex={-1}
            className={`selection-toolbar-btn${isUnderline ? " is-active" : ""}`}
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
            <span className="sel-glyph sel-glyph-underline" aria-hidden="true">
              U
            </span>
          </button>
          <button
            type="button"
            tabIndex={-1}
            className={`selection-toolbar-btn${isStrike ? " is-active" : ""}`}
            data-format="strike"
            aria-label="Strikethrough"
            title={`Strikethrough (${formatShortcut({ mod: true, shift: true, key: "S" })})`}
            aria-pressed={isStrike}
            disabled={controlsDisabled}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => runFormatCommand((ed) => ed.chain().toggleStrike().run())}
          >
            <span className="sel-glyph sel-glyph-strike" aria-hidden="true">
              S
            </span>
          </button>

          <span className="selection-toolbar-sep" aria-hidden="true" />

          <button
            type="button"
            tabIndex={-1}
            className={`selection-toolbar-btn${isLink ? " is-active" : ""}`}
            data-format="link"
            aria-label="Link"
            title={`Link (${formatShortcut({ mod: true, key: "K" })})`}
            aria-pressed={isLink}
            disabled={controlsDisabled}
            onMouseDown={(e) => e.preventDefault()}
            onClick={onOpenLinkEditor}
          >
            <Icon name="link" size={14} />
          </button>

          <span className="selection-toolbar-sep" aria-hidden="true" />

          <button
            type="button"
            tabIndex={-1}
            className={`selection-toolbar-btn${isBulletList ? " is-active" : ""}`}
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
            <Icon name="listUnordered" size={14} />
          </button>
          <button
            type="button"
            tabIndex={-1}
            className={`selection-toolbar-btn${isOrderedList ? " is-active" : ""}`}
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
            <Icon name="listOrdered" size={14} />
          </button>
          <button
            type="button"
            tabIndex={-1}
            className={`selection-toolbar-btn${isBlockquote ? " is-active" : ""}`}
            data-format="blockquote"
            aria-label="Block quote"
            title={`Quote (${formatShortcut({ mod: true, shift: true, key: "9" })})`}
            aria-pressed={isBlockquote}
            disabled={controlsDisabled}
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleToggleBlockquote}
          >
            <Icon name="quote" size={14} />
          </button>
          <button
            type="button"
            tabIndex={-1}
            className={`selection-toolbar-btn${isCode ? " is-active" : ""}`}
            data-format="code"
            aria-label="Inline code"
            title={`Inline code (${formatShortcut({ mod: true, key: "E" })})`}
            aria-pressed={isCode}
            disabled={controlsDisabled}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => runFormatCommand((ed) => ed.chain().toggleCode().run())}
          >
            <Icon name="code" size={14} />
          </button>

          <span className="selection-toolbar-sep" aria-hidden="true" />

          <span className="selection-toolbar-ai-icon" aria-hidden="true">
            <Icon name="sparkle" size={14} />
          </span>
          <button
            type="button"
            tabIndex={-1}
            className="selection-toolbar-btn is-ai"
            data-ai-action="shorten"
            title={`Shorten selection${aiTitleSuffix}`}
            disabled={controlsDisabled || aiDisabled}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onRunAiRewrite("shorten")}
          >
            Shorten
          </button>
          <button
            type="button"
            tabIndex={-1}
            className="selection-toolbar-btn is-ai"
            data-ai-action="friendlier"
            title={`Make selection friendlier${aiTitleSuffix}`}
            disabled={controlsDisabled || aiDisabled}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onRunAiRewrite("friendlier")}
          >
            Friendlier
          </button>
          <button
            type="button"
            tabIndex={-1}
            className="selection-toolbar-btn is-ai"
            data-ai-action="grammar"
            title={`Fix grammar in selection${aiTitleSuffix}`}
            disabled={controlsDisabled || aiDisabled}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onRunAiRewrite("grammar")}
          >
            Fix grammar
          </button>
          <button
            type="button"
            tabIndex={-1}
            className="selection-toolbar-btn is-ai"
            data-ai-action="custom"
            title={`Ask AI to rewrite selection (${formatShortcut({ mod: true, key: "J" })})${aiTitleSuffix}`}
            disabled={controlsDisabled || aiDisabled}
            onMouseDown={(e) => e.preventDefault()}
            onClick={onOpenCustomAsk}
          >
            Custom…
          </button>
        </div>
      </div>
    );
  },
);
