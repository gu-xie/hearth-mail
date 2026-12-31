import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  HEARTH_COMMANDS,
  type Account,
  type AccountHealth,
  type ConnectionsHealth,
} from "../../../contracts";
import { AccountsConnectionsSettings, DEFAULT_APP_CONFIG } from "../../settings";
import {
  EMPTY_GMAIL_CLIENT_STATUS,
  browserGmailSetupApi,
  previewConnectionsHealth,
  summarizeHealth,
  syncLabel,
  tokenLabel,
  tokenTone,
  type ConnectionsApi,
} from "../index";

const NOW = new Date("2026-12-14T20:00:00Z");

function account(id: string, email: string): Account {
  return {
    id,
    provider: "gmail",
    email,
    display_name: null,
    created_at: "2026-12-14T00:00:00Z",
    updated_at: "2026-12-14T00:00:00Z",
    last_sync_at: "2026-12-14T19:57:00Z",
  };
}

function accountHealth(overrides: Partial<AccountHealth>): AccountHealth {
  return {
    account_id: "acc-1",
    email: "one@synthetic.example",
    provider: "gmail",
    token: "valid",
    sync: "recent",
    last_sync_at: "2026-12-14T19:57:00Z",
    address_unknown: false,
    needs_attention: false,
    detail: "Connected and syncing.",
    imap_preset: null,
    imap_host: null,
    smtp_host: null,
    reconnect_required: false,
    reconnect_reason: null,
    ...overrides,
  };
}

function health(overrides: Partial<ConnectionsHealth> = {}): ConnectionsHealth {
  return {
    accounts: [accountHealth({})],
    gmail_client: { hearth_oauth_available: true },
    classifier: {
      domain: "classification",
      profile_id: "local",
      kind: "jev_compatible",
      base_url: "http://127.0.0.1:11434",
      model: "clef-flash",
      badge: {
        scope: "on_this_mac",
        host: "127.0.0.1",
        label: "Stays on this Mac",
        leaves_device: false,
        is_cloud: false,
      },
      off: false,
      blocked_by_local_only: false,
      needs_attention: false,
      detail: "Stays on this Mac",
    },
    drafting: {
      domain: "drafting",
      profile_id: "off",
      kind: "off",
      off: true,
      blocked_by_local_only: false,
      needs_attention: false,
      detail: "AI drafting is off.",
    },
    demo_mode: false,
    checked_at: NOW.toISOString(),
    ...overrides,
  };
}

const staticApi = (h: ConnectionsHealth): ConnectionsApi => ({
  getHealth: async () => h,
  removeAccount: async () => {},
  checkClassifier: async (id) => ({
    provider_id: id,
    status: "healthy",
    checked_at: NOW.toISOString(),
  }),
});

describe("connections health: summary", () => {
  it("exposes the health command", () => {
    expect(HEARTH_COMMANDS.GET_CONNECTIONS_HEALTH).toBe("get_connections_health");
  });

  it("shows four green-or-neutral chips when everything is fine", () => {
    const chips = summarizeHealth(health());
    expect(chips.map((c) => c.id)).toEqual(["mail", "client", "classifier", "drafting"]);
    expect(chips[0]).toMatchObject({ value: "1 account OK", tone: "ok" });
    expect(chips[1]).toMatchObject({ value: "Ready", tone: "ok" });
    expect(chips[2]).toMatchObject({ value: "local · Stays on this Mac", tone: "ok" });
    expect(chips[3]).toMatchObject({ value: "Off", tone: "neutral" });
  });

  it("puts attention first, then stale syncs", () => {
    const attention = summarizeHealth(
      health({
        accounts: [
          accountHealth({}),
          accountHealth({ account_id: "acc-2", token: "missing", needs_attention: true }),
        ],
      }),
    );
    expect(attention[0]).toMatchObject({ value: "1 of 2 accounts need attention", tone: "error" });

    const stale = summarizeHealth(health({ accounts: [accountHealth({ sync: "stale" })] }));
    expect(stale[0]).toMatchObject({ value: "1 account not synced recently", tone: "warn" });
  });

  it("flags unavailable Google sign-in, cloud AI and a broken AI profile", () => {
    const chips = summarizeHealth(
      health({ gmail_client: EMPTY_GMAIL_CLIENT_STATUS }),
    );
    expect(chips[1]).toMatchObject({ value: "Not included in this build", tone: "warn" });
    expect(
      summarizeHealth(health({ accounts: [], gmail_client: EMPTY_GMAIL_CLIENT_STATUS }))[1].tone,
    ).toBe("neutral");
    expect(
      summarizeHealth(
        health({ gmail_client: { hearth_oauth_available: true } }),
      )[1],
    ).toMatchObject({ label: "Google sign-in", value: "Ready", tone: "ok" });

    const base = health().classifier!;
    const jevCloud = summarizeHealth(
      health({
        classifier: {
          ...base,
          profile_id: "jev",
          kind: "jev",
          base_url: "https://api.typesafe.ai",
          badge: {
            ...base.badge!,
            scope: "external_host",
            host: "api.typesafe.ai",
            is_cloud: true,
            leaves_device: true,
            label: "Sends email text to api.typesafe.ai",
          },
        },
      }),
    );
    expect(jevCloud[2]).toMatchObject({
      value: "jev · Sends email text to api.typesafe.ai",
      tone: "warn",
    });

    const thirdPartyCloud = summarizeHealth(
      health({
        classifier: {
          ...base,
          profile_id: "openai",
          kind: "logprob",
          base_url: "https://api.openai.com/v1",
          badge: {
            ...base.badge!,
            scope: "external_host",
            host: "api.openai.com",
            is_cloud: true,
            leaves_device: true,
            label: "Sends email text to api.openai.com",
          },
        },
      }),
    );
    expect(thirdPartyCloud[2]).toMatchObject({
      value: "openai · Sends email text to api.openai.com",
      tone: "warn",
    });

    const missingKey = summarizeHealth(
      health({
        classifier: { ...base, profile_id: "jev", kind: "jev", needs_attention: true, detail: "No API key in Keychain (hearth.jev)." },
      }),
    );
    expect(missingKey[2]).toMatchObject({
      value: "jev: No API key in Keychain (hearth.jev).",
      tone: "error",
    });
    expect(summarizeHealth(health({ classifier: null }))[2].tone).toBe("error");
  });

  it("labels tokens and sync times", () => {
    expect(tokenLabel("refreshable")).toBe("Signed in");
    expect(tokenTone("missing")).toBe("error");
    expect(tokenTone("demo")).toBe("neutral");
    expect(syncLabel("never", null, NOW)).toBe("Never synced");
    expect(syncLabel("recent", "2026-12-14T19:59:50Z", NOW)).toBe("Synced just now");
    expect(syncLabel("recent", "2026-12-14T19:57:00Z", NOW)).toBe("Synced 3 min ago");
    expect(syncLabel("stale", "2026-12-14T15:00:00Z", NOW)).toBe("Synced 5 h ago");
    expect(syncLabel("stale", "2026-12-10T20:00:00Z", NOW)).toBe("Synced 4 days ago");
  });

  it("builds a browser preview from demo accounts and config", () => {
    const preview = previewConnectionsHealth([account("acc-1", "one@synthetic.example")], DEFAULT_APP_CONFIG, NOW);
    expect(preview.demo_mode).toBe(true);
    expect(preview.accounts[0].token).toBe("demo");
    expect(preview.classifier?.profile_id).toBe("off");
    expect(preview.drafting?.off).toBe(true);
    expect(summarizeHealth(preview)[0]).toMatchObject({ value: "1 demo account", tone: "neutral" });
  });
});

