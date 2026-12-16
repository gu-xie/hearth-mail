import { useRef, useState } from "react";
import type { StorageUnlockErrorReason } from "../../contracts";
import { HearthEmblem } from "../shared/HearthEmblem";
import { Icon } from "../shared/Icon";
import { secretStoreName } from "../shared/platform";
import "./privacy.css";

export type StorageUnlockFailureReason = StorageUnlockErrorReason;

export interface StorageRecoveryScreenProps {
  reason?: StorageUnlockFailureReason | string | null;
  detail?: string | null;
  /** Called ONLY after the user explicitly confirms resetting the local mail cache. */
  onConfirmReset: () => Promise<void>;
  /** Optional retry handler when the system credential store was temporarily locked/unavailable. */
  onRetryUnlock?: () => Promise<void>;
}

function reasonDescription(reason?: string | null): string {
  const store = secretStoreName();
  switch (reason) {
    case "key_store_unavailable":
      return `Hearth couldn't access ${store} to read the encryption key for this device's mail cache. Make sure your credential store is unlocked, or reset the local cache to re-download your mail.`;
    case "wrong_key":
      return `The encryption key in ${store} doesn't match this device's local mail cache.`;
    case "key_missing":
    default:
      return `The encryption key for this device's local mail cache is missing from ${store}.`;
  }
}

export function StorageRecoveryScreen({
  reason,
  detail,
  onConfirmReset,
  onRetryUnlock,
}: StorageRecoveryScreenProps) {
  const [confirming, setConfirming] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);

  async function handleConfirmReset() {
    if (busyRef.current) return;
    busyRef.current = true;
    setSubmitting(true);
    setError(null);
    try {
      await onConfirmReset();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      busyRef.current = false;
      setSubmitting(false);
    }
  }

  async function handleRetryUnlock() {
    if (!onRetryUnlock || busyRef.current) return;
    busyRef.current = true;
    setRetrying(true);
    setError(null);
    try {
      await onRetryUnlock();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      busyRef.current = false;
      setRetrying(false);
    }
  }

  const busy = submitting || retrying;

  return (
    <main
      className="hearth-storage-screen hearth-storage-recovery-screen"
      aria-labelledby="storage-recovery-heading"
      data-testid="storage-recovery-screen"
    >
      <div className="hearth-storage-card surface-glass">
        <div className="hearth-storage-brand">
          <HearthEmblem />
          <span className="hearth-storage-brand-name">Hearth Mail</span>
        </div>

        <div
          className="hearth-storage-icon-badge hearth-storage-icon-warn"
          aria-hidden="true"
        >
          <Icon name="lock" size={20} />
        </div>

        <h1
          id="storage-recovery-heading"
          className="hearth-storage-title type-heading"
        >
          Hearth can&apos;t unlock this device&apos;s mail cache.
        </h1>

        <p className="hearth-storage-copy">{reasonDescription(reason)}</p>

        {detail && (
          <p
            className="hearth-storage-detail hearth-mono"
            data-testid="storage-recovery-detail"
          >
            {detail}
          </p>
        )}

        <div
          className="hearth-storage-warning"
          data-testid="storage-recovery-warning"
        >
          <div className="hearth-storage-warning-head">
            <Icon name="warning" size={14} />
            <span>What happens if you re-download</span>
          </div>
          <ul className="hearth-storage-warning-list">
            <li>
              <strong>Unsent local-only drafts on this device will be lost</strong>{" "}
              and cannot be recovered.
            </li>
            <li>
              Your connected accounts and sign-in stay intact, and your mail will
              re-download from your mail providers into a fresh encrypted cache.
            </li>
          </ul>
        </div>

        {error && (
          <div
            className="hearth-storage-error"
            role="alert"
            data-testid="storage-recovery-error"
          >
            {error}
          </div>
        )}

        {!confirming ? (
          <div className="hearth-storage-actions">
            {onRetryUnlock && reason === "key_store_unavailable" && (
              <button
                type="button"
                className="hearth-btn-ghost"
                data-testid="storage-recovery-retry"
                disabled={busy}
                onClick={() => void handleRetryUnlock()}
              >
                {retrying ? "Checking…" : "Try unlocking again"}
              </button>
            )}
            <button
              type="button"
              className="hearth-btn-primary"
              data-testid="storage-recovery-start"
              disabled={busy}
              onClick={() => {
                setError(null);
                setConfirming(true);
              }}
            >
              <Icon name="refresh" size={14} />
              <span>Re-download from your accounts</span>
            </button>
          </div>
        ) : (
          <div
            className="hearth-storage-confirm-box"
            role="region"
            aria-label="Confirm mail cache reset"
            data-testid="storage-recovery-confirm-panel"
          >
            <p className="hearth-storage-confirm-copy">
              Confirm resetting this device&apos;s mail cache.{" "}
              <strong>
                Unsent local-only drafts on this device will be permanently lost.
              </strong>{" "}
              Your accounts will stay connected and re-download your mail.
            </p>
            <div className="hearth-storage-actions">
              <button
                type="button"
                className="hearth-btn-ghost"
                data-testid="storage-recovery-cancel"
                disabled={busy}
                onClick={() => {
                  setError(null);
                  setConfirming(false);
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="hearth-btn danger hearth-storage-confirm-btn"
                data-testid="storage-recovery-confirm"
                disabled={busy}
                onClick={() => void handleConfirmReset()}
              >
                {submitting
                  ? "Resetting mail cache…"
                  : "Confirm and re-download"}
              </button>
            </div>
          </div>
        )}
      </div>
    </main>
  );
}
