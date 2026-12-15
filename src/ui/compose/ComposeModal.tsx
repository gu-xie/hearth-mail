import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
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
  buildSendMessageRequest,
  executeExplicitSend,
  formatRecipientStrings,
  validateComposeSend,
} from "./helpers";
import {
  hasRichFormatting,
  htmlToPlainText,
  prepareOutgoingBody,
  sanitizeOutgoingHtml,
  type QuotedForwardPayload,
} from "./composeHtml";
import { DraftRequestPreview, DraftSuggestion } from "./DraftReview";
import { RecipientAutocompleteInput } from "./RecipientAutocompleteInput";
import { RichTextEditor, type RichTextEditorHandle } from "./RichTextEditor";
import { useSelfAliases } from "./selfAliases";
import {
  draftIdForAccount,
  resolveDraftBody,
  useLocalDraft,
  useDraftClose,
  type ComposeLocalDraft,
  type DraftCloseRef,
} from "./localDraftStore";
import { useGhostAutocomplete } from "./useGhostAutocomplete";
import {
  checkSendIntent,
  classifySendError,
  clearIdempotencyKey,
  generateIdempotencyKey,
  loadOrCreateIdempotencyKey,
  migrateIdempotencyKey,
  sendMessageWithIdempotency,
  type SendIntentCheckResult,
  type SendSafetyOutcome,
} from "./sendSafety";
import "./compose.css";

const composeEditorHandleMap = new WeakMap<HTMLElement, RichTextEditorHandle>();

/** Looks up the imperative RichTextEditorHandle for a mounted ComposeModal editor element. */
export function getComposeModalEditorHandle(
  el: HTMLElement | null | undefined,
): RichTextEditorHandle | undefined {
  return el ? composeEditorHandleMap.get(el) : undefined;
}

export interface ComposeModalProps {
  isOpen: boolean;
  draftId?: string;
  closeRef?: DraftCloseRef;
  onPopout?: (id: string, accountId: string) => Promise<void>;
  accounts: Account[];
  initialAccountId?: string | null;
  initialTo?: string;
  initialCc?: string;
  initialBcc?: string;
  initialSubject?: string;
  initialBody?: string;
  initialBodyHtml?: string;
  initialQuotedForward?: QuotedForwardPayload | null;
  initialTone?: DraftTone;
  privacyBadge?: PrivacyBadge | null;
  autoDraftOnOpen?: boolean;
  autoDraftOnReply?: boolean;
  draftingEnabled?: boolean;
  onGenerateDraft?: (req: DraftRequest) => Promise<DraftResponse>;
  onCancelDraftRequest?: (requestId: string) => Promise<void>;
  onSearchContacts?: (req: ContactSearchRequest) => Promise<ContactSuggestion[]>;
  onForgetContact?: (email: string) => Promise<boolean>;
  onSend?: (req: SendMessageRequest) => Promise<SendResult | void>;
  onSendWithIdempotency?: (
    req: SendMessageRequest,
    idempotencyKey: string,
  ) => Promise<SendResult | void>;
  /** Configured send delay in seconds (0 = immediate send; > 0 = queue via onQueueSend). */
  sendDelaySeconds?: number;
  onQueueSend?: (req: QueuedSendRequest) => Promise<QueueSendResult>;
  onQueued?: (result: QueueSendResult) => void;
  onCheckSent?: (idempotencyKey: string) => Promise<SendIntentCheckResult>;
  onClose?: () => void;
  onDiscard?: () => void;
  onSent?: (result: SendResult | void) => void;
  onStorageError?: () => void;
}

