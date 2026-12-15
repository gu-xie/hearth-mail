import { Icon } from "../shared/Icon";
import { deviceNoun, staysOnDeviceLabel } from "../shared/platform";
import { useEffect, useState } from "react";
import { hearthApi, type PrivacyBadge as PrivacyBadgeType } from "../../contracts";
import { safeClassifyEndpointPrivacy } from "./privacyBadge";

export interface PrivacyBadgeProps {
  badge: PrivacyBadgeType;
  className?: string;
}

const scopeIcons = {
  on_this_mac: "lock",
  on_your_network: "server",
  external_host: "warning",
} as const;

export function badgeClassForScope(
  scope: PrivacyBadgeType["scope"],
  _host?: string | null,
): string {
  switch (scope) {
    case "on_this_mac":
      return "badge-mac";
    case "on_your_network":
      return "badge-lan";
    case "external_host":
      return "badge-cloud";
  }
}

export function PrivacyBadge({ badge, className = "" }: PrivacyBadgeProps) {
  const scopeClass = badgeClassForScope(badge.scope, badge.host);
  const iconName = scopeIcons[badge.scope];
  const device = deviceNoun();
  const displayLabel =
    badge.scope === "on_this_mac" && badge.label === "Stays on this Mac"
      ? staysOnDeviceLabel()
      : badge.label;
  const title = badge.leaves_device
    ? `Host: ${badge.host} — Email data leaves this ${device} (${badge.is_cloud ? "external cloud" : "local network"})`
    : `Host: ${badge.host} — Email data stays strictly on this ${device}`;

  return (
    <span
      className={`hearth-badge ${scopeClass} ${className}`.trim()}
      data-scope={badge.scope}
      title={title}
    >
      <Icon name={iconName} size={14} />
      <span>{displayLabel}</span>
    </span>
  );
}

export interface UrlPrivacyBadgeProps {
  url?: string | null;
  fallbackLabel?: string;
}

/**
 * Computes privacy badge strictly from URL using client preview + `hearthApi.getPrivacyBadge(url)`
 * verification when Tauri runtime is available. Never user-selectable.
 */
export function UrlPrivacyBadge({
  url,
  fallbackLabel = "Enter a valid URL to compute privacy badge",
}: UrlPrivacyBadgeProps) {
  const localPreview = safeClassifyEndpointPrivacy(url);
  const [backendBadge, setBackendBadge] = useState<PrivacyBadgeType | null>(
    null,
  );

  useEffect(() => {
    const trimmed = url?.trim();
    if (!trimmed || !localPreview) {
      setBackendBadge(null);
      return;
    }
    let cancelled = false;
    setBackendBadge(null);

    if (
      typeof window !== "undefined" &&
      "__TAURI_INTERNALS__" in window
    ) {
      hearthApi
        .getPrivacyBadge(trimmed)
        .then((resolved) => {
          if (!cancelled) {
            setBackendBadge(resolved);
          }
        })
        .catch(() => {
          // Fall back cleanly to local deterministic preview
        });
    }

    return () => {
      cancelled = true;
    };
  }, [url, localPreview?.host, localPreview?.scope]);

  const effective = backendBadge ?? localPreview;
  if (!effective) {
    return (
      <span className="hearth-badge hearth-badge-neutral">{fallbackLabel}</span>
    );
  }
  return <PrivacyBadge badge={effective} />;
}
