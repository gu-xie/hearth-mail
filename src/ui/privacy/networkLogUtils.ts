import type {
  NetworkLogEntry,
  NetworkLogPurpose,
  PrivacyScope,
} from "../../contracts";
import { classifyNetworkEntryPrivacy } from "./privacyBadge";

export type NetworkScopeFilter = "all" | PrivacyScope;
export type NetworkPurposeFilter = "all" | NetworkLogPurpose;

export const NETWORK_LOG_PURPOSES: readonly NetworkLogPurpose[] = [
  "mail_sync",
  "mail_mutation",
  "mail_send",
  "oauth",
  "classify",
  "draft",
  "external_approved",
] as const;

export interface NetworkLogFilterOptions {
  scope?: NetworkScopeFilter;
  purpose?: NetworkPurposeFilter;
  search?: string;
}

export interface NetworkLogSummary {
  total: number;
  onThisMac: number;
  onYourNetwork: number;
  externalHost: number;
  bytesSent: number;
  bytesReceived: number;
  errorCount: number;
  approvedCount: number;
}

export function filterNetworkLog(
  entries: readonly NetworkLogEntry[],
  options: NetworkLogFilterOptions = {},
): NetworkLogEntry[] {
  const scope = options.scope ?? "all";
  const purpose = options.purpose ?? "all";
  const query = (options.search ?? "").trim().toLowerCase();

  return entries.filter((entry) => {
    if (purpose !== "all" && entry.purpose !== purpose) {
      return false;
    }
    if (scope !== "all") {
      const badge = classifyNetworkEntryPrivacy(entry);
      if (badge.scope !== scope) {
        return false;
      }
    }
    if (query) {
      const haystack = [
        entry.host,
        entry.path,
        entry.provider_id,
        entry.purpose,
        entry.method,
        entry.error ?? "",
      ]
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(query)) {
        return false;
      }
    }
    return true;
  });
}

export function summarizeNetworkLog(
  entries: readonly NetworkLogEntry[],
): NetworkLogSummary {
  const summary: NetworkLogSummary = {
    total: entries.length,
    onThisMac: 0,
    onYourNetwork: 0,
    externalHost: 0,
    bytesSent: 0,
    bytesReceived: 0,
    errorCount: 0,
    approvedCount: 0,
  };

  for (const entry of entries) {
    const badge = classifyNetworkEntryPrivacy(entry);
    if (badge.scope === "on_this_mac") summary.onThisMac += 1;
    else if (badge.scope === "on_your_network") summary.onYourNetwork += 1;
    else summary.externalHost += 1;

    summary.bytesSent += entry.bytes_sent;
    summary.bytesReceived += entry.bytes_received;
    if (entry.error) summary.errorCount += 1;
    if (entry.user_approved) summary.approvedCount += 1;
  }

  return summary;
}

export function mergeNetworkLogEntry(
  existing: readonly NetworkLogEntry[],
  incoming: NetworkLogEntry,
  maxEntries = 500,
): NetworkLogEntry[] {
  const filtered = existing.filter((e) => e.id !== incoming.id);
  return [incoming, ...filtered].slice(0, maxEntries);
}

export function formatByteCount(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatNetworkTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export function formatPurposeLabel(purpose: NetworkLogPurpose): string {
  switch (purpose) {
    case "mail_sync":
      return "mail_sync";
    case "mail_mutation":
      return "mail_mutation";
    case "mail_send":
      return "mail_send";
    case "oauth":
      return "oauth";
    case "classify":
      return "classify";
    case "draft":
      return "draft";
    case "external_approved":
      return "external_approved";
  }
}
