import { useState } from "react";
import type { Account, AppConfig, Category } from "../../contracts";
import {
  isHiddenCategory,
  isSpamCategory,
  isUpdatesSubCategory,
  resolveCategories,
  resolveUpdatesSubCategories,
} from "../inbox/inboxState";
import { Icon } from "../shared/Icon";
import { DEFAULT_APP_CONFIG, DEFAULT_CATEGORIES } from "./configUtils";
import { osName } from "../shared/platform";

export interface NotificationsSettingsProps {
  config: AppConfig;
  accounts?: readonly Account[];
  categories?: readonly Category[];
  onChange: (nextConfig: AppConfig) => void;
}

export function NotificationsSettings({
  config,
  accounts = [],
  categories,
  onChange,
}: NotificationsSettingsProps) {
  const categoryOptions = (() => {
    if (!categories || categories.length === 0) {
      return [...DEFAULT_CATEGORIES];
    }
    const clean = categories.filter(
      (c) => !isHiddenCategory(c) && !isSpamCategory(c),
    );
    const topLevel = resolveCategories(clean).map((c) => ({
      slug: c.slug,
      name: c.name,
    }));
    const subLabels = resolveUpdatesSubCategories(clean).map((c) => ({
      slug: c.slug,
      name: isUpdatesSubCategory(c) ? `Updates › ${c.name}` : c.name,
    }));
    const seen = new Set<string>();
    const combined: Array<{ slug: string; name: string }> = [];
    for (const item of [...topLevel, ...subLabels]) {
      if (!seen.has(item.slug)) {
        seen.add(item.slug);
        combined.push(item);
      }
    }
    return combined.length > 0 ? combined : [...DEFAULT_CATEGORIES];
  })();

  const [confirmReset, setConfirmReset] = useState(false);

  const selectedAccounts = config.notifications.accounts;
  const selectedCategories = config.notifications.categories;

  const summaryText = !config.notifications.enabled
    ? "Desktop notifications are paused"
    : `${selectedCategories.length} ${
        selectedCategories.length === 1 ? "category" : "categories"
      } · ${
        selectedAccounts.length === 0
          ? "All accounts"
          : `${selectedAccounts.length} ${
              selectedAccounts.length === 1 ? "account" : "accounts"
            }`
      } · ${
        config.notifications.quiet_hours.enabled
          ? `Quiet ${config.notifications.quiet_hours.start}–${config.notifications.quiet_hours.end}`
          : "Quiet hours off"
      }`;

  function setCategoriesPreset(nextCategories: string[]) {
    onChange({
      ...config,
      notifications: {
        ...config.notifications,
        categories: nextCategories,
      },
    });
  }

  function toggleCategory(slug: string) {
    const exists = selectedCategories.includes(slug);
    const nextCategories = exists
      ? selectedCategories.filter((c) => c !== slug)
      : [...selectedCategories, slug];

    onChange({
      ...config,
      notifications: {
        ...config.notifications,
        categories: nextCategories,
      },
    });
  }

  function toggleAccount(accountId: string) {
    const exists = selectedAccounts.includes(accountId);
    const nextAccounts = exists
      ? selectedAccounts.filter((id) => id !== accountId)
      : [...selectedAccounts, accountId];

    onChange({
      ...config,
      notifications: {
        ...config.notifications,
        accounts: nextAccounts,
      },
    });
  }

  return (
    <div>
      <div className="hearth-page-head">
        <div>
          <h1 className="hearth-page-h1">Notifications</h1>
          <p className="hearth-page-sub">
            Control desktop alerts per account, split-inbox category, and
            overnight quiet hours.
          </p>
        </div>
        <div className="hearth-page-actions">
          {confirmReset ? (
            <div className="hearth-reset-confirm">
              <span className="hearth-reset-confirm-label">
                Reset alerts?
              </span>
              <button
                type="button"
                className="hearth-btn small primary"
                data-testid="notifications-reset-confirm-btn"
                onClick={() => {
                  onChange({
                    ...config,
                    notifications: {
                      ...DEFAULT_APP_CONFIG.notifications,
                      quiet_hours: {
                        ...DEFAULT_APP_CONFIG.notifications.quiet_hours,
                      },
                    },
                  });
                  setConfirmReset(false);
                }}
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
              data-testid="notifications-reset-btn"
              onClick={() => setConfirmReset(true)}
            >
              <Icon name="rotateCcw" size={12} />
              <span>Reset defaults</span>
            </button>
          )}
        </div>
      </div>

      <div
        className="hearth-summary-strip hearth-section-gap"
        data-testid="notifications-summary-strip"
      >
        <Icon name="bell" size={14} />
        <span className="hearth-summary-strip-text">{summaryText}</span>
        <span
          className={`hearth-badge ${
            config.notifications.enabled ? "badge-mac" : "hearth-badge-neutral"
          }`}
        >
          {config.notifications.enabled ? "Active" : "Paused"}
        </span>
      </div>

      <div className="hearth-section-card" data-setting-id="notifications-master">
        <div className="hearth-toggle-row">
          <div>
            <div className="hearth-toggle-title">
              Enable desktop notifications
            </div>
            <div className="hearth-toggle-desc">
              Deliver quiet native {osName()} notifications for high-signal threads.
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={config.notifications.enabled}
            aria-label="Enable desktop notifications"
            className={`hearth-switch ${config.notifications.enabled ? "on" : ""}`}
            onClick={() =>
              onChange({
                ...config,
                notifications: {
                  ...config.notifications,
                  enabled: !config.notifications.enabled,
                },
              })
            }
          />
        </div>

        <div
          className="hearth-toggle-row"
          data-setting-id="notifications-verification-codes"
        >
          <div>
            <div className="hearth-toggle-title">
              Verification code alerts (1-click copy)
            </div>
            <div className="hearth-toggle-desc">
              Pop up a native {osName()} notification with a 1-click Copy button when a
              sign-in or verification code arrives — even for Security/Updates mail — without
              switching away from your current app.
            </div>
          </div>
          <button
            type="button"
            role="switch"
            disabled={!config.notifications.enabled}
            aria-checked={config.notifications.verification_codes ?? true}
            aria-label="Verification code alerts"
            data-testid="notifications-verification-codes-toggle"
            className={`hearth-switch ${
              (config.notifications.verification_codes ?? true) ? "on" : ""
            }`}
            onClick={() =>
              onChange({
                ...config,
                notifications: {
                  ...config.notifications,
                  verification_codes: !(config.notifications.verification_codes ?? true),
                },
              })
            }
          />
        </div>
      </div>

      <div
        className={`hearth-section-card${!config.notifications.enabled ? " is-muted-card" : ""}`}
        data-setting-id="notifications-categories"
      >
        <div className="hearth-section-head">
          <span className="hearth-section-title">Notify for Categories</span>
          <div className="hearth-btn-row">
            <button
              type="button"
              className="hearth-btn small"
              disabled={!config.notifications.enabled}
              data-testid="notifications-preset-recommended"
              onClick={() => setCategoriesPreset(["primary", "needs-reply"])}
            >
              Recommended
            </button>
            <button
              type="button"
              className="hearth-btn small"
              disabled={!config.notifications.enabled}
              data-testid="notifications-preset-all"
              onClick={() =>
                setCategoriesPreset(categoryOptions.map((c) => c.slug))
              }
            >
              All
            </button>
            <button
              type="button"
              className="hearth-btn small"
              disabled={!config.notifications.enabled}
              data-testid="notifications-preset-none"
              onClick={() => setCategoriesPreset([])}
            >
              None
            </button>
            <span className="hearth-section-meta">
              {selectedCategories.length} selected
            </span>
          </div>
        </div>

        <div className="hearth-checkbox-grid">
          {categoryOptions.map((cat) => {
            const checked = selectedCategories.includes(cat.slug);
            return (
              <label key={cat.slug} className="hearth-checkbox-item">
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={!config.notifications.enabled}
                  onChange={() => toggleCategory(cat.slug)}
                />
                <span>{cat.name}</span>
                <span className="hearth-mono hearth-checkbox-slug">
                  {cat.slug}
                </span>
              </label>
            );
          })}
        </div>
      </div>

      <div
        className={`hearth-section-card${!config.notifications.enabled ? " is-muted-card" : ""}`}
        data-setting-id="notifications-accounts"
      >
        <div className="hearth-section-head">
          <span className="hearth-section-title">Notify for Accounts</span>
          <div className="hearth-btn-row">
            {selectedAccounts.length > 0 && (
              <button
                type="button"
                className="hearth-btn small"
                disabled={!config.notifications.enabled}
                onClick={() =>
                  onChange({
                    ...config,
                    notifications: {
                      ...config.notifications,
                      accounts: [],
                    },
                  })
                }
              >
                All accounts
              </button>
            )}
            <span className="hearth-section-meta">
              {selectedAccounts.length === 0
                ? "All connected accounts"
                : `${selectedAccounts.length} account(s) selected`}
            </span>
          </div>
        </div>

        {accounts.length === 0 ? (
          <div className="hearth-empty-note">
            No accounts connected yet. When empty, notifications apply to all
            connected accounts.
          </div>
        ) : (
          <div className="hearth-checkbox-grid">
            {accounts.map((acct) => {
              const checked = selectedAccounts.includes(acct.id);
              return (
                <label key={acct.id} className="hearth-checkbox-item">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={!config.notifications.enabled}
                    onChange={() => toggleAccount(acct.id)}
                  />
                  <span>{acct.display_name || acct.email}</span>
                </label>
              );
            })}
          </div>
        )}
      </div>

      <div
        className={`hearth-section-card${!config.notifications.enabled ? " is-muted-card" : ""}`}
        data-setting-id="notifications-quiet-hours"
      >
        <div className="hearth-section-head hearth-section-gap-sm">
          <span className="hearth-section-title">Quiet Hours</span>
          <span className="hearth-badge hearth-badge-neutral hearth-tabular">
            {config.notifications.quiet_hours.enabled
              ? `${config.notifications.quiet_hours.start} – ${config.notifications.quiet_hours.end}`
              : "Off"}
          </span>
        </div>

        <div className="hearth-toggle-row hearth-section-gap-sm">
          <div>
            <div className="hearth-toggle-title">Suppress alerts overnight</div>
            <div className="hearth-toggle-desc">
              Silence desktop notifications during quiet hours while background
              mail sync continues.
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={config.notifications.quiet_hours.enabled}
            aria-label="Enable quiet hours"
            className={`hearth-switch ${
              config.notifications.quiet_hours.enabled ? "on" : ""
            }`}
            onClick={() =>
              onChange({
                ...config,
                notifications: {
                  ...config.notifications,
                  quiet_hours: {
                    ...config.notifications.quiet_hours,
                    enabled: !config.notifications.quiet_hours.enabled,
                  },
                },
              })
            }
          />
        </div>

        <div className="hearth-config-grid">
          <div className="hearth-config-field">
            <label
              htmlFor="quiet-hours-start"
              className="hearth-config-field-label"
            >
              Start time
            </label>
            <input
              id="quiet-hours-start"
              type="time"
              className="hearth-input hearth-tabular"
              disabled={!config.notifications.quiet_hours.enabled}
              value={config.notifications.quiet_hours.start}
              onChange={(e) =>
                onChange({
                  ...config,
                  notifications: {
                    ...config.notifications,
                    quiet_hours: {
                      ...config.notifications.quiet_hours,
                      start: e.target.value,
                    },
                  },
                })
              }
            />
          </div>

          <div className="hearth-config-field">
            <label
              htmlFor="quiet-hours-end"
              className="hearth-config-field-label"
            >
              End time
            </label>
            <input
              id="quiet-hours-end"
              type="time"
              className="hearth-input hearth-tabular"
              disabled={!config.notifications.quiet_hours.enabled}
              value={config.notifications.quiet_hours.end}
              onChange={(e) =>
                onChange({
                  ...config,
                  notifications: {
                    ...config.notifications,
                    quiet_hours: {
                      ...config.notifications.quiet_hours,
                      end: e.target.value,
                    },
                  },
                })
              }
            />
          </div>
        </div>
      </div>
    </div>
  );
}
