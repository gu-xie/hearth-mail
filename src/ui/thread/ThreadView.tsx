import { KeyboardHint } from "../shared/KeyboardHint";
import { HtmlEmailBody } from "./HtmlEmailBody";
import { hasRenderableHtml } from "./htmlEmail";
import { Icon, type IconName } from "../shared/Icon";
import { startWindowDragOnMouseDown } from "../shared/windowDrag";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import type {
  Account,
  Category,
  FetchedThread,
  Message,
  PrivacyBadge,
  PrivacyScope,
  Thread,
} from "../../contracts";
import {
  buildCollapsedMessagePreview,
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
  subCategory?: Category | null;
  isLoading?: boolean;
  isPreview?: boolean;
  onRetry?: () => void;
  onArchive?: (thread: Thread) => void;
  onTrash?: (thread: Thread) => void;
  onMarkSpam?: (thread: Thread) => void;
  onUnmarkSpam?: (thread: Thread) => void;
  onReply?: (thread: Thread) => void;
  onReplyAll?: (thread: Thread) => void;
  onForward?: (thread: Thread) => void;
  onPopout?: (thread: Thread) => void;
  /** Open a composer targeting this exact message. */
  onMessageAction?: (thread: Thread, message: Message, mode: ReplyMode) => void;
  onToggleStar?: (thread: Thread) => void;
  onToggleUnread?: (thread: Thread) => void;
  /** Optional control(s) folded into the leading edge of the unified 44px toolbar. */
  leadingToolbar?: ReactNode;
  /** Optional moment-of-action privacy indicator shown inside the AI category chip. */
  aiPrivacyBadge?: PrivacyBadge | null;
  /** Whether this thread is quarantined in Spam (shows Not Spam action & blocks remote images). */
  isSpam?: boolean;
  /** Whether remote images in HTML emails load automatically (default `true`). */
  loadRemoteImagesByDefault?: boolean;
  /**
   * Slot/callback for embedding the Phase 1F Review-Only AI Reply composer.
   */
  renderReplySlot?: (context: ReplySlotContext) => ReactNode;
}

const MESSAGE_ACTIONS: ReadonlyArray<readonly [ReplyMode, string, IconName]> = [
  ["reply", "Reply", "reply"],
  ["replyAll", "Reply All", "replyAll"],
  ["forward", "Forward", "forwardMail"],
];

