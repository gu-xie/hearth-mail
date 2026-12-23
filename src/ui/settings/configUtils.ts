import type {
  AccentHarmony,
  AppConfig,
  AppearanceConfig,
  ClassifierProfile,
  DarkEmailMode,
  DarkEmailSenderPref,
  DraftProfile,
  EmailPaper,
  GlassFrost,
  LayoutDensity,
  PaneLayoutMode,
  PaneStyle,
  ReadingFont,
  ReadingMeasure,
  ReadingSpacing,
  ThemeMode,
  TwoPaneAfterTriage,
} from "../../contracts";
import {
  getClassifierProfilePrivacyBadge,
  getDraftProfilePrivacyBadge,
} from "../privacy/privacyBadge";

export const DEFAULT_APP_CONFIG: AppConfig = {
  classifier: {
    active: "off",
    fallback: [],
    timeout_ms: 1500,
    min_confidence: 0.6,
    ask_before_cloud_fallback: true,
    compare: {
      enabled: false,
      primary: "local",
      secondary: "off",
    },
    profiles: {
      jev: {
        kind: "jev",
        base_url: null,
        model: "jev-latest",
        keychain_item: "hearth.jev",
      },
      strix: {
        kind: "jev_compatible",
        base_url: "http://10.110.30.99:8081",
        model: "clef-flash",
        keychain_item: null,
      },
      local: {
        kind: "jev_compatible",
        base_url: "http://127.0.0.1:11434",
        model: "clef-flash",
        keychain_item: null,
      },
      off: {
        kind: "off",
        base_url: null,
        model: null,
        keychain_item: null,
      },
    },
  },
  drafting: {
    active: "off",
    fallback: [],
    timeout_ms: 8000,
    ask_before_cloud_fallback: true,
    auto_draft_on_reply: false,
    profiles: {
      local: {
        kind: "openai_compatible",
        base_url: "http://127.0.0.1:11434/v1",
        model: "qwen2.5:7b",
        keychain_item: null,
      },
      off: {
        kind: "off",
        base_url: null,
        model: null,
        keychain_item: null,
      },
    },
  },
  notifications: {
    enabled: true,
    accounts: [],
    categories: ["primary", "needs-reply"],
    verification_codes: true,
    quiet_hours: {
      enabled: false,
      start: "22:00",
      end: "08:00",
    },
  },
  layout: {
    split_inbox: true,
    shortcut_map: "hearth",
    density: "comfortable",
    theme: "system",
    palette: "indigo",
    dark_email_mode: "needed",
    dark_email_dim_images: false,
    dark_email_sender_prefs: {},
    pane_layout: "three_pane",
    two_pane_email_zoom: 115,
    two_pane_after_triage: "next_thread",
    appearance: {
      preset: "default",
      frost: "frosted",
      blur: 50,
      scrim: 45,
      accent: "auto",
      pane_style: "seamless",
      solar_drift: false,
      daily_rotation: false,
      ambient_motion: true,
      inbox_zero_reveal: true,
      email_paper: "auto",
      reading_font: "sans",
      reading_spacing: "cozy",
      reading_measure: "comfortable",
      paper_grain: false,
      focus_desk: false,
      custom_accent_hue: null,
    },
  },
  privacy: {
    local_only_mode: false,
    ask_before_cloud_fallback: true,
    load_remote_images_by_default: true,
  },
  updates: {
    auto_check: true,
    dismiss_move_to_applications: false,
  },
  onboarding: {
    completed: false,
  },
  sending: {
    delay_seconds: 10,
    background_send_helper_enabled: true,
    scheduled_send_notice_seen: false,
  },
  window: {
    keep_running_in_tray: true,
  },
  calendar: {
    default_view: "week",
    week_starts_on: "sunday",
    work_day_start_hour: 9,
    work_day_end_hour: 18,
    secondary_timezones: ["pt"],
    default_calendar_id: null,
    caldav_accounts: [],
  },
};

export const DEFAULT_SEND_DELAY_SECONDS = 10;

export const SEND_DELAY_OPTIONS = [
  { value: 0, label: "Off" },
  { value: 5, label: "5 s" },
  { value: 10, label: "10 s" },
  { value: 30, label: "30 s" },
  { value: 60, label: "1 min" },
  { value: 300, label: "5 min" },
] as const;

