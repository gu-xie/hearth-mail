import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { hearthApi, type Account, type StorageStatus, type Thread } from "../contracts";
import { browserFallbackDraftAttachmentApi } from "../demoFallback";
import { draftSyncManager, useDraftSyncState } from "../ui/compose/draftSyncManager";
import {
  convertReplyDraftToComposeDraft,
  listAllLiveDraftIds,
  listAllLocalDrafts,
  localDraftId,
  newComposeId,
  readLocalDraft,
  remapClonedDraftAttachments,
  resolveDraftConflict,
  restoreDeletedLocalDraft,
  softDeleteLocalDraft,
  subscribeLocalDraftsChanged,
  type ComposeLocalDraft,
  type DeletedDraftSnapshot,
  type DraftConflictChoice,
  type LocalDraftListEntry,
  type ReplyLocalDraft,
} from "../ui/compose/localDraftStore";
import type { ReplyDraftState } from "../ui/compose/ReplyDraftCard";
import {
  extractDraftAccountId,
  type AppView,
  type ComposePrefillState,
  type DraftUndoToastState,
  type PendingAiReplyDraftState,
  type ReplyTarget,
} from "./appHelpers";

export interface UseDraftSyncOptions {
  tauri: boolean;
  showDemoData: boolean;
  storageStatus: StorageStatus;
  view: AppView;
  accounts: Account[];
  shownAccounts: Account[];
  combinedShownThreads: Thread[];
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
  setSentNotice: React.Dispatch<React.SetStateAction<{ message: string } | null>>;
}

