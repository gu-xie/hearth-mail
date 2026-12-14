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
  const icon = resolved.scope === "external_host" ? "▲" : "●";

  return (
    <span
      className={`badge ${resolved.className}`}
      data-privacy-scope={resolved.scope}
    >
      <span aria-hidden="true">{icon}</span>
      <span>{resolved.label}</span>
    </span>
  );
}
