import {
  hearthApi,
  type Account,
  type AppConfig,
  type ClassifierProfile,
  type DraftProfile,
  type PaneLayoutMode,
  type PrivacyBadge,
  type SyncErrorKind,
  type TwoPaneAfterTriage,
} from "../../contracts";
import { classifySyncError } from "../inbox/syncErrorUtils";
import {
  DEFAULT_JEV_BASE_URL,
  getClassifierProfilePrivacyBadge,
  getDraftProfilePrivacyBadge,
  offlinePrivacyBadge,
  safeClassifyEndpointPrivacy,
} from "../privacy/privacyBadge";
import {
  clampTwoPaneEmailZoom,
  defaultKeychainItemForProfile,
  resolvePaneLayout,
  resolveTwoPaneAfterTriage,
  resolveTwoPaneEmailZoom,
  stripSecretsFromConfig,
} from "../settings/configUtils";
import { isTauriRuntime } from "./gmailSetup";
import {
  deviceNoun,
  onThisDeviceLabel,
  secretStoreShortName,
} from "../shared/platform";

/** Where AI sorting runs. Each mode maps to one existing classifier profile. */
export type AiMode = "this_mac" | "network" | "cloud" | "off";

export interface AiModeOption {
  mode: AiMode;
  title: string;
  detail: string;
  /** Classifier profile the mode switches to, or null if the config has none for it. */
  profileId: string | null;
  badge: PrivacyBadge | null;
}

/** Which mode a profile belongs to: `off` by kind, the rest by URL-derived privacy scope. */
export function modeOfProfile(profile: ClassifierProfile): AiMode | null {
  if (profile.kind === "off") return "off";
  switch (getClassifierProfilePrivacyBadge(profile)?.scope) {
    case "on_this_mac":
      return "this_mac";
    case "on_your_network":
      return "network";
    case "external_host":
      return "cloud";
    default:
      return null;
  }
}

/** Profile ids tried first for each mode, so the stock `jev` / `local` / `strix` / `off` win. */
const PREFERRED_PROFILE: Record<AiMode, string> = {
  cloud: "jev",
  this_mac: "local",
  network: "strix",
  off: "off",
};

function getModeCopy(): Record<AiMode, { title: string; detail: string }> {
  const device = deviceNoun();
  return {
    cloud: {
      title: "Cloud AI (Optional)",
      detail: `Hearth hosts no classifier. Optional cloud AI activates only after you enter your own API key; mail goes straight from your ${device} to the provider you choose.`,
    },
    this_mac: {
      title: onThisDeviceLabel(),
      detail: `Ollama, LM Studio or llama.cpp running locally. Nothing leaves your ${device}.`,
    },
    network: {
      title: "On my network",
      detail: "An AI server on your LAN. Mail text stays on your network.",
    },
    off: {
      title: "No AI sorting",
      detail: "Keep the Split Inbox manual. You can turn AI on later in Settings.",
    },
  };
}

export const AI_MODES: readonly AiMode[] = ["this_mac", "network", "cloud", "off"];

/** Finds the classifier profile that backs a mode: the active one if it fits, else the stock id, else the first match. */
export function profileForMode(config: AppConfig, mode: AiMode): string | null {
  const profiles = config.classifier.profiles;
  const matches = (profile: ClassifierProfile | undefined) =>
    profile !== undefined && modeOfProfile(profile) === mode;
  // The active profile wins (e.g. one just added by AI server discovery), then the stock id.
  const active = config.classifier.active;
  if (matches(profiles[active])) return active;
  const preferred = PREFERRED_PROFILE[mode];
  if (matches(profiles[preferred])) return preferred;
  const ids = Object.keys(profiles).sort();
  return ids.find((id) => matches(profiles[id])) ?? null;
}

