import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";
import type {
  DraftReplyMode,
  DraftRequest,
  DraftResponse,
  DraftSuggestionKind,
  DraftTone,
} from "../../contracts/types";
import { buildDraftRequest, createDraftRequestId } from "./helpers";
import { isDraftCancelledError } from "./aiStatus";
import {
  clearGhostRuntimeError,
  recordGhostRuntimeError,
} from "./ghostDiagnostics";
import {
  BoundedGhostCache,
  INITIAL_GHOST_RECIPIENT_DEBOUNCE_MS,
  SlidingWindowRateLimiter,
  buildGhostCacheKey,
  getContinuationDebounceMs,
  isCaretAtEndOfNote,
  matchGhostPrefix,
  sliceTypedPrefix,
} from "./ghostAutocomplete";

export interface ComposeBodySelection {
  start: number;
  end: number;
}

export interface ComposeBodyAdapter {
  focus: (caretPos?: number | "start" | "end") => void;
  scrollIntoView?: (options?: ScrollIntoViewOptions) => void;
  isDestroyed?: () => boolean;
  isFocused: () => boolean;
  getSelection: () => ComposeBodySelection | null;
  setSelectionRange: (start: number, end?: number) => void;
  getPlainText: () => string;
  getHtml: () => string;
  getEditorElement?: () => HTMLElement | null;
  insertPlainText: (text: string) => void;
  replaceWithPlainText: (text: string) => void;
  setContentFromHtml: (html: string) => void;
  setContentFromPlainText: (text: string) => void;
  undo?: () => boolean;
  redo?: () => boolean;
  openLinkEditor?: () => void;
}

export interface UseGhostAutocompleteOptions {
  /** Enables empty-note initial ghost generation (`true` for ReplyDraftCard, `false` for ComposeModal). */
  enableInitialGhost: boolean;
  /** Combined feature enable flag (`autoDraftOnOpen && autoDraftOnReply && draftingEnabled`). */
  enabled: boolean;
  /** When true, suppresses all ghost requests and clears any active ghost. */
  aiOffline?: boolean;
  /** Fail-closed guard until the privacy badge has resolved. */
  privacyBadgeReady: boolean;
  /** Editor must hold the local draft lease (`ready && owned && !pendingSend`). */
  leaseOwned: boolean;
  /** Temporarily suppresses auto-ghost (collapsed, sent, discarding, preview/manual draft open, etc.). */
  suspended: boolean;
  /** Skips auto-ghost for non-conversational buckets or all-noreply recipients. */
  skippedByContext: boolean;
  /** True when user-edited recipients contain invalid addresses. */
  hasInvalidRecipients: boolean;
  /** True after user has manually edited recipients (enables 450ms recipient debounce). */
  recipientsEdited: boolean;

  /** Editable note text (full body for Reply/Compose, text above forwarded separator for Forward). */
  note: string;
  /** Non-editable trailing forwarded message block (`""` outside Forward mode). */
  tail: string;
  replyMode: DraftReplyMode;
  threadId: string | null;
  messageId?: string | null;
  accountId: string;
  subject: string;
  recipientsSig: string;
  to: string[];
  cc: string[];
  tone: DraftTone;
  threadContext: string | null;
  selfAddress: string | null;
  category?: string | null;
  /** Allows ComposeModal to suggest from subject when body is empty and user focuses body after editing subject. */
  allowContinuationOnEmptyNoteWithSubject?: boolean;

  editorRef?: RefObject<ComposeBodyAdapter | null>;
  /** @deprecated Use `editorRef` instead. Retained as fallback for legacy tests. */
  textareaRef?: RefObject<HTMLTextAreaElement | null>;

