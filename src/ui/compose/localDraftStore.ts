import { useEffect, useRef, useState } from "react";
import type {
  DraftAttachmentItem,
  DraftTone,
  UndoQueuedSendResult,
} from "../../contracts/types";
import {
  draftAttachmentItemToMeta,
  isValidDraftAttachmentMeta,
  rewriteCidImagesToDraftAttrs,
  sanitizeDraftAttachmentMeta,
  type DraftAttachmentMeta,
} from "./attachmentTypes";
import { extractQuotedForwardFromHtml } from "./composeHtml";
import {
  DEFAULT_DRAFT_TONE,
  formatEmailAddresses,
  type ReplyMode,
} from "./helpers";
import {
  clearIdempotencyKey,
  generateIdempotencyKey,
  persistIdempotencyKey,
} from "./sendSafety";

export type { DraftAttachmentMeta };

export type DraftOrigin = "ai-drafted" | "ai-assisted" | "hand-written";
export type DraftSaveStatus = "idle" | "saving" | "saved" | "error";

export interface DraftConflictSnapshot {
  updatedAt: number;
  bodyText: string;
  bodyHtml?: string;
  sourceLabel?: string;
}

/** Persisted compose modal draft record (backward-compatible; no IDB schema bump). */
export interface ComposeLocalDraft {
  accountId: string;
  toRaw: string;
  ccRaw: string;
  bccRaw: string;
  subject: string;
  bodyText: string;
  bodyHtml?: string;
  quotedForwardHeader?: string;
  quotedForwardHtml?: string;
  tone: DraftTone;
  instruction: string;
  updatedAt?: number;
  origin?: DraftOrigin;
  aiLabel?: string;
  conflictSnapshot?: DraftConflictSnapshot;
  mailtoNotice?: string;
  sendFailureNotice?: string;
  attachments?: DraftAttachmentMeta[];
}

/** Persisted reply/reply-all/forward draft record (backward-compatible; no IDB schema bump). */
export interface ReplyLocalDraft {
  body: string;
  bodyHtml?: string;
  quotedForwardHeader?: string;
  quotedForwardHtml?: string;
  to: string;
  cc: string;
  bcc: string;
  mode: ReplyMode;
  tone: DraftTone;
  instruction: string;
  accountId?: string;
  messageId?: string;
  subject?: string;
  pendingAiReply?: boolean;
  quotedReplyExpanded?: boolean;
  updatedAt?: number;
  origin?: DraftOrigin;
  aiLabel?: string;
  conflictSnapshot?: DraftConflictSnapshot;
  sendFailureNotice?: string;
  attachments?: DraftAttachmentMeta[];
}

export interface LocalDraftListEntry {
  id: string;
  accountId: string;
  kind: "compose" | "reply";
  threadId: string | null;
  subject: string;
  toRaw: string;
  ccRaw: string;
  bccRaw: string;
  bodyText: string;
  bodyHtml?: string;
  snippet: string;
  updatedAt: number;
  origin: DraftOrigin;
  aiLabel?: string;
  pendingAiReply: boolean;
  replyMode?: ReplyMode;
  hasConflict: boolean;
  conflictSnapshot?: DraftConflictSnapshot;
  attachments?: DraftAttachmentMeta[];
  attachmentCount?: number;
  hasAttachments?: boolean;
  sendFailureNotice?: string;
}

export interface DeletedDraftSnapshot {
  id: string;
  value: ComposeLocalDraft | ReplyLocalDraft;
}

export type DraftConflictChoice = "keep_this" | "keep_other" | "keep_both";

export const LOCAL_DRAFTS_CHANGED_EVENT = "hearth-local-drafts-changed";

const localDraftListeners = new Set<() => void>();

export function notifyLocalDraftsChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(LOCAL_DRAFTS_CHANGED_EVENT));
    return;
  }
  for (const listener of localDraftListeners) {
    try {
      listener();
    } catch {
      // Isolate listener errors.
    }
  }
}

export function subscribeLocalDraftsChanged(listener: () => void): () => void {
  if (typeof window !== "undefined") {
    const handler = () => listener();
    window.addEventListener(LOCAL_DRAFTS_CHANGED_EVENT, handler);
    return () => {
      window.removeEventListener(LOCAL_DRAFTS_CHANGED_EVENT, handler);
    };
  }
  localDraftListeners.add(listener);
  return () => {
    localDraftListeners.delete(listener);
  };
}

/**
 * Resolves a restored local draft's body fields, opening legacy drafts
 * (saved without `bodyHtml`) cleanly as plain text while preserving rich
 * formatting and quoted forward HTML when present.
 */
export function resolveDraftBody(draft: {
  body?: string;
  bodyText?: string;
  bodyHtml?: string;
  quotedForwardHeader?: string;
  quotedForwardHtml?: string;
}): {
  plainText: string;
  bodyHtml?: string;
  quotedForward?: { headerText: string; bodyHtml: string };
} {
  const plainText = draft.bodyText ?? draft.body ?? "";
  const bodyHtml =
    typeof draft.bodyHtml === "string" && draft.bodyHtml.trim().length > 0
      ? draft.bodyHtml
      : undefined;
  const quotedForward =
    typeof draft.quotedForwardHtml === "string" &&
    draft.quotedForwardHtml.trim().length > 0 &&
    typeof draft.quotedForwardHeader === "string" &&
    draft.quotedForwardHeader.trim().length > 0
      ? { headerText: draft.quotedForwardHeader, bodyHtml: draft.quotedForwardHtml }
      : undefined;
  return {
    plainText,
    ...(bodyHtml !== undefined ? { bodyHtml } : {}),
    ...(quotedForward !== undefined ? { quotedForward } : {}),
  };
}

/** Stable across windows, accounts, threads and demo/live data. */
export function localDraftId(demo: boolean, accountId: string, threadId?: string): string {
  return JSON.stringify([demo ? "demo" : "live", accountId, threadId === undefined ? "compose" : "reply", threadId ?? null]);
}

export function newComposeId(accountId: string) {
  return JSON.stringify(["live", accountId, "compose", crypto.randomUUID()]);
}

export function draftIdForAccount(id: string, accountId: string): string {
  const parts: unknown = JSON.parse(id);
  if (!Array.isArray(parts) || parts.length !== 4 || parts[2] !== "compose") throw new Error("Invalid compose draft ID.");
  return JSON.stringify([parts[0], accountId, parts[2], parts[3]]);
}

export const DRAFT_LOAD_TIMEOUT_MS = 2500;
export const IDB_TRANSACTION_TIMEOUT_MS = 2500;

class DraftStorageTimeoutError extends Error {
  constructor(message = "Local draft storage timed out.") {
    super(message);
    this.name = "DraftStorageTimeoutError";
  }
}

