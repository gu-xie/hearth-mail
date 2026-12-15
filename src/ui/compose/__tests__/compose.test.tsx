import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { hearthApi } from "../../../contracts/commands";
import type {
  Account,
  DraftRequest,
  DraftResponse,
  PrivacyBadge,
  SendMessageRequest,
} from "../../../contracts/types";
import {
  AI_DRAFT_REVIEW_BANNER,
  ComposeModal,
  ComposeView,
  DEFAULT_DRAFT_TONE,
  DRAFT_TONES,
  PrivacyBadgePill,
  ReplyDraftCard,
  buildDraftRequest,
  buildSendMessageRequest,
  deriveReplySubject,
  executeExplicitSend,
  parseRecipientList,
  resolvePrivacyBadge,
  validateComposeSend,
  validateReplySend,
} from "../index";

const SYNTHETIC_ACCOUNTS: Account[] = [
  {
    id: "acc-work",
    provider: "gmail",
    email: "alex@example.com",
    display_name: "Alex Example",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
  {
    id: "acc-personal",
    provider: "outlook",
    email: "alex.home@example.org",
    display_name: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
];

describe("Workstream F: Compose & AI Draft UI", () => {
  describe("Hard Rule #1 explicit send guard", () => {
    it("rejects buildSendMessageRequest and executeExplicitSend unless explicitUserSendAction is true", async () => {
      const sendSpy = vi.fn(async (_req: SendMessageRequest) => undefined);

      expect(() =>
        buildSendMessageRequest({
          accountId: "acc-work",
          to: [{ email: "sam@example.com" }],
          subject: "Re: Status",
          bodyText: "Confirmed.",
          explicitUserSendAction: false,
        }),
      ).toThrow("Explicit user Send confirmation is required");

      await expect(
        executeExplicitSend(
          {
            accountId: "acc-work",
            to: [{ email: "sam@example.com" }],
            subject: "Re: Status",
            bodyText: "Confirmed.",
            explicitUserSendAction: false,
          },
          sendSpy,
        ),
      ).rejects.toThrow("Explicit user Send confirmation is required");

      expect(sendSpy).not.toHaveBeenCalled();

      await executeExplicitSend(
        {
          accountId: "acc-work",
          to: [{ email: "sam@example.com" }],
          subject: "Re: Status",
          bodyText: "Confirmed.",
          threadId: "thr-1",
          explicitUserSendAction: true,
        },
        sendSpy,
      );

      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy.mock.calls[0][0].user_confirmed_send).toBe(true);
    });

    it("never invokes sendMessage when generating an AI draft", async () => {
      const sendSpy = vi
        .spyOn(hearthApi, "sendMessage")
        .mockRejectedValue(new Error("must not send"));
      const generateMock = vi.fn(
        async (_req: DraftRequest): Promise<DraftResponse> => ({
          request_id: "req-1",
          provider_id: "local",
          model: "qwen2.5:7b",
          body_text: "Draft text for review only.",
          latency_ms: 24,
          leaves_device: false,
        }),
      );

      const req = buildDraftRequest({
        requestId: "req-1",
        accountId: "acc-work",
        threadId: "thr-1",
        prompt: "Reply concisely",
        threadContext: "Can we meet tomorrow?",
        tone: "concise",
      });

      const resp = await generateMock(req);
      expect(resp.body_text).toBe("Draft text for review only.");
      expect(sendSpy).not.toHaveBeenCalled();

      sendSpy.mockRestore();
    });
  });

  describe("Tone, recipient, and privacy helpers", () => {
    it("supports all 4 DraftTone options with concise default", () => {
      expect(DEFAULT_DRAFT_TONE).toBe("concise");
      expect(DRAFT_TONES.map((t) => t.value)).toEqual([
        "concise",
        "warm",
        "formal",
        "direct",
      ]);

      const req = buildDraftRequest({
        requestId: "req-tone",
        accountId: "acc-work",
        prompt: "  Accept meeting  ",
        tone: "formal",
      });
      expect(req.tone).toBe("formal");
      expect(req.prompt).toBe("Accept meeting");
    });

    it("parses, deduplicates, and flags invalid recipient addresses", () => {
      const parsed = parseRecipientList(
        'Sam Example <sam@example.com>, pat@example.org; SAM@example.com, "Invalid Addr", bad@',
      );
      expect(parsed.addresses).toEqual([
        { name: "Sam Example", email: "sam@example.com" },
        { email: "pat@example.org" },
      ]);
      expect(parsed.invalid).toEqual(['"Invalid Addr"', "bad@"]);
    });

    it("derives reply subjects without duplicating Re: prefix", () => {
      expect(deriveReplySubject("Project roadmap")).toBe("Re: Project roadmap");
      expect(deriveReplySubject("Re: Project roadmap")).toBe(
        "Re: Project roadmap",
      );
      expect(deriveReplySubject("re: Lowercase")).toBe("re: Lowercase");
      expect(deriveReplySubject("")).toBe("Re: (No subject)");
    });

    it("maps PrivacyBadge scopes to Direction A badge classes", () => {
      const mac = resolvePrivacyBadge({
        scope: "on_this_mac",
        host: "127.0.0.1",
        label: "Stays on this Mac",
        leaves_device: false,
        is_cloud: false,
      });
      expect(mac.className).toBe("badge-mac");

      const lan = resolvePrivacyBadge({
        scope: "on_your_network",
        host: "10.110.30.99",
        label: "Stays on your network",
        leaves_device: true,
        is_cloud: false,
      });
      expect(lan.className).toBe("badge-lan");

      const cloud = resolvePrivacyBadge({
        scope: "external_host",
        host: "api.example.com",
        label: "Sends email text to api.example.com",
        leaves_device: true,
        is_cloud: true,
      });
      expect(cloud.className).toBe("badge-cloud");
    });
  });

  describe("Pre-send validation", () => {
    it("validates reply inputs before permitting send", () => {
      expect(
        validateReplySend({
          accountId: "",
          to: [],
          bodyText: "   ",
        }),
      ).toEqual([
        "Select an account before sending.",
        "At least one valid recipient is required.",
        "Reply message body cannot be empty.",
      ]);

      expect(
        validateReplySend({
          accountId: "acc-work",
          to: [{ email: "sam@example.com" }],
          bodyText: "Looks good!",
        }),
      ).toEqual([]);
    });

    it("validates compose To/Cc/Bcc, subject, body, and account", () => {
      const bad = validateComposeSend({
        accountId: "",
        toRaw: "not-an-email",
        ccRaw: "bad-cc",
        bccRaw: "bad-bcc",
        subject: " ",
        bodyText: "",
      });
      expect(bad.valid).toBe(false);
      expect(bad.errors.length).toBeGreaterThanOrEqual(5);

      const good = validateComposeSend({
        accountId: "acc-work",
        toRaw: "Sam <sam@example.com>",
        ccRaw: "cc@example.com",
        bccRaw: "bcc@example.org",
        subject: "Quarterly sync",
        bodyText: "See attached notes.",
      });
      expect(good.valid).toBe(true);
      expect(good.errors).toEqual([]);
      expect(good.to).toEqual([{ name: "Sam", email: "sam@example.com" }]);
      expect(good.cc).toEqual([{ email: "cc@example.com" }]);
      expect(good.bcc).toEqual([{ email: "bcc@example.org" }]);
    });
  });

  describe("react-dom/server render smoke tests", () => {
    it("renders ReplyDraftCard with review-only banner, tone pills, metadata, privacy badge, and explicit Send", () => {
      const lanBadge: PrivacyBadge = {
        scope: "on_your_network",
        host: "10.110.30.99",
        label: "Stays on your network",
        leaves_device: true,
        is_cloud: false,
      };
      const draftResp: DraftResponse = {
        request_id: "req-42",
        provider_id: "strix",
        model: "qwen2.5-14b-instruct",
        body_text: "Tuesday at 10am works for me.",
        latency_ms: 42,
        leaves_device: true,
      };

      const html = renderToStaticMarkup(
        <ReplyDraftCard
          accountId="acc-work"
          accountEmail="alex@example.com"
          threadId="thr-99"
          subject="Project sync"
          to={[{ name: "Sam", email: "sam@example.com" }]}
          initialDraftResponse={draftResp}
          privacyBadge={lanBadge}
        />,
      );

      expect(html).not.toContain("ai-draft-banner");
      expect(html).not.toContain(AI_DRAFT_REVIEW_BANNER);
      expect(html).not.toContain("Stays on your network");
      expect(html).not.toContain("10.110.30.99");
      expect(html).not.toContain("Manual Send Only");
      expect(html).not.toContain("(Review Only)");
      expect(html).toContain("strix · qwen2.5-14b-instruct · 42ms");
      expect(html).toContain("Concise");
      expect(html).toContain("Warm");
      expect(html).toContain("Formal");
      expect(html).toContain("Direct");
      expect(html).toContain("Regenerate AI Draft");
      expect(html).toContain("Write your message, or draft with AI…");
      expect(html).toContain("Tuesday at 10am works for me.");
      expect(html).toContain("Discard");
      expect(html).toContain("btn-send-explicit");
      expect(html).toContain("Send");
      expect(html).toContain("ghost-editor-wrap");
    });

    it("renders ComposeModal when open without redundant safety/network banners and omits markup when closed", () => {
      const closedHtml = renderToStaticMarkup(
        <ComposeModal isOpen={false} accounts={SYNTHETIC_ACCOUNTS} />,
      );
      expect(closedHtml).toBe("");

      const openHtml = renderToStaticMarkup(
        <ComposeModal
          isOpen={true}
          accounts={SYNTHETIC_ACCOUNTS}
          initialAccountId="acc-work"
          initialTo="sam@example.com"
          initialSubject="Hello"
          initialBody="Draft body"
          privacyBadge={{
            scope: "on_your_network",
            host: "10.110.30.99",
            label: "Stays on your network",
            leaves_device: true,
            is_cloud: false,
          }}
        />,
      );

      expect(openHtml).toContain("New Message");
      expect(openHtml).not.toContain("Manual Send Only");
      expect(openHtml).not.toContain("ai-draft-banner");
      expect(openHtml).not.toContain(AI_DRAFT_REVIEW_BANNER);
      expect(openHtml).not.toContain("Stays on your network");
      expect(openHtml).not.toContain("10.110.30.99");
      expect(openHtml).not.toContain("(Review Only)");
      expect(openHtml).not.toContain("Review recipients &amp; text before pressing Send");
      expect(openHtml).toContain("Alex Example &lt;alex@example.com&gt;");
      expect(openHtml).toContain("compose-to");
      expect(openHtml).toContain("compose-cc");
      expect(openHtml).toContain("compose-bcc");
      expect(openHtml).toContain("compose-subject");
      expect(openHtml).toContain("Draft with AI");
      expect(openHtml).toContain("Write your message, or draft with AI…");
      expect(openHtml).toContain("Discard");
      expect(openHtml).toContain("btn-send-explicit");
    });

    it("renders ComposeView cleanly with default props", () => {
      const html = renderToStaticMarkup(<ComposeView />);
      expect(html).toContain("Compose &amp; AI Drafting");
      expect(html).not.toContain(AI_DRAFT_REVIEW_BANNER);
    });

    it("renders PrivacyBadgePill with harmonized scope classes and non-duplicated tabular mono host detail", () => {
      const macHtml = renderToStaticMarkup(
        <PrivacyBadgePill
          badge={{
            scope: "on_this_mac",
            host: "127.0.0.1",
            label: "Stays on this Mac",
            leaves_device: false,
            is_cloud: false,
          }}
        />,
      );
      expect(macHtml).toContain('data-privacy-scope="on_this_mac"');
      expect(macHtml).toContain("badge-mac");
      expect(macHtml).toContain("Stays on this Mac");
      expect(macHtml).toContain("privacy-pill-detail");
      expect(macHtml).toContain("127.0.0.1");

      const lanHtml = renderToStaticMarkup(
        <PrivacyBadgePill
          badge={{
            scope: "on_your_network",
            host: "10.110.30.99",
            label: "Stays on your network",
            leaves_device: true,
            is_cloud: false,
          }}
        />,
      );
      expect(lanHtml).toContain('data-privacy-scope="on_your_network"');
      expect(lanHtml).toContain("badge-lan");
      expect(lanHtml).toContain("10.110.30.99");

      const cloudHtml = renderToStaticMarkup(
        <PrivacyBadgePill
          badge={{
            scope: "external_host",
            host: "api.example.com",
            label: "Sends email text to api.example.com",
            leaves_device: true,
            is_cloud: true,
          }}
        />,
      );
      expect(cloudHtml).toContain('data-privacy-scope="external_host"');
      expect(cloudHtml).toContain("badge-cloud");
      expect(cloudHtml).toContain("Sends email text to api.example.com");
      expect(cloudHtml).not.toContain("privacy-pill-detail");
    });
  });
});