export function aiModeOptions(config: AppConfig): AiModeOption[] {
  const modeCopy = getModeCopy();
  return AI_MODES.map((mode) => {
    const profileId = profileForMode(config, mode);
    const profile = profileId ? config.classifier.profiles[profileId] : undefined;
    return {
      mode,
      ...modeCopy[mode],
      profileId,
      badge: profile ? getClassifierProfilePrivacyBadge(profile) : null,
    };
  });
}

/** The mode that matches the current active classifier, if any. */
export function currentAiMode(config: AppConfig): AiMode | null {
  const active = config.classifier.profiles[config.classifier.active];
  return active ? modeOfProfile(active) : null;
}

/**
 * Points the classifier at the mode's profile. Every mode falls back only to `off`, so a
 * failure never silently sends mail somewhere else. With `localOnly` on, the cloud mode is
 * refused.
 */
export function applyAiMode(
  config: AppConfig,
  mode: AiMode,
  localOnly: boolean,
): AppConfig {
  if (localOnly && mode === "cloud") {
    throw new Error("Local-only mode blocks cloud AI. Pick another option or turn it off.");
  }
  const profileId = profileForMode(config, mode);
  if (!profileId) {
    throw new Error(`No AI profile is set up for “${getModeCopy()[mode].title}”.`);
  }
  const offId = profileForMode(config, "off");
  const fallback = offId && offId !== profileId ? [offId] : [];
  const compare = config.classifier.compare;
  return {
    ...config,
    classifier: {
      ...config.classifier,
      active: profileId,
      fallback,
      // Compare mode would call a second profile; keep first-run setup to one destination.
      compare: compare ? { ...compare, enabled: false } : compare,
    },
    privacy: { ...config.privacy, local_only_mode: localOnly },
  };
}

/** Keychain secret operations used in onboarding; swappable for tests and browser preview. */
export interface SecretApi {
  hasProviderSecret: (itemKey: string) => Promise<boolean>;
  setProviderSecret: (itemKey: string, value: string) => Promise<void>;
}

export const tauriSecretApi: SecretApi = {
  hasProviderSecret: (itemKey) => hearthApi.hasProviderSecret(itemKey),
  setProviderSecret: (itemKey, value) => hearthApi.setProviderSecret(itemKey, value),
};

export const browserSecretApi: SecretApi = {
  hasProviderSecret: async () => false,
  setProviderSecret: async () => {
    throw new Error(`${secretStoreShortName()} storage is available in the Hearth Mail desktop app.`);
  },
};

export function defaultSecretApi(): SecretApi {
  return isTauriRuntime() ? tauriSecretApi : browserSecretApi;
}

/** 3-option classifier choice in the wizard (local-by-default; cloud is optional opt-in). */
export type ClassifierChoice = "local" | "cloud" | "off";

export const DEFAULT_LOCAL_CLASSIFIER_URL = "http://127.0.0.1:11434";
export const DEFAULT_LOCAL_CLASSIFIER_MODEL = "clef-flash";
export const DEFAULT_JEV_MODEL = "jev-latest";

export function jevClassifierProfileInfo(config: AppConfig): {
  profileId: string;
  profile: ClassifierProfile;
  badge: PrivacyBadge;
  keychainItem: string;
} {
  const profiles = config.classifier.profiles;
  const activeId = config.classifier.active;
  const activeProfile = profiles[activeId];
  const profileId =
    activeProfile?.kind === "jev"
      ? activeId
      : profiles.jev?.kind === "jev"
        ? "jev"
        : Object.keys(profiles)
            .sort()
            .find((id) => profiles[id].kind === "jev") ?? "jev";
  const existing = profiles[profileId];
  const profile: ClassifierProfile = existing ?? {
    kind: "jev",
    base_url: null,
    model: DEFAULT_JEV_MODEL,
    keychain_item: "hearth.jev",
  };
  const badge =
    getClassifierProfilePrivacyBadge(profile) ??
    safeClassifyEndpointPrivacy(DEFAULT_JEV_BASE_URL)!;
  const keychainItem = profile.keychain_item?.trim() || "hearth.jev";
  return { profileId, profile, badge, keychainItem };
}

