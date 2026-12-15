import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { NetworkLogEntry } from "../../../contracts";
import {
  NetworkLogView,
  PrivacyBadge,
  classifyEndpointPrivacy,
  classifyNetworkEntryPrivacy,
  filterNetworkLog,
  formatByteCount,
  getClassifierProfilePrivacyBadge,
  getDraftProfilePrivacyBadge,
  mergeNetworkLogEntry,
  offlinePrivacyBadge,
  summarizeNetworkLog,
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
    host: "10.110.30.99:8081",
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
      "http://10.110.30.99:8081",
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

  it("classifies external cloud endpoints with exact host", () => {
    const badge = classifyEndpointPrivacy("https://api.jev.ai/v1");
    expect(badge.scope).toBe("external_host");
    expect(badge.host).toBe("api.jev.ai");
    expect(badge.label).toBe("Sends email text to api.jev.ai");
    expect(badge.leaves_device).toBe(true);
    expect(badge.is_cloud).toBe(true);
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
    ).toBe("Sends email text to api.typesafe.ai");
    expect(
      getClassifierProfilePrivacyBadge({
        kind: "jev",
        base_url: "https://api.jev.ai",
        model: "jev-latest",
      })?.label,
    ).toBe("Sends email text to api.typesafe.ai");
    expect(
      getDraftProfilePrivacyBadge({
        kind: "openai_compatible",
        base_url: "http://10.110.30.99:8081/v1",
      })?.label,
    ).toBe("Stays on your network");
  });
});

describe("Network log filtering and summarization", () => {
  it("classifies network entry hosts accurately", () => {
    expect(classifyNetworkEntryPrivacy(SAMPLE_ENTRIES[0]).scope).toBe(
      "on_this_mac",
    );
    expect(classifyNetworkEntryPrivacy(SAMPLE_ENTRIES[1]).scope).toBe(
      "on_your_network",
    );
    expect(classifyNetworkEntryPrivacy(SAMPLE_ENTRIES[2]).scope).toBe(
      "external_host",
    );
  });

  it("filters entries by scope, purpose, and search query", () => {
    expect(filterNetworkLog(SAMPLE_ENTRIES, { scope: "on_this_mac" })).toHaveLength(1);
    expect(filterNetworkLog(SAMPLE_ENTRIES, { scope: "on_your_network" })).toHaveLength(1);
    expect(filterNetworkLog(SAMPLE_ENTRIES, { scope: "external_host" })).toHaveLength(2);

    expect(filterNetworkLog(SAMPLE_ENTRIES, { purpose: "mail_send" })).toHaveLength(1);
    expect(filterNetworkLog(SAMPLE_ENTRIES, { purpose: "classify" })).toHaveLength(2);

    expect(
      filterNetworkLog(SAMPLE_ENTRIES, { search: "unavailable" }).map((e) => e.id),
    ).toEqual(["log-3"]);
    expect(
      filterNetworkLog(SAMPLE_ENTRIES, { search: "10.110.30.99" }).map((e) => e.id),
    ).toEqual(["log-2"]);
  });

  it("summarizes counts, bytes, errors, and merges live entries without duplicates", () => {
    const summary = summarizeNetworkLog(SAMPLE_ENTRIES);
    expect(summary).toEqual({
      total: 4,
      onThisMac: 1,
      onYourNetwork: 1,
      externalHost: 2,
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
  });
});

describe("Privacy UI SSR smoke tests", () => {
  it("renders PrivacyBadge with strict URL label", () => {
    const html = renderToStaticMarkup(
      createElement(PrivacyBadge, {
        badge: classifyEndpointPrivacy("http://10.110.30.99:8081"),
      }),
    );
    expect(html).toContain("Stays on your network");
    expect(html).toContain("badge-lan");
  });

  it("renders NetworkLogView with stats, rows, user approval, and errors", () => {
    const html = renderToStaticMarkup(
      createElement(NetworkLogView, {
        entries: SAMPLE_ENTRIES,
        autoSync: false,
      }),
    );
    expect(html).toContain("What Left My Mac");
    expect(html).toContain("127.0.0.1:11434");
    expect(html).toContain("10.110.30.99:8081");
    expect(html).toContain("api.jev.ai");
    expect(html).toContain("gmail.googleapis.com");
    expect(html).toContain("User Approved");
    expect(html).toContain("upstream service unavailable");
    expect(html).toContain("Sends email text to api.jev.ai");
  });
});
