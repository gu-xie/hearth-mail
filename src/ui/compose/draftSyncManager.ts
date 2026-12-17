import { useSyncExternalStore } from "react";
import { hearthApi } from "../../contracts/commands";
import type {
  AccountDraftSyncOverride,
  AccountDraftSyncSetting,
  DraftAttachmentItem,
  DraftSyncState,
  PullGmailDraftsRequest,
  PullGmailDraftsResult,
  PushGmailDraftRequest,
  PushGmailDraftResult,
} from "../../contracts/types";
import {
  MAX_ENCODED_MESSAGE_BYTES,
  estimateMessageEncodedBytes,
} from "./attachmentTypes";
import { parseRecipientList } from "./helpers";
import {
  computeNormalizedDraftContentHash,
  deduplicateAccountGmailDrafts,
  listAccountLocalDraftRecords,
  patchLocalDraftSyncState,
  readLocalDraft,
  remapClonedDraftAttachments,
  removeDraftDeletedInGmail,
  resolveDraftConflict,
  restoreDeletedGmailDraft,
  upsertPulledGmailDraft,
  type ComposeLocalDraft,
  type DeletedDraftSnapshot,
  type DraftAttachmentMeta,
  type DraftConflictChoice,
  type ReplyLocalDraft,
  type ResolveDraftConflictResult,
} from "./localDraftStore";

export const DRAFT_SYNC_DEBOUNCE_MS = 3000;
export const DRAFT_SYNC_MIN_PUSH_INTERVAL_MS = 3000;
export const DRAFT_SYNC_FOCUS_COOLDOWN_MS = 5000;
export const TOO_LARGE_TO_SYNC_LABEL = "Too large to sync to Gmail";
export const DRAFT_SYNC_BROADCAST_CHANNEL = "hearth-draft-sync";

export type DraftPushTrigger =
  | "edit"
  | "close"
  | "save_now"
  | "restore"
  | "conflict_resolved"
  | "online"
  | "disclosure"
  | "reenabled";

export type DraftPullReason =
  | "sync_progress"
  | "draft_sync_requested"
  | "open_drafts"
  | "focus"
  | "online"
  | "disclosure"
  | "reenabled"
  | "manual";

export interface DraftSyncApi {
  getDraftSyncState: () => Promise<DraftSyncState>;
  completeDraftSyncDisclosure: (
    accountOverrides: AccountDraftSyncOverride[],
  ) => Promise<DraftSyncState>;
  setAccountDraftSync: (
    accountId: string,
    enabled: boolean,
  ) => Promise<DraftSyncState>;
  dismissAccountDraftSyncNotice: (accountId: string) => Promise<DraftSyncState>;
  pushGmailDraft: (req: PushGmailDraftRequest) => Promise<PushGmailDraftResult>;
  pullGmailDrafts: (
    req: PullGmailDraftsRequest,
  ) => Promise<PullGmailDraftsResult>;
  deleteGmailDraft: (
    accountId: string,
    gmailDraftId: string,
  ) => Promise<boolean>;
  listDraftAttachments?: (
    accountId: string,
    draftId: string,
  ) => Promise<DraftAttachmentItem[]>;
  cloneDraftAttachments?: (
    accountId: string,
    sourceDraftId: string,
    targetDraftId: string,
  ) => Promise<DraftAttachmentItem[]>;
  releaseDraftAttachments?: (
    accountId: string,
    draftId: string,
  ) => Promise<number>;
}

export interface DraftSyncManagerSnapshot {
  state: DraftSyncState | null;
  loaded: boolean;
  demoMode: boolean;
  authErrorsByAccount: Record<string, string>;
  pullingAccountIds: string[];
}

export interface PullAccountSummary {
  accountId: string;
  ok: boolean;
  skipped: boolean;
  inserted: number;
  updated: number;
  conflicts: number;
  resolvedSilently: number;
  linkedExisting: number;
  deletedLocally: number;
  reuploadQueued: number;
  errorCode?: string | null;
  errorMessage?: string | null;
}

export interface DraftSyncManagerOptions {
  api?: DraftSyncApi;
  demoMode?: boolean;
  debounceMs?: number;
  minPushIntervalMs?: number;
  focusPullCooldownMs?: number;
  isOnline?: () => boolean;
  enableBroadcastChannel?: boolean;
  onDraftDeletedInGmail?: (
    snapshot: DeletedDraftSnapshot,
    accountId: string,
  ) => void;
}

interface DraftPushSlot {
  accountId: string | null;
  debounceTimer: ReturnType<typeof setTimeout> | null;
  throttleTimer: ReturnType<typeof setTimeout> | null;
  lastPushStartedAtMs: number | null;
  inFlight: boolean;
  inFlightPromise: Promise<void> | null;
  pendingAfterFlight: boolean;
}

interface DraftSyncBroadcastMessage {
  type: "state_changed" | "schedule_push" | "flush_push" | "delete_remote";
  state?: DraftSyncState;
  draftId?: string;
  trigger?: DraftPushTrigger;
  minDelayMs?: number;
  accountId?: string;
  gmailDraftId?: string;
}

function parseDraftKeyAccountAndThread(draftId: string): {
  scope: string;
  accountId: string;
  kind: "compose" | "reply";
  threadId: string | null;
} | null {
  try {
    const parsed: unknown = JSON.parse(draftId);
    if (
      Array.isArray(parsed) &&
      parsed.length === 4 &&
      (parsed[0] === "live" || parsed[0] === "demo") &&
      typeof parsed[1] === "string" &&
      (parsed[2] === "compose" || parsed[2] === "reply")
    ) {
      return {
        scope: parsed[0],
        accountId: parsed[1],
        kind: parsed[2],
        threadId:
          parsed[2] === "reply" && typeof parsed[3] === "string"
            ? parsed[3]
            : null,
      };
    }
  } catch {
    // Ignore non-JSON keys.
  }
  return null;
}

function isComposeRecord(
  record: ComposeLocalDraft | ReplyLocalDraft,
): record is ComposeLocalDraft {
  return "bodyText" in record;
}

