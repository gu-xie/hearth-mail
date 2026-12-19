import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import {
  enterKeyLabel,
  formatShortcut,
  isWindows,
  osName,
} from "../shared/platform";
import type {
  AppConfig,
  DarkEmailMode,
  LayoutDensity,
  PaneLayoutMode,
  ThemeMode,
  TwoPaneAfterTriage,
} from "../../contracts";
import {
  DEFAULT_APP_CONFIG,
  DEFAULT_APPEARANCE_CONFIG,
  DEFAULT_PANE_LAYOUT,
  DEFAULT_TWO_PANE_AFTER_TRIAGE,
  DEFAULT_TWO_PANE_EMAIL_ZOOM,
  LAYOUT_DENSITIES,
  MAX_TWO_PANE_EMAIL_ZOOM,
  MIN_TWO_PANE_EMAIL_ZOOM,
  PANE_LAYOUT_MODES,
  SHORTCUT_MAPS,
  THEME_MODES,
  TWO_PANE_EMAIL_ZOOM_PRESETS,
  TWO_PANE_EMAIL_ZOOM_STEP,
  clampTwoPaneEmailZoom,
  clearDarkEmailSenderPrefs,
  resolveAppearanceConfig,
  resolveDarkEmailDimImages,
  resolveDarkEmailMode,
  resolveDarkEmailSenderPrefs,
  resolveKeepRunningInTray,
  resolvePaneLayout,
  resolveTwoPaneAfterTriage,
  resolveTwoPaneEmailZoom,
} from "./configUtils";
import { AppearanceStudio } from "./AppearanceStudio";

interface DensityOption {
  id: LayoutDensity;
  title: string;
  subtitle: string;
}

const DENSITY_OPTIONS: readonly DensityOption[] = [
  { id: "compact", title: "Compact", subtitle: "More rows visible" },
  { id: "comfortable", title: "Comfortable", subtitle: "Balanced 3-line scan" },
  { id: "spacious", title: "Spacious", subtitle: "Airy reading rhythm" },
];

interface PaneLayoutOption {
  id: PaneLayoutMode;
  title: string;
  subtitle: string;
}

const PANE_LAYOUT_OPTIONS: readonly PaneLayoutOption[] = [
  {
    id: "three_pane",
    title: "3-Panel Split",
    subtitle: "Sidebar, thread list, and condensed reader side by side.",
  },
  {
    id: "two_pane",
    title: "2-Panel Focus",
    subtitle: "Full-width inbox list, then open emails wide with adjustable zoom.",
  },
];

const AFTER_TRIAGE_OPTIONS: readonly {
  value: TwoPaneAfterTriage;
  label: string;
}[] = [
  { value: "next_thread", label: "Open next thread" },
  { value: "return_to_list", label: "Return to list" },
];

function getShortcutMapMeta(mapName: string): { label: string; summary: string } {
  const paletteKey = formatShortcut({ mod: true, key: "K" });
  if (mapName === "superhuman") {
    return {
      label: "Superhuman",
      summary: `Done (E) archives, U marks unread, and ${paletteKey} opens Superhuman Command.`,
    };
  }
  if (mapName === "gmail") {
    return {
      label: "Gmail",
      summary: `E archives, Shift+U marks read/unread, and ${paletteKey} opens Command Palette.`,
    };
  }
  if (mapName === "hearth") {
    return {
      label: "Hearth",
      summary: `E archives, U marks unread, and ${paletteKey} opens Command Palette.`,
    };
  }
  return {
    label: mapName,
    summary: "Custom keyboard preset.",
  };
}

export interface LayoutSettingsProps {
  config: AppConfig;
  onChange: (nextConfig: AppConfig) => void;
}

interface ThemeOption {
  id: ThemeMode;
  title: string;
  subtitle: string;
}

function getThemeOptions(): ThemeOption[] {
  return [
    {
      id: "system",
      title: "System",
      subtitle: `Follows ${osName()} appearance automatically`,
    },
    {
      id: "dark",
      title: "Dark",
      subtitle: "Smoked Glass & Graphite",
    },
    {
      id: "light",
      title: "Light",
      subtitle: "Frosted Glass & Mist Grey",
    },
  ];
}

