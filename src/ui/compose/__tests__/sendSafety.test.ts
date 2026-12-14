// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { hearthApi } from "../../../contracts/commands";
import type { SendMessageRequest, SendResult } from "../../../contracts/types";
import {
  checkSendIntent,
  classifySendError,
  clearIdempotencyKey,
  listPendingSendIntents,
  loadOrCreateIdempotencyKey,
  migrateIdempotencyKey,
  persistIdempotencyKey,
  sendMessageWithIdempotency,
} from "../sendSafety";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

const sampleRequest: SendMessageRequest = {
  account_id: "acc-1",
  to: [{ name: "Sam", email: "sam@example.com" }],
  cc: [],
  bcc: [],
  subject: "Safety test",
  body_text: "Hello Sam",
  body_html: null,
  in_reply_to_message_id: null,
  thread_id: null,
  user_confirmed_send: true,
};

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
});

afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.restoreAllMocks();
});

describe("sendSafety helpers", () => {
  it("persists a stable idempotencyKey per draft until cleared or migrated", () => {
    const key1 = loadOrCreateIdempotencyKey("draft-a");
    const key1Again = loadOrCreateIdempotencyKey("draft-a");
    const key2 = loadOrCreateIdempotencyKey("draft-b");

    expect(key1).toBeTruthy();
    expect(key1Again).toBe(key1);
    expect(key2).not.toBe(key1);

    const migrated = migrateIdempotencyKey("draft-a", "draft-c");
    expect(migrated).toBe(key1);
    expect(loadOrCreateIdempotencyKey("draft-c")).toBe(key1);
    expect(loadOrCreateIdempotencyKey("draft-a")).not.toBe(key1);

    persistIdempotencyKey("draft-c", "explicit-key-99");
    expect(loadOrCreateIdempotencyKey("draft-c")).toBe("explicit-key-99");

    clearIdempotencyKey("draft-c");
    expect(loadOrCreateIdempotencyKey("draft-c")).not.toBe("explicit-key-99");
  });

  it("classifies definitive pre-accept rejections vs ambiguous timeouts/disconnects", () => {
    expect(
      classifySendError(new Error("Gmail API returned HTTP 400: Invalid To header")).kind,
    ).toBe("failed");
    expect(
      classifySendError(new Error("secret store error: missing Gmail OAuth tokens")).kind,
    ).toBe("failed");
    expect(
      classifySendError(new Error("ExplicitSendConfirmationRequired")).kind,
    ).toBe("failed");

    expect(classifySendError(new Error("Offline")).kind).toBe("unknown");
    expect(
      classifySendError(new Error("request error: connection timed out")).kind,
    ).toBe("unknown");
    expect(
      classifySendError(new Error("Gmail API returned HTTP 408: Request Timeout")).kind,
    ).toBe("unknown");
    expect(
      classifySendError(new Error("Gmail API returned HTTP 503")).kind,
    ).toBe("unknown");
    expect(
      classifySendError(new Error("No send confirmation was returned.")).kind,
    ).toBe("unknown");
  });

  it("invokes Tauri send_message, check_send_intent, and list_pending_send_intents in native runtime", async () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      value: {},
    });
    const mockedInvoke = vi.mocked(invoke);
    const fakeResult: SendResult = {
      provider_message_id: "msg-1",
      provider_thread_id: "thr-1",
      sent_at: "2026-12-14T00:00:00Z",
    };
    mockedInvoke
      .mockResolvedValueOnce(fakeResult)
      .mockResolvedValueOnce({
        idempotency_key: "idem-1",
        status: "sent",
        found_in_sent: true,
        provider_message_id: "msg-1",
        error_message: null,
      })
      .mockResolvedValueOnce([]);

    const sent = await sendMessageWithIdempotency(sampleRequest, "idem-1");
    expect(sent).toEqual(fakeResult);
    expect(mockedInvoke).toHaveBeenNthCalledWith(1, "send_message", {
      req: sampleRequest,
      idempotencyKey: "idem-1",
    });

    const check = await checkSendIntent("idem-1");
    expect(check.found_in_sent).toBe(true);
    expect(mockedInvoke).toHaveBeenNthCalledWith(2, "check_send_intent", {
      idempotencyKey: "idem-1",
    });

    const pending = await listPendingSendIntents();
    expect(pending).toEqual([]);
    expect(mockedInvoke).toHaveBeenNthCalledWith(3, "list_pending_send_intents");
  });

  it("falls back gracefully in browser mode and enforces Hard Rule #1", async () => {
    const fallbackSpy = vi.spyOn(hearthApi, "sendMessage").mockResolvedValue({
      provider_message_id: "browser-msg-1",
      provider_thread_id: "browser-thr-1",
      sent_at: "2026-12-14T00:00:00Z",
    });

    await expect(
      sendMessageWithIdempotency(
        { ...sampleRequest, user_confirmed_send: false as unknown as true },
        "idem-bad",
      ),
    ).rejects.toThrow("user_confirmed_send === true");
    expect(fallbackSpy).not.toHaveBeenCalled();

    const sent = await sendMessageWithIdempotency(sampleRequest, "idem-ok");
    expect(sent?.provider_message_id).toBe("browser-msg-1");
    expect(fallbackSpy).toHaveBeenCalledWith(sampleRequest, "idem-ok");

    await expect(checkSendIntent("idem-ok")).rejects.toThrow("Check Sent");
    await expect(listPendingSendIntents()).resolves.toEqual([]);
  });
});
