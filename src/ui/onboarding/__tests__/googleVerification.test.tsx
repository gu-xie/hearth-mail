// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionsHealth, GmailOAuthClientStatus } from "../../../contracts";
import { GOOGLE_LIMITED_USE_POLICY_URL, PRIVACY_POLICY_URL } from "../../privacy";
import { AccountsConnectionsSettings, DEFAULT_APP_CONFIG } from "../../settings";
import { setPlatformOverrideForTest, type HearthPlatform } from "../../shared/platform";
import {
  FirstRunWizard,
  GOOGLE_SIGNIN_DISCLOSURE_TEXT,
  browserImapSetupApi,
  type ConnectionsApi,
  type GmailSetupApi,
  type PreflightApi,
  type SecretApi,
} from "../index";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

const NOW = "2026-12-15T12:00:00Z";

const OFFICIAL_CLIENT_STATUS: GmailOAuthClientStatus = {
  hearth_oauth_available: true,
  google_calendar_oauth_enabled: false,
};

const EXPECTED_DISCLOSURE_FULL =
  "Connect your Google account Hearth Mail requests Gmail access to read, organize, compose, and send email. You can optionally allow: Google Contacts — Suggest recipients from your saved contacts. Google Calendar — Display your calendars and create, update, or delete events. Your account data is stored locally on your device. AI features are optional. If you enable a cloud AI provider, relevant content may be sent to that provider to perform the features you enable. Hearth Mail does not sell your Google user data. Hearth Mail's use and transfer of information received from Google APIs adheres to the Google API Services User Data Policy, including the Limited Use requirements. Privacy Policy";

function makeGmailApi(overrides: Partial<GmailSetupApi> = {}): GmailSetupApi {
  return {
    getStatus: vi.fn(async () => OFFICIAL_CLIENT_STATUS),
    openUrl: vi.fn(async () => {}),
    startGmailLogin: vi.fn(async () => ({
      provider: "gmail" as const,
      authorize_url: "https://accounts.google.com/o/oauth2/v2/auth?state=synthetic",
      loopback_redirect_uri: "http://127.0.0.1:43123/oauth/callback",
      state: "synthetic",
    })),
    ...overrides,
  };
}

function makeConnectionsApi(): ConnectionsApi {
  const health: ConnectionsHealth = {
    accounts: [],
    gmail_client: OFFICIAL_CLIENT_STATUS,
    classifier: null,
    drafting: null,
    demo_mode: false,
    checked_at: NOW,
  };
  return {
    getHealth: vi.fn(async () => health),
    removeAccount: vi.fn(async (id: string) => ({
      account_id: id,
      revoked: true,
      revoke_error: null,
    })),
    checkClassifier: vi.fn(async (id: string) => ({
      provider_id: id,
      status: "healthy" as const,
      checked_at: NOW,
    })),
  };
}

const preflightApi: PreflightApi = {
  listAccounts: async () => [],
  triggerSync: async () => ({ threads_upserted: 0 }),
  checkAccountConnection: async () => ({ email: "sam@example.com", latency_ms: 10 }),
  checkClassifierHealth: async () => ({ status: "healthy", latency_ms: 10 }),
  hasProviderSecret: async () => false,
};

const secretApi: SecretApi = {
  hasProviderSecret: async () => false,
  setProviderSecret: async () => {},
};

async function readRepoFile(relativePath: string): Promise<string> {
  const fsMod = "node:fs";
  const pathMod = "node:path";
  const { readFileSync } = (await import(/* @vite-ignore */ fsMod)) as {
    readFileSync: (path: string, encoding: "utf8") => string;
  };
  const { resolve } = (await import(/* @vite-ignore */ pathMod)) as {
    resolve: (...parts: string[]) => string;
  };
  return readFileSync(resolve(relativePath), "utf8");
}

function assertGoogleBrandedButton(button: HTMLButtonElement) {
  expect(button.getAttribute("data-google-branded")).toBe("true");
  expect(button.classList.contains("hearth-google-signin-btn")).toBe(true);
  expect(button.textContent?.trim()).toBe("Sign in with Google");

  const svg = button.querySelector("svg.hearth-google-signin-svg");
  expect(svg).not.toBeNull();
  const fills = [...svg!.querySelectorAll("path[fill]")]
    .map((p) => p.getAttribute("fill"))
    .filter((f) => f && f !== "none");
  expect(fills).toEqual(expect.arrayContaining(["#EA4335", "#4285F4", "#FBBC05", "#34A853"]));
  // Zero external image requests inside the button
  expect(button.querySelector("img")).toBeNull();
}