export function resolveSendingDelaySeconds(
  config: Pick<AppConfig, "sending"> | null | undefined,
): number {
  const raw = config?.sending?.delay_seconds;
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return Math.floor(raw);
  }
  return DEFAULT_SEND_DELAY_SECONDS;
}

export function resolveBackgroundSendHelperEnabled(
  config: Pick<AppConfig, "sending"> | null | undefined,
): boolean {
  return config?.sending?.background_send_helper_enabled ?? true;
}

export function resolveScheduledSendNoticeSeen(
  config: Pick<AppConfig, "sending"> | null | undefined,
): boolean {
  return config?.sending?.scheduled_send_notice_seen === true;
}

export function resolveKeepRunningInTray(
  config?: Pick<AppConfig, "window"> | null,
): boolean {
  return config?.window?.keep_running_in_tray ?? true;
}

export const DEFAULT_APPEARANCE_CONFIG: Required<AppearanceConfig> = {
  preset: "default",
  frost: "frosted",
  blur: 50,
  scrim: 45,
  accent: "auto",
  pane_style: "seamless",
  solar_drift: false,
  daily_rotation: false,
  ambient_motion: true,
  inbox_zero_reveal: true,
  email_paper: "auto",
  reading_font: "sans",
  reading_spacing: "cozy",
  reading_measure: "comfortable",
  paper_grain: false,
  focus_desk: false,
  custom_accent_hue: null,
};

const VALID_FROSTS: readonly GlassFrost[] = ["crystal", "frosted", "solid"];
const VALID_PANE_STYLES: readonly PaneStyle[] = ["seamless", "framed"];
const VALID_ACCENTS: readonly AccentHarmony[] = [
  "auto",
  "neutral",
  "pine",
  "terracotta",
  "slate",
  "amber",
  "lavender",
  "rose",
];
const VALID_EMAIL_PAPERS: readonly EmailPaper[] = [
  "auto",
  "white",
  "newsprint",
  "slate",
  "match",
  "frosted",
];
const VALID_READING_FONTS: readonly ReadingFont[] = ["sans", "serif", "mono"];
const VALID_READING_SPACINGS: readonly ReadingSpacing[] = ["compact", "cozy", "book"];
const VALID_READING_MEASURES: readonly ReadingMeasure[] = [
  "narrow",
  "comfortable",
  "wide",
];

function clampPercent(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function normalizeEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T,
): T {
  if (typeof value === "string") {
    const lowered = value.trim().toLowerCase() as T;
    if (allowed.includes(lowered)) return lowered;
  }
  return fallback;
}

export function resolveAppearanceConfig(
  config?: Pick<AppConfig, "layout"> | null,
): Required<AppearanceConfig> {
  const raw = config?.layout?.appearance;
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_APPEARANCE_CONFIG };
  }
  const presetRaw =
    typeof raw.preset === "string" && raw.preset.trim()
      ? raw.preset.trim().toLowerCase()
      : DEFAULT_APPEARANCE_CONFIG.preset;
  const hueRaw = raw.custom_accent_hue;
  const custom_accent_hue =
    typeof hueRaw === "number" && Number.isFinite(hueRaw)
      ? ((Math.round(hueRaw) % 360) + 360) % 360
      : null;
  return {
    preset: presetRaw,
    frost: normalizeEnum(raw.frost, VALID_FROSTS, DEFAULT_APPEARANCE_CONFIG.frost),
    blur: clampPercent(raw.blur, DEFAULT_APPEARANCE_CONFIG.blur),
    scrim: clampPercent(raw.scrim, DEFAULT_APPEARANCE_CONFIG.scrim),
    accent: normalizeEnum(raw.accent, VALID_ACCENTS, DEFAULT_APPEARANCE_CONFIG.accent),
    pane_style: normalizeEnum(
      raw.pane_style,
      VALID_PANE_STYLES,
      DEFAULT_APPEARANCE_CONFIG.pane_style,
    ),
    solar_drift: raw.solar_drift === true,
    daily_rotation: raw.daily_rotation === true,
    ambient_motion: raw.ambient_motion !== false,
    inbox_zero_reveal: raw.inbox_zero_reveal !== false,
    email_paper: normalizeEnum(
      raw.email_paper,
      VALID_EMAIL_PAPERS,
      DEFAULT_APPEARANCE_CONFIG.email_paper,
    ),
    reading_font: normalizeEnum(
      raw.reading_font,
      VALID_READING_FONTS,
      DEFAULT_APPEARANCE_CONFIG.reading_font,
    ),
    reading_spacing: normalizeEnum(
      raw.reading_spacing,
      VALID_READING_SPACINGS,
      DEFAULT_APPEARANCE_CONFIG.reading_spacing,
    ),
    reading_measure: normalizeEnum(
      raw.reading_measure,
      VALID_READING_MEASURES,
      DEFAULT_APPEARANCE_CONFIG.reading_measure,
    ),
    paper_grain: raw.paper_grain === true,
    focus_desk: raw.focus_desk === true,
    custom_accent_hue,
  };
}

