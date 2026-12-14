// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mergeSelfEmails } from "../helpers";
import { readSelfAliases, saveSelfAliases, subscribeSelfAliases, useSelfAliases } from "../selfAliases";

describe("declared self aliases", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  });

  afterEach(() => {
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  it("persists only explicitly saved addresses and tolerates corrupt storage", () => {
    expect(readSelfAliases()).toEqual([]);
    saveSelfAliases(["Alias@example.com"]);
    expect(readSelfAliases()).toEqual(["Alias@example.com"]);
    localStorage.setItem("hearth-mail.self-aliases.v1", "not-json");
    expect(readSelfAliases()).toEqual([]);
  });

  it("notifies subscribers and updates useSelfAliases live when aliases change", async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeSelfAliases(listener);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);

    function Probe() {
      const aliases = useSelfAliases();
      return React.createElement("div", { "data-testid": "aliases" }, aliases.join(","));
    }

    try {
      await act(async () => { root.render(React.createElement(Probe)); });
      expect(host.textContent).toBe("");

      await act(async () => { saveSelfAliases(["alias@example.com"]); });
      expect(listener).toHaveBeenCalledTimes(1);
      expect(host.textContent).toBe("alias@example.com");

      await act(async () => {
        localStorage.setItem("hearth-mail.self-aliases.v1", JSON.stringify(["second@example.com"]));
        window.dispatchEvent(new StorageEvent("storage", { key: "hearth-mail.self-aliases.v1" }));
      });
      expect(listener).toHaveBeenCalledTimes(2);
      expect(host.textContent).toBe("second@example.com");
    } finally {
      unsubscribe();
      act(() => root.unmount());
      host.remove();
    }
  });

  it("merges declared aliases with account emails case-insensitively", () => {
    expect(mergeSelfEmails(["Me@example.com", "work@example.com"], ["me@example.com", "Alias@example.com"])).toEqual([
      "Me@example.com",
      "work@example.com",
      "Alias@example.com",
    ]);
  });
});
