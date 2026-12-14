import { KeyboardHint } from "../shared/KeyboardHint";
import type {
  AppConfig,
  ColorPalette,
  LayoutDensity,
  ThemeMode,
} from "../../contracts";
import {
  LAYOUT_DENSITIES,
  SHORTCUT_MAPS,
  THEME_MODES,
} from "./configUtils";

const palettes = [
  { id: "hearth", name: "Hearth" },
  { id: "pine", name: "Deep Pine" },
  { id: "indigo", name: "Classic Indigo" },
] as const satisfies ReadonlyArray<{ id: ColorPalette; name: string }>;

export interface LayoutSettingsProps {
  config: AppConfig;
  onChange: (nextConfig: AppConfig) => void;
}

interface ShortcutItem {
  action: string;
  keys: string[];
}

function getShortcutItems(shortcutMap: string): ShortcutItem[] {
  const base: ShortcutItem[] = [
    { action: "Next / Previous thread", keys: ["J", "K"] },
    { action: "Open / Focus thread", keys: ["↵"] },
    { action: "Archive / Instant Undo", keys: ["E", "Z"] },
    { action: "Star / Mark Unread", keys: ["S", "U"] },
    { action: "Reply with AI Review", keys: ["R"] },
    { action: "Compose / Explicit Send", keys: ["C", "⌘↵"] },
    { action: "Split Inbox Categories", keys: ["1–9", "0"] },
    { action: "All Accounts (Unified Inbox)", keys: ["Ctrl+0"] },
    { action: "Switch Account (1st–9th)", keys: ["Ctrl+1–9"] },
    { action: "Command Palette", keys: ["⌘K", "/"] },
    { action: "Sync Now / Force Refresh", keys: ["⌘R"] },
    { action: "Zoom In / Out / Reset", keys: ["⌘+", "⌘-", "⌘0"] },
    { action: "Toggle Light/Dark & Settings", keys: ["L", "⌘,"] },
  ];

  if (shortcutMap === "superhuman") {
    return base.map((item) => {
      if (item.action === "Archive / Instant Undo") {
        return { action: "Done (Archive) / Undo", keys: ["E", "Z"] };
      }
      if (item.action === "Command Palette") {
        return { action: "Superhuman Command", keys: ["⌘K"] };
      }
      return item;
    });
  }

  if (shortcutMap === "gmail") {
    return base.map((item) => {
      if (item.action === "Archive / Instant Undo") {
        return { action: "Archive / Undo", keys: ["E", "Z"] };
      }
      if (item.action === "Star / Mark Unread") {
        return { action: "Star / Mark Unread", keys: ["S", "Shift+U"] };
      }
      return item;
    });
  }

  return base;
}

export function LayoutSettings({ config, onChange }: LayoutSettingsProps) {
  const shortcuts = getShortcutItems(config.layout.shortcut_map);

  return (
    <div>
      <h1 className="hearth-page-h1">Layout &amp; Shortcuts</h1>
      <p className="hearth-page-sub">
        Choose a color palette and appearance independently. Each palette has
        a light and dark version.
      </p>

      <fieldset className="hearth-section-card palette-picker">
        <legend>Color palette</legend>
        <div className="palette-options">
          {palettes.map(({ id, name }) => (
            <label key={id} className="palette-choice">
              <span className="palette-preview" aria-hidden="true">
                {(["light", "dark"] as const).map((mode) => (
                  <span key={mode} data-palette={id} data-theme={mode}>
                    <i />
                    <i />
                    <i />
                  </span>
                ))}
              </span>
              <span className="palette-name">
                <input
                  type="radio"
                  name="color-palette"
                  value={id}
                  checked={(config.layout.palette ?? "indigo") === id}
                  onChange={() => onChange({
                    ...config,
                    layout: { ...config.layout, palette: id },
                  })}
                />
                {name}
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      <div className="hearth-section-card">
        <div className="hearth-config-grid" style={{ marginBottom: "var(--space-3)" }}>
          <div className="hearth-config-field">
            <label
              htmlFor="layout-theme-select"
              className="hearth-config-field-label"
            >
              Appearance
            </label>
            <select
              id="layout-theme-select"
              className="hearth-select"
              value={config.layout.theme}
              onChange={(e) =>
                onChange({
                  ...config,
                  layout: {
                    ...config.layout,
                    theme: e.target.value as ThemeMode,
                  },
                })
              }
            >
              {THEME_MODES.map((mode) => (
                <option key={mode} value={mode}>
                  {mode === "system"
                    ? "System (Follow macOS)"
                    : mode === "dark"
                      ? "Dark"
                      : "Light"}
                </option>
              ))}
            </select>
          </div>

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

          <div
            className="hearth-config-field"
            style={{ gridColumn: "1 / -1" }}
          >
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
              Display AI-classified category tabs across the top of the thread
              list.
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

      <div className="hearth-section-card">
        <div className="hearth-section-head">
          <span className="hearth-section-title">
            Keyboard Shortcut Reference (
            <code className="hearth-mono">
              shortcut_map = "{config.layout.shortcut_map}"
            </code>
            )
          </span>
        </div>

        <div className="hearth-shortcut-grid">
          {shortcuts.map((item) => (
            <div key={item.action} className="hearth-shortcut-row">
              <span>{item.action}</span>
              <span style={{ display: "inline-flex", gap: "var(--space-1)" }}>
                {item.keys.map((k) => (
                  <KeyboardHint key={k}>{k}</KeyboardHint>
                ))}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