let queue: Promise<unknown> = Promise.resolve();
function enqueue<T>(action: () => Promise<T>): Promise<T> {
  const next = queue.catch(() => {}).then(action);
  queue = next;
  return next;
}
function database(timeoutMs = IDB_TRANSACTION_TIMEOUT_MS): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) {
      reject(new Error("Local draft storage is unavailable."));
      return;
    }
    let settled = false;
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            if (settled) return;
            settled = true;
            reject(new DraftStorageTimeoutError("Local draft storage timed out."));
          }, timeoutMs)
        : null;
    const finish = (cb: () => void) => {
      if (settled) return false;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      cb();
      return true;
    };
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open("hearth-local-drafts", 1);
    } catch {
      finish(() => reject(new Error("Local draft storage is unavailable.")));
      return;
    }
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains("drafts")) {
        request.result.createObjectStore("drafts");
      }
    };
    request.onsuccess = () => {
      if (!finish(() => resolve(request.result))) {
        try {
          request.result.close();
        } catch {
          // Ignore close errors on connections that opened after timing out.
        }
      }
    };
    request.onerror = () => {
      finish(() => reject(new Error("Local draft storage is unavailable.")));
    };
    request.onblocked = () => {
      finish(() => reject(new Error("Local draft storage is blocked.")));
    };
  });
}
function transaction<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore, done: (value: T) => void) => void,
  timeoutMs = IDB_TRANSACTION_TIMEOUT_MS,
): Promise<T> {
  return enqueue(async () => {
    const db = await database(timeoutMs);
    try {
      return await new Promise<T>((resolve, reject) => {
        let settled = false;
        const tx = db.transaction("drafts", mode);
        let result: T;
        const timer =
          timeoutMs > 0
            ? setTimeout(() => {
                if (settled) return;
                settled = true;
                try {
                  tx.abort();
                } catch {
                  // Transaction may already be finished.
                }
                reject(new DraftStorageTimeoutError("Local draft storage timed out."));
              }, timeoutMs)
            : null;
        const finish = (cb: () => void) => {
          if (settled) return;
          settled = true;
          if (timer !== null) clearTimeout(timer);
          cb();
        };
        tx.oncomplete = () => finish(() => resolve(result));
        tx.onerror = tx.onabort = () =>
          finish(() => reject(new Error("Local draft storage failed.")));
        try {
          run(tx.objectStore("drafts"), (value) => {
            result = value;
          });
        } catch (err) {
          try {
            tx.abort();
          } catch {
            // Ignore abort errors.
          }
          finish(() =>
            reject(err instanceof Error ? err : new Error("Local draft storage failed.")),
          );
        }
      });
    } finally {
      db.close();
    }
  });
}
export const readLocalDraft = <T,>(
  id: string,
  options?: { timeoutMs?: number },
) =>
  transaction<T | undefined>(
    "readonly",
    (s, done) => {
      const r = s.get(id);
      r.onsuccess = () => done(r.result);
    },
    options?.timeoutMs,
  );
export const writeLocalDraft = async <T,>(id: string, value: T): Promise<void> => {
  await transaction<void>("readwrite", (s) => { s.put(value, id); });
  notifyLocalDraftsChanged();
};
export const deleteLocalDraft = async (id: string): Promise<void> => {
  await transaction<void>("readwrite", (s) => { s.delete(id); });
  notifyLocalDraftsChanged();
};

/** Deletes all unsent local drafts (and associated lease/send keys) belonging to `accountId`. */
export async function clearAccountLocalDrafts(accountId: string): Promise<void> {
  if (!globalThis.indexedDB || !accountId) return;
  await transaction<void>("readwrite", (s, done) => {
    const req = s.getAllKeys();
    req.onsuccess = () => {
      for (const rawKey of req.result) {
        if (typeof rawKey !== "string") continue;
        const payload = rawKey.startsWith("\u0000lease:")
          ? rawKey.slice("\u0000lease:".length)
          : rawKey.startsWith("\u0000send:")
            ? rawKey.slice("\u0000send:".length)
            : rawKey;
        try {
          const parts: unknown = JSON.parse(payload);
          if (Array.isArray(parts) && parts.length === 4 && parts[1] === accountId) {
            s.delete(rawKey);
          }
        } catch {
          // Ignore non-JSON keys
        }
      }
      done(undefined);
    };
  });
  notifyLocalDraftsChanged();
}

const leaseKey = (id: string) => `\u0000lease:${id}`;
const sendKey = (id: string) => `\u0000send:${id}`;
const LEASE_MS = 30000;
type Lease = { owner: string; expires: number };
const valid = (lease: Lease | undefined, owner: string) => lease?.owner === owner && lease.expires > Date.now();
const localActiveOwners = new Set<string>();
/** All lease checks and draft mutations happen in the same IndexedDB transaction. */
export function acquireDraft<T>(id: string, owner: string, timeoutMs = IDB_TRANSACTION_TIMEOUT_MS) {
  return transaction<{ acquired: boolean; value?: T; pendingSend?: boolean }>(
    "readwrite",
    (s, done) => {
      const lock = s.get(leaseKey(id));
      lock.onsuccess = () => {
        const lease = lock.result as Lease | undefined;
        if (lease && lease.expires > Date.now() && lease.owner !== owner) {
          done({ acquired: false });
          return;
        }
        const read = s.get(id);
        read.onsuccess = () => {
          const pending = s.get(sendKey(id));
          pending.onsuccess = () => {
            s.put({ owner, expires: Date.now() + LEASE_MS }, leaseKey(id));
            done({
              acquired: true,
              value: read.result,
              ...(pending.result ? { pendingSend: true } : {}),
            });
          };
        };
      };
    },
    timeoutMs,
  );
}
export async function mutateOwnedDraft<T>(id: string, owner: string, value: T | undefined, action: "write" | "delete" | "renew" | "release") {
  const ok = await transaction<boolean>("readwrite", (s, done) => {
    const r = s.get(leaseKey(id));
    r.onsuccess = () => {
      if (!valid(r.result as Lease | undefined, owner)) { done(false); return; }
      if (action === "release") s.delete(leaseKey(id));
      else {
        s.put({ owner, expires: Date.now() + LEASE_MS }, leaseKey(id));
        if (action === "write") s.put(value, id);
        if (action === "delete") { s.delete(id); s.delete(sendKey(id)); }
      }
      done(true);
    };
  });
  if (ok && (action === "write" || action === "delete")) {
    notifyLocalDraftsChanged();
  }
  return ok;
}
/** Persist the exact draft and the unresolved delivery together, under the lease. */
export async function beginOwnedSend<T>(id: string, owner: string, value: T) {
  const ok = await transaction<boolean>("readwrite", (s, done) => {
    const lock = s.get(leaseKey(id));
    lock.onsuccess = () => {
      if (!valid(lock.result, owner)) { done(false); return; }
      const pending = s.get(sendKey(id));
      pending.onsuccess = () => {
        if (pending.result) { done(false); return; }
        s.put(value, id);
        s.put(true, sendKey(id));
        s.put({ owner, expires: Date.now() + LEASE_MS }, leaseKey(id));
        done(true);
      };
    };
  });
  if (ok) notifyLocalDraftsChanged();
  return ok;
}
export function recoverOwnedSend(id: string, owner: string) {
  return transaction<boolean>("readwrite", (s, done) => {
    const lock = s.get(leaseKey(id));
    lock.onsuccess = () => {
      if (!valid(lock.result, owner)) { done(false); return; }
      s.delete(sendKey(id));
      done(true);
    };
  });
}
export async function migrateOwnedDraft<T>(source: string, destination: string, owner: string, value: T, persist: boolean) {
  const ok = await transaction<boolean>("readwrite", (s, done) => {
    const lock = s.get(leaseKey(source));
    lock.onsuccess = () => {
      if (!valid(lock.result as Lease | undefined, owner)) { done(false); return; }
      const targetLock = s.get(leaseKey(destination));
      targetLock.onsuccess = () => {
        const lease = targetLock.result as Lease | undefined;
        if (lease && lease.expires > Date.now() && lease.owner !== owner) { done(false); return; }
        const target = s.get(destination);
        target.onsuccess = () => {
          if (target.result !== undefined) { done(false); return; }
          if (persist) s.put(value, destination);
          s.delete(source); s.delete(leaseKey(source));
          s.put({ owner, expires: Date.now() + LEASE_MS }, leaseKey(destination));
          done(true);
        };
      };
    };
  });
  if (ok) notifyLocalDraftsChanged();
  return ok;
}

type DraftSession = {
  key: string | undefined;
  alive: boolean;
  active: boolean;
  closing: boolean;
  dismissed: boolean;
  acquired: boolean;
  released: boolean;
  preserveStoredValue: boolean;
  acquire: Promise<"acquired" | "not-acquired" | "error"> | null;
  migrate: Promise<boolean> | null;
};

export interface UseLocalDraftOptions {
  /** Whether this editor is currently open/active and should hold a lease. Defaults to true. */
  active?: boolean;
  /** Maximum time to wait for draft acquisition before reporting a retryable load error. */
  loadTimeoutMs?: number;
}

