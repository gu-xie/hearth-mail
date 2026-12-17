import { Icon } from "../shared/Icon";
import type { QuickReplySuggestion, ThreadSummaryResponse } from "../../contracts";
import "./threadSummary.css";

export interface ThreadSummaryCardProps {
  summary: ThreadSummaryResponse | null;
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
  onDismiss: () => void;
  onUseQuickReply?: (suggestion: QuickReplySuggestion) => void;
}

export function ThreadSummaryCard({
  summary,
  loading,
  error,
  onRefresh,
  onDismiss,
  onUseQuickReply,
}: ThreadSummaryCardProps) {
  return (
    <section
      className="thread-summary-card"
      aria-label="Thread summary"
      aria-busy={loading}
      data-testid="thread-summary-card"
    >
      <div className="thread-summary-head">
        <span className="thread-summary-title">
          <Icon name="sparkle" size={14} />
          <span>Summary</span>
          {summary && (
            <span
              className="thread-summary-badge"
              data-privacy-scope={summary.privacy_badge.scope}
              title={summary.privacy_badge.label}
            >
              {summary.privacy_badge.label}
            </span>
          )}
        </span>
        <div className="thread-summary-head-actions">
          <button
            type="button"
            className="thread-summary-icon-btn"
            disabled={loading}
            onClick={onRefresh}
            title="Regenerate summary"
            aria-label="Regenerate summary"
          >
            <Icon name="refresh" size={14} />
          </button>
          <button
            type="button"
            className="thread-summary-icon-btn"
            onClick={onDismiss}
            title="Dismiss summary"
            aria-label="Dismiss summary"
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      </div>

      {loading && !summary && (
        <div className="thread-summary-loading" role="status">
          <span className="thread-summary-skel hearth-skeleton-bar" />
          <span className="thread-summary-skel short hearth-skeleton-bar" />
        </div>
      )}

      {error && (
        <div className="thread-summary-error" role="alert">
          <span>{error}</span>
          <button type="button" className="btn-triage" onClick={onRefresh}>
            Retry
          </button>
        </div>
      )}

      {summary && (
        <div className="thread-summary-body">
          <p className="thread-summary-tldr" data-testid="thread-summary-tldr">
            {summary.summary}
          </p>

          {summary.key_points.length > 0 && (
            <ul className="thread-summary-list" aria-label="Key points">
              {summary.key_points.map((point, idx) => (
                <li key={idx}>{point}</li>
              ))}
            </ul>
          )}

          {summary.action_items.length > 0 && (
            <div className="thread-summary-actions-box" data-testid="thread-summary-action-items">
              <div className="thread-summary-subhead">Action items</div>
              <ul className="thread-summary-list">
                {summary.action_items.map((item, idx) => (
                  <li key={idx}>{item}</li>
                ))}
              </ul>
            </div>
          )}

          {summary.quick_replies.length > 0 && onUseQuickReply && (
            <div className="thread-summary-replies" data-testid="thread-summary-quick-replies">
              <div className="thread-summary-subhead">Quick reply drafts (review before sending)</div>
              <div className="thread-summary-reply-chips">
                {summary.quick_replies.map((reply, idx) => (
                  <button
                    key={idx}
                    type="button"
                    className="thread-summary-reply-chip"
                    title={reply.body}
                    onClick={() => onUseQuickReply(reply)}
                  >
                    <Icon name="reply" size={12} />
                    <span>{reply.label}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="thread-summary-meta tabular">
            <span>{summary.model}</span>
            <span aria-hidden="true">·</span>
            <span>{summary.cached ? "Cached" : `${summary.latency_ms} ms`}</span>
          </div>
        </div>
      )}
    </section>
  );
}