describe("Google OAuth verification prerequisites (#171)", () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    setPlatformOverrideForTest(null);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    container?.remove();
    container = null;
    setPlatformOverrideForTest(null);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe.each<HearthPlatform>(["macos", "windows"])(
    "in-app disclosure, branded button, and secret-store parity on %s",
    (platform) => {
      it("renders exact disclosure directly above Google-branded button in first-run wizard and opens privacy link externally", async () => {
        setPlatformOverrideForTest(platform);
        const gmailApi = makeGmailApi();

        await act(async () => {
          root!.render(
            <FirstRunWizard
              config={DEFAULT_APP_CONFIG}
              accounts={[]}
              onSaveConfig={async (cfg) => cfg}
              onFinish={() => {}}
              onExploreDemo={() => {}}
              gmailSetupApi={gmailApi}
              imapSetupApi={browserImapSetupApi}
              preflightApi={preflightApi}
              secretApi={secretApi}
              initialClientStatus={OFFICIAL_CLIENT_STATUS}
            />,
          );
        });

        // Open Gmail choice card
        await act(async () => {
          container!.querySelector<HTMLButtonElement>('[data-provider-preset="gmail"]')!.click();
        });

        const card = container!.querySelector('[data-testid="google-choice-hearth-oauth"]')!;
        expect(card).not.toBeNull();

        // Platform-specific credential store copy
        const cardDesc = card.querySelector(".hearth-google-choice-desc")!;
        if (platform === "windows") {
          expect(cardDesc.textContent).toContain("Windows Credential Manager");
          expect(cardDesc.textContent).not.toContain("Keychain");
        } else {
          expect(cardDesc.textContent).toContain("macOS Keychain");
        }

        // Disclosure directly above the Sign in with Google button
        const disclosure = card.querySelector<HTMLElement>(
          '[data-testid="wizard-google-signin-disclosure"]',
        )!;
        const signInBtn = card.querySelector<HTMLButtonElement>(
          '[data-testid="hearth-google-signin-btn"]',
        )!;
        expect(disclosure).not.toBeNull();
        expect(signInBtn).not.toBeNull();
        expect(disclosure.nextElementSibling).toBe(signInBtn);
        expect(
          disclosure.compareDocumentPosition(signInBtn) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();

        const normalizedDisclosure = Array.from(
          disclosure.querySelectorAll(
            ".hearth-google-disclosure-title, .hearth-google-disclosure-p, .hearth-google-disclosure-list li, .hearth-google-disclosure-footer",
          ),
        )
          .map((el) => el.textContent?.replace(/\s+/g, " ").trim() ?? "")
          .filter(Boolean)
          .join(" ");
        expect(normalizedDisclosure).toBe(EXPECTED_DISCLOSURE_FULL);
        expect(GOOGLE_SIGNIN_DISCLOSURE_TEXT).not.toContain("gmail.send");
        expect(GOOGLE_SIGNIN_DISCLOSURE_TEXT).not.toContain("does not sell or share Google data");

        // Limited Use Policy link opens via external opener without webview navigation
        const limitedUseLink = disclosure.querySelector<HTMLAnchorElement>(
          `a[href="${GOOGLE_LIMITED_USE_POLICY_URL}"]`,
        )!;
        expect(limitedUseLink).not.toBeNull();
        expect(limitedUseLink.textContent?.trim()).toBe("Google API Services User Data Policy");

        const limitedUseClick = new MouseEvent("click", { bubbles: true, cancelable: true });
        await act(async () => {
          limitedUseLink.dispatchEvent(limitedUseClick);
        });
        expect(limitedUseClick.defaultPrevented).toBe(true);
        expect(gmailApi.openUrl).toHaveBeenCalledWith(
          "https://developers.google.com/terms/api-services-user-data-policy",
        );

        // Privacy Policy link opens via external opener without webview navigation
        const policyLink = disclosure.querySelector<HTMLAnchorElement>(
          `a[href="${PRIVACY_POLICY_URL}"]`,
        )!;
        expect(policyLink).not.toBeNull();
        expect(policyLink.textContent?.trim()).toBe("Privacy Policy");

        const clickEvent = new MouseEvent("click", { bubbles: true, cancelable: true });
        await act(async () => {
          policyLink.dispatchEvent(clickEvent);
        });
        expect(clickEvent.defaultPrevented).toBe(true);
        expect(gmailApi.openUrl).toHaveBeenCalledWith("https://hearthmail.app/privacy.html");

        // Official Google-branded button
        assertGoogleBrandedButton(signInBtn);
      });

      it("renders exact disclosure directly above Google-branded button in Settings > Accounts & Connections", async () => {
        setPlatformOverrideForTest(platform);
        const gmailApi = makeGmailApi();
        const connectionsApi = makeConnectionsApi();

        await act(async () => {
          root!.render(
            <AccountsConnectionsSettings
              accounts={[]}
              gmailSetupApi={gmailApi}
              imapSetupApi={browserImapSetupApi}
              connectionsApi={connectionsApi}
              initialClientStatus={OFFICIAL_CLIENT_STATUS}
            />,
          );
        });

        // Platform-specific credential store copy
        const sub = container!.querySelector(".hearth-page-sub")!;
        if (platform === "windows") {
          expect(sub.textContent).toContain("Windows Credential Manager");
          expect(sub.textContent).not.toContain("Keychain");
        } else {
          expect(sub.textContent).toContain("macOS Keychain");
        }

        const box = container!.querySelector('[data-testid="settings-google-signin-box"]')!;
        expect(box).not.toBeNull();

        const disclosure = box.querySelector<HTMLElement>(
          '[data-testid="settings-google-signin-disclosure"]',
        )!;
        const signInBtn = box.querySelector<HTMLButtonElement>(
          '[data-testid="settings-hearth-google-signin-btn"]',
        )!;
        expect(disclosure).not.toBeNull();
        expect(signInBtn).not.toBeNull();
        expect(disclosure.nextElementSibling).toBe(signInBtn);
        expect(
          disclosure.compareDocumentPosition(signInBtn) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();

        const normalizedDisclosure = Array.from(
          disclosure.querySelectorAll(
            ".hearth-google-disclosure-title, .hearth-google-disclosure-p, .hearth-google-disclosure-list li, .hearth-google-disclosure-footer",
          ),
        )
          .map((el) => el.textContent?.replace(/\s+/g, " ").trim() ?? "")
          .filter(Boolean)
          .join(" ");
        expect(normalizedDisclosure).toBe(EXPECTED_DISCLOSURE_FULL);

        const limitedUseLink = disclosure.querySelector<HTMLAnchorElement>(
          `a[href="${GOOGLE_LIMITED_USE_POLICY_URL}"]`,
        )!;
        expect(limitedUseLink).not.toBeNull();
        const limitedUseClick = new MouseEvent("click", { bubbles: true, cancelable: true });
        await act(async () => {
          limitedUseLink.dispatchEvent(limitedUseClick);
        });
        expect(limitedUseClick.defaultPrevented).toBe(true);
        expect(gmailApi.openUrl).toHaveBeenCalledWith(
          "https://developers.google.com/terms/api-services-user-data-policy",
        );

        const policyLink = disclosure.querySelector<HTMLAnchorElement>(
          `a[href="${PRIVACY_POLICY_URL}"]`,
        )!;
        expect(policyLink).not.toBeNull();
        expect(policyLink.textContent?.trim()).toBe("Privacy Policy");

        const clickEvent = new MouseEvent("click", { bubbles: true, cancelable: true });
        await act(async () => {
          policyLink.dispatchEvent(clickEvent);
        });
        expect(clickEvent.defaultPrevented).toBe(true);
        expect(gmailApi.openUrl).toHaveBeenCalledWith("https://hearthmail.app/privacy.html");

        assertGoogleBrandedButton(signInBtn);
      });
    },
  );

  it("includes both dark and light theme Google branding styles via tokens.css and googleSignIn.css", async () => {
    const tokensCss = await readRepoFile("src/ui/shared/tokens.css");
    const buttonCss = await readRepoFile("src/ui/onboarding/googleSignIn.css");
    // Dark theme spec (#131314 background, #8e918f border, #e3e3e3 text)
    expect(tokensCss.toLowerCase()).toContain("--google-btn-bg: #131314;");
    expect(tokensCss.toLowerCase()).toContain("--google-btn-border: #8e918f;");
    expect(tokensCss.toLowerCase()).toContain("--google-btn-fg: #e3e3e3;");
    // Light theme spec (#ffffff background, #747775 border, #1f1f1f text)
    expect(tokensCss.toLowerCase()).toContain("--google-btn-bg: #ffffff;");
    expect(tokensCss.toLowerCase()).toContain("--google-btn-border: #747775;");
    expect(tokensCss.toLowerCase()).toContain("--google-btn-fg: #1f1f1f;");
    // Button CSS wires those branding tokens
    expect(buttonCss).toContain("var(--google-btn-bg)");
    expect(buttonCss).toContain("var(--google-btn-border)");
    expect(buttonCss).toContain("var(--google-btn-fg)");
  });

  it("keeps site/privacy.html official scopes in exact sync with HEARTH_GMAIL_SCOPES and includes required B1/B2 copy", async () => {
    const oauthRs = await readRepoFile("crates/mail-gmail/src/oauth.rs");
    const scopeConsts: Record<string, string> = {};
    for (const match of oauthRs.matchAll(
      /pub const ([A-Z0-9_]+):\s*&str\s*=\s*"(https:\/\/www\.googleapis\.com\/auth\/[^"]+)";/g,
    )) {
      scopeConsts[match[1]] = match[2];
    }
    const hearthScopesBlock = oauthRs.match(
      /pub const HEARTH_GMAIL_SCOPES:\s*&\[&str\]\s*=\s*&\[([\s\S]*?)\];/,
    );
    expect(hearthScopesBlock).not.toBeNull();
    const officialScopes = hearthScopesBlock![1]
      .split(",")
      .map((s: string) => s.trim())
      .filter(Boolean)
      .map((ident: string) => scopeConsts[ident] ?? ident.replace(/^"|"$/g, ""));

    expect(officialScopes).toEqual([
      "https://www.googleapis.com/auth/gmail.modify",
      "https://www.googleapis.com/auth/contacts.readonly",
      "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
      "https://www.googleapis.com/auth/calendar.events",
    ]);

    const privacyHtml = await readRepoFile("site/privacy.html");
    const section1 = privacyHtml.match(
      /<h2 id="google-data">[\s\S]*?(?=<h2 id="how-used">)/,
    );
    expect(section1).not.toBeNull();
    const officialScopeList = section1![0].match(/<ul>[\s\S]*?<\/ul>/);
    expect(officialScopeList).not.toBeNull();

    const listedScopes = [
      ...officialScopeList![0].matchAll(
        /<code>(https:\/\/www\.googleapis\.com\/auth\/[^<]+)<\/code>/g,
      ),
    ].map((m) => m[1]);
    expect(listedScopes).toEqual(officialScopes);
    expect(officialScopeList![0]).not.toContain("gmail.send");
    expect(officialScopeList![0]).not.toContain("contacts.other.readonly");

    // Optional Google Calendar scopes are included in the unified 4-scope list in section 1
    // and stay in exact sync with GOOGLE_CALENDAR_SCOPES.
    const calendarScopesBlock = oauthRs.match(
      /pub const GOOGLE_CALENDAR_SCOPES:\s*&\[&str\]\s*=\s*&\[([\s\S]*?)\];/,
    );
    expect(calendarScopesBlock).not.toBeNull();
    const expectedCalendarScopes = calendarScopesBlock![1]
      .split(",")
      .map((s: string) => s.trim())
      .filter(Boolean)
      .map((ident: string) => scopeConsts[ident] ?? ident.replace(/^"|"$/g, ""));
    for (const calScope of expectedCalendarScopes) {
      expect(listedScopes).toContain(calScope);
    }

    const normalize = (html: string) => {
      const doc = new DOMParser().parseFromString(html, "text/html");
      return (doc.body.textContent ?? "").replace(/\s+/g, " ").trim();
    };

    const privacyText = normalize(privacyHtml);

    // Both Limited Use sentences
    expect(privacyText).toContain(
      "Hearth Mail's use and transfer of information received from Google APIs to any other app will adhere to Google API Services User Data Policy, including the Limited Use requirements.",
    );
    expect(privacyText).toContain(
      "The use of information received from Google Workspace scopes will adhere to the Google User Data Policy, including the Limited Use requirements.",
    );

    // Updated "Human access and AI" section (no unconditional "never leaves your device" claim)
    expect(privacyText).toContain("Human access and AI");
    expect(privacyText).toContain(
      "No person at Hearth Mail can read your Google user data, because Hearth Mail operates no servers that receive, store, or proxy your data.",
    );
    expect(privacyText).not.toContain("because it never leaves your device");
    expect(privacyText).toContain("www.googleapis.com");
    expect(privacyText).not.toContain("gmail.send");
    expect(privacyText).not.toContain("your own Google Cloud OAuth client");

    // B2 Windows wording & paths in privacy.html
    expect(privacyText).toContain("macOS and Windows email client");
    expect(privacyText).toContain("macOS Keychain, or Windows Credential Manager on Windows");
    expect(privacyText).toContain(
      "~/Library/Application Support/Hearth Mail/ on macOS, or %LOCALAPPDATA%\\Hearth Mail\\ on Windows",
    );
    expect(privacyText).toContain(
      "~/Library/Application Support/Hearth Mail/config.toml on macOS, or %APPDATA%\\Hearth Mail\\config.toml on Windows",
    );
    expect(privacyText).toContain(
      "%LOCALAPPDATA%\\Hearth Mail\\ and %APPDATA%\\Hearth Mail\\ on Windows",
    );
    expect(privacyText).toContain(
      "Disconnect also deletes the Google contacts Hearth Mail imported for that account.",
    );
    expect(privacyText).not.toContain("Applies to Hearth Mail (macOS)");
    expect(privacyText).not.toContain("Open-source macOS email client");

    // B2 Windows wording in terms.html
    const termsHtml = await readRepoFile("site/terms.html");
    const termsText = normalize(termsHtml);
    expect(termsHtml).toContain("macOS and Windows desktop email client");
    expect(termsText).toContain("for macOS and Windows.");
    expect(termsText).toContain("your computer and its secure credential store");
    expect(termsText).toContain("Open-source macOS and Windows email client");
    expect(termsText).not.toContain("locally on your Mac");
    expect(termsText).not.toContain("your Mac, macOS Keychain");
    expect(termsText).not.toContain("Open-source macOS email client");
  });

  it("includes B3 'Works with Gmail' block above the footer and Mac + Windows copy on site/index.html", async () => {
    const indexHtml = await readRepoFile("site/index.html");
    const doc = new DOMParser().parseFromString(indexHtml, "text/html");

    const metaDesc = doc.querySelector('meta[name="description"]')?.getAttribute("content") ?? "";
    expect(metaDesc).toContain("Mac and Windows");

    const heroLead = doc.querySelector(".hero-lead")?.textContent?.replace(/\s+/g, " ").trim() ?? "";
    expect(heroLead).toContain("Mac and Windows");

    const gmailSection = doc.querySelector("#works-with-gmail");
    const footer = doc.querySelector("footer.site-footer");
    expect(gmailSection).not.toBeNull();
    expect(footer).not.toBeNull();
    expect(
      gmailSection!.compareDocumentPosition(footer!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    const gmailText = gmailSection!.textContent!.replace(/\s+/g, " ").trim();
    expect(gmailText).toContain("Works with Gmail.");
    expect(gmailText).toContain("no Google Cloud project required");
    expect(gmailText).toContain("Google API Services User Data Policy, including the Limited Use requirements.");

    const policyLink = gmailSection!.querySelector<HTMLAnchorElement>(
      'a[href="https://developers.google.com/terms/api-services-user-data-policy"]',
    );
    const privacyLink = gmailSection!.querySelector<HTMLAnchorElement>('a[href="/privacy.html"]');
    expect(policyLink?.textContent?.trim()).toBe("Google API Services User Data Policy");
    expect(privacyLink?.textContent?.trim()).toBe("Privacy Policy");
    expect(indexHtml).not.toContain("gmail.send");
  });

  it("keeps README.md, site/privacy.html, site/index.html, and iOS aligned on the exact four data scopes and removes misleading claims", async () => {
    const approvedScopes = [
      "https://www.googleapis.com/auth/gmail.modify",
      "https://www.googleapis.com/auth/contacts.readonly",
      "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
      "https://www.googleapis.com/auth/calendar.events",
    ];
    const readme = await readRepoFile("README.md");
    const privacyHtml = await readRepoFile("site/privacy.html");
    const indexHtml = await readRepoFile("site/index.html");
    const downloadHtml = await readRepoFile("site/download.html");
    const iosSession = await readRepoFile("ios/HearthMail/Sources/Connections/GoogleSession.swift");
    const iosContacts = await readRepoFile(
      "ios/HearthMail/Sources/Connections/GoogleContactsClient.swift",
    );
    const iosSetup = await readRepoFile("ios/HearthMail/Sources/App/InboxSetup.swift");

    expect(readme).toContain("Hearth Mail");
    expect(privacyHtml).toContain("Hearth Mail");
    expect(indexHtml).toContain("Hearth Mail");

    for (const scope of approvedScopes) {
      expect(readme).toContain(scope);
      expect(privacyHtml).toContain(scope);
      expect(iosSession).toContain(scope);
    }

    for (const forbidden of [
      "contacts.other.readonly",
      "/v1/otherContacts",
      "otherContacts",
      "gmail.send",
      "mail.google.com",
      "client_secret.json",
      "credentials.json",
      "Hearth has no servers and does not sell or share Google data",
      "Hearth never sees your mail",
      "Your data never leaves your Mac",
      "No third parties ever receive your data",
      "Google data is never shared",
      "Everything always happens locally",
    ]) {
      expect(readme).not.toContain(forbidden);
      expect(privacyHtml).not.toContain(forbidden);
      expect(indexHtml).not.toContain(forbidden);
      expect(downloadHtml).not.toContain(forbidden);
      expect(iosContacts).not.toContain(forbidden);
    }

    // Desktop & iOS disclosure files both include required Limited Use & Privacy Policy links
    expect(iosSetup).toContain("https://hearthmail.app/privacy.html");
    expect(iosSetup).toContain("https://developers.google.com/terms/api-services-user-data-policy");
    expect(iosSetup).toContain("Hearth Mail does not sell your Google user data.");
    expect(privacyHtml).toContain("Google Calendar and CalDAV sync");
    expect(readme).not.toContain("include_granted_scopes");
    expect(privacyHtml).not.toContain("include_granted_scopes");
    expect(indexHtml).not.toContain("include_granted_scopes");
  });

  it("fresh onboarding defaults both AI Sorter and AI Drafting to Off and Google sign-in never enables cloud AI", async () => {
    const savedConfigs: (typeof DEFAULT_APP_CONFIG)[] = [];
    await act(async () => {
      root!.render(
        <FirstRunWizard
          config={DEFAULT_APP_CONFIG}
          accounts={[]}
          initialStep="classifier"
          onSaveConfig={async (cfg) => {
            savedConfigs.push(cfg);
            return cfg;
          }}
          onFinish={() => {}}
          onExploreDemo={() => {}}
          gmailSetupApi={makeGmailApi()}
          imapSetupApi={browserImapSetupApi}
          preflightApi={preflightApi}
          secretApi={secretApi}
          initialClientStatus={OFFICIAL_CLIENT_STATUS}
        />,
      );
    });

    // Step 2 (Sorter): "No AI sorting" is selected by default on fresh installs
    const sorterRadios = [...container!.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    const offSorter = sorterRadios.find((r) => r.textContent?.includes("No AI sorting"))!;
    expect(offSorter).toBeTruthy();
    expect(offSorter.getAttribute("aria-checked")).toBe("true");

    const toDrafting = [...container!.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Continue to Drafting",
    )!;
    await act(async () => {
      toDrafting.click();
    });
    expect(savedConfigs[0].classifier.active).toBe("off");

    // Step 3 (Drafting): "Off — draft manually" is selected by default on fresh installs
    const draftingRadios = [...container!.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    const offDrafting = draftingRadios.find((r) =>
      r.textContent?.includes("Off — draft manually"),
    )!;
    const cloudDrafting = draftingRadios.find((r) =>
      r.textContent?.includes("Cloud OpenAI-Compatible API"),
    )!;
    expect(offDrafting.getAttribute("aria-checked")).toBe("true");
    expect(cloudDrafting.getAttribute("aria-checked")).toBe("false");

    const toLayout = [...container!.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Continue to Layout",
    )!;
    await act(async () => {
      toLayout.click();
    });
    expect(savedConfigs[1].drafting.active).toBe("off");
  });
});
