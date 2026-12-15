import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  HEARTH_EVENTS,
  hearthApi,
  listenHearthEvent,
  type Account,
  type AttachmentDownloadPhase,
  type AttachmentInfo,
  type AttachmentPreviewResult,
  type Message,
} from "../../contracts";
import { Icon } from "../shared/Icon";
import { isWindows } from "../shared/platform";
import "./attachments.css";

type ListState =
  | { status: "unavailable"; reason: string }
  | { status: "loading" }
  | { status: "loaded"; items: AttachmentInfo[] }
  | { status: "demo"; reason: string }
  | { status: "error"; message: string };

type DownloadState =
  | {
      status: "active";
      requestId: string;
      phase: AttachmentDownloadPhase;
      cancelling?: boolean;
    }
  | { status: "saved" }
  | { status: "cancelled" }
  | { status: "error"; message: string };

type PreviewItemState =
  | { status: "loading"; requestId: string; phase: AttachmentDownloadPhase }
  | { status: "quick_look_opened" }
  | { status: "error"; message: string };

export type AttachmentChipKind = "pdf" | "img" | "txt" | "doc" | "zip" | "file";

export interface AttachmentChip {
  label: "PDF" | "IMG" | "TXT" | "DOC" | "ZIP" | "FILE";
  kind: AttachmentChipKind;
}

const PHASE_LABELS: Record<AttachmentDownloadPhase, string> = {
  preparing: "Preparing…",
  choose_location: "Choose save location…",
  downloading: "Downloading…",
  saving: "Saving…",
  saved: "Saved",
};

const QUICK_LOOK_BADGE_MS = 3500;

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
  const formatted = value < 10 ? value.toFixed(1).replace(/\.0$/, "") : String(Math.round(value));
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
    ["png", "jpg", "jpeg", "gif", "webp", "svg", "heic", "heif", "bmp", "tif", "tiff", "ico"].includes(
      ext,
    )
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
    ["doc", "docx", "pages", "rtf", "odt", "xls", "xlsx", "numbers", "ods", "ppt", "pptx", "key", "odp"].includes(
      ext,
    )
  ) {
    return { label: "DOC", kind: "doc" };
  }
  if (
    mime === "application/json" ||
    mime.startsWith("text/") ||
    ["txt", "md", "markdown", "csv", "json", "log", "yaml", "yml", "toml", "xml"].includes(ext)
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

function getErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  if (typeof err === "string" && err.trim()) return err.trim();
  return "Request failed.";
}

function isDemoUnavailableError(message: string, account?: Account | null): boolean {
  if (/demo mode/i.test(message)) return true;
  const hasTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
  return (
    !hasTauri &&
    Boolean(account?.id.startsWith("acc-demo-")) &&
    /invoke|__TAURI_INTERNALS__|undefined/i.test(message)
  );
}

function unavailableReason(
  isPreview: boolean,
  account: Account | null | undefined,
  message: Message,
): string | null {
  if (isPreview) {
    return "Attachments aren't available in conversation preview.";
  }
  if (!account || account.id !== message.account_id) {
    return "Attachments are unavailable for this message account.";
  }
  if (account.provider !== "gmail" && account.provider !== "imap") {
    return "Attachments aren't available for this provider yet.";
  }
  return null;
}

function EyeIcon() {
  return <Icon name="eye" size={14} />;
}

function DownloadIcon() {
  return <Icon name="download" size={14} />;
}

interface ActiveLightbox {
  item: AttachmentInfo;
  result: AttachmentPreviewResult;
}

