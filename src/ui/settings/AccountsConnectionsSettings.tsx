import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import "./connectionMotion.css";
import {
  HEARTH_EVENTS,
  hearthApi,
  listenHearthEvent,
  type Account,
  type AppConfig,
  type Calendar,
  type ConnectionsHealth,
  type ContactSourcesStatus,
  type DraftSyncState,
  type GmailOAuthClientStatus,
  type GoogleCalendarAccountStatus,
  type GooglePeopleAccountStatus,
  type ImapConnectionTestResult,
  type ImapPreset,
  type ProviderHealth,
  type UpdateCalendarRequest,
} from "../../contracts";
import { calendarColorClass } from "../calendar/calendarState";
import { clearAccountLocalDrafts } from "../compose/localDraftStore";
import type { GoogleCalendarSettingsApi } from "./CalendarSettings";
import type { ContactsSettingsApi } from "./ContactsSettings";
import { Icon, ProviderLogo } from "../shared/Icon";
import {
  deviceNoun,
  secretStoreName,
} from "../shared/platform";
import {
  DefaultMailAppRow,
  type DefaultMailAppApi,
} from "./DefaultMailAppRow";
import {
  AiServerDiscovery,
  GOOGLE_APP_PASSWORDS_URL,
  GoogleSignInButton,
  GoogleSignInDisclosure,
  GoogleWorkspaceAuthFallback,
  PROVIDER_PICKER_PRESETS,
  ImapAccountForm,
  accountHealthById,
  classifyGoogleSignInError,
  defaultConnectionsApi,
  defaultGmailSetupApi,
  defaultImapSetupApi,
  formatImapPresetLabel,
  getImapPresetMeta,
  isGoogleAuthFailureResult,
  isTauriRuntime,
  normalizeAppPassword,
  summarizeHealth,
  syncLabel,
  tokenLabel,
  tokenTone,
  useGmailConnect,
  type AiDiscoveryApi,
  type ConnectionsApi,
  type GmailSetupApi,
  type HealthTone,
  type ImapSetupApi,
} from "../onboarding";

export interface DraftSyncSettingsApi {
  getState: () => Promise<DraftSyncState>;
  setAccountEnabled: (accountId: string, enabled: boolean) => Promise<DraftSyncState>;
}

export interface AccountCalendarsApi {
  listCalendars: () => Promise<Calendar[]>;
  updateCalendar: (req: UpdateCalendarRequest) => Promise<Calendar>;
}

export interface AccountsConnectionsSettingsProps {
  accounts: readonly Account[];
  gmailSetupApi?: GmailSetupApi;
  imapSetupApi?: ImapSetupApi;
  /** Initial OAuth client status (tests / SSR). */
  initialClientStatus?: GmailOAuthClientStatus;
  /** With both set, the tab also shows AI server discovery. */
  config?: AppConfig;
  onConfigChange?: (next: AppConfig) => void;
  aiDiscoveryApi?: AiDiscoveryApi;
  connectionsApi?: ConnectionsApi;
  /** Initial health snapshot (tests / SSR); otherwise loaded from the backend. */
  initialHealth?: ConnectionsHealth;
  /** Called after an account is added, updated, or removed so the inbox can refresh. */
  onAccountsChanged?: () => void;
  onRerunSetup?: () => Promise<"opened" | "accounts">;
  /** Optional IMAP account ID to immediately open the inline reconnect form for. */
  initialReconnectAccountId?: string | null;
  /** Optional aliases disclosure card rendered cleanly between Mail accounts and Diagnostics. */
  aliasesSection?: ReactNode;
  /** Optional override for OS default mail app queries/updates (tests / SSR). */
  defaultMailApi?: DefaultMailAppApi | null;
  /** @deprecated Draft sync is enabled by default for Gmail and no longer renders a separate toggle row. */
  draftSyncApi?: DraftSyncSettingsApi;
  /** @deprecated Draft sync is enabled by default for Gmail. */
  initialDraftSyncState?: DraftSyncState | null;
  /** @deprecated Draft sync is enabled by default for Gmail. */
  onDraftSyncStateChange?: (next: DraftSyncState) => void;
  /** Optional Google Calendar API override for tests / previews. */
  googleCalendarApi?: GoogleCalendarSettingsApi;
  /** Optional calendar list/visibility API override for tests / previews. */
  accountCalendarsApi?: AccountCalendarsApi;
  /** Optional Contacts API override for managing Google Contacts per account. */
  contactsApi?: ContactsSettingsApi;
  /** Called whenever Google Calendar connection or calendar visibility changes. */
  onCalendarsChanged?: () => void;
}

const TONE_CLASS: Record<HealthTone, string> = {
  ok: "ok",
  warn: "warn",
  error: "error",
  neutral: "neutral",
};

function overallHealthTone(
  chips: ReadonlyArray<{ tone: HealthTone }>,
  healthError: string | null,
): HealthTone {
  if (healthError || chips.some((c) => c.tone === "error")) return "error";
  if (chips.some((c) => c.tone === "warn")) return "warn";
  if (chips.some((c) => c.tone === "ok")) return "ok";
  return "neutral";
}

function accountProviderBadge(
  account: Account,
  preset: ImapPreset | null | undefined,
  imapHost: string | null | undefined,
): string {
  if (account.provider === "gmail") {
    return "Gmail (Google sign-in)";
  }
  if (account.provider === "outlook") return "Outlook";
  if (preset && preset !== "other") {
    return `${formatImapPresetLabel(preset)} (IMAP)`;
  }
  return imapHost ? `IMAP · ${imapHost}` : "IMAP";
}

