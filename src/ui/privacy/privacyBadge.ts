import {
  hearthApi,
  type ClassifierProfile,
  type DraftProfile,
  type NetworkLogEntry,
  type PrivacyBadge,
  type PrivacyScope,
} from "../../contracts";
import { onThisDeviceLabel, staysOnDeviceLabel } from "../shared/platform";

export const DEFAULT_JEV_BASE_URL = "https://api.typesafe.ai";
export const DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com";
export const DEFAULT_GEMINI_OPENAI_BASE_URL =
  "https://generativelanguage.googleapis.com/v1beta/openai";
export const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com";
export const DEFAULT_OPENAI_API_V1_BASE_URL = "https://api.openai.com/v1";
export const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com";
export const PRIVACY_POLICY_URL = "https://hearthmail.app/privacy.html";
export const GOOGLE_LIMITED_USE_POLICY_URL =
  "https://developers.google.com/terms/api-services-user-data-policy";

/**
 * Opens an allow-listed external policy URL in the user's default browser.
 */
export async function openExternalPolicyUrl(
  url: string,
  openExternalUrl?: (url: string) => Promise<void>,
): Promise<void> {
  if (openExternalUrl) {
    await openExternalUrl(url);
    return;
  }
  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    await hearthApi.openExternalUrl(url);
    return;
  }
  if (typeof window !== "undefined") {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

/**
 * Opens the Hearth Mail privacy policy in the user's default browser.
 */
export async function openPrivacyPolicy(
  openExternalUrl?: (url: string) => Promise<void>,
): Promise<void> {
  await openExternalPolicyUrl(PRIVACY_POLICY_URL, openExternalUrl);
}

/**
 * Opens the Google API Services User Data Policy (Limited Use) in the user's default browser.
 */
export async function openGoogleLimitedUsePolicy(
  openExternalUrl?: (url: string) => Promise<void>,
): Promise<void> {
  await openExternalPolicyUrl(GOOGLE_LIMITED_USE_POLICY_URL, openExternalUrl);
}
const LEGACY_JEV_HOSTS = new Set(["api.jev.ai"]);
const JEV_CLOUD_HOSTS = new Set(["api.typesafe.ai", "api.jev.ai"]);

function isJevCloudHost(host?: string | null): boolean {
  if (!host) return false;
  const trimmed = host.trim().replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
  return JEV_CLOUD_HOSTS.has(trimmed);
}

/**
 * Human-readable cloud provider name derived from the profile kind and endpoint host.
 */
export function cloudProviderDisplayName(
  host?: string | null,
  kind?: string | null,
): string {
  const normalizedHost = host?.trim().replace(/^\[/, "").replace(/\]$/, "").toLowerCase() ?? "";
  if (kind === "jev" || isJevCloudHost(normalizedHost)) {
    return "TypeSafe Jev Cloud";
  }
  if (
    kind === "openai" ||
    kind === "openai_decision" ||
    normalizedHost === "api.openai.com" ||
    normalizedHost.endsWith(".openai.com")
  ) {
    return "OpenAI";
  }
  if (
    kind === "anthropic" ||
    normalizedHost === "api.anthropic.com" ||
    normalizedHost.endsWith(".anthropic.com")
  ) {
    return "Anthropic";
  }
  if (
    kind === "gemini" ||
    kind === "gemini_decision" ||
    normalizedHost === "generativelanguage.googleapis.com"
  ) {
    return "Google Gemini";
  }
  if (normalizedHost === "openrouter.ai" || normalizedHost.endsWith(".openrouter.ai")) {
    return "OpenRouter";
  }
  return normalizedHost || "your chosen cloud provider";
}

/**
 * Resolves the effective URL for a `kind = "jev"` profile, upgrading unset or legacy
 * placeholder `api.jev.ai` URLs to TypeSafe's live `https://api.typesafe.ai` endpoint.
 */
export function resolveJevBaseUrl(baseUrl?: string | null): string {
  const trimmed = baseUrl?.trim();
  if (!trimmed) return DEFAULT_JEV_BASE_URL;
  try {
    const parsed = new URL(trimmed);
    if (LEGACY_JEV_HOSTS.has(parsed.hostname.toLowerCase())) {
      return DEFAULT_JEV_BASE_URL;
    }
  } catch {
    // Let downstream validation handle malformed URLs.
  }
  return trimmed;
}

/**
 * Privacy badge for the rule-only `off` provider that makes zero network requests.
 * Mirrors `offline_privacy_badge()` in `crates/core/src/privacy.rs`.
 */
export function offlinePrivacyBadge(): PrivacyBadge {
  return {
    scope: "on_this_mac",
    host: "local-rules",
    label: staysOnDeviceLabel(),
    leaves_device: false,
    is_cloud: false,
  };
}

function parseIpv4(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) {
    return null;
  }
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const n = Number(part);
    if (n < 0 || n > 255) {
      return null;
    }
    octets.push(n);
  }
  return [octets[0], octets[1], octets[2], octets[3]];
}

