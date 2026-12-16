import { useEffect, useMemo, useState } from "react";
import type { Account, EmailAddress, OutboxItem } from "../../contracts";
import { Icon } from "../shared/Icon";
import { buildAccountColorMap, getAccountColor } from "./VirtualizedThreadList";

export interface OutboxSectionProps {
  items: readonly OutboxItem[];
  accounts?: readonly Account[];
  busyIds?: ReadonlySet<string>;
  /** Optional clock override for deterministic tests. */
  nowMs?: number;
  onUndo?: (item: OutboxItem) => void;
  onEdit?: (item: OutboxItem) => void;
  onSendNow?: (item: OutboxItem) => void;
  onRetry?: (item: OutboxItem) => void;
}

export function formatOutboxRecipients(
  item: Pick<OutboxItem, "to" | "cc" | "bcc">,
): string {
  const list: EmailAddress[] =
    item.to.length > 0
      ? item.to
      : item.cc.length > 0
        ? item.cc
        : item.bcc;
  if (list.length === 0) {
    return "To (No recipients)";
  }
  const labels = list
    .map((addr) => addr.name?.trim() || addr.email?.trim() || "")
    .filter(Boolean);
  if (labels.length === 0) {
    return "To (No recipients)";
  }
  if (labels.length <= 2) {
    return `To ${labels.join(", ")}`;
  }
  return `To ${labels.slice(0, 2).join(", ")} +${labels.length - 2}`;
}

export function formatSendCountdown(sendAtIso: string, nowMs: number): string {
  const parsed = Date.parse(sendAtIso);
  const remainingSecs = Number.isFinite(parsed)
    ? Math.max(0, Math.ceil((parsed - nowMs) / 1000))
    : 0;
  const minutes = Math.floor(remainingSecs / 60);
  const seconds = remainingSecs % 60;
  return `Sends in ${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function formatQueuedStatusText(
  item: Pick<OutboxItem, "send_at" | "status_detail">,
  nowMs: number,
): string {
  const detail = item.status_detail?.trim().toLowerCase() ?? "";
  if (detail) {
    if (detail === "waiting_connection" || detail.includes("connection") || detail.includes("offline")) {
      return "Waiting for connection";
    }
    return "Waiting to send";
  }
  return formatSendCountdown(item.send_at, nowMs);
}

export function OutboxSection({
  items,
  accounts = [],
  busyIds,
  nowMs: overrideNowMs,
  onUndo,
  onEdit,
  onSendNow,
  onRetry,
}: OutboxSectionProps) {
  const visibleItems = useMemo(
    () => items.filter((item) => !item.scheduled && item.status !== "missed"),
    [items],
  );

  const hasActiveCountdown = useMemo(
    () =>
      overrideNowMs === undefined &&
      visibleItems.some(
        (item) => item.status === "queued" && !item.status_detail?.trim(),
      ),
    [visibleItems, overrideNowMs],
  );

  const [tickNowMs, setTickNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    if (!hasActiveCountdown) return;
    setTickNowMs(Date.now());
    const timer = window.setInterval(() => {
      setTickNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [hasActiveCountdown]);

  const accountColorMap = useMemo(
    () => buildAccountColorMap(accounts),
    [accounts],
  );
  const accountById = useMemo(() => {
    const map = new Map<string, Account>();
    for (const account of accounts) {
      map.set(account.id, account);
    }
    return map;
  }, [accounts]);

  if (visibleItems.length === 0) {
    return null;
  }

  const effectiveNowMs = overrideNowMs ?? tickNowMs;

  return (
    <section
      className="outbox-section"
      aria-label="Outbox"
      data-testid="outbox-section"
    >
      <div className="outbox-header">
        <span className="outbox-header-left">
          <Icon name="send" size={14} />
          <span className="outbox-header-title">Outbox</span>
        </span>
        <span
          className="badge badge-neutral tabular"
          data-testid="outbox-section-count"
        >
          {visibleItems.length}
        </span>
      </div>

      <div className="outbox-list" role="list">
        {visibleItems.map((item) => {
          const isBusy = Boolean(busyIds?.has(item.id));
          const recipientLabel = formatOutboxRecipients(item);
          const subjectLabel = item.subject?.trim() || "(No subject)";
          const account = accountById.get(item.account_id);
          const accountColor =
            accountColorMap.get(item.account_id) ?? getAccountColor(account);

          let statusText = "";
          let statusTone: "queued" | "waiting" | "sending" | "failed" | "unknown" =
            "queued";
          if (item.status === "queued") {
            statusText = formatQueuedStatusText(item, effectiveNowMs);
            statusTone = item.status_detail?.trim() ? "waiting" : "queued";
          } else if (item.status === "sending") {
            statusText = "Sending…";
            statusTone = "sending";
          } else if (item.status === "failed") {
            statusText = item.last_error?.trim() || "Failed to send";
            statusTone = "failed";
          } else {
            statusText = "Checking Sent…";
            statusTone = "unknown";
          }

          return (
            <div
              key={item.id}
              className={`outbox-row outbox-row-${item.status}`}
              role="listitem"
              data-testid={`outbox-row-${item.id}`}
              data-outbox-status={item.status}
              title={account?.email}
            >
              <span
                className="row-account-bar"
                aria-hidden="true"
                style={{ background: accountColor }}
              />

              <div className="outbox-row-top">
                <span className="outbox-row-recipients">{recipientLabel}</span>
                <span
                  className={`outbox-row-status outbox-status-${statusTone} tabular`}
                  data-testid={`outbox-status-${item.id}`}
                >
                  {statusText}
                </span>
              </div>

              <div className="outbox-row-subject">{subjectLabel}</div>

              {item.status === "queued" && (
                <div className="outbox-row-actions">
                  <button
                    type="button"
                    className="outbox-btn"
                    data-testid={`outbox-undo-${item.id}`}
                    disabled={isBusy}
                    onClick={() => onUndo?.(item)}
                  >
                    Undo
                  </button>
                  <button
                    type="button"
                    className="outbox-btn"
                    data-testid={`outbox-edit-${item.id}`}
                    disabled={isBusy}
                    onClick={() => onEdit?.(item)}
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    className="outbox-btn outbox-btn-primary"
                    data-testid={`outbox-send-now-${item.id}`}
                    disabled={isBusy}
                    onClick={() => onSendNow?.(item)}
                  >
                    Send now
                  </button>
                </div>
              )}

              {item.status === "failed" && (
                <div className="outbox-row-actions">
                  <button
                    type="button"
                    className="outbox-btn outbox-btn-primary"
                    data-testid={`outbox-retry-${item.id}`}
                    disabled={isBusy}
                    onClick={() => onRetry?.(item)}
                  >
                    Retry
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