export function ComposeModal({
  isOpen,
  draftId,
  accounts,
  initialAccountId = null,
  initialTo = "",
  initialCc = "",
  initialBcc = "",
  initialSubject = "",
  initialBody = "",
  initialBodyHtml,
  initialQuotedForward = null,
  initialTone = DEFAULT_DRAFT_TONE,
  privacyBadge = null,
  autoDraftOnOpen = true,
  autoDraftOnReply = true,
  draftingEnabled = true,
  onGenerateDraft = hearthApi.generateDraft,
  onCancelDraftRequest,
  onSearchContacts,
  onForgetContact,
  onSend,
  onSendWithIdempotency,
  sendDelaySeconds = 0,
  onQueueSend,
  onQueued,
  onCheckSent = checkSendIntent,
  onClose,
  onDiscard,
  onSent,
  onStorageError,
  onPopout,
  closeRef,
}: ComposeModalProps) {
  const declaredAliases = useSelfAliases();
  const defaultAccountId =
    initialAccountId ?? accounts[0]?.id ?? "";

  const [accountId, setAccountId] = useState(defaultAccountId);
  const [toRaw, setToRaw] = useState(initialTo);
  const [ccRaw, setCcRaw] = useState(initialCc);
  const [bccRaw, setBccRaw] = useState(initialBcc);
  const [subject, setSubject] = useState(initialSubject);
  const [bodyText, setBodyText] = useState(initialBody);
  const [editorHtml, setEditorHtml] = useState(initialBodyHtml ?? "");
  const [quotedForward, setQuotedForward] = useState<QuotedForwardPayload | null>(
    initialQuotedForward ?? null,
  );
  const [tone, setTone] = useState<DraftTone>(initialTone);
  const [instruction, setInstruction] = useState("");
  const [draftResponse, setDraftResponse] = useState<DraftResponse | null>(
    null,
  );
  const [isGenerating, setIsGenerating] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const [isDiscarding, setIsDiscarding] = useState(false);
  const [awaitingConfirm, setAwaitingConfirm] = useState(false);
  const [checkedSent, setCheckedSent] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [sendOutcome, setSendOutcome] = useState<SendSafetyOutcome>("idle");
  const [isCheckingSent, setIsCheckingSent] = useState(false);
  const [checkSentNotice, setCheckSentNotice] = useState<string | null>(null);
  const [editingWhileUnknown, setEditingWhileUnknown] = useState(false);
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() =>
    loadOrCreateIdempotencyKey(draftId),
  );

  const [showPreview, setShowPreview] = useState(false);
  const [sent, setSent] = useState(false);
  const requestVersion = useRef(0);
  const sendLock = useRef(false);
  const activeDraftIdRef = useRef(draftId);
  const idempotencyKeyRef = useRef(idempotencyKey);
  idempotencyKeyRef.current = idempotencyKey;
  const toRef = useRef<HTMLInputElement>(null);
  const editorRef = useRef<RichTextEditorHandle>(null);
  const suppressGhostBodyChangeRef = useRef(false);
  const persistedBodyHtml = useMemo(
    () =>
      hasRichFormatting(editorHtml)
        ? sanitizeOutgoingHtml(editorHtml)
        : undefined,
    [editorHtml],
  );
  const savedDraft = useMemo<ComposeLocalDraft>(
    () => ({
      accountId,
      toRaw,
      ccRaw,
      bccRaw,
      subject,
      bodyText,
      ...(persistedBodyHtml !== undefined ? { bodyHtml: persistedBodyHtml } : {}),
      ...(quotedForward
        ? {
            quotedForwardHeader: quotedForward.headerText,
            quotedForwardHtml: quotedForward.bodyHtml,
          }
        : {}),
      tone,
      instruction,
    }),
    [
      accountId,
      toRaw,
      ccRaw,
      bccRaw,
      subject,
      bodyText,
      persistedBodyHtml,
      quotedForward,
      tone,
      instruction,
    ],
  );
  const localDraft = useLocalDraft<ComposeLocalDraft>(
    draftId,
    savedDraft,
    (draft) => {
      const resolved = resolveDraftBody(draft);
      if (typeof draft.accountId === "string") setAccountId(draft.accountId);
      if (typeof draft.toRaw === "string") setToRaw(draft.toRaw);
      if (typeof draft.ccRaw === "string") setCcRaw(draft.ccRaw);
      if (typeof draft.bccRaw === "string") setBccRaw(draft.bccRaw);
      if (typeof draft.subject === "string") setSubject(draft.subject);
      setBodyText(resolved.plainText);
      setEditorHtml(resolved.bodyHtml ?? "");
      setQuotedForward(resolved.quotedForward ?? null);
      if (resolved.bodyHtml) {
        editorRef.current?.setContentFromHtml(resolved.bodyHtml);
      } else {
        editorRef.current?.setContentFromPlainText(resolved.plainText);
      }
      if (draft.tone) setTone(draft.tone);
      if (typeof draft.instruction === "string") setInstruction(draft.instruction);
    },
    !!(
      initialTo ||
      initialCc ||
      initialBcc ||
      initialSubject ||
      initialBody ||
      initialBodyHtml ||
      initialQuotedForward
    ),
  );

  useEffect(() => {
    if (!accountId && !initialAccountId && accounts.length > 0) {
      setAccountId(accounts[0].id);
    }
  }, [accountId, initialAccountId, accounts]);

  useEffect(() => {
    activeDraftIdRef.current = draftId;
    const key = loadOrCreateIdempotencyKey(draftId);
    idempotencyKeyRef.current = key;
    setIdempotencyKey(key);
  }, [draftId]);

  useEffect(() => {
    if (localDraft.pendingSend && !isSending && !sent) {
      setSendOutcome((prev) => (prev === "idle" ? "unknown" : prev));
    }
  }, [localDraft.pendingSend, isSending, sent]);

  const [present, setPresent] = useState(isOpen);
  const overlayRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);

  const prefersReducedMotion = () =>
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const restoreFocus = () => {
    const focused = document.activeElement;
    const prev = previousFocus.current;
    previousFocus.current = null;
    const focusInOverlay = Boolean(focused && overlayRef.current?.contains(focused));
    const prevUsable = Boolean(
      prev &&
        prev !== document.body &&
        prev.isConnected &&
        !prev.closest("[inert], .is-exiting, [hidden]"),
    );
    if (prevUsable && (!focused || focused === document.body || focusInOverlay)) {
      prev!.focus({ preventScroll: true });
    }
    if (
      document.activeElement instanceof HTMLElement &&
      overlayRef.current?.contains(document.activeElement)
    ) {
      document.activeElement.blur();
    }
  };

  useLayoutEffect(() => {
    if (isOpen && !wasOpen.current) {
      previousFocus.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setPresent(true);
    } else if (!isOpen && wasOpen.current) {
      restoreFocus();
      if (prefersReducedMotion()) {
        setPresent(false);
      }
    }
    wasOpen.current = isOpen;
  }, [isOpen]);

  useEffect(() => {
    if (isOpen || !present) return;
    const timer = window.setTimeout(() => setPresent(false), 240);
    return () => window.clearTimeout(timer);
  }, [isOpen, present]);

  useEffect(() => () => {
    if (wasOpen.current) restoreFocus();
  }, []);

  useDraftClose(closeRef, isSending || isDiscarding, localDraft);
  useEffect(() => {
    const handle = editorRef.current;
    const el = handle?.getEditorElement?.();
    if (handle && el) {
      composeEditorHandleMap.set(el, handle);
    }
  });
  useEffect(() => {
    if (isOpen) {
      setSent(false);
      if (toRaw.trim() && editorRef.current) {
        editorRef.current.focus("end");
      } else if (toRef.current) {
        toRef.current.focus();
      } else {
        dialogRef.current?.focus({ preventScroll: true });
      }
    } else {
      requestVersion.current++;
      setIsGenerating(false);
      setShowPreview(false);
      setAwaitingConfirm(false);
    }
    return () => { requestVersion.current++; };
  }, [isOpen, present, localDraft.ready]);

  const selectedAccount = accounts.find((a) => a.id === accountId);
  const selfAddress = selectedAccount
    ? selectedAccount.display_name
      ? `${selectedAccount.display_name} <${selectedAccount.email}>`
      : selectedAccount.email
    : null;
  const formattedTo = useMemo(() => formatRecipientStrings(toRaw), [toRaw]);
  const formattedCc = useMemo(() => formatRecipientStrings(ccRaw), [ccRaw]);
  const recipientsSig = `${formattedTo.join(";")}||${formattedCc.join(";")}`;
  const sendBlockedBySafety =
    (localDraft.pendingSend && !editingWhileUnknown) || sendOutcome === "unknown";
  const effectiveCancelDraftRequest =
    onCancelDraftRequest ??
    (onGenerateDraft === hearthApi.generateDraft
      ? hearthApi.cancelDraftRequest
      : undefined);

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
    enableInitialGhost: false,
    enabled: autoDraftOnOpen && autoDraftOnReply && draftingEnabled,
    privacyBadgeReady: privacyBadge !== null,
    leaseOwned: localDraft.ready && localDraft.owned && !localDraft.pendingSend,
    suspended:
      !isOpen ||
      sent ||
      isDiscarding ||
      showPreview ||
      isGenerating ||
      draftResponse !== null ||
      sendBlockedBySafety,
    skippedByContext: false,
    hasInvalidRecipients: false,
    recipientsEdited: false,
    note: bodyText,
    tail: "",
    replyMode: "compose",
    threadId: null,
    messageId: null,
    accountId,
    subject,
    recipientsSig,
    to: formattedTo,
    cc: formattedCc,
    tone,
    threadContext: null,
    selfAddress,
    category: null,
    allowContinuationOnEmptyNoteWithSubject: true,
    editorRef,
    onGenerateDraft,
    onCancelDraftRequest: effectiveCancelDraftRequest,
    onAcceptGhost: handleAcceptGhost,
  });

  const quotedForwardPlainTail = useMemo(
    () =>
      quotedForward
        ? `\n\n${quotedForward.headerText.trim()}\n\n${htmlToPlainText(quotedForward.bodyHtml)}`
        : "",
    [quotedForward],
  );
  const effectiveValidationBody = quotedForward
    ? `${bodyText}${quotedForwardPlainTail}`
    : bodyText;

  if (!isOpen && !present) {
    return null;
  }

  const validation = validateComposeSend({
    accountId,
    toRaw,
    ccRaw,
    bccRaw,
    subject,
    bodyText: effectiveValidationBody,
  });

  const promptParts = [instruction.trim(), subject.trim() ? `Subject: ${subject.trim()}` : "", toRaw.trim() ? `Recipients: ${toRaw.trim()}` : ""].filter(Boolean);
  const draftRequest = buildDraftRequest({
    accountId,
    threadId: null,
    prompt: promptParts.join("\n") || `Draft a ${tone} new email message.`,
    threadContext: bodyText.trim() || null,
    tone,
    to: formattedTo,
    cc: formattedCc,
    subject: subject.trim() || null,
    selfAddress,
    suggestionKind: "manual",
  });

  async function handleGenerateAiDraft() {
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

  async function dispatchSend(req: SendMessageRequest, key: string): Promise<SendResult | void> {
    if (onSendWithIdempotency) {
      return onSendWithIdempotency(req, key);
    }
    if (onSend) {
      return onSend(req);
    }
    return sendMessageWithIdempotency(req, key);
  }

  async function completeConfirmedSend(result: SendResult | void) {
    clearIdempotencyKey(activeDraftIdRef.current);
    const nextKey = generateIdempotencyKey();
    idempotencyKeyRef.current = nextKey;
    setIdempotencyKey(nextKey);
    requestVersion.current++;
    setToRaw(""); setCcRaw(""); setBccRaw(""); setSubject(""); setBodyText(""); setEditorHtml(""); setQuotedForward(null);
    editorRef.current?.setContentFromPlainText("");
    setInstruction(""); setDraftResponse(null); setShowPreview(false);
    setSent(true);
    setSendOutcome("sent");
    setErrorMsg(null);
    setCheckSentNotice(null);
    setCheckedSent(false);
    setEditingWhileUnknown(false);
    const removed = await localDraft.clear();
    onSent?.(result);
    if (!removed) onStorageError?.();
  }

  async function completeQueuedSend(result: QueueSendResult) {
    clearIdempotencyKey(activeDraftIdRef.current);
    const nextKey = generateIdempotencyKey();
    idempotencyKeyRef.current = nextKey;
    setIdempotencyKey(nextKey);
    requestVersion.current++;
    setToRaw(""); setCcRaw(""); setBccRaw(""); setSubject(""); setBodyText(""); setEditorHtml(""); setQuotedForward(null);
    editorRef.current?.setContentFromPlainText("");
    setInstruction(""); setDraftResponse(null); setShowPreview(false);
    setSent(true);
    setSendOutcome("sent");
    setErrorMsg(null);
    setCheckSentNotice(null);
    setCheckedSent(false);
    setEditingWhileUnknown(false);
    const removed = await localDraft.clear();
    if (onQueued) {
      onQueued(result);
    } else {
      onSent?.(undefined);
    }
    if (!removed) onStorageError?.();
  }

  async function handleExplicitSendClick() {
    if (
      sendLock.current ||
      isGenerating ||
      isCheckingSent ||
      !localDraft.ready ||
      !localDraft.owned ||
      sendBlockedBySafety
    ) {
      return;
    }
    const check = validateComposeSend({
      accountId,
      toRaw,
      ccRaw,
      bccRaw,
      subject,
      bodyText: effectiveValidationBody,
    });
    if (!check.valid) {
      setErrorMsg(check.errors[0]);
      setAwaitingConfirm(false);
      return;
    }

    const activeKey = idempotencyKeyRef.current || loadOrCreateIdempotencyKey(activeDraftIdRef.current);
    idempotencyKeyRef.current = activeKey;
    setErrorMsg(null);
    setCheckSentNotice(null);
    setAwaitingConfirm(false);
    setEditingWhileUnknown(false);
    ghost.cancelGhost();
    sendLock.current = true;
    setIsSending(true);
    setSendOutcome("sending");
    setSent(false);
    try {
      if (!await localDraft.beginSend()) {
        setSendOutcome("idle");
        return;
      }
      const liveHtml = editorRef.current?.getHtml() ?? editorHtml;
      const livePlain = editorRef.current?.getPlainText() ?? bodyText;
      const outgoing = prepareOutgoingBody({
        editorHtml: liveHtml,
        plainTextFallback: livePlain,
        quotedForward,
      });

      if (sendDelaySeconds > 0) {
        const sendReq = buildSendMessageRequest({
          accountId,
          to: check.to,
          cc: check.cc,
          bcc: check.bcc,
          subject: subject.trim(),
          bodyText: outgoing.bodyText,
          bodyHtml: outgoing.bodyHtml ?? null,
          explicitUserSendAction: true,
        });
        const queueFn = onQueueSend ?? hearthApi.queueSend;
        const queueResult = await queueFn({
          ...sendReq,
          idempotency_key: activeKey,
          draft_id: activeDraftIdRef.current ?? null,
          kind: quotedForward ? "forward" : "new",
        });
        if (queueResult.status === "sent") {
          await completeConfirmedSend(queueResult.send_result ?? undefined);
        } else {
          await completeQueuedSend(queueResult);
        }
        return;
      }

      const result = await executeExplicitSend(
        {
          accountId,
          to: check.to,
          cc: check.cc,
          bcc: check.bcc,
          subject: subject.trim(),
          bodyText: outgoing.bodyText,
          bodyHtml: outgoing.bodyHtml ?? null,
          explicitUserSendAction: true,
        },
        (req) => dispatchSend(req, activeKey),
      );
      if (draftId && !result) throw new Error("No send confirmation was returned.");
      await completeConfirmedSend(result);
    } catch (err) {
      if (sendDelaySeconds > 0) {
        await localDraft.recoverSend();
        setSendOutcome("failed");
        setErrorMsg(err instanceof Error ? err.message : "Could not queue message to send.");
      } else {
        const classified = classifySendError(err);
        if (classified.kind === "failed") {
          await localDraft.recoverSend();
          setSendOutcome("failed");
          setErrorMsg(classified.message);
        } else {
          setSendOutcome("unknown");
          setErrorMsg(
            `The send outcome is unknown. Check Sent before retrying. ${classified.message}`,
          );
        }
      }
    } finally {
      sendLock.current = false;
      setIsSending(false);
    }
  }

  async function handleCheckSent() {
    if (isSending || isCheckingSent) return;
    const activeKey = idempotencyKeyRef.current;
    if (!activeKey) return;
    setIsCheckingSent(true);
    setCheckSentNotice(null);
    try {
      const checkResult = await onCheckSent(activeKey);
      if (checkResult.found_in_sent || checkResult.status === "sent") {
        await completeConfirmedSend({
          provider_message_id: checkResult.provider_message_id ?? activeKey,
          provider_thread_id: "",
          sent_at: new Date().toISOString(),
        });
        return;
      }
      await localDraft.recoverSend();
      setSendOutcome("failed");
      setEditingWhileUnknown(false);
      setErrorMsg(null);
      setCheckedSent(false);
      setCheckSentNotice(
        checkResult.error_message ??
          "Not found in Sent. You can keep editing or retry sending safely.",
      );
    } catch (err) {
      setSendOutcome("unknown");
      setCheckSentNotice(
        `Could not check Sent: ${err instanceof Error ? err.message : "Unknown error."} Your draft is preserved locally.`,
      );
    } finally {
      setIsCheckingSent(false);
    }
  }

  async function handleKeepEditing() {
    const recovered = await localDraft.recoverSend();
    if (recovered) {
      setEditingWhileUnknown(true);
      setSendOutcome("unknown");
    }
  }

  function handleClose() {
    if (sendLock.current) return;
    requestVersion.current++;
    ghost.cancelGhost();
    setIsGenerating(false);
    setShowPreview(false);
    if (onPopout && draftId && !sent) {
      void localDraft.releaseForClose(() => { onClose?.(); }, "Could not save the draft. Continue editing here.");
      return;
    }
    onClose?.();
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
    clearIdempotencyKey(activeDraftIdRef.current);
    const nextKey = generateIdempotencyKey();
    idempotencyKeyRef.current = nextKey;
    setIdempotencyKey(nextKey);
    requestVersion.current++;
    ghost.cancelGhost();
    setIsGenerating(false);
    setShowPreview(false);
    setSent(false);
    setSendOutcome("idle");
    setCheckSentNotice(null);
    setCheckedSent(false);
    setEditingWhileUnknown(false);
    setToRaw("");
    setCcRaw("");
    setBccRaw("");
    setSubject("");
    setBodyText("");
    setEditorHtml("");
    setQuotedForward(null);
    editorRef.current?.setContentFromPlainText("");
    setInstruction("");
    setDraftResponse(null);
    setAwaitingConfirm(false);
    setErrorMsg(null);
    onDiscard?.();
    onClose?.();
    sendLock.current = false;
    setIsDiscarding(false);
  }

  function handleEditorKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!isOpen) return;
    if (event.key === "Escape") {
      if (event.nativeEvent.isComposing || ghost.isComposing()) return;
      if (event.target instanceof HTMLSelectElement) return;
      event.preventDefault();
      event.stopPropagation();
      if (awaitingConfirm) setAwaitingConfirm(false);
      else if (showPreview) setShowPreview(false);
      else if (draftResponse) setDraftResponse(null);
      else if (ghost.isActive) ghost.dismissGhost();
      else if (!isSending) handleClose();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      if (
        !validation.valid ||
        isGenerating ||
        isSending ||
        isCheckingSent ||
        !localDraft.ready ||
        !localDraft.owned ||
        sendBlockedBySafety
      ) {
        setErrorMsg(
          sendBlockedBySafety
            ? "Check Sent before retrying."
            : (validation.errors[0] ?? "Fix fields before sending."),
        );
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
      ref={overlayRef}
      className={`hearth-compose-root overlay ${isOpen ? "is-open" : "is-exiting"}`}
      aria-hidden={!isOpen || undefined}
      inert={!isOpen || undefined}
      onAnimationEnd={(e) => {
        if (!isOpen && e.target === e.currentTarget) {
          setPresent(false);
        }
      }}
      onClick={(e) => {
        if (isOpen && e.target === e.currentTarget) {
          handleClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        className="compose-modal"
        role="dialog"
        aria-modal="true"
        aria-label="New Message"
        tabIndex={-1}
        onKeyDown={handleEditorKeyDown}
      >
        <div className="modal-header">
          <span className="modal-header-title">
            <Icon name="mail" size={14} />
            <span>New Message</span>
          </span>
          <div className="modal-header-actions">
            {onPopout && draftId && (
              <button
                type="button"
                className="btn-triage btn-popout"
                title="Open in New Window"
                aria-label="Pop out message into new window"
                disabled={!localDraft.ready || !localDraft.owned || isSending || isGenerating}
                onClick={() => {
                  ghost.cancelGhost();
                  void localDraft.handoff((key) => onPopout(key, accountId));
                }}
              >
                <Icon name="popout" size={14} />
                <span>Pop out</span>
              </button>
            )}
            <button
              type="button"
              className="btn-icon"
              aria-label="Close compose modal"
              title={onPopout ? "Close and keep edits locally. Resume drafts from the command palette (⌘K)." : "Close"}
              disabled={isSending}
              onClick={handleClose}
            >
              <Icon name="close" size={14} />
            </button>
          </div>
        </div>

        {localDraft.error && <div className="ai-draft-error" role="status">{localDraft.error}</div>}
        {(localDraft.pendingSend || sendOutcome === "unknown" || sendOutcome === "failed") &&
          !isSending &&
          !sent &&
          localDraft.owned && (
            <div
              className={`send-safety-banner ${sendOutcome === "failed" ? "is-failed" : ""}`}
              role="alert"
            >
              <p className="send-safety-message hearth-icon-label">
                <Icon name="warning" size={14} />
                <span>
                  {sendOutcome === "failed"
                    ? (errorMsg ?? checkSentNotice ?? "Message was not sent. Your draft is preserved.")
                    : (errorMsg ??
                      "Delivery may have completed. Check Sent for this message before retrying.")}
                </span>
              </p>
              {checkSentNotice && sendOutcome === "unknown" && (
                <p className="send-safety-status" role="status">
                  {checkSentNotice}
                </p>
              )}
              <div className="send-safety-actions">
                <button
                  type="button"
                  className="btn-triage primary"
                  disabled={isCheckingSent}
                  onClick={() => void handleCheckSent()}
                >
                  {isCheckingSent ? "Checking Sent..." : "Check Sent"}
                </button>
                {sendOutcome === "failed" ? (
                  <>
                    <button
                      type="button"
                      className="btn-send-explicit"
                      disabled={!validation.valid || isCheckingSent || isGenerating}
                      onClick={() => void handleExplicitSendClick()}
                    >
                      Retry send
                    </button>
                    <button
                      type="button"
                      className="btn-triage"
                      onClick={() => {
                        setSendOutcome("idle");
                        setErrorMsg(null);
                        setCheckSentNotice(null);
                      }}
                    >
                      Keep editing
                    </button>
                  </>
                ) : (
                  localDraft.pendingSend && (
                    <button
                      type="button"
                      className="btn-triage"
                      disabled={isCheckingSent}
                      onClick={() => void handleKeepEditing()}
                    >
                      Keep editing
                    </button>
                  )
                )}
              </div>
              {sendOutcome === "unknown" && (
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
                    disabled={!checkedSent || isCheckingSent}
                    onClick={() =>
                      void localDraft.recoverSend().then((ok) => {
                        if (ok) {
                          setCheckedSent(false);
                          setEditingWhileUnknown(false);
                          setSendOutcome("failed");
                          setErrorMsg(null);
                          setCheckSentNotice(
                            "Verified manually. You can keep editing or retry sending.",
                          );
                        }
                      })
                    }
                  >
                    Allow retry
                  </button>
                </div>
              )}
            </div>
          )}
        {!localDraft.ready ? <div className="ai-draft-status-bar" role="status">Loading local draft…</div> : <fieldset className="compose-fieldset" disabled={sent || isDiscarding || !localDraft.owned || (localDraft.pendingSend && !editingWhileUnknown)}>
        <div className="form-row">
          <label className="form-label" htmlFor="compose-from">
            From
          </label>
          <select
            disabled={isSending}
            id="compose-from"
            className="form-input form-input-mono"
            value={accountId}
            onChange={(e) => {
              const next = e.target.value;
              if (!draftId) { setAccountId(next); return; }
              const nextDraftId = draftIdForAccount(draftId, next);
              void localDraft.migrate(nextDraftId, { ...savedDraft, accountId: next }).then(ok => {
                if (ok) {
                  const migratedKey = migrateIdempotencyKey(
                    activeDraftIdRef.current,
                    nextDraftId,
                    idempotencyKeyRef.current,
                  );
                  activeDraftIdRef.current = nextDraftId;
                  idempotencyKeyRef.current = migratedKey;
                  setIdempotencyKey(migratedKey);
                  setAccountId(next);
                  setAwaitingConfirm(false);
                }
              });
            }}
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

        <div className="form-row form-row-recipients">
          <label className="form-label" htmlFor="compose-to">
            To
          </label>
          <RecipientAutocompleteInput
            id="compose-to"
            inputRef={toRef}
            disabled={isSending}
            placeholder="recipient@example.com"
            value={toRaw}
            fromAccountId={accountId}
            accounts={accounts}
            selfAliases={declaredAliases}
            onSearchContacts={onSearchContacts}
            onForgetContact={onForgetContact}
            onChange={(nextValue) => {
              setToRaw(nextValue);
              setAwaitingConfirm(false);
            }}
          />
        </div>

        <div className="form-row form-row-recipients">
          <label className="form-label" htmlFor="compose-cc">
            Cc
          </label>
          <RecipientAutocompleteInput
            id="compose-cc"
            disabled={isSending}
            placeholder="Optional Cc recipients..."
            value={ccRaw}
            fromAccountId={accountId}
            accounts={accounts}
            selfAliases={declaredAliases}
            onSearchContacts={onSearchContacts}
            onForgetContact={onForgetContact}
            onChange={(nextValue) => {
              setCcRaw(nextValue);
              setAwaitingConfirm(false);
            }}
          />
        </div>

        <div className="form-row form-row-recipients">
          <label className="form-label" htmlFor="compose-bcc">
            Bcc
          </label>
          <RecipientAutocompleteInput
            id="compose-bcc"
            disabled={isSending}
            placeholder="Optional Bcc recipients..."
            value={bccRaw}
            fromAccountId={accountId}
            accounts={accounts}
            selfAliases={declaredAliases}
            onSearchContacts={onSearchContacts}
            onForgetContact={onForgetContact}
            onChange={(nextValue) => {
              setBccRaw(nextValue);
              setAwaitingConfirm(false);
            }}
          />
        </div>

        <div className="form-row">
          <label className="form-label" htmlFor="compose-subject">
            Subject
          </label>
          <input
            disabled={isSending}
            id="compose-subject"
            type="text"
            className="form-input form-input-subject"
            placeholder="Subject line..."
            value={subject}
            onChange={(e) => {
              setSubject(e.target.value);
              setAwaitingConfirm(false);
              ghost.notifySubjectEdited();
            }}
          />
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
            onClick={() => {
              ghost.cancelGhost();
              setShowPreview(true);
            }}
          >
            {!isGenerating && <Icon name="sparkle" />}
            {isGenerating ? "Generating..." : "Draft with AI"}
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

        {showPreview && <DraftRequestPreview request={draftRequest} badge={privacyBadge} onConfirm={() => void handleGenerateAiDraft()} onCancel={() => setShowPreview(false)} />}
        {isGenerating && (
          <div className="ai-draft-status-bar" role="status">
            <Icon name="sparkle" size={14} />
            <span>Generating draft…</span>
          </div>
        )}
        <RichTextEditor
          ref={editorRef}
          id="compose-body"
          className="compose-body-editor"
          ariaLabel="Message body"
          disabled={
            isSending ||
            sent ||
            isDiscarding ||
            !localDraft.owned ||
            (localDraft.pendingSend && !editingWhileUnknown)
          }
          placeholder="Write your message, or draft with AI…"
          initialHtml={editorHtml || null}
          initialText={bodyText}
          quotedForward={quotedForward}
          ghostText={ghost.ghostText}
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
            ghost.handleCompositionEnd(plainText, selectionStart, selectionEnd);
          }}
          onChange={({ html, plainText, selectionStart, selectionEnd }) => {
            setBodyText(plainText);
            setEditorHtml(html);
            if (!suppressGhostBodyChangeRef.current) {
              ghost.handleBodyChange(plainText, selectionStart, selectionEnd);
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
                Confirm sending this message? Press <KeyboardHint>⌘↵</KeyboardHint>{" "}
                again or click Send.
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
                disabled={!validation.valid || isSending || isGenerating || isCheckingSent || sendBlockedBySafety}
                onClick={() => void handleExplicitSendClick()}
              >
                <Icon name="send" size={14} />
                <span>Confirm Send</span>
              </button>
            </div>
          </div>
        )}

        {errorMsg && sendOutcome !== "unknown" && sendOutcome !== "failed" && (
          <div className="ai-draft-error" role="status">
            {errorMsg}
          </div>
        )}

        <div className="ai-draft-footer">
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
              disabled={!validation.valid || isSending || isGenerating || isCheckingSent || sendBlockedBySafety}
              onClick={() => void handleExplicitSendClick()}
            >
              <Icon name="send" size={14} />
              <span>{isSending ? "Sending..." : "Send"}</span>
              <KeyboardHint>⌘↵</KeyboardHint>
            </button>
          </div>
        </div>
        </fieldset>}
      </div>
    </div>
  );
}
