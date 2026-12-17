// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account } from "../../../contracts";
import { DEFAULT_APP_CONFIG } from "../../settings/configUtils";
import { SendingSettings } from "../../settings/SendingSettings";
import {
  ACCOUNT_SIGNATURES_STORAGE_KEY,
  formatSignatureHtml,
  formatSignaturePlainText,
  getAccountSignature,
  listAccountSignatures,
  setAccountSignature,
  useAccountSignature,
} from "../signatureStore";

const SAMPLE_ACCOUNTS: Account[] = [
  {
    id: "acc-work",
    provider: "gmail",
    email: "alex@example.com",
    display_name: "Alex Chen",
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
  },
  {
    id: "acc-personal",
    provider: "imap",
    email: "alex.home@example.com",
    display_name: null,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
  },
];

describe("signatureStore and SendingSettings signature UI", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  });

  it("defaults to empty string and persists per-account signatures in localStorage", () => {
    expect(getAccountSignature("acc-work")).toBe("");
    expect(listAccountSignatures()).toEqual({});

    setAccountSignature("acc-work", "Alex Chen\nProduct Lead");
    setAccountSignature("acc-personal", "Best,\nAlex");

    expect(getAccountSignature("acc-work")).toBe("Alex Chen\nProduct Lead");
    expect(getAccountSignature("acc-personal")).toBe("Best,\nAlex");
    expect(listAccountSignatures()).toEqual({
      "acc-work": "Alex Chen\nProduct Lead",
      "acc-personal": "Best,\nAlex",
    });

    const stored = JSON.parse(
      localStorage.getItem(ACCOUNT_SIGNATURES_STORAGE_KEY) ?? "{}",
    );
    expect(stored).toEqual({
      "acc-work": "Alex Chen\nProduct Lead",
      "acc-personal": "Best,\nAlex",
    });

    // Clearing to whitespace removes the stored entry and restores default ""
    setAccountSignature("acc-work", "   \n  ");
    expect(getAccountSignature("acc-work")).toBe("");
    expect(listAccountSignatures()).toEqual({
      "acc-personal": "Best,\nAlex",
    });
  });

  it("formats plain text and safely escapes/sanitizes HTML signatures", () => {
    expect(formatSignaturePlainText("")).toBe("");
    expect(formatSignaturePlainText("   \n  ")).toBe("");
    expect(formatSignaturePlainText("Alex Chen\r\nHearth Mail")).toBe(
      "\n\n--\nAlex Chen\nHearth Mail",
    );
    // Avoids duplicating leading "--" delimiter
    expect(formatSignaturePlainText("--\nAlex Chen")).toBe("\n\n--\nAlex Chen");

    expect(formatSignatureHtml("")).toBe("");
    expect(formatSignatureHtml("Alex Chen\nHearth Mail")).toBe(
      "<p>--<br>Alex Chen<br>Hearth Mail</p>",
    );
    expect(formatSignatureHtml("--\nAlex Chen")).toBe("<p>--<br>Alex Chen</p>");

    // Preserves angle-bracket email addresses and ampersands while neutralizing XSS payloads
    const unsafe =
      'Alex <alex@example.com> & Co\n<script>alert("xss")</script>\n<img src=x onerror="evil()">';
    const html = formatSignatureHtml(unsafe);
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).toContain("Alex &lt;alex@example.com&gt; &amp; Co");
    expect(html).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");
    expect(html).toContain("&lt;img src=x onerror=&quot;evil()&quot;&gt;");

    // Verify only allowlisted <p> and <br> tags exist when parsed into DOM
    const doc = new DOMParser().parseFromString(html, "text/html");
    const tags = Array.from(doc.body.querySelectorAll("*")).map((el) =>
      el.tagName.toLowerCase(),
    );
    expect(tags.every((tag) => tag === "p" || tag === "br")).toBe(true);
  });

  it("syncs useAccountSignature across same-tab writes and cross-tab storage events", () => {
    function Probe({ accountId }: { accountId: string }) {
      const sig = useAccountSignature(accountId);
      return createElement("div", { "data-testid": "sig-probe" }, sig || "(none)");
    }

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);

    act(() => {
      root.render(createElement(Probe, { accountId: "acc-work" }));
    });
    expect(host.querySelector('[data-testid="sig-probe"]')?.textContent).toBe(
      "(none)",
    );

    act(() => {
      setAccountSignature("acc-work", "Alex Chen");
    });
    expect(host.querySelector('[data-testid="sig-probe"]')?.textContent).toBe(
      "Alex Chen",
    );

    // Simulate cross-tab storage event
    act(() => {
      localStorage.setItem(
        ACCOUNT_SIGNATURES_STORAGE_KEY,
        JSON.stringify({ "acc-work": "Alex Chen — Updated in another tab" }),
      );
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: ACCOUNT_SIGNATURES_STORAGE_KEY,
        }),
      );
    });
    expect(host.querySelector('[data-testid="sig-probe"]')?.textContent).toBe(
      "Alex Chen — Updated in another tab",
    );

    act(() => root.unmount());
  });

  it("edits per-account signatures in SendingSettings without modifying AppConfig", () => {
    const onChange = vi.fn();
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);

    act(() => {
      root.render(
        createElement(SendingSettings, {
          config: DEFAULT_APP_CONFIG,
          accounts: SAMPLE_ACCOUNTS,
          onChange,
        }),
      );
    });

    const workTab = host.querySelector<HTMLButtonElement>(
      '[data-testid="sending-signature-account-acc-work"]',
    )!;
    const personalTab = host.querySelector<HTMLButtonElement>(
      '[data-testid="sending-signature-account-acc-personal"]',
    )!;
    expect(workTab).not.toBeNull();
    expect(personalTab).not.toBeNull();

    const workInput = host.querySelector<HTMLTextAreaElement>(
      '[data-testid="sending-signature-input-acc-work"]',
    )!;
    expect(workInput).not.toBeNull();

    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )?.set;
      setter?.call(workInput, "Alex Chen\nEngineering");
      workInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    act(() => {
      personalTab.click();
    });
    const personalInput = host.querySelector<HTMLTextAreaElement>(
      '[data-testid="sending-signature-input-acc-personal"]',
    )!;
    expect(personalInput).not.toBeNull();
    expect(personalInput.value).toBe("");

    expect(getAccountSignature("acc-work")).toBe("Alex Chen\nEngineering");
    expect(getAccountSignature("acc-personal")).toBe("");
    // Signature changes stay purely local and never trigger AppConfig mutation
    expect(onChange).not.toHaveBeenCalled();

    act(() => root.unmount());
  });
});
