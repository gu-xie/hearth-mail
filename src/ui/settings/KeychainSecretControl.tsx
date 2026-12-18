import { useCallback, useEffect, useState } from "react";
import { hearthApi } from "../../contracts";
import { secretStoreShortName } from "../shared/platform";

export interface KeychainSecretControlProps {
  /** Keychain item key stored in config.toml (`profile.keychain_item`). */
  itemKey?: string | null;
  /** Default Keychain item key suggested if `itemKey` is not yet set on the profile. */
  suggestedItemKey: string;
  /** Called if saving a secret assigns a Keychain item key to the profile. */
  onAssignItemKey?: (newItemKey: string) => void;
  /** Optional initial status override (useful in tests or SSR). */
  initialHasSecret?: boolean;
  /** Called whenever Keychain secret presence is loaded or updated. */
  onSecretStatusChange?: (itemKey: string, hasSecret: boolean) => void;
  /** Called right after the user saves a new secret to Keychain. */
  onSecretSaved?: (itemKey: string) => void;
}

export function KeychainSecretControl({
  itemKey,
  suggestedItemKey,
  onAssignItemKey,
  initialHasSecret,
  onSecretStatusChange,
  onSecretSaved,
}: KeychainSecretControlProps) {
  const effectiveKey = itemKey?.trim() || suggestedItemKey;
  const [hasSecret, setHasSecret] = useState<boolean>(
    initialHasSecret ?? false,
  );
  const [secretInput, setSecretInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);

  const refreshSecretStatus = useCallback(async () => {
    if (
      !itemKey?.trim() ||
      typeof window === "undefined" ||
      !("__TAURI_INTERNALS__" in window)
    ) {
      return;
    }
    try {
      const exists = await hearthApi.hasProviderSecret(itemKey.trim());
      setHasSecret(exists);
      onSecretStatusChange?.(effectiveKey, exists);
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : String(err));
    }
  }, [itemKey, effectiveKey, onSecretStatusChange]);

  useEffect(() => {
    if (initialHasSecret !== undefined) {
      setHasSecret(initialHasSecret);
      onSecretStatusChange?.(effectiveKey, initialHasSecret);
      return;
    }
    if (!itemKey?.trim()) {
      setHasSecret(false);
      onSecretStatusChange?.(effectiveKey, false);
      return;
    }
    void refreshSecretStatus();
  }, [initialHasSecret, itemKey, effectiveKey, onSecretStatusChange, refreshSecretStatus]);

  async function handleSaveSecret(e: React.FormEvent) {
    e.preventDefault();
    const trimmedValue = secretInput.trim();
    if (!trimmedValue) return;

    setBusy(true);
    setStatusError(null);
    try {
      await hearthApi.setProviderSecret(effectiveKey, trimmedValue);
      setSecretInput("");
      setHasSecret(true);
      onSecretStatusChange?.(effectiveKey, true);
      if (!itemKey?.trim() && onAssignItemKey) {
        onAssignItemKey(effectiveKey);
      }
      onSecretSaved?.(effectiveKey);
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleRemoveSecret() {
    setBusy(true);
    setStatusError(null);
    try {
      await hearthApi.deleteProviderSecret(effectiveKey);
      setHasSecret(false);
      onSecretStatusChange?.(effectiveKey, false);
      setSecretInput("");
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const storeLabel = secretStoreShortName();
  return (
    <div className="hearth-keychain-box">
      <div className="hearth-keychain-meta">
        <span
          className={`hearth-badge ${
            hasSecret ? "badge-mac" : "hearth-badge-neutral"
          }`}
        >
          {hasSecret ? `Stored in ${storeLabel}` : "Not set"}
        </span>
        <span className="hearth-mono hearth-keychain-label">
          {storeLabel} item: {effectiveKey}
        </span>
      </div>

      <form className="hearth-keychain-form" onSubmit={handleSaveSecret}>
        <input
          type="password"
          className="hearth-input compact"
          aria-label={`API key for ${effectiveKey}`}
          placeholder={
            hasSecret ? `Replace ${storeLabel} secret…` : `API key (${storeLabel} only)`
          }
          autoComplete="off"
          value={secretInput}
          onChange={(e) => setSecretInput(e.target.value)}
          disabled={busy}
        />
        <button
          type="submit"
          className="hearth-btn small primary"
          disabled={busy || !secretInput.trim()}
        >
          Save to {storeLabel}
        </button>
        {hasSecret && (
          <button
            type="button"
            className="hearth-btn small danger"
            disabled={busy}
            onClick={() => void handleRemoveSecret()}
          >
            Remove {storeLabel} secret
          </button>
        )}
      </form>

      {statusError && (
        <div role="alert" className="hearth-keychain-error">
          {storeLabel} error: {statusError}
        </div>
      )}
    </div>
  );
}
