import { useCallback, useEffect, useState } from "react";
import {
  HEARTH_EVENTS,
  hearthApi,
  listenHearthEvent,
  type Account,
  type ContactIndexState,
  type ContactSourcesStatus,
  type ForgottenContact,
  type GooglePeopleAccountStatus,
  type MacOsContactsPermission,
} from "../../contracts";
import { KeyboardHint } from "../shared/KeyboardHint";
import { deviceNoun, isWindows, staysOnDeviceLabel } from "../shared/platform";

export interface ContactsSettingsApi {
  listForgottenContacts: () => Promise<ForgottenContact[]>;
  restoreContact: (email: string) => Promise<boolean>;
  getContactIndexStatus: () => Promise<ContactIndexState[]>;
  getContactSourcesStatus: () => Promise<ContactSourcesStatus>;
  setMacosContactsEnabled: (enabled: boolean) => Promise<ContactSourcesStatus>;
  refreshMacosContacts: () => Promise<ContactSourcesStatus>;
  setGooglePeopleContactsEnabled: (
    accountId: string,
    enabled: boolean,
  ) => Promise<ContactSourcesStatus>;
  refreshGooglePeopleContacts: (
    accountId: string,
  ) => Promise<ContactSourcesStatus>;
  grantGooglePeopleContactsAccess: (
    accountId: string,
  ) => Promise<ContactSourcesStatus>;
}

export const DEFAULT_CONTACT_SOURCES_STATUS: ContactSourcesStatus = {
  macos_contacts: {
    supported: true,
    enabled: false,
    permission: "not_determined",
    synced_count: 0,
    last_synced_at: null,
    last_error: null,
  },
  google_people: [],
  google_contacts_reconnect_prompt: {
    should_show: false,
    dismissed: false,
    accounts: [],
  },
};

const browserFallbackContactsApi: ContactsSettingsApi = {
  listForgottenContacts: async () => [],
  restoreContact: async () => true,
  getContactIndexStatus: async () => [],
  getContactSourcesStatus: async () => DEFAULT_CONTACT_SOURCES_STATUS,
  setMacosContactsEnabled: async () => DEFAULT_CONTACT_SOURCES_STATUS,
  refreshMacosContacts: async () => DEFAULT_CONTACT_SOURCES_STATUS,
  setGooglePeopleContactsEnabled: async () => DEFAULT_CONTACT_SOURCES_STATUS,
  refreshGooglePeopleContacts: async () => DEFAULT_CONTACT_SOURCES_STATUS,
  grantGooglePeopleContactsAccess: async () => DEFAULT_CONTACT_SOURCES_STATUS,
};

function isTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    "__TAURI_INTERNALS__" in window
  );
}

const tauriContactsApi: ContactsSettingsApi = {
  listForgottenContacts: () => hearthApi.listForgottenContacts(),
  restoreContact: (email) => hearthApi.restoreContact(email),
  getContactIndexStatus: () => hearthApi.getContactIndexStatus(),
  getContactSourcesStatus: () => hearthApi.getContactSourcesStatus(),
  setMacosContactsEnabled: (enabled) =>
    hearthApi.setMacosContactsEnabled(enabled),
  refreshMacosContacts: () => hearthApi.refreshMacosContacts(),
  setGooglePeopleContactsEnabled: (accountId, enabled) =>
    hearthApi.setGooglePeopleContactsEnabled(accountId, enabled),
  refreshGooglePeopleContacts: (accountId) =>
    hearthApi.refreshGooglePeopleContacts(accountId),
  grantGooglePeopleContactsAccess: (accountId) =>
    hearthApi.grantGooglePeopleContactsAccess(accountId),
};

function defaultContactsApi(): ContactsSettingsApi {
  return isTauriRuntime() ? tauriContactsApi : browserFallbackContactsApi;
}

function formatUnixTimestamp(seconds?: number | null): string | null {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return null;
  try {
    return new Date(seconds * 1000).toLocaleDateString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
    });
  } catch {
    return null;
  }
}

