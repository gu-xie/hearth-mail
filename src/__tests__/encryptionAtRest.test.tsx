// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HEARTH_EVENTS,
  hearthApi,
  type ResetEncryptedMailCacheResult,
  type StorageStatus,
} from "../contracts";
import {
  BROWSER_DEMO_ACCOUNTS,
  BROWSER_DEMO_CATEGORIES,
  BROWSER_DEMO_CONFIG,
  BROWSER_DEMO_THREADS,
} from "../demoFallback";
import { App } from "../App";
import {
  StorageMigrationOverlay,
  StorageRecoveryScreen,
} from "../ui/privacy";
import { DEFAULT_APP_CONFIG, PrivacyControlsSettings } from "../ui/settings";
import { setPlatformOverrideForTest } from "../ui/shared/platform";

const handlers = vi.hoisted(
  () => new Map<string, (event: { payload: unknown }) => void>(),
);
const listenCalls = vi.hoisted(() => [] as string[]);

vi.mock("@tauri-apps/api/event", () => ({
  listen: async (
    name: string,
    handler: (event: { payload: unknown }) => void,
  ) => {
    listenCalls.push(name);
    handlers.set(name, handler);
    return () => handlers.delete(name);
  },
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    label: "main",
    listen: async () => () => {},
  }),
}));

