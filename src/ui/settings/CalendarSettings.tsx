import { useCallback, useEffect, useRef, useState } from "react";
import {
  hearthApi,
  type AppConfig,
  type CalDavAccountSummary,
  type CalDavPreset,
  type CalDavSyncResult,
  type CalDavTestResult,
  type Calendar,
  type CalendarConfig,
  type CalendarDefaultView,
  type CalendarWeekStart,
  type ConnectCalDavRequest,
  type GoogleCalendarAccountStatus,
  type GoogleCalendarSyncResult,
  type ImportIcsRequest,
  type ImportIcsResult,
  type TestCalDavRequest,
} from "../../contracts";
import {
  DEFAULT_SECONDARY_TIMEZONES,
  resolveDefaultCalendar,
} from "../calendar/calendarState";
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

export interface GoogleCalendarSettingsApi {
  listGoogleCalendarAccounts: () => Promise<GoogleCalendarAccountStatus[]>;
  connectGoogleCalendar: (
    accountId: string,
  ) => Promise<GoogleCalendarAccountStatus>;
  disconnectGoogleCalendar: (
    accountId: string,
    deleteLocalCalendars?: boolean,
  ) => Promise<void>;
  syncGoogleCalendars: (
    accountId?: string,
  ) => Promise<GoogleCalendarSyncResult>;
}

export interface CalendarIcsSettingsApi {
  listCalendars: () => Promise<Calendar[]>;
  importIcsEvents: (req: ImportIcsRequest) => Promise<ImportIcsResult>;
  exportCalendarIcs: (calendarId: string) => Promise<string>;
}

export interface CalendarSettingsProps {
  config: AppConfig;
  onChange: (nextConfig: AppConfig) => void;
  googleCalendarApi?: GoogleCalendarSettingsApi;
  caldavApi?: CalendarSettingsApi;
  icsApi?: CalendarIcsSettingsApi;
  onCalendarsChanged?: () => void;
}

const DEFAULT_CALENDAR_CONFIG: CalendarConfig = {
  default_view: "week",
  week_starts_on: "monday",
  work_day_start_hour: 9,
  work_day_end_hour: 18,
  secondary_timezones: ["pt"],
  default_calendar_id: null,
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

const TAURI_GOOGLE_CALENDAR_API: GoogleCalendarSettingsApi = {
  listGoogleCalendarAccounts: (...args) =>
    hearthApi.listGoogleCalendarAccounts(...args),
  connectGoogleCalendar: (...args) => hearthApi.connectGoogleCalendar(...args),
  disconnectGoogleCalendar: (...args) =>
    hearthApi.disconnectGoogleCalendar(...args),
  syncGoogleCalendars: (...args) => hearthApi.syncGoogleCalendars(...args),
};

const TAURI_CALDAV_API: CalendarSettingsApi = {
  listCaldavAccounts: (...args) => hearthApi.listCaldavAccounts(...args),
  testCaldavConnection: (...args) => hearthApi.testCaldavConnection(...args),
  connectCaldavAccount: (...args) => hearthApi.connectCaldavAccount(...args),
  removeCaldavAccount: (...args) => hearthApi.removeCaldavAccount(...args),
  syncCaldavCalendars: (...args) => hearthApi.syncCaldavCalendars(...args),
};

const TAURI_ICS_API: CalendarIcsSettingsApi = {
  listCalendars: () => hearthApi.listCalendars(),
  importIcsEvents: (req) => hearthApi.importIcsEvents(req),
  exportCalendarIcs: (calendarId) => hearthApi.exportCalendarIcs(calendarId),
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
    default_calendar_id: c.default_calendar_id ?? null,
    caldav_accounts: Array.isArray(c.caldav_accounts) ? c.caldav_accounts : [],
  };
}

