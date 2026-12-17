import type {
  NetworkLogEntry,
  NetworkLogPurpose,
  PrivacyBadge,
  PrivacyScope,
} from "../../contracts";
import {
  classifyNetworkEntryPrivacy,
  extractNetworkEntryHost,
} from "./privacyBadge";

export type NetworkScopeFilter = "all" | PrivacyScope | "other";
export type NetworkPurposeFilter = "all" | NetworkLogPurpose;
export type NetworkEventFilter = "all" | "throttled" | "repair" | "errors";

export const NETWORK_LOG_PURPOSES: readonly NetworkLogPurpose[] = [
  "mail_sync",
  "mail_mutation",
  "mail_send",
  "oauth",
  "classify",
  "draft",
  "external_approved",
  "calendar_sync",
  "calendar_mutation",
] as const;

export interface NetworkLogFilterOptions {
  scope?: NetworkScopeFilter;
  purpose?: NetworkPurposeFilter;
  event?: NetworkEventFilter;
  search?: string;
}

export interface NetworkQuotaRepairSummary {
  throttledCount: number;
  retriedCount: number;
  repairRunCount: number;
  repairedThreadsCount: number;
}

export interface NetworkLogSummary {
  total: number;
  onThisMac: number;
  onYourNetwork: number;
  externalHost: number;
  other: number;
  bytesSent: number;
  bytesReceived: number;
  errorCount: number;
  approvedCount: number;
}

export interface NetworkTrafficDistribution {
  total: number;
  onThisMac: number;
  onYourNetwork: number;
  externalCloud: number;
  other: number;
  bytesSent: number;
  bytesReceived: number;
  avgLatencyMs: number;
  errorCount: number;
  activeDestinations: number;
}

export interface DestinationSummary {
  key: string;
  host: string;
  badge: PrivacyBadge | null;
  purposes: NetworkLogPurpose[];
  providers: string[];
  requestCount: number;
  bytesSent: number;
  bytesReceived: number;
  avgLatencyMs: number;
  errorCount: number;
  throttledCount: number;
  retriedCount: number;
  repairCount: number;
  approvedCount: number;
  lastActivityAt: string;
}

export function isEntryThrottled(entry: NetworkLogEntry): boolean {
  if (entry.throttled) return true;
  if (entry.status_code === 429) return true;
  if (
    entry.status_code === 403 &&
    Boolean(entry.error && /quota|rate[_ -]?limit|units per minute/i.test(entry.error))
  ) {
    return true;
  }
  return false;
}

export function isEntryRetried(entry: NetworkLogEntry): boolean {
  return typeof entry.retry_attempt === "number" && entry.retry_attempt > 0;
}

export function isEntryRepair(entry: NetworkLogEntry): boolean {
  return (
    (typeof entry.repair_count === "number" && Number.isFinite(entry.repair_count)) ||
    entry.method === "REPAIR" ||
    entry.path === "/repair/archive-sync"
  );
}

export function summarizeQuotaAndRepair(
  entries: readonly NetworkLogEntry[],
): NetworkQuotaRepairSummary {
  let throttledCount = 0;
  let retriedCount = 0;
  let repairRunCount = 0;
  let repairedThreadsCount = 0;
  for (const entry of entries) {
    if (isEntryThrottled(entry)) throttledCount += 1;
    if (isEntryRetried(entry)) retriedCount += 1;
    if (isEntryRepair(entry)) {
      repairRunCount += 1;
      repairedThreadsCount += Math.max(0, entry.repair_count ?? 0);
    }
  }
  return {
    throttledCount,
    retriedCount,
    repairRunCount,
    repairedThreadsCount,
  };
}

