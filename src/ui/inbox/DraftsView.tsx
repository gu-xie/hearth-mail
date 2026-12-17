import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import type {
  Account,
  DraftSyncState,
  EmailAddress,
  OutboxItem,
  PrivacyBadge,
} from "../../contracts";
import type {
  DraftConflictChoice,
  DraftOrigin,
  LocalDraftListEntry,
} from "../compose/localDraftStore";
import { PrivacyBadgePill } from "../compose/PrivacyBadgePill";
import { SendLaterMenu } from "../compose/SendLaterMenu";
import {
  formatScheduledBannerTime,
  formatScheduledChipTime,
  formatScheduledClockTime,
  formatScheduledShortDate,
  useDeviceTimeZone,
} from "../compose/sendLaterTime";
import { formatAttachmentSize } from "../shared/AttachmentPreviewLightbox";
import { deviceNoun, enterKeyLabel, savedOnDeviceLabel } from "../shared/platform";
import { Icon, type IconName } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import { startWindowDragOnMouseDown, toggleWindowMaximizeOnDoubleClick } from "../shared/windowDrag";
import { isEditableEventTarget, isModalOrPopoverTarget } from "./useInboxShortcuts";
import "./drafts.css";

export type DraftOriginFilter = "all" | DraftOrigin | "scheduled";

export interface DraftsViewProps {
  drafts: LocalDraftListEntry[];
  scheduledSends?: OutboxItem[];
  busyScheduledIds?: ReadonlySet<string>;
  helperActive?: boolean;
  /** Optional deep-link target from clicking a background-send notification (AC 104). */
  focusScheduledId?: string | null;
  focusScheduledSeq?: number;
  accounts: Account[];
  privacyBadge?: PrivacyBadge | null;
  aiOffline?: boolean;
  onOpenAiSettings?: () => void;
  onCompose: () => void;
  onResumeDraft: (entry: LocalDraftListEntry) => void;
  onDeleteDraft: (entry: LocalDraftListEntry) => void;
  onResolveConflict: (entry: LocalDraftListEntry, choice: DraftConflictChoice) => void;
  onRescheduleScheduled?: (item: OutboxItem, newSendAtIso: string) => Promise<void> | void;
  onCancelScheduled?: (
    item: OutboxItem,
    options?: { openEditor?: boolean },
  ) => Promise<void> | void;
  onSendScheduledNow?: (item: OutboxItem) => Promise<void> | void;
  onReconnectAccount?: (account: Account) => void;
  onUndoDelete?: () => void;
  canUndoDelete?: boolean;
  /** Phase 4 Gmail draft sync state (used for notices, footer status, and auth errors). */
  draftSyncState?: DraftSyncState | null;
  /** Per-account draft sync auth error messages (quiet notice in Drafts). */
  draftSyncAuthErrors?: Record<string, string>;
  /** Navigate to Settings → Accounts & Connections from a draft sync notice. */
  onOpenDraftSyncSettings?: () => void;
  /** Dismiss a newly-connected Gmail account's one-time draft sync notice (AC 111). */
  onDismissAccountDraftSyncNotice?: (accountId: string) => void;
  /** Optional leading toolbar control (e.g. sidebar toggle in SplitInboxView). */
  leadingToolbar?: ReactNode;
  /** Optional trailing toolbar controls (e.g. Command Palette button). */
  trailingToolbar?: ReactNode;
  /** Whether Drafts list keyboard shortcuts (J/K/Enter/#/Z) are active. Defaults to true. */
  shortcutsEnabled?: boolean;
}

type SelectedItemRef =
  | { kind: "scheduled"; id: string }
  | { kind: "draft"; id: string };

const EMPTY_SCHEDULED_SENDS: OutboxItem[] = [];

export function formatDraftEditedTime(updatedAt: number, nowMs: number = Date.now()): string {
  if (!updatedAt || !Number.isFinite(updatedAt) || updatedAt <= 0) {
    return "Just now";
  }
  const diffMs = Math.max(0, nowMs - updatedAt);
  if (diffMs < 60_000) {
    return "Just now";
  }
  if (diffMs < 3_600_000) {
    return `${Math.floor(diffMs / 60_000)}m`;
  }

  const nowDate = new Date(nowMs);
  const thenDate = new Date(updatedAt);
  const startOfToday = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate(),
  ).getTime();
  const startOfThen = new Date(
    thenDate.getFullYear(),
    thenDate.getMonth(),
    thenDate.getDate(),
  ).getTime();
  const dayDiff = Math.round((startOfToday - startOfThen) / 86_400_000);

  if (dayDiff <= 0) {
    return `${Math.max(1, Math.floor(diffMs / 3_600_000))}h`;
  }
  if (dayDiff === 1) {
    return "Yesterday";
  }
  if (dayDiff < 7) {
    return thenDate.toLocaleDateString(undefined, { weekday: "short" });
  }
  return thenDate.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function formatDraftRecipients(entry: LocalDraftListEntry): string {
  const parts = [entry.toRaw, entry.ccRaw, entry.bccRaw]
    .map((raw) => raw.trim())
    .filter(Boolean);
  return parts.join(", ");
}

function formatAddressList(addrs: readonly EmailAddress[]): string {
  return addrs
    .map((addr) => {
      const name = addr.name?.trim();
      const email = addr.email?.trim();
      if (name && email && name.toLowerCase() !== email.toLowerCase()) {
        return `${name} <${email}>`;
      }
      return name || email || "";
    })
    .filter(Boolean)
    .join(", ");
}

function formatScheduledRowRecipients(item: OutboxItem): string {
  const list =
    item.to.length > 0 ? item.to : item.cc.length > 0 ? item.cc : item.bcc;
  return list
    .map((addr) => addr.name?.trim() || addr.email?.trim() || "")
    .filter(Boolean)
    .join(", ");
}

function makeScheduledSnippet(item: OutboxItem): string {
  const raw = item.body_text?.replace(/\s+/g, " ").trim() ?? "";
  if (!raw) return "";
  return raw.length > 140 ? `${raw.slice(0, 140)}…` : raw;
}

function isAuthFailure(item: OutboxItem): boolean {
  const code = item.error_code?.trim().toLowerCase();
  if (code === "auth" || code === "auth_expired") return true;
  const err = item.last_error?.toLowerCase() ?? "";
  return (
    err.includes("sign in") ||
    err.includes("reconnect") ||
    err.includes("re-authenticate") ||
    err.includes("unauthorized") ||
    err.includes("token expired")
  );
}

