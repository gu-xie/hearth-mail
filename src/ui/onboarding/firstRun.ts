import {
  hearthApi,
  type Account,
  type AppConfig,
  type ClassifierProfile,
  type PrivacyBadge,
} from "../../contracts";
import { getClassifierProfilePrivacyBadge } from "../privacy/privacyBadge";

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

/** Profile ids tried first for each mode, so the stock `local` / `strix` / `jev` / `off` win. */
const PREFERRED_PROFILE: Record<AiMode, string> = {
  this_mac: "local",
  network: "strix",
  cloud: "jev",
  off: "off",
};

const MODE_COPY: Record<AiMode, { title: string; detail: string }> = {
  this_mac: {
    title: "On this Mac",
    detail: "Ollama, LM Studio or llama.cpp running locally. Nothing leaves your Mac.",
  },
  network: {
    title: "On my network",
    detail: "An AI server on your LAN. Mail text stays on your network.",
  },
  cloud: {
    title: "Jev cloud",
    detail: "Sends email text to Jev for sorting. Needs a Jev API key.",
  },
  off: {
    title: "No AI sorting",
    detail: "Keep the Split Inbox manual. You can turn AI on later in Settings.",
  },
};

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
  return AI_MODES.map((mode) => {
    const profileId = profileForMode(config, mode);
    const profile = profileId ? config.classifier.profiles[profileId] : undefined;
    return {
      mode,
      ...MODE_COPY[mode],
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
    throw new Error(`No AI profile is set up for “${MODE_COPY[mode].title}”.`);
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
  id: "account" | "sync" | "classifier";
  title: string;
  status: PreflightStatus;
  detail: string;
}

/** Backend calls the pre-flight check makes; swappable for tests and the browser preview. */
export interface PreflightApi {
  listAccounts: () => Promise<Account[]>;
  triggerSync: (accountId: string) => Promise<{ threads_upserted: number }>;
  checkClassifierHealth: (
    profileId: string,
  ) => Promise<{ status: string; message?: string | null; latency_ms?: number | null }>;
}

export const tauriPreflightApi: PreflightApi = {
  listAccounts: () => hearthApi.listAccounts(),
  triggerSync: (id) => hearthApi.triggerSync(id),
  checkClassifierHealth: (id) => hearthApi.checkClassifierHealth(id),
};

export function initialPreflightChecks(): PreflightCheck[] {
  return [
    { id: "account", title: "Mail account", status: "pending", detail: "Checking…" },
    { id: "sync", title: "First sync", status: "pending", detail: "Waiting…" },
    { id: "classifier", title: "AI sorting", status: "pending", detail: "Waiting…" },
  ];
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Runs the three live checks in order and reports each result as it lands. A missing account or
 * failed sync is `fail`; an unreachable AI server is only `warn`, because mail works without it.
 */
export async function runPreflight(
  api: PreflightApi,
  config: AppConfig,
  onUpdate: (checks: PreflightCheck[]) => void,
): Promise<PreflightCheck[]> {
  let checks = initialPreflightChecks();
  const set = (id: PreflightCheck["id"], status: PreflightStatus, detail: string) => {
    checks = checks.map((c) => (c.id === id ? { ...c, status, detail } : c));
    onUpdate(checks);
  };

  let accounts: Account[] = [];
  try {
    accounts = await api.listAccounts();
  } catch (err) {
    set("account", "fail", message(err));
  }
  const account = accounts[0];
  if (account) {
    const others = accounts.length > 1 ? ` and ${accounts.length - 1} more` : "";
    set("account", "ok", `${account.email}${others}`);
    set("sync", "pending", "Syncing…");
    try {
      const results = await Promise.all(accounts.map((a) => api.triggerSync(a.id)));
      const total = results.reduce((n, r) => n + (r.threads_upserted), 0);
      set("sync", "ok", `${total} ${total === 1 ? "thread" : "threads"} synced`);
    } catch (err) {
      set("sync", "fail", message(err));
    }
  } else if (checks[0].status === "pending") {
    set("account", "fail", "No mail account connected yet.");
    set("sync", "fail", "Connect an account first.");
  } else {
    set("sync", "fail", "Connect an account first.");
  }

  const profileId = config.classifier.active;
  const profile = config.classifier.profiles[profileId];
  if (!profile || profile.kind === "off") {
    set("classifier", "ok", "AI sorting is off.");
  } else {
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
  }
  return checks;
}

/** Ready to open the inbox once the account and first sync passed. */
export function preflightPassed(checks: readonly PreflightCheck[]): boolean {
  return checks
    .filter((c) => c.id !== "classifier")
    .every((c) => c.status === "ok");
}
