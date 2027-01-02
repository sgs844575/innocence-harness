import { describe, expect, it } from "vitest";
import { defaultKeys, shortcutIssue, shortcutLabel, typedShortcut, validateShortcuts } from "./shortcuts";

const press = { key: "n", code: "KeyN", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false };
describe("shortcut configuration", () => {
  it("uses platform-specific modifiers and stable primary keys", () => {
    expect(typedShortcut(press, false)).toBe("Mod+N");
    expect(typedShortcut(press, true)).toBe("Ctrl+N");
    expect(typedShortcut({ ...press, key: "å", code: "KeyA", metaKey: true, ctrlKey: false, altKey: true }, true)).toBe("Mod+Alt+A");
    expect(typedShortcut({ ...press, key: "!", code: "Digit1", shiftKey: true }, false)).toBe("Mod+Shift+1");
    expect(shortcutLabel("Mod+Alt+Shift+F10", true)).toBe("Command+Option+Shift+F10");
    expect(shortcutLabel("Mod+N", false)).toBe("Ctrl+N");
  });

  it("explains collisions including individual resets that would overwrite another action", () => {
    expect(shortcutIssue("newTask", "Mod+N", defaultKeys, false)?.kind).toBe("same");
    expect(shortcutIssue("search", "Mod+N", defaultKeys, false)).toEqual({ kind: "conflict", other: "newTask" });
    expect(shortcutIssue("search", "Mod+O", defaultKeys, false)).toEqual({ kind: "fixedConflict", other: "openFolder" });
    expect(shortcutIssue("search", "Mod+K", { ...defaultKeys, search: "Mod+P", pending: "Mod+K" }, false)?.other).toBe("pending");
    expect(shortcutIssue("branch", "", { ...defaultKeys, branch: "Mod+B" }, false)).toBeNull();
  });

  it.each(["Mod+Shift", "Shift+B", "Ctrl+N", "Meta+K", "Mod+Alt+Shift+F13", "Mod+K", "Mod+V", "Alt+F4", "Mod+Shift+Z", "Mod+S", "Mod+Enter", "Mod+R", "Mod+O"])("rejects reserved or unsupported binding %s", (binding) => {
    expect(() => validateShortcuts({ ...defaultKeys, branch: binding }, false)).toThrow();
  });

  it("checks the complete persisted map before using it", () => {
    for (const value of [null, {}, { ...defaultKeys, run: "Mod+K" }, { ...defaultKeys, newTask: "" },
      { ...defaultKeys, openFolder: "Mod+P" }, { ...defaultKeys, search: "Mod+Q" }]) {
      expect(() => validateShortcuts(value, true)).toThrow();
    }
    const valid = { ...defaultKeys, search: "Mod+Shift+P", terminal: "Mod+Alt+T", pending: "Mod+K" };
    expect(validateShortcuts(valid, true)).toEqual(valid);
  });
});
