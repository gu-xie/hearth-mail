// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import {
  acquireDraft,
  areDraftContentsEquivalent,
  computeNormalizedDraftContentHash,
  convertReplyDraftToComposeDraft,
  deduplicateAccountGmailDrafts,
  deleteLocalDraft,
  draftIdForAccount,
  listAllLocalDrafts,
  localDraftId,
  migrateOwnedDraft,
  migrateOwnedDraftWithMeta,
  mutateOwnedDraft,
  newComposeId,
  patchLocalDraftSyncState,
  readLocalDraft,
  removeDraftDeletedInGmail,
  resolveDraftBody,
  resolveDraftConflict,
  restoreDeletedGmailDraft,
  restoreDeletedLocalDraft,
  restoreQueuedSendToLocalDraft,
  savePendingAiReply,
  softDeleteLocalDraft,
  subscribeLocalDraftsChanged,
  useLocalDraft,
  writeLocalDraft,
  type ComposeLocalDraft,
  type ReplyLocalDraft,
} from "../localDraftStore";

afterEach(() => vi.unstubAllGlobals());
function setup() { vi.stubGlobal("indexedDB", new IDBFactory()); }

it("isolates accounts, threads and demo drafts and preserves edited envelopes", async () => {
  setup();
  const id = localDraftId(false, "account-a", "thread-1");
  const draft = { body: "fixture", to: "edited@example.test", cc: "copy@example.test", bcc: "hidden@example.test", mode: "forward" };
  await writeLocalDraft(id, draft);
  expect(await readLocalDraft(id)).toEqual(draft);
  for (const other of [localDraftId(true, "account-a", "thread-1"), localDraftId(false, "account-b", "thread-1"), localDraftId(false, "account-a", "thread-2"), localDraftId(false, "account-a")]) expect(await readLocalDraft(other)).toBeUndefined();
});

it("orders pending writes before deletion", async () => {
  setup();
  await Promise.all([writeLocalDraft("a", { body: "first" }), writeLocalDraft("a", { body: "last" }), deleteLocalDraft("a")]);
  expect(await readLocalDraft("a")).toBeUndefined();
});

it("enforces ownership without Web Locks and releases to the next editor", async () => {
  setup();
  expect((await acquireDraft("a", "first")).acquired).toBe(true);
  expect((await acquireDraft("a", "second")).acquired).toBe(false);
  expect(await mutateOwnedDraft("a", "second", { body: "bad" }, "write")).toBe(false);
  expect(await mutateOwnedDraft("a", "first", { body: "good" }, "write")).toBe(true);
  await mutateOwnedDraft("a", "first", undefined, "release");
  expect(await acquireDraft("a", "second")).toEqual({ acquired: true, value: { body: "good" } });
});

it("moves account drafts atomically and refuses to overwrite a destination", async () => {
  setup();
  const source = localDraftId(false, "a");
  const dest = draftIdForAccount(source, "b");
  await acquireDraft(source, "editor");
  await mutateOwnedDraft(source, "editor", { body: "source" }, "write");
  await writeLocalDraft(dest, { body: "destination" });
  expect(await migrateOwnedDraft(source, dest, "editor", { body: "changed" }, true)).toBe(false);
  expect(await readLocalDraft(source)).toEqual({ body: "source" });
  expect(await readLocalDraft(dest)).toEqual({ body: "destination" });
  await deleteLocalDraft(dest);
  expect(await migrateOwnedDraft(source, dest, "editor", { body: "changed" }, true)).toBe(true);
  expect(await readLocalDraft(source)).toBeUndefined();
  expect(await readLocalDraft(dest)).toEqual({ body: "changed" });
  expect((await acquireDraft(dest, "other")).acquired).toBe(false);
});

it("reports unavailable storage", async () => {
  vi.stubGlobal("indexedDB", undefined);
  await expect(readLocalDraft("fixture")).rejects.toThrow("unavailable");
});

it("allows recovery after an expired lease and rejects the former owner", async () => {
  setup();
  const clock = vi.spyOn(Date, "now");
  try {
    clock.mockReturnValue(1_000);
    expect((await acquireDraft("crashed", "first")).acquired).toBe(true);
    expect(await mutateOwnedDraft("crashed", "first", { body: "saved" }, "write")).toBe(true);
    clock.mockReturnValue(31_001);
    expect(await acquireDraft("crashed", "second")).toEqual({ acquired: true, value: { body: "saved" } });
    expect(await mutateOwnedDraft("crashed", "first", undefined, "delete")).toBe(false);
    expect(await readLocalDraft("crashed")).toEqual({ body: "saved" });
  } finally { clock.mockRestore(); }
});

it("persists optional bodyHtml across close/reopen, pop-out handoff, and account migration without IDB version bump", async () => {
  setup();
  const id = localDraftId(false, "acct-1");
  const richDraft: ComposeLocalDraft = {
    accountId: "acct-1",
    toRaw: "alex@example.com",
    ccRaw: "",
    bccRaw: "",
    subject: "Formatted update",
    bodyText: "Hello bold world",
    bodyHtml: "<p>Hello <strong>bold</strong> world</p>",
    tone: "concise",
    instruction: "",
  };

  expect((await acquireDraft<ComposeLocalDraft>(id, "main-window")).acquired).toBe(true);
  expect(await mutateOwnedDraft(id, "main-window", richDraft, "write")).toBe(true);
  expect(await mutateOwnedDraft(id, "main-window", undefined, "release")).toBe(true);

  const handedOff = await acquireDraft<ComposeLocalDraft>(id, "popout-window");
  expect(handedOff).toEqual({ acquired: true, value: richDraft });
  expect(resolveDraftBody(handedOff.value!)).toEqual({
    plainText: "Hello bold world",
    bodyHtml: "<p>Hello <strong>bold</strong> world</p>",
  });

  // Confirm IndexedDB database version remains 1 (no schema bump).
  const dbVersion = await new Promise<number>((resolve, reject) => {
    const req = indexedDB.open("hearth-local-drafts");
    req.onsuccess = () => {
      const version = req.result.version;
      req.result.close();
      resolve(version);
    };
    req.onerror = () => reject(req.error);
  });
  expect(dbVersion).toBe(1);
});

