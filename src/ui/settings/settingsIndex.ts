import { getPlatform, type HearthPlatform } from "../shared/platform";
import type { AiSubtabId } from "./AiSettings";
import type { NormalizedSettingsTabId } from "./SettingsPanel";

export interface SettingsSearchItem {
  /** Matches `data-setting-id` on the target card, disclosure, or row. */
  id: string;
  title: string;
  description: string;
  tab: NormalizedSettingsTabId;
  aiSubtab?: AiSubtabId;
  sectionLabel: string;
  keywords: string;
  platform?: HearthPlatform;
}

function platformLabels(platform: HearthPlatform) {
  const win = platform === "windows";
  return {
    device: win ? "PC" : "Mac",
    os: win ? "Windows" : "macOS",
    store: win ? "Windows Credential Manager" : "macOS Keychain",
    storeShort: win ? "Credential Manager" : "Keychain",
    networkTitle: win ? "What Left My PC" : "What Left My Mac",
    systemTrayHint: win ? "Startup Apps" : "Login Items",
    spaceShortcut: win ? "Ctrl+Tab" : "⌃Tab",
  };
}

/**
 * Builds the live Settings search catalog for the active desktop platform.
 * Computed dynamically so platform overrides in tests and Windows/macOS parity stay exact.
 */
