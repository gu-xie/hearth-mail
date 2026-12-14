import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { HEARTH_COMMANDS } from "../../src/contracts/commands";

it("keeps the frontend and native command registries aligned", () => {
  const source = readFileSync(new URL("../../src-tauri/src/lib.rs", import.meta.url), "utf8");
  const handlers = source.split("tauri::generate_handler![")[1].split("])")[0];
  const native = Array.from(handlers.matchAll(/::(\w+)\s*(?:,|$)/g), (match) => match[1]);
  const registry = source.split("pub const ALL_COMMAND_NAMES:")[1].split("];")[0];
  const names = Array.from(registry.matchAll(/"(\w+)"/g), (match) => match[1]);
  expect(Object.values(HEARTH_COMMANDS).sort()).toEqual(native.sort());
  expect(names.sort()).toEqual(native);
});
