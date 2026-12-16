// @vitest-environment jsdom
import { IDBFactory } from "fake-indexeddb";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  Account,
  AccountDraftSyncSetting,
  DraftSyncState,
  SendMessageRequest,
} from "../../../contracts/types";
import { DraftsView } from "../../inbox/DraftsView";
import { PRIVACY_POLICY_URL } from "../../privacy/privacyBadge";
import {
  AccountsConnectionsSettings,
  type DraftSyncSettingsApi,
} from "../../settings/AccountsConnectionsSettings";
import { setPlatformOverrideForTest } from "../../shared/platform";
import { ComposeModal } from "../ComposeModal";
import { DraftSyncDisclosureModal } from "../DraftSyncDisclosureModal";
import { DEFAULT_DRAFT_TONE } from "../helpers";
import {
  localDraftId,
  patchLocalDraftSyncState,
  readLocalDraft,
  writeLocalDraft,
  type ComposeLocalDraft,
  type LocalDraftListEntry,
} from "../localDraftStore";
import { ReplyDraftCard } from "../ReplyDraftCard";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeAccount(overrides: Partial<Account> = {}): Account {
  return {
    id: "acc-gmail-1",
    email: "alex@example.com",
    provider: "gmail",
    display_name: "Alex Example",
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

function makeSyncSetting(
  overrides: Partial<AccountDraftSyncSetting> = {},
): AccountDraftSyncSetting {
  return {
    account_id: "acc-gmail-1",
    email: "alex@example.com",
    provider: "gmail",
    supported: true,
    enabled: true,
    notice_seen: true,
    updated_at: "2026-12-16T00:00:00Z",
    ...overrides,
  };
}

async function settle(ms = 20): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

async function settleUntil(
  predicate: () => boolean,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await settle(15);
  }
}

describe("Phase 4 Draft Sync UI (ACs 74–86, 108–113)", () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    setPlatformOverrideForTest("macos");
    vi.stubGlobal("indexedDB", new IDBFactory());
    host = document.createElement("div");
    document.body.appendChild(host);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    host?.remove();
    setPlatformOverrideForTest(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function render(node: React.ReactNode) {
    if (!root) {
      root = createRoot(host);
    }
    act(() => {
      root!.render(node);
    });
  }

  it("DraftSyncDisclosureModal renders Gmail switches ON, IMAP disabled, Privacy policy link, Esc does not dismiss, and Got it submits overrides (AC 108, 109, 86)", async () => {
    const accounts: AccountDraftSyncSetting[] = [
      makeSyncSetting({
        account_id: "gmail-1",
        email: "alex@example.com",
        provider: "gmail",
        supported: true,
        enabled: true,
      }),
      makeSyncSetting({
        account_id: "gmail-2",
        email: "work@example.com",
        provider: "gmail",
        supported: true,
        enabled: true,
      }),
      makeSyncSetting({
        account_id: "imap-1",
        email: "imap@example.org",
        provider: "imap",
        supported: false,
        enabled: false,
      }),
    ];
    const onComplete = vi.fn(async () => {});
    const onOpenPrivacyPolicy = vi.fn();

    render(
      <DraftSyncDisclosureModal
        open={true}
        accounts={accounts}
        onComplete={onComplete}
        onOpenPrivacyPolicy={onOpenPrivacyPolicy}
      />,
    );

    const dialog = host.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("Your drafts sync to Gmail");
    expect(dialog?.textContent).toContain("stay saved on this Mac too");

    const gmail1Switch = host.querySelector<HTMLButtonElement>(
      '[data-testid="disclosure-sync-switch-gmail-1"]',
    )!;
    const gmail2Switch = host.querySelector<HTMLButtonElement>(
      '[data-testid="disclosure-sync-switch-gmail-2"]',
    )!;
    const imapSwitch = host.querySelector<HTMLButtonElement>(
      '[data-testid="disclosure-sync-switch-imap-1"]',
    )!;

    expect(gmail1Switch.getAttribute("aria-checked")).toBe("true");
    expect(gmail2Switch.getAttribute("aria-checked")).toBe("true");
    expect(imapSwitch.disabled).toBe(true);
    expect(imapSwitch.getAttribute("aria-checked")).toBe("false");
    expect(
      host.querySelector('[data-testid="disclosure-account-row-imap-1"]')?.textContent,
    ).toContain("drafts stay on this device");

    // Privacy policy link opens canonical URL
    act(() => {
      host
        .querySelector<HTMLButtonElement>('[data-testid="disclosure-privacy-policy"]')!
        .click();
    });
    expect(onOpenPrivacyPolicy).toHaveBeenCalledWith(PRIVACY_POLICY_URL);

    // Escape never silently dismisses or uploads
    act(() => {
      dialog!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(onComplete).not.toHaveBeenCalled();

    // Switch gmail-2 OFF before clicking Got it (AC 109)
    act(() => {
      gmail2Switch.click();
    });
    expect(gmail2Switch.getAttribute("aria-checked")).toBe("false");

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="disclosure-got-it"]')!.click();
    });
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledWith([
      { account_id: "gmail-1", enabled: true },
      { account_id: "gmail-2", enabled: false },
    ]);

    // Windows parity: renders "this PC"
    setPlatformOverrideForTest("windows");
    render(
      <DraftSyncDisclosureModal
        open={true}
        accounts={accounts}
        onComplete={onComplete}
      />,
    );
    expect(host.textContent).toContain("stay saved on this PC too");
  });

  it("AccountsConnectionsSettings renders Gmail Sync drafts toggle and IMAP Coming later disabled toggle (AC 74, 110, 113)", async () => {
    const accounts: Account[] = [
      makeAccount({ id: "gmail-1", email: "alex@example.com", provider: "gmail" }),
      makeAccount({ id: "imap-1", email: "imap@example.org", provider: "imap" }),
    ];
    let currentState: DraftSyncState = {
      disclosure_shown: true,
      accounts: [
        makeSyncSetting({
          account_id: "gmail-1",
          email: "alex@example.com",
          provider: "gmail",
          supported: true,
          enabled: true,
        }),
        makeSyncSetting({
          account_id: "imap-1",
          email: "imap@example.org",
          provider: "imap",
          supported: false,
          enabled: false,
        }),
      ],
    };
    const setAccountEnabled = vi.fn(async (accountId: string, enabled: boolean) => {
      currentState = {
        ...currentState,
        accounts: currentState.accounts.map((a) =>
          a.account_id === accountId ? { ...a, enabled } : a,
        ),
      };
      return currentState;
    });
    const draftSyncApi: DraftSyncSettingsApi = {
      getState: async () => currentState,
      setAccountEnabled,
    };

    render(
      <AccountsConnectionsSettings
        accounts={accounts}
        initialHealth={{
          accounts: [],
          classifier: null,
          drafting: null,
          gmail_client: {
            configured: true,
            source: "keychain",
            has_client_secret: true,
            hearth_oauth_available: true,
          },
          demo_mode: false,
          checked_at: "2026-12-16T00:00:00Z",
        }}
        draftSyncApi={draftSyncApi}
        initialDraftSyncState={currentState}
      />,
    );

    const gmailRow = host.querySelector('[data-testid="settings-draft-sync-row-gmail-1"]');
    expect(gmailRow?.textContent).toContain("Sync drafts with Gmail");
    const gmailToggle = host.querySelector<HTMLButtonElement>(
      '[data-testid="settings-draft-sync-toggle-gmail-1"]',
    )!;
    expect(gmailToggle.getAttribute("aria-checked")).toBe("true");
    expect(gmailToggle.disabled).toBe(false);

    const imapRow = host.querySelector('[data-testid="settings-draft-sync-row-imap-1"]');
    expect(imapRow?.textContent).toContain("Coming later");
    const imapToggle = host.querySelector<HTMLButtonElement>(
      '[data-testid="settings-draft-sync-toggle-imap-1"]',
    )!;
    expect(imapToggle.disabled).toBe(true);
    expect(imapToggle.getAttribute("aria-checked")).toBe("false");

    // Toggle Gmail sync OFF then back ON
    await act(async () => {
      gmailToggle.click();
    });
    expect(setAccountEnabled).toHaveBeenCalledWith("gmail-1", false);
    expect(gmailToggle.getAttribute("aria-checked")).toBe("false");

    await act(async () => {
      gmailToggle.click();
    });
    expect(setAccountEnabled).toHaveBeenCalledWith("gmail-1", true);
    expect(gmailToggle.getAttribute("aria-checked")).toBe("true");

    // Clicking disabled IMAP toggle does nothing
    await act(async () => {
      imapToggle.click();
    });
    expect(setAccountEnabled).toHaveBeenCalledTimes(2);
  });

  it("ComposeModal shows Saved to Gmail vs Saved on this Mac/PC vs Too large, blocks Send/Send later on Gmail conflict, passes gmail_draft_id on Send, and deletes remote on Discard (AC 75, 77, 79, 81, 83, 86)", async () => {
    const gmailAccount = makeAccount({
      id: "gmail-1",
      email: "alex@example.com",
      provider: "gmail",
    });
    const draftId = localDraftId(false, "gmail-1");
    const seedDraft: ComposeLocalDraft = {
      accountId: "gmail-1",
      toRaw: "maya@example.com",
      ccRaw: "",
      bccRaw: "",
      subject: "Q4 sync notes",
      bodyText: "Local body text",
      tone: DEFAULT_DRAFT_TONE,
      instruction: "",
      updatedAt: Date.now(),
      gmailDraftId: "r-draft-101",
      lastSyncedGmailMessageId: "m-100",
      syncStatus: "synced",
    };
    await writeLocalDraft(draftId, seedDraft);

    const draftSyncState: DraftSyncState = {
      disclosure_shown: true,
      accounts: [
        makeSyncSetting({
          account_id: "gmail-1",
          email: "alex@example.com",
          provider: "gmail",
          supported: true,
          enabled: true,
        }),
      ],
    };

    const onSend = vi.fn(async (_req: SendMessageRequest) => ({
      provider_message_id: "sent-1",
      provider_thread_id: "thread-1",
      sent_at: new Date().toISOString(),
    }));
    const onFlushPush = vi.fn();
    const onDeleteRemote = vi.fn();

    render(
      <ComposeModal
        isOpen={true}
        draftId={draftId}
        accounts={[gmailAccount]}
        initialAccountId="gmail-1"
        draftSyncState={draftSyncState}
        onSend={onSend}
        onFlushDraftSyncPush={onFlushPush}
        onDeleteRemoteGmailDraft={onDeleteRemote}
      />,
    );

    await settleUntil(
      () =>
        host.querySelector('[data-testid="draft-save-status"]')?.textContent ===
        "Saved to Gmail",
    );
    expect(host.querySelector('[data-testid="draft-save-status"]')?.textContent).toBe(
      "Saved to Gmail",
    );

    // Offline status -> "Saved on this Mac" (macOS) and "Saved on this PC" (Windows)
    await act(async () => {
      await patchLocalDraftSyncState(draftId, { syncStatus: "offline" });
    });
    await settleUntil(
      () =>
        host.querySelector('[data-testid="draft-save-status"]')?.textContent ===
        "Saved on this Mac",
    );
    expect(host.querySelector('[data-testid="draft-save-status"]')?.textContent).toBe(
      "Saved on this Mac",
    );

    setPlatformOverrideForTest("windows");
    render(
      <ComposeModal
        isOpen={true}
        draftId={draftId}
        accounts={[gmailAccount]}
        initialAccountId="gmail-1"
        draftSyncState={draftSyncState}
        onSend={onSend}
        onFlushDraftSyncPush={onFlushPush}
        onDeleteRemoteGmailDraft={onDeleteRemote}
      />,
    );
    expect(host.querySelector('[data-testid="draft-save-status"]')?.textContent).toBe(
      "Saved on this PC",
    );
    setPlatformOverrideForTest("macos");

    // Too large status -> "Too large to sync to Gmail" (AC 79)
    await act(async () => {
      await patchLocalDraftSyncState(draftId, {
        syncStatus: "too_large",
        syncError: "Too large to sync to Gmail",
      });
    });
    await settleUntil(
      () =>
        host.querySelector('[data-testid="draft-save-status"]')?.textContent ===
        "Too large to sync to Gmail",
    );

    // Gmail conflict banner blocks BOTH Send and Send later (AC 77)
    await act(async () => {
      await patchLocalDraftSyncState(draftId, {
        syncStatus: "synced",
        gmailConflict: {
          gmailDraftId: "r-draft-101",
          gmailMessageId: "m-200",
          toRaw: "maya@example.com",
          ccRaw: "",
          bccRaw: "",
          subject: "Q4 sync notes (Gmail)",
          bodyText: "Remote Gmail body text",
          updatedAtMs: Date.now() - 180_000,
          detectedAtMs: Date.now(),
        },
      });
    });
    await settleUntil(() =>
      Boolean(host.querySelector('[data-testid="composer-gmail-conflict-banner"]')),
    );

    const banner = host.querySelector('[data-testid="composer-gmail-conflict-banner"]')!;
    expect(banner.getAttribute("role")).toBe("alert");
    expect(banner.textContent).toContain("This draft was changed in Gmail");

    const sendBtn = host.querySelector<HTMLButtonElement>(".btn-send-explicit")!;
    const sendLaterBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="send-later-btn"]',
    )!;
    expect(sendBtn.disabled).toBe(true);
    expect(sendLaterBtn.disabled).toBe(true);

    // Clicking "Keep Gmail version" resolves conflict, reloads Gmail content, re-enables Send
    await act(async () => {
      host
        .querySelector<HTMLButtonElement>('[data-testid="composer-conflict-keep-gmail"]')!
        .click();
    });
    await settleUntil(
      () => !host.querySelector('[data-testid="composer-gmail-conflict-banner"]'),
    );
    const updatedStored = await readLocalDraft<ComposeLocalDraft>(draftId);
    expect(updatedStored?.bodyText).toBe("Remote Gmail body text");
    expect(updatedStored?.subject).toBe("Q4 sync notes (Gmail)");
    expect(host.querySelector<HTMLButtonElement>(".btn-send-explicit")!.disabled).toBe(false);
    expect(
      host.querySelector<HTMLButtonElement>('[data-testid="send-later-btn"]')!.disabled,
    ).toBe(false);

    // Cmd+S flushes push immediately (AC 75)
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    await act(async () => {
      dialog.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "s",
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await settle(30);
    expect(onFlushPush).toHaveBeenCalledWith(draftId, "save_now");

    // Explicit Send passes gmail_draft_id (AC 81)
    await act(async () => {
      host.querySelector<HTMLButtonElement>(".btn-send-explicit")!.click();
    });
    await settle(30);
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0][0].gmail_draft_id).toBe("r-draft-101");
  });

  it("ComposeModal discard deletes remote Gmail draft and ReplyDraftCard never schedules sync for pending AI replies (AC 81, 82)", async () => {
    const gmailAccount = makeAccount({
      id: "gmail-1",
      email: "alex@example.com",
      provider: "gmail",
    });
    const draftId = localDraftId(false, "gmail-1");
    await writeLocalDraft<ComposeLocalDraft>(draftId, {
      accountId: "gmail-1",
      toRaw: "maya@example.com",
      ccRaw: "",
      bccRaw: "",
      subject: "Discard me",
      bodyText: "Body",
      tone: DEFAULT_DRAFT_TONE,
      instruction: "",
      updatedAt: Date.now(),
      gmailDraftId: "r-draft-discard",
      syncStatus: "synced",
    });

    const onDeleteRemote = vi.fn();
    render(
      <ComposeModal
        isOpen={true}
        draftId={draftId}
        accounts={[gmailAccount]}
        initialAccountId="gmail-1"
        onDeleteRemoteGmailDraft={onDeleteRemote}
      />,
    );
    await settleUntil(() => Boolean(host.querySelector('[data-testid="composer-discard-btn"]')));
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="composer-discard-btn"]')!.click();
    });
    await settle(30);
    expect(onDeleteRemote).toHaveBeenCalledWith("gmail-1", "r-draft-discard");

    // Pending AI reply never schedules Gmail sync push while pendingAiReply === true (AC 82)
    const replyId = localDraftId(false, "gmail-1", "thread-ai-1");
    const onSchedulePush = vi.fn();
    render(
      <ReplyDraftCard
        draftId={replyId}
        accounts={[gmailAccount]}
        accountId="gmail-1"
        accountEmail="alex@example.com"
        threadId="thread-ai-1"
        subject="Pending AI thread"
        to={[{ email: "maya@example.com", name: "Maya" }]}
        initialPendingAiDraft={{ body: "AI generated reply", aiLabel: "AI reply" }}
        onScheduleDraftSyncPush={onSchedulePush}
      />,
    );
    await settle(80);
    expect(onSchedulePush).not.toHaveBeenCalled();
  });

  it("ReplyDraftCard shows Gmail conflict banner, blocks Send & Send later until resolved, and passes gmail_draft_id on Send (AC 77, 81)", async () => {
    const gmailAccount = makeAccount({
      id: "gmail-1",
      email: "alex@example.com",
      provider: "gmail",
    });
    const replyId = localDraftId(false, "gmail-1", "thread-conflict-1");
    await writeLocalDraft(replyId, {
      body: "Local reply body",
      to: "maya@example.com",
      cc: "",
      bcc: "",
      mode: "reply",
      tone: DEFAULT_DRAFT_TONE,
      instruction: "",
      accountId: "gmail-1",
      subject: "Re: Architecture",
      updatedAt: Date.now(),
      gmailDraftId: "r-reply-55",
      lastSyncedGmailMessageId: "m-reply-1",
      syncStatus: "synced",
      gmailConflict: {
        gmailDraftId: "r-reply-55",
        gmailMessageId: "m-reply-2",
        toRaw: "maya@example.com",
        ccRaw: "",
        bccRaw: "",
        subject: "Re: Architecture",
        bodyText: "Gmail reply body",
        updatedAtMs: Date.now() - 60_000,
        detectedAtMs: Date.now(),
      },
    });

    const onSend = vi.fn(async (_req: SendMessageRequest) => ({
      provider_message_id: "sent-reply-1",
      provider_thread_id: "thread-conflict-1",
      sent_at: new Date().toISOString(),
    }));

    render(
      <ReplyDraftCard
        draftId={replyId}
        accounts={[gmailAccount]}
        accountId="gmail-1"
        accountEmail="alex@example.com"
        threadId="thread-conflict-1"
        subject="Architecture"
        to={[{ email: "maya@example.com", name: "Maya" }]}
        onSend={onSend}
      />,
    );

    await settleUntil(() =>
      Boolean(host.querySelector('[data-testid="composer-gmail-conflict-banner"]')),
    );
    expect(host.querySelector<HTMLButtonElement>(".btn-send-explicit")!.disabled).toBe(true);
    expect(
      host.querySelector<HTMLButtonElement>('[data-testid="send-later-btn"]')!.disabled,
    ).toBe(true);

    // Keep this version clears banner and re-enables Send while keeping gmail_draft_id
    await act(async () => {
      host
        .querySelector<HTMLButtonElement>('[data-testid="composer-conflict-keep-this"]')!
        .click();
    });
    await settleUntil(
      () => !host.querySelector('[data-testid="composer-gmail-conflict-banner"]'),
    );
    expect(host.querySelector<HTMLButtonElement>(".btn-send-explicit")!.disabled).toBe(false);

    await act(async () => {
      host.querySelector<HTMLButtonElement>(".btn-send-explicit")!.click();
    });
    await settle(30);
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0][0].gmail_draft_id).toBe("r-reply-55");
  });

  it("DraftsView shows Gmail conflict panel, Too large row note, new-account notice, and quiet auth-error notice (AC 77, 79, 86, 111)", async () => {
    const gmailAccount = makeAccount({
      id: "gmail-1",
      email: "new.gmail@example.com",
      provider: "gmail",
    });
    const conflictDraft: LocalDraftListEntry = {
      id: localDraftId(false, "gmail-1"),
      accountId: "gmail-1",
      kind: "compose",
      threadId: null,
      subject: "Offsite agenda",
      toRaw: "sam@example.com",
      ccRaw: "",
      bccRaw: "",
      bodyText: "Local agenda draft",
      snippet: "Local agenda draft",
      updatedAt: Date.now() - 600_000,
      origin: "hand-written",
      pendingAiReply: false,
      hasConflict: true,
      gmailDraftId: "r-conflict-1",
      syncStatus: "too_large",
      syncError: "Too large to sync to Gmail",
      gmailConflict: {
        gmailDraftId: "r-conflict-1",
        gmailMessageId: "m-conflict-2",
        toRaw: "sam@example.com",
        ccRaw: "",
        bccRaw: "",
        subject: "Offsite agenda",
        bodyText: "Updated agenda in Gmail",
        updatedAtMs: Date.now() - 120_000,
        detectedAtMs: Date.now(),
      },
    };
    const draftSyncState: DraftSyncState = {
      disclosure_shown: true,
      accounts: [
        makeSyncSetting({
          account_id: "gmail-1",
          email: "new.gmail@example.com",
          provider: "gmail",
          supported: true,
          enabled: true,
          notice_seen: false,
        }),
      ],
    };

    const onOpenSettings = vi.fn();
    const onDismissNotice = vi.fn();
    const onResolveConflict = vi.fn();

    render(
      <DraftsView
        drafts={[conflictDraft]}
        accounts={[gmailAccount]}
        draftSyncState={draftSyncState}
        draftSyncAuthErrors={{ "gmail-1": "Sign in again to sync drafts." }}
        onOpenDraftSyncSettings={onOpenSettings}
        onDismissAccountDraftSyncNotice={onDismissNotice}
        onCompose={vi.fn()}
        onResumeDraft={vi.fn()}
        onDeleteDraft={vi.fn()}
        onResolveConflict={onResolveConflict}
      />,
    );

    // AC 111 one-time new-Gmail-account notice
    const newNotice = host.querySelector('[data-testid="drafts-new-account-sync-notice"]');
    expect(newNotice).not.toBeNull();
    expect(newNotice?.textContent).toContain(
      "Drafts for new.gmail@example.com sync to Gmail",
    );
    act(() => {
      host
        .querySelector<HTMLButtonElement>(
          '[data-testid="drafts-new-account-sync-settings-gmail-1"]',
        )!
        .click();
    });
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    act(() => {
      host
        .querySelector<HTMLButtonElement>(
          '[data-testid="drafts-new-account-sync-dismiss-gmail-1"]',
        )!
        .click();
    });
    expect(onDismissNotice).toHaveBeenCalledWith("gmail-1");

    // Quiet auth-error notice
    const authNotice = host.querySelector('[data-testid="drafts-sync-auth-notice"]');
    expect(authNotice).not.toBeNull();
    expect(authNotice?.textContent).toContain("new.gmail@example.com");

    // AC 79 Too large to sync to Gmail row note & preview footer status
    const tooLargeBadge = Array.from(host.querySelectorAll("[data-testid]")).find(
      (el) => el.getAttribute("data-testid") === `draft-too-large-note-${conflictDraft.id}`,
    );
    expect(tooLargeBadge?.textContent).toContain("Too large to sync to Gmail");
    expect(
      host.querySelector('[data-testid="draft-preview-footer-status"]')?.textContent,
    ).toBe("Too large to sync to Gmail");

    // AC 77 Gmail conflict panel with Keep this version / Keep Gmail version / Keep both
    const panel = host.querySelector('[data-testid="draft-conflict-panel"]')!;
    expect(panel.getAttribute("data-gmail-conflict")).toBe("true");
    expect(panel.textContent).toContain("This draft was changed in Gmail");
    expect(panel.textContent).toContain("This Mac");
    expect(panel.textContent).toContain("Gmail");
    expect(panel.textContent).toContain("Updated agenda in Gmail");
    expect(
      host.querySelector('[data-testid="conflict-keep-other"]')?.textContent,
    ).toBe("Keep Gmail version");

    act(() => {
      host.querySelector<HTMLButtonElement>('[data-testid="conflict-keep-this"]')!.click();
      host.querySelector<HTMLButtonElement>('[data-testid="conflict-keep-other"]')!.click();
      host.querySelector<HTMLButtonElement>('[data-testid="conflict-keep-both"]')!.click();
    });
    expect(onResolveConflict).toHaveBeenNthCalledWith(1, conflictDraft, "keep_this");
    expect(onResolveConflict).toHaveBeenNthCalledWith(2, conflictDraft, "keep_other");
    expect(onResolveConflict).toHaveBeenNthCalledWith(3, conflictDraft, "keep_both");
  });

  it("forcedColors.css covers Phase 4 disclosure modal, conflict banner, switches, and Drafts notices (AC 86)", async () => {
    const fsMod = "node:fs";
    const pathMod = "node:path";
    const { readFileSync } = (await import(/* @vite-ignore */ fsMod)) as {
      readFileSync: (path: string, encoding: "utf8") => string;
    };
    const { resolve } = (await import(/* @vite-ignore */ pathMod)) as {
      resolve: (...parts: string[]) => string;
    };
    const forcedColorsCss = readFileSync(
      resolve("src/ui/shared/forcedColors.css"),
      "utf8",
    );
    expect(forcedColorsCss).toContain(".draft-sync-disclosure-scrim");
    expect(forcedColorsCss).toContain(".draft-sync-disclosure-sheet");
    expect(forcedColorsCss).toContain(".draft-conflict-banner");
    expect(forcedColorsCss).toContain(".drafts-sync-notice");
    expect(forcedColorsCss).toContain(".draft-sync-note");
    expect(forcedColorsCss).toContain(".draft-sync-switch");
  });
});
