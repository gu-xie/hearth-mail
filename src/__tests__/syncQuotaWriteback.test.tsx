// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HEARTH_EVENTS,
  hearthApi,
  type Account,
  type OpQueueItem,
  type OpStatusEvent,
  type SyncProgressEvent,
} from "../contracts";
import {
  BROWSER_DEMO_ACCOUNTS,
  BROWSER_DEMO_CATEGORIES,
  BROWSER_DEMO_CONFIG,
  BROWSER_DEMO_THREADS,
} from "../demoFallback";
import { App } from "../App";
import { classifySyncError } from "../ui/inbox/syncErrorUtils";

const handlers = vi.hoisted(() => new Map<string, Array<(event: { payload: unknown }) => void>>());
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, handler: (event: { payload: unknown }) => void) => {
    const list = handlers.get(name) ?? [];
    list.push(handler);
    handlers.set(name, list);
    return () => {
      const current = handlers.get(name) ?? [];
      handlers.set(
        name,
        current.filter((h) => h !== handler),
      );
    };
  },
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ label: "main", listen: async () => () => {} }),
}));

function emitEvent(name: string, payload: unknown) {
  const list = handlers.get(name) ?? [];
  for (const fn of [...list]) {
    fn({ payload });
  }
}

const GMAIL_ACCOUNT: Account = {
  ...BROWSER_DEMO_ACCOUNTS[0],
  id: "acc-gmail-syn",
  provider: "gmail",
  email: "alex@synthetic.example",
  display_name: "Alex Synthetic",
};

const IMAP_ACCOUNT: Account = {
  ...BROWSER_DEMO_ACCOUNTS[1],
  id: "acc-imap-syn",
  provider: "imap",
  email: "sam@synthetic.example",
  display_name: "Sam IMAP",
};

const SYNTHETIC_THREADS = BROWSER_DEMO_THREADS.map((t, idx) => ({
  ...t,
  account_id: idx % 2 === 0 ? GMAIL_ACCOUNT.id : IMAP_ACCOUNT.id,
}));

let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  handlers.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
  document.body.innerHTML = '<div id="app"></div>';
  root = createRoot(document.getElementById("app")!);

  vi.spyOn(hearthApi, "listAccounts").mockResolvedValue([GMAIL_ACCOUNT, IMAP_ACCOUNT]);
  vi.spyOn(hearthApi, "listCategories").mockResolvedValue(BROWSER_DEMO_CATEGORIES);
  vi.spyOn(hearthApi, "listThreads").mockResolvedValue(SYNTHETIC_THREADS);
  vi.spyOn(hearthApi, "getConfig").mockResolvedValue(BROWSER_DEMO_CONFIG);
  vi.spyOn(hearthApi, "listNetworkLog").mockResolvedValue([]);
  vi.spyOn(hearthApi, "listSenderRules").mockResolvedValue([]);
  vi.spyOn(hearthApi, "listSenderBundlePrefs").mockResolvedValue([]);
  vi.spyOn(hearthApi, "listUnresolvedOps").mockResolvedValue([]);
  vi.spyOn(hearthApi, "getGmailOAuthClientStatus").mockResolvedValue({
    configured: false,
    source: "none",
    client_id_hint: null,
    has_client_secret: false,
    project_id: null,
    hearth_oauth_available: true,
  });
  vi.spyOn(hearthApi, "getConnectionsHealth").mockResolvedValue({
    accounts: [],
    gmail_client: {
      configured: false,
      source: "none",
      client_id_hint: null,
      has_client_secret: false,
      project_id: null,
      hearth_oauth_available: true,
    },
    classifier: null,
    drafting: null,
    demo_mode: false,
    checked_at: "2026-12-15T12:00:00Z",
  });
  vi.spyOn(hearthApi, "setZoom").mockResolvedValue(1);
});