export const DEFAULT_DARK_EMAIL_MODE: DarkEmailMode = "needed";

export const DEFAULT_PANE_LAYOUT: PaneLayoutMode = "three_pane";
export const PANE_LAYOUT_MODES: readonly PaneLayoutMode[] = [
  "three_pane",
  "two_pane",
];

export const DEFAULT_TWO_PANE_EMAIL_ZOOM = 115;
export const MIN_TWO_PANE_EMAIL_ZOOM = 100;
export const MAX_TWO_PANE_EMAIL_ZOOM = 150;
export const TWO_PANE_EMAIL_ZOOM_STEP = 5;
export const TWO_PANE_EMAIL_ZOOM_PRESETS = [100, 110, 115, 125, 140] as const;

/** A custom zoom between presets still needs one keyboard entry point. */
export function nearestEmailZoomPreset(zoom: number): number {
  return TWO_PANE_EMAIL_ZOOM_PRESETS.reduce((closest, preset) =>
    Math.abs(preset - zoom) < Math.abs(closest - zoom) ? preset : closest,
  );
}

export const DEFAULT_TWO_PANE_AFTER_TRIAGE: TwoPaneAfterTriage = "next_thread";

export function clampTwoPaneEmailZoom(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_TWO_PANE_EMAIL_ZOOM;
  }
  return Math.max(
    MIN_TWO_PANE_EMAIL_ZOOM,
    Math.min(MAX_TWO_PANE_EMAIL_ZOOM, Math.round(value)),
  );
}

export function resolvePaneLayout(
  config?: Pick<AppConfig, "layout"> | null,
): PaneLayoutMode {
  const raw = config?.layout?.pane_layout;
  return raw === "two_pane" ? "two_pane" : DEFAULT_PANE_LAYOUT;
}

export function resolveTwoPaneEmailZoom(
  config?: Pick<AppConfig, "layout"> | null,
): number {
  return clampTwoPaneEmailZoom(config?.layout?.two_pane_email_zoom);
}

export function resolveTwoPaneAfterTriage(
  config?: Pick<AppConfig, "layout"> | null,
): TwoPaneAfterTriage {
  const raw = config?.layout?.two_pane_after_triage;
  return raw === "return_to_list"
    ? "return_to_list"
    : DEFAULT_TWO_PANE_AFTER_TRIAGE;
}

export const DARK_EMAIL_MODES: readonly DarkEmailMode[] = [
  "always",
  "needed",
  "off",
];

export function normalizeDarkEmailSenderKey(email: string): string {
  return email.trim().toLowerCase();
}

export function resolveDarkEmailMode(
  config?: Pick<AppConfig, "layout"> | null,
): DarkEmailMode {
  const raw = config?.layout?.dark_email_mode;
  if (raw === "always" || raw === "needed" || raw === "off") {
    return raw;
  }
  return DEFAULT_DARK_EMAIL_MODE;
}

export function resolveDarkEmailDimImages(
  config?: Pick<AppConfig, "layout"> | null,
): boolean {
  return config?.layout?.dark_email_dim_images === true;
}

