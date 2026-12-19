import { useSyncExternalStore } from "react";
import type { NetworkLogEntry } from "../contracts";
import { mergeNetworkLogEntry } from "../ui/privacy";

let entries: NetworkLogEntry[] = [];
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function getNetworkLogSnapshot(): NetworkLogEntry[] {
  return entries;
}

export function setNetworkLogEntries(next: NetworkLogEntry[]): void {
  if (entries === next) return;
  entries = next;
  notify();
}

export function pushNetworkLogEntry(entry: NetworkLogEntry): void {
  const next = mergeNetworkLogEntry(entries, entry);
  if (next === entries) return;
  entries = next;
  notify();
}

export function subscribeNetworkLog(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useNetworkLogEntries(): NetworkLogEntry[] {
  return useSyncExternalStore(
    subscribeNetworkLog,
    getNetworkLogSnapshot,
    getNetworkLogSnapshot,
  );
}
