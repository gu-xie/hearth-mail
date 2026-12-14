import { hearthApi } from "../../contracts/commands";
import type {
  SendIntentCheckResult,
  SendIntentRecord,
  SendIntentStatus,
  SendMessageRequest,
  SendResult,
} from "../../contracts/types";

export type { SendIntentCheckResult, SendIntentRecord, SendIntentStatus };

export type SendSafetyOutcome = "idle" | "sending" | "sent" | "failed" | "unknown";

export interface ClassifiedSendError {
  kind: "failed" | "unknown";
  message: string;
}

const STORAGE_PREFIX = "hearth:send-idempotency:";
const memoryKeys = new Map<string, string>();

export function isTauriSendRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function generateIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `send-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

export function idempotencyStorageKey(draftKey: string): string {
  return `${STORAGE_PREFIX}${draftKey}`;
}

function readPersistedKey(draftKey: string): string | null {
  const storageKey = idempotencyStorageKey(draftKey);
  try {
    if (typeof localStorage !== "undefined") {
      const value = localStorage.getItem(storageKey);
      if (value && value.trim()) {
        return value.trim();
      }
    }
  } catch {
    // Fall back to in-memory storage when localStorage is unavailable.
  }
  return memoryKeys.get(storageKey) ?? null;
}

export function persistIdempotencyKey(draftKey: string, key: string): void {
  const trimmed = key.trim();
  if (!trimmed) return;
  const storageKey = idempotencyStorageKey(draftKey);
  memoryKeys.set(storageKey, trimmed);
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(storageKey, trimmed);
    }
  } catch {
    // Ignore storage quota/availability errors; in-memory key remains active.
  }
}

export function loadOrCreateIdempotencyKey(draftKey?: string | null): string {
  if (draftKey && draftKey.trim()) {
    const existing = readPersistedKey(draftKey);
    if (existing) {
      return existing;
    }
    const created = generateIdempotencyKey();
    persistIdempotencyKey(draftKey, created);
    return created;
  }
  return generateIdempotencyKey();
}

export function clearIdempotencyKey(draftKey?: string | null): void {
  if (!draftKey || !draftKey.trim()) return;
  const storageKey = idempotencyStorageKey(draftKey);
  memoryKeys.delete(storageKey);
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(storageKey);
    }
  } catch {
    // Ignore storage cleanup errors.
  }
}

export function migrateIdempotencyKey(
  oldDraftKey: string | null | undefined,
  newDraftKey: string | null | undefined,
  fallbackKey?: string,
): string {
  const existing =
    (oldDraftKey ? readPersistedKey(oldDraftKey) : null) ??
    fallbackKey ??
    generateIdempotencyKey();
  if (oldDraftKey && oldDraftKey !== newDraftKey) {
    clearIdempotencyKey(oldDraftKey);
  }
  if (newDraftKey && newDraftKey.trim()) {
    persistIdempotencyKey(newDraftKey, existing);
  }
  return existing;
}

export function classifySendError(err: unknown): ClassifiedSendError {
  const message =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : "Unknown send error.";
  const lower = message.toLowerCase();

  // Explicit ambiguous / transport / server-uncertainty signals.
  if (
    lower.includes("unknown") ||
    lower.includes("already sending") ||
    lower.includes("check sent before retrying") ||
    lower.includes("timeout") ||
    lower.includes("timed out") ||
    lower.includes("offline") ||
    lower.includes("failed to fetch") ||
    lower.includes("network") ||
    lower.includes("connection") ||
    lower.includes("econnreset") ||
    lower.includes("etimedout") ||
    lower.includes("request error:") ||
    lower.includes("response read error:") ||
    lower.includes("no send confirmation") ||
    lower.includes("http 408") ||
    lower.includes("http 5")
  ) {
    return { kind: "unknown", message };
  }

  // Definitive pre-accept rejections before delivery occurred.
  if (
    lower.includes("explicitsendconfirmationrequired") ||
    lower.includes("explicit user send confirmation") ||
    lower.includes("cannot send email without at least one recipient") ||
    lower.includes("http 4") ||
    lower.includes("secret store error") ||
    lower.includes("missing gmail oauth tokens") ||
    lower.includes("no gmail oauth client") ||
    lower.includes("unsupported operation") ||
    lower.includes("not implemented") ||
    lower.includes("not found:")
  ) {
    return { kind: "failed", message };
  }

  // Fail closed to unknown so unrecognized errors never risk duplicate delivery.
  return { kind: "unknown", message };
}

export async function sendMessageWithIdempotency(
  req: SendMessageRequest,
  idempotencyKey: string,
): Promise<SendResult | void> {
  if (req.user_confirmed_send !== true) {
    throw new Error("sendMessage requires explicit user_confirmed_send === true");
  }
  return hearthApi.sendMessage(req, idempotencyKey);
}

export async function checkSendIntent(
  idempotencyKey: string,
): Promise<SendIntentCheckResult> {
  if (!idempotencyKey.trim()) {
    throw new Error("Missing idempotency key for Sent verification.");
  }
  if (isTauriSendRuntime()) {
    return hearthApi.checkSendIntent(idempotencyKey);
  }
  throw new Error(
    "Check Sent requires the native Gmail connection. Verify in Sent before retrying.",
  );
}

export async function listPendingSendIntents(): Promise<SendIntentRecord[]> {
  if (isTauriSendRuntime()) {
    return hearthApi.listPendingSendIntents();
  }
  return [];
}
