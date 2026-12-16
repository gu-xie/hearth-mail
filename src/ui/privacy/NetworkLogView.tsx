import { useCallback, useEffect, useMemo, useState } from "react";
import {
  HEARTH_EVENTS,
  hearthApi,
  listenHearthEvent,
  type NetworkLogEntry,
} from "../../contracts";
import { Icon } from "../shared/Icon";
import { onThisDeviceTitle, whatLeftMyDeviceTitle } from "../shared/platform";
import { PrivacyBadge } from "./PrivacyBadge.tsx";
import {
  NETWORK_LOG_PURPOSES,
  filterNetworkLog,
  formatByteCount,
  formatLatencyMs,
  formatNetworkTimestamp,
  formatPurposeDisplayName,
  groupNetworkLogByDestination,
  isEntryRepair,
  isEntryRetried,
  isEntryThrottled,
  mergeNetworkLogEntry,
  summarizeQuotaAndRepair,
  summarizeTrafficDistribution,
  type NetworkEventFilter,
  type NetworkPurposeFilter,
  type NetworkScopeFilter,
} from "./networkLogUtils";
import { classifyNetworkEntryPrivacy } from "./privacyBadge";
import "./privacy.css";

export interface NetworkLogViewProps {
  /** Optional controlled/initial entries. When omitted, fetches from `hearthApi.listNetworkLog()`. */
  entries?: NetworkLogEntry[];
  /** Maximum entries requested from `listNetworkLog`. Defaults to 200. */
  limit?: number;
  /** Disable automatic Tauri fetch/subscription (useful in isolated/SSR previews). */
  autoSync?: boolean;
  /** Optional local-only indicator from privacy config. */
  localOnlyMode?: boolean;
  defaultScopeFilter?: NetworkScopeFilter;
  defaultPurposeFilter?: NetworkPurposeFilter;
}

function getScopeFilters(): ReadonlyArray<{ id: NetworkScopeFilter; label: string }> {
  return [
    { id: "all", label: "All" },
    { id: "on_this_mac", label: onThisDeviceTitle() },
    { id: "on_your_network", label: "Network" },
    { id: "external_host", label: "Sends email text" },
    { id: "other", label: "Mail & App" },
  ];
}

