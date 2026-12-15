import { useEffect, useRef, useState } from "react";
import type { DraftTone, UndoQueuedSendResult } from "../../contracts/types";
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

let queue: Promise<unknown> = Promise.resolve();
function enqueue<T>(action: () => Promise<T>): Promise<T> {
  const next = queue.catch(() => {}).then(action);
  queue = next;
  return next;
}
function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) { reject(new Error("Local draft storage is unavailable.")); return; }
    const request = indexedDB.open("hearth-local-drafts", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("drafts");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error("Local draft storage is unavailable."));
    request.onblocked = () => reject(new Error("Local draft storage is blocked."));
  });
}
function transaction<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore, done: (value: T) => void) => void): Promise<T> {
  return enqueue(async () => {
    const db = await database();
    try {
      return await new Promise<T>((resolve, reject) => {
        const tx = db.transaction("drafts", mode);
        let result: T;
        tx.oncomplete = () => resolve(result);
        tx.onerror = tx.onabort = () => reject(new Error("Local draft storage failed."));
        run(tx.objectStore("drafts"), value => { result = value; });
      });
    } finally { db.close(); }
  });
}
export const readLocalDraft = <T,>(id: string) => transaction<T | undefined>("readonly", (s, done) => { const r = s.get(id); r.onsuccess = () => done(r.result); });
export const writeLocalDraft = <T,>(id: string, value: T) => transaction<void>("readwrite", (s) => { s.put(value, id); });
export const deleteLocalDraft = (id: string) => transaction<void>("readwrite", (s) => { s.delete(id); });

