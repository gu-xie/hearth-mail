import {
  hearthApi,
  type Account,
  type AccountHealth,
  type AiEndpointHealth,
  type AppConfig,
  type ConnectionsHealth,
  type DisconnectAccountResult,
  type ProviderHealth,
  type SyncHealth,
  type TokenHealth,
} from "../../contracts";
import {
  getClassifierProfilePrivacyBadge,
  getDraftProfilePrivacyBadge,
} from "../privacy/privacyBadge";
import { EMPTY_GMAIL_CLIENT_STATUS, isTauriRuntime } from "./gmailSetup";
import { secretStoreShortName, staysOnDeviceLabel } from "../shared/platform";

export type HealthTone = "ok" | "warn" | "error" | "neutral";

export interface HealthChip {
  id: "mail" | "client" | "classifier" | "drafting";
  label: string;
  value: string;
  tone: HealthTone;
}

/** Backend calls used by the Accounts & Connections health view; swappable for tests. */
export interface ConnectionsApi {
  getHealth: () => Promise<ConnectionsHealth>;
  removeAccount: (accountId: string) => Promise<DisconnectAccountResult | void>;
  checkClassifier: (profileId: string) => Promise<ProviderHealth>;
}

export const tauriConnectionsApi: ConnectionsApi = {
  getHealth: () => hearthApi.getConnectionsHealth(),
  removeAccount: (id) => hearthApi.removeAccount(id),
  checkClassifier: (id) => hearthApi.checkClassifierHealth(id),
};

const TOKEN_LABEL: Record<TokenHealth, string> = {
  valid: "Signed in",
  refreshable: "Signed in",
  expired: "Signed out",
  missing: "Signed out",
  reconnect_required: "Reconnect required",
  demo: "Demo",
  unsupported: "Not supported yet",
};

export function tokenLabel(token: TokenHealth): string {
  return TOKEN_LABEL[token];
}

export function tokenTone(token: TokenHealth): HealthTone {
  if (token === "expired" || token === "missing" || token === "reconnect_required") {
    return "error";
  }
  if (token === "unsupported") return "warn";
  if (token === "demo") return "neutral";
  return "ok";
}