export function getSettingsSearchItems(
  platform: HearthPlatform = getPlatform(),
): SettingsSearchItem[] {
  const p = platformLabels(platform);

  const items: SettingsSearchItem[] = [
    // Accounts & Connections
    {
      id: "accounts-default-mail",
      title: "Default mail app",
      description: `Open mailto: links in Hearth Mail on ${p.os}.`,
      tab: "accounts",
      sectionLabel: "Accounts & Connections",
      keywords: "mailto handler browser default app protocol",
    },
    {
      id: "accounts-list",
      title: "Mail accounts & connections",
      description:
        "Connect Gmail or IMAP accounts, check sync health, or disconnect an account.",
      tab: "accounts",
      sectionLabel: "Accounts & Connections",
      keywords: "gmail imap smtp oauth app password add account sync reconnect",
    },
    {
      id: "accounts-aliases",
      title: "Your other email addresses",
      description:
        "Exclude your own aliases from replies and recipient autocomplete.",
      tab: "accounts",
      sectionLabel: "Accounts & Connections",
      keywords: "self aliases reply all exclude email addresses",
    },
    // Calendar
    {
      id: "calendar-defaults",
      title: "Calendar view, week start & working hours",
      description:
        "Choose default calendar view, Monday or Sunday week start, working hours, and secondary timezones.",
      tab: "calendar",
      sectionLabel: "Calendar",
      keywords: "calendar week day month agenda monday sunday working hours timezone gutter",
    },
    {
      id: "calendar-google",
      title: "Google Calendar sync (two-way)",
      description: `Optional two-way Google Calendar sync managed under each Google account, with tokens stored in ${p.store}.`,
      tab: "accounts",
      sectionLabel: "Accounts & Connections",
      keywords: "google calendar sync oauth two-way meet events rsvp gmail",
    },
    {
      id: "calendar-caldav",
      title: "Other calendars (CalDAV: iCloud, Fastmail, Nextcloud)",
      description: `Sync remote calendars directly from this ${p.device} with app passwords stored only in ${p.store}.`,
      tab: "calendar",
      sectionLabel: "Calendar",
      keywords: "caldav icloud fastmail nextcloud calendar sync app password keychain ics",
    },
    {
      id: "accounts-ai-discovery",
      title: "Discover local & network AI servers",
      description: `Scan this ${p.device} or your local network for Ollama, LM Studio, vLLM, or llama.cpp.`,
      tab: "accounts",
      sectionLabel: "Accounts & Connections",
      keywords: "ollama lm studio vllm llama.cpp lan scan localhost discovery",
    },
    {
      id: "accounts-diagnostics",
      title: "Connection diagnostics",
      description:
        "Inspect live mail token health, sync recency, and sorting server reachability.",
      tab: "accounts",
      sectionLabel: "Accounts & Connections",
      keywords: "health status token test sorting server debug",
    },
    {
      id: "accounts-rerun-setup",
      title: "First-run setup",
      description: "Re-open the onboarding wizard without deleting mail or accounts.",
      tab: "accounts",
      sectionLabel: "Accounts & Connections",
      keywords: "onboarding wizard reset setup rerun",
    },

    // Spaces
    {
      id: "spaces-manage",
      title: "Spaces (account groupings)",
      description: `Group connected accounts into color-coded workspaces (${p.spaceShortcut} to cycle).`,
      tab: "spaces",
      sectionLabel: "Spaces",
      keywords: "workspaces work personal color dot groups switch",
    },

    // Contacts
    {
      id: "contacts-sources",
      title: "Contact autocomplete sources",
      description: "Local mail contact index and Google Contacts sources.",
      tab: "contacts",
      sectionLabel: "Contacts",
      keywords: "autocomplete suggestions recipients index people",
    },
    {
      id: "contacts-macos",
      title: "macOS Contacts",
      description: "Read local Apple Contacts names and emails for autocomplete.",
      tab: "contacts",
      sectionLabel: "Contacts",
      keywords: "apple address book contacts permission macos",
      platform: "macos",
    },
    {
      id: "contacts-google",
      title: "Google Contacts",
      description: "Manage Google Contacts sync under each Google account in Accounts & Connections.",
      tab: "accounts",
      sectionLabel: "Accounts & Connections",
      keywords: "google people directory contacts sync",
    },
    {
      id: "contacts-forgotten",
      title: "Forgotten addresses",
      description: "Restore email addresses previously hidden from autocomplete.",
      tab: "contacts",
      sectionLabel: "Contacts & Forgotten",
      keywords: "hidden restore autocomplete forget shift+delete",
    },

    // Sending
    {
      id: "sending-delay",
      title: "Delay sending (Undo send)",
      description:
        "Hold outgoing mail in Outbox briefly so you can undo or edit before sending.",
      tab: "sending",
      sectionLabel: "Sending",
      keywords: "undo send outbox delay seconds timer countdown",
    },
    {
      id: "sending-background-helper",
      title: "Background send helper",
      description: `Send scheduled messages on time even when Hearth is closed (${p.systemTrayHint}).`,
      tab: "sending",
      sectionLabel: "Sending",
      keywords: "send later scheduled helper login item startup task",
    },
    {
      id: "sending-signatures",
      title: "Email signatures",
      description: `Configure per-account signatures saved locally on this ${p.device}.`,
      tab: "sending",
      sectionLabel: "Sending",
      keywords: "signature footer sign off per account compose",
    },

    // AI -> Classifier
    {
      id: "ai-classifier-active",
      title: "Active classifier & threshold",
      description:
        "Choose your sorting model, request timeout, and confidence threshold.",
      tab: "ai",
      aiSubtab: "classifier",
      sectionLabel: "AI · Sorter",
      keywords: "triage sorting active model timeout min confidence threshold",
    },
    {
      id: "ai-classifier-backfill",
      title: "Classify inbox backlog",
      description:
        "Run classification on uncategorized messages or re-classify the inbox.",
      tab: "ai",
      aiSubtab: "classifier",
      sectionLabel: "AI · Sorter",
      keywords: "backfill reclassify batch inbox sorting",
    },
    {
      id: "ai-classifier-sources",
      title: "Account tab sources",
      description: "Inspect read-only category sources without Gmail write-back.",
      tab: "ai",
      aiSubtab: "classifier",
      sectionLabel: "AI · Sorter",
      keywords: "gmail tabs local read-only sources",
    },
    {
      id: "ai-classifier-rules",
      title: "Learned sender rules",
      description: "Manage sender overrides created when moving threads between tabs.",
      tab: "ai",
      aiSubtab: "classifier",
      sectionLabel: "AI · Sorter",
      keywords: "sender override rules delete move category",
    },
    {
      id: "ai-classifier-categories",
      title: "Inbox categories & Updates sub-labels",
      description:
        "Review Primary, Transactions, Promotions, Updates, and sub-labels.",
      tab: "ai",
      aiSubtab: "classifier",
      sectionLabel: "AI · Sorter",
      keywords: "primary transactions updates receipts shipping newsletters forums",
    },
    {
      id: "ai-classifier-profiles",
      title: "Classifier profiles & secrets",
      description: `Add, test, duplicate, or store ${p.storeShort} API keys for sorting profiles.`,
      tab: "ai",
      aiSubtab: "classifier",
      sectionLabel: "AI · Sorter",
      keywords: `profiles jev clef ollama api key ${p.storeShort.toLowerCase()} test connection`,
    },
    {
      id: "ai-classifier-fallback",
      title: "Classifier fallback chain",
      description: "Reorder backup classifiers when the primary model is unavailable.",
      tab: "ai",
      aiSubtab: "classifier",
      sectionLabel: "AI · Sorter",
      keywords: "fallback order chain backup priority",
    },
    {
      id: "ai-smart-rules",
      title: "Natural-Language Smart Rules",
      description:
        "Tag and filter emails using plain-English rules evaluated in the same single Decision pass.",
      tab: "ai",
      aiSubtab: "classifier",
      sectionLabel: "AI · Sorter",
      keywords:
        "smart rules natural language folders tags gemini decision urgency phishing deadline semantic search",
    },
    {
      id: "ai-classifier-lab",
      title: "Classifier Test Area",
      description:
        "Test built-in samples or pasted text against one or two profiles side by side.",
      tab: "ai",
      aiSubtab: "classifier",
      sectionLabel: "AI · Sorter",
      keywords: "test lab benchmark sample compare side-by-side latency",
    },
    {
      id: "ai-classifier-compare",
      title: "Shadow compare mode",
      description:
        "Run a secondary classifier quietly alongside your primary profile.",
      tab: "ai",
      aiSubtab: "classifier",
      sectionLabel: "AI · Sorter",
      keywords: "shadow compare primary secondary benchmark",
    },

    // AI -> General Intelligence (Drafting)
    {
      id: "ai-drafting-active",
      title: "Active drafting profile & timeout",
      description: "Choose the model used for replies, summaries, and rewrites.",
      tab: "ai",
      aiSubtab: "general",
      sectionLabel: "AI · Drafting",
      keywords: "drafting model summary rewrite slash timeout manual send",
    },
    {
      id: "ai-drafting-ghost",
      title: "Auto-suggest ghost replies",
      description:
        "Show inline continuation suggestions and automatic reply drafts (local/LAN only).",
      tab: "ai",
      aiSubtab: "general",
      sectionLabel: "AI · Drafting",
      keywords: "ghost text autocomplete tab dismiss auto draft reply",
    },
    {
      id: "ai-drafting-profiles",
      title: "Drafting profiles & secrets",
      description: `Manage OpenAI-compatible endpoints and ${p.storeShort} API keys.`,
      tab: "ai",
      aiSubtab: "general",
      sectionLabel: "AI · Drafting",
      keywords: `draft profiles openai endpoint ${p.storeShort.toLowerCase()} test connection`,
    },
    {
      id: "ai-drafting-fallback",
      title: "Drafting fallback chain",
      description: "Set backup models if your active drafting model is unreachable.",
      tab: "ai",
      aiSubtab: "general",
      sectionLabel: "AI · Drafting",
      keywords: "drafting fallback order backup chain",
    },

    // Notifications
    {
      id: "notifications-master",
      title: "Desktop notifications",
      description: `Enable or pause native ${p.os} alerts for incoming mail.`,
      tab: "notifications",
      sectionLabel: "Notifications",
      keywords: "alerts push banners sound enable disable",
    },
    {
      id: "notifications-verification-codes",
      title: "Verification code alerts",
      description: `Pop up a native ${p.os} notification with a 1-click Copy button when a sign-in or verification code arrives.`,
      tab: "notifications",
      sectionLabel: "Notifications",
      keywords: "verification code otp 2fa mfa auth copy passcode security login",
    },
    {
      id: "notifications-categories",
      title: "Notify for categories",
      description: "Pick which split-inbox categories trigger desktop alerts.",
      tab: "notifications",
      sectionLabel: "Notifications",
      keywords: "primary needs-reply updates transactions presets",
    },
    {
      id: "notifications-accounts",
      title: "Notify for accounts",
      description: "Limit desktop notifications to specific email accounts.",
      tab: "notifications",
      sectionLabel: "Notifications",
      keywords: "per account filter alerts",
    },
    {
      id: "notifications-quiet-hours",
      title: "Quiet hours",
      description: "Suppress desktop notifications during an overnight window.",
      tab: "notifications",
      sectionLabel: "Notifications",
      keywords: "do not disturb schedule overnight start end time",
    },

    // Appearance & Shortcuts
    {
      id: "layout-theme",
      title: "Appearance theme",
      description: `Switch between System, Smoked Glass Dark, and Frosted Glass Light.`,
      tab: "layout",
      sectionLabel: "Appearance & Shortcuts",
      keywords: "dark light system smoked frosted glass appearance theme",
    },
    {
      id: "layout-atmospheres",
      title: "Atmospheres & backdrops",
      description:
        "Choose offline mountain, woodland, water, or hearth scenery, custom local photos, glass frost, accent color, framed panes, solar drift, and daily rotation.",
      tab: "layout",
      sectionLabel: "Appearance & Shortcuts",
      keywords:
        "atmosphere background wallpaper scenery mountain nature forest fjord aurora dune photo custom glass frost blur scrim accent color framed solar drift daily rotation inbox zero",
    },
    {
      id: "layout-paper-ink",
      title: "Paper & Ink email reading",
      description:
        "Customize local email reading paper, font voice, line spacing, column width, subtle paper grain, and compose focus desk.",
      tab: "layout",
      sectionLabel: "Appearance & Shortcuts",
      keywords:
        "paper ink email reading newsprint cream slate frosted font serif mono spacing width measure grain focus desk compose personalize",
    },
    {
      id: "layout-dark-email",
      title: "Darken email backgrounds",
      description:
        "Redraw light HTML emails on dark surfaces, dim images, and manage per-sender choices.",
      tab: "layout",
      sectionLabel: "Appearance & Shortcuts",
      keywords: "dark mode html email body dim images show original sender",
    },
    {
      id: "layout-pane-mode",
      title: "Workspace panels (3-Panel Split / 2-Panel Focus)",
      description:
        "Keep the reader beside the list in 3-Panel Split, or scan one line per thread in a wide 2-Panel Focus inbox.",
      tab: "layout",
      sectionLabel: "Appearance & Shortcuts",
      keywords:
        "2 panel 3 panel two pane three pane split view focus layout reader width single line one row horizontal sender",
    },
    {
      id: "layout-two-pane-zoom",
      title: "Email reading zoom (2-Panel)",
      description:
        "Adjust default email zoom (100%–150%) and post-archive navigation for 2-Panel Focus layout.",
      tab: "layout",
      sectionLabel: "Appearance & Shortcuts",
      keywords:
        "email zoom scale larger text 2 panel reader focus archive next thread return to list",
    },
    {
      id: "layout-density",
      title: "List density",
      description: "Choose Compact, Comfortable, or Spacious thread row spacing.",
      tab: "layout",
      sectionLabel: "Appearance & Shortcuts",
      keywords: "compact comfortable spacious row height density layout",
    },
    {
      id: "layout-shortcuts-preset",
      title: "Keyboard shortcut preset & Split Inbox",
      description:
        "Pick Hearth, Superhuman, or Gmail keybindings and toggle Split Inbox tabs.",
      tab: "layout",
      sectionLabel: "Appearance & Shortcuts",
      keywords: "keymap superhuman gmail hearth split inbox tabs",
    },
    {
      id: "layout-windows-tray",
      title: "Keep Hearth running in the tray",
      description:
        "Hide to the Windows system tray on close instead of quitting.",
      tab: "layout",
      sectionLabel: "Appearance & Shortcuts",
      keywords: "windows system tray close hide background",
      platform: "windows",
    },
    {
      id: "layout-shortcuts-ref",
      title: "Keyboard shortcut reference",
      description: "Browse and filter every navigation, triage, snooze, and compose shortcut.",
      tab: "layout",
      sectionLabel: "Appearance & Shortcuts",
      keywords: "shortcuts cheat sheet hotkeys keys snooze space archive",
    },

    // Privacy & Controls
    {
      id: "privacy-posture",
      title: "Privacy posture & local encryption",
      description: `View local encryption status, network policy, and ${p.networkTitle} count.`,
      tab: "privacy_controls",
      sectionLabel: "Privacy",
      keywords: "encryption sqlcipher aes posture summary status",
    },
    {
      id: "privacy-local-only",
      title: "Local-only mode",
      description:
        "Block all external cloud AI hosts and GitHub update checks.",
      tab: "privacy_controls",
      sectionLabel: "Privacy",
      keywords: "local_only_mode offline airgap block cloud updates",
    },
    {
      id: "privacy-remote-images",
      title: "Load remote images automatically",
      description:
        "Control whether HTML email external images load automatically.",
      tab: "privacy_controls",
      sectionLabel: "Privacy",
      keywords: "load_remote_images_by_default tracking pixels block images",
    },
    {
      id: "privacy-cloud-fallback",
      title: "Ask before falling back to cloud",
      description:
        "Require explicit confirmation before escalating local AI to cloud hosts.",
      tab: "privacy_controls",
      sectionLabel: "Privacy",
      keywords: "ask_before_cloud_fallback prompt confirm cloud ai",
    },
    {
      id: "privacy-profile-portability",
      title: "Settings profile import & export",
      description:
        "Export or import hearth-profile.toml without secrets between devices.",
      tab: "privacy_controls",
      sectionLabel: "Privacy",
      keywords: "hearth-profile.toml portable backup migrate transfer import export",
    },
    {
      id: "privacy-data-export",
      title: `Data export & ${p.storeShort} hygiene`,
      description: `Download sanitized config and network audit JSON without ${p.storeShort} secrets.`,
      tab: "privacy_controls",
      sectionLabel: "Privacy",
      keywords: `json export audit backup ${p.storeShort.toLowerCase()}`,
    },
    {
      id: "privacy-policy",
      title: "About & Privacy Policy",
      description: "Read Hearth Mail's zero-server privacy policy.",
      tab: "privacy_controls",
      sectionLabel: "Privacy",
      keywords: "privacy policy legal terms",
    },

    // Network Log
    {
      id: "network-log-root",
      title: p.networkTitle,
      description:
        "Audit every outbound sync, AI, OAuth, unsubscribe, and manual send request.",
      tab: "network_log",
      sectionLabel: p.networkTitle,
      keywords: "network log outbound audit telemetry transparency requests",
    },

    // Updates
    {
      id: "updates-software",
      title: "Software updates",
      description:
        "Toggle automatic checks, inspect release notes, or install signed updates.",
      tab: "updates",
      sectionLabel: "Updates",
      keywords: "auto check version release notes download restart update",
    },
    {
      id: "updates-network-disclosure",
      title: "Update check network disclosure",
      description: "Inspect exactly what endpoints update checks contact.",
      tab: "updates",
      sectionLabel: "Updates",
      keywords: "github releases endpoint signature verification",
    },
  ];

  return items.filter(
    (item) => !item.platform || item.platform === platform,
  );
}

