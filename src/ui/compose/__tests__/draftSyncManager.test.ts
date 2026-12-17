// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import type {
  AccountDraftSyncOverride,
  AccountDraftSyncSetting,
  DraftAttachmentItem,
  DraftSyncState,
  PulledGmailDraft,
  PullGmailDraftsRequest,
  PullGmailDraftsResult,
  PushGmailDraftRequest,
  PushGmailDraftResult,
} from "../../../contracts/types";
import {
  browserFallbackDraftSyncApi,
  configureDemoDraftSync,
  resetDemoDraftSync,
  seedDemoRemoteGmailDraft,
} from "../../../demoFallback";
import { MAX_ENCODED_MESSAGE_BYTES } from "../attachmentTypes";
import {
  DRAFT_SYNC_DEBOUNCE_MS,
  DRAFT_SYNC_MIN_PUSH_INTERVAL_MS,
  TOO_LARGE_TO_SYNC_LABEL,
  createDraftSyncManager,
  type DraftSyncApi,
} from "../draftSyncManager";
import {
  computeNormalizedDraftContentHash,
  listAllLocalDrafts,
  newComposeId,
  readLocalDraft,
  restoreQueuedSendToLocalDraft,
  savePendingAiReply,
  softDeleteLocalDraft,
  writeLocalDraft,
  type ComposeLocalDraft,
  type DeletedDraftSnapshot,
  type ReplyLocalDraft,
} from "../localDraftStore";

const GMAIL_ACC_1 = "acc-gmail-1";
const GMAIL_ACC_2 = "acc-gmail-2";
const IMAP_ACC_1 = "acc-imap-1";

function makeAccounts(overrides?: {
  gmail1Enabled?: boolean;
  gmail2Enabled?: boolean;
}): AccountDraftSyncSetting[] {
  return [
    {
      account_id: GMAIL_ACC_1,
      email: "alex@example.com",
      provider: "gmail",
      supported: true,
      enabled: overrides?.gmail1Enabled ?? true,
      notice_seen: true,
      updated_at: "2026-12-16T00:00:00Z",
    },
    {
      account_id: GMAIL_ACC_2,
      email: "work@example.com",
      provider: "gmail",
      supported: true,
      enabled: overrides?.gmail2Enabled ?? false,
      notice_seen: false,
      updated_at: "2026-12-16T00:00:00Z",
    },
    {
      account_id: IMAP_ACC_1,
      email: "imap@example.com",
      provider: "imap",
      supported: false,
      enabled: false,
      notice_seen: true,
      updated_at: "2026-12-16T00:00:00Z",
    },
  ];
}

function makeComposeDraft(
  accountId: string,
  overrides: Partial<ComposeLocalDraft> = {},
): ComposeLocalDraft {
  return {
    accountId,
    toRaw: "sam@example.com",
    ccRaw: "",
    bccRaw: "",
    subject: "Project update",
    bodyText: "Draft body text",
    bodyHtml: "<p>Draft body text</p>",
    tone: "concise",
    instruction: "",
    updatedAt: Date.now(),
    ...overrides,
  };
}

function makeMockApi(initialState: DraftSyncState) {
  let state: DraftSyncState = {
    disclosure_shown: initialState.disclosure_shown,
    accounts: initialState.accounts.map((a) => ({ ...a })),
  };
  let pushSeq = 0;
  const remoteIdsByAccount = new Map<string, Set<string>>();

  const pushGmailDraft = vi.fn(
    async (req: PushGmailDraftRequest): Promise<PushGmailDraftResult> => {
      pushSeq += 1;
      const gmailDraftId = req.gmail_draft_id ?? `gd-${pushSeq}`;
      let set = remoteIdsByAccount.get(req.account_id);
      if (!set) {
        set = new Set<string>();
        remoteIdsByAccount.set(req.account_id, set);
      }
      set.add(gmailDraftId);
      return {
        ok: true,
        skipped: false,
        gmail_draft_id: gmailDraftId,
        gmail_message_id: `gm-${pushSeq}`,
        gmail_thread_id: req.thread_id ?? `gt-${pushSeq}`,
        recreated: false,
        synced_at_ms: Date.now(),
        encoded_size_bytes: 2048,
        error_code: null,
        error_message: null,
      };
    },
  );

  const pullGmailDrafts = vi.fn(
    async (req: PullGmailDraftsRequest): Promise<PullGmailDraftsResult> => ({
      ok: true,
      skipped: false,
      account_id: req.account_id,
      remote_draft_ids: Array.from(remoteIdsByAccount.get(req.account_id) ?? []),
      updated_drafts: [],
      error_code: null,
      error_message: null,
    }),
  );

  const deleteGmailDraft = vi.fn(
    async (accountId: string, gmailDraftId: string) => {
      remoteIdsByAccount.get(accountId)?.delete(gmailDraftId);
      return true;
    },
  );

  const getDraftSyncState = vi.fn(async () => ({
    disclosure_shown: state.disclosure_shown,
    accounts: state.accounts.map((a) => ({ ...a })),
  }));

  const completeDraftSyncDisclosure = vi.fn(
    async (overrides: AccountDraftSyncOverride[]) => {
      const map = new Map(overrides.map((o) => [o.account_id, o.enabled]));
      state = {
        disclosure_shown: true,
        accounts: state.accounts.map((a) => ({
          ...a,
          enabled: a.supported ? (map.get(a.account_id) ?? a.enabled) : false,
          notice_seen: true,
        })),
      };
      return {
        disclosure_shown: state.disclosure_shown,
        accounts: state.accounts.map((a) => ({ ...a })),
      };
    },
  );

  const setAccountDraftSync = vi.fn(
    async (accountId: string, enabled: boolean) => {
      state = {
        ...state,
        accounts: state.accounts.map((a) =>
          a.account_id === accountId && a.supported ? { ...a, enabled } : a,
        ),
      };
      return {
        disclosure_shown: state.disclosure_shown,
        accounts: state.accounts.map((a) => ({ ...a })),
      };
    },
  );

  const dismissAccountDraftSyncNotice = vi.fn(async (accountId: string) => {
    state = {
      ...state,
      accounts: state.accounts.map((a) =>
        a.account_id === accountId ? { ...a, notice_seen: true } : a,
      ),
    };
    return {
      disclosure_shown: state.disclosure_shown,
      accounts: state.accounts.map((a) => ({ ...a })),
    };
  });

  const listDraftAttachments = vi.fn(
    async (): Promise<DraftAttachmentItem[]> => [],
  );
  const cloneDraftAttachments = vi.fn(
    async (
      accountId: string,
      _sourceDraftId: string,
      targetDraftId: string,
    ): Promise<DraftAttachmentItem[]> => [
      {
        id: `cloned-${targetDraftId.slice(-6)}`,
        draft_id: targetDraftId,
        account_id: accountId,
        file_name: "remote.pdf",
        mime_type: "application/pdf",
        size: 1024,
        encoded_size: 1600,
        sha256: "f".repeat(64),
        is_inline: false,
        use_original_size: false,
        is_image: false,
        created_at: "2026-12-16T00:00:00Z",
      },
    ],
  );
  const releaseDraftAttachments = vi.fn(async () => 1);

  const api: DraftSyncApi = {
    getDraftSyncState,
    completeDraftSyncDisclosure,
    setAccountDraftSync,
    dismissAccountDraftSyncNotice,
    pushGmailDraft,
    pullGmailDrafts,
    deleteGmailDraft,
    listDraftAttachments,
    cloneDraftAttachments,
    releaseDraftAttachments,
  };

  return {
    api,
    pushGmailDraft,
    pullGmailDrafts,
    deleteGmailDraft,
    listDraftAttachments,
    cloneDraftAttachments,
    releaseDraftAttachments,
  };
}

