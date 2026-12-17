import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  hearthApi,
  type AppConfig,
  type BackgroundSendHelperStatus,
  type OutboxItem,
  type QueueSendResult,
  type QueuedSendRequest,
  type QuitWithQueuedChoice,
  type SendQueueChangedEvent,
  type Thread,
  type UndoQueuedSendResult,
} from "../contracts";
import {
  browserFallbackBackgroundHelperApi,
  browserFallbackDraftAttachmentApi,
  browserFallbackSendMessage,
  demoCancelScheduledSend,
  demoListScheduledSends,
  demoQueueScheduledSend,
  demoRescheduleQueuedSend,
  demoRestoreCanceledScheduledSend,
  demoSendScheduledNow,
} from "../demoFallback";
import { draftSyncManager } from "../ui/compose/draftSyncManager";
import {
  deleteLocalDraft,
  localDraftId,
  restoreQueuedSendToLocalDraft,
  type RestoredQueuedDraft,
} from "../ui/compose/localDraftStore";
import type { ReplyDraftState } from "../ui/compose/ReplyDraftCard";
import { formatScheduledTimeLabel } from "../ui/compose/sendLaterTime";
import { ALL_ACCOUNT_ID, type QuitWithQueuedMode } from "../ui/inbox";
import type { AccountFolder } from "../ui/inbox/inboxState";
import {
  isEditableEventTarget,
  isModalOrPopoverTarget,
} from "../ui/inbox/useInboxShortcuts";
import { resolveSendingDelaySeconds } from "../ui/settings";
import {
  resolveBackgroundSendHelperEnabled,
  resolveScheduledSendNoticeSeen,
} from "../ui/settings/configUtils";
import {
  formatEmailAddressList,
  isAlreadySendingError,
  type ComposePrefillState,
  type DraftUndoToastState,
  type ReplyTarget,
  type ScheduleToastState,
  type SendDelayToastState,
  type SendUndoneToastState,
} from "./appHelpers";

export interface UseScheduledAndOutboxOptions {
  tauri: boolean;
  showDemoData: boolean;
  showDemoDataRef: React.MutableRefObject<boolean>;
  config: AppConfig;
  configRef: React.MutableRefObject<AppConfig>;
  setConfig: React.Dispatch<React.SetStateAction<AppConfig>>;
  handleSaveConfig: (next: AppConfig) => Promise<AppConfig>;
  combinedShownThreads: Thread[];
  activeFolderRef: React.MutableRefObject<{ folder: AccountFolder; accountId: string }>;
  collapsedReplies: React.MutableRefObject<Map<string, ReplyDraftState>>;
  notificationOpenSeq: React.MutableRefObject<number>;
  setOpenThreadRequest: React.Dispatch<
    React.SetStateAction<{ threadId: string; accountId?: string | null; seq: number } | null>
  >;
  setReplyTarget: React.Dispatch<React.SetStateAction<ReplyTarget | null>>;
  setComposePrefill: React.Dispatch<React.SetStateAction<ComposePrefillState | null>>;
  setComposeDraftId: React.Dispatch<React.SetStateAction<string>>;
  setComposeMountSeq: React.Dispatch<React.SetStateAction<number>>;
  setComposeAccountId: React.Dispatch<React.SetStateAction<string | null>>;
  setComposeOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setDraftStoreRevision: React.Dispatch<React.SetStateAction<number>>;
  refreshLocalDrafts: () => Promise<void>;
  loadSentThreads: (accountId?: string | null) => Promise<Thread[]>;
  setSentNotice: React.Dispatch<React.SetStateAction<{ message: string } | null>>;
  setRenderedSentNotice: React.Dispatch<React.SetStateAction<{ message: string } | null>>;
  showSentNotice: () => void;
  draftUndoToast: DraftUndoToastState | null;
  handleUndoDraftToast: () => Promise<void>;
  installAndRestartRef: React.MutableRefObject<
    ((options?: { allowQueued?: boolean }) => Promise<void>) | null
  >;
}

