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
export * from "./signatureStore";
export * from "./composeHtml";
export * from "./helpers";