function isMissingAttachmentFailure(item: OutboxItem): boolean {
  const code = item.error_code?.trim().toLowerCase();
  if (code === "missing_attachment") return true;
  const err = item.last_error?.toLowerCase() ?? "";
  return err.includes("missing attachment") || err.includes("attachment is missing");
}

function getScheduledChipMeta(
  item: OutboxItem,
  now: Date,
  timeZone: string,
): { label: string; icon: IconName; className: string } {
  if (item.status === "missed") {
    return {
      label: "Not sent · scheduled time passed",
      icon: "warning",
      className: "sched-chip is-late",
    };
  }
  if (item.status === "failed") {
    if (isAuthFailure(item)) {
      return {
        label: "Not sent · sign-in needed",
        icon: "alertCircle",
        className: "sched-chip is-fail",
      };
    }
    if (isMissingAttachmentFailure(item)) {
      return {
        label: "Not sent · missing attachment",
        icon: "alertCircle",
        className: "sched-chip is-fail",
      };
    }
    return {
      label: "Not sent · failed",
      icon: "alertCircle",
      className: "sched-chip is-fail",
    };
  }
  if (item.status === "sending") {
    return {
      label: "Sending…",
      icon: "send",
      className: "sched-chip is-sending",
    };
  }
  if (item.status === "unknown") {
    return {
      label: "Checking Sent…",
      icon: "clock",
      className: "sched-chip",
    };
  }

  const detail = item.status_detail?.trim().toLowerCase() ?? "";
  if (detail === "waiting_connection" || detail.includes("connection") || detail.includes("offline")) {
    return {
      label: "Waiting for connection",
      icon: "wifiOff",
      className: "sched-chip",
    };
  }
  if (detail === "waiting_quota" || detail.includes("quota")) {
    return {
      label: "Waiting for quota",
      icon: "clock",
      className: "sched-chip",
    };
  }
  return {
    label: formatScheduledChipTime(item.send_at, now, timeZone),
    icon: "clock",
    className: "sched-chip",
  };
}

function getOriginMeta(origin: DraftOrigin): {
  label: string;
  icon: IconName;
  className: string;
} {
  switch (origin) {
    case "ai-drafted":
      return {
        label: "AI-drafted",
        icon: "sparkle",
        className: "draft-origin draft-origin-ai",
      };
    case "ai-assisted":
      return {
        label: "AI-assisted",
        icon: "sparkle",
        className: "draft-origin draft-origin-assisted",
      };
    case "hand-written":
    default:
      return {
        label: "Hand-written",
        icon: "pen",
        className: "draft-origin draft-origin-hand",
      };
  }
}

function renderOriginMarker(origin: DraftOrigin) {
  const meta = getOriginMeta(origin);
  return (
    <span className={meta.className} data-draft-origin={origin}>
      <Icon name={meta.icon} size={12} />
      <span>{meta.label}</span>
    </span>
  );
}

function formatFromAccount(accountId: string, accounts: Account[]): string {
  const account = accounts.find((a) => a.id === accountId);
  if (!account) return accountId || "Default account";
  return account.display_name ? `${account.display_name} <${account.email}>` : account.email;
}

function isFocusedInteractiveControlOutsideRow(target: EventTarget | null | undefined): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as { closest?: (selector: string) => unknown };
  if (typeof el.closest !== "function") return false;
  try {
    if (el.closest("[data-draft-id]") || el.closest("[data-scheduled-id]")) return false;
    return Boolean(el.closest('button, a[href], summary, [role="button"]'));
  } catch {
    return false;
  }
}

