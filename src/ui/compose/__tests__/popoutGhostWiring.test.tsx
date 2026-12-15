// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PopoutHost } from "../../popout/PopoutHost";
import { hearthApi, type AppConfig } from "../../../contracts";
import {
  BROWSER_DEMO_ACCOUNTS,
  BROWSER_DEMO_THREADS,
  browserFallbackCancelDraftRequest,
  browserFallbackGenerateDraft,
} from "../../../demoFallback";
import { DEFAULT_APP_CONFIG } from "../../settings/configUtils";

const composeModalSpy = vi.hoisted(() =>
  vi.fn((_props: Record<string, unknown>) => null),
);
const replyDraftCardSpy = vi.hoisted(() =>
  vi.fn((_props: Record<string, unknown>) => null),
);
const nativeWindow = vi.hoisted(() => ({
  listen: vi.fn().mockResolvedValue(() => {}),
  setTitle: vi.fn().mockResolvedValue(undefined),
  onCloseRequested: vi.fn().mockResolvedValue(() => {}),
  close: vi.fn().mockResolvedValue(undefined),
  startDragging: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => nativeWindow,
}));
vi.mock("../../../windowMetrics", () => ({ useWindowMetrics: vi.fn() }));
vi.mock("../../../contracts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../contracts")>();
  return {
    ...actual,
    hearthApi: {
      getThread: vi.fn(),
      listAccounts: vi.fn().mockResolvedValue([]),
      listCategories: vi.fn().mockResolvedValue([]),
      getConfig: vi.fn().mockRejectedValue(null),
      setZoom: vi.fn().mockResolvedValue(undefined),
      cancelDraftRequest: vi.fn().mockResolvedValue(undefined),
    },
    listenHearthEvent: vi.fn().mockResolvedValue(() => {}),
  };
});
vi.mock("../../thread", () => ({
  ThreadView: () => null,
}));
vi.mock("../../compose", () => ({
  ComposeModal: (props: Record<string, unknown>) => composeModalSpy(props),
  ReplyDraftCard: (props: Record<string, unknown>) => replyDraftCardSpy(props),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  document.body.replaceChildren();
});

describe("PopoutHost ghost autocomplete wiring (HEA-65)", () => {
  it("wires effectivePrivacyBadge, autoDraft flags, draftingEnabled, and HTML-sanitized threadContext to ReplyDraftCard", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const cloudConfig: AppConfig = {
      ...DEFAULT_APP_CONFIG,
      drafting: {
        ...DEFAULT_APP_CONFIG.drafting,
        active: "cloud",
        auto_draft_on_reply: true,
        profiles: {
          ...DEFAULT_APP_CONFIG.drafting.profiles,
          cloud: {
            kind: "openai_compatible",
            base_url: "https://api.openai.com/v1",
            model: "gpt-4o-mini",
          },
        },
      },
    };
    const demoThread = BROWSER_DEMO_THREADS[0];
    vi.mocked(hearthApi.listAccounts).mockResolvedValueOnce(BROWSER_DEMO_ACCOUNTS);
    vi.mocked(hearthApi.getConfig).mockResolvedValueOnce(cloudConfig);
    vi.mocked(hearthApi.getThread).mockResolvedValueOnce({
      thread: demoThread,
      labels: [],
      messages: [
        {
          id: "msg-html-only",
          thread_id: demoThread.id,
          account_id: demoThread.account_id,
          provider_message_id: "pm-html",
          from_addr: { name: "Maya Lin", email: "maya.lin@northstar-demo.example" },
          to_addrs: [{ email: "alex@northstar-demo.example" }],
          cc_addrs: [],
          bcc_addrs: [],
          subject: demoThread.subject,
          snippet: "short snippet",
          body_text: null,
          body_html:
            "<p>Hello Alex,</p><p>Can we lock the <strong>150ms SQLite target</strong> for Thursday?</p>",
          sent_at: demoThread.last_message_at,
          is_unread: true,
          is_draft: false,
          has_attachments: false,
          headers_json: null,
          label_ids: [],
          created_at: demoThread.created_at,
        },
      ],
    });

    const el = document.body.appendChild(document.createElement("div"));
    const root = createRoot(el);
    try {
      await act(async () => {
        root.render(
          <PopoutHost
            route={{
              kind: "reply",
              id: demoThread.id,
              accountId: demoThread.account_id,
            }}
          />,
        );
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(replyDraftCardSpy).toHaveBeenCalled();
      const props =
        replyDraftCardSpy.mock.calls[replyDraftCardSpy.mock.calls.length - 1][0];
      expect(props).toMatchObject({
        autoDraftOnOpen: true,
        autoDraftOnReply: true,
        draftingEnabled: true,
        privacyBadge: expect.objectContaining({
          scope: "external_host",
          host: "api.openai.com",
          is_cloud: true,
        }),
      });
      expect(String(props.threadContext)).toContain("150ms SQLite target");
      expect(String(props.threadContext)).not.toContain("<strong>");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("wires effectivePrivacyBadge, autoDraft flags, draftingEnabled, and demo cancel handler to ComposeModal", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const offConfig: AppConfig = {
      ...DEFAULT_APP_CONFIG,
      drafting: {
        ...DEFAULT_APP_CONFIG.drafting,
        active: "off",
        auto_draft_on_reply: false,
      },
    };
    vi.mocked(hearthApi.listAccounts).mockResolvedValueOnce(BROWSER_DEMO_ACCOUNTS);
    vi.mocked(hearthApi.getConfig).mockResolvedValueOnce(offConfig);

    const el = document.body.appendChild(document.createElement("div"));
    const root = createRoot(el);
    try {
      await act(async () => {
        root.render(
          <PopoutHost
            route={{
              kind: "compose",
              id: "compose-live-1",
              accountId: BROWSER_DEMO_ACCOUNTS[0].id,
            }}
          />,
        );
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const liveProps =
        composeModalSpy.mock.calls[composeModalSpy.mock.calls.length - 1][0];
      expect(liveProps).toMatchObject({
        autoDraftOnOpen: true,
        autoDraftOnReply: false,
        draftingEnabled: false,
        privacyBadge: expect.objectContaining({
          scope: "on_this_mac",
        }),
      });

      // Demo compose popout mounts fresh with demo fallback handlers + draftingEnabled=true
      composeModalSpy.mockClear();
      await act(async () => {
        root.unmount();
      });
      const demoEl = document.body.appendChild(document.createElement("div"));
      const demoRoot = createRoot(demoEl);
      try {
        await act(async () => {
          demoRoot.render(
            <PopoutHost
              browserDemo
              route={{
                kind: "compose",
                id: "compose-demo-1",
                accountId: BROWSER_DEMO_ACCOUNTS[0].id,
              }}
            />,
          );
        });
        const demoProps =
          composeModalSpy.mock.calls[composeModalSpy.mock.calls.length - 1][0];
        expect(demoProps).toMatchObject({
          autoDraftOnOpen: true,
          autoDraftOnReply: true,
          draftingEnabled: true,
          onGenerateDraft: browserFallbackGenerateDraft,
          onCancelDraftRequest: browserFallbackCancelDraftRequest,
          privacyBadge: expect.objectContaining({
            scope: "on_this_mac",
          }),
        });
      } finally {
        await act(async () => demoRoot.unmount());
      }
    } finally {
      el.remove();
    }
  });
});
