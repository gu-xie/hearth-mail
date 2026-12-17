import { useCallback, useEffect, useState } from "react";
import {
  hearthApi,
  type AppConfig,
  type CalDavAccountSummary,
  type CalDavPreset,
  type CalDavSyncResult,
  type CalDavTestResult,
  type CalendarConfig,
  type CalendarDefaultView,
  type CalendarWeekStart,
  type ConnectCalDavRequest,
  type TestCalDavRequest,
} from "../../contracts";
import { DEFAULT_SECONDARY_TIMEZONES } from "../calendar/calendarState";
import { Icon } from "../shared/Icon";
import {
  deviceNoun,
  isWindows,
  whatLeftMyDeviceTitle,
} from "../shared/platform";

export interface CalendarSettingsApi {
  listCaldavAccounts: () => Promise<CalDavAccountSummary[]>;
  testCaldavConnection: (req: TestCalDavRequest) => Promise<CalDavTestResult>;
  connectCaldavAccount: (
    req: ConnectCalDavRequest,
  ) => Promise<CalDavAccountSummary>;
  removeCaldavAccount: (
    accountId: string,
    deleteLocalCalendars?: boolean,
  ) => Promise<void>;
  syncCaldavCalendars: (accountId?: string) => Promise<CalDavSyncResult>;
}

export interface CalendarSettingsProps {
  config: AppConfig;
  onChange: (nextConfig: AppConfig) => void;
  caldavApi?: CalendarSettingsApi;
  onCalendarsChanged?: () => void;
}

const DEFAULT_CALENDAR_CONFIG: CalendarConfig = {
  default_view: "week",
  week_starts_on: "monday",
  work_day_start_hour: 9,
  work_day_end_hour: 18,
  secondary_timezones: ["pt"],
  caldav_accounts: [],
};

const PRESET_DEFAULTS: Record<
  CalDavPreset,
  { label: string; url: string; placeholder: string; hint: string }
> = {
  icloud: {
    label: "iCloud Calendar",
    url: "https://caldav.icloud.com/",
    placeholder: "https://caldav.icloud.com/",
    hint: "Use your Apple Account email and an app-specific password from account.apple.com.",
  },
  fastmail: {
    label: "Fastmail",
    url: "https://caldav.fastmail.com/dav/calendars/",
    placeholder: "https://caldav.fastmail.com/dav/calendars/",
    hint: "Use your Fastmail email and a CalDAV app password from Settings → Privacy & Security.",
  },
  nextcloud: {
    label: "Nextcloud",
    url: "",
    placeholder: "https://cloud.example.com/remote.php/dav/",
    hint: "Enter your Nextcloud server's DAV URL and an app password.",
  },
  custom: {
    label: "Custom CalDAV",
    url: "",
    placeholder: "https://caldav.example.com/dav/",
    hint: "Any standard RFC 4791 CalDAV server over HTTPS.",
  },
};

const HOUR_OPTIONS = Array.from({ length: 24 }, (_, hour) => ({
  value: hour,
  label: `${String(hour).padStart(2, "0")}:00`,
}));

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

const TAURI_CALDAV_API: CalendarSettingsApi = {
  listCaldavAccounts: (...args) => hearthApi.listCaldavAccounts(...args),
  testCaldavConnection: (...args) => hearthApi.testCaldavConnection(...args),
  connectCaldavAccount: (...args) => hearthApi.connectCaldavAccount(...args),
  removeCaldavAccount: (...args) => hearthApi.removeCaldavAccount(...args),
  syncCaldavCalendars: (...args) => hearthApi.syncCaldavCalendars(...args),
};

