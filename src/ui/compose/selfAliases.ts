import { useSyncExternalStore } from "react";
import { parseRecipientList } from "./helpers";

const STORAGE_KEY = "hearth-mail.self-aliases.v1";
const SELF_ALIASES_EVENT = "hearth:self-aliases-changed";
const EMPTY_ALIASES: string[] = [];

let cachedRaw: string | null | undefined;
let cachedAliases: string[] = EMPTY_ALIASES;

/** Only addresses explicitly declared by the user are treated as aliases. */
export function readSelfAliases(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
    if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) return [];
    const parsed = parseRecipientList(value.join(","));
    return parsed.invalid.length ? [] : parsed.addresses.map((address) => address.email);
  } catch {
    return [];
  }
}

/** Throws if storage is unavailable, so the settings UI can report a failed save. */
export function saveSelfAliases(aliases: string[]): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(aliases));
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(SELF_ALIASES_EVENT));
  }
}

export function subscribeSelfAliases(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === STORAGE_KEY) listener();
  };
  window.addEventListener(SELF_ALIASES_EVENT, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(SELF_ALIASES_EVENT, listener);
    window.removeEventListener("storage", onStorage);
  };
}

function getSelfAliasesSnapshot(): string[] {
  try {
    if (typeof localStorage === "undefined") return EMPTY_ALIASES;
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === cachedRaw) return cachedAliases;
    cachedRaw = raw;
    cachedAliases = readSelfAliases();
    return cachedAliases;
  } catch {
    return EMPTY_ALIASES;
  }
}

function getServerAliasesSnapshot(): string[] {
  return EMPTY_ALIASES;
}

export function useSelfAliases(): string[] {
  return useSyncExternalStore(
    subscribeSelfAliases,
    getSelfAliasesSnapshot,
    getServerAliasesSnapshot,
  );
}
