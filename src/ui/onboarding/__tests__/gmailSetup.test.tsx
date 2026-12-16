import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { HEARTH_COMMANDS, HEARTH_EVENTS } from "../../../contracts";
import type { GmailOAuthClientStatus } from "../../../contracts";
import { DEFAULT_APP_CONFIG, SettingsPanel, AccountsConnectionsSettings } from "../../settings";
import { setPlatformOverrideForTest } from "../../shared/platform";
import {
  EMPTY_GMAIL_CLIENT_STATUS,
  GOOGLE_CLOUD_CHECKLIST,
  GmailClientSetup,
  browserGmailSetupApi,
  describeGmailClientStatus,
  looksLikeClientSecretFile,
  looksLikeGoogleClientId,
} from "../index";
import { getGoogleCloudChecklist } from "../gmailSetup";

const keychainStatus: GmailOAuthClientStatus = {
  configured: true,
  source: "keychain",
  client_id_hint: "0000…apps.googleusercontent.com",
  has_client_secret: true,
  project_id: "hearth-synthetic",
};

describe("Gmail OAuth client import", () => {
  afterEach(() => {
    setPlatformOverrideForTest(null);
  });

  it("uses deviceNoun() in GOOGLE_CLOUD_CHECKLIST and getGoogleCloudChecklist on Windows while keeping Mac unchanged", () => {
    setPlatformOverrideForTest("windows");
    const winStaticStep = GOOGLE_CLOUD_CHECKLIST.find((s) => s.id === "gmail-api")!;
    const winDynamicStep = getGoogleCloudChecklist().find((s) => s.id === "gmail-api")!;
    expect(winStaticStep.detail).toBe("Hearth Mail talks to Gmail directly from this PC.");
    expect(winDynamicStep.detail).toBe("Hearth Mail talks to Gmail directly from this PC.");
    expect(GOOGLE_CLOUD_CHECKLIST.map((s) => s.detail).join(" ")).not.toContain("this Mac");

    setPlatformOverrideForTest("macos");
    const macStaticStep = GOOGLE_CLOUD_CHECKLIST.find((s) => s.id === "gmail-api")!;
    const macDynamicStep = getGoogleCloudChecklist().find((s) => s.id === "gmail-api")!;
    expect(macStaticStep.detail).toBe("Hearth Mail talks to Gmail directly from this Mac.");
    expect(macDynamicStep.detail).toBe("Hearth Mail talks to Gmail directly from this Mac.");
  });
  it("exposes the client commands and the oauth-complete event", () => {
    expect(HEARTH_COMMANDS.IMPORT_GMAIL_OAUTH_CLIENT).toBe("import_gmail_oauth_client");
    expect(HEARTH_COMMANDS.SET_GMAIL_OAUTH_CLIENT).toBe("set_gmail_oauth_client");
    expect(HEARTH_COMMANDS.GET_GMAIL_OAUTH_CLIENT_STATUS).toBe(
      "get_gmail_oauth_client_status",
    );
    expect(HEARTH_COMMANDS.CLEAR_GMAIL_OAUTH_CLIENT).toBe("clear_gmail_oauth_client");
    expect(HEARTH_COMMANDS.OPEN_EXTERNAL_URL).toBe("open_external_url");
    expect(HEARTH_EVENTS.OAUTH_COMPLETE).toBe("hearth://oauth-complete");
  });

  it("links every checklist step to the Google Cloud Console over https", () => {
    expect(GOOGLE_CLOUD_CHECKLIST.length).toBe(5);
    for (const step of GOOGLE_CLOUD_CHECKLIST) {
      const url = new URL(step.url);
      expect(url.protocol).toBe("https:");
      expect(url.hostname).toBe("console.cloud.google.com");
    }
    expect(GOOGLE_CLOUD_CHECKLIST.map((s) => s.id)).toContain("gmail-api");
  });

  it("validates file names and pasted client IDs before calling the backend", () => {
    expect(looksLikeClientSecretFile("client_secret_123.json", 400)).toBe(true);
    expect(looksLikeClientSecretFile("notes.txt", 400)).toBe(false);
    expect(looksLikeClientSecretFile("huge.json", 10 * 1024 * 1024)).toBe(false);
    expect(looksLikeGoogleClientId("0000-abc.apps.googleusercontent.com")).toBe(true);
    expect(looksLikeGoogleClientId("0000-abc.apps.googleusercontent.com.evil.test")).toBe(
      false,
    );
    expect(looksLikeGoogleClientId("")).toBe(false);
  });

  it("describes where the client comes from without exposing it", () => {
    expect(describeGmailClientStatus(EMPTY_GMAIL_CLIENT_STATUS).label).toBe("Not set up");
    const env = describeGmailClientStatus({ ...keychainStatus, source: "env" });
    expect(env.tone).toBe("warn");
    expect(env.detail).toContain("HEARTH_GMAIL_CLIENT_ID");
    const kc = describeGmailClientStatus(keychainStatus);
    expect(kc.label).toBe("Stored in Keychain");
    expect(kc.detail).toContain("hearth-synthetic");
  });

  it("renders the drop zone and checklist when no client is set", () => {
    const html = renderToStaticMarkup(
      <GmailClientSetup api={browserGmailSetupApi} initialStatus={EMPTY_GMAIL_CLIENT_STATUS} />,
    );
    expect(html).toContain("client_secret_….json");
    expect(html).toContain("Paste the Client ID instead");
    expect(html).toContain("Enable the Gmail API");
    expect(html).toContain("https://console.cloud.google.com/apis/library/gmail.googleapis.com");
  });

  it("offers Replace and Remove once the client is in Keychain", () => {
    const html = renderToStaticMarkup(
      <GmailClientSetup api={browserGmailSetupApi} initialStatus={keychainStatus} />,
    );
    expect(html).toContain("Stored in Keychain");
    expect(html).toContain("Replace client JSON");
    expect(html).not.toContain("hearth-dropzone");
  });

  it("puts Accounts & Connections first in Settings and opens it by default", () => {
    const html = renderToStaticMarkup(
      <SettingsPanel config={DEFAULT_APP_CONFIG} autoSave={false} accounts={[]} />,
    );
    const accountsIdx = html.indexOf("Accounts &amp; Connections");
    expect(accountsIdx).toBeGreaterThan(-1);
    expect(accountsIdx).toBeLessThan(html.indexOf(">AI<"));
    expect(html).toContain("Google OAuth client (Desktop app)");
    expect(html).toContain("Connect Gmail");
  });

  it("keeps Connect Gmail disabled until a client exists", () => {
    const none = renderToStaticMarkup(
      <AccountsConnectionsSettings
        accounts={[]}
        gmailSetupApi={browserGmailSetupApi}
        initialClientStatus={EMPTY_GMAIL_CLIENT_STATUS}
      />,
    );
    expect(none).toMatch(/disabled="">Connect Gmail/);
    const ready = renderToStaticMarkup(
      <AccountsConnectionsSettings
        accounts={[]}
        gmailSetupApi={browserGmailSetupApi}
        initialClientStatus={keychainStatus}
      />,
    );
    expect(ready).not.toMatch(/disabled="">Connect Gmail/);
  });
});
