import { useEffect, useRef, useState } from "react";
import {
  HEARTH_EVENTS,
  hearthApi,
  listenHearthEvent,
  type Account,
  type MailtoPayload,
} from "../../contracts";
import { openPopout } from "../popout/popout";
import { DEFAULT_DRAFT_TONE } from "./helpers";
import {
  newComposeId,
  writeLocalDraft,
  type ComposeLocalDraft,
} from "./localDraftStore";

export const MAILTO_TRUNCATED_NOTICE =
  "Part of this link was too long and was cut.";
export const MAILTO_ONBOARDING_NOTICE =
  "Your email link will open after you add an account.";
export const MAX_QUEUED_ONBOARDING_MAILTOS = 5;

export interface MailtoComposePrefill {
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  body: string;
  notice?: string;
}

export function mailtoPayloadToComposePrefill(
  payload: MailtoPayload,
): MailtoComposePrefill {
  return {
    to: payload.to.join(", "),
    cc: payload.cc.join(", "),
    bcc: payload.bcc.join(", "),
    subject: payload.subject,
    body: payload.body,
    ...(payload.truncated ? { notice: MAILTO_TRUNCATED_NOTICE } : {}),
  };
}

export function buildMailtoPopoutDraft(
  payload: MailtoPayload,
  accountId: string,
): ComposeLocalDraft {
  return {
    accountId,
    toRaw: payload.to.join(", "),
    ccRaw: payload.cc.join(", "),
    bccRaw: payload.bcc.join(", "),
    subject: payload.subject,
    bodyText: payload.body,
    tone: DEFAULT_DRAFT_TONE,
    instruction: "",
    ...(payload.truncated ? { mailtoNotice: MAILTO_TRUNCATED_NOTICE } : {}),
  };
}

export function newMailtoComposeId(demo: boolean, accountId: string): string {
  if (!demo) {
    return newComposeId(accountId);
  }
  return JSON.stringify(["demo", accountId, "compose", crypto.randomUUID()]);
}

export function resolveMailtoSenderAccountId(
  accounts: readonly Account[],
  selectedSidebarAccountId: string,
  allAccountId: string,
): string | null {
  if (
    selectedSidebarAccountId &&
    selectedSidebarAccountId !== allAccountId &&
    accounts.some((account) => account.id === selectedSidebarAccountId)
  ) {
    return selectedSidebarAccountId;
  }
  return accounts[0]?.id ?? null;
}

export interface UseMailtoHandlerOptions {
  enabled: boolean;
  ready: boolean;
  view: "onboarding" | "inbox" | "calendar" | "settings";
  demoMode: boolean;
  realAccounts: readonly Account[];
  shownAccounts: readonly Account[];
  getSelectedSidebarAccountId: () => string;
  allAccountId: string;
  isComposeOpen: () => boolean;
  onEnsureInboxVisible: () => void;
  onOpenMainCompose: (opts: {
    accountId: string;
    draftId: string;
    prefill: MailtoComposePrefill;
  }) => void;
  onOpenPopoutCompose?: (opts: {
    accountId: string;
    draftId: string;
    draft: ComposeLocalDraft;
  }) => Promise<void>;
  takePending?: () => Promise<MailtoPayload[]>;
}

async function defaultOpenPopoutCompose(opts: {
  accountId: string;
  draftId: string;
  draft: ComposeLocalDraft;
}): Promise<void> {
  await writeLocalDraft<ComposeLocalDraft>(opts.draftId, opts.draft);
  await openPopout({
    kind: "compose",
    id: opts.draftId,
    accountId: opts.accountId,
  });
}

function defaultTakePending(): Promise<MailtoPayload[]> {
  return Promise.resolve().then(() => hearthApi.takePendingMailtoLinks?.() ?? []);
}

export function useMailtoHandler({
  enabled,
  ready,
  view,
  demoMode,
  realAccounts,
  shownAccounts,
  getSelectedSidebarAccountId,
  allAccountId,
  isComposeOpen,
  onEnsureInboxVisible,
  onOpenMainCompose,
  onOpenPopoutCompose = defaultOpenPopoutCompose,
  takePending = defaultTakePending,
}: UseMailtoHandlerOptions): { pendingMailtoCount: number } {
  const [pendingQueue, setPendingQueue] = useState<MailtoPayload[]>([]);

  const callbacksRef = useRef({
    getSelectedSidebarAccountId,
    isComposeOpen,
    onEnsureInboxVisible,
    onOpenMainCompose,
    onOpenPopoutCompose,
    takePending,
  });
  callbacksRef.current = {
    getSelectedSidebarAccountId,
    isComposeOpen,
    onEnsureInboxVisible,
    onOpenMainCompose,
    onOpenPopoutCompose,
    takePending,
  };

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let unlisten: (() => void) | null = null;

    const enqueue = (incoming: MailtoPayload[]) => {
      if (!active || incoming.length === 0) return;
      setPendingQueue((prev) => {
        const combined = [...prev, ...incoming];
        return combined.length > MAX_QUEUED_ONBOARDING_MAILTOS
          ? combined.slice(-MAX_QUEUED_ONBOARDING_MAILTOS)
          : combined;
      });
    };

    void listenHearthEvent(HEARTH_EVENTS.MAILTO_OPEN, (payload) => {
      enqueue([payload]);
    })
      .then((fn) => {
        if (!active) {
          fn();
          return;
        }
        unlisten = fn;
        return Promise.resolve(callbacksRef.current.takePending?.())
          .then((pending) => {
            if (Array.isArray(pending) && pending.length > 0) {
              enqueue(pending);
            }
          })
          .catch(() => {});
      })
      .catch(() => {});

    return () => {
      active = false;
      unlisten?.();
    };
  }, [enabled]);

  useEffect(() => {
    if (!ready || pendingQueue.length === 0) return;
    const canOpenNow =
      view !== "onboarding" && (realAccounts.length > 0 || demoMode);
    if (!canOpenNow) return;

    const effectiveAccounts =
      realAccounts.length > 0 ? realAccounts : shownAccounts;
    const senderAccountId = resolveMailtoSenderAccountId(
      effectiveAccounts,
      callbacksRef.current.getSelectedSidebarAccountId(),
      allAccountId,
    );
    if (!senderAccountId) return;

    const batch = pendingQueue;
    setPendingQueue([]);

    let mainComposeAlreadyOpen = callbacksRef.current.isComposeOpen();
    for (const payload of batch) {
      const draftId = newMailtoComposeId(demoMode, senderAccountId);
      if (!mainComposeAlreadyOpen) {
        mainComposeAlreadyOpen = true;
        callbacksRef.current.onEnsureInboxVisible();
        callbacksRef.current.onOpenMainCompose({
          accountId: senderAccountId,
          draftId,
          prefill: mailtoPayloadToComposePrefill(payload),
        });
      } else {
        const draft = buildMailtoPopoutDraft(payload, senderAccountId);
        void callbacksRef.current
          .onOpenPopoutCompose({
            accountId: senderAccountId,
            draftId,
            draft,
          })
          .catch(() => {});
      }
    }
  }, [
    pendingQueue,
    ready,
    view,
    demoMode,
    realAccounts,
    shownAccounts,
    allAccountId,
  ]);

  return { pendingMailtoCount: pendingQueue.length };
}
