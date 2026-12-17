import { useCallback, useEffect, useId, useRef, useState } from "react";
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
import {
  AttachmentPreviewLightbox,
  classifyAttachmentChip,
  formatAttachmentSize,
  type AttachmentChip,
  type AttachmentChipKind,
  type AttachmentLightboxDownloadState,
} from "../shared/AttachmentPreviewLightbox";
import { Icon } from "../shared/Icon";
import { isWindows } from "../shared/platform";
import "./attachments.css";

export { classifyAttachmentChip, formatAttachmentSize };
export type { AttachmentChip, AttachmentChipKind };

type ListState =
  | { status: "unavailable"; reason: string }
  | { status: "loading" }
  | { status: "loaded"; items: AttachmentInfo[] }
  | { status: "demo"; reason: string }
  | { status: "error"; message: string };

type DownloadState = AttachmentLightboxDownloadState;

type PreviewItemState =
  | { status: "loading"; requestId: string; phase: AttachmentDownloadPhase }
  | { status: "quick_look_opened" }
  | { status: "error"; message: string };

const PHASE_LABELS: Record<AttachmentDownloadPhase, string> = {
  preparing: "Preparing…",
  choose_location: "Choose save location…",
  downloading: "Downloading…",
  saving: "Saving…",
  saved: "Saved",
};

const QUICK_LOOK_BADGE_MS = 3500;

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
                        {dl?.status === "active" && (
                          <span
                            className="attachment-phase"
                            data-phase={dl.phase}
                          >
                            {PHASE_LABELS[dl.phase]}
                          </span>
                        )}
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
                      <button
                        type="button"
                        className="btn-triage attachment-cancel-btn"
                        disabled={Boolean(dl.cancelling)}
                        aria-label={`Cancel downloading ${item.filename}`}
                        onClick={() => void cancelDownload(item)}
                      >
                        {dl.cancelling ? "Cancelling…" : "Cancel"}
                      </button>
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
          result={lightbox.result}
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
