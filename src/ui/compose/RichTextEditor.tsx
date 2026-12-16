import {
  formatShortcut,
  isAltGraph,
  isWindows,
  matchesPlatformModAltKey,
} from "../shared/platform";
import {
  createElement,
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import {
  EditorContent,
  Extension,
  Node,
  useEditor,
  type Editor,
} from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import {
  DOMParser as PMDOMParser,
  DOMSerializer,
  Fragment,
  Slice,
  type Node as PMNode,
} from "@tiptap/pm/model";
import {
  NodeSelection,
  Plugin,
  PluginKey,
  TextSelection,
  type Transaction,
} from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { closeHistory, isHistoryTransaction } from "@tiptap/pm/history";
import type { PrivacyBadge } from "../../contracts/types";
import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import type { AiPromptScope, AiRewriteAction } from "./aiStatus";
import { AskAiBar } from "./AskAiBar";
import {
  extractPastedHtmlImages,
  isSafeLinkUrl,
  sanitizeContentId,
  sanitizeForwardHtml,
  sanitizePastedHtml,
  type QuotedForwardPayload,
} from "./composeHtml";
import {
  HearthInlineImage,
  INLINE_IMAGE_NODE_NAME,
  defaultAltTextFromFilename,
  type InlineImageNodeAttrs,
  type InlineImageSizePreset,
  type InlineImageStatus,
} from "./inlineImageExtension";
import { LinkPopover } from "./FormatToolbar";
import { InlineDiffBar } from "./InlineDiffBar";
import {
  DiffInsMark,
  INLINE_DIFF_BYPASS_META,
  InlineDiffExtension,
  acceptInlineDiffInEditor,
  applyInlineDiffToEditor,
  formatDiffActionLabel,
  getCurrentParagraphRange,
  rejectInlineDiffInEditor,
  type InlineDiffSession,
} from "./inlineDiffExtension";
import { SelectionToolbar } from "./SelectionToolbar";
import {
  SlashMenu,
  findFirstEnabledSlashIndex,
  findNextEnabledSlashIndex,
  getSlashMenuItems,
  type SlashCommandId,
} from "./SlashMenu";
import type { ComposeBodyAdapter, ComposeBodySelection } from "./useGhostAutocomplete";
import "./editor.css";

export type {
  InlineImageNodeAttrs,
  InlineImageSizePreset,
  InlineImageStatus,
};

export interface ForwardInlineImageState {
  status: "loading" | "ready" | "error";
  attachmentId?: string;
  url?: string;
}

export interface RichTextEditorHandle extends ComposeBodyAdapter {
  openAskAi: () => void;
  isDiffActive: () => boolean;
  pulseDiffBar: () => void;
  startPendingAiDraftReview: (text: string, label?: string) => void;
  getCleanHtml: () => string;
  getCleanPlainText: () => string;
  insertSignature: (html: string, plainText: string) => boolean;
  insertInlineImage: (attrs: InlineImageNodeAttrs, pos?: number | null) => void;
  updateInlineImage: (
    attachmentId: string,
    patch: Partial<InlineImageNodeAttrs>,
  ) => void;
  removeInlineImage: (attachmentId: string) => void;
  getInlineImageIds: () => string[];
}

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
  /** Optional collapsed quoted thread shown behind "•••" on replies. */
  quotedReply?: { attribution: string; bodyText: string } | null;
  quotedReplyExpanded?: boolean;
  onQuotedReplyExpandedChange?: (expanded: boolean) => void;
  /** Privacy destination badge displayed inside Ask AI and Inline Diff bars. */
  privacyBadge?: PrivacyBadge | null;
  /** When true, local AI is unreachable: suppresses ghost and disables AI actions. */
  aiOffline?: boolean;
  /** When true, AI actions are disabled (e.g. drafting off or unavailable). */
  aiDisabled?: boolean;
  /** Shows "Summarize thread" inside the slash menu AI group. */
  showSummarizeCommand?: boolean;
  onOpenAiSettings?: () => void;
  onRunAiAction?: (req: {
    action: AiRewriteAction | "draft" | "summarize";
    scope: AiPromptScope;
    instruction?: string;
    selectedText?: string;
    currentBodyText: string;
  }) => Promise<{ text: string; requestId: string } | null>;
  onCancelAiAction?: () => void;
  onInsertSignature?: () => void;
  onAiEditAccepted?: (kind: "draft" | "edit", label: string) => void;
  onActiveDiffChange?: (active: boolean) => void;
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
  /** Fired whenever the underlying TipTap editor instance is ready and editable (including after StrictMode remounts). */
  onEditorReady?: () => void;
  /** Phase 2 attachment & inline image bridge */
  onAttachFile?: () => void;
  onInsertImage?: () => void;
  onPasteFiles?: (files: File[], source: "paste" | "html-paste") => void;
  onPasteRemoteImageBlocked?: () => void;
  onDropFilesOnBody?: (
    files: File[],
    hadFolder: boolean,
    insertPos: number | null,
  ) => void;
  resolveInlineImageUrl?: (attachmentId: string) => Promise<string | null>;
  onInlineImageToAttachment?: (attachmentId: string) => void;
  onInlineImageRemoved?: (attachmentId: string) => void;
  onInlineImageRetry?: (attachmentId: string) => void;
  onInlineImageRequestOriginal?: (
    attachmentId: string,
  ) => Promise<{
    naturalWidth: number;
    naturalHeight: number;
    sizeBytes: number;
    encodedSizeBytes: number;
  } | null>;
  forwardInlineImageStates?: Record<string, ForwardInlineImageState>;
  onRetryForwardInlineImage?: (originalCid: string) => void;
  onRemoveForwardInlineImage?: (originalCid: string) => void;
}

function getDefaultPlaceholder(): string {
  return `Write your message, press ${formatShortcut({ mod: true, key: "J" })} to ask AI, or type / for commands…`;
}

const GHOST_DECORATION_KEY = new PluginKey("hearthGhostDecoration");
const HISTORY_BOUNDARY_KEY = new PluginKey("hearthHistoryBoundary");
const PLACEHOLDER_DECORATION_KEY = new PluginKey("hearthPlaceholderDecoration");
const PLAIN_FORWARD_PLUGIN_KEY = new PluginKey("hearthPlainForwardCollapse");
const PLAIN_FORWARD_BYPASS_META = "hearthPlainForwardBypass";
const FORWARD_MARKER_LINE = "---------- Forwarded message ----------";
const SLASH_TRIGGER_PATTERN = /(?:^|\s)\/([a-zA-Z0-9_-]*)$/;

interface SlashMenuState {
  from: number;
  to: number;
  query: string;
  anchorRect: { left: number; top: number; bottom: number };
}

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

export function hasLiveEditorView(ed: Editor | null | undefined): ed is Editor {
  if (!ed || ed.isDestroyed) return false;
  const view = ed.view;
  if (!view || view.isDestroyed) return false;
  return Boolean(view.dom);
}