interface DarkEmailModeOption {
  value: DarkEmailMode;
  label: string;
  help: string;
}

const DARK_EMAIL_MODE_OPTIONS: readonly DarkEmailModeOption[] = [
  {
    value: "always",
    label: "Always",
    help: "Darken every light email. Emails that ship their own dark design are redrawn on Hearth’s surfaces too.",
  },
  {
    value: "needed",
    label: "Only when needed",
    help: "Use the sender’s own dark mode when the email has one, and darken the rest.",
  },
  {
    value: "off",
    label: "Off",
    help: "Show every email as designed.",
  },
];

function detectDocumentTheme(): "dark" | "light" {
  if (typeof document !== "undefined") {
    const attr = document.documentElement?.dataset?.theme;
    if (attr === "light" || attr === "dark") {
      return attr;
    }
  }
  if (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function"
  ) {
    if (window.matchMedia("(prefers-color-scheme: light)").matches) {
      return "light";
    }
  }
  return "dark";
}

interface ShortcutItem {
  action: string;
  keys: string[];
}

interface ShortcutGroup {
  label: string;
  items: ShortcutItem[];
}

function getShortcutGroups(shortcutMap: string): ShortcutGroup[] {
  const win = isWindows();
  const archiveLabel =
    shortcutMap === "superhuman"
      ? "Done (Archive) / Instant Undo"
      : "Archive / Instant Undo";
  const starUnreadKeys =
    shortcutMap === "gmail" ? ["S", "Shift+U"] : ["S", "U"];
  const paletteLabel =
    shortcutMap === "superhuman" ? "Superhuman Command" : "Command Palette";

  return [
    {
      label: "Navigation & Search",
      items: [
        { action: "Mail Search", keys: win ? ["/", "Ctrl+F"] : ["/"] },
        { action: paletteLabel, keys: [formatShortcut({ mod: true, key: "K" })] },
        { action: "Next / Previous thread", keys: ["J", "K"] },
        { action: "Open / Focus thread (Back in 2-Panel)", keys: [enterKeyLabel(), "Esc"] },
        { action: "Scroll thread reader", keys: ["Space", "Shift+Space"] },
        { action: "Inbox tabs (Primary–Updates) / All", keys: ["1–4", "`"] },
        { action: "Needs Reply / Forums / Spam", keys: ["5", "6", "9"] },
        {
          action: "Updates sub-labels",
          keys: ["[", "]", win ? "Alt+0–4" : "⌥0–⌥4"],
        },
        { action: "Previous / Next category", keys: ["←", "→"] },
        { action: "Cycle Space", keys: [formatShortcut({ ctrl: true, key: "Tab" })] },
        { action: "Go to Inbox / Drafts / Snoozed", keys: ["G I", "G D", "G B"] },
        { action: "Go to Archived / Starred", keys: ["G A", "G S"] },
        { action: "All Accounts (Unified Inbox)", keys: ["Ctrl+`"] },
        { action: "Switch Account (1st–9th)", keys: ["Ctrl+1–9"] },
      ],
    },
    {
      label: "Triage & Selection",
      items: [
        { action: "Multi-select thread", keys: ["X"] },
        { action: "Range select threads", keys: ["Shift+J", "Shift+K"] },
        { action: archiveLabel, keys: ["E", "Z"] },
        { action: "Snooze thread", keys: ["B"] },
        { action: "Move to Trash", keys: ["Delete", "D"] },
        { action: "Move Category", keys: ["V"] },
        { action: "Star / Mark Unread", keys: starUnreadKeys },
      ],
    },
    {
      label: "Compose & Reply",
      items: [
        {
          action: "Compose / Explicit Send",
          keys: ["C", formatShortcut({ mod: true, key: "Enter" })],
        },
        { action: "Reply with AI Review", keys: ["R"] },
        { action: "Reply All", keys: ["A"] },
        { action: "Forward", keys: ["F"] },
      ],
    },
    {
      label: "View & App",
      items: [
        { action: "Toggle Light / Dark Theme", keys: ["L"] },
        { action: "Show original colors", keys: ["H"] },
        { action: "Keyboard Shortcuts HUD", keys: ["?"] },
        {
          action: "Open Settings",
          keys: [formatShortcut({ mod: true, key: "," })],
        },
        {
          action: "Sync Now / Force Refresh",
          keys: win
            ? [formatShortcut({ mod: true, key: "R" }), "F5"]
            : [formatShortcut({ mod: true, key: "R" })],
        },
        win
          ? {
              action: "Zoom In / Out / Reset",
              keys: ["Ctrl+=", "Ctrl++", "Ctrl+-", "Ctrl+Numpad0", "Ctrl+Shift+0"],
            }
          : { action: "Zoom In / Out / Reset", keys: ["⌘+", "⌘-", "⌘0"] },
      ],
    },
  ];
}

