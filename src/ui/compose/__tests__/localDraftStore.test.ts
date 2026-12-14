// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { acquireDraft, deleteLocalDraft, draftIdForAccount, localDraftId, migrateOwnedDraft, mutateOwnedDraft, readLocalDraft, writeLocalDraft } from "../localDraftStore";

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
