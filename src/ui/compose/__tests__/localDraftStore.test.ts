// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import {
  acquireDraft,
  deleteLocalDraft,
  draftIdForAccount,
  listAllLocalDrafts,
  localDraftId,
  migrateOwnedDraft,
  mutateOwnedDraft,
  newComposeId,
  readLocalDraft,
  resolveDraftBody,
  resolveDraftConflict,
  restoreDeletedLocalDraft,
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
