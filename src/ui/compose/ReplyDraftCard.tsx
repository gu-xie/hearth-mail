import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import { useState, type KeyboardEvent } from "react";
import { hearthApi } from "../../contracts/commands";
import type {
  DraftRequest,
  DraftResponse,
  DraftTone,
  EmailAddress,
  PrivacyBadge,
  SendMessageRequest,
  SendResult,
} from "../../contracts/types";
import {
  AI_DRAFT_REVIEW_BANNER,
  DEFAULT_DRAFT_TONE,
  DRAFT_TONES,
  buildDraftRequest,
  deriveReplySubject,
  executeExplicitSend,
  formatEmailAddresses,
  validateReplySend,
} from "./helpers";
import { PrivacyBadgePill } from "./PrivacyBadgePill";
import "./compose.css";

export interface ReplyDraftCardProps {
  accountId: string;
  accountEmail?: string;
  threadId: string;
  subject: string;
  to: EmailAddress[];
  cc?: EmailAddress[];
  inReplyToMessageId?: string | null;
  threadContext?: string | null;
  initialBody?: string;
  initialTone?: DraftTone;
  initialDraftResponse?: DraftResponse | null;
  privacyBadge?: PrivacyBadge | null;
  onGenerateDraft?: (req: DraftRequest) => Promise<DraftResponse>;
  onSend?: (req: SendMessageRequest) => Promise<SendResult | void>;
  onDiscard?: () => void;
  onSent?: (result: SendResult | void) => void;
}