function parseIpv6(host: string): number[] | null {
  // Strip optional zone id (e.g., fe80::1%en0)
  const zoneIdx = host.indexOf("%");
  const clean = zoneIdx >= 0 ? host.slice(0, zoneIdx) : host;
  if (!clean.includes(":")) {
    return null;
  }

  const doubleColonParts = clean.split("::");
  if (doubleColonParts.length > 2) {
    return null;
  }

  const parseGroups = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (!token) return null;
      // Handle trailing IPv4-embedded suffix (e.g. ::ffff:127.0.0.1)
      if (token.includes(".") && i === tokens.length - 1) {
        const v4 = parseIpv4(token);
        if (!v4) return null;
        groups.push((v4[0] << 8) | v4[1]);
        groups.push((v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(token)) {
          return null;
        }
        groups.push(parseInt(token, 16));
      }
    }
    return groups;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseGroups(doubleColonParts[0]);
    return groups && groups.length === 8 ? groups : null;
  }

  const head = parseGroups(doubleColonParts[0]);
  const tail = parseGroups(doubleColonParts[1]);
  if (!head || !tail) {
    return null;
  }
  const missing = 8 - (head.length + tail.length);
  if (missing < 1) {
    return null;
  }
  return [...head, ...Array<number>(missing).fill(0), ...tail];
}

function isLoopbackV4(octets: [number, number, number, number]): boolean {
  return octets[0] === 127;
}

function isPrivateOrLinkLocalV4(
  octets: [number, number, number, number],
): boolean {
  const [a, b] = octets;
  // 10.0.0.0/8
  if (a === 10) return true;
  // 172.16.0.0/12
  if (a === 172 && b >= 16 && b <= 31) return true;
  // 192.168.0.0/16
  if (a === 192 && b === 168) return true;
  // 169.254.0.0/16 (link-local)
  if (a === 169 && b === 254) return true;
  return false;
}

function isLoopbackV6(segments: number[]): boolean {
  for (let i = 0; i < 7; i++) {
    if (segments[i] !== 0) return false;
  }
  if (segments[7] === 1) return true;
  // IPv4-mapped ::ffff:127.x.x.x
  const isV4Mapped =
    segments[0] === 0 &&
    segments[1] === 0 &&
    segments[2] === 0 &&
    segments[3] === 0 &&
    segments[4] === 0 &&
    segments[5] === 0xffff;
  if (isV4Mapped) {
    const firstOctet = (segments[6] >> 8) & 0xff;
    return firstOctet === 127;
  }
  return false;
}

function isPrivateOrLinkLocalV6(segments: number[]): boolean {
  const seg0 = segments[0];
  // Unique local addresses (fc00::/7) or link-local unicast (fe80::/10)
  return (seg0 & 0xfe00) === 0xfc00 || (seg0 & 0xffc0) === 0xfe80;
}

export function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost")) {
    return true;
  }
  const v4 = parseIpv4(h);
  if (v4) {
    return isLoopbackV4(v4);
  }
  const v6 = parseIpv6(h);
  if (v6) {
    return isLoopbackV6(v6);
  }
  return false;
}

export function isLanHost(host: string): boolean {
  const h = host.toLowerCase();
  if (h.endsWith(".local")) {
    return true;
  }
  const v4 = parseIpv4(h);
  if (v4) {
    return isPrivateOrLinkLocalV4(v4);
  }
  const v6 = parseIpv6(h);
  if (v6) {
    return isPrivateOrLinkLocalV6(v6);
  }
  return false;
}