/** Deletes all unsent local drafts (and associated lease/send keys) belonging to `accountId`. */
export function clearAccountLocalDrafts(accountId: string): Promise<void> {
  if (!globalThis.indexedDB || !accountId) return Promise.resolve();
  return transaction<void>("readwrite", (s, done) => {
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
}

const leaseKey = (id: string) => `\u0000lease:${id}`;
const sendKey = (id: string) => `\u0000send:${id}`;
const LEASE_MS = 30000;
type Lease = { owner: string; expires: number };
const valid = (lease: Lease | undefined, owner: string) => lease?.owner === owner && lease.expires > Date.now();
/** All lease checks and draft mutations happen in the same IndexedDB transaction. */
export function acquireDraft<T>(id: string, owner: string) {
  return transaction<{ acquired: boolean; value?: T; pendingSend?: boolean }>("readwrite", (s, done) => {
    const lock = s.get(leaseKey(id));
    lock.onsuccess = () => {
      const lease = lock.result as Lease | undefined;
      if (lease && lease.expires > Date.now() && lease.owner !== owner) { done({ acquired: false }); return; }
      const read = s.get(id);
      read.onsuccess = () => {
        const pending = s.get(sendKey(id));
        pending.onsuccess = () => {
          s.put({ owner, expires: Date.now() + LEASE_MS }, leaseKey(id));
          done({ acquired: true, value: read.result, ...(pending.result ? { pendingSend: true } : {}) });
        };
      };
    };
  });
}
export function mutateOwnedDraft<T>(id: string, owner: string, value: T | undefined, action: "write" | "delete" | "renew" | "release") {
  return transaction<boolean>("readwrite", (s, done) => {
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
}
/** Persist the exact draft and the unresolved delivery together, under the lease. */
export function beginOwnedSend<T>(id: string, owner: string, value: T) {
  return transaction<boolean>("readwrite", (s, done) => {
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
export function migrateOwnedDraft<T>(source: string, destination: string, owner: string, value: T, persist: boolean) {
  return transaction<boolean>("readwrite", (s, done) => {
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
}

type DraftSession = {
  key: string | undefined;
  alive: boolean;
  closing: boolean;
  acquired: boolean;
  released: boolean;
  preserveStoredValue: boolean;
  acquire: Promise<"acquired" | "not-acquired" | "error"> | null;
  migrate: Promise<boolean> | null;
};

export function useLocalDraft<T>(id: string | undefined, value: T, restore: (value: T) => void, initialContent = false) {
  const [ready, setReady] = useState(!id);
  const [owned, setOwned] = useState(!id);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pendingSend, setPendingSend] = useState(false);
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
    const currentSession: DraftSession = {
      key: id,
      alive: true,
      closing: false,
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
    baseline.current = JSON.stringify(value); persisted.current = false;
    initialContentRef.current = initialContent; skipValue.current = null;
    if (!id) { setReady(true); setOwned(true); return () => { currentSession.alive = false; active.current = false; }; }
    setReady(false); setOwned(false); setError(null);
    const acquirePromise = acquireDraft<T>(id, owner).then((result): "acquired" | "not-acquired" => {
      if (!currentSession.alive) return result.acquired ? "acquired" : "not-acquired";
      if (!result.acquired) {
        if (!currentSession.closing) {
          setError("This draft is open in another window.");
          setReady(true);
        }
        return "not-acquired";
      }
      currentSession.acquired = true;
      pendingRef.current = !!result.pendingSend;
      if (currentSession.closing) {
        // Closing was requested before acquire finished; keep any stored draft intact
        // and let releaseForClose flush initial content (if any) and delete the lease.
        if (result.value !== undefined) {
          currentSession.preserveStoredValue = true;
        }
        return "acquired";
      }
      setPendingSend(pendingRef.current);
      if (result.value !== undefined) {
        persisted.current = true;
        skipValue.current = baseline.current;
        baseline.current = JSON.stringify(result.value);
        restoreRef.current(result.value);
      }
      usable.current = true; setOwned(true); setReady(true);
      return "acquired";
    }).catch((): "error" => {
      if (currentSession.alive && !currentSession.closing) {
        setError("Could not access local drafts. Changes cannot be saved.");
        setReady(true);
      }
      return "error";
    }).finally(() => {
      if (currentSession.acquire === acquirePromise) currentSession.acquire = null;
    });
    currentSession.acquire = acquirePromise;
    const timer = setInterval(() => {
      const key = currentId.current;
      if (!key || !usable.current) return;
      void mutateOwnedDraft(key, owner, undefined, "renew").then(ok => {
        if (!ok && active.current) {
          usable.current = false;
          currentSession.acquired = false;
          setOwned(false);
          setError("This draft is open in another window.");
        }
      }).catch(() => {
        if (active.current) {
          usable.current = false;
          currentSession.acquired = false;
          setOwned(false);
          setError("Could not access local drafts.");
        }
      });
    }, LEASE_MS / 3);
    return () => {
      currentSession.alive = false; active.current = false; usable.current = false; clearInterval(timer);
      // Queue release immediately, but resolve the key after any pending migration.
      void transaction<void>("readwrite", (store) => {
        const key = currentSession.key;
        if (!key) return;
        const request = store.get(leaseKey(key));
        request.onsuccess = () => { if ((request.result as Lease | undefined)?.owner === owner) store.delete(leaseKey(key)); };
      }).catch(() => {});
    };
  }, [id, owner]);
  useEffect(() => {
    const key = currentId.current;
    if (!key || !ready || !owned || !usable.current || cleared.current || busy || pendingRef.current) return;
    const encoded = JSON.stringify(value);
    if (skipValue.current === encoded) { skipValue.current = null; return; }
    skipValue.current = null;
    if (!persisted.current && !initialContentRef.current && encoded === baseline.current) return;
    persisted.current = true;
    void mutateOwnedDraft(key, owner, value, "write").then(ok => {
      if (!ok && active.current) {
        usable.current = false;
        if (session.current) session.current.acquired = false;
        setOwned(false);
        setError("This draft is open in another window.");
      }
    }).catch(() => { if (active.current) setError("Could not save this draft locally. Changes may be lost."); });
  }, [id, ready, owned, busy, pendingSend, value, owner]);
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
            store.put(currentVal, key);
          }
          store.delete(leaseKey(key));
          done(true);
        };
      });
      if (!released) throw new Error("Ownership changed");
      currentSession.released = true;
      if (currentSession.alive) setOwned(false);
      await open(key);
      return true;
    } catch {
      currentSession.closing = false;
      if (!currentSession.alive) return false;
      const claim = await acquireDraft<T>(key, owner).catch(() => null);
      if (!currentSession.alive) {
        if (claim?.acquired) await mutateOwnedDraft(key, owner, undefined, "release").catch(() => {});
        return false;
      }
      if (claim?.acquired) {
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
    return commitRelease(currentSession, open, failure, false);
  }
  // Release any acquired or in-flight lease before running onReady (e.g. closing a sheet or window).
  async function releaseForClose(
    onReady: () => Promise<void> | void,
    failure = "Could not save the draft. Continue editing here.",
  ): Promise<boolean> {
    const currentSession = session.current;
    if (!currentSession?.key) {
      await onReady();
      return true;
    }
    if (currentSession.closing) return false;
    if (busyRef.current && !currentSession.migrate) return false;
    currentSession.closing = true;
    if (currentSession.acquire) {
      await currentSession.acquire;
    }
    if (currentSession.migrate) {
      await currentSession.migrate;
    }
    if (!currentSession.alive) return false;
    if (!currentSession.acquired || currentSession.released || cleared.current) {
      currentSession.closing = false;
      await onReady();
      return true;
    }
    return commitRelease(currentSession, () => onReady(), failure, currentSession.preserveStoredValue);
  }
  return { ready: ready && !busy, owned, error, clear, migrate, ensureOwned, handoff, releaseForClose, pendingSend, beginSend, recoverSend };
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

/**
 * Restores an undone or edited queued send back into `localDraftStore`, preserving
 * both plain text and rich `body_html` while issuing a brand-new `idempotency_key`
 * so a subsequent Send can never collide with the cancelled queue row.
 */
export async function restoreQueuedSendToLocalDraft(
  undone: UndoQueuedSendResult,
  options?: { demo?: boolean; previousIdempotencyKey?: string | null },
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
  const bodyHtml = extractedForward ? extractedForward.noteHtml : rawBodyHtml;
  const quotedForwardFields = extractedForward
    ? {
        quotedForwardHeader: extractedForward.quotedForward.headerText,
        quotedForwardHtml: extractedForward.quotedForward.bodyHtml,
      }
    : {};
  const mode: ReplyMode =
    undone.kind === "forward"
      ? "forward"
      : undone.request.cc.length > 0
        ? "replyAll"
        : "reply";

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