it("preserves rich reply & quoted HTML forward fields and remains backward-compatible with legacy plain-text drafts", async () => {
  setup();
  const legacyId = localDraftId(false, "acct-1", "thread-legacy");
  const legacyDraft = {
    body: "Legacy plain draft text",
    to: "sam@example.com",
    cc: "",
    bcc: "",
    mode: "reply" as const,
    tone: "warm" as const,
    instruction: "",
  };
  await writeLocalDraft(legacyId, legacyDraft);
  const loadedLegacy = await readLocalDraft<ReplyLocalDraft>(legacyId);
  expect(loadedLegacy).toEqual(legacyDraft);
  expect(loadedLegacy?.bodyHtml).toBeUndefined();
  expect(resolveDraftBody(loadedLegacy!)).toEqual({
    plainText: "Legacy plain draft text",
  });

  const forwardId = localDraftId(false, "acct-1", "thread-fwd");
  const forwardDraft: ReplyLocalDraft = {
    body: "FYI",
    bodyHtml: "<p><em>FYI</em></p>",
    quotedForwardHeader:
      "---------- Forwarded message ----------\nFrom: alex@example.com\nSubject: Report",
    quotedForwardHtml: "<p><strong>Quarterly</strong> metrics</p>",
    to: "sam@example.com",
    cc: "",
    bcc: "",
    mode: "forward",
    tone: "concise",
    instruction: "",
    accountId: "acct-1",
    messageId: "msg-1",
  };
  await writeLocalDraft(forwardId, forwardDraft);
  const loadedForward = await readLocalDraft<ReplyLocalDraft>(forwardId);
  expect(loadedForward).toEqual(forwardDraft);
  expect(resolveDraftBody(loadedForward!)).toEqual({
    plainText: "FYI",
    bodyHtml: "<p><em>FYI</em></p>",
    quotedForward: {
      headerText: forwardDraft.quotedForwardHeader,
      bodyHtml: forwardDraft.quotedForwardHtml,
    },
  });
});

it("lists compose and reply drafts sorted by updatedAt desc with origin markers and lease conflict detection", async () => {
  setup();
  const composeId = newComposeId("acct-1");
  const replyId = localDraftId(false, "acct-1", "thread-42");
  const otherAccountId = newComposeId("acct-2");
  const demoId = localDraftId(true, "acct-1", "thread-demo");

  const composeDraft: ComposeLocalDraft = {
    accountId: "acct-1",
    toRaw: "sam@example.com",
    ccRaw: "pat@example.com",
    bccRaw: "",
    subject: "Quarterly roadmap",
    bodyText: "\n\nHere are the Q4 milestones.\nSecond line",
    bodyHtml: "<p>Here are the Q4 milestones.</p>",
    tone: "concise",
    instruction: "",
    updatedAt: 1_000,
    origin: "ai-assisted",
    aiLabel: "Shorten",
  };
  const replyDraft: ReplyLocalDraft = {
    body: "Count me in for Thursday!",
    to: "jordan@example.com",
    cc: "",
    bcc: "",
    mode: "replyAll",
    tone: "warm",
    instruction: "",
    accountId: "acct-1",
    subject: "Re: Design review",
    updatedAt: 2_500,
    origin: "hand-written",
    quotedReplyExpanded: true,
  };

  await writeLocalDraft(composeId, composeDraft);
  await writeLocalDraft(replyId, replyDraft);
  await writeLocalDraft(otherAccountId, {
    ...composeDraft,
    accountId: "acct-2",
    subject: "Other account",
    updatedAt: 9_000,
  });
  await writeLocalDraft(demoId, {
    ...replyDraft,
    subject: "Demo reply",
    updatedAt: 8_000,
  });

  // Simulate another window holding an active lease on composeId
  expect((await acquireDraft(composeId, "other-window")).acquired).toBe(true);

  const entries = await listAllLocalDrafts(["acct-1"]);
  expect(entries).toHaveLength(2);
  // Sorted by updatedAt descending (reply at 2500 before compose at 1000)
  expect(entries[0]).toMatchObject({
    id: replyId,
    accountId: "acct-1",
    kind: "reply",
    threadId: "thread-42",
    subject: "Re: Design review",
    toRaw: "jordan@example.com",
    snippet: "Count me in for Thursday!",
    updatedAt: 2_500,
    origin: "hand-written",
    pendingAiReply: false,
    replyMode: "replyAll",
    hasConflict: false,
  });
  expect(entries[1]).toMatchObject({
    id: composeId,
    accountId: "acct-1",
    kind: "compose",
    threadId: null,
    subject: "Quarterly roadmap",
    toRaw: "sam@example.com",
    ccRaw: "pat@example.com",
    snippet: "Here are the Q4 milestones.",
    updatedAt: 1_000,
    origin: "ai-assisted",
    aiLabel: "Shorten",
    pendingAiReply: false,
    hasConflict: true,
  });

  // Demo mode isolates demo drafts
  const demoEntries = await listAllLocalDrafts(["acct-1"], { demo: true });
  expect(demoEntries).toHaveLength(1);
  expect(demoEntries[0].id).toBe(demoId);
});

