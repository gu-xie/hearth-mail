import {
  createElement,
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  Node,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  type Editor,
  type NodeViewProps,
} from "@tiptap/react";
import { NodeSelection, Plugin, PluginKey } from "@tiptap/pm/state";
import { closeHistory } from "@tiptap/pm/history";
import { Icon } from "../shared/Icon";

export const INLINE_IMAGE_NODE_NAME = "hearthInlineImage";

export type InlineImageSizePreset =
  | "small"
  | "medium"
  | "large"
  | "original"
  | "custom";

export type InlineImageStatus = "loading" | "ready" | "error";

export interface InlineImageNodeAttrs {
  attachmentId: string;
  contentId: string;
  filename: string;
  alt: string;
  width: number | null;
  height: number | null;
  naturalWidth: number | null;
  naturalHeight: number | null;
  sizePreset: InlineImageSizePreset;
  /** Transient display state (never serialized into outgoing or draft HTML). */
  status?: InlineImageStatus;
  /** Transient 0..100 progress while ingesting image (never serialized). */
  progress?: number | null;
  /** Transient error message for failed inline image loads (never serialized). */
  errorMessage?: string | null;
  /** Transient flag noting whether image was downscaled from >2000px on insert. */
  wasDownscaled?: boolean;
}

export interface InlineImageOriginalResult {
  naturalWidth: number;
  naturalHeight: number;
  sizeBytes: number;
  encodedSizeBytes: number;
}

export interface HearthInlineImageOptions {
  resolveUrl?: (attachmentId: string) => Promise<string | null>;
  onToAttachment?: (attachmentId: string) => void;
  onRemoved?: (attachmentId: string) => void;
  onRetry?: (attachmentId: string) => void;
  onRequestOriginal?: (
    attachmentId: string,
  ) => Promise<InlineImageOriginalResult | null>;
  isDisabled?: () => boolean;
}

const VALID_PRESETS = new Set<InlineImageSizePreset>([
  "small",
  "medium",
  "large",
  "original",
  "custom",
]);

const DEFAULT_EDITOR_WIDTH = 560;
const MIN_RESIZE_WIDTH = 64;
const KEYBOARD_RESIZE_STEP = 20;

const INLINE_IMAGE_KEYBOARD_KEY = new PluginKey("hearthInlineImageKeyboard");

/**
 * Computes default alt text from a filename by stripping the final extension.
 * E.g. `"latency-chart.png"` -> `"latency-chart"`.
 */
export function defaultAltTextFromFilename(filename: string): string {
  const trimmed = (filename ?? "").trim();
  if (!trimmed) return "";
  const lastDot = trimmed.lastIndexOf(".");
  if (lastDot <= 0) return trimmed;
  return trimmed.slice(0, lastDot);
}

function parsePositiveInt(val: unknown): number | null {
  if (typeof val === "number") {
    if (!Number.isFinite(val) || val <= 0) return null;
    const rounded = Math.round(val);
    return rounded > 0 && rounded <= 20000 ? rounded : null;
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isFinite(parsed) && parsed > 0 && parsed <= 20000
      ? parsed
      : null;
  }
  return null;
}

function normalizePreset(val: unknown): InlineImageSizePreset {
  if (typeof val === "string") {
    const lower = val.trim().toLowerCase() as InlineImageSizePreset;
    if (VALID_PRESETS.has(lower)) return lower;
  }
  return "large";
}

/**
 * Clamps a requested display width to `[min(64, maxW), min(naturalWidth, editorWidth)]`.
 * Guarantees images are never upscaled past `naturalWidth` and never exceed `editorWidth`.
 */
export function clampInlineImageWidth(
  requestedWidth: number,
  naturalWidth: number | null,
  editorWidth: number,
): number {
  const safeEditor = Math.max(
    MIN_RESIZE_WIDTH,
    Math.floor(editorWidth > 0 ? editorWidth : DEFAULT_EDITOR_WIDTH),
  );
  const maxW =
    naturalWidth && naturalWidth > 0
      ? Math.min(naturalWidth, safeEditor)
      : safeEditor;
  const minW = Math.min(MIN_RESIZE_WIDTH, maxW);
  const target = Number.isFinite(requestedWidth) ? Math.round(requestedWidth) : maxW;
  return Math.max(minW, Math.min(target, maxW));
}

/**
 * Computes aspect-ratio-preserving height for a given display width.
 */
export function computeAspectHeight(
  width: number,
  naturalWidth: number | null,
  naturalHeight: number | null,
  fallbackHeight?: number | null,
): number | null {
  if (naturalWidth && naturalWidth > 0 && naturalHeight && naturalHeight > 0) {
    return Math.max(1, Math.round((width * naturalHeight) / naturalWidth));
  }
  if (fallbackHeight && fallbackHeight > 0) {
    return Math.max(1, Math.round(fallbackHeight));
  }
  return null;
}

