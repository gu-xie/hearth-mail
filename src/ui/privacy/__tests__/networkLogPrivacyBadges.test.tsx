// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig, ConnectionsHealth, NetworkLogEntry } from "../../../contracts";
import { summarizeHealth } from "../../onboarding/connectionsHealth";
import { EMPTY_GMAIL_CLIENT_STATUS } from "../../onboarding/gmailSetup";
import { AiSettings } from "../../settings/AiSettings";
import { DEFAULT_APP_CONFIG } from "../../settings/configUtils";
import { setPlatformOverrideForTest } from "../../shared/platform";
import {
  NetworkLogView,
  classifyNetworkEntryPrivacy,
  filterNetworkLog,
  groupNetworkLogByDestination,
  summarizeNetworkLog,
  summarizeTrafficDistribution,
} from "../index";

function makeEntry(
  overrides: Partial<NetworkLogEntry> & Pick<NetworkLogEntry, "id" | "purpose" | "provider_id" | "host">,
): NetworkLogEntry {
  return {
    method: "POST",
    path: "/v1/request",
    status_code: 200,
    bytes_sent: 256,
    bytes_received: 512,
    duration_ms: 40,
    user_approved: false,
    error: null,
    created_at: "2026-12-15T10:00:00.000Z",
    ...overrides,
  };
}

/**
 * Synthetic fixtures covering every caller tag in network_log plus an unidentified external caller.
 * Uses example.com / example.test hosts and RFC1918 192.168.x.x / TEST-NET-1 192.0.2.x addresses.
 */
const SYNTHETIC_ALL_CALLERS: NetworkLogEntry[] = [
  makeEntry({
    id: "ai-local-classify",
    purpose: "classify",
    provider_id: "local",
    host: "127.0.0.1:11434",
    path: "/v1/chat/completions",
    created_at: "2026-12-15T10:01:00.000Z",
  }),
  makeEntry({
    id: "ai-discovery-local",
    purpose: "classify",
    provider_id: "ai-discovery",
    method: "GET",
    host: "127.0.0.1:11434",
    path: "/api/tags",
    bytes_sent: 0,
    created_at: "2026-12-15T10:01:30.000Z",
  }),
  makeEntry({
    id: "ai-lan-draft",
    purpose: "draft",
    provider_id: "strix",
    host: "192.168.1.42:8081",
    path: "/v1/chat/completions",
    created_at: "2026-12-15T10:02:00.000Z",
  }),
  makeEntry({
    id: "ai-cloud-jev",
    purpose: "classify",
    provider_id: "jev",
    host: "ai.example.com",
    path: "/v1/systemone",
    user_approved: true,
    created_at: "2026-12-15T10:03:00.000Z",
  }),
  makeEntry({
    id: "ai-cloud-draft",
    purpose: "draft",
    provider_id: "openai",
    host: "draft.example.com",
    path: "/v1/chat/completions",
    user_approved: true,
    created_at: "2026-12-15T10:04:00.000Z",
  }),
  makeEntry({
    id: "gmail-sync",
    purpose: "mail_sync",
    provider_id: "gmail",
    method: "GET",
    host: "gmail.googleapis.com",
    path: "/gmail/v1/users/me/threads",
    bytes_sent: 0,
    created_at: "2026-12-15T10:05:00.000Z",
  }),
  makeEntry({
    id: "gmail-mutation-err",
    purpose: "mail_mutation",
    provider_id: "gmail",
    method: "POST",
    host: "gmail.googleapis.com",
    path: "/gmail/v1/users/me/threads/t1/modify",
    status_code: 500,
    error: "temporary backend error",
    created_at: "2026-12-15T10:05:30.000Z",
  }),
  makeEntry({
    id: "gmail-send",
    purpose: "mail_send",
    provider_id: "gmail",
    host: "gmail.googleapis.com",
    path: "/gmail/v1/users/me/messages/send",
    user_approved: true,
    created_at: "2026-12-15T10:06:00.000Z",
  }),
  makeEntry({
    id: "imap-sync",
    purpose: "mail_sync",
    provider_id: "imap",
    method: "IMAP",
    host: "imap.example.test",
    path: "FETCH",
    created_at: "2026-12-15T10:06:30.000Z",
  }),
  makeEntry({
    id: "oauth-token",
    purpose: "oauth",
    provider_id: "gmail",
    host: "oauth2.googleapis.com",
    path: "/token",
    created_at: "2026-12-15T10:07:00.000Z",
  }),
  makeEntry({
    id: "updater-manifest",
    purpose: "external_approved",
    provider_id: "hearth-updater",
    method: "GET",
    host: "github.com",
    path: "/gu-xie/hearth-mail/releases/latest/download/latest.json",
    bytes_sent: 0,
    user_approved: true,
    created_at: "2026-12-15T10:08:00.000Z",
  }),
  makeEntry({
    id: "updater-releases-api",
    purpose: "external_approved",
    provider_id: "hearth-updater",
    method: "GET",
    host: "api.github.com",
    path: "/repos/gu-xie/hearth-mail/releases",
    bytes_sent: 0,
    user_approved: true,
    status_code: 503,
    error: "service unavailable",
    created_at: "2026-12-15T10:08:30.000Z",
  }),
  makeEntry({
    id: "updater-assets",
    purpose: "external_approved",
    provider_id: "hearth-updater",
    method: "GET",
    host: "release-assets.githubusercontent.com",
    path: "/github-production-release-asset/example",
    bytes_sent: 0,
    user_approved: true,
    created_at: "2026-12-15T10:09:00.000Z",
  }),
  makeEntry({
    id: "google-contacts",
    purpose: "external_approved",
    provider_id: "google_people",
    method: "GET",
    host: "people.googleapis.com",
    path: "/v1/people/me/connections",
    bytes_sent: 0,
    user_approved: true,
    created_at: "2026-12-15T10:09:30.000Z",
  }),
  makeEntry({
    id: "unknown-external",
    purpose: "external_approved",
    provider_id: "unrecognized-caller",
    method: "POST",
    host: "192.0.2.44",
    path: "/ingest",
    user_approved: false,
    created_at: "2026-12-15T10:10:00.000Z",
  }),
];