export interface ReleaseForCloseOptions {
  /**
   * When true (modal sheets), always invoke `onReady` to dismiss even if storage is stuck
   * or release fails, preventing an overlay from trapping the app.
   */
  dismissOnFailure?: boolean;
}

function withUpdatedAt<T>(value: T, now: number): T {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return { ...(value as Record<string, unknown>), updatedAt: now } as T;
  }
  return value;
}

export function useLocalDraft<T>(
  id: string | undefined,
  value: T,
  restore: (value: T) => void,
  initialContent = false,
  options?: UseLocalDraftOptions,
) {
  const isActive = options?.active ?? true;
  const loadTimeoutMs = options?.loadTimeoutMs ?? DRAFT_LOAD_TIMEOUT_MS;
  const [ready, setReady] = useState(!id || !isActive);
  const [owned, setOwned] = useState(!id);
  const [error, setError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [retrySeq, setRetrySeq] = useState(0);
  const [busy, setBusy] = useState(false);
  const [pendingSend, setPendingSend] = useState(false);
  const [saveStatus, setSaveStatus] = useState<DraftSaveStatus>("idle");
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(null);
  const [conflictDetected, setConflictDetected] = useState(false);
  const pendingRef = useRef(false);
  const busyRef = useRef(false);
  const latestValue = useRef(value);
  latestValue.current = value;
  const owner = useRef(`editor:${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}:${Math.random()}`}`).current;
  const currentId = useRef(id);
  const active = useRef(false);
  const session = useRef<DraftSession | null>(null);
  const usable = useRef(!id);
  const cleared = useRef(false);
  const baseline = useRef(JSON.stringify(value));
  const persisted = useRef(false);
  const initialContentRef = useRef(initialContent);
  const skipValue = useRef<string | null>(null);
  const restoreRef = useRef(restore); restoreRef.current = restore;
  useEffect(() => {
    if (!isActive) {
      const inactiveSession: DraftSession = {
        key: id,
        alive: true,
        active: false,
        closing: false,
        dismissed: false,
        acquired: false,
        released: true,
        preserveStoredValue: false,
        acquire: null,
        migrate: null,
      };
      session.current = inactiveSession;
      currentId.current = id;
      active.current = false;
      usable.current = false;
      busyRef.current = false;
      setBusy(false);
      setOwned(false);
      setError(null);
      setLoadFailed(false);
      setConflictDetected(false);
      setReady(true);
      return () => {
        inactiveSession.alive = false;
      };
    }

    const currentSession: DraftSession = {
      key: id,
      alive: true,
      active: true,
      closing: false,
      dismissed: false,
      acquired: !id,
      released: false,
      preserveStoredValue: false,
      acquire: null,
      migrate: null,
    };
    session.current = currentSession;
    currentId.current = id; active.current = true; usable.current = !id; cleared.current = false;
    busyRef.current = false; setBusy(false);
    pendingRef.current = false; setPendingSend(false);
    setSaveStatus("idle"); setLastSavedAt(null); setConflictDetected(false); setLoadFailed(false);
    baseline.current = JSON.stringify(latestValue.current); persisted.current = false;
    initialContentRef.current = initialContent; skipValue.current = null;
    if (!id) {
      setReady(true);
      setOwned(true);
      setError(null);
      return () => {
        currentSession.alive = false;
        active.current = false;
      };
    }
    setReady(false); setOwned(false); setError(null);

    let attemptSettled = false;
    let attemptTimedOut = false;
    let cleanedUp = false;
    let resolveAttempt!: (outcome: "acquired" | "not-acquired" | "error") => void;
    const attemptPromise = new Promise<"acquired" | "not-acquired" | "error">((resolve) => {
      resolveAttempt = resolve;
    });

    const releaseStaleLease = () => {
      const newerActiveFlow = Boolean(
        session.current &&
          session.current !== currentSession &&
          session.current.alive &&
          session.current.active &&
          session.current.key === id,
      );
      if (!newerActiveFlow) {
        localActiveOwners.delete(owner);
        void transaction<void>(
          "readwrite",
          (store) => {
            const req = store.get(leaseKey(id));
            req.onsuccess = () => {
              if ((req.result as Lease | undefined)?.owner === owner) {
                store.delete(leaseKey(id));
              }
            };
          },
          loadTimeoutMs,
        ).catch(() => {});
      }
    };

    const loadTimer =
      loadTimeoutMs > 0
        ? setTimeout(() => {
            if (attemptSettled) return;
            attemptSettled = true;
            attemptTimedOut = true;
            if (currentSession.acquire === attemptPromise) {
              currentSession.acquire = null;
            }
            if (currentSession.alive && !currentSession.closing) {
              setSaveStatus("error");
              setLoadFailed(true);
              setError("Couldn't open draft. Local draft storage took too long to respond.");
              setReady(true);
            }
            resolveAttempt("error");
          }, loadTimeoutMs)
        : null;

    void acquireDraft<T>(id, owner, loadTimeoutMs)
      .then((result) => {
        if (loadTimer !== null) clearTimeout(loadTimer);
        if (attemptSettled) {
          if (result.acquired && attemptTimedOut && !cleanedUp) {
            releaseStaleLease();
          }
          return;
        }
        attemptSettled = true;
        if (currentSession.acquire === attemptPromise) currentSession.acquire = null;
        if (!currentSession.alive) {
          if (result.acquired && !cleanedUp) {
            releaseStaleLease();
          }
          resolveAttempt(result.acquired ? "acquired" : "not-acquired");
          return;
        }
        if (!result.acquired) {
          if (!currentSession.closing) {
            setConflictDetected(true);
            setLoadFailed(false);
            setError("This draft is open in another window.");
            setReady(true);
          }
          resolveAttempt("not-acquired");
          return;
        }
        localActiveOwners.add(owner);
        currentSession.acquired = true;
        pendingRef.current = !!result.pendingSend;
        if (currentSession.closing) {
          // Closing was requested before acquire finished; keep any stored draft intact
          // and let releaseForClose flush initial content (if any) and delete the lease.
          if (result.value !== undefined) {
            currentSession.preserveStoredValue = true;
          }
          resolveAttempt("acquired");
          return;
        }
        setPendingSend(pendingRef.current);
        if (result.value !== undefined) {
          persisted.current = true;
          skipValue.current = baseline.current;
          baseline.current = JSON.stringify(result.value);
          const restoredUpdatedAt = (result.value as { updatedAt?: unknown })?.updatedAt;
          if (typeof restoredUpdatedAt === "number" && Number.isFinite(restoredUpdatedAt)) {
            setLastSavedAt(restoredUpdatedAt);
            setSaveStatus("saved");
          }
          restoreRef.current(result.value);
        }
        usable.current = true;
        setOwned(true);
        setConflictDetected(false);
        setLoadFailed(false);
        setError(null);
        setReady(true);
        resolveAttempt("acquired");
      })
      .catch((err) => {
        if (loadTimer !== null) clearTimeout(loadTimer);
        if (attemptSettled) return;
        attemptSettled = true;
        if (currentSession.acquire === attemptPromise) currentSession.acquire = null;
        if (currentSession.alive && !currentSession.closing) {
          setSaveStatus("error");
          setLoadFailed(true);
          setError(
            err instanceof DraftStorageTimeoutError
              ? "Couldn't open draft. Local draft storage took too long to respond."
              : "Couldn't open draft. Could not access local drafts. Changes cannot be saved.",
          );
          setReady(true);
        }
        resolveAttempt("error");
      });
    currentSession.acquire = attemptPromise;
    const timer = setInterval(() => {
      const key = currentId.current;
      if (!key || !usable.current) return;
      void mutateOwnedDraft(key, owner, undefined, "renew").then(ok => {
        if (!ok && active.current) {
          usable.current = false;
          currentSession.acquired = false;
          localActiveOwners.delete(owner);
          setOwned(false);
          setConflictDetected(true);
          setError("This draft is open in another window.");
        }
      }).catch(() => {
        if (active.current) {
          usable.current = false;
          currentSession.acquired = false;
          localActiveOwners.delete(owner);
          setOwned(false);
          setSaveStatus("error");
          setError("Could not access local drafts.");
        }
      });
    }, LEASE_MS / 3);
    return () => {
      cleanedUp = true;
      attemptSettled = true;
      if (loadTimer !== null) clearTimeout(loadTimer);
      resolveAttempt("error");
      currentSession.alive = false; active.current = false; usable.current = false; clearInterval(timer);
      localActiveOwners.delete(owner);
      if (!currentSession.released && (currentSession.acquired || currentSession.acquire)) {
        // Queue release immediately, but resolve the key after any pending migration.
        void transaction<void>("readwrite", (store) => {
          const key = currentSession.key;
          if (!key) return;
          const request = store.get(leaseKey(key));
          request.onsuccess = () => { if ((request.result as Lease | undefined)?.owner === owner) store.delete(leaseKey(key)); };
        }).catch(() => {});
      }
    };
  }, [id, owner, isActive, retrySeq, loadTimeoutMs]);
  useEffect(() => {
    const key = currentId.current;
    if (!key || !ready || !owned || !usable.current || cleared.current || busy || pendingRef.current) return;
    const encoded = JSON.stringify(value);
    if (skipValue.current === encoded) { skipValue.current = null; return; }
    skipValue.current = null;
    if (!persisted.current && !initialContentRef.current && encoded === baseline.current) return;
    persisted.current = true;
    const now = Date.now();
    const payload = withUpdatedAt(value, now);
    setSaveStatus("saving");
    void mutateOwnedDraft(key, owner, payload, "write").then(ok => {
      if (!active.current) return;
      if (!ok) {
        usable.current = false;
        if (session.current) session.current.acquired = false;
        localActiveOwners.delete(owner);
        setOwned(false);
        setConflictDetected(true);
        setSaveStatus("error");
        setError("This draft is open in another window.");
      } else {
        setLastSavedAt(now);
        setSaveStatus("saved");
      }
    }).catch(() => {
      if (active.current) {
        setSaveStatus("error");
        setError("Could not save this draft locally. Changes may be lost.");
      }
    });
  }, [id, ready, owned, busy, pendingSend, value, owner]);
  async function saveNow(): Promise<boolean> {
    if (!id) {
      const now = Date.now();
      setLastSavedAt(now);
      setSaveStatus("saved");
      return true;
    }
    const key = currentId.current;
    if (!key || !usable.current || cleared.current || busyRef.current || pendingRef.current) {
      return false;
    }
    const now = Date.now();
    const payload = withUpdatedAt(latestValue.current, now);
    if (active.current) setSaveStatus("saving");
    try {
      const ok = await mutateOwnedDraft(key, owner, payload, "write");
      if (!ok) {
        if (active.current) {
          usable.current = false;
          if (session.current) session.current.acquired = false;
          localActiveOwners.delete(owner);
          setOwned(false);
          setConflictDetected(true);
          setSaveStatus("error");
          setError("This draft is open in another window.");
        }
        return false;
      }
      persisted.current = true;
      if (active.current) {
        setLastSavedAt(now);
        setSaveStatus("saved");
        setError(null);
      }
      return true;
    } catch {
      if (active.current) {
        setSaveStatus("error");
        setError("Could not save this draft locally. Changes may be lost.");
      }
      return false;
    }
  }
  async function ensureOwned() {
    if (!id) return true;
    const key = currentId.current;
    if (!usable.current || !key) return false;
    try {
      if (await mutateOwnedDraft(key, owner, undefined, "renew")) return true;
    } catch { /* Fail closed if ownership cannot be verified. */ }
    usable.current = false;
    if (session.current) session.current.acquired = false;
    if (active.current) { setOwned(false); setError("Could not verify ownership of this draft."); }
    return false;
  }
  async function clear() {
    if (!id) { pendingRef.current = false; setPendingSend(false); return true; }
    if (!usable.current || !currentId.current) return false;
    cleared.current = true;
    try {
      const ok = await mutateOwnedDraft(currentId.current, owner, undefined, "delete");
      if (!ok) throw new Error();
      pendingRef.current = false; setPendingSend(false); setError(null); return true;
    } catch { cleared.current = false; setError("Could not remove the local draft. It may reappear later."); return false; }
  }
  async function beginSend() {
    if (pendingRef.current) return false;
    if (!id) { pendingRef.current = true; setPendingSend(true); return true; }
    if (!usable.current || !currentId.current) return false;
    try {
      if (!await beginOwnedSend(currentId.current, owner, value)) throw new Error();
      persisted.current = true; pendingRef.current = true; setPendingSend(true); return true;
    } catch {
      if (active.current) setError("Could not safely start sending. The draft was not sent.");
      return false;
    }
  }
  async function recoverSend() {
    if (!pendingRef.current) return true;
    try {
      if (id && (!usable.current || !currentId.current || !await recoverOwnedSend(currentId.current, owner))) throw new Error();
      pendingRef.current = false; setPendingSend(false); setError(null); return true;
    } catch { if (active.current) setError("Could not update the draft. Sending remains blocked."); return false; }
  }
  async function migrate(destination: string, nextValue: T) {
    const source = currentId.current;
    const migrationSession = session.current;
    if (!source) return true;
    if (!usable.current || busyRef.current || pendingRef.current || migrationSession?.closing) return false;
    if (source === destination) return true;
    busyRef.current = true;
    setBusy(true);
    try {
      const shouldPersist = persisted.current || initialContentRef.current || JSON.stringify(value) !== baseline.current;
      const move = migrateOwnedDraft(source, destination, owner, nextValue, shouldPersist).then(ok => {
        if (ok && migrationSession) {
          migrationSession.key = destination;
          if (migrationSession.alive) currentId.current = destination;
        }
        return ok;
      });
      if (migrationSession) migrationSession.migrate = move;
      const ok = await move;
      if (!ok) { if (active.current) setError("A draft already exists or is open for that account."); return false; }
      if (!migrationSession?.alive) return true;
      currentId.current = destination; persisted.current = shouldPersist; baseline.current = JSON.stringify(nextValue);
      skipValue.current = JSON.stringify(value);
      if (active.current) setError(null);
      return true;
    } catch { if (active.current) setError("Could not move this draft to that account."); return false; }
    finally {
      if (migrationSession) migrationSession.migrate = null;
      busyRef.current = false;
      if (active.current) setBusy(false);
    }
  }
  async function commitRelease(
    currentSession: DraftSession,
    open: (key: string) => Promise<void> | void,
    failure: string,
    skipWrite: boolean,
    dismissOnFailure = false,
  ): Promise<boolean> {
    const key = currentSession.key;
    if (!key) return false;
    usable.current = false;
    busyRef.current = true;
    setBusy(true);
    try {
      const currentVal = latestValue.current;
      const encoded = JSON.stringify(currentVal);
      const shouldWrite =
        !skipWrite &&
        !pendingRef.current &&
        skipValue.current !== encoded &&
        (persisted.current || initialContentRef.current || encoded !== baseline.current);
      const released = await transaction<boolean>("readwrite", (store, done) => {
        const lock = store.get(leaseKey(key));
        lock.onsuccess = () => {
          if (!valid(lock.result, owner)) { done(false); return; }
          if (shouldWrite) {
            store.put(withUpdatedAt(currentVal, Date.now()), key);
          }
          store.delete(leaseKey(key));
          done(true);
        };
      });
      if (!released) throw new Error("Ownership changed");
      localActiveOwners.delete(owner);
      currentSession.acquired = false;
      currentSession.released = true;
      if (shouldWrite) notifyLocalDraftsChanged();
      if (currentSession.alive) setOwned(false);
      if (!currentSession.dismissed) {
        currentSession.dismissed = true;
        await open(key);
      }
      currentSession.closing = false;
      busyRef.current = false;
      if (currentSession.alive) setBusy(false);
      return true;
    } catch {
      currentSession.closing = false;
      if (dismissOnFailure) {
        localActiveOwners.delete(owner);
        currentSession.acquired = false;
        currentSession.released = true;
        busyRef.current = false;
        if (currentSession.alive) {
          setOwned(false);
          setBusy(false);
        }
        if (!currentSession.dismissed) {
          currentSession.dismissed = true;
          await open(key);
        }
        return true;
      }
      currentSession.dismissed = false;
      if (!currentSession.alive) {
        busyRef.current = false;
        return false;
      }
      const claim = await acquireDraft<T>(key, owner).catch(() => null);
      if (!currentSession.alive) {
        busyRef.current = false;
        if (claim?.acquired) await mutateOwnedDraft(key, owner, undefined, "release").catch(() => {});
        return false;
      }
      if (claim?.acquired) {
        localActiveOwners.add(owner);
        currentSession.acquired = true;
        currentSession.released = false;
        if (skipWrite && claim.value !== undefined) {
          persisted.current = true;
          skipValue.current = baseline.current;
          baseline.current = JSON.stringify(claim.value);
          restoreRef.current(claim.value);
        }
      } else {
        currentSession.acquired = false;
      }
      usable.current = !!claim?.acquired;
      setOwned(usable.current);
      setReady(true);
      setError(usable.current ? failure : "Could not reclaim this draft. Reopen it to continue.");
      busyRef.current = false;
      setBusy(false);
      return false;
    }
  }
  // Commit the current render and release ownership together. The destination
  // can claim the draft as soon as it mounts, even if the source is still open.
  async function handoff(open: (key: string) => Promise<void>, failure = "Could not open a window. Continue editing here."): Promise<boolean> {
    const currentSession = session.current;
    if (!currentSession?.key || busyRef.current || !usable.current || cleared.current || currentSession.closing) return false;
    return commitRelease(currentSession, open, failure, false, false);
  }
  // Release any acquired or in-flight lease before running onReady (e.g. closing a sheet or window).
  async function releaseForClose(
    onReady: () => Promise<void> | void,
    failure = "Could not save the draft. Continue editing here.",
    releaseOptions?: ReleaseForCloseOptions,
  ): Promise<boolean> {
    const dismissOnFailure = Boolean(releaseOptions?.dismissOnFailure);
    const currentSession = session.current;
    if (!currentSession?.key) {
      await onReady();
      return true;
    }
    if (currentSession.closing) {
      if (dismissOnFailure && !currentSession.dismissed) {
        currentSession.dismissed = true;
        await onReady();
        return true;
      }
      return false;
    }
    if (busyRef.current && !currentSession.migrate) {
      if (dismissOnFailure && !currentSession.dismissed) {
        currentSession.dismissed = true;
        await onReady();
        return true;
      }
      return false;
    }
    currentSession.closing = true;
    if (currentSession.acquire) {
      await currentSession.acquire;
    }
    if (currentSession.migrate) {
      await currentSession.migrate;
    }
    if (!currentSession.alive) {
      currentSession.closing = false;
      if (dismissOnFailure && !currentSession.dismissed) {
        currentSession.dismissed = true;
        await onReady();
        return true;
      }
      return false;
    }
    if (!currentSession.acquired || currentSession.released || cleared.current) {
      currentSession.closing = false;
      if (!currentSession.dismissed) {
        currentSession.dismissed = true;
        await onReady();
      }
      return true;
    }
    return commitRelease(
      currentSession,
      () => onReady(),
      failure,
      currentSession.preserveStoredValue,
      dismissOnFailure,
    );
  }
  function retryLoad() {
    if (!id || !isActive) return;
    const currentSession = session.current;
    if (currentSession?.closing || busyRef.current) return;
    setLoadFailed(false);
    setError(null);
    setRetrySeq((seq) => seq + 1);
  }
  return {
    ready: ready && !busy,
    owned,
    error,
    loadFailed,
    retryLoad,
    clear,
    migrate,
    ensureOwned,
    handoff,
    releaseForClose,
    pendingSend,
    beginSend,
    recoverSend,
    saveStatus,
    lastSavedAt,
    saveNow,
    conflictDetected,
  };
}

export type DraftCloseRef = React.MutableRefObject<null | (() => Promise<boolean>)>;

export function useDraftClose(ref: DraftCloseRef | undefined, sending: boolean, draft: {
  ready: boolean;
  owned: boolean;
  handoff: (open: (key: string) => Promise<void>) => Promise<boolean>;
  releaseForClose?: (onReady: () => Promise<void> | void, failure?: string) => Promise<boolean>;
}) {
  useEffect(() => {
    if (!ref) return;
    ref.current = async () => {
      if (sending) return false;
      if (draft.releaseForClose) {
        return draft.releaseForClose(async () => {});
      }
      if (!draft.ready) return false;
      if (!draft.owned) return true;
      return draft.handoff(async () => {});
    };
    return () => { ref.current = null; };
  }, [ref, sending, draft]);
}

export function savedComposeDrafts(accountIds: string[]) {
  return transaction<{ id: string; accountId: string; subject: string }[]>("readonly", (store, done) => {
    const rows: { id: string; accountId: string; subject: string }[] = [];
    const cursor = store.openCursor();
    cursor.onsuccess = () => {
      const item = cursor.result;
      if (!item) { done(rows); return; }
      if (typeof item.key === "string" && item.key.startsWith('["live",')) {
        const [, accountId, kind] = JSON.parse(item.key);
        if (kind === "compose" && accountIds.includes(accountId)) {
          rows.push({ id: item.key, accountId, subject: item.value.subject || "(No subject)" });
        }
      }
      item.continue();
    };
  });
}

function isValidDraftOrigin(value: unknown): value is DraftOrigin {
  return value === "ai-drafted" || value === "ai-assisted" || value === "hand-written";
}

function isValidConflictSnapshot(value: unknown): value is DraftConflictSnapshot {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<DraftConflictSnapshot>;
  return typeof candidate.updatedAt === "number" && typeof candidate.bodyText === "string";
}

function extractDraftSnippet(bodyText: string): string {
  const lines = bodyText.split(/\r?\n/);
  for (const line of lines) {
    const collapsed = line.replace(/\s+/g, " ").trim();
    if (collapsed.length > 0) {
      return collapsed.length > 140 ? `${collapsed.slice(0, 139)}…` : collapsed;
    }
  }
  return "";
}

function parseDraftKeyParts(rawKey: string): [string, string, "compose" | "reply", string | null] | null {
  if (!rawKey || rawKey.startsWith("\u0000")) return null;
  try {
    const parsed: unknown = JSON.parse(rawKey);
    if (
      Array.isArray(parsed) &&
      parsed.length === 4 &&
      (parsed[0] === "live" || parsed[0] === "demo") &&
      typeof parsed[1] === "string" &&
      (parsed[2] === "compose" || parsed[2] === "reply")
    ) {
      const tail = typeof parsed[3] === "string" ? parsed[3] : null;
      return [parsed[0], parsed[1], parsed[2], tail];
    }
  } catch {
    // Ignore non-JSON or malformed keys.
  }
  return null;
}

/**
 * Lists all local compose and reply drafts for `accountIds`, sorted by `updatedAt` descending.
 * Checks `\u0000lease:${id}` in the same readonly IndexedDB transaction so `hasConflict` is true
 * whenever another window holds an active lease OR a `conflictSnapshot` is present.
 */
export function listAllLocalDrafts(
  accountIds: string[],
  options?: { demo?: boolean },
): Promise<LocalDraftListEntry[]> {
  if (!globalThis.indexedDB || accountIds.length === 0) {
    return Promise.resolve([]);
  }
  const targetScope = options?.demo ? "demo" : "live";
  const accountSet = new Set(accountIds);

  return transaction<LocalDraftListEntry[]>("readonly", (store, done) => {
    const now = Date.now();
    const activeExternalLeases = new Set<string>();
    const rawDrafts: Array<{
      id: string;
      accountId: string;
      kind: "compose" | "reply";
      threadId: string | null;
      value: Record<string, unknown>;
    }> = [];

    const cursor = store.openCursor();
    cursor.onsuccess = () => {
      const item = cursor.result;
      if (!item) {
        const entries: LocalDraftListEntry[] = rawDrafts.map((record) => {
          const val = record.value;
          const isCompose = record.kind === "compose";
          const bodyText = isCompose
            ? typeof val.bodyText === "string"
              ? val.bodyText
              : ""
            : typeof val.body === "string"
              ? val.body
              : "";
          const bodyHtml =
            typeof val.bodyHtml === "string" && val.bodyHtml.trim().length > 0
              ? val.bodyHtml
              : undefined;
          const toRaw = isCompose
            ? typeof val.toRaw === "string"
              ? val.toRaw
              : ""
            : typeof val.to === "string"
              ? val.to
              : "";
          const ccRaw = isCompose
            ? typeof val.ccRaw === "string"
              ? val.ccRaw
              : ""
            : typeof val.cc === "string"
              ? val.cc
              : "";
          const bccRaw = isCompose
            ? typeof val.bccRaw === "string"
              ? val.bccRaw
              : ""
            : typeof val.bcc === "string"
              ? val.bcc
              : "";
          const rawSubject = typeof val.subject === "string" ? val.subject.trim() : "";
          const subject = rawSubject || "(No subject)";
          const updatedAt =
            typeof val.updatedAt === "number" && Number.isFinite(val.updatedAt)
              ? val.updatedAt
              : 0;
          const pendingAiReply = !isCompose && Boolean(val.pendingAiReply);
          const origin: DraftOrigin = isValidDraftOrigin(val.origin)
            ? val.origin
            : pendingAiReply
              ? "ai-drafted"
              : "hand-written";
          const aiLabel =
            typeof val.aiLabel === "string" && val.aiLabel.trim().length > 0
              ? val.aiLabel
              : undefined;
          const replyMode: ReplyMode | undefined = !isCompose
            ? val.mode === "replyAll" || val.mode === "forward" || val.mode === "reply"
              ? val.mode
              : "reply"
            : undefined;
          const conflictSnapshot = isValidConflictSnapshot(val.conflictSnapshot)
            ? val.conflictSnapshot
            : undefined;
          const hasConflict =
            Boolean(conflictSnapshot) || activeExternalLeases.has(record.id);
          const rawAttachments = Array.isArray(val.attachments)
            ? val.attachments
                .filter(isValidDraftAttachmentMeta)
                .map(sanitizeDraftAttachmentMeta)
            : [];
          const attachmentCount = rawAttachments.length;
          const hasAttachments = attachmentCount > 0;
          const sendFailureNotice =
            typeof val.sendFailureNotice === "string" &&
            val.sendFailureNotice.trim().length > 0
              ? val.sendFailureNotice.trim()
              : undefined;

          return {
            id: record.id,
            accountId: record.accountId,
            kind: record.kind,
            threadId: record.threadId,
            subject,
            toRaw,
            ccRaw,
            bccRaw,
            bodyText,
            ...(bodyHtml !== undefined ? { bodyHtml } : {}),
            snippet: extractDraftSnippet(bodyText),
            updatedAt,
            origin,
            ...(aiLabel !== undefined ? { aiLabel } : {}),
            pendingAiReply,
            ...(replyMode !== undefined ? { replyMode } : {}),
            hasConflict,
            ...(conflictSnapshot !== undefined ? { conflictSnapshot } : {}),
            ...(hasAttachments ? { attachments: rawAttachments } : {}),
            attachmentCount,
            hasAttachments,
            ...(sendFailureNotice !== undefined ? { sendFailureNotice } : {}),
          };
        });

        entries.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
        done(entries);
        return;
      }

      if (typeof item.key === "string") {
        if (item.key.startsWith("\u0000lease:")) {
          const lease = item.value as Lease | undefined;
          if (lease && lease.expires > now && !localActiveOwners.has(lease.owner)) {
            activeExternalLeases.add(item.key.slice("\u0000lease:".length));
          }
        } else {
          const parts = parseDraftKeyParts(item.key);
          if (
            parts &&
            parts[0] === targetScope &&
            accountSet.has(parts[1]) &&
            typeof item.value === "object" &&
            item.value !== null
          ) {
            rawDrafts.push({
              id: item.key,
              accountId: parts[1],
              kind: parts[2],
              threadId: parts[2] === "reply" ? parts[3] : null,
              value: item.value as Record<string, unknown>,
            });
          }
        }
      }
      item.continue();
    };
  });
}

export async function savePendingAiReply(params: {
  demo?: boolean;
  accountId: string;
  threadId: string;
  subject: string;
  to: string;
  cc?: string;
  body: string;
  bodyHtml?: string;
  aiLabel?: string;
  mode?: ReplyMode;
  messageId?: string;
}): Promise<string> {
  const id = localDraftId(Boolean(params.demo), params.accountId, params.threadId);
  const draft: ReplyLocalDraft = {
    body: params.body,
    ...(typeof params.bodyHtml === "string" && params.bodyHtml.trim().length > 0
      ? { bodyHtml: params.bodyHtml }
      : {}),
    to: params.to,
    cc: params.cc ?? "",
    bcc: "",
    mode: params.mode ?? "reply",
    tone: DEFAULT_DRAFT_TONE,
    instruction: "",
    accountId: params.accountId,
    ...(params.messageId !== undefined ? { messageId: params.messageId } : {}),
    subject: params.subject,
    pendingAiReply: true,
    origin: "ai-drafted",
    ...(params.aiLabel !== undefined ? { aiLabel: params.aiLabel } : {}),
    updatedAt: Date.now(),
  };
  await writeLocalDraft(id, draft);
  return id;
}

export async function softDeleteLocalDraft(id: string): Promise<DeletedDraftSnapshot | null> {
  if (!globalThis.indexedDB || !id) return null;
  const snapshot = await transaction<DeletedDraftSnapshot | null>("readwrite", (store, done) => {
    const read = store.get(id);
    read.onsuccess = () => {
      if (read.result === undefined) {
        done(null);
        return;
      }
      store.delete(id);
      store.delete(leaseKey(id));
      store.delete(sendKey(id));
      done({ id, value: read.result as ComposeLocalDraft | ReplyLocalDraft });
    };
  });
  if (snapshot) {
    notifyLocalDraftsChanged();
  }
  return snapshot;
}

export async function restoreDeletedLocalDraft(snapshot: DeletedDraftSnapshot): Promise<boolean> {
  if (!globalThis.indexedDB || !snapshot?.id || snapshot.value === undefined) {
    return false;
  }
  try {
    await transaction<void>("readwrite", (store, done) => {
      store.put(snapshot.value, snapshot.id);
      done(undefined);
    });
    notifyLocalDraftsChanged();
    return true;
  } catch {
    return false;
  }
}

function isComposeDraftRecord(
  draft: ComposeLocalDraft | ReplyLocalDraft,
): draft is ComposeLocalDraft {
  return "bodyText" in draft;
}

function stripConflictField<T extends ComposeLocalDraft | ReplyLocalDraft>(
  draft: T,
  updatedAtFallback: number,
): T {
  const { conflictSnapshot: _removed, ...rest } = draft;
  return {
    ...rest,
    updatedAt:
      typeof draft.updatedAt === "number" && Number.isFinite(draft.updatedAt)
        ? draft.updatedAt
        : updatedAtFallback,
  } as T;
}

function applyConflictSnapshotToDraft(
  base: ComposeLocalDraft | ReplyLocalDraft,
  snapshot: DraftConflictSnapshot,
): ComposeLocalDraft | ReplyLocalDraft {
  const cleaned = stripConflictField(base, snapshot.updatedAt);
  if (isComposeDraftRecord(cleaned)) {
    const next: ComposeLocalDraft = {
      ...cleaned,
      bodyText: snapshot.bodyText,
      updatedAt: snapshot.updatedAt,
    };
    if (snapshot.bodyHtml !== undefined && snapshot.bodyHtml.trim().length > 0) {
      next.bodyHtml = snapshot.bodyHtml;
    } else {
      delete next.bodyHtml;
    }
    return next;
  }
  const next: ReplyLocalDraft = {
    ...cleaned,
    body: snapshot.bodyText,
    updatedAt: snapshot.updatedAt,
  };
  if (snapshot.bodyHtml !== undefined && snapshot.bodyHtml.trim().length > 0) {
    next.bodyHtml = snapshot.bodyHtml;
  } else {
    delete next.bodyHtml;
  }
  return next;
}

function toComposeCopy(
  draft: ComposeLocalDraft | ReplyLocalDraft,
  accountId: string,
  now: number,
): ComposeLocalDraft {
  const cleaned = stripConflictField(draft, now);
  const copiedAttachments = Array.isArray(cleaned.attachments)
    ? cleaned.attachments.map(sanitizeDraftAttachmentMeta)
    : undefined;
  if (isComposeDraftRecord(cleaned)) {
    return {
      ...cleaned,
      accountId: cleaned.accountId || accountId,
      ...(copiedAttachments && copiedAttachments.length > 0
        ? { attachments: copiedAttachments }
        : {}),
    };
  }
  return {
    accountId: cleaned.accountId || accountId,
    toRaw: cleaned.to,
    ccRaw: cleaned.cc,
    bccRaw: cleaned.bcc,
    subject: cleaned.subject || "(No subject)",
    bodyText: cleaned.body,
    ...(cleaned.bodyHtml !== undefined ? { bodyHtml: cleaned.bodyHtml } : {}),
    tone: cleaned.tone,
    instruction: cleaned.instruction,
    updatedAt: cleaned.updatedAt ?? now,
    ...(cleaned.origin !== undefined ? { origin: cleaned.origin } : {}),
    ...(cleaned.aiLabel !== undefined ? { aiLabel: cleaned.aiLabel } : {}),
    ...(copiedAttachments && copiedAttachments.length > 0
      ? { attachments: copiedAttachments }
      : {}),
    ...(cleaned.sendFailureNotice
      ? { sendFailureNotice: cleaned.sendFailureNotice }
      : {}),
  };
}

function createCopyDraftId(sourceId: string, fallbackAccountId: string): string {
  const parts = parseDraftKeyParts(sourceId);
  const scope = parts?.[0] ?? "live";
  const accountId = parts?.[1] ?? fallbackAccountId;
  const suffix =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
  return JSON.stringify([scope, accountId, "compose", suffix]);
}

export async function resolveDraftConflict(
  id: string,
  choice: DraftConflictChoice,
  options?: {
    thisVersion?: ComposeLocalDraft | ReplyLocalDraft;
    otherVersion?: ComposeLocalDraft | ReplyLocalDraft;
  },
): Promise<{ keptId: string; copyId?: string }> {
  const now = Date.now();
  const result = await transaction<{ keptId: string; copyId?: string }>(
    "readwrite",
    (store, done) => {
      const read = store.get(id);
      read.onsuccess = () => {
        const existing = read.result as ComposeLocalDraft | ReplyLocalDraft | undefined;
        const baseThis = options?.thisVersion ?? existing;
        const baseOther =
          options?.otherVersion ??
          (existing?.conflictSnapshot
            ? applyConflictSnapshotToDraft(existing, existing.conflictSnapshot)
            : existing);

        if (!baseThis && !baseOther) {
          store.delete(leaseKey(id));
          done({ keptId: id });
          return;
        }

        const cleanThis = baseThis ? stripConflictField(baseThis, now) : undefined;
        const cleanOther = baseOther ? stripConflictField(baseOther, now) : undefined;

        if (choice === "keep_this") {
          if (cleanThis) {
            store.put({ ...cleanThis, updatedAt: now }, id);
          }
          store.delete(leaseKey(id));
          done({ keptId: id });
          return;
        }

        if (choice === "keep_other") {
          const target = cleanOther ?? cleanThis;
          if (target) {
            store.put(target, id);
          }
          store.delete(leaseKey(id));
          done({ keptId: id });
          return;
        }

        // keep_both: keep this version under `id` and store the other version under a new ID.
        if (cleanThis) {
          store.put(cleanThis, id);
        }
        store.delete(leaseKey(id));

        const copySource = cleanOther ?? cleanThis!;
        const fallbackAccount = isComposeDraftRecord(copySource)
          ? copySource.accountId
          : (copySource.accountId ?? "");
        const copyId = createCopyDraftId(id, fallbackAccount);
        const copyValue = toComposeCopy(copySource, fallbackAccount, now);
        store.put(copyValue, copyId);
        done({ keptId: id, copyId });
      };
    },
  );
  notifyLocalDraftsChanged();
  return result;
}

function rewriteClonedAttachmentIdsInHtml(
  html: string | undefined,
  idMap: Map<string, { id: string; contentId?: string }>,
): string | undefined {
  if (!html || !html.trim() || idMap.size === 0) return html;
  if (typeof DOMParser !== "undefined") {
    const doc = new DOMParser().parseFromString(html, "text/html");
    let changed = false;
    doc.querySelectorAll("img[data-hearth-attachment-id]").forEach((img) => {
      const oldId = img.getAttribute("data-hearth-attachment-id") ?? "";
      const mapped = idMap.get(oldId);
      if (!mapped) return;
      changed = true;
      img.setAttribute("data-hearth-attachment-id", mapped.id);
      if (mapped.contentId) {
        img.setAttribute("data-hearth-cid", mapped.contentId);
      }
    });
    return changed ? doc.body.innerHTML : html;
  }
  let out = html;
  for (const [oldId, mapped] of idMap.entries()) {
    const escapedOld = oldId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(
      new RegExp(`data-hearth-attachment-id="${escapedOld}"`, "g"),
      `data-hearth-attachment-id="${mapped.id.replace(/"/g, "&quot;")}"`,
    );
  }
  return out;
}

