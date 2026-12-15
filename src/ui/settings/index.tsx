import type { AppConfig } from "../../contracts";
import { SettingsPanel } from "./SettingsPanel";

export {
  AccountsConnectionsSettings,
  type AccountsConnectionsSettingsProps,
} from "./AccountsConnectionsSettings";

export {
  AiClassifierSettings,
  type AiClassifierSettingsProps,
  type ClassifierConnectionTestResult,
} from "./AiClassifierSettings";

export {
  AiDraftingSettings,
  type AiDraftingSettingsProps,
} from "./AiDraftingSettings";

export {
  ContactsSettings,
  DEFAULT_CONTACT_SOURCES_STATUS,
  type ContactsSettingsApi,
  type ContactsSettingsProps,
} from "./ContactsSettings";

export {
  FallbackChainEditor,
  type FallbackChainEditorProps,
  type FallbackProfileMeta,
} from "./FallbackChainEditor";

export {
  KeychainSecretControl,
  type KeychainSecretControlProps,
} from "./KeychainSecretControl";

export { LayoutSettings, type LayoutSettingsProps } from "./LayoutSettings";

export {
  NotificationsSettings,
  type NotificationsSettingsProps,
} from "./NotificationsSettings";

export {
  PrivacyControlsSettings,
  type PrivacyControlsSettingsProps,
} from "./PrivacyControlsSettings";

export {
  UpdatesSettings,
  type UpdatesSettingsProps,
} from "./UpdatesSettings";

export {
  SettingsPanel,
  type SettingsPanelProps,
  type SettingsTabId,
} from "./SettingsPanel";

export {
  DEFAULT_APP_CONFIG,
  DEFAULT_CATEGORIES,
  LAYOUT_DENSITIES,
  SHORTCUT_MAPS,
  THEME_MODES,
  addFallbackItem,
  defaultKeychainItemForProfile,
  deleteClassifierProfile,
  deleteDraftProfile,
  duplicateClassifierProfile,
  duplicateDraftProfile,
  isClassifierProfileBlockedByLocalOnly,
  isDraftProfileBlockedByLocalOnly,
  moveFallbackItem,
  nextCopyProfileId,
  normalizeProfileId,
  removeFallbackItem,
  reorderFallbackList,
  sanitizeClassifierProfile,
  sanitizeDraftProfile,
  stripSecretsFromConfig,
  upsertClassifierProfile,
  upsertDraftProfile,
  validateAppConfig,
} from "./configUtils";

export interface SettingsViewProps {
  config?: AppConfig | null;
}

/**
 * Compatibility export used by the root `App.tsx` shell.
 */
export function SettingsView({ config }: SettingsViewProps) {
  return <SettingsPanel config={config} autoSave={false} />;
}
