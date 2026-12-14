import { KeyboardHint } from "../shared/KeyboardHint";
import { Icon } from "../shared/Icon";
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type {
  Account,
  Category,
  FetchedThread,
  Message,
  Thread,
} from "../../contracts";
import {
  formatEmailAddress,
  formatSenderShort,
  formatTimestamp,
  getInitials,
  renderSafeEmailBody,
} from "./sanitize";
import "./thread.css";
import "./readerFeedback.css";
import { AttachmentSection } from "./AttachmentSection";
import type { ReplyMode } from "../compose/helpers";

export const ThreadMessageActionContext = createContext<
  ((thread: Thread, message: Message, mode: ReplyMode) => void) | undefined
>(undefined);

export interface ReplySlotContext {
  thread: Thread;
  fetchedThread: FetchedThread;
  defaultActions: ReactNode;
  messages: Message[];
}

export interface ThreadViewProps {
  thread?: FetchedThread | null;
  account?: Account | null;
  category?: Category | null;
  isLoading?: boolean;
  isPreview?: boolean;
  onRetry?: () => void;
  onArchive?: (thread: Thread) => void;
  onReply?: (thread: Thread) => void;
  /** Open a composer targeting this exact message. */
  onMessageAction?: (thread: Thread, message: Message, mode: ReplyMode) => void;
  onToggleStar?: (thread: Thread) => void;
  onToggleUnread?: (thread: Thread) => void;
  /**
   * Slot/callback for embedding the Phase 1F Review-Only AI Reply composer.
   */
  renderReplySlot?: (context: ReplySlotContext) => ReactNode;
}

function defaultExpandedIds(messages: Message[]): Set<string> {
  if (messages.length <= 1) {
    return new Set(messages.map((m) => m.id));
  }
  const expanded = new Set<string>();
  const lastId = messages[messages.length - 1]?.id;
  if (lastId) expanded.add(lastId);
  for (const m of messages) {
    if (m.is_unread) expanded.add(m.id);
  }
  return expanded;
}

