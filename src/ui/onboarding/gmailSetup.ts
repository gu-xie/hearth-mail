import {
  hearthApi,
  type GmailOAuthClientKind,
  type GmailOAuthClientStatus,
  type OAuthLoginStart,
} from "../../contracts";
import { deviceNoun, secretStoreShortName } from "../shared/platform";

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export interface GoogleCloudChecklistStep {
  id: string;
  title: string;
  detail: string;
  url: string;
  linkLabel: string;
}

/** The short Google Cloud Console checklist shown next to the client import. */
export const GOOGLE_CLOUD_CHECKLIST: readonly GoogleCloudChecklistStep[] = [
  {
    id: "project",
    title: "Create a Google Cloud project",
    detail: "Any name works; it only holds your own OAuth client.",
    url: "https://console.cloud.google.com/projectcreate",
    linkLabel: "New project",
  },
  {
    id: "gmail-api",
    title: "Enable the Gmail API",
    get detail() {
      return `Hearth Mail talks to Gmail directly from this ${deviceNoun()}.`;
    },
    url: "https://console.cloud.google.com/apis/library/gmail.googleapis.com",
    linkLabel: "Gmail API",
  },
  {
    id: "consent",
    title: "Set up the OAuth consent screen",
    detail: "Choose External, fill in the app name and your email.",
    url: "https://console.cloud.google.com/auth/branding",
    linkLabel: "Branding",
  },
  {
    id: "publish",
    title: "Publish the app (In production)",
    detail: "In Testing mode Google signs you out every 7 days. Unverified is fine for personal use.",
    url: "https://console.cloud.google.com/auth/audience",
    linkLabel: "Audience",
  },
  {
    id: "client",
    title: "Create a Desktop app OAuth client",
    detail: "Application type “Desktop app”, then Download JSON and drop it here.",
    url: "https://console.cloud.google.com/auth/clients/create",
    linkLabel: "Create client",
  },
];

export function getGoogleCloudChecklist(): readonly GoogleCloudChecklistStep[] {
  const device = deviceNoun();
  return GOOGLE_CLOUD_CHECKLIST.map((step) =>
    step.id === "gmail-api"
      ? { ...step, detail: `Hearth Mail talks to Gmail directly from this ${device}.` }
      : step,
  );
}

export const EMPTY_GMAIL_CLIENT_STATUS: GmailOAuthClientStatus = {
  configured: false,
  source: "none",
  client_id_hint: null,
  has_client_secret: false,
  project_id: null,
  hearth_oauth_available: false,
};

/** Client-side sanity check before sending the file to the backend parser. */
export function looksLikeClientSecretFile(name: string, size: number): boolean {
  return /\.json$/i.test(name) && size > 0 && size < 64 * 1024;
}

/** Quick check for the paste field; the backend does the authoritative validation. */
export function looksLikeGoogleClientId(value: string): boolean {
  return /^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(value.trim());
}

export function describeGmailClientStatus(status: GmailOAuthClientStatus): {
  label: string;
  tone: "ok" | "warn" | "neutral";
  detail: string;
} {
  if (!status.configured) {
    return {
      label: "Not set up",
      tone: "neutral",
      detail: "Import your Desktop app client to connect Gmail.",
    };
  }
  const storeLabel = secretStoreShortName();
  const id = status.client_id_hint ?? "client";
  if (status.source === "env") {
    return {
      label: "From environment",
      tone: "warn",
      detail: `Using HEARTH_GMAIL_CLIENT_ID (${id}). Import the JSON to keep it in ${storeLabel} instead.`,
    };
  }
  return {
    label: `Stored in ${storeLabel}`,
    tone: "ok",
    detail: status.project_id
      ? `${id} · project ${status.project_id}`
      : id,
  };
}

/** Backend calls used by the client import UI; swappable for tests and the browser demo. */
export interface GmailSetupApi {
  getStatus: () => Promise<GmailOAuthClientStatus>;
  importJson: (json: string) => Promise<GmailOAuthClientStatus>;
  setClientId: (
    clientId: string,
    clientSecret?: string | null,
  ) => Promise<GmailOAuthClientStatus>;
  clear: () => Promise<GmailOAuthClientStatus>;
  openUrl: (url: string) => Promise<void>;
  startGmailLogin: (
    clientKind?: GmailOAuthClientKind,
    accountId?: string,
  ) => Promise<OAuthLoginStart>;
}

export const tauriGmailSetupApi: GmailSetupApi = {
  getStatus: () => hearthApi.getGmailOAuthClientStatus(),
  importJson: (json) => hearthApi.importGmailOAuthClient(json),
  setClientId: (id, secret) => hearthApi.setGmailOAuthClient(id, secret),
  clear: () => hearthApi.clearGmailOAuthClient(),
  openUrl: (url) => hearthApi.openExternalUrl(url),
  startGmailLogin: (clientKind, accountId) =>
    hearthApi.startOAuthLogin("gmail", clientKind, accountId),
};

const desktopOnly = () =>
  Promise.reject(new Error("Gmail setup is available in the Hearth Mail desktop app."));

/** Browser preview: nothing is stored and links open in a new tab. */
export const browserGmailSetupApi: GmailSetupApi = {
  getStatus: async () => EMPTY_GMAIL_CLIENT_STATUS,
  importJson: desktopOnly,
  setClientId: desktopOnly,
  clear: async () => EMPTY_GMAIL_CLIENT_STATUS,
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
