import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { HEARTH_COMMANDS, HEARTH_EVENTS } from "../../../contracts";
import type { GmailOAuthClientStatus } from "../../../contracts";
import { DEFAULT_APP_CONFIG, SettingsPanel, AccountsConnectionsSettings } from "../../settings";
import { EMPTY_GMAIL_CLIENT_STATUS, browserGmailSetupApi } from "../index";

const officialStatus: GmailOAuthClientStatus = {
  hearth_oauth_available: true,
  google_calendar_oauth_enabled: false,
};

describe("Official Google OAuth setup (BYO removed)", () => {
  it("exposes status and oauth-complete without BYO client mutation commands", () => {
    expect(HEARTH_COMMANDS.GET_GMAIL_OAUTH_CLIENT_STATUS).toBe(
      "get_gmail_oauth_client_status",
    );
    expect(HEARTH_COMMANDS.OPEN_EXTERNAL_URL).toBe("open_external_url");
    expect(HEARTH_EVENTS.OAUTH_COMPLETE).toBe("hearth://oauth-complete");
    const allCmds = Object.values(HEARTH_COMMANDS) as string[];
    expect(allCmds).not.toContain("import_gmail_oauth_client");
    expect(allCmds).not.toContain("set_gmail_oauth_client");
    expect(allCmds).not.toContain("clear_gmail_oauth_client");
  });

  it("puts Accounts & Connections first in Settings with zero BYO OAuth fields", () => {
    const html = renderToStaticMarkup(
      <SettingsPanel config={DEFAULT_APP_CONFIG} autoSave={false} accounts={[]} />,
    );
    const accountsIdx = html.indexOf("Accounts &amp; Connections");
    expect(accountsIdx).toBeGreaterThan(-1);
    expect(accountsIdx).toBeLessThan(html.indexOf(">AI<"));
    expect(html).not.toContain("Custom Google OAuth client");
    expect(html).not.toContain("client_secret");
    expect(html).not.toContain("console.cloud.google.com");
  });

  it("shows Sign in with Google only when official OAuth is available and never shows custom OAuth", () => {
    const unavailable = renderToStaticMarkup(
      <AccountsConnectionsSettings
        accounts={[]}
        gmailSetupApi={browserGmailSetupApi}
        initialClientStatus={EMPTY_GMAIL_CLIENT_STATUS}
      />,
    );
    expect(unavailable).not.toContain("Sign in with Google");
    expect(unavailable).not.toContain("Custom Google OAuth");
    expect(unavailable).not.toContain("client_secret");
    expect(unavailable).toContain("Add mail account");

    const available = renderToStaticMarkup(
      <AccountsConnectionsSettings
        accounts={[]}
        gmailSetupApi={browserGmailSetupApi}
        initialClientStatus={officialStatus}
      />,
    );
    expect(available).toContain("Sign in with Google");
    expect(available).not.toContain("Custom Google OAuth");
    expect(available).not.toContain("Connect Gmail (Custom OAuth)");
    expect(available).not.toContain("Paste the Client ID");
  });
});