export function normalizeDarkEmailSenderPrefs(
  raw: Record<string, unknown> | null | undefined,
): Record<string, DarkEmailSenderPref> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const normalized: Record<string, DarkEmailSenderPref> = {};
  for (const [sender, pref] of Object.entries(raw)) {
    const key = normalizeDarkEmailSenderKey(sender);
    if (!key) continue;
    if (pref === "original" || pref === "dark") {
      normalized[key] = pref;
    }
  }
  return normalized;
}

export function resolveDarkEmailSenderPrefs(
  config?: Pick<AppConfig, "layout"> | null,
): Record<string, DarkEmailSenderPref> {
  return normalizeDarkEmailSenderPrefs(
    config?.layout?.dark_email_sender_prefs as
      | Record<string, unknown>
      | null
      | undefined,
  );
}

export function setDarkEmailSenderPref(
  config: AppConfig,
  senderEmail: string,
  pref: DarkEmailSenderPref | null,
): AppConfig {
  const key = normalizeDarkEmailSenderKey(senderEmail);
  if (!key) return config;
  const nextPrefs = resolveDarkEmailSenderPrefs(config);
  if (pref === null) {
    delete nextPrefs[key];
  } else {
    nextPrefs[key] = pref;
  }
  return {
    ...config,
    layout: {
      ...config.layout,
      dark_email_mode: resolveDarkEmailMode(config),
      dark_email_dim_images: resolveDarkEmailDimImages(config),
      dark_email_sender_prefs: nextPrefs,
    },
  };
}

export function clearDarkEmailSenderPrefs(config: AppConfig): AppConfig {
  return {
    ...config,
    layout: {
      ...config.layout,
      dark_email_mode: resolveDarkEmailMode(config),
      dark_email_dim_images: resolveDarkEmailDimImages(config),
      dark_email_sender_prefs: {},
    },
  };
}

export function formatSendDelayLabel(seconds: number): string {
  const preset = SEND_DELAY_OPTIONS.find((opt) => opt.value === seconds);
  if (preset) return preset.label;
  if (seconds <= 0) return "Off";
  if (seconds % 60 === 0) return `${seconds / 60} min`;
  return `${seconds} s`;
}

export const DEFAULT_CATEGORIES = [
  { slug: "primary", name: "Primary" },
  { slug: "social", name: "Social" },
  { slug: "promotions", name: "Promotions" },
  { slug: "updates", name: "Updates" },
  { slug: "needs-reply", name: "Needs Reply" },
  { slug: "forums", name: "Forums" },
  { slug: "receipts", name: "Updates › Receipts" },
  { slug: "shipping", name: "Updates › Shipping" },
  { slug: "security", name: "Updates › Security" },
  { slug: "notifications", name: "Updates › Notifications" },
] as const;

export const SHORTCUT_MAPS = ["hearth", "superhuman", "gmail"] as const;
export const LAYOUT_DENSITIES: readonly LayoutDensity[] = [
  "compact",
  "comfortable",
  "spacious",
];
export const THEME_MODES: readonly ThemeMode[] = ["system", "dark", "light"];

/**
 * HARD RULE #2: Strips any accidental secret properties (`api_key`, `secret`, `token`, etc.)
 * and keeps strictly the fields defined in `ClassifierProfile`.
 */
export function sanitizeClassifierProfile(
  profile: ClassifierProfile & Record<string, unknown>,
): ClassifierProfile {
  const baseUrl = profile.base_url?.trim() || null;
  const model = profile.model?.trim() || null;
  const keychainItem = profile.keychain_item?.trim() || null;

  if (profile.kind === "off") {
    return {
      kind: "off",
      base_url: null,
      model: null,
      keychain_item: null,
    };
  }

  return {
    kind: profile.kind,
    base_url: baseUrl,
    model,
    keychain_item: keychainItem,
  };
}

/**
 * HARD RULE #2: Strips any accidental secret properties and keeps strictly
 * the fields defined in `DraftProfile`.
 */
export function sanitizeDraftProfile(
  profile: DraftProfile & Record<string, unknown>,
): DraftProfile {
  const baseUrl = profile.base_url?.trim() || null;
  const model = profile.model?.trim() || null;
  const keychainItem = profile.keychain_item?.trim() || null;

  if (profile.kind === "off") {
    return {
      kind: "off",
      base_url: null,
      model: null,
      keychain_item: null,
    };
  }

  return {
    kind: profile.kind,
    base_url: baseUrl,
    model,
    keychain_item: keychainItem,
  };
}

