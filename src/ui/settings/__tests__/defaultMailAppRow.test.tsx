// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DefaultMailAppStatus } from "../../../contracts";
import { AccountsConnectionsSettings } from "../AccountsConnectionsSettings";
import {
  DefaultMailAppRow,
  formatDefaultMailAppStatus,
  type DefaultMailAppApi,
} from "../DefaultMailAppRow";
import { setPlatformOverrideForTest } from "../../shared/platform";

let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.innerHTML = '<div id="app"></div>';
  root = createRoot(document.getElementById("app")!);
});

afterEach(() => {
  act(() => root.unmount());
  setPlatformOverrideForTest(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("DefaultMailAppRow", () => {
  it("formats status copy cleanly for default, named other handler, and unknown handler", () => {
    expect(
      formatDefaultMailAppStatus({
        supported: true,
        is_default: true,
        current_handler_name: "Hearth Mail",
        current_handler_id: "com.hearthmail.app",
      }),
    ).toBe("Hearth is your default mail app.");

    expect(
      formatDefaultMailAppStatus({
        supported: true,
        is_default: false,
        current_handler_name: "Mail",
        current_handler_id: "com.apple.mail",
      }),
    ).toBe("Hearth is not your default mail app. Mail is.");

    expect(
      formatDefaultMailAppStatus({
        supported: true,
        is_default: false,
        current_handler_name: null,
        current_handler_id: null,
      }),
    ).toBe("Hearth is not your default mail app.");
  });

  it("shows non-default status, updates only after setDefault resolves, and hides button when default", async () => {
    let resolveSetDefault!: (value: DefaultMailAppStatus) => void;
    const api: DefaultMailAppApi = {
      getStatus: vi.fn().mockResolvedValue({
        supported: true,
        is_default: false,
        current_handler_name: "Mail",
        current_handler_id: "com.apple.mail",
      }),
      setDefault: vi.fn(
        () =>
          new Promise<DefaultMailAppStatus>((resolve) => {
            resolveSetDefault = resolve;
          }),
      ),
    };

    await act(async () => {
      root.render(<DefaultMailAppRow api={api} />);
    });

    expect(
      document.querySelector('[data-testid="default-mail-app-status"]')
        ?.textContent,
    ).toBe("Hearth is not your default mail app. Mail is.");

    const button = document.querySelector<HTMLButtonElement>(
      '[data-testid="make-default-mail-app-btn"]',
    );
    expect(button).not.toBeNull();
    expect(button?.textContent).toBe("Make Hearth my default mail app");
    expect(button?.classList.contains("hearth-default-mail-btn")).toBe(false);

    await act(async () => {
      button!.click();
    });

    // While waiting for the macOS consent prompt completion handler, status has not flipped yet.
    expect(api.setDefault).toHaveBeenCalledTimes(1);
    expect(button?.disabled).toBe(true);
    expect(
      document.querySelector('[data-testid="default-mail-app-status"]')
        ?.textContent,
    ).toBe("Hearth is not your default mail app. Mail is.");

    await act(async () => {
      resolveSetDefault({
        supported: true,
        is_default: true,
        current_handler_name: "Hearth Mail",
        current_handler_id: "com.hearthmail.app",
      });
    });

    expect(
      document.querySelector('[data-testid="default-mail-app-status"]')
        ?.textContent,
    ).toBe("Hearth is your default mail app.");
    expect(
      document.querySelector('[data-testid="make-default-mail-app-btn"]'),
    ).toBeNull();
  });

  it("re-checks the live OS handler whenever the window regains focus", async () => {
    const getStatus = vi
      .fn<() => Promise<DefaultMailAppStatus>>()
      .mockResolvedValueOnce({
        supported: true,
        is_default: true,
        current_handler_name: "Hearth Mail",
        current_handler_id: "com.hearthmail.app",
      })
      .mockResolvedValueOnce({
        supported: true,
        is_default: false,
        current_handler_name: "Mail",
        current_handler_id: "com.apple.mail",
      });

    const api: DefaultMailAppApi = {
      getStatus,
      setDefault: vi.fn(),
    };

    await act(async () => {
      root.render(<DefaultMailAppRow api={api} />);
    });

    expect(
      document.querySelector('[data-testid="default-mail-app-status"]')
        ?.textContent,
    ).toBe("Hearth is your default mail app.");

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });

    expect(getStatus).toHaveBeenCalledTimes(2);
    expect(
      document.querySelector('[data-testid="default-mail-app-status"]')
        ?.textContent,
    ).toBe("Hearth is not your default mail app. Mail is.");
  });

  it("hides itself on unsupported platforms", async () => {
    const api: DefaultMailAppApi = {
      getStatus: vi.fn().mockResolvedValue({
        supported: false,
        is_default: false,
        current_handler_name: null,
        current_handler_id: null,
      }),
      setDefault: vi.fn(),
    };

    await act(async () => {
      root.render(<DefaultMailAppRow api={api} />);
    });

    expect(
      document.querySelector('[data-testid="default-mail-app-row"]'),
    ).toBeNull();
  });

  it("renders at the top of Settings > Accounts & Connections", async () => {
    const api: DefaultMailAppApi = {
      getStatus: vi.fn().mockResolvedValue({
        supported: true,
        is_default: false,
        current_handler_name: "Mail",
        current_handler_id: "com.apple.mail",
      }),
      setDefault: vi.fn(),
    };

    await act(async () => {
      root.render(
        <AccountsConnectionsSettings
          accounts={[]}
          defaultMailApi={api}
          initialClientStatus={{
            configured: false,
            source: "none",
            client_id_hint: null,
            has_client_secret: false,
            hearth_oauth_available: true,
          }}
          initialHealth={{
            accounts: [],
            gmail_client: {
              configured: false,
              source: "none",
              client_id_hint: null,
              has_client_secret: false,
              hearth_oauth_available: true,
            },
            classifier: null,
            drafting: null,
            demo_mode: false,
            checked_at: "2026-12-15T00:00:00Z",
          }}
        />,
      );
    });

    const cards = Array.from(document.querySelectorAll(".hearth-section-card"));
    expect(cards.length).toBeGreaterThanOrEqual(2);
    expect(cards[0]?.getAttribute("data-testid")).toBe("default-mail-app-row");
  });

  it("formats Windows default mail app status with live handler and Windows Settings guidance", () => {
    setPlatformOverrideForTest("windows");

    expect(
      formatDefaultMailAppStatus({
        supported: true,
        is_default: true,
        current_handler_name: "Hearth Mail",
        current_handler_id: "HearthMail.mailto",
      }),
    ).toBe("Hearth is your default mail app.");

    expect(
      formatDefaultMailAppStatus({
        supported: true,
        is_default: false,
        current_handler_name: "Outlook",
        current_handler_id: "AppXmailto",
      }),
    ).toBe(
      "Outlook is your default mail app. Choose Hearth Mail for MAILTO in Default apps.",
    );

    expect(
      formatDefaultMailAppStatus({
        supported: true,
        is_default: false,
        current_handler_name: null,
        current_handler_id: null,
      }),
    ).toBe("Choose Hearth Mail for MAILTO in Default apps.");
  });

  it("opens Windows Default apps via setDefault with a single-line button on Windows and updates when focus returns", async () => {
    setPlatformOverrideForTest("windows");

    const getStatus = vi
      .fn<() => Promise<DefaultMailAppStatus>>()
      .mockResolvedValueOnce({
        supported: true,
        is_default: false,
        current_handler_name: null,
        current_handler_id: null,
      })
      .mockResolvedValueOnce({
        supported: true,
        is_default: true,
        current_handler_name: "Hearth Mail",
        current_handler_id: "HearthMail.mailto",
      });
    let resolveSetDefault!: (value: DefaultMailAppStatus) => void;
    const setDefault = vi.fn<() => Promise<DefaultMailAppStatus>>(
      () =>
        new Promise<DefaultMailAppStatus>((resolve) => {
          resolveSetDefault = resolve;
        }),
    );

    const api: DefaultMailAppApi = { getStatus, setDefault };

    await act(async () => {
      root.render(<DefaultMailAppRow api={api} />);
    });

    const row = document.querySelector('[data-testid="default-mail-app-row"]')!;
    expect(row.textContent).toContain("Edge, Chrome, and other apps");
    expect(row.textContent).not.toContain("Safari");
    expect(
      document.querySelector('[data-testid="default-mail-app-status"]')?.textContent,
    ).toBe("Choose Hearth Mail for MAILTO in Default apps.");

    const button = document.querySelector<HTMLButtonElement>(
      '[data-testid="make-default-mail-app-btn"]',
    );
    expect(button).not.toBeNull();
    expect(button?.textContent).toBe("Open Default apps");
    expect(button?.classList.contains("hearth-default-mail-btn")).toBe(true);

    // Ensure CSS enforces single-line non-shrinking layout so the button never wraps or clips at 960px.
    const fsMod = "node:fs";
    const pathMod = "node:path";
    const { readFileSync } = (await import(/* @vite-ignore */ fsMod)) as {
      readFileSync: (path: string, encoding: "utf8") => string;
    };
    const { resolve } = (await import(/* @vite-ignore */ pathMod)) as {
      resolve: (...parts: string[]) => string;
    };
    const settingsCss = readFileSync(resolve("src/ui/settings/settings.css"), "utf8");
    expect(settingsCss).toMatch(/\.hearth-default-mail-btn\s*\{[^}]*white-space:\s*nowrap;[^}]*flex-shrink:\s*0;/s);

    await act(async () => {
      button!.click();
    });
    expect(setDefault).toHaveBeenCalledTimes(1);
    expect(button?.textContent).toBe("Opening…");

    await act(async () => {
      resolveSetDefault({
        supported: true,
        is_default: false,
        current_handler_name: null,
        current_handler_id: null,
      });
    });

    // User switches MAILTO to Hearth Mail in Windows Settings and returns to Hearth
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(getStatus).toHaveBeenCalledTimes(2);
    expect(
      document.querySelector('[data-testid="default-mail-app-status"]')?.textContent,
    ).toBe("Hearth is your default mail app.");
    expect(
      document.querySelector('[data-testid="make-default-mail-app-btn"]'),
    ).toBeNull();
  });
});