export function useDraftSync({
  tauri,
  showDemoData,
  storageStatus,
  view,
  accounts,
  shownAccounts,
  combinedShownThreads,
  collapsedReplies,
  notificationOpenSeq,
  setOpenThreadRequest,
  setReplyTarget,
  setComposePrefill,
  setComposeDraftId,
  setComposeMountSeq,
  setComposeAccountId,
  setComposeOpen,
  setSentNotice,
}: UseDraftSyncOptions) {
  const draftSync = useDraftSyncState();
  const [localDrafts, setLocalDrafts] = useState<LocalDraftListEntry[]>([]);
  const [draftStoreRevision, setDraftStoreRevision] = useState(0);
  const [draftUndoToast, setDraftUndoToast] = useState<DraftUndoToastState | null>(null);
  const [pendingAiReplyDraft, setPendingAiReplyDraft] =
    useState<PendingAiReplyDraftState | null>(null);
  const pendingDraftReleaseRef = useRef<{ accountId: string; draftId: string } | null>(null);
  const orphanSweepRanRef = useRef(false);

  const releaseDraftAttachmentsSafe = useCallback(
    (accountId: string, draftId: string) => {
      if (!accountId || !draftId) return;
      if (tauri && typeof hearthApi.releaseDraftAttachments === "function") {
        void hearthApi.releaseDraftAttachments(accountId, draftId).catch(() => {});
      } else {
        void browserFallbackDraftAttachmentApi
          .releaseDraftAttachments(accountId, draftId)
          .catch(() => {});
      }
    },
    [tauri],
  );
  const releaseDraftAttachmentsSafeRef = useRef(releaseDraftAttachmentsSafe);
  releaseDraftAttachmentsSafeRef.current = releaseDraftAttachmentsSafe;

  useEffect(() => {
    return () => {
      const pending = pendingDraftReleaseRef.current;
      if (pending) {
        pendingDraftReleaseRef.current = null;
        releaseDraftAttachmentsSafeRef.current(pending.accountId, pending.draftId);
      }
    };
  }, []);

  useEffect(() => {
    draftSyncManager.setDemoMode(showDemoData);
  }, [showDemoData]);

  const draftSyncAccountsKey = accounts.map((a) => `${a.id}:${a.provider}`).join(",");
  useEffect(() => {
    if (!tauri || showDemoData || storageStatus.status !== "ready") return;
    void draftSyncManager.refreshState();
  }, [tauri, showDemoData, storageStatus.status, draftSyncAccountsKey]);

  useEffect(() => {
    if (!tauri || showDemoData || storageStatus.status !== "ready") return;
    const handleFocus = () => {
      void draftSyncManager.pullAllEnabledAccounts("focus");
    };
    const handleOnline = () => {
      void draftSyncManager.onOnline();
    };
    window.addEventListener("focus", handleFocus);
    window.addEventListener("online", handleOnline);
    return () => {
      window.removeEventListener("focus", handleFocus);
      window.removeEventListener("online", handleOnline);
    };
  }, [tauri, showDemoData, storageStatus.status]);

  useEffect(() => {
    return draftSyncManager.subscribeDeletedInGmail((snapshot, accountId) => {
      const pendingRelease = accountId
        ? { accountId, draftId: snapshot.id }
        : null;
      const prev = pendingDraftReleaseRef.current;
      if (prev && prev.draftId !== snapshot.id) {
        pendingDraftReleaseRef.current = null;
        releaseDraftAttachmentsSafeRef.current(prev.accountId, prev.draftId);
      }
      pendingDraftReleaseRef.current = pendingRelease;
      setDraftStoreRevision((rev) => rev + 1);
      setDraftUndoToast({
        id: `${snapshot.id}:${Date.now()}`,
        message: "Draft deleted in Gmail",
        snapshot,
        pendingRelease,
        fromGmailDelete: true,
      });
    });
  }, []);

  useEffect(() => {
    if (!draftUndoToast) return;
    const timer = window.setTimeout(() => {
      const pending = draftUndoToast.pendingRelease;
      if (
        pending &&
        pendingDraftReleaseRef.current?.draftId === pending.draftId &&
        pendingDraftReleaseRef.current?.accountId === pending.accountId
      ) {
        pendingDraftReleaseRef.current = null;
        releaseDraftAttachmentsSafeRef.current(pending.accountId, pending.draftId);
      }
      setDraftUndoToast((curr) => (curr?.id === draftUndoToast.id ? null : curr));
    }, 8000);
    return () => window.clearTimeout(timer);
  }, [draftUndoToast]);

  const shownAccountIdsKey = useMemo(
    () => shownAccounts.map((account) => account.id).filter(Boolean).join("\u0000"),
    [shownAccounts],
  );
  const refreshLocalDrafts = useCallback(async () => {
    const accountIds = shownAccountIdsKey ? shownAccountIdsKey.split("\u0000") : [];
    if (accountIds.length === 0) {
      setLocalDrafts([]);
      return;
    }
    try {
      const entries = await listAllLocalDrafts(accountIds, { demo: showDemoData });
      setLocalDrafts(entries);
    } catch {
      // Keep last known local drafts if IndexedDB is transiently unavailable.
    }
  }, [shownAccountIdsKey, showDemoData]);

  useEffect(() => {
    void refreshLocalDrafts();
    return subscribeLocalDraftsChanged(() => {
      void refreshLocalDrafts();
    });
  }, [refreshLocalDrafts, draftStoreRevision]);

  // AC 49: Run launch orphan sweep on SQLite draft_attachments once IndexedDB drafts are known.
  useEffect(() => {
    if (!tauri || showDemoData || orphanSweepRanRef.current) return;
    if (typeof hearthApi.sweepOrphanDraftAttachments !== "function") return;
    orphanSweepRanRef.current = true;
    void listAllLiveDraftIds()
      .then((liveDraftIds) => hearthApi.sweepOrphanDraftAttachments(liveDraftIds, 60))
      .catch(() => {});
  }, [tauri, showDemoData]);

  const handleResumeLocalDraft = useCallback(
    async (entry: LocalDraftListEntry) => {
      if (entry.kind === "compose") {
        const stored = await readLocalDraft<ComposeLocalDraft>(entry.id, {
          timeoutMs: 800,
        }).catch(() => undefined);
        const subject =
          stored?.subject ?? (entry.subject === "(No subject)" ? "" : entry.subject);
        setComposePrefill({
          to: stored?.toRaw ?? entry.toRaw,
          cc: stored?.ccRaw ?? entry.ccRaw,
          bcc: stored?.bccRaw ?? entry.bccRaw,
          subject,
          body: stored?.bodyText ?? entry.bodyText,
          bodyHtml: stored?.bodyHtml ?? entry.bodyHtml,
          quotedForward:
            stored?.quotedForwardHeader && stored?.quotedForwardHtml
              ? {
                  headerText: stored.quotedForwardHeader,
                  bodyHtml: stored.quotedForwardHtml,
                }
              : null,
          notice: stored?.mailtoNotice ?? stored?.sendFailureNotice ?? entry.sendFailureNotice,
          attachments: stored?.attachments ?? entry.attachments,
        });
        setComposeDraftId(entry.id);
        setComposeMountSeq((seq) => seq + 1);
        setComposeAccountId(entry.accountId);
        setComposeOpen(true);
        return;
      }

      const stored = await readLocalDraft<ReplyLocalDraft>(entry.id, {
        timeoutMs: 800,
      }).catch(() => undefined);
      let targetThread = entry.threadId
        ? combinedShownThreads.find((t) => t.id === entry.threadId) ?? null
        : null;
      if (
        !targetThread &&
        entry.threadId &&
        tauri &&
        !showDemoData &&
        typeof hearthApi.getThread === "function"
      ) {
        const fetched = await hearthApi.getThread(entry.threadId).catch(() => null);
        if (
          fetched?.thread &&
          Array.isArray(fetched.messages) &&
          fetched.messages.some((m) => !m.is_draft)
        ) {
          targetThread = fetched.thread;
        }
      }
      if (targetThread) {
        const replyDraftKey = JSON.stringify([
          showDemoData,
          targetThread.account_id,
          targetThread.id,
        ]);
        collapsedReplies.current.delete(replyDraftKey);
        if (entry.pendingAiReply) {
          setPendingAiReplyDraft({
            threadId: targetThread.id,
            accountId: targetThread.account_id,
            body: stored?.body ?? entry.bodyText,
            aiLabel: entry.aiLabel,
          });
        } else {
          setPendingAiReplyDraft(null);
        }
        setOpenThreadRequest({
          threadId: targetThread.id,
          accountId: targetThread.account_id,
          seq: ++notificationOpenSeq.current,
        });
        const mode = stored?.mode ?? entry.replyMode ?? "reply";
        setReplyTarget({
          thread: targetThread,
          mode,
          restoredDraft: {
            body: stored?.body ?? entry.bodyText,
            bodyHtml: stored?.bodyHtml ?? entry.bodyHtml,
            quotedForwardHeader: stored?.quotedForwardHeader,
            quotedForwardHtml: stored?.quotedForwardHtml,
            to: stored?.to ?? entry.toRaw,
            cc: stored?.cc ?? entry.ccRaw,
            bcc: stored?.bcc ?? entry.bccRaw,
            mode,
            accountId: entry.accountId,
            messageId: stored?.messageId,
            attachments: stored?.attachments ?? entry.attachments,
            sendFailureNotice: stored?.sendFailureNotice ?? entry.sendFailureNotice,
          },
        });
        return;
      }

      // Fallback when the referenced thread is unavailable (or was a draft-only thread):
      // convert the reply draft in place to a compose draft preserving `gmailDraftId`,
      // sync metadata, and attachments so resuming never duplicates the draft locally or in Gmail.
      draftSyncManager.cancelPendingForDraft(entry.id);
      if (typeof draftSyncManager.waitForInFlightPush === "function") {
        await draftSyncManager.waitForInFlightPush(entry.id).catch(() => {});
      }
      const targetComposeId = showDemoData
        ? localDraftId(true, entry.accountId)
        : newComposeId(entry.accountId);
      const converted = await convertReplyDraftToComposeDraft(
        entry.id,
        targetComposeId,
      ).catch(() => ({ converted: false as const }));
      if ("blockedByLease" in converted && converted.blockedByLease) {
        setSentNotice({ message: "This draft is open in another window." });
        return;
      }
      if (!converted.converted) {
        // Already converted/removed (e.g. rapid double-click or deleted in another window).
        void refreshLocalDrafts();
        return;
      }
      let nextAttachments = stored?.attachments ?? entry.attachments;
      let nextBodyHtml = stored?.bodyHtml ?? entry.bodyHtml;
      let nextQuotedForwardHtml = stored?.quotedForwardHtml;
      if (converted.attachments && converted.attachments.length > 0) {
        const cloned =
          tauri && typeof hearthApi.cloneDraftAttachments === "function"
            ? await hearthApi
                .cloneDraftAttachments(entry.accountId, entry.id, targetComposeId)
                .catch(() => [])
            : await browserFallbackDraftAttachmentApi
                .cloneDraftAttachments(entry.accountId, entry.id, targetComposeId)
                .catch(() => []);
        if (cloned.length > 0) {
          await remapClonedDraftAttachments(
            targetComposeId,
            converted.attachments,
            cloned,
          ).catch(() => {});
          const migrated = await readLocalDraft<ComposeLocalDraft>(
            targetComposeId,
          ).catch(() => undefined);
          if (migrated?.attachments) {
            nextAttachments = migrated.attachments;
          }
          if (migrated?.bodyHtml !== undefined) {
            nextBodyHtml = migrated.bodyHtml;
          }
          if (migrated?.quotedForwardHtml !== undefined) {
            nextQuotedForwardHtml = migrated.quotedForwardHtml;
          }
          releaseDraftAttachmentsSafe(entry.accountId, entry.id);
        }
      }
      setComposePrefill({
        to: stored?.to ?? entry.toRaw,
        cc: stored?.cc ?? entry.ccRaw,
        bcc: stored?.bcc ?? entry.bccRaw,
        subject: stored?.subject ?? (entry.subject === "(No subject)" ? "" : entry.subject),
        body: stored?.body ?? entry.bodyText,
        bodyHtml: nextBodyHtml,
        quotedForward:
          stored?.quotedForwardHeader && nextQuotedForwardHtml
            ? {
                headerText: stored.quotedForwardHeader,
                bodyHtml: nextQuotedForwardHtml,
              }
            : null,
        notice: stored?.sendFailureNotice ?? entry.sendFailureNotice,
        attachments: nextAttachments,
      });
      setComposeDraftId(targetComposeId);
      setComposeMountSeq((seq) => seq + 1);
      setComposeAccountId(entry.accountId);
      setComposeOpen(true);
    },
    [
      tauri,
      combinedShownThreads,
      showDemoData,
      collapsedReplies,
      notificationOpenSeq,
      releaseDraftAttachmentsSafe,
      refreshLocalDrafts,
      setOpenThreadRequest,
      setReplyTarget,
      setComposePrefill,
      setComposeDraftId,
      setComposeMountSeq,
      setComposeAccountId,
      setComposeOpen,
      setSentNotice,
    ],
  );

  const flushPreviousPendingRelease = useCallback(
    (nextDraftId: string) => {
      const prev = pendingDraftReleaseRef.current;
      if (prev && prev.draftId !== nextDraftId) {
        pendingDraftReleaseRef.current = null;
        releaseDraftAttachmentsSafe(prev.accountId, prev.draftId);
      }
    },
    [releaseDraftAttachmentsSafe],
  );

  const handleDeleteLocalDraft = useCallback(
    async (entry: LocalDraftListEntry) => {
      const snapshot = await softDeleteLocalDraft(entry.id);
      if (!snapshot) return;
      if (entry.gmailDraftId) {
        void draftSyncManager.deleteRemoteDraft(entry.accountId, entry.gmailDraftId);
      }
      flushPreviousPendingRelease(entry.id);
      const pendingRelease = entry.accountId
        ? { accountId: entry.accountId, draftId: entry.id }
        : null;
      pendingDraftReleaseRef.current = pendingRelease;
      setDraftStoreRevision((rev) => rev + 1);
      void refreshLocalDrafts();
      setDraftUndoToast({
        id: `${entry.id}:${Date.now()}`,
        message: "Draft deleted",
        snapshot,
        pendingRelease,
      });
    },
    [refreshLocalDrafts, flushPreviousPendingRelease],
  );

  const handleDraftDiscarded = useCallback(
    (snapshot: DeletedDraftSnapshot) => {
      flushPreviousPendingRelease(snapshot.id);
      const acctId = extractDraftAccountId(snapshot);
      const pendingRelease = acctId
        ? { accountId: acctId, draftId: snapshot.id }
        : null;
      pendingDraftReleaseRef.current = pendingRelease;
      setDraftStoreRevision((rev) => rev + 1);
      void refreshLocalDrafts();
      setDraftUndoToast({
        id: `${snapshot.id}:${Date.now()}`,
        message: "Draft discarded",
        snapshot,
        pendingRelease,
      });
    },
    [refreshLocalDrafts, flushPreviousPendingRelease],
  );

  const handleUndoDraftToast = useCallback(async () => {
    const current = draftUndoToast;
    if (!current) return;
    // Cancel pending SQLite attachment cleanup so restored draft retains all bytes (AC 48).
    pendingDraftReleaseRef.current = null;
    setDraftUndoToast(null);
    const shouldResyncToGmail = Boolean(
      current.fromGmailDelete || current.snapshot.value.gmailDraftId,
    );
    if (shouldResyncToGmail) {
      await draftSyncManager.restoreDeletedDraftAndSync(current.snapshot);
    } else {
      await restoreDeletedLocalDraft(current.snapshot);
      draftSyncManager.schedulePush(current.snapshot.id, "restore");
    }
    setDraftStoreRevision((rev) => rev + 1);
    void refreshLocalDrafts();
  }, [draftUndoToast, refreshLocalDrafts]);

  const handleResolveDraftConflict = useCallback(
    async (entry: LocalDraftListEntry, choice: DraftConflictChoice) => {
      if (entry.gmailConflict) {
        await draftSyncManager.resolveGmailDraftConflict(entry.id, choice);
        setDraftStoreRevision((rev) => rev + 1);
        await refreshLocalDrafts();
        setSentNotice({
          message:
            choice === "keep_both"
              ? "Kept both versions as separate drafts"
              : "Draft conflict resolved",
        });
        return;
      }
      const resolved = await resolveDraftConflict(entry.id, choice);
      if (choice === "keep_both" && resolved.copyId && entry.hasAttachments) {
        const cloned =
          tauri && typeof hearthApi.cloneDraftAttachments === "function"
            ? await hearthApi
                .cloneDraftAttachments(entry.accountId, entry.id, resolved.copyId)
                .catch(() => [])
            : await browserFallbackDraftAttachmentApi
                .cloneDraftAttachments(entry.accountId, entry.id, resolved.copyId)
                .catch(() => []);
        if (cloned.length > 0) {
          await remapClonedDraftAttachments(
            resolved.copyId,
            entry.attachments ?? [],
            cloned,
          ).catch(() => {});
        }
      }
      setDraftStoreRevision((rev) => rev + 1);
      await refreshLocalDrafts();
      setSentNotice({
        message:
          choice === "keep_both"
            ? "Kept both versions as separate drafts"
            : "Draft conflict resolved",
      });
    },
    [refreshLocalDrafts, tauri, setSentNotice],
  );

  const hasPendingDraftSyncDisclosure = Boolean(
    !showDemoData &&
      draftSync.loaded &&
      draftSync.state &&
      !draftSync.state.disclosure_shown &&
      draftSync.state.accounts.some((a) => a.provider === "gmail" && a.supported),
  );

  const draftSyncDisclosureOpen = Boolean(
    hasPendingDraftSyncDisclosure &&
      storageStatus.status === "ready" &&
      view === "inbox",
  );

  return {
    draftSync,
    localDrafts,
    draftStoreRevision,
    setDraftStoreRevision,
    draftUndoToast,
    setDraftUndoToast,
    pendingAiReplyDraft,
    setPendingAiReplyDraft,
    refreshLocalDrafts,
    handleResumeLocalDraft,
    handleDeleteLocalDraft,
    handleDraftDiscarded,
    handleUndoDraftToast,
    handleResolveDraftConflict,
    hasPendingDraftSyncDisclosure,
    draftSyncDisclosureOpen,
  };
}
