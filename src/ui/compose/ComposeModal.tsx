import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import { useState, type KeyboardEvent } from "react";
import { hearthApi } from "../../contracts/commands";
import type {
  Account,
  DraftRequest,
  DraftResponse,
  DraftTone,
  PrivacyBadge,
  SendMessageRequest,
  SendResult,
} from "../../contracts/types";
import {
  AI_DRAFT_REVIEW_BANNER,
  DEFAULT_DRAFT_TONE,
  DRAFT_TONES,
  buildDraftRequest,
  executeExplicitSend,
  validateComposeSend,
} from "./helpers";
import { PrivacyBadgePill } from "./PrivacyBadgePill";
import "./compose.css";

export interface ComposeModalProps {
  isOpen: boolean;
  accounts: Account[];
  initialAccountId?: string | null;
  initialTo?: string;
  initialCc?: string;
  initialBcc?: string;
  initialSubject?: string;
  initialBody?: string;
  initialTone?: DraftTone;
  privacyBadge?: PrivacyBadge | null;
  onGenerateDraft?: (req: DraftRequest) => Promise<DraftResponse>;
  onSend?: (req: SendMessageRequest) => Promise<SendResult | void>;
  onClose?: () => void;
  onDiscard?: () => void;
  onSent?: (result: SendResult | void) => void;
}

