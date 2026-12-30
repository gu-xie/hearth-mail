import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { NetworkLogEntry } from "../../../contracts";
import {
  NetworkLogView,
  PrivacyBadge,
  badgeClassForScope,
  classifyEndpointPrivacy,
  classifyNetworkEntryPrivacy,
  filterNetworkLog,
  formatByteCount,
  formatLatencyMs,
  getClassifierProfilePrivacyBadge,
  getDraftProfilePrivacyBadge,
  groupNetworkLogByDestination,
  isEntryRepair,
  isEntryRetried,
  isEntryThrottled,
  mergeNetworkLogEntry,
  offlinePrivacyBadge,
  PRIVACY_POLICY_URL,
  summarizeNetworkLog,
  summarizeQuotaAndRepair,
  summarizeTrafficDistribution,
} from "../index";

const SAMPLE_ENTRIES: NetworkLogEntry[] = [
  {
    id: "log-1",
    purpose: "classify",
    provider_id: "local",
    method: "POST",
    host: "127.0.0.1:11434",
    path: "/v1/decide",
    status_code: 200,
    bytes_sent: 512,
    bytes_received: 240,
    duration_ms: 14,
    user_approved: false,
    error: null,
    created_at: "2026-12-14T10:15:00.000Z",
  },
  {
    id: "log-2",
    purpose: "draft",
    provider_id: "strix",
    method: "POST",
    host: "192.168.1.42:8081",
    path: "/v1/chat/completions",
    status_code: 200,
    bytes_sent: 1840,
    bytes_received: 920,
    duration_ms: 62,
    user_approved: false,
    error: null,
    created_at: "2026-12-14T10:18:00.000Z",
  },
  {
    id: "log-3",
    purpose: "classify",
    provider_id: "jev",
    method: "POST",
    host: "api.jev.ai",
    path: "/v1/decide",
    status_code: 503,
    bytes_sent: 740,
    bytes_received: 64,
    duration_ms: 410,
    user_approved: true,
    error: "upstream service unavailable",
    created_at: "2026-12-14T10:20:00.000Z",
  },
  {
    id: "log-4",
    purpose: "mail_send",
    provider_id: "gmail",
    method: "POST",
    host: "gmail.googleapis.com",
    path: "/gmail/v1/users/me/messages/send",
    status_code: 200,
    bytes_sent: 2048,
    bytes_received: 420,
    duration_ms: 185,
    user_approved: true,
    error: null,
    created_at: "2026-12-14T10:25:00.000Z",
  },
];