/**
 * Classifies a bare normalized host string into a `PrivacyBadge`.
 */
export function classifyHostPrivacy(hostRaw: string): PrivacyBadge {
  const trimmed = hostRaw.trim().replace(/^\[/, "").replace(/\]$/, "");
  const hostLower = trimmed.toLowerCase();

  if (!hostLower || hostLower === "local-rules") {
    return offlinePrivacyBadge();
  }

  if (isLoopbackHost(hostLower)) {
    return {
      scope: "on_this_mac",
      host: hostLower,
      label: staysOnDeviceLabel(),
      leaves_device: false,
      is_cloud: false,
    };
  }

  if (isLanHost(hostLower)) {
    return {
      scope: "on_your_network",
      host: hostLower,
      label: "Stays on your network",
      leaves_device: true,
      is_cloud: false,
    };
  }

  return {
    scope: "external_host",
    host: hostLower,
    label: "Sends email text",
    leaves_device: true,
    is_cloud: true,
  };
}

/**
 * Computes the `PrivacyBadge` strictly from a provider URL.
 * Pure client-side mirror of `classify_endpoint_privacy` in `crates/core/src/privacy.rs`.
 *
 * The badge is NEVER user-selectable:
 * - Loopback (`127.0.0.1`, `::1`, `localhost`, `*.localhost`) -> "Stays on this Mac" ("Stays on this PC" on Windows)
 * - RFC1918 / link-local / ULA / `*.local` -> "Stays on your network"
 * - Any external host (including `api.typesafe.ai` / `api.jev.ai`) -> "Sends email text"
 */
export function classifyEndpointPrivacy(baseUrl: string): PrivacyBadge {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch (err) {
    throw new Error(`invalid endpoint URL '${baseUrl}': ${String(err)}`);
  }

  if (!parsed.hostname) {
    throw new Error(`missing host in URL '${baseUrl}'`);
  }

  return classifyHostPrivacy(parsed.hostname);
}

/**
 * Safely computes a privacy badge for an optional URL, returning null if invalid or empty.
 */
export function safeClassifyEndpointPrivacy(
  baseUrl?: string | null,
): PrivacyBadge | null {
  if (!baseUrl || !baseUrl.trim()) {
    return null;
  }
  try {
    return classifyEndpointPrivacy(baseUrl.trim());
  } catch {
    return null;
  }
}

/**
 * Computes the strict URL-derived `PrivacyBadge` for a `ClassifierProfile`.
 * Mirrors `classifier_profile_privacy_badge` in `crates/core/src/config.rs`.
 */
export function getClassifierProfilePrivacyBadge(
  profile: ClassifierProfile,
): PrivacyBadge | null {
  if (profile.kind === "off") {
    return offlinePrivacyBadge();
  }
  return safeClassifyEndpointPrivacy(getClassifierProfileEffectiveUrl(profile));
}

/**
 * Computes the strict URL-derived `PrivacyBadge` for a `DraftProfile`.
 * Mirrors `draft_profile_privacy_badge` in `crates/core/src/config.rs`.
 */
export function getDraftProfileEffectiveUrl(
  profile: DraftProfile,
): string | null {
  const trimmed = profile.base_url?.trim() || null;
  if (profile.kind === "off") return null;
  if (profile.kind === "openai") return trimmed || DEFAULT_OPENAI_API_V1_BASE_URL;
  if (profile.kind === "gemini") return trimmed || DEFAULT_GEMINI_OPENAI_BASE_URL;
  if (profile.kind === "anthropic") return trimmed || DEFAULT_ANTHROPIC_BASE_URL;
  return trimmed;
}

export function getDraftProfilePrivacyBadge(
  profile: DraftProfile,
): PrivacyBadge | null {
  if (profile.kind === "off") {
    return offlinePrivacyBadge();
  }
  return safeClassifyEndpointPrivacy(getDraftProfileEffectiveUrl(profile));
}

/**
 * Resolves the effective URL for a classifier profile (used when calling `hearthApi.getPrivacyBadge`).
 */
