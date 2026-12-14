import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { hearthApi } from "../../contracts/commands";
import type {
  Account,
  DraftRequest,
  DraftResponse,
  DraftTone,
  EmailAddress,
  Message,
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
  formatForwardedBody,
  mergeSelfEmails,
  replyCandidates,
  validateComposeSend,
  replyEnvelope,
  type ReplyMode,
} from "./helpers";
import { useSelfAliases } from "./selfAliases";
import { DraftRequestPreview, DraftSuggestion } from "./DraftReview";
import { PrivacyBadgePill } from "./PrivacyBadgePill";
import { useLocalDraft, useDraftClose, type DraftCloseRef } from "./localDraftStore";
import "./compose.css";

export interface ReplyDraftState {
  body: string;
  to: string;
  cc: string;
  bcc: string;
  mode: ReplyMode;
  accountId?: string;
  messageId?: string;
}

export interface ReplyDraftCardProps {
  draftId?: string;
  closeRef?: DraftCloseRef;
  onPopout?: (id: string, accountId: string) => Promise<void>;
  accounts?: Account[];
  accountId: string;
  accountEmail?: string;
  threadId: string;
  subject: string;
  to: EmailAddress[];
  cc?: EmailAddress[];
  initialMode?: ReplyMode;
  actionSeq?: number;
  inReplyToMessageId?: string | null;
  threadContext?: string | null;
  initialBody?: string;
  initialDraft?: ReplyDraftState;
  message?: Message;
  selfEmails?: string[];
  initialTone?: DraftTone;
  initialDraftResponse?: DraftResponse | null;
  privacyBadge?: PrivacyBadge | null;
  onGenerateDraft?: (req: DraftRequest) => Promise<DraftResponse>;
  onSend?: (req: SendMessageRequest) => Promise<SendResult | void>;
  onCollapse?: (draft: ReplyDraftState) => void;
  onDiscard?: () => void;
  onSent?: (result: SendResult | void) => void;
  onStorageError?: () => void;
}

