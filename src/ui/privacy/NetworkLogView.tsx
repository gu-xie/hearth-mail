import { useCallback, useEffect, useMemo, useState } from "react";
import {
  HEARTH_EVENTS,
  hearthApi,
  listenHearthEvent,
  type NetworkLogEntry,
} from "../../contracts";
import { Icon } from "../shared/Icon";
import { PrivacyBadge } from "./PrivacyBadge.tsx";
import {
  NETWORK_LOG_PURPOSES,
  filterNetworkLog,
  formatByteCount,
  formatNetworkTimestamp,
  mergeNetworkLogEntry,
  summarizeNetworkLog,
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

const SCOPE_FILTERS: ReadonlyArray<{ id: NetworkScopeFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "on_this_mac", label: "On this Mac" },
  { id: "on_your_network", label: "LAN" },
  { id: "external_host", label: "Cloud" },
];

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

  const summary = useMemo(() => summarizeNetworkLog(entries), [entries]);
  const filteredEntries = useMemo(
    () =>
      filterNetworkLog(entries, {
        scope: scopeFilter,
        purpose: purposeFilter,
        search,
      }),
    [entries, scopeFilter, purposeFilter, search],
  );

  const hasActiveFilters =
    scopeFilter !== "all" || purposeFilter !== "all" || search.trim() !== "";

  function resetFilters() {
    setScopeFilter("all");
    setPurposeFilter("all");
    setSearch("");
  }

  return (
    <section
      className="hearth-netlog-root"
      aria-label="What Left My Mac Network Log"
    >
      <div className="hearth-netlog-header">
        <div>
          <h1 className="hearth-netlog-title">What Left My Mac</h1>
          <p className="hearth-netlog-sub">
            Every outbound mail sync, AI classification, draft request, OAuth
            exchange, and manual send is recorded locally in SQLite{" "}
            <code className="hearth-mono">network_log</code>.
          </p>
        </div>

        <div className="hearth-netlog-controls">
          {localOnlyMode && (
            <span className="hearth-badge badge-mac">
              <Icon name="lock" size={14} />
              <span>Local-Only Active</span>
            </span>
          )}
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

      <div className="hearth-net-stats">
        <div className="hearth-stat-tile">
          <div className="hearth-stat-label">
            <span className="hearth-stat-dot mac" aria-hidden="true" />
            <span>Stays on this Mac (Loopback)</span>
          </div>
          <div className="hearth-stat-val mac hearth-tabular">
            {summary.onThisMac}
          </div>
        </div>
        <div className="hearth-stat-tile">
          <div className="hearth-stat-label">
            <span className="hearth-stat-dot lan" aria-hidden="true" />
            <span>Stays on your network (LAN)</span>
          </div>
          <div className="hearth-stat-val lan hearth-tabular">
            {summary.onYourNetwork}
          </div>
        </div>
        <div className="hearth-stat-tile">
          <div className="hearth-stat-label">
            <span className="hearth-stat-dot cloud" aria-hidden="true" />
            <span>External / Cloud Hosts</span>
          </div>
          <div className="hearth-stat-val cloud hearth-tabular">
            {summary.externalHost}
          </div>
        </div>
      </div>

      <div className="hearth-netlog-filters">
        <div
          className="hearth-pill-group"
          role="group"
          aria-label="Filter by privacy scope"
        >
          {SCOPE_FILTERS.map((f) => (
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
                {p}
              </option>
            ))}
          </select>

          <input
            type="search"
            className="hearth-netlog-search"
            aria-label="Search network log"
            placeholder="Filter host, path, provider..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
      </div>

      {loadError && (
        <div className="hearth-net-error-banner" role="alert">
          Failed to load network log: {loadError}
        </div>
      )}

      <div className="hearth-net-table-wrap">
        {filteredEntries.length === 0 ? (
          <div className="hearth-net-empty">
            <Icon name="shield" size={20} />
            <p className="hearth-net-empty-text">
              {entries.length === 0
                ? "No outbound network requests recorded yet."
                : "No network log entries match the active filters."}
            </p>
            {entries.length > 0 && hasActiveFilters && (
              <button
                type="button"
                className="hearth-netlog-refresh"
                onClick={resetFilters}
              >
                Reset filters
              </button>
            )}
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
                <th>Scope &amp; Approval</th>
              </tr>
            </thead>
            <tbody>
              {filteredEntries.map((entry) => {
                const badge = classifyNetworkEntryPrivacy(entry);
                const statusLabel =
                  entry.status_code !== null && entry.status_code !== undefined
                    ? String(entry.status_code)
                    : entry.error
                      ? "ERR"
                      : "—";
                const isStatusError =
                  Boolean(entry.error) ||
                  (entry.status_code !== null &&
                    entry.status_code !== undefined &&
                    entry.status_code >= 400);
                const isStatusOk =
                  !isStatusError &&
                  entry.status_code !== null &&
                  entry.status_code !== undefined &&
                  entry.status_code >= 200 &&
                  entry.status_code < 300;

                return (
                  <tr key={entry.id}>
                    <td
                      className="hearth-tabular hearth-mono hearth-net-time"
                      title={entry.created_at}
                    >
                      {formatNetworkTimestamp(entry.created_at)}
                    </td>
                    <td>
                      <span className="hearth-badge hearth-badge-neutral hearth-mono">
                        {entry.purpose}
                      </span>
                    </td>
                    <td className="hearth-net-provider">{entry.provider_id}</td>
                    <td className="hearth-mono hearth-net-request">
                      <div className="hearth-net-request-line">
                        <strong className="hearth-net-method">
                          {entry.method}
                        </strong>{" "}
                        <span className="hearth-net-host">{entry.host}</span>
                        <span className="hearth-net-path">{entry.path}</span>
                      </div>
                      {entry.error && (
                        <div className="hearth-net-error-text">
                          {entry.error}
                        </div>
                      )}
                    </td>
                    <td className="hearth-tabular hearth-mono">
                      <span
                        className={`hearth-badge ${
                          isStatusError
                            ? "hearth-badge-error"
                            : isStatusOk
                              ? "badge-mac"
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
                        <PrivacyBadge badge={badge} />
                        {entry.user_approved && (
                          <span className="hearth-badge hearth-badge-neutral">
                            User Approved
                          </span>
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
    </section>
  );
}