/** "Synced 3 min ago", "Never synced", … relative to `now`. */
export function syncLabel(
  sync: SyncHealth,
  lastSyncAt: string | null | undefined,
  now: Date = new Date(),
): string {
  if (sync === "never" || !lastSyncAt) return "Never synced";
  const mins = Math.max(0, Math.round((now.getTime() - Date.parse(lastSyncAt)) / 60000));
  if (mins < 1) return "Synced just now";
  if (mins < 60) return `Synced ${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `Synced ${hours} h ago`;
  return `Synced ${Math.round(hours / 24)} days ago`;
}

function endpointChip(
  id: "classifier" | "drafting",
  label: string,
  ep: AiEndpointHealth | null | undefined,
): HealthChip {
  if (!ep) return { id, label, value: "No active profile", tone: "error" };
  if (ep.off) return { id, label, value: "Off", tone: "neutral" };
  if (ep.needs_attention) {
    return {
      id,
      label,
      value: `${ep.profile_id}: ${ep.detail}`,
      tone: "error",
    };
  }
  const where =
    ep.badge?.scope === "on_this_mac" && ep.badge.label === "Stays on this Mac"
      ? staysOnDeviceLabel()
      : (ep.badge?.label ?? "invalid URL");
  return {
    id,
    label,
    value: `${ep.profile_id} · ${where}`,
    tone: ep.badge?.is_cloud ? "warn" : "ok",
  };
}

/** The four chips of the health bar: mail accounts, OAuth client, sorting, drafting. */
export function summarizeHealth(health: ConnectionsHealth): HealthChip[] {
  const accounts = health.accounts;
  const attention = accounts.filter((a) => a.needs_attention).length;
  const stale = accounts.filter((a) => !a.needs_attention && a.sync === "stale").length;
  const mail: HealthChip =
    accounts.length === 0
      ? { id: "mail", label: "Mail", value: "No accounts", tone: "neutral" }
      : attention > 0
        ? {
            id: "mail",
            label: "Mail",
            value: `${attention} of ${accounts.length} ${
              accounts.length === 1 ? "account needs" : "accounts need"
            } attention`,
            tone: "error",
          }
        : stale > 0
          ? {
              id: "mail",
              label: "Mail",
              value: `${stale} ${stale === 1 ? "account" : "accounts"} not synced recently`,
              tone: "warn",
            }
          : {
              id: "mail",
              label: "Mail",
              value: health.demo_mode
                ? `${accounts.length} demo ${accounts.length === 1 ? "account" : "accounts"}`
                : `${accounts.length} ${accounts.length === 1 ? "account" : "accounts"} OK`,
              tone: health.demo_mode ? "neutral" : "ok",
            };

  const c = health.gmail_client;
  const hasByoGmailAccount = accounts.some(
    (a) => a.provider === "gmail" && a.oauth_client_kind !== "hearth",
  );
  const client: HealthChip = c.configured
    ? c.source === "env"
      ? { id: "client", label: "OAuth client", value: "From environment", tone: "warn" }
      : { id: "client", label: "OAuth client", value: `In ${secretStoreShortName()}`, tone: "ok" }
    : c.hearth_oauth_available && !hasByoGmailAccount
      ? { id: "client", label: "OAuth client", value: "Built-in Google sign-in", tone: "ok" }
      : {
          id: "client",
          label: "OAuth client",
          value: "Not set up",
          tone: hasByoGmailAccount ? "error" : "neutral",
        };

  return [
    mail,
    client,
    endpointChip("classifier", "Sorting", health.classifier),
    endpointChip("drafting", "Drafting", health.drafting),
  ];
}

export function accountHealthById(
  health: ConnectionsHealth | null,
): Map<string, AccountHealth> {
  return new Map((health?.accounts ?? []).map((a) => [a.account_id, a]));
}

function previewEndpoint(
  config: AppConfig,
  domain: "classification" | "drafting",
): AiEndpointHealth | null {
  const section = domain === "classification" ? config.classifier : config.drafting;
  const profile = section.profiles[section.active];
  if (!profile) return null;
  const badge =
    domain === "classification"
      ? getClassifierProfilePrivacyBadge(profile as AppConfig["classifier"]["profiles"][string])
      : getDraftProfilePrivacyBadge(profile as AppConfig["drafting"]["profiles"][string]);
  const off = profile.kind === "off";
  return {
    domain,
    profile_id: section.active,
    kind: profile.kind,
    base_url: profile.base_url,
    model: profile.model,
    badge,
    off,
    blocked_by_local_only: false,
    keychain_item: profile.keychain_item,
    has_secret: null,
    needs_attention: false,
    detail: off
      ? `AI ${domain === "classification" ? "sorting" : "drafting"} is off.`
      : (badge?.label ?? ""),
  };
}

/** Browser preview: a snapshot built from the demo accounts and config, nothing stored. */
export function previewConnectionsHealth(
  accounts: readonly Account[],
  config: AppConfig | undefined,
  now: Date = new Date(),
): ConnectionsHealth {
  return {
    accounts: accounts.map((a) => ({
      account_id: a.id,
      email: a.email,
      provider: a.provider,
      token: "demo",
      sync: "recent",
      last_sync_at: a.last_sync_at ?? now.toISOString(),
      address_unknown: false,
      needs_attention: false,
      detail: "Demo account with sample mail.",
      imap_preset: null,
      imap_host: null,
      smtp_host: null,
      reconnect_required: false,
      reconnect_reason: null,
    })),
    gmail_client: EMPTY_GMAIL_CLIENT_STATUS,
    classifier: config ? previewEndpoint(config, "classification") : null,
    drafting: config ? previewEndpoint(config, "drafting") : null,
    demo_mode: true,
    checked_at: now.toISOString(),
  };
}

export function defaultConnectionsApi(
  accounts: readonly Account[],
  config: AppConfig | undefined,
): ConnectionsApi {
  if (isTauriRuntime()) return tauriConnectionsApi;
  return {
    getHealth: async () => previewConnectionsHealth(accounts, config),
    removeAccount: () =>
      Promise.reject(new Error("Disconnecting accounts is available in the Hearth Mail desktop app.")),
    checkClassifier: async (profileId) => ({
      provider_id: profileId,
      status: "healthy",
      latency_ms: 12,
      message: `Demo profile '${profileId}' ready`,
      checked_at: new Date().toISOString(),
    }),
  };
}
