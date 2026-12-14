import type { DraftRequest, DraftResponse, PrivacyBadge } from "../../contracts/types";

export function DraftRequestPreview({ request, badge, onConfirm, onCancel }: {
  request: DraftRequest;
  badge: PrivacyBadge | null;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return <section className="ai-draft-review" aria-label="AI request preview">
    <strong>Review what will be sent to the AI</strong>
    <p>Configured destination: {badge ? `${badge.label}${badge.host ? ` (${badge.host})` : ""}` : "Unknown"}</p>
    <p>Account ID: {request.account_id || "none"} · Thread ID: {request.thread_id || "none"} · Tone: {request.tone}</p>
    <div>Prompt:<pre>{request.prompt}</pre></div>
    <div>Thread context / current text:<pre>{request.thread_context || "(none)"}</pre></div>
    <div className="ai-draft-actions">
      <button type="button" className="btn-triage primary" onClick={onConfirm}>Generate draft</button>
      <button type="button" className="btn-triage" onClick={onCancel}>Cancel</button>
    </div>
  </section>;
}

export function DraftSuggestion({ response, onInsert, onReplace, onDismiss }: {
  response: DraftResponse;
  onInsert: () => void;
  onReplace: () => void;
  onDismiss: () => void;
}) {
  return <section className="ai-draft-review" aria-label="AI suggestion">
    <strong>AI suggestion</strong>
    {response.subject_suggestion && <p>Suggested subject: {response.subject_suggestion}</p>}
    <pre>{response.body_text}</pre>
    <div className="ai-draft-actions">
      <button type="button" className="btn-triage" onClick={onInsert}>Insert</button>
      <button type="button" className="btn-triage" onClick={onReplace}>Replace</button>
      <button type="button" className="btn-triage" onClick={onDismiss}>Dismiss</button>
    </div>
  </section>;
}