describe("URL privacy badge computation", () => {
  it("classifies loopback endpoints as Stays on this Mac", () => {
    for (const url of [
      "http://localhost:11434",
      "http://127.0.0.1:11434",
      "http://[::1]:11434",
      "http://ollama.localhost:11434/v1",
    ]) {
      const badge = classifyEndpointPrivacy(url);
      expect(badge.scope).toBe("on_this_mac");
      expect(badge.label).toBe("Stays on this Mac");
      expect(badge.leaves_device).toBe(false);
      expect(badge.is_cloud).toBe(false);
    }
  });

  it("classifies RFC1918 and .local LAN endpoints as Stays on your network", () => {
    for (const url of [
      "http://10.0.0.5:8081",
      "http://192.168.1.42:8081",
      "http://192.168.1.5:8080/v1",
      "http://172.16.5.10:11434",
      "http://strix.local:8081",
      "http://[fd00::1]:8081",
    ]) {
      const badge = classifyEndpointPrivacy(url);
      expect(badge.scope).toBe("on_your_network");
      expect(badge.label).toBe("Stays on your network");
      expect(badge.leaves_device).toBe(true);
      expect(badge.is_cloud).toBe(false);
    }
  });

  it("classifies Jev cloud endpoints as external cloud with generic amber badge", () => {
    for (const [url, expectedHost] of [
      ["https://api.typesafe.ai/v1", "api.typesafe.ai"],
      ["https://api.jev.ai/v1", "api.jev.ai"],
    ] as const) {
      const badge = classifyEndpointPrivacy(url);
      expect(badge.scope).toBe("external_host");
      expect(badge.host).toBe(expectedHost);
      expect(badge.label).toBe("Sends email text");
      expect(badge.leaves_device).toBe(true);
      expect(badge.is_cloud).toBe(true);
      expect(badgeClassForScope(badge.scope, badge.host)).toBe("badge-cloud");
    }
  });

  it("classifies third-party external cloud endpoints with generic label and exact host metadata", () => {
    const badge = classifyEndpointPrivacy("https://api.openai.com/v1");
    expect(badge.scope).toBe("external_host");
    expect(badge.host).toBe("api.openai.com");
    expect(badge.label).toBe("Sends email text");
    expect(badge.leaves_device).toBe(true);
    expect(badge.is_cloud).toBe(true);
    expect(badgeClassForScope(badge.scope, badge.host)).toBe("badge-cloud");
  });

  it("rejects invalid or hostless URLs", () => {
    expect(() => classifyEndpointPrivacy("not-a-url")).toThrow();
    expect(() => classifyEndpointPrivacy("file:///tmp/test")).toThrow();
  });

  it("computes classifier and drafting profile badges from URL and kind", () => {
    expect(getClassifierProfilePrivacyBadge({ kind: "off" })).toEqual(
      offlinePrivacyBadge(),
    );
    expect(
      getClassifierProfilePrivacyBadge({ kind: "jev", model: "jev-latest" })?.label,
    ).toBe("Sends email text");
    expect(
      getClassifierProfilePrivacyBadge({
        kind: "jev",
        base_url: "https://api.jev.ai",
        model: "jev-latest",
      })?.label,
    ).toBe("Sends email text");
    expect(
      getDraftProfilePrivacyBadge({
        kind: "openai_compatible",
        base_url: "http://192.168.1.42:8081/v1",
      })?.label,
    ).toBe("Stays on your network");
    expect(
      getDraftProfilePrivacyBadge({
        kind: "openai_compatible",
        base_url: "https://api.openai.com/v1",
      })?.label,
    ).toBe("Sends email text");
  });
});