describe("Purpose-based privacy badges across cards, raw log rows, filters, and counts", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    setPlatformOverrideForTest("macos");
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    setPlatformOverrideForTest(null);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("derives badges strictly from caller tag (purpose + provider_id), never hostname", () => {
    // Cloud AI pointed at github.com STILL gets amber "Sends email text" because caller is AI classify
    const aiOnGithub = classifyNetworkEntryPrivacy(
      makeEntry({
        id: "ai-on-github",
        purpose: "classify",
        provider_id: "jev",
        host: "github.com",
      }),
    );
    expect(aiOnGithub).toMatchObject({
      scope: "external_host",
      label: "Sends email text",
      leaves_device: true,
      is_cloud: true,
    });

    // Updater pointed at a synthetic example.test host STILL gets no badge because caller is hearth-updater
    const updaterOnExample = classifyNetworkEntryPrivacy(
      makeEntry({
        id: "updater-on-example",
        purpose: "external_approved",
        provider_id: "hearth-updater",
        host: "updates.example.test",
      }),
    );
    expect(updaterOnExample).toBeNull();

    // OAuth pointed at any host gets no badge
    expect(
      classifyNetworkEntryPrivacy(
        makeEntry({
          id: "oauth-on-example",
          purpose: "oauth",
          provider_id: "oauth",
          host: "auth.example.test",
        }),
      ),
    ).toBeNull();

    // Unidentified external caller defaults safely to amber "Sends email text"
    const unknown = classifyNetworkEntryPrivacy(
      makeEntry({
        id: "unknown-host",
        purpose: "external_approved",
        provider_id: "",
        host: "mystery.example.test",
      }),
    );
    expect(unknown).toMatchObject({
      scope: "external_host",
      label: "Sends email text",
      leaves_device: true,
      is_cloud: true,
    });
  });

  it("tags only AI and unidentified external cards and raw log rows, never Gmail, IMAP, OAuth, updater, or contacts", async () => {
    await act(async () => {
      root.render(
        createElement(NetworkLogView, {
          entries: SYNTHETIC_ALL_CALLERS,
          autoSync: false,
        }),
      );
    });

    // Never include a hostname inside any "Sends email text" badge anywhere on the page
    expect(container.textContent).not.toContain("Sends email text to ");

    // 1. Verify destination cards
    const cardByHost = (host: string) =>
      container.querySelector<HTMLElement>(`.hearth-dest-card[data-host="${host}"]`);

    const localCard = cardByHost("127.0.0.1:11434")!;
    expect(localCard.querySelector('[data-scope="on_this_mac"]')?.textContent).toBe("Stays on this Mac");

    const lanCard = cardByHost("192.168.1.42:8081")!;
    expect(lanCard.querySelector('[data-scope="on_your_network"]')?.textContent).toBe(
      "Stays on your network",
    );

    for (const host of ["ai.example.com", "draft.example.com", "192.0.2.44"]) {
      const card = cardByHost(host)!;
      const badge = card.querySelector<HTMLElement>('[data-scope="external_host"]');
      expect(badge).not.toBeNull();
      expect(badge?.classList.contains("badge-cloud")).toBe(true);
      expect(badge?.textContent).toBe("Sends email text");
    }

    for (const host of [
      "gmail.googleapis.com",
      "imap.example.test",
      "oauth2.googleapis.com",
      "github.com",
      "api.github.com",
      "release-assets.githubusercontent.com",
      "people.googleapis.com",
    ]) {
      const card = cardByHost(host)!;
      expect(card).not.toBeNull();
      expect(card.querySelector("[data-scope]")).toBeNull();
      expect(card.textContent).not.toContain("Sends email text");
    }

    // Existing error counts remain visible on cards with no privacy badge
    expect(cardByHost("gmail.googleapis.com")?.textContent).toContain("1 error");
    expect(cardByHost("api.github.com")?.textContent).toContain("1 error");

    // 2. Open "Inspect recent requests" raw HTTP call log disclosure and verify EVERY row
    const details = container.querySelector<HTMLDetailsElement>(".hearth-net-raw-disclosure")!;
    details.open = true;

    const rowById = (id: string) =>
      container.querySelector<HTMLTableRowElement>(`tr[data-entry-id="${id}"]`);

    // AI local rows
    for (const id of ["ai-local-classify", "ai-discovery-local"]) {
      const row = rowById(id)!;
      expect(row.querySelector('[data-scope="on_this_mac"]')?.textContent).toBe("Stays on this Mac");
    }
    // AI LAN row
    expect(
      rowById("ai-lan-draft")?.querySelector('[data-scope="on_your_network"]')?.textContent,
    ).toBe("Stays on your network");

    // Cloud AI + unidentified external rows carry amber "Sends email text"
    for (const id of ["ai-cloud-jev", "ai-cloud-draft", "unknown-external"]) {
      const row = rowById(id)!;
      const scopeBadge = row.querySelector<HTMLElement>('[data-scope="external_host"]');
      expect(scopeBadge?.classList.contains("badge-cloud")).toBe(true);
      expect(scopeBadge?.textContent).toBe("Sends email text");
    }

    // Gmail, IMAP, OAuth, updater, and Google Contacts rows carry NO email-text badge or tooltip
    for (const id of [
      "gmail-sync",
      "gmail-mutation-err",
      "gmail-send",
      "imap-sync",
      "oauth-token",
      "updater-manifest",
      "updater-releases-api",
      "updater-assets",
      "google-contacts",
    ]) {
      const row = rowById(id)!;
      expect(row).not.toBeNull();
      expect(row.querySelector("[data-scope]")).toBeNull();
      expect(row.querySelector(".badge-cloud")).toBeNull();
      expect(row.textContent).not.toContain("Sends email text");
      expect(row.innerHTML).not.toContain("Email data leaves");
      expect(row.querySelector(".hearth-net-scope-empty")?.textContent).toBe("—");
    }
  });

  it("updates Traffic Distribution counts and interactive scope filter chips accurately", async () => {
    const summary = summarizeNetworkLog(SYNTHETIC_ALL_CALLERS);
    expect(summary).toMatchObject({
      total: 15,
      onThisMac: 2,
      onYourNetwork: 1,
      externalHost: 3, // ai-cloud-jev, ai-cloud-draft, unknown-external ONLY
      other: 9, // gmail (3), imap (1), oauth (1), updater (3), google_people (1)
      errorCount: 2,
    });

    const dist = summarizeTrafficDistribution(SYNTHETIC_ALL_CALLERS);
    expect(dist).toMatchObject({
      total: 15,
      onThisMac: 2,
      onYourNetwork: 1,
      externalCloud: 3,
      other: 9,
      errorCount: 2,
      activeDestinations: 12,
    });

    expect(
      filterNetworkLog(SYNTHETIC_ALL_CALLERS, { scope: "external_host" }).map((e) => e.id),
    ).toEqual(["ai-cloud-jev", "ai-cloud-draft", "unknown-external"]);
    expect(
      filterNetworkLog(SYNTHETIC_ALL_CALLERS, { scope: "other" }).map((e) => e.id),
    ).toEqual([
      "gmail-sync",
      "gmail-mutation-err",
      "gmail-send",
      "imap-sync",
      "oauth-token",
      "updater-manifest",
      "updater-releases-api",
      "updater-assets",
      "google-contacts",
    ]);

    const groups = groupNetworkLogByDestination(SYNTHETIC_ALL_CALLERS);
    expect(groups.filter((g) => g.badge?.scope === "external_host").map((g) => g.host).sort()).toEqual([
      "192.0.2.44",
      "ai.example.com",
      "draft.example.com",
    ]);
    expect(groups.filter((g) => g.badge === null).map((g) => g.host).sort()).toEqual([
      "api.github.com",
      "github.com",
      "gmail.googleapis.com",
      "imap.example.test",
      "oauth2.googleapis.com",
      "people.googleapis.com",
      "release-assets.githubusercontent.com",
    ]);

    await act(async () => {
      root.render(
        createElement(NetworkLogView, {
          entries: SYNTHETIC_ALL_CALLERS,
          autoSync: false,
        }),
      );
    });

    const buttons = Array.from(
      container.querySelectorAll<HTMLButtonElement>(".hearth-pill-group .hearth-filter-btn"),
    );
    expect(buttons.map((b) => b.textContent)).toEqual([
      "All",
      "On This Mac",
      "Network",
      "Sends email text",
      "Mail & App",
    ]);

    // Click "Sends email text" filter chip: only AI cloud + unknown external cards & rows remain
    const sendsEmailBtn = buttons.find((b) => b.textContent === "Sends email text")!;
    await act(async () => {
      sendsEmailBtn.click();
    });

    const filteredCards = Array.from(container.querySelectorAll<HTMLElement>(".hearth-dest-card"));
    expect(filteredCards.map((c) => c.dataset.host).sort()).toEqual([
      "192.0.2.44",
      "ai.example.com",
      "draft.example.com",
    ]);
    const filteredRows = Array.from(
      container.querySelectorAll<HTMLTableRowElement>("tbody tr[data-entry-id]"),
    );
    expect(filteredRows.map((r) => r.dataset.entryId)).toEqual([
      "ai-cloud-jev",
      "ai-cloud-draft",
      "unknown-external",
    ]);

    // Click "Mail & App" filter chip: Gmail, IMAP, OAuth, updater, contacts with zero email-text badges
    const mailAppBtn = buttons.find((b) => b.textContent === "Mail & App")!;
    await act(async () => {
      mailAppBtn.click();
    });

    const mailAppCards = Array.from(container.querySelectorAll<HTMLElement>(".hearth-dest-card"));
    expect(mailAppCards.map((c) => c.dataset.host).sort()).toEqual([
      "api.github.com",
      "github.com",
      "gmail.googleapis.com",
      "imap.example.test",
      "oauth2.googleapis.com",
      "people.googleapis.com",
      "release-assets.githubusercontent.com",
    ]);
    for (const card of mailAppCards) {
      expect(card.querySelector("[data-scope]")).toBeNull();
    }
    const mailAppRows = Array.from(
      container.querySelectorAll<HTMLTableRowElement>("tbody tr[data-entry-id]"),
    );
    expect(mailAppRows).toHaveLength(9);
    for (const row of mailAppRows) {
      expect(row.querySelector("[data-scope]")).toBeNull();
    }
  });

  it("shows zero Sends email text count and zero badges when only Gmail, OAuth, and updater traffic exist", async () => {
    const nonAiOnly = SYNTHETIC_ALL_CALLERS.filter((e) =>
      [
        "gmail-sync",
        "oauth-token",
        "updater-manifest",
        "updater-releases-api",
        "updater-assets",
      ].includes(e.id),
    );

    const dist = summarizeTrafficDistribution(nonAiOnly);
    expect(dist.externalCloud).toBe(0);
    expect(dist.other).toBe(5);

    await act(async () => {
      root.render(
        createElement(NetworkLogView, {
          entries: nonAiOnly,
          autoSync: false,
        }),
      );
    });

    expect(container.querySelectorAll(".hearth-dest-card [data-scope]")).toHaveLength(0);
    expect(container.querySelectorAll("tbody tr [data-scope]")).toHaveLength(0);
    expect(container.querySelectorAll(".hearth-dist-seg.cloud")).toHaveLength(0);
    expect(container.querySelectorAll(".hearth-dist-seg.other")).toHaveLength(1);
  });

  it("maintains identical caller-tag privacy badge behavior on Windows with PC wording", async () => {
    setPlatformOverrideForTest("windows");

    await act(async () => {
      root.render(
        createElement(NetworkLogView, {
          entries: SYNTHETIC_ALL_CALLERS,
          autoSync: false,
        }),
      );
    });

    expect(container.textContent).toContain("What Left My PC");
    expect(container.textContent).not.toContain("What Left My Mac");

    const localCard = container.querySelector<HTMLElement>(
      '.hearth-dest-card[data-host="127.0.0.1:11434"]',
    )!;
    expect(localCard.querySelector('[data-scope="on_this_mac"]')?.textContent).toBe(
      "Stays on this PC",
    );

    const cloudCard = container.querySelector<HTMLElement>(
      '.hearth-dest-card[data-host="ai.example.com"]',
    )!;
    expect(cloudCard.querySelector('[data-scope="external_host"]')?.textContent).toBe(
      "Sends email text",
    );

    const updaterCard = container.querySelector<HTMLElement>(
      '.hearth-dest-card[data-host="github.com"]',
    )!;
    expect(updaterCard.querySelector("[data-scope]")).toBeNull();

    const oauthRow = container.querySelector<HTMLTableRowElement>(
      'tr[data-entry-id="oauth-token"]',
    )!;
    expect(oauthRow.querySelector("[data-scope]")).toBeNull();

    const localRow = container.querySelector<HTMLTableRowElement>(
      'tr[data-entry-id="ai-local-classify"]',
    )!;
    expect(localRow.querySelector('[data-scope="on_this_mac"]')?.textContent).toBe(
      "Stays on this PC",
    );

    const scopeLabels = Array.from(
      container.querySelectorAll<HTMLButtonElement>(".hearth-pill-group .hearth-filter-btn"),
    ).map((b) => b.textContent);
    expect(scopeLabels).toEqual([
      "All",
      "On This PC",
      "Network",
      "Sends email text",
      "Mail & App",
    ]);
  });

  it("renders identical generic AI badges in AI Settings and Connections Health across macOS and Windows", async () => {
    const config: AppConfig = {
      ...DEFAULT_APP_CONFIG,
      classifier: {
        ...DEFAULT_APP_CONFIG.classifier,
        profiles: {
          local: { kind: "logprob", base_url: "http://127.0.0.1:11434", model: "qwen3" },
          lan: { kind: "logprob", base_url: "http://192.168.1.42:8081", model: "qwen3" },
          cloud: { kind: "jev", base_url: "https://ai.example.com/v1", model: "jev-latest" },
        },
      },
      drafting: {
        ...DEFAULT_APP_CONFIG.drafting,
        profiles: {
          local: { kind: "openai_compatible", base_url: "http://127.0.0.1:11434/v1", model: "qwen3" },
          lan: { kind: "openai_compatible", base_url: "http://192.168.1.42:8081/v1", model: "qwen3" },
          cloud: { kind: "openai_compatible", base_url: "https://draft.example.com/v1", model: "gpt-mini" },
        },
      },
    };

    for (const [platform, expectedLocal] of [
      ["macos", "Stays on this Mac"],
      ["windows", "Stays on this PC"],
    ] as const) {
      setPlatformOverrideForTest(platform);
      for (const subtab of ["classifier", "general"] as const) {
        await act(async () => {
          root.render(
            createElement(AiSettings, {
              config,
              onChange: () => {},
              subtab,
            }),
          );
        });

        expect(container.textContent).toContain(expectedLocal);
        expect(container.textContent).toContain("Stays on your network");
        expect(container.textContent).toContain("Sends email text");
        expect(container.textContent).not.toContain("Sends email text to ");
        expect(
          container.querySelector('[data-scope="external_host"]')?.classList.contains("badge-cloud"),
        ).toBe(true);
      }

      const health: ConnectionsHealth = {
        accounts: [],
        gmail_client: EMPTY_GMAIL_CLIENT_STATUS,
        classifier: {
          domain: "classification",
          profile_id: "local",
          kind: "logprob",
          base_url: "http://127.0.0.1:11434",
          model: "qwen3",
          badge: {
            scope: "on_this_mac",
            host: "127.0.0.1",
            label: "Stays on this Mac",
            leaves_device: false,
            is_cloud: false,
          },
          off: false,
          blocked_by_local_only: false,
          keychain_item: null,
          has_secret: null,
          needs_attention: false,
          detail: "Stays on this Mac",
        },
        drafting: {
          domain: "drafting",
          profile_id: "cloud",
          kind: "openai_compatible",
          base_url: "https://draft.example.com/v1",
          model: "gpt-mini",
          badge: {
            scope: "external_host",
            host: "draft.example.com",
            label: "Sends email text",
            leaves_device: true,
            is_cloud: true,
          },
          off: false,
          blocked_by_local_only: false,
          keychain_item: null,
          has_secret: true,
          needs_attention: false,
          detail: "Sends email text",
        },
        demo_mode: false,
        checked_at: "2026-12-15T10:00:00.000Z",
      };
      const chips = summarizeHealth(health);
      expect(chips[2].value).toBe(`local · ${expectedLocal}`);
      expect(chips[3].value).toBe("cloud · Sends email text");
    }
  });
});