/**
 * Produces a deep-sanitized `AppConfig` guaranteed to contain no raw API keys or secrets.
 */
export function stripSecretsFromConfig(config: AppConfig): AppConfig {
  const classifierProfiles: Record<string, ClassifierProfile> = {};
  for (const [id, profile] of Object.entries(config.classifier.profiles)) {
    classifierProfiles[id] = sanitizeClassifierProfile(
      profile as ClassifierProfile & Record<string, unknown>,
    );
  }

  const draftProfiles: Record<string, DraftProfile> = {};
  for (const [id, profile] of Object.entries(config.drafting.profiles)) {
    draftProfiles[id] = sanitizeDraftProfile(
      profile as DraftProfile & Record<string, unknown>,
    );
  }

  return {
    classifier: {
      active: config.classifier.active,
      fallback: [...config.classifier.fallback],
      timeout_ms: config.classifier.timeout_ms,
      min_confidence: config.classifier.min_confidence,
      ask_before_cloud_fallback: config.classifier.ask_before_cloud_fallback,
      compare: config.classifier.compare
        ? {
            enabled: config.classifier.compare.enabled,
            primary: config.classifier.compare.primary,
            secondary: config.classifier.compare.secondary,
          }
        : null,
      profiles: classifierProfiles,
    },
    drafting: {
      active: config.drafting.active,
      fallback: [...config.drafting.fallback],
      timeout_ms: config.drafting.timeout_ms,
      ask_before_cloud_fallback: config.drafting.ask_before_cloud_fallback,
      auto_draft_on_reply: config.drafting.auto_draft_on_reply ?? false,
      profiles: draftProfiles,
    },
    notifications: {
      enabled: config.notifications.enabled,
      accounts: [...config.notifications.accounts],
      categories: [...config.notifications.categories],
      verification_codes: config.notifications.verification_codes ?? true,
      quiet_hours: {
        enabled: config.notifications.quiet_hours.enabled,
        start: config.notifications.quiet_hours.start,
        end: config.notifications.quiet_hours.end,
      },
    },
    layout: {
      split_inbox: config.layout.split_inbox,
      shortcut_map: config.layout.shortcut_map,
      density: config.layout.density,
      theme: config.layout.theme,
      palette: config.layout.palette ?? "indigo",
      dark_email_mode: resolveDarkEmailMode(config),
      dark_email_dim_images: resolveDarkEmailDimImages(config),
      dark_email_sender_prefs: resolveDarkEmailSenderPrefs(config),
      pane_layout: resolvePaneLayout(config),
      two_pane_email_zoom: resolveTwoPaneEmailZoom(config),
      two_pane_after_triage: resolveTwoPaneAfterTriage(config),
      appearance: resolveAppearanceConfig(config),
    },
    privacy: {
      local_only_mode: config.privacy.local_only_mode,
      ask_before_cloud_fallback: config.privacy.ask_before_cloud_fallback,
      load_remote_images_by_default:
        config.privacy.load_remote_images_by_default ?? true,
    },
    updates: {
      // Configs from older builds have no [updates] table: default to automatic checks.
      auto_check: config.updates?.auto_check ?? true,
      dismiss_move_to_applications:
        config.updates?.dismiss_move_to_applications ?? false,
    },
    onboarding: {
      // Configs from older builds have no [onboarding] table.
      completed: config.onboarding?.completed ?? false,
    },
    sending: {
      // Fresh installs and legacy configs without [sending] default to 10 seconds and background helper enabled.
      delay_seconds: resolveSendingDelaySeconds(config),
      background_send_helper_enabled: resolveBackgroundSendHelperEnabled(config),
      scheduled_send_notice_seen: resolveScheduledSendNoticeSeen(config),
    },
    window: {
      // Fresh installs and legacy configs without [window] default to keeping Hearth in tray on close.
      keep_running_in_tray: resolveKeepRunningInTray(config),
    },
    calendar: {
      default_view: config.calendar?.default_view ?? "week",
      week_starts_on: config.calendar?.week_starts_on ?? "sunday",
      work_day_start_hour:
        typeof config.calendar?.work_day_start_hour === "number"
          ? config.calendar.work_day_start_hour
          : 9,
      work_day_end_hour:
        typeof config.calendar?.work_day_end_hour === "number"
          ? config.calendar.work_day_end_hour
          : 18,
      secondary_timezones: Array.isArray(config.calendar?.secondary_timezones)
        ? [...config.calendar.secondary_timezones]
        : ["pt"],
      default_calendar_id:
        typeof config.calendar?.default_calendar_id === "string" &&
        config.calendar.default_calendar_id.trim().length > 0
          ? config.calendar.default_calendar_id
          : null,
      caldav_accounts: Array.isArray(config.calendar?.caldav_accounts)
        ? config.calendar.caldav_accounts.map((acc) => ({
            id: acc.id,
            preset: acc.preset,
            display_name: acc.display_name,
            server_url: acc.server_url,
            username: acc.username,
            keychain_item: acc.keychain_item,
            enabled: acc.enabled,
            last_synced_at: acc.last_synced_at ?? null,
            last_error: acc.last_error ?? null,
          }))
        : [],
    },
  };
}