export function initialClassifierLocalInputs(config: AppConfig): {
  profileId: string;
  baseUrl: string;
  model: string;
} {
  const profiles = config.classifier.profiles;
  const isLocalOrLan = (p: ClassifierProfile | undefined): boolean => {
    if (!p || p.kind === "off" || p.kind === "jev") return false;
    const badge = getClassifierProfilePrivacyBadge(p);
    return badge ? !badge.is_cloud : false;
  };

  const activeId = config.classifier.active;
  const preferredId = isLocalOrLan(profiles[activeId])
    ? activeId
    : isLocalOrLan(profiles.local)
      ? "local"
      : Object.keys(profiles)
          .sort()
          .find((id) => isLocalOrLan(profiles[id])) ?? "local";
  const chosen = profiles[preferredId];
  return {
    profileId: preferredId,
    baseUrl: chosen?.base_url?.trim() || DEFAULT_LOCAL_CLASSIFIER_URL,
    model: chosen?.model?.trim() || DEFAULT_LOCAL_CLASSIFIER_MODEL,
  };
}

export function defaultClassifierChoice(config: AppConfig): ClassifierChoice {
  const active = config.classifier.profiles[config.classifier.active];
  if (!active || active.kind === "off") return "off";
  if (config.privacy.local_only_mode) {
    const badge = getClassifierProfilePrivacyBadge(active);
    return active.kind === "jev" || badge?.is_cloud ? "off" : "local";
  }
  if (active.kind === "jev") return "cloud";
  const badge = getClassifierProfilePrivacyBadge(active);
  if (badge?.is_cloud) return "cloud";
  return "local";
}

export interface ClassifierChoiceInput {
  choice: ClassifierChoice;
  localOnly: boolean;
  localProfileId?: string;
  localBaseUrl?: string;
  localModel?: string;
}

/**
 * Applies the Step 2 AI Classifier selection and local-only toggle cleanly to `[classifier]`
 * and `[privacy]`. Guarantees zero secrets in `AppConfig` and creates/updates missing profiles
 * so every option works right inside the wizard.
 */
export function applyClassifierChoice(
  config: AppConfig,
  input: ClassifierChoiceInput,
): AppConfig {
  const profiles = { ...config.classifier.profiles };
  const existingOffId = Object.keys(profiles).find((id) => profiles[id].kind === "off");
  const offId = existingOffId ?? "off";
  if (!existingOffId) {
    profiles.off = { kind: "off", base_url: null, model: null, keychain_item: null };
  }

  let nextActive = offId;
  let fallback: string[] = [];

  if (input.choice === "cloud") {
    if (input.localOnly) {
      throw new Error("Local-only mode blocks cloud AI. Pick another option or turn it off.");
    }
    const jev = jevClassifierProfileInfo(config);
    profiles[jev.profileId] = {
      kind: "jev",
      base_url: jev.profile.base_url ?? null,
      model: jev.profile.model ?? DEFAULT_JEV_MODEL,
      keychain_item: jev.keychainItem,
    };
    nextActive = jev.profileId;
    fallback = offId !== nextActive ? [offId] : [];
  } else if (input.choice === "local") {
    const defaults = initialClassifierLocalInputs(config);
    const targetId = input.localProfileId?.trim() || defaults.profileId || "local";
    const existing = profiles[targetId];
    const baseUrl = (input.localBaseUrl ?? defaults.baseUrl).trim();
    const badge = safeClassifyEndpointPrivacy(baseUrl);
    if (!badge) {
      throw new Error(
        "Enter a valid local or LAN endpoint URL (for example, http://127.0.0.1:11434).",
      );
    }
    if (input.localOnly && badge.is_cloud) {
      throw new Error(
        `Local-only mode blocks cloud endpoints. Use a ${deviceNoun()} or LAN address, or turn off local-only mode.`,
      );
    }
    const model = (input.localModel ?? defaults.model).trim();
    if (!model) {
      throw new Error("Enter a model name for your classifier server.");
    }
    profiles[targetId] = {
      kind: existing?.kind === "logprob" ? "logprob" : "jev_compatible",
      base_url: baseUrl,
      model,
      keychain_item: existing?.keychain_item ?? null,
    };
    nextActive = targetId;
    fallback = offId !== nextActive ? [offId] : [];
  } else {
    nextActive = offId;
    fallback = [];
  }

  const compare = config.classifier.compare;
  return stripSecretsFromConfig({
    ...config,
    classifier: {
      ...config.classifier,
      active: nextActive,
      fallback,
      compare: compare ? { ...compare, enabled: false } : compare,
      profiles,
    },
    privacy: {
      ...config.privacy,
      local_only_mode: input.localOnly,
    },
  });
}

