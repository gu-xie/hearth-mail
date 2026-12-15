// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ComposeModal } from "../ComposeModal";
import { ReplyDraftCard } from "../ReplyDraftCard";
import { localDraftId, mutateOwnedDraft, readLocalDraft, writeLocalDraft } from "../localDraftStore";
import {
  editField,
  getEditorHtml,
  getEditorText,
  getToolbarButton,
  isEditorEnabled,
  setEditorSelection,
} from "./editorTestUtils";
import type { Message } from "../../../contracts/types";

beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(() => { document.body.innerHTML = ""; vi.unstubAllGlobals(); });

async function waitFor(predicate: () => boolean, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 2));
    });
  }
  expect(predicate()).toBe(true);
}

function createGatedIndexedDB(inner: IDBFactory) {
  let gate: Promise<void> | null = null;
  let release: (() => void) | null = null;
  const wrapped = Object.create(inner) as IDBFactory;
  wrapped.open = ((name: string, version?: number) => {
    const req = inner.open(name, version);
    if (!gate) return req;
    const currentGate = gate;
    gate = null;
    const proxy: Record<string, unknown> = {};
    let onsuccess: ((this: IDBOpenDBRequest, ev: Event) => unknown) | null = null;
    Object.defineProperties(proxy, {
      result: { get: () => req.result },
      error: { get: () => req.error },
      onupgradeneeded: { set: (fn) => { req.onupgradeneeded = fn; } },
      onerror: { set: (fn) => { req.onerror = fn; } },
      onblocked: { set: (fn) => { req.onblocked = fn; } },
      onsuccess: {
        set: (fn) => {
          onsuccess = fn;
          req.onsuccess = (ev) => {
            void currentGate.then(() => onsuccess?.call(req, ev));
          };
        },
      },
    });
    return proxy as unknown as IDBOpenDBRequest;
  }) as IDBFactory["open"];
  return {
    idb: wrapped,
    pauseNextOpen() {
      gate = new Promise<void>(resolve => { release = resolve; });
      return () => { release?.(); release = null; };
    },
  };
}

it("does not save an untouched blank draft and restores edits after a quick close", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  const id = localDraftId(false, "a");
  const host = document.body.appendChild(document.createElement("div"));
  let root = createRoot(host);
  const view = <ComposeModal isOpen draftId={id} accounts={[]} initialAccountId="a" />;
  await act(async () => root.render(view));
  await waitFor(() => host.querySelector("#compose-body") !== null);
  expect(await readLocalDraft(id)).toBeUndefined();
  const body = host.querySelector<HTMLElement>("#compose-body")!;
  await editField(body, "Keep this");
  await act(async () => root.unmount());
  root = createRoot(host);
  await act(async () => root.render(view));
  await waitFor(() => host.querySelector("#compose-body") !== null);
  expect(getEditorText(host.querySelector<HTMLElement>("#compose-body")!)).toBe("Keep this");
  await act(async () => root.unmount());
});

