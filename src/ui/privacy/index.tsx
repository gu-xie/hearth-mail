import type { NetworkLogEntry, PrivacyBadge } from "../../contracts";

export interface PrivacyViewProps {
  badge?: PrivacyBadge | null;
  entries?: NetworkLogEntry[];
}

export function PrivacyView({ badge, entries = [] }: PrivacyViewProps) {
  return (
    <section aria-label="Privacy and Network Log">
      <h2>Privacy &amp; Network Log (Phase 1E)</h2>
      <p>
        Badge: {badge ? badge.label : "Stays on this Mac"} ({entries.length}{" "}
        logged requests)
      </p>
    </section>
  );
}
