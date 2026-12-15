import type { DraftRequest, DraftResponse, PrivacyBadge } from "../../contracts/types";
import { Icon } from "../shared/Icon";
import { PrivacyBadgePill } from "./PrivacyBadgePill";

function formatDraftActionLabel(
  replyMode?: DraftRequest["reply_mode"],
): string {
  switch (replyMode) {
    case "reply_all":
      return "Reply All";
    case "forward":
      return "Forward";
    case "reply":
    default:
      return "Reply";
  }
}

export function DraftRequestPreview({ request, badge, onConfirm, onCancel }: {
  request: DraftRequest;
  badge: PrivacyBadge | null;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const isLocalInference = Boolean(
    badge && !badge.is_cloud && badge.scope !== "external_host",
  );
  const displayBadge =
    badge && isLocalInference ? { ...badge, host: "" } : badge;
  const destinationLabel = displayBadge
    ? `${displayBadge.label}${displayBadge.host && !displayBadge.label.includes(displayBadge.host) ? ` (${displayBadge.host})` : ""}`
    : "Unknown";
  const payloadChars =
    request.prompt.length + (request.thread_context?.length ?? 0);
  const actionLabel = formatDraftActionLabel(request.reply_mode);
  const fromDisplay = request.self_address?.trim() || "(account default)";
  const toDisplay =
    request.to && request.to.length > 0 ? request.to.join(", ") : "(none)";
  const ccDisplay =
    request.cc && request.cc.length > 0 ? request.cc.join(", ") : "(none)";
  const subjectDisplay = request.subject?.trim() || "(none)";

  return (
    <section
      className="ai-draft-review ai-draft-preview-card"
      aria-label="AI request preview"
    >
      <div className="ai-draft-review-header">
        <div className="ai-draft-review-heading">
          <Icon name="shield" size={14} />
          <strong className="ai-draft-review-title">
            Review what will be sent to the AI
          </strong>
        </div>
        {displayBadge && <PrivacyBadgePill badge={displayBadge} />}
      </div>

      <div className="ai-draft-review-meta">
        <p className="ai-draft-review-destination">
          <span className="ai-draft-review-key">Configured destination: </span>
          <span className="ai-draft-review-val type-mono">{destinationLabel}</span>
        </p>
        <p className="ai-draft-review-spec tabular">
          Account ID: {request.account_id || "none"} · Thread ID:{" "}
          {request.thread_id || "none"} · Tone: {request.tone} ·{" "}
          {payloadChars} chars
        </p>
        <dl className="ai-draft-review-context">
          <div className="ai-draft-review-context-row">
            <dt className="ai-draft-review-key">Action:</dt>
            <dd className="ai-draft-review-val">{actionLabel}</dd>
          </div>
          <div className="ai-draft-review-context-row">
            <dt className="ai-draft-review-key">From:</dt>
            <dd className="ai-draft-review-val type-mono">{fromDisplay}</dd>
          </div>
          <div className="ai-draft-review-context-row">
            <dt className="ai-draft-review-key">To:</dt>
            <dd className="ai-draft-review-val type-mono">{toDisplay}</dd>
          </div>
          <div className="ai-draft-review-context-row">
            <dt className="ai-draft-review-key">Cc:</dt>
            <dd className="ai-draft-review-val type-mono">{ccDisplay}</dd>
          </div>
          <div className="ai-draft-review-context-row">
            <dt className="ai-draft-review-key">Subject:</dt>
            <dd className="ai-draft-review-val">{subjectDisplay}</dd>
          </div>
        </dl>
      </div>

      <div className="ai-draft-payload-grid">
        <div className="ai-draft-payload-block">
          <span className="ai-draft-payload-label type-caps">Prompt</span>
          <pre className="ai-draft-payload-pre">{request.prompt}</pre>
        </div>
        <div className="ai-draft-payload-block">
          <span className="ai-draft-payload-label type-caps">
            Thread context / current text
          </span>
          <pre className="ai-draft-payload-pre">
            {request.thread_context || "(none)"}
          </pre>
        </div>
      </div>

      <div className="ai-draft-review-footer">
        <span className="ai-draft-review-note">
          Review-only draft — never auto-sent
        </span>
        <div className="ai-draft-actions">
          <button type="button" className="btn-triage" onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className="btn-triage primary"
            onClick={onConfirm}
          >
            <Icon name="sparkle" size={14} />
            <span>Generate draft</span>
          </button>
        </div>
      </div>
    </section>
  );
}

export function DraftSuggestion({ response, onInsert, onReplace, onDismiss }: {
  response: DraftResponse;
  onInsert: () => void;
  onReplace: () => void;
  onDismiss: () => void;
}) {
  return (
    <section
      className="ai-draft-review ai-draft-suggestion-card"
      aria-label="AI suggestion"
    >
      <div className="ai-draft-review-header">
        <div className="ai-draft-review-heading">
          <Icon name="sparkle" size={14} />
          <strong className="ai-draft-review-title">AI suggestion</strong>
        </div>
        <span className="ai-draft-meta tabular">
          {response.provider_id} · {response.model} · {response.latency_ms}ms
        </span>
      </div>

      {response.subject_suggestion && (
        <p className="ai-draft-suggestion-subject">
          <span className="ai-draft-review-key">Suggested subject: </span>
          <strong>{response.subject_suggestion}</strong>
        </p>
      )}

      <pre className="ai-draft-payload-pre ai-draft-suggestion-body">
        {response.body_text}
      </pre>

      <div className="ai-draft-review-footer">
        <span className="ai-draft-review-note">
          Apply to editor before reviewing &amp; sending
        </span>
        <div className="ai-draft-actions">
          <button type="button" className="btn-triage" onClick={onDismiss}>
            Dismiss
          </button>
          <button type="button" className="btn-triage" onClick={onInsert}>
            Insert
          </button>
          <button
            type="button"
            className="btn-triage primary"
            onClick={onReplace}
          >
            Replace
          </button>
        </div>
      </div>
    </section>
  );
}
