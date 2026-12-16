import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import type { Account, PrivacyBadge } from "../../contracts";
import type {
  DraftConflictChoice,
  DraftOrigin,
  LocalDraftListEntry,
} from "../compose/localDraftStore";
import { PrivacyBadgePill } from "../compose/PrivacyBadgePill";
import { formatAttachmentSize } from "../shared/AttachmentPreviewLightbox";
import { enterKeyLabel } from "../shared/platform";
import { Icon, type IconName } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import { isEditableEventTarget, isModalOrPopoverTarget } from "./useInboxShortcuts";
import "./drafts.css";

export type DraftOriginFilter = "all" | DraftOrigin;

export interface DraftsViewProps {
  drafts: LocalDraftListEntry[];
  accounts: Account[];
  privacyBadge?: PrivacyBadge | null;
  aiOffline?: boolean;
  onOpenAiSettings?: () => void;
  onCompose: () => void;
  onResumeDraft: (entry: LocalDraftListEntry) => void;
  onDeleteDraft: (entry: LocalDraftListEntry) => void;
  onResolveConflict: (entry: LocalDraftListEntry, choice: DraftConflictChoice) => void;
  onUndoDelete?: () => void;
  canUndoDelete?: boolean;
  /** Optional leading toolbar control (e.g. sidebar toggle in SplitInboxView). */
  leadingToolbar?: ReactNode;
  /** Optional trailing toolbar controls (e.g. Command Palette button). */
  trailingToolbar?: ReactNode;
  /** Whether Drafts list keyboard shortcuts (J/K/Enter/#/Z) are active. Defaults to true. */
  shortcutsEnabled?: boolean;
}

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
    if (el.closest("[data-draft-id]")) return false;
    return Boolean(el.closest('button, a[href], summary, [role="button"]'));
  } catch {
    return false;
  }
}

