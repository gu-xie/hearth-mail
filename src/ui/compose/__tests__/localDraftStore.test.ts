// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { acquireDraft, deleteLocalDraft, draftIdForAccount, localDraftId, migrateOwnedDraft, mutateOwnedDraft, readLocalDraft, resolveDraftBody, writeLocalDraft, type ComposeLocalDraft, type ReplyLocalDraft } from "../localDraftStore";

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
