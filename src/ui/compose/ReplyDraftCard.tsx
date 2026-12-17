import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import {
  formatCompactShortcut,
  formatShortcut,
  savedOnDeviceLabel,
} from "../shared/platform";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
} from "react";
import { hearthApi } from "../../contracts/commands";
import type {
  Account,
  ContactSearchRequest,
  ContactSuggestion,
  DraftRequest,
  DraftResponse,
  DraftSyncState,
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
  buildForwardedHtmlPayload,
  buildQuotedReplyPayload,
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
  buildAiActionDraftRequest,
  isDraftCancelledError,
  isDraftingOfflineError,
  type AiAvailabilityStatus,
  type AiPromptScope,
  type AiRewriteAction,
} from "./aiStatus";
import {
  hasRichFormatting,
  htmlToPlainText,
  prepareOutgoingBody,
  sanitizeDraftHtml,
  sanitizeForwardHtml,
  type QuotedForwardPayload,
} from "./composeHtml";
import { AttachmentChipStrip } from "./AttachmentChipStrip";
import {
  INLINE_IMAGE_PICKER_ACCEPT,
  type DraftAttachmentApi,
  type DraftAttachmentMeta,
} from "./attachmentTypes";
import {
  extractDroppedFilesAndFolders,
  useDraftAttachments,
} from "./useDraftAttachments";
import { useSelfAliases } from "./selfAliases";
import { PrivacyBadgePill } from "./PrivacyBadgePill";
import { RecipientAutocompleteInput } from "./RecipientAutocompleteInput";
import { RichTextEditor, type RichTextEditorHandle } from "./RichTextEditor";
import { SendLaterMenu } from "./SendLaterMenu";
import {
  formatSignatureHtml,
  formatSignaturePlainText,
  getAccountSignature,
  useAccountSignature,
} from "./signatureStore";
import {
  readLocalDraft,
  resolveDraftBody,
  resolveDraftConflict,
  useLocalDraft,
  useDraftClose,
  type DeletedDraftSnapshot,
  type DraftCloseRef,
  type DraftConflictChoice,
  type DraftOrigin,
  type ReplyLocalDraft,
} from "./localDraftStore";
import { splitForwardBody } from "./ghostAutocomplete";
import { useGhostAutocomplete } from "./useGhostAutocomplete";
import { classifyGhostError, type GhostErrorSummary } from "./ghostDiagnostics";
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
  quotedReplyExpanded?: boolean;
  attachments?: DraftAttachmentMeta[];
  sendFailureNotice?: string;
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
  initialPendingAiDraft?: { body: string; aiLabel?: string } | null;
  quotedReply?: { attribution: string; bodyText: string } | null;
  message?: Message;
  selfEmails?: string[];
  initialTone?: DraftTone;
  demoMode?: boolean;
  attachmentApi?: DraftAttachmentApi;
  releaseAttachmentsOnDiscard?: boolean;
  privacyBadge?: PrivacyBadge | null;
  autoDraftOnOpen?: boolean;
  autoDraftOnReply?: boolean;
  draftingEnabled?: boolean;
  selfAddress?: string | null;
  threadCategory?: string | null;
  onGenerateDraft?: (req: DraftRequest) => Promise<DraftResponse>;
  onCancelDraftRequest?: (requestId: string) => Promise<void>;
  onOpenAiSettings?: () => void;
  onSearchContacts?: (req: ContactSearchRequest) => Promise<ContactSuggestion[]>;
  onForgetContact?: (email: string) => Promise<boolean>;
  onSend?: (req: SendMessageRequest) => Promise<SendResult | void>;
  /** Configured send delay in seconds (0 = immediate send; > 0 = queue via onQueueSend). */
  sendDelaySeconds?: number;
  /** Whether the OS background send helper is currently active (shown in Send Later menu footer). */
  helperActive?: boolean;
  onQueueSend?: (req: QueuedSendRequest) => Promise<QueueSendResult>;
  onQueued?: (result: QueueSendResult) => void;
  onCollapse?: (draft: ReplyDraftState) => void;
  onDiscard?: () => void;
  onDraftDiscarded?: (snapshot: DeletedDraftSnapshot) => void;
  onSent?: (result: SendResult | void) => void;
  onStorageError?: () => void;
  /** Phase 4 Gmail draft sync state (drives header "Saved to Gmail" vs "Saved on this Mac/PC"). */
  draftSyncState?: DraftSyncState | null;
  /** Schedule a debounced push after local edits are persisted. */
  onScheduleDraftSyncPush?: (draftId: string) => void;
  /** Flush a push immediately on Cmd/Ctrl+S or composer close. */
  onFlushDraftSyncPush?: (draftId: string, trigger?: "save_now" | "close") => void;
  /** Delete remote Gmail draft copy on discard, schedule, or account switch. */
  onDeleteRemoteGmailDraft?: (accountId: string, gmailDraftId: string) => void;
  /** Resolve a Gmail draft conflict from the composer banner. */
  onResolveGmailConflict?: (
    draftId: string,
    choice: DraftConflictChoice,
  ) => Promise<void> | void;
}