  onGenerateDraft: (req: DraftRequest) => Promise<DraftResponse>;
  onCancelDraftRequest?: (requestId: string) => Promise<void>;
  onAcceptGhost: (
    nextFullBody: string,
    nextCaretPos: number,
    acceptedText: string,
  ) => void;
  /** Called when a non-cancel ghost generation request fails (e.g. to mark AI offline). */
  onError?: (err: unknown) => void;
  /** Called when a ghost generation request succeeds. */
  onSuccess?: () => void;
}

export interface UseGhostAutocompleteResult {
  ghostText: string | null;
  isAutoDrafting: boolean;
  activeGhostKind: DraftSuggestionKind | null;
  /** True when either ghost text is visible or an auto-ghost request is in flight. */
  isActive: boolean;
  handleBodyChange: (
    nextNote: string,
    selectionStart: number | null,
    selectionEnd: number | null,
  ) => void;
  handleEditorKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
  /** @deprecated Alias of `handleEditorKeyDown`. */
  handleTextareaKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
  handleSelectionChange: () => void;
  handleFocus: () => void;
  handleBlur: () => void;
  handleCompositionStart: () => void;
  handleCompositionEnd: (
    nextNote: string,
    selectionStart: number | null,
    selectionEnd: number | null,
  ) => void;
  isComposing: () => boolean;
  notifySubjectEdited: () => void;
  acceptGhost: () => boolean;
  dismissGhost: () => void;
  cancelGhost: () => void;
  resetInitialTracking: () => void;
}