export function isDraftRecordEmpty(
  record: ComposeLocalDraft | ReplyLocalDraft,
): boolean {
  const to = isComposeRecord(record) ? record.toRaw : record.to;
  const cc = isComposeRecord(record) ? record.ccRaw : record.cc;
  const bcc = isComposeRecord(record) ? record.bccRaw : record.bcc;
  const subject = record.subject ?? "";
  const bodyText = isComposeRecord(record) ? record.bodyText : record.body;
  const bodyHtml = record.bodyHtml ?? "";
  const quotedForwardHtml = record.quotedForwardHtml ?? "";
  const attachmentCount = record.attachments?.length ?? 0;

  return (
    !to.trim() &&
    !cc.trim() &&
    !bcc.trim() &&
    !subject.trim() &&
    !bodyText.trim() &&
    !bodyHtml.trim() &&
    !quotedForwardHtml.trim() &&
    attachmentCount === 0
  );
}

export function estimateDraftEncodedBytes(
  record: ComposeLocalDraft | ReplyLocalDraft,
): number {
  const bodyText = isComposeRecord(record) ? record.bodyText : record.body;
  const partsEncodedBytes = (record.attachments ?? []).reduce(
    (sum, att) => sum + Math.max(0, att.encodedSizeBytes ?? 0),
    0,
  );
  return estimateMessageEncodedBytes({
    bodyText,
    bodyHtml: record.bodyHtml ?? null,
    quotedForwardHtml: record.quotedForwardHtml ?? null,
    partsEncodedBytes,
  });
}

function buildCombinedBodyHtml(
  record: ComposeLocalDraft | ReplyLocalDraft,
): string | null {
  const noteHtml = record.bodyHtml?.trim() ?? "";
  const forwardHtml = record.quotedForwardHtml?.trim() ?? "";
  if (noteHtml && forwardHtml) {
    return `${noteHtml}\n<div data-hearth-quoted-forward="true">${forwardHtml}</div>`;
  }
  if (noteHtml) return noteHtml;
  if (forwardHtml) return forwardHtml;
  return null;
}

function buildPushRequest(
  draftId: string,
  accountId: string,
  threadId: string | null,
  record: ComposeLocalDraft | ReplyLocalDraft,
): PushGmailDraftRequest {
  const isCompose = isComposeRecord(record);
  const toRaw = isCompose ? record.toRaw : record.to;
  const ccRaw = isCompose ? record.ccRaw : record.cc;
  const bccRaw = isCompose ? record.bccRaw : record.bcc;
  const bodyText = isCompose ? record.bodyText : record.body;
  const bodyHtml = buildCombinedBodyHtml(record);
  const attachmentIds = (record.attachments ?? [])
    .map((a) => a.id)
    .filter((id) => typeof id === "string" && id.length > 0);

  return {
    account_id: accountId,
    local_draft_id: draftId,
    gmail_draft_id: record.gmailDraftId ?? null,
    to: parseRecipientList(toRaw).addresses,
    cc: parseRecipientList(ccRaw).addresses,
    bcc: parseRecipientList(bccRaw).addresses,
    subject: record.subject ?? "",
    body_text: bodyText,
    body_html: bodyHtml,
    in_reply_to_message_id: !isCompose && record.messageId ? record.messageId : null,
    thread_id: threadId,
    attachment_ids: attachmentIds,
  };
}

function isLikelyOfflineError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /offline|network|failed to fetch|connection|dns|timed out|timeout|econnrefused|enetunreach/i.test(
    msg,
  );
}

export interface DraftSyncManager {
  getSnapshot: () => DraftSyncManagerSnapshot;
  subscribe: (listener: (snapshot: DraftSyncManagerSnapshot) => void) => () => void;
  subscribeDeletedInGmail: (
    listener: (snapshot: DeletedDraftSnapshot, accountId: string) => void,
  ) => () => void;
  setDemoMode: (demo: boolean) => void;
  setState: (state: DraftSyncState) => void;
  refreshState: () => Promise<DraftSyncState | null>;
  completeDisclosure: (
    accountOverrides: AccountDraftSyncOverride[],
  ) => Promise<DraftSyncState>;
  setAccountEnabled: (
    accountId: string,
    enabled: boolean,
  ) => Promise<DraftSyncState>;
  dismissAccountNotice: (accountId: string) => Promise<DraftSyncState>;
  getAccountSyncSetting: (
    accountId: string,
  ) => AccountDraftSyncSetting | undefined;
  isAccountSyncEnabled: (accountId: string) => boolean;
  canSyncDraft: (
    record: ComposeLocalDraft | ReplyLocalDraft,
    accountId: string,
  ) => boolean;
  schedulePush: (draftId: string, trigger?: DraftPushTrigger) => void;
  flushPush: (
    draftId: string,
    trigger?: Exclude<DraftPushTrigger, "edit">,
  ) => Promise<void>;
  flushPushOnWindowClose: (draftId: string) => Promise<void>;
  pushDirtyDraftsForAccount: (
    accountId: string,
    trigger?: DraftPushTrigger,
  ) => Promise<void>;
  pullAccount: (
    accountId: string,
    reason?: DraftPullReason,
  ) => Promise<PullAccountSummary | null>;
  pullAllEnabledAccounts: (reason?: DraftPullReason) => Promise<void>;
  pullAllEligible: (reason?: DraftPullReason) => Promise<void>;
  onDisclosureCompleted: () => Promise<void>;
  onOnline: () => Promise<void>;
  deleteRemoteDraft: (
    accountId: string,
    gmailDraftId?: string | null,
  ) => Promise<boolean>;
  deleteRemoteDraftOnWindowClose: (
    accountId: string,
    gmailDraftId?: string | null,
  ) => Promise<boolean>;
  resolveGmailDraftConflict: (
    draftId: string,
    choice: DraftConflictChoice,
  ) => Promise<ResolveDraftConflictResult>;
  restoreDeletedDraftAndSync: (
    snapshot: DeletedDraftSnapshot,
  ) => Promise<boolean>;
  cancelPendingForDraft: (draftId: string) => void;
  cancelPendingForAccount: (accountId: string) => void;
  waitForInFlightPush: (draftId: string, timeoutMs?: number) => Promise<void>;
  dispose: () => void;
}