function formatConflictRelativeTime(updatedAtMs: number): string {
  if (!updatedAtMs || !Number.isFinite(updatedAtMs) || updatedAtMs <= 0) {
    return "just now";
  }
  const diffMs = Math.max(0, Date.now() - updatedAtMs);
  if (diffMs < 60_000) return "just now";
  if (diffMs < 3_600_000) {
    const mins = Math.floor(diffMs / 60_000);
    return `${mins} minute${mins === 1 ? "" : "s"} ago`;
  }
  if (diffMs < 86_400_000) {
    const hrs = Math.floor(diffMs / 3_600_000);
    return `${hrs} hour${hrs === 1 ? "" : "s"} ago`;
  }
  return new Date(updatedAtMs).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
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
  initialPendingAiDraft = null,
  quotedReply,
  message,
  selfEmails = [],
  initialTone = DEFAULT_DRAFT_TONE,
  demoMode = false,
  attachmentApi,
  releaseAttachmentsOnDiscard = false,
  privacyBadge = null,
  autoDraftOnOpen = true,
  autoDraftOnReply = true,
  draftingEnabled = true,
  selfAddress = null,
  threadCategory = null,
  onGenerateDraft = hearthApi.generateDraft,
  onCancelDraftRequest,
  onOpenAiSettings,
  onSearchContacts,
  onForgetContact,
  onSend = hearthApi.sendMessage,
  sendDelaySeconds = 0,
  helperActive = true,
  onQueueSend,
  onQueued,
  onCollapse,
  onDiscard,
  onDraftDiscarded,
  onSent,
  onStorageError,
  onPopout,
  closeRef,
  draftSyncState = null,
  onScheduleDraftSyncPush,
  onFlushDraftSyncPush,
  onDeleteRemoteGmailDraft,
  onResolveGmailConflict,
}: ReplyDraftCardProps) {
  const declaredAliases = useSelfAliases();
  const effectiveSelfEmails = useMemo(
    () => mergeSelfEmails(selfEmails, declaredAliases),
    [selfEmails, declaredAliases],
  );
  const [selectedAccountId, setSelectedAccountId] = useState(
    initialDraft?.accountId ?? accountId,
  );
  const defaultForwardHtmlPayload = useMemo(() => {
    if (!message) return null;
    const base = buildForwardedHtmlPayload(message);
    if (!base) return null;
    // Keep forwarded HTML in draft mode so any original `cid:` images become
    // `data-hearth-orig-cid` placeholders (zero `src` in draft state).
    const draftBodyHtml = sanitizeForwardHtml(base.bodyHtml, { mode: "draft" });
    return {
      headerText: base.headerText,
      bodyHtml: draftBodyHtml || base.bodyHtml,
    };
  }, [message]);
  const [mode, setMode] = useState<ReplyMode>(initialDraft?.mode ?? initialMode);
  const [quotedForward, setQuotedForward] = useState<QuotedForwardPayload | null>(() => {
    if (initialDraft?.quotedForwardHtml && initialDraft?.quotedForwardHeader) {
      return {
        headerText: initialDraft.quotedForwardHeader,
        bodyHtml: initialDraft.quotedForwardHtml,
      };
    }
    if (
      !initialDraft &&
      !initialBody &&
      initialMode === "forward" &&
      defaultForwardHtmlPayload
    ) {
      return defaultForwardHtmlPayload;
    }
    return null;
  });

  const initialComputedBody = useMemo(() => {
    if (initialDraft) return initialDraft.body;
    if (initialBody) return initialBody;
    if (initialMode === "forward" && message) {
      return defaultForwardHtmlPayload ? "" : formatForwardedBody(message);
    }
    return "";
  }, [initialDraft, initialBody, initialMode, message, defaultForwardHtmlPayload]);

  const [bodyText, setBodyText] = useState(initialComputedBody);
  const [editorHtml, setEditorHtml] = useState(initialDraft?.bodyHtml ?? "");
  const [cleanBodyText, setCleanBodyText] = useState(
    initialPendingAiDraft?.body ?? initialComputedBody,
  );
  const [cleanEditorHtml, setCleanEditorHtml] = useState(initialDraft?.bodyHtml ?? "");
  const [toRaw, setToRaw] = useState(initialDraft?.to ?? formatEmailAddresses(to));
  const [ccRaw, setCcRaw] = useState(initialDraft?.cc ?? formatEmailAddresses(cc));
  const [bccRaw, setBccRaw] = useState(initialDraft?.bcc ?? "");
  const [ccOpen, setCcOpen] = useState(() =>
    Boolean((initialDraft?.cc ?? formatEmailAddresses(cc)).trim()),
  );
  const [bccOpen, setBccOpen] = useState(() =>
    Boolean((initialDraft?.bcc ?? "").trim()),
  );
  const [quotedReplyExpanded, setQuotedReplyExpanded] = useState(
    Boolean(initialDraft?.quotedReplyExpanded),
  );
  const [origin, setOrigin] = useState<DraftOrigin>(
    initialPendingAiDraft ? "ai-drafted" : "hand-written",
  );
  const [aiLabel, setAiLabel] = useState<string | undefined>(
    initialPendingAiDraft?.aiLabel,
  );
  const [pendingAiReply, setPendingAiReply] = useState(Boolean(initialPendingAiDraft));
  const [restoredPendingAiDraft, setRestoredPendingAiDraft] = useState<{
    body: string;
    aiLabel?: string;
  } | null>(null);
  const [aiOffline, setAiOffline] = useState(false);
  const [ghostError, setGhostError] = useState<GhostErrorSummary | null>(null);
  const [isDiffActive, setIsDiffActive] = useState(false);

  const [isSending, setIsSending] = useState(false);
  const [isDiscarding, setIsDiscarding] = useState(false);
  const [resolvingConflict, setResolvingConflict] = useState(false);
  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator !== "undefined" ? navigator.onLine !== false : true,
  );
  const [sendLaterOpen, setSendLaterOpen] = useState(false);
  const [checkedSent, setCheckedSent] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [sendFailureNotice, setSendFailureNotice] = useState<string | null>(
    initialDraft?.sendFailureNotice ?? null,
  );
  const [isDragOver, setIsDragOver] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [sent, setSent] = useState(false);
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() =>
    loadOrCreateIdempotencyKey(draftId),
  );

  const accountSignature = useAccountSignature(selectedAccountId);
  const aiStatus: AiAvailabilityStatus = !draftingEnabled
    ? "disabled"
    : aiOffline
      ? "offline"
      : "ready";

  const showCcRow = ccOpen || ccRaw.trim().length > 0;
  const showBccRow = bccOpen || bccRaw.trim().length > 0;

  const idempotencyKeyRef = useRef(idempotencyKey);
  idempotencyKeyRef.current = idempotencyKey;
  const sendLock = useRef(false);
  const ccRef = useRef<HTMLInputElement>(null);
  const bccRef = useRef<HTMLInputElement>(null);
  const sendLaterBtnRef = useRef<HTMLButtonElement | null>(null);
  const pendingFocusFieldRef = useRef<"cc" | "bcc" | null>(null);
  const editorRef = useRef<RichTextEditorHandle>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const forwardCidMapRef = useRef<
    Record<string, { attachmentId: string; contentId: string }>
  >({});
  const forwardHydratedKeyRef = useRef<string | null>(null);
  const suppressGhostBodyChangeRef = useRef(false);
  const isDiffActiveRef = useRef(false);
  const originRef = useRef<DraftOrigin>(origin);
  originRef.current = origin;
  const aiAcceptedBaselineLenRef = useRef<number | null>(null);
  const recipientsEditedRef = useRef(false);
  const restoredEnvelopeRef = useRef(Boolean(initialDraft));
  const restoredDraftRef = useRef(false);
  const signatureAutoInsertedRef = useRef(false);
  const startedPendingAiKeyRef = useRef<string | null>(null);
  const activeAiRequestIdRef = useRef<string | null>(null);
  const lastActionSeq = useRef(actionSeq);
  const bodyTextRef = useRef(bodyText);
  bodyTextRef.current = bodyText;
  const quotedForwardRef = useRef(quotedForward);
  quotedForwardRef.current = quotedForward;
  const modeRef = useRef(mode);
  modeRef.current = mode;

  const revealAndFocusCc = useCallback(() => {
    if (ccOpen || ccRaw.trim().length > 0) {
      ccRef.current?.focus();
      return;
    }
    pendingFocusFieldRef.current = "cc";
    setCcOpen(true);
  }, [ccOpen, ccRaw]);

  const revealAndFocusBcc = useCallback(() => {
    if (bccOpen || bccRaw.trim().length > 0) {
      bccRef.current?.focus();
      return;
    }
    pendingFocusFieldRef.current = "bcc";
    setBccOpen(true);
  }, [bccOpen, bccRaw]);

  useEffect(() => {
    if (pendingFocusFieldRef.current === "cc" && showCcRow) {
      pendingFocusFieldRef.current = null;
      ccRef.current?.focus();
    } else if (pendingFocusFieldRef.current === "bcc" && showBccRow) {
      pendingFocusFieldRef.current = null;
      bccRef.current?.focus();
    }
  }, [showCcRow, showBccRow]);

  useEffect(() => {
    setAiOffline(false);
    setGhostError(null);
  }, [draftingEnabled, privacyBadge]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, []);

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
    () =>
      computedEnvelope?.ambiguous
        ? replyCandidates(message, effectiveSelfEmails)
        : [],
    [computedEnvelope?.ambiguous, message, effectiveSelfEmails],
  );
  const sendSubject =
    mode === "forward"
      ? /^fwd?:/i.test(subject)
        ? subject
        : `Fwd: ${subject || "(No subject)"}`
      : deriveReplySubject(subject);

  const handleForwardCidResolved = useCallback(
    (
      originalCid: string,
      resolved: { attachmentId: string; contentId: string },
    ) => {
      forwardCidMapRef.current = {
        ...forwardCidMapRef.current,
        [originalCid]: resolved,
      };
      setQuotedForward((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          bodyHtml: sanitizeForwardHtml(prev.bodyHtml, {
            mode: "draft",
            cidMap: forwardCidMapRef.current,
          }),
        };
      });
    },
    [],
  );

  const handleForwardCidRemoved = useCallback((originalCid: string) => {
    const nextMap = { ...forwardCidMapRef.current };
    delete nextMap[originalCid];
    forwardCidMapRef.current = nextMap;
    setQuotedForward((prev) => {
      if (!prev) return prev;
      if (typeof DOMParser === "undefined") return prev;
      const doc = new DOMParser().parseFromString(prev.bodyHtml, "text/html");
      const targetLower = originalCid.toLowerCase();
      let changed = false;
      doc.querySelectorAll("img").forEach((img) => {
        const orig = (img.getAttribute("data-hearth-orig-cid") ?? "").toLowerCase();
        if (orig && orig === targetLower) {
          img.remove();
          changed = true;
        }
      });
      return changed ? { ...prev, bodyHtml: doc.body.innerHTML } : prev;
    });
  }, []);

  const attachments = useDraftAttachments({
    accountId: selectedAccountId,
    draftId,
    bodyText: cleanBodyText,
    bodyHtml: cleanEditorHtml,
    quotedForwardHtml: mode === "forward" ? (quotedForward?.bodyHtml ?? null) : null,
    demoMode,
    api: attachmentApi,
    editorRef,
    onForwardCidResolved: handleForwardCidResolved,
    onForwardCidRemoved: handleForwardCidRemoved,
  });

  const initialAttachmentsHydratedRef = useRef(false);
  useEffect(() => {
    if (
      !initialAttachmentsHydratedRef.current &&
      !restoredDraftRef.current &&
      initialDraft?.attachments &&
      initialDraft.attachments.length > 0
    ) {
      initialAttachmentsHydratedRef.current = true;
      attachments.restoreFromDraftMeta(
        initialDraft.attachments,
        initialDraft.accountId ?? selectedAccountId,
      );
    }
  }, [initialDraft, selectedAccountId, attachments.restoreFromDraftMeta]);

  const handleAttachFiles = useCallback(async () => {
    const pickedNative = await attachments.pickWithNativePicker(false);
    if (!pickedNative) {
      fileInputRef.current?.click();
    }
  }, [attachments.pickWithNativePicker]);

  const handleInsertImage = useCallback(async () => {
    const pickedNative = await attachments.pickWithNativePicker(true);
    if (!pickedNative) {
      imageInputRef.current?.click();
    }
  }, [attachments.pickWithNativePicker]);

  const hasDraggedFiles = (event: DragEvent<HTMLElement>): boolean => {
    const types = event.dataTransfer?.types;
    if (!types) return false;
    return Array.from(types).includes("Files");
  };

  const handleDragEnter = useCallback((event: DragEvent<HTMLElement>) => {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setIsDragOver(true);
  }, []);

  const handleDragOver = useCallback((event: DragEvent<HTMLElement>) => {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = "copy";
    }
  }, []);

  const handleDragLeave = useCallback((event: DragEvent<HTMLElement>) => {
    if (!hasDraggedFiles(event)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragOver(false);
    }
  }, []);

  const handleDrop = useCallback(
    (event: DragEvent<HTMLElement>) => {
      if (
        !hasDraggedFiles(event) &&
        !(event.dataTransfer?.files && event.dataTransfer.files.length > 0)
      ) {
        return;
      }
      dragDepthRef.current = 0;
      setIsDragOver(false);
      if (event.defaultPrevented) return;
      event.preventDefault();
      const { files, hadFolder } = extractDroppedFilesAndFolders(
        event.dataTransfer,
      );
      void attachments.addFiles(files, { dropOnBody: false, hadFolder });
    },
    [attachments.addFiles],
  );

  const persistedBodyHtml = useMemo(
    () =>
      hasRichFormatting(cleanEditorHtml)
        ? sanitizeDraftHtml(cleanEditorHtml)
        : undefined,
    [cleanEditorHtml],
  );
  const savedDraft = useMemo<ReplyLocalDraft>(
    () => ({
      body: cleanBodyText,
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
      tone: initialTone,
      instruction: "",
      accountId: selectedAccountId,
      messageId: message?.id,
      subject: sendSubject,
      origin,
      ...(aiLabel ? { aiLabel } : {}),
      pendingAiReply,
      quotedReplyExpanded,
      ...(sendFailureNotice ? { sendFailureNotice } : {}),
      ...(attachments.persistedMeta.length > 0
        ? { attachments: attachments.persistedMeta }
        : {}),
    }),
    [
      cleanBodyText,
      persistedBodyHtml,
      quotedForward,
      toRaw,
      ccRaw,
      bccRaw,
      mode,
      initialTone,
      selectedAccountId,
      message?.id,
      sendSubject,
      origin,
      aiLabel,
      pendingAiReply,
      quotedReplyExpanded,
      sendFailureNotice,
      attachments.persistedMeta,
    ],
  );

  const localDraft = useLocalDraft<ReplyLocalDraft>(
    draftId,
    savedDraft,
    (draft) => {
      restoredDraftRef.current = true;
      const resolved = resolveDraftBody(draft);
      if (draft.origin) {
        setOrigin(draft.origin);
        if (draft.origin === "ai-drafted") {
          aiAcceptedBaselineLenRef.current = resolved.plainText.length;
        }
      }
      if (typeof draft.aiLabel === "string") {
        setAiLabel(draft.aiLabel);
      }
      if (typeof draft.quotedReplyExpanded === "boolean") {
        setQuotedReplyExpanded(draft.quotedReplyExpanded);
      }
      if (typeof draft.sendFailureNotice === "string") {
        setSendFailureNotice(draft.sendFailureNotice);
      }
      if (draft.attachments && draft.attachments.length > 0) {
        initialAttachmentsHydratedRef.current = true;
        attachments.restoreFromDraftMeta(
          draft.attachments,
          draft.accountId ?? selectedAccountId,
        );
      }
      if (draft.pendingAiReply && !initialPendingAiDraft && resolved.plainText.trim()) {
        setPendingAiReply(true);
        setRestoredPendingAiDraft({
          body: resolved.plainText,
          aiLabel: draft.aiLabel,
        });
      }
      const sameTargetedAction =
        actionSeq !== undefined &&
        draft.messageId === message?.id &&
        draft.mode === initialMode;
      if (actionSeq === undefined || sameTargetedAction) {
        if (resolved.quotedForward) {
          setQuotedForward(resolved.quotedForward);
        } else if (
          draft.mode !== "forward" ||
          resolved.plainText ||
          resolved.bodyHtml
        ) {
          setQuotedForward(null);
        }
        if (
          resolved.plainText ||
          resolved.bodyHtml ||
          resolved.quotedForward ||
          initialMode !== "forward"
        ) {
          setBodyText(resolved.plainText);
          setEditorHtml(resolved.bodyHtml ?? "");
          setCleanBodyText(resolved.plainText);
          setCleanEditorHtml(resolved.bodyHtml ?? "");
          if (!draft.pendingAiReply && !initialPendingAiDraft) {
            if (resolved.bodyHtml) {
              editorRef.current?.setContentFromHtml(resolved.bodyHtml);
            } else {
              editorRef.current?.setContentFromPlainText(resolved.plainText);
            }
          }
        }
        setToRaw(draft.to);
        setCcRaw(draft.cc);
        setBccRaw(draft.bcc);
        if (draft.cc.trim()) setCcOpen(true);
        if (draft.bcc.trim()) setBccOpen(true);
        setMode(draft.mode);
        if (draft.accountId) setSelectedAccountId(draft.accountId);
        restoredEnvelopeRef.current = true;
      } else if (resolved.plainText || resolved.bodyHtml || resolved.quotedForward) {
        if (initialMode === "forward" && resolved.quotedForward) {
          setQuotedForward(resolved.quotedForward);
        }
        setBodyText(resolved.plainText);
        setEditorHtml(resolved.bodyHtml ?? "");
        setCleanBodyText(resolved.plainText);
        setCleanEditorHtml(resolved.bodyHtml ?? "");
        if (!draft.pendingAiReply && !initialPendingAiDraft) {
          if (resolved.bodyHtml) {
            editorRef.current?.setContentFromHtml(resolved.bodyHtml);
          } else {
            editorRef.current?.setContentFromPlainText(resolved.plainText);
          }
        }
      }
    },
    !!(
      initialBody ||
      initialDraft ||
      initialPendingAiDraft ||
      (initialMode === "forward" && message)
    ),
    { active: !collapsed },
  );

  useDraftClose(closeRef, isSending || isDiscarding, localDraft);

  // Schedule debounced Gmail draft push on edits (never for pending AI replies, AC 75, 82).
  const lastScheduledSavedAtRef = useRef<number | null>(null);
  useEffect(() => {
    if (
      collapsed ||
      !draftId ||
      !localDraft.ready ||
      !localDraft.owned ||
      pendingAiReply ||
      sent ||
      isDiscarding ||
      isSending ||
      localDraft.saveStatus !== "saved" ||
      localDraft.lastSavedAt === null ||
      localDraft.lastSavedAt === lastScheduledSavedAtRef.current ||
      Boolean(localDraft.syncMeta.gmailConflict)
    ) {
      return;
    }
    lastScheduledSavedAtRef.current = localDraft.lastSavedAt;
    onScheduleDraftSyncPush?.(draftId);
  }, [
    collapsed,
    draftId,
    localDraft.ready,
    localDraft.owned,
    localDraft.saveStatus,
    localDraft.lastSavedAt,
    localDraft.syncMeta.gmailConflict,
    pendingAiReply,
    sent,
    isDiscarding,
    isSending,
    onScheduleDraftSyncPush,
  ]);

  useEffect(() => {
    const handle = editorRef.current;
    const el = handle?.getEditorElement?.();
    if (handle && el) {
      replyEditorHandleMap.set(el, handle);
    }
  });

  useEffect(() => {
    if (collapsed) {
      setSendLaterOpen(false);
      startedPendingAiKeyRef.current = null;
    }
  }, [collapsed]);

  useEffect(() => {
    restoredDraftRef.current = false;
    signatureAutoInsertedRef.current = false;
    startedPendingAiKeyRef.current = null;
    forwardHydratedKeyRef.current = null;
    forwardCidMapRef.current = {};
    const key = loadOrCreateIdempotencyKey(draftId);
    idempotencyKeyRef.current = key;
    setIdempotencyKey(key);
  }, [draftId]);

  // AC 50, 51, 93: Forward hydrates original message attachments & inline cid: images on demand.
  // Reply / Reply All NEVER carry original attachments or inline images.
  useEffect(() => {
    if (
      mode !== "forward" ||
      !message ||
      collapsed ||
      !localDraft.ready ||
      !localDraft.owned ||
      localDraft.pendingSend
    ) {
      return;
    }
    if (restoredDraftRef.current || initialDraft?.attachments?.length) {
      return;
    }
    const key = `${draftId ?? threadId}:${message.id}`;
    if (forwardHydratedKeyRef.current === key) return;
    forwardHydratedKeyRef.current = key;
    void attachments.hydrateForwardAttachments(message);
  }, [
    mode,
    message,
    collapsed,
    localDraft.ready,
    localDraft.owned,
    localDraft.pendingSend,
    draftId,
    threadId,
    initialDraft?.attachments?.length,
    attachments.hydrateForwardAttachments,
  ]);

  // Spec §9.4: Open Pending AI reply in inline review mode (Keep ↵ / Discard Esc / Try again).
  const activePendingAiPayload = initialPendingAiDraft ?? restoredPendingAiDraft;
  useEffect(() => {
    if (
      !activePendingAiPayload ||
      collapsed ||
      !localDraft.ready ||
      !localDraft.owned ||
      localDraft.pendingSend
    ) {
      return;
    }
    const ed = editorRef.current;
    if (!ed) return;
    const pendingKey = `${draftId ?? threadId}:${activePendingAiPayload.body}`;
    if (startedPendingAiKeyRef.current === pendingKey) return;
    startedPendingAiKeyRef.current = pendingKey;
    signatureAutoInsertedRef.current = true;
    setPendingAiReply(true);
    setOrigin("ai-drafted");
    setAiLabel(activePendingAiPayload.aiLabel || "AI reply");
    setCleanBodyText(activePendingAiPayload.body);
    ed.startPendingAiDraftReview(
      activePendingAiPayload.body,
      activePendingAiPayload.aiLabel,
    );
  }, [
    activePendingAiPayload,
    collapsed,
    localDraft.ready,
    localDraft.owned,
    localDraft.pendingSend,
    draftId,
    threadId,
  ]);

  // AC 18: Auto-insert configured signature once at bottom of a fresh reply.
  useEffect(() => {
    if (
      collapsed ||
      !localDraft.ready ||
      !localDraft.owned ||
      localDraft.pendingSend ||
      restoredDraftRef.current ||
      signatureAutoInsertedRef.current ||
      Boolean(initialBody) ||
      Boolean(initialDraft) ||
      Boolean(activePendingAiPayload) ||
      !accountSignature.trim()
    ) {
      return;
    }
    const ed = editorRef.current;
    if (!ed) return;
    if (editableNote.trim().length > 0) {
      signatureAutoInsertedRef.current = true;
      return;
    }
    const sigHtml = formatSignatureHtml(accountSignature);
    const sigPlain = formatSignaturePlainText(accountSignature);
    if (!sigHtml && !sigPlain) return;
    suppressGhostBodyChangeRef.current = true;
    try {
      const inserted = ed.insertSignature(sigHtml, sigPlain);
      if (inserted) {
        signatureAutoInsertedRef.current = true;
      }
    } finally {
      suppressGhostBodyChangeRef.current = false;
    }
  }, [
    collapsed,
    localDraft.ready,
    localDraft.owned,
    localDraft.pendingSend,
    initialBody,
    initialDraft,
    activePendingAiPayload,
    accountSignature,
    editableNote,
  ]);

  const cardRef = useRef<HTMLElement | null>(null);
  const editableNoteRef = useRef(editableNote);
  editableNoteRef.current = editableNote;

  const focusReplyEditor = useCallback(() => {
    if (collapsed) return;
    const editor = editorRef.current;
    if (!editor) return;
    if (signatureAutoInsertedRef.current && editableNoteRef.current.trim().length === 0) {
      editor.focus("start");
    } else {
      const currentText = editor.getPlainText();
      const { note } = quotedForwardRef.current
        ? { note: currentText }
        : splitForwardBody(currentText, defaultForwardBody, modeRef.current);
      const caretPos =
        modeRef.current === "forward" ? note.length : currentText.length;
      editor.focus(caretPos);
    }
  }, [collapsed, defaultForwardBody]);

  const handleEditorReady = useCallback(() => {
    if (collapsed || !localDraft.ready || !localDraft.owned) return;
    const active = typeof document !== "undefined" ? document.activeElement : null;
    if (
      active &&
      active !== document.body &&
      active !== document.documentElement &&
      cardRef.current?.contains(active)
    ) {
      return;
    }
    focusReplyEditor();
  }, [collapsed, localDraft.ready, localDraft.owned, focusReplyEditor]);

  useEffect(() => {
    if (!collapsed) {
      const editor = editorRef.current;
      editor?.scrollIntoView?.({ block: "nearest" });
      focusReplyEditor();
    }
  }, [collapsed, threadId, accountId, localDraft.ready, defaultForwardBody, focusReplyEditor]);

  useEffect(() => {
    if (
      !computedEnvelope ||
      recipientsEditedRef.current ||
      restoredEnvelopeRef.current ||
      mode === "forward"
    ) {
      return;
    }
    const nextTo = formatEmailAddresses(computedEnvelope.to);
    const nextCc = formatEmailAddresses(computedEnvelope.cc);
    setToRaw(nextTo);
    setCcRaw(nextCc);
    if (nextCc.trim()) setCcOpen(true);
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

  const hasReadyAttachments = useMemo(
    () => attachments.entries.some((e) => e.status === "ready"),
    [attachments.entries],
  );
  const effectiveValidationBody = useMemo(() => {
    if (bodyText.trim().length > 0) {
      return quotedForward ? `${bodyText}${quotedForwardPlainTail}` : bodyText;
    }
    if (quotedForward) {
      return `${bodyText}${quotedForwardPlainTail}`;
    }
    if (attachments.activeInlineCount > 0) {
      return htmlToPlainText(cleanEditorHtml).trim() || "[image]";
    }
    if (hasReadyAttachments) {
      return "[attachment]";
    }
    return bodyText;
  }, [
    bodyText,
    quotedForward,
    quotedForwardPlainTail,
    attachments.activeInlineCount,
    cleanEditorHtml,
    hasReadyAttachments,
  ]);
  const validation = validateComposeSend({
    accountId: selectedAccountId,
    toRaw,
    ccRaw,
    bccRaw,
    subject: sendSubject,
    bodyText: effectiveValidationBody,
  });
  const hasGmailConflict = Boolean(localDraft.syncMeta.gmailConflict);
  const validationErrors = validation.errors;
  const canSend =
    validation.valid &&
    !isSending &&
    localDraft.ready &&
    localDraft.owned &&
    !localDraft.pendingSend &&
    !hasGmailConflict &&
    !attachments.sendBlockedByAttachments;

  async function handleResolveGmailConflict(choice: DraftConflictChoice) {
    const conflict = localDraft.syncMeta.gmailConflict;
    if (!draftId || !conflict || resolvingConflict) return;
    setResolvingConflict(true);
    setErrorMsg(null);
    try {
      if (onResolveGmailConflict) {
        await onResolveGmailConflict(draftId, choice);
      } else {
        await resolveDraftConflict(draftId, choice);
      }
      if (choice === "keep_other") {
        const updated = await readLocalDraft<ReplyLocalDraft>(draftId).catch(
          () => undefined,
        );
        const nextTo = updated?.to ?? conflict.toRaw;
        const nextCc = updated?.cc ?? conflict.ccRaw;
        const nextBcc = updated?.bcc ?? conflict.bccRaw;
        const nextBodyText = updated?.body ?? conflict.bodyText;
        const nextBodyHtml = updated?.bodyHtml ?? conflict.bodyHtml ?? "";
        const nextAttachments = updated?.attachments ?? conflict.attachments ?? [];
        setToRaw(nextTo);
        setCcRaw(nextCc);
        if (nextCc.trim()) setCcOpen(true);
        setBccRaw(nextBcc);
        if (nextBcc.trim()) setBccOpen(true);
        setBodyText(nextBodyText);
        setEditorHtml(nextBodyHtml);
        setCleanBodyText(nextBodyText);
        setCleanEditorHtml(nextBodyHtml);
        if (nextBodyHtml) {
          editorRef.current?.setContentFromHtml(nextBodyHtml);
        } else {
          editorRef.current?.setContentFromPlainText(nextBodyText);
        }
        attachments.restoreFromDraftMeta(nextAttachments, selectedAccountId);
      }
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Could not resolve draft conflict.",
      );
    } finally {
      setResolvingConflict(false);
    }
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
      const wasEmpty = editableNoteRef.current.trim().length === 0;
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
        setCleanBodyText(nextFullBody);
      }
      if (wasEmpty) {
        setOrigin("ai-drafted");
        setAiLabel("AI reply");
        aiAcceptedBaselineLenRef.current = nextFullBody.length;
      } else {
        setOrigin((prev) => (prev === "ai-drafted" ? "ai-drafted" : "ai-assisted"));
      }
    },
    [],
  );

  const handleGhostError = useCallback((err: unknown) => {
    if (isDraftingOfflineError(err)) {
      setAiOffline(true);
      setGhostError(null);
      return;
    }
    setGhostError(classifyGhostError(err));
  }, []);

  const handleGhostSuccess = useCallback(() => {
    setAiOffline(false);
    setGhostError(null);
  }, []);

  const ghost = useGhostAutocomplete({
    enableInitialGhost: true,
    enabled: autoDraftEnabled,
    aiOffline: aiStatus === "offline",
    privacyBadgeReady: privacyBadge !== null,
    leaseOwned: localDraft.ready && localDraft.owned && !localDraft.pendingSend,
    suspended:
      collapsed ||
      sent ||
      isDiscarding ||
      isDiffActive ||
      pendingAiReply ||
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
    tone: initialTone,
    threadContext,
    selfAddress: resolvedSelfAddress,
    category: threadCategory ?? null,
    editorRef,
    onGenerateDraft,
    onCancelDraftRequest: effectiveCancelDraftRequest,
    onAcceptGhost: handleAcceptGhost,
    onError: handleGhostError,
    onSuccess: handleGhostSuccess,
  });

  const handleRunAiAction = useCallback(
    async (req: {
      action: AiRewriteAction | "draft" | "summarize";
      scope: AiPromptScope;
      instruction?: string;
      selectedText?: string;
      currentBodyText: string;
    }): Promise<{ text: string; requestId: string } | null> => {
      if (!draftingEnabled || aiOffline) {
        return null;
      }
      ghost.cancelGhost();
      const draftReq = buildAiActionDraftRequest({
        action: req.action,
        scope: req.scope,
        instruction: req.instruction,
        selectedText: req.selectedText,
        currentBodyText: req.currentBodyText,
        accountId: selectedAccountId,
        threadId,
        replyMode: draftReplyMode,
        to: parsedToList,
        cc: parsedCcList,
        subject: sendSubject,
        selfAddress: resolvedSelfAddress,
        threadContext,
        category: threadCategory ?? null,
      });
      activeAiRequestIdRef.current = draftReq.request_id;
      try {
        const resp = await onGenerateDraft(draftReq);
        if (activeAiRequestIdRef.current !== draftReq.request_id) {
          return null;
        }
        activeAiRequestIdRef.current = null;
        setAiOffline(false);
        setErrorMsg(null);
        return { text: resp.body_text, requestId: draftReq.request_id };
      } catch (err) {
        if (activeAiRequestIdRef.current !== draftReq.request_id) {
          return null;
        }
        activeAiRequestIdRef.current = null;
        if (isDraftCancelledError(err)) {
          return null;
        }
        if (isDraftingOfflineError(err)) {
          setAiOffline(true);
          return null;
        }
        setErrorMsg(
          err instanceof Error ? err.message : "Failed to generate AI draft.",
        );
        return null;
      }
    },
    [
      draftingEnabled,
      aiOffline,
      ghost,
      selectedAccountId,
      threadId,
      draftReplyMode,
      parsedToList,
      parsedCcList,
      sendSubject,
      resolvedSelfAddress,
      threadContext,
      threadCategory,
      onGenerateDraft,
    ],
  );

  const handleCancelAiAction = useCallback(() => {
    const reqId = activeAiRequestIdRef.current;
    activeAiRequestIdRef.current = null;
    if (reqId && effectiveCancelDraftRequest) {
      void effectiveCancelDraftRequest(reqId).catch(() => {});
    }
  }, [effectiveCancelDraftRequest]);

  const handleActiveDiffChange = useCallback((active: boolean) => {
    isDiffActiveRef.current = active;
    setIsDiffActive(active);
    if (!active) {
      setPendingAiReply(false);
      setRestoredPendingAiDraft(null);
      if (editorRef.current) {
        setCleanBodyText(editorRef.current.getCleanPlainText());
        setCleanEditorHtml(editorRef.current.getCleanHtml());
        if (typeof editorRef.current.getInlineImageIds === "function") {
          attachments.syncInlineImageIds(editorRef.current.getInlineImageIds());
        }
      }
    }
  }, [attachments.syncInlineImageIds]);

  const handleAiEditAccepted = useCallback(
    (kind: "draft" | "edit", label: string) => {
      const ed = editorRef.current;
      const nextPlain = ed?.getCleanPlainText() ?? bodyTextRef.current;
      const nextHtml = ed?.getCleanHtml() ?? "";
      setPendingAiReply(false);
      setRestoredPendingAiDraft(null);
      setCleanBodyText(nextPlain);
      setCleanEditorHtml(nextHtml);
      if (kind === "draft") {
        setOrigin("ai-drafted");
        setAiLabel(label || "AI reply");
        aiAcceptedBaselineLenRef.current = nextPlain.length;
      } else {
        setOrigin((prev) => (prev === "ai-drafted" ? "ai-drafted" : "ai-assisted"));
        setAiLabel((prev) => prev || label);
      }
    },
    [],
  );

  const handleInsertSignature = useCallback(() => {
    const sig = getAccountSignature(selectedAccountId);
    if (!sig.trim()) {
      setErrorMsg("No signature configured for this account. Add one in Settings.");
      return;
    }
    const sigHtml = formatSignatureHtml(sig);
    const sigPlain = formatSignaturePlainText(sig);
    setErrorMsg(null);
    editorRef.current?.insertSignature(sigHtml, sigPlain);
    editorRef.current?.focus();
  }, [selectedAccountId]);

  const handleRetryAi = useCallback(() => {
    setAiOffline(false);
    setGhostError(null);
    setErrorMsg(null);
    ghost.resetInitialTracking();
  }, [ghost]);

  useEffect(() => {
    if (actionSeq === undefined || actionSeq === lastActionSeq.current) return;
    lastActionSeq.current = actionSeq;
    recipientsEditedRef.current = false;
    restoredEnvelopeRef.current = false;
    ghost.resetInitialTracking();
    setMode(initialMode);
    const nextTo = formatEmailAddresses(to);
    const nextCc = formatEmailAddresses(cc);
    setToRaw(nextTo);
    setCcRaw(nextCc);
    setBccRaw("");
    setCcOpen(Boolean(nextCc.trim()));
    setBccOpen(false);
    setSelectedAccountId(accountId);
    setCollapsed(false);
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
      setCleanBodyText(fwd);
      setCleanEditorHtml("");
      editor?.setContentFromPlainText(fwd);
      editor?.focus(0);
    } else if (initialMode !== "forward") {
      setQuotedForward(null);
      forwardCidMapRef.current = {};
      forwardHydratedKeyRef.current = null;
      attachments.dropAutoCarriedForwardAttachments();
      if (defaultForwardBody && bodyTextRef.current === defaultForwardBody) {
        setBodyText("");
        setEditorHtml("");
        setCleanBodyText("");
        setCleanEditorHtml("");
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
    const nextTo = formatEmailAddresses(envelope.to);
    const nextCc = formatEmailAddresses(envelope.cc);
    setToRaw(nextTo);
    setCcRaw(nextCc);
    setBccRaw("");
    setCcOpen(Boolean(nextCc.trim()));
    setBccOpen(false);
    if (next === "forward" && defaultForwardHtmlPayload) {
      setQuotedForward(defaultForwardHtmlPayload);
      editorRef.current?.focus(bodyText.length);
    } else if (next === "forward" && !bodyText.trim() && message) {
      setQuotedForward(null);
      const fwd = formatForwardedBody(message);
      setBodyText(fwd);
      setEditorHtml("");
      setCleanBodyText(fwd);
      setCleanEditorHtml("");
      editorRef.current?.setContentFromPlainText(fwd);
      editorRef.current?.focus(0);
    } else if (next !== "forward") {
      setQuotedForward(null);
      forwardCidMapRef.current = {};
      forwardHydratedKeyRef.current = null;
      attachments.dropAutoCarriedForwardAttachments();
      if (defaultForwardBody && bodyText === defaultForwardBody) {
        setBodyText("");
        setEditorHtml("");
        setCleanBodyText("");
        setCleanEditorHtml("");
        editorRef.current?.setContentFromPlainText("");
      }
    } else {
      setQuotedForward(null);
      if (editorRef.current) {
        const { note } = splitForwardBody(bodyText, defaultForwardBody, "forward");
        editorRef.current.setSelectionRange(note.length, note.length);
      }
    }
  }

  async function handleExplicitSendClick() {
    if (editorRef.current?.isDiffActive() || isDiffActiveRef.current) {
      editorRef.current?.pulseDiffBar();
      return;
    }
    if (
      sendLock.current ||
      !localDraft.ready ||
      !localDraft.owned ||
      localDraft.pendingSend ||
      hasGmailConflict ||
      attachments.sendBlockedByAttachments
    ) {
      if (hasGmailConflict) {
        setErrorMsg("Resolve the draft conflict before sending.");
      } else if (attachments.sendBlockedReason) {
        setErrorMsg(attachments.sendBlockedReason);
      }
      return;
    }
    const errors = validation.errors;
    if (errors.length > 0) {
      setErrorMsg(errors[0]);
      return;
    }
    const activeKey = idempotencyKeyRef.current || loadOrCreateIdempotencyKey(draftId);
    idempotencyKeyRef.current = activeKey;
    setErrorMsg(null);
    ghost.cancelGhost();
    handleCancelAiAction();
    sendLock.current = true;
    setIsSending(true);
    setSent(false);
    try {
      if (!(await localDraft.beginSend())) return;
      const liveHtml = editorRef.current?.getCleanHtml() ?? cleanEditorHtml;
      const livePlain = editorRef.current?.getCleanPlainText() ?? cleanBodyText;
      const outgoing = prepareOutgoingBody({
        editorHtml: liveHtml,
        plainTextFallback: livePlain,
        quotedForward: mode === "forward" ? quotedForward : null,
      });

      const linkedGmailDraftId = localDraft.syncMeta.gmailDraftId ?? null;

      if (sendDelaySeconds > 0) {
        const baseReq = buildSendMessageRequest({
          accountId: selectedAccountId,
          to: validation.to,
          cc: validation.cc,
          bcc: validation.bcc,
          subject: sendSubject,
          bodyText: outgoing.bodyText,
          bodyHtml: outgoing.bodyHtml ?? null,
          inReplyToMessageId: mode === "forward" ? null : inReplyToMessageId,
          threadId: mode === "forward" ? null : threadId,
          gmailDraftId: linkedGmailDraftId,
          explicitUserSendAction: true,
        });
        const sendReq: SendMessageRequest = {
          ...baseReq,
          ...(attachments.sendAttachmentIds.length > 0
            ? { attachment_ids: attachments.sendAttachmentIds }
            : {}),
        };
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
        setBodyText("");
        setEditorHtml("");
        setCleanBodyText("");
        setCleanEditorHtml("");
        setQuotedForward(null);
        setSendFailureNotice(null);
        setOrigin("hand-written");
        setAiLabel(undefined);
        setPendingAiReply(false);
        aiAcceptedBaselineLenRef.current = null;
        editorRef.current?.setContentFromPlainText("");
        attachments.clearLocalState({ releaseRemote: false });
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
          gmailDraftId: linkedGmailDraftId,
          explicitUserSendAction: true,
        },
        (req) =>
          onSend(
            attachments.sendAttachmentIds.length > 0
              ? { ...req, attachment_ids: attachments.sendAttachmentIds }
              : req,
          ),
      );
      if (draftId && !result) throw new Error("No send confirmation was returned.");
      clearIdempotencyKey(draftId);
      const nextKey = generateIdempotencyKey();
      idempotencyKeyRef.current = nextKey;
      setIdempotencyKey(nextKey);
      setBodyText("");
      setEditorHtml("");
      setCleanBodyText("");
      setCleanEditorHtml("");
      setQuotedForward(null);
      setSendFailureNotice(null);
      setOrigin("hand-written");
      setAiLabel(undefined);
      setPendingAiReply(false);
      aiAcceptedBaselineLenRef.current = null;
      editorRef.current?.setContentFromPlainText("");
      attachments.clearLocalState({ releaseRemote: true });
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

  function handleOpenSendLater() {
    if (editorRef.current?.isDiffActive() || isDiffActiveRef.current) {
      editorRef.current?.pulseDiffBar();
      return;
    }
    if (!canSend) {
      setErrorMsg(
        hasGmailConflict
          ? "Resolve the draft conflict before sending."
          : (attachments.sendBlockedReason ??
            validationErrors[0] ??
            "Cannot send right now."),
      );
      return;
    }
    setSendLaterOpen((prev) => !prev);
  }

  async function handleScheduleSend(sendAtIso: string) {
    if (editorRef.current?.isDiffActive() || isDiffActiveRef.current) {
      editorRef.current?.pulseDiffBar();
      return;
    }
    if (
      sendLock.current ||
      !localDraft.ready ||
      !localDraft.owned ||
      localDraft.pendingSend ||
      hasGmailConflict ||
      attachments.sendBlockedByAttachments
    ) {
      if (hasGmailConflict) {
        setErrorMsg("Resolve the draft conflict before sending.");
      } else if (attachments.sendBlockedReason) {
        setErrorMsg(attachments.sendBlockedReason);
      }
      return;
    }
    const errors = validation.errors;
    if (errors.length > 0) {
      setErrorMsg(errors[0]);
      return;
    }
    const activeKey = idempotencyKeyRef.current || loadOrCreateIdempotencyKey(draftId);
    idempotencyKeyRef.current = activeKey;
    setSendLaterOpen(false);
    setErrorMsg(null);
    ghost.cancelGhost();
    handleCancelAiAction();
    sendLock.current = true;
    setIsSending(true);
    setSent(false);
    try {
      if (!(await localDraft.beginSend())) return;
      const liveHtml = editorRef.current?.getCleanHtml() ?? cleanEditorHtml;
      const livePlain = editorRef.current?.getCleanPlainText() ?? cleanBodyText;
      const outgoing = prepareOutgoingBody({
        editorHtml: liveHtml,
        plainTextFallback: livePlain,
        quotedForward: mode === "forward" ? quotedForward : null,
      });
      const baseReq = buildSendMessageRequest({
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
      const sendReq: SendMessageRequest = {
        ...baseReq,
        ...(attachments.sendAttachmentIds.length > 0
          ? { attachment_ids: attachments.sendAttachmentIds }
          : {}),
      };
      const scheduledGmailDraftId = localDraft.syncMeta.gmailDraftId ?? null;
      const queueFn = onQueueSend ?? hearthApi.queueSend;
      const queueResult = await queueFn({
        ...sendReq,
        idempotency_key: activeKey,
        draft_id: draftId ?? null,
        kind: mode === "forward" ? "forward" : "reply",
        scheduled: true,
        send_at: sendAtIso,
      });
      if (scheduledGmailDraftId) {
        onDeleteRemoteGmailDraft?.(selectedAccountId, scheduledGmailDraftId);
      }
      clearIdempotencyKey(draftId);
      const nextKey = generateIdempotencyKey();
      idempotencyKeyRef.current = nextKey;
      setIdempotencyKey(nextKey);
      setBodyText("");
      setEditorHtml("");
      setCleanBodyText("");
      setCleanEditorHtml("");
      setQuotedForward(null);
      setSendFailureNotice(null);
      setOrigin("hand-written");
      setAiLabel(undefined);
      setPendingAiReply(false);
      aiAcceptedBaselineLenRef.current = null;
      editorRef.current?.setContentFromPlainText("");
      attachments.clearLocalState({ releaseRemote: false });
      setSent(true);
      const removed = await localDraft.clear();
      const normalizedResult: QueueSendResult = {
        ...queueResult,
        scheduled: queueResult.scheduled ?? true,
        send_at: queueResult.send_at ?? sendAtIso,
      };
      if (onQueued) {
        onQueued(normalizedResult);
      } else {
        onSent?.(undefined);
      }
      if (!removed) onStorageError?.();
    } catch (err) {
      await localDraft.recoverSend();
      setErrorMsg(
        err instanceof Error ? err.message : "Could not schedule message.",
      );
    } finally {
      sendLock.current = false;
      setIsSending(false);
    }
  }

  function handleCollapseClose() {
    if (isSending) return;
    handleCancelAiAction();
    ghost.cancelGhost();
    if (draftId && !sent && !pendingAiReply && !hasGmailConflict) {
      void localDraft.saveNow().finally(() => {
        onFlushDraftSyncPush?.(draftId, "close");
      });
    }
    if (!closeRef) setCollapsed(true);
    const liveHtml = editorRef.current?.getCleanHtml() ?? cleanEditorHtml;
    const livePlain = editorRef.current?.getCleanPlainText() ?? cleanBodyText;
    const collapseBodyHtml = hasRichFormatting(liveHtml)
      ? sanitizeDraftHtml(liveHtml)
      : undefined;
    onCollapse?.({
      body: pendingAiReply ? cleanBodyText : livePlain,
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
      quotedReplyExpanded,
      ...(attachments.persistedMeta.length > 0
        ? { attachments: attachments.persistedMeta }
        : {}),
      ...(sendFailureNotice ? { sendFailureNotice } : {}),
    });
  }

  async function handleDiscard() {
    if (sendLock.current || !localDraft.ready || !localDraft.owned) return;
    sendLock.current = true;
    setIsDiscarding(true);
    const existing = draftId
      ? await readLocalDraft<ReplyLocalDraft>(draftId).catch(() => undefined)
      : undefined;
    const hasDraftContent = Boolean(
      existing ||
        cleanBodyText.trim() ||
        quotedForward ||
        pendingAiReply ||
        attachments.entries.length > 0,
    );
    const remoteGmailDraftId =
      existing?.gmailDraftId ?? localDraft.syncMeta.gmailDraftId ?? null;
    const removed = await localDraft.clear();
    if (!removed) {
      sendLock.current = false;
      setIsDiscarding(false);
      onStorageError?.();
      return;
    }
    if (remoteGmailDraftId) {
      onDeleteRemoteGmailDraft?.(
        existing?.accountId ?? selectedAccountId,
        remoteGmailDraftId,
      );
    }
    const discardedSnapshot: DeletedDraftSnapshot | null =
      draftId && hasDraftContent
        ? {
            id: draftId,
            value: existing ?? { ...savedDraft, updatedAt: Date.now() },
          }
        : null;
    clearIdempotencyKey(draftId);
    const nextKey = generateIdempotencyKey();
    idempotencyKeyRef.current = nextKey;
    setIdempotencyKey(nextKey);
    handleCancelAiAction();
    ghost.cancelGhost();
    setSent(false);
    setBodyText("");
    setEditorHtml("");
    setCleanBodyText("");
    setCleanEditorHtml("");
    setQuotedForward(null);
    setSendFailureNotice(null);
    setOrigin("hand-written");
    setAiLabel(undefined);
    setPendingAiReply(false);
    setRestoredPendingAiDraft(null);
    aiAcceptedBaselineLenRef.current = null;
    editorRef.current?.setContentFromPlainText("");
    attachments.clearLocalState({
      releaseRemote: Boolean(releaseAttachmentsOnDiscard),
    });
    setErrorMsg(null);
    if (discardedSnapshot) {
      onDraftDiscarded?.(discardedSnapshot);
    }
    onDiscard?.();
    sendLock.current = false;
    setIsDiscarding(false);
  }

  function handleEditorKeyDown(event: KeyboardEvent<HTMLElement>) {
    const mod = event.metaKey || event.ctrlKey;
    const lower = event.key.toLowerCase();

    if (mod && !event.shiftKey && !event.altKey && lower === "s") {
      event.preventDefault();
      event.stopPropagation();
      void localDraft.saveNow().then((saved) => {
        if (saved && draftId && !pendingAiReply && !hasGmailConflict) {
          onFlushDraftSyncPush?.(draftId, "save_now");
        }
      });
      return;
    }

    if (mod && event.shiftKey && !event.altKey && lower === "c") {
      event.preventDefault();
      event.stopPropagation();
      revealAndFocusCc();
      return;
    }

    if (mod && event.shiftKey && !event.altKey && lower === "b") {
      event.preventDefault();
      event.stopPropagation();
      revealAndFocusBcc();
      return;
    }

    if (mod && event.shiftKey && !event.altKey && lower === "a") {
      event.preventDefault();
      event.stopPropagation();
      void handleAttachFiles();
      return;
    }

    if (event.key === "Escape") {
      if (sendLaterOpen) return;
      if (event.defaultPrevented || event.nativeEvent.isComposing || ghost.isComposing()) {
        return;
      }
      if (event.target instanceof HTMLSelectElement) return;
      if (editorRef.current?.isDiffActive() || isDiffActiveRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      if (ghost.isActive) ghost.dismissGhost();
      else if (!isSending) handleCollapseClose();
      return;
    }

    if (mod && event.shiftKey && !event.altKey && event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      handleOpenSendLater();
      return;
    }

    if (mod && !event.shiftKey && !event.altKey && event.key === "Enter") {
      event.preventDefault();
      if (editorRef.current?.isDiffActive() || isDiffActiveRef.current) {
        editorRef.current?.pulseDiffBar();
        return;
      }
      if (!canSend) {
        setErrorMsg(
          hasGmailConflict
            ? "Resolve the draft conflict before sending."
            : (attachments.sendBlockedReason ??
              validationErrors[0] ??
              "Cannot send right now."),
        );
        return;
      }
      void handleExplicitSendClick();
    }
  }

  const effectiveQuotedReply = useMemo(() => {
    if (mode === "forward") return null;
    if (quotedReply !== undefined && quotedReply !== null) return quotedReply;
    if (quotedReply === null && initialMode !== "forward") return null;
    return buildQuotedReplyPayload(message);
  }, [mode, quotedReply, initialMode, message]);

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
        <Icon
          name={
            mode === "replyAll"
              ? "replyAll"
              : mode === "forward"
                ? "forwardMail"
                : "reply"
          }
          size={14}
        />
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

  const saveStatusInfo = (() => {
    if (localDraft.saveStatus === "saving") {
      return { text: "Saving…", tone: "saving" as const, title: undefined };
    }
    if (localDraft.saveStatus === "error") {
      return { text: "Save failed", tone: "error" as const, title: undefined };
    }
    if (localDraft.saveStatus !== "saved") {
      return null;
    }
    if (localDraft.syncMeta.syncStatus === "too_large") {
      return {
        text: "Too large to sync to Gmail",
        tone: "warn" as const,
        title: "Draft exceeds Gmail's 25 MB encoded size limit and stays on this device.",
      };
    }
    if (pendingAiReply) {
      return { text: savedOnDeviceLabel(), tone: "saved" as const, title: undefined };
    }
    if (draftSyncState) {
      const setting = draftSyncState.accounts.find(
        (a) => a.account_id === selectedAccountId,
      );
      const gmailSyncEnabled = Boolean(
        !demoMode &&
          draftSyncState.disclosure_shown &&
          setting?.supported &&
          setting.provider === "gmail" &&
          setting.enabled,
      );
      if (gmailSyncEnabled) {
        if (!isOnline || localDraft.syncMeta.syncStatus === "offline") {
          return { text: savedOnDeviceLabel(), tone: "saved" as const, title: undefined };
        }
        if (localDraft.syncMeta.syncStatus === "synced") {
          return { text: "Saved to Gmail", tone: "saved" as const, title: undefined };
        }
        return { text: "Saved", tone: "saved" as const, title: undefined };
      }
      if (!demoMode) {
        return { text: savedOnDeviceLabel(), tone: "saved" as const, title: undefined };
      }
      return { text: "Saved", tone: "saved" as const, title: undefined };
    }
    if (localDraft.syncMeta.syncStatus === "synced") {
      return { text: "Saved to Gmail", tone: "saved" as const, title: undefined };
    }
    if (!isOnline || localDraft.syncMeta.syncStatus === "offline") {
      return { text: savedOnDeviceLabel(), tone: "saved" as const, title: undefined };
    }
    if (selectedAccount?.provider === "imap") {
      return { text: savedOnDeviceLabel(), tone: "saved" as const, title: undefined };
    }
    return { text: "Saved", tone: "saved" as const, title: undefined };
  })();

  return (
    <section
      ref={cardRef}
      className="hearth-compose-root ai-draft-card"
      data-reply-mode={mode}
      aria-label="Reply Draft Review"
      onKeyDown={handleEditorKeyDown}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {isDragOver && (
        <div className="drop-overlay" data-testid="composer-drop-overlay">
          Drop files to attach
        </div>
      )}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        tabIndex={-1}
        aria-hidden="true"
        className="attach-hidden-input"
        data-testid="composer-file-input"
        onChange={(e) => {
          const picked = e.target.files ? Array.from(e.target.files) : [];
          e.target.value = "";
          if (picked.length > 0) {
            void attachments.addFiles(picked, { dropOnBody: false });
          }
        }}
      />
      <input
        ref={imageInputRef}
        type="file"
        multiple
        accept={INLINE_IMAGE_PICKER_ACCEPT}
        tabIndex={-1}
        aria-hidden="true"
        className="attach-hidden-input"
        data-testid="composer-image-input"
        onChange={(e) => {
          const picked = e.target.files ? Array.from(e.target.files) : [];
          e.target.value = "";
          if (picked.length > 0) {
            void attachments.addFiles(picked, { forceInline: true });
          }
        }}
      />
      {localDraft.error && (
        <div
          className="ai-draft-error"
          role={localDraft.loadFailed ? "alert" : "status"}
          data-testid={localDraft.loadFailed ? "draft-load-error" : undefined}
        >
          <span className="ai-draft-error-text">{localDraft.error}</span>
          {localDraft.loadFailed && (
            <button
              type="button"
              className="btn-triage"
              data-testid="draft-load-retry"
              onClick={() => localDraft.retryLoad()}
            >
              Retry
            </button>
          )}
        </div>
      )}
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

      {!localDraft.ready ? (
        <div className="ai-draft-status-bar" role="status">
          <span>Loading local draft…</span>
          <span className="ai-draft-status-bar-spacer" />
          <button
            type="button"
            className="btn-icon"
            aria-label="Close reply draft"
            title="Close and keep draft"
            disabled={isSending}
            onClick={handleCollapseClose}
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      ) : (
        <>
          <div className="reply-draft-header">
            <div className="reply-draft-header-left">
              <span className="reply-mode-badge" data-mode={mode}>
                <Icon name={modeIcon} size={14} />
              </span>
              <div className="reply-mode-switcher">
                <select
                  id="reply-mode"
                  aria-label="Reply mode"
                  title="Switch reply mode"
                  className="reply-mode-select"
                  value={mode}
                  disabled={
                    isSending ||
                    sent ||
                    isDiscarding ||
                    !localDraft.owned ||
                    localDraft.pendingSend
                  }
                  onChange={(e) => changeMode(e.target.value as ReplyMode)}
                >
                  <option value="reply">Reply</option>
                  <option value="replyAll">Reply all</option>
                  <option value="forward">Forward</option>
                </select>
                <span className="reply-mode-chevron" aria-hidden="true">
                  <Icon name="chevronDown" size={14} />
                </span>
              </div>
            </div>
            <div className="reply-draft-header-spacer" />
            <div className="reply-draft-header-actions">
              {saveStatusInfo && (
                <span
                  className={`draft-save-status${saveStatusInfo.tone === "saving" ? " is-saving" : ""}${saveStatusInfo.tone === "error" ? " is-error" : ""}${saveStatusInfo.tone === "warn" ? " is-warn" : ""}`}
                  data-testid="draft-save-status"
                  role="status"
                  aria-live="polite"
                  title={saveStatusInfo.title}
                >
                  {saveStatusInfo.text}
                </span>
              )}
              {onPopout && draftId && (
                <button
                  type="button"
                  className="btn-triage btn-popout"
                  title="Open in New Window"
                  aria-label="Pop out reply draft into new window"
                  disabled={!localDraft.ready || !localDraft.owned || isSending}
                  onClick={() => {
                    ghost.cancelGhost();
                    void localDraft.handoff((key) => onPopout(key, selectedAccountId));
                  }}
                >
                  <Icon name="popout" size={14} />
                  <span>Pop out</span>
                </button>
              )}
              <button
                type="button"
                className="btn-icon"
                aria-label="Close reply draft"
                title="Close and keep draft"
                disabled={isSending}
                onClick={handleCollapseClose}
              >
                <Icon name="close" size={14} />
              </button>
            </div>
          </div>

          <fieldset
            className="compose-fieldset"
            disabled={sent || isDiscarding || !localDraft.owned || localDraft.pendingSend}
          >

          <div className="form-row">
            <label className="form-label" htmlFor="reply-From">
              From
            </label>
            <div className="form-select-wrap">
              <select
                id="reply-From"
                className="form-input form-input-mono"
                disabled={isSending}
                value={selectedAccountId}
                onChange={(e) => {
                  const next = e.target.value;
                  const prev = selectedAccountId;
                  setSelectedAccountId(next);
                  if (draftId && prev && prev !== next) {
                    void attachments.migrateAccount(prev, draftId, next, draftId);
                  }
                }}
              >
                {accounts && accounts.length > 0 ? (
                  <>
                    {!accounts.some((acct) => acct.id === selectedAccountId) &&
                      selectedAccountId && (
                        <option value={selectedAccountId}>
                          {accountEmail || selectedAccountId}
                        </option>
                      )}
                    {accounts.map((acct) => (
                      <option key={acct.id} value={acct.id}>
                        {acct.display_name
                          ? `${acct.display_name} <${acct.email}>`
                          : acct.email}
                      </option>
                    ))}
                  </>
                ) : (
                  <option value={selectedAccountId}>
                    {accountEmail || selectedAccountId || "none"}
                  </option>
                )}
              </select>
              <span className="form-select-chevron" aria-hidden="true">
                <Icon name="chevronDown" size={14} />
              </span>
            </div>
          </div>

          <div className="form-row form-row-recipients">
            <label className="form-label" htmlFor="reply-To">
              To
            </label>
            <RecipientAutocompleteInput
              id="reply-To"
              disabled={isSending}
              value={toRaw}
              fromAccountId={selectedAccountId}
              accounts={accounts}
              selfAliases={declaredAliases}
              placeholder="Choose a recipient"
              onSearchContacts={onSearchContacts}
              onForgetContact={onForgetContact}
              onChange={(nextValue) => {
                recipientsEditedRef.current = true;
                setToRaw(nextValue);
              }}
            />
            {(!showCcRow || !showBccRow) && (
              <div className="recipient-row-toggles">
                {!showCcRow && (
                  <button
                    type="button"
                    className="recipient-row-toggle"
                    data-testid="toggle-cc"
                    title={`Add Cc recipients (${formatShortcut({ mod: true, shift: true, key: "C" })})`}
                    disabled={isSending}
                    onClick={revealAndFocusCc}
                  >
                    Cc
                  </button>
                )}
                {!showBccRow && (
                  <button
                    type="button"
                    className="recipient-row-toggle"
                    data-testid="toggle-bcc"
                    title={`Add Bcc recipients (${formatShortcut({ mod: true, shift: true, key: "B" })})`}
                    disabled={isSending}
                    onClick={revealAndFocusBcc}
                  >
                    Bcc
                  </button>
                )}
              </div>
            )}
          </div>

          {showCcRow && (
            <div className="form-row form-row-recipients">
              <label className="form-label" htmlFor="reply-Cc">
                Cc
              </label>
              <RecipientAutocompleteInput
                id="reply-Cc"
                inputRef={ccRef}
                disabled={isSending}
                value={ccRaw}
                fromAccountId={selectedAccountId}
                accounts={accounts}
                selfAliases={declaredAliases}
                placeholder="Optional"
                onSearchContacts={onSearchContacts}
                onForgetContact={onForgetContact}
                onChange={(nextValue) => {
                  recipientsEditedRef.current = true;
                  setCcRaw(nextValue);
                }}
              />
            </div>
          )}

          {showBccRow && (
            <div className="form-row form-row-recipients">
              <label className="form-label" htmlFor="reply-Bcc">
                Bcc
              </label>
              <RecipientAutocompleteInput
                id="reply-Bcc"
                inputRef={bccRef}
                disabled={isSending}
                value={bccRaw}
                fromAccountId={selectedAccountId}
                accounts={accounts}
                selfAliases={declaredAliases}
                placeholder="Optional"
                onSearchContacts={onSearchContacts}
                onForgetContact={onForgetContact}
                onChange={(nextValue) => {
                  recipientsEditedRef.current = true;
                  setBccRaw(nextValue);
                }}
              />
            </div>
          )}

          {mode !== "forward" && computedEnvelope?.ambiguous && !toRaw.trim() && (
            <div className="reply-ambiguous-prompt" role="status">
              {candidateRecipients.length > 0 ? (
                <>
                  <span>
                    Multiple or ambiguous recipients — choose who to reply to:
                  </span>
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
                          }}
                        >
                          {formatted}
                        </button>
                      );
                    })}
                  </div>
                </>
              ) : (
                <span>
                  Only your own addresses or an invalid Reply-To were found. Enter a recipient in To before sending.
                </span>
              )}
            </div>
          )}

          {localDraft.syncMeta.gmailConflict && !sent && !isDiscarding && (
            <div
              className="draft-conflict-banner"
              role="alert"
              data-testid="composer-gmail-conflict-banner"
            >
              <span className="draft-conflict-banner-icon" aria-hidden="true">
                <Icon name="warning" size={14} />
              </span>
              <div className="draft-conflict-banner-copy">
                <strong className="draft-conflict-banner-title">
                  This draft was changed in Gmail
                </strong>
                <p className="draft-conflict-banner-sub">
                  {`The Gmail version was saved ${formatConflictRelativeTime(localDraft.syncMeta.gmailConflict.updatedAtMs)}. Your edits here are kept until you choose.`}
                </p>
              </div>
              <div className="draft-conflict-banner-actions">
                <button
                  type="button"
                  className="btn-triage"
                  data-testid="composer-conflict-keep-this"
                  disabled={resolvingConflict}
                  onClick={() => void handleResolveGmailConflict("keep_this")}
                >
                  Keep this version
                </button>
                <button
                  type="button"
                  className="btn-triage"
                  data-testid="composer-conflict-keep-gmail"
                  disabled={resolvingConflict}
                  onClick={() => void handleResolveGmailConflict("keep_other")}
                >
                  Keep Gmail version
                </button>
                <button
                  type="button"
                  className="btn-triage primary"
                  data-testid="composer-conflict-keep-both"
                  disabled={resolvingConflict}
                  onClick={() => void handleResolveGmailConflict("keep_both")}
                >
                  Keep both
                </button>
              </div>
            </div>
          )}

          {aiStatus === "offline" && (
            <div
              className="ai-offline-banner"
              role="status"
              data-testid="ai-offline-banner"
            >
              <span className="ai-offline-banner-icon" aria-hidden="true">
                <Icon name="warning" size={14} />
              </span>
              <span className="ai-offline-banner-copy">
                Local AI isn&apos;t responding. Your draft is safe, and you can keep writing and formatting.
              </span>
              <div className="ai-offline-banner-actions">
                <button
                  type="button"
                  className="btn-triage"
                  data-testid="ai-offline-retry"
                  onClick={handleRetryAi}
                >
                  Retry
                </button>
                <button
                  type="button"
                  className="btn-triage"
                  data-testid="ai-offline-settings"
                  onClick={() => onOpenAiSettings?.()}
                >
                  AI settings
                </button>
              </div>
            </div>
          )}

          {aiStatus === "ready" && ghostError && (
            <div
              className="ai-offline-banner"
              role="status"
              data-testid="ghost-unavailable-banner"
            >
              <span className="ai-offline-banner-icon" aria-hidden="true">
                <Icon name="warning" size={14} />
              </span>
              <span className="ai-offline-banner-copy">
                Ghost suggestions unavailable ({ghostError.label}): {ghostError.detail}
              </span>
              <div className="ai-offline-banner-actions">
                <button
                  type="button"
                  className="btn-triage"
                  data-testid="ghost-unavailable-dismiss"
                  onClick={() => setGhostError(null)}
                >
                  Dismiss
                </button>
                {onOpenAiSettings && (
                  <button
                    type="button"
                    className="btn-triage"
                    data-testid="ghost-unavailable-settings"
                    onClick={() => onOpenAiSettings()}
                  >
                    AI settings
                  </button>
                )}
              </div>
            </div>
          )}

          {sendFailureNotice && (
            <div
              className="attach-limit-banner"
              role="alert"
              data-testid="reply-send-failure-notice"
            >
              <span className="attach-limit-banner-icon" aria-hidden="true">
                <Icon name="warning" size={14} />
              </span>
              <span>{sendFailureNotice}</span>
            </div>
          )}

          {attachments.overLimitBannerText && (
            <div
              className="attach-limit-banner"
              role="alert"
              data-testid="attach-limit-banner"
            >
              <span className="attach-limit-banner-icon" aria-hidden="true">
                <Icon name="warning" size={14} />
              </span>
              <span>{attachments.overLimitBannerText}</span>
            </div>
          )}

          {attachments.toastMessage && (
            <div
              className="attach-toast"
              role="status"
              aria-live="polite"
              data-testid="attach-toast"
            >
              <span className="attach-toast-text">
                <Icon name="warning" size={14} />
                <span>{attachments.toastMessage}</span>
              </span>
              <button
                type="button"
                className="btn-icon"
                aria-label="Dismiss notice"
                onClick={attachments.dismissToast}
              >
                <Icon name="close" size={12} />
              </button>
            </div>
          )}

          <RichTextEditor
            ref={editorRef}
            ariaLabel="Reply draft body"
            onEditorReady={handleEditorReady}
            disabled={
              isSending ||
              sent ||
              isDiscarding ||
              !localDraft.owned ||
              localDraft.pendingSend
            }
            placeholder={`Write your reply, press ${formatShortcut({ mod: true, key: "J" })} to ask AI, or type / for commands…`}
            initialHtml={editorHtml || null}
            initialText={bodyText}
            quotedForward={mode === "forward" ? quotedForward : null}
            quotedReply={effectiveQuotedReply}
            quotedReplyExpanded={quotedReplyExpanded}
            onQuotedReplyExpandedChange={setQuotedReplyExpanded}
            privacyBadge={privacyBadge}
            aiOffline={aiStatus === "offline"}
            aiDisabled={aiStatus === "offline" || aiStatus === "disabled"}
            showSummarizeCommand={Boolean(threadContext?.trim())}
            onOpenAiSettings={onOpenAiSettings}
            onRunAiAction={handleRunAiAction}
            onCancelAiAction={handleCancelAiAction}
            onInsertSignature={handleInsertSignature}
            onAttachFile={() => void handleAttachFiles()}
            onInsertImage={() => void handleInsertImage()}
            onPasteFiles={(files) => {
              void attachments.addFiles(files, { fromPaste: true });
            }}
            onPasteRemoteImageBlocked={attachments.notifyRemoteImageBlocked}
            onDropFilesOnBody={(files, hadFolder, insertPos) => {
              dragDepthRef.current = 0;
              setIsDragOver(false);
              void attachments.addFiles(files, {
                dropOnBody: true,
                insertPos,
                hadFolder,
              });
            }}
            resolveInlineImageUrl={attachments.resolveInlineImageUrl}
            onInlineImageToAttachment={(attId) =>
              void attachments.convertInlineToChip(attId)
            }
            onInlineImageRemoved={attachments.removeByAttachmentId}
            onInlineImageRetry={(attId) => void attachments.retryItem(attId)}
            onInlineImageRequestOriginal={attachments.requestOriginalInlineImage}
            forwardInlineImageStates={attachments.forwardInlineImageStates}
            onRetryForwardInlineImage={attachments.retryForwardInlineImage}
            onRemoveForwardInlineImage={attachments.removeForwardInlineImage}
            onAiEditAccepted={handleAiEditAccepted}
            onActiveDiffChange={handleActiveDiffChange}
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
              if (!isDiffActiveRef.current) {
                setCleanBodyText(plainText);
                setCleanEditorHtml(html);
                if (typeof editorRef.current?.getInlineImageIds === "function") {
                  attachments.syncInlineImageIds(
                    editorRef.current.getInlineImageIds(),
                  );
                }
              }
              const nextNote = quotedForward
                ? plainText
                : splitForwardBody(plainText, defaultForwardBody, mode).note;
              ghost.handleCompositionEnd(nextNote, selectionStart, selectionEnd);
            }}
            onChange={({ html, plainText, selectionStart, selectionEnd }) => {
              setBodyText(plainText);
              setEditorHtml(html);
              if (!isDiffActiveRef.current) {
                setCleanBodyText(plainText);
                setCleanEditorHtml(html);
                if (typeof editorRef.current?.getInlineImageIds === "function") {
                  attachments.syncInlineImageIds(
                    editorRef.current.getInlineImageIds(),
                  );
                }
                if (!suppressGhostBodyChangeRef.current) {
                  if (plainText.trim().length === 0) {
                    if (originRef.current !== "hand-written") {
                      setOrigin("hand-written");
                      setAiLabel(undefined);
                      aiAcceptedBaselineLenRef.current = null;
                    }
                  } else if (
                    originRef.current === "ai-drafted" &&
                    aiAcceptedBaselineLenRef.current !== null &&
                    Math.abs(plainText.length - aiAcceptedBaselineLenRef.current) >= 12
                  ) {
                    setOrigin("ai-assisted");
                  }
                }
              }
              if (!suppressGhostBodyChangeRef.current) {
                const nextNote = quotedForward
                  ? plainText
                  : splitForwardBody(plainText, defaultForwardBody, mode).note;
                ghost.handleBodyChange(nextNote, selectionStart, selectionEnd);
              }
            }}
          />

          <AttachmentChipStrip
            chips={attachments.regularChips}
            inlineCount={attachments.activeInlineCount}
            totalEncodedBytes={attachments.totalEncodedBytes}
            showTotalLine={attachments.showTotalLine}
            isWarningLimit={attachments.isWarningLimit}
            isOverLimit={attachments.isOverLimit}
            accountProvider={selectedAccount?.provider ?? "gmail"}
            disabled={isSending || sent || isDiscarding}
            liveStatus={attachments.liveStatus}
            activeLightbox={attachments.activeLightbox}
            lightboxQuickLookPending={attachments.lightboxQuickLookPending}
            lightboxQuickLookFeedback={attachments.lightboxQuickLookFeedback}
            onPreview={(localId, openNative) =>
              void attachments.openPreview(localId, openNative)
            }
            onCloseLightbox={attachments.closeLightbox}
            onRemove={(localId) => void attachments.removeItem(localId)}
            onCancel={(localId) => void attachments.cancelItem(localId)}
            onRetry={(localId) => void attachments.retryItem(localId)}
            onShowInBody={(localId) =>
              void attachments.convertChipToInline(localId)
            }
            onFocusEditor={() => editorRef.current?.focus()}
          />

          {sent && (
            <div className="ai-draft-status-bar is-sent" role="status">
              <Icon name="check" size={14} />
              <span>Sent</span>
            </div>
          )}

          {errorMsg && (
            <div className="ai-draft-error" role="status">
              {errorMsg}
            </div>
          )}

          <div className="ai-draft-footer">
            <div className="composer-footer-tools">
              <button
                type="button"
                className="btn-icon composer-footer-icon-btn"
                data-testid="composer-attach-btn"
                aria-label="Attach files"
                title={`Attach files (${formatShortcut({ mod: true, shift: true, key: "A" })})`}
                disabled={isSending}
                onClick={() => void handleAttachFiles()}
              >
                <Icon name="paperclip" size={14} />
              </button>
              <button
                type="button"
                className="btn-icon composer-footer-icon-btn"
                data-testid="composer-signature-btn"
                aria-label="Insert signature"
                title={
                  accountSignature.trim()
                    ? "Insert signature"
                    : "No signature configured — set one in Settings"
                }
                disabled={isSending}
                onClick={handleInsertSignature}
              >
                <Icon name="signature" size={14} />
              </button>
            </div>
            <div className="composer-footer-spacer" />
            <div className="ai-draft-actions">
              <PrivacyBadgePill
                badge={privacyBadge}
                compact
                offline={aiStatus === "offline"}
                onOpenAiSettings={onOpenAiSettings}
              />
              <button
                type="button"
                className="btn-icon composer-discard-btn"
                data-testid="composer-discard-btn"
                aria-label="Discard draft"
                title="Discard draft"
                disabled={isSending}
                onClick={() => void handleDiscard()}
              >
                <Icon name="trash" size={14} />
                <span className="sr-only">Discard</span>
              </button>
              <div className="send-split-group">
                <button
                  type="button"
                  className="btn-send-explicit"
                  title={`Send (${formatShortcut({ mod: true, key: "Enter" })})`}
                  disabled={!canSend}
                  onClick={() => void handleExplicitSendClick()}
                >
                  <Icon name="send" size={14} />
                  <span>{isSending ? "Sending..." : "Send"}</span>
                  <KeyboardHint className="kbd-compact">
                    {formatCompactShortcut({ mod: true, key: "Enter" })}
                  </KeyboardHint>
                </button>
                <button
                  ref={sendLaterBtnRef}
                  type="button"
                  className="btn-send-more"
                  data-testid="send-later-btn"
                  aria-label="Send later"
                  aria-haspopup="menu"
                  aria-expanded={sendLaterOpen}
                  title={`Send later (${formatShortcut({ mod: true, shift: true, key: "Enter" })})`}
                  disabled={!canSend}
                  onClick={handleOpenSendLater}
                >
                  <Icon name="chevronDown" size={14} />
                </button>
                <SendLaterMenu
                  open={sendLaterOpen && canSend}
                  mode="schedule"
                  placement="above"
                  anchorRef={sendLaterBtnRef}
                  helperActive={helperActive}
                  onSelectTime={(sendAtIso) => void handleScheduleSend(sendAtIso)}
                  onClose={() => setSendLaterOpen(false)}
                />
              </div>
            </div>
          </div>
        </fieldset>
        </>
      )}
    </section>
  );
}