export function AccountsConnectionsSettings({
  accounts,
  gmailSetupApi = defaultGmailSetupApi(),
  imapSetupApi = defaultImapSetupApi(),
  initialClientStatus,
  config,
  onConfigChange,
  aiDiscoveryApi,
  connectionsApi,
  initialHealth,
  onAccountsChanged,
  onRerunSetup,
  initialReconnectAccountId = null,
  aliasesSection,
  defaultMailApi,
  googleCalendarApi,
  accountCalendarsApi,
  contactsApi,
  onCalendarsChanged,
}: AccountsConnectionsSettingsProps) {
  const [clientStatus, setClientStatus] = useState<GmailOAuthClientStatus | null>(
    initialClientStatus ?? initialHealth?.gmail_client ?? null,
  );
  const gmail = useGmailConnect(gmailSetupApi);
  const handledGmailConnectIdRef = useRef<string | null>(null);

  // Inline IMAP add-account flow inside Settings
  const [addImapOpen, setAddImapOpen] = useState(false);
  const [addImapPreset, setAddImapPreset] = useState<ImapPreset | null>(null);
  const [addImapStage, setAddImapStage] = useState<"picker" | "app_password" | "signin">("picker");

  // Inline IMAP Reconnect state (AC 11)
  const [reconnectAccountId, setReconnectAccountId] = useState<string | null>(
    initialReconnectAccountId,
  );
  useEffect(() => {
    if (initialReconnectAccountId) {
      setReconnectAccountId(initialReconnectAccountId);
    }
  }, [initialReconnectAccountId]);
  const [reconnectPassword, setReconnectPassword] = useState("");
  const [showReconnectPassword, setShowReconnectPassword] = useState(false);
  const [reconnectBusy, setReconnectBusy] = useState(false);
  const [reconnectError, setReconnectError] = useState<string | null>(null);
  const [reconnectTestResult, setReconnectTestResult] =
    useState<ImapConnectionTestResult | null>(null);

  // Inline Switch Gmail OAuth -> App Password state (Gu's decision #1)
  const [switchAccountId, setSwitchAccountId] = useState<string | null>(null);
  const [switchPassword, setSwitchPassword] = useState("");
  const [showSwitchPassword, setShowSwitchPassword] = useState(false);
  const [switchBusy, setSwitchBusy] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [switchTestResult, setSwitchTestResult] =
    useState<ImapConnectionTestResult | null>(null);

  const [imapNotice, setImapNotice] = useState<string | null>(null);
  const localOnlyMode = Boolean(config?.privacy.local_only_mode);

  // Per-account expandable service settings (Mail, Google Calendar + sub-calendars, Google Contacts)
  const [expandedAccountIds, setExpandedAccountIds] = useState<Record<string, boolean>>({});
  const [expandedCalendarListIds, setExpandedCalendarListIds] = useState<Record<string, boolean>>({});
  const [syncingMailId, setSyncingMailId] = useState<string | null>(null);

  const resolvedGoogleCalApi = useMemo<GoogleCalendarSettingsApi | null>(
    () =>
      googleCalendarApi ??
      (isTauriRuntime()
        ? {
            listGoogleCalendarAccounts: () => hearthApi.listGoogleCalendarAccounts(),
            connectGoogleCalendar: (id) => hearthApi.connectGoogleCalendar(id),
            disconnectGoogleCalendar: (id, del) => hearthApi.disconnectGoogleCalendar(id, del),
            syncGoogleCalendars: (id) => hearthApi.syncGoogleCalendars(id),
          }
        : null),
    [googleCalendarApi],
  );

  const resolvedCalendarsApi = useMemo<AccountCalendarsApi | null>(
    () =>
      accountCalendarsApi ??
      (isTauriRuntime()
        ? {
            listCalendars: () => hearthApi.listCalendars(),
            updateCalendar: (req) => hearthApi.updateCalendar(req),
          }
        : null),
    [accountCalendarsApi],
  );

  const resolvedContactsApi = useMemo<ContactsSettingsApi | null>(
    () =>
      contactsApi ??
      (isTauriRuntime()
        ? {
            listForgottenContacts: () => hearthApi.listForgottenContacts(),
            restoreContact: (email) => hearthApi.restoreContact(email),
            getContactIndexStatus: () => hearthApi.getContactIndexStatus(),
            getContactSourcesStatus: () => hearthApi.getContactSourcesStatus(),
            setMacosContactsEnabled: (enabled) => hearthApi.setMacosContactsEnabled(enabled),
            refreshMacosContacts: () => hearthApi.refreshMacosContacts(),
            setGooglePeopleContactsEnabled: (id, enabled) =>
              hearthApi.setGooglePeopleContactsEnabled(id, enabled),
            refreshGooglePeopleContacts: (id) => hearthApi.refreshGooglePeopleContacts(id),
            grantGooglePeopleContactsAccess: (id) =>
              hearthApi.grantGooglePeopleContactsAccess(id),
          }
        : null),
    [contactsApi],
  );

  const [googleCalAccounts, setGoogleCalAccounts] = useState<GoogleCalendarAccountStatus[]>([]);
  const [allCalendars, setAllCalendars] = useState<Calendar[]>([]);
  const [gcalBusyId, setGcalBusyId] = useState<string | null>(null);
  const [gcalConfirmDisconnectId, setGcalConfirmDisconnectId] = useState<string | null>(null);
  const [gcalNoticeByAccount, setGcalNoticeByAccount] = useState<
    Record<string, { error: boolean; text: string }>
  >({});

  const [contactSources, setContactSources] = useState<ContactSourcesStatus | null>(null);
  const [peopleBusyByAccount, setPeopleBusyByAccount] = useState<
    Record<string, "enabling" | "disabling" | "refreshing" | "granting">
  >({});
  const [peopleNoticeByAccount, setPeopleNoticeByAccount] = useState<
    Record<string, { error: boolean; text: string }>
  >({});

  const refreshAccountServices = useCallback(async () => {
    await Promise.all([
      Promise.resolve(resolvedGoogleCalApi?.listGoogleCalendarAccounts?.())
        .then((list) => {
          if (Array.isArray(list)) setGoogleCalAccounts(list);
        })
        .catch(() => {}),
      Promise.resolve(resolvedCalendarsApi?.listCalendars?.())
        .then((list) => {
          if (Array.isArray(list)) setAllCalendars(list);
        })
        .catch(() => {}),
      Promise.resolve(resolvedContactsApi?.getContactSourcesStatus?.())
        .then((status) => {
          if (status) setContactSources(status);
        })
        .catch(() => {}),
    ]);
  }, [resolvedGoogleCalApi, resolvedCalendarsApi, resolvedContactsApi]);

  const serviceAccountKey = accounts.map((a) => `${a.id}:${a.provider}`).join(",");
  useEffect(() => {
    void refreshAccountServices();
  }, [refreshAccountServices, serviceAccountKey]);

  useEffect(() => {
    if (!isTauriRuntime() || contactsApi) return;
    let active = true;
    let unlisten: (() => void) | null = null;
    void Promise.resolve(
      listenHearthEvent(HEARTH_EVENTS.CONTACT_SOURCES_UPDATED, (next) => {
        if (active) setContactSources(next);
      }),
    )
      .then((fn) => {
        if (active) unlisten = fn;
        else fn();
      })
      .catch(() => {});
    return () => {
      active = false;
      unlisten?.();
    };
  }, [contactsApi]);

  const googleCalByAccountId = useMemo(() => {
    const map = new Map<string, GoogleCalendarAccountStatus>();
    for (const acc of googleCalAccounts) map.set(acc.account_id, acc);
    return map;
  }, [googleCalAccounts]);

  const googlePeopleByAccountId = useMemo(() => {
    const map = new Map<string, GooglePeopleAccountStatus>();
    for (const acc of contactSources?.google_people ?? []) map.set(acc.account_id, acc);
    return map;
  }, [contactSources]);

  const toggleAccountExpanded = (accountId: string) => {
    setExpandedAccountIds((prev) => ({ ...prev, [accountId]: !prev[accountId] }));
  };

  const handleSyncMailAccount = async (accountId: string) => {
    if (!isTauriRuntime()) return;
    setSyncingMailId(accountId);
    try {
      await hearthApi.triggerSync(accountId);
      await reload();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setSyncingMailId(null);
    }
  };

  const handleConnectGoogleCalendar = async (accountId: string) => {
    if (!resolvedGoogleCalApi) return;
    setGcalBusyId(`connect:${accountId}`);
    setGcalNoticeByAccount((prev) => {
      const next = { ...prev };
      delete next[accountId];
      return next;
    });
    try {
      const res = await resolvedGoogleCalApi.connectGoogleCalendar(accountId);
      setGcalNoticeByAccount((prev) => ({
        ...prev,
        [accountId]: {
          error: false,
          text: `Connected (${res.calendar_count} calendar${res.calendar_count === 1 ? "" : "s"}).`,
        },
      }));
      await refreshAccountServices();
      onCalendarsChanged?.();
    } catch (err) {
      setGcalNoticeByAccount((prev) => ({
        ...prev,
        [accountId]: { error: true, text: err instanceof Error ? err.message : String(err) },
      }));
    } finally {
      setGcalBusyId(null);
    }
  };

  const handleSyncGoogleCalendar = async (accountId: string) => {
    if (!resolvedGoogleCalApi) return;
    setGcalBusyId(`sync:${accountId}`);
    try {
      const res = await resolvedGoogleCalApi.syncGoogleCalendars(accountId);
      setGcalNoticeByAccount((prev) => ({
        ...prev,
        [accountId]:
          res.errors.length > 0
            ? { error: true, text: res.errors.join(" · ") }
            : {
                error: false,
                text: `Synced ${res.calendars_synced} calendar${res.calendars_synced === 1 ? "" : "s"} (${res.events_imported} new, ${res.events_updated} updated).`,
              },
      }));
      await refreshAccountServices();
      onCalendarsChanged?.();
    } catch (err) {
      setGcalNoticeByAccount((prev) => ({
        ...prev,
        [accountId]: { error: true, text: err instanceof Error ? err.message : String(err) },
      }));
    } finally {
      setGcalBusyId(null);
    }
  };

  const handleDisconnectGoogleCalendar = async (accountId: string, deleteLocal: boolean) => {
    if (!resolvedGoogleCalApi) return;
    setGcalBusyId(`disconnect:${accountId}`);
    try {
      await resolvedGoogleCalApi.disconnectGoogleCalendar(accountId, deleteLocal);
      setGcalConfirmDisconnectId(null);
      setGcalNoticeByAccount((prev) => ({
        ...prev,
        [accountId]: { error: false, text: "Google Calendar disconnected." },
      }));
      await refreshAccountServices();
      onCalendarsChanged?.();
    } catch (err) {
      setGcalNoticeByAccount((prev) => ({
        ...prev,
        [accountId]: { error: true, text: err instanceof Error ? err.message : String(err) },
      }));
    } finally {
      setGcalBusyId(null);
    }
  };

  const handleToggleCalendarVisibility = async (cal: Calendar) => {
    if (!resolvedCalendarsApi) return;
    const nextVisible = !cal.is_visible;
    setAllCalendars((prev) =>
      prev.map((c) => (c.id === cal.id ? { ...c, is_visible: nextVisible } : c)),
    );
    try {
      await resolvedCalendarsApi.updateCalendar({ id: cal.id, is_visible: nextVisible });
      onCalendarsChanged?.();
    } catch (err) {
      setAllCalendars((prev) =>
        prev.map((c) => (c.id === cal.id ? { ...c, is_visible: cal.is_visible } : c)),
      );
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleToggleGooglePeople = async (acct: GooglePeopleAccountStatus) => {
    if (!resolvedContactsApi) return;
    const nextEnabled = !acct.enabled;
    if (nextEnabled && (!acct.eligible || !acct.authorized)) return;
    setPeopleBusyByAccount((prev) => ({
      ...prev,
      [acct.account_id]: nextEnabled ? "enabling" : "disabling",
    }));
    try {
      const next = await resolvedContactsApi.setGooglePeopleContactsEnabled(
        acct.account_id,
        nextEnabled,
      );
      setContactSources(next);
      setPeopleNoticeByAccount((prev) => ({
        ...prev,
        [acct.account_id]: {
          error: false,
          text: nextEnabled
            ? "Google contacts sync enabled."
            : "Google contacts turned off and imported contacts removed.",
        },
      }));
    } catch (err) {
      setPeopleNoticeByAccount((prev) => ({
        ...prev,
        [acct.account_id]: { error: true, text: err instanceof Error ? err.message : String(err) },
      }));
    } finally {
      setPeopleBusyByAccount((prev) => {
        const copy = { ...prev };
        delete copy[acct.account_id];
        return copy;
      });
    }
  };

  const handleRefreshGooglePeople = async (acct: GooglePeopleAccountStatus) => {
    if (!resolvedContactsApi) return;
    setPeopleBusyByAccount((prev) => ({ ...prev, [acct.account_id]: "refreshing" }));
    try {
      const next = await resolvedContactsApi.refreshGooglePeopleContacts(acct.account_id);
      setContactSources(next);
    } catch (err) {
      setPeopleNoticeByAccount((prev) => ({
        ...prev,
        [acct.account_id]: { error: true, text: err instanceof Error ? err.message : String(err) },
      }));
    } finally {
      setPeopleBusyByAccount((prev) => {
        const copy = { ...prev };
        delete copy[acct.account_id];
        return copy;
      });
    }
  };

  const handleGrantGooglePeople = async (acct: GooglePeopleAccountStatus) => {
    if (!resolvedContactsApi || !acct.eligible) return;
    setPeopleBusyByAccount((prev) => ({ ...prev, [acct.account_id]: "granting" }));
    try {
      const next = await resolvedContactsApi.grantGooglePeopleContactsAccess(acct.account_id);
      setContactSources(next);
    } catch (err) {
      setPeopleNoticeByAccount((prev) => ({
        ...prev,
        [acct.account_id]: { error: true, text: err instanceof Error ? err.message : String(err) },
      }));
    } finally {
      setPeopleBusyByAccount((prev) => {
        const copy = { ...prev };
        delete copy[acct.account_id];
        return copy;
      });
    }
  };

  const handleClientStatusChange = useCallback((next: GmailOAuthClientStatus) => {
    setClientStatus(next);
  }, []);

  useEffect(() => {
    if (initialClientStatus || clientStatus !== null) return;
    let active = true;
    gmailSetupApi
      .getStatus()
      .then((s) => {
        if (active) handleClientStatusChange(s);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [gmailSetupApi, initialClientStatus, clientStatus, handleClientStatusChange]);

  useEffect(() => {
    if (gmail.phase === "connected" && gmail.account) {
      if (handledGmailConnectIdRef.current !== gmail.account.id) {
        handledGmailConnectIdRef.current = gmail.account.id;
        onAccountsChanged?.();
      }
    }
  }, [gmail.phase, gmail.account, onAccountsChanged]);

  const api = useMemo(
    () => connectionsApi ?? defaultConnectionsApi(accounts, config),
    [connectionsApi, accounts, config],
  );
  const [health, setHealth] = useState<ConnectionsHealth | null>(initialHealth ?? null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [aiCheck, setAiCheck] = useState<ProviderHealth | "checking" | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState<string | null>(null);
  const [disconnectingId, setDisconnectingId] = useState<string | null>(null);
  const [disconnectNotice, setDisconnectNotice] = useState<{
    tone: "green" | "amber";
    message: string;
  } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmSetup, setConfirmSetup] = useState(false);
  const [resettingSetup, setResettingSetup] = useState(false);
  const [setupMessage, setSetupMessage] = useState<string | null>(null);
  const [setupError, setSetupError] = useState<string | null>(null);

  const rerunSetup = async () => {
    if (!onRerunSetup || resettingSetup) return;
    setResettingSetup(true);
    setSetupError(null);
    setSetupMessage(null);
    try {
      const result = await onRerunSetup();
      setConfirmSetup(false);
      if (result === "accounts") {
        setSetupMessage("Setup was reset. Remove your existing accounts in Accounts & Connections before running setup again. Accounts, cached mail, and credentials have not been removed.");
      }
    } catch (err) {
      setSetupError(`Could not reset setup: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setResettingSetup(false);
    }
  };

  const reload = useCallback(async () => {
    try {
      const nextHealth = await api.getHealth();
      setHealth(nextHealth);
      if (!initialClientStatus && nextHealth.gmail_client) {
        handleClientStatusChange(nextHealth.gmail_client);
      }
      setHealthError(null);
    } catch (err) {
      setHealthError(err instanceof Error ? err.message : String(err));
    }
  }, [api, initialClientStatus, handleClientStatusChange]);

  // Reload on mount, when accounts or config change, and after a sign-in finishes.
  const accountKey = accounts
    .map((a) => `${a.id}:${a.provider}:${a.last_sync_at ?? ""}`)
    .join(",");
  const configKey = config
    ? `${config.classifier.active}|${config.drafting.active}|${config.privacy.local_only_mode}`
    : "";
  useEffect(() => {
    if (initialHealth) return;
    void reload();
  }, [reload, initialHealth, accountKey, configKey, gmail.phase, clientStatus?.hearth_oauth_available]);

  // Reflect live auth-revocation and sync-health transitions in Settings immediately.
  useEffect(() => {
    if (initialHealth || !isTauriRuntime()) return;
    let active = true;
    const unlisteners: Array<() => void> = [];
    const register = (promise: Promise<() => void>) => {
      void promise
        .then((fn) => {
          if (active) unlisteners.push(fn);
          else fn();
        })
        .catch(() => {});
    };
    register(
      listenHearthEvent(HEARTH_EVENTS.ACCOUNT_AUTH_CHANGED, () => {
        if (active) void reload();
      }),
    );
    register(
      listenHearthEvent(HEARTH_EVENTS.SYNC_HEALTH_CHANGED, () => {
        if (active) void reload();
      }),
    );
    return () => {
      active = false;
      for (const unlisten of unlisteners) {
        unlisten();
      }
    };
  }, [initialHealth, reload]);

  const byId = accountHealthById(health);
  const chips = health ? summarizeHealth(health) : [];
  const healthTone = overallHealthTone(chips, healthError);
  const healthSummary = healthError
    ? "Could not read connection health"
    : !health
      ? "Checking…"
      : chips
          .filter((c) => c.tone !== "neutral" || c.id === "mail")
          .map((c) => c.value)
          .join(" · ");

  const disconnect = async (accountId: string, email: string) => {
    setActionError(null);
    setDisconnectNotice(null);
    setDisconnectingId(accountId);
    try {
      const result = await api.removeAccount(accountId);
      await clearAccountLocalDrafts(accountId).catch(() => {});
      setConfirmDisconnect(null);
      if (reconnectAccountId === accountId) setReconnectAccountId(null);
      if (switchAccountId === accountId) setSwitchAccountId(null);
      if (result && result.revoke_error) {
        setDisconnectNotice({
          tone: "amber",
          message: `Disconnected ${email} and cleared local data, but revoking Google OAuth access failed (${result.revoke_error}). You can revoke access at myaccount.google.com/permissions.`,
        });
      } else if (result && result.revoked) {
        setDisconnectNotice({
          tone: "green",
          message: `Disconnected ${email}, revoked Google OAuth access, and cleared local data.`,
        });
      } else {
        setDisconnectNotice({
          tone: "green",
          message: `Disconnected ${email} and cleared local data.`,
        });
      }
      onAccountsChanged?.();
      await reload();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setDisconnectingId(null);
    }
  };

  const openReconnectForm = (accountId: string) => {
    setReconnectAccountId(accountId);
    setReconnectPassword("");
    setShowReconnectPassword(false);
    setReconnectError(null);
    setReconnectTestResult(null);
    setSwitchAccountId(null);
    setImapNotice(null);
  };

  const submitReconnect = async (account: Account) => {
    const normalized = normalizeAppPassword(reconnectPassword);
    if (!normalized) {
      setReconnectError("Paste a new app password to reconnect.");
      return;
    }
    setReconnectBusy(true);
    setReconnectError(null);
    setReconnectTestResult(null);
    try {
      const res = await imapSetupApi.reconnectAccount({
        account_id: account.id,
        app_password: normalized,
      });
      setReconnectTestResult(res.test_result);
      if (!res.ok) {
        if (!isGoogleAuthFailureResult(res.imap_config?.preset, res.test_result)) {
          setReconnectError(
            res.test_result.error || "Could not verify the new app password. Nothing was saved.",
          );
        }
        return;
      }
      setReconnectPassword("");
      setReconnectAccountId(null);
      setReconnectTestResult(null);
      setImapNotice(`Reconnected ${account.email}. Sync is resuming.`);
      onAccountsChanged?.();
      await reload();
    } catch (err) {
      setReconnectError(err instanceof Error ? err.message : String(err));
    } finally {
      setReconnectBusy(false);
    }
  };

  const openSwitchForm = (accountId: string) => {
    setSwitchAccountId(accountId);
    setSwitchPassword("");
    setShowSwitchPassword(false);
    setSwitchError(null);
    setSwitchTestResult(null);
    setReconnectAccountId(null);
    setImapNotice(null);
  };

  const submitSwitchToAppPassword = async (account: Account) => {
    const normalized = normalizeAppPassword(switchPassword);
    if (!normalized) {
      setSwitchError("Enter a 16-letter Google app password to switch.");
      return;
    }
    setSwitchBusy(true);
    setSwitchError(null);
    setSwitchTestResult(null);
    try {
      const res = await imapSetupApi.switchToAppPassword({
        account_id: account.id,
        app_password: normalized,
        preset: "gmail",
      });
      setSwitchTestResult(res.test_result);
      if (!res.ok) {
        if (!isGoogleAuthFailureResult("gmail", res.test_result)) {
          setSwitchError(
            res.test_result.error ||
              "Connection test failed. Your existing Google OAuth account was left unchanged.",
          );
        }
        return;
      }
      setSwitchPassword("");
      setSwitchAccountId(null);
      setSwitchTestResult(null);
      setImapNotice(
        `Switched ${account.email} to app password. Your existing threads remain intact.`,
      );
      onAccountsChanged?.();
      await reload();
    } catch (err) {
      setSwitchError(err instanceof Error ? err.message : String(err));
    } finally {
      setSwitchBusy(false);
    }
  };

  const testAi = async () => {
    const profileId = health?.classifier?.profile_id;
    if (!profileId) return;
    setAiCheck("checking");
    try {
      setAiCheck(await api.checkClassifier(profileId));
    } catch (err) {
      setAiCheck({
        provider_id: profileId,
        status: "unavailable",
        message: err instanceof Error ? err.message : String(err),
        checked_at: new Date().toISOString(),
      });
    }
  };

  const hearthOAuthAvailable = Boolean(
    clientStatus?.hearth_oauth_available ?? health?.gmail_client?.hearth_oauth_available,
  );
  const gmailSigningIn = gmail.phase === "starting" || gmail.phase === "waiting";
  const selectedAddMeta = addImapPreset ? getImapPresetMeta(addImapPreset) : null;


  return (
    <div>
      <h1 className="hearth-page-h1">Accounts &amp; Connections</h1>
      <p className="hearth-page-sub">
        {hearthOAuthAvailable
          ? "Mail accounts (Sign in with Google or IMAP + app password), credentials, and local AI discovery."
          : "Mail accounts (IMAP + app password), credentials, and local AI discovery."}{" "}
        Passwords and tokens stay exclusively in {secretStoreName()}.
      </p>

      <DefaultMailAppRow api={defaultMailApi} />

      <div className="hearth-section-card" data-setting-id="accounts-list">
        <div className="hearth-section-head">
          <span className="hearth-section-title">Mail accounts</span>
          <div className="hearth-accounts-head-actions">
            <button
              type="button"
              className={`hearth-btn small${hearthOAuthAvailable ? "" : " primary"}`}
              onClick={() => {
                setAddImapOpen((prev) => !prev);
                setAddImapStage("picker");
                setAddImapPreset(null);
                setImapNotice(null);
              }}
            >
              {addImapOpen ? "Close" : "Add mail account"}
            </button>
          </div>
        </div>

        {hearthOAuthAvailable && (
          <div
            className="hearth-google-signin-box"
            data-testid="settings-google-signin-box"
          >
            <GoogleSignInDisclosure
              onOpenExternalUrl={(url) => gmailSetupApi.openUrl(url)}
              testId="settings-google-signin-disclosure"
            />
            <GoogleSignInButton
              testId="settings-hearth-google-signin-btn"
              disabled={gmailSigningIn}
              label={
                gmail.phase === "starting"
                  ? "Opening Google…"
                  : gmail.phase === "waiting"
                    ? "Waiting for Google…"
                    : "Sign in with Google"
              }
              onClick={() => void gmail.connect()}
            />
          </div>
        )}

        {addImapOpen && (
          <div className="hearth-account-inline-panel" data-testid="settings-add-imap-panel">
            {addImapStage === "picker" && (
              <>
                <div className="hearth-account-inline-head">
                  <span className="hearth-account-inline-title">
                    Add a mail account (IMAP + app password)
                  </span>
                </div>
                <div className="hearth-provider-grid" role="group" aria-label="Mail providers">
                  {PROVIDER_PICKER_PRESETS.map((provider) => (
                    <button
                      key={provider.preset}
                      type="button"
                      className="hearth-provider-tile"
                      data-provider-preset={provider.preset}
                      onClick={() => {
                        setAddImapPreset(provider.preset);
                        setAddImapStage(
                          provider.skipsAppPasswordGuide ? "signin" : "app_password",
                        );
                      }}
                    >
                      <span className="hearth-provider-tile-head">
                        <span className="hearth-provider-tile-badge" aria-hidden="true">
                          <ProviderLogo preset={provider.preset} />
                        </span>
                        <Icon name="forward" size={14} />
                      </span>
                      <span className="hearth-provider-tile-title">{provider.label}</span>
                      <span className="hearth-provider-tile-sub">{provider.subtitle}</span>
                    </button>
                  ))}
                </div>
              </>
            )}

            {addImapStage === "app_password" && selectedAddMeta && (
              <>
                <div className="hearth-account-inline-head">
                  <span className="hearth-account-inline-title">
                    Get an app password for {selectedAddMeta.label}
                  </span>
                  {selectedAddMeta.appPasswordUrl && (
                    <button
                      type="button"
                      className="hearth-btn small primary"
                      onClick={() => {
                        void imapSetupApi
                          .openUrl(selectedAddMeta.appPasswordUrl!)
                          .catch((err) =>
                            setActionError(err instanceof Error ? err.message : String(err)),
                          );
                      }}
                    >
                      <span>{selectedAddMeta.appPasswordLinkLabel ?? "Open provider page"}</span>
                      <Icon name="popout" size={14} />
                    </button>
                  )}
                </div>
                <ol className="hearth-checklist-steps">
                  {selectedAddMeta.appPasswordSteps.map((s) => (
                    <li key={s.id}>
                      <div className="hearth-checklist-copy">
                        <div className="hearth-checklist-title">{s.title}</div>
                        <div className="hearth-checklist-detail">{s.detail}</div>
                      </div>
                    </li>
                  ))}
                </ol>
                {selectedAddMeta.eligibilityNote && (
                  <div className="hearth-provider-note" role="note">
                    {selectedAddMeta.eligibilityNote}
                  </div>
                )}
                <div className="hearth-first-run-actions hearth-first-run-actions-split">
                  <button
                    type="button"
                    className="hearth-btn small"
                    onClick={() => setAddImapStage("picker")}
                  >
                    Back
                  </button>
                  <button
                    type="button"
                    className="hearth-btn small primary"
                    onClick={() => setAddImapStage("signin")}
                  >
                    I have my app password
                  </button>
                </div>
              </>
            )}

            {addImapStage === "signin" && addImapPreset && selectedAddMeta && (
              <>
                <div className="hearth-account-inline-head">
                  <span className="hearth-account-inline-title">
                    Connect {selectedAddMeta.label}
                  </span>
                </div>
                <ImapAccountForm
                  key={addImapPreset}
                  preset={addImapPreset}
                  api={imapSetupApi}
                  submitLabel="Test & connect"
                  onBack={() =>
                    setAddImapStage(
                      selectedAddMeta.skipsAppPasswordGuide ? "picker" : "app_password",
                    )
                  }
                  onConnected={(res) => {
                    setAddImapOpen(false);
                    setAddImapPreset(null);
                    setAddImapStage("picker");
                    setImapNotice(`Connected ${res.account.email}. The first sync is starting.`);
                    onAccountsChanged?.();
                    void reload();
                  }}
                />
              </>
            )}
          </div>
        )}

        {accounts.length === 0 ? (
          <p className="hearth-toggle-desc hearth-accounts-empty">
            {hearthOAuthAvailable
              ? "No mail account yet. Sign in with Google or click Add mail account to connect Gmail, Google Workspace, iCloud, Fastmail, Yahoo, or any IMAP server with an app password."
              : "No mail account yet. Click Add mail account to connect Gmail, Google Workspace, iCloud, Fastmail, Yahoo, or any IMAP server with an app password."}
          </p>
        ) : (
          <ul className="hearth-account-list">
            {accounts.map((a) => {
              const h = byId.get(a.id);
              const isImap = a.provider === "imap";
              const isGmailOAuth = a.provider === "gmail";
              const oauthNeedsReconnect =
                isGmailOAuth &&
                Boolean(
                  h?.reconnect_required ||
                    h?.token === "reconnect_required" ||
                    h?.action_reason === "auth_reconnect_required" ||
                    h?.token === "expired" ||
                    h?.token === "missing",
                );
              const imapNeedsReconnect =
                isImap &&
                Boolean(
                  h?.reconnect_required ||
                    h?.token === "reconnect_required" ||
                    h?.action_reason === "auth_reconnect_required" ||
                    h?.token === "missing",
                );
              const retryExhausted = Boolean(
                !oauthNeedsReconnect &&
                  !imapNeedsReconnect &&
                  (h?.action_reason === "retry_exhausted" ||
                    (h?.needs_user_action && !h?.reconnect_required)),
              );
              const needsAttention = Boolean(
                h?.needs_attention ||
                  h?.needs_user_action ||
                  imapNeedsReconnect ||
                  oauthNeedsReconnect ||
                  retryExhausted,
              );
              const dotTone: HealthTone = needsAttention
                ? "error"
                : h
                  ? tokenTone(h.token)
                  : "neutral";
              const badgeText = accountProviderBadge(
                a,
                h?.imap_preset,
                h?.imap_host,
              );
              const detailText =
                (imapNeedsReconnect || oauthNeedsReconnect) && h?.reconnect_reason
                  ? h.reconnect_reason
                  : retryExhausted
                    ? h?.detail?.trim() ||
                      ((h?.pending_ops_count ?? 0) > 0
                        ? "Sync paused for over an hour. Local mail and pending changes are preserved."
                        : "Sync paused for over an hour. Local mail is preserved.")
                    : h?.detail ?? null;
              const isReconnectOpen = reconnectAccountId === a.id;
              const isSwitchOpen = switchAccountId === a.id;
              const reconnectPresetMeta = h?.imap_preset
                ? getImapPresetMeta(h.imap_preset)
                : null;

              return (
                <li key={a.id} className="hearth-account-item-wrap">
                  <div
                    className={`hearth-account-row${needsAttention ? " attention" : ""}`}
                    data-account-id={a.id}
                  >
                    <button
                      type="button"
                      className="hearth-account-expand-btn"
                      aria-expanded={Boolean(expandedAccountIds[a.id])}
                      aria-label={`Toggle sync settings for ${a.email}`}
                      data-testid={`account-expand-btn-${a.id}`}
                      onClick={() => toggleAccountExpanded(a.id)}
                    >
                      <Icon
                        name={expandedAccountIds[a.id] ? "chevronDown" : "chevronRight"}
                        size={14}
                      />
                    </button>
                    <span
                      className={`hearth-status-dot ${TONE_CLASS[dotTone]}`}
                      aria-hidden="true"
                    />
                    <div className="hearth-account-main">
                      <div className="hearth-account-meta-row">
                        <span className="hearth-account-email">{a.email}</span>
                        <span className="hearth-badge hearth-badge-neutral">{badgeText}</span>
                      </div>
                      {detailText && <span className="hearth-account-detail">{detailText}</span>}
                    </div>
                    <div className="hearth-account-status">
                      {h && (
                        <>
                          <span className={`hearth-health-pill ${tokenTone(h.token)}`}>
                            {tokenLabel(h.token)}
                          </span>
                          <span
                            className={`hearth-health-pill ${
                              h.sync === "recent"
                                ? "ok"
                                : h.sync === "stale"
                                  ? "warn"
                                  : "neutral"
                            }`}
                          >
                            {syncLabel(h.sync, h.last_sync_at)}
                          </span>
                        </>
                      )}
                      {retryExhausted && isTauriRuntime() && (
                        <button
                          type="button"
                          className="hearth-btn small"
                          data-testid={`settings-retry-sync-btn-${a.id}`}
                          disabled={localOnlyMode || syncingMailId === a.id}
                          onClick={() => void handleSyncMailAccount(a.id)}
                        >
                          {syncingMailId === a.id ? "Syncing…" : "Retry sync"}
                        </button>
                      )}
                      {(imapNeedsReconnect || (isImap && retryExhausted)) && (
                        <button
                          type="button"
                          className="hearth-btn small primary"
                          onClick={() =>
                            isReconnectOpen
                              ? setReconnectAccountId(null)
                              : openReconnectForm(a.id)
                          }
                        >
                          Reconnect
                        </button>
                      )}
                      {(oauthNeedsReconnect || (isGmailOAuth && retryExhausted)) &&
                        !h?.address_unknown && (
                          <button
                            type="button"
                            className="hearth-btn small primary"
                            data-testid={`settings-reconnect-gmail-btn-${a.id}`}
                            disabled={!hearthOAuthAvailable || gmailSigningIn}
                            onClick={() => void gmail.connect(a.id)}
                          >
                            {gmailSigningIn && gmail.reconnectingAccountId === a.id
                              ? "Reconnecting…"
                              : "Reconnect"}
                          </button>
                        )}
                      {isGmailOAuth && !h?.address_unknown && (
                        <button
                          type="button"
                          className="hearth-btn small"
                          onClick={() =>
                            isSwitchOpen ? setSwitchAccountId(null) : openSwitchForm(a.id)
                          }
                        >
                          Switch to app password
                        </button>
                      )}
                      {confirmDisconnect === a.id ? (
                        <>
                          <button
                            type="button"
                            className="hearth-btn small danger"
                            disabled={disconnectingId === a.id}
                            onClick={() => void disconnect(a.id, a.email)}
                          >
                            {disconnectingId === a.id
                              ? "Disconnecting…"
                              : `Disconnect ${a.email}`}
                          </button>
                          <button
                            type="button"
                            className="hearth-btn small"
                            disabled={disconnectingId === a.id}
                            onClick={() => setConfirmDisconnect(null)}
                          >
                            Cancel
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className={`hearth-btn small${h?.address_unknown ? " primary" : ""}`}
                          onClick={() => {
                            setConfirmDisconnect(a.id);
                            setDisconnectNotice(null);
                            setActionError(null);
                          }}
                        >
                          Disconnect
                        </button>
                      )}
                    </div>
                  </div>

                  {expandedAccountIds[a.id] && (() => {
                    const gcal = googleCalByAccountId.get(a.id);
                    const gpeople = googlePeopleByAccountId.get(a.id);
                    const accountCals = allCalendars.filter(
                      (c) => c.account_id === a.id && c.provider === "google",
                    );
                    const visibleCalCount = accountCals.filter((c) => c.is_visible).length;
                    const gcalNotice = gcalNoticeByAccount[a.id] ?? null;
                    const peopleNotice = peopleNoticeByAccount[a.id] ?? null;
                    const peopleBusy = peopleBusyByAccount[a.id] ?? null;
                    const isCalListOpen = Boolean(expandedCalendarListIds[a.id]);
                    const isContactsNotGranted = Boolean(gpeople?.eligible && !gpeople?.authorized);

                    return (
                      <div
                        className="hearth-account-services"
                        data-testid={`account-services-${a.id}`}
                      >
                        <div className="hearth-account-service-row">
                          <div className="hearth-account-service-info">
                            <div className="hearth-account-service-title">
                              <Icon name="mail" size={14} />
                              <span>Mail</span>
                              <span className="hearth-badge badge-mac">On</span>
                            </div>
                            <span className="hearth-account-service-desc">
                              {isGmailOAuth
                                ? "Syncs mail and drafts automatically with Gmail."
                                : "Drafts for IMAP accounts stay on this device."}
                            </span>
                          </div>
                          <div className="hearth-row-actions">
                            {isTauriRuntime() && (
                              <button
                                type="button"
                                className="hearth-btn small"
                                disabled={localOnlyMode || syncingMailId === a.id}
                                onClick={() => void handleSyncMailAccount(a.id)}
                              >
                                <Icon name="sync" size={12} />
                                <span>{syncingMailId === a.id ? "Syncing…" : "Sync"}</span>
                              </button>
                            )}
                          </div>
                        </div>

                        {isGmailOAuth && (
                          <div
                            className="hearth-account-service-block"
                            data-setting-id="calendar-google"
                          >
                            <div className="hearth-account-service-row">
                              <div className="hearth-account-service-info">
                                <div className="hearth-account-service-title">
                                  <Icon name="calendar" size={14} />
                                  <span>Google Calendar</span>
                                  <span
                                    className={`hearth-badge ${
                                      gcal?.connected ? "badge-mac" : "hearth-badge-neutral"
                                    }`}
                                  >
                                    {gcal?.connected
                                      ? `Connected · ${gcal.calendar_count} cal${gcal.calendar_count === 1 ? "" : "s"}`
                                      : gcal?.can_connect === false
                                        ? "Pending verification"
                                        : "Off"}
                                  </span>
                                </div>
                                <span className="hearth-account-service-desc">
                                  {gcal?.connected && gcal.last_synced_at
                                    ? `Two-way sync · Synced ${new Date(gcal.last_synced_at).toLocaleString()}`
                                    : "Optional two-way Google Calendar sync. Private Event Notes never sync."}
                                </span>
                              </div>
                              <div className="hearth-row-actions">
                                {gcal?.connected && (
                                  <button
                                    type="button"
                                    className="hearth-btn small"
                                    disabled={localOnlyMode || gcalBusyId !== null}
                                    data-testid={`gcal-sync-btn-${a.id}`}
                                    onClick={() => void handleSyncGoogleCalendar(a.id)}
                                  >
                                    <Icon name="sync" size={12} />
                                    <span>
                                      {gcalBusyId === `sync:${a.id}` ? "Syncing…" : "Sync"}
                                    </span>
                                  </button>
                                )}
                                <button
                                  type="button"
                                  role="switch"
                                  aria-checked={Boolean(gcal?.connected)}
                                  aria-label={`Sync Google Calendar for ${a.email}`}
                                  data-testid={`gcal-toggle-${a.id}`}
                                  disabled={
                                    localOnlyMode ||
                                    gcalBusyId !== null ||
                                    (!gcal?.connected && gcal?.can_connect === false)
                                  }
                                  className={`hearth-switch${gcal?.connected ? " on" : ""}`}
                                  onClick={() => {
                                    if (gcal?.connected) {
                                      setGcalConfirmDisconnectId(a.id);
                                    } else {
                                      void handleConnectGoogleCalendar(a.id);
                                    }
                                  }}
                                />
                              </div>
                            </div>

                            {gcalConfirmDisconnectId === a.id && (
                              <div className="hearth-account-service-confirm">
                                <span>Disconnect Google Calendar?</span>
                                <div className="hearth-row-actions">
                                  <button
                                    type="button"
                                    className="hearth-btn small"
                                    disabled={gcalBusyId !== null}
                                    data-testid={`gcal-disconnect-keep-${a.id}`}
                                    onClick={() => void handleDisconnectGoogleCalendar(a.id, false)}
                                  >
                                    Keep local
                                  </button>
                                  <button
                                    type="button"
                                    className="hearth-btn small danger"
                                    disabled={gcalBusyId !== null}
                                    data-testid={`gcal-disconnect-delete-${a.id}`}
                                    onClick={() => void handleDisconnectGoogleCalendar(a.id, true)}
                                  >
                                    Remove &amp; delete
                                  </button>
                                  <button
                                    type="button"
                                    className="hearth-btn small"
                                    disabled={gcalBusyId !== null}
                                    onClick={() => setGcalConfirmDisconnectId(null)}
                                  >
                                    Cancel
                                  </button>
                                </div>
                              </div>
                            )}

                            {gcal?.connected && (
                              <div className="hearth-account-subcalendars">
                                <button
                                  type="button"
                                  className="hearth-account-subcal-trigger"
                                  aria-expanded={isCalListOpen}
                                  data-testid={`gcal-calendars-toggle-${a.id}`}
                                  onClick={() =>
                                    setExpandedCalendarListIds((prev) => ({
                                      ...prev,
                                      [a.id]: !prev[a.id],
                                    }))
                                  }
                                >
                                  <Icon
                                    name={isCalListOpen ? "chevronDown" : "chevronRight"}
                                    size={12}
                                  />
                                  <span>
                                    Select calendars ({visibleCalCount} of {accountCals.length}{" "}
                                    visible)
                                  </span>
                                </button>
                                {isCalListOpen && (
                                  <ul
                                    className="hearth-account-subcal-list"
                                    data-testid={`gcal-calendars-list-${a.id}`}
                                  >
                                    {accountCals.length === 0 ? (
                                      <li className="hearth-account-service-desc">
                                        No calendars loaded yet. Click Sync to fetch calendars.
                                      </li>
                                    ) : (
                                      accountCals.map((cal) => (
                                        <li key={cal.id} className="hearth-account-subcal-item">
                                          <label>
                                            <input
                                              type="checkbox"
                                              checked={cal.is_visible}
                                              onChange={() =>
                                                void handleToggleCalendarVisibility(cal)
                                              }
                                            />
                                            <span
                                              className={`space-dot ${calendarColorClass(cal.color_preset)}`}
                                            />
                                            <span>{cal.name}</span>
                                            {cal.is_primary && (
                                              <span className="hearth-badge hearth-badge-neutral">
                                                Primary
                                              </span>
                                            )}
                                          </label>
                                        </li>
                                      ))
                                    )}
                                  </ul>
                                )}
                              </div>
                            )}

                            {(gcalNotice || gcal?.last_error) && (
                              <div
                                role={gcalNotice?.error || gcal?.last_error ? "alert" : "status"}
                                className={`hearth-toggle-desc ${
                                  gcalNotice?.error || gcal?.last_error
                                    ? "hearth-test-status-error"
                                    : "hearth-test-status-ok"
                                }`}
                              >
                                {gcalNotice?.text ?? gcal?.last_error}
                              </div>
                            )}
                          </div>
                        )}

                        {isGmailOAuth && gpeople && (
                          <div
                            className="hearth-account-service-block"
                            data-setting-id="contacts-google"
                          >
                            <div className="hearth-account-service-row">
                              <div className="hearth-account-service-info">
                                <div className="hearth-account-service-title">
                                  <Icon name="users" size={14} />
                                  <span>Google Contacts</span>
                                  <span
                                    className={`hearth-badge ${
                                      gpeople.enabled && gpeople.authorized
                                        ? "badge-mac"
                                        : "hearth-badge-neutral"
                                    }`}
                                  >
                                    {!gpeople.eligible
                                      ? "Unavailable"
                                      : isContactsNotGranted
                                        ? "Not granted"
                                        : gpeople.enabled
                                          ? "On"
                                          : "Off"}
                                  </span>
                                </div>
                                <span className="hearth-account-service-desc">
                                  {!gpeople.eligible
                                    ? gpeople.ineligible_reason ||
                                      "Reconnect this Google account to manage Google contacts."
                                    : isContactsNotGranted
                                      ? "Read-only saved contacts access has not been granted yet."
                                      : gpeople.enabled
                                        ? `${gpeople.synced_count.toLocaleString()} address${gpeople.synced_count === 1 ? "" : "es"} imported for local autocomplete.`
                                        : "Off. Turning this on imports saved Google Contacts locally."}
                                </span>
                              </div>
                              <div className="hearth-row-actions">
                                {gpeople.eligible && isContactsNotGranted && (
                                  <button
                                    type="button"
                                    className="hearth-btn small"
                                    disabled={peopleBusy !== null}
                                    onClick={() => void handleGrantGooglePeople(gpeople)}
                                  >
                                    {peopleBusy === "granting" ? "Granting…" : "Grant access"}
                                  </button>
                                )}
                                {gpeople.eligible && gpeople.authorized && gpeople.enabled && (
                                  <button
                                    type="button"
                                    className="hearth-btn small"
                                    disabled={peopleBusy !== null}
                                    onClick={() => void handleRefreshGooglePeople(gpeople)}
                                  >
                                    {peopleBusy === "refreshing" ? "Refreshing…" : "Refresh"}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  role="switch"
                                  aria-checked={gpeople.enabled}
                                  aria-label={`Sync Google Contacts for ${a.email}`}
                                  data-testid={`gcontacts-toggle-${a.id}`}
                                  disabled={
                                    !gpeople.eligible ||
                                    !gpeople.authorized ||
                                    peopleBusy !== null
                                  }
                                  className={`hearth-switch${gpeople.enabled ? " on" : ""}`}
                                  onClick={() => void handleToggleGooglePeople(gpeople)}
                                />
                              </div>
                            </div>
                            {(peopleNotice || gpeople.last_error) && (
                              <div
                                role={
                                  peopleNotice?.error || gpeople.last_error ? "alert" : "status"
                                }
                                className={`hearth-toggle-desc ${
                                  peopleNotice?.error || gpeople.last_error
                                    ? "hearth-test-status-error"
                                    : "hearth-test-status-ok"
                                }`}
                              >
                                {peopleNotice?.text ?? gpeople.last_error}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })()}

                  {isReconnectOpen && (
                    <form
                      className="hearth-account-inline-panel"
                      data-testid={`reconnect-imap-form-${a.id}`}
                      onSubmit={(e) => {
                        e.preventDefault();
                        void submitReconnect(a);
                      }}
                    >
                      <div className="hearth-account-inline-head">
                        <span className="hearth-account-inline-title">
                          Reconnect {a.email}
                        </span>
                        {reconnectPresetMeta?.appPasswordUrl && (
                          <button
                            type="button"
                            className="hearth-link-btn"
                            onClick={() =>
                              void imapSetupApi
                                .openUrl(reconnectPresetMeta.appPasswordUrl!)
                                .catch(() => {})
                            }
                          >
                            <span>
                              {reconnectPresetMeta.appPasswordLinkLabel ??
                                "Create a new app password"}
                            </span>
                            <Icon name="popout" size={14} />
                          </button>
                        )}
                      </div>
                      <p className="hearth-toggle-desc">
                        Paste a new app password for {a.email}. Spaces are stripped automatically
                        and the password is stored only in {secretStoreName()}.
                      </p>
                      <div className="hearth-password-input-wrap">
                        <input
                          type={showReconnectPassword ? "text" : "password"}
                          className="hearth-input hearth-mono"
                          aria-label={`New app password for ${a.email}`}
                          placeholder="Paste new app password…"
                          autoComplete="off"
                          spellCheck={false}
                          autoCapitalize="off"
                          autoCorrect="off"
                          disabled={reconnectBusy}
                          value={reconnectPassword}
                          onChange={(e) => {
                            setReconnectPassword(normalizeAppPassword(e.target.value));
                            setReconnectError(null);
                          }}
                        />
                        <button
                          type="button"
                          className="hearth-btn small"
                          aria-label={
                            showReconnectPassword ? "Hide app password" : "Show app password"
                          }
                          disabled={reconnectBusy}
                          onClick={() => setShowReconnectPassword((prev) => !prev)}
                        >
                          <Icon name={showReconnectPassword ? "eyeOff" : "eye"} size={14} />
                        </button>
                      </div>

                      {isGoogleAuthFailureResult(h?.imap_preset, reconnectTestResult) && (
                        <GoogleWorkspaceAuthFallback
                          onTryAgain={() => {
                            setReconnectTestResult(null);
                            setReconnectError(null);
                          }}
                        />
                      )}

                      {reconnectError && (
                        <div role="alert" className="hearth-alert-banner red">
                          {reconnectError}
                        </div>
                      )}

                      <div className="hearth-first-run-actions hearth-first-run-actions-split">
                        <button
                          type="button"
                          className="hearth-btn small"
                          disabled={reconnectBusy}
                          onClick={() => setReconnectAccountId(null)}
                        >
                          Cancel
                        </button>
                        <button
                          type="submit"
                          className="hearth-btn small primary"
                          disabled={reconnectBusy || !normalizeAppPassword(reconnectPassword)}
                        >
                          {reconnectBusy ? "Testing & reconnecting…" : "Save & reconnect"}
                        </button>
                      </div>
                    </form>
                  )}

                  {isSwitchOpen && (
                    <form
                      className="hearth-account-inline-panel"
                      data-testid={`switch-app-password-form-${a.id}`}
                      onSubmit={(e) => {
                        e.preventDefault();
                        void submitSwitchToAppPassword(a);
                      }}
                    >
                      <div className="hearth-account-inline-head">
                        <span className="hearth-account-inline-title">
                          Switch {a.email} to an app password
                        </span>
                        <button
                          type="button"
                          className="hearth-link-btn"
                          onClick={() =>
                            void imapSetupApi.openUrl(GOOGLE_APP_PASSWORDS_URL).catch(() => {})
                          }
                        >
                          <span>Open Google App Passwords</span>
                          <Icon name="popout" size={14} />
                        </button>
                      </div>
                      <p className="hearth-toggle-desc">
                        Switch from Google sign-in to Gmail IMAP + app password.
                        Your existing threads stay intact because Gmail IMAP matches thread IDs via{" "}
                        <code className="hearth-mono">X-GM-THRID</code>.
                      </p>
                      <div className="hearth-password-input-wrap">
                        <input
                          type={showSwitchPassword ? "text" : "password"}
                          className="hearth-input hearth-mono"
                          aria-label={`Google app password for ${a.email}`}
                          placeholder="Paste 16-letter Google app password…"
                          autoComplete="off"
                          spellCheck={false}
                          autoCapitalize="off"
                          autoCorrect="off"
                          disabled={switchBusy}
                          value={switchPassword}
                          onChange={(e) => {
                            setSwitchPassword(normalizeAppPassword(e.target.value));
                            setSwitchError(null);
                          }}
                        />
                        <button
                          type="button"
                          className="hearth-btn small"
                          aria-label={
                            showSwitchPassword ? "Hide app password" : "Show app password"
                          }
                          disabled={switchBusy}
                          onClick={() => setShowSwitchPassword((prev) => !prev)}
                        >
                          <Icon name={showSwitchPassword ? "eyeOff" : "eye"} size={14} />
                        </button>
                      </div>

                      {isGoogleAuthFailureResult("gmail", switchTestResult) && (
                        <GoogleWorkspaceAuthFallback
                          onTryAgain={() => {
                            setSwitchTestResult(null);
                            setSwitchError(null);
                          }}
                        />
                      )}

                      {switchError && (
                        <div role="alert" className="hearth-alert-banner red">
                          {switchError}
                        </div>
                      )}

                      <div className="hearth-first-run-actions hearth-first-run-actions-split">
                        <button
                          type="button"
                          className="hearth-btn small"
                          disabled={switchBusy}
                          onClick={() => setSwitchAccountId(null)}
                        >
                          Cancel
                        </button>
                        <button
                          type="submit"
                          className="hearth-btn small primary"
                          disabled={switchBusy || !normalizeAppPassword(switchPassword)}
                        >
                          {switchBusy ? "Testing & switching…" : "Test & switch"}
                        </button>
                      </div>
                    </form>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {imapNotice && (
          <div role="status" className="hearth-alert-banner green hearth-utility-banner">
            {imapNotice}
          </div>
        )}
        {disconnectNotice && (
          <div
            role={disconnectNotice.tone === "amber" ? "alert" : "status"}
            className={`hearth-alert-banner ${disconnectNotice.tone} hearth-utility-banner`}
          >
            {disconnectNotice.message}
          </div>
        )}
        {actionError && (
          <div role="alert" className="hearth-alert-banner red hearth-utility-banner">
            {actionError}
          </div>
        )}
        {gmail.phase === "waiting" && (
          <div role="status" className="hearth-alert-banner hearth-utility-banner">
            Finish signing in in your browser. Hearth Mail is listening on 127.0.0.1 for
            Google's redirect.
          </div>
        )}
        {gmail.phase === "connected" && gmail.account && (
          <div role="status" className="hearth-alert-banner green hearth-utility-banner">
            Connected {gmail.account.email}. The first sync is starting.
          </div>
        )}
        {gmail.phase === "failed" && gmail.error && (() => {
          const classified = classifyGoogleSignInError(gmail.error);
          return (
            <div
              role="alert"
              className="hearth-google-signin-fallback hearth-utility-banner"
              data-testid="settings-google-signin-error"
            >
              <div className="hearth-google-signin-fallback-title">{classified.title}</div>
              <p className="hearth-google-signin-fallback-msg">{classified.message}</p>
              <p className="hearth-google-signin-fallback-detail hearth-mono">{gmail.error}</p>
              <div className="hearth-workspace-fallback-actions">
                <button
                  type="button"
                  className="hearth-btn small primary"
                  onClick={() => {
                    gmail.reset();
                    setAddImapOpen(true);
                    setAddImapPreset("gmail");
                    setAddImapStage("app_password");
                  }}
                >
                  Use an app password instead
                </button>
                <button
                  type="button"
                  className="hearth-btn small"
                  onClick={() => void gmail.connect()}
                >
                  Try again
                </button>
              </div>
            </div>
          );
        })()}
      </div>

      {aliasesSection}

      <div className="hearth-subsection-label">Diagnostics &amp; setup</div>

      {config && onConfigChange && (
        <details
          className="hearth-disclosure-card"
          data-setting-id="accounts-ai-discovery"
        >
          <summary className="hearth-disclosure-summary">
            <span className="hearth-disclosure-main">
              <span className="hearth-disclosure-title">
                AI servers on this {deviceNoun()} &amp; your network
              </span>
              <span className="hearth-disclosure-meta">
                Local &amp; LAN discovery
              </span>
            </span>
            <span className="hearth-disclosure-end">
              <span className="hearth-disclosure-action">Discover</span>
              <span className="hearth-chevron" aria-hidden="true" />
            </span>
          </summary>
          <div className="hearth-disclosure-body">
            <AiServerDiscovery
              config={config}
              api={aiDiscoveryApi}
              onApply={(next) => onConfigChange(next)}
            />
          </div>
        </details>
      )}

      <details
        className="hearth-disclosure-card"
        aria-label="Connection health"
        data-setting-id="accounts-diagnostics"
      >
        <summary className="hearth-disclosure-summary">
          <span className="hearth-disclosure-main">
            <span
              className={`hearth-status-dot ${TONE_CLASS[healthTone]}`}
              aria-hidden="true"
            />
            <span className="hearth-disclosure-title">Connection diagnostics</span>
            <span className="hearth-disclosure-meta hearth-diagnostics-summary">
              {healthSummary}
            </span>
          </span>
          <span className="hearth-disclosure-end">
            <span className="hearth-disclosure-action">Details</span>
            <span className="hearth-chevron" aria-hidden="true" />
          </span>
        </summary>
        <div className="hearth-disclosure-body">
          <div className="hearth-health-bar" role="status">
            {chips.map((chip) => (
              <div key={chip.id} className={`hearth-health-chip ${TONE_CLASS[chip.tone]}`}>
                <span className="hearth-health-dot" aria-hidden="true" />
                <span className="hearth-health-label">{chip.label}</span>
                <span className="hearth-health-value">{chip.value}</span>
              </div>
            ))}
            {!health && !healthError && <span className="hearth-toggle-desc">Checking…</span>}
            {healthError && (
              <span className="hearth-toggle-desc">
                Could not read connection health: {healthError}
              </span>
            )}
            <div className="hearth-health-actions">
              {health?.classifier && !health.classifier.off && (
                <button
                  type="button"
                  className="hearth-btn small"
                  disabled={aiCheck === "checking"}
                  onClick={() => void testAi()}
                >
                  {aiCheck === "checking" ? "Testing…" : "Test sorting server"}
                </button>
              )}
              <button type="button" className="hearth-btn small" onClick={() => void reload()}>
                Refresh
              </button>
            </div>
          </div>
          {aiCheck && aiCheck !== "checking" && (
            <div
              role="status"
              className={`hearth-alert-banner hearth-connection-result hearth-utility-banner ${
                aiCheck.status === "healthy" ? "green" : "amber"
              }`}
            >
              {aiCheck.status === "healthy"
                ? `${aiCheck.provider_id} answered${
                    aiCheck.latency_ms != null ? ` in ${aiCheck.latency_ms} ms` : ""
                  }.`
                : `${aiCheck.provider_id}: ${aiCheck.message ?? aiCheck.status}`}
            </div>
          )}
        </div>
      </details>

      {onRerunSetup && (
        <div
          className="hearth-utility-card"
          data-setting-id="accounts-rerun-setup"
        >
          <div className="hearth-utility-row">
            <div className="hearth-utility-main">
              <div className="hearth-utility-title">First-run setup</div>
              <div className="hearth-utility-desc">
                Reset setup to run the onboarding wizard again.
              </div>
            </div>
            {confirmSetup ? (
              <div className="hearth-utility-confirm">
                <button
                  type="button"
                  className="hearth-btn small primary"
                  disabled={resettingSetup}
                  onClick={() => void rerunSetup()}
                >
                  {resettingSetup ? "Resetting…" : "Confirm reset"}
                </button>
                <button
                  type="button"
                  className="hearth-btn small"
                  disabled={resettingSetup}
                  onClick={() => {
                    setConfirmSetup(false);
                    setSetupError(null);
                  }}
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="hearth-btn small"
                onClick={() => {
                  setConfirmSetup(true);
                  setSetupMessage(null);
                }}
              >
                Re-run first-run setup
              </button>
            )}
          </div>
          {confirmSetup && (
            <p className="hearth-utility-note">
              Reset first-run setup? Existing accounts and their data will not be removed.
            </p>
          )}
          {setupMessage && (
            <div role="status" className="hearth-alert-banner hearth-utility-banner">
              {setupMessage}
            </div>
          )}
          {setupError && (
            <div role="alert" className="hearth-alert-banner red hearth-utility-banner">
              {setupError}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
