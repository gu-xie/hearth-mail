// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { SplitInboxView } from "../SplitInboxView";
import { DEFAULT_SPLIT_CATEGORIES } from "../inboxState";
import { BROWSER_DEMO_THREADS } from "../../../demoFallback";
import type { InboxApiAdapter } from "../inboxState";

class Channel {
  static all = new Set<Channel>();
  onmessage: ((event: MessageEvent) => void) | null = null;
  constructor(public name: string) { Channel.all.add(this); }
  postMessage(data: unknown) {
    for (const peer of Channel.all) if (peer !== this && peer.name === this.name) peer.onmessage?.({ data } as MessageEvent);
  }
  close() { Channel.all.delete(this); }
}

it("serializes a popout undo ahead of enqueue resolution and ignores duplicate requests", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("BroadcastChannel", Channel);
  const thread = BROWSER_DEMO_THREADS[0];
  let finishEnqueue!: (value: Awaited<ReturnType<InboxApiAdapter["enqueueOp"]>>) => void;
  const enqueueOp = vi.fn(() => new Promise<Awaited<ReturnType<InboxApiAdapter["enqueueOp"]>>>((resolve) => { finishEnqueue = resolve; }));
  const undoOp = vi.fn().mockResolvedValue({ id: "reverse" });
  const api: InboxApiAdapter = { enqueueOp, undoOp, getThread: vi.fn().mockResolvedValue({ thread, messages: [], labels: [] }) };
  const element = document.createElement("div"); document.body.append(element);
  const root = createRoot(element);
  const peer = new Channel("hearth-triage-v1");
  const messages: unknown[] = [];
  peer.onmessage = (event) => messages.push(event.data);
  try {
    await act(async () => { root.render(<SplitInboxView enableWindowTriage categories={DEFAULT_SPLIT_CATEGORIES} threads={[thread]} api={api} />); });
    await act(async () => {
      peer.postMessage({ type: "triage", id: "op-1", threadId: thread.id, kind: "archive" });
      peer.postMessage({ type: "undo", id: "op-1" });
      peer.postMessage({ type: "undo", id: "op-1" });
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    });
    expect(enqueueOp).toHaveBeenCalledOnce();
    expect(undoOp).not.toHaveBeenCalled();
    await act(async () => { finishEnqueue({ id: "server-op" } as Awaited<ReturnType<InboxApiAdapter["enqueueOp"]>>); });
    expect(undoOp).toHaveBeenCalledOnce();
    expect(undoOp).toHaveBeenCalledWith("server-op");
    expect(messages).toContainEqual({ type: "removed", id: "op-1" });
    expect(JSON.stringify(messages)).not.toContain(thread.subject);
  } finally {
    await act(async () => root.unmount());
    peer.close(); element.remove(); vi.unstubAllGlobals();
  }
});

it("shares the latest action with late joiners and supports clicking Undo", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("BroadcastChannel", Channel);
  const thread = BROWSER_DEMO_THREADS[0];
  const api: InboxApiAdapter = {
    enqueueOp: vi.fn().mockResolvedValue({ id: "server-late" }),
    undoOp: vi.fn().mockResolvedValue({ id: "reverse" }),
    getThread: vi.fn().mockResolvedValue({ thread, messages: [], labels: [] }),
  };
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const peer = new Channel("hearth-triage-v1");
  const received: unknown[] = [];
  try {
    await act(async () => root.render(<SplitInboxView enableWindowTriage shortcutsEnabled={false}
      categories={DEFAULT_SPLIT_CATEGORIES} threads={[thread]} api={api} />));
    await act(async () => peer.postMessage({ type: "triage", id: "late", threadId: thread.id, kind: "archive" }));
    peer.onmessage = event => received.push(event.data);
    peer.postMessage({ type: "history-request" });
    expect(received).toEqual([{ type: "history", latest: "late" }]);
    await act(async () => document.querySelector<HTMLButtonElement>(".btn-undo")!.click());
    expect(api.undoOp).toHaveBeenCalledWith("server-late");
    peer.postMessage({ type: "history-request" });
    expect(received.at(-1)).toEqual({ type: "history", latest: null });
  } finally {
    await act(async () => root.unmount());
    document.body.replaceChildren();
    peer.close();
    vi.unstubAllGlobals();
  }
});
