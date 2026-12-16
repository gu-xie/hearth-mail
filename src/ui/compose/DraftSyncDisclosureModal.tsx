import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { hearthApi } from "../../contracts/commands";
import type {
  AccountDraftSyncOverride,
  AccountDraftSyncSetting,
} from "../../contracts/types";
import { PRIVACY_POLICY_URL } from "../privacy/privacyBadge";
import { MODAL_LAYER_PRIORITY, useModalLayer } from "../shared/modalLayerStack";
import { deviceNoun } from "../shared/platform";
import "./compose.css";

export interface DraftSyncDisclosureModalProps {
  open: boolean;
  accounts: readonly AccountDraftSyncSetting[];
  onComplete: (overrides: AccountDraftSyncOverride[]) => Promise<void> | void;
  onOpenPrivacyPolicy?: (url: string) => Promise<void> | void;
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function DraftSyncDisclosureModal({
  open,
  accounts,
  onComplete,
  onOpenPrivacyPolicy,
}: DraftSyncDisclosureModalProps) {
  const titleId = useId();
  const descId = useId();
  const sheetRef = useRef<HTMLDivElement>(null);
  const gotItRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const [enabledByAccountId, setEnabledByAccountId] = useState<Record<string, boolean>>({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const accountSignature = useMemo(
    () =>
      accounts
        .map((acct) => `${acct.account_id}:${acct.supported ? 1 : 0}:${acct.enabled ? 1 : 0}`)
        .join("|"),
    [accounts],
  );

  // Initialize toggle map when opened or account list changes (preserving user toggles for existing rows).
  useEffect(() => {
    if (!open) return;
    setError(null);
    setEnabledByAccountId((prev) => {
      const next: Record<string, boolean> = {};
      for (const acct of accounts) {
        if (!acct.supported) {
          next[acct.account_id] = false;
        } else if (acct.account_id in prev) {
          next[acct.account_id] = prev[acct.account_id];
        } else {
          next[acct.account_id] = acct.enabled;
        }
      }
      return next;
    });
  }, [open, accountSignature, accounts]);

  // Reset user toggle overrides after closing so a subsequent open starts fresh.
  useEffect(() => {
    if (!open) {
      setEnabledByAccountId({});
      setSubmitting(false);
      setError(null);
    }
  }, [open]);

  // Register as top-priority modal layer; Escape keeps choices intact and focuses "Got it"
  // rather than silently uploading or dismissing before explicit acknowledgment (AC 108, 109).
  useModalLayer({
    open,
    name: "draft-sync-disclosure",
    priority: MODAL_LAYER_PRIORITY.ALERT,
    onEscape: () => {
      gotItRef.current?.focus();
    },
  });

  // Capture/restore focus around dialog lifecycle.
  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusTimer = window.setTimeout(() => {
      gotItRef.current?.focus({ preventScroll: true });
    }, 0);
    return () => {
      window.clearTimeout(focusTimer);
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev && prev.isConnected && !prev.closest("[inert], [hidden]")) {
        prev.focus({ preventScroll: true });
      }
    };
  }, [open]);

  const handleToggleAccount = useCallback((accountId: string) => {
    setEnabledByAccountId((prev) => ({
      ...prev,
      [accountId]: !(prev[accountId] ?? true),
    }));
  }, []);

  const handleOpenPrivacy = useCallback(() => {
    setError(null);
    const runner = onOpenPrivacyPolicy ?? hearthApi.openExternalUrl;
    void Promise.resolve(runner(PRIVACY_POLICY_URL)).catch((err) => {
      setError(
        err instanceof Error
          ? err.message
          : "Could not open the privacy policy link.",
      );
    });
  }, [onOpenPrivacyPolicy]);