export function normalizeProfileId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function nextCopyProfileId(
  existingIds: Iterable<string>,
  sourceId: string,
): string {
  const existing = new Set(existingIds);
  const base = `${sourceId}-copy`;
  if (!existing.has(base)) return base;
  let i = 2;
  while (existing.has(`${base}-${i}`)) {
    i += 1;
  }
  return `${base}-${i}`;
}

export function defaultKeychainItemForProfile(
  domain: "classifier" | "drafting",
  profileId: string,
): string {
  return domain === "classifier"
    ? `hearth.${profileId}`
    : `hearth.draft.${profileId}`;
}

export function reorderFallbackList(
  list: readonly string[],
  fromIndex: number,
  toIndex: number,
): string[] {
  if (
    fromIndex < 0 ||
    fromIndex >= list.length ||
    toIndex < 0 ||
    toIndex >= list.length ||
    fromIndex === toIndex
  ) {
    return [...list];
  }
  const next = [...list];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return next;
}

export function moveFallbackItem(
  list: readonly string[],
  index: number,
  delta: -1 | 1,
): string[] {
  return reorderFallbackList(list, index, index + delta);
}

export function addFallbackItem(
  list: readonly string[],
  profileId: string,
): string[] {
  if (!profileId || list.includes(profileId)) {
    return [...list];
  }
  return [...list, profileId];
}

export function removeFallbackItem(
  list: readonly string[],
  index: number,
): string[] {
  if (index < 0 || index >= list.length) {
    return [...list];
  }
  return list.filter((_, i) => i !== index);
}

export function upsertClassifierProfile(
  config: AppConfig,
  profileId: string,
  profile: ClassifierProfile,
  originalId?: string,
): AppConfig {
  const id = normalizeProfileId(profileId);
  if (!id) {
    throw new Error("Profile ID cannot be empty");
  }
  const sanitized = sanitizeClassifierProfile(
    profile as ClassifierProfile & Record<string, unknown>,
  );

  const nextProfiles = { ...config.classifier.profiles };
  if (originalId && originalId !== id) {
    delete nextProfiles[originalId];
  }
  nextProfiles[id] = sanitized;

  let active = config.classifier.active;
  let fallback = [...config.classifier.fallback];
  let compare = config.classifier.compare
    ? { ...config.classifier.compare }
    : null;

  if (originalId && originalId !== id) {
    if (active === originalId) active = id;
    fallback = fallback.map((fb) => (fb === originalId ? id : fb));
    if (compare) {
      if (compare.primary === originalId) compare.primary = id;
      if (compare.secondary === originalId) compare.secondary = id;
    }
  }

  return {
    ...config,
    classifier: {
      ...config.classifier,
      active,
      fallback: Array.from(new Set(fallback)),
      compare,
      profiles: nextProfiles,
    },
  };
}

