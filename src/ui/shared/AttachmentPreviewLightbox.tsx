import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type {
  AttachmentDownloadPhase,
  AttachmentPreviewResult,
} from "../../contracts";
import { Icon } from "./Icon";
import { isWindows } from "./platform";
import { registerZoomActionOverride, type ZoomAction } from "./zoom";
import "../thread/attachments.css";

export const IMAGE_ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4] as const;

export type AttachmentChipKind = "pdf" | "img" | "txt" | "doc" | "zip" | "file";

export interface AttachmentChip {
  label: "PDF" | "IMG" | "TXT" | "DOC" | "ZIP" | "FILE";
  kind: AttachmentChipKind;
}

export type AttachmentLightboxDownloadState =
  | {
      status: "active";
      requestId: string;
      phase: AttachmentDownloadPhase;
      cancelling?: boolean;
    }
  | { status: "saved" }
  | { status: "cancelled" }
  | { status: "error"; message: string };

const PHASE_LABELS: Record<AttachmentDownloadPhase, string> = {
  preparing: "Preparing…",
  choose_location: "Choose save location…",
  downloading: "Downloading…",
  saving: "Saving…",
  saved: "Saved",
};

export function formatAttachmentSize(bytes?: number | null): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) {
    return "Unknown size";
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  const units = ["KB", "MB", "GB"] as const;
  let value = bytes / 1024;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  const formatted =
    value < 10 ? value.toFixed(1).replace(/\.0$/, "") : String(Math.round(value));
  return `${formatted} ${units[unitIdx]}`;
}

export function classifyAttachmentChip(
  filename: string,
  mimeType?: string | null,
): AttachmentChip {
  const mime = (mimeType ?? "").split(";")[0].trim().toLowerCase();
  const dotIdx = filename.lastIndexOf(".");
  const ext = dotIdx >= 0 ? filename.slice(dotIdx + 1).trim().toLowerCase() : "";

  if (mime === "application/pdf" || ext === "pdf") {
    return { label: "PDF", kind: "pdf" };
  }
  if (
    mime.startsWith("image/") ||
    [
      "png",
      "jpg",
      "jpeg",
      "gif",
      "webp",
      "svg",
      "heic",
      "heif",
      "bmp",
      "tif",
      "tiff",
      "ico",
    ].includes(ext)
  ) {
    return { label: "IMG", kind: "img" };
  }
  if (
    mime === "application/zip" ||
    mime === "application/gzip" ||
    mime === "application/x-tar" ||
    mime === "application/x-7z-compressed" ||
    mime === "application/x-rar-compressed" ||
    ["zip", "tar", "gz", "tgz", "7z", "rar", "bz2", "xz", "dmg"].includes(ext)
  ) {
    return { label: "ZIP", kind: "zip" };
  }
  if (
    mime.includes("wordprocessingml") ||
    mime.includes("spreadsheetml") ||
    mime.includes("presentationml") ||
    mime.includes("msword") ||
    mime.includes("ms-excel") ||
    mime.includes("ms-powerpoint") ||
    mime.includes("opendocument") ||
    [
      "doc",
      "docx",
      "pages",
      "rtf",
      "odt",
      "xls",
      "xlsx",
      "numbers",
      "ods",
      "ppt",
      "pptx",
      "key",
      "odp",
    ].includes(ext)
  ) {
    return { label: "DOC", kind: "doc" };
  }
  if (
    mime === "application/json" ||
    mime.startsWith("text/") ||
    [
      "txt",
      "md",
      "markdown",
      "csv",
      "json",
      "log",
      "yaml",
      "yml",
      "toml",
      "xml",
    ].includes(ext)
  ) {
    return { label: "TXT", kind: "txt" };
  }
  return { label: "FILE", kind: "file" };
}

function base64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export interface AttachmentPreviewLightboxProps {
  result: AttachmentPreviewResult;
  downloadState?: AttachmentLightboxDownloadState;
  quickLookPending?: boolean;
  quickLookFeedback?: boolean;
  onOpenNative?: () => void;
  onSave?: () => void;
  onClose: () => void;
}

