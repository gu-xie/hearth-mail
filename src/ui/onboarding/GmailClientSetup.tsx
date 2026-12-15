import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import { secretStoreShortName } from "../shared/platform";
import { useCallback, useEffect, useRef, useState } from "react";
import type { GmailOAuthClientStatus } from "../../contracts";
import {
  EMPTY_GMAIL_CLIENT_STATUS,
  defaultGmailSetupApi,
  describeGmailClientStatus,
  errorMessage,
  getGoogleCloudChecklist,
  looksLikeClientSecretFile,
  looksLikeGoogleClientId,
  type GmailSetupApi,
} from "./gmailSetup";
import "./onboarding.css";

export interface GmailClientSetupProps {
  api?: GmailSetupApi;
  /** Initial status (tests / SSR); otherwise loaded from the backend. */
  initialStatus?: GmailOAuthClientStatus;
  /** Show the Google Cloud checklist expanded (default: only while not configured). */
  checklistOpen?: boolean;
  /** Show Google Workspace Internal OAuth client guidance prominently. */
  showWorkspaceGuidance?: boolean;
  onStatusChange?: (status: GmailOAuthClientStatus) => void;
}

/**
 * Imports the Gmail OAuth "Desktop app" client: drop or pick `client_secret_*.json`, or paste
 * the Client ID. The client goes straight to the macOS Keychain via the backend; nothing is
 * kept in React state, config.toml or localStorage beyond the masked status.
 */
