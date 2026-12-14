import { HEARTH_COMMANDS } from "../../contracts";
import { invoke } from "@tauri-apps/api/core";

export type PopoutRoute = { kind: "thread" | "compose" | "reply"; id: string; accountId?: string };

export function parsePopoutRoute(search: string): PopoutRoute | null {
  const params = new URLSearchParams(search);
  const kind = params.get("popout");
  const id = params.get("id");
  if ((kind !== "thread" && kind !== "compose" && kind !== "reply") || !id || id.length > 1024) return null;
  return { kind, id, accountId: params.get("account") ?? undefined };
}

/** `id` is a thread ID, or a stable opaque local draft ID for compose. */
export function openPopout(route: PopoutRoute): Promise<void> {
  return invoke(HEARTH_COMMANDS.OPEN_POPOUT, { kind: route.kind, id: route.id, accountId: route.accountId ?? null });
}
