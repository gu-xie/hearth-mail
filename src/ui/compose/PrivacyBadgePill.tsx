import { Icon } from "../shared/Icon";
import type { PrivacyBadge } from "../../contracts/types";
import { isDefaultJevHost } from "../privacy/privacyBadge";
import { resolvePrivacyBadge } from "./helpers";

export interface PrivacyBadgePillProps {
  badge?: PrivacyBadge | null;
  leavesDevice?: boolean;
  detail?: string | null;
}

export function PrivacyBadgePill({
  badge,
  leavesDevice,
  detail,
}: PrivacyBadgePillProps) {
  const isJevDefault = isDefaultJevHost(badge?.host);
  const resolved = resolvePrivacyBadge(badge, leavesDevice);
  const icon = isJevDefault
    ? "check"
    : resolved.scope === "external_host"
      ? "warning"
      : resolved.scope === "on_this_mac"
        ? "lock"
        : "server";

  const hostDetail =
    badge?.host && !resolved.label.includes(badge.host) ? badge.host : null;
  const metaDetail = detail?.trim() || hostDetail;
  const tooltip = badge?.host
    ? `${resolved.label} (${badge.host})`
    : resolved.label;

  return (
    <span
      className={`badge privacy-pill ${resolved.className}`}
      data-privacy-scope={resolved.scope}
      data-jev-default={isJevDefault ? "true" : undefined}
      title={tooltip}
    >
      <Icon name={icon} size={14} />
      <span className="privacy-pill-label">{resolved.label}</span>
      {metaDetail && (
        <span className="privacy-pill-detail tabular">{metaDetail}</span>
      )}
    </span>
  );
}
