import {
  forwardRef,
  useCallback,
  useEffect,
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

const QUOTED_FORWARD_NODE_NAME = "quotedForward";
const QUOTED_FORWARD_SYNC_META = "hearthQuotedForwardSync";
const GHOST_DECORATION_KEY = new PluginKey("hearthGhostDecoration");
const HISTORY_BOUNDARY_KEY = new PluginKey("hearthHistoryBoundary");
const QUOTED_FORWARD_GUARD_KEY = new PluginKey("hearthQuotedForwardGuard");
const PLACEHOLDER_DECORATION_KEY = new PluginKey("hearthPlaceholderDecoration");

function canUseClientRects(): boolean {
  return (
    typeof Range !== "undefined" &&
    typeof Range.prototype.getClientRects === "function"
  );
}

function focusEditorSync(
  ed: Editor,
  caretPos?: number | "start" | "end",
): void {
  if (caretPos !== undefined) {
    const doc = ed.state.doc;
    let docPos: number;
    if (typeof caretPos === "number") {
      docPos = plainTextOffsetToDocPos(doc, caretPos);
    } else if (caretPos === "start") {
      docPos = plainTextOffsetToDocPos(doc, 0);
    } else {
      docPos = plainTextOffsetToDocPos(doc, extractEditablePlainText(doc).length);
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

/**
 * Returns the ProseMirror document offset immediately before any trailing
 * `quotedForward` block, or `doc.content.size` when none is present.
 */
function getEditableEndPos(doc: PMNode): number {
  let pos = 0;
  for (let i = 0; i < doc.childCount; i++) {
    const child = doc.child(i);
    if (child.type.name === QUOTED_FORWARD_NODE_NAME) {
      return pos;
    }
    pos += child.nodeSize;
  }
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
    if (node.type.name === QUOTED_FORWARD_NODE_NAME) return false;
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
    if (node.type.name === QUOTED_FORWARD_NODE_NAME) return false;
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
    const child = doc.child(i);
    if (child.type.name === QUOTED_FORWARD_NODE_NAME) break;
    editableChildren.push(child);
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
    if (child.type.name !== QUOTED_FORWARD_NODE_NAME) {
      children.push(child);
    }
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
 * Non-editable ProseMirror atom block node for forwarded HTML emails.
 * Renders the unchanged `"---------- Forwarded message ----------"` header
 * and the sanitized HTML original inside a `contenteditable="false"` container.
 */
const QuotedForwardNode = Node.create({
  name: QUOTED_FORWARD_NODE_NAME,
  group: "block",
  atom: true,
  selectable: false,
  draggable: false,
  isolating: true,

  addAttributes() {
    return {
      headerText: {
        default: "",
      },
      bodyHtml: {
        default: "",
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-quoted-forward="true"]' }];
  },

  renderHTML({ node }) {
    return [
      "div",
      {
        "data-quoted-forward": "true",
        class: "quoted-forward-block",
        contenteditable: "false",
      },
      String(node.attrs.headerText ?? ""),
    ];
  },

  addNodeView() {
    return ({ node }) => {
      const dom = document.createElement("div");
      dom.className = "quoted-forward-block";
      dom.setAttribute("data-quoted-forward", "true");
      dom.setAttribute("contenteditable", "false");
      dom.setAttribute("aria-label", "Forwarded message");

      const headerEl = document.createElement("div");
      headerEl.className = "quoted-forward-header";
      headerEl.textContent = String(node.attrs.headerText ?? "").trim();

      const bodyEl = document.createElement("div");
      bodyEl.className = "quoted-forward-body";
      bodyEl.innerHTML = sanitizeForwardHtml(String(node.attrs.bodyHtml ?? ""));

      dom.appendChild(headerEl);
      dom.appendChild(bodyEl);

      return {
        dom,
        update(updatedNode) {
          if (updatedNode.type.name !== QUOTED_FORWARD_NODE_NAME) {
            return false;
          }
          headerEl.textContent = String(updatedNode.attrs.headerText ?? "").trim();
          bodyEl.innerHTML = sanitizeForwardHtml(
            String(updatedNode.attrs.bodyHtml ?? ""),
          );
          return true;
        },
        stopEvent() {
          return true;
        },
        ignoreMutation() {
          return true;
        },
      };
    };
  },
});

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

    const insertPlainTextInternal = useCallback((ed: Editor, rawText: string) => {
      const normalized = rawText.replace(/\r\n/g, "\n");
      const { state } = ed;
      const editableEnd = getEditableEndPos(state.doc);
      const from = Math.min(state.selection.from, editableEnd);
      const to = Math.min(state.selection.to, editableEnd);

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
                  const editableText = extractEditablePlainText(state.doc);
                  if (editableText.length > 0) {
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

            // 4. Protect non-editable quotedForward block from accidental deletion
            new Plugin({
              key: QUOTED_FORWARD_GUARD_KEY,
              appendTransaction(transactions, _oldState, newState) {
                const targetForward = quotedForwardRef.current;
                if (!targetForward) return null;
                const isSync = transactions.some((tr) =>
                  Boolean(tr.getMeta(QUOTED_FORWARD_SYNC_META)),
                );
                if (isSync) return null;
                const docChanged = transactions.some((tr) => tr.docChanged);
                if (!docChanged) return null;

                let hasForward = false;
                let hasEditableBlock = false;
                newState.doc.forEach((child) => {
                  if (child.type.name === QUOTED_FORWARD_NODE_NAME) {
                    hasForward = true;
                  } else {
                    hasEditableBlock = true;
                  }
                });

                if (hasForward && hasEditableBlock) return null;

                const tr = newState.tr
                  .setMeta(QUOTED_FORWARD_SYNC_META, true)
                  .setMeta("addToHistory", false);
                if (!hasEditableBlock) {
                  const p = newState.schema.nodes.paragraph?.create();
                  if (p) {
                    tr.insert(0, p);
                  }
                }
                if (!hasForward) {
                  const nodeType = newState.schema.nodes[QUOTED_FORWARD_NODE_NAME];
                  if (nodeType) {
                    const node = nodeType.create({
                      headerText: targetForward.headerText,
                      bodyHtml: targetForward.bodyHtml,
                    });
                    tr.insert(tr.doc.content.size, node);
                  }
                }
                return tr;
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
        QuotedForwardNode,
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

          if (!hasMod || event.altKey) {
            return false;
          }

          // Cmd+Enter must bubble untouched to ComposeModal / ReplyDraftCard send handler.
          if (event.key === "Enter") {
            return false;
          }

          // Select All: Cmd+A / Ctrl+A selects the editable body (excluding any non-editable
          // quotedForward block) and works reliably across macOS, Linux, and jsdom.
          if (!event.shiftKey && lower === "a") {
            event.preventDefault();
            const { doc } = ed.state;
            const editableEnd = getEditableEndPos(doc);
            if (editableEnd < doc.content.size) {
              const selection = TextSelection.between(
                doc.resolve(0),
                doc.resolve(editableEnd),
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
        if (suppressChangeRef.current) return;
        const doc = ed.state.doc;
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

    // Sync non-editable `quotedForward` block into the ProseMirror document.
    useEffect(() => {
      if (!editor) return;
      const { doc, schema } = editor.state;
      const nodeType = schema.nodes[QUOTED_FORWARD_NODE_NAME];
      if (!nodeType) return;

      let existingPos: number | null = null;
      let existingNode: PMNode | null = null;
      let offset = 0;
      for (let i = 0; i < doc.childCount; i++) {
        const child = doc.child(i);
        if (child.type.name === QUOTED_FORWARD_NODE_NAME) {
          existingPos = offset;
          existingNode = child;
          break;
        }
        offset += child.nodeSize;
      }

      if (!quotedForward) {
        if (existingPos !== null && existingNode !== null) {
          suppressChangeRef.current = true;
          try {
            const tr = editor.state.tr
              .delete(existingPos, existingPos + existingNode.nodeSize)
              .setMeta(QUOTED_FORWARD_SYNC_META, true)
              .setMeta("addToHistory", false);
            editor.view.dispatch(tr);
          } finally {
            suppressChangeRef.current = false;
          }
        }
        return;
      }

      const nextHeader = quotedForward.headerText;
      const nextBodyHtml = sanitizeForwardHtml(quotedForward.bodyHtml);
      if (
        existingNode &&
        existingNode.attrs.headerText === nextHeader &&
        existingNode.attrs.bodyHtml === nextBodyHtml
      ) {
        return;
      }

      suppressChangeRef.current = true;
      try {
        const newNode = nodeType.create({
          headerText: nextHeader,
          bodyHtml: nextBodyHtml,
        });
        const tr = editor.state.tr
          .setMeta(QUOTED_FORWARD_SYNC_META, true)
          .setMeta("addToHistory", false);
        if (existingPos !== null && existingNode !== null) {
          tr.replaceWith(existingPos, existingPos + existingNode.nodeSize, newNode);
        } else {
          tr.insert(doc.content.size, newNode);
        }
        editor.view.dispatch(tr);
      } finally {
        suppressChangeRef.current = false;
      }
    }, [editor, quotedForward]);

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
          focusEditorSync(ed, caretPos);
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
          let tr = closeHistory(ed.state.tr).replaceWith(0, editableEnd, fragment);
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
              .setMeta("addToHistory", false);
            ed.view.dispatch(tr);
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
              .setMeta("addToHistory", false);
            ed.view.dispatch(tr);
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
      [insertPlainTextInternal, openLinkEditor],
    );

    const showGhostText = Boolean(ghostText);
    const showGhostLoading = Boolean(ghostLoading && ghostLoadingLabel && !showGhostText);

    return (
      <div className="rich-text-editor-root" onKeyDown={onKeyDown}>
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
      </div>
    );
  },
);
