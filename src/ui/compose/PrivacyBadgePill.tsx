import { Icon } from "../shared/Icon";
import type { PrivacyBadge } from "../../contracts/types";
import { resolvePrivacyBadge } from "./helpers";

export interface PrivacyBadgePillProps {
  badge?: PrivacyBadge | null;
  leavesDevice?: boolean;
}

export function PrivacyBadgePill({
  badge,
  leavesDevice,
}: PrivacyBadgePillProps) {
  const resolved = resolvePrivacyBadge(badge, leavesDevice);
  const icon =
    resolved.scope === "external_host"
      ? "warning"
      : resolved.scope === "on_this_mac"
        ? "lock"
        : "server";

  return (
    <span
      className={`badge ${resolved.className}`}
      data-privacy-scope={resolved.scope}
    >
      <Icon name={icon} />
      <span>{resolved.label}</span>
    </span>
  );
}
