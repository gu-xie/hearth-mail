import type { AppConfig, UpdateCheckResult } from "../../contracts";

/** The only destination update checks contact (mirrors `UPDATE_ENDPOINT` in `src-tauri/src/updater.rs`). */
export const UPDATE_ENDPOINT =
  "https://github.com/gu-xie/hearth-mail/releases/latest/download/latest.json";

export function updateChecksAllowed(config: AppConfig): boolean {
  return !config.privacy.local_only_mode;
}

export function autoCheckEnabled(config: AppConfig): boolean {
  return updateChecksAllowed(config) && (config.updates?.auto_check ?? true);
}

export function formatVersion(version: string): string {
  return version.startsWith("v") ? version : `v${version}`;
}

/** Shows the pill only for an available update that the user is still allowed to fetch. */
export function shouldShowUpdatePill(
  result: UpdateCheckResult | null,
  config: AppConfig,
): boolean {
  return (
    result?.status === "available" &&
    Boolean(result.available_version) &&
    updateChecksAllowed(config)
  );
}

export function updatePillLabel(result: UpdateCheckResult): string {
  return `Update available: ${formatVersion(result.available_version ?? "")}`;
}

function formatCheckedAt(checkedAt: string | null | undefined): string {
  if (!checkedAt) return "";
  const date = new Date(checkedAt);
  if (Number.isNaN(date.getTime())) return "";
  return ` Last checked ${date.toLocaleString()}.`;
}

/** Status line for Settings → Updates. */
export function describeUpdateStatus(
  result: UpdateCheckResult | null,
  config: AppConfig,
  opts: { checking?: boolean; installing?: boolean } = {},
): string {
  if (!updateChecksAllowed(config)) {
    return "Update checks are off while local-only mode is on.";
  }
  if (opts.installing) return "Downloading and installing the update…";
  if (opts.checking) return "Checking for updates…";
  if (!result || result.status === "idle") {
    return autoCheckEnabled(config)
      ? "No check yet this session. Hearth Mail checks shortly after launch and once a day."
      : "Automatic checks are off. Use “Check for updates now”.";
  }
  const checked = formatCheckedAt(result.checked_at);
  switch (result.status) {
    case "up_to_date":
      return `Hearth Mail ${formatVersion(result.current_version)} is up to date.${checked}`;
    case "available":
      return `Version ${formatVersion(result.available_version ?? "")} is available (you have ${formatVersion(result.current_version)}).${checked}`;
    case "disabled":
      return "Update checks are off while local-only mode is on.";
    case "error":
      return `Could not check for updates: ${result.error ?? "unknown error"}.${checked}`;
    default:
      return "";
  }
}