function AttachmentPreviewLightbox({
  lightbox,
  downloadState,
  quickLookPending,
  quickLookFeedback,
  onOpenNative,
  onSave,
  onClose,
}: {
  lightbox: ActiveLightbox;
  downloadState?: DownloadState;
  quickLookPending: boolean;
  quickLookFeedback: boolean;
  onOpenNative: () => void;
  onSave: () => void;
  onClose: () => void;
}) {
  const titleId = useId();
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const [pdfBlobUrl, setPdfBlobUrl] = useState<string | null>(null);
  const [pdfDecodeError, setPdfDecodeError] = useState(false);
  const [imageZoomActual, setImageZoomActual] = useState(false);

  const { result } = lightbox;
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
      if (createdUrl && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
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
            <h2 id={titleId} className="attachment-lightbox-title" title={result.filename}>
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
            <button
              type="button"
              className="btn-triage"
              disabled={isSaving}
              onClick={onSave}
            >
              <DownloadIcon />
              <span>{saveLabel}</span>
            </button>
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

        <div className="attachment-lightbox-body" data-inline-kind={result.inline_kind ?? ""}>
          {result.inline_kind === "image" && result.data_base64 && (
            <div className="attachment-lightbox-image-stage">
              <img
                className={`attachment-lightbox-image${imageZoomActual ? " actual-size" : ""}`}
                src={`data:${result.mime_type};base64,${result.data_base64}`}
                alt={result.filename}
                onClick={() => setImageZoomActual((prev) => !prev)}
                title={imageZoomActual ? "Click to fit window" : "Click for actual size"}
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
                <button type="button" className="btn-triage" onClick={onOpenNative}>
                  {isWindows() ? "Open in default app" : "Open in Quick Look"}
                </button>
              </div>
            ))}

          {result.inline_kind === "text" && (
            <pre className="attachment-lightbox-text">{result.text_content ?? ""}</pre>
          )}
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(dialog, document.body) : dialog;
}