function formatIsoTimestamp(iso?: string | null): string | null {
  if (!iso) return null;
  try {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return null;
    return date.toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return null;
  }
}

function macosPermissionMeta(permission: MacOsContactsPermission): {
  label: string;
  dotClass: "ok" | "warn" | "error" | "neutral";
} {
  switch (permission) {
    case "authorized":
      return { label: "Authorized", dotClass: "ok" };
    case "denied":
      return { label: "Permission denied", dotClass: "error" };
    case "restricted":
      return { label: "Restricted by system", dotClass: "warn" };
    case "unsupported":
      return { label: "macOS only", dotClass: "neutral" };
    case "not_determined":
    default:
      return { label: "Permission not requested", dotClass: "neutral" };
  }
}

function formatCount(count: number, singular: string, plural: string): string {
  return `${count.toLocaleString()} ${count === 1 ? singular : plural}`;
}

function missingGoogleContactsScopeLabel(
  account: GooglePeopleAccountStatus,
): string | null {
  if (!account.authorized) return null;
  if (!account.saved_contacts_granted && account.other_contacts_granted) {
    return "Saved contacts not granted (contacts.readonly)";
  }
  if (account.saved_contacts_granted && !account.other_contacts_granted) {
    return "Other contacts not granted (contacts.other.readonly)";
  }
  return null;
}

export interface ContactsSettingsProps {
  accounts?: readonly Account[];
  /** Injectable API for tests or browser preview; defaults to `hearthApi` in Tauri. */
  contactsApi?: ContactsSettingsApi;
  /** Optional preloaded forgotten contacts for SSR or immediate rendering. */
  initialForgotten?: readonly ForgottenContact[];
  /** Optional preloaded optional-source status for SSR or immediate rendering. */
  initialSourcesStatus?: ContactSourcesStatus;
}

