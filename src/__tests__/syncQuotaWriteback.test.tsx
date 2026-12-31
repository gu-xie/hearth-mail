// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HEARTH_EVENTS,
  hearthApi,
  type Account,
  type AccountSyncHealth,
  type ConnectionsHealth,
  type OpQueueItem,
  type OpStatusEvent,
  type Space,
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
  vi.spyOn(hearthApi, "getSyncStatus").mockResolvedValue([]);
  vi.spyOn(hearthApi, "notifySyncTrigger").mockResolvedValue();
  vi.spyOn(hearthApi, "getGmailOAuthClientStatus").mockResolvedValue({ hearth_oauth_available: true });
  vi.spyOn(hearthApi, "getConnectionsHealth").mockResolvedValue({
    accounts: [],
    gmail_client: { hearth_oauth_available: true },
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
  it("distinguishes rate_limited, dead-token, service_unavailable, timeout, network, and other", () => {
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

    for (const transientServerMsg of [
      "HTTP 503 Service Unavailable",
      "502 Bad Gateway",
      "HTTP 504 Gateway Timeout",
      "500 Internal Server Error",
      "HTTP 408 Request Timeout",
    ]) {
      expect(classifySyncError(new Error(transientServerMsg)).kind).toBe("service_unavailable");
    }

    expect(classifySyncError(new Error("request timed out after 10s")).kind).toBe("timeout");
    expect(classifySyncError(new Error("network connection reset")).kind).toBe("network");
    expect(classifySyncError(new Error("unexpected server response")).kind).toBe("other");
  });
});

