export { AboutDialog, type AboutDialogProps } from "./AboutDialog";
export {
  MoveToApplicationsPill,
  moveToApplicationsLabel,
  type MoveToApplicationsPillProps,
} from "./MoveToApplicationsPill";
export {
  ReleaseNotes,
  SafeReleaseNotesMarkdown,
  useReleaseNotes,
  type ReleaseNotesFetcher,
  type ReleaseNotesProps,
  type SafeReleaseNotesMarkdownProps,
  type UseReleaseNotesOptions,
  type UseReleaseNotesState,
} from "./ReleaseNotes";
export {
  SidebarUpdateButton,
  type SidebarUpdateButtonProps,
} from "./SidebarUpdateButton";
export { UpdatePill, type UpdatePillProps } from "./UpdatePill";
export { UpdateSheet, type UpdateSheetProps } from "./UpdateSheet";
export { WhatsNewSheet, type WhatsNewSheetProps } from "./WhatsNewSheet";
export {
  useInstallLocation,
  type InstallLocationController,
} from "./useInstallLocation";
export { useUpdater, type UpdaterController } from "./useUpdater";
export {
  IGNORED_UPDATE_STORAGE_KEY,
  RELEASES_API_ENDPOINT,
  RELEASES_PAGE_BASE,
  UPDATE_ENDPOINT,
  autoCheckEnabled,
  compareSemver,
  describeUpdateStatus,
  formatReleaseDate,
  formatVersion,
  isHearthReleasesUrl,
  isSafeHttpUrl,
  isUpdateAlertIgnored,
  mightHaveSkippedVersions,
  normalizeVersion,
  openReleaseNotesLink,
  parseSemver,
  readIgnoredUpdateVersion,
  releaseTagUrl,
  shouldShowUpdateAlert,
  shouldShowUpdatePill,
  trimReleaseNotesFooter,
  updateChecksAllowed,
  updatePillLabel,
  writeIgnoredUpdateVersion,
  type IgnoredUpdateStorage,
  type ParsedSemver,
  type ReleaseNotesLinkHandlers,
} from "./updateUtils";
export {
  defaultWhatsNewStorage,
  evaluateWhatsNewOnLaunch,
  useWhatsNew,
  type UseWhatsNewOptions,
  type WhatsNewLaunchDecision,
  type WhatsNewSheetRequest,
  type WhatsNewStorage,
} from "./whatsNewState";
