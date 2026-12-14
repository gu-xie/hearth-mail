import { useState } from "react";
import type { Account, PrivacyBadge } from "../../contracts/types";
import { ComposeModal } from "./ComposeModal";
import { AI_DRAFT_REVIEW_BANNER } from "./helpers";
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
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "10px",
        }}
      >
        <div>
          <h2 style={{ margin: 0, fontSize: "14px", fontWeight: 600 }}>
            Compose &amp; AI Drafting
          </h2>
          <p
            style={{
              margin: "2px 0 0",
              fontSize: "12px",
              color: "var(--text-secondary)",
            }}
          >
            Account: {accountId ?? "none"} — {AI_DRAFT_REVIEW_BANNER}
          </p>
        </div>
        <button
          type="button"
          className="btn-triage primary"
          onClick={() => setModalOpen(true)}
        >
          Compose <span className="kbd">C</span>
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

export { ComposeModal, type ComposeModalProps } from "./ComposeModal";
export { ReplyDraftCard, type ReplyDraftCardProps } from "./ReplyDraftCard";
export {
  PrivacyBadgePill,
  type PrivacyBadgePillProps,
} from "./PrivacyBadgePill";
export * from "./helpers";
