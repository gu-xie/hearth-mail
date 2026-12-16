import { Extension, Mark, type Editor } from "@tiptap/react";
import { DOMParser as PMDOMParser, Fragment, Slice, type Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { closeHistory } from "@tiptap/pm/history";
import type { AiPromptScope, AiRewriteAction } from "./aiStatus";
import { sanitizeDraftHtml, sanitizeOutgoingHtml } from "./composeHtml";
import { INLINE_IMAGE_NODE_NAME } from "./inlineImageExtension";
import { formatShortcut } from "../shared/platform";

export interface InlineDiffSession {
  id: string;
  kind: "selection" | "paragraph" | "whole" | "draft";
  actionLabel: string; // e.g. "Shorten", "Friendlier", "Fix grammar", '⌘J · "…"', "Draft reply"
  phase: "streaming" | "review";
  originalHtml: string;
  originalPlainText: string;
  /** Doc positions for selection/paragraph diffs (ignored for whole/draft). */
  fromPos?: number;
  toPos?: number;
  originalSliceText?: string;
  suggestedText: string;
  retryPayload: {
    action: AiRewriteAction | "draft";
    scope: AiPromptScope;
    instruction?: string;
  };
}

export interface InlineDiffPluginState {
  active: boolean;
  kind: InlineDiffSession["kind"] | null;
  phase: InlineDiffSession["phase"] | null;
  /** Document anchor position for the inline deletion widget (selection/paragraph). */
  delPos: number;
  /** Original removed text shown in `.diff-del` for selection/paragraph diffs. */
  originalSliceText: string;
  /** Sanitized original HTML shown in `.diff-block-del` for whole-message diffs. */
  originalHtml: string;
  /** Position of the streaming caret while waiting for AI response. */
  streamingPos: number;
}

const EMPTY_PLUGIN_STATE: InlineDiffPluginState = {
  active: false,
  kind: null,
  phase: null,
  delPos: 1,
  originalSliceText: "",
  originalHtml: "",
  streamingPos: 1,
};

export const INLINE_DIFF_PLUGIN_KEY = new PluginKey<InlineDiffPluginState>(
  "hearthInlineDiff",
);

export const INLINE_DIFF_BYPASS_META = "hearthInlineDiffBypass";

/**
 * Editable insertion mark used during inline diff review (`selection`, `paragraph`, `whole`).
 * `inclusive: true` ensures any manual edits typed by the user inside the inserted range
 * stay marked as part of the insertion and are kept seamlessly on Accept.
 */
export const DiffInsMark = Mark.create({
  name: "diffIns",
  inclusive: true,
  excludes: "",
  parseHTML() {
    return [{ tag: "ins.diff-ins" }];
  },
  renderHTML() {
    return ["ins", { class: "diff-ins", "data-diff-ins": "true" }, 0];
  },
});

function isInlineImageNode(node: PMNode): boolean {
  return node.type.name === INLINE_IMAGE_NODE_NAME;
}

function isStandaloneInlineImageBlock(node: PMNode): boolean {
  let hasImage = false;
  let hasText = false;
  node.descendants((child) => {
    if (isInlineImageNode(child)) {
      hasImage = true;
    } else if (child.isText && (child.text ?? "").trim().length > 0) {
      hasText = true;
    }
    return true;
  });
  return hasImage && !hasText;
}

function buildWholeDiffOriginalHtml(originalHtml: string): string {
  if (!originalHtml || !originalHtml.trim()) return "";
  const draftClean = sanitizeDraftHtml(originalHtml);
  const source = draftClean || sanitizeOutgoingHtml(originalHtml);
  if (!source) return "";
  const parsed = new DOMParser().parseFromString(source, "text/html");
  for (const img of Array.from(parsed.body.querySelectorAll("img"))) {
    const alt = (img.getAttribute("alt") ?? "").replace(/\s+/g, " ").trim();
    const text = parsed.createTextNode(alt ? `[image: ${alt}]` : "[image]");
    img.parentNode?.replaceChild(text, img);
  }
  return sanitizeOutgoingHtml(parsed.body.innerHTML);
}

export const InlineDiffExtension = Extension.create({
  name: "hearthInlineDiff",
  addProseMirrorPlugins() {
    return [
      new Plugin<InlineDiffPluginState>({
        key: INLINE_DIFF_PLUGIN_KEY,
        state: {
          init() {
            return EMPTY_PLUGIN_STATE;
          },
          apply(tr, prev) {
            const nextMeta = tr.getMeta(INLINE_DIFF_PLUGIN_KEY) as
              | InlineDiffPluginState
              | null
              | undefined;
            if (nextMeta !== undefined) {
              return nextMeta ?? EMPTY_PLUGIN_STATE;
            }
            if (!prev.active || !tr.docChanged) {
              return prev;
            }
            return {
              ...prev,
              delPos: Math.max(
                0,
                Math.min(tr.mapping.map(prev.delPos, -1), tr.doc.content.size),
              ),
              streamingPos: Math.max(
                0,
                Math.min(tr.mapping.map(prev.streamingPos, 1), tr.doc.content.size),
              ),
            };
          },
        },
        props: {
          decorations(state) {
            const pluginState = INLINE_DIFF_PLUGIN_KEY.getState(state);
            if (!pluginState || !pluginState.active || !pluginState.kind) {
              return DecorationSet.empty;
            }

            const decos: Decoration[] = [];

            if (
              pluginState.kind === "selection" ||
              pluginState.kind === "paragraph"
            ) {
              const delPos = Math.max(
                0,
                Math.min(pluginState.delPos, state.doc.content.size),
              );
              if (pluginState.originalSliceText.length > 0) {
                decos.push(
                  Decoration.widget(
                    delPos,
                    () => {
                      const del = document.createElement("del");
                      del.className = "diff-del";
                      del.setAttribute("contenteditable", "false");
                      del.setAttribute("data-diff-del", "true");
                      del.textContent = pluginState.originalSliceText;
                      return del;
                    },
                    {
                      side: -1,
                      key: `diff-del:${delPos}:${pluginState.originalSliceText}`,
                    },
                  ),
                );
              }
              if (pluginState.phase === "streaming") {
                const caretPos = Math.max(
                  0,
                  Math.min(pluginState.streamingPos, state.doc.content.size),
                );
                decos.push(
                  Decoration.widget(
                    caretPos,
                    () => {
                      const caret = document.createElement("span");
                      caret.className = "diff-streaming-caret";
                      caret.setAttribute("aria-hidden", "true");
                      caret.setAttribute("contenteditable", "false");
                      return caret;
                    },
                    { side: 1, key: `diff-stream:${caretPos}` },
                  ),
                );
              }
            } else if (pluginState.kind === "whole") {
              const cleanOriginalHtml = buildWholeDiffOriginalHtml(
                pluginState.originalHtml,
              );
              decos.push(
                Decoration.widget(
                  0,
                  () => {
                    const block = document.createElement("div");
                    block.className = "diff-block-del diff-del";
                    block.setAttribute("contenteditable", "false");
                    block.setAttribute("data-diff-block-del", "true");
                    block.setAttribute("aria-label", "Original message before rewrite");
                    block.innerHTML = cleanOriginalHtml || "<p></p>";
                    return block;
                  },
                  {
                    side: -1,
                    key: `diff-block-del:${cleanOriginalHtml.length}`,
                  },
                ),
              );

              if (pluginState.phase === "review") {
                let pos = 0;
                for (let i = 0; i < state.doc.childCount; i++) {
                  const child = state.doc.child(i);
                  if (!isStandaloneInlineImageBlock(child)) {
                    decos.push(
                      Decoration.node(pos, pos + child.nodeSize, {
                        class: "diff-block-ins",
                        "data-diff-block-ins": "true",
                      }),
                    );
                  }
                  pos += child.nodeSize;
                }
              } else if (pluginState.phase === "streaming") {
                const caretPos = Math.min(1, state.doc.content.size);
                decos.push(
                  Decoration.widget(
                    caretPos,
                    () => {
                      const caret = document.createElement("span");
                      caret.className = "diff-streaming-caret";
                      caret.setAttribute("aria-hidden", "true");
                      caret.setAttribute("contenteditable", "false");
                      return caret;
                    },
                    { side: 1, key: "diff-whole-stream" },
                  ),
                );
              }
            } else if (
              pluginState.kind === "draft" &&
              pluginState.phase === "streaming"
            ) {
              const caretPos = Math.min(1, state.doc.content.size);
              decos.push(
                Decoration.widget(
                  caretPos,
                  () => {
                    const caret = document.createElement("span");
                    caret.className = "diff-streaming-caret";
                    caret.setAttribute("aria-hidden", "true");
                    caret.setAttribute("contenteditable", "false");
                    return caret;
                  },
                  { side: 1, key: "diff-draft-stream" },
                ),
              );
            }

            return DecorationSet.create(state.doc, decos);
          },
        },
      }),
    ];
  },
});

export function formatDiffActionLabel(
  action: AiRewriteAction | "draft" | "summarize",
  instruction?: string,
): string {
  switch (action) {
    case "shorten":
      return "Shorten";
    case "friendlier":
      return "Friendlier";
    case "grammar":
      return "Fix grammar";
    case "draft": {
      const trimmed = (instruction ?? "").trim();
      if (trimmed) {
        const clipped =
          trimmed.length > 28 ? `${trimmed.slice(0, 27).trimEnd()}…` : trimmed;
        return `${formatShortcut({ mod: true, key: "J" })} · “${clipped}”`;
      }
      return "Draft reply";
    }
    case "summarize":
      return "Summarize thread";
    case "custom": {
      const trimmed = (instruction ?? "").trim();
      if (trimmed) {
        const clipped =
          trimmed.length > 28 ? `${trimmed.slice(0, 27).trimEnd()}…` : trimmed;
        return `${formatShortcut({ mod: true, key: "J" })} · “${clipped}”`;
      }
      return "Rewrite";
    }
  }
}

function parseHtmlToFragment(editor: Editor, html: string): Fragment {
  const container = document.createElement("div");
  container.innerHTML = html || "<p></p>";
  const parsedDoc = PMDOMParser.fromSchema(editor.state.schema).parse(container);
  const children: PMNode[] = [];
  parsedDoc.forEach((child) => children.push(child));
  if (children.length === 0) {
    const p = editor.state.schema.nodes.paragraph?.create();
    if (p) children.push(p);
  }
  return Fragment.fromArray(children);
}

function plainTextToDiffBlocks(
  editor: Editor,
  text: string,
  withDiffInsMark: boolean,
): Fragment {
  const { schema } = editor.state;
  const paragraphType = schema.nodes.paragraph;
  const hardBreakType = schema.nodes.hardBreak;
  const diffInsType = schema.marks.diffIns;
  if (!paragraphType) return Fragment.empty;

  const marks = withDiffInsMark && diffInsType ? [diffInsType.create()] : [];
  if (!text) {
    return Fragment.fromArray([paragraphType.create()]);
  }

  const normalized = text.replace(/\r\n/g, "\n");
  const paragraphs = normalized.split("\n\n");
  const blocks: PMNode[] = paragraphs.map((para) => {
    if (!para) return paragraphType.create();
    const lines = para.split("\n");
    const inline: PMNode[] = [];
    lines.forEach((line, idx) => {
      if (idx > 0 && hardBreakType) {
        inline.push(hardBreakType.create());
      }
      if (line.length > 0) {
        inline.push(schema.text(line, marks));
      }
    });
    return paragraphType.create(null, inline);
  });

  return Fragment.fromArray(blocks);
}

function plainTextToInlineNodes(
  editor: Editor,
  text: string,
  withDiffInsMark: boolean,
): PMNode[] {
  const { schema } = editor.state;
  const hardBreakType = schema.nodes.hardBreak;
  const diffInsType = schema.marks.diffIns;
  const marks = withDiffInsMark && diffInsType ? [diffInsType.create()] : [];
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const nodes: PMNode[] = [];
  lines.forEach((line, idx) => {
    if (idx > 0 && hardBreakType) {
      nodes.push(hardBreakType.create());
    }
    if (line.length > 0) {
      nodes.push(schema.text(line, marks));
    }
  });
  return nodes;
}

/**
 * Returns the ProseMirror range `[fromPos, toPos]` and plain text of the current textblock
 * (used when `/shorten`, `/friendlier`, or `/grammar` is invoked with a collapsed caret).
 */
export function getCurrentParagraphRange(
  editor: Editor,
): { fromPos: number; toPos: number; text: string } | null {
  const { state } = editor;
  const $from = state.selection.$from;
  if ($from.depth < 1 || !$from.parent.isTextblock) {
    return null;
  }
  const fromPos = $from.start($from.depth);
  const toPos = $from.end($from.depth);
  const text = state.doc.textBetween(fromPos, toPos, "\n");
  return { fromPos, toPos, text };
}

interface PreservedInlineImageAnchor {
  node: PMNode;
  paragraphIndex: number;
  totalParagraphs: number;
  isStandaloneParagraph: boolean;
  offsetRatio: number;
}

function cloneUnmarkedInlineImage(node: PMNode): PMNode {
  return node.type.create(node.attrs, null, []);
}

function extractPreservedInlineImages(
  fragment: Fragment,
): PreservedInlineImageAnchor[] {
  const anchors: PreservedInlineImageAnchor[] = [];
  const totalParagraphs = fragment.childCount;

  for (let i = 0; i < totalParagraphs; i++) {
    const block = fragment.child(i);
    let blockTextLen = 0;
    block.descendants((child) => {
      if (child.isText) {
        blockTextLen += (child.text ?? "").length;
      }
      return true;
    });
    const standalone = isStandaloneInlineImageBlock(block);
    let seenTextLen = 0;

    block.descendants((child) => {
      if (child.isText) {
        seenTextLen += (child.text ?? "").length;
      } else if (isInlineImageNode(child)) {
        const offsetRatio =
          blockTextLen > 0 ? seenTextLen / blockTextLen : 0;
        anchors.push({
          node: cloneUnmarkedInlineImage(child),
          paragraphIndex: i,
          totalParagraphs,
          isStandaloneParagraph: standalone,
          offsetRatio,
        });
      }
      return true;
    });
  }

  return anchors;
}

function insertInlineNodeIntoParagraphAtRatio(
  paragraph: PMNode,
  imageNode: PMNode,
  offsetRatio: number,
  editor: Editor,
): PMNode {
  const { schema } = editor.state;
  const children: PMNode[] = [];
  let totalText = 0;
  paragraph.forEach((child) => {
    children.push(child);
    if (child.isText) totalText += (child.text ?? "").length;
  });

  if (children.length === 0 || offsetRatio <= 0.1) {
    return paragraph.type.create(paragraph.attrs, [imageNode, ...children]);
  }
  if (offsetRatio >= 0.9 || totalText === 0) {
    return paragraph.type.create(paragraph.attrs, [...children, imageNode]);
  }

  const targetChar = Math.round(offsetRatio * totalText);
  let consumed = 0;
  const nextChildren: PMNode[] = [];
  let inserted = false;

  for (const child of children) {
    if (!inserted && child.isText && child.text) {
      const len = child.text.length;
      if (consumed + len >= targetChar) {
        const splitAt = Math.max(0, Math.min(len, targetChar - consumed));
        const before = child.text.slice(0, splitAt);
        const after = child.text.slice(splitAt);
        if (before) nextChildren.push(schema.text(before, child.marks));
        nextChildren.push(imageNode);
        if (after) nextChildren.push(schema.text(after, child.marks));
        inserted = true;
        consumed += len;
        continue;
      }
      consumed += len;
    }
    nextChildren.push(child);
  }
  if (!inserted) {
    nextChildren.push(imageNode);
  }
  return paragraph.type.create(paragraph.attrs, nextChildren);
}

function mergePreservedImagesIntoBlocks(
  editor: Editor,
  baseBlocks: PMNode[],
  anchors: PreservedInlineImageAnchor[],
): Fragment {
  if (anchors.length === 0) {
    return Fragment.fromArray(baseBlocks);
  }
  const paragraphType = editor.state.schema.nodes.paragraph;
  const mutableBlocks =
    baseBlocks.length > 0
      ? [...baseBlocks]
      : paragraphType
        ? [paragraphType.create()]
        : [];
  const blockCount = mutableBlocks.length;

  // 1. Re-insert non-standalone inline images into proportional text paragraphs (untouched, no diffIns mark).
  const inlineAnchors = anchors.filter((a) => !a.isStandaloneParagraph);
  for (const anchor of inlineAnchors) {
    if (mutableBlocks.length === 0) break;
    const ratio =
      anchor.totalParagraphs > 1
        ? anchor.paragraphIndex / (anchor.totalParagraphs - 1)
        : 0;
    const targetIdx = Math.max(
      0,
      Math.min(Math.round(ratio * Math.max(0, blockCount - 1)), blockCount - 1),
    );
    const targetBlock = mutableBlocks[targetIdx];
    if (targetBlock && targetBlock.isTextblock) {
      mutableBlocks[targetIdx] = insertInlineNodeIntoParagraphAtRatio(
        targetBlock,
        anchor.node,
        anchor.offsetRatio,
        editor,
      );
    }
  }

  // 2. Re-insert standalone inline image paragraphs at proportional block slots (preserving exact order).
  const standaloneAnchors = anchors.filter((a) => a.isStandaloneParagraph);
  if (standaloneAnchors.length === 0 || !paragraphType) {
    return Fragment.fromArray(mutableBlocks);
  }

  const slotBuckets = new Map<number, PMNode[]>();
  for (const anchor of standaloneAnchors) {
    const ratio =
      anchor.totalParagraphs > 1
        ? anchor.paragraphIndex / (anchor.totalParagraphs - 1)
        : 0;
    const slot = Math.max(0, Math.min(Math.round(ratio * blockCount), blockCount));
    const bucket = slotBuckets.get(slot) ?? [];
    bucket.push(paragraphType.create(null, [anchor.node]));
    slotBuckets.set(slot, bucket);
  }

  const merged: PMNode[] = [];
  for (let slot = 0; slot <= blockCount; slot++) {
    const bucket = slotBuckets.get(slot);
    if (bucket) {
      for (const imgPara of bucket) {
        merged.push(imgPara);
      }
    }
    if (slot < blockCount) {
      merged.push(mutableBlocks[slot]);
    }
  }

  return Fragment.fromArray(merged);
}

function collectRangeInlineImages(
  doc: PMNode,
  fromPos: number,
  toPos: number,
): { leading: PMNode[]; trailing: PMNode[]; hasImages: boolean } {
  const leading: PMNode[] = [];
  const trailing: PMNode[] = [];
  let seenText = false;
  let hasImages = false;

  doc.nodesBetween(fromPos, toPos, (node, pos) => {
    if (isInlineImageNode(node)) {
      if (pos >= fromPos && pos + node.nodeSize <= toPos) {
        hasImages = true;
        const clean = cloneUnmarkedInlineImage(node);
        if (!seenText) {
          leading.push(clean);
        } else {
          trailing.push(clean);
        }
      }
      return false;
    }
    if (node.isText && node.text) {
      const sliceStart = Math.max(0, fromPos - pos);
      const sliceEnd = Math.min(node.text.length, toPos - pos);
      if (sliceEnd > sliceStart && node.text.slice(sliceStart, sliceEnd).trim().length > 0) {
        seenText = true;
      }
    }
    return true;
  });

  return { leading, trailing, hasImages };
}

/**
 * Applies a streaming or review `InlineDiffSession` into the TipTap editor document and
 * decoration plugin state. Always restores from `session.originalHtml` first when transitioning
 * so positions stay deterministic across streaming -> review and retry transitions.
 * Preserves every `hearthInlineImage` node untouched (AC 95).
 */
export function applyInlineDiffToEditor(
  editor: Editor,
  session: InlineDiffSession,
): void {
  const { schema } = editor.state;
  const diffInsType = schema.marks.diffIns;

  // Start from a clean base restored from originalHtml so fromPos/toPos are always exact.
  const baseFrag = parseHtmlToFragment(editor, session.originalHtml || "<p></p>");
  const preservedWholeImages = extractPreservedInlineImages(baseFrag);
  let tr = editor.state.tr
    .replaceWith(0, editor.state.doc.content.size, baseFrag)
    .setMeta("addToHistory", false)
    .setMeta(INLINE_DIFF_BYPASS_META, true);

  if (session.kind === "selection" || session.kind === "paragraph") {
    const docSize = tr.doc.content.size;
    const fromPos = Math.max(
      1,
      Math.min(session.fromPos ?? 1, Math.max(1, docSize)),
    );
    const toPos = Math.max(fromPos, Math.min(session.toPos ?? fromPos, docSize));
    const rangeImages = collectRangeInlineImages(tr.doc, fromPos, toPos);

    if (session.phase === "streaming") {
      // Remove original text from editable content while keeping any inline images untouched.
      if (rangeImages.hasImages) {
        const kept = [...rangeImages.leading, ...rangeImages.trailing];
        tr = tr.replaceWith(fromPos, toPos, Fragment.fromArray(kept));
      } else {
        tr = tr.delete(fromPos, toPos);
      }
      const caretPos = Math.min(fromPos, tr.doc.content.size);
      tr = tr.setSelection(TextSelection.create(tr.doc, caretPos, caretPos));
      tr = tr.setMeta(INLINE_DIFF_PLUGIN_KEY, {
        active: true,
        kind: session.kind,
        phase: "streaming",
        delPos: caretPos,
        originalSliceText: session.originalSliceText ?? "",
        originalHtml: session.originalHtml,
        streamingPos: caretPos,
      } satisfies InlineDiffPluginState);
    } else {
      const replacementText = session.suggestedText;
      let insEndPos = fromPos;
      if (replacementText.includes("\n\n")) {
        const blockFrag = plainTextToDiffBlocks(editor, replacementText, true);
        const blocks: PMNode[] = [];
        blockFrag.forEach((b) => blocks.push(b));
        if (rangeImages.hasImages && blocks.length > 0) {
          if (rangeImages.leading.length > 0) {
            const first = blocks[0];
            const firstChildren: PMNode[] = [...rangeImages.leading];
            first.forEach((c) => firstChildren.push(c));
            blocks[0] = first.type.create(first.attrs, firstChildren);
          }
          if (rangeImages.trailing.length > 0) {
            const lastIdx = blocks.length - 1;
            const last = blocks[lastIdx];
            const lastChildren: PMNode[] = [];
            last.forEach((c) => lastChildren.push(c));
            lastChildren.push(...rangeImages.trailing);
            blocks[lastIdx] = last.type.create(last.attrs, lastChildren);
          }
        }
        const finalFrag = Fragment.fromArray(blocks);
        const beforeSize = tr.doc.content.size;
        tr = tr.replaceRange(fromPos, toPos, new Slice(finalFrag, 1, 1));
        const delta = tr.doc.content.size - beforeSize;
        insEndPos = Math.max(fromPos, Math.min(toPos + delta, tr.doc.content.size));
      } else {
        const inlineNodes = plainTextToInlineNodes(editor, replacementText, true);
        const combinedNodes = rangeImages.hasImages
          ? [...rangeImages.leading, ...inlineNodes, ...rangeImages.trailing]
          : inlineNodes;
        if (combinedNodes.length > 0) {
          const frag = Fragment.fromArray(combinedNodes);
          tr = tr.replaceWith(fromPos, toPos, frag);
          insEndPos = Math.min(fromPos + frag.size, tr.doc.content.size);
        } else {
          tr = tr.delete(fromPos, toPos);
          insEndPos = Math.min(fromPos, tr.doc.content.size);
        }
      }
      tr = tr.setSelection(TextSelection.near(tr.doc.resolve(insEndPos), -1));
      if (diffInsType) {
        tr = tr.addStoredMark(diffInsType.create());
      }
      tr = tr.setMeta(INLINE_DIFF_PLUGIN_KEY, {
        active: true,
        kind: session.kind,
        phase: "review",
        delPos: Math.min(fromPos, tr.doc.content.size),
        originalSliceText: session.originalSliceText ?? "",
        originalHtml: session.originalHtml,
        streamingPos: insEndPos,
      } satisfies InlineDiffPluginState);
    }
  } else if (session.kind === "whole") {
    if (session.phase === "streaming") {
      const paragraphType = schema.nodes.paragraph;
      const streamingBlocks: PMNode[] = [];
      if (paragraphType) {
        streamingBlocks.push(paragraphType.create());
        for (const anchor of preservedWholeImages) {
          streamingBlocks.push(paragraphType.create(null, [anchor.node]));
        }
      }
      const emptyFrag =
        streamingBlocks.length > 0
          ? Fragment.fromArray(streamingBlocks)
          : plainTextToDiffBlocks(editor, "", false);
      tr = tr.replaceWith(0, tr.doc.content.size, emptyFrag);
      tr = tr.setSelection(
        TextSelection.create(tr.doc, Math.min(1, tr.doc.content.size)),
      );
      tr = tr.setMeta(INLINE_DIFF_PLUGIN_KEY, {
        active: true,
        kind: "whole",
        phase: "streaming",
        delPos: 0,
        originalSliceText: session.originalPlainText,
        originalHtml: session.originalHtml,
        streamingPos: Math.min(1, tr.doc.content.size),
      } satisfies InlineDiffPluginState);
    } else {
      const rawBlocksFrag = plainTextToDiffBlocks(editor, session.suggestedText, true);
      const rawBlocks: PMNode[] = [];
      rawBlocksFrag.forEach((b) => rawBlocks.push(b));
      const newBlocks = mergePreservedImagesIntoBlocks(
        editor,
        rawBlocks,
        preservedWholeImages,
      );
      tr = tr.replaceWith(0, tr.doc.content.size, newBlocks);
      const endPos = Math.max(1, tr.doc.content.size - 1);
      tr = tr.setSelection(TextSelection.near(tr.doc.resolve(endPos), -1));
      if (diffInsType) {
        tr = tr.addStoredMark(diffInsType.create());
      }
      tr = tr.setMeta(INLINE_DIFF_PLUGIN_KEY, {
        active: true,
        kind: "whole",
        phase: "review",
        delPos: 0,
        originalSliceText: session.originalPlainText,
        originalHtml: session.originalHtml,
        streamingPos: endPos,
      } satisfies InlineDiffPluginState);
    }
  } else {
    // kind === "draft"
    if (session.phase === "streaming") {
      const emptyFrag = plainTextToDiffBlocks(editor, "", false);
      tr = tr.replaceWith(0, tr.doc.content.size, emptyFrag);
      tr = tr.setSelection(
        TextSelection.create(tr.doc, Math.min(1, tr.doc.content.size)),
      );
      tr = tr.setMeta(INLINE_DIFF_PLUGIN_KEY, {
        active: true,
        kind: "draft",
        phase: "streaming",
        delPos: 0,
        originalSliceText: "",
        originalHtml: session.originalHtml,
        streamingPos: Math.min(1, tr.doc.content.size),
      } satisfies InlineDiffPluginState);
    } else {
      const draftBlocks = plainTextToDiffBlocks(editor, session.suggestedText, false);
      tr = tr.replaceWith(0, tr.doc.content.size, draftBlocks);
      const endPos = Math.max(1, tr.doc.content.size - 1);
      tr = tr.setSelection(TextSelection.near(tr.doc.resolve(endPos), -1));
      tr = tr.setMeta(INLINE_DIFF_PLUGIN_KEY, {
        active: true,
        kind: "draft",
        phase: "review",
        delPos: 0,
        originalSliceText: "",
        originalHtml: session.originalHtml,
        streamingPos: endPos,
      } satisfies InlineDiffPluginState);
    }
  }

  editor.view.dispatch(tr);
}

/**
 * Accepts the active inline diff: strips all `diffIns` marks and diff decorations while
 * preserving the new text (including any manual edits made during review) and all rich
 * formatting in the document. Records the accepted change as a single clean undo step.
 */
export function acceptInlineDiffInEditor(
  editor: Editor,
  session: InlineDiffSession,
): void {
  const { schema } = editor.state;
  const diffInsType = schema.marks.diffIns;

  // 1. Strip diffIns marks from the live doc (preserving all user edits & rich formatting)
  let stripTr = editor.state.tr.setMeta("addToHistory", false);
  if (diffInsType) {
    stripTr = stripTr
      .removeMark(0, stripTr.doc.content.size, diffInsType)
      .removeStoredMark(diffInsType);
  }
  const acceptedFrag = stripTr.doc.content;
  const originalFrag = parseHtmlToFragment(editor, session.originalHtml || "<p></p>");

  // 2. Restore original without history, close history, then commit acceptedFrag as 1 undo step.
  const resetTr = editor.state.tr
    .replaceWith(0, editor.state.doc.content.size, originalFrag)
    .setMeta("addToHistory", false)
    .setMeta(INLINE_DIFF_PLUGIN_KEY, EMPTY_PLUGIN_STATE)
    .setMeta(INLINE_DIFF_BYPASS_META, true);
  editor.view.dispatch(resetTr);
  editor.view.dispatch(closeHistory(editor.state.tr));

  let commitTr = editor.state.tr
    .replaceWith(0, editor.state.doc.content.size, acceptedFrag)
    .setMeta(INLINE_DIFF_PLUGIN_KEY, EMPTY_PLUGIN_STATE)
    .setMeta(INLINE_DIFF_BYPASS_META, true);
  if (diffInsType) {
    commitTr = commitTr.removeStoredMark(diffInsType);
  }
  const endPos = Math.max(1, commitTr.doc.content.size - 1);
  commitTr = commitTr.setSelection(
    TextSelection.near(commitTr.doc.resolve(endPos), -1),
  );
  editor.view.dispatch(commitTr);
  editor.view.dispatch(closeHistory(editor.state.tr));
}

/**
 * Rejects the active inline diff: restores `session.originalHtml` cleanly (with exact
 * original text and formatting) and clears all diff marks/decorations.
 */
export function rejectInlineDiffInEditor(
  editor: Editor,
  session: InlineDiffSession,
): void {
  const originalFrag = parseHtmlToFragment(editor, session.originalHtml || "<p></p>");
  let tr = editor.state.tr
    .replaceWith(0, editor.state.doc.content.size, originalFrag)
    .setMeta("addToHistory", false)
    .setMeta(INLINE_DIFF_PLUGIN_KEY, EMPTY_PLUGIN_STATE)
    .setMeta(INLINE_DIFF_BYPASS_META, true);

  const diffInsType = editor.state.schema.marks.diffIns;
  if (diffInsType) {
    tr = tr.removeStoredMark(diffInsType);
  }

  if (
    (session.kind === "selection" || session.kind === "paragraph") &&
    session.fromPos !== undefined &&
    session.toPos !== undefined
  ) {
    const maxPos = tr.doc.content.size;
    const from = Math.max(1, Math.min(session.fromPos, maxPos));
    const to = Math.max(from, Math.min(session.toPos, maxPos));
    tr = tr.setSelection(TextSelection.create(tr.doc, from, to));
  } else {
    const endPos = Math.max(1, tr.doc.content.size - 1);
    tr = tr.setSelection(TextSelection.near(tr.doc.resolve(endPos), -1));
  }

  editor.view.dispatch(tr);
}
