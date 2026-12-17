import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import { hasOpenModalLayer } from "../shared/modalLayerStack";
import {
  formatCompactShortcut,
  formatShortcut,
  savedOnDeviceLabel,
} from "../shared/platform";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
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
  PrivacyBadge,
  QueuedSendRequest,
  QueueSendResult,
  SendMessageRequest,
  SendResult,
} from "../../contracts/types";
import {
  DEFAULT_DRAFT_TONE,
  buildSendMessageRequest,
  executeExplicitSend,
  formatRecipientStrings,
  validateComposeSend,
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
import { PrivacyBadgePill } from "./PrivacyBadgePill";
import { RecipientAutocompleteInput } from "./RecipientAutocompleteInput";
import { RichTextEditor, type RichTextEditorHandle } from "./RichTextEditor";
import { SendLaterMenu } from "./SendLaterMenu";
import { useSelfAliases } from "./selfAliases";
import {
  formatSignatureHtml,
  formatSignaturePlainText,
  getAccountSignature,
  useAccountSignature,
} from "./signatureStore";
import {
  draftIdForAccount,
  readLocalDraft,
  resolveDraftBody,
  resolveDraftConflict,
  useLocalDraft,
  useDraftClose,
  type ComposeLocalDraft,
  type DeletedDraftSnapshot,
  type DraftCloseRef,
  type DraftConflictChoice,
  type DraftOrigin,
} from "./localDraftStore";
import { useGhostAutocomplete } from "./useGhostAutocomplete";
import { classifyGhostError, type GhostErrorSummary } from "./ghostDiagnostics";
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
  initialNotice?: string | null;
  initialAttachments?: DraftAttachmentMeta[];
  initialTone?: DraftTone;
  demoMode?: boolean;
  attachmentApi?: DraftAttachmentApi;
  releaseAttachmentsOnDiscard?: boolean;
  privacyBadge?: PrivacyBadge | null;
  autoDraftOnOpen?: boolean;
  autoDraftOnReply?: boolean;
  draftingEnabled?: boolean;
  onGenerateDraft?: (req: DraftRequest) => Promise<DraftResponse>;
  onCancelDraftRequest?: (requestId: string) => Promise<void>;
  onOpenAiSettings?: () => void;
  onSearchContacts?: (req: ContactSearchRequest) => Promise<ContactSuggestion[]>;
  onForgetContact?: (email: string) => Promise<boolean>;
  onSend?: (req: SendMessageRequest) => Promise<SendResult | void>;
  onSendWithIdempotency?: (
    req: SendMessageRequest,
    idempotencyKey: string,
  ) => Promise<SendResult | void>;
  /** Configured send delay in seconds (0 = immediate send; > 0 = queue via onQueueSend). */
  sendDelaySeconds?: number;
  /** Whether the OS background send helper is currently active (shown in Send Later menu footer). */
  helperActive?: boolean;
  onQueueSend?: (req: QueuedSendRequest) => Promise<QueueSendResult>;
  onQueued?: (result: QueueSendResult) => void;
  onCheckSent?: (idempotencyKey: string) => Promise<SendIntentCheckResult>;
  onClose?: () => void;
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
  /** Delete remote Gmail draft copy on discard, schedule, or account migration. */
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
  initialNotice = null,
  initialAttachments,
  initialTone = DEFAULT_DRAFT_TONE,
  demoMode = false,
  attachmentApi,
  releaseAttachmentsOnDiscard = false,
  privacyBadge = null,
  autoDraftOnOpen = true,
  autoDraftOnReply = true,
  draftingEnabled = true,
  onGenerateDraft = hearthApi.generateDraft,
  onCancelDraftRequest,
  onOpenAiSettings,
  onSearchContacts,
  onForgetContact,
  onSend,
  onSendWithIdempotency,
  sendDelaySeconds = 0,
  helperActive = true,
  onQueueSend,
  onQueued,
  onCheckSent = checkSendIntent,
  onClose,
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
}: ComposeModalProps) {
  const declaredAliases = useSelfAliases();
  const defaultAccountId = initialAccountId ?? accounts[0]?.id ?? "";

  const [accountId, setAccountId] = useState(defaultAccountId);
  const [toRaw, setToRaw] = useState(initialTo);
  const [ccRaw, setCcRaw] = useState(initialCc);
  const [bccRaw, setBccRaw] = useState(initialBcc);
  const [ccOpen, setCcOpen] = useState(() => Boolean(initialCc.trim()));
  const [bccOpen, setBccOpen] = useState(() => Boolean(initialBcc.trim()));
  const [subject, setSubject] = useState(initialSubject);
  const [bodyText, setBodyText] = useState(initialBody);
  const [editorHtml, setEditorHtml] = useState(initialBodyHtml ?? "");
  const [cleanBodyText, setCleanBodyText] = useState(initialBody);
  const [cleanEditorHtml, setCleanEditorHtml] = useState(initialBodyHtml ?? "");
  const [quotedForward, setQuotedForward] = useState<QuotedForwardPayload | null>(
    initialQuotedForward ?? null,
  );
  const [prefillNotice, setPrefillNotice] = useState<string | null>(initialNotice);
  const [sendFailureNotice, setSendFailureNotice] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [origin, setOrigin] = useState<DraftOrigin>("hand-written");
  const [aiLabel, setAiLabel] = useState<string | undefined>(undefined);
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
  const [sendOutcome, setSendOutcome] = useState<SendSafetyOutcome>("idle");
  const [isCheckingSent, setIsCheckingSent] = useState(false);
  const [checkSentNotice, setCheckSentNotice] = useState<string | null>(null);
  const [editingWhileUnknown, setEditingWhileUnknown] = useState(false);
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() =>
    loadOrCreateIdempotencyKey(draftId),
  );
  const [sent, setSent] = useState(false);

  const accountSignature = useAccountSignature(accountId);
  const aiStatus: AiAvailabilityStatus = !draftingEnabled
    ? "disabled"
    : aiOffline
      ? "offline"
      : "ready";

  const showCcRow = ccOpen || ccRaw.trim().length > 0;
  const showBccRow = bccOpen || bccRaw.trim().length > 0;

  const sendLock = useRef(false);
  const activeDraftIdRef = useRef(draftId);
  const idempotencyKeyRef = useRef(idempotencyKey);
  idempotencyKeyRef.current = idempotencyKey;
  const toRef = useRef<HTMLInputElement>(null);
  const ccRef = useRef<HTMLInputElement>(null);
  const bccRef = useRef<HTMLInputElement>(null);
  const sendLaterBtnRef = useRef<HTMLButtonElement | null>(null);
  const pendingFocusFieldRef = useRef<"cc" | "bcc" | null>(null);
  const editorRef = useRef<RichTextEditorHandle>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const suppressGhostBodyChangeRef = useRef(false);
  const isDiffActiveRef = useRef(false);
  const originRef = useRef<DraftOrigin>(origin);
  originRef.current = origin;
  const bodyTextRef = useRef(bodyText);
  bodyTextRef.current = bodyText;
  const aiAcceptedBaselineLenRef = useRef<number | null>(null);
  const restoredDraftRef = useRef(false);
  const signatureAutoInsertedRef = useRef(false);
  const activeAiRequestIdRef = useRef<string | null>(null);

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

  const attachments = useDraftAttachments({
    accountId,
    draftId: activeDraftIdRef.current ?? draftId,
    bodyText: cleanBodyText,
    bodyHtml: cleanEditorHtml,
    quotedForwardHtml: quotedForward?.bodyHtml ?? null,
    demoMode,
    api: attachmentApi,
    editorRef,
  });

  const initialAttachmentsHydratedRef = useRef(false);
  useEffect(() => {
    if (
      !initialAttachmentsHydratedRef.current &&
      !restoredDraftRef.current &&
      initialAttachments &&
      initialAttachments.length > 0
    ) {
      initialAttachmentsHydratedRef.current = true;
      attachments.restoreFromDraftMeta(initialAttachments, accountId);
    }
  }, [initialAttachments, accountId, attachments.restoreFromDraftMeta]);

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

  const hasDraggedFiles = (event: DragEvent<HTMLDivElement>): boolean => {
    const types = event.dataTransfer?.types;
    if (!types) return false;
    return Array.from(types).includes("Files");
  };

  const handleDragEnter = useCallback((event: DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setIsDragOver(true);
  }, []);

  const handleDragOver = useCallback((event: DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = "copy";
    }
  }, []);

  const handleDragLeave = useCallback((event: DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(event)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragOver(false);
    }
  }, []);

  const handleDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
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
  const savedDraft = useMemo<ComposeLocalDraft>(
    () => ({
      accountId,
      toRaw,
      ccRaw,
      bccRaw,
      subject,
      bodyText: cleanBodyText,
      ...(persistedBodyHtml !== undefined ? { bodyHtml: persistedBodyHtml } : {}),
      ...(quotedForward
        ? {
            quotedForwardHeader: quotedForward.headerText,
            quotedForwardHtml: quotedForward.bodyHtml,
          }
        : {}),
      tone: initialTone,
      instruction: "",
      origin,
      ...(aiLabel ? { aiLabel } : {}),
      ...(prefillNotice ? { mailtoNotice: prefillNotice } : {}),
      ...(sendFailureNotice ? { sendFailureNotice } : {}),
      ...(attachments.persistedMeta.length > 0
        ? { attachments: attachments.persistedMeta }
        : {}),
    }),
    [
      accountId,
      toRaw,
      ccRaw,
      bccRaw,
      subject,
      cleanBodyText,
      persistedBodyHtml,
      quotedForward,
      initialTone,
      origin,
      aiLabel,
      prefillNotice,
      sendFailureNotice,
      attachments.persistedMeta,
    ],
  );

  const localDraft = useLocalDraft<ComposeLocalDraft>(
    draftId,
    savedDraft,
    (draft) => {
      restoredDraftRef.current = true;
      const resolved = resolveDraftBody(draft);
      if (typeof draft.accountId === "string") setAccountId(draft.accountId);
      if (typeof draft.toRaw === "string") setToRaw(draft.toRaw);
      if (typeof draft.ccRaw === "string") {
        setCcRaw(draft.ccRaw);
        if (draft.ccRaw.trim()) setCcOpen(true);
      }
      if (typeof draft.bccRaw === "string") {
        setBccRaw(draft.bccRaw);
        if (draft.bccRaw.trim()) setBccOpen(true);
      }
      if (typeof draft.subject === "string") setSubject(draft.subject);
      setBodyText(resolved.plainText);
      setEditorHtml(resolved.bodyHtml ?? "");
      setCleanBodyText(resolved.plainText);
      setCleanEditorHtml(resolved.bodyHtml ?? "");
      setQuotedForward(resolved.quotedForward ?? null);
      if (draft.origin) {
        setOrigin(draft.origin);
        if (draft.origin === "ai-drafted") {
          aiAcceptedBaselineLenRef.current = resolved.plainText.length;
        }
      } else {
        setOrigin("hand-written");
      }
      setAiLabel(typeof draft.aiLabel === "string" ? draft.aiLabel : undefined);
      if (resolved.bodyHtml) {
        editorRef.current?.setContentFromHtml(resolved.bodyHtml);
      } else {
        editorRef.current?.setContentFromPlainText(resolved.plainText);
      }
      setPrefillNotice(draft.mailtoNotice ?? null);
      setSendFailureNotice(draft.sendFailureNotice ?? null);
      if (draft.attachments && draft.attachments.length > 0) {
        initialAttachmentsHydratedRef.current = true;
        attachments.restoreFromDraftMeta(draft.attachments, draft.accountId);
      }
    },
    !!(
      initialTo ||
      initialCc ||
      initialBcc ||
      initialSubject ||
      initialBody ||
      initialBodyHtml ||
      initialQuotedForward ||
      initialNotice ||
      (initialAttachments && initialAttachments.length > 0)
    ),
    { active: isOpen },
  );

  useEffect(() => {
    if (!accountId && !initialAccountId && accounts.length > 0) {
      setAccountId(accounts[0].id);
    }
  }, [accountId, initialAccountId, accounts]);

  useEffect(() => {
    activeDraftIdRef.current = draftId;
    restoredDraftRef.current = false;
    signatureAutoInsertedRef.current = false;
    const key = loadOrCreateIdempotencyKey(draftId);
    idempotencyKeyRef.current = key;
    setIdempotencyKey(key);
  }, [draftId]);

  useEffect(() => {
    if (localDraft.pendingSend && !isSending && !sent) {
      setSendOutcome((prev) => (prev === "idle" ? "unknown" : prev));
    }
  }, [localDraft.pendingSend, isSending, sent]);

  const lastScheduledSavedAtRef = useRef<number | null>(null);
  useEffect(() => {
    const activeId = activeDraftIdRef.current ?? draftId;
    if (
      !isOpen ||
      !activeId ||
      !localDraft.ready ||
      !localDraft.owned ||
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
    onScheduleDraftSyncPush?.(activeId);
  }, [
    isOpen,
    draftId,
    localDraft.ready,
    localDraft.owned,
    localDraft.saveStatus,
    localDraft.lastSavedAt,
    localDraft.syncMeta.gmailConflict,
    sent,
    isDiscarding,
    isSending,
    onScheduleDraftSyncPush,
  ]);

  // AC 18: Auto-insert configured signature once at bottom of a fresh compose message.
  useEffect(() => {
    if (
      !isOpen ||
      !localDraft.ready ||
      !localDraft.owned ||
      localDraft.pendingSend ||
      restoredDraftRef.current ||
      signatureAutoInsertedRef.current ||
      Boolean(initialBody) ||
      Boolean(initialBodyHtml) ||
      Boolean(initialQuotedForward) ||
      !accountSignature.trim()
    ) {
      return;
    }
    const ed = editorRef.current;
    if (!ed) return;
    if (ed.getPlainText().trim().length > 0) {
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
    isOpen,
    localDraft.ready,
    localDraft.owned,
    localDraft.pendingSend,
    initialBody,
    initialBodyHtml,
    initialQuotedForward,
    accountSignature,
  ]);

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
    const timer = window.setTimeout(() => setPresent(false), 200);
    return () => window.clearTimeout(timer);
  }, [isOpen, present]);

  useEffect(
    () => () => {
      if (wasOpen.current) restoreFocus();
    },
    [],
  );

  useDraftClose(closeRef, isSending || isDiscarding, localDraft);

  useEffect(() => {
    const handle = editorRef.current;
    const el = handle?.getEditorElement?.();
    if (handle && el) {
      composeEditorHandleMap.set(el, handle);
    }
  });

  const toRawRef = useRef(toRaw);
  toRawRef.current = toRaw;

  const handleEditorReady = useCallback(() => {
    if (!isOpen || !localDraft.ready || !localDraft.owned) return;
    if (!toRawRef.current.trim()) return;
    const active = typeof document !== "undefined" ? document.activeElement : null;
    if (
      active &&
      active !== document.body &&
      active !== document.documentElement &&
      dialogRef.current?.contains(active)
    ) {
      return;
    }
    editorRef.current?.focus(signatureAutoInsertedRef.current ? "start" : "end");
  }, [isOpen, localDraft.ready, localDraft.owned]);

  useEffect(() => {
    if (!isOpen) {
      setSendLaterOpen(false);
      restoredDraftRef.current = false;
      return;
    }
    setSent(false);
    if (localDraft.ready && localDraft.owned && toRaw.trim() && editorRef.current) {
      editorRef.current.focus(signatureAutoInsertedRef.current ? "start" : "end");
    } else if (localDraft.ready && localDraft.owned && toRef.current && !toRef.current.disabled) {
      toRef.current.focus();
    } else {
      dialogRef.current?.focus({ preventScroll: true });
    }
  }, [isOpen, present, localDraft.ready, localDraft.owned]);

  const escapeActionRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!isOpen || typeof document === "undefined") return;
    const onDocumentKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (event.defaultPrevented || event.isComposing || hasOpenModalLayer()) return;
      if (document.querySelector(".hearth-settings-root")) return;
      if (!overlayRef.current?.isConnected || overlayRef.current.closest("[inert]")) return;
      if (event.target instanceof HTMLSelectElement) return;
      if (
        dialogRef.current &&
        event.target instanceof Node &&
        dialogRef.current.contains(event.target)
      ) {
        return;
      }
      if (editorRef.current?.isDiffActive() || isDiffActiveRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      escapeActionRef.current?.();
    };
    document.addEventListener("keydown", onDocumentKeyDown);
    return () => document.removeEventListener("keydown", onDocumentKeyDown);
  }, [isOpen]);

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
      const wasEmpty = bodyTextRef.current.trim().length === 0;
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
        setAiLabel("AI draft");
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
    enableInitialGhost: false,
    enabled: autoDraftOnOpen && autoDraftOnReply && draftingEnabled,
    aiOffline: aiStatus === "offline",
    privacyBadgeReady: privacyBadge !== null,
    leaseOwned: localDraft.ready && localDraft.owned && !localDraft.pendingSend,
    suspended:
      !isOpen ||
      sent ||
      isDiscarding ||
      isDiffActive ||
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
    tone: initialTone,
    threadContext: null,
    selfAddress,
    category: null,
    allowContinuationOnEmptyNoteWithSubject: true,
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
        accountId,
        threadId: null,
        replyMode: "compose",
        to: formattedTo,
        cc: formattedCc,
        subject: subject.trim() || null,
        selfAddress,
        threadContext: null,
        category: null,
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
      accountId,
      formattedTo,
      formattedCc,
      subject,
      selfAddress,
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
    if (!active && editorRef.current) {
      setCleanBodyText(editorRef.current.getCleanPlainText());
      setCleanEditorHtml(editorRef.current.getCleanHtml());
      if (typeof editorRef.current.getInlineImageIds === "function") {
        attachments.syncInlineImageIds(editorRef.current.getInlineImageIds());
      }
    }
  }, [attachments.syncInlineImageIds]);

  const handleAiEditAccepted = useCallback(
    (kind: "draft" | "edit", label: string) => {
      const ed = editorRef.current;
      const nextPlain = ed?.getCleanPlainText() ?? bodyTextRef.current;
      const nextHtml = ed?.getCleanHtml() ?? "";
      setCleanBodyText(nextPlain);
      setCleanEditorHtml(nextHtml);
      if (kind === "draft") {
        setOrigin("ai-drafted");
        setAiLabel(label || "AI draft");
        aiAcceptedBaselineLenRef.current = nextPlain.length;
      } else {
        setOrigin((prev) => (prev === "ai-drafted" ? "ai-drafted" : "ai-assisted"));
        setAiLabel((prev) => prev || label);
      }
    },
    [],
  );

  const handleInsertSignature = useCallback(() => {
    const sig = getAccountSignature(accountId);
    if (!sig.trim()) {
      setErrorMsg("No signature configured for this account. Add one in Settings.");
      return;
    }
    const sigHtml = formatSignatureHtml(sig);
    const sigPlain = formatSignaturePlainText(sig);
    setErrorMsg(null);
    editorRef.current?.insertSignature(sigHtml, sigPlain);
    editorRef.current?.focus();
  }, [accountId]);

  const handleRetryAi = useCallback(() => {
    setAiOffline(false);
    setGhostError(null);
    setErrorMsg(null);
  }, []);

  const quotedForwardPlainTail = useMemo(
    () =>
      quotedForward
        ? `\n\n${quotedForward.headerText.trim()}\n\n${htmlToPlainText(quotedForward.bodyHtml)}`
        : "",
    [quotedForward],
  );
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

  const hasGmailConflict = Boolean(localDraft.syncMeta.gmailConflict);

  const sendDisabled =
    !validation.valid ||
    isSending ||
    isCheckingSent ||
    sendBlockedBySafety ||
    hasGmailConflict ||
    attachments.sendBlockedByAttachments ||
    !localDraft.ready ||
    !localDraft.owned;

  async function handleResolveGmailConflict(choice: DraftConflictChoice) {
    const activeId = activeDraftIdRef.current ?? draftId;
    const conflict = localDraft.syncMeta.gmailConflict;
    if (!activeId || !conflict || resolvingConflict) return;
    setResolvingConflict(true);
    setErrorMsg(null);
    try {
      if (onResolveGmailConflict) {
        await onResolveGmailConflict(activeId, choice);
      } else {
        await resolveDraftConflict(activeId, choice);
      }
      if (choice === "keep_other") {
        const updated = await readLocalDraft<ComposeLocalDraft>(activeId).catch(
          () => undefined,
        );
        const nextTo = updated?.toRaw ?? conflict.toRaw;
        const nextCc = updated?.ccRaw ?? conflict.ccRaw;
        const nextBcc = updated?.bccRaw ?? conflict.bccRaw;
        const nextSubject = updated?.subject ?? conflict.subject;
        const nextBodyText = updated?.bodyText ?? conflict.bodyText;
        const nextBodyHtml = updated?.bodyHtml ?? conflict.bodyHtml ?? "";
        const nextAttachments = updated?.attachments ?? conflict.attachments ?? [];
        setToRaw(nextTo);
        setCcRaw(nextCc);
        if (nextCc.trim()) setCcOpen(true);
        setBccRaw(nextBcc);
        if (nextBcc.trim()) setBccOpen(true);
        setSubject(nextSubject);
        setBodyText(nextBodyText);
        setEditorHtml(nextBodyHtml);
        setCleanBodyText(nextBodyText);
        setCleanEditorHtml(nextBodyHtml);
        if (nextBodyHtml) {
          editorRef.current?.setContentFromHtml(nextBodyHtml);
        } else {
          editorRef.current?.setContentFromPlainText(nextBodyText);
        }
        attachments.restoreFromDraftMeta(nextAttachments, accountId);
      }
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Could not resolve draft conflict.",
      );
    } finally {
      setResolvingConflict(false);
    }
  }

  async function dispatchSend(
    req: SendMessageRequest,
    key: string,
  ): Promise<SendResult | void> {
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
    handleCancelAiAction();
    setToRaw("");
    setCcRaw("");
    setBccRaw("");
    setCcOpen(false);
    setBccOpen(false);
    setSubject("");
    setBodyText("");
    setEditorHtml("");
    setCleanBodyText("");
    setCleanEditorHtml("");
    setQuotedForward(null);
    setSendFailureNotice(null);
    setOrigin("hand-written");
    setAiLabel(undefined);
    aiAcceptedBaselineLenRef.current = null;
    editorRef.current?.setContentFromPlainText("");
    attachments.clearLocalState({ releaseRemote: true });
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
    handleCancelAiAction();
    setToRaw("");
    setCcRaw("");
    setBccRaw("");
    setCcOpen(false);
    setBccOpen(false);
    setSubject("");
    setBodyText("");
    setEditorHtml("");
    setCleanBodyText("");
    setCleanEditorHtml("");
    setQuotedForward(null);
    setSendFailureNotice(null);
    setOrigin("hand-written");
    setAiLabel(undefined);
    aiAcceptedBaselineLenRef.current = null;
    editorRef.current?.setContentFromPlainText("");
    attachments.clearLocalState({ releaseRemote: false });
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
    if (editorRef.current?.isDiffActive() || isDiffActiveRef.current) {
      editorRef.current?.pulseDiffBar();
      return;
    }
    if (
      sendLock.current ||
      isCheckingSent ||
      !localDraft.ready ||
      !localDraft.owned ||
      sendBlockedBySafety ||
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
      return;
    }

    const activeKey =
      idempotencyKeyRef.current || loadOrCreateIdempotencyKey(activeDraftIdRef.current);
    idempotencyKeyRef.current = activeKey;
    setErrorMsg(null);
    setCheckSentNotice(null);
    setEditingWhileUnknown(false);
    ghost.cancelGhost();
    sendLock.current = true;
    setIsSending(true);
    setSendOutcome("sending");
    setSent(false);
    try {
      if (!(await localDraft.beginSend())) {
        setSendOutcome("idle");
        return;
      }
      const liveHtml = editorRef.current?.getCleanHtml() ?? cleanEditorHtml;
      const livePlain = editorRef.current?.getCleanPlainText() ?? cleanBodyText;
      const outgoing = prepareOutgoingBody({
        editorHtml: liveHtml,
        plainTextFallback: livePlain,
        quotedForward,
      });

      const linkedGmailDraftId = localDraft.syncMeta.gmailDraftId ?? null;

      if (sendDelaySeconds > 0) {
        const baseReq = buildSendMessageRequest({
          accountId,
          to: check.to,
          cc: check.cc,
          bcc: check.bcc,
          subject: subject.trim(),
          bodyText: outgoing.bodyText,
          bodyHtml: outgoing.bodyHtml ?? null,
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
          gmailDraftId: linkedGmailDraftId,
          explicitUserSendAction: true,
        },
        (req) =>
          dispatchSend(
            attachments.sendAttachmentIds.length > 0
              ? { ...req, attachment_ids: attachments.sendAttachmentIds }
              : req,
            activeKey,
          ),
      );
      if (draftId && !result) throw new Error("No send confirmation was returned.");
      await completeConfirmedSend(result);
    } catch (err) {
      if (sendDelaySeconds > 0) {
        await localDraft.recoverSend();
        setSendOutcome("failed");
        setErrorMsg(
          err instanceof Error ? err.message : "Could not queue message to send.",
        );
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

  function handleOpenSendLater() {
    if (editorRef.current?.isDiffActive() || isDiffActiveRef.current) {
      editorRef.current?.pulseDiffBar();
      return;
    }
    if (sendDisabled) {
      setErrorMsg(
        hasGmailConflict
          ? "Resolve the draft conflict before sending."
          : (attachments.sendBlockedReason ??
            (sendBlockedBySafety
              ? "Check Sent before retrying."
              : (validation.errors[0] ?? "Fix fields before sending."))),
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
      isCheckingSent ||
      !localDraft.ready ||
      !localDraft.owned ||
      sendBlockedBySafety ||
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
      return;
    }

    const activeKey =
      idempotencyKeyRef.current || loadOrCreateIdempotencyKey(activeDraftIdRef.current);
    idempotencyKeyRef.current = activeKey;
    setSendLaterOpen(false);
    setErrorMsg(null);
    setCheckSentNotice(null);
    setEditingWhileUnknown(false);
    ghost.cancelGhost();
    sendLock.current = true;
    setIsSending(true);
    setSendOutcome("sending");
    setSent(false);
    try {
      if (!(await localDraft.beginSend())) {
        setSendOutcome("idle");
        return;
      }
      const liveHtml = editorRef.current?.getCleanHtml() ?? cleanEditorHtml;
      const livePlain = editorRef.current?.getCleanPlainText() ?? cleanBodyText;
      const outgoing = prepareOutgoingBody({
        editorHtml: liveHtml,
        plainTextFallback: livePlain,
        quotedForward,
      });
      const baseReq = buildSendMessageRequest({
        accountId,
        to: check.to,
        cc: check.cc,
        bcc: check.bcc,
        subject: subject.trim(),
        bodyText: outgoing.bodyText,
        bodyHtml: outgoing.bodyHtml ?? null,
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
        draft_id: activeDraftIdRef.current ?? null,
        kind: quotedForward ? "forward" : "new",
        scheduled: true,
        send_at: sendAtIso,
      });
      if (scheduledGmailDraftId) {
        onDeleteRemoteGmailDraft?.(accountId, scheduledGmailDraftId);
      }
      await completeQueuedSend({
        ...queueResult,
        scheduled: queueResult.scheduled ?? true,
        send_at: queueResult.send_at ?? sendAtIso,
      });
    } catch (err) {
      await localDraft.recoverSend();
      setSendOutcome("failed");
      setErrorMsg(
        err instanceof Error ? err.message : "Could not schedule message.",
      );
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
    handleCancelAiAction();
    ghost.cancelGhost();
    const activeId = activeDraftIdRef.current ?? draftId;
    if (onPopout && draftId && !sent) {
      void localDraft.releaseForClose(
        () => {
          if (activeId && !hasGmailConflict) {
            onFlushDraftSyncPush?.(activeId, "close");
          }
          onClose?.();
        },
        "Could not save the draft. Continue editing here.",
        { dismissOnFailure: true },
      );
      return;
    }
    if (activeId && !sent && !hasGmailConflict) {
      void localDraft.saveNow().finally(() => {
        onFlushDraftSyncPush?.(activeId, "close");
      });
    }
    onClose?.();
  }

  escapeActionRef.current = () => {
    if (sendLaterOpen) return;
    if (ghost.isComposing()) return;
    if (ghost.isActive) ghost.dismissGhost();
    else if (!isSending) handleClose();
  };

  async function handleDiscard() {
    if (sendLock.current || !localDraft.ready || !localDraft.owned) return;
    sendLock.current = true;
    setIsDiscarding(true);
    const activeId = activeDraftIdRef.current;
    const existing = activeId
      ? await readLocalDraft<ComposeLocalDraft>(activeId).catch(() => undefined)
      : undefined;
    const hasDraftContent = Boolean(
      existing ||
        toRaw.trim() ||
        ccRaw.trim() ||
        bccRaw.trim() ||
        subject.trim() ||
        cleanBodyText.trim() ||
        quotedForward ||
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
      onDeleteRemoteGmailDraft?.(existing?.accountId ?? accountId, remoteGmailDraftId);
    }
    const discardedSnapshot: DeletedDraftSnapshot | null =
      activeId && hasDraftContent
        ? {
            id: activeId,
            value: existing ?? { ...savedDraft, updatedAt: Date.now() },
          }
        : null;
    clearIdempotencyKey(activeId);
    const nextKey = generateIdempotencyKey();
    idempotencyKeyRef.current = nextKey;
    setIdempotencyKey(nextKey);
    handleCancelAiAction();
    ghost.cancelGhost();
    setSent(false);
    setSendOutcome("idle");
    setCheckSentNotice(null);
    setCheckedSent(false);
    setEditingWhileUnknown(false);
    setToRaw("");
    setCcRaw("");
    setBccRaw("");
    setCcOpen(false);
    setBccOpen(false);
    setSubject("");
    setBodyText("");
    setEditorHtml("");
    setCleanBodyText("");
    setCleanEditorHtml("");
    setQuotedForward(null);
    setSendFailureNotice(null);
    setOrigin("hand-written");
    setAiLabel(undefined);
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
    onClose?.();
    sendLock.current = false;
    setIsDiscarding(false);
  }

  function handleEditorKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!isOpen) return;
    const mod = event.metaKey || event.ctrlKey;
    const lower = event.key.toLowerCase();

    if (mod && !event.shiftKey && !event.altKey && lower === "s") {
      event.preventDefault();
      event.stopPropagation();
      const activeId = activeDraftIdRef.current ?? draftId;
      void localDraft.saveNow().then((saved) => {
        if (saved && activeId && !hasGmailConflict) {
          onFlushDraftSyncPush?.(activeId, "save_now");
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
      else if (!isSending) handleClose();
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
      if (sendDisabled) {
        setErrorMsg(
          hasGmailConflict
            ? "Resolve the draft conflict before sending."
            : (attachments.sendBlockedReason ??
              (sendBlockedBySafety
                ? "Check Sent before retrying."
                : (validation.errors[0] ?? "Fix fields before sending."))),
        );
        return;
      }
      void handleExplicitSendClick();
    }
  }

  const headerTitle = subject.trim()
    ? subject.trim()
    : quotedForward
      ? "Forward"
      : "New message";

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
    if (draftSyncState) {
      const setting = draftSyncState.accounts.find((a) => a.account_id === accountId);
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
        <div className="modal-header">
          <span className="modal-header-title">
            <Icon name="mail" size={14} />
            <span className="modal-header-title-text">{headerTitle}</span>
          </span>
          <div className="modal-header-actions">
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
                aria-label="Pop out message into new window"
                disabled={!localDraft.ready || !localDraft.owned || isSending}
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
              title="Close and keep draft"
              disabled={isSending}
              onClick={handleClose}
            >
              <Icon name="close" size={14} />
            </button>
          </div>
        </div>

        {prefillNotice && (
          <div
            className="compose-prefill-notice"
            role="status"
            data-testid="compose-prefill-notice"
          >
            <Icon name="warning" size={14} />
            <span>{prefillNotice}</span>
          </div>
        )}
        {sendFailureNotice && (
          <div
            className="attach-limit-banner"
            role="alert"
            data-testid="compose-send-failure-notice"
          >
            <span className="attach-limit-banner-icon" aria-hidden="true">
              <Icon name="warning" size={14} />
            </span>
            <span>{sendFailureNotice}</span>
          </div>
        )}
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
        {(localDraft.pendingSend ||
          sendOutcome === "unknown" ||
          sendOutcome === "failed") &&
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
                    ? (errorMsg ??
                      checkSentNotice ??
                      "Message was not sent. Your draft is preserved.")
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
                      disabled={
                        !validation.valid ||
                        isCheckingSent ||
                        attachments.sendBlockedByAttachments
                      }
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

        {!localDraft.ready ? (
          <div className="ai-draft-status-bar" role="status">
            Loading local draft…
          </div>
        ) : (
          <fieldset
            className="compose-fieldset"
            disabled={
              sent ||
              isDiscarding ||
              !localDraft.owned ||
              (localDraft.pendingSend && !editingWhileUnknown)
            }
          >
            <div className="form-row">
              <label className="form-label" htmlFor="compose-from">
                From
              </label>
              <div className="form-select-wrap">
                <select
                  disabled={isSending}
                  id="compose-from"
                  className="form-input form-input-mono"
                  value={accountId}
                  onChange={(e) => {
                    const next = e.target.value;
                    const prevAccountId = accountId;
                    const prevDraftId =
                      activeDraftIdRef.current ??
                      draftId ??
                      `ephemeral-${prevAccountId || "default"}`;
                    if (!draftId) {
                      const nextEphemeral = `ephemeral-${next || "default"}`;
                      setAccountId(next);
                      void attachments.migrateAccount(
                        prevAccountId,
                        prevDraftId,
                        next,
                        nextEphemeral,
                      );
                      return;
                    }
                    const prevGmailDraftId = localDraft.syncMeta.gmailDraftId ?? null;
                    const nextDraftId = draftIdForAccount(draftId, next);
                    void localDraft
                      .migrate(nextDraftId, { ...savedDraft, accountId: next })
                      .then((ok) => {
                        if (ok) {
                          if (prevGmailDraftId && prevAccountId && prevAccountId !== next) {
                            onDeleteRemoteGmailDraft?.(prevAccountId, prevGmailDraftId);
                          }
                          const migratedKey = migrateIdempotencyKey(
                            activeDraftIdRef.current,
                            nextDraftId,
                            idempotencyKeyRef.current,
                          );
                          activeDraftIdRef.current = nextDraftId;
                          idempotencyKeyRef.current = migratedKey;
                          setIdempotencyKey(migratedKey);
                          setAccountId(next);
                          void attachments.migrateAccount(
                            prevAccountId,
                            prevDraftId,
                            next,
                            nextDraftId,
                          );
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
                <span className="form-select-chevron" aria-hidden="true">
                  <Icon name="chevronDown" size={14} />
                </span>
              </div>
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
                <label className="form-label" htmlFor="compose-cc">
                  Cc
                </label>
                <RecipientAutocompleteInput
                  id="compose-cc"
                  inputRef={ccRef}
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
                  }}
                />
              </div>
            )}

            {showBccRow && (
              <div className="form-row form-row-recipients">
                <label className="form-label" htmlFor="compose-bcc">
                  Bcc
                </label>
                <RecipientAutocompleteInput
                  id="compose-bcc"
                  inputRef={bccRef}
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
                  }}
                />
              </div>
            )}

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
                  ghost.notifySubjectEdited();
                }}
              />
            </div>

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
              id="compose-body"
              className="compose-body-editor"
              ariaLabel="Message body"
              onEditorReady={handleEditorReady}
              disabled={
                isSending ||
                sent ||
                isDiscarding ||
                !localDraft.owned ||
                (localDraft.pendingSend && !editingWhileUnknown)
              }
              placeholder={`Write your message, press ${formatShortcut({ mod: true, key: "J" })} to ask AI, or type / for commands…`}
              initialHtml={editorHtml || null}
              initialText={bodyText}
              quotedForward={quotedForward}
              privacyBadge={privacyBadge}
              aiOffline={aiStatus === "offline"}
              aiDisabled={aiStatus === "offline" || aiStatus === "disabled"}
              showSummarizeCommand={false}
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
              onAiEditAccepted={handleAiEditAccepted}
              onActiveDiffChange={handleActiveDiffChange}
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
                if (!isDiffActiveRef.current) {
                  setCleanBodyText(plainText);
                  setCleanEditorHtml(html);
                  if (typeof editorRef.current?.getInlineImageIds === "function") {
                    attachments.syncInlineImageIds(
                      editorRef.current.getInlineImageIds(),
                    );
                  }
                }
                ghost.handleCompositionEnd(plainText, selectionStart, selectionEnd);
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
                  ghost.handleBodyChange(plainText, selectionStart, selectionEnd);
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

            {errorMsg && sendOutcome !== "unknown" && sendOutcome !== "failed" && (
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
                    disabled={sendDisabled}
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
                    disabled={sendDisabled}
                    onClick={handleOpenSendLater}
                  >
                    <Icon name="chevronDown" size={14} />
                  </button>
                  <SendLaterMenu
                    open={sendLaterOpen && !sendDisabled}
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
        )}
      </div>
    </div>
  );
}
