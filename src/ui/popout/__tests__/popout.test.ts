import { describe, expect, it, vi } from "vitest";
import { openPopout, parsePopoutRoute } from "../popout";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue(undefined) }));
import { invoke } from "@tauri-apps/api/core";

describe("pop-out routes", () => {
  it("accepts only known local window types and nonempty IDs", () => {
    expect(parsePopoutRoute("?popout=thread&id=thread%2F123")).toEqual({ kind: "thread", id: "thread/123", accountId: undefined });
    expect(parsePopoutRoute("?popout=https%3A%2F%2Fevil.example&id=x")).toBeNull();
    expect(parsePopoutRoute("?popout=reply&id=")).toBeNull();
    expect(parsePopoutRoute("?popout=compose&id=" + "x".repeat(1025))).toBeNull();
  });
  it("passes only identifiers to the native window command", async () => {
    await openPopout({ kind: "compose", id: "draft-123", accountId: "account-1" });
    expect(invoke).toHaveBeenCalledWith("open_popout", { kind: "compose", id: "draft-123", accountId: "account-1" });
  });
});