export function filterNetworkLog(
  entries: readonly NetworkLogEntry[],
  options: NetworkLogFilterOptions = {},
): NetworkLogEntry[] {
  const scope = options.scope ?? "all";
  const purpose = options.purpose ?? "all";
  const event = options.event ?? "all";
  const query = (options.search ?? "").trim().toLowerCase();

  return entries.filter((entry) => {
    if (purpose !== "all" && entry.purpose !== purpose) {
      return false;
    }
    if (event === "throttled" && !isEntryThrottled(entry) && !isEntryRetried(entry)) {
      return false;
    }
    if (event === "repair" && !isEntryRepair(entry)) {
      return false;
    }
    if (event === "errors" && !isEntryError(entry)) {
      return false;
    }
    if (scope !== "all") {
      const badge = classifyNetworkEntryPrivacy(entry);
      if (scope === "other") {
        if (badge !== null) {
          return false;
        }
      } else if (badge?.scope !== scope) {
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
        isEntryThrottled(entry) ? "throttled rate limited" : "",
        isEntryRetried(entry) ? `retry ${entry.retry_attempt}` : "",
        isEntryRepair(entry) ? `repair ${entry.repair_count ?? 0}` : "",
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
    other: 0,
    bytesSent: 0,
    bytesReceived: 0,
    errorCount: 0,
    approvedCount: 0,
  };

  for (const entry of entries) {
    const badge = classifyNetworkEntryPrivacy(entry);
    if (!badge) summary.other += 1;
    else if (badge.scope === "on_this_mac") summary.onThisMac += 1;
    else if (badge.scope === "on_your_network") summary.onYourNetwork += 1;
    else summary.externalHost += 1;

    summary.bytesSent += entry.bytes_sent;
    summary.bytesReceived += entry.bytes_received;
    if (entry.error) summary.errorCount += 1;
    if (entry.user_approved) summary.approvedCount += 1;
  }

  return summary;
}

function isEntryError(entry: NetworkLogEntry): boolean {
  return (
    Boolean(entry.error) ||
    (entry.status_code !== null &&
      entry.status_code !== undefined &&
      entry.status_code >= 400)
  );
}

/**
 * Groups network log entries by destination host + privacy scope for the dashboard summary view.
 * Sorted by request count descending, then most recent activity descending.
 */
export function groupNetworkLogByDestination(
  entries: readonly NetworkLogEntry[],
): DestinationSummary[] {
  const map = new Map<
    string,
    {
      host: string;
      badge: PrivacyBadge | null;
      purposeSet: Set<NetworkLogPurpose>;
      providerSet: Set<string>;
      requestCount: number;
      bytesSent: number;
      bytesReceived: number;
      totalDurationMs: number;
      errorCount: number;
      throttledCount: number;
      retriedCount: number;
      repairCount: number;
      approvedCount: number;
      lastActivityAt: string;
      lastActivityMs: number;
    }
  >();

  for (const entry of entries) {
    const badge = classifyNetworkEntryPrivacy(entry);
    const normalizedKeyHost = (
      badge?.host ?? extractNetworkEntryHost(entry.host)
    ).toLowerCase();
    const displayHost = entry.host.trim() || normalizedKeyHost;
    const scopeKey = badge?.scope ?? "other";
    const key = `${scopeKey}::${normalizedKeyHost}`;
    const entryMs = Date.parse(entry.created_at);
    const safeMs = Number.isFinite(entryMs) ? entryMs : 0;

    let group = map.get(key);
    if (!group) {
      group = {
        host: displayHost,
        badge,
        purposeSet: new Set<NetworkLogPurpose>(),
        providerSet: new Set<string>(),
        requestCount: 0,
        bytesSent: 0,
        bytesReceived: 0,
        totalDurationMs: 0,
        errorCount: 0,
        throttledCount: 0,
        retriedCount: 0,
        repairCount: 0,
        approvedCount: 0,
        lastActivityAt: entry.created_at,
        lastActivityMs: safeMs,
      };
      map.set(key, group);
    }

    group.purposeSet.add(entry.purpose);
    if (entry.provider_id.trim()) {
      group.providerSet.add(entry.provider_id.trim());
    }
    group.requestCount += 1;
    group.bytesSent += entry.bytes_sent;
    group.bytesReceived += entry.bytes_received;
    group.totalDurationMs += Math.max(0, entry.duration_ms);
    if (isEntryError(entry)) {
      group.errorCount += 1;
    }
    if (isEntryThrottled(entry)) {
      group.throttledCount += 1;
    }
    if (isEntryRetried(entry)) {
      group.retriedCount += 1;
    }
    if (isEntryRepair(entry)) {
      group.repairCount += Math.max(0, entry.repair_count ?? 0);
    }
    if (entry.user_approved) {
      group.approvedCount += 1;
    }
    if (safeMs >= group.lastActivityMs) {
      group.lastActivityMs = safeMs;
      group.lastActivityAt = entry.created_at;
    }
  }

  return Array.from(map.entries())
    .map(([key, g]) => ({
      key,
      host: g.host,
      badge: g.badge,
      purposes: Array.from(g.purposeSet),
      providers: Array.from(g.providerSet),
      requestCount: g.requestCount,
      bytesSent: g.bytesSent,
      bytesReceived: g.bytesReceived,
      avgLatencyMs:
        g.requestCount > 0 ? Math.round(g.totalDurationMs / g.requestCount) : 0,
      errorCount: g.errorCount,
      throttledCount: g.throttledCount,
      retriedCount: g.retriedCount,
      repairCount: g.repairCount,
      approvedCount: g.approvedCount,
      lastActivityAt: g.lastActivityAt,
    }))
    .sort((a, b) => {
      if (b.requestCount !== a.requestCount) {
        return b.requestCount - a.requestCount;
      }
      return Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt);
    });
}

/**
 * Summarizes dashboard KPIs and segmented traffic distribution across:
 * On This Mac/PC (green), Local Network (blue), Sends email text (amber),
 * and Mail & App (neutral — mail providers, OAuth, updater, contacts).
 */
export function summarizeTrafficDistribution(
  entries: readonly NetworkLogEntry[],
): NetworkTrafficDistribution {
  const destinations = new Set<string>();
  let onThisMac = 0;
  let onYourNetwork = 0;
  let externalCloud = 0;
  let other = 0;
  let bytesSent = 0;
  let bytesReceived = 0;
  let totalDurationMs = 0;
  let errorCount = 0;

  for (const entry of entries) {
    const badge = classifyNetworkEntryPrivacy(entry);
    const normalizedHost = (
      badge?.host ?? extractNetworkEntryHost(entry.host)
    ).toLowerCase();
    destinations.add(normalizedHost);

    if (!badge) {
      other += 1;
    } else if (badge.scope === "on_this_mac") {
      onThisMac += 1;
    } else if (badge.scope === "on_your_network") {
      onYourNetwork += 1;
    } else {
      externalCloud += 1;
    }

    bytesSent += entry.bytes_sent;
    bytesReceived += entry.bytes_received;
    totalDurationMs += Math.max(0, entry.duration_ms);
    if (isEntryError(entry)) {
      errorCount += 1;
    }
  }

  return {
    total: entries.length,
    onThisMac,
    onYourNetwork,
    externalCloud,
    other,
    bytesSent,
    bytesReceived,
    avgLatencyMs:
      entries.length > 0 ? Math.round(totalDurationMs / entries.length) : 0,
    errorCount,
    activeDestinations: destinations.size,
  };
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

export function formatLatencyMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0 ms";
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  return `${Math.round(ms)} ms`;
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
    case "calendar_sync":
      return "calendar_sync";
    case "calendar_mutation":
      return "calendar_mutation";
  }
}

export function formatPurposeDisplayName(purpose: NetworkLogPurpose): string {
  switch (purpose) {
    case "mail_sync":
      return "Mail Sync";
    case "mail_mutation":
      return "Mail Updates";
    case "mail_send":
      return "Mail Send";
    case "oauth":
      return "OAuth";
    case "classify":
      return "Classification";
    case "draft":
      return "Drafting";
    case "external_approved":
      return "Approved External";
    case "calendar_sync":
      return "Calendar Sync";
    case "calendar_mutation":
      return "Calendar Updates";
  }
}