describe("Silent sync retry, pending local changes, and unobtrusive needs-action UI", () => {
  it("keeps transient sync failures and pending/retrying local changes completely silent in the inbox list", async () => {
    const initialOps: OpQueueItem[] = [
      {
        op_id: "op-read-1",
        account_id: GMAIL_ACCOUNT.id,
        thread_id: SYNTHETIC_THREADS[0].id,
        kind: "mark_read",
        status: "pending",
        attempts: 3,
        error: "network offline",
        error_kind: "network",
        retry_after_secs: 20,
        available_at: "2026-12-15T12:00:20Z",
        updated_at: "2026-12-15T12:00:00Z",
      },
      {
        op_id: "op-arch-1",
        account_id: GMAIL_ACCOUNT.id,
        thread_id: SYNTHETIC_THREADS[1].id,
        kind: "archive",
        status: "failed",
        attempts: 5,
        error: "503 Service Unavailable",
        error_kind: "service_unavailable",
        retry_after_secs: null,
        available_at: "2026-12-15T12:00:00Z",
        updated_at: "2026-12-15T12:00:00Z",
      },
    ];
    vi.spyOn(hearthApi, "listUnresolvedOps").mockResolvedValue(initialOps);

    await act(async () => {
      root.render(<App />);
    });

    // Transient failures across rate_limited, timeout, network, service_unavailable show zero banners
    for (const ev of [
      {
        account_id: GMAIL_ACCOUNT.id,
        phase: "rate_limited",
        processed: 0,
        done: false,
        updated_at: "2026-12-15T12:00:00Z",
        error_kind: "rate_limited" as const,
        retry_after_secs: 12,
        retrying_silently: true,
        error: "Gmail quota exceeded",
      },
      {
        account_id: GMAIL_ACCOUNT.id,
        phase: "failed",
        processed: 0,
        done: true,
        updated_at: "2026-12-15T12:00:10Z",
        error_kind: "timeout" as const,
        retrying_silently: true,
        error: "request timed out",
      },
      {
        account_id: GMAIL_ACCOUNT.id,
        phase: "failed",
        processed: 0,
        done: true,
        updated_at: "2026-12-15T12:00:20Z",
        error_kind: "network" as const,
        retrying_silently: true,
        error: "connection reset",
      },
      {
        account_id: GMAIL_ACCOUNT.id,
        phase: "failed",
        processed: 0,
        done: true,
        updated_at: "2026-12-15T12:00:30Z",
        error_kind: "service_unavailable" as const,
        retrying_silently: true,
        error: "503 Service Unavailable",
      },
    ]) {
      await act(async () => {
        emitEvent(HEARTH_EVENTS.SYNC_PROGRESS, ev satisfies SyncProgressEvent);
      });
    }

    await act(async () => {
      emitEvent(HEARTH_EVENTS.OP_STATUS, {
        op_id: "op-arch-2",
        account_id: GMAIL_ACCOUNT.id,
        thread_id: SYNTHETIC_THREADS[0].id,
        status: "pending",
        kind: "archive",
        error_kind: "network",
        retry_after_secs: 15,
        retrying_silently: true,
        reverted: false,
        error: "offline",
      } satisfies OpStatusEvent);
    });

    // Zero banners, zero writeback retry/revert chrome, zero sidebar indicator, cached mail stays visible
    expect(document.querySelector(".sync-feedback")).toBeNull();
    expect(document.querySelector('[data-testid="writeback-retrying-banner"]')).toBeNull();
    expect(document.querySelector('[data-testid="writeback-failed-banner"]')).toBeNull();
    expect(document.querySelector(`[data-testid="inbox-reconnect-btn-${GMAIL_ACCOUNT.id}"]`)).toBeNull();
    expect(document.querySelector(`[data-testid="sidebar-account-action-${GMAIL_ACCOUNT.id}"]`)).toBeNull();
    expect(document.body.textContent).not.toContain("Sync failed");
    expect(document.body.textContent).not.toContain("showing cached mail");
    expect(document.body.textContent).not.toContain("waiting to sync");
    expect(document.body.textContent).not.toContain("not synced");
    expect(document.body.textContent).toContain("Q4 Architecture Review — Sync Latency Budget");

    // Sync button tooltip stays calm without transient failure text
    const syncBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Sync now"]')!;
    expect(syncBtn.getAttribute("title")).not.toContain("Sync failed");
  });

  it("escalates to the subtle sidebar indicator only after >1 hour of uninterrupted failures and clears on recovery", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T12:00:00Z"));
    const triggerSync = vi.spyOn(hearthApi, "triggerSync").mockResolvedValue({
      account_id: GMAIL_ACCOUNT.id,
      threads_upserted: 1,
      messages_upserted: 1,
      synced_at: "2026-12-15T13:02:00Z",
    });

    await act(async () => {
      root.render(<App />);
    });

    // Initial transient failure at 12:00 -> completely silent
    await act(async () => {
      emitEvent(HEARTH_EVENTS.SYNC_PROGRESS, {
        account_id: GMAIL_ACCOUNT.id,
        phase: "failed",
        processed: 0,
        done: true,
        updated_at: "2026-12-15T12:00:00Z",
        error_kind: "network",
        retrying_silently: true,
        first_failed_at: "2026-12-15T12:00:00Z",
        error: "network offline",
      } satisfies SyncProgressEvent);
    });

    // At 59 minutes: still completely silent
    await act(async () => {
      await vi.advanceTimersByTimeAsync(59 * 60 * 1000);
    });
    expect(document.querySelector(".sync-feedback")).toBeNull();
    expect(document.querySelector(`[data-testid="sidebar-account-action-${GMAIL_ACCOUNT.id}"]`)).toBeNull();

    // Crossing 60 minutes -> unobtrusive sidebar indicator appears (still zero inbox banner)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(61 * 1000);
    });
    expect(document.querySelector(".sync-feedback")).toBeNull();
    const indicator = document.querySelector<HTMLButtonElement>(
      `[data-testid="sidebar-account-action-${GMAIL_ACCOUNT.id}"]`,
    )!;
    expect(indicator).not.toBeNull();
    expect(indicator.dataset.actionReason).toBe("retry_exhausted");

    // Clicking indicator opens compact popover with Reconnect + Retry now
    await act(async () => {
      indicator.click();
    });
    const popover = document.querySelector(
      `[data-testid="sidebar-account-action-popover-${GMAIL_ACCOUNT.id}"]`,
    )!;
    expect(popover).not.toBeNull();
    expect(popover.textContent).toContain("Sync paused for over an hour");
    expect(document.querySelector(`[data-testid="sidebar-reconnect-btn-${GMAIL_ACCOUNT.id}"]`)).not.toBeNull();

    // Clicking Retry now triggers sync and closes popover
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>(`[data-testid="sidebar-retry-btn-${GMAIL_ACCOUNT.id}"]`)!
        .click();
    });
    expect(triggerSync).toHaveBeenCalledWith(GMAIL_ACCOUNT.id);

    // Recovery via SYNC_HEALTH_CHANGED idle clears the sidebar indicator
    await act(async () => {
      emitEvent(HEARTH_EVENTS.SYNC_HEALTH_CHANGED, {
        account_id: GMAIL_ACCOUNT.id,
        provider: "gmail",
        state: "idle",
        needs_user_action: false,
        action_reason: null,
        error_kind: null,
        error: null,
        first_failed_at: null,
        next_retry_at: null,
        consecutive_failures: 0,
        pending_ops_count: 0,
        updated_at: "2026-12-15T13:02:00Z",
      } satisfies AccountSyncHealth);
    });
    expect(document.querySelector(`[data-testid="sidebar-account-action-${GMAIL_ACCOUNT.id}"]`)).toBeNull();
  });

  it("preserves silent failure streak across SYNC_HEALTH_CHANGED state='syncing' retry starts and clears on forward progress or idle", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T12:00:00Z"));
    const listThreadsSpy = vi.spyOn(hearthApi, "listThreads");

    await act(async () => {
      root.render(<App />);
    });

    const initialListCalls = listThreadsSpy.mock.calls.length;

    // 1. Account enters silent retrying streak at 12:00
    await act(async () => {
      emitEvent(HEARTH_EVENTS.SYNC_HEALTH_CHANGED, {
        account_id: GMAIL_ACCOUNT.id,
        provider: "gmail",
        state: "retrying",
        needs_user_action: false,
        action_reason: null,
        error_kind: "network",
        error: "network offline",
        first_failed_at: "2026-12-15T12:00:00Z",
        next_retry_at: "2026-12-15T12:00:10Z",
        consecutive_failures: 1,
        pending_ops_count: 1,
        updated_at: "2026-12-15T12:00:00Z",
      } satisfies AccountSyncHealth);
    });

    // 2. 30 min later, backend starts a retry -> state: "syncing" with first_failed_at preserved
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
      emitEvent(HEARTH_EVENTS.SYNC_HEALTH_CHANGED, {
        account_id: GMAIL_ACCOUNT.id,
        provider: "gmail",
        state: "syncing",
        needs_user_action: false,
        action_reason: null,
        error_kind: "network",
        error: "network offline",
        first_failed_at: "2026-12-15T12:00:00Z",
        next_retry_at: null,
        consecutive_failures: 6,
        pending_ops_count: 1,
        updated_at: "2026-12-15T12:30:00Z",
      } satisfies AccountSyncHealth);
    });

    // Still completely silent, and did NOT trigger a spurious recovery inbox refresh
    expect(document.querySelector(".sync-feedback")).toBeNull();
    expect(document.querySelector(`[data-testid="sidebar-account-action-${GMAIL_ACCOUNT.id}"]`)).toBeNull();
    expect(listThreadsSpy.mock.calls.length).toBe(initialListCalls);

    // 3. 31 more minutes (61 min total from original 12:00 first_failed_at) -> escalates to retry_exhausted
    await act(async () => {
      await vi.advanceTimersByTimeAsync(31 * 60 * 1000);
    });
    expect(
      document.querySelector<HTMLButtonElement>(`[data-testid="sidebar-account-action-${GMAIL_ACCOUNT.id}"]`)
        ?.dataset.actionReason,
    ).toBe("retry_exhausted");

    // 4. Forward progress emits state: "syncing" with first_failed_at: null -> clears streak & indicator cleanly
    await act(async () => {
      emitEvent(HEARTH_EVENTS.SYNC_HEALTH_CHANGED, {
        account_id: GMAIL_ACCOUNT.id,
        provider: "gmail",
        state: "syncing",
        needs_user_action: false,
        action_reason: null,
        error_kind: null,
        error: null,
        first_failed_at: null,
        next_retry_at: null,
        consecutive_failures: 0,
        pending_ops_count: 0,
        updated_at: "2026-12-15T13:01:30Z",
      } satisfies AccountSyncHealth);
    });
    expect(document.querySelector(`[data-testid="sidebar-account-action-${GMAIL_ACCOUNT.id}"]`)).toBeNull();

    // 5. Genuine recovery via state: "idle" after a failure triggers inbox refresh and stays clear
    await act(async () => {
      emitEvent(HEARTH_EVENTS.SYNC_HEALTH_CHANGED, {
        account_id: GMAIL_ACCOUNT.id,
        provider: "gmail",
        state: "retrying",
        needs_user_action: false,
        action_reason: null,
        error_kind: "timeout",
        error: "timeout",
        first_failed_at: "2026-12-15T13:02:00Z",
        next_retry_at: "2026-12-15T13:02:10Z",
        consecutive_failures: 1,
        pending_ops_count: 0,
        updated_at: "2026-12-15T13:02:00Z",
      } satisfies AccountSyncHealth);
    });
    const beforeIdleCalls = listThreadsSpy.mock.calls.length;
    await act(async () => {
      emitEvent(HEARTH_EVENTS.SYNC_HEALTH_CHANGED, {
        account_id: GMAIL_ACCOUNT.id,
        provider: "gmail",
        state: "idle",
        needs_user_action: false,
        action_reason: null,
        error_kind: null,
        error: null,
        first_failed_at: null,
        next_retry_at: null,
        consecutive_failures: 0,
        pending_ops_count: 0,
        updated_at: "2026-12-15T13:02:15Z",
      } satisfies AccountSyncHealth);
    });
    expect(listThreadsSpy.mock.calls.length).toBeGreaterThan(beforeIdleCalls);
    expect(document.querySelector(`[data-testid="sidebar-account-action-${GMAIL_ACCOUNT.id}"]`)).toBeNull();
  });

  it("surfaces sidebar indicator + popover Reconnect for dead-token Gmail errors with zero inbox banner, launches OAuth in place, and clears on completion", async () => {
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

    await act(async () => {
      emitEvent(HEARTH_EVENTS.SYNC_HEALTH_CHANGED, {
        account_id: GMAIL_ACCOUNT.id,
        provider: "gmail",
        state: "needs_action",
        needs_user_action: true,
        action_reason: "auth_reconnect_required",
        error_kind: "auth_dead_token",
        error: "invalid_grant: Token has been revoked",
        first_failed_at: "2026-12-15T12:00:00Z",
        next_retry_at: null,
        consecutive_failures: 1,
        pending_ops_count: 2,
        updated_at: "2026-12-15T12:00:00Z",
      } satisfies AccountSyncHealth);
    });

    // Zero inbox banner; cached mail remains visible; sidebar indicator is shown
    expect(document.querySelector(".sync-feedback")).toBeNull();
    expect(document.body.textContent).toContain("Q4 Architecture Review — Sync Latency Budget");
    const indicator = document.querySelector<HTMLButtonElement>(
      `[data-testid="sidebar-account-action-${GMAIL_ACCOUNT.id}"]`,
    )!;
    expect(indicator).not.toBeNull();
    expect(indicator.dataset.actionReason).toBe("auth_reconnect_required");

    // Open popover, verify portaled outside .sidebar-scroll with fixed coordinates, Escape closes & restores focus
    await act(async () => {
      indicator.click();
    });
    const popover = document.querySelector<HTMLElement>(
      `[data-testid="sidebar-account-action-popover-${GMAIL_ACCOUNT.id}"]`,
    )!;
    expect(popover.parentElement).toBe(document.body);
    expect(popover.closest(".sidebar-scroll")).toBeNull();
    expect(popover.dataset.theme).toBe(document.documentElement.dataset.theme);
    expect(popover.style.top).toMatch(/^\d+(\.\d+)?px$/);
    expect(popover.style.left).toMatch(/^\d+(\.\d+)?px$/);
    expect(popover.textContent).toContain("Sign-in expired");
    expect(popover.textContent).toContain("Local mail and pending changes are safe");

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(
      document.querySelector(`[data-testid="sidebar-account-action-popover-${GMAIL_ACCOUNT.id}"]`),
    ).toBeNull();
    expect(document.activeElement).toBe(indicator);

    // Re-open and click Reconnect
    await act(async () => {
      indicator.click();
    });
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>(`[data-testid="sidebar-reconnect-btn-${GMAIL_ACCOUNT.id}"]`)!
        .click();
    });

    expect(startOAuth).toHaveBeenCalledWith("gmail", GMAIL_ACCOUNT.id);
    expect(openUrl).toHaveBeenCalledWith(
      "https://accounts.google.com/o/oauth2/v2/auth?login_hint=alex%40synthetic.example",
    );

    // Completing OAuth notifies token_refreshed, triggers sync, clears sidebar indicator, keeps local mail
    await act(async () => {
      emitEvent(HEARTH_EVENTS.OAUTH_COMPLETE, {
        provider: "gmail",
        status: "connected",
        account: GMAIL_ACCOUNT,
        error: null,
      });
    });

    expect(hearthApi.notifySyncTrigger).toHaveBeenCalledWith("token_refreshed");
    expect(triggerSync).toHaveBeenCalledWith(GMAIL_ACCOUNT.id);
    expect(document.querySelector(`[data-testid="sidebar-account-action-${GMAIL_ACCOUNT.id}"]`)).toBeNull();
    expect(document.body.textContent).toContain("Q4 Architecture Review — Sync Latency Budget");
  });

  it("opens Settings inline IMAP reconnect form when clicking Reconnect from sidebar popover on an IMAP account", async () => {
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
          needs_user_action: true,
          action_reason: "auth_reconnect_required",
          detail: "App password rejected.",
          imap_preset: "gmail",
          imap_host: "imap.gmail.com",
          smtp_host: "smtp.gmail.com",
          reconnect_required: true,
          reconnect_reason: "Gmail rejected your app password.",
        },
      ],
      gmail_client: { hearth_oauth_available: true },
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

    expect(document.querySelector(".sync-feedback")).toBeNull();
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>(`[data-testid="sidebar-account-action-${IMAP_ACCOUNT.id}"]`)!
        .click();
    });
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>(`[data-testid="sidebar-reconnect-btn-${IMAP_ACCOUNT.id}"]`)!
        .click();
    });

    // Opens Settings -> Accounts with the inline IMAP app-password reconnect form active
    expect(
      document.querySelector(`[data-testid="reconnect-imap-form-${IMAP_ACCOUNT.id}"]`),
    ).not.toBeNull();
  });

  it("hydrates needs-action state on startup from getSyncStatus and getConnectionsHealth without inbox banners", async () => {
    vi.spyOn(hearthApi, "getSyncStatus").mockResolvedValue([
      {
        account_id: GMAIL_ACCOUNT.id,
        provider: "gmail",
        state: "needs_action",
        needs_user_action: true,
        action_reason: "retry_exhausted",
        error_kind: "network",
        error: "network unreachable",
        first_failed_at: "2026-12-15T10:30:00Z",
        next_retry_at: "2026-12-15T12:05:00Z",
        consecutive_failures: 18,
        pending_ops_count: 3,
        updated_at: "2026-12-15T12:00:00Z",
      },
    ]);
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
          needs_user_action: true,
          action_reason: "auth_reconnect_required",
          detail: "App password rejected.",
          imap_preset: "gmail",
          imap_host: "imap.gmail.com",
          smtp_host: "smtp.gmail.com",
          reconnect_required: true,
          reconnect_reason: "Gmail rejected your app password.",
        },
      ],
      gmail_client: { hearth_oauth_available: true },
      classifier: null,
      drafting: null,
      demo_mode: false,
      checked_at: "2026-12-15T12:00:00Z",
    });

    await act(async () => {
      root.render(<App />);
    });

    expect(document.querySelector(".sync-feedback")).toBeNull();
    expect(
      document.querySelector<HTMLButtonElement>(`[data-testid="sidebar-account-action-${GMAIL_ACCOUNT.id}"]`)
        ?.dataset.actionReason,
    ).toBe("retry_exhausted");
    expect(
      document.querySelector<HTMLButtonElement>(`[data-testid="sidebar-account-action-${IMAP_ACCOUNT.id}"]`)
        ?.dataset.actionReason,
    ).toBe("auth_reconnect_required");
  });

  it("shows a subtle dot on the sidebar Settings button when an account in another Space needs action", async () => {
    const spaces: Space[] = [
      {
        id: "space-work",
        name: "Work",
        color_preset: "cobalt",
        sort_order: 0,
        created_at: "2026-12-15T00:00:00Z",
        account_ids: [GMAIL_ACCOUNT.id],
      },
      {
        id: "space-personal",
        name: "Personal",
        color_preset: "emerald",
        sort_order: 1,
        created_at: "2026-12-15T00:00:00Z",
        account_ids: [IMAP_ACCOUNT.id],
      },
    ];
    vi.spyOn(hearthApi, "listSpaces").mockResolvedValue(spaces);
    vi.spyOn(hearthApi, "getActiveSpace").mockResolvedValue("space-work");

    await act(async () => {
      root.render(<App />);
    });

    // IMAP account is in space-personal (not visible while space-work is active)
    await act(async () => {
      emitEvent(HEARTH_EVENTS.SYNC_HEALTH_CHANGED, {
        account_id: IMAP_ACCOUNT.id,
        provider: "imap",
        state: "needs_action",
        needs_user_action: true,
        action_reason: "auth_reconnect_required",
        error_kind: "auth_dead_token",
        error: "auth failed",
        first_failed_at: "2026-12-15T12:00:00Z",
        next_retry_at: null,
        consecutive_failures: 1,
        pending_ops_count: 0,
        updated_at: "2026-12-15T12:00:00Z",
      } satisfies AccountSyncHealth);
    });

    expect(document.querySelector('[data-testid="sidebar-settings-action-dot"]')).not.toBeNull();
  });

  it("refreshes Settings Accounts & Connections live when SYNC_HEALTH_CHANGED transitions into retry_exhausted", async () => {
    let currentHealth: ConnectionsHealth = {
      accounts: [
        {
          account_id: GMAIL_ACCOUNT.id,
          email: GMAIL_ACCOUNT.email,
          provider: "gmail",
          token: "refreshable",
          sync: "recent",
          address_unknown: false,
          needs_attention: false,
          needs_user_action: false,
          action_reason: null,
          first_failed_at: null,
          pending_ops_count: 0,
          detail: "Connected and syncing.",
          reconnect_required: false,
        },
      ],
      gmail_client: { hearth_oauth_available: true },
      classifier: null,
      drafting: null,
      demo_mode: false,
      checked_at: "2026-12-15T12:00:00Z",
    };
    vi.spyOn(hearthApi, "getConnectionsHealth").mockImplementation(async () => currentHealth);

    await act(async () => {
      root.render(<App />);
    });

    // Open Settings -> Accounts (initially healthy)
    await act(async () => {
      document.querySelector<HTMLButtonElement>(".settings-launch-btn")!.click();
    });
    expect(
      document.querySelector(`[data-testid="settings-reconnect-gmail-btn-${GMAIL_ACCOUNT.id}"]`),
    ).toBeNull();

    // Update backend snapshot and emit live SYNC_HEALTH_CHANGED -> Settings refreshes in place
    currentHealth = {
      ...currentHealth,
      accounts: [
        {
          ...currentHealth.accounts[0],
          sync: "stale",
          needs_attention: true,
          needs_user_action: true,
          action_reason: "retry_exhausted",
          first_failed_at: "2026-12-15T10:30:00Z",
          pending_ops_count: 2,
          detail: "",
        },
      ],
      checked_at: "2026-12-15T12:05:00Z",
    };
    await act(async () => {
      emitEvent(HEARTH_EVENTS.SYNC_HEALTH_CHANGED, {
        account_id: GMAIL_ACCOUNT.id,
        provider: "gmail",
        state: "needs_action",
        needs_user_action: true,
        action_reason: "retry_exhausted",
        error_kind: "network",
        error: "network offline",
        first_failed_at: "2026-12-15T10:30:00Z",
        next_retry_at: "2026-12-15T12:10:00Z",
        consecutive_failures: 15,
        pending_ops_count: 2,
        updated_at: "2026-12-15T12:05:00Z",
      } satisfies AccountSyncHealth);
    });

    expect(
      document.querySelector(`[data-testid="settings-reconnect-gmail-btn-${GMAIL_ACCOUNT.id}"]`),
    ).not.toBeNull();
    expect(
      document.querySelector(`[data-testid="settings-retry-sync-btn-${GMAIL_ACCOUNT.id}"]`),
    ).not.toBeNull();
    expect(document.body.textContent).toContain("Sync paused for over an hour");
  });

  it("never shows rollback notice for normal user Undo or silent transient op retries", async () => {
    await act(async () => {
      root.render(<App />);
    });

    // Normal user Undo -> NO error notice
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

    // Transient silent retry -> NO error notice and NO writeback banner
    await act(async () => {
      emitEvent(HEARTH_EVENTS.OP_STATUS, {
        op_id: "op-transient-retry",
        account_id: GMAIL_ACCOUNT.id,
        thread_id: SYNTHETIC_THREADS[0].id,
        status: "pending",
        kind: "mark_read",
        reverted: false,
        retrying_silently: true,
        error_kind: "service_unavailable",
        error: "503 Service Unavailable",
      } satisfies OpStatusEvent);
    });
    expect(document.body.textContent).not.toContain("Couldn't sync action");
    expect(document.querySelector('[data-testid="writeback-retrying-banner"]')).toBeNull();
    expect(document.querySelector('[data-testid="writeback-failed-banner"]')).toBeNull();
  });
});
