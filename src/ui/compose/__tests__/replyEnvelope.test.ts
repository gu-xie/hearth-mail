import { describe, expect, it } from "vitest";
import type { Message } from "../../../contracts/types";
import { mergeSelfEmails, messageHeader, replyCandidates, replyEnvelope } from "../helpers";

const message = (fields: Partial<Message> = {}): Message => ({
  id: "local-id", thread_id: "t", account_id: "a", provider_message_id: "p",
  from_addr: { email: "b@example.com" }, to_addrs: [{ email: "me@example.com" }, { email: "a@example.com" }],
  cc_addrs: [{ email: "A@example.com" }, { email: "c@example.com" }], bcc_addrs: [{ email: "hidden@example.com" }],
  subject: "Topic", snippet: "", sent_at: "", is_unread: false, is_draft: false,
  has_attachments: false, label_ids: [], created_at: "", ...fields,
});

describe("reply envelope", () => {
  it("addresses the latest sender and honors a case-insensitive Reply-To", () => {
    expect(replyEnvelope(message(), ["ME@example.com"], "reply").to).toEqual([{ email: "b@example.com" }]);
    const msg = message({ headers_json: { "Reply-To": "Help <help@example.com>", "Message-ID": "<wire@example.com>" } });
    expect(replyEnvelope(msg, ["me@example.com"], "reply").to).toEqual([{ name: "Help", email: "help@example.com" }]);
    expect(messageHeader(msg.headers_json, "message-id")).toBe("<wire@example.com>");
  });
  it("deduplicates reply all, excludes self and never includes original Bcc", () => {
    expect(replyEnvelope(message(), ["me@example.com", "alias@example.com"], "replyAll")).toEqual({
      to: [{ email: "b@example.com" }], cc: [{ email: "a@example.com" }, { email: "c@example.com" }], ambiguous: false,
    });
  });
  it("requires a choice for ambiguous sent messages and malformed Reply-To", () => {
    expect(replyEnvelope(message({ from_addr: { email: "ME@example.com" } }), ["me@example.com"], "reply")).toEqual({ to: [], cc: [], ambiguous: true });
    expect(replyEnvelope(message({ headers_json: { "Reply-To": "broken" } }), ["me@example.com"], "reply").to).toEqual([]);
    expect(replyEnvelope(message(), ["me@example.com"], "forward").to).toEqual([]);
    expect(replyEnvelope(message({ headers_json: { "Reply-To": " " } }), ["me@example.com"], "reply").ambiguous).toBe(true);
  });
  it("preserves To and Cc when replying all to a sent message", () => {
    const msg = message({ from_addr: { email: "ME@example.com" }, to_addrs: [{ email: "a@example.com" }], cc_addrs: [{ email: "b@example.com" }, { email: "alias@example.com" }] });
    expect(replyEnvelope(msg, ["me@example.com", "alias@example.com"], "replyAll")).toEqual({
      to: [{ email: "a@example.com" }], cc: [{ email: "b@example.com" }], ambiguous: false,
    });
  });

  it("targets B when A starts and B replies, and keeps Reply All and Forward distinct", () => {
    const replyFromB = message({
      from_addr: { name: "Bob", email: "b@example.com" },
      to_addrs: [{ email: "a@example.com" }, { email: "me@example.com" }],
      cc_addrs: [{ email: "c@example.com" }],
    });
    expect(replyEnvelope(replyFromB, ["me@example.com"], "reply")).toEqual({
      to: [{ name: "Bob", email: "b@example.com" }],
      cc: [],
      ambiguous: false,
    });
    expect(replyEnvelope(replyFromB, ["me@example.com"], "replyAll")).toEqual({
      to: [{ name: "Bob", email: "b@example.com" }],
      cc: [{ email: "a@example.com" }, { email: "c@example.com" }],
      ambiguous: false,
    });
    expect(replyEnvelope(replyFromB, ["me@example.com"], "forward")).toEqual({
      to: [],
      cc: [],
      ambiguous: false,
    });
  });

  it("excludes declared self aliases from sender and Reply-To and flags ambiguity when only self/aliases remain", () => {
    const sentFromAlias = message({
      from_addr: { email: "Alias@example.com" },
      to_addrs: [{ email: "me@example.com" }, { email: "external@example.com" }],
      cc_addrs: [{ email: "second-alias@example.com" }],
    });
    expect(replyEnvelope(sentFromAlias, ["me@example.com"], "reply", ["alias@example.com", "SECOND-ALIAS@example.com"])).toEqual({
      to: [{ email: "external@example.com" }],
      cc: [],
      ambiguous: false,
    });

    const replyToWithAlias = message({
      from_addr: { email: "noreply@example.com" },
      headers_json: { "Reply-To": "Alias <alias@example.com>, Support <support@example.com>" },
      to_addrs: [{ email: "me@example.com" }],
      cc_addrs: [],
    });
    expect(replyEnvelope(replyToWithAlias, ["me@example.com"], "reply", ["alias@example.com"])).toEqual({
      to: [{ name: "Support", email: "support@example.com" }],
      cc: [],
      ambiguous: false,
    });

    const onlySelfAndAliases = message({
      from_addr: { email: "alias@example.com" },
      to_addrs: [{ email: "me@example.com" }],
      cc_addrs: [{ email: "second-alias@example.com" }],
    });
    expect(replyEnvelope(onlySelfAndAliases, ["me@example.com"], "reply", ["alias@example.com", "second-alias@example.com"])).toEqual({
      to: [],
      cc: [],
      ambiguous: true,
    });
    expect(replyCandidates(onlySelfAndAliases, ["me@example.com"], ["alias@example.com", "second-alias@example.com"])).toEqual([]);
    expect(mergeSelfEmails(["me@example.com"], ["ME@example.com", "alias@example.com"])).toEqual(["me@example.com", "alias@example.com"]);
  });
});
