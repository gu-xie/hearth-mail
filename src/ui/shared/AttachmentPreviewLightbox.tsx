import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type {
  AttachmentDownloadPhase,
  AttachmentPreviewResult,
} from "../../contracts";
import { Icon } from "./Icon";
import { isWindows } from "./platform";
import "../thread/attachments.css";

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
  const [pdfBlobUrl, setPdfBlobUrl] = useState<string | null>(null);
  const [pdfDecodeError, setPdfDecodeError] = useState(false);
  const [imageZoomActual, setImageZoomActual] = useState(false);

  const chip = classifyAttachmentChip(result.filename, result.mime_type);

  useEffect(() => {
    setImageZoomActual(false);
  }, [result.filename, result.data_base64]);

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
    const previousFocus = document.activeElement as HTMLElement | null;
    closeBtnRef.current?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      previousFocus?.focus?.();
    };
  }, [onClose]);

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
            {result.inline_kind === "image" && result.data_base64 && (
              <button
                type="button"
                className="btn-triage"
                onClick={() => setImageZoomActual((prev) => !prev)}
                title={imageZoomActual ? "Fit image to window" : "View image at actual size"}
              >
                <span>{imageZoomActual ? "Fit" : "100%"}</span>
              </button>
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
          {result.inline_kind === "image" && result.data_base64 && (
            <div className="attachment-lightbox-image-stage">
              <img
                className={`attachment-lightbox-image${imageZoomActual ? " actual-size" : ""}`}
                src={`data:${result.mime_type};base64,${result.data_base64}`}
                alt={result.filename}
                onClick={() => setImageZoomActual((prev) => !prev)}
                title={
                  imageZoomActual
                    ? "Click to fit window"
                    : "Click for actual size"
                }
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
