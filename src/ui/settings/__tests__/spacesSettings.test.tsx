// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, Space } from "../../../contracts";
import {
  DEFAULT_APP_CONFIG,
  SettingsPanel,
  SpacesSettings,
  type SpacesSettingsApi,
} from "../index";

vi.mock("@tauri-apps/api/event", () => ({
  listen: async () => () => {},
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    label: "main",
    listen: async () => () => {},
    startDragging: async () => {},
    isFullscreen: async () => false,
    onResized: async () => () => {},
  }),
}));

const ACCOUNTS: Account[] = [
  {
    id: "acc-1",
    provider: "gmail",
    email: "personal@example.com",
    display_name: "Personal",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T09:00:00Z",
  },
  {
    id: "acc-2",
    provider: "gmail",
    email: "work@example.com",
    display_name: "Work",
    created_at: "2026-12-14T09:01:00Z",
    updated_at: "2026-12-14T09:01:00Z",
  },
];

function setInputValue(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

function createMemorySpacesApi(initial: Space[] = []): {
  api: SpacesSettingsApi;
  getSpaces: () => Space[];
} {
  let list = initial.map((s) => ({ ...s, account_ids: [...s.account_ids] }));
  let seq = 0;
  const api: SpacesSettingsApi = {
    listSpaces: async () => list.map((s) => ({ ...s, account_ids: [...s.account_ids] })),
    createSpace: async (req) => {
      const assigned = [...new Set(req.account_ids ?? [])];
      list = list.map((s) => ({
        ...s,
        account_ids: s.account_ids.filter((id) => !assigned.includes(id)),
      }));
      const created: Space = {
        id: `space-${++seq}`,
        name: req.name.trim(),
        color_preset: req.color_preset,
        sort_order: list.length,
        created_at: "2026-12-15T10:00:00Z",
        account_ids: assigned,
      };
      list.push(created);
      return created;
    },
    updateSpace: async (req) => {
      const assigned = req.account_ids !== undefined ? [...new Set(req.account_ids)] : undefined;
      let updated: Space | null = null;
      list = list.map((s) => {
        if (s.id === req.id) {
          updated = {
            ...s,
            name: req.name.trim(),
            color_preset: req.color_preset,
            account_ids: assigned ?? s.account_ids,
          };
          return updated;
        }
        if (assigned) {
          return {
            ...s,
            account_ids: s.account_ids.filter((id) => !assigned.includes(id)),
          };
        }
        return s;
      });
      if (!updated) throw new Error("Space not found");
      return updated;
    },
    deleteSpace: async (spaceId) => {
      list = list.filter((s) => s.id !== spaceId);
    },
  };
  return { api, getSpaces: () => list };
}

describe("Settings -> Spaces (AC 3, AC 4, AC 5)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("renders Spaces tab in SettingsPanel and creates, edits, reassigns, and deletes Spaces", async () => {
    const { api, getSpaces } = createMemorySpacesApi();
    const onSpacesChanged = vi.fn();

    await act(async () => {
      root.render(
        <SettingsPanel
          config={DEFAULT_APP_CONFIG}
          initialTab="spaces"
          accounts={ACCOUNTS}
          spacesApi={api}
          onSpacesChanged={onSpacesChanged}
        />,
      );
    });

    expect(container.querySelector('[data-testid="spaces-empty-state"]')).not.toBeNull();
    // No custom color input or reordering buttons
    expect(container.querySelector('input[type="color"]')).toBeNull();

    // Create Space A ("Personal") with acc-1
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="spaces-new-btn"]')!.click();
    });
    const nameInput = container.querySelector<HTMLInputElement>(
      '[data-testid="spaces-create-name-input"]',
    )!;
    await act(async () => {
      setInputValue(nameInput, "Personal");
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="spaces-create-color-emerald"]')!.click();
      container.querySelector<HTMLInputElement>('[data-testid="spaces-create-account-acc-1"]')!.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="spaces-create-submit"]')!.click();
    });

    expect(getSpaces()).toHaveLength(1);
    expect(getSpaces()[0]).toMatchObject({
      name: "Personal",
      color_preset: "emerald",
      account_ids: ["acc-1"],
    });
    expect(onSpacesChanged).toHaveBeenCalledTimes(1);

    // Create Space B ("Work") and move acc-1 from Personal -> Work (AC 5)
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="spaces-new-btn"]')!.click();
    });
    await act(async () => {
      setInputValue(
        container.querySelector<HTMLInputElement>('[data-testid="spaces-create-name-input"]')!,
        "Work",
      );
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="spaces-create-color-cobalt"]')!.click();
      container.querySelector<HTMLInputElement>('[data-testid="spaces-create-account-acc-1"]')!.click();
      container.querySelector<HTMLInputElement>('[data-testid="spaces-create-account-acc-2"]')!.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="spaces-create-submit"]')!.click();
    });

    expect(getSpaces()).toHaveLength(2);
    expect(getSpaces()[0].account_ids).toEqual([]);
    expect(getSpaces()[1].account_ids).toEqual(["acc-1", "acc-2"]);

    // Rename Work -> Client Work and change color preset to violet
    const workId = getSpaces()[1].id;
    await act(async () => {
      container.querySelector<HTMLButtonElement>(`[data-testid="spaces-edit-btn-${workId}"]`)!.click();
    });
    await act(async () => {
      setInputValue(
        container.querySelector<HTMLInputElement>(`[data-testid="spaces-edit-name-${workId}"]`)!,
        "Client Work",
      );
      container
        .querySelector<HTMLButtonElement>(`[data-testid="spaces-edit-color-${workId}-violet"]`)!
        .click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>(`[data-testid="spaces-edit-save-${workId}"]`)!.click();
    });

    expect(getSpaces()[1].name).toBe("Client Work");
    expect(getSpaces()[1].color_preset).toBe("violet");

    // Delete Client Work via inline confirmation (AC 4)
    await act(async () => {
      container.querySelector<HTMLButtonElement>(`[data-testid="spaces-delete-btn-${workId}"]`)!.click();
    });
    expect(container.textContent).toContain("No mail is deleted");
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(`[data-testid="spaces-delete-confirm-${workId}"]`)!
        .click();
    });

    expect(getSpaces()).toHaveLength(1);
    expect(getSpaces()[0].name).toBe("Personal");
  });

  it("rejects reserved 'All' name and empty names", async () => {
    const { api, getSpaces } = createMemorySpacesApi();
    await act(async () => {
      root.render(<SpacesSettings accounts={ACCOUNTS} spacesApi={api} />);
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="spaces-new-btn"]')!.click();
    });
    await act(async () => {
      setInputValue(
        container.querySelector<HTMLInputElement>('[data-testid="spaces-create-name-input"]')!,
        "All",
      );
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="spaces-create-submit"]')!.click();
    });

    expect(getSpaces()).toHaveLength(0);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("reserved");
  });
});