it("fails closed when draft storage cannot be read", async () => {
  vi.stubGlobal("indexedDB", undefined);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host); const send = vi.fn(); const discard = vi.fn();
  await act(async () => root.render(<ComposeModal isOpen draftId={localDraftId(false, "a")} accounts={[]} initialAccountId="a" initialTo="x@example.com" initialSubject="s" initialBody="body" onSend={send} onDiscard={discard} />));
  await waitFor(() => host.textContent?.includes("Could not access local drafts") ?? false);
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
  await act(async () => root.render(<ComposeModal isOpen draftId={a} accounts={accounts} initialAccountId="a" initialBody="source" />));
  await waitFor(() => host.querySelector("#compose-from") !== null);
  const select = host.querySelector<HTMLSelectElement>("#compose-from")!;
  await act(async () => { select.value = "b"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await waitFor(() => (host.textContent?.includes("already exists") ?? false) && host.querySelector("#compose-from") !== null);
  expect(host.querySelector<HTMLSelectElement>("#compose-from")?.value).toBe("a"); expect(host.textContent).toContain("already exists");
  expect(await readLocalDraft(b)).toEqual({ bodyText: "destination" });
  await act(async () => root.unmount());
});

it("restores the moved draft under the new account after closing", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  const a = localDraftId(false, "a"), b = localDraftId(false, "b");
  const host = document.body.appendChild(document.createElement("div")); let root = createRoot(host);
  const accounts = [{ id: "a", email: "a@example.com" }, { id: "b", email: "b@example.com" }] as React.ComponentProps<typeof ComposeModal>["accounts"];
  await act(async () => root.render(<ComposeModal isOpen draftId={a} accounts={accounts} initialAccountId="a" initialBody="moved text" />));
  await waitFor(() => host.querySelector("#compose-from") !== null);
  const select = host.querySelector<HTMLSelectElement>("#compose-from")!;
  await act(async () => { select.value = "b"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await act(async () => root.unmount());
  root = createRoot(host);
  await act(async () => root.render(<ComposeModal isOpen draftId={b} accounts={accounts} initialAccountId="b" />));
  await waitFor(() => host.querySelector("#compose-body") !== null);
  expect(getEditorText(host.querySelector<HTMLElement>("#compose-body")!)).toBe("moved text");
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
    await waitFor(() => host.querySelector("#compose-body") !== null);
    const body = host.querySelector<HTMLElement>("#compose-body")!;
    await editField(body, "Latest");
    const move = Array.from(host.querySelectorAll("button")).find(b => b.textContent?.includes("Pop out"))!;
    expect(move.title).toBe("Open in New Window");
    await act(async () => move.click());
    await waitFor(() => open.mock.calls.length === 1);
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
    await waitFor(() => host.querySelector("#compose-body") !== null);
    await act(async () => Array.from(host.querySelectorAll("button")).find(b => b.textContent?.includes("Pop out"))!.click());
    await waitFor(() => (host.textContent?.includes("Continue editing here") ?? false) && isEditorEnabled(host.querySelector<HTMLElement>("#compose-body")));
    expect(host.textContent).toContain("Continue editing here");
    expect(getEditorText(host.querySelector<HTMLElement>("#compose-body")!)).toBe("Preserve");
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
    await waitFor(() => host.querySelector("#compose-body") !== null);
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
    await act(async () => root.render(<Editor id={first} />));
    await waitFor(() => host.textContent === "ready");
    await act(async () => root.render(<Editor id={second} />));
    await waitFor(() => host.textContent === "ready");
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
    await waitFor(() => host.querySelector("#compose-body") !== null);
    vi.stubGlobal("indexedDB", undefined);
    await act(async () => Array.from(host.querySelectorAll("button")).find(b => b.textContent?.includes("Discard"))!.click());
    await waitFor(() => storageError.mock.calls.length === 1);
    expect(discard).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(storageError).toHaveBeenCalledOnce();
    expect(getEditorText(host.querySelector<HTMLElement>("#compose-body")!)).toBe("Keep this");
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
  try {
    await act(async () => root.render(<ComposeModal isOpen draftId={id} accounts={[]} initialAccountId="a"
      initialBody="Resume me" onPopout={async () => {}} onClose={close} />));
    await waitFor(() => host.querySelector("#compose-body") !== null);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Close compose modal"]')!.click());
    await waitFor(() => close.mock.calls.length === 1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(await close.mock.results[0].value).toMatchObject({ acquired: true, value: { bodyText: "Resume me" } });
  } finally { await act(async () => root.unmount()); }
});

it("waits for an in-flight lease acquisition and releases it before closing a native compose sheet", async () => {
  const gated = createGatedIndexedDB(new IDBFactory());
  vi.stubGlobal("indexedDB", gated.idb);
  const { acquireDraft, newComposeId } = await import("../localDraftStore");
  const id = newComposeId("a");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const close = vi.fn(() => acquireDraft(id, "next-window"));
  const releaseAcquire = gated.pauseNextOpen();
  try {
    await act(async () => root.render(<ComposeModal isOpen draftId={id} accounts={[]} initialAccountId="a"
      initialBody="Resume me" onPopout={async () => {}} onClose={close} />));
    expect(host.querySelector("#compose-body")).toBeNull();
    expect(host.textContent).toContain("Loading local draft");
    // Close before the initial acquireDraft resolves.
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Close compose modal"]')!.click());
    expect(close).not.toHaveBeenCalled();
    // Let the initial acquisition finish; ComposeModal must flush and release before onClose runs.
    releaseAcquire();
    await waitFor(() => close.mock.calls.length === 1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(await close.mock.results[0].value).toMatchObject({ acquired: true, value: { bodyText: "Resume me" } });
    // Even while ComposeModal remains mounted, the next window retains ownership.
    expect(await mutateOwnedDraft(id, "next-window", undefined, "renew")).toBe(true);
  } finally { releaseAcquire(); await act(async () => root.unmount()); }
});

it("preserves an existing saved draft when closed before initial acquisition resolves", async () => {
  const gated = createGatedIndexedDB(new IDBFactory());
  vi.stubGlobal("indexedDB", gated.idb);
  const { acquireDraft, newComposeId } = await import("../localDraftStore");
  const id = newComposeId("a");
  await writeLocalDraft(id, {
    accountId: "a",
    toRaw: "",
    ccRaw: "",
    bccRaw: "",
    subject: "Saved subject",
    bodyText: "Saved body",
    tone: "concise",
    instruction: "",
  });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const close = vi.fn(() => acquireDraft(id, "next-window"));
  const releaseAcquire = gated.pauseNextOpen();
  try {
    await act(async () => root.render(<ComposeModal isOpen draftId={id} accounts={[]} initialAccountId="a"
      onPopout={async () => {}} onClose={close} />));
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Close compose modal"]')!.click());
    expect(close).not.toHaveBeenCalled();
    releaseAcquire();
    await waitFor(() => close.mock.calls.length === 1);
    expect(await close.mock.results[0].value).toMatchObject({
      acquired: true,
      value: { subject: "Saved subject", bodyText: "Saved body" },
    });
  } finally { releaseAcquire(); await act(async () => root.unmount()); }
});

it("closes cleanly before acquisition resolves when another window already owns the lease", async () => {
  const gated = createGatedIndexedDB(new IDBFactory());
  vi.stubGlobal("indexedDB", gated.idb);
  const { acquireDraft, newComposeId } = await import("../localDraftStore");
  const id = newComposeId("a");
  expect((await acquireDraft(id, "other-window")).acquired).toBe(true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const close = vi.fn();
  const releaseAcquire = gated.pauseNextOpen();
  try {
    await act(async () => root.render(<ComposeModal isOpen draftId={id} accounts={[]} initialAccountId="a"
      onPopout={async () => {}} onClose={close} />));
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Close compose modal"]')!.click());
    expect(close).not.toHaveBeenCalled();
    releaseAcquire();
    await waitFor(() => close.mock.calls.length === 1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(await mutateOwnedDraft(id, "other-window", undefined, "renew")).toBe(true);
  } finally { releaseAcquire(); await act(async () => root.unmount()); }
});

it("waits for an in-flight lease acquisition before closeRef resolves on a popout window", async () => {
  const gated = createGatedIndexedDB(new IDBFactory());
  vi.stubGlobal("indexedDB", gated.idb);
  const { acquireDraft } = await import("../localDraftStore");
  const id = localDraftId(false, "account");
  const closeRef = { current: null as null | (() => Promise<boolean>) };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const releaseAcquire = gated.pauseNextOpen();
  try {
    await act(async () => root.render(<ComposeModal isOpen draftId={id} accounts={[]} initialAccountId="account"
      closeRef={closeRef} initialBody="Closing early" />));
    let closeDone = false;
    const closePromise = closeRef.current!().then(ok => { closeDone = true; return ok; });
    await act(async () => { await Promise.resolve(); });
    expect(closeDone).toBe(false);
    releaseAcquire();
    await act(async () => { expect(await closePromise).toBe(true); });
    expect(await acquireDraft(id, "other")).toMatchObject({ acquired: true, value: { bodyText: "Closing early" } });
  } finally { releaseAcquire(); await act(async () => root.unmount()); }
});

it("preserves rich formatting across close/reopen and pop-out handoff, and opens legacy plain-text drafts cleanly", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  const { acquireDraft, newComposeId } = await import("../localDraftStore");
  const id = newComposeId("a");
  const host = document.body.appendChild(document.createElement("div"));
  let root = createRoot(host);

  try {
    // 1. Compose formatted draft (bold + link) -> save & close -> reopen -> formatting preserved
    await act(async () =>
      root.render(<ComposeModal isOpen draftId={id} accounts={[]} initialAccountId="a" />),
    );
    await waitFor(() => host.querySelector("#compose-body") !== null);
    const body = host.querySelector<HTMLElement>("#compose-body")!;
    await editField(body, "Bold link");
    await setEditorSelection(body, 0, "Bold".length);
    await act(async () => {
      getToolbarButton(host, "bold").click();
    });
    await setEditorSelection(body, "Bold ".length, "Bold link".length);
    await act(async () => {
      getToolbarButton(host, "link").click();
    });
    const urlInput = host.querySelector<HTMLInputElement>('input[aria-label="Link URL"]')!;
    await editField(urlInput, "https://example.com/spec");
    const applyBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Apply"),
    )!;
    await act(async () => applyBtn.click());
    await waitFor(() => getEditorHtml(body).includes("<strong>Bold</strong>"));

    await act(async () => root.unmount());
    root = createRoot(host);

    // Reopen saved draft
    const popoutSnapshots: unknown[] = [];
    await act(async () =>
      root.render(
        <ComposeModal
          isOpen
          draftId={id}
          accounts={[]}
          initialAccountId="a"
          onPopout={async (key) => {
            popoutSnapshots.push(await acquireDraft(key, "popout-window"));
          }}
        />,
      ),
    );
    await waitFor(() => host.querySelector("#compose-body") !== null);
    const reopened = host.querySelector<HTMLElement>("#compose-body")!;
    expect(getEditorText(reopened)).toBe("Bold link");
    expect(getEditorHtml(reopened)).toContain("<strong>Bold</strong>");
    expect(getEditorHtml(reopened)).toContain('href="https://example.com/spec"');

    // Pop-out handoff preserves bodyHtml in IndexedDB for the new window
    const popoutBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Pop out"),
    )!;
    await act(async () => popoutBtn.click());
    await waitFor(() => popoutSnapshots.length === 1);
    expect(popoutSnapshots[0]).toMatchObject({
      acquired: true,
      value: {
        bodyText: "Bold link",
        bodyHtml: expect.stringContaining("<strong>Bold</strong>"),
      },
    });

    // 2. Legacy plain-text draft (no bodyHtml field) opens cleanly as plain text
    const legacyId = newComposeId("a");
    await writeLocalDraft(legacyId, {
      accountId: "a",
      toRaw: "sam@example.com",
      ccRaw: "",
      bccRaw: "",
      subject: "Legacy draft",
      bodyText: "First paragraph\n\nSecond paragraph",
      tone: "concise",
      instruction: "",
    });
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () =>
      root.render(<ComposeModal isOpen draftId={legacyId} accounts={[]} initialAccountId="a" />),
    );
    await waitFor(() => host.querySelector("#compose-body") !== null);
    const legacyEditor = host.querySelector<HTMLElement>("#compose-body")!;
    expect(getEditorText(legacyEditor)).toBe("First paragraph\n\nSecond paragraph");
    expect(legacyEditor.querySelector("strong")).toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});

it("preserves formatted note and non-editable HTML forward block across ReplyDraftCard reopen and pop-out handoff", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  const { acquireDraft } = await import("../localDraftStore");
  const draftId = localDraftId(false, "acc-a", "thr-fwd-rich");
  const htmlMsg: Message = {
    id: "m-fwd-rich",
    thread_id: "thr-fwd-rich",
    account_id: "acc-a",
    provider_message_id: "pm-fwd-rich",
    from_addr: { name: "Sam", email: "sam@example.com" },
    to_addrs: [{ email: "alex@example.com" }],
    cc_addrs: [],
    bcc_addrs: [],
    subject: "Launch Checklist",
    snippet: "Checklist",
    body_text: "Checklist item",
    body_html: "<p>Original <em>italic</em> checklist</p>",
    sent_at: "2026-12-14T10:00:00Z",
    is_unread: false,
    is_draft: false,
    has_attachments: false,
    headers_json: null,
    label_ids: [],
    created_at: "2026-12-14T10:00:00Z",
  };
  const host = document.body.appendChild(document.createElement("div"));
  let root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <ReplyDraftCard
          draftId={draftId}
          accountId="acc-a"
          threadId="thr-fwd-rich"
          subject="Launch Checklist"
          to={[]}
          initialMode="forward"
          message={htmlMsg}
          autoDraftOnReply={false}
        />,
      ),
    );
    await waitFor(() => host.querySelector(".ai-draft-editor") !== null);
    const editor = host.querySelector<HTMLElement>(".ai-draft-editor")!;
    await editField(editor, "Please review");
    await setEditorSelection(editor, 0, "Please".length);
    await act(async () => {
      getToolbarButton(host, "bold").click();
    });
    await waitFor(() => getEditorHtml(editor).includes("<strong>Please</strong>"));

    await act(async () => root.unmount());
    root = createRoot(host);

    // Reopen in pop-out window (ReplyDraftCard with default initialMode="reply" restores forward mode + HTML block!)
    let handoffRead: unknown;
    await act(async () =>
      root.render(
        <ReplyDraftCard
          draftId={draftId}
          accountId="acc-a"
          threadId="thr-fwd-rich"
          subject="Launch Checklist"
          to={[]}
          message={htmlMsg}
          autoDraftOnReply={false}
          onPopout={async (key) => {
            handoffRead = await acquireDraft(key, "popout-reply");
          }}
        />,
      ),
    );
    await waitFor(() => host.querySelector(".quoted-forward-block") !== null);
    const reopened = host.querySelector<HTMLElement>(".ai-draft-editor")!;
    expect(getEditorText(reopened)).toBe("Please review");
    expect(getEditorHtml(reopened)).toContain("<strong>Please</strong>");
    expect(host.querySelector(".quoted-forward-block")?.innerHTML).toContain("<em>italic</em>");

    const popoutBtn = host.querySelector<HTMLButtonElement>("button.btn-popout")!;
    await act(async () => popoutBtn.click());
    await waitFor(() => handoffRead !== undefined);
    expect(handoffRead).toMatchObject({
      acquired: true,
      value: {
        mode: "forward",
        body: "Please review",
        bodyHtml: expect.stringContaining("<strong>Please</strong>"),
        quotedForwardHtml: expect.stringContaining("<em>italic</em>"),
      },
    });
  } finally {
    await act(async () => root.unmount());
  }
});