afterEach(() => {
  act(() => root.unmount());
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("classifySyncError", () => {
  it("distinguishes rate_limited, every dead-token error, timeout, network, and other", () => {
    expect(
      classifySyncError(
        new Error("403 Quota exceeded for quota metric 'Units per minute per user' (retry in 14s)"),
      ),
    ).toMatchObject({ kind: "rate_limited", retryAfterSecs: 14 });
    expect(classifySyncError(new Error("HTTP 429 Too Many Requests"))).toMatchObject({
      kind: "rate_limited",
    });

    for (const deadTokenMsg of [
      "OAuth error: invalid_grant (Token has been expired or revoked)",
      "unauthorized_client: client is no longer authorized",
      "invalid_client: OAuth client deleted",
      "Refresh token missing from Keychain",
      "auth_dead_token: refresh token revoked",
      "HTTP 401 Unauthorized after token refresh",
    ]) {
      expect(classifySyncError(new Error(deadTokenMsg)).kind).toBe("auth_dead_token");
    }

    expect(classifySyncError(new Error("request timed out after 10s")).kind).toBe("timeout");
    expect(classifySyncError(new Error("network connection reset")).kind).toBe("network");
    expect(classifySyncError(new Error("unexpected server response")).kind).toBe("other");
  });
});

describe("Sync quota, dead-token Reconnect, and write-back status UI", () => {
  it("hides transient rate limits and only shows a calm notice after a sustained 3-minute stall without progress", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T12:00:00Z"));
    await act(async () => {
      root.render(<App />);
    });

    const payload: SyncProgressEvent = {
      account_id: GMAIL_ACCOUNT.id,
      phase: "rate_limited",
      processed: 0,
      total: 100,
      done: false,
      updated_at: "2026-12-15T12:00:00Z",
      error_kind: "rate_limited",
      retry_after_secs: 12,
      retry_at: "2026-12-15T12:00:12Z",
      error: "Gmail quota exceeded",
    };
    await act(async () => {
      emitEvent(HEARTH_EVENTS.SYNC_PROGRESS, payload);
    });

    // Transient rate limits stay invisible in the Inbox banner (no scary jargon or Reconnect).
    expect(document.body.textContent).not.toContain("Rate limited");
    expect(document.body.textContent).not.toContain("Gmail is busy");
    expect(document.body.textContent).not.toContain("Sync failed");
    expect(document.querySelector(`[data-testid="inbox-reconnect-btn-${GMAIL_ACCOUNT.id}"]`)).toBeNull();

    // Forward progress resets the stall timer before 3 minutes elapse.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    await act(async () => {
      emitEvent(HEARTH_EVENTS.SYNC_PROGRESS, {
        account_id: GMAIL_ACCOUNT.id,
        phase: "syncing",
        processed: 5,
        total: 100,
        done: false,
        updated_at: "2026-12-15T12:02:00Z",
      } satisfies SyncProgressEvent);
    });
    await act(async () => {
      emitEvent(HEARTH_EVENTS.SYNC_PROGRESS, {
        ...payload,
        updated_at: "2026-12-15T12:02:00Z",
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(document.body.textContent).not.toContain("Gmail is busy");

    // A retry with processed: 0 does NOT reset the stall timer; after 3 minutes the calm notice appears.
    await act(async () => {
      emitEvent(HEARTH_EVENTS.SYNC_PROGRESS, {
        account_id: GMAIL_ACCOUNT.id,
        phase: "syncing",
        processed: 0,
        total: 100,
        done: false,
        updated_at: "2026-12-15T12:04:00Z",
      } satisfies SyncProgressEvent);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(61_000);
    });
    expect(document.body.textContent).toContain(
      "Alex Synthetic: Gmail is busy — syncing slowly in the background",
    );
    expect(document.querySelector(`[data-testid="inbox-reconnect-btn-${GMAIL_ACCOUNT.id}"]`)).toBeNull();

    // A rate-limit failure classified from error text (without explicit error_kind) also uses the stall timer.
    await act(async () => {
      emitEvent(HEARTH_EVENTS.SYNC_PROGRESS, {
        account_id: GMAIL_ACCOUNT.id,
        phase: "complete",
        processed: 1,
        done: true,
        updated_at: "2026-12-15T12:05:05Z",
      } satisfies SyncProgressEvent);
    });
    expect(document.body.textContent).not.toContain("Gmail is busy");

    await act(async () => {
      emitEvent(HEARTH_EVENTS.SYNC_PROGRESS, {
        account_id: GMAIL_ACCOUNT.id,
        phase: "failed",
        processed: 0,
        done: true,
        updated_at: "2026-12-15T12:05:06Z",
        error: "HTTP 429 Too Many Requests",
      } satisfies SyncProgressEvent);
    });
    expect(document.body.textContent).not.toContain("Gmail is busy");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(181_000);
    });
    expect(document.body.textContent).toContain(
      "Alex Synthetic: Gmail is busy — syncing slowly in the background",
    );
  });

  it("shows Reconnect button for dead-token Gmail errors, launches Hearth Google sign-in #103 in place, and preserves local mail", async () => {
    const startOAuth = vi.spyOn(hearthApi, "startOAuthLogin").mockResolvedValue({
      provider: "gmail",
      authorize_url: "https://accounts.google.com/o/oauth2/v2/auth?login_hint=alex%40synthetic.example",
      loopback_redirect_uri: "http://127.0.0.1:43123/oauth/callback",
      state: "syn-state",
    });
    const openUrl = vi.spyOn(hearthApi, "openExternalUrl").mockResolvedValue();
    const triggerSync = vi.spyOn(hearthApi, "triggerSync").mockResolvedValue({
      account_id: GMAIL_ACCOUNT.id,
      threads_upserted: 1,
      messages_upserted: 1,
      synced_at: "2026-12-15T12:01:00Z",
    });

    await act(async () => {
      root.render(<App />);
    });

    // Every dead-token variant triggers Reconnect button
    for (const reason of [
      "invalid_grant: Token has been revoked",
      "unauthorized_client",
      "Refresh token expired or missing",
    ]) {
      await act(async () => {
        emitEvent(HEARTH_EVENTS.SYNC_PROGRESS, {
          account_id: GMAIL_ACCOUNT.id,
          phase: "failed",
          processed: 0,
          done: true,
          updated_at: "2026-12-15T12:00:00Z",
          error_kind: "auth_dead_token",
          error: reason,
        } satisfies SyncProgressEvent);
      });

      expect(document.body.textContent).toContain("Alex Synthetic: Sign-in expired · local mail kept");
      expect(document.body.textContent).toContain("Q4 Architecture Review — Sync Latency Budget");
      expect(
        document.querySelector(`[data-testid="inbox-reconnect-btn-${GMAIL_ACCOUNT.id}"]`),
      ).not.toBeNull();
    }

    const reconnectBtn = document.querySelector<HTMLButtonElement>(
      `[data-testid="inbox-reconnect-btn-${GMAIL_ACCOUNT.id}"]`,
    )!;
    await act(async () => {
      reconnectBtn.click();
    });

    expect(startOAuth).toHaveBeenCalledWith("gmail", "hearth", GMAIL_ACCOUNT.id);
    expect(openUrl).toHaveBeenCalledWith(
      "https://accounts.google.com/o/oauth2/v2/auth?login_hint=alex%40synthetic.example",
    );

    // Completing OAuth clears error and keeps local mail intact
    await act(async () => {
      emitEvent(HEARTH_EVENTS.OAUTH_COMPLETE, {
        provider: "gmail",
        status: "connected",
        account: GMAIL_ACCOUNT,
        error: null,
      });
    });

    expect(triggerSync).toHaveBeenCalledWith(GMAIL_ACCOUNT.id);
    expect(document.querySelector(`[data-testid="inbox-reconnect-btn-${GMAIL_ACCOUNT.id}"]`)).toBeNull();
    expect(document.body.textContent).toContain("Q4 Architecture Review — Sync Latency Budget");
  });

  it("never shows Reconnect for non-auth errors (timeout, network, rate_limited)", async () => {
    await act(async () => {
      root.render(<App />);
    });

    // Timeout
    await act(async () => {
      emitEvent(HEARTH_EVENTS.SYNC_PROGRESS, {
        account_id: GMAIL_ACCOUNT.id,
        phase: "failed",
        processed: 0,
        done: true,
        updated_at: "2026-12-15T12:00:00Z",
        error_kind: "timeout",
        error: "request timed out",
      } satisfies SyncProgressEvent);
    });
    expect(document.body.textContent).toContain(
      "Alex Synthetic: Mail server didn't answer · showing cached mail",
    );
    expect(document.querySelector(`[data-testid="inbox-reconnect-btn-${GMAIL_ACCOUNT.id}"]`)).toBeNull();

    // Network
    await act(async () => {
      emitEvent(HEARTH_EVENTS.SYNC_PROGRESS, {
        account_id: GMAIL_ACCOUNT.id,
        phase: "failed",
        processed: 0,
        done: true,
        updated_at: "2026-12-15T12:00:05Z",
        error_kind: "network",
        error: "connection reset",
      } satisfies SyncProgressEvent);
    });
    expect(document.body.textContent).toContain(
      "Alex Synthetic: Sync failed · showing cached mail",
    );
    expect(document.querySelector(`[data-testid="inbox-reconnect-btn-${GMAIL_ACCOUNT.id}"]`)).toBeNull();
  });

  it("preserves IMAP reconnect_required flow when clicking Reconnect on an IMAP account", async () => {
    vi.spyOn(hearthApi, "getConnectionsHealth").mockResolvedValue({
      accounts: [
        {
          account_id: IMAP_ACCOUNT.id,
          email: IMAP_ACCOUNT.email,
          provider: "imap",
          token: "reconnect_required",
          sync: "stale",
          address_unknown: false,
          needs_attention: true,
          detail: "App password rejected.",
          imap_preset: "gmail",
          imap_host: "imap.gmail.com",
          smtp_host: "smtp.gmail.com",
          reconnect_required: true,
          reconnect_reason: "Gmail rejected your app password.",
        },
      ],
      gmail_client: {
        configured: false,
        source: "none",
        client_id_hint: null,
        has_client_secret: false,
        project_id: null,
        hearth_oauth_available: true,
      },
      classifier: null,
      drafting: null,
      demo_mode: false,
      checked_at: "2026-12-15T12:00:00Z",
    });

    await act(async () => {
      root.render(<App />);
    });

    await act(async () => {
      emitEvent(HEARTH_EVENTS.ACCOUNT_AUTH_CHANGED, {
        account_id: IMAP_ACCOUNT.id,
        provider: "imap",
        reconnect_required: true,
        reason: "Gmail rejected your app password.",
        updated_at: "2026-12-15T12:00:00Z",
      });
    });

    const reconnectBtn = document.querySelector<HTMLButtonElement>(
      `[data-testid="inbox-reconnect-btn-${IMAP_ACCOUNT.id}"]`,
    )!;
    expect(reconnectBtn).toBeTruthy();

    await act(async () => {
      reconnectBtn.click();
    });

    // Opens Settings -> Accounts with the inline IMAP app-password reconnect form active
    expect(
      document.querySelector(`[data-testid="reconnect-imap-form-${IMAP_ACCOUNT.id}"]`),
    ).not.toBeNull();
  });

  it("hydrates unresolved ops, displays retrying/failed write-back banners, and wires Retry + Return to Inbox", async () => {
    const initialFailedOp: OpQueueItem = {
      op_id: "op-arch-1",
      account_id: GMAIL_ACCOUNT.id,
      thread_id: SYNTHETIC_THREADS[0].id,
      kind: "archive",
      status: "failed",
      attempts: 5,
      error: "403 quota exhausted",
      error_kind: "rate_limited",
      retry_after_secs: null,
      available_at: "2026-12-15T12:00:00Z",
      updated_at: "2026-12-15T12:00:00Z",
    };
    vi.spyOn(hearthApi, "listUnresolvedOps").mockResolvedValue([initialFailedOp]);
    const retrySpy = vi.spyOn(hearthApi, "retryFailedOps").mockResolvedValue(1);
    const undoSpy = vi.spyOn(hearthApi, "undoOp").mockResolvedValue({
      id: "undo-op-arch-1",
      account_id: GMAIL_ACCOUNT.id,
      thread_id: SYNTHETIC_THREADS[0].id,
      kind: "unarchive",
      status: "pending",
      attempts: 0,
      max_attempts: 5,
      available_at: "2026-12-15T12:00:10Z",
      created_at: "2026-12-15T12:00:10Z",
      updated_at: "2026-12-15T12:00:10Z",
    });

    await act(async () => {
      root.render(<App />);
    });

    const failedBanner = document.querySelector('[data-testid="writeback-failed-banner"]')!;
    expect(failedBanner).toBeTruthy();
    expect(failedBanner.textContent).toContain("Archive not synced");
    expect(failedBanner.textContent).toContain("Return to Inbox");

    // Click Retry
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="writeback-retry-btn"]')!.click();
    });
    expect(retrySpy).toHaveBeenCalledWith(null, ["op-arch-1"]);

    // Live OP_STATUS pending rate-limit retrying banner
    await act(async () => {
      emitEvent(HEARTH_EVENTS.OP_STATUS, {
        op_id: "op-arch-2",
        account_id: GMAIL_ACCOUNT.id,
        thread_id: SYNTHETIC_THREADS[0].id,
        status: "pending",
        kind: "archive",
        error_kind: "rate_limited",
        retry_after_secs: 8,
        error: "Rate limited",
      } satisfies OpStatusEvent);
    });
    const retryingBanner = document.querySelector('[data-testid="writeback-retrying-banner"]')!;
    expect(retryingBanner).toBeTruthy();
    expect(retryingBanner.textContent).toContain("1 change waiting to sync");
    expect(retryingBanner.textContent).toContain("Rate limited, retrying in 8 s");

    // When op succeeds, retrying banner disappears
    await act(async () => {
      emitEvent(HEARTH_EVENTS.OP_STATUS, {
        op_id: "op-arch-2",
        account_id: GMAIL_ACCOUNT.id,
        thread_id: SYNTHETIC_THREADS[0].id,
        status: "succeeded",
        kind: "archive",
      } satisfies OpStatusEvent);
    });
    expect(document.querySelector('[data-testid="writeback-retrying-banner"]')).toBeNull();

    // Click Return to Inbox on failed archive op
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="writeback-revert-btn"]')!.click();
    });
    expect(undoSpy).toHaveBeenCalledWith("op-arch-1");
    expect(document.querySelector('[data-testid="writeback-failed-banner"]')).toBeNull();
  });

  it("hydrates dead-token Reconnect banner on startup from getConnectionsHealth (including missing/expired tokens) after app restart", async () => {
    vi.spyOn(hearthApi, "getConnectionsHealth").mockResolvedValue({
      accounts: [
        {
          account_id: GMAIL_ACCOUNT.id,
          email: GMAIL_ACCOUNT.email,
          provider: "gmail",
          token: "missing",
          sync: "stale",
          address_unknown: false,
          needs_attention: true,
          detail: "Gmail tokens missing from Keychain.",
          imap_preset: null,
          imap_host: null,
          smtp_host: null,
          reconnect_required: true,
          reconnect_reason: "Refresh token was revoked.",
          oauth_client_kind: "hearth",
        },
        {
          account_id: IMAP_ACCOUNT.id,
          email: IMAP_ACCOUNT.email,
          provider: "imap",
          token: "reconnect_required",
          sync: "stale",
          address_unknown: false,
          needs_attention: true,
          detail: "App password rejected.",
          imap_preset: "gmail",
          imap_host: "imap.gmail.com",
          smtp_host: "smtp.gmail.com",
          reconnect_required: true,
          reconnect_reason: "Gmail rejected your app password.",
        },
      ],
      gmail_client: {
        configured: false,
        source: "none",
        client_id_hint: null,
        has_client_secret: false,
        project_id: null,
        hearth_oauth_available: true,
      },
      classifier: null,
      drafting: null,
      demo_mode: false,
      checked_at: "2026-12-15T12:00:00Z",
    });

    await act(async () => {
      root.render(<App />);
    });

    expect(
      document.querySelector(`[data-testid="inbox-reconnect-btn-${GMAIL_ACCOUNT.id}"]`),
    ).not.toBeNull();
    expect(
      document.querySelector(`[data-testid="inbox-reconnect-btn-${IMAP_ACCOUNT.id}"]`),
    ).not.toBeNull();
    expect(document.body.textContent).toContain("Alex Synthetic: Sign-in expired · local mail kept");
    expect(document.body.textContent).toContain("Sam IMAP: Sign-in expired · local mail kept");
  });

  it("does not show error notice on normal user Undo, but does show it on sync-failure rollback", async () => {
    await act(async () => {
      root.render(<App />);
    });

    // Normal user Undo (status: undone, no error/error_kind) -> NO error notice
    await act(async () => {
      emitEvent(HEARTH_EVENTS.OP_STATUS, {
        op_id: "op-normal-undo",
        account_id: GMAIL_ACCOUNT.id,
        thread_id: SYNTHETIC_THREADS[0].id,
        status: "undone",
        kind: "archive",
        reverted: false,
        error: null,
      } satisfies OpStatusEvent);
    });
    expect(document.body.textContent).not.toContain("Couldn't sync action");

    // Even if reverted: true without error/error_kind, never treat normal undo as sync error
    await act(async () => {
      emitEvent(HEARTH_EVENTS.OP_STATUS, {
        op_id: "op-normal-undo-2",
        account_id: GMAIL_ACCOUNT.id,
        thread_id: SYNTHETIC_THREADS[0].id,
        status: "undone",
        kind: "archive",
        reverted: true,
        error: null,
      } satisfies OpStatusEvent);
    });
    expect(document.body.textContent).not.toContain("Couldn't sync action");

    // Sync-failure automatic rollback (reverted: true + error_kind/error) -> shows notice
    await act(async () => {
      emitEvent(HEARTH_EVENTS.OP_STATUS, {
        op_id: "op-failed-rollback",
        account_id: GMAIL_ACCOUNT.id,
        thread_id: SYNTHETIC_THREADS[0].id,
        status: "undone",
        kind: "archive",
        reverted: true,
        error_kind: "other",
        error: "Server rejected archive",
      } satisfies OpStatusEvent);
    });
    expect(document.body.textContent).toContain("Couldn't sync action — reverted to previous state");
  });
});
