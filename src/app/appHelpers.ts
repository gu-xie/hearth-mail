import type { AppConfig, EmailAddress, Message, Thread } from "../contracts";
import { BROWSER_DEMO_CONFIG } from "../demoFallback";
import type { DraftAttachmentMeta } from "../ui/compose/attachmentTypes";
import type { QuotedForwardPayload } from "../ui/compose/composeHtml";
import type { ReplyMode } from "../ui/compose/helpers";
import type { DeletedDraftSnapshot } from "../ui/compose/localDraftStore";
import type { ReplyDraftState } from "../ui/compose/ReplyDraftCard";
import { DEFAULT_APP_CONFIG } from "../ui/settings";

export const SETTINGS_SHORTCUT_DEDUPE_MS = 500;

export type AppView = "inbox" | "calendar" | "settings" | "onboarding";
export type DemoUpdateState = "available" | "installing" | "ready" | "error" | "ignored";

export type ReplyTarget = {
  thread: Thread;
  message?: Message;
  mode: ReplyMode;
  actionSeq?: number;
  restoredDraft?: ReplyDraftState;
};

export type SendDelayToastState = {
  queueId: string;
  delaySeconds: number;
  sendAtMs: number;
  startedAtMs: number;
  undoing?: boolean;
};

export type SendUndoneToastState = {
  id: number;
  message: string;
};

export type DraftUndoToastState = {
  id: string;
  message: string;
  snapshot: DeletedDraftSnapshot;
  pendingRelease?: { accountId: string; draftId: string } | null;
  fromGmailDelete?: boolean;
};

export type ScheduleToastState =
  | {
      id: number;
      kind: "scheduled";
      queueId: string;
      sendAt: string;
      showFirstTimeNote: boolean;
      undoing?: boolean;
    }
  | {
      id: number;
      kind: "schedule_canceled";
      queueId: string;
      sendAt?: string | null;
      restoredDraftId: string;
      undoing?: boolean;
    };

export type PendingAiReplyDraftState = {
  threadId: string;
  accountId: string;
  body: string;
  aiLabel?: string;
};

export type ComposePrefillState = {
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  body: string;
  bodyHtml?: string;
  quotedForward?: QuotedForwardPayload | null;
  notice?: string;
  attachments?: DraftAttachmentMeta[];
};

export function formatEmailAddressList(addrs: readonly EmailAddress[]): string {
  return addrs
    .map((addr) => {
      const name = addr.name?.trim();
      return name ? `${name} <${addr.email}>` : addr.email;
    })
    .filter(Boolean)
    .join(", ");
}

export function isAlreadySendingError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /already sending/i.test(msg);
}

export function isTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__)
  );
}

export const systemLight =
  typeof window !== "undefined"
    ? window.matchMedia?.("(prefers-color-scheme: light)")
    : undefined;

export function watchAppearance(update: () => void) {
  systemLight?.addEventListener("change", update);
  return () => systemLight?.removeEventListener("change", update);
}

export function extractDraftAccountId(snapshot: DeletedDraftSnapshot): string {
  const fromValue = snapshot.value.accountId?.trim();
  if (fromValue) return fromValue;
  try {
    const parsed: unknown = JSON.parse(snapshot.id);
    if (Array.isArray(parsed) && parsed.length === 4 && typeof parsed[1] === "string") {
      return parsed[1];
    }
  } catch {
    // Ignore malformed draft IDs.
  }
  return "";
}

/** Browser preview only: `?onboarding` opens the first-run wizard over the demo data. */
export function initialView(tauri: boolean): AppView {
  if (tauri || typeof window === "undefined") return "inbox";
  return new URLSearchParams(window.location.search).has("onboarding")
    ? "onboarding"
    : "inbox";
}

/** Browser preview only: `?demoUpdate=available|installing|ready|error|ignored` previews update UI states. */
export function readDemoUpdateParam(tauri: boolean): DemoUpdateState | null {
  if (tauri || typeof window === "undefined") return null;
  const raw = new URLSearchParams(window.location.search).get("demoUpdate");
  if (
    raw === "available" ||
    raw === "installing" ||
    raw === "ready" ||
    raw === "error" ||
    raw === "ignored"
  ) {
    return raw;
  }
  return null;
}

export function readInitialConfig(tauri: boolean): AppConfig {
  const initial = tauri ? DEFAULT_APP_CONFIG : BROWSER_DEMO_CONFIG;
  if (typeof window === "undefined") return initial;
  if (!tauri) {
    const urlTheme = new URLSearchParams(window.location.search).get("theme");
    if (urlTheme === "system" || urlTheme === "dark" || urlTheme === "light") {
      return {
        ...initial,
        layout: {
          ...initial.layout,
          theme: urlTheme,
        },
      };
    }
  }
  try {
    const { theme } = JSON.parse(localStorage.getItem("hearth.appearance") ?? "{}");
    if (theme === "system" || theme === "dark" || theme === "light") {
      return {
        ...initial,
        layout: {
          ...initial.layout,
          theme,
        },
      };
    }
  } catch {
    // Demo storage may be unavailable or contain an older preference.
  }
  return initial;
}
