import { Icon } from "../shared/Icon";
import { useEffect, useState } from "react";
import { hearthApi, type PrivacyBadge as PrivacyBadgeType } from "../../contracts";
import { isDefaultJevHost, safeClassifyEndpointPrivacy } from "./privacyBadge";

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
  host?: string | null,
): string {
  if (scope === "external_host" && isDefaultJevHost(host)) {
    return "badge-mac";
  }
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
  const isJevDefault = isDefaultJevHost(badge.host);
  const scopeClass = badgeClassForScope(badge.scope, badge.host);
  const displayLabel =
    isJevDefault && badge.label.startsWith("Sends email text to ")
      ? "Jev Cloud"
      : badge.label;
  const iconName = isJevDefault ? "check" : scopeIcons[badge.scope];
  const title = isJevDefault
    ? `Host: ${badge.host} — Default Jev Cloud sorting`
    : badge.leaves_device
      ? `Host: ${badge.host} — Email data leaves this Mac (${badge.is_cloud ? "external cloud" : "local network"})`
      : `Host: ${badge.host} — Email data stays strictly on this Mac`;

  return (
    <span
      className={`hearth-badge ${scopeClass} ${className}`.trim()}
      data-scope={badge.scope}
      data-jev-default={isJevDefault ? "true" : undefined}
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
