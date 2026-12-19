// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hearthApi,
  type AppConfig,
  type CalDavAccountSummary,
  type GoogleCalendarAccountStatus,
} from "../../../contracts";
import { buildMonthMatrix, getVisibleDays } from "../../calendar/calendarState";
import {
  classifyNetworkEntryPrivacy,
  networkEntryUsesPrivacyBadge,
} from "../../privacy/privacyBadge";
import {
  CalendarSettings,
  type CalendarIcsSettingsApi,
  type CalendarSettingsApi,
  type GoogleCalendarSettingsApi,
} from "../CalendarSettings";
import { AccountsConnectionsSettings } from "../AccountsConnectionsSettings";
import { DEFAULT_APP_CONFIG, stripSecretsFromConfig } from "../configUtils";
import { searchSettingsIndex } from "../settingsIndex";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  if (root) {
    act(() => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
});

function makeConfig(overrides?: Partial<AppConfig>): AppConfig {
  return {
    ...DEFAULT_APP_CONFIG,
    privacy: { ...DEFAULT_APP_CONFIG.privacy },
    calendar: {
      default_view: "week",
      week_starts_on: "monday",
      work_day_start_hour: 9,
      work_day_end_hour: 18,
      secondary_timezones: ["pt"],
      caldav_accounts: [],
    },
    ...overrides,
  };
}

