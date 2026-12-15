import type { Account, AppConfig, Category } from "../../contracts";
import {
  isHiddenCategory,
  isSpamCategory,
  isUpdatesSubCategory,
  resolveCategories,
  resolveUpdatesSubCategories,
} from "../inbox/inboxState";
import { DEFAULT_CATEGORIES } from "./configUtils";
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

  const selectedAccounts = config.notifications.accounts;
  const selectedCategories = config.notifications.categories;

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
      <h1 className="hearth-page-h1">Notifications</h1>
      <p className="hearth-page-sub">
        Control desktop alerts per account, split-inbox category, and overnight
        quiet hours. Mirrors <code className="hearth-mono">[notifications]</code>{" "}
        in <code className="hearth-mono">config.toml</code>.
      </p>

      <div className="hearth-section-card">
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
      </div>

      <div className="hearth-section-card">
        <div className="hearth-section-head">
          <span className="hearth-section-title">Notify for Categories</span>
          <span className="hearth-section-meta">
            {selectedCategories.length} selected
          </span>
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

      <div className="hearth-section-card">
        <div className="hearth-section-head">
          <span className="hearth-section-title">Notify for Accounts</span>
          <span className="hearth-section-meta">
            {selectedAccounts.length === 0
              ? "All connected accounts"
              : `${selectedAccounts.length} account(s) selected`}
          </span>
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

      <div className="hearth-section-card">
        <div className="hearth-toggle-row hearth-section-gap-sm">
          <div>
            <div className="hearth-toggle-title">Quiet Hours</div>
            <div className="hearth-toggle-desc">
              Suppress desktop notifications overnight while background mail sync
              continues.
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
              quiet_hours.start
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
              quiet_hours.end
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
