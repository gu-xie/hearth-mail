// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HEARTH_EVENTS,
  type Account,
  type MailtoPayload,
} from "../../../contracts";
import { BROWSER_DEMO_CONFIG } from "../../../demoFallback";
import { FirstRunWizard } from "../../onboarding/FirstRunWizard";
import { ComposeModal } from "../ComposeModal";
import type { ComposeLocalDraft } from "../localDraftStore";
import {
  MAILTO_ONBOARDING_NOTICE,
  MAILTO_TRUNCATED_NOTICE,
  buildMailtoPopoutDraft,
  mailtoPayloadToComposePrefill,
  resolveMailtoSenderAccountId,
  useMailtoHandler,
  type MailtoComposePrefill,
} from "../useMailtoHandler";

const handlers = vi.hoisted(
  () => new Map<string, (event: { payload: unknown }) => void>(),
);
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (
    name: string,
    handler: (event: { payload: unknown }) => void,
  ) => {
    handlers.set(name, handler);
    return () => handlers.delete(name);
  },
}));

const ACCOUNT_A: Account = {
  id: "acc-a",
  provider: "gmail",
  email: "alice@example.com",
  display_name: "Alice",
  last_sync_at: null,
  created_at: "2026-12-15T00:00:00Z",
  updated_at: "2026-12-15T00:00:00Z",
};

const ACCOUNT_B: Account = {
  id: "acc-b",
  provider: "imap",
  email: "work@example.com",
  display_name: "Work",
  last_sync_at: null,
  created_at: "2026-12-15T00:00:00Z",
  updated_at: "2026-12-15T00:00:00Z",
};

let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  handlers.clear();
  document.body.innerHTML = '<div id="app"></div>';
  root = createRoot(document.getElementById("app")!);
});

afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("mailto handler & compose prefill", () => {
  it("resolves From account from selected sidebar account or falls back to first account", () => {
    expect(
      resolveMailtoSenderAccountId([ACCOUNT_A, ACCOUNT_B], "acc-b", "all"),
    ).toBe("acc-b");
    expect(
      resolveMailtoSenderAccountId([ACCOUNT_A, ACCOUNT_B], "all", "all"),
    ).toBe("acc-a");
    expect(
      resolveMailtoSenderAccountId([ACCOUNT_A, ACCOUNT_B], "missing", "all"),
    ).toBe("acc-a");
    expect(resolveMailtoSenderAccountId([], "all", "all")).toBeNull();
  });

  it("converts a MailtoPayload into plain-text Compose prefill and popout draft with truncation notice", () => {
    const payload: MailtoPayload = {
      to: ["alice@example.com", "bob@example.com"],
      cc: ["c@example.com"],
      bcc: ["b@example.com"],
      subject: "Hello there",
      body: "Line 1\n<b>Not HTML</b>",
      truncated: true,
    };

    expect(mailtoPayloadToComposePrefill(payload)).toEqual({
      to: "alice@example.com, bob@example.com",
      cc: "c@example.com",
      bcc: "b@example.com",
      subject: "Hello there",
      body: "Line 1\n<b>Not HTML</b>",
      notice: MAILTO_TRUNCATED_NOTICE,
    });

    const popoutDraft = buildMailtoPopoutDraft(payload, "acc-a");
    expect(popoutDraft.accountId).toBe("acc-a");
    expect(popoutDraft.toRaw).toBe("alice@example.com, bob@example.com");
    expect(popoutDraft.bodyText).toBe("Line 1\n<b>Not HTML</b>");
    expect(popoutDraft.bodyHtml).toBeUndefined();
    expect(popoutDraft.mailtoNotice).toBe(MAILTO_TRUNCATED_NOTICE);
  });

  it("delivers cold-start pending links once ready, and opens a pop-out if Compose is already open", async () => {
    const coldPayload: MailtoPayload = {
      to: ["cold@example.com"],
      cc: ["cc@example.com"],
      bcc: [],
      subject: "Cold start",
      body: "Line 1\nLine 2",
      truncated: false,
    };
    const warmPayload: MailtoPayload = {
      to: ["warm@example.com"],
      cc: [],
      bcc: [],
      subject: "Second link",
      body: "Popout body",
      truncated: true,
    };

    const openedMain: Array<{
      accountId: string;
      draftId: string;
      prefill: MailtoComposePrefill;
    }> = [];
    const openedPopouts: Array<{
      accountId: string;
      draftId: string;
      draft: ComposeLocalDraft;
    }> = [];
    let composeOpen = false;
    const ensureInboxVisible = vi.fn();
    const takePending = vi.fn().mockResolvedValue([coldPayload]);

    function Harness({
      ready,
      view,
      realAccounts,
    }: {
      ready: boolean;
      view: "onboarding" | "inbox" | "settings";
      realAccounts: Account[];
    }) {
      const { pendingMailtoCount } = useMailtoHandler({
        enabled: true,
        ready,
        view,
        demoMode: false,
        realAccounts,
        shownAccounts: realAccounts,
        getSelectedSidebarAccountId: () => "acc-b",
        allAccountId: "all",
        isComposeOpen: () => composeOpen,
        onEnsureInboxVisible: ensureInboxVisible,
        onOpenMainCompose: (opts) => {
          composeOpen = true;
          openedMain.push(opts);
        },
        onOpenPopoutCompose: async (opts) => {
          openedPopouts.push(opts);
        },
        takePending,
      });
      return <div data-testid="pending-count">{pendingMailtoCount}</div>;
    }

    // Before startup finishes (ready=false), cold link is buffered and not opened yet.
    await act(async () => {
      root.render(
        <Harness ready={false} view="inbox" realAccounts={[]} />,
      );
    });
    expect(takePending).toHaveBeenCalledTimes(1);
    expect(openedMain).toHaveLength(0);
    expect(
      document.querySelector('[data-testid="pending-count"]')?.textContent,
    ).toBe("1");

    // Once startup finishes (ready=true, accounts loaded), cold link opens in main Compose.
    await act(async () => {
      root.render(
        <Harness
          ready={true}
          view="settings"
          realAccounts={[ACCOUNT_A, ACCOUNT_B]}
        />,
      );
    });
    expect(ensureInboxVisible).toHaveBeenCalledTimes(1);
    expect(openedMain).toHaveLength(1);
    expect(openedMain[0]?.accountId).toBe("acc-b");
    expect(openedMain[0]?.prefill).toEqual({
      to: "cold@example.com",
      cc: "cc@example.com",
      bcc: "",
      subject: "Cold start",
      body: "Line 1\nLine 2",
    });

    // While Compose is already open, a warm mailto opens a new pop-out with a distinct draft ID.
    const mailtoListener = handlers.get(HEARTH_EVENTS.MAILTO_OPEN);
    expect(mailtoListener).toBeDefined();

    await act(async () => {
      mailtoListener!({ payload: warmPayload });
    });

    expect(openedMain).toHaveLength(1);
    expect(openedPopouts).toHaveLength(1);
    expect(openedPopouts[0]?.draftId).not.toBe(openedMain[0]?.draftId);
    expect(openedPopouts[0]?.draft.toRaw).toBe("warm@example.com");
    expect(openedPopouts[0]?.draft.mailtoNotice).toBe(MAILTO_TRUNCATED_NOTICE);
  });

  it("queues up to 5 mailto links during onboarding and opens them after an account is added", async () => {
    const openedMain: Array<{
      accountId: string;
      draftId: string;
      prefill: MailtoComposePrefill;
    }> = [];
    const openedPopouts: Array<{
      accountId: string;
      draftId: string;
      draft: ComposeLocalDraft;
    }> = [];
    let composeOpen = false;

    function OnboardingHarness({
      view,
      realAccounts,
    }: {
      view: "onboarding" | "inbox" | "settings";
      realAccounts: Account[];
    }) {
      const { pendingMailtoCount } = useMailtoHandler({
        enabled: true,
        ready: true,
        view,
        demoMode: false,
        realAccounts,
        shownAccounts: realAccounts,
        getSelectedSidebarAccountId: () => "all",
        allAccountId: "all",
        isComposeOpen: () => composeOpen,
        onEnsureInboxVisible: () => {},
        onOpenMainCompose: (opts) => {
          composeOpen = true;
          openedMain.push(opts);
        },
        onOpenPopoutCompose: async (opts) => {
          openedPopouts.push(opts);
        },
        takePending: async () => [],
      });
      return (
        <div>
          <span data-testid="queued-count">{pendingMailtoCount}</span>
          {view === "onboarding" && (
            <FirstRunWizard
              config={BROWSER_DEMO_CONFIG}
              accounts={realAccounts}
              pendingMailtoCount={pendingMailtoCount}
              onSaveConfig={async (c) => c}
              onFinish={() => {}}
              onExploreDemo={() => {}}
              initialClientStatus={{
                configured: false,
                source: "none",
                client_id_hint: null,
                has_client_secret: false,
                hearth_oauth_available: true,
              }}
            />
          )}
        </div>
      );
    }

    await act(async () => {
      root.render(<OnboardingHarness view="onboarding" realAccounts={[]} />);
    });

    const listener = handlers.get(HEARTH_EVENTS.MAILTO_OPEN);
    expect(listener).toBeDefined();

    // Send 6 links while on onboarding; cap is 5 in memory.
    await act(async () => {
      for (let i = 1; i <= 6; i++) {
        listener!({
          payload: {
            to: [`user${i}@example.com`],
            cc: [],
            bcc: [],
            subject: `Link ${i}`,
            body: "",
            truncated: false,
          },
        });
      }
    });

    expect(
      document.querySelector('[data-testid="queued-count"]')?.textContent,
    ).toBe("5");
    expect(
      document.querySelector('[data-testid="onboarding-mailto-queued-notice"]')
        ?.textContent,
    ).toBe(MAILTO_ONBOARDING_NOTICE);
    expect(openedMain).toHaveLength(0);
    expect(openedPopouts).toHaveLength(0);

    // After adding an account and finishing onboarding, all 5 open (1 main + 4 pop-outs).
    await act(async () => {
      root.render(<OnboardingHarness view="inbox" realAccounts={[ACCOUNT_A]} />);
    });

    expect(openedMain).toHaveLength(1);
    expect(openedPopouts).toHaveLength(4);
    expect(openedMain[0]?.prefill.to).toBe("user2@example.com");
    expect(openedPopouts[3]?.draft.toRaw).toBe("user6@example.com");
  });

  it("renders the truncation notice inside ComposeModal without auto-sending", async () => {
    const onSend = vi.fn();
    const onQueueSend = vi.fn();

    await act(async () => {
      root.render(
        <ComposeModal
          isOpen={true}
          accounts={[ACCOUNT_A]}
          initialAccountId={ACCOUNT_A.id}
          initialTo="test@example.com"
          initialSubject="Truncated link"
          initialBody="Body preview"
          initialNotice={MAILTO_TRUNCATED_NOTICE}
          onSend={onSend}
          onQueueSend={onQueueSend}
        />,
      );
    });

    expect(
      document.querySelector('[data-testid="compose-prefill-notice"]')
        ?.textContent,
    ).toContain(MAILTO_TRUNCATED_NOTICE);
    expect(onSend).not.toHaveBeenCalled();
    expect(onQueueSend).not.toHaveBeenCalled();
  });
});
