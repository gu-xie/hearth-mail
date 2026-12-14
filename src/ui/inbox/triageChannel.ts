import type { OpKind } from "../../contracts";

/** Cross-window messages contain identifiers and operation metadata only. */
export type TriageMessage =
  | { type: "history-request" }
  | { type: "history"; latest: string | null }
  | { type: "triage"; id: string; threadId: string; kind: OpKind }
  | { type: "undo"; id: string }
  | { type: "started"; id: string }
  | { type: "removed"; id: string }
  | { type: "retry"; id: string }
  | { type: "settled"; id: string; threadId: string }
  | { type: "error"; id: string };

export function openTriageChannel(onMessage: (message: TriageMessage) => void) {
  if (typeof BroadcastChannel === "undefined") return null;
  const channel = new BroadcastChannel("hearth-triage-v1");
  channel.onmessage = (event: MessageEvent<TriageMessage>) => onMessage(event.data);
  return channel;
}

export function triageId() {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
