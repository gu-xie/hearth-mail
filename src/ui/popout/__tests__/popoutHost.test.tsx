// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { PopoutHost } from "../PopoutHost";
import { hearthApi, listenHearthEvent } from "../../../contracts";
import {
  BROWSER_DEMO_ACCOUNTS,
  BROWSER_DEMO_THREADS,
  browserFallbackGenerateDraft,
  browserFallbackSendMessage,
} from "../../../demoFallback";
import { localDraftId } from "../../compose/localDraftStore";

const composeModalSpy = vi.hoisted(() => vi.fn((_props: Record<string, unknown>) => null));
const replyDraftCardSpy = vi.hoisted(() => vi.fn((_props: Record<string, unknown>) => null));
const nativeWindow = vi.hoisted(() => ({ listen: vi.fn().mockResolvedValue(() => {}), setTitle: vi.fn().mockResolvedValue(undefined), onCloseRequested: vi.fn().mockResolvedValue(() => {}), close: vi.fn().mockResolvedValue(undefined), startDragging: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => nativeWindow }));
vi.mock("../../../windowMetrics", () => ({ useWindowMetrics: vi.fn() }));
vi.mock("../../../contracts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../contracts")>();
  return { ...actual, hearthApi: { getThread: vi.fn(), listAccounts: vi.fn().mockResolvedValue([]), getConfig: vi.fn().mockRejectedValue(null), setZoom: vi.fn().mockResolvedValue(undefined) }, listenHearthEvent: vi.fn().mockResolvedValue(() => {}) };
});

it("keeps an unready draft window open instead of closing without saving", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    await act(async () => { root.render(<PopoutHost route={{ kind: "compose", id: "draft" }} />); });
    const handler = nativeWindow.onCloseRequested.mock.calls[0][0];
    const event = { preventDefault: vi.fn() };
    await act(async () => { await handler(event); });
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(document.body.textContent).toContain("Draft is busy or could not be saved");
  } finally { await act(async () => root.unmount()); confirm.mockRestore(); }
});
vi.mock("../../thread", () => ({ ThreadView: ({ thread }: { thread: { thread: { subject: string } } | null }) => <div>{thread?.thread.subject}</div> }));
vi.mock("../../compose", () => ({
  ComposeModal: (props: Record<string, unknown>) => composeModalSpy(props),
  ReplyDraftCard: (props: Record<string, unknown>) => replyDraftCardSpy(props),
}));

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); document.body.replaceChildren(); });

it("keeps the newest conversation when refresh responses arrive out of order", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let onUpdate!: (event: { thread_id: string }) => void;
  vi.mocked(listenHearthEvent).mockImplementation(((_name: unknown, callback: typeof onUpdate) => { onUpdate = callback; return Promise.resolve(() => {}); }) as typeof listenHearthEvent);
  let finishOld!: (value: never) => void;
  let finishNew!: (value: never) => void;
  vi.mocked(hearthApi.getThread).mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; })).mockImplementationOnce(() => new Promise(resolve => { finishNew = resolve; }));
  const element = document.body.appendChild(document.createElement("div"));
  const root = createRoot(element);
  try {
    await act(async () => { root.render(<PopoutHost route={{ kind: "thread", id: "synthetic" }} />); });
    await act(async () => { onUpdate({ thread_id: "synthetic" }); finishNew({ thread: { id: "synthetic", subject: "New" }, messages: [] } as never); });
    await act(async () => { finishOld({ thread: { id: "synthetic", subject: "Old" }, messages: [] } as never); });
    expect(element.textContent).toContain("New");
    expect(element.textContent).not.toContain("Old");
  } finally { await act(async () => root.unmount()); }
});

it("falls back to demo accounts, threads, and demo localDraftId when popping out a reply with no real accounts", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const demoThread = BROWSER_DEMO_THREADS[0];
  vi.mocked(hearthApi.listAccounts).mockResolvedValueOnce([]);
  vi.mocked(hearthApi.getThread).mockRejectedValueOnce(new Error("Thread not found in SQLite"));
  const element = document.body.appendChild(document.createElement("div"));
  const root = createRoot(element);
  try {
    await act(async () => {
      root.render(<PopoutHost route={{ kind: "reply", id: demoThread.id, accountId: demoThread.account_id }} />);
    });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(replyDraftCardSpy).toHaveBeenCalled();
    const lastProps = replyDraftCardSpy.mock.calls[replyDraftCardSpy.mock.calls.length - 1][0];
    expect(lastProps).toMatchObject({
      draftId: localDraftId(true, demoThread.account_id, demoThread.id),
      accounts: BROWSER_DEMO_ACCOUNTS,
      accountId: demoThread.account_id,
      threadId: demoThread.id,
      subject: demoThread.subject,
      onGenerateDraft: browserFallbackGenerateDraft,
      onSend: browserFallbackSendMessage,
    });
    expect(element.textContent).not.toContain("Could not load this conversation.");
  } finally {
    await act(async () => root.unmount());
  }
});

