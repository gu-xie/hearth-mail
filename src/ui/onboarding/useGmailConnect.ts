import { useCallback, useEffect, useState } from "react";
import { HEARTH_EVENTS, listenHearthEvent, type Account } from "../../contracts";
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
            ? { phase: "connected", error: null, account: payload.account ?? null }
            : {
                phase: "failed",
                error: payload.error ?? "Sign-in did not finish",
                account: null,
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

  const connect = useCallback(async () => {
    setState({ phase: "starting", error: null, account: null });
    try {
      const start = await api.startGmailLogin();
      await api.openUrl(start.authorize_url);
      setState((prev) =>
        prev.phase === "starting" ? { ...prev, phase: "waiting" } : prev,
      );
    } catch (err) {
      setState({ phase: "failed", error: errorMessage(err), account: null });
    }
  }, [api]);

  const reset = useCallback(
    () => setState({ phase: "idle", error: null, account: null }),
    [],
  );

  return { ...state, connect, reset };
}
