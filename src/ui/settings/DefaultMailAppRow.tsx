import { useCallback, useEffect, useRef, useState } from "react";
import { hearthApi, type DefaultMailAppStatus } from "../../contracts";
import { isTauriRuntime } from "../onboarding";
import { isWindows } from "../shared/platform";

export interface DefaultMailAppApi {
  getStatus: () => Promise<DefaultMailAppStatus>;
  setDefault: () => Promise<DefaultMailAppStatus>;
}

export function defaultMailAppApi(): DefaultMailAppApi | null {
  if (!isTauriRuntime()) {
    return null;
  }
  return {
    getStatus: () => hearthApi.getDefaultMailAppStatus(),
    setDefault: () => hearthApi.setDefaultMailApp(),
  };
}

export function formatDefaultMailAppStatus(
  status: DefaultMailAppStatus,
): string {
  if (status.is_default) {
    return "Hearth is your default mail app.";
  }
  const current = status.current_handler_name?.trim();
  if (isWindows()) {
    if (current) {
      return `${current} is your default mail app. Choose Hearth Mail for MAILTO in Default apps.`;
    }
    return "Choose Hearth Mail for MAILTO in Default apps.";
  }
  if (current) {
    return `Hearth is not your default mail app. ${current} is.`;
  }
  return "Hearth is not your default mail app.";
}

export interface DefaultMailAppRowProps {
  api?: DefaultMailAppApi | null;
}

export function DefaultMailAppRow({ api }: DefaultMailAppRowProps) {
  const resolvedApi = api === undefined ? defaultMailAppApi() : api;
  const [status, setStatus] = useState<DefaultMailAppStatus | null>(null);
  const [loading, setLoading] = useState(Boolean(resolvedApi));
  const [updating, setUpdating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  const refresh = useCallback(async () => {
    if (!resolvedApi) return;
    const seq = ++requestSeqRef.current;
    try {
      const next = await resolvedApi.getStatus();
      if (seq !== requestSeqRef.current) return;
      setStatus(next);
      setError(null);
    } catch {
      if (seq !== requestSeqRef.current) return;
      // Passive status checks never show an alert banner; keep any prior status or hide if unavailable.
    } finally {
      if (seq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, [resolvedApi]);

  useEffect(() => {
    if (!resolvedApi) {
      setLoading(false);
      return;
    }
    void refresh();

    const handleFocus = () => {
      void refresh();
    };
    const handleVisibility = () => {
      if (document.visibilityState === "visible") {
        void refresh();
      }
    };

    window.addEventListener("focus", handleFocus);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      requestSeqRef.current++;
      window.removeEventListener("focus", handleFocus);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [resolvedApi, refresh]);

  const handleSetDefault = async () => {
    if (!resolvedApi || updating) return;
    setUpdating(true);
    setError(null);
    const seq = ++requestSeqRef.current;
    try {
      const next = await resolvedApi.setDefault();
      if (seq !== requestSeqRef.current) return;
      setStatus(next);
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
      void refresh();
    } finally {
      setUpdating(false);
    }
  };

  if (!resolvedApi) {
    return null;
  }

  if (!loading && !status) {
    return null;
  }

  if (status && !status.supported) {
    return null;
  }

  const windows = isWindows();
  const isDefault = status?.is_default ?? false;
  const statusText = loading && !status
    ? "Checking default mail app…"
    : status
      ? formatDefaultMailAppStatus(status)
      : "Could not check the default mail app.";

  return (
    <div
      className="hearth-section-card"
      data-testid="default-mail-app-row"
      data-setting-id="accounts-default-mail"
    >
      <div className="hearth-section-head">
        <span className="hearth-section-title">Default mail app</span>
        {status && (
          <span
            className={`hearth-badge ${
              isDefault ? "badge-mac" : "hearth-badge-neutral"
            }`}
          >
            {isDefault ? "Default" : "Not default"}
          </span>
        )}
      </div>

      <div className="hearth-toggle-row">
        <div className={windows ? "hearth-default-mail-copy" : undefined}>
          <div
            className="hearth-toggle-title"
            role="status"
            aria-live="polite"
            data-testid="default-mail-app-status"
          >
            {statusText}
          </div>
          <div className="hearth-toggle-desc">
            Open <code className="hearth-mono">mailto:</code> links from{" "}
            {windows ? "Edge" : "Safari"}, Chrome, and other apps in Hearth
            Mail.
          </div>
        </div>
        {!isDefault && status?.supported && (
          <button
            type="button"
            className={
              windows
                ? "hearth-btn small primary hearth-default-mail-btn"
                : "hearth-btn small primary"
            }
            data-testid="make-default-mail-app-btn"
            disabled={updating}
            onClick={() => void handleSetDefault()}
          >
            {windows
              ? updating
                ? "Opening…"
                : "Open Default apps"
              : updating
                ? "Updating…"
                : "Make Hearth my default mail app"}
          </button>
        )}
      </div>

      {error && (
        <div
          role="alert"
          className="hearth-alert-banner red"
          data-testid="default-mail-app-error"
        >
          {error}
        </div>
      )}
    </div>
  );
}