/**
 * Remaps attachment IDs (and `data-hearth-attachment-id` / `data-hearth-cid`
 * references in `bodyHtml`/`quotedForwardHtml`) on a conflict `Keep both` copy
 * draft to the newly allocated SQLite `DraftAttachmentItem` IDs returned by
 * `clone_draft_attachments` (AC 48, 49).
 */
export async function remapClonedDraftAttachments(
  copyDraftId: string,
  originalAttachments: DraftAttachmentMeta[],
  clonedItems: DraftAttachmentItem[],
): Promise<boolean> {
  if (!globalThis.indexedDB || !copyDraftId || clonedItems.length === 0) {
    return false;
  }
  const existing = await readLocalDraft<ComposeLocalDraft | ReplyLocalDraft>(
    copyDraftId,
  ).catch(() => undefined);
  if (!existing) return false;

  const sourceMetas =
    originalAttachments.length > 0
      ? originalAttachments
      : (existing.attachments ?? []);
  const idMap = new Map<string, { id: string; contentId?: string }>();
  const usedCloneIndexes = new Set<number>();

  const clonedMetas: DraftAttachmentMeta[] = [];

  for (let i = 0; i < sourceMetas.length; i += 1) {
    const orig = sourceMetas[i];
    // Prefer exact contentId match, then filename+size+inline match, then positional match.
    let matchIdx = clonedItems.findIndex(
      (item, idx) =>
        !usedCloneIndexes.has(idx) &&
        Boolean(orig.contentId) &&
        item.content_id === orig.contentId,
    );
    if (matchIdx < 0) {
      matchIdx = clonedItems.findIndex(
        (item, idx) =>
          !usedCloneIndexes.has(idx) &&
          item.file_name === orig.filename &&
          item.is_inline === orig.inline &&
          item.size === orig.sizeBytes,
      );
    }
    if (matchIdx < 0 && i < clonedItems.length && !usedCloneIndexes.has(i)) {
      matchIdx = i;
    }
    if (matchIdx >= 0) {
      usedCloneIndexes.add(matchIdx);
      const cloned = clonedItems[matchIdx];
      idMap.set(orig.id, {
        id: cloned.id,
        contentId: cloned.content_id ?? undefined,
      });
      clonedMetas.push(
        sanitizeDraftAttachmentMeta(
          draftAttachmentItemToMeta(cloned, orig.forwardSource),
        ),
      );
    }
  }

  // Include any remaining cloned items that were not matched above.
  for (let idx = 0; idx < clonedItems.length; idx += 1) {
    if (!usedCloneIndexes.has(idx)) {
      clonedMetas.push(
        sanitizeDraftAttachmentMeta(draftAttachmentItemToMeta(clonedItems[idx])),
      );
    }
  }

  const nextBodyHtml = rewriteClonedAttachmentIdsInHtml(existing.bodyHtml, idMap);
  const nextQuotedForwardHtml = rewriteClonedAttachmentIdsInHtml(
    existing.quotedForwardHtml,
    idMap,
  );

  const updated: ComposeLocalDraft | ReplyLocalDraft = {
    ...existing,
    attachments: clonedMetas,
    ...(nextBodyHtml !== undefined ? { bodyHtml: nextBodyHtml } : {}),
    ...(nextQuotedForwardHtml !== undefined
      ? { quotedForwardHtml: nextQuotedForwardHtml }
      : {}),
  };

  await writeLocalDraft(copyDraftId, updated);
  return true;
}