async function flushAsync(turns = 30): Promise<void> {
  const nextTick =
    (globalThis as { setImmediate?: (cb: () => void) => unknown })
      .setImmediate ?? ((cb: () => void) => Promise.resolve().then(cb));
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>((resolve) => {
      nextTick(resolve);
    });
  }
}

describe("draftSyncManager", () => {
  beforeEach(() => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    resetDemoDraftSync();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("AC 75: debounces edits by 3000ms, flushes immediately on Cmd+S/close, and never exceeds 1 push per 3000ms per draft", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date("2026-12-16T10:00:00Z"));

    const mock = makeMockApi({
      disclosure_shown: true,
      accounts: makeAccounts(),
    });
    const manager = createDraftSyncManager({
      api: mock.api,
      enableBroadcastChannel: false,
    });
    await manager.refreshState();

    const draftId = newComposeId(GMAIL_ACC_1);
    await writeLocalDraft(draftId, makeComposeDraft(GMAIL_ACC_1, { bodyText: "Edit 1" }));

    // Rapid edits reset the 3s debounce timer
    manager.schedulePush(draftId, "edit");
    await vi.advanceTimersByTimeAsync(1500);
    await writeLocalDraft(draftId, makeComposeDraft(GMAIL_ACC_1, { bodyText: "Edit 2" }));
    manager.schedulePush(draftId, "edit");
    await vi.advanceTimersByTimeAsync(2999);
    expect(mock.pushGmailDraft).toHaveBeenCalledTimes(0);

    // At 3000ms after last edit -> first push fires!
    await vi.advanceTimersByTimeAsync(1);
    await flushAsync();
    expect(mock.pushGmailDraft).toHaveBeenCalledTimes(1);
    expect(mock.pushGmailDraft.mock.calls[0][0].body_text).toBe("Edit 2");

    const storedAfterFirst = await readLocalDraft<ComposeLocalDraft>(draftId);
    expect(storedAfterFirst?.gmailDraftId).toBe("gd-1");
    expect(storedAfterFirst?.syncStatus).toBe("synced");
    expect(storedAfterFirst?.localDirtySinceSync).toBe(false);

    // Edit + immediate Cmd+S (`save_now`) + composer close 1000ms after first push -> MUST obey hard 3s cap!
    await writeLocalDraft(draftId, {
      ...storedAfterFirst!,
      bodyText: "Edit 3",
      localDirtySinceSync: true,
    });
    await vi.advanceTimersByTimeAsync(1000);
    await manager.flushPush(draftId, "save_now");
    await manager.flushPush(draftId, "close");
    await flushAsync();
    expect(mock.pushGmailDraft).toHaveBeenCalledTimes(1);

    // Still throttled at +1999ms (total 2999ms since push #1)
    await vi.advanceTimersByTimeAsync(1999);
    expect(mock.pushGmailDraft).toHaveBeenCalledTimes(1);

    // At exactly +2000ms (3000ms since push #1) -> single coalesced trailing push fires!
    await vi.advanceTimersByTimeAsync(1);
    await flushAsync();
    expect(mock.pushGmailDraft).toHaveBeenCalledTimes(2);
    expect(mock.pushGmailDraft.mock.calls[1][0].body_text).toBe("Edit 3");
    expect(mock.pushGmailDraft.mock.calls[1][0].gmail_draft_id).toBe("gd-1");

    // Immediate flush on a brand-new draft with no prior push fires right away (0ms)
    const draftId2 = newComposeId(GMAIL_ACC_1);
    await writeLocalDraft(draftId2, makeComposeDraft(GMAIL_ACC_1, { bodyText: "Immediate Cmd+S" }));
    await manager.flushPush(draftId2, "save_now");
    expect(mock.pushGmailDraft).toHaveBeenCalledTimes(3);
    expect(mock.pushGmailDraft.mock.calls[2][0].body_text).toBe("Immediate Cmd+S");

    manager.dispose();
    expect(DRAFT_SYNC_DEBOUNCE_MS).toBe(3000);
    expect(DRAFT_SYNC_MIN_PUSH_INTERVAL_MS).toBe(3000);
  });

  it("AC 108, 84, 113: makes ZERO push, pull, or delete requests before disclosure, for sync-off Gmail accounts, and for IMAP accounts", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const mock = makeMockApi({
      disclosure_shown: false,
      accounts: makeAccounts({ gmail1Enabled: true, gmail2Enabled: false }),
    });
    const manager = createDraftSyncManager({
      api: mock.api,
      enableBroadcastChannel: false,
    });
    await manager.refreshState();

    const gmail1Draft = newComposeId(GMAIL_ACC_1);
    const gmail2Draft = newComposeId(GMAIL_ACC_2);
    const imapDraft = newComposeId(IMAP_ACC_1);
    await writeLocalDraft(gmail1Draft, makeComposeDraft(GMAIL_ACC_1));
    await writeLocalDraft(gmail2Draft, makeComposeDraft(GMAIL_ACC_2));
    await writeLocalDraft(imapDraft, makeComposeDraft(IMAP_ACC_1));

    // Pre-disclosure (AC 108): 0 requests across all operations
    manager.schedulePush(gmail1Draft, "edit");
    await manager.flushPush(gmail1Draft, "close");
    await manager.pullAccount(GMAIL_ACC_1, "open_drafts");
    await manager.pullAllEnabledAccounts("focus");
    await manager.deleteRemoteDraft(GMAIL_ACC_1, "gd-existing");
    await vi.advanceTimersByTimeAsync(10_000);

    expect(mock.pushGmailDraft).toHaveBeenCalledTimes(0);
    expect(mock.pullGmailDrafts).toHaveBeenCalledTimes(0);
    expect(mock.deleteGmailDraft).toHaveBeenCalledTimes(0);

    // Complete disclosure keeping GMAIL_ACC_1 ON and GMAIL_ACC_2 OFF
    await manager.completeDisclosure([
      { account_id: GMAIL_ACC_1, enabled: true },
      { account_id: GMAIL_ACC_2, enabled: false },
    ]);
    await flushAsync();

    // Only GMAIL_ACC_1 was pulled & pushed; 0 calls for sync-off Gmail (AC 84) and IMAP (AC 113)
    expect(mock.pullGmailDrafts).toHaveBeenCalledTimes(1);
    expect(mock.pullGmailDrafts).toHaveBeenCalledWith({
      account_id: GMAIL_ACC_1,
      known_draft_message_ids: {},
    });
    expect(mock.pushGmailDraft).toHaveBeenCalledTimes(1);
    expect(mock.pushGmailDraft.mock.calls[0][0].account_id).toBe(GMAIL_ACC_1);

    // Explicitly try sync-off Gmail and IMAP -> STILL 0 requests
    manager.schedulePush(gmail2Draft, "edit");
    await manager.flushPush(gmail2Draft, "save_now");
    await manager.pullAccount(GMAIL_ACC_2, "open_drafts");
    await manager.deleteRemoteDraft(GMAIL_ACC_2, "gd-off");

    manager.schedulePush(imapDraft, "edit");
    await manager.flushPush(imapDraft, "save_now");
    await manager.pullAccount(IMAP_ACC_1, "open_drafts");
    await manager.deleteRemoteDraft(IMAP_ACC_1, "gd-imap");

    await vi.advanceTimersByTimeAsync(10_000);
    expect(mock.pushGmailDraft).toHaveBeenCalledTimes(1);
    expect(mock.pullGmailDrafts).toHaveBeenCalledTimes(1);
    expect(mock.deleteGmailDraft).toHaveBeenCalledTimes(0);

    manager.dispose();
  });

  it("AC 109: first-sync after disclosure deduplicates identical unlinked local and remote drafts instead of duplicating", async () => {
    const mock = makeMockApi({
      disclosure_shown: false,
      accounts: makeAccounts({ gmail1Enabled: true }),
    });
    const localId = newComposeId(GMAIL_ACC_1);
    await writeLocalDraft(
      localId,
      makeComposeDraft(GMAIL_ACC_1, {
        toRaw: "Sam <SAM@EXAMPLE.COM>",
        subject: "Q4 notes",
        bodyText: "Same body",
        bodyHtml: "<p>Same body</p>",
      }),
    );

    mock.pullGmailDrafts.mockResolvedValueOnce({
      ok: true,
      skipped: false,
      account_id: GMAIL_ACC_1,
      remote_draft_ids: ["gd-remote-1"],
      updated_drafts: [
        {
          gmail_draft_id: "gd-remote-1",
          gmail_message_id: "gm-remote-1",
          to: [{ email: "sam@example.com" }],
          cc: [],
          bcc: [],
          subject: "Q4 notes",
          body_text: "Same body",
          body_html: '<div dir="ltr">Same body</div>',
          updated_at_ms: 50_000,
          storage_draft_id: "remote:gd-remote-1",
          attachments: [],
        },
      ],
      error_code: null,
      error_message: null,
    });

    const manager = createDraftSyncManager({
      api: mock.api,
      enableBroadcastChannel: false,
    });
    await manager.refreshState();
    await manager.completeDisclosure([{ account_id: GMAIL_ACC_1, enabled: true }]);
    await flushAsync();

    // Local draft was linked silently to gd-remote-1, no duplicate created, and no redundant push sent!
    const allDrafts = await listAllLocalDrafts([GMAIL_ACC_1]);
    expect(allDrafts).toHaveLength(1);
    expect(allDrafts[0].id).toBe(localId);
    expect(allDrafts[0].gmailDraftId).toBe("gd-remote-1");
    expect(allDrafts[0].syncStatus).toBe("synced");
    expect(mock.pushGmailDraft).toHaveBeenCalledTimes(0);
    expect(mock.releaseDraftAttachments).toHaveBeenCalledWith(
      GMAIL_ACC_1,
      "remote:gd-remote-1",
    );

    manager.dispose();
  });

  it("AC 76, 77, 78: pulls remote updates, resolves identical conflicts silently, detects genuine conflicts, blocks pushes while conflicted, and resolves keep_this / keep_other / keep_both", async () => {
    const mock = makeMockApi({
      disclosure_shown: true,
      accounts: makeAccounts(),
    });
    const manager = createDraftSyncManager({
      api: mock.api,
      enableBroadcastChannel: false,
    });
    await manager.refreshState();

    // 1. Pull deduplicates concurrent in-flight pulls for the same account
    let resolvePull!: (v: PullGmailDraftsResult) => void;
    mock.pullGmailDrafts.mockImplementationOnce(
      () =>
        new Promise<PullGmailDraftsResult>((resolve) => {
          resolvePull = resolve;
        }),
    );
    const p1 = manager.pullAccount(GMAIL_ACC_1, "open_drafts");
    const p2 = manager.pullAccount(GMAIL_ACC_1, "sync_progress");
    await flushAsync();
    expect(mock.pullGmailDrafts).toHaveBeenCalledTimes(1);
    resolvePull({
      ok: true,
      skipped: false,
      account_id: GMAIL_ACC_1,
      remote_draft_ids: [],
      updated_drafts: [],
      error_code: null,
      error_message: null,
    });
    await Promise.all([p1, p2]);

    // 2. AC 78: dirty local draft + identical remote edit -> resolves silently without conflict!
    const identicalId = newComposeId(GMAIL_ACC_1);
    await writeLocalDraft(
      identicalId,
      makeComposeDraft(GMAIL_ACC_1, {
        toRaw: "b@example.com, a@example.com",
        subject: "Same edit",
        bodyText: "Agreed text",
        bodyHtml: "<p>Agreed text</p>",
        gmailDraftId: "gd-same",
        lastSyncedGmailMessageId: "gm-1",
        localDirtySinceSync: true,
        syncStatus: "idle",
      }),
    );

    // 3. AC 77: dirty local draft + different remote edit -> records gmailConflict!
    const conflictId = newComposeId(GMAIL_ACC_1);
    await writeLocalDraft(
      conflictId,
      makeComposeDraft(GMAIL_ACC_1, {
        subject: "Divergent draft",
        bodyText: "My local edit",
        bodyHtml: "<p>My local edit</p>",
        gmailDraftId: "gd-diff",
        lastSyncedGmailMessageId: "gm-10",
        localDirtySinceSync: true,
        syncStatus: "idle",
      }),
    );

    const remoteAttachment: DraftAttachmentItem = {
      id: "att-remote-1",
      draft_id: "remote:gd-diff",
      account_id: GMAIL_ACC_1,
      file_name: "remote.pdf",
      mime_type: "application/pdf",
      size: 1024,
      encoded_size: 1600,
      sha256: "f".repeat(64),
      is_inline: false,
      use_original_size: false,
      is_image: false,
      created_at: "2026-12-16T00:00:00Z",
    };

    mock.pullGmailDrafts.mockResolvedValueOnce({
      ok: true,
      skipped: false,
      account_id: GMAIL_ACC_1,
      remote_draft_ids: ["gd-same", "gd-diff"],
      updated_drafts: [
        {
          gmail_draft_id: "gd-same",
          gmail_message_id: "gm-2",
          to: [{ email: "A@EXAMPLE.COM" }, { email: "b@example.com" }],
          cc: [],
          bcc: [],
          subject: "  Same   edit ",
          body_text: "Agreed text",
          body_html: "<div>Agreed text</div>",
          updated_at_ms: 80_000,
          storage_draft_id: "remote:gd-same",
          attachments: [],
        },
        {
          gmail_draft_id: "gd-diff",
          gmail_message_id: "gm-11",
          to: [{ email: "sam@example.com" }],
          cc: [],
          bcc: [],
          subject: "Divergent draft",
          body_text: "Edited in Gmail web",
          body_html: "<p>Edited in Gmail web</p>",
          updated_at_ms: 90_000,
          storage_draft_id: "remote:gd-diff",
          attachments: [remoteAttachment],
        },
      ],
      error_code: null,
      error_message: null,
    });

    const summary = await manager.pullAccount(GMAIL_ACC_1, "open_drafts");
    expect(summary?.resolvedSilently).toBe(1);
    expect(summary?.conflicts).toBe(1);

    const sameAfter = await readLocalDraft<ComposeLocalDraft>(identicalId);
    expect(sameAfter?.gmailConflict).toBeUndefined();
    expect(sameAfter?.lastSyncedGmailMessageId).toBe("gm-2");
    expect(sameAfter?.localDirtySinceSync).toBe(false);
    expect(sameAfter?.syncStatus).toBe("synced");

    const diffAfter = await readLocalDraft<ComposeLocalDraft>(conflictId);
    expect(diffAfter?.bodyText).toBe("My local edit");
    expect(diffAfter?.gmailConflict?.bodyText).toBe("Edited in Gmail web");
    expect(diffAfter?.gmailConflict?.remoteDraftStorageId).toBe("remote:gd-diff");

    // Never pushes while conflict is unresolved (AC 77)
    await manager.flushPush(conflictId, "save_now");
    expect(mock.pushGmailDraft).toHaveBeenCalledTimes(0);

    // Resolve with `keep_both`: adopts remote attachments onto copy & pushes local copy as new Gmail draft
    const bothRes = await manager.resolveGmailDraftConflict(conflictId, "keep_both");
    await flushAsync();
    expect(bothRes.copyId).toBeTruthy();
    expect(mock.cloneDraftAttachments).toHaveBeenCalledWith(
      GMAIL_ACC_1,
      "remote:gd-diff",
      bothRes.copyId,
    );
    expect(mock.releaseDraftAttachments).toHaveBeenCalledWith(
      GMAIL_ACC_1,
      "remote:gd-diff",
    );
    expect(mock.pushGmailDraft).toHaveBeenCalledTimes(1);
    expect(mock.pushGmailDraft.mock.calls[0][0].gmail_draft_id).toBeNull();
    expect(mock.pushGmailDraft.mock.calls[0][0].body_text).toBe("My local edit");

    // Verify `keep_this` releases remote storage and schedules push
    const keepThisId = newComposeId(GMAIL_ACC_1);
    await writeLocalDraft(
      keepThisId,
      makeComposeDraft(GMAIL_ACC_1, {
        bodyText: "Keep local",
        gmailDraftId: "gd-kt",
        lastSyncedGmailMessageId: "gm-kt-1",
        gmailConflict: {
          gmailDraftId: "gd-kt",
          gmailMessageId: "gm-kt-2",
          toRaw: "sam@example.com",
          ccRaw: "",
          bccRaw: "",
          subject: "KT",
          bodyText: "Remote KT",
          remoteDraftStorageId: "remote:gd-kt",
          updatedAtMs: 95_000,
          detectedAtMs: 96_000,
        },
      }),
    );
    await manager.resolveGmailDraftConflict(keepThisId, "keep_this");
    await flushAsync();
    expect(mock.releaseDraftAttachments).toHaveBeenCalledWith(
      GMAIL_ACC_1,
      "remote:gd-kt",
    );
    expect(mock.pushGmailDraft).toHaveBeenCalledTimes(2);

    // Verify `keep_other` ("Keep Gmail version") replaces local content & adopts remote attachments
    const keepOtherId = newComposeId(GMAIL_ACC_1);
    await writeLocalDraft(
      keepOtherId,
      makeComposeDraft(GMAIL_ACC_1, {
        bodyText: "Discard local",
        gmailDraftId: "gd-ko",
        lastSyncedGmailMessageId: "gm-ko-1",
        gmailConflict: {
          gmailDraftId: "gd-ko",
          gmailMessageId: "gm-ko-2",
          toRaw: "sam@example.com",
          ccRaw: "",
          bccRaw: "",
          subject: "KO",
          bodyText: "Remote KO",
          attachments: [
            {
              id: "att-remote-1",
              filename: "remote.pdf",
              mimeType: "application/pdf",
              sizeBytes: 1024,
              encodedSizeBytes: 1600,
              inline: false,
            },
          ],
          remoteDraftStorageId: "remote:gd-ko",
          updatedAtMs: 95_000,
          detectedAtMs: 96_000,
        },
      }),
    );
    await manager.resolveGmailDraftConflict(keepOtherId, "keep_other");
    const afterKeepOther = await readLocalDraft<ComposeLocalDraft>(keepOtherId);
    expect(afterKeepOther?.bodyText).toBe("Remote KO");
    expect(afterKeepOther?.syncStatus).toBe("synced");
    expect(afterKeepOther?.localDirtySinceSync).toBe(false);
    expect(mock.releaseDraftAttachments).toHaveBeenCalledWith(GMAIL_ACC_1, keepOtherId);
    expect(mock.cloneDraftAttachments).toHaveBeenCalledWith(
      GMAIL_ACC_1,
      "remote:gd-ko",
      keepOtherId,
    );

    manager.dispose();
  });

  it("AC 79, 80, 81, 82: enforces >25 MB too_large, scheduled/canceled-schedule, discard/undo, and pending AI reply exclusions", async () => {
    const mock = makeMockApi({
      disclosure_shown: true,
      accounts: makeAccounts(),
    });
    const manager = createDraftSyncManager({
      api: mock.api,
      enableBroadcastChannel: false,
    });
    await manager.refreshState();

    // AC 79: > 25 MB draft marks too_large with 0 pushes
    const hugeId = newComposeId(GMAIL_ACC_1);
    await writeLocalDraft(
      hugeId,
      makeComposeDraft(GMAIL_ACC_1, {
        attachments: [
          {
            id: "att-huge",
            filename: "video.mp4",
            mimeType: "video/mp4",
            sizeBytes: MAX_ENCODED_MESSAGE_BYTES,
            encodedSizeBytes: MAX_ENCODED_MESSAGE_BYTES + 1024,
            inline: false,
          },
        ],
      }),
    );
    await manager.flushPush(hugeId, "save_now");
    expect(mock.pushGmailDraft).toHaveBeenCalledTimes(0);
    const hugeAfter = await readLocalDraft<ComposeLocalDraft>(hugeId);
    expect(hugeAfter?.syncStatus).toBe("too_large");
    expect(hugeAfter?.syncError).toBe(TOO_LARGE_TO_SYNC_LABEL);

    // AC 82: Pending AI reply is NEVER pushed; once kept (pendingAiReply = false), it pushes!
    const aiId = await savePendingAiReply({
      accountId: GMAIL_ACC_1,
      threadId: "thr-ai-1",
      subject: "Re: Proposal",
      to: "sam@example.com",
      body: "Suggested AI reply",
    });
    await manager.flushPush(aiId, "save_now");
    expect(mock.pushGmailDraft).toHaveBeenCalledTimes(0);

    const existingAi = (await readLocalDraft<ReplyLocalDraft>(aiId))!;
    await writeLocalDraft(aiId, {
      ...existingAi,
      pendingAiReply: false,
      localDirtySinceSync: true,
    });
    await manager.flushPush(aiId, "save_now");
    expect(mock.pushGmailDraft).toHaveBeenCalledTimes(1);
    expect(mock.pushGmailDraft.mock.calls[0][0].thread_id).toBe("thr-ai-1");

    // AC 80: Restoring a canceled scheduled send clears stale gmailDraftId and syncs as a draft
    const canceledSchedule = await restoreQueuedSendToLocalDraft({
      id: "sched-1",
      account_id: GMAIL_ACC_1,
      draft_id: null,
      kind: "new",
      scheduled: true,
      send_at: "2026-12-17T08:00:00Z",
      request: {
        account_id: GMAIL_ACC_1,
        to: [{ email: "sam@example.com" }],
        cc: [],
        bcc: [],
        subject: "Canceled scheduled email",
        body_text: "Now a draft again",
        gmail_draft_id: "old-gd-id",
        user_confirmed_send: true,
      },
    });
    await manager.flushPush(canceledSchedule.draftId, "restore");
    expect(mock.pushGmailDraft).toHaveBeenCalledTimes(2);
    expect(mock.pushGmailDraft.mock.calls[1][0].gmail_draft_id).toBeNull();

    // AC 81: Discard deletes remote draft; discard-undo restores without stale gmailDraftId & re-uploads
    const syncedDraft = await readLocalDraft<ComposeLocalDraft>(
      canceledSchedule.draftId,
    );
    expect(syncedDraft?.gmailDraftId).toBe("gd-2");
    const snap = await softDeleteLocalDraft(canceledSchedule.draftId);
    expect(snap).not.toBeNull();
    await manager.deleteRemoteDraft(GMAIL_ACC_1, syncedDraft?.gmailDraftId);
    expect(mock.deleteGmailDraft).toHaveBeenCalledWith(GMAIL_ACC_1, "gd-2");

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.advanceTimersByTime(3500);
    await manager.restoreDeletedDraftAndSync(snap!);
    await flushAsync();
    expect(mock.pushGmailDraft).toHaveBeenCalledTimes(3);
    expect(mock.pushGmailDraft.mock.calls[2][0].gmail_draft_id).toBeNull();

    manager.dispose();
  });

  it("AC 83 & AC 112: supports offline local-first saving + reconnect sync, and handles drafts deleted in Gmail (Undo vs dirty re-upload)", async () => {
    let online = false;
    const deletedEvents: Array<{ snapshot: DeletedDraftSnapshot; accountId: string }> =
      [];

    const mock = makeMockApi({
      disclosure_shown: true,
      accounts: makeAccounts(),
    });
    const manager = createDraftSyncManager({
      api: mock.api,
      isOnline: () => online,
      enableBroadcastChannel: false,
      onDraftDeletedInGmail: (snapshot, accountId) => {
        deletedEvents.push({ snapshot, accountId });
      },
    });
    await manager.refreshState();

    // Offline edit saves locally immediately without blocking and makes 0 network calls
    const offlineId = newComposeId(GMAIL_ACC_1);
    await writeLocalDraft(
      offlineId,
      makeComposeDraft(GMAIL_ACC_1, { bodyText: "Written on a flight" }),
    );
    await manager.flushPush(offlineId, "save_now");
    expect(mock.pushGmailDraft).toHaveBeenCalledTimes(0);
    const offlineRec = await readLocalDraft<ComposeLocalDraft>(offlineId);
    expect(offlineRec?.syncStatus).toBe("offline");
    expect(offlineRec?.bodyText).toBe("Written on a flight");

    // Reconnect -> pushes offline draft cleanly!
    online = true;
    await manager.onOnline();
    expect(mock.pushGmailDraft).toHaveBeenCalledTimes(1);
    const syncedOffline = await readLocalDraft<ComposeLocalDraft>(offlineId);
    expect(syncedOffline?.syncStatus).toBe("synced");
    expect(syncedOffline?.gmailDraftId).toBe("gd-1");

    // AC 112: Linked draft deleted in Gmail — (a) unchanged locally -> deleted + Undo callback; (b) dirty locally -> re-uploaded!
    const cleanRemoteDeletedId = newComposeId(GMAIL_ACC_1);
    const cleanDraft = makeComposeDraft(GMAIL_ACC_1, {
      subject: "Deleted in Gmail",
      bodyText: "Unchanged local text",
      gmailDraftId: "gd-gone-clean",
      lastSyncedGmailMessageId: "gm-gone-1",
      localDirtySinceSync: false,
      syncStatus: "synced",
    });
    cleanDraft.lastSyncedContentHash = computeNormalizedDraftContentHash(cleanDraft);
    await writeLocalDraft(cleanRemoteDeletedId, cleanDraft);

    const dirtyRemoteDeletedId = newComposeId(GMAIL_ACC_1);
    await writeLocalDraft(
      dirtyRemoteDeletedId,
      makeComposeDraft(GMAIL_ACC_1, {
        subject: "Edited locally after Gmail delete",
        bodyText: "Keep my unsynced work",
        gmailDraftId: "gd-gone-dirty",
        lastSyncedGmailMessageId: "gm-gone-2",
        localDirtySinceSync: true,
        syncStatus: "idle",
      }),
    );

    mock.pullGmailDrafts.mockResolvedValueOnce({
      ok: true,
      skipped: false,
      account_id: GMAIL_ACC_1,
      remote_draft_ids: ["gd-1"], // gd-gone-clean and gd-gone-dirty are absent!
      updated_drafts: [],
      error_code: null,
      error_message: null,
    });

    const pullSummary = await manager.pullAccount(GMAIL_ACC_1, "open_drafts");
    await flushAsync();

    expect(pullSummary?.deletedLocally).toBe(1);
    expect(pullSummary?.reuploadQueued).toBe(1);
    expect(await readLocalDraft(cleanRemoteDeletedId)).toBeUndefined();
    expect(deletedEvents).toHaveLength(1);
    expect(deletedEvents[0].snapshot.id).toBe(cleanRemoteDeletedId);

    // Dirty draft survived and was re-uploaded as a fresh Gmail draft
    expect(mock.pushGmailDraft).toHaveBeenCalledTimes(2);
    expect(mock.pushGmailDraft.mock.calls[1][0].gmail_draft_id).toBeNull();
    expect(mock.pushGmailDraft.mock.calls[1][0].body_text).toBe(
      "Keep my unsynced work",
    );

    // Clicking Undo on "Draft deleted in Gmail · Undo" restores local draft and re-uploads!
    await manager.restoreDeletedDraftAndSync(deletedEvents[0].snapshot);
    await flushAsync();
    const undoneRec = await readLocalDraft<ComposeLocalDraft>(cleanRemoteDeletedId);
    expect(undoneRec?.bodyText).toBe("Unchanged local text");
    expect(mock.pushGmailDraft).toHaveBeenCalledTimes(3);

    manager.dispose();
  });

  it("AC 110: turning sync OFF cancels pending timers & leaves local drafts intact; turning sync ON resumes pull + push", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const mock = makeMockApi({
      disclosure_shown: true,
      accounts: makeAccounts({ gmail1Enabled: true }),
    });
    const manager = createDraftSyncManager({
      api: mock.api,
      enableBroadcastChannel: false,
    });
    await manager.refreshState();

    const draftId = newComposeId(GMAIL_ACC_1);
    await writeLocalDraft(draftId, makeComposeDraft(GMAIL_ACC_1, { bodyText: "Pending edit" }));
    manager.schedulePush(draftId, "edit");

    // Toggle OFF before 3s debounce elapses -> cancels timer, 0 pushes, local draft stays intact
    await manager.setAccountEnabled(GMAIL_ACC_1, false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(mock.pushGmailDraft).toHaveBeenCalledTimes(0);
    expect((await readLocalDraft<ComposeLocalDraft>(draftId))?.bodyText).toBe(
      "Pending edit",
    );

    // Toggle back ON -> pulls and pushes dirty draft!
    await manager.setAccountEnabled(GMAIL_ACC_1, true);
    await flushAsync();
    expect(mock.pullGmailDrafts).toHaveBeenCalledTimes(1);
    expect(mock.pushGmailDraft).toHaveBeenCalledTimes(1);

    manager.dispose();
  });

  it("demoFallback browserFallbackDraftSyncApi supports deterministic simulation and test overrides with 0 network calls", async () => {
    // Default demo state has disclosure_shown: true and no-op remote calls
    const defaultState = await browserFallbackDraftSyncApi.getDraftSyncState();
    expect(defaultState.disclosure_shown).toBe(true);
    const noopPull = await browserFallbackDraftSyncApi.pullGmailDrafts({
      account_id: "acc-demo-personal",
      known_draft_message_ids: {},
    });
    expect(noopPull.skipped).toBe(true);

    // Deterministic simulated mode for tests
    configureDemoDraftSync({
      disclosureShown: false,
      simulateRemote: true,
      accounts: makeAccounts({ gmail1Enabled: true, gmail2Enabled: false }),
    });
    const blockedPush = await browserFallbackDraftSyncApi.pushGmailDraft({
      account_id: GMAIL_ACC_1,
      local_draft_id: "d-1",
      to: [{ email: "sam@example.com" }],
      cc: [],
      bcc: [],
      subject: "Blocked",
      body_text: "Blocked",
      attachment_ids: [],
    });
    expect(blockedPush.skipped).toBe(true);
    expect(blockedPush.error_code).toBe("disclosure_pending");

    await browserFallbackDraftSyncApi.completeDraftSyncDisclosure([
      { account_id: GMAIL_ACC_1, enabled: true },
    ]);
    const pushed = await browserFallbackDraftSyncApi.pushGmailDraft({
      account_id: GMAIL_ACC_1,
      local_draft_id: "d-1",
      to: [{ email: "sam@example.com" }],
      cc: [],
      bcc: [],
      subject: "Simulated push",
      body_text: "Hello demo",
      attachment_ids: [],
    });
    expect(pushed.ok).toBe(true);
    expect(pushed.gmail_draft_id).toBeTruthy();

    const pulled: PulledGmailDraft = {
      gmail_draft_id: "seed-1",
      gmail_message_id: "seed-msg-1",
      to: [{ email: "sam@example.com" }],
      cc: [],
      bcc: [],
      subject: "Seeded remote draft",
      body_text: "From Gmail",
      updated_at_ms: 123456,
      storage_draft_id: "remote:seed-1",
      attachments: [],
    };
    seedDemoRemoteGmailDraft(GMAIL_ACC_1, pulled);
    const pullRes = await browserFallbackDraftSyncApi.pullGmailDrafts({
      account_id: GMAIL_ACC_1,
      known_draft_message_ids: {
        [pushed.gmail_draft_id!]: pushed.gmail_message_id!,
      },
    });
    expect(pullRes.ok).toBe(true);
    expect(pullRes.remote_draft_ids).toContain("seed-1");
    expect(pullRes.updated_drafts.map((d) => d.gmail_draft_id)).toEqual([
      "seed-1",
    ]);

    const deleted = await browserFallbackDraftSyncApi.deleteGmailDraft(
      GMAIL_ACC_1,
      "seed-1",
    );
    expect(deleted).toBe(true);
  });

  it("AC 75 & AC 81: hands off pop-out close flush (preserving 3s throttle) and discard delete to main window via BroadcastChannel, with direct fallback when unavailable", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date("2026-12-16T11:00:00Z"));

    const channelHub = new Map<string, Set<FakeBroadcastChannel>>();
    class FakeBroadcastChannel {
      readonly name: string;
      onmessage: ((event: MessageEvent) => void) | null = null;
      private closed = false;
      constructor(name: string) {
        this.name = name;
        let peers = channelHub.get(name);
        if (!peers) {
          peers = new Set();
          channelHub.set(name, peers);
        }
        peers.add(this);
      }
      postMessage(data: unknown): void {
        if (this.closed) return;
        const peers = channelHub.get(this.name);
        if (!peers) return;
        for (const peer of peers) {
          if (peer !== this && !peer.closed && peer.onmessage) {
            peer.onmessage({ data } as MessageEvent);
          }
        }
      }
      close(): void {
        this.closed = true;
        channelHub.get(this.name)?.delete(this);
      }
    }
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);

    const initialState: DraftSyncState = {
      disclosure_shown: true,
      accounts: makeAccounts(),
    };
    const mainMock = makeMockApi(initialState);
    const popoutMock = makeMockApi(initialState);

    const mainManager = createDraftSyncManager({
      api: mainMock.api,
      enableBroadcastChannel: true,
    });
    const popoutManager = createDraftSyncManager({
      api: popoutMock.api,
      enableBroadcastChannel: true,
    });
    await mainManager.refreshState();
    await popoutManager.refreshState();

    // 1. Pop-out pushes once at t=0, edits at t=1000ms, then closes at t=1000ms.
    //    Main window receives flush_push with minDelayMs=2000 and fires exactly at t=3000ms!
    const draftId = newComposeId(GMAIL_ACC_1);
    await writeLocalDraft(draftId, makeComposeDraft(GMAIL_ACC_1, { bodyText: "Popout v1" }));
    await popoutManager.flushPush(draftId, "save_now");
    expect(popoutMock.pushGmailDraft).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    const afterV1 = await readLocalDraft<ComposeLocalDraft>(draftId);
    await writeLocalDraft(draftId, {
      ...afterV1!,
      bodyText: "Popout final before close",
      localDirtySinceSync: true,
    });
    await popoutManager.flushPushOnWindowClose(draftId);
    popoutManager.dispose(); // Pop-out webview destroyed immediately!

    // Main window must honor remaining 2000ms of the 3s throttle cap
    await vi.advanceTimersByTimeAsync(1999);
    await flushAsync();
    expect(mainMock.pushGmailDraft).toHaveBeenCalledTimes(0);

    await vi.advanceTimersByTimeAsync(1);
    await flushAsync();
    expect(mainMock.pushGmailDraft).toHaveBeenCalledTimes(1);
    expect(mainMock.pushGmailDraft.mock.calls[0][0].body_text).toBe(
      "Popout final before close",
    );

    // 2. Pop-out discard hands off delete_remote via BroadcastChannel to main window
    const popoutManager2 = createDraftSyncManager({
      api: popoutMock.api,
      enableBroadcastChannel: true,
    });
    await popoutManager2.refreshState();
    const handedOffDelete = await popoutManager2.deleteRemoteDraftOnWindowClose(
      GMAIL_ACC_1,
      "gd-popout-discard",
    );
    expect(handedOffDelete).toBe(true);
    popoutManager2.dispose();
    await flushAsync();
    expect(popoutMock.deleteGmailDraft).toHaveBeenCalledTimes(0);
    expect(mainMock.deleteGmailDraft).toHaveBeenCalledWith(
      GMAIL_ACC_1,
      "gd-popout-discard",
    );

    // 3. Direct fallback when BroadcastChannel is unavailable
    const directMock = makeMockApi(initialState);
    const directManager = createDraftSyncManager({
      api: directMock.api,
      enableBroadcastChannel: false,
    });
    await directManager.refreshState();
    const directDraftId = newComposeId(GMAIL_ACC_1);
    await writeLocalDraft(
      directDraftId,
      makeComposeDraft(GMAIL_ACC_1, { bodyText: "Direct close flush" }),
    );
    await directManager.flushPushOnWindowClose(directDraftId);
    expect(directMock.pushGmailDraft).toHaveBeenCalledTimes(1);
    expect(
      await directManager.deleteRemoteDraftOnWindowClose(GMAIL_ACC_1, "gd-direct"),
    ).toBe(true);
    expect(directMock.deleteGmailDraft).toHaveBeenCalledWith(
      GMAIL_ACC_1,
      "gd-direct",
    );

    mainManager.dispose();
    directManager.dispose();
  });

  it("prevents duplicate Gmail drafts across concurrent pushes, push-vs-pull races, pre-existing duplicates, and pop-out close during in-flight create", async () => {
    const initialState: DraftSyncState = {
      disclosure_shown: true,
      accounts: makeAccounts({ gmail1Enabled: true }),
    };

    // 1. Concurrent flushPush calls for an unlinked draft only issue a single drafts.create.
    let resolveFirstPush!: (res: PushGmailDraftResult) => void;
    const mock1 = makeMockApi(initialState);
    mock1.pushGmailDraft.mockImplementationOnce(
      () =>
        new Promise<PushGmailDraftResult>((resolve) => {
          resolveFirstPush = resolve;
        }),
    );
    const manager1 = createDraftSyncManager({
      api: mock1.api,
      enableBroadcastChannel: false,
    });
    await manager1.refreshState();

    const raceDraftId = newComposeId(GMAIL_ACC_1);
    await writeLocalDraft(
      raceDraftId,
      makeComposeDraft(GMAIL_ACC_1, { bodyText: "Concurrent save" }),
    );

    const pA = manager1.flushPush(raceDraftId, "save_now");
    const pB = manager1.flushPush(raceDraftId, "close");

    // 2. While that initial create push is still in flight, user edits AND a pullAccount fires.
    //    The pull must wait for the in-flight push to persist `gmailDraftId` so it never inserts
    //    a duplicate local copy for the same remote draft.
    let pulledKnownIds: Record<string, string> | null = null;
    mock1.pullGmailDrafts.mockImplementationOnce(async (req) => {
      pulledKnownIds = { ...req.known_draft_message_ids };
      return {
        ok: true,
        skipped: false,
        account_id: req.account_id,
        remote_draft_ids: ["gd-race-1"],
        updated_drafts:
          req.known_draft_message_ids["gd-race-1"] === "gm-race-1"
            ? []
            : [
                {
                  gmail_draft_id: "gd-race-1",
                  gmail_message_id: "gm-race-1",
                  to: [{ email: "sam@example.com" }],
                  cc: [],
                  bcc: [],
                  subject: "Project update",
                  body_text: "Concurrent save",
                  body_html: "<p>Concurrent save</p>",
                  updated_at_ms: Date.now(),
                  storage_draft_id: "gmail-pull-race",
                  attachments: [],
                },
              ],
        error_code: null,
        error_message: null,
      };
    });

    await flushAsync();
    // Only ONE create request was dispatched despite two simultaneous flushPush calls.
    expect(mock1.pushGmailDraft).toHaveBeenCalledTimes(1);

    const pullPromise = manager1.pullAccount(GMAIL_ACC_1, "focus");
    await flushAsync();
    // Pull has not hit the network yet while push is in flight.
    expect(mock1.pullGmailDrafts).toHaveBeenCalledTimes(0);

    // User types more text while the first create push is still in flight.
    await writeLocalDraft(
      raceDraftId,
      makeComposeDraft(GMAIL_ACC_1, { bodyText: "Concurrent save + extra typing" }),
    );

    resolveFirstPush({
      ok: true,
      skipped: false,
      gmail_draft_id: "gd-race-1",
      gmail_message_id: "gm-race-1",
      gmail_thread_id: "gt-race-1",
      recreated: false,
      synced_at_ms: Date.now(),
      encoded_size_bytes: 1024,
      error_code: null,
      error_message: null,
    });

    await Promise.all([pA, pB, pullPromise]);
    expect(mock1.pullGmailDrafts).toHaveBeenCalledTimes(1);
    expect(pulledKnownIds).toEqual({ "gd-race-1": "gm-race-1" });

    const draftsAfterRace = await listAllLocalDrafts([GMAIL_ACC_1]);
    expect(draftsAfterRace).toHaveLength(1);
    expect(draftsAfterRace[0].id).toBe(raceDraftId);
    expect(draftsAfterRace[0].gmailDraftId).toBe("gd-race-1");

    // 3. Pre-existing duplicate local rows sharing the same gmailDraftId are pruned on pull.
    const dupCopyId = newComposeId(GMAIL_ACC_1);
    await writeLocalDraft(
      dupCopyId,
      makeComposeDraft(GMAIL_ACC_1, {
        bodyText: "Stale duplicate copy",
        updatedAt: 100,
        gmailDraftId: "gd-race-1",
        lastSyncedGmailMessageId: "gm-race-1",
        localDirtySinceSync: false,
        syncStatus: "synced",
      }),
    );
    expect(await listAllLocalDrafts([GMAIL_ACC_1])).toHaveLength(2);

    mock1.pullGmailDrafts.mockResolvedValueOnce({
      ok: true,
      skipped: false,
      account_id: GMAIL_ACC_1,
      remote_draft_ids: ["gd-race-1"],
      updated_drafts: [],
      error_code: null,
      error_message: null,
    });
    await manager1.pullAccount(GMAIL_ACC_1, "open_drafts");
    const draftsAfterDedup = await listAllLocalDrafts([GMAIL_ACC_1]);
    expect(draftsAfterDedup).toHaveLength(1);
    expect(draftsAfterDedup[0].id).toBe(raceDraftId);
    expect(mock1.releaseDraftAttachments).toHaveBeenCalledWith(GMAIL_ACC_1, dupCopyId);
    manager1.dispose();

    // 4. Pop-out close during an in-flight create awaits completion and skips redundant main-window broadcast.
    const channels = new Map<string, Set<MockChannel>>();
    class MockChannel {
      name: string;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      constructor(name: string) {
        this.name = name;
        let set = channels.get(name);
        if (!set) {
          set = new Set();
          channels.set(name, set);
        }
        set.add(this);
      }
      postMessage(data: unknown): void {
        for (const peer of channels.get(this.name) ?? []) {
          if (peer !== this) peer.onmessage?.({ data });
        }
      }
      close(): void {
        channels.get(this.name)?.delete(this);
      }
    }
    vi.stubGlobal("BroadcastChannel", MockChannel as unknown as typeof BroadcastChannel);

    const mainMock = makeMockApi(initialState);
    const popoutMock = makeMockApi(initialState);
    let resolvePopoutCreate!: (res: PushGmailDraftResult) => void;
    popoutMock.pushGmailDraft.mockImplementationOnce(
      () =>
        new Promise<PushGmailDraftResult>((resolve) => {
          resolvePopoutCreate = resolve;
        }),
    );

    const mainManager = createDraftSyncManager({
      api: mainMock.api,
      enableBroadcastChannel: true,
    });
    const popoutManager = createDraftSyncManager({
      api: popoutMock.api,
      enableBroadcastChannel: true,
    });
    await mainManager.refreshState();
    await popoutManager.refreshState();

    const popDraftId = newComposeId(GMAIL_ACC_1);
    await writeLocalDraft(
      popDraftId,
      makeComposeDraft(GMAIL_ACC_1, { bodyText: "Popout initial draft" }),
    );

    const inFlightCreate = popoutManager.flushPush(popDraftId, "save_now");
    await flushAsync();
    expect(popoutMock.pushGmailDraft).toHaveBeenCalledTimes(1);

    const closeFlush = popoutManager.flushPushOnWindowClose(popDraftId);
    await flushAsync();
    // Main window must NOT have created a second draft while popout create is still in flight.
    expect(mainMock.pushGmailDraft).toHaveBeenCalledTimes(0);

    resolvePopoutCreate({
      ok: true,
      skipped: false,
      gmail_draft_id: "gd-popout-single",
      gmail_message_id: "gm-popout-single",
      gmail_thread_id: "gt-popout-single",
      recreated: false,
      synced_at_ms: Date.now(),
      encoded_size_bytes: 512,
      error_code: null,
      error_message: null,
    });
    await Promise.all([inFlightCreate, closeFlush]);
    popoutManager.dispose();
    await flushAsync();

    // Already clean and linked -> main window did not issue a duplicate create!
    expect(mainMock.pushGmailDraft).toHaveBeenCalledTimes(0);
    const storedPop = await readLocalDraft<ComposeLocalDraft>(popDraftId);
    expect(storedPop?.gmailDraftId).toBe("gd-popout-single");

    mainManager.dispose();

    // 5. A draft created while `pullGmailDrafts` is over the network (absent from the stale
    //    `remote_draft_ids` snapshot) must NOT be deleted or re-uploaded as a duplicate.
    vi.unstubAllGlobals();
    vi.stubGlobal("indexedDB", new IDBFactory());
    const deletedEvents: Array<{ id: string; accountId: string }> = [];
    const mock5 = makeMockApi(initialState);
    let resolveStalePull!: (res: PullGmailDraftsResult) => void;
    mock5.pullGmailDrafts.mockImplementationOnce(
      () =>
        new Promise<PullGmailDraftsResult>((resolve) => {
          resolveStalePull = resolve;
        }),
    );
    const manager5 = createDraftSyncManager({
      api: mock5.api,
      enableBroadcastChannel: false,
      onDraftDeletedInGmail: (snapshot, accountId) => {
        deletedEvents.push({ id: snapshot.id, accountId });
      },
    });
    await manager5.refreshState();

    // Start pull while IndexedDB has no drafts yet.
    const stalePullPromise = manager5.pullAccount(GMAIL_ACC_1, "focus");
    await flushAsync();
    expect(mock5.pullGmailDrafts).toHaveBeenCalledTimes(1);

    // While pull is in flight, create and push a new draft that finishes with `gd-new-mid-pull`.
    const midPullDraftId = newComposeId(GMAIL_ACC_1);
    await writeLocalDraft(
      midPullDraftId,
      makeComposeDraft(GMAIL_ACC_1, { bodyText: "Created mid-pull" }),
    );
    mock5.pushGmailDraft.mockResolvedValueOnce({
      ok: true,
      skipped: false,
      gmail_draft_id: "gd-new-mid-pull",
      gmail_message_id: "gm-new-mid-pull",
      gmail_thread_id: "gt-new-mid-pull",
      recreated: false,
      synced_at_ms: Date.now(),
      encoded_size_bytes: 512,
      error_code: null,
      error_message: null,
    });
    await manager5.flushPush(midPullDraftId, "save_now");
    expect(mock5.pushGmailDraft).toHaveBeenCalledTimes(1);

    // Now the stale pull completes with an empty `remote_draft_ids` snapshot.
    resolveStalePull({
      ok: true,
      skipped: false,
      account_id: GMAIL_ACC_1,
      remote_draft_ids: [],
      updated_drafts: [],
      error_code: null,
      error_message: null,
    });
    const staleSummary = await stalePullPromise;
    expect(staleSummary?.ok).toBe(true);
    expect(staleSummary?.deletedLocally).toBe(0);
    expect(staleSummary?.reuploadQueued).toBe(0);
    expect(deletedEvents).toHaveLength(0);

    const surviving = await readLocalDraft<ComposeLocalDraft>(midPullDraftId);
    expect(surviving?.gmailDraftId).toBe("gd-new-mid-pull");
    expect(surviving?.syncStatus).toBe("synced");
    expect(mock5.pushGmailDraft).toHaveBeenCalledTimes(1);

    manager5.dispose();
  });
});