export function ContactsSettings({
  accounts = [],
  contactsApi,
  initialForgotten,
  initialSourcesStatus,
}: ContactsSettingsProps) {
  const api = contactsApi ?? defaultContactsApi();
  const canInvokeBackend = Boolean(contactsApi) || isTauriRuntime();

  const [forgotten, setForgotten] = useState<ForgottenContact[]>(() =>
    initialForgotten ? [...initialForgotten] : [],
  );
  const [forgottenLoading, setForgottenLoading] = useState<boolean>(
    initialForgotten === undefined && canInvokeBackend,
  );
  const [forgottenError, setForgottenError] = useState<string | null>(null);
  const [restoringEmail, setRestoringEmail] = useState<string | null>(null);
  const [restoreFeedback, setRestoreFeedback] = useState<{
    error: boolean;
    text: string;
  } | null>(null);

  const [indexStates, setIndexStates] = useState<ContactIndexState[]>([]);

  const [sourcesStatus, setSourcesStatus] = useState<ContactSourcesStatus>(
    () => initialSourcesStatus ?? DEFAULT_CONTACT_SOURCES_STATUS,
  );
  const [sourcesLoading, setSourcesLoading] = useState<boolean>(
    initialSourcesStatus === undefined && canInvokeBackend,
  );
  const [sourcesError, setSourcesError] = useState<string | null>(null);

  const [macosBusy, setMacosBusy] = useState<
    "enabling" | "disabling" | "refreshing" | null
  >(null);
  const [macosFeedback, setMacosFeedback] = useState<{
    error: boolean;
    text: string;
  } | null>(null);

  const [peopleBusyByAccount, setPeopleBusyByAccount] = useState<
    Record<string, "enabling" | "disabling" | "refreshing" | "granting">
  >({});
  const [peopleFeedbackByAccount, setPeopleFeedbackByAccount] = useState<
    Record<string, { error: boolean; text: string }>
  >({});

  const loadForgotten = useCallback(async () => {
    setForgottenLoading(true);
    setForgottenError(null);
    try {
      const list = await api.listForgottenContacts();
      setForgotten(list);
    } catch (err) {
      setForgottenError(
        err instanceof Error
          ? err.message
          : "Could not load forgotten addresses.",
      );
    } finally {
      setForgottenLoading(false);
    }
  }, [api]);

  const loadSourcesStatus = useCallback(async () => {
    setSourcesLoading(true);
    setSourcesError(null);
    try {
      const status = await api.getContactSourcesStatus();
      setSourcesStatus(status);
    } catch (err) {
      setSourcesError(
        err instanceof Error
          ? err.message
          : "Could not load optional contact sources.",
      );
    } finally {
      setSourcesLoading(false);
    }
  }, [api]);

  const loadIndexStatus = useCallback(async () => {
    try {
      const states = await api.getContactIndexStatus();
      setIndexStates(states);
    } catch {
      // Non-critical diagnostic summary; keep quiet if unavailable.
    }
  }, [api]);

  useEffect(() => {
    if (initialForgotten !== undefined || !canInvokeBackend) return;
    void loadForgotten();
  }, [canInvokeBackend, initialForgotten, loadForgotten]);

  useEffect(() => {
    if (initialSourcesStatus !== undefined || !canInvokeBackend) return;
    void loadSourcesStatus();
  }, [canInvokeBackend, initialSourcesStatus, loadSourcesStatus]);

  useEffect(() => {
    if (!canInvokeBackend) return;
    void loadIndexStatus();
  }, [canInvokeBackend, loadIndexStatus]);

  useEffect(() => {
    if (!isTauriRuntime() || contactsApi) return;
    let active = true;
    let unlisten: (() => void) | null = null;
    void listenHearthEvent(HEARTH_EVENTS.CONTACT_SOURCES_UPDATED, (next) => {
      if (active) setSourcesStatus(next);
    })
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

  async function handleRestore(contact: ForgottenContact) {
    setRestoringEmail(contact.email);
    setRestoreFeedback(null);
    try {
      await api.restoreContact(contact.email);
      setForgotten((prev) =>
        prev.filter(
          (item) => item.email.toLowerCase() !== contact.email.toLowerCase(),
        ),
      );
      setRestoreFeedback({
        error: false,
        text: `Restored ${contact.display_name ? `${contact.display_name} (${contact.email})` : contact.email} to recipient suggestions.`,
      });
    } catch (err) {
      setRestoreFeedback({
        error: true,
        text:
          err instanceof Error
            ? `Could not restore address: ${err.message}`
            : "Could not restore address.",
      });
    } finally {
      setRestoringEmail(null);
    }
  }

  async function handleToggleMacosContacts() {
    const nextEnabled = !sourcesStatus.macos_contacts.enabled;
    setMacosBusy(nextEnabled ? "enabling" : "disabling");
    setMacosFeedback(null);
    try {
      const next = await api.setMacosContactsEnabled(nextEnabled);
      setSourcesStatus(next);
      if (nextEnabled) {
        if (next.macos_contacts.enabled) {
          setMacosFeedback({
            error: false,
            text: `macOS Contacts enabled · ${formatCount(next.macos_contacts.synced_count, "address", "addresses")} imported.`,
          });
        } else if (next.macos_contacts.last_error) {
          setMacosFeedback({
            error: true,
            text: next.macos_contacts.last_error,
          });
        }
      } else {
        setMacosFeedback({
          error: false,
          text: "macOS Contacts turned off and imported contacts removed.",
        });
      }
    } catch (err) {
      setMacosFeedback({
        error: true,
        text:
          err instanceof Error
            ? err.message
            : "Could not update macOS Contacts.",
      });
    } finally {
      setMacosBusy(null);
    }
  }

  async function handleRefreshMacosContacts() {
    setMacosBusy("refreshing");
    setMacosFeedback(null);
    try {
      const next = await api.refreshMacosContacts();
      setSourcesStatus(next);
      if (next.macos_contacts.last_error) {
        setMacosFeedback({
          error: true,
          text: next.macos_contacts.last_error,
        });
      } else {
        setMacosFeedback({
          error: false,
          text: `Refreshed macOS Contacts · ${formatCount(next.macos_contacts.synced_count, "address", "addresses")} imported.`,
        });
      }
    } catch (err) {
      setMacosFeedback({
        error: true,
        text:
          err instanceof Error
            ? err.message
            : "Could not refresh macOS Contacts.",
      });
    } finally {
      setMacosBusy(null);
    }
  }

  async function handleToggleGooglePeople(account: GooglePeopleAccountStatus) {
    const nextEnabled = !account.enabled;
    if (nextEnabled && (!account.eligible || !account.authorized)) {
      return;
    }
    setPeopleBusyByAccount((prev) => ({
      ...prev,
      [account.account_id]: nextEnabled ? "enabling" : "disabling",
    }));
    setPeopleFeedbackByAccount((prev) => {
      const copy = { ...prev };
      delete copy[account.account_id];
      return copy;
    });
    try {
      const next = await api.setGooglePeopleContactsEnabled(
        account.account_id,
        nextEnabled,
      );
      setSourcesStatus(next);
      const updated = next.google_people.find(
        (item) => item.account_id === account.account_id,
      );
      if (nextEnabled) {
        if (updated?.enabled) {
          setPeopleFeedbackByAccount((prev) => ({
            ...prev,
            [account.account_id]: {
              error: false,
              text: `Google contacts enabled · ${formatCount(updated.synced_count, "address", "addresses")} imported.`,
            },
          }));
        } else if (updated?.last_error) {
          setPeopleFeedbackByAccount((prev) => ({
            ...prev,
            [account.account_id]: {
              error: true,
              text: updated.last_error!,
            },
          }));
        }
      } else {
        setPeopleFeedbackByAccount((prev) => ({
          ...prev,
          [account.account_id]: {
            error: false,
            text: "Google contacts turned off and imported contacts removed.",
          },
        }));
      }
    } catch (err) {
      setPeopleFeedbackByAccount((prev) => ({
        ...prev,
        [account.account_id]: {
          error: true,
          text:
            err instanceof Error
              ? err.message
              : "Could not update Google contacts.",
        },
      }));
    } finally {
      setPeopleBusyByAccount((prev) => {
        const copy = { ...prev };
        delete copy[account.account_id];
        return copy;
      });
    }
  }

  async function handleGrantGoogleContactsAccess(
    account: GooglePeopleAccountStatus,
  ) {
    if (!account.eligible) return;
    setPeopleBusyByAccount((prev) => ({
      ...prev,
      [account.account_id]: "granting",
    }));
    setPeopleFeedbackByAccount((prev) => {
      const copy = { ...prev };
      delete copy[account.account_id];
      return copy;
    });
    try {
      const next = await api.grantGooglePeopleContactsAccess(
        account.account_id,
      );
      setSourcesStatus(next);
      const updated = next.google_people.find(
        (item) => item.account_id === account.account_id,
      );
      if (updated?.last_error) {
        setPeopleFeedbackByAccount((prev) => ({
          ...prev,
          [account.account_id]: {
            error: true,
            text: updated.last_error!,
          },
        }));
      } else if (updated?.enabled) {
        setPeopleFeedbackByAccount((prev) => ({
          ...prev,
          [account.account_id]: {
            error: false,
            text: `Google contacts enabled · ${formatCount(updated.synced_count, "address", "addresses")} imported.`,
          },
        }));
      }
    } catch (err) {
      setPeopleFeedbackByAccount((prev) => ({
        ...prev,
        [account.account_id]: {
          error: true,
          text:
            err instanceof Error
              ? err.message
              : "Could not grant Google contacts access.",
        },
      }));
    } finally {
      setPeopleBusyByAccount((prev) => {
        const copy = { ...prev };
        delete copy[account.account_id];
        return copy;
      });
    }
  }

  async function handleRefreshGooglePeople(account: GooglePeopleAccountStatus) {
    setPeopleBusyByAccount((prev) => ({
      ...prev,
      [account.account_id]: "refreshing",
    }));
    setPeopleFeedbackByAccount((prev) => {
      const copy = { ...prev };
      delete copy[account.account_id];
      return copy;
    });
    try {
      const next = await api.refreshGooglePeopleContacts(account.account_id);
      setSourcesStatus(next);
      const updated = next.google_people.find(
        (item) => item.account_id === account.account_id,
      );
      if (updated?.last_error) {
        setPeopleFeedbackByAccount((prev) => ({
          ...prev,
          [account.account_id]: {
            error: true,
            text: updated.last_error!,
          },
        }));
      } else {
        setPeopleFeedbackByAccount((prev) => ({
          ...prev,
          [account.account_id]: {
            error: false,
            text: `Refreshed Google contacts · ${formatCount(updated?.synced_count ?? 0, "address", "addresses")} imported.`,
          },
        }));
      }
    } catch (err) {
      setPeopleFeedbackByAccount((prev) => ({
        ...prev,
        [account.account_id]: {
          error: true,
          text:
            err instanceof Error
              ? err.message
              : "Could not refresh Google contacts.",
        },
      }));
    } finally {
      setPeopleBusyByAccount((prev) => {
        const copy = { ...prev };
        delete copy[account.account_id];
        return copy;
      });
    }
  }

  const totalIndexedMessages = indexStates.reduce(
    (sum, s) => sum + (s.indexed_message_count || 0),
    0,
  );
  const allBackfillsComplete =
    indexStates.length > 0 && indexStates.every((s) => s.backfill_complete);

  const showMacosContacts = !isWindows();
  const macos = sourcesStatus.macos_contacts;
  const macosPerm = macosPermissionMeta(macos.permission);
  const macosLastSynced = formatIsoTimestamp(macos.last_synced_at);
  const macosErrorBanner =
    macosFeedback?.error
      ? macosFeedback.text
      : macos.last_error || null;

  const activeOptionalCount =
    (showMacosContacts && macos.enabled ? 1 : 0) +
    sourcesStatus.google_people.filter((acct) => acct.enabled).length;

  return (
    <div>
      <h1 className="hearth-page-h1">Contacts</h1>
      <p className="hearth-page-sub">
        Control recipient autocomplete sources and manage forgotten addresses.
        Suggestions stay local on this {deviceNoun()}, make no network requests while you
        type, and are never shared with AI providers.
      </p>

      <div className="hearth-section-card" data-setting-id="contacts-sources">
        <div className="hearth-section-head">
          <span className="hearth-section-title">Local Mail Index</span>
          <span className="hearth-badge badge-mac">On · {staysOnDeviceLabel()}</span>
        </div>
        <p className="hearth-section-copy-tight">
          Hearth automatically builds a local recipient index from mail already
          synced across your connected accounts
          {accounts.length > 0 ? ` (${accounts.length} connected)` : ""}. No
          extra permissions or background network requests are needed.
        </p>
        {indexStates.length > 0 && (
          <div className="hearth-contacts-index-meta hearth-tabular">
            <span
              className={`hearth-status-dot ${allBackfillsComplete ? "ok" : "warn"}`}
              aria-hidden="true"
            />
            <span>
              {allBackfillsComplete ? "Index up to date" : "Indexing local mail…"}
              {" · "}
              {totalIndexedMessages.toLocaleString()} synced messages indexed
            </span>
          </div>
        )}
      </div>

      <div className="hearth-section-card">
        <div className="hearth-section-head">
          <span className="hearth-section-title">Optional Contact Sources</span>
          <span
            className={`hearth-badge ${
              activeOptionalCount > 0 ? "badge-mac" : "hearth-badge-neutral"
            } hearth-tabular`}
          >
            {activeOptionalCount > 0
              ? `${activeOptionalCount} enabled`
              : "Off by default"}
          </span>
        </div>
        <p className="hearth-section-copy">
          Optional sources are off by default. Imported contacts with no mail
          history always rank below people you have written to, and turning a
          source off deletes all rows it imported.
        </p>

        {sourcesLoading ? (
          <div className="hearth-empty-note" role="status">
            Loading optional contact sources…
          </div>
        ) : sourcesError ? (
          <div role="alert" className="hearth-alert-banner red">
            <div className="hearth-contacts-error-row">
              <span>{sourcesError}</span>
              <button
                type="button"
                className="hearth-btn small"
                onClick={() => void loadSourcesStatus()}
              >
                Retry
              </button>
            </div>
          </div>
        ) : (
          <>
            {showMacosContacts && (
              <div
                className="hearth-contacts-source-block"
                data-contact-source="macos_contacts"
                data-setting-id="contacts-macos"
              >
                <div className="hearth-toggle-row">
                  <div>
                    <div className="hearth-toggle-title">macOS Contacts</div>
                    <div className="hearth-toggle-desc">
                      Reads names and email addresses only from your Mac&apos;s
                      Contacts app. macOS prompts for Contacts permission only
                      when you turn this on. Turning it off deletes all imported
                      macOS Contacts rows from Hearth.
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={macos.enabled}
                    aria-label="Enable macOS Contacts"
                    disabled={!macos.supported || macosBusy !== null}
                    className={`hearth-switch ${macos.enabled ? "on" : ""}`}
                    onClick={() => void handleToggleMacosContacts()}
                  />
                </div>

                <div className="hearth-contacts-source-status">
                  <div className="hearth-contacts-source-meta hearth-tabular">
                    <span
                      className={`hearth-status-dot ${macosPerm.dotClass}`}
                      aria-hidden="true"
                    />
                    <span>{macosPerm.label}</span>
                    {macosBusy === "enabling" ? (
                      <span>· Requesting permission &amp; syncing…</span>
                    ) : macosBusy === "disabling" ? (
                      <span>· Removing imported contacts…</span>
                    ) : macosBusy === "refreshing" ? (
                      <span>· Refreshing…</span>
                    ) : macos.enabled ? (
                      <>
                        <span>
                          · {formatCount(macos.synced_count, "address", "addresses")} imported
                        </span>
                        {macosLastSynced && (
                          <span>· Synced {macosLastSynced}</span>
                        )}
                      </>
                    ) : null}
                  </div>

                  {macos.enabled && (
                    <div className="hearth-contacts-source-actions">
                      <button
                        type="button"
                        className="hearth-btn small"
                        disabled={macosBusy !== null}
                        aria-label="Refresh macOS Contacts"
                        onClick={() => void handleRefreshMacosContacts()}
                      >
                        {macosBusy === "refreshing" ? "Refreshing…" : "Refresh"}
                      </button>
                    </div>
                  )}
                </div>

                {macosErrorBanner && (
                  <div
                    role="alert"
                    className="hearth-alert-banner red hearth-contacts-source-banner"
                  >
                    {macosErrorBanner}
                    {macos.permission === "denied" && (
                      <span>
                        {" "}
                        You can grant access in System Settings → Privacy &amp;
                        Security → Contacts.
                      </span>
                    )}
                  </div>
                )}

                {macosFeedback && !macosFeedback.error && (
                  <div
                    role="status"
                    className="hearth-alert-banner green hearth-contacts-source-banner"
                  >
                    {macosFeedback.text}
                  </div>
                )}
              </div>
            )}

            <div
              className="hearth-contacts-source-block"
              data-contact-source="google_people"
              data-setting-id="contacts-google"
            >
              <div className="hearth-toggle-title">Google contacts</div>
              <div className="hearth-toggle-desc">
                Imports names and email addresses from your Google saved
                contacts (<code className="hearth-mono">contacts.readonly</code>)
                and Other contacts (
                <code className="hearth-mono">contacts.other.readonly</code>)
                for local recipient autocomplete. Read-only contacts access is
                requested at Google sign-in and can be turned off at any time.
                Turning it off deletes imported Google contacts for that
                account.
              </div>

              {sourcesStatus.google_people.length === 0 ? (
                <div className="hearth-empty-note hearth-contacts-people-empty">
                  No Google accounts connected yet. Connect a Google account in
                  Accounts &amp; Connections to use Google contacts.
                </div>
              ) : (
                <ul
                  className="hearth-contacts-account-list"
                  aria-label="Google contacts accounts"
                >
                  {sourcesStatus.google_people.map((acct) => {
                    const busy = peopleBusyByAccount[acct.account_id] ?? null;
                    const feedback =
                      peopleFeedbackByAccount[acct.account_id] ?? null;
                    const lastSynced = formatIsoTimestamp(acct.last_synced_at);
                    const errorBanner = feedback?.error
                      ? feedback.text
                      : acct.last_error || null;
                    const missingScopeLabel =
                      missingGoogleContactsScopeLabel(acct);
                    const isPartialScope = missingScopeLabel !== null;
                    const isNotGranted = acct.eligible && !acct.authorized;

                    return (
                      <li
                        key={acct.account_id}
                        className="hearth-contacts-people-card"
                      >
                        <div className="hearth-contacts-people-top">
                          <div className="hearth-contacts-row-info">
                            <div className="hearth-contacts-row-primary">
                              <span className="hearth-contacts-row-name hearth-mono">
                                {acct.email}
                              </span>
                              {!acct.eligible ? (
                                <span className="hearth-badge hearth-badge-neutral">
                                  Unavailable
                                </span>
                              ) : isNotGranted ? (
                                <span className="hearth-badge hearth-badge-neutral">
                                  Not granted
                                </span>
                              ) : acct.enabled ? (
                                <span className="hearth-badge badge-mac">
                                  On
                                </span>
                              ) : (
                                <span className="hearth-badge hearth-badge-neutral">
                                  Off
                                </span>
                              )}
                              {acct.eligible && isPartialScope && (
                                <span className="hearth-badge badge-cloud">
                                  Partial access
                                </span>
                              )}
                            </div>

                            {!acct.eligible ? (
                              <div className="hearth-contacts-row-meta">
                                {acct.ineligible_reason ||
                                  "Reconnect this Google account in Accounts & Connections to manage Google contacts."}
                              </div>
                            ) : (
                              <div className="hearth-contacts-source-meta hearth-tabular">
                                <span
                                  className={`hearth-status-dot ${
                                    errorBanner
                                      ? "error"
                                      : acct.enabled && acct.authorized
                                        ? isPartialScope
                                          ? "warn"
                                          : "ok"
                                        : "neutral"
                                  }`}
                                  aria-hidden="true"
                                />
                                {busy === "granting" ? (
                                  <span>
                                    Waiting for browser consent &amp; syncing…
                                  </span>
                                ) : busy === "enabling" ? (
                                  <span>Importing Google contacts…</span>
                                ) : busy === "disabling" ? (
                                  <span>Removing imported contacts…</span>
                                ) : busy === "refreshing" ? (
                                  <span>Refreshing…</span>
                                ) : isNotGranted ? (
                                  <span>Contacts access not granted</span>
                                ) : acct.enabled ? (
                                  <>
                                    <span>
                                      {formatCount(
                                        acct.synced_count,
                                        "address",
                                        "addresses",
                                      )}{" "}
                                      imported
                                    </span>
                                    {lastSynced && (
                                      <span>· Synced {lastSynced}</span>
                                    )}
                                    {missingScopeLabel && (
                                      <span>· {missingScopeLabel}</span>
                                    )}
                                  </>
                                ) : (
                                  <>
                                    <span>Off</span>
                                    {missingScopeLabel && (
                                      <span>· {missingScopeLabel}</span>
                                    )}
                                  </>
                                )}
                              </div>
                            )}
                          </div>

                          <div className="hearth-contacts-source-actions">
                            {acct.eligible && (isNotGranted || isPartialScope) && (
                              <button
                                type="button"
                                className="hearth-btn small"
                                disabled={busy !== null}
                                aria-label={`Grant Google contacts access for ${acct.email}`}
                                onClick={() =>
                                  void handleGrantGoogleContactsAccess(acct)
                                }
                              >
                                {busy === "granting"
                                  ? "Granting…"
                                  : "Grant access"}
                              </button>
                            )}
                            {acct.eligible && acct.authorized && acct.enabled && (
                              <button
                                type="button"
                                className="hearth-btn small"
                                disabled={busy !== null}
                                aria-label={`Refresh Google contacts for ${acct.email}`}
                                onClick={() =>
                                  void handleRefreshGooglePeople(acct)
                                }
                              >
                                {busy === "refreshing"
                                  ? "Refreshing…"
                                  : "Refresh"}
                              </button>
                            )}
                            <button
                              type="button"
                              role="switch"
                              aria-checked={acct.enabled}
                              aria-label={`Enable Google contacts for ${acct.email}`}
                              disabled={
                                !acct.eligible ||
                                !acct.authorized ||
                                busy !== null
                              }
                              className={`hearth-switch ${acct.enabled ? "on" : ""}`}
                              onClick={() =>
                                void handleToggleGooglePeople(acct)
                              }
                            />
                          </div>
                        </div>

                        {errorBanner && (
                          <div
                            role="alert"
                            className="hearth-alert-banner red hearth-contacts-source-banner"
                          >
                            {errorBanner}
                          </div>
                        )}

                        {feedback && !feedback.error && (
                          <div
                            role="status"
                            className="hearth-alert-banner green hearth-contacts-source-banner"
                          >
                            {feedback.text}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </>
        )}
      </div>

      <div className="hearth-section-card" data-setting-id="contacts-forgotten">
        <div className="hearth-section-head">
          <span className="hearth-section-title">Forgotten Addresses</span>
          <span className="hearth-badge hearth-badge-neutral hearth-tabular">
            {forgotten.length} hidden
          </span>
        </div>
        <p className="hearth-section-copy">
          Addresses you hid from recipient autocomplete with Forget or{" "}
          <KeyboardHint>Shift+Delete</KeyboardHint>. Restoring an address allows
          it to appear in To, Cc, and Bcc suggestions again.
        </p>

        {restoreFeedback && (
          <div
            role={restoreFeedback.error ? "alert" : "status"}
            className={`hearth-alert-banner ${restoreFeedback.error ? "red" : "green"}`}
          >
            {restoreFeedback.text}
          </div>
        )}

        {forgottenLoading ? (
          <div className="hearth-empty-note" role="status">
            Loading forgotten addresses…
          </div>
        ) : forgottenError ? (
          <div role="alert" className="hearth-alert-banner red">
            <div className="hearth-contacts-error-row">
              <span>{forgottenError}</span>
              <button
                type="button"
                className="hearth-btn small"
                onClick={() => void loadForgotten()}
              >
                Retry
              </button>
            </div>
          </div>
        ) : forgotten.length === 0 ? (
          <div className="hearth-empty-note">
            No forgotten addresses. You can hide any suggestion from the To, Cc,
            or Bcc autocomplete list.
          </div>
        ) : (
          <ul
            className="hearth-contacts-list"
            aria-label="Forgotten contact addresses"
          >
            {forgotten.map((contact) => {
              const isRestoring = restoringEmail === contact.email;
              const lastSeen = formatUnixTimestamp(contact.last_seen_at);
              return (
                <li key={contact.email} className="hearth-contacts-row">
                  <div className="hearth-contacts-row-info">
                    <div className="hearth-contacts-row-primary">
                      {contact.display_name && (
                        <span className="hearth-contacts-row-name">
                          {contact.display_name}
                        </span>
                      )}
                      <span className="hearth-contacts-row-email hearth-mono">
                        {contact.email}
                      </span>
                    </div>
                    {lastSeen && (
                      <div className="hearth-contacts-row-meta">
                        Last seen {lastSeen}
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    className="hearth-btn small"
                    disabled={isRestoring}
                    aria-label={`Restore ${contact.email}`}
                    onClick={() => void handleRestore(contact)}
                  >
                    {isRestoring ? "Restoring…" : "Restore"}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