/** 3-option General Intelligence (drafting) choice in Step 3. */
export type DraftingChoice = "local" | "cloud" | "off";

export const DEFAULT_LOCAL_DRAFT_URL = "http://127.0.0.1:11434/v1";
export const DEFAULT_LOCAL_DRAFT_MODEL = "qwen2.5:7b";
export const DEFAULT_CLOUD_DRAFT_URL = "https://api.openai.com/v1";
export const DEFAULT_CLOUD_DRAFT_MODEL = "gpt-4o-mini";

export function defaultDraftingChoice(config: AppConfig): DraftingChoice {
  const active = config.drafting.profiles[config.drafting.active];
  if (!active || active.kind === "off") return "off";
  const badge = getDraftProfilePrivacyBadge(active);
  if (badge?.is_cloud) {
    return config.privacy.local_only_mode ? "off" : "cloud";
  }
  return "local";
}

export function initialDraftingInputs(config: AppConfig): {
  localProfileId: string;
  localBaseUrl: string;
  localModel: string;
  cloudProfileId: string;
  cloudBaseUrl: string;
  cloudModel: string;
  cloudKeychainItem: string;
} {
  const profiles = config.drafting.profiles;
  const activeId = config.drafting.active;
  const active = profiles[activeId];

  const isLocal = (p: DraftProfile | undefined): boolean => {
    if (!p || p.kind === "off") return false;
    const badge = getDraftProfilePrivacyBadge(p);
    return badge ? !badge.is_cloud : false;
  };
  const isCloud = (p: DraftProfile | undefined): boolean => {
    if (!p || p.kind === "off") return false;
    const badge = getDraftProfilePrivacyBadge(p);
    return Boolean(badge?.is_cloud);
  };

  const localProfileId = isLocal(active)
    ? activeId
    : isLocal(profiles.local)
      ? "local"
      : Object.keys(profiles)
          .sort()
          .find((id) => isLocal(profiles[id])) ?? "local";
  const localProf = profiles[localProfileId];

  const cloudProfileId = isCloud(active)
    ? activeId
    : isCloud(profiles.cloud)
      ? "cloud"
      : Object.keys(profiles)
          .sort()
          .find((id) => isCloud(profiles[id])) ?? "cloud";
  const cloudProf = profiles[cloudProfileId];

  return {
    localProfileId,
    localBaseUrl: localProf?.base_url?.trim() || DEFAULT_LOCAL_DRAFT_URL,
    localModel: localProf?.model?.trim() || DEFAULT_LOCAL_DRAFT_MODEL,
    cloudProfileId,
    cloudBaseUrl: cloudProf?.base_url?.trim() || DEFAULT_CLOUD_DRAFT_URL,
    cloudModel: cloudProf?.model?.trim() || DEFAULT_CLOUD_DRAFT_MODEL,
    cloudKeychainItem:
      cloudProf?.keychain_item?.trim() ||
      defaultKeychainItemForProfile("drafting", cloudProfileId),
  };
}