export function resolveCalendarConfig(config: AppConfig): CalendarConfig {
  const c = config.calendar;
  if (!c) return DEFAULT_CALENDAR_CONFIG;
  return {
    default_view: c.default_view ?? "week",
    week_starts_on: c.week_starts_on ?? "monday",
    work_day_start_hour:
      typeof c.work_day_start_hour === "number" ? c.work_day_start_hour : 9,
    work_day_end_hour:
      typeof c.work_day_end_hour === "number" ? c.work_day_end_hour : 18,
    secondary_timezones: Array.isArray(c.secondary_timezones)
      ? c.secondary_timezones
      : ["pt"],
    caldav_accounts: Array.isArray(c.caldav_accounts) ? c.caldav_accounts : [],
  };
}

export function CalendarSettings({
  config,
  onChange,
  caldavApi,
  onCalendarsChanged,
}: CalendarSettingsProps) {
  const calCfg = resolveCalendarConfig(config);
  const localOnlyMode = config.privacy.local_only_mode;
  const secretStoreName = isWindows()
    ? "Windows Credential Manager"
    : "macOS Keychain";

  const [accounts, setAccounts] = useState<CalDavAccountSummary[]>(() =>
    calCfg.caldav_accounts.map((acc) => ({
      id: acc.id,
      preset: acc.preset,
      display_name: acc.display_name,
      server_url: acc.server_url,
      username: acc.username,
      enabled: acc.enabled,
      has_password: true,
      last_synced_at: acc.last_synced_at ?? null,
      last_error: acc.last_error ?? null,
    })),
  );
  const [preset, setPreset] = useState<CalDavPreset>("icloud");
  const [displayName, setDisplayName] = useState("iCloud Calendar");
  const [serverUrl, setServerUrl] = useState(PRESET_DEFAULTS.icloud.url);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busyAction, setBusyAction] = useState<"test" | "connect" | "remove" | null>(
    null,
  );
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const busy = busyAction !== null;
  const resolvedApi: CalendarSettingsApi | null =
    caldavApi ?? (isTauriRuntime() ? TAURI_CALDAV_API : null);

  const refreshAccounts = useCallback(async () => {
    if (!resolvedApi) return;
    try {
      const list = await resolvedApi.listCaldavAccounts();
      if (Array.isArray(list)) {
        setAccounts(list);
      }
    } catch {
      // Keep config-derived accounts if backend listing is unavailable.
    }
  }, [resolvedApi]);

  useEffect(() => {
    void refreshAccounts();
  }, [refreshAccounts]);

  const updateCalendarConfig = (patch: Partial<CalendarConfig>) => {
    onChange({
      ...config,
      calendar: {
        ...calCfg,
        ...patch,
      },
    });
  };

  const handlePresetChange = (nextPreset: CalDavPreset) => {
    setPreset(nextPreset);
    const meta = PRESET_DEFAULTS[nextPreset];
    setDisplayName(meta.label);
    if (meta.url) {
      setServerUrl(meta.url);
    } else if (
      serverUrl === PRESET_DEFAULTS.icloud.url ||
      serverUrl === PRESET_DEFAULTS.fastmail.url
    ) {
      setServerUrl("");
    }
    setStatusMessage(null);
    setErrorMessage(null);
  };

  const handleToggleSecondaryTz = (tzId: string) => {
    const exists = calCfg.secondary_timezones.includes(tzId);
    const next = exists
      ? calCfg.secondary_timezones.filter((id) => id !== tzId)
      : [...calCfg.secondary_timezones, tzId];
    updateCalendarConfig({ secondary_timezones: next });
  };

  const handleTestConnection = async () => {
    if (!resolvedApi) {
      setErrorMessage("CalDAV connection testing requires the desktop app.");
      return;
    }
    setBusyAction("test");
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const res = await resolvedApi.testCaldavConnection({
        preset,
        server_url: serverUrl.trim(),
        username: username.trim(),
        password,
      });
      setStatusMessage(res.message);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleConnectAccount = async () => {
    if (!resolvedApi) {
      setErrorMessage("Connecting a CalDAV account requires the desktop app.");
      return;
    }
    setBusyAction("connect");
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const created = await resolvedApi.connectCaldavAccount({
        preset,
        display_name: displayName.trim() || PRESET_DEFAULTS[preset].label,
        server_url: serverUrl.trim(),
        username: username.trim(),
        password,
      });
      setPassword("");
      setUsername("");
      setStatusMessage(
        `Connected "${created.display_name}" and synced calendars directly to this ${deviceNoun()}.`,
      );
      await refreshAccounts();
      onCalendarsChanged?.();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSyncAccount = async (accountId?: string) => {
    if (!resolvedApi) return;
    setSyncingId(accountId ?? "all");
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const res = await resolvedApi.syncCaldavCalendars(accountId);
      if (res.errors.length > 0) {
        setErrorMessage(res.errors.join(" · "));
      } else {
        setStatusMessage(
          `Synced ${res.calendars_synced} calendar${res.calendars_synced === 1 ? "" : "s"} (${res.events_imported} new, ${res.events_updated} updated).`,
        );
      }
      await refreshAccounts();
      onCalendarsChanged?.();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setSyncingId(null);
    }
  };

  const handleRemoveAccount = async (accountId: string, deleteLocal: boolean) => {
    if (!resolvedApi) return;
    setBusyAction("remove");
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      await resolvedApi.removeCaldavAccount(accountId, deleteLocal);
      setConfirmRemoveId(null);
      setStatusMessage("Disconnected CalDAV account and removed credentials.");
      await refreshAccounts();
      onCalendarsChanged?.();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div>
      <div className="hearth-page-head">
        <div>
          <h1 className="hearth-page-h1">Calendar</h1>
          <p className="hearth-page-sub">
            Configure calendar defaults, secondary timezones, and optional direct
            CalDAV sync. Every event stays encrypted locally on this {deviceNoun()}.
          </p>
        </div>
      </div>

      {/* Section 1: Calendar Defaults */}
      <section
        className="hearth-section-card"
        data-setting-id="calendar-defaults"
      >
        <div className="hearth-section-head">
          <div>
            <h2 className="hearth-section-title">View & Working Hours</h2>
            <p className="hearth-section-desc">
              Saved in <code className="hearth-mono">[calendar]</code> inside{" "}
              <code className="hearth-mono">config.toml</code>.
            </p>
          </div>
        </div>

        <div className="hearth-form-grid">
          <label className="hearth-field">
            <span className="hearth-field-label">Default view</span>
            <select
              className="hearth-select"
              data-testid="calendar-default-view-select"
              value={calCfg.default_view}
              onChange={(e) =>
                updateCalendarConfig({
                  default_view: e.target.value as CalendarDefaultView,
                })
              }
            >
              <option value="week">Week</option>
              <option value="3day">3-Day</option>
              <option value="day">Day</option>
              <option value="month">Month</option>
              <option value="agenda">Agenda</option>
            </select>
          </label>

          <label className="hearth-field">
            <span className="hearth-field-label">Week starts on</span>
            <select
              className="hearth-select"
              data-testid="calendar-week-start-select"
              value={calCfg.week_starts_on}
              onChange={(e) =>
                updateCalendarConfig({
                  week_starts_on: e.target.value as CalendarWeekStart,
                })
              }
            >
              <option value="monday">Monday</option>
              <option value="sunday">Sunday</option>
            </select>
          </label>

          <label className="hearth-field">
            <span className="hearth-field-label">Working hours start</span>
            <select
              className="hearth-select"
              data-testid="calendar-work-start-select"
              value={calCfg.work_day_start_hour}
              onChange={(e) => {
                const start = Number(e.target.value);
                const end = Math.max(calCfg.work_day_end_hour, start + 1);
                updateCalendarConfig({
                  work_day_start_hour: start,
                  work_day_end_hour: Math.min(23, end),
                });
              }}
            >
              {HOUR_OPTIONS.slice(0, 23).map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>

          <label className="hearth-field">
            <span className="hearth-field-label">Working hours end</span>
            <select
              className="hearth-select"
              data-testid="calendar-work-end-select"
              value={calCfg.work_day_end_hour}
              onChange={(e) => {
                const end = Number(e.target.value);
                const start = Math.min(calCfg.work_day_start_hour, end - 1);
                updateCalendarConfig({
                  work_day_start_hour: Math.max(0, start),
                  work_day_end_hour: end,
                });
              }}
            >
              {HOUR_OPTIONS.slice(1).map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="hearth-field">
          <span className="hearth-field-label">
            Secondary timezone gutters (shown beside local time)
          </span>
          <div className="hearth-pill-row">
            {DEFAULT_SECONDARY_TIMEZONES.map((tz) => {
              const active = calCfg.secondary_timezones.includes(tz.id);
              return (
                <button
                  key={tz.id}
                  type="button"
                  className={`hearth-btn small${active ? " primary" : ""}`}
                  aria-pressed={active}
                  data-testid={`calendar-tz-toggle-${tz.id}`}
                  onClick={() => handleToggleSecondaryTz(tz.id)}
                >
                  <span>{tz.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      </section>

      {/* Section 2: Direct CalDAV Sync */}
      <section
        className="hearth-section-card"
        data-setting-id="calendar-caldav"
      >
        <div className="hearth-section-head">
          <div>
            <h2 className="hearth-section-title">Direct CalDAV Sync</h2>
            <p className="hearth-section-desc">
              Connect iCloud, Fastmail, Nextcloud, or any CalDAV server directly
              from this {deviceNoun()} with zero Hearth servers. App passwords live
              exclusively in {secretStoreName}; every request is logged in{" "}
              {whatLeftMyDeviceTitle()}. Private Event Notes never sync.
            </p>
          </div>
          {accounts.length > 0 && (
            <button
              type="button"
              className="hearth-btn small"
              disabled={localOnlyMode || syncingId !== null}
              data-testid="caldav-sync-all-btn"
              onClick={() => void handleSyncAccount()}
            >
              <Icon name="sync" size={12} />
              <span>{syncingId === "all" ? "Syncing…" : "Sync all"}</span>
            </button>
          )}
        </div>

        {localOnlyMode && (
          <div
            className="hearth-banner is-warn"
            role="status"
            data-testid="caldav-local-only-banner"
          >
            <Icon name="lock" size={14} />
            <span>
              Local-only mode is active in Privacy settings — direct CalDAV sync
              is paused with zero outbound calendar requests.
            </span>
          </div>
        )}

        {accounts.length > 0 && (
          <div className="hearth-list" data-testid="caldav-accounts-list">
            {accounts.map((acc) => (
              <div
                key={acc.id}
                className="hearth-list-row"
                data-testid={`caldav-account-row-${acc.id}`}
              >
                <div>
                  <div className="hearth-list-row-title">
                    {acc.display_name}{" "}
                    <span className="hearth-badge">
                      {PRESET_DEFAULTS[acc.preset]?.label ?? acc.preset}
                    </span>
                  </div>
                  <div className="hearth-list-row-sub">
                    {acc.username} · {acc.server_url}
                    {acc.last_synced_at
                      ? ` · Synced ${new Date(acc.last_synced_at).toLocaleString()}`
                      : " · Not synced yet"}
                  </div>
                  {acc.last_error && (
                    <div className="hearth-list-row-error" role="alert">
                      {acc.last_error}
                    </div>
                  )}
                </div>
                <div className="hearth-row-actions">
                  <button
                    type="button"
                    className="hearth-btn small"
                    disabled={localOnlyMode || syncingId !== null}
                    onClick={() => void handleSyncAccount(acc.id)}
                  >
                    <Icon name="sync" size={12} />
                    <span>{syncingId === acc.id ? "Syncing…" : "Sync"}</span>
                  </button>
                  {confirmRemoveId === acc.id ? (
                    <>
                      <button
                        type="button"
                        className="hearth-btn small"
                        disabled={busy}
                        onClick={() => void handleRemoveAccount(acc.id, false)}
                        title="Disconnect CalDAV account but keep already-synced local events"
                      >
                        <span>Keep local</span>
                      </button>
                      <button
                        type="button"
                        className="hearth-btn small danger"
                        disabled={busy}
                        onClick={() => void handleRemoveAccount(acc.id, true)}
                        title="Disconnect CalDAV account and delete its synced local calendars"
                      >
                        <span>{busyAction === "remove" ? "Removing…" : "Remove & delete"}</span>
                      </button>
                      <button
                        type="button"
                        className="hearth-btn small"
                        disabled={busy}
                        onClick={() => setConfirmRemoveId(null)}
                      >
                        <span>Cancel</span>
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="hearth-btn small danger"
                      disabled={busy}
                      onClick={() => setConfirmRemoveId(acc.id)}
                    >
                      <span>Disconnect</span>
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="hearth-form-stack">
          <div className="hearth-pill-row" role="group" aria-label="CalDAV provider preset">
            {(["icloud", "fastmail", "nextcloud", "custom"] as const).map((p) => (
              <button
                key={p}
                type="button"
                className={`hearth-btn small${preset === p ? " primary" : ""}`}
                aria-pressed={preset === p}
                data-testid={`caldav-preset-${p}`}
                onClick={() => handlePresetChange(p)}
              >
                {PRESET_DEFAULTS[p].label}
              </button>
            ))}
          </div>

          <p className="hearth-section-desc">{PRESET_DEFAULTS[preset].hint}</p>

          <div className="hearth-form-grid">
            <label className="hearth-field">
              <span className="hearth-field-label">Account label</span>
              <input
                type="text"
                className="hearth-input"
                data-testid="caldav-display-name-input"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="Work CalDAV"
              />
            </label>

            <label className="hearth-field">
              <span className="hearth-field-label">CalDAV server URL (HTTPS)</span>
              <input
                type="url"
                className="hearth-input"
                data-testid="caldav-server-url-input"
                value={serverUrl}
                onChange={(e) => setServerUrl(e.target.value)}
                placeholder={PRESET_DEFAULTS[preset].placeholder}
              />
            </label>

            <label className="hearth-field">
              <span className="hearth-field-label">Username / Email</span>
              <input
                type="text"
                className="hearth-input"
                data-testid="caldav-username-input"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="alex@example.com"
                autoComplete="off"
              />
            </label>

            <label className="hearth-field">
              <span className="hearth-field-label">
                App password (stored in {secretStoreName})
              </span>
              <input
                type="password"
                className="hearth-input"
                data-testid="caldav-password-input"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="xxxx-xxxx-xxxx-xxxx"
                autoComplete="new-password"
              />
            </label>
          </div>

          <div className="hearth-row-actions">
            <button
              type="button"
              className="hearth-btn small"
              disabled={
                busy ||
                localOnlyMode ||
                !serverUrl.trim() ||
                !username.trim() ||
                !password.trim()
              }
              data-testid="caldav-test-btn"
              onClick={() => void handleTestConnection()}
            >
              <span>{busyAction === "test" ? "Testing…" : "Test connection"}</span>
            </button>
            <button
              type="button"
              className="hearth-btn small primary"
              disabled={
                busy ||
                localOnlyMode ||
                !serverUrl.trim() ||
                !username.trim() ||
                !password.trim()
              }
              data-testid="caldav-connect-btn"
              onClick={() => void handleConnectAccount()}
            >
              <Icon name="calendar" size={12} />
              <span>{busyAction === "connect" ? "Connecting…" : "Connect & Sync"}</span>
            </button>
          </div>

          {statusMessage && (
            <div
              className="hearth-banner is-ok"
              role="status"
              data-testid="caldav-status-banner"
            >
              <Icon name="check" size={14} />
              <span>{statusMessage}</span>
            </div>
          )}

          {errorMessage && (
            <div
              className="hearth-banner is-error"
              role="alert"
              data-testid="caldav-error-banner"
            >
              <Icon name="warning" size={14} />
              <span>{errorMessage}</span>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