function privacyScopeClass(
  scope: PrivacyScope,
  _host?: string | null,
): string {
  switch (scope) {
    case "on_this_mac":
      return "scope-mac";
    case "on_your_network":
      return "scope-lan";
    case "external_host":
      return "scope-cloud";
  }
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as HTMLElement;
  if (typeof el.tagName === "string") {
    const tag = el.tagName.toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select") {
      return true;
    }
  }
  if (el.isContentEditable) return true;
  if (typeof el.getAttribute === "function") {
    const ce = el.getAttribute("contenteditable");
    if (ce === "" || ce === "true" || ce === "plaintext-only") {
      return true;
    }
  }
  if (typeof el.closest === "function") {
    if (
      el.closest(
        'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]',
      )
    ) {
      return true;
    }
  }
  return false;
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
  subCategory = null,
  isLoading = false,
  isPreview = false,
  onRetry,
  onArchive,
  onTrash,
  onMarkSpam,
  onUnmarkSpam,
  onReply,
  onReplyAll,
  onForward,
  onPopout,
  onMessageAction,
  onToggleStar,
  onToggleUnread,
  leadingToolbar,
  aiPrivacyBadge,
  isSpam = false,
  loadRemoteImagesByDefault = true,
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
  const [activeMessageId, setActiveMessageId] = useState<string | null>(null);
  const msgHeadRefs = useRef(new Map<string, HTMLButtonElement>());

  useEffect(() => {
    setExpandedIds(defaultExpandedIds(messages));
    setActiveMessageId(null);
  }, [threadId, messages.length]);

  const toggleMessage = useCallback((id: string) => {
    setActiveMessageId(id);
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }, []);

  const allExpanded =
    messages.length > 0 && messages.every((m) => expandedIds.has(m.id));

  const toggleExpandAll = useCallback(() => {
    if (messages.length === 0) return;
    setExpandedIds((prev) => {
      const currentlyAllExpanded = messages.every((m) => prev.has(m.id));
      if (currentlyAllExpanded) {
        const last = messages[messages.length - 1];
        return last ? new Set([last.id]) : new Set();
      }
      return new Set(messages.map((m) => m.id));
    });
  }, [messages]);

  const focusMessageHeader = useCallback((index: number) => {
    const target = messages[index];
    if (!target) return;
    setActiveMessageId(target.id);
    const btn = msgHeadRefs.current.get(target.id);
    btn?.focus();
  }, [messages]);

  const handleReaderKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) {
        return;
      }
      if (
        isEditableTarget(event.target) ||
        isEditableTarget(typeof document !== "undefined" ? document.activeElement : null)
      ) {
        return;
      }
      if (messages.length === 0) return;

      const lower = event.key.toLowerCase();
      if (event.key === "O" || (lower === "o" && event.shiftKey)) {
        event.preventDefault();
        event.stopPropagation();
        toggleExpandAll();
        return;
      }

      if (lower === "o" && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        const targetEl = event.target as HTMLElement | null;
        const activeEl =
          typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
        const focusedCard =
          targetEl?.closest?.<HTMLElement>("[data-message-id]") ??
          activeEl?.closest?.<HTMLElement>("[data-message-id]");
        const focusedId = focusedCard?.getAttribute("data-message-id");

        let targetId: string | undefined;
        if (focusedId && messages.some((m) => m.id === focusedId)) {
          targetId = focusedId;
        } else if (activeMessageId && messages.some((m) => m.id === activeMessageId)) {
          targetId = activeMessageId;
        } else {
          for (let i = messages.length - 1; i >= 0; i -= 1) {
            if (!expandedIds.has(messages[i].id)) {
              targetId = messages[i].id;
              break;
            }
          }
          if (!targetId) {
            targetId = messages[messages.length - 1]?.id;
          }
        }
        if (targetId) {
          toggleMessage(targetId);
        }
      }
    },
    [activeMessageId, expandedIds, messages, toggleExpandAll, toggleMessage],
  );

  const handleMessageListKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) {
        return;
      }
      if (
        isEditableTarget(event.target) ||
        isEditableTarget(typeof document !== "undefined" ? document.activeElement : null)
      ) {
        return;
      }
      if (messages.length <= 1) return;

      const targetEl = event.target as HTMLElement | null;
      const card = targetEl?.closest?.<HTMLElement>("[data-message-id]");
      const cardId = card?.getAttribute("data-message-id");
      const currentIndex = cardId ? messages.findIndex((m) => m.id === cardId) : -1;
      if (currentIndex === -1) return;

      const isOnHead = Boolean(targetEl?.closest?.(".msg-head"));
      if (messages.length <= 1 || !isOnHead) return;

      if (event.key === "ArrowDown") {
        event.preventDefault();
        event.stopPropagation();
        const nextIndex = Math.min(currentIndex + 1, messages.length - 1);
        focusMessageHeader(nextIndex);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        const prevIndex = Math.max(currentIndex - 1, 0);
        focusMessageHeader(prevIndex);
      } else if (event.key === "Home") {
        event.preventDefault();
        event.stopPropagation();
        focusMessageHeader(0);
      } else if (event.key === "End") {
        event.preventDefault();
        event.stopPropagation();
        focusMessageHeader(messages.length - 1);
      }
    },
    [focusMessageHeader, messages],
  );

  const handleMessageHeadKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>, messageId: string) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) {
        return;
      }
      if (event.key === "Enter" || event.key === " " || event.key === "Spacebar") {
        event.preventDefault();
        event.stopPropagation();
        toggleMessage(messageId);
      }
    },
    [toggleMessage],
  );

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
        <div
          className="reader-toolbar"
          data-tauri-drag-region
          onMouseDown={startWindowDragOnMouseDown}
        >
          <div className="toolbar-group" data-tauri-drag-region>
            {leadingToolbar && (
              <>
                <div className="toolbar-leading">{leadingToolbar}</div>
                <span className="toolbar-divider" aria-hidden="true" />
              </>
            )}
            <span
              className="badge badge-neutral reader-status-pill"
              data-tauri-drag-region
            >
              Loading thread…
            </span>
          </div>
        </div>
        <div className="reader-scroll">
          <div className="reader-measure">
            <div className="skeleton-stack" data-testid="thread-loading-skeleton">
              <div className="skeleton-header">
                <div className="skeleton-line title" />
                <div className="skeleton-line meta" />
                <div className="skeleton-chips">
                  <div className="skeleton-chip" />
                  <div className="skeleton-chip" />
                </div>
              </div>
              <div className="skeleton-card">
                <div className="skeleton-card-head">
                  <div className="skeleton-avatar" />
                  <div className="skeleton-line short" />
                </div>
                <div className="skeleton-line" />
                <div className="skeleton-line medium" />
              </div>
              <div className="skeleton-card">
                <div className="skeleton-card-head">
                  <div className="skeleton-avatar" />
                  <div className="skeleton-line short" />
                </div>
                <div className="skeleton-line" />
                <div className="skeleton-line medium" />
                <div className="skeleton-line short" />
              </div>
            </div>
          </div>
        </div>
      </section>
    );
  }

  if (!thread || !activeThread) {
    return (
      <section className="reader-pane" aria-label="Thread Reader">
        <div
          className="reader-toolbar"
          data-tauri-drag-region
          onMouseDown={startWindowDragOnMouseDown}
        >
          {leadingToolbar && <div className="toolbar-leading">{leadingToolbar}</div>}
        </div>
        <div className="reader-empty" data-testid="thread-empty-state">
          <Icon name="mail" size={20} />
          <h3>No thread selected</h3>
          <p>
            Select a conversation or press <KeyboardHint>J</KeyboardHint> /{" "}
            <KeyboardHint>K</KeyboardHint> to navigate, <KeyboardHint>C</KeyboardHint>{" "}
            to compose.
          </p>
        </div>
      </section>
    );
  }

  const defaultActions: ReactNode = null;
  const replyContent = renderReplySlot
    ? renderReplySlot({
        thread: activeThread,
        fetchedThread: thread,
        defaultActions,
        messages,
      })
    : null;

  const isSpamThread =
    isSpam ||
    activeThread.category_id === "cat-spam" ||
    activeThread.category_id === "spam" ||
    Boolean(activeThread.label_ids?.includes("SPAM"));
  const categoryColor = category?.color ?? (isSpamThread ? "var(--red)" : "var(--accent)");
  const categoryName =
    category && subCategory
      ? `${category.name} · ${subCategory.name}`
      : (category?.name ?? (isSpamThread ? "Spam" : "Uncategorized"));
  const showNeedsReplyChip = !isSpamThread && Boolean(activeThread.needs_reply);
  const hasSecondaryToolbar = messages.length > 1 || Boolean(onPopout);
  const aiPillBaseTitle = activeThread.ai_provider_id
    ? `AI classification from ${activeThread.ai_provider_id}`
    : "Category";
  const aiPillTitle = aiPrivacyBadge
    ? `${aiPillBaseTitle} · ${aiPrivacyBadge.label}`
    : aiPillBaseTitle;

  return (
    <section
      className="reader-pane"
      aria-label="Thread Reader"
      onKeyDown={handleReaderKeyDown}
    >
      <div
        className="reader-toolbar"
        data-tauri-drag-region
        onMouseDown={startWindowDragOnMouseDown}
      >
        <div className="toolbar-group toolbar-group-primary" data-tauri-drag-region>
          {leadingToolbar && (
            <>
              <div className="toolbar-leading">{leadingToolbar}</div>
              <span className="toolbar-divider" aria-hidden="true" />
            </>
          )}
          <button
            type="button"
            className="btn-triage primary toolbar-btn"
            onClick={() => onReply?.(activeThread)}
            title="Reply (R)"
            aria-label="Reply"
          >
            <Icon name="reply" />
            <span className="toolbar-btn-label">Reply</span>
            <KeyboardHint>R</KeyboardHint>
          </button>
          {onReplyAll && (
            <button
              type="button"
              className="btn-triage toolbar-btn"
              onClick={() => onReplyAll(activeThread)}
              title="Reply All (A)"
              aria-label="Reply All"
            >
              <Icon name="replyAll" />
              <span className="toolbar-btn-label">Reply All</span>
              <KeyboardHint>A</KeyboardHint>
            </button>
          )}
          {onForward && (
            <button
              type="button"
              className="btn-triage toolbar-btn"
              onClick={() => onForward(activeThread)}
              title="Forward (F)"
              aria-label="Forward"
            >
              <Icon name="forwardMail" />
              <span className="toolbar-btn-label">Forward</span>
              <KeyboardHint>F</KeyboardHint>
            </button>
          )}
          <span className="toolbar-divider" aria-hidden="true" />
          <button
            type="button"
            className="btn-triage toolbar-btn"
            onClick={() => onArchive?.(activeThread)}
            title={activeThread.is_archived ? "Move to Inbox (E)" : "Archive (E)"}
            aria-label={activeThread.is_archived ? "Move to Inbox" : "Archive"}
          >
            <Icon name="archive" />
            <span className="toolbar-btn-label">
              {activeThread.is_archived ? "Move to Inbox" : "Archive"}
            </span>
            <KeyboardHint>E</KeyboardHint>
          </button>
          {isSpam && onUnmarkSpam && (
            <button
              type="button"
              className="btn-triage primary toolbar-btn"
              onClick={() => onUnmarkSpam(activeThread)}
              title="Move out of Spam to Inbox"
              aria-label="Not Spam"
            >
              <Icon name="shield" />
              <span className="toolbar-btn-label">Not Spam</span>
            </button>
          )}
          {!isSpam && onMarkSpam && (
            <button
              type="button"
              className="btn-triage toolbar-btn danger"
              onClick={() => onMarkSpam(activeThread)}
              title="Report Spam"
              aria-label="Report Spam"
            >
              <Icon name="shield" />
              <span className="toolbar-btn-label">Spam</span>
            </button>
          )}
          {onTrash && (
            <button
              type="button"
              className="btn-triage toolbar-btn danger"
              onClick={() => onTrash(activeThread)}
              title="Trash (Delete / D)"
              aria-label="Trash"
            >
              <Icon name="trash" />
              <span className="toolbar-btn-label">Trash</span>
              <KeyboardHint>D</KeyboardHint>
            </button>
          )}
          <button
            type="button"
            className={`btn-triage toolbar-btn ${activeThread.is_starred ? "starred" : ""}`}
            onClick={() => onToggleStar?.(activeThread)}
            title={activeThread.is_starred ? "Unstar (S)" : "Star (S)"}
            aria-label={activeThread.is_starred ? "Starred" : "Star"}
            aria-pressed={activeThread.is_starred}
          >
            <Icon name="star" />
            <span className="toolbar-btn-label">
              {activeThread.is_starred ? "Starred" : "Star"}
            </span>
            <KeyboardHint>S</KeyboardHint>
          </button>
          <button
            type="button"
            className="btn-triage toolbar-btn"
            onClick={() => onToggleUnread?.(activeThread)}
            title="Toggle Read / Unread (U)"
            aria-label={activeThread.is_unread ? "Mark Read" : "Mark Unread"}
            aria-pressed={activeThread.is_unread}
          >
            <Icon name="mail" />
            <span className="toolbar-btn-label">
              {activeThread.is_unread ? "Mark Read" : "Mark Unread"}
            </span>
            <KeyboardHint>U</KeyboardHint>
          </button>
        </div>
        {hasSecondaryToolbar && (
          <div className="toolbar-group toolbar-group-secondary" data-tauri-drag-region>
            {messages.length > 1 && (
              <button
                type="button"
                className="btn-triage toolbar-btn"
                onClick={toggleExpandAll}
                title={
                  allExpanded
                    ? "Collapse older messages (Shift+O)"
                    : "Expand all messages (Shift+O)"
                }
              >
                <Icon name={allExpanded ? "chevronDown" : "chevronRight"} />
                <span>{allExpanded ? "Collapse older" : `Expand all (${messages.length})`}</span>
              </button>
            )}
            {onPopout && (
              <button
                type="button"
                className="btn-triage btn-triage-icon"
                onClick={() => onPopout(activeThread)}
                title="Open in new window"
                aria-label="Open thread in new window"
              >
                <Icon name="popout" />
              </button>
            )}
          </div>
        )}
      </div>

      <div className="reader-scroll">
        <div className="reader-measure reader-thread-enter" key={threadId}>
          {isSpam && (
            <div className="reader-preview-notice" role="status" data-testid="spam-quarantine-banner">
              <span className="reader-preview-copy">
                <Icon name="shield" />
                <span>Quarantined in Spam · Remote images are blocked for your safety.</span>
              </span>
              {onUnmarkSpam && (
                <button
                  type="button"
                  className="btn-triage"
                  onClick={() => onUnmarkSpam(activeThread)}
                >
                  Not Spam
                </button>
              )}
            </div>
          )}
          {isPreview && (
            <div className="reader-preview-notice" role="status">
              <span className="reader-preview-copy">
                <Icon name="warning" />
                <span>Preview only · The full conversation could not be loaded.</span>
              </span>
              {onRetry && (
                <button type="button" className="btn-triage" onClick={onRetry}>
                  Retry
                </button>
              )}
            </div>
          )}
          <header className="thread-header">
            <div className="thread-subject-row">
              <h1 className="thread-subject-title">
                {activeThread.subject || "(No subject)"}
              </h1>
              {(category || activeThread.category_id || isSpamThread) && (
                <div className="thread-ai-pill" title={aiPillTitle}>
                  <span
                    className="thread-cat-dot"
                    style={{ background: categoryColor }}
                    aria-hidden="true"
                  />
                  <span>{categoryName}</span>
                  {aiPrivacyBadge && (
                    <span
                      className={`thread-privacy-indicator ${privacyScopeClass(aiPrivacyBadge.scope, aiPrivacyBadge.host)}`}
                      data-privacy-scope={aiPrivacyBadge.scope}
                      title={aiPrivacyBadge.label}
                      aria-label={aiPrivacyBadge.label}
                    >
                      <span className="thread-privacy-dot" aria-hidden="true" />
                    </span>
                  )}
                </div>
              )}
              {showNeedsReplyChip && (
                <span className="thread-ai-pill needs-reply-pill" data-testid="reader-needs-reply-badge">
                  Needs Reply
                </span>
              )}
            </div>

            <div className="thread-meta-bar">
              <span className="tabular">
                {isPreview
                  ? "Conversation preview"
                  : `${messages.length} message${messages.length === 1 ? "" : "s"}`}
              </span>
              {thread.labels.length > 0 && (
                <>
                  <span className="thread-meta-sep" aria-hidden="true">·</span>
                  <span>{thread.labels.map((l) => l.name).join(", ")}</span>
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
            <div className="reader-messages" onKeyDown={handleMessageListKeyDown}>
              {messages.map((message, index) => {
                const isExpanded = expandedIds.has(message.id);
                const useHtmlBody = hasRenderableHtml(message.body_html);
                const safeBody = !useHtmlBody ? renderSafeEmailBody(message) : "";
                const collapsedPreview = !isExpanded
                  ? buildCollapsedMessagePreview(message)
                  : "";
                const toList = message.to_addrs.map(formatEmailAddress).join(", ");
                const ccList = message.cc_addrs.map(formatEmailAddress).join(", ");

                return (
                  <article
                    key={message.id}
                    className={`message-card ${isExpanded ? "expanded" : "collapsed"}`}
                    data-message-id={message.id}
                  >
                    <button
                      ref={(node) => {
                        if (node) {
                          msgHeadRefs.current.set(message.id, node);
                        } else {
                          msgHeadRefs.current.delete(message.id);
                        }
                      }}
                      type="button"
                      className="msg-head"
                      aria-expanded={isExpanded}
                      onFocus={() => setActiveMessageId(message.id)}
                      onClick={() => toggleMessage(message.id)}
                      onKeyDown={(event) => handleMessageHeadKeyDown(event, message.id)}
                    >
                      <div className="msg-sender">
                        <div className="avatar" aria-hidden="true">
                          {getInitials(message.from_addr)}
                        </div>
                        <div className="msg-sender-meta">
                          <div className="msg-from-name">
                            {formatSenderShort(message.from_addr)}
                          </div>
                          {isExpanded ? (
                            <div className="msg-from-email">
                              {message.from_addr.email}
                            </div>
                          ) : (
                            <div className="msg-collapsed-preview">
                              {collapsedPreview}
                            </div>
                          )}
                        </div>
                      </div>
                      <div className="msg-head-trailing">
                        {message.has_attachments && (
                          <span className="badge badge-neutral msg-attachment-chip">
                            <Icon name="paperclip" />
                            <span>Attachment</span>
                          </span>
                        )}
                        <span className="msg-time tabular">
                          {formatTimestamp(message.sent_at)}
                        </span>
                        <span className="msg-chevron" aria-hidden="true">
                          <Icon name="chevronRight" />
                        </span>
                      </div>
                    </button>

                    {isExpanded && (
                      <div className="msg-content">
                        {(toList || ccList) && (
                          <div className="msg-recipients">
                            {toList && (
                              <div className="msg-recipient-line">
                                <span className="msg-recipient-label">To</span>
                                <span>{toList}</span>
                              </div>
                            )}
                            {ccList && (
                              <div className="msg-recipient-line">
                                <span className="msg-recipient-label">Cc</span>
                                <span>{ccList}</span>
                              </div>
                            )}
                          </div>
                        )}
                        {useHtmlBody && message.body_html ? (
                          <HtmlEmailBody
                            html={message.body_html}
                            threadId={isPreview ? undefined : message.thread_id}
                            messageId={isPreview ? undefined : message.id}
                            loadRemoteImagesByDefault={loadRemoteImagesByDefault}
                          />
                        ) : (
                          <div className="msg-body">{safeBody}</div>
                        )}
                        {message.has_attachments && (
                          <AttachmentSection
                            message={message}
                            account={account}
                            isPreview={isPreview}
                          />
                        )}
                        {!isPreview &&
                          effectiveMessageAction &&
                          messages.length > 1 &&
                          index < messages.length - 1 && (
                          <div
                            className="msg-actions"
                            role="group"
                            aria-label={`Actions for message from ${formatSenderShort(message.from_addr)}`}
                          >
                            {MESSAGE_ACTIONS.map(([mode, label, icon]) => (
                              <button
                                key={mode}
                                type="button"
                                className="btn-triage"
                                onClick={() =>
                                  effectiveMessageAction(activeThread, message, mode)
                                }
                              >
                                <Icon name={icon} />
                                <span>{label}</span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}

          {replyContent ?? defaultActions}
        </div>
      </div>
    </section>
  );
}