export interface DraftingChoiceInput {
  choice: DraftingChoice;
  localProfileId?: string;
  localBaseUrl?: string;
  localModel?: string;
  cloudProfileId?: string;
  cloudBaseUrl?: string;
  cloudModel?: string;
  cloudKeychainItem?: string;
}

/**
 * Applies Step 3 General Intelligence (`[drafting]`) settings cleanly without ever writing
 * secrets into `AppConfig`.
 */
export function applyDraftingChoice(
  config: AppConfig,
  input: DraftingChoiceInput,
): AppConfig {
  const profiles = { ...config.drafting.profiles };
  const existingOffId = Object.keys(profiles).find((id) => profiles[id].kind === "off");
  const offId = existingOffId ?? "off";
  if (!existingOffId) {
    profiles.off = { kind: "off", base_url: null, model: null, keychain_item: null };
  }

  let nextActive = offId;
  let fallback: string[] = [];
  const defaults = initialDraftingInputs(config);

  if (input.choice === "local") {
    const targetId = input.localProfileId?.trim() || defaults.localProfileId || "local";
    const baseUrl = (input.localBaseUrl ?? defaults.localBaseUrl).trim();
    const badge = safeClassifyEndpointPrivacy(baseUrl);
    if (!badge) {
      throw new Error(
        "Enter a valid local or LAN OpenAI-compatible URL (for example, http://127.0.0.1:11434/v1).",
      );
    }
    if (config.privacy.local_only_mode && badge.is_cloud) {
      throw new Error(
        `Local-only mode blocks cloud endpoints. Use a ${deviceNoun()} or LAN address, or select Off.`,
      );
    }
    const model = (input.localModel ?? defaults.localModel).trim();
    if (!model) {
      throw new Error("Enter a model name for your local or LAN drafting server.");
    }
    profiles[targetId] = {
      kind: "openai_compatible",
      base_url: baseUrl,
      model,
      keychain_item: profiles[targetId]?.keychain_item ?? null,
    };
    nextActive = targetId;
    fallback = offId !== nextActive ? [offId] : [];
  } else if (input.choice === "cloud") {
    if (config.privacy.local_only_mode) {
      throw new Error(
        "Local-only mode blocks cloud APIs. Turn off local-only mode in AI Sorter to use a cloud endpoint.",
      );
    }
    const targetId = input.cloudProfileId?.trim() || defaults.cloudProfileId || "cloud";
    const baseUrl = (input.cloudBaseUrl ?? defaults.cloudBaseUrl).trim();
    const badge = safeClassifyEndpointPrivacy(baseUrl);
    if (!badge) {
      throw new Error(
        "Enter a valid OpenAI-compatible endpoint URL (for example, https://api.openai.com/v1).",
      );
    }
    const model = (input.cloudModel ?? defaults.cloudModel).trim();
    if (!model) {
      throw new Error("Enter a model name for your cloud drafting endpoint.");
    }
    const keychainItem =
      input.cloudKeychainItem?.trim() ||
      defaultKeychainItemForProfile("drafting", targetId);
    profiles[targetId] = {
      kind: "openai_compatible",
      base_url: baseUrl,
      model,
      keychain_item: keychainItem,
    };
    nextActive = targetId;
    fallback = offId !== nextActive ? [offId] : [];
  } else {
    nextActive = offId;
    fallback = [];
  }

  return stripSecretsFromConfig({
    ...config,
    drafting: {
      ...config.drafting,
      active: nextActive,
      fallback,
      profiles,
    },
  });
}

export function describeConfiguredClassifier(config: AppConfig): {
  title: string;
  detail: string;
  badge: PrivacyBadge;
} {
  const id = config.classifier.active;
  const profile = config.classifier.profiles[id];
  if (!profile || profile.kind === "off") {
    return {
      title: "Off (manual)",
      detail: "Split Inbox uses local rules only",
      badge: offlinePrivacyBadge(),
    };
  }
  const badge =
    getClassifierProfilePrivacyBadge(profile) ?? offlinePrivacyBadge();
  const title =
    profile.kind === "jev"
      ? "Jev Cloud"
      : badge.scope === "on_this_mac"
        ? `Local (${id})`
        : badge.scope === "on_your_network"
          ? `LAN (${id})`
          : `Cloud (${id})`;
  const detail = profile.model ? `${profile.model} · ${badge.host}` : badge.host;
  return { title, detail, badge };
}