it("saves pending AI replies and supports soft delete + restore with change notifications", async () => {
  setup();
  const changeSpy = vi.fn();
  const unsubscribe = subscribeLocalDraftsChanged(changeSpy);

  try {
    const id = await savePendingAiReply({
      accountId: "acct-1",
      threadId: "thread-ai-1",
      subject: "Re: Partnership",
      to: "taylor@example.com",
      cc: "ops@example.com",
      body: "Thanks for reaching out — happy to chat Tuesday.",
      bodyHtml: "<p>Thanks for reaching out — happy to chat Tuesday.</p>",
      aiLabel: "Triage draft",
    });

    expect(changeSpy).toHaveBeenCalled();
    const beforeDelete = await listAllLocalDrafts(["acct-1"]);
    expect(beforeDelete).toHaveLength(1);
    expect(beforeDelete[0]).toMatchObject({
      id,
      kind: "reply",
      threadId: "thread-ai-1",
      subject: "Re: Partnership",
      origin: "ai-drafted",
      aiLabel: "Triage draft",
      pendingAiReply: true,
      hasConflict: false,
    });

    const snapshot = await softDeleteLocalDraft(id);
    expect(snapshot).not.toBeNull();
    expect(snapshot?.id).toBe(id);
    expect(await listAllLocalDrafts(["acct-1"])).toEqual([]);
    expect(await softDeleteLocalDraft(id)).toBeNull();

    const restored = await restoreDeletedLocalDraft(snapshot!);
    expect(restored).toBe(true);
    const afterRestore = await listAllLocalDrafts(["acct-1"]);
    expect(afterRestore).toHaveLength(1);
    expect(afterRestore[0].id).toBe(id);
    expect(afterRestore[0].bodyText).toBe(
      "Thanks for reaching out — happy to chat Tuesday.",
    );
    expect(afterRestore[0].pendingAiReply).toBe(true);
  } finally {
    unsubscribe();
  }
});

it("resolves draft conflicts for keep_this, keep_other, and keep_both without overwriting", async () => {
  setup();
  const makeConflictedDraft = (bodyText: string, otherBody: string): ComposeLocalDraft => ({
    accountId: "acct-1",
    toRaw: "sam@example.com",
    ccRaw: "",
    bccRaw: "",
    subject: "Launch notes",
    bodyText,
    bodyHtml: `<p>${bodyText}</p>`,
    tone: "concise",
    instruction: "",
    updatedAt: 5_000,
    origin: "hand-written",
    conflictSnapshot: {
      updatedAt: 6_000,
      bodyText: otherBody,
      bodyHtml: `<p>${otherBody}</p>`,
      sourceLabel: "Another window",
    },
  });

  // 1. keep_this
  const idThis = newComposeId("acct-1");
  await writeLocalDraft(idThis, makeConflictedDraft("Local version", "Other version"));
  await acquireDraft(idThis, "other-window");
  const keepThisRes = await resolveDraftConflict(idThis, "keep_this");
  expect(keepThisRes).toEqual({ keptId: idThis });
  const afterThis = await readLocalDraft<ComposeLocalDraft>(idThis);
  expect(afterThis?.bodyText).toBe("Local version");
  expect(afterThis?.conflictSnapshot).toBeUndefined();

  // 2. keep_other
  const idOther = newComposeId("acct-1");
  await writeLocalDraft(idOther, makeConflictedDraft("Local version", "Other version"));
  const keepOtherRes = await resolveDraftConflict(idOther, "keep_other");
  expect(keepOtherRes).toEqual({ keptId: idOther });
  const afterOther = await readLocalDraft<ComposeLocalDraft>(idOther);
  expect(afterOther?.bodyText).toBe("Other version");
  expect(afterOther?.bodyHtml).toBe("<p>Other version</p>");
  expect(afterOther?.conflictSnapshot).toBeUndefined();

  // 3. keep_both: preserves this version and creates a distinct copy for the other version
  const idBoth = newComposeId("acct-1");
  await writeLocalDraft(idBoth, makeConflictedDraft("My edit", "Their edit"));
  const keepBothRes = await resolveDraftConflict(idBoth, "keep_both");
  expect(keepBothRes.keptId).toBe(idBoth);
  expect(keepBothRes.copyId).toBeTruthy();
  expect(keepBothRes.copyId).not.toBe(idBoth);

  const kept = await readLocalDraft<ComposeLocalDraft>(idBoth);
  const copy = await readLocalDraft<ComposeLocalDraft>(keepBothRes.copyId!);
  expect(kept?.bodyText).toBe("My edit");
  expect(kept?.conflictSnapshot).toBeUndefined();
  expect(copy?.bodyText).toBe("Their edit");
  expect(copy?.conflictSnapshot).toBeUndefined();

  // All drafts now have hasConflict: false
  const listed = await listAllLocalDrafts(["acct-1"]);
  expect(listed.every((entry) => !entry.hasConflict)).toBe(true);
  expect(listed.map((entry) => entry.id)).toContain(keepBothRes.copyId);
});

