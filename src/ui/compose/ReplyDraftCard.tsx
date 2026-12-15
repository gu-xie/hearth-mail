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
  mapReplyModeToDraftMode,
  mergeSelfEmails,
  parseRecipientList,
  replyCandidates,
  shouldSkipAutoGhostForContext,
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
  autoDraftOnOpen?: boolean;
  autoDraftOnReply?: boolean;
  selfAddress?: string | null;
  threadCategory?: string | null;
  onGenerateDraft?: (req: DraftRequest) => Promise<DraftResponse>;
  onSend?: (req: SendMessageRequest) => Promise<SendResult | void>;
  onCollapse?: (draft: ReplyDraftState) => void;
  onDiscard?: () => void;
  onSent?: (result: SendResult | void) => void;
  onStorageError?: () => void;
}

const AUTO_GHOST_RECIPIENT_DEBOUNCE_MS = 450;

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
  autoDraftOnOpen = true,
  autoDraftOnReply = true,
  selfAddress = null,
  threadCategory = null,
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
  const [ghostDraft, setGhostDraft] = useState<string | null>(null);
  const [isAutoDrafting, setIsAutoDrafting] = useState(false);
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
  const ghostSeqRef = useRef(0);
  const ghostDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastAutoGhostSigRef = useRef<string | null>(null);
  const lastAutoGhostRecipientsSigRef = useRef<string | null>(null);
  const pendingCaretToEndRef = useRef<number | null>(null);
  const sendLock = useRef(false);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const recipientsEditedRef = useRef(false);
  const restoredEnvelopeRef = useRef(Boolean(initialDraft));
  const lastActionSeq = useRef(actionSeq);
  const bodyTextRef = useRef(bodyText);
  bodyTextRef.current = bodyText;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const collapsedRef = useRef(collapsed);
  collapsedRef.current = collapsed;
  const sentRef = useRef(sent);
  sentRef.current = sent;
  const onGenerateDraftRef = useRef(onGenerateDraft);
  onGenerateDraftRef.current = onGenerateDraft;
  const autoDraftEnabled = autoDraftOnOpen && autoDraftOnReply;
  const autoDraftEnabledRef = useRef(autoDraftEnabled);
  autoDraftEnabledRef.current = autoDraftEnabled;
  const defaultForwardBody = useMemo(
    () => (message ? formatForwardedBody(message) : ""),
    [message],
  );
  const isUntouchedForwardBody =
    mode === "forward" &&
    defaultForwardBody.length > 0 &&
    bodyText === defaultForwardBody;
  const isBodyEmptyForGhost =
    bodyText.trim().length === 0 || isUntouchedForwardBody;
  const isBodyEmptyForGhostRef = useRef(isBodyEmptyForGhost);
  isBodyEmptyForGhostRef.current = isBodyEmptyForGhost;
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
    lastAutoGhostSigRef.current = null;
    lastAutoGhostRecipientsSigRef.current = null;
    cancelAutoGhost();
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
    } else if (initialMode !== "forward" && defaultForwardBody) {
      setBodyText((current) => (current === defaultForwardBody ? "" : current));
    }
    const editor = bodyRef.current;
    editor?.scrollIntoView?.({ block: "nearest" });
    editor?.focus();
  }, [actionSeq, initialMode, to, cc, accountId, message, defaultForwardBody]);

  function cancelAutoGhost() {
    if (ghostDebounceTimerRef.current !== null) {
      clearTimeout(ghostDebounceTimerRef.current);
      ghostDebounceTimerRef.current = null;
    }
    ghostSeqRef.current++;
    setGhostDraft(null);
    setIsAutoDrafting(false);
  }

  useEffect(() => {
    if (pendingCaretToEndRef.current === null) return;
    const pos = pendingCaretToEndRef.current;
    pendingCaretToEndRef.current = null;
    const editor = bodyRef.current;
    if (editor) {
      editor.focus();
      editor.setSelectionRange(pos, pos);
    }
  }, [bodyText]);

  useEffect(() => {
    lastAutoGhostSigRef.current = null;
    lastAutoGhostRecipientsSigRef.current = null;
    cancelAutoGhost();
  }, [threadId, accountId, message?.id]);

  useEffect(() => {
    if (!autoDraftEnabled || !privacyBadge || privacyBadge.is_cloud) {
      lastAutoGhostSigRef.current = null;
      cancelAutoGhost();
    }
  }, [autoDraftEnabled, privacyBadge]);

  useEffect(() => () => {
    if (ghostDebounceTimerRef.current !== null) {
      clearTimeout(ghostDebounceTimerRef.current);
      ghostDebounceTimerRef.current = null;
    }
    ghostSeqRef.current++;
  }, []);

  const selectedAccount = accounts?.find((a) => a.id === selectedAccountId);
  const selectedAccountEmail =
    selectedAccount?.email ??
    (selectedAccountId === accountId ? accountEmail : undefined);
  const resolvedSelfAddress = useMemo(() => {
    if (selectedAccountId === accountId) {
      const explicit = selfAddress?.trim();
      if (explicit) return explicit;
    }
    if (selectedAccount) {
      return selectedAccount.display_name
        ? `${selectedAccount.display_name} <${selectedAccount.email}>`
        : selectedAccount.email;
    }
    const explicit = selfAddress?.trim();
    if (explicit) return explicit;
    const fallbackEmail = selectedAccountEmail?.trim();
    return fallbackEmail || null;
  }, [
    selectedAccountId,
    accountId,
    selfAddress,
    selectedAccount,
    selectedAccountEmail,
  ]);
  const sendSubject = mode === "forward" ? (/^fwd?:/i.test(subject) ? subject : `Fwd: ${subject || "(No subject)"}`) : deriveReplySubject(subject);
  const validation = validateComposeSend({ accountId: selectedAccountId, toRaw, ccRaw, bccRaw, subject: sendSubject, bodyText });
  const validationErrors = validation.errors;
  const canSend = validation.valid && !isSending && !isGenerating && localDraft.ready && localDraft.owned && !localDraft.pendingSend;

  function changeMode(next: ReplyMode) {
    const envelope = replyEnvelope(message, effectiveSelfEmails, next);
    recipientsEditedRef.current = false;
    restoredEnvelopeRef.current = false;
    lastAutoGhostSigRef.current = null;
    lastAutoGhostRecipientsSigRef.current = null;
    cancelAutoGhost();
    setMode(next);
    setToRaw(formatEmailAddresses(envelope.to));
    setCcRaw(formatEmailAddresses(envelope.cc));
    setBccRaw("");
    if (next === "forward" && !bodyText.trim() && message) {
      setBodyText(formatForwardedBody(message));
    } else if (next !== "forward" && defaultForwardBody && bodyText === defaultForwardBody) {
      setBodyText("");
    }
    setAwaitingConfirm(false);
  }

  const parsedTo = useMemo(() => parseRecipientList(toRaw), [toRaw]);
  const parsedCc = useMemo(() => parseRecipientList(ccRaw), [ccRaw]);
  const parsedToList = useMemo(
    () =>
      parsedTo.addresses.map((addr) =>
        addr.name ? `${addr.name} <${addr.email}>` : addr.email,
      ),
    [parsedTo],
  );
  const parsedCcList = useMemo(
    () =>
      parsedCc.addresses.map((addr) =>
        addr.name ? `${addr.name} <${addr.email}>` : addr.email,
      ),
    [parsedCc],
  );
  const hasInvalidDraftRecipients =
    parsedTo.invalid.length > 0 || parsedCc.invalid.length > 0;
  const recipientsSig = `${parsedToList.join(";")}||${parsedCcList.join(";")}`;
  const draftReplyMode = mapReplyModeToDraftMode(mode);
  const defaultDraftPrompt = useMemo(() => {
    const trimmed = instruction.trim();
    if (trimmed) return trimmed;
    if (mode === "forward") {
      return `Draft a ${tone} forwarding note for "${subject}".`;
    }
    if (mode === "replyAll") {
      return `Draft a ${tone} group reply to "${subject}".`;
    }
    return `Draft a ${tone} reply to "${subject}".`;
  }, [instruction, mode, tone, subject]);

  const draftRequest = useMemo(
    () =>
      buildDraftRequest({
        accountId: selectedAccountId,
        threadId,
        prompt: defaultDraftPrompt,
        threadContext,
        tone,
        replyMode: draftReplyMode,
        to: parsedToList,
        cc: parsedCcList,
        subject: sendSubject,
        selfAddress: resolvedSelfAddress,
        category: threadCategory ?? null,
      }),
    [
      selectedAccountId,
      threadId,
      defaultDraftPrompt,
      threadContext,
      tone,
      draftReplyMode,
      parsedToList,
      parsedCcList,
      sendSubject,
      resolvedSelfAddress,
      threadCategory,
    ],
  );
  const draftRequestRef = useRef(draftRequest);
  draftRequestRef.current = draftRequest;

  const autoGhostSkippedByContext = useMemo(
    () =>
      shouldSkipAutoGhostForContext({
        mode,
        threadCategory,
        toRecipients: parsedToList,
      }),
    [mode, threadCategory, parsedToList],
  );

  const envelopeSyncPending = Boolean(
    computedEnvelope &&
      !recipientsEditedRef.current &&
      !restoredEnvelopeRef.current &&
      mode !== "forward" &&
      (toRaw !== formatEmailAddresses(computedEnvelope.to) ||
        ccRaw !== formatEmailAddresses(computedEnvelope.cc)),
  );

  useEffect(() => {
    if (autoGhostSkippedByContext) {
      cancelAutoGhost();
      return;
    }
    if (
      !autoDraftEnabled ||
      collapsed ||
      sent ||
      isDiscarding ||
      showPreview ||
      isGenerating ||
      draftResponse !== null ||
      envelopeSyncPending ||
      !localDraft.ready ||
      !localDraft.owned ||
      localDraft.pendingSend ||
      !isBodyEmptyForGhost ||
      !onGenerateDraftRef.current ||
      !privacyBadge ||
      privacyBadge.is_cloud
    ) {
      return;
    }
    if (recipientsEditedRef.current && hasInvalidDraftRecipients) {
      cancelAutoGhost();
      return;
    }

    const sig = `${threadId}::${message?.id ?? ""}::${selectedAccountId}::${mode}::${tone}::${recipientsSig}`;
    if (lastAutoGhostSigRef.current === sig) return;

    const recipientsChanged =
      recipientsEditedRef.current &&
      lastAutoGhostRecipientsSigRef.current !== null &&
      lastAutoGhostRecipientsSigRef.current !== recipientsSig;

    const runGhostGeneration = () => {
      ghostDebounceTimerRef.current = null;
      if (
        !autoDraftEnabledRef.current ||
        collapsedRef.current ||
        sentRef.current ||
        !isBodyEmptyForGhostRef.current ||
        !onGenerateDraftRef.current
      ) {
        return;
      }
      lastAutoGhostSigRef.current = sig;
      lastAutoGhostRecipientsSigRef.current = recipientsSig;
      const seq = ++ghostSeqRef.current;
      setGhostDraft(null);
      setIsAutoDrafting(true);
      const baseReq = draftRequestRef.current;
      const ghostReq: DraftRequest =
        !instruction.trim() && baseReq.thread_context?.trim()
          ? { ...baseReq, prompt: "" }
          : baseReq;
      void onGenerateDraftRef.current(ghostReq)
        .then((resp) => {
          if (
            ghostSeqRef.current !== seq ||
            !autoDraftEnabledRef.current ||
            !isBodyEmptyForGhostRef.current ||
            collapsedRef.current ||
            sentRef.current
          ) {
            return;
          }
          const suggested = resp.body_text;
          setGhostDraft(suggested && suggested.trim().length > 0 ? suggested : null);
        })
        .catch(() => {
          // Auto ghost draft is silent; manual Generate AI Draft surfaces errors explicitly.
        })
        .finally(() => {
          if (ghostSeqRef.current === seq) {
            setIsAutoDrafting(false);
          }
        });
    };

    if (recipientsChanged) {
      cancelAutoGhost();
      ghostDebounceTimerRef.current = setTimeout(
        runGhostGeneration,
        AUTO_GHOST_RECIPIENT_DEBOUNCE_MS,
      );
      return () => {
        if (ghostDebounceTimerRef.current !== null) {
          clearTimeout(ghostDebounceTimerRef.current);
          ghostDebounceTimerRef.current = null;
        }
      };
    }

    runGhostGeneration();
  }, [
    autoDraftEnabled,
    collapsed,
    sent,
    isDiscarding,
    showPreview,
    isGenerating,
    draftResponse,
    envelopeSyncPending,
    mode,
    tone,
    selectedAccountId,
    localDraft.ready,
    localDraft.owned,
    localDraft.pendingSend,
    isBodyEmptyForGhost,
    privacyBadge,
    autoGhostSkippedByContext,
    hasInvalidDraftRecipients,
    recipientsSig,
    threadId,
    message?.id,
  ]);

  async function handleGenerateDraft() {
    cancelAutoGhost();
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
    cancelAutoGhost();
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
    cancelAutoGhost();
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

  function acceptGhostDraft() {
    if (!ghostDraft || !isBodyEmptyForGhost) return;
    const accepted = ghostDraft;
    if (ghostDebounceTimerRef.current !== null) {
      clearTimeout(ghostDebounceTimerRef.current);
      ghostDebounceTimerRef.current = null;
    }
    ghostSeqRef.current++;
    setGhostDraft(null);
    setIsAutoDrafting(false);
    pendingCaretToEndRef.current = accepted.length;
    if (isUntouchedForwardBody) {
      setBodyText(`${accepted}${defaultForwardBody}`);
    } else {
      setBodyText(accepted);
    }
    setAwaitingConfirm(false);
  }

  function handleTextareaKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Tab" && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
      if (ghostDraft && isBodyEmptyForGhost) {
        event.preventDefault();
        event.stopPropagation();
        acceptGhostDraft();
      }
      return;
    }
    if (event.key === "Escape" && (ghostDraft || isAutoDrafting) && isBodyEmptyForGhost) {
      event.preventDefault();
      event.stopPropagation();
      cancelAutoGhost();
      return;
    }
    if (!event.metaKey && !event.ctrlKey && !event.altKey && (event.key.length === 1 || event.key === "Enter")) {
      if (ghostDraft !== null || isAutoDrafting) {
        cancelAutoGhost();
      }
    }
  }

  function handleEditorKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key === "Escape") {
      if (event.target instanceof HTMLSelectElement) return;
      event.preventDefault();
      event.stopPropagation();
      if (awaitingConfirm) setAwaitingConfirm(false);
      else if (showPreview) setShowPreview(false);
      else if (draftResponse) setDraftResponse(null);
      else if ((ghostDraft || isAutoDrafting) && isBodyEmptyForGhost) cancelAutoGhost();
      else if (!isSending) {
        requestVersion.current++;
        cancelAutoGhost();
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

  const showGhostText = Boolean(ghostDraft && isBodyEmptyForGhost);
  const showGhostLoading = Boolean(isAutoDrafting && !showGhostText && isBodyEmptyForGhost);
  const ghostLoadingLabel =
    mode === "replyAll"
      ? "Drafting reply all…"
      : mode === "forward"
        ? "Drafting forward note…"
        : "Drafting context-aware reply…";

  if (collapsed) {
    return (
      <button
        type="button"
        className="btn-triage reply-resume-btn"
        onClick={() => setCollapsed(false)}
      >
        <Icon name={mode === "replyAll" ? "replyAll" : mode === "forward" ? "forwardMail" : "reply"} size={14} />
        <span>Resume reply</span>
      </button>
    );
  }

  const modeIcon =
    mode === "replyAll"
      ? "replyAll"
      : mode === "forward"
        ? "forwardMail"
        : "reply";

  return (
    <section
      className="hearth-compose-root ai-draft-card"
      data-reply-mode={mode}
      aria-label="Reply Draft Review"
      onKeyDown={handleEditorKeyDown}
    >
      {localDraft.error && <div className="ai-draft-error" role="status">{localDraft.error}</div>}
      {localDraft.pendingSend && !isSending && !sent && localDraft.owned && (
        <div className="send-safety-banner" role="alert">
          <p className="send-safety-message hearth-icon-label">
            <Icon name="warning" size={14} />
            <span>
              Delivery may have completed. Check Sent for this message before deciding whether to retry.
            </span>
          </p>
          <div className="send-safety-manual">
            <label className="send-safety-check">
              <input
                type="checkbox"
                checked={checkedSent}
                onChange={(e) => setCheckedSent(e.target.checked)}
              />{" "}
              I checked Sent and this message was not sent
            </label>
            <button
              type="button"
              className="btn-triage"
              disabled={!checkedSent}
              onClick={() =>
                void localDraft.recoverSend().then((ok) => {
                  if (ok) {
                    setCheckedSent(false);
                    setErrorMsg(null);
                  }
                })
              }
            >
              Allow retry
            </button>
          </div>
        </div>
      )}
      {!localDraft.ready ? <div className="ai-draft-status-bar" role="status">Loading local draft…</div> : <fieldset className="compose-fieldset" disabled={sent || isDiscarding || !localDraft.owned || localDraft.pendingSend}>
      <div className="reply-draft-header">
        <div className="reply-draft-header-left">
          <span className="reply-mode-badge" data-mode={mode}>
            <Icon name={modeIcon} size={14} />
          </span>
          <span className="reply-draft-title">
            {mode === "replyAll" ? "Reply All Draft" : mode === "forward" ? "Forward Draft" : "Reply Draft"}
          </span>
        </div>
        <div className="reply-draft-header-actions">
          <div className="reply-mode-switcher">
            <select
              id="reply-mode"
              aria-label="Reply mode"
              title="Switch reply mode"
              className="reply-mode-select"
              value={mode}
              disabled={isSending}
              onChange={(e) => changeMode(e.target.value as ReplyMode)}
            >
              <option value="reply">Reply</option>
              <option value="replyAll">Reply All</option>
              <option value="forward">Forward</option>
            </select>
            <span className="reply-mode-chevron" aria-hidden="true">
              <Icon name="chevronDown" size={14} />
            </span>
          </div>
          {onPopout && draftId && (
            <button
              type="button"
              className="btn-triage btn-popout"
              title="Open in New Window"
              aria-label="Pop out reply draft into new window"
              disabled={!localDraft.ready || !localDraft.owned || isSending || isGenerating}
              onClick={() => void localDraft.handoff((key) => onPopout(key, selectedAccountId))}
            >
              <Icon name="popout" size={14} />
              <span>Pop out</span>
            </button>
          )}
        </div>
      </div>
      <div className="form-row">
        <label className="form-label" htmlFor="reply-From">From</label>
        <select
          id="reply-From"
          className="form-input form-input-mono"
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
            className="form-input form-input-mono"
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
          onClick={() => {
            cancelAutoGhost();
            setShowPreview(true);
          }}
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
      {isGenerating && (
        <div className="ai-draft-status-bar" role="status">
          <Icon name="sparkle" size={14} />
          <span>Generating draft…</span>
        </div>
      )}
      <div
        className={`ghost-editor-wrap ${showGhostText ? "has-ghost" : ""} ${
          isUntouchedForwardBody ? "is-forward-ghost" : ""
        }`}
      >
        {showGhostLoading && (
          <div
            className={`ghost-editor-overlay ghost-editor-loading ${
              isUntouchedForwardBody ? "is-inline-block" : ""
            }`}
            aria-live="polite"
          >
            <span className="hearth-icon-label">
              <Icon name="sparkle" size={14} />
              <span>{ghostLoadingLabel}</span>
            </span>
          </div>
        )}
        {showGhostText && (
          <div
            role="button"
            tabIndex={-1}
            aria-label="Apply AI suggested draft"
            title="Click or press Tab to apply suggested draft"
            className={`ghost-editor-overlay ghost-editor-text ${
              isUntouchedForwardBody ? "is-inline-block" : ""
            }`}
            onMouseDown={(e) => {
              e.preventDefault();
            }}
            onClick={acceptGhostDraft}
          >
            {ghostDraft}
          </div>
        )}
        <textarea
          ref={bodyRef}
          disabled={isSending}
          className="ai-draft-editor"
          aria-label="Reply draft body"
          placeholder={showGhostText || showGhostLoading ? "" : "Review or edit your reply before clicking Send..."}
          value={bodyText}
          onKeyDown={handleTextareaKeyDown}
          onChange={(e) => {
            const next = e.target.value;
            setBodyText(next);
            if (ghostDraft !== null || isAutoDrafting) {
              cancelAutoGhost();
            }
            if (awaitingConfirm) {
              setAwaitingConfirm(false);
            }
          }}
        />
        {showGhostText && (
          <div className="ghost-hint-pill">
            <button
              type="button"
              className="btn-triage ghost-accept-btn"
              onClick={acceptGhostDraft}
            >
              <KeyboardHint>Tab</KeyboardHint>
              <span>or Click to apply</span>
            </button>
            <span className="ghost-hint-sep" aria-hidden="true">
              ·
            </span>
            <button
              type="button"
              className="ghost-dismiss-btn"
              onClick={() => {
                cancelAutoGhost();
                bodyRef.current?.focus();
              }}
            >
              <KeyboardHint>Esc</KeyboardHint>
              <span>dismiss</span>
            </button>
          </div>
        )}
      </div>

      {draftResponse && !isSending && <DraftSuggestion response={draftResponse}
        onInsert={() => { const el = bodyRef.current; const start = el?.selectionStart ?? bodyText.length; const end = el?.selectionEnd ?? start; setBodyText(bodyText.slice(0, start) + draftResponse.body_text + bodyText.slice(end)); setDraftResponse(null); setAwaitingConfirm(false); }}
        onReplace={() => { setBodyText(draftResponse.body_text); setDraftResponse(null); setAwaitingConfirm(false); }}
        onDismiss={() => setDraftResponse(null)} />}
      {sent && (
        <div className="ai-draft-status-bar is-sent" role="status">
          <Icon name="check" size={14} />
          <span>Sent</span>
        </div>
      )}
      {awaitingConfirm && (
        <div className="ai-draft-confirm" role="alert">
          <span className="ai-draft-confirm-copy">
            <Icon name="send" size={14} />
            <span>
              Confirm sending reply to <span className="type-mono">{toRaw}</span>? Press{" "}
              <KeyboardHint>⌘↵</KeyboardHint> again or click Send.
            </span>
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
              <Icon name="send" size={14} />
              <span>Confirm Send</span>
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
        <span className="ai-draft-footer-hint">
          Replying as{" "}
          <strong className="reply-footer-addr type-mono">
            {selectedAccountEmail || selectedAccountId || "none"}
          </strong>{" "}
          to{" "}
          <span className="reply-footer-addr type-mono">
            {toRaw || "no recipients"}
          </span>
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
            <Icon name="send" size={14} />
            <span>{isSending ? "Sending..." : "Send"}</span>
            <KeyboardHint>⌘↵</KeyboardHint>
          </button>
        </div>
      </div>
      </fieldset>}
    </section>
  );
}