function fuzzySubsequenceScore(query: string, text: string): number | null {
  let qi = 0;
  let score = 0;
  let streak = 0;
  let lastIdx = -2;
  for (let ti = 0; ti < text.length && qi < query.length; ti++) {
    if (text[ti] === query[qi]) {
      if (ti === lastIdx + 1) {
        streak += 1;
        score += 10 + streak * 4;
      } else {
        streak = 0;
        score += 3;
      }
      if (ti === 0 || /[\s:/_-]/.test(text[ti - 1])) {
        score += 12;
      }
      lastIdx = ti;
      qi += 1;
    }
  }
  if (qi < query.length) return null;
  return score - text.length * 0.04;
}

/**
 * Ranks Settings items matching `query`. Returns all platform items when `query` is blank.
 */
export function searchSettingsIndex(
  query: string,
  platform: HearthPlatform = getPlatform(),
): SettingsSearchItem[] {
  const items = getSettingsSearchItems(platform);
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return items;

  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const scored: Array<{ item: SettingsSearchItem; score: number }> = [];

  for (const item of items) {
    const title = item.title.toLowerCase();
    const desc = item.description.toLowerCase();
    const keywords = item.keywords.toLowerCase();
    const section = item.sectionLabel.toLowerCase();
    const haystack = `${title} ${section} ${keywords} ${desc}`;

    if (title.startsWith(trimmed)) {
      scored.push({ item, score: 2000 - title.length });
      continue;
    }

    const titleIdx = title.indexOf(trimmed);
    if (titleIdx !== -1) {
      scored.push({ item, score: 1500 - titleIdx * 4 });
      continue;
    }

    if (tokens.every((tok) => haystack.includes(tok))) {
      let tokenScore = 900;
      for (const tok of tokens) {
        if (title.includes(tok)) tokenScore += 180;
        else if (keywords.includes(tok)) tokenScore += 100;
        else if (section.includes(tok)) tokenScore += 60;
        else tokenScore += 30;
      }
      scored.push({ item, score: tokenScore });
      continue;
    }

    const fuzzyTitle = fuzzySubsequenceScore(trimmed, title);
    if (fuzzyTitle !== null) {
      scored.push({ item, score: 400 + fuzzyTitle });
      continue;
    }

    const fuzzyHaystack = fuzzySubsequenceScore(trimmed, `${title} ${keywords}`);
    if (fuzzyHaystack !== null) {
      scored.push({ item, score: 150 + fuzzyHaystack });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.map((entry) => entry.item);
}