function extractReplyThreadIdFromDraftId(draftId?: string | null): string | null {
  if (!draftId) return null;
  try {
    const parsed: unknown = JSON.parse(draftId);
    if (
      Array.isArray(parsed) &&
      parsed.length === 4 &&
      parsed[2] === "reply" &&
      typeof parsed[3] === "string" &&
      parsed[3].trim().length > 0
    ) {
      return parsed[3];
    }
  } catch {
    // Ignore non-JSON or malformed draft IDs.
  }
  return null;
}

export interface RestoredQueuedDraft {
  draftId: string;
  threadId: string | null;
  idempotencyKey: string;
  mode: ReplyMode;
  composeDraft: ComposeLocalDraft;
  replyDraft: ReplyLocalDraft;
}

/** Returns all live (non-lease, non-send) draft IDs currently stored in IndexedDB (for launch orphan sweep). */
export async function listAllLiveDraftIds(): Promise<string[]> {
  if (!globalThis.indexedDB) return [];
  return transaction<string[]>("readonly", (store, done) => {
    const req = store.getAllKeys();
    req.onsuccess = () => {
      const ids: string[] = [];
      for (const key of req.result) {
        if (typeof key === "string" && parseDraftKeyParts(key) !== null) {
          ids.push(key);
        }
      }
      done(ids);
    };
  });
}

