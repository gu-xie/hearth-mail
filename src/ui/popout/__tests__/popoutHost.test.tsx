// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { PopoutHost } from "../PopoutHost";
import { hearthApi, listenHearthEvent } from "../../../contracts";

const nativeWindow = vi.hoisted(() => ({ listen: vi.fn().mockResolvedValue(() => {}), setTitle: vi.fn().mockResolvedValue(undefined), onCloseRequested: vi.fn().mockResolvedValue(() => {}), close: vi.fn().mockResolvedValue(undefined) }));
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
vi.mock("../../compose", () => ({ ComposeModal: () => null, ReplyDraftCard: () => null }));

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