export function useScheduledAndOutbox({
  tauri,
  showDemoData,
  showDemoDataRef,
  config,
  configRef,
  setConfig,
  handleSaveConfig,
  combinedShownThreads,
  activeFolderRef,
  collapsedReplies,
  notificationOpenSeq,
  setOpenThreadRequest,
  setReplyTarget,
  setComposePrefill,
  setComposeDraftId,
  setComposeMountSeq,
  setComposeAccountId,
  setComposeOpen,
  setDraftStoreRevision,
  refreshLocalDrafts,
  loadSentThreads,
  setSentNotice,
  setRenderedSentNotice,
  showSentNotice,
  draftUndoToast,
  handleUndoDraftToast,
  installAndRestartRef,
}: UseScheduledAndOutboxOptions) {
  const [outboxItems, setOutboxItems] = useState<OutboxItem[]>([]);
  const [busyOutboxIds, setBusyOutboxIds] = useState<Set<string>>(() => new Set());
  const [scheduledSends, setScheduledSends] = useState<OutboxItem[]>([]);
  const [busyScheduledIds, setBusyScheduledIds] = useState<Set<string>>(() => new Set());
  const [backgroundHelperStatus, setBackgroundHelperStatus] =
    useState<BackgroundSendHelperStatus | null>(null);
  const [quitPrompt, setQuitPrompt] = useState<{
    queuedCount: number;
    mode: QuitWithQueuedMode;
  } | null>(null);
  const [quitInFlightPrompt, setQuitInFlightPrompt] = useState<{
    inFlightCount: number;
    message: string;
  } | null>(null);
  const [quitSubmitting, setQuitSubmitting] = useState(false);
  const [quitError, setQuitError] = useState<string | null>(null);

  const [sendDelayToast, setSendDelayToast] = useState<SendDelayToastState | null>(null);
  const [renderedSendDelayToast, setRenderedSendDelayToast] =
    useState<SendDelayToastState | null>(null);
  const [sendUndoneToast, setSendUndoneToast] = useState<SendUndoneToastState | null>(null);
  const [renderedSendUndoneToast, setRenderedSendUndoneToast] =
    useState<SendUndoneToastState | null>(null);
  const sendUndoneSeqRef = useRef(0);
  const [sendDelayNowMs, setSendDelayNowMs] = useState<number>(() => Date.now());
  const [scheduleToast, setScheduleToast] = useState<ScheduleToastState | null>(null);
  const scheduleToastSeqRef = useRef(0);
  const lastScheduledToastQueueIdRef = useRef<string | null>(null);
  const showScheduledToastRef = useRef<(queueId: string, sendAt: string) => void>(() => {});
  const handledProviderRejectIdsRef = useRef(new Set<string>());
  const demoQueuedSendsRef = useRef(
    new Map<string, { req: QueuedSendRequest; timer: number }>(),
  );
  const demoQueueSeqRef = useRef(0);

  const refreshOutbox = useCallback(async () => {
    if (!tauri) return [];
    const rows = await Promise.resolve(hearthApi.listOutbox?.()).catch(() => null);
    if (Array.isArray(rows)) {
      setOutboxItems(rows);
      return rows;
    }
    return [];
  }, [tauri]);

  const refreshScheduledSends = useCallback(async () => {
    if (showDemoDataRef.current) {
      const rows = await demoListScheduledSends().catch(() => null);
      if (Array.isArray(rows)) {
        setScheduledSends(rows);
        return rows;
      }
      return [];
    }
    if (!tauri) return [];
    const rows = await Promise.resolve(hearthApi.listScheduledSends?.()).catch(() => null);
    if (Array.isArray(rows)) {
      setScheduledSends(rows);
      return rows;
    }
    return [];
  }, [tauri, showDemoDataRef]);

  const refreshBackgroundHelperStatus = useCallback(async () => {
    if (showDemoDataRef.current) {
      const status = await browserFallbackBackgroundHelperApi.getStatus().catch(() => null);
      if (status) setBackgroundHelperStatus(status);
      return status;
    }
    if (!tauri || typeof hearthApi.getBackgroundSendHelperStatus !== "function") {
      return null;
    }
    const status = await Promise.resolve(hearthApi.getBackgroundSendHelperStatus()).catch(
      () => null,
    );
    if (status) setBackgroundHelperStatus(status);
    return status;
  }, [tauri, showDemoDataRef]);

  const showSendDelayToast = useCallback(
    (queueId: string | null | undefined, delaySeconds: number, sendAt?: string | null) => {
      if (!queueId || delaySeconds <= 0) return;
      const now = Date.now();
      const parsedSendAt = sendAt ? Date.parse(sendAt) : Number.NaN;
      const fallbackMs = Math.max(1000, delaySeconds * 1000);
      const sendAtMs = Number.isFinite(parsedSendAt)
        ? parsedSendAt
        : now + fallbackMs;
      setSentNotice(null);
      setSendUndoneToast(null);
      setRenderedSendUndoneToast(null);
      setSendDelayNowMs(now);
      setSendDelayToast({ queueId, delaySeconds, sendAtMs, startedAtMs: now });
    },
    [setSentNotice],
  );

  const showSendUndoneNotice = useCallback(() => {
    setSentNotice(null);
    setRenderedSentNotice(null);
    setSendDelayToast(null);
    setRenderedSendDelayToast(null);
    setSendUndoneToast({
      id: ++sendUndoneSeqRef.current,
      message: "Send undone · back in Drafts",
    });
  }, [setSentNotice, setRenderedSentNotice]);

  if (sendDelayToast && sendDelayToast !== renderedSendDelayToast) {
    setRenderedSendDelayToast(sendDelayToast);
  }
  if (sendUndoneToast && sendUndoneToast !== renderedSendUndoneToast) {
    setRenderedSendUndoneToast(sendUndoneToast);
  }

  useEffect(() => {
    if (!sendDelayToast) return;
    setSendDelayNowMs(Date.now());
    const tick = window.setInterval(() => {
      setSendDelayNowMs(Date.now());
    }, 250);
    const remainingMs = Math.max(0, sendDelayToast.sendAtMs - Date.now());
    const timer = window.setTimeout(() => {
      setSendDelayToast((curr) =>
        curr?.queueId === sendDelayToast.queueId ? null : curr,
      );
    }, remainingMs);
    return () => {
      window.clearInterval(tick);
      window.clearTimeout(timer);
    };
  }, [sendDelayToast]);

  useEffect(() => {
    if (sendDelayToast || !renderedSendDelayToast) return;
    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reducedMotion) {
      setRenderedSendDelayToast(null);
      return;
    }
    const timer = window.setTimeout(() => setRenderedSendDelayToast(null), 130);
    return () => window.clearTimeout(timer);
  }, [sendDelayToast, renderedSendDelayToast]);

  useEffect(() => {
    if (!sendUndoneToast) return;
    const timer = window.setTimeout(() => {
      setSendUndoneToast((curr) =>
        curr?.id === sendUndoneToast.id ? null : curr,
      );
    }, 3000);
    return () => window.clearTimeout(timer);
  }, [sendUndoneToast]);

  useEffect(() => {
    if (sendUndoneToast || !renderedSendUndoneToast) return;
    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reducedMotion) {
      setRenderedSendUndoneToast(null);
      return;
    }
    const timer = window.setTimeout(() => setRenderedSendUndoneToast(null), 130);
    return () => window.clearTimeout(timer);
  }, [sendUndoneToast, renderedSendUndoneToast]);

  useEffect(() => {
    return () => {
      for (const entry of demoQueuedSendsRef.current.values()) {
        window.clearTimeout(entry.timer);
      }
      demoQueuedSendsRef.current.clear();
    };
  }, []);

  useEffect(() => {
    if (!scheduleToast) return;
    const timeoutMs = scheduleToast.kind === "scheduled" ? 10_000 : 8_000;
    const timer = window.setTimeout(() => {
      setScheduleToast((curr) => (curr?.id === scheduleToast.id ? null : curr));
    }, timeoutMs);
    return () => window.clearTimeout(timer);
  }, [scheduleToast]);

  const helperActive = useMemo(() => {
    if (!resolveBackgroundSendHelperEnabled(config)) return false;
    if (
      backgroundHelperStatus &&
      (backgroundHelperStatus.os_disabled ||
        backgroundHelperStatus.state === "disabled_in_os" ||
        backgroundHelperStatus.state === "disabled_by_user")
    ) {
      return false;
    }
    return true;
  }, [config, backgroundHelperStatus]);

  useEffect(() => {
    void refreshBackgroundHelperStatus();
    if (showDemoData) {
      void refreshScheduledSends();
    }
  }, [showDemoData, refreshBackgroundHelperStatus, refreshScheduledSends]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onFocus = () => {
      void refreshBackgroundHelperStatus();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refreshBackgroundHelperStatus]);

  const reopenRestoredQueuedDraft = useCallback(
    (
      undone: { kind: string; account_id: string },
      restored: RestoredQueuedDraft,
    ) => {
      const targetThread =
        (undone.kind === "reply" || undone.kind === "forward") && restored.threadId
          ? combinedShownThreads.find((t) => t.id === restored.threadId) ?? null
          : null;
      if (targetThread) {
        const replyDraftKey = JSON.stringify([
          showDemoData,
          targetThread.account_id,
          targetThread.id,
        ]);
        collapsedReplies.current.delete(replyDraftKey);
        setOpenThreadRequest({
          threadId: targetThread.id,
          accountId: targetThread.account_id,
          seq: ++notificationOpenSeq.current,
        });
        setReplyTarget({
          thread: targetThread,
          mode: restored.mode,
          restoredDraft: restored.replyDraft,
        });
      } else {
        setComposePrefill({
          to: restored.composeDraft.toRaw,
          cc: restored.composeDraft.ccRaw,
          bcc: restored.composeDraft.bccRaw,
          subject: restored.composeDraft.subject,
          body: restored.composeDraft.bodyText,
          bodyHtml: restored.composeDraft.bodyHtml,
          quotedForward:
            restored.composeDraft.quotedForwardHeader &&
            restored.composeDraft.quotedForwardHtml
              ? {
                  headerText: restored.composeDraft.quotedForwardHeader,
                  bodyHtml: restored.composeDraft.quotedForwardHtml,
                }
              : null,
          notice: restored.composeDraft.sendFailureNotice,
          attachments: restored.composeDraft.attachments,
        });
        setComposeDraftId(restored.draftId);
        setComposeMountSeq((seq) => seq + 1);
        setComposeAccountId(undone.account_id);
        setComposeOpen(true);
      }
    },
    [
      combinedShownThreads,
      showDemoData,
      collapsedReplies,
      notificationOpenSeq,
      setOpenThreadRequest,
      setReplyTarget,
      setComposePrefill,
      setComposeDraftId,
      setComposeMountSeq,
      setComposeAccountId,
      setComposeOpen,
    ],
  );

  const setOutboxItemBusy = useCallback((id: string, busy: boolean) => {
    setBusyOutboxIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const setScheduledItemBusy = useCallback((id: string, busy: boolean) => {
    setBusyScheduledIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const handleDemoQueueSend = useCallback(
    async (req: QueuedSendRequest): Promise<QueueSendResult> => {
      if (req.scheduled || req.send_at) {
        const result = await demoQueueScheduledSend(req);
        void refreshScheduledSends();
        return result;
      }
      const delaySeconds = resolveSendingDelaySeconds(configRef.current);
      const idempotencyKey =
        req.idempotency_key?.trim() ||
        `demo-idem-${Date.now()}-${++demoQueueSeqRef.current}`;
      if (delaySeconds <= 0) {
        const sendResult = await browserFallbackSendMessage({
          account_id: req.account_id,
          to: req.to,
          cc: req.cc,
          bcc: req.bcc,
          subject: req.subject,
          body_text: req.body_text,
          body_html: req.body_html ?? null,
          in_reply_to_message_id: req.in_reply_to_message_id ?? null,
          thread_id: req.thread_id ?? null,
          user_confirmed_send: true,
        });
        return {
          id: null,
          idempotency_key: idempotencyKey,
          status: "sent",
          delay_seconds: 0,
          send_at: null,
          send_result: sendResult,
        };
      }
      const queueId = `demo-queue-${Date.now()}-${++demoQueueSeqRef.current}`;
      const nowIso = new Date().toISOString();
      const sendAtIso = new Date(Date.now() + delaySeconds * 1000).toISOString();
      const storedReq: QueuedSendRequest = {
        ...req,
        idempotency_key: idempotencyKey,
      };
      const resolvedKind = storedReq.kind ?? (storedReq.thread_id ? "reply" : "new");
      const outboxRow: OutboxItem = {
        id: queueId,
        idempotency_key: idempotencyKey,
        account_id: storedReq.account_id,
        draft_id: storedReq.draft_id ?? null,
        kind: resolvedKind,
        to: storedReq.to,
        cc: storedReq.cc,
        bcc: storedReq.bcc,
        subject: storedReq.subject,
        thread_id: storedReq.thread_id ?? null,
        status: "queued",
        status_detail: null,
        send_at: sendAtIso,
        attempts: 0,
        last_error: null,
        created_at: nowIso,
        updated_at: nowIso,
      };
      const timer = window.setTimeout(() => {
        const entry = demoQueuedSendsRef.current.get(queueId);
        if (!entry) return;
        demoQueuedSendsRef.current.delete(queueId);
        setOutboxItems((prev) => prev.filter((row) => row.id !== queueId));
        setSendDelayToast((curr) => (curr?.queueId === queueId ? null : curr));
        void browserFallbackSendMessage({
          account_id: entry.req.account_id,
          to: entry.req.to,
          cc: entry.req.cc,
          bcc: entry.req.bcc,
          subject: entry.req.subject,
          body_text: entry.req.body_text,
          body_html: entry.req.body_html ?? null,
          in_reply_to_message_id: entry.req.in_reply_to_message_id ?? null,
          thread_id: entry.req.thread_id ?? null,
          user_confirmed_send: true,
        });
        setSentNotice({ message: "Demo only · No email sent" });
      }, delaySeconds * 1000);
      demoQueuedSendsRef.current.set(queueId, { req: storedReq, timer });
      setOutboxItems((prev) => [...prev.filter((row) => row.id !== queueId), outboxRow]);
      return {
        id: queueId,
        idempotency_key: idempotencyKey,
        status: "queued",
        delay_seconds: delaySeconds,
        send_at: sendAtIso,
        send_result: null,
        scheduled: false,
      };
    },
    [refreshScheduledSends, configRef, setSentNotice],
  );

  const handleUndoQueuedById = useCallback(
    async (
      queueId: string,
      previousIdempotencyKey?: string | null,
      options?: { reopenComposer?: boolean },
    ) => {
      if (showDemoData) {
        const stored = demoQueuedSendsRef.current.get(queueId);
        if (stored) {
          window.clearTimeout(stored.timer);
          demoQueuedSendsRef.current.delete(queueId);
        }
        setOutboxItems((prev) => prev.filter((row) => row.id !== queueId));
        setSendDelayToast((curr) => (curr?.queueId === queueId ? null : curr));
        if (stored) {
          const demoAttachments = stored.req.draft_id
            ? await browserFallbackDraftAttachmentApi
                .listDraftAttachments(stored.req.account_id, stored.req.draft_id)
                .catch(() => [])
            : [];
          const undone: UndoQueuedSendResult = {
            id: queueId,
            account_id: stored.req.account_id,
            draft_id: stored.req.draft_id ?? null,
            kind: stored.req.kind ?? (stored.req.thread_id ? "reply" : "new"),
            request: {
              account_id: stored.req.account_id,
              to: stored.req.to,
              cc: stored.req.cc,
              bcc: stored.req.bcc,
              subject: stored.req.subject,
              body_text: stored.req.body_text,
              body_html: stored.req.body_html ?? null,
              in_reply_to_message_id: stored.req.in_reply_to_message_id ?? null,
              thread_id: stored.req.thread_id ?? null,
              attachment_ids: stored.req.attachment_ids,
              user_confirmed_send: true,
            },
            attachments: demoAttachments,
          };
          const restored = await restoreQueuedSendToLocalDraft(undone, {
            demo: true,
            previousIdempotencyKey: previousIdempotencyKey ?? stored.req.idempotency_key,
          });
          setDraftStoreRevision((rev) => rev + 1);
          void refreshLocalDrafts();
          if (options?.reopenComposer) {
            reopenRestoredQueuedDraft(undone, restored);
            showSendUndoneNotice();
          } else {
            setSentNotice({ message: "Moved back to drafts" });
          }
          return;
        }
        setSentNotice({ message: "Moved back to drafts" });
        return;
      }
      setOutboxItemBusy(queueId, true);
      setSendDelayToast((curr) =>
        curr?.queueId === queueId ? { ...curr, undoing: true } : curr,
      );
      try {
        const undone = await hearthApi.undoQueuedSend(queueId);
        const restored = await restoreQueuedSendToLocalDraft(undone, {
          demo: showDemoData,
          previousIdempotencyKey,
        });
        setDraftStoreRevision((rev) => rev + 1);
        setOutboxItems((prev) => prev.filter((row) => row.id !== queueId));
        setSendDelayToast((curr) => (curr?.queueId === queueId ? null : curr));
        if (options?.reopenComposer) {
          reopenRestoredQueuedDraft(undone, restored);
          showSendUndoneNotice();
        } else {
          setSentNotice({ message: "Moved back to drafts" });
        }
      } catch (err) {
        setSendDelayToast((curr) => (curr?.queueId === queueId ? null : curr));
        setSentNotice({
          message: isAlreadySendingError(err)
            ? "Already sending"
            : err instanceof Error
              ? err.message
              : String(err),
        });
      } finally {
        setOutboxItemBusy(queueId, false);
        void refreshOutbox();
      }
    },
    [
      showDemoData,
      setOutboxItemBusy,
      refreshOutbox,
      refreshLocalDrafts,
      reopenRestoredQueuedDraft,
      showSendUndoneNotice,
      setDraftStoreRevision,
      setSentNotice,
    ],
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!sendDelayToast && !draftUndoToast) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== "z") return;
      const isPlainZ = !event.metaKey && !event.ctrlKey;
      const isModZ = (event.metaKey || event.ctrlKey) && !(event.metaKey && event.ctrlKey);
      if (!isPlainZ && !isModZ) return;
      if (
        isEditableEventTarget(event.target) ||
        isEditableEventTarget(document.activeElement) ||
        isModalOrPopoverTarget(event.target) ||
        isModalOrPopoverTarget(document.activeElement)
      ) {
        return;
      }
      if (sendDelayToast && !sendDelayToast.undoing) {
        event.preventDefault();
        event.stopPropagation();
        void handleUndoQueuedById(sendDelayToast.queueId, undefined, {
          reopenComposer: true,
        });
        return;
      }
      if (draftUndoToast && isPlainZ) {
        event.preventDefault();
        event.stopPropagation();
        void handleUndoDraftToast();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [sendDelayToast, draftUndoToast, handleUndoQueuedById, handleUndoDraftToast]);

  const handleUndoOutboxItem = useCallback(
    async (item: OutboxItem) => {
      await handleUndoQueuedById(item.id, item.idempotency_key);
    },
    [handleUndoQueuedById],
  );

  const handleEditOutboxItem = useCallback(
    async (item: OutboxItem) => {
      if (showDemoData) {
        const stored = demoQueuedSendsRef.current.get(item.id);
        if (stored) {
          window.clearTimeout(stored.timer);
          demoQueuedSendsRef.current.delete(item.id);
        }
        setOutboxItems((prev) => prev.filter((row) => row.id !== item.id));
        setSendDelayToast((curr) => (curr?.queueId === item.id ? null : curr));
        if (stored) {
          const undone: UndoQueuedSendResult = {
            id: item.id,
            account_id: stored.req.account_id,
            draft_id: stored.req.draft_id ?? null,
            kind: stored.req.kind ?? (stored.req.thread_id ? "reply" : "new"),
            request: {
              account_id: stored.req.account_id,
              to: stored.req.to,
              cc: stored.req.cc,
              bcc: stored.req.bcc,
              subject: stored.req.subject,
              body_text: stored.req.body_text,
              body_html: stored.req.body_html ?? null,
              in_reply_to_message_id: stored.req.in_reply_to_message_id ?? null,
              thread_id: stored.req.thread_id ?? null,
              user_confirmed_send: true,
            },
          };
          const restored = await restoreQueuedSendToLocalDraft(undone, {
            demo: true,
            previousIdempotencyKey: item.idempotency_key,
          });
          setDraftStoreRevision((rev) => rev + 1);
          void refreshLocalDrafts();
          reopenRestoredQueuedDraft(undone, restored);
          return;
        }
        setComposePrefill({
          to: formatEmailAddressList(item.to),
          cc: formatEmailAddressList(item.cc),
          bcc: formatEmailAddressList(item.bcc),
          subject: item.subject,
          body: "",
        });
        setComposeDraftId(localDraftId(true, item.account_id));
        setComposeMountSeq((seq) => seq + 1);
        setComposeAccountId(item.account_id);
        setComposeOpen(true);
        return;
      }
      setOutboxItemBusy(item.id, true);
      try {
        const undone = await hearthApi.editQueuedSend(item.id);
        const restored = await restoreQueuedSendToLocalDraft(undone, {
          demo: showDemoData,
          previousIdempotencyKey: item.idempotency_key,
        });
        setOutboxItems((prev) => prev.filter((row) => row.id !== item.id));
        setSendDelayToast((curr) => (curr?.queueId === item.id ? null : curr));
        reopenRestoredQueuedDraft(undone, restored);
      } catch (err) {
        setSendDelayToast((curr) => (curr?.queueId === item.id ? null : curr));
        setSentNotice({
          message: isAlreadySendingError(err)
            ? "Already sending"
            : err instanceof Error
              ? err.message
              : String(err),
        });
      } finally {
        setOutboxItemBusy(item.id, false);
        void refreshOutbox();
      }
    },
    [
      showDemoData,
      setOutboxItemBusy,
      refreshOutbox,
      refreshLocalDrafts,
      reopenRestoredQueuedDraft,
      setDraftStoreRevision,
      setComposePrefill,
      setComposeDraftId,
      setComposeMountSeq,
      setComposeAccountId,
      setComposeOpen,
      setSentNotice,
    ],
  );

  const showScheduledToast = useCallback(
    (queueId: string, sendAt: string) => {
      if (lastScheduledToastQueueIdRef.current === queueId) {
        return;
      }
      lastScheduledToastQueueIdRef.current = queueId;
      const currentConfig = configRef.current;
      const firstTime = !resolveScheduledSendNoticeSeen(currentConfig);
      if (firstTime) {
        const nextConfig: AppConfig = {
          ...currentConfig,
          sending: {
            delay_seconds: resolveSendingDelaySeconds(currentConfig),
            background_send_helper_enabled:
              resolveBackgroundSendHelperEnabled(currentConfig),
            scheduled_send_notice_seen: true,
          },
        };
        setConfig(nextConfig);
        void handleSaveConfig(nextConfig).catch(() => {});
      }
      setScheduleToast({
        id: ++scheduleToastSeqRef.current,
        kind: "scheduled",
        queueId,
        sendAt,
        showFirstTimeNote: firstTime,
      });
    },
    [handleSaveConfig, configRef, setConfig],
  );
  showScheduledToastRef.current = showScheduledToast;

  const handleQueuedSendComplete = useCallback(
    (result: QueueSendResult) => {
      if (result.scheduled) {
        if (result.status === "queued" && result.id && result.send_at) {
          showScheduledToast(result.id, result.send_at);
        }
        void refreshScheduledSends();
        return;
      }
      if (result.status === "queued" && result.id) {
        showSendDelayToast(
          result.id,
          result.delay_seconds > 0
            ? result.delay_seconds
            : resolveSendingDelaySeconds(configRef.current),
          result.send_at,
        );
      }
      void refreshOutbox();
    },
    [showScheduledToast, refreshScheduledSends, showSendDelayToast, refreshOutbox, configRef],
  );

  const handleRescheduleScheduled = useCallback(
    async (item: OutboxItem, newSendAtIso: string) => {
      setScheduledItemBusy(item.id, true);
      try {
        if (showDemoData) {
          await demoRescheduleQueuedSend(item.id, newSendAtIso);
        } else {
          await hearthApi.rescheduleQueuedSend(item.id, newSendAtIso);
        }
        await refreshScheduledSends();
        setSentNotice({
          message: `Rescheduled for ${formatScheduledTimeLabel(newSendAtIso)}`,
        });
      } catch (err) {
        setSentNotice({
          message: isAlreadySendingError(err)
            ? "Already sending"
            : err instanceof Error
              ? err.message
              : String(err),
        });
      } finally {
        setScheduledItemBusy(item.id, false);
      }
    },
    [showDemoData, setScheduledItemBusy, refreshScheduledSends, setSentNotice],
  );

  const handleCancelScheduled = useCallback(
    async (item: OutboxItem, options?: { openEditor?: boolean }) => {
      setScheduledItemBusy(item.id, true);
      try {
        const undone = showDemoData
          ? await demoCancelScheduledSend(item.id)
          : await hearthApi.cancelScheduledSend(item.id);
        const restored = await restoreQueuedSendToLocalDraft(undone, {
          demo: showDemoData,
          previousIdempotencyKey: item.idempotency_key,
        });
        if (!showDemoData) {
          draftSyncManager.schedulePush(restored.draftId, "restore");
        }
        setDraftStoreRevision((rev) => rev + 1);
        void refreshLocalDrafts();
        setScheduledSends((prev) => prev.filter((row) => row.id !== item.id));
        if (options?.openEditor) {
          setScheduleToast((curr) => (curr?.queueId === item.id ? null : curr));
          reopenRestoredQueuedDraft(undone, restored);
        } else {
          setScheduleToast({
            id: ++scheduleToastSeqRef.current,
            kind: "schedule_canceled",
            queueId: item.id,
            sendAt: undone.send_at ?? item.send_at,
            restoredDraftId: restored.draftId,
          });
        }
      } catch (err) {
        setSentNotice({
          message: isAlreadySendingError(err)
            ? "Already sending"
            : err instanceof Error
              ? err.message
              : String(err),
        });
      } finally {
        setScheduledItemBusy(item.id, false);
        void refreshScheduledSends();
      }
    },
    [
      showDemoData,
      setScheduledItemBusy,
      refreshLocalDrafts,
      reopenRestoredQueuedDraft,
      refreshScheduledSends,
      setDraftStoreRevision,
      setSentNotice,
    ],
  );

  const handleUndoScheduleToast = useCallback(async () => {
    if (!scheduleToast || scheduleToast.kind !== "scheduled" || scheduleToast.undoing) {
      return;
    }
    const { queueId, id: toastId } = scheduleToast;
    setScheduleToast((curr) =>
      curr?.id === toastId ? { ...curr, undoing: true } : curr,
    );
    setScheduledItemBusy(queueId, true);
    try {
      const undone = showDemoData
        ? await demoCancelScheduledSend(queueId)
        : await hearthApi.cancelScheduledSend(queueId);
      const restored = await restoreQueuedSendToLocalDraft(undone, {
        demo: showDemoData,
      });
      if (!showDemoData) {
        draftSyncManager.schedulePush(restored.draftId, "restore");
      }
      setDraftStoreRevision((rev) => rev + 1);
      void refreshLocalDrafts();
      setScheduledSends((prev) => prev.filter((row) => row.id !== queueId));
      setScheduleToast((curr) => (curr?.id === toastId ? null : curr));
      reopenRestoredQueuedDraft(undone, restored);
    } catch (err) {
      setScheduleToast((curr) => (curr?.id === toastId ? null : curr));
      setSentNotice({
        message: isAlreadySendingError(err)
          ? "Already sending"
          : err instanceof Error
            ? err.message
            : String(err),
      });
    } finally {
      setScheduledItemBusy(queueId, false);
      void refreshScheduledSends();
    }
  }, [
    scheduleToast,
    showDemoData,
    setScheduledItemBusy,
    refreshLocalDrafts,
    reopenRestoredQueuedDraft,
    refreshScheduledSends,
    setDraftStoreRevision,
    setSentNotice,
  ]);

  const handleUndoScheduleCanceledToast = useCallback(async () => {
    if (
      !scheduleToast ||
      scheduleToast.kind !== "schedule_canceled" ||
      scheduleToast.undoing
    ) {
      return;
    }
    const { queueId, restoredDraftId, id: toastId } = scheduleToast;
    setScheduleToast((curr) =>
      curr?.id === toastId ? { ...curr, undoing: true } : curr,
    );
    setScheduledItemBusy(queueId, true);
    try {
      // Pass null so backend/demo restores the exact original status (queued/missed/failed)
      // and original send_at without rejecting past times or wiping missed_at/last_error.
      if (showDemoData) {
        await demoRestoreCanceledScheduledSend(queueId, null);
      } else {
        await hearthApi.restoreCanceledScheduledSend(queueId, null);
      }
      // Remove the restored local draft without releasing pinned attachment bytes.
      await deleteLocalDraft(restoredDraftId).catch(() => {});
      setDraftStoreRevision((rev) => rev + 1);
      void refreshLocalDrafts();
      await refreshScheduledSends();
      setScheduleToast((curr) => (curr?.id === toastId ? null : curr));
    } catch (err) {
      setScheduleToast((curr) => (curr?.id === toastId ? null : curr));
      setSentNotice({
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setScheduledItemBusy(queueId, false);
    }
  }, [
    scheduleToast,
    showDemoData,
    setScheduledItemBusy,
    refreshLocalDrafts,
    refreshScheduledSends,
    setDraftStoreRevision,
    setSentNotice,
  ]);

  const handleSendScheduledNow = useCallback(
    async (item: OutboxItem) => {
      setScheduledItemBusy(item.id, true);
      try {
        if (showDemoData) {
          await demoSendScheduledNow(item.id);
          setScheduledSends((prev) => prev.filter((row) => row.id !== item.id));
          showSentNotice();
          return;
        }
        const res = await hearthApi.sendQueuedNow(item.id);
        if (res.status === "sent") {
          setScheduledSends((prev) => prev.filter((row) => row.id !== item.id));
          showSentNotice();
          void loadSentThreads(
            activeFolderRef.current.folder === "sent"
              ? activeFolderRef.current.accountId
              : ALL_ACCOUNT_ID,
          ).catch(() => {});
        } else if (res.error) {
          setSentNotice({ message: res.error });
        }
      } catch (err) {
        setSentNotice({
          message: err instanceof Error ? err.message : String(err),
        });
      } finally {
        setScheduledItemBusy(item.id, false);
        void refreshScheduledSends();
      }
    },
    [
      showDemoData,
      setScheduledItemBusy,
      refreshScheduledSends,
      loadSentThreads,
      activeFolderRef,
      showSentNotice,
      setSentNotice,
    ],
  );

  const handleSendOutboxItemNow = useCallback(
    async (item: OutboxItem) => {
      if (showDemoData) {
        const stored = demoQueuedSendsRef.current.get(item.id);
        if (stored) {
          window.clearTimeout(stored.timer);
          demoQueuedSendsRef.current.delete(item.id);
          await browserFallbackSendMessage({
            account_id: stored.req.account_id,
            to: stored.req.to,
            cc: stored.req.cc,
            bcc: stored.req.bcc,
            subject: stored.req.subject,
            body_text: stored.req.body_text,
            body_html: stored.req.body_html ?? null,
            in_reply_to_message_id: stored.req.in_reply_to_message_id ?? null,
            thread_id: stored.req.thread_id ?? null,
            user_confirmed_send: true,
          });
        }
        setOutboxItems((prev) => prev.filter((row) => row.id !== item.id));
        setSendDelayToast((curr) => (curr?.queueId === item.id ? null : curr));
        setSentNotice({ message: "Demo only · No email sent" });
        return;
      }
      setOutboxItemBusy(item.id, true);
      try {
        const res = await hearthApi.sendQueuedNow(item.id);
        if (res.status === "sent") {
          setSentNotice({ message: "Message sent" });
          void loadSentThreads(
            activeFolderRef.current.folder === "sent"
              ? activeFolderRef.current.accountId
              : ALL_ACCOUNT_ID,
          ).catch(() => {});
        } else if (res.error) {
          setSentNotice({ message: res.error });
        }
      } catch (err) {
        setSentNotice({
          message: isAlreadySendingError(err)
            ? "Already sending"
            : err instanceof Error
              ? err.message
              : String(err),
        });
      } finally {
        setOutboxItemBusy(item.id, false);
        void refreshOutbox();
      }
    },
    [
      showDemoData,
      setOutboxItemBusy,
      refreshOutbox,
      loadSentThreads,
      activeFolderRef,
      setSentNotice,
    ],
  );

  const handleRetryOutboxItem = useCallback(
    async (item: OutboxItem) => {
      if (showDemoData) {
        setSentNotice({ message: "Demo only · No email sent" });
        return;
      }
      setOutboxItemBusy(item.id, true);
      try {
        await hearthApi.retryQueuedSend(item.id);
        setSentNotice({ message: "Retrying send…" });
      } catch (err) {
        setSentNotice({
          message: err instanceof Error ? err.message : String(err),
        });
      } finally {
        setOutboxItemBusy(item.id, false);
        void refreshOutbox();
      }
    },
    [showDemoData, setOutboxItemBusy, refreshOutbox, setSentNotice],
  );

  const handleQuitWithQueuedChoice = useCallback(
    async (choice: QuitWithQueuedChoice) => {
      if (!tauri) {
        setQuitPrompt(null);
        return;
      }
      const mode: QuitWithQueuedMode = quitPrompt?.mode ?? "quit";
      if (mode === "update_restart") {
        if (choice === "cancel") {
          setQuitPrompt(null);
          setQuitError(null);
          setQuitSubmitting(false);
          return;
        }
        if (choice === "keep_queued") {
          setQuitPrompt(null);
          setQuitError(null);
          setQuitSubmitting(false);
          await installAndRestartRef.current?.({ allowQueued: true });
          return;
        }
        setQuitSubmitting(true);
        setQuitError(null);
        try {
          await hearthApi.sendAllQueuedNow();
          void refreshOutbox();
          setQuitPrompt(null);
        } catch (err) {
          setQuitError(err instanceof Error ? err.message : String(err));
          return;
        } finally {
          setQuitSubmitting(false);
        }
        await installAndRestartRef.current?.({ allowQueued: true });
        return;
      }
      if (choice === "cancel") {
        setQuitPrompt(null);
        setQuitError(null);
        setQuitSubmitting(false);
        void hearthApi.confirmQuitWithQueued("cancel").catch(() => {});
        return;
      }
      setQuitSubmitting(true);
      setQuitError(null);
      try {
        await hearthApi.confirmQuitWithQueued(choice);
        void refreshOutbox();
        setQuitPrompt(null);
      } catch (err) {
        setQuitError(err instanceof Error ? err.message : String(err));
      } finally {
        setQuitSubmitting(false);
      }
    },
    [tauri, quitPrompt, refreshOutbox, installAndRestartRef],
  );

  const handleSendQueueChangedEvent = useCallback(
    (payload: SendQueueChangedEvent, isActive: () => boolean) => {
      if (!isActive()) return;
      // AC 71 & AC 72: Scheduled sends are strictly isolated from undo-send toasts
      // and are NEVER auto-evicted back to Drafts on failure.
      if (payload.scheduled) {
        void refreshScheduledSends();
        if (
          payload.reason === "queued" &&
          payload.queue_id &&
          payload.send_at
        ) {
          showScheduledToastRef.current(payload.queue_id, payload.send_at);
        } else if (
          payload.queue_id &&
          (payload.reason === "sent" ||
            payload.reason === "send_succeeded" ||
            payload.reason === "sending" ||
            payload.reason === "failed" ||
            payload.reason === "missed")
        ) {
          setScheduleToast((curr) =>
            curr?.kind === "scheduled" && curr.queueId === payload.queue_id
              ? null
              : curr,
          );
        }
        if (
          payload.reason === "sent" ||
          payload.reason === "send_succeeded" ||
          activeFolderRef.current.folder === "sent"
        ) {
          void loadSentThreads(
            activeFolderRef.current.folder === "sent"
              ? activeFolderRef.current.accountId
              : ALL_ACCOUNT_ID,
          ).catch(() => {});
        }
        return;
      }
      void refreshOutbox();
      if (payload.reason === "queued" && payload.queue_id) {
        const delaySecs =
          typeof payload.delay_seconds === "number" && payload.delay_seconds > 0
            ? payload.delay_seconds
            : resolveSendingDelaySeconds(configRef.current);
        if (delaySecs > 0) {
          showSendDelayToast(payload.queue_id, delaySecs, payload.send_at);
        }
      } else if (payload.queue_id) {
        setSendDelayToast((curr) =>
          curr?.queueId === payload.queue_id ? null : curr,
        );
      }
      if (
        payload.reason === "failed" &&
        payload.queue_id &&
        (payload.error_code === "size_limit" ||
          payload.error_code === "blocked_type") &&
        !handledProviderRejectIdsRef.current.has(payload.queue_id)
      ) {
        // AC 54: Provider rejected for size/type — return message to Drafts with attachments & reason.
        handledProviderRejectIdsRef.current.add(payload.queue_id);
        const qid = payload.queue_id;
        const providerReason =
          payload.error?.trim() ||
          (payload.error_code === "size_limit"
            ? "The mail provider rejected this message because it exceeded the size limit."
            : "The mail provider rejected an attachment due to its file type.");
        void hearthApi
          .editQueuedSend(qid)
          .then(async (undone) => {
            const reason = undone.last_error?.trim() || providerReason;
            await restoreQueuedSendToLocalDraft(undone, {
              demo: false,
              sendFailureNotice: reason,
            });
            if (!isActive()) return;
            setDraftStoreRevision((rev) => rev + 1);
            void refreshOutbox();
            setSentNotice({
              message: `Message returned to Drafts: ${reason}`,
            });
          })
          .catch(() => {
            handledProviderRejectIdsRef.current.delete(qid);
          });
      }
      if (
        payload.reason === "sent" ||
        payload.reason === "send_succeeded" ||
        activeFolderRef.current.folder === "sent"
      ) {
        void loadSentThreads(
          activeFolderRef.current.folder === "sent"
            ? activeFolderRef.current.accountId
            : ALL_ACCOUNT_ID,
        ).catch(() => {});
      }
    },
    [
      refreshScheduledSends,
      refreshOutbox,
      loadSentThreads,
      showSendDelayToast,
      activeFolderRef,
      configRef,
      setDraftStoreRevision,
      setSentNotice,
    ],
  );

  return {
    outboxItems,
    setOutboxItems,
    busyOutboxIds,
    scheduledSends,
    setScheduledSends,
    busyScheduledIds,
    backgroundHelperStatus,
    setBackgroundHelperStatus,
    helperActive,
    quitPrompt,
    setQuitPrompt,
    quitInFlightPrompt,
    setQuitInFlightPrompt,
    quitSubmitting,
    setQuitSubmitting,
    quitError,
    setQuitError,
    sendDelayToast,
    setSendDelayToast,
    renderedSendDelayToast,
    setRenderedSendDelayToast,
    sendUndoneToast,
    setSendUndoneToast,
    renderedSendUndoneToast,
    setRenderedSendUndoneToast,
    sendDelayNowMs,
    scheduleToast,
    setScheduleToast,
    refreshOutbox,
    refreshScheduledSends,
    refreshBackgroundHelperStatus,
    showSendDelayToast,
    handleDemoQueueSend,
    handleUndoQueuedById,
    handleUndoOutboxItem,
    handleEditOutboxItem,
    handleQueuedSendComplete,
    handleRescheduleScheduled,
    handleCancelScheduled,
    handleUndoScheduleToast,
    handleUndoScheduleCanceledToast,
    handleSendScheduledNow,
    handleSendOutboxItemNow,
    handleRetryOutboxItem,
    handleQuitWithQueuedChoice,
    handleSendQueueChangedEvent,
  };
}
