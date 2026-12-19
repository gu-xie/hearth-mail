import { hearthApi, type AppConfig, type UpdateCheckResult } from "../../contracts";

/** The single manifest endpoint update checks contact (mirrors `UPDATE_ENDPOINT` in `src-tauri/src/updater.rs`). */
export const UPDATE_ENDPOINT =
  "https://github.com/gu-xie/hearth-mail/releases/latest/download/latest.json";

/** Unauthenticated GitHub Releases API endpoint used on demand to load release notes. */
export const RELEASES_API_ENDPOINT =
  "https://api.github.com/repos/gu-xie/hearth-mail/releases";

/** Canonical GitHub releases base URL for Hearth Mail. */
export const RELEASES_PAGE_BASE =
  "https://github.com/gu-xie/hearth-mail/releases";

/** Local storage key remembering which available version's floating alert the user clicked Ignore on. */
export const IGNORED_UPDATE_STORAGE_KEY = "hearth.updates.ignored_version";

export interface IgnoredUpdateStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

function defaultIgnoredUpdateStorage(): IgnoredUpdateStorage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Ignore storage access errors in restricted environments.
  }
  return null;
}

export function readIgnoredUpdateVersion(
  storage: IgnoredUpdateStorage | null = defaultIgnoredUpdateStorage(),
): string | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(IGNORED_UPDATE_STORAGE_KEY);
    const normalized = raw ? normalizeVersion(raw) : "";
    return normalized || null;
  } catch {
    return null;
  }
}

export function writeIgnoredUpdateVersion(
  version: string | null | undefined,
  storage: IgnoredUpdateStorage | null = defaultIgnoredUpdateStorage(),
): void {
  if (!storage) return;
  try {
    const normalized = version ? normalizeVersion(version) : "";
    if (normalized) {
      storage.setItem(IGNORED_UPDATE_STORAGE_KEY, normalized);
    } else {
      storage.removeItem(IGNORED_UPDATE_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota / privacy errors.
  }
}

export function isUpdateAlertIgnored(
  result: UpdateCheckResult | null,
  ignoredVersion: string | null | undefined,
): boolean {
  if (result?.status !== "available" || !result.available_version || !ignoredVersion) {
    return false;
  }
  return normalizeVersion(result.available_version) === normalizeVersion(ignoredVersion);
}

/**
 * Controls whether the floating update alert is visible.
 * Clicking Ignore dismisses the floating alert for that specific version while keeping the
 * bottom-left reminder button visible; a newer version or an install error surfaces the alert again.
 */
export function shouldShowUpdateAlert(
  result: UpdateCheckResult | null,
  config: AppConfig,
  ignoredVersion: string | null | undefined,
  installError?: string | null,
): boolean {
  if (!shouldShowUpdatePill(result, config)) return false;
  if (installError) return true;
  return !isUpdateAlertIgnored(result, ignoredVersion);
}

export function updateChecksAllowed(config: AppConfig): boolean {
  return !config.privacy.local_only_mode;
}

export function autoCheckEnabled(config: AppConfig): boolean {
  return updateChecksAllowed(config) && (config.updates?.auto_check ?? true);
}

export function normalizeVersion(version: string): string {
  return version.trim().replace(/^[vV]/, "");
}

export function formatVersion(version: string): string {
  const clean = normalizeVersion(version);
  return clean ? `v${clean}` : "";
}

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: Array<number | string>;
}

/** Parses SemVer 2.0.0 with an optional leading `v`/`V`. */
export function parseSemver(raw: string): ParsedSemver | null {
  const trimmed = raw.trim().replace(/^[vV]/, "");
  const withoutBuild = trimmed.split("+")[0] ?? "";
  const dashIdx = withoutBuild.indexOf("-");
  const core = dashIdx === -1 ? withoutBuild : withoutBuild.slice(0, dashIdx);
  const preStr = dashIdx === -1 ? null : withoutBuild.slice(dashIdx + 1);
  if (preStr !== null && preStr.length === 0) return null;

  const parts = core.split(".");
  if (parts.length !== 3) return null;
  if (!parts.every((p) => /^\d+$/.test(p))) return null;
  const [major, minor, patch] = parts.map((p) => Number(p));
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }

  const prerelease: Array<number | string> = [];
  if (preStr !== null) {
    for (const ident of preStr.split(".")) {
      if (!ident) return null;
      if (/^\d+$/.test(ident)) {
        const num = Number(ident);
        if (!Number.isSafeInteger(num)) return null;
        prerelease.push(num);
      } else {
        prerelease.push(ident);
      }
    }
  }
  return { major, minor, patch, prerelease };
}

/** Returns -1 if a < b, 0 if a === b, 1 if a > b, or null if either version is invalid. */
export function compareSemver(aRaw: string, bRaw: string): -1 | 0 | 1 | null {
  const a = parseSemver(aRaw);
  const b = parseSemver(bRaw);
  if (!a || !b) return null;

  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;

  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;

  const len = Math.min(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const ai = a.prerelease[i];
    const bi = b.prerelease[i];
    if (ai === bi) continue;
    if (typeof ai === "number" && typeof bi === "number") {
      return ai < bi ? -1 : 1;
    }
    if (typeof ai === "number") return -1;
    if (typeof bi === "number") return 1;
    return ai < bi ? -1 : 1;
  }
  if (a.prerelease.length === b.prerelease.length) return 0;
  return a.prerelease.length < b.prerelease.length ? -1 : 1;
}