export function ThreadView({
  thread,
  account,
  category,
  isLoading = false,
  isPreview = false,
  onRetry,
  onArchive,
  onReply,
  onMessageAction,
  onToggleStar,
  onToggleUnread,
  renderReplySlot,
}: ThreadViewProps) {
  const contextMessageAction = useContext(ThreadMessageActionContext);
  const effectiveMessageAction = onMessageAction ?? contextMessageAction;
  const messages = thread?.messages ?? [];
  const activeThread = thread?.thread ?? null;
  const threadId = activeThread?.id ?? null;

  const [expandedIds, setExpandedIds] = useState<Set<string>>(() =>
    defaultExpandedIds(messages),
  );

  useEffect(() => {
    setExpandedIds(defaultExpandedIds(messages));
  }, [threadId, messages.length]);

  const participants = useMemo(() => {
    if (!activeThread) return [];
    if (activeThread.participants.length > 0) return activeThread.participants;
    const seen = new Map<string, Message["from_addr"]>();
    for (const m of messages) {
      if (!seen.has(m.from_addr.email)) {
        seen.set(m.from_addr.email, m.from_addr);
      }
    }
    return Array.from(seen.values());
  }, [activeThread, messages]);

  if (isLoading) {
    return (
      <section
        className="reader-pane"
        aria-label="Thread Reader"
        aria-busy="true"
      >
        <div className="reader-toolbar" data-tauri-drag-region>
          <div className="toolbar-group">
            <span className="badge badge-neutral">Loading thread…</span>
          </div>
        </div>
        <div className="skeleton-stack" data-testid="thread-loading-skeleton">
          <div className="skeleton-line title" />
          <div className="skeleton-line meta" />
          <div className="skeleton-card" />
          <div className="skeleton-card" />
        </div>
      </section>
    );
  }

  if (!thread || !activeThread) {
    return (
      <section className="reader-pane" aria-label="Thread Reader">
        <div className="reader-toolbar" data-tauri-drag-region />
        <div className="reader-empty" data-testid="thread-empty-state">
          <Icon name="mail" size={20} />
          <h3>No thread selected</h3>
          <p>
            Select a thread or press <KeyboardHint>J</KeyboardHint> /{" "}
            <KeyboardHint>K</KeyboardHint> to navigate, <KeyboardHint>C</KeyboardHint>{" "}
            to compose.
          </p>
        </div>
      </section>
    );
  }

  const toggleMessage = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const allExpanded =
    messages.length > 0 && messages.every((m) => expandedIds.has(m.id));

  const toggleExpandAll = () => {
    if (allExpanded) {
      const last = messages[messages.length - 1];
      setExpandedIds(last ? new Set([last.id]) : new Set());
    } else {
      setExpandedIds(new Set(messages.map((m) => m.id)));
    }
  };

  const confidencePct =
    typeof activeThread.ai_confidence === "number"
      ? Math.round(activeThread.ai_confidence * 100)
      : null;

  const defaultActions = (
    <div className="reader-bottom-actions">
      <button
        type="button"
        className="btn-triage primary"
        onClick={() => onReply?.(activeThread)}
      >
        <span>Reply with AI Draft</span>
        <KeyboardHint>R</KeyboardHint>
      </button>
      <button
        type="button"
        className="btn-triage"
        onClick={() => onArchive?.(activeThread)}
      >
        <span>Archive</span>
        <KeyboardHint>E</KeyboardHint>
      </button>
    </div>
  );
  const replyContent = renderReplySlot
    ? renderReplySlot({
        thread: activeThread,
        fetchedThread: thread,
        defaultActions,
        messages,
      })
    : null;

  const categoryColor = category?.color ?? "var(--accent)";
  const categoryName = category?.name ?? "Uncategorized";
  const accountLabel = account?.display_name ?? account?.email ?? activeThread.account_id;

  return (
    <section className="reader-pane" aria-label="Thread Reader">
      <div className="reader-toolbar" data-tauri-drag-region>
        <div className="toolbar-group">
          <button
            type="button"
            className="btn-triage primary"
            onClick={() => onReply?.(activeThread)}
            title="Reply (R)"
          >
            <span>Reply</span>
            <KeyboardHint>R</KeyboardHint>
          </button>
          <button
            type="button"
            className="btn-triage"
            onClick={() => onArchive?.(activeThread)}
            title="Archive (E)"
          >
            <span>Archive</span>
            <KeyboardHint>E</KeyboardHint>
          </button>
          <button
            type="button"
            className={`btn-triage ${activeThread.is_starred ? "starred" : ""}`}
            onClick={() => onToggleStar?.(activeThread)}
            title="Star / Unstar (S)"
            aria-pressed={activeThread.is_starred}
          >
            <span className="hearth-icon-label">
              <Icon name="star" />
              {activeThread.is_starred ? "Starred" : "Star"}
            </span>
            <KeyboardHint>S</KeyboardHint>
          </button>
          <button
            type="button"
            className="btn-triage"
            onClick={() => onToggleUnread?.(activeThread)}
            title="Toggle Read / Unread (U)"
            aria-pressed={activeThread.is_unread}
          >
            <span>{activeThread.is_unread ? "Mark Read" : "Mark Unread"}</span>
            <KeyboardHint>U</KeyboardHint>
          </button>
        </div>
        <div className="toolbar-group">
          {messages.length > 1 && (
            <button
              type="button"
              className="btn-triage"
              onClick={toggleExpandAll}
            >
              {allExpanded ? "Collapse older" : `Expand all (${messages.length})`}
            </button>
          )}
          <span className="badge badge-neutral">{accountLabel}</span>
        </div>
      </div>

      <div className="reader-scroll" key={threadId}>
        {isPreview && <div className="reader-preview-notice" role="status">
          <span>Preview only · The full conversation could not be loaded.</span>
          {onRetry && <button type="button" className="btn-triage" onClick={onRetry}>Retry</button>}
        </div>}
        <header className="thread-header">
          <div className="thread-subject-row">
            <h1 className="thread-subject-title">
              {activeThread.subject || "(No subject)"}
            </h1>
            {(category || activeThread.category_id || confidencePct !== null) && (
              <div
                className="thread-ai-pill"
                title={
                  activeThread.ai_provider_id
                    ? `AI classification from ${activeThread.ai_provider_id}`
                    : "Category"
                }
              >
                <span
                  className="thread-cat-dot"
                  style={{ background: categoryColor }}
                />
                <span>{categoryName}</span>
                {confidencePct !== null && (
                  <span className="tabular" style={{ color: "var(--text-muted)" }}>
                    {confidencePct}%
                    {activeThread.ai_provider_id
                      ? ` · ${activeThread.ai_provider_id}`
                      : ""}
                  </span>
                )}
              </div>
            )}
          </div>

          <div className="thread-meta-bar">
            {account?.email && <span>Account: {account.email}</span>}
            {account?.email && <span>·</span>}
            <span className="tabular">
              {isPreview ? "Conversation preview" : `${messages.length} message${messages.length === 1 ? "" : "s"}`}
            </span>
            {thread.labels.length > 0 && (
              <>
                <span>·</span>
                <span>
                  {thread.labels.map((l) => l.name).join(", ")}
                </span>
              </>
            )}
          </div>

          {participants.length > 0 && (
            <div className="thread-participants" aria-label="Participants">
              {participants.map((p) => (
                <span key={p.email} className="participant-chip">
                  {formatSenderShort(p)}
                </span>
              ))}
            </div>
          )}
        </header>

        {messages.length === 0 ? (
          <div className="message-card">
            <div className="msg-body">{activeThread.snippet}</div>
          </div>
        ) : (
          messages.map((message) => {
            const isExpanded = expandedIds.has(message.id);
            const safeBody = renderSafeEmailBody(message);
            const toList = message.to_addrs.map(formatEmailAddress).join(", ");
            const ccList = message.cc_addrs.map(formatEmailAddress).join(", ");

            return (
              <article
                key={message.id}
                className={`message-card ${isExpanded ? "" : "collapsed"}`}
                data-message-id={message.id}
              >
                <button
                  type="button"
                  className="msg-head"
                  aria-expanded={isExpanded}
                  onClick={() => toggleMessage(message.id)}
                >
                  <div className="msg-sender">
                    <div className="avatar" aria-hidden="true">
                      {getInitials(message.from_addr)}
                    </div>
                    <div style={{ minWidth: 0 }}>
                      <div className="msg-from-name">
                        {formatSenderShort(message.from_addr)}
                      </div>
                      {isExpanded ? (
                        <div className="msg-from-email">
                          {message.from_addr.email}
                        </div>
                      ) : (
                        <div className="msg-collapsed-preview">
                          {message.snippet || safeBody}
                        </div>
                      )}
                    </div>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: "var(--space-2)" }}>
                    {message.has_attachments && (
                      <span className="badge badge-neutral">Attachment</span>
                    )}
                    <span className="msg-time tabular">
                      {formatTimestamp(message.sent_at)}
                    </span>
                  </div>
                </button>

                {isExpanded && (
                  <>
                    {(toList || ccList) && (
                      <div className="msg-recipients">
                        {toList && <div>To: {toList}</div>}
                        {ccList && <div>Cc: {ccList}</div>}
                      </div>
                    )}
                    <div className="msg-body">{safeBody}</div>
                    {message.has_attachments && (
                      <AttachmentSection message={message} account={account} isPreview={isPreview} />
                    )}
                    {!isPreview && effectiveMessageAction && (
                      <div className="msg-actions" role="group" aria-label={`Actions for message from ${formatSenderShort(message.from_addr)}`}>
                        {([ ["reply", "Reply"], ["replyAll", "Reply All"], ["forward", "Forward"] ] as const).map(([mode, label]) => (
                          <button key={mode} type="button" className="btn-triage" onClick={() => effectiveMessageAction(activeThread, message, mode)}>{label}</button>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </article>
            );
          })
        )}

        {replyContent ?? defaultActions}
      </div>
    </section>
  );
}