export function DraftsView({
  drafts,
  scheduledSends = EMPTY_SCHEDULED_SENDS,
  busyScheduledIds,
  helperActive = true,
  focusScheduledId = null,
  focusScheduledSeq = 0,
  accounts,
  privacyBadge = null,
  aiOffline = false,
  onOpenAiSettings,
  onCompose,
  onResumeDraft,
  onDeleteDraft,
  onResolveConflict,
  onRescheduleScheduled,
  onCancelScheduled,
  onSendScheduledNow,
  onReconnectAccount,
  onUndoDelete,
  canUndoDelete = false,
  draftSyncState = null,
  draftSyncAuthErrors,
  onOpenDraftSyncSettings,
  onDismissAccountDraftSyncNotice,
  leadingToolbar,
  trailingToolbar,
  shortcutsEnabled = true,
}: DraftsViewProps) {
  const filterSelectId = useId();
  const tz = useDeviceTimeZone();
  const [filter, setFilter] = useState<DraftOriginFilter>("all");
  const [selected, setSelected] = useState<SelectedItemRef | null>(null);
  const [rescheduleOpen, setRescheduleOpen] = useState(false);
  const rescheduleAnchorRef = useRef<HTMLButtonElement | null>(null);
  const lastFocusedSeqRef = useRef<number>(0);

  const visibleScheduledSends = useMemo(() => {
    if (filter !== "all" && filter !== "scheduled") return EMPTY_SCHEDULED_SENDS;
    return scheduledSends;
  }, [scheduledSends, filter]);

  const filteredDrafts = useMemo(() => {
    if (filter === "scheduled") return [];
    if (filter === "all") return drafts;
    return drafts.filter((entry) => entry.origin === filter);
  }, [drafts, filter]);

  const pendingAiReplies = useMemo(
    () => filteredDrafts.filter((entry) => entry.pendingAiReply),
    [filteredDrafts],
  );

  const userDrafts = useMemo(
    () => filteredDrafts.filter((entry) => !entry.pendingAiReply),
    [filteredDrafts],
  );

  const orderedVisibleItems = useMemo<SelectedItemRef[]>(
    () => [
      ...visibleScheduledSends.map((item) => ({ kind: "scheduled" as const, id: item.id })),
      ...pendingAiReplies.map((entry) => ({ kind: "draft" as const, id: entry.id })),
      ...userDrafts.map((entry) => ({ kind: "draft" as const, id: entry.id })),
    ],
    [visibleScheduledSends, pendingAiReplies, userDrafts],
  );

  // Handle notification deep-link focus requests (AC 104)
  useEffect(() => {
    if (!focusScheduledId) return;
    const isNewSeq = focusScheduledSeq !== lastFocusedSeqRef.current;
    const exists = scheduledSends.some((item) => item.id === focusScheduledId);
    if (!isNewSeq && !exists) return;
    if (exists) {
      lastFocusedSeqRef.current = focusScheduledSeq;
      if (filter !== "all" && filter !== "scheduled") {
        setFilter("all");
      }
      setSelected({ kind: "scheduled", id: focusScheduledId });
    }
  }, [focusScheduledId, focusScheduledSeq, scheduledSends, filter]);

  const selectedScheduled = useMemo(() => {
    if (selected?.kind === "scheduled") {
      const found = visibleScheduledSends.find((item) => item.id === selected.id);
      if (found) return found;
    }
    if (selected?.kind === "draft") {
      if (
        pendingAiReplies.some((d) => d.id === selected.id) ||
        userDrafts.some((d) => d.id === selected.id)
      ) {
        return null;
      }
    }
    return visibleScheduledSends[0] ?? null;
  }, [selected, visibleScheduledSends, pendingAiReplies, userDrafts]);

  const selectedDraft = useMemo(() => {
    if (selectedScheduled) return null;
    const orderedDrafts = [...pendingAiReplies, ...userDrafts];
    if (orderedDrafts.length === 0) return null;
    if (selected?.kind === "draft") {
      return orderedDrafts.find((entry) => entry.id === selected.id) ?? orderedDrafts[0];
    }
    return orderedDrafts[0];
  }, [selectedScheduled, selected, pendingAiReplies, userDrafts]);

  useEffect(() => {
    if (orderedVisibleItems.length === 0) {
      if (selected !== null) setSelected(null);
      return;
    }
    if (
      !selected ||
      !orderedVisibleItems.some(
        (item) => item.kind === selected.kind && item.id === selected.id,
      )
    ) {
      setSelected(orderedVisibleItems[0]);
    }
  }, [orderedVisibleItems, selected]);

  // Close reschedule popover whenever the active scheduled item changes
  useEffect(() => {
    setRescheduleOpen(false);
  }, [selectedScheduled?.id]);

  useEffect(() => {
    if (!shortcutsEnabled || typeof document === "undefined") return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (
        isEditableEventTarget(event.target) ||
        isEditableEventTarget(document.activeElement)
      ) {
        return;
      }
      if (
        isModalOrPopoverTarget(event.target) ||
        isModalOrPopoverTarget(document.activeElement)
      ) {
        return;
      }

      const lower = event.key.toLowerCase();
      const activeRef: SelectedItemRef | null = selectedScheduled
        ? { kind: "scheduled", id: selectedScheduled.id }
        : selectedDraft
          ? { kind: "draft", id: selectedDraft.id }
          : null;

      if (!event.shiftKey && (lower === "j" || event.key === "ArrowDown")) {
        if (orderedVisibleItems.length === 0) return;
        event.preventDefault();
        const idx = activeRef
          ? orderedVisibleItems.findIndex(
              (item) => item.kind === activeRef.kind && item.id === activeRef.id,
            )
          : -1;
        const nextIdx = idx < 0 ? 0 : Math.min(orderedVisibleItems.length - 1, idx + 1);
        setSelected(orderedVisibleItems[nextIdx]);
        return;
      }

      if (!event.shiftKey && (lower === "k" || event.key === "ArrowUp")) {
        if (orderedVisibleItems.length === 0) return;
        event.preventDefault();
        const idx = activeRef
          ? orderedVisibleItems.findIndex(
              (item) => item.kind === activeRef.kind && item.id === activeRef.id,
            )
          : -1;
        const prevIdx = idx < 0 ? 0 : Math.max(0, idx - 1);
        setSelected(orderedVisibleItems[prevIdx]);
        return;
      }

      if (!event.shiftKey && event.key === "Enter") {
        // AC 63: Scheduled messages are strictly read-only — Enter never opens an editable composer.
        if (selectedScheduled || !selectedDraft) return;
        if (
          isFocusedInteractiveControlOutsideRow(event.target) ||
          isFocusedInteractiveControlOutsideRow(document.activeElement)
        ) {
          return;
        }
        event.preventDefault();
        onResumeDraft(selectedDraft);
        return;
      }

      if (event.key === "#") {
        // AC 63: # never deletes a scheduled message.
        if (selectedScheduled || !selectedDraft) return;
        event.preventDefault();
        onDeleteDraft(selectedDraft);
        return;
      }

      if (!event.shiftKey && lower === "z") {
        if (canUndoDelete && onUndoDelete) {
          event.preventDefault();
          onUndoDelete();
        }
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [
    shortcutsEnabled,
    orderedVisibleItems,
    selectedScheduled,
    selectedDraft,
    onResumeDraft,
    onDeleteDraft,
    onUndoDelete,
    canUndoDelete,
  ]);

  const now = new Date();
  const totalCount = drafts.length + scheduledSends.length;

  const renderScheduledRow = (item: OutboxItem) => {
    const isActive = selectedScheduled?.id === item.id;
    const recipients = formatScheduledRowRecipients(item);
    const hasSubject = Boolean(item.subject?.trim());
    const displaySubject = hasSubject ? item.subject.trim() : "(No subject)";
    const snippet = makeScheduledSnippet(item);
    const shortDate = formatScheduledShortDate(item.send_at, now, tz.iana);
    const chip = getScheduledChipMeta(item, now, tz.iana);
    const attachCount =
      (item.attachments?.length ?? 0) ||
      (item.attachment_count ?? 0) + (item.inline_image_count ?? 0);
    const rowToneClass =
      item.status === "missed"
        ? " is-scheduled-late"
        : item.status === "failed"
          ? " is-scheduled-fail"
          : "";

    return (
      <div
        key={item.id}
        role="option"
        aria-selected={isActive}
        tabIndex={0}
        className={`draft-row${isActive ? " is-active" : ""}${rowToneClass}`}
        data-testid={`scheduled-row-${item.id}`}
        data-scheduled-id={item.id}
        data-scheduled-status={item.status}
        data-draft-group="scheduled"
        onClick={() => setSelected({ kind: "scheduled", id: item.id })}
        onKeyDown={(event) => {
          if (event.key === " ") {
            event.preventDefault();
            setSelected({ kind: "scheduled", id: item.id });
          }
        }}
      >
        <div className="draft-row-top">
          <span className={`draft-row-recipients${recipients ? "" : " is-empty"}`}>
            {recipients ? `To: ${recipients}` : "(No recipients)"}
          </span>
          <span className="draft-row-date">{shortDate}</span>
        </div>
        <div className={`draft-row-subject${hasSubject ? "" : " is-empty"}`}>
          {displaySubject}
        </div>
        {snippet ? <div className="draft-row-snippet">{snippet}</div> : null}
        <div className="draft-row-badges">
          <span
            className={chip.className}
            data-testid={`scheduled-chip-${item.id}`}
            data-scheduled-chip-status={item.status}
          >
            <Icon name={chip.icon} size={12} />
            <span className="sched-chip-label">{chip.label}</span>
          </span>
          {attachCount > 0 ? (
            <span
              className="draft-row-attach"
              data-testid={`scheduled-row-attach-${item.id}`}
              title={`${attachCount} attachment${attachCount === 1 ? "" : "s"}`}
              aria-label="Has attachments"
            >
              <Icon name="paperclip" size={12} />
            </span>
          ) : null}
        </div>
      </div>
    );
  };

  const renderDraftRow = (entry: LocalDraftListEntry) => {
    const isActive = !selectedScheduled && selectedDraft?.id === entry.id;
    const recipients = formatDraftRecipients(entry);
    const hasSubject = Boolean(entry.subject && entry.subject !== "(No subject)");
    const displaySubject = hasSubject ? entry.subject : "(No subject)";
    const editedLabel = formatDraftEditedTime(entry.updatedAt);

    return (
      <div
        key={entry.id}
        role="option"
        aria-selected={isActive}
        tabIndex={0}
        className={`draft-row${isActive ? " is-active" : ""}${entry.hasConflict ? " has-conflict" : ""}`}
        data-testid={`draft-row-${entry.id}`}
        data-draft-id={entry.id}
        data-draft-group={entry.pendingAiReply ? "pending-ai" : "your-drafts"}
        onClick={() => setSelected({ kind: "draft", id: entry.id })}
        onDoubleClick={() => onResumeDraft(entry)}
        onKeyDown={(event) => {
          if (event.key === " ") {
            event.preventDefault();
            setSelected({ kind: "draft", id: entry.id });
          }
        }}
      >
        <div className="draft-row-top">
          <span className={`draft-row-recipients${recipients ? "" : " is-empty"}`}>
            {recipients ? `To: ${recipients}` : "(No recipients)"}
          </span>
          <span className="draft-row-date">{editedLabel}</span>
        </div>
        <div className={`draft-row-subject${hasSubject ? "" : " is-empty"}`}>
          {displaySubject}
        </div>
        {entry.snippet ? (
          <div className="draft-row-snippet">{entry.snippet}</div>
        ) : null}
        <div className="draft-row-badges">
          {renderOriginMarker(entry.origin)}
          {entry.hasAttachments || (entry.attachmentCount ?? 0) > 0 ? (
            <span
              className="draft-row-attach"
              data-testid={`draft-row-attach-${entry.id}`}
              title={`${entry.attachmentCount ?? entry.attachments?.length ?? 1} attachment${(entry.attachmentCount ?? entry.attachments?.length ?? 1) === 1 ? "" : "s"}`}
              aria-label="Has attachments"
            >
              <Icon name="paperclip" size={12} />
            </span>
          ) : null}
          {entry.syncStatus === "too_large" ? (
            <span
              className="draft-sync-note is-warn"
              data-testid={`draft-too-large-note-${entry.id}`}
            >
              <Icon name="warning" size={12} />
              <span>Too large to sync to Gmail</span>
            </span>
          ) : null}
          {entry.hasConflict ? (
            <span
              className="draft-conflict-badge"
              data-testid={`draft-conflict-badge-${entry.id}`}
            >
              <Icon name="warning" size={12} />
              <span>Conflict</span>
            </span>
          ) : null}
        </div>
      </div>
    );
  };

  const bodyParagraphs = useMemo(() => {
    if (!selectedDraft) return [];
    const text = selectedDraft.bodyText.trim();
    if (!text) return [];
    return text.split(/\n{2,}/);
  }, [selectedDraft]);

  const scheduledBodyParagraphs = useMemo(() => {
    if (!selectedScheduled) return [];
    const text = selectedScheduled.body_text?.trim() ?? "";
    if (!text) return [];
    return text.split(/\n{2,}/);
  }, [selectedScheduled]);

  const renderScheduledPreview = (item: OutboxItem) => {
    const isBusy = Boolean(busyScheduledIds?.has(item.id)) || item.status === "sending";
    const bannerTime = formatScheduledBannerTime(item.send_at, now, tz.iana);
    const clockTime = formatScheduledClockTime(item.send_at, tz.iana);
    const detail = item.status_detail?.trim().toLowerCase() ?? "";
    const authErr = item.status === "failed" && isAuthFailure(item);
    const missingAttachErr =
      item.status === "failed" && !authErr && isMissingAttachmentFailure(item);
    const itemAccount = accounts.find((a) => a.id === item.account_id);

    let bannerClass = "sched-banner";
    let bannerRole: "status" | "alert" = "status";
    let bannerIcon: IconName = "clock";
    let bannerText = `Scheduled for ${bannerTime}`;

    if (item.status === "missed") {
      bannerClass = "sched-banner is-late";
      bannerRole = "alert";
      bannerIcon = "warning";
      bannerText = `Not sent · scheduled time passed (${bannerTime})`;
    } else if (item.status === "failed") {
      bannerClass = "sched-banner is-fail";
      bannerRole = "alert";
      bannerIcon = "alertCircle";
      if (authErr) {
        bannerText = `Couldn't send at ${clockTime}: the account needs you to sign in again.`;
      } else if (missingAttachErr) {
        bannerText = "An attachment is missing.";
      } else {
        bannerText = `Couldn't send at ${clockTime}: ${item.last_error?.trim() || "the message could not be sent."}`;
      }
    } else if (item.status === "sending") {
      bannerIcon = "send";
      bannerText = "Sending…";
    } else if (item.status === "unknown") {
      bannerIcon = "clock";
      bannerText = `Checking Sent… · Scheduled for ${bannerTime}`;
    } else if (
      detail === "waiting_connection" ||
      detail.includes("connection") ||
      detail.includes("offline")
    ) {
      bannerIcon = "wifiOff";
      bannerText = `Waiting for connection · Scheduled for ${bannerTime}`;
    } else if (detail === "waiting_quota" || detail.includes("quota")) {
      bannerIcon = "clock";
      bannerText = `Waiting for quota · Scheduled for ${bannerTime}`;
    }

    const canReschedule =
      item.status === "queued" ||
      item.status === "missed" ||
      (item.status === "failed" && !missingAttachErr);
    const canCancel =
      item.status === "queued" || item.status === "missed" || item.status === "failed";

    const toLabel = formatAddressList(item.to);
    const ccLabel = formatAddressList(item.cc);
    const bccLabel = formatAddressList(item.bcc);
    const updatedMs = Date.parse(item.updated_at || item.created_at);

    const footerStatus =
      item.status === "missed" || item.status === "failed"
        ? "Not sent · kept until you decide"
        : item.status === "sending"
          ? "Sending…"
          : "Read-only while scheduled";

    return (
      <div
        className="drafts-preview-inner"
        data-testid="scheduled-preview-pane"
        data-scheduled-preview-id={item.id}
      >
        <div className="draft-preview-head">
          <h1 className="draft-preview-title">
            {item.subject?.trim() || "(No subject)"}
          </h1>
        </div>

        <div className="draft-preview-meta">
          <span>
            {Number.isFinite(updatedMs)
              ? `Last edited ${formatDraftEditedTime(updatedMs)}`
              : "Scheduled"}
          </span>
          <span aria-hidden="true">·</span>
          <PrivacyBadgePill
            badge={privacyBadge}
            compact
            offline={aiOffline}
            onOpenAiSettings={onOpenAiSettings}
          />
        </div>

        <div
          className={bannerClass}
          role={bannerRole}
          data-testid="scheduled-banner"
          data-scheduled-banner-status={item.status}
        >
          <Icon name={bannerIcon} size={14} />
          <span className="sched-banner-text">{bannerText}</span>
          {item.status !== "sending" && (
            <div className="sched-banner-actions">
              {item.status === "missed" && (
                <button
                  type="button"
                  className="draft-btn draft-btn-primary"
                  data-testid="scheduled-action-send-now"
                  disabled={isBusy}
                  onClick={() => void onSendScheduledNow?.(item)}
                >
                  Send now
                </button>
              )}

              {item.status === "failed" && authErr && (
                <button
                  type="button"
                  className="draft-btn draft-btn-primary"
                  data-testid="scheduled-action-sign-in"
                  disabled={isBusy || !itemAccount || !onReconnectAccount}
                  onClick={() => {
                    if (itemAccount) {
                      onReconnectAccount?.(itemAccount);
                    }
                  }}
                >
                  Sign in
                </button>
              )}

              {item.status === "failed" && !authErr && (
                <button
                  type="button"
                  className="draft-btn draft-btn-primary"
                  data-testid="scheduled-action-edit"
                  disabled={isBusy}
                  onClick={() => void onCancelScheduled?.(item, { openEditor: true })}
                >
                  Edit
                </button>
              )}

              {canReschedule && (
                <span className="sched-banner-reschedule-anchor">
                  <button
                    ref={rescheduleAnchorRef}
                    type="button"
                    className="draft-btn"
                    data-testid="scheduled-action-reschedule"
                    aria-haspopup="menu"
                    aria-expanded={rescheduleOpen}
                    disabled={isBusy}
                    onClick={() => setRescheduleOpen((prev) => !prev)}
                  >
                    Reschedule
                  </button>
                  <SendLaterMenu
                    open={rescheduleOpen}
                    mode="reschedule"
                    placement="below"
                    anchorRef={rescheduleAnchorRef}
                    helperActive={helperActive}
                    initialSendAt={item.send_at}
                    onSelectTime={(newSendAtIso) => {
                      setRescheduleOpen(false);
                      void onRescheduleScheduled?.(item, newSendAtIso);
                    }}
                    onClose={() => setRescheduleOpen(false)}
                  />
                </span>
              )}

              {canCancel && (
                <button
                  type="button"
                  className="draft-btn"
                  data-testid="scheduled-action-cancel"
                  disabled={isBusy}
                  onClick={() => void onCancelScheduled?.(item, { openEditor: false })}
                >
                  Cancel schedule
                </button>
              )}
            </div>
          )}
        </div>

        <div className="draft-preview-card">
          <div className="draft-preview-fields">
            <div className="draft-preview-field-row">
              <span className="draft-preview-field-label">From</span>
              <span className="draft-preview-field-value draft-preview-field-mono">
                {formatFromAccount(item.account_id, accounts)}
              </span>
            </div>
            <div className="draft-preview-field-row">
              <span className="draft-preview-field-label">To</span>
              <span className="draft-preview-field-value">
                {toLabel || "(No recipients)"}
              </span>
            </div>
            {ccLabel ? (
              <div className="draft-preview-field-row">
                <span className="draft-preview-field-label">Cc</span>
                <span className="draft-preview-field-value">{ccLabel}</span>
              </div>
            ) : null}
            {bccLabel ? (
              <div className="draft-preview-field-row">
                <span className="draft-preview-field-label">Bcc</span>
                <span className="draft-preview-field-value">{bccLabel}</span>
              </div>
            ) : null}
            <div className="draft-preview-field-row">
              <span className="draft-preview-field-label">Subject</span>
              <span className="draft-preview-field-value">
                {item.subject?.trim() || "(No subject)"}
              </span>
            </div>
          </div>

          <div className="draft-preview-body" data-testid="scheduled-preview-body">
            {scheduledBodyParagraphs.length > 0 ? (
              scheduledBodyParagraphs.map((paragraph, idx) => (
                <p key={idx}>{paragraph}</p>
              ))
            ) : (
              <p className="draft-preview-body-empty">Empty message</p>
            )}
          </div>

          {item.attachments && item.attachments.length > 0 && (
            <div
              className="draft-preview-attachments"
              data-testid="scheduled-preview-attachments"
            >
              {item.attachments.map((att) => (
                <span
                  key={att.id}
                  className="draft-preview-attach-chip"
                  data-testid={`scheduled-attach-chip-${att.id}`}
                  title={att.file_name}
                >
                  <Icon name={att.is_inline ? "image" : "fileText"} size={12} />
                  <span className="draft-preview-attach-name">{att.file_name}</span>
                  <span className="draft-preview-attach-size tabular">
                    {att.is_inline
                      ? `Inline · ${formatAttachmentSize(att.size)}`
                      : formatAttachmentSize(att.size)}
                  </span>
                </span>
              ))}
            </div>
          )}

          <div className="draft-preview-foot">
            <span
              className="draft-preview-status"
              data-testid="scheduled-preview-footer-status"
            >
              {footerStatus}
            </span>
            <span className="drafts-pane-spacer" />
            {canCancel && (
              <button
                type="button"
                className="draft-btn"
                data-testid="scheduled-action-cancel-and-edit"
                disabled={isBusy}
                onClick={() => void onCancelScheduled?.(item, { openEditor: true })}
              >
                <Icon name="pen" size={14} />
                <span>Cancel schedule and edit</span>
              </button>
            )}
          </div>
        </div>
      </div>
    );
  };

  const newAccountNotices = useMemo(() => {
    if (!draftSyncState?.disclosure_shown) return [];
    return draftSyncState.accounts.filter(
      (acct) => acct.supported && acct.provider === "gmail" && acct.enabled && !acct.notice_seen,
    );
  }, [draftSyncState]);

  const authErrorNotices = useMemo(() => {
    const map = new Map<string, { accountId: string; email: string; message: string }>();
    if (draftSyncAuthErrors) {
      for (const [accountId, message] of Object.entries(draftSyncAuthErrors)) {
        if (!message) continue;
        const acct = accounts.find((a) => a.id === accountId);
        const setting = draftSyncState?.accounts.find((a) => a.account_id === accountId);
        map.set(accountId, {
          accountId,
          email: acct?.email ?? setting?.email ?? accountId,
          message,
        });
      }
    }
    for (const entry of drafts) {
      if (entry.syncStatus === "auth_error" && !map.has(entry.accountId)) {
        const acct = accounts.find((a) => a.id === entry.accountId);
        const setting = draftSyncState?.accounts.find((a) => a.account_id === entry.accountId);
        map.set(entry.accountId, {
          accountId: entry.accountId,
          email: acct?.email ?? setting?.email ?? entry.accountId,
          message: entry.syncError || "Sign in again to resume syncing drafts with Gmail.",
        });
      }
    }
    return Array.from(map.values());
  }, [draftSyncAuthErrors, drafts, accounts, draftSyncState]);

  const selectedDraftFooterStatus = useMemo(() => {
    if (!selectedDraft) return null;
    if (selectedDraft.pendingAiReply) {
      return {
        text: "Nothing is sent until you review and press Send.",
        warn: false,
      };
    }
    if (selectedDraft.syncStatus === "too_large") {
      return {
        text: "Too large to sync to Gmail",
        warn: true,
      };
    }
    const setting = draftSyncState?.accounts.find(
      (a) => a.account_id === selectedDraft.accountId,
    );
    const gmailSyncActive = Boolean(
      draftSyncState?.disclosure_shown &&
        setting?.supported &&
        setting.provider === "gmail" &&
        setting.enabled,
    );
    if (
      selectedDraft.syncStatus === "synced" &&
      (gmailSyncActive || (!draftSyncState && Boolean(selectedDraft.gmailDraftId)))
    ) {
      return {
        text: "Saved to Gmail",
        warn: false,
      };
    }
    return {
      text: savedOnDeviceLabel(),
      warn: false,
    };
  }, [selectedDraft, draftSyncState]);

  return (
    <div className="drafts-view" data-testid="drafts-view">
      <section className="drafts-list-pane" aria-label="Drafts list pane">
        <div
          className="drafts-pane-head"
          data-tauri-drag-region
          onMouseDown={startWindowDragOnMouseDown}
          onDoubleClick={toggleWindowMaximizeOnDoubleClick}
        >
          {leadingToolbar}
          <span className="drafts-pane-title list-title">Drafts</span>
          <span
            className="badge badge-neutral drafts-pane-count tabular"
            data-testid="drafts-list-count"
          >
            {totalCount}
          </span>
          <span className="drafts-pane-spacer" />
          <span className="drafts-pane-shortcut" aria-hidden="true">
            <KeyboardHint subtle>G D</KeyboardHint>
          </span>
          {trailingToolbar}
        </div>

        <div className="drafts-filter-bar">
          <label htmlFor={filterSelectId} className="drafts-filter-label">
            Show
          </label>
          <span className="drafts-pane-spacer" />
          <select
            id={filterSelectId}
            className="drafts-filter-select"
            data-testid="drafts-filter-select"
            aria-label="Filter drafts"
            value={filter}
            onChange={(event) => setFilter(event.target.value as DraftOriginFilter)}
          >
            <option value="all">All</option>
            <option value="scheduled">Scheduled</option>
            <option value="ai-drafted">AI-drafted</option>
            <option value="ai-assisted">AI-assisted</option>
            <option value="hand-written">Hand-written</option>
          </select>
        </div>

        <div
          className="drafts-list-scroll"
          role="listbox"
          aria-label="Drafts"
          data-testid="drafts-list-scroll"
        >
          {visibleScheduledSends.length > 0 && (
            <div
              className="drafts-group"
              data-testid="drafts-group-scheduled"
            >
              <div className="drafts-group-header drafts-group-header-scheduled">
                <Icon name="clock" size={12} />
                <span>Scheduled</span>
                <span className="drafts-group-count">
                  {visibleScheduledSends.length}
                </span>
              </div>
              {visibleScheduledSends.map(renderScheduledRow)}
            </div>
          )}

          {pendingAiReplies.length > 0 && (
            <div
              className="drafts-group"
              data-testid="drafts-group-pending-ai"
            >
              <div className="drafts-group-header drafts-group-header-ai">
                <Icon name="sparkle" size={12} />
                <span>Pending AI replies</span>
                <span className="drafts-group-count">{pendingAiReplies.length}</span>
              </div>
              {pendingAiReplies.map(renderDraftRow)}
            </div>
          )}

          {userDrafts.length > 0 && (
            <div
              className="drafts-group"
              data-testid="drafts-group-your-drafts"
            >
              <div className="drafts-group-header">
                <span>Your drafts</span>
                <span className="drafts-group-count">{userDrafts.length}</span>
              </div>
              {userDrafts.map(renderDraftRow)}
            </div>
          )}

          {totalCount === 0 && (
            <div className="drafts-list-empty" data-testid="drafts-list-empty">
              {filter === "scheduled" ? "No scheduled messages" : "No drafts"}
            </div>
          )}

          {totalCount > 0 && orderedVisibleItems.length === 0 && (
            <div className="drafts-list-empty" data-testid="drafts-filter-empty">
              <span>
                {filter === "scheduled"
                  ? "No scheduled messages"
                  : "No drafts match this filter."}
              </span>
              <button
                type="button"
                className="draft-btn"
                data-testid="drafts-reset-filter"
                onClick={() => setFilter("all")}
              >
                Show all drafts
              </button>
            </div>
          )}
        </div>
      </section>

      <section className="drafts-preview-pane" aria-label="Draft preview">
        <div
          className="drafts-preview-topbar topbar-shell"
          data-tauri-drag-region
          onMouseDown={startWindowDragOnMouseDown}
          onDoubleClick={toggleWindowMaximizeOnDoubleClick}
        />
        <div className="drafts-preview-scroll">
        {(newAccountNotices.length > 0 || authErrorNotices.length > 0) && (
          <div className="drafts-sync-notices">
            {newAccountNotices.map((acct) => (
              <div
                key={acct.account_id}
                className="drafts-sync-notice"
                role="status"
                data-testid="drafts-new-account-sync-notice"
                data-account-id={acct.account_id}
              >
                <span className="drafts-sync-notice-icon" aria-hidden="true">
                  <Icon name="sync" size={14} />
                </span>
                <span className="drafts-sync-notice-text">
                  {`Drafts for ${acct.email} sync to Gmail · `}
                  <button
                    type="button"
                    className="drafts-sync-notice-link"
                    data-testid={`drafts-new-account-sync-settings-${acct.account_id}`}
                    onClick={() => onOpenDraftSyncSettings?.()}
                  >
                    Settings
                  </button>
                </span>
                <button
                  type="button"
                  className="drafts-sync-notice-dismiss"
                  aria-label={`Dismiss draft sync notice for ${acct.email}`}
                  data-testid={`drafts-new-account-sync-dismiss-${acct.account_id}`}
                  onClick={() => onDismissAccountDraftSyncNotice?.(acct.account_id)}
                >
                  <Icon name="close" size={12} />
                </button>
              </div>
            ))}
            {authErrorNotices.map((notice) => {
              const targetAcct = accounts.find((a) => a.id === notice.accountId);
              return (
                <div
                  key={notice.accountId}
                  className="drafts-sync-notice is-warn"
                  role="status"
                  data-testid="drafts-sync-auth-notice"
                  data-account-id={notice.accountId}
                >
                  <span className="drafts-sync-notice-icon" aria-hidden="true">
                    <Icon name="warning" size={14} />
                  </span>
                  <span className="drafts-sync-notice-text">
                    {`Draft sync paused for ${notice.email}: ${notice.message} `}
                    <button
                      type="button"
                      className="drafts-sync-notice-link"
                      data-testid={`drafts-sync-auth-action-${notice.accountId}`}
                      onClick={() => {
                        if (targetAcct && onReconnectAccount) {
                          onReconnectAccount(targetAcct);
                        } else {
                          onOpenDraftSyncSettings?.();
                        }
                      }}
                    >
                      {targetAcct && onReconnectAccount ? "Reconnect" : "Settings"}
                    </button>
                  </span>
                </div>
              );
            })}
          </div>
        )}
        {totalCount === 0 ? (
          <div className="drafts-empty-state" data-testid="drafts-empty-state">
            <div className="drafts-empty-inner">
              <div className="drafts-empty-icon" aria-hidden="true">
                <Icon name="fileText" size={20} />
              </div>
              <h2 className="drafts-empty-title">No drafts</h2>
              <p className="drafts-empty-copy">
                Anything you start writing is saved here automatically.
              </p>
              <button
                type="button"
                className="draft-btn draft-btn-primary"
                data-testid="drafts-empty-compose"
                onClick={onCompose}
              >
                <Icon name="pen" size={14} />
                <span>Compose</span>
                <KeyboardHint>C</KeyboardHint>
              </button>
            </div>
          </div>
        ) : selectedScheduled ? (
          renderScheduledPreview(selectedScheduled)
        ) : !selectedDraft ? (
          <div
            className="drafts-empty-state"
            data-testid={
              filter === "scheduled"
                ? "drafts-scheduled-empty"
                : "drafts-preview-filter-empty"
            }
          >
            <div className="drafts-empty-inner">
              <h2 className="drafts-empty-title">
                {filter === "scheduled"
                  ? "No scheduled messages"
                  : "No matching drafts"}
              </h2>
              <p className="drafts-empty-copy">
                {filter === "scheduled"
                  ? "Messages you schedule with Send later appear here until they are sent."
                  : "Try switching the Show filter back to All to see your saved drafts."}
              </p>
              <button
                type="button"
                className="draft-btn"
                onClick={() => setFilter("all")}
              >
                Show all drafts
              </button>
            </div>
          </div>
        ) : (
          <div className="drafts-preview-inner" data-testid="draft-preview-pane">
            <div className="draft-preview-head">
              <h1 className="draft-preview-title">
                {selectedDraft.subject || "(No subject)"}
              </h1>
              {renderOriginMarker(selectedDraft.origin)}
            </div>

            <div className="draft-preview-meta">
              <span>
                {selectedDraft.pendingAiReply
                  ? `Prepared by AI · ${formatDraftEditedTime(selectedDraft.updatedAt)}`
                  : `Last edited ${formatDraftEditedTime(selectedDraft.updatedAt)}`}
              </span>
              {selectedDraft.aiLabel ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{selectedDraft.aiLabel}</span>
                </>
              ) : null}
              <span aria-hidden="true">·</span>
              <PrivacyBadgePill
                badge={privacyBadge}
                compact
                offline={aiOffline}
                onOpenAiSettings={onOpenAiSettings}
              />
            </div>

            {selectedDraft.hasConflict && (() => {
              const gmailConflict = selectedDraft.gmailConflict;
              const isGmailConflict = Boolean(gmailConflict);
              const localAttachCount = selectedDraft.attachments?.length ?? 0;
              const remoteAttachCount = gmailConflict?.attachments?.length ?? 0;
              return (
                <div
                  className="draft-conflict-panel"
                  role="region"
                  aria-label="Draft conflict resolution"
                  data-testid="draft-conflict-panel"
                  data-gmail-conflict={isGmailConflict ? "true" : undefined}
                >
                  <h2 className="draft-conflict-title">
                    <Icon name="warning" size={14} />
                    <span>
                      {isGmailConflict
                        ? "This draft was changed in Gmail"
                        : selectedDraft.conflictSnapshot
                          ? "This draft was edited elsewhere"
                          : "This draft is open in another window"}
                    </span>
                  </h2>
                  <p className="draft-conflict-desc">
                    Choose which version to keep, or keep both as separate drafts. Nothing is
                    overwritten without your choice.
                  </p>

                  <div className="draft-conflict-versions">
                    <div className="draft-conflict-version">
                      <div className="draft-conflict-version-head">
                        <span>{isGmailConflict ? `This ${deviceNoun()}` : "This version"}</span>
                        <span className="draft-conflict-version-time">
                          {formatDraftEditedTime(selectedDraft.updatedAt)}
                        </span>
                      </div>
                      <div className="draft-conflict-version-body">
                        {selectedDraft.bodyText.trim() || "(Empty draft)"}
                      </div>
                      {isGmailConflict && localAttachCount > 0 && (
                        <span className="draft-conflict-version-meta">
                          <Icon name="paperclip" size={12} />
                          <span>
                            {localAttachCount} attachment{localAttachCount === 1 ? "" : "s"}
                          </span>
                        </span>
                      )}
                      <div>
                        <button
                          type="button"
                          className="draft-btn"
                          data-testid="conflict-keep-this"
                          onClick={() => onResolveConflict(selectedDraft, "keep_this")}
                        >
                          Keep this version
                        </button>
                      </div>
                    </div>

                    <div className="draft-conflict-version">
                      <div className="draft-conflict-version-head">
                        <span>
                          {isGmailConflict
                            ? "Gmail"
                            : selectedDraft.conflictSnapshot?.sourceLabel || "Other window"}
                        </span>
                        <span className="draft-conflict-version-time">
                          {gmailConflict
                            ? formatDraftEditedTime(gmailConflict.updatedAtMs)
                            : selectedDraft.conflictSnapshot
                              ? formatDraftEditedTime(selectedDraft.conflictSnapshot.updatedAt)
                              : "Open now"}
                        </span>
                      </div>
                      <div className="draft-conflict-version-body">
                        {gmailConflict
                          ? gmailConflict.bodyText.trim() || "(Empty draft)"
                          : selectedDraft.conflictSnapshot?.bodyText.trim() ||
                            "This draft is currently open in another window. Choose Keep other version to preserve that copy."}
                      </div>
                      {isGmailConflict && remoteAttachCount > 0 && (
                        <span className="draft-conflict-version-meta">
                          <Icon name="paperclip" size={12} />
                          <span>
                            {remoteAttachCount} attachment{remoteAttachCount === 1 ? "" : "s"}
                          </span>
                        </span>
                      )}
                      <div>
                        <button
                          type="button"
                          className="draft-btn draft-btn-primary"
                          data-testid="conflict-keep-other"
                          onClick={() => onResolveConflict(selectedDraft, "keep_other")}
                        >
                          {isGmailConflict ? "Keep Gmail version" : "Keep other version"}
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className="draft-conflict-both-row">
                    <button
                      type="button"
                      className="draft-btn"
                      data-testid="conflict-keep-both"
                      onClick={() => onResolveConflict(selectedDraft, "keep_both")}
                    >
                      Keep both
                    </button>
                  </div>
                </div>
              );
            })()}

            {selectedDraft.sendFailureNotice && (
              <div
                className="draft-send-failure-banner"
                role="alert"
                data-testid="draft-send-failure-banner"
              >
                <Icon name="warning" size={14} />
                <span>{selectedDraft.sendFailureNotice}</span>
              </div>
            )}

            <div className="draft-preview-card">
              <div className="draft-preview-fields">
                <div className="draft-preview-field-row">
                  <span className="draft-preview-field-label">From</span>
                  <span className="draft-preview-field-value draft-preview-field-mono">
                    {formatFromAccount(selectedDraft.accountId, accounts)}
                  </span>
                </div>
                <div className="draft-preview-field-row">
                  <span className="draft-preview-field-label">To</span>
                  <span className="draft-preview-field-value">
                    {selectedDraft.toRaw.trim() || "(No recipients)"}
                  </span>
                </div>
                {selectedDraft.ccRaw.trim() ? (
                  <div className="draft-preview-field-row">
                    <span className="draft-preview-field-label">Cc</span>
                    <span className="draft-preview-field-value">{selectedDraft.ccRaw}</span>
                  </div>
                ) : null}
                {selectedDraft.bccRaw.trim() ? (
                  <div className="draft-preview-field-row">
                    <span className="draft-preview-field-label">Bcc</span>
                    <span className="draft-preview-field-value">{selectedDraft.bccRaw}</span>
                  </div>
                ) : null}
                <div className="draft-preview-field-row">
                  <span className="draft-preview-field-label">Subject</span>
                  <span className="draft-preview-field-value">
                    {selectedDraft.subject || "(No subject)"}
                  </span>
                </div>
              </div>

              <div className="draft-preview-body" data-testid="draft-preview-body">
                {bodyParagraphs.length > 0 ? (
                  bodyParagraphs.map((paragraph, idx) => <p key={idx}>{paragraph}</p>)
                ) : (
                  <p className="draft-preview-body-empty">Empty draft</p>
                )}
              </div>

              {selectedDraft.attachments && selectedDraft.attachments.length > 0 && (
                <div
                  className="draft-preview-attachments"
                  data-testid="draft-preview-attachments"
                >
                  {selectedDraft.attachments.map((att) => (
                    <span
                      key={att.id}
                      className="draft-preview-attach-chip"
                      title={att.filename}
                    >
                      <Icon
                        name={att.inline ? "paperclip" : "fileText"}
                        size={12}
                      />
                      <span className="draft-preview-attach-name">
                        {att.filename}
                      </span>
                      <span className="draft-preview-attach-size tabular">
                        {att.inline
                          ? `Inline · ${formatAttachmentSize(att.sizeBytes)}`
                          : formatAttachmentSize(att.sizeBytes)}
                      </span>
                    </span>
                  ))}
                </div>
              )}

              <div className="draft-preview-foot">
                <span
                  className={`draft-preview-status${selectedDraftFooterStatus?.warn ? " is-warn" : ""}`}
                  data-testid="draft-preview-footer-status"
                >
                  {selectedDraftFooterStatus?.text ?? savedOnDeviceLabel()}
                </span>
                <span className="drafts-pane-spacer" />
                <button
                  type="button"
                  className="draft-btn draft-btn-danger"
                  data-testid="draft-preview-delete"
                  onClick={() => onDeleteDraft(selectedDraft)}
                >
                  <Icon name="trash" size={14} />
                  <span>Delete</span>
                  <KeyboardHint subtle>#</KeyboardHint>
                </button>
                <button
                  type="button"
                  className="draft-btn draft-btn-primary"
                  data-testid="draft-preview-resume"
                  onClick={() => onResumeDraft(selectedDraft)}
                >
                  <Icon name="pen" size={14} />
                  <span>{selectedDraft.pendingAiReply ? "Review reply" : "Resume"}</span>
                  <KeyboardHint>{enterKeyLabel()}</KeyboardHint>
                </button>
              </div>
            </div>
          </div>
        )}
        </div>
      </section>
    </div>
  );
}
