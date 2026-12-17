import { useRef, useState } from "react";
import {
  hearthApi,
  type AppConfig,
  type ExportedSettingsProfile,
  type ImportSettingsProfileResult,
} from "../../contracts";
import {
  deviceNoun,
  secretStoreName,
  secretStoreShortName,
} from "../shared/platform";

export interface ProfilePortabilityCardProps {
  config: AppConfig;
  onProfileImported: (nextConfig: AppConfig) => void;
  /** Optional dependency injection hooks for tests or non-Tauri previews. */
  onExportProfile?: () => Promise<ExportedSettingsProfile>;
  onImportProfile?: (tomlContent: string) => Promise<ImportSettingsProfileResult>;
}

export function ProfilePortabilityCard({
  onProfileImported,
  onExportProfile,
  onImportProfile,
}: ProfilePortabilityCardProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [busyAction, setBusyAction] = useState<"export" | "import" | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [keychainReminder, setKeychainReminder] = useState<string[]>([]);
  const [showPasteBox, setShowPasteBox] = useState(false);
  const [pastedToml, setPastedToml] = useState("");

  async function handleExportProfile() {
    setBusyAction("export");
    setStatusMessage(null);
    setErrorMessage(null);
    try {
      const exported = onExportProfile
        ? await onExportProfile()
        : await hearthApi.exportSettingsProfile();

      if (typeof document !== "undefined" && typeof URL !== "undefined") {
        const blob = new Blob([exported.toml], { type: "text/plain;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = exported.filename || "hearth-profile.toml";
        a.click();
        URL.revokeObjectURL(url);
      }

      setKeychainReminder(exported.summary.keychain_items_referenced);
      setStatusMessage(
        `Exported ${exported.filename} (${exported.summary.classifier_profiles} classifier, ${exported.summary.drafting_profiles} drafting profiles; zero ${secretStoreShortName()} secrets included).`,
      );
    } catch (err) {
      setErrorMessage(
        `Export failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setBusyAction(null);
    }
  }

  async function runImportToml(tomlContent: string) {
    setBusyAction("import");
    setStatusMessage(null);
    setErrorMessage(null);
    try {
      const result = onImportProfile
        ? await onImportProfile(tomlContent)
        : await hearthApi.importSettingsProfile(tomlContent);

      onProfileImported(result.config);
      setKeychainReminder(result.summary.keychain_items_referenced);
      setStatusMessage(
        `Imported profile (${result.summary.classifier_profiles} classifier, ${result.summary.drafting_profiles} drafting profiles; active classifier: ${result.summary.active_classifier}).`,
      );
      setPastedToml("");
      setShowPasteBox(false);
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      setBusyAction(null);
    }
  }

  async function handleFileSelected(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    // Reset input so choosing the same file again still triggers onChange.
    e.target.value = "";
    if (!file) return;
    try {
      const text = await file.text();
      await runImportToml(text);
    } catch (err) {
      setErrorMessage(
        `Could not read file: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return (
    <div className="hearth-section-card" data-testid="profile-portability-card">
      <div className="hearth-section-head">
        <span className="hearth-section-title">
          Settings Profile Import &amp; Export
        </span>
        <span className="hearth-badge badge-mac">Zero Secrets</span>
      </div>
      <p className="hearth-section-copy">
        Move your AI profiles, fallback order, layout, shortcuts, notification
        rules, sending delay, and privacy settings between Macs and Windows PCs
        as <code className="hearth-mono">hearth-profile.toml</code>. File-only —
        makes zero network calls. API keys, OAuth tokens, and app passwords stay
        exclusively in {secretStoreName()} and are never exported or accepted on
        import.
      </p>

      <div className="hearth-profile-portability-actions">
        <button
          type="button"
          className="hearth-btn primary"
          disabled={busyAction !== null}
          onClick={() => void handleExportProfile()}
        >
          {busyAction === "export"
            ? "Exporting..."
            : "Export hearth-profile.toml"}
        </button>

        <button
          type="button"
          className="hearth-btn"
          disabled={busyAction !== null}
          onClick={() => fileInputRef.current?.click()}
        >
          {busyAction === "import"
            ? "Importing..."
            : "Import hearth-profile.toml"}
        </button>

        <button
          type="button"
          className="hearth-btn small"
          aria-expanded={showPasteBox}
          disabled={busyAction !== null}
          onClick={() => setShowPasteBox((prev) => !prev)}
        >
          {showPasteBox ? "Hide Paste TOML" : "Paste TOML"}
        </button>

        <input
          ref={fileInputRef}
          type="file"
          accept=".toml,text/plain"
          aria-label="Import hearth-profile.toml file"
          className="hearth-sr-only"
          onChange={(e) => void handleFileSelected(e)}
        />
      </div>

      {showPasteBox && (
        <div className="hearth-profile-paste-box">
          <label
            htmlFor="hearth-profile-toml-input"
            className="hearth-config-field-label"
          >
            Paste <code className="hearth-mono">hearth-profile.toml</code>{" "}
            contents
          </label>
          <textarea
            id="hearth-profile-toml-input"
            className="hearth-textarea hearth-mono"
            rows={6}
            placeholder="profile_format_version = 1&#10;[classifier]..."
            value={pastedToml}
            onChange={(e) => setPastedToml(e.target.value)}
          />
          <div className="hearth-btn-row-end">
            <button
              type="button"
              className="hearth-btn small"
              onClick={() => {
                setShowPasteBox(false);
                setPastedToml("");
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              className="hearth-btn small primary"
              disabled={busyAction !== null || !pastedToml.trim()}
              onClick={() => void runImportToml(pastedToml)}
            >
              {busyAction === "import" ? "Importing..." : "Apply Imported Profile"}
            </button>
          </div>
        </div>
      )}

      {statusMessage && (
        <div
          role="status"
          className="hearth-export-status"
          data-testid="profile-portability-status"
        >
          {statusMessage}
        </div>
      )}

      {errorMessage && (
        <div
          role="alert"
          className="hearth-alert-banner red hearth-section-gap-sm"
          data-testid="profile-portability-error"
        >
          {errorMessage}
        </div>
      )}

      {keychainReminder.length > 0 && (
        <div
          className="hearth-alert-banner hearth-section-gap-sm"
          data-testid="profile-portability-keychain-reminder"
        >
          <strong>{secretStoreShortName()} items referenced:</strong>{" "}
          {keychainReminder.map((item, idx) => (
            <span key={item}>
              {idx > 0 ? ", " : ""}
              <code className="hearth-mono">{item}</code>
            </span>
          ))}
          . Only item names are stored in the profile; enter your own API keys
          in {secretStoreName()} on each {deviceNoun()} if you use those
          providers.
        </div>
      )}
    </div>
  );
}
