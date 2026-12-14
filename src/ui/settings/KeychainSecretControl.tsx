import { useCallback, useEffect, useState } from "react";
import { hearthApi } from "../../contracts";

export interface KeychainSecretControlProps {
  /** Keychain item key stored in config.toml (`profile.keychain_item`). */
  itemKey?: string | null;
  /** Default Keychain item key suggested if `itemKey` is not yet set on the profile. */
  suggestedItemKey: string;
  /** Called if saving a secret assigns a Keychain item key to the profile. */
  onAssignItemKey?: (newItemKey: string) => void;
  /** Optional initial status override (useful in tests or SSR). */
  initialHasSecret?: boolean;
}

export function KeychainSecretControl({
  itemKey,
  suggestedItemKey,
  onAssignItemKey,
  initialHasSecret,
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
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : String(err));
    }
  }, [itemKey]);

  useEffect(() => {
    if (initialHasSecret !== undefined) {
      setHasSecret(initialHasSecret);
      return;
    }
    if (!itemKey?.trim()) {
      setHasSecret(false);
      return;
    }
    void refreshSecretStatus();
  }, [initialHasSecret, itemKey, refreshSecretStatus]);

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
      if (!itemKey?.trim() && onAssignItemKey) {
        onAssignItemKey(effectiveKey);
      }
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
      setSecretInput("");
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="hearth-keychain-box">
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: "var(--space-2)",
          flexWrap: "wrap",
        }}
      >
        <span
          className={`hearth-badge ${
            hasSecret ? "badge-mac" : "hearth-badge-neutral"
          }`}
        >
          {hasSecret ? "Stored in Keychain" : "Not set"}
        </span>
        <span
          className="hearth-mono"
          style={{ fontSize: "var(--text-sm)", color: "var(--text-muted)" }}
        >
          Keychain item: {effectiveKey}
        </span>
      </div>

      <form className="hearth-keychain-form" onSubmit={handleSaveSecret}>
        <input
          type="password"
          className="hearth-input compact"
          aria-label={`API key for ${effectiveKey}`}
          placeholder={
            hasSecret ? "Replace Keychain secret..." : "Enter API key (Keychain only)..."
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
          Save to Keychain
        </button>
        {hasSecret && (
          <button
            type="button"
            className="hearth-btn small danger"
            disabled={busy}
            onClick={() => void handleRemoveSecret()}
          >
            Remove Keychain secret
          </button>
        )}
      </form>

      {statusError && (
        <div
          role="alert"
          style={{
            width: "100%",
            fontSize: "var(--text-sm)",
            color: "var(--red)",
          }}
        >
          Keychain error: {statusError}
        </div>
      )}
    </div>
  );
}