export function DraftsView({
  drafts,
  accounts,
  privacyBadge = null,
  aiOffline = false,
  onOpenAiSettings,
  onCompose,
  onResumeDraft,
  onDeleteDraft,
  onResolveConflict,
  onUndoDelete,
  canUndoDelete = false,
  leadingToolbar,
  trailingToolbar,
  shortcutsEnabled = true,
}: DraftsViewProps) {
  const filterSelectId = useId();
  const [filter, setFilter] = useState<DraftOriginFilter>("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const filteredDrafts = useMemo(() => {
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

  const orderedVisibleDrafts = useMemo(
    () => [...pendingAiReplies, ...userDrafts],
    [pendingAiReplies, userDrafts],
  );

  const selectedDraft = useMemo(() => {
    if (orderedVisibleDrafts.length === 0) return null;
    return (
      orderedVisibleDrafts.find((entry) => entry.id === selectedId) ??
      orderedVisibleDrafts[0]
    );
  }, [orderedVisibleDrafts, selectedId]);

  useEffect(() => {
    if (orderedVisibleDrafts.length === 0) {
      if (selectedId !== null) setSelectedId(null);
      return;
    }
    if (!selectedId || !orderedVisibleDrafts.some((entry) => entry.id === selectedId)) {
      setSelectedId(orderedVisibleDrafts[0].id);
    }
  }, [orderedVisibleDrafts, selectedId]);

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

      if (!event.shiftKey && (lower === "j" || event.key === "ArrowDown")) {
        if (orderedVisibleDrafts.length === 0) return;
        event.preventDefault();
        const idx = orderedVisibleDrafts.findIndex((d) => d.id === selectedDraft?.id);
        const nextIdx = idx < 0 ? 0 : Math.min(orderedVisibleDrafts.length - 1, idx + 1);
        setSelectedId(orderedVisibleDrafts[nextIdx].id);
        return;
      }

      if (!event.shiftKey && (lower === "k" || event.key === "ArrowUp")) {
        if (orderedVisibleDrafts.length === 0) return;
        event.preventDefault();
        const idx = orderedVisibleDrafts.findIndex((d) => d.id === selectedDraft?.id);
        const prevIdx = idx < 0 ? 0 : Math.max(0, idx - 1);
        setSelectedId(orderedVisibleDrafts[prevIdx].id);
        return;
      }

      if (!event.shiftKey && event.key === "Enter") {
        if (!selectedDraft) return;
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
        if (!selectedDraft) return;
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
    orderedVisibleDrafts,
    selectedDraft,
    onResumeDraft,
    onDeleteDraft,
    onUndoDelete,
    canUndoDelete,
  ]);

  const renderDraftRow = (entry: LocalDraftListEntry) => {
    const isActive = selectedDraft?.id === entry.id;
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
        onClick={() => setSelectedId(entry.id)}
        onDoubleClick={() => onResumeDraft(entry)}
        onKeyDown={(event) => {
          if (event.key === " ") {
            event.preventDefault();
            setSelectedId(entry.id);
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

  return (
    <div className="drafts-view" data-testid="drafts-view">
      <section className="drafts-list-pane" aria-label="Drafts list pane">
        <div className="drafts-pane-head">
          {leadingToolbar}
          <span className="drafts-pane-title list-title">Drafts</span>
          <span
            className="badge badge-neutral drafts-pane-count tabular"
            data-testid="drafts-list-count"
          >
            {drafts.length}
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
            <option value="ai-drafted">AI-drafted</option>
            <option value="ai-assisted">AI-assisted</option>
            <option value="hand-written">Hand-written</option>
            <option value="scheduled" disabled title="Send later — coming in Phase 3">
              Scheduled (Phase 3)
            </option>
          </select>
        </div>

        <div
          className="drafts-list-scroll"
          role="listbox"
          aria-label="Drafts"
          data-testid="drafts-list-scroll"
        >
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

          {drafts.length === 0 && (
            <div className="drafts-list-empty" data-testid="drafts-list-empty">
              No drafts
            </div>
          )}

          {drafts.length > 0 && orderedVisibleDrafts.length === 0 && (
            <div className="drafts-list-empty" data-testid="drafts-filter-empty">
              <span>No drafts match this filter.</span>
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
        {drafts.length === 0 ? (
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
        ) : !selectedDraft ? (
          <div className="drafts-empty-state" data-testid="drafts-preview-filter-empty">
            <div className="drafts-empty-inner">
              <h2 className="drafts-empty-title">No matching drafts</h2>
              <p className="drafts-empty-copy">
                Try switching the Show filter back to All to see your saved drafts.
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

            {selectedDraft.hasConflict && (
              <div
                className="draft-conflict-panel"
                role="region"
                aria-label="Draft conflict resolution"
                data-testid="draft-conflict-panel"
              >
                <h2 className="draft-conflict-title">
                  <Icon name="warning" size={14} />
                  <span>
                    {selectedDraft.conflictSnapshot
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
                      <span>This version</span>
                      <span className="draft-conflict-version-time">
                        {formatDraftEditedTime(selectedDraft.updatedAt)}
                      </span>
                    </div>
                    <div className="draft-conflict-version-body">
                      {selectedDraft.bodyText.trim() || "(Empty draft)"}
                    </div>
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
                        {selectedDraft.conflictSnapshot?.sourceLabel || "Other window"}
                      </span>
                      <span className="draft-conflict-version-time">
                        {selectedDraft.conflictSnapshot
                          ? formatDraftEditedTime(selectedDraft.conflictSnapshot.updatedAt)
                          : "Open now"}
                      </span>
                    </div>
                    <div className="draft-conflict-version-body">
                      {selectedDraft.conflictSnapshot?.bodyText.trim() ||
                        "This draft is currently open in another window. Choose Keep other version to preserve that copy."}
                    </div>
                    <div>
                      <button
                        type="button"
                        className="draft-btn draft-btn-primary"
                        data-testid="conflict-keep-other"
                        onClick={() => onResolveConflict(selectedDraft, "keep_other")}
                      >
                        Keep other version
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
            )}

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
                <span className="draft-preview-status">
                  {selectedDraft.pendingAiReply
                    ? "Nothing is sent until you review and press Send."
                    : "Saved locally"}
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
      </section>
    </div>
  );
}
