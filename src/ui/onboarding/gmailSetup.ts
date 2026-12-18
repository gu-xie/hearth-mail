import {
  hearthApi,
  type GmailOAuthClientStatus,
  type OAuthLoginStart,
} from "../../contracts";

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export const EMPTY_GMAIL_CLIENT_STATUS: GmailOAuthClientStatus = {
  hearth_oauth_available: false,
  google_calendar_oauth_enabled: false,
};

/** Backend calls used by Google sign-in UI; swappable for tests and the browser demo. */
export interface GmailSetupApi {
  getStatus: () => Promise<GmailOAuthClientStatus>;
  openUrl: (url: string) => Promise<void>;
  startGmailLogin: (accountId?: string) => Promise<OAuthLoginStart>;
}

export const tauriGmailSetupApi: GmailSetupApi = {
  getStatus: () => hearthApi.getGmailOAuthClientStatus(),
  openUrl: (url) => hearthApi.openExternalUrl(url),
  startGmailLogin: (accountId) => hearthApi.startOAuthLogin("gmail", accountId),
};

const desktopOnly = () =>
  Promise.reject(new Error("Gmail setup is available in the Hearth Mail desktop app."));

/** Browser preview: nothing is stored and links open in a new tab. */
export const browserGmailSetupApi: GmailSetupApi = {
  getStatus: async () => EMPTY_GMAIL_CLIENT_STATUS,
  openUrl: async (url) => {
    if (typeof window !== "undefined") {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  },
  startGmailLogin: desktopOnly,
};

export function defaultGmailSetupApi(): GmailSetupApi {
  return isTauriRuntime() ? tauriGmailSetupApi : browserGmailSetupApi;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
