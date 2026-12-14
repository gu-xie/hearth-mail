// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ComposeModal } from "../ComposeModal";
import { localDraftId, readLocalDraft, writeLocalDraft } from "../localDraftStore";

beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(() => { document.body.innerHTML = ""; vi.unstubAllGlobals(); });
async function settle() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); }); }

it("does not save an untouched blank draft and restores edits after a quick close", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  const id = localDraftId(false, "a");
  const host = document.body.appendChild(document.createElement("div"));
  let root = createRoot(host);
  const view = <ComposeModal isOpen draftId={id} accounts={[]} initialAccountId="a" />;
  await act(async () => root.render(view)); await settle();
  expect(await readLocalDraft(id)).toBeUndefined();
  const body = host.querySelector<HTMLTextAreaElement>("#compose-body")!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(body, "Keep this"); body.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => root.unmount());
  root = createRoot(host); await act(async () => root.render(view)); await settle();
  expect(host.querySelector<HTMLTextAreaElement>("#compose-body")?.value).toBe("Keep this");
  await act(async () => root.unmount());
});

it("fails closed when draft storage cannot be read", async () => {
  vi.stubGlobal("indexedDB", undefined);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host); const send = vi.fn(); const discard = vi.fn();
  await act(async () => root.render(<ComposeModal isOpen draftId={localDraftId(false, "a")} accounts={[]} initialAccountId="a" initialTo="x@example.com" initialSubject="s" initialBody="body" onSend={send} onDiscard={discard} />));
  await settle();
  expect(host.textContent).toContain("Could not access local drafts");
  expect(host.querySelector("fieldset")?.disabled).toBe(true);
  await act(async () => host.querySelector('[role="dialog"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true })));
  expect(send).not.toHaveBeenCalled(); expect(discard).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});

it("keeps a destination draft intact when From changes", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  const a = localDraftId(false, "a"), b = localDraftId(false, "b");
  await writeLocalDraft(b, { bodyText: "destination" });
  const host = document.body.appendChild(document.createElement("div")); const root = createRoot(host);
  const accounts = [{ id: "a", email: "a@example.com" }, { id: "b", email: "b@example.com" }] as React.ComponentProps<typeof ComposeModal>["accounts"];
  await act(async () => root.render(<ComposeModal isOpen draftId={a} accounts={accounts} initialAccountId="a" initialBody="source" />)); await settle();
  const select = host.querySelector<HTMLSelectElement>("#compose-from")!;
  await act(async () => { select.value = "b"; select.dispatchEvent(new Event("change", { bubbles: true })); }); await settle();
  expect(host.querySelector<HTMLSelectElement>("#compose-from")?.value).toBe("a"); expect(host.textContent).toContain("already exists");
  expect(await readLocalDraft(b)).toEqual({ bodyText: "destination" });
  await act(async () => root.unmount());
});

it("restores the moved draft under the new account after closing", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  const a = localDraftId(false, "a"), b = localDraftId(false, "b");
  const host = document.body.appendChild(document.createElement("div")); let root = createRoot(host);
  const accounts = [{ id: "a", email: "a@example.com" }, { id: "b", email: "b@example.com" }] as React.ComponentProps<typeof ComposeModal>["accounts"];
  await act(async () => root.render(<ComposeModal isOpen draftId={a} accounts={accounts} initialAccountId="a" initialBody="moved text" />)); await settle();
  const select = host.querySelector<HTMLSelectElement>("#compose-from")!;
  await act(async () => { select.value = "b"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await act(async () => root.unmount());
  root = createRoot(host);
  await act(async () => root.render(<ComposeModal isOpen draftId={b} accounts={accounts} initialAccountId="b" />)); await settle();
  expect(host.querySelector<HTMLTextAreaElement>("#compose-body")?.value).toBe("moved text");
  expect(host.querySelector<HTMLSelectElement>("#compose-from")?.value).toBe("b");
  expect(await readLocalDraft(a)).toBeUndefined();
  await act(async () => root.unmount());
});

it("hands off the latest text before opening and excludes a competing window", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  const { acquireDraft, newComposeId, savedComposeDrafts } = await import("../localDraftStore");
  const id = newComposeId("a");
  expect(newComposeId("a")).not.toBe(id);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const open = vi.fn(async (key: string, _account: string) => {
    return acquireDraft(key, "new-window");
  });
  try {
    await act(async () => root.render(<ComposeModal isOpen draftId={id} accounts={[]} initialAccountId="a" onPopout={async (key, account) => { await open(key, account); }} />));
    await settle();
    const body = host.querySelector<HTMLTextAreaElement>("#compose-body")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(body, "Latest");
      body.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const move = Array.from(host.querySelectorAll("button")).find(b => b.textContent?.includes("Pop out"))!;
    expect(move.title).toBe("Open in New Window");
    await act(async () => move.click());
    await settle();
    expect(open).toHaveBeenCalledWith(id, "a");
    expect(await open.mock.results[0].value).toMatchObject({ acquired: true, value: { bodyText: "Latest" } });
    expect((await acquireDraft(id, "third-window")).acquired).toBe(false);
    expect(await savedComposeDrafts(["a"])).toMatchObject([{ id }]);
    expect(await savedComposeDrafts(["b"])).toEqual([]);
  } finally { await act(async () => root.unmount()); }
});