export function AttachmentSection({
  message,
  account,
  isPreview,
}: {
  message: Message;
  account?: Account | null;
  isPreview: boolean;
}) {
  const headingId = useId();
  const blockReason = unavailableReason(isPreview, account, message);
  const canLoadAttachments = blockReason === null;

  const [listAttempt, setListAttempt] = useState(0);
  const [listState, setListState] = useState<ListState>(() =>
    blockReason ? { status: "unavailable", reason: blockReason } : { status: "loading" },
  );
  const [downloads, setDownloads] = useState<Record<string, DownloadState>>({});
  const [previews, setPreviews] = useState<Record<string, PreviewItemState>>({});
  const [lightbox, setLightbox] = useState<ActiveLightbox | null>(null);
  const [lightboxQuickLookPending, setLightboxQuickLookPending] = useState(false);
  const [lightboxQuickLookOpened, setLightboxQuickLookOpened] = useState(false);
  const [liveStatus, setLiveStatus] = useState("");
  const [handoffPending, setHandoffPending] = useState(false);
  const [handoffError, setHandoffError] = useState(false);

  const mountedRef = useRef(true);
  const messageKey = `${message.thread_id}\0${message.id}`;
  const messageKeyRef = useRef(messageKey);
  messageKeyRef.current = messageKey;
  const requestSeqRef = useRef(0);
  const requestToPartRef = useRef(
    new Map<string, { partId: string; filename: string; kind: "download" | "preview" }>(),
  );
  const quickLookTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  const clearQuickLookTimers = useCallback(() => {
    for (const timer of quickLookTimersRef.current.values()) {
      clearTimeout(timer);
    }
    quickLookTimersRef.current.clear();
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearQuickLookTimers();
    };
  }, [clearQuickLookTimers]);

  useEffect(() => {
    setDownloads({});
    setPreviews({});
    setLightbox(null);
    setLightboxQuickLookPending(false);
    setLightboxQuickLookOpened(false);
    setHandoffPending(false);
    setHandoffError(false);
    setLiveStatus("");
    requestToPartRef.current.clear();
    clearQuickLookTimers();
  }, [message.thread_id, message.id, clearQuickLookTimers]);

  useEffect(() => {
    if (blockReason) {
      setListState({ status: "unavailable", reason: blockReason });
      return;
    }
    let active = true;
    setListState({ status: "loading" });
    setLiveStatus("Loading attachments…");

    void hearthApi
      .listMessageAttachments(message.thread_id, message.id)
      .then((items) => {
        if (!active) return;
        setListState({ status: "loaded", items });
        setLiveStatus(
          items.length === 0
            ? "No downloadable attachments found."
            : `${items.length} attachment${items.length === 1 ? "" : "s"} available.`,
        );
      })
      .catch((err) => {
        if (!active) return;
        const msg = getErrorMessage(err);
        if (isDemoUnavailableError(msg, account)) {
          setListState({
            status: "demo",
            reason: "Attachments are unavailable in demo mode.",
          });
          setLiveStatus("Attachments are unavailable in demo mode.");
          return;
        }
        setListState({ status: "error", message: msg });
        setLiveStatus(`Couldn't load attachments: ${msg}`);
      });

    return () => {
      active = false;
    };
  }, [blockReason, account, message.thread_id, message.id, listAttempt]);

  useEffect(() => {
    if (!canLoadAttachments) return;
    let active = true;
    let unlisten: (() => void) | null = null;

    void listenHearthEvent(HEARTH_EVENTS.ATTACHMENT_PROGRESS, (payload) => {
      if (!active) return;
      const mapped = requestToPartRef.current.get(payload.request_id);
      if (!mapped) return;
      if (mapped.kind === "download") {
        setDownloads((prev) => {
          const current = prev[mapped.partId];
          if (current?.status !== "active" || current.requestId !== payload.request_id) {
            return prev;
          }
          return {
            ...prev,
            [mapped.partId]: { ...current, phase: payload.phase },
          };
        });
      } else {
        setPreviews((prev) => {
          const current = prev[mapped.partId];
          if (current?.status !== "loading" || current.requestId !== payload.request_id) {
            return prev;
          }
          return {
            ...prev,
            [mapped.partId]: { ...current, phase: payload.phase },
          };
        });
      }
      setLiveStatus(`${mapped.filename}: ${PHASE_LABELS[payload.phase]}`);
    })
      .then((fn) => {
        if (active) unlisten = fn;
        else fn();
      })
      .catch(() => {});

    return () => {
      active = false;
      unlisten?.();
    };
  }, [canLoadAttachments]);

  function nextRequestId(): string {
    requestSeqRef.current += 1;
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
    return `att-${message.id}-${requestSeqRef.current}`;
  }

  function scheduleQuickLookReset(key: string, onReset: () => void) {
    const existing = quickLookTimersRef.current.get(key);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      quickLookTimersRef.current.delete(key);
      if (mountedRef.current) onReset();
    }, QUICK_LOOK_BADGE_MS);
    quickLookTimersRef.current.set(key, timer);
  }

  async function openPreview(item: AttachmentInfo, openNative = false) {
    const currentPreview = previews[item.part_id];
    if (!openNative && currentPreview?.status === "loading") return;
    if (openNative && lightboxQuickLookPending) return;

    const activeMessageKey = messageKeyRef.current;
    const requestId = nextRequestId();
    requestToPartRef.current.set(requestId, {
      partId: item.part_id,
      filename: item.filename,
      kind: "preview",
    });

    if (openNative && lightbox?.item.part_id === item.part_id) {
      setLightboxQuickLookPending(true);
      setLightboxQuickLookOpened(false);
    } else {
      setPreviews((prev) => ({
        ...prev,
        [item.part_id]: { status: "loading", requestId, phase: "preparing" },
      }));
    }
    setLiveStatus(`Opening preview for ${item.filename}…`);

    try {
      const result = await hearthApi.previewMessageAttachment(
        message.thread_id,
        message.id,
        item.part_id,
        requestId,
        openNative,
      );
      if (!mountedRef.current || messageKeyRef.current !== activeMessageKey) return;

      if (result.mode === "inline") {
        setPreviews((prev) => {
          const next = { ...prev };
          delete next[item.part_id];
          return next;
        });
        setLightbox({ item, result });
        setLightboxQuickLookOpened(false);
        setLiveStatus(`Previewing ${result.filename}.`);
      } else {
        if (openNative && lightbox?.item.part_id === item.part_id) {
          setLightboxQuickLookOpened(true);
          scheduleQuickLookReset(`lightbox:${item.part_id}`, () => {
            setLightboxQuickLookOpened(false);
          });
        } else {
          setPreviews((prev) => ({
            ...prev,
            [item.part_id]: { status: "quick_look_opened" },
          }));
          scheduleQuickLookReset(`card:${item.part_id}`, () => {
            setPreviews((prev) => {
              if (prev[item.part_id]?.status !== "quick_look_opened") return prev;
              const next = { ...prev };
              delete next[item.part_id];
              return next;
            });
          });
        }
        setLiveStatus(
          isWindows()
            ? `Opened ${result.filename} in default app.`
            : `Opened ${result.filename} in Quick Look.`,
        );
      }
    } catch (err) {
      if (!mountedRef.current || messageKeyRef.current !== activeMessageKey) return;
      const msg = getErrorMessage(err);
      if (isDemoUnavailableError(msg, account)) {
        setListState({
          status: "demo",
          reason: "Attachments are unavailable in demo mode.",
        });
        setLiveStatus("Attachments are unavailable in demo mode.");
        return;
      }
      setPreviews((prev) => ({
        ...prev,
        [item.part_id]: { status: "error", message: msg },
      }));
      setLiveStatus(`Couldn't preview ${item.filename}: ${msg}`);
    } finally {
      requestToPartRef.current.delete(requestId);
      if (mountedRef.current && messageKeyRef.current === activeMessageKey && openNative) {
        setLightboxQuickLookPending(false);
      }
    }
  }

  async function startDownload(item: AttachmentInfo) {
    const existing = downloads[item.part_id];
    if (existing?.status === "active") return;

    const activeMessageKey = messageKeyRef.current;
    const requestId = nextRequestId();
    requestToPartRef.current.set(requestId, {
      partId: item.part_id,
      filename: item.filename,
      kind: "download",
    });
    setDownloads((prev) => ({
      ...prev,
      [item.part_id]: { status: "active", requestId, phase: "preparing" },
    }));
    setLiveStatus(`${item.filename}: ${PHASE_LABELS.preparing}`);

    try {
      const outcome = await hearthApi.saveMessageAttachment(
        message.thread_id,
        message.id,
        item.part_id,
        requestId,
      );
      if (!mountedRef.current || messageKeyRef.current !== activeMessageKey) return;
      if (outcome === "cancelled") {
        setDownloads((prev) => ({
          ...prev,
          [item.part_id]: { status: "cancelled" },
        }));
        setLiveStatus(`Cancelled downloading ${item.filename}.`);
      } else {
        setDownloads((prev) => ({
          ...prev,
          [item.part_id]: { status: "saved" },
        }));
        setLiveStatus(`Saved ${item.filename}.`);
      }
    } catch (err) {
      if (!mountedRef.current || messageKeyRef.current !== activeMessageKey) return;
      const msg = getErrorMessage(err);
      if (isDemoUnavailableError(msg, account)) {
        setListState({
          status: "demo",
          reason: "Attachments are unavailable in demo mode.",
        });
        setLiveStatus("Attachments are unavailable in demo mode.");
        return;
      }
      setDownloads((prev) => ({
        ...prev,
        [item.part_id]: { status: "error", message: msg },
      }));
      setLiveStatus(`Failed to download ${item.filename}: ${msg}`);
    } finally {
      requestToPartRef.current.delete(requestId);
    }
  }

  async function cancelDownload(item: AttachmentInfo) {
    const current = downloads[item.part_id];
    if (current?.status !== "active" || current.cancelling) return;
    setDownloads((prev) => ({
      ...prev,
      [item.part_id]: { ...current, cancelling: true },
    }));
    setLiveStatus(`Cancelling download for ${item.filename}…`);
    try {
      await hearthApi.cancelAttachmentDownload(current.requestId);
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = getErrorMessage(err);
      setDownloads((prev) => ({
        ...prev,
        [item.part_id]: { status: "error", message: msg },
      }));
      setLiveStatus(`Could not cancel ${item.filename}: ${msg}`);
    }
  }

  async function openProvider() {
    if (handoffPending) return;
    setHandoffPending(true);
    setHandoffError(false);
    try {
      await hearthApi.openAttachmentInProvider(message.thread_id, message.id);
    } catch {
      if (!mountedRef.current) return;
      setHandoffError(true);
    } finally {
      if (mountedRef.current) {
        setHandoffPending(false);
      }
    }
  }

  const closeLightbox = useCallback(() => {
    setLightbox(null);
    setLightboxQuickLookPending(false);
    setLightboxQuickLookOpened(false);
  }, []);

  const hasActiveDownload = Object.values(downloads).some((d) => d.status === "active");
  const hasActivePreview = Object.values(previews).some((p) => p.status === "loading");
  const hasDownloadError = Object.values(downloads).some((d) => d.status === "error");
  const hasPreviewError = Object.values(previews).some((p) => p.status === "error");
  const showHandoffFallback =
    canLoadAttachments &&
    (listState.status === "error" ||
      (listState.status === "loaded" && listState.items.length === 0) ||
      hasDownloadError ||
      hasPreviewError);

  return (
    <section
      className="message-attachments"
      aria-labelledby={headingId}
      aria-busy={listState.status === "loading" || hasActiveDownload || hasActivePreview}
    >
      <div className="attachments-header">
        <span className="attachments-title">
          <Icon name="paperclip" />
          <strong id={headingId}>Attachments</strong>
        </span>
        {listState.status === "loaded" && listState.items.length > 0 && (
          <span className="attachment-count tabular">
            {listState.items.length} file{listState.items.length === 1 ? "" : "s"}
          </span>
        )}
      </div>

      <p className="attachment-live-region" role="status" aria-live="polite">
        {liveStatus}
      </p>

      {listState.status === "unavailable" && (
        <p className="attachment-status">{listState.reason}</p>
      )}

      {listState.status === "demo" && (
        <p className="attachment-status">{listState.reason}</p>
      )}

      {listState.status === "loading" && (
        <div className="attachment-loading-wrap" aria-busy="true">
          <p className="attachment-status">Loading attachments…</p>
          <div className="attachment-list" aria-hidden="true">
            <div className="attachment-item attachment-skeleton">
              <span className="attachment-skeleton-chip hearth-skeleton-bar" />
              <div className="attachment-skeleton-lines">
                <span className="attachment-skeleton-line hearth-skeleton-bar" />
                <span className="attachment-skeleton-line short hearth-skeleton-bar" />
              </div>
            </div>
            <div className="attachment-item attachment-skeleton">
              <span className="attachment-skeleton-chip hearth-skeleton-bar" />
              <div className="attachment-skeleton-lines">
                <span className="attachment-skeleton-line hearth-skeleton-bar" />
                <span className="attachment-skeleton-line short hearth-skeleton-bar" />
              </div>
            </div>
          </div>
        </div>
      )}

      {listState.status === "error" && (
        <div className="attachment-fallback">
          <p className="attachment-error" role="alert">
            Couldn't load attachments: {listState.message}
          </p>
          <div className="attachment-actions">
            <button
              type="button"
              className="btn-triage"
              onClick={() => setListAttempt((n) => n + 1)}
            >
              Retry
            </button>
            <button
              type="button"
              className="attachment-fallback-link"
              disabled={handoffPending}
              onClick={() => void openProvider()}
            >
              {handoffPending
                ? "Opening Gmail…"
                : handoffError
                  ? "Try opening Gmail again"
                  : "Open in Gmail"}
            </button>
          </div>
          {handoffError && (
            <p className="attachment-error" role="alert">
              Couldn't open Gmail. Please try again.
            </p>
          )}
        </div>
      )}

      {listState.status === "loaded" && listState.items.length === 0 && (
        <div className="attachment-fallback">
          <p className="attachment-status">
            No downloadable files were found on this message.
          </p>
        </div>
      )}

      {listState.status === "loaded" && listState.items.length > 0 && (
        <ul className="attachment-list">
          {listState.items.map((item) => {
            const dl = downloads[item.part_id];
            const pv = previews[item.part_id];
            const chip = classifyAttachmentChip(item.filename, item.mime_type);
            const itemError =
              dl?.status === "error"
                ? dl.message
                : pv?.status === "error"
                  ? pv.message
                  : null;
            const isPreviewLoading = pv?.status === "loading";

            return (
              <li
                key={item.part_id}
                className={`attachment-item${isPreviewLoading ? " is-previewing" : ""}`}
              >
                <div className="attachment-card">
                  <button
                    type="button"
                    className="attachment-card-main"
                    disabled={isPreviewLoading}
                    aria-label={`Open preview for ${item.filename}`}
                    title={item.mime_type ? `${item.filename} (${item.mime_type})` : item.filename}
                    onClick={() => void openPreview(item, false)}
                  >
                    <span className="attachment-type-chip" data-kind={chip.kind}>
                      {chip.label}
                    </span>
                    <span className="attachment-info">
                      <span className="attachment-name">{item.filename}</span>
                      <span className="attachment-meta-row">
                        <span className="attachment-size tabular">
                          {formatAttachmentSize(item.size)}
                        </span>
                        {isPreviewLoading && (
                          <span
                            className="attachment-phase"
                            data-phase={pv.phase}
                          >
                            {pv.phase === "downloading" ? "Downloading…" : "Opening…"}
                          </span>
                        )}
                        {pv?.status === "quick_look_opened" && (
                          <span className="attachment-badge quick-look">
                            {isWindows() ? "Opened in default app" : "Opened in Quick Look"}
                          </span>
                        )}
                        {dl?.status === "saved" && (
                          <span className="attachment-badge saved" data-phase="saved">
                            Saved
                          </span>
                        )}
                        {dl?.status === "cancelled" && (
                          <span className="attachment-badge cancelled">
                            Cancelled
                          </span>
                        )}
                      </span>
                    </span>
                  </button>

                  <div className="attachment-item-actions">
                    {dl?.status === "active" ? (
                      <>
                        <span
                          className="attachment-phase"
                          data-phase={dl.phase}
                        >
                          {PHASE_LABELS[dl.phase]}
                        </span>
                        <button
                          type="button"
                          className="btn-triage attachment-cancel-btn"
                          disabled={Boolean(dl.cancelling)}
                          aria-label={`Cancel downloading ${item.filename}`}
                          onClick={() => void cancelDownload(item)}
                        >
                          {dl.cancelling ? "Cancelling…" : "Cancel"}
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="attachment-icon-btn primary"
                          disabled={isPreviewLoading}
                          aria-label={`Preview ${item.filename}`}
                          title="Preview"
                          onClick={() => void openPreview(item, false)}
                        >
                          <EyeIcon />
                        </button>
                        {dl?.status === "error" ? (
                          <button
                            type="button"
                            className="btn-triage attachment-retry-btn"
                            aria-label={`Retry downloading ${item.filename}`}
                            onClick={() => void startDownload(item)}
                          >
                            Retry
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="attachment-icon-btn"
                            aria-label={
                              dl?.status === "saved"
                                ? `Download ${item.filename} again`
                                : `Download ${item.filename}`
                            }
                            title={dl?.status === "saved" ? "Save As… again" : "Save As…"}
                            onClick={() => void startDownload(item)}
                          >
                            <DownloadIcon />
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>

                {itemError && (
                  <p className="attachment-error" role="alert">
                    {itemError}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {showHandoffFallback && listState.status !== "error" && (
        <div className="attachment-fallback attachment-handoff-footer">
          <div className="attachment-actions">
            <button
              type="button"
              className="attachment-fallback-link"
              disabled={handoffPending}
              onClick={() => void openProvider()}
            >
              {handoffPending
                ? "Opening Gmail…"
                : handoffError
                  ? "Try opening Gmail again"
                  : "Open in Gmail"}
            </button>
          </div>
          {handoffError && (
            <p className="attachment-error" role="alert">
              Couldn't open Gmail. Please try again.
            </p>
          )}
        </div>
      )}

      {lightbox && (
        <AttachmentPreviewLightbox
          lightbox={lightbox}
          downloadState={downloads[lightbox.item.part_id]}
          quickLookPending={lightboxQuickLookPending}
          quickLookFeedback={lightboxQuickLookOpened}
          onOpenNative={() => void openPreview(lightbox.item, true)}
          onSave={() => void startDownload(lightbox.item)}
          onClose={closeLightbox}
        />
      )}
    </section>
  );
}
