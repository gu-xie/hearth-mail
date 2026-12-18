import { useCallback, useEffect, useState } from "react";
import {
  HEARTH_EVENTS,
  listenHearthEvent,
  type Account,
} from "../../contracts";
import {
  defaultGmailSetupApi,
  errorMessage,
  isTauriRuntime,
  type GmailSetupApi,
} from "./gmailSetup";

export type GmailConnectPhase = "idle" | "starting" | "waiting" | "connected" | "failed";

export interface GmailConnectState {
  phase: GmailConnectPhase;
  error: string | null;
  account: Account | null;
  reconnectingAccountId?: string | null;
}

export type GoogleSignInErrorKind =
  | "user_cap"
  | "org_restricted"
  | "cancelled"
  | "timeout"
  | "unavailable"
  | "other";

export interface ClassifiedGoogleSignInError {
  kind: GoogleSignInErrorKind;
  title: string;
  message: string;
  recommendAppPassword: boolean;
}

/**
 * Classifies Google OAuth errors into plain-language explanations with an app-password fallback
 * recommendation. Never includes secrets.
 */
export function classifyGoogleSignInError(error: string): ClassifiedGoogleSignInError {
  const raw = error.trim();

  if (
    /user\s*cap|test(?:ing)?\s*(?:mode|user)|100[\s-]*user|verification\s*process|unverified\s*app|app\s*is\s*blocked|not\s*completed.*verification|quota|limit\s*reached/i.test(
      raw,
    )
  ) {
    return {
      kind: "user_cap",
      title: "Google sign-in is temporarily capped",
      message:
        "Google's sign-in limit or app verification gate blocked this sign-in. You can connect right away with an app password instead.",
      recommendAppPassword: true,
    };
  }

  if (
    /admin_policy_enforced|org_internal|disallowed_useragent|workspace.*admin|organization.*block|restricted\s*by\s*admin|policy/i.test(
      raw,
    )
  ) {
    return {
      kind: "org_restricted",
      title: "Blocked by your Google Workspace organization",
      message:
        "Your organization restricts third-party Google sign-in. You can ask your Workspace administrator to approve Hearth Mail, or try an app password instead.",
      recommendAppPassword: true,
    };
  }

  if (/access_denied|cancel(?:l?ed)?|denied|rejected/i.test(raw)) {
    return {
      kind: "cancelled",
      title: "Google sign-in wasn't completed",
      message:
        "Sign-in was cancelled or denied in your browser. If Google blocked access for this account, you can connect immediately with an app password instead.",
      recommendAppPassword: true,
    };
  }

  if (/timed?\s*out|timeout|expired/i.test(raw)) {
    return {
      kind: "timeout",
      title: "Google sign-in timed out",
      message:
        "Hearth Mail didn't receive Google's redirect in time. You can try again, or connect directly with an app password instead.",
      recommendAppPassword: true,
    };
  }

  if (/not\s*available|unavailable|not\s*configured|embedded/i.test(raw)) {
    return {
      kind: "unavailable",
      title: "Google sign-in isn't available",
      message:
        "This build does not include Hearth Mail's official Google sign-in. Download an official release or use an app password instead.",
      recommendAppPassword: true,
    };
  }

  return {
    kind: "other",
    title: "Google sign-in couldn't finish",
    message:
      "Something interrupted Google sign-in. You can try again, or connect directly with an app password instead.",
    recommendAppPassword: true,
  };
}

/**
 * Starts the Gmail loopback + PKCE sign-in: asks the backend for the authorize URL, opens it in
 * the browser, then waits for `hearth://oauth-complete`.
 */
export function useGmailConnect(api: GmailSetupApi = defaultGmailSetupApi()) {
  const [state, setState] = useState<GmailConnectState>({
    phase: "idle",
    error: null,
    account: null,
    reconnectingAccountId: null,
  });

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let active = true;
    let unlisten: (() => void) | null = null;
    void listenHearthEvent(HEARTH_EVENTS.OAUTH_COMPLETE, (payload) => {
      if (!active) return;
      setState((prev) =>
        prev.phase !== "waiting" && prev.phase !== "starting"
          ? prev
          : payload.status === "connected"
            ? {
                phase: "connected",
                error: null,
                account: payload.account ?? null,
                reconnectingAccountId: null,
              }
            : {
                phase: "failed",
                error: payload.error ?? "Sign-in did not finish",
                account: null,
                reconnectingAccountId: null,
              },
      );
    })
      .then((fn) => {
        if (active) unlisten = fn;
        else fn();
      })
      .catch(() => {});
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  const connect = useCallback(
    async (accountId?: string) => {
      setState({
        phase: "starting",
        error: null,
        account: null,
        reconnectingAccountId: accountId ?? null,
      });
      try {
        const start = accountId
          ? await api.startGmailLogin(accountId)
          : await api.startGmailLogin();
        await api.openUrl(start.authorize_url);
        setState((prev) =>
          prev.phase === "starting" ? { ...prev, phase: "waiting" } : prev,
        );
      } catch (err) {
        setState({
          phase: "failed",
          error: errorMessage(err),
          account: null,
          reconnectingAccountId: null,
        });
      }
    },
    [api],
  );

  const reset = useCallback(
    () =>
      setState({
        phase: "idle",
        error: null,
        account: null,
        reconnectingAccountId: null,
      }),
    [],
  );

  return { ...state, connect, reset };
}