  const handleComplete = useCallback(async () => {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    const overrides: AccountDraftSyncOverride[] = accounts
      .filter((acct) => acct.supported)
      .map((acct) => ({
        account_id: acct.account_id,
        enabled: enabledByAccountId[acct.account_id] ?? acct.enabled,
      }));
    try {
      await onComplete(overrides);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Could not save draft sync preferences. Please try again.",
      );
      setSubmitting(false);
    }
  }, [submitting, accounts, enabledByAccountId, onComplete]);

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      gotItRef.current?.focus();
      return;
    }
    if (event.key !== "Tab") return;
    const sheet = sheetRef.current;
    if (!sheet) return;
    const focusables = Array.from(
      sheet.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
    ).filter((el) => el.offsetParent !== null || el === document.activeElement);
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement as HTMLElement | null;
    if (event.shiftKey) {
      if (!active || active === first || !sheet.contains(active)) {
        event.preventDefault();
        last.focus();
      }
    } else if (!active || active === last || !sheet.contains(active)) {
      event.preventDefault();
      first.focus();
    }
  }, []);

  if (!open) {
    return null;
  }

  return (
    <div
      className="hearth-compose-root draft-sync-disclosure-scrim"
      data-testid="draft-sync-disclosure-modal"
    >
      <div
        ref={sheetRef}
        className="draft-sync-disclosure-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        tabIndex={-1}
        onKeyDown={handleKeyDown}
      >
        <h2 id={titleId} className="draft-sync-disclosure-title">
          Your drafts sync to Gmail
        </h2>
        <p id={descId} className="draft-sync-disclosure-intro">
          So you can pick up a draft in Gmail or on another device, Hearth saves your drafts,
          including attachments and inline images, to that account&rsquo;s Drafts folder in Gmail.
          Nothing else changes: Hearth still runs no servers.
        </p>

        <ul className="draft-sync-disclosure-list">
          <li>Drafts sync both ways and stay saved on this {deviceNoun()} too.</li>
          <li>Turn sync off for any account in Settings → Accounts.</li>
          <li>IMAP accounts keep drafts on this device only.</li>
        </ul>

        {accounts.length > 0 && (
          <div
            className="draft-sync-disclosure-accounts"
            role="list"
            aria-label="Account draft sync preferences"
          >
            {accounts.map((acct) => {
              const supported = acct.supported && acct.provider === "gmail";
              const isOn = supported
                ? (enabledByAccountId[acct.account_id] ?? acct.enabled)
                : false;
              const subLabel = supported
                ? "Gmail · sync drafts"
                : `${acct.provider === "imap" ? "IMAP" : acct.provider.toUpperCase()} · drafts stay on this device`;
              return (
                <div
                  key={acct.account_id}
                  className="draft-sync-disclosure-account"
                  role="listitem"
                  data-testid={`disclosure-account-row-${acct.account_id}`}
                >
                  <div className="draft-sync-disclosure-account-info">
                    <span className="draft-sync-disclosure-account-email">
                      {acct.email}
                    </span>
                    <span className="draft-sync-disclosure-account-sub">
                      {subLabel}
                    </span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={isOn}
                    aria-disabled={!supported ? "true" : undefined}
                    disabled={!supported || submitting}
                    className={`draft-sync-switch${isOn ? " on" : ""}`}
                    aria-label={
                      supported
                        ? `Sync drafts for ${acct.email}`
                        : `Sync drafts for ${acct.email} (not available yet)`
                    }
                    data-testid={`disclosure-sync-switch-${acct.account_id}`}
                    onClick={() => {
                      if (supported) {
                        handleToggleAccount(acct.account_id);
                      }
                    }}
                  />
                </div>
              );
            })}
          </div>
        )}

        {error && (
          <div
            className="draft-sync-disclosure-error"
            role="alert"
            data-testid="disclosure-sync-error"
          >
            {error}
          </div>
        )}

        <div className="draft-sync-disclosure-actions">
          <button
            type="button"
            className="btn-triage"
            data-testid="disclosure-privacy-policy"
            disabled={submitting}
            onClick={handleOpenPrivacy}
          >
            Privacy policy
          </button>
          <button
            ref={gotItRef}
            type="button"
            className="btn-triage primary"
            data-testid="disclosure-got-it"
            disabled={submitting}
            onClick={() => void handleComplete()}
          >
            {submitting ? "Saving…" : "Got it"}
          </button>
        </div>
      </div>
    </div>
  );
}