export function NetworkLogView({
  entries: controlledEntries,
  limit = 200,
  autoSync = true,
  localOnlyMode = false,
  defaultScopeFilter = "all",
  defaultPurposeFilter = "all",
}: NetworkLogViewProps) {
  const [internalEntries, setInternalEntries] = useState<NetworkLogEntry[]>(
    controlledEntries ?? [],
  );
  const [scopeFilter, setScopeFilter] =
    useState<NetworkScopeFilter>(defaultScopeFilter);
  const [purposeFilter, setPurposeFilter] =
    useState<NetworkPurposeFilter>(defaultPurposeFilter);
  const [eventFilter, setEventFilter] = useState<NetworkEventFilter>("all");
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    if (controlledEntries !== undefined) {
      setInternalEntries(controlledEntries);
    }
  }, [controlledEntries]);

  const refresh = useCallback(async () => {
    if (
      typeof window === "undefined" ||
      !("__TAURI_INTERNALS__" in window)
    ) {
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const list = await hearthApi.listNetworkLog(limit);
      setInternalEntries(list);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [limit]);

  useEffect(() => {
    if (!autoSync) return;
    if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) {
      return;
    }

    if (controlledEntries === undefined) {
      void refresh();
    }

    let unlisten: (() => void) | undefined;
    let active = true;

    listenHearthEvent(HEARTH_EVENTS.NETWORK_LOGGED, (payload) => {
      if (!active) return;
      setInternalEntries((prev) => mergeNetworkLogEntry(prev, payload.entry));
    })
      .then((fn) => {
        if (active) {
          unlisten = fn;
        } else {
          fn();
        }
      })
      .catch(() => {
        // Ignore event subscription errors outside Tauri runtime
      });

    return () => {
      active = false;
      unlisten?.();
    };
  }, [autoSync, controlledEntries, refresh]);

  const entries = controlledEntries ?? internalEntries;

  // Scope-filtered entries drive the destination summary cards.
  const scopeEntries = useMemo(
    () => filterNetworkLog(entries, { scope: scopeFilter }),
    [entries, scopeFilter],
  );

  // Full distribution + KPIs reflect the active scope view.
  const distribution = useMemo(
    () => summarizeTrafficDistribution(scopeEntries),
    [scopeEntries],
  );
  const quotaRepair = useMemo(
    () => summarizeQuotaAndRepair(scopeEntries),
    [scopeEntries],
  );

  // Overall distribution bar always shows full traffic breakdown across all entries
  // so users can immediately see how traffic splits across device, LAN, email-text cloud AI, and Mail & App.
  const overallDistribution = useMemo(
    () => summarizeTrafficDistribution(entries),
    [entries],
  );

  const destinations = useMemo(
    () => groupNetworkLogByDestination(scopeEntries),
    [scopeEntries],
  );

  // Raw entries inside the collapsed-by-default "Inspect recent requests" disclosure
  const rawFilteredEntries = useMemo(
    () =>
      filterNetworkLog(entries, {
        scope: scopeFilter,
        purpose: purposeFilter,
        event: eventFilter,
        search,
      }),
    [entries, scopeFilter, purposeFilter, eventFilter, search],
  );

  const hasActiveRawFilters =
    scopeFilter !== "all" ||
    purposeFilter !== "all" ||
    eventFilter !== "all" ||
    search.trim() !== "";

  function resetFilters() {
    setScopeFilter("all");
    setPurposeFilter("all");
    setEventFilter("all");
    setSearch("");
  }

  const onThisDevice = onThisDeviceTitle();
  const whatLeftTitle = whatLeftMyDeviceTitle();
  const scopeFilters = getScopeFilters();
  const distributionSegments = useMemo(() => {
    const total = overallDistribution.total;
    const items = [
      {
        id: "mac",
        label: onThisDevice,
        count: overallDistribution.onThisMac,
        tone: "mac",
      },
      {
        id: "lan",
        label: "Local Network",
        count: overallDistribution.onYourNetwork,
        tone: "lan",
      },
      {
        id: "cloud",
        label: "Sends email text",
        count: overallDistribution.externalCloud,
        tone: "cloud",
      },
      {
        id: "other",
        label: "Mail & App",
        count: overallDistribution.other,
        tone: "other",
      },
    ];
    return items.map((item) => ({
      ...item,
      pct: total > 0 ? Math.round((item.count / total) * 100) : 0,
      exactPct: total > 0 ? (item.count / total) * 100 : 0,
    }));
  }, [overallDistribution, onThisDevice]);

  return (
    <section
      className="hearth-netlog-root"
      aria-label={`${whatLeftTitle} Network Log`}
    >
      <div className="hearth-netlog-header">
        <div className="hearth-netlog-title-wrap">
          <h1 className="hearth-netlog-title">{whatLeftTitle}</h1>
          <p className="hearth-netlog-sub">
            Live overview of every outbound destination recorded locally in SQLite{" "}
            <code className="hearth-mono">network_log</code>.
          </p>
        </div>

        <div className="hearth-netlog-header-actions">
          {localOnlyMode && (
            <span className="hearth-badge badge-mac">
              <Icon name="lock" size={14} />
              <span>Local-Only Active</span>
            </span>
          )}
          <div
            className="hearth-pill-group"
            role="group"
            aria-label="Filter by privacy scope"
          >
            {scopeFilters.map((f) => (
              <button
                key={f.id}
                type="button"
                className={`hearth-filter-btn ${scopeFilter === f.id ? "active" : ""}`}
                aria-pressed={scopeFilter === f.id}
                onClick={() => setScopeFilter(f.id)}
              >
                {f.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="hearth-netlog-refresh"
            onClick={() => void refresh()}
            disabled={loading}
          >
            <Icon name="sync" size={14} />
            <span>{loading ? "Refreshing..." : "Refresh"}</span>
          </button>
        </div>
      </div>

      {loadError && (
        <div className="hearth-net-error-banner" role="alert">
          Failed to load network log: {loadError}
        </div>
      )}

      {/* 1. KPI Summary Cards Grid */}
      <div
        className="hearth-net-kpi-grid"
        aria-label="Network activity summary"
        aria-busy={loading || undefined}
      >
        <div className="hearth-kpi-card">
          <div className="hearth-kpi-label">Total Requests</div>
          <div className="hearth-kpi-value hearth-mono hearth-tabular">
            {distribution.total}
          </div>
          <div className="hearth-kpi-sub">
            {distribution.errorCount > 0 ? (
              <span className="hearth-kpi-sub-err">
                {distribution.errorCount}{" "}
                {distribution.errorCount === 1 ? "error" : "errors"}
              </span>
            ) : distribution.total > 0 ? (
              <span className="hearth-kpi-sub-ok">All healthy</span>
            ) : (
              <span>No calls recorded</span>
            )}
            {(quotaRepair.throttledCount > 0 || quotaRepair.retriedCount > 0) && (
              <span className="hearth-kpi-sub-warn" data-testid="netlog-kpi-throttled">
                {" · "}
                {quotaRepair.throttledCount > 0
                  ? `${quotaRepair.throttledCount} throttled`
                  : ""}
                {quotaRepair.throttledCount > 0 && quotaRepair.retriedCount > 0 ? ", " : ""}
                {quotaRepair.retriedCount > 0
                  ? `${quotaRepair.retriedCount} retried`
                  : ""}
              </span>
            )}
            {quotaRepair.repairRunCount > 0 && (
              <span className="hearth-kpi-sub-info" data-testid="netlog-kpi-repair">
                {" · "}
                {quotaRepair.repairedThreadsCount}{" "}
                {quotaRepair.repairedThreadsCount === 1 ? "archive repaired" : "archives repaired"}
              </span>
            )}
          </div>
        </div>

        <div className="hearth-kpi-card">
          <div className="hearth-kpi-label">Total Data Sent</div>
          <div className="hearth-kpi-value hearth-mono hearth-tabular">
            {formatByteCount(distribution.bytesSent)}
          </div>
          <div className="hearth-kpi-sub hearth-mono hearth-tabular">
            {formatByteCount(distribution.bytesReceived)} received
          </div>
        </div>

        <div className="hearth-kpi-card">
          <div className="hearth-kpi-label">Avg Latency</div>
          <div className="hearth-kpi-value hearth-mono hearth-tabular">
            {formatLatencyMs(distribution.avgLatencyMs)}
          </div>
          <div className="hearth-kpi-sub">
            {distribution.total > 0
              ? "Mean round-trip time"
              : "Awaiting activity"}
          </div>
        </div>

        <div className="hearth-kpi-card">
          <div className="hearth-kpi-label">Active Destinations</div>
          <div className="hearth-kpi-value hearth-mono hearth-tabular">
            {distribution.activeDestinations}
          </div>
          <div className="hearth-kpi-sub">
            {distribution.activeDestinations === 1
              ? "Unique host contacted"
              : "Unique hosts contacted"}
          </div>
        </div>
      </div>

      {/* 2. Traffic Distribution Bar */}
      <div className="hearth-net-dist-card" aria-label="Traffic distribution">
        <div className="hearth-net-dist-head">
          <span className="hearth-net-section-title">Traffic Distribution</span>
          <span className="hearth-net-dist-total hearth-mono hearth-tabular">
            {overallDistribution.total}{" "}
            {overallDistribution.total === 1 ? "request" : "requests"}
          </span>
        </div>

        <div
          className="hearth-dist-bar"
          role="img"
          aria-label={
            overallDistribution.total > 0
              ? distributionSegments
                  .filter((s) => s.count > 0)
                  .map((s) => `${s.label}: ${s.count} (${s.pct}%)`)
                  .join(", ")
              : "No network traffic recorded"
          }
        >
          {overallDistribution.total === 0 ? (
            <div className="hearth-dist-seg empty" style={{ width: "100%" }} />
          ) : (
            distributionSegments
              .filter((seg) => seg.count > 0)
              .map((seg) => (
                <div
                  key={seg.id}
                  className={`hearth-dist-seg ${seg.tone}`}
                  style={{ width: `${Math.max(seg.exactPct, 2)}%` }}
                  title={`${seg.label}: ${seg.count} (${seg.pct}%)`}
                />
              ))
          )}
        </div>

        <div className="hearth-dist-legend">
          {distributionSegments.map((seg) => (
            <div
              key={seg.id}
              className={`hearth-dist-legend-item${seg.count === 0 ? " muted" : ""}`}
            >
              <span className={`hearth-stat-dot ${seg.tone}`} aria-hidden="true" />
              <span className="hearth-dist-legend-label">{seg.label}</span>
              <span className="hearth-dist-legend-val hearth-mono hearth-tabular">
                {seg.count}
              </span>
              {overallDistribution.total > 0 && (
                <span className="hearth-dist-legend-pct hearth-mono hearth-tabular">
                  {seg.pct}%
                </span>
              )}
            </div>
          ))}
        </div>
      </div>

      {/* 3. Grouped Destination Summary */}
      <div className="hearth-net-dest-section">
        <div className="hearth-net-dest-section-head">
          <span className="hearth-net-section-title">Destinations</span>
          <span className="hearth-net-dest-count hearth-mono hearth-tabular">
            {destinations.length}{" "}
            {destinations.length === 1 ? "destination" : "destinations"}
          </span>
        </div>

        {destinations.length === 0 ? (
          <div className="hearth-net-empty hearth-net-empty-card">
            <Icon name="shield" size={20} />
            <p className="hearth-net-empty-text">
              {entries.length === 0
                ? "No outbound network requests recorded yet."
                : "No destinations match the selected scope filter."}
            </p>
            {entries.length > 0 && scopeFilter !== "all" && (
              <button
                type="button"
                className="hearth-netlog-refresh"
                onClick={() => setScopeFilter("all")}
              >
                Show all scopes
              </button>
            )}
          </div>
        ) : (
          <div className="hearth-dest-grid">
            {destinations.map((dest) => (
              <article
                key={dest.key}
                className="hearth-dest-card"
                data-host={dest.host}
              >
                <div className="hearth-dest-card-head">
                  <div className="hearth-dest-host-wrap">
                    <span className="hearth-dest-host hearth-mono">
                      {dest.host}
                    </span>
                    {dest.providers.length > 0 && (
                      <span className="hearth-dest-provider">
                        {dest.providers.join(" · ")}
                      </span>
                    )}
                  </div>
                  {dest.badge && <PrivacyBadge badge={dest.badge} />}
                </div>

                <div className="hearth-dest-purposes">
                  {dest.purposes.map((purpose) => (
                    <span
                      key={purpose}
                      className="hearth-badge hearth-badge-neutral"
                    >
                      {formatPurposeDisplayName(purpose)}
                    </span>
                  ))}
                  {dest.errorCount > 0 && (
                    <span className="hearth-badge hearth-badge-error hearth-tabular">
                      {dest.errorCount}{" "}
                      {dest.errorCount === 1 ? "error" : "errors"}
                    </span>
                  )}
                  {(dest.throttledCount > 0 || dest.retriedCount > 0) && (
                    <span className="hearth-badge hearth-badge-warn hearth-tabular">
                      {dest.throttledCount > 0
                        ? `${dest.throttledCount} throttled`
                        : `${dest.retriedCount} retried`}
                      {dest.throttledCount > 0 && dest.retriedCount > 0
                        ? ` · ${dest.retriedCount} retried`
                        : ""}
                    </span>
                  )}
                  {dest.repairCount > 0 && (
                    <span className="hearth-badge badge-lan hearth-tabular">
                      {dest.repairCount} archive{dest.repairCount === 1 ? "" : "s"} repaired
                    </span>
                  )}
                  {dest.approvedCount > 0 && (
                    <span className="hearth-badge hearth-badge-neutral">
                      User Approved
                    </span>
                  )}
                </div>

                <dl className="hearth-dest-metrics">
                  <div className="hearth-dest-metric">
                    <dt>Requests</dt>
                    <dd className="hearth-mono hearth-tabular">
                      {dest.requestCount}
                    </dd>
                  </div>
                  <div className="hearth-dest-metric">
                    <dt>Sent</dt>
                    <dd className="hearth-mono hearth-tabular">
                      {formatByteCount(dest.bytesSent)}
                    </dd>
                  </div>
                  <div className="hearth-dest-metric">
                    <dt>Avg Latency</dt>
                    <dd className="hearth-mono hearth-tabular">
                      {formatLatencyMs(dest.avgLatencyMs)}
                    </dd>
                  </div>
                  <div className="hearth-dest-metric">
                    <dt>Last Activity</dt>
                    <dd
                      className="hearth-mono hearth-tabular"
                      title={dest.lastActivityAt}
                    >
                      {formatNetworkTimestamp(dest.lastActivityAt)}
                    </dd>
                  </div>
                </dl>
              </article>
            ))}
          </div>
        )}
      </div>

      {/* 4. Collapsed-by-default Raw Request Inspector */}
      <details className="hearth-net-raw-disclosure">
        <summary className="hearth-net-raw-summary">
          <span className="hearth-net-raw-summary-main">
            <span className="hearth-net-section-title">
              Inspect recent requests
            </span>
            <span className="hearth-badge hearth-badge-neutral hearth-mono hearth-tabular">
              {rawFilteredEntries.length}
            </span>
          </span>
          <span className="hearth-net-raw-summary-hint">
            <span>Raw HTTP call log</span>
            <Icon name="chevronDown" size={14} />
          </span>
        </summary>

        <div className="hearth-net-raw-body">
          <div className="hearth-netlog-filters">
            <div className="hearth-netlog-controls">
              <select
                className="hearth-netlog-select"
                aria-label="Filter by request purpose"
                value={purposeFilter}
                onChange={(e) =>
                  setPurposeFilter(e.target.value as NetworkPurposeFilter)
                }
              >
                <option value="all">All purposes</option>
                {NETWORK_LOG_PURPOSES.map((p) => (
                  <option key={p} value={p}>
                    {formatPurposeDisplayName(p)}
                  </option>
                ))}
              </select>

              <select
                className="hearth-netlog-select"
                aria-label="Filter by request event"
                value={eventFilter}
                onChange={(e) =>
                  setEventFilter(e.target.value as NetworkEventFilter)
                }
              >
                <option value="all">All events</option>
                <option value="throttled">Throttled / Retried</option>
                <option value="repair">Archive Repair</option>
                <option value="errors">Errors only</option>
              </select>

              <input
                type="search"
                className="hearth-netlog-search"
                aria-label="Search network log"
                placeholder="Filter host, path, provider..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />

              {hasActiveRawFilters && (
                <button
                  type="button"
                  className="hearth-netlog-refresh"
                  onClick={resetFilters}
                >
                  Reset filters
                </button>
              )}
            </div>
          </div>

          <div className="hearth-net-table-wrap">
            {rawFilteredEntries.length === 0 ? (
              <div className="hearth-net-empty">
                <Icon name="shield" size={20} />
                <p className="hearth-net-empty-text">
                  {entries.length === 0
                    ? "No outbound network requests recorded yet."
                    : "No network log entries match the active filters."}
                </p>
              </div>
            ) : (
              <table className="hearth-net-table">
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Purpose</th>
                    <th>Provider</th>
                    <th>Request</th>
                    <th>Status</th>
                    <th className="hearth-net-col-num">Bytes (Out / In)</th>
                    <th className="hearth-net-col-num">Duration</th>
                    <th>Scope</th>
                  </tr>
                </thead>
                <tbody>
                  {rawFilteredEntries.map((entry) => {
                    const badge = classifyNetworkEntryPrivacy(entry);
                    const throttled = isEntryThrottled(entry);
                    const retried = isEntryRetried(entry);
                    const repair = isEntryRepair(entry);
                    const statusLabel =
                      entry.status_code !== null &&
                      entry.status_code !== undefined
                        ? String(entry.status_code)
                        : repair
                          ? "REPAIR"
                          : entry.error
                            ? "ERR"
                            : "—";
                    const isStatusError =
                      !throttled &&
                      (Boolean(entry.error) ||
                        (entry.status_code !== null &&
                          entry.status_code !== undefined &&
                          entry.status_code >= 400));
                    const isStatusOk =
                      !isStatusError &&
                      !throttled &&
                      entry.status_code !== null &&
                      entry.status_code !== undefined &&
                      entry.status_code >= 200 &&
                      entry.status_code < 300;

                    return (
                      <tr key={entry.id} data-entry-id={entry.id}>
                        <td
                          className="hearth-tabular hearth-mono hearth-net-time"
                          title={entry.created_at}
                        >
                          {formatNetworkTimestamp(entry.created_at)}
                        </td>
                        <td>
                          <span className="hearth-badge hearth-badge-neutral">
                            {repair
                              ? "Archive Repair"
                              : formatPurposeDisplayName(entry.purpose)}
                          </span>
                        </td>
                        <td className="hearth-net-provider">
                          {entry.provider_id}
                        </td>
                        <td className="hearth-mono hearth-net-request">
                          <div className="hearth-net-request-line">
                            <strong className="hearth-net-method">
                              {entry.method}
                            </strong>{" "}
                            <span className="hearth-net-host">
                              {entry.host}
                            </span>
                            <span className="hearth-net-path">
                              {entry.path}
                            </span>
                          </div>
                          {(throttled || retried || repair) && (
                            <div className="hearth-net-entry-tags">
                              {throttled && (
                                <span className="hearth-badge hearth-badge-warn">
                                  Throttled
                                </span>
                              )}
                              {retried && (
                                <span className="hearth-badge hearth-badge-warn hearth-tabular">
                                  Retry #{entry.retry_attempt}
                                </span>
                              )}
                              {repair && (
                                <span className="hearth-badge badge-lan hearth-tabular">
                                  {entry.repair_count ?? 0}{" "}
                                  {(entry.repair_count ?? 0) === 1
                                    ? "thread repaired"
                                    : "threads repaired"}
                                </span>
                              )}
                            </div>
                          )}
                          {entry.error && (
                            <div className="hearth-net-error-text">
                              {entry.error}
                            </div>
                          )}
                        </td>
                        <td className="hearth-tabular hearth-mono">
                          <span
                            className={`hearth-badge ${
                              throttled
                                ? "hearth-badge-warn"
                                : isStatusError
                                  ? "hearth-badge-error"
                                  : isStatusOk
                                    ? "badge-mac"
                                    : repair
                                      ? "badge-lan"
                                      : "hearth-badge-neutral"
                            }`}
                          >
                            {statusLabel}
                          </span>
                        </td>
                        <td className="hearth-tabular hearth-mono hearth-net-col-num hearth-net-metrics">
                          {formatByteCount(entry.bytes_sent)} /{" "}
                          {formatByteCount(entry.bytes_received)}
                        </td>
                        <td className="hearth-tabular hearth-mono hearth-net-col-num hearth-net-metrics">
                          {entry.duration_ms}ms
                        </td>
                        <td>
                          <div className="hearth-net-scope-cell">
                            {badge ? (
                              <PrivacyBadge badge={badge} />
                            ) : (
                              <span className="hearth-net-scope-empty">—</span>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </details>
    </section>
  );
}
