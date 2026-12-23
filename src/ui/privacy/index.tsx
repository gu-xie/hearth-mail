import type { NetworkLogEntry, PrivacyBadge as PrivacyBadgeType } from "../../contracts";
import { NetworkLogView } from "./NetworkLogView";
import { PrivacyBadge } from "./PrivacyBadge.tsx";

export {
  DEFAULT_JEV_BASE_URL,
  GOOGLE_LIMITED_USE_POLICY_URL,
  PRIVACY_POLICY_URL,
  classifyEndpointPrivacy,
  classifyHostPrivacy,
  classifyNetworkEntryPrivacy,
  cloudProviderDisplayName,
  extractNetworkEntryHost,
  getClassifierProfileEffectiveUrl,
  getClassifierProfilePrivacyBadge,
  getDraftProfilePrivacyBadge,
  isLanHost,
  isLoopbackHost,
  networkEntryUsesPrivacyBadge,
  offlinePrivacyBadge,
  openExternalPolicyUrl,
  openGoogleLimitedUsePolicy,
  openPrivacyPolicy,
  privacyScopeShortLabel,
  safeClassifyEndpointPrivacy,
} from "./privacyBadge";

export {
  NETWORK_LOG_PURPOSES,
  filterNetworkLog,
  formatByteCount,
  formatLatencyMs,
  formatNetworkTimestamp,
  formatPurposeDisplayName,
  formatPurposeLabel,
  groupNetworkLogByDestination,
  isEntryRepair,
  isEntryRetried,
  isEntryThrottled,
  mergeNetworkLogEntry,
  summarizeNetworkLog,
  summarizeQuotaAndRepair,
  summarizeTrafficDistribution,
  type DestinationSummary,
  type NetworkEventFilter,
  type NetworkLogFilterOptions,
  type NetworkLogSummary,
  type NetworkPurposeFilter,
  type NetworkQuotaRepairSummary,
  type NetworkScopeFilter,
  type NetworkTrafficDistribution,
} from "./networkLogUtils";

export {
  PrivacyBadge,
  UrlPrivacyBadge,
  badgeClassForScope,
  type PrivacyBadgeProps,
  type UrlPrivacyBadgeProps,
} from "./PrivacyBadge.tsx";

export { NetworkLogView, type NetworkLogViewProps } from "./NetworkLogView";
export {
  DEFAULT_MIGRATION_DELAY_MS,
  DEFAULT_MIGRATION_MESSAGE,
  StorageMigrationOverlay,
  type StorageMigrationOverlayProps,
} from "./StorageMigrationOverlay";
export {
  StorageRecoveryScreen,
  type StorageRecoveryScreenProps,
  type StorageUnlockFailureReason,
} from "./StorageRecoveryScreen";

export interface PrivacyViewProps {
  badge?: PrivacyBadgeType | null;
  entries?: NetworkLogEntry[];
}

/**
 * Compatibility export used by the root `App.tsx` shell and standalone embedding.
 */
export function PrivacyView({ badge, entries = [] }: PrivacyViewProps) {
  return (
    <section aria-label="Privacy and Network Log">
      {badge && (
        <div style={{ marginBottom: "var(--space-2)" }}>
          <PrivacyBadge badge={badge} />
        </div>
      )}
      <NetworkLogView entries={entries} autoSync={false} />
    </section>
  );
}
