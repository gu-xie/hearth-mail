import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  EditorContent,
  Extension,
  Node,
  useEditor,
  type Editor,
} from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { DOMParser as PMDOMParser, DOMSerializer, Fragment, Slice, type Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, TextSelection, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { closeHistory, isHistoryTransaction } from "@tiptap/pm/history";
import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import {
  isSafeLinkUrl,
  sanitizeForwardHtml,
  sanitizePastedHtml,
  type QuotedForwardPayload,
} from "./composeHtml";
import { FormatToolbar } from "./FormatToolbar";
import type { ComposeBodyAdapter, ComposeBodySelection } from "./useGhostAutocomplete";

export type RichTextEditorHandle = ComposeBodyAdapter;

export interface RichTextEditorChange {
  html: string;
  plainText: string;
  selectionStart: number;
  selectionEnd: number;
}

export interface RichTextEditorProps {
  id?: string;
  className?: string;
  ariaLabel: string;
  disabled?: boolean;
  placeholder?: string;
  showToolbar?: boolean;
  /** Initial HTML content to hydrate on mount (preferred over `initialText` when present). */
  initialHtml?: string | null;
  /** Initial plain-text content to hydrate on mount when `initialHtml` is absent. */
  initialText?: string;
  /** Optional non-editable HTML quoted forward block rendered below editable content. */
  quotedForward?: QuotedForwardPayload | null;
  /** Ghost autocomplete suggestion text. */
  ghostText?: string | null;
  /** Whether initial auto-ghost loading indicator is active. */
  ghostLoading?: boolean;
  /** Label shown while auto-ghost is loading. */
  ghostLoadingLabel?: string;
  /** Renders ghost text as an inline block above the editor (used for untouched/multiline forwards). */
  isForwardInlineGhost?: boolean;
  onAcceptGhost?: () => void;
  onDismissGhost?: () => void;
  onChange?: (change: RichTextEditorChange) => void;
  onSelectionChange?: (selection: ComposeBodySelection) => void;
  onFocus?: () => void;
  onBlur?: () => void;
  onCompositionStart?: () => void;
  onCompositionEnd?: (change: RichTextEditorChange) => void;
  onKeyDown?: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
}

const GHOST_DECORATION_KEY = new PluginKey("hearthGhostDecoration");
const HISTORY_BOUNDARY_KEY = new PluginKey("hearthHistoryBoundary");
const PLACEHOLDER_DECORATION_KEY = new PluginKey("hearthPlaceholderDecoration");
const PLAIN_FORWARD_PLUGIN_KEY = new PluginKey("hearthPlainForwardCollapse");
const PLAIN_FORWARD_BYPASS_META = "hearthPlainForwardBypass";
const FORWARD_MARKER_LINE = "---------- Forwarded message ----------";

export interface ForwardedSummary {
  sender: string;
  subject: string;
  label: string;
}

/**
 * Extracts a compact one-line summary (`Forwarded message · <sender> · <subject>`)
 * from a forwarded header block (`---------- Forwarded message ----------\nFrom: ...\nSubject: ...`).
 */
export function parseForwardedSummary(headerText: string): ForwardedSummary {
  const lines = headerText.replace(/\r\n/g, "\n").split("\n");
  let rawFrom = "";
  let rawSubject = "";

  for (const line of lines) {
    if (!rawFrom && /^From:\s*/i.test(line)) {
      rawFrom = line.replace(/^From:\s*/i, "").trim();
    } else if (!rawSubject && /^Subject:\s*/i.test(line)) {
      rawSubject = line.replace(/^Subject:\s*/i, "").trim();
    }
  }

  let sender = "";
  if (rawFrom) {
    const angleMatch = rawFrom.match(/^(.*?)<([^>]+)>/);
    if (angleMatch) {
      const displayName = angleMatch[1]
        .trim()
        .replace(/^["']+|["']+$/g, "")
        .trim();
      const email = angleMatch[2].trim();
      sender = displayName || email;
    } else {
      sender = rawFrom.replace(/^["']+|["']+$/g, "").trim();
    }
  }

  const subject = rawSubject || "(No subject)";
  const parts = ["Forwarded message"];
  if (sender) {
    parts.push(sender);
  }
  parts.push(subject);

  return {
    sender,
    subject,
    label: parts.join(" · "),
  };
}

function buildForwardToggleAccessibleName(
  summary: ForwardedSummary,
  isCollapsed: boolean,
): string {
  const action = isCollapsed ? "Show" : "Hide";
  if (summary.sender) {
    return `Forwarded message from ${summary.sender}, ${summary.subject}, ${action}`;
  }
  return `Forwarded message, ${summary.subject}, ${action}`;
}

interface PlainTextForwardRange {
  startChildIndex: number;
  tailStartPos: number;
  noteEndDocPos: number;
  notePlainLength: number;
  summary: ForwardedSummary;
}

function findPlainTextForwardRange(doc: PMNode): PlainTextForwardRange | null {
  let pos = 0;
  for (let i = 0; i < doc.childCount; i++) {
    const child = doc.child(i);
    if (i >= 1) {
      const childText = doc.textBetween(
        pos,
        pos + child.nodeSize,
        "\n\n",
        leafTextSerializer,
      );
      if (
        childText === FORWARD_MARKER_LINE ||
        childText.startsWith(`${FORWARD_MARKER_LINE}\n`)
      ) {
        const tailStartPos = pos;
        const nearSelection = TextSelection.near(doc.resolve(tailStartPos), -1);
        const noteEndDocPos =
          nearSelection.from <= tailStartPos
            ? nearSelection.from
            : Math.max(1, tailStartPos - 1);
        const notePlainLength =
          tailStartPos > 0
            ? doc.textBetween(0, tailStartPos, "\n\n", leafTextSerializer).length
            : 0;
        const headerSampleEnd = Math.min(doc.content.size, pos + 600);
        const headerSample = doc.textBetween(
          pos,
          headerSampleEnd,
          "\n",
          leafTextSerializer,
        );
        return {
          startChildIndex: i,
          tailStartPos,
          noteEndDocPos,
          notePlainLength,
          summary: parseForwardedSummary(headerSample),
        };
      }
    }
    pos += child.nodeSize;
  }
  return null;
}

function canUseClientRects(): boolean {
  return (
    typeof Range !== "undefined" &&
    typeof Range.prototype.getClientRects === "function"
  );
}

function focusEditorSync(
  ed: Editor,
  caretPos?: number | "start" | "end",
  maxDocPos?: number,
): void {
  if (caretPos !== undefined) {
    const doc = ed.state.doc;
    let docPos: number;
    if (typeof caretPos === "number") {
      docPos = plainTextOffsetToDocPos(doc, caretPos);
    } else if (caretPos === "start") {
      docPos = plainTextOffsetToDocPos(doc, 0);
    } else if (maxDocPos !== undefined) {
      docPos = maxDocPos;
    } else {
      docPos = plainTextOffsetToDocPos(doc, extractEditablePlainText(doc).length);
    }
    if (maxDocPos !== undefined && docPos > maxDocPos) {
      docPos = maxDocPos;
    }
    const tr = ed.state.tr
      .setSelection(TextSelection.create(doc, docPos, docPos))
      .setMeta("addToHistory", false);
    ed.view.dispatch(tr);
  }
  ed.view.dom.focus({ preventScroll: true });
}

function toggleBlockquoteSafe(ed: Editor): void {
  if (ed.isActive("blockquote") || ed.can().toggleBlockquote()) {
    ed.chain().toggleBlockquote().run();
  } else {
    ed.chain().liftListItem("listItem").toggleBlockquote().run();
  }
  ed.view.dom.focus({ preventScroll: true });
}

function runWithHistoryBoundary(ed: Editor, action: () => void): void {
  ed.view.dispatch(closeHistory(ed.state.tr));
  action();
  ed.view.dispatch(closeHistory(ed.state.tr));
}

function leafTextSerializer(node: PMNode): string {
  if (node.type.name === "hardBreak") {
    return "\n";
  }
  return "";
}

function getEditableEndPos(doc: PMNode): number {
  return doc.content.size;
}

function extractEditablePlainText(doc: PMNode): string {
  const endPos = getEditableEndPos(doc);
  if (endPos <= 0) return "";
  return doc.textBetween(0, endPos, "\n\n", leafTextSerializer);
}

function docPosToPlainTextOffset(doc: PMNode, pos: number): number {
  const endPos = getEditableEndPos(doc);
  const clamped = Math.max(0, Math.min(pos, endPos));
  if (clamped <= 0) return 0;
  return doc.textBetween(0, clamped, "\n\n", leafTextSerializer).length;
}

/**
 * Maps a plain-text offset within the editable portion of `doc` back to a valid
 * ProseMirror textblock position.
 */
function plainTextOffsetToDocPos(doc: PMNode, targetOffset: number): number {
  const endPos = getEditableEndPos(doc);
  const clampedTarget = Math.max(0, targetOffset);
  let bestPos = Math.min(1, endPos);

  // Locate the first textblock position in case targetOffset === 0.
  let foundFirstTextblock = false;
  doc.nodesBetween(0, endPos, (node, pos) => {
    if (foundFirstTextblock) return false;
    if (node.isTextblock) {
      bestPos = pos + 1;
      foundFirstTextblock = true;
      return false;
    }
    return true;
  });

  if (clampedTarget === 0) {
    return bestPos;
  }

  let matchedPos = bestPos;
  let found = false;
  doc.nodesBetween(0, endPos, (node, pos) => {
    if (found) return false;
    if (node.isTextblock) {
      const startInside = pos + 1;
      const endInside = pos + node.nodeSize - 1;
      const startOff = docPosToPlainTextOffset(doc, startInside);
      const endOff = docPosToPlainTextOffset(doc, endInside);
      if (clampedTarget <= startOff) {
        matchedPos = startInside;
        found = true;
        return false;
      }
      if (clampedTarget <= endOff) {
        // Walk inside the textblock to find the exact character position.
        let cursor = startInside;
        node.forEach((child, offset) => {
          const childStart = startInside + offset;
          if (child.isText) {
            const textStartOff = docPosToPlainTextOffset(doc, childStart);
            const textEndOff = textStartOff + (child.text?.length ?? 0);
            if (clampedTarget >= textStartOff && clampedTarget <= textEndOff) {
              cursor = childStart + (clampedTarget - textStartOff);
            } else if (clampedTarget > textEndOff) {
              cursor = childStart + child.nodeSize;
            }
          } else if (child.type.name === "hardBreak") {
            const brStartOff = docPosToPlainTextOffset(doc, childStart);
            const brEndOff = brStartOff + 1;
            if (clampedTarget >= brEndOff) {
              cursor = childStart + child.nodeSize;
            }
          }
        });
        matchedPos = cursor;
        found = true;
        return false;
      }
      matchedPos = endInside;
      return false;
    }
    return true;
  });

  return Math.max(0, Math.min(matchedPos, endPos));
}

function serializeEditableHtml(editor: Editor): string {
  const { doc, schema } = editor.state;
  const editableChildren: PMNode[] = [];
  for (let i = 0; i < doc.childCount; i++) {
    editableChildren.push(doc.child(i));
  }
  if (editableChildren.length === 0) return "";
  // A single empty paragraph represents an empty editor body.
  if (
    editableChildren.length === 1 &&
    editableChildren[0].type.name === "paragraph" &&
    editableChildren[0].content.size === 0
  ) {
    return "";
  }
  const fragment = Fragment.fromArray(editableChildren);
  const domFragment = DOMSerializer.fromSchema(schema).serializeFragment(fragment);
  const container = document.createElement("div");
  container.appendChild(domFragment);
  return container.innerHTML;
}

function parseHtmlToSlice(editor: Editor, html: string): Slice {
  const container = document.createElement("div");
  container.innerHTML = html;
  return PMDOMParser.fromSchema(editor.state.schema).parseSlice(container);
}

function parseHtmlToBlockFragment(editor: Editor, html: string): Fragment {
  const container = document.createElement("div");
  container.innerHTML = html || "<p></p>";
  const parsedDoc = PMDOMParser.fromSchema(editor.state.schema).parse(container);
  const children: PMNode[] = [];
  parsedDoc.forEach((child) => {
    children.push(child);
  });
  if (children.length === 0) {
    const paragraph = editor.state.schema.nodes.paragraph?.create();
    if (paragraph) children.push(paragraph);
  }
  return Fragment.fromArray(children);
}

/**
 * Converts plain text directly into ProseMirror paragraph / hardBreak / text nodes
 * without passing through HTML parsing so leading/trailing spaces are preserved verbatim.
 */
function plainTextToBlockFragment(editor: Editor, text: string): Fragment {
  const { schema } = editor.state;
  const paragraphType = schema.nodes.paragraph;
  const hardBreakType = schema.nodes.hardBreak;
  if (!paragraphType) return Fragment.empty;
  if (!text) {
    return Fragment.fromArray([paragraphType.create()]);
  }

  const normalized = text.replace(/\r\n/g, "\n");
  const paragraphs = normalized.split("\n\n");
  const blockNodes: PMNode[] = paragraphs.map((para) => {
    if (!para) {
      return paragraphType.create();
    }
    const lines = para.split("\n");
    const inlineNodes: PMNode[] = [];
    lines.forEach((line, idx) => {
      if (idx > 0 && hardBreakType) {
        inlineNodes.push(hardBreakType.create());
      }
      if (line.length > 0) {
        inlineNodes.push(schema.text(line));
      }
    });
    return paragraphType.create(null, inlineNodes);
  });

  return Fragment.fromArray(blockNodes);
}

/**
 * Custom HardBreak node that preserves `Shift+Enter` for line breaks while
 * intentionally NOT binding `Mod+Enter`, so `Cmd+Enter` bubbles cleanly to the
 * compose send-confirm handler.
 */
const HearthHardBreak = Node.create({
  name: "hardBreak",
  inline: true,
  group: "inline",
  selectable: false,
  parseHTML() {
    return [{ tag: "br" }];
  },
  renderHTML() {
    return ["br"];
  },
  addKeyboardShortcuts() {
    return {
      "Shift-Enter": () => this.editor.commands.insertContent({ type: this.name }),
    };
  },
});

/**
 * Shared collapse/expand row for forwarded originals (HTML and plain text)
 * and future quoted replies. Display-only: never alters document content.
 */
interface ForwardedOriginalToggleProps {
  summary: ForwardedSummary;
  isCollapsed: boolean;
  disabled?: boolean;
  controlsId?: string;
  onToggle: () => void;
}

function ForwardedOriginalToggle({
  summary,
  isCollapsed,
  disabled = false,
  controlsId,
  onToggle,
}: ForwardedOriginalToggleProps) {
  const accessibleName = buildForwardToggleAccessibleName(summary, isCollapsed);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) {
      return;
    }
    if (event.key === "Enter" || event.key === " " || event.key === "Spacebar") {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat && !disabled) {
        onToggle();
      }
    }
  };

  return (
    <button
      type="button"
      className="forwarded-original-toggle"
      aria-expanded={!isCollapsed}
      aria-label={accessibleName}
      aria-controls={controlsId}
      disabled={disabled}
      onClick={onToggle}
      onKeyDown={handleKeyDown}
    >
      <span className="forwarded-original-chevron" aria-hidden="true">
        <Icon name={isCollapsed ? "chevronRight" : "chevronDown"} size={14} />
      </span>
      <span className="forwarded-original-summary">{summary.label}</span>
      <span className="forwarded-original-action" aria-hidden="true">
        {isCollapsed ? "Show" : "Hide"}
      </span>
    </button>
  );
}

function buildInitialEditorContent(
  initialHtml?: string | null,
  initialText?: string,
) {
  if (initialHtml && initialHtml.trim().length > 0) {
    return initialHtml;
  }
  if (initialText && initialText.length > 0) {
    const normalized = initialText.replace(/\r\n/g, "\n");
    const paragraphs = normalized.split("\n\n").map((para) => {
      if (!para) {
        return { type: "paragraph" };
      }
      const lines = para.split("\n");
      const content: Array<Record<string, unknown>> = [];
      lines.forEach((line, idx) => {
        if (idx > 0) content.push({ type: "hardBreak" });
        if (line.length > 0) content.push({ type: "text", text: line });
      });
      return { type: "paragraph", content };
    });
    return { type: "doc", content: paragraphs };
  }
  return "<p></p>";
}

function isFormattingStep(tr: Transaction): boolean {
  for (const step of tr.steps) {
    const json = step.toJSON() as { stepType?: string };
    if (
      json.stepType === "addMark" ||
      json.stepType === "removeMark" ||
      json.stepType === "replaceAround"
    ) {
      return true;
    }
  }
  return false;
}

export const RichTextEditor = forwardRef<RichTextEditorHandle, RichTextEditorProps>(
  function RichTextEditor(
    {
      id,
      className,
      ariaLabel,
      disabled = false,
      placeholder,
      showToolbar = true,
      initialHtml,
      initialText,
      quotedForward = null,
      ghostText = null,
      ghostLoading = false,
      ghostLoadingLabel,
      isForwardInlineGhost = false,
      onAcceptGhost,
      onDismissGhost,
      onChange,
      onSelectionChange,
      onFocus,
      onBlur,
      onCompositionStart,
      onCompositionEnd,
      onKeyDown,
    },
    ref,
  ) {
    const [linkEditorOpen, setLinkEditorOpen] = useState(false);
    const [forwardOriginalCollapsed, setForwardOriginalCollapsed] = useState(true);
    const [, setPlainForwardRevision] = useState(0);
    const quotedContentId = useId();

    // Keep latest callbacks/props in refs so TipTap plugins and handlers never close over stale values.
    const onChangeRef = useRef(onChange);
    onChangeRef.current = onChange;
    const onSelectionChangeRef = useRef(onSelectionChange);
    onSelectionChangeRef.current = onSelectionChange;
    const onFocusRef = useRef(onFocus);
    onFocusRef.current = onFocus;
    const onBlurRef = useRef(onBlur);
    onBlurRef.current = onBlur;
    const onCompositionStartRef = useRef(onCompositionStart);
    onCompositionStartRef.current = onCompositionStart;
    const onCompositionEndRef = useRef(onCompositionEnd);
    onCompositionEndRef.current = onCompositionEnd;
    const onAcceptGhostRef = useRef(onAcceptGhost);
    onAcceptGhostRef.current = onAcceptGhost;
    const onDismissGhostRef = useRef(onDismissGhost);
    onDismissGhostRef.current = onDismissGhost;
    const ghostTextRef = useRef(ghostText);
    ghostTextRef.current = ghostText;
    const ghostLoadingRef = useRef(ghostLoading);
    ghostLoadingRef.current = ghostLoading;
    const isForwardInlineGhostRef = useRef(isForwardInlineGhost);
    isForwardInlineGhostRef.current = isForwardInlineGhost;
    const placeholderRef = useRef(placeholder ?? "");
    placeholderRef.current = placeholder ?? "";
    const quotedForwardRef = useRef<QuotedForwardPayload | null>(quotedForward);
    quotedForwardRef.current = quotedForward;
    const disabledRef = useRef(disabled);
    disabledRef.current = disabled;
    const linkEditorOpenRef = useRef(linkEditorOpen);
    linkEditorOpenRef.current = linkEditorOpen;
    const forwardOriginalCollapsedRef = useRef(forwardOriginalCollapsed);
    forwardOriginalCollapsedRef.current = forwardOriginalCollapsed;
    const lastPlainForwardSigRef = useRef<string | null>(null);

    // Tracks pending Cmd+Shift+V plain-text paste (handles both native paste event and clipboard.readText).
    const plainPastePendingRef = useRef(false);
    const plainPasteSeqRef = useRef(0);
    const suppressChangeRef = useRef(false);

    const openLinkEditor = useCallback(() => {
      if (disabledRef.current) return;
      setLinkEditorOpen(true);
    }, []);

    const closeLinkEditor = useCallback(() => {
      setLinkEditorOpen(false);
    }, []);

    const openLinkEditorRef = useRef(openLinkEditor);
    openLinkEditorRef.current = openLinkEditor;

    const editorRefInternal = useRef<Editor | null>(null);

    const syncPlainForwardState = useCallback((doc: PMNode, forceCollapse: boolean) => {
      const range = !quotedForwardRef.current ? findPlainTextForwardRange(doc) : null;
      const sig = range ? range.summary.label : null;
      if ((forceCollapse || !range) && !forwardOriginalCollapsedRef.current) {
        forwardOriginalCollapsedRef.current = true;
        setForwardOriginalCollapsed(true);
      }
      if (sig !== lastPlainForwardSigRef.current) {
        lastPlainForwardSigRef.current = sig;
        setPlainForwardRevision((n) => n + 1);
      }
    }, []);

    const syncPlainForwardStateRef = useRef(syncPlainForwardState);
    syncPlainForwardStateRef.current = syncPlainForwardState;

    const insertPlainTextInternal = useCallback((ed: Editor, rawText: string) => {
      const normalized = rawText.replace(/\r\n/g, "\n");
      const { state } = ed;
      const editableEnd = getEditableEndPos(state.doc);
      const plainRange =
        !quotedForwardRef.current && forwardOriginalCollapsedRef.current
          ? findPlainTextForwardRange(state.doc)
          : null;
      const maxEnd = plainRange ? plainRange.noteEndDocPos : editableEnd;
      const from = Math.min(state.selection.from, maxEnd);
      const to = Math.min(state.selection.to, maxEnd);

      let tr = closeHistory(state.tr);
      if (from !== state.selection.from || to !== state.selection.to) {
        tr = tr.setSelection(TextSelection.create(state.doc, from, to));
      }

      if (!normalized) {
        if (from !== to) {
          tr = tr.delete(from, to);
          ed.view.dispatch(tr);
          ed.view.dispatch(closeHistory(ed.state.tr));
        }
        return;
      }

      if (normalized.includes("\n\n")) {
        const frag = plainTextToBlockFragment(ed, normalized);
        const slice = new Slice(frag, 1, 1);
        tr = tr.replaceSelection(slice);
      } else if (normalized.includes("\n")) {
        const lines = normalized.split("\n");
        const nodes: PMNode[] = [];
        const hardBreakType = state.schema.nodes.hardBreak;
        lines.forEach((line, idx) => {
          if (idx > 0 && hardBreakType) {
            nodes.push(hardBreakType.create());
          }
          if (line.length > 0) {
            nodes.push(state.schema.text(line));
          }
        });
        tr = tr.replaceSelection(new Slice(Fragment.fromArray(nodes), 0, 0));
      } else {
        tr = tr.replaceSelectionWith(state.schema.text(normalized), false);
      }

      ed.view.dispatch(tr);
      // Close the history group AFTER the insertion so subsequent edits start a fresh undo step.
      ed.view.dispatch(closeHistory(ed.state.tr));
    }, []);

    const insertPlainTextRef = useRef(insertPlainTextInternal);
    insertPlainTextRef.current = insertPlainTextInternal;

    const extensions = useMemo(() => {
      const hearthBehaviorExtension = Extension.create({
        name: "hearthEditorBehavior",
        addProseMirrorPlugins() {
          return [
            // 1. Inline ghost text decoration plugin
            new Plugin({
              key: GHOST_DECORATION_KEY,
              props: {
                decorations(state) {
                  const text = ghostTextRef.current;
                  if (!text || isForwardInlineGhostRef.current) {
                    return DecorationSet.empty;
                  }
                  const editableEnd = getEditableEndPos(state.doc);
                  let pos = state.selection.from;
                  if (pos > editableEnd) {
                    pos = Math.max(1, editableEnd - 1);
                  }
                  // Ensure pos is inside a textblock (not at doc pos 0).
                  const $pos = state.doc.resolve(Math.max(0, Math.min(pos, editableEnd)));
                  if (!$pos.parent.isTextblock) {
                    pos = plainTextOffsetToDocPos(state.doc, 0);
                  }
                  const widget = Decoration.widget(
                    pos,
                    () => {
                      const span = document.createElement("span");
                      span.className = "ghost-editor-text";
                      span.setAttribute("aria-hidden", "true");
                      span.setAttribute("contenteditable", "false");
                      span.textContent = text;
                      return span;
                    },
                    { side: 1, key: `ghost:${text}` },
                  );
                  return DecorationSet.create(state.doc, [widget]);
                },
              },
            }),

            // 2. Placeholder decoration on empty first paragraph
            new Plugin({
              key: PLACEHOLDER_DECORATION_KEY,
              props: {
                decorations(state) {
                  const text = placeholderRef.current;
                  if (
                    !text ||
                    ghostTextRef.current ||
                    ghostLoadingRef.current
                  ) {
                    return DecorationSet.empty;
                  }
                  const plainRange =
                    !quotedForwardRef.current && forwardOriginalCollapsedRef.current
                      ? findPlainTextForwardRange(state.doc)
                      : null;
                  const visibleNoteLength = plainRange
                    ? plainRange.notePlainLength
                    : extractEditablePlainText(state.doc).length;
                  if (visibleNoteLength > 0) {
                    return DecorationSet.empty;
                  }
                  const firstChild = state.doc.firstChild;
                  if (
                    !firstChild ||
                    firstChild.type.name !== "paragraph" ||
                    firstChild.content.size > 0
                  ) {
                    return DecorationSet.empty;
                  }
                  const deco = Decoration.node(0, firstChild.nodeSize, {
                    class: "is-editor-empty",
                    "data-placeholder": text,
                  });
                  return DecorationSet.create(state.doc, [deco]);
                },
              },
            }),

            // 3. History boundary plugin: keep formatting/paste operations as distinct undo steps
            new Plugin({
              key: HISTORY_BOUNDARY_KEY,
              appendTransaction(transactions, _oldState, newState) {
                let needsClose = false;
                for (const tr of transactions) {
                  if (!tr.docChanged || isHistoryTransaction(tr)) continue;
                  if (tr.getMeta("addToHistory") === false) continue;
                  if (tr.getMeta("paste") || isFormattingStep(tr)) {
                    needsClose = true;
                    break;
                  }
                }
                if (!needsClose) return null;
                return closeHistory(newState.tr);
              },
            }),

            // 4. Display-only collapse and edit/selection guard for plain-text forwarded tails
            new Plugin({
              key: PLAIN_FORWARD_PLUGIN_KEY,
              props: {
                decorations(state) {
                  if (quotedForwardRef.current) {
                    return DecorationSet.empty;
                  }
                  const range = findPlainTextForwardRange(state.doc);
                  if (!range) {
                    return DecorationSet.empty;
                  }
                  if (forwardOriginalCollapsedRef.current) {
                    const decos: Decoration[] = [];
                    let pos = 0;
                    for (let i = 0; i < state.doc.childCount; i++) {
                      const child = state.doc.child(i);
                      if (i >= range.startChildIndex) {
                        decos.push(
                          Decoration.node(pos, pos + child.nodeSize, {
                            class: "plain-forward-hidden-block",
                            "aria-hidden": "true",
                          }),
                        );
                      }
                      pos += child.nodeSize;
                    }
                    return DecorationSet.create(state.doc, decos);
                  }
                  const markerChild = state.doc.child(range.startChildIndex);
                  const markerDeco = Decoration.node(
                    range.tailStartPos,
                    range.tailStartPos + markerChild.nodeSize,
                    {
                      class: "plain-forward-marker-expanded",
                    },
                  );
                  return DecorationSet.create(state.doc, [markerDeco]);
                },
              },
              filterTransaction(tr, oldState) {
                if (!tr.docChanged) return true;
                if (tr.getMeta(PLAIN_FORWARD_BYPASS_META)) return true;
                if (quotedForwardRef.current || !forwardOriginalCollapsedRef.current) {
                  return true;
                }
                const oldRange = findPlainTextForwardRange(oldState.doc);
                if (!oldRange) return true;

                let tailPos = oldRange.tailStartPos;
                for (let i = 0; i < tr.steps.length; i++) {
                  const map = tr.mapping.maps[i];
                  let touchesTail = false;
                  map.forEach((_oldStart, oldEnd) => {
                    if (oldEnd > tailPos) {
                      touchesTail = true;
                    }
                  });
                  if (touchesTail) {
                    return false;
                  }
                  tailPos = map.map(tailPos, 1);
                }

                if (tailPos <= 0 || !findPlainTextForwardRange(tr.doc)) {
                  return false;
                }
                return true;
              },
              appendTransaction(transactions, _oldState, newState) {
                if (quotedForwardRef.current || !forwardOriginalCollapsedRef.current) {
                  return null;
                }
                if (transactions.some((tr) => Boolean(tr.getMeta(PLAIN_FORWARD_BYPASS_META)))) {
                  return null;
                }
                const range = findPlainTextForwardRange(newState.doc);
                if (!range) return null;
                const { anchor, head } = newState.selection;
                if (anchor <= range.noteEndDocPos && head <= range.noteEndDocPos) {
                  return null;
                }
                const nextAnchor = Math.min(anchor, range.noteEndDocPos);
                const nextHead = Math.min(head, range.noteEndDocPos);
                return newState.tr
                  .setSelection(TextSelection.create(newState.doc, nextAnchor, nextHead))
                  .setMeta("addToHistory", false);
              },
            }),
          ];
        },
      });

      return [
        StarterKit.configure({
          heading: false,
          code: false,
          codeBlock: false,
          horizontalRule: false,
          trailingNode: false,
          hardBreak: false,
          link: {
            openOnClick: false,
            autolink: false,
            validate: (href) => isSafeLinkUrl(href),
            HTMLAttributes: {
              rel: "noopener noreferrer",
            },
          },
          underline: {},
        }),
        HearthHardBreak,
        hearthBehaviorExtension,
      ];
    }, []);

    const initialContent = useMemo(
      () => buildInitialEditorContent(initialHtml, initialText),
      // Intentionally only evaluated on mount; programmatic resets use imperative methods.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [],
    );

    const editorClasses = [
      "ai-draft-editor",
      "rich-text-editor-content",
      className ?? "",
    ]
      .filter(Boolean)
      .join(" ");

    const editor = useEditor({
      immediatelyRender: typeof window !== "undefined",
      extensions,
      content: initialContent,
      editable: !disabled,
      editorProps: {
        attributes: {
          ...(id ? { id } : {}),
          class: editorClasses,
          role: "textbox",
          "aria-multiline": "true",
          "aria-label": ariaLabel,
          ...(disabled ? { "aria-disabled": "true" } : {}),
        },
        handleScrollToSelection() {
          // Avoid jsdom crashes where Range.prototype.getClientRects is unimplemented.
          return !canUseClientRects();
        },
        handleKeyDown(_view, event) {
          const ed = editorRefInternal.current;
          if (!ed || disabledRef.current) return false;
          if (event.isComposing) return false;

          const hasMod = event.metaKey || event.ctrlKey;
          const lower = event.key.toLowerCase();

          // Tab accepts active ghost suggestion before TipTap list keymaps run.
          if (
            event.key === "Tab" &&
            !event.shiftKey &&
            !hasMod &&
            !event.altKey &&
            ghostTextRef.current &&
            onAcceptGhostRef.current
          ) {
            event.preventDefault();
            event.stopPropagation();
            onAcceptGhostRef.current();
            return true;
          }

          // Esc closes link editor first, then dismisses active ghost suggestion.
          if (event.key === "Escape") {
            if (linkEditorOpenRef.current) {
              event.preventDefault();
              event.stopPropagation();
              setLinkEditorOpen(false);
              focusEditorSync(ed);
              return true;
            }
            if (
              (ghostTextRef.current !== null || ghostLoadingRef.current) &&
              onDismissGhostRef.current
            ) {
              event.preventDefault();
              event.stopPropagation();
              onDismissGhostRef.current();
              return true;
            }
            return false;
          }

          // Prevent forward-delete at the end of the note from crossing into a collapsed plain-text tail.
          if (!quotedForwardRef.current && forwardOriginalCollapsedRef.current) {
            const plainRange = findPlainTextForwardRange(ed.state.doc);
            if (plainRange) {
              const { selection } = ed.state;
              const isForwardDeleteKey =
                event.key === "Delete" ||
                (event.ctrlKey &&
                  !event.metaKey &&
                  !event.altKey &&
                  !event.shiftKey &&
                  lower === "d");
              if (
                isForwardDeleteKey &&
                selection.empty &&
                selection.from >= plainRange.noteEndDocPos
              ) {
                event.preventDefault();
                return true;
              }
            }
          }

          if (!hasMod || event.altKey) {
            return false;
          }

          // Cmd+Enter must bubble untouched to ComposeModal / ReplyDraftCard send handler.
          if (event.key === "Enter") {
            return false;
          }

          // Select All: Cmd+A / Ctrl+A selects the editable note (excluding any collapsed
          // plain-text forward tail) and works reliably across macOS, Linux, and jsdom.
          if (!event.shiftKey && lower === "a") {
            event.preventDefault();
            const { doc } = ed.state;
            const plainRange =
              !quotedForwardRef.current && forwardOriginalCollapsedRef.current
                ? findPlainTextForwardRange(doc)
                : null;
            if (plainRange) {
              const selection = TextSelection.between(
                doc.resolve(0),
                doc.resolve(plainRange.noteEndDocPos),
              );
              ed.view.dispatch(
                ed.state.tr.setSelection(selection).setMeta("addToHistory", false),
              );
            } else {
              ed.commands.selectAll();
            }
            return true;
          }

          // Cmd+K: open inline link editor and prevent global command palette.
          if (!event.shiftKey && lower === "k") {
            event.preventDefault();
            event.stopPropagation();
            openLinkEditorRef.current();
            return true;
          }

          // Inline formatting shortcuts (explicitly match both metaKey and ctrlKey across macOS & jsdom).
          if (!event.shiftKey && lower === "b") {
            event.preventDefault();
            runWithHistoryBoundary(ed, () => {
              ed.chain().toggleBold().run();
              focusEditorSync(ed);
            });
            return true;
          }
          if (!event.shiftKey && lower === "i") {
            event.preventDefault();
            runWithHistoryBoundary(ed, () => {
              ed.chain().toggleItalic().run();
              focusEditorSync(ed);
            });
            return true;
          }
          if (!event.shiftKey && lower === "u") {
            event.preventDefault();
            runWithHistoryBoundary(ed, () => {
              ed.chain().toggleUnderline().run();
              focusEditorSync(ed);
            });
            return true;
          }
          if (event.shiftKey && lower === "s") {
            event.preventDefault();
            runWithHistoryBoundary(ed, () => {
              ed.chain().toggleStrike().run();
              focusEditorSync(ed);
            });
            return true;
          }

          // Block formatting shortcuts: Cmd+Shift+7 (numbered list), 8 (bulleted list), 9 (blockquote).
          if (event.shiftKey) {
            if (event.key === "7" || event.key === "&" || event.code === "Digit7") {
              event.preventDefault();
              runWithHistoryBoundary(ed, () => {
                ed.chain().toggleOrderedList().run();
                focusEditorSync(ed);
              });
              return true;
            }
            if (event.key === "8" || event.key === "*" || event.code === "Digit8") {
              event.preventDefault();
              runWithHistoryBoundary(ed, () => {
                ed.chain().toggleBulletList().run();
                focusEditorSync(ed);
              });
              return true;
            }
            if (event.key === "9" || event.key === "(" || event.code === "Digit9") {
              event.preventDefault();
              runWithHistoryBoundary(ed, () => toggleBlockquoteSafe(ed));
              return true;
            }
          }

          // Cmd+Shift+V: paste as plain text (single undoable step).
          if (event.shiftKey && lower === "v") {
            event.preventDefault();
            plainPastePendingRef.current = true;
            const seq = ++plainPasteSeqRef.current;

            // Reset the pending paste-event flag shortly after if no paste event arrives.
            setTimeout(() => {
              if (plainPasteSeqRef.current === seq) {
                plainPastePendingRef.current = false;
              }
            }, 50);

            // On macOS WKWebView (no native paste_and_match_style menu item), read clipboard text directly
            // if a synchronous paste event does not immediately consume the flag.
            if (
              typeof navigator !== "undefined" &&
              navigator.clipboard &&
              typeof navigator.clipboard.readText === "function"
            ) {
              void Promise.resolve()
                .then(() => {
                  if (!plainPastePendingRef.current || plainPasteSeqRef.current !== seq) {
                    return null;
                  }
                  return navigator.clipboard.readText();
                })
                .then((text) => {
                  if (
                    typeof text === "string" &&
                    plainPastePendingRef.current &&
                    plainPasteSeqRef.current === seq &&
                    editorRefInternal.current
                  ) {
                    plainPastePendingRef.current = false;
                    insertPlainTextRef.current(editorRefInternal.current, text);
                  }
                })
                .catch(() => {
                  if (plainPasteSeqRef.current === seq) {
                    plainPastePendingRef.current = false;
                  }
                });
            }
            return true;
          }

          // Undo / Redo: Cmd+Z, Cmd+Shift+Z, Ctrl+Y (works reliably across macOS, Linux, and jsdom).
          if (lower === "z") {
            event.preventDefault();
            if (event.shiftKey) {
              ed.commands.redo();
            } else {
              ed.commands.undo();
            }
            return true;
          }
          if (!event.shiftKey && lower === "y" && event.ctrlKey && !event.metaKey) {
            event.preventDefault();
            ed.commands.redo();
            return true;
          }

          return false;
        },
        handlePaste(_view, event) {
          const ed = editorRefInternal.current;
          if (!ed || disabledRef.current) return false;

          const clipboard = event.clipboardData;
          if (!clipboard) return false;

          const forcePlain = plainPastePendingRef.current;
          if (forcePlain) {
            plainPastePendingRef.current = false;
            plainPasteSeqRef.current += 1;
          }

          const rawHtml = forcePlain ? "" : clipboard.getData("text/html");
          const rawText = clipboard.getData("text/plain");

          if (rawHtml && rawHtml.trim().length > 0) {
            event.preventDefault();
            const sanitized = sanitizePastedHtml(rawHtml);
            if (sanitized.trim().length > 0) {
              const slice = parseHtmlToSlice(ed, sanitized);
              const tr = closeHistory(ed.state.tr)
                .replaceSelection(slice)
                .setMeta("paste", true);
              ed.view.dispatch(tr);
              ed.view.dispatch(closeHistory(ed.state.tr));
            } else if (rawText) {
              insertPlainTextRef.current(ed, rawText);
            }
            return true;
          }

          if (rawText !== undefined && rawText !== null) {
            event.preventDefault();
            insertPlainTextRef.current(ed, rawText);
            return true;
          }

          return false;
        },
      },
      onUpdate({ editor: ed }) {
        const doc = ed.state.doc;
        syncPlainForwardStateRef.current(doc, false);
        if (suppressChangeRef.current) return;
        const plainText = extractEditablePlainText(doc);
        const html = serializeEditableHtml(ed);
        const selectionStart = docPosToPlainTextOffset(doc, ed.state.selection.from);
        const selectionEnd = docPosToPlainTextOffset(doc, ed.state.selection.to);
        onChangeRef.current?.({
          html,
          plainText,
          selectionStart,
          selectionEnd,
        });
      },
      onSelectionUpdate({ editor: ed, transaction }) {
        if (suppressChangeRef.current || transaction.docChanged) return;
        const doc = ed.state.doc;
        const start = docPosToPlainTextOffset(doc, ed.state.selection.from);
        const end = docPosToPlainTextOffset(doc, ed.state.selection.to);
        onSelectionChangeRef.current?.({ start, end });
      },
      onFocus() {
        onFocusRef.current?.();
      },
      onBlur() {
        onBlurRef.current?.();
      },
    });

    editorRefInternal.current = editor;

    // Keep editable state synced with `disabled` prop.
    useEffect(() => {
      if (!editor) return;
      editor.setEditable(!disabled, false);
      const dom = editor.view.dom;
      if (disabled) {
        dom.setAttribute("aria-disabled", "true");
      } else {
        dom.removeAttribute("aria-disabled");
      }
    }, [editor, disabled]);

    // Keep dynamic DOM attributes (id, className, ariaLabel) synced.
    useEffect(() => {
      if (!editor) return;
      const dom = editor.view.dom;
      if (id) dom.id = id;
      else dom.removeAttribute("id");
      dom.setAttribute("aria-label", ariaLabel);
      dom.className = `ProseMirror ${editorClasses}`;
    }, [editor, id, ariaLabel, editorClasses]);

    // Sync macOS WKWebView native Edit > Undo / Redo (`beforeinput` historyUndo / historyRedo).
    useEffect(() => {
      if (!editor) return;
      const dom = editor.view.dom;
      const handleBeforeInput = (event: Event) => {
        const inputEvent = event as InputEvent;
        if (inputEvent.defaultPrevented) return;
        if (
          !quotedForwardRef.current &&
          forwardOriginalCollapsedRef.current &&
          (inputEvent.inputType === "deleteContentForward" ||
            inputEvent.inputType === "deleteWordForward" ||
            inputEvent.inputType === "deleteSoftLineForward" ||
            inputEvent.inputType === "deleteHardLineForward")
        ) {
          const plainRange = findPlainTextForwardRange(editor.state.doc);
          if (
            plainRange &&
            editor.state.selection.empty &&
            editor.state.selection.from >= plainRange.noteEndDocPos
          ) {
            inputEvent.preventDefault();
            return;
          }
        }
        if (inputEvent.inputType === "historyUndo") {
          inputEvent.preventDefault();
          editor.commands.undo();
        } else if (inputEvent.inputType === "historyRedo") {
          inputEvent.preventDefault();
          editor.commands.redo();
        }
      };
      const handleCompositionStartDom = () => {
        onCompositionStartRef.current?.();
      };
      const handleCompositionEndDom = () => {
        const doc = editor.state.doc;
        onCompositionEndRef.current?.({
          html: serializeEditableHtml(editor),
          plainText: extractEditablePlainText(doc),
          selectionStart: docPosToPlainTextOffset(doc, editor.state.selection.from),
          selectionEnd: docPosToPlainTextOffset(doc, editor.state.selection.to),
        });
      };
      dom.addEventListener("beforeinput", handleBeforeInput);
      dom.addEventListener("compositionstart", handleCompositionStartDom);
      dom.addEventListener("compositionend", handleCompositionEndDom);
      return () => {
        dom.removeEventListener("beforeinput", handleBeforeInput);
        dom.removeEventListener("compositionstart", handleCompositionStartDom);
        dom.removeEventListener("compositionend", handleCompositionEndDom);
      };
    }, [editor]);

    const quotedForwardKey = quotedForward
      ? `${quotedForward.headerText}\0${quotedForward.bodyHtml}`
      : null;

    // Reset collapse state to collapsed whenever an HTML forward appears, changes, or clears.
    useEffect(() => {
      forwardOriginalCollapsedRef.current = true;
      setForwardOriginalCollapsed(true);
      if (!editor) return;
      const tr = editor.state.tr
        .setMeta(PLAIN_FORWARD_PLUGIN_KEY, { collapsed: true, quotedForwardKey })
        .setMeta("addToHistory", false);
      editor.view.dispatch(tr);
    }, [editor, quotedForwardKey]);

    const toggleForwardOriginal = useCallback(() => {
      const nextCollapsed = !forwardOriginalCollapsedRef.current;
      forwardOriginalCollapsedRef.current = nextCollapsed;
      setForwardOriginalCollapsed(nextCollapsed);
      const ed = editorRefInternal.current;
      if (!ed) return;
      let tr = ed.state.tr
        .setMeta(PLAIN_FORWARD_PLUGIN_KEY, { collapsed: nextCollapsed })
        .setMeta("addToHistory", false);
      if (nextCollapsed && !quotedForwardRef.current) {
        const range = findPlainTextForwardRange(ed.state.doc);
        if (
          range &&
          (ed.state.selection.from > range.noteEndDocPos ||
            ed.state.selection.to > range.noteEndDocPos)
        ) {
          tr = tr.setSelection(
            TextSelection.create(
              ed.state.doc,
              range.noteEndDocPos,
              range.noteEndDocPos,
            ),
          );
        }
      }
      ed.view.dispatch(tr);
    }, []);

    // Refresh ghost / placeholder decorations whenever those props change.
    useEffect(() => {
      if (!editor) return;
      const tr = editor.state.tr
        .setMeta(GHOST_DECORATION_KEY, {
          ghostText,
          ghostLoading,
          isForwardInlineGhost,
          placeholder,
        })
        .setMeta("addToHistory", false);
      editor.view.dispatch(tr);
    }, [editor, ghostText, ghostLoading, isForwardInlineGhost, placeholder]);

    // Expose imperative adapter handle for ComposeModal, ReplyDraftCard, and useGhostAutocomplete.
    useImperativeHandle(
      ref,
      (): RichTextEditorHandle => ({
        focus(caretPos) {
          const ed = editorRefInternal.current;
          if (!ed) return;
          const plainRange =
            !quotedForwardRef.current && forwardOriginalCollapsedRef.current
              ? findPlainTextForwardRange(ed.state.doc)
              : null;
          focusEditorSync(ed, caretPos, plainRange?.noteEndDocPos);
        },
        scrollIntoView(options) {
          editorRefInternal.current?.view.dom.scrollIntoView?.(options);
        },
        isFocused() {
          const ed = editorRefInternal.current;
          if (!ed) return false;
          if (typeof document !== "undefined") {
            const active = document.activeElement;
            if (active === ed.view.dom) return true;
            if (active && ed.view.dom.contains(active)) return true;
          }
          return ed.isFocused;
        },
        getSelection() {
          const ed = editorRefInternal.current;
          if (!ed) return null;
          const doc = ed.state.doc;
          return {
            start: docPosToPlainTextOffset(doc, ed.state.selection.from),
            end: docPosToPlainTextOffset(doc, ed.state.selection.to),
          };
        },
        setSelectionRange(start, end) {
          const ed = editorRefInternal.current;
          if (!ed) return;
          const doc = ed.state.doc;
          const fromPos = plainTextOffsetToDocPos(doc, start);
          const toPos = plainTextOffsetToDocPos(doc, end ?? start);
          const tr = ed.state.tr
            .setSelection(TextSelection.create(doc, fromPos, toPos))
            .setMeta("addToHistory", false);
          ed.view.dispatch(tr);
        },
        getPlainText() {
          const ed = editorRefInternal.current;
          if (!ed) return "";
          return extractEditablePlainText(ed.state.doc);
        },
        getHtml() {
          const ed = editorRefInternal.current;
          if (!ed) return "";
          return serializeEditableHtml(ed);
        },
        getEditorElement() {
          return editorRefInternal.current?.view.dom ?? null;
        },
        insertPlainText(text) {
          const ed = editorRefInternal.current;
          if (!ed) return;
          insertPlainTextInternal(ed, text);
        },
        replaceWithPlainText(text) {
          const ed = editorRefInternal.current;
          if (!ed) return;
          const { doc } = ed.state;
          const editableEnd = getEditableEndPos(doc);
          const fragment = plainTextToBlockFragment(ed, text);
          let tr = closeHistory(ed.state.tr)
            .replaceWith(0, editableEnd, fragment)
            .setMeta(PLAIN_FORWARD_BYPASS_META, true);
          const newEditableEnd = getEditableEndPos(tr.doc);
          const caretPos = plainTextOffsetToDocPos(
            tr.doc,
            extractEditablePlainText(tr.doc).length,
          );
          tr = tr.setSelection(
            TextSelection.create(tr.doc, Math.min(caretPos, newEditableEnd)),
          );
          ed.view.dispatch(tr);
          ed.view.dispatch(closeHistory(ed.state.tr));
          syncPlainForwardState(ed.state.doc, false);
        },
        setContentFromHtml(html) {
          const ed = editorRefInternal.current;
          if (!ed) return;
          suppressChangeRef.current = true;
          try {
            const { doc } = ed.state;
            const editableEnd = getEditableEndPos(doc);
            const fragment = parseHtmlToBlockFragment(ed, html || "<p></p>");
            const tr = ed.state.tr
              .replaceWith(0, editableEnd, fragment)
              .setMeta(PLAIN_FORWARD_BYPASS_META, true)
              .setMeta("addToHistory", false);
            ed.view.dispatch(tr);
            syncPlainForwardState(ed.state.doc, true);
            ed.view.dispatch(
              ed.state.tr
                .setMeta(PLAIN_FORWARD_PLUGIN_KEY, {
                  collapsed: forwardOriginalCollapsedRef.current,
                })
                .setMeta("addToHistory", false),
            );
          } finally {
            suppressChangeRef.current = false;
          }
        },
        setContentFromPlainText(text) {
          const ed = editorRefInternal.current;
          if (!ed) return;
          suppressChangeRef.current = true;
          try {
            const { doc } = ed.state;
            const editableEnd = getEditableEndPos(doc);
            const fragment = plainTextToBlockFragment(ed, text);
            const tr = ed.state.tr
              .replaceWith(0, editableEnd, fragment)
              .setMeta(PLAIN_FORWARD_BYPASS_META, true)
              .setMeta("addToHistory", false);
            ed.view.dispatch(tr);
            syncPlainForwardState(ed.state.doc, true);
            ed.view.dispatch(
              ed.state.tr
                .setMeta(PLAIN_FORWARD_PLUGIN_KEY, {
                  collapsed: forwardOriginalCollapsedRef.current,
                })
                .setMeta("addToHistory", false),
            );
          } finally {
            suppressChangeRef.current = false;
          }
        },
        undo() {
          const ed = editorRefInternal.current;
          if (!ed) return false;
          return ed.commands.undo();
        },
        redo() {
          const ed = editorRefInternal.current;
          if (!ed) return false;
          return ed.commands.redo();
        },
        openLinkEditor() {
          openLinkEditor();
        },
      }),
      [insertPlainTextInternal, openLinkEditor, syncPlainForwardState],
    );

    const sanitizedQuotedForwardHtml = useMemo(
      () => (quotedForward ? sanitizeForwardHtml(quotedForward.bodyHtml) : ""),
      [quotedForward],
    );
    const quotedForwardSummary = useMemo(
      () => (quotedForward ? parseForwardedSummary(quotedForward.headerText) : null),
      [quotedForward],
    );
    const plainForwardRange =
      !quotedForward && editor ? findPlainTextForwardRange(editor.state.doc) : null;
    if (plainForwardRange && lastPlainForwardSigRef.current === null) {
      lastPlainForwardSigRef.current = plainForwardRange.summary.label;
    }

    const hasForwardedOriginal = Boolean(quotedForward || plainForwardRange);
    const isCollapsedForwardActive =
      hasForwardedOriginal && forwardOriginalCollapsed;

    const showGhostText = Boolean(ghostText);
    const showGhostLoading = Boolean(ghostLoading && ghostLoadingLabel && !showGhostText);

    return (
      <div
        className={`rich-text-editor-root${
          isCollapsedForwardActive ? " has-collapsed-forward" : ""
        }`}
        onKeyDown={onKeyDown}
      >
        {showToolbar && (
          <FormatToolbar
            editor={editor}
            disabled={disabled}
            linkEditorOpen={linkEditorOpen}
            onOpenLinkEditor={openLinkEditor}
            onCloseLinkEditor={closeLinkEditor}
          />
        )}

        <div
          className={`compose-editor-wrap ghost-editor-wrap ${
            showGhostText ? "has-ghost" : ""
          } ${isForwardInlineGhost && showGhostText ? "is-forward-ghost" : ""}`}
        >
          {showGhostLoading && (
            <div
              className={`ghost-editor-overlay ghost-editor-loading ${
                isForwardInlineGhost ? "is-inline-block" : ""
              }`}
              aria-live="polite"
            >
              <span className="hearth-icon-label">
                <Icon name="sparkle" size={14} />
                <span>{ghostLoadingLabel}</span>
              </span>
            </div>
          )}

          {showGhostText && isForwardInlineGhost && (
            <div
              aria-hidden="true"
              className="ghost-editor-overlay ghost-editor-text is-inline-block"
            >
              {ghostText}
            </div>
          )}

          <EditorContent
            editor={editor}
            className="rich-text-editor-surface"
            data-placeholder={placeholder || undefined}
          />

          {showGhostText && (
            <div className="ghost-hint-pill">
              <button
                type="button"
                className="btn-triage ghost-accept-btn"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  onAcceptGhost?.();
                  if (editor) focusEditorSync(editor);
                }}
              >
                <KeyboardHint>Tab</KeyboardHint>
                <span>accept</span>
              </button>
              <span className="ghost-hint-sep" aria-hidden="true">
                ·
              </span>
              <button
                type="button"
                className="ghost-dismiss-btn"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  onDismissGhost?.();
                  if (editor) focusEditorSync(editor);
                }}
              >
                <KeyboardHint>Esc</KeyboardHint>
                <span>dismiss</span>
              </button>
            </div>
          )}
        </div>

        {quotedForward && quotedForwardSummary && (
          <div
            className={`quoted-forward-block${
              forwardOriginalCollapsed ? " is-collapsed" : ""
            }`}
            data-quoted-forward="true"
            data-forward-collapsed={forwardOriginalCollapsed ? "true" : "false"}
            contentEditable={false}
            aria-label="Forwarded message"
          >
            <ForwardedOriginalToggle
              summary={quotedForwardSummary}
              isCollapsed={forwardOriginalCollapsed}
              disabled={disabled}
              controlsId={quotedContentId}
              onToggle={toggleForwardOriginal}
            />
            <div
              id={quotedContentId}
              className="quoted-forward-content"
              hidden={forwardOriginalCollapsed}
            >
              <div className="quoted-forward-header">
                {quotedForward.headerText.trim()}
              </div>
              <div
                className="quoted-forward-body"
                // eslint-disable-next-line react/no-danger -- sanitized via sanitizeForwardHtml (DOMPurify)
                dangerouslySetInnerHTML={{ __html: sanitizedQuotedForwardHtml }}
              />
            </div>
          </div>
        )}

        {!quotedForward && plainForwardRange && (
          <div
            className={`plain-forward-block${
              forwardOriginalCollapsed ? " is-collapsed" : ""
            }`}
            data-plain-forward="true"
            data-forward-collapsed={forwardOriginalCollapsed ? "true" : "false"}
          >
            <ForwardedOriginalToggle
              summary={plainForwardRange.summary}
              isCollapsed={forwardOriginalCollapsed}
              disabled={disabled}
              onToggle={toggleForwardOriginal}
            />
          </div>
        )}
      </div>
    );
  },
);