describe("Encryption at rest UI (#186)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    handlers.clear();
    listenCalls.length = 0;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    setPlatformOverrideForTest(null);
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe("Settings > Privacy read-only encryption line", () => {
    for (const platform of ["macos", "windows"] as const) {
      it(`renders read-only encryption notice with no toggle or passphrase UI on ${platform}`, async () => {
        setPlatformOverrideForTest(platform);
        await act(async () => {
          root.render(
            <PrivacyControlsSettings
              config={DEFAULT_APP_CONFIG}
              onChange={() => {}}
            />,
          );
        });

        const notice = container.querySelector(
          '[data-testid="local-encryption-status"]',
        );
        expect(notice).toBeTruthy();
        expect(notice?.textContent).toBe(
          "Mail stored on this device is encrypted.",
        );
        expect(
          notice?.querySelector('button, input, select, [role="switch"]'),
        ).toBeNull();

        // Only the 3 pre-existing privacy toggles exist (no encryption toggle).
        const switches = [...container.querySelectorAll('[role="switch"]')];
        expect(switches).toHaveLength(3);
        for (const sw of switches) {
          expect(sw.getAttribute("aria-label")?.toLowerCase()).not.toContain(
            "encrypt",
          );
        }
        expect(container.textContent?.toLowerCase()).not.toContain("passphrase");
      });
    }
  });

  describe("Website privacy policy copy", () => {
    it("documents device encryption with key in system secure credential store", async () => {
      const fsMod = "node:fs";
      const pathMod = "node:path";
      const { readFileSync } = (await import(/* @vite-ignore */ fsMod)) as {
        readFileSync: (path: string, encoding: string) => string;
      };
      const { resolve } = (await import(/* @vite-ignore */ pathMod)) as {
        resolve: (...segments: string[]) => string;
      };
      const cwd =
        (globalThis as unknown as { process?: { cwd: () => string } }).process?.cwd() ??
        ".";
      const privacyHtml = readFileSync(resolve(cwd, "site/privacy.html"), "utf8");
      expect(privacyHtml).toContain(
        "Mail stored on your device is encrypted with a key kept in your system's secure credential store.",
      );
    });
  });

  describe("StorageMigrationOverlay (>1s threshold)", () => {
    for (const platform of ["macos", "windows"] as const) {
      it(`stays hidden under 1s and shows calm progress after 1s on ${platform}`, async () => {
        setPlatformOverrideForTest(platform);
        vi.useFakeTimers();

        await act(async () => {
          root.render(<StorageMigrationOverlay active={true} />);
        });
        expect(
          container.querySelector('[data-testid="storage-migration-overlay"]'),
        ).toBeNull();

        await act(async () => {
          vi.advanceTimersByTime(999);
        });
        expect(
          container.querySelector('[data-testid="storage-migration-overlay"]'),
        ).toBeNull();

        await act(async () => {
          vi.advanceTimersByTime(1);
        });
        const overlay = container.querySelector(
          '[data-testid="storage-migration-overlay"]',
        );
        expect(overlay).toBeTruthy();
        expect(overlay?.textContent).toContain(
          "Securing your mail on this device…",
        );
      });
    }

    it("never flashes when migration finishes within 1 second", async () => {
      vi.useFakeTimers();

      await act(async () => {
        root.render(<StorageMigrationOverlay active={true} />);
      });
      await act(async () => {
        vi.advanceTimersByTime(500);
      });
      await act(async () => {
        root.render(<StorageMigrationOverlay active={false} />);
      });
      await act(async () => {
        vi.advanceTimersByTime(2000);
      });
      expect(
        container.querySelector('[data-testid="storage-migration-overlay"]'),
      ).toBeNull();
    });
  });

  describe("StorageRecoveryScreen", () => {
    it("requires explicit confirmation, warns about unsent local-only drafts, and handles errors without looping", async () => {
      let resolveReset!: () => void;
      const onConfirmReset = vi
        .fn<() => Promise<void>>()
        .mockRejectedValueOnce(new Error("Credential store locked"))
        .mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              resolveReset = resolve;
            }),
        );

      await act(async () => {
        root.render(
          <StorageRecoveryScreen
            reason="key_missing"
            onConfirmReset={onConfirmReset}
          />,
        );
      });

      expect(container.textContent).toContain(
        "Hearth can't unlock this device's mail cache.",
      );
      expect(
        container.querySelector('[data-testid="storage-recovery-warning"]')
          ?.textContent,
      ).toContain("Unsent local-only drafts on this device will be lost");
      expect(onConfirmReset).not.toHaveBeenCalled();

      // Clicking "Re-download from your accounts" only opens the confirmation step.
      const startBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="storage-recovery-start"]',
      );
      expect(startBtn?.textContent).toContain("Re-download from your accounts");
      await act(async () => {
        startBtn!.click();
      });
      expect(onConfirmReset).not.toHaveBeenCalled();

      // Cancel returns to initial step without calling reset.
      const cancelBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="storage-recovery-cancel"]',
      );
      expect(cancelBtn).toBeTruthy();
      await act(async () => {
        cancelBtn!.click();
      });
      expect(onConfirmReset).not.toHaveBeenCalled();

      // Re-open confirmation and explicitly confirm -> first call fails cleanly.
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="storage-recovery-start"]',
          )!
          .click();
      });
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="storage-recovery-confirm"]',
          )!
          .click();
      });
      expect(onConfirmReset).toHaveBeenCalledTimes(1);
      const alert = container.querySelector(
        '[data-testid="storage-recovery-error"]',
      );
      expect(alert?.getAttribute("role")).toBe("alert");
      expect(alert?.textContent).toContain("Credential store locked");

      // Retry confirm: rapid double-click still only triggers once while in-flight.
      const confirmBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="storage-recovery-confirm"]',
      )!;
      await act(async () => {
        confirmBtn.click();
        confirmBtn.click();
      });
      expect(onConfirmReset).toHaveBeenCalledTimes(2);
      expect(confirmBtn.disabled).toBe(true);

      await act(async () => {
        resolveReset();
      });
      expect(confirmBtn.disabled).toBe(false);
    });
  });

  describe("App integration with Tauri storage status & recovery IPC", () => {
    function setupTauriAppMocks() {
      Object.defineProperty(window, "__TAURI_INTERNALS__", {
        configurable: true,
        value: {},
      });
      vi.spyOn(hearthApi, "listAccounts").mockResolvedValue(
        BROWSER_DEMO_ACCOUNTS,
      );
      vi.spyOn(hearthApi, "listCategories").mockResolvedValue(
        BROWSER_DEMO_CATEGORIES,
      );
      vi.spyOn(hearthApi, "listThreads").mockResolvedValue(BROWSER_DEMO_THREADS);
      vi.spyOn(hearthApi, "getConfig").mockResolvedValue(BROWSER_DEMO_CONFIG);
      vi.spyOn(hearthApi, "listNetworkLog").mockResolvedValue([]);
      vi.spyOn(hearthApi, "listSenderRules").mockResolvedValue([]);
      vi.spyOn(hearthApi, "listSenderBundlePrefs").mockResolvedValue([]);
      vi.spyOn(hearthApi, "listAccountTabSources").mockResolvedValue([]);
      vi.spyOn(hearthApi, "listOutbox").mockResolvedValue([]);
      vi.spyOn(hearthApi, "listUnresolvedOps").mockResolvedValue([]);
      vi.spyOn(hearthApi, "setZoom").mockResolvedValue(1);
      vi.spyOn(hearthApi, "setContactSelfAliases").mockResolvedValue([]);
    }

    it("renders recovery screen when locked, requires confirm, and transitions smoothly to inbox on reset", async () => {
      setupTauriAppMocks();
      const lockedStatus: StorageStatus = {
        status: "locked",
        encrypted: true,
        show_progress: false,
        unlock_error_reason: "key_missing",
        detail: "Encryption key missing from credential store",
      };
      const readyStatus: StorageStatus = {
        status: "ready",
        encrypted: true,
        show_progress: false,
      };
      vi.spyOn(hearthApi, "getStorageStatus").mockResolvedValue(lockedStatus);
      const resetSpy = vi
        .spyOn(hearthApi, "resetEncryptedMailCache")
        .mockResolvedValue({
          status: readyStatus,
          restored_accounts: 2,
        } satisfies ResetEncryptedMailCacheResult);

      await act(async () => {
        root.render(<App />);
      });

      expect(
        container.querySelector('[data-testid="storage-recovery-screen"]'),
      ).toBeTruthy();
      expect(container.textContent).toContain(
        "Hearth can't unlock this device's mail cache.",
      );
      expect(container.textContent).toContain(
        "Unsent local-only drafts on this device will be lost",
      );
      expect(resetSpy).not.toHaveBeenCalled();

      // Step 1: click Re-download -> still does not invoke reset.
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="storage-recovery-start"]',
          )!
          .click();
      });
      expect(resetSpy).not.toHaveBeenCalled();

      // Step 2: explicitly confirm -> invokes resetEncryptedMailCache(true) once and transitions to inbox.
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="storage-recovery-confirm"]',
          )!
          .click();
      });

      expect(resetSpy).toHaveBeenCalledTimes(1);
      expect(resetSpy).toHaveBeenCalledWith(true);
      expect(
        container.querySelector('[data-testid="storage-recovery-screen"]'),
      ).toBeNull();
      expect(container.textContent).toContain(
        "Q4 Architecture Review — Sync Latency Budget",
      );
    });

    it("shows migration progress on >1s hearth://storage-status event and transitions cleanly to ready", async () => {
      setupTauriAppMocks();
      vi.spyOn(hearthApi, "getStorageStatus").mockResolvedValue({
        status: "migrating",
        encrypted: false,
        show_progress: false,
      });

      await act(async () => {
        root.render(<App />);
      });

      // Before 1s event, migration overlay is not shown yet and DB queries have not fired.
      expect(
        container.querySelector('[data-testid="storage-migration-overlay"]'),
      ).toBeNull();
      expect(hearthApi.listAccounts).not.toHaveBeenCalled();

      const storageHandler = handlers.get(HEARTH_EVENTS.STORAGE_STATUS);
      expect(storageHandler).toBeDefined();

      // Backend emits >1s progress event.
      await act(async () => {
        storageHandler!({
          payload: {
            status: "migrating",
            encrypted: false,
            show_progress: true,
            message: "Securing your mail on this device…",
          } satisfies StorageStatus,
        });
      });

      const overlay = container.querySelector(
        '[data-testid="storage-migration-overlay"]',
      );
      expect(overlay).toBeTruthy();
      expect(overlay?.textContent).toContain(
        "Securing your mail on this device…",
      );
      expect(hearthApi.listAccounts).not.toHaveBeenCalled();

      // Backend emits ready -> overlay clears and inbox loads cleanly.
      await act(async () => {
        storageHandler!({
          payload: {
            status: "ready",
            encrypted: true,
            show_progress: false,
          } satisfies StorageStatus,
        });
      });

      expect(
        container.querySelector('[data-testid="storage-migration-overlay"]'),
      ).toBeNull();
      expect(hearthApi.listAccounts).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain(
        "Q4 Architecture Review — Sync Latency Budget",
      );
    });

    it("supports retrying unlock when key_store_unavailable and handles wrong_key without crashing or looping", async () => {
      setupTauriAppMocks();
      vi.spyOn(hearthApi, "getStorageStatus").mockResolvedValue({
        status: "locked",
        encrypted: true,
        show_progress: false,
        unlock_error_reason: "key_store_unavailable",
        detail: "Keychain is locked",
      });
      const retrySpy = vi
        .spyOn(hearthApi, "retryUnlockStorage")
        .mockResolvedValueOnce({
          status: "locked",
          encrypted: true,
          show_progress: false,
          unlock_error_reason: "key_store_unavailable",
          detail: "Keychain is still locked",
        })
        .mockResolvedValueOnce({
          status: "ready",
          encrypted: true,
          show_progress: false,
        });
      const resetSpy = vi.spyOn(hearthApi, "resetEncryptedMailCache");

      await act(async () => {
        root.render(<App />);
      });

      expect(
        container.querySelector('[data-testid="storage-recovery-screen"]'),
      ).toBeTruthy();
      const retryBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="storage-recovery-retry"]',
      );
      expect(retryBtn).toBeTruthy();

      // First retry still locked -> shows alert, does not loop or call reset.
      await act(async () => {
        retryBtn!.click();
      });
      expect(retrySpy).toHaveBeenCalledTimes(1);
      expect(resetSpy).not.toHaveBeenCalled();
      expect(
        container.querySelector('[data-testid="storage-recovery-error"]')
          ?.textContent,
      ).toContain("Keychain is still locked");

      // Second retry succeeds -> transitions smoothly to inbox.
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="storage-recovery-retry"]',
          )!
          .click();
      });
      expect(retrySpy).toHaveBeenCalledTimes(2);
      expect(
        container.querySelector('[data-testid="storage-recovery-screen"]'),
      ).toBeNull();
      expect(container.textContent).toContain(
        "Q4 Architecture Review — Sync Latency Budget",
      );
    });

    it("attaches STORAGE_STATUS listener before querying getStorageStatus, defers DB queries while migrating, and does not stall on fast migrating->ready race", async () => {
      setupTauriAppMocks();
      const eventsOrder: string[] = [];
      let resolveStatusQuery!: (status: StorageStatus) => void;
      const listAccountsSpy = vi.mocked(hearthApi.listAccounts);
      const listThreadsSpy = vi.mocked(hearthApi.listThreads);

      vi.spyOn(hearthApi, "getStorageStatus").mockImplementation(() => {
        expect(handlers.has(HEARTH_EVENTS.STORAGE_STATUS)).toBe(true);
        eventsOrder.push("getStorageStatus");
        return new Promise<StorageStatus>((resolve) => {
          resolveStatusQuery = resolve;
        });
      });

      await act(async () => {
        root.render(<App />);
      });

      // Listener was attached before getStorageStatus() was called, and no DB queries fired yet.
      expect(listenCalls).toContain(HEARTH_EVENTS.STORAGE_STATUS);
      expect(eventsOrder).toEqual(["getStorageStatus"]);
      expect(listAccountsSpy).not.toHaveBeenCalled();
      expect(listThreadsSpy).not.toHaveBeenCalled();

      // Simulate fast migration finishing and emitting "ready" BEFORE the initial
      // getStorageStatus() call returns a stale "migrating" snapshot.
      const storageHandler = handlers.get(HEARTH_EVENTS.STORAGE_STATUS)!;
      await act(async () => {
        storageHandler({
          payload: {
            status: "ready",
            encrypted: true,
            show_progress: false,
          } satisfies StorageStatus,
        });
      });

      // Stale migrating response resolves afterwards — must NOT overwrite ready or show overlay.
      await act(async () => {
        resolveStatusQuery({
          status: "migrating",
          encrypted: false,
          show_progress: true,
          message: "Securing your mail on this device…",
        });
      });

      expect(
        container.querySelector('[data-testid="storage-migration-overlay"]'),
      ).toBeNull();
      expect(listAccountsSpy).toHaveBeenCalledTimes(1);
      expect(listThreadsSpy).toHaveBeenCalled();
      expect(container.textContent).toContain(
        "Q4 Architecture Review — Sync Latency Budget",
      );
    });
  });
});