export function getClassifierProfileEffectiveUrl(
  profile: ClassifierProfile,
): string | null {
  if (profile.kind === "off") {
    return null;
  }
  if (profile.kind === "jev") {
    return resolveJevBaseUrl(profile.base_url);
  }
  const trimmed = profile.base_url?.trim() || null;
  if (profile.kind === "gemini_decision") {
    return trimmed || DEFAULT_GEMINI_BASE_URL;
  }
  if (profile.kind === "openai_decision") {
    return trimmed || DEFAULT_OPENAI_BASE_URL;
  }
  return trimmed;
}

const NON_EMAIL_TEXT_EXTERNAL_PROVIDERS = new Set([
  "hearth-updater",
  "updater",
  "google_people",
  "google-people",
  "oauth",
  "gmail",
  "imap",
  "outlook",
]);

/**
 * Normalizes a `NetworkLogEntry.host` value (with or without `:port` or IPv6 brackets)
 * to its bare lowercase host string.
 */
export function extractNetworkEntryHost(hostRaw: string): string {
  const raw = hostRaw.trim();
  if (!raw || raw === "local-rules") {
    return raw || "local-rules";
  }

  // Strip port if present while preserving bracketed IPv6 like `[fd00::1]:8081`
  const bracketedMatch = /^\[([^\]]+)\](?::\d+)?$/.exec(raw);
  if (bracketedMatch) {
    return bracketedMatch[1].toLowerCase();
  }

  // Bare IPv6 without brackets (more than one colon)
  const colonCount = (raw.match(/:/g) ?? []).length;
  if (colonCount > 1) {
    return raw.toLowerCase();
  }

  // host:port or plain hostname/IPv4
  return raw.split(":")[0].toLowerCase();
}

/**
 * Returns true when a `network_log` entry should carry a privacy badge
 * ("Stays on this Mac" / "Stays on this PC", "Stays on your network", or
 * amber "Sends email text").
 *
 * Derived strictly from the caller tag (`purpose` and `provider_id`), never
 * from the hostname:
 * - AI callers (`classify`, `draft`) always carry a badge.
 * - Mail provider traffic (`mail_sync`, `mail_mutation`, `mail_send`) and
 *   `oauth` carry no badge.
 * - `external_approved` suppresses the badge only for known non-email-text
 *   callers (`hearth-updater`, `google_people`, `oauth`, mail providers);
 *   unidentified callers keep the safe default badge ("Sends email text" on
 *   external hosts).
 */
export function networkEntryUsesPrivacyBadge(
  entry: Pick<NetworkLogEntry, "purpose" | "provider_id">,
): boolean {
  if (entry.purpose === "classify" || entry.purpose === "draft") {
    return true;
  }
  if (
    entry.purpose === "oauth" ||
    entry.purpose === "mail_sync" ||
    entry.purpose === "mail_mutation" ||
    entry.purpose === "mail_send" ||
    entry.purpose === "calendar_sync" ||
    entry.purpose === "calendar_mutation"
  ) {
    return false;
  }
  if (entry.purpose === "external_approved") {
    const provider = (entry.provider_id ?? "").trim().toLowerCase();
    return !NON_EMAIL_TEXT_EXTERNAL_PROVIDERS.has(provider);
  }
  return true;
}

/**
 * Computes the `PrivacyBadge` for a `NetworkLogEntry` from its caller tag
 * (`purpose` + `provider_id`) and `host`, returning `null` for non-AI traffic
 * that does not send email text to an AI provider (mail providers, OAuth,
 * app updater, Google Contacts).
 */
export function classifyNetworkEntryPrivacy(
  entry: Pick<NetworkLogEntry, "host" | "purpose" | "provider_id">,
): PrivacyBadge | null {
  if (!networkEntryUsesPrivacyBadge(entry)) {
    return null;
  }

  const host = extractNetworkEntryHost(entry.host);
  if (!host || host === "local-rules") {
    return offlinePrivacyBadge();
  }

  return classifyHostPrivacy(host);
}

export function privacyScopeShortLabel(scope: PrivacyScope): string {
  switch (scope) {
    case "on_this_mac":
      return onThisDeviceLabel();
    case "on_your_network":
      return "LAN";
    case "external_host":
      return "Sends email text";
  }
}