export function AttachmentPreviewLightbox({
  result,
  downloadState,
  quickLookPending = false,
  quickLookFeedback = false,
  onOpenNative,
  onSave,
  onClose,
}: AttachmentPreviewLightboxProps) {
  const titleId = useId();
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [pdfBlobUrl, setPdfBlobUrl] = useState<string | null>(null);
  const [pdfDecodeError, setPdfDecodeError] = useState(false);
  /** Explicit image zoom scale relative to natural dimensions, or `null` for Fit. */
  const [imageScale, setImageScale] = useState<number | null>(null);
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null);

  const chip = classifyAttachmentChip(result.filename, result.mime_type);
  const isInlineImage = result.inline_kind === "image" && Boolean(result.data_base64);

  const syncNaturalSize = useCallback(() => {
    const img = imgRef.current;
    if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
      setNaturalSize({ width: img.naturalWidth, height: img.naturalHeight });
    }
  }, []);

  const computeFitScale = useCallback((): number => {
    const stage = stageRef.current;
    const img = imgRef.current;
    const natW = naturalSize?.width ?? img?.naturalWidth ?? 0;
    const natH = naturalSize?.height ?? img?.naturalHeight ?? 0;
    if (!stage || natW <= 0 || natH <= 0) return 1;
    const style = typeof getComputedStyle === "function" ? getComputedStyle(stage) : null;
    const padX = style
      ? (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0)
      : 0;
    const padY = style
      ? (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0)
      : 0;
    const availW = stage.clientWidth - padX;
    const availH = stage.clientHeight - padY;
    if (availW <= 0 || availH <= 0) return 1;
    return Math.min(1, availW / natW, availH / natH);
  }, [naturalSize]);

  const stepImageZoom = useCallback(
    (action: ZoomAction) => {
      if (action === "reset") {
        setImageScale(null);
        return;
      }
      setImageScale((prev) => {
        const current = prev ?? computeFitScale();
        if (action === "in") {
          const next = IMAGE_ZOOM_STEPS.find((step) => step > current + 0.01);
          return next ?? IMAGE_ZOOM_STEPS[IMAGE_ZOOM_STEPS.length - 1];
        }
        for (let i = IMAGE_ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
          if (IMAGE_ZOOM_STEPS[i] < current - 0.01) {
            return IMAGE_ZOOM_STEPS[i];
          }
        }
        return IMAGE_ZOOM_STEPS[0];
      });
    },
    [computeFitScale],
  );

  const toggleImageZoom = useCallback(() => {
    setImageScale((prev) => {
      if (prev !== null) return null;
      return computeFitScale() < 0.95 ? 1 : 2;
    });
  }, [computeFitScale]);

  useEffect(() => {
    setImageScale(null);
    setNaturalSize(null);
    if (imgRef.current?.complete) {
      syncNaturalSize();
    }
  }, [result.filename, result.data_base64, syncNaturalSize]);

  useEffect(() => {
    if (result.inline_kind !== "pdf" || !result.data_base64) {
      setPdfBlobUrl(null);
      setPdfDecodeError(false);
      return;
    }

    let createdUrl: string | null = null;
    try {
      const bytes = base64ToUint8Array(result.data_base64);
      const blob = new Blob([bytes], { type: "application/pdf" });
      if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
        createdUrl = URL.createObjectURL(blob);
        setPdfBlobUrl(createdUrl);
        setPdfDecodeError(false);
      } else {
        setPdfBlobUrl(null);
        setPdfDecodeError(true);
      }
    } catch {
      setPdfBlobUrl(null);
      setPdfDecodeError(true);
    }

    return () => {
      if (
        createdUrl &&
        typeof URL !== "undefined" &&
        typeof URL.revokeObjectURL === "function"
      ) {
        URL.revokeObjectURL(createdUrl);
      }
    };
  }, [result.inline_kind, result.data_base64]);

  useEffect(() => {
    if (!isInlineImage) return;
    return registerZoomActionOverride(stepImageZoom);
  }, [isInlineImage, stepImageZoom]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!isInlineImage || !stage) return;
    const handleWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      if (event.deltaY < 0) {
        stepImageZoom("in");
      } else if (event.deltaY > 0) {
        stepImageZoom("out");
      }
    };
    stage.addEventListener("wheel", handleWheel, { passive: false });
    return () => stage.removeEventListener("wheel", handleWheel);
  }, [isInlineImage, stepImageZoom]);

  useEffect(() => {
    const previousFocus = document.activeElement as HTMLElement | null;
    closeBtnRef.current?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (!isInlineImage || event.metaKey || event.ctrlKey || event.altKey) {
        return;
      }
      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        event.stopPropagation();
        stepImageZoom("in");
      } else if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        event.stopPropagation();
        stepImageZoom("out");
      } else if (event.key === "0") {
        event.preventDefault();
        event.stopPropagation();
        stepImageZoom("reset");
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      previousFocus?.focus?.();
    };
  }, [onClose, isInlineImage, stepImageZoom]);

  const isSaving = downloadState?.status === "active";
  const saveLabel = isSaving
    ? PHASE_LABELS[downloadState.phase]
    : downloadState?.status === "saved"
      ? "Saved"
      : "Save As…";

  const dialog = (
    <div
      className="attachment-lightbox-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        className="attachment-lightbox surface-glass"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <header className="attachment-lightbox-header">
          <div className="attachment-lightbox-meta">
            <span className="attachment-type-chip" data-kind={chip.kind}>
              {chip.label}
            </span>
            <h2
              id={titleId}
              className="attachment-lightbox-title"
              title={result.filename}
            >
              {result.filename}
            </h2>
            <span className="attachment-lightbox-size tabular">
              {formatAttachmentSize(result.size_bytes)}
            </span>
          </div>

          <div className="attachment-lightbox-actions">
            {quickLookFeedback && (
              <span className="attachment-badge quick-look" role="status">
                {isWindows() ? "Opened in default app" : "Opened in Quick Look"}
              </span>
            )}
            {isInlineImage && (
              <div className="attachment-lightbox-zoom-group" role="group" aria-label="Image zoom">
                <button
                  type="button"
                  className="btn-triage attachment-lightbox-zoom-btn"
                  aria-label="Zoom out"
                  title="Zoom out (−)"
                  disabled={imageScale !== null && imageScale <= IMAGE_ZOOM_STEPS[0]}
                  onClick={() => stepImageZoom("out")}
                >
                  <span aria-hidden="true">−</span>
                </button>
                <button
                  type="button"
                  className="btn-triage attachment-lightbox-zoom-label tabular"
                  onClick={toggleImageZoom}
                  title={imageScale !== null ? "Fit image to window (0)" : "Zoom in"}
                  aria-label={
                    imageScale !== null
                      ? `Zoom ${Math.round(imageScale * 100)}%, click to fit`
                      : "Fit to window, click to zoom"
                  }
                >
                  <span>
                    {imageScale !== null ? `${Math.round(imageScale * 100)}%` : "Fit"}
                  </span>
                </button>
                <button
                  type="button"
                  className="btn-triage attachment-lightbox-zoom-btn"
                  aria-label="Zoom in"
                  title="Zoom in (+)"
                  disabled={
                    imageScale !== null &&
                    imageScale >= IMAGE_ZOOM_STEPS[IMAGE_ZOOM_STEPS.length - 1]
                  }
                  onClick={() => stepImageZoom("in")}
                >
                  <span aria-hidden="true">+</span>
                </button>
              </div>
            )}
            {onOpenNative && (
              <button
                type="button"
                className="btn-triage"
                disabled={quickLookPending}
                onClick={onOpenNative}
              >
                <Icon name="popout" size={14} />
                <span>
                  {quickLookPending
                    ? "Opening…"
                    : isWindows()
                      ? "Open"
                      : "Quick Look"}
                </span>
              </button>
            )}
            {onSave && (
              <button
                type="button"
                className="btn-triage"
                disabled={isSaving}
                onClick={onSave}
              >
                <Icon name="download" size={14} />
                <span>{saveLabel}</span>
              </button>
            )}
            <button
              ref={closeBtnRef}
              type="button"
              className="attachment-lightbox-close"
              aria-label="Close preview"
              title="Close (Esc)"
              onClick={onClose}
            >
              <Icon name="close" size={14} />
            </button>
          </div>
        </header>

        <div
          className="attachment-lightbox-body"
          data-inline-kind={result.inline_kind ?? ""}
        >
          {isInlineImage && (
            <div ref={stageRef} className="attachment-lightbox-image-stage">
              <img
                ref={imgRef}
                className={`attachment-lightbox-image${imageScale !== null ? " is-zoomed" : ""}`}
                data-zoom-scale={imageScale === null ? "fit" : String(imageScale)}
                src={`data:${result.mime_type};base64,${result.data_base64}`}
                alt={result.filename}
                onLoad={syncNaturalSize}
                onClick={toggleImageZoom}
                style={
                  imageScale !== null && naturalSize
                    ? {
                        width: `${Math.round(naturalSize.width * imageScale)}px`,
                        height: `${Math.round(naturalSize.height * imageScale)}px`,
                      }
                    : imageScale !== null
                      ? { transform: `scale(${imageScale})` }
                      : undefined
                }
                title={imageScale !== null ? "Click to fit window" : "Click to zoom in"}
              />
            </div>
          )}

          {result.inline_kind === "pdf" &&
            (pdfBlobUrl ? (
              <iframe
                className="attachment-lightbox-pdf"
                title={result.filename}
                src={pdfBlobUrl}
              />
            ) : (
              <div className="attachment-lightbox-fallback">
                <p>
                  {pdfDecodeError
                    ? "Could not display this PDF inline."
                    : "Preparing PDF preview…"}
                </p>
                {onOpenNative && (
                  <button
                    type="button"
                    className="btn-triage"
                    onClick={onOpenNative}
                  >
                    {isWindows()
                      ? "Open in default app"
                      : "Open in Quick Look"}
                  </button>
                )}
              </div>
            ))}

          {result.inline_kind === "text" && (
            <pre className="attachment-lightbox-text">
              {result.text_content ?? ""}
            </pre>
          )}
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined"
    ? createPortal(dialog, document.body)
    : dialog;
}
