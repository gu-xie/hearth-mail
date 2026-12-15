import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import { formatShortcut } from "../shared/platform";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { hearthApi } from "../../contracts/commands";
import type {
  Account,
  ContactSearchRequest,
  ContactSuggestion,
  DraftRequest,
  DraftResponse,
  DraftTone,
  EmailAddress,
  Message,
  PrivacyBadge,
  QueuedSendRequest,
  QueueSendResult,
  SendMessageRequest,
  SendResult,
} from "../../contracts/types";
import {
  DEFAULT_DRAFT_TONE,
  DRAFT_TONES,
  buildDraftRequest,
  buildForwardedHtmlPayload,
  buildSendMessageRequest,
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
import {
  hasRichFormatting,
  htmlToPlainText,
  prepareOutgoingBody,
  sanitizeOutgoingHtml,
  type QuotedForwardPayload,
} from "./composeHtml";
import { useSelfAliases } from "./selfAliases";
import { DraftRequestPreview, DraftSuggestion } from "./DraftReview";
import { RecipientAutocompleteInput } from "./RecipientAutocompleteInput";
import { RichTextEditor, type RichTextEditorHandle } from "./RichTextEditor";
import {
  resolveDraftBody,
  useLocalDraft,
  useDraftClose,
  type DraftCloseRef,
  type ReplyLocalDraft,
} from "./localDraftStore";
import { splitForwardBody } from "./ghostAutocomplete";
import { useGhostAutocomplete } from "./useGhostAutocomplete";
import {
  clearIdempotencyKey,
  generateIdempotencyKey,
  loadOrCreateIdempotencyKey,
} from "./sendSafety";
import "./compose.css";

const replyEditorHandleMap = new WeakMap<HTMLElement, RichTextEditorHandle>();

/** Looks up the imperative RichTextEditorHandle for a mounted ReplyDraftCard editor element. */
export function getReplyDraftEditorHandle(
  el: HTMLElement | null | undefined,
): RichTextEditorHandle | undefined {
  return el ? replyEditorHandleMap.get(el) : undefined;
}

export interface ReplyDraftState {
  body: string;
  bodyHtml?: string;
  quotedForwardHeader?: string;
  quotedForwardHtml?: string;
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
  draftingEnabled?: boolean;
  selfAddress?: string | null;
  threadCategory?: string | null;
  onGenerateDraft?: (req: DraftRequest) => Promise<DraftResponse>;
  onCancelDraftRequest?: (requestId: string) => Promise<void>;
  onSearchContacts?: (req: ContactSearchRequest) => Promise<ContactSuggestion[]>;
  onForgetContact?: (email: string) => Promise<boolean>;
  onSend?: (req: SendMessageRequest) => Promise<SendResult | void>;
  /** Configured send delay in seconds (0 = immediate send; > 0 = queue via onQueueSend). */
  sendDelaySeconds?: number;
  onQueueSend?: (req: QueuedSendRequest) => Promise<QueueSendResult>;
  onQueued?: (result: QueueSendResult) => void;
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
  autoDraftOnOpen = true,
  autoDraftOnReply = true,
  draftingEnabled = true,
  selfAddress = null,
  threadCategory = null,
  onGenerateDraft = hearthApi.generateDraft,
  onCancelDraftRequest,
  onSearchContacts,
  onForgetContact,
  onSend = hearthApi.sendMessage,
  sendDelaySeconds = 0,
  onQueueSend,
  onQueued,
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
  const defaultForwardHtmlPayload = useMemo(
    () => (message ? buildForwardedHtmlPayload(message) : null),
    [message],
  );
  const [tone, setTone] = useState<DraftTone>(initialTone);
  const [instruction, setInstruction] = useState("");
  const [mode, setMode] = useState<ReplyMode>(initialDraft?.mode ?? initialMode);
  const [quotedForward, setQuotedForward] = useState<QuotedForwardPayload | null>(() => {
    if (initialDraft?.quotedForwardHtml && initialDraft?.quotedForwardHeader) {
      return {
        headerText: initialDraft.quotedForwardHeader,
        bodyHtml: initialDraft.quotedForwardHtml,
      };
    }
    if (!initialDraft && !initialBody && initialMode === "forward" && defaultForwardHtmlPayload) {
      return defaultForwardHtmlPayload;
    }
    return null;
  });
  const [bodyText, setBodyText] = useState(() => {
    if (initialDraft) return initialDraft.body;
    if (initialBody) return initialBody;
    if (initialMode === "forward" && message) {
      return defaultForwardHtmlPayload ? "" : formatForwardedBody(message);
    }
    return "";
  });
  const [editorHtml, setEditorHtml] = useState(initialDraft?.bodyHtml ?? "");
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
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() =>
    loadOrCreateIdempotencyKey(draftId),
  );
  const idempotencyKeyRef = useRef(idempotencyKey);
  idempotencyKeyRef.current = idempotencyKey;
  const requestVersion = useRef(0);
  const sendLock = useRef(false);
  const editorRef = useRef<RichTextEditorHandle>(null);
  const suppressGhostBodyChangeRef = useRef(false);
  const recipientsEditedRef = useRef(false);
  const restoredEnvelopeRef = useRef(Boolean(initialDraft));
  const lastActionSeq = useRef(actionSeq);
  const bodyTextRef = useRef(bodyText);
  bodyTextRef.current = bodyText;
  const quotedForwardRef = useRef(quotedForward);
  quotedForwardRef.current = quotedForward;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const autoDraftEnabled = autoDraftOnOpen && autoDraftOnReply && draftingEnabled;
  const effectiveCancelDraftRequest =
    onCancelDraftRequest ??
    (onGenerateDraft === hearthApi.generateDraft
      ? hearthApi.cancelDraftRequest
      : undefined);
  const defaultForwardBody = useMemo(
    () => (message ? formatForwardedBody(message) : ""),
    [message],
  );
  const quotedForwardPlainTail = useMemo(
    () =>
      quotedForward
        ? `\n\n${quotedForward.headerText.trim()}\n\n${htmlToPlainText(quotedForward.bodyHtml)}`
        : "",
    [quotedForward],
  );
  const { note: editableNote, tail: forwardTail } = useMemo(() => {
    if (quotedForward) {
      return { note: bodyText, tail: quotedForwardPlainTail };
    }
    return splitForwardBody(bodyText, defaultForwardBody, mode);
  }, [bodyText, defaultForwardBody, mode, quotedForward, quotedForwardPlainTail]);
  const isUntouchedForwardBody =
    mode === "forward" && editableNote.length === 0 && forwardTail.length > 0;
  const computedEnvelope = useMemo(
    () => (message ? replyEnvelope(message, effectiveSelfEmails, mode) : null),
    [message, effectiveSelfEmails, mode],
  );
  const candidateRecipients = useMemo(
    () => (computedEnvelope?.ambiguous ? replyCandidates(message, effectiveSelfEmails) : []),
    [computedEnvelope?.ambiguous, message, effectiveSelfEmails],
  );
  const persistedBodyHtml = useMemo(
    () =>
      hasRichFormatting(editorHtml)
        ? sanitizeOutgoingHtml(editorHtml)
        : undefined,
    [editorHtml],
  );
  const savedDraft = useMemo<ReplyLocalDraft>(
    () => ({
      body: bodyText,
      ...(persistedBodyHtml !== undefined ? { bodyHtml: persistedBodyHtml } : {}),
      ...(quotedForward
        ? {
            quotedForwardHeader: quotedForward.headerText,
            quotedForwardHtml: quotedForward.bodyHtml,
          }
        : {}),
      to: toRaw,
      cc: ccRaw,
      bcc: bccRaw,
      mode,
      tone,
      instruction,
      accountId: selectedAccountId,
      messageId: message?.id,
    }),
    [
      bodyText,
      persistedBodyHtml,
      quotedForward,
      toRaw,
      ccRaw,
      bccRaw,
      mode,
      tone,
      instruction,
      selectedAccountId,
      message?.id,
    ],
  );
  const localDraft = useLocalDraft<ReplyLocalDraft>(
    draftId,
    savedDraft,
    (draft) => {
      const resolved = resolveDraftBody(draft);
      setTone(draft.tone);
      setInstruction(draft.instruction);
      const sameTargetedAction =
        actionSeq !== undefined && draft.messageId === message?.id && draft.mode === initialMode;
      if (actionSeq === undefined || sameTargetedAction) {
        if (resolved.quotedForward) {
          setQuotedForward(resolved.quotedForward);
        } else if (draft.mode !== "forward" || resolved.plainText || resolved.bodyHtml) {
          setQuotedForward(null);
        }
        if (resolved.plainText || resolved.bodyHtml || resolved.quotedForward || initialMode !== "forward") {
          setBodyText(resolved.plainText);
          setEditorHtml(resolved.bodyHtml ?? "");
          if (resolved.bodyHtml) {
            editorRef.current?.setContentFromHtml(resolved.bodyHtml);
          } else {
            editorRef.current?.setContentFromPlainText(resolved.plainText);
          }
        }
        setToRaw(draft.to);
        setCcRaw(draft.cc);
        setBccRaw(draft.bcc);
        setMode(draft.mode);
        if (draft.accountId) setSelectedAccountId(draft.accountId);
        restoredEnvelopeRef.current = true;
      } else if (resolved.plainText || resolved.bodyHtml || resolved.quotedForward) {
        if (initialMode === "forward" && resolved.quotedForward) {
          setQuotedForward(resolved.quotedForward);
        }
        setBodyText(resolved.plainText);
        setEditorHtml(resolved.bodyHtml ?? "");
        if (resolved.bodyHtml) {
          editorRef.current?.setContentFromHtml(resolved.bodyHtml);
        } else {
          editorRef.current?.setContentFromPlainText(resolved.plainText);
        }
      }
    },
    !!(initialBody || initialDraft || (initialMode === "forward" && message)),
  );
  useDraftClose(closeRef, isSending || isDiscarding, localDraft);
  useEffect(() => {
    const handle = editorRef.current;
    const el = handle?.getEditorElement?.();
    if (handle && el) {
      replyEditorHandleMap.set(el, handle);
    }
  });
  useEffect(() => {
    const key = loadOrCreateIdempotencyKey(draftId);
    idempotencyKeyRef.current = key;
    setIdempotencyKey(key);
  }, [draftId]);

  useEffect(() => {
    setIsGenerating(false);
    setShowPreview(false);
    if (!collapsed) {
      const editor = editorRef.current;
      editor?.scrollIntoView?.({ block: "nearest" });
      if (editor) {
        const currentText = editor.getPlainText();
        const { note } = quotedForwardRef.current
          ? { note: currentText }
          : splitForwardBody(currentText, defaultForwardBody, modeRef.current);
        const caretPos = modeRef.current === "forward" ? note.length : currentText.length;
        editor.focus(caretPos);
      }
    }
    return () => { requestVersion.current++; };
  }, [collapsed, threadId, accountId, localDraft.ready, defaultForwardBody]);

  useEffect(() => {
    if (!computedEnvelope || recipientsEditedRef.current || restoredEnvelopeRef.current || mode === "forward") return;
    setToRaw(formatEmailAddresses(computedEnvelope.to));
    setCcRaw(formatEmailAddresses(computedEnvelope.cc));
  }, [computedEnvelope, mode]);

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
  const effectiveValidationBody = quotedForward
    ? `${bodyText}${quotedForwardPlainTail}`
    : bodyText;
  const validation = validateComposeSend({
    accountId: selectedAccountId,
    toRaw,
    ccRaw,
    bccRaw,
    subject: sendSubject,
    bodyText: effectiveValidationBody,
  });
  const validationErrors = validation.errors;
  const canSend = validation.valid && !isSending && !isGenerating && localDraft.ready && localDraft.owned && !localDraft.pendingSend;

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
        suggestionKind: "manual",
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

  const handleAcceptGhost = useCallback(
    (nextFullBody: string, nextCaretPos: number, acceptedText: string) => {
      const ed = editorRef.current;
      if (ed) {
        suppressGhostBodyChangeRef.current = true;
        try {
          const insertOffset = Math.max(0, nextCaretPos - acceptedText.length);
          ed.setSelectionRange(insertOffset, insertOffset);
          ed.insertPlainText(acceptedText);
          ed.focus(nextCaretPos);
        } finally {
          suppressGhostBodyChangeRef.current = false;
        }
      } else {
        setBodyText(nextFullBody);
      }
      setAwaitingConfirm(false);
    },
    [],
  );

  const ghost = useGhostAutocomplete({
    enableInitialGhost: true,
    enabled: autoDraftEnabled,
    privacyBadgeReady: privacyBadge !== null,
    leaseOwned: localDraft.ready && localDraft.owned && !localDraft.pendingSend,
    suspended:
      collapsed ||
      sent ||
      isDiscarding ||
      showPreview ||
      isGenerating ||
      draftResponse !== null ||
      envelopeSyncPending,
    skippedByContext: autoGhostSkippedByContext,
    hasInvalidRecipients: hasInvalidDraftRecipients,
    recipientsEdited: recipientsEditedRef.current,
    note: editableNote,
    tail: forwardTail,
    replyMode: draftReplyMode,
    threadId,
    messageId: message?.id ?? null,
    accountId: selectedAccountId,
    subject: sendSubject,
    recipientsSig,
    to: parsedToList,
    cc: parsedCcList,
    tone,
    threadContext,
    selfAddress: resolvedSelfAddress,
    category: threadCategory ?? null,
    editorRef,
    onGenerateDraft,
    onCancelDraftRequest: effectiveCancelDraftRequest,
    onAcceptGhost: handleAcceptGhost,
  });

  useEffect(() => {
    if (actionSeq === undefined || actionSeq === lastActionSeq.current) return;
    lastActionSeq.current = actionSeq;
    recipientsEditedRef.current = false;
    restoredEnvelopeRef.current = false;
    ghost.resetInitialTracking();
    setMode(initialMode);
    setToRaw(formatEmailAddresses(to));
    setCcRaw(formatEmailAddresses(cc));
    setBccRaw("");
    setSelectedAccountId(accountId);
    setCollapsed(false);
    setAwaitingConfirm(false);
    setErrorMsg(null);
    setSent(false);
    const editor = editorRef.current;
    editor?.scrollIntoView?.({ block: "nearest" });
    if (initialMode === "forward" && defaultForwardHtmlPayload) {
      setQuotedForward(defaultForwardHtmlPayload);
      editor?.focus(bodyTextRef.current.length);
    } else if (
      initialMode === "forward" &&
      Boolean(message) &&
      !bodyTextRef.current.trim()
    ) {
      setQuotedForward(null);
      const fwd = formatForwardedBody(message!);
      setBodyText(fwd);
      setEditorHtml("");
      editor?.setContentFromPlainText(fwd);
      editor?.focus(0);
    } else if (initialMode !== "forward") {
      setQuotedForward(null);
      if (defaultForwardBody && bodyTextRef.current === defaultForwardBody) {
        setBodyText("");
        setEditorHtml("");
        editor?.setContentFromPlainText("");
      }
      editor?.focus("end");
    } else {
      setQuotedForward(null);
      if (editor) {
        const { note } = splitForwardBody(
          bodyTextRef.current,
          defaultForwardBody,
          "forward",
        );
        editor.focus(note.length);
      }
    }
  }, [
    actionSeq,
    initialMode,
    to,
    cc,
    accountId,
    message,
    defaultForwardBody,
    defaultForwardHtmlPayload,
    ghost.resetInitialTracking,
  ]);

  function changeMode(next: ReplyMode) {
    const envelope = replyEnvelope(message, effectiveSelfEmails, next);
    recipientsEditedRef.current = false;
    restoredEnvelopeRef.current = false;
    ghost.resetInitialTracking();
    setMode(next);
    setToRaw(formatEmailAddresses(envelope.to));
    setCcRaw(formatEmailAddresses(envelope.cc));
    setBccRaw("");
    if (next === "forward" && defaultForwardHtmlPayload) {
      setQuotedForward(defaultForwardHtmlPayload);
      editorRef.current?.focus(bodyText.length);
    } else if (next === "forward" && !bodyText.trim() && message) {
      setQuotedForward(null);
      const fwd = formatForwardedBody(message);
      setBodyText(fwd);
      setEditorHtml("");
      editorRef.current?.setContentFromPlainText(fwd);
      editorRef.current?.focus(0);
    } else if (next !== "forward") {
      setQuotedForward(null);
      if (defaultForwardBody && bodyText === defaultForwardBody) {
        setBodyText("");
        setEditorHtml("");
        editorRef.current?.setContentFromPlainText("");
      }
    } else {
      setQuotedForward(null);
      if (editorRef.current) {
        const { note } = splitForwardBody(bodyText, defaultForwardBody, "forward");
        editorRef.current.setSelectionRange(note.length, note.length);
      }
    }
    setAwaitingConfirm(false);
  }

  async function handleGenerateDraft() {
    ghost.cancelGhost();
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
    const activeKey = idempotencyKeyRef.current || loadOrCreateIdempotencyKey(draftId);
    idempotencyKeyRef.current = activeKey;
    setErrorMsg(null);
    setAwaitingConfirm(false);
    ghost.cancelGhost();
    sendLock.current = true;
    setIsSending(true);
    setSent(false);
    try {
      if (!await localDraft.beginSend()) return;
      const liveHtml = editorRef.current?.getHtml() ?? editorHtml;
      const livePlain = editorRef.current?.getPlainText() ?? bodyText;
      const outgoing = prepareOutgoingBody({
        editorHtml: liveHtml,
        plainTextFallback: livePlain,
        quotedForward: mode === "forward" ? quotedForward : null,
      });

      if (sendDelaySeconds > 0) {
        const sendReq = buildSendMessageRequest({
          accountId: selectedAccountId,
          to: validation.to,
          cc: validation.cc,
          bcc: validation.bcc,
          subject: sendSubject,
          bodyText: outgoing.bodyText,
          bodyHtml: outgoing.bodyHtml ?? null,
          inReplyToMessageId: mode === "forward" ? null : inReplyToMessageId,
          threadId: mode === "forward" ? null : threadId,
          explicitUserSendAction: true,
        });
        const queueFn = onQueueSend ?? hearthApi.queueSend;
        const queueResult = await queueFn({
          ...sendReq,
          idempotency_key: activeKey,
          draft_id: draftId ?? null,
          kind: mode === "forward" ? "forward" : "reply",
        });
        clearIdempotencyKey(draftId);
        const nextKey = generateIdempotencyKey();
        idempotencyKeyRef.current = nextKey;
        setIdempotencyKey(nextKey);
        requestVersion.current++;
        setBodyText("");
        setEditorHtml("");
        setQuotedForward(null);
        editorRef.current?.setContentFromPlainText("");
        setInstruction(""); setDraftResponse(null); setShowPreview(false);
        setSent(true);
        const removed = await localDraft.clear();
        if (queueResult.status === "sent") {
          onSent?.(queueResult.send_result ?? undefined);
        } else if (onQueued) {
          onQueued(queueResult);
        } else {
          onSent?.(undefined);
        }
        if (!removed) onStorageError?.();
        return;
      }

      const result = await executeExplicitSend(
        {
          accountId: selectedAccountId,
          to: validation.to,
          cc: validation.cc,
          bcc: validation.bcc,
          subject: sendSubject,
          bodyText: outgoing.bodyText,
          bodyHtml: outgoing.bodyHtml ?? null,
          inReplyToMessageId: mode === "forward" ? null : inReplyToMessageId,
          threadId: mode === "forward" ? null : threadId,
          explicitUserSendAction: true,
        },
        onSend,
      );
      if (draftId && !result) throw new Error("No send confirmation was returned.");
      clearIdempotencyKey(draftId);
      const nextKey = generateIdempotencyKey();
      idempotencyKeyRef.current = nextKey;
      setIdempotencyKey(nextKey);
      requestVersion.current++;
      setBodyText("");
      setEditorHtml("");
      setQuotedForward(null);
      editorRef.current?.setContentFromPlainText("");
      setInstruction(""); setDraftResponse(null); setShowPreview(false);
      setSent(true);
      const removed = await localDraft.clear();
      onSent?.(result);
      if (!removed) onStorageError?.();
    } catch (err) {
      if (sendDelaySeconds > 0) {
        await localDraft.recoverSend();
        setErrorMsg(
          err instanceof Error ? err.message : "Could not queue message to send.",
        );
      } else {
        setErrorMsg(
          `The send outcome is unknown. Check Sent before retrying. ${err instanceof Error ? err.message : ""}`,
        );
      }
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
    clearIdempotencyKey(draftId);
    const nextKey = generateIdempotencyKey();
    idempotencyKeyRef.current = nextKey;
    setIdempotencyKey(nextKey);
    requestVersion.current++;
    ghost.cancelGhost();
    setIsGenerating(false);
    setShowPreview(false);
    setSent(false);
    setBodyText("");
    setEditorHtml("");
    setQuotedForward(null);
    editorRef.current?.setContentFromPlainText("");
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
      if (event.nativeEvent.isComposing || ghost.isComposing()) return;
      if (event.target instanceof HTMLSelectElement) return;
      event.preventDefault();
      event.stopPropagation();
      if (awaitingConfirm) setAwaitingConfirm(false);
      else if (showPreview) setShowPreview(false);
      else if (draftResponse) setDraftResponse(null);
      else if (ghost.isActive) ghost.dismissGhost();
      else if (!isSending) {
        requestVersion.current++;
        ghost.cancelGhost();
        setIsGenerating(false);
        if (!closeRef) setCollapsed(true);
        const liveHtml = editorRef.current?.getHtml() ?? editorHtml;
        const livePlain = editorRef.current?.getPlainText() ?? bodyText;
        const collapseBodyHtml = hasRichFormatting(liveHtml)
          ? sanitizeOutgoingHtml(liveHtml)
          : undefined;
        onCollapse?.({
          body: livePlain,
          ...(collapseBodyHtml !== undefined ? { bodyHtml: collapseBodyHtml } : {}),
          ...(quotedForward
            ? {
                quotedForwardHeader: quotedForward.headerText,
                quotedForwardHtml: quotedForward.bodyHtml,
              }
            : {}),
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

  const showGhostText = Boolean(ghost.ghostText);
  const showForwardInlineBlock = Boolean(
    showGhostText &&
      mode === "forward" &&
      forwardTail.length > 0 &&
      (isUntouchedForwardBody || ghost.ghostText?.includes("\n")),
  );
  const showGhostLoading = Boolean(
    ghost.isAutoDrafting &&
      ghost.activeGhostKind === "initial_ghost" &&
      !showGhostText &&
      editableNote.trim().length === 0,
  );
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
              onClick={() => {
                ghost.cancelGhost();
                void localDraft.handoff((key) => onPopout(key, selectedAccountId));
              }}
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
        <div className="form-row form-row-recipients" key={label}>
          <label className="form-label" htmlFor={`reply-${label}`}>{label}</label>
          <RecipientAutocompleteInput
            id={`reply-${label}`}
            disabled={isSending}
            value={value}
            fromAccountId={selectedAccountId}
            accounts={accounts}
            selfAliases={declaredAliases}
            placeholder={label === "To" ? "Choose a recipient" : "Optional"}
            onSearchContacts={onSearchContacts}
            onForgetContact={onForgetContact}
            onChange={(nextValue) => {
              recipientsEditedRef.current = true;
              setValue(nextValue);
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
            ghost.cancelGhost();
            setShowPreview(true);
          }}
        >
          {!isGenerating && <Icon name={draftResponse ? "sync" : "sparkle"} />}
          {isGenerating
            ? "Generating..."
            : draftResponse
              ? "Regenerate AI Draft"
              : "Draft with AI"}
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
      <RichTextEditor
        ref={editorRef}
        ariaLabel="Reply draft body"
        disabled={
          isSending ||
          sent ||
          isDiscarding ||
          !localDraft.owned ||
          localDraft.pendingSend
        }
        placeholder="Write your message, or draft with AI…"
        initialHtml={editorHtml || null}
        initialText={bodyText}
        quotedForward={mode === "forward" ? quotedForward : null}
        ghostText={ghost.ghostText}
        ghostLoading={showGhostLoading}
        ghostLoadingLabel={ghostLoadingLabel}
        isForwardInlineGhost={isUntouchedForwardBody || showForwardInlineBlock}
        onAcceptGhost={() => {
          ghost.acceptGhost();
        }}
        onDismissGhost={() => {
          ghost.dismissGhost();
        }}
        onKeyDown={ghost.handleEditorKeyDown}
        onSelectionChange={ghost.handleSelectionChange}
        onFocus={ghost.handleFocus}
        onBlur={ghost.handleBlur}
        onCompositionStart={ghost.handleCompositionStart}
        onCompositionEnd={({ html, plainText, selectionStart, selectionEnd }) => {
          setBodyText(plainText);
          setEditorHtml(html);
          const nextNote = quotedForward
            ? plainText
            : splitForwardBody(plainText, defaultForwardBody, mode).note;
          ghost.handleCompositionEnd(nextNote, selectionStart, selectionEnd);
        }}
        onChange={({ html, plainText, selectionStart, selectionEnd }) => {
          setBodyText(plainText);
          setEditorHtml(html);
          if (!suppressGhostBodyChangeRef.current) {
            const nextNote = quotedForward
              ? plainText
              : splitForwardBody(plainText, defaultForwardBody, mode).note;
            ghost.handleBodyChange(nextNote, selectionStart, selectionEnd);
          }
          if (awaitingConfirm) {
            setAwaitingConfirm(false);
          }
        }}
      />

      {draftResponse && !isSending && (
        <DraftSuggestion
          response={draftResponse}
          onInsert={() => {
            const ed = editorRef.current;
            if (ed) {
              ed.insertPlainText(draftResponse.body_text);
              ed.focus();
            } else {
              setBodyText((prev) => prev + draftResponse.body_text);
            }
            setDraftResponse(null);
            setAwaitingConfirm(false);
          }}
          onReplace={() => {
            const ed = editorRef.current;
            if (ed) {
              ed.replaceWithPlainText(draftResponse.body_text);
              ed.focus();
            } else {
              setBodyText(draftResponse.body_text);
              setEditorHtml("");
            }
            setDraftResponse(null);
            setAwaitingConfirm(false);
          }}
          onDismiss={() => setDraftResponse(null)}
        />
      )}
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
              <KeyboardHint>{formatShortcut({ mod: true, key: "Enter" })}</KeyboardHint> again or click Send.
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
            <KeyboardHint>{formatShortcut({ mod: true, key: "Enter" })}</KeyboardHint>
          </button>
        </div>
      </div>
      </fieldset>}
    </section>
  );
}