export function ComposeModal({
  isOpen,
  accounts,
  initialAccountId = null,
  initialTo = "",
  initialCc = "",
  initialBcc = "",
  initialSubject = "",
  initialBody = "",
  initialTone = DEFAULT_DRAFT_TONE,
  privacyBadge = null,
  onGenerateDraft = hearthApi.generateDraft,
  onSend = hearthApi.sendMessage,
  onClose,
  onDiscard,
  onSent,
}: ComposeModalProps) {
  const defaultAccountId =
    initialAccountId ?? accounts[0]?.id ?? "";

  const [accountId, setAccountId] = useState(defaultAccountId);
  const [toRaw, setToRaw] = useState(initialTo);
  const [ccRaw, setCcRaw] = useState(initialCc);
  const [bccRaw, setBccRaw] = useState(initialBcc);
  const [subject, setSubject] = useState(initialSubject);
  const [bodyText, setBodyText] = useState(initialBody);
  const [tone, setTone] = useState<DraftTone>(initialTone);
  const [instruction, setInstruction] = useState("");
  const [draftResponse, setDraftResponse] = useState<DraftResponse | null>(
    null,
  );
  const [isGenerating, setIsGenerating] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const [awaitingConfirm, setAwaitingConfirm] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  if (!isOpen) {
    return null;
  }

  const validation = validateComposeSend({
    accountId,
    toRaw,
    ccRaw,
    bccRaw,
    subject,
    bodyText,
  });

  async function handleGenerateAiDraft() {
    setErrorMsg(null);
    setAwaitingConfirm(false);
    setIsGenerating(true);
    try {
      const promptParts = [
        instruction.trim(),
        subject.trim() ? `Subject: ${subject.trim()}` : "",
        toRaw.trim() ? `Recipients: ${toRaw.trim()}` : "",
      ].filter(Boolean);

      const req = buildDraftRequest({
        accountId,
        threadId: null,
        prompt:
          promptParts.join("\n") ||
          `Draft a ${tone} new email message.`,
        threadContext: bodyText.trim() || null,
        tone,
      });
      // HARD RULE #1: AI drafting only suggests text for review and never sends email.
      const resp = await onGenerateDraft(req);
      setDraftResponse(resp);
      setBodyText(resp.body_text);
      if (!subject.trim() && resp.subject_suggestion) {
        setSubject(resp.subject_suggestion);
      }
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Failed to generate AI draft.",
      );
    } finally {
      setIsGenerating(false);
    }
  }

  async function handleExplicitSendClick() {
    const check = validateComposeSend({
      accountId,
      toRaw,
      ccRaw,
      bccRaw,
      subject,
      bodyText,
    });
    if (!check.valid) {
      setErrorMsg(check.errors[0]);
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
          to: check.to,
          cc: check.cc,
          bcc: check.bcc,
          subject: subject.trim(),
          bodyText,
          explicitUserSendAction: true,
        },
        onSend,
      );
      onSent?.(result);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Failed to send message.",
      );
    } finally {
      setIsSending(false);
    }
  }

  function handleDiscard() {
    setToRaw("");
    setCcRaw("");
    setBccRaw("");
    setSubject("");
    setBodyText("");
    setInstruction("");
    setDraftResponse(null);
    setAwaitingConfirm(false);
    setErrorMsg(null);
    onDiscard?.();
    onClose?.();
  }

  function handleEditorKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      if (awaitingConfirm) {
        setAwaitingConfirm(false);
      } else {
        onClose?.();
      }
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      if (!validation.valid) {
        setErrorMsg(validation.errors[0] ?? "Fix fields before sending.");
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
    <div
      className="hearth-compose-root overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose?.();
        }
      }}
    >
      <div
        className="compose-modal"
        role="dialog"
        aria-modal="true"
        aria-label="New Message"
      >
        <div className="modal-header">
          <span>New Message</span>
          <div style={{ display: "flex", alignItems: "center", gap: "var(--space-1)" }}>
            <span className="badge badge-neutral">Manual Send Only</span>
            <button
              type="button"
              className="btn-icon"
              aria-label="Close compose modal"
              onClick={() => onClose?.()}
            >
              <Icon name="close" />
            </button>
          </div>
        </div>

        <div className="form-row">
          <label className="form-label" htmlFor="compose-from">
            From
          </label>
          <select
            id="compose-from"
            className="form-input"
            value={accountId}
            onChange={(e) => setAccountId(e.target.value)}
          >
            {accounts.length === 0 ? (
              <option value={accountId}>
                {accountId || "No account selected"}
              </option>
            ) : (
              accounts.map((acct) => (
                <option key={acct.id} value={acct.id}>
                  {acct.display_name
                    ? `${acct.display_name} <${acct.email}>`
                    : acct.email}
                </option>
              ))
            )}
          </select>
        </div>

        <div className="form-row">
          <label className="form-label" htmlFor="compose-to">
            To
          </label>
          <input
            id="compose-to"
            type="text"
            className="form-input"
            placeholder="recipient@example.com"
            value={toRaw}
            onChange={(e) => setToRaw(e.target.value)}
          />
        </div>

        <div className="form-row">
          <label className="form-label" htmlFor="compose-cc">
            Cc
          </label>
          <input
            id="compose-cc"
            type="text"
            className="form-input"
            placeholder="Optional Cc recipients..."
            value={ccRaw}
            onChange={(e) => setCcRaw(e.target.value)}
          />
        </div>

        <div className="form-row">
          <label className="form-label" htmlFor="compose-bcc">
            Bcc
          </label>
          <input
            id="compose-bcc"
            type="text"
            className="form-input"
            placeholder="Optional Bcc recipients..."
            value={bccRaw}
            onChange={(e) => setBccRaw(e.target.value)}
          />
        </div>

        <div className="form-row">
          <label className="form-label" htmlFor="compose-subject">
            Subject
          </label>
          <input
            id="compose-subject"
            type="text"
            className="form-input"
            placeholder="Subject line..."
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
          />
        </div>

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
          <div className="tone-pills" role="group" aria-label="Compose tone">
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
            onClick={() => void handleGenerateAiDraft()}
          >
            {!isGenerating && <Icon name="sparkle" />}
            {isGenerating ? "Generating..." : "Draft with AI (Review Only)"}
          </button>
        </div>

        <div className="ai-draft-instruction-row">
          <input
            type="text"
            className="ai-draft-instruction-input"
            aria-label="AI draft instructions"
            placeholder="Optional AI draft instructions..."
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
          />
        </div>

        <textarea
          id="compose-body"
          className="ai-draft-editor"
          style={{ minHeight: "170px" }}
          aria-label="Message body"
          placeholder="Write your message, or generate a review-only AI draft..."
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
              Confirm sending this message? Press <KeyboardHint>⌘↵</KeyboardHint>{" "}
              again or click Send.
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
                disabled={!validation.valid || isSending || isGenerating}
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
            Review recipients &amp; text before pressing Send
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
              disabled={!validation.valid || isSending || isGenerating}
              onClick={() => void handleExplicitSendClick()}
            >
              {isSending ? "Sending..." : "Send"}{" "}
              <KeyboardHint>⌘↵</KeyboardHint>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
