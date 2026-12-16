import { KeyboardHint } from "../shared/KeyboardHint";
import { useState } from "react";
import type { Account, PrivacyBadge } from "../../contracts/types";
import { ComposeModal } from "./ComposeModal";
import "./compose.css";

export interface ComposeViewProps {
  accountId?: string | null;
  accounts?: Account[];
  privacyBadge?: PrivacyBadge | null;
}

export function ComposeView({
  accountId,
  accounts = [],
  privacyBadge = null,
}: ComposeViewProps) {
  const [modalOpen, setModalOpen] = useState(false);

  return (
    <section
      className="hearth-compose-root compose-shell"
      aria-label="Compose"
    >
      <div className="compose-shell-row">
        <div>
          <h2 className="compose-shell-title">
            Compose &amp; AI Drafting
          </h2>
          <p className="compose-shell-subtitle">
            Account: <span className="type-mono">{accountId ?? "none"}</span>
          </p>
        </div>
        <button
          type="button"
          className="btn-triage primary"
          onClick={() => setModalOpen(true)}
        >
          Compose <KeyboardHint>C</KeyboardHint>
        </button>
      </div>

      <ComposeModal
        isOpen={modalOpen}
        accounts={accounts}
        initialAccountId={accountId ?? null}
        privacyBadge={privacyBadge}
        onClose={() => setModalOpen(false)}
        onSent={() => setModalOpen(false)}
      />
    </section>
  );
}

export {
  ComposeModal,
  getComposeModalEditorHandle,
  type ComposeModalProps,
} from "./ComposeModal";
export {
  ReplyDraftCard,
  getReplyDraftEditorHandle,
  type ReplyDraftCardProps,
  type ReplyDraftState,
} from "./ReplyDraftCard";
export {
  RichTextEditor,
  type RichTextEditorProps,
  type RichTextEditorHandle,
  type RichTextEditorChange,
} from "./RichTextEditor";
export {
  FormatToolbar,
  type FormatToolbarProps,
  FORMAT_TOOLBAR_VISIBLE_KEY,
  readFormatToolbarVisible,
  writeFormatToolbarVisible,
} from "./FormatToolbar";
export {
  RecipientAutocompleteInput,
  type RecipientAutocompleteInputProps,
} from "./RecipientAutocompleteInput";
export {
  PrivacyBadgePill,
  type PrivacyBadgePillProps,
} from "./PrivacyBadgePill";
export * from "./aiStatus";
export {
  BLOCKED_EXECUTABLE_EXTENSIONS,
  BLOCKED_TYPE_TOOLTIP_GMAIL,
  BLOCKED_TYPE_TOOLTIP_IMAP,
  INLINE_ELIGIBLE_IMAGE_EXTENSIONS,
  INLINE_ELIGIBLE_IMAGE_MIMES,
  INLINE_IMAGE_PICKER_ACCEPT,
  TOAST_FOLDER_NOT_SUPPORTED,
  TOAST_REMOTE_IMAGE_BLOCKED,
  TOAST_TOO_MANY_ITEMS,
  TOAST_UNSUPPORTED_INLINE_IMAGE,
  UNSUPPORTED_INLINE_IMAGE_EXTENSIONS,
  defaultAltTextFromFilename,
  draftAttachmentItemToMeta,
  estimateMessageEncodedBytes,
  estimatePartEncodedBytes,
  extractBasename,
  extractFileExtension,
  formatAttachmentErrorLabel,
  formatAttachmentTotalLine,
  formatEncodedSizeMb,
  formatOverLimitBanner,
  getBlockedTypeTooltip,
  inferMimeTypeFromFilename,
  isBlockedFilename,
  isInlineEligibleImage,
  isPreviewableInLightbox,
  isRasterImageFile,
  isRetryableAttachmentError,
  isUnsupportedInlineImage,
  isValidDraftAttachmentMeta,
  middleTruncateFilename,
  rewriteCidImagesToDraftAttrs,
  sanitizeDraftAttachmentMeta,
  utf8ByteLength,
  type DraftAttachmentApi,
  type DraftAttachmentEntry,
  type DraftAttachmentMeta,
  type DraftAttachmentStatus,
  type ForwardInlineImageState,
  type InlineImageNodeAttrs,
  type InlineImageSizePreset,
} from "./attachmentTypes";
export * from "./AttachmentChipStrip";
export * from "./useDraftAttachments";
export * from "./signatureStore";
export * from "./composeHtml";
export * from "./helpers";
export * from "./sendLaterTime";
export { SendLaterMenu, type SendLaterMenuProps } from "./SendLaterMenu";
export {
  DraftSyncDisclosureModal,
  type DraftSyncDisclosureModalProps,
} from "./DraftSyncDisclosureModal";