export function describeConfiguredDrafting(config: AppConfig): {
  title: string;
  detail: string;
  badge: PrivacyBadge;
} {
  const id = config.drafting.active;
  const profile = config.drafting.profiles[id];
  if (!profile || profile.kind === "off") {
    return {
      title: "Off (manual)",
      detail: "Draft replies manually",
      badge: offlinePrivacyBadge(),
    };
  }
  const badge = getDraftProfilePrivacyBadge(profile) ?? offlinePrivacyBadge();
  const title = badge.is_cloud
    ? "Cloud OpenAI-compatible"
    : badge.scope === "on_your_network"
      ? `LAN (${id})`
      : `Local (${id})`;
  const detail = profile.model ? `${profile.model} · ${badge.host}` : badge.host;
  return { title, detail, badge };
}

export function markOnboardingCompleted(config: AppConfig): AppConfig {
  return { ...config, onboarding: { ...config.onboarding, completed: true } };
}

/**
 * The wizard opens on launch only for a fresh install: setup not finished and no mail account
 * yet. People who already have accounts never see it, even with an old config.toml.
 */
export function shouldShowFirstRun(
  config: AppConfig,
  accounts: readonly Account[],
): boolean {
  return !(config.onboarding?.completed ?? false) && accounts.length === 0;
}

export type PreflightStatus = "pending" | "ok" | "warn" | "fail";

export interface PreflightCheck {
  id: "account" | "sync" | "classifier" | "drafting";
  title: string;
  status: PreflightStatus;
  detail: string;
  errorKind?: SyncErrorKind | null;
  retryAfterSecs?: number | null;
}

/** Backend calls the pre-flight check makes; swappable for tests and the browser preview. */
export interface PreflightApi {
  listAccounts: () => Promise<Account[]>;
  /** Starts a full sync; the preflight never waits on it (it runs in the background). */
  triggerSync: (accountId: string) => Promise<{ threads_upserted: number }>;
  /** Lightweight reachability probe (one Gmail profile request) used instead of a full sync. */
  checkAccountConnection?: (
    accountId: string,
  ) => Promise<{
    email: string | null;
    latency_ms: number;
    error_kind?: SyncErrorKind | null;
    retry_after_secs?: number | null;
    reconnect_required?: boolean;
  }>;
  checkClassifierHealth: (
    profileId: string,
  ) => Promise<{ status: string; message?: string | null; latency_ms?: number | null }>;
  hasProviderSecret?: (itemKey: string) => Promise<boolean>;
}

export const tauriPreflightApi: PreflightApi = {
  listAccounts: () => hearthApi.listAccounts(),
  triggerSync: (id) => hearthApi.triggerSync(id),
  checkAccountConnection: (id) => hearthApi.checkAccountConnection(id),
  checkClassifierHealth: (id) => hearthApi.checkClassifierHealth(id),
  hasProviderSecret: (itemKey) => hearthApi.hasProviderSecret(itemKey),
};