/** True when `from < to` and there may be intermediate versions between them. */
export function mightHaveSkippedVersions(
  fromVersion: string | null | undefined,
  toVersion: string | null | undefined,
): boolean {
  if (!fromVersion || !toVersion) return false;
  const from = parseSemver(fromVersion);
  const to = parseSemver(toVersion);
  if (!from || !to) return false;
  const cmp = compareSemver(fromVersion, toVersion);
  if (cmp === null || cmp >= 0) return false;
  if (from.major === to.major && from.minor === to.minor) {
    return to.patch > from.patch + 1;
  }
  if (from.major === to.major) {
    return to.minor > from.minor + 1 || to.patch > 0;
  }
  return to.major > from.major + 1 || to.minor > 0 || to.patch > 0;
}

/** Canonical GitHub release page URL for a version. */
export function releaseTagUrl(version: string | null | undefined): string {
  const clean = version ? normalizeVersion(version) : "";
  if (clean && parseSemver(clean)) {
    return `${RELEASES_PAGE_BASE}/tag/v${clean}`;
  }
  return RELEASES_PAGE_BASE;
}

/** Returns normalized URL string if `raw` is a safe `http:` or `https:` URL with no credentials. */
export function isSafeHttpUrl(raw: string): string | null {
  // Reject ASCII control characters that some parsers strip.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password || !parsed.hostname) return null;
  return parsed.toString();
}

/**
 * Matches only Hearth Mail's own GitHub Releases URLs (`https://github.com/gu-xie/hearth-mail/releases*`),
 * mirroring the narrow `open_external_url` allowlist in `src-tauri/src/onboarding.rs`.
 */
export function isHearthReleasesUrl(raw: string): boolean {
  const safe = isSafeHttpUrl(raw);
  if (!safe) return false;
  const parsed = new URL(safe);
  if (parsed.protocol !== "https:") return false;
  if (parsed.hostname !== "github.com" || parsed.port !== "") return false;
  const path = parsed.pathname;
  if (
    path !== "/gu-xie/hearth-mail/releases" &&
    !path.startsWith("/gu-xie/hearth-mail/releases/")
  ) {
    return false;
  }
  const lower = path.toLowerCase();
  return (
    !lower.includes("%2e") &&
    !lower.includes("%2f") &&
    !lower.includes("%5c") &&
    !path.includes("\\")
  );
}

export interface ReleaseNotesLinkHandlers {
  openExternalUrl?: (url: string) => Promise<void>;
  openEmailLink?: (url: string) => Promise<void>;
}

/**
 * Opens a safe `http(s)` link from release notes in the system browser:
 * - Hearth Mail release pages go through `open_external_url` (narrow allowlist).
 * - Other `http(s)` links inside notes go through `open_email_link`.
 * - Unsafe schemes (`javascript:`, `file:`, `data:`, `mailto:`, etc.) are ignored.
 */
export async function openReleaseNotesLink(
  rawUrl: string,
  handlers?: ReleaseNotesLinkHandlers,
): Promise<boolean> {
  const safe = isSafeHttpUrl(rawUrl);
  if (!safe) return false;
  if (isHearthReleasesUrl(safe)) {
    const fn = handlers?.openExternalUrl ?? hearthApi.openExternalUrl;
    await fn(safe);
    return true;
  }
  const fn = handlers?.openEmailLink ?? hearthApi.openEmailLink;
  await fn(safe);
  return true;
}

const FULL_CHANGELOG_LINE =
  /^(?:\*\*|__)?full\s+changelog(?::(?:\*\*|__)|(?:\*\*|__)?\s*:)/i;
const INSTALL_HEADING_LINE = /^##\s+install\b/i;

/**
 * Trims release-page install/update/changelog footers for in-app display:
 * - Drops everything from the first `---` line followed later by a `## Install` heading,
 *   or from `## Install` if there is no preceding `---`.
 * - Drops trailing `**Full changelog**: ...` lines (and any immediately preceding orphan `---`).
 * - Keeps `## Behind the scenes` and other release content intact.
 */
export function trimReleaseNotesFooter(markdown: string): string {
  const normalized = markdown.replace(/\r\n?/g, "\n");
  const rawLines = normalized.split("\n");

  let inFence = false;
  let fenceChar = "";
  let installIdx = -1;
  let firstRuleBeforeInstall = -1;

  for (let i = 0; i < rawLines.length; i += 1) {
    const trimmed = rawLines[i].trim();
    if (!inFence) {
      if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
        inFence = true;
        fenceChar = trimmed.slice(0, 3);
        continue;
      }
      if (INSTALL_HEADING_LINE.test(trimmed)) {
        installIdx = i;
        break;
      }
      if (trimmed === "---" && firstRuleBeforeInstall === -1) {
        firstRuleBeforeInstall = i;
      }
    } else if (trimmed.startsWith(fenceChar)) {
      inFence = false;
      fenceChar = "";
    }
  }

  let lines = rawLines;
  if (installIdx !== -1) {
    const cutAt = firstRuleBeforeInstall !== -1 ? firstRuleBeforeInstall : installIdx;
    lines = rawLines.slice(0, cutAt);
  }

  const trimTrailingBlankLines = () => {
    while (lines.length > 0 && lines[lines.length - 1].trim() === "") {
      lines.pop();
    }
  };

  trimTrailingBlankLines();
  let droppedChangelog = false;
  while (lines.length > 0 && FULL_CHANGELOG_LINE.test(lines[lines.length - 1].trim())) {
    lines.pop();
    droppedChangelog = true;
    trimTrailingBlankLines();
  }
  if (droppedChangelog && lines.length > 0 && lines[lines.length - 1].trim() === "---") {
    lines.pop();
    trimTrailingBlankLines();
  }

  return lines.join("\n").trim();
}

export function formatReleaseDate(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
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
      ? "No check yet this session. Hearth Mail checks shortly after launch and every hour."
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