it("falls back to demo accounts and demo handlers when popping out compose with no real accounts", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const demoDraftId = localDraftId(true, BROWSER_DEMO_ACCOUNTS[0].id);
  vi.mocked(hearthApi.listAccounts).mockResolvedValueOnce([]);
  const element = document.body.appendChild(document.createElement("div"));
  const root = createRoot(element);
  try {
    await act(async () => {
      root.render(<PopoutHost route={{ kind: "compose", id: demoDraftId, accountId: BROWSER_DEMO_ACCOUNTS[0].id }} />);
    });
    await act(async () => { await Promise.resolve(); });

    expect(composeModalSpy).toHaveBeenCalled();
    const lastProps = composeModalSpy.mock.calls[composeModalSpy.mock.calls.length - 1][0];
    expect(lastProps).toMatchObject({
      draftId: demoDraftId,
      accounts: BROWSER_DEMO_ACCOUNTS,
      initialAccountId: BROWSER_DEMO_ACCOUNTS[0].id,
      onGenerateDraft: browserFallbackGenerateDraft,
      onSend: browserFallbackSendMessage,
      onSendWithIdempotency: browserFallbackSendMessage,
    });

    const titlebar = element.querySelector<HTMLElement>(".popout-titlebar[data-tauri-drag-region]");
    expect(titlebar).not.toBeNull();
    expect(titlebar?.textContent).toContain("New Message");
    expect(titlebar?.textContent).toContain("Manual Send Only");
    // Compose has an interactive From: selector right below, so titlebar must not duplicate the account label
    expect(titlebar?.querySelector(".popout-titlebar-account")).toBeNull();
    await act(async () => {
      titlebar!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    });
    expect(nativeWindow.startDragging).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
  }
});

it("keeps thread popout titlebar minimal without duplicating the subject or showing duplicate account chips in reply popouts", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const demoThread = BROWSER_DEMO_THREADS[0];
  const account = BROWSER_DEMO_ACCOUNTS.find((a) => a.id === demoThread.account_id)!;
  vi.mocked(hearthApi.listAccounts).mockResolvedValue(BROWSER_DEMO_ACCOUNTS);
  vi.mocked(hearthApi.getThread).mockResolvedValue({
    thread: demoThread,
    labels: [],
    messages: [],
  } as never);

  const threadEl = document.body.appendChild(document.createElement("div"));
  const threadRoot = createRoot(threadEl);
  const replyEl = document.body.appendChild(document.createElement("div"));
  const replyRoot = createRoot(replyEl);

  try {
    await act(async () => {
      threadRoot.render(<PopoutHost route={{ kind: "thread", id: demoThread.id }} />);
      replyRoot.render(
        <PopoutHost route={{ kind: "reply", id: demoThread.id, accountId: demoThread.account_id }} />,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Thread popout sets native window title to the subject, keeps titlebar quiet ("Thread") + single account pill
    expect(nativeWindow.setTitle).toHaveBeenCalledWith(demoThread.subject);
    const threadTitlebar = threadEl.querySelector<HTMLElement>(".popout-titlebar")!;
    expect(threadTitlebar.querySelector(".popout-title")?.textContent).toBe("Thread");
    expect(threadTitlebar.textContent).not.toContain(demoThread.subject);
    expect(threadTitlebar.querySelectorAll(".popout-titlebar-account")).toHaveLength(1);
    expect(threadTitlebar.querySelector(".popout-titlebar-account")?.textContent).toBe(account.email);

    // Reply popout has interactive From: selector + footer attribution, so titlebar omits duplicate account pill
    const replyTitlebar = replyEl.querySelector<HTMLElement>(".popout-titlebar")!;
    expect(replyTitlebar.querySelector(".popout-title")?.textContent).toBe(`Re: ${demoThread.subject}`);
    expect(replyTitlebar.querySelector(".popout-titlebar-account")).toBeNull();
  } finally {
    await act(async () => {
      threadRoot.unmount();
      replyRoot.unmount();
    });
  }
});

it("renders smoked-glass error banner with dismiss and reply error state when thread fails to load", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.mocked(hearthApi.listAccounts).mockResolvedValueOnce(BROWSER_DEMO_ACCOUNTS);
  vi.mocked(hearthApi.getThread).mockRejectedValueOnce(new Error("offline"));
  const element = document.body.appendChild(document.createElement("div"));
  const root = createRoot(element);
  try {
    await act(async () => {
      root.render(<PopoutHost route={{ kind: "reply", id: "missing" }} />);
    });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(element.querySelector(".popout-alert")).not.toBeNull();
    expect(element.querySelector(".popout-state")).not.toBeNull();
    expect(element.textContent).toContain("Could not load this conversation.");

    const dismiss = element.querySelector<HTMLButtonElement>(".popout-alert-dismiss")!;
    await act(async () => { dismiss.click(); });
    expect(element.querySelector(".popout-alert")).toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});