export function ReplyDraftCard({
  accountId,
  accountEmail,
  threadId,
  subject,
  to,
  cc = [],
  inReplyToMessageId = null,
  threadContext = null,
  initialBody = "",
  initialTone = DEFAULT_DRAFT_TONE,
  initialDraftResponse = null,
  privacyBadge = null,
  onGenerateDraft = hearthApi.generateDraft,
  onSend = hearthApi.sendMessage,
  onDiscard,
  onSent,
}: ReplyDraftCardProps) {
  const [tone, setTone] = useState<DraftTone>(initialTone);
  const [instruction, setInstruction] = useState("");
  const [bodyText, setBodyText] = useState(
    initialBody || initialDraftResponse?.body_text || "",
  );
  const [draftResponse, setDraftResponse] = useState<DraftResponse | null>(
    initialDraftResponse,
  );
  const [isGenerating, setIsGenerating] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const [awaitingConfirm, setAwaitingConfirm] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const validationErrors = validateReplySend({
    accountId,
    to,
    bodyText,
  });
  const canSend =
    validationErrors.length === 0 && !isSending && !isGenerating;

  async function handleGenerateDraft() {
    setErrorMsg(null);
    setAwaitingConfirm(false);
    setIsGenerating(true);
    try {
      const req = buildDraftRequest({
        accountId,
        threadId,
        prompt:
          instruction.trim() ||
          `Draft a ${tone} reply to "${subject}".`,
        threadContext,
        tone,
      });
      // HARD RULE #1: Generating a draft NEVER sends email.
      const resp = await onGenerateDraft(req);
      setDraftResponse(resp);
      setBodyText(resp.body_text);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Failed to generate AI draft.",
      );
    } finally {
      setIsGenerating(false);
    }
  }

  async function handleExplicitSendClick() {
    const errors = validateReplySend({ accountId, to, bodyText });
    if (errors.length > 0) {
      setErrorMsg(errors[0]);
      setAwaitingConfirm(false);
      return;
    }
    setErrorMsg(null);
    setAwaitingConfirm(false);
    setIsSending(true);
    try {
      const result = await executeExplicitSend(
        {
          accountId,
          to,
          cc,
          subject: deriveReplySubject(subject),
          bodyText,
          inReplyToMessageId,
          threadId,
          explicitUserSendAction: true,
        },
        onSend,
      );
      onSent?.(result);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Failed to send reply.",
      );
    } finally {
      setIsSending(false);
    }
  }

  function handleDiscard() {
    setBodyText("");
    setInstruction("");
    setDraftResponse(null);
    setAwaitingConfirm(false);
    setErrorMsg(null);
    onDiscard?.();
  }

  function handleEditorKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      if (awaitingConfirm) {
        setAwaitingConfirm(false);
      } else {
        handleDiscard();
      }
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      if (!canSend) {
        setErrorMsg(validationErrors[0] ?? "Cannot send right now.");
        return;
      }
      if (!awaitingConfirm) {
        setAwaitingConfirm(true);
      } else {
        void handleExplicitSendClick();
      }
    }
  }

  return (
    <section
      className="hearth-compose-root ai-draft-card"
      aria-label="Reply Draft Review"
    >
      <div className="ai-draft-banner">
        <span className="hearth-icon-label"><Icon name="warning" /> {AI_DRAFT_REVIEW_BANNER}</span>
        <div className="ai-draft-banner-right">
          {draftResponse && (
            <span className="ai-draft-meta tabular">
              {draftResponse.provider_id} · {draftResponse.model} ·{" "}
              {draftResponse.latency_ms}ms
            </span>
          )}
          <PrivacyBadgePill
            badge={privacyBadge}
            leavesDevice={draftResponse?.leaves_device}
          />
        </div>
      </div>

      <div className="ai-draft-controls">
        <div className="tone-pills" role="group" aria-label="Draft tone">
          <span className="tone-label">Tone:</span>
          {DRAFT_TONES.map((item) => (
            <button
              key={item.value}
              type="button"
              className={`tone-pill ${tone === item.value ? "active" : ""}`}
              aria-pressed={tone === item.value}
              onClick={() => setTone(item.value)}
            >
              {item.label}
            </button>
          ))}
        </div>

        <button
          type="button"
          className="btn-triage primary"
          disabled={isGenerating || isSending}
          onClick={() => void handleGenerateDraft()}
        >
          {!isGenerating && <Icon name={draftResponse ? "sync" : "sparkle"} />}
          {isGenerating
            ? "Generating Draft..."
            : draftResponse
              ? "Regenerate AI Draft"
              : "Generate AI Draft"}
        </button>
      </div>

      <div className="ai-draft-instruction-row">
        <input
          type="text"
          className="ai-draft-instruction-input"
          aria-label="Custom draft instructions"
          placeholder="Optional instructions (e.g. confirm Tuesday 10am and ask for agenda)..."
          value={instruction}
          onChange={(e) => setInstruction(e.target.value)}
        />
      </div>

      <textarea
        className="ai-draft-editor"
        aria-label="Reply draft body"
        placeholder="Review or edit your reply before clicking Send..."
        value={bodyText}
        onChange={(e) => {
          setBodyText(e.target.value);
          if (awaitingConfirm) {
            setAwaitingConfirm(false);
          }
        }}
        onKeyDown={handleEditorKeyDown}
      />

      {awaitingConfirm && (
        <div className="ai-draft-confirm" role="alert">
          <span>
            Confirm sending reply to {formatEmailAddresses(to)}? Press{" "}
            <KeyboardHint>⌘↵</KeyboardHint> again or click Send.
          </span>
          <div className="ai-draft-actions">
            <button
              type="button"
              className="btn-triage"
              onClick={() => setAwaitingConfirm(false)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn-send-explicit"
              disabled={!canSend}
              onClick={() => void handleExplicitSendClick()}
            >
              Confirm Send
            </button>
          </div>
        </div>
      )}

      {errorMsg && (
        <div className="ai-draft-error" role="status">
          {errorMsg}
        </div>
      )}

      <div className="ai-draft-footer">
        <span style={{ fontSize: "var(--text-sm)", color: "var(--text-muted)" }}>
          Replying as <strong>{accountEmail || accountId || "none"}</strong> to{" "}
          {formatEmailAddresses(to) || "no recipients"}
        </span>
        <div className="ai-draft-actions">
          <button
            type="button"
            className="btn-triage"
            disabled={isSending}
            onClick={handleDiscard}
          >
            Discard
          </button>
          <button
            type="button"
            className="btn-send-explicit"
            disabled={!canSend}
            onClick={() => void handleExplicitSendClick()}
          >
            {isSending ? "Sending..." : "Send"}{" "}
            <KeyboardHint>⌘↵</KeyboardHint>
          </button>
        </div>
      </div>
    </section>
  );
}