/**
 * Restores an undone or edited queued send back into `localDraftStore`, preserving
 * plain text, rich `body_html`, attachment metadata, and inline image references
 * (rewriting `cid:` back to `data-hearth-attachment-id` nodes) while issuing a
 * brand-new `idempotency_key` so a subsequent Send can never collide with the
 * cancelled queue row.
 */
export async function restoreQueuedSendToLocalDraft(
  undone: UndoQueuedSendResult,
  options?: {
    demo?: boolean;
    previousIdempotencyKey?: string | null;
    sendFailureNotice?: string | null;
  },
): Promise<RestoredQueuedDraft> {
  const demo = Boolean(options?.demo);
  const resolvedThreadId =
    undone.request.thread_id?.trim() ||
    extractReplyThreadIdFromDraftId(undone.draft_id) ||
    null;
  const isReplyOrForward = undone.kind === "reply" || undone.kind === "forward";
  const targetDraftId =
    isReplyOrForward && resolvedThreadId
      ? localDraftId(demo, undone.account_id, resolvedThreadId)
      : demo
        ? localDraftId(true, undone.account_id)
        : newComposeId(undone.account_id);

  // Clear any prior idempotency key associated with either the original or target draft ID,
  // then persist a strictly fresh key for the restored draft.
  clearIdempotencyKey(undone.draft_id);
  clearIdempotencyKey(targetDraftId);
  let freshKey = generateIdempotencyKey();
  if (options?.previousIdempotencyKey && freshKey === options.previousIdempotencyKey) {
    freshKey = generateIdempotencyKey();
  }
  persistIdempotencyKey(targetDraftId, freshKey);

  const restoredAttachments: DraftAttachmentMeta[] = Array.isArray(undone.attachments)
    ? undone.attachments.map((item) =>
        sanitizeDraftAttachmentMeta(draftAttachmentItemToMeta(item)),
      )
    : [];

  const toRaw = formatEmailAddresses(undone.request.to);
  const ccRaw = formatEmailAddresses(undone.request.cc);
  const bccRaw = formatEmailAddresses(undone.request.bcc);
  const rawBodyHtml =
    typeof undone.request.body_html === "string" &&
    undone.request.body_html.trim().length > 0
      ? undone.request.body_html
      : undefined;
  const extractedForward =
    undone.kind === "forward" && rawBodyHtml
      ? extractQuotedForwardFromHtml(rawBodyHtml)
      : null;
  const bodyText = extractedForward
    ? extractedForward.noteText
    : undone.request.body_text;
  const rawNoteHtml = extractedForward ? extractedForward.noteHtml : rawBodyHtml;
  const bodyHtml =
    rawNoteHtml !== undefined
      ? rewriteCidImagesToDraftAttrs(rawNoteHtml, restoredAttachments)
      : undefined;
  const quotedForwardFields = extractedForward
    ? {
        quotedForwardHeader: extractedForward.quotedForward.headerText,
        quotedForwardHtml: rewriteCidImagesToDraftAttrs(
          extractedForward.quotedForward.bodyHtml,
          restoredAttachments,
        ),
      }
    : {};
  const mode: ReplyMode =
    undone.kind === "forward"
      ? "forward"
      : undone.request.cc.length > 0
        ? "replyAll"
        : "reply";
  const failureNotice =
    options?.sendFailureNotice?.trim() || undone.last_error?.trim() || undefined;

  const now = Date.now();
  const composeDraft: ComposeLocalDraft = {
    accountId: undone.account_id,
    toRaw,
    ccRaw,
    bccRaw,
    subject: undone.request.subject,
    bodyText,
    ...(bodyHtml !== undefined ? { bodyHtml } : {}),
    ...quotedForwardFields,
    tone: DEFAULT_DRAFT_TONE,
    instruction: "",
    updatedAt: now,
    ...(restoredAttachments.length > 0 ? { attachments: restoredAttachments } : {}),
    ...(failureNotice ? { sendFailureNotice: failureNotice } : {}),
  };

  const replyDraft: ReplyLocalDraft = {
    body: bodyText,
    ...(bodyHtml !== undefined ? { bodyHtml } : {}),
    ...quotedForwardFields,
    to: toRaw,
    cc: ccRaw,
    bcc: bccRaw,
    mode,
    tone: DEFAULT_DRAFT_TONE,
    instruction: "",
    accountId: undone.account_id,
    subject: undone.request.subject,
    updatedAt: now,
    ...(restoredAttachments.length > 0 ? { attachments: restoredAttachments } : {}),
    ...(failureNotice ? { sendFailureNotice: failureNotice } : {}),
  };

  if (globalThis.indexedDB) {
    const payload = isReplyOrForward && resolvedThreadId ? replyDraft : composeDraft;
    await writeLocalDraft(targetDraftId, payload).catch(() => {});
  }

  return {
    draftId: targetDraftId,
    threadId: resolvedThreadId,
    idempotencyKey: freshKey,
    mode,
    composeDraft,
    replyDraft,
  };
}