function measureEditorContentWidth(editor: Editor | null | undefined): number {
  if (!editor || editor.isDestroyed) return DEFAULT_EDITOR_WIDTH;
  const dom = editor.view?.dom;
  if (!dom) return DEFAULT_EDITOR_WIDTH;
  const clientWidth = dom.clientWidth;
  if (!clientWidth || clientWidth <= 0) return DEFAULT_EDITOR_WIDTH;
  try {
    const style = window.getComputedStyle(dom);
    const padL = Number.parseFloat(style.paddingLeft) || 0;
    const padR = Number.parseFloat(style.paddingRight) || 0;
    const inner = Math.floor(clientWidth - padL - padR);
    return inner >= MIN_RESIZE_WIDTH ? inner : clientWidth;
  } catch {
    return clientWidth;
  }
}

type HandleCorner = "nw" | "ne" | "sw" | "se" | "e" | "w";
const RESIZE_HANDLES: ReadonlyArray<{ corner: HandleCorner; dir: 1 | -1 }> = [
  { corner: "nw", dir: -1 },
  { corner: "ne", dir: 1 },
  { corner: "sw", dir: -1 },
  { corner: "se", dir: 1 },
  { corner: "e", dir: 1 },
  { corner: "w", dir: -1 },
];

function InlineImageNodeView(props: NodeViewProps) {
  const { node, selected, editor, extension, getPos, updateAttributes, deleteNode } =
    props;
  const opts = extension.options as HearthInlineImageOptions;
  const attrs = node.attrs as InlineImageNodeAttrs;

  const attachmentId = attrs.attachmentId || "";
  const filename = attrs.filename || "";
  const effectiveAlt =
    attrs.alt !== undefined && attrs.alt !== null
      ? attrs.alt
      : defaultAltTextFromFilename(filename);
  const status: InlineImageStatus = attrs.status ?? "ready";
  const progress =
    typeof attrs.progress === "number" && Number.isFinite(attrs.progress)
      ? Math.max(0, Math.min(100, Math.round(attrs.progress)))
      : null;
  const errorMessage = attrs.errorMessage || "Couldn't load image";
  const sizePreset: InlineImageSizePreset = normalizePreset(attrs.sizePreset);
  const isDisabled = Boolean(opts.isDisabled?.() || !editor.isEditable);

  const [resolvedUrl, setResolvedUrl] = useState<string | null>(null);
  const [altEditing, setAltEditing] = useState(false);
  const [altDraft, setAltDraft] = useState(effectiveAlt);
  const [dragDims, setDragDims] = useState<{
    width: number;
    height: number | null;
  } | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState("");
  const [requestingOriginal, setRequestingOriginal] = useState(false);

  const wrapperRef = useRef<HTMLSpanElement | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const altInputRef = useRef<HTMLInputElement | null>(null);
  const altBtnRef = useRef<HTMLButtonElement | null>(null);
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    dir: 1 | -1;
    latestWidth: number;
    latestHeight: number | null;
  } | null>(null);

  // Sync alt draft when attrs change externally.
  useEffect(() => {
    if (!altEditing) {
      setAltDraft(effectiveAlt);
    }
  }, [effectiveAlt, altEditing]);

  // Close alt text inline input when deselected.
  useEffect(() => {
    if (!selected && altEditing) {
      setAltEditing(false);
    }
  }, [selected, altEditing]);

  // Resolve image URL on demand from encrypted SQLite via shell callback (zero data: bytes in TipTap).
  useEffect(() => {
    let cancelled = false;
    if (!attachmentId || status === "error" || !opts.resolveUrl) {
      if (status === "error") {
        setResolvedUrl(null);
      }
      return;
    }
    void Promise.resolve(opts.resolveUrl(attachmentId))
      .then((url) => {
        if (!cancelled) {
          setResolvedUrl(url ?? null);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setResolvedUrl(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [attachmentId, status, opts.resolveUrl, attrs.naturalWidth, attrs.naturalHeight]);

  // Focus alt input when opened.
  useEffect(() => {
    if (altEditing) {
      altInputRef.current?.focus();
      altInputRef.current?.select();
    }
  }, [altEditing]);

  // Listen for custom focus-toolbar / resize-step events triggered by keyboard plugin on NodeSelection.
  const editorWidth = measureEditorContentWidth(editor);
  const naturalWidth = parsePositiveInt(attrs.naturalWidth);
  const naturalHeight = parsePositiveInt(attrs.naturalHeight);
  const storedWidth = parsePositiveInt(attrs.width);
  const storedHeight = parsePositiveInt(attrs.height);

  const displayWidth =
    dragDims?.width ??
    storedWidth ??
    (naturalWidth ? clampInlineImageWidth(naturalWidth, naturalWidth, editorWidth) : null);
  const displayHeight =
    dragDims?.height ??
    storedHeight ??
    (displayWidth
      ? computeAspectHeight(displayWidth, naturalWidth, naturalHeight)
      : naturalHeight);

  const commitAttributesAsUndoStep = useCallback(
    (patch: Partial<InlineImageNodeAttrs>) => {
      if (!editor || editor.isDestroyed) return;
      const pos = typeof getPos === "function" ? getPos() : undefined;
      if (typeof pos === "number") {
        const liveNode = editor.state.doc.nodeAt(pos);
        if (liveNode && liveNode.type.name === INLINE_IMAGE_NODE_NAME) {
          const wasSelected =
            editor.state.selection instanceof NodeSelection &&
            editor.state.selection.from === pos;
          editor.view.dispatch(closeHistory(editor.state.tr));
          let tr = editor.state.tr.setNodeMarkup(pos, undefined, {
            ...liveNode.attrs,
            ...patch,
          });
          if (wasSelected) {
            tr = tr.setSelection(NodeSelection.create(tr.doc, pos));
          }
          editor.view.dispatch(tr);
          editor.view.dispatch(closeHistory(editor.state.tr));
          return;
        }
      }
      editor.view.dispatch(closeHistory(editor.state.tr));
      updateAttributes(patch);
      editor.view.dispatch(closeHistory(editor.state.tr));
    },
    [editor, getPos, updateAttributes],
  );

  const applyStepResize = useCallback(
    (deltaPx: number) => {
      if (isDisabled || status !== "ready") return;
      const edWidth = measureEditorContentWidth(editor);
      const currentW =
        displayWidth ??
        (naturalWidth
          ? clampInlineImageWidth(naturalWidth, naturalWidth, edWidth)
          : Math.min(400, edWidth));
      const nextW = clampInlineImageWidth(currentW + deltaPx, naturalWidth, edWidth);
      const nextH = computeAspectHeight(
        nextW,
        naturalWidth,
        naturalHeight,
        displayHeight,
      );
      if (nextW === storedWidth && nextH === storedHeight) return;
      commitAttributesAsUndoStep({
        width: nextW,
        height: nextH,
        sizePreset: "custom",
      });
      const announcement = nextH
        ? `Resized to ${nextW} by ${nextH} pixels`
        : `Resized to ${nextW} pixels wide`;
      setLiveAnnouncement(announcement);
    },
    [
      commitAttributesAsUndoStep,
      displayHeight,
      displayWidth,
      editor,
      isDisabled,
      naturalHeight,
      naturalWidth,
      status,
      storedHeight,
      storedWidth,
    ],
  );

  const applyPreset = useCallback(
    async (preset: "small" | "medium" | "large" | "original") => {
      if (isDisabled || status !== "ready") return;
      const edWidth = measureEditorContentWidth(editor);
      if (preset === "original") {
        let nextNatW = naturalWidth;
        let nextNatH = naturalHeight;
        let nextWasDownscaled = attrs.wasDownscaled;
        if (opts.onRequestOriginal && attachmentId) {
          setRequestingOriginal(true);
          try {
            const result = await opts.onRequestOriginal(attachmentId);
            if (result && result.naturalWidth > 0 && result.naturalHeight > 0) {
              nextNatW = result.naturalWidth;
              nextNatH = result.naturalHeight;
              nextWasDownscaled = false;
            }
          } finally {
            setRequestingOriginal(false);
          }
        }
        const targetW = clampInlineImageWidth(
          nextNatW ?? edWidth,
          nextNatW,
          edWidth,
        );
        const targetH = computeAspectHeight(
          targetW,
          nextNatW,
          nextNatH,
          displayHeight,
        );
        commitAttributesAsUndoStep({
          width: targetW,
          height: targetH,
          naturalWidth: nextNatW,
          naturalHeight: nextNatH,
          sizePreset: "original",
          wasDownscaled: nextWasDownscaled,
        });
        setLiveAnnouncement(
          targetH
            ? `Resized to original, ${targetW} by ${targetH} pixels`
            : `Resized to original, ${targetW} pixels wide`,
        );
        return;
      }

      const rawTarget =
        preset === "small" ? 240 : preset === "medium" ? 400 : edWidth;
      const targetW = clampInlineImageWidth(rawTarget, naturalWidth, edWidth);
      const targetH = computeAspectHeight(
        targetW,
        naturalWidth,
        naturalHeight,
        displayHeight,
      );
      commitAttributesAsUndoStep({
        width: targetW,
        height: targetH,
        sizePreset: preset,
      });
      setLiveAnnouncement(
        targetH
          ? `Resized to ${targetW} by ${targetH} pixels`
          : `Resized to ${targetW} pixels wide`,
      );
    },
    [
      attachmentId,
      attrs.wasDownscaled,
      commitAttributesAsUndoStep,
      displayHeight,
      editor,
      isDisabled,
      naturalHeight,
      naturalWidth,
      opts,
      status,
    ],
  );

  // Wire DOM custom events from the ProseMirror keyboard plugin so Enter/Alt+F10 and Shift+Arrow
  // target the exact selected NodeView cleanly.
  useEffect(() => {
    const el = wrapperRef.current;
    if (!el) return;
    const onFocusToolbar = () => {
      const firstBtn = toolbarRef.current?.querySelector<HTMLButtonElement>(
        "button:not(:disabled)",
      );
      firstBtn?.focus();
    };
    const onStepResize = (ev: Event) => {
      const detail = (ev as CustomEvent<{ delta: number }>).detail;
      if (detail && typeof detail.delta === "number") {
        applyStepResize(detail.delta);
      }
    };
    el.addEventListener("hearth:focus-image-toolbar", onFocusToolbar);
    el.addEventListener("hearth:resize-image-step", onStepResize);
    return () => {
      el.removeEventListener("hearth:focus-image-toolbar", onFocusToolbar);
      el.removeEventListener("hearth:resize-image-step", onStepResize);
    };
  }, [applyStepResize]);

  const handleSelectImage = useCallback(() => {
    if (isDisabled || !editor || editor.isDestroyed) return;
    const pos = typeof getPos === "function" ? getPos() : undefined;
    if (typeof pos !== "number") return;
    const tr = editor.state.tr
      .setSelection(NodeSelection.create(editor.state.doc, pos))
      .setMeta("addToHistory", false);
    editor.view.dispatch(tr);
    editor.view.dom.focus({ preventScroll: true });
  }, [editor, getPos, isDisabled]);

  const handleImageLoad = useCallback(
    (ev: React.SyntheticEvent<HTMLImageElement>) => {
      const img = ev.currentTarget;
      if (!img.naturalWidth || !img.naturalHeight) return;
      if (naturalWidth && naturalHeight && storedWidth && storedHeight) return;
      const edWidth = measureEditorContentWidth(editor);
      const nextNatW = naturalWidth ?? img.naturalWidth;
      const nextNatH = naturalHeight ?? img.naturalHeight;
      const nextW =
        storedWidth ?? clampInlineImageWidth(nextNatW, nextNatW, edWidth);
      const nextH =
        storedHeight ?? computeAspectHeight(nextW, nextNatW, nextNatH);
      const pos = typeof getPos === "function" ? getPos() : undefined;
      if (typeof pos !== "number" || !editor || editor.isDestroyed) return;
      const liveNode = editor.state.doc.nodeAt(pos);
      if (!liveNode || liveNode.type.name !== INLINE_IMAGE_NODE_NAME) return;
      const tr = editor.state.tr
        .setNodeMarkup(pos, undefined, {
          ...liveNode.attrs,
          naturalWidth: nextNatW,
          naturalHeight: nextNatH,
          width: nextW,
          height: nextH,
        })
        .setMeta("addToHistory", false);
      editor.view.dispatch(tr);
    },
    [editor, getPos, naturalHeight, naturalWidth, storedHeight, storedWidth],
  );

  const handleResizePointerDown = useCallback(
    (dir: 1 | -1) => (ev: ReactPointerEvent<HTMLSpanElement>) => {
      if (isDisabled || status !== "ready") return;
      ev.preventDefault();
      ev.stopPropagation();
      const target = ev.currentTarget;
      target.setPointerCapture?.(ev.pointerId);
      const edWidth = measureEditorContentWidth(editor);
      const baseWidth =
        displayWidth ??
        (naturalWidth
          ? clampInlineImageWidth(naturalWidth, naturalWidth, edWidth)
          : Math.min(400, edWidth));
      dragStateRef.current = {
        pointerId: ev.pointerId,
        startX: ev.clientX,
        startWidth: baseWidth,
        dir,
        latestWidth: baseWidth,
        latestHeight: computeAspectHeight(
          baseWidth,
          naturalWidth,
          naturalHeight,
          displayHeight,
        ),
      };
    },
    [displayHeight, displayWidth, editor, isDisabled, naturalHeight, naturalWidth, status],
  );

  const handleResizePointerMove = useCallback(
    (ev: ReactPointerEvent<HTMLSpanElement>) => {
      const drag = dragStateRef.current;
      if (!drag || drag.pointerId !== ev.pointerId) return;
      ev.preventDefault();
      ev.stopPropagation();
      const edWidth = measureEditorContentWidth(editor);
      const delta = (ev.clientX - drag.startX) * drag.dir;
      const nextW = clampInlineImageWidth(
        drag.startWidth + delta,
        naturalWidth,
        edWidth,
      );
      const nextH = computeAspectHeight(
        nextW,
        naturalWidth,
        naturalHeight,
        displayHeight,
      );
      drag.latestWidth = nextW;
      drag.latestHeight = nextH;
      setDragDims({ width: nextW, height: nextH });
    },
    [displayHeight, editor, naturalHeight, naturalWidth],
  );

  const finishResizeDrag = useCallback(
    (ev: ReactPointerEvent<HTMLSpanElement>) => {
      const drag = dragStateRef.current;
      if (!drag || drag.pointerId !== ev.pointerId) return;
      ev.preventDefault();
      ev.stopPropagation();
      ev.currentTarget.releasePointerCapture?.(ev.pointerId);
      dragStateRef.current = null;
      setDragDims(null);
      if (drag.latestWidth !== storedWidth || drag.latestHeight !== storedHeight) {
        commitAttributesAsUndoStep({
          width: drag.latestWidth,
          height: drag.latestHeight,
          sizePreset: "custom",
        });
        setLiveAnnouncement(
          drag.latestHeight
            ? `Resized to ${drag.latestWidth} by ${drag.latestHeight} pixels`
            : `Resized to ${drag.latestWidth} pixels wide`,
        );
      }
    },
    [commitAttributesAsUndoStep, storedHeight, storedWidth],
  );

  const handleSaveAlt = useCallback(() => {
    const cleaned = altDraft.trim();
    if (cleaned !== effectiveAlt) {
      commitAttributesAsUndoStep({ alt: cleaned });
    }
    setAltEditing(false);
    setTimeout(() => {
      altBtnRef.current?.focus();
    }, 0);
  }, [altDraft, commitAttributesAsUndoStep, effectiveAlt]);

  const handleCancelAlt = useCallback(() => {
    setAltDraft(effectiveAlt);
    setAltEditing(false);
    setTimeout(() => {
      altBtnRef.current?.focus();
    }, 0);
  }, [effectiveAlt]);

  const handleToAttachment = useCallback(() => {
    if (isDisabled) return;
    const id = attachmentId;
    deleteNode();
    if (id) {
      opts.onToAttachment?.(id);
    }
    editor.view?.dom?.focus({ preventScroll: true });
  }, [attachmentId, deleteNode, editor, isDisabled, opts]);

  const handleRemove = useCallback(() => {
    if (isDisabled) return;
    const id = attachmentId;
    deleteNode();
    if (id) {
      opts.onRemoved?.(id);
    }
    editor.view?.dom?.focus({ preventScroll: true });
  }, [attachmentId, deleteNode, editor, isDisabled, opts]);

  const handleRetry = useCallback(() => {
    if (isDisabled || !attachmentId) return;
    opts.onRetry?.(attachmentId);
  }, [attachmentId, isDisabled, opts]);

  const handleToolbarKeyDown = useCallback(
    (ev: ReactKeyboardEvent<HTMLDivElement>) => {
      if (altEditing) {
        // Alt text input handles its own Enter/Esc/arrows
        ev.stopPropagation();
        return;
      }
      const toolbar = toolbarRef.current;
      if (!toolbar) return;

      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        handleSelectImage();
        return;
      }

      if (
        (ev.shiftKey && ev.key === "ArrowRight") ||
        ev.key === "+" ||
        ev.key === "="
      ) {
        ev.preventDefault();
        ev.stopPropagation();
        applyStepResize(KEYBOARD_RESIZE_STEP);
        return;
      }

      if (
        (ev.shiftKey && ev.key === "ArrowLeft") ||
        ev.key === "-" ||
        ev.key === "_"
      ) {
        ev.preventDefault();
        ev.stopPropagation();
        applyStepResize(-KEYBOARD_RESIZE_STEP);
        return;
      }

      if (ev.key === "ArrowRight" || ev.key === "ArrowLeft") {
        const buttons = Array.from(
          toolbar.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"),
        );
        if (buttons.length === 0) return;
        const activeIdx = buttons.indexOf(
          document.activeElement as HTMLButtonElement,
        );
        const delta = ev.key === "ArrowRight" ? 1 : -1;
        const nextIdx =
          activeIdx < 0
            ? 0
            : (activeIdx + delta + buttons.length) % buttons.length;
        ev.preventDefault();
        ev.stopPropagation();
        buttons[nextIdx]?.focus();
      }
    },
    [altEditing, applyStepResize, handleSelectImage],
  );

  // Error state (AC 93)
  if (status === "error") {
    return createElement(
      NodeViewWrapper,
      {
        as: "span",
        ref: wrapperRef,
        className: `inl-img-wrapper is-error${selected ? " is-selected" : ""}`,
        contentEditable: false,
        "data-inline-image-id": attachmentId,
        "data-inline-image-status": "error",
      },
      createElement(
        "span",
        {
          className: `inl-img-frame is-error${selected ? " is-selected" : ""}`,
          role: "alert",
          "data-testid": "inline-image-error",
          onClick: handleSelectImage,
        },
        createElement(
          "span",
          { className: "inl-img-error-icon", "aria-hidden": "true" },
          createElement(Icon, { name: "warning", size: 14 }),
        ),
        createElement("span", { className: "inl-img-error-text" }, errorMessage),
        createElement(
          "span",
          { className: "inl-img-error-actions" },
          opts.onRetry
            ? createElement(
                "button",
                {
                  type: "button",
                  className: "inl-img-error-retry",
                  "data-testid": "inline-image-retry-btn",
                  disabled: isDisabled,
                  onClick: (e: React.MouseEvent) => {
                    e.stopPropagation();
                    handleRetry();
                  },
                },
                "Retry",
              )
            : null,
          createElement(
            "button",
            {
              type: "button",
              className: "inl-img-error-remove",
              "data-testid": "inline-image-error-remove-btn",
              "aria-label": "Remove image",
              title: "Remove image",
              disabled: isDisabled,
              onClick: (e: React.MouseEvent) => {
                e.stopPropagation();
                handleRemove();
              },
            },
            createElement(Icon, { name: "close", size: 12 }),
          ),
        ),
      ),
    );
  }

  const showSelectedChrome = selected && status === "ready" && !isDisabled;
  const imgStyle: React.CSSProperties = {
    ...(displayWidth ? { width: `${displayWidth}px` } : {}),
    ...(displayHeight ? { height: `${displayHeight}px` } : {}),
  };

  const frameChildren: React.ReactNode[] = [];

  if (resolvedUrl) {
    frameChildren.push(
      createElement("img", {
        key: "pic",
        src: resolvedUrl,
        alt: effectiveAlt,
        width: displayWidth ?? undefined,
        height: displayHeight ?? undefined,
        style: imgStyle,
        className: "inl-img-pic",
        draggable: false,
        onLoad: handleImageLoad,
        onClick: handleSelectImage,
      }),
    );
  } else {
    frameChildren.push(
      createElement("span", {
        key: "placeholder",
        className: "inl-img-placeholder",
        role: "img",
        "aria-label": effectiveAlt || filename || "Inline image",
        style: displayWidth
          ? {
              width: `${displayWidth}px`,
              ...(displayHeight ? { height: `${displayHeight}px` } : {}),
            }
          : undefined,
        onClick: handleSelectImage,
      }),
    );
  }

  // Loading progress pill (AC 87)
  if (status === "loading") {
    const labelText =
      progress !== null ? `Adding image… ${progress}%` : "Adding image…";
    frameChildren.push(
      createElement(
        "span",
        {
          key: "prog",
          className: "inl-img-prog",
          role: "status",
          "aria-live": "polite",
          "data-testid": "inline-image-loading",
        },
        createElement(
          "span",
          { className: "inl-img-prog-bar", "aria-hidden": "true" },
          createElement("span", {
            className: `inl-img-prog-bar-fill${
              progress === null ? " is-indeterminate" : ""
            }`,
            style: progress !== null ? { width: `${progress}%` } : undefined,
          }),
        ),
        createElement("span", { className: "inl-img-prog-label" }, labelText),
        createElement(
          "button",
          {
            type: "button",
            className: "inl-img-prog-cancel",
            "data-testid": "inline-image-cancel-btn",
            "aria-label": "Cancel adding image",
            title: "Cancel adding image",
            onClick: (e: React.MouseEvent) => {
              e.stopPropagation();
              handleRemove();
            },
          },
          createElement(Icon, { name: "close", size: 12 }),
        ),
      ),
    );
  }

  // 6 resize handles when selected (AC 90)
  if (showSelectedChrome) {
    for (const { corner, dir } of RESIZE_HANDLES) {
      frameChildren.push(
        createElement("span", {
          key: `h-${corner}`,
          className: `inl-img-handle is-${corner}`,
          "data-resize-handle": corner,
          "aria-hidden": "true",
          onPointerDown: handleResizePointerDown(dir),
          onPointerMove: handleResizePointerMove,
          onPointerUp: finishResizeDrag,
          onPointerCancel: finishResizeDrag,
        }),
      );
    }
  }

  const presetButton = (
    preset: "small" | "medium" | "large" | "original",
    label: string,
  ) =>
    createElement(
      "button",
      {
        key: preset,
        type: "button",
        className: `inl-img-tool-btn${sizePreset === preset ? " is-active" : ""}`,
        "data-img-preset": preset,
        "aria-pressed": sizePreset === preset,
        disabled: preset === "original" && requestingOriginal,
        onClick: (e: React.MouseEvent) => {
          e.stopPropagation();
          void applyPreset(preset);
        },
      },
      label,
    );

  const dimsLabel =
    displayWidth && displayHeight
      ? `${displayWidth} × ${displayHeight}`
      : displayWidth
        ? `${displayWidth} px`
        : "";

  const toolbarEl = showSelectedChrome
    ? createElement(
        "div",
        {
          ref: toolbarRef,
          className: "inl-img-tools",
          role: "toolbar",
          "aria-label": "Image",
          "data-testid": "inline-image-toolbar",
          onKeyDown: handleToolbarKeyDown,
        },
        presetButton("small", "Small"),
        presetButton("medium", "Medium"),
        presetButton("large", "Large"),
        presetButton("original", "Original"),
        createElement("span", {
          className: "inl-img-tools-sep",
          "aria-hidden": "true",
        }),
        altEditing
          ? createElement(
              "span",
              { className: "inl-img-alt-editor" },
              createElement("input", {
                ref: altInputRef,
                type: "text",
                className: "inl-img-alt-input",
                "aria-label": "Alt text",
                "data-testid": "inline-image-alt-input",
                placeholder: defaultAltTextFromFilename(filename) || "Describe image",
                value: altDraft,
                onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
                  setAltDraft(e.target.value),
                onKeyDown: (e: ReactKeyboardEvent<HTMLInputElement>) => {
                  e.stopPropagation();
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleSaveAlt();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    handleCancelAlt();
                  }
                },
              }),
              createElement(
                "button",
                {
                  type: "button",
                  className: "inl-img-tool-btn inl-img-alt-save",
                  "data-testid": "inline-image-alt-save-btn",
                  "aria-label": "Save alt text",
                  title: "Save alt text",
                  onClick: (e: React.MouseEvent) => {
                    e.stopPropagation();
                    handleSaveAlt();
                  },
                },
                createElement(Icon, { name: "check", size: 12 }),
              ),
            )
          : createElement(
              "button",
              {
                ref: altBtnRef,
                type: "button",
                className: "inl-img-tool-btn",
                "data-testid": "inline-image-alt-btn",
                "aria-expanded": false,
                title: effectiveAlt ? `Alt text: ${effectiveAlt}` : "Edit alt text",
                onClick: (e: React.MouseEvent) => {
                  e.stopPropagation();
                  setAltDraft(effectiveAlt);
                  setAltEditing(true);
                },
              },
              "Alt text",
            ),
        createElement("span", {
          className: "inl-img-tools-sep",
          "aria-hidden": "true",
        }),
        createElement(
          "button",
          {
            type: "button",
            className: "inl-img-tool-btn",
            "data-testid": "inline-image-to-attachment-btn",
            title: "Move to attachments",
            onClick: (e: React.MouseEvent) => {
              e.stopPropagation();
              handleToAttachment();
            },
          },
          "To attachment",
        ),
        createElement(
          "button",
          {
            type: "button",
            className: "inl-img-tool-btn inl-img-tool-remove",
            "data-testid": "inline-image-remove-btn",
            "aria-label": "Remove image",
            title: "Remove image",
            onClick: (e: React.MouseEvent) => {
              e.stopPropagation();
              handleRemove();
            },
          },
          createElement(Icon, { name: "close", size: 12 }),
        ),
        dimsLabel
          ? createElement(
              "span",
              {
                className: "inl-img-dim",
                "data-testid": "inline-image-dims",
                "aria-label": `${displayWidth ?? ""} by ${displayHeight ?? ""} pixels`,
              },
              dimsLabel,
            )
          : null,
      )
    : null;

  return createElement(
    NodeViewWrapper,
    {
      as: "span",
      ref: wrapperRef,
      className: `inl-img-wrapper${selected ? " is-selected" : ""}${
        status === "loading" ? " is-loading" : ""
      }`,
      contentEditable: false,
      "data-inline-image-id": attachmentId,
      "data-inline-image-status": status,
    },
    createElement(
      "span",
      {
        className: `inl-img-frame${selected ? " is-selected" : ""}${
          status === "loading" ? " is-loading" : ""
        }`,
        "data-testid": "inline-image-frame",
      },
      ...frameChildren,
    ),
    toolbarEl,
    createElement(
      "span",
      {
        className: "inl-img-sr-live",
        role: "status",
        "aria-live": "polite",
        "aria-atomic": "true",
      },
      liveAnnouncement,
    ),
  );
}

/**
 * Custom TipTap inline atom node for Hearth Mail inline images.
 *
 * - Persists ONLY metadata (`data-hearth-attachment-id`, `data-hearth-cid`, `alt`,
 *   `width`, `height`, natural dimensions, size preset) — ZERO `data:` or remote `src` URLs.
 * - Renders a clean, non-overlapping toolbar docked below `.inl-img-frame`.
 * - Full pointer drag resize + keyboard accessibility (arrow selection, Enter/Alt+F10
 *   toolbar focus, roving arrows, Shift+Arrow 20px resize, Delete/Backspace removal).
 */
export const HearthInlineImage = Node.create<HearthInlineImageOptions>({
  name: INLINE_IMAGE_NODE_NAME,
  inline: true,
  group: "inline",
  atom: true,
  selectable: true,
  draggable: true,

  addOptions() {
    return {
      resolveUrl: undefined,
      onToAttachment: undefined,
      onRemoved: undefined,
      onRetry: undefined,
      onRequestOriginal: undefined,
      isDisabled: undefined,
    };
  },

  addAttributes() {
    return {
      attachmentId: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-hearth-attachment-id") ?? "",
      },
      contentId: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-hearth-cid") ?? "",
      },
      filename: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-hearth-filename") ?? "",
      },
      alt: {
        default: "",
        parseHTML: (el) => {
          const explicit = el.getAttribute("alt");
          if (explicit !== null) return explicit;
          return defaultAltTextFromFilename(
            el.getAttribute("data-hearth-filename") ?? "",
          );
        },
      },
      width: {
        default: null,
        parseHTML: (el) => parsePositiveInt(el.getAttribute("width")),
      },
      height: {
        default: null,
        parseHTML: (el) => parsePositiveInt(el.getAttribute("height")),
      },
      naturalWidth: {
        default: null,
        parseHTML: (el) =>
          parsePositiveInt(el.getAttribute("data-hearth-natural-width")),
      },
      naturalHeight: {
        default: null,
        parseHTML: (el) =>
          parsePositiveInt(el.getAttribute("data-hearth-natural-height")),
      },
      sizePreset: {
        default: "large" as InlineImageSizePreset,
        parseHTML: (el) =>
          normalizePreset(el.getAttribute("data-hearth-size-preset")),
      },
      // Transient attributes — never emitted by renderHTML
      status: {
        default: "ready" as InlineImageStatus,
        parseHTML: () => "ready" as InlineImageStatus,
      },
      progress: {
        default: null,
        parseHTML: () => null,
      },
      errorMessage: {
        default: null,
        parseHTML: () => null,
      },
      wasDownscaled: {
        default: false,
        parseHTML: () => false,
      },
    };
  },

  parseHTML() {
    return [
      { tag: "img[data-hearth-attachment-id]" },
      { tag: "img[data-hearth-cid]" },
    ];
  },

  renderHTML({ node }) {
    const attrs = node.attrs as InlineImageNodeAttrs;
    const htmlAttrs: Record<string, string> = {};
    if (attrs.attachmentId) {
      htmlAttrs["data-hearth-attachment-id"] = attrs.attachmentId;
    }
    if (attrs.contentId) {
      htmlAttrs["data-hearth-cid"] = attrs.contentId;
    }
    if (attrs.filename) {
      htmlAttrs["data-hearth-filename"] = attrs.filename;
    }
    htmlAttrs["alt"] = attrs.alt ?? "";
    const w = parsePositiveInt(attrs.width);
    const h = parsePositiveInt(attrs.height);
    if (w !== null) htmlAttrs["width"] = String(w);
    if (h !== null) htmlAttrs["height"] = String(h);
    const natW = parsePositiveInt(attrs.naturalWidth);
    const natH = parsePositiveInt(attrs.naturalHeight);
    if (natW !== null) htmlAttrs["data-hearth-natural-width"] = String(natW);
    if (natH !== null) htmlAttrs["data-hearth-natural-height"] = String(natH);
    htmlAttrs["data-hearth-size-preset"] = normalizePreset(attrs.sizePreset);
    // CRITICAL (AC 47): NEVER emit `src` in TipTap/draft HTML!
    return ["img", htmlAttrs];
  },

  addNodeView() {
    return ReactNodeViewRenderer(InlineImageNodeView, {
      stopEvent({ event }) {
        const target = event.target as HTMLElement | null;
        if (!target || typeof target.closest !== "function") return false;
        if (
          target.closest(
            ".inl-img-tools, .inl-img-handle, .inl-img-prog, .inl-img-error-actions",
          )
        ) {
          return true;
        }
        return false;
      },
    });
  },

  addProseMirrorPlugins() {
    const options = this.options;
    return [
      new Plugin({
        key: INLINE_IMAGE_KEYBOARD_KEY,
        props: {
          handleKeyDown(view, event) {
            const { selection } = view.state;
            if (
              !(selection instanceof NodeSelection) ||
              selection.node.type.name !== INLINE_IMAGE_NODE_NAME
            ) {
              return false;
            }
            if (options.isDisabled?.() || !view.editable) {
              return false;
            }

            const hasMod = event.metaKey || event.ctrlKey;
            const nodeDom = view.nodeDOM(selection.from) as HTMLElement | null;
            const wrapper =
              nodeDom?.matches?.(".inl-img-wrapper")
                ? nodeDom
                : nodeDom?.querySelector?.<HTMLElement>(".inl-img-wrapper") ??
                  null;

            // Enter or Alt+F10 focuses the docked image toolbar (AC 96)
            if (
              (!hasMod && !event.altKey && !event.shiftKey && event.key === "Enter") ||
              (!hasMod && event.altKey && event.key === "F10")
            ) {
              if (wrapper) {
                event.preventDefault();
                event.stopPropagation();
                wrapper.dispatchEvent(new CustomEvent("hearth:focus-image-toolbar"));
                return true;
              }
            }

            // Shift+ArrowLeft / Shift+ArrowRight resizes by ±20px with SR announcement (AC 96)
            if (
              !hasMod &&
              !event.altKey &&
              event.shiftKey &&
              (event.key === "ArrowLeft" || event.key === "ArrowRight")
            ) {
              if (wrapper) {
                event.preventDefault();
                event.stopPropagation();
                const delta =
                  event.key === "ArrowRight"
                    ? KEYBOARD_RESIZE_STEP
                    : -KEYBOARD_RESIZE_STEP;
                wrapper.dispatchEvent(
                  new CustomEvent("hearth:resize-image-step", {
                    detail: { delta },
                  }),
                );
                return true;
              }
            }

            // Delete / Backspace removes selected image and notifies onRemoved (AC 96)
            if (
              !hasMod &&
              !event.altKey &&
              (event.key === "Backspace" || event.key === "Delete")
            ) {
              const attId = (selection.node.attrs as InlineImageNodeAttrs)
                .attachmentId;
              event.preventDefault();
              event.stopPropagation();
              const tr = closeHistory(view.state.tr).deleteSelection();
              view.dispatch(tr);
              view.dispatch(closeHistory(view.state.tr));
              if (attId) {
                options.onRemoved?.(attId);
              }
              return true;
            }

            return false;
          },
        },
      }),
    ];
  },
});