describe("connections health: Accounts & Connections tab", () => {
  const render = (h: ConnectionsHealth, accounts: Account[]) =>
    renderToStaticMarkup(
      <AccountsConnectionsSettings
        accounts={accounts}
        gmailSetupApi={browserGmailSetupApi}
        initialClientStatus={{ hearth_oauth_available: true }}
        connectionsApi={staticApi(h)}
        initialHealth={h}
      />,
    );

  it("renders the health bar with token and sync status per account", () => {
    const html = render(health(), [account("acc-1", "one@synthetic.example")]);
    expect(html).toContain('aria-label="Connection health"');
    expect(html).toContain("1 account OK");
    expect(html).toContain("Signed in");
    expect(html).toContain("Connected and syncing.");
    expect(html).toContain("Test sorting server");
    expect(html).not.toContain("Reconnect");
  });

  it("renders amber Connection diagnostics summary when cloud Jev sorting is active", () => {
    const base = health().classifier!;
    const jevHealth = health({
      classifier: {
        ...base,
        profile_id: "jev",
        kind: "jev",
        base_url: "https://api.typesafe.ai",
        badge: {
          scope: "external_host",
          host: "api.typesafe.ai",
          label: "Sends email text to api.typesafe.ai",
          leaves_device: true,
          is_cloud: true,
        },
        detail: "Sends email text to api.typesafe.ai",
      },
    });
    const html = render(jevHealth, [account("acc-1", "one@synthetic.example")]);
    expect(html).toContain("jev · Sends email text to api.typesafe.ai");
    expect(html).toContain('class="hearth-health-chip warn"');
    expect(html).not.toContain("Jev Cloud connected");
  });

  it("offers Reconnect for signed-out accounts and Disconnect for placeholder ones", () => {
    const h = health({
      accounts: [
        accountHealth({
          account_id: "acc-out",
          email: "out@synthetic.example",
          token: "missing",
          needs_attention: true,
          detail: "Signed out: the Keychain has no usable token. Connect Gmail again with this address.",
        }),
        accountHealth({
          account_id: "acc-legacy",
          email: "Gmail account",
          address_unknown: true,
          needs_attention: true,
          detail: "Saved without its Gmail address, so a new sign-in can't update it. Disconnect it and connect Gmail again.",
        }),
      ],
    });
    const html = render(h, [
      account("acc-out", "out@synthetic.example"),
      account("acc-legacy", "Gmail account"),
    ]);
    expect(html).toContain("2 of 2 accounts need attention");
    expect(html).toContain("Signed out");
    expect(html.match(/>Reconnect</g)?.length).toBe(1);
    expect(html).toContain("Disconnect it and connect Gmail again.");
    expect(html).toContain("hearth-account-row attention");
    expect(html).toContain('class="hearth-btn small primary">Disconnect');
  });

  it("marks retry_exhausted (>1 hour) accounts as needing attention and offers Reconnect", () => {
    const h = health({
      accounts: [
        accountHealth({
          account_id: "acc-retry",
          email: "retry@synthetic.example",
          token: "refreshable",
          sync: "stale",
          needs_attention: false,
          needs_user_action: true,
          action_reason: "retry_exhausted",
          first_failed_at: "2026-12-14T18:30:00Z",
          pending_ops_count: 2,
          detail: "",
        }),
      ],
    });
    expect(summarizeHealth(h)[0]).toMatchObject({
      value: "1 of 1 account needs attention",
      tone: "error",
    });
    const html = render(h, [account("acc-retry", "retry@synthetic.example")]);
    expect(html).toContain("hearth-account-row attention");
    expect(html).toContain("Sync paused for over an hour. Local mail and pending changes are preserved.");
    expect(html).toContain('data-testid="settings-reconnect-gmail-btn-acc-retry"');
  });
});
