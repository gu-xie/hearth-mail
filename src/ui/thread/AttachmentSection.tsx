import { useEffect, useId, useRef, useState } from "react";
import {
  HEARTH_EVENTS,
  hearthApi,
  listenHearthEvent,
  type Account,
  type AttachmentDownloadPhase,
  type AttachmentInfo,
  type Message,
} from "../../contracts";
import { Icon } from "../shared/Icon";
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
  const formatted = value < 10 ? value.toFixed(1).replace(/\.0$/, "") : String(Math.round(value));
  return `${formatted} ${units[unitIdx]}`;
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
  if (account.provider !== "gmail") {
    return "Attachments aren't available for this provider yet.";
  }
  return null;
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
  const [liveStatus, setLiveStatus] = useState("");
  const [handoffPending, setHandoffPending] = useState(false);
  const [handoffError, setHandoffError] = useState(false);

  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const requestToPartRef = useRef(new Map<string, { partId: string; filename: string }>());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setDownloads({});
    setHandoffPending(false);
    setHandoffError(false);
    setLiveStatus("");
    requestToPartRef.current.clear();
  }, [message.thread_id, message.id]);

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

  async function startDownload(item: AttachmentInfo) {
    const existing = downloads[item.part_id];
    if (existing?.status === "active") return;

    const requestId = nextRequestId();
    requestToPartRef.current.set(requestId, {
      partId: item.part_id,
      filename: item.filename,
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
      if (!mountedRef.current) return;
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
      if (!mountedRef.current) return;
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

  const hasActiveDownload = Object.values(downloads).some((d) => d.status === "active");
  const hasDownloadError = Object.values(downloads).some((d) => d.status === "error");
  const showHandoffFallback =
    canLoadAttachments &&
    (listState.status === "error" ||
      (listState.status === "loaded" && listState.items.length === 0) ||
      hasDownloadError);

  return (
    <section
      className="message-attachments"
      aria-labelledby={headingId}
      aria-busy={listState.status === "loading" || hasActiveDownload}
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
        <p className="attachment-status">Loading attachments…</p>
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
              className="btn-triage"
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
            return (
              <li key={item.part_id} className="attachment-item">
                <div className="attachment-row">
                  <div className="attachment-leading">
                    <span className="attachment-file-icon" aria-hidden="true">
                      <Icon name="paperclip" />
                    </span>
                    <div className="attachment-info">
                      <span className="attachment-name">{item.filename}</span>
                      <div className="attachment-meta-row">
                        <span className="attachment-size tabular">
                          {formatAttachmentSize(item.size)}
                        </span>
                        {item.mime_type && (
                          <span className="attachment-mime">{item.mime_type}</span>
                        )}
                      </div>
                    </div>
                  </div>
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
                          className="btn-triage"
                          disabled={Boolean(dl.cancelling)}
                          aria-label={`Cancel downloading ${item.filename}`}
                          onClick={() => void cancelDownload(item)}
                        >
                          {dl.cancelling ? "Cancelling…" : "Cancel"}
                        </button>
                      </>
                    ) : dl?.status === "error" ? (
                      <button
                        type="button"
                        className="btn-triage"
                        aria-label={`Retry downloading ${item.filename}`}
                        onClick={() => void startDownload(item)}
                      >
                        Retry
                      </button>
                    ) : dl?.status === "saved" ? (
                      <>
                        <span className="attachment-badge saved" data-phase="saved">
                          Saved
                        </span>
                        <button
                          type="button"
                          className="btn-triage"
                          aria-label={`Download ${item.filename} again`}
                          onClick={() => void startDownload(item)}
                        >
                          Download again
                        </button>
                      </>
                    ) : (
                      <>
                        {dl?.status === "cancelled" && (
                          <span className="attachment-badge cancelled">
                            Cancelled
                          </span>
                        )}
                        <button
                          type="button"
                          className="btn-triage"
                          aria-label={`Download ${item.filename}`}
                          onClick={() => void startDownload(item)}
                        >
                          Download
                        </button>
                      </>
                    )}
                  </div>
                </div>
                {dl?.status === "error" && (
                  <p className="attachment-error" role="alert">
                    {dl.message}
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
              className="btn-triage"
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
    </section>
  );
}
