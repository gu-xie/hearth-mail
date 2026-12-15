import { useCallback, useEffect, useState } from "react";
import {
  HEARTH_EVENTS,
  hearthApi,
  listenHearthEvent,
  type ContactSourcesStatus,
  type GoogleContactsReconnectAccount,
} from "../../contracts";
import "./contactsReconnectBanner.css";

export interface GoogleContactsReconnectBannerApi {
  getContactSourcesStatus: () => Promise<ContactSourcesStatus>;
  grantGooglePeopleContactsAccess: (
    accountId: string,
  ) => Promise<ContactSourcesStatus>;
  dismissGoogleContactsReconnectBanner: () => Promise<ContactSourcesStatus>;
}

const tauriReconnectBannerApi: GoogleContactsReconnectBannerApi = {
  getContactSourcesStatus: () => hearthApi.getContactSourcesStatus(),
  grantGooglePeopleContactsAccess: (accountId) =>
    hearthApi.grantGooglePeopleContactsAccess(accountId),
  dismissGoogleContactsReconnectBanner: () =>
    hearthApi.dismissGoogleContactsReconnectBanner(),
};

function isTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    Boolean(
      (window as unknown as { __TAURI_INTERNALS__?: unknown })
        .__TAURI_INTERNALS__,
    )
  );
}

export interface GoogleContactsReconnectBannerProps {
  /** When false (e.g. demo inbox), the banner stays hidden and makes no IPC calls. */
  enabled?: boolean;
  /** Injectable API for tests; defaults to `hearthApi` in Tauri runtime. */
  api?: GoogleContactsReconnectBannerApi;
  /** Optional preloaded status for tests or immediate rendering. */
  initialStatus?: ContactSourcesStatus;
}

/**
 * One-time, non-blocking banner shown in the main window for existing Gmail accounts
 * whose stored OAuth tokens predate Google contacts sign-in scopes.
 */
export function GoogleContactsReconnectBanner({
  enabled = true,
  api,
  initialStatus,
}: GoogleContactsReconnectBannerProps) {
  const canInvoke = enabled && (Boolean(api) || isTauriRuntime());
  const resolvedApi = api ?? tauriReconnectBannerApi;

  const [status, setStatus] = useState<ContactSourcesStatus | null>(
    () => initialStatus ?? null,
  );
  const [locallyDismissed, setLocallyDismissed] = useState(false);
  const [reconnectingEmail, setReconnectingEmail] = useState<string | null>(
    null,
  );
  const [dismissing, setDismissing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refreshStatus = useCallback(async () => {
    if (!canInvoke) return;
    try {
      const next = await resolvedApi.getContactSourcesStatus();
      setStatus(next);
    } catch {
      // Non-fatal: keep banner hidden if status cannot be loaded.
    }
  }, [canInvoke, resolvedApi]);

  useEffect(() => {
    if (!canInvoke || initialStatus !== undefined) return;
    let active = true;
    void resolvedApi
      .getContactSourcesStatus()
      .then((next) => {
        if (active) setStatus(next);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [canInvoke, initialStatus, resolvedApi]);

  useEffect(() => {
    if (!enabled || api || !isTauriRuntime()) return;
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
      listenHearthEvent(HEARTH_EVENTS.CONTACT_SOURCES_UPDATED, (next) => {
        if (active) setStatus(next);
      }),
    );
    register(
      listenHearthEvent(HEARTH_EVENTS.OAUTH_COMPLETE, () => {
        if (active) void refreshStatus();
      }),
    );
    register(
      listenHearthEvent(HEARTH_EVENTS.ACCOUNT_AUTH_CHANGED, () => {
        if (active) void refreshStatus();
      }),
    );

    return () => {
      active = false;
      for (const unlisten of unlisteners) {
        unlisten();
      }
    };
  }, [enabled, api, refreshStatus]);

  const prompt = status?.google_contacts_reconnect_prompt;
  const affectedAccounts = prompt?.accounts ?? [];
  const shouldShow =
    enabled &&
    !locallyDismissed &&
    Boolean(prompt?.should_show) &&
    !prompt?.dismissed &&
    affectedAccounts.length > 0;

  if (!shouldShow) {
    return null;
  }

  const busy = reconnectingEmail !== null || dismissing;

  async function reconnectAccounts(
    targets: readonly GoogleContactsReconnectAccount[],
  ) {
    if (busy || targets.length === 0) return;
    setError(null);
    try {
      for (const account of targets) {
        setReconnectingEmail(account.email);
        const next = await resolvedApi.grantGooglePeopleContactsAccess(
          account.account_id,
        );
        setStatus(next);
        const updated = next.google_people.find(
          (item) => item.account_id === account.account_id,
        );
        if (updated?.last_error) {
          setError(updated.last_error);
          break;
        }
        const stillPending =
          next.google_contacts_reconnect_prompt.accounts.some(
            (item) => item.account_id === account.account_id,
          );
        if (stillPending) {
          break;
        }
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Could not reconnect Google contacts.",
      );
    } finally {
      setReconnectingEmail(null);
    }
  }

  async function handleDismiss() {
    if (busy) return;
    setDismissing(true);
    setError(null);
    try {
      const next = await resolvedApi.dismissGoogleContactsReconnectBanner();
      setStatus(next);
      setLocallyDismissed(true);
    } catch {
      // Non-fatal: keep hidden for this session even if persistence fails.
      setLocallyDismissed(true);
    } finally {
      setDismissing(false);
    }
  }

  const multipleAccounts = affectedAccounts.length > 1;

  return (
    <div
      className="hearth-contacts-reconnect-banner"
      role="region"
      aria-label="Reconnect to add your Google contacts"
    >
      <div className="hearth-contacts-reconnect-main">
        <div className="hearth-contacts-reconnect-copy">
          <span
            className="hearth-contacts-reconnect-dot"
            aria-hidden="true"
          />
          <span className="hearth-contacts-reconnect-title">
            Reconnect to add your Google contacts
          </span>
          <ul
            className="hearth-contacts-reconnect-accounts"
            aria-label="Google accounts missing contacts access"
          >
            {affectedAccounts.map((account) => (
              <li key={account.account_id}>
                {multipleAccounts ? (
                  <button
                    type="button"
                    className="hearth-contacts-reconnect-account-chip"
                    disabled={busy}
                    aria-label={`Reconnect ${account.email}`}
                    onClick={() => void reconnectAccounts([account])}
                  >
                    {reconnectingEmail === account.email
                      ? `Reconnecting ${account.email}…`
                      : account.email}
                  </button>
                ) : (
                  <span className="hearth-contacts-reconnect-account-chip">
                    {account.email}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>

        <div className="hearth-contacts-reconnect-actions">
          <button
            type="button"
            className="hearth-contacts-reconnect-primary"
            disabled={busy}
            onClick={() => void reconnectAccounts(affectedAccounts)}
          >
            {reconnectingEmail !== null ? "Reconnecting…" : "Reconnect"}
          </button>
          <button
            type="button"
            className="hearth-contacts-reconnect-dismiss"
            disabled={busy}
            onClick={() => void handleDismiss()}
          >
            Not now
          </button>
        </div>
      </div>

      {error && (
        <div className="hearth-contacts-reconnect-error" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}