export function GmailClientSetup({
  api = defaultGmailSetupApi(),
  initialStatus,
  checklistOpen,
  showWorkspaceGuidance = false,
  onStatusChange,
}: GmailClientSetupProps) {
  const [status, setStatus] = useState<GmailOAuthClientStatus>(
    initialStatus ?? EMPTY_GMAIL_CLIENT_STATUS,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [showChecklist, setShowChecklist] = useState<boolean>(
    checklistOpen ?? !(initialStatus?.configured ?? false),
  );
  const fileInput = useRef<HTMLInputElement | null>(null);

  const apply = useCallback(
    (next: GmailOAuthClientStatus) => {
      setStatus(next);
      onStatusChange?.(next);
    },
    [onStatusChange],
  );

  useEffect(() => {
    if (initialStatus) return;
    let active = true;
    api
      .getStatus()
      .then((s) => {
        if (!active) return;
        apply(s);
        if (checklistOpen === undefined) setShowChecklist(!s.configured);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [api, apply, initialStatus, checklistOpen]);

  async function run(action: () => Promise<GmailOAuthClientStatus>, done: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const next = await action();
      apply(next);
      setNotice(done);
      setReplacing(false);
      setPasteOpen(false);
      setClientId("");
      setClientSecret("");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function importFile(file: File | null | undefined) {
    if (!file) return;
    if (!looksLikeClientSecretFile(file.name, file.size)) {
      setError("Drop the client_secret_….json file you downloaded from Google Cloud Console.");
      return;
    }
    const text = await file.text();
    await run(() => api.importJson(text), `Client imported into ${secretStoreShortName()}.`);
  }

  async function handlePaste(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = clientId.trim();
    if (trimmed.startsWith("{")) {
      // Pasted the whole JSON file into the field.
      await run(() => api.importJson(trimmed), `Client imported into ${secretStoreShortName()}.`);
      return;
    }
    await run(
      () => api.setClientId(trimmed, clientSecret.trim() || null),
      `Client ID saved to ${secretStoreShortName()}.`,
    );
  }

  const storeLabel = secretStoreShortName();
  const checklist = getGoogleCloudChecklist();
  const summary = describeGmailClientStatus(status);
  const showImport = !status.configured || replacing || status.source === "env";

  return (
    <div className="hearth-gmail-setup">
      <div className="hearth-gmail-status-row">
        <span
          className={`hearth-badge ${
            summary.tone === "ok"
              ? "badge-mac"
              : summary.tone === "warn"
                ? "badge-lan"
                : "hearth-badge-neutral"
          }`}
        >
          {summary.label}
        </span>
        <span className="hearth-gmail-status-detail hearth-mono">{summary.detail}</span>
        {status.configured && status.source === "keychain" && !replacing && (
          <span className="hearth-gmail-status-actions">
            <button
              type="button"
              className="hearth-btn small"
              onClick={() => setReplacing(true)}
              disabled={busy}
            >
              Replace client JSON
            </button>
            <button
              type="button"
              className="hearth-btn small danger"
              onClick={() => void run(() => api.clear(), `Client removed from ${storeLabel}.`)}
              disabled={busy}
            >
              Remove
            </button>
          </span>
        )}
      </div>

      {showImport && (
        <>
          <button
            type="button"
            className={`hearth-dropzone ${dragOver ? "over" : ""}${busy ? " busy" : ""}`}
            aria-label="Choose or drop your client_secret JSON file"
            disabled={busy}
            onClick={() => fileInput.current?.click()}
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              void importFile(e.dataTransfer.files?.[0]);
            }}
          >
            <span className="hearth-dropzone-icon" aria-hidden="true">
              <Icon name={dragOver ? "lock" : "paperclip"} size={16} />
            </span>
            <span className="hearth-dropzone-title">
              {busy ? (
                `Importing into ${storeLabel}…`
              ) : (
                <>
                  Drop <code className="hearth-mono">client_secret_….json</code> here
                </>
              )}
            </span>
            <span className="hearth-dropzone-sub">
              or press <KeyboardHint>Enter</KeyboardHint> to choose the file · goes
              straight to {storeLabel}
            </span>
          </button>
          <input
            ref={fileInput}
            type="file"
            accept="application/json,.json"
            hidden
            onChange={(e) => {
              void importFile(e.target.files?.[0]);
              e.target.value = "";
            }}
          />

          {!pasteOpen ? (
            <button
              type="button"
              className="hearth-link-btn"
              onClick={() => setPasteOpen(true)}
            >
              Paste the Client ID instead
            </button>
          ) : (
            <form className="hearth-gmail-paste" onSubmit={(e) => void handlePaste(e)}>
              <input
                className="hearth-input compact hearth-mono"
                aria-label="Google OAuth Client ID"
                placeholder="1234…apps.googleusercontent.com"
                autoComplete="off"
                spellCheck={false}
                value={clientId}
                onChange={(e) => setClientId(e.target.value)}
                disabled={busy}
                autoFocus
              />
              <input
                type="password"
                className="hearth-input compact"
                aria-label="Client secret (optional)"
                placeholder="Client secret (optional)"
                autoComplete="off"
                value={clientSecret}
                onChange={(e) => setClientSecret(e.target.value)}
                disabled={busy}
              />
              <button
                type="submit"
                className="hearth-btn small primary"
                disabled={
                  busy ||
                  !(looksLikeGoogleClientId(clientId) || clientId.trim().startsWith("{"))
                }
              >
                Save to {storeLabel}
              </button>
            </form>
          )}
        </>
      )}

      {error && (
        <div role="alert" className="hearth-alert-banner red">
          {error}
        </div>
      )}
      {notice && !error && (
        <div role="status" className="hearth-alert-banner green">
          {notice}
        </div>
      )}

      {showWorkspaceGuidance && (
        <div
          className="hearth-workspace-internal-note"
          data-testid="workspace-internal-client-guidance"
        >
          <div className="hearth-workspace-internal-head">
            <Icon name="shield" size={14} />
            <strong>Google Workspace: Bring-your-own Internal client</strong>
          </div>
          <p className="hearth-workspace-internal-body">
            When your organization&apos;s Google Cloud project uses OAuth user type{" "}
            <strong>Internal</strong>, it needs no Google verification and has no 100-user cap.
            Ask your Workspace admin to create a <strong>Desktop app</strong> OAuth client in an
            Internal Cloud project, mark it trusted under{" "}
            <span className="hearth-mono">
              Admin console → Security → API controls → Internal apps
            </span>
            , and share the client JSON or Client ID to import below.
          </p>
        </div>
      )}

      <div className="hearth-checklist">
        <button
          type="button"
          className="hearth-link-btn hearth-checklist-toggle"
          aria-expanded={showChecklist}
          onClick={() => setShowChecklist((v) => !v)}
        >
          <Icon name={showChecklist ? "chevronDown" : "chevronRight"} size={14} />
          <span>
            {showChecklist ? "Hide" : "Show"} the Google Cloud checklist (about 5 minutes)
          </span>
        </button>
        {showChecklist && (
          <ol className="hearth-checklist-steps">
            {checklist.map((step) => (
              <li key={step.id}>
                <div className="hearth-checklist-copy">
                  <div className="hearth-checklist-title">{step.title}</div>
                  <div className="hearth-checklist-detail">{step.detail}</div>
                </div>
                <a
                  className="hearth-btn small"
                  href={step.url}
                  onClick={(e) => {
                    e.preventDefault();
                    void api.openUrl(step.url).catch((err) => setError(errorMessage(err)));
                  }}
                >
                  <span>{step.linkLabel}</span>
                  <Icon name="popout" size={14} />
                </a>
              </li>
            ))}
          </ol>
        )}
      </div>
    </div>
  );
}