export function ReplyDraftCard({
  draftId,
  accounts,
  accountId,
  accountEmail,
  threadId,
  subject,
  to,
  cc = [],
  initialMode = "reply",
  actionSeq,
  inReplyToMessageId = null,
  threadContext = null,
  initialBody = "",
  initialDraft,
  message,
  selfEmails = [],
  initialTone = DEFAULT_DRAFT_TONE,
  initialDraftResponse = null,
  privacyBadge = null,
  onGenerateDraft = hearthApi.generateDraft,
  onSend = hearthApi.sendMessage,
  onCollapse,
  onDiscard,
  onSent,
  onStorageError,
  onPopout,
  closeRef,
}: ReplyDraftCardProps) {
  const declaredAliases = useSelfAliases();
  const effectiveSelfEmails = useMemo(
    () => mergeSelfEmails(selfEmails, declaredAliases),
    [selfEmails, declaredAliases],
  );
  const [selectedAccountId, setSelectedAccountId] = useState(
    initialDraft?.accountId ?? accountId,
  );
  const [tone, setTone] = useState<DraftTone>(initialTone);
  const [instruction, setInstruction] = useState("");
  const [mode, setMode] = useState<ReplyMode>(initialDraft?.mode ?? initialMode);
  const [bodyText, setBodyText] = useState(
    initialDraft?.body ??
      (initialBody || (initialMode === "forward" && message ? formatForwardedBody(message) : "")),
  );
  const [toRaw, setToRaw] = useState(initialDraft?.to ?? formatEmailAddresses(to));
  const [ccRaw, setCcRaw] = useState(initialDraft?.cc ?? formatEmailAddresses(cc));
  const [bccRaw, setBccRaw] = useState(initialDraft?.bcc ?? "");
  const [draftResponse, setDraftResponse] = useState<DraftResponse | null>(
    initialDraftResponse,
  );
  const [isGenerating, setIsGenerating] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const [isDiscarding, setIsDiscarding] = useState(false);
  const [awaitingConfirm, setAwaitingConfirm] = useState(false);
  const [checkedSent, setCheckedSent] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [showPreview, setShowPreview] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [sent, setSent] = useState(false);
  const requestVersion = useRef(0);
  const sendLock = useRef(false);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const recipientsEditedRef = useRef(false);
  const restoredEnvelopeRef = useRef(Boolean(initialDraft));
  const lastActionSeq = useRef(actionSeq);
  const computedEnvelope = useMemo(
    () => (message ? replyEnvelope(message, effectiveSelfEmails, mode) : null),
    [message, effectiveSelfEmails, mode],
  );
  const candidateRecipients = useMemo(
    () => (computedEnvelope?.ambiguous ? replyCandidates(message, effectiveSelfEmails) : []),
    [computedEnvelope?.ambiguous, message, effectiveSelfEmails],
  );
  const savedDraft = useMemo(
    () => ({
      body: bodyText,
      to: toRaw,
      cc: ccRaw,
      bcc: bccRaw,
      mode,
      tone,
      instruction,
      accountId: selectedAccountId,
      messageId: message?.id,
    }),
    [bodyText, toRaw, ccRaw, bccRaw, mode, tone, instruction, selectedAccountId, message?.id],
  );
  const localDraft = useLocalDraft(
    draftId,
    savedDraft,
    (draft) => {
      setTone(draft.tone);
      setInstruction(draft.instruction);
      const sameTargetedAction =
        actionSeq !== undefined && draft.messageId === message?.id && draft.mode === initialMode;
      if (actionSeq === undefined || sameTargetedAction) {
        if (draft.body || initialMode !== "forward") setBodyText(draft.body);
        setToRaw(draft.to);
        setCcRaw(draft.cc);
        setBccRaw(draft.bcc);
        setMode(draft.mode);
        if (draft.accountId) setSelectedAccountId(draft.accountId);
        restoredEnvelopeRef.current = true;
      } else if (draft.body) {
        setBodyText(draft.body);
      }
    },
    !!(initialBody || initialDraft || (initialMode === "forward" && message)),
  );
  useDraftClose(closeRef, isSending || isDiscarding, localDraft);
  useEffect(() => {
    setIsGenerating(false);
    setShowPreview(false);
    if (!collapsed) {
      const editor = bodyRef.current;
      editor?.scrollIntoView?.({ block: "nearest" });
      editor?.focus();
      if (editor) editor.setSelectionRange(editor.value.length, editor.value.length);
    }
    return () => { requestVersion.current++; };
  }, [collapsed, threadId, accountId, localDraft.ready]);

  useEffect(() => {
    if (!computedEnvelope || recipientsEditedRef.current || restoredEnvelopeRef.current || mode === "forward") return;
    setToRaw(formatEmailAddresses(computedEnvelope.to));
    setCcRaw(formatEmailAddresses(computedEnvelope.cc));
  }, [computedEnvelope, mode]);

  useEffect(() => {
    if (actionSeq === undefined || actionSeq === lastActionSeq.current) return;
    lastActionSeq.current = actionSeq;
    recipientsEditedRef.current = false;
    restoredEnvelopeRef.current = false;
    setMode(initialMode);
    setToRaw(formatEmailAddresses(to));
    setCcRaw(formatEmailAddresses(cc));
    setBccRaw("");
    setSelectedAccountId(accountId);
    setCollapsed(false);
    setAwaitingConfirm(false);
    setErrorMsg(null);
    setSent(false);
    if (initialMode === "forward" && message) {
      setBodyText((current) => (current.trim() ? current : formatForwardedBody(message)));
    }
    const editor = bodyRef.current;
    editor?.scrollIntoView?.({ block: "nearest" });
    editor?.focus();
  }, [actionSeq, initialMode, to, cc, accountId, message]);

  const selectedAccountEmail =
    accounts?.find((a) => a.id === selectedAccountId)?.email ??
    (selectedAccountId === accountId ? accountEmail : undefined);
  const sendSubject = mode === "forward" ? (/^fwd?:/i.test(subject) ? subject : `Fwd: ${subject || "(No subject)"}`) : deriveReplySubject(subject);
  const validation = validateComposeSend({ accountId: selectedAccountId, toRaw, ccRaw, bccRaw, subject: sendSubject, bodyText });
  const validationErrors = validation.errors;
  const canSend = validation.valid && !isSending && !isGenerating && localDraft.ready && localDraft.owned && !localDraft.pendingSend;

  function changeMode(next: ReplyMode) {
    const envelope = replyEnvelope(message, effectiveSelfEmails, next);
    recipientsEditedRef.current = false;
    restoredEnvelopeRef.current = false;
    setMode(next);
    setToRaw(formatEmailAddresses(envelope.to));
    setCcRaw(formatEmailAddresses(envelope.cc));
    setBccRaw("");
    if (next === "forward" && !bodyText.trim() && message) {
      setBodyText(formatForwardedBody(message));
    }
    setAwaitingConfirm(false);
  }

  const draftRequest = buildDraftRequest({ accountId: selectedAccountId, threadId,
    prompt: instruction.trim() || `Draft a ${tone} reply to "${subject}".`,
    threadContext, tone });

  async function handleGenerateDraft() {
    const version = ++requestVersion.current;
    setShowPreview(false);
    setErrorMsg(null);
    setAwaitingConfirm(false);
    setIsGenerating(true);
    try {
      const resp = await onGenerateDraft(draftRequest);
      if (requestVersion.current === version) setDraftResponse(resp);
    } catch (err) {
      if (requestVersion.current === version) setErrorMsg(err instanceof Error ? err.message : "Failed to generate AI draft.");
    } finally {
      if (requestVersion.current === version) setIsGenerating(false);
    }
  }

  async function handleExplicitSendClick() {
    if (sendLock.current || isGenerating || !localDraft.ready || !localDraft.owned || localDraft.pendingSend) return;
    const errors = validation.errors;
    if (errors.length > 0) {
      setErrorMsg(errors[0]);
      setAwaitingConfirm(false);
      return;
    }
    setErrorMsg(null);
    setAwaitingConfirm(false);
    sendLock.current = true;
    setIsSending(true);
    setSent(false);
    try {
      if (!await localDraft.beginSend()) return;
      const result = await executeExplicitSend(
        {
          accountId: selectedAccountId,
          to: validation.to,
          cc: validation.cc,
          bcc: validation.bcc,
          subject: sendSubject,
          bodyText,
          inReplyToMessageId: mode === "forward" ? null : inReplyToMessageId,
          threadId: mode === "forward" ? null : threadId,
          explicitUserSendAction: true,
        },
        onSend,
      );
      if (draftId && !result) throw new Error("No send confirmation was returned.");
      requestVersion.current++;
      setBodyText(""); setInstruction(""); setDraftResponse(null); setShowPreview(false);
      setSent(true);
      const removed = await localDraft.clear();
      onSent?.(result);
      if (!removed) onStorageError?.();
    } catch (err) {
      setErrorMsg(
        `The send outcome is unknown. Check Sent before retrying. ${err instanceof Error ? err.message : ""}`,
      );
    } finally {
      sendLock.current = false;
      setIsSending(false);
    }
  }

  async function handleDiscard() {
    if (sendLock.current || !localDraft.ready || !localDraft.owned) return;
    sendLock.current = true;
    setIsDiscarding(true);
    const removed = await localDraft.clear();
    if (!removed) {
      sendLock.current = false;
      setIsDiscarding(false);
      onStorageError?.();
      return;
    }
    requestVersion.current++;
    setIsGenerating(false);
    setShowPreview(false);
    setSent(false);
    setBodyText("");
    setInstruction("");
    setDraftResponse(null);
    setAwaitingConfirm(false);
    setErrorMsg(null);
    onDiscard?.();
    sendLock.current = false;
    setIsDiscarding(false);
  }

  function handleEditorKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key === "Escape") {
      if (event.target instanceof HTMLSelectElement) return;
      event.preventDefault();
      event.stopPropagation();
      if (awaitingConfirm) setAwaitingConfirm(false);
      else if (showPreview) setShowPreview(false);
      else if (draftResponse) setDraftResponse(null);
      else if (!isSending) {
        requestVersion.current++;
        setIsGenerating(false);
        if (!closeRef) setCollapsed(true);
        onCollapse?.({
          body: bodyText,
          to: toRaw,
          cc: ccRaw,
          bcc: bccRaw,
          mode,
          accountId: selectedAccountId,
          messageId: message?.id,
        });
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

  if (collapsed) return <button type="button" className="btn-triage" onClick={() => setCollapsed(false)}>Resume reply</button>;

  return (
    <section
      className="hearth-compose-root ai-draft-card"
      aria-label="Reply Draft Review"
      onKeyDown={handleEditorKeyDown}
    >
      {localDraft.error && <div className="ai-draft-error" role="status">{localDraft.error}</div>}
        {localDraft.pendingSend && !isSending && !sent && localDraft.owned && <div className="ai-draft-error" role="alert">
          <p>Delivery may have completed. Check Sent for this message before deciding whether to retry.</p>
          <label><input type="checkbox" checked={checkedSent} onChange={e => setCheckedSent(e.target.checked)} /> I checked Sent and this message was not sent</label>
          <button type="button" className="btn-triage" disabled={!checkedSent} onClick={() => void localDraft.recoverSend().then(ok => { if (ok) { setCheckedSent(false); setErrorMsg(null); } })}>Allow retry</button>
        </div>}
      {!localDraft.ready ? <div role="status">Loading local draft…</div> : <fieldset disabled={sent || isDiscarding || !localDraft.owned || localDraft.pendingSend} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
      {onPopout && draftId && (
        <button type="button" className="btn-triage"
          disabled={!localDraft.ready || !localDraft.owned || isSending || isGenerating}
          onClick={() => void localDraft.handoff((key) => onPopout(key, selectedAccountId))}>
          Open in New Window
        </button>
      )}
      <div className="form-row">
        <label className="form-label" htmlFor="reply-mode">Action</label>
        <select id="reply-mode" className="form-input" value={mode} disabled={isSending} onChange={(e) => changeMode(e.target.value as ReplyMode)}>
          <option value="reply">Reply</option><option value="replyAll">Reply All</option><option value="forward">Forward</option>
        </select>
      </div>
      <div className="form-row">
        <label className="form-label" htmlFor="reply-From">From</label>
        <select
          id="reply-From"
          className="form-input"
          disabled={isSending}
          value={selectedAccountId}
          onChange={(e) => {
            setSelectedAccountId(e.target.value);
            setAwaitingConfirm(false);
          }}
        >
          {accounts && accounts.length > 0 ? (
            <>
              {!accounts.some((acct) => acct.id === selectedAccountId) && selectedAccountId && (
                <option value={selectedAccountId}>{accountEmail || selectedAccountId}</option>
              )}
              {accounts.map((acct) => (
                <option key={acct.id} value={acct.id}>
                  {acct.display_name ? `${acct.display_name} <${acct.email}>` : acct.email}
                </option>
              ))}
            </>
          ) : (
            <option value={selectedAccountId}>
              {accountEmail || selectedAccountId || "none"}
            </option>
          )}
        </select>
      </div>
      {([ ["To", toRaw, setToRaw], ["Cc", ccRaw, setCcRaw], ["Bcc", bccRaw, setBccRaw] ] as const).map(([label, value, setValue]) => (
        <div className="form-row" key={label}>
          <label className="form-label" htmlFor={`reply-${label}`}>{label}</label>
          <input
            id={`reply-${label}`}
            className="form-input"
            disabled={isSending}
            value={value}
            placeholder={label === "To" ? "Choose a recipient" : "Optional"}
            onChange={(e) => {
              recipientsEditedRef.current = true;
              setValue(e.target.value);
              setAwaitingConfirm(false);
            }}
          />
        </div>
      ))}
      {mode !== "forward" && computedEnvelope?.ambiguous && !toRaw.trim() && (
        <div className="ai-draft-review reply-ambiguous-prompt" role="status">
          {candidateRecipients.length > 0 ? (
            <>
              <span>Multiple or ambiguous recipients — choose who to reply to:</span>
              <div className="ai-draft-actions">
                {candidateRecipients.map((addr) => {
                  const formatted = formatEmailAddresses([addr]);
                  return (
                    <button
                      key={addr.email}
                      type="button"
                      className="btn-triage"
                      onClick={() => {
                        recipientsEditedRef.current = true;
                        setToRaw(formatted);
                        setAwaitingConfirm(false);
                      }}
                    >
                      {formatted}
                    </button>
                  );
                })}
              </div>
            </>
          ) : (
            <span>Only your own addresses or an invalid Reply-To were found. Enter a recipient in To before sending.</span>
          )}
        </div>
      )}
      <div className="ai-draft-banner">
        <span className="hearth-icon-label"><Icon name="warning" /> {AI_DRAFT_REVIEW_BANNER}</span>
        <div className="ai-draft-banner-right">
          {draftResponse && (
            <span className="ai-draft-meta tabular">
              {draftResponse.provider_id} · {draftResponse.model} ·{" "}
              {draftResponse.latency_ms}ms
            </span>
          )}
          {privacyBadge && <PrivacyBadgePill badge={privacyBadge} />}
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
          onClick={() => setShowPreview(true)}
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

      {showPreview && <DraftRequestPreview request={draftRequest} badge={privacyBadge} onConfirm={() => void handleGenerateDraft()} onCancel={() => setShowPreview(false)} />}
      {isGenerating && <div className="ai-draft-review" role="status">Generating draft…</div>}
      <textarea
        ref={bodyRef}
        disabled={isSending}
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
      />

      {draftResponse && !isSending && <DraftSuggestion response={draftResponse}
        onInsert={() => { const el = bodyRef.current; const start = el?.selectionStart ?? bodyText.length; const end = el?.selectionEnd ?? start; setBodyText(bodyText.slice(0, start) + draftResponse.body_text + bodyText.slice(end)); setDraftResponse(null); setAwaitingConfirm(false); }}
        onReplace={() => { setBodyText(draftResponse.body_text); setDraftResponse(null); setAwaitingConfirm(false); }}
        onDismiss={() => setDraftResponse(null)} />}
      {sent && <div className="ai-draft-review" role="status">Sent</div>}
      {awaitingConfirm && (
        <div className="ai-draft-confirm" role="alert">
          <span>
            Confirm sending reply to {toRaw}? Press{" "}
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
          Replying as <strong>{selectedAccountEmail || selectedAccountId || "none"}</strong> to{" "}
          {toRaw || "no recipients"}
        </span>
        <div className="ai-draft-actions">
          <button
            type="button"
            className="btn-triage"
            disabled={isSending}
            onClick={() => void handleDiscard()}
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
      </fieldset>}
    </section>
  );
}