export function duplicateClassifierProfile(
  config: AppConfig,
  sourceId: string,
): { config: AppConfig; newId: string } {
  const source = config.classifier.profiles[sourceId];
  if (!source) {
    throw new Error(`Classifier profile '${sourceId}' not found`);
  }
  const newId = nextCopyProfileId(
    Object.keys(config.classifier.profiles),
    sourceId,
  );
  const copy = sanitizeClassifierProfile({
    ...source,
    keychain_item: source.keychain_item
      ? defaultKeychainItemForProfile("classifier", newId)
      : null,
  });

  return {
    newId,
    config: upsertClassifierProfile(config, newId, copy),
  };
}

export function deleteClassifierProfile(
  config: AppConfig,
  profileId: string,
): AppConfig {
  const ids = Object.keys(config.classifier.profiles);
  if (ids.length <= 1 && config.classifier.profiles[profileId]) {
    throw new Error("At least one classifier profile must remain configured");
  }

  const nextProfiles = { ...config.classifier.profiles };
  delete nextProfiles[profileId];

  const remainingIds = Object.keys(nextProfiles);
  const nextActive =
    config.classifier.active === profileId
      ? (remainingIds.includes("off") ? "off" : remainingIds[0] ?? "")
      : config.classifier.active;

  const nextFallback = config.classifier.fallback.filter(
    (id) => id !== profileId,
  );

  let nextCompare = config.classifier.compare
    ? { ...config.classifier.compare }
    : null;
  if (nextCompare) {
    if (nextCompare.primary === profileId) {
      nextCompare.primary = nextActive;
      nextCompare.enabled = false;
    }
    if (nextCompare.secondary === profileId) {
      nextCompare.secondary =
        remainingIds.find((id) => id !== nextCompare?.primary) ?? nextActive;
      nextCompare.enabled = false;
    }
  }

  return {
    ...config,
    classifier: {
      ...config.classifier,
      active: nextActive,
      fallback: nextFallback,
      compare: nextCompare,
      profiles: nextProfiles,
    },
  };
}

export function upsertDraftProfile(
  config: AppConfig,
  profileId: string,
  profile: DraftProfile,
  originalId?: string,
): AppConfig {
  const id = normalizeProfileId(profileId);
  if (!id) {
    throw new Error("Profile ID cannot be empty");
  }
  const sanitized = sanitizeDraftProfile(
    profile as DraftProfile & Record<string, unknown>,
  );

  const nextProfiles = { ...config.drafting.profiles };
  if (originalId && originalId !== id) {
    delete nextProfiles[originalId];
  }
  nextProfiles[id] = sanitized;

  let active = config.drafting.active;
  let fallback = [...config.drafting.fallback];

  if (originalId && originalId !== id) {
    if (active === originalId) active = id;
    fallback = fallback.map((fb) => (fb === originalId ? id : fb));
  }

  return {
    ...config,
    drafting: {
      ...config.drafting,
      active,
      fallback: Array.from(new Set(fallback)),
      profiles: nextProfiles,
    },
  };
}

export function duplicateDraftProfile(
  config: AppConfig,
  sourceId: string,
): { config: AppConfig; newId: string } {
  const source = config.drafting.profiles[sourceId];
  if (!source) {
    throw new Error(`Drafting profile '${sourceId}' not found`);
  }
  const newId = nextCopyProfileId(
    Object.keys(config.drafting.profiles),
    sourceId,
  );
  const copy = sanitizeDraftProfile({
    ...source,
    keychain_item: source.keychain_item
      ? defaultKeychainItemForProfile("drafting", newId)
      : null,
  });

  return {
    newId,
    config: upsertDraftProfile(config, newId, copy),
  };
}

export function deleteDraftProfile(
  config: AppConfig,
  profileId: string,
): AppConfig {
  const ids = Object.keys(config.drafting.profiles);
  if (ids.length <= 1 && config.drafting.profiles[profileId]) {
    throw new Error("At least one drafting profile must remain configured");
  }

  const nextProfiles = { ...config.drafting.profiles };
  delete nextProfiles[profileId];

  const remainingIds = Object.keys(nextProfiles);
  const nextActive =
    config.drafting.active === profileId
      ? (remainingIds.includes("off") ? "off" : remainingIds[0] ?? "")
      : config.drafting.active;

  const nextFallback = config.drafting.fallback.filter(
    (id) => id !== profileId,
  );

  return {
    ...config,
    drafting: {
      ...config.drafting,
      active: nextActive,
      fallback: nextFallback,
      profiles: nextProfiles,
    },
  };
}