export function CalendarSettings({
  config,
  onChange,
  googleCalendarApi,
  caldavApi,
  icsApi,
  onCalendarsChanged,
}: CalendarSettingsProps) {
  const calCfg = resolveCalendarConfig(config);
  const localOnlyMode = config.privacy.local_only_mode;
  const secretStoreName = isWindows()
    ? "Windows Credential Manager"
    : "macOS Keychain";

  const [googleAccounts, setGoogleAccounts] = useState<
    GoogleCalendarAccountStatus[]
  >([]);
  const [gcalBusyId, setGcalBusyId] = useState<string | null>(null);
  const [gcalConfirmDisconnectId, setGcalConfirmDisconnectId] = useState<
    string | null
  >(null);
  const icsInputRef = useRef<HTMLInputElement | null>(null);
  const [icsBusy, setIcsBusy] = useState(false);
  const [icsStatus, setIcsStatus] = useState<string | null>(null);
  const [icsError, setIcsError] = useState<string | null>(null);
  const resolvedIcsApi = icsApi ?? (isTauriRuntime() ? TAURI_ICS_API : null);
  const [availableCalendars, setAvailableCalendars] = useState<Calendar[]>([]);

  const refreshCalendars = useCallback(async () => {
    if (!resolvedIcsApi) return;
    try {
      const list = await resolvedIcsApi.listCalendars();
      if (Array.isArray(list)) {
        setAvailableCalendars(
          list.filter((c) => !c.is_read_only && !c.is_local_only && c.provider !== "local"),
        );
      }
    } catch {
      // Keep prior calendar list if backend listing is unavailable.
    }
  }, [resolvedIcsApi]);

  const notifyCalendarsChanged = useCallback(() => {
    void refreshCalendars();
    onCalendarsChanged?.();
  }, [refreshCalendars, onCalendarsChanged]);

  const handleImportIcsFile = useCallback(
    async (file: File) => {
      if (!resolvedIcsApi) return;
      setIcsBusy(true);
      setIcsStatus(null);
      setIcsError(null);
      try {
        const text = await file.text();
        const cals = await resolvedIcsApi.listCalendars();
        const target = resolveDefaultCalendar(cals, calCfg.default_calendar_id);
        if (!target) {
          setIcsError("Connect Google Calendar or a CalDAV calendar first to import events.");
          return;
        }
        const res = await resolvedIcsApi.importIcsEvents({
          calendar_id: target.id,
          ics_content: text,
        });
        const count = res.imported.length + res.updated_count;
        setIcsStatus(`Imported ${count} event${count === 1 ? "" : "s"} from ${file.name}.`);
        notifyCalendarsChanged();
      } catch (err) {
        setIcsError(
          err instanceof Error ? err.message : `Could not import ${file.name}.`,
        );
      } finally {
        setIcsBusy(false);
      }
    },
    [resolvedIcsApi, calCfg.default_calendar_id, notifyCalendarsChanged],
  );

  const handleExportPrimaryIcs = useCallback(async () => {
    if (!resolvedIcsApi) return;
    setIcsBusy(true);
    setIcsStatus(null);
    setIcsError(null);
    try {
      const cals = await resolvedIcsApi.listCalendars();
      const synced = cals.filter((c) => !c.is_local_only && c.provider !== "local");
      const primary =
        resolveDefaultCalendar(synced, calCfg.default_calendar_id) ??
        synced.find((c) => c.is_primary) ??
        synced[0];
      if (!primary) {
        setIcsError("No calendar available to export.");
        return;
      }
      const ics = await resolvedIcsApi.exportCalendarIcs(primary.id);
      const blob = new Blob([ics], { type: "text/calendar;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      try {
        const a = document.createElement("a");
        a.href = url;
        a.download = `${primary.name.toLowerCase().replace(/\s+/g, "-")}.ics`;
        a.click();
      } finally {
        URL.revokeObjectURL(url);
      }
      setIcsStatus(`Exported "${primary.name}" (.ics · private notes omitted).`);
    } catch (err) {
      setIcsError(
        err instanceof Error ? err.message : "Could not export calendar.",
      );
    } finally {
      setIcsBusy(false);
    }
  }, [resolvedIcsApi, calCfg.default_calendar_id]);
  const [gcalStatus, setGcalStatus] = useState<string | null>(null);
  const [gcalError, setGcalError] = useState<string | null>(null);
  const [caldavExpanded, setCaldavExpanded] = useState(
    () => calCfg.caldav_accounts.length > 0,
  );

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
  const resolvedGoogleApi: GoogleCalendarSettingsApi | null =
    googleCalendarApi ?? (isTauriRuntime() ? TAURI_GOOGLE_CALENDAR_API : null);
  const resolvedApi: CalendarSettingsApi | null =
    caldavApi ?? (isTauriRuntime() ? TAURI_CALDAV_API : null);

  const refreshGoogleAccounts = useCallback(async () => {
    if (!resolvedGoogleApi) return;
    try {
      const list = await resolvedGoogleApi.listGoogleCalendarAccounts();
      if (Array.isArray(list)) {
        setGoogleAccounts(list);
      }
    } catch {
      // Keep prior Google Calendar list if backend listing is unavailable.
    }
  }, [resolvedGoogleApi]);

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
    void refreshGoogleAccounts();
    void refreshAccounts();
    void refreshCalendars();
  }, [refreshGoogleAccounts, refreshAccounts, refreshCalendars]);

  const handleConnectGoogleCalendar = async (accountId: string) => {
    if (!resolvedGoogleApi) {
      setGcalError("Connecting Google Calendar requires the desktop app.");
      return;
    }
    setGcalBusyId(`connect:${accountId}`);
    setGcalError(null);
    setGcalStatus(null);
    try {
      const res = await resolvedGoogleApi.connectGoogleCalendar(accountId);
      setGcalStatus(
        `Connected Google Calendar for ${res.email} (${res.calendar_count} calendar${res.calendar_count === 1 ? "" : "s"}).`,
      );
      await refreshGoogleAccounts();
      notifyCalendarsChanged();
    } catch (err) {
      setGcalError(err instanceof Error ? err.message : String(err));
    } finally {
      setGcalBusyId(null);
    }
  };

  const handleSyncGoogleCalendar = async (accountId?: string) => {
    if (!resolvedGoogleApi) return;
    setGcalBusyId(`sync:${accountId ?? "all"}`);
    setGcalError(null);
    setGcalStatus(null);
    try {
      const res = await resolvedGoogleApi.syncGoogleCalendars(accountId);
      if (res.errors.length > 0) {
        setGcalError(res.errors.join(" · "));
      } else {
        setGcalStatus(
          `Synced ${res.calendars_synced} Google calendar${res.calendars_synced === 1 ? "" : "s"} (${res.events_imported} new, ${res.events_updated} updated, ${res.events_deleted} removed).`,
        );
      }
      await refreshGoogleAccounts();
      notifyCalendarsChanged();
    } catch (err) {
      setGcalError(err instanceof Error ? err.message : String(err));
    } finally {
      setGcalBusyId(null);
    }
  };

  const handleDisconnectGoogleCalendar = async (
    accountId: string,
    deleteLocal: boolean,
  ) => {
    if (!resolvedGoogleApi) return;
    setGcalBusyId(`disconnect:${accountId}`);
    setGcalError(null);
    setGcalStatus(null);
    try {
      await resolvedGoogleApi.disconnectGoogleCalendar(accountId, deleteLocal);
      setGcalConfirmDisconnectId(null);
      setGcalStatus(
        "Disconnected Google Calendar (your Gmail mail connection is unchanged).",
      );
      await refreshGoogleAccounts();
      notifyCalendarsChanged();
    } catch (err) {
      setGcalError(err instanceof Error ? err.message : String(err));
    } finally {
      setGcalBusyId(null);
    }
  };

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
      notifyCalendarsChanged();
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
      notifyCalendarsChanged();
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
      notifyCalendarsChanged();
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
            Connect Google Calendar with optional two-way sync, tune default
            views and secondary timezones, or add optional CalDAV calendars.
            Every event stays encrypted locally on this {deviceNoun()}.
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
            <span className="hearth-field-label">Default calendar</span>
            <select
              className="hearth-select"
              data-testid="calendar-default-calendar-select"
              value={
                calCfg.default_calendar_id &&
                availableCalendars.some((c) => c.id === calCfg.default_calendar_id)
                  ? calCfg.default_calendar_id
                  : ""
              }
              disabled={availableCalendars.length === 0}
              onChange={(e) =>
                updateCalendarConfig({
                  default_calendar_id: e.target.value || null,
                })
              }
            >
              {availableCalendars.length === 0 ? (
                <option value="">Connect a calendar below</option>
              ) : (
                <>
                  <option value="">Automatic (primary calendar)</option>
                  {availableCalendars.map((cal) => (
                    <option key={cal.id} value={cal.id}>
                      {cal.name}
                    </option>
                  ))}
                </>
              )}
            </select>
          </label>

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

      {/* Section 2: Google Calendar (Primary Integration) */}
      <section
        className="hearth-section-card"
        data-setting-id="calendar-google"
      >
        <div className="hearth-section-head">
          <div>
            <h2 className="hearth-section-title">Google Calendar</h2>
            <p className="hearth-section-desc">
              Native two-way sync via optional Google OAuth (
              <code className="hearth-mono">calendar.calendarlist.readonly</code>{" "}
              and <code className="hearth-mono">calendar.events</code>). Tokens
              are stored separately from Gmail mail tokens in {secretStoreName};
              edits never email attendees automatically. Private Event Notes
              never leave this {deviceNoun()}.
            </p>
          </div>
          {googleAccounts.some((a) => a.connected) && (
            <button
              type="button"
              className="hearth-btn small"
              disabled={localOnlyMode || gcalBusyId !== null}
              data-testid="gcal-sync-all-btn"
              onClick={() => void handleSyncGoogleCalendar()}
            >
              <Icon name="sync" size={12} />
              <span>
                {gcalBusyId === "sync:all" ? "Syncing…" : "Sync Google"}
              </span>
            </button>
          )}
        </div>

        {localOnlyMode && (
          <div
            className="hearth-banner is-warn"
            role="status"
            data-testid="gcal-local-only-banner"
          >
            <Icon name="lock" size={14} />
            <span>
              Local-only mode is active in Privacy settings — Google Calendar
              sync is paused with zero outbound requests.
            </span>
          </div>
        )}

        {googleAccounts.length === 0 ? (
          <p
            className="hearth-section-desc"
            data-testid="gcal-no-gmail-hint"
          >
            Connect a Gmail account in{" "}
            <strong>Accounts &amp; Connections</strong> first to enable Google
            Calendar sync.
          </p>
        ) : (
          <div className="hearth-list" data-testid="gcal-accounts-list">
            {googleAccounts.map((acc) => (
              <div
                key={acc.account_id}
                className="hearth-list-row"
                data-testid={`gcal-account-row-${acc.account_id}`}
              >
                <div>
                  <div className="hearth-list-row-title">
                    {acc.display_name || acc.email}{" "}
                    <span className="hearth-badge">
                      {acc.connected
                        ? `Connected · ${acc.calendar_count} cal${acc.calendar_count === 1 ? "" : "s"}`
                        : "Not connected"}
                    </span>
                  </div>
                  <div className="hearth-list-row-sub">
                    {acc.email}
                    {acc.connected && acc.last_synced_at
                      ? ` · Synced ${new Date(acc.last_synced_at).toLocaleString()}`
                      : ""}
                  </div>
                  {acc.last_error && (
                    <div className="hearth-list-row-error" role="alert">
                      {acc.last_error}
                    </div>
                  )}
                </div>
                <div className="hearth-row-actions">
                  {acc.connected ? (
                    <>
                      <button
                        type="button"
                        className="hearth-btn small"
                        disabled={localOnlyMode || gcalBusyId !== null}
                        data-testid={`gcal-sync-btn-${acc.account_id}`}
                        onClick={() =>
                          void handleSyncGoogleCalendar(acc.account_id)
                        }
                      >
                        <Icon name="sync" size={12} />
                        <span>
                          {gcalBusyId === `sync:${acc.account_id}`
                            ? "Syncing…"
                            : "Sync"}
                        </span>
                      </button>
                      {gcalConfirmDisconnectId === acc.account_id ? (
                        <>
                          <button
                            type="button"
                            className="hearth-btn small"
                            disabled={gcalBusyId !== null}
                            data-testid={`gcal-disconnect-keep-${acc.account_id}`}
                            onClick={() =>
                              void handleDisconnectGoogleCalendar(
                                acc.account_id,
                                false,
                              )
                            }
                          >
                            <span>Keep local</span>
                          </button>
                          <button
                            type="button"
                            className="hearth-btn small danger"
                            disabled={gcalBusyId !== null}
                            data-testid={`gcal-disconnect-delete-${acc.account_id}`}
                            onClick={() =>
                              void handleDisconnectGoogleCalendar(
                                acc.account_id,
                                true,
                              )
                            }
                          >
                            <span>Remove &amp; delete</span>
                          </button>
                          <button
                            type="button"
                            className="hearth-btn small"
                            disabled={gcalBusyId !== null}
                            data-testid={`gcal-disconnect-cancel-${acc.account_id}`}
                            onClick={() => setGcalConfirmDisconnectId(null)}
                          >
                            <span>Cancel</span>
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="hearth-btn small danger"
                          disabled={gcalBusyId !== null}
                          data-testid={`gcal-disconnect-btn-${acc.account_id}`}
                          onClick={() =>
                            setGcalConfirmDisconnectId(acc.account_id)
                          }
                        >
                          <span>Disconnect</span>
                        </button>
                      )}
                    </>
                  ) : acc.can_connect === false ? (
                    <span
                      className="hearth-badge"
                      data-testid={`gcal-connect-gated-${acc.account_id}`}
                    >
                      Pending Google verification
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="hearth-btn small primary"
                      disabled={localOnlyMode || gcalBusyId !== null}
                      data-testid={`gcal-connect-btn-${acc.account_id}`}
                      onClick={() =>
                        void handleConnectGoogleCalendar(acc.account_id)
                      }
                    >
                      <Icon name="calendar" size={12} />
                      <span>
                        {gcalBusyId === `connect:${acc.account_id}`
                          ? "Connecting…"
                          : "Connect Google Calendar"}
                      </span>
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        {gcalStatus && (
          <div
            className="hearth-banner is-ok"
            role="status"
            data-testid="gcal-status-banner"
          >
            <Icon name="check" size={14} />
            <span>{gcalStatus}</span>
          </div>
        )}

        {gcalError && (
          <div
            className="hearth-banner is-error"
            role="alert"
            data-testid="gcal-error-banner"
          >
            <Icon name="warning" size={14} />
            <span>{gcalError}</span>
          </div>
        )}
      </section>

      {/* Section 3: Other calendars (Direct CalDAV — Secondary / Collapsible) */}
      <details
        className="hearth-section-card hearth-caldav-disclosure"
        data-setting-id="calendar-caldav"
        open={caldavExpanded}
        onToggle={(e) =>
          setCaldavExpanded((e.currentTarget as HTMLDetailsElement).open)
        }
      >
        <summary className="hearth-disclosure-summary">
          <div>
            <h2 className="hearth-section-title">
              Other calendars (CalDAV)
            </h2>
            <p className="hearth-section-desc">
              Optional direct sync for iCloud, Fastmail, Nextcloud, or custom
              HTTPS CalDAV servers ({accounts.length} connected).
            </p>
          </div>
          <span className="hearth-count-pill">
            {caldavExpanded ? "Hide" : "Show"}
          </span>
        </summary>

        <div className="hearth-disclosure-body">
          <div className="hearth-section-head">
            <p className="hearth-section-desc">
              App passwords live exclusively in {secretStoreName}; every request
              is logged in {whatLeftMyDeviceTitle()}. Private Event Notes never
              sync.
            </p>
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
        </div>
      </details>

      <section className="hearth-section" data-testid="calendar-ics-section">
        <div className="hearth-section-head">
          <div>
            <h3 className="hearth-section-title">Import &amp; Export (.ics)</h3>
            <p className="hearth-section-desc">
              Import standard RFC 5545 calendar files into your primary calendar or
              export a local copy. Private Event Notes are always omitted from exports.
            </p>
          </div>
          <div className="hearth-row-actions">
            <input
              ref={icsInputRef}
              type="file"
              accept=".ics,text/calendar"
              hidden
              data-testid="calendar-ics-file-input"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handleImportIcsFile(file);
                e.target.value = "";
              }}
            />
            <button
              type="button"
              className="hearth-btn small"
              disabled={!resolvedIcsApi || icsBusy}
              data-testid="calendar-ics-import-btn"
              onClick={() => icsInputRef.current?.click()}
            >
              <Icon name="upload" size={12} />
              <span>Import .ics</span>
            </button>
            <button
              type="button"
              className="hearth-btn small"
              disabled={!resolvedIcsApi || icsBusy}
              data-testid="calendar-ics-export-btn"
              onClick={() => void handleExportPrimaryIcs()}
            >
              <Icon name="download" size={12} />
              <span>Export</span>
            </button>
          </div>
        </div>
        {icsStatus && (
          <div
            className="hearth-banner is-ok"
            role="status"
            data-testid="calendar-ics-status"
          >
            <Icon name="check" size={14} />
            <span>{icsStatus}</span>
          </div>
        )}
        {icsError && (
          <div
            className="hearth-banner is-error"
            role="alert"
            data-testid="calendar-ics-error"
          >
            <Icon name="warning" size={14} />
            <span>{icsError}</span>
          </div>
        )}
      </section>
    </div>
  );
}