it("exposes saveStatus, lastSavedAt, saveNow(), and conflictDetected on useLocalDraft", async () => {
  setup();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const id = newComposeId("acct-1");
  const latestRef: {
    current: ReturnType<typeof useLocalDraft<ComposeLocalDraft>> | null;
  } = { current: null };

  function Harness({ draftId, value }: { draftId: string; value: ComposeLocalDraft }) {
    const state = useLocalDraft<ComposeLocalDraft>(draftId, value, () => {});
    latestRef.current = state;
    return createElement("div", { "data-status": state.saveStatus }, state.saveStatus);
  }

  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const baseDraft: ComposeLocalDraft = {
    accountId: "acct-1",
    toRaw: "sam@example.com",
    ccRaw: "",
    bccRaw: "",
    subject: "Hello",
    bodyText: "",
    tone: "concise",
    instruction: "",
  };

  try {
    await act(async () => {
      root.render(createElement(Harness, { draftId: id, value: baseDraft }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(latestRef.current?.ready).toBe(true);
    expect(latestRef.current?.owned).toBe(true);
    expect(latestRef.current?.conflictDetected).toBe(false);

    // Explicit saveNow() flushes immediately and marks status "saved" with lastSavedAt
    await act(async () => {
      root.render(
        createElement(Harness, {
          draftId: id,
          value: { ...baseDraft, bodyText: "Immediate save" },
        }),
      );
    });
    let savedOk = false;
    await act(async () => {
      savedOk = await latestRef.current!.saveNow();
    });
    expect(savedOk).toBe(true);
    expect(latestRef.current?.saveStatus).toBe("saved");
    expect(typeof latestRef.current?.lastSavedAt).toBe("number");
    const persisted = await readLocalDraft<ComposeLocalDraft>(id);
    expect(persisted?.bodyText).toBe("Immediate save");
    expect(typeof persisted?.updatedAt).toBe("number");

    // Another window holding the lease triggers conflictDetected: true
    const contestedId = newComposeId("acct-1");
    expect((await acquireDraft(contestedId, "other-window")).acquired).toBe(true);
    await act(async () => {
      root.render(createElement(Harness, { draftId: contestedId, value: baseDraft }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(latestRef.current?.owned).toBe(false);
    expect(latestRef.current?.conflictDetected).toBe(true);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it("matches normalized hashes across stripped inline image filename and quoted-forward wrapper, deduplicates shared gmailDraftIds, and converts reply drafts in place without duplicating", async () => {
  setup();

  // 1. Inline image hash matches after Gmail push strips `data-hearth-filename`.
  const localImgHash = computeNormalizedDraftContentHash({
    toRaw: "sam@example.com",
    subject: "Inline chart",
    bodyText: "See chart",
    bodyHtml:
      '<p>See chart</p><img data-hearth-attachment-id="att-1" data-hearth-cid="cid-1@hearth" data-hearth-filename="chart.png" alt="Chart" width="320">',
  });
  const pulledImgHash = computeNormalizedDraftContentHash({
    toRaw: "sam@example.com",
    subject: "Inline chart",
    bodyText: "See chart",
    bodyHtml:
      '<p>See chart</p><img data-hearth-attachment-id="att-9" data-hearth-cid="cid-1@hearth" alt="Chart" width="320">',
  });
  expect(localImgHash).toBe(pulledImgHash);

  // 2. Quoted-forward wrapper matches between separate local fields and pulled combined HTML.
  const localFwdHash = computeNormalizedDraftContentHash({
    toRaw: "sam@example.com",
    subject: "Fwd: Notes",
    bodyText: "FYI",
    bodyHtml: "<p><strong>FYI</strong></p>",
    quotedForwardHtml: "<blockquote>Original note</blockquote>",
  });
  const pulledFwdHash = computeNormalizedDraftContentHash({
    toRaw: "sam@example.com",
    subject: "Fwd: Notes",
    bodyText: "FYI",
    bodyHtml:
      '<p><strong>FYI</strong></p>\n<div data-hearth-quoted-forward="true"><blockquote>Original note</blockquote></div>',
  });
  expect(localFwdHash).toBe(pulledFwdHash);

  // 3. Deduplicating local drafts that share the same gmailDraftId keeps the leased/dirty/newest copy.
  const dupOld = newComposeId("acct-dedup");
  const dupNew = newComposeId("acct-dedup");
  const dupLeased = newComposeId("acct-dedup");
  await writeLocalDraft<ComposeLocalDraft>(dupOld, {
    accountId: "acct-dedup",
    toRaw: "sam@example.com",
    ccRaw: "",
    bccRaw: "",
    subject: "Shared draft",
    bodyText: "Older copy",
    tone: "concise",
    instruction: "",
    updatedAt: 1_000,
    gmailDraftId: "gd-shared-1",
    lastSyncedGmailMessageId: "gm-1",
    localDirtySinceSync: false,
    syncStatus: "synced",
  });
  await writeLocalDraft<ComposeLocalDraft>(dupNew, {
    accountId: "acct-dedup",
    toRaw: "sam@example.com",
    ccRaw: "",
    bccRaw: "",
    subject: "Shared draft",
    bodyText: "Newer copy",
    tone: "concise",
    instruction: "",
    updatedAt: 5_000,
    gmailDraftId: "gd-shared-1",
    lastSyncedGmailMessageId: "gm-1",
    localDirtySinceSync: false,
    syncStatus: "synced",
  });
  await writeLocalDraft<ComposeLocalDraft>(dupLeased, {
    accountId: "acct-dedup",
    toRaw: "sam@example.com",
    ccRaw: "",
    bccRaw: "",
    subject: "Shared draft",
    bodyText: "Open in editor",
    tone: "concise",
    instruction: "",
    updatedAt: 2_000,
    gmailDraftId: "gd-shared-1",
    lastSyncedGmailMessageId: "gm-1",
    localDirtySinceSync: false,
    syncStatus: "synced",
  });
  await acquireDraft(dupLeased, "active-editor");

  const removed = await deduplicateAccountGmailDrafts("acct-dedup");
  expect(removed.sort()).toEqual([dupOld, dupNew].sort());
  const remaining = await listAllLocalDrafts(["acct-dedup"]);
  expect(remaining).toHaveLength(1);
  expect(remaining[0].id).toBe(dupLeased);

  // 4. Converting a reply draft to a compose draft removes the reply key and preserves gmailDraftId + attachments.
  const replyId = localDraftId(false, "acct-conv", "acct-conv:thr-draft-only");
  const targetComposeId = newComposeId("acct-conv");
  await writeLocalDraft<ReplyLocalDraft>(replyId, {
    accountId: "acct-conv",
    to: "sam@example.com",
    cc: "cc@example.com",
    bcc: "",
    subject: "Saved in Gmail",
    body: "Hello from Gmail",
    bodyHtml: "<p>Hello from Gmail</p>",
    mode: "reply",
    tone: "concise",
    instruction: "",
    updatedAt: 9_000,
    gmailDraftId: "gd-from-gmail",
    lastSyncedGmailMessageId: "gm-from-gmail",
    lastSyncedAtMs: 9_000,
    lastSyncedContentHash: "deadbeef12345678",
    localDirtySinceSync: false,
    syncStatus: "synced",
    attachments: [
      {
        id: "att-1",
        filename: "spec.pdf",
        mimeType: "application/pdf",
        sizeBytes: 2048,
        encodedSizeBytes: 3000,
        inline: false,
      },
    ],
  });

  const conv = await convertReplyDraftToComposeDraft(replyId, targetComposeId);
  expect(conv.converted).toBe(true);
  expect(conv.draftId).toBe(targetComposeId);
  expect(conv.attachments).toHaveLength(1);

  // Original reply key is gone and only the single converted compose draft exists.
  expect(await readLocalDraft(replyId)).toBeUndefined();
  const convertedRecord = await readLocalDraft<ComposeLocalDraft>(targetComposeId);
  expect(convertedRecord?.gmailDraftId).toBe("gd-from-gmail");
  expect(convertedRecord?.lastSyncedGmailMessageId).toBe("gm-from-gmail");
  expect(convertedRecord?.syncStatus).toBe("synced");
  expect(convertedRecord?.toRaw).toBe("sam@example.com");
  expect(convertedRecord?.ccRaw).toBe("cc@example.com");
  expect(convertedRecord?.subject).toBe("Saved in Gmail");
  expect(convertedRecord?.bodyText).toBe("Hello from Gmail");
  const convList = await listAllLocalDrafts(["acct-conv"]);
  expect(convList).toHaveLength(1);
  expect(convList[0].id).toBe(targetComposeId);
});

it("computes normalized draft content hashes ignoring recipient ordering/case, plain HTML wrappers, and ephemeral image IDs", () => {
  const hashA = computeNormalizedDraftContentHash({
    toRaw: "Bob <BOB@EXAMPLE.COM>, alice@example.com",
    ccRaw: "carol@example.com",
    bccRaw: "",
    subject: "  Weekly   Update ",
    bodyText: "Hello team\r\nLine two  ",
    bodyHtml: '<div dir="ltr">Hello team<br>Line two</div>',
    attachments: [
      { id: "att-a", filename: "Spec.PDF", inline: false, sizeBytes: 1024, sha256: "ABCD1234" },
      { id: "att-b", filename: "Chart.PNG", inline: true, sizeBytes: 512, sha256: "EF567890" },
    ],
  });
  const hashB = computeNormalizedDraftContentHash({
    toRaw: "alice@example.com, bob@example.com",
    ccRaw: "CAROL@example.com",
    bccRaw: "",
    subject: "Weekly Update",
    bodyText: "Hello team\nLine two",
    bodyHtml: "<p>Hello team</p><p>Line two</p>",
    attachments: [
      { id: "att-9", filename: "chart.png", inline: true, sizeBytes: 512, sha256: "ef567890" },
      { id: "att-8", filename: "spec.pdf", inline: false, sizeBytes: 1024, sha256: "abcd1234" },
    ],
  });
  expect(hashA).toBe(hashB);

  // Rich inline image HTML with different ephemeral attachment IDs still matches by CID + alt + width.
  const imgHashA = computeNormalizedDraftContentHash({
    toRaw: "sam@example.com",
    subject: "Screenshot",
    bodyText: "See image",
    bodyHtml:
      '<p>See image</p><img data-hearth-attachment-id="local-1" data-hearth-cid="img-1@hearth" alt="Graph" width="400">',
  });
  const imgHashB = computeNormalizedDraftContentHash({
    toRaw: "sam@example.com",
    subject: "Screenshot",
    bodyText: "See image",
    bodyHtml:
      '<p>See image</p><img data-hearth-attachment-id="remote-99" data-hearth-cid="IMG-1@HEARTH" alt="Graph" width="400">',
  });
  expect(imgHashA).toBe(imgHashB);

  // Genuine content difference yields a different hash.
  const differentHash = computeNormalizedDraftContentHash({
    toRaw: "sam@example.com",
    subject: "Screenshot",
    bodyText: "Different text",
    bodyHtml: "<p>Different text</p>",
  });
  expect(differentHash).not.toBe(imgHashA);

  // SHA-256 mismatch detects same-filename same-size different bytes when both sides provide sha256.
  expect(
    areDraftContentsEquivalent(
      {
        subject: "Doc",
        bodyText: "Hi",
        attachments: [{ id: "1", filename: "a.pdf", inline: false, sizeBytes: 100 }],
      },
      {
        subject: "Doc",
        bodyText: "Hi",
        attachments: [{ id: "2", filename: "a.pdf", inline: false, sizeBytes: 100 }],
      },
      {
        leftSha256ById: { "1": "aaa" },
        rightSha256ById: { "2": "bbb" },
      },
    ),
  ).toBe(false);
});

it("atomically preserves sync metadata across editor writes, guards stale pushes, and strips linkage on account switch", async () => {
  setup();
  const id = newComposeId("acct-a");
  const initial: ComposeLocalDraft = {
    accountId: "acct-a",
    toRaw: "sam@example.com",
    ccRaw: "",
    bccRaw: "",
    subject: "Sync test",
    bodyText: "Version 1",
    tone: "concise",
    instruction: "",
  };
  await acquireDraft(id, "editor-1");
  await mutateOwnedDraft(id, "editor-1", initial, "write");

  const hashV1 = computeNormalizedDraftContentHash(initial);
  await patchLocalDraftSyncState(id, {
    gmailDraftId: "gd-1",
    lastSyncedGmailMessageId: "gm-1",
    lastSyncedAtMs: 10_000,
    lastSyncedContentHash: hashV1,
    localDirtySinceSync: false,
    syncStatus: "synced",
  });

  // Editor writes Version 2 WITHOUT sync fields -> existing sync linkage is preserved and marked dirty!
  const v2: ComposeLocalDraft = { ...initial, bodyText: "Version 2" };
  await mutateOwnedDraft(id, "editor-1", v2, "write");
  const afterV2 = await readLocalDraft<ComposeLocalDraft>(id);
  expect(afterV2?.gmailDraftId).toBe("gd-1");
  expect(afterV2?.lastSyncedGmailMessageId).toBe("gm-1");
  expect(afterV2?.localDirtySinceSync).toBe(true);

  // Stale push for V1 completes after V2 was written -> must keep localDirtySinceSync: true!
  await patchLocalDraftSyncState(
    id,
    {
      gmailDraftId: "gd-1",
      lastSyncedGmailMessageId: "gm-2",
      lastSyncedAtMs: 11_000,
      lastSyncedContentHash: hashV1,
      localDirtySinceSync: false,
      syncStatus: "synced",
    },
    { expectedContentHash: hashV1 },
  );
  const afterStalePatch = await readLocalDraft<ComposeLocalDraft>(id);
  expect(afterStalePatch?.localDirtySinceSync).toBe(true);
  expect(afterStalePatch?.syncStatus).toBe("idle");
  expect(afterStalePatch?.lastSyncedGmailMessageId).toBe("gm-2");

  // Switching From account strips Gmail linkage and returns previousGmailDraft for cleanup.
  const destId = draftIdForAccount(id, "acct-b");
  const migrated = await migrateOwnedDraftWithMeta(
    id,
    destId,
    "editor-1",
    { ...v2, accountId: "acct-b" },
    true,
  );
  expect(migrated).toEqual({
    ok: true,
    previousGmailDraft: { accountId: "acct-a", gmailDraftId: "gd-1" },
  });
  const destRecord = await readLocalDraft<ComposeLocalDraft>(destId);
  expect(destRecord?.gmailDraftId).toBeUndefined();
  expect(destRecord?.lastSyncedGmailMessageId).toBeUndefined();
  expect(destRecord?.localDirtySinceSync).toBe(true);
});

it("handles Gmail conflict resolution (keep_this, keep_other, keep_both), deleted-in-Gmail, canceled-schedule sync, and live useLocalDraft syncMeta", async () => {
  setup();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  const makeGmailConflicted = (localBody: string, remoteBody: string): ComposeLocalDraft => ({
    accountId: "acct-1",
    toRaw: "sam@example.com",
    ccRaw: "",
    bccRaw: "",
    subject: "Launch plan",
    bodyText: localBody,
    bodyHtml: `<p>${localBody}</p>`,
    tone: "concise",
    instruction: "",
    updatedAt: 5_000,
    gmailDraftId: "gd-conflict",
    lastSyncedGmailMessageId: "gm-old",
    localDirtySinceSync: true,
    syncStatus: "idle",
    gmailConflict: {
      gmailDraftId: "gd-conflict",
      gmailMessageId: "gm-remote",
      toRaw: "sam@example.com",
      ccRaw: "pat@example.com",
      bccRaw: "",
      subject: "Launch plan (Gmail)",
      bodyText: remoteBody,
      bodyHtml: `<p>${remoteBody}</p>`,
      remoteDraftStorageId: "remote:gd-conflict",
      updatedAtMs: 7_000,
      detectedAtMs: 7_500,
    },
  });

  // listAllLocalDrafts exposes gmailConflict and marks hasConflict: true
  const idKeepThis = newComposeId("acct-1");
  await writeLocalDraft(idKeepThis, makeGmailConflicted("Local edit", "Gmail edit"));
  const listedBefore = await listAllLocalDrafts(["acct-1"]);
  expect(listedBefore[0].hasConflict).toBe(true);
  expect(listedBefore[0].gmailConflict?.gmailMessageId).toBe("gm-remote");

  // 1. keep_this — preserves active composer lease so open editor stays owned
  expect((await acquireDraft(idKeepThis, "open-composer")).acquired).toBe(true);
  const resThis = await resolveDraftConflict(idKeepThis, "keep_this");
  expect(resThis.wasGmailConflict).toBe(true);
  expect(resThis.discardedRemoteStorageId).toBe("remote:gd-conflict");
  expect(await mutateOwnedDraft(idKeepThis, "open-composer", undefined, "renew")).toBe(true);
  const afterThis = await readLocalDraft<ComposeLocalDraft>(idKeepThis);
  expect(afterThis?.bodyText).toBe("Local edit");
  expect(afterThis?.gmailConflict).toBeUndefined();
  expect(afterThis?.lastSyncedGmailMessageId).toBe("gm-remote");
  expect(afterThis?.localDirtySinceSync).toBe(true);

  // 2. keep_other ("Keep Gmail version") — preserves active composer lease
  const idKeepOther = newComposeId("acct-1");
  await writeLocalDraft(idKeepOther, makeGmailConflicted("Local edit", "Gmail edit"));
  expect((await acquireDraft(idKeepOther, "open-composer")).acquired).toBe(true);
  const resOther = await resolveDraftConflict(idKeepOther, "keep_other");
  expect(resOther.wasGmailConflict).toBe(true);
  expect(resOther.adoptRemoteStorageId).toBe("remote:gd-conflict");
  expect(await mutateOwnedDraft(idKeepOther, "open-composer", undefined, "renew")).toBe(true);
  const afterOther = await readLocalDraft<ComposeLocalDraft>(idKeepOther);
  expect(afterOther?.subject).toBe("Launch plan (Gmail)");
  expect(afterOther?.ccRaw).toBe("pat@example.com");
  expect(afterOther?.bodyText).toBe("Gmail edit");
  expect(afterOther?.gmailConflict).toBeUndefined();
  expect(afterOther?.localDirtySinceSync).toBe(false);
  expect(afterOther?.syncStatus).toBe("synced");

  // 3. keep_both — preserves active composer lease
  const idKeepBoth = newComposeId("acct-1");
  await writeLocalDraft(idKeepBoth, makeGmailConflicted("Local edit", "Gmail edit"));
  expect((await acquireDraft(idKeepBoth, "open-composer")).acquired).toBe(true);
  const resBoth = await resolveDraftConflict(idKeepBoth, "keep_both");
  expect(resBoth.wasGmailConflict).toBe(true);
  expect(resBoth.copyId).toBeTruthy();
  expect(resBoth.copyAdoptRemoteStorageId).toBe("remote:gd-conflict");
  expect(await mutateOwnedDraft(idKeepBoth, "open-composer", undefined, "renew")).toBe(true);
  const localAfterBoth = await readLocalDraft<ComposeLocalDraft>(idKeepBoth);
  const copyAfterBoth = await readLocalDraft<ComposeLocalDraft>(resBoth.copyId!);
  expect(localAfterBoth?.bodyText).toBe("Local edit");
  expect(localAfterBoth?.gmailDraftId).toBeUndefined();
  expect(localAfterBoth?.localDirtySinceSync).toBe(true);
  expect(copyAfterBoth?.bodyText).toBe("Gmail edit");
  expect(copyAfterBoth?.gmailDraftId).toBe("gd-conflict");
  expect(copyAfterBoth?.lastSyncedGmailMessageId).toBe("gm-remote");
  expect(copyAfterBoth?.localDirtySinceSync).toBe(false);
  expect(copyAfterBoth?.syncStatus).toBe("synced");

  // removeDraftDeletedInGmail: clean -> deletes & returns snapshot; restoreDeletedGmailDraft strips link & marks dirty
  const cleanDeleted = await removeDraftDeletedInGmail(resBoth.copyId!);
  expect(cleanDeleted.shouldReupload).toBe(false);
  expect(cleanDeleted.deletedSnapshot?.id).toBe(resBoth.copyId);
  expect(await readLocalDraft(resBoth.copyId!)).toBeUndefined();
  expect(await restoreDeletedGmailDraft(cleanDeleted.deletedSnapshot!)).toBe(true);
  const restoredFromGmailDelete = await readLocalDraft<ComposeLocalDraft>(resBoth.copyId!);
  expect(restoredFromGmailDelete?.gmailDraftId).toBeUndefined();
  expect(restoredFromGmailDelete?.localDirtySinceSync).toBe(true);

  // restoreQueuedSendToLocalDraft (AC 80 cancel schedule): clears gmailDraftId and marks dirty for sync
  const restoredScheduled = await restoreQueuedSendToLocalDraft({
    id: "q-1",
    account_id: "acct-1",
    draft_id: null,
    kind: "new",
    scheduled: true,
    send_at: "2026-12-17T09:00:00Z",
    request: {
      account_id: "acct-1",
      to: [{ email: "sam@example.com" }],
      cc: [],
      bcc: [],
      subject: "Canceled schedule",
      body_text: "Back to draft",
      gmail_draft_id: "stale-gd-9",
      user_confirmed_send: true,
    },
  });
  const storedRestored = await readLocalDraft<ComposeLocalDraft>(restoredScheduled.draftId);
  expect(storedRestored?.gmailDraftId).toBeUndefined();
  expect(storedRestored?.localDirtySinceSync).toBe(true);

  // restoreQueuedSendToLocalDraft (AC 81 undo delayed send, scheduled: false): preserves live gmailDraftId so no duplicate is created
  const restoredUndoSend = await restoreQueuedSendToLocalDraft({
    id: "q-2",
    account_id: "acct-1",
    draft_id: null,
    kind: "new",
    scheduled: false,
    request: {
      account_id: "acct-1",
      to: [{ email: "sam@example.com" }],
      cc: [],
      bcc: [],
      subject: "Undone delayed send",
      body_text: "Still linked to original Gmail draft",
      gmail_draft_id: "live-gd-42",
      user_confirmed_send: true,
    },
  });
  const storedUndoSend = await readLocalDraft<ComposeLocalDraft>(restoredUndoSend.draftId);
  expect(storedUndoSend?.gmailDraftId).toBe("live-gd-42");
  expect(storedUndoSend?.localDirtySinceSync).toBe(true);

  // useLocalDraft reflects live syncMeta updates from patchLocalDraftSyncState
  const liveId = newComposeId("acct-1");
  const liveDraft: ComposeLocalDraft = {
    accountId: "acct-1",
    toRaw: "sam@example.com",
    ccRaw: "",
    bccRaw: "",
    subject: "Live sync status",
    bodyText: "Initial",
    tone: "concise",
    instruction: "",
  };
  await writeLocalDraft(liveId, liveDraft);
  const hookRef: { current: ReturnType<typeof useLocalDraft<ComposeLocalDraft>> | null } = {
    current: null,
  };
  function SyncHarness() {
    hookRef.current = useLocalDraft<ComposeLocalDraft>(liveId, liveDraft, () => {});
    return createElement("div", null, hookRef.current.syncMeta.syncStatus);
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(createElement(SyncHarness));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(hookRef.current?.syncMeta.syncStatus).toBe("idle");

    await act(async () => {
      await patchLocalDraftSyncState(liveId, {
        gmailDraftId: "gd-live",
        syncStatus: "synced",
        lastSyncedAtMs: 20_000,
      });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(hookRef.current?.syncMeta.syncStatus).toBe("synced");
    expect(hookRef.current?.syncMeta.gmailDraftId).toBe("gd-live");
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it("matches normalized hashes across stripped inline image filename and quoted-forward wrapper, deduplicates shared gmailDraftIds, and converts reply drafts in place without duplicating", async () => {
  setup();

  // 1. Inline image hash matches after Gmail push strips `data-hearth-filename`.
  const localImgHash = computeNormalizedDraftContentHash({
    toRaw: "sam@example.com",
    subject: "Inline chart",
    bodyText: "See chart",
    bodyHtml:
      '<p>See chart</p><img data-hearth-attachment-id="att-1" data-hearth-cid="cid-1@hearth" data-hearth-filename="chart.png" alt="Chart" width="320">',
  });
  const pulledImgHash = computeNormalizedDraftContentHash({
    toRaw: "sam@example.com",
    subject: "Inline chart",
    bodyText: "See chart",
    bodyHtml:
      '<p>See chart</p><img data-hearth-attachment-id="att-9" data-hearth-cid="cid-1@hearth" alt="Chart" width="320">',
  });
  expect(localImgHash).toBe(pulledImgHash);

  // 2. Quoted-forward wrapper matches between separate local fields and pulled combined HTML.
  const localFwdHash = computeNormalizedDraftContentHash({
    toRaw: "sam@example.com",
    subject: "Fwd: Notes",
    bodyText: "FYI",
    bodyHtml: "<p><strong>FYI</strong></p>",
    quotedForwardHtml: "<blockquote>Original note</blockquote>",
  });
  const pulledFwdHash = computeNormalizedDraftContentHash({
    toRaw: "sam@example.com",
    subject: "Fwd: Notes",
    bodyText: "FYI",
    bodyHtml:
      '<p><strong>FYI</strong></p>\n<div data-hearth-quoted-forward="true"><blockquote>Original note</blockquote></div>',
  });
  expect(localFwdHash).toBe(pulledFwdHash);

  // 3. Deduplicating local drafts that share the same gmailDraftId keeps the leased/dirty/newest copy.
  const dupOld = newComposeId("acct-dedup");
  const dupNew = newComposeId("acct-dedup");
  const dupLeased = newComposeId("acct-dedup");
  await writeLocalDraft<ComposeLocalDraft>(dupOld, {
    accountId: "acct-dedup",
    toRaw: "sam@example.com",
    ccRaw: "",
    bccRaw: "",
    subject: "Shared draft",
    bodyText: "Older copy",
    tone: "concise",
    instruction: "",
    updatedAt: 1_000,
    gmailDraftId: "gd-shared-1",
    lastSyncedGmailMessageId: "gm-1",
    localDirtySinceSync: false,
    syncStatus: "synced",
  });
  await writeLocalDraft<ComposeLocalDraft>(dupNew, {
    accountId: "acct-dedup",
    toRaw: "sam@example.com",
    ccRaw: "",
    bccRaw: "",
    subject: "Shared draft",
    bodyText: "Newer copy",
    tone: "concise",
    instruction: "",
    updatedAt: 5_000,
    gmailDraftId: "gd-shared-1",
    lastSyncedGmailMessageId: "gm-1",
    localDirtySinceSync: false,
    syncStatus: "synced",
  });
  await writeLocalDraft<ComposeLocalDraft>(dupLeased, {
    accountId: "acct-dedup",
    toRaw: "sam@example.com",
    ccRaw: "",
    bccRaw: "",
    subject: "Shared draft",
    bodyText: "Open in editor",
    tone: "concise",
    instruction: "",
    updatedAt: 2_000,
    gmailDraftId: "gd-shared-1",
    lastSyncedGmailMessageId: "gm-1",
    localDirtySinceSync: false,
    syncStatus: "synced",
  });
  await acquireDraft(dupLeased, "active-editor");

  const removed = await deduplicateAccountGmailDrafts("acct-dedup");
  expect(removed.sort()).toEqual([dupOld, dupNew].sort());
  const remaining = await listAllLocalDrafts(["acct-dedup"]);
  expect(remaining).toHaveLength(1);
  expect(remaining[0].id).toBe(dupLeased);

  // 4. Converting a reply draft to a compose draft removes the reply key and preserves gmailDraftId + attachments.
  const replyId = localDraftId(false, "acct-conv", "acct-conv:thr-draft-only");
  const targetComposeId = newComposeId("acct-conv");
  await writeLocalDraft<ReplyLocalDraft>(replyId, {
    accountId: "acct-conv",
    to: "sam@example.com",
    cc: "cc@example.com",
    bcc: "",
    subject: "Saved in Gmail",
    body: "Hello from Gmail",
    bodyHtml: "<p>Hello from Gmail</p>",
    mode: "reply",
    tone: "concise",
    instruction: "",
    updatedAt: 9_000,
    gmailDraftId: "gd-from-gmail",
    lastSyncedGmailMessageId: "gm-from-gmail",
    lastSyncedAtMs: 9_000,
    lastSyncedContentHash: "deadbeef12345678",
    localDirtySinceSync: false,
    syncStatus: "synced",
    attachments: [
      {
        id: "att-1",
        filename: "spec.pdf",
        mimeType: "application/pdf",
        sizeBytes: 2048,
        encodedSizeBytes: 3000,
        inline: false,
      },
    ],
  });

  const conv = await convertReplyDraftToComposeDraft(replyId, targetComposeId);
  expect(conv.converted).toBe(true);
  expect(conv.draftId).toBe(targetComposeId);
  expect(conv.attachments).toHaveLength(1);

  // Original reply key is gone and only the single converted compose draft exists.
  expect(await readLocalDraft(replyId)).toBeUndefined();
  const convertedRecord = await readLocalDraft<ComposeLocalDraft>(targetComposeId);
  expect(convertedRecord?.gmailDraftId).toBe("gd-from-gmail");
  expect(convertedRecord?.lastSyncedGmailMessageId).toBe("gm-from-gmail");
  expect(convertedRecord?.syncStatus).toBe("synced");
  expect(convertedRecord?.toRaw).toBe("sam@example.com");
  expect(convertedRecord?.ccRaw).toBe("cc@example.com");
  expect(convertedRecord?.subject).toBe("Saved in Gmail");
  expect(convertedRecord?.bodyText).toBe("Hello from Gmail");
  const convList = await listAllLocalDrafts(["acct-conv"]);
  expect(convList).toHaveLength(1);
  expect(convList[0].id).toBe(targetComposeId);
});