export function LayoutSettings({ config, onChange }: LayoutSettingsProps) {
  const win = isWindows();
  const keepRunningInTray = resolveKeepRunningInTray(config);
  const paneLayout = resolvePaneLayout(config);
  const twoPaneEmailZoom = resolveTwoPaneEmailZoom(config);
  const twoPaneAfterTriage = resolveTwoPaneAfterTriage(config);
  const darkEmailMode = resolveDarkEmailMode(config);
  const darkEmailDimImages = resolveDarkEmailDimImages(config);
  const darkEmailSenderPrefs = resolveDarkEmailSenderPrefs(config);
  const appearance = useMemo(
    () => resolveAppearanceConfig(config),
    [config.layout.appearance],
  );
  const rememberedSenderCount = Object.keys(darkEmailSenderPrefs).length;
  const themeOptions = getThemeOptions();
  const shortcutGroups = getShortcutGroups(config.layout.shortcut_map);
  const radioRefs = useRef<
    Partial<Record<DarkEmailMode, HTMLButtonElement | null>>
  >({});

  const [systemTheme, setSystemTheme] = useState<"dark" | "light">(() =>
    detectDocumentTheme(),
  );
  const [shortcutFilter, setShortcutFilter] = useState("");
  const [confirmReset, setConfirmReset] = useState(false);

  useEffect(() => {
    if (config.layout.theme !== "system") return;
    setSystemTheme(detectDocumentTheme());

    let observer: MutationObserver | null = null;
    if (
      typeof document !== "undefined" &&
      typeof MutationObserver !== "undefined" &&
      document.documentElement
    ) {
      observer = new MutationObserver(() => {
        setSystemTheme(detectDocumentTheme());
      });
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme"],
      });
    }

    let mql: MediaQueryList | null = null;
    const handleMediaChange = () => setSystemTheme(detectDocumentTheme());
    if (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function"
    ) {
      mql = window.matchMedia("(prefers-color-scheme: light)");
      mql.addEventListener?.("change", handleMediaChange);
    }

    return () => {
      observer?.disconnect();
      mql?.removeEventListener?.("change", handleMediaChange);
    };
  }, [config.layout.theme]);

  const effectiveTheme: "dark" | "light" =
    config.layout.theme === "light"
      ? "light"
      : config.layout.theme === "dark"
        ? "dark"
        : systemTheme;
  const isLightTheme = effectiveTheme === "light";

  const activeDarkEmailOption =
    DARK_EMAIL_MODE_OPTIONS.find((opt) => opt.value === darkEmailMode) ??
    DARK_EMAIL_MODE_OPTIONS[1];

  const selectDarkEmailMode = (nextMode: DarkEmailMode, focusOption = false) => {
    if (isLightTheme) return;
    if (nextMode !== darkEmailMode) {
      onChange({
        ...config,
        layout: {
          ...config.layout,
          dark_email_mode: nextMode,
          dark_email_dim_images: darkEmailDimImages,
          dark_email_sender_prefs: darkEmailSenderPrefs,
        },
      });
    }
    if (focusOption) {
      radioRefs.current[nextMode]?.focus();
    }
  };

  const handleDarkEmailKeyDown = (
    e: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    if (isLightTheme || e.metaKey || e.ctrlKey || e.altKey) return;
    let nextIndex: number | null = null;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      nextIndex = (index + 1) % DARK_EMAIL_MODE_OPTIONS.length;
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      nextIndex =
        (index - 1 + DARK_EMAIL_MODE_OPTIONS.length) %
        DARK_EMAIL_MODE_OPTIONS.length;
    } else if (e.key === "Home") {
      nextIndex = 0;
    } else if (e.key === "End") {
      nextIndex = DARK_EMAIL_MODE_OPTIONS.length - 1;
    }
    if (nextIndex !== null) {
      e.preventDefault();
      e.stopPropagation();
      selectDarkEmailMode(DARK_EMAIL_MODE_OPTIONS[nextIndex].value, true);
    }
  };

  const trimmedShortcutFilter = shortcutFilter.trim().toLowerCase();
  const filteredShortcutGroups = trimmedShortcutFilter
    ? shortcutGroups
        .map((group) => ({
          ...group,
          items: group.items.filter(
            (item) =>
              item.action.toLowerCase().includes(trimmedShortcutFilter) ||
              item.keys.some((k) =>
                k.toLowerCase().includes(trimmedShortcutFilter),
              ) ||
              group.label.toLowerCase().includes(trimmedShortcutFilter),
          ),
        }))
        .filter((group) => group.items.length > 0)
    : shortcutGroups;

  const activePresetMeta = getShortcutMapMeta(config.layout.shortcut_map);

  const handleResetDefaults = () => {
    onChange({
      ...config,
      layout: {
        ...config.layout,
        theme: DEFAULT_APP_CONFIG.layout.theme,
        density: DEFAULT_APP_CONFIG.layout.density,
        shortcut_map: DEFAULT_APP_CONFIG.layout.shortcut_map,
        split_inbox: DEFAULT_APP_CONFIG.layout.split_inbox,
        pane_layout: DEFAULT_PANE_LAYOUT,
        two_pane_email_zoom: DEFAULT_TWO_PANE_EMAIL_ZOOM,
        two_pane_after_triage: DEFAULT_TWO_PANE_AFTER_TRIAGE,
        dark_email_mode: DEFAULT_APP_CONFIG.layout.dark_email_mode,
        dark_email_dim_images: DEFAULT_APP_CONFIG.layout.dark_email_dim_images,
        appearance: { ...DEFAULT_APPEARANCE_CONFIG },
      },
    });
    setConfirmReset(false);
  };

  return (
    <div>
      <div className="hearth-page-head">
        <div>
          <h1 className="hearth-page-h1">Appearance &amp; Shortcuts</h1>
          <p className="hearth-page-sub">
            Smoked Glass &amp; Graphite in dark mode, Frosted Glass &amp; Mist Grey
            in light mode. Tune inbox density and zero-mouse shortcuts below.
          </p>
        </div>
        <div className="hearth-page-actions">
          {confirmReset ? (
            <div className="hearth-reset-confirm">
              <span className="hearth-reset-confirm-label">Reset appearance?</span>
              <button
                type="button"
                className="hearth-btn small primary"
                data-testid="layout-reset-confirm-btn"
                onClick={handleResetDefaults}
              >
                Reset
              </button>
              <button
                type="button"
                className="hearth-btn small"
                onClick={() => setConfirmReset(false)}
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="hearth-btn small"
              data-testid="layout-reset-btn"
              onClick={() => setConfirmReset(true)}
            >
              <Icon name="rotateCcw" size={12} />
              <span>Reset defaults</span>
            </button>
          )}
        </div>
      </div>

      <fieldset
        className="hearth-section-card hearth-theme-fieldset"
        data-setting-id="layout-theme"
      >
        <div className="hearth-section-head">
          <legend className="hearth-section-title hearth-legend-reset">
            Appearance Theme
          </legend>
          <span className="hearth-shortcut-note">
            <span>Quick toggle</span>
            <KeyboardHint>L</KeyboardHint>
          </span>
        </div>

        <div className="hearth-theme-options">
          {themeOptions.filter((opt) => THEME_MODES.includes(opt.id)).map(
            (option) => {
              const selected = config.layout.theme === option.id;
              return (
                <label
                  key={option.id}
                  className={`hearth-theme-choice${selected ? " selected" : ""}`}
                >
                  <span
                    className="hearth-theme-preview"
                    aria-hidden="true"
                  >
                    {option.id === "system" ? (
                      <>
                        <span
                          className="hearth-theme-swatch"
                          data-theme="dark"
                        >
                          <i />
                          <i />
                          <i />
                        </span>
                        <span
                          className="hearth-theme-swatch"
                          data-theme="light"
                        >
                          <i />
                          <i />
                          <i />
                        </span>
                      </>
                    ) : (
                      <span
                        className="hearth-theme-swatch"
                        data-theme={option.id}
                      >
                        <i />
                        <i />
                        <i />
                      </span>
                    )}
                  </span>

                  <span className="hearth-theme-meta">
                    <span className="hearth-theme-title-row">
                      <input
                        type="radio"
                        name="appearance-theme"
                        value={option.id}
                        checked={selected}
                        onChange={() =>
                          onChange({
                            ...config,
                            layout: { ...config.layout, theme: option.id },
                          })
                        }
                      />
                      <span className="hearth-theme-title">{option.title}</span>
                    </span>
                    <span className="hearth-theme-subtitle">
                      {option.subtitle}
                    </span>
                  </span>
                </label>
              );
            },
          )}
        </div>
      </fieldset>

      <AppearanceStudio
        appearance={appearance}
        resolvedTheme={effectiveTheme}
        onChange={(nextAppearance) =>
          onChange({
            ...config,
            layout: {
              ...config.layout,
              appearance: nextAppearance,
            },
          })
        }
      />

      <div
        className={`hearth-section-card${isLightTheme ? " hearth-dark-email-card-disabled" : ""}`}
        data-testid="dark-email-settings-card"
        data-setting-id="layout-dark-email"
      >
        <div className="hearth-section-head">
          <span className="hearth-section-title">Darken email backgrounds</span>
          {isLightTheme && (
            <span
              className="hearth-dark-email-hint"
              data-testid="dark-email-light-hint"
            >
              Only applies in dark mode
            </span>
          )}
        </div>

        <p className="hearth-section-copy">
          In dark mode, light emails are redrawn on Hearth’s dark surfaces.
          Images and brand colors keep their look. Print and forward always use
          the original.
        </p>

        <div
          role="radiogroup"
          aria-label="Darken email backgrounds"
          aria-disabled={isLightTheme || undefined}
          className={`hearth-segmented${isLightTheme ? " is-disabled" : ""}`}
          data-testid="dark-email-mode-radiogroup"
        >
          {DARK_EMAIL_MODE_OPTIONS.map((option, index) => {
            const selected = darkEmailMode === option.value;
            return (
              <button
                key={option.value}
                ref={(el) => {
                  radioRefs.current[option.value] = el;
                }}
                type="button"
                role="radio"
                aria-checked={selected}
                tabIndex={isLightTheme ? -1 : selected ? 0 : -1}
                disabled={isLightTheme}
                data-mode={option.value}
                className="hearth-segmented-btn"
                onClick={() => selectDarkEmailMode(option.value)}
                onKeyDown={(e) => handleDarkEmailKeyDown(e, index)}
              >
                {option.label}
              </button>
            );
          })}
        </div>

        <p
          className="hearth-dark-email-help"
          data-testid="dark-email-mode-help"
        >
          {activeDarkEmailOption.help}
        </p>

        <label
          className={`hearth-dark-email-check${isLightTheme ? " is-disabled" : ""}`}
        >
          <input
            type="checkbox"
            checked={darkEmailDimImages}
            disabled={isLightTheme}
            data-testid="dark-email-dim-images-checkbox"
            onChange={(e) =>
              onChange({
                ...config,
                layout: {
                  ...config.layout,
                  dark_email_mode: darkEmailMode,
                  dark_email_dim_images: e.target.checked,
                  dark_email_sender_prefs: darkEmailSenderPrefs,
                },
              })
            }
          />
          <span>Slightly dim images in darkened emails</span>
        </label>

        <div
          className="hearth-dark-email-senders"
          data-testid="dark-email-remembered-senders"
        >
          <span>Remembered senders: {rememberedSenderCount}</span>
          <span aria-hidden="true">·</span>
          <button
            type="button"
            className="hearth-dark-email-clear"
            disabled={isLightTheme || rememberedSenderCount === 0}
            data-testid="dark-email-clear-senders-btn"
            onClick={() => onChange(clearDarkEmailSenderPrefs(config))}
          >
            Clear
          </button>
        </div>
      </div>

      <div className="hearth-section-card">
        <div className="hearth-section-head">
          <span className="hearth-section-title">Inbox Layout</span>
          <span className="hearth-badge hearth-badge-neutral">
            {paneLayout === "two_pane" ? "2-Panel Focus" : "3-Panel Split"}
          </span>
        </div>

        <fieldset
          className="hearth-density-fieldset hearth-section-gap"
          data-setting-id="layout-pane-mode"
        >
          <legend className="hearth-field-heading">Workspace panels</legend>
          <div className="hearth-pane-layout-options">
            {PANE_LAYOUT_OPTIONS.filter((opt) =>
              PANE_LAYOUT_MODES.includes(opt.id),
            ).map((option) => {
              const selected = paneLayout === option.id;
              return (
                <label
                  key={option.id}
                  data-testid={`layout-pane-${option.id}`}
                  className={`hearth-pane-layout-choice${selected ? " selected" : ""}`}
                >
                  <span
                    className={`hearth-pane-layout-wireframe is-${option.id}`}
                    aria-hidden="true"
                  >
                    <span className="hearth-wf-sidebar">
                      <i />
                      <i />
                      <i />
                    </span>
                    {option.id === "three_pane" ? (
                      <>
                        <span className="hearth-wf-list">
                          <i className="is-active" />
                          <i />
                          <i />
                        </span>
                        <span className="hearth-wf-reader is-condensed">
                          <span className="hearth-wf-doc-head" />
                          <span className="hearth-wf-doc-line" />
                          <span className="hearth-wf-doc-line is-short" />
                        </span>
                      </>
                    ) : (
                      <span className="hearth-wf-reader is-focused">
                        <span className="hearth-wf-zoom-tag tabular">
                          {twoPaneEmailZoom}%
                        </span>
                        <span
                          className="hearth-wf-doc-head"
                          style={{
                            transform: `scale(${Math.min(1.22, twoPaneEmailZoom / 100)})`,
                            transformOrigin: "left center",
                          }}
                        />
                        <span className="hearth-wf-doc-line" />
                        <span className="hearth-wf-doc-line is-short" />
                      </span>
                    )}
                  </span>
                  <span className="hearth-density-meta">
                    <span className="hearth-density-title-row">
                      <input
                        type="radio"
                        name="layout-pane-mode"
                        value={option.id}
                        checked={selected}
                        onChange={() =>
                          onChange({
                            ...config,
                            layout: { ...config.layout, pane_layout: option.id },
                          })
                        }
                      />
                      <span className="hearth-density-title">{option.title}</span>
                    </span>
                    <span className="hearth-density-subtitle">
                      {option.subtitle}
                    </span>
                  </span>
                </label>
              );
            })}
          </div>
        </fieldset>

        <div
          className={`hearth-two-pane-zoom-panel hearth-section-gap${paneLayout === "three_pane" ? " is-inactive-hint" : ""}`}
          data-setting-id="layout-two-pane-zoom"
          data-testid="layout-two-pane-zoom-panel"
        >
          <div className="hearth-two-pane-zoom-head">
            <div>
              <div className="hearth-field-heading">
                Email reading zoom (2-Panel)
              </div>
              <p className="hearth-dark-email-help">
                {paneLayout === "two_pane"
                  ? "Zooms email text and HTML bodies inside the wide 2-Panel reader while keeping the sidebar crisp."
                  : "Applies when you switch to 2-Panel Focus layout. 3-Panel stays condensed at 100%."}
              </p>
            </div>
            <div className="hearth-two-pane-zoom-stepper">
              <button
                type="button"
                className="hearth-btn small"
                data-testid="settings-email-zoom-out"
                aria-label="Decrease 2-panel email zoom"
                disabled={twoPaneEmailZoom <= MIN_TWO_PANE_EMAIL_ZOOM}
                onClick={() =>
                  onChange({
                    ...config,
                    layout: {
                      ...config.layout,
                      two_pane_email_zoom: clampTwoPaneEmailZoom(
                        twoPaneEmailZoom - TWO_PANE_EMAIL_ZOOM_STEP,
                      ),
                    },
                  })
                }
              >
                −
              </button>
              <span
                className="hearth-badge hearth-badge-neutral tabular"
                data-testid="settings-email-zoom-value"
              >
                {twoPaneEmailZoom}%
              </span>
              <button
                type="button"
                className="hearth-btn small"
                data-testid="settings-email-zoom-in"
                aria-label="Increase 2-panel email zoom"
                disabled={twoPaneEmailZoom >= MAX_TWO_PANE_EMAIL_ZOOM}
                onClick={() =>
                  onChange({
                    ...config,
                    layout: {
                      ...config.layout,
                      two_pane_email_zoom: clampTwoPaneEmailZoom(
                        twoPaneEmailZoom + TWO_PANE_EMAIL_ZOOM_STEP,
                      ),
                    },
                  })
                }
              >
                +
              </button>
            </div>
          </div>

          <div
            role="radiogroup"
            aria-label="2-Panel email reading zoom presets"
            className="hearth-segmented"
            data-testid="layout-email-zoom-presets"
          >
            {TWO_PANE_EMAIL_ZOOM_PRESETS.map((preset) => {
              const selected = twoPaneEmailZoom === preset;
              return (
                <button
                  key={preset}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  data-testid={`layout-email-zoom-${preset}`}
                  className="hearth-segmented-btn tabular"
                  onClick={() =>
                    onChange({
                      ...config,
                      layout: {
                        ...config.layout,
                        two_pane_email_zoom: preset,
                      },
                    })
                  }
                >
                  {preset}%
                </button>
              );
            })}
          </div>

          <div
            className="hearth-two-pane-after-triage"
            data-testid="layout-two-pane-after-triage"
          >
            <span className="hearth-field-heading">
              After archiving or deleting in 2-Panel
            </span>
            <div
              role="radiogroup"
              aria-label="After archiving or deleting in 2-Panel"
              className="hearth-segmented"
            >
              {AFTER_TRIAGE_OPTIONS.map((opt) => {
                const selected = twoPaneAfterTriage === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    data-testid={`layout-after-triage-${opt.value}`}
                    className="hearth-segmented-btn"
                    onClick={() =>
                      onChange({
                        ...config,
                        layout: {
                          ...config.layout,
                          two_pane_after_triage: opt.value,
                        },
                      })
                    }
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        <fieldset
          className="hearth-density-fieldset hearth-section-gap"
          data-setting-id="layout-density"
        >
          <legend className="hearth-field-heading">List density</legend>
          <div className="hearth-density-options">
            {DENSITY_OPTIONS.filter((opt) =>
              LAYOUT_DENSITIES.includes(opt.id),
            ).map((option) => {
              const selected = config.layout.density === option.id;
              return (
                <label
                  key={option.id}
                  data-testid={`layout-density-${option.id}`}
                  className={`hearth-density-choice${selected ? " selected" : ""}`}
                >
                  <span
                    className={`hearth-density-preview is-${option.id}`}
                    aria-hidden="true"
                  >
                    <i />
                    <i />
                    <i />
                  </span>
                  <span className="hearth-density-meta">
                    <span className="hearth-density-title-row">
                      <input
                        type="radio"
                        name="layout-density"
                        value={option.id}
                        checked={selected}
                        onChange={() =>
                          onChange({
                            ...config,
                            layout: { ...config.layout, density: option.id },
                          })
                        }
                      />
                      <span className="hearth-density-title">{option.title}</span>
                    </span>
                    <span className="hearth-density-subtitle">
                      {option.subtitle}
                    </span>
                  </span>
                </label>
              );
            })}
          </div>
        </fieldset>

        <div
          className="hearth-section-gap"
          data-setting-id="layout-shortcuts-preset"
        >
          <div className="hearth-field-heading">Keyboard preset</div>
          <div
            role="radiogroup"
            aria-label="Keyboard shortcut preset"
            className="hearth-segmented"
            data-testid="layout-shortcut-preset-group"
          >
            {SHORTCUT_MAPS.map((mapName) => {
              const selected = config.layout.shortcut_map === mapName;
              const label = getShortcutMapMeta(mapName).label;
              return (
                <button
                  key={mapName}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  data-testid={`shortcut-preset-${mapName}`}
                  className="hearth-segmented-btn"
                  onClick={() =>
                    onChange({
                      ...config,
                      layout: {
                        ...config.layout,
                        shortcut_map: mapName,
                      },
                    })
                  }
                >
                  {label}
                </button>
              );
            })}
          </div>
          <p className="hearth-dark-email-help">{activePresetMeta.summary}</p>
        </div>

        <div className="hearth-toggle-row" data-setting-id="layout-split-inbox">
          <div>
            <div className="hearth-toggle-title">Split Inbox tabs</div>
            <div className="hearth-toggle-desc">
              Group mail into AI-classified categories in the sidebar.
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={config.layout.split_inbox}
            aria-label="Enable Split Inbox tabs"
            className={`hearth-switch ${config.layout.split_inbox ? "on" : ""}`}
            onClick={() =>
              onChange({
                ...config,
                layout: {
                  ...config.layout,
                  split_inbox: !config.layout.split_inbox,
                },
              })
            }
          />
        </div>
      </div>

      {win && (
        <div
          className="hearth-section-card"
          data-testid="windows-tray-settings-card"
          data-setting-id="layout-windows-tray"
        >
          <div className="hearth-section-head">
            <span className="hearth-section-title">Window &amp; System Tray</span>
            <span className="hearth-badge hearth-badge-neutral">Windows</span>
          </div>

          <div className="hearth-toggle-row">
            <div>
              <div className="hearth-toggle-title">
                Keep Hearth running in the tray when closed
              </div>
              <div className="hearth-toggle-desc">
                Closing the window hides Hearth Mail to the system tray so sync
                and notifications keep running. Turn off to quit when closing
                the window.
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={keepRunningInTray}
              aria-label="Keep Hearth running in the tray when closed"
              data-testid="keep-running-in-tray-switch"
              className={`hearth-switch ${keepRunningInTray ? "on" : ""}`}
              onClick={() =>
                onChange({
                  ...config,
                  window: {
                    ...config.window,
                    keep_running_in_tray: !keepRunningInTray,
                  },
                })
              }
            />
          </div>
        </div>
      )}

      <div className="hearth-section-card" data-setting-id="layout-shortcuts-ref">
        <div className="hearth-section-head">
          <span className="hearth-section-title hearth-icon-label">
            <Icon name="keyboard" size={14} />
            <span>Keyboard Shortcut Reference</span>
            <span className="hearth-badge hearth-badge-neutral">
              {activePresetMeta.label}
            </span>
          </span>
          <span className="hearth-shortcut-note">
            <span>HUD overlay</span>
            <KeyboardHint>?</KeyboardHint>
          </span>
        </div>

        <div className="hearth-shortcuts-filter-row">
          <span className="hearth-shortcuts-filter-icon" aria-hidden="true">
            <Icon name="search" size={12} />
          </span>
          <input
            type="search"
            className="hearth-input compact hearth-shortcuts-filter-input"
            data-testid="shortcuts-filter-input"
            aria-label="Filter keyboard shortcuts"
            placeholder="Filter shortcuts (e.g. snooze, archive, space)…"
            value={shortcutFilter}
            onChange={(e) => setShortcutFilter(e.target.value)}
          />
          {shortcutFilter && (
            <button
              type="button"
              className="hearth-btn small"
              onClick={() => setShortcutFilter("")}
            >
              Clear
            </button>
          )}
        </div>

        {filteredShortcutGroups.length === 0 ? (
          <div className="hearth-empty-note">
            No shortcuts matching &ldquo;{shortcutFilter.trim()}&rdquo;.
          </div>
        ) : (
          <div className="hearth-shortcut-groups">
            {filteredShortcutGroups.map((group) => (
              <div key={group.label} className="hearth-shortcut-group">
                <div className="hearth-shortcut-group-label">{group.label}</div>
                <div className="hearth-shortcut-grid">
                  {group.items.map((item) => (
                    <div key={item.action} className="hearth-shortcut-row">
                      <span className="hearth-shortcut-action">{item.action}</span>
                      <span className="hearth-shortcut-keys">
                        {item.keys.map((k) => (
                          <KeyboardHint key={k}>{k}</KeyboardHint>
                        ))}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
