import { useEffect, useState } from "react";
import { hearthApi, type PrivacyBadge as PrivacyBadgeType } from "../../contracts";
import { safeClassifyEndpointPrivacy } from "./privacyBadge";

export interface PrivacyBadgeProps {
  badge: PrivacyBadgeType;
  className?: string;
}

function ScopeIcon({ scope }: { scope: PrivacyBadgeType["scope"] }) {
  if (scope === "on_this_mac") {
    return (
      <svg
        width="11"
        height="11"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
      >
        <rect
          x="3.2"
          y="7"
          width="9.6"
          height="6.8"
          rx="1.6"
          stroke="currentColor"
          strokeWidth="1.5"
        />
        <path
          d="M5.2 7V5a2.8 2.8 0 0 1 5.6 0v2"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  if (scope === "on_your_network") {
    return (
      <svg
        width="11"
        height="11"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
      >
        <rect
          x="2"
          y="3"
          width="12"
          height="4"
          rx="1.2"
          stroke="currentColor"
          strokeWidth="1.4"
        />
        <rect
          x="2"
          y="9"
          width="12"
          height="4"
          rx="1.2"
          stroke="currentColor"
          strokeWidth="1.4"
        />
        <circle cx="4.5" cy="5" r="0.8" fill="currentColor" />
        <circle cx="4.5" cy="11" r="0.8" fill="currentColor" />
      </svg>
    );
  }
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M8 2.2 14 13H2L8 2.2Z"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
      <path
        d="M8 6.3v3.3"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
      <circle cx="8" cy="11.4" r="0.75" fill="currentColor" />
    </svg>
  );
}

export function badgeClassForScope(
  scope: PrivacyBadgeType["scope"],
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
  const scopeClass = badgeClassForScope(badge.scope);
  const title = badge.leaves_device
    ? `Host: ${badge.host} — Email data leaves this Mac (${badge.is_cloud ? "external cloud" : "local network"})`
    : `Host: ${badge.host} — Email data stays strictly on this Mac`;

  return (
    <span
      className={`hearth-badge ${scopeClass} ${className}`.trim()}
      data-scope={badge.scope}
      title={title}
    >
      <ScopeIcon scope={badge.scope} />
      <span>{badge.label}</span>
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