describe("Network log filtering and summarization", () => {
  it("classifies network entry badges by caller tag rather than host alone", () => {
    expect(classifyNetworkEntryPrivacy(SAMPLE_ENTRIES[0])?.scope).toBe(
      "on_this_mac",
    );
    expect(classifyNetworkEntryPrivacy(SAMPLE_ENTRIES[1])?.scope).toBe(
      "on_your_network",
    );
    expect(classifyNetworkEntryPrivacy(SAMPLE_ENTRIES[2])?.scope).toBe(
      "external_host",
    );
    expect(classifyNetworkEntryPrivacy(SAMPLE_ENTRIES[2])?.label).toBe(
      "Sends email text",
    );
    // Gmail mail_send carries no privacy badge
    expect(classifyNetworkEntryPrivacy(SAMPLE_ENTRIES[3])).toBeNull();
  });

  it("filters entries by scope, purpose, and search query", () => {
    expect(filterNetworkLog(SAMPLE_ENTRIES, { scope: "on_this_mac" })).toHaveLength(1);
    expect(filterNetworkLog(SAMPLE_ENTRIES, { scope: "on_your_network" })).toHaveLength(1);
    expect(filterNetworkLog(SAMPLE_ENTRIES, { scope: "external_host" })).toHaveLength(1);
    expect(filterNetworkLog(SAMPLE_ENTRIES, { scope: "other" })).toHaveLength(1);

    expect(filterNetworkLog(SAMPLE_ENTRIES, { purpose: "mail_send" })).toHaveLength(1);
    expect(filterNetworkLog(SAMPLE_ENTRIES, { purpose: "classify" })).toHaveLength(2);

    expect(
      filterNetworkLog(SAMPLE_ENTRIES, { search: "unavailable" }).map((e) => e.id),
    ).toEqual(["log-3"]);
    expect(
      filterNetworkLog(SAMPLE_ENTRIES, { search: "192.168.1.42" }).map((e) => e.id),
    ).toEqual(["log-2"]);
  });

  it("summarizes counts, bytes, errors, and merges live entries without duplicates", () => {
    const summary = summarizeNetworkLog(SAMPLE_ENTRIES);
    expect(summary).toEqual({
      total: 4,
      onThisMac: 1,
      onYourNetwork: 1,
      externalHost: 1,
      other: 1,
      bytesSent: 5140,
      bytesReceived: 1644,
      errorCount: 1,
      approvedCount: 2,
    });

    const updated = mergeNetworkLogEntry(SAMPLE_ENTRIES, {
      ...SAMPLE_ENTRIES[2],
      status_code: 200,
      error: null,
    });
    expect(updated).toHaveLength(4);
    expect(updated[0].id).toBe("log-3");
    expect(updated[0].status_code).toBe(200);
    expect(formatByteCount(1536)).toBe("1.5 KB");
    expect(formatLatencyMs(42)).toBe("42 ms");
    expect(formatLatencyMs(1250)).toBe("1.25 s");
  });

  it("computes traffic distribution and destination summaries counting only AI/unknown external traffic as Sends email text", () => {
    const dist = summarizeTrafficDistribution(SAMPLE_ENTRIES);
    expect(dist).toEqual({
      total: 4,
      onThisMac: 1,
      onYourNetwork: 1,
      externalCloud: 1,
      other: 1,
      bytesSent: 5140,
      bytesReceived: 1644,
      avgLatencyMs: 168,
      errorCount: 1,
      activeDestinations: 4,
    });

    const groups = groupNetworkLogByDestination([
      ...SAMPLE_ENTRIES,
      {
        ...SAMPLE_ENTRIES[2],
        id: "log-5",
        status_code: 200,
        error: null,
        duration_ms: 90,
        bytes_sent: 260,
        created_at: "2026-12-14T10:30:00.000Z",
      },
    ]);
    expect(groups).toHaveLength(4);
    expect(groups[0].host).toBe("api.jev.ai");
    expect(groups[0].badge?.label).toBe("Sends email text");
    expect(groups[0].requestCount).toBe(2);
    expect(groups[0].bytesSent).toBe(1000);
    expect(groups[0].avgLatencyMs).toBe(250);
    expect(groups[0].errorCount).toBe(1);
    expect(groups[0].lastActivityAt).toBe("2026-12-14T10:30:00.000Z");

    const gmailGroup = groups.find((g) => g.host === "gmail.googleapis.com")!;
    expect(gmailGroup.badge).toBeNull();
  });
});