it("reclaims editing on a failed window launch", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  const id = localDraftId(false, "a");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ComposeModal isOpen draftId={id} accounts={[]} initialAccountId="a"
      initialBody="Preserve" onPopout={async () => { throw new Error("Window unavailable"); }} />));
    await settle();
    await act(async () => Array.from(host.querySelectorAll("button")).find(b => b.textContent?.includes("Pop out"))!.click());
    await settle();
    expect(host.textContent).toContain("Continue editing here");
    expect(host.querySelector<HTMLTextAreaElement>("#compose-body:enabled")?.value).toBe("Preserve");
  } finally { await act(async () => root.unmount()); }
});

it("flushes a closing native draft and releases its lease before another editor mounts", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  const { acquireDraft } = await import("../localDraftStore");
  const id = localDraftId(false, "account");
  const closeRef = { current: null as null | (() => Promise<boolean>) };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ComposeModal isOpen draftId={id} accounts={[]} initialAccountId="account"
      closeRef={closeRef} initialBody="Before closing" />));
    await settle();
    expect((await acquireDraft(id, "other")).acquired).toBe(false);
    await act(async () => { expect(await closeRef.current!()).toBe(true); });
    expect(await acquireDraft(id, "other")).toMatchObject({ acquired: true, value: { bodyText: "Before closing" } });
  } finally { await act(async () => root.unmount()); }
});

it("releases the previous lease when a mounted editor switches draft IDs", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  const { acquireDraft, useLocalDraft } = await import("../localDraftStore");
  const first = localDraftId(false, "first"), second = localDraftId(false, "second");
  function Editor({ id }: { id: string }) {
    const draft = useLocalDraft(id, "", () => {});
    return <span>{draft.ready && draft.owned ? "ready" : "waiting"}</span>;
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Editor id={first} />)); await settle();
    await act(async () => root.render(<Editor id={second} />)); await settle();
    expect(host.textContent).toBe("ready");
    expect((await acquireDraft(first, "other-first")).acquired).toBe(true);
    expect((await acquireDraft(second, "other-second")).acquired).toBe(false);
  } finally { await act(async () => root.unmount()); }
});

it("keeps the draft open and intact if discard cannot remove it", async () => {
  const storage = new IDBFactory();
  vi.stubGlobal("indexedDB", storage);
  const id = localDraftId(false, "account");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const discard = vi.fn(), close = vi.fn(), storageError = vi.fn();
  try {
    await act(async () => root.render(<ComposeModal isOpen draftId={id} accounts={[]} initialAccountId="account"
      initialBody="Keep this" onDiscard={discard} onClose={close} onStorageError={storageError} />));
    await settle();
    vi.stubGlobal("indexedDB", undefined);
    await act(async () => Array.from(host.querySelectorAll("button")).find(b => b.textContent?.includes("Discard"))!.click());
    await settle();
    expect(discard).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(storageError).toHaveBeenCalledOnce();
    expect(host.querySelector<HTMLTextAreaElement>("#compose-body")?.value).toBe("Keep this");
    vi.stubGlobal("indexedDB", storage);
    expect(await readLocalDraft(id)).toMatchObject({ bodyText: "Keep this" });
  } finally { vi.stubGlobal("indexedDB", storage); await act(async () => root.unmount()); }
});

it("releases the native sheet draft before close so a window can resume it immediately", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  const { acquireDraft, newComposeId } = await import("../localDraftStore");
  const id = newComposeId("a");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const close = vi.fn(() => acquireDraft(id, "next-window"));
  await act(async () => root.render(<ComposeModal isOpen draftId={id} accounts={[]} initialAccountId="a"
    initialBody="Resume me" onPopout={async () => {}} onClose={close} />));
  await settle();
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Close compose modal"]')!.click());
  await settle();
  expect(close).toHaveBeenCalledTimes(1);
  expect(await close.mock.results[0].value).toMatchObject({ acquired: true, value: { bodyText: "Resume me" } });
  await act(async () => root.unmount());
});
