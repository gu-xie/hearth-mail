import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import {
  enterKeyLabel,
  formatShortcut,
  isWindows,
  osName,
} from "../shared/platform";
import type { AppConfig, LayoutDensity, ThemeMode } from "../../contracts";
import {
  LAYOUT_DENSITIES,
  SHORTCUT_MAPS,
  THEME_MODES,
  resolveKeepRunningInTray,
} from "./configUtils";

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
        { action: "Open / Focus thread", keys: [enterKeyLabel()] },
        { action: "Scroll thread reader", keys: ["Space", "Shift+Space"] },
        { action: "Inbox tabs (Primary–Updates) / All", keys: ["1–4", "0"] },
        { action: "Needs Reply / Forums / Spam", keys: ["5", "6", "9"] },
        {
          action: "Updates sub-labels",
          keys: ["[", "]", win ? "Alt+0–4" : "⌥0–⌥4"],
        },
        { action: "Previous / Next category", keys: ["←", "→"] },
        { action: "All Accounts (Unified Inbox)", keys: ["Ctrl+0"] },
        { action: "Switch Account (1st–9th)", keys: ["Ctrl+1–9"] },
      ],
    },
    {
      label: "Triage & Selection",
      items: [
        { action: "Multi-select thread", keys: ["X"] },
        { action: "Range select threads", keys: ["Shift+J", "Shift+K"] },
        { action: archiveLabel, keys: ["E", "Z"] },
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
  const themeOptions = getThemeOptions();
  const shortcutGroups = getShortcutGroups(config.layout.shortcut_map);

  return (
    <div>
      <h1 className="hearth-page-h1">Appearance &amp; Shortcuts</h1>
      <p className="hearth-page-sub">
        Smoked Glass &amp; Graphite in dark mode, Frosted Glass &amp; Mist Grey
        in light mode. Tune inbox density and zero-mouse shortcuts below.
      </p>

      <fieldset className="hearth-section-card hearth-theme-fieldset">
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

      <div className="hearth-section-card">
        <div className="hearth-section-head">
          <span className="hearth-section-title">Inbox Layout</span>
          <span className="hearth-badge hearth-badge-neutral hearth-mono">
            [layout]
          </span>
        </div>

        <div className="hearth-config-grid hearth-section-gap">
          <div className="hearth-config-field">
            <label
              htmlFor="layout-density-select"
              className="hearth-config-field-label"
            >
              density
            </label>
            <select
              id="layout-density-select"
              className="hearth-select"
              value={config.layout.density}
              onChange={(e) =>
                onChange({
                  ...config,
                  layout: {
                    ...config.layout,
                    density: e.target.value as LayoutDensity,
                  },
                })
              }
            >
              {LAYOUT_DENSITIES.map((d) => (
                <option key={d} value={d}>
                  {d === "compact"
                    ? "Compact (High-density)"
                    : d === "comfortable"
                      ? "Comfortable (3-line scan)"
                      : "Spacious"}
                </option>
              ))}
            </select>
          </div>

          <div className="hearth-config-field">
            <label
              htmlFor="layout-shortcut-map-select"
              className="hearth-config-field-label"
            >
              shortcut_map
            </label>
            <select
              id="layout-shortcut-map-select"
              className="hearth-select"
              value={config.layout.shortcut_map}
              onChange={(e) =>
                onChange({
                  ...config,
                  layout: {
                    ...config.layout,
                    shortcut_map: e.target.value,
                  },
                })
              }
            >
              {SHORTCUT_MAPS.map((mapName) => (
                <option key={mapName} value={mapName}>
                  {mapName}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="hearth-toggle-row">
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
        >
          <div className="hearth-section-head">
            <span className="hearth-section-title">Window &amp; System Tray</span>
            <span className="hearth-badge hearth-badge-neutral hearth-mono">
              [window]
            </span>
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

      <div className="hearth-section-card">
        <div className="hearth-section-head">
          <span className="hearth-section-title hearth-icon-label">
            <Icon name="keyboard" size={14} />
            <span>
              Keyboard Shortcut Reference (
              <code className="hearth-mono">
                shortcut_map = &quot;{config.layout.shortcut_map}&quot;
              </code>
              )
            </span>
          </span>
          <span className="hearth-shortcut-note">
            <span>HUD overlay</span>
            <KeyboardHint>?</KeyboardHint>
          </span>
        </div>

        <div className="hearth-shortcut-groups">
          {shortcutGroups.map((group) => (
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
      </div>
    </div>
  );
}