function focusEditorSync(
  ed: Editor,
  caretPos?: number | "start" | "end",
  maxDocPos?: number,
): void {
  if (!hasLiveEditorView(ed)) return;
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
          } else if (child.isAtom && !child.isText) {
            const atomOff = docPosToPlainTextOffset(doc, childStart);
            if (clampedTarget >= atomOff) {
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

function getCaretAnchorRect(
  editor: Editor,
  pos: number,
): { left: number; top: number; bottom: number } {
  if (!hasLiveEditorView(editor)) {
    return { left: 16, top: 40, bottom: 60 };
  }
  try {
    const coords = editor.view.coordsAtPos(pos);
    if (
      coords &&
      Number.isFinite(coords.left) &&
      Number.isFinite(coords.top) &&
      Number.isFinite(coords.bottom) &&
      (coords.left !== 0 || coords.top !== 0 || coords.bottom !== 0)
    ) {
      return { left: coords.left, top: coords.top, bottom: coords.bottom };
    }
  } catch {
    // jsdom does not implement layout geometry for coordsAtPos
  }
  const rect = editor.view.dom.getBoundingClientRect();
  return {
    left: rect.left || 16,
    top: rect.top || 40,
    bottom: rect.bottom || 60,
  };
}

/**
 * Custom HardBreak node that preserves `Shift+Enter` for line breaks while
 * intentionally NOT binding `Mod+Enter`, so `Cmd+Enter` bubbles cleanly to the
 * compose send handler.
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
 * Shared collapse/expand row for forwarded originals (HTML and plain text).
 * Display-only: never alters document content.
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

function docHasInlineImage(doc: PMNode): boolean {
  let found = false;
  doc.descendants((node) => {
    if (node.type.name === INLINE_IMAGE_NODE_NAME) {
      found = true;
      return false;
    }
    return !found;
  });
  return found;
}

function collectClipboardFiles(clipboard: DataTransfer): File[] {
  const files: File[] = [];
  const seen = new Set<string>();
  const pushUnique = (f: File | null | undefined) => {
    if (!f) return;
    const key = `${f.name}\0${f.size}\0${f.type}\0${f.lastModified}`;
    if (seen.has(key)) return;
    seen.add(key);
    files.push(f);
  };
  if (clipboard.items && clipboard.items.length > 0) {
    for (const item of Array.from(clipboard.items)) {
      if (item.kind === "file") {
        pushUnique(item.getAsFile());
      }
    }
  }
  if (clipboard.files && clipboard.files.length > 0) {
    for (const file of Array.from(clipboard.files)) {
      pushUnique(file);
    }
  }
  return files;
}

function extractDroppedFilesAndFolders(dataTransfer: DataTransfer): {
  files: File[];
  hadFolder: boolean;
} {
  const files: File[] = [];
  let hadFolder = false;

  if (dataTransfer.items && dataTransfer.items.length > 0) {
    for (const item of Array.from(dataTransfer.items)) {
      if (item.kind !== "file") continue;
      const entry = (
        item as DataTransferItem & {
          webkitGetAsEntry?: () => { isDirectory?: boolean } | null;
        }
      ).webkitGetAsEntry?.();
      if (entry?.isDirectory) {
        hadFolder = true;
        continue;
      }
      const file = item.getAsFile();
      if (file) {
        files.push(file);
      }
    }
    return { files, hadFolder };
  }

  if (dataTransfer.files && dataTransfer.files.length > 0) {
    for (const file of Array.from(dataTransfer.files)) {
      files.push(file);
    }
  }
  return { files, hadFolder };
}

function dataTransferHasFiles(dataTransfer: DataTransfer | null | undefined): boolean {
  if (!dataTransfer) return false;
  if (dataTransfer.files && dataTransfer.files.length > 0) return true;
  if (dataTransfer.items && dataTransfer.items.length > 0) {
    for (const item of Array.from(dataTransfer.items)) {
      if (item.kind === "file") return true;
    }
  }
  if (dataTransfer.types && Array.from(dataTransfer.types).includes("Files")) {
    return true;
  }
  return false;
}

function htmlHasMeaningfulNonImageText(rawHtml: string): boolean {
  if (!rawHtml || !rawHtml.trim()) return false;
  const parsed = new DOMParser().parseFromString(rawHtml, "text/html");
  const text = (parsed.body?.textContent ?? "").replace(/\u00a0/g, " ").trim();
  return text.length > 0;
}

function mimeToPasteFilename(mimeType: string, alt: string, index: number): string {
  const ext =
    mimeType === "image/jpeg"
      ? "jpg"
      : mimeType === "image/png"
        ? "png"
        : mimeType === "image/gif"
          ? "gif"
          : mimeType === "image/webp"
            ? "webp"
            : "png";
  const safeStem = alt
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const stem = safeStem || `pasted-image-${index + 1}`;
  return stem.toLowerCase().endsWith(`.${ext}`) ? stem : `${stem}.${ext}`;
}

const FORWARD_SAFE_TAGS = new Set([
  "p",
  "br",
  "strong",
  "b",
  "em",
  "i",
  "u",
  "s",
  "code",
  "pre",
  "a",
  "ul",
  "ol",
  "li",
  "blockquote",
  "div",
]);

function ForwardInlineImageFallback({
  attachmentId,
  alt,
  width,
  height,
  resolveUrl,
}: {
  attachmentId: string;
  alt: string;
  width?: number;
  height?: number;
  resolveUrl?: (attachmentId: string) => Promise<string | null>;
}) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    if (!attachmentId || !resolveUrl) return;
    void Promise.resolve(resolveUrl(attachmentId))
      .then((res) => {
        if (!cancelled) setUrl(res ?? null);
      })
      .catch(() => {
        if (!cancelled) setUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [attachmentId, resolveUrl]);

  if (!url) {
    return (
      <span
        className="inl-img-fwd-loading"
        role="status"
        data-testid="forward-inline-image-loading"
      >
        Loading image…
      </span>
    );
  }
  return (
    <img
      src={url}
      alt={alt}
      width={width}
      height={height}
      className="quoted-forward-inline-img"
    />
  );
}

function QuotedForwardBody({
  sanitizedDraftHtml,
  forwardInlineImageStates,
  resolveInlineImageUrl,
  disabled,
  onRetryForwardInlineImage,
  onRemoveForwardInlineImage,
}: {
  sanitizedDraftHtml: string;
  forwardInlineImageStates?: Record<string, ForwardInlineImageState>;
  resolveInlineImageUrl?: (attachmentId: string) => Promise<string | null>;
  disabled?: boolean;
  onRetryForwardInlineImage?: (originalCid: string) => void;
  onRemoveForwardInlineImage?: (originalCid: string) => void;
}) {
  const renderedNodes = useMemo(() => {
    if (!sanitizedDraftHtml) return null;
    const doc = new DOMParser().parseFromString(sanitizedDraftHtml, "text/html");
    let keyCounter = 0;

    const lookupState = (cid: string): ForwardInlineImageState | undefined => {
      if (!forwardInlineImageStates || !cid) return undefined;
      if (forwardInlineImageStates[cid]) return forwardInlineImageStates[cid];
      const lower = cid.toLowerCase();
      for (const [k, v] of Object.entries(forwardInlineImageStates)) {
        const norm = sanitizeContentId(k)?.toLowerCase() ?? k.toLowerCase();
        if (norm === lower) return v;
      }
      return undefined;
    };

    const renderNode = (domNode: globalThis.Node): ReactNode => {
      if (domNode.nodeType === globalThis.Node.TEXT_NODE) {
        return domNode.textContent;
      }
      if (domNode.nodeType !== globalThis.Node.ELEMENT_NODE) {
        return null;
      }
      const el = domNode as Element;
      const tag = el.tagName.toLowerCase();
      const key = `fwd-${keyCounter++}`;

      if (tag === "img") {
        const origCid =
          el.getAttribute("data-hearth-orig-cid") ||
          el.getAttribute("data-hearth-cid") ||
          "";
        const attId = el.getAttribute("data-hearth-attachment-id") || "";
        const alt = el.getAttribute("alt") ?? "";
        const wRaw = el.getAttribute("width");
        const hRaw = el.getAttribute("height");
        const width = wRaw ? Number.parseInt(wRaw, 10) : undefined;
        const height = hRaw ? Number.parseInt(hRaw, 10) : undefined;

        const imgState = lookupState(origCid);
        if (imgState?.status === "error") {
          return (
            <span
              key={key}
              className="inl-img-frame is-error is-forward"
              role="alert"
              data-testid="forward-inline-image-error"
              data-forward-cid={origCid}
            >
              <span className="inl-img-error-icon" aria-hidden="true">
                <Icon name="warning" size={14} />
              </span>
              <span className="inl-img-error-text">Couldn't load image</span>
              <span className="inl-img-error-actions">
                {onRetryForwardInlineImage && origCid && (
                  <button
                    type="button"
                    className="inl-img-error-retry"
                    data-testid="forward-inline-image-retry-btn"
                    disabled={disabled}
                    onClick={() => onRetryForwardInlineImage(origCid)}
                  >
                    Retry
                  </button>
                )}
                {onRemoveForwardInlineImage && origCid && (
                  <button
                    type="button"
                    className="inl-img-error-remove"
                    data-testid="forward-inline-image-remove-btn"
                    aria-label="Remove image"
                    title="Remove image"
                    disabled={disabled}
                    onClick={() => onRemoveForwardInlineImage(origCid)}
                  >
                    <Icon name="close" size={12} />
                  </button>
                )}
              </span>
            </span>
          );
        }

        if (imgState?.status === "ready" && imgState.url) {
          return (
            <img
              key={key}
              src={imgState.url}
              alt={alt}
              width={Number.isFinite(width) ? width : undefined}
              height={Number.isFinite(height) ? height : undefined}
              className="quoted-forward-inline-img"
              data-forward-cid={origCid || undefined}
            />
          );
        }

        if (imgState?.status === "loading") {
          return (
            <span
              key={key}
              className="inl-img-fwd-loading"
              role="status"
              data-testid="forward-inline-image-loading"
              data-forward-cid={origCid}
            >
              Loading image…
            </span>
          );
        }

        const resolvedAttId = imgState?.attachmentId || attId;
        if (resolvedAttId && resolveInlineImageUrl) {
          return (
            <ForwardInlineImageFallback
              key={key}
              attachmentId={resolvedAttId}
              alt={alt}
              width={Number.isFinite(width) ? width : undefined}
              height={Number.isFinite(height) ? height : undefined}
              resolveUrl={resolveInlineImageUrl}
            />
          );
        }

        if (forwardInlineImageStates && origCid) {
          return (
            <span
              key={key}
              className="inl-img-fwd-loading"
              role="status"
              data-testid="forward-inline-image-loading"
              data-forward-cid={origCid}
            >
              Loading image…
            </span>
          );
        }

        return null;
      }

      if (!FORWARD_SAFE_TAGS.has(tag)) {
        return Array.from(el.childNodes).map(renderNode);
      }

      if (tag === "br") {
        return createElement("br", { key });
      }

      const props: Record<string, unknown> = { key };
      if (tag === "a") {
        const href = el.getAttribute("href");
        if (href && isSafeLinkUrl(href)) {
          props.href = href;
          props.rel = "noopener noreferrer";
        }
      }
      const children = Array.from(el.childNodes).map(renderNode);
      return createElement(tag, props, ...children);
    };

    return Array.from(doc.body.childNodes).map(renderNode);
  }, [
    disabled,
    forwardInlineImageStates,
    onRemoveForwardInlineImage,
    onRetryForwardInlineImage,
    resolveInlineImageUrl,
    sanitizedDraftHtml,
  ]);

  return <div className="quoted-forward-body">{renderedNodes}</div>;
}

function buildGhostHintElement(): HTMLSpanElement {
  const hint = document.createElement("span");
  hint.className = "ghost-hint-inline";
  hint.setAttribute("aria-hidden", "true");
  hint.setAttribute("contenteditable", "false");

  const tabKbd = document.createElement("kbd");
  tabKbd.className = "hearth-kbd";
  tabKbd.textContent = "Tab";
  hint.appendChild(tabKbd);
  hint.appendChild(document.createTextNode(" accept "));

  const sep = document.createElement("span");
  sep.className = "ghost-hint-sep";
  sep.textContent = "·";
  hint.appendChild(sep);
  hint.appendChild(document.createTextNode(" "));

  const escKbd = document.createElement("kbd");
  escKbd.className = "hearth-kbd";
  escKbd.textContent = "Esc";
  hint.appendChild(escKbd);
  hint.appendChild(document.createTextNode(" dismiss"));

  return hint;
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
      quotedReply = null,
      quotedReplyExpanded,
      onQuotedReplyExpandedChange,
      privacyBadge = null,
      aiOffline = false,
      aiDisabled = false,
      showSummarizeCommand = false,
      onOpenAiSettings,
      onRunAiAction,
      onCancelAiAction,
      onInsertSignature,
      onAiEditAccepted,
      onActiveDiffChange,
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
      onEditorReady,
      onAttachFile,
      onInsertImage,
      onPasteFiles,
      onPasteRemoteImageBlocked,
      onDropFilesOnBody,
      resolveInlineImageUrl,
      onInlineImageToAttachment,
      onInlineImageRemoved,
      onInlineImageRetry,
      onInlineImageRequestOriginal,
      forwardInlineImageStates,
      onRetryForwardInlineImage,
      onRemoveForwardInlineImage,
    },
    ref,
  ) {
    const resolvedPlaceholder =
      placeholder !== undefined ? placeholder : getDefaultPlaceholder();
    const effectiveAiDisabled = Boolean(aiOffline || aiDisabled);

    const [linkEditorOpen, setLinkEditorOpen] = useState(false);
    const [forwardOriginalCollapsed, setForwardOriginalCollapsed] = useState(true);
    const [internalQuotedReplyExpanded, setInternalQuotedReplyExpanded] =
      useState(false);
    const [, setPlainForwardRevision] = useState(0);
    const [hasNonEmptySelection, setHasNonEmptySelection] = useState(false);
    const [isNodeSelection, setIsNodeSelection] = useState(false);
    const [askAiOpen, setAskAiOpen] = useState(false);
    const [askAiScope, setAskAiScope] = useState<"selection" | "whole" | "empty">(
      "empty",
    );
    const [diffSession, setDiffSession] = useState<InlineDiffSession | null>(null);
    const [diffPulseSeq, setDiffPulseSeq] = useState(0);
    const [slashState, setSlashState] = useState<SlashMenuState | null>(null);
    const [slashActiveIndex, setSlashActiveIndex] = useState(0);

    const quotedContentId = useId();
    const quotedReplyBodyId = useId();
    const selectionToolbarRef = useRef<HTMLDivElement | null>(null);

    const isQuotedReplyExpanded =
      quotedReplyExpanded !== undefined
        ? quotedReplyExpanded
        : internalQuotedReplyExpanded;

    const effectiveGhostText =
      ghostText &&
      !aiOffline &&
      !askAiOpen &&
      !diffSession &&
      !hasNonEmptySelection &&
      !isNodeSelection
        ? ghostText
        : null;

    // Keep latest callbacks/props/state in refs so TipTap plugins and handlers never close over stale values.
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
    const onRunAiActionRef = useRef(onRunAiAction);
    onRunAiActionRef.current = onRunAiAction;
    const onCancelAiActionRef = useRef(onCancelAiAction);
    onCancelAiActionRef.current = onCancelAiAction;
    const onInsertSignatureRef = useRef(onInsertSignature);
    onInsertSignatureRef.current = onInsertSignature;
    const onAiEditAcceptedRef = useRef(onAiEditAccepted);
    onAiEditAcceptedRef.current = onAiEditAccepted;
    const onActiveDiffChangeRef = useRef(onActiveDiffChange);
    onActiveDiffChangeRef.current = onActiveDiffChange;
    const onEditorReadyRef = useRef(onEditorReady);
    onEditorReadyRef.current = onEditorReady;
    const onAttachFileRef = useRef(onAttachFile);
    onAttachFileRef.current = onAttachFile;
    const onInsertImageRef = useRef(onInsertImage);
    onInsertImageRef.current = onInsertImage;
    const onPasteFilesRef = useRef(onPasteFiles);
    onPasteFilesRef.current = onPasteFiles;
    const onPasteRemoteImageBlockedRef = useRef(onPasteRemoteImageBlocked);
    onPasteRemoteImageBlockedRef.current = onPasteRemoteImageBlocked;
    const onDropFilesOnBodyRef = useRef(onDropFilesOnBody);
    onDropFilesOnBodyRef.current = onDropFilesOnBody;
    const resolveInlineImageUrlRef = useRef(resolveInlineImageUrl);
    resolveInlineImageUrlRef.current = resolveInlineImageUrl;
    const onInlineImageToAttachmentRef = useRef(onInlineImageToAttachment);
    onInlineImageToAttachmentRef.current = onInlineImageToAttachment;
    const onInlineImageRemovedRef = useRef(onInlineImageRemoved);
    onInlineImageRemovedRef.current = onInlineImageRemoved;
    const onInlineImageRetryRef = useRef(onInlineImageRetry);
    onInlineImageRetryRef.current = onInlineImageRetry;
    const onInlineImageRequestOriginalRef = useRef(onInlineImageRequestOriginal);
    onInlineImageRequestOriginalRef.current = onInlineImageRequestOriginal;
    const pendingFocusRef = useRef<{ caretPos?: number | "start" | "end" } | null>(null);

    const effectiveGhostTextRef = useRef<string | null>(effectiveGhostText);
    effectiveGhostTextRef.current = effectiveGhostText;
    const ghostLoadingRef = useRef(ghostLoading);
    ghostLoadingRef.current = ghostLoading;
    const isForwardInlineGhostRef = useRef(isForwardInlineGhost);
    isForwardInlineGhostRef.current = isForwardInlineGhost;
    const placeholderRef = useRef(resolvedPlaceholder);
    placeholderRef.current = resolvedPlaceholder;
    const quotedForwardRef = useRef<QuotedForwardPayload | null>(quotedForward);
    quotedForwardRef.current = quotedForward;
    const disabledRef = useRef(disabled);
    disabledRef.current = disabled;
    const effectiveAiDisabledRef = useRef(effectiveAiDisabled);
    effectiveAiDisabledRef.current = effectiveAiDisabled;
    const showSummarizeRef = useRef(showSummarizeCommand);
    showSummarizeRef.current = showSummarizeCommand;
    const linkEditorOpenRef = useRef(linkEditorOpen);
    linkEditorOpenRef.current = linkEditorOpen;
    const askAiOpenRef = useRef(askAiOpen);
    askAiOpenRef.current = askAiOpen;
    const diffSessionRef = useRef<InlineDiffSession | null>(diffSession);
    diffSessionRef.current = diffSession;
    const slashStateRef = useRef<SlashMenuState | null>(slashState);
    slashStateRef.current = slashState;
    const slashActiveIndexRef = useRef(slashActiveIndex);
    slashActiveIndexRef.current = slashActiveIndex;
    const dismissedSlashPosRef = useRef<number | null>(null);
    const savedSelectionRef = useRef<{ from: number; to: number } | null>(null);
    const forwardOriginalCollapsedRef = useRef(forwardOriginalCollapsed);
    forwardOriginalCollapsedRef.current = forwardOriginalCollapsed;
    const lastPlainForwardSigRef = useRef<string | null>(null);

    const plainPastePendingRef = useRef(false);
    const plainPasteSeqRef = useRef(0);
    const suppressChangeRef = useRef(false);
    const aiRunSeqRef = useRef(0);

    const editorRefInternal = useRef<Editor | null>(null);

    const openLinkEditor = useCallback(() => {
      if (disabledRef.current) return;
      setSlashState(null);
      setLinkEditorOpen(true);
    }, []);

    const closeLinkEditor = useCallback(() => {
      setLinkEditorOpen(false);
    }, []);

    const openLinkEditorRef = useRef(openLinkEditor);
    openLinkEditorRef.current = openLinkEditor;

    const pulseDiffBar = useCallback(() => {
      setDiffPulseSeq((n) => n + 1);
    }, []);

    const pulseDiffBarRef = useRef(pulseDiffBar);
    pulseDiffBarRef.current = pulseDiffBar;

    const closeAskAi = useCallback((restoreFocus = true) => {
      setAskAiOpen(false);
      askAiOpenRef.current = false;
      const ed = editorRefInternal.current;
      if (restoreFocus && ed) {
        const saved = savedSelectionRef.current;
        if (saved && saved.to > saved.from) {
          const maxPos = ed.state.doc.content.size;
          const from = Math.max(1, Math.min(saved.from, maxPos));
          const to = Math.max(from, Math.min(saved.to, maxPos));
          ed.view.dispatch(
            ed.state.tr
              .setSelection(TextSelection.create(ed.state.doc, from, to))
              .setMeta("addToHistory", false),
          );
        }
        ed.view.dom.focus({ preventScroll: true });
      }
    }, []);

    const openAskAi = useCallback((forceSelection = false) => {
      const ed = editorRefInternal.current;
      if (!ed || disabledRef.current) return;
      setSlashState(null);
      slashStateRef.current = null;
      setLinkEditorOpen(false);
      onDismissGhostRef.current?.();

      const sel = ed.state.selection;
      const hasSel = !sel.empty && !(sel instanceof NodeSelection);
      if (hasSel) {
        savedSelectionRef.current = { from: sel.from, to: sel.to };
      } else if (!forceSelection) {
        savedSelectionRef.current = null;
      }

      const useSelection =
        hasSel ||
        (forceSelection &&
          savedSelectionRef.current !== null &&
          savedSelectionRef.current.to > savedSelectionRef.current.from);
      const bodyText = extractEditablePlainText(ed.state.doc).trim();
      const nextScope: "selection" | "whole" | "empty" = useSelection
        ? "selection"
        : bodyText.length > 0
          ? "whole"
          : "empty";

      setAskAiScope(nextScope);
      setAskAiOpen(true);
      askAiOpenRef.current = true;
    }, []);

    const openAskAiRef = useRef(openAskAi);
    openAskAiRef.current = openAskAi;

    const updateDiffSession = useCallback((next: InlineDiffSession | null) => {
      const wasActive = diffSessionRef.current !== null;
      const isActive = next !== null;
      diffSessionRef.current = next;
      setDiffSession(next);
      if (wasActive !== isActive) {
        onActiveDiffChangeRef.current?.(isActive);
      }
    }, []);

    const handleAcceptDiff = useCallback(() => {
      const ed = editorRefInternal.current;
      const session = diffSessionRef.current;
      if (!ed || !session || session.phase !== "review") return;

      suppressChangeRef.current = true;
      try {
        acceptInlineDiffInEditor(ed, session);
      } finally {
        suppressChangeRef.current = false;
      }

      updateDiffSession(null);
      const nextNodeSel = ed.state.selection instanceof NodeSelection;
      setIsNodeSelection(nextNodeSel);
      setHasNonEmptySelection(!ed.state.selection.empty && !nextNodeSel);
      ed.view.dom.focus({ preventScroll: true });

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
      onAiEditAcceptedRef.current?.(
        session.kind === "draft" ? "draft" : "edit",
        session.actionLabel,
      );
    }, [updateDiffSession]);

    const handleRejectDiff = useCallback(() => {
      const ed = editorRefInternal.current;
      const session = diffSessionRef.current;
      if (!ed || !session) return;

      aiRunSeqRef.current += 1;
      suppressChangeRef.current = true;
      try {
        rejectInlineDiffInEditor(ed, session);
      } finally {
        suppressChangeRef.current = false;
      }

      updateDiffSession(null);
      const nextNodeSel = ed.state.selection instanceof NodeSelection;
      setIsNodeSelection(nextNodeSel);
      setHasNonEmptySelection(!ed.state.selection.empty && !nextNodeSel);
      ed.view.dom.focus({ preventScroll: true });
    }, [updateDiffSession]);

    const handleStopDiff = useCallback(() => {
      const ed = editorRefInternal.current;
      const session = diffSessionRef.current;
      if (!ed || !session || session.phase !== "streaming") return;

      aiRunSeqRef.current += 1;
      onCancelAiActionRef.current?.();

      if (session.suggestedText.trim().length > 0) {
        const reviewSession: InlineDiffSession = {
          ...session,
          phase: "review",
        };
        suppressChangeRef.current = true;
        try {
          applyInlineDiffToEditor(ed, reviewSession);
        } finally {
          suppressChangeRef.current = false;
        }
        updateDiffSession(reviewSession);
      } else {
        suppressChangeRef.current = true;
        try {
          rejectInlineDiffInEditor(ed, session);
        } finally {
          suppressChangeRef.current = false;
        }
        updateDiffSession(null);
        setHasNonEmptySelection(!ed.state.selection.empty);
        ed.view.dom.focus({ preventScroll: true });
      }
    }, [updateDiffSession]);

    const executeAiAction = useCallback(
      async (params: {
        action: AiRewriteAction | "draft" | "summarize";
        scope: AiPromptScope;
        instruction?: string;
        retryFromSession?: InlineDiffSession;
      }) => {
        const ed = editorRefInternal.current;
        const runner = onRunAiActionRef.current;
        if (!ed || !runner || disabledRef.current || effectiveAiDisabledRef.current) {
          return;
        }

        setAskAiOpen(false);
        askAiOpenRef.current = false;
        setSlashState(null);
        slashStateRef.current = null;
        setLinkEditorOpen(false);
        onDismissGhostRef.current?.();

        const runSeq = ++aiRunSeqRef.current;

        // Special case: /summarize inserts a blockquote summary without diff chrome
        if (params.action === "summarize") {
          const currentBodyText = extractEditablePlainText(ed.state.doc);
          try {
            const result = await runner({
              action: "summarize",
              scope: "whole",
              instruction: params.instruction,
              currentBodyText,
            });
            if (aiRunSeqRef.current !== runSeq || !result?.text?.trim()) {
              return;
            }
            const cleanedSummary = result.text
              .trim()
              .replace(/^thread so far:\s*/i, "");
            const { schema } = ed.state;
            const blockquoteType = schema.nodes.blockquote;
            const paragraphType = schema.nodes.paragraph;
            const boldType = schema.marks.bold;
            if (blockquoteType && paragraphType) {
              const prefixNodes: PMNode[] = [
                schema.text(
                  "Thread so far: ",
                  boldType ? [boldType.create()] : [],
                ),
                schema.text(cleanedSummary),
              ];
              const blockNode = blockquoteType.create(null, [
                paragraphType.create(null, prefixNodes),
              ]);
              const insertPos = ed.state.doc.content.size;
              let tr = closeHistory(ed.state.tr).insert(insertPos, blockNode);
              const nextEnd = Math.max(1, tr.doc.content.size - 1);
              tr = tr.setSelection(
                TextSelection.near(tr.doc.resolve(nextEnd), -1),
              );
              ed.view.dispatch(tr);
              ed.view.dispatch(closeHistory(ed.state.tr));
              ed.view.dom.focus({ preventScroll: true });
              onAiEditAcceptedRef.current?.("edit", "Summarize thread");
            }
          } catch {
            // Caller handles error / offline state.
          }
          return;
        }

        const retryBase = params.retryFromSession;
        const originalHtml = retryBase
          ? retryBase.originalHtml
          : serializeEditableHtml(ed);
        const originalPlainText = retryBase
          ? retryBase.originalPlainText
          : extractEditablePlainText(ed.state.doc);

        let effectiveScope: AiPromptScope = params.scope;
        let kind: InlineDiffSession["kind"] = "whole";
        let fromPos: number | undefined;
        let toPos: number | undefined;
        let originalSliceText: string | undefined;

        if (retryBase) {
          kind = retryBase.kind;
          fromPos = retryBase.fromPos;
          toPos = retryBase.toPos;
          originalSliceText = retryBase.originalSliceText;
        } else if (
          params.action === "draft" &&
          (effectiveScope === "empty" || originalPlainText.trim().length === 0)
        ) {
          effectiveScope = "empty";
          kind = "draft";
        } else if (effectiveScope === "empty" && originalPlainText.trim().length === 0) {
          kind = "draft";
        } else if (effectiveScope === "selection") {
          const sel = ed.state.selection;
          const isImgNodeSel = sel instanceof NodeSelection;
          const range =
            !sel.empty && !isImgNodeSel
              ? { from: sel.from, to: sel.to }
              : savedSelectionRef.current;
          if (range && range.to > range.from) {
            const sliceText = ed.state.doc.textBetween(range.from, range.to, "\n");
            // AC 95: if selection contains only inline images (no non-whitespace text), no-op.
            if (sliceText.trim().length === 0) {
              return;
            }
            fromPos = range.from;
            toPos = range.to;
            originalSliceText = sliceText;
            kind = "selection";
          } else {
            effectiveScope =
              originalPlainText.trim().length > 0 ? "whole" : "empty";
            kind = effectiveScope === "empty" ? "draft" : "whole";
          }
        } else if (effectiveScope === "paragraph") {
          const paraRange = getCurrentParagraphRange(ed);
          if (paraRange && paraRange.text.trim().length > 0) {
            fromPos = paraRange.fromPos;
            toPos = paraRange.toPos;
            originalSliceText = paraRange.text;
            kind = "paragraph";
          } else if (paraRange && paraRange.text.trim().length === 0) {
            // If current paragraph has only inline images, no-op (AC 95).
            let paraHasImage = false;
            ed.state.doc.nodesBetween(paraRange.fromPos, paraRange.toPos, (n) => {
              if (n.type.name === INLINE_IMAGE_NODE_NAME) {
                paraHasImage = true;
                return false;
              }
              return true;
            });
            if (paraHasImage) {
              return;
            }
            if (originalPlainText.trim().length > 0) {
              effectiveScope = "whole";
              kind = "whole";
            } else {
              effectiveScope = "empty";
              kind = "draft";
            }
          } else if (originalPlainText.trim().length > 0) {
            effectiveScope = "whole";
            kind = "whole";
          } else {
            effectiveScope = "empty";
            kind = "draft";
          }
        } else {
          effectiveScope = originalPlainText.trim().length > 0 ? "whole" : "empty";
          kind = effectiveScope === "empty" ? "draft" : "whole";
        }

        const actionLabel =
          retryBase?.actionLabel ??
          formatDiffActionLabel(params.action, params.instruction);

        const streamingSession: InlineDiffSession = {
          id: `diff-${Date.now()}-${runSeq}`,
          kind,
          actionLabel,
          phase: "streaming",
          originalHtml,
          originalPlainText,
          ...(fromPos !== undefined ? { fromPos } : {}),
          ...(toPos !== undefined ? { toPos } : {}),
          ...(originalSliceText !== undefined ? { originalSliceText } : {}),
          suggestedText: "",
          retryPayload: {
            action: params.action,
            scope: effectiveScope,
            instruction: params.instruction,
          },
        };

        suppressChangeRef.current = true;
        try {
          applyInlineDiffToEditor(ed, streamingSession);
        } finally {
          suppressChangeRef.current = false;
        }
        setHasNonEmptySelection(false);
        updateDiffSession(streamingSession);

        try {
          const result = await runner({
            action: params.action,
            scope: effectiveScope,
            instruction: params.instruction,
            selectedText: originalSliceText,
            currentBodyText: originalPlainText,
          });
          if (aiRunSeqRef.current !== runSeq) {
            return;
          }
          if (!result || !result.text) {
            suppressChangeRef.current = true;
            try {
              rejectInlineDiffInEditor(ed, streamingSession);
            } finally {
              suppressChangeRef.current = false;
            }
            updateDiffSession(null);
            ed.view.dom.focus({ preventScroll: true });
            return;
          }

          const reviewSession: InlineDiffSession = {
            ...streamingSession,
            phase: "review",
            suggestedText: result.text,
          };
          suppressChangeRef.current = true;
          try {
            applyInlineDiffToEditor(ed, reviewSession);
          } finally {
            suppressChangeRef.current = false;
          }
          updateDiffSession(reviewSession);
          ed.view.dom.focus({ preventScroll: true });
        } catch {
          if (aiRunSeqRef.current !== runSeq) return;
          suppressChangeRef.current = true;
          try {
            rejectInlineDiffInEditor(ed, streamingSession);
          } finally {
            suppressChangeRef.current = false;
          }
          updateDiffSession(null);
          ed.view.dom.focus({ preventScroll: true });
        }
      },
      [updateDiffSession],
    );

    const handleRetryDiff = useCallback(() => {
      const session = diffSessionRef.current;
      if (!session) return;
      void executeAiAction({
        action: session.retryPayload.action,
        scope: session.retryPayload.scope,
        instruction: session.retryPayload.instruction,
        retryFromSession: session,
      });
    }, [executeAiAction]);

    const handleAcceptDiffRef = useRef(handleAcceptDiff);
    handleAcceptDiffRef.current = handleAcceptDiff;
    const handleRejectDiffRef = useRef(handleRejectDiff);
    handleRejectDiffRef.current = handleRejectDiff;
    const handleStopDiffRef = useRef(handleStopDiff);
    handleStopDiffRef.current = handleStopDiff;

    const handleSlashSelect = useCallback(
      (id: SlashCommandId) => {
        const ed = editorRefInternal.current;
        const currentSlash = slashStateRef.current;
        setSlashState(null);
        slashStateRef.current = null;
        dismissedSlashPosRef.current = null;
        if (!ed || disabledRef.current) return;

        // Remove the typed `/query` text first.
        if (currentSlash) {
          const maxPos = ed.state.doc.content.size;
          const from = Math.max(0, Math.min(currentSlash.from, maxPos));
          const to = Math.max(from, Math.min(currentSlash.to, maxPos));
          if (to > from) {
            ed.view.dispatch(ed.state.tr.delete(from, to));
          }
        }

        switch (id) {
          case "draft": {
            const bodyEmpty =
              extractEditablePlainText(ed.state.doc).trim().length === 0;
            void executeAiAction({
              action: "draft",
              scope: bodyEmpty ? "empty" : "whole",
            });
            return;
          }
          case "ask":
            openAskAi();
            return;
          case "shorten":
          case "friendlier":
          case "grammar":
            void executeAiAction({ action: id, scope: "paragraph" });
            return;
          case "summarize":
            void executeAiAction({ action: "summarize", scope: "whole" });
            return;
          case "bulletList":
            runWithHistoryBoundary(ed, () => {
              ed.chain().toggleBulletList().run();
              focusEditorSync(ed);
            });
            return;
          case "orderedList":
            runWithHistoryBoundary(ed, () => {
              ed.chain().toggleOrderedList().run();
              focusEditorSync(ed);
            });
            return;
          case "blockquote":
            runWithHistoryBoundary(ed, () => toggleBlockquoteSafe(ed));
            return;
          case "codeBlock":
            runWithHistoryBoundary(ed, () => {
              ed.chain().toggleCodeBlock().run();
              focusEditorSync(ed);
            });
            return;
          case "link":
            openLinkEditor();
            return;
          case "signature":
            onInsertSignatureRef.current?.();
            focusEditorSync(ed);
            return;
          case "attach":
            onAttachFileRef.current?.();
            return;
          case "insertImage":
            onInsertImageRef.current?.();
            return;
        }
      },
      [executeAiAction, openAskAi, openLinkEditor],
    );

    const handleSlashSelectRef = useRef(handleSlashSelect);
    handleSlashSelectRef.current = handleSlashSelect;

    const syncSlashMenu = useCallback((ed: Editor) => {
      if (
        disabledRef.current ||
        diffSessionRef.current !== null ||
        askAiOpenRef.current ||
        !ed.state.selection.empty ||
        ed.isActive("codeBlock")
      ) {
        if (slashStateRef.current) {
          setSlashState(null);
          slashStateRef.current = null;
        }
        return;
      }

      const $from = ed.state.selection.$from;
      if (!$from.parent.isTextblock) {
        if (slashStateRef.current) {
          setSlashState(null);
          slashStateRef.current = null;
        }
        return;
      }

      const textBefore = $from.parent.textBetween(
        0,
        $from.parentOffset,
        "\n",
        "\0",
      );
      const match = SLASH_TRIGGER_PATTERN.exec(textBefore);
      if (!match) {
        dismissedSlashPosRef.current = null;
        if (slashStateRef.current) {
          setSlashState(null);
          slashStateRef.current = null;
        }
        return;
      }

      const query = match[1] ?? "";
      const slashOffsetInParent = $from.parentOffset - query.length - 1;
      const slashFrom = $from.start($from.depth) + slashOffsetInParent;
      const slashTo = $from.pos;

      if (dismissedSlashPosRef.current === slashFrom) {
        return;
      }

      const anchorRect = getCaretAnchorRect(ed, slashTo);
      const nextState: SlashMenuState = {
        from: slashFrom,
        to: slashTo,
        query,
        anchorRect,
      };
      const prevQuery = slashStateRef.current?.query;
      slashStateRef.current = nextState;
      setSlashState(nextState);
      if (prevQuery !== query) {
        const items = getSlashMenuItems({
          query,
          aiDisabled: effectiveAiDisabledRef.current,
          showSummarize: showSummarizeRef.current,
        });
        const firstIdx = findFirstEnabledSlashIndex(items);
        slashActiveIndexRef.current = firstIdx;
        setSlashActiveIndex(firstIdx);
      }
    }, []);

    const syncSlashMenuRef = useRef(syncSlashMenu);
    syncSlashMenuRef.current = syncSlashMenu;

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

      const activeDiffInsMarks =
        diffSessionRef.current !== null &&
        diffSessionRef.current.kind !== "draft" &&
        state.schema.marks.diffIns
          ? [state.schema.marks.diffIns.create()]
          : undefined;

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
            nodes.push(state.schema.text(line, activeDiffInsMarks));
          }
        });
        tr = tr.replaceSelection(new Slice(Fragment.fromArray(nodes), 0, 0));
      } else {
        tr = tr.replaceSelectionWith(
          state.schema.text(normalized, activeDiffInsMarks),
          false,
        );
      }

      ed.view.dispatch(tr);
      ed.view.dispatch(closeHistory(ed.state.tr));
    }, []);

    const insertPlainTextRef = useRef(insertPlainTextInternal);
    insertPlainTextRef.current = insertPlainTextInternal;

    const extensions = useMemo(() => {
      const hearthBehaviorExtension = Extension.create({
        name: "hearthEditorBehavior",
        addProseMirrorPlugins() {
          return [
            // 1. Inline ghost text + inline hint decoration plugin (AC 1, 4)
            new Plugin({
              key: GHOST_DECORATION_KEY,
              props: {
                decorations(state) {
                  const text = effectiveGhostTextRef.current;
                  if (
                    !text ||
                    isForwardInlineGhostRef.current ||
                    !state.selection.empty ||
                    state.selection instanceof NodeSelection ||
                    diffSessionRef.current !== null ||
                    askAiOpenRef.current
                  ) {
                    return DecorationSet.empty;
                  }
                  const editableEnd = getEditableEndPos(state.doc);
                  let pos = state.selection.from;
                  if (pos > editableEnd) {
                    pos = Math.max(1, editableEnd - 1);
                  }
                  const $pos = state.doc.resolve(
                    Math.max(0, Math.min(pos, editableEnd)),
                  );
                  if (!$pos.parent.isTextblock) {
                    pos = plainTextOffsetToDocPos(state.doc, 0);
                  }
                  const ghostWidget = Decoration.widget(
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
                  const hintWidget = Decoration.widget(
                    pos,
                    () => buildGhostHintElement(),
                    { side: 2, key: `ghost-hint:${text}` },
                  );
                  return DecorationSet.create(state.doc, [ghostWidget, hintWidget]);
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
                    effectiveGhostTextRef.current ||
                    ghostLoadingRef.current ||
                    diffSessionRef.current !== null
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
                  if (visibleNoteLength > 0 || docHasInlineImage(state.doc)) {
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
                if (
                  tr.getMeta(PLAIN_FORWARD_BYPASS_META) ||
                  tr.getMeta(INLINE_DIFF_BYPASS_META)
                ) {
                  return true;
                }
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
                if (
                  transactions.some(
                    (tr) =>
                      Boolean(tr.getMeta(PLAIN_FORWARD_BYPASS_META)) ||
                      Boolean(tr.getMeta(INLINE_DIFF_BYPASS_META)),
                  )
                ) {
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
          code: {},
          codeBlock: {},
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
        HearthInlineImage.configure({
          resolveUrl: (attId) =>
            resolveInlineImageUrlRef.current
              ? resolveInlineImageUrlRef.current(attId)
              : Promise.resolve(null),
          onToAttachment: (attId) =>
            onInlineImageToAttachmentRef.current?.(attId),
          onRemoved: (attId) => onInlineImageRemovedRef.current?.(attId),
          onRetry: (attId) => onInlineImageRetryRef.current?.(attId),
          onRequestOriginal: (attId) =>
            onInlineImageRequestOriginalRef.current
              ? onInlineImageRequestOriginalRef.current(attId)
              : Promise.resolve(null),
          isDisabled: () => disabledRef.current,
        }),
        DiffInsMark,
        InlineDiffExtension,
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
          return !canUseClientRects();
        },
        handleDOMEvents: {
          keydown(_view, event) {
            // On Windows, AltGr is reported as Ctrl+Alt and would otherwise match
            // ProseMirror/TipTap Mod-Alt-* keymaps (e.g. CodeBlock's Mod-Alt-c).
            // Returning true skips ProseMirror's keydown dispatch without calling
            // preventDefault(), so AltGr characters (e.g. Polish ś, ć) type normally.
            return isWindows() && isAltGraph(event);
          },
          drop(view, event) {
            if (disabledRef.current) return false;
            const dt = event.dataTransfer;
            if (!dataTransferHasFiles(dt)) return false;
            if (!onDropFilesOnBodyRef.current) return false;
            const { files, hadFolder } = extractDroppedFilesAndFolders(dt!);
            if (files.length === 0 && !hadFolder) return false;
            event.preventDefault();
            event.stopPropagation();
            let insertPos: number | null = null;
            try {
              const coords = view.posAtCoords({
                left: event.clientX,
                top: event.clientY,
              });
              if (coords && typeof coords.pos === "number") {
                insertPos = coords.pos;
              }
            } catch {
              insertPos = null;
            }
            onDropFilesOnBodyRef.current(files, hadFolder, insertPos);
            return true;
          },
        },
        handleKeyDown(_view, event) {
          const ed = editorRefInternal.current;
          if (!ed || disabledRef.current) return false;
          if (event.isComposing) return false;

          const hasMod = event.metaKey || event.ctrlKey;
          const lower = event.key.toLowerCase();

          // 1. Slash menu keyboard navigation (AC 8)
          const activeSlash = slashStateRef.current;
          if (activeSlash) {
            const items = getSlashMenuItems({
              query: activeSlash.query,
              aiDisabled: effectiveAiDisabledRef.current,
              showSummarize: showSummarizeRef.current,
            });
            if (event.key === "ArrowDown" && !hasMod && !event.altKey) {
              event.preventDefault();
              event.stopPropagation();
              const next = findNextEnabledSlashIndex(
                items,
                slashActiveIndexRef.current,
                1,
              );
              slashActiveIndexRef.current = next;
              setSlashActiveIndex(next);
              return true;
            }
            if (event.key === "ArrowUp" && !hasMod && !event.altKey) {
              event.preventDefault();
              event.stopPropagation();
              const next = findNextEnabledSlashIndex(
                items,
                slashActiveIndexRef.current,
                -1,
              );
              slashActiveIndexRef.current = next;
              setSlashActiveIndex(next);
              return true;
            }
            if (
              (event.key === "Enter" || (event.key === "Tab" && !event.shiftKey)) &&
              !hasMod &&
              !event.altKey
            ) {
              const picked = items[slashActiveIndexRef.current];
              event.preventDefault();
              event.stopPropagation();
              if (picked && !picked.disabled) {
                handleSlashSelectRef.current(picked.id);
              }
              return true;
            }
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              dismissedSlashPosRef.current = activeSlash.from;
              setSlashState(null);
              slashStateRef.current = null;
              return true;
            }
          }

          // 2. Active inline diff keyboard handling (AC 10–13, 21)
          const activeDiff = diffSessionRef.current;
          if (activeDiff) {
            if (hasMod && event.key === "Enter") {
              event.preventDefault();
              event.stopPropagation();
              pulseDiffBarRef.current();
              return true;
            }
            if (
              event.key === "Enter" &&
              !event.shiftKey &&
              !hasMod &&
              !event.altKey &&
              activeDiff.phase === "review"
            ) {
              event.preventDefault();
              event.stopPropagation();
              handleAcceptDiffRef.current();
              return true;
            }
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              if (activeDiff.phase === "streaming") {
                handleStopDiffRef.current();
              } else {
                handleRejectDiffRef.current();
              }
              return true;
            }
          }

          // 3. Tab accepts active (unsuppressed) ghost suggestion before TipTap list keymaps run (AC 2, 4)
          if (
            event.key === "Tab" &&
            !event.shiftKey &&
            !hasMod &&
            !event.altKey &&
            effectiveGhostTextRef.current &&
            onAcceptGhostRef.current
          ) {
            event.preventDefault();
            event.stopPropagation();
            onAcceptGhostRef.current();
            return true;
          }

          // 4. Esc closes Ask AI / link editor first, then dismisses active ghost
          if (event.key === "Escape") {
            if (askAiOpenRef.current) {
              event.preventDefault();
              event.stopPropagation();
              closeAskAi(true);
              return true;
            }
            if (linkEditorOpenRef.current) {
              event.preventDefault();
              event.stopPropagation();
              setLinkEditorOpen(false);
              focusEditorSync(ed);
              return true;
            }
            if (
              (effectiveGhostTextRef.current !== null || ghostLoadingRef.current) &&
              onDismissGhostRef.current
            ) {
              event.preventDefault();
              event.stopPropagation();
              onDismissGhostRef.current();
              return true;
            }
            return false;
          }

          // 5. Option+F10 focuses the selection toolbar (AC 5, 36)
          if (event.altKey && !hasMod && event.key === "F10") {
            const firstBtn = selectionToolbarRef.current?.querySelector<HTMLButtonElement>(
              "button:not(:disabled)",
            );
            if (firstBtn) {
              event.preventDefault();
              event.stopPropagation();
              firstBtn.focus();
              return true;
            }
          }

          // 6. Option+Cmd+C (macOS) / Ctrl+Alt+C (Windows, excluding AltGr) toggles code block (AC 7)
          if (
            matchesPlatformModAltKey(event, {
              key: "c",
              code: "KeyC",
              macKeys: ["ç"],
              allowCtrlOnMac: true,
            })
          ) {
            event.preventDefault();
            event.stopPropagation();
            runWithHistoryBoundary(ed, () => {
              ed.chain().toggleCodeBlock().run();
              focusEditorSync(ed);
            });
            return true;
          }

          // 7. Prevent forward-delete at the end of the note from crossing into a collapsed plain-text tail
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

          // Cmd+Enter bubbles untouched to ComposeModal / ReplyDraftCard send handler (when no diff active)
          if (event.key === "Enter") {
            return false;
          }

          // Cmd+J opens inline Ask AI bar (AC 9)
          if (!event.shiftKey && lower === "j") {
            event.preventDefault();
            event.stopPropagation();
            openAskAiRef.current(false);
            return true;
          }

          // Cmd+E toggles inline code (AC 7)
          if (!event.shiftKey && lower === "e") {
            event.preventDefault();
            runWithHistoryBoundary(ed, () => {
              ed.chain().toggleCode().run();
              focusEditorSync(ed);
            });
            return true;
          }

          // Select All: Cmd+A / Ctrl+A selects editable note (excluding collapsed plain-text forward tail)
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

          // Cmd+K: open inline link editor and prevent global command palette
          if (!event.shiftKey && lower === "k") {
            event.preventDefault();
            event.stopPropagation();
            openLinkEditorRef.current();
            return true;
          }

          // Inline formatting shortcuts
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

          // Block formatting shortcuts: Cmd+Shift+7 (numbered list), 8 (bulleted list), 9 (blockquote)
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

          // Cmd+Shift+V: paste as plain text (single undoable step)
          if (event.shiftKey && lower === "v") {
            event.preventDefault();
            plainPastePendingRef.current = true;
            const seq = ++plainPasteSeqRef.current;

            setTimeout(() => {
              if (plainPasteSeqRef.current === seq) {
                plainPastePendingRef.current = false;
              }
            }, 50);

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

          // Undo / Redo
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

          const clipboardFiles = forcePlain ? [] : collectClipboardFiles(clipboard);
          const rawHtml = forcePlain ? "" : clipboard.getData("text/html");
          const rawText = clipboard.getData("text/plain");

          // 1. Clipboard files (screenshot, copied image, copied file).
          // When copying an image in browsers/macOS, clipboard often includes both an image file
          // and `<img src="https://...">` HTML with no text: prefer the local clipboard file (AC 40, 87).
          if (
            clipboardFiles.length > 0 &&
            (!rawHtml || !htmlHasMeaningfulNonImageText(rawHtml))
          ) {
            event.preventDefault();
            onPasteFilesRef.current?.(clipboardFiles, "paste");
            return true;
          }

          // 2. Rich HTML paste (detached DOMParser -> zero network requests, AC 87–89).
          if (rawHtml && rawHtml.trim().length > 0) {
            event.preventDefault();
            const extracted = extractPastedHtmlImages(rawHtml);
            const sanitizedTextHtml = sanitizePastedHtml(rawHtml);

            if (sanitizedTextHtml.trim().length > 0) {
              const slice = parseHtmlToSlice(ed, sanitizedTextHtml);
              const tr = closeHistory(ed.state.tr)
                .replaceSelection(slice)
                .setMeta("paste", true);
              ed.view.dispatch(tr);
              ed.view.dispatch(closeHistory(ed.state.tr));
            } else if (
              rawText &&
              extracted.embeddedImages.length === 0 &&
              extracted.unsupportedImages.length === 0 &&
              !extracted.hadRemoteImages &&
              clipboardFiles.length === 0
            ) {
              insertPlainTextRef.current(ed, rawText);
            }

            if (clipboardFiles.length > 0) {
              onPasteFilesRef.current?.(clipboardFiles, "paste");
            }

            const htmlExtractedFiles: File[] = [];
            extracted.embeddedImages.forEach((img, idx) => {
              const name = mimeToPasteFilename(img.mimeType, img.alt, idx);
              htmlExtractedFiles.push(
                new File([new Uint8Array(img.bytes)], name, { type: img.mimeType }),
              );
            });
            extracted.unsupportedImages.forEach((img) => {
              htmlExtractedFiles.push(
                new File([new Uint8Array(img.bytes)], img.filename, {
                  type: img.mimeType,
                }),
              );
            });
            if (htmlExtractedFiles.length > 0) {
              onPasteFilesRef.current?.(htmlExtractedFiles, "html-paste");
            }

            if (extracted.hadRemoteImages && clipboardFiles.length === 0) {
              onPasteRemoteImageBlockedRef.current?.();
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
        if (editorRefInternal.current !== ed) return;
        const doc = ed.state.doc;
        syncPlainForwardStateRef.current(doc, false);
        const nodeSel = ed.state.selection instanceof NodeSelection;
        setIsNodeSelection(nodeSel);
        setHasNonEmptySelection(!ed.state.selection.empty && !nodeSel);
        syncSlashMenuRef.current(ed);
        if (suppressChangeRef.current || diffSessionRef.current !== null) return;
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
        if (editorRefInternal.current !== ed) return;
        const nodeSel = ed.state.selection instanceof NodeSelection;
        const nonEmpty = !ed.state.selection.empty && !nodeSel;
        setIsNodeSelection(nodeSel);
        setHasNonEmptySelection(nonEmpty);
        syncSlashMenuRef.current(ed);
        if (suppressChangeRef.current || transaction.docChanged) return;
        const doc = ed.state.doc;
        const start = docPosToPlainTextOffset(doc, ed.state.selection.from);
        const end = docPosToPlainTextOffset(doc, ed.state.selection.to);
        onSelectionChangeRef.current?.({ start, end });
      },
      onCreate({ editor: ed }) {
        if (editorRefInternal.current && editorRefInternal.current !== ed) return;
        editorRefInternal.current = ed;
        if (disabledRef.current || !hasLiveEditorView(ed)) return;
        if (pendingFocusRef.current && ed.view.dom.isConnected) {
          const { caretPos } = pendingFocusRef.current;
          pendingFocusRef.current = null;
          const plainRange =
            !quotedForwardRef.current && forwardOriginalCollapsedRef.current
              ? findPlainTextForwardRange(ed.state.doc)
              : null;
          focusEditorSync(ed, caretPos, plainRange?.noteEndDocPos);
        }
      },
      onFocus({ editor: ed }) {
        if (editorRefInternal.current !== ed) return;
        onFocusRef.current?.();
      },
      onBlur({ editor: ed }) {
        if (editorRefInternal.current !== ed) return;
        onBlurRef.current?.();
      },
    });

    editorRefInternal.current = editor;

    useEffect(() => {
      editorRefInternal.current = editor;
      return () => {
        if (editorRefInternal.current === editor) {
          editorRefInternal.current = null;
        }
      };
    }, [editor]);

    // Keep editable state synced with `disabled` prop.
    useEffect(() => {
      if (!hasLiveEditorView(editor)) return;
      editor.setEditable(!disabled, false);
      const dom = editor.view.dom;
      if (disabled) {
        dom.setAttribute("aria-disabled", "true");
      } else {
        dom.removeAttribute("aria-disabled");
      }
    }, [editor, disabled]);

    // Re-apply pending focus or notify parent when the editor instance mounts/remounts
    // (including React StrictMode double-mounts in dev) or becomes editable.
    useEffect(() => {
      if (!hasLiveEditorView(editor) || disabled) return;
      if (!editor.view.dom.isConnected) return;
      if (pendingFocusRef.current) {
        const { caretPos } = pendingFocusRef.current;
        pendingFocusRef.current = null;
        const plainRange =
          !quotedForwardRef.current && forwardOriginalCollapsedRef.current
            ? findPlainTextForwardRange(editor.state.doc)
            : null;
        focusEditorSync(editor, caretPos, plainRange?.noteEndDocPos);
        return;
      }
      onEditorReadyRef.current?.();
    }, [editor, disabled]);

    // Keep dynamic DOM attributes (id, className, ariaLabel) synced.
    useEffect(() => {
      if (!hasLiveEditorView(editor)) return;
      const dom = editor.view.dom;
      if (id) dom.id = id;
      else dom.removeAttribute("id");
      dom.setAttribute("aria-label", ariaLabel);
      dom.className = `ProseMirror ${editorClasses}`;
    }, [editor, id, ariaLabel, editorClasses]);

    // Sync native Edit > Undo / Redo (`beforeinput`) and resilient IME composition listeners.
    useEffect(() => {
      if (!hasLiveEditorView(editor)) return;
      const dom = editor.view.dom;
      let domComposing = false;
      const emitCompositionEnd = () => {
        domComposing = false;
        if (!hasLiveEditorView(editor)) return;
        const doc = editor.state.doc;
        onCompositionEndRef.current?.({
          html: serializeEditableHtml(editor),
          plainText: extractEditablePlainText(doc),
          selectionStart: docPosToPlainTextOffset(doc, editor.state.selection.from),
          selectionEnd: docPosToPlainTextOffset(doc, editor.state.selection.to),
        });
      };
      const handleBeforeInput = (event: Event) => {
        if (!hasLiveEditorView(editor)) return;
        const inputEvent = event as InputEvent;
        if (inputEvent.defaultPrevented) return;
        // Self-heal stuck composition state (e.g. Windows WebView2 TSF missing compositionend)
        // when an explicitly non-composing text edit arrives.
        const inputType = String(inputEvent.inputType ?? "");
        if (
          domComposing &&
          inputEvent.isComposing === false &&
          (inputType === "insertText" ||
            inputType === "deleteContentBackward" ||
            inputType === "deleteContentForward")
        ) {
          emitCompositionEnd();
        }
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
        domComposing = true;
        onCompositionStartRef.current?.();
      };
      const handleCompositionEndDom = () => {
        emitCompositionEnd();
      };
      dom.addEventListener("beforeinput", handleBeforeInput);
      dom.addEventListener("compositionstart", handleCompositionStartDom);
      dom.addEventListener("compositionend", handleCompositionEndDom);
      dom.addEventListener("compositioncancel", handleCompositionEndDom);
      return () => {
        dom.removeEventListener("beforeinput", handleBeforeInput);
        dom.removeEventListener("compositionstart", handleCompositionStartDom);
        dom.removeEventListener("compositionend", handleCompositionEndDom);
        dom.removeEventListener("compositioncancel", handleCompositionEndDom);
      };
    }, [editor]);

    const quotedForwardKey = quotedForward
      ? `${quotedForward.headerText}\0${quotedForward.bodyHtml}`
      : null;

    // Reset collapse state to collapsed whenever an HTML forward appears, changes, or clears.
    useEffect(() => {
      forwardOriginalCollapsedRef.current = true;
      setForwardOriginalCollapsed(true);
      if (!hasLiveEditorView(editor)) return;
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
      if (!hasLiveEditorView(ed)) return;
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

    // Refresh ghost / placeholder decorations whenever suppression or props change.
    useEffect(() => {
      if (!hasLiveEditorView(editor)) return;
      const tr = editor.state.tr
        .setMeta(GHOST_DECORATION_KEY, {
          effectiveGhostText,
          ghostLoading,
          isForwardInlineGhost,
          resolvedPlaceholder,
          diffActive: diffSession !== null,
        })
        .setMeta("addToHistory", false);
      editor.view.dispatch(tr);
    }, [
      editor,
      effectiveGhostText,
      ghostLoading,
      isForwardInlineGhost,
      resolvedPlaceholder,
      diffSession,
    ]);

    const startPendingAiDraftReview = useCallback(
      (text: string, label?: string) => {
        const ed = editorRefInternal.current;
        if (!ed) return;
        const session: InlineDiffSession = {
          id: `pending-ai-${Date.now()}`,
          kind: "draft",
          actionLabel: label?.trim() || "AI reply",
          phase: "review",
          originalHtml: "<p></p>",
          originalPlainText: "",
          suggestedText: text,
          retryPayload: {
            action: "draft",
            scope: "empty",
          },
        };
        suppressChangeRef.current = true;
        try {
          applyInlineDiffToEditor(ed, session);
        } finally {
          suppressChangeRef.current = false;
        }
        setHasNonEmptySelection(false);
        updateDiffSession(session);
      },
      [updateDiffSession],
    );

    const insertSignature = useCallback(
      (html: string, plainText: string): boolean => {
        const ed = editorRefInternal.current;
        if (!hasLiveEditorView(ed) || disabledRef.current) return false;
        const trimmedPlain = plainText.trim();
        const trimmedHtml = html.trim();
        if (!trimmedPlain && !trimmedHtml) return false;

        const currentPlain = extractEditablePlainText(ed.state.doc);
        if (trimmedPlain && currentPlain.trimEnd().endsWith(trimmedPlain)) {
          return false;
        }

        const sigFrag = trimmedHtml
          ? parseHtmlToBlockFragment(ed, sanitizePastedHtml(trimmedHtml))
          : plainTextToBlockFragment(ed, trimmedPlain);
        if (sigFrag.childCount === 0) return false;

        const wasEmpty = currentPlain.trim().length === 0;
        const paragraphType = ed.state.schema.nodes.paragraph;

        if (wasEmpty && paragraphType) {
          const blocks: PMNode[] = [paragraphType.create()];
          sigFrag.forEach((child) => blocks.push(child));
          const combined = Fragment.fromArray(blocks);
          let tr = closeHistory(ed.state.tr)
            .replaceWith(0, ed.state.doc.content.size, combined)
            .setMeta(PLAIN_FORWARD_BYPASS_META, true);
          tr = tr.setSelection(TextSelection.create(tr.doc, 1, 1));
          ed.view.dispatch(tr);
          ed.view.dispatch(closeHistory(ed.state.tr));
          return true;
        }

        const plainRange =
          !quotedForwardRef.current && forwardOriginalCollapsedRef.current
            ? findPlainTextForwardRange(ed.state.doc)
            : null;
        const insertPos = plainRange
          ? plainRange.tailStartPos
          : ed.state.doc.content.size;

        let tr = closeHistory(ed.state.tr)
          .insert(insertPos, sigFrag)
          .setMeta(PLAIN_FORWARD_BYPASS_META, true);
        const endPos = Math.max(
          1,
          Math.min(insertPos + sigFrag.size - 1, tr.doc.content.size),
        );
        tr = tr.setSelection(TextSelection.near(tr.doc.resolve(endPos), -1));
        ed.view.dispatch(tr);
        ed.view.dispatch(closeHistory(ed.state.tr));
        return true;
      },
      [],
    );

    // Expose imperative adapter handle for ComposeModal, ReplyDraftCard, and useGhostAutocomplete.
    useImperativeHandle(
      ref,
      (): RichTextEditorHandle => ({
        focus(caretPos) {
          const ed = editorRefInternal.current;
          if (!hasLiveEditorView(ed) || disabledRef.current || !ed.view.dom.isConnected) {
            pendingFocusRef.current = { caretPos };
            return;
          }
          pendingFocusRef.current = null;
          const plainRange =
            !quotedForwardRef.current && forwardOriginalCollapsedRef.current
              ? findPlainTextForwardRange(ed.state.doc)
              : null;
          focusEditorSync(ed, caretPos, plainRange?.noteEndDocPos);
        },
        scrollIntoView(options) {
          const ed = editorRefInternal.current;
          if (!hasLiveEditorView(ed)) return;
          ed.view.dom.scrollIntoView?.(options);
        },
        isDestroyed() {
          return !hasLiveEditorView(editorRefInternal.current);
        },
        isFocused() {
          const ed = editorRefInternal.current;
          if (!hasLiveEditorView(ed)) return false;
          if (typeof document !== "undefined") {
            const active = document.activeElement;
            if (active === ed.view.dom) return true;
            if (active && ed.view.dom.contains(active)) return true;
          }
          return ed.isFocused;
        },
        getSelection() {
          const ed = editorRefInternal.current;
          if (!hasLiveEditorView(ed)) return null;
          const doc = ed.state.doc;
          return {
            start: docPosToPlainTextOffset(doc, ed.state.selection.from),
            end: docPosToPlainTextOffset(doc, ed.state.selection.to),
          };
        },
        setSelectionRange(start, end) {
          const ed = editorRefInternal.current;
          if (!hasLiveEditorView(ed)) return;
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
        getCleanHtml() {
          const active = diffSessionRef.current;
          if (active) return active.originalHtml;
          const ed = editorRefInternal.current;
          if (!ed) return "";
          return serializeEditableHtml(ed);
        },
        getCleanPlainText() {
          const active = diffSessionRef.current;
          if (active) return active.originalPlainText;
          const ed = editorRefInternal.current;
          if (!ed) return "";
          return extractEditablePlainText(ed.state.doc);
        },
        getEditorElement() {
          const ed = editorRefInternal.current;
          return hasLiveEditorView(ed) ? ed.view.dom : null;
        },
        insertPlainText(text) {
          const ed = editorRefInternal.current;
          if (!hasLiveEditorView(ed)) return;
          insertPlainTextInternal(ed, text);
        },
        replaceWithPlainText(text) {
          const ed = editorRefInternal.current;
          if (!hasLiveEditorView(ed)) return;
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
          if (!hasLiveEditorView(ed)) return;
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
          if (!hasLiveEditorView(ed)) return;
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
          if (!hasLiveEditorView(ed)) return false;
          return ed.commands.undo();
        },
        redo() {
          const ed = editorRefInternal.current;
          if (!hasLiveEditorView(ed)) return false;
          return ed.commands.redo();
        },
        openLinkEditor() {
          openLinkEditor();
        },
        openAskAi() {
          openAskAi(false);
        },
        isDiffActive() {
          return diffSessionRef.current !== null;
        },
        pulseDiffBar() {
          pulseDiffBar();
        },
        startPendingAiDraftReview(text, label) {
          startPendingAiDraftReview(text, label);
        },
        insertSignature(html, plainText) {
          return insertSignature(html, plainText);
        },
        insertInlineImage(attrs, pos) {
          const ed = editorRefInternal.current;
          if (!hasLiveEditorView(ed)) return;
          const imgType = ed.state.schema.nodes[INLINE_IMAGE_NODE_NAME];
          if (!imgType) return;

          const normalizedAttrs: InlineImageNodeAttrs = {
            ...attrs,
            alt:
              attrs.alt !== undefined && attrs.alt !== null
                ? attrs.alt
                : defaultAltTextFromFilename(attrs.filename),
            sizePreset: attrs.sizePreset ?? "large",
            status: attrs.status ?? "ready",
          };
          const node = imgType.create(normalizedAttrs);

          let tr = closeHistory(ed.state.tr);
          const doc = ed.state.doc;
          const plainRange =
            !quotedForwardRef.current && forwardOriginalCollapsedRef.current
              ? findPlainTextForwardRange(doc)
              : null;
          const maxEnd = plainRange ? plainRange.noteEndDocPos : doc.content.size;

          let insertAt: number;
          if (typeof pos === "number" && Number.isFinite(pos)) {
            const clamped = Math.max(0, Math.min(pos, maxEnd));
            const nearSel = TextSelection.near(doc.resolve(clamped));
            insertAt = Math.min(nearSel.from, maxEnd);
            tr = tr.insert(insertAt, node);
            const afterPos = Math.min(insertAt + node.nodeSize, tr.doc.content.size);
            tr = tr.setSelection(TextSelection.near(tr.doc.resolve(afterPos), 1));
          } else {
            const sel = ed.state.selection;
            if (sel instanceof NodeSelection) {
              // Insert right after a selected inline image so multiple inserts stay in order.
              insertAt = Math.min(sel.to, maxEnd);
              tr = tr.insert(insertAt, node);
              const afterPos = Math.min(insertAt + node.nodeSize, tr.doc.content.size);
              tr = tr.setSelection(TextSelection.near(tr.doc.resolve(afterPos), 1));
            } else {
              const from = Math.min(sel.from, maxEnd);
              const to = Math.min(sel.to, maxEnd);
              if (from !== sel.from || to !== sel.to) {
                tr = tr.setSelection(TextSelection.create(doc, from, to));
              }
              tr = tr.replaceSelectionWith(node, false);
              const afterPos = Math.min(from + node.nodeSize, tr.doc.content.size);
              tr = tr.setSelection(TextSelection.near(tr.doc.resolve(afterPos), 1));
            }
          }

          ed.view.dispatch(tr);
          ed.view.dispatch(closeHistory(ed.state.tr));
        },
        updateInlineImage(attachmentId, patch) {
          const ed = editorRefInternal.current;
          if (!hasLiveEditorView(ed) || !attachmentId) return;
          const targets: Array<{ pos: number; node: PMNode }> = [];
          ed.state.doc.descendants((node, pos) => {
            if (
              node.type.name === INLINE_IMAGE_NODE_NAME &&
              (node.attrs as InlineImageNodeAttrs).attachmentId === attachmentId
            ) {
              targets.push({ pos, node });
            }
            return true;
          });
          if (targets.length === 0) return;

          const patchKeys = Object.keys(patch);
          const isTransientOrHydration =
            patchKeys.every(
              (k) =>
                k === "status" ||
                k === "progress" ||
                k === "errorMessage" ||
                k === "attachmentId" ||
                k === "contentId" ||
                k === "filename" ||
                k === "naturalWidth" ||
                k === "naturalHeight" ||
                k === "width" ||
                k === "height" ||
                k === "wasDownscaled" ||
                k === "alt" ||
                k === "sizePreset",
            ) &&
            ("status" in patch || "progress" in patch || "errorMessage" in patch);

          let tr = ed.state.tr;
          if (isTransientOrHydration) {
            tr = tr.setMeta("addToHistory", false);
          }
          for (const { pos, node } of targets) {
            tr = tr.setNodeMarkup(pos, undefined, {
              ...node.attrs,
              ...patch,
            });
          }
          ed.view.dispatch(tr);
        },
        removeInlineImage(attachmentId) {
          const ed = editorRefInternal.current;
          if (!hasLiveEditorView(ed) || !attachmentId) return;
          const ranges: Array<{ from: number; to: number }> = [];
          ed.state.doc.descendants((node, pos) => {
            if (
              node.type.name === INLINE_IMAGE_NODE_NAME &&
              (node.attrs as InlineImageNodeAttrs).attachmentId === attachmentId
            ) {
              ranges.push({ from: pos, to: pos + node.nodeSize });
            }
            return true;
          });
          if (ranges.length === 0) return;
          let tr = closeHistory(ed.state.tr);
          for (let i = ranges.length - 1; i >= 0; i--) {
            tr = tr.delete(ranges[i].from, ranges[i].to);
          }
          ed.view.dispatch(tr);
          ed.view.dispatch(closeHistory(ed.state.tr));
        },
        getInlineImageIds() {
          const ed = editorRefInternal.current;
          if (!ed || ed.isDestroyed) return [];
          const ids: string[] = [];
          ed.state.doc.descendants((node) => {
            if (node.type.name === INLINE_IMAGE_NODE_NAME) {
              const attId = (node.attrs as InlineImageNodeAttrs).attachmentId;
              if (attId) ids.push(attId);
            }
            return true;
          });
          return ids;
        },
      }),
      [
        insertPlainTextInternal,
        insertSignature,
        openAskAi,
        openLinkEditor,
        pulseDiffBar,
        startPendingAiDraftReview,
        syncPlainForwardState,
      ],
    );

    const sanitizedQuotedForwardHtml = useMemo(
      () =>
        quotedForward
          ? sanitizeForwardHtml(quotedForward.bodyHtml, { mode: "draft" })
          : "",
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

    const showGhostText = Boolean(effectiveGhostText);
    const showGhostLoading = Boolean(
      ghostLoading &&
        ghostLoadingLabel &&
        !showGhostText &&
        !aiOffline &&
        !diffSession &&
        !askAiOpen,
    );

    const showSelectionToolbar = Boolean(
      showToolbar &&
        hasNonEmptySelection &&
        !diffSession &&
        !askAiOpen &&
        !showGhostText &&
        !disabled,
    );

    const showEditorHintRow = Boolean(
      showToolbar &&
        !disabled &&
        !diffSession &&
        !askAiOpen &&
        !showSelectionToolbar,
    );

    const handleToggleQuotedReply = useCallback(() => {
      const next = !isQuotedReplyExpanded;
      if (quotedReplyExpanded === undefined) {
        setInternalQuotedReplyExpanded(next);
      }
      onQuotedReplyExpandedChange?.(next);
    }, [isQuotedReplyExpanded, onQuotedReplyExpandedChange, quotedReplyExpanded]);

    const handleRootKeyDown = useCallback(
      (event: ReactKeyboardEvent<HTMLDivElement>) => {
        if (
          diffSessionRef.current !== null &&
          (event.metaKey || event.ctrlKey) &&
          event.key === "Enter"
        ) {
          event.preventDefault();
          event.stopPropagation();
          pulseDiffBar();
          return;
        }
        onKeyDown?.(event);
      },
      [onKeyDown, pulseDiffBar],
    );

    const handleEditorWrapDrop = useCallback(
      (event: ReactDragEvent<HTMLDivElement>) => {
        if (event.defaultPrevented || disabledRef.current) return;
        const dt = event.dataTransfer;
        if (!dataTransferHasFiles(dt) || !onDropFilesOnBodyRef.current) return;
        const { files, hadFolder } = extractDroppedFilesAndFolders(dt);
        if (files.length === 0 && !hadFolder) return;
        event.preventDefault();
        event.stopPropagation();
        const ed = editorRefInternal.current;
        let insertPos: number | null = null;
        if (hasLiveEditorView(ed)) {
          try {
            const coords = ed.view.posAtCoords({
              left: event.clientX,
              top: event.clientY,
            });
            if (coords && typeof coords.pos === "number") {
              insertPos = coords.pos;
            }
          } catch {
            insertPos = null;
          }
        }
        onDropFilesOnBodyRef.current(files, hadFolder, insertPos);
      },
      [],
    );

    return (
      <div
        className={`rich-text-editor-root${
          isCollapsedForwardActive ? " has-collapsed-forward" : ""
        }`}
        onKeyDown={handleRootKeyDown}
      >
        <div
          className={`compose-editor-wrap ghost-editor-wrap ${
            showGhostText ? "has-ghost" : ""
          } ${isForwardInlineGhost && showGhostText ? "is-forward-ghost" : ""}`}
          onDrop={handleEditorWrapDrop}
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
              className="ghost-editor-overlay is-inline-block"
            >
              <span className="ghost-editor-text is-inline-block">
                {effectiveGhostText}
              </span>
              <span className="ghost-hint-inline">
                <KeyboardHint>Tab</KeyboardHint> accept{" "}
                <span className="ghost-hint-sep">·</span>{" "}
                <KeyboardHint>Esc</KeyboardHint> dismiss
              </span>
            </div>
          )}

          <EditorContent
            editor={editor}
            className="rich-text-editor-surface"
            data-placeholder={resolvedPlaceholder || undefined}
          />
        </div>

        <LinkPopover
          editor={editor}
          disabled={disabled}
          open={linkEditorOpen}
          onClose={closeLinkEditor}
        />

        <SlashMenu
          open={slashState !== null}
          query={slashState?.query ?? ""}
          anchorRect={slashState?.anchorRect ?? null}
          aiDisabled={effectiveAiDisabled}
          showSummarize={showSummarizeCommand}
          activeIndex={slashActiveIndex}
          onActiveIndexChange={(idx) => {
            slashActiveIndexRef.current = idx;
            setSlashActiveIndex(idx);
          }}
          onSelect={handleSlashSelect}
          onClose={() => {
            if (slashStateRef.current) {
              dismissedSlashPosRef.current = slashStateRef.current.from;
            }
            setSlashState(null);
            slashStateRef.current = null;
          }}
        />

        {diffSession && (
          <InlineDiffBar
            session={diffSession}
            pulseSeq={diffPulseSeq}
            privacyBadge={privacyBadge}
            aiOffline={aiOffline}
            onOpenAiSettings={onOpenAiSettings}
            onStop={handleStopDiff}
            onRetry={handleRetryDiff}
            onReject={handleRejectDiff}
            onAccept={handleAcceptDiff}
          />
        )}

        {!diffSession && (
          <AskAiBar
            open={askAiOpen}
            scope={askAiScope}
            privacyBadge={privacyBadge}
            aiOffline={aiOffline}
            onOpenAiSettings={onOpenAiSettings}
            onSubmit={(instruction, quickAction) => {
              const action: AiRewriteAction | "draft" =
                quickAction ?? (askAiScope === "empty" ? "draft" : "custom");
              void executeAiAction({
                action,
                scope: askAiScope,
                instruction,
              });
            }}
            onClose={() => closeAskAi(true)}
          />
        )}

        <SelectionToolbar
          ref={selectionToolbarRef}
          editor={editor}
          visible={showSelectionToolbar}
          aiDisabled={effectiveAiDisabled}
          onOpenLinkEditor={openLinkEditor}
          onRunAiRewrite={(action) => {
            void executeAiAction({ action, scope: "selection" });
          }}
          onOpenCustomAsk={() => openAskAi(true)}
        />

        {showEditorHintRow && (
          <div className="editor-hint-row" data-testid="editor-hint-row">
            <span className="editor-hint-item">
              Select text to format or rewrite
            </span>
            <span className="editor-hint-item">
              Type <KeyboardHint>/</KeyboardHint> for blocks and AI
            </span>
            <span className="editor-hint-spacer" />
            <button
              type="button"
              className="editor-ask-ai-btn"
              data-testid="editor-ask-ai-btn"
              disabled={effectiveAiDisabled}
              title={
                effectiveAiDisabled
                  ? "Local AI offline"
                  : `Open Ask AI (${formatShortcut({ mod: true, key: "J" })})`
              }
              onClick={() => openAskAi(false)}
            >
              <KeyboardHint>{formatShortcut({ mod: true, key: "J" })}</KeyboardHint>
              <span>Ask AI</span>
            </button>
          </div>
        )}

        {quotedReply && (
          <div
            className="quoted-reply-section"
            data-testid="quoted-reply-section"
            contentEditable={false}
          >
            <button
              type="button"
              className="quoted-reply-toggle"
              data-testid="quoted-reply-toggle"
              aria-expanded={isQuotedReplyExpanded}
              aria-controls={quotedReplyBodyId}
              aria-label={
                isQuotedReplyExpanded
                  ? "Hide quoted thread"
                  : "Show quoted thread"
              }
              title={
                isQuotedReplyExpanded
                  ? "Hide quoted thread"
                  : "Show quoted thread"
              }
              disabled={disabled}
              onClick={handleToggleQuotedReply}
            >
              •••
            </button>
            <div
              id={quotedReplyBodyId}
              className="quoted-reply-body"
              data-testid="quoted-reply-body"
              hidden={!isQuotedReplyExpanded}
            >
              {quotedReply.attribution && (
                <div className="quoted-reply-attribution">
                  {quotedReply.attribution}
                </div>
              )}
              <div className="quoted-reply-text">{quotedReply.bodyText}</div>
            </div>
          </div>
        )}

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
              <QuotedForwardBody
                sanitizedDraftHtml={sanitizedQuotedForwardHtml}
                forwardInlineImageStates={forwardInlineImageStates}
                resolveInlineImageUrl={resolveInlineImageUrl}
                disabled={disabled}
                onRetryForwardInlineImage={onRetryForwardInlineImage}
                onRemoveForwardInlineImage={onRemoveForwardInlineImage}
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