export function createDraftSyncManager(
  options: DraftSyncManagerOptions = {},
): DraftSyncManager {
  const api: DraftSyncApi = options.api ?? hearthApi;
  const debounceMs = options.debounceMs ?? DRAFT_SYNC_DEBOUNCE_MS;
  const minPushIntervalMs =
    options.minPushIntervalMs ?? DRAFT_SYNC_MIN_PUSH_INTERVAL_MS;
  const focusPullCooldownMs =
    options.focusPullCooldownMs ?? DRAFT_SYNC_FOCUS_COOLDOWN_MS;
  const isOnline =
    options.isOnline ??
    (() =>
      typeof navigator !== "undefined" ? navigator.onLine !== false : true);

  let state: DraftSyncState | null = null;
  let loaded = false;
  let demoMode = Boolean(options.demoMode);
  let disposed = false;
  const authErrorsByAccount = new Map<string, string>();
  const pullingAccounts = new Set<string>();
  const inFlightPulls = new Map<string, Promise<PullAccountSummary | null>>();
  const lastFocusPullAt = new Map<string, number>();
  const pushSlots = new Map<string, DraftPushSlot>();

  const stateListeners = new Set<(snapshot: DraftSyncManagerSnapshot) => void>();
  const deletedInGmailListeners = new Set<
    (snapshot: DeletedDraftSnapshot, accountId: string) => void
  >();
  if (options.onDraftDeletedInGmail) {
    deletedInGmailListeners.add(options.onDraftDeletedInGmail);
  }

  let cachedSnapshot: DraftSyncManagerSnapshot = {
    state: null,
    loaded: false,
    demoMode,
    authErrorsByAccount: {},
    pullingAccountIds: [],
  };

  function emitSnapshot(): void {
    const authRecord: Record<string, string> = {};
    for (const [accId, msg] of authErrorsByAccount.entries()) {
      authRecord[accId] = msg;
    }
    cachedSnapshot = {
      state: state
        ? {
            disclosure_shown: state.disclosure_shown,
            accounts: state.accounts.map((a) => ({ ...a })),
          }
        : null,
      loaded,
      demoMode,
      authErrorsByAccount: authRecord,
      pullingAccountIds: Array.from(pullingAccounts),
    };
    for (const listener of stateListeners) {
      try {
        listener(cachedSnapshot);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  let channel: BroadcastChannel | null = null;
  if (
    options.enableBroadcastChannel !== false &&
    typeof BroadcastChannel !== "undefined"
  ) {
    try {
      channel = new BroadcastChannel(DRAFT_SYNC_BROADCAST_CHANNEL);
      channel.onmessage = (event: MessageEvent<DraftSyncBroadcastMessage>) => {
        if (disposed) return;
        const msg = event.data;
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "state_changed" && msg.state) {
          setStateInternal(msg.state, false);
          return;
        }
        if (
          msg.type === "flush_push" &&
          typeof msg.draftId === "string" &&
          msg.draftId
        ) {
          const slot = getOrCreateSlot(msg.draftId);
          if (typeof msg.minDelayMs === "number" && msg.minDelayMs > 0) {
            const clampedDelay = Math.min(msg.minDelayMs, minPushIntervalMs);
            const inferredLastPushAt =
              Date.now() - (minPushIntervalMs - clampedDelay);
            if (
              slot.lastPushStartedAtMs === null ||
              inferredLastPushAt > slot.lastPushStartedAtMs
            ) {
              slot.lastPushStartedAtMs = inferredLastPushAt;
            }
          }
          const trig: Exclude<DraftPushTrigger, "edit"> =
            msg.trigger && msg.trigger !== "edit" ? msg.trigger : "close";
          void flushPush(msg.draftId, trig);
          return;
        }
        if (
          msg.type === "delete_remote" &&
          typeof msg.accountId === "string" &&
          msg.accountId &&
          typeof msg.gmailDraftId === "string" &&
          msg.gmailDraftId
        ) {
          void deleteRemoteDraft(msg.accountId, msg.gmailDraftId);
        }
      };
    } catch {
      channel = null;
    }
  }

  function postBroadcast(msg: DraftSyncBroadcastMessage): void {
    if (!channel || disposed) return;
    try {
      channel.postMessage(msg);
    } catch {
      // Ignore BroadcastChannel posting errors (e.g. closed channel).
    }
  }

  function getAccountSyncSetting(
    accountId: string,
  ): AccountDraftSyncSetting | undefined {
    return state?.accounts.find((acc) => acc.account_id === accountId);
  }

  function isAccountSyncEnabled(accountId: string): boolean {
    if (demoMode || disposed) return false;
    if (!state || !state.disclosure_shown) return false;
    const acc = getAccountSyncSetting(accountId);
    return Boolean(
      acc && acc.provider === "gmail" && acc.supported && acc.enabled,
    );
  }

  function canSyncDraft(
    record: ComposeLocalDraft | ReplyLocalDraft,
    accountId: string,
  ): boolean {
    if (!isAccountSyncEnabled(accountId)) return false;
    if (!isComposeRecord(record) && record.pendingAiReply === true) return false;
    if (record.gmailConflict) return false;
    if (isDraftRecordEmpty(record)) return false;
    if (estimateDraftEncodedBytes(record) > MAX_ENCODED_MESSAGE_BYTES) {
      return false;
    }
    return true;
  }

  function setStateInternal(next: DraftSyncState, broadcast: boolean): void {
    state = {
      disclosure_shown: Boolean(next.disclosure_shown),
      accounts: next.accounts.map((acc) => ({ ...acc })),
    };
    loaded = true;
    // Cancel pending timers for accounts that became disabled or unsupported.
    for (const acc of state.accounts) {
      if (!acc.supported || !acc.enabled) {
        cancelPendingForAccount(acc.account_id);
        authErrorsByAccount.delete(acc.account_id);
      }
    }
    emitSnapshot();
    if (broadcast) {
      postBroadcast({ type: "state_changed", state });
    }
  }

  function getOrCreateSlot(draftId: string): DraftPushSlot {
    let slot = pushSlots.get(draftId);
    if (!slot) {
      const parsed = parseDraftKeyAccountAndThread(draftId);
      slot = {
        accountId: parsed?.accountId ?? null,
        debounceTimer: null,
        throttleTimer: null,
        lastPushStartedAtMs: null,
        inFlight: false,
        inFlightPromise: null,
        pendingAfterFlight: false,
      };
      pushSlots.set(draftId, slot);
    }
    return slot;
  }

  function cancelPendingForDraft(draftId: string): void {
    const slot = pushSlots.get(draftId);
    if (!slot) return;
    if (slot.debounceTimer !== null) {
      clearTimeout(slot.debounceTimer);
      slot.debounceTimer = null;
    }
    if (slot.throttleTimer !== null) {
      clearTimeout(slot.throttleTimer);
      slot.throttleTimer = null;
    }
    slot.pendingAfterFlight = false;
  }

  function cancelPendingForAccount(accountId: string): void {
    for (const [draftId, slot] of pushSlots.entries()) {
      const parsed = parseDraftKeyAccountAndThread(draftId);
      const slotAccount = slot.accountId ?? parsed?.accountId ?? null;
      if (slotAccount === accountId) {
        cancelPendingForDraft(draftId);
      }
    }
  }

  function scheduleThrottledPush(draftId: string, slot: DraftPushSlot): void {
    if (disposed || slot.throttleTimer !== null) return;
    const nowMs = Date.now();
    const waitMs =
      slot.lastPushStartedAtMs === null
        ? 0
        : Math.max(0, slot.lastPushStartedAtMs + minPushIntervalMs - nowMs);
    slot.throttleTimer = setTimeout(() => {
      slot.throttleTimer = null;
      void attemptPush(draftId);
    }, waitMs);
  }

  async function waitForInFlightPush(
    draftId: string,
    timeoutMs = 5000,
  ): Promise<void> {
    const slot = pushSlots.get(draftId);
    if (!slot?.inFlight || !slot.inFlightPromise) return;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    await Promise.race([
      slot.inFlightPromise.catch(() => {}),
      new Promise<void>((resolve) => {
        timeoutId = setTimeout(resolve, timeoutMs);
      }),
    ]);
    if (timeoutId !== null) clearTimeout(timeoutId);
  }

  async function waitForInFlightPushesForAccount(
    accountId: string,
  ): Promise<void> {
    while (!disposed) {
      const active: Promise<void>[] = [];
      for (const [draftId, slot] of pushSlots.entries()) {
        const slotAccount =
          slot.accountId ??
          parseDraftKeyAccountAndThread(draftId)?.accountId ??
          null;
        if (slotAccount === accountId && slot.inFlight && slot.inFlightPromise) {
          active.push(slot.inFlightPromise);
        }
      }
      if (active.length === 0) break;
      await Promise.allSettled(active);
    }
  }

  function attemptPush(draftId: string): Promise<void> {
    if (disposed || demoMode) return Promise.resolve();
    const slot = getOrCreateSlot(draftId);
    if (slot.inFlight) {
      slot.pendingAfterFlight = true;
      return slot.inFlightPromise ?? Promise.resolve();
    }
    const nowMs = Date.now();
    if (
      slot.lastPushStartedAtMs !== null &&
      nowMs - slot.lastPushStartedAtMs < minPushIntervalMs
    ) {
      scheduleThrottledPush(draftId, slot);
      return Promise.resolve();
    }

    // Acquire single-flight ownership synchronously before awaiting IndexedDB
    // so concurrent push triggers for an unlinked draft never issue two creates.
    slot.inFlight = true;
    slot.pendingAfterFlight = false;

    let runPromise: Promise<void> | null = null;
    runPromise = (async () => {
      try {
        const record = await readLocalDraft<ComposeLocalDraft | ReplyLocalDraft>(
          draftId,
        ).catch(() => undefined);
        if (!record || disposed) return;

        const keyParts = parseDraftKeyAccountAndThread(draftId);
        if (keyParts && keyParts.scope === "demo") return;
        const accountId =
          keyParts?.accountId ||
          (isComposeRecord(record) ? record.accountId : (record.accountId ?? ""));
        slot.accountId = accountId || null;

        // Strict gating: never push before disclosure, for IMAP, or when disabled (AC 84, 108, 113).
        if (!accountId || !isAccountSyncEnabled(accountId)) return;

        // Strict exclusions: pending AI replies (AC 82), unresolved conflicts (AC 77), empty shells.
        if (!isComposeRecord(record) && record.pendingAiReply === true) return;
        if (record.gmailConflict) return;
        if (isDraftRecordEmpty(record)) return;

        // Skip no-op push if draft is already synced & clean.
        if (
          record.gmailDraftId &&
          record.localDirtySinceSync === false &&
          record.syncStatus === "synced"
        ) {
          return;
        }

        // 25 MB limit check (AC 79): mark locally as too_large with 0 network pushes.
        if (estimateDraftEncodedBytes(record) > MAX_ENCODED_MESSAGE_BYTES) {
          await patchLocalDraftSyncState(draftId, {
            syncStatus: "too_large",
            syncError: TOO_LARGE_TO_SYNC_LABEL,
          }).catch(() => {});
          return;
        }

        // Offline local-first (AC 83): keep dirty, mark offline, 0 network calls.
        if (!isOnline()) {
          await patchLocalDraftSyncState(draftId, {
            syncStatus: "offline",
            syncError: null,
            localDirtySinceSync: true,
          }).catch(() => {});
          return;
        }

        const pushedHash = computeNormalizedDraftContentHash(record);
        const req = buildPushRequest(
          draftId,
          accountId,
          keyParts?.threadId ?? null,
          record,
        );

        slot.lastPushStartedAtMs = Date.now();

        const result = await api.pushGmailDraft(req);
        if (disposed) return;

        if (result.ok && !result.skipped) {
          if (authErrorsByAccount.delete(accountId)) {
            emitSnapshot();
          }
          await patchLocalDraftSyncState(
            draftId,
            {
              gmailDraftId: result.gmail_draft_id ?? record.gmailDraftId ?? null,
              lastSyncedGmailMessageId: result.gmail_message_id ?? null,
              lastSyncedAtMs: result.synced_at_ms ?? Date.now(),
              lastSyncedContentHash: pushedHash,
              localDirtySinceSync: false,
              syncStatus: "synced",
              syncError: null,
            },
            { expectedContentHash: pushedHash },
          ).catch(() => {});

          // If user edited while push was in flight, ensure a trailing push runs after the 3s cap.
          const latest = await readLocalDraft<ComposeLocalDraft | ReplyLocalDraft>(
            draftId,
          ).catch(() => undefined);
          if (latest && latest.localDirtySinceSync === true) {
            slot.pendingAfterFlight = true;
          }
        } else if (!result.skipped) {
          switch (result.error_code) {
            case "too_large":
              await patchLocalDraftSyncState(draftId, {
                syncStatus: "too_large",
                syncError: TOO_LARGE_TO_SYNC_LABEL,
              }).catch(() => {});
              break;
            case "offline":
              await patchLocalDraftSyncState(draftId, {
                syncStatus: "offline",
                syncError: null,
                localDirtySinceSync: true,
              }).catch(() => {});
              break;
            case "auth_error": {
              const msg =
                result.error_message?.trim() || "Sign in again to sync drafts.";
              authErrorsByAccount.set(accountId, msg);
              emitSnapshot();
              await patchLocalDraftSyncState(draftId, {
                syncStatus: "auth_error",
                syncError: msg,
                localDirtySinceSync: true,
              }).catch(() => {});
              break;
            }
            default:
              await patchLocalDraftSyncState(draftId, {
                syncStatus: "error",
                syncError:
                  result.error_message?.trim() ||
                  "Couldn't sync draft to Gmail.",
                localDirtySinceSync: true,
              }).catch(() => {});
              break;
          }
        }
      } catch (err) {
        if (!disposed) {
          const offline = !isOnline() || isLikelyOfflineError(err);
          await patchLocalDraftSyncState(draftId, {
            syncStatus: offline ? "offline" : "error",
            syncError: offline
              ? null
              : err instanceof Error
                ? err.message
                : "Couldn't sync draft to Gmail.",
            localDirtySinceSync: true,
          }).catch(() => {});
        }
      } finally {
        slot.inFlight = false;
        if (slot.inFlightPromise === runPromise) {
          slot.inFlightPromise = null;
        }
        if (!disposed && slot.pendingAfterFlight) {
          slot.pendingAfterFlight = false;
          scheduleThrottledPush(draftId, slot);
        }
      }
    })();

    if (slot.inFlight) {
      slot.inFlightPromise = runPromise;
    }
    return runPromise;
  }

  function schedulePush(
    draftId: string,
    trigger: DraftPushTrigger = "edit",
  ): void {
    if (disposed || demoMode || !draftId) return;
    const keyParts = parseDraftKeyAccountAndThread(draftId);
    if (keyParts) {
      if (keyParts.scope === "demo") return;
      if (!isAccountSyncEnabled(keyParts.accountId)) return;
    }

    const slot = getOrCreateSlot(draftId);
    if (trigger === "edit") {
      if (slot.debounceTimer !== null) {
        clearTimeout(slot.debounceTimer);
      }
      slot.debounceTimer = setTimeout(() => {
        slot.debounceTimer = null;
        void attemptPush(draftId);
      }, debounceMs);
      return;
    }

    if (slot.debounceTimer !== null) {
      clearTimeout(slot.debounceTimer);
      slot.debounceTimer = null;
    }
    void attemptPush(draftId);
  }

  async function flushPush(
    draftId: string,
    trigger: Exclude<DraftPushTrigger, "edit"> = "save_now",
  ): Promise<void> {
    if (disposed || demoMode || !draftId) return;
    const keyParts = parseDraftKeyAccountAndThread(draftId);
    if (keyParts) {
      if (keyParts.scope === "demo") return;
      if (!isAccountSyncEnabled(keyParts.accountId)) return;
    }
    const slot = getOrCreateSlot(draftId);
    if (slot.debounceTimer !== null) {
      clearTimeout(slot.debounceTimer);
      slot.debounceTimer = null;
    }
    // `trigger` kept for callers/diagnostics; immediate push obeys hard 3s throttle.
    void trigger;
    await attemptPush(draftId);
  }

  /**
   * Hands off a final close-time push to the surviving main window via `BroadcastChannel`
   * (preserving any remaining 3s throttle window) so tearing down a pop-out webview never
   * drops unawaited IPC or throttle timers. Falls back to awaiting `flushPush` directly when
   * no `BroadcastChannel` is open.
   */
  async function flushPushOnWindowClose(draftId: string): Promise<void> {
    if (disposed || demoMode || !draftId) return;
    const keyParts = parseDraftKeyAccountAndThread(draftId);
    if (keyParts) {
      if (keyParts.scope === "demo") return;
      if (!isAccountSyncEnabled(keyParts.accountId)) return;
    }
    const slot = pushSlots.get(draftId);
    // If this window already has a push in flight (e.g. creating a new Gmail draft),
    // wait briefly for it to persist `gmailDraftId` before handing off to the main window
    // so the main window never issues a duplicate `drafts.create`.
    if (slot?.inFlight && slot.inFlightPromise) {
      await waitForInFlightPush(draftId, 5000);
      if (disposed) return;
      const latest = await readLocalDraft<ComposeLocalDraft | ReplyLocalDraft>(
        draftId,
      ).catch(() => undefined);
      if (disposed) return;
      if (
        latest &&
        latest.gmailDraftId &&
        latest.localDirtySinceSync === false &&
        latest.syncStatus === "synced"
      ) {
        cancelPendingForDraft(draftId);
        return;
      }
    }
    const remainingThrottleMs =
      slot?.lastPushStartedAtMs != null
        ? Math.max(0, slot.lastPushStartedAtMs + minPushIntervalMs - Date.now())
        : 0;
    cancelPendingForDraft(draftId);

    if (channel) {
      postBroadcast({
        type: "flush_push",
        draftId,
        trigger: "close",
        ...(remainingThrottleMs > 0 ? { minDelayMs: remainingThrottleMs } : {}),
      });
      return;
    }
    await flushPush(draftId, "close");
  }

  async function pushDirtyDraftsForAccount(
    accountId: string,
    trigger: DraftPushTrigger = "disclosure",
  ): Promise<void> {
    if (!isAccountSyncEnabled(accountId) || !isOnline()) return;
    const records = await listAccountLocalDraftRecords(accountId, {
      demo: demoMode,
    }).catch(() => []);
    const tasks: Promise<void>[] = [];
    for (const entry of records) {
      if (!canSyncDraft(entry.value, accountId)) continue;
      const needsPush =
        !entry.value.gmailDraftId ||
        entry.value.localDirtySinceSync !== false ||
        entry.value.syncStatus === "offline" ||
        entry.value.syncStatus === "error";
      if (!needsPush) continue;
      if (trigger === "edit") {
        schedulePush(entry.id, "edit");
      } else {
        tasks.push(flushPush(entry.id, trigger));
      }
    }
    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
  }

  async function adoptRemoteAttachments(
    accountId: string,
    targetDraftId: string,
    sourceStorageDraftId: string,
    remoteAttachments: DraftAttachmentMeta[],
    releaseExistingFirst: boolean,
  ): Promise<void> {
    if (!sourceStorageDraftId || sourceStorageDraftId === targetDraftId) return;
    if (releaseExistingFirst && api.releaseDraftAttachments) {
      await api
        .releaseDraftAttachments(accountId, targetDraftId)
        .catch(() => 0);
    }
    if (remoteAttachments.length > 0 && api.cloneDraftAttachments) {
      const cloned = await api
        .cloneDraftAttachments(accountId, sourceStorageDraftId, targetDraftId)
        .catch(() => [] as DraftAttachmentItem[]);
      if (cloned.length > 0) {
        await remapClonedDraftAttachments(
          targetDraftId,
          remoteAttachments,
          cloned,
        ).catch(() => false);
      }
    }
    if (api.releaseDraftAttachments) {
      await api
        .releaseDraftAttachments(accountId, sourceStorageDraftId)
        .catch(() => 0);
    }
  }

  async function pullAccountInternal(
    accountId: string,
  ): Promise<PullAccountSummary | null> {
    const summary: PullAccountSummary = {
      accountId,
      ok: false,
      skipped: false,
      inserted: 0,
      updated: 0,
      conflicts: 0,
      resolvedSilently: 0,
      linkedExisting: 0,
      deletedLocally: 0,
      reuploadQueued: 0,
    };

    // Wait for any in-flight pushes on this account to finish persisting `gmailDraftId`
    // before snapshotting `knownDraftMessageIds` and pulling from Gmail.
    await waitForInFlightPushesForAccount(accountId);
    if (disposed) return null;

    // Prune any pre-existing duplicate local rows that share the same `gmailDraftId`.
    const prePrunedIds = await deduplicateAccountGmailDrafts(accountId, {
      demo: demoMode,
    }).catch(() => [] as string[]);
    if (prePrunedIds.length > 0 && api.releaseDraftAttachments) {
      for (const dupId of prePrunedIds) {
        await api.releaseDraftAttachments(accountId, dupId).catch(() => 0);
      }
    }

    const initialRecords = await listAccountLocalDraftRecords(accountId, {
      demo: demoMode,
    }).catch(() => []);

    const knownDraftMessageIds: Record<string, string> = {};
    const initialGmailIds = new Set<string>();
    for (const entry of initialRecords) {
      if (entry.value.gmailDraftId) {
        initialGmailIds.add(entry.value.gmailDraftId);
      }
      if (entry.value.gmailDraftId && entry.value.lastSyncedGmailMessageId) {
        knownDraftMessageIds[entry.value.gmailDraftId] =
          entry.value.lastSyncedGmailMessageId;
      }
    }

    let result: PullGmailDraftsResult;
    try {
      result = await api.pullGmailDrafts({
        account_id: accountId,
        known_draft_message_ids: knownDraftMessageIds,
      });
    } catch (err) {
      summary.errorCode = isLikelyOfflineError(err) ? "offline" : "error";
      summary.errorMessage =
        err instanceof Error ? err.message : "Couldn't pull Gmail drafts.";
      return summary;
    }

    if (disposed) return null;

    if (!result.ok) {
      summary.skipped = Boolean(result.skipped);
      summary.errorCode = result.error_code ?? null;
      summary.errorMessage = result.error_message ?? null;
      if (result.error_code === "auth_error") {
        authErrorsByAccount.set(
          accountId,
          result.error_message?.trim() || "Sign in again to sync drafts.",
        );
        emitSnapshot();
      }
      return summary;
    }

    if (authErrorsByAccount.delete(accountId)) {
      emitSnapshot();
    }
    summary.ok = true;

    // Resolve local attachment SHA-256s if any pulled draft has attachments and
    // local drafts also have attachments (enables exact SHA-256 comparison for AC 78 / AC 109).
    const localAttachmentSha256ByDraftId: Record<
      string,
      Record<string, string>
    > = {};
    const anyPulledHasAttachments = result.updated_drafts.some(
      (d) => (d.attachments?.length ?? 0) > 0,
    );
    if (anyPulledHasAttachments && api.listDraftAttachments) {
      const candidates = initialRecords.filter(
        (entry) => (entry.value.attachments?.length ?? 0) > 0,
      );
      await Promise.all(
        candidates.map(async (entry) => {
          const items = await api
            .listDraftAttachments!(accountId, entry.id)
            .catch(() => [] as DraftAttachmentItem[]);
          if (items.length > 0) {
            const map: Record<string, string> = {};
            for (const item of items) {
              if (item.id && item.sha256) map[item.id] = item.sha256;
            }
            localAttachmentSha256ByDraftId[entry.id] = map;
          }
        }),
      );
    }

    // If any push started while `pullGmailDrafts` was over the network, wait for it
    // to persist its `gmailDraftId` before reconciling pulled drafts.
    await waitForInFlightPushesForAccount(accountId);
    if (disposed) return null;

    // Reconcile each changed or new remote draft.
    for (const pulled of result.updated_drafts) {
      const outcome = await upsertPulledGmailDraft(accountId, pulled, {
        demo: demoMode,
        localAttachmentSha256ByDraftId,
      });

      if (outcome.action === "inserted") summary.inserted += 1;
      else if (outcome.action === "updated") summary.updated += 1;
      else if (outcome.action === "conflict") summary.conflicts += 1;
      else if (outcome.action === "resolved_silently") {
        summary.resolvedSilently += 1;
      } else if (outcome.action === "linked_existing") {
        summary.linkedExisting += 1;
      }

      if (
        outcome.removedDuplicateDraftIds &&
        outcome.removedDuplicateDraftIds.length > 0 &&
        api.releaseDraftAttachments
      ) {
        for (const dupId of outcome.removedDuplicateDraftIds) {
          await api.releaseDraftAttachments(accountId, dupId).catch(() => 0);
        }
      }

      if (outcome.adoptStorageDraftId) {
        await adoptRemoteAttachments(
          accountId,
          outcome.draftId,
          outcome.adoptStorageDraftId,
          outcome.remoteAttachments ?? [],
          Boolean(outcome.replacedLocalAttachments),
        );
      } else if (
        outcome.releaseStorageDraftId &&
        api.releaseDraftAttachments
      ) {
        await api
          .releaseDraftAttachments(accountId, outcome.releaseStorageDraftId)
          .catch(() => 0);
      }
    }

    // Reconcile drafts deleted in Gmail (AC 112).
    const remoteIdSet = new Set(result.remote_draft_ids);
    const currentRecords = await listAccountLocalDraftRecords(accountId, {
      demo: demoMode,
    }).catch(() => []);
    for (const entry of currentRecords) {
      const linkedGmailId = entry.value.gmailDraftId;
      if (!linkedGmailId || remoteIdSet.has(linkedGmailId)) continue;
      // Ignore drafts whose `gmailDraftId` was not yet present when this pull's
      // `remote_draft_ids` snapshot was taken (e.g. created/recreated while the
      // pull was in flight, or in another window).
      if (!initialGmailIds.has(linkedGmailId)) continue;
      // Do not treat a draft with an active push in flight as deleted remotely.
      if (pushSlots.get(entry.id)?.inFlight) continue;

      const delOutcome = await removeDraftDeletedInGmail(entry.id);
      if (delOutcome.deletedSnapshot) {
        cancelPendingForDraft(entry.id);
        summary.deletedLocally += 1;
        for (const listener of deletedInGmailListeners) {
          try {
            listener(delOutcome.deletedSnapshot, accountId);
          } catch {
            // Isolate listener errors.
          }
        }
      } else if (delOutcome.shouldReupload) {
        summary.reuploadQueued += 1;
        schedulePush(entry.id, "restore");
      }
    }

    return summary;
  }

  async function pullAccount(
    accountId: string,
    reason: DraftPullReason = "manual",
  ): Promise<PullAccountSummary | null> {
    if (!isAccountSyncEnabled(accountId) || !isOnline()) return null;

    if (reason === "focus") {
      const last = lastFocusPullAt.get(accountId) ?? 0;
      const nowMs = Date.now();
      if (last > 0 && nowMs - last < focusPullCooldownMs) {
        return null;
      }
      lastFocusPullAt.set(accountId, nowMs);
    }

    const existingFlight = inFlightPulls.get(accountId);
    if (existingFlight) {
      return existingFlight;
    }

    pullingAccounts.add(accountId);
    emitSnapshot();

    const promise = pullAccountInternal(accountId).finally(() => {
      inFlightPulls.delete(accountId);
      pullingAccounts.delete(accountId);
      if (!disposed) emitSnapshot();
    });
    inFlightPulls.set(accountId, promise);
    return promise;
  }

  async function pullAllEnabledAccounts(
    reason: DraftPullReason = "manual",
  ): Promise<void> {
    if (demoMode || disposed || !state || !state.disclosure_shown) return;
    const eligibleAccounts = state.accounts.filter(
      (acc) => acc.provider === "gmail" && acc.supported && acc.enabled,
    );
    if (eligibleAccounts.length === 0) return;
    await Promise.all(
      eligibleAccounts.map((acc) => pullAccount(acc.account_id, reason)),
    );
  }

  async function onDisclosureCompleted(): Promise<void> {
    if (demoMode || disposed || !state || !state.disclosure_shown) return;
    const eligibleAccounts = state.accounts.filter(
      (acc) => acc.provider === "gmail" && acc.supported && acc.enabled,
    );
    // Pull first for AC 109 first-sync deduplication, then push remaining dirty/unlinked drafts.
    await Promise.all(
      eligibleAccounts.map(async (acc) => {
        await pullAccount(acc.account_id, "disclosure");
        await pushDirtyDraftsForAccount(acc.account_id, "disclosure");
      }),
    );
  }

  async function onOnline(): Promise<void> {
    if (demoMode || disposed || !state || !state.disclosure_shown) return;
    const eligibleAccounts = state.accounts.filter(
      (acc) => acc.provider === "gmail" && acc.supported && acc.enabled,
    );
    await Promise.all(
      eligibleAccounts.map(async (acc) => {
        await pushDirtyDraftsForAccount(acc.account_id, "online");
        await pullAccount(acc.account_id, "online");
      }),
    );
  }

  async function refreshState(): Promise<DraftSyncState | null> {
    if (disposed) return null;
    try {
      const next = await api.getDraftSyncState();
      if (!disposed) {
        setStateInternal(next, false);
      }
      return next;
    } catch {
      return state;
    }
  }

  async function completeDisclosure(
    accountOverrides: AccountDraftSyncOverride[],
  ): Promise<DraftSyncState> {
    const next = await api.completeDraftSyncDisclosure(accountOverrides);
    setStateInternal(next, true);
    void onDisclosureCompleted();
    return next;
  }

  async function setAccountEnabled(
    accountId: string,
    enabled: boolean,
  ): Promise<DraftSyncState> {
    const next = await api.setAccountDraftSync(accountId, enabled);
    setStateInternal(next, true);
    if (!enabled) {
      cancelPendingForAccount(accountId);
    } else if (isAccountSyncEnabled(accountId)) {
      void pullAccount(accountId, "reenabled").then(() =>
        pushDirtyDraftsForAccount(accountId, "reenabled"),
      );
    }
    return next;
  }

  async function dismissAccountNotice(
    accountId: string,
  ): Promise<DraftSyncState> {
    const next = await api.dismissAccountDraftSyncNotice(accountId);
    setStateInternal(next, true);
    return next;
  }

  async function deleteRemoteDraft(
    accountId: string,
    gmailDraftId?: string | null,
  ): Promise<boolean> {
    const cleanId = gmailDraftId?.trim();
    if (!cleanId || !isAccountSyncEnabled(accountId) || !isOnline()) {
      return false;
    }
    try {
      return await api.deleteGmailDraft(accountId, cleanId);
    } catch {
      return false;
    }
  }

  /**
   * Hands off a remote Gmail draft deletion to the surviving main window via `BroadcastChannel`
   * when a pop-out composer discards a draft right before closing, falling back to awaiting
   * `deleteRemoteDraft` directly when no channel is available.
   */
  async function deleteRemoteDraftOnWindowClose(
    accountId: string,
    gmailDraftId?: string | null,
  ): Promise<boolean> {
    const cleanId = gmailDraftId?.trim();
    if (!cleanId || !isAccountSyncEnabled(accountId) || !isOnline()) {
      return false;
    }
    if (channel) {
      postBroadcast({
        type: "delete_remote",
        accountId,
        gmailDraftId: cleanId,
      });
      return true;
    }
    return deleteRemoteDraft(accountId, cleanId);
  }

  async function resolveGmailDraftConflict(
    draftId: string,
    choice: DraftConflictChoice,
  ): Promise<ResolveDraftConflictResult> {
    const resolved = await resolveDraftConflict(draftId, choice);
    const keyParts = parseDraftKeyAccountAndThread(draftId);
    const accountId = keyParts?.accountId ?? "";

    if (resolved.wasGmailConflict) {
      if (choice === "keep_this") {
        if (
          resolved.discardedRemoteStorageId &&
          accountId &&
          api.releaseDraftAttachments
        ) {
          await api
            .releaseDraftAttachments(
              accountId,
              resolved.discardedRemoteStorageId,
            )
            .catch(() => 0);
        }
        schedulePush(draftId, "conflict_resolved");
      } else if (choice === "keep_other") {
        if (resolved.adoptRemoteStorageId && accountId) {
          await adoptRemoteAttachments(
            accountId,
            draftId,
            resolved.adoptRemoteStorageId,
            resolved.remoteAttachments ?? [],
            true,
          );
        }
      } else if (choice === "keep_both") {
        if (
          resolved.copyId &&
          resolved.copyAdoptRemoteStorageId &&
          accountId
        ) {
          await adoptRemoteAttachments(
            accountId,
            resolved.copyId,
            resolved.copyAdoptRemoteStorageId,
            resolved.remoteAttachments ?? [],
            false,
          );
        }
        schedulePush(draftId, "conflict_resolved");
      }
    }

    return resolved;
  }

  async function restoreDeletedDraftAndSync(
    snapshot: DeletedDraftSnapshot,
  ): Promise<boolean> {
    const ok = await restoreDeletedGmailDraft(snapshot);
    if (ok) {
      schedulePush(snapshot.id, "restore");
    }
    return ok;
  }

  function dispose(): void {
    disposed = true;
    for (const draftId of pushSlots.keys()) {
      cancelPendingForDraft(draftId);
    }
    pushSlots.clear();
    inFlightPulls.clear();
    pullingAccounts.clear();
    stateListeners.clear();
    deletedInGmailListeners.clear();
    if (channel) {
      try {
        channel.close();
      } catch {
        // Ignore close errors.
      }
      channel = null;
    }
  }

  return {
    getSnapshot: () => cachedSnapshot,
    subscribe: (listener) => {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },
    subscribeDeletedInGmail: (listener) => {
      deletedInGmailListeners.add(listener);
      return () => {
        deletedInGmailListeners.delete(listener);
      };
    },
    setDemoMode: (nextDemo) => {
      if (demoMode === nextDemo) return;
      demoMode = nextDemo;
      if (demoMode) {
        for (const draftId of pushSlots.keys()) {
          cancelPendingForDraft(draftId);
        }
      }
      emitSnapshot();
    },
    setState: (next) => setStateInternal(next, false),
    refreshState,
    completeDisclosure,
    setAccountEnabled,
    dismissAccountNotice,
    getAccountSyncSetting,
    isAccountSyncEnabled,
    canSyncDraft,
    schedulePush,
    flushPush,
    flushPushOnWindowClose,
    pushDirtyDraftsForAccount,
    pullAccount,
    pullAllEnabledAccounts,
    pullAllEligible: pullAllEnabledAccounts,
    onDisclosureCompleted,
    onOnline,
    deleteRemoteDraft,
    deleteRemoteDraftOnWindowClose,
    resolveGmailDraftConflict,
    restoreDeletedDraftAndSync,
    cancelPendingForDraft,
    cancelPendingForAccount,
    waitForInFlightPush,
    dispose,
  };
}

/** Shared default draft sync manager backed by `hearthApi`. */
export const draftSyncManager = createDraftSyncManager();

/** React hook subscribing to live `DraftSyncState`, auth errors, and pulling accounts. */
export function useDraftSyncState(
  manager: DraftSyncManager = draftSyncManager,
): DraftSyncManagerSnapshot {
  return useSyncExternalStore(
    manager.subscribe,
    manager.getSnapshot,
    manager.getSnapshot,
  );
}