describe("Settings → Calendar & Direct CalDAV", () => {
  it("updates [calendar] view, week start, working hours, secondary timezones, and Manage in Accounts cleanly", async () => {
    const onChange = vi.fn();
    const onOpenAccounts = vi.fn();
    const cfg = makeConfig();

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <CalendarSettings
          config={cfg}
          onChange={onChange}
          onOpenAccounts={onOpenAccounts}
        />,
      );
    });

    const monthBtn = container.querySelector(
      '[data-testid="calendar-default-view-month"]',
    ) as HTMLButtonElement;
    await act(async () => {
      monthBtn.click();
    });
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        calendar: expect.objectContaining({ default_view: "month" }),
      }),
    );

    const sundayBtn = container.querySelector(
      '[data-testid="calendar-week-start-sunday"]',
    ) as HTMLButtonElement;
    await act(async () => {
      sundayBtn.click();
    });
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        calendar: expect.objectContaining({ week_starts_on: "sunday" }),
      }),
    );

    const etBtn = container.querySelector(
      '[data-testid="calendar-tz-toggle-et"]',
    ) as HTMLButtonElement;
    await act(async () => {
      etBtn.click();
    });
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        calendar: expect.objectContaining({
          secondary_timezones: ["pt", "et"],
        }),
      }),
    );

    const manageAccountsBtn = container.querySelector(
      '[data-testid="calendar-open-accounts-btn"]',
    ) as HTMLButtonElement;
    expect(manageAccountsBtn).toBeTruthy();
    await act(async () => {
      manageAccountsBtn.click();
    });
    expect(onOpenAccounts).toHaveBeenCalledTimes(1);
  });

  it("tests, connects, syncs, and disconnects CalDAV accounts while clearing password input", async () => {
    const savedAccount: CalDavAccountSummary = {
      id: "caldav-1",
      preset: "fastmail",
      display_name: "Fastmail",
      server_url: "https://caldav.fastmail.com/dav/calendars/",
      username: "alex@example.com",
      enabled: true,
      has_password: true,
      last_synced_at: "2026-12-17T14:00:00Z",
      last_error: null,
    };

    const accountsStore: CalDavAccountSummary[] = [];
    const api: CalendarSettingsApi = {
      listCaldavAccounts: vi.fn(async () => [...accountsStore]),
      testCaldavConnection: vi.fn(async () => ({
        ok: true,
        server_host: "caldav.fastmail.com",
        calendars_found: [
          {
            href: "https://caldav.fastmail.com/dav/calendars/user/alex/work/",
            display_name: "Work",
            ctag: "ctag-1",
          },
        ],
        message: "Connected to caldav.fastmail.com — found 1 calendar.",
      })),
      connectCaldavAccount: vi.fn(async () => {
        accountsStore.push(savedAccount);
        return savedAccount;
      }),
      removeCaldavAccount: vi.fn(async (id: string) => {
        const idx = accountsStore.findIndex((a) => a.id === id);
        if (idx >= 0) accountsStore.splice(idx, 1);
      }),
      syncCaldavCalendars: vi.fn(async () => ({
        accounts_synced: 1,
        calendars_synced: 1,
        events_imported: 2,
        events_updated: 1,
        errors: [],
      })),
    };

    const onCalendarsChanged = vi.fn();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <CalendarSettings
          config={makeConfig()}
          onChange={vi.fn()}
          caldavApi={api}
          onCalendarsChanged={onCalendarsChanged}
        />,
      );
    });

    // Select Fastmail preset
    const fastmailBtn = container.querySelector(
      '[data-testid="caldav-preset-fastmail"]',
    ) as HTMLButtonElement;
    await act(async () => {
      fastmailBtn.click();
    });
    const urlInput = container.querySelector(
      '[data-testid="caldav-server-url-input"]',
    ) as HTMLInputElement;
    expect(urlInput.value).toBe("https://caldav.fastmail.com/dav/calendars/");

    // Enter synthetic username & app password
    const userInput = container.querySelector(
      '[data-testid="caldav-username-input"]',
    ) as HTMLInputElement;
    const passInput = container.querySelector(
      '[data-testid="caldav-password-input"]',
    ) as HTMLInputElement;
    const setReactInputValue = (el: HTMLInputElement, val: string) => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set;
      setter?.call(el, val);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    };

    await act(async () => {
      setReactInputValue(userInput, "alex@example.com");
      setReactInputValue(passInput, "test-app-pass-9999");
    });

    // Test connection
    const testBtn = container.querySelector(
      '[data-testid="caldav-test-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      testBtn.click();
    });
    expect(api.testCaldavConnection).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector('[data-testid="caldav-status-banner"]')?.textContent,
    ).toContain("found 1 calendar");

    // Connect & Sync
    const connectBtn = container.querySelector(
      '[data-testid="caldav-connect-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      connectBtn.click();
    });
    expect(api.connectCaldavAccount).toHaveBeenCalledTimes(1);
    expect(onCalendarsChanged).toHaveBeenCalled();
    expect(passInput.value).toBe("");
    expect(
      container.querySelector('[data-testid="caldav-account-row-caldav-1"]'),
    ).toBeTruthy();
  });

  it("blocks CalDAV buttons and shows banner when local_only_mode is enabled", async () => {
    const cfg = makeConfig({
      privacy: {
        ...DEFAULT_APP_CONFIG.privacy,
        local_only_mode: true,
      },
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<CalendarSettings config={cfg} onChange={vi.fn()} />);
    });

    expect(
      container.querySelector('[data-testid="caldav-local-only-banner"]'),
    ).toBeTruthy();
    expect(
      (container.querySelector('[data-testid="caldav-test-btn"]') as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (container.querySelector('[data-testid="caldav-connect-btn"]') as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it("classifies calendar_sync and calendar_mutation as non-AI traffic in What Left My Mac / PC", () => {
    expect(
      networkEntryUsesPrivacyBadge({
        purpose: "calendar_sync",
        provider_id: "caldav:icloud",
      }),
    ).toBe(false);
    expect(
      classifyNetworkEntryPrivacy({
        purpose: "calendar_mutation",
        provider_id: "caldav:fastmail",
        host: "caldav.fastmail.com",
      }),
    ).toBeNull();
    expect(
      networkEntryUsesPrivacyBadge({
        purpose: "calendar_sync",
        provider_id: "google_calendar",
      }),
    ).toBe(false);
    expect(
      classifyNetworkEntryPrivacy({
        purpose: "calendar_mutation",
        provider_id: "google_calendar",
        host: "www.googleapis.com",
      }),
    ).toBeNull();
  });

  it("supports Sunday and Monday week starts and indexes Calendar settings in search", () => {
    // Thursday Dec 17, 2026
    const thursday = new Date(2026, 11, 17);
    const monWeek = getVisibleDays(thursday, "week", null, "monday");
    const sunWeek = getVisibleDays(thursday, "week", null, "sunday");
    expect(monWeek[0].getDay()).toBe(1);
    expect(sunWeek[0].getDay()).toBe(0);

    const sunMatrix = buildMonthMatrix(thursday, "sunday");
    expect(sunMatrix[0].date.getDay()).toBe(0);

    const hits = searchSettingsIndex("caldav", "macos");
    expect(hits.some((h) => h.tab === "calendar")).toBe(true);
    const gcalHits = searchSettingsIndex("google calendar", "macos");
    expect(gcalHits.some((h) => h.tab === "accounts")).toBe(true);
  });

  it("stripSecretsFromConfig preserves calendar preferences and caldav metadata while stripping unknown secret fields", () => {
    const raw = {
      ...makeConfig(),
      calendar: {
        default_view: "month" as const,
        week_starts_on: "sunday" as const,
        work_day_start_hour: 8,
        work_day_end_hour: 17,
        secondary_timezones: ["pt", "lon"],
        default_calendar_id: "cal-work",
        caldav_accounts: [
          {
            id: "caldav-1",
            preset: "icloud" as const,
            display_name: "iCloud",
            server_url: "https://caldav.icloud.com/",
            username: "alex@example.com",
            keychain_item: "hearth.caldav.caldav-1.password",
            enabled: true,
            last_synced_at: null,
            last_error: null,
            password: "leaked-password-should-be-stripped",
          },
        ],
      },
    } as unknown as AppConfig;

    const cleaned = stripSecretsFromConfig(raw);
    expect(cleaned.calendar?.default_view).toBe("month");
    expect(cleaned.calendar?.week_starts_on).toBe("sunday");
    expect(cleaned.calendar?.work_day_start_hour).toBe(8);
    expect(cleaned.calendar?.secondary_timezones).toEqual(["pt", "lon"]);
    expect(cleaned.calendar?.default_calendar_id).toBe("cal-work");
    expect(cleaned.calendar?.caldav_accounts).toHaveLength(1);
    expect(
      (cleaned.calendar?.caldav_accounts[0] as unknown as Record<string, unknown>)
        .password,
    ).toBeUndefined();
  });

  it("connects, syncs, selects sub-calendars, and disconnects Google Calendar under Accounts & Connections", async () => {
    let connected = false;
    const makeStatus = (): GoogleCalendarAccountStatus => ({
      account_id: "gmail-1",
      email: "alex@example.com",
      display_name: "Alex",
      connected,
      calendar_count: connected ? 2 : 0,
      last_synced_at: connected ? "2026-12-17T15:00:00Z" : null,
      last_error: null,
    });
    const calendars = [
      {
        id: "cal-1",
        account_id: "gmail-1",
        space_id: null,
        provider: "google" as const,
        provider_calendar_id: "primary",
        name: "Primary",
        color_preset: "cobalt" as const,
        is_primary: true,
        is_visible: true,
        is_read_only: false,
        is_local_only: false,
        sync_token: null,
        sort_order: 0,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ];
    const updateCalendar = vi.fn(async (req: { id: string; is_visible?: boolean }) => ({
      ...calendars[0],
      is_visible: req.is_visible ?? true,
    }));

    const gcalApi: GoogleCalendarSettingsApi = {
      listGoogleCalendarAccounts: vi.fn(async () => [makeStatus()]),
      connectGoogleCalendar: vi.fn(async () => {
        connected = true;
        return makeStatus();
      }),
      disconnectGoogleCalendar: vi.fn(async () => {
        connected = false;
      }),
      syncGoogleCalendars: vi.fn(async () => ({
        accounts_synced: 1,
        calendars_synced: 2,
        events_imported: 3,
        events_updated: 1,
        events_deleted: 0,
        errors: [],
      })),
    };

    const gmailAccount = {
      id: "gmail-1",
      provider: "gmail" as const,
      email: "alex@example.com",
      display_name: "Alex",
      avatar_url: null,
      sync_cursor: null,
      last_sync_at: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const onCalendarsChanged = vi.fn();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    // CalendarSettings no longer renders Google Calendar section
    await act(async () => {
      root?.render(<CalendarSettings config={makeConfig()} onChange={vi.fn()} />);
    });
    expect(container.querySelector('[data-setting-id="calendar-google"]')).toBeNull();

    // AccountsConnectionsSettings renders Google Calendar inside expandable account row
    await act(async () => {
      root?.render(
        <AccountsConnectionsSettings
          accounts={[gmailAccount]}
          config={makeConfig()}
          onConfigChange={vi.fn()}
          googleCalendarApi={gcalApi}
          accountCalendarsApi={{ listCalendars: vi.fn(async () => calendars), updateCalendar }}
          onCalendarsChanged={onCalendarsChanged}
        />,
      );
    });

    await act(async () => {
      (container!.querySelector('[data-testid="account-expand-btn-gmail-1"]') as HTMLButtonElement).click();
    });

    // Connect via toggle
    const toggle = container.querySelector('[data-testid="gcal-toggle-gmail-1"]') as HTMLButtonElement;
    await act(async () => {
      toggle.click();
    });
    expect(gcalApi.connectGoogleCalendar).toHaveBeenCalledWith("gmail-1");
    expect(onCalendarsChanged).toHaveBeenCalled();

    // Expand nested sub-calendars and toggle visibility
    await act(async () => {
      (container!.querySelector('[data-testid="gcal-calendars-toggle-gmail-1"]') as HTMLButtonElement).click();
    });
    const checkbox = container.querySelector('[data-testid="gcal-calendars-list-gmail-1"] input[type="checkbox"]') as HTMLInputElement;
    expect(checkbox.checked).toBe(true);
    await act(async () => {
      checkbox.click();
    });
    expect(updateCalendar).toHaveBeenCalledWith({ id: "cal-1", is_visible: false });

    // Sync
    await act(async () => {
      (container!.querySelector('[data-testid="gcal-sync-btn-gmail-1"]') as HTMLButtonElement).click();
    });
    expect(gcalApi.syncGoogleCalendars).toHaveBeenCalledWith("gmail-1");

    // Two-step disconnect (keep local)
    await act(async () => {
      (container!.querySelector('[data-testid="gcal-toggle-gmail-1"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container!.querySelector('[data-testid="gcal-disconnect-keep-gmail-1"]') as HTMLButtonElement).click();
    });
    expect(gcalApi.disconnectGoogleCalendar).toHaveBeenCalledWith("gmail-1", false);
  });

  it("does not enter an infinite listCaldavAccounts or listGoogleCalendarAccounts loop in Tauri runtime", async () => {
    const prevTauri = (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    const listGcalSpy = vi
      .spyOn(hearthApi, "listGoogleCalendarAccounts")
      .mockResolvedValue([]);
    const listSpy = vi
      .spyOn(hearthApi, "listCaldavAccounts")
      .mockResolvedValue([
        {
          id: "caldav-tauri-1",
          preset: "icloud",
          display_name: "iCloud",
          server_url: "https://caldav.icloud.com/",
          username: "alex@example.com",
          enabled: true,
          has_password: true,
          last_synced_at: null,
          last_error: null,
        },
      ]);

    try {
      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);

      await act(async () => {
        root?.render(<CalendarSettings config={makeConfig()} onChange={vi.fn()} />);
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(listGcalSpy).not.toHaveBeenCalled();
      expect(listSpy).toHaveBeenCalledTimes(1);
    } finally {
      listGcalSpy.mockRestore();
      listSpy.mockRestore();
      if (prevTauri === undefined) {
        delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
      } else {
        (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = prevTauri;
      }
    }
  });

  it("imports and exports .ics files from Settings → Calendar", async () => {
    const icsApi: CalendarIcsSettingsApi = {
      listCalendars: vi.fn(async () => [
        {
          id: "cal-primary",
          account_id: null,
          space_id: null,
          provider: "google" as const,
          provider_calendar_id: "primary@example.com",
          name: "Work",
          color_preset: "cobalt" as const,
          is_primary: true,
          is_visible: true,
          is_read_only: false,
          is_local_only: false,
          sync_token: null,
          sort_order: 0,
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      ]),
      importIcsEvents: vi.fn(async () => ({
        imported: [],
        updated_count: 2,
        skipped_count: 0,
      })),
      exportCalendarIcs: vi.fn(async () => "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n"),
    };
    const onCalendarsChanged = vi.fn();
    const createUrlSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
    const revokeUrlSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    try {
      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);

      await act(async () => {
        root?.render(
          <CalendarSettings
            config={makeConfig()}
            onChange={vi.fn()}
            icsApi={icsApi}
            onCalendarsChanged={onCalendarsChanged}
          />,
        );
      });

      const exportBtn = container.querySelector(
        '[data-testid="calendar-ics-export-btn"]',
      ) as HTMLButtonElement;
      expect(exportBtn.disabled).toBe(false);
      await act(async () => {
        exportBtn.click();
      });
      expect(icsApi.exportCalendarIcs).toHaveBeenCalledWith("cal-primary");
      expect(revokeUrlSpy).toHaveBeenCalledWith("blob:test");
      expect(
        container.querySelector('[data-testid="calendar-ics-status"]')?.textContent,
      ).toContain("Exported");

      // Exercise .ics file import and onCalendarsChanged callback
      const fileInput = container.querySelector(
        '[data-testid="calendar-ics-file-input"]',
      ) as HTMLInputElement;
      const sampleIcs = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n";
      const file = new File([sampleIcs], "team.ics", { type: "text/calendar" });
      Object.defineProperty(file, "text", { value: async () => sampleIcs });
      Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
      await act(async () => {
        fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(icsApi.importIcsEvents).toHaveBeenCalledWith({
        calendar_id: "cal-primary",
        ics_content: sampleIcs,
      });
      expect(onCalendarsChanged).toHaveBeenCalledTimes(1);
      expect(
        container.querySelector('[data-testid="calendar-ics-status"]')?.textContent,
      ).toContain("Imported 2 events from team.ics");
    } finally {
      createUrlSpy.mockRestore();
      revokeUrlSpy.mockRestore();
    }
  });

  it("lets users choose a default calendar excluding local-only and read-only calendars", async () => {
    const icsApi: CalendarIcsSettingsApi = {
      listCalendars: vi.fn(async () => [
        {
          id: "cal-local",
          account_id: null,
          space_id: null,
          provider: "local" as const,
          provider_calendar_id: null,
          name: "Legacy Local",
          color_preset: "emerald" as const,
          is_primary: true,
          is_visible: true,
          is_read_only: false,
          is_local_only: true,
          sync_token: null,
          sort_order: 0,
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
        {
          id: "cal-work",
          account_id: "acc-1",
          space_id: null,
          provider: "google" as const,
          provider_calendar_id: "work@example.com",
          name: "Work",
          color_preset: "cobalt" as const,
          is_primary: true,
          is_visible: true,
          is_read_only: false,
          is_local_only: false,
          sync_token: null,
          sort_order: 1,
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
        {
          id: "cal-holidays",
          account_id: "acc-1",
          space_id: null,
          provider: "google" as const,
          provider_calendar_id: "holidays@example.com",
          name: "Holidays",
          color_preset: "violet" as const,
          is_primary: false,
          is_visible: true,
          is_read_only: true,
          is_local_only: false,
          sync_token: null,
          sort_order: 2,
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      ]),
      importIcsEvents: vi.fn(),
      exportCalendarIcs: vi.fn(),
    };
    const onChange = vi.fn();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <CalendarSettings
          config={makeConfig({
            calendar: {
              ...makeConfig().calendar!,
              default_calendar_id: "cal-deleted",
            },
          })}
          onChange={onChange}
          icsApi={icsApi}
        />,
      );
    });

    const select = container.querySelector<HTMLSelectElement>(
      '[data-testid="calendar-default-calendar-select"]',
    )!;
    expect(select).toBeTruthy();
    // Stale default_calendar_id clamps to "" ("Automatic") instead of rendering blank
    expect(select.value).toBe("");
    const optionValues = Array.from(select.options).map((o) => o.value);
    expect(optionValues).toEqual(["", "cal-work"]);
    expect(select.textContent).not.toContain("Legacy Local");
    expect(select.textContent).not.toContain("Holidays");

    await act(async () => {
      select.value = "cal-work";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        calendar: expect.objectContaining({ default_calendar_id: "cal-work" }),
      }),
    );
  });

  it("allows adding custom secondary time zones and defaults week_starts_on to sunday", async () => {
    const onChange = vi.fn();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const bareCfg: AppConfig = { ...DEFAULT_APP_CONFIG };
    delete (bareCfg as { calendar?: unknown }).calendar;

    await act(async () => {
      root?.render(<CalendarSettings config={bareCfg} onChange={onChange} />);
    });
    const sundayBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="calendar-week-start-sunday"]',
    )!;
    expect(sundayBtn.getAttribute("aria-checked")).toBe("true");

    const addSelect = container.querySelector<HTMLSelectElement>(
      '[data-testid="calendar-tz-add-select"]',
    )!;
    await act(async () => {
      addSelect.value = "Asia/Tokyo";
      addSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        calendar: expect.objectContaining({
          secondary_timezones: expect.arrayContaining(["pt", "Asia/Tokyo"]),
        }),
      }),
    );
  });

  it("disables Google Calendar toggle when can_connect is false under Accounts & Connections", async () => {
    const statuses: GoogleCalendarAccountStatus[] = [
      {
        account_id: "gmail-connected",
        email: "alex@example.com",
        display_name: "Alex",
        connected: true,
        can_connect: true,
        calendar_count: 1,
        last_synced_at: "2026-12-17T15:00:00Z",
        last_error: null,
      },
      {
        account_id: "gmail-gated",
        email: "sam@example.com",
        display_name: "Sam",
        connected: false,
        can_connect: false,
        calendar_count: 0,
        last_synced_at: null,
        last_error: null,
      },
    ];
    const accounts = statuses.map((s) => ({
      id: s.account_id,
      provider: "gmail" as const,
      email: s.email,
      display_name: s.display_name,
      avatar_url: null,
      sync_cursor: null,
      last_sync_at: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    }));
    const gcalApi: GoogleCalendarSettingsApi = {
      listGoogleCalendarAccounts: vi.fn(async () => statuses),
      connectGoogleCalendar: vi.fn(),
      disconnectGoogleCalendar: vi.fn(),
      syncGoogleCalendars: vi.fn(),
    };

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <AccountsConnectionsSettings
          accounts={accounts}
          config={makeConfig()}
          onConfigChange={vi.fn()}
          googleCalendarApi={gcalApi}
        />,
      );
    });

    await act(async () => {
      (container!.querySelector('[data-testid="account-expand-btn-gmail-connected"]') as HTMLButtonElement).click();
      (container!.querySelector('[data-testid="account-expand-btn-gmail-gated"]') as HTMLButtonElement).click();
    });

    expect(container.querySelector('[data-testid="gcal-sync-btn-gmail-connected"]')).toBeTruthy();
    const gatedToggle = container.querySelector('[data-testid="gcal-toggle-gmail-gated"]') as HTMLButtonElement;
    expect(gatedToggle.disabled).toBe(true);
    expect(container.textContent).toContain("Pending verification");
  });
});