export function initialPreflightChecks(): PreflightCheck[] {
  return [
    { id: "account", title: "Mail account", status: "pending", detail: "Checking…" },
    { id: "sync", title: "Mailbox access", status: "pending", detail: "Waiting…" },
    { id: "classifier", title: "AI Sorter", status: "pending", detail: "Waiting…" },
    { id: "drafting", title: "Drafting", status: "pending", detail: "Waiting…" },
  ];
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Runs the live checks and reports each result as it lands. Mail gets a lightweight probe (one
 * Gmail profile request per account) and the full sync is started in the background without
 * waiting on it; the AI checks run alongside. A missing or unreachable account is `fail`;
 * unreachable or unkeyed AI profiles are `warn`, because mail works without them.
 */
export async function runPreflight(
  api: PreflightApi,
  config: AppConfig,
  onUpdate: (checks: PreflightCheck[]) => void,
): Promise<PreflightCheck[]> {
  let checks = initialPreflightChecks();
  const set = (
    id: PreflightCheck["id"],
    status: PreflightStatus,
    detail: string,
    meta?: { errorKind?: SyncErrorKind | null; retryAfterSecs?: number | null },
  ) => {
    checks = checks.map((c) =>
      c.id === id
        ? {
            ...c,
            status,
            detail,
            errorKind: meta?.errorKind ?? null,
            retryAfterSecs: meta?.retryAfterSecs ?? null,
          }
        : c,
    );
    onUpdate(checks);
  };

  const checkMail = async () => {
    let accounts: Account[] = [];
    try {
      accounts = await api.listAccounts();
    } catch (err) {
      set("account", "fail", message(err));
      set("sync", "fail", "Connect an account first.");
      return;
    }
    const account = accounts[0];
    if (!account) {
      set("account", "fail", "No mail account connected yet.");
      set("sync", "fail", "Connect an account first.");
      return;
    }
    const others = accounts.length > 1 ? ` and ${accounts.length - 1} more` : "";
    set("account", "ok", `${account.email}${others}`);

    // Fire-and-forget: the backend serializes syncs per account, so this coalesces with any
    // sync already running from sign-in, and the inbox fills progressively as batches land.
    for (const a of accounts) void api.triggerSync(a.id).catch(() => {});

    const probe = api.checkAccountConnection;
    if (!probe) {
      set("sync", "ok", "Syncing in the background.");
      return;
    }
    const hasImap = accounts.some((a) => a.provider === "imap");
    set("sync", "pending", hasImap ? "Checking mail server…" : "Contacting Gmail…");
    try {
      const results = await Promise.all(accounts.map((a) => probe(a.id)));
      const deadTokenResult = results.find(
        (r) => r.reconnect_required || r.error_kind === "auth_dead_token",
      );
      if (deadTokenResult) {
        set("sync", "fail", "Sign-in expired. Reconnect your account to sync mail.", {
          errorKind: "auth_dead_token",
        });
        return;
      }
      const rateLimitedResult = results.find((r) => r.error_kind === "rate_limited");
      if (rateLimitedResult) {
        const secs = rateLimitedResult.retry_after_secs ?? null;
        set(
          "sync",
          "warn",
          secs && secs > 0
            ? `Rate limited, retrying in ${secs} s`
            : "Rate limited, retrying shortly",
          { errorKind: "rate_limited", retryAfterSecs: secs },
        );
        return;
      }
      const timeoutResult = results.find((r) => r.error_kind === "timeout");
      if (timeoutResult) {
        set("sync", "fail", "Mail server didn't answer.", { errorKind: "timeout" });
        return;
      }
      const otherErrResult = results.find((r) => Boolean(r.error_kind));
      if (otherErrResult) {
        set("sync", "fail", "Could not reach your mail server just now.", {
          errorKind: otherErrResult.error_kind ?? "other",
        });
        return;
      }
      const slowest = Math.max(...results.map((r) => r.latency_ms));
      const what = accounts.length === 1 ? "Mailbox" : `${accounts.length} mailboxes`;
      set("sync", "ok", `${what} reachable in ${slowest} ms · syncing in the background.`);
    } catch (err) {
      const classified = classifySyncError(err);
      const detailText =
        classified.kind === "rate_limited"
          ? classified.retryAfterSecs && classified.retryAfterSecs > 0
            ? `Rate limited, retrying in ${classified.retryAfterSecs} s`
            : "Rate limited, retrying shortly"
          : message(err);
      set(
        "sync",
        classified.kind === "rate_limited" ? "warn" : "fail",
        detailText,
        {
          errorKind: classified.kind,
          retryAfterSecs: classified.retryAfterSecs,
        },
      );
    }
  };

  const checkClassifier = async () => {
    const profileId = config.classifier.active;
    const profile = config.classifier.profiles[profileId];
    if (!profile || profile.kind === "off") {
      set("classifier", "ok", "AI sorting is off.");
      return;
    }
    set("classifier", "pending", `Contacting ${profileId}…`);
    try {
      const health = await api.checkClassifierHealth(profileId);
      if (health.status === "healthy") {
        const ms = health.latency_ms != null ? ` in ${health.latency_ms} ms` : "";
        set("classifier", "ok", `${profileId} answered${ms}.`);
      } else {
        set(
          "classifier",
          "warn",
          health.message || `${profileId} is not reachable. Mail still works; sorting waits.`,
        );
      }
    } catch (err) {
      set("classifier", "warn", message(err));
    }
  };

  const checkDrafting = async () => {
    const draftId = config.drafting.active;
    const draftProfile = config.drafting.profiles[draftId];
    if (!draftProfile || draftProfile.kind === "off") {
      set("drafting", "ok", "Drafting manually (AI off).");
      return;
    }
    const badge = getDraftProfilePrivacyBadge(draftProfile);
    if (config.privacy.local_only_mode && badge?.is_cloud) {
      set("drafting", "warn", `${draftId} is blocked by local-only mode.`);
    } else if (draftProfile.keychain_item && api.hasProviderSecret) {
      try {
        const hasKey = await api.hasProviderSecret(draftProfile.keychain_item);
        if (hasKey) {
          set(
            "drafting",
            "ok",
            `${draftProfile.model ?? draftId} · ${secretStoreShortName()} ready (${badge?.label ?? draftId}).`,
          );
        } else {
          set(
            "drafting",
            "warn",
            `${draftId} needs an API key saved in ${secretStoreShortName()} before drafting.`,
          );
        }
      } catch (err) {
        set("drafting", "warn", message(err));
      }
    } else {
      set(
        "drafting",
        "ok",
        `${draftProfile.model ?? draftId} · ${badge?.label ?? draftProfile.base_url ?? draftId}.`,
      );
    }
  };

  await Promise.all([checkMail(), checkClassifier(), checkDrafting()]);
  return checks;
}

export interface LayoutChoiceInput {
  paneLayout: PaneLayoutMode;
  twoPaneEmailZoom: number;
  twoPaneAfterTriage?: TwoPaneAfterTriage;
}

/**
 * Applies the Step 4 Layout choice cleanly to `[layout]` while preserving all other config.
 */
export function applyLayoutChoice(
  config: AppConfig,
  input: LayoutChoiceInput,
): AppConfig {
  return stripSecretsFromConfig({
    ...config,
    layout: {
      ...config.layout,
      pane_layout: input.paneLayout,
      two_pane_email_zoom: clampTwoPaneEmailZoom(input.twoPaneEmailZoom),
      two_pane_after_triage:
        input.twoPaneAfterTriage ?? resolveTwoPaneAfterTriage(config),
    },
  });
}

export function describeConfiguredLayout(config: AppConfig): {
  title: string;
  detail: string;
} {
  const mode = resolvePaneLayout(config);
  const zoom = resolveTwoPaneEmailZoom(config);
  if (mode === "two_pane") {
    return {
      title: "2-Panel Focus",
      detail: `Full-width inbox & reader · ${zoom}% email zoom`,
    };
  }
  return {
    title: "3-Panel Split",
    detail: "Sidebar, thread list & condensed reader side by side",
  };
}

/** Ready to open the inbox once the account is connected and Gmail answered the probe. */
export function preflightPassed(checks: readonly PreflightCheck[]): boolean {
  return checks
    .filter((c) => c.id !== "classifier" && c.id !== "drafting")
    .every((c) => c.status === "ok");
}