export function useGhostAutocomplete(
  options: UseGhostAutocompleteOptions,
): UseGhostAutocompleteResult {
  const {
    enableInitialGhost,
    enabled,
    aiOffline = false,
    privacyBadgeReady,
    leaseOwned,
    suspended,
    skippedByContext,
    hasInvalidRecipients,
    recipientsEdited,
    note,
    tail,
    replyMode,
    threadId,
    messageId = null,
    accountId,
    subject,
    recipientsSig,
    to,
    cc,
    tone,
    threadContext,
    selfAddress,
    category = null,
    allowContinuationOnEmptyNoteWithSubject = false,
    editorRef,
    textareaRef,
    onGenerateDraft,
    onCancelDraftRequest,
    onAcceptGhost,
    onError,
    onSuccess,
  } = options;

  const [ghostText, setGhostText] = useState<string | null>(null);
  const [isAutoDrafting, setIsAutoDrafting] = useState(false);
  const [activeGhostKind, setActiveGhostKind] =
    useState<DraftSuggestionKind | null>(null);

  const ghostTextRef = useRef<string | null>(null);
  const isAutoDraftingRef = useRef(false);
  const activeGhostKindRef = useRef<DraftSuggestionKind | null>(null);

  const seqRef = useRef(0);
  const inFlightRequestIdRef = useRef<string | null>(null);
  const initialTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const continuationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const lastInitialSigRef = useRef<string | null>(null);
  const dismissedInitialSigRef = useRef<string | null>(null);
  const lastInitialRecipientsSigRef = useRef<string | null>(null);
  const subjectEditedPendingRef = useRef(false);
  const isFocusedRef = useRef(false);
  const isComposingRef = useRef(false);
  const isMountedRef = useRef(true);

  const cacheRef = useRef<BoundedGhostCache>(new BoundedGhostCache());
  const rateLimiterRef = useRef<SlidingWindowRateLimiter>(
    new SlidingWindowRateLimiter(),
  );

  // Keep latest values in refs for timers and async callbacks.
  const enableInitialGhostRef = useRef(enableInitialGhost);
  enableInitialGhostRef.current = enableInitialGhost;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const aiOfflineRef = useRef(aiOffline);
  aiOfflineRef.current = aiOffline;
  const privacyBadgeReadyRef = useRef(privacyBadgeReady);
  privacyBadgeReadyRef.current = privacyBadgeReady;
  const leaseOwnedRef = useRef(leaseOwned);
  leaseOwnedRef.current = leaseOwned;
  const suspendedRef = useRef(suspended);
  suspendedRef.current = suspended;
  const skippedByContextRef = useRef(skippedByContext);
  skippedByContextRef.current = skippedByContext;
  const hasInvalidRecipientsRef = useRef(hasInvalidRecipients);
  hasInvalidRecipientsRef.current = hasInvalidRecipients;
  const recipientsEditedRef = useRef(recipientsEdited);
  recipientsEditedRef.current = recipientsEdited;
  const noteRef = useRef(note);
  noteRef.current = note;
  const tailRef = useRef(tail);
  tailRef.current = tail;
  const replyModeRef = useRef(replyMode);
  replyModeRef.current = replyMode;
  const threadIdRef = useRef(threadId);
  threadIdRef.current = threadId;
  const messageIdRef = useRef(messageId);
  messageIdRef.current = messageId;
  const accountIdRef = useRef(accountId);
  accountIdRef.current = accountId;
  const subjectRef = useRef(subject);
  subjectRef.current = subject;
  const recipientsSigRef = useRef(recipientsSig);
  recipientsSigRef.current = recipientsSig;
  const toRef = useRef(to);
  toRef.current = to;
  const ccRef = useRef(cc);
  ccRef.current = cc;
  const toneRef = useRef(tone);
  toneRef.current = tone;
  const threadContextRef = useRef(threadContext);
  threadContextRef.current = threadContext;
  const selfAddressRef = useRef(selfAddress);
  selfAddressRef.current = selfAddress;
  const categoryRef = useRef(category);
  categoryRef.current = category;
  const allowEmptyWithSubjectRef = useRef(
    allowContinuationOnEmptyNoteWithSubject,
  );
  allowEmptyWithSubjectRef.current = allowContinuationOnEmptyNoteWithSubject;
  const onGenerateDraftRef = useRef(onGenerateDraft);
  onGenerateDraftRef.current = onGenerateDraft;
  const onCancelDraftRequestRef = useRef(onCancelDraftRequest);
  onCancelDraftRequestRef.current = onCancelDraftRequest;
  const onAcceptGhostRef = useRef(onAcceptGhost);
  onAcceptGhostRef.current = onAcceptGhost;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const onSuccessRef = useRef(onSuccess);
  onSuccessRef.current = onSuccess;

  const isEditorFocused = useCallback((): boolean => {
    if (!isMountedRef.current) return false;
    const adapter = editorRef?.current;
    if (adapter) {
      if (adapter.isDestroyed?.()) return false;
      return adapter.isFocused();
    }
    const textarea = textareaRef?.current ?? null;
    if (!textarea) return false;
    if (typeof document !== "undefined") {
      return document.activeElement === textarea;
    }
    return isFocusedRef.current;
  }, [editorRef, textareaRef]);

  const getEditorSelection = useCallback((): ComposeBodySelection | null => {
    if (!isMountedRef.current) return null;
    const adapter = editorRef?.current;
    if (adapter) {
      if (adapter.isDestroyed?.()) return null;
      return adapter.getSelection();
    }
    const textarea = textareaRef?.current ?? null;
    if (!textarea) return null;
    if (textarea.selectionStart === null || textarea.selectionEnd === null) {
      return null;
    }
    return {
      start: textarea.selectionStart,
      end: textarea.selectionEnd,
    };
  }, [editorRef, textareaRef]);

  const isCaretAtEnd = useCallback(
    (noteLength: number): boolean => {
      const sel = getEditorSelection();
      return isCaretAtEndOfNote({
        isFocused: isEditorFocused(),
        selectionStart: sel?.start ?? null,
        selectionEnd: sel?.end ?? null,
        noteLength,
      });
    },
    [getEditorSelection, isEditorFocused],
  );

  const computeCurrentInitialSig = useCallback(
    () =>
      `${threadIdRef.current ?? ""}::${messageIdRef.current ?? ""}::${accountIdRef.current}::${replyModeRef.current}::${toneRef.current}::${recipientsSigRef.current}`,
    [],
  );

  const clearTimers = useCallback(() => {
    if (initialTimerRef.current !== null) {
      clearTimeout(initialTimerRef.current);
      initialTimerRef.current = null;
    }
    if (continuationTimerRef.current !== null) {
      clearTimeout(continuationTimerRef.current);
      continuationTimerRef.current = null;
    }
  }, []);

  const cancelInFlightBackendRequest = useCallback(() => {
    const reqId = inFlightRequestIdRef.current;
    if (reqId !== null) {
      inFlightRequestIdRef.current = null;
      const cancelFn = onCancelDraftRequestRef.current;
      if (cancelFn) {
        void Promise.resolve(cancelFn(reqId)).catch(() => {});
      }
    }
  }, []);

  const setGhostState = useCallback(
    (nextText: string | null, nextKind: DraftSuggestionKind | null) => {
      ghostTextRef.current = nextText;
      setGhostText(nextText);
      activeGhostKindRef.current = nextKind;
      setActiveGhostKind(nextKind);
    },
    [],
  );

  const setAutoDraftingState = useCallback((next: boolean) => {
    isAutoDraftingRef.current = next;
    setIsAutoDrafting(next);
  }, []);

  const cancelAll = useCallback(
    (clearGhost: boolean = true) => {
      clearTimers();
      seqRef.current += 1;
      cancelInFlightBackendRequest();
      setAutoDraftingState(false);
      if (clearGhost) {
        setGhostState(null, null);
      }
    },
    [
      clearTimers,
      cancelInFlightBackendRequest,
      setAutoDraftingState,
      setGhostState,
    ],
  );

  const runRequest = useCallback(
    (
      kind: "initial_ghost" | "continuation_ghost",
      targetNote: string,
      sigForInitial?: string,
    ) => {
      if (
        !enabledRef.current ||
        aiOfflineRef.current ||
        !privacyBadgeReadyRef.current ||
        !leaseOwnedRef.current ||
        suspendedRef.current ||
        skippedByContextRef.current
      ) {
        return;
      }
      if (recipientsEditedRef.current && hasInvalidRecipientsRef.current) {
        return;
      }
      if (kind === "initial_ghost") {
        if (noteRef.current.trim().length > 0) return;
      } else {
        if (isComposingRef.current) return;
        if (noteRef.current !== targetNote) return;
        if (!isCaretAtEnd(targetNote.length)) return;
        const hasContextToContinue =
          targetNote.trim().length > 0 ||
          (allowEmptyWithSubjectRef.current &&
            subjectRef.current.trim().length > 0);
        if (!hasContextToContinue) return;
      }

      const typedPrefix =
        kind === "continuation_ghost" ? sliceTypedPrefix(targetNote) : "";
      const cacheKey = buildGhostCacheKey({
        kind,
        threadId: threadIdRef.current,
        replyMode: replyModeRef.current,
        recipientsSig: recipientsSigRef.current,
        tone: toneRef.current,
        subject: subjectRef.current,
        typedPrefix,
      });

      const cached = cacheRef.current.get(cacheKey);
      if (cached !== undefined) {
        cancelInFlightBackendRequest();
        seqRef.current += 1;
        setAutoDraftingState(false);
        setGhostState(cached, kind);
        if (kind === "initial_ghost" && sigForInitial) {
          lastInitialSigRef.current = sigForInitial;
          lastInitialRecipientsSigRef.current = recipientsSigRef.current;
        }
        return;
      }

      // Per-editor rate cap applies to non-cached continuation requests only.
      if (kind === "continuation_ghost") {
        const now = Date.now();
        if (!rateLimiterRef.current.canConsume(now)) {
          return;
        }
        rateLimiterRef.current.record(now);
      }

      cancelInFlightBackendRequest();
      const seq = ++seqRef.current;
      const requestId = createDraftRequestId();
      inFlightRequestIdRef.current = requestId;
      setGhostState(null, kind);
      setAutoDraftingState(true);
      if (kind === "initial_ghost" && sigForInitial) {
        lastInitialSigRef.current = sigForInitial;
        lastInitialRecipientsSigRef.current = recipientsSigRef.current;
      }

      const req = buildDraftRequest({
        requestId,
        accountId: accountIdRef.current,
        threadId: threadIdRef.current,
        prompt: "",
        threadContext: threadContextRef.current,
        tone: toneRef.current,
        replyMode: replyModeRef.current,
        to: toRef.current,
        cc: ccRef.current,
        subject: subjectRef.current.trim() || null,
        selfAddress: selfAddressRef.current,
        category: categoryRef.current ?? null,
        suggestionKind: kind,
        typedPrefix: kind === "continuation_ghost" ? typedPrefix : null,
      });

      void onGenerateDraftRef
        .current(req)
        .then((resp) => {
          if (inFlightRequestIdRef.current === requestId) {
            inFlightRequestIdRef.current = null;
          }
          if (
            seqRef.current !== seq ||
            !enabledRef.current ||
            aiOfflineRef.current ||
            !privacyBadgeReadyRef.current ||
            !leaseOwnedRef.current ||
            suspendedRef.current ||
            skippedByContextRef.current
          ) {
            return;
          }
          if (kind === "initial_ghost") {
            if (noteRef.current.trim().length > 0) return;
          } else {
            if (noteRef.current !== targetNote) return;
            if (!isCaretAtEnd(targetNote.length)) return;
          }
          const suggested = resp?.body_text ?? "";
          if (suggested.trim().length > 0) {
            clearGhostRuntimeError();
            onSuccessRef.current?.();
            cacheRef.current.set(cacheKey, suggested);
            setGhostState(suggested, kind);
          } else {
            setGhostState(null, null);
            const emptyErr = new Error(
              "Empty suggestion returned by the drafting endpoint",
            );
            recordGhostRuntimeError(emptyErr);
            onErrorRef.current?.(emptyErr);
          }
        })
        .catch((err) => {
          if (inFlightRequestIdRef.current === requestId) {
            inFlightRequestIdRef.current = null;
          }
          if (
            kind === "initial_ghost" &&
            sigForInitial &&
            lastInitialSigRef.current === sigForInitial
          ) {
            lastInitialSigRef.current = null;
          }
          if (seqRef.current === seq && !isDraftCancelledError(err)) {
            recordGhostRuntimeError(err);
            onErrorRef.current?.(err);
          }
        })
        .finally(() => {
          if (seqRef.current === seq) {
            setAutoDraftingState(false);
          }
        });
    },
    [
      cancelInFlightBackendRequest,
      isCaretAtEnd,
      setAutoDraftingState,
      setGhostState,
    ],
  );

  const scheduleContinuation = useCallback(
    (targetNote: string) => {
      if (continuationTimerRef.current !== null) {
        clearTimeout(continuationTimerRef.current);
        continuationTimerRef.current = null;
      }
      if (
        !enabledRef.current ||
        aiOfflineRef.current ||
        !privacyBadgeReadyRef.current ||
        !leaseOwnedRef.current ||
        suspendedRef.current ||
        skippedByContextRef.current
      ) {
        return;
      }
      if (recipientsEditedRef.current && hasInvalidRecipientsRef.current) {
        return;
      }
      if (isComposingRef.current) {
        return;
      }
      const hasContextToContinue =
        targetNote.trim().length > 0 ||
        (allowEmptyWithSubjectRef.current &&
          subjectRef.current.trim().length > 0);
      if (!hasContextToContinue) {
        return;
      }

      const delayMs = getContinuationDebounceMs(targetNote);
      continuationTimerRef.current = setTimeout(() => {
        continuationTimerRef.current = null;
        runRequest("continuation_ghost", targetNote);
      }, delayMs);
    },
    [runRequest],
  );

  const resetInitialTracking = useCallback(() => {
    lastInitialSigRef.current = null;
    dismissedInitialSigRef.current = null;
    lastInitialRecipientsSigRef.current = null;
    subjectEditedPendingRef.current = false;
    cancelAll(true);
  }, [cancelAll]);

  // Reset tracking when switching threads/accounts/target messages.
  useEffect(() => {
    lastInitialSigRef.current = null;
    dismissedInitialSigRef.current = null;
    lastInitialRecipientsSigRef.current = null;
    subjectEditedPendingRef.current = false;
    cancelAll(true);
  }, [threadId, accountId, messageId, cancelAll]);

  // Clear stale continuation ghost if tone or reply mode changes while typing.
  useEffect(() => {
    if (noteRef.current.length > 0) {
      cancelAll(true);
    }
  }, [tone, replyMode, cancelAll]);

  // Cancel any pending timers and in-flight requests on unmount.
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (initialTimerRef.current !== null) {
        clearTimeout(initialTimerRef.current);
        initialTimerRef.current = null;
      }
      if (continuationTimerRef.current !== null) {
        clearTimeout(continuationTimerRef.current);
        continuationTimerRef.current = null;
      }
      seqRef.current += 1;
      const reqId = inFlightRequestIdRef.current;
      if (reqId !== null) {
        inFlightRequestIdRef.current = null;
        const cancelFn = onCancelDraftRequestRef.current;
        if (cancelFn) {
          void Promise.resolve(cancelFn(reqId)).catch(() => {});
        }
      }
    };
  }, []);

  // Gate & initial empty-note ghost trigger (ReplyDraftCard only).
  const noteIsEmpty = note.trim().length === 0;
  useEffect(() => {
    if (
      !enabled ||
      aiOffline ||
      !privacyBadgeReady ||
      !leaseOwned ||
      suspended ||
      skippedByContext
    ) {
      // Allow retry once re-enabled / back online / lease restored / unsuspended (prevents stale sig lockout).
      if (!enabled || aiOffline || !privacyBadgeReady || !leaseOwned || suspended) {
        lastInitialSigRef.current = null;
      }
      cancelAll(true);
      return;
    }

    if (recipientsEdited && hasInvalidRecipients) {
      cancelAll(true);
      return;
    }

    if (!enableInitialGhost || !noteIsEmpty) {
      return;
    }

    const sig = `${threadId ?? ""}::${messageId ?? ""}::${accountId}::${replyMode}::${tone}::${recipientsSig}`;
    if (
      dismissedInitialSigRef.current === sig ||
      lastInitialSigRef.current === sig
    ) {
      return;
    }

    const recipientsChanged =
      recipientsEdited &&
      lastInitialRecipientsSigRef.current !== null &&
      lastInitialRecipientsSigRef.current !== recipientsSig;

    if (recipientsChanged) {
      cancelAll(true);
      initialTimerRef.current = setTimeout(() => {
        initialTimerRef.current = null;
        runRequest("initial_ghost", "", sig);
      }, INITIAL_GHOST_RECIPIENT_DEBOUNCE_MS);
      return () => {
        if (initialTimerRef.current !== null) {
          clearTimeout(initialTimerRef.current);
          initialTimerRef.current = null;
        }
      };
    }

    runRequest("initial_ghost", "", sig);
  }, [
    enableInitialGhost,
    enabled,
    aiOffline,
    privacyBadgeReady,
    leaseOwned,
    suspended,
    skippedByContext,
    recipientsEdited,
    hasInvalidRecipients,
    noteIsEmpty,
    threadId,
    messageId,
    accountId,
    replyMode,
    tone,
    recipientsSig,
    cancelAll,
    runRequest,
  ]);

  const acceptGhost = useCallback((): boolean => {
    const accepted = ghostTextRef.current;
    if (!accepted) return false;
    const nextNote = noteRef.current + accepted;
    const nextFullBody = `${nextNote}${tailRef.current}`;
    const nextCaretPos = nextNote.length;
    cancelAll(true);
    noteRef.current = nextNote;
    onAcceptGhostRef.current(nextFullBody, nextCaretPos, accepted);
    return true;
  }, [cancelAll]);

  const dismissGhost = useCallback(() => {
    if (enableInitialGhostRef.current && noteRef.current.trim().length === 0) {
      dismissedInitialSigRef.current = computeCurrentInitialSig();
    }
    subjectEditedPendingRef.current = false;
    cancelAll(true);
  }, [cancelAll, computeCurrentInitialSig]);

  const handleBodyChange = useCallback(
    (
      nextNote: string,
      selectionStart: number | null,
      selectionEnd: number | null,
    ) => {
      const prevNote = noteRef.current;
      noteRef.current = nextNote;
      dismissedInitialSigRef.current = null;
      subjectEditedPendingRef.current = false;

      if (isComposingRef.current) {
        cancelAll(true);
        return;
      }

      const focused = isEditorFocused();
      const atEnd = isCaretAtEndOfNote({
        isFocused: focused,
        selectionStart,
        selectionEnd,
        noteLength: nextNote.length,
      });

      if (nextNote === prevNote) {
        if (!atEnd) {
          cancelAll(true);
        }
        return;
      }

      if (!atEnd || nextNote.trim().length === 0) {
        cancelAll(true);
        return;
      }

      const { matched, remainingGhost } = matchGhostPrefix(
        prevNote,
        nextNote,
        ghostTextRef.current,
      );
      if (matched) {
        clearTimers();
        cancelInFlightBackendRequest();
        setAutoDraftingState(false);
        if (remainingGhost !== null) {
          setGhostState(
            remainingGhost,
            activeGhostKindRef.current ?? "continuation_ghost",
          );
          return;
        }
        setGhostState(null, null);
        scheduleContinuation(nextNote);
        return;
      }

      cancelAll(true);
      scheduleContinuation(nextNote);
    },
    [
      cancelAll,
      cancelInFlightBackendRequest,
      clearTimers,
      isEditorFocused,
      scheduleContinuation,
      setAutoDraftingState,
      setGhostState,
    ],
  );

  const handleCompositionStart = useCallback(() => {
    isComposingRef.current = true;
    cancelAll(true);
  }, [cancelAll]);

  const handleCompositionEnd = useCallback(
    (
      nextNote: string,
      selectionStart: number | null,
      selectionEnd: number | null,
    ) => {
      isComposingRef.current = false;
      noteRef.current = nextNote;
      dismissedInitialSigRef.current = null;
      subjectEditedPendingRef.current = false;
      const atEnd = isCaretAtEndOfNote({
        isFocused: isEditorFocused(),
        selectionStart,
        selectionEnd,
        noteLength: nextNote.length,
      });
      if (!atEnd || nextNote.trim().length === 0) {
        cancelAll(true);
        return;
      }
      scheduleContinuation(nextNote);
    },
    [cancelAll, isEditorFocused, scheduleContinuation],
  );

  const isComposing = useCallback(() => isComposingRef.current, []);

  const handleSelectionChange = useCallback(() => {
    if (!editorRef?.current && !textareaRef?.current) return;
    if (!isCaretAtEnd(noteRef.current.length)) {
      if (
        ghostTextRef.current !== null ||
        isAutoDraftingRef.current ||
        continuationTimerRef.current !== null ||
        inFlightRequestIdRef.current !== null
      ) {
        cancelAll(true);
      }
    }
  }, [cancelAll, editorRef, isCaretAtEnd, textareaRef]);

  const handleFocus = useCallback(() => {
    isFocusedRef.current = true;
    if (
      !isComposingRef.current &&
      allowEmptyWithSubjectRef.current &&
      subjectEditedPendingRef.current &&
      isCaretAtEnd(noteRef.current.length) &&
      (noteRef.current.trim().length > 0 ||
        subjectRef.current.trim().length > 0)
    ) {
      subjectEditedPendingRef.current = false;
      scheduleContinuation(noteRef.current);
    }
  }, [isCaretAtEnd, scheduleContinuation]);

  const handleBlur = useCallback(() => {
    isFocusedRef.current = false;
    isComposingRef.current = false;
    if (continuationTimerRef.current !== null) {
      clearTimeout(continuationTimerRef.current);
      continuationTimerRef.current = null;
    }
    if (
      inFlightRequestIdRef.current !== null &&
      activeGhostKindRef.current === "continuation_ghost"
    ) {
      seqRef.current += 1;
      cancelInFlightBackendRequest();
      setAutoDraftingState(false);
    }
    if (
      noteRef.current.trim().length > 0 ||
      !enableInitialGhostRef.current ||
      activeGhostKindRef.current === "continuation_ghost"
    ) {
      setGhostState(null, null);
    }
  }, [cancelInFlightBackendRequest, setAutoDraftingState, setGhostState]);

  const notifySubjectEdited = useCallback(() => {
    if (!allowEmptyWithSubjectRef.current) return;
    subjectEditedPendingRef.current = true;
    if (ghostTextRef.current !== null || isAutoDraftingRef.current) {
      cancelAll(true);
    }
    if (
      !isComposingRef.current &&
      (editorRef?.current || textareaRef?.current) &&
      isCaretAtEnd(noteRef.current.length) &&
      (noteRef.current.trim().length > 0 ||
        subjectRef.current.trim().length > 0)
    ) {
      subjectEditedPendingRef.current = false;
      scheduleContinuation(noteRef.current);
    }
  }, [cancelAll, editorRef, isCaretAtEnd, scheduleContinuation, textareaRef]);

  const handleEditorKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      const isKeyComposing =
        event.nativeEvent.isComposing ||
        event.keyCode === 229 ||
        event.key === "Process" ||
        event.key === "Dead";
      if (isKeyComposing) {
        return;
      }
      if (isComposingRef.current) {
        // Self-heal stuck composition state (e.g. WebView2 TSF firing compositionstart
        // without compositionend) once a normal non-composing editing key arrives.
        const isNormalEditingKey =
          !event.ctrlKey &&
          !event.metaKey &&
          !event.altKey &&
          (event.key.length === 1 ||
            event.key === "Backspace" ||
            event.key === "Delete");
        if (isNormalEditingKey) {
          isComposingRef.current = false;
        } else {
          return;
        }
      }
      if (
        event.key === "Tab" &&
        !event.shiftKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey
      ) {
        if (ghostTextRef.current && isEditorFocused()) {
          event.preventDefault();
          event.stopPropagation();
          acceptGhost();
        }
        return;
      }
      if (
        event.key === "Escape" &&
        (ghostTextRef.current !== null || isAutoDraftingRef.current)
      ) {
        event.preventDefault();
        event.stopPropagation();
        dismissGhost();
        return;
      }
    },
    [acceptGhost, dismissGhost, isEditorFocused],
  );

  const cancelGhost = useCallback(() => {
    cancelAll(true);
  }, [cancelAll]);

  return {
    ghostText,
    isAutoDrafting,
    activeGhostKind,
    isActive: ghostText !== null || isAutoDrafting,
    handleBodyChange,
    handleEditorKeyDown,
    handleTextareaKeyDown: handleEditorKeyDown,
    handleSelectionChange,
    handleFocus,
    handleBlur,
    handleCompositionStart,
    handleCompositionEnd,
    isComposing,
    notifySubjectEdited,
    acceptGhost,
    dismissGhost,
    cancelGhost,
    resetInitialTracking,
  };
}