export function isClassifierProfileBlockedByLocalOnly(
  config: AppConfig,
  profile: ClassifierProfile,
): boolean {
  if (!config.privacy.local_only_mode) return false;
  const badge = getClassifierProfilePrivacyBadge(profile);
  return Boolean(badge?.is_cloud);
}

export function isDraftProfileBlockedByLocalOnly(
  config: AppConfig,
  profile: DraftProfile,
): boolean {
  if (!config.privacy.local_only_mode) return false;
  const badge = getDraftProfilePrivacyBadge(profile);
  return Boolean(badge?.is_cloud);
}

/**
 * Validates `AppConfig` rules mirroring `validate_config` in `crates/core/src/config.rs`.
 */
export function validateAppConfig(config: AppConfig): string[] {
  const errors: string[] = [];

  if (
    !Number.isFinite(config.classifier.min_confidence) ||
    config.classifier.min_confidence < 0 ||
    config.classifier.min_confidence > 1
  ) {
    errors.push("classifier.min_confidence must be between 0.0 and 1.0");
  }

  if (
    !Number.isFinite(config.classifier.timeout_ms) ||
    config.classifier.timeout_ms <= 0
  ) {
    errors.push("classifier.timeout_ms must be greater than 0");
  }

  if (
    Object.keys(config.classifier.profiles).length > 0 &&
    !(config.classifier.active in config.classifier.profiles)
  ) {
    errors.push(
      `classifier.active '${config.classifier.active}' not found in classifier.profiles`,
    );
  }

  for (const fb of config.classifier.fallback) {
    if (!(fb in config.classifier.profiles)) {
      errors.push(
        `classifier.fallback '${fb}' not found in classifier.profiles`,
      );
    }
  }

  if (config.classifier.compare?.enabled) {
    if (!(config.classifier.compare.primary in config.classifier.profiles)) {
      errors.push(
        `classifier.compare.primary '${config.classifier.compare.primary}' not found in classifier.profiles`,
      );
    }
    if (!(config.classifier.compare.secondary in config.classifier.profiles)) {
      errors.push(
        `classifier.compare.secondary '${config.classifier.compare.secondary}' not found in classifier.profiles`,
      );
    }
  }

  for (const [id, profile] of Object.entries(config.classifier.profiles)) {
    if (
      (profile.kind === "jev_compatible" || profile.kind === "logprob") &&
      !profile.base_url?.trim()
    ) {
      errors.push(`classifier profile '${id}' requires base_url`);
    } else if (profile.base_url?.trim()) {
      const badge = getClassifierProfilePrivacyBadge(profile);
      if (!badge) {
        errors.push(`classifier profile '${id}' has invalid base_url`);
      }
    }
  }

  if (
    !Number.isFinite(config.drafting.timeout_ms) ||
    config.drafting.timeout_ms <= 0
  ) {
    errors.push("drafting.timeout_ms must be greater than 0");
  }

  if (
    Object.keys(config.drafting.profiles).length > 0 &&
    !(config.drafting.active in config.drafting.profiles)
  ) {
    errors.push(
      `drafting.active '${config.drafting.active}' not found in drafting.profiles`,
    );
  }

  for (const fb of config.drafting.fallback) {
    if (!(fb in config.drafting.profiles)) {
      errors.push(`drafting.fallback '${fb}' not found in drafting.profiles`);
    }
  }

  for (const [id, profile] of Object.entries(config.drafting.profiles)) {
    if (profile.kind === "openai_compatible" && !profile.base_url?.trim()) {
      errors.push(`drafting profile '${id}' requires base_url`);
    } else if (profile.base_url?.trim()) {
      const badge = getDraftProfilePrivacyBadge(profile);
      if (!badge) {
        errors.push(`drafting profile '${id}' has invalid base_url`);
      }
    }
  }

  if (
    config.sending !== undefined &&
    (!Number.isFinite(config.sending.delay_seconds) ||
      config.sending.delay_seconds < 0)
  ) {
    errors.push("sending.delay_seconds must be 0 or greater");
  }

  return errors;
}
