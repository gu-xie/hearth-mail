import { useCallback, useSyncExternalStore } from "react";

export const ACCOUNT_SIGNATURES_STORAGE_KEY = "hearth-account-signatures-v1";
const ACCOUNT_SIGNATURES_EVENT = "hearth:account-signatures-changed";

const localListeners = new Set<() => void>();

function notifySignaturesChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(ACCOUNT_SIGNATURES_EVENT));
    return;
  }
  for (const listener of localListeners) {
    try {
      listener();
    } catch {
      // Isolate listener errors.
    }
  }
}

export function subscribeAccountSignatures(listener: () => void): () => void {
  if (typeof window === "undefined") {
    localListeners.add(listener);
    return () => {
      localListeners.delete(listener);
    };
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === ACCOUNT_SIGNATURES_STORAGE_KEY) {
      listener();
    }
  };
  window.addEventListener(ACCOUNT_SIGNATURES_EVENT, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(ACCOUNT_SIGNATURES_EVENT, listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function listAccountSignatures(): Record<string, string> {
  try {
    if (typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(ACCOUNT_SIGNATURES_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof key === "string" && key.length > 0 && typeof value === "string") {
        result[key] = value;
      }
    }
    return result;
  } catch {
    return {};
  }
}

export function getAccountSignature(accountId: string): string {
  if (!accountId) return "";
  return listAccountSignatures()[accountId] ?? "";
}

export function setAccountSignature(accountId: string, text: string): void {
  if (!accountId || typeof localStorage === "undefined") return;
  const current = listAccountSignatures();
  const normalized = text.replace(/\r\n?/g, "\n");
  if (normalized.trim().length === 0) {
    delete current[accountId];
  } else {
    current[accountId] = normalized;
  }
  localStorage.setItem(ACCOUNT_SIGNATURES_STORAGE_KEY, JSON.stringify(current));
  notifySignaturesChanged();
}

export function useAccountSignature(accountId: string): string {
  const getSnapshot = useCallback(
    () => getAccountSignature(accountId),
    [accountId],
  );
  return useSyncExternalStore(
    subscribeAccountSignatures,
    getSnapshot,
    () => "",
  );
}

function normalizeSignatureBody(signature: string): string {
  return signature.replace(/\r\n?/g, "\n").trim();
}

function hasSignatureDelimiter(trimmed: string): boolean {
  return trimmed === "--" || trimmed.startsWith("--\n") || trimmed.startsWith("-- \n");
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Formats a signature for plain-text insertion (`"\n\n--\n" + trimmed`). Returns `""` if empty. */
export function formatSignaturePlainText(signature: string): string {
  const trimmed = normalizeSignatureBody(signature);
  if (!trimmed) return "";
  if (hasSignatureDelimiter(trimmed)) {
    return `\n\n${trimmed}`;
  }
  return `\n\n--\n${trimmed}`;
}

/**
 * Formats a signature as safe, sanitized HTML using only allowlisted `<p>` and `<br>` tags.
 * All user text is HTML-escaped so scripts, attributes, and unsafe URLs can never execute.
 */
export function formatSignatureHtml(signature: string): string {
  const trimmed = normalizeSignatureBody(signature);
  if (!trimmed) return "";
  const lines = trimmed.split("\n").map((line) => escapeHtml(line));
  if (hasSignatureDelimiter(trimmed)) {
    return `<p>${lines.join("<br>")}</p>`;
  }
  return `<p>--<br>${lines.join("<br>")}</p>`;
}