describe("Privacy UI SSR smoke tests", () => {
  it("renders PrivacyBadge green only for On This Mac, blue for LAN, and generic amber Sends email text for all cloud hosts including Jev", () => {
    const macHtml = renderToStaticMarkup(
      createElement(PrivacyBadge, {
        badge: classifyEndpointPrivacy("http://127.0.0.1:11434"),
      }),
    );
    expect(macHtml).toContain("Stays on this Mac");
    expect(macHtml).toContain("badge-mac");

    const lanHtml = renderToStaticMarkup(
      createElement(PrivacyBadge, {
        badge: classifyEndpointPrivacy("http://192.168.1.42:8081"),
      }),
    );
    expect(lanHtml).toContain("Stays on your network");
    expect(lanHtml).toContain("badge-lan");

    const jevHtml = renderToStaticMarkup(
      createElement(PrivacyBadge, {
        badge: classifyEndpointPrivacy("https://api.typesafe.ai"),
      }),
    );
    expect(jevHtml).toContain("Sends email text");
    expect(jevHtml).not.toContain("Sends email text to ");
    expect(jevHtml).toContain("badge-cloud");
    expect(jevHtml).not.toContain("badge-mac");
    expect(jevHtml).not.toContain("Default Jev Cloud sorting");
    expect(jevHtml).not.toContain("data-jev-default");

    const openaiHtml = renderToStaticMarkup(
      createElement(PrivacyBadge, {
        badge: classifyEndpointPrivacy("https://api.openai.com/v1"),
      }),
    );
    expect(openaiHtml).toContain("Sends email text");
    expect(openaiHtml).not.toContain("Sends email text to ");
    expect(openaiHtml).toContain("badge-cloud");
    expect(PRIVACY_POLICY_URL).toBe("https://hearthmail.app/privacy.html");
  });

  it("renders NetworkLogView as a grouped dashboard with KPI cards, distribution bar, and collapsed raw log", () => {
    const html = renderToStaticMarkup(
      createElement(NetworkLogView, {
        entries: SAMPLE_ENTRIES,
        autoSync: false,
      }),
    );
    expect(html).toContain("What Left My Mac");
    expect(html).toContain("Total Requests");
    expect(html).toContain("Total Data Sent");
    expect(html).toContain("Avg Latency");
    expect(html).toContain("Active Destinations");
    expect(html).toContain("Traffic Distribution");
    expect(html).toContain("On This Mac");
    expect(html).not.toContain("Jev Cloud");
    expect(html).toContain("Local Network");
    expect(html).toContain("Sends email text");
    expect(html).toContain("Mail &amp; App");
    expect(html).toContain("127.0.0.1:11434");
    expect(html).toContain("192.168.1.42:8081");
    expect(html).toContain("api.jev.ai");
    expect(html).toContain("gmail.googleapis.com");
    expect(html).toContain("Classification");
    expect(html).toContain("Drafting");
    expect(html).toContain("Mail Send");
    expect(html).toContain("User Approved");
    expect(html).toContain("Inspect recent requests");
    expect(html).toContain('<details class="hearth-net-raw-disclosure">');
    expect(html).not.toContain("Sends email text to ");
    expect(html).not.toContain("Sends email text to gmail.googleapis.com");
  });

  it("renders throttled/retried badges, archive repair counts, and filters quota/repair entries in What Left My Mac", () => {
    const quotaEntries: NetworkLogEntry[] = [
      ...SAMPLE_ENTRIES,
      {
        id: "log-throttled",
        purpose: "mail_sync",
        provider_id: "gmail",
        method: "GET",
        host: "gmail.googleapis.com",
        path: "/gmail/v1/users/me/threads/t1",
        status_code: 403,
        bytes_sent: 120,
        bytes_received: 240,
        duration_ms: 95,
        user_approved: false,
        error: "Quota exceeded for quota metric 'Units per minute per user'",
        throttled: true,
        retry_attempt: 2,
        created_at: "2026-12-14T10:30:00.000Z",
      },
      {
        id: "log-repair",
        purpose: "mail_mutation",
        provider_id: "gmail",
        method: "REPAIR",
        host: "gmail.googleapis.com",
        path: "/repair/archive-sync",
        status_code: 200,
        bytes_sent: 0,
        bytes_received: 0,
        duration_ms: 420,
        user_approved: false,
        error: null,
        repair_count: 14,
        created_at: "2026-12-14T10:31:00.000Z",
      },
    ];

    expect(isEntryThrottled(quotaEntries[4])).toBe(true);
    expect(isEntryRetried(quotaEntries[4])).toBe(true);
    expect(isEntryRepair(quotaEntries[5])).toBe(true);

    const qr = summarizeQuotaAndRepair(quotaEntries);
    expect(qr).toEqual({
      throttledCount: 1,
      retriedCount: 1,
      repairRunCount: 1,
      repairedThreadsCount: 14,
    });

    expect(filterNetworkLog(quotaEntries, { event: "throttled" }).map((e) => e.id)).toEqual([
      "log-throttled",
    ]);
    expect(filterNetworkLog(quotaEntries, { event: "repair" }).map((e) => e.id)).toEqual([
      "log-repair",
    ]);

    const groups = groupNetworkLogByDestination(quotaEntries);
    const gmailGroup = groups.find((g) => g.host === "gmail.googleapis.com")!;
    expect(gmailGroup.throttledCount).toBe(1);
    expect(gmailGroup.retriedCount).toBe(1);
    expect(gmailGroup.repairCount).toBe(14);

    const html = renderToStaticMarkup(
      createElement(NetworkLogView, {
        entries: quotaEntries,
        autoSync: false,
      }),
    );
    expect(html).toContain("1 throttled");
    expect(html).toContain("1 retried");
    expect(html).toContain("14 archives repaired");
    expect(html).toContain("Throttled");
    expect(html).toContain("Retry #2");
    expect(html).toContain("Archive Repair");
    expect(html).toContain("14 threads repaired");
    expect(html).toContain("Throttled / Retried");
  });
});
